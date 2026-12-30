/**
 * Customer-facing Smart Availability gate.
 * Uses the same evaluateSmartAvailability engine as the Owner Availability tool.
 * Does not change pricing. Alternative times, when offered, come from that engine.
 */

import { DEFAULT_BOOKING_CLASH_SETTINGS, type SmartOpsConfig } from "./smart-ops-config";
import {
  evaluateSmartAvailability,
  parseJourneyDurationMinutes,
  type SmartAlternativeTime,
  type SmartAvailabilityDecision,
  type SmartOccupiedJob,
  type SmartRequestedJourney,
} from "./smart-conflict";
import type { SmartAvailabilityException, SmartAvailabilityRule } from "./smart-availability";
import {
  isWithinMinimumBookingNotice,
  MINIMUM_BOOKING_NOTICE_HOURS,
  type UnavailablePeriod,
} from "./booking-notice";
import {
  availabilityResourceForVehicle,
  EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE,
  MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE,
} from "./availability-resource";
import { filterSuggestedTimes, timeSuggestionRuleForLeg, type TimeSuggestionRule } from "./airport-time-safety";

export const CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE =
  "Unfortunately, we’re not available at that time.";

export const CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE_LEGACY =
  "Unfortunately, we’re not available at that time. Please choose another time or contact us on WhatsApp.";

export const CUSTOMER_SMART_AVAILABILITY_CODE = "smart_availability_unavailable";
export const DUBLIN_POSITIONING_REASON = "dublin_positioning";
export const DUBLIN_POSITIONING_MESSAGE =
  "We need more time to reach your Dublin pickup. Please choose a later time or contact us.";

export const CUSTOMER_OTHER_TIMES_HEADING = "We can offer these nearby times:";

export const CUSTOMER_SELECT_TIME_HINT = "Select a time above to continue your booking.";

export const CUSTOMER_CHOOSE_ANOTHER_TIME_LABEL = "Choose another collection time";

export const CUSTOMER_CHOOSE_ANOTHER_DATE_LABEL = "Choose another date";

export const CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE =
  "Unfortunately, we’re fully booked/unavailable for the rest of this day.";

export const CUSTOMER_WHATSAPP_SECONDARY_MESSAGE =
  "Still need help? Send us a WhatsApp message and we’ll reply when available.";

export const CUSTOMER_SMART_AVAILABILITY_PREVIEW_QUERY = "smartAvailabilityPreview";
export const CUSTOMER_SMART_AVAILABILITY_PREVIEW_HEADER = "X-Smart-Availability-Preview";

/**
 * Same default the Owner Availability tool sends (`OwnerSmartAvailabilityPanel`
 * duration field). Customer live OSRM times can be shorter (25 vs 30) and would
 * otherwise disagree with the proven Owner result without changing the engine.
 */
export const OWNER_AVAILABILITY_DEFAULT_DURATION_MINUTES = 30;

export function isPagesPreviewOrigin(originOrHost?: string | null): boolean {
  return /pages\.dev/i.test(String(originOrHost || ""));
}

