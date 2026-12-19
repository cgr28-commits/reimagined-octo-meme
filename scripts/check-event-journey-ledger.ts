/**
 * Booking protection: every journey of a Concerts & Events booking holds the owner's time under its own booking
 * reference (independent audit 18 Dec 2026, G-b; fixed 19 Dec 2026). The checkout held the to-the-event journey
 * and the collection as one booking, and the payment confirmed both under the main booking. But the main booking
 * record holds journey 1 only and the collection is its own booking ("-J02"), so the recovery pass released the
 * collection's time as "left at an old time", nothing ever recorded "-J02", and a rival could book the collection.
 *
 * Now each checkout hold is confirmed for its own journey (journey 1 under the main booking, the collection under
 * "-J02"), every journey is checked as golf journeys are, recovery covers every journey, and cancelling the
 * booking releases them all.
 *
 * Real Worker code (request → owner's quotation → Stripe checkout → payment → booking), mock Stripe API, real
 * reservation ledger class, in-memory KV. Fictional customers; no network.
 *
 * Run: npx tsx scripts/check-event-journey-ledger.ts
 */
import assert from "node:assert/strict";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { handleBespokeQuoteRoute, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import { finalizeBespokeCheckoutViaSharedPath } from "../workers/addresses/src/bespoke-payment";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { markForReconcile, reconcilePending, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { eventJourneyReference } from "../shared/event-journeys";
import { configureStripe } from "../shared/stripe-payments";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
const realNow = Date.now();
const isoDate = (daysAhead: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));
const VENUE = "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ";
const HOME = "5 Glen Road, Lisburn BT27 4AA";

// ── Fakes: KV, Durable Objects ─────────────────────────────────────────────────────────────────────
const kv = new Map<string, string>();
const KV = {
  async get(key: string, type?: unknown) {
    const value = kv.get(key) ?? null;
    const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
    return value !== null && json ? JSON.parse(value) : value;
  },
  async getWithMetadata(key: string, type?: unknown) {
    return { value: await KV.get(key, type), metadata: null };
  },
  async put(key: string, value: string) {
    kv.set(key, value);
  },
  async delete(key: string) {
    kv.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number } = {}) {
    const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    const limit = opts.limit ?? 1000;
    return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit, cursor: "" };
  },
} as unknown as KVNamespace;
function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    storage: {
      async get<T>(key: string) {
        const v = data.get(key);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(key: string, value: unknown) {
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
let ledgerDown = false;
function ledgerNamespace() {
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
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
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
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ledgerDown) throw new Error("simulated ledger outage");
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
}
const RES_NS = ledgerNamespace();
const ledger = reservationLedger(RES_NS);

// ── Mock Stripe (checkout sessions, payment intents, refunds) and email ────────────────────────────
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
const sessions = new Map<string, Session>();
const idempotency = new Map<string, string>();
const refundedByIntent = new Map<string, number>();
const unmocked: string[] = [];
let sessionCounter = 0;
const formValue = (body: string, key: string) => new URLSearchParams(body).get(key);
function pay(id: string) {
  const s = sessions.get(id)!;
  s.status = "complete";
  s.payment_status = "paid";
  s.payment_intent = { id: `pi_${id.slice(3)}`, status: "succeeded", created: Math.floor(Date.now() / 1000) };
}
(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method ?? "GET").toUpperCase();
  if (url === "https://api.resend.com/emails") return Response.json({ id: "re_test" });
  if (/^https:\/\/(places|routes|maps)\.googleapis\.com\//.test(url)) return Response.json({}, { status: 404 });
  if (url.includes("api.sumup.com")) return new Response(JSON.stringify({ error_code: "NOT_FOUND" }), { status: 404 });
  if (!url.startsWith("https://api.stripe.com/v1")) {
    unmocked.push(`${method} ${url}`);
    return new Response(JSON.stringify({ error: "blocked in test" }), { status: 599 });
  }
  const path = url.slice("https://api.stripe.com/v1".length).split("?")[0];
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : "";
  if (method === "POST" && path === "/checkout/sessions") {
    const key = headers.get("Idempotency-Key") ?? "";
    let session = key && idempotency.has(key) ? sessions.get(idempotency.get(key)!)! : undefined;
    if (!session) {
      sessionCounter += 1;
      session = {
        id: `cs_test_evl${sessionCounter}`,
        object: "checkout.session",
        status: "open",
        payment_status: "unpaid",
        amount_total: Number(formValue(body, "line_items[0][price_data][unit_amount]")),
        currency: "gbp",
        client_reference_id: formValue(body, "client_reference_id") ?? "",
        created: Math.floor(Date.now() / 1000),
        expires_at: Number(formValue(body, "expires_at") ?? Math.floor(Date.now() / 1000) + 23 * 3600),
        client_secret: `secret_${sessionCounter}`,
        metadata: { checkout_reference: formValue(body, "metadata[checkout_reference]") ?? "", bespoke_reference: formValue(body, "metadata[bespoke_reference]") ?? "" },
        payment_intent: null,
      };
      sessions.set(session.id, session);
      if (key) idempotency.set(key, session.id);
    }
    return Response.json(session);
  }
  const expire = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
  if (method === "POST" && expire) {
    const s = sessions.get(expire[1]);
    if (!s || s.status !== "open") return Response.json({ error: { message: "Only open sessions can be expired" } }, { status: 400 });
    s.status = "expired";
    return Response.json(s);
  }
  if (method === "GET" && path === "/checkout/sessions") {
    const q = new URL(url).searchParams;
    const since = Number(q.get("created[gte]") ?? 0);
    return Response.json({ object: "list", data: [...sessions.values()].filter((x) => (!q.get("status") || x.status === q.get("status")) && x.created >= since), has_more: false });
  }
  const get = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
  if (method === "GET" && get) {
    const s = sessions.get(get[1]);
    return s ? Response.json(s) : Response.json({ error: { message: "No such session" } }, { status: 404 });
  }
  const intent = /^\/payment_intents\/([^/]+)$/.exec(path);
  if (method === "GET" && intent) {
    const s = [...sessions.values()].find((x) => x.payment_intent?.id === intent[1]);
    if (!s) return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
    return Response.json({ id: intent[1], status: "succeeded", amount: s.amount_total, amount_received: s.amount_total, amount_capturable: 0, currency: "gbp", created: s.created, latest_charge: { id: `ch_${intent[1].slice(3)}`, amount_refunded: refundedByIntent.get(intent[1]) ?? 0 } });
  }
  if (method === "POST" && path === "/refunds") {
    const pi = formValue(body, "payment_intent") ?? "";
    const s = [...sessions.values()].find((x) => x.payment_intent?.id === pi);
    if (!s) return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
    const amount = Number(formValue(body, "amount") ?? s.amount_total);
    refundedByIntent.set(pi, (refundedByIntent.get(pi) ?? 0) + amount);
    return Response.json({ id: `re_${pi}`, amount, currency: "gbp", status: "succeeded" });
  }
  unmocked.push(`${method} stripe ${path}`);
  return Response.json({ error: { message: `unmocked ${method} ${path}` } }, { status: 400 });
}) as typeof fetch;

// ── Environment and helpers ────────────────────────────────────────────────────────────────────────
const OWNER_KEY = "owner-key-event-ledger";
const env: BespokeQuoteEnv & Record<string, unknown> = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: namespace(() => new BespokeQuoteCoordinator(fakeState())),
  QUOTE_LEAD_COORDINATOR: namespace(() => new QuoteLeadCoordinator(fakeState())),
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-event-ledger",
  PAYMENT_PROVIDER: "stripe",
  SUMUP_API_KEY: "sumup_mock_never_charged",
  SUMUP_MERCHANT_CODE: "M-TEST",
  STRIPE_SECRET_KEY: "sk_live_mock_never_sent",
  GOOGLE_PLACES_API_KEY: "x",
  RESEND_API_KEY: "re_test_mock",
  BOOKING_RESERVATIONS: RES_NS,
  BOOKING_RESERVATIONS_MODE: "enforce",
};
configureStripe({ STRIPE_SECRET_KEY: "sk_live_mock_never_sent" });
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: async () => ({ sent: true, provider: "resend", resendId: "re_c" }),
  sendOwnerEmail: async () => ({ sent: true, provider: "resend", resendId: "re_o" }),
  logPaidBookingCalendar: async () => {
    throw new Error("the airport calendar logger must never be used for an event booking");
  },
  sleep: async () => undefined,
};
let ip = 0;
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.7.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = OWNER_KEY;
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    env,
    "https://www.myairporttaxini.co.uk",
    deps as never,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
