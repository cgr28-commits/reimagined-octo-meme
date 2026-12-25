import { DEFAULT_TERMINAL_ACCESS_FEES } from "./terminal-access-config";
/** Optional Belfast airport access, charged once per visit after the vehicle fare. */

export const MEET_GREET_OPTION = "meet-greet" as const;

export const MEET_GREET_DESCRIPTION =
  "Your driver will meet you inside the airport arrivals area with a personalised name board and assist you with your luggage.";

export const MEET_GREET_DRIVER_NOTE =
  "Meet & Greet: enter the terminal arrivals area with a personalised name board and assist with luggage.";

export type MeetGreetAirportCode = "BFS" | "BHD" | "DUB";

/**
 * How a paid Meet & Greet pickup is priced while the Belfast terminal charge is part of every
 * standard fare (owner switch "Always include Belfast airport access charges"):
 * - "on-top": the terminal charge stays and the Meet & Greet price is added to the standard quoted
 *   fare (owner, 25 Dec 2026).
 * - "replaces-terminal-access": Meet & Greet takes the place of that pickup's terminal charge
 *   (owner, 19 Dec 2026).
 * With the switch off, and at Dublin, the two rules give the same amounts.
 */
export type MeetGreetPricingRule = "on-top" | "replaces-terminal-access";

/**
 * The rule a price follows when none is named. The payment handler always names one (below), so
 * this is what the website shows and what saved quotes and the owner's quote tools work out.
 * Step 1 of the 25 Dec 2026 change leaves it as it was: no price changes until the website
 * switches in step 2 (docs/meet-greet-on-top.md).
 */
export const MEET_GREET_PRICING_RULE: MeetGreetPricingRule = "replaces-terminal-access";

/**
 * Sent with a payment request by a page that totals Meet & Greet on top of the terminal charge.
 * The payment handler then works the amount out by that rule. A page that does not send it is
 * charged by the rule it totalled with, "replaces-terminal-access", so a page that was open
 * across a release is charged the price it showed instead of being refused.
 * The marker selects a rule. It never carries an amount.
 */
export const MEET_GREET_PRICING_ON_TOP = "on-top-of-terminal-access-v1";

export type AirportAccessChoice = "express" | "free" | "meet-greet";

export type TerminalAccessChoices = Partial<Record<string, AirportAccessChoice>>;

export function airportVisitKey(visit: {leg: string; airportCode: string; service: string}): string {
  return `${visit.leg}:${visit.airportCode}:${visit.service}`;
}

/** Allow only choices; browser-supplied prices and unknown keys never enter pricing. */
export function parseTerminalAccessChoices(value: unknown): TerminalAccessChoices {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, choice]) =>
    /^(outbound|return):(BFS|BHD):(pick-up|drop-off)$/.test(key) && isAirportAccessChoice(choice)
  )) as TerminalAccessChoices;
}

export function listTerminalAccessVisits(input: {
  airportCode?: string | null; fromAirport?: boolean | null; returnJourney?: boolean | null;
  isAirportToAirport?: boolean | null; pickupAirportCode?: string | null; dropoffAirportCode?: string | null;
}): Array<{leg: "outbound" | "return"; service: "pick-up" | "drop-off"; airportCode: "BFS" | "BHD"}> {
  const rows: Array<{leg: "outbound" | "return"; service: "pick-up" | "drop-off"; airportCode: "BFS" | "BHD"}> = [];
  const add = (leg: "outbound" | "return", service: "pick-up" | "drop-off", airport: string | null | undefined) => {
    if (airport === "BFS" || airport === "BHD") rows.push({ leg, service, airportCode: airport });
  };
  if (input.isAirportToAirport) {
    add("outbound", "pick-up", input.pickupAirportCode);
    add("outbound", "drop-off", input.dropoffAirportCode);
    if (input.returnJourney) {
      add("return", "pick-up", input.dropoffAirportCode);
      add("return", "drop-off", input.pickupAirportCode);
    }
  } else {
    add("outbound", input.fromAirport ? "pick-up" : "drop-off", input.airportCode);
    if (input.returnJourney) add("return", input.fromAirport ? "drop-off" : "pick-up", input.airportCode);
  }
  return rows;
}

