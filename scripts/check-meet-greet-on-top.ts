/**
 * Meet & Greet is charged on top of the standard quoted fare (owner rule, 25 Dec 2026). Step 2 of 2.
 *
 * Colin, 25 Dec 2026: "The £15 upgrade should be additional to the standard quoted fare at all three
 * airports. Existing airport access, parking and toll charges must remain applicable. The Meet &
 * Greet price must remain dashboard-configurable."
 *
 * This replaces the 19 Dec 2026 rule (#1247) under which Meet & Greet took the place of the Belfast
 * terminal charge. With the owner switch "Always include Belfast airport access charges" on (the
 * live setting), the standard fare carries that charge; choosing Meet & Greet used to remove it, so
 * the amount to pay rose by the Meet & Greet price less the terminal charge.
 *
 * The website totals the fare and the payment handler checks it, and the two are released
 * separately. So the change was made in two steps (docs/meet-greet-on-top.md):
 *   Step 1: the payment handler works to either rule and is told which by the paying page.
 *   Step 2 (this one): the website totals Meet & Greet on top and sends the marker, and saved
 *     quotes, the owner's quote tools and the emailed offer follow the same rule.
 *
 * A. The "on-top" rule: every Belfast visit keeps its terminal charge and a Meet & Greet pickup adds
 *    exactly the dashboard Meet & Greet price. Dublin was already charged this way.
 * B. The rule for new prices is "on-top"; the earlier rule is reachable only when it is named.
 * C. Switch off: the two rules give the same amounts.
 * D. Real quote → payment → paid booking → emails at all three airports with dashboard prices:
 *    the website is charged the standard quoted fare plus Meet & Greet; a page that was open before
 *    the release is charged what it showed; neither can be charged the other amount.
 * E. Stored bookings: customer, owner and dashboard lines; earlier bookings read exactly as before.
 * F. Wiring and wording.
 * G. The emailed Meet & Greet offer.
 *
 * Reviewed route fixtures and the real quote / payment / final-booking handlers. No live writes.
 * Run: npm run test:safe -- scripts/check-meet-greet-on-top.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// Synthetic route fixtures and a made-up customer (scripts/fixtures/fictional-customers.ts). Fictional booking.
const customer = fictionalCustomer(2);
const reviewed = { placeId: "test-home", address: `${customer.address}, UK`, lat: 54.6063, lng: -5.8711,
  routes: ["BFS", "BHD", "DUB"].flatMap(airport => ["pickup", "dropoff"].map(direction => ({ airport, direction, distanceMetres: airport === "DUB" ? 160000 : 32000, durationSeconds: 1800 }))) };
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { createPaymentCheckout } from "../src/lib/create-payment";
import { calculateServerQuote } from "../src/lib/quick-quote-api";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import worker from "../workers/addresses/src/index";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { calculateDepositCashQuote } from "../shared/deposit-cash";
import {
  formatAirportAccessOptionCustomerLines,
  formatAirportAccessOptionDashboardValue,
  formatAirportAccessOptionOwnerLines,
} from "../shared/express-drop-off";
import {
  MEET_GREET_PRICING_ON_TOP,
  MEET_GREET_PRICING_RULE,
  airportVisitKey,
  listTerminalAccessVisits,
  quoteAirportAccessCharges,
  quoteOptionalMeetGreet,
  type AirportAccessChoice,
  type MeetGreetPricingRule,
  type QuotedAirportAccessLeg,
} from "../shared/meet-greet";
import { buildMeetGreetOfferEmail, meetGreetUpgradePrice, type MeetGreetUpgrade } from "../shared/meet-greet-upgrade";
import { formatCustomerPromoPricingHtmlRows } from "../shared/website-promo-pricing";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import type { SumUpCheckoutDetails } from "../shared/sumup-checkout";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { approvedProductionProfitabilitySettings } from "../src/lib/owner-profitability-settings";

const round = (n: number) => Math.round(n * 100) / 100;
/** Owner lines show whole pounds without pence (£15) and other amounts to the penny (£6.50). */
const ownerGbp = (n: number) => `£${n % 1 === 0 ? n : n.toFixed(2)}`;
let checks = 0;
const ok = (label: string) => { checks++; console.log(`OK  ${label}`); };

// Dashboard prices that are not the built-in ones, so a hard-coded 15, 5 or 4 would be caught.
const DASHBOARD = {
  meetGreet: { bfsGbp: 17.25, bhdGbp: 18.5, dubGbp: 21 },
  terminalOn: { bfsGbp: 6.5, bhdGbp: 4.25, alwaysIncluded: true as const },
  terminalOff: { bfsGbp: 6.5, bhdGbp: 4.25 },
};
const meetGreetPrice = (code: string) => (code === "BFS" ? DASHBOARD.meetGreet.bfsGbp : code === "BHD" ? DASHBOARD.meetGreet.bhdGbp : DASHBOARD.meetGreet.dubGbp);
const terminalPrice = (code: string) => (code === "BFS" ? DASHBOARD.terminalOn.bfsGbp : code === "BHD" ? DASHBOARD.terminalOn.bhdGbp : 0);

type Ctx = { airportCode?: string; fromAirport?: boolean; returnJourney?: boolean; isAirportToAirport?: boolean; pickupAirportCode?: string; dropoffAirportCode?: string };
const contexts: Array<{ name: string; ctx: Ctx }> = [];
for (const airportCode of ["BFS", "BHD"]) for (const fromAirport of [true, false]) for (const returnJourney of [false, true]) {
  contexts.push({ name: `${airportCode} ${fromAirport ? "pickup" : "drop-off"}${returnJourney ? " + return" : ""}`, ctx: { airportCode, fromAirport, returnJourney } });
}
for (const [pickupAirportCode, dropoffAirportCode] of [["BFS", "BHD"], ["BHD", "BFS"], ["BHD", "DUB"], ["DUB", "BFS"]]) for (const returnJourney of [false, true]) {
  contexts.push({ name: `airport-to-airport ${pickupAirportCode}→${dropoffAirportCode}${returnJourney ? " + return" : ""}`, ctx: { isAirportToAirport: true, pickupAirportCode, dropoffAirportCode, returnJourney } });
}

