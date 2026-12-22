import { withMovedBookingWording } from "../shared/moved-booking-cancellation-email";
import { cancellationDeadlineWasKept, cancellationStanding, cancellationStatus } from "../shared/cancellation-deadline";
import { returnLegFieldsIfMissing, routeFieldsForUnmeasuredBooking } from "./route-remeasure";
import { parseJourneyDurationMinutes } from "../shared/smart-conflict";
import { noteIncidentPaidAnotherWay } from "./unsuccessful-pickups";
import type { PaidAnotherWayResult } from "./paid-another-way";
import { refundProgressOf } from "../shared/refund-status";
import { londonYmd } from "../shared/personal-quote";
import { checkPaidAnotherWay, paidAnotherWayTotal } from "../shared/paid-another-way";
import { readSmartJourneyFields } from "../shared/smart-journey-booking";
import { removeFlightyFlightEvents } from "./flighty-calendar";
/**
 * Paid booking refund / cancellation — extends the existing SumUp refund pipeline.
 * Supports full/partial refunds, cancel-without-refund, and refund-without-cancel.
 *
 * Money-moving work must be routed through RefundCoordinator (Durable Object).
 * The DO atomically reserves operation state; SumUp/email/calendar run outside
 * blockConcurrencyWhile. No KV refund locks.
 */

import { refundPaidCardBalanceBeforeCancel } from "./card-balance";
import {
  buildOwnerRefundConfirmationEmail,
  buildCustomerCancellationEmails,
  formatPaidAmount,
  type PaidBookingDetails,
} from "../shared/booking-notifications";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import {
  grossAmountCollectedOf,
  netAmountRetainedOf,
  separatelyRefundedExtraPaymentsGbp,
  journeyFareOf,
} from "../shared/paid-booking-record";
import { normalizeCustomerBookingReference } from "../shared/customer-booking-reference";
import {
  applyProcessorAuthoritativeRefund,
  cappedRefundAmount,
  canMarkExternalRefund,
  EXTERNAL_REFUND_OWNER_NOTES,
  generateRefundOpId,
  normalizeCancellationReceivedAt,
  nextBookingStatuses,
  ownerNotesRequired,
  parseMoneyLabelToNumber,
  remainingRefundableBalance,
  resolveOperationalStatus,
  resolvePaymentStatusFromRecord,
  resolveRefundAmountForAction,
  roundGbp,
  REFUND_REASON_LABELS,
  type RefundActionKind,
  type RefundAuditEntry,
  type RefundReasonCategory,
  REFUND_REASON_CATEGORIES,
} from "../shared/refund-ops";
import { shouldMarkTrackingJobsOnRefundSideEffects } from "../shared/refund-tracking-side-effects";
import { reinstatePromoForCancelledBooking } from "./promo-checkout";
import {
  assertLegCancelTarget,
  bothReturnLegsCancelled,
  calendarEventMatchesTrackingJob,
  isJourneyCancelLeg,
  nextCancelledLegs,
  otherCalendarEventIds,
  pickStoredCalendarEventIdForLeg,
  tokensSafeForSingleLegCancel,
  type JourneyCancelLeg,
} from "../shared/refund-leg-cancel";
import {
  getSumUpCheckout,
  getSuccessfulTransactionId,
  getSumUpTransactionDetails,
  resolveSumUpTransactionForRefund,
  refundSumUpTransaction,
} from "../shared/sumup-checkout";
import {
  cancelCalendarEvents,
  getCalendarEvent,
  getGoogleAccessToken,
  parseServiceAccountJson,
} from "./google-calendar";
import {
  getPaidBookingRecord,
  paidBookingStoreConfigured,
  savePaidBookingRecord,
  claimUniqueCustomerBookingReference,
  ensureManageBookingToken,
} from "./paid-booking-store";
import {
  findTrackingJobByPaymentReference,
  findTrackingJobsByPaymentReference,
  getTrackingJob,
  markTrackingJobRefunded,
  trackingStoreConfigured,
} from "./tracking-store";
import {
  trySendBrandedCustomerEmail,
  trySendOwnerOperationalEmail,
  type WorkerEmailEnv,
} from "./worker-email";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { closeCancelledEventJourneys, eventBookingCancelLabel, isEventJourneyChild } from "./event-journey-cancel";
import { buildCancellationRefundBrandedEmail, CANCELLATION_EMAIL_TYPE, REFUND_EMAIL_TYPE } from "../shared/cancellation-emails-branded";
import { routeToEmailCentre, type EmailCentreEnv } from "./email-centre";
import { sendJourneyEmailViaCentre } from "./journey-email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { readEmptyRunBookingFields } from "../shared/empty-run-record";
import { keepUnsuccessfulPickup, legWasUnsuccessful, type UnsuccessfulPickupMarker } from "../shared/unsuccessful-pickup";
import { isStripePaymentIntentId } from "../shared/stripe-payments";
import { requestRefundRefresh, startWatchingRefunds } from "./refund-status";
import type { RefundProgress } from "../shared/refund-status";
import { withKvRetry } from "./kv-retry";

/** Cancellation / refund confirmation via the Email Centre: no time limit (the customer must get it). */
function sendRefundEmailViaCentre(
  env: Parameters<typeof emailCentreDeps>[0],
  input: { type: string; sendKey: string; to: string; toName?: string; ref?: string; email: ReturnType<typeof buildCancellationRefundBrandedEmail> },
) {
  return sendJourneyEmailViaCentre(env, emailCentreDeps(env), {
    type: input.type,
    sendKey: input.sendKey,
    to: input.to,
    ...(input.toName ? { toName: input.toName } : {}),
    ...(input.ref ? { ref: input.ref } : {}),
    email: input.email,
  });
}

/** A customer refund email, built at refund time; sent at once, or held until Stripe confirms the refund. */
export type HeldRefundEmail =
  | { via: "centre"; type: string; sendKey: string; to: string; toName?: string; ref?: string; email: ReturnType<typeof buildCancellationRefundBrandedEmail> }
  | { via: "direct"; to: string; toName?: string; subject: string; body: string; htmlBody?: string };
const HELD_EMAIL_TTL_S = 45 * 24 * 60 * 60;
export const heldRefundEmailKey = (paymentReference: string, auditId: string) => `refund-held-email:${paymentReference}:${auditId}`;

function sendHeldRefundEmail(env: RefundEnv, held: HeldRefundEmail) {
  return held.via === "centre"
    ? sendRefundEmailViaCentre(env, { type: held.type, sendKey: held.sendKey, to: held.to, ...(held.toName ? { toName: held.toName } : {}), ...(held.ref ? { ref: held.ref } : {}), email: held.email })
    : trySendBrandedCustomerEmail(env, { to: held.to, ...(held.toName ? { toName: held.toName } : {}), subject: held.subject, body: held.body, htmlBody: held.htmlBody });
}

/**
 * Called by the status follower (inside the booking's RefundCoordinator, one at a time) for a refund
 * whose customer email is waiting for Stripe. Succeeded: the held email is sent once. Failed: it is
 * dropped (the owner is told about the failure separately). Returns the new email status, or null
 * when nothing changed.
 */
export async function releaseHeldRefundEmail(
  env: RefundEnv,
  paymentReference: string,
  auditId: string,
  outcome: "succeeded" | "failed",
): Promise<RefundAuditEntry["customerEmailStatus"] | null> {
  if (!env.TRACKING_STORE) return null;
  const key = heldRefundEmailKey(paymentReference, auditId);
  const held = (await env.TRACKING_STORE.get(key, "json").catch(() => null)) as HeldRefundEmail | null;
  let status: RefundAuditEntry["customerEmailStatus"];
  if (outcome === "failed" || !held) {
    status = "skipped";
  } else {
    const result = await sendHeldRefundEmail(env, held);
    status = result.sent ? "sent" : "held" in result && result.held ? "pending" : "failed";
    if (status === "failed") {
      // Nobody is watching at this moment, so the owner is told (as the form would have told him).
      console.error("held refund email not sent", paymentReference, auditId, "error" in result ? result.error : "");
      await trySendOwnerOperationalEmail(env, {
        to: "bookings@myairporttaxini.co.uk",
        subject: `Refund email not sent: ${paymentReference}`,
        body:
          `Stripe has confirmed this refund, but the confirmation email to the customer could not be sent.\n` +
          `Booking: ${paymentReference}\nThe refund itself is complete. Send the customer a note yourself if needed.`,
      }).catch(() => undefined);
    }
  }
  // One attempt only, recorded below: a repeat call finds nothing to send.
  await env.TRACKING_STORE.delete(key).catch(() => undefined);
  const record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (record) {
    const updated = patchAuditEntry(record, auditId, { customerEmailStatus: status, customerEmailStatusAt: new Date().toISOString() });
    await withKvRetry(() => savePaidBookingRecord(env.TRACKING_STORE!, updated, { previousTripDate: record.tripDate, previousReturnDate: record.returnDate }));
  }
  return status;
}

export type RefundEnv = WorkerEmailEnv &
  DriverAuthEnv & {
    /** Email promo codes (migration 0005). */
    DRIVER_DB?: unknown;
    PROMO_HASH_SECRET?: string;
    SUMUP_API_KEY?: string;
    SUMUP_MERCHANT_CODE?: string;
    TRACKING_STORE?: KVNamespace;
    BOOKING_TO_EMAIL?: string;
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
    GOOGLE_CALENDAR_ID?: string;
    REFUND_COORDINATOR?: DurableObjectNamespace;
  };

const BUSINESS_NAME = "My Airport Taxi NI";

function normalizeSecret(value: string): string {
  return value.replace(/^\uFEFF/, "").trim();
}

function expectedOwnerKey(env: RefundEnv): string {
  if (env.OWNER_ACCESS_KEY?.trim()) return normalizeSecret(env.OWNER_ACCESS_KEY);
  if (env.DRIVER_ACCESS_KEY?.trim()) return normalizeSecret(env.DRIVER_ACCESS_KEY);
  return "";
}

function verifyConfirmOwnerKey(env: RefundEnv, confirmOwnerKey: string): boolean {
  const expected = expectedOwnerKey(env);
  const provided = normalizeSecret(confirmOwnerKey);
  return Boolean(expected) && Boolean(provided) && expected === provided;
}

function calendarConfigured(env: RefundEnv): boolean {
  return Boolean(
    env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && env.GOOGLE_CALENDAR_ID?.trim(),
  );
}

/** Gross money collected — never the current journey fare when they differ. */
export function amountPaidOf(record: PaidBookingRecord): number {
  // A card balance refunded against its own SumUp transaction is no longer refundable here.
  return Math.max(
    0,
    Math.round((grossAmountCollectedOf(record) - separatelyRefundedExtraPaymentsGbp(record)) * 100) / 100,
  );
}

/** After a successful SumUp refund: preserve journey fare; reduce refund-due. */
function moneyFieldsAfterRefund(
  record: PaidBookingRecord,
  input: {
    grossCollected: number;
    cumulativeRefunded: number;
    amountMovedThisOp: number;
  },
): Partial<PaidBookingRecord> {
  const dueBefore = Number(record.refundDueAmount) || 0;
  const dueAfter = roundGbp(Math.max(0, dueBefore - Math.max(0, input.amountMovedThisOp)));
  return {
    amount: journeyFareOf(record) || record.amount,
    originalAmount: record.originalAmount ?? input.grossCollected,
    amountPaidLabel: formatPaidAmount(input.grossCollected, record.currency || "GBP"),
    amountRefunded: input.cumulativeRefunded,
    refundDueAmount: dueAfter,
    ...(dueAfter <= 0.005
      ? { refundDueReason: "", refundDueAt: "" }
      : {}),
  };
}

/** Treat legacy refunded / refunded_active as fully refunded when amountRefunded is missing. */
export function amountRefundedOf(record: PaidBookingRecord): number {
  if (typeof record.amountRefunded === "number" && record.amountRefunded >= 0) {
    return roundGbp(record.amountRefunded);
  }
  if (record.status === "refunded" || record.status === "refunded_active") {
    return amountPaidOf(record);
  }
  return 0;
}

function isTerminalMoneySuccess(entry: RefundAuditEntry): boolean {
  return (
    entry.success &&
    (entry.operationState === "processor_accepted" || entry.operationState === "completed")
  );
}

export function isUncertainEntry(entry: RefundAuditEntry): boolean {
  if (entry.operationState === "completed" || entry.operationState === "failed") return false;
  if (entry.operationState === "processing" || entry.operationState === "reconciliation_required") {
    return true;
  }
  if (entry.operationState === "processor_accepted" && !entry.completedAt) return true;
  return false;
}

function patchAuditEntry(
  record: PaidBookingRecord,
  auditId: string,
  patch: Partial<RefundAuditEntry>,
): PaidBookingRecord {
  const history = record.refundHistory ?? [];
  return {
    ...record,
    refundHistory: history.map((entry) =>
      entry.id === auditId ? { ...entry, ...patch } : entry,
    ),
  };
}

async function persistRecord(
  env: RefundEnv,
  record: PaidBookingRecord,
  previousTripDate?: string,
): Promise<void> {
  const existing = env.TRACKING_STORE
    ? await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference)
    : null;
  // A refund never turns an unsuccessful pickup back into a confirmed booking, and never drops an
  // incident that was recorded while this refund was running.
  await withKvRetry(() =>
    savePaidBookingRecord(env.TRACKING_STORE!, keepUnsuccessfulPickup(record, existing), {
      previousTripDate,
      previousReturnDate: existing?.returnDate,
    }),
  );
  // Shared reservations (Stage 2c): a cancellation or a new time updates the ledger and withdraws
  // Smart Journey offers resting on this booking. Never blocks the change.
  if (existing) {
    try {
      const { bookingChanged } = await import("./booking-reservations-wiring");
      await bookingChanged(env as never, existing, record);
    } catch {
      // Fail-open: the booking change stands.
    }
  }
  // A cancelled booking holds no time at all under its payment (19 Dec 2026). bookingChanged finds entries by the
  // journeys the record shows; a booking with no paid booking record of its own (a job the owner marked paid in
  // Booking jobs, read back here from one of its driver jobs) can hold time the record doesn't show, such as its
  // return. Another booking's time under the same reference is kept (independent review of #1246, 20 Dec 2026: older
  // Booking jobs can share a reference). Never blocks the cancellation; if it can't be released the time stays held
  // and the self-check says so.
  const cancelledNow = (b: PaidBookingRecord | null | undefined) => Boolean(b && (b.operationalStatus === "cancelled" || b.status === "cancelled"));
  if (cancelledNow(record) && !cancelledNow(existing)) {
    await import("./booking-protection-paths")
      .then(({ releaseCancelledBookingTime }) => releaseCancelledBookingTime(env as never, record as never, "booking cancelled"))
      .catch(() => undefined);
  }
  const becameCancelled =
    record.operationalStatus === "cancelled" && existing?.operationalStatus !== "cancelled";
  if (becameCancelled && env.TRACKING_STORE) {
    try {
      const { reassessSmartReturnsForCancelledParent } = await import("./smart-ops-store");
      await reassessSmartReturnsForCancelledParent(env.TRACKING_STORE, record.paymentReference);
    } catch {
      // Fail-open: cancellation must not depend on Smart Return reassessment.
    }
    try {
      // Empty Run: close unpaid special-price payment pages that rest on this booking, and alert
      // the owner about confirmed discounted bookings (their price stands).
      const { onEmptyRunSourceCancelled } = await import("./empty-run-dependents");
      await onEmptyRunSourceCancelled(env as never, record);
    } catch {
      // Fail-open: cancellation must not depend on this.
    }
  }
}

/** Seen in Stripe's test mode: once a refund to a card has failed, Stripe refuses every later one to that card. */
export const CARD_REFUSED = /previous attempt to refund .* failed/i;
export const CARD_REFUSED_TEXT = "Stripe won't send another refund to this card, because the last one failed. Nothing was sent. Pay the customer another way, for example by bank transfer.";

