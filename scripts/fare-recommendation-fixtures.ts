import type { EventVenuePickup } from "../shared/event-venue-pickups";

/** A listed event whose collection window is one whole day, as the live listings have. Made-up names only. */
export function belfastEventFixture(name: string, city: "belfast" | "dublin", venueNames: string[], date: string): EventVenuePickup {
  return { name, city, venueNames, start: `${date}T00:00`, end: `${date}T23:59` };
}
