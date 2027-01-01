import { DEFAULT_TERMINAL_ACCESS_FEES } from "./terminal-access-config";
import { includedAirportAccessCopy } from "./executive-vehicle";
import {
  listAirportPickupLegs,
  meetGreetCustomerValue,
  meetGreetDashboardValue,
  meetGreetFeeGbp,
  meetGreetOwnerValue,
} from "./meet-greet";

/**
 * Optional airport Express Drop-Off / Pick-Up add-on (customer-facing).
 *
 * Separate from waived automatic BFS/BHD access fees in airport-fixed-costs.ts.
 * Applies per eligible BFS (£5) / BHD (£4) journey leg (to or from).
 * Return bookings resolve outbound and return independently.
 * Dublin / LDY / non-airport: never eligible.
 *
 * Free drop-off alternative is always offered.
 * Free pick-up alternative only when a free collection point is configured.
 */

export type ExpressDropOffAirportCode = "BFS" | "BHD";

export type ExpressAirportService = "drop-off" | "pick-up";

/** Central fee table — keep in sync with pricing-config.json → expressDropOffFeesGbp. */
export const EXPRESS_DROP_OFF_FEES_GBP: Record<ExpressDropOffAirportCode, number> = {
  BFS: DEFAULT_TERMINAL_ACCESS_FEES.bfsGbp,
  BHD: DEFAULT_TERMINAL_ACCESS_FEES.bhdGbp,
};

export const EXPRESS_DROP_OFF_AIRPORT_NAMES: Record<ExpressDropOffAirportCode, string> = {
  BFS: "Belfast International",
  BHD: "Belfast City Airport",
};

/**
 * Free collection (pick-up) points — only airports listed as true may offer the
 * “meet at free pick-up area” opt-out. Keep in sync with pricing-config.json.
 */
export const EXPRESS_FREE_PICKUP_CONFIGURED: Record<ExpressDropOffAirportCode, boolean> = {
  BFS: true,
  BHD: true,
};

export const EXPRESS_DROP_OFF_PASSED_ON_NOTE =
  "Airport-imposed Express access charges are passed on at cost with no markup.";

export const EXPRESS_DROP_OFF_REMOVED_EXPLANATION =
  "Free drop-off selected. You’ll be dropped at the designated free airport drop-off area.";

export const EXPRESS_PICK_UP_REMOVED_EXPLANATION =
  "Free pick-up selected. You’ll be collected from the designated free airport collection area.";

function roundGbp(amount: number): number {
  return Math.round(Number(amount) * 100) / 100;
}

export function formatExpressDropOffGbp(amount: number): string {
  const rounded = roundGbp(amount);
  if (!Number.isFinite(rounded)) return "£—";
  return `£${rounded.toFixed(rounded % 1 === 0 ? 0 : 2)}`;
}

export function normaliseExpressDropOffAirport(
  code: string | null | undefined,
): ExpressDropOffAirportCode | null {
  const normalised = String(code ?? "")
    .trim()
    .toUpperCase();
  if (normalised === "BFS" || normalised === "BHD") {
    return normalised;
  }
  return null;
}

/** Dashboard Terminal Access amounts, as stored on owner settings and on each quote. */
export type TerminalAccessFeesGbp = { bfsGbp: number; bhdGbp: number };

/** Accepts only finite £0–£100 amounts; anything else is ignored. */
export function parseTerminalAccessFeesGbp(value: unknown): TerminalAccessFeesGbp | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  if (!ok(raw.bfsGbp) || !ok(raw.bhdGbp)) return null;
  return { bfsGbp: roundGbp(raw.bfsGbp as number), bhdGbp: roundGbp(raw.bhdGbp as number) };
}

/** Per-visit fee: the dashboard amount when given, else the built-in default (old quotes only). */
export function expressFeeFor(
  airportCode: string | null | undefined,
  feesGbp?: TerminalAccessFeesGbp | null,
): number {
  const code = normaliseExpressDropOffAirport(airportCode);
  if (!code) return 0;
  const fees = parseTerminalAccessFeesGbp(feesGbp);
  if (fees) return code === "BFS" ? fees.bfsGbp : fees.bhdGbp;
  return EXPRESS_DROP_OFF_FEES_GBP[code];
}

export function getExpressDropOffFeeGbp(
  airportCode: string | null | undefined,
): number {
  const code = normaliseExpressDropOffAirport(airportCode);
  return code ? EXPRESS_DROP_OFF_FEES_GBP[code] : 0;
}

export function isExpressDropOffAirport(
  airportCode: string | null | undefined,
): airportCode is ExpressDropOffAirportCode {
  return normaliseExpressDropOffAirport(airportCode) != null;
}

export function isExpressFreePickupConfigured(
  airportCode: string | null | undefined,
): boolean {
  const code = normaliseExpressDropOffAirport(airportCode);
  return code ? EXPRESS_FREE_PICKUP_CONFIGURED[code] === true : false;
}

/**
 * Direction of Express for a journey: pick-up when collecting at the airport,
 * otherwise drop-off when ending at the airport.
 */
export function resolveExpressAirportService(input: {
  fromAirport?: boolean | null;
}): ExpressAirportService {
  return input.fromAirport === true ? "pick-up" : "drop-off";
}

/**
 * True when a BFS/BHD airport journey can offer Express (to or from).
 */
