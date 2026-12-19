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
import { updateReturnOfferEmails } from "../workers/addresses/src/booking-settings-store";
import { DRIVER_ACCOUNT_SESSION_HEADER, hashToken, type D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { handleDriverJobsRequest, type DriverJobsDeps } from "../workers/addresses/src/driver-jobs";
import { handleJourneyTransitionRequest } from "../workers/addresses/src/journey-handlers";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handlePaidBookingsListRequest } from "../workers/addresses/src/paid-booking-handlers";
import { handleRefundRequest } from "../workers/addresses/src/refund-handlers";
import { processDueReturnOffers } from "../workers/addresses/src/return-offer-handlers";
import { processDueReviewRequests } from "../workers/addresses/src/review-request-handlers";
import { customerBookingStatus } from "../workers/addresses/src/customer-account-store";
import { getTrackingJob } from "../workers/addresses/src/tracking-store";
import { aroundPickup, handleUnsuccessfulPickupRequest, purgeExpiredIncidents, refreshIncidentRefunds, type UnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups";
import { buildUnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups-wiring";
import { buildOwnerOperationalMetrics, expandOwnerPaidBookingLegs } from "../shared/owner-dashboard-ops";
import { isCompletedWorkBooking, isUpcomingWorkBooking } from "../shared/upcoming-jobs";
import { UNSUCCESSFUL_PICKUP_REASONS, keepUnsuccessfulPickup } from "../shared/unsuccessful-pickup";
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
  // Activate in the fake store before either booking so both clear the new-booking cutoff.
  const keep = clock;
  clock = new Date("2026-12-08T17:59:00Z"); // Fixtures are created at 18:00 UTC on 8 December.
  try { await updateReturnOfferEmails(KV, true); } finally { clock = keep; }
  const failed = await booking({ ...airport, customerEmail: "failed@example.invalid" });
  const control = await booking({ ...airport, customerEmail: "control@example.invalid" });
  await recordIt(failed.ref);
  clock = new Date("2026-12-12T12:00:00Z");
  fake.outbound.length = 0;
  const offers = await processDueReturnOffers(env as never);
  await updateReturnOfferEmails(KV, false);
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
  ]) assert.throws(() => sqlite.exec(sql), /permanent|append-only|not allowed|6 years/, sql);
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

// ---------------------------------------------------------------- correcting a mistake
const correctIt = (id: string, o: Record<string, unknown> = {}) => call("POST", "/owner/unsuccessful-pickups/correct", { id, reason: "Closed the wrong booking by mistake", confirmOwnerKey: OWNER, ...o });
const ordinary = (ref: string, o: Record<string, unknown>, key: string) =>
  handleRefundRequest(new Request("https://w.test/bookings/refund", { method: "POST", headers: { "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: ref, reasonCategory: "other", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: key, ...o }) }), env as never, null);
const rowsOf = (table: string, id: string) => JSON.stringify(sqlite.prepare(`SELECT * FROM ${table} WHERE incident_id = ?`).all(id));
const liveJobs = (ref: string) => sqlite.prepare("SELECT id, driver_id, status FROM driver_jobs WHERE booking_reference = ? AND status IN ('confirmed','on_the_way','arrived')").all(ref) as Array<{ id: string; driver_id: string; status: string }>;
const REPORT_COLUMNS = "id, reference, reason, reported_by, reporter_name, driver_name, scheduled_pickup_at, reported_arrival_at, system_arrival_at, incident_at, waiting_minutes, contact_attempts, customer_response, statement, private_notes, evidence_sha256, created_at, reviewed_at, closing";

test("correction: needs a reason and the owner key, and puts everything back while keeping the report", async () => {
  const b = await booking();
  Object.assign(calendarEvents.get(b.ids[0])!, { colorId: "5" });
  const before = { booking: await paid(b.ref), job: (await getTrackingJob(KV, b.token))!, event: structuredClone(calendarEvents.get(b.ids[0])!) };
  driverRow("cor1", "Dana Driver"); portalJob("job-cor1", "cor1", b.ref);
  const { id, reference } = (await recordIt(b.ref)).body.incident;
  assert.equal(liveJobs(b.ref).length, 0);
  const report = JSON.stringify(sqlite.prepare(`SELECT ${REPORT_COLUMNS} FROM unsuccessful_pickups WHERE id = ?`).get(id));
  const evidence = rowsOf("unsuccessful_pickup_evidence", id); const events = rowsOf("unsuccessful_pickup_events", id).slice(0, -1);
  assert.equal((await correctIt(id, { reason: "oops" })).status, 400);
  assert.equal((await correctIt(id, { confirmOwnerKey: "wrong" })).status, 401);
  assert.equal((await correctIt(id, { confirmOwnerKey: "" })).status, 401);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/correct", { id, reason: "long enough reason", confirmOwnerKey: OWNER }, {})).status, 401);
  assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup", "refused attempts change nothing");
  fake.stripeRefunds = [];
  const r = await correctIt(id);
  assert.equal(r.status, 200, r.raw); assert.equal(r.body.incident.state, "corrected"); assert.equal(r.body.incident.needsFinishing, false, r.raw);
  // The journey is back exactly as it was.
  const rec = await paid(b.ref); const { correctedPickups, unsuccessfulPickups, ...rest } = rec;
  assert.equal(unsuccessfulPickups, undefined); assert.deepEqual(correctedPickups!.map((c) => c.reference), [reference]);
  assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify(before.booking)));
  const job = (await getTrackingJob(KV, b.token))!;
  assert.equal(job.unsuccessfulPickup, undefined); assert.equal(job.journeyStatus, before.job.journeyStatus); assert.equal(job.arrivedPickupAt, before.job.arrivedPickupAt); assert.equal(job.sharingActive, false);
  const ev = calendarEvents.get(b.ids[0])!;
  assert.equal(ev.summary, before.event.summary); assert.equal(ev.colorId, "5"); assert.equal(ev.transparency, "opaque"); assert.deepEqual(ev.start, before.event.start); assert.match(String(ev.description), /^Original diary notes[\s\S]*CORRECTED/);
  assert.deepEqual(liveJobs(b.ref).map((j) => [j.id, j.status]), [["job-cor1", "arrived"]]);
  // The report, evidence and earlier history are untouched; the correction is added.
  assert.equal(JSON.stringify(sqlite.prepare(`SELECT ${REPORT_COLUMNS} FROM unsuccessful_pickups WHERE id = ?`).get(id)), report);
  assert.ok(rowsOf("unsuccessful_pickup_evidence", id).length > evidence.length); assert.ok(rowsOf("unsuccessful_pickup_events", id).startsWith(events));
  assert.equal(r.body.incident.correction.reason, "Closed the wrong booking by mistake");
  assert.equal(fake.stripeRefunds.length, 0);
  for (const sql of ["UPDATE unsuccessful_pickup_corrections SET reason = 'something else'", "DELETE FROM unsuccessful_pickup_corrections", `UPDATE unsuccessful_pickups SET state = 'closed' WHERE id = '${id}'`, `UPDATE unsuccessful_pickups SET decision = 'full' WHERE id = '${id}'`]) assert.throws(() => sqlite.exec(sql), undefined, sql);
  const html = JSON.stringify(r.body.incident.report); assert.match(html, /WITHDRAWN/); assert.match(html, /should not be relied on/); assert.doesNotMatch(html, /Closed the wrong booking/);
  assert.equal((await call("GET", `/owner/unsuccessful-pickups/report.pdf?id=${id}`)).status, 200);
});

test("correction: no refund or message can follow it, an unsent refund decision dies with it, and it can be recorded again", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  const d = await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" });
  fake.stripeRefunds = [];
  assert.equal((await correctIt(id)).status, 200);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", { id, decisionSeq: d.body.incident.decisionSeq, confirm: true, confirmOwnerKey: OWNER })).status, 409);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "full" })).status, 409);
  const p = d.body.incident.notice.preview;
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/notice", { id, approved: true, previewHash: p.hash })).status, 409);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/close", { id })).status, 409);
  // Even a direct call into the refund engine with the corrected incident's id is refused.
  const direct = await handleRefundRequest(new Request("https://w.test/r", { method: "POST", headers: { "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: b.ref, actionKind: "partial_refund_keep_active", amount: 5, reasonCategory: "other", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: "direct-1" }) }), env as never, null, { unsuccessfulPickup: { incidentId: id, reference: "UP-X", leg: "outbound", reason: "other", closedAt: "2026-12-10T09:30:00.000Z" } });
  assert.notEqual((await direct.json() as { ok?: boolean }).ok, true);
  assert.equal(fake.stripeRefunds.length, 0);
  const again = await recordIt(b.ref, { reason: "customer_no_show" });
  assert.equal(again.status, 201, again.raw); assert.notEqual(again.body.incident.id, id); assert.equal((await paid(b.ref)).unsuccessfulPickups!.length, 1);
  // Retrying the old correction must not undo the new incident.
  assert.equal((await correctIt(id)).status, 409); assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup");
  assert.match(String(calendarEvents.get(b.ids[0])!.summary), /^UNSUCCESSFUL PICKUP — Casey/);
  assert.equal((await getTrackingJob(KV, b.token))!.unsuccessfulPickup!.incidentId, again.body.incident.id);
});

test("correction and refund at the same moment: one wins, never both", async () => {
  for (let i = 0; i < 12; i++) {
    const b = await booking();
    const { id } = (await recordIt(b.ref)).body.incident;
    await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 20 });
    fake.stripeRefunds = [];
    const body = await refundBody(id);
    const wait = (n: number) => new Promise((r) => setTimeout(r, n));
    const [r, c] = await Promise.all([wait(i % 3).then(() => call("POST", "/owner/unsuccessful-pickups/refund", body)), wait(i % 4).then(() => correctIt(id))]);
    const { state, refundState } = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
    if (state === "corrected") { assert.equal(fake.stripeRefunds.length, 0, "no refund after a correction"); assert.equal(r.status, 409); assert.equal((await paid(b.ref)).unsuccessfulPickups, undefined); }
    else { assert.equal(c.status, 409); assert.equal(refundState, "successful"); assert.equal(fake.stripeRefunds.length, 1); }
  }
  // Two taps on Correct: one correction, one live job.
  const b = await booking(); driverRow("cor2", "Two Taps"); portalJob("job-cor2", "cor2", b.ref);
  const { id } = (await recordIt(b.ref)).body.incident;
  await Promise.all([correctIt(id), correctIt(id), correctIt(id)]);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM unsuccessful_pickup_corrections WHERE incident_id = ?").get(id) as { n: number }).n, 1);
  assert.equal(liveJobs(b.ref).length, 1); assert.equal((await paid(b.ref)).correctedPickups!.length, 1);
});

