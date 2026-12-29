/**
 * The two journey rows on the website quote (issue #1390).
 *
 *   npm run test:safe -- scripts/check-website-return-legs.ts
 *
 * Runs the real quote calculator, composes the price breakdown the way the quote card does, and
 * renders the real breakdown component. Checks that the rows appear only when the outbound and
 * return amounts add up to the "Amount payable" on screen, to the penny, and that everything else
 * (a one-way, a provisional price, an older reply without the fixed-cost figures, a Business Class
 * minimum, an extra line such as Meet & Greet) leaves the breakdown exactly as it is today.
 *
 * Fictional customers and journeys only. Nothing is sent and no outside service is called.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RETURN_JOURNEY_DISCOUNT_RATE } from "../shared/return-journey-discount";
import type { WebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { ReturnJourneyAmounts } from "../src/components/QuoteClarity";
import { PromotionalPriceBreakdown, buildOpenWebsiteFareBreakdown } from "../src/components/QuoteFareTrust";
import { calculatePointToPointQuote, calculateQuote } from "../src/lib/quote";
import { websiteReturnJourneyAmounts, type WebsiteReturnLegFigures } from "../src/lib/website-return-legs";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";

// The site's components use the classic JSX transform when run under tsx.
(globalThis as unknown as { React: typeof React }).React = React;

function check(name: string, run: () => void) {
  run();
  console.log(`OK  ${name}`);
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const pence = (gbp: number) => Math.round(gbp * 100);
const label = (penceAmount: number) => (penceAmount % 100 === 0 ? `£${penceAmount / 100}` : `£${(penceAmount / 100).toFixed(2)}`);
const render = (props: Parameters<typeof PromotionalPriceBreakdown>[0]) => renderToStaticMarkup(createElement(PromotionalPriceBreakdown, props));
const amountPayable = (html: string) => {
  const match = /data-breakdown-amount-payable[^>]*>.*?<dd[^>]*>(£[\d.,]+)<\/dd>/.exec(html);
  assert.ok(match, "the breakdown shows an Amount payable row");
  return match[1]!;
};
const rowAmounts = (html: string) =>
  [...html.matchAll(/data-return-journey-amount="(outbound|return)".*?<dd[^>]*>£([\d.]+)<\/dd>/g)].map((m) => pence(Number(m[2])));

const customer = fictionalCustomer(0);
const weekday = standardFareTestDate(12, "11:00");
/** The Saturday after the standard weekday: weekend pricing applies to that journey only. */
const saturday = (() => {
  const at = new Date(`${weekday}T12:00:00Z`);
  do at.setUTCDate(at.getUTCDate() + 1); while (at.getUTCDay() !== 6);
  return at.toISOString().slice(0, 10);
})();
const SALOON = "Standard Saloon (1–4 passengers)" as const;
const ESTATE = "Estate Car (1–4 passengers)" as const;

type EngineQuote = NonNullable<ReturnType<typeof calculateQuote>>;

/** What the quote card keeps of the quote service's reply for the two journeys. */
const partsOf = (quote: EngineQuote): WebsiteReturnLegFigures => ({
  outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
  returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
  outboundFixedGbp: quote.outboundFixedGbp,
  returnFixedGbp: quote.returnFixedGbp,
});

/** The breakdown as QuoteCard builds it for a return (`openWebsiteFareBreakdown`). */
function cardBreakdown(quote: EngineQuote, access: { outbound: number; return: number }, extra: Partial<Parameters<typeof buildOpenWebsiteFareBreakdown>[0]> = {}): WebsiteFareBreakdown {
  return buildOpenWebsiteFareBreakdown({
    preserveFixedFarePence: Boolean(quote.preserveBfsMinimumPence),
    journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
    dublinTollsGbp: quote.dublinTollsGbp ?? 0,
    airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
    airportAccessChargeGbp: access.outbound + access.return,
    outboundAirportAccessChargeGbp: access.outbound,
    returnAirportAccessChargeGbp: access.return,
    returnJourney: true,
    returnDiscountRate: RETURN_JOURNEY_DISCOUNT_RATE,
    ...extra,
  });
}

const legsFor = (quote: EngineQuote, breakdown: WebsiteFareBreakdown, parts: WebsiteReturnLegFigures | null = partsOf(quote)) =>
  websiteReturnJourneyAmounts({ returnJourney: true, breakdown, serverFareParts: parts, returnDiscountRate: RETURN_JOURNEY_DISCOUNT_RATE });

