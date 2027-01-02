/**
 * Smart Quote & Approval Centre, Stage 2: private recommended fares.
 *
 *   GET  /owner/fare-recommendation/status     is it switched on?
 *   POST /owner/fare-recommendation            price an enquiry (read-only)
 *   POST /owner/fare-recommendation/decision   save the owner's private price (approve / amend / clear)
 *   GET, POST /owner/fare-recommendation/check  price a trip that isn't an enquiry, to compare with the website
 *
 * - OFF (404) unless OWNER_FARE_RECOMMENDATIONS = "1". "check" opens the comparison route alone: no enquiry is
 *   read, no card is shown and nothing can be saved, so the fares can be proved on the live server before switch-on.
 * - Owner key in the header only, and only when a separate owner key is set up. No customer or driver
 *   route returns any of this.
 * - Every fare is the website's: priceWithMainQuoteTool (the live calculator with the live dashboard
 *   settings), then the website's own access charges and final rounding. No pricing lives here.
 * - One copy of the settings prices, rounds, explains and is saved. If the settings move meanwhile,
 *   there is no fare.
 * - Pricing runs against a read-only view of storage, so a recommendation cannot write anything.
 * - A decision is one private durable record of its own (fare-decision:…), saved one at a time. It sends
 *   nothing and changes no enquiry, quotation, booking, payment, reservation or setting.
 */
import { readOnlyStore } from "./read-only-store";
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import { resolveExpressDropOff } from "../shared/express-drop-off";
import {
  canonicalJson,
  enquiryFromBespoke,
  enquiryFromBookingJob,
  enquiryFromPersonalQuote,
  enquiryFromShortNotice,
  enquiryIdentity,
  fareDecisionKey,
  fareDecisionSettingsMoved,
  fareDecisionState,
  fareDifference,
  isEventReturnPair,
  parseRecommendationOverrides,
  RECOMMENDATION_SOURCES,
  RECOMMENDATION_VEHICLE_LABELS,
  RECOMMENDATION_VEHICLES,
  resolveRecommendationInputs,
  type FareDecisionInput,
  type FareDecisionRecord,
  type RecommendationEnquiry,
  type RecommendationIssue,
  type RecommendationJourney,
  type RecommendationOverrides,
  type RecommendationSource,
  type RecommendationVehicle,
  type ResolvedRecommendationParty,
} from "../shared/fare-recommendation";
import type { BookingJobRecord } from "../shared/booking-job";
import { roundCustomerPayableGbp, roundGbp } from "../shared/gbp";
import { returnPairDiscountGbp } from "../shared/return-journey-discount";
import { airportVisitKey, listTerminalAccessVisits, quoteAirportAccessCharges, quoteOptionalMeetGreet, type AirportAccessChoice } from "../shared/meet-greet";
import { resolvePaymentAirportContextFromAddresses } from "../shared/open-website-payment-fares";
import { ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { postcodeJourneyLegs } from "../shared/postcode-pricing";
import { matchServedAirportCode } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import type { EventVenuePickup } from "../shared/event-venue-pickups";
import { ownerFareBreakdownLines, type OwnerFareBreakdown } from "../../../src/lib/owner-fare-breakdown";
import { explainLegPremium, lateEventCollection, suggestQuotationExplanation, type LegPremium, type PremiumLeg } from "../../../src/lib/premium-explanation";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE, vehicleFitsParty } from "../../../src/lib/vehicle-selection";
import { getA2aQuoteByReference } from "./a2a-quote-store";
import { sha256Hex, type BespokeQuoteSmartBasis } from "../shared/bespoke-quote";
import { getBespokeQuoteRecord, type BespokeQuoteEnv } from "./bespoke-quote-handlers";
import { getBookingJob } from "./booking-job-store";
import { driverAuthStatus, ownerAuthorized } from "./driver-auth";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import type { StoredOwnerPricingSettings } from "./owner-pricing-store";
import { getPromoSettings, promoDb } from "./promo-store";
import { withQuoteInternals, type QuoteCalculateInternals } from "./quote-handlers";
import { getShortNoticeByReference } from "./short-notice-store";

type LivePricing = StoredOwnerPricingSettings & { eventVenuePickups?: EventVenuePickup[] };

export type FareRecommendationEnv = BespokeQuoteEnv &
  MainQuoteEnv & { TRACKING_STORE?: KVNamespace; OWNER_FARE_RECOMMENDATIONS?: string; EVENTS_HUB_PUBLIC?: string };

const ROUTE = /^\/(?:api\/)?owner\/fare-recommendation(?:\/(status|decision|check))?\/?$/;
export function isFareRecommendationPath(pathname: string): boolean {
  return ROUTE.test(pathname);
}
export function fareRecommendationsEnabled(env: Pick<FareRecommendationEnv, "OWNER_FARE_RECOMMENDATIONS">): boolean {
  return env.OWNER_FARE_RECOMMENDATIONS === "1";
}

/** A comparison trip. Everything is checked here because it doesn't come from a saved enquiry. */
function checkTrip(body: Record<string, unknown>): BookingJobRecord | null {
  const t = (v: unknown, max = 200) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const time = (v: unknown) => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);
  const pickupLabel = t(body.pickup), dropoffLabel = t(body.dropoff), tripDate = day(body.date), tripTime = time(body.time);
  const returnJourney = body.returnDate !== undefined || body.returnTime !== undefined;
  const returnDate = day(body.returnDate), returnTime = time(body.returnTime);
  const vehicle = RECOMMENDATION_VEHICLES.find((v) => v === body.vehicle);
  const whole = (v: unknown, least: number, most: number) => typeof v === "number" && Number.isInteger(v) && v >= least && v <= most;
  if (!pickupLabel || !dropoffLabel || !tripDate || !tripTime || !vehicle || !whole(body.passengers, 1, 8) || !whole(body.suitcases, 0, 7)) return null;
  if (returnJourney && (!returnDate || !returnTime)) return null;
  return {
    id: "FARE-CHECK", createdAt: "", status: "awaiting_payment", kind: "booking-request", customerName: "", customerMobile: "", tripLabel: "",
    pickupLabel, dropoffLabel, pickupPlaceId: t(body.pickupPlaceId) ?? undefined, dropoffPlaceId: t(body.dropoffPlaceId) ?? undefined,
    tripDate, tripTime, returnJourney, ...(returnJourney ? { returnDate: returnDate!, returnTime: returnTime! } : {}),
    passengers: body.passengers as number, suitcases: body.suitcases as number, vehicle: VEHICLE_TYPE[vehicle], isAirportTrip: false,
  } as BookingJobRecord;
}

