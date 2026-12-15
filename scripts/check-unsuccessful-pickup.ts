/**
 * Record Unsuccessful Pickup — full workflow in isolation.
 * Real Worker code (incident routes, refund engine + RefundCoordinator, calendar update, review and
 * return-offer jobs) against an in-memory KV, a real SQLite database standing in for D1, and fake
 * Stripe / Google servers. Every other network address is refused. No live booking is used: the
 * reference case is an invented booking.
 * Run: npx tsx scripts/check-unsuccessful-pickup.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { RETURN_OFFER_CONFIG } from "../workers/addresses/shared/return-offer";
import { DRIVER_ACCOUNT_SESSION_HEADER, hashToken, type D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { handleDriverJobsRequest, type DriverJobsDeps } from "../workers/addresses/src/driver-jobs";
import { handleJourneyTransitionRequest } from "../workers/addresses/src/journey-handlers";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handlePaidBookingsListRequest } from "../workers/addresses/src/paid-booking-handlers";
import { handleRefundRequest } from "../workers/addresses/src/refund-handlers";
import { processDueReturnOffers } from "../workers/addresses/src/return-offer-handlers";
import { processDueReviewRequests } from "../workers/addresses/src/review-request-handlers";
import { getTrackingJob } from "../workers/addresses/src/tracking-store";
import { handleUnsuccessfulPickupRequest, type UnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups";
import { buildUnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups-wiring";
import { buildOwnerOperationalMetrics, expandOwnerPaidBookingLegs } from "../shared/owner-dashboard-ops";
import { isCompletedWorkBooking, isUpcomingWorkBooking } from "../shared/upcoming-jobs";
import { UNSUCCESSFUL_PICKUP_REASONS } from "../shared/unsuccessful-pickup";
import { KV, OWNER, booking, calendarEvents, env, fake, kvData, sqlite, stripe } from "./unsuccessful-pickup-fakes";

let passed = 0;
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, run: () => Promise<void> | void) => void tests.push([name, run]);

// ---------------------------------------------------------------- fakes
let clock = new Date("2026-12-10T09:30:00Z");
const RealDate = Date;
// The refund engine, review and return-offer jobs read the clock themselves.
globalThis.Date = class extends RealDate {
  constructor(...a: unknown[]) { super(...((a.length ? a : [clock.getTime()]) as [number])); }
  static now() { return clock.getTime(); }
} as unknown as DateConstructor;

const alerts: string[] = [];
const sentNotices: Array<{ to: string; subject: string; text: string; html: string; sendKey: string }> = [];
let noticeResult = { sent: true, held: false } as { sent: boolean; held: boolean; error?: string };
let noticesLive = true;
const cors = () => ({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type" });
const ownerAuthorized = (r: Request) => r.headers.get("X-Owner-Key") === OWNER;
const jobDeps: DriverJobsDeps = { ownerAuthorized, corsHeaders: cors, getBooking: async () => null, listUpcomingBookings: async () => [], notifyOwner: async (n) => void alerts.push(n.title) };
const deps: UnsuccessfulPickupDeps = {
  ...buildUnsuccessfulPickupDeps(env as never, { ownerAuthorized, corsHeaders: cors }, jobDeps),
  notice: {
    live: () => noticesLive,
    send: async (i) => { sentNotices.push({ to: i.to, subject: i.email.subject, text: i.email.text, html: i.email.html, sendKey: i.sendKey }); return noticeResult; },
  },
};

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { "X-Owner-Key": OWNER }) {
  const request = new Request(`https://w.test${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = (await handleUnsuccessfulPickupRequest(request, env as never, deps)) ?? (await handleDriverJobsRequest(request, env as never, jobDeps));
  assert.ok(res, path);
  const raw = await res.clone().text();
  let parsed: Record<string, any> = {};
  try { parsed = JSON.parse(raw); } catch { /* pdf */ }
  return { status: res.status, body: parsed, raw, bytes: new Uint8Array(await res.arrayBuffer()) };
}

let formN = 0;
const STATEMENT = "The person at the door said they had not booked a taxi and closed the door. INTERNALWORD";
const form = (o: Record<string, unknown> = {}) => ({
  reason: "customer_denies_booking", arrivedAt: "2026-12-10T07:52", incidentAt: "2026-12-10T08:21", customerResponse: "Said they never made a booking", statement: STATEMENT,
  contactAttempts: [{ method: "in_person", at: "2026-12-10T07:55", outcome: "spoke" }, { method: "call", at: "2026-12-10T08:02", outcome: "no_answer" }],
  privateNotes: "PRIVATENOTE check the number", driverName: "Owner Driver", idempotencyKey: `key-${++formN}-abcdefgh`, ...o,
});
const recordIt = (ref: string, o: Record<string, unknown> = {}) => call("POST", "/owner/unsuccessful-pickups", { paymentReference: ref, leg: "outbound", ...form(o) });
const paid = async (ref: string) => (await getPaidBookingRecord(KV, ref))!;