test("correction after a refund: says the money stays refunded, and a new decision counts it", async () => {
  const b = await booking();
  const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 30 });
  await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
  const refused = await correctIt(id); assert.equal(refused.status, 409); assert.match(refused.body.error, /£30\.00 has already been refunded and stays refunded/);
  const ok = await correctIt(id, { acknowledgeSent: true }); assert.equal(ok.status, 200, ok.raw); assert.equal(ok.body.incident.correction.refunded_pence, 3000);
  const rec = await paid(b.ref); assert.equal(rec.amountRefunded, 30); assert.equal(rec.refundHistory!.length, 1); assert.equal(rec.operationalStatus, "confirmed");
  fake.stripeRefunds = [];
  const again = (await recordIt(b.ref)).body.incident.id;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id: again, decision: "full" });
  await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(again));
  assert.deepEqual(fake.stripeRefunds.map((r) => r.amount), [7000], "only what was left");
});

test("correction never makes a duplicate job: another driver, a suspended driver, an expired journey", async () => {
  const b = await booking(); driverRow("cor3", "First Driver"); driverRow("cor4", "Second Driver"); portalJob("job-cor3", "cor3", b.ref);
  const { id } = (await recordIt(b.ref)).body.incident;
  portalJob("job-cor4", "cor4", b.ref, "confirmed"); // given to someone else meanwhile
  const r = await correctIt(id); assert.equal(r.status, 200); assert.match(r.body.incident.closing.driverJob.note, /Another driver already has this job/);
  assert.deepEqual(liveJobs(b.ref).map((j) => j.id), ["job-cor4"]);
  const c = await booking(); driverRow("cor5", "Gone Driver"); portalJob("job-cor5", "cor5", c.ref);
  const cid = (await recordIt(c.ref)).body.incident.id;
  sqlite.prepare("UPDATE drivers SET status = 'suspended' WHERE id = 'cor5'").run();
  assert.match((await correctIt(cid)).body.incident.closing.driverJob.note, /no longer approved/); assert.equal(liveJobs(c.ref).length, 0);
  const e = await booking(); const eid = (await recordIt(e.ref)).body.incident.id; const jobs = [...kvData.keys()].length;
  for (const k of [...kvData.keys()]) if (k.includes(e.token)) kvData.delete(k);
  const x = await correctIt(eid); assert.equal(x.status, 200); assert.match(x.body.incident.closing.journey.note, /expired/);
  assert.equal(await getTrackingJob(KV, e.token), null, "no job is made from nothing"); assert.ok([...kvData.keys()].length <= jobs);
});

test("correction: a diary failure is shown and can be finished later", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  fake.calendarFails = true;
  const r = await correctIt(id); assert.equal(r.status, 200); assert.equal(r.body.incident.needsFinishing, true); assert.equal((await paid(b.ref)).operationalStatus, "confirmed");
  fake.calendarFails = false;
  const again = await correctIt(id, { reason: "", confirmOwnerKey: "" }); assert.equal(again.body.incident.needsFinishing, false, again.raw); assert.doesNotMatch(String(calendarEvents.get(b.ids[0])!.summary), /UNSUCCESSFUL/);
});

