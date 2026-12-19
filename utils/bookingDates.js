const ExpressError = require("./ExpressError.js");

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_BOOKING_DAYS = 365;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/;

/**
 * Parse a YYYY-MM-DD or ISO date string into UTC year/month/day components
 * while rejecting calendar rollovers (e.g., 2027-02-30).
 */
function parseUtcDateParts(input, label) {
  if (typeof input !== "string") {
    throw new ExpressError(400, `${label} must be a valid date string`);
  }
  const match = DATE_ONLY_REGEX.exec(input.trim());
  if (!match) {
    throw new ExpressError(400, `${label} must use YYYY-MM-DD format`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const midnight = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));

  if (
    midnight.getUTCFullYear() !== year ||
    midnight.getUTCMonth() !== month - 1 ||
    midnight.getUTCDate() !== day
  ) {
    throw new ExpressError(400, `${label} is not a valid calendar date`);
  }

  return { year, month, day, midnight };
}

/**
 * Return tomorrow's UTC date string (YYYY-MM-DD) so only strictly future dates
 * are bookable when check-in starts at 00:00:00.000Z.
 */
function getMinimumBookableDateString(now = new Date()) {
  const tomorrowUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  return tomorrowUtc.toISOString().slice(0, 10);
}

/**
 * Normalize and validate check-in / check-out dates for a stay booking:
 * - Only strictly future dates (after today UTC) are allowed.
 * - Check-in is fixed at start of day (00:00:00.000Z).
 * - Check-out is fixed at end of day (23:59:59.999Z).
 * - Number of days is inclusive of both check-in and check-out dates.
 */
function parseBookingDateRange(checkInInput, checkOutInput, now = new Date()) {
  const checkInParts = parseUtcDateParts(checkInInput, "Check-in date");
  const checkOutParts = parseUtcDateParts(checkOutInput, "Check-out date");

  const todayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  );

  if (checkInParts.midnight <= todayUtc) {
    throw new ExpressError(400, "Only future dates are allowed for check-in");
  }
  if (checkOutParts.midnight < checkInParts.midnight) {
    throw new ExpressError(400, "Check-out date cannot be before check-in date");
  }

  const days =
    Math.round((checkOutParts.midnight - checkInParts.midnight) / MS_PER_DAY) + 1;

  if (days > MAX_BOOKING_DAYS) {
    throw new ExpressError(400, `Bookings cannot exceed ${MAX_BOOKING_DAYS} days`);
  }

  const checkIn = checkInParts.midnight;
  const checkOut = new Date(
    Date.UTC(
      checkOutParts.year,
      checkOutParts.month - 1,
      checkOutParts.day,
      23,
      59,
      59,
      999,
    ),
  );

  return { checkIn, checkOut, days };
}

module.exports = {
  MS_PER_DAY,
  MAX_BOOKING_DAYS,
  parseUtcDateParts,
  getMinimumBookableDateString,
  parseBookingDateRange,
};
