/**
 * Return-offer price breakdown reads correctly for the customer (owner request, 19 Dec 2026).
 *
 * The 5% return offer applies to the fare before any Evening / Night / Weekend surcharge, and
 * customers never see that surcharge (it is folded into the journey fare line). So:
 *  - the saving line must not print a percentage (it would not be 5% of the line shown);
 *  - the struck-through "was" price must be the amount payable plus the saving, so it is
 *    never lower than the price paid (it previously left out airport services);
 *  - the rows shown still add up to the amount payable. Prices are unchanged.
 * Run: npx tsx scripts/check-return-offer-breakdown-display.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  composeWebsiteFareBreakdown,
  customerFacingFareBreakdown,
} from "../shared/website-fare-breakdown";

// A Sunday airport pickup: £63 base fare, £9 weekend surcharge, £4 airport services, 5% return offer.
const raw = composeWebsiteFareBreakdown({
  journeyFareBeforeAirportAccessGbp: 72,
  nightWeekendSurchargeGbp: 9,
  airportAccessChargeGbp: 4,
  returnJourney: false,
  returnOfferDiscountRate: 0.05,
} as Parameters<typeof composeWebsiteFareBreakdown>[0]);
const shown = customerFacingFareBreakdown(raw);

assert.equal(raw.returnOfferSavingGbp, 3.15, "5% applies to the £63 fare before the surcharge (unchanged rule)");
assert.equal(raw.finalAmountPayableGbp, 73, "amount payable unchanged");

const wasGbp = shown.finalAmountPayableGbp + shown.totalPromotionalSavingGbp;
assert.ok(wasGbp > shown.finalAmountPayableGbp, "the struck 'was' price is above the price paid");
assert.equal(Math.round(wasGbp * 100), 7615);

// Rows the customer sees: journey fare − saving + airport services = amount payable.
const rows = shown.journeyFareBeforePromotionsGbp - shown.returnOfferSavingGbp + shown.airportAccessChargeGbp;
assert.equal(Math.round(rows * 100), Math.round(shown.finalAmountPayableGbp * 100), "rows add up");
assert.equal(shown.nightWeekendSurchargeGbp, 0, "no surcharge row is shown");

const trust = readFileSync("src/components/QuoteFareTrust.tsx", "utf8");
assert.match(trust, /<dt>Loyalty offer saving<\/dt>/, "breakdown row has no percentage");
assert.doesNotMatch(trust, /Return journey saving \(\{breakdown\.returnOfferDiscountPercentLabel\}\)/);
assert.match(trust, /formatGbpFare\(finalPayableGbp \+ breakdown\.totalPromotionalSavingGbp\)/, "'was' price includes every charge and extra");
assert.match(trust, /<span className="text-sm font-semibold text-white">\s*\{formatGbpFare\(finalPayableGbp\)\}/, "header 'now' price matches Amount payable, extras included");
assert.match(trust, /const finalPayableGbp = breakdown\.finalAmountPayableGbp \+ extrasGbp;/);
assert.doesNotMatch(trust, /\{breakdown\.returnOfferDiscountPercentLabel\} RETURN JOURNEY SAVING/);

for (const file of ["shared/website-promo-pricing.ts", "workers/addresses/shared/website-promo-pricing.ts"]) {
  const text = readFileSync(file, "utf8");
  assert.match(text, /label: "Loyalty offer saving",/, `${file}: email row label`);
  assert.doesNotMatch(text, /(?:Return journey|Loyalty offer) saving 5%/);
}
assert.doesNotMatch(readFileSync("src/components/QuoteCard.tsx", "utf8"), /Return saving \(\$\{fare\.returnOfferDiscountPercentLabel\}\)/);

// The return page's desktop colour rules must leave the navy fare panel and breakdown pop-up alone.
const css = readFileSync("src/app/book/return-book.css", "utf8");
assert.match(css, /\[data-quote-result-card\], \[data-quote-breakdown-panel\]\) \*\)/, "desktop text rule skips navy panels");
assert.equal((css.match(/:not\(:is\(\[data-quote-result-card\], \[data-quote-breakdown-panel\]\) \*\)/g) ?? []).length, 2, "label and green rules skip navy panels");

assert.match(css, /\[data-quote-breakdown-panel\] :is\(dt, dd, p, span, li, h2, h3, h4, div\) \{\s*color: rgba\(255, 255, 255, 0\.88\)/, "breakdown pop-up text is light on navy");

console.log("Return-offer breakdown display checks passed.");
