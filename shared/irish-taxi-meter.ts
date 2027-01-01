/**
 * Republic of Ireland taxi meter: an ILLUSTRATION of what the National Maximum Taxi Fare would come to
 * over a whole Belfast and Dublin journey, to set beside our own agreed fixed fare (issue #1427).
 *
 * What it is: Irish maximum meter rates applied to the passenger's whole route. What it is not: a legal
 * tariff for a journey that crosses the border (the Order covers journeys "undertaken in the State"), a
 * statement about cross-border licensing, another firm's quotation, or a promise of what a metered
 * journey would cost. It is separate from the Northern Ireland estimate (ni-taxi-meter.ts): neither
 * uses the other's rates, hours or holidays.
 *
 * Read-only and deterministic: no network, no change to any fare. Left out, and said to be: the booking
 * fee, the charge for each further passenger, road tolls and airport charges.
 *
 * Tariff reference (checked 30 Dec 2026; check again each December, and whenever the NTA announces a
 * new Maximum Fares Order):
 * - Taxi Regulation (Maximum Fares) Order 2024, S.I. No. 479 of 2024, in force 1 Dec 2024.
 * - NTA "Technical Guidelines: Meter and Receipt Information", with its calendar (Table A5).
 * - Transport for Ireland's public taxi fares page.
 */
import { parseLondonLocalDateTime } from "./uk-time";

export const IRISH_TAXI_METER_REFERENCE = {
  version: "S.I. No. 479 of 2024 (in force 1 Dec 2024)",
  checkedOn: "2026-12-30",
  sources: [
    "https://www.irishstatutebook.ie/eli/2024/si/479/made/en/print",
    "https://www.nationaltransport.ie/wp-content/uploads/2026/11/New-National-Maximum-Taxi-Fare-2024-Technical-Guidelines-Applicable-from-01-December-2024-Updated.pdf",
    "https://www.transportforireland.ie/fares/taxi-fares/",
  ],
} as const;

export type IrishMeterRateId = "standard" | "premium" | "special";

type Tariff = { deciMetres: number; deciSeconds: number };
type IrishMeterRate = {
  initialCents: number;
  /** Tariff A, for `aUnits` units; then Tariff B for the rest of the journey. */
  a: Tariff;
  aUnits: number;
  b: Tariff;
};

/** The initial charge covers 500 m (or 84.9 seconds). Every later unit is 20c. Distances and times are in tenths. */
const INITIAL_DECI_METRES = 5_000;
const UNIT_CENTS = 20;

/** The Schedule to the Order. The Special rate has one tariff for the whole journey, so it has no Tariff A units here. */
export const IRISH_METER_RATES: Readonly<Record<IrishMeterRateId, IrishMeterRate>> = {
  standard: { initialCents: 440, a: { deciMetres: 1515, deciSeconds: 257 }, aUnits: 96, b: { deciMetres: 1163, deciSeconds: 197 } },
  premium: { initialCents: 540, a: { deciMetres: 1105, deciSeconds: 188 }, aUnits: 132, b: { deciMetres: 909, deciSeconds: 154 } },
  special: { initialCents: 540, a: { deciMetres: 909, deciSeconds: 154 }, aUnits: 0, b: { deciMetres: 909, deciSeconds: 154 } },
};
const RATE_ORDER: readonly IrishMeterRateId[] = ["standard", "premium", "special"];

/**
 * The meter reading for a long journey, in cents.
 *
 * Above 21.2 km/h the meter counts distance; below it, time. So the lower scenario is the distance
 * alone, and `waitingSeconds` is only ever EXTRA time standing still: moving time is never counted as
 * well. Distance and waiting feed one counter, and each unit is charged when it starts, as the Order
 * describes the change from one unit to the next. The waiting is taken after Tariff A has run out,
 * which any Belfast and Dublin journey does; null for a journey too short for that.
 */