export type RefundIssueResult = {
  /** Where the refund stands with Stripe. Never "successful" just because it was accepted. */
  refundProgress?: RefundProgress;
  ok: boolean;
  alreadyRefunded?: boolean;
  alreadyProcessed?: boolean;
  paymentReference: string;
  refundAmount?: string;
  refundAmountValue?: number;
  cumulativeRefunded?: number;
  remainingBalance?: number;
  status?: string;
  operationalStatus?: string;
  paymentStatus?: string;
  cancelBooking?: boolean;
  cancelledLeg?: JourneyCancelLeg;
  cancelledTrackingToken?: string;
  cancelledCalendarEventId?: string;
  sumUpRefunded?: boolean;
  calendarCancelled?: number;
  /** @deprecated Use calendarCancelled */
  calendarDeleted?: number;
  trackingRemoved?: boolean;
  trackingMarkedRefunded?: boolean;
  customerEmailSent?: boolean;
  ownerEmailSent?: boolean;
  warnings?: string[];
  error?: string;
  auditId?: string;
};

export type ProcessRefundOptions = {
  trackingToken?: string;
  amount?: number | null;
  cancelBooking?: boolean;
  refundFullRemaining?: boolean;
  reasonCategory?: RefundReasonCategory;
  ownerNotes?: string;
  customerFacingReason?: string;
  /** When the customer cancelled (ISO); decides the 24-hour rule and is shown in their email. */
  cancellationReceivedAt?: string;
  idempotencyKey?: string;
  confirmOwnerKey: string;
  actionKind?: RefundActionKind;
  /** One tracking/calendar leg only — never implies cancelBooking. */
  cancelLeg?: JourneyCancelLeg;
  /** Set only by the unsuccessful-pickup refund step, after a recorded decision. */
  unsuccessfulPickup?: UnsuccessfulPickupMarker;
  /** Owner portal vs refund-test vs legacy — stored on audit only. */
  initiatedBy?: "owner" | "owner_refund_test" | "legacy";
  /**
   * Ordinary Cancel / Refund form only (owner decision, 16 Dec 2026): hold the customer's refund email
   * until Stripe confirms the refund succeeded. Set by handleRefundRequest, which also starts the status
   * follower that releases it. Other routes leave it unset and keep today's behaviour.
   */
  holdCustomerEmailUntilStripeConfirms?: boolean;
  /**
   * Called immediately after monetary success is persisted (`processor_accepted`),
   * before email/calendar/tracking side effects. Used by RefundCoordinator to update
   * durable operation state without holding blockConcurrencyWhile across I/O.
   */
  onProcessorAccepted?: (info: {
    auditId: string;
    sumUpRefunded: boolean;
  }) => Promise<void>;
};

/**
 * Backward-compatible full refund + cancel (existing admin / owner one-click).
 * Requires confirmOwnerKey — no bypass path.
 */
export async function issueBookingRefund(
  env: RefundEnv,
  paymentReferenceInput: string,
  options: { trackingToken?: string; confirmOwnerKey: string },
): Promise<RefundIssueResult> {
  const paymentReference = paymentReferenceInput.trim();
  if (!options.confirmOwnerKey || !verifyConfirmOwnerKey(env, options.confirmOwnerKey)) {
    return {
      ok: false,
      paymentReference,
      error: "Re-enter OWNER_ACCESS_KEY to confirm this refund or cancellation.",
    };
  }

  return processBookingRefundOrCancel(env, {
    paymentReference,
    trackingToken: options.trackingToken,
    cancelBooking: true,
    refundFullRemaining: true,
    reasonCategory: "other",
    ownerNotes: "Legacy full refund + cancel",
    idempotencyKey: `legacy-full-${paymentReference}-${Date.now()}`,
    actionKind: "cancel_full_refund",
    confirmOwnerKey: options.confirmOwnerKey,
  });
}

/**
 * Owner reconciliation: customer already refunded manually in SumUp.
 * Never calls SumUp / payment APIs, never issues money, never emails the customer.
 * Marks booking Cancelled + fully refunded, closes journey/tracking, preserves
 * original payment amount + payment reference for audit.
 */
