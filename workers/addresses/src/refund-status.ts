/**
 * Follows refunds from the ordinary Cancel / Refund form until Stripe says they succeeded or failed.
 * Reads from Stripe only: nothing here ever sends, repeats or cancels a refund.
 *
 * A refund being followed has a "refund-watch:" entry in the booking store, so the timer can find it
 * without reading every booking. Updates run inside the booking's RefundCoordinator, one at a time.
 * Refunds for unsuccessful pickups ("up-" keys) are followed by that feature and are left alone here.
 */
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { recordRefundFailedAtProcessor, type RefundEnv } from "./refund-handlers";
import { withKvRetry } from "./kv-retry";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { processorRefundStatus, refundProgressOf, refundUnconfirmed, type RefundProgress } from "../shared/refund-status";
import { isStripePaymentIntentId } from "../shared/stripe-payments";

const WATCH = "refund-watch:";
/** Stripe can fail a refund up to about 30 days after it succeeded. */
const WATCH_MS = 40 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type StripeRefund = { id: string; pence: number; status: "pending" | "succeeded" | "failed"; createdMs: number; reason: string };

/** Every refund on this payment, as Stripe has it now. Null when Stripe can't be asked. */
export async function listStripeRefunds(record: Pick<PaidBookingRecord, "transactionId">, secretKey: string | undefined): Promise<StripeRefund[] | null> {
  if (!secretKey?.trim() || !isStripePaymentIntentId(record.transactionId)) return null;
  const response = await fetch(`https://api.stripe.com/v1/refunds?payment_intent=${encodeURIComponent(record.transactionId!)}&limit=100`, { headers: { Authorization: `Bearer ${secretKey.trim()}` } });
  if (!response.ok) return null;
  const { data } = (await response.json()) as { data?: Array<{ id: string; amount: number; status: string | null; created: number; failure_reason?: string }> };
  return (data ?? []).map((r) => ({ id: r.id, pence: r.amount, status: processorRefundStatus(r.status), createdMs: r.created * 1000, reason: (r.failure_reason ?? "").replace(/_/g, " ").replace("canceled", "cancelled") }));
}

const followed = (e: { idempotencyKey: string; processorStatus?: string }) => Boolean(e.processorStatus) && !e.idempotencyKey.startsWith("up-");

/** Before anything else, so a refund is followed even if the first check with Stripe fails. */
export async function startWatchingRefunds(env: RefundEnv, paymentReference: string): Promise<void> {
  await withKvRetry(() => env.TRACKING_STORE!.put(`${WATCH}${paymentReference}`, "1", { metadata: { next: new Date().toISOString() }, expirationTtl: (WATCH_MS + 5 * DAY_MS) / 1000 }));
}

/** Puts the booking on the timer's list, or takes it off when there is nothing left to follow. */
export async function watchRefunds(store: KVNamespace, record: PaidBookingRecord, now: Date): Promise<void> {
  const mine = (record.refundHistory ?? []).filter(followed);
  const open = mine.some(refundUnconfirmed);
  const last = Math.max(0, ...mine.filter((e) => e.processorStatus === "succeeded").map((e) => Date.parse(e.requestedAt)));
  if (!open && now.getTime() - last > WATCH_MS) return store.delete(`${WATCH}${record.paymentReference}`);
  const next = new Date(now.getTime() + (open ? 0 : DAY_MS)).toISOString();
  await withKvRetry(() => store.put(`${WATCH}${record.paymentReference}`, "1", { metadata: { next }, expirationTtl: (WATCH_MS + 5 * DAY_MS) / 1000 }));
}

/**
 * Brings one booking into line with Stripe. Safe to repeat, and safe if updates arrive late or twice:
 * a refund is matched by Stripe's own number, and a failure is taken off the total once.
 * Call only from the booking's RefundCoordinator.
 */
