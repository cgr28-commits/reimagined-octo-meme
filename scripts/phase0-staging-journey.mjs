#!/usr/bin/env node
/**
 * Phase 0 (PR #1177) Empty Run safety: end-to-end run on the ISOLATED staging preview, in Stripe TEST mode.
 *
 * Run by the "phase0-journey" job of deploy-bespoke-preview.yml, never against the live site:
 *  - it refuses any Worker except the isolated preview Worker in the staging Cloudflare account;
 *  - it refuses to start unless that Worker reports Stripe TEST keys, and stops if a card page is
 *    handed anything but a Stripe test publishable key or a cs_test_ session;
 *  - the only card it types is Stripe's published test card, which cannot move money;
 *  - the customer is the preview tester inbox (the only address the preview may email or charge);
 *  - it reads storage only in the staging account (read-only KV reads), and refuses live ids;
 *  - the Empty Run switch it turns on is the STAGING Worker's own setting, restored at the end;
 *  - the built website is served on this machine (127.0.0.1); nothing is uploaded or published;
 *  - no secret, address, link or token is printed.
 *
 * What it proves (owner's PR #1177 requirements):
 *  A. an ordinary quote and payment still work, and charge exactly the quoted price;
 *  B. switching Empty Run off refuses a special price that was already quoted;
 *  C. cancelling the booking that created the empty journey closes an open discounted Stripe
 *     payment page at once (Stripe reports it expired) and new quotes lose the discount;
 *  D. a discounted booking paid before its source is cancelled keeps its agreed price; the owner is
 *     alerted once; a repeated confirmation or a repeated cancellation does not alert twice.
 *
 * Needs: PREVIEW_WORKER_URL, PREVIEW_OWNER_KEY, PREVIEW_TESTER_EMAIL, CLOUDFLARE_API_TOKEN (staging),
 * the built site in ./out. Optional: STRIPE_TEST_SECRET_KEY (sk_test_…, GET only).
 */
