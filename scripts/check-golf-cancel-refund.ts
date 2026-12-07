/**
 * Golf Transfers — central "Cancel / refund golf booking" + golf safeguards.
 * (Harness copied from check-golf-manual-payment.ts.)
 *
 * Run: npx tsx scripts/check-golf-cancel-refund.ts
 *
 * Original harness notes follow.
 * Golf Transfers — manual payments (bank transfer / cash) recorded by the owner.
 * Same harness as check-golf-booking.ts (real Durable Object classes on fake
 * storage, real Worker routes, mock Stripe and Google Calendar). No network.
 *
 * Proves: part payments never confirm; only the full agreed amount marks PAID;
 * then ONE master booking, one job + calendar entry per journey, revenue once,
 * one branded confirmation email; duplicate payments / requests / jobs / emails
 * are refused; Stripe can never be paid on top; no Google Ads conversion; full
 * audit trail; Event and Business Class untouched.
 *
 * Run: npx tsx scripts/check-golf-manual-payment.ts
 */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { handleBespokeQuoteRoute, runBespokeExpirySweep, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import {
  BACKSTOP_INITIAL_LOOKBACK_SECONDS,
  BACKSTOP_OVERLAP_SECONDS,
  finalizeBespokeCheckoutViaSharedPath,
  finalizeBespokeDirect,
  handleOrphanBespokePayment,
  runBespokeStripeBackstop,
} from "../workers/addresses/src/bespoke-payment";
import { paymentOperationHash } from "../workers/addresses/src/payment-operation";
import { bespokeCalendarEventId } from "../workers/addresses/src/bespoke-calendar";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { getPendingCheckout, savePendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { findTrackingJobsByPaymentReference } from "../workers/addresses/src/tracking-store";
import { processUnfinishedPayments } from "../workers/addresses/src/unfinished-payment";
import { configureStripe } from "../shared/stripe-payments";
import worker from "../workers/addresses/src/index";

const realNow = Date.now();
function isoDate(daysAhead: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));
}

// ---------------------------------------------------------------------------
// Fakes: KV, Durable Objects, clock
// ---------------------------------------------------------------------------

const kv = new Map<string, { value: string; metadata?: unknown }>();
let failNextPendingSave = false;
let failNextPaidSave = false;
/** Fail the next KV put whose key contains this text (simulated crash mid-booking). */
let failPutContaining = "";
const KV = {
  async get(key: string, type?: unknown) {
    const value = kv.get(key)?.value ?? null;
    const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
    return value !== null && json ? JSON.parse(value) : value;
  },
  async getWithMetadata(key: string, type?: unknown) {
    return { value: await KV.get(key, type), metadata: kv.get(key)?.metadata ?? null };
  },
  async put(key: string, value: string, opts?: { metadata?: unknown }) {
    if (failNextPendingSave && key.startsWith("pending-checkout:")) {
      failNextPendingSave = false;
      throw new Error("simulated crash while storing the checkout");
    }
    if (failPutContaining && key.includes(failPutContaining)) {
      failPutContaining = "";
      throw new Error("simulated storage failure while creating a golf journey");
    }
    if (failNextPaidSave && key.startsWith("booking:ref:")) {
      failNextPaidSave = false;
      throw new Error("simulated storage failure while creating the booking");
    }
    kv.set(key, { value, metadata: opts?.metadata });
  },
  async delete(key: string) {
    kv.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number } = {}) {
    const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort().slice(0, opts.limit ?? 1000);
    return { keys: keys.map((name) => ({ name, metadata: kv.get(name)?.metadata })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);

/**
 * Deterministic payment/refund dates: the London date BEFORE the test clock's "now", so the
 * fixed times used below (09:00–11:00) are always in the past and inside the allowed window,
 * whatever time of day the checks run. Production validation is unchanged.
 */
function testPaymentDate(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now().getTime() - 86_400_000));
}