async function processMarkExternalRefund(
  env: RefundEnv,
  options: ProcessRefundOptions & { paymentReference: string },
  recordInput: PaidBookingRecord,
  initialTripDate: string,
): Promise<RefundIssueResult> {
  const paymentReference = options.paymentReference.trim();
  let record = recordInput;

  const amountPaid = amountPaidOf(record);
  const alreadyRefunded = amountRefundedOf(record);
  if (
    !canMarkExternalRefund({
      status: record.status,
      operationalStatus: record.operationalStatus,
      paymentStatus: record.paymentStatus,
      amountPaid,
      amountRefunded: alreadyRefunded,
    })
  ) {
    if (record.status === "refunded") {
      return {
        ok: true,
        alreadyProcessed: true,
        alreadyRefunded: true,
        paymentReference,
        refundAmount: formatPaidAmount(amountPaid, record.currency || "GBP"),
        refundAmountValue: 0,
        cumulativeRefunded: amountPaid,
        remainingBalance: 0,
        status: record.status,
        operationalStatus: "cancelled",
        paymentStatus: "fully_refunded",
        cancelBooking: true,
        sumUpRefunded: false,
        customerEmailSent: false,
        ownerEmailSent: false,
      };
    }
    return {
      ok: false,
      paymentReference,
      error: "This booking cannot be marked as externally refunded.",
    };
  }

  const idempotencyKey = (options.idempotencyKey ?? "").trim();
  if (!idempotencyKey) {
    return { ok: false, paymentReference, error: "Missing idempotency key." };
  }

  const priorSameKey = (record.refundHistory ?? []).find(
    (entry) => entry.idempotencyKey === idempotencyKey,
  );
  if (priorSameKey && isTerminalMoneySuccess(priorSameKey)) {
    return {
      ok: true,
      alreadyProcessed: true,
      paymentReference,
      refundAmount: formatPaidAmount(priorSameKey.refundAmount, priorSameKey.currency),
      refundAmountValue: priorSameKey.refundAmount,
      cumulativeRefunded: priorSameKey.cumulativeRefundedAmount,
      remainingBalance: priorSameKey.remainingBalance,
      status: record.status,
      cancelBooking: true,
      sumUpRefunded: false,
      customerEmailSent: false,
      ownerEmailSent: false,
      auditId: priorSameKey.id,
    };
  }

  // Idempotent across different keys: already closed as external/manual refund.
  const priorExternal = (record.refundHistory ?? []).find(
    (entry) =>
      entry.actionKind === "mark_external_refund" &&
      entry.success === true &&
      (entry.operationState === "completed" || entry.operationState === "processor_accepted"),
  );
  if (priorExternal && record.status === "refunded") {
    return {
      ok: true,
      alreadyProcessed: true,
      alreadyRefunded: true,
      paymentReference,
      refundAmount: formatPaidAmount(amountPaid, record.currency || "GBP"),
      refundAmountValue: 0,
      cumulativeRefunded: amountPaid,
      remainingBalance: 0,
      status: record.status,
      operationalStatus: "cancelled",
      paymentStatus: "fully_refunded",
      cancelBooking: true,
      sumUpRefunded: false,
      customerEmailSent: false,
      ownerEmailSent: false,
      auditId: priorExternal.id,
    };
  }

  const bookedRefundAmount = remainingRefundableBalance(amountPaid, alreadyRefunded);
  // Books show full amount returned; money was already moved outside this system.
  // Only attribute newly recorded refund money when books still show a remaining balance —
  // avoids double-counting in financial totals when SumUp was already reconciled locally.
  const auditRefundAmount = bookedRefundAmount > 0.001 ? bookedRefundAmount : 0;
  const cumulativeAfter = amountPaid;
  const refundAmountLabel =
    auditRefundAmount > 0
      ? formatPaidAmount(auditRefundAmount, record.currency || "GBP")
      : formatPaidAmount(amountPaid, record.currency || "GBP");
  const nowIso = new Date().toISOString();
  const auditId = generateRefundOpId();
  const notes =
    (options.ownerNotes ?? "").trim() || EXTERNAL_REFUND_OWNER_NOTES;
  const warnings: string[] = [];

  const statuses = nextBookingStatuses({
    cancelBooking: true,
    previouslyCancelled: resolveOperationalStatus(record) === "cancelled",
    amountPaid,
    amountRefundedAfter: cumulativeAfter,
  });

  const auditEntry: RefundAuditEntry = {
    id: auditId,
    bookingReference: paymentReference,
    sumUpTransactionId: record.transactionId,
    originalAmountPaid: amountPaid,
    // When books already show fully refunded, record £0 newly attributed so financial
    // totals do not double-count; cumulative still reflects the full paid amount.
    refundAmount: auditRefundAmount > 0 ? auditRefundAmount : 0,
    cumulativeRefundedAmount: cumulativeAfter,
    remainingBalance: 0,
    amountRetained: 0,
    currency: record.currency || "GBP",
    fullOrPartial: "full",
    cancelBooking: true,
    reasonCategory: "other",
    reasonLabel: REFUND_REASON_LABELS.other,
    ownerNotes: notes,
    ownerNotesAt: nowIso,
    initiatedBy: options.initiatedBy ?? "owner",
    within24HoursOfPickup: (cancellationStatus(record) === "non_refundable"),
    requestedAt: nowIso,
    completedAt: nowIso,
    processorAcceptedAt: nowIso,
    sumUpStatus: "external_manual_sumup",
    sumUpReference: record.transactionId,
    success: true,
    customerEmailStatus: "skipped",
    ownerEmailStatus: "skipped",
    idempotencyKey,
    actionKind: "mark_external_refund",
    operationState: "completed",
    bookingStatusAfter: statuses.status,
  };

  // Preserve original payment amount + payment reference; never rewrite amountPaidLabel.
  record = {
    ...record,
    amount: journeyFareOf(record) || record.amount,
    originalAmount: record.originalAmount ?? amountPaid,
    amountPaidLabel:
      record.amountPaidLabel || formatPaidAmount(amountPaid, record.currency || "GBP"),
    amountRefunded: cumulativeAfter,
    refundDueAmount: 0,
    refundDueReason: "",
    refundDueAt: "",
    operationalStatus: statuses.operationalStatus,
    paymentStatus: statuses.paymentStatus,
    status: statuses.status,
    refundedAt: record.refundedAt ?? nowIso,
    cancelledAt: record.cancelledAt ?? nowIso,
    refundAmountLabel,
    refundHistory: [...(record.refundHistory ?? []), auditEntry],
  };
  await persistRecord(env, record, initialTripDate);

  if (options.onProcessorAccepted) {
    await options.onProcessorAccepted({ auditId, sumUpRefunded: false });
  }

  let calendarCancelled = 0;
  let trackingMarkedRefunded = false;

  if (calendarConfigured(env) && record.calendarEventIds.length > 0) {
    try {
      const serviceAccount = parseServiceAccountJson(
        env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
      );
      const accessToken = await getGoogleAccessToken(serviceAccount);
      const refundNote =
        `Refunded externally (manual SumUp) — closed as refunded\n` +
        `Reference: ${paymentReference}\n` +
        `Marked at: ${nowIso}`;
      const result = await cancelCalendarEvents(
        accessToken,
        env.GOOGLE_CALENDAR_ID!.trim(),
        record.calendarEventIds,
        { refundNote },
      );
      calendarCancelled = result.cancelled;
      if (result.errors.length > 0) {
        warnings.push(...result.errors.map((message) => `Calendar: ${message}`));
      }
    } catch (error) {
      warnings.push(
        error instanceof Error ? error.message : "Calendar cancellation failed",
      );
    }
  } else if (calendarConfigured(env)) {
    warnings.push("No stored calendar event ids — calendar entry may remain");
  }
  await removeFlightyFlightEvents(env, paymentReference);

  if (trackingStoreConfigured(env.TRACKING_STORE)) {
    const paymentRef = paymentReference.trim();
    const jobsByRef = await findTrackingJobsByPaymentReference(
      env.TRACKING_STORE,
      paymentRef,
    );
    const tokens = new Set<string>(jobsByRef.map((job) => job.token));
    const hintedToken = record.trackingToken?.trim();
    if (hintedToken) {
      const hinted = await getTrackingJob(env.TRACKING_STORE, hintedToken);
      if (hinted && hinted.paymentReference?.trim() === paymentRef) {
        tokens.add(hinted.token);
      } else if (hinted && !hinted.paymentReference?.trim()) {
        tokens.add(hinted.token);
      }
    }
    for (const token of tokens) {
      const ok = await markTrackingJobRefunded(
        env.TRACKING_STORE,
        token,
        refundAmountLabel,
        { closeJourney: true },
      );
      if (ok) trackingMarkedRefunded = true;
    }
  }

  return {
    ok: true,
    paymentReference,
    refundAmount: refundAmountLabel,
    refundAmountValue: auditRefundAmount > 0 ? auditRefundAmount : 0,
    cumulativeRefunded: cumulativeAfter,
    remainingBalance: 0,
    status: record.status,
    operationalStatus: record.operationalStatus,
    paymentStatus: record.paymentStatus,
    cancelBooking: true,
    sumUpRefunded: false,
    calendarCancelled,
    calendarDeleted: calendarCancelled,
    trackingRemoved: trackingMarkedRefunded,
    trackingMarkedRefunded,
    customerEmailSent: false,
    ownerEmailSent: false,
    auditId,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function processBookingRefundOrCancel(
  env: RefundEnv,
  options: ProcessRefundOptions & { paymentReference: string },
): Promise<RefundIssueResult> {
  // Serialization / single-flight is handled by RefundCoordinator Durable Object
  // (short atomic reserve in DO storage). No KV refund lock and no long-held DO lock here.
  const paymentReference = options.paymentReference.trim();
  if (!paymentReference) {
    return { ok: false, paymentReference: "", error: "Missing payment reference" };
  }

  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return { ok: false, paymentReference, error: "Booking store is not configured" };
  }

  if (!options.confirmOwnerKey || !verifyConfirmOwnerKey(env, options.confirmOwnerKey)) {
    return {
      ok: false,
      paymentReference,
      error: "Re-enter OWNER_ACCESS_KEY to confirm this refund or cancellation.",
    };
  }

  const actionKind: RefundActionKind = options.actionKind ?? "cancel_full_refund";
  const isLegCancel = actionKind === "cancel_leg_partial_refund";
  const cancelBooking = isLegCancel ? false : (options.cancelBooking ?? true);
  const refundFullRemaining = isLegCancel ? false : (options.refundFullRemaining ?? true);
  const cancelLeg = isJourneyCancelLeg(options.cancelLeg) ? options.cancelLeg : undefined;
  const reasonCategory = options.reasonCategory ?? "other";
  if (!REFUND_REASON_CATEGORIES.includes(reasonCategory)) {
    return { ok: false, paymentReference, error: "Invalid refund reason category." };
  }

  const idempotencyKey = (options.idempotencyKey ?? "").trim();
  if (!idempotencyKey) {
    return { ok: false, paymentReference, error: "Missing idempotency key." };
  }

  const initialTripDateRef = { value: "" };

  let record =
    (await getPaidBookingRecord(env.TRACKING_STORE, paymentReference)) ??
    (await buildLegacyPaidBookingRecord(env, paymentReference, options.trackingToken));

  if (!record) {
    return {
      ok: false,
      paymentReference,
      error: "Booking not found for that payment reference",
    };
  }
  initialTripDateRef.value = record.tripDate;

  // Golf bookings (master + every journey) are cancelled and refunded together from
  // Owner Dashboard → Golf enquiries. Never refund a card for a bank transfer / cash
  // payment, and never close one journey on its own here.
  if (record.golfJourneyNumber || record.golfMasterPaymentReference || record.manualPayment) {
    return {
      ok: false,
      paymentReference,
      error: record.manualPayment
        ? "This golf booking was paid by bank transfer or cash, so it cannot be refunded by card. Use Golf enquiries → Cancel / refund golf booking."
        : "Golf bookings are cancelled and refunded from Golf enquiries → Cancel / refund golf booking, so every journey is handled together.",
    };
  }

  // Concerts & Events: a journey job (2+) of an event booking holds no money and is never
  // refunded or cancelled on its own. Cancelling the main booking closes every journey with it.
  if (isEventJourneyChild(record)) {
    return {
      ok: false,
      paymentReference,
      error: `This is journey ${record.eventJourneyNumber ?? 2} of an event booking and holds no payment. Cancel or refund the main booking instead; every journey is closed with it.`,
    };
  }

  // Closed as an unsuccessful pickup: the money is decided on the incident, so the ordinary
  // cancel / refund form can neither cancel it (that would rewrite the outcome and the diary) nor
  // refund it a second time. The other journey of a return can still be cancelled on its own.
  const incident = options.unsuccessfulPickup;
  // The incident database is always up to date; the booking store can lag by a minute. So the marker
  // comes with the request and is added if this copy of the booking doesn't show it yet.
  if (incident) record = keepUnsuccessfulPickup({ ...record, unsuccessfulPickups: [...(record.unsuccessfulPickups ?? []).filter((m) => m.incidentId !== incident.incidentId), incident] }, null);
  if (incident && !record.unsuccessfulPickups?.some((m) => m.incidentId === incident.incidentId)) {
    // The incident was corrected: its refund step has no authority over this booking.
    return { ok: false, paymentReference, error: "That unsuccessful pickup was corrected, so nothing was refunded." };
  }
  if (record.unsuccessfulPickups?.length) {
    const otherLegCancel = isLegCancel && cancelLeg && !legWasUnsuccessful(record, cancelLeg);
    const fromDecision =
      !cancelBooking &&
      !isLegCancel &&
      record.unsuccessfulPickups.some((m) => m.incidentId === incident?.incidentId);
    if (!otherLegCancel && !fromDecision) {
      return {
        ok: false,
        paymentReference,
        error: `This booking has an unsuccessful pickup (${record.unsuccessfulPickups[0].reference}). Open that incident to record the refund decision and send any refund.`,
      };
    }
  }

  if (isLegCancel) {
    if (!cancelLeg) {
      return {
        ok: false,
        paymentReference,
        error: "cancel_leg_partial_refund requires cancelLeg=outbound or return.",
      };
    }
    const requestedToken = options.trackingToken?.trim() || "";
    if (!requestedToken) {
      return {
        ok: false,
        paymentReference,
        error: "cancel_leg_partial_refund requires the specific tracking job token for that leg.",
      };
    }
    const targetJob = trackingStoreConfigured(env.TRACKING_STORE)
      ? await getTrackingJob(env.TRACKING_STORE, requestedToken)
      : null;
    const asserted = assertLegCancelTarget({
      job: targetJob,
      requestedToken,
      cancelLeg,
      booking: {
        paymentReference,
        returnJourney: record.returnJourney,
        tripDate: record.tripDate,
        returnDate: record.returnDate,
        pickupLabel: record.pickupLabel,
        dropoffLabel: record.dropoffLabel,
      },
    });
    if (!asserted.ok) {
      return { ok: false, paymentReference, error: asserted.error };
    }
  }

  // External / manual SumUp reconciliation — never touch payment APIs.
  if (actionKind === "mark_external_refund") {
    return await processMarkExternalRefund(
      env,
      { ...options, cancelBooking: true, refundFullRemaining: true, actionKind },
      record,
      initialTripDateRef.value,
    );
  }

  const priorSameKey = (record.refundHistory ?? []).find(
    (entry) => entry.idempotencyKey === idempotencyKey,
  );

  if (priorSameKey && isTerminalMoneySuccess(priorSameKey)) {
    return {
      ok: true,
      alreadyProcessed: true,
      paymentReference,
      refundAmount: formatPaidAmount(priorSameKey.refundAmount, priorSameKey.currency),
      refundAmountValue: priorSameKey.refundAmount,
      cumulativeRefunded: priorSameKey.cumulativeRefundedAmount,
      remainingBalance: priorSameKey.remainingBalance,
      status: record.status,
      cancelBooking: priorSameKey.cancelBooking,
      auditId: priorSameKey.id,
    };
  }

  if (priorSameKey && isUncertainEntry(priorSameKey)) {
    return await finishUncertainRefund(env, record, priorSameKey, {
      paymentReference,
      cancelBooking,
      reasonCategory,
      customerFacingReason: options.customerFacingReason?.trim() || undefined,
      actionKind,
      initialTripDate: initialTripDateRef.value,
      holdCustomerEmailUntilStripeConfirms: options.holdCustomerEmailUntilStripeConfirms === true,
      onProcessorAccepted: options.onProcessorAccepted,
    });
  }

  const sumUpApiKey = env.SUMUP_API_KEY?.trim() ?? "";
  const sumUpMerchantCode = env.SUMUP_MERCHANT_CODE?.trim() ?? "";

  // Different idempotency key — reconcile SumUp totals first so cumulative cannot exceed paid.
  if (sumUpApiKey) {
    const reconciled = await reconcileRecordWithSumUp(
      env,
      record,
      sumUpApiKey,
      sumUpMerchantCode,
      initialTripDateRef.value,
    );
    record = reconciled.record;
  }

  // Deposit bookings: a paid card balance sits on its own SumUp transaction. On a full
  // cancel + refund, refund it there first; the engine below then refunds the deposit.
  if (
    cancelBooking &&
    (actionKind === "cancel_full_refund" || actionKind === "full_refund_and_cancel") &&
    (record.additionalPayments ?? []).some((p) => p.kind === "card-balance" && !p.refundedSeparatelyAt)
  ) {
    const balanceRefund = await refundPaidCardBalanceBeforeCancel(env, record);
    if (!balanceRefund.ok) {
      return { ok: false, paymentReference, error: balanceRefund.error };
    }
    record = balanceRefund.record;
  }

  const amountPaid = amountPaidOf(record);
  const alreadyRefunded = amountRefundedOf(record);
  const remaining = remainingRefundableBalance(amountPaid, alreadyRefunded);

  const resolved = resolveRefundAmountForAction({
    actionKind,
    remainingBalance: remaining,
    amount: options.amount,
    refundFullRemaining,
  });
  if (resolved.error) {
    return { ok: false, paymentReference, error: resolved.error };
  }
  const requestedRefundAmount = resolved.refundAmount;

  if (requestedRefundAmount <= 0 && !cancelBooking && !isLegCancel) {
    return {
      ok: false,
      paymentReference,
      error: "Nothing to do — choose a refund amount and/or cancel the booking.",
    };
  }

  const cancellationReceivedAt = cancelBooking
    ? normalizeCancellationReceivedAt(options.cancellationReceivedAt)
    : null;
  if (cancelBooking && options.cancellationReceivedAt?.trim() && !cancellationReceivedAt) {
    return {
      ok: false,
      paymentReference,
      error: "Check the 'Cancellation received' date and time — it can't be in the future.",
    };
  }
  // The deadline comes from the pickup originally booked: rescheduling never makes a booking refundable again.
  // Moved under older terms, or its history is incomplete: neither a refund nor a refusal is automatic.
  const standing = cancellationStatus(record, cancellationReceivedAt ? new Date(cancellationReceivedAt) : new Date());
  const within24h = standing === "non_refundable";
  if (within24h && requestedRefundAmount > 0 && reasonCategory === "customer_cancelled_over_24h") {
    return {
      ok: false,
      paymentReference,
      error: `This booking is non-refundable: its cancellation deadline${cancellationStanding(record).deadlineLabel ? ` was ${cancellationStanding(record).deadlineLabel}` : " has passed"}. Cancel without a refund, or choose another reason and add a note if you want to make an exception.`,
    };
  }
  const notes = (options.ownerNotes ?? "").trim();
  if (standing === "review" && cancelBooking && !notes && reasonCategory !== "business_cancelled") {
    return {
      ok: false,
      paymentReference,
      error: "This booking needs your decision: it was changed before the current cancellation terms, or its history is incomplete. Check what the customer agreed to, then add a note saying why you are or aren’t refunding it.",
    };
  }
  if (
    ownerNotesRequired({
      reasonCategory,
      refundAmount: requestedRefundAmount,
      refundFullRemaining:
        requestedRefundAmount >= remaining - 0.001 && requestedRefundAmount > 0,
      within24h,
    }) &&
    !notes
  ) {
    return {
      ok: false,
      paymentReference,
      error: "Owner notes are required for this refund/cancellation.",
    };
  }

  const requestedAt = new Date().toISOString();
  const auditId = generateRefundOpId();
  const warnings: string[] = [];

  const previouslyCancelled = resolveOperationalStatus(record) === "cancelled";

  let refundAmount = requestedRefundAmount;
  let refundAmountLabel =
    refundAmount > 0 ? formatPaidAmount(refundAmount, record.currency || "GBP") : "£0";
  let sumUpRefunded = false;

  const baseAudit: Omit<RefundAuditEntry, "operationState"> = {
    id: auditId,
    bookingReference: paymentReference,
    sumUpTransactionId: record.transactionId,
    originalAmountPaid: amountPaid,
    refundAmount,
    cumulativeRefundedAmount: alreadyRefunded,
    remainingBalance: remaining,
    amountRetained: remainingRefundableBalance(amountPaid, alreadyRefunded),
    currency: record.currency || "GBP",
    fullOrPartial:
      refundAmount <= 0 ? "none" : remaining - refundAmount <= 0.001 ? "full" : "partial",
    cancelBooking,
    cancelledLeg: isLegCancel ? cancelLeg : undefined,
    cancelledTrackingToken: isLegCancel ? options.trackingToken?.trim() : undefined,
    reasonCategory,
    reasonLabel: REFUND_REASON_LABELS[reasonCategory] ?? reasonCategory,
    ownerNotes: notes,
    ownerNotesAt: notes ? requestedAt : undefined,
    customerFacingReason: options.customerFacingReason?.trim() || undefined,
    initiatedBy: options.initiatedBy ?? (record.isRefundTest ? "owner_refund_test" : "owner"),
    within24HoursOfPickup: within24h,
    cancellationDeadline: cancellationStanding(record).deadline ?? undefined,
    ...(standing === "review" ? { refundReviewedByOwner: true } : {}),
    ...(cancellationReceivedAt ? { cancellationReceivedAt } : {}),
    requestedAt,
    success: false,
    customerEmailStatus: "skipped",
    ownerEmailStatus: "skipped",
    idempotencyKey,
    actionKind,
  };

  // Audit: requested — save early.
  record = {
    ...record,
    refundHistory: [...(record.refundHistory ?? []), { ...baseAudit, operationState: "requested" }],
  };
  await persistRecord(env, record, initialTripDateRef.value);

  // Audit: processing — save.
  record = patchAuditEntry(record, auditId, { operationState: "processing" });
  await persistRecord(env, record, initialTripDateRef.value);

  if (refundAmount > 0) {
    if (!sumUpApiKey) {
      await failRefund(
        env,
        record,
        auditId,
        paymentReference,
        "SumUp refund was not attempted — missing API key",
        { sumUpStatus: "missing_api_key" },
        initialTripDateRef.value,
      );
      return {
        ok: false,
        paymentReference,
        error: "SumUp refund was not attempted — missing API key",
        auditId,
      };
    }

    record = await resolveTransactionOnRecord(env, record, sumUpApiKey, sumUpMerchantCode);
    record = patchAuditEntry(record, auditId, { sumUpTransactionId: record.transactionId });
    await persistRecord(env, record, initialTripDateRef.value);

    if (!record.transactionId) {
      await failRefund(
        env,
        record,
        auditId,
        paymentReference,
        "Could not find SumUp transaction for this booking",
        { sumUpStatus: "transaction_not_found" },
        initialTripDateRef.value,
      );
      return {
        ok: false,
        paymentReference,
        error: "Could not find SumUp transaction for this booking",
        auditId,
      };
    }

    const reconciled = await reconcileRecordWithSumUp(
      env,
      record,
      sumUpApiKey,
      sumUpMerchantCode,
      initialTripDateRef.value,
    );
    record = reconciled.record;
    const authoritativeAlready = reconciled.authoritativeAlready;
    const paidNow = amountPaidOf(record);

    refundAmount = cappedRefundAmount({
      requested: refundAmount,
      amountPaid: paidNow,
      alreadyRefunded: authoritativeAlready,
    });
    refundAmountLabel =
      refundAmount > 0 ? formatPaidAmount(refundAmount, record.currency || "GBP") : "£0";

    record = patchAuditEntry(record, auditId, {
      refundAmount,
      originalAmountPaid: paidNow,
      cumulativeRefundedAmount: authoritativeAlready,
      remainingBalance: remainingRefundableBalance(paidNow, authoritativeAlready),
      fullOrPartial:
        refundAmount <= 0
          ? "none"
          : remainingRefundableBalance(paidNow, authoritativeAlready + refundAmount) <= 0.001
            ? "full"
            : "partial",
    });
    await persistRecord(env, record, initialTripDateRef.value);

    if (refundAmount <= 0) {
      // Already fully refunded on SumUp — sync local, skip SumUp call.
      const cumulative = authoritativeAlready;
      const statuses = nextBookingStatuses({
        cancelBooking,
        previouslyCancelled,
        amountPaid: paidNow,
        amountRefundedAfter: cumulative,
      });

      const processorAcceptedAt = new Date().toISOString();
      record = {
        ...record,
        ...moneyFieldsAfterRefund(record, {
          grossCollected: paidNow,
          cumulativeRefunded: cumulative,
          amountMovedThisOp: 0,
        }),
        operationalStatus: statuses.operationalStatus,
        paymentStatus: statuses.paymentStatus,
        status: statuses.status,
        refundAmountLabel:
          cumulative > 0
            ? formatPaidAmount(cumulative, record.currency || "GBP")
            : record.refundAmountLabel,
        ...(cumulative > 0 ? { refundedAt: record.refundedAt ?? processorAcceptedAt } : {}),
        ...(cancelBooking ? { cancelledAt: record.cancelledAt ?? processorAcceptedAt } : {}),
      };
      record = patchAuditEntry(record, auditId, {
        refundAmount: 0,
        cumulativeRefundedAmount: cumulative,
        remainingBalance: remainingRefundableBalance(paidNow, cumulative),
        fullOrPartial: cumulative >= paidNow - 0.001 && cumulative > 0 ? "full" : "none",
        operationState: "processor_accepted",
        processorAcceptedAt,
        success: true,
        sumUpStatus: "already_refunded",
      });
      await persistRecord(env, record, initialTripDateRef.value);
      if (options.onProcessorAccepted) {
        await options.onProcessorAccepted({ auditId, sumUpRefunded: cumulative > 0 });
      }

      return await completeRefundSideEffects(env, {
        record,
        auditId,
        paymentReference,
        refundAmount: 0,
        refundAmountLabel: "£0",
        cancelBooking,
        cancelLeg,
        trackingToken: options.trackingToken,
        reasonCategory,
        customerFacingReason: options.customerFacingReason?.trim() || undefined,
        actionKind,
        within24h,
        warnings,
        initialTripDate: initialTripDateRef.value,
        alreadyProcessed: true,
      });
    }

    let sumUpRequestBody = "";
    let sumUpEndpoint = "";
    let sumUpHttpStatus = 0;
    try {
      const refund = await refundSumUpTransaction(
        sumUpApiKey,
        record.transactionId!,
        refundAmount,
        sumUpMerchantCode || undefined,
      );
      sumUpRefunded = true;
      sumUpRequestBody = refund.requestBody;
      sumUpEndpoint = refund.endpoint;
      sumUpHttpStatus = refund.httpStatus;
      // Never trust refund.responseAmount / empty 204 body for books.
    } catch (error) {
      const raw = error instanceof Error ? error.message : "SumUp refund failed";
      const detail = CARD_REFUSED.test(raw) ? CARD_REFUSED_TEXT : raw;
      await failRefund(env, record, auditId, paymentReference, detail, {
        sumUpStatus: "failed",
        sumUpTransactionId: record.transactionId,
      }, initialTripDateRef.value);

      await trySendOwnerOperationalEmail(env, {
        to: "bookings@myairporttaxini.co.uk",
        subject: `REFUND FAILED — ${record.customerName} — ${paymentReference}`,
        body:
          `SumUp refund FAILED for ${paymentReference}.\n` +
          `Customer: ${record.customerName}\n` +
          `Attempted amount: ${refundAmountLabel}\n` +
          `Detail: ${detail}\n` +
          `No customer refund-completed email was sent.\n` +
          `You can safely retry after checking SumUp.`,
      });

      return { ok: false, paymentReference, error: detail, auditId };
    }

    // CRITICAL: SumUp refund responses are often empty (204 / {}). Never trust the
    // requested amount alone — re-fetch processor refunded_amount as authoritative.
    const postRefund = await reconcileRecordWithSumUp(
      env,
      record,
      sumUpApiKey,
      sumUpMerchantCode,
      initialTripDateRef.value,
    );
    record = postRefund.record;
    const paidAfter = amountPaidOf(record);
    const applied = applyProcessorAuthoritativeRefund({
      amountPaid: paidAfter,
      localAmountRefunded: authoritativeAlready,
      processorAmountRefunded: postRefund.authoritativeAlready,
      requestedThisOperation: refundAmount,
    });
    const processorTotal = applied.amountRefunded;
    const expectedMinimum = applied.expectedCumulative;
    const processorMismatch = applied.reconciliationRequired;
    const processorFullyRefunded = applied.furtherRefundBlocked;

    if (processorMismatch) {
      warnings.push(
        `SumUp processor refund total (£${processorTotal.toFixed(2)}) differs from requested cumulative (£${expectedMinimum.toFixed(2)}). Local books use the processor total.`,
      );
    }
    if (processorFullyRefunded && refundAmount + authoritativeAlready < paidAfter - 0.011) {
      warnings.push(
        "SumUp shows this transaction is fully refunded — further money refunds are blocked.",
      );
    }

    // Local books = processor-authoritative total (never understate / overstate remaining).
    const cumulative = processorTotal;
    const actualMoved = roundGbp(Math.max(0, cumulative - authoritativeAlready));
    refundAmountLabel = formatPaidAmount(actualMoved, record.currency || "GBP");
    const statuses = nextBookingStatuses({
      cancelBooking,
      previouslyCancelled,
      amountPaid: paidAfter,
      amountRefundedAfter: cumulative,
    });
    const processorAcceptedAt = new Date().toISOString();
    const remainingAfter = applied.remainingRefundable;
    const operationState = processorMismatch
      ? ("reconciliation_required" as const)
      : ("processor_accepted" as const);

    record = {
      ...record,
      ...moneyFieldsAfterRefund(record, {
        grossCollected: paidAfter,
        cumulativeRefunded: cumulative,
        amountMovedThisOp: actualMoved,
      }),
      operationalStatus: statuses.operationalStatus,
      paymentStatus: statuses.paymentStatus,
      status: statuses.status,
      refundAmountLabel: formatPaidAmount(cumulative, record.currency || "GBP"),
      refundedAt: record.refundedAt ?? processorAcceptedAt,
      ...(cancelBooking ? { cancelledAt: record.cancelledAt ?? processorAcceptedAt } : {}),
    };
    record = patchAuditEntry(record, auditId, {
      refundAmount: actualMoved,
      cumulativeRefundedAmount: cumulative,
      remainingBalance: remainingAfter,
      fullOrPartial: remainingAfter <= 0.001 ? "full" : "partial",
      operationState,
      processorAcceptedAt,
      // Accepted is not the same as received. Stripe's own status is followed from here (refund-status.ts).
      // A released card hold is finished at once, and an incident follows its own refunds.
      ...(isStripePaymentIntentId(record.transactionId) && actualMoved > 0.005 && !options.unsuccessfulPickup && !/^(cancel_hold|capture_partial)/.test(sumUpRequestBody) ? { processorStatus: "unknown" as const } : {}),
      success: !processorMismatch,
      sumUpStatus: processorMismatch
        ? `processor_mismatch:${sumUpEndpoint}:http${sumUpHttpStatus}:body=${sumUpRequestBody || "(empty)"}`
        : `accepted:${sumUpEndpoint}:http${sumUpHttpStatus}:body=${sumUpRequestBody || "(empty)"}`,
      sumUpReference: record.transactionId,
      failureDetail: processorMismatch
        ? `Requested £${refundAmount.toFixed(2)} (expected cumulative £${expectedMinimum.toFixed(2)}); SumUp reports £${processorTotal.toFixed(2)} refunded. Request body: ${sumUpRequestBody || "(empty → SumUp full refund semantics)"}.`
        : undefined,
    });
    await persistRecord(env, record, initialTripDateRef.value);
    if (options.onProcessorAccepted) {
      await options.onProcessorAccepted({ auditId, sumUpRefunded: true });
    }

    if (processorMismatch) {
      await trySendOwnerOperationalEmail(env, {
        to: "bookings@myairporttaxini.co.uk",
        subject: `REFUND RECONCILIATION REQUIRED — ${record.customerName} — ${paymentReference}`,
        body:
          `SumUp refund amount MISMATCH for ${paymentReference}.\n` +
          `Requested this operation: £${refundAmount.toFixed(2)}\n` +
          `Expected cumulative after request: £${expectedMinimum.toFixed(2)}\n` +
          `SumUp authoritative refunded total: £${processorTotal.toFixed(2)}\n` +
          `Remaining refundable (from SumUp): £${remainingAfter.toFixed(2)}\n` +
          `Endpoint: ${sumUpEndpoint} (HTTP ${sumUpHttpStatus})\n` +
          `Request body: ${sumUpRequestBody || "(empty)"}\n` +
          `Local books updated to the SumUp total. Do not issue another refund until reviewed.\n` +
          `Transaction ID: ${record.transactionId ?? "—"}\n`,
      });
    }

    // If processor shows fully refunded (or over), still complete side effects but
    // remaining is £0 so further money refunds are blocked by remaining balance checks.
    return await completeRefundSideEffects(env, {
      record,
      auditId,
      paymentReference,
      refundAmount: actualMoved,
      refundAmountLabel,
      holdCustomerEmailUntilStripeConfirms: options.holdCustomerEmailUntilStripeConfirms === true,
      cancelBooking,
      cancelLeg,
      trackingToken: options.trackingToken,
      reasonCategory,
      customerFacingReason: options.customerFacingReason?.trim() || undefined,
      actionKind,
      within24h,
      warnings,
      initialTripDate: initialTripDateRef.value,
      sumUpRefunded,
    });
  }

  // Cancel without refund (refundAmount = 0).
  const paidAfter = amountPaidOf(record);
  const cumulative = amountRefundedOf(record);
  const statuses = nextBookingStatuses({
    cancelBooking,
    previouslyCancelled,
    amountPaid: paidAfter,
    amountRefundedAfter: cumulative,
  });

  record = {
    ...record,
    operationalStatus: statuses.operationalStatus,
    paymentStatus: statuses.paymentStatus,
    status: statuses.status,
    ...(cancelBooking ? { cancelledAt: record.cancelledAt ?? new Date().toISOString() } : {}),
  };
  record = patchAuditEntry(record, auditId, {
    refundAmount: 0,
    cumulativeRefundedAmount: cumulative,
    remainingBalance: remainingRefundableBalance(paidAfter, cumulative),
    fullOrPartial: "none",
    operationState: "processor_accepted",
    processorAcceptedAt: new Date().toISOString(),
    success: true,
    sumUpStatus: "skipped",
  });
  await persistRecord(env, record, initialTripDateRef.value);
  if (options.onProcessorAccepted) {
    await options.onProcessorAccepted({ auditId, sumUpRefunded: false });
  }

  return await completeRefundSideEffects(env, {
    record,
    auditId,
    paymentReference,
    refundAmount: 0,
    refundAmountLabel: "£0",
    cancelBooking,
    cancelLeg,
    trackingToken: options.trackingToken,
    reasonCategory,
    customerFacingReason: options.customerFacingReason?.trim() || undefined,
    actionKind,
    within24h,
    warnings,
    initialTripDate: initialTripDateRef.value,
  });
}

async function resolveTransactionOnRecord(
  env: RefundEnv,
  record: PaidBookingRecord,
  sumUpApiKey: string,
  sumUpMerchantCode: string,
): Promise<PaidBookingRecord> {
  let updated = { ...record };

  if (!updated.transactionId) {
    const resolvedTx = await resolveSumUpTransactionForRefund(
      sumUpApiKey,
      sumUpMerchantCode,
      updated.paymentReference,
      updated.checkoutId || undefined,
    );
    if (resolvedTx?.id) {
      updated.transactionId = resolvedTx.id;
      if (typeof resolvedTx.amount === "number" && resolvedTx.amount > 0) {
        updated.originalAmount = updated.originalAmount ?? resolvedTx.amount;
        updated.currency = resolvedTx.currency ?? updated.currency;
        updated.amountPaidLabel = formatPaidAmount(
          grossAmountCollectedOf({
            ...updated,
            originalAmount: updated.originalAmount,
            amountPaidLabel: formatPaidAmount(resolvedTx.amount, updated.currency),
          }),
          updated.currency,
        );
        const hasSettlementGap =
          (Number(updated.refundDueAmount) || 0) > 0.005 ||
          (updated.amendmentHistory?.length ?? 0) > 0 ||
          (updated.additionalPayments?.length ?? 0) > 0;
        if (!hasSettlementGap) {
          updated.amount = resolvedTx.amount;
        }
      }
    }
  }

  if (!updated.transactionId && updated.checkoutId) {
    try {
      const checkout = await getSumUpCheckout(sumUpApiKey, updated.checkoutId);
      const transactionId = getSuccessfulTransactionId(checkout);
      if (transactionId) updated.transactionId = transactionId;
      if (typeof checkout.amount === "number" && checkout.amount > 0) {
        updated.originalAmount = updated.originalAmount ?? checkout.amount;
        updated.currency = checkout.currency ?? updated.currency;
        updated.amountPaidLabel = formatPaidAmount(
          grossAmountCollectedOf({
            ...updated,
            originalAmount: updated.originalAmount,
            amountPaidLabel: formatPaidAmount(checkout.amount, updated.currency),
          }),
          updated.currency,
        );
        const hasSettlementGap =
          (Number(updated.refundDueAmount) || 0) > 0.005 ||
          (updated.amendmentHistory?.length ?? 0) > 0 ||
          (updated.additionalPayments?.length ?? 0) > 0;
        if (!hasSettlementGap) {
          updated.amount = checkout.amount;
        }
      }
    } catch {
      // best effort
    }
  }

  return updated;
}

async function reconcileRecordWithSumUp(
  env: RefundEnv,
  record: PaidBookingRecord,
  sumUpApiKey: string,
  sumUpMerchantCode: string,
  initialTripDate: string,
): Promise<{ record: PaidBookingRecord; authoritativeAlready: number }> {
  let updated = await resolveTransactionOnRecord(env, record, sumUpApiKey, sumUpMerchantCode);
  const localAlready = amountRefundedOf(updated);

  if (!updated.transactionId) {
    return { record: updated, authoritativeAlready: localAlready };
  }

  const details = await getSumUpTransactionDetails(
    sumUpApiKey,
    updated.transactionId,
    sumUpMerchantCode || undefined,
  );
  // Money the owner has recorded as paid outside Stripe counts too, or a later refund would look like a mismatch.
  const processorRefunded = roundGbp((details?.amountRefunded ?? 0) + paidAnotherWayTotal(updated));
  const authoritativeAlready = Math.max(localAlready, processorRefunded);

  if (processorRefunded > localAlready) {
    const paid = amountPaidOf(updated);
    const paymentStatus = resolvePaymentStatusFromRecord({
      amountPaid: paid,
      amountRefunded: authoritativeAlready,
      status: updated.status,
      paymentStatus: updated.paymentStatus,
    });
    const statuses = nextBookingStatuses({
      cancelBooking: resolveOperationalStatus(updated) === "cancelled",
      previouslyCancelled: resolveOperationalStatus(updated) === "cancelled",
      amountPaid: paid,
      amountRefundedAfter: authoritativeAlready,
    });
    updated = {
      ...updated,
      amountRefunded: authoritativeAlready,
      paymentStatus: statuses.paymentStatus,
      operationalStatus: statuses.operationalStatus,
      status: statuses.status,
      refundAmountLabel:
        authoritativeAlready > 0
          ? formatPaidAmount(authoritativeAlready, updated.currency || "GBP")
          : updated.refundAmountLabel,
      ...(authoritativeAlready >= paid - 0.001 && authoritativeAlready > 0
        ? { refundedAt: updated.refundedAt ?? new Date().toISOString() }
        : {}),
    };
    await persistRecord(env, updated, initialTripDate);
  }

  return { record: updated, authoritativeAlready };
}

/**
 * Owner/diagnostics: pull SumUp refunded_amount and sync local books when the
 * processor total is ahead of our KV record (e.g. the £1 test mismatch).
 * Does not call SumUp refund APIs.
 */
export async function syncPaidBookingRefundTotalsFromSumUp(
  env: RefundEnv,
  record: PaidBookingRecord,
): Promise<{
  record: PaidBookingRecord;
  authoritativeAlready: number;
  syncedFromProcessor: boolean;
}> {
  const sumUpApiKey = env.SUMUP_API_KEY?.trim() ?? "";
  const sumUpMerchantCode = env.SUMUP_MERCHANT_CODE?.trim() ?? "";
  const before = amountRefundedOf(record);
  if (!sumUpApiKey) {
    return { record, authoritativeAlready: before, syncedFromProcessor: false };
  }
  const reconciled = await reconcileRecordWithSumUp(
    env,
    record,
    sumUpApiKey,
    sumUpMerchantCode,
    record.tripDate,
  );
  return {
    record: reconciled.record,
    authoritativeAlready: reconciled.authoritativeAlready,
    syncedFromProcessor: amountRefundedOf(reconciled.record) > before + 0.001,
  };
}

export async function tellOwnerRefundFailed(env: RefundEnv, record: PaidBookingRecord, failed: { amountGbp: number; reason: string }): Promise<void> {
  await trySendOwnerOperationalEmail(env, {
    to: "bookings@myairporttaxini.co.uk",
    subject: `REFUND FAILED: ${record.customerName}, ${record.customerReference || record.paymentReference}`,
    body:
      `Stripe accepted this refund and later failed it. The customer does not have the money.\n` +
      `Booking: ${record.customerReference || record.paymentReference}\nCustomer: ${record.customerName}\nAmount: £${failed.amountGbp.toFixed(2)}\n${failed.reason ? `Reason: ${failed.reason}\n` : ""}` +
      `The money is back in your Stripe balance. Nothing was sent again and the customer was not told.\nOpen the booking in the Owner Dashboard to decide what to do.`,
  }).catch(() => undefined);
}

/**
 * Stripe accepted a refund and later failed it: the money is back in the Stripe balance, not with the
 * customer. Takes it off the booking's refunded total once (by Stripe's refund number), so it can be sent again.
 */
export async function recordRefundFailedAtProcessor(
  env: RefundEnv,
  paymentReference: string,
  failed: { refundId: string; amount: number; reason: string; idempotencyKey: string; at: string },
): Promise<PaidBookingRecord | null> {
  if (!env.TRACKING_STORE) return null;
  const record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!record || record.refundsFailedAtProcessor?.some((r) => r.id === failed.refundId)) return record;
  const total = roundGbp(Math.max(0, amountRefundedOf(record) - failed.amount));
  const cancelled = resolveOperationalStatus(record) === "cancelled";
  const statuses = nextBookingStatuses({ cancelBooking: cancelled, previouslyCancelled: cancelled, amountPaid: amountPaidOf(record), amountRefundedAfter: total });
  const updated: PaidBookingRecord = {
    ...record,
    amountRefunded: total,
    paymentStatus: statuses.paymentStatus,
    status: statuses.status,
    refundAmountLabel: total > 0 ? formatPaidAmount(total, record.currency || "GBP") : undefined,
    refundedAt: total > 0 ? record.refundedAt : undefined,
    refundsFailedAtProcessor: [...(record.refundsFailedAtProcessor ?? []), { id: failed.refundId, amount: failed.amount, at: failed.at }],
    refundHistory: record.refundHistory?.map((e) =>
      failed.idempotencyKey && e.idempotencyKey === failed.idempotencyKey && e.success
        ? { ...e, success: false, operationState: "failed" as const, processorFailedAt: failed.at, failureDetail: `Stripe accepted this refund and later failed it${failed.reason ? `: ${failed.reason}` : ""}.` }
        : e,
    ),
  };
  await persistRecord(env, updated, record.tripDate);
  return getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
}

