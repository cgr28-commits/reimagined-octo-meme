import { routeFieldsForUnmeasuredBooking } from "./route-remeasure";
import { parseJourneyDurationMinutes } from "../shared/smart-conflict";
import { enqueueCardBalanceBooking } from "./card-balance";
import { sendAddFlightNumberWhatsApp, sendBookingConfirmedWhatsApp } from "./whatsapp-templates";
import { missingAirportCollectionFlight } from "../shared/flight-lookup";
import {runPaymentOperation, PaymentOperationBusy, paymentOperationHash} from "./payment-operation";
import { recordBookingFunnelEvent } from "./booking-funnel";
import { queueMeetGreetEmail } from "./meet-greet-upgrade-handlers";
import {
  buildCustomerConfirmationEmail,
  buildOwnerPaidBookingEmail,
  formatPaidAmount,
  type PaidBookingDetails,
} from "../shared/booking-notifications";
import {
  getSumUpCheckout,
  isSumUpCheckoutPaid,
  resolveAuthoritativeSumUpTransaction,
  type SumUpCheckoutDetails,
} from "../shared/sumup-checkout";
import { reconcilePaidBookingSumUpTransaction } from "./reconcile-sumup-transaction";
import { isStripeCheckoutId, stripeConfigured } from "../shared/stripe-payments";
import { createTrackingJobForPaidBooking } from "./tracking-handlers";
import { savePaidBookingRecordFromConfirm } from "./refund-handlers";
import { finalizeBespokeCheckout } from "./bespoke-payment";
import {
  getPaidBookingRecord,
  getPaidBookingRecordByCheckoutId,
  ensureManageBookingToken,
  paidBookingStoreConfigured,
  savePaidBookingRecord,
} from "./paid-booking-store";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { buildManageBookingUrl } from "../shared/manage-booking-token";
import {
  getPendingCheckout,
  markPendingCheckoutFinalized,
  pendingCheckoutStoreConfigured,
} from "./pending-checkout-store";
import { finalizeAmendmentTopUpCheckout, type FinalizeAmendmentTopUpResult } from "./amendment-topup";
import { gateShortNoticePaidCheckout, markShortNoticePaid } from "./short-notice-handlers";
import { markA2aQuotePaid } from "./a2a-quote-handlers";
import { markPersonalQuoteUsed } from "./personal-quote-store";
import { markQuickQuotePaid } from "./quick-quote-store";
import { markSavedQuoteBookedFromPayment } from "./saved-quote-handlers";
import { getSavedQuoteByToken } from "./saved-quote-store";
import { persistableLegFares } from "../shared/owner-dashboard-ops";
import {
  attachCalendarEventIdToTrackingJob,
  findTrackingJobsByPaymentReference,
} from "./tracking-store";
import { getReturnOfferByTokenHash, markReturnOfferRedeemed } from "./return-offer-store";
import { hashReturnOfferToken } from "../shared/return-offer";
import { maybeRecordMarketingFromPayload } from "./marketing-handlers";
import { trySendBrandedCustomerEmail, trySendOwnerOperationalEmail } from "./worker-email";
import { paidConfirmationRoutesToEmailCentre, sendPaidConfirmationViaEmailCentre } from "./paid-confirmation-email";
import { emailCentreDeps as emailCentreDepsFor } from "./email-centre-wiring";
import { redeemPromoForPaidBooking } from "./promo-checkout";
import { notifyOwnerPush } from "./owner-push";
import { confirmPaid } from "./booking-reservations-wiring";
import { maybeUploadPaidBookingAdsConversion } from "./paid-booking-ads-conversion";
import {
  PAYMENT_METHOD_DEPOSIT_CASH,
  PAYMENT_METHOD_FULL_ONLINE,
  paidBookingConversionValueGbp,
} from "../shared/deposit-cash";
import { markQuoteSessionBookedInStore, quoteSessionStoreConfigured } from "./quote-session-store";
import { parseGbpAmount } from "../shared/quote-session";

const BUSINESS_NAME = "My Airport Taxi NI";

type FinalizeEnv = {
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
  /** Email promo codes (migration 0005). */
  DRIVER_DB?: unknown;
  PROMO_HASH_SECRET?: string;
  QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace;
  MEET_GREET_COORDINATOR?: DurableObjectNamespace;
  SUMUP_API_KEY?: string;
  SUMUP_MERCHANT_CODE?: string;
  RESEND_API_KEY?: string;
  BOOKING_TO_EMAIL?: string;
  BOOKING_FROM_EMAIL?: string;
  WEB3FORMS_ACCESS_KEY?: string;
  EMAIL?: {
    send(message: {
      to: string;
      from: string | { email: string; name?: string };
      subject: string;
      text?: string;
      replyTo?: string | { email: string; name?: string };
    }): Promise<{ messageId?: string }>;
  };
  TRACKING_STORE?: KVNamespace;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
  GOOGLE_ADS_DEVELOPER_TOKEN?: string;
  GOOGLE_ADS_CLIENT_ID?: string;
  GOOGLE_ADS_CLIENT_SECRET?: string;
  GOOGLE_ADS_REFRESH_TOKEN?: string;
  GOOGLE_ADS_CUSTOMER_ID?: string;
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  GOOGLE_ADS_PAID_BOOKING_CONVERSION_ACTION_ID?: string;
};

