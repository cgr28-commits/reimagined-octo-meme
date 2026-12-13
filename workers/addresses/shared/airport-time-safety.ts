/**
 * Airport time safety for system-suggested pickup times (Phase 0, owner instruction 12 Dec 2026).
 *
 * On an airport collection the time the customer gives is their FLIGHT ARRIVAL time. The booking
 * holds one time field, so applying a suggested time would overwrite the flight arrival time.
 * Until flight arrival and agreed collection time are stored separately, a journey that STARTS
 * at an airport gets no suggested time at all, earlier or later. Every other journey keeps the
 * suggestions it had before.
 *
 * This covers Smart Availability "nearby times", the Empty Run "cheaper time" offer and the
 * WhatsApp time buttons. It never changes availability, pricing or a booking.
 *
 * Pure functions. No KV, no network.
 */

import { matchServedAirportCode } from "./served-airports";

/** "none": no other time may be suggested. "any": suggestions are unchanged. */
export type TimeSuggestionRule = "none" | "any";

export type TimeSuggestionLeg = {
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  /** Airport code on a classic airport transfer (the non-address end). */
  airportCode?: string | null;
  /** Classic airport transfer direction: true = collection from the airport. */
  isFromAirport?: boolean | null;
  /** Set when the caller already knows (for example an airport typed as an address). */
  pickupIsAirport?: boolean | null;
};

export type SuggestedTime = { tripDate: string; tripTime: string };

/** A street or estate that merely has "Airport" in its name (Airport Road, Airport View…). */
const AIRPORT_NAMED_STREET =
  /\b(?:airport|aerfort|aerodrome)\s+(?:road|rd|street|st|avenue|ave|drive|dr|lane|ln|view|way|park|close|court|gardens|terrace|crescent|business|industrial|retail)\b/i;

/**
 * True for a served airport (BFS, BHD, DUB, LDY) or any other label naming an airport.
 * Deliberately broad: a wrong "yes" only withholds a suggestion, it never changes a booking.
 */
export function looksLikeAirportLabel(label?: string | null): boolean {
  const text = String(label ?? "").trim();
  if (!text) return false;
  if (matchServedAirportCode(text)) return true;
  if (!/\b(?:airport|aerfort|aerodrome)\b/i.test(text)) return false;
  return !AIRPORT_NAMED_STREET.test(text);
}

/** True when the journey is (or may be) a collection from an airport. */
export function legStartsAtAirport(leg: TimeSuggestionLeg): boolean {
  if (leg.isFromAirport === true || leg.pickupIsAirport === true || looksLikeAirportLabel(leg.pickupLabel)) return true;
  // An airport transfer whose direction is unknown is treated as a collection.
  return Boolean(String(leg.airportCode ?? "").trim()) && typeof leg.isFromAirport !== "boolean";
}

/** Which suggested times this journey may be shown. */
export function timeSuggestionRuleForLeg(leg: TimeSuggestionLeg): TimeSuggestionRule {
  return legStartsAtAirport(leg) ? "none" : "any";
}

/** The suggested times that may be shown under a rule. */
export function filterSuggestedTimes<T extends SuggestedTime>(rule: TimeSuggestionRule, candidates: readonly T[]): T[] {
  return rule === "none" ? [] : candidates.slice();
}