export function isExpressDropOffEligibleLeg(input: {
  airportCode?: string | null;
  fromAirport?: boolean | null;
}): boolean {
  return isExpressDropOffAirport(input.airportCode);
}

/**
 * Whether the customer may opt out to a free alternative location.
 * Drop-off: always. Pick-up: only when a free collection point is configured.
 */
export function canOfferExpressFreeAlternative(input: {
  airportCode?: string | null;
  service?: ExpressAirportService | null;
  fromAirport?: boolean | null;
}): boolean {
  const service =
    input.service ?? resolveExpressAirportService({ fromAirport: input.fromAirport });
  if (service === "drop-off") return isExpressDropOffAirport(input.airportCode);
  return isExpressFreePickupConfigured(input.airportCode);
}

export type ExpressDropOffLeg = {
  leg: "outbound" | "return";
  service: ExpressAirportService;
  airportCode: ExpressDropOffAirportCode;
  feeGbp: number;
  fromAirport: boolean;
};

/**
 * Per-leg Express eligibility. BFS/BHD airport trips offer Express on each
 * applicable leg. A return flips direction on the same airport
 * (to-airport outbound = drop-off; return = pick-up, and vice versa).
 */
export function resolveExpressDropOffLegs(input: {
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  /**
   * Owner dashboard Terminal Access amounts (owner, 19 Dec 2026: the dashboard is the single source
   * for every quotation channel). Missing only for records quoted before this existed.
   */
  feesGbp?: TerminalAccessFeesGbp | null;
}): ExpressDropOffLeg[] {
  const airportCode = normaliseExpressDropOffAirport(input.airportCode);
  if (!airportCode) {
    return [];
  }

  const outboundFromAirport = input.fromAirport === true;
  const outboundService = resolveExpressAirportService({
    fromAirport: outboundFromAirport,
  });
  const feeGbp = expressFeeFor(airportCode, input.feesGbp);
  const outbound: ExpressDropOffLeg = {
    leg: "outbound",
    service: outboundService,
    airportCode,
    feeGbp,
    fromAirport: outboundFromAirport,
  };

  if (!input.returnJourney) {
    return [outbound];
  }

  const returnFromAirport = !outboundFromAirport;
  return [
    outbound,
    {
      leg: "return",
      service: resolveExpressAirportService({ fromAirport: returnFromAirport }),
      airportCode,
      feeGbp,
      fromAirport: returnFromAirport,
    },
  ];
}

export type ExpressDropOffResolvedLeg = ExpressDropOffLeg & {
  selected: boolean;
  feeIfSelectedGbp: number;
  chargedFeeGbp: number;
  freeAlternativeAvailable: boolean;
};

export type ExpressDropOffSelection = {
  /** Whether the option UI applies for this journey. */
  eligible: boolean;
  /** Airport the optional charge relates to. */
  airportCode: ExpressDropOffAirportCode | null;
  /** drop-off vs pick-up copy for the primary/outbound selector. */
  service: ExpressAirportService | null;
  /** Customer may choose the free alternative on at least one eligible leg. */
  freeAlternativeAvailable: boolean;
  /** Fee when every eligible leg is selected. */
  feeIfSelectedGbp: number;
  /** True when any eligible leg is on Express. */
  selected: boolean;
  /** Sum of charged Express fees across selected legs. */
  feeGbp: number;
  outboundSelected: boolean;
  returnSelected: boolean;
  outboundFeeGbp: number;
  returnFeeGbp: number;
  legs: ExpressDropOffResolvedLeg[];
};

function resolveLegSelected(input: {
  selected?: boolean | null;
  outboundSelected?: boolean | null;
  returnSelected?: boolean | null;
  leg: "outbound" | "return";
  freeAlternativeAvailable: boolean;
}): boolean {
  if (!input.freeAlternativeAvailable) return true;
  const perLeg =
    input.leg === "return" ? input.returnSelected : input.outboundSelected;
  if (typeof perLeg === "boolean") return perLeg;
  return input.selected !== false;
}

/**
 * Resolve Express Drop-Off / Pick-Up for a journey.
 * `selected` defaults to true when eligible (product default) and applies to
 * every leg that has no explicit outbound/return choice.
 * When no free alternative is available on a leg, that leg stays on Express.
 */
