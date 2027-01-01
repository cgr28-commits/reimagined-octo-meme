import { defaultSpecialDateFares, validateSpecialDateFares, type SpecialDateFare } from "./special-date-fares";
import type { EventVenuePickup } from "./event-venue-pickups";
import { DEFAULT_TERMINAL_ACCESS_FEES, type TerminalAccessSettings } from "./terminal-access-config";
import { defaultMeetGreetEmailSettings, type MeetGreetEmailSettings } from "./meet-greet-upgrade";
import { validatePostcodeRules, postcodePricingIsEnabled, postcodeRuleApproved, type PostcodePricingRule } from "./postcode-pricing";
/**
 * Owner-configurable pricing overlay.
 *
 * The Worker remains the authoritative pricing engine. This module only
 * describes configuration, validation, safe fallbacks, and preview helpers.
 * Missing or corrupt configuration MUST resolve to the current approved
 * code defaults so introducing this file does not change customer prices.
 *
 * Public 7 Seater Minibus defaults OFF and must never fail open.
 */

import {
  UNIVERSAL_ESTATE_PREMIUM_GBP,
  UNIVERSAL_SALOON_FLOOR_MILES,
  UNIVERSAL_SALOON_KNOTS,
  UNIVERSAL_SALOON_MINIMUM_GBP,
  calculateUniversalEstateJourneyFareGbp,
  calculateUniversalJourneyFareGbp,
  calculateUniversalSaloonJourneyFareGbp,
  type UniversalVehicleKind,
} from "./universal-distance-pricing";
import { RETURN_JOURNEY_DISCOUNT_RATE } from "./return-journey-discount";
import { NIGHT_WEEKEND_SURCHARGE_RATE } from "./night-weekend-surcharge";
import { DEFAULT_EXECUTIVE_MULTIPLIER, isExecutiveVehicle } from "./executive-vehicle";
import { MAX_PASSENGERS, MINIBUS_INSTANT_MAX_PASSENGERS, MINIBUS_MAX_PASSENGERS } from "./passenger-limits";

/** Business Class: instant price from this one-way road distance up; under it is request-only (owner, 15 Nov 2026). */
export const DEFAULT_BUSINESS_CLASS_INSTANT_FROM_MILES = 50;
export const MAX_BUSINESS_CLASS_INSTANT_FROM_MILES = 500;
import {
  DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP,
  MAX_BUSINESS_CLASS_MINIMUM_FARE_GBP,
} from "./business-class-minimum";
import { defaultMeetGreetFees, type MeetGreetFeesGbp } from "./meet-greet";
import { roundGbp } from "./gbp";
import { DEFAULT_BFS_CITY_CENTRE_FARE, DEFAULT_CITY_CENTRE_FARE, normalizeBfsCityCentreFare, normalizeCityCentreFare, validateCityCentreFareInput, type CityCentreFareSettings } from "./city-centre-fare";
import {
  DEFAULT_DERRY_CORRIDOR,
  normalizeDerryCorridor,
  validateDerryCorridorInput,
  type DerryCorridorSettings,
} from "./corridor-fares";

export const OWNER_PRICING_SCHEMA_VERSION = 1 as const;

export const DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP = 45;
/** Belfast City Airport floor. 0 = no minimum (default). */
export const DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP = 0;

export const DEFAULT_ESTATE_UPLIFT_GBP = UNIVERSAL_ESTATE_PREMIUM_GBP;
export const DEFAULT_MINIBUS_MULTIPLIER = 1.55;
export { DEFAULT_EXECUTIVE_MULTIPLIER };
export const DEFAULT_RETURN_DISCOUNT_RATE = RETURN_JOURNEY_DISCOUNT_RATE;
/** 0 keeps current Dublin Airport journey fares. Stored as a rate (0.10 = 10%). */
export const DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE = 0;
/**
 * Lowest allowed Dublin Airport adjustment: a reduction of up to 50%
 * (owner approved 17 Nov 2026 so Belfast ↔ Dublin Airport can sit just under £240
 * without changing other long-distance tiers).
 */
export const DUBLIN_AIRPORT_FARE_ADJUSTMENT_MIN_RATE = -0.5;
export const DEFAULT_NIGHT_SURCHARGE_RATE = NIGHT_WEEKEND_SURCHARGE_RATE;
export const DEFAULT_WEEKEND_SURCHARGE_RATE = NIGHT_WEEKEND_SURCHARGE_RATE;
/** Current approved Night window: Mon–Fri 22:00–05:59 (06:00 is not Night). */
export const DEFAULT_NIGHT_START_MINUTES = 22 * 60;
export const DEFAULT_NIGHT_END_MINUTES = 6 * 60;
/** Opt-in only: adding controls must not change existing fares. */
export const DEFAULT_EVENING_PRICING = { enabled: false, surchargeRate: 0, startMinutes: 18 * 60, endMinutes: 22 * 60 };
/**
 * Christmas period surcharge on the journey fare (owner request: 20%, 14–31 December).
 * Dates are month-day ("MM-DD"), every year, Europe/London pickup date; a range may
 * cross New Year (e.g. 12-20 to 01-02). Uses the same highest-applicable rule as
 * Evening / Night / Weekend.
 */
export const DEFAULT_CHRISTMAS_PRICING = {
  enabled: true,
  surchargeRate: 0.2,
  startMonthDay: "12-14",
  endMonthDay: "12-31",
};
/** Current approved Weekend: all day Saturday and Sunday (Europe/London). */
export const DEFAULT_WEEKEND_DAYS = [0, 6] as const;
export const DEFAULT_PUBLIC_MINIBUS_ENABLED = false;

export const PUBLIC_MINIBUS_UNAVAILABLE_CODE = "vehicle_unavailable";
export const PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE =
  "8-Seater Minibus is currently unavailable for online booking. Please choose another vehicle or contact us.";

export const PRICE_CHANGED_CODE = "fare_mismatch";
export const PRICE_CHANGED_MESSAGE = "The price for this journey has been updated.";

export const SURCHARGE_STACKING_RULE = "highest_applicable" as const;
export const SURCHARGE_STACKING_EXPLANATION =
  "When more than one premium period applies, the highest applicable surcharge is used. This includes event and special date pricing.";

export const BANK_HOLIDAY_BEHAVIOUR_NOTE =
  "Daytime bank holidays are not an extra surcharge. There is no separate Bank Holiday calendar. Saturday and Sunday already qualify as Weekend. A weekday bank-holiday daytime journey is charged at the standard weekday rate unless another enabled premium applies.";

export const MINIBUS_LUGGAGE_DECISION_NOTE =
  "When public 8-Seater Minibus is ON, the public selector allows 0–7 large bags and 1–8 passengers. 5–8 passengers and 5–7 large bags require 8-Seater Minibus; Saloon/Estate keep their existing 1–4 passenger and 0–2 / 3–4 suitcase rules. 8 passengers + 7 large bags is accepted as a Minibus quote only — physical fit of every 8-seat vehicle for that combination has not been validated and is not treated as a Request Quote rule.";

export type OwnerPricingSchemaVersion = typeof OWNER_PRICING_SCHEMA_VERSION;

export type SaloonKnot = {
  miles: number;
  fareGbp: number;
};

export type SaloonFormula = { enabled: boolean; startingChargeGbp: number; ratePerMileGbp: number; minimumFareGbp: number };
export const DEFAULT_SALOON_FORMULA: SaloonFormula = { enabled: false, startingChargeGbp: 10, ratePerMileGbp: 2.2, minimumFareGbp: 30 };

export type OwnerPricingSettings = {
  /** BFS vehicle floor per leg, before Estate uplift, discounts and access. */
  bfsMinimumSaloonFareGbp?: number;
  /** BHD vehicle floor per leg, before Estate uplift, discounts and access. 0 = off. */
  bhdMinimumSaloonFareGbp?: number;
  saloonFormula?: SaloonFormula;
  postcodeRules?: PostcodePricingRule[];
  postcodePricingEnabled?: boolean;
  /**
   * Derry corridor fares: Belfast International ↔ Derry, and Belfast City /
   * Greater Belfast ↔ Derry (both directions), replacing the tier fare + drive-to-pickup charge only
   * when lower. Missing stored values = OFF. Never touches Dublin or LDY.
   */
  derryCorridor?: DerryCorridorSettings;
  /** Belfast city centre ↔ Belfast City Airport Saloon price. Missing stored values = OFF. */
  cityCentreFare?: CityCentreFareSettings;
  /** The same for Belfast city centre ↔ Belfast International. Missing stored values = OFF. */
  bfsCityCentreFare?: CityCentreFareSettings;
  schemaVersion: OwnerPricingSchemaVersion;
  version: number;
  updatedAt: string;
  saloon: {
    minimumFareGbp: number;
    floorMiles: number;
    knots: SaloonKnot[];
  };
  estate: {
    upliftGbp: number;
  };
  minibus: {
    /** Keep visible, but require an owner-priced enquiry instead of instant checkout. */
    requestQuote?: boolean;
    publicEnabled: boolean;
    multiplier: number;
  };
  /** Executive fare = Saloon journey fare × this multiplier. Missing values use 1.50. */
  executive: {
    requestQuote?: boolean;
    /**
     * Instant price when the one-way road distance is this many miles or more;
     * shorter journeys are request-only (personal quote).
     * 0 = instant at any distance. Missing stored values use 50 (owner, 15 Nov 2026:
     * "50 miles plus for an instant quote, under 50 miles it's a request").
     * Ignored while requestQuote is on (everything is request-only then).
     */
    instantFromMiles?: number;
    /** Missing stored values stay bookable. */
    publicEnabled: boolean;
    multiplier: number;
    /**
     * One-way Business Class price floor. Missing stored values use £75.
     * Applied after the normal fare. Not an extra charge.
     */
    minimumFareGbp: number;
  };
  returnDiscount: {
    rate: number;
  };
  /**
   * Percentage change on the journey fare for trips to or from Dublin Airport:
   * positive raises it, negative lowers it (-50% to +100%). Missing stored values use 0%. Tolls, parking, access fees and extras are unchanged.
   */
  dublinAirportFareAdjustment: {
    rate: number;
  };
  evening?: { enabled: boolean; surchargeRate: number; startMinutes: number; endMinutes: number };
  specialDateFares?: SpecialDateFare[];
  /** Derived from the published calendar when pricing a journey, never saved by a pricing editor. */
  eventVenuePickups?: EventVenuePickup[];
  christmas?: { enabled: boolean; surchargeRate: number; startMonthDay: string; endMonthDay: string };
  night: {
    enabled: boolean;
    surchargeRate: number;
    startMinutes: number;
    endMinutes: number;
  };
  weekend: {
    enabled: boolean;
    surchargeRate: number;
    days: number[];
  };
  /** Belfast terminal access fees, and whether they are always added (see TerminalAccessSettings). */
  terminalAccess: TerminalAccessSettings;
  meetGreet: MeetGreetFeesGbp;
  meetGreetEmail?: MeetGreetEmailSettings;
  bankHoliday: {
    sharesWeekendSurcharge: true;
    daytimeExtraSurcharge: false;
  };
  surchargeStacking: typeof SURCHARGE_STACKING_RULE;
};

