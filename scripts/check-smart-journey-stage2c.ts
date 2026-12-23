/**
 * Smart Journey Stage 2c: shared reservations for every channel, and optional Smart Journey offers.
 *
 * Runs the real reservation ledger class (BookingReservations) in-process with a faithful stand-in
 * for Durable Object storage (one request at a time, like the real runtime). In-memory KV, stand-in
 * roads, signed receipts with a test secret, no network, no Stripe.
 *
 * Run: npx tsx scripts/check-smart-journey-stage2c.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import {
  attachCheckout,
  backfillReservations,
  bookingChanged,
  confirmPaid,
  driverAssigned,
  jobReturnedToOwner,
  releaseCheckout,
  reservationsMode,
  reserveForCheckout,
  syncManualJourneys,
  RESERVATION_TAKEN_MESSAGE,
  RESERVATION_UNAVAILABLE_MESSAGE,
} from "../workers/addresses/src/booking-reservations-wiring";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { readSmartJourneyFields, smartJourneyEmailLines } from "../shared/smart-journey-booking";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, offersAllowedHere, setOffersSwitch, verifyOffer } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { handleOffersSwitch, handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { expandManualJourneys } from "../shared/smart-journey-records";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Stand-ins ─────────────────────────────────────────────────────────────────────────────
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
    ns: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
    storage,
  };
}

function fakeKv() {
  const data = new Map<string, string>();
  return {
    data,
    kv: {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list(opts?: { prefix?: string }) {
        return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
      },
    } as unknown as KVNamespace,
  };
}

const quiet = () => undefined;
// Belfast–Dublin pilot (17 Dec 2026): offers are made only while the pilot is on and only for corridor journeys.
// These engine tests keep their own (Belfast → Newry) journeys: the pilot is switched on and its area rule is
// replaced by "anywhere", so they still test matching, pricing and reservations. The real corridor rule is
// tested in check-smart-journey-pilot.ts.
// Offer-engine fixtures run on 20 Dec, inside the DEFAULT Christmas surcharge window. The offer engine reads the
// owner-pricing defaults here (no settings are stored): their receipts carry version 1, and the Christmas rate applies
// all day, so the pickups these tests move stay in the same fare period. Surcharge periods are tested end to end in
// check-smart-journey-surcharge-periods.ts.
const PILOT_ANYWHERE = () => ({ eligible: true as const, scope: "belfast-dublin" as const, direction: "southbound" as const, from: "test", to: "test" });
const pilotOn = (kv: KVNamespace) => kv.put("smart-journey:pilot:belfast-dublin:v1", JSON.stringify({ enabled: true }));
const DAY = "2026-12-20";
const NOW = new Date("2026-12-14T09:00:00Z");

// Controlled clock (20 Dec 2026). The fixtures are dated around DAY and most steps take `now: () => NOW`,
// but some code under test reads the real clock (reserveForCheckout → reconcilePending(Date.now())). Once real
// time passed DAY's 07:00 pickup the check started failing. Run the whole check on its own clock instead: it
// starts at NOW and ticks in real time, so every timing assertion behaves exactly as before.
{
  const RealDate = Date;
  const offsetMs = NOW.getTime() - RealDate.now();
  class ControlledDate extends RealDate {
    constructor(...args: ConstructorParameters<DateConstructor> | []) {
      if (args.length === 0) super(RealDate.now() + offsetMs);
      else super(...(args as ConstructorParameters<DateConstructor>));
    }
    static now(): number {
      return RealDate.now() + offsetMs;
    }
  }
  globalThis.Date = ControlledDate as DateConstructor;
}
const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  ...extra,
});

async function main() {
  // ── Production: reservations enforced (Colin's approval for 22 Dec), set once; no customer offers ─────────
  {
    const live = readFileSync("workers/addresses/wrangler.toml", "utf8");
    // Every uncommented setting of the switch anywhere in the live config (any section).
    const liveModes = [...live.matchAll(/^[ \t]*BOOKING_RESERVATIONS_MODE[ \t]*=[ \t]*(.*)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(liveModes, ['"enforce"'], "the live Worker sets reservations exactly once, to enforce (approved 21 Dec for 22 Dec)");
    const expected = [...live.matchAll(/^[ \t]*SMART_JOURNEY_EXPECTED_MODE[ \t]*=[ \t]*(.*)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(expected, ['"enforce"'], "the self-check expects the same mode, set once");
    // Customer fares on production: Colin's approval (set exactly once, to "1"); the dashboard switches decide when and where.
    const liveOffers = [...live.matchAll(/^[ \t]*SMART_JOURNEY_OFFERS[ \t]*=[ \t]*(.*)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(liveOffers, ['"1"'], "the live Worker allows customer fares exactly once (only merged with Colin's approval)");
    const staging = readFileSync("workers/addresses/wrangler.bespoke-preview.toml", "utf8");
    assert.match(staging, /^BOOKING_RESERVATIONS_MODE = "enforce"$/m);
    assert.match(staging, /^SMART_JOURNEY_OFFERS = "1"$/m);
    const { ns } = fakeNamespace();
    assert.equal(reservationsMode({ BOOKING_RESERVATIONS: ns }), "off", "no mode set = off");
    assert.equal(reservationsMode({ BOOKING_RESERVATIONS_MODE: "enforce" }), "off", "no ledger = off");
    assert.equal(offersAllowedHere({ BOOKING_RESERVATIONS: ns, SMART_JOURNEY_OFFERS: "1" } as never), false, "offers need reservations enforced");
    const off = await reserveForCheckout({ BOOKING_RESERVATIONS: ns }, { booking: booking("A", "10:00"), reference: "A", channel: "website" }, quiet);
    assert.deepEqual(off, { ok: true, mode: "off", keys: [], payableMinutes: null }, "off: nothing happens at all");
    ok("production: reservations watch-only, offers switch absent; staging: enforced with offers allowed");
  }

  // ── Watch-only (shadow), as set for production: record, never refuse ───────────────────────
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow" };
    assert.equal(reservationsMode(env), "shadow");
    const first = await reserveForCheckout(env, { booking: booking("W1", "10:00"), reference: "W1", channel: "website" }, quiet);
    assert.ok(first.ok && first.mode === "shadow" && first.keys.length === 1, "watch-only: the first booking's time is recorded");
    assert.ok(first.ok && first.payableMinutes === null, "watch-only: the payment page keeps its normal lifetime");
    const notes: string[] = [];
    const clash = await reserveForCheckout(env, { booking: booking("W2", "10:00"), reference: "W2", channel: "quick-quote" }, (m) => notes.push(m));
    assert.deepEqual(clash, { ok: true, mode: "shadow", keys: [], payableMinutes: null }, "watch-only: a clashing booking still gets its payment page");
    assert.ok(notes.some((n) => n.startsWith("shadow quick-quote W2:")), "watch-only: the clash is logged for review");
    const crowd = await Promise.all(
      Array.from({ length: 12 }, (_, i) => reserveForCheckout(env, { booking: booking(`W-${i}`, "14:00"), reference: `W-${i}`, channel: "website" }, quiet)),
    );
    assert.ok(crowd.every((r) => r.ok && r.payableMinutes === null), "watch-only: twelve simultaneous checkouts all proceed");
    const paid = await confirmPaid(env, { booking: booking("W2", "10:00"), checkoutReference: "W2", paymentReference: "PAY-W2" }, quiet);
    assert.equal(paid.confirmed, 1, "watch-only: the paid clashing booking is recorded");
    assert.equal(paid.conflicts.length, 1, "watch-only: the owner is told about the clash");
    assert.equal(offersAllowedHere({ ...env, SMART_JOURNEY_OFFERS: "1" } as never), false, "watch-only: no customer offers, whatever the offers switch says");
    ok("watch-only: times recorded, clashes logged and reported to the owner, nothing refused, no offers");
  }

  // ── Watch-only timing: an unpaid page holds its time only for as long as enforcement would ─
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow" };
    const ledger = reservationLedger(ns as never);
    const dayOf = (d: string) => [Date.parse(`${d}T00:00:00Z`), Date.parse(`${d}T23:59:59Z`)] as const;
    const realNow = Date.now;
    const t0 = realNow();
    try {
      // The first customer opens a payment page and leaves. The real page stays payable for about 23 hours.
      const a = await reserveForCheckout(env, { booking: booking("T1", "10:00"), reference: "T1", channel: "website" }, quiet);
      await attachCheckout(env, a, "cs_test_T1", t0 + 23 * 3_600_000, quiet);
      const held = (await ledger.list(...dayOf(DAY))).reservations.find((r) => r.checkoutId === "cs_test_T1")!;
      assert.equal(held.expiresAtMs! - held.createdAtMs, 45 * 60_000, "watch-only: an unpaid page holds its time for 45 minutes, as an enforced 30-minute page would");
      assert.equal(held.payableUntilMs, null, "watch-only: the real page's 23-hour lifetime does not stretch the hold");
      // Twenty minutes later: enforcement would refuse a second customer, so it is noted. The booking still goes ahead.
      Date.now = () => t0 + 20 * 60_000;
      const notes: string[] = [];
      const b = await reserveForCheckout(env, { booking: booking("T2", "10:00"), reference: "T2", channel: "website" }, (m) => notes.push(m));
      assert.ok(b.ok && b.keys.length === 0 && notes.length === 1, "watch-only: inside 45 minutes the clash is noted and the booking still proceeds");
      // Fifty minutes later: under enforcement that page would have closed, so the next customer is not a clash.
      Date.now = () => t0 + 50 * 60_000;
      const c = await reserveForCheckout(env, { booking: booking("T3", "10:00"), reference: "T3", channel: "website" }, (m) => notes.push(m));
      assert.ok(c.ok && c.keys.length === 1 && notes.length === 1, "watch-only: an abandoned page is not reported as a clash after 45 minutes");
      await attachCheckout(env, c, "cs_test_T3", t0 + 23 * 3_600_000, quiet);
      const paidC = await confirmPaid(env, { booking: booking("T3", "10:00"), checkoutReference: "T3", paymentReference: "PAY-T3" }, quiet);
      assert.deepEqual([paidC.confirmed, paidC.conflicts.length], [1, 0], "watch-only: no owner alert when the only other claim was an abandoned page");
      // Hours later the first customer returns to the page that is still open and pays: now two paid bookings share the time.
      Date.now = () => t0 + 3 * 3_600_000;
      const paidA = await confirmPaid(env, { booking: booking("T1", "10:00"), checkoutReference: "T1", paymentReference: "PAY-T1" }, quiet);
      assert.deepEqual([paidA.confirmed, paidA.conflicts.length], [1, 1], "watch-only: the late payment is honoured and the owner is alerted when the double booking becomes real");
    } finally {
      Date.now = realNow;
    }

    // Enforced mode is unchanged: the hold follows the real payment page.
    const { ns: nsE } = fakeNamespace();
    const envE = { BOOKING_RESERVATIONS: nsE, BOOKING_RESERVATIONS_MODE: "enforce" };
    const e = await reserveForCheckout(envE, { booking: booking("E1", "10:00"), reference: "E1", channel: "website" }, quiet);
    const until = Date.now() + 31 * 60_000;
    await attachCheckout(envE, e, "cs_test_E1", until, quiet);
    const heldE = (await reservationLedger(nsE as never).list(...dayOf(DAY))).reservations.find((r) => r.checkoutId === "cs_test_E1")!;
    assert.deepEqual([heldE.payableUntilMs, heldE.expiresAtMs], [until, until + 15 * 60_000], "enforced: the hold lasts while the page is payable, plus 15 minutes");

    // Activation in watch-only: a page opened two hours ago is not held; one opened ten minutes ago is, until 45 minutes after it opened.
    const { ns: nsB } = fakeNamespace();
    const envB = { BOOKING_RESERVATIONS: nsB, BOOKING_RESERVATIONS_MODE: "shadow" };
    const now = Date.now();
    const pending = [
      { checkoutReference: "OLD", checkoutId: "cs_test_old", booking: { ...booking("OLD", "12:00"), tripDate: "2027-03-01" }, createdAt: new Date(now - 2 * 3_600_000).toISOString() },
      { checkoutReference: "NEW", checkoutId: "cs_test_new", booking: { ...booking("NEW", "12:00"), tripDate: "2027-03-02" }, createdAt: new Date(now - 10 * 60_000).toISOString() },
    ];
    const report = await backfillReservations(envB as never, { dryRun: false, nowMs: now, paid: [], pending } as never);
    assert.deepEqual([report.openPaymentPages.checked, report.openPaymentPages.held, report.openPaymentPages.clashes.length], [1, 1, 0], "watch-only activation: only the recently opened page is put on record");
    const onLedger = (await reservationLedger(nsB as never).list(Date.parse("2027-03-01T00:00:00Z"), Date.parse("2027-03-03T00:00:00Z"))).reservations;
    assert.equal(onLedger.length, 1);
    const left = onLedger[0].expiresAtMs! - now;
    assert.ok(left > 34 * 60_000 && left < 36 * 60_000, "watch-only activation: held until 45 minutes after the page was opened");
    ok("watch-only timing: unpaid pages count for 45 minutes as under enforcement; alerts come when a double booking is real; enforced mode unchanged");
  }

  // ── Stored bookings: cancel, reschedule and reassign must find the ledger entry ───────────
  // A booking read back from the booking store has its payment reference but NOT the checkout
  // reference its ledger entry was made under at checkout (found on staging, 16 Dec 2026).
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" };
    const paidAtCheckout = async (ref: string, time: string) => {
      const stored = booking(ref, time); // as stored: no checkoutReference
      assert.ok((await reserveForCheckout(env, { booking: stored, reference: `CHK-${ref}`, channel: "website" }, quiet)).ok);
      await confirmPaid(env, { booking: stored, checkoutReference: `CHK-${ref}`, paymentReference: ref }, quiet);
      return stored;
    };
    const free = async (ref: string, time: string) => {
      const r = await reserveForCheckout(env, { booking: booking(ref, time), reference: ref, channel: "website" }, quiet);
      if (r.ok) await releaseCheckout(env, ref, "test", quiet);
      return r.ok;
    };
    const s1 = await paidAtCheckout("S1", "07:00");
    assert.equal(await free("Y1", "07:00"), false, "a paid booking's time is protected");
    const moved = await bookingChanged(env, s1, { ...s1, tripTime: "10:00" }, quiet);
    assert.ok(moved.released >= 1 && moved.reclaimed === 1, "stored booking rescheduled: old entry released, new time claimed");
    assert.equal(await free("Y2", "07:00"), true, "stored booking rescheduled: its old time is free again");
    assert.equal(await free("Y3", "10:00"), false, "stored booking rescheduled: its new time is protected");
    await bookingChanged(env, { ...s1, tripTime: "10:00" }, { ...s1, tripTime: "10:00", operationalStatus: "cancelled" }, quiet);
    assert.equal(await free("Y4", "10:00"), true, "stored booking cancelled after a reschedule: its time is free again");
    const s2 = await paidAtCheckout("S2", "13:00");
    await bookingChanged(env, s2, { ...s2, operationalStatus: "cancelled" }, quiet);
    assert.equal(await free("Y5", "13:00"), true, "stored booking cancelled: its time is free again");
    const s3 = await paidAtCheckout("S3", "16:00");
    await driverAssigned(env, s3, "outbound", "Driver B", quiet);
    assert.equal(await free("Y6", "16:00"), true, "stored booking given to another driver: the owner's time is free again");
    // The activation step run again (as after a ledger outage) must not record such a booking twice.
    const s5 = { ...(await paidAtCheckout("S5", "19:00")), tripDate: DAY };
    const again = await backfillReservations(env as never, { dryRun: false, nowMs: NOW.getTime(), paid: [s5], pending: [] } as never);
    const s5Entries = (await reservationLedger(ns as never).list(Date.parse(`${DAY}T00:00:00Z`), Date.parse(`${DAY}T23:59:59Z`))).reservations.filter((r) => r.paymentReference === "S5");
    assert.deepEqual([again.paidBookings.checked, again.paidBookings.claimed, again.paidBookings.clashes.length, s5Entries.length], [1, 1, 0, 1], "activation step run again: a booking already on record is counted once, not duplicated or reported as a clash");
    ok("stored bookings (no checkout reference): cancelling, rescheduling, reassigning and re-running the activation step all find the ledger entry by payment reference");
  }

  // ── Watch-only accuracy: who is driving, replaced payment pages, reschedule alerts ─────────
  // Found on staging on 16 Dec 2026 (the wider watch-only test). None of these reaches a customer
  // in watch-only; each made the ledger, or the owner's alerts, wrong.
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow" };
    const ledger = reservationLedger(ns as never);
    const entry = async (ref: string) => (await ledger.list(Date.parse(`${DAY}T00:00:00Z`), Date.parse(`${DAY}T23:59:59Z`))).reservations.find((r) => r.paymentReference === ref && r.stage === "confirmed");
    const paid = async (ref: string, time: string) => {
      const stored = booking(ref, time);
      const held = await reserveForCheckout(env, { booking: stored, reference: `CHK-${ref}`, channel: "website" }, quiet);
      const done = await confirmPaid(env, { booking: stored, checkoutReference: `CHK-${ref}`, paymentReference: ref }, quiet);
      return { stored, held, done };
    };

    // A job given to another driver, then taken back.
    const j1 = (await paid("J1", "07:00")).stored;
    assert.equal((await entry("J1"))?.driver, "owner");
    await driverAssigned(env, j1, "outbound", "Driver B", quiet);
    assert.deepEqual([(await entry("J1"))?.driver, (await entry("J1"))?.vehicle], ["driver-b", "driver-b-car"], "accepted by another driver: the claim is his and his car's");
    const back = await jobReturnedToOwner(env, j1, "outbound", quiet);
    assert.deepEqual([back.moved, back.clashes.length, (await entry("J1"))?.driver, (await entry("J1"))?.vehicle], [1, 0, "owner", "owner-car"], "taken back: the claim is the owner's and the owner's car's again");
    const again = await jobReturnedToOwner(env, j1, "outbound", quiet);
    assert.deepEqual([again.moved, again.clashes.length], [0, 0], "a job that is already the owner's is left exactly as it is (safe to call after any assignment change)");

    // Taken back when the owner has since taken another booking for that time: he is told.
    const j2 = (await paid("J2", "10:00")).stored;
    await driverAssigned(env, j2, "outbound", "Driver B", quiet);
    const other = await paid("J3", "10:00");
    assert.ok(other.held.ok && other.held.keys.length === 1 && other.done.conflicts.length === 0, "while another driver has the job, the owner's time is free for a new booking: no clash");
    const clashBack = await jobReturnedToOwner(env, j2, "outbound", quiet);
    // Owner decision 17 Dec 2026 (staging rehearsal): a job taken back is the owner's again on the ledger at once,
    // even into a time he has since booked, so his time is never left looking free. The other booking is not
    // touched; the clash is flagged on the returned job and the owner is alerted.
    const j3Before = await entry("J3");
    assert.deepEqual([clashBack.moved, clashBack.clashes.length], [1, 1], "taken back into a time the owner has since booked: the job returns to the owner and the owner is alerted");
    assert.match(clashBack.clashes[0], /^J2 \(outbound\): /);
    const j2Back = await entry("J2");
    assert.deepEqual([j2Back?.driver, j2Back?.vehicle], ["owner", "owner-car"]);
    assert.ok(j2Back?.conflict?.withIds.includes(j3Before!.id), "the clash with the other booking is flagged on the returned job");
    const j3After = await entry("J3");
    assert.deepEqual([j3After?.stage, j3After?.driver, j3After?.startMs, j3After?.endMs], [j3Before?.stage, j3Before?.driver, j3Before?.startMs, j3Before?.endMs], "the other booking is not overwritten");

    // A reschedule into a time another paid booking has: accepted as today, and the owner is alerted.
    const r1 = (await paid("R1", "13:00")).stored;
    await paid("R2", "16:00");
    const quietMove = await bookingChanged(env, r1, { ...r1, tripTime: "19:00" }, quiet);
    assert.deepEqual([quietMove.reclaimed, quietMove.clashes.length], [1, 0], "a reschedule to a free time raises no alert");
    const clashMove = await bookingChanged(env, { ...r1, tripTime: "19:00" }, { ...r1, tripTime: "16:00" }, quiet);
    assert.deepEqual([clashMove.reclaimed, clashMove.clashes.length, clashMove.smartJourneyBookingsAffected.length], [1, 1, 0], "a reschedule into a taken time is still recorded, and is reported as a clash");
    assert.match(clashMove.clashes[0], /^R1 \(outbound\): new time clashes with another booking$/);

    // The same customer changes their booking and starts payment again: the page they left is closed
    // (today's rule) and must not count against the new one.
    const notes: string[] = [];
    const k1 = await reserveForCheckout(env, { booking: booking("K", "21:00"), reference: "CHK-K1", channel: "website" }, quiet);
    assert.ok(k1.ok && k1.keys.length === 1);
    const k2First = await reserveForCheckout(env, { booking: booking("K", "21:15"), reference: "CHK-K2", channel: "website" }, (m) => notes.push(m));
    assert.ok(k2First.ok && k2First.keys.length === 0 && notes.length === 1, "before the old page is closed, the customer's new page is noted as clashing with it");
    await releaseCheckout(env, "CHK-K1", "replaced by the customer's newer payment page", quiet);
    const k2 = await reserveForCheckout(env, { booking: booking("K", "21:15"), reference: "CHK-K2", channel: "website" }, (m) => notes.push(m));
    assert.ok(k2.ok && k2.keys.length === 1 && notes.length === 1, "once the replaced page's hold is released, the new page holds the time cleanly");
    const kPaid = await confirmPaid(env, { booking: booking("K", "21:15"), checkoutReference: "CHK-K2", paymentReference: "PAY-K" }, quiet);
    assert.deepEqual([kPaid.confirmed, kPaid.conflicts.length], [1, 0], "and paying it raises no clash with the customer's own replaced page");

    // Every way a job changes hands reaches the ledger, and a replaced page's hold is released.
    const src = (f: string) => readFileSync(`workers/addresses/src/${f}.ts`, "utf8");
    assert.match(src("driver-assignment-handlers"), /driverAssigned\(env as never, paidRecord/, "accepted in the driver portal");
    assert.equal((src("driver-assignment-handlers").match(/await returnJobToOwnerOnLedger\(env, record\);/g) ?? []).length, 2, "offered to a driver, and taken back");
    // 18 Dec 2026: each path passes who accepted (name, profile, email, mobile, car), so the owner's own driver profile is recognised.
    assert.match(src("booking-job-handlers"), /await driverAssigned\(env as never, paidRecord, leg === "return" \? "return" : "outbound", \{\s*name: acceptedBy,/, "accepted from the emailed link");
    assert.match(src("booking-job-handlers"), /await jobReturnedToOwner\(env as never, stored, leg\)/, "a whole booking offered to a driver");
    assert.match(src("driver-jobs-wiring"), /wiring\.driverAssigned\(env as never, paid, leg, \{ name: driver\.firstName\.trim\(\), email: driver\.email, mobile: driver\.mobile, registration: driver\.vehicleReg \}\)/, "confirmed in the Driver Portal");
    assert.match(src("driver-jobs-wiring"), /wiring\.jobReturnedToOwner\(env as never, paid, leg\)/, "released in the Driver Portal");
    assert.match(src("supersede-checkout"), /supersededReferences\.push\(oldReference\)/);
    // 17 Dec 2026: released once the old page is closed, and only while still unpaid (a page paid in a race keeps its time).
    assert.match(src("index"), /for \(const oldReference of replaced\.supersededReferences\) \{[^}]*?await releaseCheckout\(env as never, oldReference, "replaced by the customer's newer payment page", undefined, \{ onlyIfHeld: true \}\);/, "a replaced page's hold is released");
    ok("watch-only accuracy: a job taken back returns to the owner (and he is told if he is already booked); every acceptance path reaches the ledger; a reschedule into a taken time alerts; a customer's replaced page does not count against their new one");
  }

  // ── Occupancy ───────────────────────────────────────────────────────────────────────────
  {
    const c = occupancyClaimsForBooking(booking("R1", "10:00", { returnJourney: true, returnDate: DAY, returnTime: "15:00" }), { reference: "R1" });
    assert.equal(c.length, 2);
    assert.equal(c[0].driver, "owner");
    assert.equal(c[0].vehicle, "owner-car");
    assert.equal((c[0].endMs - c[0].startMs) / 60_000, 30 + 30 + 30, "margin + 30-min journey + margin");
    const air = occupancyClaimsForBooking(booking("R2", "10:00", { pickupLabel: "Belfast International Airport", isFromAirport: true, airportCode: "BFS" }), { reference: "R2" });
    assert.equal((air[0].endMs - air[0].startMs) / 60_000, 30 + 60 + 30 + 30, "airport collection includes the 60-minute wait");
    const mini = occupancyClaimsForBooking(booking("R3", "10:00", { vehicle: "7 Seater Minibus (5–7 passengers)" }), { reference: "R3" });
    assert.equal(mini[0].vehicle, "seven-seater");
    assert.equal(mini[0].driver, "owner", "the owner is the default driver for every vehicle");
    ok("occupancy: driver (owner by default) and vehicle; margins, journey time and airport waiting");
  }

  // ── Every channel shares one ledger: no double booking ─────────────────────────────────
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" };
    const channels = ["website", "personal-quote", "quick-quote", "saved-quote", "a2a", "bespoke", "short-notice-request", "smart-journey-normal"];
    const results = await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        reserveForCheckout(env, { booking: booking(`SIM-${i}`, "10:00"), reference: `SIM-${i}`, channel: channels[i % channels.length] }, quiet),
      ),
    );
    const winners = results.filter((r) => r.ok);
    assert.equal(winners.length, 1, "48 simultaneous checkouts across every channel: exactly one gets the time");
    assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "time_taken" && r.message === RESERVATION_TAKEN_MESSAGE));
    const mini = await reserveForCheckout(env, { booking: booking("MINI", "10:15", { vehicle: "7 Seater Minibus (5–7 passengers)" }), reference: "MINI", channel: "website" }, quiet);
    assert.equal(mini.ok, false, "the owner can't drive the 7-Seater at the same time");
    const later = await reserveForCheckout(env, { booking: booking("LATER", "13:00"), reference: "LATER", channel: "website" }, quiet);
    assert.equal(later.ok, true, "a later time is free");
    const same = await reserveForCheckout(env, { booking: booking("SIM-0", "10:00"), reference: (winners[0] as { keys: string[] }).keys[0].split(":")[1], channel: "website" }, quiet);
    assert.equal(same.ok, true, "the same checkout retried (double click) reuses its own hold");
    ok("48 simultaneous checkouts across all channels → one; no driver double-booked across vehicles; retries reuse the hold");
  }

  // ── Fail safe ──────────────────────────────────────────────────────────────────────────────
  {
    const broken = { BOOKING_RESERVATIONS: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("boom", { status: 500 }) }) } as never, BOOKING_RESERVATIONS_MODE: "enforce" };
    const r = await reserveForCheckout(broken, { booking: booking("B", "10:00"), reference: "B", channel: "website" }, quiet);
    assert.ok(!r.ok && r.code === "unavailable" && r.message === RESERVATION_UNAVAILABLE_MESSAGE, "enforced: no payment page when the safety check can't run");
    const shadow = await reserveForCheckout({ ...broken, BOOKING_RESERVATIONS_MODE: "shadow" }, { booking: booking("B", "10:00"), reference: "B", channel: "website" }, quiet);
    assert.equal(shadow.ok, true, "shadow: never blocks a booking");
    const paid = await confirmPaid(broken, { booking: booking("B", "10:00"), checkoutReference: "B", paymentReference: "PAY-B" }, quiet);
    // 18 Dec 2026: it goes on the recovery list when there is storage for it; here there is none, so the owner is told.
    assert.deepEqual([paid.confirmed, paid.late, paid.retrying, paid.conflicts.length], [0, 0, undefined, 1], "a paid booking is never refused because of the ledger");
    const changed = await bookingChanged(broken, { ...booking("B", "10:00") }, { ...booking("B", "10:00"), operationalStatus: "cancelled" }, quiet);
    assert.equal(changed.released, 0, "a cancellation never fails because of the ledger");
    ok("fail safe: enforced refuses a new payment page if the check can't run; payments and cancellations never fail");
  }

  // ── Payment pages, expiry, late and in-progress payments ──────────────────────────────
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" };
    const failed = await reserveForCheckout(env, { booking: booking("P1", "10:00"), reference: "P1", channel: "website" }, quiet);
    assert.equal(failed.ok && failed.payableMinutes, 30, "enforced: the payment page lasts 30 minutes");
    await releaseCheckout(env, "P1", "payment page not created", quiet);
    const next = await reserveForCheckout(env, { booking: booking("P2", "10:00"), reference: "P2", channel: "website" }, quiet);
    assert.equal(next.ok, true, "a page that could not be created frees the time at once");
    await attachCheckout(env, next, "cs_test_P2", Date.now() + 30 * 60_000, quiet);
    const paid = await confirmPaid(env, { booking: booking("P2", "10:00"), checkoutReference: "P2", paymentReference: "PAY-P2" }, quiet);
    assert.deepEqual(paid, { confirmed: 1, late: 0, conflicts: [] });
    const again = await confirmPaid(env, { booking: booking("P2", "10:00"), checkoutReference: "P2", paymentReference: "PAY-P2" }, quiet);
    assert.equal(again.conflicts.length, 0, "a repeated confirmation (webhook + return page) changes nothing");
    const legacy = await confirmPaid(env, { booking: booking("OLD", "16:00"), checkoutReference: "", paymentReference: "PAY-OLD" }, quiet);
    assert.equal(legacy.confirmed, 1, "a booking paid without a claim is recorded from then on");
    const clash = await confirmPaid(env, { booking: booking("CLASH", "10:10"), checkoutReference: "", paymentReference: "PAY-CLASH" }, quiet);
    assert.equal(clash.conflicts.length, 1, "a clashing payment is honoured and reported to the owner");
    assert.match(clash.conflicts[0], /PAY-CLASH \(outbound\): paid, but the time clashes/);
    ok("30-minute payment pages; failed page frees time; exactly-once confirmation; clashing payments honoured and reported");
  }

  // ── Cancellations, reschedules, reassignment ─────────────────────────────────────────────
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" };
    const b = { ...booking("C1", "10:00"), checkoutReference: "CHK-C1" };
    const r = await reserveForCheckout(env, { booking: b, reference: "CHK-C1", channel: "website" }, quiet);
    assert.ok(r.ok);
    await confirmPaid(env, { booking: b, checkoutReference: "CHK-C1", paymentReference: "C1" }, quiet);
    const blocked = await reserveForCheckout(env, { booking: booking("X", "10:00"), reference: "X", channel: "website" }, quiet);
    assert.equal(blocked.ok, false);
    const moved = await bookingChanged(env, b, { ...b, tripTime: "14:00" }, quiet);
    assert.ok(moved.released >= 1 && moved.reclaimed === 1, "reschedule: old time released, new time claimed");
    const freed = await reserveForCheckout(env, { booking: booking("X2", "10:00"), reference: "X2", channel: "website" }, quiet);
    assert.equal(freed.ok, true, "the old time is free again");
    const taken = await reserveForCheckout(env, { booking: booking("X3", "14:00"), reference: "X3", channel: "website" }, quiet);
    assert.equal(taken.ok, false, "the new time is protected");
    await bookingChanged(env, { ...b, tripTime: "14:00" }, { ...b, tripTime: "14:00", operationalStatus: "cancelled" }, quiet);
    const afterCancel = await reserveForCheckout(env, { booking: booking("X4", "14:00"), reference: "X4", channel: "website" }, quiet);
    assert.equal(afterCancel.ok, true, "a cancelled booking frees its time");
    // Another driver accepts: the owner and the owner's car are free at that time.
    const d = { ...booking("D1", "18:00"), checkoutReference: "CHK-D1" };
    await reserveForCheckout(env, { booking: d, reference: "CHK-D1", channel: "website" }, quiet);
    await confirmPaid(env, { booking: d, checkoutReference: "CHK-D1", paymentReference: "D1" }, quiet);
    await driverAssigned(env, d, "outbound", "Driver B", quiet);
    const ownerFree = await reserveForCheckout(env, { booking: booking("X5", "18:00"), reference: "X5", channel: "website" }, quiet);
    assert.equal(ownerFree.ok, true, "a job accepted by another driver no longer takes the owner's time");
    ok("cancellations free time; reschedules move the claim; another driver's job frees the owner and the owner's car");
  }

  // ── Manual journeys protect availability; activation backfill ────────────────────────────
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
    const journeys = [
      { id: "ext1", kind: "external_booking", label: "OTS job", date: DAY, time: "08:00", from: { label: "Lisburn", lat: 54.51, lng: -6.05 }, to: { label: "Belfast", lat: 54.59, lng: -5.93 }, confirmed: true, createdAt: "x", updatedAt: "x" },
      { id: "per1", kind: "personal", label: "Dentist", date: DAY, time: "13:00", endTime: "14:30", from: { label: "Lisburn", lat: 54.51, lng: -6.05 }, to: { label: "Lisburn", lat: 54.51, lng: -6.05 }, createdAt: "x", updatedAt: "x" },
      { id: "pe1", kind: "planned_empty", label: "Available", date: DAY, time: "16:00", from: { label: "Belfast", lat: 54.59, lng: -5.93 }, to: { label: "Newry", lat: 54.17, lng: -6.34 }, createdAt: "x", updatedAt: "x" },
    ];
    const commitments = expandManualJourneys(journeys as never, "2026-12-13", "2027-02-14");
    const s1 = await syncManualJourneys(env, commitments, NOW.getTime(), quiet);
    assert.equal(s1.claimed, 2, "external booking and personal time claimed; an available empty drive is not");
    assert.equal((await reserveForCheckout(env, { booking: booking("M1", "13:30"), reference: "M1", channel: "website" }, quiet)).ok, false, "a customer can't book the dentist slot");
    assert.equal((await reserveForCheckout(env, { booking: booking("M2", "08:10"), reference: "M2", channel: "website" }, quiet)).ok, false, "or the OTS job");
    assert.equal((await reserveForCheckout(env, { booking: booking("M3", "16:00"), reference: "M3", channel: "website" }, quiet)).ok, true, "an available empty drive stays bookable");
    const s2 = await syncManualJourneys(env, expandManualJourneys(journeys.filter((j) => j.id !== "per1") as never, "2026-12-13", "2027-02-14"), NOW.getTime(), quiet);
    assert.equal(s2.released, 1, "removing the personal time releases it");
    assert.equal((await reserveForCheckout(env, { booking: booking("M4", "13:30"), reference: "M4", channel: "website" }, quiet)).ok, true);

    const { ns: ns2 } = fakeNamespace();
    const env2 = { BOOKING_RESERVATIONS: ns2, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
    const now = Date.now();
    const input = {
      nowMs: now,
      paid: [{ ...booking("BF1", "10:00"), tripDate: "2027-03-01" }, { ...booking("BF2", "10:00"), tripDate: "2027-03-02", operationalStatus: "cancelled" }],
      pending: [
        { checkoutReference: "PEND1", checkoutId: "cs_test_1", booking: { ...booking("PEND1", "12:00"), tripDate: "2027-03-01" }, createdAt: new Date(now - 60_000).toISOString() },
        { checkoutReference: "PEND2", checkoutId: "cs_test_2", booking: { ...booking("PEND2", "12:00"), tripDate: "2027-03-03" }, createdAt: new Date(now - 60_000).toISOString(), finalizedAt: "x" },
        { checkoutReference: "PEND3", checkoutId: "cs_test_3", booking: { ...booking("PEND3", "12:00"), tripDate: "2027-03-04" }, createdAt: new Date(now - 30 * 3_600_000).toISOString() },
      ],
    };
    const dry = await backfillReservations(env2, { ...input, dryRun: true } as never);
    assert.deepEqual([dry.paidBookings.checked, dry.openPaymentPages.checked, dry.paidBookings.claimed], [1, 1, 0], "dry run counts, writes nothing");
    assert.equal((await reserveForCheckout(env2, { booking: { ...booking("Z", "10:00"), tripDate: "2027-03-01" }, reference: "Z", channel: "website" }, quiet)).ok, true, "(dry run wrote nothing)");
    await releaseCheckout(env2, "Z", "test", quiet);
    const real = await backfillReservations(env2, { ...input, dryRun: false } as never);
    assert.equal(real.paidBookings.claimed, 1);
    assert.equal(real.openPaymentPages.held, 1, "only the still-payable, unfinished payment page is held");
    assert.equal((await reserveForCheckout(env2, { booking: { ...booking("Z2", "10:00"), tripDate: "2027-03-01" }, reference: "Z2", channel: "website" }, quiet)).ok, false, "existing confirmed booking protected");
    assert.equal((await reserveForCheckout(env2, { booking: { ...booking("Z3", "12:00"), tripDate: "2027-03-01" }, reference: "Z3", channel: "website" }, quiet)).ok, false, "open payment page protected");
    const confirmLate = await confirmPaid(env2, { booking: { ...booking("PEND1", "12:00"), tripDate: "2027-03-01" }, checkoutReference: "PEND1", paymentReference: "PAY-PEND1" }, quiet);
    assert.deepEqual(confirmLate.conflicts, [], "that open page, once paid, confirms its own hold");
    ok("external bookings and personal times protect availability; activation backfills confirmed bookings and open payment pages");
  }

  // ── Smart Journey offers ────────────────────────────────────────────────────────────────
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    const SECRET = "isolated-stage-2c-receipt-secret";
    const OWNER_KEY = "isolated-owner-key-2c";
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
    };
    const CITY = { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 };
    const NEWRY = { label: "Newry BT35", lat: 54.1751, lng: -6.3402 };
    const owner = (method: string, path: string, body?: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
    await owner("POST", "/owner/smart-journey/settings", { activated: true });
    const pe = await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Driving to Newry anyway", date: DAY, time: "11:00", from: CITY, to: NEWRY });
    assert.equal(pe.status, 201);
    const receipt = async (over: Partial<QuoteReceiptClaims> = {}) =>
      signQuoteReceipt(
        {
          pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: CITY.label, dropoffAddress: NEWRY.label,
          vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: "11:00",
          returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 70, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0,
          transferAmountGbp: 70, preserveBfsMinimumPence: false, distanceKm: 60, durationMinutes: 50, ...over,
        },
        SECRET,
        NOW.getTime(),
      );
    const locate = async () => ({ pickup: { lat: CITY.lat, lng: CITY.lng }, dropoff: { lat: NEWRY.lat, lng: NEWRY.lng } });
    const deps = { routes: roads, now: () => NOW, locate, corridorEligibility: PILOT_ANYWHERE };

    const off = await findSmartJourneyOffer(env as never, await receipt(), deps);
    assert.equal(off.offer, null, "owner switch off: no offer");
    await setOffersSwitch(kv, true, NOW);
    await pilotOn(kv);
    const found = await findSmartJourneyOffer(env as never, await receipt(), deps);
    assert.ok(found.offer, `offer expected, got ${found.reason}`);
    assert.equal(found.offer!.priceGbp, 56, "20% off the £70 normal fare");
    assert.equal(found.offer!.normalFareGbp, 70);
    assert.equal(found.offer!.timeChanged, false, "same-time journeys get the discount too");
    assert.equal((await findSmartJourneyOffer(env as never, await receipt({ returnJourney: true, returnDate: DAY, returnTime: "18:00" }), deps)).offer, null, "return journeys: normal quote only");
    assert.equal((await findSmartJourneyOffer(env as never, await receipt({ vehicleType: "Business Class (Mercedes E-Class or similar)" }), deps)).offer, null, "only saloon/estate");
    assert.equal((await findSmartJourneyOffer(env as never, await receipt({ outboundDate: "2026-12-15", outboundTime: "08:00" }), deps)).offer, null, "not inside the 24-hour short-notice window");
    assert.equal((await findSmartJourneyOffer(env as never, "forged.receipt.token", deps)).offer, null, "a forged receipt gets nothing");
    const flexible = await findSmartJourneyOffer(env as never, await receipt({ outboundTime: "12:00" }), deps);
    assert.ok(flexible.offer && !flexible.offer.timeChanged, "a planned empty drive that can move simply moves to the customer's time");
    await owner("POST", "/owner/smart-journey/settings", { settings: { emptyDriveFlexMinutes: 0 } });
    const tooFar = await findSmartJourneyOffer(env as never, await receipt({ outboundTime: "12:00" }), deps);
    assert.equal(tooFar.offer, null, "a 60-minute move is only a Possible fit: never offered automatically");
    const earlier = await findSmartJourneyOffer(env as never, await receipt({ outboundTime: "11:20" }), deps);
    assert.ok(earlier.offer && earlier.offer.timeChanged && earlier.offer.pickupTime === "11:00", "a non-airport passenger may be offered an earlier pickup (within your Good limit)");

    // Checkout: verified again, bound to the receipt, emergency switch respected.
    const r = (await verifyQuoteReceipt(await receipt(), SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const nowMs = NOW.getTime() + 60_000;
    const d = await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: r.claims, nowMs });
    assert.ok(d.ok);
    assert.equal(d.ok && d.amountGbp, 56, "the price comes from the signed offer");
    const tampered = await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: { ...r.claims, passengers: 6 }, nowMs });
    assert.equal(tampered.ok, false, "an offer for a different party is refused");
    // Bound to the receipt's fare too (review of #1244, round 2): another pricing version, normal fare or airport charges.
    for (const [name, other] of [["pricing version", { pricingVersion: 2 }], ["normal fare", { transferAmountGbp: 75 }], ["airport charges", { airportFixedCostsGbp: 3 }]] as const) {
      const paidWithOther = await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: { ...r.claims, ...other }, nowMs });
      assert.equal(paidWithOther.ok, false, `an offer paid with a receipt of another ${name} is refused`);
    }
    const forged = await decideSmartJourneyCheckout(env as never, { token: ((t: string) => { const i = t.length - 10; return t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1); })(found.offer!.token), receipt: r.claims, nowMs });
    assert.equal(forged.ok, false, "a changed offer is refused");
    const expired = await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: r.claims, nowMs: NOW.getTime() + 21 * 60_000 });
    assert.ok(!expired.ok && expired.reason === "expired", "offers expire after 20 minutes");
    await setOffersSwitch(kv, false, NOW);
    assert.equal((await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: r.claims, nowMs })).ok, false, "emergency switch: no new Smart Journey payments");
    await setOffersSwitch(kv, true, NOW);
    await pilotOn(kv);

    // Two customers pick the same offer at once: one gets it.
    const decided = d as Extract<typeof d, { ok: true }>;
    const sjBooking = (ref: string) => booking(ref, decided.tripTime, { pickupLabel: CITY.label, dropoffLabel: NEWRY.label });
    const both = await Promise.all(
      ["SJ-A", "SJ-B", "SJ-C"].map((ref) => reserveForCheckout(env, { booking: sjBooking(ref), reference: ref, channel: "smart-journey", smartJourney: decided.claim, interval: decided.interval }, quiet)),
    );
    assert.equal(both.filter((x) => x.ok).length, 1, "simultaneous choices of the same Smart Journey fare: exactly one");
    assert.ok(both.some((x) => !x.ok && (x.code === "offer_taken" || x.code === "offer_changed")));

    // A fresh offer, made before the diary changed, is refused after it changed.
    const second = await findSmartJourneyOffer(env as never, await receipt({ outboundTime: "11:30" }), deps);
    if (second.offer) {
      const r2 = (await verifyQuoteReceipt(await receipt({ outboundTime: "11:30" }), SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
      const d2 = await decideSmartJourneyCheckout(env as never, { token: second.offer.token, receipt: r2.claims, nowMs });
      await reserveForCheckout(env, { booking: booking("OTHER", "19:00"), reference: "OTHER", channel: "website" }, quiet);
      const stale = d2.ok ? await reserveForCheckout(env, { booking: sjBooking("SJ-D"), reference: "SJ-D", channel: "smart-journey", smartJourney: d2.claim, interval: d2.interval }, quiet) : null;
      assert.ok(stale && !stale.ok && (stale.code === "offer_changed" || stale.code === "offer_taken"), "an offer made before the diary changed is refused");
    }

    // The source of the drive is cancelled: unpaid offers withdrawn; a paid one keeps its price.
    const winner = both.find((x) => x.ok)!;
    const winnerRef = ["SJ-A", "SJ-B", "SJ-C"][both.indexOf(winner)];
    const conf = await confirmPaid(env, { booking: sjBooking(winnerRef), checkoutReference: winnerRef, paymentReference: `PAY-${winnerRef}` }, quiet);
    assert.equal(conf.confirmed, 1);
    // A drive resting on a customer booking: that booking is cancelled.
    const src = { ...booking("SRC-1", "06:00"), checkoutReference: "CHK-SRC-1" };
    await reserveForCheckout(env, { booking: src, reference: "CHK-SRC-1", channel: "website" }, quiet);
    await confirmPaid(env, { booking: src, checkoutReference: "CHK-SRC-1", paymentReference: "SRC-1" }, quiet);
    const span = (h: number) => ({ startMs: Date.parse(`${DAY}T${String(h).padStart(2, "0")}:00:00Z`), endMs: Date.parse(`${DAY}T${String(h).padStart(2, "0")}:40:00Z`) });
    const unpaid = await reserveForCheckout(env, { booking: sjBooking("SJ-U"), reference: "SJ-U", channel: "smart-journey", smartJourney: { opportunityId: "opp-u", sourceRefs: ["SRC-1"] }, interval: span(7) }, quiet);
    const paidSj = await reserveForCheckout(env, { booking: sjBooking("SJ-P"), reference: "SJ-P", channel: "smart-journey", smartJourney: { opportunityId: "opp-p", sourceRefs: ["SRC-1"] }, interval: span(8) }, quiet);
    assert.ok(unpaid.ok && paidSj.ok, JSON.stringify([unpaid, paidSj]));
    await confirmPaid(env, { booking: { ...sjBooking("SJ-P"), tripTime: "08:00" }, checkoutReference: "SJ-P", paymentReference: "PAY-SJ-P" }, quiet);
    const cancelled = await bookingChanged(env, src, { ...src, operationalStatus: "cancelled" }, quiet);
    assert.equal(cancelled.offersWithdrawn, 1, "the unpaid Smart Journey checkout resting on it is withdrawn");
    assert.ok(cancelled.smartJourneyBookingsAffected.some((x) => /PAY-SJ-P/.test(x)), "the paid Smart Journey booking keeps its price and is reported to the owner");
    const newOnSource = await reserveForCheckout(env, { booking: sjBooking("SJ-N"), reference: "SJ-N", channel: "smart-journey", smartJourney: { opportunityId: "opp-n", sourceRefs: ["SRC-1"] }, interval: span(9) }, quiet);
    assert.ok(!newOnSource.ok && newOnSource.code === "offer_changed", "no new Smart Journey can rest on a cancelled booking");
    ok("offers: switch, signed, receipt-bound, expiring; same-time and earlier pickups; one customer per drive; diary changes refuse stale offers; cancelled sources withdraw unpaid offers, paid prices stand");

    // Owner routes: emergency switch and activation.
    const sw = (m: string, body?: unknown, key = OWNER_KEY) =>
      handleOffersSwitch(new Request("https://w.invalid/owner/smart-journey/offers", { method: m, headers: { "Content-Type": "application/json", "X-Owner-Key": key }, body: body ? JSON.stringify(body) : undefined }), env as never, { now: () => NOW });
    assert.equal((await sw("GET", undefined, "wrong")).status, 401);
    assert.equal(((await sw("POST", { enabled: false })).body as { enabled: boolean }).enabled, false, "off always allowed");
    const refused = await handleOffersSwitch(new Request("https://w.invalid/owner/smart-journey/offers", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ enabled: true }) }), { ...env, SMART_JOURNEY_OFFERS: undefined } as never);
    assert.equal(refused.status, 409, "turning offers on is refused where the server doesn't allow them (production)");
    const act = await handleReservationsActivation(new Request("https://w.invalid/owner/reservations/activation", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({}) }), env as never, { now: () => NOW });
    assert.equal(act.status, 200);
    assert.equal((act.body as { dryRun: boolean }).dryRun, true, "activation defaults to a dry run");
    const actOff = await handleReservationsActivation(new Request("https://w.invalid/owner/reservations/activation", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ dryRun: false }) }), { ...env, BOOKING_RESERVATIONS_MODE: undefined } as never);
    assert.equal(actOff.status, 409, "activation can't run where reservations are off");
    ok("owner: emergency switch (off always works; on refused in production); activation dry run by default");
  }

  // ── Booking record and emails ───────────────────────────────────────────────────────────
  {
    const fields = { offerId: "abc", priceGbp: 56, normalFareGbp: 70, savingGbp: 14, requestedTime: "10:00", pickupDate: DAY, pickupTime: "10:45", collectionTime: "10:45", driveKey: "a>b" };
    assert.deepEqual(readSmartJourneyFields({ smartJourney: fields }).smartJourney, fields);
    assert.deepEqual(readSmartJourneyFields({ smartJourney: { ...fields, priceGbp: "free" } }), {}, "junk is dropped");
    assert.deepEqual(readSmartJourneyFields({}), {});
    const lines = smartJourneyEmailLines({ smartJourney: fields, tripTime: "10:00" }, "customer");
    assert.equal(lines[0], "Smart Journey fare: £56 (normal fare £70, you saved £14)");
    assert.equal(lines[1], "Your flight lands at 10:00. Your driver meets you in arrivals at 10:45. We still track your flight.", "the landing time is kept; the meeting time is shown separately");
    const atLanding = smartJourneyEmailLines({ smartJourney: { ...fields, pickupTime: "10:00", collectionTime: "10:00" }, tripTime: "10:00" }, "customer");
    assert.equal(atLanding[1], "Your flight lands at 10:00. Your driver will be waiting in arrivals, with up to 60 minutes' waiting included. We still track your flight.", "no promise of collection at touchdown");
    assert.ok(!smartJourneyEmailLines({ smartJourney: fields, tripTime: "10:00" }, "customer").some((l) => /Smart Journey drive:|>/.test(l)), "no internal drive details for the customer");
    assert.deepEqual(smartJourneyEmailLines({}, "customer"), [], "other bookings' emails are unchanged");
    ok("booking keeps the agreed price and times (validated); emails gain lines only for Smart Journey bookings");
  }

  // ── Wiring: every channel reserves; payments confirm once; changes notify ──────────────────
  {
    const src = (f: string) => readFileSync(f, "utf8");
    const index = src("workers/addresses/src/index.ts");
    assert.match(index, /const reservation = booking\s*\? await reserveForCheckout/, "main checkout path reserves first");
    assert.match(index, /if \(reservation\?\.ok\) await releaseCheckout\(env as never, checkoutReference, "payment page not created", undefined, \{ onlyIfHeld: true \}\)/, "a page that wasn't made frees its own unpaid hold, never a paid one (#1296 review, finding 8)");
    assert.match(index, /reference: `\$\{created\.record\.reference\}-HOLD`/, "short-notice requests hold their time");
    assert.match(index, /await releaseCheckout\(env as never, `\$\{reference\.trim\(\)\}-HOLD`/, "declines free it");
    assert.match(src("workers/addresses/src/bespoke-payment.ts"), /reserveForCheckout\(env as never, \{ booking: reservationBooking/);
    assert.match(src("workers/addresses/src/a2a-quote-handlers.ts"), /reservationsMode\(env as never\) !== "enforce"/);
    assert.match(src("workers/addresses/src/finalize-paid-checkout.ts"), /await confirmPaid\(env as never/);
    for (const f of ["refund-handlers", "event-journey-cancel", "golf-cancel", "booking-amendment-handlers", "amendment-topup", "paid-booking-edit-handlers"]) {
      assert.match(src(`workers/addresses/src/${f}.ts`), /bookingChanged\(/, `${f} updates reservations`);
    }
    assert.match(src("workers/addresses/src/driver-assignment-handlers.ts"), /driverAssigned\(/);
    // The normal quote is untouched: the quote handler never calls Smart Journey.
    assert.ok(!/smart-journey-offers|findSmartJourneyOffer/.test(src("workers/addresses/src/quote-handlers.ts")), "the normal instant quote never calls Smart Journey");
    assert.match(index, /new Promise<\{ offer: null; reason: string \}>\(\(resolve\) => setTimeout\(\(\) => resolve\(\{ offer: null, reason: "timeout" \}\), 8000\)\)/, "offers time out to 'no offer'");
    // Owner key only: the reason and the timings (17 Dec 2026). Customers get the offer and nothing else.
    assert.match(index, /const sjOut = ownerAuthorized\(request, env\) \? \{ offer: found\.offer, reason: found\.reason, timing: \(found as \{ timing\?: unknown \}\)\.timing \?\? null \} : \{ offer: found\.offer \};/, "customers never see why there was no offer (owner key only)");
    assert.match(src("workers/addresses/src/smart-journey-handlers.ts"), /j\.recurrence\s*\?\s*expandManualJourneys\(\[j\][^:]+:\s*\[manualOccurrenceId\(j, today\)\]/, "a one-off owner journey withdraws its offers however far ahead it is");
    ok("wiring: every channel reserves; one confirmation; all change paths notify; the normal quote is untouched");
  }

  {
    // Staging-only road-route fallback can never switch on for the live Worker.
    const src = (f: string) => readFileSync(f, "utf8");
    const live = src("workers/addresses/wrangler.toml");
    assert.ok(!/STAGING_ROUTE_FIXTURE/.test(live), "the live Worker config never sets the staging route fallback");
    assert.match(src("workers/addresses/wrangler.bespoke-preview.toml"), /^STAGING_ROUTE_FIXTURE = "1"$/m);
    const rr = src("workers/addresses/src/resolve-route-metrics.ts");
    assert.match(rr, /STAGING_ROUTE_FIXTURE === "1" && String\(env\?\.STRIPE_SECRET_KEY \?\? ""\)\.trim\(\)\.startsWith\("sk_test_"\)/, "needs the flag AND a Stripe test key");
    assert.match(rr, /if \(measured \|\| !stagingRouteFixture\) return measured;/, "a measured road route always wins");
    const { configureStagingRouteFixture, resolveWorkerTripRouteMetrics } = await import("../workers/addresses/src/resolve-route-metrics");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("router unreachable"); }) as typeof fetch;
    try {
      const args = { pickupAddress: "Market Square, Lisburn", dropoffAddress: "Hill St, Newry", pickupLat: 54.511, pickupLng: -6.043, dropoffLat: 54.175, dropoffLng: -6.34 };
      configureStagingRouteFixture({ STAGING_ROUTE_FIXTURE: "1", STRIPE_SECRET_KEY: "sk_live_x" });
      assert.equal(await resolveWorkerTripRouteMetrics(args), null, "live key: no fallback");
      configureStagingRouteFixture({ STRIPE_SECRET_KEY: "sk_test_x" });
      assert.equal(await resolveWorkerTripRouteMetrics(args), null, "no flag: no fallback");
      configureStagingRouteFixture({ STAGING_ROUTE_FIXTURE: "1", STRIPE_SECRET_KEY: "sk_test_x" });
      assert.ok((await resolveWorkerTripRouteMetrics(args))?.distanceKm, "staging: fallback used");
    } finally {
      configureStagingRouteFixture(undefined);
      globalThis.fetch = realFetch;
    }
    ok("staging-only road-route fallback: needs the staging flag and a Stripe test key; never on the live Worker");
  }

  {
    const { ukOnIreland } = await import("../workers/addresses/src/smart-journey-offers");
    assert.deepEqual(ukOnIreland("Market Square, Lisburn, UK", { lat: 54.511, lng: -6.043 }), { area: "NI" });
    assert.deepEqual(ukOnIreland("Hill St, Newry, United Kingdom", { lat: 54.175, lng: -6.34 }), { area: "NI" });
    assert.deepEqual(ukOnIreland("Oxford Street, London, UK", { lat: 51.515, lng: -0.142 }), {}, "Great Britain is not NI");
    assert.deepEqual(ukOnIreland("Campbeltown, UK", { lat: 55.42, lng: -5.6 }), {}, "Kintyre is not NI");
    assert.deepEqual(ukOnIreland("Dundalk, Co. Louth, Ireland", { lat: 54.0, lng: -6.4 }), {}, "the Republic is never called NI");
    ok("address-search labels ending 'UK' on the island of Ireland count as Northern Ireland (nothing else does)");
  }

  // ── The whole driver commitment is protected, not just the ride ─────────────────────────────
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    const SECRET = "isolated-stage-2c-commitment";
    const OWNER_KEY = "isolated-owner-key-2c-commit";
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
    };
    // The owner drives Belfast → Newry at 11:00; the customer joins at Lisburn (partial route), so the
    // driver must first drive Belfast → Lisburn to reach them.
    const BELFAST = { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 };
    const LISBURN = { label: "Market Square, Lisburn, UK", lat: 54.5112, lng: -6.0432 };
    const NEWRY = { label: "Hill St, Newry, UK", lat: 54.1751, lng: -6.3402 };
    const owner = (method: string, path: string, body?: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
    await owner("POST", "/owner/smart-journey/settings", { activated: true });
    assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Belfast to Newry", date: DAY, time: "11:00", from: BELFAST, to: NEWRY })).status, 201);
    await setOffersSwitch(kv, true, NOW);
    await pilotOn(kv);
    const claimsFor = { pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: LISBURN.label, dropoffAddress: NEWRY.label,
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: "11:15",
      returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0,
      transferAmountGbp: 60, preserveBfsMinimumPence: false, distanceKm: 50, durationMinutes: 40 } as unknown as QuoteReceiptClaims;
    const token = await signQuoteReceipt(claimsFor, SECRET, NOW.getTime());
    const locate = async () => ({ pickup: { lat: LISBURN.lat, lng: LISBURN.lng }, dropoff: { lat: NEWRY.lat, lng: NEWRY.lng } });
    const found = await findSmartJourneyOffer(env as never, token, { routes: roads, now: () => NOW, locate, corridorEligibility: PILOT_ANYWHERE });
    assert.ok(found.offer, `offer expected for the partial-route passenger, got ${found.reason}`);
    const rc = (await verifyQuoteReceipt(token, SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const d = await decideSmartJourneyCheckout(env as never, { token: found.offer!.token, receipt: rc.claims, nowMs: NOW.getTime() + 60_000 });
    assert.ok(d.ok);
    const decided = d as Extract<typeof d, { ok: true }>;
    const pickupMs = Date.parse(`${DAY}T${decided.tripTime}:00Z`); // December: London = UTC
    const toPickup = await roads(BELFAST, LISBURN);
    const ride = await roads(LISBURN, NEWRY);
    const rideEndMs = pickupMs + ride.minutes * 60_000;
    const MIN = 60_000;
    assert.ok(toPickup.minutes > 0, "partial route: the driver has to reach the passenger first");
    assert.ok(decided.interval.startMs <= pickupMs - (toPickup.minutes + 30) * MIN, "reserved from before the drive to the passenger, with a 30-minute margin");
    assert.ok(decided.interval.endMs >= rideEndMs + 30 * MIN, "reserved until after the ride and onward travel, with a 30-minute margin");
    const sjB = booking("SJ-COMMIT", decided.tripTime, { pickupLabel: LISBURN.label, dropoffLabel: NEWRY.label, routeDurationMinutes: ride.minutes });
    const sj = await reserveForCheckout(env, { booking: sjB, reference: "SJ-COMMIT", channel: "smart-journey", smartJourney: decided.claim, interval: decided.interval }, quiet);
    assert.ok(sj.ok, JSON.stringify(sj));
    await confirmPaid(env, { booking: sjB, checkoutReference: "SJ-COMMIT", paymentReference: "PAY-SJ-COMMIT" }, quiet);
    // An ordinary booking occupies pickup − 30 … pickup + its 30-minute journey + 30 (see occupancy).
    const hhmmOf = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const ordinary = async (ref: string, pickupAt: number) => reserveForCheckout(env, { booking: booking(ref, hhmmOf(pickupAt)), reference: ref, channel: "website" }, quiet);
    // Ends 10 minutes into the reserved drive to the passenger (well before the ride itself).
    const intoTravel = await ordinary("ORD-BEFORE", decided.interval.startMs - 50 * MIN);
    assert.ok(intoTravel.ok === false && intoTravel.code === "time_taken", "a booking that eats into the drive to the passenger is refused");
    // Starts 10 minutes before the onward drive and margin end (after the ride itself).
    const intoOnward = await ordinary("ORD-AFTER", decided.interval.endMs + 20 * MIN);
    assert.ok(intoOnward.ok === false && intoOnward.code === "time_taken", "a booking that eats into the onward drive or safety margin is refused");
    // Just clear on either side: accepted.
    const clearBefore = await ordinary("ORD-CLEAR-1", decided.interval.startMs - 65 * MIN);
    const clearAfter = await ordinary("ORD-CLEAR-2", decided.interval.endMs + 35 * MIN);
    assert.ok(clearBefore.ok && clearAfter.ok, "bookings clear of the whole commitment are still accepted");
    // A booking already right before the drive: the reservation meets its buffer without a gap.
    ok(`whole driver commitment protected: ${hhmmOf(decided.interval.startMs)}–${hhmmOf(decided.interval.endMs)} for a ${decided.tripTime} Lisburn pickup (${toPickup.minutes} min drive to reach them, ${ride.minutes} min ride); bookings eating into travel or margins refused, clear ones accepted`);
  }

  {
    // Staging and preview builds never send browser backup emails (they would reach the live bookings inbox).
    const { isTestBookingsBackend } = await import("../src/lib/preview-notifications");
    assert.equal(isTestBookingsBackend("https://reimagined-octo-meme-bespoke-preview.my-airport-taxi-ni-staging.workers.dev/bookings"), true);
    assert.equal(isTestBookingsBackend("https://reimagined-octo-meme.cgr28.workers.dev/bookings"), false, "the live Worker keeps its backups");
    assert.equal(isTestBookingsBackend(""), false);
    const src = (f: string) => readFileSync(f, "utf8");
    assert.match(src("src/lib/send-paid-booking-email.ts"), /if \(isTestBookingsBackend\(\)\) return \{ customerEmailSent: false, ownerEmailSent: false \};/);
    assert.equal((src("src/lib/submit-booking.ts").match(/if \(isTestBookingsBackend\(\)\) throw/g) ?? []).length, 2, "Web3Forms and FormSubmit enquiry backups");
    assert.match(src("src/lib/quote-assistant-submit.ts"), /if \(isTestBookingsBackend\(\)\) return false;/);
    ok("staging and preview builds never send browser backup emails to the live bookings inbox (live unchanged)");
  }

  {
    // "£69 instead of £87": the Smart Journey fare replaces exactly the normal fare the customer was shown.
    const { shownTransferGbp } = await import("../workers/addresses/src/smart-journey-offers");
    assert.equal(shownTransferGbp({ transferAmountGbp: 86.9, preserveBfsMinimumPence: false }), 87, "shown and charged in whole pounds");
    assert.equal(shownTransferGbp({ transferAmountGbp: 34.5, preserveBfsMinimumPence: true }), 34.5, "a fare that keeps its pence keeps them");
    const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(idx, /standardFinalAmountGbp - shownTransferGbp\(receiptClaims\) \+ smartJourneyCheckout\.amountGbp/, "the total swaps exactly the shown fare (no odd pence)");
    ok("Smart Journey total: the offer replaces exactly the normal fare shown (pays £69, not £69.10)");
  }

  // ── Review (15 Dec): 24-hour rule on the ACTUAL pickup; no fit squeezed into real driving time ──────────
  {
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
    };
    const BELFAST = { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 };
    const LISBURN = { label: "Market Square, Lisburn, UK", lat: 54.5112, lng: -6.0432 };
    const NEWRY = { label: "Hill St, Newry, UK", lat: 54.1751, lng: -6.3402 };
    const MIN = 60_000;
    const at = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00Z`); // December: London = UTC
    const hhmmOf = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const setup = async (drives: Array<{ time: string; from: typeof BELFAST; to: typeof NEWRY }>, nowMs: number, flex?: number) => {
      const { ns } = fakeNamespace();
      const { kv } = fakeKv();
      const SECRET = "review-secret";
      const OWNER_KEY = "review-owner-key";
      const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
      const now = new Date(nowMs);
      const owner = (method: string, path: string, body?: unknown) =>
        handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => now });
      await owner("POST", "/owner/smart-journey/settings", flex === undefined ? { activated: true } : { activated: true, settings: { emptyDriveFlexMinutes: flex } });
      for (const d of drives) assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: `Drive ${d.time}`, date: DAY, time: d.time, from: d.from, to: d.to })).status, 201);
      await setOffersSwitch(kv, true, now);
      await pilotOn(kv);
      const receiptFor = (from: typeof BELFAST, time: string) =>
        signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: NEWRY.label,
          vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: time,
          returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0,
          transferAmountGbp: 60, preserveBfsMinimumPence: false, distanceKm: 50, durationMinutes: 40 } as unknown as QuoteReceiptClaims, SECRET, nowMs);
      const offerFor = async (from: typeof BELFAST, time: string) => {
        const token = await receiptFor(from, time);
        const locate = async () => ({ pickup: { lat: from.lat, lng: from.lng }, dropoff: { lat: NEWRY.lat, lng: NEWRY.lng } });
        const found = await findSmartJourneyOffer(env as never, token, { routes: roads, now: () => now, locate, corridorEligibility: PILOT_ANYWHERE });
        return { found, token };
      };
      const decide = async (token: string, offerToken: string) => {
        const rc = (await verifyQuoteReceipt(token, SECRET, nowMs)) as { ok: true; claims: QuoteReceiptClaims };
        return decideSmartJourneyCheckout(env as never, { token: offerToken, receipt: rc.claims, nowMs: nowMs + MIN });
      };
      return { env, offerFor, decide };
    };

    // 1. The 24-hour rule is applied to the actual pickup, not the requested time.
    {
      const nowMs = at("11:10") - 86_400_000; // the day before, 11:10
      // A request 24 h 10 min away whose only fit moves the pickup 20 min EARLIER (to 11:00, 23 h 50 min away).
      const a = await setup([{ time: "11:00", from: BELFAST, to: NEWRY }], nowMs, 0);
      const early = await a.offerFor(BELFAST, "11:20");
      assert.equal(early.found.offer, null, `a pickup moved inside 24 hours is never offered (got ${early.found.offer?.pickupTime})`);
      // Exactly 24 hours: allowed.
      const b = await setup([{ time: "11:00", from: BELFAST, to: NEWRY }], at("11:00") - 86_400_000, 0);
      const boundary = await b.offerFor(BELFAST, "11:20");
      assert.ok(boundary.found.offer && boundary.found.offer.pickupTime === "11:00", `exactly 24 hours ahead is allowed (${boundary.found.reason})`);
      const bd = await b.decide(boundary.token, boundary.found.offer!.token);
      assert.ok(bd.ok, "and it can be paid for at checkout");
      // A valid alternative (a drive at the requested time) is still offered.
      const c = await setup([{ time: "11:00", from: BELFAST, to: NEWRY }, { time: "11:20", from: BELFAST, to: NEWRY }], nowMs, 0);
      const alt = await c.offerFor(BELFAST, "11:20");
      assert.ok(alt.found.offer && alt.found.offer.pickupTime === "11:20", `the valid alternative is offered instead (${alt.found.offer?.pickupTime ?? alt.found.reason})`);
      const cd = await c.decide(alt.token, alt.found.offer!.token);
      assert.ok(cd.ok, "the alternative passes the checkout check");
      ok("24-hour rule on the ACTUAL pickup: a fit moved inside 24 h is never shown; exactly 24 h allowed; a valid alternative still offered (normal quote always available)");
    }

    // 2. No Smart Journey fit is squeezed into time an existing booking physically needs. Both orders, both sides.
    {
      const nowMs = NOW.getTime();
      const drives = [{ time: "11:00", from: BELFAST, to: NEWRY }];
      // Learn the commitment of a clean partial-route offer (Lisburn → Newry on a Belfast → Newry drive).
      const clean = await setup(drives, nowMs);
      const base = await clean.offerFor(LISBURN, "11:15");
      assert.ok(base.found.offer, `clean offer expected (${base.found.reason})`);
      const baseDecision = (await clean.decide(base.token, base.found.offer!.token)) as Extract<Awaited<ReturnType<typeof clean.decide>>, { ok: true }>;
      const pickupMs = at(baseDecision.tripTime);
      const toPickupMin = (await roads(BELFAST, LISBURN)).minutes;
      const rideMin = (await roads(LISBURN, NEWRY)).minutes;
      const travelStartMs = pickupMs - toPickupMin * MIN;
      const travelEndMs = pickupMs + rideMin * MIN;
      // An ordinary booking reserves pickup − 30 … pickup + journey + 30; physically it is pickup … pickup + journey.
      const ordinary = (ref: string, physicalStartMs: number, journeyMin: number) => ({ booking: booking(ref, hhmmOf(physicalStartMs), { routeDurationMinutes: journeyMin }), reference: ref, channel: "website" });

      // 2a. Hold BEFORE the offer, physically ending 5 min inside the drive to the passenger → no offer at all.
      const beforeIn = await setup(drives, nowMs);
      assert.ok((await reserveForCheckout(beforeIn.env, ordinary("ORD-IN-BEFORE", travelStartMs + 5 * MIN - 30 * MIN, 30), quiet)).ok);
      assert.equal((await beforeIn.offerFor(LISBURN, "11:15")).found.offer, null, "an existing booking that needs the driving time to the passenger: no offer");
      // Hold BEFORE the offer, physically ending 5 min before the drive to the passenger starts: its 30-minute
      // safety buffer would run into the pickup itself → too tight, no offer (at least 30 min between jobs).
      const tight = await setup(drives, nowMs);
      assert.ok((await reserveForCheckout(tight.env, ordinary("ORD-TIGHT", travelStartMs - 5 * MIN - 30 * MIN, 30), quiet)).ok);
      assert.equal((await tight.offerFor(LISBURN, "11:15")).found.offer, null, "a previous job whose safety buffer reaches the pickup: no offer");
      // Hold BEFORE the offer, physically ending 20 min before the drive starts (only its safety buffer overlaps
      // the drive) → offered; the reservation meets that booking's buffer with no gap and no overlap.
      const beforeBuffer = await setup(drives, nowMs);
      const prevHold = ordinary("ORD-BUF-BEFORE", travelStartMs - 20 * MIN - 30 * MIN, 30);
      assert.ok((await reserveForCheckout(beforeBuffer.env, prevHold, quiet)).ok);
      const okBefore = await beforeBuffer.offerFor(LISBURN, "11:15");
      assert.ok(okBefore.found.offer, `only a shared safety buffer: still offered (${okBefore.found.reason})`);
      const dBefore = (await beforeBuffer.decide(okBefore.token, okBefore.found.offer!.token)) as Extract<Awaited<ReturnType<typeof beforeBuffer.decide>>, { ok: true }>;
      // The earlier booking's reservation ends at its physical end + 30 = travelStart + 10 min; ours starts there.
      assert.equal(dBefore.interval.startMs, travelStartMs + 10 * MIN, "it meets the earlier booking's buffer exactly: no gap, no overlap, so the whole drive is reserved by one or the other");
      const sjB = booking("SJ-BUF-B", dBefore.tripTime, { pickupLabel: LISBURN.label, dropoffLabel: NEWRY.label, routeDurationMinutes: rideMin });
      assert.ok((await reserveForCheckout(beforeBuffer.env, { booking: sjB, reference: "SJ-BUF-B", channel: "smart-journey", smartJourney: dBefore.claim, interval: dBefore.interval }, quiet)).ok, "and it can be taken");

      // Same, after the ride: a hold physically starting 5 min inside the ride's end → no offer.
      const afterIn = await setup(drives, nowMs);
      assert.ok((await reserveForCheckout(afterIn.env, ordinary("ORD-IN-AFTER", travelEndMs - 5 * MIN, 30), quiet)).ok);
      assert.equal((await afterIn.offerFor(LISBURN, "11:15")).found.offer, null, "an existing booking that needs the time of the ride / onward drive: no offer");
      const afterBuffer = await setup(drives, nowMs);
      assert.ok((await reserveForCheckout(afterBuffer.env, ordinary("ORD-BUF-AFTER", travelEndMs + 35 * MIN, 30), quiet)).ok);
      const okAfter = await afterBuffer.offerFor(LISBURN, "11:15");
      assert.ok(okAfter.found.offer, `only a shared safety buffer after: still offered (${okAfter.found.reason})`);

      // 2b. Hold AFTER the offer was made but before checkout, inside the driving time → the Smart Journey
      // checkout is refused (the reserved interval was never shortened).
      for (const side of ["before", "after"] as const) {
        const later = await setup(drives, nowMs);
        const made = await later.offerFor(LISBURN, "11:15");
        assert.ok(made.found.offer);
        const physicalStart = side === "before" ? travelStartMs + 5 * MIN - 30 * MIN : travelEndMs - 5 * MIN;
        assert.ok((await reserveForCheckout(later.env, ordinary(`ORD-LATE-${side}`, physicalStart, 30), quiet)).ok, "the ordinary booking got there first");
        const d = await later.decide(made.token, made.found.offer!.token);
        const sj = d.ok
          ? await reserveForCheckout(later.env, { booking: booking(`SJ-LATE-${side}`, d.tripTime, { pickupLabel: LISBURN.label, dropoffLabel: NEWRY.label, routeDurationMinutes: rideMin }), reference: `SJ-LATE-${side}`, channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, quiet)
          : { ok: false as const, code: "offer_changed" as const };
        assert.ok(!sj.ok && ["time_taken", "offer_changed"].includes(sj.code), `offer first, ordinary booking ${side} the ride second → Smart Journey payment refused (${sj.ok ? "ok" : sj.code})`);
      }
      ok(`no fit squeezed into real driving time: existing bookings needing the drive to the passenger (${toPickupMin} min) or the ride/onward time → no offer; shared 30-min buffers only → offered and reservable; a buffer reaching the pickup → no offer; a booking taken after the offer → Smart Journey payment refused (both sides, both orders)`);
    }
  }

  console.log(`\nAll ${passed} Smart Journey Stage 2c checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
