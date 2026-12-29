import { hasUncertainPayment, markPaymentPending, clearPaymentPending, PaymentOutcomeUncertainError } from "./payment-attempt-guard";
import { PREVIEW_PAYMENTS_DISABLED_MESSAGE, previewPaymentsDisabled } from "@/lib/preview-payments";
import { SITE } from "@/lib/data";
import type { BookingDetails } from "@/lib/booking-message";
import {
  resolvePaymentsApiUrl,
  resolvePaymentsConfirmApiUrl,
} from "@/lib/worker-api";
import {
  isValidCapacityPassengerCount,
  isValidCapacitySuitcaseCount,
  PUBLIC_MINIBUS_PASSENGER_LIMIT_ERROR,
  PUBLIC_MINIBUS_SUITCASE_LIMIT_ERROR,
} from "../../shared/passenger-limits";
import {
  isValidPersonalQuotePassengerCount,
  PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR,
} from "../../shared/personal-quote";
import { getPaymentBookingBlockers } from "../../shared/paid-booking-gate";
import { MEET_GREET_PRICING_ON_TOP, MEET_GREET_PRICING_RULE } from "../../shared/meet-greet";
import { getAirportPickupFlightNumberBlockers } from "../../shared/flight-lookup";
import { resolvePaymentAirportContextFromAddresses } from "../../shared/open-website-payment-fares";
import {
  bookingWithConsentedAdsAttribution,
  currentMeasurementConsent,
} from "@/lib/ads-attribution";
import {
  customerSmartAvailabilityPreviewHeaders,
  withCustomerSmartAvailabilityPreviewUrl,
} from "@/lib/customer-smart-availability-client";
import {
  OWNER_NO_AVAILABILITY_CODE,
  OWNER_NO_AVAILABILITY_MESSAGE,
} from "../../shared/booking-notice";

export type PaymentCheckoutRequest = {
  amount: number;
  description: string;
  checkoutReference?: string;
  redirectUrl?: string;
  /** Full booking with customer email + mobile — stored server-side before SumUp redirect. */
  booking?: BookingDetails;
  /**
   * This tab's earlier unpaid payment page for a booking the customer has since changed.
   * The server closes it so the old link can no longer be paid.
   */
  supersedesCheckoutId?: string;
  /** After Owner approval — pay the locked short-notice booking (no re-entry). */
  shortNoticeToken?: string;
  /** After Owner A2A quote approval — pay the locked personalised quote. */
  a2aQuoteToken?: string;
  /** Flight details collected after approval; the server keeps all other quote fields locked. */
  quoteFlightDetails?: { flightNumber: string; returnFlightNumber: string };
  /**
   * Personal quote code. Server re-validates and overwrites `amount` from KV.
   * Never rely on the client amount when this is set.
   */
  personalQuoteCode?: string;
  /**
   * Quick Quote opaque id. Server re-validates and overwrites `amount` from KV.
   * Never rely on the client amount when this is set.
   */
  quickQuoteId?: string;
  /**
   * Saved Quote opaque token. Server uses the locked fixed price from KV.
   * Never rely on the client amount when this is set.
   */
  savedQuoteToken?: string;
  /** Website-calculated fare for audit only when a personal quote is applied. */
  standardWebsiteAmount?: number;
  /**
   * Customer Express Drop-Off choice only (true/false).
   * Server derives eligibility and fee — never trust a browser-supplied fee/total.
   */
  expressDropOffSelected?: boolean;
  outboundExpressDropOffSelected?: boolean;
  returnExpressDropOffSelected?: boolean;
  meetGreetSelected?: boolean;
  terminalAccessChoices?: import("../../shared/meet-greet").TerminalAccessChoices;
  outboundAirportAccessOption?: "express" | "free" | "meet-greet";
  returnAirportAccessOption?: "express" | "free" | "meet-greet";
  /**
   * Journey fare before airport access.
   * Used with the authoritative website fare composer on open-website checkout.
   * Server reconciles / requotes — never trusts this alone for SumUp.
   */
  journeyFareGbp?: number;
  /** Undiscounted airport fixed costs already in `amount` (after any valid A2A removals). */
  airportFixedCostsGbp?: number;
  /**
   * Airport-to-airport only: fee line ids the customer independently removed.
   * Ignored unless that airport allows a free-area choice (BFS/BHD).
   */
  removedAirportFeeIds?: string[];
  /**
   * Selected Google / Ideal / GetAddress place IDs from autocomplete.
   * Worker resolves these with its own API keys for OSRM — never trusts client lat/lng.
   */
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
  /** Live route metrics so the Worker can requote with the canonical engine. */
  routeMetrics?: { distanceKm: number; durationMinutes: number } | null;
  /**
   * Final amount shown on the quote card / consent checkbox / price breakdown.
   * Worker compares this to its authoritative final — mismatch → 409, never silent replace.
   */
  acceptedFinalAmountGbp?: number;
  /**
   * Opaque Worker quote receipt. Sent back unchanged.
   * The Worker verifies it. The browser cannot price from it.
   */
  quoteReceipt?: string;
  /** Secure return-offer token from /book?returnOffer= — server validates and applies 5%. */
  returnOfferToken?: string;
  /**
   * Email promo code the customer applied (open website bookings only). The Worker checks it
   * against the booking email, expiry and minimum fare, and recalculates the discount itself.
   */
  promoCode?: string;
  /** Accommodation guest link's key. The Worker checks the partner, the journey and the price itself. */
  partnerToken?: string;
  /**
   * Smart Journey (Stage 2c): the signed optional fare the customer chose. The Worker checks it
   * again and charges the offer's price; the browser never sets that price.
   */
  smartJourneyOffer?: string;
  /**
   * Homepage / normal website instant quote only. Worker ignores this on
   * Personal Quotes, Quick Quotes, saved quotes, short-notice, A2A tokens.
   * Do not send client percent/minimum/deposit — Worker recalculates.
   */
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  /** Required when paymentMethod is DEPOSIT_CASH. */
  cashAgreementAccepted?: boolean;
  /** Required when paymentMethod is DEPOSIT_CARD_BALANCE. */
  cardBalanceAgreementAccepted?: boolean;
};

