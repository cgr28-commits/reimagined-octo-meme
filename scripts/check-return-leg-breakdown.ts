/**
 * Return quotations: outbound and return amounts after the existing discount (issue #1390).
 *
 *   npm run test:safe -- scripts/check-return-leg-breakdown.ts
 *
 * Fictional figures only. The engine cases run the real quote calculator with its default settings,
 * then check that the two journey amounts add up to the amount the website would charge.
 */
import assert from "node:assert/strict";
import { calculatePointToPointQuote, calculateQuote } from "../src/lib/quote";
import { RETURN_JOURNEY_DISCOUNT_RATE } from "../shared/return-journey-discount";
import {
  allocateProportionally,
  buildReturnLegBreakdown,
  returnLegBreakdownFromEngineQuote,
  validateOwnerEnteredLegAmounts,
} from "../shared/return-leg-breakdown";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";

function check(name: string, run: () => void) {
  run();
  console.log(`OK  ${name}`);
}

function ok(result: ReturnType<typeof buildReturnLegBreakdown>) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<typeof result, { ok: true }>;
}

check("equal journeys: 5% off both, access kept in full, adds up to the whole-pound total", () => {
  // £76 + £76 = £152 vehicle fare, 5% = £7.60, + £3 access each way = £150.40, charged as £150.
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 150,
    outboundOneWayBeforeAccessGbp: 76,
    returnOneWayBeforeAccessGbp: 76,
    outboundAirportAccessGbp: 3,
    returnAirportAccessGbp: 3,
    returnDiscountRate: 0.05,
  }));
  assert.equal(legs.outbound.amountPence + legs.return.amountPence, 15000);
  assert.equal(legs.outbound.amountLabel, "£75");
  assert.equal(legs.return.amountLabel, "£75");
  assert.equal(legs.returnSavingLabel, "£7.60");
  assert.equal(legs.returnDiscountPercentLabel, "5%");
  assert.equal(legs.outbound.nonDiscountablePence, 300, "access is never discounted");
  assert.equal(legs.roundingPence, -40, "the total was rounded down by 40p");
});

check("different journeys: each keeps its own fare, tolls and access; never half of the total", () => {
  // Outbound £100 incl. £4 tolls (vehicle fare £96); return £131 incl. £9 tolls and parking (vehicle fare £122).
  // Vehicle fares £218, 5% = £10.90 -> £207.10; + £13 fixed + £5 access on the return only = £225.10 -> £225.
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 225,
    outboundOneWayBeforeAccessGbp: 100,
    returnOneWayBeforeAccessGbp: 131,
    outboundFixedGbp: 4,
    returnFixedGbp: 9,
    returnAirportAccessGbp: 5,
    returnDiscountRate: 0.05,
  }));
  assert.equal(legs.outbound.amountPence + legs.return.amountPence, 22500);
  assert.notEqual(legs.outbound.amountPence, 11250, "not half of the total");
  // £207.00 of discounted vehicle fare shared 96 : 122.
  assert.equal(legs.outbound.amountPence, 9116 + 400);
  assert.equal(legs.return.amountPence, 11584 + 900 + 500);
  assert.equal(legs.outbound.nonDiscountablePence, 400);
  assert.equal(legs.return.nonDiscountablePence, 1400);
  assert.equal(legs.outbound.discountSharePence + legs.return.discountSharePence, legs.totalFareDiscountPence);
  assert.equal(legs.returnSavingPence, 1090);
});

