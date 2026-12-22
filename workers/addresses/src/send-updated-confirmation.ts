/**
 * Send (or resend) an updated booking confirmation from the canonical PaidBookingRecord.
 * Never reads pending-checkout.booking for journey content.
 */

import { cancellationDeadlineNote } from "../shared/cancellation-deadline";
import {
  buildUpdatedBookingConfirmationEmail,
} from "../shared/booking-notifications";
import { paidBookingRecordToReceipt } from "../shared/paid-booking-canonical";
import type { PaidBookingAmendmentEvent, PaidBookingRecord } from "../shared/paid-booking-record";
import { summarizeAmendmentChanges } from "../shared/booking-amendment";
import { trySendBrandedCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { buildUpdatedConfirmationBrandedEmail, UPDATED_CONFIRMATION_EMAIL_TYPE } from "../shared/updated-confirmation-branded";
import { routeToEmailCentre, type EmailCentreEnv } from "./email-centre";
import { sendJourneyEmailViaCentre } from "./journey-email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { getPaidBookingRecord as getPaidBookingForRecheck } from "./paid-booking-store";

export const UPDATED_CONFIRMATION_RELEVANCE = "updated_confirmation_current";

/** Held updated confirmation: never after a cancellation, or once a newer amendment exists. */
export async function updatedConfirmationStillCurrent(store: KVNamespace, ref: string): Promise<{ ok: boolean; reason?: string }> {
  const at = ref.lastIndexOf("|");
  const paymentReference = ref.slice(0, at);
  const amendmentId = ref.slice(at + 1);
  const record = await getPaidBookingForRecheck(store, paymentReference);
  if (!record) return { ok: false, reason: "booking not found" };
  if (record.operationalStatus === "unsuccessful_pickup") return { ok: false, reason: "booking closed" };
  if (record.cancelledAt || record.status === "cancelled" || record.status === "refunded") return { ok: false, reason: "booking cancelled" };
  const latest = record.amendmentHistory?.at(-1)?.amendmentId;
  if (amendmentId && latest && latest !== amendmentId) return { ok: false, reason: "superseded by a newer amendment" };
  return { ok: true };
}
import {
  findTrackingJobByPaymentReference,
  getTrackingJob,
} from "./tracking-store";
import { resolveEmailTrackUrl } from "../shared/tracking";
import {
  getPaidBookingRecord,
  ensureManageBookingToken,
  updatePaidBookingFields,
} from "./paid-booking-store";
import { buildManageBookingUrl } from "../shared/manage-booking-token";

const BUSINESS_NAME = "My Airport Taxi NI";

async function resolveTrackUrl(
  store: KVNamespace | undefined,
  record: PaidBookingRecord,
): Promise<string | undefined> {
  if (!store) return undefined;
  const token = record.trackingToken?.trim();
  let job = token ? await getTrackingJob(store, token) : null;
  if (!job && record.paymentReference?.trim()) {
    job = await findTrackingJobByPaymentReference(store, record.paymentReference.trim());
  }
  return resolveEmailTrackUrl(job);
}

export type SendUpdatedConfirmationResult = {
  sent: boolean;
  /** Handed to the Email Centre and awaiting delivery: never reported as sent. */
  queued?: boolean;
  error?: string;
  subject: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  paymentReference: string;
  receiptPickupLabel: string;
};

export async function sendUpdatedConfirmationFromCanonicalRecord(input: {
  env: WorkerEmailEnv & { TRACKING_STORE?: KVNamespace };
  record: PaidBookingRecord;
  /** Optional what-changed bullets / fare note from the amendment event. */
  whatChanged?: string[];
  fareNote?: string;
  amendmentId?: string;
  /** When true, persist sent/error timestamps onto the booking record. */
  persistStatus?: boolean;
}): Promise<SendUpdatedConfirmationResult> {
  const receipt = paidBookingRecordToReceipt(input.record);
  // A moved booking keeps its cancellation deadline, so the customer is always told what it is.
  const fareNote = [input.fareNote, cancellationDeadlineNote(input.record)].filter(Boolean).join(" ") || undefined;
  const trackUrl = await resolveTrackUrl(input.env.TRACKING_STORE, input.record);
  let manageUrl: string | undefined;
  if (input.env.TRACKING_STORE && input.record.manageBookingToken) {
    manageUrl = buildManageBookingUrl(
      "https://www.myairporttaxini.co.uk",
      input.record.manageBookingToken,
    );
  } else if (input.env.TRACKING_STORE) {
    const withToken = await ensureManageBookingToken(input.env.TRACKING_STORE, input.record);
    if (withToken.manageBookingToken) {
      manageUrl = buildManageBookingUrl(
        "https://www.myairporttaxini.co.uk",
        withToken.manageBookingToken,
      );
    }
  }
  const email = buildUpdatedBookingConfirmationEmail(receipt, BUSINESS_NAME, {
    trackUrl,
    manageUrl,
    whatChanged: input.whatChanged,
    fareNote,
  });

  // Duplicate finalize/webhook must not re-send the same amendment confirmation.
  if (
    input.amendmentId &&
    input.record.lastUpdatedConfirmationAmendmentId === input.amendmentId &&
    input.record.lastUpdatedConfirmationSentAt
  ) {
    return {
      sent: true,
      subject: email.subject,
      pickupLabel: input.record.pickupLabel,
      dropoffLabel: input.record.dropoffLabel,
      tripDate: input.record.tripDate,
      tripTime: input.record.tripTime,
      paymentReference: input.record.paymentReference,
      receiptPickupLabel: receipt.pickupLabel,
    };
  }

  // Email migration stage 7: the branded updated confirmation through the Email Centre once
  // "updated_confirmation" is live; otherwise the existing sender, unchanged. One email per
  // amendment (same key as the existing sender). A held email is re-checked before sending (never
  // after the booking is cancelled or a newer amendment), and is reported as queued, never sent.
  const sendResult: { sent: boolean; held?: boolean; error?: string } = routeToEmailCentre(input.env as unknown as EmailCentreEnv, UPDATED_CONFIRMATION_EMAIL_TYPE, { to: input.record.customerEmail, isTest: false })
    ? await sendJourneyEmailViaCentre(input.env, emailCentreDeps(input.env), {
        type: UPDATED_CONFIRMATION_EMAIL_TYPE,
        sendKey: input.amendmentId ? `updated-confirmation-${input.amendmentId}` : `updated-confirmation-${input.record.paymentReference}-${Date.now()}`,
        to: input.record.customerEmail,
        toName: input.record.customerName,
        ref: input.record.customerReference || input.record.paymentReference,
        email: buildUpdatedConfirmationBrandedEmail(receipt, BUSINESS_NAME, { trackUrl, manageUrl, whatChanged: input.whatChanged, fareNote }),
        relevance: { kind: UPDATED_CONFIRMATION_RELEVANCE, ref: `${input.record.paymentReference}|${input.amendmentId ?? ""}` },
      })
    : await trySendBrandedCustomerEmail(input.env, {
        ...(input.amendmentId ? { idempotencyKey: `updated-confirmation-${input.amendmentId}` } : {}),
        to: input.record.customerEmail,
        toName: input.record.customerName,
        subject: email.subject,
        body: email.text,
        htmlBody: email.html,
      });
  const queued = !sendResult.sent && sendResult.held === true;
  const QUEUED_NOTE = "Queued — awaiting delivery by the Email Centre";

  if (input.persistStatus && input.env.TRACKING_STORE) {
    const now = new Date().toISOString();
    const patch: Partial<PaidBookingRecord> = sendResult.sent
      ? {
          lastUpdatedConfirmationSentAt: now,
          lastUpdatedConfirmationError: "",
          lastUpdatedConfirmationAmendmentId: input.amendmentId,
        }
      : {
          lastUpdatedConfirmationError: queued ? QUEUED_NOTE : sendResult.error || "Updated confirmation email failed",
          lastUpdatedConfirmationAmendmentId: input.amendmentId,
        };

    // Patch amendment history email fields when amendmentId matches.
    if (input.amendmentId && input.record.amendmentHistory?.length) {
      const history = input.record.amendmentHistory.map((entry) => {
        if (entry.amendmentId !== input.amendmentId) return entry;
        const next: PaidBookingAmendmentEvent = { ...entry };
        if (sendResult.sent) {
          next.confirmationEmailSentAt = now;
          next.confirmationEmailError = undefined;
        } else {
          next.confirmationEmailError = queued ? QUEUED_NOTE : sendResult.error || "Updated confirmation email failed";
        }
        return next;
      });
      (patch as { amendmentHistory?: PaidBookingAmendmentEvent[] }).amendmentHistory = history;
    }

    await updatePaidBookingFields(
      input.env.TRACKING_STORE,
      input.record.paymentReference,
      patch as Parameters<typeof updatePaidBookingFields>[2],
      { appendAudit: false },
    );
  }

  return {
    sent: sendResult.sent,
    ...(queued ? { queued: true } : {}),
    error: sendResult.sent ? undefined : queued ? QUEUED_NOTE : sendResult.error || "Updated confirmation email failed",
    subject: email.subject,
    pickupLabel: input.record.pickupLabel,
    dropoffLabel: input.record.dropoffLabel,
    tripDate: input.record.tripDate,
    tripTime: input.record.tripTime,
    paymentReference: input.record.paymentReference,
    receiptPickupLabel: receipt.pickupLabel,
  };
}

/** Reload canonical record then send — used after mutations to avoid stale in-memory copies. */
export async function sendUpdatedConfirmationForPaymentReference(input: {
  env: WorkerEmailEnv & { TRACKING_STORE: KVNamespace };
  paymentReference: string;
  whatChanged?: string[];
  fareNote?: string;
  amendmentId?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}): Promise<SendUpdatedConfirmationResult | null> {
  const record = await getPaidBookingRecord(input.env.TRACKING_STORE, input.paymentReference);
  if (!record) return null;
  const whatChanged =
    input.whatChanged ??
    (input.before && input.after
      ? summarizeAmendmentChanges(input.before, input.after)
      : undefined);
  return sendUpdatedConfirmationFromCanonicalRecord({
    env: input.env,
    record,
    whatChanged,
    fareNote: input.fareNote,
    amendmentId: input.amendmentId,
    persistStatus: true,
  });
}
