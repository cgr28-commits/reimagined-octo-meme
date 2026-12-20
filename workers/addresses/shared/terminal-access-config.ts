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
