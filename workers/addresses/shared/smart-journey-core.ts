/**
 * Smart Journey (Stage 1a): settings, places, areas and routes.
 *
 * Owner-only planning and analysis. Nothing in the Smart Journey modules prices, quotes, books,
 * pays, emails or changes customer availability, and they import none of the code that does
 * (scripts/check-smart-journey-isolation.ts enforces this). The operating base is passed in by the
 * caller: it stays Worker-side.
 */

import { getServedAirport, type ServedAirportCode } from "./served-airports";

export type LatLng = { lat: number; lng: number };

/** Where a journey starts or ends. `area` is worked out from the label when not given. */
export type SjPlace = {
  label: string;
  point: LatLng | null;
  /** Set for a served airport (BFS, BHD, DUB, LDY). */
  airportCode?: ServedAirportCode | null;
  area?: SjArea;
};

/** NI = Northern Ireland, ROI = Republic of Ireland, GB = Great Britain, unknown = not worked out. */
export type SjArea = "NI" | "ROI" | "GB" | "unknown";

export type SmartJourneySettings = {
  /** Empty stretches shorter than this are left off the opportunities list. They still match. */
  listMinEmptyMiles: number;
  /** Assume the car goes home between jobs when the gap is at least drive home + drive back + this. */
  homeBetweenExtraMinutes: number;
  /** Minimum time to spare before the next commitment. A longer buffer on that commitment wins. */
  safetyMarginMinutes: number;
  /** Waiting included on an airport collection, counted as time the car is committed. */
  airportCollectionWaitMinutes: number;
  /**
   * Landing to a realistic passenger collection (taxiing, bags, walk to the pickup point).
   * Planned times use landing + this; commitments and safety checks use landing + the full wait.
   * Both are planning assumptions the owner can change, never a guarantee that a passenger will
   * be ready within that time.
   */
  airportCollectionReadyMinutes: number;
  /** Non-airport journeys: how far earlier or later than asked a pickup may be suggested. */
  flexEarlierMinutes: number;
  flexLaterMinutes: number;
  /** Airport collections: how much later than the landing a collection may be suggested (never earlier). */
  airportCollectionLaterMinutes: number;
  /** Airport drop-offs: how much earlier a pickup may be suggested (never later: the flight is protected). */
  airportDropoffEarlierMinutes: number;
  /**
   * How far an empty drive may move to carry someone. Without this limit, hours of idle time at
   * home or at an airport would look like an empty drive to fill.
   */
  emptyDriveFlexMinutes: number;
  /** A "Good" match adds no more than these. */
  goodMaxExtraMiles: number;
  goodMaxExtraMinutes: number;
  /** A "Good" match moves the pickup by no more than this. */
  goodMaxShiftMinutes: number;
  /** A "Good" match leaves at least this much spare time after the safety buffer. */
  goodMinSpareMinutes: number;
  /** Options adding more miles than this are left out of normal recommendations (kept aside, labelled). */
  recommendMaxExtraMiles: number;
  /**
   * Screening speed. Screening only rules a journey out when even a straight line driven at this
   * speed cannot work, so it never excludes a journey real roads would allow.
   */
  screeningMaxSpeedMph: number;
};