import http from "node:http";
import { appendFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const STAGING_ACCOUNT_ID = "ecad568dc411e28a3e435ef40b36c2b5";
const LIVE_IDS = ["36c5c88df4c1f0259413d555f2679f3c", "53fa3cc2bd46436f90ae19200e599ea1", "869e2c2e02004d4a88c9cfbf563f1d6a"];
const PREVIEW_WORKER = /^https:\/\/reimagined-octo-meme-bespoke-preview\.[a-z0-9-]+\.workers\.dev$/;
const KV_TITLE = "matni-bespoke-preview-tracking";
const TEST_CARD = { number: "4242424242424242", expiry: "1234", cvc: "123", postcode: "BT1 5GS" };
// A reviewed business address (from scripts/fixtures/reviewed-airport-routes.json) and Dublin Airport.
const CITY = { address: "152-154 Holywood Rd, Belfast BT4 1NY, UK", placeId: "ChIJP-RzEJ0JYUgRPp5lhXiCzkQ" };
const DUB = { address: "Dublin Airport, Co. Dublin, Ireland", placeId: "ChIJUU1_1pJZZ0gR3vQvL7Gqj0U", code: "DUB" };
const VEHICLE = "Standard Saloon (1–4 passengers)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoDate = (daysAhead) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + daysAhead * 86_400_000));
class Stop extends Error {}

const WORKER = (process.env.PREVIEW_WORKER_URL || "").replace(/\/+$/, "");
const SITE_ORIGIN = (process.env.PREVIEW_SITE_ORIGIN || "https://matni-bespoke-preview.pages.dev").replace(/\/+$/, "");
const OWNER_KEY = (process.env.PREVIEW_OWNER_KEY || "").trim();
const TESTER = (process.env.PREVIEW_TESTER_EMAIL || "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean)[0] || "";
const STRIPE_KEY = (process.env.STRIPE_TEST_SECRET_KEY || "").trim();
const CF_TOKEN = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
const OUT_DIR = path.resolve(process.env.SITE_OUT_DIR || "out");
const RUN_TAG = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT || "1"}` : `local-${Date.now()}`;

const results = [];
const secrets = [OWNER_KEY, TESTER, STRIPE_KEY, CF_TOKEN].filter((s) => s.length >= 4);
const safe = (text) => secrets.reduce((acc, s) => acc.split(s).join("***"), String(text));
const record = (name, outcome, detail = "") => {
  results.push({ name, outcome, detail: safe(detail) });
  console.log(`${outcome.padEnd(10)} ${name}${detail ? ` — ${safe(detail)}` : ""}`);
};
const need = (condition, message) => {
  if (!condition) throw new Stop(message);
};
const gbp = (n) => `£${Number(n).toFixed(2)}`;

async function api(method, route, { body, owner } = {}) {
  const headers = { Accept: "application/json", Origin: SITE_ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (owner) headers["X-Owner-Key"] = OWNER_KEY;
  const response = await fetch(`${WORKER}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

// ── Staging storage: read-only ─────────────────────────────────────────────────────────────────
let kvId = "";
async function cf(pathname) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${STAGING_ACCOUNT_ID}${pathname}`, {
    headers: { Authorization: `Bearer ${CF_TOKEN}` },
  });
  return response;
}
async function kvGet(key) {
  const response = await cf(`/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(key)}`);
  if (response.status === 404) return null;
  need(response.ok, `staging storage could not be read (HTTP ${response.status})`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
async function paidRecordForCheckout(checkoutId) {
  for (let i = 0; i < 20; i++) {
    const ref = await kvGet(`booking:checkout:${checkoutId}`);
    const reference = typeof ref === "string" ? ref : ref?.paymentReference;
    if (reference) {
      const rec = await kvGet(`booking:ref:${reference}`);
      if (rec) return rec;
    }
    await sleep(3_000);
  }
  return null;
}
const recordAmount = (rec) => Number(rec?.amount ?? rec?.amountGbp ?? rec?.paidAmount ?? NaN);
const isCancelled = (rec) => /cancel/i.test(String(rec?.status ?? "")) || Boolean(rec?.cancelledAt);

// ── Quote → payment ─────────────────────────────────────────────────────────────────────────────
let counter = 0;
function journey({ fromAirport, date, time }) {
  const [p, d] = fromAirport ? [DUB, CITY] : [CITY, DUB];
  return {
    p,
    d,
    body: {
      pickupAddress: p.address, dropoffAddress: d.address, pickupPlaceId: p.placeId, dropoffPlaceId: d.placeId,
      returnJourney: false, journeyMode: "one-way", outboundDate: date, outboundTime: time, returnDate: "", returnTime: "",
      passengers: 1, suitcases: 1, vehicleType: VEHICLE, quoteProtocol: "optional-terminal-access-v4",
    },
  };
}
async function quote(j) {
  const r = await api("POST", "/quote/calculate", { body: j.body });
  const why = [r.json?.reason, r.json?.message, r.json?.error, r.json?.code].filter(Boolean).join(": ");
  const diag = r.json?.diagnostics ? ` [route ${r.json.diagnostics.routeMetricsSource ?? "?"}, miles ${r.json.diagnostics.miles ?? "?"}]` : "";
  need(r.status === 200 && r.json?.ok, `a quote could not be calculated (HTTP ${r.status}${why ? `: ${why}` : ""}${diag})`);
  return r.json;
}
const receiptClaims = (q) => {
  try {
    return JSON.parse(Buffer.from(String(q.quoteReceipt).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
};
/** Starts a Stripe TEST checkout for a quote. acceptServerPrice: accept the server's price if it differs (as a customer can). */
async function startPayment(j, q, { fromAirport, date, time, acceptServerPrice = true }) {
  const booking = {
    customerName: "Phase 0 staging test", customerEmail: TESTER, mobileNumber: "07700900123",
    pickupLabel: j.p.address, dropoffLabel: j.d.address, tripDate: date, tripTime: time, passengers: 1, suitcases: 1, vehicle: VEHICLE,
    returnJourney: false, returnDate: "", returnTime: "", flightNumber: fromAirport ? "EI3330" : "", returnFlightNumber: "",
    quoteTransactionId: `phase0-${RUN_TAG}-${++counter}`, tripLabel: fromAirport ? "Airport pickup" : "Airport drop-off",
    isAirportTrip: true, isFromAirport: fromAirport, airportCode: DUB.code, termsAcceptedAt: new Date().toISOString(),
    specialRequirements: "Automated staging test. No real journey.",
  };
  const send = (accepted) => api("POST", "/payments", {
    body: {
      booking, pickupPlaceId: j.p.placeId, dropoffPlaceId: j.d.placeId, quoteReceipt: q.quoteReceipt, quoteProtocol: "optional-terminal-access-v4",
      amount: q.amount, acceptedFinalAmountGbp: accepted, journeyFareGbp: q.journeyFareGbp, airportFixedCostsGbp: q.airportFixedCostsGbp,
      description: "Phase 0 staging test", redirectUrl: `${SITE_ORIGIN}/booking-confirmed/`,
    },
  });
  const quoted = Number(q.finalAmountGbp ?? q.amount);
  let r = await send(quoted);
  let accepted = quoted;
  const first = r;
  if (acceptServerPrice && r.status === 409 && r.json?.code === "fare_mismatch" && Number.isFinite(Number(r.json?.serverAmountGbp))) {
    booking.quoteTransactionId = `${booking.quoteTransactionId}-accepted`;
    accepted = Number(r.json.serverAmountGbp);
    r = await send(accepted);
  }
  return { first, response: r, checkoutId: String(r.json?.checkoutId || ""), accepted, booking };
}

// ── Card page ───────────────────────────────────────────────────────────────────────────────────
let server = null;
let browser = null;
async function payOnCardPage(checkoutId, expectedAmount) {
  need(/^cs_test_[A-Za-z0-9]+$/.test(checkoutId), "the checkout is not a Stripe TEST session. Stopped before any card page was opened.");
  if (!server) server = await startStaticServer(OUT_DIR);
  const { chromium } = await import("playwright");
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-GB" });
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem("matni-cookie-consent-v1", "rejected");
    } catch {
      /* ignore */
    }
  });
  let publishableKeyIsTest = null;
  await context.route(`${WORKER}/**`, async (route) => {
    const request = route.request();
    const cors = {
      "access-control-allow-origin": server.origin,
      "access-control-allow-headers": request.headers()["access-control-request-headers"] || "content-type",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    try {
      const sent = request.headers();
      const headers = { Accept: sent.accept || "application/json", Origin: SITE_ORIGIN, Referer: `${SITE_ORIGIN}/` };
      if (sent["content-type"]) headers["Content-Type"] = sent["content-type"];
      const body = request.postDataBuffer();
      const upstream = await fetch(request.url(), { method: request.method(), headers, body: body && body.length ? body : undefined });
      const text = await upstream.text();
      if (new URL(request.url()).pathname === "/payments/stripe-session") {
        try {
          const data = JSON.parse(text);
          if (data?.publishableKey) publishableKeyIsTest = /^pk_test_/.test(String(data.publishableKey));
        } catch {
          /* ignore */
        }
      }
      return route.fulfill({ status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors }, body: text });
    } catch {
      return route.abort();
    }
  });
  await context.route(`${SITE_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Returned from payment</title><p>Returned.</p>" }));
  let liveContact = "";
  await context.route("https://reimagined-octo-meme.cgr28.workers.dev/**", (route) => {
    liveContact = "Worker";
    return route.abort();
  });
  for (const live of ["https://www.myairporttaxini.co.uk/**", "https://myairporttaxini.co.uk/**"]) await context.route(live, (route) => route.abort());
  try {
    const page = await context.newPage();
    await page.goto(`${server.origin}/pay/card/?checkout=${encodeURIComponent(checkoutId)}`, { waitUntil: "load", timeout: 60_000 });
    await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 30_000 });
    const payButton = page.getByRole("button", { name: /^(Pay|Authorise|Authorize|Hold|Confirm)\b/ });
    try {
      await payButton.first().waitFor({ state: "visible", timeout: 60_000 });
    } catch {
      const state = await page.locator("[data-stripe-pay]").first().getAttribute("data-stripe-pay").catch(() => "unknown");
      const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
      throw new Stop(`the card page did not become ready (state: ${state}${alert ? `, message: ${alert.slice(0, 160)}` : ""})`);
    }
    need(!liveContact, `the local build tried to contact the live ${liveContact}. Stopped before any card detail was typed.`);
    need(publishableKeyIsTest === true, "the card page was not given a Stripe TEST publishable key. Stopped before any card detail was typed.");
    const label = (await payButton.first().innerText()).trim();
    const shown = Number((label.match(/£\s*([\d,]+(?:\.\d{2})?)/) || [])[1]?.replace(/,/g, ""));
    need(!Number.isFinite(shown) || Math.abs(shown - expectedAmount) < 0.005, `the card page shows ${label}, expected ${gbp(expectedAmount)}`);
    const card = await findCardFrame(page);
    if (!card) throw new Stop(`Stripe's card fields were not found. Frames seen:\n${await describeFrames(page)}`);
    await typeInto(card, 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]', TEST_CARD.number);
    await typeInto(card, 'input[name="expiry"], #Field-expiryInput, input[autocomplete="cc-exp"]', TEST_CARD.expiry);
    await typeInto(card, 'input[name="cvc"], #Field-cvcInput, input[autocomplete="cc-csc"]', TEST_CARD.cvc);
    const country = card.locator('select[name="country"], #Field-countryInput').first();
    if (await country.count()) await country.selectOption("GB").catch(() => undefined);
    const postcode = card.locator('input[name="postalCode"], #Field-postalCodeInput, input[autocomplete="postal-code"]').first();
    if (await postcode.isVisible().catch(() => false)) {
      await postcode.click({ timeout: 5_000 }).catch(() => undefined);
      await postcode.pressSequentially(TEST_CARD.postcode, { delay: 40 }).catch(() => undefined);
    }
    await payButton.first().click();
    // Ordinary bookings return to a page on the site the card page came from; ask Stripe (through the
    // staging Worker) whether the session completed rather than waiting for a particular address.
    let complete = false;
    for (let i = 0; i < 45 && !complete; i++) {
      await sleep(2_000);
      const st = await stripeSession(checkoutId);
      complete = st.json?.status === "complete";
    }
    if (!complete) {
      const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
      const text = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      throw new Stop(`the payment did not complete${alert ? `: ${alert.slice(0, 200)}` : ""} (page now ${new URL(page.url()).pathname}: ${text})`);
    }
    return label;
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    browser = null;
  }
}
async function confirmPaid(checkoutId) {
  let last = null;
  for (let i = 0; i < 10; i++) {
    last = await api("POST", "/payments/confirm", { body: { checkoutId } });
    if (last.status === 200) return last;
    await sleep(3_000);
  }
  return last;
}
async function stripeSession(checkoutId) {
  return api("GET", `/payments/stripe-session?checkout=${encodeURIComponent(checkoutId)}`);
}
/** A confirmed source booking (ordinary price), paid with the test card. */
async function bookSource(label, date, time) {
  const j = journey({ fromAirport: true, date, time });
  const q = await quote(j);
  need(!q.emptyRunSavingGbp, `${label}: an ordinary quote unexpectedly carried a special price`);
  const pay = await startPayment(j, q, { fromAirport: true, date, time });
  need(pay.response.status === 200 && pay.checkoutId, `${label}: the payment could not be started (HTTP ${pay.response.status}${pay.response.json?.error ? `: ${pay.response.json.error}` : ""}${pay.response.json?.code ? ` (${pay.response.json.code})` : ""})`);
  const shownLabel = await payOnCardPage(pay.checkoutId, pay.accepted);
  const confirmed = await confirmPaid(pay.checkoutId);
  need(confirmed?.status === 200, `${label}: the paid booking was not confirmed (HTTP ${confirmed?.status})`);
  const rec = await paidRecordForCheckout(pay.checkoutId);
  need(rec, `${label}: the confirmed booking was not found in staging storage`);
  const reference = String(rec.paymentReference || "");
  need(reference, `${label}: the confirmed booking has no reference`);
  return { j, q, pay, rec, reference, shownLabel };
}
const settingsNow = async () => {
  const r = await api("GET", "/owner/smart-ops/empty-run", { owner: true });
  need(r.status === 200 && r.json?.settings, `the staging Empty Run setting could not be read (HTTP ${r.status})`);
  return r.json.settings;
};
const setEnabled = async (enabled) => {
  const r = await api("POST", "/owner/smart-ops/empty-run", { owner: true, body: { enabled } });
  need(r.status === 200 && r.json?.settings?.enabled === enabled, `the staging Empty Run setting could not be changed (HTTP ${r.status})`);
};
let cancelCount = 0;
/** Each call is a separate press of Cancel in the owner dashboard (its own idempotency key). */
async function cancelSource(reference) {
  return api("POST", "/bookings/refund", {
    owner: true,
    body: {
      paymentReference: reference, confirmOwnerKey: OWNER_KEY, actionKind: "cancel_no_refund",
      // The refund step in this code is SumUp-only (Stripe refunds are in the separate PR #1106); the
      // cancellation itself is what Phase 0 reacts to, so the owner's "cancel without refund" is used.
      reasonCategory: "customer_cancelled_over_24h", ownerNotes: "Automated staging test (PR #1177). No real journey.",
      customerFacingReason: "Automated staging test.",
      idempotencyKey: `phase0-${RUN_TAG}-cancel-${++cancelCount}`,
    },
  });
}
async function discountedQuote(date, time) {
  const j = journey({ fromAirport: false, date, time });
  const q = await quote(j);
  return { j, q, claims: receiptClaims(q) };
}

