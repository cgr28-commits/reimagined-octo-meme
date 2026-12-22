/**
 * Quick Quote Worker APIs — owner create + public lookup.
 * Website fares always from the public quote tool's own calculation (never from client amount).
 * Owner-manual fares use an authenticated transfer amount stored in KV; browsers never alter it.
 * Discretionary discounts are applied AFTER the transfer fare and stored separately.
 */

import { eventFareShareLabel } from "../shared/event-fare-share";
import { parseClientRouteMetrics } from "./parse-route-metrics";
import { corsHeaders } from "../shared/google-places";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import {
  QUICK_QUOTE_CREATE_RATE_LIMIT,
  applyQuickQuoteManualDiscount,
  assertQuickQuoteTransferFareFloor,
  buildQuickQuoteCustomerUrl,
  buildQuickQuoteWhatsAppReply,
  cleanQuickQuoteEventName,
  formatQuickQuoteAmount,
  isQuickQuoteExpired,
  normalizeQuickQuoteId,
  parseQuickQuoteDiscountType,
  parseQuickQuoteManualTransferFare,
  parseQuickQuotePriceSource,
  parseQuickQuoteVehicleChoice,
  quickQuoteAmountsEqual,
  quickQuoteCalculatedAmount,
  quickQuoteLockedFields,
  quickQuoteMaxPassengersForVehicle,
  quickQuoteTransferFareGbp,
  resolveQuickQuoteTtlSeconds,
  toQuickQuotePublicSummary,
  type QuickQuoteAirportCode,
  type QuickQuoteDiscountType,
  type QuickQuoteJourney,
  type QuickQuotePriceSource,
  type QuickQuoteRecord,
  type QuickQuoteVehicleChoice,
} from "../shared/quick-quote";
import {
  ESTATE_VEHICLE,
  MINIBUS_VEHICLE,
  selectVehicleForParty,
} from "../../../src/lib/vehicle-selection";
import type { VehicleType } from "../../../src/lib/data";
import { ownerAuthorized } from "./driver-auth";
import {
  consumeQuickQuoteCreateQuota,
  createQuickQuoteRecord,
  getQuickQuote,
  listRecentOwnerQuickQuotes,
  rememberOwnerQuickQuote,
  saveQuickQuote,
} from "./quick-quote-store";
import { QUOTE_LOCKED_CODE, QUOTE_LOCK_MESSAGE, QUOTE_SCHEDULE_FIELDS, changesLockedSchedule, type QuoteScheduleValues } from "../shared/quote-lock";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { expireStripeCheckoutSession, isStripeCheckoutId, retrieveStripeCheckoutSession } from "../shared/stripe-payments";
import { tripSurchargeRate } from "../../../src/lib/point-to-point-premium";
import { resolveAirportTransferIntent } from "../shared/airport-transfer-intent";
import {
  composeFareWithExpressDropOff,
  resolveExpressDropOff,
  toExpressDropOffPersistedFields,
} from "../shared/express-drop-off";
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import {
  ownerPricingEngineOptions,
  type OwnerPricingSettings,
} from "../shared/owner-pricing-config";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { roundCustomerPayableGbp, roundGbp } from "../shared/gbp";
import { postcodeFareHasPence } from "../shared/postcode-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { isTerminalAccessAlwaysIncluded } from "../shared/terminal-access-config";
import {
  normalizeEmptyRunPriceSnapshot,
  type EmptyRunLegDirection,
  type EmptyRunPriceSnapshot,
} from "../shared/empty-run-record";
import { emptyRunPreviewForced, recheckEmptyRunPrice } from "./empty-run-handlers";

/**
 * Whole-pound vehicle fare, as the public quote tool charges it (after any discount).
 * The discount shown is whatever the rounding leaves between the two figures.
 */