export const DEFAULT_SMART_JOURNEY_SETTINGS: SmartJourneySettings = {
  listMinEmptyMiles: 10,
  homeBetweenExtraMinutes: 60,
  safetyMarginMinutes: 30,
  airportCollectionWaitMinutes: 60,
  airportCollectionReadyMinutes: 30,
  flexEarlierMinutes: 120,
  flexLaterMinutes: 120,
  airportCollectionLaterMinutes: 120,
  airportDropoffEarlierMinutes: 90,
  emptyDriveFlexMinutes: 180,
  goodMaxExtraMiles: 12,
  goodMaxExtraMinutes: 30,
  goodMaxShiftMinutes: 30,
  goodMinSpareMinutes: 15,
  recommendMaxExtraMiles: 30,
  screeningMaxSpeedMph: 85,
};

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Owner settings, each clamped to a sensible range. Unknown keys are dropped. */
export function normalizeSmartJourneySettings(raw: unknown): SmartJourneySettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SMART_JOURNEY_SETTINGS;
  return {
    listMinEmptyMiles: clampNumber(s.listMinEmptyMiles, d.listMinEmptyMiles, 0, 200),
    homeBetweenExtraMinutes: clampNumber(s.homeBetweenExtraMinutes, d.homeBetweenExtraMinutes, 0, 600),
    safetyMarginMinutes: clampNumber(s.safetyMarginMinutes, d.safetyMarginMinutes, 0, 240),
    airportCollectionWaitMinutes: clampNumber(s.airportCollectionWaitMinutes, d.airportCollectionWaitMinutes, 0, 180),
    airportCollectionReadyMinutes: clampNumber(s.airportCollectionReadyMinutes, d.airportCollectionReadyMinutes, 0, 180),
    flexEarlierMinutes: clampNumber(s.flexEarlierMinutes, d.flexEarlierMinutes, 0, 720),
    flexLaterMinutes: clampNumber(s.flexLaterMinutes, d.flexLaterMinutes, 0, 720),
    airportCollectionLaterMinutes: clampNumber(s.airportCollectionLaterMinutes, d.airportCollectionLaterMinutes, 0, 720),
    airportDropoffEarlierMinutes: clampNumber(s.airportDropoffEarlierMinutes, d.airportDropoffEarlierMinutes, 0, 720),
    emptyDriveFlexMinutes: clampNumber(s.emptyDriveFlexMinutes, d.emptyDriveFlexMinutes, 0, 720),
    goodMaxExtraMiles: clampNumber(s.goodMaxExtraMiles, d.goodMaxExtraMiles, 0, 200),
    goodMaxExtraMinutes: clampNumber(s.goodMaxExtraMinutes, d.goodMaxExtraMinutes, 0, 600),
    goodMaxShiftMinutes: clampNumber(s.goodMaxShiftMinutes, d.goodMaxShiftMinutes, 0, 720),
    goodMinSpareMinutes: clampNumber(s.goodMinSpareMinutes, d.goodMinSpareMinutes, 0, 240),
    recommendMaxExtraMiles: clampNumber(s.recommendMaxExtraMiles, d.recommendMaxExtraMiles, 0, 500),
    // Never below 70 mph: a lower screening speed could rule out journeys real roads allow.
    screeningMaxSpeedMph: clampNumber(s.screeningMaxSpeedMph, d.screeningMaxSpeedMph, 70, 120),
  };
}

// ── Geography ────────────────────────────────────────────────────────────────────────────────

