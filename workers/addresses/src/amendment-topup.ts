import { cardPaymentsConfigured, createHostedCheckout, hostedCheckoutStillOpen, stripeActiveFor } from "./payment-provider";
import { createStripeCheckoutSession, expireStripeCheckoutSession } from "../shared/stripe-payments";
/**
 * Extra payments for changes the owner has approved. Creates a difference-only payment page and
 * commits the change only after it is paid.
 */

import { validatePendingAmendmentForPayment } from "../shared/booking-amendment";
import { formatPaidAmount, type PaidBookingDetails } from "../shared/booking-notifications";
import { paidBookingRecordToDetails } from "../shared/paid-booking-canonical";
import type {
  PaidBookingAdditionalPayment,
  PaidBookingRecord,
  PendingBookingAmendment,
} from "../shared/paid-booking-record";
import { grossAmountCollectedOf } from "../shared/paid-booking-record";
import {
  buildCheckoutReference,
  createSumUpHostedCheckout,
  getSuccessfulTransactionCode,
  getSuccessfulTransactionId,
  type SumUpCheckoutDetails,
} from "../shared/sumup-checkout";
import {
  getPaidBookingRecord,
  updatePaidBookingFields,
} from "./paid-booking-store";
import {
  getPendingCheckout,
  markPendingCheckoutFinalized,
  savePendingCheckout,
} from "./pending-checkout-store";
import { commitBookingAmendment } from "./booking-amendment-commit";
import { claimBookingChangePayment, markBookingChangePaid } from "./booking-change-store";
import { trySendOwnerOperationalEmail } from "./worker-email";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import type { WorkerEmailEnv } from "./worker-email";

export {
  buildHigherFarePendingAmendment,
  validatePendingAmendmentForPayment,
} from "../shared/booking-amendment";

export type AmendmentTopUpEnv = WorkerEmailEnv & {
  TRACKING_STORE: KVNamespace;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
  SUMUP_API_KEY?: string;
  SUMUP_MERCHANT_CODE?: string;
  PAYMENT_PROVIDER?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_TEST_EMAILS?: string;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
  BOOKING_CHANGES?: DurableObjectNamespace;
  BOOKING_TO_EMAIL?: string;
};

export async function createOrReuseAmendmentTopUpCheckout(input: {
  env: AmendmentTopUpEnv;
  booking: PaidBookingRecord;
  pending: PendingBookingAmendment;
  /** Absolute browser return URL after SumUp (manage-booking). */
  redirectUrl: string;
  /** Worker webhook URL. */
  returnUrl: string;
  /**
   * Reservations enforced (17 Dec 2026): the top-up page lives only as long as its reservation hold
   * (a 30-minute page, held 45 minutes), and an older page is never reused past that age: it is closed and
   * a new one made, so no amendment page can still be paid after its protection ends.
   */
  pageMinutes?: number;
}): Promise<
  | {
      ok: true;
      pending: PendingBookingAmendment;
      paymentUrl: string;
      checkoutId: string;
      checkoutReference: string;
      amount: number;
      reused: boolean;
    }
  | { ok: false; reason: string; message: string }