check("odd penny: goes to the larger remainder, and to the outbound journey on a tie", () => {
  assert.deepEqual(allocateProportionally(101, 50, 50), [51, 50], "tie: outbound takes the odd penny");
  assert.deepEqual(allocateProportionally(100, 1, 2), [33, 67], "larger remainder takes it");
  assert.deepEqual(allocateProportionally(100, 2, 1), [67, 33]);
  assert.deepEqual(allocateProportionally(0, 5, 5), [0, 0]);
  for (let total = 1; total <= 400; total += 1) {
    for (const [a, b] of [[1, 1], [3, 7], [7600, 8000], [9600, 12200], [1, 999]] as const) {
      const [x, y] = allocateProportionally(total, a, b);
      assert.equal(x + y, total, `${total} split ${a}:${b}`);
      assert.ok(Math.abs(x * (a + b) - total * a) < a + b, "within a penny of the exact share");
    }
  }
  // Equal journeys with pence kept: £45.25 each = £90.50, 5% = £4.53, leaving £85.97: an odd number of pennies.
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 85.97,
    outboundOneWayBeforeAccessGbp: 45.25,
    returnOneWayBeforeAccessGbp: 45.25,
    returnDiscountRate: 0.05,
    wholePoundTotal: false,
  }));
  assert.equal(legs.outbound.amountPence, 4299);
  assert.equal(legs.return.amountPence, 4298);
  assert.equal(legs.outbound.amountPence + legs.return.amountPence, 8597);
});

check("no discount: the two journeys at their own fares; no saving is stated", () => {
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 128,
    outboundOneWayBeforeAccessGbp: 58,
    returnOneWayBeforeAccessGbp: 69.6,
    returnDiscountRate: 0,
  }));
  assert.equal(legs.returnSavingPence, 0);
  assert.equal(legs.outbound.amountPence + legs.return.amountPence, 12800);
  // £127.60 rounded up to £128: the 40p of rounding is shared in proportion.
  assert.equal(legs.roundingPence, 40);
  assert.equal(legs.outbound.amountPence, 5818);
  assert.equal(legs.return.amountPence, 6982);
});

check("another discount on the eligible fare (owner's discretionary discount) is shared the same way", () => {
  // £80 + £80, 5% = £8 -> £152; owner takes a further £12 off -> £140.
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 140,
    outboundOneWayBeforeAccessGbp: 80,
    returnOneWayBeforeAccessGbp: 80,
    returnDiscountRate: 0.05,
    otherFareDiscountGbp: 12,
  }));
  assert.equal(legs.outbound.amountPence, 7000);
  assert.equal(legs.return.amountPence, 7000);
  assert.equal(legs.returnSavingPence, 800, "the return saving is still the return discount only");
  assert.equal(legs.totalFareDiscountPence, 2000);
});

check("fees that belong to one journey stay on that journey (Meet & Greet on the collection)", () => {
  const legs = ok(buildReturnLegBreakdown({
    payableTotalGbp: 167,
    outboundOneWayBeforeAccessGbp: 80,
    returnOneWayBeforeAccessGbp: 80,
    returnExtrasGbp: 15,
    returnDiscountRate: 0.05,
  }));
  assert.equal(legs.outbound.amountPence, 7600);
  assert.equal(legs.return.amountPence, 7600 + 1500);
});

check("nothing is invented: a total with no components, bad amounts, or amounts that do not add up", () => {
  assert.deepEqual(buildReturnLegBreakdown({ payableTotalGbp: 150 }), { ok: false, reason: "components_missing" });
  assert.deepEqual(
    buildReturnLegBreakdown({ payableTotalGbp: 150, outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: null }),
    { ok: false, reason: "components_missing" },
  );
  for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      buildReturnLegBreakdown({ payableTotalGbp: 150, outboundOneWayBeforeAccessGbp: bad, returnOneWayBeforeAccessGbp: 76 }),
      { ok: false, reason: "components_invalid" },
    );
  }
  assert.deepEqual(
    buildReturnLegBreakdown({ payableTotalGbp: 150, outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, returnDiscountRate: 1.2 }),
    { ok: false, reason: "components_invalid" },
  );
  // Fixed costs larger than the fare they are part of.
  assert.deepEqual(
    buildReturnLegBreakdown({ payableTotalGbp: 150, outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, outboundFixedGbp: 90 }),
    { ok: false, reason: "components_invalid" },
  );
  // A price floor, a special price or an owner-typed total: the components no longer explain the total.
  for (const total of [180, 120, 151, 149]) {
    assert.deepEqual(
      buildReturnLegBreakdown({ payableTotalGbp: total, outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, outboundAirportAccessGbp: 3, returnAirportAccessGbp: 3, returnDiscountRate: 0.05 }),
      { ok: false, reason: "components_do_not_reconcile" },
      `£${total}`,
    );
  }
  // With pence kept there is no whole-pound rounding to explain a difference.
  assert.deepEqual(
    buildReturnLegBreakdown({ payableTotalGbp: 86.2, outboundOneWayBeforeAccessGbp: 45.25, returnOneWayBeforeAccessGbp: 45.25, returnDiscountRate: 0.05, wholePoundTotal: false }),
    { ok: false, reason: "components_do_not_reconcile" },
  );
  assert.deepEqual(returnLegBreakdownFromEngineQuote({ returnJourney: false, outboundOneWayBeforeAccessGbp: 76 }, { payableTotalGbp: 76 }), { ok: false, reason: "components_missing" });
});

