/**
 * Behaviour of the unfinished-payment cron (workers/addresses/src/unfinished-payment.ts), run for real
 * against an in-memory booking store with fake email senders and fake pricing. No network, no Google.
 *
 * Why: 15–18 Dec 2026 the staging copy could not send email, so this job re-priced the same test
 * checkouts every 5 minutes through paid Google lookups. Covers: both emails failing, partial success,
 * overlapping cron runs, the retry limit, reuse of a priced link, and an expiring short-notice link.
 */
import assert from "node:assert/strict";
import { processUnfinishedPayments, type UnfinishedPaymentDeps } from "../workers/addresses/src/unfinished-payment";
import { getPendingCheckout, savePendingCheckout } from "../workers/addresses/src/pending-checkout-store";

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key);
    if (v == null) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list(opts: { prefix?: string }) {
    const keys = [...this.data.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: "" };
  }
}

const T0 = new Date("2026-12-20T12:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

async function setup() {
  const kv = new FakeKV();
  const store = kv as unknown as KVNamespace;
  await savePendingCheckout(store, {
    checkoutId: "chk-1",
    checkoutReference: "TEST-REF",
    amount: 89,
    createdAt: new Date(T0.getTime() - 15 * 60_000).toISOString(),
    booking: {
      customerName: "Test Customer",
      customerEmail: "tester@example.com",
      mobileNumber: "07700900000",
      pickupLabel: "Market Square, Lisburn",
      dropoffLabel: "Belfast International Airport",
      tripDate: "2026-12-28",
      tripTime: "09:00",
      passengers: 1,
      suitcases: 1,
      vehicle: "Saloon",
    },
  } as never);
  return { kv, store };
}

function fakes(opts: { customerOk: boolean; ownerOk: boolean; expiresAt?: string | null }) {
  const calls = { priced: 0, customer: 0, owner: 0 };
  let n = 0;
  const deps: UnfinishedPaymentDeps = {
    resumeLink: async () => {
      calls.priced++;
      return { url: `https://example.test/q/${calls.priced}`, priceLabel: "£89", expiresAt: opts.expiresAt ?? null };
    },
    sendCustomer: (async () => {
      calls.customer++;
      return { sent: opts.customerOk };
    }) as never,
    sendOwner: (async () => {
      calls.owner++;
      return { sent: opts.ownerOk };
    }) as never,
    getCheckout: (async () => null) as never,
    claimToken: () => `run-${++n}`,
  };
  return { calls, deps };
}

const env = (store: KVNamespace) => ({ TRACKING_STORE: store }) as never;

async function main() {
  // 1. Both emails fail: one try, then an hour's wait, then give up after three. Priced once only.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: false, ownerOk: false });
    for (let m = 0; m <= 6 * 60; m += 5) await processUnfinishedPayments(env(store), at(m), deps);
    assert.equal(calls.owner, 3, "Owner email tried 3 times in 6 hours, not every 5 minutes (was ~72)");
    assert.equal(calls.priced, 1, "Journey priced once; retries reuse the link (no repeat Google lookups)");
    const rec = await getPendingCheckout(store, "chk-1");
    assert.equal(rec?.unfinishedAlertFailures, 3);
    assert.equal(rec?.unfinishedAlertSentAt, undefined);
    console.log("OK  both emails failing: 3 tries an hour apart, then stops; priced once");
  }

  // 2. Partial success (customer email fails, owner email works): counts as alerted, never repeated.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: false, ownerOk: true });
    for (let m = 0; m <= 60; m += 5) await processUnfinishedPayments(env(store), at(m), deps);
    assert.equal(calls.owner, 1);
    assert.equal(calls.customer, 1);
    const rec = await getPendingCheckout(store, "chk-1");
    assert.ok(rec?.unfinishedAlertSentAt, "Marked alerted when either email went");
    assert.equal(rec?.unfinishedAlertFailures, undefined);
    console.log("OK  partial success (owner only): alerted once, never repeated");
  }

  // 3. Overlapping cron runs: the second run sees a live claim and sends nothing.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: true, ownerOk: true });
    const slowOwner = deps.sendOwner!;
    let second: Promise<unknown> | null = null;
    deps.sendOwner = (async (...args: Parameters<typeof slowOwner>) => {
      // While run 1 is mid-send, run 2 starts.
      second ??= processUnfinishedPayments(env(store), at(1), deps);
      return slowOwner(...args);
    }) as never;
    await processUnfinishedPayments(env(store), at(0), deps);
    await second;
    assert.equal(calls.owner, 1, "Only one run sends the owner alert");
    assert.equal(calls.customer, 1, "Only one run sends the customer email");
    console.log("OK  overlapping cron runs: one claims the alert, the other skips");
  }

  // 4. Short-notice link (2-hour hold): reused while 30+ minutes remain, re-priced once it would be stale.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: false, ownerOk: false, expiresAt: at(80).toISOString() });
    await processUnfinishedPayments(env(store), at(0), deps); // priced: holds until +80 min
    await processUnfinishedPayments(env(store), at(61), deps); // 19 min left < 30: priced again
    assert.equal(calls.priced, 2, "A link about to expire is never emailed again");
    console.log("OK  a held price with under 30 minutes left is re-priced, never resent stale");
  }

  // 5. Preview Worker sharing the live store: does nothing at all.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: false, ownerOk: false });
    const r = await processUnfinishedPayments({ TRACKING_STORE: store, UNFINISHED_PAYMENT_ALERTS: "off" } as never, at(0), deps);
    assert.deepEqual(r, { alerted: 0, customersEmailed: 0, errors: 0 });
    assert.equal(calls.priced + calls.owner + calls.customer, 0);
    assert.equal((await getPendingCheckout(store, "chk-1"))?.unfinishedAlertFailures, undefined, "No marks written to the live store");
    console.log("OK  UNFINISHED_PAYMENT_ALERTS=off (preview sharing live storage): no pricing, no email, no writes");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