test("a save that started before the correction can't bring the incident back", async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 });
  const { id } = (await recordIt(b.ref)).body.incident;
  const stale = await paid(b.ref);
  await correctIt(id);
  const merged = keepUnsuccessfulPickup(stale, await paid(b.ref));
  assert.equal(merged.unsuccessfulPickups, undefined); assert.equal(merged.correctedPickups!.length, 1);
});

// ---------------------------------------------------------------- a return with one failed leg

test("return booking, outbound unsuccessful: the return stays live everywhere and can still be cancelled on its own", async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 });
  const ret = JSON.stringify(await getTrackingJob(KV, b.returnToken)); const retEvent = JSON.stringify(calendarEvents.get(b.ids[1]));
  const { id } = (await recordIt(b.ref)).body.incident;
  assert.equal(JSON.stringify(await getTrackingJob(KV, b.returnToken)), ret); assert.equal(JSON.stringify(calendarEvents.get(b.ids[1])), retEvent);
  // Whole-booking actions and the failed leg are refused on the ordinary form.
  fake.stripeRefunds = [];
  for (const [n, o] of [{ actionKind: "cancel_full_refund" }, { actionKind: "cancel_no_refund" }, { actionKind: "full_refund_keep_active" }, { actionKind: "partial_refund_keep_active", amount: 10 }, { actionKind: "mark_external_refund" }, { actionKind: "cancel_leg_partial_refund", cancelLeg: "outbound", trackingToken: b.token, amount: 10 }].entries()) {
    const res = await ordinary(b.ref, o, `ret-${n}`); assert.notEqual((await res.json() as { ok?: boolean }).ok, true, o.actionKind);
  }
  assert.equal(fake.stripeRefunds.length, 0);
  // An incident refund and a cancellation of the return leg, at the same time.
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 60 });
  const body = await refundBody(id);
  const [r, c] = await Promise.all([call("POST", "/owner/unsuccessful-pickups/refund", body), ordinary(b.ref, { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: b.returnToken, amount: 100 }, "ret-cancel")]);
  const cancelled = (await c.json()) as { ok?: boolean; error?: string };
  // Whichever came second is asked to wait; finishing it afterwards must add up exactly.
  if (r.status !== 200) assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", body)).status, 200);
  if (!cancelled.ok) { const z = (await (await ordinary(b.ref, { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: b.returnToken, amount: 100 }, "ret-cancel-2")).json()) as { ok?: boolean; error?: string }; assert.equal(z.ok, true, z.error); }
  const rec = await paid(b.ref);
  const sent = fake.stripeRefunds.reduce((sum, x) => sum + x.amount, 0);
  assert.equal(stripe.get(b.pi)!.refunded, sent); assert.equal(Math.round(rec.amountRefunded! * 100), sent); assert.ok(sent <= 20000);
  assert.equal(fake.stripeRefunds.filter((x) => x.amount === 10000).length, 1); assert.ok(fake.stripeRefunds.length <= 2);
  assert.equal(rec.unsuccessfulPickups!.length, 1); assert.deepEqual(rec.cancelledLegs, ["return"]); assert.equal(rec.operationalStatus, "unsuccessful_pickup", "nothing left to do");
  assert.equal(calendarEvents.get(b.ids[1])!.status, "cancelled"); assert.match(String(calendarEvents.get(b.ids[0])!.summary), /^UNSUCCESSFUL/);
  // Correcting now gives back only the outbound journey.
  const back = await correctIt(id, { acknowledgeSent: true }); assert.equal(back.status, 200, back.raw);
  const after = await paid(b.ref); assert.equal(after.operationalStatus, "confirmed"); assert.deepEqual(after.cancelledLegs, ["return"]); assert.equal(calendarEvents.get(b.ids[1])!.status, "cancelled");
});

test("return booking, both legs unsuccessful, one corrected: only that one comes back", async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100, returnDate: "2026-12-10", returnTime: "08:30" });
  const out = (await recordIt(b.ref)).body.incident.id;
  const back = await call("POST", "/owner/unsuccessful-pickups", { paymentReference: b.ref, leg: "return", ...form({ arrivedAt: "2026-12-10T08:25", incidentAt: "2026-12-10T09:20" }) });
  assert.equal(back.status, 201, back.raw); assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup");
  await correctIt(out);
  const rec = await paid(b.ref); assert.equal(rec.operationalStatus, "confirmed"); assert.deepEqual(rec.unsuccessfulPickups!.map((m) => m.leg), ["return"]);
  assert.equal((await getTrackingJob(KV, b.returnToken))!.journeyStatus, "unsuccessful_pickup"); assert.doesNotMatch(String(calendarEvents.get(b.ids[0])!.summary), /UNSUCCESSFUL/); assert.match(String(calendarEvents.get(b.ids[1])!.summary), /^UNSUCCESSFUL/);
});

// ---------------------------------------------------------------- Stripe

test("Stripe: part refunded separately, unreachable, and disputed", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 40 });
  fake.stripeRefunds = []; fake.stripeUnreachable = true;
  const down = await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id)); assert.notEqual(down.status, 200); assert.equal(fake.stripeRefunds.length, 0);
  fake.stripeUnreachable = false;
  stripe.get(b.pi)!.refunded = 1500; // £15 refunded by hand in Stripe
  const r = await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
  assert.equal(r.status, 200, r.raw); assert.deepEqual(fake.stripeRefunds.map((x) => x.amount), [2500], "only the difference"); assert.equal((await paid(b.ref)).amountRefunded, 40);
  const c = await booking(); const cid = (await recordIt(c.ref)).body.incident.id;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id: cid, decision: "full" });
  stripe.get(c.pi)!.disputed = true; fake.stripeRefunds = [];
  const disputed = await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(cid)); assert.equal(disputed.status, 409); assert.match(disputed.body.error, /dispute/); assert.equal(fake.stripeRefunds.length, 0);
});

test("Stripe is still checked when the old SumUp key is gone", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  await call("POST", "/owner/unsuccessful-pickups/decision", { id, decision: "partial", amount: 40 });
  const body = await refundBody(id); const key = env.SUMUP_API_KEY; stripe.get(b.pi)!.refunded = 4000; fake.stripeRefunds = [];
  env.SUMUP_API_KEY = "";
  try { const r = await call("POST", "/owner/unsuccessful-pickups/refund", body); assert.equal(r.body.refund?.alreadyRefunded, true, r.raw); assert.equal(fake.stripeRefunds.length, 0); } finally { env.SUMUP_API_KEY = key; }
});

test("the ordinary form is refused even when the booking store hasn't caught up", async () => {
  const b = await booking(); const stale = new Map(kvData);
  await recordIt(b.ref);
  kvData.clear(); for (const [k, v] of stale) kvData.set(k, v); // an old copy, as another location may see for up to a minute
  assert.equal((await paid(b.ref)).unsuccessfulPickups, undefined); fake.stripeRefunds = [];
  assert.equal((await ordinary(b.ref, { actionKind: "cancel_full_refund" }, "stale-1")).status, 409); assert.equal(fake.stripeRefunds.length, 0);
});

