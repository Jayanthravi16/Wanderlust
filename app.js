if (process.env.NODE_ENV !== "test") {
  require("dotenv").config();
}

const express = require("express");
const app = express();
const mongoose = require("mongoose");
const port = process.env.PORT || 8080;
const path = require("path");
const methodOverride = require("method-override");
const ejsMate = require("ejs-mate");
const helmet = require("helmet");
const ExpressError = require("./utils/ExpressError.js");
const session = require("express-session");
const { MongoStore } = require("connect-mongo");
const flash = require("connect-flash");
const passport = require("passport");
const LocalStrategy = require("passport-local").Strategy;
const User = require("./models/user.js");
const Listing = require("./models/listing.js");
const OwnerNotification = require("./models/ownerNotification.js");
const wrapAsync = require("./utils/wrapAsync.js");
const listingCategories = require("./utils/listingCategories.js");
const { normalizeSearchTerm } = require("./utils/listingSearch.js");


const listingsRouter = require("./routes/listing.js");
const reviewsRouter = require("./routes/review.js");
const userRouter = require("./routes/user.js");
const bookingsRouter = require("./routes/booking.js");
const ownersRouter = require("./routes/owner.js");
const webhooksRouter = require("./routes/webhook.js");
const { wantsJsonResponse } = require("./utils/requestHelpers.js");
const uploadUtils = require("./utils/upload.js");
const logger = require("./utils/logger.js");
const { httpLogger } = logger;

const isTestEnv = process.env.NODE_ENV === "test";
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

app.use(
  helmet({
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "https://cdn.jsdelivr.net",
          "https://api.mapbox.com",
          "https://*.razorpay.com",
        ],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://cdn.jsdelivr.net",
          "https://cdnjs.cloudflare.com",
          "https://fonts.googleapis.com",
          "https://api.mapbox.com",
        ],
        fontSrc: ["'self'", "https://cdnjs.cloudflare.com", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        connectSrc: [
          "'self'",
          "https://api.mapbox.com",
          "https://events.mapbox.com",
          "https://*.tiles.mapbox.com",
          "https://*.razorpay.com",
        ],
        frameSrc: ["'self'", "https://*.razorpay.com"],
        formAction: ["'self'", "https://*.razorpay.com"],
        workerSrc: ["'self'", "blob:"],
        childSrc: ["'self'", "blob:", "https://*.razorpay.com"],
        ...(process.env.NODE_ENV === "production" ? {} : { upgradeInsecureRequests: null }),
      },
    },
  }),
);

app.use(httpLogger);

// Webhooks require raw bytes for HMAC signature verification before body parsers run
app.use("/webhooks", express.raw({ type: "application/json" }), webhooksRouter);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(methodOverride("_method"));
app.engine("ejs", ejsMate); // <-- 2. Set ejs-mate as the engine
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const dbUrl = process.env.MONGODB_URL?.trim();
const sessionSecret = process.env.SECRET || (isTestEnv ? "test-session-secret" : undefined);