/** The rule this release's website totals by. It sends the marker, so a request without one comes from a page that was open before. */
const WEBSITE_RULE: MeetGreetPricingRule = "on-top";
const ON_TOP = { meetGreetRule: "on-top" as const };
const EARLIER = { meetGreetRule: "replaces-terminal-access" as const };

// ---------- A. The "on-top" rule, switch on ----------
{
  let cases = 0;
  for (const { name, ctx } of contexts) {
    const visits = listTerminalAccessVisits(ctx);
    const pickups = visits.filter((v) => v.service === "pick-up");
    const standard = quoteAirportAccessCharges({ ...ctx, ...ON_TOP, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn });
    const standardExpected = round(visits.reduce((sum, v) => sum + terminalPrice(v.airportCode), 0));
    assert.equal(standard.airportAccessChargeGbp, standardExpected, `${name}: the standard fare carries every terminal charge`);
    assert.equal(standard.meetGreetFeeGbp, 0, name);
    // Every combination of Meet & Greet across this journey's pickups.
    for (let mask = 1; mask < 1 << pickups.length; mask++) {
      const chosen = pickups.filter((_, i) => mask & (1 << i));
      const visitChoices = Object.fromEntries(chosen.map((v) => [airportVisitKey(v), "meet-greet" as AirportAccessChoice]));
      const quote = quoteAirportAccessCharges({ ...ctx, ...ON_TOP, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn, visitChoices });
      const added = round(chosen.reduce((sum, v) => sum + meetGreetPrice(v.airportCode), 0));
      assert.equal(quote.airportAccessChargeGbp, round(standardExpected + added), `${name}: Meet & Greet is added to the standard fare`);
      assert.equal(round(quote.airportAccessChargeGbp - standard.airportAccessChargeGbp), added, `${name}: the difference is exactly the dashboard Meet & Greet price`);
      assert.equal(quote.meetGreetFeeGbp, added, name);
      assert.equal(quote.expressDropOffFee, standardExpected, `${name}: no terminal charge is removed`);
      for (const leg of quote.legs.filter((l) => l.airportCode === "BFS" || l.airportCode === "BHD")) {
        const isChosen = chosen.some((v) => v.leg === leg.leg && v.service === leg.service && v.airportCode === leg.airportCode);
        assert.equal(leg.option, isChosen ? "meet-greet" : "express", name);
        assert.equal(leg.expressFeeGbp, terminalPrice(leg.airportCode), `${name}: the terminal charge stays on each visit`);
        assert.equal(leg.meetGreetFeeGbp, isChosen ? meetGreetPrice(leg.airportCode) : 0, name);
        assert.equal(leg.chargeGbp, round(leg.expressFeeGbp + leg.meetGreetFeeGbp), name);
      }
      // The option a pickup is handled by is still Meet & Greet: the driver is in arrivals, not at the Express area.
      for (const v of chosen) assert.equal(quote.legs.find((l) => l.leg === v.leg && l.service === "pick-up")!.option, "meet-greet", name);
      cases++;
    }
    // Meet & Greet is never sold on a drop-off: asking for it there changes nothing.
    const dropOffs = Object.fromEntries(visits.filter((v) => v.service === "drop-off").map((v) => [airportVisitKey(v), "meet-greet" as AirportAccessChoice]));
    assert.deepEqual(quoteAirportAccessCharges({ ...ctx, ...ON_TOP, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn, visitChoices: dropOffs }), standard, name);
  }
  assert.equal(cases, 17, `Meet & Greet combinations covered: ${cases}`);
  // The built-in prices give Colin's own figures: Belfast International £5 + £15, Belfast City £4 + £15.
  const builtIn = { ...ON_TOP, fees: { bfsGbp: 15, bhdGbp: 15, dubGbp: 15 }, terminalAccessFees: { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true } };
  for (const [code, standardGbp] of [["BFS", 5], ["BHD", 4]] as const) {
    const key = airportVisitKey({ leg: "outbound", airportCode: code, service: "pick-up" });
    assert.equal(quoteAirportAccessCharges({ airportCode: code, fromAirport: true, ...builtIn }).airportAccessChargeGbp, standardGbp);
    assert.equal(quoteAirportAccessCharges({ airportCode: code, fromAirport: true, ...builtIn, visitChoices: { [key]: "meet-greet" } }).airportAccessChargeGbp, standardGbp + 15);
    assert.equal(quoteAirportAccessCharges({ airportCode: code, fromAirport: true, ...builtIn, outboundChoice: "meet-greet" }).airportAccessChargeGbp, standardGbp + 15);
  }
  // Business Class: Meet & Greet and terminal access are part of its fare. Nothing is added.
  for (const { name, ctx } of contexts) {
    const exec = quoteAirportAccessCharges({ ...ctx, ...ON_TOP, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn, meetGreetIncluded: true, outboundChoice: "meet-greet", returnChoice: "meet-greet" });
    assert.equal(exec.airportAccessChargeGbp, 0, `${name}: Business Class unchanged`);
    assert.equal(exec.meetGreetFeeGbp, 0, name);
  }
  // Dublin: parking and tolls stay in the fare and the optional Meet & Greet is its own amount on top, as before.
  const dublin = quoteAirportAccessCharges({ airportCode: "DUB", fromAirport: true, ...ON_TOP, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn, outboundChoice: "meet-greet" });
  assert.equal(dublin.airportAccessChargeGbp, 0);
  assert.deepEqual(quoteOptionalMeetGreet({ selected: true, pickupAirportCode: "DUB", fees: DASHBOARD.meetGreet }), { ok: true, feeGbp: DASHBOARD.meetGreet.dubGbp });
  ok(`A. "on-top": Meet & Greet adds exactly its dashboard price to the standard fare; no terminal charge is removed (${cases} combinations, Business Class and Dublin unchanged)`);
}