// A signed-in, approved driver and one portal job.
function driverRow(id: string, name: string) {
  sqlite.prepare("INSERT INTO drivers (id, name, email, status, created_at, updated_at, vehicle_reg) VALUES (?, ?, ?, 'approved', 'x', 'x', 'AB12CDE')").run(id, name, `${id}@example.invalid`);
}
async function session(id: string) {
  const token = `dacc_${id}`;
  const hash = await hashToken(token);
  sqlite.prepare("INSERT INTO driver_sessions (token_hash, driver_id, created_at, expires_at) VALUES (?, ?, 'x', '2027-01-01T00:00:00Z')").run(hash, id);
  return { [DRIVER_ACCOUNT_SESSION_HEADER]: token };
}
function portalJob(id: string, driver: string, ref: string, status = "arrived") {
  sqlite.prepare("INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES (?, ?, 'outbound', 'direct', '2026-12-10', 'assigned', 'x', 'x')").run(`o-${id}`, ref);
  sqlite.prepare("INSERT INTO driver_jobs (id, offer_id, booking_reference, leg, driver_id, fee_pence, trip_date, trip_time, status, on_the_way_at, arrived_at, arrived_lat, arrived_lng, arrived_accuracy_m, created_at) VALUES (?, ?, ?, 'outbound', ?, 4500, '2026-12-10', '08:00', ?, '2026-12-10T07:20:00.000Z', '2026-12-10T07:52:00.000Z', 54.5974, -5.9302, 12, 'x')").run(id, `o-${id}`, ref, driver, status);
}

// ================================================================= tests

test("owner only: no key, wrong key and driver key are refused", async () => {
  for (const h of [{}, { "X-Owner-Key": "nope" }, { "X-Driver-Key": "isolated-driver-key" }] as Array<Record<string, string>>) {
    assert.equal((await call("GET", "/owner/unsuccessful-pickups", undefined, h)).status, 401);
    assert.equal((await call("POST", "/owner/unsuccessful-pickups", {}, h)).status, 401);
  }
});

test("all six reasons are accepted; required details are enforced", async () => {
  assert.equal(UNSUCCESSFUL_PICKUP_REASONS.length, 6);
  for (const reason of UNSUCCESSFUL_PICKUP_REASONS) {
    const b = await booking();
    const r = await recordIt(b.ref, { reason });
    assert.equal(r.status, 201, r.raw);
  }
  const b = await booking();
  const bad: Array<[Record<string, unknown>, string]> = [
    [{ reason: "bored" }, "reason"], [{ arrivedAt: "" }, "arrivedAt"], [{ incidentAt: "2026-12-10T07:00" }, "incidentAt"], [{ incidentAt: "2026-12-10T23:00" }, "incidentAt"],
    [{ statement: "gone" }, "statement"], [{ customerResponse: "" }, "customerResponse"], [{ reason: "customer_no_show", contactAttempts: [], noContactAttempts: true }, "contactAttempts"], [{ contactAttempts: [] }, "contactAttempts"], [{ driverName: "" }, "driverName"],
  ];
  for (const [o, field] of bad) {
    const r = await recordIt(b.ref, o);
    assert.equal(r.status, 400, JSON.stringify(o));
    assert.equal(r.body.field, field);
  }
  assert.equal((await paid(b.ref)).unsuccessfulPickups, undefined);
});

test("reference case: closing keeps every original record and moves no money", async () => {
  const b = await booking();
  const before = await paid(b.ref);
  const jobBefore = (await getTrackingJob(KV, b.token))!;
  fake.stripeRefunds = []; fake.coordinatorCalls = 0;
  const r = await recordIt(b.ref);
  assert.equal(r.status, 201, r.raw);
  const i = r.body.incident;
  assert.equal(i.state, "closed"); assert.equal(i.decision, "pending"); assert.equal(i.needsFinishing, false, JSON.stringify(i.closing));
  const after = await paid(b.ref);
  const { unsuccessfulPickups, operationalStatus, ...rest } = after;
  const { operationalStatus: _o, ...restBefore } = before;
  assert.deepEqual(rest, restBefore, "only the marker and the operational status may change");
  assert.equal(operationalStatus, "unsuccessful_pickup"); assert.equal(unsuccessfulPickups!.length, 1);
  const job = (await getTrackingJob(KV, b.token))!;
  for (const k of Object.keys(jobBefore) as Array<keyof typeof jobBefore>) if (!["journeyStatus", "sharingActive", "customerSharingActive"].includes(k)) assert.deepEqual(job[k], jobBefore[k], k);
  assert.equal(job.journeyStatus, "unsuccessful_pickup"); assert.equal(job.unsuccessfulPickup!.previousStatus, "arrived_pickup"); assert.equal(job.journeyCompletedAt, undefined);
  assert.equal(fake.stripeRefunds.length, 0); assert.equal(fake.coordinatorCalls, 0);
  const row = sqlite.prepare("SELECT * FROM unsuccessful_pickups WHERE id = ?").get(i.id) as Record<string, unknown>;
  assert.equal(row.waiting_minutes, 29); assert.equal(row.driver_name, "Owner Driver");
});