export function toWholePoundFare(
  d: ReturnType<typeof applyQuickQuoteManualDiscount>,
): ReturnType<typeof applyQuickQuoteManualDiscount> {
  const calculatedFare = roundCustomerPayableGbp(d.calculatedFare);
  const customerFare = roundCustomerPayableGbp(d.customerFare);
  return {
    ...d,
    calculatedFare,
    customerFare,
    discountAmount: d.discountType === "none" ? 0 : roundGbp(calculatedFare - customerFare),
  };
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

function siteOrigin(env: { SITE_ORIGIN?: string }): string {
  return (env.SITE_ORIGIN?.trim() || "https://www.myairporttaxini.co.uk").replace(/\/$/, "");
}

function parseAirport(value: unknown): QuickQuoteAirportCode | null {
  const code = String(value ?? "").trim().toUpperCase();
  if (code === "BFS" || code === "BHD" || code === "DUB") return code;
  return null;
}

function resolveVehicle(
  choice: QuickQuoteVehicleChoice,
  passengers: number,
  suitcases: number,
): VehicleType {
  if (choice === "Minibus") return MINIBUS_VEHICLE;
  if (choice === "Estate") return ESTATE_VEHICLE;
  return selectVehicleForParty(passengers, Math.max(0, suitcases));
}

function parseJourney(
  body: Record<string, unknown>,
): (QuickQuoteJourney & { vehicleChoice: QuickQuoteVehicleChoice }) | { error: string } {
  let returnJourney: boolean;
  if (typeof body.returnJourney === "boolean") {
    returnJourney = body.returnJourney;
  } else if (body.journeyMode === "one-way") {
    returnJourney = false;
  } else if (body.journeyMode === "return") {
    returnJourney = true;
  } else {
    return { error: "Journey mode (One Way or Return) is required." };
  }
  if (body.passengers == null || body.suitcases == null) {
    return { error: "Passenger and suitcase selections are required." };
  }
  const passengers = Math.floor(Number(body.passengers));
  const suitcases = Math.floor(Number(body.suitcases));
  const outboundDate = String(body.outboundDate ?? "").trim();
  const outboundTime = String(body.outboundTime ?? "").trim();
  const returnDate = String(body.returnDate ?? "").trim();
  const returnTime = String(body.returnTime ?? "").trim();
  const pickupAddress = String(body.pickupAddress ?? "").trim();
  const dropoffAddress = String(body.dropoffAddress ?? "").trim();
  const inferred = resolveAirportTransferIntent({
    airportCode: body.airportCode == null ? null : String(body.airportCode),
    fromAirport: typeof body.fromAirport === "boolean" ? body.fromAirport : null,
    pickupAddress,
    dropoffAddress,
  });
  const airportCode =
    parseAirport(inferred?.airportCode) ?? parseAirport(body.airportCode);
  const fromAirport = inferred?.fromAirport ?? body.fromAirport === true;
  const vehicleChoice = parseQuickQuoteVehicleChoice(
    body.vehicleChoice ?? body.vehiclePreference ?? body.vehicleType,
  );
  const maxPax = quickQuoteMaxPassengersForVehicle(vehicleChoice);

  if (!pickupAddress) return { error: "Pickup address is required." };
  if (!dropoffAddress) return { error: "Destination address is required." };
  if (returnJourney && ((returnDate && !returnTime) || (!returnDate && returnTime))) {
    return { error: "Return journeys need both return date and return time, or leave both blank." };
  }
  if (!Number.isFinite(passengers) || passengers < 1) {
    return { error: "Passenger count is required." };
  }
  if (passengers > maxPax) {
    return {
      error:
        vehicleChoice === "Minibus"
          ? `Minibus Quick Quotes are limited to ${maxPax} passengers.`
          : `${vehicleChoice} Quick Quotes are limited to ${maxPax} passengers. Switch to Minibus for larger parties.`,
    };
  }
  if (!Number.isFinite(suitcases) || suitcases < 0) {
    return { error: "Luggage count is required." };
  }

  const metrics = parseClientRouteMetrics(body.routeMetrics);
  const diaryRoute: NonNullable<QuickQuoteJourney["diaryRoute"]> = {};
  for (const end of ["pickup", "dropoff"] as const) {
    const lat = body[`${end}Lat`];
    const lng = body[`${end}Lng`];
    if (typeof lat === "number" && Math.abs(lat) <= 90 && typeof lng === "number" && Math.abs(lng) <= 180) {
      diaryRoute[`${end}Lat`] = lat;
      diaryRoute[`${end}Lng`] = lng;
    }
  }
  if (metrics) {
    diaryRoute.routeDurationMinutes = metrics.durationMinutes;
    diaryRoute.routeDistanceKm = metrics.distanceKm;
  }
  return {
    ...(Object.keys(diaryRoute).length ? { diaryRoute } : {}),
    pickupAddress,
    dropoffAddress,
    airportCode,
    fromAirport,
    returnJourney,
    outboundDate,
    outboundTime,
    ...(returnJourney ? { returnDate, returnTime } : {}),
    passengers,
    suitcases,
    childSeatRequired: body.childSeatRequired === true,
    flightNumber: String(body.flightNumber ?? "").trim() || undefined,
    returnFlightNumber: String(body.returnFlightNumber ?? "").trim() || undefined,
    ...(cleanQuickQuoteEventName(body.eventName) ? { eventName: cleanQuickQuoteEventName(body.eventName) } : {}),
    ...(body.eventTransfer === true ? { eventTransfer: true } : {}),
    vehicleChoice,
  };
}

function parseDiscount(body: Record<string, unknown>): {
  discountType: QuickQuoteDiscountType;
  discountValue: number;
} {
  const discountType = parseQuickQuoteDiscountType(body.discountType);
  const discountValue = Number(body.discountValue ?? body.discountAmount ?? 0);
  return {
    discountType,
    discountValue: Number.isFinite(discountValue) ? discountValue : 0,
  };
}

export type PricedQuickQuoteResult =
  | {
      ok: true;
      record: QuickQuoteRecord;
      bookingUrl: string;
      whatsappReply: string;
      vehicleChoice: QuickQuoteVehicleChoice;
      expressFields: ReturnType<typeof toExpressDropOffPersistedFields>;
    }
  | { ok: false; status: number; error: string; reason?: string };

type QuickQuotePricing = {
  journey: QuickQuoteJourney & { vehicleChoice: QuickQuoteVehicleChoice };
  vehicleTypeLabel: string | undefined;
  pricingSource: QuickQuotePriceSource;
  discounted: ReturnType<typeof applyQuickQuoteManualDiscount>;
  expressFields: ReturnType<typeof toExpressDropOffPersistedFields>;
  composed: ReturnType<typeof composeFareWithExpressDropOff>;
  ttlSeconds: number | null;
  /** Set when the engine price is an Empty Run special price (kept on the stored quote). */
  emptyRunSnapshot: EmptyRunPriceSnapshot | null;
  /** Owner switch "Always include Belfast airport access charges" was on when priced. */
  terminalAccessAlwaysIncluded: boolean;
  /** Dashboard Terminal Access amounts used for this quote (stored on it). */
  terminalAccessFeesGbp: { bfsGbp: number; bhdGbp: number };
};

/**
 * Price a journey and store it as an opaque Quick Quote booking link.
 * Shared by the owner Quick Quote tool and the WhatsApp quote assistant.
 * Callers handle auth and rate limits.
 */
export async function createPricedQuickQuote(
  body: Record<string, unknown>,
  env: {
    TRACKING_STORE: KVNamespace;
    SITE_ORIGIN?: string;
    GOOGLE_PLACES_API_KEY?: string;
  } & NonNullable<MainQuoteEnv>,
  meta: {
    createdByOwner: boolean;
    /** Owner's own request: its credentials are forwarded so owner-only vehicles price as in the owner tools. */
    request?: Request;
  },
): Promise<PricedQuickQuoteResult> {
  const priced = await priceQuickQuoteBody(body, env, meta);
  if (!priced.ok) return priced;
  const { journey, vehicleTypeLabel, pricingSource, discounted, expressFields, composed, ttlSeconds, emptyRunSnapshot,
    terminalAccessAlwaysIncluded, terminalAccessFeesGbp } = priced.pricing;

  const record = await createQuickQuoteRecord(env.TRACKING_STORE, {
    // A special price is re-checked against the live diary before it is shown again or charged.
    ...(emptyRunSnapshot ? { emptyRun: emptyRunSnapshot } : {}),
    journey: {
      ...journey,
      vehicleType: vehicleTypeLabel,
      vehicleChoice: journey.vehicleChoice,
      expressDropOffSelected: expressFields.expressDropOffSelected,
      expressDropOffFee: expressFields.expressDropOffFee,
      expressDropOffAirport: expressFields.expressDropOffAirport,
      // Locks the "included" terms the customer was quoted: the booking page and checkout keep it.
      ...(terminalAccessAlwaysIncluded && expressFields.expressDropOffSelected ? { terminalAccessIncluded: true } : {}),
      terminalAccessFeesGbp,
    },
    quotedAmount: composed.totalGbp,
    quotedAmountLabel: formatQuickQuoteAmount(composed.totalGbp),
    calculatedAmount: discounted.calculatedFare,
    calculatedAmountLabel: formatQuickQuoteAmount(discounted.calculatedFare),
    discountType: discounted.discountType,
    discountValue: discounted.discountValue,
    discountAmount: discounted.discountAmount,
    pricingSource,
    createdByOwner: meta.createdByOwner,
    ttlSeconds,
  });

  const bookingUrl = buildQuickQuoteCustomerUrl(record.id, siteOrigin(env));
  // A short hold (e.g. 2 hours) is spelt out, so the customer knows to pay in time.
  const shortHold = record.expiresAt != null && Date.parse(record.expiresAt) - Date.now() <= 12 * 60 * 60 * 1000;
  const whatsappReply = buildQuickQuoteWhatsAppReply({
    journey: record.journey,
    amountLabel: record.quotedAmountLabel,
    fareShare: eventFareShareLabel(record.quotedAmount, record.journey),
    bookingUrl,
    eventName: record.journey.eventName,
    heldUntil: shortHold ? record.expiresAt : null,
  });

  return {
    ok: true,
    record,
    bookingUrl,
    whatsappReply,
    vehicleChoice: journey.vehicleChoice,
    expressFields,
  };
}

/** Pricing only (no storage) — the same calculation createPricedQuickQuote stores. */
async function priceQuickQuoteBody(
  body: Record<string, unknown>,
  env: {
    TRACKING_STORE: KVNamespace;
    SITE_ORIGIN?: string;
    GOOGLE_PLACES_API_KEY?: string;
  } & NonNullable<MainQuoteEnv>,
  meta: {
    createdByOwner: boolean;
    /** Owner's own request: its credentials are forwarded so owner-only vehicles price as in the owner tools. */
    request?: Request;
  },
): Promise<{ ok: true; pricing: QuickQuotePricing } | { ok: false; status: number; error: string; reason?: string }> {
  const journey = parseJourney(body);
  if ("error" in journey) {
    return { ok: false, status: 400, error: journey.error };
  }

  const pricingSource: QuickQuotePriceSource = parseQuickQuotePriceSource(
    body.priceSource ?? body.pricingSource,
  );
  const { discountType, discountValue } = parseDiscount(body);

  let transferFareBeforeDiscount: number;
  let vehicleTypeLabel: string | undefined = journey.vehicleType;
  let executivePayableIncludesAccess = false;
  /** Priced by the public quote tool: charge whole pounds like it does. Owner-typed prices stay exact. */
  let wholePoundLikeQuoteTool = false;
  let emptyRunSnapshot: EmptyRunPriceSnapshot | null = null;
  // Live owner settings (website pricing, and the Belfast airport access switch for every quote).
  const ownerPricing = await loadOwnerPricingOrDefault(env);
  const terminalAccessAlwaysIncluded = isTerminalAccessAlwaysIncluded(ownerPricing.terminalAccess);

  if (pricingSource === "owner-manual") {
    const manual = parseQuickQuoteManualTransferFare(
      body.manualTransferFare ?? body.manualAmount ?? body.transferFareGbp,
    );
    if (!manual.ok) {
      return { ok: false, status: 400, error: manual.message };
    }
    transferFareBeforeDiscount = manual.amount;
    vehicleTypeLabel =
      journey.vehicleChoice === "Minibus"
        ? "Minibus (partner / on request)"
        : resolveVehicle(journey.vehicleChoice, journey.passengers, journey.suitcases);
  } else {
    // Same calculation as the public quote tool (live owner settings, route,
    // surcharges, drive-to-pickup charge). Only addresses/place IDs are sent.
    const quote = await priceWithMainQuoteTool(
      mainQuoteRequestBody({
        pickupAddress: journey.pickupAddress,
        dropoffAddress: journey.dropoffAddress,
        pickupPlaceId: typeof body.pickupPlaceId === "string" ? body.pickupPlaceId : null,
        dropoffPlaceId: typeof body.dropoffPlaceId === "string" ? body.dropoffPlaceId : null,
        airportCode: journey.airportCode ?? null,
        fromAirport: journey.fromAirport,
        returnJourney: journey.returnJourney,
        outboundDate: journey.outboundDate,
        outboundTime: journey.outboundTime,
        returnDate: journey.returnDate,
        returnTime: journey.returnTime,
        passengers: journey.passengers,
        suitcases: journey.suitcases,
        // Same vehicle the Quick Quote tool always chose (Saloon → best-fit car,
        // e.g. Estate for 3 passengers with 3 cases; Minibus stays owner-only).
        ...(journey.vehicleChoice === "Minibus"
          ? { vehicleChoice: "Minibus" }
          : { vehicleType: resolveVehicle(journey.vehicleChoice, journey.passengers, journey.suitcases) }),
      }),
      env,
      meta.request ? { forwardAuthFrom: meta.request } : {},
    );
    if (!quote.ok) {
      return { ok: false, status: 422, error: quote.message, reason: quote.reason };
    }
    transferFareBeforeDiscount = quote.amount;
    vehicleTypeLabel = quote.vehicleType;
    // The engine says when its price is an Empty Run special price, and what it rests on.
    emptyRunSnapshot = normalizeEmptyRunPriceSnapshot(quote.payload.emptyRunSnapshot);
    // Same exception as the quote card and booking check: fixed postcode fares / the BFS
    // minimum that deliberately carry pence are charged to the penny.
    wholePoundLikeQuoteTool = !(
      Boolean(quote.preserveBfsMinimumPence) ||
      postcodeFareHasPence({
        enabled: ownerPricing.saloonFormula?.enabled === true ? false : ownerPricing.postcodePricingEnabled,
        rules: ownerPricing.postcodeRules,
        context: {
          address: journey.fromAirport ? journey.dropoffAddress : journey.pickupAddress,
          airportCode: journey.airportCode ?? "",
          fromAirport: Boolean(journey.fromAirport),
        },
        vehicle: quote.vehicleType,
        estateSupplement: ownerPricing.estate.upliftGbp,
        returnJourney: quote.returnJourney,
      })
    );
    if (isExecutiveVehicle(quote.vehicleType)) {
      const options = ownerPricingEngineOptions(ownerPricing);
      const express = resolveExpressDropOff({
        airportCode: journey.airportCode,
        fromAirport: journey.fromAirport,
        returnJourney: journey.returnJourney,
        feesGbp: ownerPricing.terminalAccess,
        selected: true,
        outboundSelected: true,
        returnSelected: true,
      });
      const access = quoteAirportAccessCharges({
        expressLegs: express.legs,
        airportCode: journey.airportCode,
        fromAirport: journey.fromAirport,
        returnJourney: journey.returnJourney,
        fees: ownerPricing.meetGreet,
        terminalAccessFees: ownerPricing.terminalAccess,
        meetGreetIncluded: true,
      });
      transferFareBeforeDiscount = composeWebsiteFareBreakdown({
        journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
        airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
        nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
        airportAccessChargeGbp: access.airportAccessChargeGbp,
        outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
        returnAirportAccessChargeGbp: access.returnAirportAccessChargeGbp,
        returnJourney: quote.returnJourney,
        businessClassMinimumFareGbp: options.executiveMinimumFareGbp,
        outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
        returnDiscountRate: options.returnDiscountRate,
      }).finalAmountPayableGbp;
      executivePayableIncludesAccess = true;
    }
  }

  const exactDiscounted = applyQuickQuoteManualDiscount(
    transferFareBeforeDiscount,
    discountType,
    discountValue,
  );
  const discounted = wholePoundLikeQuoteTool ? toWholePoundFare(exactDiscounted) : exactDiscounted;
  const floor = assertQuickQuoteTransferFareFloor(discounted.customerFare);
  if (!floor.ok) {
    return { ok: false, status: 400, error: floor.message };
  }

  let ttlSeconds: number | null;
  try {
    ttlSeconds = resolveQuickQuoteTtlSeconds({
      validityMode: body.validityMode,
      validityDays: body.validityDays,
      ttlSeconds: body.ttlSeconds,
    });
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: err instanceof Error ? err.message : "Invalid quote validity.",
    };
  }

  // Business Class already includes terminal access in its fare, so the switch never adds it there.
  const accessAlwaysAdded = terminalAccessAlwaysIncluded && !executivePayableIncludesAccess;
  const expressSelection = resolveExpressDropOff({
    airportCode: journey.airportCode,
    fromAirport: journey.fromAirport,
    returnJourney: journey.returnJourney,
    // Owner switch on: the Belfast access charge is always part of the fare (no free-area choice).
    selected: accessAlwaysAdded || body.expressDropOffSelected !== false,
    // Dashboard amounts, never the built-in £5 / £4 (owner, 19 Dec 2026).
    feesGbp: ownerPricing.terminalAccess,
  });
  const expressFields = toExpressDropOffPersistedFields(expressSelection);
  const composed = composeFareWithExpressDropOff({
    transferFareGbp: discounted.customerFare,
    expressDropOffFeeGbp: executivePayableIncludesAccess ? 0 : expressFields.expressDropOffFee,
  });

  return {
    ok: true,
    pricing: { journey, vehicleTypeLabel, pricingSource, discounted, expressFields, composed, ttlSeconds, emptyRunSnapshot,
      terminalAccessAlwaysIncluded: accessAlwaysAdded,
      terminalAccessFeesGbp: { bfsGbp: ownerPricing.terminalAccess.bfsGbp, bhdGbp: ownerPricing.terminalAccess.bhdGbp } },
  };
}

