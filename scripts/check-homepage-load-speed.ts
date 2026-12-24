/**
 * Regression guard: homepage loading (23 Dec 2026).
 *
 * On a phone connection the first screen was held up by things it did not need yet. This check keeps
 * the fixes in place. It reads source files only; when a built site is present (out/index.html) it also
 * reads the homepage's HTML. Nothing here changes how a page looks.
 *
 * 1. The phone hero photo is preloaded, with the same file, type and breakpoint as its stylesheet.
 * 2. The quote result vehicle photos are not in any page's HTML: they are fetched in the browser once
 *    the customer touches a quote form or the page has finished loading. The homepage's 7-seater photo,
 *    far below the first screen, loads as it comes near.
 * 3. The header preloads the logo customers see (the wide one), not the hidden compact mark.
 * 4. The italic Cormorant face is loaded only by the one page that uses it (Business Class).
 * 5. The QR code library loads when the WhatsApp panel is opened, not with every page.
 * 6. The root layout opens the booking API connection early.
 *
 * Run: npm run test:safe -- scripts/check-homepage-load-speed.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { HOMEPAGE_PHONE_HERO_PRELOAD } from "../src/lib/homepage-hero-preload";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const failures: string[] = [];
const check = (ok: unknown, message: string) => {
  if (!ok) failures.push(message);
};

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

// 1. Phone hero photo: preloaded by the homepage, in step with its stylesheet.
{
  const css = read("src/app/mobile-home-mockup.css");
  const hero = /section\.homepage-hero\[data-desktop-roomy\][^{]*::before\s*\{[^}]*image-set\(\s*url\("([^"]+)"\)\s*type\("([^"]+)"\)/.exec(css);
  check(hero, "mobile-home-mockup.css: the phone hero ::before photo (image-set) was not found");
  if (hero) {
    check(hero[1] === HOMEPAGE_PHONE_HERO_PRELOAD.href, `the homepage preloads ${HOMEPAGE_PHONE_HERO_PRELOAD.href} but the stylesheet's first choice is ${hero[1]}`);
    check(hero[2] === HOMEPAGE_PHONE_HERO_PRELOAD.type, `the preload type is ${HOMEPAGE_PHONE_HERO_PRELOAD.type} but the stylesheet says ${hero[2]}`);
  }
  const breakpoint = /^@media\s*(\([^)]*\))\s*\{/m.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  check(breakpoint?.[1] === HOMEPAGE_PHONE_HERO_PRELOAD.media, `the preload media is ${HOMEPAGE_PHONE_HERO_PRELOAD.media} but the stylesheet's breakpoint is ${breakpoint?.[1]}`);
  check(existsSync(join(root, "public", HOMEPAGE_PHONE_HERO_PRELOAD.href)), `public${HOMEPAGE_PHONE_HERO_PRELOAD.href} does not exist`);
  const page = code("src/app/page.tsx");
  const link = /<link\b[^>]*rel="preload"[^>]*>/.exec(page.replace(/\s+/g, " "))?.[0] ?? "";
  check(link.includes('as="image"') && link.includes("HOMEPAGE_PHONE_HERO_PRELOAD.href") && link.includes("HOMEPAGE_PHONE_HERO_PRELOAD.type") && link.includes("HOMEPAGE_PHONE_HERO_PRELOAD.media"), "src/app/page.tsx no longer preloads the phone hero photo with its type and media");
  check(link.includes('fetchPriority="high"'), "the phone hero preload has lost fetchPriority=\"high\"");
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
  const heroPreload = preloads.find((l) => l.includes(`href="${HOMEPAGE_PHONE_HERO_PRELOAD.href}"`));
  check(heroPreload && heroPreload.includes(`media="${HOMEPAGE_PHONE_HERO_PRELOAD.media}"`) && /fetchpriority="high"/i.test(heroPreload), "built homepage: the phone hero preload (with media and high priority) is missing");
  check(!preloads.some((l) => /\/images\/vehicles\//.test(l)), "built homepage: a vehicle photo is preloaded from the HTML");
  const eagerVehicle = (html.match(/<img\b[^>]*\/images\/vehicles\/[^>]*>/g) ?? []).filter((img) => !/loading="lazy"/.test(img));
  check(eagerVehicle.length === 0, `built homepage: ${eagerVehicle.length} vehicle photo(s) download with the page instead of on approach`);
  check(!preloads.some((l) => /logo-header\.webp/.test(l)), "built homepage: the hidden compact logo is preloaded");
  check(preloads.some((l) => /href="\/logo-wide\.svg"/.test(l)), "built homepage: the wide logo is not preloaded");
  const fonts = preloads.filter((l) => /as="font"/.test(l));
  check(fonts.length === 2, `built homepage: ${fonts.length} fonts are preloaded; expected 2 (Manrope and upright Cormorant)`);
  console.log("Built homepage checked as well (out/index.html).");
}

if (failures.length) {
  console.error("Homepage loading check failed:\n");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log("Homepage loading checks passed.");
