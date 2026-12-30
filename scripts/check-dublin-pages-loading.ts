/**
 * Belfast to Dublin Airport and Dublin Airport to Belfast: what the two pages download (owner, 25 Dec 2026).
 *
 * 1. They show the home page's hero: its corner picture on phones and tablets, its photo on desktops.
 * 2. Each device fetches one hero picture: the desktop photo starts at the width where the corner picture
 *    stops, and there is no second photo lower down.
 * 3. No link on them fetches another page ahead of a tap. Every other page keeps the normal behaviour.
 *
 * Reads source files; when a built site is present (out/) it reads the two pages' HTML as well.
 * Run: npm run test:safe -- scripts/check-dublin-pages-loading.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLandingIdentity } from "../src/lib/landing-identity";
import { isLightLoadingPath } from "../src/lib/light-loading-pages";
import { HOMEPAGE_DESKTOP_HERO } from "../src/lib/homepage-desktop-hero";
import { AIRPORTS_FRAMED_PHOTO_PRELOAD } from "../src/lib/homepage-hero-preload";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const SLUGS = ["belfast-to-dublin-airport", "dublin-airport-to-belfast"];

for (const slug of SLUGS) {
  const identity = getLandingIdentity(slug);
  assert.equal(identity?.homepageHero, true, `${slug}: uses the home page's hero`);
  assert.equal(identity?.heroBackground, HOMEPAGE_DESKTOP_HERO, `${slug}: desktop photo`);
  assert.equal(identity?.design3HeroImageUrl, undefined, `${slug}: no picture of its own as well`);
  assert.ok(identity?.photoCaption, `${slug}: the caption's words stay on the page`);
  for (const path of [`/transfers/${slug}`, `/transfers/${slug}/`]) assert.equal(isLightLoadingPath(path), true, path);
}
for (const path of ["/", "", null, undefined, "/transfers/", "/transfers/dublin-to-belfast/", "/airports/dublin/"]) {
  assert.equal(isLightLoadingPath(path), false, `${path} keeps the normal behaviour`);
}

const page = read("src/app/transfers/[slug]/page.tsx");
assert.match(page, /homepageHero \? \{ desktopRoomy: true, heroBackgroundFrom: 1200 \} : \{\}/);
assert.match(read("src/app/mobile-home-mockup.css"), /@media \(min-width: 768px\) and \(max-width: 1199\.98px\)[\s\S]{0,1400}mobile-belfast-dublin-airports-dusk/, "the corner picture still stops at 1200px");

// Everything on these pages that links to another page goes through PageLink.
assert.match(read("src/components/PageLink.tsx"), /prefetch=\{isLightLoadingPath\(pathname\) \? false : prefetch\}/);
for (const path of ["src/app/transfers/[slug]/page.tsx", ...["Header", "Footer", "SiteNavLink", "QuoteNavLink", "LandingBreadcrumbs", "EmergeDiscoveryPromo", "DeviceBookingCta", "BookingTermsConsent", "CookieConsent", "QuoteAssistant"].map((name) => `src/components/${name}.tsx`)]) {
  assert.match(read(path), /import Link from "@\/components\/PageLink"/, `${path} must link through PageLink`);
}
assert.match(read("src/components/HeroSlideshow.tsx"), /journeyLinks\.map\(\(link\) => \(\s*<PageLink /);

for (const slug of SLUGS) {
  const file = join(root, "out/transfers", slug, "index.html");
  if (!existsSync(file)) continue;
  const html = readFileSync(file, "utf8").replace(/<script\b[\s\S]*?<\/script>/g, "");
  assert.ok(html.includes(`${HOMEPAGE_DESKTOP_HERO.baseName}-1280.avif`), `${slug}: desktop photo in the page`);
  assert.doesNotMatch(html, /<img\b[^>]*\/images\/hero\//, `${slug}: no hero photo that every device fetches`);
  const sources = html.match(/<source\b[^>]*\/images\/hero\/[^>]*>/g) ?? [];
  assert.ok(sources.length > 0 && sources.every((tag) => tag.includes('media="(min-width: 1200px)"')), `${slug}: hero photo on desktops only`);
  const preloads = (html.match(/<link\b[^>]*rel="preload"[^>]*>/g) ?? []).filter((tag) => tag.includes("/images/hero/"));
  assert.equal(preloads.length, 1, `${slug}: one hero preload`);
  assert.ok(preloads[0].includes(AIRPORTS_FRAMED_PHOTO_PRELOAD.href) && preloads[0].includes(AIRPORTS_FRAMED_PHOTO_PRELOAD.media));
  console.log(`OK  built page checked: ${slug}`);
}
console.log("Dublin pages loading checks passed.");
