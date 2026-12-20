const mongoose = require("mongoose");
const Schema = mongoose.Schema; // Capitalized 'Schema' is the standard convention
const listingCategories = require("../utils/listingCategories.js");

const listingSchema = new Schema({
    title: {
        type: String,
        required: true
    },
    description: String,
    image: {
        filename: String,
        url: {
            type: String,
            default: "https://images.unsplash.com/photo-1790671083750-9fe6fac0db44?q=80&w=987&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=NHwxMjA3fDA%3D",
            set: (v) => v === "" ? "https://images.unsplash.com/photo-1790671083750-9fe6fac0db44?q=80&w=987&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=NHwxMjA3fDA%3D" : v,
        }
    },
    category: {
        type: String,
        enum: listingCategories.map(({ value }) => value),
        required: true,
    },
    price: Number,
    location: String,
    country: String,
    reviews : [
        {
            type : Schema.Types.ObjectId,
            ref : "Review",
        },
    ],
    owner : {
        type : Schema.Types.ObjectId,
        ref:"User",
        required: true,
        index: true,
    },
    geometry: {
        type: {
        type: String, // Don't do `{ location: { type: String } }`
        enum: ['Point'], // 'location.type' must be 'Point'
        required: true
        },
        coordinates: {
        type: [Number],
        required: true
        }
    },
    bookingLockVersion: {
        type: Number,
        default: 0,
    },
});

const Listing = mongoose.model("Listing", listingSchema);
module.exports = Listing;