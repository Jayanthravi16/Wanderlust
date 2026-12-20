const mongoose = require("mongoose");
const Booking = require("../models/booking.js");
const Listing = require("../models/listing.js");
const User = require("../models/user.js");
const WebhookEvent = require("../models/webhookEvent.js");
const OwnerNotification = require("../models/ownerNotification.js");
const razorpayClient = require("./razorpayClient.js");
const logger = require("./logger.js");

/**
 * Persist an idempotent owner notification once a booking is confirmed so
 * the host can prepare stay handover without duplicate alerts on retries.
 */
async function createOwnerBookingNotification(booking) {
  if (!booking) return null;
  try {
    const [listingDoc, guestDoc] = await Promise.all([
      Listing.findById(booking.listing).select("title owner").lean(),
      User.findById(booking.guest).select("username").lean(),
    ]);
    if (!listingDoc?.owner) return null;

    const guestName = guestDoc?.username || "Guest";
    const startDate = booking.checkIn.toISOString().slice(0, 10);
    const endDate = booking.checkOut.toISOString().slice(0, 10);
    const daysLabel = booking.days === 1 ? "day" : "days";

    return await OwnerNotification.create({
      owner: listingDoc.owner,
      listing: listingDoc._id,
      booking: booking._id,
      type: "BOOKING_CONFIRMED",
      title: `New booking: ${listingDoc.title}`,
      message: `${guestName} booked ${startDate} to ${endDate} (${booking.days} ${daysLabel}) · Prepare handover.`,
      guestName,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      days: booking.days,
      totalPrice: booking.totalPrice,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return null;
    }
    logger.error(
      { err: error, bookingId: booking._id },
      "Failed to create owner booking notification",
    );
    return null;
  }
}

/**
 * Mark overdue PENDING_PAYMENT holds as EXPIRED in MongoDB.
 * Safe across server restarts/downtime because expiresAt is persisted in DB.
 */
async function expireStaleBookings(filter = {}, now = new Date()) {
  return Booking.updateMany(
    {
      ...filter,
      status: "PENDING_PAYMENT",
      expiresAt: { $lte: now },
    },
    { $set: { status: "EXPIRED" } },
  );
}

/**
 * Confirm or reject-and-refund a booking inside an ACID transaction, recording an
 * optional WebhookEvent ID atomically so duplicate webhook deliveries are safe no-ops.
 */
async function confirmBookingPayment({ bookingId, paymentId, eventId, eventType }) {
  const session = await mongoose.startSession();
  let outcome = { status: "ignored" };

  try {
    await session.withTransaction(async () => {
      if (eventId) {
        await WebhookEvent.create(
          [{ eventId, eventType: eventType || "payment.captured", booking: bookingId }],
          { session },
        );
      }

      const booking = await Booking.findById(bookingId).session(session);
      if (!booking) {
        outcome = { status: "not_found" };
        return;
      }

      if (booking.status === "CONFIRMED") {
        outcome = { status: "already_confirmed", booking };
        return;
      }

      const now = new Date();
      if (
        booking.status !== "PENDING_PAYMENT" ||
        !booking.expiresAt ||
        booking.expiresAt <= now
      ) {
        if (paymentId) {
          booking.razorpayPaymentId = paymentId;
          booking.transactionId = paymentId;
          booking.paidAt = now;
        }
        booking.status = paymentId ? "REFUND_REQUIRED" : "EXPIRED";
        await booking.save({ session });
        outcome = { status: "expired_refund_required", booking };
        return;
      }

      await Listing.findOneAndUpdate(
        { _id: booking.listing },
        { $inc: { bookingLockVersion: 1 } },
        { session },
      );

      const conflictingConfirmed = await Booking.findOne({
        _id: { $ne: booking._id },
        listing: booking.listing,
        status: "CONFIRMED",
        checkIn: { $lte: booking.checkOut },
        checkOut: { $gte: booking.checkIn },
      }).session(session);

      if (conflictingConfirmed) {
        booking.status = paymentId ? "REFUND_REQUIRED" : "CANCELLED";
        if (paymentId) {
          booking.razorpayPaymentId = paymentId;
          booking.transactionId = paymentId;
          booking.paidAt = now;
        }
        await booking.save({ session });
        outcome = { status: "conflict_after_expiry", booking };
        return;
      }

      booking.status = "CONFIRMED";
      if (paymentId) {
        booking.razorpayPaymentId = paymentId;
        booking.transactionId = paymentId;
      }
      booking.paidAt = now;
      await booking.save({ session });
      outcome = { status: "confirmed", booking };
    });
  } catch (error) {
    if (error.code === 11000 && eventId) {
      return { status: "duplicate" };
    }
    throw error;
  } finally {
    await session.endSession();
  }

  if (
    (outcome.status === "expired_refund_required" || outcome.status === "conflict_after_expiry") &&
    paymentId &&
    outcome.booking
  ) {
    try {
      const refund = await razorpayClient.refundPayment({
        paymentId,
        amountInPaise: Math.round(outcome.booking.totalPrice * 100),
        notes: {
          bookingId: String(outcome.booking._id),
          reason: outcome.status,
        },
      });
      if (refund?.id) {
        outcome.booking = await Booking.findByIdAndUpdate(
          outcome.booking._id,
          { status: "REFUNDED", refundId: refund.id },
          { returnDocument: "after" },
        );
        outcome.refunded = true;
      }
    } catch (refundError) {
      logger.error(
        { err: refundError, bookingId: outcome.booking._id, paymentId },
        "Auto-refund failed for late/conflicting booking",
      );
    }
  }

  if (outcome.status === "confirmed" && outcome.booking) {
    await createOwnerBookingNotification(outcome.booking);
  }

  return outcome;
}

/**
 * Mark a pending booking as cancelled inside an ACID transaction when payment fails.
 */
async function failBookingPayment({ bookingId, eventId, eventType }) {
  const session = await mongoose.startSession();
  let outcome = { status: "ignored" };

  try {
    await session.withTransaction(async () => {
      if (eventId) {
        await WebhookEvent.create(
          [{ eventId, eventType: eventType || "payment.failed", booking: bookingId }],
          { session },
        );
      }

      const result = await Booking.updateOne(
        { _id: bookingId, status: "PENDING_PAYMENT" },
        { status: "CANCELLED" },
        { session },
      );
      outcome = { status: result.modifiedCount > 0 ? "cancelled" : "unchanged" };
    });
  } catch (error) {
    if (error.code === 11000 && eventId) {
      return { status: "duplicate" };
    }
    throw error;
  } finally {
    await session.endSession();
  }

  if (outcome.status === "confirmed" && outcome.booking) {
    await createOwnerBookingNotification(outcome.booking);
  }

  return outcome;
}

module.exports = {
  expireStaleBookings,
  confirmBookingPayment,
  failBookingPayment,
};
