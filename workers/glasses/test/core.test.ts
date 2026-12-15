import assert from "node:assert/strict";
import { test } from "node:test";
import { DRIVER_FORBIDDEN_FINANCIAL_KEYS } from "../../../shared/driver-job-sanitize";
import { buildOwnerOperationalMetrics } from "../../../shared/owner-dashboard-ops";
import { decideAction, type ActionLedger } from "../src/core/actions";
import type { ActionRequest, Snapshot } from "../src/core/contract";
import { approvePairing, authenticate, completePairing, memoryStore, PAIRING_TTL_MS, revokeDevice, SESSION_IDLE_MS, SESSION_MAX_MS, startPairing, type Wearer } from "../src/core/sessions";
import { DEFAULT_GLASSES_SETTINGS, DEMO_GLASSES_SETTINGS, normalizeGlassesSettings, type GlassesSettings } from "../src/core/settings";
import { buildSnapshot, WRITE_ACTIONS_RELEASED, type SnapshotContext } from "../src/core/snapshot";
import { DEMO_START, demoData } from "../src/demo/data";

const OWNER: Wearer = { role: "owner", driverKey: "owner", name: "Owner" };
const SAM: Wearer = { role: "driver", driverKey: "sam", name: "Sam" };
const ALEX: Wearer = { role: "driver", driverKey: "alex", name: "Alex" };
const ON: GlassesSettings = { ...DEMO_GLASSES_SETTINGS, eligibleDriverKeys: ["sam", "alex"] };
const ctx = (wearer: Wearer, patch: Partial<SnapshotContext> = {}): SnapshotContext => ({ wearer, settings: ON, now: new Date(DEMO_START), writesReleased: false, ...patch });
const snap = (wearer: Wearer, patch?: Partial<SnapshotContext>) => buildSnapshot(demoData(), ctx(wearer, patch));
const ids = (s: Snapshot) => s.journeys.map((j) => j.id).sort();

test("everything ships switched off, and bad settings fall back to off", () => {
  const flat = JSON.stringify({ ...DEFAULT_GLASSES_SETTINGS, readOnly: undefined });
  assert.ok(!flat.includes("true"));
  assert.equal(DEFAULT_GLASSES_SETTINGS.readOnly, true);
  for (const bad of [null, undefined, "x", 4, {}, { enabled: "true", readOnly: "false", alerts: { booking: 1 }, refreshSeconds: 1, showFinancials: "yes" }]) {
    assert.deepEqual(normalizeGlassesSettings(bad), DEFAULT_GLASSES_SETTINGS);
  }
});

test("pairing: the code alone opens nothing, works once and expires", async () => {
  const store = memoryStore();
  const p = await startPairing(store, 0);
  assert.equal(p.code.length, 8);
  assert.deepEqual(await completePairing(store, p, 1), { state: "waiting" });
  assert.equal(approvePairing(store, ON, { code: p.code.toLowerCase(), wearer: OWNER }, 2).ok, true);
  assert.equal(approvePairing(store, ON, { code: p.code, wearer: ALEX }, 2).ok, false, "an approved code cannot be re-pointed");
  assert.equal((await completePairing(store, { code: p.code, deviceSecret: "gds_guess" }, 3)).state, "expired");
  const done = await completePairing(store, p, 3);
  assert.equal(done.state, "paired");
  assert.equal((await completePairing(store, p, 4)).state, "expired");
  const late = await startPairing(store, 0);
  assert.equal(approvePairing(store, ON, { code: late.code, wearer: OWNER }, PAIRING_TTL_MS).ok, false);
  assert.equal((await completePairing(store, late, PAIRING_TTL_MS)).state, "expired");
});

test("pairing needs the master switch and a listed driver", async () => {
  const store = memoryStore();
  const p = await startPairing(store, 0);
  assert.equal(approvePairing(store, DEFAULT_GLASSES_SETTINGS, { code: p.code, wearer: OWNER }, 1).ok, false);
  assert.equal(approvePairing(store, { ...ON, eligibleDriverKeys: [] }, { code: p.code, wearer: SAM }, 1).ok, false);
});

