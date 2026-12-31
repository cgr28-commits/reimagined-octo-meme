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
  "Online quotes are available for journeys within Northern Ireland and the Republic of Ireland only. Please check your pickup and destination addresses.";

/** The address does not say where it is and the server has not placed it: no price until it does, or the owner quotes. */
export const ADDRESS_CONFIRMATION_REASON = "address_confirmation_required" as const;

export const ADDRESS_CONFIRMATION_MESSAGE =
  "We couldn’t confirm one of your addresses. Please choose it again with its full postcode or Eircode, or contact us for a quote.";

/** An automatic quote link made before #1451 whose addresses can't be confirmed from what was stored. */
export const QUOTE_LINK_CONFIRMATION_MESSAGE =
  "We need to confirm this journey before you can pay online. Please contact us and we’ll check it for you.";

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

/** Not BT, and not an ordinal such as "Block B2 1st floor". */
const MAINLAND_POSTCODE = /\b(?!BT\d)[A-Z]{1,2}\d[A-Z\d]?\s?(?!1ST\b|2ND\b|3RD\b|\dTH\b)\d[A-Z]{2}\b/i;
/** Ends a part of the address ("Sampleton, England", "Sampleton England, UK"), but not "Church of Scotland". */
const MAINLAND_COUNTRY = /(?<!\b(?:of|new) )\b(?:england|scotland|wales)$/i;

/**
 * True only when an address states outright that it is in England, Scotland or Wales: the country at the end of a
 * part of the address, or a full mainland postcode. It wins over anything Irish in the same address, so a conflict
 * is refused. Town and street names are never used ("London Road, Lisburn", "Bristol Avenue, Belfast", "Bangor"):
 * the position decides those.
 */
export function addressStatesGreatBritain(address: string): boolean {
  const text = address.trim();
  return text.split(",").some((part) => MAINLAND_COUNTRY.test(part.trim())) || MAINLAND_POSTCODE.test(text);
}

/** Links made from this moment never use the postcode exception below, whenever this is released. */
export const AUTOMATIC_LINK_EXCEPTION_ENDS = "2027-01-07T00:00:00Z";

/**
 * The address carries a full Northern Ireland postcode or an Eircode, and nothing that says Great Britain. Whoever
 * typed it could have made it up, so this never prices a journey. It only decides whether a quote link that was
 * already priced and sent before #1451 can still be paid online without asking the customer to get in touch.
 */
export function addressHasIrishPostcode(address: string): boolean {
  return !addressStatesGreatBritain(address) && (
    /\bBT\d{1,2}\s?\d[A-Z]{2}\b/i.test(address)
    || /\b(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4}\b/i.test(address)
  );
}