// ---------------------------------------------------------------- keeping the evidence

test("evidence outlives the 45-day, 90-day and 400-day deletions, and holds no link keys", async () => {
  const b = await booking({ bookerAccessToken: "SECRETBOOKER" }, { pairedToken: "SECRETPAIR" });
  await KV.put(`track:history:${b.token}`, JSON.stringify([]));
  const { id } = (await recordIt(b.ref)).body.incident;
  const stored = (sqlite.prepare("SELECT content FROM unsuccessful_pickup_evidence WHERE incident_id = ?").all(id) as Array<{ content: string }>).map((r) => r.content).join("");
  assert.doesNotMatch(stored, new RegExp(`SECRET|"${b.token}"`));
  const sections = (s: { title: string; rows: unknown[] }[]) => JSON.stringify(s.filter((x) => ["Booking", "Emails sent to the customer", "Journey records", "What was reported"].includes(x.title)));
  const before = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
  // 45 days: the journey job goes. 90 days: the email list goes.
  for (const k of [...kvData.keys()]) if (k.includes(b.token)) kvData.delete(k);
  const emails = fake.emails.splice(0);
  let now = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
  assert.equal(sections(now.report.sections), sections(before.report.sections)); assert.equal(now.evidenceIntact, true);
  // 400 days: the booking goes too.
  for (const k of [...kvData.keys()]) if (k.includes(b.ref) || kvData.get(k)!.includes(b.ref)) kvData.delete(k);
  now = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
  assert.equal(sections(now.report.sections), sections(before.report.sections)); assert.equal((await call("GET", `/owner/unsuccessful-pickups/report.pdf?id=${id}`)).status, 200);
  fake.emails.push(...emails);
});

test("kept for 6 years, then removed completely", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  const row = sqlite.prepare("SELECT * FROM unsuccessful_pickups WHERE id = ?").get(id) as Record<string, unknown>;
  const add = (newId: string, at: string) => {
    const r = { ...row, id: newId, reference: newId, idempotency_key: newId, payment_reference: newId, created_at: at };
    sqlite.prepare(`INSERT INTO unsuccessful_pickups (${Object.keys(r).join(",")}) VALUES (${Object.keys(r).map(() => "?").join(",")})`).run(...(Object.values(r) as never[]));
    sqlite.prepare("INSERT INTO unsuccessful_pickup_events (incident_id, at, actor, kind) VALUES (?, ?, 'owner', 'x')").run(newId, at);
    sqlite.prepare("INSERT INTO unsuccessful_pickup_evidence (incident_id, stage, kind, part, content, sha256, captured_at) VALUES (?, 'reported', 'booking', 0, 'x', 'x', ?)").run(newId, at);
  };
  const years = (n: number, days: number) => { const d = new Date(Date.UTC(2026, 11, 15)); d.setUTCFullYear(d.getUTCFullYear() - n); d.setUTCDate(d.getUTCDate() + days); return d.toISOString(); };
  add("up_old", years(6, -30)); add("up_recent", years(6, 30));
  assert.equal(await purgeExpiredIncidents(env.DRIVER_DB, new Date(Date.UTC(2026, 11, 15))), 1);
  const count = (t: string, i: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${t === "unsuccessful_pickups" ? "id" : "incident_id"} = ?`).get(i) as { n: number }).n;
  for (const t of ["unsuccessful_pickups", "unsuccessful_pickup_events", "unsuccessful_pickup_evidence"]) { assert.equal(count(t, "up_old"), 0, t); assert.equal(count(t, "up_recent"), 1, t); }
  assert.throws(() => sqlite.exec("DELETE FROM unsuccessful_pickup_evidence WHERE incident_id = 'up_recent'"), /kept for 6 years/);
});

test("recorded weeks later: original times are untouched and the write-up time is shown as later", async () => {
  // Same shape as the reference case, recorded 30 days on, then again after the journey job has gone.
  for (const gone of [false, true]) {
    const b = await booking(); const keep = JSON.stringify(await paid(b.ref)); const job = JSON.stringify(await getTrackingJob(KV, b.token));
    if (gone) for (const k of [...kvData.keys()]) if (k.includes(b.token)) kvData.delete(k);
    const was = clock; clock = new Date(gone ? "2027-02-10T10:00:00Z" : "2027-01-09T10:00:00Z");
    try {
      const r = await recordIt(b.ref); assert.equal(r.status, 201, r.raw);
      const i = r.body.incident; assert.equal(i.scheduledPickupAt, "2026-12-10T08:00:00.000Z"); assert.equal(i.decision, "pending"); assert.equal(i.refundState, "none");
      const { unsuccessfulPickups, operationalStatus, ...rest } = await paid(b.ref); const { operationalStatus: _o, ...orig } = JSON.parse(keep);
      assert.deepEqual(JSON.parse(JSON.stringify(rest)), orig, "booking, payment, amendment and their times"); assert.equal(unsuccessfulPickups!.length, 1); assert.equal(operationalStatus, "unsuccessful_pickup");
      if (!gone) { const now = (await getTrackingJob(KV, b.token)) as unknown as Record<string, unknown>; const o = JSON.parse(job); for (const k of Object.keys(o).filter((x) => /At$/.test(x))) assert.equal(now[k], o[k], k); }
      const text = JSON.stringify(i.report); assert.match(text, /Booking confirmed: MAT-/); assert.match(text, /1 recorded before/); assert.match(text, /3D Secure: authenticated/);
      assert.match(text, gone ? /10 Feb 2027/ : /9 Jan 2027/, "recorded date is the real one"); assert.match(text, gone ? /Nobody tapped Arrived/ : /Driver marked as arrived/);
      assert.ok(i.warnings.some((w: string) => /denied booking isn't a no-show/.test(w))); assert.doesNotMatch(i.notice.preview.text, /no.?show|denie|refund/i);
    } finally { clock = was; }
  }
});

test("a real-shaped booking: one change stored twice counts once, paid by Revolut Pay, driver late", async () => {
  const at = "2026-12-09T14:52:07.191Z";
  const b = await booking(
    {
      amendmentHistory: [{ amendmentId: "a", changedAt: at, changedBy: "Customer", before: { tripDate: "2026-12-10", tripTime: "09:00", flightNumber: undefined, passengers: 1, amount: 150 }, after: { tripDate: "2026-12-10", tripTime: "08:00", flightNumber: "EZY644", passengers: 1, amount: 150 } }],
      dateTimeAmendmentHistory: [{ changedAt: at, previousTripDate: "2026-12-10", previousTripTime: "09:00", newTripDate: "2026-12-10", newTripTime: "08:00", changedBy: "Customer", farePreserved: true }],
    },
    { arrivedPickupAt: "2026-12-10T08:23:06.000Z" },
  );
  stripe.get(b.pi)!.revolut = true;
  const r = await recordIt(b.ref, { arrivedAt: "2026-12-10T08:23", incidentAt: "2026-12-10T08:40" }); assert.equal(r.status, 201, r.raw);
  const { report, warnings } = r.body.incident; const rows = report.sections.flatMap((s: { rows: Array<{ label: string; value: string; source?: string }> }) => s.rows) as Array<{ label: string; value: string; source?: string }>;
  assert.equal(rows.find((x) => x.label === "Changes to the booking")!.value, "1 recorded before this incident");
  const change = rows.find((x) => x.label.startsWith("Changed "))!; assert.equal(change.value, "Pickup time: 09:00 to 08:00\nFlight: not given to EZY644"); assert.match(change.source!, /the customer, online/);
  assert.equal(rows.find((x) => x.label === "Paid with")!.value, "Revolut Pay"); assert.ok(!rows.some((x) => x.label === "Card used")); assert.ok(rows.some((x) => /returned no card checks/.test(x.value)));
  assert.ok(warnings.some((w: string) => /Arrived was tapped 23 minutes after the pickup time/.test(w)), warnings.join()); assert.doesNotMatch(JSON.stringify(report), /private note|customer is owed/);
  fake.stripeRefunds = []; await call("POST", "/owner/unsuccessful-pickups/decision", { id: r.body.incident.id, decision: "partial", amount: 10 });
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(r.body.incident.id))).status, 200); assert.equal(fake.stripeRefunds.length, 1);
});

/** Stripe finishes, or fails, the newest refund on a payment. */
const settleInStripe = (pi: string, status: "succeeded" | "failed", reason = "", pencePaid = 0) => { const p = stripe.get(pi)!; const r = p.list!.find((x) => x.status !== "failed" && (!pencePaid || x.amount === pencePaid))!; r.status = status; if (status === "failed") { p.refunded -= r.amount; r.failure_reason = reason; } };
const payRows = (i: { report: { sections: Array<{ rows: Array<{ label: string; value: string }> }> } }) => new Map(i.report.sections.flatMap((x) => x.rows).map((r) => [r.label, r.value]));

test("refund status: a Revolut Pay refund shows pending until Stripe says successful, never before", async () => {
  const b = await booking(); stripe.get(b.pi)!.revolut = true; const { id } = (await recordIt(b.ref)).body.incident;
  await decideIt(id, "partial", 30); fake.stripeRefunds = [];
  const r = await sendIt(id); assert.equal(r.status, 200, r.raw); assert.equal(r.body.incident.refundState, "pending");
  assert.equal(r.body.incident.money.pending, 30); assert.equal(payRows(r.body.incident).get("Refunded so far"), "Nothing refunded"); assert.match(payRows(r.body.incident).get("Refund in progress")!, /£30\.00 sent, not yet confirmed/);
  const list = (await call("GET", "/owner/unsuccessful-pickups")).body.incidents.find((x: { id: string }) => x.id === id); assert.equal(list.refundState, "pending");
  const notice = (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}&payment=1`)).body.incident.notice.preview; assert.doesNotMatch(notice.text, /refund of/i, "the customer message doesn't announce it either");
  assert.equal((await sendIt(id)).body.refund.alreadyRefunded, true); assert.equal((await decideIt(id, "full")).status, 409, "no new decision while it is pending"); assert.deepEqual(amounts(), [3000]);
  settleInStripe(b.pi, "succeeded");
  const done = (await call("POST", "/owner/unsuccessful-pickups/refund-status", { id })).body.incident;
  assert.equal(done.refundState, "successful"); assert.equal(done.money.pending, 0); assert.equal(payRows(done).get("Refunded so far"), "£30.00"); assert.ok(!payRows(done).has("Refund in progress"));
  assert.ok(done.history.some((h: { kind: string }) => h.kind === "refund_confirmed")); assert.equal((await decideIt(id, "full")).status, 200);
});