// ---------- B. The rule for new prices ----------
{
  assert.equal(MEET_GREET_PRICING_RULE, WEBSITE_RULE, "The rule for new prices is on top of the standard quoted fare (owner, 25 Dec 2026)");
  for (const { name, ctx } of contexts) {
    const visits = listTerminalAccessVisits(ctx);
    const base = { ...ctx, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOn };
    // With no rule named, every price follows the rule for new prices.
    assert.deepEqual(quoteAirportAccessCharges(base), quoteAirportAccessCharges({ ...base, meetGreetRule: WEBSITE_RULE }), name);
    for (const v of visits.filter((visit) => visit.service === "pick-up")) {
      const visitChoices = { [airportVisitKey(v)]: "meet-greet" as AirportAccessChoice };
      const unnamed = quoteAirportAccessCharges({ ...base, visitChoices });
      assert.deepEqual(unnamed, quoteAirportAccessCharges({ ...base, visitChoices, meetGreetRule: WEBSITE_RULE }), `${name}: no rule named means the rule for new prices`);
      // The earlier rule, exactly as it was: Meet & Greet in place of that pickup's terminal charge.
      const earlier = quoteAirportAccessCharges({ ...base, ...EARLIER, visitChoices });
      const standardExpected = round(visits.reduce((sum, visit) => sum + terminalPrice(visit.airportCode), 0));
      assert.equal(earlier.airportAccessChargeGbp, round(standardExpected - terminalPrice(v.airportCode) + meetGreetPrice(v.airportCode)), `${name}: the earlier rule leaves out that pickup's terminal charge`);
      const leg = earlier.legs.find((l) => l.leg === v.leg && l.service === "pick-up")!;
      assert.deepEqual([leg.option, leg.expressFeeGbp, leg.meetGreetFeeGbp, leg.chargeGbp], ["meet-greet", 0, meetGreetPrice(v.airportCode), meetGreetPrice(v.airportCode)], name);
      const onTop = quoteAirportAccessCharges({ ...base, ...ON_TOP, visitChoices });
      assert.equal(round(onTop.airportAccessChargeGbp - earlier.airportAccessChargeGbp), terminalPrice(v.airportCode), `${name}: the two rules differ by exactly that pickup's terminal charge`);
    }
    // Without Meet & Greet the two rules are the same.
    assert.deepEqual(quoteAirportAccessCharges({ ...base, ...ON_TOP }), quoteAirportAccessCharges({ ...base, ...EARLIER }), name);
  }
  ok(`B. The rule for new prices is "${MEET_GREET_PRICING_RULE}"; the two rules differ only on a Meet & Greet pickup, by that pickup's terminal charge`);
}

// ---------- C. Switch off: the same under either rule ----------
{
  for (const { name, ctx } of contexts) {
    const visits = listTerminalAccessVisits(ctx);
    for (const rule of [ON_TOP, EARLIER, {}]) {
      const base = { ...ctx, ...rule, fees: DASHBOARD.meetGreet, terminalAccessFees: DASHBOARD.terminalOff };
      assert.equal(quoteAirportAccessCharges(base).airportAccessChargeGbp, 0, `${name}: free unless chosen`);
      for (const v of visits.filter((visit) => visit.service === "pick-up")) {
        const quote = quoteAirportAccessCharges({ ...base, visitChoices: { [airportVisitKey(v)]: "meet-greet" } });
        assert.equal(quote.airportAccessChargeGbp, meetGreetPrice(v.airportCode), `${name}: switch off, Meet & Greet at its dashboard price over the free pickup`);
        assert.equal(quote.expressDropOffFee, 0, name);
      }
      const express = quoteAirportAccessCharges({ ...base, visitChoices: Object.fromEntries(visits.map((v) => [airportVisitKey(v), "express" as const])) });
      assert.equal(express.airportAccessChargeGbp, round(visits.reduce((sum, v) => sum + terminalPrice(v.airportCode), 0)), name);
    }
  }
  ok("C. Switch off: every amount is what it was under either rule (Meet & Greet at its dashboard price over the free pickup)");
}