function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    storage: {
      async get<T>(key: string) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        const v = data.get(key);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(key: string, value: unknown) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        data.set(key, structuredClone(value));
      },
      async delete(key: string) {
        return data.delete(key);
      },
      async deleteAll() {
        data.clear();
      },
      async setAlarm() {},
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  } as unknown as DurableObjectState;
}
class TestBespokeCoordinator extends BespokeQuoteCoordinator {
  protected override now(): Date {
    return now();
  }
}
function namespace<T extends { fetch(r: Request): Promise<Response> }>(make: () => T): DurableObjectNamespace {
  const instances = new Map<string, T>();
  return {
    idFromName: (name: string) => name,
    get: (id: string) => {
      if (!instances.has(id)) instances.set(id, make());
      const inst = instances.get(id)!;
      return { fetch: (url: string, init?: RequestInit) => inst.fetch(new Request(url, init)) };
    },
  } as unknown as DurableObjectNamespace;
}
const BESPOKE_NS_INNER = namespace(() => new TestBespokeCoordinator(fakeState()));
let failNextRecordPayment = false;
const BESPOKE_NS = {
  idFromName: (name: string) => BESPOKE_NS_INNER.idFromName(name),
  get: (id: DurableObjectId) => {
    const stub = BESPOKE_NS_INNER.get(id);
    return {
      fetch: async (url: string, init?: RequestInit) => {
        if (failNextRecordPayment && String(url).endsWith("/apply") && String(init?.body ?? "").includes("system_record_payment")) {
          failNextRecordPayment = false;
          throw new Error("simulated Durable Object outage while recording the payment");
        }
        return stub.fetch(url, init);
      },
    };
  },
} as unknown as DurableObjectNamespace;
const LEAD_NS = namespace(() => new QuoteLeadCoordinator(fakeState()));

// ---------------------------------------------------------------------------
// Mock Stripe API (honours Idempotency-Key exactly like Stripe)
// ---------------------------------------------------------------------------

type Session = {
  id: string;
  object: "checkout.session";
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
  amount_total: number;
  currency: string;
  client_reference_id: string;
  created: number;
  expires_at: number;
  client_secret: string;
  metadata: Record<string, string>;
  payment_intent: null | { id: string; status: string; created: number };
};
type Mail = { audience: string; to: string; subject: string; body: string };
const mails: Mail[] = [];
const sessions = new Map<string, Session>();
const listQueries: string[] = [];
const listFailures: number[] = [];
let calendarInsertMode: "ok" | "lost_after_create" = "ok";
let calendarInserts = 0;
const calendarEvents = new Map<string, unknown>();
const idempotency = new Map<string, string>();
const stripeCalls: string[] = [];
const nonStripeCalls: string[] = [];
let stripeCreateMode: "ok" | "fail_before" | "lost_response" = "ok";
let sessionCounter = 0;
/** "live" makes checkout ids look like live-mode sessions (cs_live_…), so conversions can be claimed. */
let sessionMode: "test" | "live" = "live";

function formValue(body: string, key: string): string | null {
  return new URLSearchParams(body).get(key);
}
function pay(id: string, amountPence?: number): Session {
  const s = sessions.get(id)!;
  s.status = "complete";
  s.payment_status = "paid";
  if (amountPence !== undefined) s.amount_total = amountPence;
  s.payment_intent = { id: `pi_${id.slice(3)}`, status: "succeeded", created: Math.floor(Date.now() / 1000) };
  return s;
}
function createSessionDirect(reference: string, amountPence: number): Session {
  sessionCounter += 1;
  const s: Session = {
    id: `cs_${sessionMode}_${sessionCounter}`,
    object: "checkout.session",
    status: "open",
    payment_status: "unpaid",
    amount_total: amountPence,
    currency: "gbp",
    client_reference_id: reference,
    created: Math.floor(Date.now() / 1000),
    expires_at: Math.floor(Date.now() / 1000) + 23 * 3600,
    client_secret: `secret_${sessionCounter}`,
    metadata: { checkout_reference: reference },
    payment_intent: null,
  };
  sessions.set(s.id, s);
  return s;
}

