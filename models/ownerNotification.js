const mongoose = require("mongoose");
const Schema = mongoose.Schema;

const NOTIFICATION_TYPES = ["BOOKING_CONFIRMED"];

const ownerNotificationSchema = new Schema(
  {
    owner: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    listing: {
      type: Schema.Types.ObjectId,
      ref: "Listing",
      required: true,
      index: true,
    },
    booking: {
      type: Schema.Types.ObjectId,
      ref: "Booking",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      default: "BOOKING_CONFIRMED",
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    guestName: {
      type: String,
      trim: true,
      default: "Guest",
    },
    checkIn: {
      type: Date,
      required: true,
    },
    checkOut: {
      type: Date,
      required: true,
    },
    days: {
      type: Number,
      required: true,
      min: 1,
    },
    totalPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    readAt: {
      type: Date,
    },
  },
  { timestamps: true },
);

ownerNotificationSchema.index({ owner: 1, isRead: 1, createdAt: -1 });
ownerNotificationSchema.index({ booking: 1, type: 1 }, { unique: true });

const OwnerNotification = mongoose.model("OwnerNotification", ownerNotificationSchema);
module.exports = OwnerNotification;
module.exports.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
