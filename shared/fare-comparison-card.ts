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
  /** The Irish figure in euro, "€345–€368", shown small under its pounds. Only on that figure, and only with a usable exchange rate. */
  euro?: string;
  /** The Irish illustration, when both are shown (#1427). It never has a further one of its own. */
  also?: FareComparisonCard;
};

/** Starts the line that dates the exchange rate behind its pounds. */
export const IRISH_POUNDS_NOTE = "Pounds at ECB rate,";

/** Every figure to show, in order: the Northern Ireland one, then the Irish one. */
export const fareComparisonFigures = (card: FareComparisonCard): FareComparisonCard[] => (card.also ? [card, card.also] : [card]);

/** "NI meter" or "Irish meter": whose rate a line under the prices is about, when both are shown. */
export const fareFigureName = (label: string): string => (/\bIrish\b/.test(label) ? "Irish meter" : "NI meter");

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

const figureLines = (card: FareComparisonCard, bold: (text: string) => string) => [`${card.label}:`, `${bold(card.range)}${card.euro ? ` (${card.euro})` : ""}`, card.basis];

/** The limits of both illustrations, said once under the two of them. */
export const BOTH_ILLUSTRATIONS_NOTE =
  "Illustrations only: each side’s meter rates over the whole route, not a cross-border fare. Excludes tolls and airport charges, and Irish booking and passenger fees.";

/** The figure as message text. The range has a line to itself, so a phone never splits it at its dash. */
export function fareComparisonLines(card: FareComparisonCard, bold: (text: string) => string): string[] {
  if (!card.also) return [...figureLines(card, bold), card.notes.join(" ")];
  // Anything a figure says beyond the shared limits is kept: the meter's £1 a passenger, the day of the exchange rate.
  const more = [...card.notes, ...card.also.notes].filter((note) => !/not a cross-border fare\.$|^Excludes /.test(note));
  return [...figureLines(card, bold), "", ...figureLines(card.also, bold), "", [BOTH_ILLUSTRATIONS_NOTE, ...more].join(" ")];
}