export type MeetGreetFeesGbp = {
  bfsGbp: number;
  bhdGbp: number;
  dubGbp: number;
};

export const DEFAULT_MEET_GREET_FEES_GBP: Record<MeetGreetAirportCode, number> = {
  BFS: 15,
  BHD: 15,
  DUB: 15,
};

export function defaultMeetGreetFees(): MeetGreetFeesGbp {
  return {
    bfsGbp: DEFAULT_MEET_GREET_FEES_GBP.BFS,
    bhdGbp: DEFAULT_MEET_GREET_FEES_GBP.BHD,
    dubGbp: DEFAULT_MEET_GREET_FEES_GBP.DUB,
  };
}

function roundGbp(amount: number): number {
  return Math.round(Number(amount) * 100) / 100;
}

export function formatMeetGreetGbp(amount: number): string {
  const rounded = roundGbp(amount);
  if (!Number.isFinite(rounded)) return "£—";
  return `£${rounded.toFixed(rounded % 1 === 0 ? 0 : 2)}`;
}

export function normaliseMeetGreetAirport(
  code: string | null | undefined,
): MeetGreetAirportCode | null {
  const normalised = String(code ?? "")
    .trim()
    .toUpperCase();
  if (normalised === "BFS" || normalised === "BHD" || normalised === "DUB") {
    return normalised;
  }
  return null;
}

export function meetGreetFeeGbp(
  airportCode: string | null | undefined,
  fees?: MeetGreetFeesGbp | null,
): number {
  const code = normaliseMeetGreetAirport(airportCode);
  if (!code) return 0;
  const table = fees ?? defaultMeetGreetFees();
  const raw =
    code === "BFS" ? table.bfsGbp : code === "BHD" ? table.bhdGbp : table.dubGbp;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) {
    return DEFAULT_MEET_GREET_FEES_GBP[code];
  }
  return roundGbp(amount);
}

export function parseAirportAccessChoice(
  value: unknown,
  expressSelected = false,
): AirportAccessChoice {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  if (raw === "meet-greet" || raw === "meetgreet") return "meet-greet";
  if (raw === "express") return "express";
  if (raw === "free") return "free";
  return expressSelected ? "express" : "free";
}

export function isAirportAccessChoice(value: unknown): value is AirportAccessChoice {
  return value === "express" || value === "free" || value === "meet-greet";
}

export type AirportPickupLegRef = {
  leg: "outbound" | "return";
  airportCode: MeetGreetAirportCode;
};

/**
 * Pickup legs only. A to-airport return charges the return leg.
 * A from-airport return charges the outbound leg.
 * Airport-to-airport uses the pickup airport outbound and, on a return,
 * the original drop-off airport as the return pickup.
 */
export function listAirportPickupLegs(input: {
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  isAirportToAirport?: boolean | null;
  pickupAirportCode?: string | null;
  dropoffAirportCode?: string | null;
}): AirportPickupLegRef[] {
  if (input.isAirportToAirport) {
    const legs: AirportPickupLegRef[] = [];
    const pickup = normaliseMeetGreetAirport(input.pickupAirportCode);
    const dropoff = normaliseMeetGreetAirport(input.dropoffAirportCode);
    if (pickup) legs.push({ leg: "outbound", airportCode: pickup });
    if (input.returnJourney && dropoff) legs.push({ leg: "return", airportCode: dropoff });
    return legs;
  }

  const airportCode = normaliseMeetGreetAirport(input.airportCode);
  if (!airportCode) return [];
  const fromAirport = input.fromAirport === true;
  if (fromAirport) {
    return [{ leg: "outbound", airportCode }];
  }
  if (input.returnJourney) {
    return [{ leg: "return", airportCode }];
  }
  return [];
}

