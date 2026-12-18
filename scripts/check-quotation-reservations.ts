/**
 * Owner-issued quotations (Smart Quote, live since 18 Dec 2026) and double-booking protection (#1226).
 * Independent review by Session 2, 18 Dec 2026: a quotation issued from the owner's dashboard, accepted and
 * paid by the customer through the real checkout, webhook and finaliser, must reserve the owner's time, keep it
 * after the payment page's time, and stop a clashing website booking when protection is enforced.
 *
 * Harness copied from check-bespoke-payment.ts (mock Stripe, real Durable Object classes with fake storage)
 * plus the real reservation ledger. Fictional customers, no network.
 *
 * Run: npx tsx scripts/check-quotation-reservations.ts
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
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";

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

/** The reservation ledger's Durable Object, as in check-reservation-length.ts. */
function reservationsNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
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
    get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
}
let RES_NS = reservationsNamespace();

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
    id: `cs_test_${sessionCounter}`,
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
const count = (prefix: string) => stripeCalls.filter((c) => c.startsWith(prefix)).length;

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

// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const ledgerNow = () => reservationLedger(env.BOOKING_RESERVATIONS as DurableObjectNamespace);
async function entries() {
  return (await ledgerNow().list(Date.now() - DAY_MS, Date.now() + 120 * DAY_MS)).reservations;
}
const live = (r: { stage: string; expiresAtMs: number | null }) =>
  r.stage === "confirmed" || r.stage === "processing" || ((r.stage === "held" || r.stage === "requested") && (r.expiresAtMs ?? 0) > Date.now());
async function liveFor(paymentReference: string) {
  return (await entries()).filter((r) => r.paymentReference === paymentReference && live(r));
}
/** A website customer trying to book the same driver at the same time (enforced: must be refused). */
async function websiteTry(date: string, time: string, ref: string) {
  return reserveForCheckout(env as never, {
    booking: { tripDate: date, tripTime: time, pickupLabel: "Belfast City Hall, Belfast", dropoffLabel: "Belfast International Airport (BFS)", vehicle: "Standard Saloon (1–4 passengers)", routeDurationMinutes: 30, passengers: 1 } as never,
    reference: ref, channel: "website",
  }, () => undefined);
}
async function payQuotation(q: { ref: string; token: string }) {
  const c = await call("/bespoke-quotes/checkout", { token: q.token });
  assert.equal(c.status, 200, c.text);
  pay(c.json.checkoutId);
  await webhook(c.json.checkoutId);
  let d = await detail(q.ref);
  if (d.request.status !== "CONFIRMED") {
    await call("/bespoke-quotes/payment-status", { token: q.token, checkoutId: c.json.checkoutId });
    d = await detail(q.ref);
  }
  assert.equal(d.request.status, "CONFIRMED", JSON.stringify(d.request.status));
  return { checkoutId: c.json.checkoutId as string, payRef: d.request.payments[0].paymentReference as string, d };
}
const findings: string[] = [];
let passed = 0;
const ok = (s: string) => { passed++; console.log(`OK  ${s}`); };