export function resolveExpressDropOff(input: {
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  /** Explicit customer/owner choice applied to every unspecified leg. */
  selected?: boolean | null;
  outboundSelected?: boolean | null;
  returnSelected?: boolean | null;
  /** Owner dashboard Terminal Access amounts (see resolveExpressDropOffLegs). */
  feesGbp?: TerminalAccessFeesGbp | null;
}): ExpressDropOffSelection {
  const rawLegs = resolveExpressDropOffLegs(input);
  const legs: ExpressDropOffResolvedLeg[] = rawLegs.map((leg) => {
    const freeAlternativeAvailable = canOfferExpressFreeAlternative({
      airportCode: leg.airportCode,
      service: leg.service,
    });
    const selected = resolveLegSelected({
      selected: input.selected,
      outboundSelected: input.outboundSelected,
      returnSelected: input.returnSelected,
      leg: leg.leg,
      freeAlternativeAvailable,
    });
    const feeIfSelectedGbp = roundGbp(leg.feeGbp);
    return {
      ...leg,
      selected,
      freeAlternativeAvailable,
      feeIfSelectedGbp,
      chargedFeeGbp: selected ? feeIfSelectedGbp : 0,
    };
  });
  const eligible = legs.length > 0;
  const airportCode = eligible ? legs[0]!.airportCode : null;
  const service = eligible ? legs[0]!.service : null;
  const freeAlternativeAvailable = legs.some((leg) => leg.freeAlternativeAvailable);
  const feeIfSelectedGbp = roundGbp(
    legs.reduce((sum, leg) => sum + leg.feeIfSelectedGbp, 0),
  );
  const outbound = legs.find((leg) => leg.leg === "outbound");
  const ret = legs.find((leg) => leg.leg === "return");
  const outboundSelected = outbound?.selected ?? false;
  const returnSelected = ret?.selected ?? false;
  const outboundFeeGbp = outbound?.chargedFeeGbp ?? 0;
  const returnFeeGbp = ret?.chargedFeeGbp ?? 0;
  const feeGbp = roundGbp(outboundFeeGbp + returnFeeGbp);
  const selected = eligible && legs.some((leg) => leg.selected);

  return {
    eligible,
    airportCode,
    service,
    freeAlternativeAvailable,
    feeIfSelectedGbp,
    selected,
    feeGbp,
    outboundSelected,
    returnSelected,
    outboundFeeGbp,
    returnFeeGbp,
    legs,
  };
}

/**
 * Final customer total: transfer fare + extras + Express (when selected).
 * Removing Express sets that fee to £0 — it does not discount the transfer fare.
 */
export function composeFareWithExpressDropOff(input: {
  transferFareGbp: number;
  extrasGbp?: number;
  expressDropOffFeeGbp?: number;
}): {
  transferFareGbp: number;
  extrasGbp: number;
  expressDropOffFeeGbp: number;
  totalGbp: number;
} {
  const transferFareGbp = roundGbp(Math.max(0, Number(input.transferFareGbp) || 0));
  const extrasGbp = roundGbp(Math.max(0, Number(input.extrasGbp) || 0));
  const expressDropOffFeeGbp = roundGbp(
    Math.max(0, Number(input.expressDropOffFeeGbp) || 0),
  );
  return {
    transferFareGbp,
    extrasGbp,
    expressDropOffFeeGbp,
    totalGbp: roundGbp(transferFareGbp + extrasGbp + expressDropOffFeeGbp),
  };
}

export function expressDropOffRecommendedLabel(
  airportCode: ExpressDropOffAirportCode,
  service: ExpressAirportService = "drop-off",
): string {
  const fee = EXPRESS_DROP_OFF_FEES_GBP[airportCode];
  void service;
  return `Express terminal — ${formatExpressDropOffGbp(fee)} included`;
}

export function expressDropOffRemoveLabel(
  airportCode: ExpressDropOffAirportCode,
  service: ExpressAirportService = "drop-off",
): string {
  const fee = EXPRESS_DROP_OFF_FEES_GBP[airportCode];
  if (service === "pick-up") {
    return `Free pick-up area — save ${formatExpressDropOffGbp(fee)}`;
  }
  return `Free drop-off area — save ${formatExpressDropOffGbp(fee)}`;
}

export function expressDropOffRemovedExplanation(
  service: ExpressAirportService = "drop-off",
): string {
  return service === "pick-up"
    ? EXPRESS_PICK_UP_REMOVED_EXPLANATION
    : EXPRESS_DROP_OFF_REMOVED_EXPLANATION;
}

export function expressDropOffBreakdownLabel(
  airportCode: ExpressDropOffAirportCode,
  selected: boolean,
  service: ExpressAirportService = "drop-off",
  feeGbp?: number,
): string {
  const name = EXPRESS_DROP_OFF_AIRPORT_NAMES[airportCode];
  const fee =
    typeof feeGbp === "number" && Number.isFinite(feeGbp)
      ? roundGbp(feeGbp)
      : EXPRESS_DROP_OFF_FEES_GBP[airportCode];
  const label = service === "pick-up" ? "Express Pick-Up" : "Express Drop-Off";
  if (selected) {
    return `${name} ${label}: ${formatExpressDropOffGbp(fee)}`;
  }
  if (service === "pick-up") {
    return `Free pick-up selected — you save ${formatExpressDropOffGbp(fee)}`;
  }
  return `Free drop-off selected — you save ${formatExpressDropOffGbp(fee)}`;
}

export function expressDropOffConfirmRemovalLabel(
  service: ExpressAirportService = "drop-off",
): string {
  if (service === "pick-up") {
    return "I understand I will meet my driver at the designated free pick-up area rather than the Express terminal.";
  }
  return "I understand I will be dropped at the designated free drop-off area rather than the Express terminal.";
}

export function expressAirportLegendLabel(
  service: ExpressAirportService = "drop-off",
): string {
  return service === "pick-up" ? "Airport Express Pick-Up" : "Airport Express Drop-Off";
}

/** Visible heading above the always-on quote-result choice. */
export function expressAirportOptionHeading(
  service: ExpressAirportService = "drop-off",
): string {
  return service === "pick-up" ? "Choose your pickup option" : "Choose your drop-off option";
}

/** Optional checkout link — destination is unchanged; this is airport access only. */
export function expressCheckoutChangeLabel(
  _service: ExpressAirportService | "combined" = "drop-off",
): string {
  void _service;
  return "Change airport access";
}

