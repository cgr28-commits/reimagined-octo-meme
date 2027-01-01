/**
 * Snapshot of promotional / access pricing persisted on paid bookings
 * so confirmation + email can show only discounts that actually applied.
 */

import type { WebsiteFareBreakdown } from "./website-fare-breakdown";
import { formatGbpAmountExact as formatGbpFare } from "./gbp";
import { formatAirportFeeLabel } from "./airport-fixed-costs";
import { roundCustomerPayableGbp } from "./gbp";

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

function promoCodeRowLabel(fields: WebsitePromoPricingFields): string {
  const pct = Math.round(Number(fields.promoCodeDiscountRate ?? 0.1) * 1000) / 10;
  return `${pct}% promo code (${fields.promoCode})`;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

type CustomerRow = { label: string; value: string };

/** The booking's own journey and booking time, used only to name the airport parking and tolls in its fare. */
export type CustomerFareJourney = {
  isAirportTrip?: boolean;
  isAirportToAirport?: boolean;
  airportCode?: string | null;
  isFromAirport?: boolean;
  returnJourney?: boolean;
  /** When the customer agreed the price: decides which charges were in force. */
  termsAcceptedAt?: string | null;
};

/**
 * Airport charges by the date they came into force, so an invoice never restates an older booking at
 * today's charges. Newest last. When shared/airport-fixed-costs.ts changes, ADD a dated row here and
 * never edit an old one; scripts/check-no-surcharge-in-confirmation.ts fails until the last row matches.
 * The current charges were committed on 28 Aug 2026 and confirmed in production by 31 Oct 2026, so invoices
 * name them only for bookings agreed from 1 Nov 2026. The server works these charges out at checkout.
 */
export const INVOICE_AIRPORT_CHARGES: ReadonlyArray<{
  from: string;
  DUB: { pickup: number; dropOff: number; toll: number };
  LDY: { pickup: number; dropOff: number; toll: number };
}> = [
  {
    from: "2026-11-01T00:00:00Z",
    DUB: { pickup: 5, dropOff: 0, toll: 4 },
    LDY: { pickup: 2.5, dropOff: 1, toll: 0 },
  },
];

/**
 * Airport parking / pickup / drop-off fees and M1 tolls in force when this journey was booked, one row
 * per kind (the legs of a return added together). Dublin and Derry only, where the customer can never
 * remove them. Empty when the booking time is unknown or earlier, and for airport-to-airport journeys,
 * whose Belfast charges depended on a choice.
 */
function bookedAirportCharges(journey: CustomerFareJourney): Array<{ label: string; gbp: number }> {
  const code = String(journey.airportCode ?? "").trim().toUpperCase();
  const bookedAt = Date.parse(String(journey.termsAcceptedAt ?? ""));
  if (!journey.isAirportTrip || journey.isAirportToAirport || typeof journey.isFromAirport !== "boolean") return [];
  if ((code !== "DUB" && code !== "LDY") || !Number.isFinite(bookedAt) || bookedAt > Date.now() + 86_400_000) return [];
  const charges = [...INVOICE_AIRPORT_CHARGES].reverse().find((row) => Date.parse(row.from) <= bookedAt)?.[code];
  if (!charges) return [];
  const pickups = journey.returnJourney || journey.isFromAirport ? 1 : 0;
  const dropOffs = journey.returnJourney || !journey.isFromAirport ? 1 : 0;
  return [
    { label: formatAirportFeeLabel(code, "pickup"), gbp: r2(pickups * charges.pickup) },
    { label: formatAirportFeeLabel(code, "drop-off"), gbp: r2(dropOffs * charges.dropOff) },
    { label: formatAirportFeeLabel(code, "toll"), gbp: r2((pickups + dropOffs) * charges.toll) },
  ].filter((row) => row.gbp > 0);
}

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
 * Airport parking and tolls: when the booking did not store them (an explicit 0 counts as stored), the
 * charges in force when it was booked are itemised, but only if exactly one reading then gives the
 * confirmed amount paid to the penny under the usual whole-pound rounding, and none does without them.
 * If no reading adds up (a real difference), the stored journey fare is left untouched.
 */
function resolveCustomerRows(
  fields: WebsitePromoPricingFields & CustomerFareJourney,
  amountPaidLabel?: string,
): {
  journeyGbp: number | undefined;
  airportFixedRows: CustomerRow[];
  meetGreetGbp: number;
  accessRows: CustomerRow[];
} {
  const journey =
    typeof fields.originalEligibleJourneyPriceGbp === "number" &&
    fields.originalEligibleJourneyPriceGbp > 0
      ? fields.originalEligibleJourneyPriceGbp
      : undefined;
  const fixed = (fields.airportFixedCostsGbp ?? 0) > 0 ? (fields.airportFixedCostsGbp ?? 0) : 0;
  const storedFixedRows: CustomerRow[] =
    fixed > 0 ? [{ label: "Airport / barrier charges", value: formatGbpFare(fixed) }] : [];
  const mg = fields.meetGreetFeeGbp != null && fields.meetGreetFeeGbp > 0 ? fields.meetGreetFeeGbp : 0;
  const out = fields.outboundAirportAccessChargeGbp ?? 0;
  const ret = fields.returnAirportAccessChargeGbp ?? 0;
  const perLeg = out > 0 || ret > 0;
  const accessTotal = perLeg ? out + ret : (fields.airportAccessChargeGbp ?? 0);
  const surcharge = fields.nightWeekendSurchargeGbp ?? 0;
  const savings =
    (fields.returnJourneySavingGbp ?? 0) +
    (fields.returnOfferSavingGbp ?? 0) +
    (fields.promoCodeSavingGbp ?? 0);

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
    return { journeyGbp: journey, airportFixedRows: storedFixedRows, ...rowsFor(false) };
  }
  const final = fields.finalAmountPayableGbp;
  // Priority order when more than one reading fits.
  const candidates: Array<{ mgInside: boolean; addSurcharge: boolean }> = [
    { mgInside: false, addSurcharge: false },
    { mgInside: false, addSurcharge: true },
    { mgInside: true, addSurcharge: false },
    { mgInside: true, addSurcharge: true },
  ];
  const readings = candidates
    .filter((c) => !(c.addSurcharge && !(surcharge > 0)) && !(c.mgInside && !(mg > 0 && accessTotal >= mg)))
    .map((c) => ({
      ...c,
      transfer: r2(journey - savings + (c.addSurcharge ? surcharge : 0)),
      extras: r2(accessTotal + (c.mgInside ? 0 : mg)),
    }));
  type Reading = { gap: number; mgInside: boolean; addSurcharge: boolean };
  const gapWith = (reading: (typeof readings)[number], fixedGbp: number): number =>
    r2(final - reading.transfer - fixedGbp - reading.extras);
  let best: Reading | null = null;
  for (const reading of readings) {
    const gap = gapWith(reading, fixed);
    if (Math.abs(gap) < 1 && (best == null || Math.abs(gap) < Math.abs(best.gap))) best = { ...reading, gap };
  }
  let airportFixedRows = storedFixedRows;
  // The amount charged is the transfer fare to the whole pound (or its exact pence) plus the extras.
  const exactWith = (fixedGbp: number) =>
    readings.filter((reading) => {
      const transfer = r2(reading.transfer + fixedGbp);
      const charged = r2(final - reading.extras);
      return charged === transfer || charged === roundCustomerPayableGbp(transfer);
    });
  // Needs the confirmed amount paid: a booking's own expected total is not proof of what was charged.
  const paid = amountPaidLabel?.trim() ? Number(amountPaidLabel.replace(/[^0-9.]/g, "")) : undefined;
  if (fields.airportFixedCostsGbp === undefined && paid === final && exactWith(0).length === 0) {
    const charges = bookedAirportCharges(fields);
    const total = r2(charges.reduce((sum, c) => sum + c.gbp, 0));
    const exact = total > 0 ? exactWith(total) : [];
    if (exact.length === 1) {
      best = { ...exact[0]!, gap: gapWith(exact[0]!, total) };
      airportFixedRows = charges.map((c) => ({ label: c.label, value: formatGbpFare(c.gbp) }));
    }
  }
  if (best == null) {
    return { journeyGbp: journey, airportFixedRows: storedFixedRows, ...rowsFor(false) };
  }
  return {
    journeyGbp: r2(journey + (best.addSurcharge ? surcharge : 0) + best.gap),
    airportFixedRows,
    ...rowsFor(best.mgInside),
  };
}

/** Customer-facing rows (label/value) for the confirmation email / page (applied items only). */
export function formatCustomerPromoPricingHtmlRows(
  fields: WebsitePromoPricingFields & CustomerFareJourney,
  amountPaidLabel?: string,
): CustomerRow[] {
  const rows: CustomerRow[] = [];
  const display = resolveCustomerRows(fields, amountPaidLabel);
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
  if ((fields.returnOfferSavingGbp ?? 0) > 0) {
    rows.push({
      label: "Return journey saving",
      value: `−${formatGbpFare(fields.returnOfferSavingGbp ?? 0)}`,
    });
  }
  if (display.meetGreetGbp > 0) rows.push({ label: "Meet & Greet", value: formatGbpFare(display.meetGreetGbp) });
  rows.push(...display.airportFixedRows);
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
  fields: WebsitePromoPricingFields & CustomerFareJourney,
  amountPaidLabel?: string,
): string[] {
  return formatCustomerPromoPricingHtmlRows(fields, amountPaidLabel).map(
    (row) => `${row.label}: ${row.value}`,
  );
}
