/**
 * In-memory stand-ins for the unsuccessful-pickup checks and screenshots: KV, D1 (real SQLite),
 * Durable Object refund lock, Stripe test payments, Google diary and the Email Centre list.
 * Any other network address is refused, so nothing here can reach the live site or a customer.
 */
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { configureStripe } from "../workers/addresses/shared/stripe-payments";
import type { D1Like, D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { RefundCoordinator } from "../workers/addresses/src/refund-coordinator";
import { reindexTrackingJobDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";

export const OWNER = "isolated-owner-key";
/** Switches the tests flip, and what the fakes saw. */
export const fake = { stripeFails: false, stripeUnreachable: false, stripeLosesReply: false, sentEmails: [] as Array<{ to: string; subject: string }>, calendarFails: false, calendarPatches: 0, coordinatorCalls: 0, stripeRefunds: [] as Array<{ pi: string; amount: number }>, outbound: [] as string[], emails: [] as Array<Record<string, unknown>> };

export const kvData = new Map<string, string>();
const kvMeta = new Map<string, unknown>();
export const KV = {
  async get(k: string, t?: unknown) { const v = kvData.get(k); if (v == null) return null; return t === "json" || (t as { type?: string })?.type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string, o?: { metadata?: unknown }) { kvData.set(k, v); kvMeta.set(k, o?.metadata); },
  async delete(k: string) { kvData.delete(k); },
  async list(o?: { prefix?: string }) { return { keys: [...kvData.keys()].filter((k) => !o?.prefix || k.startsWith(o.prefix)).map((name) => ({ name, metadata: kvMeta.get(name) })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;

export const sqlite = new DatabaseSync(":memory:");
for (const f of readdirSync("workers/addresses/migrations/driver-db").sort()) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${f}`, "utf8"));
function make(sql: string, values: unknown[] = []): D1PreparedLike & { _run(): unknown } {
  return {
    bind: (...v: unknown[]) => make(sql, v),
    first: async <T>() => (sqlite.prepare(sql).get(...(values as never[])) as T) ?? null,
    all: async <T>() => ({ results: sqlite.prepare(sql).all(...(values as never[])) as T[] }),
    run: async () => sqlite.prepare(sql).run(...(values as never[])),
    _run: () => sqlite.prepare(sql).run(...(values as never[])),
  };
}
export const DB: D1Like = {
  prepare: (sql) => make(sql),
  batch: async (list) => {
    sqlite.exec("BEGIN");
    try { const out = list.map((s) => (s as ReturnType<typeof make>)._run()); sqlite.exec("COMMIT"); return out; }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  },
};

function settleTimed(pi: Pi) {
  for (const r of pi.list ?? []) {
    if (!pi.timed || Date.now() / 1000 - r.created < 10) continue;
    if (pi.timed === "pending" && r.status === "pending") r.status = "succeeded";
    if (pi.timed === "fail" && r.status === "succeeded") { r.status = "failed"; r.failure_reason = "expired_or_canceled_card"; pi.refunded -= r.amount; }
  }
}
type Pi = { amount: number; refunded: number; disputed?: boolean; revolut?: boolean; list?: FakeRefund[]; /** Like Stripe's test cards: refunds start pending then succeed, or succeed then fail. */ timed?: "pending" | "fail" };
/** later: what the refund turns into when Stripe is next asked (fails or succeeds afterwards). */
export type FakeRefund = { id: string; amount: number; status: string; created: number; failure_reason?: string };
const stripeKeys = new Map<string, Record<string, unknown>>();
export const stripe = new Map<string, Pi>();
/** Google's PATCH: nested objects merge and null removes a field. */
function mergePatch(target: Record<string, any>, patch: Record<string, any>) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (typeof v === "object" && !Array.isArray(v)) mergePatch((target[k] ??= {}), v);
    else target[k] = v;
  }
}
export const calendarEvents = new Map<string, Record<string, unknown>>();
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = init.method ?? "GET";
  if (fake.stripeUnreachable && url.startsWith("https://api.stripe.com/")) throw new TypeError("network down");
  if (url.startsWith("https://api.stripe.com/v1/refunds?")) {
    const id = new URL(url).searchParams.get("payment_intent")!;
    const pi = stripe.get(id)!;
    settleTimed(pi);
    const list = (pi.list ??= []);
    // Tests make a refund "in Stripe itself" by raising the total.
    const extra = pi.refunded - list.filter((r) => r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    if (extra > 0) list.unshift({ id: `re_ext${id}${list.length}`, amount: extra, status: "succeeded", created: Math.floor(Date.now() / 1000) });
    return Response.json({ object: "list", data: list });
  }
  if (url.startsWith("https://api.stripe.com/v1/refunds")) {
    // As Stripe does: the same key returns the first answer and never refunds again.
    const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
    if (key && stripeKeys.has(key)) return Response.json(stripeKeys.get(key));
    const form = new URLSearchParams(String(init.body));
    const id = form.get("payment_intent")!;
    const pi = stripe.get(id)!;
    // Word for word what Stripe's test mode answers after a failed card refund.
    if (pi.timed === "fail" && pi.list?.some((r) => r.status === "failed")) return Response.json({ error: { message: `A previous attempt to refund charge ch_1 to card card_1 failed`, type: "invalid_request_error" } }, { status: 400 });
    if (fake.stripeFails) return Response.json({ error: { message: "Stripe is unavailable", type: "api_error" } }, { status: 402 });
    const amount = Number(form.get("amount") ?? pi.amount - pi.refunded);
    if (amount > pi.amount - pi.refunded) return Response.json({ error: { message: "Refund is greater than the unrefunded amount" } }, { status: 400 });
    await new Promise((r) => setTimeout(r, 5));
    pi.refunded += amount;
    fake.stripeRefunds.push({ pi: id, amount });
    // As seen in Stripe's test mode (15 Dec 2026): a Revolut Pay refund is accepted as "pending" with a pyr_ number.
    const made = pi.timed === "pending" ? { id: `re_${fake.stripeRefunds.length}`, amount, currency: "gbp", status: "pending" } : pi.revolut ? { id: `pyr_${fake.stripeRefunds.length}`, amount, currency: "gbp", status: "pending", pending_reason: "processing" } : { id: `re_${fake.stripeRefunds.length}`, amount, currency: "gbp", status: "succeeded" };
    (pi.list ??= []).unshift({ id: made.id, amount, status: made.status, created: Math.floor(Date.now() / 1000) });
    if (key) stripeKeys.set(key, made);
    if (fake.stripeLosesReply) throw new TypeError("connection lost after Stripe acted");
    return Response.json(made);
  }
  const piMatch = /api\.stripe\.com\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)/.exec(url);
  if (piMatch && method === "GET") {
    const pi = stripe.get(piMatch[1]);
    if (!pi) return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
    settleTimed(pi);
    return Response.json({
      id: piMatch[1], object: "payment_intent", status: "succeeded", amount: pi.amount, amount_capturable: 0, amount_received: pi.amount, currency: "gbp", created: 1765000000,
      latest_charge: {
        id: "ch_1", created: 1765000000, amount_captured: pi.amount, amount_refunded: pi.refunded, disputed: pi.disputed === true, outcome: { risk_level: "normal" },
        payment_method_details: pi.revolut ? { type: "revolut_pay", revolut_pay: { funding: { type: null } } } : { type: "card", card: { brand: "visa", last4: "4242", checks: { cvc_check: "pass", address_postal_code_check: "pass" }, three_d_secure: { result: "authenticated" } } },
      },
    });
  }
  if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "t", expires_in: 3600 });
  const ev = /calendar\/v3\/calendars\/[^/]+\/events\/([^/?]+)/.exec(url);
  if (ev) {
    if (fake.calendarFails) return new Response("backend error", { status: 500 });
    const event = calendarEvents.get(ev[1]);
    if (!event) return new Response("", { status: 404 });
    if (method === "PATCH") { mergePatch(event, JSON.parse(String(init.body))); fake.calendarPatches++; }
    else if (method !== "GET") throw new Error(`unexpected calendar ${method}`);
    return Response.json(event);
  }
  fake.outbound.push(`${method} ${url}`);
  return Response.json({ error: "blocked by the isolated test" }, { status: 403 });
}) as typeof fetch;

/** One Durable Object per booking, with real storage semantics: blockConcurrencyWhile runs one at a time. */
const coordinators = new Map<string, RefundCoordinator>();
const REFUND_COORDINATOR = {
  idFromName: (n: string) => n,
  get: (n: string) => ({
    fetch: (r: Request) => {
      if (!new URL(r.url).pathname.endsWith("/last")) fake.coordinatorCalls++;
      if (!coordinators.has(n)) {
        const data = new Map<string, unknown>();
        let tail: Promise<unknown> = Promise.resolve();
        const ctx = {
          storage: { get: async (k: string) => structuredClone(data.get(k)), put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)) },
          blockConcurrencyWhile: (fn: () => Promise<unknown>) => { const run = tail.then(fn); tail = run.catch(() => undefined); return run; },
        };
        coordinators.set(n, new RefundCoordinator(ctx as never, env as never));
      }
      return coordinators.get(n)!.fetch(r);
    },
  }),
};
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
export const env = {
  TRACKING_STORE: KV, DRIVER_DB: DB, OWNER_ACCESS_KEY: OWNER, DRIVER_ACCESS_KEY: "isolated-driver-key", SUMUP_API_KEY: "x", SUMUP_MERCHANT_CODE: "M",
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: {},
  EMAIL_INDEX: { idFromName: (x: string) => x, get: () => ({ fetch: async (url: string) => Response.json({ rows: String(url).endsWith("/list") ? fake.emails : [] }) }) },
  STRIPE_SECRET_KEY: "sk_test_isolated", PAYMENT_PROVIDER: "stripe", REFUND_COORDINATOR,
  GOOGLE_CALENDAR_ID: "diary@example.invalid", GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "a@b.invalid", private_key: privateKey, token_uri: "https://oauth2.googleapis.com/token" }),
};
configureStripe(env);


let n = 0;
/** An invented paid booking with a diary entry, a journey job and a Stripe test payment. */
export async function booking(o: Record<string, unknown> = {}, job: Record<string, unknown> | null = {}) {
  n++;
  const ref = `matni-test-${n}`;
  const pi = `pi_test${n}`;
  const amount = Number(o.amount ?? 100);
  stripe.set(pi, { amount: amount * 100, refunded: 0 });
  const returnJourney = o.returnJourney === true;
  const ids = returnJourney ? [`ev${n}a`, `ev${n}b`] : [`ev${n}a`];
  ids.forEach((id) => calendarEvents.set(id, { id, status: "confirmed", summary: "Casey Example — Belfast", description: "Original diary notes", start: { dateTime: "2026-12-10T08:00:00Z" } }));
  const rec = {
    paymentReference: ref, customerReference: `MAT-90${String(n).padStart(2, "0")}`, checkoutId: `cs_test_${n}`, transactionId: pi, amount, originalAmount: amount, currency: "GBP", amountPaidLabel: `£${amount.toFixed(2)}`,
    customerName: "Casey Example", customerEmail: "casey@example.invalid", mobileNumber: "07700 900123", tripLabel: "Airport transfer", pickupLabel: "1 Example Street, Belfast", dropoffLabel: "Belfast International Airport",
    returnJourney, tripDate: "2026-12-10", tripTime: "08:00", ...(returnJourney ? { returnDate: "2026-12-20", returnTime: "15:00" } : {}), isAirportTrip: true, airportCode: "BFS", isFromAirport: false, passengers: 2,
    pickupLat: 54.5973, pickupLng: -5.9301, termsAcceptedAt: "2026-12-08T18:00:00.000Z", termsVersion: "November 2026", manageBookingToken: "SECRETMANAGETOKEN",
    amendmentHistory: [{ amendmentId: "am1", changedAt: "2026-12-09T10:00:00.000Z", changedBy: "Customer", before: { tripTime: "07:30" }, after: { tripTime: "08:00" } }],
    calendarEventIds: ids, status: "confirmed", operationalStatus: "confirmed", paymentStatus: "paid", createdAt: "2026-12-08T18:00:00.000Z", trackingToken: `tok${n}out`, ...o,
  };
  await savePaidBookingRecord(KV, rec as never);
  const created = Date.parse(String(rec.createdAt));
  const email = (id: string, type: string, subject: string, minutes: number) => fake.emails.push({ id: `em_${n}_${id}`, sendKey: "k", version: 1, dueAt: null, type, to: rec.customerEmail, subject, ref: rec.customerReference, status: "delivered", createdAt: new Date(created + minutes * 60000).toISOString(), updatedAt: new Date(created + minutes * 60000 + 9000).toISOString(), isTest: false, attempts: 1 });
  email("a", "paid_confirmation", `Booking confirmed: ${rec.customerReference}`, 2);
  email("b", "journey_reminder", "Your transfer is coming up", 34 * 60);
  const jobs = job === null ? [] : returnJourney ? ["outbound", "return"] : ["outbound"];
  for (const leg of jobs) {
    const token = `tok${n}${leg === "return" ? "ret" : "out"}`;
    const date = leg === "return" ? "2026-12-20" : "2026-12-10";
    await saveTrackingJob(KV, {
      token, createdAt: rec.createdAt, customerName: rec.customerName, customerEmail: rec.customerEmail, customerMobile: rec.mobileNumber, pickupLabel: rec.pickupLabel, dropoffLabel: rec.dropoffLabel, tripDate: date,
      tripTime: "08:00", pickupAt: `${date}T08:00`, paymentReference: ref, journeyLeg: leg, calendarEventId: leg === "return" ? ids[1] : ids[0], sharingActive: leg === "outbound",
      ...(leg === "outbound" ? { journeyStatus: "arrived_pickup", trackingStartedAt: "2026-12-10T07:20:00.000Z", arrivedPickupAt: "2026-12-10T07:52:00.000Z", driverLat: 54.597, driverLng: -5.93 } : {}), ...(leg === "outbound" ? job : {}),
    } as never);
    await reindexTrackingJobDate(KV, token, "1900-01-01", date);
  }
  return { ref, pi, token: `tok${n}out`, returnToken: `tok${n}ret`, ids };
}