> {
  if (!cardPaymentsConfigured(input.env, input.booking.customerEmail)) {
    return {
      ok: false,
      reason: "sumup_not_configured",
      message: "Card payment is not available right now. Please contact My Airport Taxi NI.",
    };
  }

  const validation = validatePendingAmendmentForPayment({
    booking: input.booking,
    amendmentId: input.pending.amendmentId,
  });
  if (!validation.ok) {
    return { ok: false, reason: validation.reason, message: validation.message };
  }

  // Reuse unpaid SumUp session when still valid.
  if (
    input.pending.checkoutId &&
    input.pending.paymentUrl &&
    (await hostedCheckoutStillOpen(input.pending.checkoutId))
  ) {
    const existing = await getPendingCheckout(input.env.TRACKING_STORE, input.pending.checkoutId);
    const tooOld = Boolean(input.pageMinutes) && Date.now() - Date.parse(existing?.createdAt ?? "") > (input.pageMinutes! - 1) * 60_000;
    if (tooOld) {
      await expireStripeCheckoutSession(input.pending.checkoutId).catch(() => undefined);
    }
    if (
      !tooOld &&
      existing &&
      existing.checkoutKind === "amendment-topup" &&
      !existing.finalizedAt &&
      existing.amendmentId === input.pending.amendmentId &&
      Math.abs(Number(existing.amount) - Number(input.pending.additionalPaymentAmount)) < 0.005
    ) {
      return {
        ok: true,
        pending: input.pending,
        paymentUrl: input.pending.paymentUrl,
        checkoutId: input.pending.checkoutId,
        checkoutReference: input.pending.checkoutReference || existing.checkoutReference,
        amount: input.pending.additionalPaymentAmount,
        reused: true,
      };
    }
  }

  const amount = Math.round(input.pending.additionalPaymentAmount * 100) / 100;
  const checkoutReference = buildCheckoutReference(
    `amend-${input.pending.amendmentId.slice(0, 8)}`,
  );
  const description = `Amendment top-up ${input.booking.paymentReference} (+£${amount.toFixed(2)})`;

  // Reservations enforced: a Stripe page limited to the hold (the shared payment helper is left unchanged).
  const checkout =
    input.pageMinutes && stripeActiveFor(input.env, input.booking.customerEmail ?? null)
      ? await createStripeCheckoutSession({
          amount,
          description,
          checkoutReference,
          returnUrl: input.redirectUrl,
          customerEmail: input.booking.customerEmail ?? undefined,
          siteOrigin: new URL(input.redirectUrl).origin,
          expiresInSeconds: input.pageMinutes * 60,
        })
      : await createHostedCheckout(
          input.env,
          {
            amount,
            description,
            checkoutReference,
            redirectUrl: input.redirectUrl,
            returnUrl: input.returnUrl,
          },
          { customerEmail: input.booking.customerEmail, siteOrigin: new URL(input.redirectUrl).origin },
        );

  const bookingDetails: PaidBookingDetails = paidBookingRecordToDetails(input.booking);
  await savePendingCheckout(input.env.TRACKING_STORE, {
    checkoutId: checkout.checkoutId,
    checkoutReference: checkout.checkoutReference,
    amount,
    booking: bookingDetails,
    createdAt: new Date().toISOString(),
    checkoutKind: "amendment-topup",
    amendmentBookingPaymentReference: input.booking.paymentReference,
    amendmentId: input.pending.amendmentId,
    amendmentIdempotencyKey: input.pending.idempotencyKey,
    amendmentPreviousFare: input.pending.previousFare,
    amendmentNewFare: input.pending.newFare,
  });

  const pending: PendingBookingAmendment = {
    ...input.pending,
    checkoutId: checkout.checkoutId,
    checkoutReference: checkout.checkoutReference,
    paymentUrl: checkout.paymentUrl,
    idempotencyKey: `amend-pay:${input.booking.paymentReference}:${input.pending.amendmentId}`,
  };

  await updatePaidBookingFields(
    input.env.TRACKING_STORE,
    input.booking.paymentReference,
    { pendingAmendment: pending },
    { appendAudit: false },
  );

  return {
    ok: true,
    pending,
    paymentUrl: checkout.paymentUrl,
    checkoutId: checkout.checkoutId,
    checkoutReference: checkout.checkoutReference,
    amount,
    reused: false,
  };
}

export type FinalizeAmendmentTopUpResult = {
  ok: boolean;
  paid: boolean;
  alreadyFinalized?: boolean;
  amendmentCommitted?: boolean;
  amountPaid: string;
  paymentReference: string;
  bookingPaymentReference: string;
  customerEmailSent: boolean;
  emailWarning?: string;
  error?: string;
  abandonedWithoutCommit?: boolean;
  /** Public booking snapshot for Manage Booking return (no secrets). */
  booking?: {
    paymentReference: string;
    customerName: string;
    customerEmail: string;
    tripDate: string;
    tripTime: string;
    pickupLabel: string;
    dropoffLabel: string;
    amountPaidLabel: string;
    journeyFare: number;
  };
};

