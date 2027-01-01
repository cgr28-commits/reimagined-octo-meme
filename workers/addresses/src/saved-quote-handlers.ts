import { eventFareShareLabel } from "../shared/event-fare-share";
import { isAnyCityCentreFareOn } from "../shared/city-centre-fare";
import { normalizeDerryCorridor } from "../shared/corridor-fares";
import { getBookingSettings } from "./booking-settings-store";
import { sendQuoteOfferWhatsApp, sendWebQuoteLinkWhatsApp, tripWhen, whatsAppRecipient, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { VEHICLE_TYPES, type VehicleType } from "../../../src/lib/data";
import { getReturnJourneySavingGbp } from "../shared/website-fare-breakdown";
/**
 * Saved Quote HTTP handlers + hourly reminder processor.
 * Persistence: Cloudflare KV (TRACKING_STORE). Emails: existing worker-email stack.
 * With a pickup date/time, a fixed-price Quick Quote is created alongside the saved
 * quote and held (up to the saved quote's validity, 2 hours under 24h notice, never
 * past pickup) so the customer can book at exactly the price shown. Without one the
 * saved fare is an audit snapshot and the normal booking flow recalculates it.
 */

import {
  buildSavedQuoteCustomerUrl,
  computeSavedQuoteHoldSeconds,
  evaluateSavedQuoteAccess,
  formatSavedQuoteAmount,
  lockSavedQuotePricingFromServer,
  normalizeSavedQuoteToken,
  shouldSendFinalReminder,
  shouldSendFirstReminder,
  toSavedQuotePublicSummary,
  type SavedQuoteHeldPrice,
  type SavedQuoteJourneySnapshot,
  type SavedQuotePricingSnapshot,
  type SavedQuoteRecord,
  savedQuotePickupPassed,
} from "../shared/saved-quote";
import {
  attributionForSavedQuoteStorage,
  parseMeasurementConsent,
} from "../shared/saved-quote-ads-attribution";
import {
  formatQuickQuoteAmount,
  isApprovedQuickQuoteStoredFare,
  parseQuickQuoteVehicleChoice,
  roundQuickQuoteGbp,
  type QuickQuoteRecord,
} from "../shared/quick-quote";
import { createPricedQuickQuote } from "./quick-quote-handlers";
import { buildFareExplanationEmailBox, explainQuickQuote, isFestiveQuotation } from "../shared/fare-explanation";
import type { FareComparisonEmailBox } from "../shared/fare-comparison-card";
import { fareExplanationFigures } from "../shared/fare-explanation-settings";
import { readFareExplanationSettings } from "./fare-explanation";
import { fareExplanationEligibility } from "./fare-explanation-eligibility";
import { getQuickQuote, saveQuickQuote } from "./quick-quote-store";
import { withQuoteInternals } from "./quote-handlers";
import { resolvePaymentAirportContextFromAddresses } from "../shared/open-website-payment-fares";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import {
  buildSavedQuoteFinalReminderEmail,
  buildSavedQuoteFirstReminderEmail,
  buildSavedQuoteInitialEmail,
} from "../shared/saved-quote-emails";
import { corsHeaders } from "../shared/google-places";
import {
  calculateAuthoritativeWebsiteQuote,
  type QuoteServiceAirportCode,
  type QuoteServiceResult,
} from "../../../src/lib/quote-service";
import {
  resolveWorkerTripRouteMetrics,
  resolveWorkerTripRouteMetricsForPayment,
} from "./resolve-route-metrics";
import { isPositioningChargeActive, resolvePositioningChargeGbp } from "./positioning-charge";
import { resolveDublinTollAllowance } from "../shared/dublin-tolls";
import type { ProfitabilitySettings } from "../../../src/lib/owner-profitability-settings";
import {
  clearSavedQuoteReminderClaim,
  createSavedQuote,
  getSavedQuoteByToken,
  listOpenSavedQuoteTokens,
  markSavedQuoteBooked,
  markSavedQuoteExpiredIfNeeded,
  saveSavedQuoteRecord,
  patchSavedQuoteEmailTimestamps,
  tryClaimSavedQuoteReminder,
} from "./saved-quote-store";
import { trySendBrandedCustomerEmail, trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { buildQuoteInterestPushNotice, notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import { ownerPricingEngineOptions, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { resolveExpressDropOff } from "../shared/express-drop-off";
import { parseTerminalAccessChoices, quoteAirportAccessCharges, quoteOptionalMeetGreet, defaultMeetGreetFees } from "../shared/meet-greet";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { suppressSavedQuoteReminderForBookedJourney } from "./saved-quote-booking-match";

import { activeSavedQuoteHeldPrice } from "../shared/saved-quote";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import {
  buildSavedQuoteFinalReminderBrandedEmail,
  buildSavedQuoteFirstReminderBrandedEmail,
  QUOTE_REMINDER_FINAL_EMAIL_TYPE,
  QUOTE_REMINDER_FIRST_EMAIL_TYPE,
} from "../shared/quote-reminders-branded";
import { buildSavedQuoteInitialBrandedEmail, buildSavedQuoteOfferBrandedEmail, SAVED_QUOTE_EMAIL_TYPE } from "../shared/saved-quote-branded";
import { formatOfferPence, OFFER_NOT_SENT_MESSAGE, promotionalOfferUntilLabel } from "../shared/promotional-offer";
import { issueWebsiteOffer, settleWebsiteOffer, websiteOfferOpen, type IssuedWebsiteOffer, offerVehicleFareGbp } from "./promotional-offer";

export type SavedQuoteEnv = WorkerEmailEnv & NonNullable<MainQuoteEnv> & {
  TRACKING_STORE: KVNamespace;
  SITE_ORIGIN?: string;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
};

const DEFAULT_SITE_ORIGIN = "https://www.myairporttaxini.co.uk";

function siteOrigin(env: SavedQuoteEnv): string {
  return (env.SITE_ORIGIN || DEFAULT_SITE_ORIGIN).replace(/\/$/, "");
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      ...corsHeaders(origin),
    },
  });
}

export function isSavedQuotesCreatePath(pathname: string): boolean {
  return pathname === "/saved-quotes" || pathname === "/api/saved-quotes";
}

export function isSavedQuotesLookupPath(pathname: string): boolean {
  return (
    pathname === "/saved-quotes/by-token" || pathname === "/api/saved-quotes/by-token"
  );
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function asOptionalNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  const s = String(value ?? "").trim();
  return s || undefined;
}

function parseJourney(raw: unknown): SavedQuoteJourneySnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const j = raw as Record<string, unknown>;
  const pickupLabel = String(j.pickupLabel ?? j.pickupAddress ?? "").trim();
  const dropoffLabel = String(j.dropoffLabel ?? j.destinationAddress ?? "").trim();
  const tripDate = String(j.tripDate ?? j.pickupDate ?? "").trim();
  const tripTime = String(j.tripTime ?? j.pickupTime ?? "").trim();
  // Date/time are optional at save — booking/payment still require them.
  if (!pickupLabel || !dropoffLabel || pickupLabel.length > 500 || dropoffLabel.length > 500) return null;

  // Require explicit party selections — never invent 1 passenger / 0 bags.
  if (j.passengers == null || (j.suitcases == null && j.luggage == null)) {
    return null;
  }
  const passengersRaw = Math.floor(Number(j.passengers));
  const suitcasesRaw = Math.floor(Number(j.suitcases ?? j.luggage));
  if (!Number.isFinite(passengersRaw) || passengersRaw < 1) return null;
  if (!Number.isFinite(suitcasesRaw) || suitcasesRaw < 0) return null;
  const passengers = Math.min(16, passengersRaw);
  const suitcases = Math.min(20, suitcasesRaw);
  const childSeatsRaw = Number(j.childSeats);
  const childSeats =
    Number.isFinite(childSeatsRaw) && childSeatsRaw > 0
      ? Math.min(4, Math.floor(childSeatsRaw))
      : undefined;

  return {
    pickupLabel,
    dropoffLabel,
    pickupPlaceId: asOptionalString(j.pickupPlaceId),
    pickupPlaceName: asOptionalString(j.pickupPlaceName),
    pickupCountryCode: asOptionalString(j.pickupCountryCode),
    pickupPostalCode: asOptionalString(j.pickupPostalCode),
    pickupStreetNumber: asOptionalString(j.pickupStreetNumber),
    dropoffPlaceName: asOptionalString(j.dropoffPlaceName),
    dropoffCountryCode: asOptionalString(j.dropoffCountryCode),
    dropoffPostalCode: asOptionalString(j.dropoffPostalCode),
    dropoffStreetNumber: asOptionalString(j.dropoffStreetNumber),
    dropoffPlaceId: asOptionalString(j.dropoffPlaceId ?? j.destinationPlaceId),
    pickupLat: asOptionalNumber(j.pickupLat),
    pickupLng: asOptionalNumber(j.pickupLng),
    dropoffLat: asOptionalNumber(j.dropoffLat ?? j.destinationLat),
    dropoffLng: asOptionalNumber(j.dropoffLng ?? j.destinationLng),
    airportCode: asOptionalString(j.airportCode ?? j.selectedAirport),
    tripMode: asOptionalString(j.tripMode),
    tripDirection: asOptionalString(j.tripDirection ?? j.journeyDirection),
    isAirportTrip: Boolean(j.isAirportTrip ?? j.airportCode ?? j.selectedAirport),
    isFromAirport:
      typeof j.isFromAirport === "boolean"
        ? j.isFromAirport
        : String(j.tripDirection ?? j.journeyDirection ?? "").includes("from"),
    journeyType: asOptionalString(j.journeyType),
    ...(j.eventTransfer === true ? { eventTransfer: true } : {}),
    optionalMeetGreetSelected: j.optionalMeetGreetSelected === true,
    terminalAccessChoices: parseTerminalAccessChoices(j.terminalAccessChoices),
    outboundAirportAccessChoice: j.outboundAirportAccessChoice === "express" ? "express" : j.outboundAirportAccessChoice === "meet-greet" ? "meet-greet" : "free",
    returnAirportAccessChoice: j.returnAirportAccessChoice === "express" ? "express" : j.returnAirportAccessChoice === "meet-greet" ? "meet-greet" : "free",
    tripDate,
    tripTime,
    returnJourney: Boolean(j.returnJourney),
    returnDate: asOptionalString(j.returnDate),
    returnTime: asOptionalString(j.returnTime),
    passengers,
    suitcases,
    childSeats,
    childSeatNotes: childSeats ? asOptionalString(j.childSeatNotes) : undefined,
    vehicle: String(j.vehicle ?? j.vehicleType ?? "Standard Saloon (1–4 passengers)").trim(),
    flightNumber: asOptionalString(j.flightNumber)?.toUpperCase(),
    returnFlightNumber: asOptionalString(j.returnFlightNumber)?.toUpperCase(),
    tripLabel: String(j.tripLabel ?? "Airport transfer").trim() || "Airport transfer",
    journeyDistance: asOptionalString(j.journeyDistance),
    journeyDuration: asOptionalString(j.journeyDuration),
  };
}

