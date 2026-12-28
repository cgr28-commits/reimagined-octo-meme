/**
 * Refund Test (Stripe test mode): one request id per refund attempt, safe retries.
 *
 * MOCKED: runs the Worker handler against an in-memory fake of Stripe that copies the parts of
 * Stripe's behaviour this depends on (Idempotency-Key replay, "same key, different parameters"
 * refusal, refunds capped at the charge, refunds listed by payment_intent with metadata). The
 * same scenarios are also run by hand against the real Stripe sandbox through the page.
 *
 * Run: npx tsx scripts/check-refund-test-stripe-retry.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleStripeRefundTestRequest, refundTestIdempotencyKey } from "../workers/addresses/src/refund-test-stripe";
import {
  REFUND_TEST_ATTEMPTS_STORAGE,
  attemptToSend,
  discardRefundTestAttempt,
  finishRefundTestAttempt,
  pendingRefundTestAttempt,
} from "../src/lib/refund-test-attempts";

const OWNER = "owner-secret-test";
const TEST_KEY = ["sk", "test", "fake-key-for-checks-only"].join("_");
const REF = "RT-20261205080000-ABC123";
const PI = "pi_test_retry";

function kv(initial: Record<string, unknown>) {
  const data = new Map<string, string>(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    async get(k: string) {
      return data.get(k) ?? null;
    },
    async put(k: string, v: string) {
      data.set(k, v);
    },
    async list() {
      return { keys: [...data.keys()].map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
}

type Refund = { id: string; amount: number; status: string; payment_intent: string; metadata: Record<string, string>; livemode: false };

/** Fake Stripe sandbox. `dropNextRefundReply` = Stripe makes the refund, then the reply is lost. */
function fakeStripe() {
  const refunds: Refund[] = [];
  const idem = new Map<string, { body: string; status: number; payload: unknown }>();
  const s = {
    refunds,
    refundPosts: 0,
    dropNextRefundReply: false,
    failNextRefundBeforeProcessing: false,
    get refundedPence() {
      return refunds.reduce((sum, r) => sum + r.amount, 0);
    },
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = String(init?.body ?? "");
      const reply = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
      assert.ok(url.startsWith("https://api.stripe.com/v1/"), `unexpected call ${url}`);
      assert.equal(headers.Authorization, `Bearer ${TEST_KEY}`);
      if (url.includes(`/payment_intents/${PI}`)) {
        return reply({ id: PI, amount: 100, status: "succeeded", livemode: false, latest_charge: { amount_refunded: s.refundedPence } });
      }
      if (url.includes("/refunds?") && method === "GET") {
        const pi = new URL(url).searchParams.get("payment_intent");
        return reply({ data: refunds.filter((r) => r.payment_intent === pi).slice().reverse(), livemode: false });
      }
      if (url.endsWith("/refunds") && method === "POST") {
        if (s.failNextRefundBeforeProcessing) {
          s.failNextRefundBeforeProcessing = false;
          return reply({ error: { message: "An error occurred with our connection to Stripe." } }, 500);
        }
        const key = headers["Idempotency-Key"];
        assert.ok(key, "every refund POST carries an Idempotency-Key");
        const seen = idem.get(key);
        if (seen) {
          if (seen.body !== body) {
            return reply({ error: { message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } }, 400);
          }
          return reply(seen.payload, seen.status);
        }
        s.refundPosts += 1;
        const form = new URLSearchParams(body);
        const amount = Number(form.get("amount"));
        let status = 200;
        let payload: unknown;
        if (amount + s.refundedPence > 100) {
          status = 400;
          payload = { error: { message: "Refund amount is greater than unrefunded amount on charge." } };
        } else {
          const metadata: Record<string, string> = {};
          for (const [k, v] of form) {
            const m = /^metadata\[(.+)\]$/.exec(k);
            if (m) metadata[m[1]] = v;
          }
          const refund: Refund = { id: `re_test_${refunds.length + 1}`, amount, status: "succeeded", payment_intent: PI, metadata, livemode: false };
          refunds.push(refund);
          payload = refund;
        }
        idem.set(key, { body, status, payload });
        if (s.dropNextRefundReply) {
          s.dropNextRefundReply = false;
          throw new TypeError("fetch failed (reply lost after Stripe accepted the refund)");
        }
        return reply(payload, status);
      }
      return reply({ error: { message: "not found" } }, 404);
    }) as typeof fetch,
  };
  return s;
}

