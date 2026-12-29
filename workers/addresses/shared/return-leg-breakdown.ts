/**
 * Return quotations: the outbound and return amounts after the existing discount (issue #1390).
 *
 * Read-only. This module prices nothing and changes nothing: it takes the fare components the quote
 * engine has already produced for a return journey and says how the amount already quoted divides
 * between the two journeys.
 *
 * Rules (owner request, 29 Dec 2026):
 * - Amounts come from each journey's own fare components, never from half of the total. The two
 *   journeys can differ in mileage, time-of-day pricing, airport access, tolls, dates and vehicle.
 * - The existing discount on the eligible (vehicle) fare is shared between the two journeys in
 *   proportion to their eligible fares, in whole pennies.
 * - Fees that are never discounted (tolls, parking, airport access, Meet & Greet) stay at full value
 *   on the journey they belong to.
 * - The two amounts always add up to the amount already quoted, to the penny. The whole-pound
 *   rounding the quote tool applies to the total is shared in the same proportion.
 * - When the components are missing, or do not explain the quoted total, nothing is returned. A
 *   journey amount is never invented.
 * - It fails closed. Every figure the split rests on has to be present: each journey's fare, its
 *   fixed costs, its airport access charge and the discount rate. A missing figure is never read as
 *   zero, because an older record that did not keep it would then be split as if it had none.
 *
 * Wording only: prices, percentages, eligibility, fees, availability, owner approval and checkout are
 * untouched.
 */

import { formatGbpAmount, gbpToPence, penceToGbp } from "./gbp";
import { formatReturnJourneyDiscountPercent } from "./return-journey-discount";

export type ReturnLegBreakdownInput = {
  /** The amount already quoted for both journeys together: what the customer pays. */
  payableTotalGbp: number;
  /**
   * Engine figures (`outboundOneWayBeforeAccessGbp` / `returnOneWayBeforeAccessGbp`): each journey's
   * fare before airport access and before the return discount. They include that journey's
   * time-of-day pricing, any flat vehicle supplement and its fixed costs.
   */
  outboundOneWayBeforeAccessGbp?: number | null;
  returnOneWayBeforeAccessGbp?: number | null;
  /**
   * Engine figures (`outboundFixedGbp` / `returnFixedGbp`): the fixed costs inside the fares above.
   * Never discounted. Required: pass 0 only when the quotation says the journey has none.
   */
  outboundFixedGbp?: number | null;
  returnFixedGbp?: number | null;
  /** Airport access charge added to each journey. Never discounted. Required: 0 only when the journey has none. */
  outboundAirportAccessGbp?: number | null;
  returnAirportAccessGbp?: number | null;
  /** Other charges that belong to one journey and are never discounted (Meet & Greet on that collection). */
  outboundExtrasGbp?: number | null;
  returnExtrasGbp?: number | null;
  /** The return discount rate the engine applied (0.05 for 5%). Required: 0 only when no return discount was applied. */
  returnDiscountRate?: number | null;
  /**
   * Any other amount already taken off the eligible fare of the whole booking (the owner's
   * discretionary Quick Quote discount, a promo code). Shared between the journeys like the return discount.
   */
  otherFareDiscountGbp?: number | null;
  /** False when the quoted total keeps its pence (fixed postcode fares). The quote tool otherwise rounds to whole pounds. */
  wholePoundTotal?: boolean;
  /** The saving the quotation already shows for the return discount, so every surface states the same figure. */
  displayedReturnSavingGbp?: number | null;
};

export type ReturnLegAmount = {
  leg: "outbound" | "return";
  /** What this journey comes to after the discount: the figure to show the customer. */
  amountPence: number;
  amountGbp: number;
  amountLabel: string;
  /** This journey's vehicle fare before any discount. */
  eligibleFarePence: number;
  /** This journey's share of the discount and of the whole-pound rounding of the total. */
  discountSharePence: number;
  /** Tolls, parking, airport access and other fees on this journey, at full value. */
  nonDiscountablePence: number;
};

export type ReturnLegBreakdownOmitReason =
  /** The quotation holds a total only, or lacks one of the figures the split rests on (an owner-typed price, an older record). */
  | "components_missing"
  /** A component is not a usable amount (negative, not a number, or fixed costs as large as the fare they sit in). */
  | "components_invalid"
  /** The components do not explain the quoted total (a price floor, a special price, a changed fare). */
  | "components_do_not_reconcile";

export type ReturnLegBreakdown =
  | {
      ok: true;
      outbound: ReturnLegAmount;
      return: ReturnLegAmount;
      totalPence: number;
      totalLabel: string;
      /** The return discount as a saving in pence (0 when there is none). */
      returnSavingPence: number;
      returnSavingLabel: string;
      /** "5%" */
      returnDiscountPercentLabel: string;
      /** Every reduction of the eligible fare taken together (return discount plus any other). */
      totalFareDiscountPence: number;
      /** Pence added or removed by rounding the total to whole pounds. */
      roundingPence: number;
    }
  | { ok: false; reason: ReturnLegBreakdownOmitReason };

