/**
 * Desktop homepage (owner, 17 Nov 2026): no rotating boxes; more room for the heading and
 * intro; the quote tool lower and bigger. Styling only, homepage only, 1200px+ only.
 * Run: npx tsx scripts/check-homepage-desktop-roomy.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

const home = read("src/app/page.tsx");
const hero = read("src/components/HeroSlideshow.tsx");
const css = read("src/app/globals.css");

console.log("=== 1. Rotating boxes are off, on every page ===");
{
  // The same line also carries the home page's own photograph (the three-airport picture since the white home
  // page preview, #1386, 29 Dec 2026; the two-airport one of 25 Dec 2026 before that), which
  // scripts/check-homepage-desktop-hero.ts guards. Still pinned exactly: nothing else rides on it.
  assert.match(home, /<HeroSlideshow homepageQuickPicks desktopRoomy heroBackground=\{THREE_AIRPORTS_HERO\} \/>/);
  assert.doesNotMatch(home, /showRotatingCards/, "the homepage no longer asks for the rotating boxes");
  assert.match(hero, /showRotatingCards = false/, "off unless a page asks");
  const identity = read("src/lib/landing-identity.ts");
  assert.doesNotMatch(identity, /showRotatingCards: true/, "no landing page turns them on");
  console.log("OK  no page renders the rotating boxes");
}

console.log("\n=== 2. Wording is unchanged ===");
{
  assert.match(hero, /Belfast &amp; Dublin <span data-hero-green className="text-emerald">Airport Transfers<\/span>/);
  assert.doesNotMatch(hero, /Premium Private Travel/);
  assert.match(
    hero,
    /Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland\. Whether you’re travelling to the airport, attending an event or planning a longer journey, you get your own vehicle and driver at a fixed price\./,
  );
  const fields = read("src/components/HomepageQuoteFields.tsx");
  assert.match(fields, /"Get Your Fixed Price"/);
  assert.match(fields, /Get My Fixed Price →/);
  console.log("OK  heading, intro, card title and button wording untouched");
}

console.log("\n=== 3. The roomy layout is homepage-only, desktop-only, first step only ===");
{
  assert.match(hero, /data-desktop-roomy=\{desktopRoomy \? "" : undefined\}/);
  const start = css.indexOf("Desktop homepage (≥1200px), first step only (owner, 17 Nov 2026): the rotating");
  assert.ok(start > 0, "roomy block present");
  const block = css.slice(start);
  assert.match(block, /^[^{]*\*\/\s*@media \(min-width: 1200px\) \{\s*@layer base \{/, "wrapped in the 1200px+ media query");
  const scope =
    "html:root:root:root:root:root:root:root:root:not([data-mobile-d3]) main > section.homepage-hero[data-desktop-roomy]:not(:has([data-quote-results], [data-checkout-aside]))";
  const selectorLines = block
    .split("\n")
    .map((line) => line.trim())
    // Every line that opens a rule ("{") or continues a selector list (","), except the @-wrappers.
    .filter((line) => (line.includes("{") || line.endsWith(",")) && !line.startsWith("@") && !line.startsWith("/*"));
  assert.ok(selectorLines.length >= 20, `expected the roomy selectors, found ${selectorLines.length}`);
  // The one all-device rule: "Airport Transfers" in green in the homepage heading.
  const greenHeading = "html:root:root:root:root:root:root:root:root main > section.homepage-hero #homepage-booking-intro > h1 [data-hero-green] { color: #2fbf4a !important; }"; // bright green (owner, 30 Nov 2026)
  assert.ok(css.includes(greenHeading), "Airport Transfers is green on every device");
  for (const line of selectorLines.filter((l) => l !== greenHeading)) {
    assert.ok(line.startsWith(scope), `every rule must be scoped to the roomy homepage hero: ${line.slice(0, 120)}`);
  }
  // Outside this block the attribute appears only in the town/airport Design 3 hero rules
  // (PR #1218, 20 Dec 2026), and always together with [data-design3-town-hero], so those rules
  // cannot reach the homepage and this block's rules cannot reach any other page by accident.
  const before = css.slice(0, start);
  const outside = before.match(/\[data-desktop-roomy\][^\s,{]*/g) ?? [];
  assert.ok(outside.length > 0, "town/airport hero rules still found before the roomy block");
  for (const use of outside) {
    assert.ok(
      use.startsWith("[data-desktop-roomy][data-design3-town-hero]"),
      `data-desktop-roomy used outside the roomy block without [data-design3-town-hero]: ${use.slice(0, 80)}`,
    );
  }
  assert.doesNotMatch(before, /data-desktop-roomy(?!\])/, "attribute only ever used as a [data-desktop-roomy] selector");
  console.log(`OK  ${selectorLines.length} selectors, all scoped to section[data-desktop-roomy] before a price is shown`);
}

console.log("\n=== 4. Bigger quote tool ===");
{
  assert.match(css, /--roomy-field: clamp\(3\.5rem, 7\.3vh, 3\.75rem\)/, "boxes and button 56–60px tall (was 50px)");
  assert.match(css, /:not\(:has\(#quote-section-schedule\)\) #passenger-luggage-section > div:nth-child\(1\) \{ grid-column: 1 \/ span 13 !important; \}/);
  assert.match(css, /:not\(:has\(#quote-section-schedule\)\) #passenger-luggage-section > div:nth-child\(2\) \{ grid-column: 14 \/ span 13 !important; \}/);
  console.log("OK  taller boxes; passengers and suitcases line up under the address boxes when there is no date row");
}

console.log("\nAll desktop homepage (roomy) checks passed.");
