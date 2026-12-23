/**
 * Same-airport handover (owner, 23 Dec 2026): when one job ends at the airport the next customer is collected from, the
 * car is already there, so the usual allowances (long-distance, airport pickup, reservation margins) are replaced by ONE
 * gap: from the drop-off to the next flight's landing. 15 minutes to begin with; the owner sets it on his dashboard.
 *
 * One rule for every place that decides whether two jobs fit: the availability check, the reservation ledger (every
 * checkout, saved quotes and amendments), Smart Journey and onward fares.
 *
 * Landing and collection are different times. An airport collection's booked time is when the flight LANDS:
 *  - the next job: the gap is measured to the landing, the earliest the driver could be needed. It is the same for every
 *    collection service, because Meet & Greet (driver in arrivals) needs him then and the others only later;
 *  - the job before: if it is itself an airport collection, it is taken to end only after the full waiting included with
 *    every collection (60 minutes from landing: a late flight, bags, passport control) and then the drive.
 *
 * It applies only when both ends are known to be the same served airport, the driver and car are the same, and the
 * journey time is known or estimated from real places. Otherwise every usual allowance stays.
 *
 * Pure: no storage, no network, no imports beyond the airport list.
 */
import { matchServedAirportCode, type ServedAirportCode } from "./served-airports";

export const SAME_AIRPORT_GAP_CHOICES = [10, 15, 20, 30, 45, 60] as const;
export type SameAirportGapMinutes = (typeof SAME_AIRPORT_GAP_CHOICES)[number];
export const DEFAULT_SAME_AIRPORT_GAP_MINUTES: SameAirportGapMinutes = 15;
/** Waiting included with every airport collection, counted from landing. The same figure the ledger reserves. */
export const HANDOVER_COLLECTION_WAIT_MINUTES = 60;

/** The owner's setting. Anything not on the list is the default. */
export function normalizeSameAirportGap(value: unknown): SameAirportGapMinutes {
  const n = typeof value === "number" ? value : Number.NaN;
  return (SAME_AIRPORT_GAP_CHOICES as readonly number[]).includes(n) ? (n as SameAirportGapMinutes) : DEFAULT_SAME_AIRPORT_GAP_MINUTES;
}

/** An address on a road or estate named after an airport is not the airport ("Airport Road West, Belfast"). */
const NAMED_AFTER_AIRPORT =
  /\b(?:airport|aerodrome)\s+(?:road|rd|street|st|avenue|ave|drive|dr|lane|ln|view|way|park|close|court|gardens|terrace|crescent|business|industrial|retail|hotel)\b/i;
const NOT_THE_TERMINAL = /\b(?:hotel|inn|lodge|b\s*&\s*b|guest\s*house|business\s+park|industrial\s+estate|retail\s+park)\b/i;

/** A home in Aldergrove is matched to its airport elsewhere; here the address itself must say so. */
const SAYS_AIRPORT = /\bairport\b|\baerfort\b|\bbelfast international\b|\b(?:BFS|BHD|DUB|LDY)\b/i;

/** The served airport this place IS, from its address. Null when it is anywhere else, or not certain. */
export function handoverAirport(label: string | null | undefined): ServedAirportCode | null {
  const text = String(label ?? "").trim();
  if (!text || NOT_THE_TERMINAL.test(text) || !SAYS_AIRPORT.test(text)) return null;
  const code = matchServedAirportCode(text);
  if (!code) return null;
  // The airports' own postal addresses include a road ("Airport Road, Belfast BT29 4AB"): the first part decides.
  const first = text.split(",")[0]!;
  return NAMED_AFTER_AIRPORT.test(first) && !matchServedAirportCode(first.replace(NAMED_AFTER_AIRPORT, " ")) ? null : code;
}

/** What a reservation needs to remember for this rule: the journey itself, without the margins around it. */
export type Handover = {
  /** The airport the passenger is collected from / taken to. Null when that end is not an airport. */
  from: ServedAirportCode | null;
  to: ServedAirportCode | null;
  /** Booked pickup time; for an airport collection, the landing. */
  pickupMs: number;
  /** Latest expected drop-off: an airport collection's full included waiting, then the drive. */
  endsByMs: number;
};

export function normalizeHandover(raw: unknown): Handover | null {
  const h = raw as Partial<Handover> | null | undefined;
  if (!h || typeof h !== "object") return null;
  const code = (v: unknown) => (typeof v === "string" && /^(BFS|BHD|DUB|LDY)$/.test(v) ? (v as ServedAirportCode) : null);
  const from = code(h.from);
  const to = code(h.to);
  if (!from && !to) return null;
  if (typeof h.pickupMs !== "number" || typeof h.endsByMs !== "number" || !Number.isFinite(h.pickupMs) || !Number.isFinite(h.endsByMs) || h.endsByMs <= h.pickupMs) return null;
  return { from, to, pickupMs: h.pickupMs, endsByMs: h.endsByMs };
}

/**
 * "fits": one ends at the airport the other starts from, with at least the gap between them.
 * "too_close": the same, without the gap.
 * null: not a same-airport handover, so the usual allowances apply.
 */
export function sameAirportHandover(a: Handover | null | undefined, b: Handover | null | undefined, gapMinutes: number): "fits" | "too_close" | null {
  if (!a || !b || a.pickupMs === b.pickupMs) return null;
  const [first, second] = a.pickupMs < b.pickupMs ? [a, b] : [b, a];
  if (!first.to || first.to !== second.from) return null;
  return second.pickupMs - first.endsByMs >= gapMinutes * 60_000 ? "fits" : "too_close";
}