/** POST /owner/quick-quotes — create opaque booking link (owner auth). */
export async function handleOwnerCreateQuickQuote(
  request: Request,
  env: {
    TRACKING_STORE?: KVNamespace;
    OWNER_ACCESS_KEY?: string;
    DRIVER_ACCESS_KEY?: string;
    SITE_ORIGIN?: string;
    GOOGLE_PLACES_API_KEY?: string;
  },
  origin: string | null,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return json({ error: "Unauthorized" }, 401, origin);
  }
  if (!env.TRACKING_STORE) {
    return json({ error: "Quote store is not configured" }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400, origin);
  }

  const parsedJourney = parseJourney(body);
  if ("error" in parsedJourney) {
    return json({ error: parsedJourney.error }, 400, origin);
  }

  const ownerMaterial =
    request.headers.get("X-Owner-Key")?.trim() ||
    new URL(request.url).searchParams.get("key")?.trim() ||
    "owner";
  const quota = await consumeQuickQuoteCreateQuota(
    env.TRACKING_STORE,
    ownerMaterial,
    QUICK_QUOTE_CREATE_RATE_LIMIT,
  );
  if (quota === "limited") {
    return json(
      { error: "Quick Quote rate limit reached. Try again in an hour." },
      429,
      origin,
    );
  }

  const priced = await createPricedQuickQuote(
    body,
    { ...env, TRACKING_STORE: env.TRACKING_STORE },
    { createdByOwner: true, request },
  );
  if (!priced.ok) {
    return json(
      priced.reason ? { error: priced.error, reason: priced.reason } : { error: priced.error },
      priced.status,
      origin,
    );
  }
  const { record, bookingUrl, whatsappReply, vehicleChoice, expressFields } = priced;
  // So the owner can find it again to amend or cancel. The quote itself is already saved and valid.
  await rememberOwnerQuickQuote(env.TRACKING_STORE, record.id).catch(() => undefined);

  console.log(
    JSON.stringify({
      event: "quick_quote_created",
      idSuffix: record.id.slice(-6),
      pricingSource: record.pricingSource,
      calculatedAmount: record.calculatedAmount,
      quotedAmount: record.quotedAmount,
      discountType: record.discountType,
      discountAmount: record.discountAmount,
      expiresAt: record.expiresAt,
      vehicleChoice,
      returnJourney: record.journey.returnJourney,
      airportCode: record.journey.airportCode ?? null,
      expressDropOffSelected: expressFields.expressDropOffSelected,
      expressDropOffFee: expressFields.expressDropOffFee,
      expressDropOffAirport: expressFields.expressDropOffAirport,
    }),
  );

  return json(
    {
      ok: true,
      quote: {
        ...toQuickQuotePublicSummary(record),
        calculatedAmount: record.calculatedAmount,
        calculatedAmountLabel: record.calculatedAmountLabel,
        discountType: record.discountType,
        discountValue: record.discountValue,
        discountAmount: record.discountAmount,
      },
      bookingUrl,
      whatsappReply,
    },
    200,
    origin,
  );
}