export type ExpressLegChargeSnapshot = {
  leg: "outbound" | "return";
  service: "pick-up" | "drop-off";
  airportCode: string;
  selected: boolean;
  chargedFeeGbp: number;
  /** Catalogue terminal-access fee for this visit; charged only when chosen. */
  feeGbp?: number;
  /** Same catalogue fee under the resolved-leg name. */
  feeIfSelectedGbp?: number;
};

/** Legacy catalogue fee fallback; the choice resolver decides whether it is charged. */
export function mandatoryTerminalFeeGbp(leg: ExpressLegChargeSnapshot): number {
  const catalogue = roundGbp(Math.max(0, Number(leg.feeGbp) || 0));
  if (catalogue > 0) return catalogue;
  const ifSelected = roundGbp(Math.max(0, Number(leg.feeIfSelectedGbp) || 0));
  if (ifSelected > 0) return ifSelected;
  return roundGbp(Math.max(0, Number(leg.chargedFeeGbp) || 0));
}

export type QuotedAirportAccessLeg = {
  leg: "outbound" | "return";
  service: "pick-up" | "drop-off";
  airportCode: string;
  option: AirportAccessChoice;
  /**
   * Terminal access charged on this visit. On a Meet & Greet pickup priced "on-top" it is the
   * always-included terminal charge, which stays in the fare; under the earlier rule it is 0.
   */
  expressFeeGbp: number;
  meetGreetFeeGbp: number;
  /** Terminal access plus Meet & Greet for this visit. */
  chargeGbp: number;
};

export type QuotedAirportAccess = {
  legs: QuotedAirportAccessLeg[];
  airportAccessChargeGbp: number;
  outboundAirportAccessChargeGbp: number;
  returnAirportAccessChargeGbp: number;
  outboundAirportAccessOption: AirportAccessChoice | null;
  returnAirportAccessOption: AirportAccessChoice | null;
  expressDropOffSelected: boolean;
  expressDropOffFee: number;
  expressDropOffAirport: "BFS" | "BHD" | null;
  outboundExpressDropOffSelected: boolean;
  returnExpressDropOffSelected: boolean;
  meetGreetFeeGbp: number;
  /** Pickup-leg option for the single-field driver/reminder flag. */
  airportAccessOption: AirportAccessChoice | null;
};

function expressAirportCode(code: string | null | undefined): "BFS" | "BHD" | null {
  const normalised = String(code ?? "")
    .trim()
    .toUpperCase();
  return normalised === "BFS" || normalised === "BHD" ? normalised : null;
}

