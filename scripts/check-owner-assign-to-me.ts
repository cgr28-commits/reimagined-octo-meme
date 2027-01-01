/**
 * "Assign to me" in the Owner Dashboard (#1411). The real handlers on in-memory storage and the real driver database schema.
 * Fictional people only; every outside call is recorded and refused.
 * Run: npm run test:safe -- scripts/check-owner-assign-to-me.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import type { D1Like, D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { filterJobsForSession } from "../workers/addresses/src/driver-assignment-utils";
import { handleDriverAssignRequest, handleDriverDeassignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { getBookingJob, saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { listDurableDriverPay } from "../workers/addresses/src/driver-pay-store";
import { saveDriverVehicleProfile } from "../workers/addresses/src/driver-vehicle-store";
import { saveOwnerAccountProfile } from "../workers/addresses/src/owner-profile-store";
import { handleOwnerSelfAssignRequest } from "../workers/addresses/src/owner-self-assign-handlers";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference, getTrackingJob, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { fullFareForLeg } from "../shared/owner-self-assign";
import type { PaidBookingRecord } from "../shared/paid-booking-record";

const calls: Array<{ url: string; body: string }> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  calls.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? "") });
  return Response.json({ id: "fictional-email" });
}) as typeof fetch;

let passed = 0;
const ok = (name: string) => { passed++; console.log(`OK  ${name}`); };

const rows = new Map<string, string>();
let failWrites = false;
const kv = {
  get: async (key: string, type?: string | { type?: string }) => {
    const value = rows.get(key) ?? null;
    return value !== null && (type === "json" || (type as { type?: string })?.type === "json") ? JSON.parse(value) : value;
  },
  put: async (key: string, value: string) => { if (failWrites) throw new Error("storage down"); rows.set(key, String(value)); },
  delete: async (key: string) => { rows.delete(key); },
  list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ keys: [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
} as unknown as KVNamespace;

const sqlite = new DatabaseSync(":memory:");
for (const file of readdirSync("workers/addresses/migrations/driver-db").sort()) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}`, "utf8"));
const make = (sql: string, values: unknown[] = []): D1PreparedLike => ({
  bind: (...v: unknown[]) => make(sql, v),
  first: async <T>() => (sqlite.prepare(sql).get(...(values as never[])) as T) ?? null,
  all: async <T>() => ({ results: sqlite.prepare(sql).all(...(values as never[])) as T[] }),
  run: async () => sqlite.prepare(sql).run(...(values as never[])),
}) as D1PreparedLike;
const db = { prepare: (sql: string) => make(sql), batch: async () => [] } as unknown as D1Like;

const env = { TRACKING_STORE: kv, DRIVER_DB: db, OWNER_ACCESS_KEY: "test-owner", DRIVER_ACCESS_KEY: "test-driver", DRIVER_NAME: "Sam", RESEND_API_KEY: "re_test_invented" };
const at = (e: object, method: string, headers: Record<string, string>, body?: unknown, path = "/owner/self-assign") =>
  handleOwnerSelfAssignRequest(new Request(`https://worker.example${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), e as never, null);
const OWNER = { "X-Owner-Key": "test-owner" };
type Listed = { token: string; state: string; reason?: string; farePence?: number; estimatedSplit?: boolean; recordedFarePence?: number };
const list = async () => (await (await at(env, "GET", OWNER)).json()) as { profiles: Array<{ profileKey: string }>; jobs: Listed[] };
const take = async (token: string, expectedFarePence: number, extra: object = {}, e: object = env) => {
  const r = await at(e, "POST", OWNER, { token, profileKey: "robin-sample", expectedFarePence, ...extra });
  return { status: r.status, body: (await r.json()) as { ok?: boolean; error?: string; alreadyMine?: boolean; customerDetails?: string } };
};

const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + n * 86_400_000));
let n = 0;
async function book(extra: Partial<PaidBookingRecord> = {}) {
  n++;
  const c = fictionalCustomer(0);
  const record = {
    paymentReference: `ASSIGNTEST${n}`, checkoutId: `checkout-test-${n}`, amount: 60, currency: "GBP", amountPaidLabel: "£60.00", originalAmount: 60,
    customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile, tripLabel: "Transfer", pickupLabel: c.address, dropoffLabel: "Belfast International Airport",
    returnJourney: false, tripDate: day(5), tripTime: "10:00", passengers: 2, suitcases: 2, status: "paid", createdAt: new Date().toISOString(), calendarEventIds: [], ...extra,
  } as PaidBookingRecord;
  await savePaidBookingRecord(kv, record);
  await createTrackingJobFromBooking(kv, { ...record, customerMobile: record.mobileNumber } as never, record.paymentReference);
  const jobs = await findTrackingJobsByPaymentReference(kv, record.paymentReference);
  const leg = (l: string) => jobs.find((j) => (j.journeyLeg ?? "outbound") === l)!;
  return { record, outbound: leg("outbound")?.token, ret: leg("return")?.token };
}
const shown = async (token: string) => (await list()).jobs.find((j) => j.token === token)!;

const me = fictionalCustomer(2); // Robin Sample, the owner in these tests
const other = fictionalCustomer(3);
const car = { make: "Skoda", model: "Superb", colour: "Black" };

async function main() {
  const first = await book();

  // ── Who may use it ───────────────────────────────────────────────────────────────────────────
  for (const [who, headers, path] of [
    ["nobody", {}, undefined], ["driver key", { "X-Driver-Key": "test-driver" }, undefined], ["wrong key", { "X-Owner-Key": "nope" }, undefined],
    ["driver session", { "X-Driver-Session": "dps_abc" }, undefined], ["driver session beside the owner key", { ...OWNER, "X-Driver-Session": "dps_abc" }, undefined],
    ["owner key in the address", {}, "/owner/self-assign?key=test-owner"], ["owner key in both", OWNER, "/owner/self-assign?key=test-owner"],
  ] as Array<[string, Record<string, string>, string | undefined]>) {
    for (const method of ["GET", "POST"]) assert.equal((await at(env, method, headers, method === "POST" ? { token: first.outbound } : undefined, path)).status, 401, `${who} ${method}`);
  }
  assert.equal((await at({ ...env, OWNER_ACCESS_KEY: undefined }, "GET", { "X-Driver-Key": "test-driver" })).status, 401);
  assert.equal((await getTrackingJob(kv, first.outbound))!.assignedDriverName, undefined);
  ok("Only the owner key works; a driver key or any driver session is refused, even with no owner key configured");

  // ── Which profile ────────────────────────────────────────────────────────────────────────────
  assert.deepEqual((await list()).profiles, [], "no owner profile, no profiles");
  await saveOwnerAccountProfile(kv, { displayName: me.name, email: me.email, mobile: me.mobile, registration: "TST 1000", ...car } as never);
  await saveDriverVehicleProfile(kv, { profileKey: me.name, displayName: me.name, email: "robin.other@example.com", mobile: me.mobile, registration: "TST 1000", ...car } as never);
  await saveDriverVehicleProfile(kv, { profileKey: other.name, displayName: other.name, email: other.email, mobile: other.mobile, registration: "TST 2000", ...car } as never);
  await saveDriverVehicleProfile(kv, { profileKey: "Robin Sample Senior", displayName: me.name, email: "robin.senior@example.com", mobile: "07700 900777", registration: "TST 3000", ...car } as never);
  const keys = (await list()).profiles.map((p) => p.profileKey);
  assert.equal(keys[0], "robin-sample");
  assert.ok(!keys.includes("morgan-example") && !keys.includes("robin-sample-senior"), "a namesake with other details is not him");
  assert.equal((await take(first.outbound, 6000, { profileKey: "morgan-example" })).status, 403);
  assert.equal((await take(first.outbound, 6000, { profileKey: "robin-sample-senior" })).status, 403);
  ok("Only his own complete profiles, matched on email, mobile or registration; a namesake is refused");

  // ── Taking one ───────────────────────────────────────────────────────────────────────────────
  assert.deepEqual([(await shown(first.outbound)).state, (await shown(first.outbound)).farePence], ["available", 6000]);
  assert.equal((await take(first.outbound, 5000)).status, 409, "a fare he wasn't shown is refused");
  const paidBefore = rows.get("booking:ref:ASSIGNTEST1");
  calls.length = 0;
  const done = await take(first.outbound, 6000);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const job = (await getTrackingJob(kv, first.outbound))!;
  assert.equal(job.assignmentStatus, "accepted");
  assert.equal(job.assignedDriverProfileKey, "robin-sample");
  assert.equal(job.ownerAllocation?.farePence, 6000);
  assert.deepEqual(Object.keys(job).filter((k) => k.startsWith("driverPay")), [], "no driver pay on the journey");
  assert.deepEqual(await listDurableDriverPay(kv), [], "nothing in the driver payment ledger");
  assert.equal(rows.get("booking:ref:ASSIGNTEST1"), paidBefore, "the payment record is untouched");
  assert.ok(calls.every((c) => !/stripe|sumup/i.test(c.url)), "no payment call");
  ok("Accepted at once under his profile with the full fare; no driver pay, no ledger row, no payment call");

  const visible = (profileKey: string, driverName: string) => filterJobsForSession([job], { authorized: true, role: "driver", profileKey, driverName }).length;
  assert.equal(visible("robin-sample", me.name), 1);
  assert.equal(visible("morgan-example", other.name), 0);
  ok("It now shows in his own My Jobs and in no other driver's");

  const customerEmails = () => calls.filter((c) => c.body.includes(fictionalCustomer(0).email)).length;
  assert.equal(done.body.customerDetails, "sent");
  assert.equal(customerEmails(), 1, "one customer email");
  assert.ok(!calls.some((c) => /\/driver-accept\/|£60/.test(c.body)), "no acceptance request, no fare in any message");
  const again = await take(first.outbound, 6000);
  assert.deepEqual([again.status, again.body.alreadyMine, again.body.customerDetails], [200, true, "already_sent"]);
  assert.equal(customerEmails(), 1, "a second tap sends nothing more");
  assert.equal((await getTrackingJob(kv, first.outbound))!.ownerAllocation?.at, job.ownerAllocation?.at, "one allocation");
  ok("The customer is told once; a second tap changes nothing and sends nothing");

  const twice = await book();
  const both = await Promise.all([take(twice.outbound, 6000), take(twice.outbound, 6000)]);
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal((await getTrackingJob(kv, twice.outbound))!.ownerAllocation?.farePence, 6000);
  assert.deepEqual(await listDurableDriverPay(kv), []);
  ok("Two taps at the same moment still leave one allocation and no pay");

  // ── Other drivers ────────────────────────────────────────────────────────────────────────────
  for (const status of ["pending", "accepted"] as const) {
    const b = await book();
    const j = (await getTrackingJob(kv, b.outbound))!;
    Object.assign(j, { assignedDriverName: other.name, assignedDriverProfileKey: "morgan-example", assignmentStatus: status, driverPayAmountPence: 4000, driverPayAmount: "£40.00", driverPayStatus: "pending" });
    await saveTrackingJob(kv, j);
    const before = rows.get(`track:job:${b.outbound}`) ?? JSON.stringify(await getTrackingJob(kv, b.outbound));
    const r = await take(b.outbound, 6000);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /Morgan Example/);
    assert.equal(JSON.stringify(await getTrackingJob(kv, b.outbound)), before, "their job and pay are untouched");
  }
  ok("Another driver's offered or accepted journey is never taken; he is told who has it");

  const declined = await book();
  const dj = (await getTrackingJob(kv, declined.outbound))!;
  Object.assign(dj, { assignedDriverName: other.name, assignedDriverProfileKey: "morgan-example", assignmentStatus: "declined", declinedAt: new Date().toISOString(), driverPayAmountPence: 4000, driverPayAmount: "£40.00", driverPayStatus: "pending" });
  await saveTrackingJob(kv, dj);
  const bookingJob = (id: string, extra: object) => saveBookingJob(kv, { id, createdAt: new Date().toISOString(), status: "paid", kind: "booking-request", paymentReference: id, customerName: "Alex Example", customerEmail: "", customerMobile: "", tripLabel: "", pickupLabel: "", dropoffLabel: "", returnJourney: false, tripDate: day(5), tripTime: "10:00", passengers: 1, suitcases: 0, vehicle: "", ...extra } as never);
  await bookingJob(declined.record.paymentReference, { driverAssignmentStatus: "declined", driverFirstName: other.name, driverAcceptToken: "old-link", driverPayAmount: "£40.00", assignedLeg: "outbound" });
  assert.equal((await take(declined.outbound, 6000)).status, 200);
  const dAfter = (await getTrackingJob(kv, declined.outbound))!;
  assert.deepEqual([dAfter.driverPayAmountPence, dAfter.declinedAt, dAfter.assignedDriverName], [undefined, undefined, me.name]);
  const bAfter = (await getBookingJob(kv, declined.record.paymentReference))!;
  assert.deepEqual([bAfter.driverFirstName, bAfter.driverAssignmentStatus, bAfter.driverPayAmount, bAfter.driverAcceptToken], [me.name, "accepted", undefined, undefined]);
  ok("After a driver declines he can take it; their pay figure and old acceptance link are cleared");

  const byEmail = await book();
  await bookingJob(byEmail.record.paymentReference, { driverAssignmentStatus: "pending", driverFirstName: other.name });
  assert.match((await take(byEmail.outbound, 6000)).body.error!, /Morgan Example already has this booking/);
  const offered = await book();
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const offer = sqlite.prepare("INSERT INTO job_offers (id, booking_reference, leg, mode, trip_date, status, expires_at, created_at) VALUES (?, ?, 'outbound', 'fixed', ?, 'open', ?, ?)");
  offer.run("offer-1", offered.record.paymentReference, day(5), iso(3_600_000), iso(0));
  assert.match((await take(offered.outbound, 6000)).body.error!, /on offer to drivers/);
  const expired = await book();
  offer.run("offer-2", expired.record.paymentReference, day(5), iso(-3_600_000), iso(-7_200_000));
  assert.equal((await take(expired.outbound, 6000)).status, 200, "an expired offer doesn't block");
  const down = await book();
  const failed = await take(down.outbound, 6000, {}, { ...env, DRIVER_DB: { prepare: () => { throw new Error("database down"); } } });
  assert.equal(failed.status, 503);
  assert.ok(!/database down/.test(failed.body.error!));
  assert.equal((await getTrackingJob(kv, down.outbound))!.assignmentStatus ?? "unassigned", "unassigned");
  ok("A booking held by email, or on offer in the Driver Portal, is refused; if the portal can't be read, nothing changes");

  failWrites = true;
  assert.equal((await take(down.outbound, 6000)).status, 503);
  failWrites = false;
  assert.equal((await take(down.outbound, 6000)).body.alreadyMine, false);
  ok("A failed save is reported as not confirmed, and can be tried again");

  // ── Which journeys ───────────────────────────────────────────────────────────────────────────
  for (const [name, extra, reason] of [
    ["cancelled", { status: "cancelled" }, /not confirmed and paid/], ["refunded", { status: "refunded" }, /not confirmed and paid/],
    ["operationally cancelled", { operationalStatus: "cancelled" }, /cancelled/], ["test booking", { isRefundTest: true }, /test booking/],
    ["change awaiting payment", { pendingAmendment: { status: "awaiting_payment" } }, /waiting for payment/],
    ["figures that don't agree", { amount: 45 }, /figures/], ["part of a golf package", { golfJourneyCount: 3 }, /several journeys/],
  ] as Array<[string, object, RegExp]>) {
    const b = await book(extra as Partial<PaidBookingRecord>);
    assert.match((await take(b.outbound, 6000)).body.error!, reason, name);
    const s = await shown(b.outbound);
    assert.equal(s.state, "blocked", `${name}: the list agrees`);
  }
  const moved = await book();
  await savePaidBookingRecord(kv, { ...moved.record, tripTime: "12:00" });
  assert.match((await take(moved.outbound, 6000)).body.error!, /hasn't caught up/);
  const past = await book();
  const late = await handleOwnerSelfAssignRequest(new Request("https://worker.example/owner/self-assign", { method: "POST", headers: OWNER, body: JSON.stringify({ token: past.outbound, profileKey: "robin-sample", expectedFarePence: 6000 }) }), env as never, null, () => new Date(Date.now() + 6 * 86_400_000));
  assert.match(((await late.json()) as { error: string }).error, /has passed/);
  const closed = await book();
  await saveTrackingJob(kv, { ...(await getTrackingJob(kv, closed.outbound))!, journeyStatus: "completed" });
  assert.match((await take(closed.outbound, 6000)).body.error!, /completed/);
  const unpaid = await book();
  rows.delete(`booking:ref:${unpaid.record.paymentReference}`);
  assert.match((await take(unpaid.outbound, 6000)).body.error!, /no confirmed payment/);
  assert.equal((await take("missing", 6000)).status, 404);
  ok("Cancelled, refunded, unpaid, test, changed, past, completed and unclear bookings are refused, with the reason shown");

  // ── The fare ─────────────────────────────────────────────────────────────────────────────────
  const fares = (b: Partial<PaidBookingRecord>) => {
    const r = { amount: 60, amountPaidLabel: "£60.00", originalAmount: 60, returnJourney: false, ...b } as PaidBookingRecord;
    return (["outbound", "return"] as const).map((l) => { const f = fullFareForLeg(r, l); return f.ok ? f.farePence : null; });
  };
  assert.equal(fares({ amount: 60.1, amountPaidLabel: "£60.10", originalAmount: 60.1 })[0], 6010, "pence kept");
  assert.equal(fares({ amount: 55, expressDropOffFee: 5 })[0], 6000, "airport charge included");
  assert.equal(fares({ amountRefunded: 10 })[0], 5000, "less a part refund");
  assert.equal(fares({ amount: 50, refundDueAmount: 10 })[0], 5000, "less a refund still due");
  assert.equal(fares({ amount: 75, originalAmount: 60, amountPaidLabel: "£75.00", additionalPayments: [{ amount: 15 }] as never })[0], 7500, "with a top-up");
  const deposit = { paymentMethod: "DEPOSIT_CASH", amount: 20, amountPaidLabel: "£20.00", originalAmount: 20, totalFare: 100, onlineAmountPaid: 20, cashBalanceDue: 80 } as const;
  assert.equal(fares(deposit)[0], 10000, "the whole fare, never just the deposit");
  assert.equal(fares({ ...deposit, cashBalanceDue: 70 })[0], null, "deposit figures that don't add up");
  assert.equal(fares({ ...deposit, totalFare: undefined })[0], null);
  const ret = { returnJourney: true, amount: 120, amountPaidLabel: "£120.00", originalAmount: 120 } as const;
  assert.deepEqual(fares({ ...ret, outboundFare: 70, returnFare: 50 }), [7000, 5000]);
  assert.deepEqual(fares({ ...ret, outboundFare: 65, returnFare: 50, outboundAirportAccessChargeGbp: 5 }), [7000, 5000], "each journey keeps its own charge");
  assert.deepEqual(fares({ ...ret, amount: 120.01, amountPaidLabel: "£120.01", originalAmount: 120.01 }), [6001, 6000], "no separate prices: halves add up to the penny");
  assert.deepEqual(fares({ ...ret, amountRefunded: 20 }), [null, null], "a refunded return booking is not guessed");
  ok("Fares: pence, airport charges, top-ups, refunds, deposits and both halves of a return booking");

  const unsplit = await book({ ...ret, returnDate: day(8), returnTime: "18:00" } as never);
  const half = await take(unsplit.outbound, 6000);
  assert.equal(half.status, 409);
  assert.match(half.body.error!, /no separate price/);
  assert.deepEqual([(await shown(unsplit.outbound)).state, (await shown(unsplit.outbound)).farePence], ["blocked", 6000], "half is shown as a guide");
  assert.equal((await getTrackingJob(kv, unsplit.outbound))!.ownerAllocation, undefined);
  ok("A guessed half of a return booking is shown as a guide and never recorded");

  const r = await book({ ...ret, returnDate: day(8), returnTime: "18:00", outboundFare: 70, returnFare: 50 } as never);
  await bookingJob(r.record.paymentReference, { returnJourney: true, driverAssignmentStatus: "accepted", driverFirstName: other.name, assignedLeg: "outbound", driverPayAmount: "£40.00" });
  const savedBooking = JSON.stringify(await getBookingJob(kv, r.record.paymentReference));
  assert.equal((await take(r.outbound, 7000)).status, 409, "the outbound is the other driver's");
  assert.equal((await take(r.ret, 5000)).status, 200);
  assert.equal(JSON.stringify(await getBookingJob(kv, r.record.paymentReference)), savedBooking, "the outbound driver's record is untouched");
  assert.equal((await getTrackingJob(kv, r.outbound))!.ownerAllocation, undefined);
  ok("Return bookings: one journey is taken on its own, and the other driver keeps theirs");

  // ── Afterwards ───────────────────────────────────────────────────────────────────────────────
  const post = (path: string, body: object) => new Request(`https://worker.example${path}`, { method: "POST", headers: OWNER, body: JSON.stringify(body) });
  assert.equal((await handleDriverDeassignRequest(post("/driver/deassign", { token: first.outbound }), env as never, null)).status, 200);
  assert.equal((await getTrackingJob(kv, first.outbound))!.ownerAllocation, undefined);
  await handleDriverAssignRequest(post("/driver/assign", { token: twice.outbound, driverProfileKey: "morgan-example", driverFirstName: other.name, driverEmail: other.email, driverMobile: other.mobile, driverCarMake: "Skoda", driverCarModel: "Superb", driverCarColour: "Black", driverReg: "TST 2000", driverPayAmount: "40" }), env as never, null);
  const handed = (await getTrackingJob(kv, twice.outbound))!;
  assert.deepEqual([handed.ownerAllocation, handed.driverPayAmountPence], [undefined, 4000]);
  ok("Taking it off himself, or giving it to another driver, removes his allocation; their pay works as before");

  // ── The page ─────────────────────────────────────────────────────────────────────────────────
  const page = readFileSync("src/app/driver/DriverPageClient.tsx", "utf8");
  assert.equal(page.match(/<OwnerAssignToMePanel/g)?.length, 1);
  assert.match(page, /\{isOwnerPortal && !isDemoOwnerSession \? <OwnerAssignToMePanel ownerKey=\{savedKey\} \/> : null\}/, "the classic dashboard only");
  assert.ok(page.indexOf("<OwnerAssignToMePanel") > page.indexOf('id="owner-tool-panel-jobs"'));
  assert.match(page, /\(isOwnerPortal \? readRememberedOwnerKey\(\) : ""\)/, "the Driver App never reads the remembered owner key");
  assert.equal(page.match(/readRememberedOwnerKey\(\)/g)?.length, 2, "read in that one place (and defined once)");
  assert.match(readFileSync("src/components/owner-mobile/OwnerMobileApp.tsx", "utf8"), /assignToMe=\{sample \? null : <OwnerAssignToMePanel/);
  assert.ok(!readFileSync("src/app/driver-portal/DriverPortalClient.tsx", "utf8").includes("OwnerAssignToMePanel"));
  assert.match(readFileSync("workers/addresses/src/index.ts", "utf8"), /isOwnerSelfAssignPath\(url\.pathname\)/);
  ok("It is in the Owner Dashboard only; the Driver App has no Assign to me and never reads the remembered owner key");
  console.log(`\ncheck-owner-assign-to-me: all ${passed} groups passed.`);
}
main().catch((error) => { console.error(error); process.exit(1); });
