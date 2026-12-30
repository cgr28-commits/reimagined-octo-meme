/**
 * Northern Ireland taxi meter: an informational estimate of the legal MAXIMUM metered fare for a
 * journey, to set beside our own agreed fixed fare (issue #1390).
 *
 * What it is: the maximum a Class A or Class B taxi may show on its taximeter, worked out from the
 * published tariff. What it is not: our fare (we are Class C, the fare is agreed before travel), a
 * competitor's price, or a promise of what a metered journey would cost. A real metered journey can
 * be lower or higher: route, traffic, charges and lawful exemptions (executive and tour services,
 * agreed "dead miles" fares, contract work) all change it.
 *
 * Read-only and deterministic. No model arithmetic, no network, no change to any fare.
 *
 * What the estimate holds: the meter fare for the passenger's own journey, from no extra waiting to
 * 30 minutes of it, plus the meter's £1 for each passenger after the fourth. Tolls and airport
 * entrance or parking charges are left out unless one has been checked against its published source
 * for the journey: our own tolls and airport allowance is our pricing, not what a metered taxi is
 * charged, and is never added. The wording says what is left out.
 *
 * Every figure is checked against a limit before any counting, and a figure that is not usable
 * gives no estimate at all.
 *
 * Tariff reference (checked 29 Dec 2026; re-check before any activation and each January):
 * - The Taxis (Taximeters, Devices and Maximum Fares) Regulations (Northern Ireland) 2015
 *   (S.R. 2015/394): regulation 13 (maximum fare), regulation 14 (permitted extra charges),
 *   regulation 10 (exemptions) and the Schedule. Part 1 of the Schedule as substituted by
 *   S.R. 2023/185 with effect from 5 Dec 2023; Part 2 lists the specified days.
 *   https://www.legislation.gov.uk/nisr/2015/394/schedule/1
 * - nidirect "Taxi fares" and the Department's taximeter fare card (June 2025 file).
 *   https://www.nidirect.gov.uk/articles/taxi-fares
 *   https://www.nidirect.gov.uk/sites/default/files/2025-06/taximeter-fare-card.pdf
 *
 * The Schedule is in yards and seconds: an initial fare covering an initial distance or time, then
 * 20p for each further distance or time "or part thereof". The fare card's "first mile" and "each
 * extra mile" figures follow from those numbers; this module uses the statutory figures, so a very
 * short journey costs the initial fare, not the first-mile figure.
 */

import { gbpToPence } from "./gbp";
import { northernIrelandBankHolidays } from "./seasonal-booking-message";
import { parseLondonLocalDateTime, UK_TIME_ZONE } from "./uk-time";

export const NI_TAXI_METER_REFERENCE = {
  version: "NISR-2015-394 Schedule Part 1 (S.R. 2023/185, in force 5 Dec 2023)",
  checkedOn: "2026-12-29",
  sources: [
    "https://www.legislation.gov.uk/nisr/2015/394/schedule/1",
    "https://www.nidirect.gov.uk/articles/taxi-fares",
    "https://www.nidirect.gov.uk/sites/default/files/2025-06/taximeter-fare-card.pdf",
  ],
  taxiClasses: "Class A and Class B",
} as const;

export type NiMeterRateId = 1 | 2 | 3 | 4;

export type NiMeterRate = {
  id: NiMeterRateId;
  name: string;
  /** When the rate applies, in words a customer can check against the fare card. */
  applies: string;
  /** A few words for a sentence: "weekday daytime". */
  short: string;
  initialFarePence: number;
  /** Tenths of a yard, so the statutory figures stay whole numbers. */
  initialDeciYards: number;
  initialSeconds: number;
  incrementPence: number;
  incrementDeciYards: number;
  incrementSeconds: number;
};

