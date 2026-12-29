/**
 * A payment page asked for again under the reference of a journey ALREADY PAID (a stored booking draft re-sent, or a
 * tampered request) must never release the paid booking's reservation (independent review of #1296, finding 8,
 * 21 Dec 2026). The ledger hands back the live paid entry for the same key ("reused"); the new page can't attach to
 * it, the page is closed, and the clean-up release must take only unpaid holds.
 * Runs the real ledger class with an in-process Durable Object stand-in. Fictional bookings, no network.
 *
 * Run: npx tsx scripts/check-reused-reference-keeps-paid.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { attachCheckoutChecked, confirmPaid, releaseAmendment, releaseCheckout, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";

globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  let down = false;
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
      get: () => ({
        fetch: (url: string, init: RequestInit) => (down ? Promise.resolve(new Response("down", { status: 503 })) : instance.fetch(new Request(url, init))),
      }),
    } as unknown as DurableObjectNamespace,
    setDown: (v: boolean) => {
      down = v;
    },
  };
}

const quiet = () => undefined;
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 30 * 86_400_000));
const b = { paymentReference: "pi_test_reuse1", tripDate: DAY, tripTime: "09:00", pickupLabel: "Lisburn BT28", dropoffLabel: "Belfast City Hall, Belfast BT1 5GS", routeDurationMinutes: 30, vehicle: "Standard Saloon (1–4 passengers)", status: "confirmed" };

async function scenario(opts: { onlyIfHeld: boolean }) {
  const { ns } = fakeNamespace();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" } as never;
  const ledger = reservationLedger(ns as never);
  const first = await reserveForCheckout(env, { booking: b as never, reference: "CK-REUSE1", channel: "website" }, quiet);
  assert.ok(first.ok);
  assert.ok(await attachCheckoutChecked(env, first, "cs_test_reuse_a", Date.now() + 31 * 60_000));
  await confirmPaid(env, { booking: b as never, checkoutReference: "CK-REUSE1", paymentReference: "pi_test_reuse1" }, quiet);
  // The same reference asked for again: the ledger returns the paid entry; the new page can't attach to it.
  const again = await reserveForCheckout(env, { booking: b as never, reference: "CK-REUSE1", channel: "website" }, quiet);
  assert.ok(again.ok, "the ledger hands back the existing entry");
  assert.equal(await attachCheckoutChecked(env, again, "cs_test_reuse_b", Date.now() + 31 * 60_000), false, "the new page can't attach to a paid entry");
  await releaseCheckout(env, "CK-REUSE1", "payment page closed: its hold was released while it was made", quiet, opts.onlyIfHeld ? { onlyIfHeld: true } : {});
  const list = (await ledger.list(Date.now() - 86_400_000, Date.now() + 90 * 86_400_000)).reservations as Array<{ stage: string }>;
  return list.filter((r) => r.stage !== "released" && r.stage !== "invalidated").length;
}

async function main() {
  assert.equal(await scenario({ onlyIfHeld: false }), 0, "the old clean-up released the PAID reservation (the bug)");
  console.log("OK  R0. reproduced: without onlyIfHeld the clean-up release lets go of a paid booking's time");
  assert.equal(await scenario({ onlyIfHeld: true }), 1, "with onlyIfHeld the paid reservation stays");
  console.log("OK  R1. with onlyIfHeld the paid booking keeps its time");
  const idx = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(idx, /releaseCheckout\(env as never, checkoutReference, "payment page not created", undefined, \{ onlyIfHeld: true \}\)/, "/payments: page not created");
  assert.match(idx, /"payment page closed: its hold was released while it was made", undefined, \{ onlyIfHeld: true \}\)/, "/payments: page closed after attach failed");
  const bespoke = readFileSync("workers/addresses/src/bespoke-payment.ts", "utf8");
  assert.match(bespoke, /releaseCheckout\(env as never, attempt\.checkoutReference, "payment page closed: its hold was released while it was made", undefined, \{ onlyIfHeld: true \}\)/, "owner quotations: page closed after attach failed");
  assert.match(bespoke, /releaseCheckout\(env as never, attempt\.checkoutReference, "payment page not created", undefined, \{ onlyIfHeld: true \}\)/, "owner quotations: page not created");
  console.log("OK  R2. every page-creation clean-up releases only unpaid holds");
  // R3. The reservation step's own failure clean-up (independent review of #1297, finding 1): a reused paid outbound is
  // never released when the return leg fails, whether the return's time is taken or differs from what was paid.
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" } as never;
    const ledger = reservationLedger(ns as never);
    const liveOf = async () => ((await ledger.list(Date.now() - 86_400_000, Date.now() + 90 * 86_400_000)).reservations as Array<{ stage: string; idempotencyKey?: string }>).filter((r) => r.stage !== "released" && r.stage !== "invalidated");
    const RET = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 33 * 86_400_000));
    // A: paid one-way; the same reference re-sent with a return at a time another paid booking has.
    const other = { ...b, paymentReference: "pi_test_other", tripDate: RET, tripTime: "15:00" };
    const o = await reserveForCheckout(env, { booking: other as never, reference: "CK-OTHER", channel: "website" }, quiet);
    assert.ok(o.ok);
    await confirmPaid(env, { booking: other as never, checkoutReference: "CK-OTHER", paymentReference: "pi_test_other" }, quiet);
    const p = await reserveForCheckout(env, { booking: b as never, reference: "CK-A", channel: "website" }, quiet);
    assert.ok(p.ok);
    await confirmPaid(env, { booking: b as never, checkoutReference: "CK-A", paymentReference: "pi_test_reuse1" }, quiet);
    const crafted = { ...b, returnJourney: true, returnDate: RET, returnTime: "15:10", returnRouteDurationMinutes: 30 };
    const again = await reserveForCheckout(env, { booking: crafted as never, reference: "CK-A", channel: "website" }, quiet);
    assert.equal(again.ok, false, "the return's time is taken: refused");
    assert.ok((await liveOf()).some((r) => r.idempotencyKey === "chk:CK-A:outbound" && r.stage === "confirmed"), "A: the paid outbound keeps its time");
    // B: paid return; the same reference re-sent with the return moved.
    const retBooking = { ...b, paymentReference: "pi_test_retpaid", tripTime: "13:00", returnJourney: true, returnDate: RET, returnTime: "19:00", returnRouteDurationMinutes: 30 };
    assert.ok((await reserveForCheckout(env, { booking: retBooking as never, reference: "CK-B", channel: "website" }, quiet)).ok);
    await confirmPaid(env, { booking: retBooking as never, checkoutReference: "CK-B", paymentReference: "pi_test_retpaid" }, quiet);
    const moved = await reserveForCheckout(env, { booking: { ...retBooking, returnTime: "20:00" } as never, reference: "CK-B", channel: "website" }, quiet);
    assert.equal(moved.ok, false, "a different time under a paid reference: refused");
    const left = (await liveOf()).filter((r) => String(r.idempotencyKey).startsWith("chk:CK-B:"));
    assert.deepEqual(left.map((r) => r.stage).sort(), ["confirmed", "confirmed"], "B: both paid legs keep their time");
    // A fresh partial hold is still let go when its second leg fails (nothing reused).
    const fresh = await reserveForCheckout(env, { booking: { ...crafted, paymentReference: "pi_test_fresh", tripTime: "17:00" } as never, reference: "CK-FRESH", channel: "website" }, quiet);
    assert.equal(fresh.ok, false);
    assert.equal((await liveOf()).filter((r) => String(r.idempotencyKey).startsWith("chk:CK-FRESH:")).length, 0, "a fresh failed checkout frees its own first leg");
    console.log("OK  R3. the reservation step's failure clean-up never releases a reused paid leg; a fresh partial hold is still freed");
  }
  // R4. The root cause: /payments never takes a reference from the browser.
  assert.match(idx, /const checkoutReference = buildCheckoutReference\(\);/, "the server always makes the reference");
  assert.ok(!/body\.checkoutReference/.test(idx), "a browser-sent reference is ignored");
  console.log("OK  R4. /payments always makes its own reference (a browser-sent one is ignored)");
  // R5. An amendment's clean-up never takes a hold that is being paid (independent re-review of #1297, nit 1).
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" } as never;
    const ledger = reservationLedger(ns as never);
    const start = Date.now() + 40 * 86_400_000;
    const mk = async (key: string) => ledger.hold({ idempotencyKey: key, kind: "booking", driver: "owner", vehicle: "owner-car", startMs: start, endMs: start + 3_600_000, stage: "held", holdMs: 45 * 60_000 } as never);
    await mk("paid:AMEND1:outbound:1");
    await ledger.processing({ idempotencyKey: "paid:AMEND1:outbound:1", paymentReference: "pi_test_amend1" } as never);
    await releaseAmendment(env, { ok: true, mode: "enforce", keys: ["paid:AMEND1:outbound:1"] } as never);
    const one = ((await ledger.list(Date.now(), start + 86_400_000)).reservations as Array<{ stage: string; idempotencyKey: string }>).find((r) => r.idempotencyKey === "paid:AMEND1:outbound:1");
    assert.equal(one?.stage, "processing", "an amendment top-up being paid keeps its time");
    console.log("OK  R5. an amendment's clean-up never releases a hold that is being paid");
  }
  console.log("\nAll 6 reused-reference checks passed. Fictional bookings; no network.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
