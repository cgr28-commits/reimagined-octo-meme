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

/**
 * Where Smart Journey fares may be offered (owner decision, 21 Dec 2026, 19:33): "service" = any compatible journey the
 * website quotes in his service area, local airport runs included (journeys wholly within the Republic stay excluded
 * by the matcher until licensing is confirmed); "belfast_dublin" = the original corridor pilot only.
 */
export type SjOfferArea = "service" | "belfast_dublin";

export type CorridorPilotSettings = {
  /** Smart Journey customer fares are switched on by the owner (off by default). */
  enabled: boolean;
  /** Where fares may be offered (default: the whole service area). */
  area: SjOfferArea;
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
  area: "service",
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
    // Settings saved before the area existed and already switched on stay on the corridor they were switched on for
    // (independent review of #1299, finding 4); otherwise the whole service area.
    area: r.area === "belfast_dublin" || r.area === "service" ? r.area : r.enabled === true ? "belfast_dublin" : "service",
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

export type SjAreaEligibility =
  | { eligible: true; scope: "belfast-dublin"; direction: "southbound" | "northbound"; from: string; to: string }
  | { eligible: true; scope: "service-area"; direction: "local"; from: string; to: string }
  | { eligible: false; reason: string; explanation: string };

/**
 * Whether a journey may get a Smart Journey fare in the owner's chosen area. In the whole service area every
 * journey the website quotes (it already applies the service-area rules) and that is placed on the map qualifies
 * here; the matcher still refuses journeys wholly within the Republic, and every price and diary safeguard still
 * applies. In "belfast_dublin" only the corridor rule above.
 */
/**
 * Northern Ireland, drawn a little INSIDE its land border (independent review of #1299, finding 1): a point inside this
 * outline is in Northern Ireland. Border towns on the line itself (e.g. Strabane, Crossmaglen, Castlederg) fall outside,
 * so they never qualify on their own; that only ever withholds a fare. The Monaghan salient and Narrow Water edges were
 * pulled in after the independent re-review (Mullan, Co. Monaghan, had been inside). Checked against Northern Ireland and
 * Republic places near the border in the tests. Lat/lng pairs, clockwise from the north coast.
 */
export const NI_INNER_OUTLINE: ReadonlyArray<readonly [number, number]> = [
  [55.25, -6.1], [55.25, -6.55], [55.2, -6.85], [55.13, -6.95], [55.05, -7.25], [54.98, -7.4], [54.86, -7.42], [54.7, -7.52],
  [54.58, -7.7], [54.47, -7.95], [54.33, -7.85], [54.23, -7.55], [54.24, -7.3], [54.44, -7.02], [54.41, -6.92], [54.26, -6.72],
  [54.1, -6.62], [54.08, -6.45], [54.12, -6.33], [54.105, -6.24], [54.03, -6.1], [54.02, -5.98], [54.2, -5.8], [54.4, -5.45],
  [54.7, -5.5], [55.0, -5.9],
];

export function insideNorthernIreland(point: CorridorPoint): boolean {
  let inside = false;
  const n = NI_INNER_OUTLINE.length;
  for (let i = 0; i < n; i++) {
    const [y1, x1] = NI_INNER_OUTLINE[i];
    const [y2, x2] = NI_INNER_OUTLINE[(i + 1) % n];
    if (y1 > point.lat !== y2 > point.lat) {
      const x = x1 + ((point.lat - y1) * (x2 - x1)) / (y2 - y1);
      if (point.lng < x) inside = !inside;
    }
  }
  return inside;
}

/**
 * An end confirmed to be in Northern Ireland, by its map position only: the Belfast area or its airports, or inside the
 * outline above. Address text never decides it (a typed "BT1" on a Dublin street must not count). Unknown is never
 * assumed to be Northern Ireland.
 */
export function confirmedNorthernIrelandEnd(point: CorridorPoint): boolean {
  if (corridorSideOf(point, { towns: [] })?.side === "north") return true;
  return insideNorthernIreland(point);
}

export function offerAreaEligibility(
  from: CorridorPoint | null | undefined,
  to: CorridorPoint | null | undefined,
  settings: Pick<CorridorPilotSettings, "towns" | "area">,
  labels: { from?: string | null; to?: string | null } = {},
): SjAreaEligibility {
  if (settings.area === "belfast_dublin") {
    const c = corridorEligibility(from, to, settings);
    return c.eligible ? { eligible: true, scope: "belfast-dublin", direction: c.direction, from: c.from, to: c.to } : c;
  }
  if (!finitePoint(from) || !finitePoint(to)) return { eligible: false, reason: "not_located", explanation: "the journey could not be placed on the map" };
  // At least one end must be confirmed in Northern Ireland: a journey wholly within the Republic is never offered (standing
  // licensing rule), and an end that can't be placed is never assumed to be in Northern Ireland.
  void labels;
  if (!confirmedNorthernIrelandEnd(from) && !confirmedNorthernIrelandEnd(to)) {
    return { eligible: false, reason: "no_ni_end", explanation: "neither end is confirmed in Northern Ireland" };
  }
  const label = (p: CorridorPoint) => corridorSideOf(p, { towns: [] })?.area ?? "service area";
  return { eligible: true, scope: "service-area", direction: "local", from: label(from), to: label(to) };
}

/** Smart Journey fares can be offered right now (switched on, no emergency stop). */
export function corridorPilotLive(s: Pick<CorridorPilotSettings, "enabled" | "emergencyStop">): boolean {
  return s.enabled && !s.emergencyStop;
}
