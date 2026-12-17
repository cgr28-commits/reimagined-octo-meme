/**
 * Owner-approved journey-time corrections (17 Dec 2026). Fictional bookings shaped like the two real
 * ones (no stored road time, one-way, reservation holding a flat 60 minutes). Real reservation ledger
 * in memory, no network.
 *   npx tsx scripts/check-journey-duration-apply.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { savePaidBookingRecord, getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handleJourneyDurationApply, changedKeys, DURATION_APPLY_FIELDS } from "../workers/addresses/src/journey-duration-apply";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { bookingChanged } from "../workers/addresses/src/booking-reservations-wiring";
import type { Measure } from "../workers/addresses/src/route-remeasure";

let n = 0;
const ok = (m: string) => {
  n++;
  console.log(`OK  ${m}`);
};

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


const ymd = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + d * 86_400_000));
const rec = (ref: string, extra: Record<string, unknown>) => ({
  paymentReference: ref, checkoutId: `cs_${ref}`, amount: 49.5, currency: "GBP", status: "confirmed",
  customerName: "Test Person", customerEmail: "test@example.com", customerPhone: "07000 000000",
  tripDate: ymd(10), tripTime: "13:45", pickupLabel: "Somewhere Placeless A", dropoffLabel: "Somewhere Placeless B",
  vehicle: "Standard Saloon (1–4 passengers)", ...extra,
});
const minutesOf = (w: { startMs: number; endMs: number }) => (w.endMs - w.startMs) / 60_000;

async function main() {
  const { ns } = fakeNamespace();
  const { kv, data } = fakeKv();
  const env = { TRACKING_STORE: kv, BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow", OWNER_ACCESS_KEY: "owner-test-key" };
  const ledger = reservationLedger(ns);
  const SHORT = rec("PAY-APPLY-AAAAw5W8", {});
  const LONG = rec("PAY-APPLY-BBBBHQot", { tripDate: ymd(20), tripTime: "21:30" });
  const OTHER = rec("PAY-APPLY-CCCCZZZZ", { tripDate: ymd(15), tripTime: "09:00", routeDurationMinutes: 40 });
  for (const b of [SHORT, LONG, OTHER]) {
    await savePaidBookingRecord(kv as never, b as never);
    // The reservation as it stands in production: margins + a flat 60 minutes of driving.
    const [c] = occupancyClaimsForBooking(b as never, { reference: b.paymentReference });
    const flat = { startMs: c.startMs, endMs: c.startMs + (30 + 60 + 30) * 60_000 };
    const start = Number(b.routeDurationMinutes) > 0 ? c : flat;
    const r = (await ledger.confirm({ idempotencyKey: `paid:${b.paymentReference}:outbound:${c.startMs}`, paymentReference: b.paymentReference, fallback: { idempotencyKey: `paid:${b.paymentReference}:outbound:${c.startMs}`, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: start.startMs, endMs: start.endMs } })) as { ok?: boolean };
    assert.ok(r.ok, "fixture reservation created");
  }
  const measure = (async (q: { pickupAddress: string }) => ({ ok: true, metrics: { durationMinutes: q.pickupAddress && true ? (measured.get(q.pickupAddress) ?? 23) : 0, distanceKm: 20 } })) as unknown as Measure;
  const measured = new Map<string, number>();
  const call = (body: unknown, key = "owner-test-key", m: Measure = measure) =>
    handleJourneyDurationApply(new Request("https://x/owner/smart-journey/durations/apply", { method: "POST", headers: { "X-Owner-Key": key, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env as never, { measureRoute: m });
  const liveOf = async (ref: string) => (await ledger.list(Date.now() - 86_400_000, Date.now() + 200 * 86_400_000)).reservations.filter((r) => r.paymentReference === ref && r.stage !== "released" && r.stage !== "invalidated");

  // 1. Owner only, POST only, input checked.
  {
    assert.equal((await call({ corrections: [{ ref: "AAAAw5W8", expectMinutes: 23 }] }, "wrong")).status, 401);
    const get = await handleJourneyDurationApply(new Request("https://x/owner/smart-journey/durations/apply", { headers: { "X-Owner-Key": "owner-test-key" } }), env as never);
    assert.equal(get.status, 405);
    assert.equal((await call({ corrections: [{ ref: "short", expectMinutes: 23 }] })).status, 400);
    assert.equal((await call({ corrections: [] })).status, 400);
    ok("1. owner key required, POST only, last-8 references and approved minutes required");
  }

  // 2. Dry run by default: nothing written anywhere.
  {
    const kvBefore = JSON.stringify([...data]);
    const ledgerBefore = JSON.stringify(await liveOf(SHORT.paymentReference));
    const res = await call({ corrections: [{ ref: "AAAAw5W8", expectMinutes: 23 }] });
    const body = res.body as { dryRun: boolean; rows: Array<{ outcome: string; windowBefore: string[]; windowAfter: string[] }> };
    assert.equal(body.dryRun, true);
    assert.equal(body.rows[0].outcome, "would_apply");
    assert.equal(JSON.stringify([...data]), kvBefore, "dry run wrote nothing to bookings");
    assert.equal(JSON.stringify(await liveOf(SHORT.paymentReference)), ledgerBefore, "dry run left the reservation alone");
    ok("2. dry run by default: shows the change, writes nothing");
  }

  // 3. Measurement must match the approval.
  {
    measured.set("Somewhere Placeless A", 40);
    const res = await call({ corrections: [{ ref: "AAAAw5W8", expectMinutes: 23 }], apply: true });
    const row = (res.body as { rows: Array<{ outcome: string; reason?: string; measuredMinutes: number }> }).rows[0];
    assert.deepEqual([row.outcome, row.reason, row.measuredMinutes], ["refused", "measurement_differs_from_approval", 40]);
    assert.equal((await getPaidBookingRecord(kv as never, SHORT.paymentReference))!.routeDurationMinutes, undefined, "not written");
    measured.delete("Somewhere Placeless A");
    ok("3. refused when today's measurement differs from the approved minutes");
  }

  // 4. Apply both: only the road time changes; reservations resized; other bookings untouched.
  {
    const beforeShort = (await getPaidBookingRecord(kv as never, SHORT.paymentReference)) as unknown as Record<string, unknown>;
    const beforeLong = (await getPaidBookingRecord(kv as never, LONG.paymentReference)) as unknown as Record<string, unknown>;
    const otherBefore = JSON.stringify(await getPaidBookingRecord(kv as never, OTHER.paymentReference));
    const otherLedger = JSON.stringify(await liveOf(OTHER.paymentReference));
    const lenShortBefore = minutesOf((await liveOf(SHORT.paymentReference))[0]);
    const lenLongBefore = minutesOf((await liveOf(LONG.paymentReference))[0]);
    measured.set("Somewhere Placeless A", 23);
    const twoMeasures = (async (q: { pickupAddress: string; dropoffAddress: string }) => ({ ok: true, metrics: { durationMinutes: q.dropoffAddress === "Somewhere Placeless B" && (globalThis as { __leg?: string }).__leg === "long" ? 118 : 23, distanceKm: 20 } })) as unknown as Measure;
    const r1 = await call({ corrections: [{ ref: "AAAAw5W8", expectMinutes: 23 }], apply: true }, "owner-test-key", twoMeasures);
    (globalThis as { __leg?: string }).__leg = "long";
    const r2 = await call({ corrections: [{ ref: "BBBBHQot", expectMinutes: 118 }], apply: true }, "owner-test-key", twoMeasures);
    for (const r of [r1, r2]) assert.equal((r.body as { rows: Array<{ outcome: string }> }).rows[0].outcome, "applied", JSON.stringify(r.body));
    const afterShort = (await getPaidBookingRecord(kv as never, SHORT.paymentReference)) as unknown as Record<string, unknown>;
    const afterLong = (await getPaidBookingRecord(kv as never, LONG.paymentReference)) as unknown as Record<string, unknown>;
    for (const [b, a] of [[beforeShort, afterShort], [beforeLong, afterLong]] as const) {
      const changed = changedKeys(b, a);
      assert.deepEqual(changed, ["durationCorrection", "routeDurationMinutes"], `only the road time and audit note changed: ${changed}`);
      assert.ok(changed.every((k) => DURATION_APPLY_FIELDS.has(k)));
      for (const k of ["amount", "currency", "tripDate", "tripTime", "customerName", "customerEmail", "customerPhone", "pickupLabel", "dropoffLabel", "checkoutId", "status"]) assert.equal(a[k], b[k], k);
    }
    assert.equal(afterShort.routeDurationMinutes, 23);
    assert.equal(afterLong.routeDurationMinutes, 118);
    const sLive = await liveOf(SHORT.paymentReference);
    const lLive = await liveOf(LONG.paymentReference);
    assert.equal(sLive.length, 1);
    assert.equal(lLive.length, 1);
    assert.equal(lenShortBefore - minutesOf(sLive[0]), 37, "27 Dec-style journey releases 37 minutes");
    assert.equal(minutesOf(lLive[0]) - lenLongBefore, 58, "21 May-style journey gains 58 minutes");
    const [cs] = occupancyClaimsForBooking(afterShort as never, { reference: SHORT.paymentReference });
    assert.equal(sLive[0].startMs, cs.startMs, "start (30 minutes before pickup) unchanged");
    assert.equal(JSON.stringify(await getPaidBookingRecord(kv as never, OTHER.paymentReference)), otherBefore, "other booking untouched");
    assert.equal(JSON.stringify(await liveOf(OTHER.paymentReference)), otherLedger, "other reservation untouched");
    ok("4. applied: only routeDurationMinutes + audit note written; reservation −37 / +58 minutes; price, customer, pickup and payment fields identical; other bookings untouched");
  }

  // 5. Idempotent: a second run changes nothing.
  {
    const kvBefore = JSON.stringify([...data]);
    const res = await call({ corrections: [{ ref: "AAAAw5W8", expectMinutes: 23 }], apply: true });
    assert.equal((res.body as { rows: Array<{ outcome: string }> }).rows[0].outcome, "already_stored");
    assert.equal(JSON.stringify([...data]), kvBefore);
    ok("5. repeat is harmless: a stored road time is never overwritten");
  }

  // 6. Unknown, ambiguous, return or inactive bookings are refused.
  {
    await savePaidBookingRecord(kv as never, rec("PAY-APPLY-DDDDRRRR", { returnJourney: true, returnDate: ymd(12), returnTime: "10:00" }) as never);
    await savePaidBookingRecord(kv as never, rec("PAY-APPLY-EEEECCCC", { status: "cancelled" }) as never);
    const res = await call({ corrections: [{ ref: "NOTTHERE", expectMinutes: 23 }, { ref: "DDDDRRRR", expectMinutes: 23 }, { ref: "EEEECCCC", expectMinutes: 23 }], apply: true });
    assert.deepEqual((res.body as { rows: Array<{ reason?: string }> }).rows.map((r) => r.reason), ["not_found", "return_journeys_not_supported", "inactive_booking"]);
    ok("6. unknown references, return journeys and cancelled bookings are refused");
  }

  // 7. General fix: any re-sync where the journey time changes but the pickup time does not.
  {
    const before = rec("PAY-APPLY-FFFFADDR", { tripDate: ymd(30), tripTime: "08:00", routeDurationMinutes: 25 });
    const after = { ...before, dropoffLabel: "Further Away Place", routeDurationMinutes: 95 };
    const [c] = occupancyClaimsForBooking(before as never, { reference: before.paymentReference });
    await ledger.confirm({ idempotencyKey: `paid:${before.paymentReference}:outbound:${c.startMs}`, paymentReference: before.paymentReference, fallback: { idempotencyKey: `paid:${before.paymentReference}:outbound:${c.startMs}`, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs } });
    const s1 = await bookingChanged(env as never, before as never, after as never, () => undefined);
    const live = await liveOf(before.paymentReference);
    assert.equal(live.length, 1);
    assert.equal(minutesOf(live[0]), 30 + 95 + 30, "the reservation now covers the new 95-minute journey");
    assert.equal(s1.clashes.length, 0);
    // Shrinking back works the same way, and the start never moves.
    await bookingChanged(env as never, after as never, before as never, () => undefined);
    const back = await liveOf(before.paymentReference);
    assert.deepEqual([back.length, back[0].startMs, minutesOf(back[0])], [1, c.startMs, 30 + 25 + 30]);
    ok("7. same pickup time, new journey time (e.g. an address change): the reservation is resized, not revived at its old length");
  }


  // 8–11. Exact match, and failure handling (review of 11beec7, 17 Dec).
  {
    const flatFixture = async (ref: string, days: number, time: string) => {
      const b = rec(ref, { tripDate: ymd(days), tripTime: time });
      await savePaidBookingRecord(kv as never, b as never);
      const [c] = occupancyClaimsForBooking(b as never, { reference: b.paymentReference });
      await ledger.confirm({ idempotencyKey: `paid:${b.paymentReference}:outbound:${c.startMs}`, paymentReference: b.paymentReference, fallback: { idempotencyKey: `paid:${b.paymentReference}:outbound:${c.startMs}`, kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.startMs + (30 + 60 + 30) * 60_000 } });
      return b;
    };
    const m23 = (async () => ({ ok: true, metrics: { durationMinutes: 23, distanceKm: 20 } })) as unknown as Measure;
    const run = (e: unknown, ref: string, expect: number) =>
      handleJourneyDurationApply(new Request("https://x/owner/smart-journey/durations/apply", { method: "POST", headers: { "X-Owner-Key": "owner-test-key", "Content-Type": "application/json" }, body: JSON.stringify({ corrections: [{ ref, expectMinutes: expect }], apply: true }) }), e as never, { measureRoute: m23 });
    const rowOf = (r: { body: unknown }) => (r.body as { rows: Array<{ outcome: string; reason?: string; ledgerAfter?: string[] }> }).rows[0];

    // 8. Exact: 22 or 24 approved, 23 measured → refused, nothing written.
    const X = await flatFixture("PAY-APPLY-XXXXEXCT", 40, "10:00");
    const kv0 = JSON.stringify([...data]);
    for (const expect of [22, 24]) assert.deepEqual([rowOf(await run(env, "XXXXEXCT", expect)).outcome, rowOf(await run(env, "XXXXEXCT", expect)).reason], ["refused", "measurement_differs_from_approval"]);
    assert.equal(JSON.stringify([...data]), kv0, "nothing written");
    void X;
    ok("8. the measured minutes must equal the approved minutes exactly (22 or 24 approved, 23 measured: refused, nothing written)");

    // A ledger that can be made to fail on chosen operations.
    const faulty = (failOps: Set<string>, times: { n: number }) => ({
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (url: string, init: RequestInit) => {
          const op = (JSON.parse(String(init.body ?? "{}")) as { op?: string }).op ?? "";
          if (failOps.has(op) && times.n > 0) {
            times.n--;
            throw new Error("ledger down (test)");
          }
          return (ns as unknown as { get: () => { fetch: (u: string, i: RequestInit) => Promise<Response> } }).get().fetch(url, init);
        },
      }),
    });

    // 9. The ledger update fails once (after the booking was saved): rolled back and proved.
    {
      const B = await flatFixture("PAY-APPLY-YYYYFAIL", 41, "10:00");
      const recBefore = JSON.stringify(await getPaidBookingRecord(kv as never, B.paymentReference));
      const envF = { ...env, BOOKING_RESERVATIONS: faulty(new Set(["confirm"]), { n: 1 }) };
      const row = rowOf(await run(envF, "YYYYFAIL", 23));
      assert.equal(row.outcome, "rolled_back", JSON.stringify(row));
      assert.equal(JSON.stringify(await getPaidBookingRecord(kv as never, B.paymentReference)), recBefore, "the booking record is exactly as before");
      const live = await liveOf(B.paymentReference);
      assert.equal(live.length, 1, "the booking is still reserved once");
      assert.ok(minutesOf(live[0]) >= 30 + 60 + 30, `never less protection than before (${minutesOf(live[0])} min)`);
      ok(`9. ledger update fails: never reported as applied; booking restored exactly and still reserved (${minutesOf(live[0])} min, ≥ the 120 it held) — "rolled_back"`);
    }

    // 10. The ledger keeps failing (also during the restore): "needs_attention", marked for reconciliation, never "applied".
    {
      const B = await flatFixture("PAY-APPLY-ZZZZDOWN", 42, "10:00");
      const envF = { ...env, BOOKING_RESERVATIONS: faulty(new Set(["confirm", "list"]), { n: 1_000 }) };
      // Listing works for the pre-check here, so only confirm fails throughout; then listing fails too.
      const envPre = { ...env, BOOKING_RESERVATIONS: faulty(new Set(["confirm"]), { n: 1_000 }) };
      const row = rowOf(await run(envPre, "ZZZZDOWN", 23));
      assert.ok(row.outcome === "rolled_back" || row.outcome === "needs_attention", JSON.stringify(row));
      assert.notEqual(row.outcome, "applied");
      if (row.outcome === "needs_attention") assert.ok(data.has(`reservations:reconcile:${B.paymentReference}`), "marked for the hourly reconciliation");
      // Ledger completely unreachable: refused before anything is written.
      const kvBefore = JSON.stringify([...data]);
      const down = rowOf(await run(envF, "ZZZZDOWN", 23));
      assert.deepEqual([down.outcome, down.reason], ["refused", "ledger_unavailable"]);
      assert.equal(JSON.stringify([...data]), kvBefore, "nothing written while the ledger can't be read");
      ok(`10. ledger failing throughout: never "applied" (got "${row.outcome}"); ledger unreadable at the start: refused, nothing written`);
    }

    // 11. The booking save fails: refused, nothing changed anywhere.
    {
      const B = await flatFixture("PAY-APPLY-WWWWSAVE", 43, "10:00");
      const ledgerBefore = JSON.stringify(await liveOf(B.paymentReference));
      const recBefore = JSON.stringify(await getPaidBookingRecord(kv as never, B.paymentReference));
      const realPut = (kv as unknown as { put: (k: string, v: string) => Promise<void> }).put;
      let failed = 0;
      (kv as unknown as { put: (k: string, v: string) => Promise<void> }).put = async (k: string, v: string) => {
        if (failed === 0 && v.includes("WWWWSAVE") && v.includes("durationCorrection")) {
          failed++;
          throw new Error("store down (test)");
        }
        return realPut.call(kv, k, v);
      };
      const row = rowOf(await run(env, "WWWWSAVE", 23));
      (kv as unknown as { put: typeof realPut }).put = realPut;
      assert.deepEqual([row.outcome, row.reason], ["refused", "booking_save_failed"], JSON.stringify(row));
      assert.equal(JSON.stringify(await getPaidBookingRecord(kv as never, B.paymentReference)), recBefore);
      assert.equal(JSON.stringify(await liveOf(B.paymentReference)), ledgerBefore, "reservation untouched");
      ok("11. booking save fails: refused, the booking and its reservation untouched");
    }
  }

  console.log(`\nAll ${n} journey-time correction checks passed. Fictional bookings only; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
