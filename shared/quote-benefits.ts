/**
 * Journey benefits shown with a quotation: one source for every channel (owner, 19 Dec 2026).
 *
 * WhatsApp quotes, Quick Quote replies, follow-ups, emails, the website and the phone assistant
 * each had their own wording and their own idea of which way the journey runs. This module works
 * the facts out once, so every channel lists the same benefits for the same journey.
 *
 * Owner rules:
 * - Airport collection: flight monitoring and up to 60 minutes' complimentary waiting from landing.
 * - Any other collection: 10 minutes' complimentary waiting.
 * - Return journeys: the right allowance for each direction. Airport to airport: airport rules.
 * - Belfast International / Belfast City terminal access only when it is part of the quoted fare
 *   (the dashboard switch, or the charge on the quote itself). Business Class collections keep
 *   their Meet & Greet.
 * - Dublin Airport: pick-up parking and road tolls on collections, road tolls on departures.
 * - Free cancellation only while the 24-hour window is still open for this pickup.
 * - Terminal access is never described as fast track or priority security.
 *
 * Which end is an airport comes from the pickup and destination ADDRESSES first. The airport code
 * and direction flags only fill in for an address that is missing. A flag that says "airport" for an
 * end whose address is plainly somewhere else is not trusted: that end gets no airport benefit, and
 * when it is a pickup the general waiting policy is shown instead of a specific promise.
 *
 * Fare inclusions (terminal access, Dublin parking and tolls) are only listed for the airport visits
 * the fare was actually priced for, so nothing is advertised that the fare does not contain.
 *
 * Wording only. Never changes a price, a setting or a booking rule.
 */

import { getAirportLegFixedCosts } from "./airport-fixed-costs";
import { isExecutiveVehicle } from "./executive-vehicle";
import { resolveExpressDropOffLegs } from "./express-drop-off";
import { matchServedAirportCode, type ServedAirportCode } from "./served-airports";
import { parseLondonLocalDateTime } from "./uk-time";

export type QuoteBenefitAirportCode = ServedAirportCode;

/** Pickups under this many hours away can no longer be cancelled for a refund. */
export const FREE_CANCELLATION_WINDOW_HOURS = 24;
export const AIRPORT_WAITING_MINUTES = 60;
export const ADDRESS_WAITING_MINUTES = 10;

export type QuoteBenefitsInput = {
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
  /** Airport code on the quote (BFS, BHD, DUB, LDY) and which way the outward journey runs. */
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  /** Website airport-to-airport quotes carry both airports explicitly. */
  isAirportToAirport?: boolean | null;
  pickupAirportCode?: string | null;
  dropoffAirportCode?: string | null;
  /** Belfast terminal access is part of the quoted fare for every Belfast airport visit priced. */
  belfastTerminalAccessIncluded?: boolean | null;
  /** Business Class: Meet & Greet in Arrivals is part of its fare on airport collections. */
  executive?: boolean | null;
  /** The owner still has to confirm the price: no fare inclusion is promised yet. */
  priceToBeConfirmed?: boolean | null;
  /** Hours from now until the first pickup. Missing: the date and time are not chosen yet. */
  hoursUntilPickup?: number | null;
  /** Cross-border road tolls in the quoted fare, for journeys that do not use Dublin Airport. */
  tollsGbp?: number | null;
};

export type QuoteAirportVisitService = "pick-up" | "drop-off";

export type QuoteBenefitVisit = {
  leg: "outbound" | "return";
  service: QuoteAirportVisitService;
  airportCode: QuoteBenefitAirportCode;
  /** The fare was priced for this visit, so its inclusions may be listed. */
  priced: boolean;
};

/**
 * airport: every pickup is at an airport. address: none is. both: a return with one of each.
 * unverified: the quote is flagged as an airport pickup but the pickup address is somewhere else.
 */
export type QuoteWaitingKind = "airport" | "address" | "both" | "unverified";

export type QuoteBenefitId =
  | "fixed-price"
  | "driver"
  | "meet-greet"
  | "terminal-access"
  | "dublin-airport"
  | "derry-airport"
  | "tolls"
  | "flight-monitoring"
  | "waiting"
  | "cancellation";

