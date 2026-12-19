const crypto = require("crypto");
const Razorpay = require("razorpay");
const ExpressError = require("./ExpressError.js");

const MIN_ORDER_AMOUNT_PAISE = 100;
const RAZORPAY_HOLD_MINUTES = 10;
const DEMO_HOLD_MINUTES = 1;
let razorpayInstance;
let cachedKeyId;
let cachedKeySecret;

function isDemoPaymentMode() {
  return process.env.PAYMENT_MODE?.trim().toLowerCase() === "demo";
}

function getBookingHoldPolicy(paymentMode) {
  const isDemo =
    paymentMode === "demo" || (paymentMode === undefined && isDemoPaymentMode());
  const minutes = isDemo ? DEMO_HOLD_MINUTES : RAZORPAY_HOLD_MINUTES;
  const label = `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const adjective = `${minutes}-minute`;
  return {
    paymentMode: isDemo ? "demo" : "razorpay",
    minutes,
    holdMs: minutes * 60 * 1000,
    label,
    adjective,
    showCountdown: !isDemo,
  };
}

function getRazorpayCredentials() {
  if (isDemoPaymentMode()) {
    return {
      keyId: "rzp_demo_mode",
      keySecret: process.env.RAZORPAY_KEY_SECRET?.trim() || "demo-mode-signing-secret",
    };
  }
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  return { keyId, keySecret };
}

function getRazorpayClient() {
  const { keyId, keySecret } = getRazorpayCredentials();
  if (!keyId || !keySecret) {
    throw new ExpressError(
      503,
      "Payment gateway is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
    );
  }
  if (!razorpayInstance || cachedKeyId !== keyId || cachedKeySecret !== keySecret) {
    razorpayInstance = new Razorpay({ key_id: keyId, key_secret: keySecret });
    cachedKeyId = keyId;
    cachedKeySecret = keySecret;
  }
  return razorpayInstance;
}

async function createPaymentOrder({ amountInPaise, currency = "INR", receipt, notes }) {
  const normalizedAmount = Math.round(Number(amountInPaise));
  if (!Number.isFinite(normalizedAmount) || normalizedAmount < MIN_ORDER_AMOUNT_PAISE) {
    throw new ExpressError(400, "Order amount must be at least 100 paise (₹1).");
  }

  if (isDemoPaymentMode()) {
    return {
      id: `order_demo_${receipt}_${crypto.randomBytes(3).toString("hex")}`,
      amount: normalizedAmount,
      currency,
    };
  }

  const client = getRazorpayClient();
  try {
    return await client.orders.create({
      amount: normalizedAmount,
      currency,
      receipt: String(receipt),
      notes,
    });
  } catch (error) {
    if (error instanceof ExpressError) {
      throw error;
    }
    if (error?.statusCode === 401) {
      throw new ExpressError(401, "Razorpay authentication failed. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.");
    }
    const description = error?.error?.description || error?.message || "Razorpay order creation failed.";
    throw new ExpressError(500, description);
  }
}

async function refundPayment({ paymentId, amountInPaise, notes }) {
  if (!paymentId) {
    throw new ExpressError(400, "Payment ID is required to issue a refund.");
  }

  if (isDemoPaymentMode()) {
    return {
      id: `rfnd_demo_${crypto.randomBytes(6).toString("hex")}`,
      payment_id: paymentId,
      amount: Math.round(Number(amountInPaise) || 0),
    };
  }

  const client = getRazorpayClient();
  const payload = {
    ...(Number.isFinite(amountInPaise) && amountInPaise >= MIN_ORDER_AMOUNT_PAISE
      ? { amount: Math.round(amountInPaise) }
      : {}),
    ...(notes ? { notes } : {}),
  };
  return client.payments.refund(paymentId, payload);
}

function createCheckoutSignature({ orderId, paymentId }) {
  const { keySecret } = getRazorpayCredentials();
  if (!orderId || !paymentId || !keySecret) {
    throw new ExpressError(503, "Payment signature secret is not configured.");
  }
  return crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

/**
 * Constant-time HMAC-SHA256 hex digest verification.
 */
function verifyHmacHexSignature(payload, signatureHeader, secret) {
  if (!payload || typeof signatureHeader !== "string" || !secret) {
    return false;
  }
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const actualBuf = Buffer.from(signatureHeader.trim(), "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  return verifyHmacHexSignature(rawBody, signatureHeader, secret);
}

function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  const { keySecret } = getRazorpayCredentials();
  if (!orderId || !paymentId || !keySecret) {
    return false;
  }
  return verifyHmacHexSignature(`${orderId}|${paymentId}`, signature, keySecret);
}

module.exports = {
  MIN_ORDER_AMOUNT_PAISE,
  RAZORPAY_HOLD_MINUTES,
  DEMO_HOLD_MINUTES,
  isDemoPaymentMode,
  getBookingHoldPolicy,
  getRazorpayCredentials,
  getRazorpayClient,
  createPaymentOrder,
  refundPayment,
  createCheckoutSignature,
  verifyHmacHexSignature,
  verifyWebhookSignature,
  verifyCheckoutSignature,
};
