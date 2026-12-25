/** Defaults for optional Belfast access. Owner settings override these per visit. */
export const DEFAULT_TERMINAL_ACCESS_FEES = { bfsGbp: 5, bhdGbp: 4 };

/**
 * Owner Terminal Access settings (Owner Dashboard → Pricing).
 *
 * alwaysIncluded (owner, 19 Dec 2026): when true, the Belfast International / Belfast City
 * terminal access charge is always added to the fare for every airport pickup and drop-off,
 * instead of letting the customer pick the free Long Stay area before paying. Meet & Greet stays
 * an optional upgrade at pickups. Off (or missing) keeps today's optional choice exactly.
 * Only stored when on, so saved settings are unchanged while the switch is off.
 */
export type TerminalAccessSettings = {
  bfsGbp: number;
  bhdGbp: number;
  alwaysIncluded?: boolean;
};

export function isTerminalAccessAlwaysIncluded(
  settings: Partial<TerminalAccessSettings> | null | undefined,
): boolean {
  return settings?.alwaysIncluded === true;
}

/**
 * Where a Belfast pickup booked with the free option is collected.
 *
 * Owner, 25 Dec 2026: "All collections now are from the paid locations not long stay".
 * While "Always include Belfast airport access charges" is on, the free Long Stay area is not in
 * use. A pickup booked earlier with the free option is collected from the paid pickup area, so its
 * customer and its driver are told what a Terminal Access pickup is told. What the booking stores
 * and what the customer paid do not change.
 *
 * Switch off, or not known where the message is built: the stored option stands, as before.
 *
 * Named for collections, where it started. Owner, 25 Dec 2026, later the same day: "everyone now
 * gets pickup and dropped off at the express lanes closest to the airports" and "I no longer give
 * the option to remove the pickup or drop off charge". So a drop-off stored with the free option
 * is made at Express Drop-Off too. Only the driver is told where to drop off, in the job notes.
 */
export function belfastCollectionOption<T extends string | null | undefined>(
  storedOption: T,
  terminalAccessAlwaysIncluded: boolean | null | undefined,
): T | "express" {
  return storedOption === "free" && terminalAccessAlwaysIncluded === true ? "express" : storedOption;
}

/**
 * One line of a driver's job notes for a Belfast airport visit, as "BFS pick-up: Terminal Access (£5.00)".
 * A visit booked with the free option names the express lane while the switch is on: Express Pick-Up
 * for a collection, so the driver is sent where the customer is sent, and Express Drop-Off for a
 * drop-off. Every other line is worded as it always was.
 */
export function driverTerminalAccessVisitNote(
  visit: { airportCode: string; service: string; option: string; chargeGbp: number },
  terminalAccessAlwaysIncluded?: boolean | null,
): string {
  const atExpressLane = belfastCollectionOption(visit.option, terminalAccessAlwaysIncluded) !== visit.option;
  const what =
    visit.option === "meet-greet"
      ? "Meet & Greet"
      : visit.option === "express"
        ? "Terminal Access"
        : !atExpressLane
          ? "Free Airport Access — Long Stay car park"
          : visit.service === "pick-up"
            ? "Free Airport Access booked — collect at Express Pick-Up, not Long Stay"
            : "Free Airport Access booked — drop off at Express Drop-Off, not Long Stay";
  return `${visit.airportCode} ${visit.service}: ${what} (£${visit.chargeGbp.toFixed(2)})`;
}