export function expressQuoteExpressTitle(
  airportCode: ExpressDropOffAirportCode,
  service: ExpressAirportService,
  _expressSelected?: boolean,
  /** Dashboard amount for this visit; the built-in amount only when not given. */
  feeGbp?: number,
): string {
  void _expressSelected;
  const fee = formatExpressDropOffGbp(
    typeof feeGbp === "number" && Number.isFinite(feeGbp) ? roundGbp(feeGbp) : EXPRESS_DROP_OFF_FEES_GBP[airportCode],
  );
  const product = service === "pick-up" ? "Express Pickup" : "Express Drop-Off";
  return `${product} — +${fee}`;
}

export function expressQuoteExpressHint(service: ExpressAirportService = "drop-off"): string {
  return service === "pick-up"
    ? "Meet your driver at the designated terminal pickup area · Minimal walking"
    : "Drop-off close to the terminal entrance · Minimal walking";
}

export function expressQuoteFreeTitle(
  _airportCode: ExpressDropOffAirportCode,
  service: ExpressAirportService,
  _freeSelected?: boolean,
): string {
  void _airportCode;
  void _freeSelected;
  return service === "pick-up" ? "Free Pickup — Included" : "Free Drop-Off — Included";
}

/**
 * Free-option description. Belfast City Long Stay is the free pickup point only —
 * never describe it as the free drop-off.
 */
export function expressQuoteFreeHint(
  service: ExpressAirportService = "drop-off",
  airportCode?: string | null,
): string {
  const code = normaliseExpressDropOffAirport(airportCode);
  if (code === "BFS") {
    return service === "pick-up"
      ? "Meet at the Long Stay car park · Around a 5-minute walk from the terminal"
      : "Long Stay car park · Around a 5-minute walk to the terminal";
  }
  if (code === "BHD") {
    return service === "pick-up"
      ? "Meet at the Long Stay car park · Approximately a 5–10 minute walk from the terminal"
      : "Use the airport's designated free drop-off area";
  }
  return service === "pick-up"
    ? "Meet your driver at the designated free pickup area."
    : "Drop-off at the designated free drop-off area.";
}

/** Confirmation under the selector. £X is the optional upgrade; £XX is the current total. */
export function expressQuoteSelectionConfirmation(input: {
  service: ExpressAirportService;
  expressSelected: boolean;
  feeGbp: number;
  totalGbp?: number | null;
}): string {
  const fee = formatExpressDropOffGbp(input.feeGbp);
  const total =
    typeof input.totalGbp === "number" && Number.isFinite(input.totalGbp)
      ? formatExpressDropOffGbp(input.totalGbp)
      : null;
  if (input.service === "pick-up") {
    if (input.expressSelected) {
      return total
        ? `✓ Express Pickup selected — ${fee} added. Your total is ${total}.`
        : `✓ Express Pickup selected — ${fee} added.`;
    }
    return total
      ? `✓ Free pickup selected — your fare remains ${total}.`
      : "✓ Free pickup selected.";
  }
  if (input.expressSelected) {
    return total
      ? `✓ Express Drop-Off selected — ${fee} added. Your total is ${total}.`
      : `✓ Express Drop-Off selected — ${fee} added.`;
  }
  return total
    ? `✓ Free drop-off selected — your fare remains ${total}.`
    : "✓ Free drop-off selected.";
}

export function combinedQuoteExpressTitle(totalFeeGbp: number, expressSelected: boolean): string {
  const fee = formatExpressDropOffGbp(totalFeeGbp);
  return expressSelected ? `Express access — ${fee} included` : `Express access — add ${fee}`;
}

export function combinedQuoteFreeTitle(totalFeeGbp: number, freeSelected: boolean): string {
  const fee = formatExpressDropOffGbp(totalFeeGbp);
  return freeSelected ? `Free airport areas — £0` : `Free airport areas — save ${fee}`;
}

export function combinedQuoteExpressHint(
  airportCode: string | null | undefined,
  /** Dashboard amount per visit; the built-in amount only when not given. */
  perVisitFeeGbp?: number,
): string {
  const fee = formatExpressDropOffGbp(
    typeof perVisitFeeGbp === "number" && Number.isFinite(perVisitFeeGbp)
      ? roundGbp(perVisitFeeGbp)
      : getExpressDropOffFeeGbp(airportCode),
  );
  return `${fee} Drop-Off + ${fee} Pick-Up · Both at the terminal`;
}

export function combinedQuoteFreeHint(): string {
  return "Free Drop-Off + Free Pick-Up areas";
}

export function expressAvoidedChargeMessage(
  service: ExpressAirportService = "drop-off",
): string {
  return service === "pick-up"
    ? "You’ve avoided the Express Pick-Up charge"
    : "You’ve avoided the Express Drop-Off charge";
}

/**
 * Combined return-booking airport access choice (customer-facing UX).
 *
 * Internally each leg is still resolved and stored independently (see
 * `resolveExpressDropOffLegs` / `ExpressDropOffResolvedLeg`), but on a return
 * journey the customer is shown a single "Airport access" control that applies
 * the same Express/free choice to both the outbound and return legs together —
 * it reduces mobile clutter and surfaces the full £ difference in one place.
 */
export const COMBINED_AIRPORT_ACCESS_RETURN_NOTE =
  "For return bookings, your selection applies to both your outbound and return airport journeys.";

export function combinedAirportAccessRecommendedLabel(totalFeeGbp: number): string {
  return `Express terminal — ${formatExpressDropOffGbp(totalFeeGbp)} included`;
}

