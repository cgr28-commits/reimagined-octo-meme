import { specialFareLabel } from "../../../src/lib/point-to-point-premium";
import { isPublishedPickupPlace } from "../shared/event-venue-pickups";
import { validFareMinute } from "../shared/special-date-fares";
/**
 * POST /quote/calculate — server-authoritative website fare.
 * Uses the SAME pricing engine as the public quote tool (no second algorithm).
 *
 * Owner/Driver Quick Quote may pass X-Owner-Key to:
 * - raise the passenger ceiling to 7 (Minibus)
 * - force Minibus via vehicleChoice / vehicleType using existing multipliers
 */

import { isAnyCityCentreFareOn } from "../shared/city-centre-fare";
import { normalizeDerryCorridor } from "../shared/corridor-fares";
import { corsHeaders } from "../shared/google-places";
import {
  parseQuickQuoteVehicleChoice,
  quickQuoteMaxPassengersForVehicle,
  type QuickQuoteVehicleChoice,
} from "../shared/quick-quote";
import { calculateAuthoritativeWebsiteQuote } from "../../../src/lib/quote-service";
import type { QuoteServiceAirportCode } from "../../../src/lib/quote-service";
import {
  MINIBUS_VEHICLE,
  resolvePublicVehicleChoice,
} from "../../../src/lib/vehicle-selection";
import type { VehicleType } from "../../../src/lib/data";
import { ownerAuthorized } from "./driver-auth";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { applyProfitabilityProtection, measureLegAfresh } from "./profitability";
import { isPositioningChargeActive, resolvePositioningChargeGbp, type PositioningChargeResult } from "./positioning-charge";
import { resolveDublinTollAllowance, type DublinTollAllowance } from "../shared/dublin-tolls";
import { buildOwnerFareBreakdown } from "../../../src/lib/owner-fare-breakdown";
import { emptyRunPreviewForced, evaluateEmptyRunSafely } from "./empty-run-handlers";
import { buildEmptyRunPriceSnapshot, type EmptyRunPriceSnapshot } from "../shared/empty-run-record";
import { noteDriveChargeMiss, type DriveChargeMonitorEnv } from "./drive-charge-monitor";
import { resolveJourneyAirportFees } from "../shared/airport-fixed-costs";
import type { RoutePointSource } from "../shared/route-metrics-resolver";
import { cityOfResolvedPoint, type CityEnd } from "../shared/belfast-dublin-ends";
import { websiteFareComparison, type WebsiteQuoteFacts } from "./website-fare-comparison";
import { websiteQuoteOffer } from "./promotional-offer";
import { signQuoteReceipt, verifyQuoteReceipt, LEGACY_QUOTE_RECEIPT_FORMAT, QUOTE_RECEIPT_FORMAT } from "./quote-receipt";
import { isProfitabilityProtectionActive } from "../../../src/lib/owner-profitability-settings";
import {
  isDublinAirportCode,
  nightWeekendSurchargeLabel,
  nightWeekendSurchargeExplanation,
  PUBLIC_MINIBUS_UNAVAILABLE_CODE,
  PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
  publicMaxPassengers,
  publicMinibusAllowed,
  publicVehicleRequiresPersonalQuote,
  businessClassInstantFromMiles,
  businessClassShortJourneyNeedsQuote,
  MINIBUS_PERSONAL_QUOTE_CODE,
  vehiclePersonalQuoteMessage,
} from "../shared/owner-pricing-config";
import { needsLuggageCapacityConfirmation } from "../shared/vehicle-capacity";
import {
  isValidPublicPassengerCount,
  isValidPublicSuitcaseCount,
  publicPassengerLimitMessage,
  publicSuitcaseLimitMessage,
} from "../shared/passenger-limits";
import {
  customerSmartAvailabilityPreviewRequested,
  enforceCustomerSmartAvailabilityGate,
  findVerifiedLaterPickup,
  recordQuoteShadowSafely,
} from "./smart-ops-handlers";
import { toPublicCustomerSmartAvailability } from "../shared/customer-smart-availability";
import {
  DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_BOOKING_NOTICE_HOURS,
  emptyPublicOwnerAvailability,
  evaluateOwnerNoAvailability,
} from "../shared/booking-notice";
import {
  availabilityResourceForVehicle,
  EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE,
  filterUnavailablePeriodsForResource,
  MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE,
} from "../shared/availability-resource";
import { getBookingSettings } from "./booking-settings-store";
import {
  defaultDepositCashSettings,
  publicDepositCashOffer,
} from "../shared/deposit-cash";
import {
  resolveWorkerTripRouteMetrics,
  resolveWorkerTripRouteMetricsForPayment,
  type ResolvedRouteEnds,
} from "./resolve-route-metrics";
import { parseClientRouteMetrics } from "./parse-route-metrics";
import { ADDRESS_CONFIRMATION_MESSAGE, ADDRESS_CONFIRMATION_REASON, addressStatesGreatBritain, OUTSIDE_SERVICE_AREA_MESSAGE, OUTSIDE_SERVICE_AREA_REASON } from "../shared/ireland-service-area";
import { serviceAreaEvidence } from "./service-area-evidence";
import { resolveAirportTransferIntent } from "../shared/airport-transfer-intent";
import { resolvePaymentAirportContextFromAddresses } from "../shared/open-website-payment-fares";
import { calculateAirportToAirportQuote, formatQuote } from "../../../src/lib/quote";
import { drivingMilesFromKm } from "../../../src/lib/quote";

/** Repeat vehicle switches reuse the same owner config snapshot for a few seconds. */
const QUOTE_CONFIG_CACHE_MS = 10_000;
let quotePricingCache: {
  at: number;
  value: Awaited<ReturnType<typeof loadOwnerPricingOrDefault>>;
} | null = null;
let quotePricingInflight: Promise<Awaited<ReturnType<typeof loadOwnerPricingOrDefault>>> | null =
  null;
let quoteSettingsCache: {
  at: number;
  value: Awaited<ReturnType<typeof getBookingSettings>>;
} | null = null;
let quoteSettingsInflight: Promise<Awaited<ReturnType<typeof getBookingSettings>>> | null = null;

async function loadQuotePricingCached(env?: { TRACKING_STORE?: KVNamespace }) {
  const now = Date.now();
  if (quotePricingCache && now - quotePricingCache.at < QUOTE_CONFIG_CACHE_MS) {
    return quotePricingCache.value;
  }
  if (!quotePricingInflight) {
    quotePricingInflight = loadOwnerPricingOrDefault(env)
      .then((value) => {
        quotePricingCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        quotePricingInflight = null;
      });
  }
  return quotePricingInflight;
}

