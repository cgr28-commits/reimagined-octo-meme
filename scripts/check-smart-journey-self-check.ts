/**
 * Smart Journey daily self-check (owner request, 16 Dec 2026). Fictional bookings only: nothing is sent,
 * no Cloudflare or Stripe call is made.
 *   npx tsx scripts/check-smart-journey-self-check.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import {
  compareBookingsWithLedger,
  runSmartJourneySelfCheck,
  selfCheckHeartbeat,
  summaryEmail,
  SELF_CHECK_ALERTED_KEY,
  type SelfCheckInputs,
  type SelfCheckLedgerEntry,
} from "../workers/addresses/src/smart-journey-self-check";

let passed = 0;
const ok = (label: string) => {
  passed++;
  console.log(`OK  ${label}`);
};

const DAY = "2027-01-14";
const NOW = Date.parse("2027-01-10T12:00:00Z");
const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  // Returns in these fixtures have their own measured road time (a reused one is tested separately).
  returnRouteDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});
let n = 0;
const entryFor = (b: ReturnType<typeof booking>, over: Partial<SelfCheckLedgerEntry> = {}, leg: "outbound" | "return" = "outbound"): SelfCheckLedgerEntry => {
  const c = occupancyClaimsForBooking(b as never, { reference: b.paymentReference }).find((x) => x.leg === leg)!;
  return {
    id: `r${++n}`,
    kind: "booking",
    stage: "confirmed",
    driver: c.driver,
    vehicle: c.vehicle,
    startMs: c.startMs,
    endMs: c.endMs,
    opportunityId: null,
    sourceRefs: [],
    idempotencyKey: `paid:${b.paymentReference}:${leg}`,
    checkoutId: null,
    paymentReference: b.paymentReference,
    requestReference: null,
    payableUntilMs: null,
    expiresAtMs: null,
    createdAtMs: NOW - 86400000,
    updatedAtMs: NOW - 86400000,
    conflict: null,
    history: [],
    live: true,
    ...over,
  };
};
const base = (over: Partial<SelfCheckInputs> = {}): SelfCheckInputs => ({
  nowMs: NOW,
  mode: "shadow",
  expectedMode: "shadow",
  offers: { enabled: false, allowed: false },
  bookings: [],
  ledger: [],
  acceptedDrivers: new Map(),
  ...over,
});
const types = (r: ReturnType<typeof compareBookingsWithLedger>) => r.issues.map((i) => i.type).sort();

// ── Clean ledger: all normal ──────────────────────────────────────────────────────────────────
{
  const a = booking("PAY-AAAA-0001", "10:00");
  // The return has its own measured road time, so nothing is estimated.
  const r = booking("PAY-AAAA-0002", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
  const report = compareBookingsWithLedger(base({ bookings: [a, r] as never, ledger: [entryFor(a), entryFor(r), entryFor(r, {}, "return")] }));
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.counts.activeBookings, 2);
  assert.equal(report.counts.legsChecked, 3);
  ok("matching bookings and ledger → all normal (2 bookings, 3 journeys)");
  // A return that only reuses the outbound's time is flagged as an estimate, never treated as stored.
  const reused = booking("PAY-AAAA-0003", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00", returnRouteDurationMinutes: null });
  const r2 = compareBookingsWithLedger(base({ bookings: [reused] as never, ledger: [entryFor(reused), entryFor(reused, {}, "return")] }));
  assert.deepEqual(r2.issues.map((i) => [i.type, i.leg]), [["estimated_duration", "return"]]);
  ok("a return reusing the outbound's road time is flagged as an estimate");
}

// ── Each discrepancy type ────────────────────────────────────────────────────────────────────
{
  const a = booking("PAY-MISS-0001", "10:00");
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [a] as never }))), ["missing"]);
  ok("missing reservation");

  const r = booking("PAY-MISS-0002", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [r] as never, ledger: [entryFor(r, {}, "return")] }))), ["missing"],
    "a missing outbound is not misread as the return being at the wrong time");
  ok("missing outbound of a return booking → missing, not 'wrong time'");

  const d = booking("PAY-DUPL-0001", "10:00");
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [d] as never, ledger: [entryFor(d), entryFor(d)] }))), ["duplicate"]);
  ok("duplicate reservation");

  // Smart Journey: one entry of its own kind holds the ride and the driving around it (owner decision, 23 Dec 2026).
  {
    const b = booking("PAY-SJRN-0001", "10:00");
    const std = entryFor(b); // 09:30 to 11:00 around a 10:00 to 10:30 ride
    const min = 60_000;
    const sj = (over: Partial<SelfCheckLedgerEntry> = {}) => ({ ...std, id: `sj${++n}`, kind: "smart_journey" as const, opportunityId: "drive@day", sourceRefs: ["PAY-SRC"], idempotencyKey: "chk:sj", ...over });
    const run = (ledger: SelfCheckLedgerEntry[], bookings: unknown[] = [b], over: Partial<SelfCheckInputs> = {}) => compareBookingsWithLedger(base({ bookings: bookings as never, ledger, ...over }));
    assert.equal(run([sj()]).ok, true);
    assert.equal(run([sj({ startMs: std.startMs - 40 * min, endMs: std.endMs + 90 * min })]).ok, true, "longer: the drive there and on to the next job");
    assert.equal(run([sj({ startMs: std.startMs + 25 * min, endMs: std.endMs - 30 * min })]).ok, true, "tighter margins, whole ride held");
    assert.deepEqual(types(run([sj({ startMs: std.startMs + 31 * min })])), ["stale_time"], "starts a minute after the pickup");
    const short = run([sj({ endMs: std.endMs - 31 * min })]);
    assert.deepEqual(types(short), ["stale_time"], "ends a minute before the ride does");
    assert.match(short.issues[0].detail, /part of it is not protected/);
    for (const stage of ["held", "processing", "released", "invalidated"] as const)
      assert.ok(types(run([sj({ stage, expiresAtMs: NOW + 60 * min })])).includes("missing"), `${stage}: not a confirmed reservation`);
    assert.deepEqual(types(run([sj({ paymentReference: "PAY-ELSE-0001" })])), ["missing", "unknown"], "another payment's entry never counts");
    assert.deepEqual(types(run([sj({ paymentReference: null })])), ["missing"]);
    const far = run([sj({ startMs: std.startMs + 6 * 60 * min, endMs: std.endMs + 6 * 60 * min })]);
    assert.deepEqual(types(far), ["stale_time"], "held for another time");
    assert.deepEqual(types(run([sj(), std])), ["duplicate"]);
    assert.deepEqual(types(run([sj({ driver: "gary" })])), ["wrong_driver"]);
    assert.deepEqual(types(run([sj()], [booking("PAY-SJRN-0001", "10:00", { status: "refunded" })])), ["cancelled"]);
    const flagged = sj({ conflict: { reason: "overlaps", withIds: ["x"] } as never });
    assert.deepEqual(types(run([flagged, { ...std, id: "x", paymentReference: "PAY-OTHR-0001" }], [b, booking("PAY-OTHR-0001", "10:00")])), ["real_clash"]);
    assert.deepEqual(types(run([sj()], [b], { mode: "off" })), ["settings"]);
    // An airport collection: the hour's waiting is part of what must be held.
    const air = booking("PAY-SJRN-0002", "10:00", { pickupLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: true });
    const airStd = entryFor(air);
    assert.equal(run([{ ...airStd, kind: "smart_journey" }], [air]).ok, true);
    assert.deepEqual(types(run([{ ...airStd, kind: "smart_journey", endMs: airStd.endMs - 45 * min }], [air])), ["stale_time"]);
    // Lands at 10:00, agreed meeting 10:20: the ride runs from the meeting (independent review, 23 Dec 2026).
    const met = booking("PAY-SJRN-0004", "10:00", { pickupLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: true, smartJourney: { requestedTime: "10:00", collectionTime: "10:20" } });
    const metStd = entryFor(met);
    const rideAt = (from: number, to: number) => ({ ...metStd, kind: "smart_journey" as const, startMs: metStd.startMs + 30 * min + from * min, endMs: metStd.endMs - 30 * min + to * min });
    assert.equal(run([rideAt(20, 20)], [met]).ok, true, "held from the meeting to the end of the ride");
    assert.deepEqual(types(run([rideAt(20, 19)], [met])), ["stale_time"], "a minute short at the end");
    assert.deepEqual(types(run([rideAt(0, 0)], [met])), ["stale_time"], "held as if met at landing: the end is not protected");
    assert.deepEqual(types(run([rideAt(21, 30)], [met])), ["stale_time"], "starts after the meeting");
    assert.equal(run([metStd], [met]).ok, true, "an ordinary entry is still compared with the booked time");
    const changed = { ...met, tripTime: "10:05" };
    assert.deepEqual(types(run([rideAt(20, 20)], [changed])), ["stale_time"], "time changed since: the old meeting no longer applies");
    const midnight = booking("PAY-SJRN-0005", "23:50", { pickupLabel: "Belfast International Airport", airportCode: "BFS", isFromAirport: true, smartJourney: { requestedTime: "23:50", collectionTime: "00:10" } });
    const midStd = entryFor(midnight);
    assert.equal(run([{ ...midStd, kind: "smart_journey", startMs: midStd.startMs + 50 * min, endMs: midStd.endMs - 10 * min }], [midnight]).ok, true, "a meeting after midnight");
    // A second Smart Journey reservation left at another time, beside the right one or after the ride is over.
    const left = sj({ startMs: std.startMs + 5 * 60 * min, endMs: std.endMs + 5 * 60 * min });
    assert.deepEqual(types(run([std, left])), ["stale_time"], "old Smart Journey time left behind beside the right reservation");
    assert.deepEqual(types(run([sj(), left])), ["stale_time"]);
    const after = std.endMs + 5 * min;
    assert.equal(run([sj({ endMs: std.endMs + 90 * min })], [b], { nowMs: after }).ok, true, "the drive on after its ride is not a leftover");
    assert.deepEqual(types(run([sj(), left], [b], { nowMs: after })), ["stale_time"]);
    // Owner-entered journeys sit under their own "manual:" key.
    const job = { id: "job1", kind: "external_booking", startMs: std.startMs + 30 * min, fromMs: std.startMs, endMs: std.endMs, journeyMinutes: 30, durationSource: "stored" };
    const jobEntry = { ...std, id: "m1", paymentReference: `manual:job1:${std.startMs}:${std.endMs}`, idempotencyKey: `manual:job1:${std.startMs}:${std.endMs}` };
    assert.equal(run([jobEntry], [], { manual: [job] }).ok, true, "his own journey, exactly protected: no 'unknown payment'");
    assert.deepEqual(types(run([jobEntry], [], { manual: [] })), ["unknown"], "a journey he no longer has");
    assert.deepEqual(types(run([jobEntry], [], { manual: [{ ...job, fromMs: job.fromMs + min }] })), ["unknown"], "held at an old time");
    assert.deepEqual(types(run([jobEntry], [], { manual: [{ ...job, kind: "planned_empty" }] })), ["unknown"], "now a planned empty drive, which protects no time");
    // No stored road time: still flagged as an estimate, and other driving the entry holds never hides a short ride.
    const est = booking("PAY-SJRN-0003", "10:00", { routeDurationMinutes: null });
    const estStd = entryFor(est);
    const whole = run([{ ...estStd, kind: "smart_journey", startMs: estStd.startMs - 60 * min, endMs: estStd.endMs + 60 * min }], [est]);
    assert.deepEqual(types(whole), ["estimated_duration"]);
    assert.equal(whole.issues[0].actualMinutes, whole.issues[0].proposedMinutes);
    const cut = run([{ ...estStd, kind: "smart_journey", startMs: estStd.startMs - 60 * min, endMs: estStd.endMs - 40 * min }], [est]);
    assert.equal(cut.issues.find((x) => x.type === "estimated_duration")!.shortfallMinutes, 10);
    ok("paid Smart Journey reservation recognised when it holds the whole ride; missing, short, moved, duplicate, wrong driver, cancelled, clash and settings all still reported");
  }

  const moved = booking("PAY-MOVE-0001", "16:00");
  const old = entryFor(booking("PAY-MOVE-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [moved] as never, ledger: [old] }))), ["stale_time"]);
  const shifted = entryFor(moved, { startMs: entryFor(moved).startMs + 10 * 60000 });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [moved] as never, ledger: [shifted] }))), ["stale_time"]);
  ok("reservation left at the old time after an edit → wrong time (both far and slightly off)");

  const w = booking("PAY-DRVR-0001", "10:00");
  const accepted = new Map([["PAY-DRVR-0001:outbound", "Gary"]]);
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w)], acceptedDrivers: accepted }))), ["wrong_driver"]);
  assert.equal(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w, { driver: "gary" })], acceptedDrivers: accepted })).ok, true);
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [w] as never, ledger: [entryFor(w, { driver: "gary" })] }))), ["wrong_driver"],
    "on another driver although nobody accepted it");
  ok("wrong driver (accepted by Gary but on the owner; on Gary with no acceptance); right driver passes");

  // The entry was made while the booking was active; then it was cancelled (and refunded).
  const c = booking("PAY-CANC-0001", "10:00", { status: "refunded" }); // legacy: cancelled and fully refunded
  const cEntry = entryFor(booking("PAY-CANC-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [c] as never, ledger: [cEntry] }))), ["cancelled"]);
  assert.equal(compareBookingsWithLedger(base({ bookings: [c] as never, ledger: [{ ...cEntry, stage: "released" }] })).ok, true);
  const oc = booking("PAY-CANC-0002", "10:00", { operationalStatus: "cancelled" });
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [oc] as never, ledger: [entryFor(booking("PAY-CANC-0002", "10:00"))] }))), ["cancelled"]);
  // Refunded but still driving (a goodwill refund, 20 Dec 2026: "refunded_active"): it keeps its time and nothing is flagged.
  const rr = booking("PAY-RFND-0001", "10:00", { status: "refunded_active", paymentStatus: "fully_refunded" });
  assert.equal(compareBookingsWithLedger(base({ bookings: [rr] as never, ledger: [entryFor(booking("PAY-RFND-0001", "10:00"))] })).ok, true, "a refunded booking that still runs is not flagged");
  assert.deepEqual(types(compareBookingsWithLedger(base({ bookings: [rr] as never, ledger: [] }))), ["missing"], "and its time is expected to be held");
  ok("cancelled booking still reserved; released entry passes; a refunded booking that still runs keeps its time");

  const ghost = entryFor(booking("PAY-GHST-0001", "10:00"));
  assert.deepEqual(types(compareBookingsWithLedger(base({ ledger: [ghost] }))), ["unknown"]);
  ok("reservation for a payment that is not among the upcoming bookings");

  const hold = entryFor(booking("CHK-HOLD-0001", "12:00"), { stage: "held", paymentReference: null, expiresAtMs: NOW - 3 * 3600000, live: false });
  assert.deepEqual(types(compareBookingsWithLedger(base({ ledger: [hold] }))), ["stale_hold"]);
  const freshHold = { ...hold, id: "fresh", expiresAtMs: NOW + 600000, live: true };
  assert.equal(compareBookingsWithLedger(base({ ledger: [freshHold] })).ok, true);
  ok("old hold not cleared; a current hold passes");

  const x = booking("PAY-CLSH-0001", "10:00");
  const y = booking("PAY-CLSH-0002", "10:30");
  const flagged = entryFor(x, { conflict: { withIds: ["zz"], reason: "paid after its hold lapsed" } });
  const rep = compareBookingsWithLedger(base({ bookings: [x] as never, ledger: [flagged] }));
  assert.deepEqual(types(rep), ["false_clash"]);
  assert.equal(rep.counts.falseAlerts, 1);
  const repReal = compareBookingsWithLedger(base({ bookings: [x, y] as never, ledger: [flagged, entryFor(y)] }));
  assert.deepEqual(types(repReal), ["real_clash"]);
  assert.equal(repReal.counts.realClashes, 1);
  const otherDriver = compareBookingsWithLedger(base({ bookings: [x, y] as never, ledger: [flagged, entryFor(y, { driver: "gary" })], acceptedDrivers: new Map([["PAY-CLSH-0002:outbound", "Gary"]]) }));
  assert.deepEqual(types(otherDriver), ["false_clash"], "an overlap on another driver is not a clash");
  ok("clash flags classified: false alert (nothing overlaps on that driver) vs real clash");

  assert.deepEqual(types(compareBookingsWithLedger(base({ mode: "enforce" }))), ["settings"]);
  assert.deepEqual(types(compareBookingsWithLedger(base({ offers: { enabled: true, allowed: false } }))), ["settings"]);
  ok("settings: mode not watch-only, or customer offers on → reported");

  // Customer fares approved (22 Dec 2026): on is normal; every genuine alert still comes through.
  const live = { mode: "enforce", expectedMode: "enforce", offersExpected: true };
  const on = compareBookingsWithLedger(base({ ...live, offers: { enabled: true, allowed: true } }));
  assert.equal(on.ok, true, "fares on, as approved: all normal");
  assert.match(summaryEmail(on).body, /Mode: enforce \(double bookings are refused\)\. Smart Journey fares: on\./);
  assert.match(summaryEmail(compareBookingsWithLedger(base({ ...live, offers: { enabled: true, allowed: true, live: false } }))).body, /Smart Journey fares: off\./, "emergency stop on: the summary says off");
  assert.equal(compareBookingsWithLedger(base({ ...live, offers: { enabled: false, allowed: true } })).ok, true, "the owner's own switch off is not an alert");
  assert.deepEqual(types(compareBookingsWithLedger(base({ ...live, offers: { enabled: true, allowed: false } }))), ["settings"], "approved but not possible on this server: reported");
  assert.deepEqual(types(compareBookingsWithLedger(base({ ...live, mode: "shadow", offers: { enabled: true, allowed: false } }))), ["settings", "settings"], "protection dropping to watch-only is still reported");
  assert.deepEqual(types(compareBookingsWithLedger(base({ ...live, offers: { enabled: true, allowed: true }, bookings: [x, y] as never, ledger: [flagged, entryFor(y)] }))), ["real_clash"], "a real clash is still reported");
  assert.deepEqual(types(compareBookingsWithLedger(base({ ...live, offers: { enabled: true, allowed: true }, bookings: [x] as never, ledger: [] }))), ["missing"], "a missing reservation is still reported");
  const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.equal(/^SMART_JOURNEY_EXPECTED_OFFERS = "1"$/m.test(toml), /^SMART_JOURNEY_OFFERS = "1"$/m.test(toml), "the expected setting matches the live one");
  ok("settings: fares approved and on → normal; watch-only, a real clash or a missing reservation → still reported");

  const past = booking("PAY-PAST-0001", "10:00", { tripDate: "2027-01-01" });
  const test = booking("PAY-TEST-0001", "10:00", { isRefundTest: true });
  assert.equal(compareBookingsWithLedger(base({ bookings: [past, test] as never })).ok, true);
  ok("past journeys and refund tests are ignored");
}

// ── Reports carry no customer details ────────────────────────────────────────────────────────
{
  const a = booking("MATNI-PAY-SECRETREF-12345678", "10:00", { customerName: "Jane Example", customerEmail: "jane@example.com", customerMobile: "07700900123" });
  const report = compareBookingsWithLedger(base({ bookings: [a] as never }));
  const text = JSON.stringify(report) + summaryEmail(report).body;
  assert.ok(!/Jane|example\.com|07700|Lisburn|City Hall|SECRETREF/.test(text), text);
  assert.ok(text.includes("12345678"));
  ok("reports name bookings by the last 8 characters only: no name, email, phone, address or full reference");
}

// ── Runner: alerts once, daily summary, failures ─────────────────────────────────────────────
function fakeKv() {
  const m = new Map<string, string>();
  return {
    m,
    kv: {
      async get(k: string, t?: string) {
        const v = m.get(k);
        return v === undefined ? null : t === "json" ? JSON.parse(v) : v;
      },
      async put(k: string, v: string) {
        m.set(k, v);
      },
    } as unknown as KVNamespace,
  };
}

async function runner() {
  const { kv, m } = fakeKv();
  const mails: { subject: string; body: string }[] = [];
  let inputs: Omit<SelfCheckInputs, "nowMs"> = base();
  let fail = false;
  let mailFails = false;
  const at = (iso: string) =>
    runSmartJourneySelfCheck({
      store: kv,
      now: () => new Date(iso),
      load: async () => {
        if (fail) throw new Error("ledger unavailable");
        return inputs;
      },
      emailOwner: async (subject, body) => {
        if (mailFails) throw new Error("smtp down");
        mails.push({ subject, body });
        return { ok: true };
      },
    });

  await at("2027-01-10T10:30:00Z");
  assert.equal(mails.length, 0, "all normal outside 19:30 → no email");
  const hb = (await selfCheckHeartbeat(kv)).body as Record<string, unknown>;
  assert.equal(hb.status, "ok");
  assert.deepEqual(Object.keys(hb).sort(), ["lastAttemptAt", "lastSuccessAt", "status"], "heartbeat holds times and status only");
  ok("normal hour: no email; public heartbeat shows times and status only");

  const a = booking("PAY-RUNR-0001", "10:00");
  inputs = base({ bookings: [a] as never });
  await at("2027-01-10T11:30:00Z");
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /Smart Journey alert: 1 new discrepancy/);
  assert.match(mails[0].body, /Missing reservation: UNR-0001/);
  await at("2027-01-10T12:30:00Z");
  assert.equal(mails.length, 1, "the same discrepancy is not emailed every hour");
  ok("new discrepancy → immediate alert, once (not repeated hourly)");

  inputs = base({ bookings: [a] as never, ledger: [entryFor(a)] });
  await at("2027-01-10T13:30:00Z");
  assert.deepEqual(JSON.parse(m.get(SELF_CHECK_ALERTED_KEY)!), [], "cleared discrepancies are forgotten");
  inputs = base({ bookings: [a] as never });
  await at("2027-01-10T14:30:00Z");
  assert.equal(mails.length, 2, "it comes back → alerted again");
  ok("a discrepancy that clears and returns is alerted again");

  mailFails = true;
  inputs = base({ bookings: [a, booking("PAY-RUNR-0002", "11:00")] as never });
  await at("2027-01-10T15:30:00Z");
  mailFails = false;
  await at("2027-01-10T16:30:00Z");
  assert.equal(mails.length, 3);
  assert.match(mails[2].body, /UNR-0002/);
  ok("if an alert email fails, it is retried the next hour");

  await at("2027-01-10T19:30:00Z");
  assert.equal(mails.length, 4);
  assert.match(mails[3].subject, /Smart Journey daily check: 2 to look at/);
  assert.match(mails[3].body, /Read-only: nothing was changed/);
  await at("2027-01-10T19:30:00Z");
  assert.equal(mails.length, 4, "one summary per day");
  ok("daily summary at 19:30 UK time, once a day");

  // Missed timer: no run at 19:30 on 11 Jan; the 21:30 run sends it, marked late, once.
  inputs = base();
  await at("2027-01-11T18:30:00Z");
  assert.equal(mails.length, 4, "18:30: not yet due");
  await at("2027-01-11T21:30:00Z");
  assert.equal(mails.length, 5);
  assert.match(mails[4].subject, /all normal \(sent late\)/);
  assert.match(mails[4].body, /sent late \(normally 19:30\)/);
  await at("2027-01-11T22:30:00Z");
  assert.equal(mails.length, 5, "not sent twice");
  ok("missed 19:30 timer → summary sent on the next run, marked late, once");

  // Failed delivery at 19:30 on 12 Jan, then the whole evening missed: sent the next morning for 12 Jan.
  mailFails = true;
  await at("2027-01-12T19:30:00Z");
  mailFails = false;
  assert.equal(mails.length, 5, "the failed send is not counted");
  await at("2027-01-13T07:30:00Z");
  assert.equal(mails.length, 6);
  assert.match(mails[5].subject, /\(sent late\)/);
  assert.match(mails[5].body, /2027-01-12 summary, sent late/);
  await at("2027-01-13T08:30:00Z");
  assert.equal(mails.length, 6, "once per day");
  await at("2027-01-13T19:30:00Z");
  assert.equal(mails.length, 7, "13 Jan's own summary still goes at 19:30");
  assert.doesNotMatch(mails[6].subject, /late/);
  ok("failed summary email → retried until delivered (next morning if needed), once per day; the next day's summary unaffected");

  // British Summer Time: 19:30 London is 18:30 UTC.
  inputs = base();
  await at("2027-07-01T18:30:00Z");
  assert.equal(mails.length, 8);
  assert.match(mails[7].subject, /all normal/);
  assert.doesNotMatch(mails[7].subject, /late/, "summer time: 18:30 UTC is the 19:30 run");
  assert.match(mails[7].body, /checks were missed/i, "the gap since 13 Jan is reported");
  ok("summer time handled (19:30 London = 18:30 UTC); a gap of more than 26 hours is noted");

  fail = true;
  await at("2027-07-01T20:30:00Z");
  await at("2027-07-01T21:30:00Z");
  assert.equal(mails.length, 9, "one failure email per day, not every hour");
  assert.match(mails[8].subject, /could not run/);
  assert.equal(((await selfCheckHeartbeat(kv)).body as { status: string }).status, "error");
  fail = false;
  await at("2027-07-01T22:30:00Z");
  assert.equal(((await selfCheckHeartbeat(kv)).body as { status: string }).status, "ok");
  ok("the check itself fails → owner emailed once that day; heartbeat shows error, then recovers");
}

// ── GitHub watchdog decision ──────────────────────────────────────────────────────────────────
async function watchdog() {
  const { decide } = (await import("./smart-journey-watchdog-decide.mjs")) as { decide: (hb: string, now: number, since: number | null) => string };
  const now = Date.parse("2027-01-10T12:00:00Z");
  const hb = (status: string, minutesAgo: number | null) => JSON.stringify({ status, lastAttemptAt: null, lastSuccessAt: minutesAgo === null ? null : new Date(now - minutesAgo * 60000).toISOString() });
  const sinceLongAgo = now - 3 * 86400000;
  assert.equal(decide(hb("ok", 50), now, sinceLongAgo), "", "ran 50 minutes ago: fine");
  assert.equal(decide(hb("issues", 150), now, sinceLongAgo), "", "two missed runs: still quiet");
  assert.match(decide(hb("ok", 200), now, sinceLongAgo), /last completed 200 minutes ago/, "three missed runs: alarm");
  assert.match(decide(hb("error", 400), now, sinceLongAgo), /400 minutes ago/, "failing for hours: alarm");
  assert.match(decide("", now, sinceLongAgo), /could not be read/, "heartbeat unreachable: alarm");
  assert.match(decide("<html>", now, sinceLongAgo), /could not be read/);
  assert.match(decide(hb("never_run", null), now, sinceLongAgo), /not completed a run since it was switched on/, "timer never started: alarm");
  assert.match(decide(JSON.stringify({ status: "disabled" }), now, sinceLongAgo), /reports itself disabled/, "deploy didn't take effect: alarm");
  assert.equal(decide(hb("never_run", null), now, now - 30 * 60000), "", "just switched on: grace period");
  assert.equal(decide(hb("never_run", null), now, null), "", "switched off in the code: quiet");
  assert.equal(decide("", now, null), "", "switched off and unreachable: quiet");
  ok("GitHub watchdog: alarms on a missing or stale heartbeat (3 missed runs), never-run or disabled after switch-on; quiet when off or just deployed");
}

// ── Wiring and safety ────────────────────────────────────────────────────────────────────────
function wiring() {
  const src = readFileSync("workers/addresses/src/smart-journey-self-check.ts", "utf8") + readFileSync("workers/addresses/src/smart-journey-self-check-wiring.ts", "utf8");
  for (const forbidden of [/\.confirm\(/, /\.release\(/, /\.reassign\(/, /\.hold\(/, /sourceChanged\(/, /savePaidBooking|putPaidBooking/, /stripe/i, /sendCustomer|BrandedCustomerEmail/])
    assert.ok(!forbidden.test(src), `the self-check must not call ${forbidden}`);
  const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
  assert.match(toml, /^SMART_JOURNEY_SELF_CHECK = "1"$/m);
  assert.match(toml, /^crons = \[.*"30 \* \* \* \*".*\]$/m, "runs on the existing hourly trigger");
  // Reservations enforced from 22 Dec (Colin's approval); the self-check expects exactly that mode.
  assert.match(toml, /^BOOKING_RESERVATIONS_MODE = "enforce"$/m, "reservations enforced");
  assert.match(toml, /^SMART_JOURNEY_EXPECTED_MODE = "enforce"$/m, "the self-check expects the enforced mode");
  const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(idx, /if \(cron === SELF_CHECK_CRON\) ctx\.waitUntil\(scheduledSmartJourneySelfCheck/);
  const w = readFileSync("workers/addresses/src/smart-journey-self-check-wiring.ts", "utf8");
  assert.match(w, /SELF_CHECK_OWNER_PATHS\.has\(pathname\)\) \{\s*if \(!ownerAuthorized\(request, env\)\)/, "the full report needs the owner key");
  const wf = readFileSync(".github/workflows/smart-journey-monitor-watchdog.yml", "utf8");
  assert.match(wf, /health\/smart-journey-monitor/);
  assert.match(wf, /node scripts\/smart-journey-watchdog-decide\.mjs/, "the workflow uses the tested decision");
  assert.match(wf, /git log -1 --first-parent -m --format=%ct -S/, "switch-on time is when the change reached main");
  assert.ok(!/OWNER_KEY|X-Owner-Key/i.test(wf), "the GitHub watchdog never uses the owner key");
  ok("read-only (no ledger, booking, Stripe or customer-email calls); hourly trigger; owner key needed for the report; watchdog keyless");
}

async function main() {
  await runner();
  await watchdog();
  wiring();
  console.log(`\nAll Smart Journey self-check checks passed (${passed}). Fictional bookings only — nothing was sent.`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