export function combinedAirportAccessRemoveLabel(totalFeeGbp: number): string {
  return `Free drop-off area — save ${formatExpressDropOffGbp(totalFeeGbp)}`;
}

export function combinedAirportAccessConfirmRemovalLabel(): string {
  return "I understand that the designated free airport areas will be used for both journeys.";
}

export function combinedAirportAccessBreakdownLabel(
  selected: boolean,
  totalFeeGbp: number,
): string {
  if (selected) {
    return `Express airport access (both journeys): ${formatExpressDropOffGbp(totalFeeGbp)}`;
  }
  return `Free airport areas selected (both journeys) — you save ${formatExpressDropOffGbp(totalFeeGbp)}`;
}

/** True only when every leg can offer the free alternative — required to show the combined free option. */
export function combinedFreeAlternativeAvailable(
  legs: Pick<ExpressDropOffResolvedLeg, "freeAlternativeAvailable">[],
): boolean {
  return legs.length > 0 && legs.every((leg) => leg.freeAlternativeAvailable);
}

/** Explicit customer choice — never infer from final price alone. */
export type AirportAccessOption = "express" | "free" | "meet-greet";

/** Structured fields for quotes / bookings / emails. */
export type ExpressDropOffPersistedFields = {
  expressDropOffSelected: boolean;
  expressDropOffFee: number;
  expressDropOffAirport: ExpressDropOffAirportCode | null;
  outboundExpressDropOffSelected?: boolean;
  returnExpressDropOffSelected?: boolean;
  outboundAirportAccessOption?: AirportAccessOption | null;
  returnAirportAccessOption?: AirportAccessOption | null;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
};

export function toExpressDropOffPersistedFields(
  selection: ExpressDropOffSelection,
): ExpressDropOffPersistedFields {
  const outbound = selection.legs.find((leg) => leg.leg === "outbound");
  const ret = selection.legs.find((leg) => leg.leg === "return");
  return {
    expressDropOffSelected: selection.eligible ? selection.selected : false,
    expressDropOffFee: selection.feeGbp,
    expressDropOffAirport: selection.eligible ? selection.airportCode : null,
    ...(outbound
      ? {
          outboundExpressDropOffSelected: outbound.selected,
          outboundAirportAccessOption: outbound.selected ? "express" : "free",
          outboundAirportAccessChargeGbp: outbound.chargedFeeGbp,
        }
      : {}),
    ...(ret
      ? {
          returnExpressDropOffSelected: ret.selected,
          returnAirportAccessOption: ret.selected ? "express" : "free",
          returnAirportAccessChargeGbp: ret.chargedFeeGbp,
        }
      : {}),
  };
}

/**
 * Resolve the explicit airport-access choice from persisted Express fields.
 * Returns null when Express was not offered for this journey.
 */
export function resolveAirportAccessOption(input: {
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
}): AirportAccessOption | null {
  const airport = normaliseExpressDropOffAirport(input.expressDropOffAirport);
  if (!airport) {
    return null;
  }
  if (typeof input.expressDropOffSelected !== "boolean") {
    // Fee alone can still indicate a charged Express selection.
    if (typeof input.expressDropOffFee === "number" && input.expressDropOffFee > 0) {
      return "express";
    }
    return null;
  }
  return input.expressDropOffSelected ? "express" : "free";
}

/**
 * Customer journey-details line (confirmation page + email).
 * Example: "Airport access option: Express Drop-Off — £5.00"
 * Example: "Airport access option: Free designated drop-off area — short walk to terminal"
 */
export function formatAirportAccessOptionCustomerLine(input: {
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
  fromAirport?: boolean | null;
  service?: ExpressAirportService | null;
  airportAccessOption?: AirportAccessOption | null;
}): string | null {
  if (input.airportAccessOption === "meet-greet") {
    const fee =
      typeof input.expressDropOffFee === "number" && input.expressDropOffFee > 0
        ? roundGbp(input.expressDropOffFee)
        : 0;
    return `Airport access option: ${meetGreetCustomerValue(fee)}`;
  }
  const option = resolveAirportAccessOption(input);
  if (!option) return null;
  const airport = normaliseExpressDropOffAirport(input.expressDropOffAirport);
  if (!airport) return null;
  const service =
    input.service ?? resolveExpressAirportService({ fromAirport: input.fromAirport });
  return `Airport access: ${formatAirportAccessLegCustomerValue({ option, airportCode: airport, service, feeGbp: input.expressDropOffFee ?? 0 })}`;
}

function formatAirportAccessLegCustomerValue(input: {
  option: AirportAccessOption;
  airportCode: ExpressDropOffAirportCode | string;
  service: ExpressAirportService;
  feeGbp?: number;
}): string {
  if (input.option === "meet-greet") {
    const fee =
      typeof input.feeGbp === "number" && input.feeGbp >= 0
        ? roundGbp(input.feeGbp)
        : meetGreetFeeGbp(input.airportCode);
    return meetGreetCustomerValue(fee);
  }
  return input.option === "express"
    ? `Terminal Access (${input.service}) — ${formatExpressDropOffGbp(input.feeGbp ?? 0)}`
    : `Free Airport Access (${input.service}) — Long Stay car park, away from terminal doors — £0`;
}

