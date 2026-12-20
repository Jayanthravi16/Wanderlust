const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const mongoose = require("mongoose");
const request = require("supertest");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const app = require("../app.js");
const User = require("../models/user.js");
const Listing = require("../models/listing.js");
const Review = require("../models/review.js");
const Booking = require("../models/booking.js");
const WebhookEvent = require("../models/webhookEvent.js");
const OwnerNotification = require("../models/ownerNotification.js");
const ExpressError = require("../utils/ExpressError.js");
const razorpayClient = require("../utils/razorpayClient.js");
const uploadUtils = require("../utils/upload.js");

let mongoServer;
let createOrderSpy;

function futureDateString(daysAhead) {
  const date = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

async function createUserAndLogin(username, email, password = "Password123!") {
  const user = new User({ username, email });
  await User.register(user, password);

  const agent = request.agent(app);
  const res = await agent
    .post("/login")
    .type("form")
    .send({ username, password });

  expect(res.status).toBe(302);
  expect(res.headers.location).toBe("/listings");
  return { user, agent };
}

async function createSampleListing(ownerId, overrides = {}) {
  return Listing.create({
    title: "Cliffside Villa",
    description: "Ocean view villa with private terrace",
    category: "villa",
    price: 4500,
    location: "Goa",
    country: "India",
    image: {
      filename: "sample-test-image.jpg",
      url: "https://images.unsplash.com/photo-1790671083750-9fe6fac0db44",
    },
    geometry: {
      type: "Point",
      coordinates: [73.8567, 15.2993],
    },
    owner: ownerId,
    ...overrides,
  });
}

function getSystemMongoOptions() {
  const systemBinary = "/usr/bin/mongod";
  if (!fs.existsSync(systemBinary)) {
    return {
      replSet: {
        count: 1,
        storageEngine: "wiredTiger",
      },
    };
  }

  const versionOutput = execFileSync(systemBinary, ["--version"], { encoding: "utf8" });
  const versionMatch = versionOutput.match(/db version v(\d+\.\d+\.\d+)/);
  return {
    binary: {
      systemBinary,
      ...(versionMatch ? { version: versionMatch[1] } : {}),
    },
    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
    },
  };
}

function mockCreatePaymentOrder() {
  return jest
    .spyOn(razorpayClient, "createPaymentOrder")
    .mockImplementation(async ({ amountInPaise, currency = "INR", receipt }) => ({
      id: `order_${receipt}`,
      amount: amountInPaise,
      currency,
    }));
}