async function paired(wearer: Wearer) {
  const store = memoryStore();
  const p = await startPairing(store, 0);
  approvePairing(store, ON, { code: p.code, wearer }, 0);
  const done = await completePairing(store, p, 0);
  assert.ok(done.state === "paired");
  return { store, ...done };
}

test("sessions: secrets are stored hashed; revoking, switching off, idling and age all end access", async () => {
  const { store, sessionToken, deviceId } = await paired(SAM);
  assert.ok(!JSON.stringify([...store.devices.values()]).includes(sessionToken));
  const ask = (settings = ON, now = 1, token: string | null = sessionToken) => authenticate(store, settings, token, now);
  assert.equal((await ask()).ok, true);
  assert.deepEqual(await ask(ON, 1, null), { ok: false, reason: "unknown_device" });
  assert.deepEqual(await ask(ON, 1, "gls_wrong"), { ok: false, reason: "unknown_device" });
  assert.deepEqual(await ask({ ...ON, enabled: false }), { ok: false, reason: "glasses_off" });
  assert.deepEqual(await ask({ ...ON, eligibleDriverKeys: ["alex"] }), { ok: false, reason: "driver_not_eligible" });
  assert.deepEqual(await ask(ON, 1 + SESSION_IDLE_MS), { ok: false, reason: "expired" });
  for (let t = 1; t < SESSION_MAX_MS; t += SESSION_IDLE_MS / 2) await ask(ON, t);
  assert.deepEqual(await ask(ON, SESSION_MAX_MS), { ok: false, reason: "expired" }, "daily use does not extend the 30-day limit");
  const second = await paired(SAM);
  assert.equal(revokeDevice(second.store, second.deviceId, 2), true);
  assert.deepEqual(await authenticate(second.store, ON, second.sessionToken, 3), { ok: false, reason: "revoked" });
  assert.equal(revokeDevice(store, "missing", 2), false);
  assert.ok(deviceId);
});

test("drivers receive only their own jobs", () => {
  assert.deepEqual(ids(snap(SAM)), ["j3", "j4"]);
  assert.deepEqual(ids(snap(ALEX)), ["j6"]);
  assert.equal(snap(OWNER).todayConfirmed, 6);
  assert.equal(snap(OWNER).todayRemaining, 5);
});

test("a driver's data holds no fare, contact detail, money, alert or Smart Journey information", () => {
  const data = demoData();
  for (const who of [SAM, ALEX]) {
    const s = buildSnapshot(data, ctx(who));
    const text = JSON.stringify(s);
    for (const j of data.journeys) {
      assert.ok(!text.includes(j.quotedPrice), `${who.name} received ${j.quotedPrice}`);
      assert.ok(!text.includes(j.paymentReference!));
    }
    for (const secret of ["07000", "@example.com", "Deposit", "Paid in full"]) assert.ok(!text.includes(secret), secret);
    for (const key of DRIVER_FORBIDDEN_FINANCIAL_KEYS) assert.ok(!text.includes(`"${key}"`), key);
    assert.deepEqual([s.money.state, s.alerts.state, s.smartJourney.state], ["off", "off", "off"]);
    assert.ok(s.journeys.every((j) => j.fare === null));
  }
});

test("no glasses, owner's included, receive phone numbers, emails or payment references", () => {
  const text = JSON.stringify(snap(OWNER));
  for (const secret of ["07000", "@example.com", "DEMO-PAY", "not-a-real-password"]) assert.ok(!text.includes(secret), secret);
});

test("the privacy switches remove data on the server, not just from view", () => {
  const hidden = JSON.stringify(snap(OWNER, { settings: { ...ON, showCustomerDetails: false, showFinancials: false } }));
  for (const j of demoData().journeys) {
    assert.ok(!hidden.includes(j.customerName), j.customerName);
    assert.ok(!hidden.includes(j.quotedPrice), j.quotedPrice);
    if (!j.pickupArea.includes("Belfast") && !j.pickupArea.includes("Dublin")) assert.ok(!hidden.includes(j.pickupLabel));
  }
  assert.ok(!hidden.includes("£"));
});

