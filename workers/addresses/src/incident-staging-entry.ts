/**
 * STAGING-ONLY Worker entry for the unsuccessful-pickup rehearsal (wrangler.incident-staging.toml).
 * Production uses src/index.ts and never loads this file.
 *
 * It runs the real Worker on Cloudflare with real storage, and controls what can leave it:
 *   - api.stripe.com   real Stripe with a TEST key; or, with the key "sk_test_standin", a stand-in kept in the
 *                      staging database (one row per refund, same idempotency and over-refund rules)
 *   - Google Calendar  answered here by a stand-in diary (kept in the staging database)
 *   - everything else  refused (email, WhatsApp, Google Ads, address look-ups)
 * It also adds owner-only /staging/incident/* routes that make invented bookings.
 */
import { env as workerEnv } from "cloudflare:workers";
import "./incident-staging-native-fetch";
import worker from "./index";
import { EMAIL_INDEX_NAME } from "./email-index-do";
import { hashToken } from "./driver-accounts";
import { saveBookingJob } from "./booking-job-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { appendDriverLocationPoint, findTrackingJobsByPaymentReference, reindexTrackingJobDate, saveTrackingJob } from "./tracking-store";
import { corsHeaders } from "../shared/google-places";
import { nativeFetch } from "./incident-staging-native-fetch";

export { RefundCoordinator, QuoteLeadCoordinator, MeetGreetCoordinator, ConsentLedger, WhatsAppReplyRunner, ShortNoticeDecisionCoordinator, BespokeQuoteCoordinator, EmailLedger, EmailIndex, BookingReservations } from "./index";

type StagingEnv = { INCIDENT_STAGING?: string; STRIPE_SECRET_KEY?: string; OWNER_ACCESS_KEY?: string; TRACKING_STORE: KVNamespace; DRIVER_DB: D1Database; EMAIL_INDEX: DurableObjectNamespace };
const env = workerEnv as unknown as StagingEnv;
const REF = "stg-up-";

// ---------------------------------------------------------------- what may leave the Worker
const isTestKey = (key: string) => /^(sk|rk)_test_[A-Za-z0-9]+$/.test(key.trim());
const blocked: string[] = [];

