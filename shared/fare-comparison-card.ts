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
  /** The Irish illustration, when both are shown (#1427). It never has a further one of its own. */
  also?: FareComparisonCard;
};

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

const figureLines = (card: FareComparisonCard, bold: (text: string) => string) => [`${card.label}:`, bold(card.range), card.basis];

/** The Irish figure under the Northern Ireland one is the smaller of the two: one line, not bold. The limits of both illustrations, said once under the two of them. */
export const BOTH_ILLUSTRATIONS_NOTE =
  "Illustrations only: each side’s meter rates over the whole route, not a cross-border fare. Excludes tolls and airport charges, and Irish booking and passenger fees.";

/** The figure as message text. The range has a line to itself, so a phone never splits it at its dash. */
export function fareComparisonLines(card: FareComparisonCard, bold: (text: string) => string): string[] {
  if (!card.also) return [...figureLines(card, bold), card.notes.join(" ")];
  // Anything a figure says beyond the shared limits is kept: the meter's £1 a passenger.
  const more = [...card.notes, ...card.also.notes].filter((note) => !/not a cross-border fare\.$|^Excludes /.test(note));
  return [...figureLines(card, bold), "", `${card.also.label}: ${card.also.range}`, card.also.basis, "", [BOTH_ILLUSTRATIONS_NOTE, ...more].join(" ")];
}

/**
 * Both figures in fewer words, for a WhatsApp quotation that has no room for the lines above (most returns).
 * Every amount, rate, the waiting and the limits are still there; what the two share is said once.
 */
export function shortFareComparisonLines(card: FareComparisonCard & { also: FareComparisonCard }, bold: (text: string) => string): string[] | null {
  const parts = (one: FareComparisonCard) => /^(.+) · (.+ waiting(?: each way)?)$/.exec(one.basis);
  const [ni, irish] = [parts(card), parts(card.also)];
  if (!ni || !irish || ni[2] !== irish[2]) return null;
  const more = [...card.notes, ...card.also.notes].filter((note) => !/not a cross-border fare\.$|^Excludes /.test(note));
  return [
    `Illustrative metered fares${/, both journeys$/.test(card.label) ? ", both journeys" : ""}, ${ni[2]}:`,
    `${bold(`NI ${card.range}`)} · ${ni[1]}`,
    `Irish ${card.also.range} · ${irish[1]}`,
    ["Whole route, not a cross-border fare. Excludes tolls and airport charges, and Irish booking and passenger fees.", ...more].join(" "),
  ];
}
