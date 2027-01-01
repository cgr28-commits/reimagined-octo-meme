import { JOURNEY_BENEFIT_TEXT, type JourneyBenefitId, type JourneyBenefitType } from "./journey-benefits";

/**
 * What the moving benefits above a quote tool say, and in which order (src/components/HeroBenefits.tsx draws them).
 * Flight monitoring and free airport waiting are only for journeys that can start at an airport.
 */
export type HeroBenefitId = JourneyBenefitId | "prebooked" | "reviews";
/** The illustrated journey, from booking to arrival (owner, 1 Jan 2027): always these four, in this order. */
export const STORY = ["story-book", "story-driver", "story-follow", "story-arrive"] as const;
export type StoryId = (typeof STORY)[number];
export type HeroSlideId = StoryId | HeroBenefitId;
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

/** Everything a page shows, in order: the journey, then its benefits. */
export const heroSlides = (journey: HeroBenefitsFor): readonly HeroSlideId[] => [...STORY, ...HERO_BENEFITS[journey]];

/** The owner's words. Live tracking only ever "when available", and no promise of when the driver's details come. */
export const STORY_TEXT: Record<StoryId, { title: string; text: string }> = {
  "story-book": { title: "Book with confidence", text: "Get a fixed-price quote. Choose your vehicle and confirm." },
  "story-driver": { title: "Know who is collecting you", text: "Your driver details are sent before your journey." },
  "story-follow": { title: "Follow your driver", text: "See their location when live sharing is available." },
  "story-arrive": { title: "Door to destination", text: "Relax. We take care of the drive." },
};
/** Where the illustrated journey starts and ends, so it suits the page it is on. */
export function storyEnds(journey: HeroBenefitsFor): { from: string; to: string; start: "home" | "airport"; end: "home" | "airport" | "city" | "station" } {
  if (journey === "from-airport") return { from: "Airport terminal", to: "Your door", start: "airport", end: "home" };
  if (journey === "to-city" || journey === "from-city") return { from: "Your door", to: "Your destination", start: "home", end: "city" };
  if (journey === "station") return { from: "Your door", to: "The station", start: "home", end: "station" };
  return { from: "Your door", to: "Airport terminal", start: "home", end: "airport" };
}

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

/** Over a photograph the photograph comes first; a bar with none starts on its first slide. */
export const firstStep = (photo: boolean): HeroBenefitsStep =>
  photo ? { now: null, before: null, last: -1, run: 0 } : { now: 0, before: null, last: 0, run: 1 };

/**
 * The next thing to show. Where there is a photograph, it shows before and after the journey, after every three
 * benefits, and before starting again. The Google slide is passed over while there is no rating, and joins in on its
 * next turn if one arrives later.
 */
export function nextStep(at: HeroBenefitsStep, list: readonly HeroSlideId[], photo: boolean, hasRating: boolean): HeroBenefitsStep {
  let next = (at.last + 1) % list.length;
  if (list[next] === "reviews" && !hasRating) next = (next + 1) % list.length;
  const rest = at.last === STORY.length - 1 || next === 0 || (at.last >= STORY.length && at.run === IN_A_ROW);
  if (photo && at.now !== null && rest) return { now: null, before: at.now, last: at.last, run: 0 };
  return { now: next, before: at.now, last: next, run: at.run + 1 };
}
