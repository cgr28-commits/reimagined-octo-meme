/**
 * Quotation clarity (issue #1390): one place that turns what a quotation already knows into
 * - the outbound and return amounts after discount (shared/return-leg-breakdown.ts),
 * - the optional maximum-meter estimate (shared/ni-taxi-meter.ts), and
 * - the reassurance-first value message (shared/quote-value-message.ts),
 * so every channel that adopts it states the same figures for the same quotation.
 *
 * Read-only. It prices nothing, sends nothing and changes no setting. Not connected to any live
 * quotation, message, email or call yet: each channel is a separate, owner-approved step.
 */

import { extractPostcode, isNorthernIrelandText, isRepublicOfIrelandText } from "./address-validation";
import { isExecutiveVehicle } from "./executive-vehicle";
import {
  buildNiMeterComparison,
  isFestiveComparisonDate,
  type NiMeterComparison,
  type NiMeterJurisdiction,
  type NiMeterLegInput,
  type NiMeterOptions,
} from "./ni-taxi-meter";
import {
  hoursUntilQuotedPickup,
  quoteAirportNamedBy,
  quoteBenefitsForQuotedJourney,
  type QuoteBenefits,
  type QuotedJourneyFacts,
} from "./quote-benefits";
import { buildQuoteValueMessage, type QuoteValueMessage, type QuoteValueTrigger } from "./quote-value-message";
import {
  buildReturnLegBreakdown,
  validateOwnerEnteredLegAmounts,
  type OwnerEnteredLegAmounts,
  type ReturnLegBreakdown,
} from "./return-leg-breakdown";

/** Northern Ireland or the Republic of Ireland, for one end of a journey. "unknown" when it cannot be told safely. */
export function meterJurisdictionOf(end: {
  address?: string | null;
  countryCode?: string | null;
  airportCode?: string | null;
}): NiMeterJurisdiction {
  const code = String(end.airportCode ?? "").trim().toUpperCase() || quoteAirportNamedBy(end.address) || "";
  if (code === "DUB") return "ROI";
  if (code === "BFS" || code === "BHD" || code === "LDY") return "NI";
  const address = String(end.address ?? "").trim();
  const country = String(end.countryCode ?? "").trim().toUpperCase();
  const btPostcode = extractPostcode(address) != null;
  if (country === "IE") return btPostcode ? "unknown" : "ROI";
  if (btPostcode) return "NI";
  if (!address) return "unknown";
  const roi = isRepublicOfIrelandText(address);
  const ni = isNorthernIrelandText(address);
  // "Dublin Road, Belfast" reads as both: say unknown and give no estimate, never guess.
  if (roi && ni) return "unknown";
  if (roi) return "ROI";
  return ni ? "NI" : "unknown";
}

export type QuoteClarityJourney = QuotedJourneyFacts & {
  returnDate?: string | null;
  returnTime?: string | null;
  passengers?: number | null;
  /** Country codes from the address search, when the quotation kept them. */
  pickupCountryCode?: string | null;
  dropoffCountryCode?: string | null;
};

export type QuoteClarityInput = {
  trigger: QuoteValueTrigger;
  journey: QuoteClarityJourney;
  /** The fixed fare already quoted: what the customer pays. */
  fixedTotalGbp: number;
  /**
   * The quote engine's own figures for this quotation. Null for an owner-typed price and for any
   * record that did not keep them: no journey amount is then derived.
   */
  engine?: {
    outboundOneWayBeforeAccessGbp?: number | null;
    returnOneWayBeforeAccessGbp?: number | null;
    outboundFixedGbp?: number | null;
    returnFixedGbp?: number | null;
  } | null;
  /** Airport access charges in the quoted total, for each journey. */
  outboundAirportAccessGbp?: number | null;
  returnAirportAccessGbp?: number | null;
  /** Other fees in the quoted total that belong to one journey (Meet & Greet). Not part of the meter comparison. */
  outboundExtrasGbp?: number | null;
  returnExtrasGbp?: number | null;
  returnDiscountRate?: number | null;
  otherFareDiscountGbp?: number | null;
  wholePoundTotal?: boolean;
  displayedReturnSavingGbp?: number | null;
  /** Journey amounts the owner typed beside an owner-priced total. */
  ownerEnteredLegs?: { outboundGbp?: number | string | null; returnGbp?: number | string | null } | null;
  /** The passenger journey by road, from the quotation's own route. The return uses `returnRoute`, or the same route. */
  route?: { distanceKm?: number | null; durationMinutes?: number | null } | null;
  returnRoute?: { distanceKm?: number | null; durationMinutes?: number | null } | null;
  /** No owner-approved price exists yet: no price and no comparison are shown. */
  requestOnly?: boolean | null;
  meter?: Omit<NiMeterOptions, "executive" | "requestOnly">;
  /** See QuoteValueMessageInput.comparisonWhenFixedAbove. Default: leave the comparison out. */
  comparisonWhenFixedAbove?: "omit" | "show";
  now?: Date;
};

