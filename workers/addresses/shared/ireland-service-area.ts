/**
 * The island of Ireland, for automatic prices and online payment (#1451).
 *
 * Automatic quotes cover Northern Ireland and the Republic of Ireland only. The address lookups search the
 * whole UK, so a position they return has to be checked before a road route is measured or a fare is worked out.
 *
 * The outline runs through the sea, a few kilometres off the coast, and takes in the inhabited islands (Rathlin,
 * Tory, Arranmore, Achill, Aran, the Blaskets, Cape Clear, the Saltees, the Copelands). A plain box will not do:
 * the Mull of Kintyre and Islay in Scotland share latitudes and longitudes with Antrim and Donegal.
 */

/** [longitude, latitude], clockwise from the south-west. */
const IRELAND_OUTLINE: ReadonlyArray<readonly [number, number]> = [
  [-10.9, 51.3],
  [-10.9, 54.6],
  [-8.8, 55.35],
  [-7.4, 55.55],
  [-6.6, 55.45],
  [-6.1, 55.36],
  [-5.98, 55.28],
  [-5.92, 55.18],
  [-5.75, 55.0],
  [-5.5, 54.85],
  [-5.4, 54.75],
  [-5.33, 54.5],
  [-5.35, 54.3],
  [-5.6, 54.05],
  [-5.85, 53.9],
  [-5.85, 52.9],
  [-6.0, 52.4],
  [-6.1, 52.1],
  [-6.6, 51.95],
  [-9.0, 51.3],
];

export const OUTSIDE_SERVICE_AREA_REASON = "outside_service_area" as const;

export const OUTSIDE_SERVICE_AREA_MESSAGE =
  "We can only give online prices for journeys within Northern Ireland and the Republic of Ireland. Please check your pickup and drop-off addresses.";

export function isOnIslandOfIreland(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  let inside = false;
  for (let i = 0, j = IRELAND_OUTLINE.length - 1; i < IRELAND_OUTLINE.length; j = i++) {
    const [xi, yi] = IRELAND_OUTLINE[i]!;
    const [xj, yj] = IRELAND_OUTLINE[j]!;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const NI_POSTCODE = /\bBT\d{1,2}\s?\d[A-Z]{2}\b/i;
/** Not BT, and not an ordinal such as "Block B2 1st floor". */
const MAINLAND_POSTCODE = /\b(?!BT\d)[A-Z]{1,2}\d[A-Z\d]?\s?(?!1ST\b|2ND\b|3RD\b|\dTH\b)\d[A-Z]{2}\b/i;

/**
 * True only when an address states outright that it is in England, Scotland or Wales: the country as its own part
 * of the address, or a full mainland postcode. Town and street names are never used ("London Road, Lisburn",
 * "Bristol Avenue, Belfast", "Bangor"): the position decides those.
 */
export function addressStatesGreatBritain(address: string): boolean {
  const text = address.trim();
  if (!text || NI_POSTCODE.test(text) || /\bireland\b/i.test(text)) return false;
  if (text.split(",").some((part) => /^(england|scotland|wales)$/i.test(part.trim()))) return true;
  return MAINLAND_POSTCODE.test(text);
}

/** The address itself says Northern Ireland or the Republic: a BT postcode or district, an Eircode, or "Ireland". */
export function addressStatesIreland(address: string): boolean {
  if (addressStatesGreatBritain(address)) return false;
  return /\bBT\d{1,2}\b/i.test(address) || NI_POSTCODE.test(address) || /\bireland\b/i.test(address) || /\b(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4}\b/i.test(address);
}

/** Known to be outside the island. An end with no position and nothing stated is not "known": it needs a lookup. */
export function isKnownOutsideIreland(end: { address?: string | null; lat?: number | null; lng?: number | null }): boolean {
  if (addressStatesGreatBritain(String(end.address ?? ""))) return true;
  return typeof end.lat === "number" && typeof end.lng === "number" && !isOnIslandOfIreland(end.lat, end.lng);
}
