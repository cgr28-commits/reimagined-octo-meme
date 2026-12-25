/**
 * Owner switch "Always include Belfast airport access charges" (owner, 19 Dec 2026).
 *
 * Off (default, and every saved setting today): pricing and saved settings are byte-identical to
 * before — the customer still chooses the free Long Stay area or Terminal Access.
 * On: every Belfast International / Belfast City pickup and drop-off gets the configured Terminal
 * Access charge, whatever the browser sends; Meet & Greet stays an optional pickup upgrade;
 * Dublin and Derry are unchanged; quick quotes (WhatsApp, phone, owner tool) lock it in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { airportVisitKey, listTerminalAccessVisits, quoteAirportAccessCharges } from "../shared/meet-greet";
import {
  defaultOwnerPricingSettings,
  diffOwnerPricingSettings,
  normalizeOwnerPricingSettings,
  toPublicOwnerPricingConfig,
  validateOwnerPricingInput,
} from "../shared/owner-pricing-config";
import { isTerminalAccessAlwaysIncluded } from "../shared/terminal-access-config";
import {
  combinedQuoteExpressHint,
  expressDropOffBreakdownLabel,
  expressFeeFor,
  expressQuoteExpressTitle,
  parseTerminalAccessFeesGbp,
  resolveExpressDropOff,
} from "../shared/express-drop-off";
import { resolveQuickQuoteCheckoutAmount } from "../shared/quick-quote";
import { buildMeetGreetOfferEmail, meetGreetUpgradePrice, terminalAccessPaidForPickup } from "../shared/meet-greet-upgrade";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";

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

const off = defaultOwnerPricingSettings();
const on = normalizeOwnerPricingSettings({ ...off, terminalAccess: { ...off.terminalAccess, alwaysIncluded: true } });
const feeFor = (code: string) => (code === "BFS" ? off.terminalAccess.bfsGbp : off.terminalAccess.bhdGbp);

check("Default is off and is not stored (saved settings unchanged)", () => {
  assert.equal(isTerminalAccessAlwaysIncluded(off.terminalAccess), false);
  assert.deepEqual(Object.keys(off.terminalAccess).sort(), ["bfsGbp", "bhdGbp"]);
  const roundTrip = normalizeOwnerPricingSettings(JSON.parse(JSON.stringify(off)));
  assert.deepEqual(roundTrip.terminalAccess, off.terminalAccess);
  assert.equal("alwaysIncluded" in roundTrip.terminalAccess, false);
  // Anything other than true is off, and is dropped.
  for (const value of [false, "true", 1, null, "yes"]) {
    const parsed = normalizeOwnerPricingSettings({ ...off, terminalAccess: { ...off.terminalAccess, alwaysIncluded: value } });
    assert.equal("alwaysIncluded" in parsed.terminalAccess, false, String(value));
  }
});

check("On is saved, validated, published to the quote form and logged in the change history", () => {
  assert.equal(validateOwnerPricingInput({ ...off, terminalAccess: { ...off.terminalAccess, alwaysIncluded: true } }).ok, true);
  assert.equal(on.terminalAccess.alwaysIncluded, true);
  assert.equal(on.terminalAccess.bfsGbp, off.terminalAccess.bfsGbp);
  assert.equal(on.terminalAccess.bhdGbp, off.terminalAccess.bhdGbp);
  assert.equal(toPublicOwnerPricingConfig(on).terminalAccess.alwaysIncluded, true);
  assert.equal("alwaysIncluded" in toPublicOwnerPricingConfig(off).terminalAccess, false);
  const diff = diffOwnerPricingSettings(off, on);
  const row = diff.find((r) => /Always include Belfast airport access/.test(r.setting));
  assert.ok(row, "change history row");
  assert.equal(row.oldValue, "OFF");
  assert.equal(row.newValue, "ON");
  assert.equal(diffOwnerPricingSettings(off, off).length, 0);
});

type Ctx = Parameters<typeof quoteAirportAccessCharges>[0];
const contexts: Array<{ name: string; ctx: Ctx }> = [];
for (const airportCode of ["BFS", "BHD"]) {
  for (const fromAirport of [true, false]) {
    for (const returnJourney of [false, true]) {
      contexts.push({ name: `${airportCode} ${fromAirport ? "pickup" : "drop-off"}${returnJourney ? " + return" : ""}`,
        ctx: { airportCode, fromAirport, returnJourney } });
    }
  }
}
for (const [pickupAirportCode, dropoffAirportCode] of [["BFS", "BHD"], ["BHD", "DUB"], ["DUB", "BFS"]]) {
  for (const returnJourney of [false, true]) {
    contexts.push({ name: `airport-to-airport ${pickupAirportCode}→${dropoffAirportCode}${returnJourney ? " + return" : ""}`,
      ctx: { isAirportToAirport: true, pickupAirportCode, dropoffAirportCode, returnJourney } });
  }
}

check("Off: exactly today's behaviour (free unless Terminal Access is chosen)", () => {
  for (const { name, ctx } of contexts) {
    const base = { ...ctx, fees: off.meetGreet, terminalAccessFees: off.terminalAccess };
    assert.equal(quoteAirportAccessCharges({ ...base, outboundChoice: "free", returnChoice: "free" }).airportAccessChargeGbp, 0, name);
    assert.equal(quoteAirportAccessCharges(base).airportAccessChargeGbp, 0, name);
    const visits = listTerminalAccessVisits(ctx);
    const express = quoteAirportAccessCharges({ ...base,
      visitChoices: Object.fromEntries(visits.map((v) => [airportVisitKey(v), "express" as const])) });
    assert.equal(express.airportAccessChargeGbp, visits.reduce((sum, v) => sum + feeFor(v.airportCode), 0), name);
  }
});

check("On: every Belfast visit is charged, whatever the browser asks for", () => {
  for (const { name, ctx } of contexts) {
    const visits = listTerminalAccessVisits(ctx);
    const expected = Math.round(visits.reduce((sum, v) => sum + feeFor(v.airportCode), 0) * 100) / 100;
    for (const choice of [undefined, "free", "express"] as const) {
      const quote = quoteAirportAccessCharges({ ...ctx, fees: on.meetGreet, terminalAccessFees: on.terminalAccess,
        outboundChoice: choice, returnChoice: choice,
        visitChoices: choice ? Object.fromEntries(visits.map((v) => [airportVisitKey(v), choice])) : undefined });
      assert.equal(quote.airportAccessChargeGbp, expected, `${name} / ${choice}`);
      assert.ok(quote.legs.filter((l) => l.airportCode === "BFS" || l.airportCode === "BHD").every((l) => l.option === "express"), name);
      assert.equal(quote.expressDropOffSelected, visits.length > 0, name);
    }
  }
});

check("On: each leg of a return is charged separately", () => {
  const quote = quoteAirportAccessCharges({ airportCode: "BFS", fromAirport: true, returnJourney: true,
    fees: on.meetGreet, terminalAccessFees: on.terminalAccess });
  assert.equal(quote.outboundAirportAccessChargeGbp, on.terminalAccess.bfsGbp);
  assert.equal(quote.returnAirportAccessChargeGbp, on.terminalAccess.bfsGbp);
});

check("On: uses the dashboard Terminal Access amounts", () => {
  const custom = { bfsGbp: 6.5, bhdGbp: 4.25, alwaysIncluded: true };
  assert.equal(quoteAirportAccessCharges({ airportCode: "BFS", fromAirport: false, terminalAccessFees: custom }).airportAccessChargeGbp, 6.5);
  assert.equal(quoteAirportAccessCharges({ airportCode: "BHD", fromAirport: true, terminalAccessFees: custom }).airportAccessChargeGbp, 4.25);
});

// Owner, 25 Dec 2026, replacing the 19 Dec rule this check held ("is not double-charged", Meet & Greet in
// place of the terminal charge): "The £15 upgrade should be additional to the standard quoted fare at all
// three airports. Existing airport access, parking and toll charges must remain applicable."
// The full rule is in scripts/check-meet-greet-on-top.ts.
check("On: Meet & Greet stays an optional pickup upgrade, charged on top of the terminal charge", () => {
  const visit = { leg: "outbound" as const, airportCode: "BFS", service: "pick-up" };
  const quote = quoteAirportAccessCharges({ airportCode: "BFS", fromAirport: true, fees: on.meetGreet,
    terminalAccessFees: on.terminalAccess, visitChoices: { [airportVisitKey(visit)]: "meet-greet" } });
  assert.equal(quote.airportAccessChargeGbp, on.terminalAccess.bfsGbp + on.meetGreet.bfsGbp);
  assert.equal(quote.expressDropOffFee, on.terminalAccess.bfsGbp);
  assert.equal(quote.meetGreetFeeGbp, on.meetGreet.bfsGbp);
});

check("Business Class is unchanged: terminal access is already in its fare, never added on top", () => {
  for (const airportCode of ["BFS", "BHD"]) {
    for (const fromAirport of [true, false]) {
      for (const terminalAccessFees of [off.terminalAccess, on.terminalAccess]) {
        const exec = quoteAirportAccessCharges({ airportCode, fromAirport, returnJourney: true, meetGreetIncluded: true,
          fees: on.meetGreet, terminalAccessFees });
        assert.equal(exec.airportAccessChargeGbp, 0, `${airportCode} ${fromAirport}`);
      }
    }
  }
});

check("On: Dublin and Derry are unchanged", () => {
  for (const airportCode of ["DUB", "LDY"]) {
    for (const fromAirport of [true, false]) {
      for (const terminalAccessFees of [off.terminalAccess, on.terminalAccess]) {
        assert.equal(quoteAirportAccessCharges({ airportCode, fromAirport, returnJourney: true, terminalAccessFees }).airportAccessChargeGbp, 0);
      }
    }
  }
});

// Wiring (source checks): every channel passes the owner settings through.
const read = (path: string) => readFileSync(path, "utf8");
check("Quick quotes (WhatsApp, phone, owner tool) add it and lock it in", () => {
  const handlers = read("workers/addresses/src/quick-quote-handlers.ts");
  assert.match(handlers, /const accessAlwaysAdded = terminalAccessAlwaysIncluded && !executivePayableIncludesAccess;/);
  assert.match(handlers, /selected: accessAlwaysAdded \|\| body\.expressDropOffSelected !== false/);
  assert.match(handlers, /terminalAccessIncluded: true/);
  assert.match(handlers, /terminalAccessFees: ownerPricing\.terminalAccess,\s*meetGreetIncluded: true/);
  const index = read("workers/addresses/src/index.ts");
  assert.match(index, /const customerExpressSelected = j\.terminalAccessIncluded === true \|\| parseCustomerExpressDropOffSelected\(/);
  for (const file of ["workers/addresses/src/voice-quote.ts", "workers/addresses/src/whatsapp-handlers.ts"]) {
    assert.match(read(file), /createPricedQuickQuote/, file);
  }
});

check("Website checkout, saved quotes and Smart Quote pass the owner Terminal Access settings", () => {
  assert.match(read("workers/addresses/src/index.ts"), /terminalAccessFees: pricing\.terminalAccess,/);
  assert.match(read("workers/addresses/src/saved-quote-handlers.ts"), /terminalAccessFees: input\.pricing\?\.terminalAccess,/);
  assert.match(read("workers/addresses/src/owner-fare-recommendation.ts"), /terminalAccessFees: pricing\.terminalAccess/);
  const card = read("src/components/QuoteCard.tsx");
  assert.match(card, /terminalAccessFees: publicPricing\.terminalAccess,/);
  assert.match(card, /freeAvailable=\{publicPricing\.terminalAccess\.alwaysIncluded !== true\}/);
  assert.match(card, /terminalIncluded=\{publicPricing\.terminalAccess\.alwaysIncluded === true\}/);
});

check("Worker copies of shared files are in sync", () => {
  for (const file of ["meet-greet.ts", "owner-pricing-config.ts", "terminal-access-config.ts", "quick-quote.ts", "express-drop-off.ts",
    "personal-quote.ts", "meet-greet-upgrade.ts"]) {
    assert.equal(read(`workers/addresses/shared/${file}`), read(`shared/${file}`), file);
  }
});

// ── Owner, 19 Dec 2026: the dashboard is the single source for every quotation channel ──
const dash = { bfsGbp: 6.5, bhdGbp: 4.25 };
check("Express resolver uses dashboard amounts (built-in only for older quotes)", () => {
  const bfsReturn = resolveExpressDropOff({ airportCode: "BFS", fromAirport: true, returnJourney: true, selected: true, feesGbp: dash });
  assert.equal(bfsReturn.feeGbp, 13);
  assert.ok(bfsReturn.legs.every((l) => l.feeIfSelectedGbp === 6.5));
  assert.equal(resolveExpressDropOff({ airportCode: "BHD", fromAirport: false, selected: true, feesGbp: dash }).feeGbp, 4.25);
  assert.equal(resolveExpressDropOff({ airportCode: "BFS", fromAirport: false, selected: true }).feeGbp, 5, "older quotes keep the built-in amount");
  for (const bad of [{ bfsGbp: -1, bhdGbp: 4 }, { bfsGbp: 5 }, { bfsGbp: NaN, bhdGbp: 4 }, null, "x"]) {
    assert.equal(parseTerminalAccessFeesGbp(bad), null);
  }
  assert.equal(expressFeeFor("DUB", dash), 0);
});

check("Quick-quote checkout charges the dashboard amounts stored on the quote", () => {
  const record = { id: "x", quotedAmount: 60.5, calculatedAmount: 54, pricingSource: "website-pricing-engine",
    journey: { airportCode: "BFS", fromAirport: false, returnJourney: false, expressDropOffSelected: true, expressDropOffFee: 6.5,
      terminalAccessFeesGbp: dash, terminalAccessIncluded: true } } as unknown as Parameters<typeof resolveQuickQuoteCheckoutAmount>[0];
  const priced = resolveQuickQuoteCheckoutAmount(record, true);
  assert.equal(priced.express.feeGbp, 6.5);
  assert.equal(priced.totalGbp, 60.5);
});

check("Customer and owner screens show the dashboard amount", () => {
  assert.match(expressQuoteExpressTitle("BFS", "drop-off", true, 6.5), /£6\.50/);
  assert.match(combinedQuoteExpressHint("BHD", 4.25), /£4\.25 Drop-Off \+ £4\.25 Pick-Up/);
  assert.match(expressDropOffBreakdownLabel("BFS", true, "pick-up", 6.5), /£6\.50/);
});

check("Every quotation channel is wired to the dashboard amounts", () => {
  const qq = read("workers/addresses/src/quick-quote-handlers.ts");
  assert.equal((qq.match(/feesGbp: ownerPricing\.terminalAccess,/g) ?? []).length, 2, "quick quote: both Express resolutions");
  assert.match(qq, /terminalAccessFeesGbp: \{ bfsGbp: ownerPricing\.terminalAccess\.bfsGbp, bhdGbp: ownerPricing\.terminalAccess\.bhdGbp \}/);
  assert.match(read("shared/quick-quote.ts"), /feesGbp: record\.journey\.terminalAccessFeesGbp,/);
  const wa = read("workers/addresses/src/whatsapp-handlers.ts");
  assert.equal((wa.match(/feesGbp: pricedJourney\.terminalAccessFeesGbp,/g) ?? []).length, 2, "WhatsApp");
  const pq = read("workers/addresses/src/personal-quote-handlers.ts");
  assert.match(pq, /feesGbp: terminalAccessFeesGbp,/);
  assert.match(pq, /feesGbp: stored\.terminalAccessFeesGbp,/);
  assert.match(read("workers/addresses/src/personal-quote-store.ts"), /terminalAccessFeesGbp: input\.terminalAccessFeesGbp/);
  assert.match(read("workers/addresses/src/profitability-handlers.ts"), /pricing\.terminalAccess,\n\s*\);/);
  assert.match(read("src/app/book-quote/BookQuoteCustomerClient.tsx"), /feesGbp: journey\.terminalAccessFeesGbp,/);
  assert.match(read("src/app/personal-quote/PersonalQuoteCustomerClient.tsx"), /feesGbp: quote\?\.terminalAccessFeesGbp,/);
  for (const file of ["src/app/quick-quote/QuickQuoteOwnerClient.tsx", "src/components/OwnerPersonalQuotesPanel.tsx"]) {
    const src = read(file);
    const calls = (src.match(/resolveExpressDropOff\(\{/g) ?? []).length;
    assert.equal((src.match(/feesGbp: dashboardTerminalAccess,/g) ?? []).length, calls, file);
    assert.match(src, /useDashboardTerminalAccessFees\(\)/, file);
  }
  // Voice (Olivia) and follow-ups price through createPricedQuickQuote, so they inherit the above.
  assert.match(read("workers/addresses/src/voice-quote.ts"), /createPricedQuickQuote/);
  // No quotation channel reads the built-in amounts directly any more.
  for (const file of ["workers/addresses/src/quick-quote-handlers.ts", "workers/addresses/src/personal-quote-handlers.ts",
    "workers/addresses/src/whatsapp-handlers.ts", "workers/addresses/src/voice-quote.ts", "workers/addresses/src/saved-quote-handlers.ts",
    "workers/addresses/src/profitability-handlers.ts", "src/components/OwnerPricingPanel.tsx", "src/components/QuoteCard.tsx"]) {
    assert.doesNotMatch(read(file), /EXPRESS_DROP_OFF_FEES_GBP|getExpressDropOffFeeGbp|DEFAULT_TERMINAL_ACCESS_FEES/, file);
  }
});

// ── Meet & Greet and terminal access ──
// 19 Dec 2026: Meet & Greet took the place of the terminal charge, switch on or off.
// 25 Dec 2026 (owner): with the switch on, the terminal charge is part of the standard fare and stays;
// Meet & Greet is charged on top of it. With the switch off nothing has changed.
const mgBooking = (over: Record<string, unknown>) => ({ ...over }) as Parameters<typeof meetGreetUpgradePrice>[0];
check("Meet & Greet at quote and checkout: on top of the terminal charge with the switch on, in place of a chosen one with it off", () => {
  for (const terminalAccessFees of [off.terminalAccess, on.terminalAccess, { ...dash, alwaysIncluded: true }]) {
    const q = quoteAirportAccessCharges({ airportCode: "BHD", fromAirport: true, returnJourney: true, fees: off.meetGreet, terminalAccessFees,
      visitChoices: { "outbound:BHD:pick-up": "meet-greet" } });
    const pickup = q.legs.find((l) => l.service === "pick-up")!;
    const kept = (terminalAccessFees as { alwaysIncluded?: boolean }).alwaysIncluded === true ? terminalAccessFees.bhdGbp : 0;
    assert.equal(pickup.expressFeeGbp, kept);
    assert.equal(pickup.chargeGbp, Math.round((kept + off.meetGreet.bhdGbp) * 100) / 100);
  }
});

check("Emailed Meet & Greet offer: the dashboard price with the switch on; with it off, terminal access already paid for that pickup comes off", () => {
  const pricing = { meetGreet: off.meetGreet };
  const paid = mgBooking({ terminalAccessVisits: [
    { leg: "outbound", service: "drop-off", airportCode: "BFS", option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 },
    { leg: "return", service: "pick-up", airportCode: "BFS", option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 },
  ] });
  assert.deepEqual(meetGreetUpgradePrice(paid, "return", "BFS", pricing), { amount: off.meetGreet.bfsGbp - 5, terminalAccessCreditGbp: 5 });
  // Owner, 25 Dec 2026: switch on, the offer is the dashboard price on top of the fare. Nothing comes off it.
  assert.deepEqual(meetGreetUpgradePrice(paid, "return", "BFS", { ...pricing, terminalAccess: on.terminalAccess }), { amount: off.meetGreet.bfsGbp, terminalAccessCreditGbp: 0 });
  // Drop-off terminal access is a different visit: no credit against a pickup it doesn't cover.
  assert.equal(terminalAccessPaidForPickup(paid, "outbound", "BFS"), 0);
  const free = mgBooking({ terminalAccessVisits: [{ leg: "outbound", service: "pick-up", airportCode: "BHD", option: "free", expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 }] });
  assert.deepEqual(meetGreetUpgradePrice(free, "outbound", "BHD", pricing), { amount: off.meetGreet.bhdGbp, terminalAccessCreditGbp: 0 });
  const legacy = mgBooking({ outboundAirportAccessOption: "express", outboundAirportAccessChargeGbp: 4 });
  assert.equal(meetGreetUpgradePrice(legacy, "outbound", "BHD", pricing).amount, off.meetGreet.bhdGbp - 4);
  const huge = mgBooking({ outboundAirportAccessOption: "express", outboundAirportAccessChargeGbp: 99 });
  assert.equal(meetGreetUpgradePrice(huge, "outbound", "BFS", pricing).amount, 0, "never negative");
  const mail = buildMeetGreetOfferEmail({ token: "t", paymentReference: "p", customerReference: "MAT-0000", leg: "return", airport: "BFS",
    amount: 10, terminalAccessCreditGbp: 5, pickupDate: "2027-01-10", pickupTime: "10:00", pickupLabel: "Belfast International Airport", dropoffLabel: "Example Road" }, "Test Customer");
  assert.match(mail.text, /£10\.00/);
  assert.match(mail.text, /already paid £5\.00 for terminal access/);
  assert.match(mail.html, /already paid £5\.00 for terminal access/);
  const handlers = read("workers/addresses/src/meet-greet-upgrade-handlers.ts");
  assert.match(handlers, /const price = meetGreetUpgradePrice\(booking, leg, airportCode, pricing\);/);
  assert.doesNotMatch(handlers, /amount: meetGreetFeeGbp\(/);
});

// ── Other fares: Business Class (above), returns (above), airport-to-airport (above) ──
check("Holiday / night surcharges and the return discount never touch the airport charge", () => {
  const base = { journeyFareBeforeAirportAccessGbp: 90, airportFixedCostsGbp: 0, returnJourney: true, returnDiscountRate: 0.05 };
  const without = composeWebsiteFareBreakdown({ ...base, nightWeekendSurchargeGbp: 30, airportAccessChargeGbp: 0 });
  const withAccess = composeWebsiteFareBreakdown({ ...base, nightWeekendSurchargeGbp: 30, airportAccessChargeGbp: 13,
    outboundAirportAccessChargeGbp: 6.5, returnAirportAccessChargeGbp: 6.5 });
  assert.equal(Math.round((withAccess.finalAmountPayableGbp - without.finalAmountPayableGbp) * 100) / 100, 13);
  const noSurcharge = composeWebsiteFareBreakdown({ ...base, nightWeekendSurchargeGbp: 0, airportAccessChargeGbp: 13 });
  const noSurchargeNoAccess = composeWebsiteFareBreakdown({ ...base, nightWeekendSurchargeGbp: 0, airportAccessChargeGbp: 0 });
  assert.equal(Math.round((noSurcharge.finalAmountPayableGbp - noSurchargeNoAccess.finalAmountPayableGbp) * 100) / 100, 13);
});

check("Smart Journey replaces only the journey fare; the airport charge is kept in full", () => {
  const index = read("workers/addresses/src/index.ts");
  assert.match(index, /standardFinalAmountGbp - shownTransferGbp\(receiptClaims\) \+ smartJourneyCheckout\.amountGbp/);
  // standardFinalAmountGbp is the normal fare including the access charge; the Smart Journey fare swaps the transfer part only.
});

check("Smart Quote recommendations use the same rule and dashboard settings", () => {
  assert.match(read("workers/addresses/src/owner-fare-recommendation.ts"), /terminalAccessFees: pricing\.terminalAccess, meetGreetIncluded: executive/);
});

console.log(`\n${checks} checks passed: Always include Belfast airport access charges.`);
