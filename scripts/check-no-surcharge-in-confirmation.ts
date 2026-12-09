/**
 * Confirmation fare rows: no surcharge row, Meet & Greet shown once, rows add up to the amount paid.
 * Display only — checks never change a fare or payment amount.
 */
import assert from "node:assert/strict";
import {
  formatCustomerPromoPricingLines,
  formatCustomerPromoPricingHtmlRows,
  type WebsitePromoPricingFields,
} from "../shared/website-promo-pricing";

const money = (v: string): number => {
  const neg = /^[−-]/.test(v);
  const n = Number(v.replace(/[^0-9.]/g, ""));
  return neg ? -n : n;
};
const NOT_ADDED = new Set(["Total saved", "Amount paid"]);

function check(name: string, f: WebsitePromoPricingFields, expect: Record<string, string>) {
  const rows = formatCustomerPromoPricingHtmlRows(f);
  const text = formatCustomerPromoPricingLines(f);
  assert.deepEqual(text, rows.map((r) => `${r.label}: ${r.value}`), `${name}: text and HTML rows agree`);
  assert.ok(!/surcharge|evening|night|weekend/i.test(JSON.stringify(rows)), `${name}: surcharge shown`);
  assert.equal(rows.filter((r) => /meet/i.test(r.label)).length, (f.meetGreetFeeGbp ?? 0) > 0 ? 1 : 0, `${name}: Meet & Greet exactly once`);
  const paid = rows.find((r) => r.label === "Amount paid");
  assert.equal(money(paid!.value), f.finalAmountPayableGbp, `${name}: amount paid unchanged`);
  const sum = rows.filter((r) => !NOT_ADDED.has(r.label)).reduce((t, r) => t + money(r.value), 0);
  assert.ok(Math.abs(sum - (f.finalAmountPayableGbp ?? 0)) < 0.005, `${name}: rows add up (${sum} vs ${f.finalAmountPayableGbp})`);
  for (const [label, value] of Object.entries(expect)) {
    assert.equal(rows.find((r) => r.label === label)?.value, value, `${name}: ${label}`);
  }
}

// MAT-1031: journey fare already includes the £19.80 surcharge.
check("MAT-1031 folded", { originalEligibleJourneyPriceGbp: 118.8, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }, { "Journey fare": "£119.00" });
// Journey fare supplied without the surcharge folded in.
check("surcharge not yet folded", { originalEligibleJourneyPriceGbp: 99, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }, { "Journey fare": "£119.00" });
// Owner's case: £90 includes the £15 surcharge; £15 Meet & Greet added separately.
check("Meet & Greet separate", { originalEligibleJourneyPriceGbp: 90, nightWeekendSurchargeGbp: 15, meetGreetFeeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00", "Amount paid": "£105.00" });
// Meet & Greet already inside the airport access charge (leg model): shown once, no extra access row.
check("Meet & Greet inside access", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00" });
assert.ok(!formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }).some((r) => /airport/i.test(r.label)), "no duplicate access row");
check("Meet & Greet inside access, single access total", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, airportAccessChargeGbp: 15, finalAmountPayableGbp: 105 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00" });
// Meet & Greet inside access alongside an Express fee: only the £5 remainder is an access row.
check("Meet & Greet + Express inside access", { originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 20, finalAmountPayableGbp: 110 }, { "Journey fare": "£90.00", "Meet & Greet": "£15.00", "Airport access charge": "£5.00" });
// Airport / barrier charges and a separate Express fee, surcharge folded, Meet & Greet separate.
check("airport charges", { originalEligibleJourneyPriceGbp: 100, nightWeekendSurchargeGbp: 10, airportFixedCostsGbp: 13, airportAccessChargeGbp: 5, meetGreetFeeGbp: 15, finalAmountPayableGbp: 133 }, { "Journey fare": "£100.00", "Airport / barrier charges": "£13.00", "Airport access charge": "£5.00", "Meet & Greet": "£15.00" });
// Return journey with discounts, promo code and Meet & Greet.
check("discounts", { originalEligibleJourneyPriceGbp: 200, returnJourneySavingGbp: 10, promoCode: "MATNI-ABCD-1234", promoCodeSavingGbp: 5, nightWeekendSurchargeGbp: 10, meetGreetFeeGbp: 15, totalPromotionalSavingGbp: 15, finalAmountPayableGbp: 200 }, { "Journey fare": "£200.00", "Return Booking Discount": "−£10.00", "Total saved": "£15.00" });
check("5% return saving", { originalEligibleJourneyPriceGbp: 120, returnOfferSavingGbp: 6, nightWeekendSurchargeGbp: 12, finalAmountPayableGbp: 114 }, { "Journey fare": "£120.00" });
// Rounding: £60.50 transfer is charged £61; the £0.50 sits inside the journey fare row.
check("rounding", { originalEligibleJourneyPriceGbp: 60.5, meetGreetFeeGbp: 15, finalAmountPayableGbp: 76 }, { "Journey fare": "£61.00", "Meet & Greet": "£15.00" });
check("rounding with surcharge", { originalEligibleJourneyPriceGbp: 70.4, nightWeekendSurchargeGbp: 10.4, finalAmountPayableGbp: 70 }, { "Journey fare": "£70.00" });
// A real difference (more than rounding) is never hidden: journey fare is left as stored.
const odd = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, finalAmountPayableGbp: 130 });
assert.equal(odd.find((r) => r.label === "Journey fare")?.value, "£90.00");

