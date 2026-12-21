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
import { attachCheckoutChecked, confirmPaid, releaseCheckout, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";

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
  console.log("\nAll 3 reused-reference checks passed. Fictional bookings; no network.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