/** Resolve optional Belfast services once per visit. Dublin fixed costs stay in the vehicle quote. */
export function quoteAirportAccessCharges(input: {
  expressLegs?: ExpressLegChargeSnapshot[] | null;
  airportCode?: string | null;
  fromAirport?: boolean | null;
  returnJourney?: boolean | null;
  isAirportToAirport?: boolean | null;
  pickupAirportCode?: string | null;
  dropoffAirportCode?: string | null;
  outboundChoice?: AirportAccessChoice | null;
  returnChoice?: AirportAccessChoice | null;
  fees?: MeetGreetFeesGbp | null;
  /** Executive airport pickup: Meet & Greet is part of the fare, not an extra charge. */
  meetGreetIncluded?: boolean;
  /** Owner Terminal Access settings; alwaysIncluded adds the charge to every Belfast visit. */
  terminalAccessFees?: { bfsGbp: number; bhdGbp: number; alwaysIncluded?: boolean };
  visitChoices?: TerminalAccessChoices;
  /**
   * Named only by the payment handler, from the paying page's marker (MEET_GREET_PRICING_ON_TOP).
   * Left out everywhere else, which gives MEET_GREET_PRICING_RULE.
   */
  meetGreetRule?: MeetGreetPricingRule;
}): QuotedAirportAccess {
  // Owner switch (19 Dec 2026): no free Long Stay option, so the terminal charge is always added.
  // Meet & Greet stays an optional pickup upgrade. Under "replaces-terminal-access" it takes the
  // place of that pickup's terminal charge; under "on-top" (owner, 25 Dec 2026) the terminal charge
  // stays and the Meet & Greet price is added to the standard quoted fare.
  // Business Class (meetGreetIncluded) already includes terminal access in its fare: never added.
  const alwaysIncluded = input.terminalAccessFees?.alwaysIncluded === true && !input.meetGreetIncluded;
  const meetGreetOnTop = (input.meetGreetRule ?? MEET_GREET_PRICING_RULE) === "on-top";
  const expressLegs: ExpressLegChargeSnapshot[] = listTerminalAccessVisits(input).map(visit => {
    const prior = input.expressLegs?.find(row => airportVisitKey(row) === airportVisitKey(visit));
    return prior ?? { ...visit, selected: false, chargedFeeGbp: 0, feeGbp: visit.airportCode === "BFS" ? DEFAULT_TERMINAL_ACCESS_FEES.bfsGbp : DEFAULT_TERMINAL_ACCESS_FEES.bhdGbp };
  });
  const pickupLegs = listAirportPickupLegs(input);
  const legs: QuotedAirportAccessLeg[] = [];

  for (const visit of expressLegs) {
    const pickup = visit.service === "pick-up";
    const requested = input.visitChoices?.[airportVisitKey(visit)] ?? (visit.leg === "return" ? input.returnChoice : input.outboundChoice);
    const option: AirportAccessChoice = pickup && input.meetGreetIncluded
      ? "meet-greet"
      : requested === "meet-greet" && pickup ? "meet-greet"
      : requested === "express" || alwaysIncluded ? "express" : "free";
    const configured = visit.airportCode === "BFS"
      ? input.terminalAccessFees?.bfsGbp : input.terminalAccessFees?.bhdGbp;
    const terminalFee = configured == null ? mandatoryTerminalFeeGbp(visit) : roundGbp(Math.max(0, configured));
    // "on-top": the terminal charge that is part of every standard fare stays when Meet & Greet is added.
    const terminalStaysWithMeetGreet = option === "meet-greet" && alwaysIncluded && meetGreetOnTop;
    const expressFeeGbp = option === "express" || terminalStaysWithMeetGreet ? terminalFee : 0;
    const meetGreetFee = option === "meet-greet" && !input.meetGreetIncluded
      ? meetGreetFeeGbp(visit.airportCode, input.fees) : 0;
    legs.push({ leg: visit.leg, service: visit.service, airportCode: visit.airportCode, option, expressFeeGbp, meetGreetFeeGbp: meetGreetFee,
      chargeGbp: roundGbp(expressFeeGbp + meetGreetFee) });
  }

  for (const pickup of pickupLegs) {
    if (legs.some((leg) => leg.leg === pickup.leg && leg.service === "pick-up")) continue;
    // Dublin parking and toll stay in fixed costs. Meet & Greet is not sold on top.
    legs.push({
      leg: pickup.leg,
      service: "pick-up",
      airportCode: pickup.airportCode,
      option: input.meetGreetIncluded ? "meet-greet" : "free",
      expressFeeGbp: 0,
      meetGreetFeeGbp: 0,
      chargeGbp: 0,
    });
  }

  const chargeFor = (legName: "outbound" | "return") =>
    roundGbp(
      legs
        .filter((leg) => leg.leg === legName)
        .reduce((sum, leg) => sum + leg.chargeGbp, 0),
    );
  const optionFor = (legName: "outbound" | "return"): AirportAccessChoice | null => {
    const rows = legs.filter((leg) => leg.leg === legName);
    if (rows.length === 0) return null;
    if (rows.some((row) => row.option === "meet-greet")) return "meet-greet";
    if (rows.some((row) => row.option === "express")) return "express";
    return rows[0]!.option;
  };
  const outbound = legs.find((leg) => leg.leg === "outbound") ?? null;
  const ret = legs.find((leg) => leg.leg === "return") ?? null;
  const outboundAirportAccessChargeGbp = chargeFor("outbound");
  const returnAirportAccessChargeGbp = chargeFor("return");
  const expressDropOffFee = roundGbp(
    legs.reduce((sum, leg) => sum + leg.expressFeeGbp, 0),
  );
  const meetGreetTotalGbp = roundGbp(
    legs.reduce((sum, leg) => sum + leg.meetGreetFeeGbp, 0),
  );
  const expressAirport =
    expressAirportCode(outbound?.airportCode) ??
    expressAirportCode(ret?.airportCode) ??
    expressAirportCode(input.airportCode);
  const pickupOption =
    (input.fromAirport === true ? outbound?.option : null) ??
    (input.returnJourney && input.fromAirport !== true ? ret?.option : null) ??
    legs.find((leg) => leg.option === "meet-greet")?.option ??
    outbound?.option ??
    ret?.option ??
    null;

  return {
    legs,
    airportAccessChargeGbp: roundGbp(
      outboundAirportAccessChargeGbp + returnAirportAccessChargeGbp,
    ),
    outboundAirportAccessChargeGbp,
    returnAirportAccessChargeGbp,
    outboundAirportAccessOption: optionFor("outbound"),
    returnAirportAccessOption: optionFor("return"),
    expressDropOffSelected: legs.some((leg) => leg.option === "express"),
    expressDropOffFee,
    expressDropOffAirport: expressAirport,
    outboundExpressDropOffSelected: outbound?.option === "express",
    returnExpressDropOffSelected: ret?.option === "express",
    meetGreetFeeGbp: meetGreetTotalGbp,
    airportAccessOption:
      input.meetGreetIncluded && pickupLegs.length > 0 ? "meet-greet" : pickupOption,
  };
}

