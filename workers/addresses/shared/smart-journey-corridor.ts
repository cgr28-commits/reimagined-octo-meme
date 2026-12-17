/**
 * Smart Journey: Belfast–Dublin corridor pilot (owner request, 17 Dec 2026).
 *
 * While the pilot is the only way Smart Journey offers are made, a customer is offered a Smart Journey fare only
 * for a one-way journey with ONE end in the Belfast area and the OTHER in the Dublin area (Dublin Airport or
 * Dublin city), in either direction. Ends are decided by server-resolved coordinates only (never typed text).
 *
 * The owner can later enable extra towns along the corridor. Each town belongs to the Northern (Belfast) side or
 * the Southern (Dublin) side, so a pilot journey always crosses the border: a journey wholly within the Republic
 * of Ireland can never qualify (standing owner rule until licensing is confirmed), and neither can one wholly
 * within Northern Ireland.
 *
 * This module decides eligibility only. Prices, minimum fares, profitability floors, airport charges, safety
 * margins and the shared reservation protection are unchanged and live elsewhere.
 */

import { isWithinGreaterBelfastGeofence } from "./ldy-service-area";

export type CorridorPoint = { lat: number; lng: number };
export type CorridorSide = "north" | "south";

export type CorridorTown = {
  id: string;
  name: string;
  side: CorridorSide;
  lat: number;
  lng: number;
  /** Circle around the town centre, km. */
  radiusKm: number;
  enabled: boolean;
};

export type CorridorPilotSettings = {
  /** The pilot is switched on by the owner (off by default). */
  enabled: boolean;
  /** Emergency stop: no new offers, and unpaid offers cannot be paid. Overrides `enabled`. */
  emergencyStop: boolean;
  /** Extra towns along the corridor; all off until the owner enables them. */
  towns: CorridorTown[];
  /**
   * Extra genuine costs to add to every pilot offer (e.g. a toll the detour adds), £. The empty drive pays the
   * M1 tolls anyway, so the default adds nothing; the per-drive override can still add costs for one drive.
   */
  extraCostsGbp: number;
  updatedAt: string | null;
};

/** Fixed core areas. Circles in km around verified centres. */
export const CORRIDOR_CORE = {
  // Belfast side (owner decision, 17 Dec 2026): Belfast, Greater Belfast, Lisburn and both Belfast airports.
  // "Greater Belfast" is the website's existing Greater Belfast service area (see GREATER_BELFAST_COVERS).
  north: [
    { id: "belfast-international", name: "Belfast International Airport", lat: 54.6575, lng: -6.2158, radiusKm: 3 },
    { id: "belfast-city-airport", name: "George Best Belfast City Airport", lat: 54.6181, lng: -5.8725, radiusKm: 2 },
    { id: "lisburn", name: "Lisburn", lat: 54.5162, lng: -6.058, radiusKm: 5 },
  ],
  south: [
    { id: "dublin-airport", name: "Dublin Airport", lat: 53.4264, lng: -6.2499, radiusKm: 4 },
    // Dublin city and its inner suburbs (roughly inside the M50).
    { id: "dublin-city", name: "Dublin city", lat: 53.3498, lng: -6.2603, radiusKm: 10 },
  ],
} as const;

/**
 * Places the Greater Belfast service area already includes (so the dashboard can say exactly what the
 * core Belfast side covers). Checked against the area in the tests.
 */
export const GREATER_BELFAST_COVERS = [
  "Belfast", "Newtownabbey", "Glengormley", "Templepatrick", "Ballyclare", "Carrickfergus", "Whitehead", "Holywood", "Bangor",
  "Newtownards", "Dundonald", "Comber", "Saintfield", "Lisburn", "Hillsborough", "Moira", "Lurgan", "Crumlin", "Antrim", "Randalstown",
] as const;
/** Nearby places that are NOT on the Belfast side (so not in the pilot unless a switch adds them). */
export const BELFAST_SIDE_EXCLUDES = ["Larne", "Donaghadee", "Dromore", "Ballynahinch", "Downpatrick", "Banbridge", "Portadown"] as const;

/**
 * Optional towns, all OFF: the owner chooses which to enable later. None of them has its centre inside a
 * core area, so each switch genuinely adds a place (checked in the tests). Where a town's circle touches
 * a core area, the overlap was already covered; the switch adds the rest.
 */
export const DEFAULT_CORRIDOR_TOWNS: CorridorTown[] = [
  { id: "banbridge", name: "Banbridge", side: "north", lat: 54.3487, lng: -6.2702, radiusKm: 4, enabled: false },
  { id: "newry", name: "Newry", side: "north", lat: 54.1751, lng: -6.3402, radiusKm: 5, enabled: false },
  { id: "dundalk", name: "Dundalk", side: "south", lat: 54.009, lng: -6.4049, radiusKm: 5, enabled: false },
  { id: "drogheda", name: "Drogheda", side: "south", lat: 53.7179, lng: -6.3561, radiusKm: 5, enabled: false },
  { id: "swords", name: "Swords", side: "south", lat: 53.4597, lng: -6.2181, radiusKm: 3, enabled: false },
];

