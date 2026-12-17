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
  releaseAbandonedAmendment,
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
    // With it (worked out on the server from the same customer's earlier page): allowed, old hold released in the same step.
    const again = await reserveForCheckout(env as never, { booking: booking("NEW", "10:30") as never, reference: "CK-3", channel: "website", replacesReferences: ["CK-1"] }, quiet);
    assert.ok(again.ok, "the same customer changing their time is not refused by their own earlier page");
    const entries = await all(ledger);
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
    ok("1. a customer changing their own time replaces their own unpaid page (atomically); others are still refused; a paid booking can never be replaced");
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
    // A length-only difference at the right time is NOT touched (that is for the owner-approved corrections).
    const { env: e2, ledger: l2 } = enforced();
    const k = await paid(e2 as never, "LEN-K", "10:00");
    const longer = { ...k, routeDurationMinutes: 90 };
    const r2 = await backfillReservations(e2 as never, { dryRun: false, nowMs: Date.now(), paid: [longer], pending: [] } as never);
    const kk = live(await all(l2));
    assert.equal(r2.paidBookings.staleReleased ?? 0, 0);
    assert.equal(kk.length, 1);
    assert.equal((kk[0].endMs - kk[0].startMs) / 60_000, 30 + 30 + 30, "the existing entry's length is unchanged");
    ok("4. the protection pass releases an entry left at a time the booking moved away from and records the new time once; a length-only difference is left for owner-approved corrections");
  }

  // ── 5 and wiring ─────────────────────────────────────────────────────────────────────────────
  {
    const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(idx, /replacesReferences: await replaceableCheckoutReferences\(env\.TRACKING_STORE/);
    const am = readFileSync("workers/addresses/src/booking-amendment-handlers.ts", "utf8");
    const immediate = am.indexOf("const amendmentHold");
    assert.ok(immediate > 0 && immediate < am.indexOf("const updated = await updatePaidBookingFields(", immediate), "the immediate save checks the new time first");
    const topUp = am.indexOf("const topUpHold");
    assert.ok(topUp > 0 && topUp < am.indexOf("createOrReuseAmendmentTopUpCheckout({", topUp), "a top-up change checks the new time before the customer pays");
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