async function failRefund(
  env: RefundEnv,
  record: PaidBookingRecord,
  auditId: string,
  paymentReference: string,
  failureDetail: string,
  extra: Partial<RefundAuditEntry>,
  initialTripDate: string,
): Promise<void> {
  const completedAt = new Date().toISOString();
  const failed = patchAuditEntry(record, auditId, {
    ...extra,
    operationState: "failed",
    completedAt,
    success: false,
    failureDetail,
    customerEmailStatus: "skipped",
    ownerEmailStatus: "pending",
  });
  await persistRecord(env, failed, initialTripDate);
}

async function finishUncertainRefund(
  env: RefundEnv,
  record: PaidBookingRecord,
  prior: RefundAuditEntry,
  ctx: {
    paymentReference: string;
    cancelBooking: boolean;
    reasonCategory: RefundReasonCategory;
    customerFacingReason?: string;
    actionKind: RefundActionKind;
    initialTripDate: string;
    holdCustomerEmailUntilStripeConfirms?: boolean;
    onProcessorAccepted?: (info: {
      auditId: string;
      sumUpRefunded: boolean;
    }) => Promise<void>;
  },
): Promise<RefundIssueResult> {
  const sumUpApiKey = env.SUMUP_API_KEY?.trim() ?? "";
  const sumUpMerchantCode = env.SUMUP_MERCHANT_CODE?.trim() ?? "";
  const warnings: string[] = [];

  if (sumUpApiKey) {
    const reconciled = await reconcileRecordWithSumUp(
      env,
      record,
      sumUpApiKey,
      sumUpMerchantCode,
      ctx.initialTripDate,
    );
    record = reconciled.record;
  }

  const paidAfter = amountPaidOf(record);
  const cumulative = amountRefundedOf(record);
  const intendedRefund = prior.refundAmount;
  const moneyMoved =
    intendedRefund > 0 &&
    cumulative >= roundGbp((prior.cumulativeRefundedAmount ?? 0) + intendedRefund - 0.001);

  if (moneyMoved || prior.operationState === "processor_accepted") {
    const cancelBooking = prior.cancelBooking ?? ctx.cancelBooking;
    const statuses = nextBookingStatuses({
      cancelBooking,
      previouslyCancelled: resolveOperationalStatus(record) === "cancelled",
      amountPaid: paidAfter,
      amountRefundedAfter: cumulative,
    });

    record = {
      ...record,
      amountRefunded: cumulative,
      operationalStatus: statuses.operationalStatus,
      paymentStatus: statuses.paymentStatus,
      status: statuses.status,
      refundAmountLabel:
        cumulative > 0
          ? formatPaidAmount(cumulative, record.currency || "GBP")
          : record.refundAmountLabel,
    };

    if (!prior.processorAcceptedAt) {
      record = patchAuditEntry(record, prior.id, {
        operationState: "processor_accepted",
        processorAcceptedAt: new Date().toISOString(),
        ...(isStripePaymentIntentId(record.transactionId) && prior.refundAmount > 0.005 && !prior.idempotencyKey.startsWith("up-") ? { processorStatus: "unknown" as const } : {}),
        success: true,
        cumulativeRefundedAmount: cumulative,
        remainingBalance: remainingRefundableBalance(paidAfter, cumulative),
      });
      await persistRecord(env, record, ctx.initialTripDate);
    }

    if (ctx.onProcessorAccepted) {
      await ctx.onProcessorAccepted({
        auditId: prior.id,
        sumUpRefunded: prior.refundAmount > 0,
      });
    }

    return await completeRefundSideEffects(env, {
      record,
      auditId: prior.id,
      paymentReference: ctx.paymentReference,
      refundAmount: prior.refundAmount,
      holdCustomerEmailUntilStripeConfirms: ctx.holdCustomerEmailUntilStripeConfirms === true,
      refundAmountLabel: formatPaidAmount(prior.refundAmount, prior.currency),
      cancelBooking,
      cancelLeg: prior.cancelledLeg,
      trackingToken: prior.cancelledTrackingToken,
      reasonCategory: prior.reasonCategory ?? ctx.reasonCategory,
      customerFacingReason: prior.customerFacingReason ?? ctx.customerFacingReason,
      actionKind: prior.actionKind ?? ctx.actionKind,
      within24h:
        prior.within24HoursOfPickup ?? (cancellationStatus(record) === "non_refundable"),
      warnings,
      initialTripDate: ctx.initialTripDate,
      sumUpRefunded: prior.refundAmount > 0,
      alreadyProcessed: true,
    });
  }

  record = patchAuditEntry(record, prior.id, {
    operationState: "reconciliation_required",
    failureDetail: "Prior refund attempt uncertain — SumUp totals do not show the expected refund.",
  });
  await persistRecord(env, record, ctx.initialTripDate);

  return {
    ok: false,
    paymentReference: ctx.paymentReference,
    error:
      "A prior refund attempt is still uncertain. Check SumUp and retry with the same idempotency key.",
    auditId: prior.id,
    warnings,
  };
}

