/**
 * Choose which fare the quote card may display after a party/vehicle/schedule change.
 * Worker-authoritative splits are used only when they belong to the current
 * passengers + suitcases + automatic vehicle + booked pickup schedule. Otherwise
 * the client pricing engine (liveQuote) must win immediately so a weekday fare
 * never paints on a Saturday pickup (or Saloon on Estate) while refresh is in flight.
 */

import type { WebsiteFareComparison } from "../../shared/website-fare-comparison";
import type { WebsiteQuoteOffer } from "../../shared/promotional-offer";

export type ServerFareScheduleParts = {
  outboundDate?: string;
  outboundTime?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
};

export type ServerFarePartyParts = {
  /** Only a binding fractional BFS vehicle floor preserves final pence. */
  preserveBfsMinimumPence?: boolean;
  journeyFareGbp: number;
  dublinTollsGbp?: number;
  airportFixedCostsGbp: number;
  nightWeekendSurchargeGbp?: number;
  nightWeekendSurchargeLabel?: string;
  nightWeekendSurchargeExplanation?: string;
  outboundOneWayBeforeAccessGbp?: number;
  returnOneWayBeforeAccessGbp?: number;
  /** Fixed costs inside each journey's fare above, never discounted. Kept for the two journey amounts of a return (#1390). */
  outboundFixedGbp?: number;
  returnFixedGbp?: number;
  amountGbp: number;
  vehicleType: string;
  passengers: number;
  suitcases: number;
  /** Opaque Worker signature. Absent while profitability protection is off. */
  quoteReceipt?: string;
  /** Festive meter comparison (#1405), with the two addresses it was worked out for. */
  fareComparison?: WebsiteFareComparison & { pickup: string; dropoff: string };
  /** Optional 10% saved-quote offer (#1407), with the two addresses it was worked out for. */
  savedQuoteOffer?: WebsiteQuoteOffer & { pickup: string; dropoff: string };
  /** Empty Run discount already in amountGbp. */
  emptyRunSavingGbp?: number;
  emptyRunNormalAmountGbp?: number;
  /** Cheaper pickup time. */
  emptyRunOffer?: {
    tripDate: string;
    tripTime: string;
    direction: "earlier" | "later";
    estimatedAmountGbp: number;
    estimatedSavingGbp: number;
  };
} & ServerFareScheduleParts;

function sameScheduleField(left?: string | null, right?: string | null): boolean {
  return String(left ?? "").trim() === String(right ?? "").trim();
}

export function serverFareAppliesToParty(
  parts: ServerFarePartyParts | null | undefined,
  party: {
    passengers: number | null;
    suitcases: number | null;
    vehicleType: string;
    outboundDate?: string | null;
    outboundTime?: string | null;
    returnJourney?: boolean;
    returnDate?: string | null;
    returnTime?: string | null;
  },
): boolean {
  if (!parts) return false;
  if (party.passengers == null || party.suitcases == null) return false;
  if (parts.passengers !== party.passengers) return false;
  if (parts.suitcases !== party.suitcases) return false;
  if (parts.vehicleType !== party.vehicleType) return false;
  if (
    party.outboundDate != null ||
    party.outboundTime != null ||
    party.returnJourney != null ||
    party.returnDate != null ||
    party.returnTime != null
  ) {
    if (!sameScheduleField(parts.outboundDate, party.outboundDate)) return false;
    if (!sameScheduleField(parts.outboundTime, party.outboundTime)) return false;
    if (Boolean(parts.returnJourney) !== Boolean(party.returnJourney)) return false;
    if (party.returnJourney) {
      if (!sameScheduleField(parts.returnDate, party.returnDate)) return false;
      if (!sameScheduleField(parts.returnTime, party.returnTime)) return false;
    }
  }
  return true;
}

export function resolveDisplayJourneyFareGbp(input: {
  liveJourneyFareGbp: number | null;
  liveAmountGbp: number | null;
  serverFareParts: ServerFarePartyParts | null | undefined;
  passengers: number | null;
  suitcases: number | null;
  vehicleType: string;
  outboundDate?: string | null;
  outboundTime?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
  returnTime?: string | null;
}): number | null {
  if (
    serverFareAppliesToParty(input.serverFareParts, {
      passengers: input.passengers,
      suitcases: input.suitcases,
      vehicleType: input.vehicleType,
      outboundDate: input.outboundDate,
      outboundTime: input.outboundTime,
      returnJourney: input.returnJourney,
      returnDate: input.returnDate,
      returnTime: input.returnTime,
    })
  ) {
    return input.serverFareParts!.journeyFareGbp;
  }
  if (input.liveJourneyFareGbp != null && Number.isFinite(input.liveJourneyFareGbp)) {
    return input.liveJourneyFareGbp;
  }
  if (input.liveAmountGbp != null && Number.isFinite(input.liveAmountGbp)) {
    return input.liveAmountGbp;
  }
  return null;
}