/** Schedule, Part 1. Yards are held in tenths: 791.9 yards is 7919. */
export const NI_METER_RATES: Readonly<Record<NiMeterRateId, NiMeterRate>> = {
  1: { id: 1, name: "Rate 1", applies: "Monday to Friday, 6am to 8pm", short: "weekday daytime", initialFarePence: 320, initialDeciYards: 7919, initialSeconds: 193, incrementPence: 20, incrementDeciYards: 1890, incrementSeconds: 46 },
  2: { id: 2, name: "Rate 2", applies: "Monday to Thursday nights, 8pm to 6am", short: "weekday night", initialFarePence: 400, initialDeciYards: 8005, initialSeconds: 194, incrementPence: 20, incrementDeciYards: 1733, incrementSeconds: 42 },
  3: { id: 3, name: "Rate 3", applies: "weekends from Friday 8pm to Monday 6am, and bank holidays", short: "weekend and bank holiday", initialFarePence: 500, initialDeciYards: 8100, initialSeconds: 196, incrementPence: 20, incrementDeciYards: 1733, incrementSeconds: 42 },
  4: { id: 4, name: "Rate 4", applies: "Christmas, 24 December 2pm to 27 December 6am, and New Year, 31 December 8pm to the end of 1 January", short: "Christmas and New Year", initialFarePence: 580, initialDeciYards: 8221, initialSeconds: 178, incrementPence: 20, incrementDeciYards: 971, incrementSeconds: 21 },
};

/** Regulation 14(2)(a): £1.00 for the fifth passenger and for each passenger after that. */
export const NI_METER_EXTRA_PASSENGER_PENCE = 100;
export const NI_METER_PASSENGERS_INCLUDED = 4;
/** Largest party a taxi can carry; above it no comparison is offered. */
export const NI_METER_MAX_PASSENGERS = 8;

const DECI_YARDS_PER_MILE = 17_600;
const DECI_YARDS_PER_KM = 10_936.132983;

export function milesToDeciYards(miles: number): number {
  return Math.round(miles * DECI_YARDS_PER_MILE);
}

export function kmToDeciYards(km: number): number {
  return Math.round(km * DECI_YARDS_PER_KM);
}

function ceilDiv(numerator: number, denominator: number): number {
  return numerator <= 0 ? 0 : Math.floor((numerator + denominator - 1) / denominator);
}

/**
 * The meter reading for a distance and an amount of stationary (or crawling) time, at one rate.
 *
 * The initial fare covers the initial distance or time. After that the meter adds 20p for every
 * further increment of distance or of time, or part of one. Distance and stationary time feed one
 * counter, so time is never counted twice: moving time is already paid for by the distance.
 * The delay is taken to happen after the initial distance, except on journeys shorter than it.
 */
export function niMeterFarePence(rateId: NiMeterRateId, distanceDeciYards: number, stationarySeconds = 0): number {
  const rate = NI_METER_RATES[rateId];
  const distance = Math.max(0, Math.round(Number(distanceDeciYards) || 0));
  const seconds = Math.max(0, Math.round(Number(stationarySeconds) || 0));
  if (distance >= rate.initialDeciYards) {
    const beyond = (distance - rate.initialDeciYards) * rate.incrementSeconds + seconds * rate.incrementDeciYards;
    return rate.initialFarePence + rate.incrementPence * ceilDiv(beyond, rate.incrementDeciYards * rate.incrementSeconds);
  }
  // A short journey: the part of the initial allowance the distance has not used is still there for time.
  const allowanceLeft = rate.initialSeconds * (rate.initialDeciYards - distance);
  const used = seconds * rate.initialDeciYards;
  return rate.initialFarePence + rate.incrementPence * ceilDiv(used - allowanceLeft, rate.initialDeciYards * rate.incrementSeconds);
}

// ---------------------------------------------------------------------------
// Which rate applies, in Northern Ireland local time
// ---------------------------------------------------------------------------

