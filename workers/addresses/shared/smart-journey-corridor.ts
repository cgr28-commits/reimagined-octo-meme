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
  /**
   * Fares under 24 hours before pickup, on a drive made certain by a paid booking past its free-cancellation time
   * (owner, 2 Jan 2027). Off unless he switches it on, and only while the area is Belfast–Dublin.
   */
  shortNotice: boolean;
  updatedAt: string | null;
};

/** Under-24-hour fares are on now. */
export function shortNoticeAllowed(s: Pick<CorridorPilotSettings, "shortNotice" | "area">): boolean {
  return s.shortNotice === true && s.area === "belfast_dublin";
}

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
  shortNotice: false,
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
    shortNotice: r.shortNotice === true,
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
 * Northern Ireland, at least about 1 km INSIDE its land border (independent review of #1299, finding 1): a point inside
 * this outline is in Northern Ireland. Generated (21 Dec 2026), not hand-drawn: a box around Northern Ireland that leaves
 * out Scotland, minus the Republic's counties (click_that_hood ireland-counties.geojson) widened by 0.015°, simplified
 * within 0.004°. On a 0.004° grid (~400 m) no point inside lies in the Republic, and the test checks 2,629 Republic
 * points within ~6 km of it (scripts/fixtures/roi-border-points.json). A few Northern Ireland places on the border itself
 * (Strabane, Warrenpoint, Aughnacloy, Belleek) fall outside, so they never qualify on their own: that only withholds a
 * fare. Lat/lng pairs.
 */
export const NI_INNER_OUTLINE: ReadonlyArray<readonly [number, number]> = [
  [55.2385, -8.2], [55.2449, -8.1824], [55.2644, -8.1756], [55.2774, -8.1836], [55.2769, -8.2], [55.45, -8.2], [55.45, -7.2684], [55.4213, -7.2567],
  [55.4142, -7.2411], [55.4193, -7.2158], [55.4315, -7.2061], [55.4466, -7.2131], [55.45, -7.234], [55.45, -6.05], [55.35, -6.05], [54.85, -5.55],
  [54.6, -5.35], [54.2, -5.45], [54.0, -5.9], [54.0, -6.088], [54.0129, -6.0934], [54.0272, -6.1143], [54.0471, -6.1232], [54.0496, -6.1355],
  [54.043, -6.1475], [54.0576, -6.1781], [54.0743, -6.1951], [54.0893, -6.2358], [54.1212, -6.2685], [54.1276, -6.2898], [54.114, -6.3222], [54.1281, -6.3417],
  [54.1271, -6.373], [54.1131, -6.3832], [54.0846, -6.3785], [54.0766, -6.396], [54.0756, -6.4371], [54.0867, -6.4512], [54.0921, -6.4789], [54.0876, -6.4903],
  [54.0768, -6.4964], [54.0705, -6.5173], [54.0745, -6.5344], [54.0654, -6.5586], [54.0724, -6.5885], [54.0562, -6.6224], [54.0749, -6.6432], [54.0933, -6.6303],
  [54.113, -6.6364], [54.1521, -6.6148], [54.1777, -6.6224], [54.1908, -6.6339], [54.2067, -6.6586], [54.215, -6.6893], [54.2145, -6.7101], [54.2002, -6.7286],
  [54.2007, -6.7367], [54.2125, -6.7493], [54.2227, -6.7855], [54.239, -6.804], [54.271, -6.8162], [54.2827, -6.8394], [54.2992, -6.8359], [54.3191, -6.8424],
  [54.358, -6.8663], [54.3655, -6.8887], [54.3854, -6.9007], [54.3966, -6.9177], [54.4225, -6.9732], [54.4364, -7.0293], [54.4237, -7.0655], [54.3975, -7.0858],
  [54.3806, -7.1182], [54.366, -7.1248], [54.3598, -7.1364], [54.3511, -7.1559], [54.3544, -7.1871], [54.3467, -7.2005], [54.3354, -7.2033], [54.326, -7.1979],
  [54.3103, -7.2227], [54.2955, -7.2265], [54.282, -7.2155], [54.2758, -7.1951], [54.2581, -7.1852], [54.2568, -7.1679], [54.245, -7.1739], [54.2337, -7.1702],
  [54.2396, -7.1911], [54.2286, -7.2095], [54.2305, -7.2239], [54.2182, -7.2541], [54.1995, -7.2722], [54.1816, -7.2744], [54.1869, -7.2916], [54.1809, -7.3165],
  [54.1578, -7.3495], [54.1439, -7.3542], [54.1561, -7.3707], [54.1537, -7.3922], [54.1664, -7.3982], [54.1712, -7.4095], [54.1678, -7.448], [54.1525, -7.478],
  [54.1384, -7.4858], [54.1507, -7.5278], [54.1428, -7.558], [54.1554, -7.5688], [54.1555, -7.5921], [54.1632, -7.6105], [54.1814, -7.6197], [54.1998, -7.6511],
  [54.2025, -7.6683], [54.2222, -7.6814], [54.2187, -7.7227], [54.2245, -7.769], [54.2177, -7.8143], [54.2239, -7.8344], [54.2336, -7.8445], [54.2649, -7.8462],
  [54.2747, -7.8561], [54.2919, -7.847], [54.3049, -7.8522], [54.3153, -7.8859], [54.3191, -7.9424], [54.3702, -7.9913], [54.3808, -8.0468], [54.4097, -8.0756],
  [54.4417, -8.1307], [54.454, -8.1283], [54.4622, -8.086], [54.4722, -8.0767], [54.4746, -8.0354], [54.5038, -8.0233], [54.529, -7.9981], [54.5304, -7.9753],
  [54.5189, -7.953], [54.5184, -7.847], [54.5322, -7.8151], [54.5493, -7.8095], [54.5658, -7.7828], [54.5727, -7.7546], [54.584, -7.7443], [54.5973, -7.6894],
  [54.6085, -7.6801], [54.6226, -7.6789], [54.6486, -7.7027], [54.6351, -7.7464], [54.6483, -7.7956], [54.6587, -7.8106], [54.6491, -7.8404], [54.6642, -7.8506],
  [54.6728, -7.8899], [54.6881, -7.883], [54.6899, -7.8718], [54.7208, -7.8321], [54.7056, -7.8129], [54.6893, -7.7494], [54.7106, -7.7089], [54.7095, -7.6926],
  [54.7353, -7.6362], [54.7284, -7.6186], [54.7255, -7.5498], [54.7341, -7.5266], [54.7478, -7.5192], [54.7644, -7.5313], [54.7873, -7.529], [54.8119, -7.4749],
  [54.8648, -7.4296], [54.8817, -7.4274], [54.8978, -7.4359], [54.9101, -7.4302], [54.9254, -7.433], [54.9277, -7.3995], [54.9382, -7.3789], [54.9509, -7.3781],
  [54.9635, -7.3876], [54.9802, -7.3877], [54.9951, -7.3767], [55.0107, -7.3796], [55.0355, -7.3378], [55.0301, -7.3181], [55.0385, -7.3015], [55.0325, -7.2905],
  [55.0359, -7.278], [55.0924, -7.2034], [55.1066, -7.1948], [55.1384, -7.1441], [55.1962, -6.9449], [55.2169, -6.9135], [55.2425, -6.9079], [55.2674, -6.9483],
  [55.2695, -6.9942], [55.2797, -7.0023], [55.2897, -7.0373], [55.2871, -7.067], [55.3, -7.0882], [55.3096, -7.1228], [55.3073, -7.1385], [55.3256, -7.1539],
  [55.344, -7.158], [55.3531, -7.1688], [55.366, -7.226], [55.375, -7.2397], [55.3754, -7.264], [55.3848, -7.2794], [55.3834, -7.2955], [55.3979, -7.2978],
  [55.4066, -7.3133], [55.3899, -7.3346], [55.399, -7.3725], [55.3877, -7.4114], [55.3757, -7.4156], [55.3637, -7.4098], [55.345, -7.3663], [55.3328, -7.3694],
  [55.3276, -7.3855], [55.3351, -7.3976], [55.3315, -7.4098], [55.3197, -7.4157], [55.3069, -7.4098], [55.3012, -7.4398], [55.3119, -7.469], [55.2999, -7.4854],
  [55.305, -7.5131], [55.2976, -7.5344], [55.2797, -7.5414], [55.2654, -7.5334], [55.2544, -7.5476], [55.2388, -7.5475], [55.1956, -7.5696], [55.203, -7.6],
  [55.2375, -7.5894], [55.2854, -7.6189], [55.293, -7.6333], [55.2919, -7.6633], [55.2782, -7.6846], [55.2785, -7.6995], [55.2621, -7.7128], [55.2725, -7.7538],
  [55.2643, -7.7719], [55.2724, -7.7888], [55.2506, -7.83], [55.2443, -7.8707], [55.2275, -7.8846], [55.201, -7.889], [55.2069, -7.9068], [55.2017, -7.9249],
  [55.2269, -7.9348], [55.2288, -7.9611], [55.2372, -7.9688], [55.241, -7.9878], [55.2249, -8.0271], [55.2044, -8.0385], [55.1901, -8.0392], [55.1761, -8.0831],
  [55.1789, -8.1478], [55.2097, -8.1452], [55.2207, -8.1598], [55.2167, -8.1731], [55.1849, -8.2],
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