async function applyOneLegCancelSideEffects(
  env: RefundEnv,
  input: {
    record: PaidBookingRecord;
    paymentReference: string;
    cancelLeg: JourneyCancelLeg;
    trackingToken: string;
    refundAmountLabel: string;
    refundAmount: number;
    warnings: string[];
  },
): Promise<{
  record: PaidBookingRecord;
  calendarCancelled: number;
  trackingMarkedRefunded: boolean;
  cancelledLeg: JourneyCancelLeg;
  cancelledTrackingToken: string;
  cancelledCalendarEventId?: string;
}> {
  const warnings = input.warnings;
  let record = input.record;
  const requestedToken = input.trackingToken.trim();
  const job = trackingStoreConfigured(env.TRACKING_STORE)
    ? await getTrackingJob(env.TRACKING_STORE, requestedToken)
    : null;
  const asserted = assertLegCancelTarget({
    job,
    requestedToken,
    cancelLeg: input.cancelLeg,
    booking: {
      paymentReference: input.paymentReference,
      returnJourney: record.returnJourney,
      tripDate: record.tripDate,
      returnDate: record.returnDate,
      pickupLabel: record.pickupLabel,
      dropoffLabel: record.dropoffLabel,
    },
  });
  if (!asserted.ok) {
    throw new Error(asserted.error);
  }

  const pairedToken = asserted.job.pairedToken?.trim();
  const markGuard = tokensSafeForSingleLegCancel({
    cancelledToken: asserted.job.token,
    markedTokens: [asserted.job.token],
    pairedToken,
  });
  if (!markGuard.ok) {
    throw new Error(markGuard.error);
  }

  let trackingMarkedRefunded = false;
  if (trackingStoreConfigured(env.TRACKING_STORE)) {
    trackingMarkedRefunded = await markTrackingJobRefunded(
      env.TRACKING_STORE,
      asserted.job.token,
      input.refundAmount > 0 ? input.refundAmountLabel : "Cancelled",
      { onlyThisJob: true },
    );
    if (pairedToken) {
      const paired = await getTrackingJob(env.TRACKING_STORE, pairedToken);
      if (paired?.refundedAt && paired.refundedAt !== asserted.job.refundedAt) {
        // Paired job already had its own earlier refund — leave it.
      } else if (paired && !paired.refundedAt) {
        // Confirm we did not stamp the other leg.
      }
      if (paired && !asserted.job.refundedAt && paired.token === asserted.job.token) {
        throw new Error("Refusing to continue — paired token collided with the cancelled job.");
      }
    }
  }

  let calendarCancelled = 0;
  let cancelledCalendarEventId: string | undefined;
  const storedPick = pickStoredCalendarEventIdForLeg({
    cancelLeg: input.cancelLeg,
    jobCalendarEventId: asserted.job.calendarEventId,
    calendarEventIdsByLeg: record.calendarEventIdsByLeg,
  });
  let eventId = storedPick.eventId;

  if (
    !eventId &&
    calendarConfigured(env) &&
    (record.calendarEventIds?.length ?? 0) > 0
  ) {
    try {
      const serviceAccount = parseServiceAccountJson(
        env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
      );
      const accessToken = await getGoogleAccessToken(serviceAccount);
      const calendarId = env.GOOGLE_CALENDAR_ID!.trim();
      const otherIds = new Set(
        otherCalendarEventIds({
          calendarEventIds: record.calendarEventIds,
          calendarEventIdsByLeg: record.calendarEventIdsByLeg,
        }),
      );
      for (const candidate of record.calendarEventIds) {
        const id = candidate.trim();
        if (!id) continue;
        const event = await getCalendarEvent(accessToken, calendarId, id);
        if (
          event &&
          calendarEventMatchesTrackingJob(event.start?.dateTime, asserted.job)
        ) {
          eventId = id;
          break;
        }
        void otherIds;
      }
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `Calendar lookup for one-leg cancel failed: ${error.message}`
          : "Calendar lookup for one-leg cancel failed",
      );
    }
  }

  const forbidden = otherCalendarEventIds({
    calendarEventIds: record.calendarEventIds,
    calendarEventIdsByLeg: record.calendarEventIdsByLeg,
    keepEventId: eventId,
  });
  if (eventId && forbidden.includes(eventId)) {
    eventId = null;
    warnings.push("Refused to cancel a calendar event that is also mapped to the other leg.");
  }

  if (eventId && calendarConfigured(env)) {
    try {
      const serviceAccount = parseServiceAccountJson(
        env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
      );
      const accessToken = await getGoogleAccessToken(serviceAccount);
      const refundNote =
        `${input.refundAmount > 0 ? `Refunded: ${input.refundAmountLabel}` : "Cancelled without refund"}\n` +
        `Reference: ${input.paymentReference}\n` +
        `Cancelled leg: ${input.cancelLeg}\n` +
        `Tracking token: ${asserted.job.token}\n` +
        `Cancelled at: ${new Date().toISOString()}`;
      const result = await cancelCalendarEvents(
        accessToken,
        env.GOOGLE_CALENDAR_ID!.trim(),
        [eventId],
        { refundNote },
      );
      calendarCancelled = result.cancelled;
      cancelledCalendarEventId = eventId;
      if (result.errors.length > 0) {
        warnings.push(...result.errors.map((message) => `Calendar: ${message}`));
      }
    } catch (error) {
      warnings.push(
        error instanceof Error ? error.message : "Calendar cancellation failed",
      );
    }
  } else if (calendarConfigured(env) && (record.calendarEventIds?.length ?? 0) > 0) {
    warnings.push(
      `Could not uniquely identify the ${input.cancelLeg} calendar event — no calendar event was cancelled.`,
    );
  }
  await removeFlightyFlightEvents(env, input.paymentReference, input.cancelLeg);

  const now = new Date().toISOString();
  const cancelledLegs = nextCancelledLegs(record.cancelledLegs, input.cancelLeg);
  const wholeBookingNowCancelled = bothReturnLegsCancelled(
    cancelledLegs,
    record.returnJourney,
  );
  const statuses = nextBookingStatuses({
    cancelBooking: wholeBookingNowCancelled,
    previouslyCancelled: resolveOperationalStatus(record) === "cancelled",
    amountPaid: amountPaidOf(record),
    amountRefundedAfter: amountRefundedOf(record),
  });

  record = {
    ...record,
    cancelledLegs,
    calendarEventIdsByLeg: {
      ...(record.calendarEventIdsByLeg ?? {}),
      ...(asserted.job.calendarEventId
        ? { [input.cancelLeg]: asserted.job.calendarEventId }
        : eventId
          ? { [input.cancelLeg]: eventId }
          : {}),
    },
    ...(input.cancelLeg === "outbound" ? { outboundCancelledAt: record.outboundCancelledAt ?? now } : {}),
    ...(input.cancelLeg === "return" ? { returnCancelledAt: record.returnCancelledAt ?? now } : {}),
    operationalStatus: statuses.operationalStatus,
    paymentStatus: statuses.paymentStatus,
    status: statuses.status,
    ...(wholeBookingNowCancelled ? { cancelledAt: record.cancelledAt ?? now } : {}),
  };

  return {
    record,
    calendarCancelled,
    trackingMarkedRefunded,
    cancelledLeg: input.cancelLeg,
    cancelledTrackingToken: asserted.job.token,
    cancelledCalendarEventId,
  };
}