/** Email outcome recorded when the booking was first confirmed (older bookings: sent). */
function storedConfirmationEmailFlags(
  record: Pick<PaidBookingRecord, "confirmationEmails"> | null | undefined,
): { emailSent: boolean; customerEmailSent: boolean; ownerEmailSent: boolean } {
  const stored = record?.confirmationEmails;
  const customerEmailSent = stored ? stored.customerSent === true : true;
  const ownerEmailSent = stored ? stored.ownerSent === true : true;
  return { emailSent: customerEmailSent && ownerEmailSent, customerEmailSent, ownerEmailSent };
}

export type FinalizePaidCheckoutResult = {
  ok: boolean;
  paid: boolean;
  alreadyFinalized?: boolean;
  meetGreetFeeGbp?: number;
  amountPaid: string;
  paymentReference: string;
  /** Short customer-facing MAT-#### reference when available. */
  customerReference?: string;
  emailSent: boolean;
  customerEmailSent: boolean;
  ownerEmailSent: boolean;
  emailWarning?: string;
  calendarLogged: boolean;
  calendarEvents: number;
  calendarWarning?: string;
  trackingCreated: boolean;
  trackUrl?: string;
  error?: string;
  /** Set when this checkout amended an existing booking instead of creating one. */
  amendmentTopUp?: boolean;
  bookingPaymentReference?: string;
  manageBookingPath?: string;
  amendmentBooking?: FinalizeAmendmentTopUpResult["booking"];
  /** Safe measurement payload authored only after SumUp PAID verification. */
  purchase?: {
    transactionId: string;
    bookingReference: string;
    value: number;
    currency: string;
  };
};

function verifiedPurchase(input: {
  paymentReference: string;
  customerReference?: string;
  amount: number;
  currency?: string;
}): NonNullable<FinalizePaidCheckoutResult["purchase"]> | undefined {
  const paymentReference = input.paymentReference.trim();
  const bookingReference = input.customerReference?.trim() || paymentReference;
  if (!bookingReference || !Number.isFinite(input.amount) || input.amount <= 0) return undefined;
  return {
    transactionId: bookingReference,
    bookingReference,
    value: Math.round(input.amount * 100) / 100,
    currency: input.currency?.trim().toUpperCase() || "GBP",
  };
}

function depositSnapshotFromPending(pending: {
  paymentMethod?: string;
  totalFare?: number;
  onlineAmountPaid?: number;
  cashBalanceDue?: number;
  depositPercentUsed?: number;
  depositMinimumUsed?: number;
  amount?: number;
} | null): {
  paymentMethod: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  totalFare: number;
  onlineAmountPaid: number;
  cashBalanceDue: number;
  cardBalanceDue?: number;
  depositPercentUsed?: number;
  depositMinimumUsed?: number;
} | null {
  if (!pending) return null;
  const charged = Number(pending.onlineAmountPaid ?? pending.amount);
  if (pending.paymentMethod === PAYMENT_METHOD_DEPOSIT_CASH) {
    const totalFare = Number(pending.totalFare);
    const cashBalanceDue = Number(pending.cashBalanceDue);
    if (!(totalFare > 0) || !(charged > 0)) return null;
    return {
      paymentMethod: PAYMENT_METHOD_DEPOSIT_CASH,
      totalFare,
      onlineAmountPaid: charged,
      cashBalanceDue: Number.isFinite(cashBalanceDue) ? cashBalanceDue : Math.max(0, totalFare - charged),
      ...(typeof pending.depositPercentUsed === "number"
        ? { depositPercentUsed: pending.depositPercentUsed }
        : {}),
      ...(typeof pending.depositMinimumUsed === "number"
        ? { depositMinimumUsed: pending.depositMinimumUsed }
        : {}),
    };
  }
  if (pending.paymentMethod === "DEPOSIT_CARD_BALANCE") {
    const totalFare = Number(pending.totalFare);
    if (!(totalFare > 0) || !(charged > 0)) return null;
    return {
      paymentMethod: "DEPOSIT_CARD_BALANCE",
      totalFare,
      onlineAmountPaid: charged,
      cashBalanceDue: 0,
      cardBalanceDue: Math.max(0, Math.round((totalFare - charged) * 100) / 100),
      ...(typeof pending.depositPercentUsed === "number"
        ? { depositPercentUsed: pending.depositPercentUsed }
        : {}),
    };
  }
  if (pending.paymentMethod === PAYMENT_METHOD_FULL_ONLINE && Number(pending.totalFare) > 0) {
    return {
      paymentMethod: PAYMENT_METHOD_FULL_ONLINE,
      totalFare: Number(pending.totalFare),
      onlineAmountPaid: charged > 0 ? charged : Number(pending.totalFare),
      cashBalanceDue: 0,
    };
  }
  return null;
}

function ownerInbox(env: FinalizeEnv): string {
  return env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk";
}

export type LogPaidBookingCalendarFn = (
  // Caller may pass the full Worker Env; only calendar secrets are required.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: any,
  booking: PaidBookingDetails,
  amountPaid: string,
  paymentReference: string,
) => Promise<{
  logged: boolean;
  events?: number;
  eventIds?: string[];
  calendarEventIdsByLeg?: { outbound?: string; return?: string };
  error?: string;
}>;

/**
 * Verify SumUp payment and send customer + owner confirmation emails.
 * Booking contact details must already be available (from KV pending checkout or client body).
 * Safe to call from browser return and from SumUp webhook — second call is idempotent.
 */