export type OwnerPricingAuditChange = {
  setting: string;
  oldValue: string;
  newValue: string;
};

export type OwnerPricingAuditEntry = {
  id: string;
  at: string;
  actor?: string;
  version: number;
  changes: OwnerPricingAuditChange[];
};

export type OwnerPricingValidationError = {
  field: string;
  message: string;
};

export type OwnerPricingValidationResult =
  | { ok: true; settings: OwnerPricingSettings }
  | { ok: false; errors: OwnerPricingValidationError[] };

export type PublicOwnerPricingConfig = {
  /** BFS vehicle floor per leg, before Estate uplift, discounts and access. */
  bfsMinimumSaloonFareGbp?: number;
  /** BHD vehicle floor per leg, before Estate uplift, discounts and access. 0 = off. */
  bhdMinimumSaloonFareGbp?: number;
  saloonFormula?: SaloonFormula;
  postcodeRules?: PostcodePricingRule[];
  postcodePricingEnabled?: boolean;
  derryCorridor?: DerryCorridorSettings;
  /** Belfast city centre ↔ Belfast City Airport Saloon price. Missing stored values = OFF. */
  cityCentreFare?: CityCentreFareSettings;
  /** The same for Belfast city centre ↔ Belfast International. Missing stored values = OFF. */
  bfsCityCentreFare?: CityCentreFareSettings;
  schemaVersion: OwnerPricingSchemaVersion;
  version: number;
  updatedAt: string;
  saloon: OwnerPricingSettings["saloon"];
  estate: OwnerPricingSettings["estate"];
  minibus: {
    publicEnabled: boolean;
    requestQuote?: boolean;
    multiplier: number;
  };
  executive: {
    requestQuote?: boolean;
    instantFromMiles?: number;
    publicEnabled: boolean;
    multiplier: number;
    minimumFareGbp: number;
  };
  returnDiscount: OwnerPricingSettings["returnDiscount"];
  dublinAirportFareAdjustment: OwnerPricingSettings["dublinAirportFareAdjustment"];
  evening?: OwnerPricingSettings["evening"];
  specialDateFares?: SpecialDateFare[];
  eventVenuePickups?: EventVenuePickup[];
  christmas?: OwnerPricingSettings["christmas"];
  night: OwnerPricingSettings["night"];
  weekend: OwnerPricingSettings["weekend"];
  terminalAccess: OwnerPricingSettings["terminalAccess"];
  meetGreet: OwnerPricingSettings["meetGreet"];
  surchargeStacking: typeof SURCHARGE_STACKING_RULE;
  /**
   * Lets the quote form give instant prices for pickups anywhere in Ireland
   * that finish in Greater Belfast. Always on: the mileage tiers price these
   * long journeys without needing the address-to-address drive charge.
   */
  irelandPickupsIntoBelfastInstant?: boolean;
};


function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function minutesFromMidnight(value: unknown): number | null {
  if (isFiniteNumber(value) && Number.isInteger(value) && value >= 0 && value < 24 * 60) {
    return value;
  }
  if (typeof value === "string" && /^\d{1,2}:\d{2}$/.test(value.trim())) {
    const [hoursRaw, minutesRaw] = value.trim().split(":");
    const hours = Number(hoursRaw);
    const minutes = Number(minutesRaw);
    if (
      Number.isInteger(hours) &&
      Number.isInteger(minutes) &&
      hours >= 0 &&
      hours <= 23 &&
      minutes >= 0 &&
      minutes <= 59
    ) {
      return hours * 60 + minutes;
    }
  }
  return null;
}

export function formatMinutesAsTime(minutes: number): string {
  const safe = Math.max(0, Math.min(23 * 60 + 59, Math.trunc(minutes)));
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function parseOwnerTimeInput(value: unknown): number | null {
  return minutesFromMidnight(value);
}

function defaultSaloonKnots(): SaloonKnot[] {
  return UNIVERSAL_SALOON_KNOTS.map(([miles, fareGbp]) => ({ miles, fareGbp }));
}

export function defaultOwnerPricingSettings(
  now: Date = new Date(0),
): OwnerPricingSettings {
  return {
    schemaVersion: OWNER_PRICING_SCHEMA_VERSION,
    bfsMinimumSaloonFareGbp: DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP,
    bhdMinimumSaloonFareGbp: DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP,
    version: 1,
    saloonFormula: { ...DEFAULT_SALOON_FORMULA },
    postcodeRules: [],
    postcodePricingEnabled: false,
    derryCorridor: { ...DEFAULT_DERRY_CORRIDOR },
    cityCentreFare: { ...DEFAULT_CITY_CENTRE_FARE },
    bfsCityCentreFare: { ...DEFAULT_BFS_CITY_CENTRE_FARE },
    updatedAt: now.toISOString(),
    saloon: {
      minimumFareGbp: UNIVERSAL_SALOON_MINIMUM_GBP,
      floorMiles: UNIVERSAL_SALOON_FLOOR_MILES,
      knots: defaultSaloonKnots(),
    },
    estate: {
      upliftGbp: DEFAULT_ESTATE_UPLIFT_GBP,
    },
    minibus: {
      publicEnabled: DEFAULT_PUBLIC_MINIBUS_ENABLED,
      requestQuote: false,
      multiplier: DEFAULT_MINIBUS_MULTIPLIER,
    },
    executive: {
      requestQuote: false,
      instantFromMiles: DEFAULT_BUSINESS_CLASS_INSTANT_FROM_MILES,
      publicEnabled: true,
      multiplier: DEFAULT_EXECUTIVE_MULTIPLIER,
      minimumFareGbp: DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP,
    },
    returnDiscount: {
      rate: DEFAULT_RETURN_DISCOUNT_RATE,
    },
    dublinAirportFareAdjustment: {
      rate: DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE,
    },
    evening: { ...DEFAULT_EVENING_PRICING },
    specialDateFares: defaultSpecialDateFares(),
    christmas: { ...DEFAULT_CHRISTMAS_PRICING },
    night: {
      enabled: true,
      surchargeRate: DEFAULT_NIGHT_SURCHARGE_RATE,
      startMinutes: DEFAULT_NIGHT_START_MINUTES,
      endMinutes: DEFAULT_NIGHT_END_MINUTES,
    },
    weekend: {
      enabled: true,
      surchargeRate: DEFAULT_WEEKEND_SURCHARGE_RATE,
      days: [...DEFAULT_WEEKEND_DAYS],
    },
    terminalAccess: { ...DEFAULT_TERMINAL_ACCESS_FEES },
    meetGreet: defaultMeetGreetFees(),
    meetGreetEmail: defaultMeetGreetEmailSettings(),
    bankHoliday: {
      sharesWeekendSurcharge: true,
      daytimeExtraSurcharge: false,
    },
    surchargeStacking: SURCHARGE_STACKING_RULE,
  };
}

function reject(errors: OwnerPricingValidationError[], field: string, message: string) {
  errors.push({ field, message });
}

function readRate(value: unknown, field: string, errors: OwnerPricingValidationError[]): number | null {
  if (value == null || value === "") {
    reject(errors, field, "This value cannot be blank.");
    return null;
  }
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || Number.isNaN(n)) {
    reject(errors, field, "Enter a valid number. Blank, NaN and Infinity are not accepted.");
    return null;
  }
  if (!Number.isFinite(n) || n === Number.POSITIVE_INFINITY || n === Number.NEGATIVE_INFINITY) {
    reject(errors, field, "Infinity is not a valid rate.");
    return null;
  }
  return n;
}

