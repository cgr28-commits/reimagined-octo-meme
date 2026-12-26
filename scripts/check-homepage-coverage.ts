/**
 * Homepage "Areas We Cover": Northern Ireland and Republic of Ireland lists (owner, 25 Dec 2026).
 * Run: npx tsx scripts/check-homepage-coverage.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AREAS } from "../src/lib/data";
import {
  COVERAGE_DESCRIPTION,
  COVERAGE_HEADING,
  COVERAGE_ROI_NOTE,
  COVERAGE_TOTAL,
  NI_COVERAGE,
  ROI_COVERAGE,
} from "../src/lib/homepage-coverage";

const ni = NI_COVERAGE.map((item) => item.name);
const roi = ROI_COVERAGE.map((item) => item.name);
const all = [...ni, ...roi];

for (const area of AREAS) assert.ok(ni.includes(area), `existing area dropped: ${area}`);
for (const town of ["Ballycastle", "Craigavon", "Dungannon"]) assert.ok(ni.includes(town), town);
assert.equal(AREAS.length, 30, "AREAS feeds the quote engine: homepage towns must not be added to it");
assert.deepEqual(roi, [
  "Ashbourne", "Athlone", "Balbriggan", "Cavan", "Cork", "Donegal Town", "Drogheda", "Dublin", "Dundalk",
  "Galway", "Kells", "Kilkenny", "Letterkenny", "Limerick", "Malahide", "Monaghan", "Navan", "Sligo", "Swords",
  "Waterford",
]);
for (const list of [ni, roi]) {
  assert.deepEqual(list, [...list].sort((a, b) => a.localeCompare(b, "en-GB")), "alphabetical");
}
assert.equal(new Set(all.map((name) => name.toLowerCase())).size, all.length, "no duplicates");
assert.equal(COVERAGE_TOTAL, all.length);
console.log(`OK  ${ni.length} Northern Ireland + ${roi.length} Republic of Ireland = ${COVERAGE_TOTAL}, A to Z, no duplicates`);

const sitemap = readFileSync("public/sitemap.xml", "utf8");
for (const item of NI_COVERAGE) assert.ok(item.href, `${item.name} needs its landing page link`);
for (const item of [...NI_COVERAGE, ...ROI_COVERAGE]) {
  if (item.href) {
    assert.ok(sitemap.includes(`<loc>https://www.myairporttaxini.co.uk${item.href}</loc>`), `${item.href} is not canonical`);
  }
}
console.log("OK  every link is a canonical page in the sitemap");

const section = readFileSync("src/components/AreasSection.tsx", "utf8");
assert.match(section, /\{COVERAGE_TOTAL\}/);
assert.doesNotMatch(section, /\d+\+/);
assert.equal(COVERAGE_HEADING, "Airport Transfers Across Northern Ireland & Ireland");
assert.match(COVERAGE_DESCRIPTION, /cross-border journeys to and from the Republic of Ireland/);
assert.match(COVERAGE_ROI_NOTE, /start or finish in Northern Ireland/);
console.log("OK  counted total, heading and cross-border wording");