function airportReturn(airport: "BFS" | "BHD" | "DUB" = "BFS", miles = 18, returnDate = saturday, returnTime = "23:10", vehicle: typeof SALOON | typeof ESTATE = SALOON): EngineQuote {
  const quote = calculateQuote(
    customer.address, airport, vehicle, true,
    { outboundDate: weekday, outboundTime: "11:00", returnDate, returnTime },
    { distanceKm: miles * 1.609344, durationMinutes: miles * 1.6 }, false,
  );
  assert.ok(quote, `${airport} ${miles} miles`);
  return quote;
}

let cases = 0;
let unequal = 0;

check("airport returns from the real calculator: the two rows add up to the Amount payable on screen, to the penny", () => {
  for (const airport of ["BFS", "BHD", "DUB"] as const) {
    for (const vehicle of [SALOON, ESTATE]) {
      for (const miles of [6, 11.5, 18, 27.3, 41, 63.7, 98]) {
        for (const [returnDate, returnTime] of [[weekday, "15:30"], [saturday, "23:10"]] as const) {
          // Airport charges: none, the same both ways, or on one journey only (Express chosen one way).
          for (const access of [{ outbound: 0, return: 0 }, { outbound: 3, return: 3 }, { outbound: 3.5, return: 0 }, { outbound: 0, return: 5 }]) {
            const quote = airportReturn(airport, miles, returnDate, returnTime, vehicle);
            const breakdown = cardBreakdown(quote, access);
            const legs = legsFor(quote, breakdown);
            assert.ok(legs?.ok, `${airport} ${vehicle} ${miles} miles ${returnDate}: ${JSON.stringify(legs)}`);
            const payable = pence(breakdown.finalAmountPayableGbp);
            assert.equal(legs.outbound.amountPence + legs.return.amountPence, payable);
            assert.equal(legs.returnSavingPence, pence(breakdown.returnJourneySavingGbp), "the saving the breakdown already shows");
            assert.equal(legs.outbound.nonDiscountablePence, pence(quote.outboundFixedGbp ?? 0) + pence(access.outbound));
            assert.equal(legs.return.nonDiscountablePence, pence(quote.returnFixedGbp ?? 0) + pence(access.return));
            const html = render({ breakdown, returnJourneyLegs: legs, alwaysShow: true });
            const shown = rowAmounts(html);
            assert.equal(shown.length, 2, "an outbound row and a return row");
            assert.equal(shown[0]! + shown[1]!, payable, "the rows add up");
            assert.equal(amountPayable(html), label(payable), "the same Amount payable as today");
            assert.ok(text(html).includes(`Together ${label(payable)}, the amount payable.`));
            if (legs.outbound.amountPence !== legs.return.amountPence) unequal += 1;
            cases += 1;
          }
        }
      }
    }
  }
  assert.equal(cases, 336);
  assert.ok(unequal >= 150, `${unequal} cases where the two journeys differ`);
});

check("address-to-address returns with tolls each way: the tolls stay on their own journey", () => {
  let seen = 0;
  for (const tolls of [{ outboundGbp: 0, returnGbp: 0 }, { outboundGbp: 4, returnGbp: 4 }, { outboundGbp: 4, returnGbp: 14 }]) {
    for (const miles of [22, 54.4, 103]) {
      const quote = calculatePointToPointQuote(
        customer.address, "10 Sample Street, Dublin", SALOON, true,
        { outboundDate: weekday, outboundTime: "09:00", returnDate: saturday, returnTime: "22:30" },
        { distanceKm: miles * 1.609344, durationMinutes: miles * 1.4 }, null, undefined, undefined,
        { tollAllowance: tolls },
      );
      assert.ok(quote);
      const breakdown = cardBreakdown(quote, { outbound: 0, return: 0 });
      const legs = legsFor(quote, breakdown);
      assert.ok(legs?.ok, JSON.stringify(legs));
      assert.equal(legs.outbound.amountPence + legs.return.amountPence, pence(breakdown.finalAmountPayableGbp));
      assert.equal(legs.outbound.nonDiscountablePence, tolls.outboundGbp * 100);
      assert.equal(legs.return.nonDiscountablePence, tolls.returnGbp * 100);
      assert.ok(legs.return.amountPence > legs.outbound.amountPence, "the Saturday night journey is the dearer one");
      seen += 1;
    }
  }
  assert.equal(seen, 9);
});

