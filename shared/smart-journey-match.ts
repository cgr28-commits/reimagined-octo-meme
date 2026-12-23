/**
 * Smart Journey (Stage 1a): can an enquiry ride one of the owner's empty drives?
 *
 * For each empty drive the whole re-planned movement is measured: from where the car is, to the
 * passenger's pickup, to their drop-off, to the car's next commitment. The result shows the extra
 * miles, extra driving time, extra waiting and the time left to spare, with a plain reason.
 *
 * Screening uses straight-line lower bounds (never more than the road distance, at a speed no
 * real journey beats), so it only rules out drives that cannot work by any road. Every drive it
 * keeps is then checked with real road routes. A match that relies on an estimated route is never
 * rated Good.
 *
 * Owner-only analysis: it never prices, holds, quotes or books anything.
 */

import { parseLondonLocalDateTime } from "./uk-time";
import { matchServedAirportCode, type ServedAirportCode } from "./served-airports";
import { handoverAirport } from "./same-airport-handover";
import {
  areaOfPlace,
  lowerBoundMinutes,
  round1,
  wholelyWithinRoi,
  type SjPlace,
  type SjRoute,
  type SjRouteProvider,
  type SmartJourneySettings,
} from "./smart-journey-core";
import type { SjDiary, SjMovement } from "./smart-journey-diary";

export type SjEnquiryType =
  /** Any journey that is not an airport collection or drop-off. Earlier or later times may be suggested. */
  | "standard"
  /**
   * Time = the flight's landing time. Only the same or a later collection is ever suggested; airport to airport, only
   * the landing time itself.
   */
  | "airport_collection"
  /** Time = the pickup time the passenger needs to make their flight. Never later. */
  | "airport_dropoff";

export type SjEnquiry = {
  label?: string;
  from: SjPlace;
  to: SjPlace;
  date: string;
  time: string;
  type: SjEnquiryType;
};

/**
 * The served airport at one end of a passenger's journey: the airport the place was chosen as, or the one its address
 * names. Customer offers read the quote's addresses by name in the same way.
 */
export function airportOfPlace(place: { label?: string | null; airportCode?: ServedAirportCode | null }): ServedAirportCode | null {
  return place.airportCode ?? matchServedAirportCode(place.label ?? "");
}

/**
 * The kind of journey, from the airports at its two ends. One rule for customer offers and the owner's preview
 * (independent review of #1244, round 3), so the preview never prices a journey that customers are matched differently
 * for. A pickup at an airport is always an airport collection, airport to airport included: its time is the flight's
 * landing time. Otherwise a drop-off at an airport is an airport drop-off. Anything else is standard.
 */
export function enquiryTypeOf(pickupAirport: string | null | undefined, dropoffAirport: string | null | undefined): SjEnquiryType {
  return pickupAirport ? "airport_collection" : dropoffAirport ? "airport_dropoff" : "standard";
}

/** A blocked period from Availability (London instants, ms). */
export type SjBlockedPeriod = { startMs: number; endMs: number; label?: string };

export type SjRating = "good" | "possible" | "no_fit";

export type SjMatch = {
  movementId: string;
  movementKind: SjMovement["kind"];
  rating: SjRating;
  /** Plain-English reasons, most important first. */
  reasons: string[];
  matchType: "full_route" | "partial_route";
  requestedPickupMs: number;
  /** The pickup time that fits (null when nothing fits). */
  pickupMs: number | null;
  /** + later, − earlier than asked. */
  shiftMinutes: number | null;
  extraMiles: number | null;
  extraDrivingMinutes: number | null;
  /** Waiting the passenger's journey adds (the included airport wait on a collection). */
  extraWaitingMinutes: number | null;
  /** Time to spare before the next commitment, after the safety buffer. */
  spareMinutes: number | null;
  /** All three routes are real road routes (still planned estimates, not actual figures). */
  routesVerified: boolean;
  /** Rests on an unconfirmed commitment: owner planning only. */
  provisional: boolean;
  /**
   * Future stages only (Stage 1 never prices): could this ever carry a customer discount? Never while
   * provisional; an owner-confirmed planned empty drive qualifies without a paid booking.
   */
  discountEligible: boolean;
  /** Airport collections: landing, realistic collection and latest collection (ms). */
  collection: { landingMs: number; plannedCollectionMs: number; latestCollectionMs: number } | null;
  routes: { toPickup: SjRoute; passenger: SjRoute; onward: SjRoute; withoutPassenger: SjRoute } | null;
};

