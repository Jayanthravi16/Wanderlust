const mongoose = require("mongoose");
const Listing = require("../models/listing.js");
const Booking = require("../models/booking.js");
const OwnerNotification = require("../models/ownerNotification.js");
const ExpressError = require("../utils/ExpressError.js");
const { expireStaleBookings } = require("../utils/bookingService.js");
const { wantsJsonResponse } = require("../utils/requestHelpers.js");

const BOOKING_FILTERS = new Set(["all", "upcoming", "confirmed", "past"]);

function classifyHandoverPhase(booking, now = new Date()) {
  if (booking.status === "CONFIRMED") {
    if (booking.checkIn <= now && now <= booking.checkOut) {
      return { key: "active", label: "Active stay now", badgeClass: "handover-badge-active" };
    }
    if (booking.checkIn > now) {
      const daysUntil = Math.ceil((booking.checkIn.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
      const hint = daysUntil <= 1 ? "Starts tomorrow" : `Starts in ${daysUntil} days`;
      return { key: "upcoming", label: `Upcoming handover · ${hint}`, badgeClass: "handover-badge-upcoming" };
    }
    return { key: "completed", label: "Completed stay", badgeClass: "handover-badge-completed" };
  }

  if (booking.status === "PENDING_PAYMENT") {
    return { key: "pending", label: "Awaiting guest payment", badgeClass: "handover-badge-pending" };
  }

  return {
    key: "closed",
    label: booking.status.replace(/_/g, " "),
    badgeClass: "handover-badge-closed",
  };
}

function matchesBookingFilter(booking, phase, filter) {
  if (filter === "upcoming") {
    return phase.key === "active" || phase.key === "upcoming";
  }
  if (filter === "confirmed") {
    return booking.status === "CONFIRMED";
  }
  if (filter === "past") {
    return phase.key === "completed" || phase.key === "closed";
  }
  return true;
}

module.exports.renderOwnerListings = async (req, res) => {
  const listings = await Listing.find({ owner: req.user._id }).sort({ _id: -1 }).lean();
  const listingIds = listings.map((listing) => listing._id);

  if (listingIds.length > 0) {
    await expireStaleBookings({ listing: { $in: listingIds } });
  }
  const now = new Date();

  const bookings = listingIds.length
    ? await Booking.find({ listing: { $in: listingIds } })
        .select("listing status checkIn checkOut totalPrice expiresAt")
        .sort({ checkIn: 1 })
        .lean()
    : [];

  const stats = {
    totalListings: listings.length,
    confirmedCount: 0,
    upcomingOrActiveCount: 0,
    pendingCount: 0,
    totalRevenue: 0,
  };
  const statsByListingId = {};
  for (const listing of listings) {
    statsByListingId[String(listing._id)] = {
      confirmedCount: 0,
      upcomingOrActiveCount: 0,
      pendingCount: 0,
      nextHandoverDate: null,
    };
  }

  for (const booking of bookings) {
    const entry = statsByListingId[String(booking.listing)];
    if (!entry) continue;

    if (booking.status === "CONFIRMED") {
      stats.confirmedCount += 1;
      stats.totalRevenue += Number(booking.totalPrice || 0);
      entry.confirmedCount += 1;

      if (booking.checkOut >= now) {
        stats.upcomingOrActiveCount += 1;
        entry.upcomingOrActiveCount += 1;
        if (!entry.nextHandoverDate || booking.checkIn < entry.nextHandoverDate) {
          entry.nextHandoverDate = booking.checkIn;
        }
      }
    } else if (booking.status === "PENDING_PAYMENT" && booking.expiresAt > now) {
      stats.pendingCount += 1;
      entry.pendingCount += 1;
    }
  }

  res.set("Cache-Control", "no-store");
  if (wantsJsonResponse(req)) {
    return res.status(200).json({ listings, stats, statsByListingId });
  }

  res.render("owner/listings.ejs", {
    listings,
    stats,
    statsByListingId,
  });
};

module.exports.renderOwnerBookings = async (req, res) => {
  const requestedFilter = typeof req.query.filter === "string" ? req.query.filter.trim().toLowerCase() : "all";
  const filter = BOOKING_FILTERS.has(requestedFilter) ? requestedFilter : "all";

  const listings = await Listing.find({ owner: req.user._id }).sort({ title: 1 }).lean();
  const listingIds = listings.map((listing) => listing._id);

  if (listingIds.length > 0) {
    await expireStaleBookings({ listing: { $in: listingIds } });
  }
  const now = new Date();

  const bookings = listingIds.length
    ? await Booking.find({ listing: { $in: listingIds } })
        .populate("guest", "username email")
        .sort({ checkIn: 1, createdAt: -1 })
        .lean()
    : [];

  const groupMap = new Map();
  for (const listing of listings) {
    groupMap.set(String(listing._id), {
      listing,
      bookings: [],
      totalBookingsCount: 0,
      confirmedCount: 0,
      upcomingOrActiveCount: 0,
    });
  }

  for (const booking of bookings) {
    const group = groupMap.get(String(booking.listing));
    if (!group) continue;

    const handover = classifyHandoverPhase(booking, now);
    group.totalBookingsCount += 1;
    if (booking.status === "CONFIRMED") {
      group.confirmedCount += 1;
      if (handover.key === "active" || handover.key === "upcoming") {
        group.upcomingOrActiveCount += 1;
      }
    }

    if (matchesBookingFilter(booking, handover, filter)) {
      group.bookings.push({ ...booking, handover });
    }
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => {
    if (b.upcomingOrActiveCount !== a.upcomingOrActiveCount) {
      return b.upcomingOrActiveCount - a.upcomingOrActiveCount;
    }
    if (b.bookings.length !== a.bookings.length) {
      return b.bookings.length - a.bookings.length;
    }
    return a.listing.title.localeCompare(b.listing.title);
  });

  res.set("Cache-Control", "no-store");
  if (wantsJsonResponse(req)) {
    return res.status(200).json({ filter, groups });
  }

  res.render("owner/bookings.ejs", {
    filter,
    groups,
    totalListings: listings.length,
    totalUpcomingOrActive: groups.reduce((acc, g) => acc + g.upcomingOrActiveCount, 0),
  });
};

module.exports.markNotificationRead = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new ExpressError(400, "Invalid notification ID");
  }

  const notification = await OwnerNotification.findById(req.params.id);
  if (!notification) {
    throw new ExpressError(404, "Notification not found");
  }
  if (String(notification.owner) !== String(req.user._id)) {
    throw new ExpressError(403, "You do not have permission to update this notification");
  }

  if (!notification.isRead) {
    notification.isRead = true;
    notification.readAt = new Date();
    await notification.save();
  }

  if (wantsJsonResponse(req)) {
    return res.status(200).json({ ok: true, notification });
  }
  return res.redirect(`/owner/bookings#listing-${notification.listing}`);
};

module.exports.markAllNotificationsRead = async (req, res) => {
  const result = await OwnerNotification.updateMany(
    { owner: req.user._id, isRead: false },
    { $set: { isRead: true, readAt: new Date() } },
  );

  if (wantsJsonResponse(req)) {
    return res.status(200).json({ ok: true, modifiedCount: result.modifiedCount || 0 });
  }
  return res.redirect("/owner/bookings");
};