test("refund status: Stripe fails it later; the owner is told, the total is put right, and one retry sends it once", async () => {
  const b = await booking(); stripe.get(b.pi)!.revolut = true; const { id } = (await recordIt(b.ref)).body.incident;
  await decideIt(id, "partial", 30); fake.stripeRefunds = []; const oldSeq = (await sendIt(id)).body.incident.decisionSeq;
  settleInStripe(b.pi, "failed", "expired_or_canceled_card"); alerts.length = 0;
  await Promise.all([1, 2, 3].map(() => call("POST", "/owner/unsuccessful-pickups/refund-status", { id })));
  const i = await show(id); assert.equal(i.refundState, "failed"); assert.equal(i.money.refunded, 0); assert.equal(i.money.pending, 0); assert.equal(i.money.refundableHere, 100);
  assert.equal(alerts.filter((a) => /refund failed/i.test(a)).length, 1, "one alert"); assert.match(payRows(i).get("Failed refund")!, /£30\.00.*did not reach the customer/);
  const rec = await paid(b.ref); assert.equal(rec.amountRefunded, 0); assert.equal(rec.refundsFailedAtProcessor!.length, 1, "taken off once"); assert.equal(rec.operationalStatus, "unsuccessful_pickup"); assert.deepEqual(amounts(), [3000], "nothing re-sent by itself");
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id, { decisionSeq: oldSeq }))).status, 409, "the old button can't send it");
  await later(3, async () => {
    const body = await refundBody(id); const rs = await Promise.all([1, 2, 3, 4].map(() => call("POST", "/owner/unsuccessful-pickups/refund", body)));
    assert.equal(rs.filter((r) => r.status === 200 && !r.body.refund.alreadyRefunded).length, 1, rs.map((r) => r.raw.slice(0, 120)).join("|")); assert.deepEqual(amounts(), [3000, 3000]);
    settleInStripe(b.pi, "succeeded"); const ok = (await call("POST", "/owner/unsuccessful-pickups/refund-status", { id })).body.incident; assert.equal(ok.refundState, "successful"); assert.equal(ok.money.refunded, 30); assert.equal((await paid(b.ref)).amountRefunded, 30);
  });
});

test("refund status: a successful card refund that fails days later is found by the timer, without opening the screen", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "full"); fake.stripeRefunds = [];
  assert.equal((await sendIt(id)).body.incident.refundState, "successful"); alerts.length = 0; settleInStripe(b.pi, "failed");
  await later(60, async () => { await refreshIncidentRefunds(env as never, deps); assert.equal(alerts.length, 0, "successful ones are checked once a day"); });
  await later(5 * 24 * 60, async () => { for (let n = 0; n < 8; n++) await refreshIncidentRefunds(env as never, deps); assert.equal(alerts.filter((a) => /refund failed/i.test(a)).length, 1); assert.equal((await show(id)).refundState, "failed"); assert.equal((await paid(b.ref)).amountRefunded, 0); });
  assert.deepEqual(amounts(), [10000]);
});

