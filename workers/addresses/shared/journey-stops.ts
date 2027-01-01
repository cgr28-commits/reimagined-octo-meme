/**
 * Add a stop (#1462): the rules for extra addresses between pickup and drop-off.
 *
 * Owner, 1 Jan 2027: £5 per stop plus the actual extra road miles, up to 3 stops each way, 5 minutes included at
 * each stop, and the outbound and return journeys have their own stops. Waiting longer is never charged automatically.
 *
 * Off is the default, and anything missing or unreadable is off.
 */
export const JOURNEY_STOPS_SETTINGS_KEY = "journey-stops:settings";
export const JOURNEY_STOPS_MAX_PER_LEG = 3;
export const JOURNEY_STOP_INCLUDED_MINUTES = 5;
export const JOURNEY_STOP_DEFAULT_CHARGE_GBP = 5;
export const JOURNEY_STOP_MAX_CHARGE_GBP = 50;
/**
 * Customers can't be given stops until booking, payment, the diary, confirmations and the driver's job all carry
 * them. Until then "On" can't be saved, and a saved "on" counts as owner only.
 */
export const JOURNEY_STOPS_CUSTOMER_READY: boolean = false;

export type JourneyStopsMode = "off" | "owner" | "on";
export type JourneyStopsChoices = { mode: JourneyStopsMode; chargeGbp: number };
export type JourneyStopsSettings = JourneyStopsChoices & { updatedAt: string | null };
export const JOURNEY_STOPS_OFF: JourneyStopsSettings = { mode: "off", chargeGbp: JOURNEY_STOP_DEFAULT_CHARGE_GBP, updatedAt: null };

/** The owner's choices, or null when either is missing or out of range. */
export function readJourneyStopsChoices(raw: unknown): JourneyStopsChoices | null {
  if (!raw || typeof raw !== "object") return null;
  const { mode, chargeGbp } = raw as Record<string, unknown>;
  if (mode !== "off" && mode !== "owner" && mode !== "on") return null;
  if (typeof chargeGbp !== "number" || !Number.isInteger(chargeGbp) || chargeGbp < 0 || chargeGbp > JOURNEY_STOP_MAX_CHARGE_GBP) return null;
  return { mode, chargeGbp };
}

export function parseJourneyStopsSettings(raw: unknown): JourneyStopsSettings {
  const choices = readJourneyStopsChoices(raw);
  if (!choices) return { ...JOURNEY_STOPS_OFF };
  const at = (raw as { updatedAt?: unknown }).updatedAt;
  return { ...choices, updatedAt: typeof at === "string" ? at : null };
}

export function journeyStopsAllowed(mode: JourneyStopsMode, owner: boolean, customerReady = JOURNEY_STOPS_CUSTOMER_READY): boolean {
  if (mode === "off") return false;
  return owner || (mode === "on" && customerReady);
}

export type JourneyStop = { address: string; placeId: string };
export type JourneyStops = { outbound: JourneyStop[]; return: JourneyStop[] };

export type JourneyStopsProblem = "stops_invalid" | "stops_too_many" | "stop_unconfirmed" | "stop_duplicate";
export const JOURNEY_STOPS_PROBLEM_MESSAGES: Record<JourneyStopsProblem, string> = {
  stops_invalid: "We couldn't read those stops. Please add them again.",
  stops_too_many: `You can add up to ${JOURNEY_STOPS_MAX_PER_LEG} stops each way.`,
  stop_unconfirmed: "Please choose each stop from the suggestions.",
  stop_duplicate: "Two addresses next to each other are the same. Please change or remove one.",
};

const plain = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

function readLeg(raw: unknown): JourneyStop[] | JourneyStopsProblem {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return "stops_invalid";
  if (raw.length > JOURNEY_STOPS_MAX_PER_LEG) return "stops_too_many";
  const stops: JourneyStop[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return "stops_invalid";
    const { address, placeId } = item as Record<string, unknown>;
    if (typeof address !== "string" || typeof placeId !== "string") return "stop_unconfirmed";
    if (!address.trim() || !placeId.trim()) return "stop_unconfirmed";
    if (address.length > 300 || placeId.length > 400) return "stops_invalid";
    stops.push({ address: address.trim(), placeId: placeId.trim() });
  }
  return stops;
}

/** Stops in the order sent. Never reordered, and never copied from one direction to the other. */
export function parseJourneyStops(
  raw: unknown,
  journey: { pickupAddress: string; dropoffAddress: string; returnJourney: boolean },
): { ok: true; stops: JourneyStops } | { ok: false; reason: JourneyStopsProblem } {
  if (raw != null && (typeof raw !== "object" || Array.isArray(raw))) return { ok: false, reason: "stops_invalid" };
  const source = (raw ?? {}) as { outbound?: unknown; return?: unknown };
  const outbound = readLeg(source.outbound);
  if (typeof outbound === "string") return { ok: false, reason: outbound };
  const back = readLeg(source.return);
  if (typeof back === "string") return { ok: false, reason: back };
  // Return stops on a one-way journey mean the two sides disagree about the journey. Never drop them quietly.
  if (back.length && !journey.returnJourney) return { ok: false, reason: "stops_invalid" };
  const repeats = (start: string, stops: JourneyStop[], end: string) => {
    const route = [plain(start), ...stops.map((s) => plain(s.address)), plain(end)];
    return stops.length > 0 && (
      route.some((label, i) => i > 0 && label === route[i - 1]) ||
      stops.some((s, i) => i > 0 && s.placeId === stops[i - 1]!.placeId)
    );
  };
  if (repeats(journey.pickupAddress, outbound, journey.dropoffAddress) || repeats(journey.dropoffAddress, back, journey.pickupAddress)) {
    return { ok: false, reason: "stop_duplicate" };
  }
  return { ok: true, stops: { outbound, return: back } };
}

/** "Via Lisburn, then Moira" for the journey summary. Empty when there are no stops. */
export function journeyViaLine(stops: readonly { address: string }[]): string {
  return stops.length ? `Via ${stops.map((s) => s.address).join(", then ")}` : "";
}

export type PricedStopLeg = { stops: number; extraMilesFareGbp: number; stopChargeGbp: number };
const pence = (gbp: number) => Math.round(gbp * 100);

/**
 * One direction's extras: the difference between the normal one-way fare for the route with the stops and for the
 * direct route, plus the charge for each stop. Stops never make a journey cheaper.
 */
export function priceStopLeg(input: { stops: number; directFareGbp: number; routedFareGbp: number; chargeGbp: number }): PricedStopLeg {
  if (!input.stops) return { stops: 0, extraMilesFareGbp: 0, stopChargeGbp: 0 };
  return {
    stops: input.stops,
    extraMilesFareGbp: Math.max(0, pence(input.routedFareGbp) - pence(input.directFareGbp)) / 100,
    stopChargeGbp: (input.stops * pence(input.chargeGbp)) / 100,
  };
}

export function totalWithStops(directTotalGbp: number, legs: readonly PricedStopLeg[]): number {
  return legs.reduce((sum, leg) => sum + pence(leg.extraMilesFareGbp) + pence(leg.stopChargeGbp), pence(directTotalGbp)) / 100;
}