// ---------- E. Stored bookings ----------
{
  const description = "Your driver will meet you inside the airport arrivals area with a personalised name board and assist you with your luggage.";
  const leg = (over: Partial<QuotedAirportAccessLeg>): QuotedAirportAccessLeg => ({ leg: "outbound", service: "pick-up", airportCode: "BFS", option: "meet-greet", expressFeeGbp: 0, meetGreetFeeGbp: 15, chargeGbp: 15, ...over });
  const base = { airportCode: "BFS", fromAirport: true, returnJourney: false, expressDropOffAirport: "BFS", airportAccessOption: "meet-greet" as const, outboundAirportAccessOption: "meet-greet" as const };
  // A booking made under the 25 Dec rule: the terminal charge and Meet & Greet, each at its own amount.
  const onTop = { ...base, terminalAccessVisits: [leg({ expressFeeGbp: 5, chargeGbp: 20 })], meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 20, expressDropOffFee: 5, expressDropOffSelected: false };
  assert.deepEqual(formatAirportAccessOptionCustomerLines(onTop), [
    "Airport access: Terminal Access (pick-up) — £5.00",
    `Airport access option: Meet & Greet. ${description}`,
  ]);
  assert.deepEqual(formatAirportAccessOptionCustomerLines({ ...onTop, requestSummaryFormat: true }), [
    "Airport access: Terminal Access (pick-up) — £5",
    `Airport access option: Meet & Greet — £15. ${description}`,
  ]);
  assert.deepEqual(formatAirportAccessOptionOwnerLines(onTop), [
    "AIRPORT ACCESS: TERMINAL ACCESS — £5 PAID",
    "AIRPORT ACCESS: MEET & GREET — £15 — DRIVER ENTERS TERMINAL",
  ]);
  assert.equal(formatAirportAccessOptionDashboardValue(onTop), "Terminal Access — £5 paid · Meet & Greet — £15 — enter the terminal");
  // Invoice rows add up to the amount paid: fare 57 + terminal 5 + Meet & Greet 15.
  const invoice = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 57, outboundAirportAccessChargeGbp: 20, airportAccessChargeGbp: 20, meetGreetFeeGbp: 15, finalAmountPayableGbp: 77 });
  assert.deepEqual(invoice.map((row) => `${row.label}: ${row.value}`), ["Journey fare: £57.00", "Meet & Greet: £15.00", "Airport access charge: £5.00", "Amount paid: £77.00"]);

  // A booking made before 25 Dec 2026 (Meet & Greet in place of the terminal charge) reads exactly as it did.
  const earlier = { ...base, terminalAccessVisits: [leg({})], meetGreetFeeGbp: 15, outboundAirportAccessChargeGbp: 15, expressDropOffFee: 0, expressDropOffSelected: false };
  assert.deepEqual(formatAirportAccessOptionCustomerLines(earlier), [`Airport access option: Meet & Greet. ${description}`]);
  assert.deepEqual(formatAirportAccessOptionCustomerLines({ ...earlier, requestSummaryFormat: true }), [`Airport access option: Meet & Greet — £15. ${description}`]);
  assert.deepEqual(formatAirportAccessOptionOwnerLines(earlier), ["AIRPORT ACCESS: MEET & GREET — £15 — DRIVER ENTERS TERMINAL"]);
  assert.equal(formatAirportAccessOptionDashboardValue(earlier), "Meet & Greet — £15 — enter the terminal");
  const earlierInvoice = formatCustomerPromoPricingHtmlRows({ originalEligibleJourneyPriceGbp: 57, outboundAirportAccessChargeGbp: 15, airportAccessChargeGbp: 15, meetGreetFeeGbp: 15, finalAmountPayableGbp: 72 });
  assert.deepEqual(earlierInvoice.map((row) => `${row.label}: ${row.value}`), ["Journey fare: £57.00", "Meet & Greet: £15.00", "Amount paid: £72.00"]);
  // Business Class (Meet & Greet part of its fare) and a standard terminal pickup are untouched.
  assert.deepEqual(formatAirportAccessOptionOwnerLines({ ...base, terminalAccessVisits: [leg({ meetGreetFeeGbp: 0, chargeGbp: 0 })] }), ["AIRPORT ACCESS: MEET & GREET — INCLUDED — DRIVER ENTERS TERMINAL"]);
  assert.deepEqual(formatAirportAccessOptionOwnerLines({ ...base, airportAccessOption: "express", outboundAirportAccessOption: "express", terminalAccessVisits: [leg({ option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 })] }), ["AIRPORT ACCESS: EXPRESS — £5 PAID"]);

  // A return: Meet & Greet on the outbound pickup, a standard drop-off on the way back.
  const returning = { ...base, returnJourney: true, returnAirportAccessOption: "express" as const,
    terminalAccessVisits: [leg({ expressFeeGbp: 5, chargeGbp: 20 }), leg({ leg: "return", service: "drop-off", option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 })] };
  assert.deepEqual(formatAirportAccessOptionOwnerLines(returning), [
    "OUTBOUND AIRPORT ACCESS: TERMINAL ACCESS — £5 PAID",
    "OUTBOUND AIRPORT ACCESS: MEET & GREET — £15 — DRIVER ENTERS TERMINAL",
    "RETURN AIRPORT ACCESS: EXPRESS — £5 PAID",
  ]);
  assert.deepEqual(formatAirportAccessOptionCustomerLines(returning), [
    "Outbound airport access: Terminal Access (pick-up) — £5.00",
    `Outbound airport access: Meet & Greet. ${description}`,
    "Return airport access: Terminal Access (drop-off) — £5.00",
  ]);
  ok("E. Stored bookings: the terminal charge and Meet & Greet are shown at their own amounts; earlier bookings read exactly as before");
}

