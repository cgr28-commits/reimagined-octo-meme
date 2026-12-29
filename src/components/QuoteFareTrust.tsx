/**
 * Compact fixed-price trust + promotional savings presentation for the quote tool.
 * Emerald visual language only — never sale-banner styling.
 */

import { partnerDiscountRowLabel } from "../../shared/website-promo-pricing";
import {
  composeWebsiteFareBreakdown,
  customerFacingFareBreakdown,
  formatGbpFare,
  type WebsiteFareBreakdown,
} from "../../shared/website-fare-breakdown";
import {
  expressAirportLegendLabel,
  expressAvoidedChargeMessage,
  type ExpressAirportService,
} from "../../shared/express-drop-off";

export function buildOpenWebsiteFareBreakdown(input: {
  journeyFareBeforeAirportAccessGbp: number;
  dublinTollsGbp?: number;
  airportFixedCostsGbp?: number;
  airportAccessChargeGbp?: number;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
  nightWeekendSurchargeGbp?: number;
  nightWeekendSurchargeLabel?: string;
  nightWeekendSurchargeExplanation?: string;
  returnJourney?: boolean;
  returnOfferDiscountRate?: number;
  businessClassMinimumFareGbp?: number;
  outboundOneWayBeforeAccessGbp?: number;
  returnOneWayBeforeAccessGbp?: number;
  returnDiscountRate?: number;
  preserveFixedFarePence?: boolean;
  /** Applied email promo code (vehicle fare only; ignored below its minimum fare). */
  promoCode?: { code: string; discountRate: number; minimumVehicleFareGbp: number } | null;
  /** Accommodation guest discount rate, once the Worker has approved it for this journey. */
  partnerDiscountRate?: number | null;
}): WebsiteFareBreakdown {
  return composeWebsiteFareBreakdown({
    preserveFixedFarePence: input.preserveFixedFarePence,
    journeyFareBeforeAirportAccessGbp: input.journeyFareBeforeAirportAccessGbp,
    dublinTollsGbp: input.dublinTollsGbp ?? 0,
    airportFixedCostsGbp: input.airportFixedCostsGbp ?? 0,
    airportAccessChargeGbp: input.airportAccessChargeGbp ?? 0,
    outboundAirportAccessChargeGbp: input.outboundAirportAccessChargeGbp ?? 0,
    returnAirportAccessChargeGbp: input.returnAirportAccessChargeGbp ?? 0,
    nightWeekendSurchargeGbp: input.nightWeekendSurchargeGbp ?? 0,
    nightWeekendSurchargeLabel: input.nightWeekendSurchargeLabel,
    nightWeekendSurchargeExplanation: input.nightWeekendSurchargeExplanation,
    returnJourney: Boolean(input.returnJourney),
    returnDiscountRate: input.returnDiscountRate,
    ...(input.promoCode ? { promoCode: input.promoCode } : {}),
    ...(input.partnerDiscountRate ? { partnerDiscountRate: input.partnerDiscountRate } : {}),
    ...(typeof input.returnOfferDiscountRate === "number"
      ? { returnOfferDiscountRate: input.returnOfferDiscountRate }
      : {}),
    ...(typeof input.businessClassMinimumFareGbp === "number"
      ? {
          businessClassMinimumFareGbp: input.businessClassMinimumFareGbp,
          outboundOneWayBeforeAccessGbp: input.outboundOneWayBeforeAccessGbp,
          returnOneWayBeforeAccessGbp: input.returnOneWayBeforeAccessGbp,
          returnDiscountRate: input.returnDiscountRate,
        }
      : {}),
  });
}

function promoRowLabel(breakdown: WebsiteFareBreakdown): string {
  const pct = Math.round(Number(breakdown.promoCodeDiscountRate ?? 0) * 1000) / 10;
  return `${pct}% promo code (${breakdown.promoCode})`;
}

/** Compact reinforcement directly under the dominant fixed price. */
export function FixedPriceAssurance({
  className = "",
  includesSelectedAirportAccess = false,
}: {
  className?: string;
  /** When Express/free airport access is offered, the headline total already includes that choice. */
  includesSelectedAirportAccess?: boolean;
}) {
  return (
    <div className={`mt-1.5 space-y-0.5 ${className}`}>
      <p className="text-sm font-semibold text-emerald">✓ Fixed price. No surprises.</p>
      <p className="text-xs leading-snug quote-secondary">
        {includesSelectedAirportAccess
          ? "Includes your selected airport access option."
          : "The price you book is the price you pay."}
      </p>
    </div>
  );
}

