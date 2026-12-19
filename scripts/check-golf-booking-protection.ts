/**
 * Golf booking protection (owner decision, 18 Dec 2026: protect golf bookings whether or not one falls in the
 * trial). Every journey of a golf booking, paid online or "Paid another way", must hold the owner's time in the
 * reservation ledger from the moment it is saved; a cancellation releases it; a test golf booking never holds
 * real time; an unreachable ledger never blocks the booking and is retried at the next checkout.
 *
 * Harness copied from check-golf-manual-payment.ts plus the real reservation ledger. Fictional customers, no network.
 *
 * Run: npx tsx scripts/check-golf-booking-protection.ts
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
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";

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

/** The reservation ledger's Durable Object (as in check-reservation-length.ts), with a switch to make it unreachable. */
let ledgerDown = false;
function reservationsNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) { return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined; },
      async put(entries: Record<string, unknown>) { for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v)); },
      async delete(keys: string[]) { for (const k of keys) storage.delete(k); },
      async getAlarm() { return alarm; },
      async setAlarm(at: number) { alarm = at; },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    idFromName: (n: string) => n,
    get: () => ({ fetch: async (url: string, init: RequestInit) => {
      if (ledgerDown) throw new Error("simulated ledger outage");
      return instance.fetch(new Request(url, init));
    } }),
  } as unknown as DurableObjectNamespace;
}
const RES_NS = reservationsNamespace();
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
  BOOKING_RESERVATIONS: RES_NS,
  BOOKING_RESERVATIONS_MODE: "enforce",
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


const DAY_MS = 86_400_000;
const ledger = () => reservationLedger(env.BOOKING_RESERVATIONS as DurableObjectNamespace);
const isLive = (r: { stage: string }) => r.stage === "confirmed" || r.stage === "processing";
async function liveFor(ref: string) {
  return (await ledger().list(Date.now() - DAY_MS, Date.now() + 200 * DAY_MS)).reservations.filter((r) => r.paymentReference === ref && isLive(r));
}
/** A website customer for the same driver at the same London date and time. */
async function websiteTry(date: string, time: string, ref: string) {
  return reserveForCheckout(env as never, {
    booking: { tripDate: date, tripTime: time, pickupLabel: "Belfast City Hall, Belfast", dropoffLabel: "Belfast International Airport (BFS)", vehicle: "Standard Saloon (1–4 passengers)", routeDurationMinutes: 30, passengers: 1 } as never,
    reference: ref, channel: "website",
  }, () => undefined);
}
let golfer = 0;
async function paidByTransfer(amount: number, extra: Record<string, unknown> = {}) {
  golfer += 1;
  const q = await golfQuoted(amount, { customerName: `Alex Golfer${"x".repeat(golfer)}`, phoneNumber: `(212) 555-01${70 + golfer}`, ...extra });
  const done = await owner(q.ref, manual({ agreedAmountGbp: amount, amountGbp: amount }));
  assert.equal(done.status, 200, done.text);
  const r = (await detail(q.ref)).request;
  return { ref: q.ref, r, records: paidRecordsFor(q.ref) };
}
let cancelForm = 0;
function cancel() {
  return { type: "owner_cancel_golf_booking", requestId: `cancel-${++cancelForm}-abcdef`, mode: "no_refund", note: "Customer changed plans", notifyCustomer: false, confirmed: true, moneyReturnedConfirmed: false, refundedDate: testPaymentDate(), refundedTime: "09:00" };
}
let passed = 0;
const ok = (s: string) => { passed++; console.log(`OK  ${s}`); };