console.log("check-no-surcharge-in-confirmation: ok");

// The branded confirmation the Email Centre sends: no surcharge, Meet & Greet priced once.
import { buildPaidConfirmationBrandedEmail } from "../shared/paid-confirmation-branded";
import type { PaidBookingReceipt } from "../shared/booking-notifications";
const rcpt = (extra: Record<string, unknown>) => ({
  customerName: "Alex Example", customerEmail: "alex@example.com", mobileNumber: "07700900123",
  tripLabel: "Dublin Airport → Belfast", pickupLabel: "Dublin Airport (DUB)", dropoffLabel: "12 Example Street, Belfast",
  returnJourney: false, tripDate: "2027-01-15", tripTime: "21:10", returnDate: "", returnTime: "", flightNumber: "EI154",
  passengers: 1, suitcases: 1, vehicle: "Saloon (1–4 passengers)", isAirportTrip: true, airportCode: "DUB", isFromAirport: true,
  paymentReference: "T", customerReference: "MAT-9101", ...extra,
}) as unknown as PaidBookingReceipt;
{
  const e = buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£105.00", originalEligibleJourneyPriceGbp: 90, nightWeekendSurchargeGbp: 15, meetGreetFeeGbp: 15, airportAccessOption: "meet-greet", finalAmountPayableGbp: 105 }));
  for (const [kind, body] of [["text", e.text], ["html", e.html.replace(/<[^>]+>/g, " ")]] as const) {
    assert.ok(!/surcharge/i.test(body), `branded ${kind}: no surcharge`);
    assert.equal((body.match(/£15\b/g) ?? []).length, 1, `branded ${kind}: the £15 Meet & Greet price appears once`);
    assert.match(body, /Journey fare[:\s]+£90\b/, `branded ${kind}: journey fare £90`);
    assert.match(body, /Amount paid[:\s]+£105/, `branded ${kind}: amount paid £105`);
  }
  const m = buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£119.00", airportCode: "BFS", isFromAirport: false, airportAccessOption: "free", expressDropOffSelected: false, expressDropOffAirport: "BFS", originalEligibleJourneyPriceGbp: 118.8, nightWeekendSurchargeGbp: 19.8, finalAmountPayableGbp: 119 }));
  assert.ok(!/surcharge/i.test(m.text + m.html), "MAT-1031 style: no surcharge in branded email");
  assert.match(m.text, /Journey fare: £119\b/);
}

// Legacy and Email Centre confirmations share these rules: access lines carry no second Meet & Greet
// price and every amount has two decimals; the request summary keeps its old wording.
import { formatAirportAccessOptionCustomerLines } from "../shared/express-drop-off";
{
  const mg = { airportCode: "DUB", fromAirport: true, airportAccessOption: "meet-greet" as const, expressDropOffFee: 15 };
  const inv = formatAirportAccessOptionCustomerLines(mg).join("\n");
  assert.ok(!/£/.test(inv) && /^Airport access option: Meet & Greet\. /.test(inv), "invoice access line: no second price");
  assert.match(formatAirportAccessOptionCustomerLines({ ...mg, requestSummaryFormat: true }).join("\n"), /Meet & Greet — £15\./, "request summary unchanged");
  const ex = formatAirportAccessOptionCustomerLines({ expressDropOffSelected: true, expressDropOffFee: 5, expressDropOffAirport: "BFS", airportCode: "BFS", fromAirport: false }).join("\n");
  assert.match(ex, /£5\.00/, "Terminal Access price to two decimals");
  const free = formatAirportAccessOptionCustomerLines({ expressDropOffSelected: false, expressDropOffAirport: "BFS", airportCode: "BFS", fromAirport: false, airportAccessOption: "free" }).join("\n");
  assert.match(free, /£0\.00/, "free access shows £0.00");
  assert.ok(!/£\d+(?![\d.])/.test(buildPaidConfirmationBrandedEmail(rcpt({ amountPaid: "£119.00", airportCode: "DUB", originalEligibleJourneyPriceGbp: 119, finalAmountPayableGbp: 119, airportFixedCostsGbp: 5 })).text), "branded email: no whole-pound amount left");
}
// Order: Journey fare comes before Meet & Greet.
{
  const labels = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 90, meetGreetFeeGbp: 15, finalAmountPayableGbp: 105 }).map((r) => r.label);
  assert.ok(labels.indexOf("Journey fare") < labels.indexOf("Meet & Greet"), "Journey fare before Meet & Greet");
}
console.log("check-no-surcharge-in-confirmation (branded email, access lines): ok");
