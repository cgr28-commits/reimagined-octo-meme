/**
 * Smart Journey Stage 2a: booking reservation rules (pure; no storage, no network).
 *
 * Run: npx tsx scripts/check-booking-reservations.ts
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";
import {
  checkReservation,
  decideAttachCheckout,
  decideConfirm,
  decideHold,
  decideProcessing,
  decideReassign,
  decideRelease,
  emptyLedger,
  decideSourceChanged,
  decideSourceRestored,
  isLive,
  overlaps,
  sweepLedger,
  type HoldInput,
  type LedgerState,
  type Reservation,
} from "../shared/booking-reservations";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-15T06:00:00Z");
let seq = 0;
const newId = () => `r${++seq}`;
const empty = (): LedgerState => emptyLedger();

function hold(state: LedgerState, input: Partial<HoldInput> & { idempotencyKey: string; startMs: number; endMs: number }, nowMs = T0) {
  return decideHold(state, { driver: "owner", vehicle: "owner-car", kind: "booking", holdMs: 30 * MIN, ...input } as HoldInput, nowMs, newId);
}
function sjHold(state: LedgerState, key: string, opp: string, start: number, end: number, sources = ["SRC-1"], nowMs = T0) {
  return hold(state, { idempotencyKey: key, kind: "smart_journey", opportunityId: opp, sourceRefs: sources, startMs: start, endMs: end }, nowMs);
}
const D = T0 + 24 * HOUR; // the next day: all journeys are in the future

function main() {
  // ── 1. Two customers booking the same empty journey ──────────────────────────────────────
  {
    let s = empty();
    const a = sjHold(s, "checkout-A", "opp-armagh-out", D, D + HOUR);
    assert.ok(a.result.ok);
    s = a.state;
    const b = sjHold(s, "checkout-B", "opp-armagh-out", D + 10 * MIN, D + 50 * MIN);
    assert.equal(b.result.ok, false);
    assert.equal(!b.result.ok && b.result.code, "opportunity_taken");
    // Even a different, non-overlapping time cannot use the same empty journey twice.
    const c = sjHold(s, "checkout-C", "opp-armagh-out", D + 2 * HOUR, D + 3 * HOUR);
    assert.equal(!c.result.ok && c.result.code, "opportunity_taken");
    ok("1. two customers can never book the same empty journey");
  }

  // ── 2. Ordinary booking and Smart Journey booking competing for the same time ────────────
  {
    let s = empty();
    const ordinary = hold(s, { idempotencyKey: "web-1", startMs: D, endMs: D + 2 * HOUR });
    assert.ok(ordinary.result.ok);
    s = ordinary.state;
    const sj = sjHold(s, "sj-1", "opp-x", D + HOUR, D + 3 * HOUR);
    assert.equal(!sj.result.ok && sj.result.code, "time_taken", "Smart Journey cannot take time an ordinary checkout holds");
    let s2 = sjHold(empty(), "sj-2", "opp-y", D, D + HOUR).state;
    const ord2 = hold(s2, { idempotencyKey: "web-2", startMs: D + 30 * MIN, endMs: D + 90 * MIN });
    assert.equal(!ord2.result.ok && ord2.result.code, "time_taken", "an ordinary booking cannot take time a Smart Journey checkout holds");
    // Back-to-back is fine: one ends exactly when the next starts.
    s2 = hold(s2, { idempotencyKey: "web-3", startMs: D + HOUR, endMs: D + 2 * HOUR }).state;
    assert.equal(s2.reservations.filter((r) => isLive(r, T0)).length, 2);
    ok("2. ordinary and Smart Journey bookings never compete for the same vehicle time (back-to-back allowed)");
  }

  // ── 3. Overlapping discounted bookings from different opportunities ──────────────────────
  {
    let s = sjHold(empty(), "sj-a", "opp-1", D, D + HOUR).state;
    const b = sjHold(s, "sj-b", "opp-2", D + 20 * MIN, D + 80 * MIN, ["SRC-2"]);
    assert.equal(!b.result.ok && b.result.code, "time_taken");
    s = sjHold(s, "sj-c", "opp-2", D + HOUR, D + 2 * HOUR, ["SRC-2"]).state;
    assert.equal(s.reservations.length, 2);
    // Another driver in another vehicle is independent.
    const other = hold(s, { idempotencyKey: "minibus-1", driver: "driver-b", vehicle: "minibus", startMs: D, endMs: D + 2 * HOUR });
    assert.ok(other.result.ok, "another driver in the 7-seater is independent of the owner's car");
    ok("3. discounted bookings from different opportunities never overlap; other drivers and vehicles are independent");
  }

  // ── 4. Paying for an opportunity that no longer exists ──────────────────────────────────
  {
    let s = empty();
    s = hold(s, { idempotencyKey: "src-booking", startMs: D - 3 * HOUR, endMs: D - HOUR }).state;
    const h = sjHold(s, "sj-pay", "opp-after-src", D, D + HOUR, ["SRC-9"]);
    assert.ok(h.result.ok);
    s = h.state;
    const confirmedSj = sjHold(s, "sj-paid", "opp-other", D + 2 * HOUR, D + 3 * HOUR, ["SRC-9"]);
    s = confirmedSj.state;
    s = decideConfirm(s, { idempotencyKey: "sj-paid", paymentReference: "PAY-77" }, T0, newId).state;

    const changed = decideSourceChanged(s, "SRC-9", "cancelled", T0 + MIN);
    s = changed.state;
    assert.deepEqual(changed.result.invalidated.map((r) => r.idempotencyKey), ["sj-pay"], "the unpaid offer is withdrawn");
    assert.deepEqual(changed.result.confirmedAffected.map((r) => r.paymentReference), ["PAY-77"], "the confirmed one is reported, not changed");
    assert.equal(s.reservations.find((r) => r.paymentReference === "PAY-77")!.stage, "confirmed", "a confirmed discounted booking keeps its booking");

    const check = checkReservation(s, { idempotencyKey: "sj-pay" }, T0 + 2 * MIN);
    assert.equal(!check.ok && check.code, "invalidated", "revalidated before payment: refused");
    const again = sjHold(s, "sj-new", "opp-after-src", D, D + HOUR, ["SRC-9"], T0 + 2 * MIN);
    assert.equal(!again.result.ok && again.result.code, "source_changed", "an outdated quote or link cannot be redeemed");
    // A customer already on the card screen who pays anyway: honoured, owner alerted.
    const paid = decideConfirm(s, { idempotencyKey: "sj-pay", paymentReference: "PAY-78" }, T0 + 3 * MIN, newId);
    assert.ok(paid.result.ok && paid.result.outcome === "confirmed_with_conflict" && paid.result.ownerAlert);
    assert.match(paid.result.ok ? paid.result.reservation.conflict!.reason : "", /source journey was cancelled/);
    // Owner restores the source: new offers may rest on it again; the withdrawn one stays withdrawn.
    const restored = decideSourceRestored(changed.state, "SRC-9");
    assert.ok(sjHold(restored, "sj-new2", "opp-after-src", D, D + HOUR, ["SRC-9"], T0 + 4 * MIN).result.ok);
    for (const change of ["rescheduled", "reassigned"] as const) {
      const st = decideSourceChanged(sjHold(empty(), `k-${change}`, "o", D, D + HOUR, ["S"]).state, "S", change, T0);
      assert.equal(st.result.invalidated.length, 1, `${change} withdraws unconfirmed offers too`);
    }
    ok("4. a cancelled, rescheduled or reassigned source withdraws unpaid offers, blocks old links, keeps confirmed bookings");
  }

  // ── 5. Expired checkout reservations causing conflicts ──────────────────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "abandoned", startMs: D, endMs: D + HOUR }).state;
    const later = T0 + 31 * MIN;
    const next = hold(s, { idempotencyKey: "second", startMs: D, endMs: D + HOUR }, later);
    assert.ok(next.result.ok, "a lapsed hold never blocks the next customer");
    s = next.state;
    // The abandoned customer pays after all: money is never refused; the clash goes to the owner.
    const latePay = decideConfirm(s, { idempotencyKey: "abandoned", paymentReference: "PAY-LATE" }, later + MIN, newId);
    assert.ok(latePay.result.ok && latePay.result.outcome === "confirmed_with_conflict" && latePay.result.ownerAlert);
    // A late payment when the time is still free is simply confirmed.
    const free = hold(empty(), { idempotencyKey: "slow", startMs: D, endMs: D + HOUR });
    const freePay = decideConfirm(free.state, { idempotencyKey: "slow", paymentReference: "PAY-SLOW" }, later, newId);
    assert.ok(freePay.result.ok && freePay.result.outcome === "confirmed_late" && !freePay.result.ownerAlert);
    const sw = sweepLedger(free.state, later);
    assert.equal(sw.lapsed.length, 1, "the lapsed page is reported so Stage 2c can check it with Stripe");
    assert.equal(sw.state.reservations[0].stage, "released");
    ok("5. lapsed holds never block anyone; a late payment is honoured (owner alerted only if it now clashes)");
  }

  // ── 6. Duplicate or delayed payment confirmations ───────────────────────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "dup", startMs: D, endMs: D + HOUR, checkoutId: "cs_test_1" }).state;
    const first = decideConfirm(s, { checkoutId: "cs_test_1", paymentReference: "PAY-1" }, T0 + MIN, newId);
    assert.ok(first.result.ok && first.result.outcome === "confirmed");
    s = first.state;
    for (let i = 0; i < 5; i++) {
      const again = decideConfirm(s, { checkoutId: "cs_test_1", paymentReference: "PAY-1" }, T0 + (2 + i) * MIN, newId);
      assert.ok(again.result.ok && again.result.outcome === "already_confirmed");
      assert.equal(again.state, s, "a repeated webhook changes nothing");
    }
    const other = decideConfirm(s, { checkoutId: "cs_test_1", paymentReference: "PAY-2" }, T0 + 9 * MIN, newId);
    assert.equal(!other.result.ok && other.result.code, "different_payment", "a second payment never makes a second booking");
    assert.equal(s.reservations.filter((r) => r.stage === "confirmed").length, 1);
    ok("6. duplicate and delayed confirmations are harmless; a second payment never creates a second booking");
  }

  // ── Short-notice requests and deposits ─────────────────────────────────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "sn-1", stage: "requested", holdMs: 3 * HOUR, requestReference: "SN-100", startMs: D, endMs: D + HOUR }).state;
    assert.equal(s.reservations[0].stage, "requested");
    assert.equal(!hold(s, { idempotencyKey: "web-x", startMs: D, endMs: D + HOUR }, T0 + HOUR).result.ok && true, true, "a request awaiting approval holds the time");
    const approved = decideConfirm(s, { idempotencyKey: "sn-1", paymentReference: "SN-100-PAY" }, T0 + 2 * HOUR, newId);
    assert.ok(approved.result.ok && approved.result.outcome === "confirmed");
    const declined = decideRelease(s, { idempotencyKey: "sn-1" }, "declined", T0 + HOUR);
    assert.equal(declined.state.reservations[0].stage, "released");
    assert.ok(hold(declined.state, { idempotencyKey: "web-y", startMs: D, endMs: D + HOUR }, T0 + HOUR).result.ok, "a declined request frees the time");
    // Deposit bookings: the deposit payment confirms the claim; the balance changes nothing.
    s = hold(empty(), { idempotencyKey: "dep-1", startMs: D, endMs: D + HOUR }).state;
    s = decideConfirm(s, { idempotencyKey: "dep-1", paymentReference: "DEP-1" }, T0, newId).state;
    assert.equal(s.reservations[0].stage, "confirmed");
    // A cancelled booking (e.g. balance unpaid) releases its time.
    s = decideRelease(s, { idempotencyKey: "dep-1" }, "cancelled", T0 + HOUR).state;
    assert.ok(hold(s, { idempotencyKey: "after-cancel", startMs: D, endMs: D + HOUR }, T0 + HOUR).result.ok);
    ok("short-notice requests hold time until decided; deposits confirm; cancellations free the time");
  }

  // ── Idempotent holds and input checks ──────────────────────────────────────────────────
  {
    let s = empty();
    const a = hold(s, { idempotencyKey: "click", startMs: D, endMs: D + HOUR });
    s = a.state;
    const b = hold(s, { idempotencyKey: "click", startMs: D, endMs: D + HOUR });
    assert.ok(b.result.ok && b.result.reused && b.state === s, "a double-click returns the same hold");
    const changed = hold(s, { idempotencyKey: "click", startMs: D + HOUR, endMs: D + 2 * HOUR });
    assert.equal(!changed.result.ok && changed.result.code, "invalid");
    const bad = (input: Partial<HoldInput>) => hold(empty(), { idempotencyKey: "k", startMs: D, endMs: D + HOUR, ...input }).result;
    assert.equal(!bad({ kind: "smart_journey" }).ok, true, "Smart Journey needs its opportunity");
    assert.equal(!bad({ kind: "smart_journey", opportunityId: "o" }).ok, true, "and its source journey");
    assert.equal(!bad({ startMs: T0 - 2 * HOUR, endMs: T0 - HOUR }).ok, true, "past times refused");
    assert.equal(!bad({ endMs: D }).ok, true, "end after start");
    assert.equal(!bad({ endMs: D + 25 * HOUR }).ok, true, "at most 24 hours");
    assert.equal(!bad({ holdMs: MIN }).ok, true, "hold at least 5 minutes");
    assert.equal(!bad({ holdMs: 26 * HOUR }).ok, true, "checkout hold at most 25 hours (a 24-hour Stripe page plus grace)");
    assert.equal(!bad({ idempotencyKey: " " }).ok, true, "key required");
    ok("double-clicks reuse one hold; malformed claims are refused");
  }

  // ── One driver across vehicle categories ───────────────────────────────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "owner-7seater", driver: "owner", vehicle: "minibus", startMs: D, endMs: D + 2 * HOUR }).state;
    const car = hold(s, { idempotencyKey: "owner-car", driver: "owner", vehicle: "owner-car", startMs: D + HOUR, endMs: D + 3 * HOUR });
    assert.equal(!car.result.ok && car.result.code, "time_taken", "the owner cannot drive the 7-seater and the saloon at once");
    const exec = hold(s, { idempotencyKey: "owner-exec", driver: "owner", vehicle: "executive", startMs: D + 30 * MIN, endMs: D + HOUR });
    assert.equal(!exec.result.ok && exec.result.code, "time_taken", "nor Business Class");
    const sameVehicle = hold(s, { idempotencyKey: "b-7seater", driver: "driver-b", vehicle: "minibus", startMs: D + HOUR, endMs: D + 3 * HOUR });
    assert.equal(!sameVehicle.result.ok && sameVehicle.result.code, "time_taken", "the one 7-seater cannot go out twice");
    s = hold(s, { idempotencyKey: "b-car", driver: "driver-b", vehicle: "owner-car", startMs: D + HOUR, endMs: D + 3 * HOUR }).state;
    assert.equal(s.reservations.length, 2, "another driver in the free car is fine");
    // Reassigning the 7-seater job to driver B frees the owner; reassigning into a busy driver is refused.
    const busy = decideReassign(s, { idempotencyKey: "owner-7seater" }, { driver: "driver-b" }, T0);
    assert.equal(!busy.result.ok && busy.result.code, "time_taken", "driver B is already out in the car");
    const toC = decideReassign(s, { idempotencyKey: "owner-7seater" }, { driver: "driver-c" }, T0);
    assert.ok(toC.result.ok);
    assert.ok(hold(toC.state, { idempotencyKey: "owner-free", driver: "owner", vehicle: "executive", startMs: D, endMs: D + HOUR }).result.ok, "the owner is free once the job is reassigned");
    ok("one driver is never booked twice across vehicle categories; one vehicle never goes out twice; reassignment frees the driver");
  }

  // ── A hold never lapses while its payment page can be paid ─────────────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "pay-page", startMs: D, endMs: D + HOUR }).state;
    const attached = decideAttachCheckout(s, { idempotencyKey: "pay-page" }, "cs_test_page", T0 + 60 * MIN, T0 + MIN);
    assert.ok(attached.result.ok);
    s = attached.state;
    const r = s.reservations[0];
    assert.equal(r.expiresAtMs, T0 + 75 * MIN, "held until the page stops being payable (60 min) plus 15 min grace");
    assert.equal(!hold(s, { idempotencyKey: "next", startMs: D, endMs: D + HOUR }, T0 + 45 * MIN).result.ok, true, "still held at 45 minutes: the page is still payable");
    assert.ok(hold(s, { idempotencyKey: "next", startMs: D, endMs: D + HOUR }, T0 + 76 * MIN).result.ok, "free once the page can no longer be paid");
    // Never shortened: a later attach with an earlier expiry keeps the longer hold.
    const shorter = decideAttachCheckout(s, { idempotencyKey: "pay-page" }, "cs_test_page", T0 + 31 * MIN, T0 + 2 * MIN);
    assert.equal(shorter.state.reservations[0].expiresAtMs, T0 + 75 * MIN);
    // A page known at hold time works the same way.
    const known = hold(empty(), { idempotencyKey: "known", startMs: D, endMs: D + HOUR, payableUntilMs: T0 + 30 * MIN });
    assert.ok(known.result.ok && known.result.reservation.expiresAtMs === T0 + 45 * MIN);
    assert.equal(decideAttachCheckout(s, { idempotencyKey: "pay-page" }, "cs_other", null, T0 + 3 * MIN).result.ok, false, "a hold belongs to one payment page");
    ok("a checkout hold (30 min configurable) never lapses while its Stripe page can still be paid (+15 min grace)");
  }

  // ── Payment processing protects the time until the outcome is known ────────────────────
  {
    let s = hold(empty(), { idempotencyKey: "3ds", startMs: D, endMs: D + HOUR, checkoutId: "cs_test_3ds" }).state;
    const proc = decideProcessing(s, { checkoutId: "cs_test_3ds", paymentReference: "PI-3DS" }, T0 + 25 * MIN, newId);
    assert.ok(proc.result.ok && proc.result.outcome === "processing");
    s = proc.state;
    for (const later of [T0 + 2 * HOUR, T0 + 20 * HOUR]) {
      assert.equal(!hold(s, { idempotencyKey: `x${later}`, startMs: D, endMs: D + HOUR }, later).result.ok, true, "processing keeps holding, however long");
      assert.equal(sweepLedger(s, later).lapsed.length, 0, "processing never lapses on its own");
    }
    assert.equal(sweepLedger(s, T0 + 25 * HOUR).staleProcessing.length, 1, "after a day it is listed for the owner (still holding)");
    const repeated = decideProcessing(s, { checkoutId: "cs_test_3ds", paymentReference: "PI-3DS" }, T0 + 26 * MIN, newId);
    assert.ok(repeated.result.ok && repeated.result.outcome === "already_processing" && repeated.state === s);
    const done = decideConfirm(s, { checkoutId: "cs_test_3ds", paymentReference: "PI-3DS" }, T0 + 3 * HOUR, newId);
    assert.ok(done.result.ok && done.result.outcome === "confirmed" && !done.result.ownerAlert, "confirmed with no conflict: the time was protected throughout");
    const failed = decideRelease(s, { checkoutId: "cs_test_3ds" }, "payment_failed", T0 + 3 * HOUR);
    assert.ok(hold(failed.state, { idempotencyKey: "after-fail", startMs: D, endMs: D + HOUR }, T0 + 3 * HOUR).result.ok, "a failed payment frees the time");
    const other = decideConfirm(s, { checkoutId: "cs_test_3ds", paymentReference: "PI-OTHER" }, T0 + 3 * HOUR, newId);
    assert.equal(!other.result.ok && other.result.code, "different_payment");
    ok("a payment being processed holds the time until it succeeds (confirmed, no conflict) or fails (released)");
  }

  // ── Occupancy worked out against a diary that then changed ─────────────────────────────
  {
    let s = empty();
    const first = hold(s, { idempotencyKey: "a", startMs: D, endMs: D + HOUR, ifDriverVersion: 0 });
    assert.ok(first.result.ok);
    s = first.state;
    // Caller B read version 0, then A was added: B's travel time to/from A was never considered.
    const stale = hold(s, { idempotencyKey: "b", startMs: D + 70 * MIN, endMs: D + 2 * HOUR, ifDriverVersion: 0 });
    assert.equal(!stale.result.ok && stale.result.code, "diary_changed");
    assert.ok(!stale.result.ok && stale.result.driverVersion === 1, "the current version is returned for the retry");
    const retried = hold(s, { idempotencyKey: "b", startMs: D + 90 * MIN, endMs: D + 3 * HOUR, ifDriverVersion: 1 });
    assert.ok(retried.result.ok, "after working it out again (now including travel from A) it succeeds");
    const otherDriver = hold(s, { idempotencyKey: "c", driver: "driver-b", vehicle: "minibus", startMs: D, endMs: D + HOUR, ifDriverVersion: 0 });
    assert.ok(otherDriver.result.ok, "another driver's diary has its own version");
    ok("occupancy (travel, waiting, buffers) is checked against the driver's current diary: any change in between forces a recalculation");
  }

  // ── Randomised: no double booking, ever ────────────────────────────────────────────────
  {
    let rnd = 12345;
    const rand = (n: number) => {
      rnd = (rnd * 1103515245 + 12345) % 2147483648;
      return (rnd >>> 8) % n;
    };
    let s = empty();
    let now = T0;
    let steps = 0;
    let holds = 0;
    let confirms = 0;
    for (let i = 0; i < 6000; i++) {
      now += rand(4) * MIN;
      const op = rand(10);
      const start = now + HOUR + rand(48) * 15 * MIN;
      const len = (1 + rand(8)) * 15 * MIN;
      if (op < 5) {
        const sj = rand(2) === 0;
        const r = sj
          ? sjHold(s, `k${i}`, `opp-${rand(12)}`, start, start + len, [`SRC-${rand(5)}`], now)
          : hold(
              s,
              {
                idempotencyKey: `k${i}`,
                startMs: start,
                endMs: start + len,
                holdMs: (5 + rand(40)) * MIN,
                driver: ["owner", "owner", "driver-b"][rand(3)],
                vehicle: ["owner-car", "minibus", "executive"][rand(3)],
                ...(rand(3) === 0 ? { payableUntilMs: now + (30 + rand(60)) * MIN } : {}),
              },
              now,
            );
        if (r.result.ok) holds++;
        s = r.state;
      } else if (op < 7) {
        const live = s.reservations.filter((r) => isLive(r, now) && r.stage !== "confirmed");
        if (live.length) {
          const r = live[rand(live.length)];
          const c =
            rand(3) === 0 && r.stage !== "processing"
              ? decideProcessing(s, { id: r.id, paymentReference: `P${r.id}` }, now, newId)
              : decideConfirm(s, { id: r.id, paymentReference: `P${r.id}` }, now, newId);
          if (c.result.ok) confirms++;
          s = c.state;
        }
        const anyLive = s.reservations.filter((r) => isLive(r, now));
        if (anyLive.length && rand(4) === 0) {
          const r = anyLive[rand(anyLive.length)];
          s = decideReassign(s, { id: r.id }, { driver: ["owner", "driver-b", "driver-c"][rand(3)] }, now).state;
        }
      } else if (op < 8) {
        const any = s.reservations[rand(Math.max(1, s.reservations.length))];
        if (any) s = decideRelease(s, { id: any.id }, "random", now).state;
      } else if (op < 9) {
        s = decideSourceChanged(s, `SRC-${rand(5)}`, "cancelled", now).state;
        if (rand(3) === 0) s = decideSourceRestored(s, `SRC-${rand(5)}`);
      } else {
        s = sweepLedger(s, now).state;
      }
      // Invariant: among live claims that were not flagged as conflicts, no driver or vehicle is
      // committed twice at once and no opportunity is used twice.
      const live = s.reservations.filter((r) => isLive(r, now) && !r.conflict);
      for (let a = 0; a < live.length; a++) {
        for (let b = a + 1; b < live.length; b++) {
          const x = live[a];
          const y = live[b];
          if (x.driver === y.driver || x.vehicle === y.vehicle) assert.ok(!overlaps(x, y), `double booking at step ${i}: ${x.id} / ${y.id}`);
          assert.ok(!(x.opportunityId && x.opportunityId === y.opportunityId), `opportunity sold twice at step ${i}`);
        }
      }
      // Every unconfirmed claim on a withdrawn source is no longer live.
      const bad = new Set(s.invalidSources.map((x) => x.sourceRef));
      assert.ok(!s.reservations.some((r) => r.stage !== "confirmed" && isLive(r, now) && r.sourceRefs.some((x) => bad.has(x))), "withdrawn source still has a live offer");
      steps++;
    }
    assert.ok(holds > 200 && confirms > 100, `exercised enough (${holds} holds, ${confirms} confirms)`);
    ok(`randomised: ${steps} mixed holds, payments, releases, cancellations, reassignments and expiries across 3 drivers and 3 vehicles — no driver or vehicle is ever double-booked and no empty journey is sold twice (${holds} holds, ${confirms} payments)`);
  }

  // ── Privacy: the ledger stores no customer details ─────────────────────────────────────
  {
    const r = hold(empty(), { idempotencyKey: "p", startMs: D, endMs: D + HOUR }).result;
    assert.ok(r.ok);
    const keys = Object.keys(r.ok ? (r.reservation as Reservation) : {}).sort();
    assert.deepEqual(keys, [
      "checkoutId", "conflict", "createdAtMs", "driver", "endMs", "expiresAtMs", "history", "id", "idempotencyKey", "kind", "opportunityId",
      "payableUntilMs", "paymentReference", "requestReference", "sourceRefs", "stage", "startMs", "updatedAtMs", "vehicle",
    ]);
    ok("privacy: a reservation holds references, times, driver and vehicle keys only — no names, emails, phone numbers or addresses");
  }

  // ── Stage 2c: booking channels use it only through the one wiring module ───────────────
  {
    const users = execSync('grep -rlE "booking-reservations" src workers/addresses/src shared --include=*.ts --include=*.tsx || true', { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .filter((f) => !/shared\/booking-reservations\.ts$/.test(f))
      .sort();
    // Only the wiring module talks to the ledger; every channel calls the wiring.
    const direct = execSync('grep -rlE "reservationLedger\\(" workers/addresses/src --include=*.ts || true', { encoding: "utf8" }).split("\n").filter(Boolean).sort();
    assert.deepEqual(
      direct,
      ["workers/addresses/src/booking-reservations-do.ts", "workers/addresses/src/booking-reservations-handlers.ts", "workers/addresses/src/booking-reservations-wiring.ts", "workers/addresses/src/smart-journey-offers.ts"],
      "only the ledger, the owner's view, the wiring and the offer (to read the diary version) call the ledger",
    );
    assert.ok(users.includes("workers/addresses/src/booking-reservations-wiring.ts"));
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.equal((index.match(/from "\.\/booking-reservations/g) ?? []).length, 3, "index.ts registers the class, the owner view and the wiring");
    assert.ok(!/reservationLedger\(/.test(index), "index.ts never calls the ledger directly");
    const handlers = readFileSync("workers/addresses/src/booking-reservations-handlers.ts", "utf8");
    assert.match(handlers, /if \(!ownerAuthorized\(request, env\)\) return \{ status: 401/);
    assert.match(handlers, /if \(request\.method !== "GET"\) return \{ status: 405/);
    assert.ok(!/\.(hold|confirm|release|sourceChanged|sourceRestored|attach)\(/.test(handlers), "the owner view only lists");
    for (const f of readdirSync("workers/addresses").filter((x) => x.startsWith("wrangler") && x.endsWith(".toml"))) {
      assert.ok(!/RESERVATIONS_TEST_CLOCK/.test(readFileSync(`workers/addresses/${f}`, "utf8")), `${f} never enables the test clock`);
    }
    ok("only the wiring module claims time for booking channels; the owner view only lists; no config enables the test clock");
  }

  // ── Every Worker config's entry file exports every Durable Object class it binds ─────────
  // (the staging deploy refused Stage 2a once because the guarded preview entry did not re-export it)
  {
    let checked = 0;
    for (const f of readdirSync("workers/addresses").filter((x) => x.startsWith("wrangler") && x.endsWith(".toml") && !x.includes("generated"))) {
      const toml = readFileSync(`workers/addresses/${f}`, "utf8");
      if (!/BookingReservations/.test(toml)) continue;
      const main = toml.match(/^main = "([^"]+)"$/m)?.[1];
      assert.ok(main, `${f} names its entry file`);
      const entry = readFileSync(`workers/addresses/${main}`, "utf8");
      assert.match(entry, /export \{[^}]*\bBookingReservations\b[^}]*\} from/, `${main} (used by ${f}) exports BookingReservations`);
      checked++;
    }
    assert.ok(checked >= 2, "the live and staging configs are both checked");
    ok(`every config that binds the ledger has an entry file that exports it (${checked} configs)`);
  }

  console.log(`\nAll ${passed} booking reservation checks passed.`);
}

main();
