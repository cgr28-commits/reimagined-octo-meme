/**
 * Starting prices on the home page photograph (owner, 30 Dec 2026).
 *
 * The Worker works them out with the website's own quotation engine
 * (workers/addresses/src/starting-fares.ts) and the home page shows them
 * (src/components/HeroStartingPrices.tsx). No price is written in either: when one cannot be
 * worked out it is left out, and the page keeps its photograph.
 */
export const STARTING_FARE_AIRPORTS = ["BFS", "DUB", "BHD"] as const;
export type StartingFareAirport = (typeof STARTING_FARE_AIRPORTS)[number];

/** Whole pounds for the whole vehicle, one way. Null: no reliable price, so none is shown. */
export type StartingFare = { toAirportGbp: number | null; fromAirportGbp: number | null };
export type StartingFares = Record<StartingFareAirport, StartingFare>;

/** A price outside these is a fault, not a fare. */
const LOWEST_BELIEVABLE_GBP = 15;
const HIGHEST_BELIEVABLE_GBP = 999;

export function believableFare(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= LOWEST_BELIEVABLE_GBP && value <= HIGHEST_BELIEVABLE_GBP ? value : null;
}

export function emptyStartingFares(): StartingFares {
  return { BFS: { toAirportGbp: null, fromAirportGbp: null }, DUB: { toAirportGbp: null, fromAirportGbp: null }, BHD: { toAirportGbp: null, fromAirportGbp: null } };
}

/** Reads a reply, or a stored copy. Anything unexpected becomes "no price", never a guess. */
export function parseStartingFares(raw: unknown): StartingFares {
  const out = emptyStartingFares();
  const rows = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const code of STARTING_FARE_AIRPORTS) {
    const row = rows[code];
    if (!row || typeof row !== "object") continue;
    out[code] = {
      toAirportGbp: believableFare((row as StartingFare).toAirportGbp),
      fromAirportGbp: believableFare((row as StartingFare).fromAirportGbp),
    };
  }
  return out;
}

export function everyFareFound(fares: StartingFares): boolean {
  return STARTING_FARE_AIRPORTS.every((code) => fares[code].toAirportGbp != null && fares[code].fromAirportGbp != null);
}
