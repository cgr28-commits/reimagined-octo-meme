import { detectAirportCodeFromPlace, type SelectedPlace } from "@/lib/selected-place";

export type AirportQuickPickField = "pickup" | "dropoff";

/**
 * Airport landing pages (owner, 22 Dec 2026): which box an airport button fills when the journey
 * already has exactly ONE airport in it.
 *
 * The customer is choosing a different airport, so the button replaces that airport where it is: the
 * drop-off on a "to the airport" journey, the pickup on a "from the airport" journey (a page opened
 * with ?from=airport, a from-airport page, or after the swap button). The other box, with the address
 * the customer entered, is left alone.
 *
 * Returns null when there is no single airport to replace (none chosen yet, or airport to airport).
 * The form then uses the homepage's own rule unchanged (empty drop-off first, then pickup).
 */
export function airportFieldToReplace(
  pickup: SelectedPlace | null,
  dropoff: SelectedPlace | null,
): AirportQuickPickField | null {
  const pickupIsAirport = Boolean(pickup && detectAirportCodeFromPlace(pickup));
  const dropoffIsAirport = Boolean(dropoff && detectAirportCodeFromPlace(dropoff));
  if (pickupIsAirport === dropoffIsAirport) return null;
  return pickupIsAirport ? "pickup" : "dropoff";
}