/** GET /quick-quotes/by-id?id= — public customer lookup (no secrets). */
export async function handlePublicQuickQuoteLookup(
  request: Request,
  env: { TRACKING_STORE?: KVNamespace; SITE_ORIGIN?: string; GOOGLE_PLACES_API_KEY?: string } & NonNullable<MainQuoteEnv>,
  origin: string | null,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405, origin);
  }
  if (!env.TRACKING_STORE) {
    return json({ error: "Quote store is not configured" }, 503, origin);
  }

  const id = normalizeQuickQuoteId(
    new URL(request.url).searchParams.get("id") ?? "",
  );
  if (!id) {
    return json({ error: "Missing quote id." }, 400, origin);
  }

  const record = await getQuickQuote(env.TRACKING_STORE, id);
  if (!record) {
    return json({ error: "This quote link is invalid or no longer available." }, 404, origin);
  }
  if (isQuickQuoteExpired(record) || record.status === "expired") {
    return json(
      {
        error: "This quote link has expired. Please contact My Airport Taxi NI for a new quote.",
        expired: true,
      },
      410,
      origin,
    );
  }
  if (record.status === "paid") {
    return json(
      {
        error: "This quote has already been paid. Check your confirmation email or contact us.",
        paid: true,
        paymentReference: record.paymentReference,
      },
      409,
      origin,
    );
  }
  if (record.status === "cancelled") {
    return json({ error: "This quote is no longer available." }, 410, origin);
  }

  // Empty Run special price (Phase 0): never show a special price that can no longer be
  // honoured. If it ended, the quote is re-priced and the page says so. If the check cannot
  // run, the quote is shown as stored and payment makes the same check again.
  let current = record;
  if (record.emptyRun != null) {
    try {
      const store = env.TRACKING_STORE;
      const checked = await refreshQuickQuoteSpecialPrice(record, { ...env, TRACKING_STORE: store });
      if (checked.outcome === "repriced" || (checked.outcome === "valid" && checked.save)) {
        await saveQuickQuote(store, checked.record);
        current = checked.record;
      }
    } catch (error) {
      console.warn("[quick-quote] special price check failed on lookup", error instanceof Error ? error.message : error);
    }
  }

  return json({ ok: true, quote: toQuickQuotePublicSummary(current) }, 200, origin);
}