/** Largest difference between the quoted total and its components that whole-pound rounding can explain. */
const WHOLE_POUND_ROUNDING_PENCE = 50;
/** One penny for the engine's own penny rounding of the discount. */
const PENNY_TOLERANCE = 1;

function amountPence(value: number | null | undefined): number | null {
  if (value == null) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return gbpToPence(amount);
}

function optionalPence(value: number | null | undefined): number | null {
  return value == null ? 0 : amountPence(value);
}

/**
 * Divide `total` between two shares in proportion to `a` and `b`, in whole pennies (largest
 * remainder). When the remainders are equal the odd penny goes to the first share (the outbound
 * journey), so the same inputs always give the same answer.
 */
export function allocateProportionally(total: number, a: number, b: number): [number, number] {
  const weight = a + b;
  if (!(weight > 0) || !(total > 0)) return [0, 0];
  const first = Math.floor((total * a) / weight);
  const second = Math.floor((total * b) / weight);
  const left = total - first - second;
  if (left <= 0) return [first, second];
  const firstRemainder = (total * a) % weight;
  const secondRemainder = (total * b) % weight;
  return firstRemainder >= secondRemainder ? [first + left, second] : [first, second + left];
}

/** The outbound and return amounts after discount, or the reason none can be shown. */
export function buildReturnLegBreakdown(input: ReturnLegBreakdownInput): ReturnLegBreakdown {
  // Fail closed: a missing figure is "missing", never zero.
  const required = [
    input.outboundOneWayBeforeAccessGbp,
    input.returnOneWayBeforeAccessGbp,
    input.outboundFixedGbp,
    input.returnFixedGbp,
    input.outboundAirportAccessGbp,
    input.returnAirportAccessGbp,
    input.returnDiscountRate,
  ];
  if (required.some((value) => value == null)) return { ok: false, reason: "components_missing" };
  const payable = amountPence(input.payableTotalGbp);
  const outboundBeforeAccess = amountPence(input.outboundOneWayBeforeAccessGbp);
  const returnBeforeAccess = amountPence(input.returnOneWayBeforeAccessGbp);
  const outboundFixed = amountPence(input.outboundFixedGbp);
  const returnFixed = amountPence(input.returnFixedGbp);
  const outboundAccess = amountPence(input.outboundAirportAccessGbp);
  const returnAccess = amountPence(input.returnAirportAccessGbp);
  const outboundExtras = optionalPence(input.outboundExtrasGbp);
  const returnExtras = optionalPence(input.returnExtrasGbp);
  const otherDiscount = optionalPence(input.otherFareDiscountGbp);
  const rate = Number(input.returnDiscountRate);
  if (
    payable == null || outboundBeforeAccess == null || returnBeforeAccess == null ||
    outboundFixed == null || returnFixed == null || outboundAccess == null || returnAccess == null ||
    outboundExtras == null || returnExtras == null || otherDiscount == null ||
    !Number.isFinite(rate) || rate < 0 || rate >= 1
  ) {
    return { ok: false, reason: "components_invalid" };
  }

  const outboundEligible = outboundBeforeAccess - outboundFixed;
  const returnEligible = returnBeforeAccess - returnFixed;
  if (!(payable > 0) || !(outboundEligible > 0) || !(returnEligible > 0)) {
    return { ok: false, reason: "components_invalid" };
  }

  const eligible = outboundEligible + returnEligible;
  const outboundFees = outboundFixed + outboundAccess + outboundExtras;
  const returnFees = returnFixed + returnAccess + returnExtras;
  const expectedReturnDiscount = Math.round(eligible * rate);
  const expected = eligible - expectedReturnDiscount - otherDiscount + outboundFees + returnFees;
  const rounding = payable - expected;
  const allowed = (input.wholePoundTotal === false ? 0 : WHOLE_POUND_ROUNDING_PENCE) + PENNY_TOLERANCE;
  if (Math.abs(rounding) > allowed) {
    return { ok: false, reason: "components_do_not_reconcile" };
  }

  // What is left of the eligible fares once every discount and the rounding of the total are in.
  const discountedEligible = payable - outboundFees - returnFees;
  if (!(discountedEligible > 0) || discountedEligible > eligible + allowed) {
    return { ok: false, reason: "components_do_not_reconcile" };
  }
  const [outboundShare, returnShare] = allocateProportionally(discountedEligible, outboundEligible, returnEligible);

  const leg = (name: "outbound" | "return", share: number, eligibleFare: number, fees: number): ReturnLegAmount => {
    const pence = share + fees;
    return {
      leg: name,
      amountPence: pence,
      amountGbp: penceToGbp(pence),
      amountLabel: formatGbpAmount(penceToGbp(pence)),
      eligibleFarePence: eligibleFare,
      discountSharePence: eligibleFare - share,
      nonDiscountablePence: fees,
    };
  };

  // Prefer the saving the quotation already shows, as long as it is the same discount to the penny or two.
  const displayed = amountPence(input.displayedReturnSavingGbp ?? null);
  const returnSavingPence =
    displayed != null && Math.abs(displayed - expectedReturnDiscount) <= 2 * PENNY_TOLERANCE ? displayed : expectedReturnDiscount;

  return {
    ok: true,
    outbound: leg("outbound", outboundShare, outboundEligible, outboundFees),
    return: leg("return", returnShare, returnEligible, returnFees),
    totalPence: payable,
    totalLabel: formatGbpAmount(penceToGbp(payable)),
    returnSavingPence,
    returnSavingLabel: formatGbpAmount(penceToGbp(returnSavingPence)),
    returnDiscountPercentLabel: formatReturnJourneyDiscountPercent(rate),
    totalFareDiscountPence: eligible - discountedEligible,
    roundingPence: rounding,
  };
}

