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
  type NiMeterVerifiedCharge,
} from "./ni-taxi-meter";
import {
  hoursUntilQuotedPickup,
  quoteAirportNamedBy,
  quoteBenefitsForQuotedJourney,
  type QuoteBenefits,
  type QuotedJourneyFacts,
} from "./quote-benefits";
import {
  buildQuoteValueMessage,
  type QuotePickupPositioning,
  type QuoteValueMessage,
  type QuoteValueTrigger,
} from "./quote-value-message";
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
  /**
   * The jurisdiction the server resolved an end to, from its own map position for the address.
   * Used only where the address itself cannot tell ("unknown"); what the text says is never overridden.
   */
  pickupResolvedSide?: "NI" | "ROI" | null;
  dropoffResolvedSide?: "NI" | "ROI" | null;
};

export type QuoteClarityStatus = "bookable" | "awaiting_owner_approval" | "expired";

/**
 * What the server's own record of a quotation says about the driver's travel to the pickup
 * (owner refinement, 29 Dec 2026). Every field comes from the server: the quote engine's result as
 * the Worker stored it. Nothing here is worked out from an address, a distance or a price, and a
 * browser never supplies it. The amount, the mileage and the base address are never kept with the
 * quotation or shown to a customer.
 */
export type QuotePositioningRecord = {
  /**
   * True only when the drive-to-pickup charge is actually inside the quoted fare. False when none was
   * applied: the charge is switched off, the address is inside the free radius, the route could not be
   * measured, or a corridor fare replaced the mileage fare and the charge with it. Yes or no only: the
   * amount and the mileage are not kept with a quotation.
   */
  chargeInFare?: boolean | null;
  /**
   * The end of the journey the charge was measured to. "pickup": the passenger's pickup is that end
   * (an address to an airport; an address-to-address journey whose pickup is the further end).
   * "dropoff": it is the drop-off (a collection at an airport). The wording is about reaching the
   * pickup, so on a one-way journey only "pickup" supports it.
   */
  measuredTo?: "pickup" | "dropoff" | null;
  /**
   * How the quoted fare was set. Only "engine" (the normal fare from the quote engine) supports the
   * wording. A Smart Journey or Empty Run fare rests on a driver already on the way, a special price
   * is not the engine's fare, and an owner-typed price has no record of what it includes.
   */
  fareBasis?: "engine" | "smart_journey" | "special_price" | "owner_entered" | null;
};

/**
 * "from_belfast" when the record supports saying that the fixed quote allows for the travel to
 * reach an out-of-area pickup. Null in every other case, including any missing field: a pickup
 * outside Belfast is never assumed to have a driver starting there.
 */
export function pickupPositioningFact(record: QuotePositioningRecord | null | undefined, returnJourney: boolean): QuotePickupPositioning {
  if (!record || record.fareBasis !== "engine") return null;
  if (record.chargeInFare !== true) return null;
  if (record.measuredTo !== "pickup" && record.measuredTo !== "dropoff") return null;
  // A return collects at both ends in turn, so one of its two pickups is the end the charge was measured to.
  if (returnJourney) return "from_belfast";
  return record.measuredTo === "pickup" ? "from_belfast" : null;
}