export function meetGreetCustomerValue(feeGbp: number): string {
  if (roundGbp(feeGbp) <= 0) {
    return `Meet & Greet — included. ${MEET_GREET_DESCRIPTION}`;
  }
  return `Meet & Greet — ${formatMeetGreetGbp(feeGbp)}. ${MEET_GREET_DESCRIPTION}`;
}

export function meetGreetOwnerValue(feeGbp: number): string {
  if (roundGbp(feeGbp) <= 0) {
    return "MEET & GREET — INCLUDED — DRIVER ENTERS TERMINAL";
  }
  return `MEET & GREET — ${formatMeetGreetGbp(feeGbp)} — DRIVER ENTERS TERMINAL`;
}

export function meetGreetDashboardValue(feeGbp: number): string {
  return `Meet & Greet — ${formatMeetGreetGbp(feeGbp)} — enter the terminal`;
}

/** Optional booking-stage service; eligibility must use the server-resolved pickup. */
export function quoteOptionalMeetGreet(input: {
  selected: boolean;
  pickupAirportCode: string | null | undefined;
  fees: MeetGreetFeesGbp;
  included?: boolean;
}): { ok: true; feeGbp: number } | { ok: false; error: string } {
  if (!input.selected) return { ok: true, feeGbp: 0 };
  const airport = normaliseMeetGreetAirport(input.pickupAirportCode);
  if (!airport) return { ok: false, error: "Meet & Greet is available only for supported airport collections." };
  return { ok: true, feeGbp: input.included ? 0 : meetGreetFeeGbp(airport, input.fees) };
}

/**
 * Airport access option the customer bought for THIS leg's airport pick-up.
 * Return-leg pick-ups store their choice per leg (terminalAccessVisits /
 * returnAirportAccessOption); the booking-level airportAccessOption only
 * describes the outbound leg, so it must not decide a return pick-up.
 * Returns undefined when nothing is recorded for the leg (callers keep their
 * existing fallback).
 */