test("money matches the dashboard's own calculation and leaves test bookings out", () => {
  const data = demoData();
  const s = snap(OWNER);
  assert.ok(s.money.state === "ok");
  const dashboard = buildOwnerOperationalMetrics({ paidBookings: data.bookings!.filter((b) => !b.paymentReference.startsWith("REFUND-TEST-")), now: new Date(DEMO_START) });
  assert.equal(s.money.data.today, `£${dashboard.today.earnedRevenueGbp.toFixed(2)}`);
  assert.equal(s.money.data.week, `£${dashboard.week.earnedRevenueGbp.toFixed(2)}`);
  assert.equal(s.money.data.month, `£${dashboard.month.earnedRevenueGbp.toFixed(2)}`);
  assert.deepEqual(s.money.data.completed, { today: dashboard.today.journeysCompleted, week: dashboard.week.journeysCompleted, month: dashboard.month.journeysCompleted });
  assert.equal(s.money.data.today, "£48.00");
  assert.equal(s.money.data.tomorrowConfirmed, "£234.00");
  assert.equal(s.money.data.outstandingTotal, "£307.00");
});

test("money still matches with returns, cancelled legs, month ends and late-evening completions", () => {
  const base = { createdAt: "2026-11-20T10:00:00.000Z", status: "paid" };
  const bookings = [
    { ...base, paymentReference: "R1", amount: 200, returnJourney: true, tripDate: "2026-12-01", returnDate: "2026-12-15", outboundFare: 110, returnFare: 90, outboundJourneyStatus: "completed", outboundCompletedAt: "2026-12-01T00:10:00.000Z", returnJourneyStatus: "completed", returnCompletedAt: "2026-12-15T07:00:00.000Z" },
    { ...base, paymentReference: "R2", amount: 151, returnJourney: true, tripDate: "2026-12-13", returnDate: "2026-12-30", outboundJourneyStatus: "completed", outboundCompletedAt: "2026-12-13T23:50:00.000Z", cancelledLegs: ["return" as const] },
    { ...base, paymentReference: "R3", amount: 80, tripDate: "2026-11-30", journeyStatus: "completed", journeyCompletedAt: "2026-11-30T23:59:00.000Z" },
    { ...base, paymentReference: "R4", amount: 70, tripDate: "2026-12-14", status: "cancelled", journeyStatus: "completed", journeyCompletedAt: "2026-12-14T12:00:00.000Z" },
    { ...base, paymentReference: "R5", amount: 60.55, tripDate: "2026-12-14", journeyStatus: "completed", journeyCompletedAt: "2026-12-14T12:00:00.000Z" },
  ];
  const s = buildSnapshot({ ...demoData(), bookings }, ctx(OWNER));
  const d = buildOwnerOperationalMetrics({ paidBookings: bookings, now: new Date(DEMO_START) });
  assert.ok(s.money.state === "ok");
  for (const k of ["today", "week", "month"] as const) {
    assert.equal(s.money.data[k], `£${d[k].earnedRevenueGbp.toFixed(2)}`, k);
    assert.equal(s.money.data.completed[k], d[k].journeysCompleted, k);
  }
});

test("a refresh stays quick", () => {
  const data = demoData();
  buildSnapshot(data, ctx(OWNER));
  const t = performance.now();
  buildSnapshot(data, ctx(OWNER));
  assert.ok(performance.now() - t < 100);
});

test("a failed load is reported as failed, never as £0.00", () => {
  const s = buildSnapshot({ ...demoData(), bookings: null, alerts: null }, ctx(OWNER));
  assert.deepEqual([s.money, s.alerts], [{ state: "failed" }, { state: "failed" }]);
  assert.ok(!JSON.stringify(s).includes("£0"));
  const missing = demoData();
  delete missing.bookings!.find((b) => b.status === "awaiting_payment")!.amount;
  const partial = buildSnapshot(missing, ctx(OWNER));
  assert.ok(partial.money.state === "ok" && partial.money.data.outstandingTotal === null);
});

test("Smart Journey follows its own switch and its own pricing rules", () => {
  const data = demoData();
  const s = buildSnapshot(data, ctx(OWNER));
  assert.ok(s.smartJourney.state === "ok");
  const [good, possible, provisional] = s.smartJourney.data;
  assert.equal(good.fare?.offer, "£143.00");
  assert.equal(good.emptyMilesSaved, 89);
  assert.equal(possible.fare, null);
  assert.equal(provisional.fare, null);
  data.smartJourney.ownerEnabled = false;
  assert.equal(buildSnapshot(data, ctx(OWNER)).smartJourney.state, "off");
});

