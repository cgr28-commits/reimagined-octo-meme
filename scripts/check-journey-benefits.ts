/**
 * Quote benefits by journey type, and quote instructions that ask for everything the price needs
 * (owner, 17 Dec 2026): pickup, destination, travel date, time, passengers and suitcases.
 *
 * Run: npx tsx scripts/check-journey-benefits.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DUBLIN_JOURNEY_LINKS } from "../src/lib/dublin-journey-links";
import { JOURNEY_BENEFITS, JOURNEY_BENEFIT_TEXT, journeyBenefitTypeFor } from "../src/lib/journey-benefits";
import { AIRPORT_PAGES, TRANSFER_ROUTE_PAGES } from "../src/lib/location-pages";

const root = path.resolve(import.meta.dirname, "..");

for (const [type, set] of Object.entries(JOURNEY_BENEFITS)) {
  assert.equal(new Set(set.desktop).size, 6, `${type}: six different desktop benefits`);
  assert.equal(new Set(set.compact).size, 4, `${type}: four different compact benefits`);
  assert.ok(set.compact.every((id) => set.desktop.includes(id)), `${type}: compact is part of desktop`);
  for (const id of ["fixed", "cancel", "driver", "tracking"] as const) assert.ok(set.desktop.includes(id), `${type}: ${id}`);
}
for (const type of ["airport-departure", "city", "station"] as const) {
  assert.ok(!JOURNEY_BENEFITS[type].desktop.some((id) => id === "flight" || id === "waiting"), `${type}: no airport-collection benefits`);
}
const copy = JSON.stringify(JOURNEY_BENEFIT_TEXT);
assert.doesNotMatch(copy, /whatsapp|guarantee|gps/i, "no messaging service or guaranteed tracking");
assert.match(JOURNEY_BENEFIT_TEXT.cancel.text, /at least 24 hours before pickup/);
assert.match(JOURNEY_BENEFIT_TEXT.waiting.title, /^Up to 60 mins/);
console.log("OK  six desktop and four compact benefits per journey type");

const trip = { hasPickup: true, hasDropoff: true, pickupIsAirport: false, dropoffIsAirport: false, includesStation: false, returnJourney: false };
assert.equal(journeyBenefitTypeFor({ ...trip, dropoffIsAirport: true }), "airport-departure");
assert.equal(journeyBenefitTypeFor({ ...trip, pickupIsAirport: true }), "airport-collection", "swapped");
assert.equal(journeyBenefitTypeFor({ ...trip, dropoffIsAirport: true, returnJourney: true }), "general", "the way home is an airport pickup");
assert.equal(journeyBenefitTypeFor({ ...trip, pickupIsAirport: true, dropoffIsAirport: true }), "airport-collection");
assert.equal(journeyBenefitTypeFor(trip), "city");
assert.equal(journeyBenefitTypeFor({ ...trip, includesStation: true }), "station");
assert.equal(journeyBenefitTypeFor({ ...trip, hasDropoff: false }), null, "the page's own set until a journey is chosen");
console.log("OK  benefits follow the chosen pickup and drop-off");

const asksForDateAndTime = (text: string) => /date/i.test(text) && /time/i.test(text) && /passenger/i.test(text) && /suitcase/i.test(text);
let fareFaqs = 0;
for (const page of [...AIRPORT_PAGES, ...TRANSFER_ROUTE_PAGES]) {
  for (const faq of page.faqs ?? []) {
    if (!/^How much/i.test(faq.question) || !/enter|put|type|add|use/i.test(faq.answer)) continue;
    fareFaqs += 1;
    assert.ok(asksForDateAndTime(faq.answer), `${page.slug}: "${faq.question}" must ask for date, time, passengers and suitcases`);
  }
}
assert.ok(fareFaqs > 50, "fare FAQs found");
console.log(`OK  ${fareFaqs} "How much" answers ask for date, time, passengers and suitcases`);

for (const dir of ["src/lib", "src/app", "src/components"]) {
  for (const file of fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]) {
    if (!/\.tsx?$/.test(file) || /^(owner|driver|admin)/i.test(file)) continue;
    const text = fs.readFileSync(path.join(root, dir, file), "utf8");
    assert.doesNotMatch(text, /then add your travel date and time when booking|Add dates and booking details after viewing the fare|select the pickup date and time when you continue to book/i, `${dir}/${file}`);
  }
}
console.log("OK  no page says the date and time come after the price");

const pages = Object.keys(DUBLIN_JOURNEY_LINKS);
assert.equal(pages.length, 4);
for (const [slug, links] of Object.entries(DUBLIN_JOURNEY_LINKS)) {
  assert.equal(links?.length, 2, slug);
  for (const link of links ?? []) {
    assert.notEqual(link.href, `/transfers/${slug}/`, `${slug} must not link to itself`);
    assert.ok(pages.some((p) => link.href === `/transfers/${p}/`), link.href);
  }
}
console.log("OK  the four Dublin pages link to each other near the quote introduction");
