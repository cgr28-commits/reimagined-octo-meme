/**
 * White quote pages (#1391, owner's go-ahead of 29 Dec 2026): the other pages with the quote tool wear the home
 * page's white page and navy card. Looks only.
 *
 *   1. src/app/white-quote-pages.css: every rule excludes the home page, applies to the first quote step only, sits
 *      in the brand-override layer with !important, and holds no text, no prices and no picture but the airports
 *      photograph its three pages already own.
 *   2. The pages: each template that shows the shared hero sets the hook and loads both stylesheets. Tours, golf,
 *      request-only event forms, Business Class, checkout and owner pages do not.
 *   3. Place names: marking them never changes a word of a heading or introduction.
 *   4. Built site, when present: which pages carry the hook; each has one H1; a photograph only where the page had one.
 *
 * What the browsers draw: scripts/check-white-quote-pages-browser.mjs.
 * Run: npm run test:safe -- scripts/check-white-quote-pages.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { headingNameGroups, headingNameTail, headingOpensWithLongName, joinKeepParts, namesCounty, placeNameGroups, splitKeepGroups } from "../src/lib/keep-together";

const root = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const SHEET = "src/app/white-quote-pages.css";
const HOOK = "main[data-white-quote]:not([data-home-white])";
const FIRST_STEP = ":not(:has([data-quote-results], [data-checkout-aside]))";

/** Splits at commas that are not inside brackets. */
function splitSelectors(text: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const letter of text) {
    if (letter === "(" || letter === "[") depth++;
    if (letter === ")" || letter === "]") depth--;
    if (letter === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += letter;
  }
  return parts.map((part) => part.trim());
}

console.log("=== 1. The stylesheet ===");
{
  const css = read(SHEET).replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim().replace(/\s+/g, " "), body: m[2].trim() }));
  assert.ok(rules.length > 25, `rules read: ${rules.length}`);
  for (const { selector, body } of rules) {
    const variableOnly = /^(--[\w-]+:[^;]+;\s*)+$/.test(body);
    for (const one of splitSelectors(selector)) {
      assert.ok(variableOnly ? /main[.\w-]*\[data-white-quote\]:not\(\[data-home-white\]\)/.test(one) : one.includes(HOOK), `never the home page: ${one.slice(0, 120)}`);
      if (!variableOnly) assert.ok(one.includes(FIRST_STEP), `first quote step only: ${one.slice(0, 160)}`);
      if (/#quote >/.test(one) && one.startsWith("[data-mobile-d3]")) assert.ok(one.includes('[data-d2="journey"]'), `card rule limited to the journey stage: ${one.slice(-90)}`);
    }
    for (const declaration of body.split(/;(?![^(]*\))/).map((d) => d.trim()).filter(Boolean)) {
      assert.match(declaration, /!important$/, `carries !important, or it loses in this layer: ${declaration}`);
      if (declaration.startsWith("content")) assert.equal(declaration, "content: none !important", "no words added by the stylesheet");
    }
  }
  const outside = css.replace(/@layer brand-override \{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g, "").replace(/@media[^{]*\{\s*\}/g, "").trim();
  assert.equal(outside, "", `everything is in the brand-override layer: "${outside.slice(0, 80)}"`);
  const pictures = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(pictures.length > 0 && pictures.every((file) => file.startsWith("/images/hero/optimized/desktop-belfast-dublin-airports-dusk-960.")), `no other picture is named here: ${pictures.join(", ")}`);
  console.log(`OK  ${rules.length} rules: never the home page, first step only, no added words or pictures`);
}

/** The pages with starting prices over the home page's framed picture (owner, 30 and 31 Dec 2026). */
const AIRPORT_PRICE_PAGES = [
  "/airports/belfast-international/", "/airports/belfast-city/", "/airports/dublin/", "/airports/city-of-derry/",
  "/transfers/belfast-to-belfast-international/", "/transfers/belfast-to-belfast-city/", "/transfers/belfast-to-dublin-airport/", "/transfers/belfast-to-city-of-derry/",
  "/transfers/dublin-airport-to-belfast/", "/transfers/dublin-to-belfast/", "/transfers/belfast-to-dublin-city/",
];

/** The two airport hubs show the same framed picture (owner, 31 Dec 2026, #1436). */
const AIRPORT_HUBS = ["/airports/", "/airport-transfers-northern-ireland/"];

console.log("\n=== 2. The pages ===");
const TEMPLATES = [
  "src/app/airport-transfers-northern-ireland/page.tsx",
  "src/app/airports/[slug]/page.tsx",
  "src/app/airports/page.tsx",
  "src/app/belfast-cruise-terminal-transfers/page.tsx",
  "src/app/belfast-grand-central-station-taxi/page.tsx",
  "src/app/events/page.tsx",
  "src/app/locations/[slug]/page.tsx",
  "src/app/locations/page.tsx",
  "src/app/long-distance-transfers/page.tsx",
  "src/app/transfers/[slug]/page.tsx",
  "src/components/CorkTransferLanding.tsx",
  "src/components/DerryTransferLanding.tsx",
  "src/components/DublinCityTransferLanding.tsx",
  "src/components/VitoGroupLanding.tsx",
];
/** Not a public page: the Add a stop preview (#1462) draws the quote card as those pages do. Previews only, never live. */
const PREVIEW = "src/components/AddAStopPreviewClient.tsx";
{
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".tsx") && /data-white-quote=/.test(read(rel))) found.push(rel);
    }
  };
  walk("src");
  assert.deepEqual(found.sort(), [...TEMPLATES, "src/app/page.tsx", PREVIEW].sort(), "the hook is on the home page and these templates, nowhere else");
  assert.match(read(PREVIEW), /hostnameIsPricingPreview\(window\.location\.hostname\)/, "the preview shows nothing on the live website");
  for (const file of TEMPLATES) {
    const text = read(file);
    assert.match(text, /<HeroSlideshow\b/, `${file}: shows the shared hero and quote tool`);
    assert.ok(/import "[./a-z]*home-white-canvas\.css";\nimport "[./a-z]*white-quote-pages\.css";/.test(text), `${file}: loads both stylesheets, the shared one first`);
  }
  assert.match(read("src/app/events/page.tsx"), /data-white-quote=\{FORMS \? undefined : ""\}/, "the events page's request-only form keeps its own design");
  assert.match(read("src/components/HeroSlideshow.tsx"), /data-page-photo=\{homepageQuickPicks \? undefined : airportsPhoto \? "airports" : design3TownHero \? "own" : heroBackground \? "picture" : undefined\}/, "a frame only for a page with a photograph of its own");
  console.log(`OK  ${TEMPLATES.length} templates carry the hook`);
}