export async function refreshBookingRefunds(
  env: RefundEnv & { STRIPE_SECRET_KEY?: string },
  paymentReference: string,
  now = new Date(),
): Promise<{ progress: RefundProgress; newlyFailed: Array<{ refundId: string; amountGbp: number; reason: string }>; record: PaidBookingRecord } | null> {
  if (!env.TRACKING_STORE) return null;
  const record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!record) return null;
  const history = record.refundHistory ?? [];
  if (!history.some((e) => followed(e) && e.processorStatus !== "failed")) return { progress: refundProgressOf(record), newlyFailed: [], record };
  const refunds = await listStripeRefunds(record, env.STRIPE_SECRET_KEY).catch(() => null);
  if (!refunds) return { progress: refundProgressOf(record), newlyFailed: [], record };

  const taken = new Set([...history.map((e) => e.processorRefundId), ...(record.refundsFailedAtProcessor ?? []).map((f) => f.id)].filter(Boolean) as string[]);
  const changes = new Map<string, { processorRefundId?: string; processorStatus: "pending" | "succeeded" | "failed"; processorStatusAt: string; processorFailureReason?: string }>();
  for (const e of history) {
    if (!followed(e) || e.processorStatus === "failed") continue;
    let found = refunds.find((r) => r.id === e.processorRefundId);
    if (!e.processorRefundId) {
      // First look: the unclaimed refund for this amount made closest to when ours was accepted.
      const at = Date.parse(e.processorAcceptedAt ?? e.requestedAt);
      found = refunds.filter((r) => !taken.has(r.id) && r.pence === Math.round(e.refundAmount * 100) && Math.abs(r.createdMs - at) < 10 * 60_000).sort((a, b) => Math.abs(a.createdMs - at) - Math.abs(b.createdMs - at))[0];
      if (found) taken.add(found.id);
    }
    if (!found) continue; // Not seen yet: stays "not confirmed".
    if (found.status === e.processorStatus && e.processorRefundId) continue;
    changes.set(e.id, { processorRefundId: found.id, processorStatus: found.status, processorStatusAt: now.toISOString(), ...(found.reason ? { processorFailureReason: found.reason } : {}) });
  }
  let updated = record;
  if (changes.size) {
    updated = { ...record, refundHistory: history.map((e) => (changes.has(e.id) ? { ...e, ...changes.get(e.id)! } : e)) };
    await withKvRetry(() => savePaidBookingRecord(env.TRACKING_STORE!, updated, { previousTripDate: record.tripDate, previousReturnDate: record.returnDate }));
  }
  const newlyFailed: Array<{ refundId: string; amountGbp: number; reason: string }> = [];
  for (const [auditId, c] of changes) {
    if (c.processorStatus !== "failed") continue;
    const entry = history.find((e) => e.id === auditId)!;
    updated = (await recordRefundFailedAtProcessor(env, paymentReference, { refundId: c.processorRefundId!, amount: entry.refundAmount, reason: c.processorFailureReason ?? "", idempotencyKey: entry.idempotencyKey, at: now.toISOString() })) ?? updated;
    newlyFailed.push({ refundId: c.processorRefundId!, amountGbp: entry.refundAmount, reason: c.processorFailureReason ?? "" });
  }
  await watchRefunds(env.TRACKING_STORE, updated, now);
  return { progress: refundProgressOf(updated), newlyFailed, record: updated };
}

/** Asks the booking's coordinator to check with Stripe. Null when it can't be done just now. */
export async function requestRefundRefresh(env: RefundEnv, paymentReference: string): Promise<{ progress: RefundProgress; amountRefunded: number; status?: string; paymentStatus?: string } | null> {
  if (!env.REFUND_COORDINATOR) return null;
  const stub = env.REFUND_COORDINATOR.get(env.REFUND_COORDINATOR.idFromName(paymentReference.trim().toLowerCase()));
  const response = await stub.fetch(new Request("https://refund-coordinator/refresh", { method: "POST", body: JSON.stringify({ paymentReference }) }));
  return response.ok ? await response.json() : null;
}

/** Run by the cron. Unfinished refunds each time; successful ones once a day while Stripe could still fail them. */
export async function refreshWatchedRefunds(env: RefundEnv, now = new Date()): Promise<number> {
  if (!env.TRACKING_STORE) return 0;
  const { keys } = await env.TRACKING_STORE.list<{ next?: string }>({ prefix: WATCH, limit: 1000 });
  const due = keys.filter((k) => (k.metadata?.next ?? "") <= now.toISOString()).sort((a, b) => (a.metadata?.next ?? "").localeCompare(b.metadata?.next ?? "")).slice(0, 15);
  for (const k of due) await requestRefundRefresh(env, k.name.slice(WATCH.length)).catch((error) => console.error("refund status check failed", error instanceof Error ? error.message : error));
  return due.length;
}
