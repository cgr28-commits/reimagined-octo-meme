/**
 * The desktop home page photograph: Belfast International with Dublin Airport Terminal 2
 * (owner, 25 Dec 2026: "It should be desktop also", after the phone and tablet picture of the same two airports).
 *
 * The home page hands it to HeroSlideshow as `heroBackground`. The Belfast to Dublin Airport and Dublin Airport to
 * Belfast pages show it too (owner, 25 Dec 2026), through src/lib/landing-identity.ts. Every other page that
 * passes no picture of its own keeps the shared default (belfast-international-homepage).
 *
 * Files: public/images/hero/optimized/{baseName}-{width}.{avif,webp,jpg}, one set per width listed here, each
 * that many pixels wide. The 1920 copy is there so a full-size monitor is not shown a stretched 1280 one, and
 * the 1600 copy so that a laptop is not sent the 1920 one. The master is public/images/hero/{baseName}.jpg, made
 * by scripts/create-desktop-home-hero.py from the two airport pictures already on the site.
 *
 * `sizes`: the photograph fills the window only from 1200px up, where the desktop layout shows it
 * (src/app/desktop-home-twocolumn.css). Below that the page still fetches it (HeroSlideshow loads the photograph
 * from 768px) but does not draw it: tablets show the phone and tablet picture instead. So below 1200px the
 * browser is told the photograph is 1px wide and takes the smallest copy, whatever the screen's pixel ratio.
 *
 * scripts/check-homepage-desktop-hero.ts fails if any of this drifts.
 */
export const HOMEPAGE_DESKTOP_HERO = {
  baseName: "desktop-belfast-dublin-airports-dusk",
  widths: [960, 1280, 1600, 1920],
  sizes: "(min-width: 1200px) 100vw, 1px",
} as const;