export type PaymentCheckoutResult = {
  paymentUrl?: string;
  checkoutId?: string;
  checkoutReference?: string;
  /** True only after the Worker has persisted the pending paid-booking record. */
  bookingSaved?: boolean;
  /** Stable server-issued reference for booking-request conversion deduplication. */
  bookingReference?: string;
  ownerAttemptEmailSent?: boolean;
  /** Server diverted to Owner approval instead of SumUp. */
  shortNotice?: boolean;
  /** High combined passenger + luggage load held for capacity confirmation. */
  luggageCapacity?: boolean;
  holdReasons?: string[];
  reference?: string;
  whatsappUrl?: string;
  /** Stripe: on-site page where the customer authorises a card hold for the request. */
  cardHoldUrl?: string;
  automaticBookingsAvailableFrom?: string | null;
  automaticBookingsAvailableFromLabel?: string | null;
  blockingPeriodId?: string | null;
  blockingPeriodLabel?: string | null;
  underMinimumNotice?: boolean;
  /** 7-Seater notice request. Payment stays closed until the owner approves it. */
  minibusNotice?: boolean;
  /** Notice period applied by the Worker for this request. */
  minimumBookingNoticeHours?: number;
  minimumNoticeHours?: number;
  amount?: number;
  amountLabel?: string;
  status?: string;
  shortNoticeReference?: string;
};

/** The Worker refused the promo code (expired, used, below minimum, other offer applied, ...). */
export type PaymentPromoRejectedError = Error & {
  code: "promo_rejected";
  promoReason: string;
};

export function isPaymentPromoRejectedError(error: unknown): error is PaymentPromoRejectedError {
  return (
    error instanceof Error &&
    (error as PaymentPromoRejectedError).code === "promo_rejected"
  );
}

export type PaymentFareMismatchError = Error & {
  code: "fare_mismatch";
  displayedAmountGbp: number;
  serverAmountGbp: number;
};

export type PaymentVehicleUnavailableError = Error & {
  code: "vehicle_unavailable";
};

export function isPaymentVehicleUnavailableError(
  error: unknown,
): error is PaymentVehicleUnavailableError {
  return (
    error instanceof Error &&
    (error as PaymentVehicleUnavailableError).code === "vehicle_unavailable"
  );
}