type StoredAccessLineInput = {
  terminalAccessVisits?: import("./meet-greet").QuotedAirportAccessLeg[];
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  isAirportToAirport?: boolean | null;
  pickupAirportCode?: string | null;
  dropoffAirportCode?: string | null;
  outboundExpressDropOffSelected?: boolean | null;
  returnExpressDropOffSelected?: boolean | null;
  outboundAirportAccessOption?: AirportAccessOption | null;
  returnAirportAccessOption?: AirportAccessOption | null;
  meetGreetFeeGbp?: number | null;
  outboundAirportAccessChargeGbp?: number | null;
  returnAirportAccessChargeGbp?: number | null;
  airportAccessOption?: AirportAccessOption | null;
  /**
   * Keep the old wording (Meet & Greet price inside the line, whole pounds). Used by the booking
   * request message and confirmation page. Invoices and confirmation emails leave it off: they price
   * Meet & Greet in its own row and show every amount to two decimal places.
   */
  requestSummaryFormat?: boolean;
};

type StoredAccessRow = {
  leg: "outbound" | "return";
  service: ExpressAirportService;
  airportCode: string;
  option: AirportAccessOption;
  feeGbp: number;
  /** The terminal charge of a pickup that also has Meet & Greet (its own row follows). */
  withMeetGreet?: boolean;
};

function storedAccessRows(input: StoredAccessLineInput): StoredAccessRow[] {
  const selection = resolveExpressDropOff({
    airportCode: input.expressDropOffAirport ?? input.airportCode,
    fromAirport: input.fromAirport,
    returnJourney: input.returnJourney,
    selected: input.expressDropOffSelected,
    outboundSelected: input.outboundExpressDropOffSelected,
    returnSelected: input.returnExpressDropOffSelected,
  });
  const rows: StoredAccessRow[] = input.terminalAccessVisits
    ? input.terminalAccessVisits.flatMap((row): StoredAccessRow[] => {
        // Owner, 25 Dec 2026: a Meet & Greet pickup keeps the always-included terminal charge and
        // adds the Meet & Greet price, so each is shown at its own amount. Bookings made before
        // that carry no terminal charge on a Meet & Greet visit and read exactly as they did.
        const terminalGbp = row.option === "meet-greet" ? roundGbp(Math.max(0, Number(row.expressFeeGbp) || 0)) : 0;
        if (!(terminalGbp > 0)) return [{ ...row, feeGbp: row.chargeGbp }];
        const visit = { leg: row.leg, service: row.service, airportCode: row.airportCode };
        return [
          { ...visit, option: "express", feeGbp: terminalGbp, withMeetGreet: true },
          { ...visit, option: "meet-greet", feeGbp: roundGbp(Math.max(0, row.chargeGbp - terminalGbp)) },
        ];
      })
    : selection.legs.map((leg) => {
    const explicit =
      leg.leg === "return" ? input.returnAirportAccessOption : input.outboundAirportAccessOption;
    const charged =
      leg.leg === "return"
        ? input.returnAirportAccessChargeGbp
        : input.outboundAirportAccessChargeGbp;
    const option: AirportAccessOption =
      explicit === "meet-greet" && leg.service === "pick-up"
        ? "meet-greet"
        : explicit === "express" || explicit === "free"
          ? explicit
          : leg.selected
            ? "express"
            : "free";
    const feeGbp =
      option === "meet-greet"
        ? typeof input.meetGreetFeeGbp === "number" && leg.leg === "outbound"
          ? input.meetGreetFeeGbp
          : typeof charged === "number" && charged > 0
          ? roundGbp(charged)
          : meetGreetFeeGbp(leg.airportCode)
        : option === "express"
          ? typeof charged === "number" && charged > 0
            ? roundGbp(charged)
            : leg.feeIfSelectedGbp
          : 0;
    return {
      leg: leg.leg,
      service: leg.service,
      airportCode: leg.airportCode,
      option,
      feeGbp,
    };
  });

  const pickupLegs = listAirportPickupLegs({
    airportCode: input.airportCode ?? input.expressDropOffAirport,
    fromAirport: input.fromAirport,
    returnJourney: input.returnJourney,
    isAirportToAirport: input.isAirportToAirport,
    pickupAirportCode: input.pickupAirportCode,
    dropoffAirportCode: input.dropoffAirportCode,
  });
  for (const pickup of pickupLegs) {
    if (rows.some((row) => row.leg === pickup.leg && row.service === "pick-up")) continue;
    const explicit =
      pickup.leg === "return" ? input.returnAirportAccessOption : input.outboundAirportAccessOption;
    const fallback =
      pickup.leg === "outbound" && input.airportAccessOption === "meet-greet"
        ? "meet-greet"
        : null;
    if (explicit !== "meet-greet" && fallback !== "meet-greet") continue;
    const charged =
      pickup.leg === "return"
        ? input.returnAirportAccessChargeGbp
        : input.outboundAirportAccessChargeGbp;
    rows.push({
      leg: pickup.leg,
      service: "pick-up",
      airportCode: pickup.airportCode,
      option: "meet-greet",
      feeGbp:
        pickup.leg === "outbound" && typeof input.meetGreetFeeGbp === "number"
          ? input.meetGreetFeeGbp
          : typeof charged === "number" && charged >= 0
          ? roundGbp(charged)
          : meetGreetFeeGbp(pickup.airportCode),
    });
  }
  return rows;
}

/**
 * Customer confirmation lines. Return bookings get one line per applicable leg.
 */
