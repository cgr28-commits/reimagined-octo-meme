/**
 * Concerts & Events: when the MAIN (master) event booking is cancelled, close its other journey
 * jobs with it (see event-journeys.ts for the master + journey-job model).
 *
 * Kept apart from event-journeys.ts so the refund handlers can use it without a circular import.
 * Never moves money and never calls Stripe: the payment and any refund live on the master only.
 */

import { cancellationStatus } from "../shared/cancellation-deadline";
import { eventJourneyReference } from "../shared/event-journeys";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import {
  REFUND_REASON_LABELS,
  generateRefundOpId,
  nextBookingStatuses,
  type RefundAuditEntry,
} from "../shared/refund-ops";
import { cancelCalendarEvents, getGoogleAccessToken, parseServiceAccountJson } from "./google-calendar";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference, markTrackingJobRefunded } from "./tracking-store";

export type EventJourneyCloseEnv = {
  TRACKING_STORE?: KVNamespace;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
};

export type EventJourneyCloseResult = { journeysClosed: number; calendarEventsCancelled: number; warnings: string[] };

/** A journey job (2+) of a multi-journey event booking: never refunded or cancelled on its own. */
export function isEventJourneyChild(record: Pick<PaidBookingRecord, "eventMasterPaymentReference">): boolean {
  return Boolean(record.eventMasterPaymentReference);
}

/**
 * Trip label for the customer's cancellation email. The main booking of a multi-journey event
 * booking is labelled "journey 1 of 2"; when the whole booking is cancelled the email must say
 * that every journey is cancelled. Any other booking keeps its label unchanged.
 */
export function eventBookingCancelLabel(record: Pick<PaidBookingRecord, "tripLabel" | "eventJourneyCount" | "eventMasterPaymentReference">): string {
  const count = record.eventJourneyCount ?? 0;
  if (count < 2 || isEventJourneyChild(record)) return record.tripLabel;
  const base = record.tripLabel.replace(/ — journey \d+ of \d+ \([^)]*\)$/, "");
  return `${base} — all ${count} journeys (outbound and return)`;
}

/**
 * Called after the MASTER event booking has been cancelled through the normal refund flow.
 * Closes journeys 2+ (record, driver job, calendar entry). Never moves money: the payment and
 * any refund live on the master only. Idempotent: a journey already closed is skipped.
 */
export async function closeCancelledEventJourneys(
  env: EventJourneyCloseEnv,
  master: PaidBookingRecord,
  input: { auditId: string; label: string },
): Promise<EventJourneyCloseResult> {
  const result: EventJourneyCloseResult = { journeysClosed: 0, calendarEventsCancelled: 0, warnings: [] };
  const store = env.TRACKING_STORE;
  const count = master.eventJourneyCount ?? 0;
  if (!store || count < 2 || isEventJourneyChild(master)) return result;
  const key = `event-cancel:${input.auditId}`;
  const nowIso = new Date().toISOString();
  const masterLabel = master.customerReference || master.paymentReference;
  const calendarOn = Boolean(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && env.GOOGLE_CALENDAR_ID?.trim());
  let accessToken: string | null = null;

  for (let number = 2; number <= count; number++) {
    const ref = eventJourneyReference(master.paymentReference, number);
    const paid = await getPaidBookingRecord(store, ref);
    if (!paid) continue; // never created
    if (paid.eventMasterPaymentReference !== master.paymentReference) {
      result.warnings.push(`Journey ${number}: record does not belong to this booking — left untouched.`);
      continue;
    }
    const done = paid.operationalStatus === "cancelled" || (paid.refundHistory ?? []).some((h) => h.idempotencyKey === key);
    if (!done) {
      const statuses = nextBookingStatuses({ cancelBooking: true, amountPaid: 0, amountRefundedAfter: 0 });
      const entry: RefundAuditEntry = {
        id: generateRefundOpId(),
        bookingReference: ref,
        originalAmountPaid: 0,
        refundAmount: 0,
        cumulativeRefundedAmount: 0,
        remainingBalance: 0,
        amountRetained: 0,
        currency: "GBP",
        fullOrPartial: "none",
        cancelBooking: true,
        reasonCategory: "other",
        reasonLabel: REFUND_REASON_LABELS.other,
        ownerNotes: `Closed with the main booking ${masterLabel} (${input.label}). No money is held on this journey.`,
        ownerNotesAt: nowIso,
        initiatedBy: "owner",
        within24HoursOfPickup: cancellationStatus(paid) === "non_refundable",
        requestedAt: nowIso,
        completedAt: nowIso,
        sumUpStatus: "not_applicable",
        success: true,
        customerEmailStatus: "skipped",
        ownerEmailStatus: "skipped",
        idempotencyKey: key,
        actionKind: "cancel_no_refund",
        operationState: "completed",
        bookingStatusAfter: statuses.status,
      };
      const closed: PaidBookingRecord = {
        ...paid,
        operationalStatus: statuses.operationalStatus,
        paymentStatus: statuses.paymentStatus,
        status: statuses.status,
        cancelledAt: paid.cancelledAt ?? nowIso,
        refundHistory: [...(paid.refundHistory ?? []), entry],
      };
      await savePaidBookingRecord(store, closed, { previousTripDate: paid.tripDate });
      if (paid.operationalStatus !== "cancelled" && closed.operationalStatus === "cancelled") {
        // Empty Run: same safety step as every other cancellation. Never blocks it.
        await import("./empty-run-dependents")
          .then(({ onEmptyRunSourceCancelled }) => onEmptyRunSourceCancelled(env as never, closed))
          .catch(() => undefined);
        // Shared reservations (Stage 2c): free the time and withdraw Smart Journey offers resting on it.
        await import("./booking-reservations-wiring")
          .then(({ bookingChanged }) => bookingChanged(env as never, paid, closed))
          .catch(() => undefined);
      }
      result.journeysClosed += 1;
    }

    // Driver job: closed for this journey only.
    for (const job of await findTrackingJobsByPaymentReference(store, ref)) {
      if (job.refundedAt) continue;
      await markTrackingJobRefunded(store, job.token, "Cancelled", { closeJourney: true, onlyThisJob: true });
    }

    if (calendarOn && (paid.calendarEventIds ?? []).length > 0 && !done) {
      try {
        accessToken ??= await getGoogleAccessToken(parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!));
        const cancelled = await cancelCalendarEvents(accessToken, env.GOOGLE_CALENDAR_ID!.trim(), paid.calendarEventIds, {
          refundNote: `Event booking cancelled — ${masterLabel}\nJourney ${number} of ${count}\n${input.label}`,
        });
        result.calendarEventsCancelled += cancelled.cancelled;
        result.warnings.push(...cancelled.errors.map((m) => `Calendar journey ${number}: ${m}`));
      } catch (error) {
        result.warnings.push(`Calendar journey ${number}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
  }
  return result;
}
