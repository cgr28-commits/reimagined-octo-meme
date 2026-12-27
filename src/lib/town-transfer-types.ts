export type LandingAirportCode = "BFS" | "BHD" | "DUB" | "LDY";

export type LandingFaq = {
  question: string;
  answer: string;
};

export type TownHubContent = {
  townSlug: string;
  name: string;
  addressHint: string;
  hubSlug: string;
  title: string;
  /** Optional <title> tag (search result headline). Defaults to "{title} | {brand}". */
  seoTitle?: string;
  h1: string;
  metaDescription: string;
  intro: string;
  blurb: string;
  areas: string[];
  localNotes: string[];
  airportCodes: LandingAirportCode[];
  /** Other town hubs to link, by town slug. Not a keyword list. */
  relatedTownSlugs?: string[];
  /** Short chooser copy — hub purpose is “which airport?”, not the child route essay. */
  whichAirport: Array<{
    code: LandingAirportCode;
    label: string;
    text: string;
  }>;
};

/** A short, factual comparison of the ways to make this journey (owner, 26 Dec 2026). No operator names, fares or timetables. */
export type RouteComparison = {
  title: string;
  options: Array<{ name: string; text: string }>;
};

export type TransferRouteContent = {
  slug: string;
  legacySlugs?: string[];
  townSlug: string;
  airportCode: LandingAirportCode;
  /** Quote prefill. Defaults to town → airport. */
  direction?: "to-airport" | "from-airport";
  title: string;
  h1: string;
  metaDescription: string;
  intro: string;
  journeyInfo: string;
  goingToAirport: string;
  fromAirport: string;
  whyBookIntro: string;
  localAreasText: string;
  /** Shown between the journey sections and "Why book". Only the two Belfast ⇄ Dublin Airport pages have one. */
  comparison?: RouteComparison;
  faqs: LandingFaq[];
};