test("diary entry is marked, not deleted or cancelled, and keeps its notes", async () => {
  const b = await booking();
  await recordIt(b.ref);
  const e = calendarEvents.get(b.ids[0])!;
  assert.equal(e.status, "confirmed"); assert.match(String(e.summary), /^UNSUCCESSFUL PICKUP — Casey/); assert.match(String(e.description), /Original diary notes/); assert.equal(e.transparency, "transparent");
  assert.doesNotMatch(String(e.description), /INTERNALWORD|PRIVATENOTE/);
});

test("diary failure is reported and can be retried without repeating the rest", async () => {
  const b = await booking();
  fake.calendarFails = true;
  const r = await recordIt(b.ref);
  assert.equal(r.status, 201); assert.equal(r.body.incident.needsFinishing, true); assert.equal(r.body.incident.closing.calendar.ok, false);
  assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup");
  fake.calendarFails = false; fake.calendarPatches = 0;
  for (let k = 0; k < 2; k++) assert.equal((await call("POST", "/owner/unsuccessful-pickups/close", { id: r.body.incident.id })).body.incident.needsFinishing, false);
  assert.equal(fake.calendarPatches, 1); assert.equal((await paid(b.ref)).unsuccessfulPickups!.length, 1);
});

test("leaves upcoming jobs, stays in history, earns nothing", async () => {
  const b = await booking();
  await recordIt(b.ref);
  const list = JSON.parse(await (await handlePaidBookingsListRequest(new Request("https://w.test/paid-bookings?mode=upcoming&pastDays=2", { headers: { "X-Owner-Key": OWNER } }), env as never, null)).text());
  const shown = list.bookings.find((x: { paymentReference: string }) => x.paymentReference === b.ref);
  assert.ok(shown, "history is still returned"); assert.equal(shown.allLegsCompleted, false); assert.equal(shown.operationalStatus, "unsuccessful_pickup");
  assert.equal(isUpcomingWorkBooking(shown, "2026-12-10"), false); assert.equal(isCompletedWorkBooking(shown), true);
  const [leg] = expandOwnerPaidBookingLegs(shown);
  assert.equal(leg.unsuccessful, true); assert.equal(leg.completed, false);
  const m = buildOwnerOperationalMetrics({ paidBookings: [shown], now: clock });
  assert.equal(m.today.earnedRevenueGbp, 0); assert.equal(m.year.earnedRevenueGbp, 0); assert.equal(m.today.journeysCompleted, 0);
});

test("return booking: only the failed journey closes; the other stays booked; later fallbacks never count it as earned", async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 });
  const r = await recordIt(b.ref);
  assert.equal(r.status, 201, r.raw);
  const rec = await paid(b.ref);
  assert.equal(rec.operationalStatus, "confirmed"); assert.equal((await getTrackingJob(KV, b.returnToken))!.journeyStatus, undefined);
  assert.match(String(calendarEvents.get(b.ids[0])!.summary), /^UNSUCCESSFUL/); assert.doesNotMatch(String(calendarEvents.get(b.ids[1])!.summary), /UNSUCCESSFUL/);
  const d = await call("GET", `/owner/unsuccessful-pickups/detail?id=${r.body.incident.id}`);
  assert.match(d.body.incident.notice.preview.text, /Your other journey on .* is still booked/);
  // Completed outbound + unsuccessful return, long past: the old "return day has passed" repair must not mark it complete.
  const c = await booking({ returnJourney: true, amount: 200, outboundFare: 120, returnFare: 80, tripDate: "2026-12-01", returnDate: "2026-12-09", outboundCompletedAt: "2026-12-01T10:00:00Z" }, { journeyStatus: "completed", journeyCompletedAt: "2026-12-01T10:00:00Z" });
  const r2 = await call("POST", "/owner/unsuccessful-pickups", { paymentReference: c.ref, leg: "return", ...form({ arrivedAt: "2026-12-09T14:55", incidentAt: "2026-12-09T15:40", contactAttempts: [{ method: "call", at: "2026-12-09T15:10", outcome: "no_answer" }] }) });
  assert.equal(r2.status, 201, r2.raw);
  const list = JSON.parse(await (await handlePaidBookingsListRequest(new Request(`https://w.test/paid-bookings?paymentReference=${c.ref}`, { headers: { "X-Owner-Key": OWNER } }), env as never, null)).text());
  const legs = expandOwnerPaidBookingLegs(list.bookings[0]);
  assert.equal(list.bookings[0].allLegsCompleted, false); assert.deepEqual(legs.map((l) => [l.completed, Boolean(l.unsuccessful)]), [[true, false], [false, true]]);
  assert.equal(buildOwnerOperationalMetrics({ paidBookings: list.bookings, now: clock }).year.earnedRevenueGbp, 120);
});