export type QuoteBenefit = { id: QuoteBenefitId; text: string };

export type QuoteBenefits = {
  /** Airport at each end of the outward journey, after checking the addresses. */
  pickupAirport: QuoteBenefitAirportCode | null;
  dropoffAirport: QuoteBenefitAirportCode | null;
  /** The flags named an airport at an end whose address is somewhere else. */
  flagsDisagree: boolean;
  visits: QuoteBenefitVisit[];
  waiting: QuoteWaitingKind;
  flightMonitoring: boolean;
  /** False when the pickup is already inside the 24-hour window. */
  freeCancellationAvailable: boolean;
  /** In display order. */
  benefits: QuoteBenefit[];
};

const AIRPORT_NAMES: Record<QuoteBenefitAirportCode, string> = {
  BFS: "Belfast International",
  BHD: "Belfast City Airport",
  DUB: "Dublin Airport",
  LDY: "City of Derry Airport",
};

function normaliseCode(value: string | null | undefined): QuoteBenefitAirportCode | null {
  const code = String(value ?? "").trim().toUpperCase();
  return code === "BFS" || code === "BHD" || code === "DUB" || code === "LDY" ? code : null;
}

/** Somewhere that carries an airport's name but is not the airport: a hotel beside it, for example. */
const OTHER_PREMISES =
  /\b(?:hotel|inn|lodge|hostel|aparthotel|apartments?|guest\s?house|b\s?&\s?b|bed and breakfast|suites?)\b/i;
/** A part of the airport named first: "Terminal 1, Dublin Airport", "Arrivals, Belfast City Airport". */
const AIRPORT_AREA_FIRST =
  /^(?:terminal\s*\d|t\s?[12]\b|arrivals?\b|departures?\b|(?:long|short)[\s-]?stay\b|car park\b|drop[\s-]?off\b|pick[\s-]?up\b|express\b|meeting point\b)/i;
/** "12 Main Street", "122D Steeple Road": a street address, whatever town or road name follows. */
const STREET_NUMBER_FIRST = /^\d+[a-z]?\s+\S/i;
/** "Aldergrove Road": a road that shares a name with an airport's village. */
const STREET_NAME_ONLY =
  /\b(?:road|rd|street|st|avenue|ave|lane|drive|gardens|close|court|crescent|way|terrace|place|square|hill|grove|park)\.?$/i;

