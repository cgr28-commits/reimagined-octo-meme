/**
 * Golf Transfers: close a cancelled golf booking everywhere, for the master booking
 * and every journey together (owner-approved golf safeguards, 6 Dec 2026).
 *
 * The cancellation itself is recorded first in the Durable Object
 * (owner_cancel_golf_booking). This step then, for each journey:
 *  - marks the booking record cancelled (master carries the refund, journeys 2+ £0),
 *    with a refund-history audit entry so Money and Paid bookings report it correctly;
 *  - closes the Owner Jobs / driver job (refundedAt + journey closed);
 *  - cancels the Google Calendar event and any Flighty event.
 * Never moves money and never calls Stripe or SumUp. Idempotent: a journey already
 * closed for this cancellation is skipped, so a retry never refunds or cancels twice.
 */

import { cancellationStatus } from "../shared/cancellation-deadline";
import { formatPaidAmount } from "../shared/booking-notifications";
import { MANUAL_PAYMENT_METHOD_LABELS, type BespokePaymentEntry, type BespokeQuoteRecord } from "../shared/bespoke-quote";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import {
  REFUND_REASON_LABELS,
  generateRefundOpId,
  nextBookingStatuses,
  roundGbp,
  type RefundAuditEntry,
} from "../shared/refund-ops";
import { removeFlightyFlightEvents } from "./flighty-calendar";
import { cancelCalendarEvents, getGoogleAccessToken, parseServiceAccountJson } from "./google-calendar";
import { golfJourneyReference } from "./golf-booking";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference, markTrackingJobRefunded } from "./tracking-store";

export type GolfCancelEnv = {
  TRACKING_STORE?: KVNamespace;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
};

export type GolfCancelResult = {
  ok: boolean;
  journeysCancelled: number;
  calendarEventsCancelled: number;
  warnings: string[];
  error?: string;
};

/** Refund-history key for this cancellation (one per journey record). */
export function golfCancelHistoryKey(requestId: string): string {
  return `golf-cancel:${requestId}`;
}