function parseAirportCode(value: unknown): QuoteServiceAirportCode | null {
  const code = String(value ?? "").trim().toUpperCase();
  if (code === "BFS" || code === "BHD" || code === "DUB" || code === "LDY") return code;
  return null;
}

/**
 * Build the original snapshot using the unchanged authoritative pricing engine.
 * Client-submitted amounts are audit-only and never become totalAmount.
 */
export async function buildAuthoritativeSavedQuotePricing(input: {
  journey: SavedQuoteJourneySnapshot;
  /** Optional client amount for audit/mismatch logging only. */
  clientSubmittedAmount?: number;
  clientPricingMeta?: Record<string, unknown>;
  googlePlacesApiKey?: string;
  getAddressApiKey?: string;
  pricing?: OwnerPricingSettings | null;
  /**
   * Worker env. When present the transfer fare comes from the public quote tool
   * itself (exactly what the website showed, as Quick Quotes do), so a saved quote can
   * never price differently from the website. Omitted only by offline unit tests.
   */
  env?: MainQuoteEnv;
  /**
   * Price a journey between two served airports with the website's own quote tool alone, and count the access
   * charge at both of them (#1438). The older calculation below only knows one airport and an address: it refuses
   * some of these journeys and leaves out one airport's charge. Saved quotes set this. Booking changes don't, so
   * their rules stay as they were.
   */
  airportToAirport?: boolean;
}): Promise<
  | {
      ok: true;
      pricing: SavedQuotePricingSnapshot;
      quote: Extract<QuoteServiceResult, { ok: true }>;
      /** Where the server itself placed the two ends, for the 10% offer. Never the browser's positions. */
      ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null };
      /** The passenger's journey by road as this server measured it, or null. */
      routeKm: number | null;
      /** Set only between two airports: the Belfast access charges in the price, at both of them. */
      twoAirportAccessGbp?: number;
    }
  | { ok: false; message: string; reason: string }
