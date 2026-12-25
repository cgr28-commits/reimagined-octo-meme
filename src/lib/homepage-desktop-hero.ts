/**
 * The desktop home page photograph: Belfast International with Dublin Airport Terminal 2
 * (owner, 25 Dec 2026: "It should be desktop also", after the phone and tablet picture of the same two airports).
 *
 * Only the home page uses it. The home page hands it to HeroSlideshow as `heroBackground`, so every other page
 * that passes no picture of its own keeps the shared default (belfast-international-homepage).
 *
 * Files: public/images/hero/optimized/{baseName}-{width}.{avif,webp,jpg}, one set per width listed here, each
 * that many pixels wide. The 1920 copy is there so a full-size monitor is not shown a stretched 1280 one, and
 * the 1600 copy so that a laptop is not sent the 1920 one. The master is public/images/hero/{baseName}.jpg, made
 * by scripts/create-desktop-home-hero.py from the two airport pictures already on the site.
 *
 * `sizes`: the photograph fills the window only from 1200px up, where the desktop layout shows it
 * (src/app/desktop-home-twocolumn.css). Below that the page still fetches it (HeroSlideshow loads the photograph
 * from 768px) but tablets show the phone and tablet picture instead, so there the browser is told a small width
 * and takes a small copy: a tablet never downloads the 1920 one for a picture it does not show.
 *
 * scripts/check-homepage-desktop-hero.ts fails if any of this drifts.
 */
export const HOMEPAGE_DESKTOP_HERO = {
  baseName: "desktop-belfast-dublin-airports-dusk",
  widths: [960, 1280, 1600, 1920],
  sizes: "(min-width: 1200px) 100vw, 640px",
} as const;