async function completeRefundSideEffects(
  env: RefundEnv,
  input: {
    record: PaidBookingRecord;
    auditId: string;
    paymentReference: string;
    refundAmount: number;
    refundAmountLabel: string;
    cancelBooking: boolean;
    cancelLeg?: JourneyCancelLeg;
    trackingToken?: string;
    reasonCategory: RefundReasonCategory;
    customerFacingReason?: string;
    actionKind: RefundActionKind;
    within24h: boolean;
    warnings: string[];
    initialTripDate: string;
    sumUpRefunded?: boolean;
    alreadyProcessed?: boolean;
    holdCustomerEmailUntilStripeConfirms?: boolean;
  },
): Promise<RefundIssueResult> {
  let record = input.record;
  const warnings = input.warnings;

  let calendarCancelled = 0;
  let trackingMarkedRefunded = false;
  let cancelledLeg: JourneyCancelLeg | undefined;
  let cancelledTrackingToken: string | undefined;
  let cancelledCalendarEventId: string | undefined;

  if (
    input.actionKind === "cancel_leg_partial_refund" &&
    isJourneyCancelLeg(input.cancelLeg) &&
    input.trackingToken?.trim()
  ) {
    try {
      const oneLeg = await applyOneLegCancelSideEffects(env, {
        record,
        paymentReference: input.paymentReference,
        cancelLeg: input.cancelLeg,
        trackingToken: input.trackingToken.trim(),
        refundAmountLabel: input.refundAmountLabel,
        refundAmount: input.refundAmount,
        warnings,
      });
      record = oneLeg.record;
      calendarCancelled = oneLeg.calendarCancelled;
      trackingMarkedRefunded = oneLeg.trackingMarkedRefunded;
      cancelledLeg = oneLeg.cancelledLeg;
      cancelledTrackingToken = oneLeg.cancelledTrackingToken;
      cancelledCalendarEventId = oneLeg.cancelledCalendarEventId;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? `One-leg cancel side effects failed after money movement: ${error.message}`
          : "One-leg cancel side effects failed after money movement",
      );
    }
  } else if (input.cancelBooking) {
    // Whole booking cancelled and every penny refunded: give the customer their promo code back.
    if (record.promoCode && !record.isRefundTest) {
      const gross = grossAmountCollectedOf(record);
      const fullyRefunded =
        netAmountRetainedOf(record) <= 0.005 || input.refundAmount + 0.005 >= gross;
      if (fullyRefunded) {
        const reinstated = await reinstatePromoForCancelledBooking(env, {
          promoCode: record.promoCode,
          bookingReference: record.customerReference || record.paymentReference,
          refundedGbp: gross,
          paidGbp: gross,
        });
        if (reinstated) warnings.push(`Promo code ${record.promoCode} is usable again (booking fully refunded).`);
      }
    }
    if (calendarConfigured(env) && record.calendarEventIds.length > 0) {
      try {
        const serviceAccount = parseServiceAccountJson(
          env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!,
        );
        const accessToken = await getGoogleAccessToken(serviceAccount);
        const refundNote =
          `${input.refundAmount > 0 ? `Refunded: ${input.refundAmountLabel}` : "Cancelled without refund"}\n` +
          `Reference: ${input.paymentReference}\n` +
          `Cancelled at: ${new Date().toISOString()}`;
        const result = await cancelCalendarEvents(
          accessToken,
          env.GOOGLE_CALENDAR_ID!.trim(),
          record.calendarEventIds,
          { refundNote },
        );
        calendarCancelled = result.cancelled;
        if (result.errors.length > 0) {
          warnings.push(...result.errors.map((message) => `Calendar: ${message}`));
        }
      } catch (error) {
        warnings.push(
          error instanceof Error ? error.message : "Calendar cancellation failed",
        );
      }
    } else if (calendarConfigured(env)) {
      warnings.push("No stored calendar event ids — calendar entry may remain");
    }
    await removeFlightyFlightEvents(env, input.paymentReference);
    // Concerts & Events: the main booking's other journey jobs are closed with it (no money moves).
    if ((record.eventJourneyCount ?? 0) > 1 && !isEventJourneyChild(record)) {
      try {
        const closed = await closeCancelledEventJourneys(env, record, {
          auditId: input.auditId,
          label: input.refundAmount > 0 ? `Refunded: ${input.refundAmountLabel}` : "Cancelled without refund",
        });
        calendarCancelled += closed.calendarEventsCancelled;
        warnings.push(...closed.warnings);
      } catch (error) {
        warnings.push(
          error instanceof Error
            ? `Closing the other journeys of this event booking failed: ${error.message}`
            : "Closing the other journeys of this event booking failed",
        );
      }
    }
  }

  // Tracking jobs: mark on operational cancel, AND on owner isRefundTest keep-active
  // refunds (refund-test UI forces cancelBooking=false so isolation jobs would
  // otherwise never receive refundedAt). Real customer keep-active refunds are
  // unchanged — journey can remain live without stamping tracking refunded.
  const shouldMarkTrackingRefunded = shouldMarkTrackingJobsOnRefundSideEffects({
    cancelBooking: input.cancelBooking,
    isRefundTest: record.isRefundTest,
  });
  if (shouldMarkTrackingRefunded && trackingStoreConfigured(env.TRACKING_STORE)) {
    const paymentRef = input.paymentReference.trim();
    const jobsByRef = await findTrackingJobsByPaymentReference(
      env.TRACKING_STORE,
      paymentRef,
    );
    const tokens = new Set<string>(jobsByRef.map((job) => job.token));

    // trackingToken is only a hint — verify it belongs to this paymentReference.
    const hintedToken = record.trackingToken?.trim();
    if (hintedToken) {
      const hinted = await getTrackingJob(env.TRACKING_STORE, hintedToken);
      if (hinted && hinted.paymentReference?.trim() === paymentRef) {
        tokens.add(hinted.token);
      } else if (hinted && hinted.paymentReference?.trim()) {
        warnings.push(
          `Skipped tracking token ${hintedToken.slice(0, 8)}… — paymentReference mismatch (not mutating other booking)`,
        );
      }
    }

    if (tokens.size === 0 && hintedToken) {
      // Legacy jobs with no paymentReference on the tracking record: mark only that token.
      const hinted = await getTrackingJob(env.TRACKING_STORE, hintedToken);
      if (hinted && !hinted.paymentReference?.trim()) {
        tokens.add(hinted.token);
      }
    }

    for (const token of tokens) {
      const ok = await markTrackingJobRefunded(
        env.TRACKING_STORE,
        token,
        input.refundAmount > 0 ? input.refundAmountLabel : "Cancelled",
      );
      if (ok) trackingMarkedRefunded = true;
    }
  }

  const paidAfter = amountPaidOf(record);
  const cumulative = amountRefundedOf(record);
  const remainingAfter = remainingRefundableBalance(paidAfter, cumulative);
  const operationalAfter = resolveOperationalStatus(record);

  const emailBundle = withMovedBookingWording(buildCustomerCancellationEmails(
    {
      customerName: record.customerName,
      paymentReference: record.paymentReference,
      customerReference: record.customerReference,
      refundAmount: input.refundAmountLabel,
      refundAmountValue: input.refundAmount,
      originalAmount: formatPaidAmount(paidAfter, record.currency || "GBP"),
      originalAmountValue: paidAfter,
      cumulativeRefunded: formatPaidAmount(cumulative, record.currency || "GBP"),
      remainingPaid: formatPaidAmount(remainingAfter, record.currency || "GBP"),
      // Concerts & Events: cancelling the main booking cancels every journey, so say so.
      tripLabel: input.cancelBooking ? eventBookingCancelLabel(record) : record.tripLabel,
      pickupLabel: record.pickupLabel,
      dropoffLabel: record.dropoffLabel,
      tripDate: record.tripDate,
      tripTime: record.tripTime,
      cancelBooking: input.cancelBooking,
      within24h: input.within24h,
      reasonCategory: input.reasonCategory,
      customerFacingReason: input.customerFacingReason,
      bookingRemainsActive: operationalAfter === "confirmed",
      actionKind: input.actionKind,
      cancelledLeg,
      ownerNotes: (record.refundHistory ?? []).find((e) => e.id === input.auditId)?.ownerNotes,
      auditId: input.auditId,
      sumUpTransactionId: record.transactionId,
      cumulativeRefundedValue: cumulative,
      amountRetained: formatPaidAmount(remainingAfter, record.currency || "GBP"),
      cancellationReceivedAt: (record.refundHistory ?? []).find((e) => e.id === input.auditId)
        ?.cancellationReceivedAt,
      meetGreetRefund:
        typeof record.meetGreetFeeGbp === "number" &&
        record.meetGreetFeeGbp > 0 &&
        Math.abs(record.meetGreetFeeGbp - input.refundAmount) < 0.01,
      paymentStatusAfter: record.paymentStatus,
      operationalStatusAfter: operationalAfter,
      initiatedBy:
        (record.refundHistory ?? []).find((e) => e.id === input.auditId)?.initiatedBy ?? "owner",
    },
    BUSINESS_NAME,
  ), cancellationDeadlineWasKept(record));
  if (!emailBundle.customer && (record.refundHistory ?? []).some((e) => e.id === input.auditId && e.refundReviewedByOwner)) {
    warnings.push("The standard emails don't cover this decision, so the customer hasn't been emailed. Please message them yourself.");
  }

  let customerEmailSent = false;
  let ownerEmailSent = false;
  let customerEmailStatus: RefundAuditEntry["customerEmailStatus"] = "skipped";
  let ownerEmailStatus: RefundAuditEntry["ownerEmailStatus"] = "skipped";

  // A refund after an unsuccessful pickup: the standard email says the journey "remains booked",
  // which is wrong here, and customer messages about the incident need the owner's approval first.
  const unsuccessfulPickupRefund =
    Boolean(record.unsuccessfulPickups?.length) && !input.cancelBooking && !cancelledLeg;
  // Owner £1 live refund tests: suppress customer-facing cancellation/refund emails.
  const suppressCustomerEmails = record.isRefundTest === true || unsuccessfulPickupRefund;

  // Owner decision (8 Dec 2026): one journey of a return cancelled with no refund also gets a
  // cancellation confirmation (naming the cancelled journey, confirming no refund is due and that
  // the other journey is still booked). There is no existing email for this case, so it is sent
  // only through the Email Centre, when "cancellation_confirmation" is live.
  const legNoRefund =
    !emailBundle.customer &&
    cancelledLeg &&
    input.refundAmount <= 0 &&
    routeToEmailCentre(env as unknown as EmailCentreEnv, CANCELLATION_EMAIL_TYPE, { to: record.customerEmail, isTest: false })
      ? {
          subject: "",
          text: `Hi ${(record.customerName ?? "").trim().split(/\s+/)[0] || "there"},\n\nCustomer: ${record.customerName}\nBooking reference: ${normalizeCustomerBookingReference(record.customerReference ?? "") || record.paymentReference}`,
          html: "",
        }
      : null;
  const customerExisting = emailBundle.customer ?? legNoRefund;

  // Owner decision (16 Dec 2026): the customer's refund email waits until Stripe confirms the refund
  // succeeded. A Stripe refund still "unknown" or "pending" here has its email built and held; it is
  // sent by the status follower when Stripe reports success, and dropped if the refund fails.
  const auditNow = (record.refundHistory ?? []).find((e) => e.id === input.auditId);
  const waitForStripe =
    input.holdCustomerEmailUntilStripeConfirms === true &&
    input.refundAmount > 0.005 &&
    (auditNow?.processorStatus === "unknown" || auditNow?.processorStatus === "pending");

  if (customerExisting && !suppressCustomerEmails) {
    // Email migration stages 5 / 6: the branded confirmation through the Email Centre once its
    // type is live ("cancellation_confirmation" when the booking or a journey is cancelled,
    // "refund_confirmation" when it stays booked); otherwise the existing sender, unchanged.
    // One email per refund action (send key = payment + audit id): a retry or recovery run never
    // sends a second copy. A held email is recorded as "pending", never as "sent".
    // A journey cancelled (whole booking or one journey of a return) is a cancellation email.
    const centreType = input.cancelBooking || cancelledLeg ? CANCELLATION_EMAIL_TYPE : REFUND_EMAIL_TYPE;
    const viaCentre = routeToEmailCentre(env as unknown as EmailCentreEnv, centreType, { to: record.customerEmail, isTest: false });
    const held: HeldRefundEmail = viaCentre
      ? {
          via: "centre",
          type: centreType,
          sendKey: `refund-email-${record.paymentReference}-${input.auditId}`,
          to: record.customerEmail,
          toName: record.customerName,
          ref: record.customerReference || record.paymentReference,
          email: buildCancellationRefundBrandedEmail(customerExisting, {
            cancelBooking: input.cancelBooking,
            ...(cancelledLeg ? { cancelledLeg } : {}),
            cancelledLegsAfter: record.cancelledLegs ?? [],
            outbound: { date: record.tripDate, time: record.tripTime, from: record.pickupLabel, to: record.dropoffLabel },
            // The return journey runs from the drop-off back to the pickup.
            // Concerts & Events bookings keep the existing journey wording ("all N journeys").
            ...(record.returnJourney && record.returnDate && !(record.eventJourneyCount ?? 0)
              ? { return: { date: record.returnDate, time: record.returnTime ?? "", from: record.dropoffLabel, to: record.pickupLabel } }
              : {}),
            refundAmountValue: input.refundAmount,
            cumulativeRefundedValue: cumulative,
            originalAmountValue: paidAfter,
            bookingReference: normalizeCustomerBookingReference(record.customerReference ?? "") || record.paymentReference,
          }),
        }
      : {
          via: "direct",
          to: record.customerEmail,
          toName: record.customerName,
          subject: customerExisting.subject,
          body: customerExisting.text,
          htmlBody: customerExisting.html,
        };
    if (waitForStripe && env.TRACKING_STORE) {
      await withKvRetry(() => env.TRACKING_STORE!.put(heldRefundEmailKey(record.paymentReference, input.auditId), JSON.stringify(held), { expirationTtl: HELD_EMAIL_TTL_S }));
      customerEmailStatus = "waiting_for_stripe";
    } else {
    const customerEmailResult = await sendHeldRefundEmail(env, held);
    customerEmailSent = customerEmailResult.sent;
    customerEmailStatus = customerEmailResult.sent ? "sent" : "held" in customerEmailResult && customerEmailResult.held ? "pending" : "failed";
    if (!customerEmailResult.sent) {
      warnings.push(
        customerEmailResult.error
          ? `Customer email failed: ${customerEmailResult.error}`
          : "Customer email failed",
      );
    }
    }
  } else if (suppressCustomerEmails) {
    customerEmailStatus = "skipped";
    warnings.push(
      unsuccessfulPickupRefund
        ? "The customer was not emailed. You can send the neutral message from the incident."
        : "Refund test — customer refund/cancellation email suppressed.",
    );
  }

  const ownerEmail =
    emailBundle.owner ??
    buildOwnerRefundConfirmationEmail(
      {
        customerName: record.customerName,
        paymentReference: record.paymentReference,
        refundAmount: input.refundAmountLabel,
        tripLabel: record.tripLabel,
        pickupLabel: record.pickupLabel,
        dropoffLabel: record.dropoffLabel,
        tripDate: record.tripDate,
        tripTime: record.tripTime,
      },
      BUSINESS_NAME,
    );

  const ownerEmailResult = await trySendOwnerOperationalEmail(env, {
    to: "bookings@myairporttaxini.co.uk",
    subject: ownerEmail.subject,
    body: ownerEmail.body,
  });
  ownerEmailSent = ownerEmailResult.sent;
  ownerEmailStatus = ownerEmailResult.sent ? "sent" : "failed";
  if (!ownerEmailResult.sent) {
    warnings.push(
      ownerEmailResult.error ? `Owner email failed: ${ownerEmailResult.error}` : "Owner email failed",
    );
  }

  const completedAt = new Date().toISOString();
  record = patchAuditEntry(record, input.auditId, {
    completedAt,
    operationState: "completed",
    success: true,
    customerEmailStatus,
    ownerEmailStatus,
    cumulativeRefundedAmount: cumulative,
    remainingBalance: remainingAfter,
    amountRetained: remainingAfter,
    bookingStatusAfter: record.status,
    sumUpTransactionId: record.transactionId,
    sumUpReference: record.transactionId,
    cancelledLeg,
    cancelledTrackingToken,
    cancelledCalendarEventId,
  });
  await persistRecord(env, record, input.initialTripDate);

  return {
    ok: true,
    ...(input.alreadyProcessed ? { alreadyProcessed: true } : {}),
    paymentReference: input.paymentReference,
    refundAmount: input.refundAmountLabel,
    refundAmountValue: input.refundAmount,
    cumulativeRefunded: cumulative,
    remainingBalance: remainingAfter,
    status: record.status,
    cancelBooking: input.cancelBooking,
    cancelledLeg,
    cancelledTrackingToken,
    cancelledCalendarEventId,
    sumUpRefunded: input.sumUpRefunded ?? false,
    calendarCancelled,
    calendarDeleted: calendarCancelled,
    trackingRemoved: trackingMarkedRefunded,
    trackingMarkedRefunded,
    customerEmailSent,
    ownerEmailSent,
    auditId: input.auditId,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function buildLegacyPaidBookingRecord(
  env: RefundEnv,
  paymentReference: string,
  trackingToken?: string,
): Promise<PaidBookingRecord | null> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return null;
  }

  let trackingJob =
    trackingToken?.trim()
      ? await getTrackingJob(env.TRACKING_STORE, trackingToken.trim())
      : null;

  if (
    trackingJob &&
    paymentReference &&
    trackingJob.paymentReference?.trim() &&
    trackingJob.paymentReference.trim() !== paymentReference.trim()
  ) {
    trackingJob = null;
  }

  if (!trackingJob) {
    trackingJob = await findTrackingJobByPaymentReference(env.TRACKING_STORE, paymentReference);
  }

  if (!trackingJob) {
    return null;
  }

  const resolvedReference = trackingJob.paymentReference?.trim() || paymentReference;
  let transactionId: string | undefined;
  let amount = 0;
  let currency = "GBP";
  let amountPaidLabel = "Unknown";

  if (env.SUMUP_API_KEY?.trim() && env.SUMUP_MERCHANT_CODE?.trim()) {
    try {
      const transaction = await resolveSumUpTransactionForRefund(
        env.SUMUP_API_KEY.trim(),
        env.SUMUP_MERCHANT_CODE.trim(),
        resolvedReference,
      );
      if (transaction?.id) {
        transactionId = transaction.id;
        if (typeof transaction.amount === "number") {
          amount = transaction.amount;
          currency = transaction.currency ?? "GBP";
          amountPaidLabel = formatPaidAmount(amount, currency);
        }
      }
    } catch {
      // best effort
    }
  }

  return {
    paymentReference: resolvedReference,
    checkoutId: "",
    transactionId,
    transactionCode: resolvedReference,
    amount,
    currency,
    amountPaidLabel,
    amountRefunded: 0,
    customerName: trackingJob.customerName,
    customerEmail: trackingJob.customerEmail ?? "",
    mobileNumber: trackingJob.customerMobile,
    tripLabel: "Airport transfer",
    pickupLabel: trackingJob.pickupLabel,
    dropoffLabel: trackingJob.dropoffLabel,
    returnJourney: false,
    tripDate: trackingJob.tripDate,
    tripTime: trackingJob.tripTime,
    trackingToken: trackingJob.token,
    calendarEventIds: [],
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: trackingJob.createdAt,
  };
}