test("duplicates: double tap, second device and a later attempt leave one incident", async () => {
  const b = await booking();
  const body = { paymentReference: b.ref, leg: "outbound", ...form() };
  const [x, y] = await Promise.all([call("POST", "/owner/unsuccessful-pickups", body), call("POST", "/owner/unsuccessful-pickups", body)]);
  assert.deepEqual([x.status, y.status].sort(), [200, 201]); assert.equal(x.body.incident.id, y.body.incident.id);
  const other = await recordIt(b.ref); assert.equal(other.status, 409);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM unsuccessful_pickups WHERE payment_reference = ?").get(b.ref) as { n: number }).n, 1);
  assert.equal((await paid(b.ref)).unsuccessfulPickups!.length, 1);
});

test("cannot record on cancelled, completed, test or far-future journeys", async () => {
  assert.equal((await recordIt((await booking({ operationalStatus: "cancelled", status: "cancelled" })).ref)).status, 409);
  assert.equal((await recordIt((await booking({}, { journeyStatus: "completed" })).ref)).status, 409);
  assert.equal((await recordIt((await booking({ isRefundTest: true })).ref)).status, 409);
  assert.equal((await recordIt((await booking({ tripDate: "2026-12-24" })).ref)).status, 400);
});

test("a decision never moves money; each of the four can be recorded", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  fake.stripeRefunds = []; fake.coordinatorCalls = 0;
  for (const d of [{ decision: "no_refund" }, { decision: "partial", amount: 40 }, { decision: "full" }, { decision: "pending" }]) {
    const r = await call("POST", "/owner/unsuccessful-pickups/decision", { id, ...d });
    assert.equal(r.status, 200, r.raw); assert.equal(r.body.incident.decision, d.decision); assert.equal(r.body.incident.refundState, "none");
  }
  assert.equal(fake.stripeRefunds.length, 0); assert.equal(fake.coordinatorCalls, 0); assert.equal((await paid(b.ref)).amountRefunded, undefined);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 100.5 })).status, 400);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", { id, decisionSeq: 4, confirm: true, confirmOwnerKey: OWNER })).status, 409, "pending cannot be refunded");
});

const refundBody = async (id: string, o: Record<string, unknown> = {}) => ({ id, decisionSeq: (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident.decisionSeq, confirm: true, confirmOwnerKey: OWNER, ...o });

test("partial refund: existing engine, Stripe reconciled, status kept, customer not emailed", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 40 });
  fake.stripeRefunds = [];
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id, { confirmOwnerKey: "wrong" }))).status, 401);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id, { confirm: false }))).status, 400);
  assert.equal(fake.stripeRefunds.length, 0);
  const r = await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
  assert.equal(r.status, 200, r.raw); assert.equal(r.body.refund.amount, 40); assert.deepEqual(fake.stripeRefunds, [{ pi: b.pi, amount: 4000 }]);
  const rec = await paid(b.ref);
  assert.equal(rec.amountRefunded, 40); assert.equal(rec.paymentStatus, "partially_refunded"); assert.equal(rec.operationalStatus, "unsuccessful_pickup"); assert.equal(rec.cancelledAt, undefined); assert.equal(rec.originalAmount, 100);
  const audit = rec.refundHistory!.at(-1)!;
  assert.equal(audit.customerEmailStatus, "skipped"); assert.equal(audit.cancelBooking, false); assert.equal(audit.operationState, "completed");
  assert.equal(calendarEvents.get(b.ids[0])!.status, "confirmed");
});

