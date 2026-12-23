/**
 * Design 3 town/city heroes — compact homepage-style photo treatment.
 * Only towns with committed optimized assets are listed here so production
 * never points at gitignored preview-pack files.
 */
export type TownDesign3Hero = {
  townSlug: string;
  /** Optimized basename under /images/hero/optimized/ */
  heroBase: string;
  widths: readonly number[];
  alt: string;
};

/** Towns with Design 3 compact heroes ready to ship. */
export const TOWN_DESIGN3_HEROES = [
  {
    townSlug: "newtownabbey",
    heroBase: "d3-concept-newtownabbey-belfast-lough",
    widths: [640, 960, 1280] as const,
    alt: "Belfast Lough toward Newtownabbey at dusk",
  },
  {
    townSlug: "carrickfergus",
    heroBase: "d3-concept-carrickfergus-castle",
    widths: [640, 960, 1280] as const,
    alt: "Carrickfergus Castle at sunset",
  },
  {
    townSlug: "bangor",
    heroBase: "d3-concept-bangor-harbour",
    widths: [640, 960, 1280] as const,
    alt: "Bangor harbour at sunset",
  },
  {
    townSlug: "holywood",
    heroBase: "d3-concept-holywood-old-pier",
    widths: [640, 960, 1280] as const,
    alt: "Holywood Old Pier on Belfast Lough at sunset",
  },
  {
    townSlug: "whiteabbey",
    heroBase: "d3-concept-whiteabbey-hazelbank",
    widths: [640, 960, 1280] as const,
    alt: "Sunset over Belfast Lough from Whiteabbey",
  },
  {
    townSlug: "glengormley",
    heroBase: "d3-concept-glengormley-high-street",
    widths: [640, 960, 1280] as const,
    alt: "Glengormley High Street in bloom",
  },
  {
    townSlug: "lisburn",
    heroBase: "d3-town-ai-lisburn-linen-centre",
    widths: [640, 960, 1280] as const,
    alt: "Lisburn town centre at dusk",
  },
  {
    townSlug: "ballyclare",
    heroBase: "d3-town-ai-ballyclare-town-hall",
    widths: [640, 960, 1280] as const,
    alt: "Ballyclare town hall at dusk",
  },
  {
    townSlug: "antrim",
    heroBase: "d3-town-ai-antrim-castle-gardens",
    widths: [640, 960, 1280] as const,
    alt: "Antrim Castle Gardens ruin and tower at sunset",
  },
  {
    townSlug: "newry",
    // The credited Newry Town Hall photo, reframed, in its own daylight (owner, 23 Dec 2026).
    heroBase: "newry-town-hall-hero",
    widths: [960, 1280] as const,
    alt: "Newry Town Hall",
  },
] as const satisfies readonly TownDesign3Hero[];

const byTownSlug = new Map<string, TownDesign3Hero>(
  TOWN_DESIGN3_HEROES.map((entry) => [entry.townSlug, entry]),
);

export function getTownDesign3Hero(townSlug: string): TownDesign3Hero | undefined {
  return byTownSlug.get(townSlug);
}

export function townUsesDesign3Hero(townSlug: string): boolean {
  return byTownSlug.has(townSlug);
}

/** Compact Design 3 photo URL for CSS --design3-hero-image. */
export function getTownDesign3HeroImageUrl(townSlug: string): string | undefined {
  const entry = byTownSlug.get(townSlug);
  if (!entry) return undefined;
  return `/images/hero/optimized/${entry.heroBase}-960.webp`;
}
