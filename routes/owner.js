const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const { isLoggedIn, isHostOwner } = require("../middleware.js");
const ownerController = require("../controllers/owners.js");

router.get("/listings", isLoggedIn, isHostOwner, wrapAsync(ownerController.renderOwnerListings));
router.get("/bookings", isLoggedIn, isHostOwner, wrapAsync(ownerController.renderOwnerBookings));

router.post(
  "/notifications/read-all",
  isLoggedIn,
  isHostOwner,
  wrapAsync(ownerController.markAllNotificationsRead),
);
router.post(
  "/notifications/:id/read",
  isLoggedIn,
  isHostOwner,
  wrapAsync(ownerController.markNotificationRead),
);

module.exports = router;