> {
  // Which airports these are comes from the addresses, as on the quote page, never from the browser's flags.
  const named = input.airportToAirport && input.env ? resolvePaymentAirportContextFromAddresses(input.journey.pickupLabel, input.journey.dropoffLabel) : null;
  const twoAirports = named?.ok && named.context.isAirportToAirport ? named.context : null;
  const journey = twoAirports ? { ...input.journey, airportCode: twoAirports.pickupAirportCode ?? undefined, isAirportTrip: true, isFromAirport: true } : input.journey;
  const airportCode = parseAirportCode(journey.airportCode);
  const isAirportTrip = Boolean(airportCode || journey.isAirportTrip);

  const ownerProfitability =
    input.pricing && "profitability" in input.pricing
      ? (input.pricing as { profitability?: ProfitabilitySettings | null }).profitability
      : null;
  // The drive-to-pickup charge needs server-resolved coordinates, so use the
  // payment resolver (the same one checkout re-quotes with) while it is ON.
  // The Derry corridor fare is matched on the same server-resolved coordinates.
  const paymentRoute = isPositioningChargeActive(ownerProfitability) ||
    normalizeDerryCorridor(input.pricing?.derryCorridor).enabled ||
    isAnyCityCentreFareOn(input.pricing)
    ? await resolveWorkerTripRouteMetricsForPayment({
        pickupAddress: journey.pickupLabel,
        dropoffAddress: journey.dropoffLabel,
        pickupPlaceId: journey.pickupPlaceId,
        dropoffPlaceId: journey.dropoffPlaceId,
        googlePlacesApiKey: input.googlePlacesApiKey,
        getAddressApiKey: input.getAddressApiKey,
      })
    : null;
  const routeMetrics = paymentRoute
    ? paymentRoute.ok
      ? paymentRoute.metrics
      : null
    : await resolveWorkerTripRouteMetrics({
        pickupAddress: journey.pickupLabel,
        dropoffAddress: journey.dropoffLabel,
        pickupPlaceId: journey.pickupPlaceId,
        dropoffPlaceId: journey.dropoffPlaceId,
        trustClientCoordinates: false,
        getAddressApiKey: input.getAddressApiKey,
        pickupLat: journey.pickupLat,
        pickupLng: journey.pickupLng,
        dropoffLat: journey.dropoffLat,
        dropoffLng: journey.dropoffLng,
        googlePlacesApiKey: input.googlePlacesApiKey,
      });
  const positioning = await resolvePositioningChargeGbp({
    settings: ownerProfitability,
    airportTransfer: isAirportTrip && Boolean(airportCode),
    addressToAddress: !isAirportTrip,
    fromAirport: Boolean(journey.isFromAirport),
    pickup: paymentRoute?.ok ? paymentRoute.pickup : null,
    dropoff: paymentRoute?.ok ? paymentRoute.dropoff : null,
  });

  const dublinTolls = isAirportTrip
    ? undefined
    : resolveDublinTollAllowance({
        pickup: paymentRoute?.ok ? paymentRoute.pickup : null,
        dropoff: paymentRoute?.ok ? paymentRoute.dropoff : null,
        pickupLabel: journey.pickupLabel,
        dropoffLabel: journey.dropoffLabel,
        durationMinutes: routeMetrics?.durationMinutes ?? null,
        outboundDate: journey.tripDate,
        outboundTime: journey.tripTime,
        returnJourney: Boolean(journey.returnJourney),
        returnDate: journey.returnDate,
        returnTime: journey.returnTime,
      });

  const olderQuote = twoAirports ? null : calculateAuthoritativeWebsiteQuote({
    positioningChargeGbp: positioning.chargeGbp,
    corridorEndpoints: {
      pickup: paymentRoute?.ok ? paymentRoute.pickup ?? null : null,
      dropoff: paymentRoute?.ok ? paymentRoute.dropoff ?? null : null,
    },
    tollAllowance: dublinTolls,
    airportCode: isAirportTrip ? airportCode : null,
    fromAirport: Boolean(journey.isFromAirport),
    pickupAddress: journey.pickupLabel,
    dropoffAddress: journey.dropoffLabel,
    returnJourney: Boolean(journey.returnJourney),
    outboundDate: journey.tripDate,
    outboundTime: journey.tripTime,
    returnDate: journey.returnDate,
    returnTime: journey.returnTime,
    passengers: journey.passengers,
    suitcases: journey.suitcases,
    routeMetrics,
    vehicleType: (VEHICLE_TYPES as readonly string[]).includes(journey.vehicle) ? journey.vehicle as VehicleType : undefined,
    pricing: input.pricing,
  });

  if (olderQuote && !olderQuote.ok) {
    return { ok: false, message: olderQuote.message, reason: olderQuote.reason };
  }
  const localQuote = olderQuote?.ok ? olderQuote : null;

  // Single source of truth: the website's own quote tool prices the journey.
  let quote: Extract<QuoteServiceResult, { ok: true }> | null = localQuote;
  let ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null } = { pickup: null, dropoff: null };
  /** Only a distance this server measured itself. */
  let routeKm: number | null = null;
  if (input.env) {
    const main = await priceWithMainQuoteTool(
      mainQuoteRequestBody({
        pickupAddress: journey.pickupLabel,
        dropoffAddress: journey.dropoffLabel,
        pickupPlaceId: journey.pickupPlaceId,
        dropoffPlaceId: journey.dropoffPlaceId,
        airportCode: journey.airportCode ?? null,
        fromAirport: typeof journey.isFromAirport === "boolean" ? journey.isFromAirport : undefined,
        returnJourney: Boolean(journey.returnJourney),
        outboundDate: journey.tripDate,
        outboundTime: journey.tripTime,
        returnDate: journey.returnDate,
        returnTime: journey.returnTime,
        passengers: journey.passengers,
        suitcases: journey.suitcases,
        vehicleType: journey.vehicle,
      }),
      withQuoteInternals(input.env, { onOfferFacts: (facts) => { ends = facts.ends; } }),
    );
    if (!main.ok) return { ok: false, message: main.message, reason: main.reason ?? "quote_unavailable" };
    const mainDiagnostics = (main.payload.diagnostics ?? {}) as { distanceKm?: number; routeMetricsSource?: string };
    console.log(
      JSON.stringify({
        event: "saved_quote_pricing_compare",
        websiteToolAmount: main.amount,
        savedQuoteEngineAmount: localQuote?.amount ?? null,
        differs: localQuote ? Math.abs(main.amount - localQuote.amount) >= 0.005 : false,
        websiteToolKm: mainDiagnostics.distanceKm ?? null,
        websiteToolRouteSource: mainDiagnostics.routeMetricsSource ?? null,
        savedQuoteEngineKm: routeMetrics ? Math.round(routeMetrics.distanceKm * 100) / 100 : null,
        airportCode: airportCode ?? null,
      }),
    );
    routeKm = mainDiagnostics.routeMetricsSource === "worker" && Number(mainDiagnostics.distanceKm) > 0 ? Number(mainDiagnostics.distanceKm) : null;
    quote = {
      ...(localQuote ?? {
        ok: true,
        amountLabel: String(main.payload.amountLabel ?? ""),
        currency: "GBP",
        premiumApplied: main.payload.premiumApplied === true,
        source: "website-pricing-engine",
        needsLuggageCapacityConfirmation: main.payload.needsLuggageCapacityConfirmation === true,
      }),
      amount: main.amount,
      vehicleType: (main.vehicleType || localQuote?.vehicleType || journey.vehicle) as VehicleType,
      returnJourney: main.returnJourney,
      journeyFareGbp: main.journeyFareGbp ?? main.amount,
      nightWeekendSurchargeGbp: main.nightWeekendSurchargeGbp,
      airportFixedCostsGbp: main.airportFixedCostsGbp,
      outboundOneWayBeforeAccessGbp: main.outboundOneWayBeforeAccessGbp,
      returnOneWayBeforeAccessGbp: main.returnOneWayBeforeAccessGbp,
      preserveBfsMinimumPence: main.preserveBfsMinimumPence === true,
    };
  }

  if (!quote) return { ok: false, message: "We could not calculate a price for that journey.", reason: "quote_unavailable" };

  let serverAmount = quote.amount;
  let airportAccessChargeGbp = 0;
  {
    const options = ownerPricingEngineOptions(input.pricing);
    const express = resolveExpressDropOff({
      airportCode: airportCode ?? null,
      fromAirport: Boolean(journey.isFromAirport),
      returnJourney: Boolean(journey.returnJourney),
      selected: true,
      outboundSelected: true,
      returnSelected: true,
    });
    const access = quoteAirportAccessCharges({
      expressLegs: express.legs,
      airportCode: airportCode ?? null,
      fromAirport: Boolean(journey.isFromAirport),
      ...(twoAirports ? { isAirportToAirport: true, pickupAirportCode: twoAirports.pickupAirportCode, dropoffAirportCode: twoAirports.dropoffAirportCode } : {}),
      returnJourney: Boolean(journey.returnJourney),
      fees: input.pricing?.meetGreet ?? defaultMeetGreetFees(),
      meetGreetIncluded: isExecutiveVehicle(quote.vehicleType),
      terminalAccessFees: input.pricing?.terminalAccess,
      visitChoices: journey.terminalAccessChoices,
      outboundChoice: journey.optionalMeetGreetSelected && airportCode !== "DUB" ? "meet-greet" : journey.outboundAirportAccessChoice,
      returnChoice: journey.returnAirportAccessChoice,
    });
    airportAccessChargeGbp = access.airportAccessChargeGbp;
    serverAmount = composeWebsiteFareBreakdown({
      preserveFixedFarePence: quote.preserveBfsMinimumPence === true,
      journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
      airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
      nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
      airportAccessChargeGbp: access.airportAccessChargeGbp,
      outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: access.returnAirportAccessChargeGbp,
      returnJourney: quote.returnJourney,
      businessClassMinimumFareGbp: isExecutiveVehicle(quote.vehicleType) ? options.executiveMinimumFareGbp : undefined,
      outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
      returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
      returnDiscountRate: options.returnDiscountRate,
    }).finalAmountPayableGbp;
  }

  const optionalMeetGreet = quoteOptionalMeetGreet({
    selected: journey.optionalMeetGreetSelected === true,
    pickupAirportCode: journey.isFromAirport ? airportCode : null,
    fees: input.pricing?.meetGreet ?? defaultMeetGreetFees(),
    included: isExecutiveVehicle(quote.vehicleType),
  });
  if (!optionalMeetGreet.ok) return { ok: false, message: optionalMeetGreet.error, reason: "invalid_meet_greet" };
  serverAmount = Math.round((serverAmount + (airportCode === "DUB" ? optionalMeetGreet.feeGbp : 0)) * 100) / 100;
  const pricing = lockSavedQuotePricingFromServer({
    serverAmount,
    amountLabel: formatSavedQuoteAmount(serverAmount),
    clientSubmittedAmount: input.clientSubmittedAmount,
    pricingMeta: {
      source: quote.source,
      vehicleType: quote.vehicleType,
      premiumApplied: quote.premiumApplied,
      returnJourney: quote.returnJourney,
      ...(input.clientPricingMeta ? { clientPricingMeta: input.clientPricingMeta } : {}),
    },
  });

  // Airport charges = the engine's real fixed costs (e.g. GBP 9 at Dublin) plus any
  // optional access fee. Never derive it by subtracting rounded totals (that gave 8.97).
  pricing.airportChargesGbp =
    Math.round(((quote.airportFixedCostsGbp ?? 0) + airportAccessChargeGbp + (airportCode === "DUB" ? optionalMeetGreet.feeGbp : 0)) * 100) / 100;
  pricing.returnSavingGbp = journey.returnJourney ? getReturnJourneySavingGbp(
    Math.max(0, (quote.journeyFareGbp ?? quote.amount) - (quote.nightWeekendSurchargeGbp ?? 0)),
    ownerPricingEngineOptions(input.pricing).returnDiscountRate,
  ) : 0;
  return { ok: true, pricing, quote, ends, routeKm, ...(twoAirports ? { twoAirportAccessGbp: airportAccessChargeGbp } : {}) };
}

