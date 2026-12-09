import assert from "node:assert/strict";
import {
  formatCustomerPromoPricingLines,
  formatCustomerPromoPricingHtmlRows,
} from "../shared/website-promo-pricing";

// Booking MAT-1031 shape: journey fare already includes the £19.80 surcharge.
const folded = {
  originalEligibleJourneyPriceGbp: 118.8,
  nightWeekendSurchargeGbp: 19.8,
  finalAmountPayableGbp: 119,
};
// Journey fare supplied WITHOUT the surcharge folded in: rows must still add up.
const unfolded = {
  originalEligibleJourneyPriceGbp: 99,
  nightWeekendSurchargeGbp: 19.8,
  finalAmountPayableGbp: 119,
};

for (const [name, f, journey] of [
  ["folded", folded, "£119"],
  ["unfolded", unfolded, "£119"],
] as const) {
  const text = formatCustomerPromoPricingLines(f).join("\n");
  const rows = formatCustomerPromoPricingHtmlRows(f);
  const all = text + JSON.stringify(rows);
  assert.ok(!/surcharge|evening|night|weekend/i.test(all), `${name}: surcharge shown`);
  const j = rows.find((r) => r.label === "Journey fare");
  assert.equal(j?.value, journey, `${name}: journey fare should add up to amount paid`);
}
console.log("check-no-surcharge-in-confirmation: ok");
