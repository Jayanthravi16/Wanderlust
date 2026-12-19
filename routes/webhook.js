const express = require("express");
const router = express.Router();
const wrapAsync = require("../utils/wrapAsync.js");
const webhookController = require("../controllers/webhooks.js");

router.post("/razorpay", wrapAsync(webhookController.handleRazorpayWebhook));

module.exports = router;