/**
 * The public calculator's answer to a customer, with no owner key, on this server. Marked as a comparison inside the
 * Worker, which nothing in a public request can do. Only what the quote card needs to work out the price is passed on.
 */
async function websiteAnswer(trip: BookingJobRecord, env: FareRecommendationEnv): Promise<Record<string, unknown>> {
  const own = withQuoteInternals({ ...env, ...(env.TRACKING_STORE ? { TRACKING_STORE: readOnlyStore(env.TRACKING_STORE) } : {}) }, { comparison: true });
  const quote = await priceWithMainQuoteTool(
    mainQuoteRequestBody({
      pickupAddress: trip.pickupLabel, dropoffAddress: trip.dropoffLabel, pickupPlaceId: trip.pickupPlaceId, dropoffPlaceId: trip.dropoffPlaceId,
      returnJourney: trip.returnJourney, outboundDate: trip.tripDate, outboundTime: trip.tripTime, returnDate: trip.returnDate, returnTime: trip.returnTime,
      passengers: Number(trip.passengers), suitcases: Number(trip.suitcases),
      ...(trip.vehicle === MINIBUS_VEHICLE ? { vehicleChoice: "Minibus" } : { vehicleType: String(trip.vehicle) }),
    }),
    own,
  );
  if (!quote.ok) return { ok: false, status: quote.status, reason: quote.reason, message: quote.message };
  const p = quote.payload;
  const d = (p.diagnostics ?? {}) as Record<string, unknown>;
  return {
    ok: true, amount: p.amount, vehicleType: p.vehicleType, returnJourney: p.returnJourney, journeyFareGbp: p.journeyFareGbp, airportFixedCostsGbp: p.airportFixedCostsGbp,
    dublinTollsGbp: p.dublinTollsGbp, nightWeekendSurchargeGbp: p.nightWeekendSurchargeGbp, preserveBfsMinimumPence: p.preserveBfsMinimumPence,
    outboundOneWayBeforeAccessGbp: p.outboundOneWayBeforeAccessGbp, returnOneWayBeforeAccessGbp: p.returnOneWayBeforeAccessGbp,
    routeMiles: d.routeMiles, routeReused: d.routeReused,
  };
}

const VEHICLE_TYPE: Record<RecommendationVehicle, string> = {
  saloon: SALOON_VEHICLE,
  estate: ESTATE_VEHICLE,
  seven_seater: MINIBUS_VEHICLE,
  business: EXECUTIVE_VEHICLE,
};

const ACCESS_LABEL: Record<AirportAccessChoice, string> = { free: "free area", express: "Express access", "meet-greet": "Meet & Greet" };

export type FareLine = { label: string; value: string };
export type RecommendedJourney = {
  key: string;
  label: string;
  pickup: string;
  dropoff: string;
  date: string;
  time: string;
  returnDate?: string;
  returnTime?: string;
  routeMiles: number | null;
  routeMinutes: number | null;
  /** The route came from the calculator's 10-minute memory, not a look-up of its own. */
  routeReused: boolean;
  /** The fixed Derry corridor fare was used. */
  corridorFare: boolean;
  /** Calculator figure before optional airport access and the website's final rounding. */
  calculatorFareGbp: number;
  airportAccessGbp: number;
  roundingGbp: number;
  /** What the website would charge for this journey in one vehicle. */
  farePerVehicleGbp: number;
  fareGbp: number;
  lines: FareLine[];
  /** `surchargeGbp` is what the calculator charged on that leg, or null when that can't be shown for certain. */
  legs: Array<PremiumLeg & { leg: "outbound" | "return" | "single"; surchargeGbp: number | null } & LegPremium>;
  /** Airport visits priced as the free area only because nobody has said otherwise. */
  accessUnknown: string[];
  /** Choices the customer did make that the owner's single option replaced. */
  accessReplaced: string[];
};

export type FareRecommendation = {
  status: "ready" | "incomplete" | "not_applicable";
  source: RecommendationSource;
  reference: string;
  reason?: string;
  missing: RecommendationIssue[];
  /** Things to look at before relying on the fare. "confirm" ones must be ticked before a decision is saved. */
  checks: Array<RecommendationIssue & { confirm: boolean }>;
  notes: string[];
  party: ResolvedRecommendationParty | null;
  known: Pick<RecommendationEnquiry, "passengers" | "suitcases" | "vehicle" | "luggageText" | "stops"> & { airportAccess: boolean };
  journeys: RecommendedJourney[];
  recommendedFareGbp: number | null;
  /** Taken off the two journeys above: an event booked both ways with different addresses. */
  returnDiscount?: { percent: number; savingGbp: number };
  incompleteFare: boolean;
  /** Short notice only: the price the customer already has. Comparison only. */
  customerPrice: { gbp: number; differenceGbp: number | null; differencePercent: number | null } | null;
  decisionAllowed: boolean;
  premiumWording: string | null;
  pricingVersion: number | null;
  pricingUpdatedAt: string | null;
  /** The enquiry as it stands. The owner's earlier choices are only reused while this is the same. */
  enquiryDigest: string;
  /** The priced result and its checks. Null when there is no fare. */
  resultDigest: string | null;
  /** The owner's own settings (not the events list, which changes most days). Null when they weren't read. */
  settingsDigest: string | null;
  /** Enquiry, choices, settings, result and checks together. Needed to save, and checked again then. */
  revision: string | null;
};

const gbp = (n: number): string => `${n < 0 ? "−" : ""}£${Math.abs(n).toFixed(2)}`;

/** One vehicle's fare before access and rounding, and the part of it that is never discounted. */
type PairPart = { fareGbp: number; chargesAndTollsGbp: number; keepPence: boolean };
type PricedJourney = { ok: true; value: RecommendedJourney; part: PairPart } | { ok: false; issue: RecommendationIssue };

