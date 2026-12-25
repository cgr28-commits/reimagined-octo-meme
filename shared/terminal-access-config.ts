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
 * For pickups only. A drop-off is the driver's to make and sends the customer nowhere.
 */
export function belfastCollectionOption<T extends string | null | undefined>(
  storedOption: T,
  terminalAccessAlwaysIncluded: boolean | null | undefined,
): T | "express" {
  return storedOption === "free" && terminalAccessAlwaysIncluded === true ? "express" : storedOption;
}

/**
 * One line of a driver's job notes for a Belfast airport visit, as "BFS pick-up: Terminal Access (£5.00)".
 * A pickup booked with the free option names the paid pickup area while the switch is on, so the
 * driver is sent where the customer is sent. Every other line is worded as it always was.
 */
export function driverTerminalAccessVisitNote(
  visit: { airportCode: string; service: string; option: string; chargeGbp: number },
  terminalAccessAlwaysIncluded?: boolean | null,
): string {
  const what =
    visit.option === "meet-greet"
      ? "Meet & Greet"
      : visit.option === "express"
        ? "Terminal Access"
        : visit.service === "pick-up" && belfastCollectionOption(visit.option, terminalAccessAlwaysIncluded) === "express"
          ? "Free Airport Access booked — collect from the paid pickup area, not Long Stay"
          : "Free Airport Access — Long Stay car park";
  return `${visit.airportCode} ${visit.service}: ${what} (£${visit.chargeGbp.toFixed(2)})`;
}