async function finalizePaidCheckoutOnce(input: {
  env: FinalizeEnv;
  checkoutId: string;
  booking: PaidBookingDetails;
  checkout?: SumUpCheckoutDetails;
  logPaidBookingCalendar: LogPaidBookingCalendarFn;
}): Promise<FinalizePaidCheckoutResult> {
  const { env, checkoutId, booking, logPaidBookingCalendar } = input;
  // Stripe sessions are looked up via getSumUpCheckout's Stripe route; the
  // SumUp key is not needed for them.
  const apiKey =
    env.SUMUP_API_KEY?.trim() ||
    (isStripeCheckoutId(checkoutId) && stripeConfigured() ? "stripe" : "");
  if (!apiKey) {
    return {
      ok: false,
      paid: false,
      amountPaid: "",
      paymentReference: "",
      emailSent: false,
      customerEmailSent: false,
      ownerEmailSent: false,
      calendarLogged: false,
      calendarEvents: 0,
      trackingCreated: false,
      error: "SumUp payment is not configured",
    };
  }

  // Bespoke Event / Business Class quotations are finalised entirely by their own
  // module (records the payment first, owner review for anything unexpected).
  // Airport bookings never have checkoutKind "bespoke" and continue below unchanged.
  if (pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    const pendingBespoke = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
    if (pendingBespoke?.checkoutKind === "bespoke" && pendingBespoke.bespokeQuoteReference) {
      return finalizeBespokeCheckout({ env, checkoutId, pending: pendingBespoke, checkout: input.checkout, logPaidBookingCalendar });
    }
  }

  if (paidBookingStoreConfigured(env.TRACKING_STORE)) {
    // Amendment top-ups must not be mistaken for a new booking via checkout index.
    const pendingEarly = pendingCheckoutStoreConfigured(env.TRACKING_STORE)
      ? await getPendingCheckout(env.TRACKING_STORE, checkoutId)
      : null;
    if (pendingEarly?.checkoutKind === "amendment-topup") {
      // Fall through after SumUp PAID check below — handled in dedicated branch.
    } else {
      const existing = await getPaidBookingRecordByCheckoutId(env.TRACKING_STORE, checkoutId);
      if (existing) {
        if (!existing.transactionId?.trim() || !existing.transactionCode?.trim()) {
          try {
            await reconcilePaidBookingSumUpTransaction({
              apiKey,
              merchantCode: env.SUMUP_MERCHANT_CODE,
              store: env.TRACKING_STORE,
              record: existing,
            });
          } catch {
            console.error("[sumup-transaction] finalize backfill failed", {
              checkoutId,
              paymentReference: existing.paymentReference,
            });
          }
        }
        if (!existing.isRefundTest) {
          await maybeUploadPaidBookingAdsConversion({
            env,
            paymentReference: existing.paymentReference,
            amount: paidBookingConversionValueGbp(existing),
            currency: existing.currency,
            attribution: existing.attribution ?? booking.attribution,
          });
        }
        return {
          ok: true,
          paid: true,
          alreadyFinalized: true,
          meetGreetFeeGbp: existing.meetGreetFeeGbp,
          amountPaid: existing.amountPaidLabel,
          paymentReference: existing.paymentReference,
          customerReference: existing.customerReference,
          ...(existing.paymentMethod ? { paymentMethod: existing.paymentMethod } : {}),
          ...(typeof existing.totalFare === "number" ? { totalFare: existing.totalFare } : {}),
          ...(typeof existing.onlineAmountPaid === "number"
            ? { onlineAmountPaid: existing.onlineAmountPaid }
            : {}),
          ...(typeof existing.cashBalanceDue === "number"
            ? { cashBalanceDue: existing.cashBalanceDue }
            : {}),
          ...storedConfirmationEmailFlags(existing),
          calendarLogged: (existing.calendarEventIds?.length ?? 0) > 0,
          calendarEvents: existing.calendarEventIds?.length ?? 0,
          trackingCreated: Boolean(existing.trackingToken),
          purchase: verifiedPurchase({
            paymentReference: existing.paymentReference,
            customerReference: existing.customerReference,
            amount: paidBookingConversionValueGbp(existing),
            currency: existing.currency,
          }),
        };
      }
    }
  }

  if (pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
    if (pending?.finalizedAt && pending.paymentReference) {
      if (pending.checkoutKind !== "amendment-topup" && pending.isRefundTest !== true) {
        await maybeUploadPaidBookingAdsConversion({
          env,
          paymentReference: pending.paymentReference,
          amount: paidBookingConversionValueGbp({
            totalFare: pending.totalFare,
            amount: pending.amount,
          }),
          currency: "GBP",
          attribution: pending.booking?.attribution ?? booking.attribution,
        });
      }
      return {
        ok: true,
        paid: true,
        alreadyFinalized: true,
        meetGreetFeeGbp: pending.booking?.meetGreetFeeGbp,
        amountPaid: formatPaidAmount(pending.amount),
        paymentReference: pending.paymentReference,
        ...storedConfirmationEmailFlags(
          paidBookingStoreConfigured(env.TRACKING_STORE)
            ? await getPaidBookingRecord(env.TRACKING_STORE, pending.paymentReference).catch(() => null)
            : null,
        ),
        calendarLogged: false,
        calendarEvents: 0,
        trackingCreated: false,
        purchase: verifiedPurchase({
          paymentReference: pending.paymentReference,
          amount: paidBookingConversionValueGbp({
            totalFare: pending.totalFare,
            amount: pending.amount,
          }),
          currency: "GBP",
        }),
      };
    }
  }

  let checkout = input.checkout ?? (await getSumUpCheckout(apiKey, checkoutId));

  if (!isSumUpCheckoutPaid(checkout)) {
    return {
      ok: false,
      paid: false,
      amountPaid: "",
      paymentReference: "",
      emailSent: false,
      customerEmailSent: false,
      ownerEmailSent: false,
      calendarLogged: false,
      calendarEvents: 0,
      trackingCreated: false,
      error: "Payment has not been completed yet",
    };
  }

  const resolvedTransaction = await resolveAuthoritativeSumUpTransaction({
    apiKey,
    merchantCode: env.SUMUP_MERCHANT_CODE,
    checkout,
    paymentReference: checkout.checkout_reference,
  });
  checkout = resolvedTransaction.checkout;

  const amountPaid = formatPaidAmount(checkout.amount ?? 0, checkout.currency ?? "GBP");
  const transactionCode = resolvedTransaction.transactionCode;
  const transactionId = resolvedTransaction.transactionId;
  const paymentReference = transactionCode ?? checkout.checkout_reference ?? checkout.id;

  const pendingForAudit = pendingCheckoutStoreConfigured(env.TRACKING_STORE)
    ? await getPendingCheckout(env.TRACKING_STORE, checkoutId)
    : null;
  if (pendingForAudit && (checkout.id !== checkoutId || checkout.checkout_reference !== pendingForAudit.checkoutReference ||
      checkout.currency?.toUpperCase() !== "GBP" || !Number.isFinite(checkout.amount) ||
      Math.round(Number(checkout.amount) * 100) !== Math.round(pendingForAudit.amount * 100))) {
    throw new Error("Verified payment does not match the stored checkout; owner reconciliation required");
  }
  const depositSnapshot = depositSnapshotFromPending(pendingForAudit);
  const confirmedFareGbp =
    depositSnapshot?.totalFare ?? checkout.amount ?? 0;
  const isRefundTest = pendingForAudit?.isRefundTest === true;
  const isAmendmentTopUp = pendingForAudit?.checkoutKind === "amendment-topup";

  if (isAmendmentTopUp && paidBookingStoreConfigured(env.TRACKING_STORE)) {
    const topUp = await finalizeAmendmentTopUpCheckout({
      env: env as typeof env & { TRACKING_STORE: KVNamespace },
      checkoutId,
      checkout,
    });
    return {
      ok: topUp.ok,
      paid: topUp.paid,
      alreadyFinalized: topUp.alreadyFinalized,
      amountPaid: topUp.amountPaid,
      paymentReference: topUp.bookingPaymentReference || topUp.paymentReference,
      emailSent: topUp.customerEmailSent,
      customerEmailSent: topUp.customerEmailSent,
      ownerEmailSent: false,
      emailWarning: topUp.emailWarning || topUp.error,
      calendarLogged: Boolean(topUp.amendmentCommitted),
      calendarEvents: 0,
      trackingCreated: false,
      amendmentTopUp: true,
      bookingPaymentReference: topUp.bookingPaymentReference,
      manageBookingPath: "/manage-booking/",
      amendmentBooking: topUp.booking,
      error: topUp.ok ? undefined : topUp.error,
    };
  }

  if (pendingForAudit?.shortNoticeToken && env.TRACKING_STORE) {
    const gated = await gateShortNoticePaidCheckout(env.TRACKING_STORE, {
      token: pendingForAudit.shortNoticeToken,
      checkoutId,
      sumUpAmount: Number(checkout.amount),
      currency: checkout.currency,
      sumUpCheckoutCreatedAt: checkout.date ?? null,
      pendingCreatedAt: pendingForAudit.createdAt,
      now: new Date(),
    });
    if (!gated.ok) {
      return {
        ok: false,
        paid: false,
        amountPaid,
        paymentReference,
        emailSent: false,
        customerEmailSent: false,
        ownerEmailSent: false,
        calendarLogged: false,
        calendarEvents: 0,
        trackingCreated: false,
        error: gated.error,
      };
    }
  }

  // Owner-only £1 live SumUp refund smoke test — no journey, calendar, or customer emails.
  if (isRefundTest) {
    await savePaidBookingRecordFromConfirm({
      env,
      booking,
      checkoutId,
      transactionId,
      transactionCode,
      amount: checkout.amount ?? 0,
      currency: checkout.currency ?? "GBP",
      amountPaidLabel: amountPaid,
      paymentReference,
      trackingToken: undefined,
      calendarEventIds: [],
      isRefundTest: true,
    });

    if (pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
      await markPendingCheckoutFinalized(env.TRACKING_STORE, checkoutId, paymentReference);
    }

    const ownerTestNotice = await trySendOwnerOperationalEmail(env, {
      to: ownerInbox(env),
      subject: `REFUND TEST £1 PAID — ${paymentReference}`,
      body:
        `LIVE SUMUP REFUND TEST — REAL £1 PAYMENT\n\n` +
        `A £1.00 SumUp hosted checkout completed for an owner refund smoke test.\n` +
        `Payment reference: ${paymentReference}\n` +
        `Checkout ID: ${checkoutId}\n` +
        `Transaction ID: ${transactionId ?? "—"}\n` +
        `Transaction code: ${transactionCode ?? "—"}\n\n` +
        `No customer journey, tracking link, or Google Calendar event was created.\n` +
        `No customer booking confirmation email was sent.\n` +
        `Use Owner → Refund Test to run diagnostics and issue test refunds via the normal refund coordinator.\n`,
    });

    return {
      ok: true,
      paid: true,
      amountPaid,
      paymentReference,
      emailSent: ownerTestNotice.sent,
      customerEmailSent: false,
      ownerEmailSent: ownerTestNotice.sent,
      emailWarning: ownerTestNotice.sent
        ? undefined
        : ownerTestNotice.error || "Owner refund-test notice failed",
      calendarLogged: false,
      calendarEvents: 0,
      trackingCreated: false,
    };
  }

  const receiptBase = {
    ...booking,
    amountPaid,
    paymentReference,
    transactionCode,
    checkoutReference: checkout.checkout_reference,
    ...(depositSnapshot
      ? {
          paymentMethod: depositSnapshot.paymentMethod,
          totalFare: depositSnapshot.totalFare,
          onlineAmountPaid: depositSnapshot.onlineAmountPaid,
          cashBalanceDue: depositSnapshot.cashBalanceDue,
          ...(typeof depositSnapshot.cardBalanceDue === "number"
            ? { cardBalanceDue: depositSnapshot.cardBalanceDue }
            : {}),
        }
      : {}),
  };

  // Create live tracking jobs/links for paid bookings (customer + journey evidence).
  const LIVE_DRIVER_TRACKING_ENABLED = true;
  const tracking = LIVE_DRIVER_TRACKING_ENABLED
    ? await createTrackingJobForPaidBooking(env, booking, paymentReference)
    : { created: false, trackUrl: undefined as string | undefined, token: undefined as string | undefined };

  const calendar = await logPaidBookingCalendar(env, booking, amountPaid, paymentReference);

  let bookingForSave: PaidBookingDetails = booking;
  if (pendingForAudit?.savedQuoteToken && env.TRACKING_STORE) {
    const savedQuote = await getSavedQuoteByToken(
      env.TRACKING_STORE,
      pendingForAudit.savedQuoteToken,
    ).catch(() => null);
    const fares = persistableLegFares({
      returnJourney: booking.returnJourney,
      outboundFare: booking.outboundFare,
      returnFare: booking.returnFare,
      outboundAmount: savedQuote?.pricing.outboundAmount,
      returnAmount: savedQuote?.pricing.returnAmount,
    });
    if (fares) bookingForSave = { ...booking, ...fares };
  } else {
    const fares = persistableLegFares({
      returnJourney: booking.returnJourney,
      outboundFare: booking.outboundFare,
      returnFare: booking.returnFare,
    });
    if (fares) bookingForSave = { ...booking, ...fares };
  }

  // Journey time (16 Dec 2026): a booking that reaches payment without a road time (personal quotes,
  // events, golf, owner bookings) has its route measured now, so its reservation protects the real
  // journey. If that fails, the reservation uses a cautious estimate and the self-check flags it.
  if (!(Number(bookingForSave.routeDurationMinutes) > 0) && !parseJourneyDurationMinutes(bookingForSave.journeyDuration)) {
    const measured = await routeFieldsForUnmeasuredBooking(env, bookingForSave).catch(() => ({}));
    bookingForSave = { ...bookingForSave, ...measured };
  }

  // Allocate short MAT-#### before emails so confirmation shows the customer reference.
  const customerReference = paidBookingStoreConfigured(env.TRACKING_STORE)
    ? await savePaidBookingRecordFromConfirm({
        env,
        booking: bookingForSave,
        checkoutId,
        transactionId,
        transactionCode,
        amount: confirmedFareGbp,
        currency: checkout.currency ?? "GBP",
        amountPaidLabel: amountPaid,
        paymentReference,
        ...(depositSnapshot
          ? {
              paymentMethod: depositSnapshot.paymentMethod,
              totalFare: depositSnapshot.totalFare,
              onlineAmountPaid: depositSnapshot.onlineAmountPaid,
              cashBalanceDue: depositSnapshot.cashBalanceDue,
              depositPercentUsed: depositSnapshot.depositPercentUsed,
              depositMinimumUsed: depositSnapshot.depositMinimumUsed,
              ...(typeof depositSnapshot.cardBalanceDue === "number"
                ? { cardBalanceDue: depositSnapshot.cardBalanceDue }
                : {}),
            }
          : {}),
        trackingToken: tracking.token,
        calendarEventIds: calendar.eventIds ?? [],
        calendarEventIdsByLeg: calendar.calendarEventIdsByLeg,
        ...(pendingForAudit?.personalQuoteCode
          ? { personalQuoteCode: pendingForAudit.personalQuoteCode }
          : {}),
        ...(typeof pendingForAudit?.standardWebsiteAmount === "number"
          ? { standardWebsiteAmount: pendingForAudit.standardWebsiteAmount }
          : {}),
        ...(typeof pendingForAudit?.personalQuotedAmount === "number"
          ? { personalQuotedAmount: pendingForAudit.personalQuotedAmount }
          : {}),
      })
    : undefined;

  // Shared reservations (Stage 2c): this payment confirms its claim (this function runs once per
  // payment). A paid booking is never refused here; a clash or late payment is sent to the owner.
  if (paymentReference && !pendingForAudit?.isRefundTest) {
    const reservations = await confirmPaid(env as never, {
      booking: bookingForSave,
      checkoutReference: pendingForAudit?.checkoutReference ?? "",
      paymentReference,
    }).catch(() => null);
    if (reservations?.conflicts.length) {
      await notifyOwnerPush(env as never, {
        category: "bookings",
        title: "Check this booking's time",
        body: reservations.conflicts.join("; ").slice(0, 140),
        url: "/owner/?ui=mobile#bookings",
      }).catch(() => undefined);
    }
  }

  if (
    depositSnapshot?.paymentMethod === "DEPOSIT_CARD_BALANCE" &&
    paidBookingStoreConfigured(env.TRACKING_STORE) &&
    paymentReference
  ) {
    try {
      await enqueueCardBalanceBooking(env.TRACKING_STORE, paymentReference);
    } catch (error) {
      console.error("Card balance enqueue failed", error instanceof Error ? error.message : error);
    }
  }

  // Email promo code: consumed only now that the booking is paid (or its card hold is
  // authorised and the booking confirmed). Never blocks the confirmation.
  if (bookingForSave.promoCode && paymentReference) {
    await redeemPromoForPaidBooking(env, {
      booking: bookingForSave,
      checkoutId,
      bookingReference: customerReference || paymentReference,
      amountGbp: confirmedFareGbp,
      alertOwner: async (subject, body) => {
        await trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject, body });
      },
    });
  }

  if (
    paidBookingStoreConfigured(env.TRACKING_STORE) &&
    paymentReference &&
    calendar.calendarEventIdsByLeg
  ) {
    const jobs = await findTrackingJobsByPaymentReference(
      env.TRACKING_STORE,
      paymentReference,
    );
    for (const job of jobs) {
      const eventId =
        job.journeyLeg === "return"
          ? calendar.calendarEventIdsByLeg.return
          : calendar.calendarEventIdsByLeg.outbound;
      if (eventId) {
        await attachCalendarEventIdToTrackingJob(env.TRACKING_STORE, job.token, eventId);
      }
    }
  }

  const receipt = {
    ...receiptBase,
    customerReference,
  };

  let manageUrl: string | undefined;
  let manageToken: string | undefined;
  if (paidBookingStoreConfigured(env.TRACKING_STORE) && paymentReference) {
    const saved = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
    if (saved) {
      const withToken = await ensureManageBookingToken(env.TRACKING_STORE, saved);
      if (withToken.manageBookingToken) {
        manageToken = withToken.manageBookingToken;
        manageUrl = buildManageBookingUrl(
          "https://www.myairporttaxini.co.uk",
          withToken.manageBookingToken,
        );
      }
    }
  }

  const customerEmail = buildCustomerConfirmationEmail(receipt, BUSINESS_NAME, {
    trackUrl: tracking.trackUrl,
    manageUrl,
  });
  const ownerEmail = buildOwnerPaidBookingEmail(receipt, BUSINESS_NAME, {
    trackUrl: tracking.trackUrl,
  });

  // Email migration stage 3: branded confirmation via the Email Centre once "paid_confirmation" is live.
  const customerEmailResult = paidConfirmationRoutesToEmailCentre(env, booking.customerEmail)
    ? await sendPaidConfirmationViaEmailCentre(env, { receipt, manageUrl, paymentReference, to: booking.customerEmail, toName: booking.customerName }, emailCentreDepsFor(env))
    : await trySendBrandedCustomerEmail(env, {
        to: booking.customerEmail,
        toName: booking.customerName,
        subject: customerEmail.subject,
        body: customerEmail.text,
        htmlBody: customerEmail.html,
      });

  // WhatsApp copy of the confirmation (only once Meta has approved the template).
  if (paymentReference) {
    await sendBookingConfirmedWhatsApp(env, {
      paymentReference,
      customerReference,
      customerName: booking.customerName,
      mobile: booking.mobileNumber,
      tripDate: booking.tripDate,
      tripTime: booking.tripTime,
      pickupLabel: booking.pickupLabel,
      dropoffLabel: booking.dropoffLabel,
      manageToken,
    });
    // Flight number left blank at booking: ask for it with the Manage booking button.
    const missingFlight = missingAirportCollectionFlight(booking);
    if (missingFlight) {
      await sendAddFlightNumberWhatsApp(env, {
        paymentReference,
        customerReference,
        customerName: booking.customerName,
        mobile: booking.mobileNumber,
        collectionDate: missingFlight.date,
        collectionTime: missingFlight.time,
        manageToken,
      });
    }
  }

  // Hidden BCC of this same customer email is applied inside the customer send.
  // This separate message is the short operational alert, not a second invoice.
  const ownerEmailResult = await trySendOwnerOperationalEmail(env, {
    to: ownerInbox(env),
    subject: ownerEmail.subject,
    body: ownerEmail.body,
  });
  const ownerNotifySent = ownerEmailResult.sent;
  // Direct phone alert (doesn't wait for the email to be forwarded into the inbox). Never throws.
  await notifyOwnerPush(env as never, {
    category: "bookings",
    title: "New confirmed booking",
    body: `${booking.customerName || "Customer"} — ${booking.tripDate} ${booking.tripTime}`.slice(0, 140),
    url: "/owner/?ui=mobile#bookings",
  }).catch(() => undefined);

  // Keep the real email outcome with the booking, so a later refresh of the confirmation
  // page reports what actually happened instead of assuming the emails went out.
  if (paidBookingStoreConfigured(env.TRACKING_STORE)) {
    try {
      const saved = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
      if (saved) {
        await savePaidBookingRecord(env.TRACKING_STORE, {
          ...saved,
          confirmationEmails: {
            customerSent: customerEmailResult.sent,
            ownerSent: ownerNotifySent,
            at: new Date().toISOString(),
          },
        });
      }
    } catch (error) {
      console.error("Confirmation email status save failed", error instanceof Error ? error.message : "");
    }
  }

  try {
    const txn = booking.quoteTransactionId?.trim() || "";
    const bookedRef = customerReference?.trim() || paymentReference;
    if (txn && bookedRef && quoteSessionStoreConfigured(env.TRACKING_STORE)) {
      try { await recordBookingFunnelEvent(env.TRACKING_STORE, txn, "paid"); }
      catch (error) { console.error("Paid booking funnel event failed", error); }
      await markQuoteSessionBookedInStore(env.TRACKING_STORE, {
        quoteTransactionId: txn,
        bookingReference: bookedRef,
        fallback: {
          pickupLabel: booking.pickupLabel,
          dropoffLabel: booking.dropoffLabel,
          airportCode: booking.airportCode,
          journeyDirection: booking.tripLabel,
          returnJourney: booking.returnJourney,
          passengers: booking.passengers,
          suitcases: booking.suitcases,
          vehicle: booking.vehicle,
          airportAccessFeeGbp: booking.airportAccessChargeGbp,
          totalGbp:
            booking.finalAmountPayableGbp ??
            parseGbpAmount(receipt.amountPaid),
          estimatedPriceLabel: receipt.amountPaid,
          source: "website",
        },
      });
    }
  } catch (error) {
    console.error("Quote session booked mark after payment failed", error);
  }

  await maybeRecordMarketingFromPayload(env.TRACKING_STORE, {
    email: booking.customerEmail,
    name: booking.customerName,
    source: "paid-booking",
    marketingOptIn: booking.marketingOptIn,
    marketingOptInAt: booking.marketingOptInAt,
    marketingConsentVersion: booking.marketingConsentVersion,
  });

  if (pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    await markPendingCheckoutFinalized(env.TRACKING_STORE, checkoutId, paymentReference);
    const pending = pendingForAudit ?? (await getPendingCheckout(env.TRACKING_STORE, checkoutId));
    if (pending?.shortNoticeToken) {
      await markShortNoticePaid(
        env.TRACKING_STORE,
        pending.shortNoticeToken,
        paymentReference,
        checkoutId,
        {
          legacyCheckoutRecordedAt: pending.createdAt,
          sumUpCheckoutCreatedAt: checkout.date ?? null,
        },
      );
    }
    if (pending?.a2aQuoteToken) {
      await markA2aQuotePaid(
        env.TRACKING_STORE,
        pending.a2aQuoteToken,
        paymentReference,
        checkoutId,
      );
    }
    // Consume single-use personal quotes only after SumUp PAID finalize — never on Pay click.
    if (pending?.personalQuoteCode) {
      await markPersonalQuoteUsed(
        env.TRACKING_STORE,
        pending.personalQuoteCode,
        paymentReference,
        checkoutId,
      );
    }
    if (pending?.quickQuoteId) {
      await markQuickQuotePaid(env.TRACKING_STORE, pending.quickQuoteId, paymentReference);
    }
    if (pending?.savedQuoteToken) {
      await markSavedQuoteBookedFromPayment(env.TRACKING_STORE, pending.savedQuoteToken, {
        paymentReference,
        checkoutId,
      });
    }
    if (pending?.returnOfferToken && pending.returnOfferOriginalPaymentReference) {
      const tokenHash = await hashReturnOfferToken(pending.returnOfferToken);
      const offer = await getReturnOfferByTokenHash(env.TRACKING_STORE, tokenHash);
      if (offer && offer.status === "SENT") {
        await markReturnOfferRedeemed(
          env.TRACKING_STORE,
          offer.originalPaymentReference,
          paymentReference,
        );
      }
    }
  }

  if (customerEmailResult.sent) {
    await queueMeetGreetEmail(env, paymentReference).catch(error => console.error("Meet & Greet email queue failed", error));
  }

  const emailSent = customerEmailResult.sent && ownerNotifySent;
  const emailWarnings: string[] = [];

  if (!customerEmailResult.sent) {
    emailWarnings.push(
      customerEmailResult.error
        ? `Customer confirmation email failed: ${customerEmailResult.error}`
        : "Customer confirmation email failed",
    );
  }

  if (!ownerNotifySent) {
    emailWarnings.push(
      ownerEmailResult.error
        ? `Owner notification email failed: ${ownerEmailResult.error}`
        : "Owner notification email failed",
    );
  }

  await maybeUploadPaidBookingAdsConversion({
    env,
    paymentReference,
    amount: confirmedFareGbp,
    currency: checkout.currency ?? "GBP",
    attribution: booking.attribution,
  });

  return {
    ok: true,
    paid: true,
    meetGreetFeeGbp: booking.meetGreetFeeGbp,
    amountPaid,
    paymentReference,
    ...(customerReference ? { customerReference } : {}),
    emailSent,
    customerEmailSent: customerEmailResult.sent,
    ownerEmailSent: ownerNotifySent,
    ...(emailWarnings.length > 0 ? { emailWarning: emailWarnings.join("; ") } : {}),
    calendarLogged: calendar.logged,
    calendarEvents: calendar.events ?? 0,
    ...(calendar.error ? { calendarWarning: calendar.error } : {}),
    trackingCreated: tracking.created,
    ...(tracking.trackUrl ? { trackUrl: tracking.trackUrl } : {}),
    purchase: verifiedPurchase({
      paymentReference,
      customerReference,
      amount: confirmedFareGbp,
      currency: checkout.currency,
    }),
    ...(depositSnapshot
      ? {
          paymentMethod: depositSnapshot.paymentMethod,
          totalFare: depositSnapshot.totalFare,
          onlineAmountPaid: depositSnapshot.onlineAmountPaid,
          cashBalanceDue: depositSnapshot.cashBalanceDue,
        }
      : {}),
  };
}

