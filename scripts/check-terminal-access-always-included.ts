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

check("On: Meet & Greet stays an optional pickup upgrade and is not double-charged", () => {
  const visit = { leg: "outbound" as const, airportCode: "BFS", service: "pick-up" };
  const quote = quoteAirportAccessCharges({ airportCode: "BFS", fromAirport: true, fees: on.meetGreet,
    terminalAccessFees: on.terminalAccess, visitChoices: { [airportVisitKey(visit)]: "meet-greet" } });
  assert.equal(quote.airportAccessChargeGbp, on.meetGreet.bfsGbp);
  assert.equal(quote.expressDropOffFee, 0);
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
  for (const file of ["meet-greet.ts", "owner-pricing-config.ts", "terminal-access-config.ts", "quick-quote.ts"]) {
    assert.equal(read(`workers/addresses/shared/${file}`), read(`shared/${file}`), file);
  }
});

console.log(`\n${checks} checks passed: Always include Belfast airport access charges.`);
