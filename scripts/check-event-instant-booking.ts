/**
 * Instant price and online payment on the Down Royal Boxing Day form (owner approval, 22 Dec 2026).
 *
 * Real Worker code from end to end: the website's own calculator, address and road lookup, Smart Availability, the
 * owner's diary, the reservation ledger, the event quotation path and its payment. Made-up map, prices, people and
 * jobs; a mock Stripe API; in-memory storage; a fixed clock. No network, no live data.
 *
 * Run: npx tsx scripts/check-event-instant-booking.ts
 */
const RealDate = Date;
let clock = RealDate.parse("2026-12-22T12:00:00Z");
globalThis.Date = class extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(clock);
    else super(...(a as [string]));
  }
  static now() {
    return clock;
  }
} as DateConstructor;

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { handleBespokeQuoteRoute, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import { finalizeBespokeCheckoutViaSharedPath } from "../workers/addresses/src/bespoke-payment";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { confirmPaid } from "../workers/addresses/src/booking-reservations-wiring";
import { estimateDurationMinutes } from "../shared/smart-conflict";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { INSTANT_VEHICLES, isInstantEventJourney, withSingleDriverJobs } from "../shared/event-instant-booking";
import { INSTANT_EVENTS } from "../workers/addresses/shared/event-instant-booking"; // the copy the server uses
import { RACE_DAY_WAITING_PARAGRAPHS, RACE_DAY_WAITING_TITLE, RACE_DAY_WAITING_VERSION } from "../shared/race-day-waiting";
import { mainQuoteRequestBody, priceWithMainQuoteTool } from "../workers/addresses/src/main-quote-pricing";
import { eventJourneyReference } from "../shared/event-journeys";
import { configureStripe } from "../shared/stripe-payments";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
const EVENT_ID = "tour-down-royal-boxing-day-races-2026-example";
const DAY = "2026-12-26";
const HOME = "12 Example Street, Lisburn BT28 1AA";
const HOTEL = "4 Sample Street, Belfast BT2 7AP";
const POINTS: Array<[RegExp, number, number]> = [
  [/down royal/i, 54.4806, -6.1283], [/belfast/i, 54.594, -5.932], [/lisburn/i, 54.5162, -6.058], [/coleraine/i, 55.1326, -6.6646],
];
let mapDown = false;
const mails: string[] = [];
const mailBodies: string[] = [];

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
let ledger = reservationLedger(RES_NS);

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
  if (url === "https://api.resend.com/emails") {
    const m = JSON.parse(String(init.body ?? "{}")) as { to?: string | string[]; subject?: string };
    mails.push(`${[m.to].flat().join()}|${m.subject}`);
    mailBodies.push(`${(m as { html?: string }).html ?? ""}\n${(m as { text?: string }).text ?? ""}`);
    return Response.json({ id: "re_test" });
  }
  // A made-up map: the road is 1.25 times the straight line.
  if (/^https:\/\/(places|routes|maps)\.googleapis\.com\//.test(url)) {
    if (mapDown) return Response.json({}, { status: 503 });
    const b = typeof init.body === "string" ? (JSON.parse(init.body) as { textQuery?: string; input?: string }) : {};
    const q = b.textQuery ?? b.input ?? new URL(url).searchParams.get("address") ?? "";
    const hit = POINTS.find(([re]) => re.test(q));
    if (!hit) return Response.json({ places: [], results: [], status: "ZERO_RESULTS" });
    return Response.json({ places: [{ id: "x", formattedAddress: q, location: { latitude: hit[1], longitude: hit[2] } }], results: [{ geometry: { location: { lat: hit[1], lng: hit[2] } } }], status: "OK" });
  }
  if (url.includes("/route/v1/driving/")) {
    if (mapDown) return new Response("down", { status: 503 });
    const [a, b] = decodeURIComponent(new URL(url).pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 111 * Math.cos((54.5 * Math.PI) / 180)) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 70 }] });
  }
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
        id: `cs_live_mock_ib${sessionCounter}`,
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
      await new Promise((r) => setTimeout(r, 5));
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
const OWNER_KEY = "owner-key-instant";
const env: BespokeQuoteEnv & Record<string, unknown> = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: namespace(() => new BespokeQuoteCoordinator(fakeState())),
  QUOTE_LEAD_COORDINATOR: namespace(() => new QuoteLeadCoordinator(fakeState())),
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-instant",
  PAYMENT_PROVIDER: "stripe",
  SUMUP_API_KEY: "sumup_mock_never_charged",
  SUMUP_MERCHANT_CODE: "M-TEST",
  STRIPE_SECRET_KEY: "sk_live_mock_never_sent",
  GOOGLE_PLACES_API_KEY: "x",
  RESEND_API_KEY: "re_test_mock",
  BOOKING_RESERVATIONS: RES_NS,
  BOOKING_RESERVATIONS_MODE: "enforce",
  EVENT_INSTANT_BOOKING: "1",
};
configureStripe({ STRIPE_SECRET_KEY: "sk_live_mock_never_sent" });
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: async (_e: unknown, p: { to: string; subject: string }) => {
    mails.push(`${p.to}|${p.subject}`);
    return { sent: true, provider: "resend", resendId: "re_c" };
  },
  sendOwnerEmail: async () => ({ sent: true, provider: "resend", resendId: "re_o" }),
  logPaidBookingCalendar: async () => {
    throw new Error("the airport calendar logger must never be used for an event booking");
  },
  sleep: async () => undefined,
};
let ip = 0;
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.8.${Math.floor(++ip / 250)}.${ip % 250}` };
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
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const quiet = () => undefined;

// ── The made-up business ───────────────────────────────────────────────────────────────────────────
function saveSettings(patch: (s: ReturnType<typeof defaultOwnerPricingSettings>) => void = () => {}) {
  const s = defaultOwnerPricingSettings();
  s.version = 10;
  s.updatedAt = "2026-12-01T09:00:00.000Z";
  s.estate.upliftGbp = 15;
  s.minibus = { ...s.minibus, publicEnabled: true, requestQuote: true };
  s.executive = { ...s.executive, requestQuote: true };
  s.returnDiscount = { rate: 0.05 };
  s.specialDateFares = [{ name: "Boxing Day", enabled: true, start: "2026-12-24T00:00", end: "2026-12-26T23:59", annual: true, direction: "all", venue: "", rate: 1 }];
  patch(s);
  kv.set("owner:pricing-settings", JSON.stringify(s));
  clock += 11 * 60_000; // past the calculator's short-lived copy
}
/** A clean business: no jobs, no blocks, nothing held. */
function fresh() {
  kv.clear();
  sessions.clear();
  idempotency.clear();
  mails.length = 0;
  clock = RealDate.parse("2026-12-22T12:00:00Z") + passed * 3_600_000; // a new hour each time: the rate limits and caches start again
  env.BOOKING_RESERVATIONS = ledgerNamespace();
  ledger = reservationLedger(env.BOOKING_RESERVATIONS as never);
  env.BESPOKE_QUOTE_COORDINATOR = namespace(() => new BespokeQuoteCoordinator(fakeState()));
  env.EVENT_INSTANT_BOOKING = "1";
  mapDown = false;
  saveSettings();
}
let n = 0;
/** A job already booked and paid, as the website saves it. */
async function paidJob(time: string, over: Json = {}) {
  const ref = `pi_test_job${++n}`;
  const b = {
    paymentReference: ref, checkoutId: `cs_test_job${n}`, createdAt: new Date().toISOString(), tripDate: DAY, tripTime: time, pickupLabel: HOTEL, dropoffLabel: HOME,
    pickupLat: 54.594, pickupLng: -5.932, dropoffLat: 54.5162, dropoffLng: -6.058, routeDurationMinutes: 25, vehicle: "Standard Saloon (1–4 passengers)", status: "confirmed", customerName: "Sam Sample", returnJourney: false, passengers: 2, ...over,
  };
  await savePaidBookingRecord(KV, b as never);
  await confirmPaid(env as never, { booking: b as never, checkoutReference: `CK-${ref}`, paymentReference: ref }, quiet);
  return ref;
}
async function ownJourney(time: string, from: [string, number, number], to: [string, number, number]) {
  const r = await handleOwnerSmartJourney(
    new Request("https://w.invalid/owner/smart-journey/journeys", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY },
      body: JSON.stringify({ kind: "external_booking", externalSource: "ots", label: "Sample job", date: DAY, time, from: { label: from[0], lat: from[1], lng: from[2] }, to: { label: to[0], lat: to[1], lng: to[2] }, confirmed: true }),
    }),
    env as never,
  );
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const block = (vehicleScope: string, start = `${DAY}T00:00`, end = "2026-12-27T00:00") => {
  const settings = kv.get("booking:settings");
  const s = settings ? JSON.parse(settings) : {};
  kv.set("booking:settings", JSON.stringify({ ...s, unavailablePeriods: [...(s.unavailablePeriods ?? []), { id: `b${++n}`, label: "Block", startLocal: start, endLocal: end, resource: vehicleScope, mode: "no_availability" }] }));
};

// ── The form ───────────────────────────────────────────────────────────────────────────────────────
const to = (time: string, address = HOME) => ({ to_event: { address, placeId: "", date: DAY, time } });
const from = (time: string, address = HOME) => ({ from_event: { address, placeId: "", date: DAY, time } });
async function price(legs: Json, passengers = 3, eventId = EVENT_ID) {
  const r = await call("/bespoke-quotes/instant-quote", { eventId, passengers, legs });
  assert.equal(r.status, 200, r.text);
  return r.json as Json;
}
const bookBody = (legs: Json, expectedTotalGbp: number, over: Json = {}) => ({
  category: "event", customerName: "Alex Example", customerEmail: `instant-${++n}@example.com`, customerPhone: "07700 900101", passengers: 3,
  eventId: EVENT_ID, eventTitle: "Down Royal Boxing Day Races 2026", eventVenue: "Down Royal Racecourse", eventDate: DAY,
  legs, vehicle: "saloon", expectedTotalGbp, attemptKey: crypto.randomUUID(), termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x", waitingPolicyVersion: RACE_DAY_WAITING_VERSION, ...over,
});
const book = (body: Json) => call("/bespoke-quotes/instant-book", body);
async function payFor(j: Json) {
  pay(j.checkoutId);
  await finalizeBespokeCheckoutViaSharedPath(env, deps as never, j.checkoutId);
  return (await call("/bespoke-quotes/payment-status", { token: j.token, checkoutId: j.checkoutId })).json as Json;
}
const openHolds = async () => (await ledger.list(0, 9e15)).reservations.filter((r) => r.live);

async function main() {
  fresh();
  let saloonThere = 0;
  {
    const q = await price({ ...to("11:00"), ...from("16:30") });
    assert.equal(q.enabled, true);
    assert.equal(q.sevenSeater, null, "the 7-Seater says nothing until the owner blocks it");
    assert.equal(q.quote.mode, "book", JSON.stringify(q));
    const { saloon, estate } = q.quote.fares;
    assert.deepEqual(saloon.legs.map((l: Json) => l.kind), ["to_event", "from_event"]);
    const apart = (f: Json) => f.legs[0].fareGbp + f.legs[1].fareGbp;
    assert.equal(apart(estate) - apart(saloon), 30, "Estate: £15 each way");
    assert.equal(estate.legs[0].fareGbp - saloon.legs[0].fareGbp, 15);
    for (const f of [saloon, estate]) {
      assert.equal(f.totalGbp, Math.round(apart(f) * 0.95), "both ways together: 5% off the two fares");
      assert.deepEqual(f.returnDiscount, { percent: 5, savingGbp: apart(f) - f.totalGbp }, "and the saving is shown");
    }
    saloonThere = saloon.legs[0].fareGbp;
    saveSettings((s) => { s.specialDateFares = []; s.weekend.enabled = s.christmas.enabled = s.night.enabled = s.evening.enabled = false; });
    const ordinary = (await price(to("11:00"))).quote.fares.saloon.totalGbp;
    assert.equal(saloonThere, ordinary * 2, `the website's own festive pricing: ${ordinary} becomes ${saloonThere}`);
    const text = JSON.stringify(q);
    assert.ok(!/surcharge|rate"|version|reason|minutes/i.test(text), "nothing internal is sent to the browser");
    ok("1. both cars are priced by the website's calculator with festive pricing, Estate £15 more each way, and 5% off for booking both ways");
  }

  fresh();
  {
    for (const over of [{ eventId: "tour-other-2026-x" }]) assert.equal((await call("/bespoke-quotes/instant-quote", { passengers: 2, legs: to("11:00"), ...over })).status, 404);
    assert.equal((await price(to("11:00"), 5)).quote, undefined, "5 passengers are never priced as a Saloon or Estate");
    assert.equal((await price({ to_event: { address: HOME, placeId: "", date: "2026-12-27", time: "11:00" } })).quote, undefined, "another day is not priced");
    assert.equal((await price(to("11:00", "Belfast International Airport (BFS)"))).quote.mode, "request", "airports stay a personal quotation");
    mapDown = true;
    assert.equal((await price(to("11:00", "9 Sample Avenue, Lisburn BT28 1AB"))).quote.mode, "request", "no road, no price");
    mapDown = false;
    kv.delete("owner:pricing-settings");
    clock += 11 * 60_000;
    assert.equal((await price(to("11:00"))).quote.mode, "request", "never the built-in prices when the owner's can't be read");
    saveSettings();
    env.BOOKING_RESERVATIONS_MODE = "shadow";
    assert.equal((await price(to("11:00"))).quote.mode, "request", "no online booking unless double bookings are being refused");
    env.BOOKING_RESERVATIONS_MODE = "enforce";
    ledgerDown = true;
    assert.equal((await price(to("11:00"))).quote.mode, "request", "no online booking while the diary can't be read");
    ledgerDown = false;
    ok("2. anything that can't be priced or checked stays a personalised request");
  }

  fresh();
  {
    // Belfast to Lisburn at 10:00, about 25 minutes. The car must then get to the customer.
    await paidJob("10:00");
    const q = (await price({ ...to("10:15"), ...from("16:30") })).quote;
    assert.equal(q.mode, "unavailable");
    const [there, home] = q.legs;
    assert.equal(there.available, false);
    assert.equal(home.available, true, "the collection is still free");
    assert.ok(there.alternatives.length > 0 && there.alternatives.every((t: string) => t > "10:45"), `other times, all clear of the job: ${there.alternatives}`);
    const again = (await price({ ...to(there.alternatives[0]), ...from("16:30") })).quote;
    assert.equal(again.mode, "book", "an offered time can be booked");
    assert.equal(again.fares.saloon.legs[0].fareGbp, saloonThere, "at the full fare");
    fresh();
    await paidJob("16:30");
    const back = (await price({ ...to("11:00"), ...from("16:30") })).quote;
    assert.equal(back.legs[1].available, false);
    assert.ok(back.legs[1].alternatives.length > 0 && back.legs[1].alternatives.every((t: string) => t > "11:00"), "other collection times, after the journey there");
    ok("3. a taken time offers other times, to the races and home, at the full fare");
  }

  fresh();
  {
    // A journey the owner added himself, far away: no overlap with 11:15, but no time to drive back from Coleraine.
    await ownJourney("08:30", ["Belfast", 54.594, -5.932], ["Coleraine", 55.1326, -6.6646]);
    const q = (await price(to("11:15"))).quote;
    assert.equal(q.mode, "unavailable", "the drive back from his last job is counted");
    assert.equal((await price(to("13:30"))).quote.mode, "book");
    fresh();
    await paidJob("10:00", { vehicle: "Business Class (1–4 passengers)" });
    assert.equal((await price(to("10:15"))).quote.mode, "unavailable", "a Business Class job he drives takes his time");
    fresh();
    await paidJob("10:00", { vehicle: "Estate (1–4 passengers)" });
    const e = (await price(to("10:15"))).quote;
    assert.equal(e.mode, "unavailable", "one driver: an Estate job takes both cars' time");
    fresh();
    await paidJob("10:00", { pickupLabel: "Somewhere unknown", dropoffLabel: "Nowhere", pickupLat: undefined, pickupLng: undefined, dropoffLat: undefined, dropoffLng: undefined });
    assert.equal((await price(to("14:00"))).quote.mode, "request", "a job that can't be placed: never told it's free");
    ok("4. Saloon, Estate, Business Class and his own journeys are one diary, with the drives between them");
  }

  fresh();
  {
    // The race traffic: the measured road plus 20 minutes is what is held.
    const p = (await price(to("11:00"))).quote.fares.saloon.totalGbp;
    const b = await book(bookBody(to("11:00"), p));
    assert.equal(b.status, 201, b.text);
    const [h] = await openHolds();
    const road = Math.ceil((Math.hypot((54.5162 - 54.4806) * 111, (-6.058 + 6.1283) * 111 * Math.cos((54.5 * Math.PI) / 180)) * 1.25 * 70) / 60);
    const held = (h!.endMs - h!.startMs) / 60_000 - 60;
    assert.ok(Math.abs(held - road - 30) <= 1, `road ${road} + 20 traffic + 10 waiting held, got ${held}`);
    ok("5. 20 minutes of race traffic and 10 minutes of waiting are held with every racecourse journey");
  }

  fresh();
  {
    // Different addresses each way, Estate, paid: one payment, two journeys.
    const legs = { ...to("11:00"), ...from("16:30", HOTEL) };
    const q = (await price(legs)).quote.fares.estate;
    const body = bookBody(legs, q.totalGbp, { vehicle: "estate" });
    const b = await book(body);
    assert.equal(b.status, 201, b.text);
    assert.match(b.json.paymentUrl, /^https:\/\//);
    assert.equal(sessions.get(b.json.checkoutId)!.amount_total, Math.round(q.totalGbp * 100), "exactly the price shown");
    const before = (await call("/bespoke-quotes/payment-status", { token: b.json.token, checkoutId: b.json.checkoutId })).json;
    assert.equal(before.paidBooking, undefined, "no Google Ads conversion before payment");
    assert.deepEqual(mails, [], "no quotation or acknowledgement email: nothing until it is paid");
    const paid = await payFor(b.json);
    assert.equal(paid.quote.status, "CONFIRMED", JSON.stringify(paid));
    assert.equal(paid.paidBooking.valueGbp, q.totalGbp);
    const again = (await call("/bespoke-quotes/payment-status", { token: b.json.token, checkoutId: b.json.checkoutId })).json;
    assert.match(paid.paidBooking.transactionId, /^MAT-/);
    assert.deepEqual(again.paidBooking, paid.paidBooking, "the same booking reference every time, so Google counts it once");
    const d = await detail(b.json.reference);
    const master: string = d.request.payments[0].paymentReference;
    const one = (await getPaidBookingRecord(KV, master)) as unknown as Json;
    const two = (await getPaidBookingRecord(KV, eventJourneyReference(master, 2))) as unknown as Json;
    assert.deepEqual([one.pickupLabel, one.tripTime, /estate/i.test(one.vehicle)], [HOME, "11:00", true]);
    assert.match(one.dropoffLabel, /Down Royal/);
    assert.match(two.pickupLabel, /Down Royal/);
    assert.deepEqual([two.dropoffLabel, two.tripTime], [HOTEL, "16:30"], "home to the other address");
    assert.equal((await openHolds()).length, 2, "both times stay his");
    assert.equal(mails.filter((m) => m.startsWith(body.customerEmail) && /confirmed/i.test(m)).length, 1, `one confirmation: ${mails}`);
    assert.equal((await price(to("11:15"))).quote.mode, "unavailable", "the next customer sees the time taken");
    ok("6. one payment for the exact price shown makes two journeys, one confirmation and one Google Ads booking");
  }

  fresh();
  {
    const p = (await price(to("11:00"))).quote.fares.saloon.totalGbp;
    const same = bookBody(to("11:00"), p);
    const twice = await Promise.all([book(same), book(same)]);
    assert.deepEqual(twice.map((r) => r.status).sort(), [201, 409], "a double press opens one payment page");
    assert.equal(sessions.size, 1);
    fresh();
    const rivals = await Promise.all([book(bookBody(to("11:00"), p)), book(bookBody(to("11:15"), p)), book(bookBody(to("11:00"), p))]);
    assert.equal(rivals.filter((r) => r.status === 201).length, 1, rivals.map((r) => r.text).join("\n"));
    assert.equal([...sessions.values()].filter((s) => s.status === "open").length, rivals.filter((r) => r.status === 201).length, "nobody is left with a page they could pay for a taken time");
    ok("7. a double press, or several customers at the same moment, can never leave two payable pages");
  }

  fresh();
  {
    const p = (await price(to("11:00"))).quote.fares.saloon.totalGbp;
    const low = await book(bookBody(to("11:00"), p - 20));
    assert.equal(low.status, 409);
    assert.equal(low.json.code, "price_changed");
    assert.equal(low.json.quote.fares.saloon.totalGbp, p, "the right price is shown before they pay");
    assert.equal(sessions.size, 0);
    const first = await book(bookBody(to("11:00"), p));
    assert.equal(first.status, 201);
    const moved = await book(bookBody(to("11:15"), p, { replacesToken: first.json.token }));
    assert.equal(moved.status, 201, moved.text);
    assert.equal(sessions.get(first.json.checkoutId)!.status, "expired", "the first page is closed, so it can't be paid as well");
    assert.equal((await openHolds()).length, 1, "and its time let go");
    await payFor(moved.json);
    const taken = await book(bookBody(to("11:00"), p));
    assert.equal(taken.status, 409);
    assert.equal(taken.json.code, "not_available");
    assert.ok(taken.json.quote.legs[0].alternatives.length > 0);
    ok("8. a changed price or a taken time is caught before payment, and going back to change something replaces the first page");
  }

  fresh();
  {
    block("minibus");
    const q = await price({ ...to("11:00"), ...from("16:30") });
    assert.equal(q.sevenSeater, "7-Seater: No availability left for 26 December");
    assert.equal(q.quote.mode, "book", "the Saloon and Estate are not affected");
    const group = { category: "event", customerName: "Alex Example", customerEmail: "group@example.com", customerPhone: "07700 900101", pickupAddress: HOME, destinationAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW", time: "11:00", passengers: 6, eventTitle: "Races", eventVenue: "Down Royal Racecourse", serviceLegs: ["to_event"], termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x" };
    const refused = await call("/bespoke-quotes/request", { ...group, date: DAY, eventDate: DAY });
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.json.error, /No availability left for 26 December/);
    assert.equal((await call("/bespoke-quotes/request", { ...group, date: "2026-12-28", eventDate: "2026-12-28" })).status, 201, "other days still take 7-Seater requests");
    fresh();
    block("owner");
    assert.equal((await price(to("11:00"))).quote.mode, "unavailable", "his own block closes the Saloon and Estate");
    ok("9. blocking only the 7-Seater for 26 December shows it as full that day and changes nothing else");
  }

  fresh();
  {
    env.EVENT_INSTANT_BOOKING = "0";
    const q = await price(to("11:00"));
    assert.equal(q.enabled, false);
    assert.equal(q.quote, undefined);
    assert.equal((await book(bookBody(to("11:00"), saloonThere))).status, 404);
    assert.equal(sessions.size, 0);
    assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^EVENT_INSTANT_BOOKING = "1"/m, "on for the live Worker (owner go-live, 22 Dec 2026)");
    ok("10. switched off, there is no price and no online booking");
  }

  {
    const bc = [{ tripDate: DAY, vehicle: "Business Class", resource: "executive" }, { tripDate: DAY, vehicle: "7-Seater", resource: "minibus" }];
    assert.deepEqual(withSingleDriverJobs(bc, DAY).map((j) => j.resource), ["owner", "minibus"], "Business Class is his time that day; the 7-Seater is another driver's");
    assert.deepEqual(withSingleDriverJobs(bc, "2026-12-27"), bc, "every other day is unchanged");
    assert.ok(isInstantEventJourney(HOME, "Down Royal Racecourse, Maze", DAY));
    assert.ok(!isInstantEventJourney(HOME, "Down Royal Racecourse, Maze", "2026-12-27") && !isInstantEventJourney(HOME, HOTEL, DAY));
    ok("11. the one-driver rule and the no-discount rule apply to 26 December only");
  }

  fresh();
  {
    // Business Class: requested, priced by the owner, and his time is taken only when the customer pays.
    const ask = async (time: string) => {
      const r = await call("/bespoke-quotes/request", { category: "business_class", serviceType: "corporate", customerName: "Alex Example", customerEmail: `bc-${++n}@example.com`, customerPhone: "07700 900101", pickupAddress: HOTEL, destinationAddress: HOME, date: DAY, time, passengers: 2, termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x" });
      assert.equal(r.status, 201, r.text);
      const q = await owner(r.json.reference, { type: "owner_issue_quote", amountGbp: 150, validityHours: 48 });
      assert.equal(q.status, 200, q.text);
      return decodeURIComponent(q.json.customerLink.split("#t=")[1]);
    };
    const token = await ask("10:00");
    const p = (await price(to("10:15"))).quote;
    assert.equal(p.mode, "book", "a quotation alone holds nothing");
    const ck = await call("/bespoke-quotes/checkout", { token });
    assert.equal(ck.status, 200, ck.text);
    pay(ck.json.checkoutId);
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, ck.json.checkoutId);
    assert.equal((await price(to("10:15"))).quote.mode, "unavailable", "paid: his Saloon and Estate time is taken");
    fresh();
    const second = await ask("10:15");
    await paidJob("10:00");
    const refused = await call("/bespoke-quotes/checkout", { token: second });
    assert.equal(refused.status, 409, "the final check at payment refuses a clash with a Saloon job");
    assert.equal(sessions.size, 0);
    ok("12. Business Class stays a priced request; paying takes the owner's time, after a last check against his other jobs");
  }

  fresh();
  {
    // The waiting policy: on every new booking that was shown it, in the confirmation, and never on an earlier one.
    const p = (await price(to("11:00"))).quote.fares.saloon.totalGbp;
    const old = await book(bookBody(to("11:00"), p, { waitingPolicyVersion: undefined }));
    assert.equal(old.status, 409);
    assert.equal(old.json.code, "page_outdated", "an older copy of the page, without the policy, is refreshed before anyone pays");
    assert.equal(sessions.size, 0);
    mailBodies.length = 0;
    const b = await book(bookBody(to("11:00"), p));
    assert.equal(b.status, 201, b.text);
    await payFor(b.json);
    const d = await detail(b.json.reference);
    assert.deepEqual(d.request.waitingPolicy, { minutes: 10, version: RACE_DAY_WAITING_VERSION }, "kept with the booking");
    const said = (t: string) => mailBodies.some((m) => m.includes(t));
    assert.ok(said(RACE_DAY_WAITING_TITLE) && said(RACE_DAY_WAITING_PARAGRAPHS[1]), "the confirmation email says it");
    const request = (over: Json = {}) => call("/bespoke-quotes/request", { category: "event", customerName: "Sam Sample", customerEmail: `req-${++n}@example.com`, customerPhone: "07700 900102", pickupAddress: HOTEL, destinationAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW", date: DAY, time: "13:00", passengers: 2, eventTitle: "Races", eventVenue: "Down Royal Racecourse", eventDate: DAY, serviceLegs: ["to_event"], termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x", ...over });
    const policyOf = async (r: Json) => (await detail(r.json.reference)).request.waitingPolicy;
    assert.equal((await policyOf(await request({ waitingPolicyVersion: RACE_DAY_WAITING_VERSION })))?.minutes, 10, "a personal quotation from the same page too");
    assert.equal(await policyOf(await request()), undefined, "never on a request made without seeing it");
    assert.equal(await policyOf(await request({ eventVenue: "The SSE Arena, Belfast", waitingPolicyVersion: RACE_DAY_WAITING_VERSION })), undefined, "never on another event");
    ok("13. the 10-minute policy goes with new Down Royal bookings only, is in the confirmation, and is never added to an earlier one");
  }

  fresh();
  {
    // The waiting at his other pickups that day. Belfast to Lisburn, 25 minutes, then about 6 miles to the next customer.
    await paidJob("10:00", { dropoffLabel: HOTEL, dropoffLat: 54.594, dropoffLng: -5.932 });
    const first = async () => {
      for (let m = 10 * 60 + 25; m < 13 * 60; m += 1) {
        const t = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
        if (m % 20 === 0) clock += 3_600_000 / 4;
        if ((await price(to(t, HOTEL))).quote.mode === "book") return m;
      }
      return NaN;
    };
    const earliest = await first();
    // 30 min margin in the reservation ledger either side covers more than waiting + turnaround here; both must hold.
    assert.ok(earliest >= 10 * 60 + 25 + 10 + 10, `the next pickup allows the drive, 10 minutes' waiting and the turnaround: ${earliest}`);
    // Far apart, the driving time decides, and the waiting is on top of it.
    fresh();
    await ownJourney("08:30", ["Belfast", 54.594, -5.932], ["Coleraine", 55.1326, -6.6646]);
    const far = (await price(to("10:30"))).quote;
    assert.equal(far.mode, "unavailable");
    const km = (a: number[], b: number[]) => Math.hypot((a[0]! - b[0]!) * 111, (a[1]! - b[1]!) * 111 * Math.cos((54.5 * Math.PI) / 180));
    const out = estimateDurationMinutes({ pickup: { lat: 54.594, lng: -5.932 }, dropoff: { lat: 55.1326, lng: -6.6646 }, pickupLabel: "Belfast", dropoffLabel: "Coleraine" });
    assert.ok(km([55.1326, -6.6646], [54.5162, -6.058]) > 70, "a long way back");
    for (const t of far.legs[0].alternatives as string[]) {
      const [h, m] = t.split(":").map(Number);
      const gap = h! * 60 + m! - (8 * 60 + 30) - out;
      assert.ok(gap >= 10 + 10 + (km([55.1326, -6.6646], [54.5162, -6.058]) / 1.609 / 40) * 60, `${t} leaves time for the waiting, the drive back and the turnaround (${Math.round(gap)} minutes)`);
      assert.ok(h! * 60 + m! <= 10 * 60 + 30 + 120, "and is not hours after the time asked for");
    }
    // His own personal time has no passenger to wait for; an airport collection keeps its own hour.
    ok("14. his other pickups that day allow 10 minutes' waiting, and every other time offered can really be driven");
  }
  fresh();
  {
    // What each allowance is worth, to the minute, where the drive to the next customer decides (not the ledger's margins).
    const event = INSTANT_EVENTS[0]! as { trafficMinutes: number; waitingMinutes: number };
    const clockOf = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    let asks = 0;
    const free = async (legs: Json) => {
      if (++asks % 100 === 0) clock += 3_600_000;
      return (await price(legs)).quote.mode === "book";
    };
    // The last time he can take someone to the races and still reach Coleraine for 15:00.
    await ownJourney("15:00", ["Coleraine", 55.1326, -6.6646], ["Belfast", 54.594, -5.932]);
    const latest = async () => {
      for (let m = 15 * 60; m > 9 * 60; m -= 1) if (await free(to(clockOf(m)))) return m;
      return NaN;
    };
    const both = await latest();
    event.waitingMinutes = 0;
    const noWait = await latest();
    event.trafficMinutes = 0;
    const neither = await latest();
    event.waitingMinutes = 10;
    event.trafficMinutes = 20;
    assert.deepEqual([noWait - both, neither - noWait], [10, 20], "10 minutes for waiting and, separately, 20 for race traffic");
    const back = (km2: number) => (km2 * 1.25 * 70) / 60;
    assert.ok(15 * 60 - both > 30 + back(60), `and the drive from the racecourse to the next pickup: ${clockOf(both)} for 15:00`);
    // A collection, the same way: the first time he can be at the racecourse after a job far away, whose own pickup also waits.
    fresh();
    await ownJourney("13:00", ["Belfast", 54.594, -5.932], ["Coleraine", 55.1326, -6.6646]);
    const earliest = async () => {
      for (let m = 13 * 60; m < 20 * 60; m += 1) if (await free(from(clockOf(m)))) return m;
      return NaN;
    };
    const withWaiting = await earliest();
    event.waitingMinutes = 0;
    const without = await earliest();
    event.waitingMinutes = 10;
    assert.equal(withWaiting - without, 10, "the job before it waits up to 10 minutes at its own pickup");
    console.log(`    (latest to the races before a 15:00 pickup in Coleraine ${clockOf(both)}; first collection after a 13:00 Belfast to Coleraine job ${clockOf(withWaiting)})`);
    ok("15. the 10 minutes' waiting is on top of the 20 minutes' traffic, with the drive to the next pickup as well");
  }

  {
    // One driver, whichever car: every earlier job, either way, and each time offered instead can really be booked.
    for (const car of ["Standard Saloon (1–4 passengers)", "Estate (1–4 passengers)", "Business Class (1–4 passengers)"]) {
      for (const [legs, leg] of [[to, "to_event"], [from, "from_event"]] as const) {
        fresh();
        await paidJob("15:00", { vehicle: car });
        const q = (await price(legs("15:10"))).quote;
        assert.equal(q.mode, "unavailable", `${car}, ${leg}`);
        const others = q.legs[0].alternatives as string[];
        assert.ok(others.length > 0, `${car}, ${leg}: other times`);
        for (const t of others) assert.equal((await price(legs(t))).quote.mode, "book", `${car}, ${leg}: ${t} can be booked`);
        for (const vehicle of INSTANT_VEHICLES) assert.equal((await book(bookBody(legs("15:10"), 100, { vehicle }))).json.code, "not_available", `${car} then ${vehicle}`);
        assert.equal(sessions.size, 0, "no payment page for a clash");
      }
    }
    // And the other way round: a paid Down Royal Saloon or Estate refuses a Business Class payment for the same time.
    for (const vehicle of INSTANT_VEHICLES) {
      fresh();
      const r = await call("/bespoke-quotes/request", { category: "business_class", serviceType: "corporate", customerName: "Alex Example", customerEmail: `bc-${++n}@example.com`, customerPhone: "07700 900101", pickupAddress: HOTEL, destinationAddress: HOME, date: DAY, time: "11:10", passengers: 2, termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "x" });
      const issued = await owner(r.json.reference, { type: "owner_issue_quote", amountGbp: 150, validityHours: 48 });
      const p = (await price(to("11:00"))).quote.fares[vehicle].totalGbp;
      const b = await book(bookBody(to("11:00"), p, { vehicle }));
      assert.equal(b.status, 201, b.text);
      await payFor(b.json);
      const ck = await call("/bespoke-quotes/checkout", { token: decodeURIComponent(issued.json.customerLink.split("#t=")[1]) });
      assert.equal(ck.status, 409, `${vehicle} booked: Business Class can't be paid for the same time`);
    }
    ok("16. Saloon, Estate and Business Class block each other in both directions, and every time offered instead can be booked");
  }

  fresh();
  {
    // The Estate supplement is whatever the owner's pricing page says, and so is the return discount.
    const both = { ...to("11:00"), ...from("16:30") };
    const sum = (f: Json) => f.legs.reduce((s: number, l: Json) => s + l.fareGbp, 0);
    for (const uplift of [15, 22]) {
      saveSettings((s) => { s.estate.upliftGbp = uplift; });
      const f = (await price(both)).quote.fares;
      assert.equal(sum(f.estate) - sum(f.saloon), uplift * 2, `£${uplift} each way`);
      assert.equal(f.estate.totalGbp, Math.round(sum(f.estate) * 0.95), "the 5% comes off the Estate fare with its supplement");
    }
    // The same price as the homepage calculator gives for the same return, in both cars.
    saveSettings();
    const here = (await price(both)).quote.fares;
    for (const [v, label] of [["saloon", "Standard Saloon (1–4 passengers)"], ["estate", "Estate (1–4 passengers)"]] as const) {
      const q = await priceWithMainQuoteTool(mainQuoteRequestBody({ pickupAddress: HOME, dropoffAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW", returnJourney: true, outboundDate: DAY, outboundTime: "11:00", returnDate: DAY, returnTime: "16:30", passengers: 3, suitcases: 0, vehicleType: label }), env as never);
      assert.ok(q.ok);
      assert.equal(here[v].totalGbp, Math.round(q.amount), `${v}: the homepage's return price`);
    }
    // One way: no discount, and nothing said about one.
    for (const legs of [to("11:00"), from("16:30")]) {
      const f = (await price(legs)).quote.fares.saloon;
      assert.deepEqual([f.totalGbp, f.returnDiscount], [f.legs[0].fareGbp, undefined]);
    }
    // A different address home: still 5% off the two fares, and exactly that is charged, stored and counted.
    const legs = { ...to("11:00"), ...from("16:30", HOTEL) };
    for (const vehicle of INSTANT_VEHICLES) {
      fresh();
      const f = (await price(legs)).quote.fares[vehicle];
      assert.notEqual(f.legs[0].fareGbp, f.legs[1].fareGbp);
      assert.ok(Math.abs(f.totalGbp - sum(f) * 0.95) <= 1 && f.returnDiscount.savingGbp === sum(f) - f.totalGbp, JSON.stringify(f));
      assert.equal((await book(bookBody(legs, sum(f), { vehicle }))).json.code, "price_changed", "the price without the discount is never charged");
      const b = await book(bookBody(legs, f.totalGbp, { vehicle }));
      assert.equal(b.status, 201, b.text);
      assert.equal(sessions.get(b.json.checkoutId)!.amount_total, f.totalGbp * 100, "Stripe");
      const paid = await payFor(b.json);
      assert.equal(paid.paidBooking.valueGbp, f.totalGbp, "Google Ads");
      const r = (await detail(b.json.reference)).request;
      assert.deepEqual([r.payments[0].amountGbp, r.instant.returnDiscountGbp], [f.totalGbp, f.returnDiscount.savingGbp], "the booking");
    }
    // The owner's rate is followed: 0 while a promotional offer pauses it.
    fresh();
    saveSettings((s) => { s.returnDiscount = { rate: 0.1 }; });
    const ten = (await price(both)).quote.fares.saloon;
    assert.deepEqual([ten.totalGbp, ten.returnDiscount.percent], [Math.round(sum(ten) * 0.9), 10]);
    ok("17. both ways together get the website's return discount in either car, whatever the addresses, right through to payment");
  }
  assert.deepEqual(unmocked, [], "nothing left the test");
  console.log(`\n${passed} checks passed`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