export async function closeCancelledGolfBooking(
  env: GolfCancelEnv,
  record: BespokeQuoteRecord,
  payment: BespokePaymentEntry,
): Promise<GolfCancelResult> {
  const store = env.TRACKING_STORE;
  const c = record.golfCancellation;
  if (!store || !c || !record.golf) return { ok: false, journeysCancelled: 0, calendarEventsCancelled: 0, warnings: [], error: "not_configured" };
  const key = golfCancelHistoryKey(c.requestId);
  const nowIso = new Date().toISOString();
  const warnings: string[] = [];
  let journeysCancelled = 0;
  let calendarEventsCancelled = 0;
  const isTest = record.golf.isTest === true;
  const calendarOn = !isTest && Boolean(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && env.GOOGLE_CALENDAR_ID?.trim());
  let accessToken: string | null = null;

  const refundLabel = c.refundAmountGbp > 0 ? formatPaidAmount(c.refundAmountGbp) : "Cancelled — no refund";
  const ownerNotes = [
    `Golf booking cancelled (${record.reference}).`,
    c.mode === "external_refund" && c.refundMethod
      ? `£${c.refundAmountGbp.toFixed(2)} returned by ${MANUAL_PAYMENT_METHOD_LABELS[c.refundMethod].toLowerCase()} outside the website${c.refundReference ? ` (ref ${c.refundReference})` : ""}; owner confirmed the money was returned.`
      : "No refund.",
    `Reason: ${c.note}`,
  ].join(" ");

  for (const journey of [...record.golf.journeys].sort((a, b) => a.number - b.number)) {
    const ref = golfJourneyReference(payment.paymentReference, journey.number);
    const paid: PaidBookingRecord | null = await getPaidBookingRecord(store, ref);
    if (!paid) continue; // never created (e.g. cancelled while still PAID)
    const done = (paid.refundHistory ?? []).some((h) => h.idempotencyKey === key);
    if (!done) {
      const isMaster = journey.number === 1;
      const amountPaid = isMaster ? payment.amountGbp : 0;
      const already = roundGbp(paid.amountRefunded ?? 0);
      const refundNow = isMaster ? roundGbp(Math.min(c.refundAmountGbp, Math.max(0, amountPaid - already))) : 0;
      const cumulative = roundGbp(already + refundNow);
      const statuses = nextBookingStatuses({ cancelBooking: true, amountPaid, amountRefundedAfter: cumulative });
      const entry: RefundAuditEntry = {
        id: generateRefundOpId(),
        bookingReference: ref,
        originalAmountPaid: amountPaid,
        refundAmount: refundNow,
        cumulativeRefundedAmount: cumulative,
        remainingBalance: roundGbp(Math.max(0, amountPaid - cumulative)),
        amountRetained: roundGbp(Math.max(0, amountPaid - cumulative)),
        currency: "GBP",
        fullOrPartial: refundNow <= 0 ? "none" : cumulative >= amountPaid ? "full" : "partial",
        cancelBooking: true,
        reasonCategory: "other",
        reasonLabel: REFUND_REASON_LABELS.other,
        ownerNotes,
        ownerNotesAt: nowIso,
        initiatedBy: "owner",
        within24HoursOfPickup: cancellationStatus(paid) === "non_refundable",
        requestedAt: c.recordedAt,
        // Money and refund reports date a refund by when the money was actually returned.
        completedAt: refundNow > 0 ? c.refundedAt ?? nowIso : nowIso,
        ...(refundNow > 0 ? { processorAcceptedAt: c.refundedAt ?? nowIso } : {}),
        sumUpStatus: refundNow > 0 ? "external_manual_golf" : "not_applicable",
        success: true,
        customerEmailStatus: "skipped",
        ownerEmailStatus: "skipped",
        idempotencyKey: key,
        actionKind: refundNow > 0 ? "mark_external_refund" : "cancel_no_refund",
        operationState: "completed",
        bookingStatusAfter: statuses.status,
      };
      const updated: PaidBookingRecord = {
        ...paid,
        amountRefunded: cumulative,
        operationalStatus: statuses.operationalStatus,
        paymentStatus: statuses.paymentStatus,
        status: statuses.status,
        cancelledAt: paid.cancelledAt ?? nowIso,
        ...(refundNow > 0 ? { refundedAt: paid.refundedAt ?? c.refundedAt ?? nowIso, refundAmountLabel: refundLabel } : {}),
        refundHistory: [...(paid.refundHistory ?? []), entry],
      };
      await savePaidBookingRecord(store, updated, { previousTripDate: paid.tripDate });
      if (paid.operationalStatus !== "cancelled" && updated.operationalStatus === "cancelled") {
        // Empty Run: same safety step as every other cancellation. Never blocks it.
        await import("./empty-run-dependents")
          .then(({ onEmptyRunSourceCancelled }) => onEmptyRunSourceCancelled(env as never, updated))
          .catch(() => undefined);
        // Shared reservations (Stage 2c): free the time and withdraw Smart Journey offers resting on it.
        await import("./booking-reservations-wiring")
          .then(({ bookingChanged }) => bookingChanged(env as never, paid, updated))
          .catch(() => undefined);
      }
    }
    journeysCancelled += 1;

    // Jobs: close every job for this journey (driver schedule + Owner Jobs).
    for (const job of await findTrackingJobsByPaymentReference(store, ref)) {
      if (job.refundedAt) continue;
      await markTrackingJobRefunded(store, job.token, refundLabel, { closeJourney: true, onlyThisJob: true });
    }

    // Calendar + Flighty (never for test bookings, which never wrote any).
    if (calendarOn && (paid.calendarEventIds ?? []).length > 0 && !done) {
      try {
        accessToken ??= await getGoogleAccessToken(parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!));
        const result = await cancelCalendarEvents(accessToken, env.GOOGLE_CALENDAR_ID!.trim(), paid.calendarEventIds, {
          refundNote: `Golf booking cancelled — ${record.reference}\nJourney ${journey.number} of ${record.golf.journeys.length}\n${refundLabel}`,
        });
        calendarEventsCancelled += result.cancelled;
        warnings.push(...result.errors.map((m) => `Calendar journey ${journey.number}: ${m}`));
      } catch (error) {
        warnings.push(`Calendar journey ${journey.number}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    if (!isTest) {
      await removeFlightyFlightEvents(env as never, ref).catch(() => warnings.push(`Flighty journey ${journey.number}: not removed`));
    }
  }
  return { ok: true, journeysCancelled, calendarEventsCancelled, warnings };
}