/** Compact reliability list — keep above the final CTA, not a large feature card. */
export function BookWithConfidence({ className = "" }: { className?: string }) {
  const items = [
    "Fixed price — no surprises",
    "A driver reserved for your journey",
    "Flight monitoring for airport collections",
    "Free cancellation up to 24 hours before pickup",
    "Secure online payment",
  ];
  return (
    <div
      className={`rounded-xl border border-emerald/25 bg-emerald/[0.06] px-3.5 py-3 ${className}`}
    >
      <p className="text-sm font-semibold text-emerald">Book with confidence</p>
      <ul className="mt-2 space-y-1.5">
        {items.map((item) => (
          <li key={item} className="flex gap-2 text-xs leading-snug text-white/88">
            <span className="shrink-0 font-semibold text-emerald" aria-hidden>
              ✓
            </span>
            <span>{item}</span>
          </li>
        ))}
      </ul>
      <p className="quote-secondary mt-2 text-[11px] leading-snug">
        Plans change? Cancel at least 24 hours before pickup for a 100% refund.
      </p>
    </div>
  );
}

export function PromotionalSavingsSummary({
  breakdown,
  className = "",
}: {
  breakdown: WebsiteFareBreakdown;
  className?: string;
}) {
  const hasPromo = breakdown.totalPromotionalSavingGbp > 0;
  if (!hasPromo) return null;

  return (
    <div className={`mt-2.5 space-y-1.5 ${className}`}>
      {breakdown.returnJourneySavingGbp > 0 ? (
        <p className="text-xs font-semibold uppercase tracking-wide text-emerald">
          ✓ {breakdown.returnJourneyDiscountPercentLabel} RETURN BOOKING DISCOUNT — YOU SAVE{" "}
          {formatGbpFare(breakdown.returnJourneySavingGbp)}
        </p>
      ) : null}
      {breakdown.returnOfferSavingGbp > 0 ? (
        <p className="text-xs font-semibold uppercase tracking-wide text-emerald">
          ✓ RETURN JOURNEY SAVING — YOU SAVE{" "}
          {formatGbpFare(breakdown.returnOfferSavingGbp)}
        </p>
      ) : null}
      {breakdown.promoCodeSavingGbp > 0 && breakdown.promoCode ? (
        <p className="text-xs font-semibold uppercase tracking-wide text-emerald">
          ✓ PROMO CODE {breakdown.promoCode} — YOU SAVE {formatGbpFare(breakdown.promoCodeSavingGbp)}
        </p>
      ) : null}
      {breakdown.totalPromotionalSavingGbp > 0 ? (
        <p className="text-xs font-medium text-emerald/90">
          ✓ YOU SAVE {formatGbpFare(breakdown.totalPromotionalSavingGbp)}
        </p>
      ) : null}
    </div>
  );
}

