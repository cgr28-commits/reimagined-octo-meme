/**
 * The meter comparison on the website's quote screen (issue #1405, owner instruction 30 Dec 2026).
 *
 * Light on purpose: the quote page reads this without the meter, tariff and wording modules. The
 * server works out everything (buildWebsiteFareComparison in fare-explanation.ts) and names the exact
 * total it belongs to. The page shows it only while the price on its screen is that total, to the
 * penny: a promo code, a Smart Journey fare, an extra, another vehicle or a later price all differ,
 * so the comparison is then not shown rather than set beside a price it was not worked out for.
 */
export type WebsiteFareComparison = {
  /** The whole amount payable this comparison was worked out for. */
  totalPence: number;
  /** ISO time. The signed fare behind it lasts this long. */
  validUntil: string;
  /** "Illustrative NI metered fare" (Belfast and Dublin) or "Estimated NI metered fare", with ", both journeys" on a return. */
  label: string;
  /** "£360–£377" */
  range: string;
  /** "New Year’s Day tariff · 0–30 min waiting" */
  basis: string;
  /** What the figure is not, and what it leaves out. */
  notes: string[];
  points: string[];
  /** The Irish figure in euro, "€345–€368", under its pounds. */
  euro?: string;
  /** The Irish illustration beside the Northern Ireland one (#1427). On its own it is the main figure. */
  also?: WebsiteFareFigure;
};
export type WebsiteFareFigure = { label: string; range: string; basis: string; notes: string[]; euro?: string };

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;
const texts = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= 4 && value.every((item) => text(item, max));

const NI_LABEL = /^(?:Illustrative|Estimated) NI metered fare(?:, both journeys)?$/;
const IRISH_LABEL = /^Illustrative Irish metered fare(?:, both journeys)?$/;
const POUNDS = /^£[\d,]+(?:–£[\d,]+)?$/;
const EURO = /^€[\d,]+(?:–€[\d,]+)?$/;

/** One figure read back. Neither illustration is ever shown without saying that it is not a real cross-border fare. */
function parseFigure(raw: Record<string, unknown>): WebsiteFareFigure | null {
  const { label, range, basis, notes, euro } = raw;
  if (!text(label, 60) || !text(range, 24) || !text(basis, 160) || !texts(notes, 120)) return null;
  const irish = IRISH_LABEL.test(label);
  // The Irish figure is pounds with its euro, or euro alone when there was no exchange rate. Never pounds without the euro.
  if (irish ? !(euro === undefined ? EURO.test(range) : POUNDS.test(range) && text(euro, 24) && EURO.test(euro)) : !(NI_LABEL.test(label) && POUNDS.test(range) && euro === undefined)) return null;
  if (label.startsWith("Illustrative") && !notes.some((note) => /not a cross-border fare/.test(note))) return null;
  return { label, range, basis, notes, ...(euro !== undefined ? { euro: euro as string } : {}) };
}

/** The server's reply read back. Anything missing, too long or oddly shaped is no comparison at all. */
export function parseWebsiteFareComparison(raw: unknown): WebsiteFareComparison | null {
  if (!raw || typeof raw !== "object") return null;
  const { totalPence, validUntil, points, also } = raw as Record<string, unknown>;
  if (!Number.isInteger(totalPence) || !(Number(totalPence) > 0)) return null;
  if (typeof validUntil !== "string" || !Number.isFinite(Date.parse(validUntil))) return null;
  if (!texts(points, 80)) return null;
  const figure = parseFigure(raw as Record<string, unknown>);
  if (!figure) return null;
  // A second figure is only ever the Irish one, beside the Northern Ireland one.
  const second = also && typeof also === "object" ? parseFigure(also as Record<string, unknown>) : null;
  if (also !== undefined && !(second && IRISH_LABEL.test(second.label) && NI_LABEL.test(figure.label))) return null;
  return { totalPence: Number(totalPence), validUntil, ...figure, points, ...(second ? { also: second } : {}) };
}

/** The comparison, only while the price on screen is exactly the one it was worked out for. */
export function websiteFareComparisonFor(
  comparison: WebsiteFareComparison | null | undefined,
  screen: { totalGbp: number | null | undefined; now: number },
): WebsiteFareComparison | null {
  if (!comparison || typeof screen.totalGbp !== "number" || !Number.isFinite(screen.totalGbp)) return null;
  if (Math.round(screen.totalGbp * 100) !== comparison.totalPence) return null;
  return Date.parse(comparison.validUntil) > screen.now ? comparison : null;
}
