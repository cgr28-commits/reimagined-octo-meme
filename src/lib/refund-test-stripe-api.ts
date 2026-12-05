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
  refunds: Array<{ id: string; amountGbp: number; status: string; createdAt: string }>;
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
};

async function call(ownerKey: string, action: "list" | "checkout" | "confirm" | "refund", body?: unknown): Promise<Payload> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/refund-test/stripe/${action}`, {
    method: action === "list" ? "GET" : "POST",
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
      ...(action === "list" ? {} : { "Content-Type": "application/json" }),
    },
    body: action === "list" ? undefined : JSON.stringify(body ?? {}),
    cache: "no-store",
  });
  const payload = ((await response.json().catch(() => ({}))) ?? {}) as Payload;
  if (!response.ok) {
    const error = new Error(payload.error || `Refund Test request failed (${response.status})`) as Error & {
      configured?: boolean;
    };
    error.configured = payload.configured;
    throw error;
  }
  return payload;
}

export const listStripeRefundTests = (ownerKey: string) => call(ownerKey, "list");
export const startStripeRefundTest = (ownerKey: string) => call(ownerKey, "checkout", {});
export const confirmStripeRefundTest = (ownerKey: string, sessionId: string) => call(ownerKey, "confirm", { sessionId });
export const refundStripeRefundTest = (ownerKey: string, reference: string, amount: number | null, opId: string) =>
  call(ownerKey, "refund", { reference, amount, opId });
