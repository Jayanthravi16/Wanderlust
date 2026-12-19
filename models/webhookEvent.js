const mongoose = require("mongoose");
const Schema = mongoose.Schema;

const webhookEventSchema = new Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    eventType: {
      type: String,
      required: true,
      trim: true,
    },
    booking: {
      type: Schema.Types.ObjectId,
      ref: "Booking",
    },
    processedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true },
);

const WebhookEvent = mongoose.model("WebhookEvent", webhookEventSchema);
module.exports = WebhookEvent;