export function validateOwnerPricingInput(
  raw: unknown,
): OwnerPricingValidationResult {
  const errors: OwnerPricingValidationError[] = [];
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      errors: [{ field: "settings", message: "Pricing settings are missing or not an object." }],
    };
  }
  const input = raw as Record<string, unknown>;
  const specialDateFares = input.specialDateFares === undefined ? defaultSpecialDateFares() : input.specialDateFares;
  const specialDateError = validateSpecialDateFares(specialDateFares);
  if (specialDateError) reject(errors, "specialDateFares", specialDateError);
  const postcodes = validatePostcodeRules(input.postcodeRules);
  if (input.postcodePricingEnabled != null && typeof input.postcodePricingEnabled !== "boolean") errors.push({ field: "postcodePricingEnabled", message: "Postcode pricing switch must be on or off." });
  for (const message of postcodes.errors) errors.push({ field: "postcodeRules", message });
  for (const message of validateDerryCorridorInput(input.derryCorridor)) errors.push({ field: "derryCorridor", message });
  for (const message of validateCityCentreFareInput(input.cityCentreFare)) errors.push({ field: "cityCentreFare", message });
  for (const message of validateCityCentreFareInput(input.bfsCityCentreFare, "Belfast International")) errors.push({ field: "bfsCityCentreFare", message });
  const defaults = defaultOwnerPricingSettings();

  const bfsMinimum = input.bfsMinimumSaloonFareGbp === undefined
    ? DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP
    : readRate(input.bfsMinimumSaloonFareGbp, "bfsMinimumSaloonFareGbp", errors);
  if (bfsMinimum != null && (bfsMinimum < 0 || bfsMinimum > 1000 || Math.abs(bfsMinimum * 100 - Math.round(bfsMinimum * 100)) > 1e-7)) {
    reject(errors, "bfsMinimumSaloonFareGbp", "Enter an amount from £0 to £1,000 with at most two decimal places.");
  }
  const bhdMinimum = input.bhdMinimumSaloonFareGbp === undefined
    ? DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP
    : readRate(input.bhdMinimumSaloonFareGbp, "bhdMinimumSaloonFareGbp", errors);
  if (bhdMinimum != null && (bhdMinimum < 0 || bhdMinimum > 1000 || Math.abs(bhdMinimum * 100 - Math.round(bhdMinimum * 100)) > 1e-7)) {
    reject(errors, "bhdMinimumSaloonFareGbp", "Enter an amount from £0 to £1,000 with at most two decimal places.");
  }

  const formula = { ...DEFAULT_SALOON_FORMULA };
  if (input.saloonFormula != null) {
    const rawFormula = input.saloonFormula as Record<string, unknown>;
    if (typeof rawFormula.enabled !== "boolean") reject(errors, "saloonFormula.enabled", "Choose ON or OFF.");
    formula.enabled = rawFormula.enabled === true;
    for (const key of ["startingChargeGbp", "ratePerMileGbp", "minimumFareGbp"] as const) {
      const value = readRate(rawFormula[key], `saloonFormula.${key}`, errors);
      const max = key === "ratePerMileGbp" ? 100 : 1000;
      if (value != null && (value < 0 || value > max || (key !== "startingChargeGbp" && value === 0))) {
        reject(errors, `saloonFormula.${key}`, `Enter a positive amount up to £${max}.`);
      }
      if (value != null) formula[key] = value;
    }
  }
  const saloonRaw = (input.saloon ?? {}) as Record<string, unknown>;
  const estateRaw = (input.estate ?? {}) as Record<string, unknown>;
  const minibusRaw = (input.minibus ?? {}) as Record<string, unknown>;
  const executiveExplicit = input.executive != null && typeof input.executive === "object";
  const executiveRaw = (executiveExplicit ? input.executive : {}) as Record<string, unknown>;
  const returnRaw = (input.returnDiscount ?? {}) as Record<string, unknown>;
  const dublinExplicit =
    input.dublinAirportFareAdjustment != null &&
    typeof input.dublinAirportFareAdjustment === "object";
  const dublinRaw = (dublinExplicit ? input.dublinAirportFareAdjustment : {}) as Record<string, unknown>;
  const eveningRaw = (input.evening ?? DEFAULT_EVENING_PRICING) as Record<string, unknown>;
  const christmasRaw = (input.christmas ?? DEFAULT_CHRISTMAS_PRICING) as Record<string, unknown>;
  const nightRaw = (input.night ?? {}) as Record<string, unknown>;
  const weekendRaw = (input.weekend ?? {}) as Record<string, unknown>;
  const meetGreetExplicit = input.meetGreet != null && typeof input.meetGreet === "object";
  const meetGreetRaw = (meetGreetExplicit ? input.meetGreet : {}) as Record<string, unknown>;

  const minimumFareGbp = readRate(saloonRaw.minimumFareGbp, "saloon.minimumFareGbp", errors);
  if (minimumFareGbp != null && (minimumFareGbp < 1 || minimumFareGbp > 250)) {
    reject(
      errors,
      "saloon.minimumFareGbp",
      "Saloon minimum fare must be between £1.00 and £250.00.",
    );
  }

  const floorMiles = readRate(saloonRaw.floorMiles, "saloon.floorMiles", errors);
  if (floorMiles != null && (floorMiles < 0 || floorMiles > 20 || !Number.isInteger(floorMiles))) {
    reject(errors, "saloon.floorMiles", "Saloon floor miles must be a whole number from 0 to 20.");
  }

  const knotsRaw = Array.isArray(saloonRaw.knots) ? saloonRaw.knots : null;
  if (!knotsRaw) {
    reject(errors, "saloon.knots", "Saloon distance points are required.");
  }
  const knots: SaloonKnot[] = [];
  if (knotsRaw) {
    if (knotsRaw.length < 2 || knotsRaw.length > 30) {
      reject(errors, "saloon.knots", "Saloon distance points must include between 2 and 30 entries.");
    }
    let previousMiles = -1;
    knotsRaw.forEach((entry, index) => {
      const row = (entry ?? {}) as Record<string, unknown>;
      const miles = readRate(row.miles, `saloon.knots.${index}.miles`, errors);
      const fareGbp = readRate(row.fareGbp, `saloon.knots.${index}.fareGbp`, errors);
      if (miles == null || fareGbp == null) return;
      if (miles <= previousMiles) {
        reject(
          errors,
          `saloon.knots.${index}.miles`,
          "Distance points must increase with each row.",
        );
      }
      if (miles < 0 || miles > 400) {
        reject(errors, `saloon.knots.${index}.miles`, "Each distance point must be between 0 and 400 miles.");
      }
      if (fareGbp < 1 || fareGbp > 800) {
        reject(errors, `saloon.knots.${index}.fareGbp`, "Each Saloon fare must be between £1.00 and £800.00.");
      }
      previousMiles = miles;
      knots.push({ miles, fareGbp });
    });
  }

  const estateUplift = readRate(estateRaw.upliftGbp, "estate.upliftGbp", errors);
  if (estateUplift != null && (estateUplift < 0 || estateUplift > 40)) {
    reject(errors, "estate.upliftGbp", "Estate uplift must be between £0.00 and £40.00.");
  }

  if (minibusRaw.publicEnabled != null && typeof minibusRaw.publicEnabled !== "boolean") {
    reject(errors, "minibus.publicEnabled", "Offer online must be on or off.");
  }

  if (minibusRaw.requestQuote != null && typeof minibusRaw.requestQuote !== "boolean") {
    reject(errors, "minibus.requestQuote", "8-Seater quote mode must be instant price or personal quote.");
  }

  if (executiveRaw.requestQuote != null && typeof executiveRaw.requestQuote !== "boolean") {
    reject(errors, "executive.requestQuote", "Business Class quote mode must be instant price or personal quote.");
  }

  const minibusMultiplier = readRate(minibusRaw.multiplier, "minibus.multiplier", errors);
  if (minibusMultiplier != null) {
    if (minibusMultiplier <= 0) {
      reject(errors, "minibus.multiplier", "8-Seater multiplier must be greater than zero.");
    } else if (minibusMultiplier < 1 || minibusMultiplier > 3) {
      reject(
        errors,
        "minibus.multiplier",
        "8-Seater multiplier must be between 1.00 and 3.00. Invalid values are rejected, not adjusted.",
      );
    }
  }

  let executiveMultiplier = DEFAULT_EXECUTIVE_MULTIPLIER;
  let executivePublicEnabled = true;
  let executiveMinimumFareGbp = DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP;
  let executiveInstantFromMiles = DEFAULT_BUSINESS_CLASS_INSTANT_FROM_MILES;
  if (executiveExplicit && Object.prototype.hasOwnProperty.call(executiveRaw, "instantFromMiles")) {
    const raw = executiveRaw.instantFromMiles;
    const miles = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(miles) || miles < 0 || miles > MAX_BUSINESS_CLASS_INSTANT_FROM_MILES) {
      reject(
        errors,
        "executive.instantFromMiles",
        `Business Class instant-price distance must be between 0 and ${MAX_BUSINESS_CLASS_INSTANT_FROM_MILES} miles.`,
      );
    } else {
      executiveInstantFromMiles = Math.round(miles * 10) / 10;
    }
  }
  if (executiveExplicit) {
    if (executiveRaw.publicEnabled != null && typeof executiveRaw.publicEnabled !== "boolean") {
      reject(errors, "executive.publicEnabled", "Offer Executive online must be on or off.");
    } else if (typeof executiveRaw.publicEnabled === "boolean") {
      executivePublicEnabled = executiveRaw.publicEnabled;
    }
    const parsed = readRate(executiveRaw.multiplier, "executive.multiplier", errors);
    if (parsed != null) {
      if (parsed < 1 || parsed > 3) {
        reject(
          errors,
          "executive.multiplier",
          "Executive multiplier must be between 1.00 and 3.00. Invalid values are rejected, not adjusted.",
        );
      } else {
        executiveMultiplier = Math.round(parsed * 100) / 100;
      }
    }
    if (Object.prototype.hasOwnProperty.call(executiveRaw, "minimumFareGbp")) {
      const parsedMinimum = readRate(
        executiveRaw.minimumFareGbp,
        "executive.minimumFareGbp",
        errors,
      );
      if (parsedMinimum != null) {
        if (parsedMinimum < 0 || parsedMinimum > MAX_BUSINESS_CLASS_MINIMUM_FARE_GBP) {
          reject(
            errors,
            "executive.minimumFareGbp",
            "Business Class minimum fare must be between £0.00 and £2,000.00.",
          );
        } else {
          executiveMinimumFareGbp = Math.round(parsedMinimum * 100) / 100;
        }
      }
    }
  }

  const returnRate = readRate(returnRaw.rate, "returnDiscount.rate", errors);
  if (returnRate != null && (returnRate < 0 || returnRate > 0.5)) {
    reject(
      errors,
      "returnDiscount.rate",
      "Return Booking Discount must be between 0% and 50%.",
    );
  }

  let dublinAirportFareAdjustmentRate = DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE;
  const dublinRateProvided =
    dublinExplicit && Object.prototype.hasOwnProperty.call(dublinRaw, "rate") && dublinRaw.rate !== "";
  if (dublinRateProvided) {
    const parsedDublin = readRate(
      dublinRaw.rate,
      "dublinAirportFareAdjustment.rate",
      errors,
    );
    if (parsedDublin != null && (parsedDublin < DUBLIN_AIRPORT_FARE_ADJUSTMENT_MIN_RATE || parsedDublin > 1)) {
      reject(
        errors,
        "dublinAirportFareAdjustment.rate",
        "Dublin Airport Fare Adjustment must be between -50% and +100%.",
      );
    } else if (parsedDublin != null) {
      dublinAirportFareAdjustmentRate = Math.round(parsedDublin * 10000) / 10000;
    }
  }

  if (input.evening != null && (typeof input.evening !== "object" || Array.isArray(input.evening))) {
    reject(errors, "evening", "Enter valid Evening pricing settings.");
  }
  if (typeof eveningRaw.enabled !== "boolean") {
    reject(errors, "evening.enabled", "Evening pricing enabled must be on or off.");
  }
  const eveningRate = readRate(eveningRaw.surchargeRate, "evening.surchargeRate", errors);
  if (eveningRate != null && (eveningRate < 0 || eveningRate > 1)) {
    reject(errors, "evening.surchargeRate", "Evening surcharge must be between 0% and 100%.");
  }
  const eveningStart = parseOwnerTimeInput(eveningRaw.startMinutes ?? eveningRaw.startTime);
  const eveningEnd = parseOwnerTimeInput(eveningRaw.endMinutes ?? eveningRaw.endTime);
  if (eveningStart == null) reject(errors, "evening.startMinutes", "Enter a valid Evening start time.");
  if (eveningEnd == null || eveningStart === eveningEnd) {
    reject(errors, "evening.endMinutes", "Enter a valid Evening end time different from the start.");
  }

  if (input.christmas != null && (typeof input.christmas !== "object" || Array.isArray(input.christmas))) {
    reject(errors, "christmas", "Enter valid Christmas pricing settings.");
  }
  if (typeof christmasRaw.enabled !== "boolean") {
    reject(errors, "christmas.enabled", "Christmas pricing enabled must be on or off.");
  }
  const christmasRate = readRate(christmasRaw.surchargeRate, "christmas.surchargeRate", errors);
  if (christmasRate != null && (christmasRate < 0 || christmasRate > 1)) {
    reject(errors, "christmas.surchargeRate", "Christmas surcharge must be between 0% and 100%.");
  }
  const christmasStart = parseMonthDayInput(christmasRaw.startMonthDay);
  const christmasEnd = parseMonthDayInput(christmasRaw.endMonthDay);
  if (christmasStart == null) reject(errors, "christmas.startMonthDay", "Enter a valid Christmas start date (day/month).");
  if (christmasEnd == null) reject(errors, "christmas.endMonthDay", "Enter a valid Christmas end date (day/month).");

  if (nightRaw.enabled != null && typeof nightRaw.enabled !== "boolean") {
    reject(errors, "night.enabled", "Night pricing enabled must be on or off.");
  }
  const nightRate = readRate(nightRaw.surchargeRate, "night.surchargeRate", errors);
  if (nightRate != null && (nightRate < 0 || nightRate > 1)) {
    reject(errors, "night.surchargeRate", "Night surcharge must be between 0% and 100%.");
  }
  const nightStart = parseOwnerTimeInput(nightRaw.startMinutes ?? nightRaw.startTime);
  const nightEnd = parseOwnerTimeInput(nightRaw.endMinutes ?? nightRaw.endTime);
  if (nightStart == null) {
    reject(errors, "night.startMinutes", "Enter a valid Night start time.");
  }
  if (nightEnd == null) {
    reject(errors, "night.endMinutes", "Enter a valid Night end time.");
  }
  if (nightStart != null && nightEnd != null && nightStart === nightEnd) {
    reject(errors, "night.endMinutes", "Night start and end cannot be the same time.");
  }

  if (weekendRaw.enabled != null && typeof weekendRaw.enabled !== "boolean") {
    reject(errors, "weekend.enabled", "Weekend pricing enabled must be on or off.");
  }
  const weekendRate = readRate(weekendRaw.surchargeRate, "weekend.surchargeRate", errors);
  if (weekendRate != null && (weekendRate < 0 || weekendRate > 1)) {
    reject(errors, "weekend.surchargeRate", "Weekend surcharge must be between 0% and 100%.");
  }
  const weekendDaysRaw = Array.isArray(weekendRaw.days) ? weekendRaw.days : defaults.weekend.days;
  const weekendDays = weekendDaysRaw
    .map((day) => Number(day))
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
  if (weekendDays.length === 0) {
    reject(errors, "weekend.days", "Select at least one Weekend day.");
  }

  const terminalRaw = (input.terminalAccess ?? defaults.terminalAccess) as Record<string, unknown>;
  const terminalAccess = { ...defaults.terminalAccess };
  for (const key of ["bfsGbp", "bhdGbp"] as const) {
    const amount = readRate(terminalRaw[key], `terminalAccess.${key}`, errors);
    if (amount != null && amount >= 0 && amount <= 100) terminalAccess[key] = Math.round(amount * 100) / 100;
    else reject(errors, `terminalAccess.${key}`, "Terminal access must be between £0.00 and £100.00.");
  }
  // Owner, 19 Dec 2026: only stored when switched on, so saved settings are unchanged while off.
  if (terminalRaw.alwaysIncluded === true) terminalAccess.alwaysIncluded = true;
  else delete terminalAccess.alwaysIncluded;
  let meetGreet = defaultMeetGreetFees();
  if (meetGreetExplicit) {
    const bfsGbp = readRate(meetGreetRaw.bfsGbp, "meetGreet.bfsGbp", errors);
    const bhdGbp = readRate(meetGreetRaw.bhdGbp, "meetGreet.bhdGbp", errors);
    const dubGbp = readRate(meetGreetRaw.dubGbp, "meetGreet.dubGbp", errors);
    const within = (amount: number | null, field: string) => {
      if (amount != null && (amount < 0 || amount > 100)) {
        reject(errors, field, "Meet & Greet fee must be between £0.00 and £100.00.");
      }
    };
    within(bfsGbp, "meetGreet.bfsGbp");
    within(bhdGbp, "meetGreet.bhdGbp");
    within(dubGbp, "meetGreet.dubGbp");
    if (bfsGbp != null && bhdGbp != null && dubGbp != null) {
      meetGreet = {
        bfsGbp: Math.round(bfsGbp * 100) / 100,
        bhdGbp: Math.round(bhdGbp * 100) / 100,
        dubGbp: Math.round(dubGbp * 100) / 100,
      };
    }
  }

  const emailRaw = (input.meetGreetEmail ?? {}) as Partial<MeetGreetEmailSettings>;
  const meetGreetEmail = defaultMeetGreetEmailSettings();
  for (const airport of ["BFS", "BHD", "DUB"] as const) {
    const enabled = emailRaw.enabled?.[airport];
    if (enabled != null && typeof enabled !== "boolean") reject(errors, `meetGreetEmail.${airport}`, "Email offer must be on or off.");
    meetGreetEmail.enabled[airport] = enabled === true;
    const since = emailRaw.enabledSince?.[airport];
    if (typeof since === "string" && Number.isFinite(Date.parse(since))) meetGreetEmail.enabledSince[airport] = since;
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const expectedVersion = Number(input.version);
  return {
    ok: true,
    settings: {
      bfsMinimumSaloonFareGbp: bfsMinimum ?? DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP,
      bhdMinimumSaloonFareGbp: bhdMinimum ?? DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP,
      saloonFormula: formula,
      postcodeRules: postcodes.rules,
      postcodePricingEnabled: postcodePricingIsEnabled(input.postcodePricingEnabled, postcodes.rules),
      derryCorridor: normalizeDerryCorridor(input.derryCorridor),
      cityCentreFare: normalizeCityCentreFare(input.cityCentreFare),
      bfsCityCentreFare: normalizeBfsCityCentreFare(input.bfsCityCentreFare),
      schemaVersion: OWNER_PRICING_SCHEMA_VERSION,
      version: Number.isInteger(expectedVersion) && expectedVersion > 0 ? expectedVersion : defaults.version,
      updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : defaults.updatedAt,
      saloon: {
        minimumFareGbp: minimumFareGbp ?? defaults.saloon.minimumFareGbp,
        floorMiles: floorMiles ?? defaults.saloon.floorMiles,
        knots: knots.length >= 2 ? knots : defaults.saloon.knots,
      },
      estate: {
        upliftGbp: estateUplift ?? defaults.estate.upliftGbp,
      },
      minibus: {
        publicEnabled: minibusRaw.publicEnabled === true,
        requestQuote: minibusRaw.requestQuote === true,
        multiplier: minibusMultiplier ?? defaults.minibus.multiplier,
      },
      executive: {
        requestQuote: executiveRaw.requestQuote === true,
        instantFromMiles: executiveInstantFromMiles,
        publicEnabled: executivePublicEnabled,
        multiplier: executiveMultiplier,
        minimumFareGbp: executiveMinimumFareGbp,
      },
      returnDiscount: {
        rate: returnRate ?? defaults.returnDiscount.rate,
      },
      dublinAirportFareAdjustment: {
        rate: dublinAirportFareAdjustmentRate,
      },
      evening: {
        enabled: eveningRaw.enabled === true,
        surchargeRate: eveningRate ?? DEFAULT_EVENING_PRICING.surchargeRate,
        startMinutes: eveningStart ?? DEFAULT_EVENING_PRICING.startMinutes,
        endMinutes: eveningEnd ?? DEFAULT_EVENING_PRICING.endMinutes,
      },
      specialDateFares: specialDateFares as SpecialDateFare[],
      christmas: {
        enabled: christmasRaw.enabled === true,
        surchargeRate: christmasRate ?? DEFAULT_CHRISTMAS_PRICING.surchargeRate,
        startMonthDay: christmasStart ?? DEFAULT_CHRISTMAS_PRICING.startMonthDay,
        endMonthDay: christmasEnd ?? DEFAULT_CHRISTMAS_PRICING.endMonthDay,
      },
      night: {
        enabled: nightRaw.enabled !== false,
        surchargeRate: nightRate ?? defaults.night.surchargeRate,
        startMinutes: nightStart ?? defaults.night.startMinutes,
        endMinutes: nightEnd ?? defaults.night.endMinutes,
      },
      weekend: {
        enabled: weekendRaw.enabled !== false,
        surchargeRate: weekendRate ?? defaults.weekend.surchargeRate,
        days: weekendDays,
      },
      terminalAccess,
      meetGreet,
      meetGreetEmail,
      bankHoliday: {
        sharesWeekendSurcharge: true,
        daytimeExtraSurcharge: false,
      },
      surchargeStacking: SURCHARGE_STACKING_RULE,
    },
  };
}