function setup() {
  const stripe = fakeStripe();
  const store = kv({
    [`refund-test-stripe:${REF}`]: {
      reference: REF,
      environment: "stripe-test",
      sessionId: "cs_test_retry",
      paymentIntentId: PI,
      amountGbp: 1,
      status: "paid",
      refundedGbp: 0,
      refunds: [],
      createdAt: "2026-12-05T08:00:00.000Z",
    },
  });
  const env = { OWNER_ACCESS_KEY: OWNER, STRIPE_TEST_SECRET_KEY: TEST_KEY, TRACKING_STORE: store } as never;
  type Out = { status: number; body: { refundId?: string; replayed?: boolean; refundSent?: boolean; error?: string; record?: { refundedGbp: number; refunds: Array<{ id: string; opId?: string }> } } };
  const refund = async (opId: unknown, amount: number | null): Promise<Out> => {
    const res = await handleStripeRefundTestRequest(
      new Request("https://worker.example/paid-bookings/refund-test/stripe/refund", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER },
        body: JSON.stringify({ reference: REF, amount, opId }),
      }),
      env,
      null,
      { fetcher: stripe.fetcher },
    );
    return { status: res.status, body: (await res.json()) as Out["body"] };
  };
  return { stripe, refund };
}

const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const Z = "33333333-3333-4333-8333-333333333333";
const W = "44444444-4444-4444-8444-444444444444";

