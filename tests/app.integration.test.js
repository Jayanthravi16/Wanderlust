const fs = require("fs");
const os = require("os");
const { execFileSync } = require("child_process");
const mongoose = require("mongoose");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");

const app = require("../app.js");
const User = require("../models/user.js");
const Listing = require("../models/listing.js");
const Review = require("../models/review.js");

let mongoServer;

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
    return undefined;
  }

  const versionOutput = execFileSync(systemBinary, ["--version"], { encoding: "utf8" });
  const versionMatch = versionOutput.match(/db version v(\d+\.\d+\.\d+)/);
  return {
    binary: {
      systemBinary,
      ...(versionMatch ? { version: versionMatch[1] } : {}),
    },
    instance: {
      storageEngine: "wiredTiger",
    },
  };
}

describe("WanderLust Critical Paths Integration Tests", () => {
  beforeAll(async () => {
    const mongooseOptions = {
      serverSelectionTimeoutMS: 5000,
      runtimeAdapters: { os },
    };

    if (process.env.TEST_MONGODB_URL) {
      await mongoose.connect(process.env.TEST_MONGODB_URL, mongooseOptions);
      return;
    }

    mongoServer = await MongoMemoryServer.create(getSystemMongoOptions());
    await mongoose.connect(mongoServer.getUri(), mongooseOptions);
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Listing.deleteMany({}),
      Review.deleteMany({}),
    ]);
  });

  afterAll(async () => {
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

  describe("Security Headers (Helmet) & Rate Limiting", () => {
    test("15. Helmet sets HTTP security headers and rate limiters enforce 429 on search, login, and signup routes", async () => {
      const browseRes = await request(app).get("/listings");
      expect(browseRes.status).toBe(200);
      expect(browseRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(browseRes.headers["x-frame-options"]).toBe("SAMEORIGIN");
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