/**
 * Safe read path. Corrupt, partial, or unknown-schema objects fall back to
 * approved defaults. Public Minibus never fails open.
 */
export function normalizeOwnerPricingSettings(raw: unknown): OwnerPricingSettings {
  const defaults = defaultOwnerPricingSettings();
  if (!raw || typeof raw !== "object") {
    return defaults;
  }
  const input = raw as Record<string, unknown>;
  const schemaVersion = Number(input.schemaVersion);
  if (schemaVersion !== OWNER_PRICING_SCHEMA_VERSION && Number.isFinite(schemaVersion) && schemaVersion > OWNER_PRICING_SCHEMA_VERSION) {
    return defaults;
  }

  const validated = validateOwnerPricingInput(raw);
  if (!validated.ok) {
    return defaults;
  }

  return {
    ...validated.settings,
    minibus: {
      ...validated.settings.minibus,
      publicEnabled: (input.minibus as { publicEnabled?: unknown } | undefined)?.publicEnabled === true,
    },
    bankHoliday: defaults.bankHoliday,
    surchargeStacking: SURCHARGE_STACKING_RULE,
  };
}

export function toPublicOwnerPricingConfig(
  settings: OwnerPricingSettings,
): PublicOwnerPricingConfig {
  return {
    bfsMinimumSaloonFareGbp: settings.bfsMinimumSaloonFareGbp ?? DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP,
    bhdMinimumSaloonFareGbp: settings.bhdMinimumSaloonFareGbp ?? DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP,
    schemaVersion: settings.schemaVersion,
    version: settings.version,
    updatedAt: settings.updatedAt,
    postcodePricingEnabled: settings.saloonFormula?.enabled !== true && postcodePricingIsEnabled(settings.postcodePricingEnabled, settings.postcodeRules),
    postcodeRules: postcodePricingIsEnabled(settings.postcodePricingEnabled, settings.postcodeRules) ? (settings.postcodeRules ?? []).filter(r => r.enabled && postcodeRuleApproved(r)).map(({ district, airportCode, saloonFareGbp, enabled, direction }) => ({ district, airportCode, saloonFareGbp, enabled, direction, approvalStatus: "approved" as const })) : [],
    saloonFormula: { ...(settings.saloonFormula ?? DEFAULT_SALOON_FORMULA) },
    derryCorridor: normalizeDerryCorridor(settings.derryCorridor),
    cityCentreFare: normalizeCityCentreFare(settings.cityCentreFare),
    bfsCityCentreFare: normalizeBfsCityCentreFare(settings.bfsCityCentreFare),
    saloon: settings.saloon,
    estate: settings.estate,
    minibus: {
      publicEnabled: settings.minibus.publicEnabled === true,
      requestQuote: settings.minibus.requestQuote === true,
      multiplier: settings.minibus.multiplier,
    },
    executive: {
      requestQuote: settings.executive.requestQuote === true,
      instantFromMiles: businessClassInstantFromMiles(settings),
      publicEnabled: settings.executive.publicEnabled !== false,
      multiplier: settings.executive.multiplier,
      minimumFareGbp:
        settings.executive.minimumFareGbp ?? DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP,
    },
    returnDiscount: settings.returnDiscount,
    dublinAirportFareAdjustment: {
      rate:
        settings.dublinAirportFareAdjustment?.rate ??
        DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE,
    },
    evening: settings.evening ?? { ...DEFAULT_EVENING_PRICING },
    specialDateFares: settings.specialDateFares ?? defaultSpecialDateFares(),
    ...(settings.eventVenuePickups?.length ? { eventVenuePickups: settings.eventVenuePickups } : {}),
    christmas: settings.christmas ?? { ...DEFAULT_CHRISTMAS_PRICING },
    night: settings.night,
    weekend: settings.weekend,
    terminalAccess: settings.terminalAccess,
    meetGreet: settings.meetGreet,
    surchargeStacking: SURCHARGE_STACKING_RULE,
    irelandPickupsIntoBelfastInstant: true,
  };
}