export const DEFAULT_CORRIDOR_PILOT: CorridorPilotSettings = {
  enabled: false,
  emergencyStop: false,
  towns: DEFAULT_CORRIDOR_TOWNS,
  extraCostsGbp: 0,
  updatedAt: null,
};

const R_KM = 6371;
export function distanceKm(a: CorridorPoint, b: CorridorPoint): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

const finitePoint = (p: CorridorPoint | null | undefined): p is CorridorPoint =>
  !!p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && p.lat > 51 && p.lat < 56 && p.lng < -5 && p.lng > -11;

/** Which side of the corridor a point is on (or none), and the area that matched. */
export function corridorSideOf(point: CorridorPoint | null | undefined, settings: Pick<CorridorPilotSettings, "towns">): { side: CorridorSide; area: string } | null {
  if (!finitePoint(point)) return null;
  for (const a of CORRIDOR_CORE.south) if (distanceKm(point, a) <= a.radiusKm) return { side: "south", area: a.name };
  for (const a of CORRIDOR_CORE.north) if (distanceKm(point, a) <= a.radiusKm) return { side: "north", area: a.name };
  if (isWithinGreaterBelfastGeofence(point.lat, point.lng)) return { side: "north", area: "Belfast area" };
  for (const t of settings.towns) if (t.enabled && distanceKm(point, t) <= t.radiusKm) return { side: t.side, area: t.name };
  return null;
}

export type CorridorEligibility =
  | { eligible: true; direction: "southbound" | "northbound"; from: string; to: string }
  | { eligible: false; reason: "outside_corridor" | "same_side" | "not_located"; explanation: string };

/** A one-way journey qualifies when one end is on each side, in either direction. */
export function corridorEligibility(from: CorridorPoint | null | undefined, to: CorridorPoint | null | undefined, settings: Pick<CorridorPilotSettings, "towns">): CorridorEligibility {
  if (!finitePoint(from) || !finitePoint(to)) return { eligible: false, reason: "not_located", explanation: "the journey could not be placed on the map" };
  const a = corridorSideOf(from, settings);
  const b = corridorSideOf(to, settings);
  if (!a || !b) return { eligible: false, reason: "outside_corridor", explanation: `${a ? "" : "pickup "}${!a && !b ? "and " : ""}${b ? "" : "drop-off "}outside the Belfast–Dublin pilot areas` };
  if (a.side === b.side) return { eligible: false, reason: "same_side", explanation: `both ends are on the ${a.side === "north" ? "Belfast" : "Dublin"} side (the pilot is for Belfast–Dublin journeys only)` };
  return { eligible: true, direction: a.side === "north" ? "southbound" : "northbound", from: a.area, to: b.area };
}

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

/** Validated settings: unknown towns are dropped, radii and costs are kept within safe bounds. */
export function normalizeCorridorPilot(raw: unknown): CorridorPilotSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<CorridorPilotSettings>;
  const given = new Map((Array.isArray(r.towns) ? r.towns : []).filter((t) => t && typeof t.id === "string").map((t) => [t.id, t]));
  const towns = DEFAULT_CORRIDOR_TOWNS.map((d) => {
    const t = given.get(d.id);
    return { ...d, enabled: t?.enabled === true, radiusKm: num(t?.radiusKm, 1, 8, d.radiusKm) };
  });
  return {
    enabled: r.enabled === true,
    emergencyStop: r.emergencyStop === true,
    towns,
    extraCostsGbp: Math.round(num(r.extraCostsGbp, 0, 50, 0) * 100) / 100,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : null,
  };
}

/** True when a point is inside a fixed core area (Belfast side or Dublin side), whatever the switches say. */
export function inCorridorCore(point: CorridorPoint): boolean {
  for (const a of [...CORRIDOR_CORE.north, ...CORRIDOR_CORE.south]) if (distanceKm(point, a) <= a.radiusKm) return true;
  return isWithinGreaterBelfastGeofence(point.lat, point.lng);
}

/** What each optional town switch adds: whether its circle touches a core area (part already covered). */
export function townCoverage(t: Pick<CorridorTown, "lat" | "lng" | "radiusKm">): { centreAlreadyCovered: boolean; partlyCovered: boolean } {
  const ring = Array.from({ length: 16 }, (_, i) => {
    const a = (i / 16) * 2 * Math.PI;
    return { lat: t.lat + (t.radiusKm / 111) * Math.sin(a), lng: t.lng + (t.radiusKm / (111 * Math.cos((t.lat * Math.PI) / 180))) * Math.cos(a) };
  });
  return { centreAlreadyCovered: inCorridorCore(t), partlyCovered: ring.some(inCorridorCore) };
}

/** The pilot can make offers right now. */
export function corridorPilotLive(s: Pick<CorridorPilotSettings, "enabled" | "emergencyStop">): boolean {
  return s.enabled && !s.emergencyStop;
}
