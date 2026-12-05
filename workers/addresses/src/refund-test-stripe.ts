/**
 * Owner-only Refund Test on Stripe TEST MODE (owner decision, 5 Dec 2026).
 *
 * - Uses its own secret, STRIPE_TEST_SECRET_KEY, which must be a Stripe test key (sk_test_ /
 *   rk_test_). It never reads STRIPE_SECRET_KEY, so it cannot touch the live account.
 * - Every session id must be a test session (cs_test_…) created by this page
 *   (metadata refund_test=1); anything else is refused.
 * - Records live under their own KV prefix (refund-test-stripe:), never in the paid-booking
 *   store, so they cannot reach bookings, revenue reports, the calendar, the Google Ads
 *   upload, driver jobs or customer emails. No email or notification is sent at all.
 * - Owner access is enforced here, server-side, on every route.
 *
 * Live refunds of real bookings (Stripe and historical SumUp) are untouched.
 */
import { corsHeaders } from "../shared/google-places";
import {
  cleanSecretValue,
  encodeStripeForm,
  stripeModeFromKey,
} from "../shared/stripe-payments";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";

/** Fixed test amount (test mode: no real money). Never taken from the browser. */
export const STRIPE_REFUND_TEST_AMOUNT_GBP = 1;
export const STRIPE_REFUND_TEST_PREFIX = "refund-test-stripe:";
const STRIPE_API = "https://api.stripe.com/v1";
const RECORD_TTL_SECONDS = 90 * 24 * 60 * 60;

export type StripeRefundTestEnv = DriverAuthEnv & {
  STRIPE_TEST_SECRET_KEY?: string;
  TRACKING_STORE?: KVNamespace;
};

export type StripeRefundTestRefund = {
  id: string;
  /** The page's request id for the attempt that created this refund. */
  opId?: string;
  amountGbp: number;
  status: string;
  createdAt: string;
};

export type StripeRefundTestRecord = {
  reference: string;
  environment: "stripe-test";
  sessionId: string;
  paymentIntentId?: string;
  amountGbp: number;
  status: "pending" | "paid" | "partially_refunded" | "refunded";
  refundedGbp: number;
  refunds: StripeRefundTestRefund[];
  createdAt: string;
  paidAt?: string;
};

type Fetcher = typeof fetch;

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
  });
}

const pence = (gbp: number) => Math.round(gbp * 100);
const gbp = (p: number) => Math.round(p) / 100;

/** The test key, or null when missing or not a Stripe TEST key. Never falls back to live. */
export function stripeRefundTestKey(env: StripeRefundTestEnv): string | null {
  const key = cleanSecretValue(env.STRIPE_TEST_SECRET_KEY);
  if (!key) return null;
  return stripeModeFromKey(key) === "test" ? key : null;
}

export function isStripeTestSessionId(id: unknown): id is string {
  return typeof id === "string" && /^cs_test_[A-Za-z0-9_]+$/.test(id.trim());
}

export function isStripeRefundTestPath(pathname: string): boolean {
  return /^\/(?:api\/)?paid-bookings\/refund-test\/stripe\/(?:checkout|confirm|list|refund)\/?$/.test(pathname);
}

/** Refund amount check: positive, at most the remaining test balance, whole pence. */
export function validateStripeTestRefundAmount(
  record: Pick<StripeRefundTestRecord, "amountGbp" | "refundedGbp" | "status">,
  requested: unknown,
): { ok: true; amountGbp: number } | { ok: false; error: string } {
  if (record.status === "pending") return { ok: false, error: "This test payment has not been paid yet." };
  const remaining = gbp(pence(record.amountGbp) - pence(record.refundedGbp));
  if (remaining <= 0) return { ok: false, error: "Nothing left to refund on this test payment." };
  if (requested === null || requested === undefined || requested === "") return { ok: true, amountGbp: remaining };
  const value = Number(requested);
  if (!Number.isFinite(value) || value <= 0) return { ok: false, error: "Enter a refund amount above £0." };
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) {
    return { ok: false, error: "Enter the amount in pounds and pence." };
  }
  if (pence(value) > pence(remaining)) {
    return { ok: false, error: `You can refund at most £${remaining.toFixed(2)} on this test payment.` };
  }
  return { ok: true, amountGbp: gbp(pence(value)) };
}