export function irishMeterFareCents(rateId: IrishMeterRateId, distanceKm: number, waitingSeconds = 0): number | null {
  if (!Number.isFinite(distanceKm) || !Number.isFinite(waitingSeconds) || waitingSeconds < 0) return null;
  const rate = IRISH_METER_RATES[rateId];
  const beyond = Math.round(distanceKm * 10_000) - INITIAL_DECI_METRES - rate.aUnits * rate.a.deciMetres;
  if (beyond < 0) return null;
  const { deciMetres, deciSeconds } = rate.b;
  const units = Math.ceil((beyond * deciSeconds + Math.round(waitingSeconds * 10) * deciMetres) / (deciMetres * deciSeconds));
  return rate.initialCents + UNIT_CENTS * (rate.aUnits + units);
}

// ---------------------------------------------------------------------------
// Which rate applies, in Irish local time
// ---------------------------------------------------------------------------

/**
 * Public holidays exactly as the NTA's own calendar lists them (Table A5), including the weekdays it
 * adds after a holiday at a weekend. Deliberately a list and not a rule: outside these dates there is
 * no figure. Extend both together, from the NTA's table.
 */
export const IRISH_METER_CALENDAR = {
  from: "2026-12-01",
  to: "2028-01-03",
  publicHolidays: [
    "2026-12-25", "2026-12-26", "2026-12-28",
    "2027-01-01", "2027-02-01", "2027-03-17", "2027-03-29", "2027-05-03", "2027-06-07", "2027-08-02", "2027-10-25",
    "2027-12-25", "2027-12-26", "2027-12-27", "2027-12-28",
    "2028-01-01", "2028-01-03",
  ],
} as const;
const HOLIDAYS: ReadonlySet<string> = new Set(IRISH_METER_CALENDAR.publicHolidays);

/** The rate at one minute of Irish local time, or null outside the calendar. Periods include their first minute, not their last. */
export function irishMeterRateAt(date: string, minutes: number): IrishMeterRateId | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < IRISH_METER_CALENDAR.from || date > IRISH_METER_CALENDAR.to) return null;
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  const weekendSmallHours = (day === 0 || day === 6) && minutes < 4 * 60;
  const festive =
    (date.endsWith("-12-24") && minutes >= 20 * 60) ||
    date.endsWith("-12-25") ||
    (date.endsWith("-12-26") && minutes < 8 * 60) ||
    (date.endsWith("-12-31") && minutes >= 20 * 60) ||
    (date.endsWith("-01-01") && minutes < 8 * 60);
  if (weekendSmallHours || festive) return "special";
  if (day === 0 || HOLIDAYS.has(date) || minutes < 8 * 60 || minutes >= 20 * 60) return "premium";
  return "standard";
}

