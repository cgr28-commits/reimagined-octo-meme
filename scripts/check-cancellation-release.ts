/**
 * Cancellations let go of their time (independent review of every cancellation and refund route, 20 Dec 2026):
 *   A. one journey of a return cancelled on its own releases that journey, and only that one;
 *   B. a release that failed part-way (the booking is cancelled, its time still held) is put right by the hourly repair;
 *   C. a payment confirmed just after its booking was cancelled lets the time go again at once;
 *   and the repair leaves alone a booking that still runs (even refunded), a Booking job with no record, and does
 *   nothing while reservations are off;
 *   P. a Booking job cancelled through the refund flow and then marked paid again (the customer paid after all) keeps its
 *   time through the repair, as does one whose paid time can't be read; one cancelled and not paid again is let go;
 *   S7. one cancelled again after being paid again is let go (counted from the latest cancellation that went through: not
 *   a failed attempt or a part refund); and the repair keeps the time when the cancellation time or the Booking jobs
 *   can't be read, while a job on another reference never holds up another booking's repair;
 *   R1. a cancellation accepted before the job was paid again whose side effects finished afterwards still counts from
 *   when it was accepted (the job keeps its time, and the self-check takes it as paid again); and recovery, given a note
 *   naming a Booking job, lets a cancelled booking's time go when that job was cancelled again, isn't paid, or is on
 *   another reference, and keeps it when the job was paid again.
 * Runs the real ledger class with an in-process Durable Object stand-in. Fictional bookings, no network.
 *
 * Run: npx tsx scripts/check-cancellation-release.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { bookingChanged, confirmPaid, markForReconcile, reserveForCheckout, scheduledReconcile } from "../workers/addresses/src/booking-reservations-wiring";
import { repairCancelledBookingTime } from "../workers/addresses/src/booking-protection-paths";
// The repair lets go through releaseCancelledBookingTime, whose keeping of another Booking job's time under the same
// reference is tested in check-booking-job-ledger; the source check below pins that the repair uses it.
import { readFileSync } from "node:fs";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createBookingJobFromSubmission } from "../workers/addresses/src/booking-job-handlers";
import { saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { bookingJobLedgerBooking, paidBookingJobsForLedger } from "../workers/addresses/src/booking-protection-paths";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { runningJobsFromPaidBooking, occupiedJobsFromPaidBooking } from "../shared/smart-conflict";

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
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 30 * 86_400_000));
const booking = (ref: string, time: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: time,
  pickupLabel: "Lisburn BT28",
  dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
  routeDurationMinutes: 30,
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});
const live = (list: Array<{ stage: string }>) => list.filter((r) => r.stage !== "released" && r.stage !== "invalidated");
const all = async (ledger: ReturnType<typeof reservationLedger>) => (await ledger.list(Date.now() - 86_400_000, Date.now() + 90 * 86_400_000)).reservations as Array<{ stage: string; paymentReference?: string | null; startMs: number; idempotencyKey?: string }>;
const RET = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 37 * 86_400_000));
const set = () => {
  const { ns } = fakeNamespace();
  const { kv } = fakeKv();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
  return { env, kv, ledger: reservationLedger(ns), ns };
};
const paid = async (env: never, kv: KVNamespace, b: Record<string, unknown>) => {
  const ref = String(b.paymentReference);
  const r = await reserveForCheckout(env, { booking: b as never, reference: `CK-${ref}`, channel: "website" }, quiet);
  assert.ok(r.ok, `checkout for ${ref}`);
  await savePaidBookingRecord(kv, b as never);
  await confirmPaid(env, { booking: b as never, checkoutReference: `CK-${ref}`, paymentReference: ref }, quiet);
};
const mine = async (ledger: ReturnType<typeof reservationLedger>, ref: string) => live(await all(ledger)).filter((r) => r.paymentReference === ref);

async function main() {
  // ── A. One journey of a return cancelled on its own ──────────────────────────────────────────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_ret1", "09:00", { returnJourney: true, returnDate: RET, returnTime: "15:00", returnRouteDurationMinutes: 30 });
    await paid(env as never, kv, b);
    assert.equal((await mine(ledger, "pi_test_ret1")).length, 2, "both journeys held once paid");
    const after = { ...b, cancelledLegs: ["outbound"], outboundCancelledAt: new Date().toISOString() };
    await bookingChanged(env as never, b as never, after as never, quiet);
    const left = await mine(ledger, "pi_test_ret1");
    assert.equal(left.length, 1, "the cancelled journey lets go of its time");
    assert.ok(left[0].startMs > Date.now() + 36 * 86_400_000, "the return journey keeps its time");
    // A newcomer can now book the outbound's time.
    const rival = await reserveForCheckout(env as never, { booking: booking("pi_test_rival1", "09:15") as never, reference: "CK-rival1", channel: "website" }, quiet);
    assert.ok(rival.ok, "the freed time can be booked");
    ok("A. one journey of a return cancelled on its own frees that journey's time and keeps the other");
  }

  // ── B. A release that failed part-way: the hourly repair lets it go ──────────────────────────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_stuck1", "10:00");
    await paid(env as never, kv, b);
    // The booking is cancelled, but its release never reached the ledger.
    await savePaidBookingRecord(kv, { ...b, operationalStatus: "cancelled" } as never);
    assert.equal((await mine(ledger, "pi_test_stuck1")).length, 1, "stuck: cancelled but still held");
    // Bookings the repair must leave alone.
    const running = booking("pi_test_running1", "14:00");
    await paid(env as never, kv, running);
    const refunded = booking("pi_test_refunded1", "18:00");
    await paid(env as never, kv, refunded);
    await savePaidBookingRecord(kv, { ...refunded, status: "refunded_active", paymentStatus: "fully_refunded" } as never); // refunded but still running
    const jobConfirm = await ledger.confirm({ idempotencyKey: "paid:BJ-test-1:outbound:1", paymentReference: "BJ-test-1", fallback: { idempotencyKey: "paid:BJ-test-1:outbound:1", kind: "booking", driver: "owner", vehicle: "owner-car", startMs: Date.now() + 20 * 86_400_000, endMs: Date.now() + 20 * 86_400_000 + 3_600_000 } } as never);
    assert.ok((jobConfirm as { ok: boolean }).ok, "a Booking job's time (no paid record)");
    // Off: nothing happens.
    const LATER = Date.now() + 10 * 60_000;
    // Just changed: left for a later pass (a "cancelled" copy may be out of date).
    const early = await repairCancelledBookingTime(env as never, Date.now(), quiet);
    assert.equal(early.released, 0, "a booking changed in the last few minutes is left for a later pass");
    const off = await repairCancelledBookingTime({ ...env, BOOKING_RESERVATIONS_MODE: "off" } as never, LATER, quiet);
    assert.deepEqual(off, { checked: 0, released: 0, found: [] }, "inert while reservations are off");
    assert.equal((await mine(ledger, "pi_test_stuck1")).length, 1);
    // Watch-only and enforced both repair (a cancelled booking needs no time either way).
    const r = await repairCancelledBookingTime({ ...env, BOOKING_RESERVATIONS_MODE: "shadow" } as never, LATER, quiet);
    assert.equal(r.released, 1, "exactly the stuck entry is let go");
    assert.equal((await mine(ledger, "pi_test_stuck1")).length, 0, "the cancelled booking holds nothing now");
    assert.equal((await mine(ledger, "pi_test_running1")).length, 1, "a running booking keeps its time");
    assert.equal((await mine(ledger, "pi_test_refunded1")).length, 1, "a refunded booking that still runs keeps its time");
    assert.equal((await mine(ledger, "BJ-test-1")).length, 1, "a Booking job with no paid record is left to its own path");
    const again = await repairCancelledBookingTime(env as never, LATER, quiet);
    assert.equal(again.released, 0, "a second pass changes nothing");
    ok("B. a cancelled booking still holding time is let go by the hourly repair (once settled); running, refunded-but-running and Booking-job time is kept; nothing while off");
  }

  // ── R. The owner's repair route: owner only, a dry run unless told otherwise ───────────────
  {
    const { env, kv, ledger } = set();
    const { handleRepairCancelled } = await import("../workers/addresses/src/reservations-activation-handlers");
    const b = booking("pi_test_route1", "10:00");
    await paid(env as never, kv, b);
    const keep = booking("pi_test_route2", "14:00");
    await paid(env as never, kv, keep);
    await savePaidBookingRecord(kv, { ...b, operationalStatus: "cancelled" } as never);
    const KEY = "owner-test-key";
    const e = { ...env, OWNER_ACCESS_KEY: KEY } as never;
    const call = (body: unknown, key = KEY, method = "POST") =>
      handleRepairCancelled(new Request("https://w.invalid/owner/reservations/repair-cancelled", { method, headers: { "X-Owner-Key": key, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }), e);
    assert.equal((await call({}, "wrong")).status, 401, "owner only");
    assert.equal((await call({}, KEY, "GET")).status, 405);
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60_000; // settled
    try {
      const dry = await call({});
      assert.equal(dry.status, 200);
      assert.deepEqual([(dry.body as { dryRun: boolean }).dryRun, (dry.body as { cancelledStillHeld: string[] }).cancelledStillHeld, (dry.body as { released: number }).released], [true, ["…route1"], 0], "a dry run lists it and changes nothing");
      assert.equal((await mine(ledger, "pi_test_route1")).length, 1);
      const applied = await call({ dryRun: false });
      assert.equal((applied.body as { released: number }).released, 1, "applied: the stuck entry is let go");
    } finally {
      Date.now = realNow;
    }
    assert.equal((await mine(ledger, "pi_test_route1")).length, 0);
    assert.equal((await mine(ledger, "pi_test_route2")).length, 1, "a running booking keeps its time");
    const off = await handleRepairCancelled(new Request("https://w.invalid/owner/reservations/repair-cancelled", { method: "POST", headers: { "X-Owner-Key": KEY }, body: "{}" }), { ...env, OWNER_ACCESS_KEY: KEY, BOOKING_RESERVATIONS_MODE: "off" } as never);
    assert.equal(off.status, 409, "nothing while reservations are off");
    ok("R. the owner's repair route: owner only, a dry run lists reference tails and changes nothing; applied, only the stuck cancelled booking is let go");
  }

  // ── F2. A same-day return with a quick turnaround doesn't clash with itself ─────────────────────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_quick1", "08:00", { returnJourney: true, returnDate: DAY, returnTime: "08:45", returnRouteDurationMinutes: 30 });
    const r = await reserveForCheckout(env as never, { booking: b as never, reference: "CK-pi_test_quick1", channel: "website" }, quiet);
    assert.ok(r.ok, `enforced: the page opens (${JSON.stringify(r)})`);
    await savePaidBookingRecord(kv, b as never);
    const c = await confirmPaid(env as never, { booking: b as never, checkoutReference: "CK-pi_test_quick1", paymentReference: "pi_test_quick1" }, quiet);
    assert.equal(c.confirmed, 2, "both journeys confirmed");
    assert.deepEqual(c.conflicts, [], "no clash alert for the booking's own two journeys");
    assert.equal((await mine(ledger, "pi_test_quick1")).length, 2);
    const rival = await reserveForCheckout(env as never, { booking: booking("pi_test_rivalq", "08:30") as never, reference: "CK-rivalq", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "someone else is still refused at that time");
    ok("F2. a same-day return with a quick turnaround is held and paid without clashing with itself; another customer is still refused");
  }

  // ── D. A journey another driver accepted keeps that driver when its time moves (review of #1285) ──
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_move1", "10:00");
    await paid(env as never, kv, b);
    const [entry] = (await mine(ledger, "pi_test_move1")) as unknown as Array<{ id: string }>;
    assert.ok((await ledger.reassign({ id: entry.id }, { driver: "sam-test", vehicle: "sam-test-car" }) as { ok: boolean }).ok, "accepted by another driver");
    await bookingChanged(env as never, b as never, { ...b, tripTime: "13:00" } as never, quiet);
    const moved = (await mine(ledger, "pi_test_move1")) as unknown as Array<{ driver: string; vehicle: string; startMs: number }>;
    assert.equal(moved.length, 1, "the old time is let go and the new one held");
    assert.deepEqual([moved[0].driver, moved[0].vehicle], ["sam-test", "sam-test-car"], "the new time stays with the driver who accepted it");
    // The owner is free at the new time (another driver is doing that journey); a booking for him there is accepted.
    const owner = await reserveForCheckout(env as never, { booking: booking("pi_test_ownerfree", "13:00") as never, reference: "CK-ownerfree", channel: "website" }, quiet);
    assert.ok(owner.ok, "the owner's diary is not blocked by another driver's journey");
    // The owner's own journey moved: still his.
    const o = booking("pi_test_move2", "16:00");
    await paid(env as never, kv, o);
    await bookingChanged(env as never, o as never, { ...o, tripTime: "18:00" } as never, quiet);
    const om = (await mine(ledger, "pi_test_move2")) as unknown as Array<{ driver: string }>;
    assert.deepEqual(om.map((x) => x.driver), ["owner"], "the owner's own journey stays his");
    ok("D. a moved journey another driver accepted keeps that driver and car; the owner's diary is free there; the owner's own journey stays his");
  }

  // ── A2. The return cancelled on its own, and a cancellation recorded by its time alone ──────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_ret2", "09:00", { returnJourney: true, returnDate: RET, returnTime: "15:00", returnRouteDurationMinutes: 30 });
    await paid(env as never, kv, b);
    await bookingChanged(env as never, b as never, { ...b, cancelledLegs: ["return"] } as never, quiet);
    let left = await mine(ledger, "pi_test_ret2");
    assert.equal(left.length, 1, "the cancelled return lets go");
    assert.ok(left[0].startMs < Date.now() + 31 * 86_400_000, "the outbound keeps its time");
    const c = booking("pi_test_ret3", "12:00", { returnJourney: true, returnDate: RET, returnTime: "18:00", returnRouteDurationMinutes: 30 });
    await paid(env as never, kv, c);
    await bookingChanged(env as never, c as never, { ...c, returnCancelledAt: new Date().toISOString() } as never, quiet);
    left = await mine(ledger, "pi_test_ret3");
    assert.equal(left.length, 1, "returnCancelledAt alone counts");
    ok("A2. a cancelled return lets go and the outbound keeps its time; the cancellation time alone is enough");
  }

  // ── S1. A one-journey cancel leaves the other journey with the driver who accepted it ───────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_drv1", "08:00", { returnJourney: true, returnDate: RET, returnTime: "16:00", returnRouteDurationMinutes: 30 });
    await paid(env as never, kv, b);
    const ret = (await mine(ledger, "pi_test_drv1")).find((e) => e.startMs > Date.now() + 36 * 86_400_000)!;
    const moved = await ledger.reassign({ id: (ret as unknown as { id: string }).id }, { driver: "sam-test", vehicle: "sam-test-car" });
    assert.ok((moved as { ok: boolean }).ok, "the return is accepted by another driver");
    await bookingChanged(env as never, b as never, { ...b, cancelledLegs: ["outbound"] } as never, quiet);
    const left = (await mine(ledger, "pi_test_drv1")) as unknown as Array<{ id: string; driver: string }>;
    assert.equal(left.length, 1);
    assert.deepEqual([left[0].id, left[0].driver], [(ret as unknown as { id: string }).id, "sam-test"], "the return keeps its entry and its driver");
    ok("S1. cancelling one journey leaves the other journey's entry and its accepted driver exactly as they were");
  }

  // ── M6. The repair keeps the time of another Booking job sharing the cancelled booking's reference ───
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_shared1", "10:00");
    await paid(env as never, kv, b);
    // An older Booking job saved under the same reference (as some were before each booking had its own), at 15:00.
    const job = await createBookingJobFromSubmission(kv, {
      bookingReference: "MATNI-SHARED-1",
      kind: "booking-request",
      booking: { customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456", tripLabel: "Airport transfer", pickupLabel: "Lisburn BT28 1AA", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", tripDate: DAY, tripTime: "15:00", passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
    } as never);
    assert.ok(job);
    const paidJob = { ...job!, status: "paid", paymentReference: "pi_test_shared1", paidAt: new Date().toISOString() };
    await saveBookingJob(kv, paidJob as never);
    for (const c of occupancyClaimsForBooking(bookingJobLedgerBooking(paidJob as never) as never, { reference: "pi_test_shared1" })) {
      const key = `paid:pi_test_shared1:${c.leg}:${c.startMs}`;
      await ledger.confirm({ idempotencyKey: key, paymentReference: "pi_test_shared1", fallback: { idempotencyKey: key, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs } } as never);
    }
    assert.equal((await mine(ledger, "pi_test_shared1")).length, 2, "the booking and the job both hold time under the one reference");
    // The online booking is cancelled, but its release never reached the ledger.
    await savePaidBookingRecord(kv, { ...b, operationalStatus: "cancelled" } as never);
    const r = await repairCancelledBookingTime(env as never, Date.now() + 10 * 60_000, quiet);
    const left = await mine(ledger, "pi_test_shared1");
    assert.equal(r.released, 1, "only the cancelled booking's own entry is let go");
    assert.equal(left.length, 1);
    assert.ok(new Date(left[0].startMs + 30 * 60_000).toISOString().length > 0);
    const rival = await reserveForCheckout(env as never, { booking: booking("pi_test_rival15", "15:00") as never, reference: "CK-rival15", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "the Booking job's 15:00 stays held: a rival is refused");
    const free = await reserveForCheckout(env as never, { booking: booking("pi_test_rival10", "10:00") as never, reference: "CK-rival10", channel: "website" }, quiet);
    assert.ok(free.ok, "the cancelled booking's 10:00 is free again");
    ok("M6. the repair keeps another Booking job's time under the same reference; only the cancelled booking's own time is let go");
  }

  // ── S2. The Smart Journey diary and the quote-time availability check skip a journey cancelled on its own ──
  {
    const b = booking("pi_test_diary1", "09:00", { returnJourney: true, returnDate: RET, returnTime: "15:00" });
    assert.equal(occupiedJobsFromPaidBooking(b as never).length, 2, "as booked: both journeys");
    assert.deepEqual(runningJobsFromPaidBooking({ ...b, cancelledLegs: ["outbound"] } as never).map((j) => j.leg), ["return"], "outbound cancelled: only the return runs");
    assert.deepEqual(runningJobsFromPaidBooking({ ...b, returnCancelledAt: new Date().toISOString() } as never).map((j) => j.leg), ["outbound"], "return cancelled by its time alone");
    const ops = readFileSync(new URL("../workers/addresses/src/smart-ops-handlers.ts", import.meta.url), "utf8");
    const diary = readFileSync(new URL("../workers/addresses/src/smart-journey-handlers.ts", import.meta.url), "utf8");
    assert.match(ops, /const jobs = runningJobsFromPaidBooking\(booking\);\s*occupied\.push/, "quote-time availability uses only running journeys");
    assert.match(ops, /return runningJobsFromPaidBooking\(booking\)\.map/, "Smart Journey sources use only running journeys");
    assert.match(diary, /for \(const job of runningJobsFromPaidBooking\(b\)\)/, "the Smart Journey diary uses only running journeys");
    const { paidBookingToParent } = await import("../workers/addresses/src/smart-ops-handlers");
    assert.ok(paidBookingToParent(b as never), "a booking's outward journey can carry a Smart Return");
    assert.equal(paidBookingToParent({ ...b, cancelledLegs: ["outbound"] } as never), null, "not once that journey is cancelled on its own");
    ok("S2. the Smart Journey diary, its sources, Smart Return and the quote-time availability check skip a journey cancelled on its own");
  }

  // ── C. A payment confirmed just after its booking was cancelled ──────────────────────────────
  {
    const { env, kv, ledger } = set();
    const b = booking("pi_test_late1", "11:00");
    const r = await reserveForCheckout(env as never, { booking: b as never, reference: "CK-pi_test_late1", channel: "website" }, quiet);
    assert.ok(r.ok);
    // Saved as paid, then cancelled by the owner before the ledger was told of the payment.
    await savePaidBookingRecord(kv, { ...b, operationalStatus: "cancelled" } as never);
    const c = await confirmPaid(env as never, { booking: b as never, checkoutReference: "CK-pi_test_late1", paymentReference: "pi_test_late1" }, quiet);
    assert.equal(c.cancelledMeanwhile, true, "the confirmation sees the cancellation");
    assert.equal((await mine(ledger, "pi_test_late1")).length, 0, "and lets the time go again");
    // An ordinary payment is untouched by the extra read.
    const d = booking("pi_test_normal1", "16:00");
    await paid(env as never, kv, d);
    assert.equal((await mine(ledger, "pi_test_normal1")).length, 1, "an ordinary paid booking keeps its time");
    ok("C. a payment confirmed just after its booking was cancelled lets the time go at once; an ordinary payment keeps it");
  }

  // ── P. A Booking job cancelled and then marked paid again keeps its time through the repair ─────────────────
  {
    const { env, kv, ledger } = set();
    const HOUR = 3_600_000;
    const at = (ms: number) => new Date(ms).toISOString();
    // The refund flow leaves a cancelled paid record under a Booking job's reference and the job itself "paid"; the
    // owner may then mark the job paid again (here: an hour after the cancellation), holding its time again.
    const job = async (ref: string, time: string, paidAt: string | undefined) => {
      const made = await createBookingJobFromSubmission(kv, {
        bookingReference: ref,
        kind: "booking-request",
        booking: { customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456", tripLabel: "Airport transfer", pickupLabel: "Lisburn BT28 1AA", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", tripDate: DAY, tripTime: time, passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
      } as never);
      assert.ok(made);
      const paidJob = { ...made!, status: "paid", paymentReference: made!.id, ...(paidAt ? { paidAt } : { paidAt: undefined }) };
      await saveBookingJob(kv, paidJob as never);
      for (const c of occupancyClaimsForBooking(bookingJobLedgerBooking(paidJob as never) as never, { reference: made!.id })) {
        const key = `paid:${made!.id}:${c.leg}:${c.startMs}`;
        await ledger.confirm({ idempotencyKey: key, paymentReference: made!.id, fallback: { idempotencyKey: key, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs } } as never);
      }
      const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking(paidJob as never) as Record<string, unknown>;
      void _id;
      await savePaidBookingRecord(kv, { ...trip, status: "cancelled", operationalStatus: "cancelled", cancelledAt: at(Date.now() - 2 * HOUR) } as never);
      return made!.id;
    };
    const repaid = await job("MATNI-REPAID-P1", "13:00", at(Date.now() - HOUR)); // marked paid again after the cancellation
    const stuck = await job("MATNI-STUCK-P2", "17:00", at(Date.now() - 3 * HOUR)); // cancelled after it was paid; release failed
    const unknown = await job("MATNI-NOPAID-P3", "20:00", undefined); // no paid time to tell by
    const r = await repairCancelledBookingTime(env as never, Date.now() + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, repaid)).length, 1, "the job marked paid again keeps its time");
    const rival = await reserveForCheckout(env as never, { booking: booking("pi_test_rivalP", "13:00") as never, reference: "CK-rivalP", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "a rival is refused at the job's time");
    assert.equal((await mine(ledger, stuck)).length, 0, "a job cancelled and not paid again is let go");
    assert.equal((await mine(ledger, unknown)).length, 1, "a job whose paid time can't be read is left held");
    assert.equal(r.released, 1, "only the cancelled job's entry is let go");
    assert.deepEqual(r.found, [`…${stuck.slice(-6)}`], "only the cancelled job is listed as still holding time");
    ok("P. a Booking job cancelled and then marked paid again keeps its time through the repair (a rival is refused); one cancelled and not paid again is let go; one whose paid time can't be read is left held");
  }

  // ── S7. Cancelled, paid again, cancelled again: the repair counts from the latest cancellation that went through ────
  {
    const { env, kv, ledger } = set();
    const HOUR = 3_600_000;
    const T = Date.now();
    const at = (ms: number) => new Date(ms).toISOString();
    const step = (when: number, extra: Record<string, unknown>) => ({ id: `rf-${when}-${Math.random().toString(36).slice(2, 7)}`, requestedAt: at(when), processorAcceptedAt: at(when), completedAt: at(when), ...extra });
    const cancelStep = (when: number, success = true) => step(when, { cancelBooking: true, success, fullOrPartial: "none", refundAmount: 0 });
    // A Booking job paid 4 hours ago and cancelled 3 hours ago through the refund flow; paid again 2 hours ago.
    const job = async (ref: string, time: string, record: Record<string, unknown>, paidAt: string | undefined = at(T - 2 * HOUR)) => {
      const made = await createBookingJobFromSubmission(kv, {
        bookingReference: ref,
        kind: "booking-request",
        booking: { customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456", tripLabel: "Airport transfer", pickupLabel: "Lisburn BT28 1AA", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", tripDate: DAY, tripTime: time, passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
      } as never);
      assert.ok(made);
      const paidJob = { ...made!, status: "paid", paymentReference: made!.id, paidAt };
      await saveBookingJob(kv, paidJob as never);
      for (const c of occupancyClaimsForBooking(bookingJobLedgerBooking(paidJob as never) as never, { reference: made!.id })) {
        const key = `paid:${made!.id}:${c.leg}:${c.startMs}`;
        await ledger.confirm({ idempotencyKey: key, paymentReference: made!.id, fallback: { idempotencyKey: key, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs } } as never);
      }
      const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking(paidJob as never) as Record<string, unknown>;
      void _id;
      await savePaidBookingRecord(kv, { ...trip, status: "cancelled", operationalStatus: "cancelled", ...record } as never);
      return made!.id;
    };
    const first = { cancelledAt: at(T - 3 * HOUR) };
    // Cancelled again an hour ago (the record keeps the first cancelledAt): needs no time now.
    const again = await job("MATNI-AGAIN-S7", "09:00", { ...first, refundHistory: [cancelStep(T - 3 * HOUR), cancelStep(T - HOUR)] });
    // A second cancellation attempt that failed: still paid again.
    const failed = await job("MATNI-FAILED-S7", "12:00", { ...first, refundHistory: [cancelStep(T - 3 * HOUR), cancelStep(T - HOUR, false)] });
    // A part refund after being paid again (it keeps running): still paid again.
    const part = await job("MATNI-PART-S7", "15:00", { ...first, refundHistory: [cancelStep(T - 3 * HOUR), step(T - HOUR, { cancelBooking: false, success: true, fullOrPartial: "partial", refundAmount: 5 })] });
    // Cancelled with no cancellation time on record: it can't be told whether the job was paid since.
    const untimed = await job("MATNI-UNTIMED-S7", "18:00", {});
    const r = await repairCancelledBookingTime(env as never, T + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, again)).length, 0, "cancelled again after being paid again: let go");
    assert.equal((await mine(ledger, failed)).length, 1, "a failed second attempt doesn't count: the time is kept");
    assert.equal((await mine(ledger, part)).length, 1, "a part refund doesn't count: the time is kept");
    assert.equal((await mine(ledger, untimed)).length, 1, "no cancellation time: the time is kept");
    assert.equal(r.released, 1);
    assert.deepEqual(r.found, [`…${again.slice(-6)}`], "only the job cancelled again is listed");

    // A Booking job for the same trip under its OWN reference doesn't hold up another booking's repair.
    const b = booking("pi_test_otherref1", "21:00");
    await paid(env as never, kv, b);
    await savePaidBookingRecord(kv, { ...b, operationalStatus: "cancelled", cancelledAt: at(T - 3 * HOUR) } as never);
    const other = await createBookingJobFromSubmission(kv, {
      bookingReference: "MATNI-OTHERREF-S7",
      kind: "booking-request",
      booking: { customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456", tripLabel: "Airport transfer", pickupLabel: "Lisburn BT28", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", tripDate: DAY, tripTime: "21:00", passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
    } as never);
    await saveBookingJob(kv, { ...other!, status: "paid", paymentReference: other!.id, paidAt: at(T - HOUR) } as never);
    const r2 = await repairCancelledBookingTime(env as never, T + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, "pi_test_otherref1")).length, 0, "the cancelled booking is let go: a job under another reference doesn't count");
    assert.equal(r2.released, 1);

    // The Booking jobs can't be read: the time is kept (and the self-check keeps reporting it).
    const c = booking("pi_test_unreadable1", "23:00");
    await paid(env as never, kv, c);
    await savePaidBookingRecord(kv, { ...c, operationalStatus: "cancelled", cancelledAt: at(T - 3 * HOUR) } as never);
    const unreadable = {
      ...kv,
      get: kv.get.bind(kv),
      put: kv.put.bind(kv),
      delete: kv.delete.bind(kv),
      list: async (o?: { prefix?: string }) => {
        if (o?.prefix?.startsWith("booking-job")) throw new Error("KV list failed (simulated)");
        return kv.list(o as never);
      },
    } as unknown as KVNamespace;
    const r3 = await repairCancelledBookingTime({ ...env, TRACKING_STORE: unreadable } as never, T + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, "pi_test_unreadable1")).length, 1, "the Booking jobs can't be read: the time is kept");
    assert.equal(r3.released, 0);
    ok("S7. cancelled again after being paid again is let go (the latest cancellation that went through counts; not a failed attempt or a part refund); the time is kept when the cancellation time or the Booking jobs can't be read; a job under another reference never holds up another booking's repair");
  }

  // ── R1. When a cancellation counts, and recovery given a note naming a Booking job ────────────────────────────
  {
    const { env, kv, ledger } = set();
    const HOUR = 3_600_000;
    const T = Date.now();
    const at = (ms: number) => new Date(ms).toISOString();
    const cancelStep = (accepted: number, completed = accepted) => ({ id: `rf-${accepted}-${Math.random().toString(36).slice(2, 7)}`, cancelBooking: true, success: true, fullOrPartial: "none", refundAmount: 0, requestedAt: at(accepted), processorAcceptedAt: at(accepted), completedAt: at(completed) });
    /** A paid Booking job holding its time, and a cancelled paid record under its reference (as the refund flow leaves). */
    const job = async (ref: string, time: string, opts: { paidAt: string; record: Record<string, unknown>; status?: string; reference?: string }) => {
      const made = await createBookingJobFromSubmission(kv, {
        bookingReference: ref,
        kind: "booking-request",
        booking: { customerName: "Alex Example", customerEmail: "phone.customer@example.invalid", mobileNumber: "07700900456", tripLabel: "Airport transfer", pickupLabel: "Lisburn BT28 1AA", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", tripDate: DAY, tripTime: time, passengers: 2, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)" },
      } as never);
      assert.ok(made);
      const held = { ...made!, status: "paid", paymentReference: made!.id, paidAt: opts.paidAt };
      for (const c of occupancyClaimsForBooking(bookingJobLedgerBooking(held as never) as never, { reference: made!.id })) {
        const key = `paid:${made!.id}:${c.leg}:${c.startMs}`;
        await ledger.confirm({ idempotencyKey: key, paymentReference: made!.id, fallback: { idempotencyKey: key, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs } } as never);
      }
      await saveBookingJob(kv, { ...held, status: opts.status ?? "paid", paymentReference: opts.reference ?? made!.id } as never);
      const { bookingJobId: _id, ...trip } = bookingJobLedgerBooking(held as never) as Record<string, unknown>;
      void _id;
      await savePaidBookingRecord(kv, { ...trip, status: "cancelled", operationalStatus: "cancelled", ...opts.record } as never);
      return made!.id;
    };
    // Cancelled 3 hours ago (accepted then), its emails and calendar steps finished an hour ago; paid again 2 hours ago.
    const late = await job("MATNI-LATE-R1", "09:00", { paidAt: at(T - 2 * HOUR), record: { cancelledAt: at(T - 3 * HOUR), refundHistory: [cancelStep(T - 3 * HOUR, T - HOUR)] } });
    const r = await repairCancelledBookingTime(env as never, T + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, late)).length, 1, "accepted before the job was paid again: the repair keeps the time");
    assert.equal(r.released, 0);
    const paidAgain = new Set<string>();
    const listed = await paidBookingJobsForLedger(kv, { fromYmd: DAY, toYmd: DAY }, { paidAgain });
    assert.ok(listed.some((b) => b.bookingJobId === late), "the backfill and self-check still take the job as live");
    assert.ok(paidAgain.has(late), "and as paid again, so the self-check leaves the old cancelled record out");

    // Recovery given a note naming the job.
    const again = await job("MATNI-AGAIN-R1", "12:00", { paidAt: at(T - 2 * HOUR), record: { cancelledAt: at(T - 3 * HOUR), refundHistory: [cancelStep(T - 3 * HOUR), cancelStep(T - HOUR)] } });
    const unpaid = await job("MATNI-UNPAID-R1", "15:00", { paidAt: at(T - 2 * HOUR), status: "awaiting_payment", record: { cancelledAt: at(T - 3 * HOUR) } });
    const elsewhere = await job("MATNI-ELSEWHERE-R1", "18:00", { paidAt: at(T - 2 * HOUR), reference: "RCPT-ELSEWHERE-R1", record: { cancelledAt: at(T - 3 * HOUR) } });
    for (const ref of [late, again, unpaid, elsewhere]) assert.equal(await markForReconcile(env as never, ref, { bookingJobId: ref }), true);
    await scheduledReconcile(env as never, T + 10 * 60_000, quiet);
    assert.equal((await mine(ledger, late)).length, 1, "recovery: the job paid again keeps its time");
    assert.equal((await mine(ledger, again)).length, 0, "recovery: the job cancelled again lets its time go");
    assert.equal((await mine(ledger, unpaid)).length, 0, "recovery: a named job that isn't paid doesn't keep the cancelled booking's time");
    assert.equal((await mine(ledger, elsewhere)).length, 0, "recovery: a named job on another reference doesn't keep this one's time");
    ok("R1. a cancellation counts from when it was accepted, not when its side effects finished (a job paid again in between keeps its time and is taken as paid again); recovery lets a cancelled booking's time go when the named job was cancelled again, isn't paid, or is on another reference, and keeps it when the job was paid again");
  }

  {
    const src = readFileSync(new URL("../workers/addresses/src/booking-protection-paths.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("export async function repairCancelledBookingTime"), src.indexOf("export async function bookingJobForRecovery"));
    assert.match(body, /releaseCancelledBookingTime\(env, record/, "the repair releases through the shared-reference-safe path");
    assert.doesNotMatch(body, /releaseEntriesOfPayment\(/, "never all entries of the payment directly");
    ok("M6. the repair lets go only through the release that keeps another Booking job's time under the same reference");
  }

  console.log(`\nAll ${passed} cancellation-release checks passed. Fictional bookings; no network.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