export function formatAirportAccessOptionCustomerLines(input: StoredAccessLineInput): string[] {
  const lines = formatAirportAccessOptionCustomerLinesRaw(input);
  if (input.requestSummaryFormat) return lines;
  return lines.map((line) =>
    line
      // Meet & Greet is priced in its own invoice row, so the description carries no second price.
      .replace(/(Meet & Greet) — £\d+(?:\.\d{1,2})?(?=[.\s]|$)/, "$1")
      // Customer invoices show every amount to two decimal places.
      .replace(/£(\d+)(?![\d.])/g, "£$1.00"),
  );
}

function formatAirportAccessOptionCustomerLinesRaw(input: StoredAccessLineInput): string[] {
  const rows = storedAccessRows(input);
  if (rows.length === 0) return [];
  if (rows.length === 1) {
    const row = rows[0]!;
    if (row.option === "meet-greet") {
      return [`Airport access option: ${meetGreetCustomerValue(row.feeGbp)}`];
    }
    const one = formatAirportAccessOptionCustomerLine({
      ...input,
      service: row.service,
      expressDropOffSelected: row.option === "express",
      expressDropOffFee: row.option === "express" ? row.feeGbp : 0,
      expressDropOffAirport: normaliseExpressDropOffAirport(row.airportCode),
      airportAccessOption: row.option,
    });
    return one ? [one] : [];
  }
  // One pickup with its terminal charge and Meet & Greet: the same two lines a customer would see
  // for each on its own, with no "Outbound" label on a single journey.
  const oneVisit = storedRowsAreOneVisit(rows);
  return rows.map((row) => {
    const value = formatAirportAccessLegCustomerValue({
      option: row.option,
      airportCode: row.airportCode,
      service: row.service,
      feeGbp: row.feeGbp,
    });
    if (oneVisit) return row.option === "meet-greet" ? `Airport access option: ${value}` : `Airport access: ${value}`;
    const prefix = row.leg === "outbound" ? "Outbound" : "Return";
    return `${prefix} airport access: ${value}`;
  });
}

/** Every row belongs to the same airport visit (a pickup's terminal charge plus its Meet & Greet). */
function storedRowsAreOneVisit(rows: StoredAccessRow[]): boolean {
  const first = rows[0];
  return Boolean(first) && rows.length > 1 &&
    rows.every((row) => row.leg === first!.leg && row.service === first!.service && row.airportCode === first!.airportCode);
}

function formatStoredAccessOwnerValue(row: StoredAccessRow, prefixed: boolean): string {
  const prefix = prefixed ? (row.leg === "outbound" ? "OUTBOUND " : "RETURN ") : "";
  if (row.option === "meet-greet") {
    return `${prefix}AIRPORT ACCESS: ${meetGreetOwnerValue(row.feeGbp)}`;
  }
  if (row.option === "express") {
    // With Meet & Greet the driver is in arrivals, not at the Express area: name the charge only.
    return `${prefix}AIRPORT ACCESS: ${row.withMeetGreet ? "TERMINAL ACCESS" : "EXPRESS"} — ${formatExpressDropOffGbp(row.feeGbp)} PAID`;
  }
  return row.service === "pick-up"
    ? `${prefix}AIRPORT ACCESS: FREE PICK-UP AREA`
    : `${prefix}AIRPORT ACCESS: FREE DROP-OFF AREA`;
}

export function formatAirportAccessOptionOwnerLines(input: StoredAccessLineInput): string[] {
  const rows = storedAccessRows(input);
  if (rows.length === 0) return [];
  const prefixed = rows.length > 1 && !storedRowsAreOneVisit(rows);
  return rows.map((row) => formatStoredAccessOwnerValue(row, prefixed));
}

/**
 * True only when the booking records a positive terminal (Express) access charge at a Belfast airport.
 * A chosen option with no charge recorded, a waived (£0) charge, Meet & Greet alone and the free area do
 * not count, and neither does any Dublin or Derry visit.
 */
export function hasPaidBelfastTerminalAccess(input: StoredAccessLineInput): boolean {
  const belfast = (code?: string | null) => normaliseExpressDropOffAirport(code) != null;
  if (input.terminalAccessVisits) {
    return input.terminalAccessVisits.some((visit) => belfast(visit.airportCode) && Number(visit.expressFeeGbp) > 0);
  }
  return storedAccessRows(input).some((row) => {
    if (row.option !== "express" || !belfast(row.airportCode)) return false;
    const charged = row.leg === "return" ? input.returnAirportAccessChargeGbp : input.outboundAirportAccessChargeGbp;
    return Number(charged ?? input.expressDropOffFee) > 0;
  });
}

/**
 * Owner/admin alert line — intentionally loud for phone scanning.
 * Example: "AIRPORT ACCESS: EXPRESS — £5 PAID"
 * Example: "AIRPORT ACCESS: FREE DROP-OFF AREA"
 */