export type QuickQuoteSchedule = {
  outboundDate: string;
  outboundTime: string;
  returnDate?: string;
  returnTime?: string;
};

const SCHEDULE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SCHEDULE_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Validated new pickup date/time(s) for a quote, or an error. */
export function parseQuickQuoteSchedule(
  body: Record<string, unknown>,
  returnJourney: boolean,
): QuickQuoteSchedule | { error: string } {
  const outboundDate = String(body.outboundDate ?? body.tripDate ?? "").trim();
  const outboundTime = String(body.outboundTime ?? body.tripTime ?? "").trim();
  if (!SCHEDULE_DATE.test(outboundDate) || !SCHEDULE_TIME.test(outboundTime)) {
    return { error: "Please enter a valid pickup date and time." };
  }
  if (!returnJourney) return { outboundDate, outboundTime };
  const returnDate = String(body.returnDate ?? "").trim();
  const returnTime = String(body.returnTime ?? "").trim();
  if (!returnDate && !returnTime) return { outboundDate, outboundTime };
  if (!SCHEDULE_DATE.test(returnDate) || !SCHEDULE_TIME.test(returnTime)) {
    return { error: "Please enter a valid return date and time." };
  }
  return { outboundDate, outboundTime, returnDate, returnTime };
}

export function quickQuoteScheduleChanged(journey: QuickQuoteJourney, next: QuickQuoteSchedule): boolean {
  return (
    journey.outboundDate !== next.outboundDate ||
    journey.outboundTime !== next.outboundTime ||
    (journey.returnJourney &&
      ((journey.returnDate ?? "") !== (next.returnDate ?? "") || (journey.returnTime ?? "") !== (next.returnTime ?? "")))
  );
}

/**
 * Owner-set (manual) fares, or when the route can't be re-run: scale the fare by the
 * change in time surcharges (night, evening, weekend, Christmas), leg by leg.
 * e.g. £100 quoted at 14:00 with a 10% night rate → £110 at 23:00, and back again.
 */
export function rescaleFareForSchedule(
  fare: number,
  journey: Pick<QuickQuoteJourney, "outboundDate" | "outboundTime" | "returnJourney" | "returnDate" | "returnTime">,
  next: QuickQuoteSchedule,
  rateFor: (date: string, time: string, returning: boolean) => number,
): number {
  const legs = (s: { outboundDate: string; outboundTime: string; returnDate?: string; returnTime?: string }) => {
    const out = 1 + rateFor(s.outboundDate, s.outboundTime, false);
    if (!journey.returnJourney) return out;
    const ret = s.returnDate && s.returnTime ? 1 + rateFor(s.returnDate, s.returnTime, true) : 1;
    return out + ret;
  };
  const before = legs(journey);
  const after = legs(next);
  if (!(before > 0) || before === after) return Math.round(fare * 100) / 100;
  return Math.round(((fare * after) / before) * 100) / 100;
}

/**
 * Re-price a quote for a new pickup date/time: website-engine quotes re-run the engine
 * (live surcharges, route); owner-set fares are scaled by the surcharge change. Any
 * discount on the quote is kept. Returns the updated record (not yet saved).
 */
