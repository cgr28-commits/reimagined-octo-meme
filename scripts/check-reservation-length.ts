/**
 * A booking's reservation takes the booking's CURRENT time (owner approval 17 Dec 2026, 22:38).
 *
 * Fault (watch-only report, 17 Dec): a payment confirmed its hold at the length the hold was made with. A hold
 * made with no road time uses a fixed allowance; the road time measured at payment was saved on the booking but
 * never reached the reservation. One live entry was 78 minutes too long. The same fault could leave one too short.
 *
 * Covers every booking channel (they all confirm through the same ledger rule): website, owner-quoted, a request
 * waiting for the owner, return journeys, amendments, reassigned jobs, late payments and repeated confirmations.
 * Tested both ways: over-estimated (too long) and under-estimated (too short). Smart Journey claims keep their
 * whole driver commitment. Runs the real ledger class with an in-process Durable Object stand-in.
 * Fictional bookings only; no network.
 *
 * Run: npx tsx scripts/check-reservation-length.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { bookingChanged, confirmPaid, driverAssigned, jobReturnedToOwner, reserveAmendment, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { decideConfirm, decideHold, decideProcessing, emptyLedger, LONGER_JOURNEY_CONFLICT, type HoldInput, type LedgerState } from "../shared/booking-reservations";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Stand-in for the ledger's Durable Object (the real class, in-process storage) ───────────────
function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    idFromName: (n: string) => n,
    get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
  } as unknown as DurableObjectNamespace;
}

const quiet = () => undefined;
const MIN = 60_000;
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 30 * 86_400_000));
const NEXT = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 31 * 86_400_000));

type B = Record<string, unknown> & { paymentReference: string };
/** A booking with NO road time and no placeable ends: the hold falls back to the fixed 2-hour allowance. */
const unmeasured = (ref: string, time: string, extra: Record<string, unknown> = {}): B => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "A farm lane near Ballymena",
  dropoffLabel: "A guest house near Cushendall",
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});
/** The same booking as saved at payment, with its measured road time. */
const measured = (b: B, minutes: number, extra: Record<string, unknown> = {}): B => ({ ...b, routeDurationMinutes: minutes, ...extra });
const needs = (b: B) => occupancyClaimsForBooking(b as never, { reference: b.paymentReference });
const env = (mode: "enforce" | "shadow" = "enforce") => {
  const ns = fakeNamespace();
  return { env: { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: mode } as never, ledger: reservationLedger(ns) };
};
type Ledger = ReturnType<typeof reservationLedger>;
const liveOf = async (ledger: Ledger, ref: string) =>
  (await ledger.list(Date.now(), Date.now() + 90 * 86_400_000)).reservations.filter((r) => r.paymentReference === ref && r.stage !== "released" && r.stage !== "invalidated").sort((a, b) => a.startMs - b.startMs);
const minutes = (r: { startMs: number; endMs: number }) => Math.round((r.endMs - r.startMs) / MIN);
/** The entries hold exactly the time the booking needs now: same start, same end, one entry per journey. */
const holdsExactly = async (ledger: Ledger, b: B, label: string) => {
  const entries = await liveOf(ledger, b.paymentReference);
  const want = needs(b).sort((x, y) => x.startMs - y.startMs);
  assert.deepEqual(entries.map((e) => [e.startMs, e.endMs]), want.map((c) => [c.startMs, c.endMs]), label);
  return entries;
};
/** Checkout (a hold from what was known then) followed by payment (the booking as saved). */
const pay = async (e: never, atCheckout: B, asSaved: B, channel = "website", stage?: "held" | "requested") => {
  const held = await reserveForCheckout(e, { booking: atCheckout as never, reference: `CK-${atCheckout.paymentReference}`, channel, ...(stage ? { stage } : {}) }, quiet);
  assert.ok(held.ok, `${channel} checkout for ${atCheckout.paymentReference}`);
  return confirmPaid(e, { booking: asSaved as never, checkoutReference: `CK-${atCheckout.paymentReference}`, paymentReference: atCheckout.paymentReference }, quiet);
};

