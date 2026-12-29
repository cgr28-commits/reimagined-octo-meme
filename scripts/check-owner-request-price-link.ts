/**
 * Checks for: owner "Send a price" email link + Website requests grouping.
 *   npx tsx scripts/check-owner-request-price-link.ts
 */
import assert from "node:assert/strict";
import { groupOwnerRequests } from "../shared/owner-request-groups";
import type { BookingJobRecord } from "../shared/booking-job";
import {
  ownerRequestLinkExpiry,
  ownerRequestPriceUrl,
  verifyOwnerRequestToken,
} from "../workers/addresses/src/owner-request-link";
import { signOwnerApprovalToken } from "../workers/addresses/src/owner-approval-alert";
import { readFileSync } from "node:fs";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";
import { saveBookingJob, getBookingJob } from "../workers/addresses/src/booking-job-store";
import { getA2aQuoteByReference } from "../workers/addresses/src/a2a-quote-store";
import { normalizeA2aQuoteValidityMinutes } from "../shared/a2a-personalised-quote";
import { configureStripe, createStripeCheckoutSession } from "../workers/addresses/shared/stripe-payments";
import worker from "../workers/addresses/src/index";
import { buildHomeSummary } from "../src/components/owner-mobile/owner-mobile-data";

const base: BookingJobRecord = {
  id: "a",
  createdAt: "2026-11-15T09:59:00Z",
  status: "awaiting_payment",
  kind: "vehicle-enquiry",
  customerName: "Test Customer",
  customerEmail: "test@example.com",
  customerMobile: "",
  tripLabel: "Airport drop-off",
  pickupLabel: "Belfast",
  dropoffLabel: "Dublin Airport",
  returnJourney: true,
  tripDate: "2027-07-09",
  tripTime: "10:30",
  passengers: 7,
  suitcases: 4,
  vehicle: "Minibus (5–7 passengers)",
  isAirportTrip: true,
};
const job = (patch: Partial<BookingJobRecord>): BookingJobRecord => ({ ...base, ...patch });

