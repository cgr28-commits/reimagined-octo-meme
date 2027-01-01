/**
 * The desktop home page photograph: Belfast International with Dublin Airport Terminal 2
 * (owner, 25 Dec 2026: "It should be desktop also", after the phone and tablet picture of the same two airports).
 *
 * The airports hub hands it to HeroSlideshow as `heroBackground`, and since 31 Dec 2026 it is the only page that
 * shows it (the Belfast to Dublin Airport and Dublin Airport to Belfast pages did until then). The home page
 * itself showed it until the white home page preview (#1386), which uses THREE_AIRPORTS_HERO below. Every other
 * page that passes no picture of its own keeps the shared default (belfast-international-homepage).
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

/**
 * The home page's photograph on the white home page (preview, #1386, owner 29 Dec 2026): Belfast International,
 * Dublin Airport Terminal 2 and Belfast City side by side ("to the right beside Dublin airport").
 *
 * The home page, and the eleven airport and Belfast ⇄ Dublin pages with starting prices (owner, 31 Dec 2026), which
 * HeroSlideshow gives it to. The airport hubs show it too (owner, 31 Dec 2026, #1436), so no page shows HOMEPAGE_DESKTOP_HERO above.
 *
 * Same shape, widths and width hint as the picture above, so it takes its place in the hero's <picture> unchanged.
 * Files: public/images/hero/optimized/{baseName}-{width}.{avif,webp,jpg}; master public/images/hero/{baseName}.jpg,
 * made by scripts/create-three-airports-hero.py and copied by scripts/optimize-three-airports-hero.mjs.
 * On phones and tablets the white home page draws the smallest copy itself (src/app/home-white-canvas.css) and
 * preloads it for phones (HOMEPAGE_FRAMED_PHOTO_PRELOAD in src/lib/homepage-hero-preload.ts).
 *
 * scripts/check-homepage-desktop-hero.ts holds it to the same rules as the picture above.
 */
export const THREE_AIRPORTS_HERO = {
  baseName: "desktop-three-airports-dusk",
  widths: [960, 1280, 1600, 1920],
  sizes: "(min-width: 1200px) 100vw, 1px",
} as const;