export async function rescheduleQuickQuote(
  record: QuickQuoteRecord,
  next: QuickQuoteSchedule,
  env: { TRACKING_STORE: KVNamespace; SITE_ORIGIN?: string; GOOGLE_PLACES_API_KEY?: string } & NonNullable<MainQuoteEnv>,
): Promise<{ ok: true; record: QuickQuoteRecord } | { ok: false; status: number; error: string }> {
  const j = record.journey;
  const nextJourney: QuickQuoteJourney = {
    ...j,
    outboundDate: next.outboundDate,
    outboundTime: next.outboundTime,
    ...(j.returnJourney ? { returnDate: next.returnDate, returnTime: next.returnTime } : {}),
  };
  let calculated: number | null = null;
  let emptyRunSnapshot: EmptyRunPriceSnapshot | null = null;
  if (record.pricingSource === "website-pricing-engine") {
    const priced = await priceQuickQuoteBody(
      {
        ...nextJourney,
        journeyMode: j.returnJourney ? "return" : "one-way",
        priceSource: "website-pricing-engine",
        vehicleChoice: j.vehicleChoice ?? j.vehicleType,
      },
      env,
      { createdByOwner: false },
    );
    if (priced.ok) {
      calculated = priced.pricing.discounted.calculatedFare;
      emptyRunSnapshot = priced.pricing.emptyRunSnapshot;
    }
  }
  if (calculated == null) {
    // A special price belongs to one pickup time. It is never carried to another time by
    // scaling: without the engine the price cannot be confirmed, so nothing changes.
    if (record.emptyRun) {
      return { ok: false, status: 503, error: "We couldn't update the price for that time. Please try again." };
    }
    const pricing = await loadOwnerPricingOrDefault(env);
    const base =
      typeof record.calculatedAmount === "number" && Number.isFinite(record.calculatedAmount)
        ? quickQuoteCalculatedAmount(record)
        : quickQuoteTransferFareGbp(record);
    calculated = rescaleFareForSchedule(base, j, next, (date, time, returning) =>
      tripSurchargeRate(date, time, pricing, returning
        ? { pickup: j.dropoffAddress, dropoff: j.pickupAddress }
        : { pickup: j.pickupAddress, dropoff: j.dropoffAddress }),
    );
  }
  const discounted = applyQuickQuoteManualDiscount(calculated, record.discountType ?? "none", record.discountValue ?? 0);
  const floor = assertQuickQuoteTransferFareFloor(discounted.customerFare);
  if (!floor.ok) return { ok: false, status: 422, error: floor.message };
  const expressFee =
    typeof j.expressDropOffFee === "number" && Number.isFinite(j.expressDropOffFee) ? Math.max(0, j.expressDropOffFee) : 0;
  const total = Math.round((discounted.customerFare + expressFee) * 100) / 100;
  return {
    ok: true,
    record: {
      ...record,
      journey: nextJourney,
      quotedAmount: total,
      quotedAmountLabel: formatQuickQuoteAmount(total),
      calculatedAmount: discounted.calculatedFare,
      calculatedAmountLabel: formatQuickQuoteAmount(discounted.calculatedFare),
      discountType: discounted.discountType,
      discountValue: discounted.discountValue,
      discountAmount: discounted.discountAmount,
      // The new price carries its own special-price record, or none.
      emptyRun: emptyRunSnapshot ?? undefined,
      specialPriceEnded: undefined,
      // Any unpaid SumUp session was for the old price.
      status: "open",
      checkoutId: undefined,
      checkoutReference: undefined,
      paymentUrl: undefined,
    },
  };
}

export type QuickQuoteSpecialPriceCheck =
  /** The stored fare is not a special price (or the quote predates the check). Nothing to do. */
  | { outcome: "none"; record: QuickQuoteRecord }
  /** The price still stands. `save` is set when the record of what it rests on was refreshed. */
  | {
      outcome: "valid";
      record: QuickQuoteRecord;
      sourceBookingId?: string;
      direction?: EmptyRunLegDirection;
      save?: boolean;
    }
  /** The special price ended. `record` is the quote at today's price (not yet saved). */
  | { outcome: "repriced"; record: QuickQuoteRecord; previousAmount: number }
  /** The check or the new price could not be worked out. The quote must not be charged as it is. */
  | { outcome: "unverified"; record: QuickQuoteRecord; reason: string };

/**
 * Empty Run special price on a stored quote link (Phase 0 safety fix).
 *
 * Before the price is shown again or charged, confirm the empty journey behind it still
 * exists. If it does not, re-price the quote for the same journey and time with the public
 * quote tool (keeping any discount on the quote) and mark the change, so the customer sees the
 * new price and has to agree to it. Paid quotes and quotes without a special price are untouched.
 */
export async function refreshQuickQuoteSpecialPrice(
  record: QuickQuoteRecord,
  env: { TRACKING_STORE: KVNamespace; SITE_ORIGIN?: string; GOOGLE_PLACES_API_KEY?: string } & NonNullable<MainQuoteEnv>,
  now = new Date(),
): Promise<QuickQuoteSpecialPriceCheck> {
  if (record.status === "paid" || record.emptyRun == null) return { outcome: "none", record };
  const snapshot = normalizeEmptyRunPriceSnapshot(record.emptyRun);
  if (!snapshot) return { outcome: "unverified", record, reason: "unreadable_record" };
  const j = record.journey;
  const outboundDate = String(j.outboundDate ?? "").trim();
  const outboundTime = String(j.outboundTime ?? "").trim();
  const recheck = await recheckEmptyRunPrice({
    store: env.TRACKING_STORE,
    snapshot,
    tripDate: outboundDate,
    tripTime: outboundTime,
    returnJourney: Boolean(j.returnJourney),
    forceEnabled: emptyRunPreviewForced(env),
    now,
  });
  if (recheck.status === "valid") {
    return {
      outcome: "valid",
      record,
      ...(recheck.sourceBookingId ? { sourceBookingId: recheck.sourceBookingId } : {}),
      ...(recheck.direction ? { direction: recheck.direction } : {}),
    };
  }
  if (recheck.status === "unverified") return { outcome: "unverified", record, reason: recheck.reason };

  // Ended: today's price for the same journey and time, from the same engine as a new quote.
  const repriced = await rescheduleQuickQuote(
    record,
    {
      outboundDate,
      outboundTime,
      ...(j.returnJourney && j.returnDate && j.returnTime ? { returnDate: j.returnDate, returnTime: j.returnTime } : {}),
    },
    env,
  );
  if (!repriced.ok) return { outcome: "unverified", record, reason: "reprice_failed" };
  if (Math.abs(repriced.record.quotedAmount - record.quotedAmount) < 0.005) {
    // Today's price is the same amount: the customer's price does not change. Keep the quote
    // (and any payment session) as it is, with the record of what the price now rests on.
    return { outcome: "valid", record: { ...record, emptyRun: repriced.record.emptyRun }, save: true };
  }
  return {
    outcome: "repriced",
    previousAmount: record.quotedAmount,
    record: {
      ...repriced.record,
      specialPriceEnded: {
        at: now.toISOString(),
        previousAmount: record.quotedAmount,
        previousAmountLabel: record.quotedAmountLabel,
      },
    },
  };
}

