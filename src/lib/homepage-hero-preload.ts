/**
 * The phone homepage hero photo is a CSS background (src/app/mobile-home-mockup.css), so the browser
 * only finds it once that stylesheet has loaded. The homepage preloads it with these values, which
 * starts the download with the page itself (23 Dec 2026).
 *
 * Keep all three in step with the stylesheet: the same file it lists first in image-set(), the type
 * that goes with it, and its phone breakpoint. scripts/check-homepage-load-speed.ts fails if they drift.
 */
export const HOMEPAGE_PHONE_HERO_PRELOAD = {
  href: "/images/hero/mobile-belfast-dublin-airports-dusk.avif",
  type: "image/avif",
  media: "(max-width: 767.98px)",
} as const;

/**
 * The home page's own photograph on phones (white home page, #1386, 29 Dec 2026): a framed picture of the three
 * airports above the quote card. It is the smallest copy of the home page's picture (THREE_AIRPORTS_HERO in
 * src/lib/homepage-desktop-hero.ts), drawn as a CSS background by src/app/home-white-canvas.css, so the
 * home page preloads this file for phones instead of the corner picture above. Pages that still show the
 * corner picture on phones (the airport hub) keep HOMEPAGE_PHONE_HERO_PRELOAD.
 *
 * Keep all three in step with that stylesheet's phone block, exactly as above;
 * scripts/check-homepage-load-speed.ts fails if they drift.
 */
export const HOMEPAGE_FRAMED_PHOTO_PRELOAD = {
  href: "/images/hero/optimized/desktop-three-airports-dusk-960.avif",
  type: "image/avif",
  media: "(max-width: 767.98px)",
} as const;