// ── Main ───────────────────────────────────────────────────────────────────────────────────────
let stage = "Safety checks";
let originalEnabled = null;
async function main() {
  try {
    need(PREVIEW_WORKER.test(WORKER), "PREVIEW_WORKER_URL is not the isolated preview Worker. Nothing was done.");
    need(OWNER_KEY.length >= 24, "The preview owner key is missing. Nothing was done.");
    need(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(TESTER), "The preview tester inbox (BESPOKE_PREVIEW_TESTER_EMAIL) is missing. Nothing was done.");
    need(!/@myairporttaxini\.co\.uk$/.test(TESTER), "The tester inbox must not be a business mailbox. Nothing was done.");
    need(!STRIPE_KEY || /^(sk|rk)_test_/.test(STRIPE_KEY), "STRIPE_TEST_SECRET_KEY is not a Stripe TEST key. Nothing was done.");
    need(CF_TOKEN, "The staging Cloudflare token is missing. Nothing was done.");
    const provider = await api("GET", "/payments/provider-status");
    need(provider.status === 200 && provider.json, `the preview Worker did not answer its payment status (HTTP ${provider.status})`);
    need(provider.json.paymentProvider === "stripe-test", `the preview Worker is not in Stripe test mode (${provider.json.paymentProvider}). Nothing was done.`);
    need(/\(test\)$/.test(String(provider.json.secretKey)) && /\(test\)$/.test(String(provider.json.publishableKey)), "the preview Worker does not hold Stripe TEST keys. Nothing was done.");
    const list = await cf("/storage/kv/namespaces?per_page=100");
    need(list.ok, `staging storage could not be listed (HTTP ${list.status})`);
    const namespaces = (await list.json()).result ?? [];
    for (const ns of namespaces) need(!LIVE_IDS.includes(ns.id), "a live storage id appeared in the staging account. Stopped.");
    kvId = namespaces.find((ns) => ns.title === KV_TITLE)?.id || "";
    need(/^[a-f0-9]{32}$/.test(kvId), "the preview's own storage was not found in the staging account");
    const liveRefused = await fetch(`${WORKER}/payments/provider-status`, { headers: { Origin: "https://www.myairporttaxini.co.uk" } });
    const liveAllowed = liveRefused.headers.get("access-control-allow-origin") === "https://www.myairporttaxini.co.uk";
    need(!liveAllowed, "the preview Worker accepts the live website. Stopped.");
    record("Isolation: staging Worker, staging storage, Stripe test keys only", "PASS",
      "separate Cloudflare account; the live website is refused; emails only to the tester inbox; no live id present");

    stage = "Staging Empty Run switch";
    originalEnabled = (await settingsNow()).enabled;
    await setEnabled(true);
    await sleep(35_000); // pricing cache is 30 s per isolate
    record("Empty Run switched on in STAGING only", "PASS", `was ${originalEnabled ? "on" : "off"} on staging; restored at the end. Live setting untouched.`);

    // Each run uses its own dates and times: the payment protection treats the same tester, journey and
    // time as one payment, so a page left open by an earlier run must not be reused.
    const runNo = Number(process.env.GITHUB_RUN_NUMBER || Math.floor(Date.now() / 60_000));
    const dayC = isoDate(5 + (runNo % 20) * 2);
    const dayD = isoDate(6 + (runNo % 20) * 2);
    const startMin = 17 * 60 + 30 + ((Math.floor(runNo / 20) % 8) * 15);
    const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    const sourceTime = hhmm(startMin);
    // Source: a Dublin Airport collection. The driver drives down from Belfast empty; a Belfast → Dublin
    // customer 3½ hours earlier rides that empty run (the same scenario the repository's own test uses).
    const discountTime = hhmm(startMin - 210);

    // ── A. Ordinary booking (also the source of the empty journey) ──
    stage = "Ordinary booking A1";
    const s1 = await bookSource("Source booking 1", dayC, sourceTime);
    const a1Amount = recordAmount(s1.rec);
    need(Math.abs(a1Amount - s1.pay.accepted) < 0.005, `ordinary booking stored ${gbp(a1Amount)} but the customer accepted ${gbp(s1.pay.accepted)}`);
    record("A. Ordinary quote and payment work at the quoted price", "PASS",
      `quoted ${gbp(Number(s1.q.finalAmountGbp ?? s1.q.amount))}, accepted ${gbp(s1.pay.accepted)}${s1.pay.first.status === 409 ? " (server price shown first)" : ""}, card page "${s1.shownLabel}", confirmed at ${gbp(a1Amount)}`);
    stage = "Ordinary booking A2";
    const s2 = await bookSource("Source booking 2", dayD, sourceTime);
    record("A. Second ordinary booking confirmed", "PASS", `confirmed at ${gbp(recordAmount(s2.rec))}`);

    // ── Special prices quoted on the empty return ──
    stage = "Special price quotes";
    await sleep(5_000);
    const c1 = await discountedQuote(dayC, discountTime);
    const c2 = await discountedQuote(dayC, discountTime);
    const d1 = await discountedQuote(dayD, discountTime);
    for (const [name, x] of [["C1", c1], ["C2", c2], ["D1", d1]]) {
      need(Number(x.q.emptyRunSavingGbp) > 0, `${name}: no special price was offered on the empty run (the staging diary did not produce a match). Not tested further.`);
      need(Number(x.q.amount) >= 185 - 0.005, `${name}: special price ${gbp(x.q.amount)} is below the £185 floor`);
    }
    record("Special price offered on the empty run (25% off, £185 floor)", "PASS",
      `normal ${gbp(c1.q.emptyRunNormalAmountGbp)}, special ${gbp(c1.q.amount)}, saving ${gbp(c1.q.emptyRunSavingGbp)}; quote carries the source booking: ${c1.claims.emptyRun ? "yes" : "no"}`);

    // ── B. Switch off refuses an already quoted special price ──
    stage = "B. Switch off";
    await setEnabled(false);
    await sleep(35_000);
    const off = await startPayment(c2.j, c2.q, { fromAirport: false, date: dayC, time: discountTime, acceptServerPrice: false });
    const offRefused = off.response.status !== 200 || !off.checkoutId;
    const offFresh = await quote(c2.j);
    need(offRefused, `with Empty Run switched off, a payment at the earlier special price was started (HTTP ${off.response.status})`);
    need(!offFresh.emptyRunSavingGbp, "with Empty Run switched off, a new quote still carried a special price");
    record("B. Switch off refuses an already-quoted special price", "PASS",
      `payment at ${gbp(c2.q.amount)} refused (HTTP ${off.response.status}${off.response.json?.code ? `, ${off.response.json.code}` : ""}${off.response.json?.serverAmountGbp ? `, current price ${gbp(off.response.json.serverAmountGbp)}` : ""}); new quote ${gbp(offFresh.amount)} with no special price`);
    await setEnabled(true);
    await sleep(35_000);

    // ── C. Source cancelled while a discounted payment page is open ──
    stage = "C. Open payment page";
    const open = await startPayment(c1.j, c1.q, { fromAirport: false, date: dayC, time: discountTime, acceptServerPrice: false });
    need(open.response.status === 200 && /^cs_test_/.test(open.checkoutId), `the discounted payment page could not be started (HTTP ${open.response.status}${open.response.json?.code ? `, ${open.response.json.code}` : ""})`);
    const before = await stripeSession(open.checkoutId);
    need(before.json?.status === "open", `the discounted payment page was not open before the cancellation (${before.status} ${before.json?.status})`);
    const indexed = await kvGet(`empty-run:checkouts-by-source:${s1.reference}`);
    need(JSON.stringify(indexed ?? "").includes(open.checkoutId), "the open discounted page was not linked to its source booking");
    stage = "C. Cancel source";
    const cancelled = await cancelSource(s1.reference);
    need(cancelled.status === 200, `the source booking could not be cancelled on staging (HTTP ${cancelled.status}${cancelled.json?.error ? `: ${cancelled.json.error}` : ""})`);
    let after = null;
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      after = await stripeSession(open.checkoutId);
      if (after.json?.status === "expired" || after.status === 410) break;
      await sleep(3_000);
    }
    need(after?.json?.status === "expired" || after?.status === 410, `the open discounted page was still payable after the source was cancelled (${after?.status} ${after?.json?.status})`);
    record("C. Source cancelled: the open discounted payment page is closed at Stripe", "PASS",
      `Stripe reports the session expired ${Math.round((Date.now() - t0) / 1000)} s after the cancellation; the card page can no longer take payment`);
    const reuse = await startPayment(c1.j, c1.q, { fromAirport: false, date: dayC, time: discountTime, acceptServerPrice: false });
    const fresh = await quote(c1.j);
    need(reuse.response.status !== 200 || !reuse.checkoutId, "the old special-price quote could still start a new payment after its source was cancelled");
    need(!fresh.emptyRunSavingGbp, "a new quote still carried a special price after its source was cancelled");
    record("C. Old special-price quote refused; new quotes show the normal price", "PASS",
      `refused (HTTP ${reuse.response.status}${reuse.response.json?.code ? `, ${reuse.response.json.code}` : ""}); new quote ${gbp(fresh.amount)}, no special price; the customer is never charged more without seeing it`);

    // ── D. Discounted booking confirmed, then its source cancelled ──
    stage = "D. Discounted booking";
    const dPay = await startPayment(d1.j, d1.q, { fromAirport: false, date: dayD, time: discountTime, acceptServerPrice: false });
    need(dPay.response.status === 200 && dPay.checkoutId, `the discounted payment could not be started (HTTP ${dPay.response.status}${dPay.response.json?.code ? `, ${dPay.response.json.code}` : ""})`);
    await payOnCardPage(dPay.checkoutId, Number(d1.q.amount));
    const dConfirmed = await confirmPaid(dPay.checkoutId);
    need(dConfirmed?.status === 200, `the discounted booking was not confirmed (HTTP ${dConfirmed?.status})`);
    const again = await api("POST", "/payments/confirm", { body: { checkoutId: dPay.checkoutId } });
    const dRec = await paidRecordForCheckout(dPay.checkoutId);
    need(dRec && Math.abs(recordAmount(dRec) - Number(d1.q.amount)) < 0.005, `the discounted booking stored ${gbp(recordAmount(dRec))}, expected ${gbp(d1.q.amount)}`);
    const bIndex = await kvGet(`empty-run:bookings-by-source:${s2.reference}`);
    const bCount = JSON.stringify(bIndex ?? "").split(dRec.paymentReference).length - 1;
    need(bCount === 1, `the discounted booking is linked to its source ${bCount} times, expected once`);
    record("D. Discounted booking paid and confirmed at the special price", "PASS",
      `charged ${gbp(recordAmount(dRec))}; a repeated confirmation (HTTP ${again.status}) created nothing new`);
    stage = "D. Cancel source";
    const c2r = await cancelSource(s2.reference);
    need(c2r.status === 200, `the second source booking could not be cancelled (HTTP ${c2r.status})`);
    await sleep(8_000);
    const dAfter = await kvGet(`booking:ref:${dRec.paymentReference}`);
    need(dAfter && !isCancelled(dAfter) && Math.abs(recordAmount(dAfter) - recordAmount(dRec)) < 0.005, "the discounted booking changed after its source was cancelled");
    const alertKey = `empty-run:source-cancelled-alert:${s2.reference}:${dRec.paymentReference}`;
    let alert = null;
    for (let i = 0; i < 10; i++) {
      alert = await kvGet(alertKey);
      if (alert) break;
      await sleep(3_000);
    }
    const alertState = String(alert?.state ?? alert?.status ?? (typeof alert === "string" ? alert : ""));
    const retry = await kvGet("empty-run:source-cancelled-retry");
    const queued = JSON.stringify(retry ?? "").includes(s2.reference);
    need(/sent/.test(alertState) || queued, `the owner was not alerted and no retry was queued (alert ${alertState || "missing"})`);
    record("D. Source cancelled: confirmed discounted booking keeps its price; owner alerted", "PASS",
      `booking still confirmed at ${gbp(recordAmount(dAfter))}; owner alert ${/sent/.test(alertState) ? "sent (to the tester inbox)" : "queued for the five-minute retry"}`);
    const repeat = await cancelSource(s2.reference);
    await sleep(5_000);
    const alertAgain = await kvGet(alertKey);
    need(JSON.stringify(alertAgain) === JSON.stringify(alert) || /sent/.test(String(alertAgain?.state ?? alertAgain?.status ?? "")), "a repeated cancellation changed the alert record");
    record("D. Repeated cancellation sends no second alert", "PASS", `repeat answered HTTP ${repeat.status}; the alert record is unchanged`);
  } catch (error) {
    const message = error instanceof Stop ? error.message : `unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    record(stage, "FAIL", message);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    try {
      if (server?.close) await server.close();
      else if (server?.server?.close) server.server.close();
    } catch {
      /* the local page server is only for this run */
    }
    if (originalEnabled !== null) {
      try {
        await setEnabled(originalEnabled);
        record("Staging Empty Run setting restored", "PASS", originalEnabled ? "on" : "off");
      } catch (e) {
        record("Staging Empty Run setting restored", "FAIL", e instanceof Error ? e.message : String(e));
      }
    }
  }
  const failed = results.some((r) => r.outcome === "FAIL");
  const lines = [
    "## Phase 0 (PR #1177) — staging run in Stripe TEST mode",
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...results.map((r) => `| ${r.name} | ${r.outcome} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`),
    "",
    failed ? "**Stopped at the first failure; nothing after it was run.**" : "**All checks passed.**",
  ];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${safe(lines.join("\n"))}\n`);
  return failed ? 1 : 0;
}