function otherAirportName(text: string): QuoteBenefitAirportCode | null {
  if (/^(?:bfs|bhd|dub|ldy)$/i.test(text)) return text.toUpperCase() as QuoteBenefitAirportCode;
  if (/\b(?:derry|londonderry)\b.*\bairport\b/i.test(text)) return "LDY";
  if (/\bbelfast\s+int(?:'?l|ernational)?\b\.?(?:\s+airport)?/i.test(text)) return "BFS";
  if (/\bgeorge best\b.*\bairport\b/i.test(text)) return "BHD";
  if (/\b(?:belfast\s+)?city airport\b/i.test(text) && !/\b(?:london|dublin|derry)\b/i.test(text)) return "BHD";
  if (/\bdublin\b.*\b(?:t\s?[12]|terminal\s*[12])\b/i.test(text) || /\b(?:t\s?[12]|terminal\s*[12])\b.*\bdublin\b/i.test(text)) {
    return "DUB";
  }
  return null;
}

/**
 * The airport this address is, or null. Stricter than the pricing lookup on purpose: a hotel at
 * the airport, a house in Aldergrove village and an office on Airport Road are ordinary pickups
 * (10 minutes, no flight to monitor), even though their text mentions an airport.
 */
export function quoteAirportNamedBy(address: string | null | undefined): QuoteBenefitAirportCode | null {
  const value = String(address ?? "").replace(/\s+/g, " ").trim();
  if (!value) return null;
  const first = value.split(",")[0]!.trim();
  if (OTHER_PREMISES.test(first) || STREET_NUMBER_FIRST.test(first)) return null;
  const areaFirst = AIRPORT_AREA_FIRST.test(first);
  if (!areaFirst && !/\bairport\b/i.test(first) && STREET_NAME_ONLY.test(first)) return null;
  const text = areaFirst ? value : first;
  if (OTHER_PREMISES.test(text)) return null;
  return matchServedAirportCode(text) ?? otherAirportName(text);
}

type ResolvedEnd = { airport: QuoteBenefitAirportCode | null; claimedOnly: boolean };

function resolveEnd(address: string | null | undefined, claimed: QuoteBenefitAirportCode | null): ResolvedEnd {
  const named = quoteAirportNamedBy(address);
  if (named) return { airport: named, claimedOnly: false };
  const known = Boolean(String(address ?? "").trim());
  if (!known) return { airport: claimed, claimedOnly: false };
  return { airport: null, claimedOnly: Boolean(claimed) };
}

function visitsFor(
  pickup: QuoteBenefitAirportCode | null,
  dropoff: QuoteBenefitAirportCode | null,
  returnJourney: boolean,
): Array<Omit<QuoteBenefitVisit, "priced">> {
  const rows: Array<Omit<QuoteBenefitVisit, "priced">> = [];
  if (pickup) rows.push({ leg: "outbound", service: "pick-up", airportCode: pickup });
  if (dropoff) rows.push({ leg: "outbound", service: "drop-off", airportCode: dropoff });
  if (returnJourney) {
    if (dropoff) rows.push({ leg: "return", service: "pick-up", airportCode: dropoff });
    if (pickup) rows.push({ leg: "return", service: "drop-off", airportCode: pickup });
  }
  return rows;
}

const NO_EXTRA_ACCESS = "no additional airport access charges";
const NO_EXTRA = "no additional charges";

function joinServices(dropoff: boolean, pickup: boolean): string {
  return dropoff && pickup ? "drop-off and pick-up" : pickup ? "pick-up" : "drop-off";
}

/** The journey's benefits, from its addresses, its flags and what its fare contains. */
export function resolveQuoteBenefits(input: QuoteBenefitsInput): QuoteBenefits {
  const returnJourney = input.returnJourney === true;
  const flag = normaliseCode(input.airportCode);
  const a2a = input.isAirportToAirport === true;
  const flaggedPickup = a2a ? normaliseCode(input.pickupAirportCode) : flag && input.fromAirport === true ? flag : null;
  const flaggedDropoff = a2a ? normaliseCode(input.dropoffAirportCode) : flag && input.fromAirport !== true ? flag : null;

  // One airport cannot be both ends: when an address already places the flagged airport at the
  // other end, the flag only had the direction wrong.
  const namedPickup = quoteAirportNamedBy(input.pickupAddress);
  const namedDropoff = quoteAirportNamedBy(input.dropoffAddress);
  const claimedPickup = !a2a && flaggedPickup && namedDropoff === flaggedPickup && !namedPickup ? null : flaggedPickup;
  const claimedDropoff = !a2a && flaggedDropoff && namedPickup === flaggedDropoff && !namedDropoff ? null : flaggedDropoff;

  const pickupEnd = resolveEnd(input.pickupAddress, claimedPickup);
  const dropoffEnd = resolveEnd(input.dropoffAddress, claimedDropoff);
  const flagsDisagree =
    (Boolean(flag) || a2a) && (flaggedPickup !== pickupEnd.airport || flaggedDropoff !== dropoffEnd.airport);

  // The visits the fare was priced for: the flagged airport and direction (or both named airports).
  const pricedVisits = a2a
    ? visitsFor(normaliseCode(input.pickupAirportCode), normaliseCode(input.dropoffAirportCode), returnJourney)
    : flag
      ? visitsFor(input.fromAirport === true ? flag : null, input.fromAirport === true ? null : flag, returnJourney)
      : [];
  const isPriced = (visit: Omit<QuoteBenefitVisit, "priced">) =>
    pricedVisits.some(
      (row) => row.leg === visit.leg && row.service === visit.service && row.airportCode === visit.airportCode,
    );
  const visits: QuoteBenefitVisit[] = visitsFor(pickupEnd.airport, dropoffEnd.airport, returnJourney).map((visit) => ({
    ...visit,
    priced: isPriced(visit),
  }));

  // Waiting: one status per pickup (the return's pickup is the outward destination).
  const pickupStatus = (end: ResolvedEnd) => (end.airport ? "airport" : end.claimedOnly ? "unverified" : "address");
  const statuses = [pickupStatus(pickupEnd), ...(returnJourney ? [pickupStatus(dropoffEnd)] : [])];
  const waiting: QuoteWaitingKind = statuses.includes("unverified")
    ? "unverified"
    : statuses.every((status) => status === "airport")
      ? "airport"
      : statuses.every((status) => status === "address")
        ? "address"
        : "both";
  const flightMonitoring = statuses.includes("airport");

  const hours = input.hoursUntilPickup;
  const freeCancellationAvailable = !(typeof hours === "number" && Number.isFinite(hours) && hours < FREE_CANCELLATION_WINDOW_HOURS);

  const benefits: QuoteBenefit[] = [
    { id: "fixed-price", text: "Fixed price – no increase for traffic delays" },
    { id: "driver", text: "Pre-booked driver" },
  ];

  const airportsVisited = new Set(visits.map((visit) => visit.airportCode));
  const named = (code: QuoteBenefitAirportCode, text: string) =>
    airportsVisited.size > 1 ? `${AIRPORT_NAMES[code]} ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
  const executive = input.executive === true;
  const inclusions = input.priceToBeConfirmed !== true;

  // Business Class: Meet & Greet in Arrivals on a real airport collection (part of its fare).
  const meetGreetAt = new Set<QuoteBenefitAirportCode>();
  if (executive && inclusions) {
    for (const visit of visits) {
      if (visit.service !== "pick-up" || visit.airportCode === "LDY" || meetGreetAt.has(visit.airportCode)) continue;
      meetGreetAt.add(visit.airportCode);
      benefits.push({
        id: "meet-greet",
        text:
          airportsVisited.size > 1
            ? `Meet & Greet in Arrivals at ${AIRPORT_NAMES[visit.airportCode]}, included with Business Class`
            : "Meet & Greet in Arrivals, included with Business Class",
      });
    }
  }

  if (inclusions) {
    // Belfast International / Belfast City: only when the access charge is in the quoted fare.
    if (input.belfastTerminalAccessIncluded === true) {
      for (const code of ["BFS", "BHD"] as const) {
        const priced = visits.filter((visit) => visit.airportCode === code && visit.priced);
        const pickup = priced.some((visit) => visit.service === "pick-up") && !meetGreetAt.has(code);
        const dropoff = priced.some((visit) => visit.service === "drop-off");
        if (!pickup && !dropoff) continue;
        benefits.push({
          id: "terminal-access",
          text: `${named(code, `Terminal ${joinServices(dropoff, pickup)} included`)} – ${NO_EXTRA_ACCESS}`,
        });
      }
    }

    // Dublin Airport: the fare always carries its configured pick-up parking and toll allowances.
    const dublin = visits.filter((visit) => visit.airportCode === "DUB" && visit.priced);
    const dublinPickup = dublin.some((visit) => visit.service === "pick-up");
    const dublinDropoff = dublin.some((visit) => visit.service === "drop-off");
    const pickupCosts = getAirportLegFixedCosts("DUB", true);
    const dropoffCosts = getAirportLegFixedCosts("DUB", false);
    const parking = dublinPickup && (pickupCosts?.parkingAllowanceGbp ?? 0) > 0;
    const tolls =
      (dublinPickup && (pickupCosts?.tollAllowanceGbp ?? 0) > 0) ||
      (dublinDropoff && (dropoffCosts?.tollAllowanceGbp ?? 0) > 0);
    if (parking && tolls) {
      benefits.push({ id: "dublin-airport", text: `Dublin Airport pick-up parking and road tolls included – ${NO_EXTRA}` });
    } else if (parking) {
      benefits.push({ id: "dublin-airport", text: `Dublin Airport pick-up parking included – ${NO_EXTRA}` });
    } else if (tolls) {
      benefits.push({
        id: "dublin-airport",
        text: dublinPickup ? `Road tolls included – ${NO_EXTRA}` : `Road tolls to Dublin Airport included – ${NO_EXTRA}`,
      });
    }

    // City of Derry Airport: its small pick-up and drop-off charges are in the fare.
    const derry = visits.filter((visit) => visit.airportCode === "LDY" && visit.priced);
    const derryPickup = derry.some((visit) => visit.service === "pick-up") && (getAirportLegFixedCosts("LDY", true)?.totalGbp ?? 0) > 0;
    const derryDropoff = derry.some((visit) => visit.service === "drop-off") && (getAirportLegFixedCosts("LDY", false)?.totalGbp ?? 0) > 0;
    if (derryPickup || derryDropoff) {
      benefits.push({
        id: "derry-airport",
        text: `City of Derry Airport ${joinServices(derryDropoff, derryPickup)} included – ${NO_EXTRA_ACCESS}`,
      });
    }

    if (!dublin.length && (input.tollsGbp ?? 0) > 0) {
      benefits.push({ id: "tolls", text: `Cross-border road tolls included – ${NO_EXTRA}` });
    }
  }

  if (flightMonitoring) {
    benefits.push({
      id: "flight-monitoring",
      text: waiting === "both" ? "Flight monitoring on your airport collection" : "Flight monitoring",
    });
  }

  const airportWaiting = (capital: boolean) =>
    `${capital ? "Up" : "up"} to ${AIRPORT_WAITING_MINUTES} minutes' complimentary waiting from landing`;
  const addressWaiting = `${ADDRESS_WAITING_MINUTES} minutes' complimentary waiting at your pickup address`;
  if (waiting === "airport") {
    benefits.push({ id: "waiting", text: airportWaiting(true) });
  } else if (waiting === "address") {
    benefits.push({ id: "waiting", text: addressWaiting });
  } else if (waiting === "both") {
    // A return with one of each: say which direction each allowance belongs to.
    const line = (label: string, status: string) =>
      `${label} journey: ${status === "airport" ? airportWaiting(false) : addressWaiting}`;
    benefits.push({ id: "waiting", text: line("Outward", statuses[0]!) });
    benefits.push({ id: "waiting", text: line("Return", statuses[1]!) });
  } else {
    // The flags and the pickup address disagree: state the policy, promise nothing specific.
    benefits.push({
      id: "waiting",
      text: `${airportWaiting(true)} on airport collections, ${ADDRESS_WAITING_MINUTES} minutes at other pickups`,
    });
  }

  if (freeCancellationAvailable) {
    benefits.push({
      id: "cancellation",
      text: `Free cancellation up to ${FREE_CANCELLATION_WINDOW_HOURS} hours before collection`,
    });
  }

  return {
    pickupAirport: pickupEnd.airport,
    dropoffAirport: dropoffEnd.airport,
    flagsDisagree,
    visits,
    waiting,
    flightMonitoring,
    freeCancellationAvailable,
    benefits,
  };
}

/** "✓ Fixed price – no increase for traffic delays", one line per benefit. */
export function formatQuoteBenefitLines(benefits: QuoteBenefits | readonly QuoteBenefit[]): string[] {
  const list = Array.isArray(benefits) ? (benefits as readonly QuoteBenefit[]) : (benefits as QuoteBenefits).benefits;
  return list.map((benefit) => `✓ ${benefit.text}`);
}

/** What a stored quotation knows about its journey (Quick Quote records, WhatsApp drafts). */
export type QuotedJourneyFacts = {
  pickupAddress?: string | null;
  dropoffAddress?: string | null;
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  outboundDate?: string | null;
  outboundTime?: string | null;
  vehicleType?: string | null;
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  terminalAccessIncluded?: boolean | null;
  terminalAccessFeesGbp?: { bfsGbp: number; bhdGbp: number } | null;
};

/** Only the fields the benefits need, for keeping with a follow-up or passing between modules. */
export function pickQuotedJourneyFacts(journey: QuotedJourneyFacts): QuotedJourneyFacts {
  return {
    pickupAddress: journey.pickupAddress,
    dropoffAddress: journey.dropoffAddress,
    airportCode: journey.airportCode ?? null,
    fromAirport: journey.fromAirport,
    returnJourney: journey.returnJourney,
    outboundDate: journey.outboundDate,
    outboundTime: journey.outboundTime,
    vehicleType: journey.vehicleType,
    expressDropOffSelected: journey.expressDropOffSelected,
    expressDropOffFee: journey.expressDropOffFee,
    terminalAccessIncluded: journey.terminalAccessIncluded,
    terminalAccessFeesGbp: journey.terminalAccessFeesGbp,
  };
}

/**
 * Belfast terminal access is in this quotation's fare: quoted while the owner's switch was on, or
 * the access charge for every Belfast airport visit is on the quote itself.
 */
export function quotedJourneyIncludesBelfastTerminalAccess(journey: QuotedJourneyFacts): boolean {
  if (journey.terminalAccessIncluded === true) return true;
  if (journey.expressDropOffSelected !== true) return false;
  const fullFee = resolveExpressDropOffLegs({
    airportCode: journey.airportCode,
    fromAirport: journey.fromAirport,
    returnJourney: journey.returnJourney,
    feesGbp: journey.terminalAccessFeesGbp ?? null,
  }).reduce((sum, leg) => sum + leg.feeGbp, 0);
  return fullFee > 0 && Number(journey.expressDropOffFee ?? 0) >= fullFee - 0.005;
}

/** Hours from now until the outward pickup; null while the date or time is not chosen. */
export function hoursUntilQuotedPickup(
  journey: Pick<QuotedJourneyFacts, "outboundDate" | "outboundTime">,
  now: Date = new Date(),
): number | null {
  const date = String(journey.outboundDate ?? "").trim();
  const time = String(journey.outboundTime ?? "").trim();
  if (!date || !time) return null;
  const pickup = parseLondonLocalDateTime(date, time);
  return pickup ? (pickup.getTime() - now.getTime()) / 3_600_000 : null;
}

/** Benefits for a stored quotation, as every text channel shows them. */
export function quoteBenefitsForQuotedJourney(journey: QuotedJourneyFacts, now: Date = new Date()): QuoteBenefits {
  return resolveQuoteBenefits({
    pickupAddress: journey.pickupAddress,
    dropoffAddress: journey.dropoffAddress,
    airportCode: journey.airportCode,
    fromAirport: journey.fromAirport,
    returnJourney: journey.returnJourney,
    belfastTerminalAccessIncluded: quotedJourneyIncludesBelfastTerminalAccess(journey),
    executive: isExecutiveVehicle(journey.vehicleType),
    hoursUntilPickup: hoursUntilQuotedPickup(journey, now),
  });
}

/**
 * One line for the WhatsApp assistant's context: whether Belfast terminal access is in the prices
 * being sent right now (the owner's dashboard switch), so it never tells a customer it is extra
 * while it is included, or included while it is optional.
 */
export function belfastTerminalAccessAssistantNote(included: boolean | null | undefined): string {
  return included === true
    ? "Belfast airport terminal access: included in the prices we send (terminal drop-off or pick-up at Belfast International and Belfast City, no additional airport access charge)."
    : "Belfast airport terminal access: optional, not included in the prices we send; it can be added when booking.";
}

/**
 * For the WhatsApp assistant's context: set once the pickup is inside the 24-hour window, so it
 * does not offer free cancellation that can no longer be used. Empty while the window is open.
 */
export function freeCancellationClosedAssistantNote(
  journey: Pick<QuotedJourneyFacts, "outboundDate" | "outboundTime">,
  now: Date = new Date(),
): string {
  const hours = hoursUntilQuotedPickup(journey, now);
  return hours != null && hours < FREE_CANCELLATION_WINDOW_HOURS
    ? `Cancellation: this pickup is less than ${FREE_CANCELLATION_WINDOW_HOURS} hours away, so the free-cancellation window has closed for it. Do not offer or mention free cancellation for this journey. If asked, a booking cancelled less than ${FREE_CANCELLATION_WINDOW_HOURS} hours before pickup is non-refundable.`
    : "";
}