console.log("\n=== 3. Place names ===");
{
  for (const text of [
    "Bangor to Belfast International Airport Taxi",
    "George Best Belfast City Airport Taxi",
    "Door-to-door airport taxis from Newry to Belfast International, Belfast City and Dublin Airport. Fixed price before you pay.",
    "Belfast City Airport to Belfast Taxi",
    "Northern Irelanders and Belfast Cityside",
    "",
  ]) {
    for (const groups of [placeNameGroups(text), headingNameGroups(text)]) assert.equal(joinKeepParts(splitKeepGroups(text, groups)), text, `the words are unchanged: "${text}"`);
  }
  assert.deepEqual(placeNameGroups("to Belfast International, Belfast City and Dublin Airport."), ["Belfast International,", "Belfast City", "Dublin Airport."]);
  assert.deepEqual(headingNameGroups("Bangor to Belfast International Airport Taxi"), ["Belfast International"], "too long for a phone's line: all but its last word");
  assert.deepEqual(headingNameGroups("Bangor to Belfast City Airport Taxi"), ["Belfast City Airport"]);
  assert.deepEqual(headingNameTail("Belfast International Airport"), { word: "Airport", on: "all" }, "a long name's last word can take the navy of the next line");
  assert.deepEqual(headingNameTail("Long-Distance Transfers"), { word: "Transfers", on: "phone" });
  for (const short of ["Belfast City Airport", "Dublin Airport", "Armagh", "Northern Ireland"]) assert.equal(headingNameTail(short), null, `${short} stays green on one line`);
  assert.ok(headingOpensWithLongName("Belfast International Airport Taxi & Transfers", "Belfast International Airport"), "the airport's own page keeps the whole name on a line");
  assert.ok(!headingOpensWithLongName("Belfast International Airport Taxi", "Belfast International Airport"), "a route page never leaves Taxi alone");
  assert.deepEqual(headingNameGroups("Newcastle, Co. Down to Dublin Airport Taxi"), ["Newcastle, Co. Down", "Dublin Airport"], "the county stays with its town");
  assert.ok(namesCounty("Bangor, Co. Down") && !namesCounty("Bangor"), "a town with its county opens a heading on its own line");
  assert.deepEqual(placeNameGroups("Northern Irelanders and Belfast Cityside"), [], "whole words only");
  console.log("OK  marking place names never changes a word");
}

console.log("\n=== 4. Built site (when present) ===");
{
  const out = path.join(root, "out");
  if (!fs.existsSync(path.join(out, "index.html"))) console.log("--  no built site here (out/); skipped");
  else {
    const white: { url: string; html: string }[] = [];
    const missed: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "_next") walk(full);
        } else if (entry.name === "index.html") {
          const html = fs.readFileSync(full, "utf8");
          const url = `/${path.relative(out, dir)}/`.replace("//", "/");
          if (/<main[^>]*\sdata-white-quote/.test(html)) white.push({ url, html });
          else if (/<section[^>]*class="[^"]*homepage-hero/.test(html)) missed.push(url);
        }
      }
    };
    walk(out);
    assert.ok(white.length >= 150, `white quote pages built: ${white.length}`);
    // Business Class keeps its own premium design (#1391, point 2).
    assert.deepEqual(missed, ["/transfers/business-class-dublin-airport/"], "no other page with the shared hero is left in the old design");
    for (const { url } of white) assert.doesNotMatch(url, /^\/(golf|tours|private-tours|business-class|owner|driver|admin|pay|book|checkout|contact)/, `${url} keeps its own design`);
    for (const { url, html } of white) {
      assert.equal(html.match(/<h1\b/g)?.length, 1, `${url}: one H1`);
      assert.equal(/<main[^>]*\sdata-home-white/.test(html), url === "/", `${url}: the home page's own hook is on the home page only`);
      const photo = /data-page-photo="(own|picture|airports)"/.exec(html)?.[1];
      if (photo === "own") assert.ok(/--design3-hero-image:/.test(html) || url === "/transfers/belfast-to-derry/", `${url}: has the photograph it frames`);
      assert.notEqual(photo, "picture", `${url}: no page shows the two-airport picture any more`);
      assert.equal(photo === "airports", [...AIRPORT_PRICE_PAGES, ...AIRPORT_HUBS].includes(url), `${url}: the home page's framed picture is for the eleven airport and Dublin pages and the two airport hubs`);
    }
    console.log(`OK  ${white.length} built pages, ${white.filter((page) => /data-page-photo=/.test(page.html)).length} with a photograph of their own`);
  }
}
console.log("\nAll white quote page checks passed.");
