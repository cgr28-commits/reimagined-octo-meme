import { parseWebsiteFareComparison, type WebsiteFareComparison } from "../../shared/website-fare-comparison";
import { parseWebsiteQuoteOffer, type WebsiteQuoteOffer } from "../../shared/promotional-offer";
import type { OwnerFareBreakdown } from "./owner-fare-breakdown";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  customerSmartAvailabilityPreviewHeaders,
  withCustomerSmartAvailabilityPreviewUrl,
} from "@/lib/customer-smart-availability-client";
import type {
  QuickQuoteDiscountType,
  QuickQuoteJourney,
  QuickQuotePriceSource,
  QuickQuotePublicSummary,
  QuickQuoteValidityMode,
  QuickQuoteVehicleChoice,
} from "../../shared/quick-quote";
import type { TripRouteMetrics } from "@/lib/trip-route";
import {
  parsePublicCustomerAlternativeTimes,
  type CustomerPublicAlternativeTime,
} from "../../shared/customer-smart-availability";
import {
  parsePublicOwnerAvailability,
  type PublicOwnerAvailability,
} from "../../shared/booking-notice";
import type { PublicDepositCashOffer } from "../../shared/deposit-cash";

const WORKER_BASE = resolveWorkerBaseUrl();

export type {
  QuickQuoteJourney,
  QuickQuotePublicSummary,
  QuickQuoteVehicleChoice,
  QuickQuoteDiscountType,
  QuickQuotePriceSource,
  QuickQuoteValidityMode,
};

export type CustomerSmartAvailabilityQuoteSignal = {
  enforced: boolean;
  available: boolean;
  blocked: boolean;
  customerMessage: string | null;
  alternativeTimes?: CustomerPublicAlternativeTime[];
  positioningBlocked?: boolean;
  blockedLeg?: "outbound" | "return";
};

export type QuickQuoteCalculateResult =
  | {
      ok: true;
      amount: number;
      amountLabel: string;
      vehicleType: string;
      vehicleChoice?: QuickQuoteVehicleChoice;
      premiumApplied: boolean;
      returnJourney: boolean;
      journeyFareGbp?: number;
      /** Dublin toll allowance included in the journey fare; never discounted. */
      dublinTollsGbp?: number;
      nightWeekendSurchargeGbp?: number;
      nightWeekendSurchargeLabel?: string;
      nightWeekendSurchargeExplanation?: string;
      airportFixedCostsGbp?: number;
      outboundOneWayBeforeAccessGbp?: number;
      returnOneWayBeforeAccessGbp?: number;
      /** Fixed costs inside each journey's fare above (tolls, parking), never discounted. For the two journey amounts of a return (#1390). */
      outboundFixedGbp?: number;
      returnFixedGbp?: number;
      /** Opaque Worker receipt. Present only while profitability protection is active. */
      quoteReceipt?: string;
      preserveBfsMinimumPence?: boolean;
      distanceKm?: number;
      durationMinutes?: number;
      smartAvailability?: CustomerSmartAvailabilityQuoteSignal;
      minimumBookingNoticeHours?: number;
      ownerAvailability?: PublicOwnerAvailability;
      depositCash?: PublicDepositCashOffer;
      /** Empty Run: this fare already includes the discount. */
      emptyRunSavingGbp?: number;
      emptyRunNormalAmountGbp?: number;
      /** Empty Run: a cheaper pickup time (estimate; re-quote at that time). */
      emptyRunOffer?: EmptyRunTimeOfferPublic;
      /** Festive meter comparison for the quote screen (#1405). Present only while the owner's switch is on. */
      fareComparison?: WebsiteFareComparison;
      /** The optional 10% saved-quote offer (#1407). Present only while the owner's switch is on. */
      savedQuoteOffer?: WebsiteQuoteOffer;
      /** Owner-only itemised fare breakdown (present only for owner-key requests). */
      ownerFareBreakdown?: OwnerFareBreakdown;
    }
  | {
      ok: false;
      reason?: string;
      message: string;
      error?: string;
      /** Measured route (km), sent with a personal-quote answer so the distance rule can apply. */
      distanceKm?: number;
      /** "business_class_distance" when Business Class is request-only because of the journey distance. */
      requestReason?: string;
    };

export type EmptyRunTimeOfferPublic = {
  tripDate: string;
  tripTime: string;
  direction: "earlier" | "later";
  estimatedAmountGbp: number;
  estimatedSavingGbp: number;
};

