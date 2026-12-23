/**
 * Homepage hero heading + supporting copy for Google Ads visitors.
 * Run: npx tsx scripts/check-homepage-hero-copy.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WHY_CHOOSE_US } from "../src/lib/data";

const root = path.resolve(import.meta.dirname, "..");
const hero = fs.readFileSync(path.join(root, "src/components/HeroSlideshow.tsx"), "utf8");
const benefits = fs.readFileSync(path.join(root, "src/components/HeroBenefitsRow.tsx"), "utf8");
const header = fs.readFileSync(path.join(root, "src/components/Header.tsx"), "utf8");
const logo = fs.readFileSync(path.join(root, "src/components/Logo.tsx"), "utf8");
const why = fs.readFileSync(path.join(root, "src/lib/data.ts"), "utf8");

// Since PR #1218 (20 Dec 2026) the green "Airport Transfers" sits inside the white heading span.
assert.match(
  hero,
  /<span className="text-white">Belfast &amp; Dublin <span data-hero-green className="text-emerald">Airport Transfers<\/span><\/span>\{" "\}/,
  "homepage heading must keep Belfast & Dublin in white and Airport Transfers in green",
);
assert.doesNotMatch(
  hero,
  /Pre-Booked 24\/7/,
  "hero must not use Pre-Booked 24/7 in the main message",
);
assert.doesNotMatch(
  hero,
  /<h1[\s\S]*?>[\s\S]*24\/7/,
  "H1 must not include 24/7",
);
// Owner request: on desktop the green line stays on one line. Mobile still wraps naturally.
assert.doesNotMatch(
  hero,
  /(?<!md:)whitespace-nowrap/,
  "H1 should wrap naturally on mobile",
);
// Since PR #1218 the one-line desktop heading comes from the roomy desktop block in globals.css
// (1200px+, homepage hero before a price is shown), not from a Tailwind class on the span.
{
  const css = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8");
  assert.match(
    css,
    /section\.homepage-hero\[data-desktop-roomy\]:not\(:has\(\[data-quote-results\], \[data-checkout-aside\]\)\) #homepage-booking-intro > h1 \{[^}]*white-space: nowrap !important;/,
    "desktop green heading stays on one line",
  );
}
assert.match(hero, /text-balance/, "H1 should use text-balance for clean wraps");
assert.doesNotMatch(
  hero,
  /<h1[\s\S]*?>[\s\S]*My Airport Taxi NI/,
  "homepage H1 should no longer be the brand name",
);
assert.doesNotMatch(hero, /Private airport transfers/, "hero has no eyebrow line above the H1");
assert.doesNotMatch(
  hero,
  /section-eyebrow[\s\S]{0,240}taxi/i,
  "hero eyebrow must not say Taxi",
);
// The owner-approved homepage intro (PR #1294, 21 Dec 2026) on phones and desktop.
assert.match(
  hero,
  /Pre\-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland\./,
  "homepage supporting copy must keep the approved private-transfer intro",
);
// Since PR #1218 the homepage photo is the default when a page passes no heroBackground.
assert.match(hero, /baseName=\{heroBackground\?\.baseName \?\? "belfast-international-homepage"\}/);
assert.match(hero, /widths=\{heroBackground\?\.widths \?\? \[960, 1280\]\}/);
assert.doesNotMatch(hero, /baseName="belfast-international"(?!-homepage)/);
assert.doesNotMatch(hero, /belfast-international-arrivals-2025/);
assert.match(
  hero,
  // Nothing else is rendered in the H1 after the heading (only the fragment and branch close).
  /<h1[\s\S]*?>[\s\S]*Belfast &amp; Dublin <span data-hero-green[^>]*>Airport Transfers<\/span><\/span>\{" "\}\s*<\/>\s*\)\}\s*<\/h1>/,
  "homepage H1 must read Belfast & Dublin Airport Transfers",
);
assert.match(hero, /HeroBenefitsRow/, "compact benefits row must sit by the quote panel");
assert.match(benefits, /Pre-booked driver/);
assert.match(benefits, /Fixed price/);
assert.match(benefits, /Flight monitoring/);
assert.match(benefits, /Airport waiting included/);
assert.doesNotMatch(hero, /A driver reserved for your journey/);

assert.doesNotMatch(
  hero,
  /on-demand|on demand|taxi rank|immediate taxi/i,
  "homepage hero should not imply an on-demand taxi service",
);

assert.match(header, /<Logo /);
assert.match(header, /Book online 24\/7 across Northern Ireland/);
assert.doesNotMatch(header, /24\/7 airport transfers/);
assert.match(logo, /alt="My Airport Taxi NI"/);

assert.match(why, /A driver reserved for your journey/);
assert.match(why, /Your confirmed transfer has a driver and pickup time allocated in advance/);
assert.match(why, /Book online 24\/7/);
assert.doesNotMatch(why, /24\/7, 365 days a year/);
assert.doesNotMatch(why, /Your specific driver is guaranteed|exact vehicle is permanently assigned/);

const reserved = WHY_CHOOSE_US.find((item) => item.title === "A driver reserved for your journey");
assert.ok(reserved, "Why Choose Us must include reserved-driver card");
assert.match(reserved!.description, /travel-day updates/i);
assert.match(reserved!.description, /email you when your driver is on the way/);

// Longer line: keep wrap-safe constraints on mobile + desktop
assert.match(hero, /max-w-xl/);
assert.match(hero, /min-w-0/);
assert.match(hero, /overflow-x-clip/);

console.log("OK  homepage H1 includes pre-booked airport taxi transfers");
console.log("OK  no hero eyebrow; description names the three airports");
console.log("OK  compact benefits sit by the quote panel");
console.log("OK  Why Choose Us reserved-driver card retains travel-day updates");
console.log("OK  header 24/7 refers to online booking only");
console.log("OK  wrap-safe max-width + overflow guards present");
console.log("\nAll homepage hero copy checks passed.");
