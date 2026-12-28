/**
 * Snapshot of promotional / access pricing persisted on paid bookings
 * so confirmation + email can show only discounts that actually applied.
 */

import type { WebsiteFareBreakdown } from "./website-fare-breakdown";
import { formatGbpAmountExact as formatGbpFare } from "./gbp";
import { PARTNER_DISCOUNT_LABEL, PARTNER_DISCOUNT_RATE } from "./accommodation-partners";

export type WebsitePromoPricingFields = {
  /** Journey fare after return discount, before Express. */
  journeyFareBeforePromotionsGbp?: number;
  /** Undiscounted return (2× one-way) when return journey; else same as journey before promos. */
  originalEligibleJourneyPriceGbp?: number;
  returnJourneySavingGbp?: number;
  returnOfferSavingGbp?: number;
  totalPromotionalSavingGbp?: number;
  /** Express fee charged (0 when free option selected). */
  airportAccessChargeGbp?: number;
  meetGreetFeeGbp?: number;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
  journeyFareAfterPromotionsGbp?: number;
  nightWeekendSurchargeGbp?: number;
  /** Airport barrier / parking costs built into the transfer fare (e.g. Dublin £13 on a return). */
  airportFixedCostsGbp?: number;
  finalAmountPayableGbp?: number;
  /** Email promo code applied to this booking (server-set only). */
  promoCode?: string;
  promoCodeDiscountRate?: number;
  promoCodeSavingGbp?: number;
  promoEligibleVehicleFareGbp?: number;
  /** Accommodation guest discount (server-set only): which partner's link was used and what it saved. */
  accommodationPartnerId?: string;
  accommodationPartnerName?: string;
  partnerDiscountRate?: number;
  partnerDiscountSavingGbp?: number;
};

export function promoFieldsFromFareBreakdown(
  breakdown: WebsiteFareBreakdown,
): WebsitePromoPricingFields {
  return {
    journeyFareBeforePromotionsGbp: breakdown.journeyFareBeforePromotionsGbp,
    originalEligibleJourneyPriceGbp: breakdown.originalEligibleJourneyPriceGbp,
    returnJourneySavingGbp: breakdown.returnJourneySavingGbp,
    returnOfferSavingGbp: breakdown.returnOfferSavingGbp,
    totalPromotionalSavingGbp: breakdown.totalPromotionalSavingGbp,
    airportAccessChargeGbp: breakdown.airportAccessChargeGbp,
    outboundAirportAccessChargeGbp: breakdown.outboundAirportAccessChargeGbp,
    returnAirportAccessChargeGbp: breakdown.returnAirportAccessChargeGbp,
    journeyFareAfterPromotionsGbp: breakdown.journeyFareAfterPromotionsGbp,
    nightWeekendSurchargeGbp: breakdown.nightWeekendSurchargeGbp,
    finalAmountPayableGbp: breakdown.finalAmountPayableGbp,
    ...(breakdown.partnerDiscountSavingGbp > 0
      ? { partnerDiscountRate: breakdown.partnerDiscountRate, partnerDiscountSavingGbp: breakdown.partnerDiscountSavingGbp }
      : {}),
    ...(breakdown.promoCodeStatus === "applied" && breakdown.promoCode
      ? {
          promoCode: breakdown.promoCode,
          promoCodeDiscountRate: breakdown.promoCodeDiscountRate,
          promoCodeSavingGbp: breakdown.promoCodeSavingGbp,
          promoEligibleVehicleFareGbp: breakdown.promoEligibleVehicleFareGbp,
        }
      : {}),
  };
}

