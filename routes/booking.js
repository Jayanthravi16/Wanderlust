const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const ExpressError = require("../utils/ExpressError.js");
const { bookingSchema, verifyPaymentSchema, demoPaySchema } = require("../schema.js");
const { isLoggedIn } = require("../middleware.js");
const { bookingLimiter } = require("../utils/rateLimiters.js");
const bookingController = require("../controllers/bookings.js");

function createBodyValidator(schema) {
  return (req, res, next) => {
    const { error } = schema.validate(req.body);
    if (error) {
      const errMsg = error.details.map((el) => el.message).join(",");
      return next(new ExpressError(400, errMsg));
    }
    next();
  };
}

const validateBooking = (req, res, next) => {
  const payload = req.body?.booking || req.body;
  const { error } = bookingSchema.validate(payload);
  if (error) {
    const errMsg = error.details.map((el) => el.message).join(",");
    return next(new ExpressError(400, errMsg));
  }
  next();
};

const validatePaymentVerification = createBodyValidator(verifyPaymentSchema);
const validateDemoPay = createBodyValidator(demoPaySchema);

router.route("/")
  .get(isLoggedIn, wrapAsync(bookingController.index))
  .post(isLoggedIn, bookingLimiter, validateBooking, wrapAsync(bookingController.createBooking));

router.route("/:id")
  .get(isLoggedIn, wrapAsync(bookingController.showBooking))
  .delete(isLoggedIn, wrapAsync(bookingController.cancelBooking));

router.post(
  "/:id/verify",
  isLoggedIn,
  validatePaymentVerification,
  wrapAsync(bookingController.verifyPayment),
);

router.post(
  "/:id/demo-pay",
  isLoggedIn,
  validateDemoPay,
  wrapAsync(bookingController.demoPay),
);

module.exports = router;