/**
 * The quote engine's own response (`/quote/calculate`, the quote card's `QuoteResult`) for a return
 * journey, with the access charges and the amount payable the quotation shows.
 */
export type EngineReturnQuoteParts = {
  /** True only when the quotation is known to be a return. Anything else gives no journey amounts. */
  returnJourney?: boolean | null;
  outboundOneWayBeforeAccessGbp?: number | null;
  returnOneWayBeforeAccessGbp?: number | null;
  outboundFixedGbp?: number | null;
  returnFixedGbp?: number | null;
};

export function returnLegBreakdownFromEngineQuote(
  quote: EngineReturnQuoteParts,
  shown: Omit<
    ReturnLegBreakdownInput,
    "outboundOneWayBeforeAccessGbp" | "returnOneWayBeforeAccessGbp" | "outboundFixedGbp" | "returnFixedGbp"
  >,
): ReturnLegBreakdown {
  // The caller has to say this is a return quotation. A record that does not say so is not guessed at.
  if (quote.returnJourney !== true) return { ok: false, reason: "components_missing" };
  return buildReturnLegBreakdown({
    ...shown,
    outboundOneWayBeforeAccessGbp: quote.outboundOneWayBeforeAccessGbp,
    returnOneWayBeforeAccessGbp: quote.returnOneWayBeforeAccessGbp,
    outboundFixedGbp: quote.outboundFixedGbp,
    returnFixedGbp: quote.returnFixedGbp,
  });
}

/**
 * An owner-typed return price has a total and nothing else. If the owner chooses to type the two
 * journey amounts as well, they are shown only when they are real amounts that add up to the total
 * exactly. Otherwise the quotation shows the total for both journeys and no journey amounts.
 */
export type OwnerEnteredLegAmounts =
  | { ok: true; outboundPence: number; returnPence: number; outboundLabel: string; returnLabel: string; totalLabel: string }
  | { ok: false; reason: "not_entered" | "invalid_amount" | "does_not_add_up"; message: string };

export function validateOwnerEnteredLegAmounts(input: {
  totalGbp: number;
  outboundGbp?: number | string | null;
  returnGbp?: number | string | null;
}): OwnerEnteredLegAmounts {
  const blank = (value: unknown) => value == null || String(value).trim() === "";
  if (blank(input.outboundGbp) && blank(input.returnGbp)) {
    return { ok: false, reason: "not_entered", message: "No journey amounts entered: the quotation shows the total for both journeys." };
  }
  const total = amountPence(input.totalGbp);
  const parse = (value: unknown) => (blank(value) || !/^\d+(\.\d{1,2})?$/.test(String(value).trim()) ? null : amountPence(Number(value)));
  const outbound = parse(input.outboundGbp);
  const back = parse(input.returnGbp);
  if (total == null || !(total > 0) || outbound == null || back == null || !(outbound > 0) || !(back > 0)) {
    return { ok: false, reason: "invalid_amount", message: "Enter both journey amounts in pounds and pence, each above £0." };
  }
  if (outbound + back !== total) {
    const label = (pence: number) => formatGbpAmount(penceToGbp(pence));
    return {
      ok: false,
      reason: "does_not_add_up",
      message: `The two journeys come to ${label(outbound + back)}, but the price is ${label(total)}. They must add up exactly.`,
    };
  }
  const label = (pence: number) => formatGbpAmount(penceToGbp(pence));
  return { ok: true, outboundPence: outbound, returnPence: back, outboundLabel: label(outbound), returnLabel: label(back), totalLabel: label(total) };
}