/** Great-circle miles. Never more than the road distance. */
export function straightLineMiles(a: LatLng, b: LatLng): number {
  const r = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A place for a served airport, from the catalogue. */
export function airportPlace(code: ServedAirportCode): SjPlace {
  const airport = getServedAirport(code);
  return {
    label: airport?.label ?? code,
    point: airport ? { lat: airport.lat, lng: airport.lng } : null,
    airportCode: code,
    area: airport?.countryCode === "IE" ? "ROI" : "NI",
  };
}

const NI_POSTCODE = /\bBT\d{1,2}\b/i;
const ROI_EIRCODE = /\b[ACDEFHKNPRTVWXY]\d{2}\s?[0-9ACDEFHKNPRTVWXY]{4}\b/i;
const ROI_WORDS = /\b(Co\.?\s+(Dublin|Louth|Meath|Monaghan|Cavan|Donegal|Sligo|Leitrim|Kildare|Wicklow|Galway|Cork|Kerry|Limerick|Clare|Mayo|Wexford|Waterford|Kilkenny|Carlow|Laois|Offaly|Westmeath|Longford|Roscommon|Tipperary)|Ireland)\b/i;
const NI_WORDS = /\b(Northern Ireland|Co\.?\s+(Antrim|Armagh|Down|Fermanagh|Londonderry|Tyrone))\b/i;

/**
 * Which jurisdiction a place is in, from (in order) an explicit area, a served airport, a BT
 * postcode, an Eircode or county words. Coordinates alone are not used: the border is not a
 * straight line, so an unlabelled point stays "unknown" rather than being guessed.
 */
export function areaOfPlace(place: SjPlace): SjArea {
  if (place.area && place.area !== "unknown") return place.area;
  if (place.airportCode) return getServedAirport(place.airportCode)?.countryCode === "IE" ? "ROI" : "NI";
  const label = place.label || "";
  if (NI_POSTCODE.test(label) || NI_WORDS.test(label)) return "NI";
  if (ROI_EIRCODE.test(label) || ROI_WORDS.test(label)) return "ROI";
  return "unknown";
}

/** Journeys wholly within the Republic stay off until licensing is confirmed. */
export function wholelyWithinRoi(a: SjPlace, b: SjPlace): boolean {
  return areaOfPlace(a) === "ROI" && areaOfPlace(b) === "ROI";
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────

/**
 * "road" = a real driving route from the routing service (a planned estimate, not a verified
 * actual figure). "straight_line_estimate" = routing was unavailable; miles and minutes are a
 * rough estimate and a match that relies on one is never rated Good.
 */
export type SjRouteSource = "road" | "straight_line_estimate";

export type SjRoute = { miles: number; minutes: number; source: SjRouteSource };

/** Supplies driving routes. Implementations must never throw: fall back to an estimate instead. */
export type SjRouteProvider = (from: LatLng, to: LatLng) => Promise<SjRoute>;

const ESTIMATE_ROAD_FACTOR = 1.48; // same factor the website uses for display-only estimates
const ESTIMATE_SPEED_MPH = 30; // deliberately slow: an estimate should not make a match look easier

export function estimatedRoute(from: LatLng, to: LatLng): SjRoute {
  const miles = straightLineMiles(from, to) * ESTIMATE_ROAD_FACTOR;
  return { miles: round1(miles), minutes: Math.round((miles / ESTIMATE_SPEED_MPH) * 60), source: "straight_line_estimate" };
}

/** Straight-line lower bounds used only to screen out journeys that cannot possibly work. */
export function lowerBoundMiles(from: LatLng, to: LatLng): number {
  return straightLineMiles(from, to);
}
export function lowerBoundMinutes(from: LatLng, to: LatLng, settings: SmartJourneySettings): number {
  return (straightLineMiles(from, to) / settings.screeningMaxSpeedMph) * 60;
}

export const OSRM_ROUTE_BASES = [
  "https://router.project-osrm.org/route/v1/driving",
  "https://routing.openstreetmap.de/routed-car/route/v1/driving",
] as const;

/**
 * Real road routes from the public OSRM services the website already uses for quotes, with a
 * cache (points rounded to about 10 m). Falls back to an estimate, marked as such, when routing
 * is unavailable. `fetchImpl` is injectable so tests never reach the network.
 */
export function createOsrmRouteProvider(options: {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  bases?: readonly string[];
  timeoutMs?: number;
} = {}): SjRouteProvider & { cacheSize: () => number } {
  const cache = new Map<string, Promise<SjRoute>>();
  const fetchImpl = options.fetchImpl ?? fetch;
  const bases = options.bases ?? OSRM_ROUTE_BASES;
  const key = (p: LatLng) => `${p.lng.toFixed(4)},${p.lat.toFixed(4)}`;
  const lookup = async (from: LatLng, to: LatLng): Promise<SjRoute> => {
    if (straightLineMiles(from, to) < 0.05) return { miles: 0, minutes: 0, source: "road" };
    for (const base of bases) {
      try {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 8000) : null;
        const response = await fetchImpl(`${base}/${key(from)};${key(to)}?overview=false`, {
          headers: { Accept: "application/json", ...(options.headers ?? {}) },
          signal: controller?.signal,
        });
        if (timer) clearTimeout(timer);
        if (!response.ok) continue;
        const data = (await response.json()) as { code?: string; routes?: Array<{ distance?: number; duration?: number }> };
        const route = data.routes?.[0];
        if (data.code === "Ok" && route && Number.isFinite(route.distance) && Number.isFinite(route.duration)) {
          return { miles: round1((route.distance as number) / 1609.344), minutes: Math.round((route.duration as number) / 60), source: "road" };
        }
      } catch {
        // try the next service
      }
    }
    return estimatedRoute(from, to);
  };
  const provider = ((from: LatLng, to: LatLng) => {
    const k = `${key(from)}>${key(to)}`;
    let hit = cache.get(k);
    if (!hit) {
      hit = lookup(from, to);
      cache.set(k, hit);
    }
    return hit;
  }) as SjRouteProvider & { cacheSize: () => number };
  provider.cacheSize = () => cache.size;
  return provider;
}

/** Estimates only (no network). Every result is marked straight_line_estimate. */
export const estimateOnlyRouteProvider: SjRouteProvider = async (from, to) => estimatedRoute(from, to);

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Address search gives labels such as "Market Square, Lisburn, UK" (no postcode), which the matcher
 * cannot place. A UK address whose server-located point is on the island of Ireland is in
 * Northern Ireland. Anything else is left for the matcher's own rules.
 */
export function ukOnIreland(label: string, point: { lat: number; lng: number }): { area?: "NI" } {
  const uk = /(?:,\s*|\b)(UK|United Kingdom)\s*$/i.test(label.trim());
  const onIreland = point.lat > 54.0 && point.lat < 55.32 && point.lng < -5.42 && point.lng > -8.2;
  return uk && onIreland ? { area: "NI" } : {};
}