async function loadBookingSettingsCached(store: KVNamespace) {
  const now = Date.now();
  if (quoteSettingsCache && now - quoteSettingsCache.at < QUOTE_CONFIG_CACHE_MS) {
    return quoteSettingsCache.value;
  }
  if (!quoteSettingsInflight) {
    quoteSettingsInflight = getBookingSettings(store)
      .then((value) => {
        quoteSettingsCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        quoteSettingsInflight = null;
      });
  }
  return quoteSettingsInflight;
}

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function resolveVehicleType(
  body: Record<string, unknown>,
  passengers: number,
  suitcases: number,
  ownerMode: boolean,
  publicMinibusEnabled: boolean,
  publicExecutiveEnabled: boolean,
):
  | { ok: true; vehicleType: VehicleType; vehicleChoice: QuickQuoteVehicleChoice; maxPassengers: number }
  | { ok: false; message: string } {
  const choice = parseQuickQuoteVehicleChoice(
    body.vehicleChoice ?? body.vehiclePreference ?? body.vehicleType,
  );
  if (ownerMode && choice === "Minibus") {
    return {
      ok: true,
      vehicleType: MINIBUS_VEHICLE,
      vehicleChoice: "Minibus",
      maxPassengers: quickQuoteMaxPassengersForVehicle("Minibus"),
    };
  }
  const requested = String(body.vehicleType ?? body.vehicleChoice ?? "");
  const resolved = resolvePublicVehicleChoice({
    requested,
    passengers,
    suitcases,
    publicMinibusEnabled,
    publicExecutiveEnabled,
    ownerMode,
  });
  if (!resolved.ok) return resolved;
  const vehicleChoice: QuickQuoteVehicleChoice =
    resolved.vehicleType === MINIBUS_VEHICLE ? "Minibus" : "Saloon";
  return {
    ok: true,
    vehicleType: resolved.vehicleType,
    vehicleChoice,
    maxPassengers: ownerMode
      ? quickQuoteMaxPassengersForVehicle(vehicleChoice)
      : publicMaxPassengers(publicMinibusEnabled),
  };
}

type CachedQuoteRoute = {
  metrics: { distanceKm: number; durationMinutes: number };
  pickup: { lat: number; lng: number } | null;
  dropoff: { lat: number; lng: number } | null;
  /** How each position was found. Kept with the route so a reused one says the same as a fresh one. */
  pickupSource: RoutePointSource | null;
  dropoffSource: RoutePointSource | null;
  storedAt: number;
};

/** Same addresses, another vehicle: reuse the worker route instead of calling OSRM again. */
const QUOTE_ROUTE_REUSE_MS = 10 * 60 * 1000;
const quoteRouteCache = new Map<string, CachedQuoteRoute>();
/** Why the addresses themselves stop a price (#1451). */
type AddressRefusal = "outside_service_area" | "address_mismatch";
type QuoteRouteLookup = { route: CachedQuoteRoute | null; refusal: AddressRefusal | null };
const quoteRouteInflight = new Map<string, Promise<QuoteRouteLookup>>();
/** Journeys already refused for their addresses, so pricing each vehicle doesn't pay for the lookup again. */
const quoteRefusalCache = new Map<string, { at: number; refusal: AddressRefusal }>();
const QUOTE_REFUSAL_CACHE_MAX = 500;

function quoteRouteReuseKey(input: {
  pickupAddress: string;
  dropoffAddress: string;
  pickupPlaceId: string | null;
  dropoffPlaceId: string | null;
}): string {
  const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
  return [
    norm(input.pickupAddress),
    norm(input.dropoffAddress),
    input.pickupPlaceId?.trim() ?? "",
    input.dropoffPlaceId?.trim() ?? "",
  ].join("\n");
}

type QuoteRouteInput = {
  pickupAddress: string;
  dropoffAddress: string;
  pickupPlaceId: string | null;
  dropoffPlaceId: string | null;
  googlePlacesApiKey?: string;
  getAddressApiKey?: string;
};

/** Looks up both addresses and the road route now. Doesn't read or fill the shared cache. */
async function lookUpQuoteRoute(input: QuoteRouteInput): Promise<QuoteRouteLookup> {
  const outcome = await resolveWorkerTripRouteMetricsForPayment({
    pickupAddress: input.pickupAddress,
    dropoffAddress: input.dropoffAddress,
    pickupPlaceId: input.pickupPlaceId,
    dropoffPlaceId: input.dropoffPlaceId,
    googlePlacesApiKey: input.googlePlacesApiKey,
    getAddressApiKey: input.getAddressApiKey,
  });
  if (!outcome.ok) {
    const { reason } = outcome;
    return { route: null, refusal: reason === "outside_service_area" || reason === "address_mismatch" ? reason : null };
  }
  return { refusal: null, route: {
    metrics: outcome.metrics,
    pickup: outcome.pickup ?? null,
    dropoff: outcome.dropoff ?? null,
    pickupSource: outcome.pickupSource ?? null,
    dropoffSource: outcome.dropoffSource ?? null,
    storedAt: Date.now(),
  } };
}

/** Null when there is no route to price, which includes any journey with an end outside the island (#1451). */
export async function resolveProtectedQuoteRoute(input: QuoteRouteInput): Promise<CachedQuoteRoute | null> {
  return (await protectedQuoteRouteLookup(input)).route;
}

async function protectedQuoteRouteLookup(input: QuoteRouteInput): Promise<QuoteRouteLookup> {
  const key = quoteRouteReuseKey(input);
  const cached = quoteRouteCache.get(key);
  if (cached && Date.now() - cached.storedAt < QUOTE_ROUTE_REUSE_MS) return { route: cached, refusal: null };
  const refused = quoteRefusalCache.get(key);
  if (refused && Date.now() - refused.at < QUOTE_ROUTE_REUSE_MS) return { route: null, refusal: refused.refusal };
  const existing = quoteRouteInflight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const resolved = await lookUpQuoteRoute(input);
    if (resolved.route) quoteRouteCache.set(key, resolved.route);
    else if (resolved.refusal) {
      if (quoteRefusalCache.size >= QUOTE_REFUSAL_CACHE_MAX) quoteRefusalCache.clear();
      quoteRefusalCache.set(key, { at: Date.now(), refusal: resolved.refusal });
    }
    return resolved;
  })().finally(() => {
    if (quoteRouteInflight.get(key) === promise) quoteRouteInflight.delete(key);
  });
  quoteRouteInflight.set(key, promise);
  return promise;
}

/**
 * In-process callers only (private recommended fares). Attached to the caller's own env object, never read
 * from a request. The public route attaches nothing, so its pricing cache and response are exactly as before.
 */
export type QuoteCalculateInternals = {
  /** Price with exactly these settings instead of the calculator's short-lived cached copy. */
  pricing?: Awaited<ReturnType<typeof loadOwnerPricingOrDefault>>;
  /**
   * The owner's fare comparison, not a customer. Addresses, route and drive from home are looked up afresh, without
   * reading or filling the shared caches, and no quote log or shadow record is made. Pricing is the same.
   */
  comparison?: boolean;
  /**
   * Add a stop (#1462): price this journey on exactly this road route, which the server measured itself. No
   * lookup, special price, receipt, quote log or shadow record is made, so the answer can't be booked.
   */
  route?: { metrics: { distanceKm: number; durationMinutes: number }; pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } };
  /** Told whether the drive-to-pickup charge was measured. Never the base, the miles or an address. */
  onDriveToPickup?: (status: { reason: PositioningChargeResult["reason"]; corridorFareUsed: boolean }) => void;
  /**
   * Told whether the drive-to-pickup charge is actually inside the final fare (#1390): yes or no, never
   * the amount, the miles or an address. "No" for the Derry corridor and fixed postcode fares, a minimum
   * fare it did not change, profitability protection and Smart Journey prices. Changes no fare.
   */
  onTravelInFare?: (inFare: boolean) => void;
  /**
   * Told which city the server resolved each end of the journey to, for the Belfast and Dublin meter
   * illustration (shared/belfast-dublin-ends.ts): "belfast", "dublin" or null. Null unless the server
   * found the end by looking up its address text itself. Never a position or an address. Changes no fare.
   */
  onResolvedCities?: (ends: { pickup: CityEnd | null; dropoff: CityEnd | null }) => void;
  /**
   * For the 10% offers' checks (#1398, #1407): where the server placed the two ends, and whether the owner's
   * profit protection set this fare, which is then not one to reduce. Never stored or sent, and changes no fare.
   */
  onOfferFacts?: (facts: { ends: { pickup: { lat: number; lng: number } | null; dropoff: { lat: number; lng: number } | null }; profitProtected: boolean }) => void;
};
const quoteInternals = new WeakMap<object, QuoteCalculateInternals>();
export function withQuoteInternals<T extends object>(env: T, internals: QuoteCalculateInternals): T {
  const own = { ...env };
  quoteInternals.set(own, internals);
  return own;
}