(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method ?? "GET").toUpperCase();
  if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test", expires_in: 3600 });
  const cal = /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/[^/]+\/events(?:\/([^/?]+))?/.exec(url);
  if (cal) {
    if (method === "GET" && cal[1]) {
      const ev = calendarEvents.get(decodeURIComponent(cal[1]));
      return ev ? Response.json(ev) : new Response("not found", { status: 404 });
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { id?: string };
    const id = String(body.id ?? `google_${calendarEvents.size + 1}`);
    calendarInserts += 1;
    if (calendarEvents.has(id)) return Response.json({ error: { code: 409 } }, { status: 409 });
    calendarEvents.set(id, body);
    if (calendarInsertMode === "lost_after_create") {
      calendarInsertMode = "ok";
      throw new TypeError("connection reset after Google created the event");
    }
    return Response.json({ ...body, id });
  }
  if (url === "https://api.resend.com/emails" && method === "POST") {
    // Real Worker email path (Resend), captured instead of sent.
    const payload = JSON.parse(String(init.body ?? "{}")) as { to?: string | string[]; subject?: string; text?: string };
    const to = Array.isArray(payload.to) ? payload.to[0] : String(payload.to ?? "");
    mails.push({ audience: "resend", to: to.replace(/^.*<|>$/g, ""), subject: payload.subject ?? "", body: payload.text ?? "" });
    return Response.json({ id: `re_real_${mails.length}` });
  }
  if (!url.startsWith("https://api.stripe.com/v1")) {
    nonStripeCalls.push(`${method} ${url}`);
    return new Response(JSON.stringify({ error: "blocked in test" }), { status: 599 });
  }
  const path = url.slice("https://api.stripe.com/v1".length).split("?")[0];
  stripeCalls.push(`${method} ${path}`);
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : "";
  if (method === "POST" && path === "/checkout/sessions") {
    if (stripeCreateMode === "fail_before") {
      stripeCreateMode = "ok";
      return new Response(JSON.stringify({ error: { message: "Stripe unavailable" } }), { status: 500 });
    }
    const key = headers.get("Idempotency-Key") ?? "";
    let session = key && idempotency.has(key) ? sessions.get(idempotency.get(key)!)! : undefined;
    if (!session) {
      session = createSessionDirect(formValue(body, "client_reference_id") ?? "", Number(formValue(body, "line_items[0][price_data][unit_amount]")));
      session.metadata = {
        checkout_reference: formValue(body, "metadata[checkout_reference]") ?? "",
        bespoke_reference: formValue(body, "metadata[bespoke_reference]") ?? "",
      };
      if (formValue(body, "payment_intent_data[capture_method]")) session.metadata.capture = "manual";
      if (key) idempotency.set(key, session.id);
    }
    if (stripeCreateMode === "lost_response") {
      stripeCreateMode = "ok";
      return new Response(JSON.stringify({ error: { message: "gateway timeout (session was created)" } }), { status: 504 });
    }
    return Response.json(session);
  }
  const expire = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
  if (method === "POST" && expire) {
    const s = sessions.get(expire[1]);
    if (!s) return Response.json({ error: { message: "No such session" } }, { status: 404 });
    if (s.status !== "open") return Response.json({ error: { message: "Only open sessions can be expired" } }, { status: 400 });
    s.status = "expired";
    return Response.json(s);
  }
  if (method === "GET" && path === "/checkout/sessions") {
    // Mirrors the documented contract: filters created / status only (NO
    // client_reference_id filter), newest first, limit 1–100, starting_after cursor.
    const q = new URL(url).searchParams;
    listQueries.push(q.toString());
    const failure = listFailures.shift();
    if (failure) return new Response(JSON.stringify({ error: { message: "simulated" } }), { status: failure, headers: failure === 429 ? { "Retry-After": "1" } : {} });
    for (const k of q.keys()) assert.ok(["status", "limit", "created[gte]", "starting_after"].includes(k), `unsupported list parameter ${k}`);
    const since = Number(q.get("created[gte]") ?? 0);
    const limit = Math.min(Math.max(Number(q.get("limit") ?? 10), 1), 100);
    const all = [...sessions.values()]
      .filter((x) => (!q.get("status") || x.status === q.get("status")) && x.created >= since)
      .sort((x, y) => y.created - x.created || (y.id < x.id ? -1 : 1));
    const after = q.get("starting_after");
    const startIdx = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    const data = all.slice(startIdx, startIdx + limit);
    return Response.json({ object: "list", data, has_more: startIdx + limit < all.length });
  }
  const get = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
  if (method === "GET" && get) {
    const s = sessions.get(get[1]);
    return s ? Response.json(s) : Response.json({ error: { message: "No such session" } }, { status: 404 });
  }
  return Response.json({ error: { message: `unmocked ${method} ${path}` } }, { status: 400 });
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Environment and helpers
// ---------------------------------------------------------------------------

const CUSTOMER = "pay.customer@example.com";
const WEBHOOK_SECRET = "whsec_bespoke_test";
const baseEnv = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: BESPOKE_NS,
  QUOTE_LEAD_COORDINATOR: LEAD_NS,
  BESPOKE_QUOTES_ENABLED: "1",
  GOLF_ENQUIRIES_ENABLED: "1",
  GOLF_PAYMENTS_ENABLED: "1",
  GOLF_TEST_EMAILS: "owner.test@example.com",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: "owner-key-123",
  DRIVER_ACCESS_KEY: "driver-key-456",
  // "stripe" = Stripe for everyone (needs a live-mode key; mocked here — no network).
  PAYMENT_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: "sk_live_mock_never_sent",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  GOOGLE_PLACES_API_KEY: "x",
  RESEND_API_KEY: "re_test_mock",
  GOOGLE_CALENDAR_ID: "owner-calendar@example.com",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: "calendar@test.iam.gserviceaccount.com",
    private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth2.googleapis.com/token",
  }),
};
let env: BespokeQuoteEnv & Record<string, unknown> = { ...baseEnv };
configureStripe({ STRIPE_SECRET_KEY: "sk_live_mock_never_sent" });

