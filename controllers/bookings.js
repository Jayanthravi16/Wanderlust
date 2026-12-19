const crypto = require("crypto");
const mongoose = require("mongoose");
const Booking = require("../models/booking.js");
const Listing = require("../models/listing.js");
const ExpressError = require("../utils/ExpressError.js");
const { parseBookingDateRange } = require("../utils/bookingDates.js");
const razorpayClient = require("../utils/razorpayClient.js");
const { expireStaleBookings, confirmBookingPayment } = require("../utils/bookingService.js");
const { wantsJsonResponse } = require("../utils/requestHelpers.js");
const logger = require("../utils/logger.js");

function getHoldPolicyForBooking(booking) {
  if (booking?.razorpayOrderId?.startsWith("order_demo_")) {
    return razorpayClient.getBookingHoldPolicy("demo");
  }
  if (booking?.razorpayOrderId) {
    return razorpayClient.getBookingHoldPolicy("razorpay");
  }
  return razorpayClient.getBookingHoldPolicy();
}

function formatRemainingMmSs(expiresAt, now = new Date()) {
  const remainingSeconds = Math.max(
    0,
    Math.ceil((new Date(expiresAt).getTime() - now.getTime()) / 1000),
  );
  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function getBookingPaymentAvailability(
  booking,
  { paymentMode, razorpayKeyId, now = new Date() } = {},
) {
  const isActivePendingHold =
    booking.status === "PENDING_PAYMENT" && booking.expiresAt > now;
  const orderId = booking.razorpayOrderId || "";
  const isDemoOrder = orderId.startsWith("order_demo_");

  if (!isActivePendingHold || !orderId) {
    return { isActivePendingHold, canPay: false, modeMismatchMessage: "" };
  }

  if (paymentMode === "demo") {
    return isDemoOrder
      ? { isActivePendingHold, canPay: true, modeMismatchMessage: "" }
      : {
          isActivePendingHold,
          canPay: false,
          modeMismatchMessage:
            "This reservation was started in Razorpay mode and cannot be completed in Demo mode.",
        };
  }

  if (!razorpayKeyId) {
    return {
      isActivePendingHold,
      canPay: false,
      modeMismatchMessage:
        "Razorpay checkout is unavailable because RAZORPAY_KEY_ID is not configured.",
    };
  }

  if (isDemoOrder) {
    return {
      isActivePendingHold,
      canPay: false,
      modeMismatchMessage:
        "This reservation was started in Demo mode and cannot be completed in Razorpay mode.",
    };
  }

  return { isActivePendingHold, canPay: true, modeMismatchMessage: "" };
}

function extractIdempotencyKey(req) {
  const raw = req.get("Idempotency-Key");
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 128) : null;
}

function respondWithIdempotentBooking(req, res, existing) {
  if (
    existing.status === "EXPIRED" ||
    (existing.status === "PENDING_PAYMENT" && existing.expiresAt <= new Date())
  ) {
    const holdPolicy = getHoldPolicyForBooking(existing);
    throw new ExpressError(
      410,
      `This ${holdPolicy.adjective} reservation hold has expired. Please start a new booking.`,
    );
  }

  if (wantsJsonResponse(req)) {
    const { keyId } = razorpayClient.getRazorpayCredentials();
    return res.status(200).json({
      booking: existing,
      order_id: existing.razorpayOrderId,
      orderId: existing.razorpayOrderId,
      amount: Math.round(existing.totalPrice * 100),
      currency: "INR",
      keyId: keyId || "",
      paymentMode: razorpayClient.isDemoPaymentMode() ? "demo" : "razorpay",
      idempotentReplay: true,
    });
  }
  return res.redirect(`/bookings/${existing._id}`);
}

module.exports.index = async (req, res) => {
  await expireStaleBookings({ guest: req.user._id });
  const now = new Date();
  const bookings = await Booking.find({ guest: req.user._id })
    .populate("listing", "title location country price image")
    .sort({ createdAt: -1 });

  res.set("Cache-Control", "no-store");
  if (wantsJsonResponse(req)) {
    return res.status(200).json({ bookings });
  }
  const paymentMode = razorpayClient.isDemoPaymentMode() ? "demo" : "razorpay";
  const { keyId } = razorpayClient.getRazorpayCredentials();
  const canCompletePaymentById = {};
  for (const booking of bookings) {
    canCompletePaymentById[String(booking._id)] = getBookingPaymentAvailability(booking, {
      paymentMode,
      razorpayKeyId: keyId || "",
      now,
    }).canPay;
  }
  res.render("bookings/index.ejs", {
    bookings,
    now,
    paymentMode,
    canCompletePaymentById,
  });
};