test("refund status: after a failed card refund Stripe refuses the card for good; the owner is told plainly, with no Stripe codes", async () => {
  const b = await booking(); const pi = stripe.get(b.pi)!; pi.timed = "fail"; const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 15); fake.stripeRefunds = []; await sendIt(id);
  await later(3, async () => {
    assert.equal((await show(id)).refundNeedsAnotherWay, false); const r = await sendIt(id); assert.equal(r.status, 409); assert.match(r.body.error, /won't send another refund to this card/); assert.doesNotMatch(r.body.error, /ch_|card_/);
    const i = await show(id); assert.equal(i.refundState, "failed"); assert.equal(i.refundNeedsAnotherWay, true); assert.equal(i.money.refunded, 0); assert.deepEqual(amounts(), [1500]);
  });
});

test("refund status: only what failed is sent again when part was refunded in Stripe itself", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 50); fake.stripeRefunds = []; stripe.get(b.pi)!.refunded = 2000;
  await sendIt(id); assert.deepEqual(amounts(), [3000]); settleInStripe(b.pi, "failed", "", 3000); await call("POST", "/owner/unsuccessful-pickups/refund-status", { id });
  await later(3, async () => { const r = await sendIt(id); assert.equal(r.status, 200, r.raw); assert.deepEqual(amounts(), [3000, 3000]); assert.equal((await paid(b.ref)).amountRefunded, 50); });
});

test("refund status: a refund made in Stripe itself that fails is sent again only for that part", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 50); fake.stripeRefunds = []; stripe.get(b.pi)!.refunded = 2000;
  await sendIt(id); settleInStripe(b.pi, "failed", "", 2000); assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund-status", { id })).body.incident.refundState, "failed"); assert.equal((await paid(b.ref)).amountRefunded, 30);
  await later(3, async () => { const r = await sendIt(id); assert.equal(r.status, 200, r.raw); assert.deepEqual(amounts(), [3000, 2000]); assert.equal((await paid(b.ref)).amountRefunded, 50); });
});

test("refund status: Stripe can't be asked: shown as not confirmed, then put right", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 30); const real = deps.stripeRefunds; deps.stripeRefunds = async () => null;
  try { const r = await sendIt(id); assert.equal(r.body.incident.refundState, "unconfirmed"); assert.equal(r.body.incident.money.pending, 30); } finally { deps.stripeRefunds = real; }
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/refund-status", { id })).body.incident.refundState, "successful");
});

test("refund status: both journeys refunded, one fails: only that one is affected", async () => {
  const { b, out, ret } = await bothFailed(); await decideIt(out, "partial", 50); await decideIt(ret, "partial", 40); fake.stripeRefunds = [];
  await sendIt(out); await sendIt(ret); settleInStripe(b.pi, "failed"); // the newest: the return's £40
  await call("POST", "/owner/unsuccessful-pickups/refund-status", { id: ret }); await call("POST", "/owner/unsuccessful-pickups/refund-status", { id: out });
  assert.equal((await show(ret)).refundState, "failed"); assert.equal((await show(out)).refundState, "successful"); assert.equal((await paid(b.ref)).amountRefunded, 50);
});

test("refund status: failure after a correction is recorded and the owner told, and nothing can be sent from the corrected incident", async () => {
  const b = await booking(); stripe.get(b.pi)!.revolut = true; const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 30); await sendIt(id);
  const asks = await call("POST", "/owner/unsuccessful-pickups/correct", { id, reason: "Closed the wrong booking", confirmOwnerKey: OWNER }); assert.equal(asks.status, 409); assert.match(asks.body.error, /already with Stripe and can't be stopped/);
  assert.equal((await call("POST", "/owner/unsuccessful-pickups/correct", { id, reason: "Closed the wrong booking", confirmOwnerKey: OWNER, acknowledgeSent: true })).status, 200);
  alerts.length = 0; settleInStripe(b.pi, "failed"); await call("POST", "/owner/unsuccessful-pickups/refund-status", { id });
  assert.equal((await paid(b.ref)).amountRefunded, 0); assert.equal(alerts.filter((a) => /refund failed/i.test(a)).length, 1); assert.equal((await sendIt(id)).status, 409);
});

test("GPS copy: only the part around the pickup is kept, not where the driver set off from", () => {
  const p = (t: string) => ({ lat: 54, lng: -5, recordedAt: `2026-12-10T${t}:00.000Z`, driverName: "X", speedMps: 3, accuracyMeters: 8 });
  const kept = aroundPickup([p("07:00"), p("07:40"), p("07:50"), p("08:20"), p("11:00")], "2026-12-10T07:52:00.000Z", "2026-12-10T08:00:00.000Z");
  assert.deepEqual(kept, [{ lat: 54, lng: -5, recordedAt: "2026-12-10T07:40:00.000Z", accuracyMeters: 8 }, { lat: 54, lng: -5, recordedAt: "2026-12-10T07:50:00.000Z", accuracyMeters: 8 }, { lat: 54, lng: -5, recordedAt: "2026-12-10T08:20:00.000Z", accuracyMeters: 8 }]);
});

// ---------------------------------------------------------------- found by the independent review (15 Dec 2026)
const later = async <T>(minutes: number, run: () => Promise<T>): Promise<T> => { const was = clock; clock = new Date(clock.getTime() + minutes * 60_000); try { return await run(); } finally { clock = was; } };
const bothFailed = async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100, returnDate: "2026-12-10", returnTime: "08:30" });
  const out = (await recordIt(b.ref)).body.incident.id as string;
  const back = await call("POST", "/owner/unsuccessful-pickups", { paymentReference: b.ref, leg: "return", ...form({ arrivedAt: "2026-12-10T08:25", incidentAt: "2026-12-10T09:20" }) }); assert.equal(back.status, 201, back.raw);
  return { b, out, ret: back.body.incident.id as string };
};
const decideIt = (id: string, decision: string, amount?: number) => call("POST", "/owner/unsuccessful-pickups/decision", { id, decision, amount });
const sendIt = async (id: string) => call("POST", "/owner/unsuccessful-pickups/refund", await refundBody(id));
const show = async (id: string) => (await call("GET", `/owner/unsuccessful-pickups/detail?id=${id}`)).body.incident;
const amounts = () => fake.stripeRefunds.map((r) => r.amount);

