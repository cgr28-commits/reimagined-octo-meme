/**
 * Enforcement faults found in the 17 Dec 2026 staging rehearsal (owner approval 17 Dec 00:47):
 *   1. a customer changing their own time is not refused by their own earlier unpaid page;
 *   2. a customer amendment never creates a double booking: the new time is checked and held BEFORE saving;
 *   3. a job taken back from another driver always returns to the owner on the ledger (clash flagged);
 *   4. a booking moved while the ledger was down is reconciled by the protection pass;
 *   5. the older availability check ignores jobs another driver has accepted.
 * Runs the real ledger class with an in-process Durable Object stand-in. Fictional bookings, no network.
 *
 * Run: npx tsx scripts/check-enforcement-fixes.ts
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
  markForReconcile,
  reconcilePending,
  releaseAbandonedAmendment,
  releaseCheckout,
  reserveAmendment,
  reserveForCheckout,
  AMENDMENT_TAKEN_MESSAGE,
  AMENDMENT_UNAVAILABLE_MESSAGE,
  RESERVATION_TAKEN_MESSAGE,
} from "../workers/addresses/src/booking-reservations-wiring";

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
const enforced = () => {
  const { ns } = fakeNamespace();
  return { env: { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" }, ledger: reservationLedger(ns) };
};
const all = async (ledger: ReturnType<typeof reservationLedger>) => (await ledger.list(Date.now(), Date.now() + 90 * 86_400_000)).reservations;
/** Pays a booking at checkout: hold, then confirm. */
const paid = async (env: never, ref: string, time: string, extra: Record<string, unknown> = {}) => {
  const b = booking(ref, time, extra);
  const r = await reserveForCheckout(env, { booking: b as never, reference: `CK-${ref}`, channel: "website" }, quiet);
  assert.ok(r.ok, `checkout for ${ref} at ${time}`);
  await confirmPaid(env, { booking: b as never, checkoutReference: `CK-${ref}`, paymentReference: ref }, quiet);
  return b;
};