check("the saving already shown on the quotation is repeated, not a second figure", () => {
  const base = { payableTotalGbp: 150, outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, outboundAirportAccessGbp: 3, returnAirportAccessGbp: 3, returnDiscountRate: 0.05 };
  assert.equal(ok(buildReturnLegBreakdown({ ...base, displayedReturnSavingGbp: 7.61 })).returnSavingPence, 761, "a penny of rounding: use the figure shown");
  assert.equal(ok(buildReturnLegBreakdown({ ...base, displayedReturnSavingGbp: 12 })).returnSavingPence, 760, "a different figure is not the return discount: ignored");
});

// ---------------------------------------------------------------------------
// The real quote calculator (default settings): the two amounts always add up to the amount payable.
// ---------------------------------------------------------------------------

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

let engineCases = 0;
let unequalCases = 0;

check("airport returns from the real calculator: amounts add up to the amount payable, saving matches the breakdown", () => {
  for (const airport of ["BFS", "BHD", "DUB"] as const) {
    for (const vehicle of [SALOON, ESTATE]) {
      for (const miles of [6, 11.5, 18, 27.3, 41, 63.7, 98]) {
        for (const [returnDate, returnTime] of [[weekday, "15:30"], [saturday, "23:10"]] as const) {
          for (const access of [0, 3, 3.5]) {
            const quote = calculateQuote(
              customer.address, airport, vehicle, true,
              { outboundDate: weekday, outboundTime: "11:00", returnDate, returnTime },
              { distanceKm: miles * 1.609344, durationMinutes: miles * 1.6 }, false,
            );
            assert.ok(quote, `${airport} ${miles} miles`);
            const breakdown = composeWebsiteFareBreakdown({
              journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
              airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
              nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
              outboundAirportAccessChargeGbp: access,
              returnAirportAccessChargeGbp: access,
              returnJourney: true,
              preserveFixedFarePence: quote.preserveBfsMinimumPence,
            });
            const legs = ok(returnLegBreakdownFromEngineQuote(quote, {
              payableTotalGbp: breakdown.finalAmountPayableGbp,
              outboundAirportAccessGbp: access,
              returnAirportAccessGbp: access,
              returnDiscountRate: RETURN_JOURNEY_DISCOUNT_RATE,
              wholePoundTotal: !quote.preserveBfsMinimumPence,
              displayedReturnSavingGbp: breakdown.returnJourneySavingGbp,
            }));
            const payable = Math.round(breakdown.finalAmountPayableGbp * 100);
            assert.equal(legs.outbound.amountPence + legs.return.amountPence, payable, "adds up to the amount payable");
            assert.equal(legs.returnSavingPence, Math.round(breakdown.returnJourneySavingGbp * 100), "the same saving the breakdown shows");
            assert.ok(legs.outbound.amountPence > 0 && legs.return.amountPence > 0);
            const fixedOut = Math.round((quote.outboundFixedGbp ?? 0) * 100);
            const fixedBack = Math.round((quote.returnFixedGbp ?? 0) * 100);
            assert.equal(legs.outbound.nonDiscountablePence, fixedOut + Math.round(access * 100));
            assert.equal(legs.return.nonDiscountablePence, fixedBack + Math.round(access * 100));
            if (legs.outbound.eligibleFarePence !== legs.return.eligibleFarePence || fixedOut !== fixedBack) {
              unequalCases += 1;
              // The dearer journey before discount is never the cheaper one after it.
              const before = (leg: typeof legs.outbound) => leg.eligibleFarePence + leg.nonDiscountablePence;
              if (before(legs.return) > before(legs.outbound)) assert.ok(legs.return.amountPence >= legs.outbound.amountPence);
              if (before(legs.return) < before(legs.outbound)) assert.ok(legs.return.amountPence <= legs.outbound.amountPence);
            }
            engineCases += 1;
          }
        }
      }
    }
  }
  assert.ok(engineCases >= 200, `${engineCases} engine cases`);
  assert.ok(unequalCases >= 50, `${unequalCases} cases where the two journeys differ`);
});