test("duplicate refunds: simultaneous taps, repeats and a repeated decision send one refund", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 30 });
  fake.stripeRefunds = [];
  const body = await refundBody(id);
  const all = await Promise.all([1, 2, 3].map(() => call("POST", "/owner/unsuccessful-pickups/refund", body)));
  assert.equal(all.filter((r) => r.status === 200).length, 1, all.map((r) => r.raw.slice(0, 120)).join("\n"));
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", body)).body.refund.alreadyRefunded, true);
  assert.equal(fake.stripeRefunds.length, 1);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "no_refund" })).status, 409, "can't say no refund after refunding");
});

test("money already refunded in Stripe itself is found and never refunded twice", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 40 });
  stripe.get(b.pi)!.refunded = 4000; // the owner refunds £40 in the Stripe dashboard meanwhile
  fake.stripeRefunds = [];
  const r = await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
  assert.equal(r.body.refund.alreadyRefunded, true, r.raw); assert.equal(fake.stripeRefunds.length, 0); assert.equal((await paid(b.ref)).amountRefunded, 40);
  // Moving on to a full refund sends only the rest.
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" });
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id))).status, 200);
  assert.deepEqual(fake.stripeRefunds, [{ pi: b.pi, amount: 6000 }]);
  const rec = await paid(b.ref);
  assert.equal(rec.amountRefunded, 100); assert.equal(rec.paymentStatus, "fully_refunded"); assert.equal(rec.operationalStatus, "unsuccessful_pickup"); assert.notEqual(rec.status, "cancelled");
  assert.equal(isUpcomingWorkBooking({ ...rec, outboundJourneyStatus: "unsuccessful_pickup" }, "2026-12-10"), false, "a full refund doesn't put it back in upcoming jobs");
});

test("a refused Stripe refund is recorded as failed and can be retried once", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" });
  fake.stripeFails = true; fake.stripeRefunds = [];
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id))).status, 409);
  assert.equal((await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident.refundState, "failed"); assert.equal((await paid(b.ref)).amountRefunded ?? 0, 0);
  fake.stripeFails = false;
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id))).status, 200); assert.equal(fake.stripeRefunds.length, 1);
});

test("separate card-balance payments are never silently left out of a full refund", async () => {
  const b = await booking({ amount: 100, additionalPayments: [{ amount: 60, checkoutId: "c", paymentReference: "p2", amendmentId: "x", paidAt: "2026-12-08T18:00:00Z", kind: "card-balance" }] });
  const { id } = (await recordIt(b.ref)).body.incident;
  const d = await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" });
  assert.equal(d.body.incident.money.separatePayments, 60); assert.equal(d.body.incident.money.refundableHere, 100); assert.equal(d.body.incident.decisionAmount, 100);
});