export function isPaymentFareMismatchError(
  error: unknown,
): error is PaymentFareMismatchError {
  return (
    error instanceof Error &&
    (error as PaymentFareMismatchError).code === "fare_mismatch" &&
    Number.isFinite((error as PaymentFareMismatchError).displayedAmountGbp) &&
    Number.isFinite((error as PaymentFareMismatchError).serverAmountGbp)
  );
}

export type PaymentRouteReconfirmationError = Error & {
  code: "route_reconfirmation_required";
  endpoint?: "pickup" | "dropoff" | "both";
};

export function isPaymentRouteReconfirmationError(
  error: unknown,
): error is PaymentRouteReconfirmationError {
  return (
    error instanceof Error &&
    (error as PaymentRouteReconfirmationError).code === "route_reconfirmation_required"
  );
}

export type PaymentRouteServiceUnavailableError = Error & {
  code: "route_service_unavailable";
};

export function isPaymentRouteServiceUnavailableError(
  error: unknown,
): error is PaymentRouteServiceUnavailableError {
  return (
    error instanceof Error &&
    (error as PaymentRouteServiceUnavailableError).code === "route_service_unavailable"
  );
}

export type PaymentOwnerNoAvailabilityError = Error & {
  code: typeof OWNER_NO_AVAILABILITY_CODE;
};

export function isPaymentOwnerNoAvailabilityError(
  error: unknown,
): error is PaymentOwnerNoAvailabilityError {
  return (
    error instanceof Error &&
    (error as PaymentOwnerNoAvailabilityError).code === OWNER_NO_AVAILABILITY_CODE
  );
}

export type PaymentConfirmationResult = {
  meetGreetFeeGbp?: number;
  amountPaid: string;
  paymentReference: string;
  /** Short customer-facing MAT-#### when available. */
  customerReference?: string;
  emailSent?: boolean;
  customerEmailSent?: boolean;
  ownerEmailSent?: boolean;
  emailWarning?: string;
  trackUrl?: string;
  calendarLogged?: boolean;
  calendarWarning?: string;
  amendmentTopUp?: boolean;
  bookingPaymentReference?: string;
  manageBookingPath?: string;
  /** Server-authored only after SumUp reports the checkout paid. */
  purchase?: {
    transactionId: string;
    bookingReference: string;
    value: number;
    currency: string;
  };
  booking?: {
    paymentReference: string;
    customerReference?: string;
    customerName: string;
    customerEmail: string;
    tripDate: string;
    tripTime: string;
    pickupLabel: string;
    dropoffLabel: string;
    amountPaidLabel: string;
    journeyFare: number;
  };
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  totalFare?: number;
  onlineAmountPaid?: number;
  cashBalanceDue?: number;
};

const PAYMENTS_API_URL = resolvePaymentsApiUrl();
const PAYMENTS_CONFIRM_API_URL = resolvePaymentsConfirmApiUrl();

export function isSumUpPaymentEnabled(): boolean {
  return Boolean(PAYMENTS_API_URL);
}

/**
 * SumUp returns customers here — dedicated thank-you URL for Google Ads conversion.
 * Always use the canonical www origin (never apex or the current page host).
 * Apex myairporttaxini.co.uk/booking-confirmed/ 404s; www serves the page.
 */
export function buildPaymentRedirectUrl(returnToken?: string): string {
  const origin = SITE.url.replace(/\/$/, "");
  const url = new URL("/booking-confirmed/", `${origin}/`);
  url.searchParams.set("payment", "return");
  if (returnToken) {
    url.searchParams.set("return_token", returnToken);
  }
  return url.toString();
}

