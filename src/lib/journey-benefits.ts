/**
 * Quote benefits by journey type (owner, 17 Dec 2026).
 *
 * Desktop (1200px+) shows all six beside the calculator. Phones and tablets keep their
 * existing compact row of four under the calculator, so each type also lists its four.
 * Wording only: no guaranteed GPS tracking, and never name a messaging service here.
 */
export type JourneyBenefitType =
  | "general"
  | "airport-collection"
  | "airport-departure"
  | "city"
  | "station";

export type JourneyBenefitId =
  | "fixed"
  | "flight"
  | "waiting"
  | "door"
  | "early"
  | "address"
  | "collection"
  | "meeting"
  | "cancel"
  | "driver"
  | "tracking";

/** `note`: a condition shown under the title even where only titles fit (the desktop list). */
export const JOURNEY_BENEFIT_TEXT: Record<JourneyBenefitId, { title: string; text: string; note?: string }> = {
  fixed: { title: "Fixed Price", text: "The price you see is the price you pay." },
  flight: { title: "Flight monitoring", text: "We track your flight and adjust to the actual landing time." },
  waiting: { title: "Up to 60 mins free airport waiting", text: "Up to 60 minutes' free waiting on airport pickups." },
  door: { title: "Door-to-door service", text: "From your own address to the place you need to be." },
  early: { title: "Early morning pickups", text: "Book ahead for an early flight." },
  address: { title: "Hotel and home pickup", text: "We collect from your hotel, home or workplace." },
  collection: { title: "Pre-booked collection", text: "Your car is arranged before you arrive." },
  meeting: { title: "Agreed meeting point", text: "Your booking confirmation says where to meet your driver." },
  cancel: { title: "Free cancellation up to 24 hrs", text: "Full refund if you cancel at least 24 hours before pickup." },
  driver: { title: "Driver assigned in advance", text: "We email your driver and vehicle details before pickup." },
  tracking: { title: "Driver tracking", text: "See your driver’s live location when they share it.", note: "When shared by your driver" },
};

type BenefitSet = {
  /** Desktop, 1200px and wider: two columns, three rows. */
  desktop: readonly [JourneyBenefitId, JourneyBenefitId, JourneyBenefitId, JourneyBenefitId, JourneyBenefitId, JourneyBenefitId];
  /** Phones, tablets and laptops below 1200px: one row of four. */
  compact: readonly [JourneyBenefitId, JourneyBenefitId, JourneyBenefitId, JourneyBenefitId];
};

const AIRPORT_PICKUP: BenefitSet = {
  desktop: ["fixed", "flight", "waiting", "cancel", "driver", "tracking"],
  compact: ["fixed", "flight", "waiting", "cancel"],
};

export const JOURNEY_BENEFITS: Record<JourneyBenefitType, BenefitSet> = {
  // No journey chosen yet, or a return that includes an airport pickup.
  general: AIRPORT_PICKUP,
  "airport-collection": AIRPORT_PICKUP,
  "airport-departure": {
    desktop: ["fixed", "door", "early", "cancel", "driver", "tracking"],
    compact: ["fixed", "door", "early", "cancel"],
  },
  city: {
    desktop: ["fixed", "door", "address", "cancel", "driver", "tracking"],
    compact: ["fixed", "door", "address", "cancel"],
  },
  station: {
    desktop: ["fixed", "collection", "meeting", "cancel", "driver", "tracking"],
    compact: ["fixed", "collection", "meeting", "cancel"],
  },
};

/**
 * The journey now in the calculator, so the benefits follow the customer's own choices (for example
 * after they swap pickup and drop-off). Null until there is enough to go on: the page's own set shows.
 */
export function journeyBenefitTypeFor(journey: {
  hasPickup: boolean;
  hasDropoff: boolean;
  pickupIsAirport: boolean;
  dropoffIsAirport: boolean;
  /** Either end is Belfast Grand Central Station. */
  includesStation: boolean;
  returnJourney: boolean;
}): JourneyBenefitType | null {
  if (journey.pickupIsAirport) return "airport-collection";
  // Flight monitoring and airport waiting apply to the way home, so a return shows them too.
  if (journey.dropoffIsAirport) return journey.returnJourney ? "general" : "airport-departure";
  if (!journey.hasPickup || !journey.hasDropoff) return null;
  return journey.includesStation ? "station" : "city";
}
