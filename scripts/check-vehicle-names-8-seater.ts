/**
 * Vehicle names, the 8-Seater Minibus and its starting prices (owner, 29–30 Dec 2026, #1395).
 * Run: npm run test:safe -- scripts/check-vehicle-names-8-seater.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defaultOwnerPricingSettings, publicMaxPassengers, publicVehicleRequiresPersonalQuote, toPublicOwnerPricingConfig, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { isValidCapacityPassengerCount, isValidPublicPassengerCount, publicPassengerOptions } from "../shared/passenger-limits";
import { EIGHT_SEATER_STARTING_PRICE_GBP, requestStartingPrices } from "../shared/request-starting-prices";
import { customerFacingVehicleName, vehicleCustomerLabel } from "../shared/vehicle-display";
import { voiceVehicleSentence } from "../shared/voice-quote";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE, selectVehicleForParty, vehicleFitsParty, vehicleShortLabel } from "../src/lib/vehicle-selection";
import { EVENT_REQUEST_MAX_PASSENGERS } from "../src/lib/bespoke-public";
import { standardFareTestDate } from "./lib/standard-fare-date";

const NAMES: Array<[string, string]> = [
  [SALOON_VEHICLE, "Saloon (Sedan)"],
  [ESTATE_VEHICLE, "Estate (Station Wagon)"],
  [EXECUTIVE_VEHICLE, "Business Class (Executive Sedan)"],
  [MINIBUS_VEHICLE, "8-Seater Minibus (Minivan)"],
];
for (const [stored, name] of NAMES) {
  for (const label of [vehicleCustomerLabel, customerFacingVehicleName, vehicleShortLabel]) {
    assert.equal(label(stored), name);
    assert.equal(label(name), name, "a name read back in gives the same vehicle");
  }
}
// Existing bookings, payments and webhooks rely on these. They are not customer wording.
assert.deepEqual(NAMES.map(([stored]) => stored), ["Standard Saloon (1–4 passengers)", "Estate Car (1–4 passengers)", "Executive Saloon (1–4 passengers)", "Minibus (5–7 passengers)"]);
assert.equal(voiceVehicleSentence("8-Seater Minibus (Minivan)", 0), voiceVehicleSentence(MINIBUS_VEHICLE, 0));
console.log("OK  four names, one source, stored identifiers unchanged");

for (const [passengers, saloon, business, minibus] of [[1, true, true, true], [4, true, false, true], [5, false, false, true], [7, false, false, true], [8, false, false, true], [9, false, false, false]] as const) {
  assert.equal(vehicleFitsParty(SALOON_VEHICLE, passengers, 0), saloon, `Saloon ${passengers}`);
  assert.equal(vehicleFitsParty(ESTATE_VEHICLE, passengers, 4), saloon, `Estate ${passengers}`);
  assert.equal(vehicleFitsParty(EXECUTIVE_VEHICLE, passengers, 2), business, `Business Class ${passengers}`);
  assert.equal(vehicleFitsParty(MINIBUS_VEHICLE, passengers, 0), minibus, `Minibus ${passengers}`);
  assert.equal(isValidPublicPassengerCount(passengers, true), passengers <= 8);
  assert.equal(isValidPublicPassengerCount(passengers, false), passengers <= 4);
  assert.equal(isValidCapacityPassengerCount(passengers), passengers <= 8);
}
assert.equal(selectVehicleForParty(8, 0), MINIBUS_VEHICLE);
assert.equal(publicMaxPassengers(true), 8);
assert.equal(publicMaxPassengers(false), 4);
assert.deepEqual(publicPassengerOptions(true), [1, 2, 3, 4, 5, 6, 7, 8]);
assert.equal(EVENT_REQUEST_MAX_PASSENGERS, 8);
console.log("OK  up to 8 in the minibus, 9 refused, car limits unchanged");

const defaults = defaultOwnerPricingSettings();
const settings = (requestQuote: boolean): OwnerPricingSettings => ({ ...defaults, version: 2, minibus: { publicEnabled: true, requestQuote, multiplier: 1.25 }, executive: { ...defaults.executive, requestQuote: true, minimumFareGbp: 75 } });
for (const passengers of [5, 7, 8]) assert.equal(publicVehicleRequiresPersonalQuote(MINIBUS_VEHICLE, settings(true), false, 10, passengers), true);
for (const [passengers, request] of [[5, false], [7, false], [8, true]] as const) {
  assert.equal(publicVehicleRequiresPersonalQuote(MINIBUS_VEHICLE, settings(false), false, 10, passengers), request, `instant mode, ${passengers}`);
}
assert.equal(publicVehicleRequiresPersonalQuote(MINIBUS_VEHICLE, settings(false), true, 10, 8), false, "a price the owner sets himself is not blocked");
for (const file of ["workers/addresses/src/index.ts", "workers/addresses/src/quote-handlers.ts", "src/components/QuoteCard.tsx"]) {
  for (const call of readFileSync(file, "utf8").match(/publicVehicleRequiresPersonalQuote\([^;{]*?\)(?=[;) ])/g) ?? []) assert.match(call, /passengers/i, `${file} passes the party size`);
}
console.log("OK  a party of 8 is always a request, on the website and in the Worker");

const quote = (passengers: number, vehicleType: string) => calculateAuthoritativeWebsiteQuote({
  airportCode: "BFS", fromAirport: false, pickupAddress: "Belfast City Hall, Belfast BT1 5GS", dropoffAddress: "Belfast International Airport", returnJourney: false,
  outboundDate: standardFareTestDate(), outboundTime: "10:30", passengers, suitcases: 0, vehicleType, routeMetrics: { distanceKm: 25.8, durationMinutes: 25 }, pricing: settings(false), ownerMode: true, maxPassengers: 9,
} as never);
const seven = quote(7, MINIBUS_VEHICLE), eight = quote(8, MINIBUS_VEHICLE), nine = quote(9, MINIBUS_VEHICLE);
assert.ok(seven.ok && eight.ok && seven.amount === eight.amount, "the eighth seat does not change the fare calculation");
assert.equal(nine.ok, false);
console.log("OK  fares unchanged");

const pricing = toPublicOwnerPricingConfig(settings(true));
assert.deepEqual(requestStartingPrices(pricing, 45), { executive: 75, minibus: 70 });
assert.equal(EIGHT_SEATER_STARTING_PRICE_GBP, 70);
assert.equal(requestStartingPrices({ ...pricing, executive: { ...pricing.executive, minimumFareGbp: 82 } }, 45).executive, 82, "follows the dashboard");
assert.deepEqual(requestStartingPrices(pricing, 70), { executive: 75, minibus: null }, "never at or below the Saloon fare beside it");
assert.deepEqual(requestStartingPrices(pricing, 240), { executive: null, minibus: null }, "not on a Dublin journey");
assert.deepEqual(requestStartingPrices({ ...pricing, version: 1 }, 45), { executive: null, minibus: null }, "never the built-in defaults");
assert.deepEqual(requestStartingPrices(pricing, null), { executive: null, minibus: null });
console.log("OK  starting prices: Business Class from the dashboard, 8-seater £70, hidden where they would mislead");

const files = execFileSync("git", ["ls-files", "src", "shared"], { encoding: "utf8" }).split("\n").filter((f) => /\.tsx?$/.test(f));
const old: string[] = [];
for (const file of files) readFileSync(file, "utf8").split("\n").forEach((line, i) => {
  if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
  const text = line.replace(/7-seater-airport-transfers-belfast|airport-7-seater|data-seven-seater|["/]seven-seater["-]/g, "").replace(/\\b\(\?:7\|seven.*$/, "");
  if (/\b(?:7|seven)[- ]seat(?:er)?/i.test(text) || /\b(?:up to|1–|to) ?(?:7|seven) passengers/i.test(text)) old.push(`${file}:${i + 1}`);
});
assert.deepEqual(old, [], "no 7-seater wording left");
console.log("OK  no 7-seater wording left");

// Owner, 1 Jan 2027 (#1454): no vehicle card shows a price, before or after a choice. A starting price belongs to the chosen
// request-only vehicle and is shown only beside its request button, compared with the ordinary Saloon fare.
const card = readFileSync("src/components/QuoteVehicleCategories.tsx", "utf8");
assert.match(card, /data-vehicle-name-bracket className="whitespace-nowrap"/, "the bracketed part of a name stays on one line");
assert.doesNotMatch(card, /£|desktopPrices|desktopRequestPrices|data-vehicle-desktop-price|From \{/, "no price written into a vehicle card");
// Owner, 2 Jan 2027 (#1482): the chosen Saloon or Estate card repeats the summary's own total. No other card, and not before a choice.
assert.match(card, /isSelected && selectedTotal && !confirmLuggage && !requestQuoteVehicles\.includes\(option\.vehicle\) &&\s+\(option\.vehicle === SALOON_VEHICLE \|\| option\.vehicle === ESTATE_VEHICLE\)/, "only on the chosen Saloon or Estate");
const quoteScreen = readFileSync("src/components/QuoteCard.tsx", "utf8");
assert.match(quoteScreen, /function chosenRequestStartingPrice[\s\S]{0,300}if \(!vehicleChosen \|\| !vehicleIsRequestOnly\(quoteVehicle\) \|\| luggageToConfirm \|\| appliedPersonalQuote \|\| !publicPricingLoaded/, "only once that vehicle is chosen");
assert.match(quoteScreen, /Math\.max\(saloonByDistance, returnJourney \? 0 : knownSaloonFareGbp\(\) \?\? 0\)/, "compared with the ordinary Saloon fare, not a claimed offer price");
assert.match(quoteScreen, /Not chosen yet \(indicative price for \$\{/, "the owner's report never says a price was shown");
console.log("OK  no price on a card except the chosen Saloon or Estate; a starting price only for the chosen request-only vehicle");