let calendarCalls = 0;
let calendarFailNext = false;
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: async (_e: unknown, p: { to: string; subject: string; body: string }) => {
    mails.push({ audience: "customer", to: p.to, subject: p.subject, body: p.body });
    return { sent: true, provider: "resend", resendId: `re_${mails.length}` };
  },
  sendOwnerEmail: async (_e: unknown, p: { to: string; subject: string; body: string }) => {
    mails.push({ audience: "owner", to: p.to, subject: p.subject, body: p.body });
    return { sent: true, provider: "resend", resendId: `re_${mails.length}` };
  },
  logPaidBookingCalendar: async () => {
    calendarCalls += 1;
    if (calendarFailNext) {
      calendarFailNext = false;
      throw new Error("calendar outage");
    }
    return { logged: true, eventIds: [`evt_${calendarCalls}`], calendarEventIdsByLeg: { outbound: `evt_${calendarCalls}` } } as never;
  },
  now,
  sleep: async () => undefined,
};

let ip = 0;
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.0.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = "owner-key-123";
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    env,
    "https://www.myairporttaxini.co.uk",
    deps as never,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
async function detail(ref: string) {
  return (await call(`/owner/bespoke-quotes/detail?reference=${ref}`, undefined, { owner: true, method: "GET" })).json;
}
let keyCounter = 0;
async function owner(ref: string, action: Record<string, unknown>) {
  const d = await detail(ref);
  return call("/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-owner-${++keyCounter}-xx`, action }, { owner: true });
}
let requestCounter = 0;
/** New request → owner quotes it → returns reference + customer token. */
async function quotedRequest(amountGbp = 150, validityHours = 48, extra: Record<string, unknown> = {}) {
  requestCounter += 1;
  const date = isoDate(20 + requestCounter);
  const res = await call("/bespoke-quotes/request", {
    category: "event",
    customerName: "Pat Customer",
    customerEmail: `pay${requestCounter}@example.com`,
    customerPhone: "07700 900123",
    pickupAddress: `${requestCounter} High Street, Lisburn BT27 4AA`,
    destinationAddress: "The O2 Belfast",
    date,
    time: "18:00",
    passengers: 4,
    eventTitle: "Example Concert",
    eventDate: date,
    eventVenue: "The O2 Belfast",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...extra,
  });
  assert.ok([200, 201].includes(res.status), res.text);
  const ref: string = res.json.reference;
  const q = await owner(ref, { type: "owner_issue_quote", amountGbp, validityHours });
  assert.equal(q.status, 200, q.text);
  return { ref, email: `pay${requestCounter}@example.com`, token: decodeURIComponent(q.json.customerLink.split("#t=")[1]) };
}
function signedStripeEvent(sessionId: string) {
  // The real route ignores events whose mode differs from the key's mode.
  const livemode = String(env.STRIPE_SECRET_KEY ?? "").startsWith("sk_live_");
  const payload = JSON.stringify({ id: `evt_${sessionId}_${Math.random()}`, type: "checkout.session.completed", livemode, data: { object: { id: sessionId, object: "checkout.session" } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${payload}`).digest("hex");
  return new Request("https://worker.example/payments/stripe-webhook", { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${sig}` }, body: payload });
}
async function webhook(sessionId: string) {
  return worker.fetch(signedStripeEvent(sessionId), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
}

import { completeBespokeBooking } from "../workers/addresses/src/bespoke-payment";
import { golfJourneyReference } from "../workers/addresses/src/golf-booking";
import { listBespokeIndex } from "../workers/addresses/src/bespoke-quote-store";

let golfCounter = 0;
function severalDays(extra: Record<string, unknown> = {}) {
  golfCounter += 1;
  return {
    category: "golf",
    golfRequestType: "several_days",
    arrivalDate: isoDate(40),
    departureDate: isoDate(43),
    arrivalAirport: "dub",
    arrivalFlightNumber: "EI 105",
    accommodations: [{ name: "Bushmills Inn", address: "9 Dunluce Road, Bushmills BT57 8QG" }],
    rounds: [
      { courseId: "royal-portrush", date: isoDate(41), teeOffTime: "09:10", returnCollectionTime: "14:30" },
      { courseId: "portstewart", date: isoDate(42), teeOffTime: "10:00" },
    ],
    itineraryNotes: "Four golfers, early flight home.",
    golfers: 4,
    otherPassengers: 0,
    golfBags: 4,
    suitcases: 4,
    vehiclePreference: "none",
    customerName: "Chris Golfer",
    customerEmail: `golfer${golfCounter}@example.com`,
    phoneRegion: "US",
    phoneNumber: "(212) 555-0147",
    referralSource: "hotel",
    referredBy: "Bushmills Inn concierge",
    partnerTag: "bushmills-inn",
    termsAccepted: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...extra,
  };
}

/** Owner sets every pickup time (journeys come from the enquiry with some times blank). */
async function setTimes(ref: string) {
  const d = await detail(ref);
  const journeys = d.request.golf.journeys.map((j: { time: string; kind: string }) => ({
    ...j,
    time: j.time || (j.kind === "airport_pickup" ? "08:40" : j.kind === "airport_dropoff" ? "06:00" : "08:15"),
  }));
  return owner(ref, { type: "owner_update_golf_journeys", journeys });
}

async function golfQuoted(amountGbp: number, extra: Record<string, unknown> = {}) {
  const res = await call("/bespoke-quotes/request", severalDays(extra));
  assert.equal(res.status, 201, res.text);
  const ref: string = res.json.reference;
  assert.equal((await setTimes(ref)).status, 200);
  const q = await owner(ref, { type: "owner_issue_quote", amountGbp, validityHours: 336 });
  assert.equal(q.status, 200, q.text);
  return { ref, token: decodeURIComponent(q.json.customerLink.split("#t=")[1]), submit: res.json };
}

async function payAndConfirm(token: string, ref: string) {
  const c = await call("/bespoke-quotes/checkout", { token });
  assert.equal(c.status, 200, c.text);
  pay(c.json.checkoutId);
  const st = await call("/bespoke-quotes/payment-status", { token, checkoutId: c.json.checkoutId });
  assert.equal(st.status, 200, st.text);
  let d = await detail(ref);
  for (let i = 0; i < 3 && d.request.status !== "CONFIRMED"; i++) {
    await call("/bespoke-quotes/payment-status", { token, checkoutId: c.json.checkoutId });
    d = await detail(ref);
  }
  return { checkoutId: c.json.checkoutId as string, firstStatus: st, d };
}

async function jobsFor(master: string, count: number) {
  const out = [];
  for (let n = 1; n <= count; n++) out.push(await findTrackingJobsByPaymentReference(KV, golfJourneyReference(master, n)));
  return out;
}


import { applyBespokeQuoteAction, manualPaymentReference, type BespokeQuoteRecord } from "../shared/bespoke-quote";
import { createTrackingJobFromBooking } from "../workers/addresses/src/tracking-store";
import { saveBookingJob } from "../workers/addresses/src/booking-job-store";

let formCounter = 0;
function manual(extra: Record<string, unknown>) {
  const london = testPaymentDate();
  return {
    type: "owner_record_manual_payment",
    requestId: `form-${++formCounter}-abcdef`,
    method: "bank_transfer",
    receivedDate: london,
    receivedTime: "09:30",
    confirmed: true,
    ...extra,
  };
}

let otherCustomer = 0;
/** A different customer (name, email and phone) so earlier test bookings are not flagged as duplicates. */
async function golfEnquiry() {
  otherCustomer += 1;
  const res = await call(
    "/bespoke-quotes/request",
    severalDays({ customerName: `Alex Other${"x".repeat(otherCustomer)}`, phoneNumber: `(212) 555-01${60 + otherCustomer}` }),
  );
  assert.equal(res.status, 201, res.text);
  const ref: string = res.json.reference;
  assert.equal((await setTimes(ref)).status, 200);
  return ref;
}

function paidRecordsFor(ref: string) {
  return [...kv.entries()]
    .filter(([k]) => k.startsWith("booking:ref:"))
    .map(([, v]) => JSON.parse(v.value) as { paymentReference: string; amount: number; bespokeQuoteReference?: string; amountPaidLabel: string; manualPayment?: unknown; calendarEventIds?: string[] })
    .filter((r) => r.bespokeQuoteReference === ref);
}


import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { refundAmountInPeriod, isGenuinePaidFinancialBooking } from "../shared/owner-financial-summary";

// Calendar cancel = GET then PATCH on the event. Count PATCHes (the shared mock only knows POST).
const calendarPatches: string[] = [];
const innerFetch = globalThis.fetch;
(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if ((init.method ?? "GET").toUpperCase() === "PATCH" && url.includes("/calendar/v3/calendars/")) {
    calendarPatches.push(url);
    return Response.json({ status: "cancelled" });
  }
  return innerFetch(input, init);
}) as typeof fetch;

let cancelForm = 0;
function cancel(extra: Record<string, unknown>) {
  const london = testPaymentDate();
  return {
    type: "owner_cancel_golf_booking",
    requestId: `cancel-${++cancelForm}-abcdef`,
    mode: "no_refund",
    note: "Customer changed plans",
    notifyCustomer: true,
    confirmed: true,
    moneyReturnedConfirmed: false,
    refundedDate: london,
    refundedTime: "09:00",
    ...extra,
  };
}
let who = 0;
async function paidGolf(amount: number, opts: { test?: boolean } = {}) {
  who += 1;
  const res = await call(
    "/bespoke-quotes/request",
    severalDays({
      customerName: opts.test ? "TEST Cancel" : `Sam Cancel${"x".repeat(who)}`,
      customerEmail: opts.test ? "owner.test@example.com" : `cancel${who}@example.com`,
      phoneNumber: `(212) 555-02${10 + who}`,
    }),
  );
  assert.equal(res.status, 201, res.text);
  const ref: string = res.json.reference;
  assert.equal((await setTimes(ref)).status, 200);
  const paid = await owner(ref, manual({ agreedAmountGbp: amount, amountGbp: amount }));
  assert.equal(paid.status, 200, paid.text);
  const r = (await detail(ref)).request;
  assert.equal(r.status, "CONFIRMED");
  return { ref, r, master: r.payments[0].paymentReference as string };
}

async function main() {
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now());

  console.log("=== C1. Safeguards before any money moves ===");
  const a = await paidGolf(450);
  const notReturned = await owner(a.ref, cancel({ mode: "external_refund", refundAmountGbp: 450, refundMethod: "bank_transfer" }));
  assert.equal(notReturned.json.code, "not_returned", "a refund is recorded only after the owner confirms the money was returned");
  const over = await owner(a.ref, cancel({ mode: "external_refund", refundAmountGbp: 451, refundMethod: "bank_transfer", moneyReturnedConfirmed: true }));
  assert.equal(over.json.code, "over_refund");
  const noReason = await owner(a.ref, cancel({ note: "" }));
  assert.equal(noReason.status, 400);
  const unconfirmed = await owner(a.ref, cancel({ confirmed: false }));
  assert.equal(unconfirmed.json.code, "not_confirmed");
  assert.equal((await detail(a.ref)).request.status, "CONFIRMED", "nothing changed");

  console.log("=== C2. The old Refunds tool refuses golf bookings (no card refund for bank/cash; no single journey) ===");
  for (const ref of [a.master, `${a.master}-J03`]) {
    const blocked = await processBookingRefundOrCancel(env as never, {
      paymentReference: ref,
      confirmOwnerKey: "owner-key-123",
      idempotencyKey: `try-${ref}`,
      actionKind: "cancel_full_refund",
      cancelBooking: true,
      refundFullRemaining: true,
    } as never);
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.error), /Golf enquiries/, blocked.error);
  }
  assert.equal(stripeCalls.filter((c) => c.includes("refund")).length, 0, "no card refund attempted");

  console.log("=== C3. Cancel + full external refund: master and every journey closed together, once ===");
  const calBefore = calendarPatches.length;
  const mailIdx = mails.length;
  const form = cancel({ mode: "external_refund", refundAmountGbp: 450, refundMethod: "bank_transfer", refundReference: "REFUND-1", moneyReturnedConfirmed: true });
  const done = await owner(a.ref, form);
  assert.equal(done.status, 200, done.text);
  let r = (await detail(a.ref)).request;
  assert.equal(r.status, "CANCELLED");
  assert.ok(r.golfCancellation.completedAt, "every journey closed");
  assert.equal(r.golfCancellation.journeysCancelled, 6);
  assert.equal(r.golfCancellation.calendarEventsCancelled, 6);
  assert.equal(calendarPatches.length - calBefore, 6, "one calendar cancel per journey");
  assert.ok(r.payments[0].refundedManuallyAt, "payment marked refunded in full");
  const recs = paidRecordsFor(a.ref);
  assert.equal(recs.length, 6);
  for (const rec of recs as Array<Record<string, unknown>>) {
    assert.equal(rec.operationalStatus, "cancelled", String(rec.paymentReference));
  }
  const masterRec = recs.find((x) => x.paymentReference === a.master) as unknown as Record<string, unknown>;
  assert.equal(masterRec.amountRefunded, 450);
  assert.equal(masterRec.status, "refunded");
  const refunds = recs.reduce((s, x) => s + refundAmountInPeriod(x as never, "2000-01-01", "2100-01-01").amount, 0);
  assert.equal(refunds, 450, "Money reports the refund once (on the master), dated when it was returned");
  // Refunds are dated testPaymentDate() (yesterday on the test clock): counted on that day only.
  assert.equal(refundAmountInPeriod(masterRec as never, testPaymentDate(), testPaymentDate()).amount, 450);
  assert.equal(refundAmountInPeriod(masterRec as never, today, today).amount, 0);
  const jobs = await jobsFor(a.master, 6);
  assert.ok(jobs.every((j) => j.length === 1 && j[0].refundedAt), "every journey job closed (off driver schedules and Jobs)");
  const emails = mails.slice(mailIdx).filter((m) => m.to.startsWith("cancel"));
  assert.equal(emails.length, 1, "one cancellation email");
  assert.match(emails[0].subject, /^Your golf transfers have been cancelled — MAT/);
  assert.match(emails[0].body, /We have returned £450\.00 to you by bank transfer/);
  assert.match(emails[0].body, /Journey 6:/);
  assert.doesNotMatch(emails[0].body, /Customer changed plans|028 9602|07549/, "private reason and phone numbers never in the email");

  console.log("=== C4. Repeats: same form, a new form, Finish again → nothing doubles ===");
  const again = await owner(a.ref, form);
  assert.equal(again.status, 200);
  assert.equal(again.json.changed, false);
  const second = await owner(a.ref, cancel({}));
  assert.equal(second.json.code, "already_cancelled");
  const finish = await owner(a.ref, { type: "retry_golf_cancellation" });
  assert.equal(finish.status, 200, finish.text);
  const recs2 = paidRecordsFor(a.ref) as Array<{ refundHistory?: unknown[] }>;
  assert.ok(recs2.every((x) => (x.refundHistory ?? []).length === 1), "one audit entry per journey");
  assert.equal(mails.slice(mailIdx).filter((m) => m.to.startsWith("cancel")).length, 1, "still one email");
  assert.equal(calendarPatches.length - calBefore, 6, "no second calendar cancel");
  const later = await owner(a.ref, manual({ agreedAmountGbp: 450, amountGbp: 450 }));
  assert.notEqual(later.status, 200, "no payment can be recorded on a cancelled booking");

  console.log("=== C5. Audit trail ===");
  r = (await detail(a.ref)).request;
  assert.equal(r.golfCancellation.note, "Customer changed plans");
  assert.equal(r.golfCancellation.refundReference, "REFUND-1");
  assert.equal(r.golfCancellation.moneyReturnedConfirmed, true);
  assert.ok(r.history.some((h: { note?: string }) => /£450\.00 returned by bank transfer/.test(h.note ?? "")));
  assert.ok(r.history.some((h: { note?: string }) => /6 journeys closed/.test(h.note ?? "")));
  assert.ok((recs2[0].refundHistory as Array<{ ownerNotes: string }>)[0].ownerNotes.includes("owner confirmed the money was returned"));

  console.log("=== C6. Cancel without refund (no email): money kept, journeys closed ===");
  const b = await paidGolf(300);
  const idx = mails.length;
  assert.equal((await owner(b.ref, cancel({ notifyCustomer: false }))).status, 200);
  const rb = (await detail(b.ref)).request;
  assert.equal(rb.status, "CANCELLED");
  assert.ok(rb.golfCancellation.completedAt);
  assert.equal(rb.payments[0].refundedManuallyAt, undefined);
  const mb = paidRecordsFor(b.ref).find((x) => x.paymentReference === b.master) as unknown as Record<string, unknown>;
  assert.equal(mb.operationalStatus, "cancelled");
  assert.equal(mb.paymentStatus, "paid", "kept money stays as revenue");
  assert.equal(isGenuinePaidFinancialBooking(mb as never), true);
  assert.equal(mails.slice(idx).filter((m) => m.to.startsWith("cancel")).length, 0, "no customer email when not asked");

  console.log("=== C7. Partial refund ===");
  const c = await paidGolf(400);
  assert.equal((await owner(c.ref, cancel({ mode: "external_refund", refundAmountGbp: 100, refundMethod: "cash", moneyReturnedConfirmed: true }))).status, 200);
  const mc = paidRecordsFor(c.ref).find((x) => x.paymentReference === c.master) as unknown as Record<string, unknown>;
  assert.equal(mc.amountRefunded, 100);
  assert.equal(mc.paymentStatus, "partially_refunded");
  assert.equal((await detail(c.ref)).request.payments[0].refundedManuallyAt, undefined, "not fully refunded");

  console.log("=== C8. TEST bookings: Retry calendar refused server-side; cancellation never touches the calendar ===");
  const t = await paidGolf(100, { test: true });
  const retry = await owner(t.ref, { type: "retry_calendar" });
  assert.equal(retry.status, 409);
  assert.equal(retry.json.code, "test_booking");
  const calT = calendarPatches.length;
  const insertsT = calendarInserts;
  assert.equal((await owner(t.ref, cancel({}))).status, 200);
  assert.equal(calendarPatches.length, calT);
  assert.equal(calendarInserts, insertsT);
  const panel = readFileSync("src/components/OwnerGolfEnquiriesPanel.tsx", "utf8");
  assert.match(panel, /g\.isTest && r\.status === "CONFIRMED"/, "Retry calendar hidden for tests in the dashboard");

  console.log("=== C9. Part-paid enquiries show as part paid and sit under Awaiting payment ===");
  const pRes = await call("/bespoke-quotes/request", severalDays({ customerName: "Pat Partpaid", customerEmail: "partpaid@example.com", phoneNumber: "(212) 555-0299" }));
  const pRef: string = pRes.json.reference;
  await setTimes(pRef);
  assert.equal((await owner(pRef, manual({ agreedAmountGbp: 200, amountGbp: 50 }))).status, 200);
  const list = await call("/owner/bespoke-quotes?category=golf", undefined, { owner: true, method: "GET" });
  const item = list.json.items.find((i: { reference: string }) => i.reference === pRef);
  assert.equal(item.status, "NEW", "status unchanged until paid in full");
  assert.equal(item.manualReceivedGbp, 50, "list knows it is part paid");
  assert.match(panel, /Part paid — awaiting balance/);
  assert.match(panel, /function groupOf[\s\S]*return "awaiting"/);
  const unpaidCancel = await owner(pRef, cancel({}));
  assert.equal(unpaidCancel.json.code, "invalid_status", "unpaid enquiries are not cancelled here");

  console.log("=== C10. Event and Business Class untouched; golf online payments still off ===");
  const ev = await quotedRequest(90);
  const evGolf = await owner(ev.ref, cancel({}));
  assert.equal(evGolf.json.code, "not_golf");
  assert.equal((await owner(ev.ref, { type: "owner_cancel" })).status, 200, "Event cancel unchanged");
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /GOLF_PAYMENTS_ENABLED\s*=\s*"0"/);
  assert.equal((await detail(a.ref)).request.golf.conversion?.bookingClaimedAt, undefined, "no conversion");

  console.log("\nAll golf cancel / refund checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
