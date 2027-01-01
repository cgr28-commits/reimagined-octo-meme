import { JOURNEY_BENEFIT_TEXT, type JourneyBenefitId, type JourneyBenefitType } from "./journey-benefits";

/**
 * What the moving benefits above a quote tool say, and in which order (src/components/HeroBenefits.tsx draws them).
 * Flight monitoring and free airport waiting are only for journeys that can start at an airport.
 */
export type HeroBenefitId = JourneyBenefitId | "prebooked" | "reviews";
export type HeroBenefitsFor = "any-airport" | "to-airport" | "from-airport" | "to-city" | "from-city" | "station";

export const HERO_BENEFITS: Record<HeroBenefitsFor, readonly HeroBenefitId[]> = {
  "any-airport": ["fixed", "prebooked", "cancel", "reviews", "flight", "waiting", "driver", "door", "early", "tracking"],
  "to-airport": ["fixed", "prebooked", "cancel", "reviews", "early", "door", "driver", "tracking"],
  "from-airport": ["flight", "prebooked", "cancel", "reviews", "waiting", "fixed", "driver", "tracking"],
  "to-city": ["fixed", "prebooked", "cancel", "reviews", "door", "driver", "early", "tracking"],
  "from-city": ["door", "prebooked", "cancel", "reviews", "fixed", "driver", "early", "tracking"],
  station: ["fixed", "prebooked", "cancel", "reviews", "meeting", "address", "driver", "tracking"],
};

/** The list for a page that says only which quote benefits it shows. */
export const HERO_BENEFITS_FOR_TYPE: Record<JourneyBenefitType, HeroBenefitsFor> = {
  general: "any-airport",
  "airport-collection": "from-airport",
  "airport-departure": "to-airport",
  city: "to-city",
  station: "station",
};

/** Owner, 31 Dec 2026: these two come early on every page, always with their conditions. Title of the first: 1 Jan 2027. */
const PREBOOKED = { title: "Pre-booked for peace of mind", text: "Your transfer is arranged once confirmed." };
const CANCEL = { title: "Free cancellation", text: "Full refund if you cancel at least 24 hours before your original pickup. T&Cs apply." };
const EARLY_FOR_CITY = "Book ahead for an early start.";

/** Every benefit but the Google one, whose words are the live numbers. */
export function heroBenefitText(id: Exclude<HeroBenefitId, "reviews">, journey: HeroBenefitsFor): { title: string; text: string } {
  if (id === "prebooked") return PREBOOKED;
  if (id === "cancel") return CANCEL;
  if (id === "early" && journey.endsWith("-city")) return { ...JOURNEY_BENEFIT_TEXT.early, text: EARLY_FOR_CITY };
  return JOURNEY_BENEFIT_TEXT[id];
}

/** Benefits between one look at the photograph and the next. */
export const IN_A_ROW = 3;

/** What shows (a benefit's place in the list, or null for the photograph), what it replaced, and how far along we are. */
export type HeroBenefitsStep = { now: number | null; before: number | null; last: number; run: number };

/** Over a photograph the photograph comes first; a bar with none starts on its first benefit. */
export const firstStep = (photo: boolean): HeroBenefitsStep =>
  photo ? { now: null, before: null, last: -1, run: 0 } : { now: 0, before: null, last: 0, run: 1 };

/**
 * The next thing to show: the photograph after every three benefits (where there is one), otherwise the next benefit.
 * The Google slide is passed over while there is no rating, and joins in on its next turn if one arrives later.
 */
export function nextStep(at: HeroBenefitsStep, list: readonly HeroBenefitId[], photo: boolean, hasRating: boolean): HeroBenefitsStep {
  if (photo && at.run === IN_A_ROW) return { now: null, before: at.now, last: at.last, run: 0 };
  let next = (at.last + 1) % list.length;
  if (list[next] === "reviews" && !hasRating) next = (next + 1) % list.length;
  return { now: next, before: at.now, last: next, run: at.run + 1 };
}