async function priceJourney(
  j: RecommendationJourney,
  e: RecommendationEnquiry,
  o: RecommendationOverrides,
  party: ResolvedRecommendationParty,
  pricing: LivePricing,
  env: MainQuoteEnv,
  request: Request,
  comparison: boolean,
): Promise<PricedJourney> {
  const fail = (code: string, message: string): PricedJourney => ({
    ok: false,
    issue: { code, message: e.journeys.length > 1 ? `${j.label}: ${message}` : message, journeyKey: j.key },
  });
  const vehicleType = VEHICLE_TYPE[party.vehicle];
  let drive: Parameters<NonNullable<QuoteCalculateInternals["onDriveToPickup"]>>[0] | null = null;
  const quote = await priceWithMainQuoteTool(
    {
      ...mainQuoteRequestBody({
        pickupAddress: j.pickup, dropoffAddress: j.dropoff,
        pickupPlaceId: j.pickupPlaceId ?? null, dropoffPlaceId: j.dropoffPlaceId ?? null,
        returnJourney: j.returnJourney, outboundDate: j.date, outboundTime: j.time,
        returnDate: j.returnDate, returnTime: j.returnTime,
        passengers: party.passengersPerVehicle, suitcases: party.suitcasesPerVehicle,
        ...(party.vehicle === "seven_seater" ? { vehicleChoice: "Minibus" } : { vehicleType }),
      }),
      includeOwnerFareBreakdown: true,
    },
    withQuoteInternals(env ?? {}, { pricing, comparison, onDriveToPickup: (s) => { drive = s; } }),
    { forwardAuthFrom: request },
  );
  if (!quote.ok) return fail(quote.reason ?? "calculator_refused", quote.message);
  if (quote.vehicleType !== vehicleType) {
    return fail("vehicle_changed", "the calculator can't price this party in the chosen vehicle. Choose a larger vehicle or add another.");
  }

  // From here: the website's own steps after the calculator (access, Business Class minimum, whole pounds).
  const context = resolvePaymentAirportContextFromAddresses(j.pickup, j.dropoff);
  if (!context.ok) return fail("airport_unclear", "the pickup and destination can't be the same airport.");
  const c = context.context;
  const executive = isExecutiveVehicle(quote.vehicleType);
  const options = ownerPricingEngineOptions(pricing);
  const single = o.airportAccess ?? null;
  const access = quoteAirportAccessCharges({
    expressLegs: resolveExpressDropOff({
      airportCode: c.airportCode, fromAirport: c.fromAirport, returnJourney: j.returnJourney,
      selected: true, outboundSelected: true, returnSelected: true,
    }).legs,
    airportCode: c.airportCode, fromAirport: c.fromAirport, returnJourney: j.returnJourney,
    isAirportToAirport: c.isAirportToAirport, pickupAirportCode: c.pickupAirportCode, dropoffAirportCode: c.dropoffAirportCode,
    fees: pricing.meetGreet, terminalAccessFees: pricing.terminalAccess, meetGreetIncluded: executive,
    visitChoices: single ? {} : e.access.visits,
    outboundChoice: single ?? e.access.outbound ?? "free",
    returnChoice: single ?? e.access.back ?? "free",
  });
  const accessUnknown: string[] = [];
  const accessReplaced: string[] = [];
  const accessFor = (where: string, chosen: AirportAccessChoice | null | undefined, pickup: boolean) => {
    if (!chosen) {
      if (!single) accessUnknown.push(where);
      return;
    }
    // Meet & Greet isn't sold on a drop-off, so there it is priced as the free area.
    const now = single === "meet-greet" && !pickup ? "free" : single;
    if (now && now !== chosen) accessReplaced.push(`${where}, ${ACCESS_LABEL[chosen]}`);
  };
  for (const v of listTerminalAccessVisits({ ...c, returnJourney: j.returnJourney })) {
    const pickup = v.service === "pick-up";
    if (pickup && executive) continue; // Meet & Greet is part of Business Class.
    accessFor(
      `${j.returnJourney ? `${v.leg} ` : ""}${pickup ? "collection" : "drop-off"} at ${v.airportCode === "BFS" ? "Belfast International" : "Belfast City"}`,
      e.access.visits[airportVisitKey(v)] ?? (v.leg === "return" ? e.access.back : e.access.outbound), pickup,
    );
  }
  if (!executive && matchServedAirportCode(j.pickup) === "DUB") accessFor("optional Meet & Greet at Dublin Airport", e.access.outbound, true);
  const dublinMeetGreet = quoteOptionalMeetGreet({
    selected: matchServedAirportCode(j.pickup) === "DUB" && (single ?? e.access.outbound) === "meet-greet",
    pickupAirportCode: matchServedAirportCode(j.pickup), fees: pricing.meetGreet, included: executive,
  });
  const accessGbp = roundGbp(access.airportAccessChargeGbp + (dublinMeetGreet.ok ? dublinMeetGreet.feeGbp : 0));
  const payable = roundGbp(
    composeWebsiteFareBreakdown({
      preserveFixedFarePence: quote.preserveBfsMinimumPence === true,
      journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
      airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
      nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
      airportAccessChargeGbp: access.airportAccessChargeGbp,
      outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: access.returnAirportAccessChargeGbp,
      returnJourney: quote.returnJourney,
      businessClassMinimumFareGbp: executive ? options.executiveMinimumFareGbp : undefined,
      outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
      returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
      returnDiscountRate: options.returnDiscountRate,
    }).finalAmountPayableGbp + (dublinMeetGreet.ok ? dublinMeetGreet.feeGbp : 0),
  );
  const adjustment = roundGbp(payable - quote.amount - accessGbp);

  const breakdown = quote.payload.ownerFareBreakdown as OwnerFareBreakdown | undefined;
  const engineSurcharge = quote.nightWeekendSurchargeGbp ?? 0;
  const diagnostics = (quote.payload.diagnostics ?? {}) as { routeMiles?: number; routeDurationMinutes?: number; routeReused?: boolean };
  // Fixed postcode fares, resolved by the engine's own rule for the same address, vehicle and direction.
  const airportEnd = c.isAirportToAirport || !c.airportCode ? null : c.airportCode;
  const fixed = airportEnd
    ? postcodeJourneyLegs({
        enabled: pricing.saloonFormula?.enabled === true ? false : pricing.postcodePricingEnabled,
        rules: pricing.postcodeRules,
        context: { address: (c.fromAirport ? j.dropoff : j.pickup).trim(), airportCode: airportEnd, fromAirport: Boolean(c.fromAirport) },
        vehicle: party.vehicle === "estate" ? SALOON_VEHICLE : quote.vehicleType, estateSupplement: options.estatePremiumGbp ?? 0,
        returnJourney: j.returnJourney, outboundFixed: 0, returnFixed: 0,
      })
    : { outbound: null, inbound: null };
  // The calculator leaves the drive-to-pickup charge out when it can't measure the drive from home, so that a
  // booking is never blocked. It now says so here, and a fare without it is not a recommendation.
  const measured = drive as { reason: string | null; corridorFareUsed: boolean } | null;
  const driveIncludedInFare = Boolean(measured?.corridorFareUsed) || (fixed.outbound !== null && (!j.returnJourney || fixed.inbound !== null));
  if ((measured?.reason === "missing_point" || measured?.reason === "routing_failed") && !driveIncludedInFare) {
    return fail("drive_charge_unavailable", "the drive from home couldn't be measured, so the fare would be too low. Try again in a moment.");
  }
  // Use the line-by-line explanation only when it agrees with the calculator's own figures.
  const unexplained = breakdown?.otherAdjustments.reduce((s, a) => s + Math.abs(a.amountGbp), 0) ?? Infinity;
  const detailed = breakdown && Math.abs(breakdown.surchargesGbp - engineSurcharge) < 0.02 && (unexplained < 1 || Boolean(breakdown.otherAdjustments[0]?.label.startsWith("Profitability")));
  const lines: FareLine[] = detailed
    ? ownerFareBreakdownLines(breakdown).filter((l) => l.label !== "Final customer price").map((l) => ({ label: l.label, value: l.value.replace(/^£-/, "−£") }))
    : summaryLines(quote);
  lines.push({ label: "Calculator fare", value: gbp(quote.amount) });
  for (const leg of access.legs) {
    if (leg.chargeGbp) {
      lines.push({ label: `${leg.option === "meet-greet" ? "Meet & Greet" : "Express access"}, ${leg.airportCode} ${leg.service}${j.returnJourney ? ` (${leg.leg})` : ""}`, value: gbp(leg.chargeGbp) });
    }
  }
  if (dublinMeetGreet.ok && dublinMeetGreet.feeGbp) lines.push({ label: "Meet & Greet, Dublin Airport", value: gbp(dublinMeetGreet.feeGbp) });
  if (adjustment) lines.push({ label: Math.abs(adjustment) < 1 ? "Rounded to the nearest pound, as on the website" : "Business Class minimum fare and rounding", value: gbp(adjustment) });

  const out: PremiumLeg = { date: j.date, time: j.time, pickup: j.pickup, dropoff: j.dropoff };
  const legs: RecommendedJourney["legs"] = [{ ...out, leg: j.returnJourney ? "outbound" : "single", surchargeGbp: null, ...explainLegPremium(out, pricing, fixed.outbound !== null) }];
  if (j.returnJourney) {
    const back: PremiumLeg = { date: j.returnDate ?? "", time: j.returnTime ?? "", pickup: j.dropoff, dropoff: j.pickup };
    legs.push({ ...back, leg: "return", surchargeGbp: null, ...explainLegPremium(back, pricing, fixed.inbound !== null) });
  }
  // What each leg was really charged: taken back out of the calculator's own per-leg fares, and believed only
  // if it adds up to the calculator's own surcharge. Otherwise no rate or reason is given at all.
  const supplement = party.vehicle === "estate" ? options.estatePremiumGbp ?? 0 : 0;
  const part = (key: string) => (typeof quote.payload[key] === "number" ? (quote.payload[key] as number) : 0);
  const perLeg = [
    { fare: quote.outboundOneWayBeforeAccessGbp, fixedCosts: part("outboundFixedGbp") },
    { fare: quote.returnOneWayBeforeAccessGbp, fixedCosts: part("returnFixedGbp") },
  ].slice(0, legs.length).map((f, i) => (f.fare == null ? Number.NaN : ((f.fare - f.fixedCosts - supplement) * legs[i]!.rate) / (1 + legs[i]!.rate)));
  const proven = Math.abs(perLeg.reduce((s, n) => s + n, 0) - engineSurcharge) < 0.03;
  legs.forEach((l, i) => {
    l.surchargeGbp = proven ? roundGbp(perLeg[i]!) : null;
    if (!proven || !(perLeg[i]! > 0)) l.premium = null;
    const tag = l.leg === "single" ? "" : ` (${l.leg})`;
    const line = detailed ? lines.find((x) => x.label === `Surcharge${tag}`) : undefined;
    if (line && proven) {
      line.label = `Surcharge ${Math.round(l.rate * 1000) / 10}%, ${l.premium ? l.eventName ?? l.premium.ruleName : l.rate === l.normalRate ? "your normal rate" : "a higher rate"}${tag}`;
    }
  });

  return {
    ok: true,
    part: {
      // A Business Class minimum raises the journey's own fare, so the discount comes off the raised fare, as on the website.
      fareGbp: Math.abs(adjustment) < 1 ? quote.amount : roundGbp(payable - accessGbp),
      chargesAndTollsGbp: roundGbp((quote.airportFixedCostsGbp ?? 0) + part("dublinTollsGbp")),
      keepPence: quote.preserveBfsMinimumPence === true,
    },
    value: {
      key: j.key, label: j.label, pickup: j.pickup, dropoff: j.dropoff, date: j.date, time: j.time,
      ...(j.returnJourney ? { returnDate: j.returnDate, returnTime: j.returnTime } : {}),
      routeMiles: diagnostics.routeMiles ?? null,
      routeMinutes: diagnostics.routeDurationMinutes == null ? null : Math.round(diagnostics.routeDurationMinutes),
      routeReused: diagnostics.routeReused !== false, corridorFare: Boolean(measured?.corridorFareUsed),
      calculatorFareGbp: quote.amount, airportAccessGbp: accessGbp, roundingGbp: adjustment,
      farePerVehicleGbp: payable, fareGbp: roundGbp(payable * party.vehicleCount), lines, legs, accessUnknown, accessReplaced,
    },
  };
}