module.exports.showBooking = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new ExpressError(400, "Invalid booking ID");
  }
  await expireStaleBookings({ _id: req.params.id });
  const now = new Date();
  const booking = await Booking.findById(req.params.id)
    .populate("listing", "title location country price image owner")
    .populate("guest", "username email");

  if (!booking) {
    throw new ExpressError(404, "Booking not found");
  }
  if (String(booking.guest._id) !== String(req.user._id)) {
    throw new ExpressError(403, "You do not have permission to view this booking");
  }

  res.set("Cache-Control", "no-store");
  if (wantsJsonResponse(req)) {
    return res.status(200).json({ booking });
  }

  const { keyId } = razorpayClient.getRazorpayCredentials();
  const paymentMode = razorpayClient.isDemoPaymentMode() ? "demo" : "razorpay";
  const holdPolicy = razorpayClient.getBookingHoldPolicy(paymentMode);
  const bookingHoldPolicy = getHoldPolicyForBooking(booking);
  const paymentAvailability = getBookingPaymentAvailability(booking, {
    paymentMode,
    razorpayKeyId: keyId || "",
    now,
  });
  res.render("bookings/show.ejs", {
    booking,
    razorpayKeyId: keyId || "",
    paymentMode,
    now,
    holdPolicy,
    bookingHoldPolicy,
    initialCountdown: formatRemainingMmSs(booking.expiresAt, now),
    isActivePendingHold: paymentAvailability.isActivePendingHold,
    canPay: paymentAvailability.canPay,
    modeMismatchMessage: paymentAvailability.modeMismatchMessage,
  });
};

module.exports.createBooking = async (req, res) => {
  const payload = req.body?.booking || req.body;
  const { checkIn, checkOut, days } = parseBookingDateRange(payload.checkIn, payload.checkOut);
  const idempotencyKey = extractIdempotencyKey(req);

  if (idempotencyKey) {
    await expireStaleBookings({ guest: req.user._id, idempotencyKey });
    const existing = await Booking.findOne({ guest: req.user._id, idempotencyKey });
    if (existing) {
      return respondWithIdempotentBooking(req, res, existing);
    }
  }

  const session = await mongoose.startSession();
  let createdBooking;

  try {
    await session.withTransaction(async () => {
      // Incrementing a field on the parent Listing acquires a document-level write
      // lock in WiredTiger, preventing snapshot-isolation phantom double-bookings.
      const listing = await Listing.findOneAndUpdate(
        { _id: payload.listingId },
        { $inc: { bookingLockVersion: 1 } },
        { session, returnDocument: "after" },
      );

      if (!listing) {
        throw new ExpressError(404, "Listing you requested for does not exist");
      }
      if (String(listing.owner) === String(req.user._id)) {
        throw new ExpressError(403, "You cannot book your own listing");
      }
      if (!Number.isFinite(listing.price) || listing.price <= 0) {
        throw new ExpressError(400, "This listing does not have a bookable daily price");
      }

      const totalPrice = days * listing.price;
      if (Math.round(totalPrice * 100) < razorpayClient.MIN_ORDER_AMOUNT_PAISE) {
        throw new ExpressError(400, "Booking total must be at least ₹1 (100 paise)");
      }

      const now = new Date();
      const holdPolicy = razorpayClient.getBookingHoldPolicy();
      const conflictingBooking = await Booking.findOne({
        listing: listing._id,
        checkIn: { $lte: checkOut },
        checkOut: { $gte: checkIn },
        $or: [
          { status: "CONFIRMED" },
          { status: "PENDING_PAYMENT", expiresAt: { $gt: now } },
        ],
      }).session(session);

      if (conflictingBooking) {
        throw new ExpressError(409, "Selected dates are already reserved");
      }

      const [booking] = await Booking.create(
        [
          {
            listing: listing._id,
            guest: req.user._id,
            checkIn,
            checkOut,
            days,
            pricePerDay: listing.price,
            totalPrice,
            status: "PENDING_PAYMENT",
            expiresAt: new Date(now.getTime() + holdPolicy.holdMs),
            ...(idempotencyKey ? { idempotencyKey } : {}),
          },
        ],
        { session },
      );
      createdBooking = booking;
    });
  } catch (error) {
    if (error.code === 11000 && idempotencyKey) {
      await expireStaleBookings({ guest: req.user._id, idempotencyKey });
      const existing = await Booking.findOne({ guest: req.user._id, idempotencyKey });
      if (existing) {
        return respondWithIdempotentBooking(req, res, existing);
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }

  // Create Razorpay order outside the MongoDB transaction so network latency
  // never holds database locks. Release the hold immediately if order creation fails.
  let order;
  try {
    order = await razorpayClient.createPaymentOrder({
      amountInPaise: Math.round(createdBooking.totalPrice * 100),
      currency: "INR",
      receipt: String(createdBooking._id),
      notes: {
        bookingId: String(createdBooking._id),
        listingId: String(createdBooking.listing),
      },
    });
    createdBooking.razorpayOrderId = order.id;
    await createdBooking.save();
    (req.log || logger).info(
      {
        bookingId: createdBooking._id,
        listingId: createdBooking.listing,
        orderId: order.id,
        days: createdBooking.days,
      },
      "Booking hold and payment order created",
    );
  } catch (paymentError) {
    await Booking.updateOne(
      { _id: createdBooking._id, status: "PENDING_PAYMENT" },
      { status: "CANCELLED" },
    );
    if (paymentError instanceof ExpressError) {
      throw paymentError;
    }
    throw new ExpressError(500, "Could not initiate Razorpay order. Please try again.");
  }

  if (wantsJsonResponse(req)) {
    const { keyId } = razorpayClient.getRazorpayCredentials();
    return res.status(201).json({
      booking: createdBooking,
      order_id: order.id,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || "INR",
      keyId: keyId || "",
      paymentMode: razorpayClient.isDemoPaymentMode() ? "demo" : "razorpay",
    });
  }

  const holdPolicy = razorpayClient.getBookingHoldPolicy();
  req.flash("success", `Dates reserved for ${holdPolicy.label}. Complete payment to confirm your stay.`);
  return res.redirect(`/bookings/${createdBooking._id}`);
};

async function loadEditablePendingBooking(req) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new ExpressError(400, "Invalid booking ID");
  }
  const booking = await Booking.findById(req.params.id);
  if (!booking) {
    throw new ExpressError(404, "Booking not found");
  }
  if (String(booking.guest) !== String(req.user._id)) {
    throw new ExpressError(403, "You do not have permission to verify payment for this booking");
  }
  if (booking.status === "CANCELLED") {
    throw new ExpressError(400, "This booking is cancelled and cannot be paid");
  }
  if (booking.status === "REFUND_REQUIRED" || booking.status === "REFUNDED") {
    throw new ExpressError(
      410,
      "This reservation hold expired before confirmation. A refund has been initiated for the late payment.",
    );
  }
  return booking;
}