/** POST /quick-quotes/reschedule — the customer changed the date/time on a quote link. */
export async function handlePublicQuickQuoteReschedule(
  request: Request,
  env: { TRACKING_STORE?: KVNamespace; SITE_ORIGIN?: string; GOOGLE_PLACES_API_KEY?: string } & NonNullable<MainQuoteEnv>,
  origin: string | null,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  const store = env.TRACKING_STORE;
  if (!store) return json({ error: "Quote store is not configured" }, 503, origin);
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid request." }, 400, origin);
  }
  const id = normalizeQuickQuoteId(String(body.id ?? ""));
  if (!id) return json({ error: "Missing quote id." }, 400, origin);
  const record = await getQuickQuote(store, id);
  if (!record) return json({ error: "This quote link is invalid or no longer available." }, 404, origin);
  if (record.status === "paid") return json({ error: "This quote has already been paid." }, 409, origin);
  if (isQuickQuoteExpired(record) || record.status === "expired" || record.status === "cancelled") {
    return json({ error: "This quote link has expired. Please contact My Airport Taxi NI for a new quote." }, 410, origin);
  }
  // What was agreed when the quote was sent can't be moved by the customer, however the request is made.
  const locked = quickQuoteLockedFields(record);
  const requested = { ...body, outboundDate: body.outboundDate ?? body.tripDate, outboundTime: body.outboundTime ?? body.tripTime } as QuoteScheduleValues;
  if (changesLockedSchedule(record.journey, locked, requested)) {
    return json({ error: QUOTE_LOCK_MESSAGE, code: QUOTE_LOCKED_CODE, quote: toQuickQuotePublicSummary(record) }, 409, origin);
  }
  const merged = { ...requested, ...Object.fromEntries(locked.map((f) => [f, record.journey[f]])) };
  const next = parseQuickQuoteSchedule(merged, Boolean(record.journey.returnJourney));
  if ("error" in next) return json({ error: next.error }, 400, origin);
  if (!quickQuoteScheduleChanged(record.journey, next)) {
    return json({ ok: true, quote: toQuickQuotePublicSummary(record) }, 200, origin);
  }
  if ((await consumeQuickQuoteCreateQuota(store, `reschedule:${id}`, 30)) === "limited") {
    return json({ error: "Too many changes to this quote. Please try again later." }, 429, origin);
  }
  const result = await rescheduleQuickQuote(record, next, { ...env, TRACKING_STORE: store });
  if (!result.ok) return json({ error: result.error }, result.status, origin);
  const page = await closeQuickQuotePage(record);
  if (page !== "closed") return json({ error: page === "paid" ? "This quote has already been paid." : TRY_AGAIN }, page === "paid" ? 409 : 503, origin);
  const saved: QuickQuoteRecord = {
    ...result.record,
    // Only what was left blank can get here; remember it, so the customer can still correct it before paying.
    scheduleChosenByCustomer: QUOTE_SCHEDULE_FIELDS.filter((f) => String(next[f] ?? "").trim() !== "" && !locked.includes(f)),
  };
  await saveQuickQuote(store, saved);
  return json({ ok: true, quote: toQuickQuotePublicSummary(saved) }, 200, origin);
}

const TRY_AGAIN = "We couldn’t do that just now. Nothing has changed. Please try again.";

/** Closes a quote's unpaid payment page, so an old price or time can never be paid. */
export async function closeQuickQuotePage(record: QuickQuoteRecord): Promise<"closed" | "paid" | "unknown"> {
  if (!record.checkoutId || !isStripeCheckoutId(record.checkoutId)) return "closed";
  try {
    const session = await retrieveStripeCheckoutSession(record.checkoutId);
    if (session.status === "complete") return "paid";
    if (session.status === "open") await expireStripeCheckoutSession(record.checkoutId);
    return "closed";
  } catch {
    return "unknown";
  }
}

// ── Owner: quotes already sent ───────────────────────────────────────────────────────────────────────

function ownerQuoteView(record: QuickQuoteRecord, env: { SITE_ORIGIN?: string }) {
  const bookingUrl = buildQuickQuoteCustomerUrl(record.id, siteOrigin(env));
  const shortHold = record.expiresAt != null && Date.parse(record.expiresAt) - Date.now() <= 12 * 60 * 60 * 1000;
  return {
    ...toQuickQuotePublicSummary(record),
    createdAt: record.createdAt,
    paidAt: record.paidAt,
    paymentReference: record.paymentReference,
    ownerAmendments: record.ownerAmendments ?? [],
    bookingUrl,
    whatsappReply: buildQuickQuoteWhatsAppReply({
      journey: record.journey,
      amountLabel: record.quotedAmountLabel,
      fareShare: eventFareShareLabel(record.quotedAmount, record.journey),
      bookingUrl,
      eventName: record.journey.eventName,
      heldUntil: shortHold ? record.expiresAt : null,
    }),
  };
}

type OwnerQuoteEnv = { TRACKING_STORE?: KVNamespace; OWNER_ACCESS_KEY?: string; DRIVER_ACCESS_KEY?: string; SITE_ORIGIN?: string; GOOGLE_PLACES_API_KEY?: string } & NonNullable<MainQuoteEnv>;

/** GET /owner/quick-quotes: the quotes he sent most recently, or one looked up by its link (?id=). */
export async function handleOwnerListQuickQuotes(request: Request, env: OwnerQuoteEnv, origin: string | null): Promise<Response> {
  if (!ownerAuthorized(request, env)) return json({ error: "Unauthorized" }, 401, origin);
  const store = env.TRACKING_STORE;
  if (!store) return json({ error: "Quote store is not configured" }, 503, origin);
  const asked = new URL(request.url).searchParams.get("id") ?? "";
  if (asked) {
    const record = await getQuickQuote(store, normalizeQuickQuoteId(asked));
    return record ? json({ ok: true, quotes: [ownerQuoteView(record, env)] }, 200, origin) : json({ error: "No quote found for that link." }, 404, origin);
  }
  const records = await listRecentOwnerQuickQuotes(store);
  return json({ ok: true, quotes: records.map((r) => ownerQuoteView(r, env)) }, 200, origin);
}