export function ownerPricingEngineOptions(settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null) {
  const resolved = settings ? normalizeOwnerPricingSettings(settings) : defaultOwnerPricingSettings();
  return {
    bfsMinimumSaloonFareGbp: resolved.bfsMinimumSaloonFareGbp ?? DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP,
    bhdMinimumSaloonFareGbp: resolved.bhdMinimumSaloonFareGbp ?? DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP,
    estatePremiumGbp: resolved.estate.upliftGbp,
    minibusMultiplier: resolved.minibus.multiplier,
    executiveMultiplier: resolved.executive.multiplier,
    executiveMinimumFareGbp:
      resolved.executive.minimumFareGbp ?? DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP,
    publicExecutiveEnabled: resolved.executive.publicEnabled !== false,
    saloonFormula: resolved.saloonFormula,
    saloonMinimumGbp: resolved.saloon.minimumFareGbp,
    saloonFloorMiles: resolved.saloon.floorMiles,
    saloonKnots: resolved.saloon.knots.map((knot) => [knot.miles, knot.fareGbp] as const),
    returnDiscountRate: resolved.returnDiscount.rate,
    dublinAirportFareAdjustmentRate:
      resolved.dublinAirportFareAdjustment?.rate ?? DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE,
    eveningEnabled: resolved.evening?.enabled === true,
    eveningRate: resolved.evening?.surchargeRate ?? 0,
    eveningStartMinutes: resolved.evening?.startMinutes ?? DEFAULT_EVENING_PRICING.startMinutes,
    eveningEndMinutes: resolved.evening?.endMinutes ?? DEFAULT_EVENING_PRICING.endMinutes,
    christmasEnabled: resolved.christmas?.enabled === true,
    christmasRate: resolved.christmas?.surchargeRate ?? 0,
    christmasStartMonthDay: resolved.christmas?.startMonthDay ?? DEFAULT_CHRISTMAS_PRICING.startMonthDay,
    christmasEndMonthDay: resolved.christmas?.endMonthDay ?? DEFAULT_CHRISTMAS_PRICING.endMonthDay,
    nightEnabled: resolved.night.enabled,
    nightRate: resolved.night.surchargeRate,
    nightStartMinutes: resolved.night.startMinutes,
    nightEndMinutes: resolved.night.endMinutes,
    weekendEnabled: resolved.weekend.enabled,
    weekendRate: resolved.weekend.surchargeRate,
    weekendDays: resolved.weekend.days,
    publicMinibusEnabled: resolved.minibus.publicEnabled === true,
    derryCorridor: normalizeDerryCorridor(resolved.derryCorridor),
  };
}

export function isDublinAirportCode(code: string | null | undefined): boolean {
  return String(code ?? "").trim().toUpperCase() === "DUB";
}

/**
 * Increase a vehicle journey fare for a Dublin Airport transfer.
 * 0% and non-Dublin journeys return the fare unchanged.
 * Tolls, parking, access fees and extras are not passed in here.
 */
export function dublinAirportJourneyFareGbp(
  journeyFareGbp: number,
  dublinAirport: boolean,
  rate: number,
): number {
  const fare = Number(journeyFareGbp);
  const r = Number(rate);
  if (!dublinAirport || !Number.isFinite(r) || r === 0 || !Number.isFinite(fare)) return fare;
  // Positive raises the journey fare; negative lowers it (never below -50%).
  const bounded = Math.min(1, Math.max(DUBLIN_AIRPORT_FARE_ADJUSTMENT_MIN_RATE, r));
  return roundGbp(fare * (1 + bounded));
}

export function formatPercentFromRate(rate: number): string {
  const pct = Math.round(Number(rate) * 1000) / 10;
  if (!Number.isFinite(pct)) return "0%";
  return Number.isInteger(pct) ? `${pct}%` : `${pct}%`;
}