/** The calculator's own totals, for journeys the line-by-line explanation doesn't cover (some airport-to-airport). */
function summaryLines(q: { amount: number; returnJourney: boolean; nightWeekendSurchargeGbp?: number; airportFixedCostsGbp?: number; outboundOneWayBeforeAccessGbp?: number; returnOneWayBeforeAccessGbp?: number }): FareLine[] {
  const lines: FareLine[] = [];
  const out = q.outboundOneWayBeforeAccessGbp ?? q.amount;
  lines.push({ label: q.returnJourney ? "Outbound fare" : "Journey fare", value: gbp(out) });
  if (q.returnJourney && q.returnOneWayBeforeAccessGbp != null) {
    lines.push({ label: "Return fare", value: gbp(q.returnOneWayBeforeAccessGbp) });
    const discount = roundGbp(q.amount - out - q.returnOneWayBeforeAccessGbp);
    if (discount) lines.push({ label: "Return discount", value: gbp(discount) });
  }
  if (q.nightWeekendSurchargeGbp) lines.push({ label: "Surcharge included above", value: gbp(q.nightWeekendSurchargeGbp) });
  if (q.airportFixedCostsGbp) lines.push({ label: "Airport charges and tolls included above", value: gbp(q.airportFixedCostsGbp) });
  return lines;
}

