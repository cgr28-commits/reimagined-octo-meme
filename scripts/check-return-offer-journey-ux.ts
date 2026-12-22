/**
 * 5% loyalty offer page: the customer chooses any airport journey (owner brief, 21 Dec 2026). It replaced the
 * offer that locked them to their original journey reversed. The whole flow, discount and single use run
 * through the Worker in scripts/check-loyalty-offer.ts; this covers the page.
 * Run: npm run check:return-offer-journey-ux
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReturnOfferPublicSnapshot } from "../shared/return-offer";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const check = (name: string, fn: () => void) => {
  fn();
  console.log(`ok - ${name}`);
};
const card = read("src/components/QuoteCard.tsx");
const progressive = read("src/components/QuoteProgressiveRoute.tsx");
const page = read("src/app/book/ReturnOfferBookClient.tsx");

check("1. The journey is the customer's to choose: nothing is locked or filled in from the old booking", () => {
  for (const source of [card, progressive, page, read("src/components/HomepageQuoteFields.tsx")]) {
    assert.doesNotMatch(source, /lockReturnOfferJourney|lockedAddresses|selectedPlaceFromReturnOffer/);
  }
  assert.doesNotMatch(page, /initialPickupPlace|initialDropoffPlace|initialAirportCode/);
  assert.match(page, /returnOfferToken=\{token\}/);
});

check("2. The link gives out no address, airport or contact detail", () => {
  const snapshot = buildReturnOfferPublicSnapshot({ expiresAt: "2027-12-21T12:00:00.000Z" } as never);
  assert.deepEqual(Object.keys(snapshot).sort(), ["discountPercentLabel", "expiresAt"]);
  assert.doesNotMatch(page, /searchParams\.get\(["'](pickup|address)/);
});

check("3. Address suggestions and the airport choices are the normal ones", () => {
  assert.match(progressive, /Which airport\?/);
  assert.match(progressive, /onAirportSelect\(airport\.code\)/);
  assert.match(card, /selectedAirportCode=\{intentAirportCode\}/);
  assert.match(card, /airportCode: effectiveAirportCode/);
});

check("4. One journey only: outbound and return together keep their own separate 5%", () => {
  assert.match(card, /returnOfferToken \|\| presentation === "homepage" \? "one-way" : null/);
  assert.match(card, /oneWayOnly=\{Boolean\(returnOfferToken\)\}/);
  assert.match(page, /Booking outbound and return together\?/);
  assert.match(progressive, />\s*Return\s*</, "the normal quote still offers a return");
});

check("5. The customer is told the 5% applies itself, once, until when, and only with an airport", () => {
  assert.match(card, /Your exclusive 5% discount/);
  assert.match(card, /Applied automatically to any one airport transfer\./);
  assert.match(card, /data-loyalty-needs-airport/);
  assert.match(page, /One use only/);
  assert.match(page, /can’t be combined with other discounts/);
});

check("6. The fare calculation is unchanged: 5% of the journey fare, never of airport charges", () => {
  const a = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 62, airportFixedCostsGbp: 9, airportAccessChargeGbp: 5, returnOfferDiscountRate: 0.05 });
  assert.equal(a.returnOfferSavingGbp, 3.1);
  assert.equal(a.journeyFareBeforePromotionsGbp, 62);
  assert.equal(a.finalAmountPayableGbp, 73);
  const b = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 40, airportFixedCostsGbp: 8, airportAccessChargeGbp: 5, returnOfferDiscountRate: 0.05 });
  assert.equal(b.returnOfferSavingGbp, 2);
  assert.equal(b.airportFixedCostsGbp, 8);
  assert.equal(b.airportAccessChargeGbp, 5);
  assert.equal(b.finalAmountPayableGbp, 51);
});

console.log("\nLoyalty offer page checks passed.");