check("the rows sit under Amount payable and change nothing else in the breakdown", () => {
  const quote = airportReturn("BFS", 18);
  const breakdown = cardBreakdown(quote, { outbound: 3, return: 3 });
  const legs = legsFor(quote, breakdown);
  assert.ok(legs?.ok);
  const before = render({ breakdown, alwaysShow: true });
  const after = render({ breakdown, returnJourneyLegs: legs, alwaysShow: true });
  assert.doesNotMatch(before, /data-return-journey-amounts/, "without the figures the breakdown is today's breakdown");
  // Take the rows out and what is left is today's markup, character for character.
  const rows = renderToStaticMarkup(createElement(ReturnJourneyAmounts, { legs }));
  assert.ok(rows.startsWith("<div") && after.includes(rows), "the rows are one block");
  assert.equal(after.replace(rows, ""), before);
  assert.ok(after.indexOf("data-breakdown-amount-payable") < after.indexOf("data-return-journey-amounts"), "under Amount payable");
  const shown = text(rows);
  assert.match(shown, /^Your two journeys after your 5% return discount Outbound £[\d.]+ Return £[\d.]+ Together £\d+, the amount payable\. Each journey includes its own airport charges and tolls\.$/);
  // On navy the rows use white and the quote card's secondary ink, never emerald for small text.
  assert.doesNotMatch(rows, /text-emerald/);
  // Every line of text is a p, dt or dd: the elements the site's light quote surfaces recolour. A
  // coloured span would stay pale grey on the white breakdown box (seen on the desktop home page).
  assert.doesNotMatch(rows, /<span class="[^"]*(?:quote-secondary|text-white)/);
  assert.equal((rows.match(/<p class="[^"]*quote-secondary/g) ?? []).length, 2, "the discount note and the total line");
});

check("fails closed: a one-way, a provisional price, or a reply without the fixed-cost figures shows no rows", () => {
  const quote = airportReturn("BFS", 18);
  const breakdown = cardBreakdown(quote, { outbound: 3, return: 3 });
  const rate = RETURN_JOURNEY_DISCOUNT_RATE;
  // Not a return, or no breakdown on screen.
  assert.equal(websiteReturnJourneyAmounts({ returnJourney: false, breakdown, serverFareParts: partsOf(quote), returnDiscountRate: rate }), null);
  assert.equal(websiteReturnJourneyAmounts({ returnJourney: true, breakdown: null, serverFareParts: partsOf(quote), returnDiscountRate: rate }), null);
  assert.equal(websiteReturnJourneyAmounts({ returnJourney: true, breakdown: { ...breakdown, returnJourney: false }, serverFareParts: partsOf(quote), returnDiscountRate: rate }), null);
  // Only a provisional price worked out in the page: the quote service has not replied.
  for (const parts of [null, undefined]) {
    assert.equal(websiteReturnJourneyAmounts({ returnJourney: true, breakdown, serverFareParts: parts, returnDiscountRate: rate }), null);
  }
  // A reply kept before the card stored the fixed-cost figures, or with any one figure missing.
  for (const missing of ["outboundOneWayBeforeAccessGbp", "returnOneWayBeforeAccessGbp", "outboundFixedGbp", "returnFixedGbp"] as const) {
    const parts = { ...partsOf(quote), [missing]: undefined };
    const legs = legsFor(quote, breakdown, parts);
    assert.deepEqual(legs, { ok: false, reason: "components_missing" }, missing);
    assert.doesNotMatch(render({ breakdown, returnJourneyLegs: legs, alwaysShow: true }), /data-return-journey-amounts/, missing);
  }
  assert.equal(render({ breakdown, returnJourneyLegs: null, alwaysShow: true }), render({ breakdown, alwaysShow: true }));
});