export async function recommendFare(
  e: RecommendationEnquiry,
  o: RecommendationOverrides,
  env: FareRecommendationEnv,
  request: Request,
  now = new Date(),
  /** The comparison with the website: fresh look-ups, no quote log and no shadow record. */
  comparison = false,
): Promise<FareRecommendation> {
  const enquiryDigest = await sha256Hex(enquiryIdentity(e));
  const hasAirportVisit = e.journeys.some((j) => [j.pickup, j.dropoff].some((a) => ["BFS", "BHD", "DUB"].includes(matchServedAirportCode(a) ?? "")));
  const base: FareRecommendation = {
    status: "incomplete", source: e.source, reference: e.reference, missing: [], checks: [], notes: [...e.notes], party: null,
    known: { passengers: e.passengers, suitcases: e.suitcases, vehicle: e.vehicle, ...(e.luggageText ? { luggageText: e.luggageText } : {}), stops: e.stops, airportAccess: hasAirportVisit },
    journeys: [], recommendedFareGbp: null, incompleteFare: false,
    customerPrice: e.customerPriceGbp === undefined ? null : { gbp: e.customerPriceGbp, differenceGbp: null, differencePercent: null },
    decisionAllowed: false, premiumWording: null, pricingVersion: null, pricingUpdatedAt: null,
    enquiryDigest, resultDigest: null, settingsDigest: null, revision: null,
  };
  if (e.closedReason) return { ...base, status: "not_applicable", reason: e.closedReason };

  const { missing, party } = resolveRecommendationInputs(e, o, now);
  if (!party) return { ...base, missing };

  let readFailed = false;
  const freshEnv = () => ({ ...env, ...(env.TRACKING_STORE ? { TRACKING_STORE: readOnlyStore(env.TRACKING_STORE, () => { readFailed = true; }) } : {}) });
  const safeEnv = freshEnv();
  const pricing = (await loadOwnerPricingOrDefault(safeEnv)) as LivePricing;

  const withSettings = { ...base, party, pricingVersion: pricing.version, pricingUpdatedAt: pricing.updatedAt };
  // The store answers with the built-in prices when it can't read the owner's. Never recommend from those.
  const unreadable: RecommendationIssue[] = [{ code: "settings_unreadable", message: "Your pricing settings or listed events couldn't be read. Try again in a moment." }];
  if (readFailed || pricing.updatedAt === new Date(0).toISOString()) return { ...withSettings, missing: unreadable };

  // A live offer switches the return discount off. The website keeps the discount when it can't tell; a return
  // recommended that way could be too low, so here "can't tell" is not "no offer".
  const pair = isEventReturnPair(e);
  if (pricing.returnDiscount.rate > 0 && (pair || e.journeys.some((j) => j.returnJourney))) {
    const db = promoDb(env as Parameters<typeof promoDb>[0]);
    const offer = db ? await getPromoSettings(db).then((p) => (p.enabled ? "on" : "off"), () => "unknown") : "off";
    if (offer !== "off") {
      return { ...withSettings, missing: [{ code: "offer_unknown", message: "Whether a promotional offer is running couldn't be confirmed, so the return discount may not apply. Try again in a moment." }] };
    }
  }

  const journeys: RecommendedJourney[] = [];
  const parts: PairPart[] = [];
  const failed: RecommendationIssue[] = [];
  for (const j of e.journeys) {
    const r = await priceJourney(j, e, o, party, pricing, safeEnv, request, comparison);
    if (r.ok) {
      journeys.push(r.value);
      parts.push(r.part);
    }
    else failed.push(r.issue);
  }
  // One journey that can't be priced means no total: a part-total would look like a fare.
  if (failed.length) return { ...withSettings, missing: failed, journeys };
  // Every journey used this one copy. Compare all of it (listed events and offers have no version number).
  const settingsText = canonicalJson(pricing);
  const after = canonicalJson(await loadOwnerPricingOrDefault(freshEnv()));
  if (readFailed) return { ...withSettings, missing: unreadable };
  if (after !== settingsText) {
    return { ...withSettings, missing: [{ code: "settings_changed", message: "Your pricing settings changed while this was being worked out. Try again." }] };
  }

  const checks: FareRecommendation["checks"] = [];
  const typed = e.journeys.filter((j) => [[j.pickup, j.pickupPlaceId], [j.dropoff, j.dropoffPlaceId]].some(([a, id]) => !id && !matchServedAirportCode(a ?? "")));
  if (typed.length) {
    checks.push({ code: "typed_address", confirm: true, message: `${typed.length === 1 ? "An address was" : "Some addresses were"} typed, not picked from the list. Check the miles look right.` });
  }
  if (!vehicleFitsParty(VEHICLE_TYPE[party.vehicle], party.passengersPerVehicle, party.suitcasesPerVehicle)) {
    checks.push({ code: "luggage", confirm: true, message: "This is more luggage than the vehicle normally takes. Check it fits." });
  }
  if (e.golfBags) checks.push({ code: "golf_bags", confirm: true, message: `${e.golfBags} golf bag${e.golfBags === 1 ? "" : "s"} to carry as well as suitcases. Check they fit.` });
  if (e.suitcasesAreMinimum && o.suitcases === undefined) checks.push({ code: "five_plus", confirm: true, message: "The customer chose 5 or more large bags. Check the exact number." });
  if (o.priceWithoutStops && e.stops.length) checks.push({ code: "stops_excluded", confirm: true, message: `Extra stops are not in this fare: ${e.stops.join("; ")}.` });
  const unknownAccess = journeys.flatMap((j) => j.accessUnknown.map((v) => (journeys.length > 1 ? `${j.label} ${v}` : v)));
  if (unknownAccess.length) {
    checks.push({ code: "airport_access", confirm: true, message: `The customer hasn't said which airport access they want: ${unknownAccess.join(", ")}. No charge is included for it. Choose an option below${e.source === "short_notice" ? "" : ", or tick to price it as free"}.` });
  }
  const replaced = journeys.flatMap((j) => j.accessReplaced.map((v) => (journeys.length > 1 ? `${j.label} ${v}` : v)));
  if (replaced.length) {
    checks.push({ code: "access_changed", confirm: true, message: `You chose ${ACCESS_LABEL[o.airportAccess!]} for every airport visit. That replaces what the customer asked for: ${replaced.join("; ")}.` });
  }
  if (e.linkedQuoteDiffers) {
    checks.push({ code: "linked_quote", confirm: true, message: "The quote linked to this request is for different details, so its airport access, child seats and luggage notes weren't used. Check it." });
  }
  if (e.groupVehicleRequested && party.vehicle !== "seven_seater") {
    checks.push({ code: "group_vehicle", confirm: true, message: `${e.category === "golf" ? "This group may need" : "The customer asked for"} a group or 7-seater vehicle. This fare is for ${party.vehicleCount > 1 ? `${party.vehicleCount} × ` : party.vehicle === "estate" ? "an " : "a "}${RECOMMENDATION_VEHICLE_LABELS[party.vehicle]}.` });
  }
  if (o.vehicle && e.vehicle && o.vehicle !== e.vehicle) {
    checks.push({ code: "vehicle_changed", confirm: true, message: `The customer asked for ${RECOMMENDATION_VEHICLE_LABELS[e.vehicle]}. This fare is for ${RECOMMENDATION_VEHICLE_LABELS[o.vehicle]}.` });
  }
  if ((o.passengers !== undefined && e.passengers !== null && o.passengers !== e.passengers) || (o.suitcases !== undefined && e.suitcases !== null && o.suitcases !== e.suitcases)) {
    checks.push({ code: "party_changed", confirm: true, message: `The customer gave ${e.passengers ?? "no"} passengers and ${e.suitcases ?? "no"} suitcases. You changed this.` });
  }
  if (e.requests.length) {
    checks.push({ code: "requests", confirm: true, message: `The customer also wrote: “${e.requests.join("” “")}”. Nothing extra is charged for this.` });
  }
  const events = pricing.eventVenuePickups ?? [];
  let ordinaryVenueRate = false;
  let unexplainedPremium = false;
  // The customer's own event: the same name for a listed one, or their venue that day or night for a rule typed by hand.
  const words = (v: string) => ` ${v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  const ownEvent = (leg: RecommendedJourney["legs"][number]) => {
    if (!e.event) return false;
    if (leg.eventName) return leg.eventName.trim().toLowerCase() === e.event.title.trim().toLowerCase();
    const days = (Date.parse(`${leg.date}T00:00:00Z`) - Date.parse(`${e.event.date}T00:00:00Z`)) / 86_400_000;
    const venue = words(e.event.venue);
    return venue.trim() !== "" && (days === 0 || (days === 1 && leg.time < "06:00")) && [leg.pickup, leg.dropoff].some((a) => words(a).includes(venue));
  };
  for (const j of journeys) {
    for (const leg of j.legs) {
      if (leg.premium?.kind === "event" && !ownEvent(leg)) {
        ordinaryVenueRate = true;
        checks.push({
          code: "venue_rate", confirm: true, journeyKey: j.key,
          message: leg.eventName
            ? `A ${Math.round(leg.rate * 100)}% event collection rate was added because ${leg.pickup.split(",")[0]} is listed for "${leg.eventName}" that day. Check the customer is coming from that event.`
            : `A ${Math.round(leg.rate * 100)}% rate was added by your "${leg.premium.ruleName}" venue rule. Check this journey is for that event.`,
        });
      }
      if (leg.surchargeGbp === null && leg.rate > leg.normalRate) unexplainedPremium = true;
      const late = leg.rate > leg.normalRate ? null : lateEventCollection(leg, events);
      if (late) {
        checks.push({
          code: "late_event", confirm: true, journeyKey: j.key,
          message: `This ${leg.time} collection is after "${late.name}", but the event collection rate stopped at ${late.end.slice(11)}. Your normal rate was used.`,
        });
      }
    }
  }

  if (unexplainedPremium) {
    checks.push({ code: "premium_unclear", confirm: true, message: "A higher date or event rate may apply, but the calculator doesn't show which journey it was charged on. Check the fare." });
  }

  const apart = roundGbp(journeys.reduce((s, j) => s + j.fareGbp, 0));
  // Both ways with different addresses: the website's return discount, rounded once at the end like its own return fare.
  const discount = pair ? returnPairDiscountGbp(parts, pricing.returnDiscount.rate) : 0;
  const together = roundGbp(parts.reduce((s, x) => s + x.fareGbp, 0) - discount);
  const total = discount > 0
    ? roundGbp(((parts.some((x) => x.keepPence) ? together : roundCustomerPayableGbp(together)) + journeys.reduce((s, j) => s + j.airportAccessGbp, 0)) * party.vehicleCount)
    : apart;
  const savingGbp = roundGbp(apart - total);
  const returnDiscount = savingGbp > 0 ? { percent: Math.round(pricing.returnDiscount.rate * 1000) / 10, savingGbp } : null;
  const diff = e.customerPriceGbp === undefined ? null : fareDifference(e.customerPriceGbp, total);
  // Whether a route was remembered says nothing about the fare, so it can't make a saved price look out of date.
  const priced = journeys.map(({ routeReused: _routeReused, ...j }) => j);
  const resultDigest = await sha256Hex(canonicalJson({ party, journeys: priced, checks, total, ...(returnDiscount ? { returnDiscount } : {}) }));
  return {
    ...withSettings, status: "ready", journeys, checks, recommendedFareGbp: total, resultDigest, ...(returnDiscount ? { returnDiscount } : {}),
    settingsDigest: await sha256Hex(canonicalJson({ ...pricing, eventVenuePickups: undefined })),
    revision: await sha256Hex(canonicalJson({ enquiryDigest, choices: o, settings: await sha256Hex(settingsText), resultDigest })),
    incompleteFare: Boolean(o.priceWithoutStops && e.stops.length),
    notes: [...e.notes, ...(party.vehicleCount > 1 ? [`Each journey is priced for ${party.vehicleCount} vehicles.`] : [])],
    customerPrice: e.customerPriceGbp === undefined ? null : { gbp: e.customerPriceGbp, differenceGbp: diff!.gbp, differencePercent: diff!.percent },
    // Short notice: the card is held for the price the customer saw, so there is nothing to amend.
    decisionAllowed: e.source !== "short_notice",
    // Only premiums the calculator's own per-leg fares proved (others were cleared above), and never a venue rate that
    // may not be the customer's own event.
    premiumWording: ordinaryVenueRate ? null : suggestQuotationExplanation(journeys.map((j) => j.legs.map((l) => ({ leg: l.leg, date: l.date, time: l.time, premium: l.premium })))),
  };
}

export type QuotationBasis = {
  /** The recommendation's revision when the owner used it in the quotation form. */
  revision: string;
  /** His choices on the card (vehicle, passengers, luggage, airport access) when it was worked out. */
  overrides: unknown;
  /** The suggested explanation he put in the message, exactly as suggested, if he did. */
  explanation?: string;
  /** He confirmed the explanation still applies at a price other than the recommended fare. */
  explanationAtOwnPrice?: boolean;
};

/**
 * Checked on the server just before a Concerts & Events or Business Class quotation is sent, when the owner filled it
 * in from the recommended fare: the fare is worked out again now, and it must be the one he used. Nothing is saved.
 */
export async function revalidateQuotationBasis(
  env: FareRecommendationEnv,
  request: Request,
  reference: string,
  basis: QuotationBasis,
  quotation: { amountGbp: number; customerMessage: string },
  now = new Date(),
): Promise<{ ok: true; basis: BespokeQuoteSmartBasis } | { ok: false; code: string; error: string }> {
  if (!fareRecommendationsEnabled(env)) {
    return { ok: false, code: "recommendation_off", error: "Recommended fares are switched off, so the fare you used can't be checked. Nothing was sent. Type the price yourself to send it." };
  }
  const overrides = parseRecommendationOverrides(basis.overrides);
  const enquiry = await loadEnquiry(env, "bespoke", reference);
  if (!overrides.ok || !enquiry) return { ok: false, code: "recommendation_changed", error: "The recommended fare couldn't be checked again. Nothing was sent." };
  const r = await recommendFare(enquiry, overrides.value, env, request, now);
  if (r.status !== "ready" || r.recommendedFareGbp === null || !r.revision || r.revision !== basis.revision) {
    return {
      ok: false, code: "recommendation_changed",
      error: "The recommended fare, or the customer's details behind it, changed since you used it. Nothing was sent. Check the new fare and send again.",
    };
  }
  // Kept with the quotation, so the dashboard reopens the fare with the choices it was sent with.
  const kept: BespokeQuoteSmartBasis = {
    revision: r.revision, recommendedFareGbp: r.recommendedFareGbp, enquiryDigest: await sha256Hex(enquiryIdentity(enquiry)),
    overrides: overrides.value as BespokeQuoteSmartBasis["overrides"],
  };
  const message = quotation.customerMessage;
  const offPrice = Math.round(quotation.amountGbp * 100) !== Math.round(r.recommendedFareGbp * 100);
  if (basis.explanation) {
    if (!message.includes(basis.explanation)) return { ok: true, basis: kept }; // he removed or rewrote it: it's his own wording
    if (basis.explanation !== r.premiumWording) {
      return { ok: false, code: "explanation_changed", error: "The suggested explanation in your message no longer matches this fare. Nothing was sent. Remove or edit it, then send again." };
    }
    if (offPrice && basis.explanationAtOwnPrice !== true) {
      return { ok: false, code: "explanation_price", error: `The suggested explanation was for the recommended fare of £${r.recommendedFareGbp.toFixed(2)}. Nothing was sent. Confirm it still applies to your price, or remove it.` };
    }
  }
  return { ok: true, basis: kept };
}

/** The enquiry, and for Concerts & Events or Business Class the recommended fare its latest quotation was sent from. */
async function loadEnquiryAndSent(
  env: FareRecommendationEnv,
  source: RecommendationSource,
  reference: string,
): Promise<{ enquiry: RecommendationEnquiry; sent: { issuedAt: string; basis: BespokeQuoteSmartBasis } | null } | null> {
  if (source !== "bespoke") {
    const enquiry = await loadEnquiry(env, source, reference);
    return enquiry ? { enquiry, sent: null } : null;
  }
  if (!env.BESPOKE_QUOTE_COORDINATOR) return null;
  const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, reference);
  if (!record) return null;
  const q = record.quote;
  return { enquiry: enquiryFromBespoke(record), sent: q?.smartQuote ? { issuedAt: q.issuedAt, basis: q.smartQuote } : null };
}

async function loadEnquiry(env: FareRecommendationEnv, source: RecommendationSource, reference: string): Promise<RecommendationEnquiry | null> {
  if (source === "bespoke") {
    if (!env.BESPOKE_QUOTE_COORDINATOR) return null;
    const record = await getBespokeQuoteRecord(env.BESPOKE_QUOTE_COORDINATOR, reference);
    return record ? enquiryFromBespoke(record) : null;
  }
  const store = env.TRACKING_STORE;
  if (!store) return null;
  if (source === "website_request") {
    const job = await getBookingJob(store, reference);
    if (!job) return null;
    return enquiryFromBookingJob(job, job.sentQuoteReference ? await getA2aQuoteByReference(store, job.sentQuoteReference) : null);
  }
  if (source === "personal_quote") {
    const quote = await getA2aQuoteByReference(store, reference);
    return quote ? enquiryFromPersonalQuote(quote) : null;
  }
  const request = await getShortNoticeByReference(store, reference);
  return request && !request.awaitingCardHold ? enquiryFromShortNotice(request) : null;
}

/** The owner's private price lives in its own durable record, where saves happen one at a time. */
async function decisionStore<T>(env: FareRecommendationEnv, key: string, op: "get" | "apply", input?: FareDecisionInput): Promise<T> {
  const ns = env.BESPOKE_QUOTE_COORDINATOR!;
  const response = await ns.get(ns.idFromName(key)).fetch(`https://fare-decision/fare-decision-${op}`, { method: "POST", body: JSON.stringify(input ? { input } : {}) });
  if (!response.ok) throw new Error(`fare decision store ${response.status}`);
  return (await response.json()) as T;
}