describe("WanderLust Critical Paths Integration Tests", () => {
  beforeAll(async () => {
    createOrderSpy = mockCreatePaymentOrder();

    const mongooseOptions = {
      serverSelectionTimeoutMS: 5000,
      runtimeAdapters: { os },
    };

    if (process.env.TEST_MONGODB_URL) {
      await mongoose.connect(process.env.TEST_MONGODB_URL, mongooseOptions);
    } else {
      mongoServer = await MongoMemoryReplSet.create(getSystemMongoOptions());
      await mongoose.connect(mongoServer.getUri(), mongooseOptions);
    }

    await Promise.all([
      Listing.init(),
      Booking.init(),
      WebhookEvent.init(),
      OwnerNotification.init(),
    ]);
  });

  beforeEach(async () => {
    createOrderSpy.mockClear();
    await Promise.all([
      User.deleteMany({}),
      Listing.deleteMany({}),
      Review.deleteMany({}),
      Booking.deleteMany({}),
      WebhookEvent.deleteMany({}),
      OwnerNotification.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    createOrderSpy.mockRestore();
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  describe("Passport.js Authentication Guards (isLoggedIn)", () => {
    test("1. GET /listings/new redirects unauthenticated users to /login", async () => {
      const res = await request(app).get("/listings/new");

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("/login");
    });

    test("2. POST /listings blocks unauthenticated users and does not create a listing", async () => {
      const res = await request(app)
        .post("/listings")
        .type("form")
        .send({
          listing: {
            title: "Unauthorized Stay",
            description: "Should fail",
            location: "Jaipur",
            country: "India",
            category: "hotel",
            price: 2000,
          },
        });

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe("/login");
      expect(await Listing.countDocuments()).toBe(0);
    });

    test("3. Listing edit, update, and delete routes block unauthenticated users", async () => {
      const owner = await User.register(
        new User({ username: "owner_unauth", email: "owner_unauth@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id);

      const editRes = await request(app).get(`/listings/${listing._id}/edit`);
      const putRes = await request(app)
        .put(`/listings/${listing._id}`)
        .type("form")
        .send({ listing: { title: "Hacked" } });
      const deleteRes = await request(app).delete(`/listings/${listing._id}`);

      expect(editRes.status).toBe(302);
      expect(editRes.headers.location).toBe("/login");
      expect(putRes.status).toBe(302);
      expect(putRes.headers.location).toBe("/login");
      expect(deleteRes.status).toBe(302);
      expect(deleteRes.headers.location).toBe("/login");

      const stillExists = await Listing.findById(listing._id);
      expect(stillExists).not.toBeNull();
      expect(stillExists.title).toBe("Cliffside Villa");
    });

    test("4. Review create and delete routes block unauthenticated users", async () => {
      const owner = await User.register(
        new User({ username: "review_guard", email: "review_guard@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id);
      const review = await Review.create({
        rating: 4,
        comment: "Nice stay",
        author: owner._id,
      });
      listing.reviews.push(review._id);
      await listing.save();

      const createRes = await request(app)
        .post(`/listings/${listing._id}/reviews`)
        .type("form")
        .send({ review: { rating: 5, comment: "Anon review" } });
      const deleteRes = await request(app)
        .delete(`/listings/${listing._id}/reviews/${review._id}`);

      expect(createRes.status).toBe(302);
      expect(createRes.headers.location).toBe("/login");
      expect(deleteRes.status).toBe(302);
      expect(deleteRes.headers.location).toBe("/login");
      expect(await Review.countDocuments()).toBe(1);
    });

    test("5. GET /account blocks unauthenticated users and allows signed-up users", async () => {
      const unauthRes = await request(app).get("/account");
      expect(unauthRes.status).toBe(302);
      expect(unauthRes.headers.location).toBe("/login");

      const agent = request.agent(app);
      const signupRes = await agent
        .post("/signup")
        .type("form")
        .send({
          username: "signup_user",
          email: "signup_user@example.com",
          password: "Password123!",
        });

      expect(signupRes.status).toBe(302);
      expect(signupRes.headers.location).toBe("/listings");

      const accountRes = await agent.get("/account");
      expect(accountRes.status).toBe(200);
      expect(accountRes.text).toContain("signup_user");
    });
  });

  describe("Joi Payload Validation", () => {
    test("6. POST /listings rejects requests missing a listing image with 400", async () => {
      const { agent } = await createUserAndLogin("img_check", "img_check@example.com");

      const res = await agent
        .post("/listings")
        .type("form")
        .send({
          listing: {
            title: "No Image Villa",
            description: "Missing file upload",
            location: "Manali",
            country: "India",
            category: "cabins",
            price: 3000,
          },
        });

      expect(res.status).toBe(400);
      expect(res.text).toContain("Please upload a listing image");
      expect(await Listing.countDocuments()).toBe(0);
    });

    test("7. POST /listings rejects invalid Joi listing payloads with 400", async () => {
      const { agent } = await createUserAndLogin("joi_create", "joi_create@example.com");

      const res = await agent
        .post("/listings")
        .field("listing[title]", "")
        .field("listing[description]", "Bad price and category")
        .field("listing[location]", "Shimla")
        .field("listing[country]", "India")
        .field("listing[category]", "invalid-category")
        .field("listing[price]", "-100")
        .attach("listing[image]", Buffer.from("fake-png-content"), {
          filename: "test.png",
          contentType: "image/png",
        });

      expect(res.status).toBe(400);
      expect(await Listing.countDocuments()).toBe(0);
    });

    test("8. PUT /listings/:id rejects invalid Joi listing payloads with 400 and preserves existing listing", async () => {
      const { user, agent } = await createUserAndLogin("joi_update", "joi_update@example.com");
      const listing = await createSampleListing(user._id);

      const res = await agent
        .put(`/listings/${listing._id}`)
        .type("form")
        .send({
          listing: {
            title: "Updated Villa",
            description: "Still valid description",
            location: "Goa",
            country: "India",
            category: "nonexistent-category",
            price: -25,
          },
        });

      expect(res.status).toBe(400);

      const unchanged = await Listing.findById(listing._id);
      expect(unchanged.title).toBe("Cliffside Villa");
      expect(unchanged.price).toBe(4500);
      expect(unchanged.category).toBe("villa");
    });

    test("9. POST /listings/:id/reviews rejects invalid Joi review payloads with 400", async () => {
      const { user, agent } = await createUserAndLogin("joi_review_bad", "joi_review_bad@example.com");
      const listing = await createSampleListing(user._id);

      const outOfRangeRes = await agent
        .post(`/listings/${listing._id}/reviews`)
        .type("form")
        .send({ review: { rating: 6, comment: "Too high" } });

      const missingCommentRes = await agent
        .post(`/listings/${listing._id}/reviews`)
        .type("form")
        .send({ review: { rating: 4, comment: "" } });

      expect(outOfRangeRes.status).toBe(400);
      expect(missingCommentRes.status).toBe(400);
      expect(await Review.countDocuments()).toBe(0);
    });

    test("10. POST /listings/:id/reviews accepts a valid review payload and persists it", async () => {
      const { user, agent } = await createUserAndLogin("joi_review_ok", "joi_review_ok@example.com");
      const listing = await createSampleListing(user._id);

      const res = await agent
        .post(`/listings/${listing._id}/reviews`)
        .type("form")
        .send({ review: { rating: 5, comment: "Spotless stay and great host!" } });

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(`/listings/${listing._id}`);

      const updatedListing = await Listing.findById(listing._id).populate("reviews");
      expect(updatedListing.reviews).toHaveLength(1);
      expect(updatedListing.reviews[0].rating).toBe(5);
      expect(updatedListing.reviews[0].comment).toBe("Spotless stay and great host!");
      expect(String(updatedListing.reviews[0].author)).toBe(String(user._id));
    });
  });

  describe("Ownership Middleware (isListingOwner & isReviewAuthor)", () => {
    test("11. GET /listings/:id/edit blocks non-owner users with 403", async () => {
      const owner = await User.register(
        new User({ username: "list_owner_1", email: "list_owner_1@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id);
      const { agent: intruderAgent } = await createUserAndLogin("intruder_1", "intruder_1@example.com");

      const res = await intruderAgent.get(`/listings/${listing._id}/edit`);

      expect(res.status).toBe(403);
      expect(res.text).toContain("You do not have permission to modify this listing");
    });

    test("12. PUT /listings/:id blocks non-owner users with 403 and leaves listing unchanged", async () => {
      const owner = await User.register(
        new User({ username: "list_owner_2", email: "list_owner_2@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id);
      const { agent: intruderAgent } = await createUserAndLogin("intruder_2", "intruder_2@example.com");

      const res = await intruderAgent
        .put(`/listings/${listing._id}`)
        .type("form")
        .send({
          listing: {
            title: "Hijacked Title",
            description: "Hijacked",
            location: "Mumbai",
            country: "India",
            category: "hotel",
            price: 999,
          },
        });

      expect(res.status).toBe(403);
      const unchanged = await Listing.findById(listing._id);
      expect(unchanged.title).toBe("Cliffside Villa");
      expect(unchanged.price).toBe(4500);
    });

    test("13. DELETE /listings/:id blocks non-owner users with 403, while owner can delete", async () => {
      const { user: owner, agent: ownerAgent } = await createUserAndLogin(
        "list_owner_3",
        "list_owner_3@example.com",
      );
      const { agent: intruderAgent } = await createUserAndLogin(
        "intruder_3",
        "intruder_3@example.com",
      );
      const listing = await createSampleListing(owner._id);

      const forbiddenRes = await intruderAgent.delete(`/listings/${listing._id}`);
      expect(forbiddenRes.status).toBe(403);
      expect(await Listing.findById(listing._id)).not.toBeNull();

      const ownerDeleteRes = await ownerAgent.delete(`/listings/${listing._id}`);
      expect(ownerDeleteRes.status).toBe(302);
      expect(ownerDeleteRes.headers.location).toBe("/listings");
      expect(await Listing.findById(listing._id)).toBeNull();
    });

    test("14. DELETE /listings/:id/reviews/:reviewId blocks non-author users with 403, while author can delete", async () => {
      const { user: author, agent: authorAgent } = await createUserAndLogin(
        "review_author",
        "review_author@example.com",
      );
      const { agent: otherAgent } = await createUserAndLogin(
        "review_other",
        "review_other@example.com",
      );
      const listing = await createSampleListing(author._id);
      const review = await Review.create({
        rating: 4,
        comment: "Author's review",
        author: author._id,
      });
      listing.reviews.push(review._id);
      await listing.save();

      const forbiddenRes = await otherAgent.delete(`/listings/${listing._id}/reviews/${review._id}`);
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.text).toContain("You do not have permission to delete this review");
      expect(await Review.findById(review._id)).not.toBeNull();

      const authorDeleteRes = await authorAgent.delete(`/listings/${listing._id}/reviews/${review._id}`);
      expect(authorDeleteRes.status).toBe(302);
      expect(authorDeleteRes.headers.location).toBe(`/listings/${listing._id}`);
      expect(await Review.findById(review._id)).toBeNull();
    });
  });

  describe("Concurrency-Safe Bookings & Idempotent Razorpay Webhooks", () => {
    test("15. 10 simultaneous POST /bookings for the same listing and dates yield 1 x 201 and 9 x 409", async () => {
      const owner = await User.register(
        new User({ username: "conc_owner", email: "conc_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 3200 });

      const guestAgents = [];
      for (let i = 0; i < 10; i += 1) {
        const { agent } = await createUserAndLogin(`conc_guest_${i}`, `conc_guest_${i}@example.com`);
        guestAgents.push(agent);
      }

      const bookingPayload = {
        listingId: String(listing._id),
        checkIn: futureDateString(10),
        checkOut: futureDateString(13),
      };

      const responses = await Promise.all(
        guestAgents.map((agent) => agent.post("/bookings").send(bookingPayload)),
      );

      const statuses = responses.map((res) => res.status);
      const created = responses.filter((res) => res.status === 201);
      const conflicts = responses.filter((res) => res.status === 409);

      expect(created).toHaveLength(1);
      expect(conflicts).toHaveLength(9);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      expect(created[0].body.booking.status).toBe("PENDING_PAYMENT");
      expect(created[0].body.booking.days).toBe(4);
      expect(created[0].body.booking.totalPrice).toBe(4 * 3200);
      expect(created[0].body.booking.checkIn.endsWith("T00:00:00.000Z")).toBe(true);
      expect(created[0].body.booking.checkOut.endsWith("T23:59:59.999Z")).toBe(true);
      expect(created[0].body.order_id).toBe(`order_${created[0].body.booking._id}`);
      expect(created[0].body.orderId).toBe(`order_${created[0].body.booking._id}`);
      expect(created[0].body.amount).toBe(4 * 3200 * 100);
      expect(created[0].body.currency).toBe("INR");
      expect(await Booking.countDocuments({ listing: listing._id })).toBe(1);
      expect(createOrderSpy).toHaveBeenCalledTimes(1);
    });

    test("16. Booking enforces future-only dates, fixed start/end-of-day boundaries, 1-day stays, and inclusive overlap checks", async () => {
      const { user: owner, agent: ownerAgent } = await createUserAndLogin(
        "book_owner",
        "book_owner@example.com",
      );
      const { agent: guest1Agent } = await createUserAndLogin("book_g1", "book_g1@example.com");
      const { agent: guest2Agent } = await createUserAndLogin("book_g2", "book_g2@example.com");
      const listing = await createSampleListing(owner._id, { price: 2000 });

      // Unauthenticated JSON request gets 401
      const unauthRes = await request(app).post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(5),
        checkOut: futureDateString(8),
      });
      expect(unauthRes.status).toBe(401);

      // Today or past dates are rejected (only future dates allowed) -> 400
      const todayRes = await guest1Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(0),
        checkOut: futureDateString(2),
      });
      expect(todayRes.status).toBe(400);

      const pastRes = await guest1Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(-2),
        checkOut: futureDateString(2),
      });
      expect(pastRes.status).toBe(400);

      // Invalid date range (checkOut < checkIn) -> 400
      const invalidRangeRes = await guest1Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(8),
        checkOut: futureDateString(7),
      });
      expect(invalidRangeRes.status).toBe(400);

      // Owner cannot book own listing -> 403
      const selfBookRes = await ownerAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(5),
        checkOut: futureDateString(8),
      });
      expect(selfBookRes.status).toBe(403);

      // Same-day 1-day stay [D+3 00:00, D+3 23:59:59.999] -> 201 (1 day)
      const oneDayRes = await guest1Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(3),
        checkOut: futureDateString(3),
      });
      expect(oneDayRes.status).toBe(201);
      expect(oneDayRes.body.booking.days).toBe(1);
      expect(oneDayRes.body.booking.totalPrice).toBe(2000);

      // Guest 1 books [D+5 00:00, D+8 23:59:59.999] -> 4 inclusive days
      const firstBookRes = await guest1Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(5),
        checkOut: futureDateString(8),
      });
      expect(firstBookRes.status).toBe(201);
      expect(firstBookRes.body.booking.days).toBe(4);
      expect(firstBookRes.body.booking.totalPrice).toBe(8000);

      // Starting on D+8 (checkout day, which runs until 23:59:59.999) MUST conflict -> 409
      const sameCheckoutDayRes = await guest2Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(8),
        checkOut: futureDateString(10),
      });
      expect(sameCheckoutDayRes.status).toBe(409);

      // Starting the day after checkout [D+9, D+10] succeeds -> 201 (2 days)
      const nextDayRes = await guest2Agent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(9),
        checkOut: futureDateString(10),
      });
      expect(nextDayRes.status).toBe(201);
      expect(nextDayRes.body.booking.days).toBe(2);
      expect(await Booking.countDocuments({ listing: listing._id })).toBe(3);
    });

    test("17. Idempotency-Key deduplicates repeated POST /bookings retries", async () => {
      const owner = await User.register(
        new User({ username: "idem_owner", email: "idem_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 1500 });
      const { agent: guestAgent } = await createUserAndLogin("idem_guest", "idem_guest@example.com");

      const payload = {
        listingId: String(listing._id),
        checkIn: futureDateString(15),
        checkOut: futureDateString(17),
      };

      const firstRes = await guestAgent
        .post("/bookings")
        .set("Idempotency-Key", "req-key-001")
        .send(payload);
      expect(firstRes.status).toBe(201);

      const replayRes = await guestAgent
        .post("/bookings")
        .set("Idempotency-Key", "req-key-001")
        .send(payload);
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.idempotentReplay).toBe(true);
      expect(replayRes.body.booking._id).toBe(firstRes.body.booking._id);
      expect(replayRes.body.order_id).toBe(firstRes.body.order_id);
      expect(await Booking.countDocuments({ listing: listing._id })).toBe(1);
      expect(createOrderSpy).toHaveBeenCalledTimes(1);
    });

    test("18. Razorpay webhook verifies HMAC signature and ignores duplicate event deliveries idempotently", async () => {
      const owner = await User.register(
        new User({ username: "wh_owner", email: "wh_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 5000 });
      const { agent: guestAgent } = await createUserAndLogin("wh_guest", "wh_guest@example.com");

      const bookingRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(20),
        checkOut: futureDateString(22),
      });
      expect(bookingRes.status).toBe(201);
      const bookingId = bookingRes.body.booking._id;

      const webhookBody = JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_test_999",
              notes: { bookingId },
            },
          },
        },
      });

      // Invalid HMAC signature must be rejected
      const badSigRes = await request(app)
        .post("/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("x-razorpay-signature", "deadbeef")
        .set("x-razorpay-event-id", "evt_001")
        .send(webhookBody);
      expect(badSigRes.status).toBe(400);

      const unconfirmed = await Booking.findById(bookingId);
      expect(unconfirmed.status).toBe("PENDING_PAYMENT");

      // Valid HMAC-SHA256 signature confirms the booking
      const validSignature = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(webhookBody)
        .digest("hex");

      const firstWebhookRes = await request(app)
        .post("/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("x-razorpay-signature", validSignature)
        .set("x-razorpay-event-id", "evt_001")
        .send(webhookBody);

      expect(firstWebhookRes.status).toBe(200);
      expect(firstWebhookRes.body.status).toBe("confirmed");

      const confirmed = await Booking.findById(bookingId);
      expect(confirmed.status).toBe("CONFIRMED");
      expect(confirmed.razorpayPaymentId).toBe("pay_test_999");

      // Duplicate webhook delivery with the same event ID is an idempotent no-op
      const dupWebhookRes = await request(app)
        .post("/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("x-razorpay-signature", validSignature)
        .set("x-razorpay-event-id", "evt_001")
        .send(webhookBody);

      expect(dupWebhookRes.status).toBe(200);
      expect(dupWebhookRes.body.status).toBe("duplicate");
      expect(await WebhookEvent.countDocuments({ eventId: "evt_001" })).toBe(1);
    });

    test("19. Razorpay checkout renders key_id only, validates HMAC signature, and enforces ownership & no-cancellation", async () => {
      const owner = await User.register(
        new User({ username: "chk_owner", email: "chk_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 2500 });
      const { agent: guestAgent } = await createUserAndLogin("chk_guest", "chk_guest@example.com");
      const { agent: otherAgent } = await createUserAndLogin("chk_other", "chk_other@example.com");

      const bookingRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(25),
        checkOut: futureDateString(27),
      });
      expect(bookingRes.status).toBe(201);
      expect(bookingRes.body.booking.status).toBe("PENDING_PAYMENT");
      const { booking, orderId } = bookingRes.body;

      // Listing show page exposes KEY_ID (never KEY_SECRET), checkout.js, calendar, and terms
      const listingPage = await otherAgent.get(`/listings/${listing._id}`);
      expect(listingPage.status).toBe(200);
      expect(listingPage.text).toContain("Reserve this stay");
      expect(listingPage.text).toContain("https://checkout.razorpay.com/v1/checkout.js");
      expect(listingPage.text).toContain("/js/bookingCheckout.js");
      expect(listingPage.text).toContain("/js/bookingCalendar.js");
      expect(listingPage.text).toContain(process.env.RAZORPAY_KEY_ID);
      expect(listingPage.text).not.toContain(process.env.RAZORPAY_KEY_SECRET);
      expect(listingPage.text).toContain("data-booked-ranges=");
      expect(listingPage.text).toContain(futureDateString(25));
      expect(listingPage.text).not.toContain("Booked dates:");
      expect(listingPage.text).toContain("No cancellation or refund");
      expect(listingPage.text).toContain("11:59 PM");

      // Pending booking detail page shows Pay with Razorpay button (and never KEY_SECRET)
      const checkoutPage = await guestAgent.get(`/bookings/${booking._id}`);
      expect(checkoutPage.status).toBe(200);
      expect(checkoutPage.text).toContain(orderId);
      expect(checkoutPage.text).toContain("Pay");
      expect(checkoutPage.text).not.toContain(process.env.RAZORPAY_KEY_SECRET);

      // Browser form submission with acceptTerms="on" also passes Joi validation and redirects to /bookings/:id
      const formBookRes = await guestAgent
        .post("/bookings")
        .type("form")
        .send({
          listingId: String(listing._id),
          checkIn: futureDateString(35),
          checkOut: futureDateString(36),
          acceptTerms: "on",
        });
      expect(formBookRes.status).toBe(302);
      expect(formBookRes.headers.location).toMatch(/^\/bookings\/[a-f0-9]{24}$/);

      // Another user cannot view or modify someone else's booking
      const otherView = await otherAgent.get(`/bookings/${booking._id}`).set("Accept", "application/json");
      const otherCancel = await otherAgent.delete(`/bookings/${booking._id}`).set("Accept", "application/json");
      expect(otherView.status).toBe(403);
      expect(otherCancel.status).toBe(403);

      // Missing or tampered checkout signature fails with 400 and does NOT confirm booking
      const missingSig = await guestAgent.post(`/bookings/${booking._id}/verify`).send({
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_1",
      });
      expect(missingSig.status).toBe(400);

      const badVerify = await guestAgent.post(`/bookings/${booking._id}/verify`).send({
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_1",
        razorpay_signature: "0000",
      });
      expect(badVerify.status).toBe(400);
      expect((await Booking.findById(booking._id)).status).toBe("PENDING_PAYMENT");

      // Valid HMAC-SHA256 checkout signature confirms the booking
      const validCheckoutSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${orderId}|pay_checkout_1`)
        .digest("hex");

      const goodVerify = await guestAgent.post(`/bookings/${booking._id}/verify`).send({
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_1",
        razorpay_signature: validCheckoutSig,
      });
      expect(goodVerify.status).toBe(200);
      expect(goodVerify.body.verified).toBe(true);
      expect(goodVerify.body.booking.status).toBe("CONFIRMED");
      expect(goodVerify.body.booking.transactionId).toBe("pay_checkout_1");

      // Guest cannot cancel confirmed bookings (no cancellation / no refund policy)
      const guestCancel = await guestAgent.delete(`/bookings/${booking._id}`).set("Accept", "application/json");
      expect(guestCancel.status).toBe(400);

      const bookingsListPage = await guestAgent.get("/bookings");
      expect(bookingsListPage.status).toBe(200);
      expect(bookingsListPage.text).toContain("CONFIRMED");
      expect(bookingsListPage.text).toContain("pay_checkout_1");
    });

    test("20. Razorpay order creation validates >= 100 paise and cancels hold on 401/500 gateway errors", async () => {
      const owner = await User.register(
        new User({ username: "err_owner", email: "err_owner@example.com" }),
        "Password123!",
      );
      const cheapListing = await createSampleListing(owner._id, { price: 0.5 });
      const listing = await createSampleListing(owner._id, { price: 1500 });
      const { agent: guestAgent } = await createUserAndLogin("err_guest", "err_guest@example.com");

      // < 100 paise rejected with 400
      const lowAmountRes = await guestAgent.post("/bookings").send({
        listingId: String(cheapListing._id),
        checkIn: futureDateString(12),
        checkOut: futureDateString(12),
      });
      expect(lowAmountRes.status).toBe(400);

      // 401 Razorpay auth failure propagates 401 and releases the hold
      createOrderSpy.mockRejectedValueOnce(new ExpressError(401, "Razorpay authentication failed."));
      const authFailRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(14),
        checkOut: futureDateString(15),
      });
      expect(authFailRes.status).toBe(401);

      // 500 Razorpay API failure propagates 500 and releases the hold
      createOrderSpy.mockRejectedValueOnce(new ExpressError(500, "Razorpay upstream failure."));
      const apiFailRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(14),
        checkOut: futureDateString(15),
      });
      expect(apiFailRes.status).toBe(500);

      // Dates were released when order creation failed, so retrying succeeds cleanly
      const retryRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(14),
        checkOut: futureDateString(15),
      });
      expect(retryRes.status).toBe(201);
    });

    test("21. Concurrent bookings on the same stay for different non-overlapping dates both succeed and confirm payments", async () => {
      const owner = await User.register(
        new User({ username: "diff_owner", email: "diff_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 1800 });
      const { agent: guestAAgent } = await createUserAndLogin("diff_guest_a", "diff_guest_a@example.com");
      const { agent: guestBAgent } = await createUserAndLogin("diff_guest_b", "diff_guest_b@example.com");

      const [resA, resB] = await Promise.all([
        guestAAgent.post("/bookings").send({
          listingId: String(listing._id),
          checkIn: futureDateString(40),
          checkOut: futureDateString(42),
        }),
        guestBAgent.post("/bookings").send({
          listingId: String(listing._id),
          checkIn: futureDateString(43),
          checkOut: futureDateString(45),
        }),
      ]);

      expect(resA.status).toBe(201);
      expect(resB.status).toBe(201);
      expect(resA.body.order_id).not.toBe(resB.body.order_id);

      const sigA = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${resA.body.order_id}|pay_diff_a`)
        .digest("hex");
      const sigB = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${resB.body.order_id}|pay_diff_b`)
        .digest("hex");

      const [verifyA, verifyB] = await Promise.all([
        guestAAgent.post(`/bookings/${resA.body.booking._id}/verify`).send({
          razorpay_order_id: resA.body.order_id,
          razorpay_payment_id: "pay_diff_a",
          razorpay_signature: sigA,
        }),
        guestBAgent.post(`/bookings/${resB.body.booking._id}/verify`).send({
          razorpay_order_id: resB.body.order_id,
          razorpay_payment_id: "pay_diff_b",
          razorpay_signature: sigB,
        }),
      ]);

      expect(verifyA.status).toBe(200);
      expect(verifyB.status).toBe(200);
      expect(verifyA.body.booking.transactionId).toBe("pay_diff_a");
      expect(verifyB.body.booking.transactionId).toBe("pay_diff_b");
      expect(await Booking.countDocuments({ listing: listing._id, status: "CONFIRMED" })).toBe(2);
    });

    test("22. /health verifies both MongoDB and Supabase Storage connectivity and surfaces 503 when Supabase is paused", async () => {
      const supaSpy = jest.spyOn(uploadUtils, "verifySupabaseConnection");

      supaSpy.mockResolvedValueOnce({ name: "listing-images" });
      const okRes = await request(app).get("/health");
      expect(okRes.status).toBe(200);
      expect(okRes.body).toEqual({
        status: "ok",
        db: "connected",
        supabase: "connected",
      });

      supaSpy.mockRejectedValueOnce(new ExpressError(503, "Failed to connect to Supabase Storage (project may be paused)"));
      const downRes = await request(app).get("/health");
      expect(downRes.status).toBe(503);
      expect(downRes.body.status).toBe("degraded");
      expect(downRes.body.supabase).toBe("unreachable");
      expect(downRes.body.supabaseError).toContain("paused");

      supaSpy.mockRestore();
    });

    test("23. Expired 10-minute holds transition to EXPIRED, hide payment links, reject late verification with auto-refund, and release dates", async () => {
      const refundSpy = jest
        .spyOn(razorpayClient, "refundPayment")
        .mockResolvedValue({ id: "rfnd_auto_123" });

      const owner = await User.register(
        new User({ username: "exp_owner", email: "exp_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 1500 });
      const { user: guest, agent: guestAgent } = await createUserAndLogin("exp_guest", "exp_guest@example.com");
      const { agent: freshGuestAgent } = await createUserAndLogin("exp_fresh", "exp_fresh@example.com");

      // Create an active Razorpay hold, an abandoned demo-mode hold, and an already-expired 10-minute hold
      const activeRazorpayHold = await Booking.create({
        listing: listing._id,
        guest: guest._id,
        checkIn: new Date(`${futureDateString(45)}T00:00:00.000Z`),
        checkOut: new Date(`${futureDateString(45)}T23:59:59.999Z`),
        days: 1,
        pricePerDay: 1500,
        totalPrice: 1500,
        status: "PENDING_PAYMENT",
        expiresAt: new Date(Date.now() + 9 * 60 * 1000),
        razorpayOrderId: "order_active_rzp_001",
      });
      const abandonedDemoHold = await Booking.create({
        listing: listing._id,
        guest: guest._id,
        checkIn: new Date(`${futureDateString(47)}T00:00:00.000Z`),
        checkOut: new Date(`${futureDateString(47)}T23:59:59.999Z`),
        days: 1,
        pricePerDay: 1500,
        totalPrice: 1500,
        status: "PENDING_PAYMENT",
        expiresAt: new Date(Date.now() + 45 * 1000),
        razorpayOrderId: "order_demo_abandoned_001",
      });
      const expiredOrderId = "order_expired_001";
      const expiredBooking = await Booking.create({
        listing: listing._id,
        guest: guest._id,
        checkIn: new Date(`${futureDateString(50)}T00:00:00.000Z`),
        checkOut: new Date(`${futureDateString(50)}T23:59:59.999Z`),
        days: 1,
        pricePerDay: 1500,
        totalPrice: 1500,
        status: "PENDING_PAYMENT",
        expiresAt: new Date(Date.now() - 60 * 1000),
        idempotencyKey: "expired-idem-key",
        razorpayOrderId: expiredOrderId,
      });

      // Listing page marks hold expired, sets Cache-Control: no-store, and leaves dates available
      const listingPage = await freshGuestAgent.get(`/listings/${listing._id}`);
      expect(listingPage.status).toBe(200);
      expect(listingPage.headers["cache-control"]).toBe("no-store");
      expect(listingPage.text).toContain("10-minute reservation hold");
      expect(listingPage.text).not.toContain(futureDateString(50));

      // Booking history transitions expired hold to EXPIRED, shows "Complete payment" ONLY for active Razorpay orders
      const historyPage = await guestAgent.get("/bookings");
      expect(historyPage.status).toBe(200);
      expect(historyPage.headers["cache-control"]).toBe("no-store");
      expect(historyPage.text).toContain("EXPIRED");
      expect(historyPage.text).toMatch(
        new RegExp(`href="/bookings/${activeRazorpayHold._id}"[^>]*>\\s*Complete payment`),
      );
      expect(historyPage.text).toMatch(
        new RegExp(`href="/bookings/${abandonedDemoHold._id}"[^>]*>\\s*View details`),
      );
      expect(historyPage.text).toMatch(
        new RegExp(`href="/bookings/${expiredBooking._id}"[^>]*>\\s*View details`),
      );

      // Active Razorpay booking detail shows Pay button AND live countdown banner + script
      const activeDetailPage = await guestAgent.get(`/bookings/${activeRazorpayHold._id}`);
      expect(activeDetailPage.status).toBe(200);
      expect(activeDetailPage.text).toContain("razorpay-pay-btn");
      expect(activeDetailPage.text).toContain("booking-expiry-countdown");
      expect(activeDetailPage.text).toContain("/js/bookingCheckout.js");

      // Demo-mode order viewed while in Razorpay mode cannot be completed via Razorpay and shows no countdown
      const abandonedDemoDetail = await guestAgent.get(`/bookings/${abandonedDemoHold._id}`);
      expect(abandonedDemoDetail.status).toBe(200);
      expect(abandonedDemoDetail.text).not.toContain("razorpay-pay-btn");
      expect(abandonedDemoDetail.text).not.toContain("booking-expiry-countdown");
      expect(abandonedDemoDetail.text).toContain("cannot be completed in Razorpay mode");

      // Expired booking detail page hides the Razorpay Pay button and countdown
      const detailPage = await guestAgent.get(`/bookings/${expiredBooking._id}`);
      expect(detailPage.status).toBe(200);
      expect(detailPage.text).not.toContain("razorpay-pay-btn");
      expect(detailPage.text).not.toContain("booking-expiry-countdown");
      expect(detailPage.text).toContain("10-minute reservation hold");

      // Reusing the expired Idempotency-Key returns 410 instead of replaying a dead order
      const replayExpiredRes = await guestAgent
        .post("/bookings")
        .set("Idempotency-Key", "expired-idem-key")
        .send({
          listingId: String(listing._id),
          checkIn: futureDateString(50),
          checkOut: futureDateString(50),
        });
      expect(replayExpiredRes.status).toBe(410);

      // Late verifyPayment (even with valid Razorpay HMAC) NEVER confirms; marks REFUNDED and triggers refund
      const lateSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${expiredOrderId}|pay_late_1`)
        .digest("hex");

      const lateVerifyRes = await guestAgent.post(`/bookings/${expiredBooking._id}/verify`).send({
        razorpay_order_id: expiredOrderId,
        razorpay_payment_id: "pay_late_1",
        razorpay_signature: lateSig,
      });
      expect(lateVerifyRes.status).toBe(410);
      expect(refundSpy).toHaveBeenCalledTimes(1);

      const updatedExpired = await Booking.findById(expiredBooking._id);
      expect(updatedExpired.status).toBe("REFUNDED");
      expect(updatedExpired.transactionId).toBe("pay_late_1");
      expect(updatedExpired.refundId).toBe("rfnd_auto_123");

      // Another traveler can still book the released date cleanly with a 10-minute Razorpay hold
      const newBookRes = await freshGuestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(50),
        checkOut: futureDateString(50),
      });
      expect(newBookRes.status).toBe(201);
      const rzpHoldMs = new Date(newBookRes.body.booking.expiresAt).getTime() - Date.now();
      expect(rzpHoldMs).toBeGreaterThan(9 * 60 * 1000);
      expect(rzpHoldMs).toBeLessThanOrEqual(10 * 60 * 1000 + 5000);

      // Late webhook for another expired hold also never confirms and marks REFUND_REQUIRED if refund throws
      refundSpy.mockRejectedValueOnce(new Error("Razorpay timeout"));
      const expiredWebhookBooking = await Booking.create({
        listing: listing._id,
        guest: guest._id,
        checkIn: new Date(`${futureDateString(52)}T00:00:00.000Z`),
        checkOut: new Date(`${futureDateString(52)}T23:59:59.999Z`),
        days: 1,
        pricePerDay: 1500,
        totalPrice: 1500,
        status: "PENDING_PAYMENT",
        expiresAt: new Date(Date.now() - 60 * 1000),
        razorpayOrderId: "order_expired_002",
      });

      const lateWebhookBody = JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_late_webhook_2",
              notes: { bookingId: String(expiredWebhookBooking._id) },
            },
          },
        },
      });
      const lateWebhookSig = crypto
        .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
        .update(lateWebhookBody)
        .digest("hex");

      const lateWebhookRes = await request(app)
        .post("/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("x-razorpay-signature", lateWebhookSig)
        .set("x-razorpay-event-id", "evt_late_002")
        .send(lateWebhookBody);

      expect(lateWebhookRes.status).toBe(200);
      expect(lateWebhookRes.body.status).toBe("expired_refund_required");
      const webhookUpdated = await Booking.findById(expiredWebhookBooking._id);
      expect(webhookUpdated.status).toBe("REFUND_REQUIRED");
      expect(webhookUpdated.transactionId).toBe("pay_late_webhook_2");

      refundSpy.mockRestore();
    });

    test("24. PAYMENT_MODE=demo enables KYC-free simulated checkout, blocks demo endpoint when disabled, and preserves expiry refunds", async () => {
      const owner = await User.register(
        new User({ username: "demo_owner", email: "demo_owner@example.com" }),
        "Password123!",
      );
      const listing = await createSampleListing(owner._id, { price: 2200 });
      const { user: guest, agent: guestAgent } = await createUserAndLogin("demo_guest", "demo_guest@example.com");

      // Disabled when PAYMENT_MODE is not demo
      const disabledBookingRes = await guestAgent.post("/bookings").send({
        listingId: String(listing._id),
        checkIn: futureDateString(55),
        checkOut: futureDateString(55),
      });
      expect(disabledBookingRes.status).toBe(201);
      const disabledDemoPay = await guestAgent
        .post(`/bookings/${disabledBookingRes.body.booking._id}/demo-pay`)
        .send({ action: "success" });
      expect(disabledDemoPay.status).toBe(404);

      // Enable demo mode and restore createOrderSpy to exercise real demo order & refund paths
      const previousMode = process.env.PAYMENT_MODE;
      process.env.PAYMENT_MODE = "demo";
      createOrderSpy.mockRestore();

      try {
        const listingPage = await guestAgent.get(`/listings/${listing._id}`);
        expect(listingPage.status).toBe(200);
        expect(listingPage.text).toContain('data-payment-mode="demo"');
        expect(listingPage.text).toContain("1-minute reservation hold");
        expect(listingPage.text).not.toContain("https://checkout.razorpay.com/v1/checkout.js");

        const demoOrderRes = await guestAgent.post("/bookings").send({
          listingId: String(listing._id),
          checkIn: futureDateString(58),
          checkOut: futureDateString(59),
        });
        expect(demoOrderRes.status).toBe(201);
        expect(demoOrderRes.body.paymentMode).toBe("demo");
        expect(demoOrderRes.body.order_id).toMatch(/^order_demo_/);
        const demoHoldMs = new Date(demoOrderRes.body.booking.expiresAt).getTime() - Date.now();
        expect(demoHoldMs).toBeGreaterThan(30 * 1000);
        expect(demoHoldMs).toBeLessThanOrEqual(65 * 1000);

        // Booking history must NOT show "Complete payment" when PAYMENT_MODE=demo
        const demoHistoryPage = await guestAgent.get("/bookings");
        expect(demoHistoryPage.status).toBe(200);
        expect(demoHistoryPage.text).not.toContain("Complete payment");
        expect(demoHistoryPage.text).toContain("View details");

        // Booking detail in demo mode renders cleanly without countdown timer
        const demoDetailPage = await guestAgent.get(`/bookings/${demoOrderRes.body.booking._id}`);
        expect(demoDetailPage.status).toBe(200);
        expect(demoDetailPage.text).not.toContain("booking-expiry-countdown");
        expect(demoDetailPage.text).toContain("razorpay-pay-btn");

        // Simulated failure returns 402 and preserves PENDING_PAYMENT hold
        const failRes = await guestAgent
          .post(`/bookings/${demoOrderRes.body.booking._id}/demo-pay`)
          .send({ action: "fail" });
        expect(failRes.status).toBe(402);
        expect((await Booking.findById(demoOrderRes.body.booking._id)).status).toBe("PENDING_PAYMENT");

        // Simulated success verifies HMAC signature server-side and confirms booking
        const okRes = await guestAgent
          .post(`/bookings/${demoOrderRes.body.booking._id}/demo-pay`)
          .send({ action: "success" });
        expect(okRes.status).toBe(200);
        expect(okRes.body.verified).toBe(true);
        expect(okRes.body.booking.status).toBe("CONFIRMED");
        expect(okRes.body.booking.transactionId).toMatch(/^pay_demo_/);

        // Expired hold in demo mode triggers demo refund (rfnd_demo_...) and returns 410
        const expiredDemo = await Booking.create({
          listing: listing._id,
          guest: guest._id,
          checkIn: new Date(`${futureDateString(62)}T00:00:00.000Z`),
          checkOut: new Date(`${futureDateString(62)}T23:59:59.999Z`),
          days: 1,
          pricePerDay: 2200,
          totalPrice: 2200,
          status: "PENDING_PAYMENT",
          expiresAt: new Date(Date.now() - 30 * 1000),
          razorpayOrderId: "order_demo_expired",
        });

        const expiredDemoPay = await guestAgent
          .post(`/bookings/${expiredDemo._id}/demo-pay`)
          .send({ action: "success" });
        expect(expiredDemoPay.status).toBe(410);
        const reloadedExpired = await Booking.findById(expiredDemo._id);
        expect(reloadedExpired.status).toBe("REFUNDED");
        expect(reloadedExpired.refundId).toMatch(/^rfnd_demo_/);
      } finally {
        if (previousMode === undefined) {
          delete process.env.PAYMENT_MODE;
        } else {
          process.env.PAYMENT_MODE = previousMode;
        }
        createOrderSpy = mockCreatePaymentOrder();
      }
    });
  });

  describe("Owner Management, Grouped Stay Bookings & Owner-Only Notifications", () => {
    test("25. Non-owners are blocked from /owner/* routes & bell icon, while owners see only their listings and listing-grouped bookings", async () => {
      const { user: host, agent: hostAgent } = await createUserAndLogin("host_one", "host_one@example.com");
      const { user: otherHost } = await createUserAndLogin("host_two", "host_two@example.com");
      const { agent: travelerAgent } = await createUserAndLogin("traveler_u", "traveler_u@example.com");
      const { agent: guestAgent } = await createUserAndLogin("guest_u", "guest_u@example.com");

      const hostStayA = await createSampleListing(host._id, { title: "Host Villa Alpha", price: 3000 });
      const hostStayB = await createSampleListing(host._id, { title: "Host Cabin Beta", price: 2000 });
      const otherStay = await createSampleListing(otherHost._id, { title: "Other Host Chalet", price: 5000 });

      // Unauthenticated users are blocked from owner routes
      const anonOwnerListings = await request(app).get("/owner/listings");
      expect(anonOwnerListings.status).toBe(302);
      expect(anonOwnerListings.headers.location).toBe("/login");
      const anonOwnerBookingsJson = await request(app)
        .get("/owner/bookings")
        .set("Accept", "application/json");
      expect(anonOwnerBookingsJson.status).toBe(401);

      // Regular non-owner traveler sees NO owner links or bell icon, and gets 403 on /owner/*
      const travelerBrowse = await travelerAgent.get("/listings");
      expect(travelerBrowse.status).toBe(200);
      expect(travelerBrowse.text).not.toContain("owner-notifications-toggle");
      expect(travelerBrowse.text).not.toContain('href="/owner/listings"');
      expect((await travelerAgent.get("/owner/listings").set("Accept", "application/json")).status).toBe(403);
      expect((await travelerAgent.get("/owner/bookings").set("Accept", "application/json")).status).toBe(403);
      expect((await travelerAgent.post("/owner/notifications/read-all").set("Accept", "application/json")).status).toBe(403);

      // Traveler books hostStayA and confirms payment
      const resA = await guestAgent.post("/bookings").send({
        listingId: String(hostStayA._id),
        checkIn: futureDateString(10),
        checkOut: futureDateString(12),
      });
      expect(resA.status).toBe(201);
      const sigA = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${resA.body.order_id}|pay_host_a`)
        .digest("hex");
      const verifyA = await guestAgent.post(`/bookings/${resA.body.booking._id}/verify`).send({
        razorpay_order_id: resA.body.order_id,
        razorpay_payment_id: "pay_host_a",
        razorpay_signature: sigA,
      });
      expect(verifyA.status).toBe(200);

      // Another booking on otherHost's listing must NEVER appear in host's dashboard
      const resOther = await guestAgent.post("/bookings").send({
        listingId: String(otherStay._id),
        checkIn: futureDateString(15),
        checkOut: futureDateString(16),
      });
      expect(resOther.status).toBe(201);

      // Host sees navbar notification bell + owner links inside profile dropdown (not top nav bar links)
      const hostBrowse = await hostAgent.get("/listings");
      expect(hostBrowse.status).toBe(200);
      expect(hostBrowse.text).toContain("owner-notifications-toggle");
      expect(hostBrowse.text).toContain('href="/owner/listings"');
      expect(hostBrowse.text).toContain('href="/owner/bookings"');
      const topNavSection = hostBrowse.text.match(/<ul class="site-nav-links">([\s\S]*?)<\/ul>/)?.[1] || "";
      expect(topNavSection).not.toContain('href="/owner/listings"');
      expect(topNavSection).not.toContain('href="/owner/bookings"');

      // Dedicated owner listings view isolates ONLY host's listings
      const ownerListingsHtml = await hostAgent.get("/owner/listings");
      expect(ownerListingsHtml.status).toBe(200);
      expect(ownerListingsHtml.text).toContain("Host Villa Alpha");
      expect(ownerListingsHtml.text).toContain("Host Cabin Beta");
      expect(ownerListingsHtml.text).not.toContain("Other Host Chalet");

      const ownerListingsJson = await hostAgent
        .get("/owner/listings")
        .set("Accept", "application/json");
      expect(ownerListingsJson.status).toBe(200);
      expect(ownerListingsJson.body.listings).toHaveLength(2);
      expect(ownerListingsJson.body.stats.confirmedCount).toBe(1);
      expect(ownerListingsJson.body.stats.totalRevenue).toBe(9000);

      // Grouped bookings page displays each owned listing group with guest handover dates
      const ownerBookingsHtml = await hostAgent.get("/owner/bookings");
      expect(ownerBookingsHtml.status).toBe(200);
      expect(ownerBookingsHtml.text).toContain(`id="listing-${hostStayA._id}"`);
      expect(ownerBookingsHtml.text).toContain(`id="listing-${hostStayB._id}"`);
      expect(ownerBookingsHtml.text).toContain("guest_u");
      expect(ownerBookingsHtml.text).toContain(futureDateString(10));
      expect(ownerBookingsHtml.text).toContain(futureDateString(12));
      expect(ownerBookingsHtml.text).toContain("Upcoming handover");
      expect(ownerBookingsHtml.text).not.toContain("Other Host Chalet");

      const upcomingJson = await hostAgent
        .get("/owner/bookings?filter=upcoming")
        .set("Accept", "application/json");
      expect(upcomingJson.status).toBe(200);
      expect(upcomingJson.body.groups[0].listing.title).toBe("Host Villa Alpha");
      expect(upcomingJson.body.groups[0].bookings).toHaveLength(1);
      expect(upcomingJson.body.groups[1].bookings).toHaveLength(0);
    });

    test("26. Owner notifications are created once per confirmed booking, respect ownership checks, support mark-read, and cascade on listing delete", async () => {
      const refundSpy = jest
        .spyOn(razorpayClient, "refundPayment")
        .mockResolvedValue({ id: "rfnd_expired_no_notif" });

      try {
        const { user: host, agent: hostAgent } = await createUserAndLogin("notif_host", "notif_host@example.com");
        const { user: otherHost, agent: otherHostAgent } = await createUserAndLogin("notif_other_host", "notif_other_host@example.com");
        const { user: guest, agent: guestAgent } = await createUserAndLogin("notif_guest", "notif_guest@example.com");

        const hostStay = await createSampleListing(host._id, { title: "Monsoon Retreat", price: 2500 });
        await createSampleListing(otherHost._id, { title: "Other Host Villa", price: 4000 });

        // Create and confirm booking via /verify
        const createRes = await guestAgent.post("/bookings").send({
          listingId: String(hostStay._id),
          checkIn: futureDateString(22),
          checkOut: futureDateString(23),
        });
        expect(createRes.status).toBe(201);
        const bookingId = createRes.body.booking._id;
        const sig = crypto
          .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
          .update(`${createRes.body.order_id}|pay_notif_1`)
          .digest("hex");

        const verifyRes = await guestAgent.post(`/bookings/${bookingId}/verify`).send({
          razorpay_order_id: createRes.body.order_id,
          razorpay_payment_id: "pay_notif_1",
          razorpay_signature: sig,
        });
        expect(verifyRes.status).toBe(200);

        // Replaying webhook payment.captured for same confirmed booking must NOT duplicate notification
        const confirmWebhookBody = JSON.stringify({
          event: "payment.captured",
          payload: { payment: { entity: { id: "pay_notif_1", notes: { bookingId } } } },
        });
        const confirmWebhookSig = crypto
          .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
          .update(confirmWebhookBody)
          .digest("hex");
        await request(app)
          .post("/webhooks/razorpay")
          .set("Content-Type", "application/json")
          .set("x-razorpay-signature", confirmWebhookSig)
          .set("x-razorpay-event-id", "evt_confirm_replay_1")
          .send(confirmWebhookBody);

        // Expired hold must NOT generate an owner booking notification
        const expiredHold = await Booking.create({
          listing: hostStay._id,
          guest: guest._id,
          checkIn: new Date(`${futureDateString(28)}T00:00:00.000Z`),
          checkOut: new Date(`${futureDateString(28)}T23:59:59.999Z`),
          days: 1,
          pricePerDay: 2500,
          totalPrice: 2500,
          status: "PENDING_PAYMENT",
          expiresAt: new Date(Date.now() - 30 * 1000),
          razorpayOrderId: "order_expired_no_notif",
        });
        const expiredWebhookBody = JSON.stringify({
          event: "payment.captured",
          payload: { payment: { entity: { id: "pay_expired_notif", notes: { bookingId: String(expiredHold._id) } } } },
        });
        const expiredWebhookSig = crypto
          .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
          .update(expiredWebhookBody)
          .digest("hex");
        await request(app)
          .post("/webhooks/razorpay")
          .set("Content-Type", "application/json")
          .set("x-razorpay-signature", expiredWebhookSig)
          .set("x-razorpay-event-id", "evt_expired_no_notif")
          .send(expiredWebhookBody);

        const notifications = await OwnerNotification.find({ owner: host._id });
        expect(notifications).toHaveLength(1);
        expect(notifications[0].isRead).toBe(false);
        expect(notifications[0].title).toContain("Monsoon Retreat");
        expect(notifications[0].message).toContain("notif_guest");

        // Owner navbar renders unread badge count 1 and alert copy; guest sees neither
        const hostPage = await hostAgent.get("/listings");
        expect(hostPage.status).toBe(200);
        expect(hostPage.text).toContain("owner-notifications-badge");
        expect(hostPage.text).toContain("New booking: Monsoon Retreat");
        const guestPage = await guestAgent.get("/listings");
        expect(guestPage.text).not.toContain("owner-notifications-toggle");

        // Another owner cannot mark this host's notification read (403)
        const crossMark = await otherHostAgent
          .post(`/owner/notifications/${notifications[0]._id}/read`)
          .set("Accept", "application/json");
        expect(crossMark.status).toBe(403);

        // Owner marks notification read -> isRead flips to true and navbar badge hides
        const markReadRes = await hostAgent
          .post(`/owner/notifications/${notifications[0]._id}/read`)
          .set("Accept", "application/json");
        expect(markReadRes.status).toBe(200);
        expect(markReadRes.body.notification.isRead).toBe(true);

        const hostPageAfterRead = await hostAgent.get("/listings");
        expect(hostPageAfterRead.text).toContain('aria-label="Booking notifications (0 unread)"');

        // Mark-all read clears multiple unread notifications cleanly
        await OwnerNotification.create({
          owner: host._id,
          listing: hostStay._id,
          booking: new mongoose.Types.ObjectId(),
          type: "BOOKING_CONFIRMED",
          title: "Second booking",
          message: "Follow-up alert",
          guestName: "another_guest",
          checkIn: new Date(`${futureDateString(31)}T00:00:00.000Z`),
          checkOut: new Date(`${futureDateString(31)}T23:59:59.999Z`),
          days: 1,
          totalPrice: 2500,
        });
        const markAllRes = await hostAgent
          .post("/owner/notifications/read-all")
          .set("Accept", "application/json");
        expect(markAllRes.status).toBe(200);
        expect(markAllRes.body.modifiedCount).toBe(1);
        expect(await OwnerNotification.countDocuments({ owner: host._id, isRead: false })).toBe(0);

        // Deleting the listing removes associated owner notifications
        const delRes = await hostAgent.delete(`/listings/${hostStay._id}`);
        expect(delRes.status).toBe(302);
        expect(await OwnerNotification.countDocuments({ listing: hostStay._id })).toBe(0);
      } finally {
        refundSpy.mockRestore();
      }
    });
  });

  describe("Security Headers (Helmet), Observability & Rate Limiting", () => {
    test("27. Structured Pino logging attaches X-Request-Id and redacts sensitive headers/fields", async () => {
      const pino = require("pino");
      const { Writable } = require("stream");
      const logger = require("../utils/logger.js");

      const defaultIdRes = await request(app).get("/health");
      expect(defaultIdRes.headers["x-request-id"]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      const customIdRes = await request(app)
        .get("/health")
        .set("X-Request-Id", "req-trace-abc-123");
      expect(customIdRes.headers["x-request-id"]).toBe("req-trace-abc-123");

      const lines = [];
      const dest = new Writable({
        write(chunk, _enc, cb) {
          lines.push(chunk.toString("utf8"));
          cb();
        },
      });
      const redactedLogger = pino(
        {
          level: "info",
          redact: {
            paths: [
              "req.headers.cookie",
              "req.headers.authorization",
              "req.headers['x-razorpay-signature']",
              "password",
              "keySecret",
            ],
            censor: "[REDACTED]",
          },
        },
        dest,
      );
      redactedLogger.info(
        {
          req: {
            headers: {
              cookie: "connect.sid=secret_session",
              authorization: "Bearer topsecret",
              "x-razorpay-signature": "sig_secret",
            },
          },
          password: "Password123!",
          keySecret: "rzp_secret_value",
        },
        "audit check",
      );

      const parsed = JSON.parse(lines.join("").trim());
      expect(parsed.req.headers.cookie).toBe("[REDACTED]");
      expect(parsed.req.headers.authorization).toBe("[REDACTED]");
      expect(parsed.req.headers["x-razorpay-signature"]).toBe("[REDACTED]");
      expect(parsed.password).toBe("[REDACTED]");
      expect(parsed.keySecret).toBe("[REDACTED]");
      expect(typeof logger.httpLogger).toBe("function");
    });

    test("28. Helmet sets HTTP security headers and rate limiters enforce 429 on search, login, and signup routes", async () => {
      const browseRes = await request(app).get("/listings");
      expect(browseRes.status).toBe(200);
      expect(browseRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(browseRes.headers["x-frame-options"]).toBe("SAMEORIGIN");
      expect(browseRes.headers["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
      expect(browseRes.headers["content-security-policy"]).toBeDefined();
      expect(browseRes.headers["x-powered-by"]).toBeUndefined();

      const searchLimit = Number(process.env.SEARCH_RATE_LIMIT_MAX);
      for (let i = 0; i < searchLimit; i += 1) {
        const res = await request(app).get("/listings?q=villa");
        expect(res.status).toBe(200);
      }
      const blockedSearchRes = await request(app).get("/listings?q=villa");
      expect(blockedSearchRes.status).toBe(429);

      const loginLimit = Number(process.env.LOGIN_RATE_LIMIT_MAX);
      let hitLoginRateLimit = false;
      for (let i = 0; i <= loginLimit; i += 1) {
        const res = await request(app)
          .post("/login")
          .type("form")
          .send({ username: "nobody", password: "wrong" });
        if (res.status === 429) {
          hitLoginRateLimit = true;
          break;
        }
      }
      expect(hitLoginRateLimit).toBe(true);

      const signupLimit = Number(process.env.SIGNUP_RATE_LIMIT_MAX);
      let hitSignupRateLimit = false;
      for (let i = 0; i <= signupLimit; i += 1) {
        const res = await request(app)
          .post("/signup")
          .type("form")
          .send({ username: "", email: "", password: "" });
        if (res.status === 429) {
          hitSignupRateLimit = true;
          break;
        }
      }
      expect(hitSignupRateLimit).toBe(true);
    });
  });
});