const detail = async (ref: string) => (await call(`/owner/bespoke-quotes/detail?reference=${ref}`, undefined, { owner: true, method: "GET" })).json;
let keyCounter = 0;
async function owner(ref: string, action: Record<string, unknown>) {
  const d = await detail(ref);
  return call("/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-evl-${++keyCounter}-xx`, action }, { owner: true });
}
let customerCounter = 0;
function eventBody(day: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  customerCounter += 1;
  return {
    category: "event",
    customerName: "Erin Concertgoer",
    customerEmail: `event-ledger-${customerCounter}@example.com`,
    customerPhone: "07700 900456",
    pickupAddress: HOME,
    destinationAddress: VENUE,
    date: isoDate(day),
    time: "18:30",
    passengers: 3,
    eventTitle: "Example Arena Concert",
    eventDate: isoDate(day),
    eventVenue: "The SSE Arena, Belfast",
    serviceLegs: ["to_event", "from_event"],
    returnJourney: true,
    returnDate: isoDate(day),
    returnTime: "23:15",
    returnPickupAddress: VENUE,
    returnDestinationAddress: HOME,
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...over,
  };
}
/** Request → owner's quotation → the customer starts checkout (the time is held) → pays → booking confirmed. */
async function paidEvent(day: number) {
  const req = await call("/bespoke-quotes/request", eventBody(day));
  assert.ok([200, 201].includes(req.status), req.text);
  const ref: string = req.json.reference;
  const q = await owner(ref, { type: "owner_issue_quote", amountGbp: 160, validityHours: 48 });
  assert.equal(q.status, 200, q.text);
  const token = decodeURIComponent(q.json.customerLink.split("#t=")[1]);
  const ck = await call("/bespoke-quotes/checkout", { token });
  assert.equal(ck.status, 200, ck.text);
  const checkoutId = ck.json.checkoutId as string;
  const held = (await ledger.list(0, 9e15)).reservations.filter((r) => r.stage === "held" && r.idempotencyKey.startsWith("chk:"));
  pay(checkoutId);
  await finalizeBespokeCheckoutViaSharedPath(env, deps as never, checkoutId);
  let d = await detail(ref);
  if (d.request.status !== "CONFIRMED") {
    await call("/bespoke-quotes/payment-status", { token, checkoutId });
    d = await detail(ref);
  }
  assert.equal(d.request.status, "CONFIRMED");
  const master: string = d.request.payments[0].paymentReference;
  return { ref, token, checkoutId, master, child: eventJourneyReference(master, 2), heldAtCheckout: held.length };
}
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
const live = async (ref: string) => (await ledger.list(0, 9e15)).reservations.filter((r) => r.paymentReference === ref && r.stage !== "released" && r.stage !== "invalidated");
const quiet = () => undefined;
async function rival(day: number, time: string) {
  const r = await reserveForCheckout(
    env as never,
    { booking: { paymentReference: "x", tripDate: isoDate(day), tripTime: time, pickupLabel: "Belfast BT1 1AA", dropoffLabel: "Bangor BT20 3AA", routeDurationMinutes: 25, vehicle: "Standard Saloon (1–4 passengers)" } as never, reference: `CK-R-${Math.random().toString(36).slice(2, 9)}`, channel: "website" },
    quiet,
  );
  return r.ok;
}

async function main() {
  // ── 1. Paid: each journey under its own booking reference, adopted from the checkout's holds ─────────
  const a = await paidEvent(40);
  {
    assert.equal(a.heldAtCheckout, 2, "the checkout held both journeys before payment");
    const j1 = await live(a.master);
    const j2 = await live(a.child);
    assert.deepEqual(j1.map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "18:30"]], "journey 1 under the main booking");
    assert.deepEqual(j2.map((r) => [r.stage, hhmm(r.startMs + 30 * 60_000)]), [["confirmed", "23:15"]], "the collection under its own booking (-J02)");
    assert.ok([...j1, ...j2].every((r) => r.conflict === null), "nothing flagged: the holds were adopted, not duplicated");
    assert.ok(j1[0].idempotencyKey.startsWith("chk:") && j2[0].idempotencyKey.startsWith("chk:"), "the checkout's own holds became the bookings' entries");
    const allLive = (await ledger.list(0, 9e15)).reservations.filter((r) => r.stage !== "released" && r.stage !== "invalidated");
    assert.equal(allLive.length, 2, "exactly two reservations for two journeys");
    const child = (await getPaidBookingRecord(KV, a.child))!;
    const childEntry = j2[0];
    assert.ok(childEntry.startMs <= Date.parse(`${child.tripDate}T00:00:00Z`) + 86_400_000 * 2, "the collection's entry is on its booking's day");
    assert.equal(await rival(40, "23:30"), false, "a rival for the collection time is refused");
    ok("1. a paid two-journey event holds journey 1 under the main booking and the collection under -J02 (the checkout's holds adopted, nothing duplicated)");
  }

  // ── 2. Recovery of the main booking leaves the collection protected ─────────────────────────────────
  {
    await markForReconcile(env as never, a.master);
    assert.equal(await reconcilePending(env as never, Date.now(), quiet), true);
    assert.equal((await live(a.child)).length, 1, "the collection is still held");
    assert.equal((await live(a.master)).length, 1);
    assert.equal(await rival(40, "23:30"), false, "a rival for the collection is still refused after the recovery pass");
    ok("2. the recovery pass over the main booking keeps the collection's time protected");
  }

  // ── 3. Paid while the ledger is down: recovery protects every journey ───────────────────────────────
  {
    const req = await call("/bespoke-quotes/request", eventBody(42));
    const ref: string = req.json.reference;
    const q = await owner(ref, { type: "owner_issue_quote", amountGbp: 170, validityHours: 48 });
    const token = decodeURIComponent(q.json.customerLink.split("#t=")[1]);
    const ck = await call("/bespoke-quotes/checkout", { token });
    assert.equal(ck.status, 200, ck.text);
    pay(ck.json.checkoutId);
    ledgerDown = true;
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, ck.json.checkoutId);
    let d = await detail(ref);
    if (d.request.status !== "CONFIRMED") {
      await call("/bespoke-quotes/payment-status", { token, checkoutId: ck.json.checkoutId });
      d = await detail(ref);
    }
    assert.equal(d.request.status, "CONFIRMED", "the booking never depends on the ledger");
    ledgerDown = false;
    const master: string = d.request.payments[0].paymentReference;
    const child = eventJourneyReference(master, 2);
    assert.equal(await reconcilePending(env as never, Date.now(), quiet), true, "the recovery pass completes");
    assert.equal((await live(master)).length, 1, "journey 1 protected after recovery");
    assert.equal((await live(child)).length, 1, "the collection protected after recovery");
    assert.equal(await rival(42, "23:30"), false, "a rival for the collection is refused");
    ok("3. an event paid while the ledger is unreachable has every journey protected by the recovery pass");
  }

  // ── 4. Cancelling the booking releases every journey ────────────────────────────────────────────────
  {
    const done = await processBookingRefundOrCancel(env as never, {
      paymentReference: a.master,
      cancelBooking: true,
      refundFullRemaining: true,
      actionKind: "cancel_full_refund",
      reasonCategory: "other",
      ownerNotes: "Customer cancelled",
      idempotencyKey: "evl-cancel-1",
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner",
    } as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((await live(a.master)).length, 0, "journey 1 released");
    assert.equal((await live(a.child)).length, 0, "the collection released");
    assert.equal(await rival(40, "23:30"), true, "the collection's time is free again");
    ok("4. cancelling the event booking releases every journey's time");
  }

  assert.deepEqual(unmocked, [], `no unexpected network calls: ${unmocked.join(", ")}`);
  console.log(`\nAll event-journey protection checks passed (${passed}). Fictional customers; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