async function applyVerifiedBookingConfirmation(req, res, booking, paymentId) {
  const outcome = await confirmBookingPayment({
    bookingId: booking._id,
    paymentId,
  });

  if (outcome.status === "expired_refund_required") {
    const holdPolicy = getHoldPolicyForBooking(booking);
    throw new ExpressError(
      410,
      outcome.refunded
        ? `Your ${holdPolicy.adjective} reservation hold expired before confirmation. Your payment was automatically refunded.`
        : `Your ${holdPolicy.adjective} reservation hold expired before confirmation. The booking was not confirmed and a refund has been queued.`,
    );
  }

  if (outcome.status === "conflict_after_expiry") {
    throw new ExpressError(
      409,
      outcome.refunded
        ? "Hold expired and those dates were booked by another guest. Your payment was automatically refunded."
        : "Hold expired and those dates were booked by another guest. A refund has been queued.",
    );
  }

  (req.log || logger).info(
    {
      bookingId: booking._id,
      transactionId: paymentId,
      status: outcome.booking?.status || outcome.status,
    },
    "Booking payment confirmed",
  );

  if (wantsJsonResponse(req)) {
    return res.status(200).json({ verified: true, booking: outcome.booking });
  }

  req.flash("success", "Payment verified! Your booking is confirmed.");
  return res.redirect(`/bookings/${booking._id}`);
}

module.exports.verifyPayment = async (req, res) => {
  const booking = await loadEditablePendingBooking(req);
  if (booking.razorpayOrderId?.startsWith("order_demo_")) {
    throw new ExpressError(400, "Demo-mode reservations cannot be verified with Razorpay.");
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (
    booking.razorpayOrderId !== razorpay_order_id ||
    !razorpayClient.verifyCheckoutSignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    })
  ) {
    throw new ExpressError(400, "Invalid Razorpay payment signature");
  }

  return applyVerifiedBookingConfirmation(req, res, booking, razorpay_payment_id);
};

module.exports.demoPay = async (req, res) => {
  if (!razorpayClient.isDemoPaymentMode()) {
    throw new ExpressError(404, "Demo payment endpoint is disabled");
  }

  const booking = await loadEditablePendingBooking(req);
  if (!booking.razorpayOrderId || !booking.razorpayOrderId.startsWith("order_demo_")) {
    throw new ExpressError(400, "Only demo-mode reservations can be completed via demo payment.");
  }
  if (req.body.action === "fail") {
    throw new ExpressError(
      402,
      "Simulated test payment declined. Your 1-minute hold remains active so you can retry.",
    );
  }

  if (booking.status === "CONFIRMED") {
    return res.status(200).json({ verified: true, booking });
  }

  const paymentId = `pay_demo_${crypto.randomBytes(6).toString("hex")}`;
  const signature = razorpayClient.createCheckoutSignature({
    orderId: booking.razorpayOrderId,
    paymentId,
  });

  if (
    !razorpayClient.verifyCheckoutSignature({
      orderId: booking.razorpayOrderId,
      paymentId,
      signature,
    })
  ) {
    throw new ExpressError(400, "Invalid demo payment signature");
  }

  return applyVerifiedBookingConfirmation(req, res, booking, paymentId);
};

module.exports.cancelBooking = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new ExpressError(400, "Invalid booking ID");
  }
  const booking = await Booking.findById(req.params.id);
  if (!booking) {
    throw new ExpressError(404, "Booking not found");
  }
  if (String(booking.guest) !== String(req.user._id)) {
    throw new ExpressError(403, "You do not have permission to modify this booking");
  }

  throw new ExpressError(400, "Bookings are non-refundable and cannot be cancelled");
};