/**
 * Whether a saved quote can get a held fixed-price link. Business Class / executive,
 * minibus and Meet & Greet journeys are not offered by Quick Quotes, so they keep
 * the recalculated saved-quote flow.
 */
export function savedQuoteHoldEligible(journey: SavedQuoteJourneySnapshot): boolean {
  const vehicle = String(journey.vehicle ?? "");
  if (isExecutiveVehicle(vehicle) || /business|executive|minibus/i.test(vehicle)) return false;
  if (journey.optionalMeetGreetSelected) return false;
  if (journey.outboundAirportAccessChoice === "meet-greet") return false;
  if (journey.returnJourney && journey.returnAirportAccessChoice === "meet-greet") return false;
  return true;
}

/** Quick Quote request body for a saved journey (same shape unfinished-payment uses). */
export function savedQuoteQuickQuoteBody(
  journey: SavedQuoteJourneySnapshot,
  ttlSeconds: number,
): Record<string, unknown> {
  const express =
    journey.outboundAirportAccessChoice === "express" ||
    (journey.returnJourney && journey.returnAirportAccessChoice === "express");
  return {
    pickupAddress: journey.pickupLabel,
    dropoffAddress: journey.dropoffLabel,
    ...(journey.pickupPlaceId ? { pickupPlaceId: journey.pickupPlaceId } : {}),
    ...(journey.dropoffPlaceId ? { dropoffPlaceId: journey.dropoffPlaceId } : {}),
    airportCode: journey.airportCode ?? null,
    fromAirport: typeof journey.isFromAirport === "boolean" ? journey.isFromAirport : null,
    journeyMode: journey.returnJourney ? "return" : "one-way",
    ...(journey.eventTransfer ? { eventTransfer: true } : {}),
    outboundDate: journey.tripDate,
    outboundTime: journey.tripTime,
    returnDate: journey.returnJourney ? journey.returnDate ?? "" : "",
    returnTime: journey.returnJourney ? journey.returnTime ?? "" : "",
    passengers: journey.passengers,
    suitcases: journey.suitcases,
    childSeatRequired: Boolean(journey.childSeats),
    flightNumber: journey.flightNumber ?? "",
    returnFlightNumber: journey.returnFlightNumber ?? "",
    vehicleChoice: parseQuickQuoteVehicleChoice(journey.vehicle),
    expressDropOffSelected: express,
    priceSource: "website-pricing-engine",
    ttlSeconds,
  };
}

/** Largest gap allowed when aligning a Quick Quote to the saved price (pound rounding). */
export const SAVED_QUOTE_HOLD_ALIGN_MAX_GBP = 1;

/**
 * The quote card shows whole-pound customer fares (composeWebsiteFareBreakdown) while
 * Quick Quotes keep pence, so the same journey can be £102.60 vs £103. Align the Quick
 * Quote's stored fare to the price the customer was shown when the gap is only that
 * rounding; any larger gap means the journeys differ, so return null (no hold).
 * Express fee (if any) is kept as the Quick Quote stored it; only the base fare moves.
 */
export function alignQuickQuoteToSavedPrice(
  record: QuickQuoteRecord,
  savedTotalGbp: number,
  /** Between two airports: an access charge in the saved price that a quotation, which has one airport, can't hold as a fee. */
  secondAirportAccessGbp = 0,
): QuickQuoteRecord | null {
  const target = roundQuickQuoteGbp(savedTotalGbp);
  const quoted = roundQuickQuoteGbp(record.quotedAmount);
  const gap = Math.abs(target - quoted - secondAirportAccessGbp);
  if (!Number.isFinite(gap) || gap >= SAVED_QUOTE_HOLD_ALIGN_MAX_GBP) return null;
  if (gap < 0.005 && secondAirportAccessGbp === 0) return record;
  if ((record.discountType ?? "none") !== "none") return null;
  const calculated = typeof record.calculatedAmount === "number" ? record.calculatedAmount : quoted;
  const extras = roundQuickQuoteGbp(quoted - calculated);
  const nextCalculated = roundQuickQuoteGbp(target - extras);
  if (!isApprovedQuickQuoteStoredFare(nextCalculated)) return null;
  return {
    ...record,
    quotedAmount: target,
    quotedAmountLabel: formatQuickQuoteAmount(target),
    calculatedAmount: nextCalculated,
    calculatedAmountLabel: formatQuickQuoteAmount(nextCalculated),
  };
}

/**
 * Create the held fixed-price booking link for a saved quote, or undefined when the
 * journey has no date/time, isn't eligible, or the Quick Quote price would differ
 * from the price the customer was shown (never offer a different held price).
 */
export async function createSavedQuoteHeldPrice(
  env: SavedQuoteEnv,
  journey: SavedQuoteJourneySnapshot,
  pricing: SavedQuotePricingSnapshot,
  validityDays: number,
  now = new Date(),
  twoAirportAccessGbp?: number,
): Promise<SavedQuoteHeldPrice | undefined> {
  const ttlSeconds = computeSavedQuoteHoldSeconds({ ...journey, validityDays, now });
  if (ttlSeconds == null || !savedQuoteHoldEligible(journey)) return undefined;
  try {
    const priced = await createPricedQuickQuote(savedQuoteQuickQuoteBody(journey, ttlSeconds), env, {
      createdByOwner: false,
    });
    if (!priced.ok) {
      console.warn("[saved-quote] held price not created", { status: priced.status, reason: priced.reason ?? null });
      return undefined;
    }
    // Empty Run special price (Phase 0 safety fix): a special price depends on the car still
    // making that journey, so it is never promised as a held price for days. The saved quote
    // keeps the existing "recalculated before booking" wording and flow instead, and the
    // fixed-price link made a moment ago is closed so it can never be used.
    if (priced.record.emptyRun) {
      await saveQuickQuote(env.TRACKING_STORE, { ...priced.record, status: "cancelled" });
      console.log(JSON.stringify({ event: "saved_quote_special_price_not_held", quickQuoteId: priced.record.id }));
      return undefined;
    }
    // The quotation charges access at its own airport only. The other airport's goes into its fare, so the link,
    // the booking page and payment all ask for the price the customer was shown.
    const secondAirportAccess = twoAirportAccessGbp == null ? 0 : roundQuickQuoteGbp(Math.max(0, twoAirportAccessGbp - (priced.record.journey.expressDropOffFee ?? 0)));
    const aligned = alignQuickQuoteToSavedPrice(priced.record, pricing.totalAmount, secondAirportAccess);
    if (!aligned || !aligned.expiresAt) {
      console.warn(
        JSON.stringify({
          event: "saved_quote_held_price_mismatch",
          savedAmount: pricing.totalAmount,
          quickQuoteAmount: priced.record.quotedAmount,
          quickQuoteId: priced.record.id,
        }),
      );
      return undefined;
    }
    if (aligned !== priced.record) await saveQuickQuote(env.TRACKING_STORE, aligned);
    return {
      quickQuoteId: aligned.id,
      bookingUrl: priced.bookingUrl,
      amount: aligned.quotedAmount,
      amountLabel: aligned.quotedAmountLabel,
      heldUntil: aligned.expiresAt,
    };
  } catch (err) {
    console.error("[saved-quote] held price failed", err instanceof Error ? err.message : err);
    return undefined;
  }
}

function readClientSubmittedAmount(body: Record<string, unknown>): {
  amount?: number;
  meta?: Record<string, unknown>;
} {
  const pricingRaw = body.pricing;
  if (pricingRaw && typeof pricingRaw === "object") {
    const p = pricingRaw as Record<string, unknown>;
    const amount = Number(p.totalAmount ?? p.totalPrice ?? p.amount);
    const meta =
      p.pricingMeta && typeof p.pricingMeta === "object"
        ? (p.pricingMeta as Record<string, unknown>)
        : undefined;
    return {
      amount: Number.isFinite(amount) && amount > 0 ? amount : undefined,
      meta,
    };
  }
  const amount = Number(body.totalAmount ?? body.amount);
  return {
    amount: Number.isFinite(amount) && amount > 0 ? amount : undefined,
  };
}

/** "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK" → "Belfast City Hall". */
function shortPlaceLabel(label: string | undefined): string {
  const first = String(label ?? "").split(",")[0]?.trim() ?? "";
  return first || String(label ?? "").trim() || "your pickup";
}