export function describeOwnerPricingValue(path: string, settings: OwnerPricingSettings): string {
  if (path.startsWith("meetGreetEmail.")) return settings.meetGreetEmail?.enabled[path.split(".")[1] as "BFS" | "BHD" | "DUB"] ? "ON" : "OFF";
  switch (path) {
    case "bfsMinimumSaloonFareGbp":
      return `£${(settings.bfsMinimumSaloonFareGbp ?? DEFAULT_BFS_MINIMUM_SALOON_FARE_GBP).toFixed(2)}`;
    case "bhdMinimumSaloonFareGbp": {
      const bhd = settings.bhdMinimumSaloonFareGbp ?? DEFAULT_BHD_MINIMUM_SALOON_FARE_GBP;
      return bhd > 0 ? `£${bhd.toFixed(2)}` : "No minimum";
    }
    case "saloonFormula": {
      const formula = settings.saloonFormula ?? DEFAULT_SALOON_FORMULA;
      return `${formula.enabled ? "ON" : "OFF"}; starting £${formula.startingChargeGbp.toFixed(2)}; £${formula.ratePerMileGbp.toFixed(2)} per road mile; minimum £${formula.minimumFareGbp.toFixed(2)}`;
    }
    case "saloon.minimumFareGbp":
      return `£${settings.saloon.minimumFareGbp.toFixed(2)}`;
    case "saloon.floorMiles":
      return `${settings.saloon.floorMiles} miles`;
    case "saloon.knots":
      return settings.saloon.knots.map((knot) => `${knot.miles}mi £${knot.fareGbp}`).join(", ");
    case "estate.upliftGbp":
      return `£${settings.estate.upliftGbp.toFixed(2)}`;
    case "postcodeRules":
      return JSON.stringify(settings.postcodeRules ?? []);
    case "cityCentreFare.enabled":
      return normalizeCityCentreFare(settings.cityCentreFare).enabled ? "ON" : "OFF";
    case "cityCentreFare.saloonFareGbp":
      return `£${normalizeCityCentreFare(settings.cityCentreFare).saloonFareGbp.toFixed(2)}`;
    case "cityCentreFare.nightExtraGbp":
      return `£${normalizeCityCentreFare(settings.cityCentreFare).nightExtraGbp.toFixed(2)}`;
    case "bfsCityCentreFare.enabled":
      return normalizeBfsCityCentreFare(settings.bfsCityCentreFare).enabled ? "ON" : "OFF";
    case "bfsCityCentreFare.saloonFareGbp":
      return `£${normalizeBfsCityCentreFare(settings.bfsCityCentreFare).saloonFareGbp.toFixed(2)}`;
    case "bfsCityCentreFare.nightExtraGbp":
      return `£${normalizeBfsCityCentreFare(settings.bfsCityCentreFare).nightExtraGbp.toFixed(2)}`;
    case "derryCorridor.enabled":
      return normalizeDerryCorridor(settings.derryCorridor).enabled ? "ON" : "OFF";
    case "derryCorridor.bfsSaloonFareGbp":
      return `£${normalizeDerryCorridor(settings.derryCorridor).bfsSaloonFareGbp.toFixed(2)}`;
    case "derryCorridor.belfastSaloonFareGbp":
      return `£${normalizeDerryCorridor(settings.derryCorridor).belfastSaloonFareGbp.toFixed(2)}`;
    case "postcodePricingEnabled":
      return postcodePricingIsEnabled(settings.postcodePricingEnabled, settings.postcodeRules) ? "ON" : "OFF";
    case "minibus.publicEnabled":
      return settings.minibus.publicEnabled ? "ON" : "OFF";
    case "minibus.requestQuote":
      return settings.minibus.requestQuote ? "Request a personal quote" : "Instant price";
    case "minibus.multiplier":
      return String(settings.minibus.multiplier);
    case "executive.requestQuote":
      return settings.executive.requestQuote ? "Request a personal quote" : "Instant price";
    case "executive.instantFromMiles": {
      const miles = businessClassInstantFromMiles(settings);
      return miles > 0 ? `Instant price from ${miles} miles` : "Instant price at any distance";
    }
    case "executive.publicEnabled":
      return settings.executive.publicEnabled ? "ON" : "OFF";
    case "executive.multiplier":
      return String(settings.executive.multiplier);
    case "executive.minimumFareGbp":
      return `£${settings.executive.minimumFareGbp.toFixed(2)}`;
    case "returnDiscount.rate":
      return formatPercentFromRate(settings.returnDiscount.rate);
    case "dublinAirportFareAdjustment.rate":
      return formatPercentFromRate(
        settings.dublinAirportFareAdjustment?.rate ?? DEFAULT_DUBLIN_AIRPORT_FARE_ADJUSTMENT_RATE,
      );
    case "evening.enabled":
      return settings.evening?.enabled ? "ON" : "OFF";
    case "evening.surchargeRate":
      return formatPercentFromRate(settings.evening?.surchargeRate ?? 0);
    case "evening.startMinutes":
      return formatMinutesAsTime(settings.evening?.startMinutes ?? DEFAULT_EVENING_PRICING.startMinutes);
    case "evening.endMinutes":
      return formatMinutesAsTime(settings.evening?.endMinutes ?? DEFAULT_EVENING_PRICING.endMinutes);
    case "specialDateFares":
      return (settings.specialDateFares ?? defaultSpecialDateFares()).map(r =>
        `${r.name} (${r.enabled ? "on" : "off"}), ${formatPercentFromRate(r.rate)}, ${r.direction} ${r.venue}, ${r.start} – ${r.end}${r.annual ? " annually" : ""}`
      ).join(" / ");
    case "christmas.enabled":
      return settings.christmas?.enabled ? "ON" : "OFF";
    case "christmas.surchargeRate":
      return formatPercentFromRate(settings.christmas?.surchargeRate ?? 0);
    case "christmas.startMonthDay":
      return formatMonthDay(settings.christmas?.startMonthDay ?? DEFAULT_CHRISTMAS_PRICING.startMonthDay);
    case "christmas.endMonthDay":
      return formatMonthDay(settings.christmas?.endMonthDay ?? DEFAULT_CHRISTMAS_PRICING.endMonthDay);
    case "night.enabled":
      return settings.night.enabled ? "ON" : "OFF";
    case "night.surchargeRate":
      return formatPercentFromRate(settings.night.surchargeRate);
    case "night.startMinutes":
      return formatMinutesAsTime(settings.night.startMinutes);
    case "night.endMinutes":
      return formatMinutesAsTime(settings.night.endMinutes);
    case "weekend.enabled":
      return settings.weekend.enabled ? "ON" : "OFF";
    case "weekend.surchargeRate":
      return formatPercentFromRate(settings.weekend.surchargeRate);
    case "weekend.days":
      return settings.weekend.days
        .map((day) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day] ?? String(day))
        .join(", ");
    case "terminalAccess.bfsGbp": return `£${settings.terminalAccess.bfsGbp.toFixed(2)}`;
    case "terminalAccess.bhdGbp": return `£${settings.terminalAccess.bhdGbp.toFixed(2)}`;
    case "terminalAccess.alwaysIncluded": return settings.terminalAccess.alwaysIncluded === true ? "ON" : "OFF";
    case "meetGreet.bfsGbp":
      return `£${settings.meetGreet.bfsGbp.toFixed(2)}`;
    case "meetGreet.bhdGbp":
      return `£${settings.meetGreet.bhdGbp.toFixed(2)}`;
    case "meetGreet.dubGbp":
      return `£${settings.meetGreet.dubGbp.toFixed(2)}`;
    default:
      return "";
  }
}

const DIFF_PATHS = [
  "bfsMinimumSaloonFareGbp",
  "bhdMinimumSaloonFareGbp",
  "saloonFormula",
  "postcodePricingEnabled",
  "postcodeRules",
  "cityCentreFare.enabled",
  "cityCentreFare.saloonFareGbp",
  "cityCentreFare.nightExtraGbp",
  "bfsCityCentreFare.enabled",
  "bfsCityCentreFare.saloonFareGbp",
  "bfsCityCentreFare.nightExtraGbp",
  "derryCorridor.enabled",
  "derryCorridor.bfsSaloonFareGbp",
  "derryCorridor.belfastSaloonFareGbp",
  "saloon.minimumFareGbp",
  "saloon.floorMiles",
  "saloon.knots",
  "estate.upliftGbp",
  "minibus.publicEnabled",
  "minibus.requestQuote",
  "minibus.multiplier",
  "executive.requestQuote",
  "executive.instantFromMiles",
  "executive.publicEnabled",
  "executive.multiplier",
  "executive.minimumFareGbp",
  "returnDiscount.rate",
  "dublinAirportFareAdjustment.rate",
  "evening.enabled",
  "evening.surchargeRate",
  "evening.startMinutes",
  "evening.endMinutes",
  "specialDateFares",
  "christmas.enabled",
  "christmas.surchargeRate",
  "christmas.startMonthDay",
  "christmas.endMonthDay",
  "night.enabled",
  "night.surchargeRate",
  "night.startMinutes",
  "night.endMinutes",
  "weekend.enabled",
  "weekend.surchargeRate",
  "weekend.days",
  "meetGreetEmail.BFS",
  "meetGreetEmail.BHD",
  "meetGreetEmail.DUB",
  "terminalAccess.bfsGbp",
  "terminalAccess.bhdGbp",
  "terminalAccess.alwaysIncluded",
  "meetGreet.bfsGbp",
  "meetGreet.bhdGbp",
  "meetGreet.dubGbp",
] as const;