/** Compact journey fare → Express → payable (Express never folded into journey). */
export function PromotionalPriceBreakdown({
  breakdown: rawBreakdown,
  freeAirportAccessSelected = false,
  service = "drop-off",
  className = "",
  alwaysShow = false,
  extraLines = [],
}: {
  breakdown: WebsiteFareBreakdown;
  /** Charges added on top of the transfer fare (e.g. Dublin Meet & Greet); included in Amount payable. */
  extraLines?: ReadonlyArray<{ label: string; gbp: number }>;
  /**
   * When true, customer chose the free drop-off/pick-up area so Express was not
   * added. This is not an extra promotional −£5 on the journey fare.
   */
  freeAirportAccessSelected?: boolean;
  service?: ExpressAirportService;
  className?: string;
  /** Show the journey / payable rows even when there is no Express or promo line. */
  alwaysShow?: boolean;
}) {
  const breakdown = customerFacingFareBreakdown(rawBreakdown);
  const accessLabel = "Airport services";
  const hasPromo = breakdown.totalPromotionalSavingGbp > 0;
  const accessGbp = breakdown.airportAccessChargeGbp;
  const hasAccess = accessGbp > 0;
  const showPerLegAccess =
    breakdown.returnJourney &&
    (breakdown.outboundAirportAccessChargeGbp > 0 ||
      breakdown.returnAirportAccessChargeGbp > 0 ||
      freeAirportAccessSelected);
  const surchargeGbp = breakdown.nightWeekendSurchargeGbp;
  const hasSurcharge = surchargeGbp > 0;
  const journeyDisplayGbp = breakdown.returnJourney
    ? breakdown.originalEligibleJourneyPriceGbp
    : breakdown.journeyFareBeforePromotionsGbp;
  const journeyLabel = breakdown.returnJourney
    ? "Return journey fare"
    : "Journey fare";
  const showSurchargeLine = hasSurcharge;
  const extrasGbp = extraLines.reduce((sum, line) => sum + (Number.isFinite(line.gbp) ? line.gbp : 0), 0);
  const finalPayableGbp = breakdown.finalAmountPayableGbp + extrasGbp;
  if (
    !alwaysShow &&
    !hasPromo &&
    !hasAccess &&
    !hasSurcharge &&
    !freeAirportAccessSelected &&
    breakdown.airportFixedCostsGbp <= 0
  ) {
    return null;
  }

  return (
    <div className={`mt-2 space-y-1.5 text-xs leading-snug ${className}`}>
      {hasPromo && !breakdown.returnJourney ? (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-white/60 line-through">
            {/* The "was" price is the amount payable (every charge and extra, e.g. Meet & Greet)
                plus the saving, so it is never lower than the price the customer pays. */}
            {formatGbpFare(finalPayableGbp + breakdown.totalPromotionalSavingGbp)}
          </span>
          <span className="text-sm font-semibold text-white">
            {formatGbpFare(finalPayableGbp)}
          </span>
          <span className="font-semibold text-emerald">
            ✓ YOU SAVE {formatGbpFare(breakdown.totalPromotionalSavingGbp)}
          </span>
        </div>
      ) : null}

      <dl className="space-y-0.5 quote-secondary">
        <div className="flex justify-between gap-3">
          <dt>{journeyLabel}</dt>
          <dd className="shrink-0 tabular-nums text-white/80">
            {formatGbpFare(journeyDisplayGbp)}
          </dd>
        </div>
        {breakdown.returnJourneySavingGbp > 0 ? (
          <div className="flex justify-between gap-3">
            <dt>Return Booking Discount</dt>
            <dd className="shrink-0 text-emerald/90">
              −{formatGbpFare(breakdown.returnJourneySavingGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.returnOfferSavingGbp > 0 ? (
          <div className="flex justify-between gap-3">
            {/* No percentage here: the saving applies to the base fare, not the whole line above. */}
            <dt>Return journey saving</dt>
            <dd className="shrink-0 text-emerald/90">
              −{formatGbpFare(breakdown.returnOfferSavingGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.partnerDiscountSavingGbp > 0 ? (
          <div className="flex justify-between gap-3" data-breakdown-partner-line>
            <dt>{partnerDiscountRowLabel(breakdown.partnerDiscountRate)}</dt>
            <dd className="shrink-0 text-emerald/90">−{formatGbpFare(breakdown.partnerDiscountSavingGbp)}</dd>
          </div>
        ) : null}
        {breakdown.promoCodeSavingGbp > 0 && breakdown.promoCode ? (
          <div className="flex justify-between gap-3" data-breakdown-promo-line>
            <dt>{promoRowLabel(breakdown)}</dt>
            <dd className="shrink-0 text-emerald/90">
              −{formatGbpFare(breakdown.promoCodeSavingGbp)}
            </dd>
          </div>
        ) : null}
        {showSurchargeLine ? (
          <div className="flex justify-between gap-3">
            <dt>{breakdown.nightWeekendSurchargeLabel}</dt>
            <dd className="shrink-0 tabular-nums text-white/80">
              +{formatGbpFare(surchargeGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.airportFixedCostsGbp > 0 ? (
          <div className="flex justify-between gap-3">
            <dt>Airport / barrier charges</dt>
            <dd className="shrink-0 tabular-nums text-white/80">
              +{formatGbpFare(breakdown.airportFixedCostsGbp)}
            </dd>
          </div>
        ) : null}
        {showPerLegAccess ? (
          <>
            <div className="flex justify-between gap-3">
              <dt>Outbound airport charge</dt>
              <dd className="shrink-0 tabular-nums text-white/80">
                {breakdown.outboundAirportAccessChargeGbp > 0
                  ? `+${formatGbpFare(breakdown.outboundAirportAccessChargeGbp)}`
                  : "Not added"}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>Return airport charge</dt>
              <dd className="shrink-0 tabular-nums text-white/80">
                {breakdown.returnAirportAccessChargeGbp > 0
                  ? `+${formatGbpFare(breakdown.returnAirportAccessChargeGbp)}`
                  : "Not added"}
              </dd>
            </div>
          </>
        ) : hasAccess ? (
          <div className="flex justify-between gap-3">
            <dt>{accessLabel}</dt>
            <dd className="shrink-0 tabular-nums text-white/80">
              +{formatGbpFare(accessGbp)}
            </dd>
          </div>
        ) : null}
        {freeAirportAccessSelected && !hasAccess && !showPerLegAccess ? (
          <div className="flex justify-between gap-3 quote-secondary">
            <dt>{accessLabel}</dt>
            <dd className="shrink-0 tabular-nums">Not added</dd>
          </div>
        ) : null}
        {hasPromo ? (
          <div className="flex justify-between gap-3 border-t border-white/10 pt-1 font-medium text-white/75">
            <dt>Total promotional saving</dt>
            <dd className="shrink-0 text-emerald">
              {formatGbpFare(breakdown.totalPromotionalSavingGbp)}
            </dd>
          </div>
        ) : null}
        {extraLines.map((line) => (
          <div key={line.label} className="flex justify-between gap-3" data-breakdown-extra-line>
            <dt>{line.label}</dt>
            {/* A negative line is a saving (Smart Journey fare): shown as −£X, like the other savings. */}
            {line.gbp < 0 ? (
              <dd className="shrink-0 tabular-nums text-emerald/90">−{formatGbpFare(-line.gbp)}</dd>
            ) : (
              <dd className="shrink-0 tabular-nums text-white/80">+{formatGbpFare(line.gbp)}</dd>
            )}
          </div>
        ))}
        <div data-breakdown-amount-payable className="flex justify-between gap-3 border-t border-white/10 pt-1 font-semibold text-white">
          <dt>Amount payable</dt>
          <dd className="shrink-0 tabular-nums">
            {formatGbpFare(finalPayableGbp)}
          </dd>
        </div>
      </dl>
      {hasSurcharge ? (
        <p className="text-[11px] leading-snug quote-secondary">
          {breakdown.nightWeekendSurchargeExplanation}
        </p>
      ) : null}
      {freeAirportAccessSelected && !hasAccess && !showPerLegAccess ? (
        <p className="text-[11px] leading-snug text-emerald/85">
          ✓ {expressAvoidedChargeMessage(service)}
        </p>
      ) : null}
    </div>
  );
}

/** Step 3 / Pay & Confirm — full payable breakdown before SumUp. */
export function FinalPayableBreakdown({
  breakdown: rawBreakdown,
  freeAirportAccessSelected = false,
  service = "drop-off",
  className = "",
}: {
  breakdown: WebsiteFareBreakdown;
  freeAirportAccessSelected?: boolean;
  service?: ExpressAirportService;
  className?: string;
}) {
  const breakdown = customerFacingFareBreakdown(rawBreakdown);
  const accessLabel = "Airport services";
  return (
    <div
      className={`rounded-xl quote-panel px-3.5 py-3 ${className}`}
    >
      <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
        Price breakdown
      </p>
      <dl className="mt-2 space-y-1.5 text-sm">
        <div className="flex justify-between gap-3 text-white/75">
          <dt>
            {breakdown.returnJourney ? "Return journey fare" : "Journey fare"}
          </dt>
          <dd className="shrink-0 tabular-nums">
            {formatGbpFare(
              breakdown.returnJourney
                ? breakdown.originalEligibleJourneyPriceGbp
                : breakdown.journeyFareBeforePromotionsGbp,
            )}
          </dd>
        </div>
        {breakdown.returnJourneySavingGbp > 0 ? (
          <div className="flex justify-between gap-3 text-emerald/90">
            <dt>Return Booking Discount</dt>
            <dd className="shrink-0 tabular-nums">
              −{formatGbpFare(breakdown.returnJourneySavingGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.partnerDiscountSavingGbp > 0 ? (
          <div className="flex justify-between gap-3 text-emerald/90" data-breakdown-partner-line>
            <dt>{partnerDiscountRowLabel(breakdown.partnerDiscountRate)}</dt>
            <dd className="shrink-0 tabular-nums">−{formatGbpFare(breakdown.partnerDiscountSavingGbp)}</dd>
          </div>
        ) : null}
        {breakdown.promoCodeSavingGbp > 0 && breakdown.promoCode ? (
          <div className="flex justify-between gap-3 text-emerald/90" data-breakdown-promo-line>
            <dt>{promoRowLabel(breakdown)}</dt>
            <dd className="shrink-0 tabular-nums">
              −{formatGbpFare(breakdown.promoCodeSavingGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.nightWeekendSurchargeGbp > 0 ? (
          <div className="flex justify-between gap-3 text-white/75">
            <dt>{breakdown.nightWeekendSurchargeLabel}</dt>
            <dd className="shrink-0 tabular-nums">
              +{formatGbpFare(breakdown.nightWeekendSurchargeGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.airportFixedCostsGbp > 0 ? (
          <div className="flex justify-between gap-3 text-white/75">
            <dt>Airport / barrier charges</dt>
            <dd className="shrink-0 tabular-nums">
              +{formatGbpFare(breakdown.airportFixedCostsGbp)}
            </dd>
          </div>
        ) : null}
        {breakdown.returnJourney &&
        (breakdown.outboundAirportAccessChargeGbp > 0 ||
          breakdown.returnAirportAccessChargeGbp > 0 ||
          freeAirportAccessSelected) ? (
          <>
            <div className="flex justify-between gap-3 text-white/75">
              <dt>Outbound airport charge</dt>
              <dd className="shrink-0 tabular-nums">
                {breakdown.outboundAirportAccessChargeGbp > 0
                  ? `+${formatGbpFare(breakdown.outboundAirportAccessChargeGbp)}`
                  : "Not added"}
              </dd>
            </div>
            <div className="flex justify-between gap-3 text-white/75">
              <dt>Return airport charge</dt>
              <dd className="shrink-0 tabular-nums">
                {breakdown.returnAirportAccessChargeGbp > 0
                  ? `+${formatGbpFare(breakdown.returnAirportAccessChargeGbp)}`
                  : "Not added"}
              </dd>
            </div>
          </>
        ) : breakdown.airportAccessChargeGbp > 0 ? (
          <div className="flex justify-between gap-3 text-white/75">
            <dt>{accessLabel}</dt>
            <dd className="shrink-0 tabular-nums">
              +{formatGbpFare(breakdown.airportAccessChargeGbp)}
            </dd>
          </div>
        ) : freeAirportAccessSelected ? (
          <div className="flex justify-between gap-3 quote-secondary">
            <dt>{accessLabel}</dt>
            <dd className="shrink-0 tabular-nums">Not added</dd>
          </div>
        ) : null}
        {breakdown.totalPromotionalSavingGbp > 0 ? (
          <div className="flex justify-between gap-3 border-t border-white/10 pt-1.5 font-medium text-emerald">
            <dt>Total promotional savings</dt>
            <dd className="shrink-0 tabular-nums">
              {formatGbpFare(breakdown.totalPromotionalSavingGbp)}
            </dd>
          </div>
        ) : null}
        <div data-breakdown-amount-payable className="flex justify-between gap-3 border-t border-white/10 pt-1.5 text-base font-semibold text-white">
          <dt>Amount payable</dt>
          <dd className="shrink-0 tabular-nums">
            {formatGbpFare(breakdown.finalAmountPayableGbp)}
          </dd>
        </div>
      </dl>
      {breakdown.nightWeekendSurchargeGbp > 0 ? (
        <p className="quote-secondary mt-2 text-[11px] leading-snug">
          {breakdown.nightWeekendSurchargeExplanation}
        </p>
      ) : null}
      <FixedPriceAssurance
        className="mt-2.5"
        includesSelectedAirportAccess={
          freeAirportAccessSelected ||
          breakdown.airportAccessChargeGbp > 0 ||
          breakdown.outboundAirportAccessChargeGbp > 0 ||
          breakdown.returnAirportAccessChargeGbp > 0
        }
      />
    </div>
  );
}