export async function savePaidBookingRecordFromConfirm(input: {
  env: RefundEnv;
  booking: PaidBookingDetails;
  checkoutId: string;
  transactionId?: string;
  transactionCode?: string;
  amount: number;
  currency: string;
  amountPaidLabel: string;
  paymentReference: string;
  trackingToken?: string;
  calendarEventIds: string[];
  calendarEventIdsByLeg?: {
    outbound?: string;
    return?: string;
  };
  personalQuoteCode?: string;
  standardWebsiteAmount?: number;
  personalQuotedAmount?: number;
  isRefundTest?: boolean;
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  totalFare?: number;
  onlineAmountPaid?: number;
  cardBalanceDue?: number;
  cashBalanceDue?: number;
  depositPercentUsed?: number;
  depositMinimumUsed?: number;
}): Promise<string | undefined> {
  if (!paidBookingStoreConfigured(input.env.TRACKING_STORE)) {
    return undefined;
  }
  // Journey time (16 Dec 2026): a booking saved at payment without a road time (personal quotes, events,
  // golf, owner bookings) has its route measured now, so its reservation protects the real journey. The
  // reservation step reads the saved booking. If measuring fails, the reservation uses a cautious estimate.
  if (!(Number(input.booking.routeDurationMinutes) > 0) && !parseJourneyDurationMinutes(input.booking.journeyDuration)) {
    const measured = await routeFieldsForUnmeasuredBooking(input.env as never, input.booking).catch(() => ({}));
    // In place, so the caller's later reservation step sees the measured time too.
    if (Object.keys(measured).length) Object.assign(input.booking, measured);
  } else {
    // Outbound road time already known: the return leg is still measured on its own (never assumed equal).
    const back = await returnLegFieldsIfMissing(input.env as never, input.booking as never).catch(() => ({}));
    if (Object.keys(back).length) Object.assign(input.booking, back);
  }

  const existing = await getPaidBookingRecord(
    input.env.TRACKING_STORE,
    input.paymentReference,
  );
  const customerReference =
    normalizeCustomerBookingReference(existing?.customerReference ?? "") ||
    (await claimUniqueCustomerBookingReference(
      input.env.TRACKING_STORE,
      input.paymentReference,
    ));

  const record: PaidBookingRecord = {
    paymentReference: input.paymentReference,
    customerReference,
    manageBookingToken: existing?.manageBookingToken,
    checkoutId: input.checkoutId,
    transactionId: input.transactionId,
    transactionCode: input.transactionCode,
    amount: input.totalFare ?? input.amount,
    currency: input.currency,
    amountPaidLabel: input.amountPaidLabel,
    originalAmount: input.onlineAmountPaid ?? input.amount,
    amountRefunded: 0,
    ...(input.booking.bookingType === "bespoke"
      ? { bookingType: "bespoke" as const, bespokeQuoteReference: input.booking.bespokeQuoteReference }
      : {}),
    customerName: input.booking.customerName,
    customerEmail: input.booking.customerEmail,
    mobileNumber: input.booking.mobileNumber,
    tripLabel: input.booking.tripLabel,
    pickupLabel: input.booking.pickupLabel,
    dropoffLabel: input.booking.dropoffLabel,
    returnJourney: input.booking.returnJourney,
    tripDate: input.booking.tripDate,
    tripTime: input.booking.tripTime,
    returnDate: input.booking.returnDate || undefined,
    returnTime: input.booking.returnTime || undefined,
    flightNumber: input.booking.flightNumber || undefined,
    returnFlightNumber: input.booking.returnFlightNumber || undefined,
    passengers: input.booking.passengers,
    suitcases: input.booking.suitcases,
    ...(typeof input.booking.childSeats === "number" && input.booking.childSeats > 0
      ? {
          childSeats: Math.min(2, Math.floor(input.booking.childSeats)),
          childSeatNotes: input.booking.childSeatNotes?.trim() || undefined,
        }
      : {}),
    vehicle: input.booking.vehicle,
    ...(input.booking.pickupPlaceId ? { pickupPlaceId: input.booking.pickupPlaceId } : {}),
    ...(input.booking.dropoffPlaceId ? { dropoffPlaceId: input.booking.dropoffPlaceId } : {}),
    journeyDistance: input.booking.journeyDistance,
    journeyDuration: input.booking.journeyDuration,
    ...(typeof input.booking.pickupLat === "number" && Number.isFinite(input.booking.pickupLat)
      ? { pickupLat: Number(input.booking.pickupLat) }
      : {}),
    ...(typeof input.booking.pickupLng === "number" && Number.isFinite(input.booking.pickupLng)
      ? { pickupLng: Number(input.booking.pickupLng) }
      : {}),
    ...(typeof input.booking.dropoffLat === "number" && Number.isFinite(input.booking.dropoffLat)
      ? { dropoffLat: Number(input.booking.dropoffLat) }
      : {}),
    ...(typeof input.booking.dropoffLng === "number" && Number.isFinite(input.booking.dropoffLng)
      ? { dropoffLng: Number(input.booking.dropoffLng) }
      : {}),
    ...(Number.isFinite(Number(input.booking.routeDistanceKm))
      ? { routeDistanceKm: Number(input.booking.routeDistanceKm) }
      : {}),
    ...(Number.isFinite(Number(input.booking.routeDurationMinutes))
      ? { routeDurationMinutes: Number(input.booking.routeDurationMinutes) }
      : {}),
    ...(Number((input.booking as { returnRouteDurationMinutes?: number | null }).returnRouteDurationMinutes) > 0
      ? { returnRouteDurationMinutes: Number((input.booking as { returnRouteDurationMinutes?: number | null }).returnRouteDurationMinutes) }
      : {}),
    isAirportTrip: input.booking.isAirportTrip,
    airportCode: input.booking.airportCode,
    isFromAirport: input.booking.isFromAirport,
    ...(typeof input.booking.expressDropOffSelected === "boolean"
      ? { expressDropOffSelected: input.booking.expressDropOffSelected }
      : {}),
    ...(typeof input.booking.expressDropOffFee === "number" &&
    Number.isFinite(input.booking.expressDropOffFee)
      ? {
          expressDropOffFee:
            Math.round(Number(input.booking.expressDropOffFee) * 100) / 100,
        }
      : {}),
    ...(input.booking.expressDropOffAirport === "BFS" ||
    input.booking.expressDropOffAirport === "BHD"
      ? { expressDropOffAirport: input.booking.expressDropOffAirport }
      : input.booking.expressDropOffAirport === null
        ? { expressDropOffAirport: null }
        : {}),
    terminalAccessChoices: input.booking.terminalAccessChoices,
    terminalAccessVisits: input.booking.terminalAccessVisits,
    ...(input.booking.outboundAirportAccessOption === "express" ||
    input.booking.outboundAirportAccessOption === "free" ||
    input.booking.outboundAirportAccessOption === "meet-greet"
      ? { outboundAirportAccessOption: input.booking.outboundAirportAccessOption }
      : {}),
    ...(input.booking.returnAirportAccessOption === "express" ||
    input.booking.returnAirportAccessOption === "free" ||
    input.booking.returnAirportAccessOption === "meet-greet"
      ? { returnAirportAccessOption: input.booking.returnAirportAccessOption }
      : {}),
    ...(typeof input.booking.meetGreetFeeGbp === "number" ? { meetGreetFeeGbp: input.booking.meetGreetFeeGbp } : {}),
    ...(typeof input.booking.outboundAirportAccessChargeGbp === "number" &&
    Number.isFinite(input.booking.outboundAirportAccessChargeGbp)
      ? {
          outboundAirportAccessChargeGbp:
            Math.round(Number(input.booking.outboundAirportAccessChargeGbp) * 100) / 100,
        }
      : {}),
    ...(typeof input.booking.returnAirportAccessChargeGbp === "number" &&
    Number.isFinite(input.booking.returnAirportAccessChargeGbp)
      ? {
          returnAirportAccessChargeGbp:
            Math.round(Number(input.booking.returnAirportAccessChargeGbp) * 100) / 100,
        }
      : {}),
    ...(input.booking.expressDropOffAirport === "BFS" ||
    input.booking.expressDropOffAirport === "BHD" ||
    input.booking.airportAccessOption === "meet-greet" ||
    input.booking.outboundAirportAccessOption === "meet-greet" ||
    input.booking.returnAirportAccessOption === "meet-greet" ||
    typeof input.booking.expressDropOffSelected === "boolean"
      ? {
          airportAccessOption:
            input.booking.airportAccessOption === "meet-greet" ||
            input.booking.outboundAirportAccessOption === "meet-greet" ||
            input.booking.returnAirportAccessOption === "meet-greet"
              ? "meet-greet"
              : input.booking.airportAccessOption === "express" ||
                  input.booking.airportAccessOption === "free"
                ? input.booking.airportAccessOption
                : input.booking.expressDropOffSelected === true
                  ? "express"
                  : input.booking.expressDropOffSelected === false
                    ? "free"
                    : typeof input.booking.expressDropOffFee === "number" &&
                        input.booking.expressDropOffFee > 0
                      ? "express"
                      : null,
        }
      : {}),
    termsAcceptedAt: input.booking.termsAcceptedAt,
    termsVersion: input.booking.termsVersion,
    cancellationPolicyVersion: input.booking.cancellationPolicyVersion,
    attribution: input.booking.attribution,
    ...(input.booking.heardAbout ? { heardAbout: input.booking.heardAbout } : {}),
    trackingToken: input.trackingToken,
    calendarEventIds: input.calendarEventIds,
    ...(input.calendarEventIdsByLeg ? { calendarEventIdsByLeg: input.calendarEventIdsByLeg } : {}),
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: existing?.createdAt || new Date().toISOString(),
    ...(input.isRefundTest ? { isRefundTest: true } : {}),
    ...(input.personalQuoteCode ? { personalQuoteCode: input.personalQuoteCode } : {}),
    ...(typeof input.standardWebsiteAmount === "number"
      ? { standardWebsiteAmount: input.standardWebsiteAmount }
      : {}),
    ...(typeof input.personalQuotedAmount === "number"
      ? { personalQuotedAmount: input.personalQuotedAmount }
      : {}),
    ...(input.paymentMethod ? { paymentMethod: input.paymentMethod } : {}),
    ...(typeof input.totalFare === "number" ? { totalFare: input.totalFare } : {}),
    ...(typeof input.onlineAmountPaid === "number"
      ? { onlineAmountPaid: input.onlineAmountPaid }
      : {}),
    ...(typeof input.cashBalanceDue === "number"
      ? { cashBalanceDue: input.cashBalanceDue }
      : {}),
    ...(input.paymentMethod === "DEPOSIT_CASH"
      ? { cashCollected: false }
      : {}),
    ...(input.paymentMethod === "DEPOSIT_CARD_BALANCE"
      ? {
          cardBalance: existing?.cardBalance ?? {
            status: "scheduled" as const,
            depositPercentUsed: input.depositPercentUsed ?? 20,
            balanceAtBookingGbp:
              typeof input.cardBalanceDue === "number" ? input.cardBalanceDue : 0,
          },
        }
      : {}),
    ...(typeof input.depositPercentUsed === "number"
      ? { depositPercentUsed: input.depositPercentUsed }
      : {}),
    ...(typeof input.depositMinimumUsed === "number"
      ? { depositMinimumUsed: input.depositMinimumUsed }
      : {}),
    ...(input.booking.returnOfferOriginalPaymentReference?.trim()
      ? {
          returnOfferOriginalPaymentReference:
            input.booking.returnOfferOriginalPaymentReference.trim(),
        }
      : {}),
    ...(typeof input.booking.returnOfferSavingGbp === "number" &&
    Number.isFinite(input.booking.returnOfferSavingGbp)
      ? {
          returnOfferSavingGbp:
            Math.round(Number(input.booking.returnOfferSavingGbp) * 100) / 100,
        }
      : {}),
    ...(input.booking.promoCode?.trim() &&
    typeof input.booking.promoCodeSavingGbp === "number" &&
    Number.isFinite(input.booking.promoCodeSavingGbp)
      ? {
          promoCode: input.booking.promoCode.trim(),
          promoCodeSavingGbp: Math.round(Number(input.booking.promoCodeSavingGbp) * 100) / 100,
          ...(typeof input.booking.promoCodeDiscountRate === "number"
            ? { promoCodeDiscountRate: input.booking.promoCodeDiscountRate }
            : {}),
          ...(typeof input.booking.promoEligibleVehicleFareGbp === "number"
            ? { promoEligibleVehicleFareGbp: input.booking.promoEligibleVehicleFareGbp }
            : {}),
        }
      : {}),
    // Empty Run special price: kept for the owner's records (validated; absent on other bookings).
    ...readEmptyRunBookingFields(input.booking),
    // Smart Journey fare (Stage 2c): validated; absent on other bookings.
    ...readSmartJourneyFields(input.booking),
    ...(typeof input.booking.outboundFare === "number" &&
    Number.isFinite(input.booking.outboundFare) &&
    input.booking.outboundFare > 0 &&
    typeof input.booking.returnFare === "number" &&
    Number.isFinite(input.booking.returnFare) &&
    input.booking.returnFare > 0
      ? {
          outboundFare: Math.round(Number(input.booking.outboundFare) * 100) / 100,
          returnFare: Math.round(Number(input.booking.returnFare) * 100) / 100,
        }
      : {}),
  };

  await savePaidBookingRecord(input.env.TRACKING_STORE, record);
  // 5% loyalty offer: spent only now, with the booking paid and saved. Read from the booking itself, so a
  // short-notice request the owner approved later spends it too. Never blocks the confirmation.
  if (input.booking.returnOfferOriginalPaymentReference) {
    const { redeemLoyaltyOfferForBooking } = await import("./loyalty-offer-claims");
    await redeemLoyaltyOfferForBooking(input.env as never, {
      offerRef: input.booking.returnOfferOriginalPaymentReference,
      bookingReference: input.paymentReference,
      alertOwner: async (subject, body) => {
        await trySendOwnerOperationalEmail(input.env, { to: (input.env as { BOOKING_TO_EMAIL?: string }).BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk", subject, body });
      },
    });
  }
  if (readEmptyRunBookingFields(record).emptyRunSourceBookingId) {
    try {
      // Empty Run: record it against its source booking; alert the owner at once if that
      // booking was cancelled while this customer was paying (the agreed price stands).
      const { recordEmptyRunBookingConfirmed } = await import("./empty-run-dependents");
      await recordEmptyRunBookingConfirmed(input.env as never, record);
    } catch {
      // Never blocks a confirmed payment.
    }
  }
  // Opaque manage-booking token (metadata only — does not burn free amendment quota).
  const withToken = await ensureManageBookingToken(input.env.TRACKING_STORE, {
    ...record,
    manageBookingToken: existing?.manageBookingToken,
  });
  void withToken;
  return customerReference;
}

export const PAID_ANOTHER_WAY_PATH = "/bookings/refund-paid-another-way";
/** Owner only, with the key re-entered: records a payment already made outside Stripe. Never sends one. */
export async function handlePaidAnotherWayRequest(request: Request, env: RefundEnv, origin: string | null): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405, origin);
  if (!ownerAuthorized(request, env)) return json({ ok: false, error: "Owner sign-in required." }, 401, origin);
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const checked = checkPaidAnotherWay(body, londonYmd());
  if (!checked.ok) return json({ ok: false, error: checked.error, field: checked.field }, 400, origin);
  if (!verifyConfirmOwnerKey(env, String(body.confirmOwnerKey ?? "").trim())) return json({ ok: false, error: "Re-enter your owner key to record this.", field: "confirmOwnerKey" }, 401, origin);
  if (!env.REFUND_COORDINATOR) return json({ ok: false, error: "Not available." }, 503, origin);
  const stub = env.REFUND_COORDINATOR.get(env.REFUND_COORDINATOR.idFromName(checked.input.paymentReference.toLowerCase()));
  const response = await stub.fetch(new Request("https://refund-coordinator/paid-another-way", { method: "POST", body: JSON.stringify(checked.input) }));
  const result = (await response.json()) as PaidAnotherWayResult;
  if (!result.ok) return json({ ok: false, error: result.error }, response.status, origin);
  // If the refund was for an unsuccessful pickup, the incident shows it too. A repeat tap finishes this if it fails.
  const db = (env as { DRIVER_DB?: unknown }).DRIVER_DB;
  if (db) await noteIncidentPaidAnotherWay(env, checked.input.paymentReference, result.entry);
  const record = env.TRACKING_STORE ? await getPaidBookingRecord(env.TRACKING_STORE, checked.input.paymentReference) : null;
  return json({ ok: true, alreadyRecorded: result.alreadyRecorded, amountRefunded: result.amountRefunded, ...(record ? { progress: refundProgressOf(record), status: record.status, paymentStatus: record.paymentStatus } : {}) }, 200, origin);
}