test("review 1: each journey's refund is paid in full, whatever else is refunded on the booking", async () => {
  const { b, out, ret } = await bothFailed();
  assert.equal((await decideIt(out, "partial", 50)).status, 200); assert.equal((await decideIt(ret, "partial", 50)).status, 200);
  fake.stripeRefunds = [];
  assert.equal((await sendIt(out)).status, 200);
  const soon = await sendIt(ret); assert.equal(soon.status, 409); assert.match(soon.body.error, /Wait two minutes/, "Stripe merges equal refunds within a minute");
  await later(3, async () => { const r = await sendIt(ret); assert.equal(r.status, 200, r.raw); });
  assert.deepEqual(amounts(), [5000, 5000]); assert.equal((await show(out)).money.incidentRefunded, 50); assert.equal((await show(ret)).money.incidentRefunded, 50); assert.equal((await paid(b.ref)).amountRefunded, 100);
  // Other journey cancelled with its own refund after the decision was saved.
  const c = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 }); const id = (await recordIt(c.ref)).body.incident.id;
  await decideIt(id, "partial", 60); fake.stripeRefunds = [];
  assert.equal(((await (await ordinary(c.ref, { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: c.returnToken, amount: 100 }, "rv1")).json()) as { ok: boolean }).ok, true);
  const r = await sendIt(id); assert.equal(r.status, 200, r.raw); assert.deepEqual(amounts(), [10000, 6000]);
  // "Full" follows what is left instead of asking for more than there is.
  const d = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 }); const did = (await recordIt(d.ref)).body.incident.id;
  await decideIt(did, "full"); fake.stripeRefunds = [];
  await ordinary(d.ref, { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: d.returnToken, amount: 80 }, "rv2");
  assert.equal((await sendIt(did)).status, 200); assert.deepEqual(amounts(), [8000, 12000]); assert.equal(stripe.get(d.pi)!.refunded, 20000);
});

test("review 2: a declined refund never locks the booking", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  await decideIt(id, "partial", 40); fake.stripeRefunds = []; fake.stripeFails = true;
  assert.notEqual((await sendIt(id)).status, 200); fake.stripeFails = false;
  assert.equal((await decideIt(id, "partial", 30)).status, 409, "a minute to be sure of Stripe's answer");
  await later(2, async () => { assert.equal((await decideIt(id, "partial", 30)).status, 200); const r = await sendIt(id); assert.equal(r.status, 200, r.raw); });
  assert.deepEqual(amounts(), [3000]);
  // The same after a correction: the ordinary form works again.
  const c = await booking(); const cid = (await recordIt(c.ref)).body.incident.id; await decideIt(cid, "partial", 40); fake.stripeFails = true; await sendIt(cid); fake.stripeFails = false; fake.stripeRefunds = [];
  await later(2, async () => { const k = await correctIt(cid); assert.equal(k.status, 200, k.raw); assert.equal((await ordinary(c.ref, { actionKind: "cancel_full_refund" }, "rv3")).status, 200); });
  assert.deepEqual(amounts(), [10000]);
});

test("review 3: Stripe refunds but its reply is lost: counted, never repeated, and recorded truthfully", async () => {
  const b = await booking(); const { id } = (await recordIt(b.ref)).body.incident;
  await decideIt(id, "partial", 40); fake.stripeRefunds = []; fake.stripeLosesReply = true;
  assert.notEqual((await sendIt(id)).status, 200); fake.stripeLosesReply = false; assert.deepEqual(amounts(), [4000]);
  await later(2, async () => {
    const no = await decideIt(id, "no_refund"); assert.equal(no.status, 409, no.raw); assert.match(no.body.error, /£40\.00 has already been refunded/);
    const r = await sendIt(id); assert.equal(r.body.refund?.alreadyRefunded, true, r.raw); assert.deepEqual(amounts(), [4000]); assert.equal((await show(id)).money.incidentRefunded, 40);
    await decideIt(id, "full"); const rest = await sendIt(id); assert.equal(rest.status, 200, rest.raw); assert.deepEqual(amounts(), [4000, 6000]); assert.equal((await show(id)).money.incidentRefunded, 100);
  });
  const c = await booking(); const cid = (await recordIt(c.ref)).body.incident.id; await decideIt(cid, "partial", 40); fake.stripeLosesReply = true; await sendIt(cid); fake.stripeLosesReply = false;
  await later(2, async () => {
    const k = await correctIt(cid); assert.equal(k.status, 409); assert.equal(k.body.needsAcknowledgement, true);
    const ok = await correctIt(cid, { acknowledgeSent: true }); assert.equal(ok.status, 200, ok.raw); assert.equal(ok.body.incident.correction.refunded_pence, 4000);
  });
});

test("review 4: an open offer to drivers is withdrawn, and can't be accepted on a closed journey", async () => {
  const b = await booking();
  const offer = (id: string) => sqlite.prepare("INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES (?, ?, 'outbound', 'fixed', '2026-12-10', 'open', '2099-01-01T00:00:00Z', 'x')").run(id, b.ref);
  offer("rv-offer"); const r = await recordIt(b.ref); assert.match(r.body.incident.closing.driverJob.note, /withdrawn/);
  assert.equal((sqlite.prepare("SELECT status FROM job_offers WHERE id = 'rv-offer'").get() as { status: string }).status, "withdrawn"); assert.equal(liveJobs(b.ref).length, 0);
  assert.match(readFileSync("workers/addresses/src/driver-jobs.ts", "utf8"), /async function confirmJob[\s\S]{0,1600}This journey has been closed\./);
});

test("review 5: a diary mark left by an earlier incident is never reported as finished", async () => {
  const b = await booking(); const ev = () => calendarEvents.get(b.ids[0])!; const title = ev().summary;
  const one = (await recordIt(b.ref)).body.incident.id; fake.calendarFails = true; assert.equal((await correctIt(one)).body.incident.needsFinishing, true); fake.calendarFails = false;
  const two = (await recordIt(b.ref)).body.incident; assert.equal(two.needsFinishing, false); assert.equal(ev().summary, `UNSUCCESSFUL PICKUP — ${title}`, "marked once"); assert.match(String(ev().description), new RegExp(two.reference));
  const done = await correctIt(two.id); assert.equal(done.body.incident.needsFinishing, false, done.raw); assert.equal(ev().summary, title); assert.equal(ev().transparency, "opaque");
});

test("review 6: an incident marker lost from the booking is noticed and can be put back", async () => {
  const b = await booking(); const clean = await paid(b.ref); const { id } = (await recordIt(b.ref)).body.incident;
  for (const [k, v] of kvData) if (v.includes(b.ref) && v.includes("unsuccessfulPickups")) kvData.set(k, JSON.stringify({ ...JSON.parse(v), unsuccessfulPickups: undefined, operationalStatus: clean.operationalStatus }));
  await later(5, async () => { assert.equal((await show(id)).needsFinishing, true); assert.equal((await call("POST", "/owner/unsuccessful-pickups/close", { id })).body.incident.needsFinishing, false); });
  assert.equal((await paid(b.ref)).operationalStatus, "unsuccessful_pickup");
});