export function parseWebsitePromoPricingFields(
  input: Record<string, unknown> | null | undefined,
): WebsitePromoPricingFields {
  if (!input || typeof input !== "object") return {};
  const num = (key: string): number | undefined => {
    const raw = Number(input[key]);
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    return Math.round(raw * 100) / 100;
  };
  return {
    meetGreetFeeGbp: input.meetGreetFeeGbp == null ? undefined : num("meetGreetFeeGbp"),
    journeyFareBeforePromotionsGbp: num("journeyFareBeforePromotionsGbp"),
    originalEligibleJourneyPriceGbp: num("originalEligibleJourneyPriceGbp"),
    returnJourneySavingGbp: num("returnJourneySavingGbp"),
    returnOfferSavingGbp: num("returnOfferSavingGbp"),
    totalPromotionalSavingGbp: num("totalPromotionalSavingGbp"),
    airportAccessChargeGbp: num("airportAccessChargeGbp"),
    outboundAirportAccessChargeGbp: num("outboundAirportAccessChargeGbp"),
    returnAirportAccessChargeGbp: num("returnAirportAccessChargeGbp"),
    journeyFareAfterPromotionsGbp: num("journeyFareAfterPromotionsGbp"),
    nightWeekendSurchargeGbp: num("nightWeekendSurchargeGbp"),
    airportFixedCostsGbp: num("airportFixedCostsGbp"),
    finalAmountPayableGbp: num("finalAmountPayableGbp"),
    ...(input.partnerDiscountSavingGbp != null
      ? { partnerDiscountRate: num("partnerDiscountRate"), partnerDiscountSavingGbp: num("partnerDiscountSavingGbp") }
      : {}),
    ...(typeof input.promoCode === "string" && /^MATNI-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(input.promoCode)
      ? {
          promoCode: input.promoCode,
          promoCodeDiscountRate: num("promoCodeDiscountRate"),
          promoCodeSavingGbp: num("promoCodeSavingGbp"),
          promoEligibleVehicleFareGbp: num("promoEligibleVehicleFareGbp"),
        }
      : {}),
  };
}

/** e.g. "Accommodation guest discount (10%)". */
export function partnerDiscountRowLabel(rate: number | undefined): string {
  return `${PARTNER_DISCOUNT_LABEL} (${Math.round(Number(rate ?? PARTNER_DISCOUNT_RATE) * 1000) / 10}%)`;
}

