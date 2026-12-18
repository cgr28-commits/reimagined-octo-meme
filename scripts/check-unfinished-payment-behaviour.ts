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
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";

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

/** Models the EmailLedger Durable Object lease: one holder per key, atomic (no await between check and set). */
function atomicLease() {
  const held = new Map<string, string>();
  return {
    held,
    acquire: async (key: string, token: string) => {
      const cur = held.get(key);
      if (cur && cur !== token) return false;
      held.set(key, token);
      return true;
    },
    release: async (key: string, token: string) => {
      if (held.get(key) === token) held.delete(key);
    },
  };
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
  const calls = { priced: 0, customer: 0, owner: 0, ownerKeys: [] as string[] };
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
    sendOwner: (async (_env: unknown, payload: { idempotencyKey?: string }) => {
      calls.owner++;
      calls.ownerKeys.push(String(payload.idempotencyKey ?? ""));
      return { sent: opts.ownerOk };
    }) as never,
    getCheckout: (async () => null) as never,
    claimToken: () => `run-${++n}`,
    lease: atomicLease(),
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

  // 3. Overlapping cron runs (two Worker instances): the atomic lease lets exactly one send.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: true, ownerOk: true });
    const slowOwner = deps.sendOwner!;
    let second: Promise<unknown> | null = null;
    deps.sendOwner = (async (...args: Parameters<typeof slowOwner>) => {
      // While run 1 holds the lease and is mid-send, run 2 starts on "another instance".
      second ??= processUnfinishedPayments(env(store), at(1), deps);
      return slowOwner(...args);
    }) as never;
    await processUnfinishedPayments(env(store), at(0), deps);
    await second;
    assert.equal(calls.owner, 1, "Only one run sends the owner alert");
    assert.equal(calls.customer, 1, "Only one run sends the customer email");
    // After run 1 finished, a later run sees "sent" and does nothing.
    await processUnfinishedPayments(env(store), at(10), deps);
    assert.equal(calls.owner + calls.customer, 2, "Never sent again after success");
    console.log("OK  overlapping runs: the atomic lease lets one send; nothing is resent afterwards");
  }

  // 3b. Lease held elsewhere (e.g. a slow run on another instance): this run sends nothing.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: true, ownerOk: true });
    await deps.lease!.acquire("chk-1", "someone-else");
    await processUnfinishedPayments(env(store), at(0), deps);
    assert.equal(calls.owner + calls.customer + calls.priced, 0, "No lease, no send, no pricing");
    console.log("OK  lease held by another run: nothing sent or priced");
  }

  // 3c. No atomic lease available (EMAIL_LEDGER not bound): the job refuses to run rather than risk duplicates.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: true, ownerOk: true });
    delete deps.lease;
    const r = await processUnfinishedPayments(env(store), at(0), deps);
    assert.deepEqual(r, { alerted: 0, customersEmailed: 0, errors: 0 });
    assert.equal(calls.owner + calls.customer, 0);
    console.log("OK  without the atomic lease the job does not run (fails safe)");
  }

  // 3d. Customer email sent, owner email failed: counts as alerted; the customer is never emailed again.
  {
    const { store } = await setup();
    const { calls, deps } = fakes({ customerOk: true, ownerOk: false });
    for (let m = 0; m <= 180; m += 5) await processUnfinishedPayments(env(store), at(m), deps);
    assert.equal(calls.customer, 1, "Successful customer email is never resent because the owner email failed");
    assert.equal(calls.owner, 1);
    assert.deepEqual(calls.ownerKeys, ["unfinished-payment-owner:chk-1"], "Owner email carries a stable provider idempotency key");
    console.log("OK  a successful email is never resent when the other one fails; owner email has an idempotency key");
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
  // 6. The REAL EmailLedger Durable Object lease (as used in production): a second holder is refused,
  //    release by the wrong token does nothing, and it expires so a crashed run cannot block for ever.
  {
    const mem = new Map<string, unknown>();
    let queue = Promise.resolve();
    const ctx = {
      storage: {
        get: async (k: string) => mem.get(k),
        put: async (k: string, v: unknown) => void mem.set(k, v),
        delete: async (k: string) => mem.delete(k),
      },
      // Durable Objects run blockConcurrencyWhile callbacks one at a time.
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => {
        const run = queue.then(fn);
        queue = run.then(() => undefined, () => undefined);
        return run;
      },
    } as unknown as DurableObjectState;
    const ledger = new EmailLedger(ctx);
    let clock = T0.getTime();
    (ledger as unknown as { now: () => Date }).now = () => new Date(clock);
    const call = async (action: string, body: object) =>
      (await (await ledger.fetch(new Request(`https://email-ledger/${action}`, { method: "POST", body: JSON.stringify(body) }))).json()) as { acquired?: boolean };
    const [a, b] = await Promise.all([call("lease", { token: "run-aaaaaaaa", ttlMs: 120000 }), call("lease", { token: "run-bbbbbbbb", ttlMs: 120000 })]);
    assert.equal([a.acquired, b.acquired].filter(Boolean).length, 1, "Two simultaneous lease requests: exactly one wins");
    await call("lease-release", { token: "run-cccccccc" });
    assert.equal((await call("lease", { token: "run-dddddddd", ttlMs: 120000 })).acquired, false, "Wrong-token release does not free it");
    clock += 121_000;
    assert.equal((await call("lease", { token: "run-dddddddd", ttlMs: 120000 })).acquired, true, "Expires after its time limit");
    console.log("OK  real EmailLedger lease: one winner of two simultaneous requests; expires; wrong token cannot release");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
