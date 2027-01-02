/**
 * Phone hero photographs are CSS backgrounds, so the browser only finds them once the stylesheet has loaded. The
 * pages below preload theirs with these values, which starts the download with the page itself.
 *
 * Belfast and Dublin airports, framed above the quote card: drawn by src/app/white-quote-pages.css. No page shows it
 * since the airport hubs took the home page's three-airport picture (owner, 31 Dec 2026, #1436). Keep them in step with
 * it; scripts/check-homepage-load-speed.ts fails if they drift.
 */
export const AIRPORTS_FRAMED_PHOTO_PRELOAD = {
  href: "/images/hero/optimized/desktop-belfast-dublin-airports-dusk-960.avif",
  type: "image/avif",
  media: "(max-width: 767.98px)",
} as const;

/**
 * The home page's own photograph on phones (white home page, #1386, 29 Dec 2026): a framed picture of the three
 * airports above the quote card. It is the smallest copy of the home page's picture (THREE_AIRPORTS_HERO in
 * src/lib/homepage-desktop-hero.ts), drawn as a CSS background by src/app/home-white-canvas.css, so the
 * home page preloads this file for phones.
 * The airport and Belfast ⇄ Dublin pages, and the two airport hubs, show the same frame and preload it too (HeroSlideshow).
 *
 * Keep all three in step with that stylesheet's phone block, exactly as above;
 * scripts/check-homepage-load-speed.ts fails if they drift.
 */
export const HOMEPAGE_FRAMED_PHOTO_PRELOAD = {
  href: "/images/hero/optimized/desktop-three-airports-dusk-960.avif",
  type: "image/avif",
  media: "(max-width: 767.98px)",
} as const;
