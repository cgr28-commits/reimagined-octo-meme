/**
 * The cancellation deadline of a paid booking (owner rule, 22 Dec 2026).
 *
 * It is 24 hours before the pickup that was ORIGINALLY booked. Moving a booking never extends it, so nobody
 * can reschedule to a later date and then cancel for a refund. A booking moved earlier uses the earlier
 * deadline. Once the deadline has passed the booking stays non-refundable, however often it is moved again.
 *
 * This decides whether a refund is DUE. The owner can still give one at his discretion, with a written note,
 * and a cancellation by us is still refunded in full.
 */
import { formatUkInstant, parseLondonLocalDateTime } from "./uk-time";

export const CANCELLATION_NOTICE_HOURS = 24;
const NOTICE_MS = CANCELLATION_NOTICE_HOURS * 3_600_000;

export type CancellationTermsRecord = {
  tripDate: string;
  tripTime: string;
  originalTripDate?: string;
  originalTripTime?: string;
  /** The deadline that had already passed when the booking was next moved. Never cleared. */
  nonRefundableSince?: string;
  amendmentHistory?: Array<{ before?: { tripDate?: string; tripTime?: string } }>;
  editHistory?: Array<{ field: string; previousValue: string }>;
};

/** The pickup first booked. Bookings changed before this rule existed are read from their own history. */
export function originalPickupOf(b: CancellationTermsRecord): { tripDate: string; tripTime: string } {
  const before = b.amendmentHistory?.[0]?.before;
  const firstEdit = (field: string) => b.editHistory?.find((e) => e.field === field)?.previousValue;
  return {
    tripDate: b.originalTripDate || firstEdit("tripDate") || before?.tripDate || b.tripDate,
    tripTime: b.originalTripTime || firstEdit("tripTime") || before?.tripTime || b.tripTime,
  };
}

/** The moment after which a cancellation is non-refundable. Null when the booking has no readable pickup. */
export function cancellationDeadlineOf(b: CancellationTermsRecord): Date | null {
  const original = originalPickupOf(b);
  const pickups = [original, b].map((p) => parseLondonLocalDateTime(p.tripDate ?? "", (p.tripTime ?? "").trim() || "00:00"));
  if (pickups.some((p) => !p)) return null;
  const passed = Date.parse(b.nonRefundableSince ?? "");
  return new Date(Math.min(...pickups.map((p) => p!.getTime() - NOTICE_MS), ...(Number.isFinite(passed) ? [passed] : [])));
}

/** True when a cancellation at that moment is non-refundable. Exactly 24 hours before is still in time. */
export function isPastCancellationDeadline(b: CancellationTermsRecord, at = new Date(Date.now())): boolean {
  const deadline = cancellationDeadlineOf(b);
  return !deadline || at.getTime() > deadline.getTime();
}

/** The deadline is no longer simply 24 hours before the current pickup, so it needs spelling out. */
export function cancellationDeadlineWasKept(b: CancellationTermsRecord): boolean {
  const deadline = cancellationDeadlineOf(b);
  const pickup = parseLondonLocalDateTime(b.tripDate ?? "", (b.tripTime ?? "").trim() || "00:00");
  return Boolean(deadline && pickup && deadline.getTime() !== pickup.getTime() - NOTICE_MS);
}

/**
 * Carries the terms from the stored booking onto the copy about to replace it. Used by the one function that
 * writes bookings, so every route that can move a booking is covered, and none can reset or remove the terms.
 */
export function keepCancellationTerms<T extends CancellationTermsRecord>(stored: CancellationTermsRecord | null | undefined, next: T, now = new Date(Date.now())): T {
  if (!stored?.tripDate) return next;
  const moved = stored.tripDate !== next.tripDate || (stored.tripTime ?? "").slice(0, 5) !== (next.tripTime ?? "").slice(0, 5);
  if (!moved && !stored.originalTripDate && !stored.nonRefundableSince) return next;
  const original = originalPickupOf(stored);
  const since = stored.nonRefundableSince || (moved && isPastCancellationDeadline(stored, now) ? cancellationDeadlineOf(stored)?.toISOString() : undefined);
  return {
    ...next,
    originalTripDate: original.tripDate,
    originalTripTime: original.tripTime,
    ...(since ? { nonRefundableSince: since } : {}),
  };
}

/** For the customer and the owner: where this booking stands today. */
export function cancellationStanding(b: CancellationTermsRecord, now = new Date(Date.now())) {
  const deadline = cancellationDeadlineOf(b);
  return {
    nonRefundable: isPastCancellationDeadline(b, now),
    kept: cancellationDeadlineWasKept(b),
    deadline: deadline?.toISOString() ?? null,
    deadlineLabel: deadline ? formatUkInstant(deadline.toISOString()) : "",
  };
}

/** One line for the updated confirmation, only when the deadline is not the usual one. */
export function cancellationDeadlineNote(b: CancellationTermsRecord, now = new Date(Date.now())): string {
  const s = cancellationStanding(b, now);
  if (!s.kept || !s.deadline) return "";
  return s.nonRefundable
    ? "This booking is non-refundable. Its cancellation deadline has passed, and changing the booking does not reset it."
    : `Your cancellation deadline is ${s.deadlineLabel}. Changing the booking does not extend it.`;
}