async function flag(name: string): Promise<boolean> {
  return Boolean(await env.DRIVER_DB.prepare("SELECT 1 AS x FROM incident_staging_fakes WHERE id = ?").bind(`flag:${name}`).first().catch(() => null));
}
function mergePatch(target: Record<string, unknown>, patch: Record<string, unknown>) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (typeof v === "object" && !Array.isArray(v)) mergePatch((target[k] ??= {}) as Record<string, unknown>, v as Record<string, unknown>);
    else target[k] = v;
  }
}
const STANDIN = "sk_test_standin";
const STANDIN_KINDS: Record<string, string> = { revolut_pay: "rev", pm_card_pendingRefund: "pend", pm_card_refundFail: "fail" };
const revolut = (pi: string) => pi.startsWith("pi_standinrev");
async function stripeFetch(request: Request): Promise<Response> {
  if (env.STRIPE_SECRET_KEY !== STANDIN) return nativeFetch(request);
  const url = new URL(request.url);
  const db = env.DRIVER_DB;
  const form = request.method === "POST" ? new URLSearchParams(await request.text()) : new URLSearchParams();
  const fail = (message: string, status = 400) => Response.json({ error: { message, type: "invalid_request_error" } }, { status });
  // Same behaviour as Stripe's published test cards: "pend" starts pending then succeeds, "fail" succeeds then fails,
  // "rev" (Revolut Pay) starts pending. The refund number holds the time it was made.
  const refundsOf = async (pi: string) => {
    const rows = (await db.prepare("SELECT id, amount, dead FROM incident_staging_refunds WHERE pi = ? ORDER BY rowid DESC").bind(pi).all<{ id: string; amount: number; dead: number }>()).results;
    const list = rows.map((r) => {
      const made = parseInt(/_t([0-9a-z]+)_/.exec(r.id)?.[1] ?? "0", 36);
      const settled = Date.now() - made > 12_000;
      const status = r.dead ? "failed" : /^pi_standin(rev|pend)/.test(pi) ? (settled ? "succeeded" : "pending") : /^pi_standinfail/.test(pi) && settled ? "failed" : "succeeded";
      return { id: r.id, amount: r.amount, status, dead: r.dead, created: Math.floor(made / 1000), ...(status === "failed" ? { failure_reason: "expired_or_canceled_card" } : {}) };
    });
    for (const r of list) if (r.status === "failed" && !r.dead) await db.prepare("UPDATE incident_staging_refunds SET dead = 1 WHERE id = ?").bind(r.id).run();
    return list;
  };
  const view = async (id: string) => {
    const p = await db.prepare("SELECT * FROM incident_staging_payments WHERE id = ?").bind(id).first<{ id: string; amount: number; disputed: number; created: number }>();
    if (!p) return null;
    const refunded = (await refundsOf(id)).filter((r) => r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    return {
      id, object: "payment_intent", status: "succeeded", amount: p.amount, amount_capturable: 0, amount_received: p.amount, currency: "gbp", created: p.created, livemode: false,
      latest_charge: { id: `ch_${id.slice(3)}`, created: p.created, amount_captured: p.amount, amount_refunded: refunded, disputed: p.disputed === 1, outcome: { risk_level: "normal" }, payment_method_details: revolut(id) ? { type: "revolut_pay", revolut_pay: { funding: { type: null } } } : { type: "card", card: { brand: "visa", last4: "4242", checks: { cvc_check: "pass", address_postal_code_check: null }, three_d_secure: null } } },
    };
  };
  if (request.method === "POST" && url.pathname === "/v1/payment_intents") {
    // "revolut" in the stand-in copies how Stripe's test mode answers a Revolut Pay payment and refund.
    const id = `pi_standin${STANDIN_KINDS[form.get("payment_method") ?? form.get("payment_method_data[type]") ?? ""] ?? ""}${crypto.randomUUID().replace(/-/g, "")}`;
    await db.prepare("INSERT INTO incident_staging_payments (id, amount, disputed, created) VALUES (?, ?, ?, ?)").bind(id, Number(form.get("amount")), form.get("payment_method") === "pm_card_createDispute" ? 1 : 0, Math.floor(Date.now() / 1000)).run();
    return Response.json(await view(id));
  }
  const one = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)$/.exec(url.pathname);
  if (one && request.method === "GET") {
    const p = await view(one[1]);
    return p ? Response.json(p) : fail("No such payment_intent", 404);
  }
  if (url.pathname === "/v1/refunds" && request.method === "GET") return Response.json({ data: (await refundsOf(url.searchParams.get("payment_intent") ?? "")) });
  if (url.pathname === "/v1/refunds" && request.method === "POST") {
    const pi = form.get("payment_intent") ?? "";
    const key = request.headers.get("Idempotency-Key") || crypto.randomUUID();
    const p = await view(pi);
    if (!p) return fail("No such payment_intent", 404);
    if (p.latest_charge.disputed) return fail("This charge has been charged back");
    if (/^pi_standinfail/.test(pi) && (await refundsOf(pi)).some((r) => r.status === "failed")) return fail("A previous attempt to refund charge ch_standin to card card_standin failed");
    const amount = Number(form.get("amount") ?? p.amount - p.latest_charge.amount_refunded);
    // One statement, so simultaneous requests can never refund more than was paid.
    await db
      .prepare("INSERT OR IGNORE INTO incident_staging_refunds (id, idem, pi, amount) SELECT ?, ?, ?, ? WHERE ? > 0 AND (SELECT COALESCE(SUM(amount), 0) FROM incident_staging_refunds WHERE pi = ? AND dead = 0) + ? <= ?")
      .bind(`${revolut(pi) ? "pyr" : "re"}_t${Date.now().toString(36)}_${crypto.randomUUID().replace(/-/g, "")}`, key, pi, amount, amount, pi, amount, p.amount)
      .run();
    const made = await db.prepare("SELECT id, amount FROM incident_staging_refunds WHERE idem = ?").bind(key).first<{ id: string; amount: number }>();
    return made ? Response.json({ ...made, currency: "gbp", status: /^pi_standin(rev|pend)/.test(pi) ? "pending" : "succeeded" }) : fail("Refund amount is greater than unrefunded amount on charge");
  }
  return fail(`Stand-in has no ${request.method} ${url.pathname}`, 404);
}
async function calendar(url: URL, method: string, body: string): Promise<Response> {
  if (await flag("calendar-down")) return new Response("backendError", { status: 500 });
  const id = decodeURIComponent(url.pathname.split("/events/")[1] ?? "");
  const row = await env.DRIVER_DB.prepare("SELECT json FROM incident_staging_fakes WHERE id = ?").bind(`event:${id}`).first<{ json: string }>();
  if (!row) return Response.json({ error: { code: 404 } }, { status: 404 });
  const event = JSON.parse(row.json) as Record<string, unknown>;
  if (method === "PATCH") {
    mergePatch(event, JSON.parse(body));
    await env.DRIVER_DB.prepare("UPDATE incident_staging_fakes SET json = ? WHERE id = ?").bind(JSON.stringify(event), `event:${id}`).run();
  } else if (method !== "GET") return Response.json({ error: `unexpected ${method}` }, { status: 405 });
  return Response.json(event);
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.origin === "https://api.stripe.com") {
    if (await flag("stripe-down")) throw new TypeError("Stripe unreachable (staging switch)");
    const key = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (isTestKey(key)) return stripeFetch(request);
  }
  // A key made for the staging run signs the Google sign-in request; nothing is sent to Google.
  if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "staging", expires_in: 3600 });
  if (url.origin === "https://www.googleapis.com" && url.pathname.startsWith("/calendar/v3/")) return calendar(url, request.method, await request.text());
  blocked.push(`${request.method} ${url.host}`);
  return Response.json({ error: "Blocked on staging" }, { status: 503 });
}) as typeof fetch;

