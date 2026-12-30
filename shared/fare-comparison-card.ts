/**
 * "Fixed fare vs metered fare" as data (issues #1405 and #1416, owner's design 30 Dec 2026): one set of
 * words and figures for the website's quote screen, the "Quote saved" email and WhatsApp. Built only by
 * buildFareComparisonCard in fare-explanation.ts, from the stored quotation. Light on purpose: the
 * email template and the WhatsApp picture read these types without the meter and tariff modules.
 */
export type FareComparisonCard = {
  /** "Illustrative NI metered fare" (Belfast and Dublin) or "Estimated NI metered fare", with ", both journeys" on a return. */
  label: string;
  /** "£360–£377" */
  range: string;
  /** "New Year’s Day tariff · 0–30 min waiting" */
  basis: string;
  /** What the figure is not, and what it leaves out. Always shown with the figure. */
  notes: string[];
};

/** The box in an email. Without a figure it holds the short points only. */
export type FareComparisonEmailBox = {
  title: string;
  fixedFareLabel: string;
  comparison: FareComparisonCard | null;
  /** The two journey amounts of a return, and why an out-of-area pickup is priced as it is. */
  details: string[];
  points: string[];
};

/** What a WhatsApp quotation carries about the fare on a festive date, in the one quotation message. */
export type QuoteCardFareComparison = {
  comparison: FareComparisonCard | null;
  /** "Outbound £120; return £125." or empty. */
  legs: string;
  /** Short points the quotation's own "What's included" does not already make. */
  points: string[];
  /** "contact details normally 24 hours before pickup" */
  driverDetails: string;
  /** The out-of-area sentence, or empty. */
  note: string;
  /** When the stored quotation ends (ISO). */
  expiresAt?: string | null;
};

/** The figure as message text. The range has a line to itself, so a phone never splits it at its dash. */
export function fareComparisonLines(card: FareComparisonCard, bold: (text: string) => string): string[] {
  return [`${card.label}:`, bold(card.range), card.basis, card.notes.join(" ")];
}