export type QuoteClarityInput = {
  trigger: QuoteValueTrigger;
  journey: QuoteClarityJourney;
  /**
   * The amount the customer pays for this quotation as it stands now: the existing approved amount,
   * after any offer the existing rules have already applied. Never recalculated here.
   */
  fixedTotalGbp: number;
  /**
   * Where the quotation stands. Only "bookable" (an instant quotation, or an owner-approved one,
   * still inside its validity) shows anything. "awaiting_owner_approval" and "expired" show nothing:
   * no price, no comparison and no booking line.
   */
  status: QuoteClarityStatus;
  /** The customer already holds a link that books this quotation. Only then is the "book online" line written. */
  bookingLinkAvailable?: boolean;
  /**
   * The quote engine's own figures for this quotation. Null for an owner-typed price and for any
   * record that did not keep them: no journey amount is then derived. Every figure has to be
   * present; a missing one is never read as zero.
   */
  engine?: {
    outboundOneWayBeforeAccessGbp?: number | null;
    returnOneWayBeforeAccessGbp?: number | null;
    outboundFixedGbp?: number | null;
    returnFixedGbp?: number | null;
  } | null;
  /** Airport access charges in the quoted total, for each journey. 0 only when the journey has none; missing means not known. */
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
  /** The outbound passenger journey by road, from the quotation's own route. */
  route?: { distanceKm?: number | null; durationMinutes?: number | null } | null;
  /** The return journey's own route. The outbound route is never assumed for it. */
  returnRoute?: { distanceKm?: number | null; durationMinutes?: number | null } | null;
  /**
   * True only when the return is the same two places in reverse AND the quotation priced it on the
   * same road distance, so the outbound route is the verified route back. Without it, and without
   * `returnRoute`, the return has no route and the quotation gets no estimate.
   */
  returnIsOutboundReversed?: boolean;
  /**
   * Charges a metered taxi would pass on at cost for each journey, each checked against its
   * published source. None by default: our own tolls and airport allowance is never used for this.
   */
  verifiedMeterCharges?: { outbound?: NiMeterVerifiedCharge | null; return?: NiMeterVerifiedCharge | null } | null;
  /** No owner-approved price exists yet: no price and no comparison are shown. */
  requestOnly?: boolean | null;
  meter?: Omit<NiMeterOptions, "executive" | "requestOnly">;
  /** See QuoteValueMessageInput.comparisonWhenFixedAbove. Default: show the estimate whichever is higher. */
  comparisonWhenFixedAbove?: "show" | "omit";
  /**
   * The server's record of the driver's travel to the pickup. Missing: nothing is said about it.
   * It only decides one sentence of wording. It is never an input to the meter estimate, which is
   * worked out on the passenger journey alone (`route` and `returnRoute`).
   */
  positioning?: QuotePositioningRecord | null;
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
  // A price that is waiting for the owner, or has expired, is not restated, compared or linked.
  if (input.status !== "bookable") return null;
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
  const orResolved = (fromText: NiMeterJurisdiction, resolved: "NI" | "ROI" | null | undefined): NiMeterJurisdiction =>
    fromText === "unknown" && (resolved === "NI" || resolved === "ROI") ? resolved : fromText;
  const pickupEnd = orResolved(meterJurisdictionOf({
    address: journey.pickupAddress,
    countryCode: journey.pickupCountryCode,
    airportCode: benefits.pickupAirport ?? (journey.fromAirport === true && !String(journey.pickupAddress ?? "").trim() ? flagged : ""),
  }), journey.pickupResolvedSide);
  const dropoffEnd = orResolved(meterJurisdictionOf({
    address: journey.dropoffAddress,
    countryCode: journey.dropoffCountryCode,
    airportCode: benefits.dropoffAirport ?? (journey.fromAirport !== true && !String(journey.dropoffAddress ?? "").trim() ? flagged : ""),
  }), journey.dropoffResolvedSide);

  // Our own tolls and airport charges for each journey, exactly as the quotation holds them. They say
  // what the estimate leaves out; they are never added to it. Not known unless both parts are present.
  const ownCharges = (fixed: number | null | undefined, access: number | null | undefined): number | null =>
    typeof fixed === "number" && Number.isFinite(fixed) && fixed >= 0 && typeof access === "number" && Number.isFinite(access) && access >= 0
      ? fixed + access
      : null;
  const route = input.route ?? null;
  // The outbound route is the route back only when the caller has verified that it is.
  const returnRoute = input.returnRoute ?? (input.returnIsOutboundReversed === true ? route : null);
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
      chargesInOurQuoteGbp: ownCharges(input.engine?.outboundFixedGbp, input.outboundAirportAccessGbp),
      verifiedMeterCharge: input.verifiedMeterCharges?.outbound ?? null,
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
          chargesInOurQuoteGbp: ownCharges(input.engine?.returnFixedGbp, input.returnAirportAccessGbp),
          verifiedMeterCharge: input.verifiedMeterCharges?.return ?? null,
        }]
      : []),
  ];
  const comparison = buildNiMeterComparison({
    legs: meterLegs,
    fixedTotalGbp: total,
    // The labelled bank-holiday illustration is part of the comparison unless a caller turns it off (owner, 29 Dec 2026).
    options: { includeRate3Illustration: true, ...(input.meter ?? {}), executive: isExecutiveVehicle(journey.vehicleType) },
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
    bookingLinkAvailable: input.bookingLinkAvailable === true,
    comparisonWhenFixedAbove: input.comparisonWhenFixedAbove,
    pickupPositioning: pickupPositioningFact(input.positioning, returnJourney),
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
