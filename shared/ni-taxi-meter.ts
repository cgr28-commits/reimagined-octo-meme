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
   * Tolls and airport entrance or parking charges that are in OUR quoted fare for this journey.
   * A metered taxi may add the same charges at cost (regulation 14(2)(b)), so they go on both sides.
   */
  likeForLikeChargesGbp?: number | null;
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
   */
  crossBorder?: "illustration" | "omit";
  /** Business Class / executive service: exempt from the meter, so there is nothing like-for-like to show. */
  executive?: boolean | null;
  /** No owner-approved price exists for this journey yet. */
  requestOnly?: boolean | null;
  /** Also work out what the weekend and bank-holiday rate (Rate 3) would give, as a labelled hypothetical. */
  includeRate3Illustration?: boolean;
};

export const NI_METER_DEFAULT_HIGH_DELAY_MINUTES = 15;
export const NI_METER_AIRPORT_COLLECTION_ALLOWANCE_MINUTES = 60;

export type NiMeterOmitReason =
  | "request_only"
  | "executive_service"
  | "missing_schedule"
  | "missing_route"
  | "too_many_passengers"
  | "unknown_jurisdiction"
  /** Starts in the Republic of Ireland: its taxis have their own tariff, in euro, which is not estimated. */
  | "roi_origin"
  /** Starts in Northern Ireland and ends in the Republic: no figure unless the owner chose the labelled illustration. */
  | "cross_border_omitted";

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
      likeForLikePence: number;
      highDelayMinutes: number;
      /** What Rate 3 would give for the same journey. Present only when asked for and Rate 3 does not already apply. */
      rate3Illustration?: { lowPence: number; highPence: number };
    }
  | { ok: false; leg: NiMeterLegInput["leg"]; reason: NiMeterOmitReason };

function positive(value: number | null | undefined): number | null {
  const amount = Number(value);
  return value != null && Number.isFinite(amount) && amount > 0 ? amount : null;
}

export function estimateNiMeterLeg(input: NiMeterLegInput, options: NiMeterOptions = {}): NiMeterLegEstimate {
  const omit = (reason: NiMeterOmitReason): NiMeterLegEstimate => ({ ok: false, leg: input.leg, reason });
  if (options.requestOnly === true) return omit("request_only");
  if (options.executive === true) return omit("executive_service");

  if (input.origin === "ROI") return omit("roi_origin");
  if (input.origin !== "NI" || input.destination === "unknown") return omit("unknown_jurisdiction");
  const crossBorder = input.destination === "ROI";
  if (crossBorder && options.crossBorder !== "illustration") return omit("cross_border_omitted");

  const miles = positive(input.distanceMiles);
  const km = positive(input.distanceKm);
  const duration = positive(input.durationMinutes);
  if ((miles == null && km == null) || duration == null) return omit("missing_route");
  const distance = km != null ? kmToDeciYards(km) : milesToDeciYards(miles!);

  const date = String(input.date ?? "").trim();
  const time = String(input.time ?? "").trim();
  const start = date && time ? parseLondonLocalDateTime(date, time) : null;
  if (!start) return omit("missing_schedule");

  const passengers = input.passengers == null ? 1 : Math.round(Number(input.passengers));
  if (!Number.isFinite(passengers) || passengers > NI_METER_MAX_PASSENGERS) return omit("too_many_passengers");

  const highDelayMinutes = Math.max(0, Math.round(options.highDelayMinutes ?? NI_METER_DEFAULT_HIGH_DELAY_MINUTES));
  const allowance = input.airportCollection === true
    ? Math.max(0, Math.round(options.airportCollectionAllowanceMinutes ?? NI_METER_AIRPORT_COLLECTION_ALLOWANCE_MINUTES))
    : 0;
  // Every minute the journey could be under way: from the booked time to the latest finish.
  const lastMinute = allowance + Math.ceil(duration) + highDelayMinutes;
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

  const extraPassengerPence = Math.max(0, passengers - NI_METER_PASSENGERS_INCLUDED) * NI_METER_EXTRA_PASSENGER_PENCE;
  const likeForLikePence = positive(input.likeForLikeChargesGbp) == null ? 0 : gbpToPence(Number(input.likeForLikeChargesGbp));
  const extras = extraPassengerPence + likeForLikePence;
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
    likeForLikePence,
    highDelayMinutes,
    ...(options.includeRate3Illustration === true && highRate < 3
      ? { rate3Illustration: { lowPence: fare(3, 0), highPence: fare(3, highDelayMinutes) } }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// The whole quotation
// ---------------------------------------------------------------------------

/** Where our agreed fare sits against the estimate. Never used to claim that we are cheaper. */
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

export type NiMeterComparison = {
  reference: typeof NI_TAXI_METER_REFERENCE;
  legs: NiMeterLegEstimate[];
  /** Every journey of the quotation has an estimate, so the totals can be set beside the fixed total. */
  complete: boolean;
  /** Estimate for the whole quotation. Null unless complete. */
  total: NiMeterRange | null;
  /** Rate 3 for the whole quotation, as a labelled hypothetical. Null unless asked for, complete and relevant. */
  rate3Illustration: NiMeterRange | null;
  /** Null unless complete and a fixed total was given. */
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
  const legs = input.legs.map((leg) => estimateNiMeterLeg(leg, input.options));
  const estimated = legs.filter((leg): leg is Extract<NiMeterLegEstimate, { ok: true }> => leg.ok);
  const complete = legs.length > 0 && estimated.length === legs.length;
  const sum = (pick: (leg: Extract<NiMeterLegEstimate, { ok: true }>) => number) => estimated.reduce((total, leg) => total + pick(leg), 0);
  const total = complete ? niMeterRange(sum((leg) => leg.lowPence), sum((leg) => leg.highPence)) : null;
  const rate3Illustration =
    complete && estimated.some((leg) => leg.rate3Illustration)
      ? niMeterRange(
          sum((leg) => leg.rate3Illustration?.lowPence ?? leg.lowPence),
          sum((leg) => leg.rate3Illustration?.highPence ?? leg.highPence),
        )
      : null;
  const fixed = positive(input.fixedTotalGbp) == null ? null : gbpToPence(Number(input.fixedTotalGbp));
  const fixedPosition: NiMeterFixedPosition | null =
    total == null || fixed == null
      ? null
      : fixed < total.lowPence
        ? "fixed_below_range"
        : fixed > total.highPence
          ? "fixed_above_range"
          : "fixed_within_range";
  return { reference: NI_TAXI_METER_REFERENCE, legs, complete, total, rate3Illustration, fixedPosition };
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