export function isProductionCustomerOrigin(originOrHost?: string | null): boolean {
  return /(?:^|[/.])myairporttaxini\.co\.uk(?:[:/?#]|$)/i.test(String(originOrHost || ""));
}

/**
 * Production customers are gated only when the KV flag is on.
 * Isolated preview Worker / Pages preview may opt in without enabling
 * the production flag. Missing Origin must not fail-open on preview.
 */
export function shouldEnforceCustomerSmartAvailability(input: {
  smartAvailabilityFlag: boolean;
  origin?: string | null;
  previewRequested?: boolean;
  previewWorkerEnforce?: boolean;
}): boolean {
  if (input.smartAvailabilityFlag === true) return true;
  if (input.previewWorkerEnforce === true) return true;
  if (!input.previewRequested) return false;
  if (isProductionCustomerOrigin(input.origin)) return false;
  // Missing Origin on the production Worker must stay fail-open. The isolated
  // preview Worker enforces via previewWorkerEnforce instead.
  if (!String(input.origin || "").trim()) return false;
  return isPagesPreviewOrigin(input.origin);
}

/**
 * Alternative suggestions stay behind the KV flag in production.
 * The isolated preview Worker may offer them without enabling the production flag.
 */
export function shouldOfferCustomerAlternativeTimes(input: {
  alternativeTimeSuggestionsFlag: boolean;
  origin?: string | null;
  previewRequested?: boolean;
  previewWorkerEnforce?: boolean;
}): boolean {
  if (input.alternativeTimeSuggestionsFlag === true) return true;
  if (input.previewWorkerEnforce === true) return true;
  if (!input.previewRequested) return false;
  if (isProductionCustomerOrigin(input.origin)) return false;
  if (!String(input.origin || "").trim()) return false;
  return isPagesPreviewOrigin(input.origin);
}

export function formatCustomerClock(tripTime: string): string {
  const match = String(tripTime || "").trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return "";
  return `${String(Number(match[1])).padStart(2, "0")}:${match[2]}`;
}

export function customerUnavailableAtTimeMessage(tripTime: string): string {
  const clock = formatCustomerClock(tripTime);
  return clock
    ? `Your selected time of ${clock} isn't available.`
    : CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE;
}

export function isCustomerSmartAvailabilityUnavailableMessage(message?: string | null): boolean {
  const text = String(message || "").trim();
  if (!text) return false;
  if (
    text === CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE ||
    text === CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE_LEGACY ||
    text === CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE ||
    text === DUBLIN_POSITIONING_MESSAGE
  ) {
    return true;
  }
  return (
    /^Your selected time of \d{1,2}:\d{2} isn't available\.$/.test(text) ||
    /^Unfortunately, we’re not available at \d{1,2}:\d{2}\.$/.test(text)
  );
}

function tripTimeMinutes(tripTime: string): number | null {
  const clock = formatCustomerClock(tripTime);
  if (!clock) return null;
  const [hours, minutes] = clock.split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes;
}

/** Presentation order only — does not change which times the engine offers. */
export function sortCustomerAlternativeTimesByCloseness(
  requestedTime: string,
  alternatives: CustomerPublicAlternativeTime[],
): CustomerPublicAlternativeTime[] {
  const requested = tripTimeMinutes(requestedTime);
  if (requested == null) return alternatives.slice();
  return alternatives.slice().sort((left, right) => {
    const leftMinutes = tripTimeMinutes(left.tripTime);
    const rightMinutes = tripTimeMinutes(right.tripTime);
    const leftDelta =
      leftMinutes == null ? Number.POSITIVE_INFINITY : Math.abs(leftMinutes - requested);
    const rightDelta =
      rightMinutes == null ? Number.POSITIVE_INFINITY : Math.abs(rightMinutes - requested);
    if (leftDelta !== rightDelta) return leftDelta - rightDelta;
    return (leftMinutes ?? 0) - (rightMinutes ?? 0);
  });
}

function firstPositiveMinutes(...values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.round(value);
    }
  }
  return null;
}

/**
 * Customer wiring only. Does not change evaluateSmartAvailability.
 * Floor short live durations to the Owner Availability default so 05:32 / 05:33
 * match the proven Owner tool. Longer live durations stay longer.
 */
export function resolveCustomerAvailabilityDurationMinutes(
  booking: CustomerBookingAvailabilityInput,
): number {
  const parsedJourney = parseJourneyDurationMinutes(booking.journeyDuration || "");
  const live = firstPositiveMinutes(
    booking.routeDurationMinutes,
    parsedJourney > 0 ? parsedJourney : null,
  );
  if (live != null) {
    return Math.max(live, OWNER_AVAILABILITY_DEFAULT_DURATION_MINUTES);
  }
  return OWNER_AVAILABILITY_DEFAULT_DURATION_MINUTES;
}

export function previewRequestedFromHeaders(headers: {
  get(name: string): string | null;
}): boolean {
  return String(headers.get(CUSTOMER_SMART_AVAILABILITY_PREVIEW_HEADER) || "") === "1";
}

export function previewRequestedFromRequestUrl(requestUrl?: string | null): boolean {
  try {
    return (
      new URL(String(requestUrl || "")).searchParams.get(
        CUSTOMER_SMART_AVAILABILITY_PREVIEW_QUERY,
      ) === "1"
    );
  } catch {
    return false;
  }
}

export function customerSmartAvailabilityPreviewRequested(input: {
  headers?: { get(name: string): string | null };
  url?: string | null;
}): boolean {
  return (
    (input.headers ? previewRequestedFromHeaders(input.headers) : false) ||
    previewRequestedFromRequestUrl(input.url)
  );
}

export function withCustomerSmartAvailabilityPreviewQuery(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set(CUSTOMER_SMART_AVAILABILITY_PREVIEW_QUERY, "1");
  return parsed.toString();
}

