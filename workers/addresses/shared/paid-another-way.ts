/**
 * "Paid another way": after Stripe has failed a refund, the owner records that they have already paid the
 * customer outside Stripe. A record only. It never sends money and never contacts Stripe or the customer.
 */
import type { PaidBookingRecord } from "./paid-booking-record";

export const PAID_ANOTHER_WAY_METHODS = ["bank_transfer", "cash", "other"] as const;
export type PaidAnotherWayMethod = (typeof PAID_ANOTHER_WAY_METHODS)[number];
export const PAID_ANOTHER_WAY_LABELS: Record<PaidAnotherWayMethod, string> = { bank_transfer: "Bank transfer", cash: "Cash", other: "Another way" };

export type PaidAnotherWay = {
  id: string;
  /** Stripe's number for the refund that failed. */
  failedRefundId: string;
  amount: number;
  /** UK date the owner paid it, YYYY-MM-DD. */
  paidOn: string;
  method: PaidAnotherWayMethod;
  /** The owner's own reference or note. Never account details. */
  reference: string;
  recordedBy: string;
  recordedAt: string;
};
export type PaidAnotherWayInput = { paymentReference: string; failedRefundId: string; amount: number; paidOn: string; method: PaidAnotherWayMethod; reference: string; recordedBy: string; confirmed: boolean; confirmOwnerKey: string; idempotencyKey: string };

type Money = Pick<PaidBookingRecord, "refundsFailedAtProcessor" | "refundsPaidAnotherWay" | "refundHistory">;
const pence = (n: number) => Math.round(n * 100);

export function paidAnotherWayTotal(record: Pick<PaidBookingRecord, "refundsPaidAnotherWay">): number {
  return (record.refundsPaidAnotherWay ?? []).reduce((n, p) => n + pence(p.amount), 0) / 100;
}

/**
 * What the customer is still owed for each failed refund: less what was recorded here, and less any refund
 * Stripe accepted after the failure (a retry), so the same money is never recorded twice.
 */
export function owedAfterFailures(record: Money): Array<{ refundId: string; failedGbp: number; owedGbp: number; at: string }> {
  const failed = [...(record.refundsFailedAtProcessor ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  let resent = failed.length ? (record.refundHistory ?? []).filter((e) => (e.processorAcceptedAt || e.success) && !e.processorFailedAt && e.refundAmount > 0 && e.requestedAt > failed[0].at).reduce((n, e) => n + pence(e.refundAmount), 0) : 0;
  return failed.map((f) => {
    let owed = pence(f.amount) - (record.refundsPaidAnotherWay ?? []).filter((p) => p.failedRefundId === f.id).reduce((n, p) => n + pence(p.amount), 0);
    const used = Math.min(Math.max(0, owed), resent);
    owed -= used; resent -= used;
    return { refundId: f.id, failedGbp: f.amount, owedGbp: Math.max(0, owed) / 100, at: f.at };
  });
}

/** Everything except the booking's own limits, which are checked where the booking can't change underneath. */
export function checkPaidAnotherWay(body: Record<string, unknown>, todayUk: string): { ok: true; input: Omit<PaidAnotherWayInput, "confirmOwnerKey"> } | { ok: false; error: string; field: string } {
  const text = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  const bad = (field: string, error: string) => ({ ok: false as const, field, error });
  const amount = typeof body.amount === "number" ? body.amount : Number.NaN;
  const paidOn = text(body.paidOn, 10);
  const method = text(body.method, 20) as PaidAnotherWayMethod;
  const reference = text(body.reference, 120);
  const recordedBy = text(body.recordedBy, 80);
  const idempotencyKey = text(body.idempotencyKey, 80);
  if (!text(body.paymentReference, 120) || !text(body.failedRefundId, 80)) return bad("failedRefundId", "Choose the failed refund this payment was for.");
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) return bad("amount", "Enter the amount you paid, in pounds and pence.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(Date.parse(paidOn))) return bad("paidOn", "Enter the date you paid it.");
  if (paidOn > todayUk) return bad("paidOn", "That date is in the future. Record the payment once you have made it.");
  if (!PAID_ANOTHER_WAY_METHODS.includes(method)) return bad("method", "Choose how you paid.");
  if (method === "other" && reference.length < 3) return bad("reference", "Say how you paid.");
  if (/(?:\d[ -]?){8,}/.test(reference)) return bad("reference", "Leave out account and card numbers.");
  if (recordedBy.length < 2) return bad("recordedBy", "Enter your name.");
  if (body.confirmed !== true) return bad("confirmed", "Tick to confirm you have already paid this.");
  if (!/^[A-Za-z0-9-]{8,80}$/.test(idempotencyKey)) return bad("idempotencyKey", "Please reload the page and try again.");
  return { ok: true, input: { paymentReference: text(body.paymentReference, 120), failedRefundId: text(body.failedRefundId, 80), amount: Math.round(amount * 100) / 100, paidOn, method, reference, recordedBy, confirmed: true, idempotencyKey } };
}
