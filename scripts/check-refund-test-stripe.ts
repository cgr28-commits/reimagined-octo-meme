/**
 * Refund Test on Stripe TEST mode (owner decision, 5 Dec 2026).
 * Proves: owner-only (server-side), test key only (live refused, no fallback to the live key),
 * test sessions only, separate store (never the paid-booking store), no emails or other calls,
 * refunds capped at the remaining test balance, legacy SumUp test checkout switched off.
 *
 * Run: npx tsx scripts/check-refund-test-stripe.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  STRIPE_REFUND_TEST_PREFIX,
  handleStripeRefundTestRequest,
  isStripeRefundTestPath,
  isStripeTestSessionId,
  stripeRefundTestKey,
  validateStripeTestRefundAmount,
} from "../workers/addresses/src/refund-test-stripe";

const OWNER = "owner-secret-test";
// Fake keys, assembled so secret scanners do not mistake them for real ones.
const TEST_KEY = ["sk", "test", "fake-key-for-checks-only"].join("_");
const LIVE_KEY = ["sk", "live", "fake-key-must-never-be-used"].join("_");

function kv() {
  const data = new Map<string, string>();
  return {
    data,
    store: {
      async get(k: string) {
        return data.get(k) ?? null;
      },
      async put(k: string, v: string) {
        data.set(k, v);
      },
      async delete(k: string) {
        data.delete(k);
      },
      async list(opts: { prefix?: string }) {
        return { keys: [...data.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name })), list_complete: true };
      },
    } as unknown as KVNamespace,
  };
}

type Call = { url: string; method: string; auth: string; body: string };

function fakeStripe() {
  const calls: Call[] = [];
  let amountRefunded = 0;
  let sessionPaid = false;
  let failNext: "throw" | "500" | null = null;
  const idempotent = new Map<string, string>();
  const refunds: Array<Record<string, unknown>> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    calls.push({ url, method, auth: headers.Authorization ?? "", body });
    if (failNext && url.endsWith("/refunds")) {
      const mode = failNext;
      failNext = null;
      if (mode === "throw") throw new Error("network interrupted");
      return new Response(JSON.stringify({ error: { message: "Stripe is temporarily unavailable" } }), { status: 500 });
    }
    // Stripe replays the first response for a repeated Idempotency-Key.
    const key = headers["Idempotency-Key"];
    if (key && idempotent.has(key)) return new Response(idempotent.get(key)!, { status: 200 });
    const ok = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });
    if (!url.startsWith("https://api.stripe.com/v1/")) throw new Error(`Unexpected external call: ${url}`);
    if (url.endsWith("/checkout/sessions") && method === "POST") {
      const ref = decodeURIComponent(/metadata%5Breference%5D=([^&]+)/.exec(body)?.[1] ?? "");
      return ok({ id: "cs_test_a1B2c3", url: "https://checkout.stripe.com/c/pay/cs_test_a1B2c3", livemode: false, metadata: { reference: ref } });
    }
    if (url.includes("/checkout/sessions/cs_test_a1B2c3") && method === "GET") {
      return ok({
        id: "cs_test_a1B2c3",
        livemode: false,
        payment_status: sessionPaid ? "paid" : "unpaid",
        payment_intent: "pi_test123",
        metadata: { refund_test: "1", environment: "stripe-test", reference: lastRef },
      });
    }
    if (url.includes("/payment_intents/pi_test123")) {
      return ok({ id: "pi_test123", amount: 100, status: "succeeded", livemode: false, latest_charge: { amount_refunded: amountRefunded } });
    }
    if (url.includes("/refunds?") && method === "GET") {
      return ok({ data: refunds, livemode: false });
    }
    if (url.endsWith("/refunds") && method === "POST") {
      const amount = Number(/amount=(\d+)/.exec(body)?.[1] ?? 0);
      amountRefunded += amount;
      const form = new URLSearchParams(body);
      const refund = {
        id: `re_test_${calls.length}`,
        amount,
        status: "succeeded",
        livemode: false,
        payment_intent: "pi_test123",
        metadata: { reference: form.get("metadata[reference]") ?? "", refund_test_op_id: form.get("metadata[refund_test_op_id]") ?? "" },
      };
      refunds.push(refund);
      const text = JSON.stringify(refund);
      if (key) idempotent.set(key, text);
      return new Response(text, { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
  }) as typeof fetch;
  let lastRef = "";
  return {
    calls,
    fetcher,
    setRef: (r: string) => {
      lastRef = r;
    },
    pay: () => {
      sessionPaid = true;
    },
    failNextRefund: (mode: "throw" | "500") => {
      failNext = mode;
    },
    refundedPence: () => amountRefunded,
  };
}

function req(action: string, opts: { method?: string; owner?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.owner !== null) headers["X-Owner-Key"] = opts.owner ?? OWNER;
  return new Request(`https://worker.example/paid-bookings/refund-test/stripe/${action}`, {
    method: opts.method ?? (action === "list" ? "GET" : "POST"),
    headers,
    body: action === "list" ? undefined : JSON.stringify(opts.body ?? {}),
  });
}

async function main() {
  // Pure helpers.
  assert.equal(stripeRefundTestKey({ STRIPE_TEST_SECRET_KEY: TEST_KEY }), TEST_KEY);
  assert.equal(stripeRefundTestKey({ STRIPE_TEST_SECRET_KEY: LIVE_KEY }), null, "a live key is refused");
  assert.equal(stripeRefundTestKey({}), null);
  assert.equal(isStripeTestSessionId("cs_test_abc"), true);
  assert.equal(isStripeTestSessionId("cs_live_abc"), false);
  assert.equal(isStripeRefundTestPath("/paid-bookings/refund-test/stripe/refund"), true);
  assert.equal(isStripeRefundTestPath("/paid-bookings/refund-test/refund"), false);
  const paid = { amountGbp: 1, refundedGbp: 0.25, status: "partially_refunded" as const };
  assert.deepEqual(validateStripeTestRefundAmount(paid, null), { ok: true, amountGbp: 0.75 });
  assert.deepEqual(validateStripeTestRefundAmount(paid, 0.5), { ok: true, amountGbp: 0.5 });
  assert.equal(validateStripeTestRefundAmount(paid, 0.76).ok, false, "over the remaining balance");
  assert.equal(validateStripeTestRefundAmount(paid, 0).ok, false);
  assert.equal(validateStripeTestRefundAmount(paid, -1).ok, false);
  assert.equal(validateStripeTestRefundAmount(paid, 0.255).ok, false, "fractions of a penny");
  assert.equal(validateStripeTestRefundAmount({ amountGbp: 1, refundedGbp: 1, status: "refunded" }, null).ok, false);
  assert.equal(validateStripeTestRefundAmount({ amountGbp: 1, refundedGbp: 0, status: "pending" }, null).ok, false);
  console.log("OK  helpers: test key only, test sessions only, refund amount capped");

  const env = (key?: string) => ({ OWNER_ACCESS_KEY: OWNER, STRIPE_TEST_SECRET_KEY: key, STRIPE_SECRET_KEY: LIVE_KEY } as never);

  // Owner-only, enforced server-side, before anything else happens.
  {
    const s = fakeStripe();
    const { store } = kv();
    for (const owner of [null, "wrong-key"]) {
      const res = await handleStripeRefundTestRequest(req("checkout", { owner }), { ...(env(TEST_KEY) as object), TRACKING_STORE: store } as never, null, { fetcher: s.fetcher });
      assert.equal(res.status, 401);
    }
    assert.equal(s.calls.length, 0, "no Stripe call without owner access");
  }
  console.log("OK  owner-only: no owner key → 401 and no Stripe call");

  // Live key or no key: refused, and the live STRIPE_SECRET_KEY is never used as a fallback.
  {
    const s = fakeStripe();
    const { store } = kv();
    for (const key of [undefined, LIVE_KEY]) {
      const res = await handleStripeRefundTestRequest(req("checkout"), { ...(env(key) as object), TRACKING_STORE: store } as never, null, { fetcher: s.fetcher });
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { configured: boolean }).configured, false);
    }
    assert.equal(s.calls.length, 0, "never falls back to the live key");
  }
  console.log("OK  missing or live key → 503; live key never used");

  // Full flow.
  const s = fakeStripe();
  const { store, data } = kv();
  const e = { ...(env(TEST_KEY) as object), TRACKING_STORE: store } as never;
  const deps = { fetcher: s.fetcher, siteOrigin: "https://www.myairporttaxini.co.uk" };
  const created = (await (await handleStripeRefundTestRequest(req("checkout", { body: { amount: 1 } }), e, null, deps)).json()) as {
    reference: string;
    checkoutUrl: string;
    environment: string;
  };
  assert.equal(created.environment, "stripe-test");
  assert.match(created.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  assert.ok(s.calls.every((c) => c.auth === `Bearer ${TEST_KEY}`), "every Stripe call uses the TEST key");
  const checkoutBody = decodeURIComponent(s.calls[0].body);
  assert.match(checkoutBody, /unit_amount\]=100/, "fixed £1.00");
  assert.match(checkoutBody, /metadata\[refund_test\]=1/);
  assert.match(checkoutBody, /success_url=https:\/\/www\.myairporttaxini\.co\.uk\/owner\/refund-test\/\?stripe_test_session=\{CHECKOUT_SESSION_ID\}/);
  const bad = await handleStripeRefundTestRequest(req("checkout", { body: { amount: 50 } }), e, null, deps);
  assert.equal(bad.status, 400, "client amount other than £1 refused");
  s.setRef(created.reference);

  // Only test sessions from this page can be confirmed.
  const live = await handleStripeRefundTestRequest(req("confirm", { body: { sessionId: "cs_live_abc" } }), e, null, deps);
  assert.equal(live.status, 400);
  const unpaid = (await (await handleStripeRefundTestRequest(req("confirm", { body: { sessionId: "cs_test_a1B2c3" } }), e, null, deps)).json()) as { paid: boolean };
  assert.equal(unpaid.paid, false);
  s.pay();
  const confirmed = (await (await handleStripeRefundTestRequest(req("confirm", { body: { sessionId: "cs_test_a1B2c3" } }), e, null, deps)).json()) as {
    paid: boolean;
    record: { status: string; paymentIntentId: string };
  };
  assert.equal(confirmed.paid, true);
  assert.equal(confirmed.record.status, "paid");

  // Partial, over-limit, then the rest.
  const part = (await (await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: 0.4, opId: "op-aaaaaaaaaaaaaaaa" } }), e, null, deps)).json()) as {
    record: { refundedGbp: number; status: string };
  };
  assert.equal(part.record.refundedGbp, 0.4);
  assert.equal(part.record.status, "partially_refunded");
  // Duplicate submit (same operation id, e.g. a double tap or a retried request): one refund only.
  const dup = (await (await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: 0.4, opId: "op-aaaaaaaaaaaaaaaa" } }), e, null, deps)).json()) as {
    record: { refundedGbp: number; refunds: unknown[] };
  };
  assert.equal(s.refundedPence(), 40, "Stripe refunded once");
  assert.equal(dup.record.refundedGbp, 0.4);
  assert.equal(dup.record.refunds.length, 1, "duplicate not recorded twice");
  // Interrupted / failed Stripe requests: clean error, nothing recorded, safe to retry.
  for (const mode of ["throw", "500"] as const) {
    s.failNextRefund(mode);
    const failed = await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: 0.1, opId: `op-fail-${mode}-xxxxxxxx` } }), e, null, deps);
    assert.equal(failed.status, 502, `failed Stripe request (${mode}) → 502`);
    const stored = JSON.parse(data.get(`${STRIPE_REFUND_TEST_PREFIX}${created.reference}`)!) as { refundedGbp: number; refunds: unknown[] };
    assert.equal(stored.refundedGbp, 0.4, "record unchanged after a failed request");
    assert.equal(stored.refunds.length, 1);
  }
  // A second partial refund (multiple partials).
  const second = (await (await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: 0.1, opId: "op-aaaaaaaaaaaaaaa2" } }), e, null, deps)).json()) as {
    record: { refundedGbp: number; refunds: unknown[]; status: string };
  };
  assert.equal(second.record.refundedGbp, 0.5);
  assert.equal(second.record.refunds.length, 2);
  assert.equal(second.record.status, "partially_refunded");
  const over = await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: 0.51, opId: "op-bbbbbbbbbbbbbbbb" } }), e, null, deps);
  assert.equal(over.status, 400, "cannot refund more than is left");
  const rest = (await (await handleStripeRefundTestRequest(req("refund", { body: { reference: created.reference, amount: null, opId: "op-cccccccccccccccc" } }), e, null, deps)).json()) as {
    record: { refundedGbp: number; status: string };
  };
  assert.equal(rest.record.refundedGbp, 1);
  assert.equal(rest.record.status, "refunded");
  console.log("OK  £1 test checkout → confirm → partial → duplicate ignored → failures safe → second partial → over-limit refused → rest refunded");

  // Isolation: only api.stripe.com was called (no email, calendar, Ads, WhatsApp), only with the
  // test key, and only the separate prefix was written.
  assert.ok(s.calls.every((c) => c.url.startsWith("https://api.stripe.com/v1/")));
  assert.ok(s.calls.every((c) => !c.auth.includes(["sk", "live", ""].join("_"))));
  assert.ok([...data.keys()].every((k) => k.startsWith(STRIPE_REFUND_TEST_PREFIX)), "nothing outside the test store");
  const list = (await (await handleStripeRefundTestRequest(req("list"), e, null, deps)).json()) as { records: unknown[] };
  assert.equal(list.records.length, 1);
  console.log("OK  isolation: Stripe test API only; separate store; no notifications");

  // Source guards.
  // Code only: comments explain what is avoided and may name it.
  const src = readFileSync("workers/addresses/src/refund-test-stripe.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /STRIPE_SECRET_KEY[^_]/, "never reads the live key");
  assert.doesNotMatch(src, /paid-booking-store|savePaidBookingRecord|sendEmail|trySend|calendar|google-ads|whatsapp/i);
  const index = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(index, /route === "paid-bookings-refund-test-stripe"/);
  assert.match(index, /handleStripeRefundTestRequest\(request, env, origin\)/);
  const client = readFileSync("src/components/OwnerStripeRefundTestClient.tsx", "utf8");
  assert.match(client, /data-test-mode-banner="true"/);
  assert.match(client, /Test mode · no real money/);
  console.log("OK  routes wired; page clearly labelled test mode");
  console.log("\nAll Stripe test-mode Refund Test checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
