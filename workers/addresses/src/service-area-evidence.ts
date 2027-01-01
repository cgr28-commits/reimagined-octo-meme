/**
 * What the server already knows about where a journey end is, without paying for a lookup (#1451).
 *
 * "island" only on evidence the caller cannot make up: one of the four served airports, named exactly, or a position
 * this server itself found for this very address. Text that says Ireland, a postcode, a position, a route or a place
 * id sent with the request proves nothing. Any of them can still count against an address.
 */
import { addressStatesGreatBritain, isOnIslandOfIreland } from "../shared/ireland-service-area";
import { rememberedAddressPosition, rememberedPlace } from "../shared/google-places";
import { SERVED_AIRPORTS } from "../shared/served-airports";

export type ServiceAreaEvidence = "island" | "outside" | "unknown";

const plain = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

/** One of the served airports by its own name or address, not a label that merely mentions it. */
export function isExactServedAirport(address: string, placeId?: string | null): boolean {
  const label = plain(address)
    .replace(/^(dublin airport) terminal [12]\b/, "$1")
    .replace(/, (?:uk|united kingdom|northern ireland|ireland)$/, "");
  const airport = SERVED_AIRPORTS.find((a) =>
    [a.name, a.label, a.code, `${a.code} airport`, `${a.name} (${a.code})`, a.formattedAddress.replace(/, (?:UK|Ireland)$/, "")].some((name) => plain(name) === label));
  return Boolean(airport && (!placeId || placeId === airport.placeId));
}

export function serviceAreaEvidence(end: {
  address: string;
  placeId?: string | null;
  /** Sent with the request, or null. */
  claimed?: { lat: number; lng: number } | null;
}): ServiceAreaEvidence {
  if (addressStatesGreatBritain(end.address)) return "outside";
  const place = end.placeId ? rememberedPlace(end.placeId) : null;
  // An id only speaks for the address it was found with. On its own it can still show the end is elsewhere.
  if (place && !isOnIslandOfIreland(place.lat, place.lng)) return "outside";
  const found = rememberedAddressPosition(end.address);
  if (found && !isOnIslandOfIreland(found.lat, found.lng)) return "outside";
  if (end.claimed && !isOnIslandOfIreland(end.claimed.lat, end.claimed.lng)) return "outside";
  if (found || place?.labels.includes(plain(end.address)) || isExactServedAirport(end.address, end.placeId)) return "island";
  return "unknown";
}