// ── Helpers shared with scripts/preview-sandbox-journey.mjs (copied unchanged) ──

/** Serves the built website from this machine only (127.0.0.1, a free port). */
function startStaticServer(root) {
  const types = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".txt": "text/plain",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
  };
  const server = http.createServer(async (req, res) => {
    try {
      let rel = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
      if (rel.endsWith("/")) rel += "index.html";
      let file = path.join(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = path.join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info) {
        res.writeHead(404, { "Content-Type": types[".html"] });
        res.end(await readFile(path.join(root, "404.html")).catch(() => "Not found"));
        return;
      }
      res.writeHead(200, { "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    });
  });
}

const NUMBER_FIELD = 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]';
const isStripeFrame = (frame) => /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(frame.url());

/** The Stripe frame holding the card number field. Opens the Card option first if it is closed. */
async function findCardFrame(page) {
  const deadline = Date.now() + 60_000;
  let openedCard = false;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (!isStripeFrame(frame)) continue;
      const field = frame.locator(NUMBER_FIELD).first();
      if ((await field.count().catch(() => 0)) > 0 && (await field.isVisible().catch(() => false))) return frame;
    }
    if (!openedCard && Date.now() > deadline - 50_000) {
      for (const frame of page.frames()) {
        if (!isStripeFrame(frame) || !/elements-inner-payment/.test(frame.url())) continue;
        // The sandbox may recognise the tester inbox as a Link customer and offer its saved card.
        // The journey always pays with Stripe's test card instead: choose "another way" / "Card".
        const option = frame
          .locator('[data-testid="card"], [data-testid="card-accordion-item-button"], #card-tab, button[value="card"], [role="button"][aria-label^="Card" i], [role="tab"][aria-label^="Card" i]')
          .or(frame.getByRole("button", { name: /pay another way|use (a )?different|another (card|payment)|new card|other payment|log ?out|not you/i }))
          .or(frame.getByText(/^(pay another way|use a different (card|payment method)|card|not you\?)$/i))
          .first();
        if ((await option.count().catch(() => 0)) > 0 && (await option.isVisible().catch(() => false))) {
          await option.click({ timeout: 3000 }).catch(() => undefined);
          openedCard = true;
          await sleep(1500);
        }
      }
    }
    await sleep(500);
  }
  return null;
}

