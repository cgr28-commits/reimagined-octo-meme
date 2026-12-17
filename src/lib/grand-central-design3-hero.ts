/**
 * Design 3 Belfast Grand Central Station hero — compact homepage-style photo.
 * The desktop figure below the quote reuses the dusk illustration. Smaller
 * screens keep the CC0 Grosvenor Road entrance photo and credit there.
 */
export const GRAND_CENTRAL_DESIGN3_HERO = {
  heroBase: "d3-concept-belfast-grand-central",
  widths: [640, 960, 1280] as const,
  alt: "Belfast Grand Central Station plaza at dusk",
} as const;

export function getGrandCentralDesign3HeroImageUrl(
  width: (typeof GRAND_CENTRAL_DESIGN3_HERO.widths)[number] = 960,
): string {
  return `/images/hero/optimized/${GRAND_CENTRAL_DESIGN3_HERO.heroBase}-${width}.webp`;
}
