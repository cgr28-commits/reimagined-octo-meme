/**
 * Refund status as Stripe reports it, for refunds sent from the ordinary Cancel / Refund form.
 * Stripe "accepting" a refund is not the same as the customer getting it: Revolut Pay refunds start as
 * pending, and any refund can fail days later. Refunds recorded before this existed carry no status and
 * are shown as they always were.
 */
import type { PaidBookingRecord } from "./paid-booking-record";
import { owedAfterFailures, type PaidAnotherWay } from "./paid-another-way";
import type { RefundAuditEntry } from "./refund-ops";

export type ProcessorRefundStatus = "unknown" | "pending" | "succeeded" | "failed";
export type RefundProgressState = "none" | "pending" | "unconfirmed" | "successful" | "failed" | "paid_another_way";
export type RefundProgress = {
  /** About the newest refund that Stripe was asked to send. */
  state: RefundProgressState;
  /** Accepted by Stripe but not confirmed. Included in amountRefunded, so it can't be sent twice. */
  pendingGbp: number;
  /** Refunds that did not reach the customer. Already taken off amountRefunded. */
  failed: Array<{ auditId: string; amountGbp: number; at: string; reason: string; refundId: string; /** Still to be made good, by a retry or another way. */ owedGbp: number }>;
  paidAnotherWay: PaidAnotherWay[];
};
type Tracked = Pick<RefundAuditEntry, "id" | "refundAmount" | "processorStatus" | "processorStatusAt" | "processorFailedAt" | "processorFailureReason" | "requestedAt" | "processorRefundId" | "processorAcceptedAt" | "success">;

/** Stripe's words, reduced to ours. Anything that isn't definitely finished is still pending. */
export function processorRefundStatus(stripeStatus: string | null | undefined): Exclude<ProcessorRefundStatus, "unknown"> {
  if (stripeStatus === "succeeded") return "succeeded";
  return stripeStatus === "failed" || stripeStatus === "canceled" ? "failed" : "pending";
}

export const refundUnconfirmed = (e: Pick<RefundAuditEntry, "processorStatus">) => e.processorStatus === "pending" || e.processorStatus === "unknown";

export function refundProgressOf(record: { refundHistory?: Tracked[]; refundsFailedAtProcessor?: PaidBookingRecord["refundsFailedAtProcessor"]; refundsPaidAnotherWay?: PaidAnotherWay[] }): RefundProgress {
  const owed = new Map(owedAfterFailures(record as never).map((f) => [f.refundId, f.owedGbp]));
  const tracked = (record.refundHistory ?? []).filter((e) => e.processorStatus);
  const newest = [...tracked].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0];
  const pendingGbp = Math.round(tracked.filter(refundUnconfirmed).reduce((n, e) => n + e.refundAmount, 0) * 100) / 100;
  const state: RefundProgressState = !newest ? "none" : tracked.some((e) => e.processorStatus === "unknown") ? "unconfirmed" : pendingGbp > 0 ? "pending" : newest.processorStatus === "failed" ? (record.refundsPaidAnotherWay?.length && ![...owed.values()].some((n) => n > 0) ? "paid_another_way" : "failed") : "successful";
  return {
    state, pendingGbp,
    failed: tracked.filter((e) => e.processorStatus === "failed").map((e) => ({ auditId: e.id, amountGbp: e.refundAmount, at: e.processorFailedAt ?? e.processorStatusAt ?? e.requestedAt, reason: e.processorFailureReason ?? "", refundId: e.processorRefundId ?? "", owedGbp: owed.get(e.processorRefundId ?? "") ?? 0 })),
    paidAnotherWay: record.refundsPaidAnotherWay ?? [],
  };
}

/** Short label for a booking card, or "" when the usual payment label is right. */
export function refundProgressLabel(p: RefundProgress | undefined): string {
  if (!p) return "";
  if (p.state === "pending") return "Refund pending";
  if (p.state === "unconfirmed") return "Refund not confirmed";
  if (p.state === "failed") return "Refund failed";
  if (p.state === "paid_another_way") return "Refunded another way";
  return "";
}