/** Same engine as the owner tool. Alternatives only when explicitly requested. */
export function evaluateCustomerSmartAvailability(input: {
  requested: SmartRequestedJourney;
  occupied: SmartOccupiedJob[];
  rules?: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: UnavailablePeriod[];
  config: SmartOpsConfig;
  searchAlternatives?: boolean;
  now?: Date;
}): SmartAvailabilityDecision {
  return evaluateSmartAvailability({
    requested: input.requested,
    occupied: input.occupied,
    rules: input.rules,
    exceptions: input.exceptions,
    legacyPeriods: input.legacyPeriods,
    config: input.config,
    searchAlternatives: input.searchAlternatives === true,
    now: input.now,
  });
}

export type CustomerPublicAlternativeTime = {
  tripDate: string;
  tripTime: string;
};

export function parsePublicCustomerAlternativeTimes(
  value: unknown,
): CustomerPublicAlternativeTime[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: CustomerPublicAlternativeTime[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const tripDate = String((item as { tripDate?: unknown }).tripDate || "").trim();
    const tripTime = formatCustomerClock(String((item as { tripTime?: unknown }).tripTime || ""));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate) || !tripTime) continue;
    const key = `${tripDate}T${tripTime}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tripDate, tripTime });
  }
  return out.slice(0, 4);
}

export function confirmedCustomerAlternativeTimes(input: {
  requested: SmartRequestedJourney;
  occupied: SmartOccupiedJob[];
  rules?: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: UnavailablePeriod[];
  config: SmartOpsConfig;
  candidates: SmartAlternativeTime[];
  now?: Date;
}): CustomerPublicAlternativeTime[] {
  const requestedKey = `${input.requested.tripDate}T${formatCustomerClock(input.requested.tripTime)}`;
  const confirmed: CustomerPublicAlternativeTime[] = [];
  const seen = new Set<string>();
  for (const candidate of input.candidates) {
    const tripDate = String(candidate.tripDate || "").trim();
    const tripTime = formatCustomerClock(candidate.tripTime);
    const key = `${tripDate}T${tripTime}`;
    if (
      !tripDate ||
      !tripTime ||
      tripDate !== input.requested.tripDate ||
      key === requestedKey ||
      seen.has(key)
    ) {
      continue;
    }
    const decision = evaluateCustomerSmartAvailability({
      requested: { ...input.requested, tripDate, tripTime },
      occupied: input.occupied,
      rules: input.rules,
      exceptions: input.exceptions,
      legacyPeriods: input.legacyPeriods,
      config: input.config,
      searchAlternatives: false,
      now: input.now,
    });
    if (!decision.available) continue;
    seen.add(key);
    confirmed.push({ tripDate, tripTime });
  }
  return sortCustomerAlternativeTimesByCloseness(input.requested.tripTime, confirmed).slice(0, 4);
}

export type CustomerBookingAvailabilityInput = {
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  returnJourney?: boolean | null;
  returnDate?: string | null;
  returnTime?: string | null;
  vehicle?: string | null;
  airportCode?: string | null;
  isFromAirport?: boolean | null;
  journeyDuration?: string | null;
  routeDurationMinutes?: number | null;
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
  isRefundTest?: boolean | null;
};

function coords(
  lat?: number | null,
  lng?: number | null,
): { lat: number; lng: number } | undefined {
  if (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng)
  ) {
    return { lat, lng };
  }
  return undefined;
}

export function requestedJourneysFromCustomerBooking(
  booking: CustomerBookingAvailabilityInput,
): SmartRequestedJourney[] {
  const duration = resolveCustomerAvailabilityDurationMinutes(booking);
  const outbound: SmartRequestedJourney = {
    pickupLabel: String(booking.pickupLabel || ""),
    dropoffLabel: String(booking.dropoffLabel || ""),
    tripDate: String(booking.tripDate || ""),
    tripTime: String(booking.tripTime || ""),
    vehicle: booking.vehicle || undefined,
    airportCode: booking.airportCode || null,
    isFromAirport: booking.isFromAirport === true,
    durationMinutes: duration || undefined,
    pickup: coords(booking.pickupLat, booking.pickupLng),
    dropoff: coords(booking.dropoffLat, booking.dropoffLng),
  };
  const journeys = [outbound];
  if (
    booking.returnJourney &&
    String(booking.returnDate || "").trim() &&
    String(booking.returnTime || "").trim()
  ) {
    journeys.push({
      ...outbound,
      pickupLabel: outbound.dropoffLabel,
      dropoffLabel: outbound.pickupLabel,
      tripDate: String(booking.returnDate),
      tripTime: String(booking.returnTime),
      pickup: outbound.dropoff,
      dropoff: outbound.pickup,
      isFromAirport: Boolean(booking.airportCode && !booking.isFromAirport),
    });
  }
  return journeys.filter((item) => item.pickupLabel && item.dropoffLabel && item.tripDate && item.tripTime);
}

export type CustomerSmartAvailabilityGate = {
  enforce: boolean;
  available: boolean;
  blocked: boolean;
  customerMessage: string | null;
  reason: string | null;
  decision: SmartAvailabilityDecision | null;
  alternativeTimes: CustomerPublicAlternativeTime[];
  /**
   * Refused because of another booking, with no tap-to-apply times to offer (an airport collection, whose time is the
   * flight's, or a return journey): the first time later that day the WHOLE booking fits. For information only.
   */
  nextAvailableTime?: CustomerPublicAlternativeTime | null;
  /** Which journey of the booking can't be done, so the page points at that one's time. */
  blockedLeg?: "outbound" | "return";
  /** Nothing is left that day for that journey. */
  dayFull?: boolean;
  /** The time clashes with bookings already taken: take it as a request the owner confirms. */
  requestOnly?: boolean;
};

/**
 * The first time later the same day the whole booking fits, to the nearest 5 minutes (owner, 23 Dec 2026). Every journey
 * of the booking is checked, with the same rules as the booking itself, and, where the caller can read them, against the
 * times already reserved. For information only: it changes nothing by itself.
 */
export function nextFreeTimeSameDay(input: {
  booking: CustomerBookingAvailabilityInput;
  leg: "outbound" | "return";
  /** Can this booking be made exactly as it stands? */
  fits: (booking: CustomerBookingAvailabilityInput) => boolean;
}): CustomerPublicAlternativeTime | null {
  const { booking, leg, fits } = input;
  const date = String((leg === "return" ? booking.returnDate : booking.tripDate) || "");
  const time = String((leg === "return" ? booking.returnTime : booking.tripTime) || "");
  const asked = tripTimeMinutes(time);
  if (asked == null) return null;
  // The journey there stays before the journey back.
  const before = leg === "outbound" && booking.returnJourney && booking.returnDate === date ? (tripTimeMinutes(String(booking.returnTime || "")) ?? 24 * 60) : 24 * 60;
  const at = (minutes: number): CustomerPublicAlternativeTime | null => {
    if (minutes >= before) return null;
    const option = { tripDate: date, tripTime: `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}` };
    return fits(leg === "return" ? { ...booking, returnTime: option.tripTime } : { ...booking, tripTime: option.tripTime }) ? option : null;
  };
  const first = asked + 5 - (asked % 5);
  // Every quarter of an hour, then the two steps before the first that fits: quick on a busy day.
  for (let minutes = first; minutes < before; minutes += 15) {
    const found = at(minutes);
    if (!found) continue;
    return (minutes - 10 >= first && at(minutes - 10)) || (minutes - 5 >= first && at(minutes - 5)) || found;
  }
  return null;
}

/** Reason code when a clash with existing bookings is taken as a request. */
export const BOOKING_CLASH_REQUEST_ONLY_REASON = "booking_clash_request_only";

/** Unavailable only because of another booking (not a personal block / closed time). */
export function isBookingClashDecision(decision: SmartAvailabilityDecision): boolean {
  const kind = decision.diagnostics.conflictKind;
  return !decision.available && Boolean(decision.diagnostics.conflictBookingId) && kind != null && kind !== "block";
}

/** Customer-visible payload only — never includes owner reason codes or diagnostics. */
export type PublicCustomerSmartAvailability = {
  enforced: boolean;
  available: boolean;
  blocked: boolean;
  customerMessage: string | null;
  alternativeTimes: CustomerPublicAlternativeTime[];
  nextAvailableTime?: CustomerPublicAlternativeTime;
  blockedLeg?: "outbound" | "return";
  dayFull?: boolean;
  /** Public safety flag; cannot be bypassed by the ordinary short-notice request flow. */
  positioningBlocked?: boolean;
};

function emptyGate(partial: Omit<CustomerSmartAvailabilityGate, "alternativeTimes">): CustomerSmartAvailabilityGate {
  return { ...partial, alternativeTimes: [] };
}

export function toPublicCustomerSmartAvailability(
  gate: CustomerSmartAvailabilityGate,
): PublicCustomerSmartAvailability {
  const alternativeTimes = gate.blocked ? parsePublicCustomerAlternativeTimes(gate.alternativeTimes) : [];
  return {
    enforced: gate.enforce,
    available: gate.available,
    blocked: gate.blocked,
    customerMessage: gate.blocked
      ? gate.customerMessage || CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE
      : null,
    alternativeTimes,
    ...(gate.blocked && gate.nextAvailableTime ? { nextAvailableTime: gate.nextAvailableTime } : {}),
    ...(gate.blocked && gate.blockedLeg ? { blockedLeg: gate.blockedLeg } : {}),
    ...(gate.blocked && gate.dayFull ? { dayFull: true } : {}),
    ...(gate.blocked && gate.reason === DUBLIN_POSITIONING_REASON ? { positioningBlocked: true } : {}),
  };
}

/**
 * Under the configured minimum-notice window the owner reviews via short-notice request.
 * Do not hard-block the customer for “rest of today” / no same-day alternatives.
 */
export function shouldBypassSmartAvailabilityHardBlockForShortNotice(
  booking: Pick<CustomerBookingAvailabilityInput, "tripDate" | "tripTime">,
  now = new Date(),
  noticeHours = MINIMUM_BOOKING_NOTICE_HOURS,
): boolean {
  const tripDate = String(booking.tripDate || "").trim();
  const tripTime = String(booking.tripTime || "").trim();
  if (!tripDate || !tripTime) return false;
  return isWithinMinimumBookingNotice(tripDate, tripTime, now, noticeHours);
}

/**
 * Which nearby times a customer may be shown for one leg of their booking (Phase 0 airport
 * time safety). Leg 0 is the outbound journey; a return leg is never offered other times
 * because the customer pages can only apply a chosen time to the outbound pickup.
 */
export function customerAlternativeTimeRule(
  legIndex: number,
  requested: Pick<SmartRequestedJourney, "pickupLabel" | "dropoffLabel" | "airportCode" | "isFromAirport">,
): TimeSuggestionRule {
  if (legIndex !== 0) return "none";
  return timeSuggestionRuleForLeg(requested);
}

export function decideCustomerSmartAvailabilityGate(input: {
  enforce: boolean;
  booking: CustomerBookingAvailabilityInput;
  occupied: SmartOccupiedJob[];
  rules?: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: UnavailablePeriod[];
  config: SmartOpsConfig;
  offerAlternatives?: boolean;
  /** Also work out the next time that fits (only the page's own check asks for it). */
  findNextTime?: boolean;
  /** With findNextTime: is this booking free of everything already reserved? Left out: only the diary is checked. */
  fitsReservations?: (booking: CustomerBookingAvailabilityInput) => boolean;
  now?: Date;
  noticeHours?: number;
}): CustomerSmartAvailabilityGate {
  if (!input.enforce) {
    return emptyGate({
      enforce: false,
      available: true,
      blocked: false,
      customerMessage: null,
      reason: null,
      decision: null,
    });
  }
  if (input.booking.isRefundTest) {
    return emptyGate({
      enforce: true,
      available: true,
      blocked: false,
      customerMessage: null,
      reason: null,
      decision: null,
    });
  }
  const resource = availabilityResourceForVehicle(input.booking.vehicle);
  if (
    resource !== "minibus" &&
    resource !== "executive" &&
    shouldBypassSmartAvailabilityHardBlockForShortNotice(
      input.booking,
      input.now,
      input.noticeHours,
    )
  ) {
    return emptyGate({
      enforce: true,
      available: true,
      blocked: false,
      customerMessage: null,
      reason: "under_minimum_notice_owner_review",
      decision: null,
    });
  }
  const journeys = requestedJourneysFromCustomerBooking(input.booking);
  if (!journeys.length) {
    return emptyGate({
      enforce: true,
      available: true,
      blocked: false,
      customerMessage: null,
      reason: null,
      decision: null,
    });
  }
  let last: SmartAvailabilityDecision | null = null;
  let requestOnly = false;
  const clash = input.config.bookingClash ?? DEFAULT_BOOKING_CLASH_SETTINGS;
  const standardResource = resource !== "minibus" && resource !== "executive";
  for (const [legIndex, requested] of journeys.entries()) {
    let decision = evaluateCustomerSmartAvailability({
      requested,
      occupied: input.occupied,
      rules: input.rules,
      exceptions: input.exceptions,
      legacyPeriods: input.legacyPeriods,
      config: input.config,
      searchAlternatives: false,
      now: input.now,
    });
    if (standardResource && isBookingClashDecision(decision)) {
      // Each extra booking allowed at the same time lets one clashing job be set aside.
      let occupied = input.occupied;
      for (let spare = clash.maxAtSameTime - 1; spare > 0 && isBookingClashDecision(decision); spare -= 1) {
        const clashingId = decision.diagnostics.conflictBookingId;
        occupied = occupied.filter((job) => job.id !== clashingId);
        decision = evaluateCustomerSmartAvailability({
          requested,
          occupied,
          rules: input.rules,
          exceptions: input.exceptions,
          legacyPeriods: input.legacyPeriods,
          config: input.config,
          searchAlternatives: false,
          now: input.now,
        });
      }
      if (isBookingClashDecision(decision) && clash.whenFull === "request_only") {
        requestOnly = true;
        last = decision;
        continue;
      }
    }
    last = decision;
    if (!decision.available) {
      let alternativeTimes: CustomerPublicAlternativeTime[] = [];
      let suggestion = decision;
      // Airport time safety (Phase 0): the public result carries no leg, and every customer
      // page applies a chosen time to the outbound pickup. So nearby times are offered only
      // for the outbound leg, and never for an airport collection, whose time is the flight
      // arrival time.
      const suggestionRule = customerAlternativeTimeRule(legIndex, requested);
      const searchedAlternatives = input.offerAlternatives === true;
      /** Free times found near the one asked for, before the airport rule is applied. */
      let freeNearbyTimes = 0;
      if (searchedAlternatives) {
        suggestion = evaluateCustomerSmartAvailability({
          requested,
          occupied: input.occupied,
          rules: input.rules,
          exceptions: input.exceptions,
          legacyPeriods: input.legacyPeriods,
          config: input.config,
          searchAlternatives: true,
          now: input.now,
        });
        const confirmed = confirmedCustomerAlternativeTimes({
          requested,
          occupied: input.occupied,
          rules: input.rules,
          exceptions: input.exceptions,
          legacyPeriods: input.legacyPeriods,
          config: input.config,
          candidates: suggestion.alternatives,
          now: input.now,
        });
        freeNearbyTimes = confirmed.length;
        alternativeTimes = filterSuggestedTimes(suggestionRule, confirmed);
      }
      // "No times left today" is said only when the search found nothing free. When free times
      // exist but may not be offered (an airport collection or a return leg), the plain
      // "not available at that time" message is used and no list is shown.
      const noTimesLeft = searchedAlternatives && freeNearbyTimes === 0;
      const nextAvailableTime =
        input.findNextTime && searchedAlternatives && !noTimesLeft && suggestionRule === "none" && isBookingClashDecision(decision)
          ? nextFreeTimeSameDay({
              booking: input.booking,
              leg: legIndex === 0 ? "outbound" : "return",
              fits: (booking) => {
                const moved = decideCustomerSmartAvailabilityGate({ ...input, booking, offerAlternatives: false, findNextTime: false });
                return moved.available && !moved.requestOnly && (input.fitsReservations?.(booking) ?? true);
              },
            })
          : null;
      const minibusBlocked = resource === "minibus";
      const executiveBlocked = resource === "executive";
      return {
        enforce: true,
        available: false,
        blocked: true,
        customerMessage: minibusBlocked
          ? MINIBUS_RESOURCE_UNAVAILABLE_MESSAGE
          : executiveBlocked
            ? EXECUTIVE_RESOURCE_UNAVAILABLE_MESSAGE
          : alternativeTimes.length
            ? customerUnavailableAtTimeMessage(requested.tripTime)
            : noTimesLeft
              ? CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE
              : CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE,
        reason: suggestion.reason,
        decision: suggestion,
        alternativeTimes,
        blockedLeg: legIndex === 0 ? ("outbound" as const) : ("return" as const),
        ...(noTimesLeft ? { dayFull: true } : {}),
        ...(nextAvailableTime ? { nextAvailableTime } : {}),
      };
    }
  }
  return emptyGate({
    enforce: true,
    available: true,
    blocked: false,
    customerMessage: null,
    reason: requestOnly ? BOOKING_CLASH_REQUEST_ONLY_REASON : last?.reason || null,
    decision: last,
    ...(requestOnly ? { requestOnly: true } : {}),
  });
}