function amendmentBookingSnapshot(record: PaidBookingRecord) {
  return {
    paymentReference: record.paymentReference,
    customerName: record.customerName,
    customerEmail: record.customerEmail,
    tripDate: record.tripDate,
    tripTime: record.tripTime,
    pickupLabel: record.pickupLabel,
    dropoffLabel: record.dropoffLabel,
    amountPaidLabel: record.amountPaidLabel,
    journeyFare: record.amount,
  };
}
export async function finalizeAmendmentTopUpCheckout(input: {
  env: AmendmentTopUpEnv;
  checkoutId: string;
  checkout: SumUpCheckoutDetails;
}): Promise<FinalizeAmendmentTopUpResult> {
  const pendingCheckout = await getPendingCheckout(input.env.TRACKING_STORE, input.checkoutId);
  if (!pendingCheckout || pendingCheckout.checkoutKind !== "amendment-topup") {
    return {
      ok: false,
      paid: true,
      amountPaid: "",
      paymentReference: "",
      bookingPaymentReference: "",
      customerEmailSent: false,
      error: "Not an amendment top-up checkout",
    };
  }

  const bookingRef = String(pendingCheckout.amendmentBookingPaymentReference || "").trim();
  const amendmentId = String(pendingCheckout.amendmentId || "").trim();
  const topUpPaymentReference =
    getSuccessfulTransactionCode(input.checkout) ||
    input.checkout.checkout_reference ||
    input.checkoutId;
  const amountPaid = formatPaidAmount(
    input.checkout.amount ?? pendingCheckout.amount,
    input.checkout.currency ?? "GBP",
  );

  if (pendingCheckout.finalizedAt) {
    const existingBooking = bookingRef
      ? await getPaidBookingRecord(input.env.TRACKING_STORE, bookingRef)
      : null;
    return {
      ok: true,
      paid: true,
      alreadyFinalized: true,
      amendmentCommitted: true,
      amountPaid,
      paymentReference: pendingCheckout.paymentReference || topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      // Already finalized — do not imply a fresh email was sent on this callback.
      customerEmailSent: Boolean(existingBooking?.lastUpdatedConfirmationSentAt),
      booking: existingBooking ? amendmentBookingSnapshot(existingBooking) : undefined,
    };
  }

  const booking = await getPaidBookingRecord(input.env.TRACKING_STORE, bookingRef);
  if (!booking) {
    await markPendingCheckoutFinalized(
      input.env.TRACKING_STORE,
      input.checkoutId,
      topUpPaymentReference,
    );
    return {
      ok: false,
      paid: true,
      amountPaid,
      paymentReference: topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      customerEmailSent: false,
      abandonedWithoutCommit: true,
      error: "Booking not found for amendment top-up",
    };
  }

  // Idempotent: top-up already recorded on this booking.
  const alreadyPaid = (booking.additionalPayments ?? []).some(
    (p) => p.checkoutId === input.checkoutId || p.amendmentId === amendmentId,
  );
  if (alreadyPaid || booking.pendingAmendment?.status === "committed") {
    await markPendingCheckoutFinalized(
      input.env.TRACKING_STORE,
      input.checkoutId,
      topUpPaymentReference,
    );
    return {
      ok: true,
      paid: true,
      alreadyFinalized: true,
      amendmentCommitted: true,
      amountPaid,
      paymentReference: topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      customerEmailSent: Boolean(booking.lastUpdatedConfirmationSentAt),
      booking: amendmentBookingSnapshot(booking),
    };
  }

  const pending = booking.pendingAmendment;
  const validation = validatePendingAmendmentForPayment({
    booking,
    amendmentId: amendmentId || pending?.amendmentId,
    alreadyPaid: true,
  });

  // Payment succeeded but amendment no longer valid — do not mutate journey; flag owner.
  if (!validation.ok || !pending) {
    await trySendOwnerOperationalEmail(input.env, {
      to: input.env.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX,
      subject: `Extra payment needs refunding – ${booking.customerReference || bookingRef}`,
      body: `${booking.customerName} paid ${amountPaid} for a booking change that is no longer open, so the booking was not changed. Please refund it from the booking in your dashboard (${topUpPaymentReference}).`,
    }).catch(() => undefined);
    await updatePaidBookingFields(
      input.env.TRACKING_STORE,
      bookingRef,
      {
        pendingAmendment: pending
          ? { ...pending, status: "abandoned" }
          : null,
        refundDueAmount: pendingCheckout.amount,
        refundDueReason: `Amendment top-up ${topUpPaymentReference} paid but amendment invalid (${validation.ok ? "missing" : validation.reason}) — refund customer top-up`,
        refundDueAt: new Date().toISOString(),
      },
      { appendAudit: true, changedBy: "System" },
    );
    await markPendingCheckoutFinalized(
      input.env.TRACKING_STORE,
      input.checkoutId,
      topUpPaymentReference,
    );
    return {
      ok: false,
      paid: true,
      amountPaid,
      paymentReference: topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      customerEmailSent: false,
      abandonedWithoutCommit: true,
      error: validation.ok
        ? "Pending amendment missing"
        : validation.message,
    };
  }

  // Stripe's message and the customer's return can arrive together: only one of them writes the change.
  const claim = await claimBookingChangePayment(input.env, pending.amendmentId);
  if (claim === "busy" || claim === "done") {
    return {
      ok: true,
      paid: true,
      alreadyFinalized: true,
      amendmentCommitted: claim === "done",
      amountPaid,
      paymentReference: topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      customerEmailSent: false,
      booking: amendmentBookingSnapshot(booking),
    };
  }

  const changedAt = new Date().toISOString();
  const previousAdditional = booking.additionalPayments ?? [];
  const topUpAmount = Math.round(Number(pending.additionalPaymentAmount) * 100) / 100;
  const grossBefore = grossAmountCollectedOf(booking);
  const priorAdditionalSum = previousAdditional.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const originalAmount =
    typeof booking.originalAmount === "number" && Number.isFinite(booking.originalAmount)
      ? booking.originalAmount
      : Math.round((grossBefore - priorAdditionalSum) * 100) / 100;
  const totalPaid = Math.round((grossBefore + topUpAmount) * 100) / 100;
  const additionalEntry: PaidBookingAdditionalPayment = {
    amount: topUpAmount,
    checkoutId: input.checkoutId,
    paymentReference: topUpPaymentReference,
    amendmentId: pending.amendmentId,
    paidAt: changedAt,
    transactionId: getSuccessfulTransactionId(input.checkout) || undefined,
    transactionCode: getSuccessfulTransactionCode(input.checkout) || undefined,
  };

  // The owner approved this change and it is now paid: the one place that writes it to the booking.
  const committed = await commitBookingAmendment({
    env: input.env,
    booking,
    amendmentId: pending.amendmentId,
    proposed: pending.proposed,
    previousFare: pending.previousFare,
    newFare: pending.newFare,
    changedBy: "Customer",
    historyNote: `Approved change; extra payment received (${topUpPaymentReference})`,
    fareNote: `Additional payment received: £${topUpAmount.toFixed(2)}`,
    idempotencyKey: pending.idempotencyKey,
    acceptsCancellationTerms: pending.acceptsCancellationTerms,
    moneyFields: {
      originalAmount,
      additionalPayments: [...previousAdditional, additionalEntry],
      amountPaidLabel: formatPaidAmount(totalPaid),
    },
    topUp: { amount: topUpAmount, paymentReference: topUpPaymentReference },
  });
  if (!committed.ok) {
    return {
      ok: false,
      paid: true,
      amountPaid,
      paymentReference: topUpPaymentReference,
      bookingPaymentReference: bookingRef,
      customerEmailSent: false,
      error: "Could not commit amendment after payment",
    };
  }
  await markBookingChangePaid(input.env, pending.amendmentId, { amount: topUpAmount, reference: topUpPaymentReference, checkoutId: input.checkoutId, paidAt: changedAt });

  await markPendingCheckoutFinalized(
    input.env.TRACKING_STORE,
    input.checkoutId,
    topUpPaymentReference,
  );

  const fresh = committed.booking;

  return {
    ok: true,
    paid: true,
    amendmentCommitted: true,
    amountPaid,
    paymentReference: topUpPaymentReference,
    bookingPaymentReference: bookingRef,
    customerEmailSent: committed.customerEmailSent,
    emailWarning: committed.emailWarning,
    booking: amendmentBookingSnapshot(fresh),
  };
}