function promoCodeRowLabel(fields: WebsitePromoPricingFields): string {
  const pct = Math.round(Number(fields.promoCodeDiscountRate ?? 0.1) * 1000) / 10;
  return `${pct}% promo code (${fields.promoCode})`;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

type CustomerRow = { label: string; value: string };

/**
 * Display-only. Works out the itemised rows a customer sees so they add up to the amount
 * charged, WITHOUT changing any fare or payment amount.
 *
 * Two things are ambiguous in the stored fields, so each is resolved by which reading adds up
 * to `finalAmountPayableGbp` (within £1 of rounding):
 *  - Evening / Night / Weekend surcharge: already inside the journey fare (as the quote page
 *    presents it) or not. Customers never see it as its own row either way.
 *  - Meet & Greet: charged on top as its own amount, or already part of the airport access
 *    charges (leg model). It is shown once, as a single "Meet & Greet" row.
 * If neither reading adds up (a real difference), the stored journey fare is left untouched.
 */
function resolveCustomerRows(fields: WebsitePromoPricingFields): {
  journeyGbp: number | undefined;
  airportFixedGbp: number;
  meetGreetGbp: number;
  accessRows: CustomerRow[];
} {
  const journey =
    typeof fields.originalEligibleJourneyPriceGbp === "number" &&
    fields.originalEligibleJourneyPriceGbp > 0
      ? fields.originalEligibleJourneyPriceGbp
      : undefined;
  const fixed = (fields.airportFixedCostsGbp ?? 0) > 0 ? (fields.airportFixedCostsGbp ?? 0) : 0;
  const mg = fields.meetGreetFeeGbp != null && fields.meetGreetFeeGbp > 0 ? fields.meetGreetFeeGbp : 0;
  const out = fields.outboundAirportAccessChargeGbp ?? 0;
  const ret = fields.returnAirportAccessChargeGbp ?? 0;
  const perLeg = out > 0 || ret > 0;
  const accessTotal = perLeg ? out + ret : (fields.airportAccessChargeGbp ?? 0);
  const surcharge = fields.nightWeekendSurchargeGbp ?? 0;
  const savings =
    (fields.returnJourneySavingGbp ?? 0) +
    (fields.returnOfferSavingGbp ?? 0) +
    (fields.promoCodeSavingGbp ?? 0) +
    (fields.partnerDiscountSavingGbp ?? 0);

  const rowsFor = (mgInsideAccess: boolean): { meetGreetGbp: number; accessRows: CustomerRow[] } => {
    if (!mgInsideAccess) {
      const accessRows: CustomerRow[] = [];
      if (perLeg) {
        if (out > 0) accessRows.push({ label: "Outbound airport charge", value: formatGbpFare(out) });
        if (ret > 0) accessRows.push({ label: "Return airport charge", value: formatGbpFare(ret) });
      } else if (accessTotal > 0) {
        accessRows.push({ label: "Airport access charge", value: formatGbpFare(accessTotal) });
      }
      return { meetGreetGbp: mg, accessRows };
    }
    // Meet & Greet is already inside the access charges: show it once and only the rest as access.
    const rest = r2(accessTotal - mg);
    return {
      meetGreetGbp: mg,
      accessRows: rest > 0 ? [{ label: "Airport access charge", value: formatGbpFare(rest) }] : [],
    };
  };

  if (journey == null || typeof fields.finalAmountPayableGbp !== "number") {
    return { journeyGbp: journey, airportFixedGbp: fixed, ...rowsFor(false) };
  }
  const final = fields.finalAmountPayableGbp;
  // Priority order when more than one reading fits.
  const candidates: Array<{ mgInside: boolean; addSurcharge: boolean }> = [
    { mgInside: false, addSurcharge: false },
    { mgInside: false, addSurcharge: true },
    { mgInside: true, addSurcharge: false },
    { mgInside: true, addSurcharge: true },
  ];
  let best: { gap: number; mgInside: boolean; addSurcharge: boolean } | null = null;
  for (const c of candidates) {
    if (c.addSurcharge && !(surcharge > 0)) continue;
    if (c.mgInside && !(mg > 0 && accessTotal >= mg)) continue;
    const shown =
      journey - savings + (c.addSurcharge ? surcharge : 0) + fixed + accessTotal + (c.mgInside ? 0 : mg);
    const gap = r2(final - shown);
    if (Math.abs(gap) < 1 && (best == null || Math.abs(gap) < Math.abs(best.gap))) {
      best = { gap, ...c };
    }
  }
  if (best == null) {
    return { journeyGbp: journey, airportFixedGbp: fixed, ...rowsFor(false) };
  }
  return {
    journeyGbp: r2(journey + (best.addSurcharge ? surcharge : 0) + best.gap),
    airportFixedGbp: fixed,
    ...rowsFor(best.mgInside),
  };
}

/** Customer-facing rows (label/value) for the confirmation email / page (applied items only). */
export function formatCustomerPromoPricingHtmlRows(
  fields: WebsitePromoPricingFields,
  amountPaidLabel?: string,
): CustomerRow[] {
  const rows: CustomerRow[] = [];
  const display = resolveCustomerRows(fields);
  if (display.journeyGbp != null) {
    rows.push({ label: "Journey fare", value: formatGbpFare(display.journeyGbp) });
  }
  if ((fields.returnJourneySavingGbp ?? 0) > 0) {
    rows.push({
      label: "Return Booking Discount",
      value: `−${formatGbpFare(fields.returnJourneySavingGbp ?? 0)}`,
    });
  }
  if ((fields.promoCodeSavingGbp ?? 0) > 0 && fields.promoCode) {
    rows.push({
      label: promoCodeRowLabel(fields),
      value: `−${formatGbpFare(fields.promoCodeSavingGbp ?? 0)}`,
    });
  }
  if ((fields.partnerDiscountSavingGbp ?? 0) > 0) {
    rows.push({
      label: partnerDiscountRowLabel(fields.partnerDiscountRate),
      value: `−${formatGbpFare(fields.partnerDiscountSavingGbp ?? 0)}`,
    });
  }
  if ((fields.returnOfferSavingGbp ?? 0) > 0) {
    rows.push({
      label: "Return journey saving",
      value: `−${formatGbpFare(fields.returnOfferSavingGbp ?? 0)}`,
    });
  }
  if (display.meetGreetGbp > 0) rows.push({ label: "Meet & Greet", value: formatGbpFare(display.meetGreetGbp) });
  if (display.airportFixedGbp > 0) {
    rows.push({ label: "Airport / barrier charges", value: formatGbpFare(display.airportFixedGbp) });
  }
  rows.push(...display.accessRows);
  if ((fields.totalPromotionalSavingGbp ?? 0) > 0) {
    rows.push({ label: "Total saved", value: formatGbpFare(fields.totalPromotionalSavingGbp ?? 0) });
  }
  if (amountPaidLabel?.trim()) {
    rows.push({ label: "Amount paid", value: amountPaidLabel.trim() });
  } else if (typeof fields.finalAmountPayableGbp === "number") {
    rows.push({ label: "Amount paid", value: formatGbpFare(fields.finalAmountPayableGbp) });
  }
  return rows;
}

/** Customer-facing text lines for confirmation email / page (same rows as the HTML version). */
export function formatCustomerPromoPricingLines(
  fields: WebsitePromoPricingFields,
  amountPaidLabel?: string,
): string[] {
  return formatCustomerPromoPricingHtmlRows(fields, amountPaidLabel).map(
    (row) => `${row.label}: ${row.value}`,
  );
}
