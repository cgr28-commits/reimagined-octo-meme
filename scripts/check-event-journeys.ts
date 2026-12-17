/**
 * Concerts & Events: separate driver jobs for the outbound and return journeys
 * (one master booking, one payment, one job per journey — the Golf Transfers model).
 *
 * Real Worker code end to end: request → owner's manual quotation → Stripe checkout →
 * payment → booking → confirmation, then driver assignment, statuses and cancellation.
 * Everything external is in memory: mock Stripe API, mock email, mock Google Calendar.
 * No network, no real payments, no real emails.
 *
 * Run: npx tsx scripts/check-event-journeys.ts
 */
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { handleBespokeQuoteRoute, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import { finalizeBespokeCheckoutViaSharedPath, finalizeBespokeDirect, runBespokeStripeBackstop } from "../workers/addresses/src/bespoke-payment";
import { bespokeCalendarEventId } from "../workers/addresses/src/bespoke-calendar";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { findTrackingJobsByPaymentReference, getTrackingJob, listTrackingJobsForDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { handleDriverAssignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { configureStripe } from "../shared/stripe-payments";
import { createBespokeQuoteRecord, validateBespokeQuoteRequest } from "../shared/bespoke-quote";
import {
  eventJourneyAfterMidnightNote,
  eventJourneyReference,
  eventJourneysOf,
  isMultiJourneyEvent,
} from "../shared/event-journeys";
import { applyJourneyAction, eventJourneyAllowsReviewRequest, journeyStatusOf, type TrackingJobRecord } from "../shared/tracking";
import worker from "../workers/addresses/src/index";

const read = (rel: string) => readFileSync(rel, "utf8");
const realNow = Date.now();
const isoDate = (daysAhead: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));

const VENUE = "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ";
const HOME = "5 Glen Road, Lisburn BT27 4AA";
const HOTEL = "The Europa Hotel, Great Victoria Street, Belfast BT2 7AP";

// ---------------------------------------------------------------------------
// Fakes: KV, Durable Objects
// ---------------------------------------------------------------------------
const kv = new Map<string, { value: string; metadata?: unknown }>();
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
    if (failPutContaining && key.includes(failPutContaining)) {
      failPutContaining = "";
      throw new Error("simulated storage failure");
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
const BESPOKE_NS = namespace(() => new BespokeQuoteCoordinator(fakeState()));
const LEAD_NS = namespace(() => new QuoteLeadCoordinator(fakeState()));

// ---------------------------------------------------------------------------
// Mock Stripe (checkout sessions, payment intents, refunds), email and calendar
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
const idempotency = new Map<string, string>();
const stripeCalls: string[] = [];
const unmocked: string[] = [];
let routeLookups = 0;
const refunds: Array<{ paymentIntent: string; amount: number }> = [];
const refundedByIntent = new Map<string, number>();
const calendarEvents = new Map<string, Record<string, unknown>>();
let calendarInserts = 0;
let sessionCounter = 0;
let sumUpLookups = 0;

const formValue = (body: string, key: string) => new URLSearchParams(body).get(key);
function pay(id: string): Session {
  const s = sessions.get(id)!;
  s.status = "complete";
  s.payment_status = "paid";
  s.payment_intent = { id: `pi_${id.slice(3)}`, status: "succeeded", created: Math.floor(Date.now() / 1000) };
  return s;
}
function sessionOfIntent(intent: string): Session | undefined {
  return [...sessions.values()].find((s) => s.payment_intent?.id === intent);
}

(globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method ?? "GET").toUpperCase();
  if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test", expires_in: 3600 });
  const cal = /^https:\/\/www\.googleapis\.com\/calendar\/v3\/calendars\/[^/]+\/events(?:\/([^/?]+))?/.exec(url);
  if (cal) {
    const id = cal[1] ? decodeURIComponent(cal[1]) : "";
    if (method === "GET" && id) {
      const ev = calendarEvents.get(id);
      return ev ? Response.json(ev) : new Response("not found", { status: 404 });
    }
    if (method === "PATCH" && id) {
      const ev = calendarEvents.get(id);
      if (!ev) return new Response("not found", { status: 404 });
      calendarEvents.set(id, { ...ev, ...(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>) });
      return Response.json(calendarEvents.get(id));
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { id?: string };
    const newId = String(body.id ?? `google_${calendarEvents.size + 1}`);
    calendarInserts += 1;
    if (calendarEvents.has(newId)) return Response.json({ error: { code: 409 } }, { status: 409 });
    calendarEvents.set(newId, { ...body, status: "confirmed" });
    return Response.json({ ...body, id: newId });
  }
  if (url === "https://api.resend.com/emails" && method === "POST") {
    const payload = JSON.parse(String(init.body ?? "{}")) as { to?: string | string[]; subject?: string; text?: string };
    const to = Array.isArray(payload.to) ? payload.to[0] : String(payload.to ?? "");
    mails.push({ audience: "resend", to: to.replace(/^.*<|>$/g, ""), subject: payload.subject ?? "", body: payload.text ?? "" });
    return Response.json({ id: `re_real_${mails.length}` });
  }
  // Journey times (16 Dec 2026): a booking paid without a road time has its route looked up. Mocked as
  // "not found", so the reservation uses a cautious estimate. Lookups only; counted, never real.
  if (/^https:\/\/(places|routes|maps)\.googleapis\.com\//.test(url)) {
    routeLookups += 1;
    return Response.json({}, { status: 404 });
  }
  if (url.includes("api.sumup.com")) {
    // Legacy lookups in the shared refund code: SumUp knows nothing about a Stripe payment.
    sumUpLookups += 1;
    if (method !== "GET") unmocked.push(`${method} ${url}`);
    return new Response(JSON.stringify({ error_code: "NOT_FOUND" }), { status: 404 });
  }
  if (!url.startsWith("https://api.stripe.com/v1")) {
    unmocked.push(`${method} ${url}`);
    return new Response(JSON.stringify({ error: "blocked in test" }), { status: 599 });
  }
  const path = url.slice("https://api.stripe.com/v1".length).split("?")[0];
  stripeCalls.push(`${method} ${path}`);
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : "";
  if (method === "POST" && path === "/checkout/sessions") {
    const key = headers.get("Idempotency-Key") ?? "";
    let session = key && idempotency.has(key) ? sessions.get(idempotency.get(key)!)! : undefined;
    if (!session) {
      sessionCounter += 1;
      session = {
        id: `cs_test_ev${sessionCounter}`,
        object: "checkout.session",
        status: "open",
        payment_status: "unpaid",
        amount_total: Number(formValue(body, "line_items[0][price_data][unit_amount]")),
        currency: "gbp",
        client_reference_id: formValue(body, "client_reference_id") ?? "",
        created: Math.floor(Date.now() / 1000),
        expires_at: Math.floor(Date.now() / 1000) + 23 * 3600,
        client_secret: `secret_${sessionCounter}`,
        metadata: {
          checkout_reference: formValue(body, "metadata[checkout_reference]") ?? "",
          bespoke_reference: formValue(body, "metadata[bespoke_reference]") ?? "",
        },
        payment_intent: null,
      };
      sessions.set(session.id, session);
      if (key) idempotency.set(key, session.id);
    }
    return Response.json(session);
  }
  if (method === "GET" && path === "/checkout/sessions") {
    const q = new URL(url).searchParams;
    const since = Number(q.get("created[gte]") ?? 0);
    const data = [...sessions.values()].filter((x) => (!q.get("status") || x.status === q.get("status")) && x.created >= since);
    return Response.json({ object: "list", data, has_more: false });
  }
  const get = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
  if (method === "GET" && get) {
    const s = sessions.get(get[1]);
    return s ? Response.json(s) : Response.json({ error: { message: "No such session" } }, { status: 404 });
  }
  const intent = /^\/payment_intents\/([^/]+)$/.exec(path);
  if (method === "GET" && intent) {
    const s = sessionOfIntent(intent[1]);
    if (!s) return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
    return Response.json({
      id: intent[1],
      status: "succeeded",
      amount: s.amount_total,
      amount_received: s.amount_total,
      amount_capturable: 0,
      currency: "gbp",
      created: s.created,
      latest_charge: { id: `ch_${intent[1].slice(3)}`, amount_refunded: refundedByIntent.get(intent[1]) ?? 0 },
    });
  }
  if (method === "POST" && path === "/refunds") {
    const pi = formValue(body, "payment_intent") ?? "";
    const s = sessionOfIntent(pi);
    if (!s) return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
    const already = refundedByIntent.get(pi) ?? 0;
    const amount = Number(formValue(body, "amount") ?? s.amount_total - already);
    if (amount <= 0 || already + amount > s.amount_total) return Response.json({ error: { message: "Refund exceeds the charge" } }, { status: 400 });
    refundedByIntent.set(pi, already + amount);
    refunds.push({ paymentIntent: pi, amount });
    return Response.json({ id: `re_${refunds.length}`, amount, currency: "gbp", status: "succeeded" });
  }
  unmocked.push(`${method} stripe ${path}`);
  return Response.json({ error: { message: `unmocked ${method} ${path}` } }, { status: 400 });
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Environment and helpers
// ---------------------------------------------------------------------------
const WEBHOOK_SECRET = "whsec_event_journeys_test";
const OWNER_KEY = "owner-key-event-journeys";
const env: BespokeQuoteEnv & Record<string, unknown> = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: BESPOKE_NS,
  QUOTE_LEAD_COORDINATOR: LEAD_NS,
  BESPOKE_QUOTES_ENABLED: "1",
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: OWNER_KEY,
  DRIVER_ACCESS_KEY: "driver-key-event-journeys",
  DRIVER_ROSTER: "Colin,Alex,Sam",
  PAYMENT_PROVIDER: "stripe",
  // The shared refund code still requires the legacy SumUp settings to be present (as on the
  // live Worker). Nothing is ever sent to SumUp for a Stripe payment: asserted at the end.
  SUMUP_API_KEY: "sumup_mock_never_charged",
  SUMUP_MERCHANT_CODE: "M-TEST",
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
configureStripe({ STRIPE_SECRET_KEY: "sk_live_mock_never_sent" });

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
    throw new Error("the airport calendar logger must never be used for an event booking");
  },
  sleep: async () => undefined,
};

let ip = 0;
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string; useEnv?: typeof env } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.9.${Math.floor(++ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = OWNER_KEY;
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    opts.useEnv ?? env,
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
  return call("/owner/bespoke-quotes/action", { reference: ref, expectedVersion: d.request.version, idempotencyKey: `k-ev-${++keyCounter}-xx`, action }, { owner: true });
}

let customerCounter = 0;
function eventBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  customerCounter += 1;
  return {
    category: "event",
    customerName: "Erin Concertgoer",
    customerEmail: `event-journey-${customerCounter}@example.com`,
    customerPhone: "07700 900456",
    pickupAddress: HOME,
    destinationAddress: VENUE,
    date: isoDate(40),
    time: "18:30",
    passengers: 3,
    eventTitle: "Example Arena Concert",
    eventDate: isoDate(40),
    eventVenue: "The SSE Arena, Belfast",
    serviceLegs: ["to_event", "from_event"],
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...over,
  };
}

/** Request → owner's manual quotation → checkout started. Returns everything the checks need. */
async function quotedAndStarted(body: Record<string, unknown>, amountGbp: number) {
  const req = await call("/bespoke-quotes/request", body);
  assert.ok([200, 201].includes(req.status), req.text);
  const ref: string = req.json.reference;
  const q = await owner(ref, { type: "owner_issue_quote", amountGbp, validityHours: 48 });
  assert.equal(q.status, 200, q.text);
  const token = decodeURIComponent(q.json.customerLink.split("#t=")[1]);
  const ck = await call("/bespoke-quotes/checkout", { token });
  assert.equal(ck.status, 200, ck.text);
  return { ref, token, checkoutId: ck.json.checkoutId as string, email: String(body.customerEmail) };
}

function signedStripeEvent(sessionId: string) {
  const livemode = String(env.STRIPE_SECRET_KEY ?? "").startsWith("sk_live_");
  const payload = JSON.stringify({ id: `evt_${sessionId}_${Math.random()}`, type: "checkout.session.completed", livemode, data: { object: { id: sessionId, object: "checkout.session" } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${payload}`).digest("hex");
  return new Request("https://worker.example/payments/stripe-webhook", { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${sig}` }, body: payload });
}
const webhook = (sessionId: string) => worker.fetch(signedStripeEvent(sessionId), env as never, { waitUntil() {}, passThroughOnException() {} } as never);

const jobsOf = (ref: string) => findTrackingJobsByPaymentReference(KV, ref);
const confirmationsTo = (email: string) => mails.filter((m) => m.to === email && /Booking confirmed/.test(m.subject)).length;
const countStripe = (prefix: string) => stripeCalls.filter((c) => c.startsWith(prefix)).length;

// ---------------------------------------------------------------------------
async function main() {
  console.log("=== 1. Journeys of a request: one job per leg, after-midnight on the next day ===");
  {
    const now = new Date();
    const base = eventBody();
    const parse = (over: Record<string, unknown>) => {
      const r = validateBespokeQuoteRequest({ ...base, ...over }, now);
      assert.ok(r.ok, JSON.stringify(r));
      return createBespokeQuoteRecord({ reference: "MATNI-BQ-270101-TESTAA", request: r.value, fingerprint: "f".repeat(64), now });
    };
    const d0 = isoDate(40);
    const d1 = isoDate(41);
    // Different return route, collected after midnight.
    const different = parse({ returnJourney: true, returnDate: d1, returnTime: "00:45", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL });
    const j = eventJourneysOf(different);
    assert.equal(j.length, 2);
    assert.deepEqual([j[0].pickup, j[0].destination, j[0].date, j[0].time], [HOME, VENUE, d0, "18:30"]);
    assert.deepEqual([j[1].pickup, j[1].destination, j[1].date, j[1].time], [VENUE, HOTEL, d1, "00:45"], "the return keeps its own route, date and time");
    assert.equal(j[1].laterDay, true);
    assert.match(eventJourneyAfterMidnightNote(j[1]), /^After midnight — early hours of /);
    assert.equal(eventJourneyAfterMidnightNote(j[0]), "");
    assert.equal(j[0].label, "To the event");
    assert.equal(j[1].label, "Collection from the event");
    assert.equal(isMultiJourneyEvent(different), true);
    // Ordinary return: the outward journey reversed, still its own journey.
    const reverse = parse({ returnJourney: true, returnDate: d0, returnTime: "23:15", returnPickupAddress: VENUE, returnDestinationAddress: HOME });
    assert.equal(reverse.journey.returnLeg, undefined, "an exact reverse stores no extra route");
    const r = eventJourneysOf(reverse);
    assert.deepEqual([r[1].pickup, r[1].destination, r[1].date, r[1].time, r[1].laterDay], [VENUE, HOME, d0, "23:15", false]);
    // One way: one journey, so the existing single-booking path is used.
    const single = parse({ returnJourney: false, serviceLegs: ["to_event"] });
    assert.equal(eventJourneysOf(single).length, 1);
    assert.equal(isMultiJourneyEvent(single), false);
    // Collection only (venue → home after midnight): one journey, dated as entered.
    const collectOnly = parse({ returnJourney: false, serviceLegs: ["from_event"], pickupAddress: VENUE, destinationAddress: HOME, date: d1, time: "00:30" });
    assert.equal(eventJourneysOf(collectOnly)[0].label, "Collection from the event");
    assert.equal(eventJourneysOf(collectOnly)[0].date, d1);
    // Golf and Business Class never use this model.
    assert.equal(eventJourneysOf({ ...different, category: "business_class" }).length, 0);
    assert.equal(eventJourneysOf({ ...different, golf: {} as never }).length, 0);
    assert.equal(eventJourneyReference("pi_abc", 1), "pi_abc");
    assert.equal(eventJourneyReference("pi_abc", 2), "pi_abc-J02");
    // A return before the outward journey is refused at the door.
    const bad = validateBespokeQuoteRequest({ ...base, returnJourney: true, returnDate: d0, returnTime: "00:45", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL }, now);
    assert.equal(bad.ok, false, "a 00:45 collection must be dated the next day, not before the outward journey");
  }

  console.log("=== 2. One request → one manual quotation → one payment → master booking + one job per journey ===");
  const d0 = isoDate(40);
  const dNext = isoDate(41);
  const a = await quotedAndStarted(
    eventBody({ returnJourney: true, returnDate: dNext, returnTime: "00:45", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL }),
    185,
  );
  assert.equal((await detail(a.ref)).request.status, "PAYMENT_STARTED");
  assert.equal(sessions.get(a.checkoutId)!.amount_total, 18500, "the owner's agreed price, from the quotation");
  assert.equal(sessions.size, 1);
  pay(a.checkoutId);
  const mailsBefore = mails.length;
  // Browser return, webhook and a recovery run all at once.
  await Promise.all([
    call("/bespoke-quotes/payment-status", { token: a.token, checkoutId: a.checkoutId }),
    finalizeBespokeCheckoutViaSharedPath(env, deps as never, a.checkoutId),
    finalizeBespokeDirect(env, deps as never, a.checkoutId),
  ]);
  let da = await detail(a.ref);
  if (da.request.status !== "CONFIRMED") {
    await call("/bespoke-quotes/payment-status", { token: a.token, checkoutId: a.checkoutId });
    da = await detail(a.ref);
  }
  assert.equal(da.request.status, "CONFIRMED");
  assert.equal(da.request.payments.length, 1, "one payment");
  assert.equal(da.request.payments[0].amountGbp, 185);
  const master: string = da.request.payments[0].paymentReference;
  const childRef = eventJourneyReference(master, 2);
  const paidMaster = (await getPaidBookingRecord(KV, master))!;
  const paidChild = (await getPaidBookingRecord(KV, childRef))!;
  assert.ok(paidMaster && paidChild, "a booking record for each journey");
  assert.equal(paidMaster.amount, 185, "the whole payment is on the master booking");
  assert.equal(paidChild.amount, 0, "the second journey holds no money (revenue counted once)");
  assert.equal(paidChild.onlineAmountPaid, 0);
  assert.equal(paidChild.amountPaidLabel, `Included in ${paidMaster.customerReference}`);
  assert.ok(paidMaster.customerReference, "one MAT customer reference");
  assert.equal(paidChild.customerReference, undefined, "the journey job has no customer reference of its own");
  assert.equal(da.request.bookingReference, paidMaster.customerReference);
  assert.deepEqual([paidMaster.eventJourneyNumber, paidMaster.eventJourneyCount, paidMaster.eventMasterPaymentReference], [1, 2, undefined]);
  assert.deepEqual([paidChild.eventJourneyNumber, paidChild.eventJourneyCount, paidChild.eventMasterPaymentReference], [2, 2, master]);
  assert.equal(paidMaster.golfJourneyNumber, undefined, "never marked as a golf booking");
  assert.equal(paidChild.golfMasterPaymentReference, undefined);
  for (const p of [paidMaster, paidChild]) {
    assert.equal(p.bookingType, "bespoke");
    assert.equal(p.bespokeQuoteReference, a.ref);
    assert.equal(p.returnJourney, false, "each journey is its own job, never an automatic reverse return");
    assert.equal(p.isAirportTrip, false);
  }
  assert.deepEqual([paidMaster.pickupLabel, paidMaster.dropoffLabel, paidMaster.tripDate, paidMaster.tripTime], [HOME, VENUE, d0, "18:30"]);
  assert.deepEqual([paidChild.pickupLabel, paidChild.dropoffLabel, paidChild.tripDate, paidChild.tripTime], [VENUE, HOTEL, dNext, "00:45"]);
  assert.match(paidMaster.tripLabel, /journey 1 of 2 \(to the event\)/);
  assert.match(paidChild.tripLabel, /journey 2 of 2 \(collection from the event\)/);
  assert.match(paidMaster.notes ?? "", /2 journeys, each its own driver job, paid in full on this booking/);
  assert.match(paidMaster.notes ?? "", /J2 Collection from the event: .*Europa Hotel/);
  assert.match(paidChild.notes ?? "", /Paid in full on MAT-/);
  assert.match(paidChild.notes ?? "", /Do not refund here/);

  // Exactly one driver job per journey.
  const [jobsMaster, jobsChild] = [await jobsOf(master), await jobsOf(childRef)];
  assert.equal(jobsMaster.length, 1, "one job for the outbound journey");
  assert.equal(jobsChild.length, 1, "one job for the return journey");
  assert.notEqual(jobsMaster[0].token, jobsChild[0].token);
  assert.deepEqual(jobsMaster[0].eventJourney, { masterPaymentReference: master, number: 1, of: 2 });
  assert.deepEqual(jobsChild[0].eventJourney, { masterPaymentReference: master, number: 2, of: 2 });
  assert.equal(jobsMaster[0].pairedToken, undefined, "not a paired outbound/return pair: separate jobs");
  assert.equal(jobsChild[0].pairedToken, undefined);
  assert.deepEqual([jobsChild[0].pickupLabel, jobsChild[0].dropoffLabel], [VENUE, HOTEL]);

  // One confirmation, one owner alert.
  const newMails = mails.slice(mailsBefore);
  assert.equal(confirmationsTo(a.email), 1, "one confirmation email");
  assert.equal(newMails.filter((m) => /Paid and confirmed/.test(m.subject)).length, 1, "one owner alert");
  assert.equal(refunds.length, 0);

  console.log("=== 3. After-midnight collection: on the next day in Jobs, the driver's list and the calendar ===");
  assert.equal(jobsChild[0].tripDate, dNext);
  assert.equal(jobsChild[0].tripTime, "00:45");
  assert.equal(jobsChild[0].pickupAt, `${dNext}T00:45`, "pickup instant is on the day after the event");
  const dayOf = await listTrackingJobsForDate(KV, d0);
  const dayAfter = await listTrackingJobsForDate(KV, dNext);
  assert.ok(dayOf.some((x) => x.token === jobsMaster[0].token), "outbound job is listed on the event day");
  assert.ok(!dayOf.some((x) => x.token === jobsChild[0].token), "the after-midnight collection is NOT listed on the event day");
  assert.ok(dayAfter.some((x) => x.token === jobsChild[0].token), "the after-midnight collection is listed on the next day");
  assert.ok(!dayAfter.some((x) => x.token === jobsMaster[0].token));
  const calIdOut = await bespokeCalendarEventId(String(env.GOOGLE_CALENDAR_ID), master, "outbound");
  const calIdRet = await bespokeCalendarEventId(String(env.GOOGLE_CALENDAR_ID), childRef, "outbound");
  assert.deepEqual(paidMaster.calendarEventIds, [calIdOut]);
  assert.deepEqual(paidChild.calendarEventIds, [calIdRet]);
  assert.equal(calendarEvents.size, 2, "one calendar entry per journey");
  const startOf = (id: string) => String((calendarEvents.get(id) as { start: { dateTime: string } }).start.dateTime);
  assert.ok(startOf(calIdOut).startsWith(`${d0}T18:30`));
  assert.ok(startOf(calIdRet).startsWith(`${dNext}T00:45`), "calendar entry for the collection is on the next day at 00:45");
  assert.equal((calendarEvents.get(calIdRet) as { start: { timeZone: string } }).start.timeZone, "Europe/London");
  assert.equal(String((calendarEvents.get(calIdRet) as { location: string }).location), VENUE, "the collection entry starts at the venue");
  assert.equal(jobsMaster[0].calendarEventId, calIdOut);
  assert.equal(jobsChild[0].calendarEventId, calIdRet);
  assert.equal(da.calendar.eventIds.length, 2, "the owner view reports both calendar entries");

  console.log("=== 4. Repeats change nothing: no duplicate booking, payment, job, calendar entry or email ===");
  {
    const snapshot = { kv: kv.size, mails: mails.length, inserts: calendarInserts, sessions: sessions.size };
    await webhook(a.checkoutId);
    await webhook(a.checkoutId);
    await Promise.all([
      finalizeBespokeCheckoutViaSharedPath(env, deps as never, a.checkoutId),
      finalizeBespokeDirect(env, deps as never, a.checkoutId),
      call("/bespoke-quotes/payment-status", { token: a.token, checkoutId: a.checkoutId }),
      call("/bespoke-quotes/payment-status", { token: a.token, checkoutId: a.checkoutId }),
    ]);
    const again = await detail(a.ref);
    assert.equal(again.request.payments.length, 1, "still one payment");
    assert.equal(again.request.status, "CONFIRMED");
    assert.equal((await jobsOf(master)).length, 1);
    assert.equal((await jobsOf(childRef)).length, 1);
    assert.equal(await getPaidBookingRecord(KV, eventJourneyReference(master, 3)), null, "no third journey appears");
    assert.equal(calendarEvents.size, 2, "still two calendar entries");
    assert.equal(calendarInserts, snapshot.inserts, "no further calendar inserts");
    assert.equal(mails.length, snapshot.mails, "no further emails");
    assert.equal(confirmationsTo(a.email), 1);
    assert.equal(sessions.size, snapshot.sessions);
    assert.equal((await call("/bespoke-quotes/checkout", { token: a.token })).json.code, "already_paid", "the quotation cannot be paid twice");
    assert.equal(countStripe("POST /checkout/sessions"), 1, "one Stripe checkout was ever created for this quotation");
    assert.equal((await getPaidBookingRecord(KV, master))!.amount, 185);
  }

  console.log("=== 5. Storage failure half-way: stays PAID, nothing confirmed early, retry completes exactly once ===");
  {
    const b = await quotedAndStarted(
      eventBody({ returnJourney: true, returnDate: dNext, returnTime: "01:10", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL }),
      140,
    );
    pay(b.checkoutId);
    const bMaster = `pi_${b.checkoutId.slice(3)}`;
    // The second journey's booking record cannot be written on the first attempt.
    failPutContaining = `booking:ref:${bMaster}-J02`;
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, b.checkoutId).catch(() => undefined);
    let db = await detail(b.ref);
    assert.equal(db.request.status, "PAID", "never CONFIRMED while a journey job is missing");
    assert.equal(db.request.payments.length, 1, "the payment itself is recorded once");
    assert.equal(confirmationsTo(b.email), 0, "no confirmation before every journey has its job");
    assert.equal(mails.filter((m) => /booking not yet created/.test(m.subject) && m.subject.includes(b.ref)).length, 1, "the owner is told once");
    // Owner presses "Retry booking" (or the next sweep runs).
    const retry = await owner(b.ref, { type: "retry_booking" });
    assert.equal(retry.status, 200, retry.text);
    db = await detail(b.ref);
    assert.equal(db.request.status, "CONFIRMED");
    assert.equal(db.request.payments.length, 1);
    assert.equal((await jobsOf(bMaster)).length, 1, "the first journey's job was not created twice");
    assert.equal((await jobsOf(`${bMaster}-J02`)).length, 1);
    assert.equal((await getPaidBookingRecord(KV, bMaster))!.amount, 140);
    assert.equal((await getPaidBookingRecord(KV, `${bMaster}-J02`))!.amount, 0);
    assert.equal(confirmationsTo(b.email), 1, "one confirmation after the retry");
    assert.equal(db.eventJobs.length, 2);
    assert.ok(db.eventJobs.every((x: { jobCreated: boolean }) => x.jobCreated));
  }

  console.log("=== 5b. Scheduled recovery of a paid-but-unbooked Events request, with Events switched OFF (rollback) ===");
  {
    const c = await quotedAndStarted(
      eventBody({ returnJourney: true, returnDate: dNext, returnTime: "01:25", returnPickupAddress: VENUE, returnDestinationAddress: HOTEL }),
      150,
    );
    pay(c.checkoutId);
    const cMaster = `pi_${c.checkoutId.slice(3)}`;
    failPutContaining = `booking:ref:${cMaster}-J02`;
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, c.checkoutId).catch(() => undefined);
    let dc = await detail(c.ref);
    assert.equal(dc.request.status, "PAID", "simulated: paid but the second driver job was never created");
    assert.equal(confirmationsTo(c.email), 0);
    const insertsBefore = calendarInserts;

    // Rollback: Events switched OFF. New Events requests stop; everything already paid carries on.
    const eventsFlag = env.EVENT_REQUESTS_ENABLED;
    env.EVENT_REQUESTS_ENABLED = "0";
    const refused = await call("/bespoke-quotes/request", eventBody({}));
    assert.equal(refused.status, 404, "with Events off, a NEW Events request is refused");
    // The dashboard still shows the paid request, its journeys and its jobs.
    dc = await detail(c.ref);
    assert.equal(dc.request.status, "PAID");
    assert.equal(dc.eventJobs.length, 2, "the paid booking and its journeys stay visible with Events off");
    assert.equal(dc.eventJobs.filter((x: { jobCreated: boolean }) => x.jobCreated).length, 1, "only the first journey's job exists so far");
    // The customer's quotation page can still be read.
    const view = await call("/bespoke-quotes/view", { token: c.token });
    assert.equal(view.status, 200, "the customer's quotation page still works with Events off");

    // The scheduled Stripe check finds the paid session and finishes the booking.
    const run = await runBespokeStripeBackstop(env as never, deps as never);
    assert.equal(run.complete, true, JSON.stringify(run));
    dc = await detail(c.ref);
    assert.equal(dc.request.status, "CONFIRMED", "the scheduled check completed the booking");
    assert.equal(dc.request.payments.length, 1, "still one payment");
    assert.equal((await jobsOf(cMaster)).length, 1, "journey 1's job was not created twice");
    assert.equal((await jobsOf(`${cMaster}-J02`)).length, 1, "journey 2's job was created");
    assert.ok(dc.eventJobs.every((x: { jobCreated: boolean }) => x.jobCreated));
    assert.equal(confirmationsTo(c.email), 1, "exactly one confirmation email");
    assert.ok(calendarInserts - insertsBefore <= 2, `no duplicate calendar entries (${calendarInserts - insertsBefore} added)`);
    // Running it again changes nothing.
    const snap = { mails: mails.length, inserts: calendarInserts };
    await runBespokeStripeBackstop(env as never, deps as never);
    await runBespokeStripeBackstop(env as never, deps as never);
    dc = await detail(c.ref);
    assert.equal(dc.request.payments.length, 1);
    assert.equal((await jobsOf(cMaster)).length + (await jobsOf(`${cMaster}-J02`)).length, 2, "still exactly two jobs");
    assert.equal(mails.length, snap.mails, "no further emails");
    assert.equal(calendarInserts, snap.inserts, "no further calendar entries");
    // The owner's manual Retry on the finished booking is also harmless.
    const again = await owner(c.ref, { type: "retry_booking" });
    assert.ok([200, 409].includes(again.status));
    assert.equal(confirmationsTo(c.email), 1);
    env.EVENT_REQUESTS_ENABLED = eventsFlag;
  }

  console.log("=== 6. Each journey is assigned and progressed on its own ===");
  {
    const assign = async (token: string, driverFirstName: string) => {
      const res = await handleDriverAssignRequest(
        new Request("https://worker.example/driver/assign", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token, driverFirstName }) }),
        env as never,
        null,
      );
      assert.equal(res.status, 200, await res.clone().text());
    };
    const outToken = jobsMaster[0].token;
    const retToken = jobsChild[0].token;
    await assign(outToken, "Alex");
    let out = (await getTrackingJob(KV, outToken))!;
    let ret = (await getTrackingJob(KV, retToken))!;
    assert.equal(out.assignedDriverName, "Alex");
    assert.equal(ret.assignedDriverName, undefined, "assigning the outbound journey does not assign the return");
    await assign(retToken, "Sam");
    out = (await getTrackingJob(KV, outToken))!;
    ret = (await getTrackingJob(KV, retToken))!;
    assert.equal(out.assignedDriverName, "Alex", "a different driver on the return leaves the outbound driver alone");
    assert.equal(ret.assignedDriverName, "Sam");
    // The outbound journey runs to completion; the return has not started.
    let progressed: TrackingJobRecord = out;
    for (const action of ["start_tracking", "arrived_pickup", "start_journey", "arrived_destination", "complete_journey"] as const) {
      const step = applyJourneyAction(progressed, action);
      assert.ok(step.ok, `outbound: ${action}`);
      if (step.ok) progressed = step.job;
    }
    await saveTrackingJob(KV, progressed);
    out = (await getTrackingJob(KV, outToken))!;
    ret = (await getTrackingJob(KV, retToken))!;
    assert.equal(journeyStatusOf(out), "completed");
    assert.equal(journeyStatusOf(ret), "idle", "completing the outbound journey leaves the return journey untouched");
    assert.equal(ret.assignedDriverName, "Sam");
    // Owner view: one line per journey with its own driver and status.
    const view = await detail(a.ref);
    assert.equal(view.eventJobs.length, 2);
    const [v1, v2] = view.eventJobs;
    assert.deepEqual([v1.number, v1.of, v1.driverName, v1.journeyStatus, v1.date, v1.time], [1, 2, "Alex", "completed", d0, "18:30"]);
    assert.deepEqual([v2.number, v2.of, v2.driverName, v2.journeyStatus, v2.date, v2.time], [2, 2, "Sam", "idle", dNext, "00:45"]);
    assert.equal(v2.reference, childRef);
    assert.ok(v1.inCalendar && v2.inCalendar);
    // One review request per booking: only after the final journey.
    assert.equal(eventJourneyAllowsReviewRequest(out), false, "no review request after journey 1 of 2");
    assert.equal(eventJourneyAllowsReviewRequest(ret), true, "the final journey may ask for the review");
    assert.equal(eventJourneyAllowsReviewRequest({}), true, "ordinary bookings are unaffected");
    assert.match(read("workers/addresses/src/review-request-handlers.ts"), /if \(!eventJourneyAllowsReviewRequest\(job\)\) \{\s*return "not_eligible";/);
  }

  console.log("=== 7. Cancelling: the journey job cannot be refunded alone; the main booking closes both, one refund ===");
  {
    const refundOptions = (paymentReference: string, idempotencyKey: string) => ({
      paymentReference,
      cancelBooking: true,
      refundFullRemaining: true,
      actionKind: "cancel_full_refund" as const,
      reasonCategory: "other" as const,
      ownerNotes: "Customer cancelled",
      idempotencyKey,
      confirmOwnerKey: OWNER_KEY,
      initiatedBy: "owner" as const,
    });
    // (a) The journey job holds no money: refused, nothing changes.
    const refused = await processBookingRefundOrCancel(env as never, refundOptions(childRef, "ev-cancel-child-1") as never);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /journey 2 of an event booking and holds no payment/);
    assert.equal(refunds.length, 0, "no money moved");
    assert.equal((await getPaidBookingRecord(KV, childRef))!.operationalStatus, "confirmed");
    assert.equal((await getTrackingJob(KV, jobsChild[0].token))!.refundedAt, undefined);

    // (b) Cancel and refund the main booking: both journeys close, one refund of the one payment.
    const mailsBeforeCancel = mails.length;
    const done = await processBookingRefundOrCancel(env as never, refundOptions(master, "ev-cancel-master-1") as never);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(refunds, [{ paymentIntent: master, amount: 18500 }], "exactly one refund, of the full agreed amount");
    const m2 = (await getPaidBookingRecord(KV, master))!;
    const c2 = (await getPaidBookingRecord(KV, childRef))!;
    assert.equal(m2.operationalStatus, "cancelled");
    assert.equal(m2.amountRefunded, 185);
    assert.equal(c2.operationalStatus, "cancelled", "the return journey record is closed with the main booking");
    assert.equal(c2.amountRefunded ?? 0, 0, "no refund is ever recorded against the journey job");
    assert.equal((c2.refundHistory ?? []).length, 1, "audit entry on the journey job");
    assert.equal(c2.refundHistory![0].refundAmount, 0);
    assert.equal(c2.refundHistory![0].actionKind, "cancel_no_refund");
    const retAfter = (await getTrackingJob(KV, jobsChild[0].token))!;
    assert.ok(retAfter.refundedAt, "the return driver job is closed");
    assert.equal(journeyStatusOf(retAfter), "completed");
    assert.equal(retAfter.assignedDriverName, "Sam", "its driver assignment stays on record");
    assert.ok((await getTrackingJob(KV, jobsMaster[0].token))!.refundedAt, "the outbound driver job is closed");
    assert.equal((calendarEvents.get(calIdOut) as { status: string }).status, "cancelled");
    assert.equal((calendarEvents.get(calIdRet) as { status: string }).status, "cancelled", "the return calendar entry is cancelled too");
    const cancelMails = mails.slice(mailsBeforeCancel).filter((m) => m.to === a.email);
    assert.equal(cancelMails.length, 1, "one cancellation email to the customer (for the booking, not one per journey)");
    assert.match(cancelMails[0].body, /Example Arena Concert — all 2 journeys \(outbound and return\)/, "the email says both journeys are cancelled");
    assert.doesNotMatch(cancelMails[0].body, /journey 1 of 2/);
    assert.match(cancelMails[0].body, /A refund of £185\.00 has been issued/);

    // (c) Repeats: same request again, and a fresh request → no second refund, nothing reopened.
    await processBookingRefundOrCancel(env as never, refundOptions(master, "ev-cancel-master-1") as never);
    const second = await processBookingRefundOrCancel(env as never, refundOptions(master, "ev-cancel-master-2") as never);
    assert.equal(refunds.length, 1, "still exactly one refund");
    assert.equal(second.ok, false);
    assert.match(second.error ?? "", /Nothing left to refund/);
    assert.equal(((await getPaidBookingRecord(KV, childRef))!.refundHistory ?? []).length, 1, "the journey job is not closed twice");
    assert.equal(mails.slice(mailsBeforeCancel).filter((m) => m.to === a.email).length, 1, "no second cancellation email");
  }

  console.log("=== 8. Ordinary return (same route back): also two separate jobs ===");
  {
    const c = await quotedAndStarted(eventBody({ returnJourney: true, returnDate: d0, returnTime: "23:15", returnPickupAddress: VENUE, returnDestinationAddress: HOME }), 120);
    pay(c.checkoutId);
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, c.checkoutId);
    const dc = await detail(c.ref);
    assert.equal(dc.request.status, "CONFIRMED");
    const cMaster = dc.request.payments[0].paymentReference as string;
    const [m, ch] = [await getPaidBookingRecord(KV, cMaster), await getPaidBookingRecord(KV, `${cMaster}-J02`)];
    assert.deepEqual([ch!.pickupLabel, ch!.dropoffLabel, ch!.tripDate, ch!.tripTime], [VENUE, HOME, d0, "23:15"]);
    assert.equal(m!.returnJourney, false);
    assert.equal((await jobsOf(cMaster)).length, 1);
    assert.equal((await jobsOf(`${cMaster}-J02`)).length, 1);
    assert.equal(dc.eventJobs.length, 2);
  }

  console.log("=== 9. One-way event booking: the existing single booking, unchanged ===");
  {
    const s = await quotedAndStarted(eventBody({ returnJourney: false, serviceLegs: ["to_event"] }), 60);
    pay(s.checkoutId);
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, s.checkoutId);
    const ds = await detail(s.ref);
    assert.equal(ds.request.status, "CONFIRMED");
    const sMaster = ds.request.payments[0].paymentReference as string;
    const rec = (await getPaidBookingRecord(KV, sMaster))!;
    assert.equal(rec.eventJourneyNumber, undefined, "a single journey is an ordinary single booking");
    assert.equal(await getPaidBookingRecord(KV, `${sMaster}-J02`), null);
    assert.equal((await jobsOf(sMaster)).length, 1);
    assert.equal((await jobsOf(sMaster))[0].eventJourney, undefined);
    assert.equal(ds.eventJobs, undefined);
    assert.match(rec.tripLabel, /^Event Transfer — Example Arena Concert$/);
  }

  console.log("=== 10. Business Class with a return: the existing booking model, untouched ===");
  {
    const bcBody = {
      ...eventBody({ returnJourney: true, returnDate: isoDate(42), returnTime: "17:00" }),
      category: "business_class",
      serviceType: "corporate",
      serviceLegs: undefined,
      eventTitle: undefined,
      eventDate: undefined,
      eventVenue: undefined,
    };
    const bc = await quotedAndStarted(bcBody, 300);
    pay(bc.checkoutId);
    await finalizeBespokeCheckoutViaSharedPath(env, deps as never, bc.checkoutId);
    const dbc = await detail(bc.ref);
    assert.equal(dbc.request.status, "CONFIRMED");
    const bcMaster = dbc.request.payments[0].paymentReference as string;
    const rec = (await getPaidBookingRecord(KV, bcMaster))!;
    assert.equal(rec.returnJourney, true, "Business Class keeps its return on the one booking");
    assert.equal(rec.eventJourneyNumber, undefined);
    assert.equal(await getPaidBookingRecord(KV, `${bcMaster}-J02`), null, "no journey job records for Business Class");
    const legs = await jobsOf(bcMaster);
    assert.deepEqual(legs.map((x) => x.journeyLeg).sort(), ["outbound", "return"], "paired outbound and return jobs, exactly as before");
    assert.ok(legs.every((x) => !x.eventJourney));
    assert.equal(dbc.eventJobs, undefined);
  }

  console.log("=== 11. Events switch: Events can be off while Business Class stays on ===");
  {
    const off = { ...env, EVENT_REQUESTS_ENABLED: "0" };
    const refusedEvent = await call("/bespoke-quotes/request", eventBody(), { useEnv: off });
    assert.equal(refusedEvent.status, 404, "event requests are refused while the Events switch is off");
    const bcOk = await call(
      "/bespoke-quotes/request",
      { ...eventBody(), category: "business_class", serviceType: "corporate", serviceLegs: undefined, eventTitle: undefined, eventDate: undefined, eventVenue: undefined },
      { useEnv: off },
    );
    assert.ok([200, 201].includes(bcOk.status), "Business Class requests are unaffected by the Events switch");
    const on = { ...env, EVENT_REQUESTS_ENABLED: "1" };
    assert.ok([200, 201].includes((await call("/bespoke-quotes/request", eventBody(), { useEnv: on })).status));
    // Existing event quotations stay readable and payable to the owner whatever the switch says.
    const existing = await call(`/owner/bespoke-quotes/detail?reference=${a.ref}`, undefined, { owner: true, method: "GET", useEnv: off });
    assert.equal(existing.status, 200);
  }

  console.log("=== 12. Source guards ===");
  {
    {
      // Paid-but-not-booked Events requests are finished by the scheduled Stripe check, for Events only.
      const pay = read("workers/addresses/src/bespoke-payment.ts");
      assert.ok(/record\.status === "PAID" && record\.category === "event" && !record\.golf[\s\S]{0,120}completeBespokeBooking/.test(pay), "the scheduled Stripe check retries unbooked paid Events requests, and only those");
      const panel = read("src/components/OwnerEventJourneys.tsx");
      assert.ok(/retry_booking/.test(panel) && /data-owner-event-booking-pending/.test(panel), "the dashboard shows an unbooked paid Events request with a retry button");
    }
    const journeys = read("workers/addresses/src/event-journeys.ts");
    const cancel = read("workers/addresses/src/event-journey-cancel.ts");
    for (const src of [journeys, cancel]) {
      assert.ok(
        !/from "\.\.\/shared\/(stripe-payments|sumup-checkout)"|from "\.\/payment-provider"|api\.stripe\.com|api\.sumup\.com|issueBookingRefund|refundStripePayment/.test(src),
        "journey job code never talks to a payment provider",
      );
      assert.ok(!/sendOnce|trySend|sendCentralEmail/.test(src), "journey job code sends no email");
      assert.ok(!/golfJourney|golfMaster/.test(src), "event journeys never reuse golf markers");
    }
    const golf = read("workers/addresses/src/golf-booking.ts");
    assert.ok(!/eventJourney|event-journeys/.test(golf), "golf booking code is untouched by event journeys");
    const refund = read("workers/addresses/src/refund-handlers.ts");
    assert.match(refund, /if \(isEventJourneyChild\(record\)\) \{/);
    assert.match(refund, /closeCancelledEventJourneys\(env, record,/);
    const payment = read("workers/addresses/src/bespoke-payment.ts");
    assert.match(payment, /record\.status === "PAID" && record\.golf\) \{[\s\S]+?\} else if \(record\.status === "PAID" && isMultiJourneyEvent\(record\)\) \{/, "golf first, then multi-journey events, then the existing single path");

    // The shared Event & Business Class panel is pinned by the golf isolation guard. The Events
    // project adds exactly one hook to it: an import and one element. Everything else lives in
    // OwnerEventJourneys.tsx, which is read-only and renders nothing for golf or Business Class.
    const panel = read("src/components/OwnerBespokeRequestsPanel.tsx");
    assert.deepEqual(
      panel
        .split("\n")
        .filter((line) => line.includes("OwnerEventJourneys"))
        .map((line) => line.trim()),
      ['import OwnerEventJourneys from "@/components/OwnerEventJourneys";', "<OwnerEventJourneys ownerKey={ownerKey} request={r} />"],
      "the shared panel carries the one hook and nothing else from the Events project",
    );
    assert.ok(!/eventJourney|eventJobs|serviceLegs|returnLeg/.test(panel), "no event journey logic inside the shared panel");
    const journeysView = read("src/components/OwnerEventJourneys.tsx");
    assert.match(journeysView, /const isEvent = request\.category === "event" && !request\.golf;/);
    assert.match(journeysView, /if \(!isEvent\) return null;/, "golf and Business Class requests render nothing here");
    assert.ok(!/method: "POST"|ownerBespokeAction|assignDriver/.test(journeysView), "the journey view never assigns drivers; that is done in Jobs");
    assert.equal((journeysView.match(/postOwnerBespokeAction\(/g) ?? []).length, 1, "the only action the journey view can post is one");
    assert.ok(/action: \{ type: "retry_booking" \}/.test(journeysView), "and that action is the safe, idempotent Retry booking");

    // The sandbox journey (one real Stripe TEST booking on the isolated preview) keeps its safety rules:
    // preview Worker only, Stripe test keys only, started by hand only, preview secrets only.
    const journey = read("scripts/preview-sandbox-journey.mjs");
    assert.match(journey, /const PREVIEW_WORKER = \/\^https:\\\/\\\/reimagined-octo-meme-bespoke-preview\\\.\[a-z0-9-\]\+\\\.workers\\\.dev\$\//, "only the isolated preview Worker");
    assert.match(journey, /need\(PREVIEW_WORKER\.test\(WORKER\)/);
    assert.match(journey, /p\.paymentProvider === "stripe-test"/, "refuses to start unless the Worker is in Stripe test mode");
    assert.match(journey, /\/\^cs_test_\[A-Za-z0-9\]\+\$\/\.test\(checkoutId\)/, "test checkout sessions only");
    assert.match(journey, /publishableKeyIsTest === true/, "the card page must be handed a test publishable key before anything is typed");
    assert.match(journey, /number: "4242424242424242"/, "Stripe's published test card is the only card");
    assert.ok(!/sk_live_|pk_live_|rk_live_/.test(journey), "no live key format anywhere in the journey");
    assert.ok(!/console\.log\([^)]*(OWNER_KEY|TESTER|STRIPE_KEY|token)\b/.test(journey), "no secret, address or token is printed");
    const workflow = read(".github/workflows/deploy-bespoke-preview.yml");
    const job = workflow.slice(workflow.indexOf("\n  sandbox-journey:"), workflow.indexOf("\n  # Diagnose-only"));
    assert.ok(job.length > 500, "the sandbox journey job exists");
    assert.match(job, /github\.event_name == 'workflow_dispatch' &&\s+\(inputs\.sandbox_journey == true \|\| inputs\.journey_only == true\)/, "started by hand only");
    assert.deepEqual([...job.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort(), ["BESPOKE_PREVIEW_OWNER_KEY", "BESPOKE_PREVIEW_STRIPE_SECRET_KEY", "BESPOKE_PREVIEW_TESTER_EMAIL"], "preview secrets only: no live key, no Cloudflare token");
    assert.ok(!/environment:/.test(job), "the journey asks for no protected environment (branch protection is untouched)");
    assert.ok(!/wrangler|upload-artifact|pages deploy/.test(job), "the journey deploys and uploads nothing");
    assert.match(workflow, /sandbox_journey:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/, "off unless asked for");
  }

  assert.deepEqual(unmocked, [], `unexpected external calls: ${unmocked.join(", ")}`);
  void sumUpLookups; // read-only legacy lookups are allowed; any SumUp write would be in `unmocked`
  void routeLookups; // read-only route lookups (mocked) for bookings paid without a road time
  console.log(`\nAll event journey checks passed. (${sessions.size} mock Stripe sessions, ${refunds.length} mock refund, ${calendarEvents.size} mock calendar entries, ${mails.length} captured emails — nothing real was sent or charged)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