/** Prefer server-stored booking (has contact details) over a thin client payload. */
export async function resolveBookingForCheckout(
  env: FinalizeEnv,
  checkoutId: string,
  clientBooking: PaidBookingDetails | null,
): Promise<PaidBookingDetails | null> {
  if (pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
    if (pending?.booking?.customerEmail && pending.booking.mobileNumber) {
      return pending.booking;
    }
    if (pending?.booking?.customerEmail) {
      // Merge mobile from client if pending was stored without it (legacy).
      if (clientBooking?.mobileNumber && !pending.booking.mobileNumber) {
        return { ...pending.booking, mobileNumber: clientBooking.mobileNumber };
      }
      return pending.booking;
    }
  }
  return clientBooking;
}

function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return "";
}

function checkoutIdFromRecord(record: Record<string, unknown> | null | undefined): string {
  if (!record) return "";
  const nestedData =
    record.data && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : undefined;
  const nestedCheckout =
    record.checkout && typeof record.checkout === "object"
      ? (record.checkout as Record<string, unknown>)
      : undefined;
  const nestedPayload =
    record.payload && typeof record.payload === "object"
      ? (record.payload as Record<string, unknown>)
      : undefined;
  const nestedEvent =
    record.event && typeof record.event === "object"
      ? (record.event as Record<string, unknown>)
      : undefined;

  return firstNonEmpty(
    record.id,
    record.checkout_id,
    record.checkoutId,
    record.checkout_uuid,
    record.resource_id,
    nestedData?.id,
    nestedData?.checkout_id,
    nestedData?.checkoutId,
    nestedCheckout?.id,
    nestedCheckout?.checkout_id,
    nestedPayload?.id,
    nestedPayload?.checkout_id,
    nestedEvent?.id,
    nestedEvent?.checkout_id,
  );
}