export async function handleQuoteCalculateRequest(
  request: Request,
  origin: string | null,
  env?: {
    OWNER_ACCESS_KEY?: string;
    DRIVER_ACCESS_KEY?: string;
    GOOGLE_PLACES_API_KEY?: string;
    GETADDRESS_API_KEY?: string;
    TRACKING_STORE?: KVNamespace;
    CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE?: string;
    QUOTE_RECEIPT_SECRET?: string;
  } & DriveChargeMonitorEnv,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const internals = env ? quoteInternals.get(env) : undefined;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const pickupLat = Number(body.pickupLat);
  const pickupLng = Number(body.pickupLng);
  const dropoffLat = Number(body.dropoffLat);
  const dropoffLng = Number(body.dropoffLng);
  const pickupPlaceId = String(body.pickupPlaceId ?? "").trim() || null;
  const dropoffPlaceId = String(body.dropoffPlaceId ?? "").trim() || null;

  const pickupAddress = String(body.pickupAddress ?? "");
  const dropoffAddress = String(body.dropoffAddress ?? "");

  // Prefer address-derived airport identity (same as SumUp payment) so display
  // and checkout share one SERVED_AIRPORTS match. Client airportCode is a hint
  // only when labels do not identify a served airport.
  const addressAirport = resolvePaymentAirportContextFromAddresses(
    pickupAddress,
    dropoffAddress,
  );
  const inferred = resolveAirportTransferIntent({
    airportCode: body.airportCode == null ? null : String(body.airportCode),
    fromAirport: typeof body.fromAirport === "boolean" ? body.fromAirport : null,
    pickupAddress,
    dropoffAddress,
  });
  const airportCode = (
    addressAirport.ok && addressAirport.context.airportCode
      ? addressAirport.context.airportCode
      : (inferred?.airportCode ?? null)
  ) as QuoteServiceAirportCode | null;
  const fromAirport =
    addressAirport.ok && addressAirport.context.isAirportTrip
      ? addressAirport.context.fromAirport
      : (inferred?.fromAirport ?? body.fromAirport === true);
  const isAirportToAirport =
    addressAirport.ok && addressAirport.context.isAirportToAirport;
  const airportCodeSource =
    addressAirport.ok &&
    (addressAirport.context.airportCode || addressAirport.context.isAirportToAirport)
      ? "addresses"
      : String(body.airportCode ?? "").trim() &&
          ["BFS", "BHD", "DUB", "LDY"].includes(String(body.airportCode).trim().toUpperCase())
        ? "client"
        : inferred
          ? "inferred"
          : "none";

  // Commercial fare requires real road routing (OSRM). Haversine×1.48 must never
  // set the price. While profitability protection is off, valid browser OSRM
  // metrics are priced immediately. While it is on, the Worker resolves place
  // IDs itself — the same inputs payment would use — and signs that fare.
  const clientMetrics = parseClientRouteMetrics(body.routeMetrics);
  const stageStartedAt = Date.now();
  const pricingPromise = internals?.pricing ? Promise.resolve(internals.pricing) : loadQuotePricingCached(env);
  const settingsPromise = env?.TRACKING_STORE
    ? loadBookingSettingsCached(env.TRACKING_STORE)
    : Promise.resolve(null);
  const pricingForRoute = await pricingPromise;
  const protectionActive = isProfitabilityProtectionActive(pricingForRoute.profitability);
  // The drive-to-pickup charge prices from coordinates, so it needs the same
  // server-resolved route (and signed receipt) as profitability protection.
  // The Derry corridor fare is matched on coordinates, so it also needs them.
  const serverRouting =
    protectionActive ||
    isPositioningChargeActive(pricingForRoute.profitability) ||
    normalizeDerryCorridor(pricingForRoute.derryCorridor).enabled ||
    isAnyCityCentreFareOn(pricingForRoute);
  let routeMetricsSource: "worker" | "client" | "none" = "none";
  // Both ends must be on the island of Ireland (#1451). While the server routes, it places both ends itself below.
  // While it does not, a route or position from the browser is only priced when the server already knows both ends are
  // on the island. It never pays for a lookup to find out: the customer confirms the address, or the owner quotes.
  const ends = [
    { address: pickupAddress, placeId: pickupPlaceId, lat: pickupLat, lng: pickupLng },
    { address: dropoffAddress, placeId: dropoffPlaceId, lat: dropoffLat, lng: dropoffLng },
  ].map(({ address, placeId, lat, lng }) => {
    // A missing position can arrive as null, which reads as 0: not a place.
    const claimed = Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0) ? { lat, lng } : null;
    const evidence = serverRouting
      ? addressStatesGreatBritain(address) ? "outside" as const : "unknown" as const
      : serviceAreaEvidence({ address, placeId, claimed });
    return { claimed, evidence };
  });
  let refusal: AddressRefusal | null = ends.some((end) => end.evidence === "outside") ? "outside_service_area" : null;
  if (!refusal && !serverRouting && ends.some((end) => end.evidence === "unknown" && (clientMetrics || end.claimed))) {
    return json({ ok: false, reason: ADDRESS_CONFIRMATION_REASON, message: ADDRESS_CONFIRMATION_MESSAGE }, 422, origin);
  }
  let routeMetrics = serverRouting ? null : clientMetrics;
  let serverPickup: { lat: number; lng: number } | null = null;
  let serverDropoff: { lat: number; lng: number } | null = null;
  /** The two ends the route was measured between and how each was found. Only read for onResolvedCities. */
  let resolvedEnds: ResolvedRouteEnds | null = null;
  let routeReused = false;
  if (refusal) {
    routeMetrics = null;
  } else if (internals?.route) {
    routeMetrics = internals.route.metrics;
    routeMetricsSource = "worker";
    serverPickup = internals.route.pickup;
    serverDropoff = internals.route.dropoff;
  } else if (serverRouting) {
    const routeKey = quoteRouteReuseKey({
      pickupAddress,
      dropoffAddress,
      pickupPlaceId,
      dropoffPlaceId,
    });
    const cachedBefore = quoteRouteCache.get(routeKey);
    routeReused =
      !internals?.comparison &&
      (quoteRouteInflight.has(routeKey) ||
        (cachedBefore != null && Date.now() - cachedBefore.storedAt < QUOTE_ROUTE_REUSE_MS));
    const lookup = await (internals?.comparison ? lookUpQuoteRoute : protectedQuoteRouteLookup)({
      pickupAddress,
      dropoffAddress,
      pickupPlaceId,
      dropoffPlaceId,
      googlePlacesApiKey: env?.GOOGLE_PLACES_API_KEY,
      getAddressApiKey: env?.GETADDRESS_API_KEY,
    });
    refusal = lookup.refusal;
    const resolved = lookup.route;
    if (resolved) {
      routeMetrics = resolved.metrics;
      routeMetricsSource = "worker";
      serverPickup = resolved.pickup;
      serverDropoff = resolved.dropoff;
      if (resolved.pickup && resolved.dropoff) {
        resolvedEnds = { pickup: resolved.pickup, dropoff: resolved.dropoff, pickupSource: resolved.pickupSource, dropoffSource: resolved.dropoffSource };
      }
    }
  } else if (routeMetrics) {
    routeMetricsSource = "client";
  } else {
    routeMetrics = await resolveWorkerTripRouteMetrics({
      pickupAddress,
      dropoffAddress,
      pickupPlaceId,
      dropoffPlaceId,
      pickupLat: ends[0]!.claimed?.lat ?? null,
      pickupLng: ends[0]!.claimed?.lng ?? null,
      dropoffLat: ends[1]!.claimed?.lat ?? null,
      dropoffLng: ends[1]!.claimed?.lng ?? null,
      googlePlacesApiKey: env?.GOOGLE_PLACES_API_KEY,
      getAddressApiKey: env?.GETADDRESS_API_KEY,
      trustClientCoordinates: true,
      onFailure: (reason) => { refusal = reason === "outside_service_area" || reason === "address_mismatch" ? reason : null; },
      ...(internals?.onResolvedCities ? { onResolvedEnds: (ends: ResolvedRouteEnds) => { resolvedEnds = ends; } } : {}),
    });
    if (routeMetrics) {
      routeMetricsSource = "worker";
    }
  }
  const routeReadyAt = Date.now();

  if (refusal) {
    return json(refusal === "address_mismatch"
      ? { ok: false, reason: ADDRESS_CONFIRMATION_REASON, message: ADDRESS_CONFIRMATION_MESSAGE }
      : { ok: false, reason: OUTSIDE_SERVICE_AREA_REASON, message: OUTSIDE_SERVICE_AREA_MESSAGE }, 422, origin);
  }

  if (!routeMetrics) {
    return json(
      {
        ok: false,
        reason: "routing_unavailable",
        message:
          "We could not measure that road route yet. Please confirm both addresses from suggestions and try again in a moment.",
        diagnostics: {
          pickupAddress,
          dropoffAddress,
          airportCode,
          fromAirport,
          airportCodeSource,
          routeMetricsSource,
          roadRoutingRequired: true,
        },
      },
      422,
      origin,
    );
  }

  // Require explicit One Way / Return — never treat a missing field as One Way.
  let returnJourney: boolean;
  if (typeof body.returnJourney === "boolean") {
    returnJourney = body.returnJourney;
  } else if (body.journeyMode === "one-way") {
    returnJourney = false;
  } else if (body.journeyMode === "return") {
    returnJourney = true;
  } else {
    return json(
      {
        ok: false,
        reason: "incomplete",
        message: "Journey mode (One Way or Return) is required.",
      },
      422,
      origin,
    );
  }

  // Booking settings (notice, deposit, owner blocked periods) overlap pricing.
  // The occupied-jobs availability scan is not part of the fare. The quote page
  // already calls /quote/availability, and payment runs the same gate again.
  const pricing = await pricingPromise;
  const pricingReadyAt = Date.now();

  // Require explicit passenger and suitcase selections — never default to 1 / 0.
  if (body.passengers == null || body.suitcases == null) {
    return json(
      {
        ok: false,
        reason: "incomplete",
        message: "Passenger and suitcase selections are required.",
      },
      422,
      origin,
    );
  }

  const passengers = Number(body.passengers);
  const suitcases = Number(body.suitcases);
  if (!Number.isFinite(passengers) || !Number.isInteger(passengers) || passengers < 1) {
    return json(
      {
        ok: false,
        reason: "incomplete",
        message: "Passenger count is required.",
      },
      422,
      origin,
    );
  }
  if (!Number.isFinite(suitcases) || !Number.isInteger(suitcases) || suitcases < 0) {
    return json(
      {
        ok: false,
        reason: "incomplete",
        message: "Luggage count is required.",
      },
      422,
      origin,
    );
  }

  const ownerMode = Boolean(env && ownerAuthorized(request, env));
  const publicMinibusEnabled = pricing.minibus.publicEnabled === true;
  if (
    !ownerMode &&
    !isValidPublicPassengerCount(Math.floor(passengers), publicMinibusEnabled)
  ) {
    return json(
      {
        ok: false,
        reason: "passenger_limit",
        message: publicPassengerLimitMessage(publicMinibusEnabled),
      },
      422,
      origin,
    );
  }
  if (
    !ownerMode &&
    !isValidPublicSuitcaseCount(Math.floor(suitcases), publicMinibusEnabled)
  ) {
    return json(
      {
        ok: false,
        reason: "luggage_limit",
        message: publicSuitcaseLimitMessage(publicMinibusEnabled),
      },
      422,
      origin,
    );
  }
  const publicExecutiveEnabled = pricing.executive?.publicEnabled !== false;
  const resolved = resolveVehicleType(
    body,
    Math.floor(passengers),
    Math.floor(suitcases),
    ownerMode,
    publicMinibusEnabled,
    publicExecutiveEnabled,
  );
  if (!resolved.ok) {
    return json(
      {
        ok: false,
        reason: "vehicle_unavailable",
        message: resolved.message,
      },
      409,
      origin,
    );
  }
  if (
    !publicMinibusAllowed(resolved.vehicleType, {
      publicMinibusEnabled,
      ownerMode,
    })
  ) {
    return json(
      {
        ok: false,
        reason: "vehicle_unavailable",
        code: PUBLIC_MINIBUS_UNAVAILABLE_CODE,
        message: PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE,
      },
      409,
      origin,
    );
  }

  // One-way road miles: Business Class has an instant price from the owner's distance
  // up (default 50 miles); shorter journeys are request-only.
  const journeyMilesForRules = drivingMilesFromKm(routeMetrics.distanceKm);
  if (publicVehicleRequiresPersonalQuote(resolved.vehicleType, pricing, ownerMode, journeyMilesForRules, passengers)) {
    return json(
      {
        ok: false,
        reason: MINIBUS_PERSONAL_QUOTE_CODE,
        code: MINIBUS_PERSONAL_QUOTE_CODE,
        message: vehiclePersonalQuoteMessage(resolved.vehicleType, pricing, journeyMilesForRules),
        // Lets the quote tool apply the distance rule for this route without a page reload.
        distanceKm: Math.round(routeMetrics.distanceKm * 100) / 100,
        ...(businessClassShortJourneyNeedsQuote(pricing, journeyMilesForRules) && pricing.executive.requestQuote !== true
          ? { requestReason: "business_class_distance", instantFromMiles: businessClassInstantFromMiles(pricing) }
          : {}),
      },
      409,
      origin,
    );
  }

  const schedule = {
    endpoints: { pickup: pickupAddress, dropoff: dropoffAddress },
    outboundDate: String(body.outboundDate ?? ""),
    outboundTime: String(body.outboundTime ?? ""),
    returnDate: String(body.returnDate ?? "") || undefined,
    returnTime: String(body.returnTime ?? "") || undefined,
    returnJourney,
  };

  let result: ReturnType<typeof calculateAuthoritativeWebsiteQuote>;
  const needsVenueSchedule = (address: string, date?: string, time?: string) =>
    !validFareMinute(date + "T" + time) && isPublishedPickupPlace(pricing.eventVenuePickups, address);
  if (needsVenueSchedule(pickupAddress, schedule.outboundDate, schedule.outboundTime) ||
      (returnJourney && needsVenueSchedule(dropoffAddress, schedule.returnDate, schedule.returnTime))) {
    return json({ ok: false, reason: "event_pickup_schedule_required",
      message: "Choose the pickup date and time for your event venue collection to see the fixed fare." }, 422, origin);
  }
  let appliedPositioningChargeGbp = 0;
  let driveChargeReason: Parameters<typeof noteDriveChargeMiss>[2] = null;
  let quoteInput: Parameters<typeof calculateAuthoritativeWebsiteQuote>[0] | undefined;
  let appliedTollAllowance: DublinTollAllowance | undefined;
  let profitabilityApplied = false;

  if (
    isAirportToAirport &&
    addressAirport.ok &&
    addressAirport.context.pickupAirportCode &&
    addressAirport.context.dropoffAirportCode
  ) {
    const a2a = calculateAirportToAirportQuote(
      addressAirport.context.pickupAirportCode,
      addressAirport.context.dropoffAirportCode,
      pickupAddress,
      dropoffAddress,
      resolved.vehicleType,
      returnJourney,
      schedule,
      routeMetrics,
      pricing,
    );
    if (a2a && Number.isFinite(a2a.amount) && a2a.amount >= 1) {
      result = {
        ok: true,
        amount: Math.round(a2a.amount * 100) / 100,
        amountLabel: formatQuote(a2a.amount),
        preserveBfsMinimumPence: Boolean(a2a.preserveBfsMinimumPence),
        currency: "GBP",
        vehicleType: resolved.vehicleType,
        premiumApplied: Boolean(a2a.premiumApplied),
        returnJourney,
        journeyFareGbp:
          typeof a2a.journeyFareGbp === "number"
            ? Math.round(a2a.journeyFareGbp * 100) / 100
            : undefined,
        nightWeekendSurchargeGbp:
          typeof a2a.nightWeekendSurchargeGbp === "number"
            ? Math.round(a2a.nightWeekendSurchargeGbp * 100) / 100
            : undefined,
        airportFixedCostsGbp:
          typeof a2a.airportFixedCostsGbp === "number"
            ? Math.round(a2a.airportFixedCostsGbp * 100) / 100
            : undefined,
        outboundOneWayBeforeAccessGbp: a2a.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp: a2a.returnOneWayBeforeAccessGbp,
        outboundFixedGbp: a2a.outboundFixedGbp,
        returnFixedGbp: a2a.returnFixedGbp,
        source: "website-pricing-engine",
        needsLuggageCapacityConfirmation: needsLuggageCapacityConfirmation(
          passengers,
          suitcases,
        ),
      };
    } else {
      result = {
        ok: false,
        reason: "no_fare",
        message:
          "We could not calculate a fixed online fare for that journey. Please speak to Colin and we will help.",
      };
    }
  } else {
    // Server-resolved coordinates only; browser lat/lng never set a price.
    const positioning = await resolvePositioningChargeGbp({
      settings: pricing.profitability,
      airportTransfer: Boolean(airportCode),
      addressToAddress: !airportCode,
      fromAirport: Boolean(fromAirport),
      pickup: serverPickup,
      dropoff: serverDropoff,
      ...(internals?.comparison ? { measureLeg: measureLegAfresh } : {}),
    });
    appliedPositioningChargeGbp = positioning.chargeGbp;
    driveChargeReason = positioning.reason;
    // Dublin tolls (M1 / Port Tunnel / M50) on address-to-address jobs only.
    appliedTollAllowance = airportCode
      ? undefined
      : resolveDublinTollAllowance({
          pickup: serverPickup ?? (Number.isFinite(pickupLat) && Number.isFinite(pickupLng) ? { lat: pickupLat, lng: pickupLng } : null),
          dropoff: serverDropoff ?? (Number.isFinite(dropoffLat) && Number.isFinite(dropoffLng) ? { lat: dropoffLat, lng: dropoffLng } : null),
          pickupLabel: pickupAddress,
          dropoffLabel: dropoffAddress,
          durationMinutes: routeMetrics.durationMinutes,
          outboundDate: schedule.outboundDate,
          outboundTime: schedule.outboundTime,
          returnJourney,
          returnDate: schedule.returnDate,
          returnTime: schedule.returnTime,
        });
    result = calculateAuthoritativeWebsiteQuote(quoteInput = {
      positioningChargeGbp: positioning.chargeGbp,
      // Server-resolved coordinates only (null when the Worker did not route).
      corridorEndpoints: { pickup: serverPickup, dropoff: serverDropoff },
      tollAllowance: appliedTollAllowance,
      airportCode,
      fromAirport,
      pickupAddress,
      dropoffAddress,
      returnJourney,
      outboundDate: String(body.outboundDate ?? ""),
      outboundTime: String(body.outboundTime ?? ""),
      returnDate: String(body.returnDate ?? "") || undefined,
      returnTime: String(body.returnTime ?? "") || undefined,
      passengers,
      suitcases,
      routeMetrics,
      vehicleType: resolved.vehicleType,
      maxPassengers: resolved.maxPassengers,
      enforceAirportPickupServiceArea: !ownerMode,
      destinationLat: Number.isFinite(dropoffLat) ? dropoffLat : null,
      destinationLng: Number.isFinite(dropoffLng) ? dropoffLng : null,
      pricing,
      ownerMode,
    });
    internals?.onDriveToPickup?.({
      reason: positioning.reason,
      corridorFareUsed: result.ok && (typeof result.corridorSaloonFareGbp === "number" || typeof result.cityCentreSaloonFareGbp === "number"),
    });
  }

  if (result.ok) {
    const protectedFare = await applyProfitabilityProtection({
      postcodeContext: airportCode && !(addressAirport.ok && addressAirport.context.pickupAirportCode && addressAirport.context.dropoffAirportCode)
        ? { address: fromAirport ? dropoffAddress : pickupAddress, airportCode, fromAirport }
        : undefined,
      pricing,
      vehicleType: result.vehicleType,
      routeMetrics,
      pickup: serverRouting
        ? serverPickup
        : Number.isFinite(pickupLat) && Number.isFinite(pickupLng)
          ? { lat: pickupLat, lng: pickupLng }
          : null,
      dropoff: serverRouting
        ? serverDropoff
        : Number.isFinite(dropoffLat) && Number.isFinite(dropoffLng)
          ? { lat: dropoffLat, lng: dropoffLng }
          : null,
      returnJourney,
      dublinAirportJourney:
        isDublinAirportCode(airportCode) ||
        (addressAirport.ok &&
          (isDublinAirportCode(addressAirport.context.pickupAirportCode) ||
            isDublinAirportCode(addressAirport.context.dropoffAirportCode))),
      schedule,
      existing: {
        amountGbp: result.amount,
        journeyFareGbp: result.journeyFareGbp ?? result.amount,
        airportFixedCostsGbp: result.airportFixedCostsGbp ?? 0,
        nightWeekendSurchargeGbp: result.nightWeekendSurchargeGbp ?? 0,
        outboundOneWayBeforeAccessGbp: result.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp: result.returnOneWayBeforeAccessGbp,
        outboundFixedGbp: result.outboundFixedGbp,
        returnFixedGbp: result.returnFixedGbp,
      },
    });
    if (protectedFare.applied) {
      profitabilityApplied = true;
      result = {
        ...result,
        amount: protectedFare.amountGbp,
        amountLabel: formatQuote(protectedFare.amountGbp),
        journeyFareGbp: protectedFare.journeyFareGbp,
        airportFixedCostsGbp: protectedFare.airportFixedCostsGbp,
        nightWeekendSurchargeGbp: protectedFare.nightWeekendSurchargeGbp,
        outboundOneWayBeforeAccessGbp:
          protectedFare.outboundOneWayBeforeAccessGbp ?? result.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp:
          protectedFare.returnOneWayBeforeAccessGbp ?? result.returnOneWayBeforeAccessGbp,
        premiumApplied: protectedFare.nightWeekendSurchargeGbp > 0,
      };
    }
  }

  // Empty Run: cheaper fare when this journey fills a confirmed empty
  // Belfast–Dublin corridor leg in either direction. Owner switch, fail-open.
  let emptyRun: Awaited<ReturnType<typeof evaluateEmptyRunSafely>> = null;
  // Kept with a special price (inside the signed receipt) so payment can re-check it.
  let emptyRunSnapshot: EmptyRunPriceSnapshot | null = null;
  // Airport-to-airport one-ways count too (e.g. Belfast City → Dublin Airport).
  if (result.ok && !ownerMode && !internals?.route) {
    const emptyRunPickup = serverPickup ?? (Number.isFinite(pickupLat) && Number.isFinite(pickupLng) ? { lat: pickupLat, lng: pickupLng } : null);
    const emptyRunDropoff = serverDropoff ?? (Number.isFinite(dropoffLat) && Number.isFinite(dropoffLng) ? { lat: dropoffLat, lng: dropoffLng } : null);
    // Pickup at an airport (incl. airport-to-airport): time is the landing time.
    const emptyRunFromAirport = Boolean(fromAirport) || Boolean(addressAirport.ok && addressAirport.context.pickupAirportCode);
    const emptyRunNormalFare = {
      amountGbp: result.amount,
      journeyFareGbp: result.journeyFareGbp ?? result.amount - (result.airportFixedCostsGbp ?? 0),
      airportFixedCostsGbp: result.airportFixedCostsGbp ?? 0,
      nightWeekendSurchargeGbp: result.nightWeekendSurchargeGbp ?? 0,
    };
    emptyRun = await evaluateEmptyRunSafely({
      store: env?.TRACKING_STORE,
      forceEnabled: emptyRunPreviewForced(env),
      request: {
        pickupLabel: pickupAddress,
        dropoffLabel: dropoffAddress,
        pickup: emptyRunPickup,
        dropoff: emptyRunDropoff,
        airportCode: airportCode ?? null,
        fromAirport: emptyRunFromAirport,
        tripDate: schedule.outboundDate,
        tripTime: schedule.outboundTime,
        durationMinutes: routeMetrics.durationMinutes,
        returnJourney,
        vehicle: result.vehicleType,
      },
      fare: emptyRunNormalFare,
    });
    if (emptyRun?.applied && emptyRun.fare) {
      emptyRunSnapshot = buildEmptyRunPriceSnapshot({
        normalFare: emptyRunNormalFare,
        discountedAmountGbp: emptyRun.fare.amountGbp,
        pickupLabel: pickupAddress,
        dropoffLabel: dropoffAddress,
        pickup: emptyRunPickup,
        dropoff: emptyRunDropoff,
        airportCode: airportCode ?? null,
        fromAirport: emptyRunFromAirport,
        durationMinutes: routeMetrics.durationMinutes,
        vehicle: result.vehicleType,
      });
      result = {
        ...result,
        amount: emptyRun.fare.amountGbp,
        amountLabel: formatQuote(emptyRun.fare.amountGbp),
        journeyFareGbp: emptyRun.fare.journeyFareGbp,
        airportFixedCostsGbp: emptyRun.fare.airportFixedCostsGbp,
        nightWeekendSurchargeGbp: emptyRun.fare.nightWeekendSurchargeGbp,
        outboundOneWayBeforeAccessGbp:
          typeof result.outboundOneWayBeforeAccessGbp === "number"
            ? Math.round((result.outboundOneWayBeforeAccessGbp - (emptyRun.savingGbp ?? 0)) * 100) / 100
            : undefined,
      };
    }
  }

  if (result.ok && !ownerMode) {
    // Derry corridor and fixed postcode fares never include the charge, so nothing is missing from them.
    noteDriveChargeMiss(env, ctx, driveChargeReason, airportCode ? "airport" : "address", () => {
      const fare = (extra: number) => {
        const priced = calculateAuthoritativeWebsiteQuote({ ...quoteInput!, positioningChargeGbp: extra });
        return priced.ok ? priced.amount : null;
      };
      return fare(1) !== fare(0);
    });
  }

  const resolvedCities = (): { pickup: CityEnd | null; dropoff: CityEnd | null } => {
    // An end counts only when the server found it by looking up the address text itself ("geocode").
    // Never a position sent with the request, and never a place id the request supplied: the id's
    // position is real, but that it belongs to this address is the caller's word.
    const ends = resolvedEnds as ResolvedRouteEnds | null;
    const fromItsOwnText = (point: { lat: number; lng: number } | undefined, source: RoutePointSource | null | undefined) =>
      point && source === "geocode" ? point : null;
    return {
      pickup: cityOfResolvedPoint(fromItsOwnText(ends?.pickup, ends?.pickupSource)),
      dropoff: cityOfResolvedPoint(fromItsOwnText(ends?.dropoff, ends?.dropoffSource)),
    };
  };
  if (result.ok && internals?.onResolvedCities) internals.onResolvedCities(resolvedCities());
  if (result.ok) internals?.onOfferFacts?.({ ends: { pickup: serverPickup, dropoff: serverDropoff }, profitProtected: profitabilityApplied });

  if (result.ok && internals?.onTravelInFare) {
    const chargeable = appliedPositioningChargeGbp > 0 && !profitabilityApplied && !emptyRun?.applied && quoteInput;
    const withoutTravel = chargeable ? calculateAuthoritativeWebsiteQuote({ ...quoteInput!, positioningChargeGbp: 0 }) : null;
    internals.onTravelInFare(Boolean(withoutTravel?.ok && withoutTravel.amount < result.amount));
  }

  const miles = Math.round(drivingMilesFromKm(routeMetrics.distanceKm) * 10) / 10;
  const diagnostics = {
    pickupAddress,
    dropoffAddress,
    pickupLat: Number.isFinite(pickupLat) ? pickupLat : null,
    pickupLng: Number.isFinite(pickupLng) ? pickupLng : null,
    dropoffLat: Number.isFinite(dropoffLat) ? dropoffLat : null,
    dropoffLng: Number.isFinite(dropoffLng) ? dropoffLng : null,
    airportCode,
    fromAirport,
    airportCodeSource,
    routeMetricsSource,
    routeReused,
    routeMiles: miles,
    routeDurationMinutes: Math.round(routeMetrics.durationMinutes * 10) / 10,
    distanceKm: Math.round(routeMetrics.distanceKm * 100) / 100,
    workerHost: "reimagined-octo-meme.cgr28.workers.dev",
    stageMs: {
      route: routeReadyAt - stageStartedAt,
      pricing: pricingReadyAt - stageStartedAt,
      fare: 0,
      availability: 0,
      settings: 0,
      total: 0,
    },
  };

  if (!internals?.comparison && !internals?.route) console.log(
    JSON.stringify({
      event: "quote_calculate",
      ok: result.ok,
      reason: result.ok ? undefined : result.reason,
      airportCode,
      fromAirport,
      airportCodeSource,
      routeMetricsSource,
      routeReused,
      returnJourney,
      ownerMode,
      vehicleChoice: resolved.vehicleChoice,
      amount: result.ok ? result.amount : undefined,
      miles,
    }),
  );

  if (!result.ok) {
    const status = result.reason === "vehicle_unavailable" ? 409 : 422;
    return json({ ...result, diagnostics }, status, origin);
  }

  // Older cached clients do not advertise optional-access semantics. Keep their
  // receipt namespace and embedded A2A fixed costs until they naturally reload.
  const legacyQuote = body.quoteProtocol !== "optional-terminal-access-v4";
  if (legacyQuote && isAirportToAirport && addressAirport.ok) {
    const fixed = resolveJourneyAirportFees({...addressAirport.context, returnJourney, legacyNiAccess: true}).totalAppliedGbp;
    result = {...result, amount: Math.round((result.amount - (result.airportFixedCostsGbp ?? 0) + fixed) * 100) / 100, airportFixedCostsGbp: fixed};
    result.amountLabel = `£${result.amount.toFixed(result.amount % 1 ? 2 : 0)}`;
  }

  const quoteBody: Record<string, unknown> = {
    ...result,
    ...(emptyRun?.applied
      ? { emptyRunSavingGbp: emptyRun.savingGbp, emptyRunNormalAmountGbp: emptyRun.normalAmountGbp }
      : {}),
    // What the special price rests on (the standard fare and the customer's own journey), so a
    // stored quote link can be re-checked before payment. The signed receipt carries the same.
    ...(emptyRun?.applied && emptyRunSnapshot ? { emptyRunSnapshot } : {}),
    ...(emptyRun?.offer ? { emptyRunOffer: emptyRun.offer } : {}),
    nightWeekendSurchargeLabel: specialFareLabel(schedule, pricing) ?? nightWeekendSurchargeLabel(pricing, [schedule.outboundDate, schedule.returnDate]),
    nightWeekendSurchargeExplanation: nightWeekendSurchargeExplanation(pricing),
    vehicleChoice: resolved.vehicleChoice,
    diagnostics,
  };
  // This amount is metadata for accurate discount breakdowns; tolls remain folded
  // into the customer's single fare and are never discounted.
  const corridorSaloonFareGbp =
    typeof quoteBody.corridorSaloonFareGbp === "number" ? quoteBody.corridorSaloonFareGbp : null;
  delete quoteBody.corridorSaloonFareGbp;
  const cityCentreSaloonFareGbp =
    typeof quoteBody.cityCentreSaloonFareGbp === "number" ? quoteBody.cityCentreSaloonFareGbp : null;
  delete quoteBody.cityCentreSaloonFareGbp;
  if (ownerMode && body.includeOwnerFareBreakdown === true && result.ok) {
    try {
      quoteBody.ownerFareBreakdown = buildOwnerFareBreakdown({
        pricing,
        vehicleType: result.vehicleType,
        distanceKm: routeMetrics.distanceKm,
        airportCode: airportCode ?? null,
        fromAirport: Boolean(fromAirport),
        airportToAirport: Boolean(isAirportToAirport),
        returnJourney,
        schedule,
        positioningChargeGbp: appliedPositioningChargeGbp,
        tollAllowance: appliedTollAllowance,
        finalAmountGbp: result.amount,
        airportFixedCostsGbp: result.airportFixedCostsGbp,
        profitabilityProtectionApplied: profitabilityApplied,
        corridorSaloonFareGbp,
        cityCentreSaloonFareGbp,
      });
    } catch (error) {
      console.warn(`[owner-fare-breakdown] ${error instanceof Error ? error.message : "failed"}`);
    }
  }

  if (serverRouting && result.ok && !internals?.route) {
    const secret = env?.QUOTE_RECEIPT_SECRET?.trim() ?? "";
    if (!secret) {
      // The fare is already calculated. A missing HMAC key must not hide it.
      // Payment re-quotes on the server when no receipt can be signed.
      console.warn("[quote-receipt] secret_missing; returning the calculated fare without a receipt");
    } else {
      quoteBody.quoteReceipt = await signQuoteReceipt(
      {
        pricingVersion: pricingForRoute.version,
        pickupPlaceId: pickupPlaceId ?? "",
        dropoffPlaceId: dropoffPlaceId ?? "",
        pickupAddress,
        dropoffAddress,
        vehicleType: result.vehicleType,
        passengers,
        suitcases,
        outboundDate: schedule.outboundDate,
        outboundTime: schedule.outboundTime,
        returnJourney,
        returnDate: schedule.returnDate ?? "",
        returnTime: schedule.returnTime ?? "",
        journeyFareGbp: result.journeyFareGbp ?? result.amount,
        airportFixedCostsGbp: result.airportFixedCostsGbp ?? 0,
        nightWeekendSurchargeGbp: result.nightWeekendSurchargeGbp ?? 0,
        transferAmountGbp: result.amount,
        preserveBfsMinimumPence: Boolean(result.preserveBfsMinimumPence),
        distanceKm: routeMetrics.distanceKm,
        durationMinutes: routeMetrics.durationMinutes,
        // Only signed after the server placed both ends itself and found them on the island (#1451).
        serviceAreaChecked: true,
        // A special price carries what payment needs to check it is still available.
        ...(emptyRun?.applied && emptyRunSnapshot ? { emptyRun: emptyRunSnapshot } : {}),
      },
        secret,
        Date.now(),
        legacyQuote ? LEGACY_QUOTE_RECEIPT_FORMAT : QUOTE_RECEIPT_FORMAT,
      );
    }
  }

  const fareReadyAt = Date.now();
  if (env?.TRACKING_STORE) {
    const settings = await settingsPromise;
    const settingsReadyAt = Date.now();
    diagnostics.stageMs = {
      route: routeReadyAt - stageStartedAt,
      pricing: pricingReadyAt - stageStartedAt,
      fare: fareReadyAt - stageStartedAt,
      availability: 0,
      settings: settingsReadyAt - stageStartedAt,
      total: settingsReadyAt - stageStartedAt,
    };
    if (settings) {
      quoteBody.minimumBookingNoticeHours = settings.minimumBookingNoticeHours;
      quoteBody.minibusMinimumBookingNoticeHours = settings.minibusMinimumBookingNoticeHours;
      if (!ownerMode) {
        quoteBody.depositCash = publicDepositCashOffer(result.amount, settings.depositCash);
      }
      const quoteResource = availabilityResourceForVehicle(resolved.vehicleType);
      const quoteAvailability = evaluateOwnerNoAvailability(
        {
          tripDate: String(body.outboundDate ?? schedule.outboundDate ?? ""),
          tripTime: String(body.outboundTime ?? schedule.outboundTime ?? ""),
          returnJourney,
          returnDate: String(body.returnDate ?? schedule.returnDate ?? ""),
          returnTime: String(body.returnTime ?? schedule.returnTime ?? ""),
          routeDurationMinutes: routeMetrics.durationMinutes,
          vehicle: resolved.vehicleType,
        },
        filterUnavailablePeriodsForResource(settings.unavailablePeriods, quoteResource),
      );
      quoteBody.ownerAvailability =
        quoteAvailability.blocked && quoteResource === "minibus"
          ? { ...quoteAvailability, customerMessage: MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE }
          : quoteAvailability.blocked && quoteResource === "executive"
            ? { ...quoteAvailability, customerMessage: EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE }
            : quoteAvailability;
    }
  }

  if (!quoteBody.depositCash && !ownerMode) {
    quoteBody.depositCash = publicDepositCashOffer(result.amount, defaultDepositCashSettings());
  }

  // Website quote screen (#1405): the quote page asks for it. Only beside an ordinary fare that the server
  // routed and signed itself, on a day the owner has not closed. Nothing is added while his switch is off.
  if (
    body.includeFareComparison === true && !ownerMode && !internals && !legacyQuote &&
    typeof quoteBody.quoteReceipt === "string" && routeMetricsSource === "worker" && !emptyRun?.applied &&
    (quoteBody.ownerAvailability as { blocked?: boolean } | undefined)?.blocked !== true
  ) {
    // The fare's own expiry, read back from the receipt just signed.
    const signed = await verifyQuoteReceipt(quoteBody.quoteReceipt, env?.QUOTE_RECEIPT_SECRET?.trim() ?? "", Date.now());
    const comparison = signed.ok && await websiteFareComparison(env?.TRACKING_STORE, {
      receiptExp: signed.claims.exp,
      pricing: pricingForRoute,
      quote: quoteBody as WebsiteQuoteFacts["quote"],
      journey: {
        pickupAddress, dropoffAddress, passengers, suitcases, returnJourney,
        outboundDate: schedule.outboundDate, outboundTime: schedule.outboundTime,
        returnDate: schedule.returnDate, returnTime: schedule.returnTime,
      },
      airports: {
        airportCode, fromAirport: Boolean(fromAirport), isAirportToAirport: Boolean(isAirportToAirport),
        pickupAirportCode: addressAirport.ok ? addressAirport.context.pickupAirportCode : null,
        dropoffAirportCode: addressAirport.ok ? addressAirport.context.dropoffAirportCode : null,
      },
      cities: resolvedCities(),
    });
    if (comparison) quoteBody.fareComparison = comparison;
  }

  // The 10% saved-quote offer (#1407): figures for the quote page to show, beside an ordinary one-way fare
  // that the server routed and signed itself. Nothing is added while the owner's switch is off.
  if (
    body.includeSavedQuoteOffer === true && !ownerMode && !internals && !legacyQuote &&
    typeof quoteBody.quoteReceipt === "string" && routeMetricsSource === "worker" && !emptyRun?.applied &&
    !profitabilityApplied && (quoteBody.ownerAvailability as { blocked?: boolean } | undefined)?.blocked !== true
  ) {
    const offer = await websiteQuoteOffer(env as Parameters<typeof websiteQuoteOffer>[0], {
      pricing: pricingForRoute,
      quote: quoteBody as WebsiteQuoteFacts["quote"],
      journey: {
        pickupAddress, dropoffAddress, passengers, suitcases, returnJourney,
        outboundDate: schedule.outboundDate, outboundTime: schedule.outboundTime,
        returnDate: schedule.returnDate, returnTime: schedule.returnTime,
      },
      airports: {
        airportCode, fromAirport: Boolean(fromAirport), isAirportToAirport: Boolean(isAirportToAirport),
        pickupAirportCode: addressAirport.ok ? addressAirport.context.pickupAirportCode : null,
        dropoffAirportCode: addressAirport.ok ? addressAirport.context.dropoffAirportCode : null,
      },
      ends: { pickup: serverPickup, dropoff: serverDropoff },
      noticeHours: Number(quoteBody.minimumBookingNoticeHours ?? 24),
    });
    if (offer) quoteBody.savedQuoteOffer = offer;
  }

  if (env?.TRACKING_STORE && !internals?.comparison && !internals?.route) {
    const outboundDate = String(body.outboundDate ?? schedule.outboundDate ?? "");
    const outboundTime = String(body.outboundTime ?? schedule.outboundTime ?? "");
    void recordQuoteShadowSafely({
      store: env.TRACKING_STORE,
      requested: {
        pickupLabel: pickupAddress,
        dropoffLabel: dropoffAddress,
        tripDate: outboundDate,
        tripTime: outboundTime,
        vehicle: resolved.vehicleType,
        airportCode,
        isFromAirport: fromAirport,
        durationMinutes: routeMetrics.durationMinutes,
      },
      liveQuoted: true,
      liveAmountGbp: result.amount,
    });
  }

  return json(quoteBody, 200, origin);
}