/** POST /saved-quotes — create + send initial email. */
/** A held "Quote saved" email is useful for one hour at most, and never past its held price or expiry. */
export const SAVED_QUOTE_EMAIL_MAX_DELAY_MS = 60 * 60 * 1000;
export function savedQuoteEmailNotAfter(record: SavedQuoteRecord, now: Date): string {
  const limits = [now.getTime() + SAVED_QUOTE_EMAIL_MAX_DELAY_MS];
  for (const iso of [record.heldPrice?.heldUntil, record.promotionalOffer?.expiresAt, record.expiresAt]) {
    const t = Date.parse(iso ?? "");
    if (Number.isFinite(t)) limits.push(t);
  }
  return new Date(Math.min(...limits)).toISOString();
}

/**
 * Email migration Stage 2 group 1: the branded "Quote saved" email via the Email Centre once
 * "quote_saved" is a live type (one per saved quote: the send key). Otherwise the existing
 * sender runs exactly as before.
 */
/**
 * The fare explanation for a "Quote saved" email (#1390): a journey on one of the four festive dates,
 * whose price is held by a Quick Quote the calculator made, while the owner's email switch is on.
 * Null in every other case, and on any error: the email is then exactly the usual one.
 */
export async function savedQuoteFareExplanation(
  env: SavedQuoteEnv,
  record: SavedQuoteRecord,
  now: Date,
): Promise<FareComparisonEmailBox | null> {
  try {
    const held = activeSavedQuoteHeldPrice(record, now);
    if (!held) return null;
    const settings = await readFareExplanationSettings(env.TRACKING_STORE);
    if (settings.email !== "on") return null;
    const quote = await getQuickQuote(env.TRACKING_STORE, held.quickQuoteId);
    // Only for the price this email shows: never a figure for another amount.
    if (!quote || !isFestiveQuotation(quote.journey) || Math.abs(quote.quotedAmount - held.amount) > 0.004) return null;
    // Only for the journey this email shows: a held price moved to another time since is not this one.
    const saved = record.journey;
    const same = (a?: string | null, b?: string | null) => String(a ?? "").trim() === String(b ?? "").trim();
    if (
      !same(quote.journey.outboundDate, saved.tripDate) || !same(quote.journey.outboundTime, saved.tripTime) ||
      Boolean(quote.journey.returnJourney) !== Boolean(saved.returnJourney) ||
      (saved.returnJourney && (!same(quote.journey.returnDate, saved.returnDate) || !same(quote.journey.returnTime, saved.returnTime)))
    ) return null;
    const eligible = await fareExplanationEligibility(env, env.TRACKING_STORE!, quote, now);
    if (!eligible.ok) return null;
    const clarity = explainQuickQuote(quote, "festive_quotation", { basis: eligible.basis, ...fareExplanationFigures(settings), now });
    return clarity ? buildFareExplanationEmailBox(clarity) : null;
  } catch (err) {
    console.warn("[saved-quote] fare explanation left out", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function sendSavedQuoteInitialEmail(
  env: SavedQuoteEnv,
  record: SavedQuoteRecord,
  recipient: { to: string; name: string },
  existingEmail: { subject: string; text: string; html: string },
  deps: EmailCentreDeps = {},
): Promise<{ sent: boolean; error?: string; /** It may still arrive: held, being sent, or no clear answer. */ pending?: boolean }> {
  const centreEnv = env as unknown as EmailCentreEnv;
  const now = deps.now ? deps.now() : new Date();
  // Asked for with the 10% offer (#1407): that email and no other, whichever sender is in use.
  const offerEmail = record.promotionalOffer ? buildSavedQuoteOfferBrandedEmail(record, record.promotionalOffer, { origin: siteOrigin(env), now }) : null;
  if (routeToEmailCentre(centreEnv, SAVED_QUOTE_EMAIL_TYPE, { to: recipient.to, isTest: false })) {
    const r = await sendCentralEmail(centreEnv, deps, {
      sendKey: `quote-saved-${record.reference}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 120),
      type: SAVED_QUOTE_EMAIL_TYPE,
      to: recipient.to,
      toName: recipient.name,
      ref: record.reference,
      email: offerEmail ?? buildSavedQuoteInitialBrandedEmail(record, {
        origin: siteOrigin(env),
        fareExplanation: await savedQuoteFareExplanation(env, record, deps.now ? deps.now() : new Date()),
      }),
      ownerCopy: true,
      // Never a late "Quote saved": a held email is skipped, not sent, after one hour, or once its
      // held price or the quote has expired, so it can never advertise an expired price.
      notAfter: savedQuoteEmailNotAfter(record, deps.now ? deps.now() : new Date()),
      // If held, re-checked before sending: quote still open (not booked / expired), held price still live.
      relevance: { kind: "saved_quote_open", ref: `${record.token}|${offerEmail ? "offer" : activeSavedQuoteHeldPrice(record, deps.now ? deps.now() : new Date()) ? "held" : "open"}` },
    });
    return r.status === "accepted" || r.status === "delivered" || r.status === "delivery_delayed"
      ? { sent: true }
      : {
          sent: false,
          error: `Email Centre: ${r.status}${r.error ? ` (${r.error})` : ""}`,
          ...(["queued", "sending", "uncertain", "needs_review"].includes(r.status) ? { pending: true } : {}),
        };
  }
  return trySendBrandedCustomerEmail(env, {
    to: recipient.to,
    toName: recipient.name,
    subject: offerEmail?.subject ?? existingEmail.subject,
    body: offerEmail?.text ?? existingEmail.text,
    htmlBody: offerEmail?.html ?? existingEmail.html,
  });
}

export async function handleCreateSavedQuote(
  request: Request,
  env: SavedQuoteEnv,
  origin: string | null,
): Promise<Response> {
  if (!env.TRACKING_STORE) {
    return jsonResponse({ error: "Quote store is not configured." }, 503, origin);
  }

  const settings = (await getBookingSettings(env.TRACKING_STORE)).saveQuote;
  if (!settings.enabled) return jsonResponse({ error: "Saving quotes is currently unavailable." }, 403, origin);
  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > 12000) return jsonResponse({ error: "Request too large." }, 413, origin);
    body = JSON.parse(raw) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid body");
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400, origin);
  }

  // "whatsapp_send": we message the saved-quote link to the mobile the customer typed in.
  // "whatsapp": the customer shares the link from their own WhatsApp (no message from us).
  const sendToMobile = body.channel === "whatsapp_send";
  const channel = body.channel === "whatsapp" || sendToMobile ? "whatsapp" : "email";
  if ((channel === "email" && !settings.emailEnabled) || (channel === "whatsapp" && !settings.whatsappEnabled)) {
    return jsonResponse({ error: "This saving option is currently unavailable." }, 403, origin);
  }
  const whatsAppTo = sendToMobile ? whatsAppRecipient(String(body.mobile ?? "").slice(0, 40)) : "";
  if (sendToMobile && !whatsAppTo) {
    return jsonResponse(
      { error: "Please enter a valid mobile number. Add the country code if it is not a UK or Irish mobile." },
      400,
      origin,
    );
  }
  // The 10% offer (#1407) goes to one contact, by a message from us: never by a link the customer shares.
  const claimingOffer = body.claimOffer === true;
  if (claimingOffer && body.channel === "whatsapp") {
    return jsonResponse({ error: "Please choose email or enter your WhatsApp number." }, 400, origin);
  }
  const customerName = String(body.customerName ?? "").trim().slice(0, 100);
  const customerEmail = String(body.customerEmail ?? "").trim().toLowerCase();
  if (channel === "email" && (!isValidEmail(customerEmail) || customerEmail.length > 254)) {
    return jsonResponse({ error: "Please enter a valid email address." }, 400, origin);
  }
  // Per-visitor limit plus at most three sends an hour to any one email address or mobile.
  if (!await allowSavedQuoteRequest(env.TRACKING_STORE, request, channel === "email" ? customerEmail : sendToMobile ? `wa:${whatsAppTo}` : undefined)) {
    return jsonResponse({ error: "Too many requests. Please try again later." }, 429, origin);
  }

  const journeyBase = parseJourney(body.journey);
  if (!journeyBase) {
    return jsonResponse(
      { error: "Pickup and destination are required to save a quote." },
      400,
      origin,
    );
  }

  if (claimingOffer) {
    const open = await websiteOfferOpen(env, sendToMobile ? "whatsapp" : "email");
    if (open !== true) return jsonResponse({ error: open.message, code: open.code }, open.status, origin);
  }

  // Never trust client pricing — recalculate with the same engine as Quick Quote / QuoteCard.
  const clientPrice = readClientSubmittedAmount(body);
  const ownerPricing = await loadOwnerPricingOrDefault(env);
  const priced = await buildAuthoritativeSavedQuotePricing({
    journey: journeyBase,
    clientSubmittedAmount: clientPrice.amount,
    clientPricingMeta: clientPrice.meta,
    googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
    getAddressApiKey: env.GETADDRESS_API_KEY,
    pricing: ownerPricing,
    env,
    airportToAirport: true,
  });
  if (!priced.ok) {
    return jsonResponse(
      {
        error: priced.message,
        reason: priced.reason,
      },
      422,
      origin,
    );
  }

  const pricing = priced.pricing;
  const journey: SavedQuoteJourneySnapshot = {
    ...journeyBase,
    ...(priced.quote.vehicleType ? { vehicle: priced.quote.vehicleType } : {}),
  };

  const heldPrice = await createSavedQuoteHeldPrice(env, journey, pricing, settings.validityDays, undefined, priced.twoAirportAccessGbp);
  let offer: IssuedWebsiteOffer | null = null;
  if (claimingOffer) {
    const issued = await issueWebsiteOffer(env, {
      journey,
      ends: priced.ends,
      routeKm: priced.routeKm,
      totalGbp: pricing.totalAmount,
      vehicleFareGbp: offerVehicleFareGbp(pricing.totalAmount, [pricing.airportChargesGbp, priced.quote.dublinTollsGbp]),
      heldAtMinimum: priced.quote.preserveBfsMinimumPence === true,
      pricing: ownerPricing,
      fullPriceQuoteId: heldPrice?.quickQuoteId,
      channel: sendToMobile ? "whatsapp" : "email",
      contact: sendToMobile ? whatsAppTo : customerEmail,
      shownTotalPence: body.offerTotalPence,
      noticeHours: (await getBookingSettings(env.TRACKING_STORE)).minimumBookingNoticeHours,
      now: new Date(),
    });
    if (!issued.ok) {
      console.log(JSON.stringify({ event: "website_offer_refused", reason: issued.reason }));
      return jsonResponse({ error: issued.message, code: issued.code }, issued.status, origin);
    }
    offer = issued.offer;
  }
  const storedAttribution = attributionForSavedQuoteStorage({
    attribution: body.attribution,
    measurementConsent: parseMeasurementConsent(body.measurementConsent),
  });

  let record: SavedQuoteRecord;
  try {
    record = await createSavedQuote(env.TRACKING_STORE, {
      customerName,
      customerEmail: channel === "email" ? customerEmail : "",
      validityDays: settings.validityDays,
      journey,
      pricing,
      ...(heldPrice ? { heldPrice } : {}),
      ...(offer ? { promotionalOffer: offer.saved } : {}),
      ...storedAttribution,
    });
  } catch (err) {
    if (offer) await settleWebsiteOffer(env, offer, "not_sent").catch(() => undefined);
    console.error("[saved-quote] create failed", err);
    return jsonResponse({ error: "Could not save your quote. Please try again." }, 500, origin);
  }

  console.log(
    JSON.stringify({
      event: "saved_quote_created",
      reference: record.reference,
      amount: record.pricing.totalAmount,
      priceHeld: Boolean(record.heldPrice),
      clientSubmittedAmount: record.pricing.clientSubmittedAmount ?? null,
      mismatch: Boolean(
        record.pricing.pricingMeta &&
          (record.pricing.pricingMeta as { clientAmountMismatch?: boolean }).clientAmountMismatch,
      ),
    }),
  );

  const email = buildSavedQuoteInitialEmail(record, { origin: siteOrigin(env) });
  let emailSent = false;
  let emailError: string | undefined;
  let offerOutcome: "accepted" | "uncertain" | "not_sent" = "not_sent";
  try {
    if (channel === "email") {
    const result = await sendSavedQuoteInitialEmail(env, record, { to: customerEmail, name: customerName }, email);
    offerOutcome = result.sent ? "accepted" : result.pending ? "uncertain" : "not_sent";
    if (result.sent) {
      emailSent = true;
      await patchSavedQuoteEmailTimestamps(env.TRACKING_STORE, record.token, {
        initialEmailSentAt: new Date().toISOString(),
        lastEmailError: undefined,
      });
      record = {
        ...record,
        initialEmailSentAt: new Date().toISOString(),
        lastEmailError: undefined,
      };
    } else {
      emailError = result.error || "Email send failed";
      await patchSavedQuoteEmailTimestamps(env.TRACKING_STORE, record.token, {
        lastEmailError: emailError,
      });
      console.error("[saved-quote] initial email failed", {
        reference: record.reference,
        error: emailError,
      });
    }
    }
  } catch (err) {
    offerOutcome = "uncertain";
    emailError = err instanceof Error ? err.message : String(err);
    await patchSavedQuoteEmailTimestamps(env.TRACKING_STORE, record.token, {
      lastEmailError: emailError,
    });
    console.error("[saved-quote] initial email exception", {
      reference: record.reference,
      error: emailError,
    });
  }

  // Send the link to the customer's WhatsApp from the business number (approved template).
  // If that is not possible the quote is still saved and the customer can share it themselves.
  let whatsappSent = false;
  let whatsappUnavailableReason: string | undefined;
  if (sendToMobile) {
    const held = toSavedQuotePublicSummary(record, siteOrigin(env)).heldPrice;
    if (!held) {
      whatsappUnavailableReason = "no_held_price";
      console.log(JSON.stringify({ event: "saved_quote_whatsapp_not_sent", reference: record.reference, reason: "no_held_price" }));
    } else {
      const fareShare = eventFareShareLabel(held.amount, record.journey);
      const journeyLabel = `${shortPlaceLabel(record.journey.pickupLabel)} to ${shortPlaceLabel(record.journey.dropoffLabel)}${record.journey.returnJourney ? " (return)" : ""}`;
      const whenLabel = tripWhen(record.journey.tripDate, record.journey.tripTime);
      const sent = offer
        ? await sendQuoteOfferWhatsApp(env as unknown as WhatsAppTemplateEnv, {
            savedQuoteToken: record.token, mobile: whatsAppTo, journeyLabel, whenLabel,
            priceLabel: formatOfferPence(offer.saved.totalPence),
            originalLabel: formatOfferPence(offer.saved.originalPence),
            savingLabel: formatOfferPence(offer.saved.savingPence),
            untilLabel: promotionalOfferUntilLabel(offer.saved.expiresAt),
            percentLabel: `${offer.saved.percent}%`,
          })
        : await sendWebQuoteLinkWhatsApp(env as unknown as WhatsAppTemplateEnv, {
            savedQuoteToken: record.token,
            mobile: whatsAppTo,
            journeyLabel,
            whenLabel,
            amountLabel: fareShare ? `${held.amountLabel} (${fareShare})` : held.amountLabel,
            heldUntilLabel: held.heldUntilLabel,
          });
      whatsappSent = sent.sent;
      // Refused by WhatsApp, or never asked: certainly not sent. No answer at all: it may have gone.
      offerOutcome = sent.sent ? "accepted" : sent.reason === "send_failed" && !/^HTTP \d{3}/.test(("error" in sent && sent.error) || "") ? "uncertain" : "not_sent";
      if (!sent.sent) {
        whatsappUnavailableReason = sent.reason;
        console.log(JSON.stringify({
          event: "saved_quote_whatsapp_not_sent",
          reference: record.reference,
          reason: sent.reason,
          ...("error" in sent && sent.error ? { error: sent.error } : {}),
        }));
      }
    }
  }

  if (offer) {
    await settleWebsiteOffer(env, offer, offerOutcome).catch((err) => console.error("[saved-quote] offer outcome not recorded", err instanceof Error ? err.message : err));
    console.log(JSON.stringify({ event: "website_offer", reference: record.reference, channel: offer.saved.channel, outcome: offerOutcome }));
    if (offerOutcome === "not_sent") {
      // Nothing reached the customer, so there is no offer: the saved quote goes back to its ordinary price.
      const { promotionalOffer: _ended, ...ordinary } = (await getSavedQuoteByToken(env.TRACKING_STORE, record.token)) ?? record;
      await saveSavedQuoteRecord(env.TRACKING_STORE, ordinary).catch(() => undefined);
      return jsonResponse({ error: OFFER_NOT_SENT_MESSAGE[offer.saved.channel], code: "offer_not_sent" }, 502, origin);
    }
  }

  // Let the owner know: a saved quote is a warm lead worth following up.
  try {
    const owner = buildOwnerSavedQuoteAlert(
      record,
      channel,
      toSavedQuotePublicSummary(record, siteOrigin(env)).expiresAtLabel,
    );
    const sent = await trySendOwnerOperationalEmail(env, {
      to: (env as { BOOKING_TO_EMAIL?: string }).BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk",
      subject: owner.subject,
      body: owner.body,
    });
    if (!sent.sent) console.error("[saved-quote] owner alert failed", sent.error);
  } catch (err) {
    console.error("[saved-quote] owner alert exception", err);
  }

  // Optional phone push (quotes category, default OFF). No customer PII on the lock screen.
  // One call per successful create — unique saved-quote reference. Failures never block the customer.
  await notifyOwnerPush(env as OwnerPushEnv, buildQuoteInterestPushNotice("saved", {
    pickupLabel: record.journey.pickupLabel,
    dropoffLabel: record.journey.dropoffLabel,
    estimatedPrice: formatSavedQuoteAmount(record.pricing.totalAmount),
    totalGbp: record.pricing.totalAmount,
  })).catch(() => undefined);

  const summary = toSavedQuotePublicSummary(record, siteOrigin(env));
  return jsonResponse(
    {
      ok: true,
      token: record.token,
      reference: record.reference,
      expiresAt: record.expiresAt,
      expiresAtLabel: summary.expiresAtLabel,
      amount: summary.amount,
      amountLabel: summary.amountLabel,
      currency: "GBP",
      email: customerEmail,
      emailSent,
      ...(sendToMobile
        ? { whatsappSent, ...(whatsappSent ? { whatsappToSuffix: whatsAppTo.slice(-4) } : { whatsappUnavailableReason }) }
        : {}),
      emailError: !emailSent && channel === "email" ? "Email could not be sent. Use your secure link below." : undefined,
      quoteUrl: summary.bookUrl,
      priceHeld: Boolean(summary.heldPrice),
      ...(summary.heldPrice ? { heldPrice: summary.heldPrice } : {}),
      ...(summary.offer ? { offer: summary.offer, offerMessage: offerOutcome === "accepted" ? "sent" : "not_confirmed" } : {}),
      quote: summary,
    },
    200,
    origin,
  );
}

/** GET /saved-quotes/by-token?t= — public lookup. */
export async function handleGetSavedQuote(
  request: Request,
  env: SavedQuoteEnv,
  origin: string | null,
): Promise<Response> {
  if (!env.TRACKING_STORE) {
    return jsonResponse({ error: "Quote store is not configured." }, 503, origin);
  }

  if (!await allowSavedQuoteRequest(env.TRACKING_STORE, request, undefined, true)) {
    return jsonResponse({ error: "Too many requests. Please try again later." }, 429, origin);
  }
  const url = new URL(request.url);
  const token = normalizeSavedQuoteToken(url.searchParams.get("t") || url.searchParams.get("token") || "");
  if (!token || token.length < 32) {
    return jsonResponse({ error: "Quote not found." }, 404, origin);
  }

  let record = await getSavedQuoteByToken(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Quote not found." }, 404, origin);
  }

  record = await markSavedQuoteExpiredIfNeeded(env.TRACKING_STORE, record);
  const access = evaluateSavedQuoteAccess(record);
  const summary = toSavedQuotePublicSummary(record, siteOrigin(env));

  if (!access.ok) {
    return jsonResponse(
      {
        ok: false,
        error: access.error,
        canBook: false,
        message:
          access.error === "booked"
            ? "This journey has already been booked."
            : access.error === "expired"
              ? savedQuotePickupPassed(record.journey)
                ? "The pickup time for this quote has passed. Please get a new quote."
                : "This quote has expired."
              : "Quote not found.",
      },
      access.error === "not_found" ? 404 : 409,
      origin,
    );
  }

  return jsonResponse(
    {
      ok: true,
      quote: summary,
      canBook: true,
    },
    200,
    origin,
  );
}

/**
 * Validate saved-quote access. Payment callers must recalculate before charging.
 */
export async function resolveSavedQuoteForPayment(
  store: KVNamespace,
  tokenRaw: string,
): Promise<
  | { ok: true; record: SavedQuoteRecord; amount: number }
  | { ok: false; error: string; status: number }
> {
  const token = normalizeSavedQuoteToken(tokenRaw);
  if (!token || token.length < 32) {
    return { ok: false, error: "This saved quote link is invalid.", status: 404 };
  }
  let record = await getSavedQuoteByToken(store, token);
  if (!record) {
    return { ok: false, error: "This saved quote link is invalid or no longer available.", status: 404 };
  }
  record = await markSavedQuoteExpiredIfNeeded(store, record);
  const access = evaluateSavedQuoteAccess(record);
  if (!access.ok) {
    if (access.error === "booked") {
      return {
        ok: false,
        error: "This journey has already been booked.",
        status: 409,
      };
    }
    if (access.error === "expired") {
      return {
        ok: false,
        error: savedQuotePickupPassed(record.journey)
          ? "The pickup time for this saved quote has passed. Please get a new quote."
          : "This saved quote has expired. Please get a new quote to see the current price.",
        status: 410,
      };
    }
    return { ok: false, error: "This saved quote is no longer available.", status: 404 };
  }
  const amount = Math.round(record.pricing.totalAmount * 100) / 100;
  if (!Number.isFinite(amount) || amount < 1) {
    return { ok: false, error: "This saved quote has an invalid price.", status: 422 };
  }
  return { ok: true, record, amount };
}

export async function markSavedQuoteBookedFromPayment(
  store: KVNamespace,
  token: string,
  meta: { paymentReference: string; checkoutId?: string },
): Promise<SavedQuoteRecord | null> {
  return markSavedQuoteBooked(store, token, meta);
}

/**
 * Hourly cron: 24h + day-5 reminders; expire open quotes.
 * Re-checks status before every send. Claim-before-send narrows KV races
 * (same best-effort pattern as personal-quote reservations — KV has no true CAS).
 */
/**
 * Email migration Stage 2 group 3 (owner order, 8 Dec 2026): the saved-quote reminders through the
 * Email Centre once "quote_reminder_first" / "quote_reminder_final" is a live type; otherwise the
 * existing sender exactly as before. One per saved quote and stage (the send key). A held reminder
 * is re-checked before sending (quote still open, held price still live) and is never sent more
 * than an hour late, or after its held price or the quote has expired.
 */
export async function sendSavedQuoteReminderEmail(
  env: SavedQuoteEnv,
  record: SavedQuoteRecord,
  stage: "first" | "final",
  existingEmail: { subject: string; text: string; html: string },
  deps: EmailCentreDeps = {},
): Promise<{ sent: boolean; error?: string }> {
  const centreEnv = env as unknown as EmailCentreEnv;
  const type = stage === "first" ? QUOTE_REMINDER_FIRST_EMAIL_TYPE : QUOTE_REMINDER_FINAL_EMAIL_TYPE;
  if (routeToEmailCentre(centreEnv, type, { to: record.customerEmail, isTest: false })) {
    const now = deps.now ? deps.now() : new Date();
    const build = stage === "first" ? buildSavedQuoteFirstReminderBrandedEmail : buildSavedQuoteFinalReminderBrandedEmail;
    const r = await sendCentralEmail(centreEnv, deps, {
      sendKey: `quote-reminder-${stage}-${record.reference}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 120),
      type,
      to: record.customerEmail,
      toName: record.customerName,
      ref: record.reference,
      email: build(record, { origin: siteOrigin(env), now }),
      ownerCopy: true,
      notAfter: savedQuoteEmailNotAfter(record, now),
      relevance: { kind: "saved_quote_open", ref: `${record.token}|${activeSavedQuoteHeldPrice(record, now) ? "held" : "open"}` },
    });
    // Handed over (sent, or held by the Email Centre, which retries it safely): never sent again here.
    if (["accepted", "delivered", "delivery_delayed", "queued", "sending", "uncertain"].includes(r.status) || r.duplicate) return { sent: true };
    return { sent: false, error: `Email Centre: ${r.status}${r.error ? ` (${r.error})` : ""}` };
  }
  return trySendBrandedCustomerEmail(env, {
    to: record.customerEmail,
    toName: record.customerName,
    subject: existingEmail.subject,
    body: existingEmail.text,
    htmlBody: existingEmail.html,
  });
}

export async function processSavedQuoteReminders(env: SavedQuoteEnv, deps: EmailCentreDeps = {}): Promise<{
  processed: number;
  firstReminders: number;
  finalReminders: number;
  expired: number;
  skipped: number;
  errors: number;
}> {
  if (!env.TRACKING_STORE) {
    return { processed: 0, firstReminders: 0, finalReminders: 0, expired: 0, skipped: 0, errors: 0 };
  }

  const store = env.TRACKING_STORE;
  const tokens = await listOpenSavedQuoteTokens(store);
  const now = new Date();
  let firstReminders = 0;
  let finalReminders = 0;
  let expired = 0;
  let skipped = 0;
  let errors = 0;
  const origin = siteOrigin(env);

  for (const token of tokens) {
    try {
      let record = await getSavedQuoteByToken(store, token);
      if (!record) {
        skipped += 1;
        continue;
      }

      if (record.status === "booked") {
        skipped += 1;
        continue;
      }

      record = await markSavedQuoteExpiredIfNeeded(store, record, now);
      if (record.status === "expired") {
        expired += 1;
        continue;
      }

      if (record.status !== "saved") {
        skipped += 1;
        continue;
      }

      if (shouldSendFirstReminder(record, now)) {
        const claim = await tryClaimSavedQuoteReminder(store, token, "first");
        if (!claim.ok) {
          skipped += 1;
          continue;
        }
        // Re-check due window after claim (status may have changed).
        if (!shouldSendFirstReminder(claim.record, now) || claim.record.status !== "saved") {
          await clearSavedQuoteReminderClaim(store, token, "first", claim.claimId);
          skipped += 1;
          continue;
        }
        if (await suppressSavedQuoteReminderForBookedJourney(store, claim.record)) {
          await clearSavedQuoteReminderClaim(store, token, "first", claim.claimId);
          skipped += 1;
          continue;
        }
        const email = buildSavedQuoteFirstReminderEmail(claim.record, { origin });
        const result = await sendSavedQuoteReminderEmail(env, claim.record, "first", email, deps);
        if (result.sent) {
          await patchSavedQuoteEmailTimestamps(store, token, {
            firstReminderSentAt: new Date().toISOString(),
            lastEmailError: undefined,
          });
          firstReminders += 1;
        } else {
          await clearSavedQuoteReminderClaim(store, token, "first", claim.claimId);
          await patchSavedQuoteEmailTimestamps(store, token, {
            lastEmailError: result.error || "First reminder failed",
          });
          console.error("[saved-quote] first reminder failed", {
            reference: claim.record.reference,
            error: result.error,
          });
          errors += 1;
        }
        continue;
      }

      if (shouldSendFinalReminder(record, now)) {
        const claim = await tryClaimSavedQuoteReminder(store, token, "final");
        if (!claim.ok) {
          skipped += 1;
          continue;
        }
        if (!shouldSendFinalReminder(claim.record, now) || claim.record.status !== "saved") {
          await clearSavedQuoteReminderClaim(store, token, "final", claim.claimId);
          skipped += 1;
          continue;
        }
        if (await suppressSavedQuoteReminderForBookedJourney(store, claim.record)) {
          await clearSavedQuoteReminderClaim(store, token, "final", claim.claimId);
          skipped += 1;
          continue;
        }
        const email = buildSavedQuoteFinalReminderEmail(claim.record, { origin });
        const result = await sendSavedQuoteReminderEmail(env, claim.record, "final", email, deps);
        if (result.sent) {
          await patchSavedQuoteEmailTimestamps(store, token, {
            finalReminderSentAt: new Date().toISOString(),
            lastEmailError: undefined,
          });
          finalReminders += 1;
        } else {
          await clearSavedQuoteReminderClaim(store, token, "final", claim.claimId);
          await patchSavedQuoteEmailTimestamps(store, token, {
            lastEmailError: result.error || "Final reminder failed",
          });
          console.error("[saved-quote] final reminder failed", {
            reference: claim.record.reference,
            error: result.error,
          });
          errors += 1;
        }
        continue;
      }

      skipped += 1;
    } catch (err) {
      errors += 1;
      console.error("[saved-quote] reminder processor error", {
        token: token.slice(0, 8),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    processed: tokens.length,
    firstReminders,
    finalReminders,
    expired,
    skipped,
    errors,
  };
}

export { getSavedQuoteByToken, buildSavedQuoteCustomerUrl };

/** KV limits are best-effort across regions; isolate counters also stop local bursts. */
const localLimits = new Map<string, { count: number; until: number }>();
export async function allowSavedQuoteRequest(store: KVNamespace, request: Request, email?: string, readOnly = false): Promise<boolean> {
  const hour = Math.floor(Date.now() / 3600000);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const buckets: Array<[string, number]> = [[`ip:${ip}:${readOnly ? "read" : "create"}`, readOnly ? 120 : 10]];
  if (email) buckets.push([`email:${email}`, 3]);
  for (const [identity, max] of buckets) {
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)))).map(b => b.toString(16).padStart(2,"0")).join("");
    const key = `saved-quote:limit:${hour}:${hash}`;
    const local = localLimits.get(key);
    if (local && local.until > Date.now() && local.count >= max) return false;
    const count = Math.max(Number(await store.get(key)) || 0, local?.count || 0);
    if (count >= max) return false;
    if (localLimits.size > 10000) for (const [k,v] of localLimits) if (v.until <= Date.now()) localLimits.delete(k);
    localLimits.set(key, { count: count + 1, until: (hour + 1) * 3600000 });
    await store.put(key, String(count + 1), { expirationTtl: 3600 });
  }
  return true;
}

/** Owner email when a customer saves a quote (email or WhatsApp). */
export function buildOwnerSavedQuoteAlert(
  record: SavedQuoteRecord,
  channel: "email" | "whatsapp",
  expiresAtLabel?: string,
): { subject: string; body: string } {
  const j = record.journey;
  const amount = formatSavedQuoteAmount(record.pricing.totalAmount);
  const routeFull = `${j.pickupLabel} → ${j.dropoffLabel}`;
  const route = routeFull.length > 72 ? `${routeFull.slice(0, 69)}…` : routeFull;
  const when = (date?: string, time?: string) =>
    date ? `${date.split("-").reverse().join("-")}${time ? ` at ${time}` : ""}` : "not chosen yet";
  const lines = [
    "A customer saved a quote on the My Airport Taxi NI website.",
    "",
    "CUSTOMER",
    `Name: ${record.customerName?.trim() || "not given"}`,
    channel === "email"
      ? `Email: ${record.customerEmail || "not given"}`
      : "Saved via WhatsApp: they were sent to WhatsApp with the quote, so check your WhatsApp chats.",
    "",
    "TRIP",
    `Journey: ${j.tripLabel}`,
    `Pickup: ${j.pickupLabel}`,
    `Destination: ${j.dropoffLabel}`,
    `One-way or return: ${j.returnJourney ? "Return" : "One-way"}`,
    `${j.returnJourney ? "Outbound" : "Travel"} date & time: ${when(j.tripDate, j.tripTime)}`,
    ...(j.returnJourney ? [`Return date & time: ${when(j.returnDate, j.returnTime)}`] : []),
    `Passengers: ${j.passengers}`,
    `Luggage: ${j.suitcases} large suitcase${j.suitcases === 1 ? "" : "s"}`,
    `Vehicle: ${j.vehicle}`,
    `Saved price: ${amount}`,
    ...(record.promotionalOffer
      ? [`${record.promotionalOffer.percent}% offer sent: ${formatOfferPence(record.promotionalOffer.totalPence)} (saving ${formatOfferPence(record.promotionalOffer.savingPence)}), valid until ${promotionalOfferUntilLabel(record.promotionalOffer.expiresAt)}`]
      : []),
    ...(j.journeyDistance ? [`Journey: ${j.journeyDistance}${j.journeyDuration ? ` · ${j.journeyDuration}` : ""}`] : []),
    "",
    `Quote reference: ${record.reference}`,
    `Price valid until: ${expiresAtLabel || record.expiresAt}`,
  ];
  return { subject: `Quote saved — ${amount} — ${route}`, body: lines.join("\n") };
}
