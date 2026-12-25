/**
 * Landing page identity (owner approved the prototype, 15 Nov 2026).
 * Per page: the hero background photo (laptops/tablets), whether the homepage's
 * rotating cards show, and a short caption under the page photo.
 * Pages not listed keep today's layout. The quote tool is never changed here.
 */
export type LandingIdentity = {
  /** Optimised hero basename shown behind the heading and quote tool (768px+). */
  heroBackground: { baseName: string; widths: readonly number[] };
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
    heroBackground: { baseName: "dublin-airport", widths: [960, 1920] },
    // The phone homepage's Dublin Airport dusk photo, on every screen size (owner, 22 Dec 2026).
    design3HeroImageUrl: "/images/hero/mobile-dublin-airport-dusk.webp",
    design3HeroFocus: "100%",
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
    heroBackground: { baseName: "belfast-city", widths: [960, 1920] },
    // The real Titanic Belfast photo in its own daylight (credited on /photo-credits/) (owner, 23 Dec 2026).
    design3HeroImageUrl: "/images/hero/optimized/titanic-belfast-hero-960.webp",
    design3HeroDaylight: true,
    design3HeroFocus: "0%",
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

/**
 * Pages that only get a photo behind the heading and quote tool; everything else on them stays as it is.
 * Newcastle seafront with Slieve Donard (owner, 23 Dec 2026).
 */
export type HeadingPhoto = { imageUrl: string; daylight: boolean; focus?: string };
const NEWCASTLE_PHOTO: HeadingPhoto = { imageUrl: "/images/hero/optimized/newcastle-slieve-donard-hero-960.webp", daylight: true, focus: "0%" };
const HEADING_PHOTOS: Record<string, HeadingPhoto> = {
  "newcastle-to-belfast-international": NEWCASTLE_PHOTO,
  "newcastle-to-belfast-city-airport": NEWCASTLE_PHOTO,
};

/** The photo behind a route page's heading, or null for the plain navy top. */
export function getHeadingPhoto(slug: string): HeadingPhoto | null {
  const identity = getLandingIdentity(slug);
  if (identity?.design3HeroImageUrl) {
    return { imageUrl: identity.design3HeroImageUrl, daylight: Boolean(identity.design3HeroDaylight), focus: identity.design3HeroFocus };
  }
  return HEADING_PHOTOS[slug] ?? null;
}

export function getLandingIdentity(slug: string): LandingIdentity | null {
  return LANDING_IDENTITY[slug] ?? null;
}