async function main() {
  // ── 1. A customer changing their own time ─────────────────────────────────────────────────────
  {
    const { env, ledger } = enforced();
    const first = await reserveForCheckout(env as never, { booking: booking("NEW", "10:00") as never, reference: "CK-1", channel: "website" }, quiet);
    assert.ok(first.ok);
    await attachCheckout(env as never, first, "cs_test_1", Date.now() + 30 * 60_000, quiet);
    // Without the replacement list (as before the fix): refused by their own page.
    const before = await reserveForCheckout(env as never, { booking: booking("NEW", "10:30") as never, reference: "CK-2", channel: "website" }, quiet);
    assert.equal(before.ok, false);
    // With it (worked out on the server from the same customer's earlier page): allowed. The earlier page KEEPS
    // its protection until the new page exists and the earlier one is closed (17 Dec review).
    const again = await reserveForCheckout(env as never, { booking: booking("NEW", "10:30") as never, reference: "CK-3", channel: "website", replacesReferences: ["CK-1"] }, quiet);
    assert.ok(again.ok, "the same customer changing their time is not refused by their own earlier page");
    let entries = await all(ledger);
    assert.deepEqual(entries.filter((r) => r.idempotencyKey === "chk:CK-1:outbound").map((r) => r.stage), ["held"], "the earlier page is still protected");
    assert.equal(live(entries).length, 2);
    // The new page exists and the earlier one was closed: only then is the earlier hold let go (if unpaid).
    await releaseCheckout(env as never, "CK-1", "replaced", quiet, { onlyIfHeld: true });
    entries = await all(ledger);
    assert.deepEqual(entries.filter((r) => r.idempotencyKey === "chk:CK-1:outbound").map((r) => r.stage), ["released"]);
    assert.equal(live(entries).length, 1);
    // Another customer is still refused by the new page.
    const other = await reserveForCheckout(env as never, { booking: booking("OTHER", "10:30") as never, reference: "CK-4", channel: "website", replacesReferences: ["CK-1"] }, quiet);
    assert.equal(other.ok, false);
    if (!other.ok) assert.equal(other.message, RESERVATION_TAKEN_MESSAGE);
    // A PAID booking can never be set aside by naming its checkout.
    const { env: e2 } = enforced();
    await paid(e2 as never, "PAID", "10:00");
    const steal = await reserveForCheckout(e2 as never, { booking: booking("THIEF", "10:00") as never, reference: "CK-T", channel: "website", replacesReferences: ["CK-PAID"] }, quiet);
    assert.equal(steal.ok, false, "a confirmed booking is never replaced");
    ok("1. a customer changing their own time is not refused by their own unpaid page; others are still refused; a paid booking can never be replaced");

    // Injected failure: the replacement hold is made, then the payment page cannot be created.
    const { env: f, ledger: fl } = enforced();
    const p1 = await reserveForCheckout(f as never, { booking: booking("F", "10:00") as never, reference: "F-1", channel: "website" }, quiet);
    await attachCheckout(f as never, p1, "cs_test_f1", Date.now() + 30 * 60_000, quiet);
    const p2 = await reserveForCheckout(f as never, { booking: booking("F", "10:30") as never, reference: "F-2", channel: "website", replacesReferences: ["F-1"] }, quiet);
    assert.ok(p2.ok);
    await releaseCheckout(f as never, "F-2", "payment page not created", quiet); // what /payments does on a Stripe failure
    let fe = await all(fl);
    assert.deepEqual(fe.filter((r) => r.idempotencyKey === "chk:F-1:outbound").map((r) => r.stage), ["held"], "the still-payable earlier page keeps its protection");
    const intruder = await reserveForCheckout(f as never, { booking: booking("INTRUDER", "10:00") as never, reference: "X-1", channel: "website" }, quiet);
    assert.equal(intruder.ok, false, "another customer is still refused by the earlier page");
    // Race: the customer pays the EARLIER page while the replacement is being made.
    const p3 = await reserveForCheckout(f as never, { booking: booking("F", "10:30") as never, reference: "F-3", channel: "website", replacesReferences: ["F-1"] }, quiet);
    assert.ok(p3.ok);
    await confirmPaid(f as never, { booking: booking("F", "10:00") as never, checkoutReference: "F-1", paymentReference: "F-PAID" }, quiet);
    await releaseCheckout(f as never, "F-1", "replaced", quiet, { onlyIfHeld: true });
    fe = await all(fl);
    assert.deepEqual(fe.filter((r) => r.idempotencyKey === "chk:F-1:outbound").map((r) => r.stage), ["confirmed"], "a page paid in the race keeps its time");
    // The replacement page, if also paid, is flagged as a clash for the owner (never silently a second booking).
    const dbl = await confirmPaid(f as never, { booking: booking("F", "10:30") as never, checkoutReference: "F-3", paymentReference: "F-PAID-2" }, quiet);
    assert.equal(dbl.conflicts.length, 1, "if the replacement page is ALSO paid, the owner is alerted (never a silent second booking)");
    fe = await all(fl);
    assert.ok(fe.find((r) => r.idempotencyKey === "chk:F-3:outbound")?.conflict, "the clash is flagged on the second payment");
    ok("1b. injected Stripe failure after the replacement hold: the earlier payable page stays protected; a page paid in a race keeps its time, and a second payment is flagged");
  }

  // ── 2. Customer amendments ───────────────────────────────────────────────────────────────────
  {
    const { env, ledger } = enforced();
    const a = await paid(env as never, "AM-A", "10:00");
    await paid(env as never, "AM-B", "16:00");
    // Into a taken time: refused before anything is saved; the original time stays reserved.
    const intoTaken = await reserveAmendment(env as never, a as never, { ...a, tripTime: "16:00" } as never, {}, quiet);
    assert.equal(intoTaken.ok, false);
    if (!intoTaken.ok) assert.equal(intoTaken.message, AMENDMENT_TAKEN_MESSAGE);
    let entries = live(await all(ledger));
    assert.equal(entries.filter((r) => r.paymentReference === "AM-A").length, 1, "the original 10:00 is still protected");
    assert.equal(entries.length, 2, "no leftover hold");
    // To a free time: held first, then the save (bookingChanged) releases 10:00 and adopts the hold.
    const toFree = await reserveAmendment(env as never, a as never, { ...a, tripTime: "13:00" } as never, {}, quiet);
    assert.ok(toFree.ok && toFree.keys.length === 1);
    entries = live(await all(ledger));
    assert.equal(entries.length, 3, "between the check and the save, both the old and the new time are protected");
    await bookingChanged(env as never, a as never, { ...a, tripTime: "13:00" } as never, quiet);
    entries = live(await all(ledger));
    const mine = entries.filter((r) => r.paymentReference === "AM-A");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].stage, "confirmed");
    assert.equal(mine[0].conflict, null, "the adopted hold is not a clash");
    assert.equal(entries.length, 2, "exactly the two bookings remain");
    // A small move overlapping its own time is not refused by itself.
    const a2 = { ...a, tripTime: "13:00" };
    const nudge = await reserveAmendment(env as never, a2 as never, { ...a2, tripTime: "13:30" } as never, {}, quiet);
    assert.ok(nudge.ok, "moving 30 minutes within its own time is allowed");
    ok("2a. amendment into a taken time is refused with nothing changed; to a free time the new time is held first, then adopted on save; a small move is not refused by its own time");

    // Simultaneous amendments: two bookings asking for the same free slot at the same moment.
    const { env: e3, ledger: l3 } = enforced();
    const x = await paid(e3 as never, "SIM-X", "08:00");
    const y = await paid(e3 as never, "SIM-Y", "18:00");
    const [rx, ry] = await Promise.all([
      reserveAmendment(e3 as never, x as never, { ...x, tripTime: "13:00" } as never, {}, quiet),
      reserveAmendment(e3 as never, y as never, { ...y, tripTime: "13:00" } as never, {}, quiet),
    ]);
    assert.equal([rx, ry].filter((r) => r.ok).length, 1, "exactly one of two simultaneous amendments gets the slot");
    assert.equal(live(await all(l3)).length, 3);
    ok("2b. simultaneous amendments into the same free slot: exactly one succeeds");

    // Watch-only: never refuses (a clash is only logged), as today.
    const { ns: nsS } = fakeNamespace();
    const envS = { BOOKING_RESERVATIONS: nsS, BOOKING_RESERVATIONS_MODE: "shadow" };
    const s1 = await paid(envS as never, "SH-1", "10:00");
    await paid(envS as never, "SH-2", "16:00");
    const sh = await reserveAmendment(envS as never, s1 as never, { ...s1, tripTime: "16:00" } as never, {}, quiet);
    assert.ok(sh.ok, "watch-only never refuses an amendment");
    // Ledger unreachable while enforced: refused, nothing changed.
    const broken = { BOOKING_RESERVATIONS: { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("down"); } }) }, BOOKING_RESERVATIONS_MODE: "enforce" };
    const down = await reserveAmendment(broken as never, s1 as never, { ...s1, tripTime: "12:00" } as never, {}, quiet);
    assert.equal(down.ok, false);
    if (!down.ok) assert.equal(down.message, AMENDMENT_UNAVAILABLE_MESSAGE);
    // Abandoned top-up: its 24-hour hold is let go at once.
    const { env: e4, ledger: l4 } = enforced();
    const t = await paid(e4 as never, "TOP-1", "09:00");
    const held = await reserveAmendment(e4 as never, t as never, { ...t, tripTime: "15:00" } as never, { holdMinutes: 24 * 60 }, quiet);
    assert.ok(held.ok);
    assert.equal(await releaseAbandonedAmendment(e4 as never, t as never, { ...t, tripTime: "15:00" } as never), 1);
    assert.equal(live(await all(l4)).length, 1, "only the original booking remains");
    ok("2c. watch-only never refuses; ledger down while enforced refuses the change with nothing changed; an abandoned top-up change releases its held time");
  }

  // ── 3. Taking a job back from another driver ─────────────────────────────────────────────────
  {
    const { env, ledger } = enforced();
    const g = await paid(env as never, "TB-G", "10:00");
    await driverAssigned(env as never, g as never, "outbound", "Wotest", quiet);
    let e = live(await all(ledger)).find((r) => r.paymentReference === "TB-G")!;
    assert.equal(e.driver, "wotest");
    // The owner's time is now free: an owner-decision request takes it (as on staging).
    const req = await reserveForCheckout(env as never, { booking: booking("REQ", "10:00") as never, reference: "REQ-HOLD", channel: "short-notice-request", stage: "requested", holdMinutes: 600 }, quiet);
    assert.ok(req.ok);
    const back = await jobReturnedToOwner(env as never, g as never, "outbound", quiet);
    e = live(await all(ledger)).find((r) => r.paymentReference === "TB-G")!;
    assert.equal(e.driver, "owner", "the job is the owner's again on the ledger, even with something else at that time");
    assert.ok(e.conflict && e.conflict.withIds.length === 1, "the clash is flagged on the entry");
    assert.equal(back.moved, 1);
    assert.equal(back.clashes.length, 1, "the owner is alerted");
    // With nothing else at that time: moved back, no clash.
    const { env: e2, ledger: l2 } = enforced();
    const h = await paid(e2 as never, "TB-H", "10:00");
    await driverAssigned(e2 as never, h as never, "outbound", "Wotest", quiet);
    const back2 = await jobReturnedToOwner(e2 as never, h as never, "outbound", quiet);
    const e2e = live(await all(l2))[0];
    assert.deepEqual([e2e.driver, e2e.conflict, back2.clashes.length], ["owner", null, 0]);
    ok("3. a job taken back always returns to the owner on the ledger; a clash with something already there is flagged and alerted, never left looking free");
  }

  // ── 4. Amendment made while the ledger was down ──────────────────────────────────────────────
  {
    const { env, ledger } = enforced();
    const l = await paid(env as never, "OUT-L", "10:00");
    // The booking moved to 13:00 while the ledger could not be told (bookingChanged failed).
    const moved = { ...l, tripTime: "13:00" };
    const report = await backfillReservations(env as never, { dryRun: false, nowMs: Date.now(), paid: [moved], pending: [] } as never);
    const mine = live(await all(ledger)).filter((r) => r.paymentReference === "OUT-L");
    const t = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
    assert.deepEqual(mine.map((r) => t(r.startMs + 30 * 60_000)), ["13:00"], "only the new time is reserved; the stale 10:00 is released");
    assert.equal(report.paidBookings.staleReleased, 1);
    // Run again: nothing more changes.
    const again = await backfillReservations(env as never, { dryRun: false, nowMs: Date.now(), paid: [moved], pending: [] } as never);
    assert.equal(again.paidBookings.staleReleased ?? 0, 0);
    assert.equal(live(await all(ledger)).filter((r) => r.paymentReference === "OUT-L").length, 1);
    // Length is checked too (owner decision, 18 Dec 2026). The booking now needs MORE time than reserved:
    // the missing protection is restored at once, on the same entry.
    const { env: e2, ledger: l2 } = enforced();
    const k = await paid(e2 as never, "LEN-K", "10:00");
    const longer = { ...k, routeDurationMinutes: 90 };
    const r2 = await backfillReservations(e2 as never, { dryRun: false, nowMs: Date.now(), paid: [longer], pending: [] } as never);
    const kk = live(await all(l2));
    assert.equal(r2.paidBookings.staleReleased ?? 0, 0);
    assert.equal(r2.paidBookings.restored, 1, "missing protection restored");
    assert.equal(kk.length, 1, "the same entry, never a second one");
    assert.equal((kk[0].endMs - kk[0].startMs) / 60_000, 30 + 90 + 30, "the entry now covers the whole journey");
    // The booking needs LESS time than reserved: nothing is cut; it is reported for the owner's approval.
    const { env: e3, ledger: l3 } = enforced();
    const m = await paid(e3 as never, "LEN-M", "10:00", { routeDurationMinutes: 90 });
    const shorter = { ...m, routeDurationMinutes: 30 };
    const r3 = await backfillReservations(e3 as never, { dryRun: false, nowMs: Date.now(), paid: [shorter], pending: [] } as never);
    const mm = live(await all(l3));
    assert.equal(mm.length, 1);
    assert.equal((mm[0].endMs - mm[0].startMs) / 60_000, 30 + 90 + 30, "never reduced without approval");
    assert.equal(r3.paidBookings.reductionsNeedingApproval?.length, 1, "reported for approval");
    ok("4. the protection pass releases an entry left at a time the booking moved away from and records the new time once; missing length is restored at once on the same entry; extra length is never cut, only reported for the owner's approval");
  }

  // ── 4b. Owner edit during an outage: protected before the next booking, not an hour later ────────
  {
    const { ns, storage } = fakeNamespace();
    void storage;
    const { kv } = fakeKv();
    const working = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
    const down = { BOOKING_RESERVATIONS: { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("down"); } }) }, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
    const ledger = reservationLedger(ns);
    const e = await paid(working as never, "OE-1", "10:00");
    await kv.put("booking:ref:OE-1", JSON.stringify({ ...e, tripTime: "13:00", amount: 50, currency: "GBP" }));
    // The owner moves it to 13:00 while the ledger is down: the change cannot reach the ledger, so it is marked.
    await bookingChanged(down as never, e as never, { ...e, tripTime: "13:00" } as never, quiet);
    assert.ok((await kv.list({ prefix: "reservations:reconcile:" })).keys.length === 1, "the missed change is marked");
    // Still down: a competing checkout for 13:00 is refused (enforced), never allowed through.
    assert.equal(await reconcilePending(down as never, Date.now(), quiet), false);
    const whileDown = await reserveForCheckout(down as never, { booking: booking("RIVAL", "13:00") as never, reference: "R-0", channel: "website" }, quiet);
    assert.equal(whileDown.ok, false);
    // The ledger is back: the very next competing checkout first reconciles, then is refused for 13:00.
    const rival = await reserveForCheckout(working as never, { booking: booking("RIVAL", "13:00") as never, reference: "R-1", channel: "website" }, quiet);
    assert.equal(rival.ok, false, "the moved booking's new time is protected before the competitor's hold");
    const mine = live(await all(ledger)).filter((r) => r.paymentReference === "OE-1");
    const t = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
    assert.deepEqual(mine.map((r) => t(r.startMs + 30 * 60_000)), ["13:00"], "the stale 10:00 is released, 13:00 recorded once");
    assert.equal((await kv.list({ prefix: "reservations:reconcile:" })).keys.length, 0, "the mark is cleared");
    // And 10:00 is free again for someone else.
    const freed = await reserveForCheckout(working as never, { booking: booking("OTHER", "10:00") as never, reference: "R-2", channel: "website" }, quiet);
    assert.ok(freed.ok);
    // A customer amendment while a change is still unreconciled (ledger down) is refused too.
    await markForReconcile(down as never, "OE-1");
    const am = await reserveAmendment(down as never, e as never, { ...e, tripTime: "16:00" } as never, {}, quiet);
    assert.equal(am.ok, false);
    ok("4b. an owner edit during an outage is reconciled by the very next checkout or amendment (a competitor for the new time is refused); while still down, enforced checkouts and amendments are refused");
  }

  // ── 4c. A failure between recording the new time and releasing the old one ─────────────────────
  // Owner decision, 18 Dec 2026: an old slot is released only once the moved booking's new time is recorded and
  // verified. If recording fails, the old protection stays, the owner is alerted once and it is retried.
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    let failConfirms = false;
    const flaky = {
      idFromName: (n: string) => ns.idFromName(n),
      get: (id: unknown) => {
        const stub = ns.get(id as never);
        return {
          fetch: async (url: string, init: RequestInit) => {
            const op = JSON.parse(String(init.body ?? "{}")).op;
            if (failConfirms && op === "confirm") return new Response("unavailable", { status: 503 });
            return stub.fetch(url, init);
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    const env = { BOOKING_RESERVATIONS: flaky, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv };
    const ledger = reservationLedger(ns);
    const t = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
    const times = async () => live(await all(ledger)).filter((r) => r.paymentReference === "MV-1").map((r) => t(r.startMs + 30 * 60_000)).sort();
    const e = await paid(env as never, "MV-1", "10:00");
    const moved = { ...e, tripTime: "15:00" };
    await kv.put("booking:ref:MV-1", JSON.stringify({ ...moved, amount: 50, currency: "GBP" }));
    // Recording the new time fails (between "record new" and "release old").
    failConfirms = true;
    const r1 = await backfillReservations(env as never, { dryRun: false, nowMs: Date.now(), paid: [moved], pending: [] } as never);
    assert.equal(r1.paidBookings.staleReleased ?? 0, 0, "the old slot is NOT released");
    assert.deepEqual(await times(), ["10:00"], "the old protection stays while the new time is not recorded");
    const marks = (await kv.list({ prefix: "reservations:reconcile:" })).keys.length;
    assert.equal(marks, 1, "the booking is marked for an automatic retry");
    // The retry while it still fails: nothing released, still marked, and the strict pass reports failure.
    assert.equal(await reconcilePending(env as never, Date.now(), quiet), false);
    assert.deepEqual(await times(), ["10:00"]);
    assert.equal((await kv.list({ prefix: "reservations:reconcile:" })).keys.length, 1);
    // The ledger accepts confirmations again: the next pass records 15:00, verifies it, THEN releases 10:00.
    failConfirms = false;
    assert.equal(await reconcilePending(env as never, Date.now(), quiet), true);
    assert.deepEqual(await times(), ["15:00"], "new time recorded and verified, old slot released");
    assert.equal((await kv.list({ prefix: "reservations:reconcile:" })).keys.length, 0, "the mark is cleared");
    ok("4c. a failure between recording a moved booking's new time and releasing the old one: the old protection stays, the booking is marked (one owner alert) and retried; once the new time is recorded and verified, the old slot is released");
  }

  // ── 4d. The moved booking carries its checkout reference (independent review, 19 Dec 2026) ─────────
  // Recording the new time finds the entry by its checkout key and MOVES it onto the new time. That entry was on the
  // "old slot" list; it must not then be released, or the booking would be left with no protection at all.
  {
    const { env, ledger } = enforced();
    const t = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
    const e = await paid(env as never, "MV-2", "10:00");
    const moved = { ...e, tripTime: "15:00", checkoutReference: "CK-MV-2" };
    await backfillReservations(env as never, { dryRun: false, nowMs: Date.now(), paid: [moved], pending: [] } as never);
    const mine = live(await all(ledger)).filter((r) => r.paymentReference === "MV-2").map((r) => t(r.startMs + 30 * 60_000));
    assert.deepEqual(mine, ["15:00"], "the booking keeps exactly its new time");
    const other = await reserveForCheckout(env as never, { booking: booking("MV-OTHER", "15:00") as never, reference: "CK-MV-OTHER", channel: "website" }, quiet);
    assert.equal(other.ok, false, "another customer cannot take the moved booking's time");
    ok("4d. a moved booking that carries its checkout reference: the entry moved onto the new time is never released as an old slot; another customer is refused that time");
  }

  // ── 7. Cancellation: the owner-approval request path, no duplicate hold, then available again ───
  {
    const { env, ledger } = enforced();
    const k = await paid(env as never, "CX-K", "10:00");
    await bookingChanged(env as never, k as never, { ...k, status: "cancelled", operationalStatus: "cancelled" } as never, quiet);
    // In the first minute the older check may send the next customer to the owner: that request holds the time.
    const req = await reserveForCheckout(env as never, { booking: booking("CX-A", "10:00") as never, reference: "SN-A-HOLD", channel: "short-notice-request", stage: "requested", holdMinutes: 600 }, quiet);
    assert.ok(req.ok);
    let atTen = live(await all(ledger));
    assert.equal(atTen.length, 1, "exactly one live hold: the waiting request (the cancelled booking holds nothing)");
    // Asked again: the same request reference reuses its hold (no duplicate); another customer is refused.
    const again = await reserveForCheckout(env as never, { booking: booking("CX-A", "10:00") as never, reference: "SN-A-HOLD", channel: "short-notice-request", stage: "requested", holdMinutes: 600 }, quiet);
    assert.ok(again.ok);
    assert.equal(live(await all(ledger)).length, 1, "no duplicate hold for the same request");
    const b2 = await reserveForCheckout(env as never, { booking: booking("CX-B", "10:00") as never, reference: "CK-B", channel: "website" }, quiet);
    assert.equal(b2.ok, false, "while the request waits for the owner, another customer is refused (never two for one time)");
    // The owner declines the request (its hold is released): the time is available again at once.
    await releaseCheckout(env as never, "SN-A-HOLD", "short-notice declined", quiet);
    const b3 = await reserveForCheckout(env as never, { booking: booking("CX-B", "10:00") as never, reference: "CK-B2", channel: "website" }, quiet);
    assert.ok(b3.ok, "available again once the legitimate hold clears");
    atTen = live(await all(ledger));
    assert.equal(atTen.length, 1);
    ok("7. after a cancellation: a waiting owner-approval request holds the time once (no duplicate), others are refused meanwhile, and the time is available as soon as the request is declined");
  }

  // ── 6. Amendment top-up pages never outlive their protection ─────────────────────────────────
  {
    const am = readFileSync("workers/addresses/src/booking-change-requests.ts", "utf8");
    const wiring = readFileSync("workers/addresses/src/booking-reservations-wiring.ts", "utf8");
    const topup = readFileSync("workers/addresses/src/amendment-topup.ts", "utf8");
    const stripe = readFileSync("shared/stripe-payments.ts", "utf8");
    assert.doesNotMatch(am, /holdMinutes: 24 \* 60/, "no 24-hour amendment holds any more");
    assert.equal((am.match(/createOrReuseAmendmentTopUpCheckout\(\{/g) ?? []).length, 1, "one place opens a page for an approved change");
    assert.equal((am.match(/pageMinutes: wiring\.CHECKOUT_PAGE_MINUTES/g) ?? []).length, 1, "and it always limits the page");
    assert.match(wiring, /holdMinutes \?\? CHECKOUT_PAGE_MINUTES \+ RESERVATION_GRACE_MINUTES/, "the amendment hold is the page plus grace");
    assert.match(topup, /expiresInSeconds: input\.pageMinutes \* 60/);
    assert.match(topup, /input\.pageMinutes && stripeActiveFor\(input\.env/, "the limited page is used whenever Stripe takes the payment");
    assert.match(topup, /if \(tooOld\) \{\s*await expireStripeCheckoutSession/, "an older reusable page is closed, not reused past its protection");
    assert.match(stripe, /Math\.round\(request\.expiresInSeconds\) \+ 60/, "a 30-minute page is sent to Stripe as 31 minutes, inside the 45-minute hold");
    // Shape check on the numbers: page 31 minutes < hold 45 minutes.
    const { CHECKOUT_PAGE_MINUTES, RESERVATION_GRACE_MINUTES } = await import("../workers/addresses/src/booking-reservations-wiring");
    assert.ok(CHECKOUT_PAGE_MINUTES + 1 < CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES);
    ok("6. enforced: an amendment top-up page lives 30 minutes (31 at Stripe) inside a 45-minute hold, and an older page is closed rather than reused");
  }

  // ── 5 and wiring ─────────────────────────────────────────────────────────────────────────────
  {
    const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(idx, /replacesReferences: await replaceableCheckoutReferences\(env\.TRACKING_STORE/);
    const am = readFileSync("workers/addresses/src/booking-change-requests.ts", "utf8");
    const approve = am.indexOf("async function carryOutOffer");
    const held = am.indexOf("wiring.reserveAmendment(", approve);
    assert.ok(approve > 0 && held > approve && held < am.indexOf("commitBookingAmendment({", approve), "an approved change holds the new time before it is saved");
    const topUp = am.indexOf("async function payForChange");
    const topUpHold = am.indexOf("wiring.reserveAmendment(", topUp);
    assert.ok(topUp > 0 && topUpHold > topUp && topUpHold < am.indexOf("createOrReuseAmendmentTopUpCheckout({", topUp), "a top-up change checks the new time before the customer pays");
    assert.match(am, /releaseAbandonedAmendment\(/);
    const ops = readFileSync("workers/addresses/src/smart-ops-handlers.ts", "utf8");
    assert.match(ops, /occupied: await withoutJobsAcceptedByOtherDrivers\(store, occupied, tripDate\)/);
    const sup = readFileSync("workers/addresses/src/supersede-checkout.ts", "utf8");
    const fn = sup.slice(sup.indexOf("export async function replaceableCheckoutReferences"), sup.indexOf("export async function supersedeEarlierCheckouts"));
    for (const guard of ["isPlainWebsiteCheckout(old)", "old.finalizedAt || old.paymentReference || old.supersededAt", "sameCustomerOrQuote(old, current)"]) assert.ok(fn.includes(guard), `replacement guard: ${guard}`);
    ok("wiring: checkout replacement (server-side, same customer, unpaid only), both amendment paths check first, abandon releases, the older check ignores accepted jobs");
  }

  console.log(`\nAll enforcement-fix checks passed (${passed}). Fictional bookings only; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