test("alerts follow their switches, and a job with no driver raises its own", () => {
  const all = snap(OWNER).alerts;
  assert.ok(all.state === "ok" && all.data.some((a) => a.kind === "unassigned" && a.journeyId === "j5"));
  const off = snap(OWNER, { settings: { ...ON, alerts: DEFAULT_GLASSES_SETTINGS.alerts } }).alerts;
  assert.ok(off.state === "ok" && off.data.length === 0);
});

/* ---------- status changes ---------- */
const step = (patch: Partial<ActionRequest> = {}): ActionRequest => ({ journeyId: "j3", action: "start_tracking", expectedStatus: "idle", idempotencyKey: "k1", confirmed: true, ...patch });
const open = (wearer: Wearer) => ctx(wearer, { writesReleased: true, settings: { ...ON, readOnly: false } });
const job = (id = "j3") => demoData().journeys.find((j) => j.id === id)!;
const wifi = demoData().wifi;

test("status changes are locked in this build, whatever the owner's switch says", () => {
  assert.equal(WRITE_ACTIONS_RELEASED, false);
  const r = decideAction(step(), job(), ctx(SAM, { settings: { ...ON, readOnly: false }, writesReleased: WRITE_ACTIONS_RELEASED }), wifi, new Map());
  assert.ok(!r.ok && r.reason === "writes_off");
  const readOnly = decideAction(step(), job(), ctx(SAM, { writesReleased: true }), wifi, new Map());
  assert.ok(!readOnly.ok && readOnly.reason === "writes_off");
});

test("a step needs confirming, the right driver, the right status and the right order", () => {
  const why = (r: ReturnType<typeof decideAction>) => (r.ok ? "ok" : r.reason);
  assert.equal(why(decideAction(step({ confirmed: false }), job(), open(SAM), wifi, new Map())), "not_confirmed");
  assert.equal(why(decideAction(step({ idempotencyKey: "" }), job(), open(SAM), wifi, new Map())), "not_confirmed");
  assert.equal(why(decideAction(step(), job(), open(ALEX), wifi, new Map())), "not_yours");
  assert.equal(why(decideAction(step(), undefined, open(SAM), wifi, new Map())), "not_yours");
  assert.equal(why(decideAction(step({ expectedStatus: "tracking" }), job(), open(SAM), wifi, new Map())), "status_changed");
  assert.equal(why(decideAction(step({ action: "complete_journey" }), job(), open(SAM), wifi, new Map())), "not_allowed");
  assert.equal(why(decideAction(step(), { ...job(), assignmentStatus: "pending" }, open(SAM), wifi, new Map())), "not_allowed");
});

test("a repeated request is answered once and applied once", () => {
  const ledger: ActionLedger = new Map();
  const j = job();
  const first = decideAction(step(), j, open(SAM), wifi, ledger);
  assert.ok(first.ok && first.apply === "tracking" && !first.duplicate);
  j.journeyStatus = "tracking";
  const again = decideAction(step(), j, open(SAM), wifi, ledger);
  assert.ok(again.ok && again.duplicate && again.apply === undefined);
  const reused = decideAction(step({ action: "arrived_pickup", expectedStatus: "tracking" }), j, open(SAM), wifi, ledger);
  assert.ok(!reused.ok, "one key cannot be reused for a different step");
});

test("Customer collected appears only for the driver set up for Guest Wi-Fi", () => {
  const at = (id: string, who: Wearer) => {
    const data = demoData();
    data.journeys.find((j) => j.id === id)!.journeyStatus = "arrived_pickup";
    return buildSnapshot(data, ctx(who)).journeys.find((j) => j.id === id)!;
  };
  assert.deepEqual(at("j2", OWNER).controls.map((c) => c.label), ["Customer collected"]);
  assert.ok(at("j2", OWNER).wifiNote);
  assert.deepEqual(at("j3", SAM).controls.map((c) => c.label), ["Journey completed"]);
  assert.equal(at("j3", SAM).wifiNote, null);
});