async function main() {
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };

  console.log("=== G1. 'Paid another way': every golf journey holds the owner's time at once ===");
  const a = await paidByTransfer(450);
  assert.equal(a.r.status, "CONFIRMED", "the booking is confirmed as before");
  const journeys = a.r.golf.journeys as Array<{ number: number; date: string; time: string }>;
  assert.ok(journeys.length >= 3, `several journeys (${journeys.length})`);
  for (const rec of a.records) {
    const live = await liveFor(rec.paymentReference);
    assert.ok(live.length >= 1, `journey ${rec.paymentReference} is protected`);
  }
  // A website customer for the same time as a middle journey is refused; a clear time is accepted.
  const mid = journeys[Math.floor(journeys.length / 2)];
  assert.equal((await websiteTry(mid.date, mid.time, "CK-WEB-G1-CLASH")).ok, false, "clashing website booking refused");
  assert.equal((await websiteTry(mid.date, "23:30", "CK-WEB-G1-CLEAR")).ok, true, "a clear time is accepted");
  ok(`'Paid another way' golf booking: all ${a.records.length} journeys protected; a clashing website booking is refused, a clear one accepted`);

  console.log("=== G2. Recorded once: repeating the booking step changes nothing ===");
  {
    const before = (await ledger().list(Date.now() - DAY_MS, Date.now() + 200 * DAY_MS)).reservations.filter(isLive).length;
    const { createGolfBookingRecords } = await import("../workers/addresses/src/golf-booking");
    const rec = (await detail(a.ref)).request;
    await createGolfBookingRecords(env as never, rec as BespokeQuoteRecord, rec.payments[0]);
    const after = (await ledger().list(Date.now() - DAY_MS, Date.now() + 200 * DAY_MS)).reservations.filter(isLive).length;
    assert.equal(after, before, "no duplicate entries");
    ok("repeating the booking step adds no duplicate entries");
  }

  console.log("=== G3. Cancelling the golf booking releases every journey ===");
  {
    const c = await owner(a.ref, cancel());
    assert.equal(c.status, 200, c.text);
    for (const rec of a.records) assert.equal((await liveFor(rec.paymentReference)).length, 0, `journey ${rec.paymentReference} released`);
    assert.equal((await websiteTry(mid.date, mid.time, "CK-WEB-G3")).ok, true, "the time is free again");
    ok("cancelled golf booking: every journey released, the time can be booked again");
  }

  console.log("=== G4. A TEST golf booking never holds real time ===");
  {
    const before = (await ledger().list(Date.now() - DAY_MS, Date.now() + 200 * DAY_MS)).reservations.filter(isLive).length;
    const res = await call("/bespoke-quotes/request", severalDays({ customerName: "TEST Golfer", customerEmail: "owner.test@example.com", phoneNumber: "(212) 555-0199" }));
    assert.equal(res.status, 201, res.text);
    const tRef: string = res.json.reference;
    assert.equal((await setTimes(tRef)).status, 200);
    const t = await owner(tRef, manual({ agreedAmountGbp: 100, amountGbp: 100 }));
    assert.equal(t.status, 200, t.text);
    assert.equal((await detail(tRef)).request.golf.isTest, true);
    const after = (await ledger().list(Date.now() - DAY_MS, Date.now() + 200 * DAY_MS)).reservations.filter(isLive).length;
    assert.equal(after, before, "nothing recorded for a test booking");
    ok("test golf booking: confirmed as before, holds no time");
  }

  console.log("=== G5. Ledger unreachable at booking: booking still confirmed; protected at the next checkout ===");
  {
    ledgerDown = true;
    const b = await paidByTransfer(380);
    ledgerDown = false;
    assert.equal(b.r.status, "CONFIRMED", "an outage never blocks or undoes the booking");
    for (const rec of b.records) assert.equal((await liveFor(rec.paymentReference)).length, 0, "not yet recorded");
    const markers = [...kv.keys()].filter((k) => k.startsWith("reservations:reconcile:"));
    for (const rec of b.records) assert.ok(markers.includes(`reservations:reconcile:${rec.paymentReference}`), `${rec.paymentReference} is on the retry list`);
    const j = (b.r.golf.journeys as Array<{ date: string; time: string }>)[1];
    // The next website checkout works through the retry list FIRST, then sees the golf journey and refuses.
    const next = await websiteTry(j.date, j.time, "CK-WEB-G5");
    assert.equal(next.ok, false, "the next clashing checkout is refused once the retry has protected the journey");
    for (const rec of b.records) assert.ok((await liveFor(rec.paymentReference)).length >= 1, `${rec.paymentReference} protected by the retry`);
    ok("outage at booking: booking confirmed anyway, journeys put on the retry list and protected by the next checkout, which is then refused");
  }

  console.log("=== G6. Watch-only (production today): recorded, nothing refused ===");
  {
    env = { ...env, BOOKING_RESERVATIONS_MODE: "shadow" };
    const c = await paidByTransfer(300);
    for (const rec of c.records) assert.ok((await liveFor(rec.paymentReference)).length >= 1, "recorded in watch-only");
    const j = (c.r.golf.journeys as Array<{ date: string; time: string }>)[0];
    assert.equal((await websiteTry(j.date, j.time, "CK-WEB-G6")).ok, true, "watch-only refuses nothing");
    env = { ...env, BOOKING_RESERVATIONS_MODE: "enforce" };
    ok("watch-only: golf journeys recorded, nothing refused");
  }

  console.log(`\nAll ${passed} golf booking-protection checks passed. Fictional customers; no network.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
