<div align="center">

# 🧭 WanderLust

### Find a stay that makes the journey.

A travel-stay discovery and listing app for exploring distinctive places, sharing your own, and hearing from fellow travelers.

<br>

[![CI](https://github.com/Jayanthravi16/Wanderlust/actions/workflows/ci.yml/badge.svg)](https://github.com/Jayanthravi16/Wanderlust/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Explore%20WanderLust-ff385c?style=for-the-badge)](https://wanderlust-89ot.onrender.com/)

<br>

![Node.js](https://img.shields.io/badge/Node.js-24.21.0-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?style=for-the-badge&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?style=for-the-badge&logo=mongodb&logoColor=white)
![EJS](https://img.shields.io/badge/Views-EJS-A91E50?style=for-the-badge)

<br>

**Discover · List · Review · Wander**

</div>

---

## 🌐 Live demo

**WanderLust is hosted on Render.** Explore stays, search destinations, browse categories, and view listing details in the live app.

<div align="center">

### [🚀 Open the WanderLust live demo](https://wanderlust-89ot.onrender.com/)

</div>

## ⚡ Engineering Highlights

- **Concurrency-Safe Bookings (ACID + Write-Skew Lock):** Serializes overlapping reservations on the parent `Listing.bookingLockVersion` inside MongoDB WiredTiger transactions, eliminating Snapshot Isolation phantom double-bookings (`1 × 201 Created`, `9 × 409 Conflict` in Jest; `1 × 201`, `19 × 409` under a `20-VU` k6 spike).
- **Cryptographic Payment Proof & Dual Idempotency:** Combines Razorpay Standard Checkout (`POST /bookings/:id/verify`) with raw-body async webhooks (`POST /webhooks/razorpay`), verified via constant-time `HMAC-SHA256` (`crypto.timingSafeEqual`) alongside `Idempotency-Key` request deduplication and atomic `WebhookEvent` tracking.
- **Crash-Safe Holds, Automated Refunds & Observability:** Persisted `expiresAt` timers (`10-min` Razorpay countdown / `1-min` Demo) survive restarts with auto-refund compensation (`REFUND_REQUIRED` -> `REFUNDED`), paired with Pino structured JSON logging (`X-Request-Id` correlation + secret redaction) and `/health` MongoDB + Supabase checks.
- **Containerized Stack, 28-Test CI & GHCR Publishing:** Includes a non-root `Dockerfile`, `docker-compose.yml` (MongoDB 7 Replica Set `rs0`), GitHub Actions CI running **28 integration tests** and publishing Docker packages to GitHub Container Registry (`ghcr.io`), and a 3-scenario `k6` benchmark (`48.81 req/s`, `0.00%` failures across `1,128` requests; SSR browse `p95 = 363.88 ms`).

> **Architecture & System Design Deep Dive:** [`docs/BOOKING_AND_PAYMENTS_ARCHITECTURE.md`](./docs/BOOKING_AND_PAYMENTS_ARCHITECTURE.md) — sequence diagrams, WiredTiger locking internals, and 12 interview Q&As.

## ✨ The idea

Planning a trip often means searching across scattered listings and trying to work out whether a place is really right for the journey. **WanderLust brings stay discovery and community-created listings together in one simple place**: browse by destination or type of stay, see where a place is on a map, and learn from guest reviews.

### 💎 The USP

WanderLust combines **category-led discovery, traveler-created stays, concurrency-safe date reservations, location-aware listing pages, and guest reviews** in a lightweight, approachable marketplace. It is designed to make it easy to go from “Where should I stay?” to checking availability and booking a place that fits your trip.

## 🌍 What you can do

| Experience | What it includes |
| --- | --- |
| 🧭 Explore stays | Browse listing cards with a price-per-day and filter by stay category. |
| 🔎 Search destinations | Search listing titles, locations, and countries; combine a search with a category filter. |
| 📅 Reserve a stay | Pick future dates on a themed availability calendar (booked dates disabled), view stay days and grand total, accept terms, and reserve with double-booking race-condition protection. |
| 🧾 View my bookings | Track reservations, check-in/check-out windows, and totals under **My bookings** (all bookings are final with no cancellations or refunds). |
| 🏡 Publish a stay | Signed-in users can add a listing with its details, category, price, location, and an image. |
| ✏️ Manage your listing | Listing owners can edit or remove their own listings from the stay page or the **My listings** dashboard. |
| 🔔 Owner hub & alerts | Listing owners get profile-menu links to **My listings** and **Stay bookings** (grouped per stay for handover prep) plus a navbar notification bell for confirmed guest bookings. |
| 🗺️ Find it on the map | Listing detail pages show a Mapbox map marker based on the location's geocoded coordinates. |
| ⭐ Share an experience | Signed-in users can leave a comment and a 1–5 star review; review authors can delete their own reviews. |
| 👤 Manage your account | Sign up, log in, log out, change your password, or delete your account. |

### 🗂️ Stay categories

🏨 Hotels · 🛏️ Rooms · 🧖 Resorts · ⛰️ Hill stations · 🏖️ Beach stays · 🛖 Cabins · 🏡 Villas · 🌾 Countryside · ⛺ Camping · 🌆 City stays

## 📋 Project specifications

### Listings

- Each listing has a title, description, category, price per day, location, country, image, owner, `bookingLockVersion`, and geospatial coordinates.
- Listing images are required when creating a stay. Supported formats are **JPEG, PNG, GIF, WebP, and AVIF**, with a maximum upload size of **5 MB**.
- The app geocodes the provided location with Mapbox and stores the resulting point coordinates with the listing.
- A listing can only be edited or deleted by its owner.
- Listing search checks the title, location, and country; search input is trimmed and limited to 100 characters.

### Bookings & Razorpay Payment Integration

- **Future-only themed availability calendar**: Signed-in non-owners select future dates on a custom themed popup calendar (`public/js/bookingCalendar.js`) where available future dates are selectable and already-reserved dates are marked in red and disabled.
- **Fixed start/end-of-day timings**: No custom times are needed—check-in is fixed at **12:00 AM** (`00:00:00.000Z`) and check-out is fixed by **11:59 PM** (`23:59:59.999Z`) on the check-out date. Stay duration is inclusive of both dates (for example, booking from the 2nd to the 4th spans **3 days**, ending on the 4th by 11:59 PM), and the UI displays total days and grand total before reservation.
- **ACID transaction double-booking protection**: `POST /bookings` runs inside a MongoDB ACID transaction (`session.withTransaction`), atomically incrementing `bookingLockVersion` on the parent `Listing` document to prevent Snapshot Isolation write skew and checking `Booking` overlaps (`checkIn <= existing.checkOut && checkOut >= existing.checkIn`). Simultaneous conflicting requests return `409 Conflict` so only one succeeds.
- **Razorpay Standard Checkout & server-side verification**:
  - **Order creation (`POST /bookings`)**: Server computes `days * listing.price` (>= `100` paise minimum), creates the Razorpay order *outside* the DB lock (releasing the hold to `CANCELLED` if Razorpay fails), and passes only `RAZORPAY_KEY_ID` to the browser (`RAZORPAY_KEY_SECRET` never leaves the server).
  - **Sync checkout verification (`POST /bookings/:id/verify`)**: Verifies `HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)` in constant time (`crypto.timingSafeEqual`) before atomically confirming and persisting `transactionId` and `paidAt`.
  - **Async webhook confirmation (`POST /webhooks/razorpay`)**: Mounted before `express.json()` with `express.raw({ type: "application/json" })` to verify raw-byte `x-razorpay-signature` headers against `RAZORPAY_WEBHOOK_SECRET`, handling `payment.captured` and `payment.failed` atomically alongside `WebhookEvent` deduplication (`{ eventId }` unique index).
- **Mode-aware hold timers & live countdown**:
  - **`PAYMENT_MODE=razorpay`** *(default)*: Reservations hold dates for **10 minutes**, display a live `MM:SS` countdown timer on **Booking Summary**, and show `"Complete payment"` shortcuts under **My bookings** exclusively for active Razorpay orders.
  - **`PAYMENT_MODE=demo`**: Uses a lightweight **1-minute** hold with a KYC-free 1-click sandbox modal (`POST /bookings/:id/demo-pay`) and no countdown clutter. Demo (`order_demo_...`) and Razorpay orders are strictly isolated across mode switches.
- **Crash-safe expiry & automatic late-payment refunds**: Hold deadlines (`expiresAt`) are persisted in MongoDB rather than RAM timers and enforced by `expireStaleBookings` on page/API reads with `Cache-Control: no-store`. If a payment captures after a hold expires (or dates were rebooked), confirmation is blocked and an automatic refund is triggered (`REFUND_REQUIRED` -> `REFUNDED` with `refundId`).
- **Idempotency & no-cancellation policy**: Supports `Idempotency-Key` request deduplication (`{ guest, idempotencyKey }` partial unique index, returning `410 Gone` if already expired). Users must accept Terms & Conditions before reserving; cancellations are rejected (`DELETE /bookings/:id` returns `400`).

#### Booking, Payment & Health Endpoints

| Method & Route | Auth / Guard | Purpose |
| --- | --- | --- |
| `GET /bookings` | `isLoggedIn` | View guest's booking history (auto-expires stale holds; shows `"Complete payment"` only in active `razorpay` mode) |
| `POST /bookings` | `isLoggedIn`, `bookingLimiter`, Joi | Acquire listing write lock, check overlaps, create hold, and initiate Razorpay/Demo order |
| `GET /bookings/:id` | `isLoggedIn` (owner guest) | Booking summary with Razorpay Checkout / Demo Pay button and live 10-min countdown (in Razorpay mode) |
| `POST /bookings/:id/verify` | `isLoggedIn`, Joi | Constant-time `HMAC-SHA256` verification of Razorpay checkout payment |
| `POST /bookings/:id/demo-pay` | `isLoggedIn`, Joi | Simulated 1-click payment completion/decline when `PAYMENT_MODE=demo` |
| `DELETE /bookings/:id` | `isLoggedIn` | Disabled policy endpoint — always returns `400` (non-refundable) |
| `POST /webhooks/razorpay` | Raw JSON + `x-razorpay-signature` | Idempotent webhook listener for `payment.captured` and `payment.failed` |
| `GET /owner/listings` | `isLoggedIn`, `isHostOwner` | Owner-only listing portfolio view with confirmed counts and edit/delete actions |
| `GET /owner/bookings` | `isLoggedIn`, `isHostOwner` | Bookings grouped per owned listing with handover phases (`?filter=all\|upcoming\|confirmed\|past`) |
| `POST /owner/notifications/:id/read` | `isLoggedIn`, `isHostOwner` | Marks a single confirmed-booking alert as read (`403` for other hosts) |
| `POST /owner/notifications/read-all` | `isLoggedIn`, `isHostOwner` | Marks all unread booking notifications for the signed-in owner as read |
| `GET /health` | Public | Verifies MongoDB (`db`) and Supabase Storage (`supabase`) connectivity (`200 ok` / `503 degraded`) |

### Owner Management, Grouped Handover Bookings & Notifications

- **Owner-only access & uncluttered navbar**: Navigation links (`My listings`, `Stay bookings`) live inside the profile avatar dropdown and the notification bell renders in the navbar **only** when `currUser` owns at least one listing (`isListingOwnerHost`); `/owner/*` routes return `403` for non-owners.
- **Dedicated listing management (`/owner/listings`)**: Shows portfolio metrics (active stays, upcoming/active bookings, total confirmed stays, confirmed earnings) and quick links to view bookings, edit, or delete each owned stay.
- **Handover-ready grouped bookings (`/owner/bookings`)**: Organizes reservations by listing with guest contact info (`username`, `email`), fixed `12:00 AM`–`11:59 PM` handover dates, transaction IDs, status filters (`upcoming`, `confirmed`, `past`), and live handover phase badges.
- **Deduplicated booking notifications (`OwnerNotification`)**: Triggered idempotently once a booking confirms (`{ booking, type }` unique index) so hosts see unread alerts in the navbar bell without duplicate noise on webhook/checkout retries or expired holds.

> Full technical walkthrough, sequence/state diagrams, and interview Q&A: [`docs/BOOKING_AND_PAYMENTS_ARCHITECTURE.md`](./docs/BOOKING_AND_PAYMENTS_ARCHITECTURE.md).

### Accounts and reviews

- Accounts use a username, email address, and password. Passport Local Mongoose handles local authentication.
- Account password changes and account deletion require the current password.
- Account deletion also removes the account's listings, reviews, bookings, and owner notifications.
- Reviews require a **1–5** rating and a comment. Only the review's author can delete it.
- Joi validates listing, review, and booking payloads on the server; browser forms also provide client-side validation.

### Location, security, and privacy

- Listing pages display a map marker at the geocoded listing coordinates.
- Sessions are stored in MongoDB. Session cookies are HTTP-only and configured for a seven-day lifetime.
- HTTP security headers are enforced with `helmet` (including CSP for Mapbox, CDNs, and Razorpay plus `same-origin-allow-popups` COOP for Checkout), and `express-rate-limit` protects login, signup, search, and booking endpoints.
- Server startup and the `/health` endpoint verify connectivity to both MongoDB and Supabase Storage (`verifySupabaseConnection`), returning `503 degraded` when storage is paused or unreachable so external monitors can keep free-tier buckets awake.

## 🧰 Tech stack

| Layer | Technologies |
| --- | --- |
| Runtime | Node.js **24.21.0** (declared project engine), CommonJS |
| Server | Express **5**, EJS, EJS-Mate |
| Data | MongoDB (Replica Set for ACID transactions), Mongoose **9**, Connect-Mongo |
| Authentication | Passport **0.7**, Passport Local, Passport Local Mongoose |
| Validation & feedback | Joi **18**, Connect-Flash, custom Express error middleware |
| Security | Helmet **8**, Express Rate Limit **8** |
| Observability | Pino, `pino-http` (structured JSON logs, `X-Request-Id`, header/secret redaction) |
| Payments | Razorpay SDK **2** (order/checkout & HMAC webhook verification) |
| Images | Multer **2** in-memory uploads, Supabase Storage |
| Geocoding & maps | Mapbox Geocoding SDK, Mapbox GL JS |
| UI | EJS templates, custom CSS & popup range calendar, Bootstrap CDN, Font Awesome, Plus Jakarta Sans |
| Testing & Load | Jest **30**, Supertest **7**, MongoDB Memory Server (Replica Set), Grafana **k6** |
| Containers & CI | Docker (`node:24.21.0-alpine`), Docker Compose (`mongo:7 --replSet rs0`), GitHub Actions |
| Configuration | dotenv |

## 🚀 Get started

### 1. Prerequisites

- **Node.js 24.21.0** and npm
- A MongoDB **replica set** database (e.g., MongoDB Atlas, required for ACID booking transactions)
- A Mapbox access token for geocoding and listing maps
- A Supabase project and public Storage bucket for listing-image uploads
- *(Optional, when enabling Razorpay checkout/webhooks)* Razorpay test API keys and webhook secret

### 2. Install dependencies

```bash
git clone https://github.com/Jayanthravi16/Wanderlust.git
cd Wanderlust
npm install
```

### 3. Configure environment variables

Create a `.env` file in the project root:

```dotenv
PORT=8080
MONGODB_URL=mongodb+srv://<username>:<password>@<cluster>/<database>
SECRET=replace-with-a-long-random-session-secret
MAP_TOKEN=your-mapbox-access-token

SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SECRET_KEY=your-supabase-server-side-secret-key
SUPABASE_STORAGE_BUCKET=listing-images

# Optional: set PAYMENT_MODE=demo for KYC-free built-in checkout simulator, or use Razorpay credentials
PAYMENT_MODE=demo
RAZORPAY_KEY_ID=rzp_test_your_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret
RAZORPAY_WEBHOOK_SECRET=your_razorpay_webhook_secret
```

| Variable | Required? | Purpose |
| --- | --- | --- |
| `MONGODB_URL` | Yes | MongoDB replica set connection string for app data, bookings/transactions, and sessions. |
| `SECRET` | Yes | Signs and encrypts session data. Use a strong, private value. |
| `MAP_TOKEN` | For geocoding and maps | Mapbox access token; used to geocode listing locations and render maps. |
| `SUPABASE_URL` | For image uploads | Supabase project URL. |
| `SUPABASE_SECRET_KEY` | For image uploads | Server-side Supabase key. The app also accepts the legacy `SUPABASE_SERVICE_ROLE_KEY` name. **Never expose this key in browser code or commit it.** |
| `SUPABASE_STORAGE_BUCKET` | Optional | Storage bucket name; defaults to `listing-images`. Configure the bucket for public image URLs, which the app uses to display uploaded listing photos. |
| `PAYMENT_MODE` | Optional | Set to `demo` for the built-in 1-click checkout simulator (1-minute hold); defaults to `razorpay` (10-minute hold + live countdown). |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | Optional (when `PAYMENT_MODE=razorpay`) | Razorpay test/live API credentials used to create orders and verify checkout signatures. |
| `RAZORPAY_WEBHOOK_SECRET` | Optional (when webhooks enabled) | Secret used to verify `x-razorpay-signature` HMAC-SHA256 headers on `/webhooks/razorpay`. |
| `PORT` | Optional | HTTP port; defaults to `8080`. |

Keep `.env` private; it is ignored by Git. Never paste real keys or database credentials into source control.

### 4. Start the app

**Option A — Run directly with Node:**

```bash
node app.js
```

**Option B — One-command Docker Compose stack (App + MongoDB 7 Replica Set):**

```bash
docker compose up --build
```

> Docker Compose automatically boots a MongoDB 7 single-node replica set (`rs0`), waits for primary election, builds the non-root Alpine app image, and defaults to `PAYMENT_MODE=demo` and `SKIP_SUPABASE_CHECK=true` for zero-setup offline runs. To test live Supabase checks inside Docker, set `SKIP_SUPABASE_CHECK=false` alongside your Supabase credentials.

Open [http://localhost:8080](http://localhost:8080) (or the port configured in `PORT` / `APP_PORT`). The root URL redirects to `/listings`.

## 📊 Performance & Load Testing (`k6`)

The repository includes [`load-tests/booking-benchmark.js`](./load-tests/booking-benchmark.js) and [`load-tests/seed.js`](./load-tests/seed.js) to benchmark real HTTP + MongoDB ACID transaction performance under Docker (`grafana/k6`):

- **20-VU Contested Spike (`20` VUs -> same listing & same date):** **`1 × 201 Created`**, **`19 × 409 Conflict`**, `0` unexpected errors.
- **Disjoint Concurrent Bookings & Demo Confirmation (`12` VUs × `15s` -> `298` requests / `149` full booking+payment flows):** `0.00%` error rate, booking creation `p95 = 1.03s` (`avg = 546.67ms`), confirmation `p95 = 1.00s` (`avg = 588.65ms`).
- **Concurrent SSR Browse (`16` VUs × `15s` -> `790` requests across `/listings` & `/listings/:id`):** `0.00%` error rate, `p95 = 363.88ms` (`avg = 257.44ms`).
- **Aggregate Throughput:** **`1,128` requests (`48.81 req/s`)** and **`1,108 / 1,108` (`100.00%`)** checks passed with `0.00%` unexpected failures.

## 🧪 Sample data

The repository includes sample listing data in [`init/data.js`](./init/data.js). The seed script is run manually:

```bash
node init/index.js
```

**Important:** Seeding requires a MongoDB connection, `MAP_TOKEN`, and an existing MongoDB user with the username `student3`. The script deletes **all existing listings** before inserting the sample set, so only run it against a database where replacing the listings is intended.

## 🗺️ Project map

```text
.
├── .github/workflows/ci.yml # GitHub Actions CI pipeline (MongoDB 7 Replica Set + Jest)
├── .dockerignore            # Docker build context exclusions
├── Dockerfile               # Non-root production container (node:24.21.0-alpine + /healthcheck)
├── docker-compose.yml       # Local full stack: Express app + MongoDB 7 replica set (rs0)
├── docs/                    # Architecture & interview deep-dive documentation
├── load-tests/              # k6 3-scenario load test & benchmark data seeder
├── app.js                   # Express app, Helmet, Pino HTTP logger, raw webhook mount, routes
├── controllers/             # Listing, booking, owner, webhook, account, and review handlers
├── init/                    # Optional sample listing data and seed script
├── models/                  # Mongoose User, Listing, Review, Booking, WebhookEvent, OwnerNotification
├── public/
│   ├── css/                 # Application, calendar, booking, and owner dashboard styles
│   └── js/                  # Browser validation, Mapbox, booking calendar, checkout & notifications
├── routes/                  # Listing, booking, owner, webhook, account, and review routes
├── tests/                   # Jest + Supertest integration & concurrency test suite
├── utils/                   # Booking dates/service, Razorpay client, Pino logger, rate limiters, upload
├── views/                   # EJS pages (listings, bookings, owner, users), layouts, and partials
├── jest.config.js           # Jest test runner configuration
├── middleware.js            # Authentication and ownership checks
├── schema.js                # Joi request schemas
└── package.json             # Dependencies and Node.js engine
```

## ⚙️ CI/CD Pipeline & Deployment

### GitHub Actions CI ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml))

Every `push` and `pull_request` automatically runs the CI workflow on `ubuntu-latest`:

1. **Node.js Setup (`test` job):** Installs Node **`24.21.0`** with npm caching and runs `npm ci` against [`package-lock.json`](./package-lock.json).
2. **Ephemeral MongoDB 7 Replica Set (`rs0`):** Spins up `mongo:7 --replSet rs0 --bind_ip_all` in Docker, initializes the single-node replica set (`rs.initiate`), and waits until `rs.hello().isWritablePrimary` is `true` so real WiredTiger multi-document ACID transactions execute cleanly in CI.
3. **Integration Test Execution (`npm test`):** Runs Jest (`jest --runInBand`) with Supertest across **28 critical-path tests**:
   - **Auth & Ownership (`Tests 1–5, 11–14`):** `isLoggedIn`, `isListingOwner`, `isReviewAuthor` authorization boundaries.
   - **Payload Validation (`Tests 6–10`):** Joi validation for listings, image rules, and reviews.
   - **Concurrency, Bookings & Razorpay (`Tests 15–24`):** 10-way simultaneous `POST /bookings` race test (`1 × 201`, `9 × 409`), disjoint concurrent bookings on the same listing, inclusive UTC date rules, `Idempotency-Key` replays, Checkout & Webhook `HMAC-SHA256` verification + deduplication, gateway failure rollbacks, `/health` MongoDB + Supabase checks, 10-min/1-min hold expiry & auto-refunds, and `PAYMENT_MODE=demo` isolation.
   - **Owner Dashboard & Notifications (`Tests 25–26`):** Owner-only isolation for `/owner/listings`, listing-grouped `/owner/bookings`, and deduplicated booking alerts with mark-read & cascade deletion.
   - **Security & Observability (`Tests 27–28`):** Pino structured logging (`X-Request-Id` & redaction), Helmet HTTP security headers (CSP/COOP), and `express-rate-limit` (`429` enforcement).
4. **Docker Image Build & GHCR Publish (`publish` job on `main`):** After `test` succeeds on a push to `main`, logs into `ghcr.io` with `GITHUB_TOKEN` (`packages: write`), builds [`Dockerfile`](./Dockerfile) with Buildx, and publishes both `:latest` and `:sha-<commit>` tags to `ghcr.io/jayanthravi16/wanderlust`:

```bash
docker pull ghcr.io/jayanthravi16/wanderlust:latest
```

### Production Hosting & Health Monitoring (Render)

- **Git-Connected CD:** Pushing to `main` triggers Render's build (`npm install` / `npm ci`) and start (`npm start` -> `node app.js`) deployment behind Render's reverse proxy (`trust proxy` enabled when `NODE_ENV=production`).
- **Startup & `/health` Gate:** Server boot verifies both MongoDB (`MONGODB_URL`) and Supabase Storage (`verifySupabaseConnection`), and `/health` monitors both services so free-tier Supabase storage stays awake and paused projects surface immediately (`503 degraded`).
- **Production Razorpay Webhooks:** Point Razorpay's Dashboard webhook (`payment.captured`, `payment.failed`) to `https://<your-render-domain>/webhooks/razorpay` with matching `RAZORPAY_WEBHOOK_SECRET`.

## 🛡️ Important implementation details

- Protected actions redirect unauthenticated visitors to sign in (or return `401` for JSON API clients).
- Listing changes are restricted to the listing owner; review deletion is restricted to the review author; booking access is restricted to the booking guest.
- Concurrent `POST /bookings` requests serialize on the listing inside a MongoDB ACID transaction to prevent double-booking race conditions.
- Booking dates, listing payloads, and review payloads are validated on the server with Joi and date-range helpers.
- Uploaded image size and MIME type are checked before storage.
- MongoDB connection and session secret are required at startup; image storage credentials are needed when uploading listing images.

## 🛣️ Roadmap & Future Upgrades

### Completed Phases

- **✅ Concurrency-Safe Bookings & Idempotent Payments (Phase 1):** Per-listing WiredTiger write-skew lock (`Listing.bookingLockVersion`) inside MongoDB ACID transactions, `Idempotency-Key` request deduplication, Razorpay Checkout & raw-body `HMAC-SHA256` webhooks (`WebhookEvent`), crash-safe `10-min` / `1-min` holds, auto-refunds, owner booking dashboard + notifications, and a 10-way concurrency test in CI.
- **✅ Containerization, Observability & Initial `k6` Benchmark (Phase 4 Core):** Non-root `Dockerfile`, `docker-compose.yml` (`app` + `mongo:7 rs0`), automated GHCR package publishing, Pino structured logging (`X-Request-Id` + secret redaction), `/health` MongoDB + Supabase checks, and `k6` benchmarking (`48.81 req/s`, `0.00%` error rate across 28 concurrent VUs).

### Planned Next Upgrades (Future Scope)

- **🔜 Redis Caching & Horizontal Scalability:**
  - Add Redis to `docker-compose.yml` and implement a **cache-aside** strategy with TTLs for `GET /listings` feeds and `GET /listings/:id` detail pages, with explicit invalidation on `POST`/`PUT`/`DELETE`.
  - Migrate `express-rate-limit` (`rate-limit-redis`) and session/cache state (`connect-redis`) to Redis so multiple horizontal Node.js instances enforce shared rate limits cleanly.
  - Benchmark `GET /listings` `p50`/`p95` latency before and after Redis caching.
- **🔜 `2dsphere` Geospatial Search & Query Profiling:**
  - Add a MongoDB **`2dsphere` index** on `Listing.geometry` to power distance queries (`$near`, e.g., *"stays within 10 km"*) and interactive map-viewport bounding-box filtering (`$geoWithin`).
  - Add compound indexes for combined category/price filters and profile `COLLSCAN` vs. `IXSCAN` via `explain("executionStats")` on a `10,000+` seeded listing dataset.
- **🔜 Async Background Job Queue (`BullMQ + Redis`) & Higher-Scale Load Benchmarks:**
  - Offload heavy or slow tasks — such as `sharp` image compression/resizing before Supabase uploads and transactional booking confirmation emails — to **BullMQ** workers so the Express event loop stays non-blocking.
  - Extend the `k6` load benchmark with Redis + BullMQ enabled to measure `p99` latency and sustained RPS at **100–200 concurrent virtual users**.

## 🧭 Current status

This is an actively evolving project. Automated integration tests (`npm test` — **28 passing tests**) cover authentication guards, Joi payload validation, ownership authorization, 10-way concurrent booking race-condition safety (`1 x 201`, `9 x 409`), disjoint same-listing concurrent bookings, `Idempotency-Key` retries, Razorpay Checkout & webhook HMAC verification + deduplication, expired hold transitions + automated late-payment refunds, dual `razorpay`/`demo` checkout modes, owner-only listing management & booking notifications, `/health` MongoDB + Supabase connectivity checks, Pino structured logging (`X-Request-Id` + redaction), HTTP security headers (`helmet`), and route rate limiting (`express-rate-limit`), running automatically against a MongoDB 7 replica set in GitHub Actions CI before building and publishing the container image to GHCR.

---

<div align="center">

**Made for the places that make a trip memorable.** ✨

</div>
