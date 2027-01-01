import { THREE_AIRPORTS_HERO } from "./homepage-desktop-hero";

/**
 * Landing page identity (owner approved the prototype, 15 Nov 2026).
 * Per page: the hero background photo (laptops/tablets), whether the homepage's
 * rotating cards show, and a short caption under the page photo.
 * Pages not listed keep today's layout. The quote tool is never changed here.
 */
export type LandingIdentity = {
  /**
   * The home page's own hero (owner, 25 Dec 2026): its corner picture on phones and tablets, and
   * `heroBackground` on desktops (1200px+) only. The page then shows no second photo lower down, so each
   * device fetches one picture; the photo's caption stays.
   */
  homepageHero?: boolean;
  /** Optimised hero basename shown behind the heading and quote tool (768px+). */
  heroBackground: { baseName: string; widths: readonly number[]; sizes?: string };
  /**
   * Photo behind the heading and quote tool on phones, tablets and desktops, shown the way the airport
   * pages show theirs (Design 3 hero). Without it the top of the page stays plain navy.
   */
  design3HeroImageUrl?: string;
  /** That photo was taken in daylight, so it gets more navy behind the white words. */
  design3HeroDaylight?: boolean;
  /** Phones and tablets: how far across that photo the landmark is. */
  design3HeroFocus?: string;
  /** The homepage's rotating cards under the quote tool. Off on landing pages. */
  showRotatingCards: boolean;
  /** Two or three lines shown with the page photo. */
  photoCaption?: { title: string; text: string };
  /** Destination words shown in brand green in the H1 (and for ?from=airport). */
  headingHighlight?: { toAirport: string; fromAirport?: string };
  /** Short, factual points for the premium summary card (only what the page already states). */
  keyFacts?: readonly string[];
};

const LANDING_IDENTITY: Record<string, LandingIdentity> = {
  // Phase 1 prototype: Belfast to Dublin Airport.
  "belfast-to-dublin-airport": {
    // The home page's hero, on every screen size (owner, 25 Dec 2026); its three-airport picture since 31 Dec 2026.
    homepageHero: true,
    heroBackground: THREE_AIRPORTS_HERO,
    showRotatingCards: false,
    headingHighlight: { toAirport: "Dublin Airport", fromAirport: "Belfast" },
    keyFacts: [
      "Around 2 hours, door to door",
      "Fixed price before you pay",
      "M1 tolls included",
      "Business Class available",
    ],
    photoCaption: {
      title: "Belfast to Dublin Airport, door to door",
      text: "One fixed price agreed before you travel, a pre-booked driver, and your flight tracked if you're coming back with us.",
    },
  },
  "dublin-airport-to-belfast": {
    // The home page's hero, on every screen size (owner, 25 Dec 2026); its three-airport picture since 31 Dec 2026.
    homepageHero: true,
    heroBackground: THREE_AIRPORTS_HERO,
    showRotatingCards: false,
    headingHighlight: { toAirport: "Belfast", fromAirport: "Belfast" },
    keyFacts: [
      "Met in Arrivals, T1 or T2",
      "Your flight tracked",
      "Up to 60 minutes' free waiting",
      "M1 tolls included",
    ],
    photoCaption: {
      title: "Dublin Airport to Belfast, met in Arrivals",
      text: "One fixed price agreed before you travel, your flight tracked, and your driver waiting when you land.",
    },
  },
};

export function getLandingIdentity(slug: string): LandingIdentity | null {
  return LANDING_IDENTITY[slug] ?? null;
}
