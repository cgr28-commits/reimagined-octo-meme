/**
 * Belfast ⇄ Dublin route pages: the structure agreed for the 26 Dec 2026 release (owner exception to the
 * SEO stability freeze, recorded in AGENTS.md). Titles, meta descriptions and H1s did not change, and this
 * check holds them. It also guards the footer links, the one-direction wording and the comparison content.
 * Reads source only, so it needs no build. Run: npx tsx scripts/check-dublin-route-structure.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DUBLIN_CITY_TRANSFER_PAGE, DUBLIN_CITY_TRANSFER_PATH } from "../src/lib/dublin-city-transfer-content";
import { DUBLIN_FOOTER_LINKS, DUBLIN_JOURNEY_LINKS } from "../src/lib/dublin-journey-links";
import { DUBLIN_TO_BELFAST_PAGE, DUBLIN_TO_BELFAST_PATH } from "../src/lib/dublin-to-belfast-content";
import { getTransferRoutePage } from "../src/lib/location-pages";

function read(rel: string) {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

/** Sentences of five words or more, lower-cased, for "is this said twice?" comparisons. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim())
    .filter((s) => s.split(" ").length >= 5);
}

const toAirport = getTransferRoutePage("belfast-to-dublin-airport");
const fromAirport = getTransferRoutePage("dublin-airport-to-belfast");
assert.ok(toAirport && fromAirport, "both Belfast ⇄ Dublin Airport pages exist");
const toCity = DUBLIN_CITY_TRANSFER_PAGE;
const fromCity = DUBLIN_TO_BELFAST_PAGE;

const routeTemplate = read("src/app/transfers/[slug]/page.tsx");
const cityTemplate = read("src/components/DublinCityTransferLanding.tsx");
const footer = read("src/components/Footer.tsx");

console.log("=== Titles, meta descriptions and H1s are unchanged ===");
{
  assert.equal(toAirport.title, "Belfast to Dublin Airport Taxi & Transfer – Fixed Price");
  assert.equal(toAirport.h1, "Belfast to Dublin Airport Taxi & Private Transfer");
  assert.equal(
    toAirport.metaDescription,
    "Pre-booked taxi transfer from your Belfast door to Dublin Airport in around two hours. Fixed price, M1 tolls included. Business Class available.",
  );
  assert.equal(fromAirport.title, "Dublin Airport to Belfast Taxi & Transfer – Met in Arrivals");
  assert.equal(fromAirport.h1, "Dublin Airport to Belfast Taxi & Private Transfer");
  assert.equal(
    fromAirport.metaDescription,
    "Yes, you can pre-book a taxi from Dublin Airport to Belfast. We meet you in Arrivals and track your flight. Fixed-price private transfer, tolls included.",
  );
  assert.equal(toCity.title, "Belfast to Dublin Taxi & Private Transfer – Door to Door");
  assert.equal(toCity.h1, "Belfast to Dublin City Taxi");
  assert.equal(
    toCity.description,
    "Pre-booked taxi transfer from Belfast to Dublin city, door to door to your hotel, home or office. Fixed price agreed before you pay. Returns available.",
  );
  assert.equal(fromCity.title, "Dublin to Belfast Taxi & Private Transfer – Door to Door");
  assert.equal(fromCity.h1, "Dublin to Belfast Taxi");
  assert.equal(
    fromCity.description,
    "Pre-booked taxi transfer from Dublin city to Belfast, collected from your hotel, home or office and driven door to door. Fixed price before you pay.",
  );
  console.log("OK  four pages keep their title, meta description and H1");
}

console.log("\n=== Footer links every page to the four pages ===");
{
  const expected = [
    "/transfers/belfast-to-dublin-airport/",
    "/transfers/dublin-airport-to-belfast/",
    DUBLIN_CITY_TRANSFER_PATH,
    DUBLIN_TO_BELFAST_PATH,
  ];
  assert.deepEqual(DUBLIN_FOOTER_LINKS.map((link) => link.href), expected);
  assert.deepEqual(
    DUBLIN_FOOTER_LINKS.map((link) => link.label),
    ["Belfast to Dublin Airport", "Dublin Airport to Belfast", "Belfast to Dublin city", "Dublin city to Belfast"],
  );
  assert.match(footer, /data-footer-dublin-routes/);
  assert.match(footer, /DUBLIN_FOOTER_LINKS\.map/);
  // Each page still offers its two sibling journeys under the quote introduction.
  for (const slug of ["belfast-to-dublin-airport", "dublin-airport-to-belfast", "belfast-to-dublin-city", "dublin-to-belfast"]) {
    assert.equal(DUBLIN_JOURNEY_LINKS[slug]?.length, 2, `${slug} keeps two journey links`);
  }
  console.log("OK  one plain link to each page, named for its journey");
}

console.log("\n=== Each page reads one way ===");
{
  // Arrivals page: advice about the landing, and its closing links lead to the Dublin city → Belfast page.
  assert.match(routeTemplate, /isFromAirport \? \(\s*\/\/ An arrivals page[\s\S]*?Landing late at night or early in the morning\?/);
  assert.match(routeTemplate, /Starting from a Dublin city address rather than the airport\? See\{" "\}\s*<Link href="\/transfers\/dublin-to-belfast\/"/);
  assert.match(routeTemplate, /flight arrival time, passengers and suitcases in the quote box for your exact price/);
  // Business Class note: Meet & Greet is described as an airport collection benefit on both pages.
  assert.match(routeTemplate, /Meet & Greet with a name board is for airport collections/);
  assert.match(routeTemplate, /with Meet & Greet and a name board when we collect you from Dublin Airport/);

  // Belfast → Dublin city page: no longer presented as both directions.
  assert.equal(toCity.eyebrow, "Belfast → Dublin city · Private taxi");
  assert.match(toCity.intro, /^Travel from Belfast to Dublin city /);
  assert.doesNotMatch(toCity.intro, /collect you in Dublin/);
  assert.ok(!toCity.heroHighlights.some((item) => /either direction/i.test(item)), "no 'either direction' highlight");
  assert.match(toCity.dublinToBelfastText, /has its own page/);
  assert.match(cityTemplate, /!fromDublin && path === DUBLIN_CITY_TRANSFER_PATH[\s\S]*?href=\{DUBLIN_TO_BELFAST_PATH\}/);
  assert.equal(fromCity.eyebrow, "Dublin city → Belfast · Private taxi");
  console.log("OK  arrivals wording on the arrivals page; Belfast → Dublin city points the other journey to its own page");
}

console.log("\n=== Private transfer, coach or train ===");
{
  assert.match(routeTemplate, /data-route-comparison/);
  const comparisons = [toAirport.comparison, fromAirport.comparison];
  for (const comparison of comparisons) {
    assert.ok(comparison, "both airport pages carry the comparison");
    assert.deepEqual(comparison.options.map((option) => option.name), ["Coach", "Train", "Private transfer"]);
    const text = [comparison.title, ...comparison.options.map((option) => option.text)].join(" ");
    // Facts only: no fares, no operator or service names, no round-the-clock promise.
    assert.doesNotMatch(text, /[£€$]\s?\d|\d\s?(?:euro|pounds?)\b/i, "no fares in the comparison");
    assert.doesNotMatch(text, /aircoach|dublin express|translink|bus [eé]ireann|goldline|ulsterbus|enterprise|irish rail|iarnr[oó]d/i, "no operator names");
    assert.doesNotMatch(text, /24\s?\/\s?7|24 hours/i);
    assert.match(text, /whole vehicle/);
    assert.match(text, /M1 tolls/);
    // Owner's choice after Dot's review (26 Dec 2026): say how each is priced (per person, or for the whole
    // vehicle) and make no claim about which costs more or less.
    assert.match(text, /per person/, "the comparison says a coach is priced per person");
    assert.doesNotMatch(text, /cheap|costs? (?:more|less)|less expensive|more expensive|save money/i, "no claim about which is cheaper");
  }
  assert.equal(toAirport.comparison!.title, "Private transfer, coach or train to Dublin Airport?");
  assert.equal(fromAirport.comparison!.title, "Private transfer, coach or train from Dublin Airport?");
  // Complimentary waiting is an airport collection benefit, so only the arrivals page mentions it here.
  assert.match(fromAirport.comparison!.options[2].text, /up to 60 minutes' free waiting/);
  assert.doesNotMatch(toAirport.comparison!.options.map((option) => option.text).join(" "), /waiting/);
  // Written for each direction: no sentence is repeated between the two pages' comparisons.
  const a = new Set(sentences(toAirport.comparison!.options.map((option) => option.text).join(" ")));
  const repeated = sentences(fromAirport.comparison!.options.map((option) => option.text).join(" ")).filter((s) => a.has(s));
  assert.deepEqual(repeated, [], "comparison sentences are not repeated across the two airport pages");
  // Only these two route pages have one.
  assert.equal(getTransferRoutePage("newry-to-dublin-airport")?.comparison, undefined);

  const faqs = [
    toAirport.faqs?.find((faq) => faq.question === "How is a private transfer to Dublin Airport different from the coach?"),
    fromAirport.faqs?.find((faq) => faq.question === "How is a private transfer from Dublin Airport different from the coach?"),
    fromCity.faqs.find((faq) => faq.question === "How is a private transfer different from the coach or train?"),
  ];
  for (const faq of faqs) {
    assert.ok(faq, "comparison question present");
    assert.match(faq.answer, /your own vehicle and driver/);
    assert.match(faq.answer, /individual seats/);
  }
  assert.equal(new Set(faqs.map((faq) => faq!.answer)).size, 3, "each page answers in its own words");
  assert.match(faqs[1]!.answer, /meeting you in Arrivals/);
  assert.match(faqs[0]!.answer, /collecting you from your Belfast address/);
  assert.match(faqs[2]!.answer, /collecting you from your Dublin address/);
  console.log("OK  comparison on both airport pages, one comparison question on three pages, each in its own words");
}

console.log("\n=== Dublin Airport collections are met in Arrivals ===");
{
  // Owner, Oct 2026, confirmed 27 Dec 2026: every Dublin Airport passenger is met in Arrivals. The booking
  // emails already say so (shared/airport-pickup-reminder.ts). Two website passages said otherwise and were
  // corrected in the same release, on Dot's decision. Every other airport keeps the agreed pickup point.
  const dublinSentence =
    "At Dublin Airport, Saloon, Estate and 8-Seater passengers are met by their driver in Arrivals at Terminal 1 or Terminal 2.";
  const otherAirportsSentence = "Saloon, Estate and 8-Seater pickups use the agreed airport pickup point.";
  assert.ok(routeTemplate.includes(dublinSentence), "the route pages' vehicles paragraph has the Dublin Airport sentence");
  assert.ok(routeTemplate.includes(otherAirportsSentence), "every other airport keeps its sentence");
  assert.match(
    routeTemplate,
    /page\.airport\.code === "DUB"\s*\?\s*"At Dublin Airport, Saloon, Estate and 8-Seater passengers are met by their driver in Arrivals[^"]*"\s*:\s*"Saloon, Estate and 8-Seater pickups use the agreed airport pickup point\."/,
    "the sentence is chosen by airport: Dublin in Arrivals, otherwise the agreed pickup point",
  );
  // Only the paid Meet & Greet (and Business Class) adds the name board: the standard sentence must not promise one.
  assert.doesNotMatch(dublinSentence, /name board/i);

  const airportGuide = read("src/app/airports/[slug]/page.tsx");
  assert.match(airportGuide, /After collecting your luggage, wait\s+in Arrivals at Terminal 1 or Terminal 2, where your driver meets you\./);
  assert.match(airportGuide, /not at the public taxi rank, so do not go there\./, "the guide still warns against the public taxi rank");
  assert.doesNotMatch(airportGuide, /meeting point confirmed by your driver/);
  console.log("OK  Dublin Airport route pages and the Dublin Airport guide say Arrivals; other airports unchanged");
}

console.log("\nAll Belfast ⇄ Dublin route structure checks passed.");