export function formatAirportAccessOptionOwnerLine(input: {
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
  fromAirport?: boolean | null;
  service?: ExpressAirportService | null;
  airportAccessOption?: AirportAccessOption | null;
}): string | null {
  if (input.airportAccessOption === "meet-greet") {
    const fee =
      typeof input.expressDropOffFee === "number" && input.expressDropOffFee > 0
        ? roundGbp(input.expressDropOffFee)
        : meetGreetFeeGbp(input.expressDropOffAirport);
    return `AIRPORT ACCESS: ${meetGreetOwnerValue(fee)}`;
  }
  const option = resolveAirportAccessOption(input);
  if (!option) return null;
  const airport = normaliseExpressDropOffAirport(input.expressDropOffAirport);
  if (!airport) return null;
  const service =
    input.service ?? resolveExpressAirportService({ fromAirport: input.fromAirport });
  if (option === "express") {
    const fee =
      typeof input.expressDropOffFee === "number" && input.expressDropOffFee > 0
        ? roundGbp(input.expressDropOffFee)
        : EXPRESS_DROP_OFF_FEES_GBP[airport];
    const feeLabel = formatExpressDropOffGbp(fee).replace(/^£/, "£");
    return `AIRPORT ACCESS: EXPRESS — ${feeLabel} PAID`;
  }
  return service === "pick-up"
    ? "AIRPORT ACCESS: FREE PICK-UP AREA"
    : "AIRPORT ACCESS: FREE DROP-OFF AREA";
}

/**
 * Owner dashboard detail value (compact, under "Airport access" label).
 * Example: "Express — £5 paid"
 * Example: "Free drop-off area"
 */
export function formatAirportAccessOptionDashboardValue(input: StoredAccessLineInput & {
  service?: ExpressAirportService | null;
}): string | null {
  const rows = storedAccessRows(input);
  if (input.terminalAccessVisits || rows.some((row) => row.option === "meet-greet")) {
    return rows
      .map((row) => {
        const label = row.option === "meet-greet"
          ? meetGreetDashboardValue(row.feeGbp)
          : row.option === "express"
            ? `Terminal Access — ${formatExpressDropOffGbp(row.feeGbp)} paid`
            : row.service === "pick-up"
              ? "Free pick-up area"
              : "Free drop-off area";
        return rows.length > 1 && !storedRowsAreOneVisit(rows)
          ? `${row.leg === "outbound" ? "Outbound" : "Return"} ${row.airportCode} ${row.service}: ${label}`
          : label;
      })
      .join(" · ");
  }
  const option = resolveAirportAccessOption(input);
  if (!option) return null;
  const airport = normaliseExpressDropOffAirport(input.expressDropOffAirport);
  if (!airport) return null;
  const service =
    input.service ?? resolveExpressAirportService({ fromAirport: input.fromAirport });
  if (option === "express") {
    const fee =
      typeof input.expressDropOffFee === "number" && input.expressDropOffFee > 0
        ? roundGbp(input.expressDropOffFee)
        : EXPRESS_DROP_OFF_FEES_GBP[airport];
    return `Express — ${formatExpressDropOffGbp(fee)} paid`;
  }
  return service === "pick-up" ? "Free pick-up area" : "Free drop-off area";
}

/**
 * Payment / booking may continue when Express is kept, ineligible, or the
 * customer has explicitly chosen the free airport area. Selecting Free is
 * confirmation — a separate acknowledgement checkbox is not required.
 */
export function canProceedWithoutExpressDropOff(input: {
  eligible: boolean;
  selected: boolean;
  removalAcknowledged: boolean;
  freeAlternativeAvailable?: boolean;
}): boolean {
  if (!input.eligible || input.selected) return true;
  if (input.freeAlternativeAvailable === false) return false;
  return true;
}

/** Every Express leg must be Express-selected or an explicit Free-area choice. */
export function canProceedWithoutExpressDropOffLegs(
  selection: ExpressDropOffSelection,
  acknowledgements: {
    outbound?: boolean;
    return?: boolean;
  },
): boolean {
  if (!selection.eligible) return true;
  return selection.legs.every((leg) =>
    canProceedWithoutExpressDropOff({
      eligible: true,
      selected: leg.selected,
      removalAcknowledged:
        leg.leg === "return"
          ? Boolean(acknowledgements.return)
          : Boolean(acknowledgements.outbound),
      freeAlternativeAvailable: leg.freeAlternativeAvailable,
    }),
  );
}

/** Parse customer Express choice — fee amounts from the browser are ignored. */
export function parseCustomerExpressDropOffSelected(
  value: unknown,
  fallbackWhenMissing = true,
): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return fallbackWhenMissing;
}

/**
 * When Express becomes newly eligible, default the customer choice to selected.
 * Do not override an explicit remove when the journey was already eligible.
 */
export function shouldDefaultExpressSelectedOnNewEligibility(input: {
  wasEligible: boolean;
  nowEligible: boolean;
}): boolean {
  return Boolean(input.nowEligible) && !Boolean(input.wasEligible);
}

/** Email / summary line when Express applies or was declined. */
export function formatExpressDropOffSummaryLine(input: {
  expressDropOffSelected?: boolean | null;
  expressDropOffFee?: number | null;
  expressDropOffAirport?: string | null;
  fromAirport?: boolean | null;
  service?: ExpressAirportService | null;
}): string | null {
  if (
    typeof input.expressDropOffSelected !== "boolean" &&
    typeof input.expressDropOffFee !== "number"
  ) {
    return null;
  }
  const airport = normaliseExpressDropOffAirport(input.expressDropOffAirport);
  if (!airport) {
    return null;
  }
  const service =
    input.service ?? resolveExpressAirportService({ fromAirport: input.fromAirport });
  return formatAirportAccessLegCustomerValue({ option: input.expressDropOffSelected ? "express" : "free", airportCode: airport, service, feeGbp: input.expressDropOffFee ?? 0 });
}
