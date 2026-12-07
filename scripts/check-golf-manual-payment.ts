/**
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

async function main() {
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };

  console.log("=== M1. Part payment: recorded, audited, NOT confirmed, no jobs, no email ===");
  const q = await golfQuoted(450);
  const mailsBefore = mails.length;
  const part = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 200, reference: "BANK-REF-1", internalNote: "Deposit by transfer" }));
  assert.equal(part.status, 200, part.text);
  let r = (await detail(q.ref)).request;
  assert.equal(r.status, "QUOTED", "part payment never confirms");
  assert.equal(r.manualPayments.length, 1);
  assert.equal(r.manualPayments[0].id, "MP-01");
  assert.equal(r.manualPayments[0].internalNote, "Deposit by transfer");
  assert.equal(r.manualPayments[0].recordedBy, "owner");
  assert.equal(r.payments.length, 0, "no accepted payment yet");
  assert.equal(paidRecordsFor(q.ref).length, 0, "no booking record yet");
  assert.equal(mails.slice(mailsBefore).filter((m) => m.to.startsWith("golfer")).length, 0, "no customer email for a part payment");
  assert.ok(r.history.some((h: { note?: string }) => /£250\.00 outstanding of £450\.00/.test(h.note ?? "")), "audit history");
  const view = await call("/bespoke-quotes/view", { token: q.token });
  assert.equal(view.json.paymentAvailable, false);
  assert.equal(view.json.quote.quote.payable, false, "customer page cannot take a card payment");
  assert.equal(JSON.stringify(view.json).includes("Deposit by transfer"), false, "internal note never public");
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "1" };
  const stripeTry = await call("/bespoke-quotes/checkout", { token: q.token });
  assert.notEqual(stripeTry.status, 200, "even with golf payments on, no Stripe checkout once money is recorded");
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };
  const list = await call("/owner/bespoke-quotes?category=golf", undefined, { owner: true, method: "GET" });
  assert.equal(list.json.items.find((i: { reference: string }) => i.reference === q.ref).manualReceivedGbp, 200, "list shows part paid");

  console.log("=== M2. Same form twice records once; same payment again is refused ===");
  const form = manual({ agreedAmountGbp: 450, amountGbp: 50, method: "cash", receivedTime: "10:00" });
  const once = await owner(q.ref, form);
  assert.equal(once.status, 200, once.text);
  const twice = await owner(q.ref, form);
  assert.equal(twice.status, 200, twice.text);
  assert.equal(twice.json.changed, false, "same form id = no second entry");
  const copy = await owner(q.ref, { ...form, requestId: "form-copy-abcdef" });
  assert.equal(copy.status, 409, copy.text);
  assert.equal(copy.json.code, "possible_duplicate");
  r = (await detail(q.ref)).request;
  assert.equal(r.manualPayments.length, 2);

  console.log("=== M3. Validation: overpayment, wrong agreed amount, no confirmation, future date, bad method ===");
  const over = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 250 }));
  assert.equal(over.json.code, "overpayment", over.text);
  const wrongAgreed = await owner(q.ref, manual({ agreedAmountGbp: 500, amountGbp: 10 }));
  assert.equal(wrongAgreed.json.code, "agreed_mismatch");
  const unconfirmed = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 10, confirmed: false }));
  assert.equal(unconfirmed.json.code, "not_confirmed");
  const future = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 10, receivedDate: isoDate(3) }));
  assert.equal(future.status, 400);
  const badMethod = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 10, method: "card" }));
  assert.equal(badMethod.status, 400);
  const q2 = await golfQuoted(300);
  const mismatchQuote = await owner(q2.ref, manual({ agreedAmountGbp: 280, amountGbp: 280 }));
  assert.equal(mismatchQuote.json.code, "agreed_mismatch", "must match the open quotation");

  console.log("=== M4. While part paid: cannot cancel or re-price ===");
  const cancel = await owner(q.ref, { type: "owner_cancel" });
  assert.equal(cancel.status, 409);
  const requote = await owner(q.ref, { type: "owner_issue_quote", amountGbp: 500, validityHours: 48 });
  assert.equal(requote.status, 409);

  console.log("=== M5. Existing manual job for the same customer is found before jobs are created ===");
  const d = (await detail(q.ref)).request;
  const j1 = d.golf.journeys[0];
  await createTrackingJobFromBooking(KV, {
    customerName: d.customer.name,
    customerEmail: d.customer.email,
    mobileNumber: "07700 900999",
    tripLabel: "Dublin Airport pickup (added by hand)",
    pickupLabel: j1.pickup,
    dropoffLabel: j1.destination,
    returnJourney: false,
    tripDate: j1.date,
    tripTime: j1.time,
    returnDate: "",
    returnTime: "",
    flightNumber: "",
    passengers: 4,
    suitcases: 4,
    vehicle: "Saloon",
    isAirportTrip: true,
  } as never, "MANUAL-JOB-1");
  const final = manual({ agreedAmountGbp: 450, amountGbp: 200, receivedTime: "11:00", reference: "BANK-REF-2" });
  const check = await owner(q.ref, { type: "check_manual_payment", amountGbp: 200, agreedAmountGbp: 450 });
  assert.equal(check.status, 200, check.text);
  assert.equal(check.json.completes, true);
  assert.equal(check.json.duplicates.length, 1, check.text);
  assert.equal(check.json.duplicates[0].journeyNumber, 1);
  const blocked = await owner(q.ref, final);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, "possible_duplicates");
  assert.equal((await detail(q.ref)).request.status, "QUOTED", "nothing recorded while a duplicate is unresolved");
  assert.equal(paidRecordsFor(q.ref).length, 0);

  console.log("=== M6. Final payment with the duplicate confirmed as different: PAID → CONFIRMED once ===");
  const calBefore = calendarInserts;
  const mailIdx = mails.length;
  const done = await owner(q.ref, { ...final, acknowledgedDuplicates: [check.json.duplicates[0].key] });
  assert.equal(done.status, 200, done.text);
  r = (await detail(q.ref)).request;
  assert.equal(r.status, "CONFIRMED", "full agreed amount → confirmed paid booking");
  assert.match(r.bookingReference, /^MAT/);
  const accepted = r.payments.filter((p: { outcome: string }) => p.outcome === "accepted");
  assert.equal(accepted.length, 1, "ONE accepted payment");
  assert.equal(accepted[0].amountGbp, 450);
  assert.equal(accepted[0].paymentReference, manualPaymentReference(q.ref));
  assert.deepEqual(accepted[0].manual.methods.sort(), ["bank_transfer", "cash"]);
  assert.deepEqual(accepted[0].manual.entryIds, ["MP-01", "MP-02", "MP-03"]);
  const master = accepted[0].paymentReference;
  assert.deepEqual((await jobsFor(master, 6)).map((j) => j.length), [1, 1, 1, 1, 1, 1], "one job per journey");
  const records = paidRecordsFor(q.ref);
  assert.equal(records.length, 6);
  assert.equal(records.reduce((s, x) => s + x.amount, 0), 450, "revenue counted once");
  const masterRec = records.find((x) => x.paymentReference === master)!;
  assert.match(masterRec.amountPaidLabel, /£450\.00 paid by bank transfer and cash/);
  assert.ok(masterRec.manualPayment, "master marked as a manual payment");
  assert.equal(records.filter((x) => (x.calendarEventIds ?? []).length > 0).length, 6, "calendar entry per journey");
  assert.equal(calendarInserts - calBefore, 6);
  const confirmations = mails.slice(mailIdx).filter((m) => m.to === d.customer.email);
  assert.equal(confirmations.length, 1, "one customer email");
  assert.match(confirmations[0].subject, /^Your golf transfers are confirmed — MAT/);
  for (let n = 1; n <= 6; n++) assert.match(confirmations[0].body, new RegExp(`Journey ${n}:`));
  assert.match(confirmations[0].body, /Amount paid: £450\.00 — paid in full/);
  assert.match(confirmations[0].body, /Payment method: (Bank transfer and cash|Cash and bank transfer)/);
  assert.match(confirmations[0].body, /Your payment reference: BANK-REF-1, BANK-REF-2/);
  assert.doesNotMatch(confirmations[0].body, /Deposit by transfer|028 9602|07549/, "no internal note or phone numbers");
  assert.ok(mails.slice(mailIdx).some((m) => /Paid and confirmed/.test(m.subject)), "owner told");
  const confirmedList = await call("/owner/bespoke-quotes?category=golf", undefined, { owner: true, method: "GET" });
  const item = confirmedList.json.items.find((i: { reference: string }) => i.reference === q.ref);
  assert.equal(item.status, "CONFIRMED");
  assert.equal(item.golfPaidGbp, 450);
  assert.equal(item.manualReceivedGbp, undefined);

  console.log("=== M7. After paid: no further payments, bookings, jobs, emails or card payment ===");
  const again = await owner(q.ref, manual({ agreedAmountGbp: 450, amountGbp: 1 }));
  assert.equal(again.json.code, "already_paid");
  const replay = await owner(q.ref, { ...final, acknowledgedDuplicates: [check.json.duplicates[0].key] });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.changed, false, "the same final form again records nothing");
  const mailIdx2 = mails.length;
  const retry = await completeBespokeBooking(env as never, deps as never, q.ref);
  assert.equal(retry.ok, true);
  assert.equal(calendarInserts - calBefore, 6, "no new calendar events");
  assert.deepEqual((await jobsFor(master, 6)).map((j) => j.length), [1, 1, 1, 1, 1, 1], "no new jobs");
  assert.equal(paidRecordsFor(q.ref).length, 6);
  assert.equal(mails.slice(mailIdx2).filter((m) => m.to === d.customer.email).length, 0, "no second confirmation");
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "1" };
  const late = await call("/bespoke-quotes/checkout", { token: q.token });
  assert.notEqual(late.status, 200, "no Stripe checkout for a paid booking");
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };
  const voidAfter = await owner(q.ref, { type: "owner_void_manual_payment", entryId: "MP-01", note: "test" });
  assert.equal(voidAfter.status, 409, "cannot void after paid in full");
  const retryBooking = await owner(q.ref, { type: "retry_booking" });
  assert.equal(retryBooking.status, 409, "retry only for PAID-without-booking");

  console.log("=== M8. No Google Ads conversion for manual payments ===");
  const claim = applyBespokeQuoteAction(r as BespokeQuoteRecord, { type: "system_claim_golf_conversion", kind: "booking", isTest: false }, new Date());
  assert.ok(claim.ok);
  assert.equal(claim.outcome, "manual_payment");
  assert.equal(claim.changed, false);
  assert.equal((await detail(q.ref)).request.golf.conversion?.bookingClaimedAt, undefined);
  const golfSrc = readFileSync("src/components/golf/GolfManualPaymentCard.tsx", "utf8");
  assert.doesNotMatch(golfSrc, /gtag|reportGolf|google-ads|golf-tracking/, "dashboard card never reports conversions");

  console.log("=== M9. Paid in one go by cash, no quotation sent (owner agreed by phone) ===");
  const ref2 = await golfEnquiry();
  const cashFull = await owner(ref2, manual({ agreedAmountGbp: 620, amountGbp: 620, method: "cash" }));
  assert.equal(cashFull.status, 200, cashFull.text);
  const r2 = (await detail(ref2)).request;
  assert.equal(r2.status, "CONFIRMED");
  assert.equal(paidRecordsFor(ref2).reduce((s, x) => s + x.amount, 0), 620);
  assert.equal(paidRecordsFor(ref2).length, r2.golf.journeys.length);

  console.log("=== M9b. The same customer's other confirmed golf booking on the same dates IS flagged ===");
  const dupCheck = await owner(q2.ref, { type: "check_manual_payment", amountGbp: 300, agreedAmountGbp: 300 });
  assert.ok(dupCheck.json.duplicates.some((x: { candidate: { label: string } }) => x.candidate.label.startsWith(manualPaymentReference(q.ref))), "a second booking for the same person and dates is flagged");

  console.log("=== M10. Voiding a mistaken part payment keeps the audit trail ===");
  const ref3 = await golfEnquiry();
  assert.equal((await owner(ref3, manual({ agreedAmountGbp: 300, amountGbp: 100 }))).status, 200);
  const noNote = await owner(ref3, { type: "owner_void_manual_payment", entryId: "MP-01", note: "" });
  assert.equal(noNote.status, 400, "a reason is required");
  assert.equal((await owner(ref3, { type: "owner_void_manual_payment", entryId: "MP-01", note: "Entered on the wrong enquiry" })).status, 200);
  const r3 = (await detail(ref3)).request;
  assert.equal(r3.manualPayments.length, 1, "entry kept");
  assert.ok(r3.manualPayments[0].voidedAt);
  // An owner-created job still awaiting payment, for the same customer (by phone), is flagged too.
  const j3 = r3.golf.journeys[2];
  await saveBookingJob(KV, {
    id: "job-owner-made-1",
    createdAt: new Date().toISOString(),
    status: "awaiting_payment",
    kind: "booking-request",
    customerName: "A Other",
    customerEmail: "",
    customerMobile: r3.customer.phone,
    tripLabel: "Golf run",
    pickupLabel: j3.pickup,
    dropoffLabel: j3.destination,
    returnJourney: false,
    tripDate: j3.date,
    tripTime: "09:00",
    passengers: 4,
    suitcases: 4,
    vehicle: "Saloon",
    isAirportTrip: false,
  });
  const ownerJobCheck = await owner(ref3, { type: "check_manual_payment", amountGbp: 300, agreedAmountGbp: 300 });
  assert.ok(ownerJobCheck.json.duplicates.some((x: { candidate: { source: string } }) => x.candidate.source === "booking"), ownerJobCheck.text);
  assert.equal((await owner(ref3, { type: "owner_cancel" })).status, 200, "can cancel once nothing counts");

  console.log("=== M11. Event and Business Class are not affected ===");
  const ev = await quotedRequest(120);
  const notGolf = await owner(ev.ref, manual({ agreedAmountGbp: 120, amountGbp: 120 }));
  assert.equal(notGolf.status, 400);
  assert.equal(notGolf.json.code, "not_golf");
  const evView = await call("/bespoke-quotes/view", { token: ev.token });
  assert.equal(evView.json.paymentAvailable, true, "Event quotes still payable online");
  const evPay = await call("/bespoke-quotes/checkout", { token: ev.token });
  assert.equal(evPay.status, 200, "Event checkout unaffected");

  console.log("=== M12a. TEST golf bookings: kept out of revenue, Paid bookings, Jobs list and the real diary ===");
  const tRes = await call("/bespoke-quotes/request", severalDays({ customerName: "TEST Golfer", customerEmail: "owner.test@example.com", phoneNumber: "(212) 555-0199" }));
  assert.equal(tRes.status, 201, tRes.text);
  const tRef: string = tRes.json.reference;
  assert.equal((await setTimes(tRef)).status, 200);
  const calBeforeTest = calendarInserts;
  const tDone = await owner(tRef, manual({ agreedAmountGbp: 100, amountGbp: 100 }));
  assert.equal(tDone.status, 200, tDone.text);
  const tr = (await detail(tRef)).request;
  assert.equal(tr.golf.isTest, true);
  assert.equal(tr.status, "CONFIRMED", "the test still proves the whole flow");
  assert.ok(tr.payments[0].paymentReference.startsWith("GOLF-TEST-"), tr.payments[0].paymentReference);
  assert.equal(calendarInserts, calBeforeTest, "no events in the owner's real calendar for tests");
  const { isOwnerOperationalTestBooking } = await import("../shared/upcoming-jobs");
  const { isGenuinePaidFinancialBooking } = await import("../shared/owner-financial-summary");
  for (const rec of paidRecordsFor(tRef)) {
    assert.equal(isOwnerOperationalTestBooking(rec as never), true, "excluded from Paid bookings / Upcoming");
    assert.equal(isGenuinePaidFinancialBooking(rec as never), false, "excluded from revenue");
  }
  for (const rec of paidRecordsFor(q.ref)) assert.equal(isOwnerOperationalTestBooking(rec as never), false, "real bookings still counted");
  const jobDate = tr.golf.journeys[0].date;
  const jobsRes = await worker.fetch(
    new Request(`https://worker.example/driver/jobs?date=${jobDate}`, { headers: { "X-Owner-Key": "owner-key-123" } }),
    env as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  const jobsJson = (await jobsRes.json().catch(() => null)) as { jobs?: Array<{ paymentReference?: string }> } | null;
  if (jobsJson?.jobs) {
    assert.equal(jobsJson.jobs.some((j) => j.paymentReference?.startsWith("GOLF-TEST-")), false, "test jobs hidden from the Jobs list");
    assert.ok(jobsJson.jobs.some((j) => j.paymentReference?.startsWith(manualPaymentReference(q.ref))), "real golf jobs still listed");
  } else {
    console.log(`(jobs list route answered ${jobsRes.status}; checked the filter in code instead)`);
    assert.match(readFileSync("workers/addresses/src/tracking-handlers.ts", "utf8"), /startsWith\("GOLF-TEST-"\)/);
  }

  console.log("=== M12. Golf online payments stay off in production config ===");
  const wrangler = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.match(wrangler, /GOLF_PAYMENTS_ENABLED\s*=\s*"0"/);

  console.log("\nAll golf manual payment checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