export type QuoteClarity = {
  legs: ReturnLegBreakdown | null;
  ownerLegs: OwnerEnteredLegAmounts | null;
  comparison: NiMeterComparison | null;
  benefits: QuoteBenefits;
  message: QuoteValueMessage;
  /**
   * A journey date is Christmas Eve, Christmas Day, New Year's Eve or New Year's Day: the first
   * quotation carries the comparison. Otherwise the comparison is only for a price objection.
   */
  festiveJourneyDate: boolean;
};

export function buildQuoteClarity(input: QuoteClarityInput): QuoteClarity | null {
  // Request-only journeys have no price until the owner approves one: nothing is shown.
  if (input.requestOnly === true) return null;
  const total = Number(input.fixedTotalGbp);
  if (!Number.isFinite(total) || !(total > 0)) return null;

  const journey = input.journey;
  const returnJourney = journey.returnJourney === true;
  const now = input.now ?? new Date();
  const benefits = quoteBenefitsForQuotedJourney(journey, now);

  const legs = returnJourney && input.engine
    ? buildReturnLegBreakdown({
        payableTotalGbp: total,
        outboundOneWayBeforeAccessGbp: input.engine.outboundOneWayBeforeAccessGbp,
        returnOneWayBeforeAccessGbp: input.engine.returnOneWayBeforeAccessGbp,
        outboundFixedGbp: input.engine.outboundFixedGbp,
        returnFixedGbp: input.engine.returnFixedGbp,
        outboundAirportAccessGbp: input.outboundAirportAccessGbp,
        returnAirportAccessGbp: input.returnAirportAccessGbp,
        outboundExtrasGbp: input.outboundExtrasGbp,
        returnExtrasGbp: input.returnExtrasGbp,
        returnDiscountRate: input.returnDiscountRate,
        otherFareDiscountGbp: input.otherFareDiscountGbp,
        wholePoundTotal: input.wholePoundTotal,
        displayedReturnSavingGbp: input.displayedReturnSavingGbp,
      })
    : null;
  const ownerLegs = returnJourney && !legs?.ok && input.ownerEnteredLegs
    ? validateOwnerEnteredLegAmounts({ totalGbp: total, outboundGbp: input.ownerEnteredLegs.outboundGbp, returnGbp: input.ownerEnteredLegs.returnGbp })
    : null;

  // One end of the journey each: the airport comes from the address first, then the quotation's flag.
  const flagged = String(journey.airportCode ?? "").trim().toUpperCase();
  const pickupEnd = meterJurisdictionOf({
    address: journey.pickupAddress,
    countryCode: journey.pickupCountryCode,
    airportCode: benefits.pickupAirport ?? (journey.fromAirport === true && !String(journey.pickupAddress ?? "").trim() ? flagged : ""),
  });
  const dropoffEnd = meterJurisdictionOf({
    address: journey.dropoffAddress,
    countryCode: journey.dropoffCountryCode,
    airportCode: benefits.dropoffAirport ?? (journey.fromAirport !== true && !String(journey.dropoffAddress ?? "").trim() ? flagged : ""),
  });

  const fixedOut = Number(input.engine?.outboundFixedGbp ?? 0) || 0;
  const fixedBack = Number(input.engine?.returnFixedGbp ?? 0) || 0;
  const accessOut = Number(input.outboundAirportAccessGbp ?? 0) || 0;
  const accessBack = Number(input.returnAirportAccessGbp ?? 0) || 0;
  const route = input.route ?? null;
  const returnRoute = input.returnRoute ?? route;
  const meterLegs: NiMeterLegInput[] = [
    {
      leg: returnJourney ? "outbound" : "single",
      date: journey.outboundDate,
      time: journey.outboundTime,
      distanceKm: route?.distanceKm,
      durationMinutes: route?.durationMinutes,
      origin: pickupEnd,
      destination: dropoffEnd,
      airportCollection: Boolean(benefits.pickupAirport),
      passengers: journey.passengers,
      likeForLikeChargesGbp: fixedOut + accessOut,
    },
    ...(returnJourney
      ? [{
          leg: "return" as const,
          date: journey.returnDate,
          time: journey.returnTime,
          distanceKm: returnRoute?.distanceKm,
          durationMinutes: returnRoute?.durationMinutes,
          origin: dropoffEnd,
          destination: pickupEnd,
          airportCollection: Boolean(benefits.dropoffAirport),
          passengers: journey.passengers,
          likeForLikeChargesGbp: fixedBack + accessBack,
        }]
      : []),
  ];
  const comparison = buildNiMeterComparison({
    legs: meterLegs,
    fixedTotalGbp: total,
    options: { ...(input.meter ?? {}), executive: isExecutiveVehicle(journey.vehicleType) },
  });
  const usable = comparison.legs.some((leg) => leg.ok) ? comparison : null;

  const message = buildQuoteValueMessage({
    trigger: input.trigger,
    fixedTotalGbp: total,
    returnJourney,
    legs,
    ownerLegs,
    comparison: usable,
    benefits,
    hoursUntilPickup: hoursUntilQuotedPickup(journey, now),
    comparisonWhenFixedAbove: input.comparisonWhenFixedAbove,
  });

  return {
    legs,
    ownerLegs,
    comparison: usable,
    benefits,
    message,
    festiveJourneyDate: isFestiveComparisonDate(journey.outboundDate) || (returnJourney && isFestiveComparisonDate(journey.returnDate)),
  };
}