check("fails closed: figures for a different fare, a Business Class minimum, or an access charge that is not split", () => {
  const quote = airportReturn("BFS", 18);
  const other = airportReturn("BFS", 41);
  const breakdown = cardBreakdown(quote, { outbound: 3, return: 3 });
  // The reply for another journey (a longer one) against this breakdown.
  assert.deepEqual(legsFor(quote, breakdown, partsOf(other)), { ok: false, reason: "components_do_not_reconcile" });
  // A breakdown for another amount against this reply.
  assert.deepEqual(legsFor(quote, { ...breakdown, finalAmountPayableGbp: breakdown.finalAmountPayableGbp + 7 }), { ok: false, reason: "components_do_not_reconcile" });
  // A Business Class minimum that lifts the amount payable above what the two fares explain.
  const floored = cardBreakdown(quote, { outbound: 3, return: 3 }, {
    businessClassMinimumFareGbp: 400,
    outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
    returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
  });
  assert.ok(floored.finalAmountPayableGbp > breakdown.finalAmountPayableGbp + 50, "the minimum applies");
  const flooredLegs = legsFor(quote, floored);
  assert.deepEqual(flooredLegs, { ok: false, reason: "components_do_not_reconcile" });
  assert.doesNotMatch(render({ breakdown: floored, returnJourneyLegs: flooredLegs, alwaysShow: true }), /data-return-journey-amounts/);
  // A minimum that does not bind changes nothing.
  const notBinding = cardBreakdown(quote, { outbound: 3, return: 3 }, {
    businessClassMinimumFareGbp: 10,
    outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
    returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
  });
  assert.equal(notBinding.finalAmountPayableGbp, breakdown.finalAmountPayableGbp);
  assert.ok(legsFor(quote, notBinding)?.ok);
  // An airport charge in the total that is not given for each journey.
  const unsplit = { ...breakdown, outboundAirportAccessChargeGbp: 0, returnAirportAccessChargeGbp: 0 };
  assert.deepEqual(legsFor(quote, unsplit), { ok: false, reason: "components_do_not_reconcile" });
  // The discount rate has to be the one the fare was priced with.
  assert.deepEqual(
    websiteReturnJourneyAmounts({ returnJourney: true, breakdown, serverFareParts: partsOf(quote), returnDiscountRate: 0 }),
    { ok: false, reason: "components_do_not_reconcile" },
  );
  // No published rate: the standard rate, as the breakdown itself uses.
  assert.ok(websiteReturnJourneyAmounts({ returnJourney: true, breakdown, serverFareParts: partsOf(quote), returnDiscountRate: undefined })?.ok);
});

check("the rows are shown only beside the total they add up to: an extra line such as Meet & Greet hides them", () => {
  const quote = airportReturn("DUB", 98);
  const breakdown = cardBreakdown(quote, { outbound: 0, return: 0 });
  const legs = legsFor(quote, breakdown);
  assert.ok(legs?.ok);
  assert.match(render({ breakdown, returnJourneyLegs: legs, alwaysShow: true }), /data-return-journey-amounts/);
  const withExtra = render({ breakdown, returnJourneyLegs: legs, alwaysShow: true, extraLines: [{ label: "Meet & Greet · Dublin Airport", gbp: 15 }] });
  assert.equal(amountPayable(withExtra), label(pence(breakdown.finalAmountPayableGbp) + 1500));
  assert.doesNotMatch(withExtra, /data-return-journey-amounts/, "they would not add up to the Amount payable shown");
  // Rows worked out for another breakdown are not shown against this one.
  const dearer = cardBreakdown(airportReturn("DUB", 103), { outbound: 0, return: 0 });
  assert.notEqual(dearer.finalAmountPayableGbp, breakdown.finalAmountPayableGbp);
  assert.doesNotMatch(render({ breakdown: dearer, returnJourneyLegs: legs, alwaysShow: true }), /data-return-journey-amounts/);
  // A one-way breakdown never shows them.
  assert.doesNotMatch(render({ breakdown: { ...breakdown, returnJourney: false }, returnJourneyLegs: legs, alwaysShow: true }), /data-return-journey-amounts/);
});

