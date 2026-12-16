import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
// The Worker runtime module does not exist in Node; only its class names are needed here.
registerHooks({
  resolve: (specifier, context, next) => (specifier === "cloudflare:workers" ? { url: "data:text/javascript,export class WorkerEntrypoint{constructor(c,e){this.ctx=c;this.env=e}};export class DurableObject{}", shortCircuit: true } : next(specifier, context)),
});
const { areaOf, toJourney, toMoneyBookings } = await import("../../worker/adapt");
const { readOnlyStore } = await import("../../worker/reader");
const { buildSeedRecords, memoryKv } = await import("../../worker/staging-seed");
const { getPaidBookingRecord } = await import("../../../addresses/src/paid-booking-store");
const { listTrackingJobsForDateRange } = await import("../../../addresses/src/tracking-store");
const { TAP_WIFI_SETTINGS_KEY } = await import("../../../addresses/src/tap-wifi-invite");
const { addDaysYmd, londonYmd } = await import("../../../../shared/upcoming-jobs");

test("the area shown while details are hidden is never a street address", () => {
  for (const [label, area] of [
    ["Belfast International Airport", "Belfast International"], ["Dublin Airport, Terminal 2", "Dublin Airport"], ["14 Sample Park, Lisburn, BT28 1AA", "Lisburn"], ["14 Sample Park, Lisburn BT28 1AA, UK", "Lisburn"],
    ["1 Test Street, Newry, Co. Down, Northern Ireland", "Newry"], ["14 Sample Park", "Address in details"], ["Flat 2, 9 Example Road", "Address in details"], ["", "Address in details"],
  ]) assert.equal(areaOf(label), area, label);
});

test("the booking store can be read but not written", () => {
  const { kv } = memoryKv();
  const { store, reads } = readOnlyStore(kv);
  assert.throws(() => store.put("a", "b"), /may not write/);
  assert.throws(() => store.delete("a"), /may not write/);
  void store.get("a");
  assert.equal(reads(), 1);
});

test("the Wi-Fi settings key matches the booking system's", () => assert.equal(TAP_WIFI_SETTINGS_KEY, "tap:guest-wifi-settings"));

async function seeded() {
  const now = Date.parse("2026-12-15T09:00:00Z");
  const { data, kv } = memoryKv();
  for (const [k, v] of await buildSeedRecords(now)) data.set(k, v);
  const today = londonYmd(new Date(now));
  const jobs = await listTrackingJobsForDateRange(kv, addDaysYmd(today, -8), addDaysYmd(today, 1));
  const paid = new Map((await Promise.all(jobs.map((j) => getPaidBookingRecord(kv, j.paymentReference!)))).map((p) => [p!.paymentReference, p!]));
  return { jobs, paid };
}

test("real-shaped records become glasses journeys without contact details", async () => {
  const { jobs, paid } = await seeded();
  assert.equal(jobs.length, 9);
  const views = jobs.map((j) => toJourney(j, paid.get(j.paymentReference!))!);
  const text = JSON.stringify(views) + JSON.stringify(toMoneyBookings(jobs, paid).map((b) => ({ ...b, paymentReference: "" })));
  for (const secret of ["07700", "@example.com", "GLASSES-DEMO"]) assert.ok(!text.includes(secret), secret);
  assert.ok(!JSON.stringify(toMoneyBookings(jobs, paid)).includes("Testerton"));
  const airport = views.find((v) => v.customerReference === "MAT-0102")!;
  assert.equal(airport.collection?.flightNumber, "ZZ418");
  assert.equal(airport.collection?.meetAndGreet, true);
  assert.equal(airport.collection?.bookedArrival, airport.collectAt);
  assert.equal(views.find((v) => v.customerReference === "MAT-0104")!.collection?.airport, "Dublin, Terminal 1");
  assert.equal(views.find((v) => v.customerReference === "MAT-0103")!.paymentLabel, "£175.00 cash to collect");
});

test("cancelled and refunded journeys are dropped, refunded-but-running ones are kept", async () => {
  const { jobs, paid } = await seeded();
  const job = jobs.find((j) => j.paymentReference === "GLASSES-DEMO-102")!;
  const base = paid.get("GLASSES-DEMO-102")!;
  const gone = (patch: object) => toJourney(job, { ...base, ...patch })!.cancelled;
  assert.equal(gone({}), false);
  assert.equal(gone({ status: "cancelled" }), true);
  assert.equal(gone({ status: "refunded" }), true);
  assert.equal(gone({ cancelledLegs: ["outbound"] }), true);
  assert.equal(gone({ cancelledLegs: ["return"] }), false);
  assert.equal(gone({ status: "refunded_active" }), false);
  assert.equal(toJourney({ ...job, paymentReference: "REFUND-TEST-9" }, { ...base, paymentReference: "REFUND-TEST-9" }), null);
});

test("the invented day gives every wearer something to see at any hour", async () => {
  const { buildSnapshot } = await import("../../src/core/snapshot");
  const { DEMO_GLASSES_SETTINGS } = await import("../../src/core/settings");
  const { DEFAULT_SJ_PRICING_SETTINGS } = await import("../../../../shared/smart-journey-pricing");
  const { DEFAULT_TAP_WIFI_OWNER } = await import("../../../../shared/tap-wifi");
  for (let hour = 0; hour < 24; hour++) {
    const now = new Date(Date.parse("2026-12-15T00:10:00Z") + hour * 3_600_000);
    const { data, kv } = memoryKv();
    for (const [k, v] of await buildSeedRecords(now.getTime())) data.set(k, v);
    const today = londonYmd(now);
    const jobs = await listTrackingJobsForDateRange(kv, today, addDaysYmd(today, 1));
    const paid = new Map((await Promise.all(jobs.map((j) => getPaidBookingRecord(kv, j.paymentReference!)))).map((p) => [p!.paymentReference, p!]));
    const journeys = jobs.map((j) => toJourney(j, paid.get(j.paymentReference!))!);
    for (const [key, least] of [["owner", 4], ["sam", 1], ["alex", 1]] as const) {
      const s = buildSnapshot(
        { journeys, bookings: [], alerts: [], smartJourney: { ownerEnabled: false, pricing: DEFAULT_SJ_PRICING_SETTINGS, matches: null }, wifi: DEFAULT_TAP_WIFI_OWNER },
        { wearer: { role: key === "owner" ? "owner" : "driver", driverKey: key, name: key }, settings: { ...DEMO_GLASSES_SETTINGS, eligibleDriverKeys: ["sam", "alex"] }, now, writesReleased: false },
      );
      assert.ok(s.journeys.length >= least && s.nextJourneyId, `${key} at ${hour}:10 sees ${s.journeys.length}`);
    }
  }
});
