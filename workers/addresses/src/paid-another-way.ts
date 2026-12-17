/**
 * Records that the owner has already paid a customer outside Stripe, after Stripe failed the refund.
 * Nothing in this file can send money: it has no payment or email calls. The original failed refund is kept.
 * Runs inside the booking's RefundCoordinator, so two taps, two screens or a refund can't overlap with it.
 */
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { amountPaidOf, amountRefundedOf, type RefundEnv } from "./refund-handlers";
import { withKvRetry } from "./kv-retry";
import { owedAfterFailures, type PaidAnotherWay, type PaidAnotherWayInput } from "../shared/paid-another-way";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { nextBookingStatuses, resolveOperationalStatus, roundGbp } from "../shared/refund-ops";
import { keepUnsuccessfulPickup } from "../shared/unsuccessful-pickup";

export type PaidAnotherWayResult = { ok: true; entry: PaidAnotherWay; alreadyRecorded: boolean; amountRefunded: number } | { ok: false; status: number; error: string };
const pounds = (n: number) => `£${n.toFixed(2)}`;
type Saved = PaidAnotherWay & { idempotencyKey: string };

/** Adds entries the booking doesn't have yet, raising its refunded total by each one once. */
function withEntries(record: PaidBookingRecord, saved: Saved[]): PaidBookingRecord {
  const missing = saved.filter((s) => !record.refundsPaidAnotherWay?.some((p) => p.id === s.id));
  if (!missing.length) return record;
  const total = roundGbp(amountRefundedOf(record) + missing.reduce((n, m) => n + m.amount, 0));
  const cancelled = resolveOperationalStatus(record) === "cancelled";
  const statuses = nextBookingStatuses({ cancelBooking: cancelled, previouslyCancelled: cancelled, amountPaid: amountPaidOf(record), amountRefundedAfter: total });
  return {
    ...record, amountRefunded: total, paymentStatus: statuses.paymentStatus, status: statuses.status, refundedAt: record.refundedAt ?? missing[0].recordedAt,
    refundsPaidAnotherWay: [...(record.refundsPaidAnotherWay ?? []), ...missing.map(({ idempotencyKey: _key, ...entry }) => entry)],
  };
}

/** `saved` is the coordinator's own list, which is always up to date even when the booking store is a minute behind. */
export async function recordPaidAnotherWay(env: RefundEnv, input: Omit<PaidAnotherWayInput, "confirmOwnerKey">, saved: Saved[], keep: (next: Saved[]) => Promise<void>, now = new Date()): Promise<PaidAnotherWayResult> {
  const stored = env.TRACKING_STORE ? await getPaidBookingRecord(env.TRACKING_STORE, input.paymentReference) : null;
  if (!stored) return { ok: false, status: 404, error: "Booking not found." };
  const record = withEntries(stored, saved);
  const save = async (next: PaidBookingRecord) => {
    if (next !== stored) await withKvRetry(() => savePaidBookingRecord(env.TRACKING_STORE!, keepUnsuccessfulPickup(next, stored), { previousTripDate: stored.tripDate, previousReturnDate: stored.returnDate }));
  };
  const repeat = saved.find((s) => s.idempotencyKey === input.idempotencyKey);
  if (repeat) {
    await save(record);
    return { ok: true, entry: repeat, alreadyRecorded: true, amountRefunded: amountRefundedOf(record) };
  }
  const failure = owedAfterFailures(record).find((f) => f.refundId === input.failedRefundId);
  if (!failure) return { ok: false, status: 409, error: "Stripe hasn't confirmed that this refund failed, so there is nothing to record. If it only just failed, wait two minutes and try again." };
  if (failure.owedGbp <= 0) return { ok: false, status: 409, error: "This failed refund has already been made good in full." };
  if (input.amount > failure.owedGbp + 0.001) return { ok: false, status: 400, error: `Only ${pounds(failure.owedGbp)} of this failed refund is left to record.` };
  const left = roundGbp(amountPaidOf(record) - amountRefundedOf(record));
  if (input.amount > left + 0.001) return { ok: false, status: 409, error: `The customer paid ${pounds(amountPaidOf(record))} and ${pounds(amountRefundedOf(record))} has gone back, so only ${pounds(Math.max(0, left))} can be recorded.` };
  if (record.createdAt && input.paidOn < record.createdAt.slice(0, 10)) return { ok: false, status: 400, error: "That date is before the booking was made." };
  const entry: Saved = { id: `paw_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`, failedRefundId: input.failedRefundId, amount: input.amount, paidOn: input.paidOn, method: input.method, reference: input.reference, recordedBy: input.recordedBy, recordedAt: now.toISOString(), idempotencyKey: input.idempotencyKey };
  // Kept first: if saving the booking fails, the same tap finishes the job instead of recording it twice.
  await keep([...saved, entry]);
  const next = withEntries(record, [...saved, entry]);
  await save(next);
  return { ok: true, entry, alreadyRecorded: false, amountRefunded: amountRefundedOf(next) };
}