async function stripeTest<T>(
  fetcher: Fetcher,
  key: string,
  method: "GET" | "POST",
  path: string,
  params?: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<T> {
  const query = method === "GET" && params ? `?${encodeStripeForm(params as never)}` : "";
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  let body: string | undefined;
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = params ? encodeStripeForm(params as never) : "";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  }
  const response = await fetcher(`${STRIPE_API}${path}${query}`, { method, headers, body });
  const payload = (await response.json().catch(() => null)) as (T & { error?: { message?: string }; livemode?: boolean }) | null;
  if (!response.ok || !payload) {
    throw new Error(payload?.error?.message || `Stripe test request failed (${response.status})`);
  }
  // Belt and braces: a test key can only return test objects, but refuse anything live.
  if (payload.livemode === true) throw new Error("Refused: Stripe returned a live-mode object.");
  return payload;
}

async function readRecord(store: KVNamespace, reference: string): Promise<StripeRefundTestRecord | null> {
  if (!/^RT-[A-Z0-9-]{6,40}$/.test(reference)) return null;
  const raw = await store.get(`${STRIPE_REFUND_TEST_PREFIX}${reference}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as StripeRefundTestRecord;
  } catch {
    return null;
  }
}

async function writeRecord(store: KVNamespace, record: StripeRefundTestRecord): Promise<void> {
  await store.put(`${STRIPE_REFUND_TEST_PREFIX}${record.reference}`, JSON.stringify(record), {
    expirationTtl: RECORD_TTL_SECONDS,
  });
}

function newReference(now: Date): string {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `RT-${stamp}-${rand}`;
}

type StripeSession = {
  id: string;
  url?: string | null;
  status?: string | null;
  payment_status?: string;
  amount_total?: number | null;
  currency?: string | null;
  metadata?: Record<string, string>;
  payment_intent?: string | { id: string } | null;
  livemode?: boolean;
};

type StripeIntent = {
  id: string;
  amount: number;
  status: string;
  latest_charge?: { amount_refunded?: number } | string | null;
  livemode?: boolean;
};

type StripeRefund = {
  id: string;
  amount: number;
  status: string;
  payment_intent?: string | null;
  metadata?: Record<string, string>;
  livemode?: boolean;
};

/** Refund request ids come from the page (crypto.randomUUID-style): letters, digits, dashes. */
export function isRefundTestOpId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9-]{16,64}$/.test(value);
}

/** Same attempt → same key, so Stripe replays the original refund instead of making a second. */
export function refundTestIdempotencyKey(reference: string, opId: string): string {
  return `refund-test-refund:${reference}:${opId}`;
}

/**
 * The refund this attempt already created, if any. Looks it up in Stripe itself (not only our
 * own record), so it still works if the Worker lost Stripe's reply before saving anything, and
 * after Stripe's 24-hour idempotency window.
 */
async function findRefundForAttempt(
  fetcher: Fetcher,
  key: string,
  record: StripeRefundTestRecord,
  opId: string,
): Promise<StripeRefund | null> {
  const listed = await stripeTest<{ data?: StripeRefund[] }>(fetcher, key, "GET", "/refunds", {
    payment_intent: record.paymentIntentId,
    limit: 100,
  });
  return (
    (listed.data ?? []).find(
      (r) =>
        r.metadata?.refund_test_op_id === opId &&
        r.metadata?.reference === record.reference &&
        (r.payment_intent == null || r.payment_intent === record.paymentIntentId),
    ) ?? null
  );
}

async function saveRefund(
  fetcher: Fetcher,
  key: string,
  store: KVNamespace,
  record: StripeRefundTestRecord,
  refund: StripeRefund,
  opId: string,
  at: Date,
): Promise<StripeRefundTestRecord> {
  const previous = record.refunds.find((r) => r.id === refund.id);
  const withRefund: StripeRefundTestRecord = {
    ...record,
    refunds: [
      ...record.refunds.filter((r) => r.id !== refund.id),
      {
        id: refund.id,
        opId,
        amountGbp: gbp(refund.amount),
        status: refund.status,
        createdAt: previous?.createdAt ?? at.toISOString(),
      },
    ],
  };
  const after = await syncFromStripe(fetcher, key, withRefund);
  await writeRecord(store, after);
  return after;
}

async function syncFromStripe(
  fetcher: Fetcher,
  key: string,
  record: StripeRefundTestRecord,
): Promise<StripeRefundTestRecord> {
  if (!record.paymentIntentId) return record;
  const pi = await stripeTest<StripeIntent>(fetcher, key, "GET", `/payment_intents/${encodeURIComponent(record.paymentIntentId)}`, {
    expand: ["latest_charge"],
  });
  const refundedP = pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge.amount_refunded ?? 0 : 0;
  const refundedGbp = gbp(refundedP);
  const status: StripeRefundTestRecord["status"] =
    refundedP <= 0 ? "paid" : refundedP >= pi.amount ? "refunded" : "partially_refunded";
  return { ...record, refundedGbp, status };
}

export async function handleStripeRefundTestRequest(
  request: Request,
  env: StripeRefundTestEnv,
  origin: string | null,
  deps: { fetcher?: Fetcher; now?: () => Date; siteOrigin?: string } = {},
): Promise<Response> {
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? (() => new Date());
  const pathname = new URL(request.url).pathname;
  const action = pathname.replace(/\/+$/, "").split("/").pop();

  if (!ownerAuthorized(request, env)) {
    return json({ error: "Unauthorized — Refund Test is owner-only." }, 401, origin);
  }
  const key = stripeRefundTestKey(env);
  if (!key) {
    return json(
      {
        error:
          "Refund Test needs a Stripe TEST secret key (STRIPE_TEST_SECRET_KEY, starting sk_test_). No live key is ever used here.",
        environment: "stripe-test",
        configured: false,
      },
      503,
      origin,
    );
  }
  const store = env.TRACKING_STORE;
  if (!store) return json({ error: "Store is not configured." }, 503, origin);

  try {
    if (action === "list") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, origin);
      const listed = await store.list({ prefix: STRIPE_REFUND_TEST_PREFIX, limit: 50 });
      const records: StripeRefundTestRecord[] = [];
      for (const k of listed.keys) {
        const raw = await store.get(k.name);
        if (!raw) continue;
        try {
          records.push(JSON.parse(raw) as StripeRefundTestRecord);
        } catch {
          // skip unreadable test record
        }
      }
      records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json({ ok: true, environment: "stripe-test", configured: true, records }, 200, origin);
    }

    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
    const body = ((await request.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

    if (action === "checkout") {
      if (body.amount != null && Math.abs(Number(body.amount) - STRIPE_REFUND_TEST_AMOUNT_GBP) > 0.001) {
        return json({ error: "The test amount is fixed at £1.00 server-side." }, 400, origin);
      }
      const site = (deps.siteOrigin ?? "https://www.myairporttaxini.co.uk").replace(/\/+$/, "");
      const at = now();
      const reference = newReference(at);
      const session = await stripeTest<StripeSession>(
        fetcher,
        key,
        "POST",
        "/checkout/sessions",
        {
          mode: "payment",
          // Stripe-hosted page: shows Stripe's own TEST MODE banner; no live publishable key needed.
          ui_mode: "hosted",
          success_url: `${site}/owner/refund-test/?stripe_test_session={CHECKOUT_SESSION_ID}`,
          cancel_url: `${site}/owner/refund-test/?stripe_test_cancelled=1`,
          client_reference_id: reference,
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "gbp",
                unit_amount: pence(STRIPE_REFUND_TEST_AMOUNT_GBP),
                product_data: { name: "REFUND TEST (Stripe test mode, no real money)" },
              },
            },
          ],
          metadata: { refund_test: "1", environment: "stripe-test", reference },
          payment_intent_data: { metadata: { refund_test: "1", environment: "stripe-test", reference } },
        },
        `refund-test:${reference}`,
      );
      if (!isStripeTestSessionId(session.id)) throw new Error("Refused: Stripe did not return a test session.");
      const record: StripeRefundTestRecord = {
        reference,
        environment: "stripe-test",
        sessionId: session.id,
        amountGbp: STRIPE_REFUND_TEST_AMOUNT_GBP,
        status: "pending",
        refundedGbp: 0,
        refunds: [],
        createdAt: at.toISOString(),
      };
      await writeRecord(store, record);
      return json({ ok: true, environment: "stripe-test", reference, checkoutUrl: session.url }, 200, origin);
    }

    if (action === "confirm") {
      const sessionId = String(body.sessionId ?? "").trim();
      if (!isStripeTestSessionId(sessionId)) {
        return json({ error: "Only Stripe test-mode sessions can be confirmed here." }, 400, origin);
      }
      const session = await stripeTest<StripeSession>(fetcher, key, "GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`);
      const reference = session.metadata?.reference ?? "";
      if (session.metadata?.refund_test !== "1" || session.metadata?.environment !== "stripe-test") {
        return json({ error: "This session was not created by the Refund Test page." }, 400, origin);
      }
      const record = await readRecord(store, reference);
      if (!record || record.sessionId !== sessionId) {
        return json({ error: "Refund Test record not found for this session." }, 404, origin);
      }
      if (session.payment_status !== "paid") {
        return json({ ok: true, environment: "stripe-test", record, paid: false }, 200, origin);
      }
      const piId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
      const paid: StripeRefundTestRecord = {
        ...record,
        paymentIntentId: piId ?? record.paymentIntentId,
        status: record.status === "pending" ? "paid" : record.status,
        paidAt: record.paidAt ?? now().toISOString(),
      };
      const synced = await syncFromStripe(fetcher, key, paid);
      await writeRecord(store, synced);
      return json({ ok: true, environment: "stripe-test", record: synced, paid: true }, 200, origin);
    }

    if (action === "refund") {
      const reference = String(body.reference ?? "").trim();
      // One request id per refund attempt, created by the page and kept (with the payment and
      // amount) until the page sees Stripe's answer. A retry after a lost reply sends the same id.
      const opId = String(body.opId ?? "").trim();
      if (!isRefundTestOpId(opId)) {
        return json({ error: "Missing refund request id. Reload the page and try again.", refundSent: false }, 400, origin);
      }
      const record = await readRecord(store, reference);
      if (!record) return json({ error: "Refund Test record not found.", refundSent: false }, 404, origin);
      if (!record.paymentIntentId) {
        return json({ error: "This test payment has no payment record yet.", refundSent: false }, 409, origin);
      }
      const requestedPence = body.amount === null || body.amount === undefined || body.amount === "" ? null : pence(Number(body.amount));

      // 1. Has this attempt already reached Stripe? Check before any balance check, so a retry of
      //    a refund that used up the whole balance returns that refund instead of "nothing left".
      const existing = await findRefundForAttempt(fetcher, key, record, opId);
      if (existing) {
        if (requestedPence !== null && existing.amount !== requestedPence) {
          return json(
            {
              error: `This refund request was already used for £${gbp(existing.amount).toFixed(2)}. Start a separate refund for a different amount.`,
              refundSent: true,
              refundId: existing.id,
            },
            409,
            origin,
          );
        }
        const after = await saveRefund(fetcher, key, store, record, existing, opId, now());
        return json(
          { ok: true, environment: "stripe-test", record: after, refundId: existing.id, refundedGbp: gbp(existing.amount), replayed: true },
          200,
          origin,
        );
      }

      // 2. New attempt: check the amount against what is left, then ask Stripe once. The
      //    Idempotency-Key and metadata carry the same id, so a retry finds this refund.
      const synced = await syncFromStripe(fetcher, key, record);
      const check = validateStripeTestRefundAmount(synced, body.amount);
      if (!check.ok) return json({ error: check.error, record: synced, refundSent: false }, 400, origin);
      const refund = await stripeTest<StripeRefund>(
        fetcher,
        key,
        "POST",
        "/refunds",
        {
          payment_intent: record.paymentIntentId,
          amount: pence(check.amountGbp),
          metadata: { refund_test: "1", environment: "stripe-test", reference, refund_test_op_id: opId },
        },
        refundTestIdempotencyKey(reference, opId),
      );
      const after = await saveRefund(fetcher, key, store, synced, refund, opId, now());
      return json({ ok: true, environment: "stripe-test", record: after, refundId: refund.id, refundedGbp: gbp(refund.amount), replayed: false }, 200, origin);
    }

    return json({ error: "Not found" }, 404, origin);
  } catch (error) {
    return json(
      { error: error instanceof Error ? error.message : "Stripe test request failed", environment: "stripe-test" },
      502,
      origin,
    );
  }
}