if (!isTestEnv && (!dbUrl || !/^mongodb(?:\+srv)?:\/\//i.test(dbUrl))) {
  throw new Error("MONGODB_URL must be set to a valid mongodb:// or mongodb+srv:// connection string");
}
if (!sessionSecret) {
  throw new Error("SECRET is not configured");
}

async function main() {
  await mongoose.connect(dbUrl);
  logger.info("Connected to MongoDB");
  if (process.env.SKIP_SUPABASE_CHECK === "true") {
    logger.warn("Skipping Supabase startup connectivity check (SKIP_SUPABASE_CHECK=true)");
    return;
  }
  await uploadUtils.verifySupabaseConnection();
  logger.info("Connected to Supabase Storage");
}

const store = isTestEnv
  ? undefined
  : MongoStore.create({
      mongoUrl: dbUrl,
      // mongoOptions: advancedOptions,
      crypto: {
        secret: sessionSecret,
      },
      touchAfter: 24 * 60 * 60,
    });

if (store) {
  store.on("error", (err) => {
    logger.error({ err }, "Mongo session store error");
  });
}

const sessionOptions = {
  store,
  secret : sessionSecret,
  resave : false,
  saveUninitialized : true,
  cookie: {
    expires : Date.now() + 7 *24 *60*60*1000, // 7 days time in milliseconds
    maxAge : 7*24*60*60*1000,
    httpOnly : true,
  },
};

// app.get("/", (req, res) => {
//   res.send("I am groot");
// });

// Keep in mind that the routes will always come after flash. else the flash won't work.
app.use(session(sessionOptions));
app.use(flash());

app.use(passport.initialize());
app.use(passport.session());
passport.use(new LocalStrategy(User.authenticate()));

passport.serializeUser(User.serializeUser());
passport.deserializeUser(User.deserializeUser());

app.get("/", (req, res) => {
  res.redirect("/listings");
});

app.use(wrapAsync(async (req, res, next) => {
  res.locals.success = req.flash("success");
  res.locals.error = req.flash("error");
  res.locals.currUser = req.user;
  res.locals.currentPath = req.path;
  res.locals.searchTerm = normalizeSearchTerm(req.query.q);
  res.locals.selectedCategory = listingCategories.some(({ value }) => value === req.query.category)
    ? req.query.category
    : "all";
  res.locals.isListingOwnerHost = false;
  res.locals.ownerNotifications = [];
  res.locals.ownerUnreadNotificationCount = 0;

  if (
    req.user &&
    !req.path.startsWith("/webhooks") &&
    req.path !== "/health" &&
    !wantsJsonResponse(req)
  ) {
    const hasOwnedListing = await Listing.exists({ owner: req.user._id });
    if (hasOwnedListing) {
      res.locals.isListingOwnerHost = true;
      const [notifications, unreadCount] = await Promise.all([
        OwnerNotification.find({ owner: req.user._id })
          .populate("listing", "title")
          .sort({ createdAt: -1 })
          .limit(8)
          .lean(),
        OwnerNotification.countDocuments({ owner: req.user._id, isRead: false }),
      ]);
      res.locals.ownerNotifications = notifications;
      res.locals.ownerUnreadNotificationCount = unreadCount;
    }
  }
  next();
}));

// app.get("/demouser", async (req, res)=>{
//   let registeredUser = await User.findOne({ username: "delta-student" });
//   if (!registeredUser) {
//     let fakeUser = new User({
//       email : "student@gmail.com",
//       username : "delta-student"
//     });
//     registeredUser = await User.register(fakeUser, "helloworld");
//   }
//   res.send(registeredUser);
// });

app.get("/health", async (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  let supabaseStatus = "connected";
  let supabaseError = null;

  if (process.env.SKIP_SUPABASE_CHECK === "true") {
    supabaseStatus = "skipped";
  } else {
    try {
      await uploadUtils.verifySupabaseConnection();
    } catch (err) {
      supabaseStatus = "unreachable";
      supabaseError = err.message;
    }
  }

  const healthy = dbReady && (supabaseStatus === "connected" || supabaseStatus === "skipped");
  res.status(healthy ? 200 : 503).json({
    status: healthy ? "ok" : "degraded",
    db: dbReady ? "connected" : "disconnected",
    supabase: supabaseStatus,
    ...(supabaseError ? { supabaseError } : {}),
  });
});

app.use("/listings", listingsRouter);
app.use("/listings/:id/reviews", reviewsRouter);
app.use("/bookings", bookingsRouter);
app.use("/owner", ownersRouter);
app.use("/", userRouter);

app.use((req, res, next) => {
  next(new ExpressError(404, "Page not found"));
});

// Error Handling Middleware
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  const { statusCode = 500, message = "Internal Server Error" } = err;
  if (statusCode >= 500) {
    (req.log || logger).error({ err, statusCode }, "Unhandled server error");
  }
  if (wantsJsonResponse(req)) {
    return res.status(statusCode).json({ error: message, statusCode });
  }
  res.status(statusCode).render("error.ejs", { statusCode, message });
});

if (require.main === module) {
  main()
    .then(() => {
      app.listen(port, () => {
        logger.info({ port }, "Server listening");
      });
    })
    .catch((err) => {
      logger.error({ err }, "Failed to start server");
      process.exit(1);
    });
}

module.exports = app;