// ---------- F. Wiring ----------
{
  const read = (file: string) => readFileSync(file, "utf8");
  for (const file of ["meet-greet.ts", "meet-greet-upgrade.ts", "express-drop-off.ts"]) {
    assert.equal(read(`shared/${file}`), read(`workers/addresses/shared/${file}`), `${file}: the Worker's copy is in step`);
  }
  // The payment handler always names the rule, from the paying page's marker. A marker selects a rule, never an amount.
  const worker = read("workers/addresses/src/index.ts");
  assert.match(worker, /meetGreetRule: body\.meetGreetPricing === MEET_GREET_PRICING_ON_TOP \? "on-top" : "replaces-terminal-access",/, "The payment handler picks the rule from the page's marker");
  assert.equal((worker.match(/meetGreetRule/g) ?? []).length, 1, "The rule is named in one place only");
  assert.equal((worker.match(/body\.meetGreetPricing/g) ?? []).length, 1, "The marker is read in one place only");
  // Everything else leaves the rule out, so it follows the rule for new prices.
  for (const file of ["workers/addresses/src/saved-quote-handlers.ts", "workers/addresses/src/quick-quote-handlers.ts", "workers/addresses/src/owner-fare-recommendation.ts", "workers/addresses/src/meet-greet-upgrade-handlers.ts", "src/components/QuoteCard.tsx"]) {
    assert.doesNotMatch(read(file), /meetGreetRule/, `${file} follows the rule for new prices`);
  }
  // The marker says what the website totals by: it is sent exactly when the rule for new prices is "on-top",
  // and the website names no rule of its own, so its total and its marker cannot disagree.
  assert.match(read("src/lib/create-payment.ts"), /\.\.\.\(MEET_GREET_PRICING_RULE === "on-top" \? \{ meetGreetPricing: MEET_GREET_PRICING_ON_TOP \} : \{\}\),/, "The website sends the marker exactly when it totals Meet & Greet on top");
  assert.equal((read("src/lib/create-payment.ts").match(/meetGreetPricing/g) ?? []).length, 1, "The marker is set in one place only");
  assert.equal(MEET_GREET_PRICING_RULE, WEBSITE_RULE);
  assert.equal(MEET_GREET_PRICING_ON_TOP, "on-top-of-terminal-access-v1");
  // The dashboard prices are the only source: no amount is written into the rule.
  const rule = read("shared/meet-greet.ts").split("export function quoteAirportAccessCharges")[1]!.split("export function meetGreetCustomerValue")[0]!;
  assert.doesNotMatch(rule, /[^.\w](15|5|4)(\.0+)?\s*[;,)+]/, "No Meet & Greet or terminal amount is hard-coded in the rule");
  assert.match(rule, /meetGreetFeeGbp\(visit\.airportCode, input\.fees\)/);
  // Customer wording: with the charge on top, never "No separate access charge" or "terminal access included" in the Meet & Greet price.
  const options = read("src/components/TerminalAccessOptions.tsx");
  assert.match(options, /const meetGreetOnTop = terminalIncluded && !meetGreetIncluded && MEET_GREET_PRICING_RULE === "on-top";/, "The checkout wording follows the rule the total follows");
  assert.match(options, /meetGreetOnTop[\s\S]{0,260}Meet &amp; Greet is added to your price\. The airport access charge is still included\./);
  assert.match(options, /\{meetGreetOnTop \? "" : " Parking and terminal access included\."\}/);
  assert.match(options, /Yes, upgrade my arrival \(\+\{formatMeetGreetGbp\(meetGreetFee\)\}\)/, "The button names the dashboard price");
  // Checkout summary: one line for the airport charge, one for Meet & Greet.
  const card = read("src/components/QuoteCard.tsx");
  assert.match(card, /const design2MeetGreetGbp = Math\.min\(design2AccessGbp, Math\.max\(0, airportAccessQuote\.meetGreetFeeGbp \|\| 0\)\);/);
  assert.match(card, /data-d2-pay-access>[\s\S]{0,160}formatQuote\(design2OtherAccessGbp\)/);
  assert.match(card, /data-d2-pay-meet-greet>[\s\S]{0,160}formatQuote\(design2MeetGreetGbp\)/);
  assert.match(read("src/components/OwnerPricingPanel.tsx"), /Meet & Greet is still an optional upgrade, charged on top of this charge\./);
  ok("F. One calculator, read from the dashboard prices; the payment handler names the rule from the page's marker and nothing else names one; the website sends the marker; wording matches");
}

// ---------- G. The emailed Meet & Greet offer ----------
{
  const visit = (option: AirportAccessChoice, expressFeeGbp: number): QuotedAirportAccessLeg => ({ leg: "outbound", service: "pick-up", airportCode: "BFS", option, expressFeeGbp, meetGreetFeeGbp: 0, chargeGbp: expressFeeGbp });
  const paidTerminal = { terminalAccessVisits: [visit("express", 6.5)], outboundAirportAccessOption: "express" as const, outboundAirportAccessChargeGbp: 6.5 };
  const paidNothing = { terminalAccessVisits: [visit("free", 0)], outboundAirportAccessOption: "free" as const, outboundAirportAccessChargeGbp: 0 };
  // Switch on: the full dashboard price, on top of the terminal charge already in the fare.
  assert.deepEqual(meetGreetUpgradePrice(paidTerminal, "outbound", "BFS", { meetGreet: DASHBOARD.meetGreet, terminalAccess: DASHBOARD.terminalOn }), { amount: 17.25, terminalAccessCreditGbp: 0 });
  assert.deepEqual(meetGreetUpgradePrice(paidNothing, "outbound", "BFS", { meetGreet: DASHBOARD.meetGreet, terminalAccess: DASHBOARD.terminalOn }), { amount: 17.25, terminalAccessCreditGbp: 0 });
  // Switch off: unchanged (19 Dec 2026), a customer who chose and paid for Terminal Access has it taken off.
  assert.deepEqual(meetGreetUpgradePrice(paidTerminal, "outbound", "BFS", { meetGreet: DASHBOARD.meetGreet, terminalAccess: DASHBOARD.terminalOff }), { amount: 10.75, terminalAccessCreditGbp: 6.5 });
  assert.deepEqual(meetGreetUpgradePrice(paidTerminal, "outbound", "BFS", { meetGreet: DASHBOARD.meetGreet }), { amount: 10.75, terminalAccessCreditGbp: 6.5 });
  const offer: MeetGreetUpgrade = { token: "test-token-0000000000", paymentReference: "TEST-PAYMENT", customerReference: customer.bookingReference, leg: "outbound", airport: "BFS", amount: 17.25, pickupDate: "2027-01-15", pickupTime: "12:00", pickupLabel: "Belfast International Airport", dropoffLabel: "Belfast City Hall" };
  const mail = buildMeetGreetOfferEmail(offer, customer.name);
  assert.match(mail.text, /£17\.25/);
  assert.doesNotMatch(mail.text + mail.html, /taken that off|includes terminal access/i, "No credit is described when none is given");
  ok("G. Emailed offer: the dashboard price with the switch on; the switch-off credit is unchanged");
}

