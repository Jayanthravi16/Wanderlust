import http from "k6/http";
import { check, sleep } from "k6";
import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://app:8080";
const CONTESTED_VUS = Number(__ENV.CONTESTED_VUS || 20);
const PARALLEL_VUS = Number(__ENV.PARALLEL_VUS || 12);
const BROWSE_VUS = Number(__ENV.BROWSE_VUS || 16);

const contestedCreated = new Counter("contested_created");
const contestedConflict = new Counter("contested_conflict");
const contestedUnexpected = new Counter("contested_unexpected");
const bookingCreateDuration = new Trend("booking_create_duration", true);
const bookingConfirmDuration = new Trend("booking_confirm_duration", true);

export const options = {
  scenarios: {
    contested_double_booking: {
      executor: "per-vu-iterations",
      vus: CONTESTED_VUS,
      iterations: 1,
      exec: "contestedBooking",
      maxDuration: "30s",
    },
    disjoint_bookings_and_checkout: {
      executor: "constant-vus",
      vus: PARALLEL_VUS,
      duration: "15s",
      startTime: "3s",
      exec: "parallelBookings",
    },
    read_heavy_browse: {
      executor: "constant-vus",
      vus: BROWSE_VUS,
      duration: "15s",
      startTime: "3s",
      exec: "browseListings",
    },
  },
  thresholds: {
    contested_created: ["count==1"],
    contested_conflict: [`count==${CONTESTED_VUS - 1}`],
    contested_unexpected: ["count==0"],
    "http_req_failed{scenario:contested_double_booking}": ["rate==0"],
    "http_req_failed{scenario:disjoint_bookings_and_checkout}": ["rate==0"],
    "http_req_failed{scenario:read_heavy_browse}": ["rate==0"],
    "http_req_duration{scenario:disjoint_bookings_and_checkout}": ["p(95)<1500"],
    "http_req_duration{scenario:read_heavy_browse}": ["p(95)<1500"],
  },
};

function futureDate(daysAhead) {
  const date = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

function extractListingIdsFromHtml(html) {
  const matches = html.match(/\/listings\/([a-f0-9]{24})/g) || [];
  const ids = matches.map((path) => path.split("/").pop());
  return [...new Set(ids)];
}

function signupGuest(index, suffix) {
  const jar = new http.CookieJar();
  const username = `k6_guest_${suffix}_${index}`;
  const payload = {
    username,
    email: `${username}@example.com`,
    password: "K6GuestPassword123!",
  };
  const res = http.post(`${BASE_URL}/signup`, payload, {
    jar,
    redirects: 0,
  });
  const ok = check(res, {
    "k6 setup signup redirects to listings": (r) => r.status === 302,
  });
  if (!ok) {
    throw new Error(`Setup signup failed with status ${res.status}: ${res.body}`);
  }
  const sid = res.cookies["connect.sid"] && res.cookies["connect.sid"][0]?.value;
  if (!sid) {
    throw new Error("Missing connect.sid session cookie after signup");
  }
  return `connect.sid=${sid}`;
}

export function setup() {
  http.setResponseCallback(http.expectedStatuses(200, 302));
  let listingIds = (__ENV.LISTING_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  if (listingIds.length === 0) {
    const browseRes = http.get(`${BASE_URL}/listings`);
    listingIds = extractListingIdsFromHtml(browseRes.body);
  }
  if (listingIds.length === 0) {
    throw new Error("No listing IDs found; run load-tests/seed.js first or pass LISTING_IDS.");
  }

  const runSuffix = Date.now().toString(36);
  const totalGuestsNeeded = Math.max(CONTESTED_VUS, PARALLEL_VUS);
  const guestCookies = [];
  for (let i = 0; i < totalGuestsNeeded; i += 1) {
    guestCookies.push(signupGuest(i, runSuffix));
  }

  return {
    listingIds,
    guestCookies,
    contestedDate: futureDate(5),
  };
}

export function contestedBooking(data) {
  http.setResponseCallback(http.expectedStatuses(201, 409));
  const cookie = data.guestCookies[(exec.vu.idInTest - 1) % data.guestCookies.length];
  const listingId = data.listingIds[0];

  const res = http.post(
    `${BASE_URL}/bookings`,
    JSON.stringify({
      listingId,
      checkIn: data.contestedDate,
      checkOut: data.contestedDate,
      acceptTerms: true,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: cookie,
      },
      tags: { endpoint: "post_bookings_contested" },
    },
  );

  if (res.status === 201) {
    contestedCreated.add(1);
  } else if (res.status === 409) {
    contestedConflict.add(1);
  } else {
    contestedUnexpected.add(1);
    if (exec.vu.idInTest <= 2) {
      console.warn(`CONTESTED UNEXPECTED ${res.status}: ${res.body}`);
    }
  }
}

export function parallelBookings(data) {
  http.setResponseCallback(http.expectedStatuses(200, 201));
  const iter = exec.scenario.iterationInTest;
  const cookie = data.guestCookies[(exec.vu.idInTest - 1) % data.guestCookies.length];
  const listingId = data.listingIds[iter % data.listingIds.length];
  const dayOffset = 30 + iter;
  const stayDate = futureDate(dayOffset);

  const createRes = http.post(
    `${BASE_URL}/bookings`,
    JSON.stringify({
      listingId,
      checkIn: stayDate,
      checkOut: stayDate,
      acceptTerms: true,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: cookie,
        "Idempotency-Key": `k6_${iter}_${dayOffset}`,
      },
      tags: { endpoint: "post_bookings_disjoint" },
    },
  );
  bookingCreateDuration.add(createRes.timings.duration);

  const createdOk = check(createRes, {
    "disjoint booking created (201)": (r) => r.status === 201,
  });
  if (!createdOk) {
    if (iter < 5) {
      console.warn(`DISJOINT FAIL iter=${iter} status=${createRes.status} body=${createRes.body}`);
    }
    return;
  }

  const bookingId = createRes.json("booking._id");
  const payRes = http.post(
    `${BASE_URL}/bookings/${bookingId}/demo-pay`,
    JSON.stringify({ action: "success" }),
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Cookie: cookie,
      },
      tags: { endpoint: "post_demo_pay" },
    },
  );
  bookingConfirmDuration.add(payRes.timings.duration);

  check(payRes, {
    "demo payment verified (200 CONFIRMED)": (r) =>
      r.status === 200 && r.json("booking.status") === "CONFIRMED",
  });

  sleep(0.1);
}

export function browseListings(data) {
  http.setResponseCallback(http.expectedStatuses(200));
  const listingId = data.listingIds[exec.scenario.iterationInTest % data.listingIds.length];
  const listRes = http.get(`${BASE_URL}/listings`);
  check(listRes, { "GET /listings returns 200": (r) => r.status === 200 });

  const detailRes = http.get(`${BASE_URL}/listings/${listingId}`);
  check(detailRes, { "GET /listings/:id returns 200": (r) => r.status === 200 });

  sleep(0.1);
}