async function main() {
  // ── 1. Too long: the fault seen live ─────────────────────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("LONG-1", "10:00");
    assert.equal(needs(atCheckout)[0].durationSource, "unknown");
    assert.equal(minutes(needs(atCheckout)[0]), 180, "no road time: 30 + 120 allowance + 30");
    const saved = measured(atCheckout, 42);
    const summary = await pay(e, atCheckout, saved);
    assert.deepEqual([summary.confirmed, summary.late, summary.conflicts.length], [1, 0, 0]);
    const [entry] = await holdsExactly(ledger, saved, "the entry holds what the booking needs");
    assert.equal(minutes(entry), 102, "30 + 42 measured + 30 (was 180)");
    assert.ok(entry.history.some((h) => h.event === "window_updated" && h.note === "180→102 min"), "the change is on the entry's record");
    // The 78 minutes it no longer holds can be booked by someone else.
    const freed = await reserveForCheckout(e, { booking: measured(unmeasured("NEXT-1", "11:45"), 20) as never, reference: "CK-NEXT-1", channel: "website" }, quiet);
    assert.ok(freed.ok, "time the first booking never needed is free again");
    ok("too long (hold 180 min, booking needs 102): payment sets the entry to 102, and the freed time can be booked");
  }

  // ── 2. Too short: the dangerous direction ────────────────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("SHORT-1", "10:00");
    const saved = measured(atCheckout, 170);
    const summary = await pay(e, atCheckout, saved);
    assert.deepEqual([summary.confirmed, summary.conflicts.length], [1, 0]);
    const [entry] = await holdsExactly(ledger, saved, "the entry holds the real drive");
    assert.equal(minutes(entry), 230, "30 + 170 measured + 30 (was 180)");
    // The extra 50 minutes are now protected: a booking that needs them is refused.
    const clash = await reserveForCheckout(e, { booking: measured(unmeasured("NEXT-2", "13:15"), 20) as never, reference: "CK-NEXT-2", channel: "website" }, quiet);
    assert.equal(clash.ok, false, "the real driving time is protected");
    assert.equal(!clash.ok && clash.code, "time_taken");
    const after = await reserveForCheckout(e, { booking: measured(unmeasured("NEXT-3", "13:50"), 20) as never, reference: "CK-NEXT-3", channel: "website" }, quiet);
    assert.ok(after.ok, "a booking after the real end is accepted");
    ok("too short (hold 180 min, booking needs 230): payment extends the entry, and the extra driving time is protected");
  }

  // ── 3. Too short, and the extra time was sold while the first customer was paying ───────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("SHORT-2", "10:00");
    const first = await reserveForCheckout(e, { booking: atCheckout as never, reference: "CK-SHORT-2", channel: "owner-quoted" }, quiet);
    assert.ok(first.ok);
    // A second customer books and pays for 13:00, just after the first hold's (too short) end at 12:30.
    const other = measured(unmeasured("OTHER-2", "13:00"), 20);
    const second = await pay(e, other, other);
    assert.deepEqual([second.confirmed, second.conflicts.length], [1, 0], "nothing wrong yet: the ledger believes 12:30 onwards is free");
    // The first customer pays. Their drive is measured at 170 minutes: it runs to 13:20.
    const saved = measured(atCheckout, 170);
    const summary = await confirmPaid(e, { booking: saved as never, checkoutReference: "CK-SHORT-2", paymentReference: "SHORT-2" }, quiet);
    assert.equal(summary.confirmed, 1, "a payment is never refused");
    assert.equal(summary.conflicts.length, 1, "the owner is told");
    assert.match(summary.conflicts[0], /paid, but the time clashes with another booking/);
    const [entry] = await holdsExactly(ledger, saved, "the entry still takes the real time");
    assert.equal(entry.conflict?.reason, LONGER_JOURNEY_CONFLICT);
    const [otherEntry] = await liveOf(ledger, "OTHER-2");
    assert.deepEqual(entry.conflict?.withIds, [otherEntry.id], "it names the booking it runs into");
    assert.equal(otherEntry.stage, "confirmed");
    assert.equal(otherEntry.conflict, null, "the other booking is not changed");
    // Confirming again (a repeated or delayed confirmation) changes nothing and does not alert twice.
    const again = await confirmPaid(e, { booking: saved as never, checkoutReference: "CK-SHORT-2", paymentReference: "SHORT-2" }, quiet);
    assert.deepEqual([again.confirmed, again.conflicts.length], [1, 0]);
    ok("too short with the extra time already sold: both payments stand, the clash is flagged once for the owner, nothing is refused or moved");
  }

  // ── 4. Return journeys: each leg on its own ──────────────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("RET-1", "09:00", { returnJourney: true, returnDate: NEXT, returnTime: "17:00" });
    assert.equal(needs(atCheckout).length, 2);
    const saved = measured(atCheckout, 42, { returnRouteDurationMinutes: 55 });
    const summary = await pay(e, atCheckout, saved);
    assert.deepEqual([summary.confirmed, summary.conflicts.length], [2, 0]);
    const entries = await holdsExactly(ledger, saved, "both legs hold what they need");
    assert.deepEqual(entries.map(minutes), [102, 115], "outbound 30+42+30, return 30+55+30 (both were 180)");
    // A return never measured itself keeps its cautious estimate: the outbound's time as a floor.
    const { env: e2, ledger: l2 } = env();
    const saved2 = measured(atCheckout, 42);
    await pay(e2, atCheckout, saved2);
    const entries2 = await holdsExactly(l2, saved2, "an unmeasured return holds its estimate");
    assert.equal(needs(saved2)[1].durationSource, "estimated");
    assert.ok(minutes(entries2[1]) >= 102);
    // The usual website case: the checkout carries the outbound road time from the quote (42) and no return time.
    // Payment saves the record with the return measured on its own (55). The reservation must use the saved time.
    const data = new Map<string, string>();
    const kv = {
      async get(k: string, t?: string) { const v = data.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
      async put(k: string, v: string) { data.set(k, v); },
      async delete(k: string) { data.delete(k); },
      async list(o: { prefix?: string }) { return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace;
    const { savePaidBookingRecord } = await import("../workers/addresses/src/paid-booking-store");
    const ns3 = fakeNamespace();
    const e3 = { BOOKING_RESERVATIONS: ns3, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv } as never;
    const l3 = reservationLedger(ns3);
    const quoted = measured(unmeasured("RET-3", "09:00", { returnJourney: true, returnDate: NEXT, returnTime: "17:00" }), 42);
    const record = { ...quoted, returnRouteDurationMinutes: 55, checkoutId: "cs_RET-3", amount: 100, currency: "GBP" };
    await savePaidBookingRecord(kv, record as never);
    const held3 = await reserveForCheckout(e3, { booking: quoted as never, reference: "CK-RET-3", channel: "website" }, quiet);
    assert.ok(held3.ok);
    assert.equal(needs(quoted)[1].durationSource, "estimated", "at checkout the return is only an estimate");
    const s3 = await confirmPaid(e3, { booking: quoted as never, checkoutReference: "CK-RET-3", paymentReference: "RET-3" }, quiet);
    assert.deepEqual([s3.confirmed, s3.conflicts.length], [2, 0]);
    const entries3 = await holdsExactly(l3, record, "the return holds the time saved with the booking");
    assert.deepEqual(entries3.map(minutes), [102, 115]);
    ok("return journeys: each leg takes its own current time (measured return 115 min, outbound 102; an unmeasured return keeps its estimate; a return measured at payment is read from the saved booking)");
  }

  // ── 5. A request waiting for the owner (short notice) ────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("REQ-1", "14:00");
    const saved = measured(atCheckout, 65);
    const summary = await pay(e, atCheckout, saved, "short-notice-request", "requested");
    assert.deepEqual([summary.confirmed, summary.conflicts.length], [1, 0]);
    const [entry] = await holdsExactly(ledger, saved, "the approved request holds what the booking needs");
    assert.equal(minutes(entry), 125);
    ok("a request held for the owner's decision: once paid, its entry takes the booking's time (180 → 125 min)");
  }

  // ── 6. Amendments ────────────────────────────────────────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const original = measured(unmeasured("AMD-1", "10:00"), 42);
    await pay(e, original, original);
    // The customer moves to 15:00 and a new drop-off. The proposed change has no road time yet (fixed allowance).
    const proposed: B = { ...unmeasured("AMD-1", "15:00"), dropoffLabel: "A hotel near Ballycastle" };
    const held = await reserveAmendment(e, original as never, proposed as never, {}, quiet);
    assert.ok(held.ok);
    // Saved with the new route measured at 95 minutes.
    const updated = measured(proposed, 95);
    const change = await bookingChanged(e, original as never, updated as never, quiet);
    assert.deepEqual(change.clashes, []);
    const [entry] = await holdsExactly(ledger, updated, "the amended booking holds its new, measured time");
    assert.equal(minutes(entry), 155, "30 + 95 + 30 (the amendment hold was 180)");
    // A later correction of the road time only (same pickup time): the entry follows.
    const corrected = measured(updated, 70);
    await bookingChanged(e, updated as never, corrected as never, quiet);
    const [after] = await holdsExactly(ledger, corrected, "a later, more accurate road time reaches the entry");
    assert.equal(minutes(after), 130);
    ok("amendments: the saved change takes its measured time (180 → 155 min), and a later road-time correction follows automatically (→ 130)");
  }

  // ── 7. Reassigned jobs ───────────────────────────────────────────────────────────────────────
  {
    const { env: e, ledger } = env();
    const atCheckout = unmeasured("DRV-1", "10:00");
    const saved = measured(atCheckout, 170);
    await pay(e, atCheckout, saved);
    await driverAssigned(e, saved as never, "outbound", "Driver Dan", quiet);
    let [entry] = await liveOf(ledger, "DRV-1");
    assert.equal(entry.driver, "driver-dan");
    assert.equal(minutes(entry), 230, "the job moves with its corrected time");
    // The owner is free for the whole 230 minutes, not just the 180 first held.
    const ownerFree = await reserveForCheckout(e, { booking: measured(unmeasured("OWN-1", "12:45"), 20) as never, reference: "CK-OWN-1", channel: "website" }, quiet);
    assert.ok(ownerFree.ok, "the owner can take a job in the time the other driver now covers");
    await releaseOwn(ledger, "CK-OWN-1");
    // A repeated confirmation while the job is with another driver changes neither the driver nor the time.
    const again = await confirmPaid(e, { booking: saved as never, checkoutReference: "CK-DRV-1", paymentReference: "DRV-1" }, quiet);
    assert.equal(again.conflicts.length, 0);
    [entry] = await liveOf(ledger, "DRV-1");
    assert.deepEqual([entry.driver, minutes(entry)], ["driver-dan", 230]);
    // The job comes back to the owner with the same, corrected time.
    const back = await jobReturnedToOwner(e, saved as never, "outbound", quiet);
    assert.deepEqual([back.moved, back.clashes.length], [1, 0]);
    [entry] = await holdsExactly(ledger, saved, "back with the owner, still the corrected time");
    assert.equal(entry.driver, "owner");
    ok("reassigned jobs: the corrected time moves to the other driver and back to the owner (230 min throughout)");
  }

  // ── 8. Smart Journey fares keep their whole driver commitment ────────────────────────────────
  {
    const { env: e, ledger } = env();
    const b = measured(unmeasured("SJ-1", "11:20"), 108);
    const pickupMs = needs(b)[0].startMs + 30 * MIN;
    const interval = { startMs: pickupMs - 30 * MIN, endMs: pickupMs + 347 * MIN }; // travel to the passenger, the ride, the onward drive and margins
    const held = await reserveForCheckout(e, { booking: b as never, reference: "CK-SJ-1", channel: "website", smartJourney: { opportunityId: "opp-1", sourceRefs: ["SRC-1"] }, interval }, quiet);
    assert.ok(held.ok);
    const summary = await confirmPaid(e, { booking: b as never, checkoutReference: "CK-SJ-1", paymentReference: "SJ-1" }, quiet);
    assert.deepEqual([summary.confirmed, summary.conflicts.length], [1, 0]);
    const [entry] = await liveOf(ledger, "SJ-1");
    assert.equal(entry.kind, "smart_journey");
    assert.equal(minutes(entry), 377, "not cut down to the ordinary 168-minute booking window");
    assert.ok(!entry.history.some((h) => h.event === "window_updated"));
    ok("a Smart Journey fare keeps its whole driver commitment (377 min) when paid");
  }

  // ── 9. Watch-only records the same, corrected time and refuses nothing ───────────────────────
  {
    const { env: e, ledger } = env("shadow");
    const atCheckout = unmeasured("WATCH-1", "10:00");
    const saved = measured(atCheckout, 42);
    const summary = await pay(e, atCheckout, saved);
    assert.equal(summary.confirmed, 1);
    const [entry] = await holdsExactly(ledger, saved, "watch-only entries are the right length too");
    assert.equal(minutes(entry), 102);
    ok("watch-only: the entry is recorded at the booking's time (102 min), so the daily comparison stays clean");
  }

  // ── 10. The rule itself (pure) ───────────────────────────────────────────────────────────────
  {
    const T0 = Date.parse("2026-12-18T06:00:00Z");
    const D = T0 + 24 * 60 * MIN;
    let seq = 0;
    const newId = () => `r${++seq}`;
    const hold = (s: LedgerState, key: string, startMs: number, endMs: number, extra: Partial<HoldInput> = {}, nowMs = T0) =>
      decideHold(s, { idempotencyKey: key, driver: "owner", vehicle: "owner-car", kind: "booking", holdMs: 30 * MIN, startMs, endMs, ...extra } as HoldInput, nowMs, newId);
    const fb = (key: string, startMs: number, endMs: number) => ({ idempotencyKey: key, kind: "booking" as const, driver: "owner", vehicle: "owner-car", startMs, endMs });
    const find = (s: LedgerState, key: string) => s.reservations.find((r) => r.idempotencyKey === key)!;

    // No current time given: nothing changes (as before).
    let s = hold(emptyLedger(), "a", D, D + 180 * MIN).state;
    let c = decideConfirm(s, { idempotencyKey: "a", paymentReference: "PAY-A" }, T0 + MIN, newId);
    assert.ok(c.result.ok && c.result.outcome === "confirmed" && !c.result.resized);
    assert.equal(find(c.state, "a").endMs, D + 180 * MIN);

    // Payment still processing, then confirmed: the time is set once, and the driver's version moves with it.
    s = hold(emptyLedger(), "b", D, D + 180 * MIN).state;
    const v0 = s.driverVersions.owner ?? 0;
    const p = decideProcessing(s, { idempotencyKey: "b", paymentReference: "PAY-B", fallback: fb("b", D, D + 230 * MIN) }, T0 + MIN, newId);
    assert.ok(p.result.ok && p.result.outcome === "processing");
    assert.deepEqual(p.result.ok && p.result.resized, { fromMinutes: 180, toMinutes: 230 });
    assert.ok((p.state.driverVersions.owner ?? 0) > v0, "the driver's committed time changed");
    c = decideConfirm(p.state, { idempotencyKey: "b", paymentReference: "PAY-B", fallback: fb("b", D, D + 230 * MIN) }, T0 + 2 * MIN, newId);
    assert.ok(c.result.ok && c.result.outcome === "confirmed" && !c.result.resized && !c.result.ownerAlert);
    assert.equal(find(c.state, "b").endMs, D + 230 * MIN);

    // A different payment for the same claim: refused as before, and the entry is not touched.
    const other = decideConfirm(c.state, { idempotencyKey: "b", paymentReference: "PAY-OTHER", fallback: fb("b", D, D + 60 * MIN) }, T0 + 3 * MIN, newId);
    assert.ok(!other.result.ok && other.result.code === "different_payment");
    assert.equal(find(other.state, "b").endMs, D + 230 * MIN);

    // An already confirmed entry brought to a corrected time later: resized once, alerting only for a new clash.
    let t = hold(c.state, "n", D + 240 * MIN, D + 300 * MIN).state;
    t = decideConfirm(t, { idempotencyKey: "n", paymentReference: "PAY-N" }, T0 + 4 * MIN, newId).state;
    const shorter = decideConfirm(t, { idempotencyKey: "b", paymentReference: "PAY-B", fallback: fb("b", D, D + 200 * MIN) }, T0 + 5 * MIN, newId);
    assert.ok(shorter.result.ok && shorter.result.outcome === "already_confirmed" && !shorter.result.ownerAlert);
    assert.deepEqual(shorter.result.ok && shorter.result.resized, { fromMinutes: 230, toMinutes: 200 });
    const longer = decideConfirm(shorter.state, { idempotencyKey: "b", paymentReference: "PAY-B", fallback: fb("b", D, D + 260 * MIN) }, T0 + 6 * MIN, newId);
    assert.ok(longer.result.ok && longer.result.outcome === "confirmed_with_conflict" && longer.result.ownerAlert);
    assert.equal(find(longer.state, "b").conflict?.reason, LONGER_JOURNEY_CONFLICT);
    assert.deepEqual(find(longer.state, "b").conflict?.withIds, [find(longer.state, "n").id]);
    const same = decideConfirm(longer.state, { idempotencyKey: "b", paymentReference: "PAY-B", fallback: fb("b", D, D + 260 * MIN) }, T0 + 7 * MIN, newId);
    assert.ok(same.result.ok && same.result.outcome === "already_confirmed" && !same.result.ownerAlert && !same.result.resized, "repeating it does nothing more");
    assert.equal(same.state, longer.state, "the ledger is not written again");

    // A late payment (its hold lapsed) is honoured at the booking's current time, and a clash there is flagged.
    let u = hold(emptyLedger(), "late", D, D + 180 * MIN).state;
    u = hold(u, "neighbour", D + 190 * MIN, D + 250 * MIN, {}, T0 + 40 * MIN).state;
    u = decideConfirm(u, { idempotencyKey: "neighbour", paymentReference: "PAY-NB" }, T0 + 41 * MIN, newId).state;
    const late = decideConfirm(u, { idempotencyKey: "late", paymentReference: "PAY-L", fallback: fb("late", D, D + 230 * MIN) }, T0 + 50 * MIN, newId);
    assert.ok(late.result.ok && late.result.outcome === "confirmed_with_conflict" && late.result.ownerAlert);
    assert.deepEqual(late.result.ok && late.result.resized, { fromMinutes: 180, toMinutes: 230 });
    assert.equal(find(late.state, "late").endMs, D + 230 * MIN);

    // A time that is not a real booking window is ignored.
    let w = hold(emptyLedger(), "odd", D, D + 180 * MIN).state;
    for (const bad of [fb("odd", D, D), fb("odd", D, D - MIN), fb("odd", D, D + 25 * 60 * MIN), fb("odd", Number.NaN, D + MIN)]) {
      const r = decideConfirm(w, { idempotencyKey: "odd", paymentReference: "PAY-ODD", fallback: bad }, T0 + MIN, newId);
      assert.ok(r.result.ok && !r.result.resized);
      assert.equal(find(r.state, "odd").endMs, D + 180 * MIN);
    }
    w = decideConfirm(w, { idempotencyKey: "odd", paymentReference: "PAY-ODD" }, T0 + MIN, newId).state;
    assert.equal(find(w, "odd").stage, "confirmed");

    // A Smart Journey claim: never resized, in any stage.
    let x = hold(emptyLedger(), "sj", D, D + 377 * MIN, { kind: "smart_journey", opportunityId: "opp", sourceRefs: ["SRC"] }).state;
    const sj = decideConfirm(x, { idempotencyKey: "sj", paymentReference: "PAY-SJ", fallback: fb("sj", D, D + 168 * MIN) }, T0 + MIN, newId);
    assert.ok(sj.result.ok && sj.result.outcome === "confirmed" && !sj.result.resized);
    x = sj.state;
    const sjAgain = decideConfirm(x, { idempotencyKey: "sj", paymentReference: "PAY-SJ", fallback: fb("sj", D, D + 168 * MIN) }, T0 + 2 * MIN, newId);
    assert.ok(sjAgain.result.ok && sjAgain.result.outcome === "already_confirmed" && !sjAgain.result.resized);
    assert.equal(find(sjAgain.state, "sj").endMs, D + 377 * MIN);
    ok("the rule: no current time → unchanged; processing then confirmed → set once; different payment → untouched; already confirmed → resized once, alert only for a new clash; late payments; odd times ignored; Smart Journey never resized");
  }

  // ── 11. Existing records: corrected only with the owner's approval ───────────────────────────
  {
    const data = new Map<string, string>();
    const kv = {
      async get(k: string, t?: string) { const v = data.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
      async put(k: string, v: string) { data.set(k, v); },
      async delete(k: string) { data.delete(k); },
      async list(o: { prefix?: string }) { return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace;
    const { savePaidBookingRecord, getPaidBookingRecord } = await import("../workers/addresses/src/paid-booking-store");
    const { handleJourneyDurationResize, DURATION_RESIZE_PATHS } = await import("../workers/addresses/src/journey-duration-resize");
    const ns = fakeNamespace();
    const ledger = reservationLedger(ns);
    const e = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow", TRACKING_STORE: kv, OWNER_ACCESS_KEY: "owner-test-key" };
    const record = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({ ...unmeasured(ref, time), checkoutId: `cs_${ref}`, amount: 100, currency: "GBP", ...extra });
    /** A reservation as the fault left it: confirmed at the length of its hold (the fixed allowance). */
    const legacy = async (b: B, leg = "outbound") => {
      const c = needs({ ...b, routeDurationMinutes: undefined, returnRouteDurationMinutes: undefined } as B).find((x) => x.leg === leg)!;
      const key = `chk:CK-${b.paymentReference}:${leg}`;
      const h = await ledger.hold({ idempotencyKey: key, kind: "booking", driver: "owner", vehicle: "owner-car", startMs: c.startMs, endMs: c.endMs, stage: "held", holdMs: 30 * MIN });
      assert.ok(h.ok, `legacy hold ${b.paymentReference} ${leg}`);
      const done = await ledger.confirm({ idempotencyKey: key, paymentReference: b.paymentReference });
      assert.ok(done.ok);
    };
    const call = (body: unknown, key = "owner-test-key", method = "POST") =>
      handleJourneyDurationResize(new Request("https://x/owner/smart-journey/durations/resize", { method, headers: { "X-Owner-Key": key, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }), e as never);
    const rowsOf = (r: { body: unknown }) => (r.body as { rows: Array<Record<string, unknown>> }).rows;
    assert.ok(DURATION_RESIZE_PATHS.has("/owner/smart-journey/durations/resize"));

    // Too long (the live case): booking needs 102, the reservation holds 180.
    const long = record("FIX-LONG-0001", "10:00", { routeDurationMinutes: 42 });
    await savePaidBookingRecord(kv, long as never);
    await legacy(long as B);
    const before = JSON.stringify(await getPaidBookingRecord(kv, "FIX-LONG-0001"));
    assert.equal((await call({}, "wrong-key")).status, 401, "owner only");
    assert.equal((await call({}, "owner-test-key", "GET")).status, 405);
    assert.equal((await call({ resizes: [] })).status, 400);
    assert.equal((await call({ resizes: [{ ref: "ONG-0001", leg: "sideways", expectMinutes: 42 }] })).status, 400);
    // Dry run by default: shows the change, writes nothing.
    const dry = await call({ resizes: [{ ref: "ONG-0001", leg: "outbound", expectMinutes: 42 }] });
    assert.equal((dry.body as { dryRun: boolean }).dryRun, true);
    assert.deepEqual([rowsOf(dry)[0].outcome, rowsOf(dry)[0].heldMinutes, rowsOf(dry)[0].neededMinutes], ["would_resize", 180, 102]);
    assert.equal(minutes((await liveOf(ledger, "FIX-LONG-0001"))[0]), 180, "a dry run changes nothing");
    // The owner approved a specific figure: any other is refused.
    const wrong = await call({ resizes: [{ ref: "ONG-0001", expectMinutes: 41 }], apply: true });
    assert.deepEqual([rowsOf(wrong)[0].outcome, rowsOf(wrong)[0].reason], ["refused", "not_the_approved_minutes"]);
    assert.equal(minutes((await liveOf(ledger, "FIX-LONG-0001"))[0]), 180);
    // Approved and applied: proved by reading the reservation back. The booking record is not written.
    const done = await call({ resizes: [{ ref: "ONG-0001", expectMinutes: 42 }], apply: true });
    assert.deepEqual([rowsOf(done)[0].outcome, rowsOf(done)[0].clash], ["resized", undefined]);
    await holdsExactly(ledger, long as B, "the reservation now holds what the booking needs");
    assert.equal(JSON.stringify(await getPaidBookingRecord(kv, "FIX-LONG-0001")), before, "the booking record is untouched");
    assert.equal(rowsOf(await call({ resizes: [{ ref: "ONG-0001", expectMinutes: 42 }], apply: true }))[0].outcome, "already_correct");

    // Too short, with the extra time already taken by another paid booking: set anyway (the drive is real) and flagged.
    const short = record("FIX-SHRT-0002", "10:00", { tripDate: NEXT, routeDurationMinutes: 170 });
    await savePaidBookingRecord(kv, short as never);
    await legacy(short as B);
    const neighbour = record("FIX-NEXT-0003", "13:00", { tripDate: NEXT, routeDurationMinutes: 20 });
    await savePaidBookingRecord(kv, neighbour as never);
    assert.ok((await reserveForCheckout(e as never, { booking: neighbour as never, reference: "CK-FIX-NEXT-0003", channel: "website" }, quiet)).ok);
    await confirmPaid(e as never, { booking: neighbour as never, checkoutReference: "CK-FIX-NEXT-0003", paymentReference: "FIX-NEXT-0003" }, quiet);
    const grown = await call({ resizes: [{ ref: "HRT-0002", expectMinutes: 170 }], apply: true });
    assert.deepEqual([rowsOf(grown)[0].outcome, rowsOf(grown)[0].heldMinutes, rowsOf(grown)[0].neededMinutes, rowsOf(grown)[0].clash], ["resized", 180, 230, true]);
    const [shortEntry] = await holdsExactly(ledger, short as B, "the real drive is protected");
    assert.equal(shortEntry.conflict?.reason, LONGER_JOURNEY_CONFLICT);
    assert.equal((await liveOf(ledger, "FIX-NEXT-0003")).length, 1, "the other booking is untouched");

    // Refused, with the reason: no stored road time; a return leg that does not exist; an unknown booking; a Smart Journey commitment.
    const unstored = record("FIX-NONE-0004", "16:00");
    await savePaidBookingRecord(kv, unstored as never);
    await legacy(unstored as B);
    assert.equal(rowsOf(await call({ resizes: [{ ref: "ONE-0004", expectMinutes: 120 }], apply: true }))[0].reason, "no_stored_road_time");
    assert.equal(rowsOf(await call({ resizes: [{ ref: "ONG-0001", leg: "return", expectMinutes: 42 }], apply: true }))[0].reason, "no_such_journey");
    assert.equal(rowsOf(await call({ resizes: [{ ref: "ZZZZ9999", expectMinutes: 42 }], apply: true }))[0].reason, "not_found");
    const sj = record("FIX-SMJO-0005", "11:20", { tripDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 33 * 86_400_000)), routeDurationMinutes: 108 });
    await savePaidBookingRecord(kv, sj as never);
    const sjNeed = needs(sj as B)[0];
    // A Smart Journey fare is only ever sold under enforced reservations, so its claim is made that way here
    // (the route under test then runs in watch-only like the rest of this check).
    const sjHeld = await reserveForCheckout({ ...e, BOOKING_RESERVATIONS_MODE: "enforce" } as never, { booking: sj as never, reference: "CK-FIX-SMJO-0005", channel: "website", smartJourney: { opportunityId: "opp-9", sourceRefs: ["SRC-9"] }, interval: { startMs: sjNeed.startMs, endMs: sjNeed.startMs + 377 * MIN } }, quiet);
    assert.ok(sjHeld.ok);
    await confirmPaid(e as never, { booking: sj as never, checkoutReference: "CK-FIX-SMJO-0005", paymentReference: "FIX-SMJO-0005" }, quiet);
    const sjRow = rowsOf(await call({ resizes: [{ ref: "MJO-0005", expectMinutes: 108 }], apply: true }))[0];
    assert.deepEqual([sjRow.outcome, sjRow.reason], ["refused", "smart_journey_commitment"]);
    assert.equal(minutes((await liveOf(ledger, "FIX-SMJO-0005"))[0]), 377);

    // A return leg, named on its own.
    const ret = record("FIX-RETN-0006", "09:00", { tripDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 35 * 86_400_000)), returnJourney: true, returnDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 36 * 86_400_000)), returnTime: "17:00", routeDurationMinutes: 42, returnRouteDurationMinutes: 55 });
    await savePaidBookingRecord(kv, ret as never);
    await legacy(ret as B, "outbound");
    await legacy(ret as B, "return");
    const retRow = rowsOf(await call({ resizes: [{ ref: "ETN-0006", leg: "return", expectMinutes: 55 }], apply: true }))[0];
    assert.deepEqual([retRow.outcome, retRow.heldMinutes, retRow.neededMinutes], ["resized", 180, 115]);
    assert.deepEqual((await liveOf(ledger, "FIX-RETN-0006")).map(minutes), [180, 115], "only the named leg changed");
    ok("existing records: dry run by default; only the approved figure; proved by reading back; the booking record is never written; too short is set and flagged; refused with a reason otherwise (no stored time, no such leg, unknown, Smart Journey); a return leg on its own");
  }

  // ── 12. The read-only audit cannot lose a live booking behind cancelled ones ─────────────────
  {
    const data = new Map<string, string>();
    const kv = {
      async get(k: string, t?: string) { const v = data.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
      async put(k: string, v: string) { data.set(k, v); },
      async delete(k: string) { data.delete(k); },
      async list(o: { prefix?: string }) { return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace;
    const { savePaidBookingRecord } = await import("../workers/addresses/src/paid-booking-store");
    const { buildDurationPreview, AUDIT_LIST_LIMIT } = await import("../workers/addresses/src/journey-duration-preview");
    const ns = fakeNamespace();
    const ledger = reservationLedger(ns);
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow", TRACKING_STORE: kv } as never;
    const ymd = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + n * 86_400_000));
    // 260 cancelled bookings, all EARLIER than the one live booking, which is 40 days away.
    for (let i = 0; i < AUDIT_LIST_LIMIT + 10; i++) {
      const ref = `FIX-CANC-${String(i).padStart(4, "0")}`;
      await savePaidBookingRecord(kv, { ...unmeasured(ref, "08:00", { tripDate: ymd(2 + (i % 30)), routeDurationMinutes: 42 }), checkoutId: `cs_${ref}`, amount: 100, currency: "GBP", status: "cancelled", operationalStatus: "cancelled" } as never);
    }
    const liveRef = "FIX-LIVE-0001";
    const live = { ...unmeasured(liveRef, "10:00", { tripDate: ymd(40), routeDurationMinutes: 42 }), checkoutId: `cs_${liveRef}`, amount: 100, currency: "GBP" } as B;
    await savePaidBookingRecord(kv, live as never);
    const c = needs(live)[0];
    const h = await ledger.hold({ idempotencyKey: `chk:CK-${liveRef}:outbound`, kind: "booking", driver: "owner", vehicle: "owner-car", startMs: c.startMs, endMs: c.endMs, stage: "held", holdMs: 30 * MIN });
    assert.ok(h.ok);
    assert.ok((await ledger.confirm({ idempotencyKey: `chk:CK-${liveRef}:outbound`, paymentReference: liveRef })).ok);
    const audit = await buildDurationPreview(env, { nowMs: Date.now(), measure: false });
    assert.equal(audit.rows.filter((r) => r.ref === liveRef.slice(-8)).length, 1, "the live booking is audited, however many cancelled bookings come before it");
    assert.equal(audit.summary.bookingsRead, 1, "cancelled bookings do not use up the audit's list");
    assert.equal(audit.summary.listLimitReached, 0);
    // The same for the recovery pass (activation) and the owner's correction route: the live booking is found.
    const { handleReservationsActivation } = await import("../workers/addresses/src/reservations-activation-handlers");
    const { handleJourneyDurationResize } = await import("../workers/addresses/src/journey-duration-resize");
    const ownerEnv = { ...(env as object), OWNER_ACCESS_KEY: "owner-test-key", BOOKING_RESERVATIONS_MODE: "enforce" } as never;
    await ledger.release({ idempotencyKey: `chk:CK-${liveRef}:outbound` }, "test: protection lost in an outage");
    const act = await handleReservationsActivation(new Request("https://x/owner/reservations/activation", { method: "POST", headers: { "X-Owner-Key": "owner-test-key", "Content-Type": "application/json" }, body: JSON.stringify({ dryRun: false }) }), ownerEnv);
    assert.equal((act.body as { paidBookings: { checked: number } }).paidBookings.checked, 1, "recovery finds the live booking behind 260 cancelled ones");
    assert.equal((await liveOf(ledger, liveRef)).length, 1, "and restores its protection");
    const rz = await handleJourneyDurationResize(new Request("https://x/owner/smart-journey/durations/resize", { method: "POST", headers: { "X-Owner-Key": "owner-test-key", "Content-Type": "application/json" }, body: JSON.stringify({ resizes: [{ ref: liveRef.slice(-8), leg: "outbound", expectMinutes: 42 }] }) }), ownerEnv);
    assert.notEqual((rz.body as { rows: Array<{ reason?: string }> }).rows[0].reason, "not_found", "the correction route finds it too");
    // A full list is reported, never silent.
    for (let i = 0; i < AUDIT_LIST_LIMIT; i++) {
      const ref = `FIX-MANY-${String(i).padStart(4, "0")}`;
      await savePaidBookingRecord(kv, { ...unmeasured(ref, "06:00", { tripDate: ymd(3 + (i % 30)), routeDurationMinutes: 42 }), checkoutId: `cs_${ref}`, amount: 100, currency: "GBP" } as never);
    }
    const full = await buildDurationPreview(env, { nowMs: Date.now(), measure: false });
    assert.equal(full.summary.bookingsRead, AUDIT_LIST_LIMIT);
    assert.equal(full.summary.listLimitReached, 1, "a full list says so");
    ok(`read-only audit: ${AUDIT_LIST_LIMIT + 10} cancelled bookings before a live one do not push it out of the audit; a full list (${AUDIT_LIST_LIMIT} bookings that hold time) is reported as listLimitReached; the recovery pass and the correction route find the live booking too`);
  }

  // ── 13. Owner-issued quotes: the road is measured BEFORE the hold ────────────────────────────
  {
    const { HOLD_MEASURE_TIMEOUT_MS } = await import("../workers/addresses/src/booking-reservations-wiring");
    const fakeRoad = (minutes: number, calls: string[]) =>
      (async (o: { pickupAddress: string; dropoffAddress: string }) => {
        calls.push(`${o.pickupAddress} → ${o.dropoffAddress}`);
        return { ok: true, metrics: { durationMinutes: minutes, distanceKm: minutes * 1.2 } };
      }) as never;
    const heldOf = async (ledger: Ledger, ref: string) =>
      (await ledger.list(Date.now(), Date.now() + 90 * 86_400_000)).reservations.filter((r) => r.idempotencyKey?.startsWith(`chk:${ref}:`) && r.stage === "held").sort((a, b) => a.startMs - b.startMs);

    // Underestimated before: an owner-quoted 3h20 drive was held at the 2-hour allowance. Now held at 200 min.
    {
      const { env: e, ledger } = env();
      const calls: string[] = [];
      const b = unmeasured("OWNQ-LONG", "08:00");
      const r = await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-LONG", channel: "bespoke", measureRoute: fakeRoad(200, calls) }, quiet);
      assert.ok(r.ok);
      const [h] = await heldOf(ledger, "CK-OWNQ-LONG");
      assert.equal(calls.length, 1, "measured once, before the hold");
      assert.deepEqual([h.startMs, h.endMs], [needs(measured(b, 200))[0].startMs, needs(measured(b, 200))[0].endMs], "the hold is the real drive plus the usual margins");
      assert.equal(minutes(h), 200 + 60);
      // A booking that would clash only with the real (longer) drive is now refused at checkout.
      const later = await reserveForCheckout(e, { booking: measured(unmeasured("OWNQ-NEXT", "11:00"), 20) as never, reference: "CK-OWNQ-NEXT", channel: "website" }, quiet);
      assert.equal(later.ok, false, "the time inside the real drive is protected before payment");
    }
    // Overestimated before: a 25-minute owner-quoted drive no longer blocks two hours.
    {
      const { env: e, ledger } = env();
      const b = unmeasured("OWNQ-SHORT", "08:00");
      assert.ok((await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-SHORT", channel: "bespoke", measureRoute: fakeRoad(25, []) }, quiet)).ok);
      assert.equal(minutes((await heldOf(ledger, "CK-OWNQ-SHORT"))[0]), 25 + 60);
    }
    // Airport collection: the usual airport waiting is added to the measured drive.
    {
      const { env: e, ledger } = env();
      const b = unmeasured("OWNQ-AIR", "08:00", { pickupLabel: "Belfast International Airport (BFS)" });
      assert.ok((await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-AIR", channel: "bespoke", measureRoute: fakeRoad(40, []) }, quiet)).ok);
      const [h] = await heldOf(ledger, "CK-OWNQ-AIR");
      assert.deepEqual([h.startMs, h.endMs], [needs(measured(b, 40))[0].startMs, needs(measured(b, 40))[0].endMs]);
      assert.ok(minutes(h) >= 40 + 60 + 60, "airport waiting and margins included");
    }
    // A return: each leg measured on its own route.
    {
      const { env: e, ledger } = env();
      const calls: string[] = [];
      const b = unmeasured("OWNQ-RET", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" });
      assert.ok((await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-RET", channel: "bespoke", measureRoute: fakeRoad(70, calls) }, quiet)).ok);
      assert.equal(calls.length, 2, "outbound and return each measured");
      assert.deepEqual((await heldOf(ledger, "CK-OWNQ-RET")).map(minutes), [130, 130]);
    }
    // Already measured: no lookup. Cannot be measured: the cautious allowance, as before, and logged.
    {
      const { env: e, ledger } = env();
      const calls: string[] = [];
      assert.ok((await reserveForCheckout(e, { booking: measured(unmeasured("OWNQ-KNOWN", "08:00"), 30) as never, reference: "CK-OWNQ-KNOWN", channel: "website", measureRoute: fakeRoad(99, calls) }, quiet)).ok);
      assert.equal(calls.length, 0);
      const logs: string[] = [];
      const failing = (async () => ({ ok: false })) as never;
      const b = unmeasured("OWNQ-FAIL", "15:00");
      assert.ok((await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-FAIL", channel: "bespoke", measureRoute: failing }, (m) => logs.push(m))).ok);
      assert.equal(minutes((await heldOf(ledger, "CK-OWNQ-FAIL"))[0]), minutes(needs(b)[0]), "the cautious allowance");
      assert.ok(logs.some((m) => /could not be measured/.test(m)), "logged");
    }
    // A slow lookup is not waited on for ever.
    {
      const { env: e, ledger } = env();
      const logs: string[] = [];
      const slow = (() => new Promise(() => undefined)) as never;
      const t0 = Date.now();
      assert.ok((await reserveForCheckout(e, { booking: unmeasured("OWNQ-SLOW", "08:00") as never, reference: "CK-OWNQ-SLOW", channel: "bespoke", measureRoute: slow }, (m) => logs.push(m))).ok);
      assert.ok(Date.now() - t0 < HOLD_MEASURE_TIMEOUT_MS + 1500);
      assert.equal((await heldOf(ledger, "CK-OWNQ-SLOW")).length, 1);
      assert.ok(logs.some((m) => /in time/.test(m)));
    }
    ok("owner-issued quotes: the road is measured before the hold (a 200-min drive held at 200 + margins, a 25-min one no longer blocks 2 hours, airport waiting added, each return leg measured); no lookup when already measured; cautious allowance and a log line when it cannot be measured or is too slow");
  }

  // ── 14. Recovery restores missing protection; overlapping unpaid pages are closed ─────────────
  {
    const W = await import("../workers/addresses/src/booking-reservations-wiring");
    const fakeStripe = (statuses: Record<string, "open" | "complete" | "expired">) => {
      const expired: string[] = [];
      W.setPageOpsForTests({
        status: async (id) => statuses[id] ?? null,
        expire: async (id) => {
          if (statuses[id] !== "open") throw new Error("not open");
          statuses[id] = "expired";
          expired.push(id);
        },
      });
      return expired;
    };
    const page = async (e: never, ref: string, time: string, checkoutId: string) => {
      const r = await reserveForCheckout(e, { booking: measured(unmeasured(ref, time), 20) as never, reference: `CK-${ref}`, channel: "website" }, quiet);
      assert.ok(r.ok, `page for ${ref}`);
      await W.attachCheckout(e, r, checkoutId, Date.now() + 30 * MIN, quiet);
    };
    const holdOf = async (ledger: Ledger, ref: string) =>
      (await ledger.list(Date.now(), Date.now() + 90 * 86_400_000)).reservations.find((r) => r.idempotencyKey === `chk:CK-${ref}:outbound`);

    // A booking at 09:00 recorded as a 30-min drive; its record now says 150 min (changed during an outage).
    // Another customer has an unpaid page at 11:30, clear of the old time, inside the real one.
    for (const [label, status] of [["open", "open"], ["paid in that instant", "complete"]] as const) {
      const { env: e, ledger } = env();
      const a = measured(unmeasured(`REC-A-${status}`, "09:00"), 30);
      await pay(e, a, a);
      await page(e, `REC-B-${status}`, "11:30", `cs_test_B_${status}`);
      const expired = fakeStripe({ [`cs_test_B_${status}`]: status });
      const corrected = measured(a, 150);
      const report = await W.backfillReservations(e, { dryRun: false, nowMs: Date.now(), paid: [corrected as never], pending: [] });
      assert.equal(report.paidBookings.restored, 1, `${label}: missing protection restored`);
      await holdsExactly(ledger, corrected, `${label}: the booking is protected for its whole journey`);
      const b = await holdOf(ledger, `REC-B-${status}`);
      if (status === "open") {
        assert.deepEqual(expired, ["cs_test_B_open"], "the overlapping unpaid page is closed at Stripe");
        assert.equal(b?.stage, "released", "and its hold released");
      } else {
        assert.deepEqual(expired, [], "a page being paid is never closed");
        assert.equal(b?.stage, "held", "its payment will be honoured and flagged by the normal payment path");
      }
    }
    // Watch-only never closes a customer's page.
    {
      const { env: e, ledger } = env("shadow");
      const a = measured(unmeasured("REC-A-SH", "09:00"), 30);
      await pay(e, a, a);
      await page(e, "REC-B-SH", "11:30", "cs_test_B_sh");
      const expired = fakeStripe({ cs_test_B_sh: "open" });
      await W.backfillReservations(e, { dryRun: false, nowMs: Date.now(), paid: [measured(a, 150) as never], pending: [] });
      assert.deepEqual(expired, []);
      assert.notEqual((await holdOf(ledger, "REC-B-SH"))?.stage, "released");
    }
    // At payment too: held at 30 min, paid as 150 min, another customer's page inside the extra time is closed.
    {
      const { env: e, ledger } = env();
      const a = unmeasured("PAY-A", "09:00");
      const held = await reserveForCheckout(e, { booking: measured(a, 30) as never, reference: "CK-PAY-A", channel: "bespoke" }, quiet);
      assert.ok(held.ok);
      await page(e, "PAY-B", "11:30", "cs_test_PAY_B");
      const expired = fakeStripe({ cs_test_PAY_B: "open" });
      const s2 = await confirmPaid(e, { booking: measured(a, 150) as never, checkoutReference: "CK-PAY-A", paymentReference: "PAY-A" }, quiet);
      assert.equal(s2.pagesClosed, 1);
      assert.deepEqual(expired, ["cs_test_PAY_B"]);
      assert.equal((await holdOf(ledger, "PAY-B"))?.stage, "released");
    }
    W.setPageOpsForTests(undefined);
    ok("recovery: missing protection restored from the confirmed booking; another customer's unpaid page inside the restored time is closed at Stripe and its hold released; a page being paid at that instant is left to be honoured and flagged; watch-only closes nothing; the same at payment when a journey turns out longer");
  }

  // ── 15. An owner-issued quotation's payment confirms its reservation ───────────────────────────
  {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("workers/addresses/src/bespoke-payment.ts", "utf8");
    const wrapper = src.slice(src.indexOf("export async function finalizeBespokeCheckout("), src.indexOf("async function finalizeBespokeCheckoutUnsafe("));
    assert.ok(wrapper.length > 0 && /const done = await finalizeBespokeCheckoutUnsafe\(input\);[\s\S]{0,400}await confirmQuotationPayment\(input\.env as never, input\.pending, done/.test(wrapper), "every owner-quote finalisation confirms the reservation before returning");
    // (That the protected checkout file is untouched is asserted by check-journey-durations.)
    const W = await import("../workers/addresses/src/booking-reservations-wiring");
    // Through the helper the branch calls, with what the pending checkout holds.
    {
      const { env: e0, ledger: l0 } = env();
      const q = measured(unmeasured("OWNQ-HELP", "06:00"), 30);
      assert.ok((await reserveForCheckout(e0, { booking: q as never, reference: "CK-OWNQ-HELP", channel: "bespoke" }, quiet)).ok);
      assert.equal(await W.confirmQuotationPayment(e0, { checkoutReference: "CK-OWNQ-HELP", booking: q }, { paid: false, paymentReference: "OWNQ-HELP" }, async () => undefined), null, "nothing when not paid");
      const s0 = await W.confirmQuotationPayment(e0, { checkoutReference: "CK-OWNQ-HELP", booking: q }, { paid: true, paymentReference: "OWNQ-HELP" }, async () => undefined);
      assert.equal(s0?.confirmed, 1);
      await holdsExactly(l0, q, "confirmed through the helper");
    }
    // And what that call does with the owner-quote hold: the held entry becomes the paid booking's, at its time.
    const { env: e, ledger } = env();
    const b = measured(unmeasured("OWNQ-PAID", "08:00"), 40);
    assert.ok((await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-PAID", channel: "bespoke" }, quiet)).ok);
    const s1 = await confirmPaid(e, { booking: b as never, checkoutReference: "CK-OWNQ-PAID", paymentReference: "OWNQ-PAID" }, quiet);
    assert.equal(s1.confirmed, 1);
    await holdsExactly(ledger, b, "the paid owner quotation stays protected");
    const again = await confirmPaid(e, { booking: b as never, checkoutReference: "CK-OWNQ-PAID", paymentReference: "OWNQ-PAID" }, quiet);
    assert.equal((await liveOf(ledger, "OWNQ-PAID")).length, 1, "a repeat changes nothing");
    void again;
    ok("an owner-issued quotation's payment confirms its reservation (before, its hold lapsed after the payment page's time and the paid journeys were left unprotected); repeats change nothing");
  }

  // ── 16. The road times measured for a hold are kept with the payment page, so payment confirms the same times ──
  // Staging, 19 Dec 2026: an owner quotation's return leg was held at its measured time (62 min) but confirmed at
  // 90 min, because the measurement was used for the hold and not kept on the booking saved with the payment page.
  {
    const W = await import("../workers/addresses/src/booking-reservations-wiring");
    const { readFileSync } = await import("node:fs");
    const calls: string[] = [];
    const road = (async (o: { pickupAddress: string; dropoffAddress: string }) => {
      calls.push(`${o.pickupAddress} → ${o.dropoffAddress}`);
      return { ok: true, metrics: { durationMinutes: 70, distanceKm: 84 } };
    }) as never;
    const { env: e, ledger } = env();
    // Outbound already measured (30 min), return not: only the return is measured before the hold.
    const b = measured(unmeasured("OWNQ-KEEP", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "18:00" }), 30);
    delete (b as Record<string, unknown>).returnRouteDurationMinutes;
    const r = await reserveForCheckout(e, { booking: b as never, reference: "CK-OWNQ-KEEP", channel: "bespoke", measureRoute: road }, quiet);
    assert.ok(r.ok && r.measured?.returnRouteDurationMinutes === 70, "the outcome reports what was measured");
    assert.equal(r.ok && r.measured?.routeDurationMinutes, undefined, "the outbound time it already had is not reported as measured");
    const heldMins = (await ledger.list(Date.now(), Date.now() + 90 * 86_400_000)).reservations
      .filter((x) => x.idempotencyKey?.startsWith("chk:CK-OWNQ-KEEP:") && x.stage === "held").sort((x, y) => x.startMs - y.startMs).map(minutes);
    const saved = W.withHoldRoadTimes(b, r);
    assert.equal((saved as { returnRouteDurationMinutes?: number }).returnRouteDurationMinutes, 70, "kept on the saved booking");
    assert.equal((saved as { routeDurationMinutes?: number }).routeDurationMinutes, 30, "a time the booking already had is never replaced");
    assert.equal(W.withHoldRoadTimes(b, { ok: false, mode: "enforce", code: "time_taken", message: "" }), b, "nothing to keep after a refusal");
    const s1 = await confirmPaid(e, { booking: saved as never, checkoutReference: "CK-OWNQ-KEEP", paymentReference: "OWNQ-KEEP" }, quiet);
    assert.equal(s1.confirmed, 2);
    const confirmedMins = (await liveOf(ledger, "OWNQ-KEEP")).sort((x, y) => x.startMs - y.startMs).map(minutes);
    assert.deepEqual(confirmedMins, heldMins, "each leg is confirmed at exactly the length it was held");
    assert.deepEqual(heldMins, [90, 130]);
    // Both places that save a payment page keep the measured times.
    assert.match(readFileSync("workers/addresses/src/bespoke-payment.ts", "utf8"), /const booking = withHoldRoadTimes\(reservationBooking, reservation\)/);
    assert.match(readFileSync("workers/addresses/src/index.ts", "utf8"), /booking: withHoldRoadTimes\(booking, reservation\)/);
    ok("the road times measured for a hold are kept with the payment page, so the payment confirms each leg at exactly the length it was held (staging found a quotation's return held at 62 min and confirmed at 90)");
  }

  console.log(`\nAll ${passed} reservation-length checks passed. Fictional bookings only; no network.`);
}

/** Gives back a test hold so the next step starts from the same diary. */
async function releaseOwn(ledger: ReturnType<typeof reservationLedger>, reference: string) {
  await ledger.release({ idempotencyKey: `chk:${reference}:outbound` }, "test hold no longer needed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
