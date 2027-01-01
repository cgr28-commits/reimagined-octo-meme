/**
 * Regression guard: homepage loading (23 Dec 2026).
 *
 * On a phone connection the first screen was held up by things it did not need yet. This check keeps
 * the fixes in place. It reads source files only; when a built site is present (out/index.html) it also
 * reads the homepage's HTML. Nothing here changes how a page looks.
 *
 * 1. The phone hero photo is preloaded, with the same file, type and breakpoint as its stylesheet. The home
 *    page's photo is the framed picture of the three airports (white home page, #1386, 29 Dec 2026), drawn by
 *    src/app/home-white-canvas.css; the airport hub's is the Belfast and Dublin airports picture in the same kind
 *    of frame (white quote pages, #1391), drawn by src/app/white-quote-pages.css. Each page preloads the file its own stylesheet draws, and only that one.
 * 2. The quote result vehicle photos are not in any page's HTML: they are fetched in the browser once
 *    the customer touches a quote form or the page has finished loading. The homepage's 7-seater photo,
 *    far below the first screen, loads as it comes near.
 *    The photos fetched are the ones the vehicle cards show (25 Dec 2026): the cards and the fetch read
 *    one list, src/lib/vehicle-art-sources.ts, and the plain fallback files are fetched by neither.
 * 3. The header preloads the logo customers see (the wide one), not the hidden compact mark.
 * 4. The italic Cormorant face is loaded only by the one page that uses it (Business Class).
 * 5. The QR code library loads when the WhatsApp panel is opened, not with every page.
 * 6. The root layout opens the booking API connection early.
 *
 * Run: npm run test:safe -- scripts/check-homepage-load-speed.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { AIRPORTS_FRAMED_PHOTO_PRELOAD, HOMEPAGE_FRAMED_PHOTO_PRELOAD } from "../src/lib/homepage-hero-preload";
import { vehicleQuoteArtSources, warmVehicleQuoteArt, type VehicleArtId } from "../src/lib/vehicle-art-sources";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const failures: string[] = [];
const check = (ok: unknown, message: string) => {
  if (!ok) failures.push(message);
};
/** Parts that can only be judged a moment later; the result is reported once they have all finished. */
const laterChecks: Promise<void>[] = [];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "node_modules" || name === "archive") continue;
      walk(path, out);
    } else if (/\.(tsx|ts|css)$/.test(name)) {
      out.push(relative(root, path).split("\\").join("/"));
    }
  }
  return out;
}
const sources = walk(join(root, "src"));
/** Source text with comments removed, so a rule is judged on code and not on a note about it. */
const code = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// 1. Phone hero photo: preloaded by each page that shows one, in step with the stylesheet that draws it.
{
  /** The first @media block of a stylesheet, comments removed: its breakpoint and its text. */
  const firstBlock = (css: string) => {
    const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const start = /^@media\s*(\([^)]*\))\s*\{/m.exec(plain);
    if (!start) return null;
    const rest = plain.slice(start.index + start[0].length);
    const next = /^@media\b/m.exec(rest);
    return { breakpoint: start[1], text: next ? rest.slice(0, next.index) : rest };
  };
  /** The page's preload link, as written in its source, and whether it names this constant throughout. */
  const preloadLink = (path: string) => /<link\b[^>]*rel="preload"[^>]*>/.exec(code(path).replace(/\s+/g, " "))?.[0] ?? "";
  const names = (link: string, constant: string) => link.includes('as="image"') && link.includes(`${constant}.href`) && link.includes(`${constant}.type`) && link.includes(`${constant}.media`);

  // The airport hub's framed picture: white-quote-pages.css and AIRPORTS_FRAMED_PHOTO_PRELOAD.
  const pagesCss = read("src/app/white-quote-pages.css");
  const hero = /\[data-page-photo="picture"\] \.homepage-hero-layout::before\s*\{[^}]*image-set\(\s*url\("([^"]+)"\)\s*type\("([^"]+)"\)/.exec(pagesCss);
  check(hero, "white-quote-pages.css: the airports photograph (image-set on .homepage-hero-layout::before) was not found");
  if (hero) {
    check(hero[1] === AIRPORTS_FRAMED_PHOTO_PRELOAD.href, `the airport hub preloads ${AIRPORTS_FRAMED_PHOTO_PRELOAD.href} but the stylesheet's first choice is ${hero[1]}`);
    check(hero[2] === AIRPORTS_FRAMED_PHOTO_PRELOAD.type, `the preload type is ${AIRPORTS_FRAMED_PHOTO_PRELOAD.type} but the stylesheet says ${hero[2]}`);
  }
  check(AIRPORTS_FRAMED_PHOTO_PRELOAD.media === "(max-width: 767.98px)", `the preload media is ${AIRPORTS_FRAMED_PHOTO_PRELOAD.media}, not the phone breakpoint`);
  check(existsSync(join(root, "public", AIRPORTS_FRAMED_PHOTO_PRELOAD.href)), `public${AIRPORTS_FRAMED_PHOTO_PRELOAD.href} does not exist`);
  // No page shows that picture since the airport hubs took the home page's (owner, 31 Dec 2026, #1436), so none may preload it.
  for (const page of sources.filter((file) => file !== "src/lib/homepage-hero-preload.ts")) check(!code(page).includes("AIRPORTS_FRAMED_PHOTO_PRELOAD"), `${page} preloads a picture no page shows`);

  // The framed picture (home page): home-white-canvas.css and HOMEPAGE_FRAMED_PHOTO_PRELOAD.
  const white = firstBlock(read("src/app/home-white-canvas.css"));
  const framed = white ? /\.homepage-hero-layout::before\s*\{[^}]*image-set\(\s*url\("([^"]+)"\)\s*type\("([^"]+)"\)/.exec(white.text) : null;
  check(framed, "home-white-canvas.css: the phone photograph (image-set on .homepage-hero-layout::before, in the first @media block) was not found");
  if (framed) {
    check(framed[1] === HOMEPAGE_FRAMED_PHOTO_PRELOAD.href, `the home page preloads ${HOMEPAGE_FRAMED_PHOTO_PRELOAD.href} but its stylesheet's first choice is ${framed[1]}`);
    check(framed[2] === HOMEPAGE_FRAMED_PHOTO_PRELOAD.type, `the home page's preload type is ${HOMEPAGE_FRAMED_PHOTO_PRELOAD.type} but its stylesheet says ${framed[2]}`);
  }
  check(white?.breakpoint === HOMEPAGE_FRAMED_PHOTO_PRELOAD.media, `the home page's preload media is ${HOMEPAGE_FRAMED_PHOTO_PRELOAD.media} but its stylesheet's phone breakpoint is ${white?.breakpoint}`);
  check(existsSync(join(root, "public", HOMEPAGE_FRAMED_PHOTO_PRELOAD.href)), `public${HOMEPAGE_FRAMED_PHOTO_PRELOAD.href} does not exist`);
  const homeLink = preloadLink("src/app/page.tsx");
  check(names(homeLink, "HOMEPAGE_FRAMED_PHOTO_PRELOAD"), "src/app/page.tsx no longer preloads the phone photograph it shows, with its type and media");
  check(homeLink.includes('fetchPriority="high"'), "the phone hero preload has lost fetchPriority=\"high\"");
  // The airport and Belfast ⇄ Dublin pages with starting prices show the same frame: HeroSlideshow preloads it for them, and they preload no other.
  const heroLink = preloadLink("src/components/HeroSlideshow.tsx");
  check(names(heroLink, "HOMEPAGE_FRAMED_PHOTO_PRELOAD") && heroLink.includes('fetchPriority="high"'), "HeroSlideshow.tsx no longer preloads the framed picture on phones, with its type, media and priority");
  for (const page of ["src/app/airports/page.tsx", "src/app/airport-transfers-northern-ireland/page.tsx", "src/app/airports/[slug]/page.tsx", "src/app/transfers/[slug]/page.tsx", "src/components/DublinCityTransferLanding.tsx"]) check(!preloadLink(page) && !code(page).includes("FRAMED_PHOTO_PRELOAD"), `${page} preloads a photograph as well as the one HeroSlideshow does`);
  // One photograph only: the home page must not also preload, or draw, the corner picture it no longer shows.
  check(!code("src/app/page.tsx").includes("AIRPORTS_FRAMED_PHOTO_PRELOAD"), "src/app/page.tsx preloads the other pages' picture as well: the home page does not show it, so a phone would download two photographs");
  check(/main\[data-white-quote\] > \.homepage-hero:not\(:has\(\[data-quote-results\], \[data-checkout-aside\]\)\)::before,[^{]*::after\s*\{\s*content: none !important;/.test(read("src/app/home-white-canvas.css")), "home-white-canvas.css no longer switches off the corner picture (::before) on the home page: a phone would download it as well as the framed one");
}

// 2. Vehicle photos: never preloaded from the HTML.
{
  const showcase = code("src/components/QuoteResultShowcase.tsx");
  check(!/from "react-dom"/.test(showcase), "QuoteResultShowcase.tsx imports react-dom again: the result photos must not go back into the page's HTML as preload links");
  check(/export function preloadQuoteResultVehicleImages\(\) \{\s*if \(typeof window === "undefined" \|\| vehicleImageWarmUpScheduled\) return;/.test(showcase), "preloadQuoteResultVehicleImages must do nothing on the server and schedule only once in the browser");
  check(/addEventListener\("load", whenLoaded/.test(showcase) && /closest\("\.quote-flow"\)/.test(showcase), "the result photos must wait for the page to load or for the customer to touch a quote form");
  // The homepage's 7-seater section is far below the first screen: its photo loads on approach.
  check(/<VitoVehiclePlaceholder lazy \/>/.test(code("src/components/VitoGroupTransfersSection.tsx")), "the homepage 7-seater photo downloads with the page again (VitoGroupTransfersSection.tsx: <VitoVehiclePlaceholder lazy />)");
}

// 2b. The photos fetched ahead are the photos the vehicle cards show.
{
  const showcase = code("src/components/QuoteResultShowcase.tsx");
  check(/warmedVehiclePictures = warmVehicleQuoteArt\(/.test(showcase), "QuoteResultShowcase.tsx must fetch the vehicle cards' own pictures (warmVehicleQuoteArt), not a list of its own");
  check(!/new Image\(/.test(showcase), "QuoteResultShowcase.tsx builds its own pictures to fetch again: that is how the wrong four files came to be downloaded");
  const art = code("src/components/vehicle-quote-art.tsx");
  check(/const \[cardSource\] = vehicleQuoteArtSources\(vehicle, src, size\);/.test(art) && /srcSet=\{cardSource\.srcSet\}/.test(art) && /sizes=\{quoteArtDesktopSizes\(size\)\}/.test(art), "the vehicle card must take its picture sources from src/lib/vehicle-art-sources.ts, the list the fetch reads");
  check(!/\bpriority\b/.test(art), "vehicle-quote-art.tsx marks a picture `priority` again: that preloads the plain fallback file, which no current browser shows");
  check(/desktopVehicleSources\(vehicle, sizes\)/.test(code("src/components/DesktopVehicleSources.tsx")), "DesktopVehicleSources.tsx must take its sources from src/lib/vehicle-art-sources.ts");

  const vehicles: Array<[VehicleArtId, string]> = [
    ["saloon", "/images/vehicles/quote-saloon.webp"],
    ["estate", "/images/vehicles/quote-estate.webp"],
    ["executive", "/images/vehicles/quote-business-class.webp"],
    ["minibus", "/images/vehicles/quote-minibus.webp"],
  ];
  for (const [vehicle, src] of vehicles) {
    check(new RegExp(`"${src}"`).test(showcase), `QuoteResultShowcase.tsx no longer names ${src}`);
    for (const size of ["option", "result"] as const) {
      const sources = vehicleQuoteArtSources(vehicle, src, size);
      check(sources.length === 3 && sources[0].media === "(max-width: 1199px)" && sources[0].type === "image/webp" && sources[1].type === "image/avif" && sources[2].type === "image/webp", `${vehicle} ${size}: expected the phone and tablet picture first, then desktop AVIF and WebP`);
      for (const source of sources) {
        for (const candidate of source.srcSet.split(", ")) {
          const file = candidate.split(" ")[0];
          check(existsSync(join(root, "public", file)), `${vehicle} ${size}: public${file} does not exist`);
        }
      }
    }
  }

  // The fetch builds each picture off the page with the card's sources, in order, and no fallback file.
  type Fake = { tag: string; children: Fake[]; lastChild?: Fake; appendChild(child: Fake): Fake } & Record<string, unknown>;
  const fakePage = (chooses: boolean) => {
    const element = (tag: string): Fake => ({
      tag,
      children: [],
      appendChild(child: Fake) {
        this.children.push(child);
        this.lastChild = child;
        // A browser that chooses a source off the page reports it on the <img>; one that does not leaves it empty.
        if (this.tag === "picture" && child.tag === "img") child.currentSrc = chooses ? "/chosen.webp" : "";
        return child;
      },
      setAttribute(name: string, value: string) { this[`attr:${name}`] = value; },
    });
    const body = element("body");
    return { body, createElement: element };
  };
  const scope = globalThis as { document?: unknown };
  const before = scope.document;
  const warmWith = (chooses: boolean) => {
    const page = fakePage(chooses);
    scope.document = page;
    try {
      return { page, pictures: warmVehicleQuoteArt([{ vehicle: "saloon", src: vehicles[0][1], size: "option" }]) as unknown as Fake[] };
    } finally {
      scope.document = before;
    }
  };
  const offPage = warmWith(true);
  const intoPage = warmWith(false);
  const expected = vehicleQuoteArtSources("saloon", vehicles[0][1], "option");
  const built = offPage.pictures[0]?.children ?? [];
  check(offPage.pictures.length === 1 && offPage.pictures[0].tag === "picture" && built.map((el) => el.tag).join() === "source,source,source,img", "warmVehicleQuoteArt must build one <picture> with the card's three sources and an <img>");
  expected.forEach((source, index) => {
    const el = built[index];
    check(el && el.media === source.media && el.type === source.type && el.sizes === source.sizes && el.srcset === source.srcSet, `warmVehicleQuoteArt: source ${index + 1} differs from the card's`);
  });
  const image = built[3];
  check(image && image.src === undefined && image.fetchPriority === "low", "warmVehicleQuoteArt must fetch at low priority and never the plain fallback file (no src on its <img>)");
  // A moment later: nothing is added to the page when the browser chose a source off it; otherwise the
  // pictures go into the page inside one hidden holder.
  laterChecks.push(new Promise<void>((resolve) => setTimeout(() => {
    check(offPage.page.body.children.length === 0, "warmVehicleQuoteArt added to the page although the browser had already chosen a source");
    const holder = intoPage.page.body.children[0];
    check(intoPage.page.body.children.length === 1 && holder.tag === "div" && holder.hidden === true && holder["attr:aria-hidden"] === "true" && holder.children[0] === intoPage.pictures[0],
      "warmVehicleQuoteArt must move pictures no source was chosen for into one hidden holder in the page");
    resolve();
  }, 400)));
}

// 3. Header logo.
{
  const header = code("src/components/Header.tsx");
  check(!/<Logo className="quote-header-logo[^>]*\bpriority\b/.test(header), "Header.tsx preloads the compact logo again; the stylesheet hides it on phones, tablets and desktop");
  check(/<link rel="preload" as="image" href=\{withBasePath\("\/logo-wide\.svg"\)\}/.test(header), "Header.tsx no longer preloads the wide logo");
  check(existsSync(join(root, "public/logo-wide.svg")), "public/logo-wide.svg does not exist");
  check(/\.quote-header-logo-wide\s*\{[^}]*url\("\/logo-wide\.svg"\)/.test(read("src/app/globals.css")), "globals.css no longer draws the header logo from /logo-wide.svg, so the header preloads the wrong file");
}

// 4. Italic Cormorant: only where it is used.
{
  const layout = code("src/app/layout.tsx");
  const cormorant = /Cormorant_Garamond\(\{[\s\S]*?\}\)/.exec(layout)?.[0] ?? "";
  check(/style: \["normal"\]/.test(cormorant), "the root layout loads the italic Cormorant face again, which preloads it on every page");
  const businessClass = code("src/app/business-class/page.tsx");
  check(/Cormorant_Garamond\(\{[\s\S]*?style: \["italic"\][\s\S]*?\}\)/.test(businessClass) && /cormorantItalic\.variable/.test(businessClass), "the Business Class page no longer loads its italic Cormorant face");
  // Anything else that sets display type in italic needs the italic face too, or the browser fakes one.
  for (const path of sources) {
    if (path.startsWith("src/app/business-class/") || path === "src/app/layout.tsx") continue;
    const text = code(path);
    const usesItalic = path.endsWith(".css") ? /font-style:\s*italic/.test(text) : /className=(?:"[^"]*|\{`[^`]*)\bitalic\b/.test(text);
    if (usesItalic && /font-display|--font-display|--font-cormorant/.test(text)) {
      failures.push(`${path} sets italic type alongside the Cormorant display font: load the italic face on that page (as src/app/business-class/page.tsx does)`);
    }
  }
}

// 5. QR code library: loaded on demand.
for (const path of sources) {
  if (/from ["']qrcode["']/.test(code(path))) failures.push(`${path} imports "qrcode" up front: use import("qrcode") where the code is drawn`);
}

// 6. Booking API connection.
check(/preconnect\(apiOrigin, \{ crossOrigin: "anonymous" \}\)/.test(code("src/app/layout.tsx")), "the root layout no longer opens the booking API connection early");

// Built site, when there is one: the homepage's own HTML.
const built = join(root, "out", "index.html");
if (existsSync(built)) {
  const html = readFileSync(built, "utf8");
  const links = html.match(/<link\b[^>]*>/g) ?? [];
  const preloads = links.filter((l) => /rel="preload"/.test(l));
  const heroPreload = preloads.find((l) => l.includes(`href="${HOMEPAGE_FRAMED_PHOTO_PRELOAD.href}"`));
  check(heroPreload && heroPreload.includes(`media="${HOMEPAGE_FRAMED_PHOTO_PRELOAD.media}"`) && /fetchpriority="high"/i.test(heroPreload), "built homepage: the phone hero preload (with media and high priority) is missing");
  check(preloads.filter((l) => l.includes("/images/hero/")).length === 1, "built homepage: more than one hero picture is preloaded");
  check(!preloads.some((l) => /\/images\/vehicles\//.test(l)), "built homepage: a vehicle photo is preloaded from the HTML");
  const eagerVehicle = (html.match(/<img\b[^>]*\/images\/vehicles\/[^>]*>/g) ?? []).filter((img) => !/loading="lazy"/.test(img));
  check(eagerVehicle.length === 0, `built homepage: ${eagerVehicle.length} vehicle photo(s) download with the page instead of on approach`);
  check(!preloads.some((l) => /logo-header\.webp/.test(l)), "built homepage: the hidden compact logo is preloaded");
  check(preloads.some((l) => /href="\/logo-wide\.svg"/.test(l)), "built homepage: the wide logo is not preloaded");
  const fonts = preloads.filter((l) => /as="font"/.test(l));
  check(fonts.length === 2, `built homepage: ${fonts.length} fonts are preloaded; expected 2 (Manrope and upright Cormorant)`);
  console.log("Built homepage checked as well (out/index.html).");
}

// The result is printed only after the delayed parts above have run (independent review of #1324, 25 Dec 2026:
// "passed" used to be printed before they could fail).
void Promise.all(laterChecks).then(() => {
  if (failures.length) {
    console.error("Homepage loading check failed:\n");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log("Homepage loading checks passed.");
});