function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function weekdayOf(date: string): number {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

/**
 * Days this module cannot place from the calendar alone: one-off bank holidays made by Royal
 * Proclamation. Add a date here (YYYY-MM-DD) when one is announced. None is known for 2026 to 2028.
 */
export const NI_METER_PROCLAIMED_DAYS: readonly string[] = [];

const specifiedDayCache = new Map<number, { named: Set<string>; unverified: Set<string> }>();

/**
 * The Schedule's Part 2 "specified days", when Rate 3 applies all day (from 8pm the day before to
 * 6am the day after).
 *
 * named: the days the Schedule lists by name, which the calendar fixes: St Patrick's Day, Good
 * Friday, Easter Monday, May Day, the Spring Bank Holiday, 12 July and the Summer Bank Holiday.
 *
 * unverified: other bank holidays (New Year's Day, and substitute days when a holiday falls at a
 * weekend). The Schedule covers them only as "any day designated as a Bank Holiday by Royal
 * Proclamation", and whether a given substitute day counts has not been confirmed with the
 * Department. For these the estimate covers both possibilities and never assumes the higher rate.
 */
function specifiedDays(year: number): { named: Set<string>; unverified: Set<string> } {
  const cached = specifiedDayCache.get(year);
  if (cached) return cached;
  const holidays = northernIrelandBankHolidays(year);
  const named = new Set<string>([`${year}-03-17`, `${year}-07-12`]);
  const NAMED_MOVING = new Set(["Good Friday", "Easter Monday", "Early May bank holiday", "Spring bank holiday", "Summer bank holiday"]);
  for (const holiday of holidays) if (NAMED_MOVING.has(holiday.name)) named.add(holiday.date);
  const unverified = new Set<string>([`${year}-01-01`]);
  for (const holiday of holidays) if (!named.has(holiday.date)) unverified.add(holiday.date);
  for (const date of NI_METER_PROCLAIMED_DAYS) if (date.startsWith(`${year}-`) && !named.has(date)) unverified.add(date);
  const days = { named, unverified };
  specifiedDayCache.set(year, days);
  return days;
}

function isIn(kind: "named" | "unverified", date: string): boolean {
  return specifiedDays(Number(date.slice(0, 4)))[kind].has(date);
}

/** Inside a specified day's Rate 3 period: 8pm the day before, to 6am the day after. */
function inSpecifiedPeriod(kind: "named" | "unverified", date: string, minutes: number): boolean {
  return (
    isIn(kind, date) ||
    (minutes >= 20 * 60 && isIn(kind, shiftDate(date, 1))) ||
    (minutes < 6 * 60 && isIn(kind, shiftDate(date, -1)))
  );
}

/** Rate 4 overrides the others: 24 Dec 14:00 to 27 Dec 06:00, and 31 Dec 20:00 to 1 Jan 24:00. */
function inFestivePeriod(date: string, minutes: number): boolean {
  switch (date.slice(5)) {
    case "12-24": return minutes >= 14 * 60;
    case "12-25":
    case "12-26": return true;
    case "12-27": return minutes < 6 * 60;
    case "12-31": return minutes >= 20 * 60;
    case "01-01": return true;
    default: return false;
  }
}

/** The ordinary week: Rate 1 weekday days, Rate 2 Monday to Thursday nights, Rate 3 Friday 8pm to Monday 6am. */
function weekRate(date: string, minutes: number): 1 | 2 | 3 {
  const day = weekdayOf(date);
  const early = minutes < 6 * 60;
  const late = minutes >= 20 * 60;
  if (day === 6 || day === 0) return 3;
  if (day === 5) return late ? 3 : early ? 2 : 1;
  if (day === 1) return early ? 3 : late ? 2 : 1;
  return early || late ? 2 : 1;
}

export type NiMeterRateAt = {
  /** One rate, or the two the moment could fall under when a bank holiday's status is unverified. */
  rates: NiMeterRateId[];
  specialDayUnverified: boolean;
};

/**
 * The rate at one moment of Northern Ireland local time. Periods include their first minute and
 * exclude their last: 06:00 is the day rate, 20:00 the night rate, 14:00 on 24 December Rate 4.
 */
export function niMeterRateAt(date: string, minutes: number): NiMeterRateAt {
  if (inFestivePeriod(date, minutes)) return { rates: [4], specialDayUnverified: false };
  const ordinary = weekRate(date, minutes);
  if (ordinary === 3 || inSpecifiedPeriod("named", date, minutes)) return { rates: [3], specialDayUnverified: false };
  if (inSpecifiedPeriod("unverified", date, minutes)) return { rates: [ordinary, 3], specialDayUnverified: true };
  return { rates: [ordinary], specialDayUnverified: false };
}

let londonParts: Intl.DateTimeFormat | null = null;

function londonDateAndMinutes(instant: Date): { date: string; minutes: number } {
  londonParts ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: UK_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(londonParts.formatToParts(instant).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

// ---------------------------------------------------------------------------
// One journey
// ---------------------------------------------------------------------------

export type NiMeterJurisdiction = "NI" | "ROI" | "unknown";

/** A charge a metered taxi would pass on at cost for this journey, checked against its published source. */
export type NiMeterVerifiedCharge = {
  amountGbp: number;
  /** How a customer would recognise it: "Belfast International Airport drop-off charge". */
  label: string;
  /** Where the amount was checked (a published page), so a reviewer can check it again. */
  source: string;
};

export type NiMeterLegInput = {
  leg: "single" | "outbound" | "return";
  /** Pickup date and time as booked, in UK local time. */
  date?: string | null;
  time?: string | null;
  /** The passenger's own journey by road, from the existing quote. Never the driver's empty running. */
  distanceKm?: number | null;
  distanceMiles?: number | null;
  /** Normal driving time for that journey, from the existing quote. */
  durationMinutes?: number | null;
  origin: NiMeterJurisdiction;
  destination: NiMeterJurisdiction;
  /** The booked time is a flight's landing time, so the journey can begin up to the waiting allowance later. */
  airportCollection?: boolean | null;
  passengers?: number | null;
  /**
   * Tolls and airport entrance or parking charges inside OUR quoted fare for this journey, exactly as
   * the quotation holds them. This is our own pricing allowance, not what a metered taxi would be
   * charged, so it is NEVER added to the estimate. It is used only to say what the estimate leaves
   * out and our fare includes. Null: not known.
   */
  chargesInOurQuoteGbp?: number | null;
  /**
   * The only charge that is added to the estimate: one a metered taxi would pass on at cost
   * (regulation 14(2)(b)), checked for this journey against its published source. None by default.
   */
  verifiedMeterCharge?: NiMeterVerifiedCharge | null;
};

export type NiMeterOptions = {
  /** Stationary or crawling time in the higher scenario. The lower scenario always has none. */
  highDelayMinutes?: number;
  /** Minutes a collection can start after the booked time at an airport (our own waiting allowance). */
  airportCollectionAllowanceMinutes?: number;
  /**
   * A journey from Northern Ireland into the Republic of Ireland. "omit" (default): give no figure,
   * because neither the NI tariff's application across the border nor like-for-like tolls can be
   * established (clarification on #1390, 29 Dec 2026). "illustration": apply the NI tariff to the
   * whole journey as a clearly labelled hypothetical. Only by the owner's explicit choice.
   * "illustration_both_ways": the same, also for a journey that starts in the Republic of Ireland and
   * ends in Northern Ireland. Used only for a verified Belfast and Dublin journey (owner, 29 Dec 2026;
   * isBelfastDublinJourney in shared/fare-explanation.ts).
   */
  crossBorder?: "illustration" | "illustration_both_ways" | "omit";
  /** Business Class / executive service: exempt from the meter, so there is nothing like-for-like to show. */
  executive?: boolean | null;
  /** No owner-approved price exists for this journey yet. */
  requestOnly?: boolean | null;
  /**
   * Also give the weekend and bank-holiday rate (Rate 3) for the whole quotation as a labelled
   * hypothetical, where that rate does not apply to a journey as booked.
   */
  includeRate3Illustration?: boolean;
};

/** Owner, 29 Dec 2026: the range runs from no extra waiting to 30 minutes of it on each journey. */
export const NI_METER_DEFAULT_HIGH_DELAY_MINUTES = 30;
export const NI_METER_AIRPORT_COLLECTION_ALLOWANCE_MINUTES = 60;

/**
 * Limits on what is accepted. A figure outside them is refused before any minute-by-minute work, so
 * a bad route time or delay can never start a very long loop. They are far above any real journey
 * in Northern Ireland and far below anything that would matter to the arithmetic.
 */
export const NI_METER_MAX_ROUTE_MILES = 300;
export const NI_METER_MAX_ROUTE_MINUTES = 600;
export const NI_METER_MAX_DELAY_MINUTES = 120;
export const NI_METER_MAX_COLLECTION_ALLOWANCE_MINUTES = 180;
export const NI_METER_MAX_VERIFIED_CHARGE_GBP = 100;

const KM_PER_MILE = 1.609344;

export type NiMeterOmitReason =
  | "request_only"
  | "executive_service"
  | "missing_schedule"
  | "missing_route"
  /** A distance, time, delay, passenger count or charge that is not a usable figure, or is beyond the limits above. */
  | "invalid_input"
  | "too_many_passengers"
  | "unknown_jurisdiction"
  /** Starts in the Republic of Ireland: its taxis have their own tariff, in euro, which is not estimated. */
  | "roi_origin"
  /** Starts in Northern Ireland and ends in the Republic: no figure unless the owner chose the labelled illustration. */
  | "cross_border_omitted";

/** How the weekend and bank-holiday rate stands for one journey as booked. */
export type NiMeterRate3Status =
  /** Rate 3 is the rate for the whole journey: it is the real estimate, not an illustration. */
  | "applies"
  /** Rate 3 is one of the rates the journey could fall under (a change of rate, or an unverified bank holiday). */
  | "may_apply"
  /** Only the ordinary weekday rates can apply. */
  | "does_not_apply"
  /** The journey is in, or reaches, the Christmas and New Year rate. A lower rate would understate it. */
  | "festive_rate_applies";

export type NiMeterLegEstimate =
  | {
      ok: true;
      leg: NiMeterLegInput["leg"];
      /** "ni": the tariff applies. "cross_border_illustration": hypothetical, the NI meter is not confirmed to apply. */
      basis: "ni" | "cross_border_illustration";
      lowRate: NiMeterRateId;
      highRate: NiMeterRateId;
      /** The journey reaches a change of tariff, so the lower and higher scenarios use different rates. */
      crossesTariffChange: boolean;
      /** A bank holiday whose treatment is unverified falls in the journey: both possibilities are covered. */
      specialDayUnverified: boolean;
      distanceMiles: number;
      lowPence: number;
      highPence: number;
      extraPassengerPence: number;
      /** "left_out": the estimate is the meter fare alone. "verified": one checked charge is included. */
      charges: "left_out" | "verified";
      verifiedChargePence: number;
      verifiedChargeLabel: string | null;
      /** Charges inside our own quoted fare for this journey, when known: left out of the estimate, included in our fare. */
      chargesInOurQuotePence: number | null;
      highDelayMinutes: number;
      /**
       * Rate 3 for this same journey on the same basis (distance, delay and extras). Always worked
       * out, so an illustration for a whole quotation uses the one rate on every journey.
       */
      rate3: { lowPence: number; highPence: number };
      rate3Status: NiMeterRate3Status;
    }
  | { ok: false; leg: NiMeterLegInput["leg"]; reason: NiMeterOmitReason };

function positive(value: number | null | undefined): number | null {
  const amount = Number(value);
  return value != null && Number.isFinite(amount) && amount > 0 ? amount : null;
}

type Measure = { kind: "ok"; value: number } | { kind: "missing" } | { kind: "invalid" };

/** A route figure from the quotation: missing (none, or zero), usable, or not a usable figure. */
function measure(value: number | null | undefined, max: number): Measure {
  if (value == null) return { kind: "missing" };
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) return { kind: "invalid" };
  return value > 0 ? { kind: "ok", value } : { kind: "missing" };
}

/** A setting in whole minutes: the default when not given, null when it is not usable. */
function minutesSetting(value: number | undefined, fallback: number, max: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value) : null;
}

export function estimateNiMeterLeg(input: NiMeterLegInput, options: NiMeterOptions = {}): NiMeterLegEstimate {
  const omit = (reason: NiMeterOmitReason): NiMeterLegEstimate => ({ ok: false, leg: input.leg, reason });
  if (options.requestOnly === true) return omit("request_only");
  if (options.executive === true) return omit("executive_service");

  const bothWays = options.crossBorder === "illustration_both_ways";
  if (input.origin === "ROI" && !(bothWays && input.destination === "NI")) return omit("roi_origin");
  if (input.origin === "unknown" || input.destination === "unknown") return omit("unknown_jurisdiction");
  const crossBorder = input.origin !== input.destination;
  if (crossBorder && options.crossBorder !== "illustration" && !bothWays) return omit("cross_border_omitted");

  // Every figure is checked against its limit before anything is counted.
  const km = measure(input.distanceKm, NI_METER_MAX_ROUTE_MILES * KM_PER_MILE);
  const miles = measure(input.distanceMiles, NI_METER_MAX_ROUTE_MILES);
  const duration = measure(input.durationMinutes, NI_METER_MAX_ROUTE_MINUTES);
  const highDelayMinutes = minutesSetting(options.highDelayMinutes, NI_METER_DEFAULT_HIGH_DELAY_MINUTES, NI_METER_MAX_DELAY_MINUTES);
  const allowanceSetting = minutesSetting(
    options.airportCollectionAllowanceMinutes,
    NI_METER_AIRPORT_COLLECTION_ALLOWANCE_MINUTES,
    NI_METER_MAX_COLLECTION_ALLOWANCE_MINUTES,
  );
  if (km.kind === "invalid" || miles.kind === "invalid" || duration.kind === "invalid" || highDelayMinutes == null || allowanceSetting == null) {
    return omit("invalid_input");
  }
  if ((km.kind !== "ok" && miles.kind !== "ok") || duration.kind !== "ok") return omit("missing_route");
  const distance = km.kind === "ok" ? kmToDeciYards(km.value) : milesToDeciYards((miles as { value: number }).value);

  const date = String(input.date ?? "").trim();
  const time = String(input.time ?? "").trim();
  const start = date && time ? parseLondonLocalDateTime(date, time) : null;
  if (!start) return omit("missing_schedule");

  const passengers = input.passengers == null ? 1 : Number(input.passengers);
  if (!Number.isInteger(passengers) || passengers < 1) return omit("invalid_input");
  if (passengers > NI_METER_MAX_PASSENGERS) return omit("too_many_passengers");

  let verifiedChargePence = 0;
  let verifiedChargeLabel: string | null = null;
  if (input.verifiedMeterCharge != null) {
    const charge = input.verifiedMeterCharge;
    const amount = charge.amountGbp;
    const label = String(charge.label ?? "").trim();
    if (
      typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > NI_METER_MAX_VERIFIED_CHARGE_GBP ||
      !label || !String(charge.source ?? "").trim()
    ) {
      return omit("invalid_input");
    }
    verifiedChargePence = gbpToPence(amount);
    verifiedChargeLabel = label;
  }
  const ownCharges = input.chargesInOurQuoteGbp;
  const chargesInOurQuotePence =
    typeof ownCharges === "number" && Number.isFinite(ownCharges) && ownCharges >= 0 ? gbpToPence(ownCharges) : null;

  const allowance = input.airportCollection === true ? allowanceSetting : 0;
  // Every minute the journey could be under way: from the booked time to the latest finish.
  // Bounded by the limits above: at most 180 + 600 + 120 steps.
  const lastMinute = allowance + Math.ceil(duration.value) + highDelayMinutes;
  const seen = new Set<NiMeterRateId>();
  let specialDayUnverified = false;
  let ratesAtStart: NiMeterRateId[] = [];
  for (let minute = 0; minute <= lastMinute; minute += 1) {
    const local = londonDateAndMinutes(new Date(start.getTime() + minute * 60_000));
    const at = niMeterRateAt(local.date, local.minutes);
    if (minute === 0) ratesAtStart = at.rates;
    if (at.specialDayUnverified) specialDayUnverified = true;
    for (const rate of at.rates) seen.add(rate);
  }
  const lowRate = Math.min(...seen) as NiMeterRateId;
  const highRate = Math.max(...seen) as NiMeterRateId;
  const crossesTariffChange = [...seen].some((rate) => !ratesAtStart.includes(rate));
  const rate3Status: NiMeterRate3Status = seen.has(4)
    ? "festive_rate_applies"
    : seen.size === 1 && seen.has(3)
      ? "applies"
      : seen.has(3)
        ? "may_apply"
        : "does_not_apply";

  const extraPassengerPence = Math.max(0, passengers - NI_METER_PASSENGERS_INCLUDED) * NI_METER_EXTRA_PASSENGER_PENCE;
  const extras = extraPassengerPence + verifiedChargePence;
  const fare = (rate: NiMeterRateId, delayMinutes: number) => niMeterFarePence(rate, distance, delayMinutes * 60) + extras;

  return {
    ok: true,
    leg: input.leg,
    basis: crossBorder ? "cross_border_illustration" : "ni",
    lowRate,
    highRate,
    crossesTariffChange,
    specialDayUnverified,
    distanceMiles: Math.round((distance / DECI_YARDS_PER_MILE) * 10) / 10,
    lowPence: fare(lowRate, 0),
    highPence: fare(highRate, highDelayMinutes),
    extraPassengerPence,
    charges: verifiedChargePence > 0 ? "verified" : "left_out",
    verifiedChargePence,
    verifiedChargeLabel,
    chargesInOurQuotePence,
    highDelayMinutes,
    rate3: { lowPence: fare(3, 0), highPence: fare(3, highDelayMinutes) },
    rate3Status,
  };
}

// ---------------------------------------------------------------------------
// The whole quotation
// ---------------------------------------------------------------------------

/**
 * Where our agreed fare sits against the estimate, comparing like with like. For the owner's preview
 * and for tests. Never used to claim that we are cheaper.
 */
export type NiMeterFixedPosition = "fixed_below_range" | "fixed_within_range" | "fixed_above_range";

export type NiMeterRange = {
  lowPence: number;
  highPence: number;
  /** Whole pounds, rounded DOWN at both ends so the estimate is never overstated. */
  lowPounds: number;
  highPounds: number;
  /** "around £86–£98", or "around £86" when both ends round to the same pound. */
  label: string;
};

/**
 * The weekend and bank-holiday rate (Rate 3) applied to EVERY journey of the quotation, so the total
 * is on one basis. Shown only as a labelled hypothetical.
 */
export type NiMeterRate3Illustration = NiMeterRange & {
  /** The journeys Rate 3 does not apply to as booked: why this is an illustration. Never empty. */
  doesNotApplyTo: NiMeterLegInput["leg"][];
  /** The journeys where Rate 3 is, or may be, the real rate. */
  appliesTo: NiMeterLegInput["leg"][];
};

export type NiMeterComparison = {
  reference: typeof NI_TAXI_METER_REFERENCE;
  legs: NiMeterLegEstimate[];
  /** Every journey of the quotation has an estimate, so the totals can be set beside the fixed total. */
  complete: boolean;
  /** Estimate for the whole quotation at the rates that apply. Null unless complete. */
  total: NiMeterRange | null;
  /**
   * Null unless asked for, complete, and a real hypothetical: at least one journey cannot be at
   * Rate 3 as booked, and no journey is in or near the Christmas and New Year rate (a lower rate
   * would understate that journey, and the line would only pad the quotation).
   */
  rate3Illustration: NiMeterRate3Illustration | null;
  /**
   * Our fare less the charges the estimate leaves out, so the two are compared like for like.
   * Null when no fixed total was given or our own charges for a journey are not known.
   */
  fixedLikeForLikePence: number | null;
  /** Null unless complete and `fixedLikeForLikePence` is known. */
  fixedPosition: NiMeterFixedPosition | null;
};

export function niMeterRange(lowPence: number, highPence: number): NiMeterRange {
  const lowPounds = Math.floor(lowPence / 100);
  const highPounds = Math.floor(highPence / 100);
  return {
    lowPence,
    highPence,
    lowPounds,
    highPounds,
    label: lowPounds === highPounds ? `around £${lowPounds}` : `around £${lowPounds}–£${highPounds}`,
  };
}

export function buildNiMeterComparison(input: {
  legs: NiMeterLegInput[];
  /** Our agreed fare for the same journeys, to place against the estimate. */
  fixedTotalGbp?: number | null;
  options?: NiMeterOptions;
}): NiMeterComparison {
  type Estimated = Extract<NiMeterLegEstimate, { ok: true }>;
  const legs = input.legs.map((leg) => estimateNiMeterLeg(leg, input.options));
  const estimated = legs.filter((leg): leg is Estimated => leg.ok);
  const complete = legs.length > 0 && estimated.length === legs.length;
  const sum = (pick: (leg: Estimated) => number) => estimated.reduce((total, leg) => total + pick(leg), 0);
  const total = complete ? niMeterRange(sum((leg) => leg.lowPence), sum((leg) => leg.highPence)) : null;

  // One rate on every journey, or nothing: a total is never part Rate 3 and part another rate.
  const rate3Illustration: NiMeterRate3Illustration | null =
    input.options?.includeRate3Illustration === true &&
    complete &&
    estimated.every((leg) => leg.basis === "ni" && leg.rate3Status !== "festive_rate_applies") &&
    estimated.some((leg) => leg.rate3Status === "does_not_apply")
      ? {
          ...niMeterRange(sum((leg) => leg.rate3.lowPence), sum((leg) => leg.rate3.highPence)),
          doesNotApplyTo: estimated.filter((leg) => leg.rate3Status === "does_not_apply").map((leg) => leg.leg),
          appliesTo: estimated.filter((leg) => leg.rate3Status !== "does_not_apply").map((leg) => leg.leg),
        }
      : null;

  const fixed = positive(input.fixedTotalGbp) == null ? null : gbpToPence(Number(input.fixedTotalGbp));
  const leftOut = estimated.filter((leg) => leg.charges === "left_out");
  const fixedLikeForLikePence =
    total == null || fixed == null || leftOut.some((leg) => leg.chargesInOurQuotePence == null)
      ? null
      : fixed - leftOut.reduce((pence, leg) => pence + (leg.chargesInOurQuotePence ?? 0), 0);
  const fixedPosition: NiMeterFixedPosition | null =
    total == null || fixedLikeForLikePence == null
      ? null
      : fixedLikeForLikePence < total.lowPence
        ? "fixed_below_range"
        : fixedLikeForLikePence > total.highPence
          ? "fixed_above_range"
          : "fixed_within_range";
  return { reference: NI_TAXI_METER_REFERENCE, legs, complete, total, rate3Illustration, fixedLikeForLikePence, fixedPosition };
}

/**
 * The four journey dates on which the comparison goes with the first quotation (owner, 29 Dec 2026):
 * Christmas Eve, Christmas Day, New Year's Eve and New Year's Day. Rate 4 itself only applies inside
 * its published hours; outside them the ordinary rate for that moment is used.
 */
export function isFestiveComparisonDate(date: string | null | undefined): boolean {
  const value = String(date ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && ["12-24", "12-25", "12-31", "01-01"].includes(value.slice(5));
}
