const mongoose = require("mongoose");
const User = require("../models/user.js");
const Listing = require("../models/listing.js");
const Booking = require("../models/booking.js");

const SAMPLE_LISTINGS = [
  {
    title: "K6 Oceanfront Villa",
    description: "Benchmark oceanfront villa",
    category: "villa",
    price: 3500,
    location: "Goa",
    country: "India",
    geometry: { type: "Point", coordinates: [73.8567, 15.2993] },
  },
  {
    title: "K6 Alpine Ridge Cabin",
    description: "Benchmark alpine ridge cabin",
    category: "cabin",
    price: 2800,
    location: "Manali",
    country: "India",
    geometry: { type: "Point", coordinates: [77.1892, 32.2432] },
  },
  {
    title: "K6 City Loft Suite",
    description: "Benchmark city loft",
    category: "city-stay",
    price: 4200,
    location: "Bengaluru",
    country: "India",
    geometry: { type: "Point", coordinates: [77.5946, 12.9716] },
  },
  {
    title: "K6 Backwater Retreat",
    description: "Benchmark backwater retreat",
    category: "resort",
    price: 3100,
    location: "Alleppey",
    country: "India",
    geometry: { type: "Point", coordinates: [76.3388, 9.4981] },
  },
  {
    title: "K6 Hilltop Sanctuary",
    description: "Benchmark hilltop sanctuary",
    category: "hill-station",
    price: 2600,
    location: "Munnar",
    country: "India",
    geometry: { type: "Point", coordinates: [77.0595, 10.0889] },
  },
];

async function seedBenchmarkData() {
  const dbUrl =
    process.env.MONGODB_URL || "mongodb://mongo:27017/wanderlust?replicaSet=rs0";
  await mongoose.connect(dbUrl);

  let owner = await User.findOne({ username: "k6_host" });
  if (!owner) {
    owner = await User.register(
      new User({ username: "k6_host", email: "k6_host@example.com" }),
      "K6HostPass123!",
    );
  }

  // Clean previous benchmark runs so the contested slot and disjoint dates start fresh
  const existingListings = await Listing.find({ owner: owner._id }).select("_id");
  const existingIds = existingListings.map((doc) => doc._id);
  if (existingIds.length > 0) {
    await Booking.deleteMany({ listing: { $in: existingIds } });
    await Listing.deleteMany({ _id: { $in: existingIds } });
  }
  await User.deleteMany({ username: /^k6_guest_/ });

  const inserted = await Listing.insertMany(
    SAMPLE_LISTINGS.map((item) => ({
      ...item,
      owner: owner._id,
    })),
  );

  // Print comma-separated IDs on stdout for k6 LISTING_IDS ingestion
  console.log(inserted.map((doc) => String(doc._id)).join(","));
  await mongoose.disconnect();
}

seedBenchmarkData().catch(async (err) => {
  console.error("Failed to seed benchmark data:", err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