export const REFUND_STATUS_PATH = "/bookings/refund-status";
/** Owner only: asks Stripe how this booking's refunds stand. Never sends one. */
export async function handleRefundStatusRequest(request: Request, env: RefundEnv, origin: string | null): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405, origin);
  if (!ownerAuthorized(request, env)) return json({ ok: false, error: "Owner sign-in required." }, 401, origin);
  const body = (await request.json().catch(() => ({}))) as { paymentReference?: unknown };
  const paymentReference = String(body.paymentReference ?? "").trim();
  if (!paymentReference) return json({ ok: false, error: "Missing paymentReference" }, 400, origin);
  const latest = await requestRefundRefresh(env, paymentReference).catch(() => null);
  if (!latest) return json({ ok: false, error: "Couldn't check just now. Try again in a minute." }, 503, origin);
  return json({ ok: true, paymentReference, ...latest }, 200, origin);
}

export async function handleRefundRequest(
  request: Request,
  env: RefundEnv,
  origin: string | null,
  /** Never read from the request body: only the incident's own refund step passes this. */
  internal: { unsuccessfulPickup?: UnsuccessfulPickupMarker } = {},
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return json(
      { error: "Unauthorized — refunds require the owner access key (OWNER_ACCESS_KEY)." },
      401,
      origin,
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  if (!paymentReference) {
    return json({ error: "Missing paymentReference" }, 400, origin);
  }

  const confirmOwnerKey = String(body.confirmOwnerKey ?? body.ownerKey ?? "").trim();
  if (!confirmOwnerKey || !verifyConfirmOwnerKey(env, confirmOwnerKey)) {
    return json(
      {
        error:
          "Re-enter OWNER_ACCESS_KEY to confirm this refund or cancellation (server-side check).",
      },
      401,
      origin,
    );
  }

  if (!env.REFUND_COORDINATOR) {
    return json(
      { error: "Refund coordinator is not configured — cannot safely serialize refunds." },
      503,
      origin,
    );
  }

  const trackingToken = String(body.trackingToken ?? "").trim() || undefined;
  const actionKind = String(body.actionKind ?? "cancel_full_refund") as RefundActionKind;
  const refundTestRequested = body.refundTest === true;
  const cancelLeg = isJourneyCancelLeg(body.cancelLeg) ? body.cancelLeg : undefined;
  if (actionKind === "cancel_leg_partial_refund") {
    if (!cancelLeg) {
      return json(
        { error: "cancel_leg_partial_refund requires cancelLeg=outbound or return." },
        400,
        origin,
      );
    }
    if (!trackingToken) {
      return json(
        {
          error:
            "cancel_leg_partial_refund requires the specific tracking job token for that leg.",
        },
        400,
        origin,
      );
    }
  }
  const cancelBooking =
    actionKind === "cancel_leg_partial_refund"
      ? false
      : typeof body.cancelBooking === "boolean"
      ? body.cancelBooking
      : actionKind === "cancel_full_refund" ||
        actionKind === "cancel_partial_refund" ||
        actionKind === "cancel_no_refund" ||
        actionKind === "full_refund_and_cancel" ||
        actionKind === "mark_external_refund";
  const refundFullRemaining =
    actionKind === "cancel_leg_partial_refund"
      ? false
      : typeof body.refundFullRemaining === "boolean"
      ? body.refundFullRemaining
      : actionKind === "cancel_full_refund" ||
        actionKind === "full_refund_keep_active" ||
        actionKind === "full_refund_and_cancel" ||
        actionKind === "mark_external_refund";

  // The booking store can be up to a minute behind; the incident database is not. So a pickup closed
  // moments ago on another screen still can't be cancelled or refunded from the ordinary form.
  const incidentDb = (env as { DRIVER_DB?: D1Database }).DRIVER_DB;
  if (incidentDb && !internal.unsuccessfulPickup) {
    try {
      const closed = (
        await incidentDb.prepare("SELECT leg, reference FROM unsuccessful_pickups WHERE payment_reference = ? AND state = 'closed'").bind(paymentReference).all<{ leg: string; reference: string }>()
      ).results;
      if (closed?.length && !(actionKind === "cancel_leg_partial_refund" && cancelLeg && !closed.some((c) => c.leg === cancelLeg))) {
        return json(
          { ok: false, paymentReference, error: `This booking has an unsuccessful pickup (${closed[0].reference}). Open that incident to record the refund decision and send any refund.` },
          409,
          origin,
        );
      }
    } catch (error) {
      // Before the database update exists, or if it can't be read, the check inside the refund engine still applies.
      console.warn("unsuccessful-pickup check skipped", error instanceof Error ? error.message : error);
    }
  }

  // Guard: refund-test UI may only touch isRefundTest records; normal UI must not.
  if (paidBookingStoreConfigured(env.TRACKING_STORE)) {
    const existing = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
    if (existing?.isAmendmentTestFixture) {
      return json(
        {
          error:
            "This is an AMENDMENT TEST fixture (no live SumUp payment). It cannot be refunded via SumUp.",
        },
        400,
        origin,
      );
    }
    if (existing?.isRefundTest && !refundTestRequested) {
      return json(
        {
          error:
            "This is a REFUND TEST booking. Use Owner → Refund Test (not the normal Cancel/Refund UI).",
        },
        400,
        origin,
      );
    }
    if (refundTestRequested && existing && !existing.isRefundTest) {
      return json(
        {
          error:
            "Refund Test endpoint cannot refund a normal customer booking. Use the normal Cancel/Refund flow.",
        },
        400,
        origin,
      );
    }
    if (refundTestRequested && !existing) {
      return json({ error: "Refund test booking not found for that payment reference." }, 404, origin);
    }
  } else if (refundTestRequested) {
    return json({ error: "Booking store is not configured" }, 503, origin);
  }

  const options: ProcessRefundOptions & {
    paymentReference: string;
    confirmOwnerKeyVerified: true;
  } = {
    paymentReference,
    trackingToken,
    amount: body.amount != null ? Number(body.amount) : null,
    cancelBooking,
    refundFullRemaining,
    reasonCategory: String(body.reasonCategory ?? "other") as RefundReasonCategory,
    ownerNotes: String(body.ownerNotes ?? ""),
    customerFacingReason: String(body.customerFacingReason ?? ""),
    cancellationReceivedAt:
      typeof body.cancellationReceivedAt === "string" ? body.cancellationReceivedAt : undefined,
    idempotencyKey: String(body.idempotencyKey ?? ""),
    confirmOwnerKey,
    actionKind,
    cancelLeg,
    initiatedBy: refundTestRequested ? "owner_refund_test" : "owner",
    ...(internal.unsuccessfulPickup ? {} : { holdCustomerEmailUntilStripeConfirms: true }),
    confirmOwnerKeyVerified: true,
    ...(internal.unsuccessfulPickup ? { unsuccessfulPickup: internal.unsuccessfulPickup } : {}),
  };

  const id = env.REFUND_COORDINATOR.idFromName(paymentReference.trim().toLowerCase());
  const stub = env.REFUND_COORDINATOR.get(id);
  const doResponse = await stub.fetch(
    new Request("https://refund-coordinator/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options),
    }),
  );

  const responseBody = await doResponse.text();
  if (doResponse.ok && !internal.unsuccessfulPickup) {
    // The refund is sent whatever happens here; without an answer it shows as not confirmed.
    try {
      const result = JSON.parse(responseBody) as RefundIssueResult;
      if (result.ok && (result.refundAmountValue ?? 0) > 0) {
        await startWatchingRefunds(env, paymentReference);
        const latest = await requestRefundRefresh(env, paymentReference);
        if (latest) return json({ ...result, refundProgress: latest.progress }, doResponse.status, origin);
      }
    } catch (error) {
      console.error("refund status check failed", error instanceof Error ? error.message : error);
    }
  }
  return withCors(new Response(responseBody, { status: doResponse.status }), origin);
}

function withCors(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  } else {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, X-Owner-Key, X-Driver-Key",
  );
  return new Response(response.body, { status: response.status, headers });
}

function json(body: unknown, status: number, origin: string | null): Response {
  return withCors(new Response(JSON.stringify(body), { status }), origin);
}

export function isRefundDiagnosticsPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/refund-diagnostics" ||
    pathname === "/api/paid-bookings/refund-diagnostics"
  );
}

/**
 * Owner-only read-only refund diagnostics for production smoke tests.
 * Never returns secrets, card details, or API keys.
 */
export async function handleRefundDiagnosticsRequest(
  request: Request,
  env: RefundEnv,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405, origin);
  }

  if (!ownerAuthorized(request, env)) {
    return json(
      { error: "Unauthorized — refund diagnostics require OWNER_ACCESS_KEY." },
      401,
      origin,
    );
  }

  const url = new URL(request.url);
  const paymentReference = (url.searchParams.get("paymentReference") ?? "").trim();
  if (!paymentReference) {
    return json({ error: "Missing paymentReference" }, 400, origin);
  }

  const coordinatorConfigured = Boolean(env.REFUND_COORDINATOR);
  const sumUpConfigured = Boolean(env.SUMUP_API_KEY?.trim() && env.SUMUP_MERCHANT_CODE?.trim());

  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return json(
      {
        ok: false,
        coordinatorConfigured,
        sumUpConfigured,
        error: "Booking store is not configured",
      },
      503,
      origin,
    );
  }

  const recordRaw = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!recordRaw) {
    return json(
      {
        ok: false,
        coordinatorConfigured,
        sumUpConfigured,
        paymentReference,
        error: "Booking not found",
      },
      404,
      origin,
    );
  }

  // Always reconcile from SumUp before reporting remaining — never show a false
  // £0.50 remaining when the processor already fully refunded.
  const synced = await syncPaidBookingRefundTotalsFromSumUp(env, recordRaw);
  const record = synced.record;

  const amountPaid = amountPaidOf(record);
  const amountRefunded = amountRefundedOf(record);
  const remaining = remainingRefundableBalance(amountPaid, amountRefunded);
  const history = [...(record.refundHistory ?? [])].sort((a, b) =>
    String(b.requestedAt).localeCompare(String(a.requestedAt)),
  );
  const latest = history[0];

  // Never expose secrets — only presence flags and public booking money/ops fields.
  return json(
    {
      ok: true,
      coordinatorConfigured,
      sumUpConfigured,
      paymentReference: record.paymentReference,
      transactionId: record.transactionId ?? null,
      transactionCode: record.transactionCode ?? null,
      checkoutId: record.checkoutId || null,
      currency: record.currency || "GBP",
      originalAmount: amountPaid,
      amountRefunded,
      remainingRefundable: remaining,
      syncedFromProcessor: synced.syncedFromProcessor,
      amountPaidLabel: record.amountPaidLabel,
      combinedStatus: record.status,
      operationalStatus: resolveOperationalStatus(record),
      paymentStatus:
        record.paymentStatus ??
        resolvePaymentStatusFromRecord({
          amountPaid,
          amountRefunded,
          status: record.status,
          paymentStatus: record.paymentStatus,
        }),
      cancelledAt: record.cancelledAt ?? null,
      refundedAt: record.refundedAt ?? null,
      calendarEventCount: Array.isArray(record.calendarEventIds)
        ? record.calendarEventIds.length
        : 0,
      trackingTokenPresent: Boolean(record.trackingToken),
      latestRefundOperation: latest
        ? {
            auditId: latest.id,
            operationState: latest.operationState,
            actionKind: latest.actionKind,
            refundAmount: latest.refundAmount,
            cumulativeRefundedAmount: latest.cumulativeRefundedAmount,
            remainingBalance: latest.remainingBalance,
            amountRetained: latest.amountRetained ?? null,
            cancelBooking: latest.cancelBooking,
            reasonCategory: latest.reasonCategory,
            reasonLabel: latest.reasonLabel ?? null,
            ownerNotes: latest.ownerNotes || null,
            ownerNotesAt: latest.ownerNotesAt ?? null,
            initiatedBy: latest.initiatedBy ?? null,
            within24HoursOfPickup: latest.within24HoursOfPickup ?? null,
            bookingStatusAfter: latest.bookingStatusAfter ?? null,
            success: latest.success,
            sumUpStatus: latest.sumUpStatus ?? null,
            sumUpTransactionId: latest.sumUpTransactionId ?? null,
            customerEmailStatus: latest.customerEmailStatus,
            ownerEmailStatus: latest.ownerEmailStatus,
            requestedAt: latest.requestedAt,
            processorAcceptedAt: latest.processorAcceptedAt ?? null,
            completedAt: latest.completedAt ?? null,
            failureDetail: latest.failureDetail ?? null,
            idempotencyKeySuffix: latest.idempotencyKey
              ? latest.idempotencyKey.slice(-12)
              : null,
          }
        : null,
      refundHistoryCount: history.length,
      // Truncated history for UI — includes internal notes for owner diagnostics only.
      recentAudits: history.slice(0, 5).map((entry) => ({
        auditId: entry.id,
        operationState: entry.operationState,
        refundAmount: entry.refundAmount,
        cumulativeRefundedAmount: entry.cumulativeRefundedAmount,
        remainingBalance: entry.remainingBalance,
        amountRetained: entry.amountRetained ?? null,
        cancelBooking: entry.cancelBooking,
        reasonCategory: entry.reasonCategory,
        reasonLabel: entry.reasonLabel ?? null,
        ownerNotes: entry.ownerNotes || null,
        ownerNotesAt: entry.ownerNotesAt ?? null,
        initiatedBy: entry.initiatedBy ?? null,
        within24HoursOfPickup: entry.within24HoursOfPickup ?? null,
        bookingStatusAfter: entry.bookingStatusAfter ?? null,
        customerEmailStatus: entry.customerEmailStatus,
        ownerEmailStatus: entry.ownerEmailStatus,
        requestedAt: entry.requestedAt,
        completedAt: entry.completedAt ?? null,
        success: entry.success,
        sumUpTransactionId: entry.sumUpTransactionId ?? null,
      })),
    },
    200,
    origin,
  );
}