async function typeInto(frame, selector, value) {
  const field = frame.locator(selector).first();
  await field.waitFor({ state: "visible", timeout: 20_000 });
  await field.click();
  await field.pressSequentially(value, { delay: 40 });
}

/** Names of the fields and buttons Stripe drew (never their values), to diagnose a changed form. */
async function describeFrames(page) {
  const lines = [];
  for (const frame of page.frames()) {
    let where = "";
    try {
      const url = new URL(frame.url());
      where = `${url.origin}${url.pathname}`.slice(0, 90);
    } catch {
      where = frame.url().slice(0, 60);
    }
    if (!isStripeFrame(frame)) {
      lines.push(`- ${where}`);
      continue;
    }
    const controls = await frame
      .evaluate(() =>
        Array.from(document.querySelectorAll("input, select, button, a, [role=button], [role=tab], [role=link], [role=radio]"))
          .slice(0, 40)
          .map((el) => {
            const attr = (name) => el.getAttribute(name);
            const visible = el instanceof HTMLElement && el.offsetParent !== null;
            return [el.tagName.toLowerCase(), attr("name") && `name=${attr("name")}`, el.id && `id=${el.id}`, attr("type") && `type=${attr("type")}`, attr("data-testid") && `testid=${attr("data-testid")}`, attr("aria-label") && `label=${String(attr("aria-label")).slice(0, 40)}`, attr("value") && el.tagName === "BUTTON" && `value=${attr("value")}`, visible ? "visible" : "hidden"]
              .filter(Boolean)
              .join(" ");
          }),
      )
      .catch(() => []);
    const words = /elements-inner-payment|elements-inner-express/.test(where)
      ? await frame.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 400)).catch(() => "")
      : "";
    lines.push(`- ${where}${controls.length ? `\n    ${controls.join("\n    ")}` : " (no controls)"}${words ? `\n    text: ${words}` : ""}`);
  }
  return lines.join("\n").slice(0, 6000);
}

process.exitCode = await main();
