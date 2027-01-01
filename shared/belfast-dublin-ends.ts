/**
 * Which city an end of a journey is in, from the server's own map position for it (30 Dec 2026).
 *
 * The Belfast and Dublin meter illustration is only for a journey between those two cities. Each
 * end used to be verified from the stored address text alone: an airport, a full BT1 to BT17 postcode
 * or Dublin city Eircode, or a part of the address that is exactly the city's name. A place held by
 * its name only ("Belfast City Hall", a hotel) passed none of those, so a plain Belfast to Dublin
 * journey got no figure.
 *
 * The Worker already resolves each end to a map position to price the journey, and the Derry
 * corridor fare matches on those positions, never on typed text. This says which city such a
 * position is in, tightly: a circle of 6 km round each city centre. Holywood, Glengormley, Dunmurry,
 * Dundonald and Lisburn are all further than that from Belfast City Hall; Blackrock, Tallaght, Swords
 * and Dublin Airport from O'Connell Bridge. Only the answer is kept with a quotation, never the position.
 *
 * The circle is the central area, not the council boundary. It is narrower than the city and narrower
 * than the postcode rule (BT1 to BT17, D01 to D24): an address in Dunmurry or Blanchardstown is still
 * verified by its postcode, but a bare name there is not placed by this.
 *
 * The caller decides which positions to ask about. The calculator passes one only when the server
 * found it by looking up the address text itself: never a position sent with a request, and never
 * the position of a place id the request supplied (workers/addresses/src/quote-handlers.ts).
 */
import { haversineKm } from "./corridor-fares";

export type CityEnd = "belfast" | "dublin";

export type ResolvedPoint = { lat: number; lng: number };

/** Belfast City Hall. */
export const BELFAST_CITY_CENTRE: ResolvedPoint = { lat: 54.5964, lng: -5.9301 };
/** O'Connell Bridge, Dublin. */
export const DUBLIN_CITY_CENTRE: ResolvedPoint = { lat: 53.3472, lng: -6.2592 };
export const CITY_END_RADIUS_KM = 6;

/** The city a server-resolved position is in, or null: no position, not a usable one, or outside both circles. */
export function cityOfResolvedPoint(point: { lat?: unknown; lng?: unknown } | null | undefined): CityEnd | null {
  if (!point || typeof point.lat !== "number" || typeof point.lng !== "number") return null;
  const { lat, lng } = point;
  // A number that is not a position gives no distance, so it is inside neither circle.
  if (haversineKm({ lat, lng }, BELFAST_CITY_CENTRE) <= CITY_END_RADIUS_KM) return "belfast";
  if (haversineKm({ lat, lng }, DUBLIN_CITY_CENTRE) <= CITY_END_RADIUS_KM) return "dublin";
  return null;
}

/** A stored answer read back: anything but the two city names is no answer. */
export function storedCityEnd(value: unknown): CityEnd | null {
  return value === "belfast" || value === "dublin" ? value : null;
}