export async function handleFareRecommendationRoute(
  request: Request,
  env: FareRecommendationEnv,
  headers: HeadersInit,
  now = new Date(),
): Promise<Response> {
  const respond = (body: unknown, status = 200) => {
    const h = new Headers(headers);
    h.set("Content-Type", "application/json");
    h.set("Cache-Control", "no-store");
    return new Response(JSON.stringify(body), { status, headers: h });
  };
  const url = new URL(request.url);
  const sub = ROUTE.exec(url.pathname)?.[1] ?? "";
  const checkOnly = sub === "check" && env.OWNER_FARE_RECOMMENDATIONS === "check";
  if (!fareRecommendationsEnabled(env) && !checkOnly) return respond({ error: "Not found" }, 404);
  if (url.searchParams.has("key")) return respond({ error: "Send the owner key in the X-Owner-Key header, not the URL." }, 400);
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized — owner access required." }, 401);
  // Elsewhere the driver key stands in for a missing owner key. Never here.
  if (!driverAuthStatus(env).hasOwnerKey || String(env.OWNER_ACCESS_KEY).trim() === String(env.DRIVER_ACCESS_KEY ?? "").trim()) {
    return respond({ error: "Recommended fares need a separate owner key.", code: "owner_key_required" }, 403);
  }
  if (sub === "status") return request.method === "GET" ? respond({ ok: true, enabled: true }) : respond({ error: "Method not allowed" }, 405);
  if (sub === "check" && request.method === "GET") return respond({ ok: true });
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  if (sub === "check") {
    const asked = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const trip = asked && typeof asked === "object" ? checkTrip(asked) : null;
    if (!trip) return respond({ error: "Enter a complete trip." }, 400);
    // Both sides run here, one after the other, each with its own look-ups. Neither can write to storage.
    const r = await recommendFare(enquiryFromBookingJob(trip), { airportAccess: "free" }, env, request, now, true);
    const website = await websiteAnswer(trip, env);
    const j = r.journeys[0];
    return respond({
      ok: true, website,
      recommended: !j || r.recommendedFareGbp === null
        ? { ok: false, message: r.missing[0]?.message ?? r.reason ?? "No recommended fare." }
        : {
            ok: true, fareGbp: r.recommendedFareGbp, calculatorFareGbp: j.calculatorFareGbp, routeMiles: j.routeMiles, routeReused: j.routeReused, pricingVersion: r.pricingVersion,
            used: {
              event: j.legs.some((l) => l.premium?.kind === "event"), return: j.legs.length === 2, fixed: j.corridorFare,
              minimum: j.lines.some((l) => l.label.startsWith("Airport minimum fare uplift")),
            },
          },
    });
  }
  if (!env.TRACKING_STORE || !env.BESPOKE_QUOTE_COORDINATOR) return respond({ error: "Storage is not configured" }, 503);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return respond({ error: "Invalid request." }, 400);
  const source = body.source as RecommendationSource;
  const reference = String(body.reference ?? "").trim();
  if (!(RECOMMENDATION_SOURCES as readonly unknown[]).includes(source) || !/^[A-Za-z0-9_-]{3,80}$/.test(reference)) {
    return respond({ error: "Enquiry not recognised." }, 400);
  }
  const overrides = parseRecommendationOverrides(body.overrides);
  if (!overrides.ok) return respond({ error: overrides.error }, 400);

  const loaded = await loadEnquiryAndSent(env, source, reference);
  const enquiry = loaded?.enquiry ?? null;
  if (!enquiry) return respond({ error: "Enquiry not found.", code: "enquiry_not_found" }, 404);
  const key = fareDecisionKey(source, reference);
  const saved = (await decisionStore<{ decision: FareDecisionRecord | null }>(env, key, "get")).decision;
  // Re-open with the choices the owner made last time, or the ones on his screen, but only while the customer's
  // details are still the ones he made them for. Otherwise start again from the new details. "Last time" is the
  // later of his saved private price and the quotation he sent from the recommended fare (19 Dec 2026).
  const digest = await sha256Hex(enquiryIdentity(enquiry));
  const asked = body.overrides !== undefined;
  const sent = loaded?.sent ?? null;
  const sentChoices = sent ? parseRecommendationOverrides(sent.basis.overrides) : null;
  const sentIsLatest = Boolean(sentChoices?.ok) && (!saved?.current || Date.parse(sent!.issuedAt) >= Date.parse(saved.current.at));
  const last = sentIsLatest && sentChoices?.ok
    ? { enquiryDigest: sent!.basis.enquiryDigest, overrides: sentChoices.value }
    : saved?.current ? { enquiryDigest: saved.current.enquiryDigest, overrides: saved.current.overrides } : null;
  const basis = asked ? body.enquiryDigest ?? digest : last?.enquiryDigest ?? digest;
  const choices = asked ? overrides.value : last?.overrides ?? {};
  const choicesDropped = basis !== digest && Object.keys(choices).length > 0;
  const inputs = choicesDropped ? {} : choices;
  const recommendation = await recommendFare(enquiry, inputs, env, request, now);
  const view = (record: FareDecisionRecord | null) => ({
    ok: true, recommendation, overrides: inputs, choicesDropped,
    decision: { version: record?.version ?? 0, current: record?.current ?? null, state: fareDecisionState(record, recommendation), settingsMoved: fareDecisionSettingsMoved(record, recommendation.settingsDigest) },
  });
  if (sub !== "decision") return respond(view(saved));

  const action = body.action;
  if (action !== "approve" && action !== "amend" && action !== "clear") return respond({ error: "Choose approve, amend or clear." }, 400);
  if (action === "clear") {
    if (!saved?.current) return respond({ error: "There is no saved price to remove.", code: "nothing_saved", ...view(saved), ok: false }, 409);
  } else {
    if (recommendation.status !== "ready" || recommendation.recommendedFareGbp === null || !recommendation.decisionAllowed) {
      return respond({ error: choicesDropped ? "The customer's details have changed. Check them and work the fare out again." : "There is no recommended fare to decide on yet.", code: "not_ready", ...view(saved), ok: false }, 409);
    }
    // The owner decides on exactly what he was looking at: details, choices, settings, charges and warnings.
    if (!recommendation.revision || body.expectedRevision !== recommendation.revision) {
      return respond({ error: "Something behind this fare has changed. Check it again before saving.", code: "fare_changed", ...view(saved), ok: false }, 409);
    }
    const confirmed = Array.isArray(body.confirmedChecks) ? body.confirmedChecks.map(String) : [];
    if (recommendation.checks.some((c) => c.confirm && !confirmed.includes(c.code))) {
      return respond({ error: "Tick each check before saving your price.", code: "checks_open", ...view(saved), ok: false }, 409);
    }
  }
  // Look at the enquiry once more, just before saving: it may have changed while the fare was being worked out.
  const latest = action === "clear" ? enquiry : await loadEnquiry(env, source, reference);
  if (!latest || latest.closedReason || (await sha256Hex(enquiryIdentity(latest))) !== digest) {
    return respond({ error: "The customer's details changed while you were saving. Check them again.", code: "fare_changed", ...view(saved), ok: false }, 409);
  }
  const result = await decisionStore<{ ok: boolean; code?: string; error?: string; decision: FareDecisionRecord | null }>(env, key, "apply", {
    action, expectedVersion: Number(body.expectedVersion ?? -1), sellingFareGbp: body.sellingFareGbp, reason: body.reason,
    recommendedFareGbp: recommendation.recommendedFareGbp ?? saved?.current?.recommendedFareGbp ?? 0, pricingVersion: recommendation.pricingVersion ?? 0,
    enquiryDigest: digest, resultDigest: recommendation.resultDigest ?? "", revision: recommendation.revision ?? "", settingsDigest: recommendation.settingsDigest ?? "", overrides: inputs,
    journeys: recommendation.journeys.map((j) => ({ key: j.key, label: j.label, fareGbp: j.fareGbp })),
    incompleteFare: recommendation.incompleteFare,
  });
  if (!result.ok) return respond({ error: result.error, code: result.code, ...view(result.decision), ok: false }, result.code === "invalid_price" ? 400 : 409);
  return respond(view(result.decision));
}