/** Extract SumUp checkout id from webhook JSON (and common nested shapes). */
export function extractCheckoutIdFromWebhookPayload(payload: unknown): string {
  if (!payload) return "";
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    // Bare UUID or id string
    if (/^[0-9a-f-]{20,}$/i.test(trimmed)) return trimmed;
    try {
      return extractCheckoutIdFromWebhookPayload(JSON.parse(trimmed));
    } catch {
      return "";
    }
  }
  if (typeof payload !== "object") return "";
  return checkoutIdFromRecord(payload as Record<string, unknown>);
}

/** Also accept checkout id from query string / form fields (SumUp return variants). */
export function extractCheckoutIdFromRequest(
  request: Request,
  payload: unknown,
): string {
  const fromBody = extractCheckoutIdFromWebhookPayload(payload);
  if (fromBody) return fromBody;

  const url = new URL(request.url);
  const fromQuery = firstNonEmpty(
    url.searchParams.get("id"),
    url.searchParams.get("checkout_id"),
    url.searchParams.get("checkoutId"),
    url.searchParams.get("checkout-id"),
  );
  if (fromQuery) return fromQuery;

  return "";
}

/** All browser/webhook callers share the same durable operation per checkout. */
export async function finalizePaidCheckout(input: Parameters<typeof finalizePaidCheckoutOnce>[0]): Promise<FinalizePaidCheckoutResult> {
  if (!input.env.SUMUP_API_KEY?.trim() && !(isStripeCheckoutId(input.checkoutId) && stripeConfigured())) {
    return finalizePaidCheckoutOnce(input);
  }
  // Safe reads must remain retryable. Claim only after SumUp confirms PAID;
  // a temporary GET failure must not strand an otherwise valid payment.
  if (input.env.TRACKING_STORE) {
    const existing = await getPaidBookingRecordByCheckoutId(input.env.TRACKING_STORE, input.checkoutId);
    const pending = existing ? await getPendingCheckout(input.env.TRACKING_STORE, input.checkoutId) : null;
    if (existing && pending?.checkoutKind !== "amendment-topup") return finalizePaidCheckoutOnce(input);
  }
  const checkout = input.checkout ?? await getSumUpCheckout(input.env.SUMUP_API_KEY?.trim() ?? "", input.checkoutId);
  if (!isSumUpCheckoutPaid(checkout)) return finalizePaidCheckoutOnce({...input, checkout});
  try {
    const {result,reused}=await runPaymentOperation({
      namespace:input.env.QUOTE_LEAD_COORDINATOR,
      key:`payment-finalize:${await paymentOperationHash(input.checkoutId)}`,
      run:()=>finalizePaidCheckoutOnce({...input, checkout}),
      retrySafe:result=>!result.paid,
    });
    return reused ? {...result,alreadyFinalized:true} : result;
  } catch(error) {
    if(!(error instanceof PaymentOperationBusy)) throw error;
    return {ok:false,paid:false,amountPaid:"",paymentReference:"",emailSent:false,customerEmailSent:false,ownerEmailSent:false,calendarLogged:false,calendarEvents:0,trackingCreated:false,error:error.message};
  }
}
