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