export async function createPaymentCheckout(
  request: PaymentCheckoutRequest,
): Promise<PaymentCheckoutResult> {
  // Vercel preview sites must never start a live payment or booking (see preview-payments.ts).
  if (previewPaymentsDisabled()) {
    throw new Error(PREVIEW_PAYMENTS_DISABLED_MESSAGE);
  }
  if (!PAYMENTS_API_URL) {
    throw new Error("Online payment is not configured");
  }

  if (!request.shortNoticeToken && !request.a2aQuoteToken) {
    if (!request.booking) {
      throw new Error("Missing booking details");
    }
    const blockers = getPaymentBookingBlockers(request.booking);
    if (blockers.length > 0) {
      throw new Error(blockers[0]);
    }

    const flightAirportCtx = resolvePaymentAirportContextFromAddresses(
      request.booking.pickupLabel ?? "",
      request.booking.dropoffLabel ?? "",
    );
    if (flightAirportCtx.ok) {
      const flightBlockers = getAirportPickupFlightNumberBlockers({
        airportContext: flightAirportCtx.context,
        returnJourney: Boolean(request.booking.returnJourney),
        flightNumber: request.booking.flightNumber,
        returnFlightNumber: request.booking.returnFlightNumber,
        allowMissing: true,
      });
      if (flightBlockers.length > 0) {
        throw new Error(flightBlockers[0]);
      }
    }

    if (!isValidCapacityPassengerCount(request.booking.passengers)) {
      throw new Error(PUBLIC_MINIBUS_PASSENGER_LIMIT_ERROR);
    }
    if (!isValidCapacitySuitcaseCount(request.booking.suitcases)) {
      throw new Error(PUBLIC_MINIBUS_SUITCASE_LIMIT_ERROR);
    }
    if (
      request.personalQuoteCode &&
      !isValidPersonalQuotePassengerCount(request.booking.passengers)
    ) {
      throw new Error(PERSONAL_QUOTE_PASSENGER_LIMIT_ERROR);
    }
  }

  const booking = request.booking
    ? bookingWithConsentedAdsAttribution(request.booking)
    : undefined;

  void import("@/lib/ad-fraud-events").then(({ recordAdFraudBehaviour }) => {
    recordAdFraudBehaviour("payment_started");
  });

  if (hasUncertainPayment()) throw new PaymentOutcomeUncertainError();
  markPaymentPending();
  const response = await fetch(withCustomerSmartAvailabilityPreviewUrl(PAYMENTS_API_URL), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...customerSmartAvailabilityPreviewHeaders(),
    },
    body: JSON.stringify({
      quoteProtocol: "optional-terminal-access-v4",
      // Tells the Worker which rule this page totals Meet & Greet by, so it charges by the same one
      // (shared/meet-greet.ts, owner 25 Dec 2026). Sent only by a page that totals it on top.
      ...(MEET_GREET_PRICING_RULE === "on-top" ? { meetGreetPricing: MEET_GREET_PRICING_ON_TOP } : {}),
      amount: request.amount,
      description: request.description,
      meetGreetSelected: request.meetGreetSelected === true,
      checkoutReference: request.checkoutReference,
      redirectUrl: request.redirectUrl ?? buildPaymentRedirectUrl(),
      measurementConsent: currentMeasurementConsent(),
      ...(booking ? { booking } : {}),
      ...(request.supersedesCheckoutId ? { supersedesCheckoutId: request.supersedesCheckoutId } : {}),
      ...(request.shortNoticeToken ? { shortNoticeToken: request.shortNoticeToken } : {}),
      ...(request.a2aQuoteToken ? { a2aQuoteToken: request.a2aQuoteToken } : {}),
      ...(request.a2aQuoteToken && request.quoteFlightDetails ? { quoteFlightDetails: request.quoteFlightDetails } : {}),
      ...(request.personalQuoteCode ? { personalQuoteCode: request.personalQuoteCode } : {}),
      ...(request.smartJourneyOffer ? { smartJourneyOffer: request.smartJourneyOffer } : {}),
      ...(request.quickQuoteId ? { quickQuoteId: request.quickQuoteId } : {}),
      ...(request.savedQuoteToken ? { savedQuoteToken: request.savedQuoteToken } : {}),
      ...(typeof request.standardWebsiteAmount === "number"
        ? { standardWebsiteAmount: request.standardWebsiteAmount }
        : {}),
      ...(typeof request.expressDropOffSelected === "boolean"
        ? { expressDropOffSelected: request.expressDropOffSelected }
        : {}),
      ...(typeof request.outboundExpressDropOffSelected === "boolean"
        ? { outboundExpressDropOffSelected: request.outboundExpressDropOffSelected }
        : {}),
      ...(typeof request.returnExpressDropOffSelected === "boolean"
        ? { returnExpressDropOffSelected: request.returnExpressDropOffSelected }
        : {}),
      ...(request.outboundAirportAccessOption
        ? { outboundAirportAccessOption: request.outboundAirportAccessOption }
        : {}),
      ...(request.returnAirportAccessOption
        ? { returnAirportAccessOption: request.returnAirportAccessOption }
        : {}),
      ...(typeof request.journeyFareGbp === "number"
        ? { journeyFareGbp: request.journeyFareGbp }
        : {}),
      ...(typeof request.airportFixedCostsGbp === "number"
        ? { airportFixedCostsGbp: request.airportFixedCostsGbp }
        : {}),
      ...(Array.isArray(request.removedAirportFeeIds)
        ? {
            removedAirportFeeIds: request.removedAirportFeeIds
              .map((id) => String(id).trim())
              .filter(Boolean),
          }
        : {}),
      ...(request.pickupPlaceId?.trim()
        ? { pickupPlaceId: request.pickupPlaceId.trim() }
        : {}),
      ...(request.dropoffPlaceId?.trim()
        ? { dropoffPlaceId: request.dropoffPlaceId.trim() }
        : {}),
      ...(request.routeMetrics &&
      Number.isFinite(request.routeMetrics.distanceKm) &&
      Number.isFinite(request.routeMetrics.durationMinutes)
        ? {
            routeMetrics: {
              distanceKm: request.routeMetrics.distanceKm,
              durationMinutes: request.routeMetrics.durationMinutes,
            },
          }
        : {}),
      ...(typeof request.acceptedFinalAmountGbp === "number" &&
      Number.isFinite(request.acceptedFinalAmountGbp)
        ? {
            acceptedFinalAmountGbp:
              Math.round(Number(request.acceptedFinalAmountGbp) * 100) / 100,
          }
        : {}),
      ...(typeof request.quoteReceipt === "string" && request.quoteReceipt.startsWith("v4-optional-terminal-access.")
        ? { quoteReceipt: request.quoteReceipt }
        : {}),
      ...(request.returnOfferToken?.trim()
        ? { returnOfferToken: request.returnOfferToken.trim() }
        : {}),
      ...(request.promoCode?.trim() ? { promoCode: request.promoCode.trim() } : {}),
      ...(request.partnerToken ? { partnerToken: request.partnerToken } : {}),
      ...(request.paymentMethod === "DEPOSIT_CASH" ||
      request.paymentMethod === "FULL_ONLINE" ||
      request.paymentMethod === "DEPOSIT_CARD_BALANCE"
        ? { paymentMethod: request.paymentMethod }
        : {}),
      ...(request.cashAgreementAccepted === true ? { cashAgreementAccepted: true } : {}),
      ...(request.cardBalanceAgreementAccepted === true ? { cardBalanceAgreementAccepted: true } : {}),
    }),
  }).catch(() => { throw new PaymentOutcomeUncertainError(); });

  const payload = await response.json().catch(() => null);

  // Network loss, malformed responses and ambiguous server failures must not
  // invite another checkout. Only an explicit validation rejection is retryable.
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || (response.status >= 500 && payload.code !== "route_service_unavailable") || payload.code === "payment_in_progress") {
    throw new PaymentOutcomeUncertainError();
  }
  if (!response.ok) clearPaymentPending();

  if (!response.ok) {
    if (
      (response.status === 409 || response.status === 422) &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "vehicle_unavailable"
    ) {
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "7 Seater Minibus is currently unavailable for online booking. Please choose another vehicle or contact us.";
      const unavailable = new Error(message) as PaymentVehicleUnavailableError;
      unavailable.code = "vehicle_unavailable";
      throw unavailable;
    }
    if (response.status === 409 && (payload as { code?: unknown }).code === "partner_rejected") {
      throw Object.assign(new Error(String((payload as { error?: unknown }).error || "The guest discount isn’t available for this booking.")), { code: "partner_rejected" });
    }
    if (response.status === 409 && (payload as { code?: unknown }).code === "smart_journey_unavailable") {
      const gone = new Error(
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.",
      ) as Error & { code: string };
      gone.code = "smart_journey_unavailable";
      throw gone;
    }
    if (
      response.status === 409 &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "promo_rejected"
    ) {
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "Your promo code couldn't be applied.";
      const rejected = new Error(message) as PaymentPromoRejectedError;
      rejected.code = "promo_rejected";
      rejected.promoReason = String((payload as { promoReason?: unknown }).promoReason ?? "");
      throw rejected;
    }
    if (
      response.status === 409 &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "fare_mismatch"
    ) {
      const displayed = Number((payload as { displayedAmountGbp?: unknown }).displayedAmountGbp);
      const server = Number((payload as { serverAmountGbp?: unknown }).serverAmountGbp);
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "Your fare has changed. Please review the updated price before continuing to payment.";
      const mismatch = new Error(message) as PaymentFareMismatchError;
      mismatch.code = "fare_mismatch";
      mismatch.displayedAmountGbp = Number.isFinite(displayed) ? displayed : 0;
      mismatch.serverAmountGbp = Number.isFinite(server) ? server : 0;
      throw mismatch;
    }
    if (
      (response.status === 409 || response.status === 400 || response.status === 422) &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "route_reconfirmation_required"
    ) {
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "Please select your pickup and drop-off addresses again from the suggestions";
      const endpointRaw = String((payload as { endpoint?: unknown }).endpoint ?? "both");
      const endpoint =
        endpointRaw === "pickup" || endpointRaw === "dropoff" || endpointRaw === "both"
          ? endpointRaw
          : "both";
      const reconfirm = new Error(message) as PaymentRouteReconfirmationError;
      reconfirm.code = "route_reconfirmation_required";
      reconfirm.endpoint = endpoint;
      throw reconfirm;
    }
    if (
      (response.status === 409 || response.status === 400) &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === OWNER_NO_AVAILABILITY_CODE
    ) {
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : OWNER_NO_AVAILABILITY_MESSAGE;
      const closed = new Error(message) as PaymentOwnerNoAvailabilityError;
      closed.code = OWNER_NO_AVAILABILITY_CODE;
      throw closed;
    }
    if (
      (response.status === 503 || response.status === 409 || response.status === 502) &&
      payload &&
      typeof payload === "object" &&
      (payload as { code?: unknown }).code === "route_service_unavailable"
    ) {
      const message =
        typeof (payload as { error?: unknown }).error === "string"
          ? String((payload as { error: string }).error)
          : "We could not verify the road route just now. Your addresses look fine — please try payment again in a moment.";
      const unavailable = new Error(message) as PaymentRouteServiceUnavailableError;
      unavailable.code = "route_service_unavailable";
      throw unavailable;
    }
    const message =
      payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error?: unknown }).error)
        : "Could not start payment";
    throw new Error(message);
  }

  if (!payload || typeof payload !== "object") {
    throw new Error("Payment service returned an invalid response");
  }

  const result = payload as PaymentCheckoutResult;
  if (result.shortNotice && result.reference && result.whatsappUrl) {
    clearPaymentPending();
    return result;
  }

  if (typeof result.paymentUrl !== "string" || !result.paymentUrl || !result.checkoutId) {
    throw new PaymentOutcomeUncertainError();
  }

  clearPaymentPending();
  return result;
}

export async function confirmPaidBooking(
  checkoutId: string,
  booking?: BookingDetails | null,
): Promise<PaymentConfirmationResult> {
  if (booking && !isValidCapacityPassengerCount(booking.passengers)) {
    throw new Error(PUBLIC_MINIBUS_PASSENGER_LIMIT_ERROR);
  }
  if (booking && !isValidCapacitySuitcaseCount(booking.suitcases)) {
    throw new Error(PUBLIC_MINIBUS_SUITCASE_LIMIT_ERROR);
  }

  if (!PAYMENTS_CONFIRM_API_URL) {
    throw new Error("Online payment is not configured");
  }

  const response = await fetch(PAYMENTS_CONFIRM_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      checkoutId,
      ...(booking ? { booking } : {}),
    }),
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error?: unknown }).error)
        : "Could not confirm payment";
    throw new Error(message);
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as PaymentConfirmationResult).amountPaid !== "string"
  ) {
    throw new Error("Payment confirmation returned an invalid response");
  }

  return payload as PaymentConfirmationResult;
}