function parseEmptyRunOffer(value: unknown): EmptyRunTimeOfferPublic | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const tripDate = String(v.tripDate ?? "");
  const tripTime = String(v.tripTime ?? "");
  const amount = Number(v.estimatedAmountGbp);
  const saving = Number(v.estimatedSavingGbp);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate) || !/^\d{2}:\d{2}$/.test(tripTime)) return undefined;
  if (!Number.isFinite(amount) || !Number.isFinite(saving) || saving <= 0) return undefined;
  return {
    tripDate,
    tripTime,
    direction: v.direction === "later" ? "later" : "earlier",
    estimatedAmountGbp: amount,
    estimatedSavingGbp: saving,
  };
}

export type QuickQuoteCreateResult = {
  ok: true;
  quote: QuickQuotePublicSummary & {
    calculatedAmount?: number;
    calculatedAmountLabel?: string;
    discountType?: QuickQuoteDiscountType;
    discountValue?: number;
    discountAmount?: number;
  };
  bookingUrl: string;
  whatsappReply: string;
};

export type QuickQuoteDiscountPayload = {
  discountType?: QuickQuoteDiscountType;
  discountValue?: number;
  expressDropOffSelected?: boolean;
  /** website-pricing-engine (default) | owner-manual */
  priceSource?: QuickQuotePriceSource;
  /** Transfer fare before discount when priceSource is owner-manual. */
  manualTransferFare?: number;
  /** Link validity — omit entirely for legacy 24h Worker default. */
  validityMode?: QuickQuoteValidityMode;
  /** Required when validityMode is custom (1–365). */
  validityDays?: number;
};

export type QuickQuoteRoutePayload = {
  pickupLat?: number;
  pickupLng?: number;
  dropoffLat?: number;
  dropoffLng?: number;
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
  /** Browser-resolved driving metrics (same path as public TripMap / Personal Quotes). */
  routeMetrics?: TripRouteMetrics | null;
};

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object") return {};
  return payload as Record<string, unknown>;
}

