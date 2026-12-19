const Joi = require('joi');
const listingCategories = require("./utils/listingCategories.js");

module.exports.listingSchema = Joi.object({
    listing : Joi.object({
        title: Joi.string().required(),
        description : Joi.string().required(),
        location : Joi.string().required(),
        country : Joi.string().required(),
        category : Joi.string().valid(...listingCategories.map(({ value }) => value)).required(),
        price : Joi.number().required().min(0),
        image : Joi.object({
            filename: Joi.string().allow("", null),
            url: Joi.string().uri({ allowRelative: true }).allow("", null),
        }),
    }).required()
});

module.exports.reviewSchema = Joi.object({
    review : Joi.object({
        rating : Joi.number().required().min(1).max(5),
        comment : Joi.string().required(),
    }).required()
});

module.exports.bookingSchema = Joi.object({
    listingId: Joi.string().hex().length(24).required(),
    checkIn: Joi.string().isoDate().required(),
    checkOut: Joi.string().isoDate().required(),
    acceptTerms: Joi.valid("on", "true", "1", true).optional(),
});

module.exports.verifyPaymentSchema = Joi.object({
    razorpay_order_id: Joi.string().trim().required(),
    razorpay_payment_id: Joi.string().trim().required(),
    razorpay_signature: Joi.string().hex().required(),
});

module.exports.demoPaySchema = Joi.object({
    action: Joi.string().valid("success", "fail").required(),
});