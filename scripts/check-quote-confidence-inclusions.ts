/**
 * "Book with confidence" journey inclusions and placement (owner, 19 Dec 2026).
 * Wording only: terminal pick-up / drop-off (Belfast, owner switch on), Business Class Meet & Greet,
 * Dublin parking and tolls. Phones show the benefits straight under the selected vehicle.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { listQuoteAirportVisits, quoteConfidenceInclusionLines, quoteWaitingLines } from "../shared/quote-confidence-inclusions";

let checks = 0;
function check(label: string, fn: () => void) {
  try {
    fn();
    checks++;
    console.log(`OK  ${label}`);
  } catch (error) {
    console.error(`FAIL ${label}`);
    throw error;
  }
}

const base = { belfastTerminalAlwaysIncluded: true, executive: false, requestOnly: false, tollsGbp: 0 };
const texts = (input: Parameters<typeof quoteConfidenceInclusionLines>[0]) =>
  quoteConfidenceInclusionLines(input).map((line) => line.text);

check("drop-off at Belfast International uses drop-off wording", () => {
  const visits = listQuoteAirportVisits({ airportCode: "BFS", fromAirport: false });
  assert.deepEqual(texts({ ...base, visits }), [
    "Dropped off at the closest permitted point to the Belfast International terminal, included in your price",
  ]);
});

check("pick-up at Belfast City uses pick-up wording", () => {
  const visits = listQuoteAirportVisits({ airportCode: "BHD", fromAirport: true });
  assert.deepEqual(texts({ ...base, visits }), [
    "Picked up at the closest permitted point to the Belfast City Airport terminal, included in your price",
  ]);
});

check("return to the airport mentions drop-off and pick-up once", () => {
  const visits = listQuoteAirportVisits({ airportCode: "BFS", fromAirport: false, returnJourney: true });
  assert.deepEqual(texts({ ...base, visits }), [
    "Drop-off and pick-up at the closest permitted point to the Belfast International terminal, included in your price",
  ]);
});

check("switch off: no Belfast terminal claim", () => {
  const visits = listQuoteAirportVisits({ airportCode: "BFS", fromAirport: true, returnJourney: true });
  assert.deepEqual(texts({ ...base, belfastTerminalAlwaysIncluded: false, visits }), []);
});

check("Business Class pickup says Meet & Greet, not the terminal pickup point", () => {
  const visits = listQuoteAirportVisits({ airportCode: "BFS", fromAirport: true });
  assert.deepEqual(texts({ ...base, executive: true, visits }), [
    "Meet & Greet in Arrivals at Belfast International, included with Business Class",
  ]);
  assert.deepEqual(texts({ ...base, executive: true, belfastTerminalAlwaysIncluded: false, visits }), [
    "Meet & Greet in Arrivals at Belfast International, included with Business Class",
  ]);
});

check("Dublin Airport pick-up: tolls and parking", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: true });
  assert.deepEqual(texts({ ...base, tollsGbp: 6, visits }), [
    "Picked up at the closest permitted point to your Dublin Airport terminal; met in Arrivals",
    "Road tolls and Dublin Airport pick-up parking, all included in your price",
  ]);
});

check("Dublin Airport drop-off: tolls, no drop-off charge", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: false });
  assert.deepEqual(texts({ ...base, tollsGbp: 3, visits }), [
    "Dropped off at the closest permitted point to your Dublin Airport terminal",
    "Road tolls and Dublin Airport drop-off included in your price",
  ]);
});

check("Dublin return: both directions and one line with tolls and parking", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: false, returnJourney: true });
  assert.deepEqual(texts({ ...base, tollsGbp: 6, visits }), [
    "Picked up at the closest permitted point to your Dublin Airport terminal; met in Arrivals",
    "Dropped off at the closest permitted point to your Dublin Airport terminal",
    "Road tolls and Dublin Airport pick-up parking, all included in your price",
  ]);
});

check("Dublin Airport pick-up: tolls line even when the quote has no separate tolls figure", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: true });
  assert.deepEqual(texts({ ...base, tollsGbp: 0, visits }), [
    "Picked up at the closest permitted point to your Dublin Airport terminal; met in Arrivals",
    "Road tolls and Dublin Airport pick-up parking, all included in your price",
  ]);
});

check("cross-border address journey with tolls", () => {
  assert.deepEqual(texts({ ...base, tollsGbp: 3, visits: [] }), ["Cross-border road tolls included in your price"]);
});

check("ordinary NI journey: nothing added", () => {
  assert.deepEqual(texts({ ...base, visits: [] }), []);
});

check("Derry is not described", () => {
  const visits = listQuoteAirportVisits({ airportCode: "LDY", fromAirport: true });
  assert.deepEqual(texts({ ...base, visits }), []);
});

check("airport to airport: Belfast pick-up and Dublin drop-off", () => {
  const visits = listQuoteAirportVisits({ isAirportToAirport: true, pickupAirportCode: "BFS", dropoffAirportCode: "DUB" });
  assert.deepEqual(texts({ ...base, tollsGbp: 3, visits }), [
    "Picked up at the closest permitted point to the Belfast International terminal, included in your price",
    "Dropped off at the closest permitted point to your Dublin Airport terminal",
    "Road tolls and Dublin Airport drop-off included in your price",
  ]);
});

check("Dublin Business Class return preserves Meet & Greet and departure", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: true, returnJourney: true });
  assert.deepEqual(texts({ ...base, executive: true, belfastTerminalAlwaysIncluded: false, visits }), [
    "Meet & Greet in Arrivals at Dublin Airport, included with Business Class",
    "Dropped off at the closest permitted point to your Dublin Airport terminal",
    "Road tolls and Dublin Airport pick-up parking, all included in your price",
  ]);
});

check("Dublin to Belfast airport return: each direction once, Belfast switch respected", () => {
  const visits = listQuoteAirportVisits({ isAirportToAirport: true, pickupAirportCode: "DUB", dropoffAirportCode: "BHD", returnJourney: true });
  const lines = texts({ ...base, belfastTerminalAlwaysIncluded: false, visits });
  assert.deepEqual(lines, [
    "Picked up at the closest permitted point to your Dublin Airport terminal; met in Arrivals",
    "Dropped off at the closest permitted point to your Dublin Airport terminal",
    "Road tolls and Dublin Airport pick-up parking, all included in your price",
  ]);
  const withBelfast = texts({ ...base, visits });
  assert.equal(new Set(withBelfast).size, withBelfast.length);
  assert.equal(withBelfast.length, 4);
});

check("reassurance wording appears once in responsive shared quote list", () => {
  const categories = readFileSync("src/components/QuoteVehicleCategories.tsx", "utf8");
  assert.equal(categories.split("Driver contact details provided, normally 24 hours before pickup.").length, 2);
  assert.equal(categories.split("Complimentary Wi-Fi and phone charging in selected vehicles.").length, 2);
  assert.ok(categories.indexOf("data-vehicle-confidence-driver-contact") < categories.indexOf("data-vehicle-confidence-driver-updates"));
});

check("request-only vehicle: no inclusion lines", () => {
  const visits = listQuoteAirportVisits({ airportCode: "DUB", fromAirport: true });
  assert.deepEqual(texts({ ...base, requestOnly: true, tollsGbp: 6, visits }), []);
});

check("benefits sit under the vehicle list", () => {
  const categories = readFileSync("src/components/QuoteVehicleCategories.tsx", "utf8");
  // #1454: under the whole list, so every vehicle can be compared before choosing and nothing moves on a choice.
  assert.match(categories, /const benefitsBelow = benefitsUnderSelected;/);
  assert.ok(categories.indexOf("data-vehicle-selected-benefits") > categories.indexOf("data-vehicle-luggage-note"));
  assert.match(categories, /\{benefitsBelow \? null : confidenceBox\}/);
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.match(card, /const benefitsUnderSelected = presentation === "homepage" && \(\(design2Home && mobileDesign3\) \|\| desktopWide\);/);
  const css = readFileSync("src/app/mobile-quote-results-compact.css", "utf8");
  assert.match(css, /\[data-vehicle-selected-benefits\]/);
  assert.ok(css.indexOf("[data-vehicle-selected-benefits]") > css.indexOf("@media (max-width: 1199.98px)"));
});

const waiting = (input: Parameters<typeof listQuoteAirportVisits>[0]) =>
  quoteWaitingLines({
    visits: listQuoteAirportVisits(input),
    returnJourney: Boolean(input.returnJourney),
    isAirportToAirport: Boolean(input.isAirportToAirport),
  }).map((line) => line.text);

check("waiting: address pick-up to the airport is 10 minutes", () => {
  assert.deepEqual(waiting({ airportCode: "BFS", fromAirport: false }), ["10 minutes’ complimentary waiting at pickup"]);
});

check("waiting: airport pick-up is up to 60 minutes from landing", () => {
  assert.deepEqual(waiting({ airportCode: "DUB", fromAirport: true }), [
    "Up to 60 minutes’ free waiting from your flight’s landing time",
  ]);
});

check("waiting: return with both kinds of pick-up names each", () => {
  assert.deepEqual(waiting({ airportCode: "BHD", fromAirport: false, returnJourney: true }), [
    "Up to 60 minutes’ free waiting from your flight’s landing time on your airport pick-up",
    "10 minutes’ complimentary waiting on your other pick-up",
  ]);
});

check("waiting: ordinary journey is 10 minutes", () => {
  assert.deepEqual(waiting({}), ["10 minutes’ complimentary waiting at pickup"]);
});

check("waiting: airport to airport is a flight pick-up", () => {
  assert.deepEqual(waiting({ isAirportToAirport: true, pickupAirportCode: "BFS", dropoffAirportCode: "DUB" }), [
    "Up to 60 minutes’ free waiting from your flight’s landing time",
  ]);
});

check("phones: no separate included list, no second free-cancellation line in the demand box", () => {
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.match(card, /\{design2Home && !mobileDesign3 \? renderD3IncludedList\(\) : null\}/);
  assert.match(card, /renderSeasonalBookingMessage\(\{ hideFreeCancellation: true \}\)/);
  assert.doesNotMatch(card, /benefitsBefore=/);
  const seasonal = readFileSync("src/components/SeasonalBookingMessage.tsx", "utf8");
  assert.match(seasonal, /hideFreeCancellation \? null :/);
  assert.match(seasonal, /if \(hideFreeCancellation && !hasStatus && !view.bookEarly && !view.note\) return null;/);
});

check("inclusion and waiting lines only when the benefits sit under the vehicle (homepage: phones, tablets, desktop)", () => {
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.match(card, /confidenceInclusions=\{benefitsUnderSelected \? quoteConfidenceInclusionLines/);
  assert.match(card, /confidenceWaiting=\{benefitsUnderSelected \? quoteWaitingLines/);
});

check("hand-priced and enquiry-only journeys claim nothing in the green box", () => {
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.match(card, /requestOnly: isVehiclePersonalQuote \|\| Boolean\(appliedPersonalQuote\) \|\| isManualQuoteJourney \|\|\s+pricingConfirmationRequired \|\| isEnquiryOnly,/);
});

check("desktop price panel drops the waiting time and cancellation when they are in Book with confidence", () => {
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.match(card, /if \(requestOnly && desktopWide\) return null;/);
  assert.match(card, /\{desktopWide \? null : \(/);
  const css = readFileSync("src/app/desktop-home-premium.css", "utf8");
  assert.match(css, /\[data-vehicle-selected-benefits\]/);
});

console.log(`\n${checks} checks passed`);