async function calculateServerQuoteOnce(
  journey: QuickQuoteJourney &
    QuickQuoteRoutePayload & {
      vehicleChoice?: QuickQuoteVehicleChoice;
      includeFareComparison?: boolean;
      includeSavedQuoteOffer?: boolean;
    },
  ownerKey?: string,
  signal?: AbortSignal,
): Promise<QuickQuoteCalculateResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...customerSmartAvailabilityPreviewHeaders(),
  };
  if (ownerKey?.trim()) {
    headers["X-Owner-Key"] = ownerKey.trim();
  }
  const response = await fetch(
    withCustomerSmartAvailabilityPreviewUrl(`${WORKER_BASE}/quote/calculate`),
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...journey,
        quoteProtocol: "optional-terminal-access-v4",
        // Owner-only itemised breakdown; the Worker ignores it without a valid owner key.
        ...(ownerKey?.trim() ? { includeOwnerFareBreakdown: true } : {}),
        // Only the public quote card asks for the festive comparison (#1405).
        ...(!ownerKey?.trim() && journey.includeFareComparison === true ? { includeFareComparison: true } : {}),
        // And for the optional 10% offer (#1407).
        ...(!ownerKey?.trim() && journey.includeSavedQuoteOffer === true ? { includeSavedQuoteOffer: true } : {}),
      }),
      cache: "no-store",
      signal,
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    const failedDistanceKm = Number(payload.distanceKm);
    return {
      ok: false,
      reason: String(payload.reason ?? (response.status >= 500 ? "server_unavailable" : "")),
      message: String(payload.message || payload.error || "Could not calculate fare"),
      error: String(payload.error ?? ""),
      ...(Number.isFinite(failedDistanceKm) && failedDistanceKm > 0 ? { distanceKm: failedDistanceKm } : {}),
      ...(typeof payload.requestReason === "string" ? { requestReason: payload.requestReason } : {}),
    };
  }
  if (payload.ok !== true) {
    return {
      ok: false,
      message: String(payload.message || "Could not calculate fare"),
    };
  }
  const smartRaw =
    payload.smartAvailability && typeof payload.smartAvailability === "object"
      ? (payload.smartAvailability as Record<string, unknown>)
      : null;
  const smartAvailability = smartRaw
    ? {
        enforced: smartRaw.enforced === true,
        available: smartRaw.available !== false,
        blocked: smartRaw.blocked === true,
        customerMessage:
          typeof smartRaw.customerMessage === "string" ? smartRaw.customerMessage : null,
        alternativeTimes: parsePublicCustomerAlternativeTimes(smartRaw.alternativeTimes),
      }
    : undefined;

  const fareComparison = parseWebsiteFareComparison(payload.fareComparison);
  const savedQuoteOffer = parseWebsiteQuoteOffer(payload.savedQuoteOffer);
  return {
    ok: true,
    ...(fareComparison ? { fareComparison } : {}),
    ...(savedQuoteOffer ? { savedQuoteOffer } : {}),
    amount: Number(payload.amount),
    preserveBfsMinimumPence: payload.preserveBfsMinimumPence === true,
    amountLabel: String(payload.amountLabel ?? ""),
    vehicleType: String(payload.vehicleType ?? ""),
    vehicleChoice:
      payload.vehicleChoice === "Minibus" ||
      payload.vehicleChoice === "Estate" ||
      payload.vehicleChoice === "Saloon"
        ? payload.vehicleChoice
        : undefined,
    nightWeekendSurchargeLabel: typeof payload.nightWeekendSurchargeLabel === "string" ? payload.nightWeekendSurchargeLabel : undefined,
    nightWeekendSurchargeExplanation: typeof payload.nightWeekendSurchargeExplanation === "string" ? payload.nightWeekendSurchargeExplanation : undefined,
    premiumApplied: payload.premiumApplied === true,
    returnJourney: payload.returnJourney === true,
    ...(typeof payload.journeyFareGbp === "number"
      ? { journeyFareGbp: Number(payload.journeyFareGbp) }
      : {}),
    ...(typeof payload.dublinTollsGbp === "number"
      ? { dublinTollsGbp: Number(payload.dublinTollsGbp) }
      : {}),
    ...(typeof payload.nightWeekendSurchargeGbp === "number"
      ? { nightWeekendSurchargeGbp: Number(payload.nightWeekendSurchargeGbp) }
      : {}),
    ...(typeof payload.airportFixedCostsGbp === "number"
      ? { airportFixedCostsGbp: Number(payload.airportFixedCostsGbp) }
      : {}),
    ...(typeof payload.emptyRunSavingGbp === "number" && payload.emptyRunSavingGbp > 0
      ? {
          emptyRunSavingGbp: Number(payload.emptyRunSavingGbp),
          emptyRunNormalAmountGbp: Number(payload.emptyRunNormalAmountGbp),
        }
      : {}),
    ...(parseEmptyRunOffer(payload.emptyRunOffer)
      ? { emptyRunOffer: parseEmptyRunOffer(payload.emptyRunOffer) }
      : {}),
    ...(payload.ownerFareBreakdown &&
    typeof payload.ownerFareBreakdown === "object" &&
    (payload.ownerFareBreakdown as { ownerOnly?: unknown }).ownerOnly === true
      ? { ownerFareBreakdown: payload.ownerFareBreakdown as OwnerFareBreakdown }
      : {}),
    ...(typeof payload.outboundOneWayBeforeAccessGbp === "number"
      ? { outboundOneWayBeforeAccessGbp: Number(payload.outboundOneWayBeforeAccessGbp) }
      : {}),
    ...(typeof payload.returnOneWayBeforeAccessGbp === "number"
      ? { returnOneWayBeforeAccessGbp: Number(payload.returnOneWayBeforeAccessGbp) }
      : {}),
    ...(typeof payload.outboundFixedGbp === "number" && Number.isFinite(payload.outboundFixedGbp) && payload.outboundFixedGbp >= 0
      ? { outboundFixedGbp: Number(payload.outboundFixedGbp) }
      : {}),
    ...(typeof payload.returnFixedGbp === "number" && Number.isFinite(payload.returnFixedGbp) && payload.returnFixedGbp >= 0
      ? { returnFixedGbp: Number(payload.returnFixedGbp) }
      : {}),
    ...(typeof payload.quoteReceipt === "string" &&
    payload.quoteReceipt.startsWith("v4-optional-terminal-access.") &&
    payload.quoteReceipt.length < 4000
      ? { quoteReceipt: payload.quoteReceipt }
      : {}),
    ...(payload.diagnostics &&
    typeof payload.diagnostics === "object" &&
    Number.isFinite(Number((payload.diagnostics as { distanceKm?: unknown }).distanceKm))
      ? {
          distanceKm: Number((payload.diagnostics as { distanceKm: number }).distanceKm),
          durationMinutes: Number(
            (payload.diagnostics as { routeDurationMinutes?: number }).routeDurationMinutes,
          ),
        }
      : {}),
    ...(smartAvailability ? { smartAvailability } : {}),
    ...(typeof payload.minimumBookingNoticeHours === "number"
      ? { minimumBookingNoticeHours: Number(payload.minimumBookingNoticeHours) }
      : {}),
    ownerAvailability: parsePublicOwnerAvailability(payload.ownerAvailability),
    ...(payload.depositCash && typeof payload.depositCash === "object"
      ? {
          depositCash: {
            enabled: (payload.depositCash as { enabled?: unknown }).enabled === true,
            eligible: (payload.depositCash as { eligible?: unknown }).eligible === true,
            percent: Number((payload.depositCash as { percent?: unknown }).percent),
            minimumGbp: Number((payload.depositCash as { minimumGbp?: unknown }).minimumGbp),
            totalFare: Number((payload.depositCash as { totalFare?: unknown }).totalFare),
            depositGbp: Number((payload.depositCash as { depositGbp?: unknown }).depositGbp),
            cashDueGbp: Number((payload.depositCash as { cashDueGbp?: unknown }).cashDueGbp),
          },
        }
      : {}),
  };
}