// ---------------------------------------------------------------- invented bookings
const londonYmd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
const londonHm = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const stripe = async (method: string, path: string, form?: Record<string, string>) => {
  const r = await stripeFetch(new Request(`https://api.stripe.com/v1${path}`, { method, headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) }, body: form ? new URLSearchParams(form).toString() : undefined }));
  const body = (await r.json()) as Record<string, any>;
  if (!r.ok) throw new Error(`Stripe ${path}: ${body.error?.message}`);
  return body;
};

async function seed(b: Record<string, any>) {
  const ref = `${REF}${crypto.randomUUID().slice(0, 12)}`;
  const n = ref.slice(-12);
  const amount = Number(b.amount ?? 100);
  const ago = (m: number) => new Date(Date.now() - m * 60_000);
  const out = ago(Number(b.minutesAgo ?? 60));
  const ret = b.returnJourney ? ago(Number(b.returnMinutesAgo ?? -3 * 24 * 60)) : null;
  const made = ago(Number(b.minutesAgo ?? 60) + 2 * 24 * 60);
  const pi = await stripe("POST", "/payment_intents", {
    amount: String(Math.round(amount * 100)), currency: "gbp", confirm: "true",
    ...(b.card === "revolut_pay"
      ? { "payment_method_data[type]": "revolut_pay", return_url: "https://example.com/" }
      : { payment_method: String(b.card ?? "pm_card_visa"), "automatic_payment_methods[allow_redirects]": "never" }),
    "automatic_payment_methods[enabled]": "true",
    description: "Staging rehearsal, invented booking", "metadata[staging]": ref,
  });
  const name = String(b.customerName ?? "Casey Example");
  const ids = ret ? [`${n}a`, `${n}b`] : [`${n}a`];
  for (const [i, id] of ids.entries()) {
    const start = (i ? ret! : out).toISOString();
    await env.DRIVER_DB.prepare("INSERT INTO incident_staging_fakes (id, json) VALUES (?, ?)").bind(`event:${id}`, JSON.stringify({ id, status: "confirmed", summary: `${name} — transfer`, description: "Original diary notes", colorId: "5", start: { dateTime: start } })).run();
  }
  const customerReference = String(b.customerReference ?? `MAT-S${n.slice(-5).toUpperCase()}`);
  const pickupLabel = String(b.pickup ?? "1 Example Street, Belfast");
  const record = {
    paymentReference: ref, customerReference, checkoutId: `cs_test_${n.replace(/-/g, "")}`, transactionId: pi.id, amount, originalAmount: amount, currency: "GBP", amountPaidLabel: `£${amount.toFixed(2)}`, customerName: name,
    customerEmail: `${n}@example.invalid`, mobileNumber: "07700 900123", tripLabel: "Airport transfer", pickupLabel, dropoffLabel: "Belfast International Airport", returnJourney: Boolean(ret), tripDate: londonYmd(out), tripTime: londonHm(out),
    ...(ret ? { returnDate: londonYmd(ret), returnTime: londonHm(ret), outboundFare: amount / 2, returnFare: amount / 2 } : {}), isAirportTrip: true, airportCode: "BFS", isFromAirport: false, passengers: 2, suitcases: 2, vehicle: "Saloon", flightNumber: "EZY418",
    pickupLat: 54.5973, pickupLng: -5.9301, termsAcceptedAt: made.toISOString(), termsVersion: "November 2026", manageBookingToken: `SECRET${n}`,
    amendmentHistory: [{ amendmentId: "am1", changedAt: ago(Number(b.minutesAgo ?? 60) + 24 * 60).toISOString(), changedBy: "Customer", before: { tripTime: "07:30" }, after: { tripTime: londonHm(out) } }],
    calendarEventIds: ids, status: "confirmed", operationalStatus: "confirmed", paymentStatus: "paid", createdAt: made.toISOString(), trackingToken: `${n}out`,
  };
  await savePaidBookingRecord(env.TRACKING_STORE, record as never);
  const index = env.EMAIL_INDEX.get(env.EMAIL_INDEX.idFromName(EMAIL_INDEX_NAME));
  for (const [i, [type, subject]] of [["paid_confirmation", `Booking confirmed: ${customerReference}`], ["journey_reminder", "Your transfer is coming up"]].entries()) {
    const at = new Date(made.getTime() + (i ? 20 * 60 : 2) * 60_000).toISOString();
    const id = `em_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await index.fetch(new Request("https://email-index/upsert", { method: "POST", body: JSON.stringify({ row: { id, sendKey: id, version: 1, dueAt: null, type, to: record.customerEmail, subject, ref: customerReference, status: "delivered", createdAt: at, updatedAt: at, isTest: false, attempts: 1 } }) }));
  }
  for (const leg of ret ? ["outbound", "return"] : ["outbound"]) {
    const token = `${n}${leg === "return" ? "ret" : "out"}`;
    const when = leg === "return" ? ret! : out;
    const arrived = leg === "outbound" && b.arrived !== false;
    await saveTrackingJob(env.TRACKING_STORE, {
      token, createdAt: record.createdAt, customerName: name, customerEmail: record.customerEmail, customerMobile: record.mobileNumber, pickupLabel: leg === "return" ? record.dropoffLabel : pickupLabel, dropoffLabel: leg === "return" ? pickupLabel : record.dropoffLabel,
      tripDate: londonYmd(when), tripTime: londonHm(when), pickupAt: `${londonYmd(when)}T${londonHm(when)}`, paymentReference: ref, journeyLeg: leg, calendarEventId: leg === "return" ? ids[1] : ids[0], sharingActive: arrived,
      ...(arrived ? { journeyStatus: "arrived_pickup", trackingStartedAt: new Date(out.getTime() - 40 * 60_000).toISOString(), arrivedPickupAt: new Date(out.getTime() - 8 * 60_000).toISOString() } : {}),
    } as never);
    await reindexTrackingJobDate(env.TRACKING_STORE, token, "1900-01-01", londonYmd(when));
    if (arrived) for (let i = 0; i < 3; i++) await appendDriverLocationPoint(env.TRACKING_STORE, token, { lat: 54.59 + i * 0.0035, lng: -5.93, recordedAt: new Date(out.getTime() - (30 - i * 10) * 60_000).toISOString() } as never);
  }
  let driverSession = "";
  if (b.driver) {
    const at = made.toISOString();
    const d = `stgd-${n}`;
    driverSession = `dacc_${crypto.randomUUID().replace(/-/g, "")}`;
    await env.DRIVER_DB.batch([
      env.DRIVER_DB.prepare("INSERT INTO drivers (id, name, email, mobile, status, available, created_at, updated_at, vehicle_reg, vehicle_summary) VALUES (?, 'Dana Driver', ?, '07700 900456', 'approved', 1, ?, ?, 'AB12 CDE', 'Saloon')").bind(d, `${d}@example.invalid`, at, at),
      env.DRIVER_DB.prepare("INSERT INTO driver_sessions (token_hash, driver_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await hashToken(driverSession), d, at, new Date(Date.now() + 2 * 3_600_000).toISOString()),
      env.DRIVER_DB.prepare("INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES (?, ?, 'outbound', 'direct', ?, 'assigned', ?, ?)").bind(`o-${n}`, ref, record.tripDate, at, at),
      env.DRIVER_DB.prepare("INSERT INTO driver_jobs (id, offer_id, booking_reference, leg, driver_id, fee_pence, trip_date, trip_time, pickup, dropoff, status, on_the_way_at, arrived_at, arrived_lat, arrived_lng, arrived_accuracy_m, created_at) VALUES (?, ?, ?, 'outbound', ?, 4500, ?, ?, ?, ?, 'arrived', ?, ?, 54.5974, -5.9302, 12, ?)")
        .bind(`j-${n}`, `o-${n}`, ref, d, record.tripDate, record.tripTime, pickupLabel, record.dropoffLabel, new Date(out.getTime() - 40 * 60_000).toISOString(), new Date(out.getTime() - 8 * 60_000).toISOString(), at),
    ]);
    await saveBookingJob(env.TRACKING_STORE, { id: ref, paymentReference: ref, status: "paid", kind: "booking", customerName: name, customerMobile: "07700 900789", pickupLabel, dropoffLabel: record.dropoffLabel, tripDate: record.tripDate, tripTime: record.tripTime, passengers: 2, suitcases: 2, vehicle: "Saloon", createdAt: at, updatedAt: at } as never);
  }
  return { ref, pi: pi.id, authorise: pi.next_action?.redirect_to_url?.url ?? "", customerReference, token: `${n}out`, returnToken: ret ? `${n}ret` : "", jobId: `j-${n}`, driverSession, pickupAt: out.toISOString() };
}

async function state(ref: string) {
  const booking = await getPaidBookingRecord(env.TRACKING_STORE, ref);
  const pi = booking?.transactionId ? await stripe("GET", `/payment_intents/${booking.transactionId}?expand[]=latest_charge`) : null;
  const refunds = booking?.transactionId ? ((await stripe("GET", `/refunds?payment_intent=${booking.transactionId}&limit=20`)).data as Array<{ id: string; amount: number; status: string }>).map(({ id, amount, status }) => ({ id, amount, status })) : [];
  const events = await Promise.all((booking?.calendarEventIds ?? []).map(async (id) => JSON.parse((await env.DRIVER_DB.prepare("SELECT json FROM incident_staging_fakes WHERE id = ?").bind(`event:${id}`).first<{ json: string }>())?.json ?? "null")));
  const driverJobs = (await env.DRIVER_DB.prepare("SELECT id, status, closed_as FROM driver_jobs WHERE booking_reference = ?").bind(ref).all()).results;
  return { booking, jobs: await findTrackingJobsByPaymentReference(env.TRACKING_STORE, ref), events, driverJobs, stripe: pi && { status: pi.status, amount: pi.amount, refunded: pi.latest_charge?.amount_refunded ?? 0, disputed: pi.latest_charge?.disputed ?? false, livemode: pi.livemode, refunds } };
}

async function stagingRoute(request: Request, url: URL): Promise<unknown> {
  const action = url.pathname.slice("/staging/incident/".length);
  const b = (await request.json().catch(() => ({}))) as Record<string, any>;
  const ref = String(b.ref ?? "");
  await env.DRIVER_DB.prepare("CREATE TABLE IF NOT EXISTS incident_staging_fakes (id TEXT PRIMARY KEY, json TEXT NOT NULL)").run();
  await env.DRIVER_DB.prepare("CREATE TABLE IF NOT EXISTS incident_staging_payments (id TEXT PRIMARY KEY, amount INTEGER NOT NULL, disputed INTEGER NOT NULL, created INTEGER NOT NULL)").run();
  await env.DRIVER_DB.prepare("CREATE TABLE IF NOT EXISTS incident_staging_refunds (id TEXT PRIMARY KEY, idem TEXT NOT NULL UNIQUE, pi TEXT NOT NULL, amount INTEGER NOT NULL)").run();
  await env.DRIVER_DB.prepare("ALTER TABLE incident_staging_refunds ADD COLUMN dead INTEGER NOT NULL DEFAULT 0").run().catch(() => undefined); // already there
  if (action === "stripe") return { realStripeTestMode: env.STRIPE_SECRET_KEY !== STANDIN };
  if (action === "seed") return seed(b);
  if (action === "blocked") return { blocked };
  if (action === "flag") {
    await env.DRIVER_DB.prepare(b.on ? "INSERT OR REPLACE INTO incident_staging_fakes (id, json) VALUES (?, '1')" : "DELETE FROM incident_staging_fakes WHERE id = ?").bind(`flag:${String(b.name)}`).run();
    return { ok: true };
  }
  if (action === "clear") {
    // This Worker has its own empty store; clearing it cannot touch anything else.
    let cursor: string | undefined;
    let cleared = 0;
    do {
      const page = await env.TRACKING_STORE.list({ cursor, limit: 100 });
      await Promise.all(page.keys.map((k) => env.TRACKING_STORE.delete(k.name)));
      cleared += page.keys.length;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && cleared < 800);
    return { cleared };
  }
  if (!ref.startsWith(REF)) throw new Error("Only rehearsal bookings can be used here.");
  if (action === "state") return state(ref);
  if (action === "stripe-refund") return stripe("POST", "/refunds", { payment_intent: String((await getPaidBookingRecord(env.TRACKING_STORE, ref))!.transactionId), amount: String(b.pence) });
  if (action === "fail-refunds") {
    if (env.STRIPE_SECRET_KEY !== STANDIN) throw new Error("Only the stand-in can fail a refund afterwards.");
    await env.DRIVER_DB.prepare("UPDATE incident_staging_refunds SET dead = 1 WHERE pi = ?").bind(String((await getPaidBookingRecord(env.TRACKING_STORE, ref))!.transactionId)).run();
    return { ok: true };
  }
  if (action === "expire-soon") {
    // Real Cloudflare expiry (60 seconds is the shortest allowed) in place of 45 and 400 days.
    const n = ref.slice(-12);
    const keys: string[] = [];
    for (const prefix of [`track:job:${n}`, `track:driver-history:${n}`, ...(b.booking ? [""] : [])]) {
      for (const k of (await env.TRACKING_STORE.list({ prefix })).keys) if (k.name.includes(n)) keys.push(k.name);
    }
    for (const k of keys) {
      const v = await env.TRACKING_STORE.get(k);
      if (v != null) await env.TRACKING_STORE.put(k, v, { expirationTtl: 60 });
    }
    return { keys };
  }
  throw new Error("Unknown staging action.");
}

export default {
  async fetch(request: Request, e: never, ctx: ExecutionContext): Promise<Response> {
    if (env.INCIDENT_STAGING !== "1" || !isTestKey(env.STRIPE_SECRET_KEY ?? "")) return new Response("Staging is not set up safely (test key needed).", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/staging/incident/")) {
      const headers = { ...corsHeaders(request.headers.get("Origin")), "cache-control": "no-store" };
      if (request.method !== "POST" || !env.OWNER_ACCESS_KEY || request.headers.get("X-Owner-Key") !== env.OWNER_ACCESS_KEY) return Response.json({ error: "Owner sign-in required." }, { status: 401, headers });
      try {
        return Response.json(await stagingRoute(request, url), { headers });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
      }
    }
    return worker.fetch(request, e, ctx);
  },
};
