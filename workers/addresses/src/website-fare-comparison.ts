/**
 * The meter comparison that goes with a website quote (issue #1405). Off until the owner turns on
 * "Website quote screen" (Message Centre → Fare explanation), and only for the four festive dates.
 *
 * It prices nothing and looks nothing up. The fare, the road route and the city of each end are the
 * ones this same quote was priced on, and the caller asks only when the server measured that route
 * itself and signed the fare. A distance or fare sent by a browser is never used. Any doubt, any
 * failure and any price that is not the ordinary fare gives no comparison, and the quote is unchanged.
 */
import { buildWebsiteFareComparison, explainQuickQuote, isFestiveQuotation, type ExplainableQuotation } from "../shared/fare-explanation";
import { fareExplanationFigures } from "../shared/fare-explanation-settings";
import { isExecutiveVehicle } from "../shared/executive-vehicle";
import type { CityEnd } from "../shared/belfast-dublin-ends";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import { ownerPricingEngineOptions, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { postcodeFareHasPence } from "../shared/postcode-pricing";
import { formatQuickQuoteAmount, type QuickQuoteAirportCode } from "../shared/quick-quote";
import { RETURN_JOURNEY_DISCOUNT_RATE } from "../shared/return-journey-discount";
import type { WebsiteFareComparison } from "../shared/website-fare-comparison";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { quickQuoteFareParts, readFareExplanationSettings } from "./fare-explanation";

export type WebsiteQuoteFacts = {
  pricing: OwnerPricingSettings;
  /** The quote reply: the engine's figures, and `diagnostics` with the server's own route. */
  quote: Record<string, unknown> & {
    amount: number;
    vehicleType: string;
    journeyFareGbp?: number;
    airportFixedCostsGbp?: number;
    nightWeekendSurchargeGbp?: number;
    dublinTollsGbp?: number;
    preserveBfsMinimumPence?: boolean;
  };
  journey: {
    pickupAddress: string;
    dropoffAddress: string;
    outboundDate: string;
    outboundTime: string;
    returnJourney: boolean;
    returnDate?: string;
    returnTime?: string;
    passengers: number;
    suitcases: number;
  };
  airports: {
    airportCode: string | null;
    fromAirport: boolean;
    isAirportToAirport: boolean;
    pickupAirportCode?: string | null;
    dropoffAirportCode?: string | null;
  };
  cities: { pickup: CityEnd | null; dropoff: CityEnd | null };
  /** `exp` of the receipt signed with this same quote, in seconds. The comparison ends with it, never later. */
  receiptExp: number;
};

/** The ordinary price of this quote as the quote page shows it. Also what the 10% offer is worked out from (#1407). */
export function standardWebsitePayable(facts: Pick<WebsiteQuoteFacts, "pricing" | "quote" | "journey" | "airports">) {
  const { quote, journey, airports, pricing } = facts;
  // The standard amount payable for this quote, composed as the quote page and the payment step do.
  // With no optional extras: a customer who adds one has a different total, and no comparison.
  const access = quoteAirportAccessCharges({
    ...airports,
    returnJourney: journey.returnJourney,
    outboundChoice: "free",
    returnChoice: "free",
    fees: pricing.meetGreet,
    terminalAccessFees: pricing.terminalAccess,
  });
  const returnDiscountRate = ownerPricingEngineOptions(pricing).returnDiscountRate ?? RETURN_JOURNEY_DISCOUNT_RATE;
  const keepsPence =
    quote.preserveBfsMinimumPence === true ||
    postcodeFareHasPence({
      enabled: pricing.saloonFormula?.enabled === true ? false : pricing.postcodePricingEnabled,
      rules: pricing.postcodeRules,
      context: {
        address: airports.fromAirport ? journey.dropoffAddress : journey.pickupAddress,
        airportCode: airports.airportCode ?? "",
        fromAirport: airports.fromAirport,
      },
      vehicle: quote.vehicleType,
      estateSupplement: pricing.estate.upliftGbp,
      returnJourney: journey.returnJourney,
    });
  const breakdown = composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
    dublinTollsGbp: quote.dublinTollsGbp ?? 0,
    airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
    airportAccessChargeGbp: access.airportAccessChargeGbp,
    outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
    returnAirportAccessChargeGbp: access.returnAirportAccessChargeGbp,
    returnJourney: journey.returnJourney,
    returnDiscountRate,
    preserveFixedFarePence: keepsPence,
  });
  return { access, returnDiscountRate, keepsPence, breakdown };
}

export async function websiteFareComparison(
  store: KVNamespace | undefined,
  facts: WebsiteQuoteFacts,
  now: Date = new Date(Date.now()),
): Promise<WebsiteFareComparison | null> {
  try {
    const { quote, journey, airports } = facts;
    if (!isFestiveQuotation(journey) || isExecutiveVehicle(quote.vehicleType)) return null;
    const settings = await readFareExplanationSettings(store);
    if (settings.website !== "on") return null;

    const { access, returnDiscountRate, keepsPence, breakdown } = standardWebsitePayable(facts);
    const totalGbp = breakdown.finalAmountPayableGbp;

    const validUntil = new Date(facts.receiptExp * 1000).toISOString();
    const quotation: ExplainableQuotation = {
      journey: {
        ...journey,
        airportCode: (airports.isAirportToAirport ? undefined : airports.airportCode ?? undefined) as QuickQuoteAirportCode | undefined,
        fromAirport: airports.fromAirport,
        vehicleType: quote.vehicleType,
      },
      pricingSource: "website-pricing-engine",
      fareParts: quickQuoteFareParts(
        { payload: quote },
        {
          outboundAccessGbp: access.outboundAirportAccessChargeGbp,
          returnAccessGbp: access.returnAirportAccessChargeGbp,
          returnDiscountRate,
          wholePoundTotal: !keepsPence,
          // Where the driver starts is not part of this panel, so it is not worked out for it.
          travelInFare: false,
          pickupCity: facts.cities.pickup,
          dropoffCity: facts.cities.dropoff,
        },
      ),
      quotedAmount: totalGbp,
      quotedAmountLabel: formatQuickQuoteAmount(totalGbp),
      discountType: "none",
      discountAmount: 0,
      status: "open",
      expiresAt: validUntil,
    };
    const explanation = explainQuickQuote(quotation, "festive_quotation", { basis: "instant", now, ...fareExplanationFigures(settings) });
    return explanation ? buildWebsiteFareComparison(explanation, { totalGbp, validUntil }) : null;
  } catch (error) {
    console.warn("[website-fare-comparison] not shown", error instanceof Error ? error.message : error);
    return null;
  }
}