/**
 * POST /owner/quick-quotes/amend: the owner changes the date, time, fare or validity of a quote he has sent.
 * The customer's link stays the same and shows the new details. `cancel: true` ends the quote instead.
 * Any payment page already open for the old details is closed first; a paid quote can't be changed.
 */
export async function handleOwnerAmendQuickQuote(request: Request, env: OwnerQuoteEnv, origin: string | null): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  if (!ownerAuthorized(request, env)) return json({ error: "Unauthorized" }, 401, origin);
  const store = env.TRACKING_STORE;
  if (!store) return json({ error: "Quote store is not configured" }, 503, origin);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const record = body ? await getQuickQuote(store, normalizeQuickQuoteId(String(body.id ?? ""))) : null;
  if (!body || !record) return json({ error: "No quote found for that link." }, 404, origin);
  if (record.status === "paid") return json({ error: "This quote has been paid. Change the booking instead." }, 409, origin);

  const cancel = body.cancel === true;
  let next: QuickQuoteRecord = { ...record, status: "cancelled" };
  if (!cancel) {
    const j = record.journey;
    const wanted = { ...j, ...Object.fromEntries(QUOTE_SCHEDULE_FIELDS.filter((f) => body[f] !== undefined).map((f) => [f, body[f]])) } as Record<string, unknown>;
    const schedule = parseQuickQuoteSchedule(wanted, Boolean(j.returnJourney));
    if ("error" in schedule) return json({ error: schedule.error }, 400, origin);
    const outbound = parseLondonLocalDateTime(schedule.outboundDate, schedule.outboundTime);
    const returning = schedule.returnDate && schedule.returnTime ? parseLondonLocalDateTime(schedule.returnDate, schedule.returnTime) : null;
    if (!outbound || outbound.getTime() <= Date.now()) return json({ error: "The pickup time must be in the future." }, 400, origin);
    if (returning && returning.getTime() <= outbound.getTime()) return json({ error: "The return must be after the outbound journey." }, 400, origin);

    // Always priced for the new time first; the owner then keeps that, keeps the old fare, or types his own.
    const repriced = await rescheduleQuickQuote(record, schedule, { ...env, TRACKING_STORE: store });
    if (!repriced.ok) return json({ error: repriced.error }, repriced.status, origin);
    const fareMode = String(body.fareMode ?? "recalculate");
    if (body.preview === true) {
      return json({ ok: true, preview: { currentAmount: record.quotedAmount, recalculatedAmount: repriced.record.quotedAmount } }, 200, origin);
    }
    next = repriced.record;
    if (fareMode === "recalculate" && body.seenAmount !== undefined && !quickQuoteAmountsEqual(Number(body.seenAmount), next.quotedAmount)) {
      return json({ error: `The fare for that time is now ${next.quotedAmountLabel}. Please check it and try again.`, code: "fare_changed", preview: { currentAmount: record.quotedAmount, recalculatedAmount: next.quotedAmount } }, 409, origin);
    }
    if (fareMode !== "recalculate") {
      const total = fareMode === "keep" ? record.quotedAmount : roundGbp(Number(body.amount));
      const fee = Math.max(0, Number(next.journey.expressDropOffFee) || 0);
      const manual = parseQuickQuoteManualTransferFare(roundGbp(total - fee));
      if (!manual.ok) return json({ error: manual.message }, 400, origin);
      // The owner's own figure: no longer a website price, a discount or a special price.
      next = {
        ...next,
        pricingSource: "owner-manual",
        quotedAmount: roundGbp(manual.amount + fee),
        quotedAmountLabel: formatQuickQuoteAmount(roundGbp(manual.amount + fee)),
        calculatedAmount: manual.amount,
        calculatedAmountLabel: formatQuickQuoteAmount(manual.amount),
        discountType: "none",
        discountValue: 0,
        discountAmount: 0,
        emptyRun: undefined,
      };
    }
    if (body.validityMode !== undefined) {
      try {
        const ttl = resolveQuickQuoteTtlSeconds({ validityMode: body.validityMode, validityDays: body.validityDays });
        next.expiresAt = ttl == null ? null : new Date(Date.now() + ttl * 1000).toISOString();
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "Invalid quote validity." }, 400, origin);
      }
    }
    next.status = "open";
    if (isQuickQuoteExpired(next)) return json({ error: "This quote has run out. Choose how long the new one should last.", code: "expired" }, 409, origin);
    next.scheduleChosenByCustomer = undefined; // everything the owner sets is agreed, so it is locked
  }

  const page = await closeQuickQuotePage(record);
  if (page === "paid") return json({ error: "The customer has just paid this quote. Change the booking instead." }, 409, origin);
  if (page === "unknown") return json({ error: "The customer’s payment page couldn’t be closed, so nothing was changed. Please try again." }, 503, origin);
  const facts = (r: QuickQuoteRecord) => ({
    ...Object.fromEntries(QUOTE_SCHEDULE_FIELDS.filter((f) => r.journey[f]).map((f) => [f, r.journey[f]])),
    quotedAmount: r.quotedAmount,
    expiresAt: r.expiresAt,
  });
  next.ownerAmendments = [
    ...(record.ownerAmendments ?? []),
    { at: new Date().toISOString(), action: cancel ? ("cancelled" as const) : ("amended" as const), before: facts(record), ...(cancel ? {} : { after: facts(next) }) },
  ].slice(-20);
  await saveQuickQuote(store, next);
  return json({ ok: true, quote: ownerQuoteView(next, env) }, 200, origin);
}

export function isQuickQuotePath(pathname: string): boolean {
  return (
    pathname === "/quick-quotes/reschedule" ||
    pathname === "/api/quick-quotes/reschedule" ||
    pathname === "/owner/quick-quotes/amend" ||
    pathname === "/api/owner/quick-quotes/amend" ||
    pathname === "/owner/quick-quotes" ||
    pathname === "/api/owner/quick-quotes" ||
    pathname === "/quick-quotes/by-id" ||
    pathname === "/api/quick-quotes/by-id"
  );
}