export function legPickupAirportAccessOption(
  booking:
    | {
        terminalAccessVisits?: QuotedAirportAccessLeg[] | null;
        outboundAirportAccessOption?: AirportAccessChoice | null;
        returnAirportAccessOption?: AirportAccessChoice | null;
        airportAccessOption?: AirportAccessChoice | null;
      }
    | null
    | undefined,
  leg: "outbound" | "return" | "any" | null | undefined,
  airportCode?: string | null,
): AirportAccessChoice | undefined {
  if (!booking) return undefined;
  if (leg === "any") {
    // Leg unknown: only trust an explicit pick-up visit at this airport.
    const code = String(airportCode ?? "").trim().toUpperCase();
    const anyVisit = booking.terminalAccessVisits?.find(
      (row) => row.service === "pick-up" && (!code || row.airportCode.toUpperCase() === code),
    );
    return anyVisit && isAirportAccessChoice(anyVisit.option) ? anyVisit.option : undefined;
  }
  const legName = leg === "return" ? "return" : "outbound";
  const code = String(airportCode ?? "").trim().toUpperCase();
  const visit = booking.terminalAccessVisits?.find(
    (row) =>
      row.leg === legName &&
      row.service === "pick-up" &&
      (!code || row.airportCode.toUpperCase() === code),
  );
  if (visit && isAirportAccessChoice(visit.option)) return visit.option;
  const legOption =
    legName === "return" ? booking.returnAirportAccessOption : booking.outboundAirportAccessOption;
  if (isAirportAccessChoice(legOption)) return legOption;
  if (legName === "outbound" && isAirportAccessChoice(booking.airportAccessOption)) {
    return booking.airportAccessOption;
  }
  return undefined;
}

/** What Meet & Greet includes (checkout choice and the upgrade email). */
export const MEET_GREET_BENEFITS = ["Your driver meets you inside arrivals", "A personalised name board so your driver is easy to find", "Help with your luggage", "An escort from arrivals to your vehicle", "Flight monitoring and a coordinated arrival pickup"];

/** Checkout choice: short, premium-arrival wording. Flight monitoring is included with every transfer, so it is not listed here. */
export const MEET_GREET_CHECKOUT_BENEFITS = ["Your driver waiting inside arrivals", "Personalised name board", "Assistance with your luggage", "Escort directly to your vehicle"];
/**
 * What a standard (no Meet & Greet) airport pickup involves, per airport.
 *
 * Owner, 25 Dec 2026: "All collections now are from the paid locations not long stay". While the
 * Belfast terminal charge is always part of the fare (owner switch "Always include Belfast airport
 * access charges"), the standard pickup is the paid pickup area close to the terminal, in the words
 * the checkout already uses for it. The Long Stay collection point is named only while the free
 * option is still offered (switch off).
 */
export function standardPickupExplanation(
  airportCode: string | null | undefined,
  options: { terminalIncluded?: boolean } = {},
): string {
  const tail = "Flight monitoring and up to 60 minutes’ free waiting are included either way.";
  if (options.terminalIncluded === true && (airportCode === "BFS" || airportCode === "BHD")) {
    return `Standard pickup: meet your driver at the designated pickup area, close to the terminal. ${tail}`;
  }
  if (airportCode === "BFS") return `Standard pickup: meet your driver at the Long Stay collection point, about a 4 minute walk from the terminal. ${tail}`;
  if (airportCode === "BHD") return `Standard pickup: meet your driver at the Long Stay collection point, about a 5–10 minute walk from the terminal. ${tail}`;
  // Dublin: the existing standard collection instruction (airport-pickup-reminder.ts) is to wait in
  // Arrivals after collecting baggage. No meeting point beyond that is promised.
  return `Standard pickup: after collecting your baggage, wait in Arrivals for your driver. ${tail}`;
}
