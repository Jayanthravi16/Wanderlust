const { rateLimit } = require("express-rate-limit");
const { normalizeSearchTerm } = require("./listingSearch.js");

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Create a rate limiter with consistent headers and JSON/text 429 behavior.
 */
function createRateLimiter({ windowMs, limit, message, skip }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message,
    skip,
  });
}

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: parsePositiveInt(process.env.LOGIN_RATE_LIMIT_MAX, 15),
  message: "Too many login attempts. Please try again later.",
});

const signupLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  limit: parsePositiveInt(process.env.SIGNUP_RATE_LIMIT_MAX, 15),
  message: "Too many signup attempts. Please try again later.",
});

const searchLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  limit: parsePositiveInt(process.env.SEARCH_RATE_LIMIT_MAX, 30),
  message: "Too many search requests. Please slow down and try again.",
  skip: (req) => !normalizeSearchTerm(req.query.q),
});

const bookingLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  limit: parsePositiveInt(process.env.BOOKING_RATE_LIMIT_MAX, 60),
  message: "Too many booking requests. Please try again shortly.",
});

module.exports = {
  createRateLimiter,
  loginLimiter,
  signupLimiter,
  searchLimiter,
  bookingLimiter,
};
