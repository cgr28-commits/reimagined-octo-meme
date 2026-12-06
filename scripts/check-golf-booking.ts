/**
 * Golf Transfers — end-to-end checks for golf enquiries, personalised quotes,
 * Stripe payment and multi-day bookings (one master booking, one job per journey),
 * plus the once-only conversion markers. Same harness as check-bespoke-payment.ts:
 * real Durable Object classes (fake storage), real shared finaliser, real Worker
 * webhook route, mock Stripe and Google Calendar. No network.
 *
 * Run: npx tsx scripts/check-golf-booking.ts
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

async function main() {
  console.log("=== G1. Golf switch off: golf enquiries refused, Event requests unaffected ===");
  env = { ...baseEnv, GOLF_ENQUIRIES_ENABLED: "0" };
  const off = await call("/bespoke-quotes/request", severalDays());
  assert.equal(off.status, 404, "golf is off unless GOLF_ENQUIRIES_ENABLED=1");
  const ev = await quotedRequest(99);
  assert.match(ev.ref, /^MATNI-BQ-/, "event requests still work with golf off");
  env = { ...baseEnv };

  console.log("=== G2. Validation: request types, limits, phone, dates ===");
  const bad = async (extra: Record<string, unknown>, field: RegExp) => {
    const r = await call("/bespoke-quotes/request", severalDays(extra));
    assert.equal(r.status, 400, r.text);
    assert.ok(Object.keys(r.json.errors).some((k) => field.test(k)), `${field} in ${JSON.stringify(r.json.errors)}`);
  };
  await bad({ phoneRegion: "" }, /^phoneRegion$/); // no default country is ever assumed
  await bad({ phoneRegion: "GB", phoneNumber: "0289" }, /^phoneNumber$/);
  await bad({ golfers: 12, otherPassengers: 5 }, /^golfers$/); // 17 > 16
  await bad({ rounds: Array.from({ length: 13 }, () => ({ courseId: "malone", date: isoDate(41), teeOffTime: "09:00" })) }, /^rounds$/);
  await bad({ rounds: [{ courseId: "malone", date: isoDate(50), teeOffTime: "09:00" }] }, /^rounds\.0\.date$/);
  await bad({ rounds: [{ courseId: "other", date: isoDate(41), teeOffTime: "09:00" }] }, /^rounds\.0\.courseOther$/);
  await bad({ departureDate: isoDate(39) }, /^departureDate$/);
  await bad({ accommodations: [] }, /^accommodations\.0$/);
  await bad({ golfRequestType: "package" }, /^golfRequestType$/);
  // One journey: airport → accommodation, flight kept; Return: two journeys.
  const one = await call("/bespoke-quotes/request", {
    ...severalDays(),
    golfRequestType: "one_journey",
    collectFrom: "airport_bfs",
    takeTo: "accommodation",
    accommodationName: "Galgorm",
    accommodationAddress: "136 Fenaghy Road, Ballymena BT42 1EA",
    journeyDate: isoDate(30),
    journeyTime: "11:20",
    flightNumber: "ezy 1234",
    phoneRegion: "IE",
    phoneNumber: "087 123 4567",
  });
  assert.equal(one.status, 201, one.text);
  const oneD = (await detail(one.json.reference)).request;
  assert.equal(oneD.category, "golf");
  assert.equal(oneD.golf.journeys.length, 1);
  assert.equal(oneD.golf.journeys[0].pickup, "Belfast International Airport");
  assert.equal(oneD.golf.journeys[0].flightNumber, "EZY1234");
  assert.equal(oneD.customer.phone, "+353871234567", "stored in E.164");
  const ret = await call("/bespoke-quotes/request", {
    ...severalDays(),
    golfRequestType: "return",
    collectFrom: "accommodation",
    takeTo: "course",
    courseId: "royal-county-down",
    accommodationName: "Slieve Donard",
    accommodationAddress: "Downs Road, Newcastle BT33 0AH",
    journeyDate: isoDate(31),
    journeyTime: "08:00",
    returnDate: isoDate(31),
    returnTime: "14:00",
  });
  assert.equal(ret.status, 201, ret.text);
  const retD = (await detail(ret.json.reference)).request;
  assert.equal(retD.golf.journeys.length, 2);
  assert.equal(retD.golf.journeys[1].destination, "Slieve Donard, Downs Road, Newcastle BT33 0AH");
  assert.equal(retD.customer.phone, "+12125550147");

  console.log("=== G3. Several days: journeys, acknowledgement email, owner alert, conversion once ===");
  const mailsBefore = mails.length;
  const body = severalDays();
  const sub = await call("/bespoke-quotes/request", body);
  assert.equal(sub.status, 201, sub.text);
  assert.deepEqual(sub.json.conversion, { transactionId: sub.json.reference }, "genuine enquiry reports once");
  const again = await call("/bespoke-quotes/request", body);
  assert.equal(again.json.reference, sub.json.reference, "duplicate submit → same reference");
  assert.equal(again.json.conversion, undefined, "repeated submission never reports again");
  const ref = sub.json.reference as string;
  let rec = (await detail(ref)).request;
  // arrival + (to course + from course) × 2 rounds + departure = 6 journeys
  assert.equal(rec.golf.journeys.length, 6);
  assert.deepEqual(rec.golf.journeys.map((j: { number: number }) => j.number), [1, 2, 3, 4, 5, 6]);
  assert.equal(rec.golf.journeys[0].kind, "airport_pickup");
  assert.equal(rec.golf.journeys[5].kind, "airport_dropoff");
  assert.equal(rec.golf.referral.partnerTag, "bushmills-inn");
  assert.ok(rec.golf.conversion.enquiryClaimedAt);
  const ack = mails.slice(mailsBefore).filter((m) => m.to === body.customerEmail);
  assert.equal(ack.length, 1, "one acknowledgement");
  assert.equal(ack[0].subject, "We've received your golf transfer enquiry | My Airport Taxi NI");
  assert.match(ack[0].body, /^Hi Chris,/);
  assert.match(ack[0].body, /Thank you for choosing My Airport Taxi NI to help plan your golf transportation\./);
  assert.match(ack[0].body, new RegExp(`Enquiry reference: ${ref}`));
  assert.match(ack[0].body, /No payment has been taken, and your booking is not confirmed at this stage\./);
  assert.match(ack[0].body, /Kind regards,\nMy Airport Taxi NI\nPrivate Golf & Airport Transfers\nwww\.myairporttaxini\.co\.uk$/);
  assert.doesNotMatch(ack[0].body, /07549|028 9602|Colin/, "no phone numbers or personal name");
  const ownerMail = mails.slice(mailsBefore).filter((m) => m.audience === "owner" || /bookings@/.test(m.to));
  assert.ok(ownerMail.some((m) => /Golf Transfer request/.test(m.subject) && /Golf enquiries/.test(m.body)), "owner alerted");
  // Flagged test enquiries never claim.
  const t = await call("/bespoke-quotes/request", severalDays({ customerEmail: "owner.test@example.com" }));
  assert.equal(t.status, 201);
  assert.equal(t.json.conversion, undefined, "owner test address never reports");
  const t2 = await call("/bespoke-quotes/request", severalDays({ customerName: "TEST Golfer" }));
  assert.equal(t2.json.conversion, undefined, "TEST in the name never reports");

  console.log("=== G4. Owner: cannot quote until every journey has a time; amend journeys; busy flag ===");
  const early = await owner(ref, { type: "owner_issue_quote", amountGbp: 900, validityHours: 72 });
  assert.equal(early.status, 400);
  assert.equal(early.json.code, "journeys_incomplete");
  const pastEdit = await owner(ref, { type: "owner_update_golf_journeys", journeys: [{ date: isoDate(-1), time: "10:00", pickup: "Somewhere", destination: "Elsewhere" }] });
  assert.equal(pastEdit.status, 400, "past dates refused");
  const tooMany = await owner(ref, { type: "owner_update_golf_journeys", journeys: Array.from({ length: 31 }, () => rec.golf.journeys[1]) });
  assert.equal(tooMany.status, 400, "more than 30 journeys refused");
  assert.equal((await setTimes(ref)).status, 200);
  assert.equal((await owner(ref, { type: "owner_set_golf_busy", busyPeriod: true })).status, 200);
  const q1 = await owner(ref, { type: "owner_issue_quote", amountGbp: 840, validityHours: 336, customerMessage: "Includes all six journeys." });
  assert.equal(q1.status, 200, q1.text);
  rec = (await detail(ref)).request;
  assert.equal(rec.status, "QUOTED");
  const firstPickup = Date.parse(`${rec.golf.journeys[0].date}T08:40:00Z`);
  assert.ok(Date.parse(rec.quote.expiresAt) <= firstPickup + 3_600_000, "a quote never outlives the first pickup");

  console.log("=== G5. Revise before payment: changing journeys withdraws the quote; re-quote ===");
  const edited = rec.golf.journeys.map((j: Record<string, unknown>, i: number) => (i === 1 ? { ...j, time: "08:00" } : j));
  const amend = await owner(ref, { type: "owner_update_golf_journeys", journeys: edited });
  assert.equal(amend.status, 200, amend.text);
  rec = (await detail(ref)).request;
  assert.equal(rec.status, "REVIEWING", "quote withdrawn after the itinerary changed");
  assert.equal(rec.quote, undefined);
  const q2 = await owner(ref, { type: "owner_issue_quote", amountGbp: 860, validityHours: 336 });
  assert.equal(q2.status, 200, q2.text);
  const token = decodeURIComponent(q2.json.customerLink.split("#t=")[1]);
  const quoteMail = mails.filter((m) => m.to === body.customerEmail).at(-1)!;
  assert.match(quoteMail.body, /Journey 6: /, "quotation email lists every journey");
  assert.doesNotMatch(quoteMail.body, /07549|028 9602/, "no phone numbers in golf emails");

  console.log("=== G6. Customer view: itinerary shown; owner-only details hidden ===");
  const view = await call("/bespoke-quotes/view", { token });
  assert.equal(view.status, 200);
  assert.equal(view.json.quote.golf.journeys.length, 6);
  assert.equal(view.json.quote.quote.amountGbp, 860);
  const viewText = JSON.stringify(view.json);
  for (const secret of ["busyPeriod", "bushmills-inn", "concierge", "referral", "isTest", "conversion", "@example.com", "+1212"]) {
    assert.ok(!viewText.includes(secret), `customer view must not contain ${secret}`);
  }

  console.log("=== G7. Pay: one master booking, one job per journey, revenue once, CONFIRMED ===");
  const before = mails.length;
  const paid = await payAndConfirm(token, ref);
  assert.equal(paid.d.request.status, "CONFIRMED");
  const payment = paid.d.request.payments[0];
  assert.equal(paid.d.request.payments.length, 1);
  const master = payment.paymentReference as string;
  const masterRec = await getPaidBookingRecord(KV, master);
  assert.ok(masterRec);
  assert.equal(masterRec!.amount, 860, "master carries the whole payment");
  assert.equal(masterRec!.golfJourneyNumber, 1);
  assert.equal(masterRec!.golfJourneyCount, 6);
  assert.match(masterRec!.customerReference ?? "", /^MAT-/);
  assert.match(masterRec!.notes ?? "", /J6: /, "master notes carry the full itinerary");
  let revenue = 0;
  const jobs = await jobsFor(master, 6);
  for (let n = 1; n <= 6; n++) {
    const r = await getPaidBookingRecord(KV, golfJourneyReference(master, n));
    assert.ok(r, `journey ${n} record`);
    revenue += r!.amount;
    assert.equal(r!.tripDate, paid.d.request.golf.journeys[n - 1].date);
    assert.equal(r!.tripTime, paid.d.request.golf.journeys[n - 1].time);
    assert.equal(jobs[n - 1].length, 1, `exactly one job for journey ${n}`);
    assert.deepEqual(jobs[n - 1][0].golfJourney, { masterPaymentReference: master, number: n, of: 6 });
    assert.equal((r!.calendarEventIds ?? []).length, 1, `journey ${n} in the calendar`);
    if (n > 1) {
      assert.equal(r!.amount, 0);
      assert.equal(r!.golfMasterPaymentReference, master);
      assert.equal(r!.customerReference, undefined, "only the master has a MAT reference");
      assert.match(r!.amountPaidLabel, /^Included in MAT-/);
    }
  }
  assert.equal(revenue, 860, "revenue recorded once");
  const tokens = new Set(jobs.flat().map((j) => j.token));
  assert.equal(tokens.size, 6, "six separate jobs, each assignable");
  const confirmations = mails.slice(before).filter((m) => m.to === body.customerEmail && /^Your golf transfers are confirmed — MAT/.test(m.subject));
  assert.equal(confirmations.length, 1, "one confirmation");
  assert.match(confirmations[0].body, /Journey 1: [\s\S]*Journey 6: /, "confirmation lists the full itinerary");
  assert.equal(paid.d.request.bookingReference, masterRec!.customerReference, "one master reference");

  console.log("=== G8. Retries: webhook, refresh, booking re-run → nothing duplicated ===");
  const mailCount = mails.length;
  const calendarCount = calendarEvents.size;
  await webhook(paid.checkoutId);
  await webhook(paid.checkoutId);
  await call("/bespoke-quotes/payment-status", { token, checkoutId: paid.checkoutId });
  const rerun = await completeBespokeBooking(env as never, deps as never, ref);
  assert.equal(rerun.ok, true);
  const jobsAfter = await jobsFor(master, 6);
  assert.deepEqual(jobsAfter.map((j) => j.length), [1, 1, 1, 1, 1, 1], "no duplicate jobs");
  assert.equal(calendarEvents.size, calendarCount, "no duplicate calendar events");
  assert.equal(mails.slice(mailCount).filter((m) => m.to === body.customerEmail).length, 0, "no second customer email");
  assert.equal((await detail(ref)).request.payments.length, 1, "payment recorded once");

  console.log("=== G9. Golf booking paid conversion: once, Stripe-verified value, no webhook reporting ===");
  // The first payment-status call (G7) may have claimed it already; collect all claims.
  const claims = [paid.firstStatus.json.conversion].filter(Boolean);
  for (let i = 0; i < 3; i++) {
    const s = await call("/bespoke-quotes/payment-status", { token, checkoutId: paid.checkoutId });
    if (s.json.conversion) claims.push(s.json.conversion);
  }
  const d9 = (await detail(ref)).request;
  if (claims.length === 0) {
    // Only possible if the CONFIRMED status arrived after the first status call: one more.
    assert.ok(d9.golf.conversion.bookingClaimedAt, "claimed by a later page load");
  } else {
    assert.equal(claims.length, 1, "reported exactly once across refreshes");
    assert.deepEqual(claims[0], { transactionId: masterRec!.customerReference, valueGbp: 860, currency: "GBP" });
  }
  // Stripe test-mode payment never claims.
  sessionMode = "test";
  const tq = await golfQuoted(300);
  const tp = await payAndConfirm(tq.token, tq.ref);
  assert.equal(tp.d.request.status, "CONFIRMED");
  for (let i = 0; i < 2; i++) {
    const s = await call("/bespoke-quotes/payment-status", { token: tq.token, checkoutId: tp.checkoutId });
    assert.equal(s.json.conversion, undefined, "Stripe test mode never reports");
  }
  assert.equal((await detail(tq.ref)).request.golf.conversion?.bookingClaimedAt, undefined);
  sessionMode = "live";

  console.log("=== G10. A failure while creating journey 3 → not confirmed; retry completes ===");
  const fq = await golfQuoted(500);
  const c = await call("/bespoke-quotes/checkout", { token: fq.token });
  pay(c.json.checkoutId);
  const pref = `pi_${c.json.checkoutId.slice(3)}`;
  failPutContaining = `booking:ref:${pref}-J03`;
  await call("/bespoke-quotes/payment-status", { token: fq.token, checkoutId: c.json.checkoutId });
  let fd = (await detail(fq.ref)).request;
  {
    assert.equal(failPutContaining, "", "the simulated failure fired");
    assert.equal(fd.status, "PAID", "never CONFIRMED while a journey job is missing");
    assert.ok(mails.some((m) => /paid, booking not yet created/.test(m.subject) && m.subject.includes(fq.ref)), "owner alerted");
    const retry = await completeBespokeBooking(env as never, deps as never, fq.ref);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    fd = (await detail(fq.ref)).request;
  }
  assert.equal(fd.status, "CONFIRMED");
  const fmaster = fd.payments[0].paymentReference;
  assert.deepEqual((await jobsFor(fmaster, 6)).map((j) => j.length), [1, 1, 1, 1, 1, 1]);

  console.log("=== G11. Owner list: golf summaries with journey count and partner; busy flag kept private ===");
  const page = await listBespokeIndex(KV, { limit: 200 });
  const item = page.items.find((i) => i.reference === ref)!;
  assert.equal(item.category, "golf");
  assert.equal(item.golfJourneys, 6);
  assert.equal(item.golfPartner, "bushmills-inn");
  assert.equal(item.golfBusy, true);
  const list = await call("/owner/bespoke-quotes?category=golf", undefined, { owner: true, method: "GET" });
  assert.equal(list.status, 200);
  assert.ok(list.json.items.every((i: { category: string }) => i.category === "golf"));

  console.log("=== G12. Changing journeys after payment starts is refused ===");
  const lq = await golfQuoted(400);
  await call("/bespoke-quotes/checkout", { token: lq.token });
  const lockD = (await detail(lq.ref)).request;
  assert.equal(lockD.status, "PAYMENT_STARTED");
  const locked = await owner(lq.ref, { type: "owner_update_golf_journeys", journeys: lockD.golf.journeys });
  assert.equal(locked.status, 409, "no itinerary change while the customer is paying");

  console.log("=== G13. Golf payments switch off: quote is manual; no online payment; other bespoke payments unaffected ===");
  env = { ...baseEnv, GOLF_PAYMENTS_ENABLED: "0" };
  const mq = await golfQuoted(450);
  const mview = await call("/bespoke-quotes/view", { token: mq.token });
  assert.equal(mview.status, 200);
  assert.equal(mview.json.paymentAvailable, false, "golf quote shows 'contact us to accept'");
  assert.equal(mview.json.quote.golf.journeys.length, 6, "itinerary still shown");
  const mpay = await call("/bespoke-quotes/checkout", { token: mq.token });
  assert.equal(mpay.status, 503, "golf checkout refused while switched off");
  assert.equal((await detail(mq.ref)).request.status, "QUOTED", "nothing started");
  const ev2 = await quotedRequest(120);
  const evView = await call("/bespoke-quotes/view", { token: ev2.token });
  assert.equal(evView.json.paymentAvailable, true, "Event quotes still payable online");
  const evPay = await call("/bespoke-quotes/checkout", { token: ev2.token });
  assert.equal(evPay.status, 200, "Event checkout unaffected by the golf switch");
  env = { ...baseEnv };

  console.log("\nAll golf booking checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