async function main() {
  assert.equal(refundTestIdempotencyKey(REF, X), `refund-test-refund:${REF}:${X}`);

  // 1. The page loses the Worker's reply after Stripe accepted £0.40. Retry with the same id
  //    returns the same refund; total stays £0.40; Stripe was asked once.
  {
    const { stripe, refund } = setup();
    const first = await refund(X, 0.4);
    assert.equal(first.status, 200);
    const retry = await refund(X, 0.4);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.replayed, true);
    assert.equal(retry.body.refundId, first.body.refundId, "same refund id");
    assert.equal(stripe.refundedPence, 40, "total refunded still £0.40");
    assert.equal(stripe.refundPosts, 1);
    assert.equal(retry.body.record?.refundedGbp, 0.4);
    assert.equal(retry.body.record?.refunds.length, 1);
    assert.equal(retry.body.record?.refunds[0].opId, X);
    console.log("OK  lost reply to the page → retry, same refund id, total £0.40 (mocked Stripe)");

    // 2. A deliberately separate £0.20 refund gets a new id; total £0.60.
    const separate = await refund(Y, 0.2);
    assert.equal(separate.status, 200);
    assert.equal(separate.body.replayed, false);
    assert.notEqual(separate.body.refundId, first.body.refundId);
    assert.equal(stripe.refundedPence, 60);
    console.log("OK  separate £0.20 refund → new refund id, total £0.60 (mocked Stripe)");

    // 3. Same id with a different amount is refused, and nothing new is refunded.
    const changed = await refund(X, 0.1);
    assert.equal(changed.status, 409);
    assert.equal(changed.body.refundSent, true);
    assert.equal(stripe.refundedPence, 60);
    console.log("OK  same request id with a different amount → 409, nothing refunded");
  }

  // 4. The Worker loses Stripe's reply (Stripe accepted). The call errors; the retry with the
  //    same id finds the refund in Stripe and returns it.
  {
    const { stripe, refund } = setup();
    stripe.dropNextRefundReply = true;
    const lost = await refund(X, 0.4);
    assert.equal(lost.status, 502);
    assert.notEqual(lost.body.refundSent, false, "page must keep the attempt (outcome unknown)");
    assert.equal(stripe.refundedPence, 40, "Stripe did make it");
    const retry = await refund(X, 0.4);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.replayed, true);
    assert.equal(retry.body.refundId, stripe.refunds[0].id);
    assert.equal(stripe.refunds.length, 1);
    console.log("OK  Worker lost Stripe's reply → retry returns the same refund (mocked Stripe)");
  }

  // 5. Retry of a refund that used the entire remaining balance: returns that refund, not
  //    "nothing left to refund".
  for (const dropped of [false, true]) {
    const { stripe, refund } = setup();
    await refund(X, 0.4);
    stripe.dropNextRefundReply = dropped;
    const rest = await refund(W, 0.6);
    assert.equal(rest.status, dropped ? 502 : 200);
    assert.equal(stripe.refundedPence, 100);
    const retry = await refund(W, 0.6);
    assert.equal(retry.status, 200, retry.body.error);
    assert.equal(retry.body.replayed, true);
    assert.equal(retry.body.refundId, stripe.refunds[1].id);
    assert.equal(stripe.refunds.length, 2);
    assert.equal(retry.body.record?.refundedGbp, 1);
    // A genuinely new refund on the fully refunded payment is still refused, before Stripe.
    const posts = stripe.refundPosts;
    const more = await refund(Z, 0.01);
    assert.equal(more.status, 400);
    assert.equal(more.body.refundSent, false);
    assert.equal(stripe.refundPosts, posts);
  }
  console.log("OK  retry of a refund that used the whole balance → same refund, not refused (mocked Stripe)");

  // 6. Stripe fails before processing (500): the retry with the same id makes exactly one refund.
  {
    const { stripe, refund } = setup();
    stripe.failNextRefundBeforeProcessing = true;
    const failed = await refund(X, 0.4);
    assert.equal(failed.status, 502);
    assert.equal(stripe.refunds.length, 0);
    const retry = await refund(X, 0.4);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.replayed, false);
    assert.equal(stripe.refunds.length, 1);
    console.log("OK  Stripe 500 before processing → retry makes exactly one refund (mocked Stripe)");
  }

  // 7. No request id, or a made-up short one: refused before Stripe, and marked not sent.
  {
    const { stripe, refund } = setup();
    for (const bad of [undefined, "", "a", "x".repeat(65), "has spaces in it 123"]) {
      const res = await refund(bad, 0.4);
      assert.equal(res.status, 400);
      assert.equal(res.body.refundSent, false);
    }
    assert.equal(stripe.refundPosts, 0);
    const over = await refund(Z, 1.01);
    assert.equal(over.status, 400);
    assert.equal(over.body.refundSent, false);
    console.log("OK  missing request id or over-refund → 400 before Stripe, refundSent false");
  }

  // 8. Page side: one attempt per refund, kept with the payment and amount across reloads.
  {
    const backing = new Map<string, string>();
    const storage = () => ({
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
    });
    let n = 0;
    const makeId = () => `00000000-0000-4000-8000-00000000000${++n}`;
    const first = attemptToSend(storage(), { reference: REF, paymentIntentId: PI, amountPence: 40 }, makeId);
    assert.ok(backing.get(REFUND_TEST_ATTEMPTS_STORAGE)?.includes(first.opId), "saved before sending");
    // "Reload": a fresh reader over the same browser storage; pressing again (even with another
    // amount typed) retries the original attempt.
    const again = attemptToSend(storage(), { reference: REF, paymentIntentId: PI, amountPence: 99 }, makeId);
    assert.deepEqual(again, first);
    assert.equal(again.amountPence, 40);
    assert.equal(pendingRefundTestAttempt(storage(), REF)?.opId, first.opId);
    // Another payment has its own attempt.
    const other = attemptToSend(storage(), { reference: "RT-OTHER-000001", amountPence: 10 }, makeId);
    assert.notEqual(other.opId, first.opId);
    // A stale finish for a different id does not clear it.
    finishRefundTestAttempt(storage(), REF, other.opId);
    assert.equal(pendingRefundTestAttempt(storage(), REF)?.opId, first.opId);
    // Only finishing it, or explicitly starting a separate refund, allows a new id.
    finishRefundTestAttempt(storage(), REF, first.opId);
    const next = attemptToSend(storage(), { reference: REF, amountPence: 20 }, makeId);
    assert.notEqual(next.opId, first.opId);
    discardRefundTestAttempt(storage(), REF);
    assert.equal(pendingRefundTestAttempt(storage(), REF), null);
    assert.equal(pendingRefundTestAttempt(storage(), "RT-OTHER-000001")?.opId, other.opId);
    console.log("OK  page keeps one request id per attempt across reloads; new id only when asked");
  }

  // 9. Source guards: the page never makes an id per press, and keeps the attempt on unknown outcomes.
  {
    const client = readFileSync("src/components/OwnerStripeRefundTestClient.tsx", "utf8");
    assert.doesNotMatch(client, /opId\s*=\s*`[^`]*Date\.now/, "no new id per press");
    assert.match(client, /attemptToSend\(window\.localStorage/);
    assert.match(client, /e\.status !== undefined && e\.refundSent === false/, "only a sure 'not sent' clears the attempt");
    assert.match(client, /Start a separate refund/);
    const worker = readFileSync("workers/addresses/src/refund-test-stripe.ts", "utf8");
    assert.doesNotMatch(worker, /\|\| `\$\{Date\.now\(\)\}`/, "no server-made fallback id");
    console.log("OK  source guards");
  }

  console.log("\nAll Refund Test retry checks passed (mocked Stripe).");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