let dublinParts: Intl.DateTimeFormat | null = null;
function dublinDateAndMinutes(instant: Date): { date: string; minutes: number } {
  dublinParts ??= new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(dublinParts.formatToParts(instant).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** The booked time as an instant. Belfast and Dublin keep the same time; if that ever stops being true, there is no figure. */
function irishInstant(date: string, time: string): Date | null {
  const instant = parseLondonLocalDateTime(date, time);
  if (!instant) return null;
  const there = dublinDateAndMinutes(instant);
  const [hours, minutes] = time.split(":").map(Number);
  return there.date === date && there.minutes === hours! * 60 + minutes! ? instant : null;
}

// ---------------------------------------------------------------------------
// The quotation
// ---------------------------------------------------------------------------

export const IRISH_METER_WAITING_MINUTES = 30;
/** A flight can land, and its passenger come out, up to this long after the booked time (our own waiting allowance). */
const AIRPORT_COLLECTION_MINUTES = 60;
/** A Belfast and Dublin drive averages about 80 to 100 km/h. Outside this the distance and the time contradict each other. */
const AVERAGE_KMH = { min: 40, max: 125 };

export type IrishMeterLegInput = { date?: string | null; time?: string | null; airportCollection: boolean };

/** The ECB's euro reference rate, as stored by workers/addresses/src/ecb-rate.ts. */
export type EurGbpRate = { date: string; gbpPerEur: number };

/** The rate is published every working day; the longest ordinary gap (Easter, Christmas) is five days. */
export const EUR_GBP_MAX_AGE_DAYS = 7;

/** A stored rate read back: null when it is missing, odd, dated in the future or too old to use. */
export function usableEurGbpRate(raw: unknown, now: Date): EurGbpRate | null {
  if (!raw || typeof raw !== "object") return null;
  const { date, gbpPerEur } = raw as Record<string, unknown>;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (typeof gbpPerEur !== "number" || !(gbpPerEur >= 0.7 && gbpPerEur <= 1)) return null;
  const ageDays = (now.getTime() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;
  return ageDays >= 0 && ageDays < EUR_GBP_MAX_AGE_DAYS + 1 ? { date, gbpPerEur } : null;
}

export type IrishMeterIllustration = {
  /** Every rate each journey could fall under, lowest first. */
  rates: IrishMeterRateId[][];
  /** Whole euro and whole pounds, rounded DOWN at both ends so the figure is never overstated. */
  lowEuro: number;
  highEuro: number;
  /** Null when there is no usable exchange rate. */
  pounds: { low: number; high: number; rateDate: string } | null;
  waitingMinutes: number;
};

/**
 * The illustration for one or both journeys, each over the same verified road distance, or null when
 * anything it rests on is missing: a date or time, a usable route, or a day in the NTA's calendar.
 *
 * Where a journey could fall under more than one rate, the lower end is the lowest of them with no
 * extra waiting and the higher end the highest with 30 minutes of it, for the whole journey.
 */
export function buildIrishMeterIllustration(input: {
  legs: IrishMeterLegInput[];
  distanceKm: number | null | undefined;
  durationMinutes: number | null | undefined;
  rate: EurGbpRate | null;
}): IrishMeterIllustration | null {
  const { distanceKm, durationMinutes } = input;
  if (!input.legs.length || typeof distanceKm !== "number" || typeof durationMinutes !== "number" || !(durationMinutes > 0)) return null;
  const kmh = distanceKm / (durationMinutes / 60);
  if (!(kmh >= AVERAGE_KMH.min && kmh <= AVERAGE_KMH.max)) return null;

  let lowCents = 0;
  let highCents = 0;
  const rates: IrishMeterRateId[][] = [];
  for (const leg of input.legs) {
    const start = irishInstant(String(leg.date ?? "").trim(), String(leg.time ?? "").trim());
    if (!start) return null;
    const seen = new Set<IrishMeterRateId>();
    // Every minute the journey could be under way.
    const last = Math.ceil(durationMinutes) + IRISH_METER_WAITING_MINUTES + (leg.airportCollection ? AIRPORT_COLLECTION_MINUTES : 0);
    for (let minute = 0; minute <= last; minute += 1) {
      const at = dublinDateAndMinutes(new Date(start.getTime() + minute * 60_000));
      const rate = irishMeterRateAt(at.date, at.minutes);
      if (!rate) return null;
      seen.add(rate);
    }
    const possible = RATE_ORDER.filter((rate) => seen.has(rate));
    const low = irishMeterFareCents(possible[0]!, distanceKm);
    const high = irishMeterFareCents(possible[possible.length - 1]!, distanceKm, IRISH_METER_WAITING_MINUTES * 60);
    if (low == null || high == null) return null;
    lowCents += low;
    highCents += high;
    rates.push(possible);
  }
  const pounds = (cents: number) => Math.floor((cents * input.rate!.gbpPerEur) / 100);
  return {
    rates,
    lowEuro: Math.floor(lowCents / 100),
    highEuro: Math.floor(highCents / 100),
    pounds: input.rate ? { low: pounds(lowCents), high: pounds(highCents), rateDate: input.rate.date } : null,
    waitingMinutes: IRISH_METER_WAITING_MINUTES,
  };
}

/**
 * The owner's choice applied. "omit" ("If fixed fare lower"): only when the whole amount payable is below the
 * LOWEST pound figure, so without a usable exchange rate there is nothing. "show": either way; without
 * an exchange rate it is in euro only.
 */
export function irishIllustrationAllowed(mode: "off" | "omit" | "show", illustration: IrishMeterIllustration, fixedTotalGbp: number): boolean {
  if (mode === "show") return true;
  return mode === "omit" && illustration.pounds !== null && Number.isFinite(fixedTotalGbp) && fixedTotalGbp < illustration.pounds.low;
}