export type SjMatchResult = {
  enquiry: SjEnquiry;
  /** Best first: Good, then Possible, then the closest No fits. */
  matches: SjMatch[];
  /** Feasible but left out of normal recommendations (detour over the limit), labelled. */
  excluded: SjMatch[];
  /** Drives ruled out by screening: no road could make them work. */
  screenedOut: { movementId: string; reason: string }[];
  /** Drives not considered at all (not offerable), with the reason. */
  notConsidered: { movementId: string; reason: string }[];
  /** Set when the enquiry itself cannot be offered (e.g. wholly within the Republic). */
  enquiryBlockedReason?: string;
};

const MIN = 60_000;
const FIVE = 5 * MIN;
const FULL_ROUTE_MILES = 2;

function hhmm(ms: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}

/** "45 min", "3 h 05 min". */
export function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

/**
 * Airport to airport: collected at one airport, taken to another, where the passenger may have a flight to catch.
 * (Independent review of #1244, round 3.)
 */
function airportToAirport(e: SjEnquiry): boolean {
  return e.type === "airport_collection" && airportOfPlace(e.to) !== null;
}

/** Both ends are the same airport's own address (the one test every same-airport decision uses). */
export function sameAirport(a: { label?: string | null }, b: { label?: string | null }): boolean {
  const code = handoverAirport(a.label);
  return code !== null && code === handoverAirport(b.label);
}

/** Allowed pickup window for the enquiry type (ms). Airport rules protect the flight. */
function allowedWindow(e: SjEnquiry, requestedMs: number, s: SmartJourneySettings): { first: number; last: number } {
  // Airport to airport: the collection stays at the landing time, as with a normal booking, and is never moved later.
  // The airport wait is still reserved on top, so an onward flight keeps the same margin as with the normal fare.
  if (airportToAirport(e)) return { first: requestedMs, last: requestedMs };
  if (e.type === "airport_collection") return { first: requestedMs, last: requestedMs + s.airportCollectionLaterMinutes * MIN };
  if (e.type === "airport_dropoff") return { first: requestedMs - s.airportDropoffEarlierMinutes * MIN, last: requestedMs };
  return { first: requestedMs - s.flexEarlierMinutes * MIN, last: requestedMs + s.flexLaterMinutes * MIN };
}

/** The allowed pickup closest to the one asked for, on a five-minute step. */
function closestPickup(first: number, last: number, requested: number): number | null {
  if (first > last) return null;
  if (requested >= first && requested <= last) return requested;
  if (requested < first) {
    const t = Math.ceil(first / FIVE) * FIVE;
    return t <= last ? t : null;
  }
  const t = Math.floor(last / FIVE) * FIVE;
  return t >= first ? t : null;
}

