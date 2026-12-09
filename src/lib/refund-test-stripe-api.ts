import { resolveWorkerBaseUrl } from "@/lib/worker-api";

const WORKER_BASE = resolveWorkerBaseUrl();

export type StripeRefundTestRecord = {
  reference: string;
  environment: "stripe-test";
  sessionId: string;
  paymentIntentId?: string;
  amountGbp: number;
  status: "pending" | "paid" | "partially_refunded" | "refunded";
  refundedGbp: number;
  refunds: Array<{ id: string; opId?: string; amountGbp: number; status: string; createdAt: string }>;
  createdAt: string;
  paidAt?: string;
};

type Payload = {
  ok?: boolean;
  error?: string;
  configured?: boolean;
  environment?: string;
  records?: StripeRefundTestRecord[];
  record?: StripeRefundTestRecord;
  checkoutUrl?: string | null;
  paid?: boolean;
  refundId?: string;
  refundedGbp?: number;
  replayed?: boolean;
  refundSent?: boolean;
};

export type RefundTestCallError = Error & {
  configured?: boolean;
  /** HTTP status, or undefined when no reply arrived (network error or timeout). */
  status?: number;
  /** false only when the Worker is sure nothing was sent to Stripe. */
  refundSent?: boolean;
};

const REQUEST_TIMEOUT_MS = 20_000;

async function call(ownerKey: string, action: "list" | "checkout" | "confirm" | "refund", body?: unknown): Promise<Payload> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  let payload: Payload;
  try {
    response = await fetch(`${WORKER_BASE}/paid-bookings/refund-test/stripe/${action}`, {
      method: action === "list" ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        "X-Owner-Key": ownerKey.trim(),
        ...(action === "list" ? {} : { "Content-Type": "application/json" }),
      },
      body: action === "list" ? undefined : JSON.stringify(body ?? {}),
      cache: "no-store",
      signal: controller.signal,
    });
    payload = ((await response.json().catch(() => ({}))) ?? {}) as Payload;
  } catch {
    // No reply (lost connection or timeout): the request may or may not have reached Stripe.
    const error = new Error("No reply from the server.") as RefundTestCallError;
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const error = new Error(payload.error || `Refund Test request failed (${response.status})`) as RefundTestCallError;
    error.configured = payload.configured;
    error.status = response.status;
    error.refundSent = payload.refundSent;
    throw error;
  }
  return payload;
}

export const listStripeRefundTests = (ownerKey: string) => call(ownerKey, "list");
export const startStripeRefundTest = (ownerKey: string) => call(ownerKey, "checkout", {});
export const confirmStripeRefundTest = (ownerKey: string, sessionId: string) => call(ownerKey, "confirm", { sessionId });
/** Always sends the attempt's fixed amount, so a retry repeats exactly the same request. */
export const refundStripeRefundTest = (ownerKey: string, reference: string, amountPence: number, opId: string) =>
  call(ownerKey, "refund", { reference, amount: amountPence / 100, opId });