const DIFF_LABELS: Record<(typeof DIFF_PATHS)[number], string> = {
  "bfsMinimumSaloonFareGbp": "Belfast International Airport — Minimum Saloon Fare",
  "bhdMinimumSaloonFareGbp": "Belfast City Airport — Minimum Saloon Fare",
  "saloonFormula": "Saloon mileage formula",
  "postcodeRules": "Postcode Pricing rules (district to airport)",
  "postcodePricingEnabled": "Postcode Pricing feature switch",
  "cityCentreFare.enabled": "Belfast city centre ↔ Belfast City Airport price",
  "cityCentreFare.saloonFareGbp": "Belfast city centre ↔ Belfast City Airport — Saloon price",
  "cityCentreFare.nightExtraGbp": "Belfast city centre ↔ Belfast City Airport — extra at night",
  "bfsCityCentreFare.enabled": "Belfast city centre ↔ Belfast International price",
  "bfsCityCentreFare.saloonFareGbp": "Belfast city centre ↔ Belfast International — Saloon price",
  "bfsCityCentreFare.nightExtraGbp": "Belfast city centre ↔ Belfast International — extra at night",
  "derryCorridor.enabled": "Derry corridor fare",
  "derryCorridor.bfsSaloonFareGbp": "Derry corridor — Belfast International Saloon fare",
  "derryCorridor.belfastSaloonFareGbp": "Derry corridor — Belfast City / Greater Belfast Saloon fare",
  "saloon.minimumFareGbp": "Saloon minimum fare",
  "saloon.floorMiles": "Saloon floor distance",
  "saloon.knots": "Saloon distance rates",
  "estate.upliftGbp": "Estate uplift",
  "minibus.publicEnabled": "8-Seater Minibus offer online",
  "minibus.requestQuote": "8-Seater Minibus quote mode",
  "minibus.multiplier": "8-Seater Minibus multiplier",
  "executive.requestQuote": "Business Class quote mode",
  "executive.instantFromMiles": "Business Class instant-price distance",
  "executive.publicEnabled": "Offer Executive online",
  "executive.multiplier": "Executive multiplier",
  "executive.minimumFareGbp": "Business Class minimum fare",
  "returnDiscount.rate": "Return Booking Discount",
  "dublinAirportFareAdjustment.rate": "Dublin Airport Fare Adjustment",
  "evening.enabled": "Evening pricing",
  "evening.surchargeRate": "Evening surcharge",
  "evening.startMinutes": "Evening starts",
  "evening.endMinutes": "Evening ends",
  "specialDateFares": "Events and special dates",
  "christmas.enabled": "Christmas pricing",
  "christmas.surchargeRate": "Christmas surcharge",
  "christmas.startMonthDay": "Christmas starts",
  "christmas.endMonthDay": "Christmas ends",
  "night.enabled": "Night pricing",
  "night.surchargeRate": "Night surcharge",
  "night.startMinutes": "Night starts",
  "night.endMinutes": "Night ends",
  "weekend.enabled": "Weekend pricing",
  "weekend.surchargeRate": "Weekend surcharge",
  "weekend.days": "Weekend days",
  "meetGreetEmail.BFS": "Belfast International Meet & Greet email",
  "meetGreetEmail.BHD": "Belfast City Meet & Greet email",
  "meetGreetEmail.DUB": "Dublin Meet & Greet email",
  "terminalAccess.bfsGbp": "Terminal Access Belfast International",
  "terminalAccess.bhdGbp": "Terminal Access Belfast City",
  "terminalAccess.alwaysIncluded": "Always include Belfast airport access charges",
  "meetGreet.bfsGbp": "Meet & Greet Belfast International",
  "meetGreet.bhdGbp": "Meet & Greet Belfast City",
  "meetGreet.dubGbp": "Meet & Greet Dublin Airport",
};

export function diffOwnerPricingSettings(
  previous: OwnerPricingSettings,
  next: OwnerPricingSettings,
): OwnerPricingAuditChange[] {
  return DIFF_PATHS.flatMap((path) => {
    const oldValue = describeOwnerPricingValue(path, previous);
    const newValue = describeOwnerPricingValue(path, next);
    if (oldValue === newValue) return [];
    return [{ setting: DIFF_LABELS[path], oldValue, newValue }];
  });
}

export function minibusBaseFareFromSaloon(
  saloonGbp: number,
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
): { estateGbp: number; minibusExactGbp: number; minibusQuotedGbp: number } {
  const options = ownerPricingEngineOptions(settings);
  const estateGbp = calculateUniversalEstateJourneyFareGbp(saloonGbp, options.estatePremiumGbp);
  const minibusExactGbp = Math.round(estateGbp * options.minibusMultiplier * 100) / 100;
  const quoted = calculateUniversalJourneyFareGbp(0, "Minibus (5–7 passengers)", {
    estatePremiumGbp: options.estatePremiumGbp,
    minibusMultiplier: options.minibusMultiplier,
    saloonFareGbp: saloonGbp,
  });
  return {
    estateGbp,
    minibusExactGbp,
    minibusQuotedGbp: quoted.journeyFareGbp,
  };
}

export function previewVehicleFaresFromSaloon(
  saloonGbp: number,
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
) {
  const options = ownerPricingEngineOptions(settings);
  const estateGbp = calculateUniversalEstateJourneyFareGbp(saloonGbp, options.estatePremiumGbp);
  const minibus = minibusBaseFareFromSaloon(saloonGbp, settings);
  return {
    saloonGbp: Math.round(Number(saloonGbp) || 0),
    estateGbp,
    minibusExactGbp: minibus.minibusExactGbp,
    minibusQuotedGbp: minibus.minibusQuotedGbp,
    estateUpliftGbp: options.estatePremiumGbp,
    minibusMultiplier: options.minibusMultiplier,
    executiveMultiplier: options.executiveMultiplier,
    executiveGbp: calculateUniversalJourneyFareGbp(0, "Executive Saloon (1–4 passengers)", {
      saloonFareGbp: saloonGbp,
      executiveMultiplier: options.executiveMultiplier,
      estatePremiumGbp: options.estatePremiumGbp,
    }).journeyFareGbp,
  };
}

export function previewSurchargeOnBase(
  baseGbp: number,
  rate: number,
): { surchargeGbp: number; totalGbp: number } {
  const base = Number(baseGbp) || 0;
  const surchargeGbp = Math.round(base * rate * 100) / 100;
  return { surchargeGbp, totalGbp: Math.round((base + surchargeGbp) * 100) / 100 };
}

export function isPublicMinibusVehicle(vehicleType: string | null | undefined): boolean {
  return String(vehicleType ?? "").toLowerCase().includes("minibus");
}

export function publicMaxPassengers(publicMinibusEnabled: boolean): number {
  return publicMinibusEnabled === true ? MINIBUS_MAX_PASSENGERS : MAX_PASSENGERS;
}

export function publicMaxSuitcases(publicMinibusEnabled: boolean): number {
  return publicMinibusEnabled === true ? 5 : 4;
}

export function publicMinibusAllowed(
  vehicleType: string,
  options: { publicMinibusEnabled: boolean; ownerMode?: boolean },
): boolean {
  if (!isPublicMinibusVehicle(vehicleType)) return true;
  if (options.ownerMode) return true;
  return options.publicMinibusEnabled === true;
}

export type PremiumWindowRules = {
  christmasEnabled?: boolean;
  christmasStartMonthDay?: string;
  christmasEndMonthDay?: string;
  eveningEnabled?: boolean;
  eveningStartMinutes?: number;
  eveningEndMinutes?: number;
  nightEnabled: boolean;
  nightStartMinutes: number;
  nightEndMinutes: number;
  weekendEnabled: boolean;
  weekendDays: number[];
};

export function defaultPremiumWindowRules(): PremiumWindowRules {
  return {
    nightEnabled: true,
    nightStartMinutes: DEFAULT_NIGHT_START_MINUTES,
    nightEndMinutes: DEFAULT_NIGHT_END_MINUTES,
    weekendEnabled: true,
    weekendDays: [...DEFAULT_WEEKEND_DAYS],
  };
}

export function isWeekendDay(day: number, rules: PremiumWindowRules = defaultPremiumWindowRules()): boolean {
  return rules.weekendEnabled && rules.weekendDays.includes(day);
}

export function isNightMinutes(
  minutes: number,
  rules: PremiumWindowRules = defaultPremiumWindowRules(),
): boolean {
  if (!rules.nightEnabled) return false;
  const start = rules.nightStartMinutes;
  const end = rules.nightEndMinutes;
  if (start === end) return false;
  if (start > end) {
    return minutes >= start || minutes < end;
  }
  return minutes >= start && minutes < end;
}

/** "MM-DD" inclusive range; start after end means it crosses New Year. */
export function isMonthDayInRange(monthDay: string, start: string, end: string): boolean {
  if (!/^\d{2}-\d{2}$/.test(monthDay)) return false;
  return start <= end ? monthDay >= start && monthDay <= end : monthDay >= start || monthDay <= end;
}

/** Accepts "MM-DD", "DD/MM" or "DD/MM/YYYY"; returns "MM-DD" or null. */
export function parseMonthDayInput(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  let month: number;
  let day: number;
  let m = raw.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) {
    month = Number(m[1]);
    day = Number(m[2]);
  } else if ((m = raw.match(/^(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?$/))) {
    day = Number(m[1]);
    month = Number(m[2]);
  } else {
    return null;
  }
  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1]) return null;
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** "12-14" -> "14 December". */
export function formatMonthDay(monthDay: string): string {
  const [month, day] = monthDay.split("-").map(Number);
  const names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return month >= 1 && month <= 12 ? `${day} ${names[month - 1]}` : monthDay;
}