test("review 7: who is emailed. Other journey cancelled: yes. Refund from an incident: no. Customer sees Closed, not Cancelled", async () => {
  const b = await booking({ returnJourney: true, amount: 200, outboundFare: 100, returnFare: 100 }); const { id } = (await recordIt(b.ref)).body.incident;
  const tries = () => fake.outbound.filter((u) => /mailchannels|resend|web3forms|formsubmit/i.test(u)).length;
  await decideIt(id, "partial", 20); assert.equal((await sendIt(id)).status, 200); assert.equal((await paid(b.ref)).refundHistory!.at(-1)!.customerEmailStatus, "skipped");
  const before = tries(); const c = (await (await ordinary(b.ref, { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: b.returnToken, amount: 50 }, "rv7")).json()) as { ok: boolean }; assert.equal(c.ok, true);
  assert.notEqual((await paid(b.ref)).refundHistory!.at(-1)!.customerEmailStatus, "skipped", "the customer's cancellation email is attempted"); assert.ok(tries() > before);
  assert.equal(customerBookingStatus((await paid(b.ref)), clock), "closed");
});

test("real store delay: right after a refund an old copy of the booking is never used to work out what is owed", async () => {
  const { b, out, ret } = await bothFailed();
  await decideIt(out, "partial", 50); await decideIt(ret, "partial", 70); fake.stripeRefunds = [];
  const old = new Map(kvData); assert.equal((await sendIt(out)).status, 200); const fresh = new Map(kvData);
  const use = (m: Map<string, string>) => { kvData.clear(); for (const [k, v] of m) kvData.set(k, v); };
  use(old); // what another Cloudflare location can return for up to a minute
  const view = await show(out); assert.equal(view.money.refunded, 50, "the owner sees the true total straight away"); assert.equal(view.money.incidentRefunded, 50);
  for (const r of [await sendIt(ret), await decideIt(ret, "partial", 80), await correctIt(ret)]) { assert.equal(r.status, 409, r.raw); assert.match(r.body.error, /still being saved everywhere/); }
  assert.deepEqual(amounts(), [5000]);
  use(fresh); const r = await sendIt(ret); assert.equal(r.status, 200, r.raw); assert.deepEqual(amounts(), [5000, 7000]); assert.equal((await paid(b.ref)).amountRefunded, 120);
});

test("an old copy of the booking, just after a refund: the report agrees with the status, and a quick failure keeps the refund's history", async () => {
  const b = await booking(); stripe.get(b.pi)!.revolut = true; const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 30); fake.stripeRefunds = [];
  const old = new Map(kvData); await sendIt(id); const fresh = new Map(kvData);
  const see = (copy: Map<string, string>) => { kvData.clear(); for (const [k, v] of copy) kvData.set(k, v); };
  const ask = async () => (await call("POST", "/owner/unsuccessful-pickups/refund-status", { id })).body.incident;
  see(old); assert.equal(payRows(await ask()).get("Refunded so far"), "Nothing refunded", "still pending"); settleInStripe(b.pi, "succeeded");
  await later(0.2, async () => { const i = await ask(); assert.equal(i.refundState, "successful"); assert.equal(payRows(i).get("Refunded so far"), "£30.00"); assert.equal(payRows(i).get("Retained"), "£70.00"); });
  settleInStripe(b.pi, "failed", "expired_or_canceled_card");
  await later(0.5, async () => { await ask(); assert.equal((await paid(b.ref)).refundsFailedAtProcessor, undefined, "an old copy is never saved over the refund"); });
  see(fresh);
  await later(1, async () => { const i = await ask(); assert.equal(i.refundState, "failed"); assert.equal(payRows(i).get("Refunded so far"), "Nothing refunded"); const rec = await paid(b.ref); assert.equal(rec.amountRefunded, 0); assert.ok(rec.refundHistory!.some((e) => e.idempotencyKey.startsWith(`up-${id}`) && e.processorFailedAt), "its history entry is kept"); });
  assert.deepEqual(amounts(), [3000]);
});

test("the store's save limit and lag: a refund neither stops part-way nor loses the incident", async () => {
  const b = await booking(); const before = new Map(kvData); const { id } = (await recordIt(b.ref)).body.incident; await decideIt(id, "partial", 20);
  kvData.clear(); for (const [k, v] of before) kvData.set(k, v); // the refund's location hasn't seen the incident yet
  const put = KV.put.bind(KV); let n = 0; (KV as unknown as { put: unknown }).put = async (k: string, v: string) => { if (k.includes(b.ref) && ++n % 4 === 2) throw new Error("KV PUT failed: 429 Too Many Requests"); return put(k, v); };
  fake.stripeRefunds = [];
  try { const r = await sendIt(id); assert.equal(r.status, 200, r.raw); } finally { (KV as unknown as { put: unknown }).put = put; }
  assert.deepEqual(amounts(), [2000]); const rec = await paid(b.ref); assert.equal(rec.amountRefunded, 20); assert.equal(rec.operationalStatus, "unsuccessful_pickup"); assert.equal(rec.unsuccessfulPickups!.length, 1);
});

test("the database update leaves every existing row alone, and the previous version still runs on it", async () => {
  const dir = "workers/addresses/migrations/driver-db/";
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(dir).sort().filter((x) => x < "0007")) db.exec(readFileSync(dir + f, "utf8"));
  db.exec("INSERT INTO drivers (id, name, email, status, created_at, updated_at) VALUES ('m1', 'A', 'a@example.invalid', 'approved', 'x', 'x'); INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES ('mo', 'r', 'outbound', 'direct', '2026-12-10', 'assigned', 'x', 'x'); INSERT INTO driver_jobs (id, offer_id, booking_reference, leg, driver_id, fee_pence, trip_date, created_at) VALUES ('mj', 'mo', 'r', 'outbound', 'm1', 4500, '2026-12-10', 'x');");
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((t) => t.name);
  const schema = () => JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'unsuccessful%' AND name <> 'driver_jobs' AND tbl_name NOT LIKE 'unsuccessful%' ORDER BY name").all());
  const before = [schema(), ...tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()))];
  for (const f of ["0007_unsuccessful_pickups.sql", "0008_unsuccessful_pickup_refund_status.sql"]) db.exec(readFileSync(dir + f, "utf8"));
  assert.deepEqual([schema(), ...tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all().map((r) => { const { closed_as, ...o } = r as Record<string, unknown>; return o; })))], before);
  db.exec("UPDATE driver_jobs SET status = 'on_the_way' WHERE id = 'mj'"); // what the previous version writes
  assert.doesNotMatch(readFileSync(`${dir}0007_unsuccessful_pickups.sql`, "utf8").replace(/--.*$/gm, "").replace(/BEFORE (UPDATE|DELETE)[\s\S]*?END;/g, ""), /\b(DROP|DELETE|UPDATE|RENAME)\b/i, "additive only");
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

test("the publishing step leaves the dashboard's request addresses alone", () => {
  for (const f of ["src/lib/unsuccessful-pickups-api.ts", "src/components/UnsuccessfulPickupForm.tsx", "src/components/owner-mobile/OwnerIncidentsScreen.tsx"])
    assert.doesNotMatch(readFileSync(f, "utf8"), /=\s*["']\/(owner|driver|track|contact|tours|terms|images)\//, `${f}: assigned paths are rewritten as page links on the live site`);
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
