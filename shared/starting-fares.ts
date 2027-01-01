/**
 * Starting prices on the home page photograph and the airport and Belfast ⇄ Dublin pages (owner, 30 Dec 2026).
 *
 * The Worker works them out with the website's own quotation engine
 * (workers/addresses/src/starting-fares.ts) and the home page shows them
 * (src/components/HeroStartingPrices.tsx). No price is written in either: when one cannot be
 * worked out it is left out, and the page keeps its photograph.
 */
export const STARTING_FARE_AIRPORTS = ["BFS", "DUB", "BHD", "LDY"] as const;
export type StartingFareAirport = (typeof STARTING_FARE_AIRPORTS)[number];
/** The far end of each journey priced from Belfast: an airport, or Dublin city centre. */
export const STARTING_FARE_PLACES = [...STARTING_FARE_AIRPORTS, "DUBLIN_CITY"] as const;
export type StartingFarePlace = (typeof STARTING_FARE_PLACES)[number];

/** Whole pounds for the whole vehicle, one way. Null: no reliable price, so none is shown. */
/** "Airport" here is the far end, so for Dublin city it means the city. */
export type StartingFare = { toAirportGbp: number | null; fromAirportGbp: number | null };
export type StartingFares = Record<StartingFarePlace, StartingFare>;

/** A price outside these is a fault, not a fare. */
const LOWEST_BELIEVABLE_GBP = 15;
const HIGHEST_BELIEVABLE_GBP = 999;

export function believableFare(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= LOWEST_BELIEVABLE_GBP && value <= HIGHEST_BELIEVABLE_GBP ? value : null;
}

export function emptyStartingFares(): StartingFares {
  const none = (): StartingFare => ({ toAirportGbp: null, fromAirportGbp: null });
  return { BFS: none(), DUB: none(), BHD: none(), LDY: none(), DUBLIN_CITY: none() };
}

/** Reads a reply. Anything unexpected becomes "no price", never a guess. */
export function parseStartingFares(raw: unknown): StartingFares {
  const out = emptyStartingFares();
  const rows = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const code of STARTING_FARE_PLACES) {
    const row = rows[code];
    if (!row || typeof row !== "object") continue;
    out[code] = {
      toAirportGbp: believableFare((row as StartingFare).toAirportGbp),
      fromAirportGbp: believableFare((row as StartingFare).fromAirportGbp),
    };
  }
  return out;
}
