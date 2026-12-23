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

/** The airport's own name, and nothing else ("Dublin Airport Terminal 2", "Belfast International Airport (BFS)"). */
const AIRPORT_ITSELF =
  /^(?:the\s+)?(?:belfast\s+international(?:\s+airport)?|(?:george\s+best\s+)?belfast\s+city\s+airport|george\s+best\s+belfast\s+city|dublin\s+airport|city\s+of\s+derry\s+airport|derry\s+airport|BFS|BHD|DUB|LDY)(?:\s+(?:terminal|t)\s*[12])?(?:\s+(?:arrivals|departures))?$/i;
const INSIDE_IT = /^(?:(?:terminal|t)\s*[12]|arrivals|departures)(?:\s+(?:arrivals|departures))?$/i;

/**
 * The served airport this place IS, from the start of its address. Null when it is anywhere else or not certain: hotels,
 * business parks, roads and homes near an airport are a drive away from it, and then every usual allowance stays.
 */
export function handoverAirport(label: string | null | undefined): ServedAirportCode | null {
  const parts = String(label ?? "")
    .split(",")
    .map((p) => p.replace(/\((?:BFS|BHD|DUB|LDY)\)/gi, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const named = parts[0] && INSIDE_IT.test(parts[0]) ? parts[1] : parts[0];
  return named && AIRPORT_ITSELF.test(named) ? matchServedAirportCode(/^(?:bfs|bhd|dub|ldy)$/i.test(named) ? named.toUpperCase() : named) : null;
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