async function main() {
  console.log("=== R1. Owner quotation (as Smart Quote sends it), customer pays: time reserved and kept ===");
  {
    const q = await quotedRequest(45);
    const d0 = await detail(q.ref);
    const { date, time } = d0.request.journey;
    assert.equal((await entries()).length, 0, "a quotation that is only sent holds no time");
    const c = await call("/bespoke-quotes/checkout", { token: q.token });
    assert.equal(c.status, 200, c.text);
    const held = (await entries()).filter((r) => live(r));
    assert.equal(held.length, 1, "checkout holds the journey");
    assert.equal(held[0].stage, "held");
    pay(c.json.checkoutId);
    await webhook(c.json.checkoutId);
    let d = await detail(q.ref);
    if (d.request.status !== "CONFIRMED") { await call("/bespoke-quotes/payment-status", { token: q.token, checkoutId: c.json.checkoutId }); d = await detail(q.ref); }
    assert.equal(d.request.status, "CONFIRMED");
    const payRef = d.request.payments[0].paymentReference;
    const mine = await liveFor(payRef);
    assert.equal(mine.length, 1, "one live entry for the paid booking");
    assert.equal(mine[0].stage, "confirmed", "confirmed, so it never lapses after the payment page's time");
    assert.equal(mine[0].expiresAtMs ?? null, null, "no expiry");
    // A repeated webhook and status check change nothing.
    await webhook(c.json.checkoutId);
    await call("/bespoke-quotes/payment-status", { token: q.token, checkoutId: c.json.checkoutId });
    assert.equal((await liveFor(payRef)).length, 1, "no duplicate entry");
    // A website customer for the same time is refused; a time clear of the journey is fine.
    const clash = await websiteTry(date, time, "CK-WEB-CLASH-1");
    assert.equal(clash.ok, false, "a clashing website booking is refused");
    const later = await websiteTry(date, "23:30", "CK-WEB-LATER-1");
    assert.equal(later.ok, true, "a later, clear booking still goes through");
    ok("paid owner quotation: held at checkout, confirmed at payment (no expiry), no duplicates on repeats; a clashing website booking is refused, a clear one accepted");
  }

  console.log("=== R2. Concert with collection after the event: both journeys reserved ===");
  {
    const q = await quotedRequest(90, 48, { returnJourney: true, returnDate: isoDate(20 + requestCounter + 1), returnTime: "23:15" });
    const d0 = await detail(q.ref);
    const j = d0.request.journey;
    const { payRef } = await payQuotation(q);
    const mine = await liveFor(payRef);
    const legs = occupancyClaimsForBooking({ tripDate: j.date, tripTime: j.time, returnJourney: j.returnJourney, returnDate: j.returnDate, returnTime: j.returnTime, pickupLabel: j.pickupAddress, dropoffLabel: j.destinationAddress, vehicle: "x" } as never, { reference: payRef }).length;
    if (j.returnJourney) {
      assert.equal(mine.length, legs, `each journey reserved (${mine.length}/${legs})`);
      ok(`event quotation with a collection: ${mine.length} journeys reserved and confirmed`);
    } else {
      findings.push("R2 not exercised: the test request did not carry a collection journey (form field names differ); covered by check-event-journeys for jobs only.");
      console.log("SKIP R2: request had no collection journey");
    }
  }

  console.log("=== R3. Two customers, same time: the second quotation can't be paid ===");
  {
    const a = await quotedRequest(60);
    const da = await detail(a.ref);
    const b = await quotedRequest(60, 48, { date: da.request.journey.date, eventDate: da.request.journey.date });
    await payQuotation(a);
    const c = await call("/bespoke-quotes/checkout", { token: b.token });
    assert.equal(c.status, 409, c.text);
    assert.equal(c.json.code, "reservation_unavailable");
    assert.equal(sessions.size > 0, true);
    const db = await detail(b.ref);
    console.log(`    second quotation after the refusal: status ${db.request.status}`);
    if (db.request.status === "PAYMENT_STARTED") {
      const requote = await owner(b.ref, { type: "owner_issue_quote", amountGbp: 65, validityHours: 48 });
      findings.push(`R3: after a refused checkout the quotation stays "${db.request.status}" (customer at checkout) although no payment page exists; re-quoting it now returns ${requote.status}${requote.json?.code ? ` ${requote.json.code}` : ""}.`);
    }
    ok("a second quotation for a time already paid for is refused at checkout (no payment page, no charge)");
  }

  // R4. "Paid another way" exists only for golf (Manual payments are for golf bookings only). Golf bookings
  // (golf-booking.ts) save one booking per journey but never call the reservation ledger, for online and
  // manual payments alike. Recorded as a finding from reading the code; see the review on #1226.
  findings.push("R4 (code reading): golf bookings (paid online or 'Paid another way') are saved per journey but never reserved at the moment they are recorded; golf online payment is off on the live site, so today this is the manual-payment path.");

  console.log("=== R5. Watch-only: the same flow records the time and refuses nothing ===");
  {
    env = { ...env, BOOKING_RESERVATIONS: reservationsNamespace(), BOOKING_RESERVATIONS_MODE: "shadow" };
    const q = await quotedRequest(50);
    const d0 = await detail(q.ref);
    const { payRef } = await payQuotation(q);
    assert.equal((await liveFor(payRef)).length, 1, "recorded in watch-only too");
    const clash = await websiteTry(d0.request.journey.date, d0.request.journey.time, "CK-WEB-CLASH-5");
    assert.equal(clash.ok, true, "watch-only refuses nothing");
    ok("watch-only: paid quotation recorded, nothing refused (production today)");
  }

  console.log("=== R6. The ledger fails at the moment of payment (outage): what protects the booking? ===");
  {
    const inner = reservationsNamespace();
    let failConfirm = 0;
    const flaky = {
      idFromName: (n: string) => n,
      get: (id: string) => {
        const stub = (inner as unknown as { get(id: string): { fetch(u: string, i: RequestInit): Promise<Response> } }).get(id);
        return { fetch: async (u: string, i: RequestInit) => {
          if (failConfirm > 0 && String(i?.body ?? "").includes('"confirm"')) { failConfirm--; throw new Error("simulated ledger outage"); }
          return stub.fetch(u, i);
        } };
      },
    } as unknown as DurableObjectNamespace;
    env = { ...env, BOOKING_RESERVATIONS: flaky, BOOKING_RESERVATIONS_MODE: "enforce" };
    const q = await quotedRequest(55);
    const d0 = await detail(q.ref);
    const c = await call("/bespoke-quotes/checkout", { token: q.token });
    assert.equal(c.status, 200, c.text);
    failConfirm = 5;
    pay(c.json.checkoutId);
    await webhook(c.json.checkoutId);
    let d = await detail(q.ref);
    if (d.request.status !== "CONFIRMED") { await call("/bespoke-quotes/payment-status", { token: q.token, checkoutId: c.json.checkoutId }); d = await detail(q.ref); }
    failConfirm = 0;
    assert.equal(d.request.status, "CONFIRMED", "the customer's booking itself is still recorded");
    const day = (await entries()).filter((e) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(e.startMs)) === d0.request.journey.date);
    const stages = day.map((e) => `${e.stage}${e.expiresAtMs ? ` until ${new Date(e.expiresAtMs).toISOString().slice(11, 16)}Z` : ""}`);
    console.log(`    entries that day after the failed confirmation: ${stages.join(", ") || "none"}`);
    const stillHeldOnly = day.length > 0 && day.every((e) => e.stage !== "confirmed");
    if (stillHeldOnly) {
      findings.push(`R6: when the ledger fails at the moment a quotation is paid, the booking is recorded but its time stays only on the checkout hold (${stages.join(", ")}), which on the live site lapses about 45 min after checkout (30-min payment page + 15-min grace; the mock Stripe page here lasts 23 h); nothing retries automatically (the website payment path behaves the same, finalize-paid-checkout.ts). The hourly self-check reports it; only the owner-run recovery restores it.`);
      const req = new Request("https://worker.example/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": "owner-key-123", "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) });
      const rec = await handleReservationsActivation(req, env as never);
      const payRef = d.request.payments[0].paymentReference;
      const after = (await liveFor(payRef)).filter((e) => e.stage === "confirmed");
      console.log(`    owner-run recovery: HTTP ${rec.status}; confirmed entries for the booking afterwards: ${after.length}`);
      findings.push(`R6 (cont.): the owner-run recovery ${after.length ? "restores it (confirmed)" : "does NOT restore it"}.`);
    } else ok("a failed confirmation is still protected");
  }

  console.log(`\n${passed} checks passed. Fictional customers, mock Stripe, no network.`);
  if (findings.length) {
    console.log("\nFINDINGS:");
    for (const f of findings) console.log(`- ${f}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
