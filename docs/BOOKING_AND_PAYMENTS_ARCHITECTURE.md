# WanderLust — Concurrency-Safe Booking & Payment System (From Scratch + Interview Guide)

> [!abstract] What This Document Covers
> A complete, **from-scratch engineering walkthrough** of how WanderLust handles simultaneous reservations, crash-safe hold timers, dual payment modes (`razorpay` vs `demo`), cryptographic payment proof (`HMAC-SHA256`), webhook idempotency, and automatic late-payment refunds — written both for **first-principles understanding** and **senior backend system design interviews**.

---

## Quick Navigation

- [1. Big Picture: Why Booking Systems Are Hard (From Scratch)](#1-big-picture-why-booking-systems-are-hard-from-scratch)
- [2. Architecture & Codebase Map](#2-architecture--codebase-map)
- [3. End-to-End Sequence Diagram + Step-by-Step Guide](#3-end-to-end-sequence-diagram--step-by-step-guide)
- [4. Booking State Machine Explained](#4-booking-state-machine-explained)
- [5. Concurrency-Safe Double-Booking Prevention (Layman -> Storage Engine)](#5-concurrency-safe-double-booking-prevention-layman---storage-engine)
- [6. Database Schema, Date Math & Indexes](#6-database-schema-date-math--indexes)
- [7. The Mode-Aware Hold Timer & Crash-Safe Expiry](#7-the-mode-aware-hold-timer--crash-safe-expiry)
- [8. Dual Idempotency (Preventing Duplicate Orders & Duplicate Webhooks)](#8-dual-idempotency-preventing-duplicate-orders--duplicate-webhooks)
- [9. Payment Gateway & How We Verify Money Was Actually Received](#9-payment-gateway--how-we-verify-money-was-actually-received)
- [10. Failure Mode Playbook](#10-failure-mode-playbook)
- [11. Deep System Design Interview Q&A (12 Questions)](#11-deep-system-design-interview-qa-12-questions)
- [12. Automated Test Verification Suite (Tests 15–24)](#12-automated-test-verification-suite-tests-1524)

---

## 1. Big Picture: Why Booking Systems Are Hard (From Scratch)

On a simple CRUD app (like posting a blog), saving a record is easy: user clicks **Submit** -> backend inserts a row -> done.

A real hotel/stay booking system has **four tricky real-world problems** happening at the same time:

1. **Two people click "Book" at the exact same millisecond.**  
   Without coordination, *both* servers check the calendar, *both* see the cottage is free, and *both* sell the exact same night to two strangers.
2. **Payment happens outside our server.**  
   We cannot take credit cards directly; Razorpay handles the money. That creates a gap: we must **hold** the dates while the user enters their card/UPI PIN, **release** the dates if they quit, and handle payments that arrive **1 second after** the hold expires.
3. **Networks drop, users double-click, and browsers close early.**  
   If a guest pays via UPI and loses Wi-Fi before returning to our website, Razorpay took their money — so how does our database ever find out? Conversely, if a guest's phone retries a shaky request twice, we must not create two bookings or charge them twice.
4. **Never trust the browser.**  
   Anyone can open Chrome DevTools and send a fake `POST` request claiming `"totalPrice": 1` or `"status": "CONFIRMED"`. Every price calculation, date rule, hold timeout, and payment verification must be enforced **cryptographically and transactionally on the server**.

---

## 2. Architecture & Codebase Map

Here is where every responsibility lives inside the repository:

### Core Backend Modules

- **`app.js`** — Express 5 server setup. Enforces security headers via `helmet` (CSP allowing Razorpay iframes/scripts plus `same-origin-allow-popups` COOP for Checkout popups), mounts Pino `httpLogger` (`X-Request-Id` correlation), mounts **raw-byte middleware (`express.raw`) on `/webhooks` BEFORE `express.json()`**, and exposes `/health` to verify MongoDB + Supabase Storage connectivity.
- **`utils/logger.js`** — Structured JSON logger built on `pino` + `pino-http` with automatic redaction (`cookie`, `authorization`, `x-razorpay-signature`, `password`, `keySecret`) and `X-Request-Id` request correlation.
- **`Dockerfile`** & **`docker-compose.yml`** — Non-root `node:24.21.0-alpine` image and local Compose stack spinning up the app + MongoDB 7 replica set (`rs0`) with `/health` probes.
- **`load-tests/booking-benchmark.js`** & **`load-tests/seed.js`** — 3-scenario `grafana/k6` load & concurrency benchmark script.
- **`routes/booking.js`** & **`routes/webhook.js`** — Route guards (`isLoggedIn`), rate limiter (`bookingLimiter` capping 60 requests/min), and Joi validation (`bookingSchema`, `verifyPaymentSchema`, `demoPaySchema`).
- **`controllers/bookings.js`** — Orchestrates atomic booking creation, server-side price calculation (`days * listing.price`), mode-aware hold durations (`getBookingHoldPolicy`), `"Complete payment"` eligibility (`getBookingPaymentAvailability`), checkout `/verify`, and `/demo-pay`.
- **`controllers/webhooks.js`** — Receives Razorpay server-to-server events on `POST /webhooks/razorpay`, verifies raw HMAC signatures, and routes `payment.captured` and `payment.failed`.
- **`utils/bookingService.js`** — Contains the core financial state-transition engine: `expireStaleBookings`, transactional `confirmBookingPayment`, `failBookingPayment`, and out-of-transaction automated refunds (`refundPayment`).
- **`utils/razorpayClient.js`** — Dual-mode gateway client (`razorpay` vs `demo`), hold policy configuration (`RAZORPAY_HOLD_MINUTES = 10`, `DEMO_HOLD_MINUTES = 1`), constant-time `timingSafeEqual` HMAC helpers.
- **`utils/bookingDates.js`** — Pure UTC date validator enforcing future-only check-in dates, fixed start/end-of-day times (`00:00:00.000Z` to `23:59:59.999Z`), calendar rollover rejection, and max 365-day spans.

### Database Models & Frontend Scripts

- **`models/booking.js`** — Reservation records, statuses, timestamps, payment IDs, and compound indexes for fast overlap checks + idempotency.
- **`models/listing.js`** — Stay documents containing `bookingLockVersion` (our concurrency mutex field).
- **`models/webhookEvent.js`** — Processed Razorpay webhook IDs (`unique: true`) for atomic webhook deduplication.
- **`public/js/bookingCalendar.js`** — Interactive availability calendar (disables past & reserved dates in red, computes stay days & grand total, generates `Idempotency-Key` UUIDs, launches checkout).
- **`public/js/bookingCheckout.js`** — Handles both Razorpay Standard Checkout modal and Demo 1-Click modal, plus the live `MM:SS` countdown timer on Booking Summary in Razorpay mode.

---

## 3. End-to-End Sequence Diagram + Step-by-Step Guide

### How to Read This Diagram

- Each vertical box (**Guest Browser**, **Express Server**, **MongoDB Replica Set**, **Razorpay API / Webhook**) is a separate system component.
- Time flows strictly from **top to bottom** (Steps `1` through `24`).
- **Solid arrows (`->>`)** = sending a request or running an operation.
- **Dashed arrows (`-->>`)** = returning a response back to the caller.
- **`alt` / `else` blocks** = "if / else" decision branches inside the flow.

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Guest Browser
    participant API as Express Server
    participant DB as MongoDB Replica Set
    participant RZP as Razorpay API / Webhook

    Note over Browser,API: Phase 1 — Locking Dates & Creating an Order
    Browser->>API: POST /bookings (listingId, checkIn, checkOut, Idempotency-Key)
    API->>API: Check Joi schema, UTC date math & existing Idempotency-Key
    API->>DB: Start ACID Transaction
    DB->>DB: Listing.findOneAndUpdate ($inc bookingLockVersion)
    DB->>DB: Booking.findOne (overlap check on active CONFIRMED or PENDING_PAYMENT)
    alt Overlap Found
        DB-->>API: Abort transaction & throw 409 Conflict
        API-->>Browser: 409 Selected dates are already reserved
    else Dates Are Free
        DB->>DB: Insert Booking (PENDING_PAYMENT, expiresAt = now + 10m or 1m)
        DB-->>API: Commit Transaction
    end

    Note over API,RZP: Phase 2 — Gateway Order Created OUTSIDE DB Lock
    API->>RZP: Create Payment Order (server-computed paise, notes.bookingId)
    alt Gateway Fails
        API->>DB: Mark Booking = CANCELLED immediately
        API-->>Browser: 401 or 500 error (dates released)
    else Order Created
        API->>DB: Save razorpayOrderId on Booking
        API-->>Browser: 201 JSON (order_id, amount, keyId, paymentMode)
    end

    Note over Browser,RZP: Phase 3A — Synchronous Browser Checkout Path
    Browser->>RZP: Open Checkout Modal (User pays via Card / UPI)
    RZP-->>Browser: razorpay_order_id, razorpay_payment_id, razorpay_signature
    Browser->>API: POST /bookings/:id/verify
    API->>API: Verify HMAC-SHA256 via timingSafeEqual
    API->>DB: Run confirmBookingPayment (check expiry + overlap under lock)
    API-->>Browser: 200 Confirmed (or 410 + auto-refund if expired)

    Note over API,RZP: Phase 3B — Asynchronous Server-to-Server Webhook Backup
    RZP->>API: POST /webhooks/razorpay (raw bytes + x-razorpay-signature)
    API->>API: Verify HMAC-SHA256(rawBody, WEBHOOK_SECRET) via timingSafeEqual
    API->>DB: Insert WebhookEvent(eventId) + update Booking in ONE transaction
    API-->>RZP: 200 OK (duplicate eventId returns duplicate no-op)
```

---

### Complete Step-by-Step Breakdown of the Diagram

Here is what every single numbered step above actually does:

#### Phase 1 — Locking Dates & Creating a Reservation Hold

- **Step 1 (`POST /bookings`):**  
  When the guest picks dates on the calendar and clicks **"Reserve & Pay"**, `public/js/bookingCalendar.js` sends a `POST /bookings` JSON request containing `listingId`, `checkIn`, `checkOut`, `acceptTerms: true`, and an `Idempotency-Key` header (a UUID generated when the user picked those dates).
- **Step 2 (Pre-Transaction Validation & Idempotency Pre-Check):**  
  Before touching a database transaction:
  - Express checks `isLoggedIn` (401 if unauthenticated), `bookingLimiter` (429 if exceeding 60 requests/min), and `bookingSchema` (Joi format check).
  - `parseBookingDateRange` parses UTC calendar strings, rejects today/past dates (`400`), and locks stay bounds to `00:00:00.000Z`–`23:59:59.999Z`.
  - If an `Idempotency-Key` header was sent, `expireStaleBookings` expires overdue holds for this user+key, then checks if a booking with this `{ guest, idempotencyKey }` already exists. If active, it replays the existing order (`200`). If already expired, it returns `410 Gone`.
- **Step 3 (Start ACID Transaction):**  
  `mongoose.startSession()` + `session.withTransaction(...)` opens an atomic all-or-nothing transaction against MongoDB's WiredTiger storage engine. If anything fails inside the block, **every change rolls back cleanly**.
- **Step 4 (`Listing.findOneAndUpdate($inc bookingLockVersion)` — The Lock!):**  
  The server increments `bookingLockVersion` by `1` on the target `Listing`. This acquires a **document-level write lock** in MongoDB on *that specific stay* so no two users can concurrently evaluate availability for the same stay on stale snapshots. (If the listing doesn't exist -> `404`; if `listing.owner === req.user._id` -> `403`; if total `< ₹1` / 100 paise -> `400`).
- **Step 5 (Overlap Check Inside the Lock):**  
  Queries `Booking.findOne` for any booking on that listing whose date range intersects `[checkIn, checkOut]` AND is either `CONFIRMED` or still an unexpired `PENDING_PAYMENT` (`expiresAt > now`).
- **Steps 6–7 (`alt Overlap Found`):**  
  If a conflicting booking exists, the controller throws `ExpressError(409, "Selected dates are already reserved")`. The transaction aborts and the user sees a clean `409 Conflict` message.
- **Steps 8–9 (`else Dates Are Free`):**  
  If no conflict exists, MongoDB creates the `Booking` with `status: "PENDING_PAYMENT"` and `expiresAt = now + holdMs` (`10 minutes` in Razorpay mode, `1 minute` in Demo mode). Then the transaction commits immediately, releasing the WiredTiger lock on the `Listing`.

#### Phase 2 — Talking to Razorpay Outside the Lock

- **Step 10 (`Create Payment Order`):**  
  **After** the database transaction finishes, `razorpayClient.createPaymentOrder` calls Razorpay's API (`POST /v1/orders`) with the **server-computed** `amountInPaise` (`days * listing.price * 100`), `currency: "INR"`, `receipt: bookingId`, and `notes: { bookingId, listingId }`. (In `demo` mode, it skips the external network call and generates `order_demo_...`).
- **Steps 11–12 (`alt Gateway Fails`):**  
  If Razorpay rejects authentication (`401`) or times out (`500`), the server immediately runs a compensating DB update setting `PENDING_PAYMENT -> CANCELLED`, freeing the dates at once instead of stranding an unpaid hold.
- **Steps 13–14 (`else Order Created`):**  
  Saves `order.id` into `booking.razorpayOrderId` and returns `201 Created` to the browser with `{ booking, order_id, amount, currency, keyId, paymentMode }` — **never** sending `RAZORPAY_KEY_SECRET`.

#### Phase 3A — Synchronous Browser Checkout Confirmation

- **Step 15 (Open Payment Modal):**  
  `public/js/bookingCheckout.js` opens Razorpay Checkout (`window.Razorpay(options)`) using the `order_id` and `keyId` (or opens our clean 1-click Demo modal if `paymentMode === "demo"`).
- **Step 16 (Gateway Returns Signed Receipt):**  
  Once the guest authorizes payment, Razorpay's modal closes and returns three strings to the browser's `handler`: `razorpay_order_id`, `razorpay_payment_id`, and `razorpay_signature`.
- **Step 17 (`POST /bookings/:id/verify`):**  
  The frontend forwards those three fields to our backend so the server — not the browser — decides whether the payment is authentic.
- **Step 18 (Cryptographic HMAC Check):**  
  `verifyCheckoutSignature` recomputes `HMAC-SHA256(razorpay_order_id + "|" + razorpay_payment_id, RAZORPAY_KEY_SECRET)` and compares it against `razorpay_signature` using `crypto.timingSafeEqual`. Tampered signatures are rejected with `400`.
- **Steps 19–20 (`confirmBookingPayment` -> Result):**  
  Inside another ACID transaction, `confirmBookingPayment` re-checks that the hold has not expired (`expiresAt > now`) and no conflicting `CONFIRMED` booking snuck in.
  - On time -> sets `CONFIRMED`, saves `transactionId`, returns `200`.
  - Expired or taken -> saves `transactionId`, marks `REFUND_REQUIRED`, triggers `refundPayment()` -> updates to `REFUNDED`, and returns `410` (or `409`).

#### Phase 3B — Asynchronous Server-to-Server Webhook Safety Net

- **Step 21 (`POST /webhooks/razorpay`):**  
  Even if the user's browser crashed or closed right after paying (so Step 17 never happened), Razorpay's servers directly `POST` a `payment.captured` event to `/webhooks/razorpay`.
- **Step 22 (Raw-Byte Signature Check):**  
  `express.raw` preserves exact wire bytes (`rawBody`). `verifyWebhookSignature` checks `HMAC-SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)` with `timingSafeEqual` against the `x-razorpay-signature` header.
- **Step 23 (Idempotent Deduplication & State Transition):**  
  Inside a single ACID transaction, `WebhookEvent.create({ eventId })` and `Booking` confirmation run together. If Razorpay delivers the same webhook twice, the unique index on `eventId` rejects the duplicate (`11000`), rolling back harmlessly and returning `{ status: "duplicate" }`.
- **Step 24 (`200 OK` Acknowledgment to Razorpay):**  
  Returns HTTP `200` so Razorpay stops retrying that event cleanly.

---

## 4. Booking State Machine Explained

```mermaid
stateDiagram-v2
    [*] --> PENDING_PAYMENT: "ACID lock + overlap free (expiresAt = now + 10m Razorpay / 1m Demo)"

    PENDING_PAYMENT --> CANCELLED: "Razorpay order API fails OR payment.failed webhook"
    PENDING_PAYMENT --> EXPIRED: "expiresAt <= now (lazy cleanup before payment)"
    PENDING_PAYMENT --> CONFIRMED: "Valid HMAC before expiry AND still no overlap"
    PENDING_PAYMENT --> REFUND_REQUIRED: "Valid payment arrives AFTER expiry OR overlap conflict"

    EXPIRED --> REFUND_REQUIRED: "Late webhook or /verify arrives with captured paymentId"
    REFUND_REQUIRED --> REFUNDED: "razorpayClient.refundPayment() succeeds and stores refundId"
```

### What Each Status Means

- **`PENDING_PAYMENT`** — Temporary reservation hold blocking overlapping bookings only while `expiresAt > now`.
- **`CONFIRMED`** — Final paid reservation. Generates `transactionId` and `paidAt`. Non-refundable & non-cancellable per stay policy (`DELETE /bookings/:id` returns `400`).
- **`CANCELLED`** — Released reservation (either Razorpay failed to create an order on step 10, or Razorpay sent a `payment.failed` webhook).
- **`EXPIRED`** — Unpaid hold whose `expiresAt <= now` elapsed. Dates are freed automatically; late checkout cannot confirm it.
- **`REFUND_REQUIRED`** — Compensation state: real money was captured (`transactionId` saved), **but** the hold had already expired or conflicted, so confirmation was refused and a refund is needed.
- **`REFUNDED`** — `razorpayClient.refundPayment()` succeeded and stored `refundId` (`rfnd_...` or `rfnd_demo_...`).

---

## 5. Concurrency-Safe Double-Booking Prevention (Layman -> Storage Engine)

### 5.1 Plain-English Analogy: Two Ticket Clerks & One Cottage Key

Imagine two travelers — **Alice** and **Bob** — walk up to **two separate ticket clerks** at the exact same millisecond, both wanting **"Cozy Beachfront Cottage" on December 25**.

#### Attempt 1: Checking the whiteboard directly (Naive Code — FAILS)
Both clerks walk over and look at the cottage calendar on the wall:
1. Clerk 1 sees Dec 25 is empty.
2. Clerk 2 *also* sees Dec 25 is empty (Clerk 1 hasn't written anything yet!).
3. Clerk 1 walks back to their desk and writes: *"Reserved for Alice."*
4. Clerk 2 walks back and writes: *"Reserved for Bob."*
5. **Result:** Alice and Bob both arrive on Dec 25 for the same cottage!

#### Attempt 2: Taking a photocopy before checking (Bare DB Transaction — STILL FAILS!)
Now imagine you try to be clever using a normal database transaction: *"Before checking, each clerk gets a frozen **photocopy** of the reservation book."*
- Database transactions in MongoDB use **Snapshot Isolation** — literally giving each transaction its own frozen photocopy at `T = 0`.
- Clerk 1 looks at their photocopy -> empty! Prepares a **new sticky note #101** for Alice.
- Clerk 2 looks at their *own* photocopy -> empty! Prepares a **new sticky note #102** for Bob.
- Because they are writing onto **two brand-new, separate sticky notes** (`_id: 101` vs `_id: 102`) rather than editing the same existing note, MongoDB says *"No conflict!"* and glues **both** sticky notes into the book!
- **This famous database bug is called a *Phantom Read* / *Write Skew*.**

#### Attempt 3: WanderLust's Solution — The Brass Clipboard (`bookingLockVersion`)
Now imagine there is **one physical brass clipboard** hanging next to *Cozy Beachfront Cottage* with a tally counter on it (`bookingLockVersion`). Rule: **Before you can even check the dates for this cottage, you MUST add +1 to the cottage's clipboard inside your transaction.**

1. Both Clerk 1 and Clerk 2 reach for the *same* clipboard (`Listing._id`).
2. Clerk 1 grabs the clipboard, ticks `bookingLockVersion: 4 -> 5`, sees Dec 25 is open, adds Alice's booking, and locks it in (`Commit!`).
3. Clerk 2 tries to tick `bookingLockVersion` from `4 -> 5` while Clerk 1 holds it. MongoDB **detects a write conflict on that shared document**, tells Clerk 2: *"Wait — someone just modified this cottage's lock, start your transaction over with a fresh photocopy!"* (`TransientTransactionError` retry).
4. Clerk 2 restarts with a **fresh snapshot** (now seeing Alice's `PENDING_PAYMENT` booking!), runs the overlap query, immediately finds Alice's reservation, and politely tells Bob: **`409 Conflict — Selected dates are already reserved.`**
5. Meanwhile, **Clerk 3** booking a *different* property (*Mountain Cabin*) grabs *Mountain Cabin*'s own clipboard and doesn't wait for Clerk 1 at all!

---

### 5.2 Deep Technical Mechanics (Under the Hood)

#### Step A: Why Node.js Concurrency Causes Race Conditions
Node.js executes JavaScript on a single thread, **but database calls are asynchronous I/O**. When Request 1 executes `await Booking.findOne(...)`, the JS thread yields control to handle Request 2 while waiting on MongoDB's network socket. Without locking, Request 1 and Request 2 interleave right between *"read availability"* and *"write booking"* (a classic **TOCTOU — Time-of-Check to Time-of-Use** race).

#### Step B: Millisecond Timeline Under `Promise.all` (10 Simultaneous Requests)

Suppose 10 guests hit `POST /bookings` for the same listing & dates at `t = 0ms`:

```text
t = 0ms   Requests 1..10 arrive -> each starts session.withTransaction() (Snapshot S0)
t = 1ms   Requests 1..10 call Listing.findOneAndUpdate({ _id }, { $inc: { bookingLockVersion: 1 } })
t = 2ms   WiredTiger grants document write lock on that Listing to Request 1.
          Requests 2..10 hit WiredTiger WriteConflict -> driver automatically aborts & backs off!
t = 4ms   Request 1 checks Booking.findOne(...) -> null (free).
t = 6ms   Request 1 inserts Booking (#B1, PENDING_PAYMENT, expiresAt = now + holdMs).
t = 8ms   Request 1 COMMITS transaction -> releases lock on Listing & exposes #B1 globally.
t = 9ms   Requests 2..10 automatically retry on NEW snapshots (post-commit)!
          Now each acquires the lock sequentially, runs Booking.findOne(...), FINDS #B1,
          and throws ExpressError(409, "Selected dates are already reserved")!
Result:   1 × 201 Created, 9 × 409 Conflict. Zero double-bookings.
```

#### Step C: Why Locking on `Listing` Scales Better Than Collection Locks
- **Isolation granularity**: Locking on `Listing._id` is **per-property locking**. Two guests booking different stays experience **zero lock contention**.
- **Minimal lock hold time**: Inside `session.withTransaction`, we execute only 3 local database operations (~2–10 ms total). Razorpay's external HTTP call (`orders.create`, which takes 150–800 ms) runs **outside** the transaction ([`controllers/bookings.js`](../controllers/bookings.js)) so slow payment networks never stall MongoDB locks.
- **Disjoint dates on the same stay succeed**: When Alice books `May 10–12` and Bob concurrently books `May 13–15` on the *same* listing, MongoDB serializes their transactions briefly on `bookingLockVersion`, then Bob's retried overlap query for `May 13–15` finds zero overlap with `May 10–12`, so **both succeed cleanly (`201` -> `200`)** (proven in Test 21!).

---

## 6. Database Schema, Date Math & Indexes

### 6.1 Inclusive Date-Range Normalization (`utils/bookingDates.js`)

Timezones and checkout hour ambiguities are a frequent source of booking bugs (e.g., Guest A checks out at 11:00 AM, Guest B checks in at 2:00 PM vs full-day bookings). WanderLust eliminates ambiguity cleanly:

- **Strict format check**: Input must match `YYYY-MM-DD` (rejecting impossible calendar dates like `2027-02-30` by checking if JavaScript `Date.UTC` silently rolled the month/day forward).
- **Future-only check-in**: `checkInParts.midnight <= todayUtc` throws `400` (`"Only future dates are allowed for check-in"`).
- **Fixed UTC day boundaries**:
  - `checkIn`: fixed at **`00:00:00.000Z`** (12:00 AM UTC start of check-in day).
  - `checkOut`: fixed at **`23:59:59.999Z`** (11:59:59.999 PM UTC end of check-out day).
  - Example: Booking `2026-12-20` to `2026-12-22` = **3 inclusive days** (`days = ((checkOutMidnight - checkInMidnight) / MS_PER_DAY) + 1`), ending on Dec 22 by `11:59 PM`.
  - Max stay capped at `MAX_BOOKING_DAYS = 365`.
- **Two date intervals $[A_1, A_2]$ and $[B_1, B_2]$ overlap if and only if:**
  $$A_1 \le B_2 \quad \land \quad A_2 \ge B_1$$
  Which maps directly to our MongoDB overlap query:
  ```javascript
  Booking.findOne({
    listing: listing._id,
    checkIn: { $lte: checkOut },
    checkOut: { $gte: checkIn },
    $or: [
      { status: "CONFIRMED" },
      { status: "PENDING_PAYMENT", expiresAt: { $gt: now } },
    ],
  }).session(session);
  ```

### 6.2 Collection Fields & Why Every Index Exists

#### `Booking` (`models/booking.js`)
- **References:** `listing` (indexed), `guest` (indexed).
- **Pricing & Stay:** `checkIn`, `checkOut`, `days` (`min: 1`), `pricePerDay`, `totalPrice` (computed server-side).
- **Lifecycle:** `status` (`PENDING_PAYMENT`, `CONFIRMED`, `CANCELLED`, `EXPIRED`, `REFUND_REQUIRED`, `REFUNDED`), `expiresAt`.
- **Payment Audit Trail:** `idempotencyKey`, `razorpayOrderId` (indexed), `razorpayPaymentId`, `transactionId` (indexed), `refundId`, `paidAt`.
- **Compound Index 1 (Overlap Speed):** `{ listing: 1, status: 1, checkIn: 1, checkOut: 1 }` — makes per-listing conflict scans fast without full collection scans.
- **Compound Index 2 (Idempotency Guarantee):**
  ```javascript
  bookingSchema.index(
    { guest: 1, idempotencyKey: 1 },
    {
      unique: true,
      partialFilterExpression: { idempotencyKey: { $type: "string" } },
    },
  );
  ```
  Using `partialFilterExpression` guarantees requests *without* an `Idempotency-Key` don't collide on `null`, while requests *with* an `Idempotency-Key` are strictly deduplicated per guest even under concurrent retries.

#### `Listing` (`models/listing.js`)
- **`bookingLockVersion`** (`Number`, default `0`) — monotonic counter mutated inside transactions solely to acquire WiredTiger's document-level write lock for that stay.

#### `WebhookEvent` (`models/webhookEvent.js`)
- **`eventId`** (`String`, `unique: true`, required) — stores Razorpay's `x-razorpay-event-id` (or fallback `${eventType}:${paymentEntity.id}`) inside the confirmation/failure transaction so duplicate webhook deliveries always fail atomically with `11000`.

---

## 7. The Mode-Aware Hold Timer & Crash-Safe Expiry

### Plain-English Analogy: A Stamped Parking Ticket vs. Someone Holding a Stopwatch

- **In-memory `setTimeout` (Stopwatch in RAM):** Imagine an attendant starts a 10-minute stopwatch in their head when you park. If the attendant goes home (server restart / crash / deploy), nobody remembers when your 10 minutes started — your car sits there blocking the spot forever!
- **Persisted `expiresAt` in MongoDB (Stamped Ticket):** We stamp the exact deadline timestamp (`expiresAt = now + holdMs`) directly onto the database record. Even if the server shuts down for an hour and reboots, every check compares `Date.now()` against that stored `expiresAt` timestamp accurately!

### Dual Hold Policy (`getBookingHoldPolicy` in `utils/razorpayClient.js`)

> [!info] Mode-Specific Timers
> - **`PAYMENT_MODE=razorpay`** (`RAZORPAY_HOLD_MINUTES = 10`): Holds dates for **10 minutes** (`600,000 ms`) and displays a live countdown timer (`#booking-expiry-banner` / `#booking-expiry-countdown`) on the **Booking Summary** page ([`views/bookings/show.ejs`](../views/bookings/show.ejs)).
> - **`PAYMENT_MODE=demo`** (`DEMO_HOLD_MINUTES = 1`): Holds dates for **1 minute** (`60,000 ms`) with **no countdown banner** — keeping sandbox payments streamlined to 1 click.

### How Expiry Is Enforced Without Crons or Stale UI

1. **Instant Expiration at Write Time:**  
   Even if `EXPIRED` cleanup hasn't run yet, `POST /bookings` overlap queries require `status: "PENDING_PAYMENT", expiresAt: { $gt: now }`. The millisecond `expiresAt` passes, new guests can book those dates cleanly.
2. **Lazy Cleanup (`expireStaleBookings`) on Every Read:**  
   Whenever someone views `/listings/:id`, `/bookings`, `/bookings/:id`, or replays an `Idempotency-Key`, `expireStaleBookings` updates matching overdue `PENDING_PAYMENT` bookings (`expiresAt <= now`) to `EXPIRED`.
3. **`Cache-Control: no-store`:**  
   Set on listing pages, booking history, and booking summary routes so browser back-button navigation never shows stale green dates or an already-expired Pay button.
4. **Synced Live Countdown (`bookingCheckout.js` + SSR):**  
   On `/bookings/:id` in Razorpay mode, the controller computes `initialCountdown` (`MM:SS` via `formatRemainingMmSs`) from `booking.expiresAt - now`, and **only** renders `#booking-expiry-banner` when `canPay && holdPolicy.showCountdown` is true — guaranteeing `bookingCheckout.js` is always loaded alongside `#booking-expiry-countdown` so the timer ticks live every second (`09:59`, `09:58`, ..., `00:00`) and never freezes! Once the countdown hits zero, the UI marks itself `EXPIRED` and hides `#razorpay-pay-btn`.

> [!tip] Why NOT use a MongoDB TTL Index that auto-deletes expired bookings?
> If MongoDB deleted expired `Booking` documents automatically, you would **lose audit history** and break late-payment refunds: if a guest's payment settled 5 seconds after the hold expired, the server still needs that `Booking` document (`totalPrice`, `razorpayOrderId`, `guest`) to know **how much to refund** and record `REFUNDED` + `refundId`!

---

## 8. Dual Idempotency (Preventing Duplicate Orders & Duplicate Webhooks)

### Plain-English Analogy: The Elevator Button

If you press an elevator button 5 times while impatient, you expect **one** elevator trip — not 5 separate elevators dispatched for you. That property — *"running the same operation multiple times produces the same single effect as running it once"* — is **Idempotency**.

### Layer 1: Guest Booking Request Idempotency (`Idempotency-Key`)

1. **Client Minting:** When a guest selects a date range in `public/js/bookingCalendar.js`, it calls `window.crypto.randomUUID()` and stores `currentIdempotencyKey` (reset if the user clears/changes dates).
2. **Header Transmission:** Submitting sends `"Idempotency-Key": currentIdempotencyKey`.
3. **Pre-Lock Check + `11000` Fallback:**
   - Before opening a transaction, `createBooking` checks `Booking.findOne({ guest: req.user._id, idempotencyKey })`.
   - If two identical retry packets race concurrently, the partial unique index `{ guest: 1, idempotencyKey: 1 }` rejects the duplicate insert with MongoDB `error.code === 11000`; the catch block recovers seamlessly by returning the already-created hold (`200`, `idempotentReplay: true`, same `razorpayOrderId` — **zero** duplicate Razorpay API calls).
   - **Expired Replay Guard:** `respondWithIdempotentBooking` checks if that replayed hold is already `EXPIRED` (`expiresAt <= now`); if so, it throws **`410 Gone`** instead of reviving a dead hold!

### Layer 2: Payment Gateway Webhook Idempotency (`WebhookEvent`)

Razorpay delivers webhooks with **at-least-once** guarantees (if your server responds slowly, Razorpay retries the exact same webhook).

Inside `confirmBookingPayment` & `failBookingPayment` ([`utils/bookingService.js`](../utils/bookingService.js)):
- The **very first operation inside the MongoDB transaction** inserts `{ eventId, eventType, booking }` into the `WebhookEvent` collection (where `eventId` is unique).
- If Razorpay sends the same event twice:
  1. The second transaction hits MongoDB duplicate key error `11000` on `WebhookEvent.eventId`.
  2. MongoDB aborts the transaction — rolling back any partial changes.
  3. The controller catches `11000` and returns `200 { received: true, status: "duplicate" }`.
- Because `WebhookEvent` creation and `Booking` status mutation live inside **one atomic transaction**, they succeed together or fail together — never out of sync.

---

## 9. Payment Gateway & How We Verify Money Was Actually Received

### 9.1 Security Boundaries & Dual-Mode Design

1. **Server-Side Price Authority:**  
   The client never sends a price or amount! The backend reads `listing.price` from MongoDB inside the transaction, multiplies by `days`, enforces Razorpay's minimum (`>= 100` paise / `₹1`), and passes `amountInPaise` directly to Razorpay.
2. **Credential Isolation:**  
   `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` stay strictly on the server. Only public `RAZORPAY_KEY_ID` reaches the browser.
3. **Strict Mode Separation (`getBookingPaymentAvailability`):**
   - Orders created in Demo mode start with `order_demo_...`.
   - Orders created in Razorpay mode use real `order_...` IDs.
   - In **My bookings** (`/bookings`), `"Complete payment"` is rendered **only** when `PAYMENT_MODE=razorpay`, `RAZORPAY_KEY_ID` is configured, the hold is active, and the order is NOT an `order_demo_` order.
   - Cross-mode payment requests are also rejected cleanly on the backend (`verifyPayment` blocks `order_demo_...`, and `demoPay` blocks non-demo orders).

---

### 9.2 How Cryptographic Proof (`HMAC-SHA256`) Works — Explained Simply

Think of **`HMAC-SHA256`** as a **tamper-proof mathematical wax seal**:

- Both **WanderLust** and **Razorpay** share a private secret key (`RAZORPAY_KEY_SECRET` for checkout, `RAZORPAY_WEBHOOK_SECRET` for webhooks) that **nobody else knows** — not even the user's browser!
- When Razorpay collects payment, it combines the Order ID and Payment ID (`"order_ABC|pay_XYZ"`), mixes them with `RAZORPAY_KEY_SECRET` using SHA-256 hashing, and produces a unique signature string (`razorpay_signature`).
- Even if a hacker in Chrome DevTools changes **a single letter** of `pay_XYZ` or guesses a fake payment ID, they cannot forge the matching signature without knowing `RAZORPAY_KEY_SECRET`.
- When WanderLust receives the callback, our backend runs the **exact same formula** with our copy of `RAZORPAY_KEY_SECRET`. If our computed hash matches Razorpay's signature, we have **mathematical proof** that Razorpay actually verified that payment!

> [!warning] Why We Use `crypto.timingSafeEqual` Instead of `===`
> Normal string comparison (`a === b`) stops checking at the very first mismatched character, taking slightly different nanoseconds depending on *where* a guess failed. `crypto.timingSafeEqual(expectedBuf, actualBuf)` always checks buffers in **constant time**, neutralizing timing side-channel attacks.

---

### 9.3 Two Independent Verification Paths

#### Path A — Synchronous Browser Verification (`POST /bookings/:id/verify`)

1. Checkout modal returns `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }`.
2. Joi (`verifyPaymentSchema`) validates format (`signature` must be hex).
3. Controller checks ownership (`booking.guest === req.user._id`), rejects demo orders, checks `booking.razorpayOrderId === razorpay_order_id`, and validates:
   ```javascript
   HMAC_SHA256(`${orderId}|${paymentId}`, RAZORPAY_KEY_SECRET) === razorpay_signature
   ```
4. Calls `confirmBookingPayment` to confirm atomically (or auto-refund if expired).

#### Path B — Asynchronous Server Webhook (`POST /webhooks/razorpay`)

1. **Raw Body Capture (`app.js`):**  
   Mounted **before** `express.json()` using `app.use("/webhooks", express.raw({ type: "application/json" }), webhooksRouter)`. Hashing the untouched raw wire `Buffer` ensures whitespace or JSON key ordering never alters the SHA-256 digest!
2. **Webhook Signature Verification:**  
   Validates `x-razorpay-signature` against `HMAC_SHA256(rawBody, RAZORPAY_WEBHOOK_SECRET)` with `timingSafeEqual`.
3. **Event Dispatch (`controllers/webhooks.js`):**
   - `payment.captured` -> extracts `bookingId` from `payment.entity.notes.bookingId` and runs `confirmBookingPayment({ bookingId, paymentId, eventId, eventType })`.
   - `payment.failed` -> runs `failBookingPayment` to release the `PENDING_PAYMENT` hold (`CANCELLED`) immediately.

---

### 9.4 Late Payment Defense & Automatic Refund Compensation

What if a user opens the Razorpay modal at `09:50`, enters their OTP slowly, and Razorpay captures the money at `10:15` (15 seconds *after* the hold expired)?

Inside `confirmBookingPayment` (`utils/bookingService.js`):
1. If `booking.status === "CONFIRMED"` already -> safe idempotent `{ status: "already_confirmed" }`.
2. Checks `booking.status !== "PENDING_PAYMENT" || booking.expiresAt <= now`. If expired:
   - Stores `razorpayPaymentId`, `transactionId`, `paidAt`.
   - Sets status = **`REFUND_REQUIRED`** (`expired_refund_required`). **Never confirms an expired stay!**
3. Defense-in-depth overlap check: increments `Listing.bookingLockVersion` and verifies no other `CONFIRMED` booking overlaps those dates. If another guest already took the freed dates, marks **`REFUND_REQUIRED`** (`conflict_after_expiry`).
4. **Outside** the DB transaction, invokes `razorpayClient.refundPayment({ paymentId, amountInPaise })`:
   - Succeeds -> updates status to **`REFUNDED`** and saves `refundId` (`rfnd_...`).
   - Fails -> preserves **`REFUND_REQUIRED`** in MongoDB and logs an error so ops/reconciliation can retry safely.

---

## 10. Failure Mode Playbook

> [!success] 10 Guests Click Book Simultaneously
> - **Mechanism:** WiredTiger lock on `Listing.bookingLockVersion` serializes the writes; `Booking.findOne` overlap check blocks losers.
> - **Outcome:** Exactly `1 × 201 Created`, `9 × 409 Conflict`. Only 1 DB document created.

> [!success] Simultaneous Bookings for Disjoint Dates on Same Listing
> - **Mechanism:** Same `Listing` lock serializes briefly (~ms), then disjoint range predicates both find zero overlap.
> - **Outcome:** Both succeed (`201`), confirm independently (`200`), and store separate `transactionId` values.

> [!success] Double-Click / Network Retry (`Idempotency-Key`)
> - **Mechanism:** Pre-check + `{ guest, idempotencyKey }` partial unique index catch (`11000`).
> - **Outcome:** Returns `200` replay with identical `order_id` (`idempotentReplay: true`); Razorpay API called once. Returns `410 Gone` if already expired.

> [!danger] Razorpay Order Creation Fails (`401` / `500`)
> - **Mechanism:** External HTTP call runs *after* hold commit, wrapped in `try/catch` compensation.
> - **Outcome:** Sets `Booking.status = CANCELLED` immediately so dates are freed at once.

> [!danger] Guest Pays, Then Browser Crashes Before `/verify`
> - **Mechanism:** Razorpay delivers `payment.captured` to `POST /webhooks/razorpay` directly server-to-server.
> - **Outcome:** Raw HMAC passes -> `confirmBookingPayment` transitions booking to `CONFIRMED` anyway.

> [!warning] Server Restarts During an Active Hold
> - **Mechanism:** Deadline `expiresAt` lives in MongoDB (`10m` Razorpay / `1m` Demo), enforced via overlap query (`expiresAt > now`) and lazy `expireStaleBookings`.
> - **Outcome:** Holds automatically transition to `EXPIRED`, Pay buttons disappear, and dates reopen cleanly.

> [!warning] Payment Captures After Hold Expires
> - **Mechanism:** `confirmBookingPayment` catches `expiresAt <= now` under lock, refuses confirmation, marks `REFUND_REQUIRED`, and invokes `refundPayment()` outside transaction.
> - **Outcome:** Moves to `REFUNDED` with `refundId` (or stays `REFUND_REQUIRED` if refund API fails) and returns `410 Gone`.

---

## 11. Deep System Design Interview Q&A (12 Questions)

### Q1. Why didn't a plain MongoDB ACID transaction stop double-booking?

> [!question] What interviewers test here: MVCC Snapshot Isolation vs. Serializable locking (Write Skew / Phantom Reads).

- **Short Answer:** Because MongoDB transactions default to **Snapshot Isolation**. Two concurrent transactions querying for an *absent* overlap both read the same pre-insert snapshot, see zero conflicts, and insert *separate* new `_id` documents — causing a **phantom double-booking**.
- **Deep Dive:** WiredTiger detects conflicts only when two transactions write to the **exact same existing document**. By running `Listing.findOneAndUpdate({ _id }, { $inc: { bookingLockVersion: 1 } }, { session })` first inside `withTransaction()`, both transactions attempt to mutate the same parent `Listing` record. WiredTiger aborts the second transaction with `WriteConflict` (`TransientTransactionError`), and Mongoose's `withTransaction` automatically retries it on a **fresh post-commit snapshot** — where it now sees the winner's `PENDING_PAYMENT` hold and throws `409 Conflict`.

---

### Q2. Isn't locking on `Listing` a scalability bottleneck under heavy load?

> [!question] What interviewers test here: Lock granularity, lock hold time, and scaling bottlenecks.

- **Short Answer:** The lock is partitioned **per listing** (not global), and held only for milliseconds because network I/O runs outside the transaction.
- **Deep Dive & Numbers:** Suppose booking DB checks take ~5 ms inside WiredTiger. One listing can serialize ~200 competing reservation attempts per second without queueing across other stays (bookings for Villa A never touch Villa B). Crucially, creating the Razorpay order (`150–800 ms` external HTTPS round-trip) happens **after** the transaction commits, never inside the lock.
- **When to evolve:** Only for extreme single-item flash sales (e.g., 50,000 people fighting for 1 concert/Taylor Swift listing at `t=0`) would parent-document contention degrade retries — at that scale you would move initial admission control to Redis atomic `SET NX PX` / Lua scripts or pre-sharded inventory counters.

---

### Q3. How does a parent document lock compare to Per-Day Inventory Rows or PostgreSQL Exclusion Constraints?

> [!question] What interviewers test here: Trade-offs across database engines & schema patterns.

- **Parent Document Lock (WanderLust's choice):**
  - *Pros:* One `Booking` doc per stay regardless of length (1 to 365 days), no pre-populated date rows, clean partial status lifecycle (`CONFIRMED`, `EXPIRED`, `REFUNDED`).
  - *Cons:* Requires MongoDB replica set + explicit `$inc` lock discipline on every write path that creates bookings.
- **Per-Day Inventory Collection (`{ listingId, date, bookingId }`, unique on `{ listingId, date }`):**
  - *Pros:* Overlap prevents via `E11000` index violation without a parent lock.
  - *Cons:* Booking a 30-day stay requires inserting 30 rows atomically (still needs a transaction!) and carefully cleaning up/deleting rows whenever holds expire/cancel so freed dates can be rebooked.
- **PostgreSQL `SELECT ... FOR UPDATE` or `EXCLUDE USING gist`:**
  - *Best relational fit:* In Postgres, locking the parent listing row (`SELECT id FROM listings WHERE id = $1 FOR UPDATE`) works identically, OR adding an `EXCLUDE USING gist (listing_id WITH =, daterange(check_in, check_out, '[]') WITH &&) WHERE (status IN ('CONFIRMED', 'PENDING_PAYMENT'))` enforces overlap uniqueness directly in the B-tree/GiST index!

---

### Q4. Why use MongoDB transactions instead of a Redis Distributed Lock (Redlock)?

> [!question] What interviewers test here: Dual-write consistency, Redis fencing tokens, and operational complexity.

- **Short Answer:** Keeping locks inside the primary database eliminates split-brain bugs and extra infrastructure unless throughput forces Redis.
- **Deep Dive:** With Redis locks + MongoDB storage, you introduce a two-system failure window: what if a Node.js garbage-collection pause exceeds the Redis lock TTL, letting two processes think they hold the lock and both write to MongoDB (requiring **fencing tokens** on every DB write anyway)? Or what if Redis fails over asynchronously and loses the lock key? Since WanderLust already requires a MongoDB replica set for ACID transactions and sessions, acquiring the lock on `Listing` inside the **same database engine** that commits `Booking` gives atomic **fencing + persistence** in one step.

---

### Q5. Why keep BOTH `/bookings/:id/verify` AND `/webhooks/razorpay`?

> [!question] What interviewers test here: Sync UX vs. async reliability (eventual consistency).

- **`/bookings/:id/verify` (Sync Path):** Gives the guest immediate feedback the instant Razorpay Checkout resolves in their browser (~200 ms -> `Booking Confirmed` screen).
- **`/webhooks/razorpay` (Async Path):** Acts as our reliable server-to-server fallback when the browser dies (tab closed after UPI PIN, cellular drop, browser crash) or when payments capture asynchronously. Razorpay automatically retries undelivered webhooks.
- Both call the exact same transactional `confirmBookingPayment()`, so whichever arrives first confirms the stay cleanly and the second gets a safe `already_confirmed` (or `duplicate`) no-op.

---

### Q6. Why mount `express.raw()` specifically for `/webhooks` BEFORE `express.json()`?

> [!question] What interviewers test here: Cryptographic byte fidelity in Express middleware pipelines.

- Razorpay signs the **exact raw UTF-8 HTTP payload bytes** sent over the wire (`HMAC-SHA256(rawBody, webhookSecret)`).
- If `express.json()` runs first, it parses the body into a JS object and discards raw bytes. Calling `JSON.stringify(req.body)` later can alter whitespace, key order, floating-point representation, or Unicode escape sequences (`\u0026` vs `&`) — changing the SHA-256 digest and causing valid Razorpay webhooks to fail signature checks (`400`)!
- Mounting `app.use("/webhooks", express.raw({ type: "application/json" }), webhooksRouter)` **before** `app.use(express.json())` preserves the exact `Buffer`.

---

### Q7. Why use `crypto.timingSafeEqual` instead of `expected === signature`?

> [!question] What interviewers test here: Cryptographic best practices (Timing Side-Channel Prevention).

- JavaScript's `===` operator compares strings byte-by-byte and returns `false` on the **first mismatched byte**. An attacker measuring tiny response-time statistics across thousands of requests could deduce prefix bytes incrementally.
- First verifying equal lengths and then running `crypto.timingSafeEqual(expectedBuf, actualBuf)` inspects every byte in constant time regardless of where a mismatch occurs.

---

### Q8. How do you handle the race between a hold expiring at 10:00 and a payment finishing at 10:01?

> [!question] What interviewers test here: Financial correctness under boundary race conditions.

- **Two-part atomic guard:**
  1. As soon as `now >= expiresAt`, overlap checks stop treating that `PENDING_PAYMENT` hold as blocking, allowing waiting travelers to book those dates cleanly.
  2. When the late `/verify` or `payment.captured` webhook arrives at `10:01`, `confirmBookingPayment()` re-checks `booking.status === "PENDING_PAYMENT" && booking.expiresAt > now` **inside the ACID transaction**. Because it is expired (or already conflicted with a new guest's booking), confirmation is strictly refused, `transactionId` is preserved for audit, status becomes `REFUND_REQUIRED`, and `refundPayment()` executes outside the transaction to issue an automatic refund (`REFUNDED`).

---

### Q9. Why should an `Idempotency-Key` NOT keep replaying a dead booking, and why use a `partialFilterExpression`?

> [!question] What interviewers test here: Idempotency lifecycle & sparse/partial indexing subtleties.

- **Dead Replay Risk:** If a guest tries to book, waits past their hold timeout, and retries with a stale cached `Idempotency-Key`, replaying an expired `order_...` would either silently reopen dead dates or fail mid-checkout. Checking `existing.status === "EXPIRED" || existing.expiresAt <= now` in `respondWithIdempotentBooking` rejects expired keys cleanly with **`410 Gone`**.
- **Partial Unique Index Subtleties:** In MongoDB, a naive `unique: true` index on `{ guest, idempotencyKey }` treats missing fields as `null`, allowing at most *one* booking without an `Idempotency-Key` per guest before crashing with `11000`! Adding `partialFilterExpression: { idempotencyKey: { $type: "string" } }` indexes *only* bookings that actually carry a string `idempotencyKey`.

---

### Q10. What happens if Razorpay's `refundPayment()` succeeds, and our server crashes BEFORE updating `REFUND_REQUIRED` -> `REFUNDED` in MongoDB?

> [!question] What interviewers test here: Compensation idempotency & reconciliation design.

- Because we persisted **`REFUND_REQUIRED`** and **`transactionId`** *atomically before* calling Razorpay's refund API, there is a durable breadcrumb in the database of every captured payment that needs refunding!
- In production recovery (a periodic reconciliation worker scanning `status: "REFUND_REQUIRED"`), you query Razorpay (`payments.fetch(paymentId)` or `payments.fetchMultipleRefund(paymentId)`) to check whether a refund already exists on Razorpay's side: if yes, sync `refundId` and flip to `REFUNDED` without issuing a duplicate refund; if no, safely retry `refundPayment()`.

---

### Q11. How do you prevent timezone off-by-one bugs between guests in India (`IST +05:30`), the US (`PST -08:00`), and the server?

> [!question] What interviewers test here: Calendar-date vs timestamp normalization.

- Hotel/stay dates are **calendar dates**, not local timestamps. If a user in Mumbai picks `2026-12-25` and the browser converts midnight local time to ISO UTC (`2026-12-24T18:30:00.000Z`), naive date serialization shifts the reservation back to December 24!
- In `utils/bookingDates.js` (`parseUtcDateParts`) and `public/js/bookingCalendar.js`, stay dates are exchanged as pure `YYYY-MM-DD` date strings and normalized strictly in **UTC** (`Date.UTC(year, month - 1, day, 0, 0, 0, 0)` for check-in, `23:59:59.999Z` for check-out). Additionally, the server passes `minBookingDate` (`getMinimumBookableDateString`) down to the browser calendar so client UI and backend validation always agree.

---

### Q12. What if Razorpay's webhook arrives 5 milliseconds BEFORE `/verify`, or `/verify` arrives 5 milliseconds BEFORE the webhook?

> [!question] What interviewers test here: Concurrent state convergence & idempotency across channels.

- Both endpoints converge on `confirmBookingPayment({ bookingId, paymentId, eventId })`:
  - **Winner:** Enters `session.withTransaction()`, transitions `PENDING_PAYMENT -> CONFIRMED`, saves `transactionId`, commits.
  - **Loser (arriving 5 ms later):** Reads `booking.status === "CONFIRMED"` inside its own transaction (which waits briefly if hitting the same `WebhookEvent` or sees `CONFIRMED` on fresh read) and immediately returns `{ status: "already_confirmed", booking }`. Neither returns an error (`200 OK` on both `/verify` and webhook), and no double-refund or double-confirmation occurs!

---

## 12. Automated Test Verification Suite (Tests 15–24)

Every behavior above is verified automatically in **`tests/app.integration.test.js`** using **Jest 30 + Supertest 7** against a live **`MongoMemoryReplSet`** (MongoDB WiredTiger replica set so real multi-document ACID transactions execute cleanly).

#### 🧪 Test 15 — 10-Way Concurrency Stampede
- **Scenario:** Fires 10 parallel `POST /bookings` requests (`Promise.all`) for the exact same listing and dates.
- **Verified Assertions:** Exactly **1 × `201 Created`** and **9 × `409 Conflict`**; only `1` document saved in MongoDB; Razorpay order creation invoked once; UTC day bounds (`T00:00:00.000Z` to `T23:59:59.999Z`) preserved.

#### 📅 Test 16 — Date Boundaries, Self-Booking & Inclusive Overlap
- **Scenario:** Tests unauthenticated requests, today/past dates, inverted `checkOut < checkIn`, owner self-booking, same-day 1-day stay, same-day checkout overlap, and day-after booking.
- **Verified Assertions:** Rejects unauthenticated (`401`), today/past/inverted dates (`400`), owner self-booking (`403`), and bookings starting on an active checkout day (`409`); allows 1-day stays and day-after check-ins (`201`).

#### 🔁 Test 17 — `Idempotency-Key` Deduplication
- **Scenario:** Sends two `POST /bookings` requests carrying the same `Idempotency-Key: "req-key-001"`.
- **Verified Assertions:** Second call returns `200 OK` with `idempotentReplay: true`, matching `booking._id` and `order_id`, only `1` DB record, and `createOrderSpy` called once.

#### 🔔 Test 18 — Webhook HMAC Verification & Event Idempotency
- **Scenario:** Sends tampered signature, valid `payment.captured`, and duplicate `x-razorpay-event-id: "evt_001"` deliveries to `POST /webhooks/razorpay`.
- **Verified Assertions:** Invalid signature returns `400`; valid webhook confirms booking (`CONFIRMED`, stores `razorpayPaymentId`); duplicate delivery returns `200 { status: "duplicate" }` with only `1` `WebhookEvent` stored.

#### 💳 Test 19 — Standard Checkout Verification & No-Cancellation Policy
- **Scenario:** Inspects listing/booking views for secret leakage, validates form submissions, enforces guest ownership, tests missing/invalid HMAC signatures, verifies valid signature confirmation, and tests cancellation.
- **Verified Assertions:** `RAZORPAY_KEY_ID` exposed safely without `RAZORPAY_KEY_SECRET`; non-owners blocked (`403`); tampered/missing signatures return `400`; valid HMAC confirms (`CONFIRMED`, `transactionId`); `DELETE /bookings/:id` returns `400`.

#### ⚠️ Test 20 — Minimum Amount & Razorpay Outage Rollback
- **Scenario:** Tests booking below `100` paise (`₹1`) and simulates Razorpay throwing `401` and `500` errors during order creation.
- **Verified Assertions:** `< 100` paise rejected (`400`); `401`/`500` errors propagate cleanly and cancel the temporary `PENDING_PAYMENT` hold so dates aren't stranded.

#### 🔀 Test 21 — Concurrent Disjoint Dates on the Same Listing
- **Scenario:** Two guests concurrently book and verify non-overlapping ranges on the **same listing**.
- **Verified Assertions:** Both get `201`, both verify (`200`) with distinct `transactionId` values, and `2` `CONFIRMED` documents exist for that listing.

#### 🩺 Test 22 — Database & Supabase Storage `/health` Monitor
- **Scenario:** Calls `GET /health` when Supabase Storage is healthy vs mocked unreachable (paused project).
- **Verified Assertions:** Returns `200 { status: "ok", db: "connected", supabase: "connected" }` when reachable, and `503 degraded` when unreachable.

#### ⏱️ Test 23 — 10-Minute Razorpay Hold Expiry, Countdown & Auto-Refund
- **Scenario:** Tests an active Razorpay hold, an abandoned `order_demo_...` hold viewed in Razorpay mode, an expired hold across restarts, expired `Idempotency-Key` replay, late `/verify`, and late webhook with refund API failure.
- **Verified Assertions:** Listing T&C displays `10-minute reservation hold`; active Razorpay detail shows `#razorpay-pay-btn`, `#booking-expiry-countdown`, and loads `bookingCheckout.js`; `/bookings` shows `"Complete payment"` **only** for active Razorpay orders (`"View details"` for expired & demo holds); expired holds transition to `EXPIRED`; expired replay returns `410`; late `/verify` marks `REFUNDED` (`410`); failed auto-refund leaves `REFUND_REQUIRED`; released dates remain rebookable with a fresh 10-minute window.

#### 🧪 Test 24 — `PAYMENT_MODE=demo` & Mode Isolation
- **Scenario:** Verifies `/demo-pay` returns `404` when disabled, switches to `PAYMENT_MODE=demo`, creates a hold, checks history/detail pages, tests simulated decline (`402`), simulated success (`200`), and expired demo auto-refund (`410`).
- **Verified Assertions:** Listing T&C displays `1-minute reservation hold`; demo hold expires in ~`1` minute; `/bookings` renders `"View details"` without `"Complete payment"`; `/bookings/:id` shows `#razorpay-pay-btn` without `#booking-expiry-countdown`; valid completion saves `pay_demo_...`; expired demo hold triggers `rfnd_demo_...` (`REFUNDED`).

#### 📊 Test 26 — Pino Structured Logging & Redaction
- **Scenario:** Tests automatic and caller-supplied `X-Request-Id` headers on `/health` and verifies Pino redaction rules against sensitive headers and secrets.
- **Verified Assertions:** Echoes `X-Request-Id`, defaults to a UUID when omitted, and redacts `req.headers.cookie`, `req.headers.authorization`, `req.headers['x-razorpay-signature']`, `password`, and `keySecret` to `"[REDACTED]"`.

---

### Observed `k6` Load Benchmark (Docker App + MongoDB 7 Replica Set `rs0`)

Run via `load-tests/booking-benchmark.js` against our containerized Express + MongoDB 7 replica set (`PAYMENT_MODE=demo`):

> [!success] Verified `k6` Metrics (`1,128` requests · `0.00%` unexpected errors · `1,108 / 1,108` checks passed)
> - **Total Sustained Throughput:** `48.81 req/s` across 28 active concurrent VUs (`48` max VUs configured).
> - **20-VU Contested Spike (`contested_double_booking`):** `1 × 201 Created`, `19 × 409 Conflict`, `0` unexpected errors (`0.00%` failure rate).
> - **Concurrent Disjoint Bookings + Checkout (`disjoint_bookings_and_checkout`, `12` VUs × `15s` -> `298` requests / `149` full bookings):** `booking_create_duration` avg `546.67ms` (`p95 = 1.03s`), `booking_confirm_duration` avg `588.65ms` (`p95 = 1.00s`), `0.00%` failure rate.
> - **Concurrent SSR Browse (`read_heavy_browse`, `16` VUs × `15s` -> `790` requests):** avg `257.44ms`, median `250.63ms`, `p95 = 363.88ms`, `0.00%` failure rate.
