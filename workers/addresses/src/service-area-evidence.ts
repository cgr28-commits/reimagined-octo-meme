/**
 * What the server already knows about where a journey end is, without paying for a lookup (#1451).
 *
 * "island" needs proof the caller cannot simply assert: a served airport, an address that plainly states Northern
 * Ireland or the Republic (see addressStatesIreland), one of the owner's event venues, or a position this server
 * looked up itself. A position or route sent with the request is never proof. It can only count against an address.
 */
import { addressStatesGreatBritain, addressStatesIreland, isOnIslandOfIreland } from "../shared/ireland-service-area";
import { rememberedAddressPosition, rememberedPlacePosition } from "../shared/google-places";
import { matchServedAirportCode, servedAirportFromPlaceId } from "../shared/served-airports";

export type ServiceAreaEvidence = "island" | "outside" | "unknown";

export function serviceAreaEvidence(end: {
  address: string;
  placeId?: string | null;
  /** Sent with the request, or null. */
  claimed?: { lat: number; lng: number } | null;
  /** The owner's own published event venue. */
  venue?: boolean;
}): ServiceAreaEvidence {
  if (addressStatesGreatBritain(end.address)) return "outside";
  const airport = Boolean((end.placeId && servedAirportFromPlaceId(end.placeId)) || matchServedAirportCode(end.address));
  // The server's own answer outranks everything the address suggests.
  const known = (end.placeId && !airport ? rememberedPlacePosition(end.placeId) : null) ?? (airport ? null : rememberedAddressPosition(end.address));
  if (known) return isOnIslandOfIreland(known.lat, known.lng) ? "island" : "outside";
  if (airport) return "island";
  if (end.claimed && !isOnIslandOfIreland(end.claimed.lat, end.claimed.lng)) return "outside";
  return end.venue || addressStatesIreland(end.address) ? "island" : "unknown";
}