export function surchargeRateForDateTime(input: {
  day: number;
  minutes: number;
  /** Pickup date (YYYY-MM-DD, Europe/London) — needed for the Christmas period. */
  date?: string;
  christmasRate?: number;
  nightRate: number;
  eveningRate?: number;
  weekendRate: number;
  rules?: PremiumWindowRules;
}): number {
  const rules = input.rules ?? defaultPremiumWindowRules();
  const weekend = isWeekendDay(input.day, rules);
  const night = !weekend && isNightMinutes(input.minutes, rules);
  const weekendAlsoNight = weekend && isNightMinutes(input.minutes, rules);
  const rates: number[] = [];
  if (rules.eveningEnabled && isNightMinutes(input.minutes, {
    ...rules,
    nightEnabled: true,
    nightStartMinutes: rules.eveningStartMinutes ?? DEFAULT_EVENING_PRICING.startMinutes,
    nightEndMinutes: rules.eveningEndMinutes ?? DEFAULT_EVENING_PRICING.endMinutes,
  })) rates.push(input.eveningRate ?? 0);
  if (
    rules.christmasEnabled &&
    input.date &&
    isMonthDayInRange(
      input.date.slice(5, 10),
      rules.christmasStartMonthDay ?? DEFAULT_CHRISTMAS_PRICING.startMonthDay,
      rules.christmasEndMonthDay ?? DEFAULT_CHRISTMAS_PRICING.endMonthDay,
    )
  ) {
    rates.push(input.christmasRate ?? 0);
  }
  if (night && rules.nightEnabled) rates.push(input.nightRate);
  if (weekend && rules.weekendEnabled) rates.push(input.weekendRate);
  if (weekendAlsoNight && rules.nightEnabled) rates.push(input.nightRate);
  if (rates.length === 0) return 0;
  return Math.max(...rates);
}

export function isChristmasTrip(
  options: { christmasEnabled: boolean; christmasStartMonthDay: string; christmasEndMonthDay: string },
  tripDates: Array<string | null | undefined>,
): boolean {
  return (
    options.christmasEnabled &&
    tripDates.some(
      (date) =>
        typeof date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        isMonthDayInRange(date.slice(5, 10), options.christmasStartMonthDay, options.christmasEndMonthDay),
    )
  );
}

export function nightWeekendSurchargeLabel(
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
  /** Pickup dates (YYYY-MM-DD); a trip in the Christmas period is labelled as such. */
  tripDates: Array<string | null | undefined> = [],
): string {
  const options = ownerPricingEngineOptions(settings);
  if (options.christmasEnabled && isChristmasTrip(options, tripDates)) {
    return `Christmas ${formatPercentFromRate(options.christmasRate)} surcharge`;
  }
  const nightPct = formatPercentFromRate(options.nightRate);
  const weekendPct = formatPercentFromRate(options.weekendRate);
  if (options.eveningEnabled) {
    const labels = [`Evening ${formatPercentFromRate(options.eveningRate)}`];
    if (options.nightEnabled) labels.push(`Night ${nightPct}`);
    if (options.weekendEnabled) labels.push(`Weekend ${weekendPct}`);
    return `${labels.join(" / ")} surcharge`;
  }
  if (nightPct === weekendPct) {
    return `Night & Weekend Surcharge (${nightPct})`;
  }
  return `Night ${nightPct} / Weekend ${weekendPct} surcharge`;
}

export function nightWeekendSurchargeExplanation(
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
): string {
  const options = ownerPricingEngineOptions(settings);
  const nightPct = formatPercentFromRate(options.nightRate);
  const weekendPct = formatPercentFromRate(options.weekendRate);
  const start = formatMinutesAsTime(options.nightStartMinutes);
  const end = formatMinutesAsTime(options.nightEndMinutes);
  const weekendDays = options.weekendDays
    .slice()
    .sort((a, b) => a - b)
    .map((day) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day])
    .join(" and ");
  const periods: string[] = [];
  if (options.christmasEnabled) periods.push(`A ${formatPercentFromRate(options.christmasRate)} Christmas surcharge applies to pickups from ${formatMonthDay(options.christmasStartMonthDay)} to ${formatMonthDay(options.christmasEndMonthDay)}.`);
  if (options.eveningEnabled) periods.push(`A ${formatPercentFromRate(options.eveningRate)} Evening surcharge applies between ${formatMinutesAsTime(options.eveningStartMinutes)} and ${formatMinutesAsTime(options.eveningEndMinutes)}.`);
  if (options.nightEnabled) periods.push(`A ${nightPct} Night surcharge applies between ${start} and ${end}.`);
  if (options.weekendEnabled) periods.push(`A ${weekendPct} Weekend surcharge applies all day ${weekendDays}.`);
  if ((settings?.specialDateFares ?? defaultSpecialDateFares()).some(rule => rule.enabled && rule.rate > 0)) {
    periods.push("Event and special date fares apply on qualifying journeys.");
  }
  return `${periods.join(" ")} Times are Europe/London. When periods overlap, only the highest surcharge applies to each leg’s base vehicle fare; fixed airport charges are excluded.`;
}

/**
 * True when the time of day or the day of the week can change a fare: the evening, night or
 * weekend surcharge is switched on in the owner dashboard.
 *
 * Every quote tool (website, WhatsApp assistant, phone assistant) asks for the pickup date and
 * time before pricing only when this is true. With all three off, the customer gets the price
 * first and gives the date and time at the booking step.
 *
 * The Christmas surcharge does not count (owner decision, 14 Nov 2026): the date is taken at the
 * booking step, where a journey in the Christmas period is re-priced for the customer to confirm.
 */
export function quoteNeedsScheduleUpFront(
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
): boolean {
  const options = ownerPricingEngineOptions(settings);
  return (
    (options.eveningEnabled && options.eveningRate > 0) ||
    (options.nightEnabled && options.nightRate > 0) ||
    (options.weekendEnabled && options.weekendRate > 0)
  );
}

export function quoteIncludesSurchargeLabel(
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
): string {
  return `Includes ${nightWeekendSurchargeLabel(settings)}`;
}

export function classifyConfiguredVehicle(vehicleType: string): UniversalVehicleKind {
  const value = String(vehicleType);
  if (value.includes("Estate")) return "estate";
  if (value.includes("Executive")) return "executive";
  if (value.toLowerCase().includes("minibus")) return "minibus";
  return "saloon";
}

export function calculateConfiguredSaloonFareGbp(
  roadMiles: number,
  settings?: OwnerPricingSettings | PublicOwnerPricingConfig | null,
): number {
  const options = ownerPricingEngineOptions(settings);
  return calculateUniversalSaloonJourneyFareGbp(roadMiles, {
    formula: options.saloonFormula,
    minimumGbp: options.saloonMinimumGbp,
    floorMiles: options.saloonFloorMiles,
    knots: options.saloonKnots,
  });
}

/** Owner-created and approved quotes use their own stored amount. */
export function publicMinibusRequiresPersonalQuote(
  vehicleType: string | null | undefined,
  settings: OwnerPricingSettings | PublicOwnerPricingConfig,
  ownerMode = false,
): boolean {
  return !ownerMode && isPublicMinibusVehicle(vehicleType) && settings.minibus.requestQuote === true;
}
export const MINIBUS_PERSONAL_QUOTE_CODE = "personal_quote_required";
export const MINIBUS_PERSONAL_QUOTE_MESSAGE = "Please request a personal quote for your 8-Seater Minibus journey. We’ll confirm your fare before payment.";

/** Business Class instant-price distance (miles): instant at this distance or more. 0 = any distance. */
export function businessClassInstantFromMiles(
  settings: Pick<OwnerPricingSettings | PublicOwnerPricingConfig, "executive"> | null | undefined,
): number {
  const raw = settings?.executive?.instantFromMiles;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= MAX_BUSINESS_CLASS_INSTANT_FROM_MILES
    ? raw
    : DEFAULT_BUSINESS_CLASS_INSTANT_FROM_MILES;
}

/**
 * Business Class is request-only for this journey because it is under the
 * instant-price distance. Unknown distance → false here; the Worker always
 * measures the route before pricing, so the rule is enforced server-side.
 */
export function businessClassShortJourneyNeedsQuote(
  settings: Pick<OwnerPricingSettings | PublicOwnerPricingConfig, "executive">,
  journeyMiles: number | null | undefined,
): boolean {
  const over = businessClassInstantFromMiles(settings);
  if (over <= 0) return false;
  if (typeof journeyMiles !== "number" || !Number.isFinite(journeyMiles) || journeyMiles <= 0) return false;
  return Math.round(journeyMiles * 10) / 10 < over;
}

/**
 * Each public vehicle follows its own mode; owner-priced payment links are exempt.
 * `journeyMiles` (one-way road miles) applies the Business Class distance rule.
 * `passengers`: a party of eight is always a request, even if the minibus is switched to instant prices.
 */
export function publicVehicleRequiresPersonalQuote(
  vehicleType: string | null | undefined,
  settings: OwnerPricingSettings | PublicOwnerPricingConfig,
  ownerMode = false,
  journeyMiles?: number | null,
  passengers?: number | null,
): boolean {
  if (ownerMode) return false;
  if (publicMinibusRequiresPersonalQuote(vehicleType, settings)) return true;
  if (isPublicMinibusVehicle(vehicleType) && Number(passengers) > MINIBUS_INSTANT_MAX_PASSENGERS) return true;
  if (!isExecutiveVehicle(vehicleType)) return false;
  return settings.executive.requestQuote === true || businessClassShortJourneyNeedsQuote(settings, journeyMiles);
}
export function vehiclePersonalQuoteMessage(
  vehicleType: string | null | undefined,
  settings?: Pick<OwnerPricingSettings | PublicOwnerPricingConfig, "executive"> | null,
  journeyMiles?: number | null,
): string {
  if (!isExecutiveVehicle(vehicleType)) return MINIBUS_PERSONAL_QUOTE_MESSAGE;
  if (settings && settings.executive.requestQuote !== true && businessClassShortJourneyNeedsQuote(settings, journeyMiles)) {
    return `Business Class has an instant price for journeys of ${businessClassInstantFromMiles(settings)} miles or more. For this journey, please request a personal quote and we’ll confirm availability and your fare before payment.`;
  }
  return "Please request a personal quote for your Business Class journey. We’ll confirm availability and your fare before payment.";
}
