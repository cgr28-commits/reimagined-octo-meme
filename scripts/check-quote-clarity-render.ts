/**
 * Rendered checks for the #1390 components and the fictional preview scenarios.
 *
 *   npm run test:safe -- scripts/check-quote-clarity-render.ts
 *
 * The components are rendered to HTML (not read as source). They are not mounted on any page yet:
 * the last check holds that, so nothing a customer or the owner sees can change by merging them.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { validateOwnerEnteredLegAmounts } from "../shared/return-leg-breakdown";
import { OwnerJourneyAmountsNote, QuoteValuePanel, ReturnJourneyAmounts } from "../src/components/QuoteClarity";
import { QUOTE_CLARITY_SCENARIOS as S, scenarioClarity } from "./lib/quote-clarity-scenarios";

// The site's components use the classic JSX transform when run under tsx.
(globalThis as unknown as { React: typeof React }).React = React;

function check(name: string, run: () => void) {
  run();
  console.log(`OK  ${name}`);
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const pence = (label: string) => Math.round(Number(label.replace("£", "")) * 100);

check("the fictional scenarios are consistent: the website breakdown, the quoted total and the two journeys agree", () => {
  for (const scenario of Object.values(S)) {
    const clarity = scenarioClarity(scenario);
    if (scenario.breakdown) {
      assert.equal(scenario.breakdown.finalAmountPayableGbp, scenario.input.fixedTotalGbp, `${scenario.id}: amount payable`);
      assert.ok(clarity.legs?.ok, `${scenario.id}: journey amounts`);
      assert.equal(clarity.legs.outbound.amountPence + clarity.legs.return.amountPence, Math.round(scenario.input.fixedTotalGbp * 100), scenario.id);
      assert.equal(clarity.legs.returnSavingPence, Math.round(scenario.breakdown.returnJourneySavingGbp * 100), `${scenario.id}: saving`);
    }
    // Fictional people and example.com-style data only: the guard's conventions.
    assert.match(scenario.facts.join(" "), /fictional|Public landmarks/i, scenario.id);
  }
});

check("the two journey rows: amounts from the components, adding up to the amount payable", () => {
  const clarity = scenarioClarity(S.lisburnReturn);
  const html = renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs: clarity.legs, outboundWhen: S.lisburnReturn.outboundWhen, returnWhen: S.lisburnReturn.returnWhen }));
  const shown = text(html);
  assert.match(shown, /^Your two journeys after your 5% return discount Outbound · Wed 10 Feb, 9:30am £39\.10 Return · Wed 17 Feb, 9:15pm £42\.90 Together £82, the amount payable\. Each journey includes its own airport charges and tolls\.$/);
  const amounts = [...html.matchAll(/data-return-journey-amount="(outbound|return)".*?<dd[^>]*>(£[\d.]+)<\/dd>/g)].map((m) => pence(m[2]!));
  assert.deepEqual(amounts, [3910, 4290]);
  assert.equal(amounts[0]! + amounts[1]!, 8200);
  assert.equal((html.match(/data-return-journey-amount=/g) ?? []).length, 2);

  // Different fixed costs each way (tolls out; tolls and parking back).
  const dublin = text(renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs: scenarioClarity(S.dublinReturn).legs })));
  assert.match(dublin, /Outbound £190\.25 Return £204\.75 Together £395, the amount payable\./);
});

check("no discount: no discount is mentioned; no fees: no fees are mentioned", () => {
  const clarity = scenarioClarity(S.lisburnReturn, {
    fixedTotalGbp: 80, returnDiscountRate: 0, displayedReturnSavingGbp: 0, outboundAirportAccessGbp: 0, returnAirportAccessGbp: 0,
  });
  const shown = text(renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs: clarity.legs })));
  assert.equal(shown, "Your two journeys Outbound £38 Return £42 Together £80, the amount payable.");
});

check("nothing is rendered when the journey amounts cannot be shown", () => {
  const empty = (legs: Parameters<typeof ReturnJourneyAmounts>[0]["legs"]) => renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs }));
  assert.equal(empty(null), "");
  assert.equal(empty(undefined), "");
  assert.equal(empty({ ok: false, reason: "components_missing" }), "");
  assert.equal(empty({ ok: false, reason: "components_do_not_reconcile" }), "");
  assert.equal(empty(scenarioClarity(S.ownerTypedReturn).legs), "", "an owner-typed total has no journey amounts");
  assert.equal(empty(scenarioClarity(S.dublinNewYear).legs), "", "a one-way has none");
});

check("the light version for white surfaces never uses emerald as small text", () => {
  const html = renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs: scenarioClarity(S.lisburnReturn).legs, tone: "light" }));
  assert.doesNotMatch(html, /text-emerald|text-white|quote-secondary/);
  assert.match(html, /text-\[#071C38\]/);
});

check("owner-typed price: total only, journey amounts that add up, and amounts that do not", () => {
  const render = (input: Parameters<typeof validateOwnerEnteredLegAmounts>[0]) =>
    renderToStaticMarkup(createElement(OwnerJourneyAmountsNote, { totalLabel: "£240", entered: validateOwnerEnteredLegAmounts(input) }));
  const none = render({ totalGbp: 240 });
  assert.equal(text(none), "What the customer sees Fixed return fare £240 for both journeys. No amount is shown for each journey.");
  assert.doesNotMatch(none, /role="alert"/);
  const good = text(render({ totalGbp: 240, outboundGbp: "115", returnGbp: "125" }));
  assert.equal(good, "What the customer sees Fixed return fare £240. Outbound £115; return £125. ✓ The two journeys add up to £240.");
  const bad = render({ totalGbp: 240, outboundGbp: "115", returnGbp: "120" });
  assert.match(bad, /role="alert"[^>]*>The two journeys come to £235, but the price is £240\. They must add up exactly\./);
  assert.match(text(bad), /Fixed return fare £240 for both journeys\. No amount is shown for each journey\./, "the customer still sees only the total");
  assert.doesNotMatch(text(bad), /Outbound £115/);
});

check("the value panel: reassurance, then the price, then the labelled estimate, then the benefits", () => {
  const message = scenarioClarity(S.newryNewYear).message;
  const html = renderToStaticMarkup(createElement(QuoteValuePanel, { message }));
  const shown = text(html);
  const order = ["Book with confidence", "once your booking is confirmed your collection is guaranteed", "Your fixed fare is £186.", "Metered taxi estimate (for information)", "For comparison,", "Rate 4 (Christmas and New Year)", "around £181–£199", "tolls and airport charges excluded", "not a quote", "Our agreed fare covers", "Live driver updates"];
  let from = 0;
  for (const part of order) {
    const at = shown.indexOf(part, from);
    assert.ok(at >= 0, `"${part}" after position ${from} in: ${shown.slice(0, 160)}…`);
    from = at;
  }
  assert.doesNotMatch(shown, /cheaper|save money|Wi-?Fi/i);
  assert.equal(shown.match(/guarantee/gi)?.length, 1, "only of a confirmed booking");
  // A journey across the border has no estimate block at all: the panel is the reassurance, the price and the benefits.
  const crossBorder = renderToStaticMarkup(createElement(QuoteValuePanel, { message: scenarioClarity(S.dublinNewYear).message }));
  assert.doesNotMatch(crossBorder, /data-quote-meter-estimate|Metered taxi estimate|tariff/);
  assert.match(text(crossBorder), /^Book with confidence Our service runs 24\/7, and once your booking is confirmed.*Your fixed fare is £300\./);
  // A quotation whose fixed fare is above the estimate still shows it: a fair comparison whichever is higher, with no claim either way.
  const dear = renderToStaticMarkup(createElement(QuoteValuePanel, { message: scenarioClarity(S.lisburnReturnDear).message, tone: "light" }));
  assert.match(dear, /data-quote-meter-estimate/);
  assert.match(text(dear), /Your fixed return fare is £122, including your 5% return discount \(a saving of £6\.10\)\. Outbound £58\.15; return £63\.85\./);
  assert.match(text(dear), /maximum-meter fare is around £74–£90 for both journeys/);
  assert.doesNotMatch(text(dear), /cheaper|save money|less than/i);
  // The setting that leaves it out removes the whole block.
  const omitted = renderToStaticMarkup(createElement(QuoteValuePanel, { message: scenarioClarity(S.lisburnReturnDear, { comparisonWhenFixedAbove: "omit" }).message, tone: "light" }));
  assert.doesNotMatch(omitted, /data-quote-meter-estimate|Metered taxi estimate/);
});

check("mounted in one place only: the two journey rows in the website price breakdown; the estimate and the value panel nowhere", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const file = path.join(dir, name);
      return statSync(file).isDirectory() ? walk(file) : /\.(tsx?|mjs)$/.test(name) ? [file] : [];
    });
  const files = walk("src").filter((file) => !file.endsWith(path.join("components", "QuoteClarity.tsx")));
  const using = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(file, "utf8"))).sort();
  // The journey rows (website step of the integrated draft): the breakdown component shows them,
  // and one small module works them out from the quote service's figures.
  assert.deepEqual(using(/QuoteClarity|return-leg-breakdown/), [path.join("src", "components", "QuoteFareTrust.tsx"), path.join("src", "lib", "website-return-legs.ts")]);
  const breakdown = readFileSync(path.join("src", "components", "QuoteFareTrust.tsx"), "utf8");
  assert.match(breakdown, /import \{ ReturnJourneyAmounts \} from "\.\/QuoteClarity";/);
  // The meter estimate, the value message and the owner's note are not on any page: each is a later, separate step.
  assert.deepEqual(using(/quote-clarity|quote-value-message|ni-taxi-meter|QuoteValuePanel|OwnerJourneyAmountsNote/), [], "connecting these is a separate, owner-approved change");
});

console.log("\nAll quotation clarity render checks passed.");