test("the ordinary Cancel / Refund route can't cancel or refund a closed incident", async () => {
  const b = await booking();
  await recordIt(b.ref);
  fake.stripeRefunds = []; fake.calendarPatches = 0;
  for (const actionKind of ["cancel_full_refund", "cancel_no_refund", "partial_refund_keep_active", "full_refund_keep_active", "mark_external_refund"]) {
    const res = await handleRefundRequest(new Request("https://w.test/bookings/refund", { method: "POST", headers: { "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: b.ref, actionKind, amount: 10, reasonCategory: "other", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: `k-${actionKind}`, unsuccessfulPickupId: "up_guess" }) }), env as never, null);
    const out = await res.text();
    assert.notEqual(res.status, 200, `${actionKind}: ${out}`); assert.match(out, /unsuccessful pickup/);
  }
  assert.equal(fake.stripeRefunds.length, 0); assert.equal(fake.calendarPatches, 0); assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup");
});

test("ordinary cancel and refund still works on every other booking", async () => {
  const b = await booking();
  fake.stripeRefunds = [];
  const res = await handleRefundRequest(new Request("https://w.test/bookings/refund", { method: "POST", headers: { "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: b.ref, actionKind: "cancel_full_refund", reasonCategory: "business_cancelled", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: "plain-1" }) }), env as never, null);
  assert.equal(res.status, 200, await res.clone().text()); assert.equal(fake.stripeRefunds.length, 1);
  const rec = await paid(b.ref); assert.equal(rec.operationalStatus, "cancelled"); assert.equal(rec.status, "refunded"); assert.equal(calendarEvents.get(b.ids[0])!.status, "cancelled");
});

test("an incident recorded while a refund is running is not overwritten by it", async () => {
  const b = await booking();
  const refunding = handleRefundRequest(new Request("https://w.test/bookings/refund", { method: "POST", headers: { "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: b.ref, actionKind: "partial_refund_keep_active", amount: 10, reasonCategory: "goodwill", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: "race-1" }) }), env as never, null);
  await new Promise((r) => setTimeout(r, 2));
  const r = await recordIt(b.ref);
  await refunding;
  const rec = await paid(b.ref);
  assert.equal(rec.amountRefunded, 10, "the refund is kept");
  if (r.status === 201) assert.equal(rec.operationalStatus, "unsuccessful_pickup"); else { assert.equal(r.status, 409); assert.match(r.body.error, /still being confirmed/); }
});

test("no review request and no automatic return offer follow an unsuccessful pickup", async () => {
  const airport = { isFromAirport: true, pickupLabel: "Belfast International Airport", dropoffLabel: "1 Example Street, Belfast", tripTime: "08:00" };
  const failed = await booking({ ...airport, customerEmail: "failed@example.invalid" });
  const control = await booking({ ...airport, customerEmail: "control@example.invalid" });
  await recordIt(failed.ref);
  const keep = clock;
  clock = new Date("2026-12-12T12:00:00Z");
  fake.outbound.length = 0;
  // Automatic offers are paused on the live site (owner setting). Unpaused here so the new rule,
  // not the pause, is what stops the offer.
  RETURN_OFFER_CONFIG.automaticEmailsPaused = false;
  const offers = await processDueReturnOffers(env as never);
  RETURN_OFFER_CONFIG.automaticEmailsPaused = true;
  const reviews = await processDueReviewRequests(env as never);
  const offerOf = (ref: string) => [...kvData.entries()].filter(([k, v]) => k.startsWith("return-offer") && v.includes(ref)).map(([, v]) => v).join("");
  const record = JSON.parse(offerOf(failed.ref));
  assert.equal(record.ineligibleReason, "unsuccessful_pickup"); assert.equal(record.emailSentAt, undefined); assert.equal(record.scheduledAt ?? null, null);
  assert.match(offerOf(control.ref), /"status":"(SCHEDULED|SENDING|ELIGIBLE|FAILED)"/, "an ordinary airport pickup would still be offered one");
  assert.equal((await getTrackingJob(KV, failed.token))!.reviewRequestScheduledAt, undefined);
  void offers; void reviews;
  clock = keep;
});

test("a closed job can't be set off, arrived or completed afterwards", async () => {
  const b = await booking();
  await recordIt(b.ref);
  for (const action of ["start_tracking", "arrived_pickup", "start_journey", "complete_journey"]) {
    const res = await handleJourneyTransitionRequest(new Request("https://w.test/driver/journey", { method: "POST", headers: { "X-Owner-Key": OWNER, "content-type": "application/json" }, body: JSON.stringify({ token: b.token, action, customerTipped: true }) }), env as never, null);
    assert.notEqual(res.status, 200, action);
  }
  assert.equal((await getTrackingJob(KV, b.token))!.journeyStatus, "unsuccessful_pickup"); assert.equal((await paid(b.ref)).outboundCompletedAt, undefined);
});

test("driver: reports own job only; the booking waits for the owner, who is alerted once", async () => {
  driverRow("d1", "Dana Driver"); driverRow("d2", "Other Person");
  const d1 = await session("d1"); const d2 = await session("d2");
  const b = await booking(); portalJob("j1", "d1", b.ref);
  const body = { jobId: "j1", ...form({ location: { lat: 54.5975, lng: -5.9303, accuracy: 18 } }) };
  assert.equal((await call("POST", "/driver-portal/unsuccessful-pickups", body, {})).status, 401);
  assert.equal((await call("POST", "/driver-portal/unsuccessful-pickups", body, d2)).status, 404);
  alerts.length = 0;
  const r = await call("POST", "/driver-portal/unsuccessful-pickups", body, d1);
  assert.equal(r.status, 201, r.raw); assert.deepEqual(Object.keys(r.body).sort(), ["alreadyRecorded", "ok", "reference"], "nothing about fares, refunds or the customer goes back to the driver");
  assert.equal((await call("POST", "/driver-portal/unsuccessful-pickups", body, d1)).body.alreadyRecorded, true);
  assert.equal(alerts.length, 1);
  assert.equal((await paid(b.ref)).operationalStatus, "confirmed"); assert.equal((await getTrackingJob(KV, b.token))!.journeyStatus, "arrived_pickup");
  assert.equal((await call("GET", "/driver-portal/jobs", undefined, d1)).body.jobs[0].pickupReported, true);
  assert.equal((await call("POST", "/driver-portal/jobs/status", { jobId: "j1", status: "completed" }, d1)).status, 409);
  assert.equal((await recordIt(b.ref)).status, 409, "the owner reviews the report instead of making a second one");
  const list = await call("GET", "/owner/unsuccessful-pickups"); assert.equal(list.body.awaitingReview, 1);
  const id = list.body.incidents[0].id;
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" })).status, 409, "no refund decision before the incident is confirmed");
  const closes = await Promise.all([1, 2].map(() => call("POST", "/owner/unsuccessful-pickups/close", { id })));
  assert.ok(closes.every((c) => c.status === 200), closes.map((c) => c.raw.slice(0, 150)).join());
  const job = sqlite.prepare("SELECT * FROM driver_jobs WHERE id = 'j1'").get() as Record<string, unknown>;
  assert.equal(job.closed_as, "unsuccessful_pickup"); assert.equal(job.arrived_at, "2026-12-10T07:52:00.000Z"); assert.equal(job.fee_pence, 4500); assert.equal(job.completed_at, null);
  const past = (await call("GET", "/driver-portal/jobs", undefined, d1)).body; assert.equal(past.jobs.length, 0); assert.equal(past.past[0].status, "unsuccessful_pickup");
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM escalations WHERE source_id = ? AND closed_at IS NULL").get(id) as { n: number }).n, 0);
  assert.equal((await paid(b.ref)).unsuccessfulPickups!.length, 1);
});

test("a dismissed report changes nothing, is kept, and the driver can report again", async () => {
  const d1 = { [DRIVER_ACCOUNT_SESSION_HEADER]: "dacc_d1" };
  const b = await booking(); portalJob("j2", "d1", b.ref);
  await call("POST", "/driver-portal/unsuccessful-pickups", { jobId: "j2", ...form() }, d1);
  const id = (await call("GET", "/owner/unsuccessful-pickups")).body.incidents[0].id;
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/dismiss", { id, note: "" })).status, 400);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/dismiss", { id, note: "Customer turned up after all" })).body.incident.state, "dismissed");
  assert.equal((await paid(b.ref)).operationalStatus, "confirmed");
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/close", { id })).status, 409);
  assert.equal((await call("POST", "/driver-portal/unsuccessful-pickups", { jobId: "j2", ...form() }, d1)).status, 201);
});

test("evidence can't be edited or deleted, survives the booking expiring, and matches its fingerprint", async () => {
  const b = await booking();
  await KV.put(`track:history:${b.token}`, JSON.stringify([]));
  const { id } = (await recordIt(b.ref)).body.incident;
  for (const sql of [
    "UPDATE unsuccessful_pickups SET statement = 'x'", "UPDATE unsuccessful_pickups SET state = 'awaiting_review'", "DELETE FROM unsuccessful_pickups", "UPDATE unsuccessful_pickup_events SET detail = '{}'", "DELETE FROM unsuccessful_pickup_events",
    "UPDATE unsuccessful_pickup_evidence SET content = 'x'", "DELETE FROM unsuccessful_pickup_evidence",
  ]) assert.throws(() => sqlite.exec(sql), /permanent|append-only|keeps its outcome/, sql);
  const stored = (sqlite.prepare("SELECT content FROM unsuccessful_pickup_evidence WHERE incident_id = ?").all(id) as Array<{ content: string }>).map((r) => r.content).join("");
  const ref = (await paid(b.ref)).customerReference!;
  const emails = JSON.parse((sqlite.prepare("SELECT content FROM unsuccessful_pickup_evidence WHERE incident_id = ? AND kind = 'emails'").get(id) as { content: string }).content);
  assert.equal(emails.rows.length, 2); assert.ok(emails.rows.every((e: { ref: string }) => e.ref === ref), "only this booking's emails");
  assert.match(stored, /am1/, "amendments copied"); assert.match(stored, /paid_confirmation/, "email delivery copied"); assert.match(stored, /2026-12-10T07:52:00.000Z/, "journey times copied"); assert.match(stored, /authenticated/, "Stripe result copied"); assert.doesNotMatch(stored, /SECRETMANAGETOKEN/);
  for (const k of [...kvData.keys()]) if (kvData.get(k)!.includes(b.ref) || k.includes(b.ref) || k.includes(b.token)) kvData.delete(k); // as after the 400-day expiry
  const pdf = await call("GET", `/owner/unsuccessful-pickups/report.pdf?id=${id}`);
  assert.equal(pdf.status, 200, pdf.raw.slice(0, 200)); assert.equal(new TextDecoder("latin1").decode(pdf.bytes.slice(0, 5)), "%PDF-");
});

test("evidence report separates verified records from the driver's account and leaves private notes out", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/note", { id, note: "PRIVATENOTE two" });
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "no_refund", note: "PRIVATENOTE three" });
  const { report } = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
  const verified = JSON.stringify(report.sections.filter((s: { basis: string }) => s.basis === "verified"));
  const reported = JSON.stringify(report.sections.filter((s: { basis: string }) => s.basis === "reported"));
  assert.match(reported, /INTERNALWORD/); assert.doesNotMatch(verified, /INTERNALWORD|denies|never made a booking/); assert.match(verified, /Visa ending 4242/); assert.match(verified, /Delivered/);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATENOTE/);
  const pdf = await call("GET", `/owner/unsuccessful-pickups/report.pdf?id=${id}`);
  const raw = new TextDecoder("latin1").decode(pdf.bytes);
  assert.doesNotMatch(raw, /PRIVATENOTE/); assert.match(raw, /VERIFIED RECORD/); assert.match(raw, /REPORTED, NOT VERIFIED/);
  if (process.env.UP_OUT) { mkdirSync(process.env.UP_OUT, { recursive: true }); writeFileSync(`${process.env.UP_OUT}/report.pdf`, pdf.bytes); }
});

test("customer message: nothing without approval, exact wording only, once, no internal details", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  assert.equal(sentNotices.length, 0, "recording never messages the customer");
  const p = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident.notice.preview;
  for (const bad of [{}, { approved: true }, { approved: true, previewHash: "old" }]) assert.notEqual((await call("POST", "/owner/unsuccessful-pickups/notice", { id, ...bad })).status, 200);
  noticesLive = false; assert.equal((await call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, previewHash: p.hash })).status, 409); noticesLive = true;
  assert.equal(sentNotices.length, 0);
  // The decision changes after the owner read the version that mentions payment: the old approval no longer counts.
  const withPay = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}&payment=1`)).body.incident.notice.preview;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "no_refund" });
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, includePayment: true, previewHash: withPay.hash })).status, 409);
  noticeResult = { sent: false, held: false, error: "refused" };
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, previewHash: p.hash })).body.incident.notice.last.status, "failed");
  noticeResult = { sent: true, held: false };
  const twice = await Promise.all([1, 2].map(() => call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, previewHash: p.hash })));
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409]); assert.equal(sentNotices.length, 2); assert.notEqual(sentNotices[0].sendKey, sentNotices[1].sendKey);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, previewHash: p.hash })).status, 409);
  for (const m of sentNotices) {
    assert.equal(m.to, "casey@example.invalid");
    for (const t of [m.text, m.html]) assert.doesNotMatch(t, /INTERNALWORD|PRIVATENOTE|never made|denie|no-show|refused|Example Street|UP-[0-9A-F]{6}|fraud/i);
  }
});

test("customer message never announces a refund that has not gone through", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 25 });
  const before = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}&payment=1`)).body.incident.notice.preview;
  assert.doesNotMatch(before.text, /refund/i); assert.equal(before.paymentLineAvailable, false);
  await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
  assert.match((await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}&payment=1`)).body.incident.notice.preview.text, /A refund of £25\.00 has been issued/);
});

test("before the database update is applied, routes say so and nothing else breaks", async () => {
  const old = new DatabaseSync(":memory:");
  for (const f of readdirSync("workers/addresses/migrations/driver-db").sort().filter((x) => x < "0007")) old.exec(readFileSync(`workers/addresses/migrations/driver-db/${f}`, "utf8"));
  const prep = (sql: string, v: unknown[] = []): D1PreparedLike => ({ bind: (...x: unknown[]) => prep(sql, x), first: async <T>() => (old.prepare(sql).get(...(v as never[])) as T) ?? null, all: async <T>() => ({ results: old.prepare(sql).all(...(v as never[])) as T[] }), run: async () => old.prepare(sql).run(...(v as never[])) });
  const e = { ...env, DRIVER_DB: { prepare: (s: string) => prep(s), batch: async () => [] } };
  const h = { headers: { "X-Owner-Key": OWNER } };
  assert.equal((await handleUnsuccessfulPickupRequest(new Request("https://w.test/owner/unsuccessful-pickups", h), e as never, deps))!.status, 503);
  assert.equal((await handleDriverJobsRequest(new Request("https://w.test/owner/driver-jobs", h), e as never, jobDeps))!.status, 200);
});

test("the customer message type stays switched off until the owner approves it", () => {
  assert.doesNotMatch(/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))![1], /unsuccessful_pickup_notice/);
});

void (async () => {
  let failed = 0;
  for (const [name, run] of tests) {
    try {
      await run();
      passed++;
      console.log(`ok   ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}\n     ${error instanceof Error ? error.stack?.split("\n").slice(0, 12).join("\n     ") : error}`);
    }
  }
  assert.ok(!fake.outbound.some((u) => /myairporttaxini\.workers|cgr28\.workers|api\.stripe\.com/.test(u)), "no live address was contacted");
  console.log(`\nunsuccessful pickup: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