// ---------- D. Real quote → payment → paid booking → emails ----------
async function main() {
  const originalFetch = globalThis.fetch, originalNow = Date.now;
  let now = Date.parse("2026-10-22T12:00:00Z"); Date.now = () => now;
  const origin = "https://www.myairporttaxini.co.uk";
  const store = new Map<string, string>();
  const kv = { async get(key: string, type?: string) { const v = store.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; }, async put(key: string, value: string) { store.set(key, value); }, async delete(key: string) { store.delete(key); }, async list() { return { keys: [], list_complete: true }; } } as unknown as KVNamespace;
  const env = { TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "mock-google", SUMUP_API_KEY: "mock-sumup", SUMUP_MERCHANT_CODE: "mock-merchant", QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: origin, RESEND_API_KEY: "mock-email", BOOKING_TO_EMAIL: "owner@example.invalid", BOOKING_FROM_EMAIL: "bookings@example.invalid" };
  let checkoutAmount = 0, checkouts = 0, cases = 0, websiteRequests = 0, depositCases = 0;
  // Deposit + cash, switched on for the deposit cases only (owner booking settings).
  const DEPOSIT = { enabled: true, percent: 20, minimumGbp: 15 };
  /** The rule the paying page totals by, for the request being sent. */
  let pageRule: MeetGreetPricingRule = WEBSITE_RULE;
  const paidCheckouts = new Map<string, SumUpCheckoutDetails>();
  const emails: { to: string | string[]; text: string; html?: string }[] = [];

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init); const url = new URL(request.url);
    if (url.pathname === "/payments") {
      const payload = await request.clone().json() as Record<string, unknown>;
      // The website says which rule it totals by: its request carries the marker exactly when that is "on-top".
      assert.equal(payload.meetGreetPricing, WEBSITE_RULE === "on-top" ? MEET_GREET_PRICING_ON_TOP : undefined, "The website's payment request says which rule it totals by"); websiteRequests++;
      // The same request from a page that totals by the rule under test.
      if (pageRule === "on-top") payload.meetGreetPricing = MEET_GREET_PRICING_ON_TOP; else delete payload.meetGreetPricing;
      return worker.fetch(new Request(request.url, { method: "POST", headers: { ...Object.fromEntries(request.headers), Origin: origin }, body: JSON.stringify(payload) }), env as never);
    }
    if (url.pathname === "/quote/calculate") return handleQuoteCalculateRequest(request, origin, env);
    if (url.hostname === "places.googleapis.com") return Response.json({ id: reviewed.placeId, formattedAddress: reviewed.address, displayName: { text: "27 Example Park" }, types: ["street_address"], location: { latitude: reviewed.lat, longitude: reviewed.lng }, addressComponents: [{ longText: "27", types: ["street_number"] }, { longText: "Example Park", types: ["route"] }, { longText: "Belfast", types: ["postal_town"] }, { longText: "BT9 6AA", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
    if (url.pathname.includes("/route/v1/driving/")) {
      const coords = decodeURIComponent(url.pathname).split("/driving/")[1]!;
      const home = `${reviewed.lng},${reviewed.lat}`;
      const airport = SERVED_AIRPORTS.find(a => coords.includes(`${a.lng},${a.lat}`));
      assert.ok(airport, `Unexpected route: ${coords}`);
      const direction = coords.startsWith(home) ? "dropoff" : "pickup";
      const route = reviewed.routes.find(r => r.airport === airport.code && r.direction === direction)!;
      return Response.json({ code: "Ok", routes: [{ distance: route.distanceMetres, duration: route.durationSeconds }] });
    }
    if (url.hostname === "api.sumup.com" && request.method === "POST") {
      const body = await request.json() as { amount: number; checkout_reference: string }; checkoutAmount = body.amount; checkouts++;
      const id = `isolated-${checkouts}`;
      paidCheckouts.set(id, { id, checkout_reference: body.checkout_reference, status: "PAID", amount: body.amount, currency: "GBP", transactions: [{ id: `transaction-${id}`, transaction_code: `code-${id}`, status: "SUCCESSFUL" }] });
      return Response.json({ id, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount }, { status: 201 });
    }
    if (url.hostname === "api.sumup.com" && request.method === "GET" && url.pathname.startsWith("/v0.1/checkouts/")) {
      const checkout = paidCheckouts.get(url.pathname.split("/").at(-1)!);
      assert.ok(checkout, "Confirmation must verify a checkout created by the payment handler");
      return Response.json(checkout);
    }
    if (url.hostname === "api.resend.com" && request.method === "POST" && url.pathname === "/emails") {
      emails.push(await request.json());
      return Response.json({ id: `mock-email-${emails.length}` });
    }
    throw Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  };
  try {
    for (const signed of [true, false]) for (const route of reviewed.routes) for (const returning of [false, true]) for (const meetGreet of [false, true]) {
      const airport = SERVED_AIRPORTS.find(a => a.code === route.airport)!;
      const from = route.direction === "pickup";
      // Meet & Greet is for an airport pickup: the outbound journey from the airport, or the journey back to it.
      const pickupLeg: "outbound" | "return" | null = from ? "outbound" : returning ? "return" : null;
      if (meetGreet && (!pickupLeg || (airport.code === "DUB" && pickupLeg !== "outbound"))) continue;
      now += 11 * 60_000; if (new Date(now).getUTCHours() >= 21) now += 10 * 3600_000; // stay in UK daytime (24/7 approval policy)
      store.clear(); env.QUOTE_RECEIPT_SECRET = signed ? "isolated-receipt-secret" : "";
      const pricing = defaultOwnerPricingSettings(); pricing.version = checkouts + 1;
      pricing.meetGreet = { ...DASHBOARD.meetGreet }; pricing.terminalAccess = { ...DASHBOARD.terminalOn };
      pricing.saloonFormula = { enabled: true, startingChargeGbp: 10, ratePerMileGbp: 2.5, minimumFareGbp: 30 };
      pricing.profitability = { ...approvedProductionProfitabilitySettings(), targetHourlyEarningsGbp: 40 };
      store.set("owner:pricing-settings", JSON.stringify(pricing));
      const pickupAddress = from ? airport.formattedAddress : reviewed.address, dropoffAddress = from ? reviewed.address : airport.formattedAddress;
      const pickupPlaceId = from ? airport.placeId : reviewed.placeId, dropoffPlaceId = from ? reviewed.placeId : airport.placeId;
      const journey = { pickupAddress, dropoffAddress, pickupPlaceId, dropoffPlaceId, returnJourney: returning, outboundDate: "2026-11-13", outboundTime: "12:00", returnDate: "2026-11-20", returnTime: "12:00", passengers: 1, suitcases: 1, vehicleType: SALOON_VEHICLE };
      const quote = await calculateServerQuote(journey);
      assert.ok(quote.ok, JSON.stringify(quote));

      // Worked out here from the dashboard prices, independently of the calculator under test.
      const belfast = airport.code === "BFS" || airport.code === "BHD";
      const visits = belfast ? (returning ? 2 : 1) : 0;
      const terminalTotal = round(visits * terminalPrice(airport.code));
      const fee = meetGreet ? meetGreetPrice(airport.code) : 0;
      const fareWith = (accessGbp: number) => composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp!, airportFixedCostsGbp: quote.airportFixedCostsGbp, airportAccessChargeGbp: accessGbp, returnJourney: returning, preserveFixedFarePence: quote.preserveBfsMinimumPence }).finalAmountPayableGbp;
      const standardTotal = fareWith(terminalTotal);
      const belfastMeetGreet = meetGreet && belfast;
      // "on-top" (25 Dec): the standard fare plus the dashboard Meet & Greet price.
      const onTopTotal = belfastMeetGreet ? fareWith(round(terminalTotal + fee)) : round(standardTotal + fee);
      assert.equal(round(onTopTotal - standardTotal), fee, `${airport.code}: Meet & Greet adds exactly its dashboard price to the standard quoted fare`);
      // Earlier rule: Meet & Greet in place of that pickup's terminal charge. The same everywhere else.
      const earlierTotal = belfastMeetGreet ? fareWith(round(terminalTotal - terminalPrice(airport.code) + fee)) : onTopTotal;
      if (belfastMeetGreet) assert.equal(round(onTopTotal - earlierTotal), terminalPrice(airport.code));
      const totalBy = (rule: MeetGreetPricingRule) => (rule === "on-top" ? onTopTotal : earlierTotal);

      const choiceKey = pickupLeg ? `${pickupLeg}:${airport.code}:pick-up` : "";
      const booking = { meetGreetFeeGbp: 999, estimatedPrice: `£${onTopTotal.toFixed(2)}`, customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: pickupAddress, dropoffLabel: dropoffAddress, tripLabel: from ? "Airport pickup" : "Airport drop-off", tripDate: journey.outboundDate, tripTime: journey.outboundTime, returnDate: journey.returnDate, returnTime: journey.returnTime, returnJourney: returning, passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: true, isFromAirport: from, airportCode: airport.code, flightNumber: "BA1234", returnFlightNumber: "BA1234", termsAcceptedAt: new Date().toISOString(),
        // The website sends one choice per Belfast visit; Dublin's Meet & Greet is the booking-level option.
        terminalAccessChoices: belfastMeetGreet ? { [choiceKey]: "meet-greet" as const } : {} };
      const request = (acceptedFinalAmountGbp: number) => ({ paymentMethod: "FULL_ONLINE" as const, meetGreetSelected: meetGreet && pickupLeg === "outbound", booking: { ...booking, estimatedPrice: `£${acceptedFinalAmountGbp.toFixed(2)}` }, pickupPlaceId, dropoffPlaceId, quoteReceipt: quote.quoteReceipt, amount: quote.amount, acceptedFinalAmountGbp, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: origin + "/booking-confirmed/" });

      const pay = async (rule: MeetGreetPricingRule, amount: number) => { pageRule = rule; try { return await createPaymentCheckout(request(amount)); } finally { pageRule = WEBSITE_RULE; } };
      const before = checkouts;
      if (belfastMeetGreet) {
        // Neither page can be charged the other rule's amount.
        await assert.rejects(pay("on-top", earlierTotal), `${airport.code}: a page that totals on top cannot pay the earlier, lower amount`);
        await assert.rejects(pay("replaces-terminal-access", onTopTotal), `${airport.code}: a page that totals the earlier way is not charged more than it showed`);
        assert.equal(checkouts, before, "A refused amount never creates a checkout");
      }
      // With Meet & Greet, the payment is made by a page of each kind. At Dublin both pay the same.
      const rules: MeetGreetPricingRule[] = meetGreet ? ["replaces-terminal-access", "on-top"] : [WEBSITE_RULE];
      for (const rule of rules) {
        const onTop = rule === "on-top";
        // A clean store for each payment: the first booking would otherwise hold this collection time.
        store.clear(); store.set("owner:pricing-settings", JSON.stringify(pricing));
        const expected = totalBy(rule);
        const body = await pay(rule, expected);
        assert.ok(body.checkoutId); assert.equal(checkoutAmount, expected, `${airport.code}: the checkout is for the amount the page showed`);
        const pending = await getPendingCheckout(kv, body.checkoutId); assert.ok(pending);
        assert.equal(pending.amount, expected);
        const emailStart = emails.length;
        const confirmed = await finalizePaidCheckout({ env, checkoutId: body.checkoutId, booking: pending.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) });
        assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
        assert.equal(confirmed.amountPaid, `£${expected.toFixed(2)}`);
        assert.equal(confirmed.meetGreetFeeGbp, meetGreet ? fee : undefined);
        const paid = await getPaidBookingRecord(kv, confirmed.paymentReference);
        assert.equal(paid?.amount, expected); assert.equal(paid?.totalFare, expected);
        assert.equal(paid?.meetGreetFeeGbp, meetGreet ? fee : undefined, "The stored Meet & Greet price is the dashboard price");
        const sent = emails.slice(emailStart);
        const customerEmail = sent.find(email => email.to.includes(customer.email))!;
        const ownerEmail = sent.find(email => email.to.includes(env.BOOKING_TO_EMAIL))!;
        assert.ok(customerEmail.text.includes(`£${expected.toFixed(2)}`) && customerEmail.html?.includes(`£${expected.toFixed(2)}`), "The customer confirmation shows the amount paid");
        assert.ok(ownerEmail.text.includes(`£${expected.toFixed(2)}`));
        if (belfast) {
          const storedVisits = paid?.terminalAccessVisits ?? [];
          assert.equal(storedVisits.length, visits);
          assert.equal(round(storedVisits.reduce((sum, v) => sum + v.chargeGbp, 0)), round((paid?.outboundAirportAccessChargeGbp ?? 0) + (paid?.returnAirportAccessChargeGbp ?? 0)));
          for (const v of storedVisits) {
            const isMeetGreet = belfastMeetGreet && v.leg === pickupLeg && v.service === "pick-up";
            assert.equal(v.option, isMeetGreet ? "meet-greet" : "express");
            assert.equal(v.meetGreetFeeGbp, isMeetGreet ? fee : 0);
            // "on-top": the terminal charge stays on the Meet & Greet pickup. Earlier rule: it does not.
            assert.equal(v.expressFeeGbp, isMeetGreet && !onTop ? 0 : terminalPrice(airport.code), `${airport.code} ${v.leg} ${v.service}`);
          }
        }
        if (belfastMeetGreet) {
          assert.equal(pickupLeg === "return" ? paid?.returnAirportAccessOption : paid?.outboundAirportAccessOption, "meet-greet");
          assert.match(customerEmail.text, /Meet & Greet/);
          assert.ok(ownerEmail.text.includes(`MEET & GREET — ${ownerGbp(fee)} — DRIVER ENTERS TERMINAL`), "The owner alert shows the Meet & Greet price on its own");
          const terminal = `£${terminalPrice(airport.code).toFixed(2)}`;
          if (!onTop) {
            assert.doesNotMatch(ownerEmail.text, /TERMINAL ACCESS — /, "Earlier rule: no terminal charge on the Meet & Greet pickup");
          } else {
            assert.ok(ownerEmail.text.includes(`TERMINAL ACCESS — ${ownerGbp(terminalPrice(airport.code))} PAID`), "The owner alert shows the terminal charge kept on the Meet & Greet pickup");
            assert.ok(customerEmail.text.includes(`Terminal Access (pick-up) — ${terminal}`), "The customer confirmation shows the terminal charge kept on the Meet & Greet pickup");
            assert.ok(customerEmail.text.includes(`Meet & Greet: £${fee.toFixed(2)}`), "The invoice has Meet & Greet at its dashboard price");
          }
        }
        cases++;
      }
      // A deposit is worked out by the Worker from the total it has just checked, so it follows the
      // paying page's rule too. One-way Belfast pickups with Meet & Greet, a page of each kind.
      if (belfastMeetGreet && !returning) {
        for (const rule of rules) {
          store.clear(); store.set("owner:pricing-settings", JSON.stringify(pricing));
          store.set("booking:settings", JSON.stringify({ depositCash: DEPOSIT }));
          const expectedDeposit = calculateDepositCashQuote(totalBy(rule), DEPOSIT);
          assert.equal(expectedDeposit.eligible, true, "The deposit case must be one a deposit is offered for");
          assert.equal(expectedDeposit.totalFare, totalBy(rule));
          const beforeDeposit = checkouts;
          pageRule = rule;
          try {
            const body = await createPaymentCheckout({ ...request(totalBy(rule)), paymentMethod: "DEPOSIT_CASH", cashAgreementAccepted: true });
            assert.ok(body.checkoutId);
          } finally { pageRule = WEBSITE_RULE; }
          assert.equal(checkouts, beforeDeposit + 1);
          assert.equal(checkoutAmount, expectedDeposit.depositGbp, `${airport.code}: the deposit is the deposit on the total the page showed (${rule})`);
          assert.ok(checkoutAmount < totalBy(rule), "A deposit, not the whole fare, was taken");
          depositCases++;
        }
      }
    }
    // Per receipt mode: 12 without Meet & Greet; with it, Belfast International and Belfast City 3 pickups each and Dublin 2, each paid by both kinds of page (16).
    assert.equal(cases, 56, `cases: ${cases}`);
    assert.ok(websiteRequests >= cases + depositCases, "Every payment went through the website's own request");
    // Belfast International and Belfast City, one-way pickup, a page of each kind, with and without a signed receipt.
    assert.equal(depositCases, 8, `deposit cases: ${depositCases}`);
    ok(`D. ${cases} real quote → payment → paid booking → email cases with dashboard prices: the website pays the standard quoted fare plus Meet & Greet at Belfast International, Belfast City and Dublin; a page that was open before the release pays what it showed; neither can be charged the other amount; ${depositCases} deposit payments take the deposit on the total the page showed`);
    console.log(`PASS ${checks} groups`);
  } finally { globalThis.fetch = originalFetch; Date.now = originalNow; }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