/**
 * POST /quote/availability — customer Smart Availability preflight.
 * Uses the same enforceCustomerSmartAvailabilityGate as /payments.
 * Never returns owner reason codes or diagnostics.
 */
export async function handleQuoteAvailabilityRequest(
  request: Request,
  origin: string | null,
  env?: {
    TRACKING_STORE?: KVNamespace;
    CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE?: string;
  } & import("./booking-reservations-wiring").ReservationsEnv,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const booking = {
      pickupLabel: String(body.pickupLabel ?? body.pickupAddress ?? ""),
      dropoffLabel: String(body.dropoffLabel ?? body.dropoffAddress ?? ""),
      tripDate: String(body.tripDate ?? body.outboundDate ?? ""),
      tripTime: String(body.tripTime ?? body.outboundTime ?? ""),
      returnJourney: body.returnJourney === true,
      returnDate: String(body.returnDate ?? ""),
      returnTime: String(body.returnTime ?? ""),
      vehicle: body.vehicle == null ? null : String(body.vehicle),
      airportCode: body.airportCode == null ? null : String(body.airportCode),
      isFromAirport: body.isFromAirport === true,
      journeyDuration: body.journeyDuration == null ? null : String(body.journeyDuration),
      routeDurationMinutes:
        typeof body.routeDurationMinutes === "number"
          ? body.routeDurationMinutes
          : typeof body.durationMinutes === "number"
            ? body.durationMinutes
            : null,
      pickupLat: typeof body.pickupLat === "number" ? body.pickupLat : null,
      pickupLng: typeof body.pickupLng === "number" ? body.pickupLng : null,
      dropoffLat: typeof body.dropoffLat === "number" ? body.dropoffLat : null,
      dropoffLng: typeof body.dropoffLng === "number" ? body.dropoffLng : null,
      isRefundTest: body.isRefundTest === true,
    };
  if (body.findVerifiedNextTime === true) {
    const next = await findVerifiedLaterPickup({ store: env?.TRACKING_STORE, env, booking,
      leg: body.nextTimeLeg === "return" ? "return" : "outbound" });
    return json({ ok: true, next }, 200, origin);
  }
  const availabilityGate = await enforceCustomerSmartAvailabilityGate({
    store: env?.TRACKING_STORE, positioningEnv: env, nextTimeFrom: env, origin,
    previewRequested: customerSmartAvailabilityPreviewRequested(request),
    previewWorkerEnforce: env?.CUSTOMER_SMART_AVAILABILITY_PREVIEW_ENFORCE === "1", booking,
  });

  const settings = env?.TRACKING_STORE
    ? await getBookingSettings(env.TRACKING_STORE)
    : null;
  const noticeHours = settings?.minimumBookingNoticeHours ?? MINIMUM_BOOKING_NOTICE_HOURS;
  const minibusNoticeHours =
    settings?.minibusMinimumBookingNoticeHours ?? DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS;
  const requestedVehicle = body.vehicle == null ? null : String(body.vehicle);
  const quoteResource = availabilityResourceForVehicle(requestedVehicle);
  const ownerAvailability = settings
    ? evaluateOwnerNoAvailability(
        {
          tripDate: String(body.tripDate ?? body.outboundDate ?? ""),
          tripTime: String(body.tripTime ?? body.outboundTime ?? ""),
          returnJourney: body.returnJourney === true,
          returnDate: String(body.returnDate ?? ""),
          returnTime: String(body.returnTime ?? ""),
          routeDurationMinutes:
            typeof body.routeDurationMinutes === "number"
              ? body.routeDurationMinutes
              : typeof body.durationMinutes === "number"
                ? body.durationMinutes
                : null,
          journeyDuration: body.journeyDuration == null ? null : String(body.journeyDuration),
          vehicle: requestedVehicle,
        },
        filterUnavailablePeriodsForResource(settings.unavailablePeriods, quoteResource),
      )
    : emptyPublicOwnerAvailability();
  const publicOwnerAvailability =
    ownerAvailability.blocked && quoteResource === "minibus"
      ? { ...ownerAvailability, customerMessage: MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE }
      : ownerAvailability.blocked && quoteResource === "executive"
        ? { ...ownerAvailability, customerMessage: EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE }
        : ownerAvailability;

  return json(
    {
      ok: true,
      ...toPublicCustomerSmartAvailability(availabilityGate),
      minimumBookingNoticeHours: noticeHours,
      minibusMinimumBookingNoticeHours: minibusNoticeHours,
      ownerAvailability: publicOwnerAvailability,
    },
    200,
    origin,
  );
}