check("a promo code on a return with no return discount, and a fare that keeps its pence", () => {
  // £60 out and £70 back, no return discount published, a 10% code: £130 - £13 = £117.
  const parts = { outboundOneWayBeforeAccessGbp: 60, returnOneWayBeforeAccessGbp: 70, outboundFixedGbp: 0, returnFixedGbp: 0 };
  const promo = buildOpenWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: 130, returnJourney: true, returnDiscountRate: 0,
    promoCode: { code: "EXAMPLE10", discountRate: 0.1, minimumVehicleFareGbp: 0 },
  });
  assert.equal(promo.promoCodeStatus, "applied");
  assert.equal(promo.finalAmountPayableGbp, 117);
  const legs = websiteReturnJourneyAmounts({ returnJourney: true, breakdown: promo, serverFareParts: parts, returnDiscountRate: 0 });
  assert.ok(legs?.ok);
  assert.deepEqual([legs.outbound.amountPence, legs.return.amountPence], [5400, 6300]);
  assert.equal(legs.returnSavingPence, 0);
  const html = render({ breakdown: promo, returnJourneyLegs: legs, alwaysShow: true });
  assert.match(text(html), /Your two journeys Outbound £54 Return £63 Together £117, the amount payable\.$/);
  // With the 5% return discount a code is not stacked, and the rows are the return's own.
  const quote = airportReturn("BFS", 18);
  const blocked = cardBreakdown(quote, { outbound: 3, return: 3 }, { promoCode: { code: "EXAMPLE10", discountRate: 0.1, minimumVehicleFareGbp: 0 } });
  assert.equal(blocked.promoCodeStatus, "not_with_return_discount");
  assert.ok(legsFor(quote, blocked)?.ok);
  // A fare that keeps its pence (fixed postcode fares): no rounding is left to explain a difference.
  const kept = buildOpenWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: 85.97, returnJourney: true, returnDiscountRate: 0.05, preserveFixedFarePence: true });
  assert.equal(kept.finalAmountPayableGbp, 85.97);
  const exact = { outboundOneWayBeforeAccessGbp: 45.25, returnOneWayBeforeAccessGbp: 45.25, outboundFixedGbp: 0, returnFixedGbp: 0 };
  const keptLegs = websiteReturnJourneyAmounts({ returnJourney: true, breakdown: kept, serverFareParts: exact, returnDiscountRate: 0.05 });
  assert.ok(keptLegs?.ok);
  assert.deepEqual([keptLegs.outbound.amountPence, keptLegs.return.amountPence], [4299, 4298]);
  assert.deepEqual(
    websiteReturnJourneyAmounts({ returnJourney: true, breakdown: kept, serverFareParts: { ...exact, returnOneWayBeforeAccessGbp: 45.5 }, returnDiscountRate: 0.05 }),
    { ok: false, reason: "components_do_not_reconcile" },
  );
});

check("the quote card: the quote service's own figures only, at the four places a return's breakdown is its total", () => {
  const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
  const api = readFileSync("src/lib/quick-quote-api.ts", "utf8");
  // The reply's two fixed-cost figures are kept, for the chosen vehicle and for the others.
  assert.match(api, /outboundFixedGbp: Number\(payload\.outboundFixedGbp\)/);
  assert.match(api, /returnFixedGbp: Number\(payload\.returnFixedGbp\)/);
  for (const source of ["alternate", "result"]) {
    assert.ok(card.includes(`{ outboundFixedGbp: ${source}.outboundFixedGbp }`), `${source}: outbound fixed costs`);
    assert.ok(card.includes(`{ returnFixedGbp: ${source}.returnFixedGbp }`), `${source}: return fixed costs`);
  }
  // Worked out once, from the quote service's reply for the fare on screen, never from a provisional price.
  const memo = /const returnJourneyLegs = useMemo\(([\s\S]*?)\n  \);/.exec(card);
  assert.ok(memo, "one place works the amounts out");
  assert.match(memo[1]!, /serverFareParts: currentServerFareParts,/);
  assert.match(memo[1]!, /breakdown: openWebsiteFareBreakdown,/);
  assert.doesNotMatch(memo[1]!, /liveQuote/);
  assert.equal((card.match(/websiteReturnJourneyAmounts\(/g) ?? []).length, 1);
  // Passed to the breakdown in four places: the expanded breakdown, the price card, and the home
  // page return breakdown on a phone and on a desktop.
  assert.equal((card.match(/returnJourneyLegs=\{returnJourneyLegs\}/g) ?? []).length, 4);
  const blocks = card.split("<PromotionalPriceBreakdown").slice(1).map((block) => block.slice(0, block.indexOf("/>")));
  assert.equal(blocks.length, 6);
  const withRows = blocks.filter((block) => block.includes("returnJourneyLegs"));
  assert.equal(withRows.length, 4);
  // Not the checkout breakdown, whose total can carry Meet & Greet, and not the guide price.
  const checkout = blocks.find((block) => block.includes("bookingMeetGreetActive"));
  assert.ok(checkout && !checkout.includes("returnJourneyLegs"));
  assert.doesNotMatch(card.slice(card.indexOf("This is a guide price only"), card.indexOf("This is a guide price only") + 600), /returnJourneyLegs/);
  // No price is worked out here: the card's breakdown, total and checkout code do not read the rows.
  // The name appears where it is declared and twice in each of the four props, and nowhere else.
  assert.equal((card.match(/returnJourneyLegs/g) ?? []).length, 1 + 4 * 2, "declared once, passed four times, used nowhere else");
});

console.log(`\nAll website journey row checks passed (${cases + 9} calculator cases).`);