export async function createOwnerQuickQuote(
  ownerKey: string,
  journey: QuickQuoteJourney &
    QuickQuoteDiscountPayload &
    QuickQuoteRoutePayload & {
      vehicleChoice?: QuickQuoteVehicleChoice;
    },
): Promise<QuickQuoteCreateResult> {
  const response = await fetch(`${WORKER_BASE}/owner/quick-quotes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify(journey),
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not create booking link"));
  }
  if (!payload.quote || typeof payload.quote !== "object") {
    throw new Error("Could not create booking link");
  }
  return {
    ok: true,
    quote: payload.quote as QuickQuoteCreateResult["quote"],
    bookingUrl: String(payload.bookingUrl ?? ""),
    whatsappReply: String(payload.whatsappReply ?? ""),
  };
}

/** A 10% offer that has ended (#1407), with the same journey at its full price while that still stands. */
export class QuoteOfferEndedError extends Error {
  constructor(message: string, readonly fullPrice: { url: string; amountLabel: string } | null) {
    super(message);
    this.name = "QuoteOfferEndedError";
  }
}

export async function fetchQuickQuoteById(id: string): Promise<QuickQuotePublicSummary> {
  const response = await fetch(
    `${WORKER_BASE}/quick-quotes/by-id?id=${encodeURIComponent(id.trim())}`,
    { headers: { Accept: "application/json" }, cache: "no-store" },
  );
  const payload = await parseJson(response);
  if (payload.offerEnded === true) {
    const full = (payload.fullPrice ?? null) as { url?: unknown; amountLabel?: unknown } | null;
    throw new QuoteOfferEndedError(
      String(payload.error || "This offer has ended."),
      typeof full?.url === "string" && typeof full.amountLabel === "string" ? { url: full.url, amountLabel: full.amountLabel } : null,
    );
  }
  if (!response.ok) {
    throw new Error(
      String(
        payload.error ||
          "This quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
      ),
    );
  }
  const quote = payload.quote;
  if (!quote || typeof quote !== "object") {
    throw new Error(
      "This quote link is invalid or no longer available. Please contact My Airport Taxi NI.",
    );
  }
  return quote as QuickQuotePublicSummary;
}

/** Customer changed the pickup date/time on a quote link: the Worker re-prices it (surcharges). */
export async function rescheduleQuickQuote(
  id: string,
  schedule: { outboundDate: string; outboundTime: string; returnDate?: string; returnTime?: string },
): Promise<QuickQuotePublicSummary> {
  const response = await fetch(`${WORKER_BASE}/quick-quotes/reschedule`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ id: id.trim(), ...schedule }),
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.quote || typeof payload.quote !== "object") {
    throw new Error(String(payload.error || "We couldn't update the price for that time. Please try again."));
  }
  return payload.quote as QuickQuotePublicSummary;
}

/** A transient route/provider error retries once without changing fare or journey inputs. */
export async function calculateServerQuote(
  journey: QuickQuoteJourney & QuickQuoteRoutePayload & { vehicleChoice?: QuickQuoteVehicleChoice; includeFareComparison?: boolean; includeSavedQuoteOffer?: boolean },
  ownerKey?: string,
  signal?: AbortSignal,
): Promise<QuickQuoteCalculateResult> {
  try {
    return await withRequestDeadline(async (requestSignal) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (requestSignal.aborted) throw new DOMException("Quote request cancelled", "AbortError");
        try {
          const result = await calculateServerQuoteOnce(journey, ownerKey, requestSignal);
          if (attempt === 1 || result.ok || !["routing_unavailable", "server_unavailable"].includes(result.reason ?? "")) return result;
        } catch (error) {
          if (attempt === 1 || requestSignal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        }
      }
      throw new Error("Could not calculate fare");
    }, 20_000, signal);
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return { ok: false, reason: "timeout", message: "We couldn’t load your price. Please try again." };
    }
    throw error;
  }
}