check("address-to-address returns with cross-border tolls: tolls stay in full on each journey", () => {
  let cases = 0;
  for (const vehicle of [SALOON, ESTATE]) {
    for (const miles of [22, 54.4, 103]) {
      for (const tolls of [{ outboundGbp: 0, returnGbp: 0 }, { outboundGbp: 4, returnGbp: 4 }, { outboundGbp: 4, returnGbp: 14 }]) {
        const quote = calculatePointToPointQuote(
          customer.address, "10 Sample Street, Dublin", vehicle, true,
          { outboundDate: weekday, outboundTime: "09:00", returnDate: saturday, returnTime: "22:30" },
          { distanceKm: miles * 1.609344, durationMinutes: miles * 1.4 }, null, undefined, undefined,
          { tollAllowance: tolls },
        );
        assert.ok(quote);
        const breakdown = composeWebsiteFareBreakdown({
          journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
          dublinTollsGbp: quote.dublinTollsGbp ?? 0,
          nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
          returnJourney: true,
        });
        const legs = ok(returnLegBreakdownFromEngineQuote(quote, {
          payableTotalGbp: breakdown.finalAmountPayableGbp,
          returnDiscountRate: RETURN_JOURNEY_DISCOUNT_RATE,
          displayedReturnSavingGbp: breakdown.returnJourneySavingGbp,
        }));
        assert.equal(legs.outbound.amountPence + legs.return.amountPence, Math.round(breakdown.finalAmountPayableGbp * 100));
        assert.equal(legs.outbound.nonDiscountablePence, tolls.outboundGbp * 100);
        assert.equal(legs.return.nonDiscountablePence, tolls.returnGbp * 100);
        assert.ok(legs.return.amountPence > legs.outbound.amountPence, "the Saturday night journey is the dearer one");
        cases += 1;
      }
    }
  }
  assert.equal(cases, 18);
});

check("owner-typed price: journey amounts are shown only when they are real and add up exactly", () => {
  assert.equal(validateOwnerEnteredLegAmounts({ totalGbp: 240 }).ok, false);
  const none = validateOwnerEnteredLegAmounts({ totalGbp: 240, outboundGbp: "", returnGbp: null });
  assert.equal(!none.ok && none.reason, "not_entered");
  const good = validateOwnerEnteredLegAmounts({ totalGbp: 240, outboundGbp: "115.50", returnGbp: 124.5 });
  assert.ok(good.ok);
  assert.equal(good.outboundLabel, "£115.50");
  assert.equal(good.returnLabel, "£124.50");
  const short = validateOwnerEnteredLegAmounts({ totalGbp: 240, outboundGbp: 120, returnGbp: 119.99 });
  assert.equal(!short.ok && short.reason, "does_not_add_up");
  assert.match(!short.ok ? short.message : "", /£239\.99.*£240/);
  for (const bad of [{ outboundGbp: 240 }, { outboundGbp: 0, returnGbp: 240 }, { outboundGbp: "abc", returnGbp: 120 }, { outboundGbp: -10, returnGbp: 250 }, { outboundGbp: "120.555", returnGbp: 119.445 }]) {
    const result = validateOwnerEnteredLegAmounts({ totalGbp: 240, ...bad });
    assert.equal(!result.ok && result.reason, "invalid_amount", JSON.stringify(bad));
  }
});

console.log(`\nAll return journey amount checks passed (${engineCases + 18} calculator cases).`);
