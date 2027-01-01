/**
 * The two journey amounts of a return on the website quote (issue #1390).
 *
 * Read-only. It prices nothing: it takes the figures the quote service returned for each journey
 * and the price breakdown the quote card already shows, and says how the amount payable divides
 * between the outbound and the return journey (shared/return-leg-breakdown.ts).
 *
 * It fails closed. No amounts are given unless
 * - the quote is a return and the breakdown on screen is for a return,
 * - the fare on screen is the quote service's own (not a provisional price worked out in the page),
 * - all four of the service's figures for the two journeys are present, and
 * - they explain the amount payable in the breakdown, to within its whole-pound rounding.
 * A Business Class minimum, a special price or anything else the figures do not explain therefore
 * shows the breakdown as it is today, with no journey rows.
 */

import { RETURN_JOURNEY_DISCOUNT_RATE } from "../../shared/return-journey-discount";
import { returnLegBreakdownFromEngineQuote, type ReturnLegBreakdown } from "../../shared/return-leg-breakdown";
import type { WebsiteFareBreakdown } from "../../shared/website-fare-breakdown";

/** The quote service's figures for each journey of a return (`/quote/calculate`). */
export type WebsiteReturnLegFigures = {
  outboundOneWayBeforeAccessGbp?: number;
  returnOneWayBeforeAccessGbp?: number;
  outboundFixedGbp?: number;
  returnFixedGbp?: number;
};

const pence = (gbp: number) => Math.round(Number(gbp) * 100);

/**
 * Null when journey amounts do not apply at all (a one-way, no breakdown, no reply from the quote
 * service yet). Otherwise the result, which is `ok: false` with its reason when the figures are
 * missing or do not explain the amount payable.
 */
export function websiteReturnJourneyAmounts(input: {
  returnJourney: boolean;
  /** The breakdown the card shows: its amount payable is what the two journeys must add up to. */
  breakdown: WebsiteFareBreakdown | null | undefined;
  /** The quote service's reply for the fare on screen. Null while only a provisional price is shown. */
  serverFareParts: WebsiteReturnLegFigures | null | undefined;
  /** The return discount rate the breakdown was built with (the published setting, if any). */
  returnDiscountRate: number | null | undefined;
}): ReturnLegBreakdown | null {
  const { breakdown, serverFareParts } = input;
  if (input.returnJourney !== true || !breakdown || breakdown.returnJourney !== true || !serverFareParts) return null;

  // Each journey's own airport charge: together they must be the whole charge in the breakdown.
  const outboundAccessGbp = breakdown.outboundAirportAccessChargeGbp;
  const returnAccessGbp = breakdown.returnAirportAccessChargeGbp;
  if (pence(outboundAccessGbp) + pence(returnAccessGbp) !== pence(breakdown.airportAccessChargeGbp)) {
    return { ok: false, reason: "components_do_not_reconcile" };
  }

  // The same rate the breakdown used: the published setting, or the standard rate when none is published.
  const rate = Number.isFinite(input.returnDiscountRate) ? Number(input.returnDiscountRate) : RETURN_JOURNEY_DISCOUNT_RATE;
  // The breakdown rounds the transfer fare to whole pounds unless the fare keeps its pence. When
  // it has pence there was no rounding, so the figures must explain the total to the penny.
  const transferPence = pence(breakdown.finalAmountPayableGbp) - pence(breakdown.airportAccessChargeGbp);

  return returnLegBreakdownFromEngineQuote(
    {
      returnJourney: true,
      outboundOneWayBeforeAccessGbp: serverFareParts.outboundOneWayBeforeAccessGbp,
      returnOneWayBeforeAccessGbp: serverFareParts.returnOneWayBeforeAccessGbp,
      outboundFixedGbp: serverFareParts.outboundFixedGbp,
      returnFixedGbp: serverFareParts.returnFixedGbp,
    },
    {
      payableTotalGbp: breakdown.finalAmountPayableGbp,
      outboundAirportAccessGbp: outboundAccessGbp,
      returnAirportAccessGbp: returnAccessGbp,
      returnDiscountRate: rate,
      // An applied promo code comes off the vehicle fares like any other fare discount.
      otherFareDiscountGbp: breakdown.promoCodeSavingGbp > 0 ? breakdown.promoCodeSavingGbp : 0,
      wholePoundTotal: transferPence % 100 === 0,
      displayedReturnSavingGbp: breakdown.returnJourneySavingGbp,
    },
  );
}