async function checkThirtyMinuteCustomerQuote() {
  const price = readFileSync("src/app/owner/price/OwnerPriceClient.tsx", "utf8");
  const dashboard = readFileSync("src/components/OwnerBookingJobsPanel.tsx", "utf8");
  assert.match(price, /const HOLD_OPTIONS = \[\s*\{ minutes: 30, label: "30 minutes" \},\s*\{ minutes: 60,/);
  assert.match(price, /const \[hold, setHold\] = useState\(1440\)/);
  assert.match(dashboard, /QUOTE_VALIDITY_OPTIONS_MINUTES = \[30, 60, 120, 720, 1440\]/);
  assert.match(dashboard, /QUOTE_VALIDITY_DEFAULT_MINUTES = 1440/);
  assert.equal(normalizeA2aQuoteValidityMinutes(29), 29, "existing flexible A2A validation unchanged");

  const RealDate = Date, realFetch = globalThis.fetch;
  const start = RealDate.parse("2027-02-10T12:00:00Z");
  let now = start;
  class ClockDate extends RealDate {
    constructor(...args: unknown[]) { if (args.length === 0) super(now); else super(...(args as [string])); }
    static now() { return now; }
  }
  globalThis.Date = ClockDate as DateConstructor;
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      const raw = data.get(key) ?? null;
      return raw !== null && (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) { data.set(key, value); },
    async delete(key: string) { data.delete(key); },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { keys: [...data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  const customer = fictionalCustomer(2);
  const origin = "https://www.myairporttaxini.co.uk";
  const owner = "isolated-owner-key-1234567890abcdef";
  const env = {
    TRACKING_STORE: store, QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(),
    BOOKING_RESERVATIONS_MODE: "enforce",
    BOOKING_RESERVATIONS: { idFromName: () => { throw new Error("expired or not-yet-started quote must not claim time"); } },
    OWNER_ACCESS_KEY: owner, PUBLIC_SITE_ORIGIN: origin, RESEND_API_KEY: "mock", BOOKING_FROM_EMAIL: "bookings@example.com",
    BOOKING_TO_EMAIL: "owner@example.com", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    PAYMENT_PROVIDER: "stripe-test", STRIPE_SECRET_KEY: "sk_test_isolated_fixture_only", STRIPE_TEST_EMAILS: customer.email,
  };
  const emails: string[] = [];
  let providerPages = 0, unexpectedPayment = 0;
  let allowProviderFixture = false;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.hostname === "api.resend.com") {
      emails.push(await request.text()); return Response.json({ id: "fictional-email" });
    }
    if (allowProviderFixture && url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      providerPages++;
      const form = new URLSearchParams(await request.text());
      assert.equal(Number(form.get("expires_at")) - Math.floor(now / 1000), 31 * 60, "existing Stripe minimum plus one-minute margin, not the quote validity");
      return Response.json({ id: "cs_test_isolatedfixture", object: "checkout.session", status: "open",
        created: Math.floor(now / 1000), expires_at: Number(form.get("expires_at")), client_reference_id: "fictional-checkout" });
    }
    if (url.hostname === "api.stripe.com" || url.hostname === "api.sumup.com") unexpectedPayment++;
    throw new Error(`Unexpected isolated request: ${request.method} ${url.origin}${url.pathname}`);
  };
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as never;
  const call = async (path: string, body?: object, ownerKey = false) => {
    const res = await worker.fetch(new Request(`https://worker.example${path}`, {
      method: body ? "POST" : "GET", headers: { Origin: origin, "Content-Type": "application/json", ...(ownerKey ? { "X-Owner-Key": owner } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }), env as never, ctx);
    await Promise.all(waiting.splice(0));
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const issue = async (id: string, validityMinutes: number, signed: boolean) => {
    const requestJob: BookingJobRecord = {
      ...base, id, createdAt: new Date().toISOString(), customerName: customer.name, customerEmail: customer.email,
      customerMobile: customer.mobile, pickupLabel: customer.address, returnJourney: false, tripDate: "2027-02-11",
      tripTime: "13:00", passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)", isFromAirport: false,
    };
    await saveBookingJob(store, requestJob);
    const url = await ownerRequestPriceUrl(env, requestJob, new Date());
    assert.ok(url);
    const token = new URL(url).searchParams.get("t");
    const reply = signed
      ? await call("/owner/request-link/send-quote", { token, quotedPrice: 123, validityMinutes })
      : await call("/booking-jobs/send-quote", { id, quotedPrice: 123, validityMinutes }, true);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.paymentEmailSent, true);
    assert.match(reply.body.payUrl, /\/pay\/a2a-quote\/\?token=/);
    const savedJob = await getBookingJob(store, id); assert.ok(savedJob?.sentQuoteReference);
    const quote = await getA2aQuoteByReference(store, savedJob.sentQuoteReference); assert.ok(quote);
    assert.equal(quote.quoteValidityMinutes, validityMinutes);
    assert.equal(Date.parse(quote.quoteExpiresAt!), start + validityMinutes * 60_000);
    assert.equal(savedJob.sentQuoteExpiresAt, quote.quoteExpiresAt);
    assert.equal(quote.quotedPrice, 123);
    return quote;
  };
  const lookup = (token: string) => call(`/a2a-quotes/by-token?token=${encodeURIComponent(token)}`);
  const pay = (token: string) => call("/payments", { a2aQuoteToken: token, amount: 1, description: "Fictional quote", redirectUrl: `${origin}/booking-confirmed/` });
  try {
    const older = await issue("MAT-0102", 60, false);
    const signed = await issue("MAT-0103", 30, true);
    const dashboardQuote = await issue("MAT-0104", 30, false);
    assert.ok(emails.some((body) => body.includes("30 minutes")), "email states selected validity");
    assert.equal(providerPages, 0, "sending the quote does not open an enforced payment page");
    now = start + 29 * 60_000 + 59_000;
    for (const q of [signed, dashboardQuote, older]) assert.equal((await lookup(q.paymentToken)).body.quote.payable, true);
    assert.equal((await getA2aQuoteByReference(store, older.reference))?.quoteExpiresAt, older.quoteExpiresAt);
    now = start + 30 * 60_000;
    for (const q of [signed, dashboardQuote]) {
      assert.equal((await lookup(q.paymentToken)).body.quote.payable, false);
      assert.equal((await pay(q.paymentToken)).status, 410);
    }
    assert.equal((await lookup(older.paymentToken)).body.quote.payable, true);
    now = start + 60 * 60_000;
    assert.equal((await lookup(older.paymentToken)).body.quote.payable, false);
    assert.equal((await pay(older.paymentToken)).status, 410);
    assert.equal(providerPages, 0, "no expired quote creates a payment page");
    assert.equal(unexpectedPayment, 0);
    // A separate provider checkout is allowed to live at least Stripe's 30
    // minutes. This is deliberately NOT a forced cancellation of an already
    // opened payment page when the quote's admission deadline passes.
    allowProviderFixture = true; configureStripe(env);
    await createStripeCheckoutSession({ amount: 123, description: "Fictional checkout", checkoutReference: "fictional-checkout",
      returnUrl: `${origin}/booking-confirmed/`, siteOrigin: origin, expiresInSeconds: 30 * 60 });
    assert.equal(providerPages, 1);
    assert.equal(unexpectedPayment, 0, "no capture or charge");
    console.log("ok  actual signed/dashboard Send price, 29:59/30:00/60:00 quote deadlines, unchanged prior quote, no expired payment; Stripe's own separate 31-minute window");
  } finally { globalThis.Date = RealDate; globalThis.fetch = realFetch; }
}

async function main() {
  const today = "2026-11-15";
  const jobs = [
    job({ id: "old-new", createdAt: "2026-11-01T10:00:00Z", tripDate: "2026-12-11" }),
    job({ id: "newest", createdAt: "2026-11-15T09:59:00Z" }),
    job({ id: "past", tripDate: "2026-10-25", createdAt: "2026-10-20T10:00:00Z" }),
    job({ id: "past-sent", tripDate: "2026-11-04", sentQuoteAt: "2026-11-01T10:00:00Z" }),
    job({ id: "sent", tripDate: "2027-04-27", sentQuoteAt: "2026-11-10T10:00:00Z" }),
    job({ id: "paid", status: "paid", tripDate: "2026-11-20" }),
    job({ id: "cancelled", status: "cancelled" }),
    job({ id: "today", tripDate: today, createdAt: "2026-11-14T10:00:00Z" }),
  ];
  const g = groupOwnerRequests(jobs, today);
  assert.deepEqual(g.new.map((j) => j.id), ["newest", "today", "old-new"], "new: newest first, trip today counts");
  assert.deepEqual(g.priceSent.map((j) => j.id), ["sent"]);
  assert.deepEqual(g.booked.map((j) => j.id), ["paid"]);
  assert.deepEqual(g.past.map((j) => j.id).sort(), ["past", "past-sent"]);
  console.log("ok  grouping");

  const summary = buildHomeSummary({
    bookings: [],
    shortNotice: [],
    threads: [],
    chats: [],
    requests: jobs,
    now: new Date("2026-11-15T10:05:00Z"),
  });
  const reqItems = summary.urgent.filter((i) => i.kind === "request");
  assert.equal(reqItems.length, 3);
  assert.equal(reqItems[0].target.tab, "enquiries");
  assert.equal(reqItems[0].target.ref, "newest");
  assert.equal(reqItems[0].title, "Test Customer");
  assert.match(reqItems[0].detail, /^New request · 09\/07 10:30 · Minibus/);
  console.log("ok  Home 'Needs you now':", reqItems[0].title, "|", reqItems[0].detail);

  const env = { OWNER_ACCESS_KEY: "test-owner-key-1234567890abcdef" };
  const now = new Date("2026-11-15T10:00:00Z");
  const url = await ownerRequestPriceUrl(env, { id: "newest", tripDate: "2027-07-09" }, now);
  assert.ok(url && url.startsWith("https://www.myairporttaxini.co.uk/owner/price/?t="));
  assert.ok(!url.includes(env.OWNER_ACCESS_KEY), "owner key never in URL");
  const token = decodeURIComponent(url.split("t=")[1]);
  const ok = await verifyOwnerRequestToken(env, token, now);
  assert.deepEqual(ok, { ok: true, jobId: "newest" });
  console.log("ok  signed link verifies for its own job");

  const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  assert.equal((await verifyOwnerRequestToken(env, tampered, now)).ok, false);
  assert.equal((await verifyOwnerRequestToken({ OWNER_ACCESS_KEY: "another-key-xxxxxxxxxxxxxxxx" }, token, now)).ok, false);
  console.log("ok  tampered / wrong-key links rejected");

  // A short-notice approval token (reference MATNI-…) must not open the price page.
  const snToken = await signOwnerApprovalToken(env, "MATNI-1060", "2027-01-01T00:00:00Z");
  assert.equal((await verifyOwnerRequestToken(env, snToken!, now)).ok, false);
  console.log("ok  approval-link tokens can't be reused as price links");

  // Expiry: day after the trip; at least 2 days; expired link refused.
  assert.equal(ownerRequestLinkExpiry({ tripDate: "2027-07-09" }, now), "2027-07-10T23:59:59.000Z");
  assert.equal(ownerRequestLinkExpiry({ tripDate: "2026-11-15" }, now), "2026-11-17T10:00:00.000Z");
  const late = await verifyOwnerRequestToken(env, token, new Date("2027-07-11T00:00:00Z"));
  assert.equal(late.ok, false);
  assert.match((late as { error: string }).error, /expired/);
  console.log("ok  expiry");

  await checkThirtyMinuteCustomerQuote();
  console.log("\nAll checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
