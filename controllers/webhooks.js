const mongoose = require("mongoose");
const { verifyWebhookSignature } = require("../utils/razorpayClient.js");
const { confirmBookingPayment, failBookingPayment } = require("../utils/bookingService.js");
const logger = require("../utils/logger.js");

module.exports.handleRazorpayWebhook = async (req, res) => {
  const signature = req.get("x-razorpay-signature");
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

  if (!verifyWebhookSignature(rawBody, signature)) {
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Malformed JSON webhook payload" });
  }

  const eventType = payload?.event;
  const paymentEntity = payload?.payload?.payment?.entity;
  const eventIdHeader = req.get("x-razorpay-event-id")?.trim();
  const eventId = eventIdHeader || (eventType && paymentEntity?.id ? `${eventType}:${paymentEntity.id}` : null);
  const bookingId = paymentEntity?.notes?.bookingId;

  if (!eventId || !bookingId || !mongoose.isValidObjectId(bookingId)) {
    return res.status(200).json({ ignored: true });
  }

  if (eventType === "payment.captured") {
    const outcome = await confirmBookingPayment({
      bookingId,
      paymentId: paymentEntity?.id,
      eventId,
      eventType,
    });
    (req.log || logger).info(
      { bookingId, paymentId: paymentEntity?.id, eventId, status: outcome.status },
      "Processed Razorpay webhook event",
    );
    return res.status(200).json({ received: true, status: outcome.status });
  }

  if (eventType === "payment.failed") {
    const outcome = await failBookingPayment({
      bookingId,
      eventId,
      eventType,
    });
    (req.log || logger).info(
      { bookingId, eventId, status: outcome.status },
      "Processed Razorpay failed payment webhook",
    );
    return res.status(200).json({ received: true, status: outcome.status });
  }

  return res.status(200).json({ ignored: true, eventType });
};