export async function matchSmartJourneyEnquiry(input: {
  diary: SjDiary;
  enquiry: SjEnquiry;
  settings: SmartJourneySettings;
  routes: SjRouteProvider;
  blocked?: SjBlockedPeriod[];
  /** The owner's same-airport gap (shared/same-airport-handover.ts). Left out: the usual margins everywhere. */
  sameAirportGapMinutes?: number | null;
}): Promise<SjMatchResult> {
  const { diary, enquiry, settings: s, routes } = input;
  const blocked = input.blocked ?? [];
  const result: SjMatchResult = { enquiry, matches: [], excluded: [], screenedOut: [], notConsidered: [] };
  const requested = parseLondonLocalDateTime(enquiry.date, enquiry.time);
  if (!requested || !enquiry.from.point || !enquiry.to.point) {
    result.enquiryBlockedReason = "the enquiry needs a date, a time and both places on the map";
    return result;
  }
  if (wholelyWithinRoi(enquiry.from, enquiry.to)) {
    result.enquiryBlockedReason = "wholly within the Republic: not offerable until licensing is confirmed";
    return result;
  }
  const requestedMs = requested.getTime();
  const allowed = allowedWindow(enquiry, requestedMs, s);
  // Airport collection: the car is there for the landing; the passenger is realistically ready after
  // airportCollectionReadyMinutes; every safety check uses the full included wait.
  const waitMin = enquiry.type === "airport_collection" ? s.airportCollectionWaitMinutes : 0;
  const readyMin = enquiry.type === "airport_collection" ? Math.min(s.airportCollectionReadyMinutes, waitMin) : 0;
  const pickup = enquiry.from.point;
  const dropoff = enquiry.to.point;
  const gap = typeof input.sameAirportGapMinutes === "number" ? input.sameAirportGapMinutes : null;
  const areaUnknown = areaOfPlace(enquiry.from) === "unknown" || areaOfPlace(enquiry.to) === "unknown";

  for (const m of diary.movements) {
    if (!m.offerable) {
      result.notConsidered.push({ movementId: m.id, reason: m.notOfferableReason ?? "not offerable" });
      continue;
    }
    const start = m.from.point!;
    const end = m.to.point!;
    // Dropped off at the airport the next job starts from: the owner's single gap, not the usual margin (23 Dec 2026).
    // A longer buffer he set on that job himself is kept.
    const handsOver = gap !== null && Boolean(m.nextId) && sameAirport(enquiry.to, m.to) && m.nextBufferMinutes <= s.safetyMarginMinutes;
    const bufferMin = m.followedById ? (handsOver ? gap! : m.nextBufferMinutes) : 0;
    // The empty drive may move by up to emptyDriveFlexMinutes from when it would happen anyway.
    const flex = s.emptyDriveFlexMinutes * MIN;
    // Collected from the airport the job before it ended at: the gap runs from that drop-off to the landing.
    const collectedThere = gap !== null && Boolean(m.prevId) && sameAirport(m.from, enquiry.from);
    const leaveFrom = Math.max(m.departEarliestMs + (collectedThere ? gap! * MIN : 0), m.plannedDepartMs - flex);
    const arriveBy = Math.min(m.arriveLatestMs, m.plannedArriveMs + flex);
    const deadline = (arriveBy === m.arriveLatestMs ? bufferMin : 0) * MIN;

    // 1. Screening: straight lines at the screening speed. Rules out only what no road can do.
    const lbToPickup = lowerBoundMinutes(start, pickup, s);
    const lbPassenger = lowerBoundMinutes(pickup, dropoff, s);
    const lbOnward = lowerBoundMinutes(dropoff, end, s);
    const lbFirst = Math.max(allowed.first, leaveFrom + lbToPickup * MIN);
    const lbLast = Math.min(allowed.last, arriveBy - deadline - (waitMin + lbPassenger + lbOnward) * MIN);
    if (lbFirst > lbLast) {
      result.screenedOut.push({ movementId: m.id, reason: "cannot fit by any road in the time available" });
      continue;
    }

    // 2. Real routes for the whole re-planned movement.
    const [toPickup, passenger, onward] = await Promise.all([routes(start, pickup), routes(pickup, dropoff), routes(dropoff, end)]);
    const withoutPassenger = m.route;
    const routesVerified = [toPickup, passenger, onward, withoutPassenger].every((r) => r.source === "road");
    const first = Math.max(allowed.first, leaveFrom + toPickup.minutes * MIN);
    const last = Math.min(allowed.last, arriveBy - deadline - (waitMin + passenger.minutes + onward.minutes) * MIN);
    const pickupMs = closestPickup(first, last, requestedMs);
    // Never below zero: a pickup already on the road can show a fraction less than the direct
    // route because the routing service picks slightly different roads.
    const extraMiles = Math.max(0, round1(toPickup.miles + passenger.miles + onward.miles - withoutPassenger.miles));
    const extraDrivingMinutes = Math.max(0, toPickup.minutes + passenger.minutes + onward.minutes - withoutPassenger.minutes);
    // Full route: the passenger covers (nearly) the whole empty drive — at most 2 miles or 10% off it.
    const offRoute = toPickup.miles + onward.miles;
    const matchType = offRoute <= Math.max(FULL_ROUTE_MILES, withoutPassenger.miles * 0.1) ? "full_route" : "partial_route";
    const base: SjMatch = {
      movementId: m.id,
      movementKind: m.kind,
      rating: "no_fit",
      reasons: [],
      matchType,
      requestedPickupMs: requestedMs,
      pickupMs: null,
      shiftMinutes: null,
      extraMiles,
      extraDrivingMinutes,
      extraWaitingMinutes: waitMin,
      spareMinutes: null,
      routesVerified,
      provisional: m.provisional,
      discountEligible: false,
      collection: null,
      routes: { toPickup, passenger, onward, withoutPassenger },
    };

    if (pickupMs === null) {
      const nextTime = m.followedById ? ` to be ready by ${hhmm(m.arriveLatestMs)}` : "";
      if (first > allowed.last) {
        const late = Math.round((first - allowed.last) / MIN);
        base.reasons.push(`the car can't reach the pickup until ${hhmm(first)}, ${late} min after the latest allowed pickup`);
      } else {
        const short = Math.round((first - last) / MIN);
        base.reasons.push(
          arriveBy < m.arriveLatestMs && first > last
            ? `outside the time this empty drive happens (it would have to move more than ${s.emptyDriveFlexMinutes} min)`
            : `not enough time: ${short} min short of the time needed${nextTime}`,
        );
      }
      if (airportToAirport(enquiry)) base.reasons.push("airport to airport: only the landing time itself is considered, never later, to protect an onward flight");
      else if (enquiry.type === "airport_collection") base.reasons.push("airport collection: only the landing time or later is considered");
      if (enquiry.type === "airport_dropoff") base.reasons.push("airport drop-off: never later than asked, to protect the flight");
      result.matches.push(base);
      continue;
    }

    // 3. Blocked times: the car must not be on this journey during them.
    const busyFrom = pickupMs - toPickup.minutes * MIN;
    const busyTo = pickupMs + (waitMin + passenger.minutes + onward.minutes) * MIN;
    const clash = blocked.find((b) => b.startMs < busyTo && b.endMs > busyFrom);
    if (clash) {
      base.reasons.push(`overlaps blocked time${clash.label ? ` (${clash.label})` : ""} ${hhmm(clash.startMs)}–${hhmm(clash.endMs)}`);
      result.matches.push(base);
      continue;
    }

    const shiftMinutes = Math.round((pickupMs - requestedMs) / MIN);
    const arrivalMs = pickupMs + (waitMin + passenger.minutes + onward.minutes) * MIN;
    const spareMinutes = m.followedById ? Math.round((m.arriveLatestMs - arrivalMs) / MIN) - bufferMin : null;
    const match: SjMatch = {
      ...base,
      pickupMs,
      shiftMinutes,
      spareMinutes,
      collection: waitMin
        ? { landingMs: pickupMs, plannedCollectionMs: pickupMs + readyMin * MIN, latestCollectionMs: pickupMs + waitMin * MIN }
        : null,
    };

    // A long detour is feasible but not a recommendation: kept aside and labelled.
    if (extraMiles > s.recommendMaxExtraMiles) {
      match.rating = "possible";
      match.reasons.push(`not recommended: adds ${extraMiles} miles (limit ${s.recommendMaxExtraMiles})`);
      result.excluded.push(match);
      continue;
    }

    const cautions: string[] = [];
    if (!routesVerified) cautions.push("route estimated, not verified: never rated Good");
    if (m.provisional) cautions.push(...m.provisionalReasons, "planning only: not eligible for a customer discount until confirmed");
    if (spareMinutes !== null && !handsOver && spareMinutes < s.goodMinSpareMinutes) cautions.push(`only ${duration(spareMinutes)} spare (Good needs ${s.goodMinSpareMinutes} min)`);
    if (areaUnknown) cautions.push("area not confirmed from the address");
    if (extraMiles > s.goodMaxExtraMiles) cautions.push(`adds ${extraMiles} miles (Good is up to ${s.goodMaxExtraMiles})`);
    if (extraDrivingMinutes > s.goodMaxExtraMinutes) cautions.push(`adds ${extraDrivingMinutes} min driving (Good is up to ${s.goodMaxExtraMinutes})`);
    if (Math.abs(shiftMinutes) > s.goodMaxShiftMinutes) cautions.push(`pickup moves ${Math.abs(shiftMinutes)} min (Good is up to ${s.goodMaxShiftMinutes})`);

    const what = waitMin ? "collection for the landing" : "pickup";
    const timing =
      shiftMinutes === 0
        ? `${what} at the requested ${hhmm(pickupMs)}`
        : `fits if the ${what} is ${Math.abs(shiftMinutes)} min ${shiftMinutes > 0 ? "later" : "earlier"} (${hhmm(pickupMs)})`;
    const collectionNote = waitMin
      ? `; passenger assumed ready ${hhmm(pickupMs + readyMin * MIN)}, latest ${hhmm(pickupMs + waitMin * MIN)} (planning assumptions, not guarantees)`
      : "";
    const spare = spareMinutes === null ? "no later commitment" : `${duration(spareMinutes)} to spare after the ${bufferMin}-min buffer`;
    match.reasons.push(`${timing}${collectionNote}; adds ${extraMiles} miles and ${extraDrivingMinutes} min driving${waitMin ? ` plus up to ${waitMin} min airport wait` : ""}; ${spare}`);
    match.reasons.push(...cautions);
    match.rating = cautions.length === 0 ? "good" : "possible";
    match.discountEligible = m.discountEligible;
    result.matches.push(match);
  }

  const order: Record<SjRating, number> = { good: 0, possible: 1, no_fit: 2 };
  result.matches.sort(
    (a, b) =>
      order[a.rating] - order[b.rating] ||
      (a.extraMiles ?? Infinity) - (b.extraMiles ?? Infinity) ||
      Math.abs(a.shiftMinutes ?? 9999) - Math.abs(b.shiftMinutes ?? 9999),
  );
  return result;
}
