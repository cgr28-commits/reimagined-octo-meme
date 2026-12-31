/**
 * Belfast city centre ↔ Belfast International (owner, 31 Dec 2026: "I'd like it to show from £57") works the same way,
 * with its own switch, price and night extra (`bfsCityCentreFare`). Its night extra starts at £0, which keeps the
 * ordinary night percentage. Everything below applies to both airports.
 *
 * Belfast city centre ↔ Belfast City Airport: one Saloon price the owner sets himself (owner, 30 Dec 2026:
 * "I want to bring Belfast city centre to Belfast city airport from £29"). OFF until he switches it on.
 *
 * At night (his own Night hours) a set number of pounds is added instead of the night percentage (owner, same day: "Can you
 * add £9 for night"), or the percentage due at that time when that comes to more. Surcharges never stack.
 *
 * The price in the dashboard is the ordinary daytime price a customer pays one way, in either direction. It replaces
 * the mileage fare, that airport's minimum and the drive-to-pickup charge, for these journeys only. While the
 * Terminal Access charge is always included, that charge is inside the price. The evening, night, weekend and
 * special-date rates, the Estate supplement and the return discount apply on top, exactly as on any other journey.
 *
 *  - Saloon and Estate only. Business Class and the 7-seater keep their own prices.
 *  - The city centre is a circle round City Hall, matched by coordinates the server found itself. Typed text never
 *    earns the price, so an address elsewhere with a city centre postcode added is not caught.
 */
import { haversineKm, type CorridorPoint } from "./corridor-fares";
import { classifyUniversalVehicle } from "./universal-distance-pricing";

export type CityCentreFareSettings = { enabled: boolean; saloonFareGbp: number; nightExtraGbp: number };

export const DEFAULT_CITY_CENTRE_FARE: CityCentreFareSettings = { enabled: false, saloonFareGbp: 29, nightExtraGbp: 9 };
export const DEFAULT_BFS_CITY_CENTRE_FARE: CityCentreFareSettings = { enabled: false, saloonFareGbp: 57, nightExtraGbp: 0 };
export const CITY_CENTRE_MIN_FARE_GBP = 15;
export const CITY_CENTRE_MAX_FARE_GBP = 200;
export const CITY_CENTRE_MAX_NIGHT_EXTRA_GBP = 100;

/** Belfast City Hall, and a radius that takes in BT1, BT2, City Quays and Grand Central Station, but not Titanic Belfast or Queen’s University. */
export const BELFAST_CITY_HALL: CorridorPoint = { lat: 54.5964, lng: -5.9301 };
export const CITY_CENTRE_RADIUS_KM = 1.3;

const validFare = (fare: unknown): fare is number =>
  typeof fare === "number" && Number.isInteger(fare) && fare >= CITY_CENTRE_MIN_FARE_GBP && fare <= CITY_CENTRE_MAX_FARE_GBP;

const validNightExtra = (extra: unknown): extra is number =>
  typeof extra === "number" && Number.isInteger(extra) && extra >= 0 && extra <= CITY_CENTRE_MAX_NIGHT_EXTRA_GBP;

/** A stored price that makes no sense switches the setting off: ordinary fares, never a guessed one. */
export function normalizeCityCentreFare(raw: unknown, defaults: CityCentreFareSettings = DEFAULT_CITY_CENTRE_FARE): CityCentreFareSettings {
  if (!raw || typeof raw !== "object") return { ...defaults };
  const { enabled, saloonFareGbp, nightExtraGbp = defaults.nightExtraGbp } = raw as Record<string, unknown>;
  if (!validFare(saloonFareGbp) || !validNightExtra(nightExtraGbp)) return { ...defaults };
  return { enabled: enabled === true, saloonFareGbp, nightExtraGbp };
}

export const normalizeBfsCityCentreFare = (raw: unknown) => normalizeCityCentreFare(raw, DEFAULT_BFS_CITY_CENTRE_FARE);

/** The setting for one airport, or null for an airport that has none. */
export function cityCentreFareForAirport(settings: CityCentrePricing | null | undefined, airportCode?: string | null): CityCentreFareSettings | null {
  const code = String(airportCode ?? "").trim().toUpperCase();
  if (code === "BHD") return normalizeCityCentreFare(settings?.cityCentreFare);
  if (code === "BFS") return normalizeBfsCityCentreFare(settings?.bfsCityCentreFare);
  return null;
}

/** Either price is matched on coordinates the server found, so quotes and payments need them while one is on. */
export const isAnyCityCentreFareOn = (settings: CityCentrePricing | null | undefined): boolean =>
  ["BHD", "BFS"].some((code) => cityCentreFareForAirport(settings, code)?.enabled === true);

/** Validation for the Owner Dashboard save. Returns error messages (empty = ok). */
export function validateCityCentreFareInput(raw: unknown, airportName = "Belfast City Airport"): string[] {
  if (raw == null) return [];
  if (typeof raw !== "object") return ["City centre price settings must be an object."];
  const { enabled, saloonFareGbp, nightExtraGbp } = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (enabled != null && typeof enabled !== "boolean") errors.push("City centre price must be on or off.");
  if (!validFare(saloonFareGbp)) {
    errors.push(`Belfast city centre ↔ ${airportName} price must be a whole number of pounds between £${CITY_CENTRE_MIN_FARE_GBP} and £${CITY_CENTRE_MAX_FARE_GBP}.`);
  }
  if (nightExtraGbp !== undefined && !validNightExtra(nightExtraGbp)) {
    errors.push(`Belfast city centre ↔ ${airportName} night extra must be a whole number of pounds between £0 and £${CITY_CENTRE_MAX_NIGHT_EXTRA_GBP}.`);
  }
  return errors;
}

export function isBelfastCityCentre(point: CorridorPoint | null | undefined): boolean {
  if (!point || typeof point.lat !== "number" || typeof point.lng !== "number") return false;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return false;
  return haversineKm(point, BELFAST_CITY_HALL) <= CITY_CENTRE_RADIUS_KM;
}

export type CityCentrePricing = {
  cityCentreFare?: CityCentreFareSettings | null;
  bfsCityCentreFare?: CityCentreFareSettings | null;
  terminalAccess?: { bfsGbp?: number; bhdGbp: number; alwaysIncluded?: boolean } | null;
};

/** The Saloon fare for one leg before surcharges and the airport charge, or null when the setting does not apply. */
export function resolveCityCentreSaloonFareGbp(input: {
  settings: CityCentrePricing | null | undefined;
  airportCode?: string | null;
  fromAirport?: boolean;
  vehicle: string;
  pickup?: CorridorPoint | null;
  dropoff?: CorridorPoint | null;
}): number | null {
  const setting = cityCentreFareForAirport(input.settings, input.airportCode);
  if (!setting?.enabled) return null;
  const kind = classifyUniversalVehicle(input.vehicle);
  if (kind !== "saloon" && kind !== "estate") return null;
  if (!isBelfastCityCentre(input.fromAirport ? input.dropoff : input.pickup)) return null;
  const access = input.settings?.terminalAccess;
  const included = access?.alwaysIncluded === true ? Math.max(0, Number(String(input.airportCode).trim().toUpperCase() === "BFS" ? access.bfsGbp : access.bhdGbp) || 0) : 0;
  const fare = Math.round((setting.saloonFareGbp - included) * 100) / 100;
  return fare > 0 ? fare : null;
}
