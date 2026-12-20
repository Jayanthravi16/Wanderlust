const Listing = require('../models/listing');
const Review = require('../models/review.js');
const Booking = require('../models/booking.js');
const OwnerNotification = require('../models/ownerNotification.js');
const ExpressError = require('../utils/ExpressError.js');
const listingCategories = require('../utils/listingCategories.js');
const { buildListingSearchQuery } = require('../utils/listingSearch.js');
const { deleteListingImage } = require('../utils/upload.js');
const { getMinimumBookableDateString } = require('../utils/bookingDates.js');
const {
  getRazorpayCredentials,
  isDemoPaymentMode,
  getBookingHoldPolicy,
} = require('../utils/razorpayClient.js');
const { expireStaleBookings } = require('../utils/bookingService.js');
const logger = require('../utils/logger.js');

const mbxGeocoding = require('@mapbox/mapbox-sdk/services/geocoding');

let geocodingClient;
function getGeocodingClient() {
  const mapToken = process.env.MAP_TOKEN;
  if (!mapToken) {
    throw new ExpressError(503, "Map geocoding is not configured. Set MAP_TOKEN.");
  }
  if (!geocodingClient) {
    geocodingClient = mbxGeocoding({ accessToken: mapToken });
  }
  return geocodingClient;
}

module.exports.index = async (req, res) => {
  const selectedCategory = listingCategories.some(({ value }) => value === req.query.category)
    ? req.query.category
    : "all";
  const { query, searchTerm } = buildListingSearchQuery(req.query.q, selectedCategory);
  const allListings = await Listing.find(query);
  res.render("./listings/index.ejs", { allListings, listingCategories, selectedCategory, searchTerm });
};

module.exports.renderNewForm = (req, res) => {
  res.render("./listings/new.ejs", { listingCategories });
};

module.exports.showListing = async (req, res) => {
  let { id } = req.params;
  const listing = await Listing.findById(id)
  .populate({
    path: "reviews",
    populate: { path: "author", select: "username" },
  })
  .populate("owner", "username");
  if (!listing) {
    req.flash("error", "Listing you requested for does not exist");
    return res.redirect("/listings");
  }

  await expireStaleBookings({ listing: listing._id });
  const now = new Date();
  const activeBookings = await Booking.find({
    listing: listing._id,
    checkOut: { $gte: now },
    $or: [
      { status: "CONFIRMED" },
      { status: "PENDING_PAYMENT", expiresAt: { $gt: now } },
    ],
  })
    .select("checkIn checkOut")
    .lean();

  const bookedRanges = activeBookings.map((booking) => ({
    start: booking.checkIn.toISOString().slice(0, 10),
    end: booking.checkOut.toISOString().slice(0, 10),
  }));

  const { keyId } = getRazorpayCredentials();
  const paymentMode = isDemoPaymentMode() ? "demo" : "razorpay";

  res.set("Cache-Control", "no-store");
  res.render("./listings/show.ejs", {
    listing,
    mapToken: process.env.MAP_TOKEN,
    bookedRanges,
    minBookingDate: getMinimumBookableDateString(now),
    razorpayKeyId: keyId || "",
    paymentMode,
    holdPolicy: getBookingHoldPolicy(paymentMode),
  });
};

module.exports.createListing = async (req, res) => {
    // let {title, description, image, price, country, location} = req.body;
    let response = await getGeocodingClient().forwardGeocode({
      query: req.body.listing.location,
      limit: 1
    })
      .send()

    const newListing = new Listing({
      ...req.body.listing,
      owner: req.user._id,
    }); 
    newListing.geometry = response.body.features[0].geometry;
    let savedListing = await newListing.save();
    (req.log || logger).info({ listingId: savedListing._id, ownerId: req.user._id }, "New listing created");
    req.flash("success", "New Listing Created");
    res.redirect("/listings");
};

module.exports.renderEditForm = async (req, res) => {
    let { id } = req.params;
    const listing = await Listing.findById(id);
    res.render("./listings/edit.ejs", { listing, listingCategories });
};

module.exports.updateListing = async (req, res) => {
    let { id } = req.params;
    if (!req.body.listing) {
      throw new ExpressError(400, "Send Valid Data for Listing");
    }
    const listing = await Listing.findOne({ _id: id, owner: req.user._id });
    const updatedListing = await Listing.findOneAndUpdate(
      { _id: id, owner: req.user._id },
      { ...req.body.listing },
      { new: true },
    );
    if (updatedListing) {
      if (req.file && listing?.image?.filename) {
        await deleteListingImage(listing.image.filename);
      }
      req.flash("success", "Listing Successfully Updated ");
      (req.log || logger).info({ listingId: updatedListing._id }, "Listing updated");
    } else {
      (req.log || logger).warn({ listingId: id }, "Listing update failed; listing not found");
    }
    res.redirect(`/listings/${id}`);
  };

module.exports.destroyListing = async (req, res) => {
  let { id } = req.params;
  const deletedListing = await Listing.findOneAndDelete({ _id: id, owner: req.user._id });
  if (deletedListing) {
    await Review.deleteMany({ _id: { $in: deletedListing.reviews } });
    await Booking.deleteMany({ listing: deletedListing._id });
    await OwnerNotification.deleteMany({ listing: deletedListing._id });
    await deleteListingImage(deletedListing.image?.filename);
    req.flash("success", "Listing Deleted");
    (req.log || logger).info({ listingId: deletedListing._id }, "Listing deleted");
  } else {
    (req.log || logger).warn({ listingId: id }, "Listing delete failed; listing not found");
  }
  res.redirect("/listings");
};