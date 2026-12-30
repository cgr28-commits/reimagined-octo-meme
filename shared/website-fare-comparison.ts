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
};

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;
const texts = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= 4 && value.every((item) => text(item, max));

/** The server's reply read back. Anything missing, too long or oddly shaped is no comparison at all. */
export function parseWebsiteFareComparison(raw: unknown): WebsiteFareComparison | null {
  if (!raw || typeof raw !== "object") return null;
  const { totalPence, validUntil, label, range, basis, notes, points } = raw as Record<string, unknown>;
  if (!Number.isInteger(totalPence) || !(Number(totalPence) > 0)) return null;
  if (typeof validUntil !== "string" || !Number.isFinite(Date.parse(validUntil))) return null;
  if (!text(label, 60) || !/^(?:Illustrative|Estimated) NI metered fare(?:, both journeys)?$/.test(label)) return null;
  if (!text(range, 24) || !/^£[\d,]+(?:–£[\d,]+)?$/.test(range)) return null;
  if (!text(basis, 160) || !texts(notes, 120) || !texts(points, 80)) return null;
  // A Belfast and Dublin figure is never shown without saying that it is not a real cross-border fare.
  if (label.startsWith("Illustrative") && !notes.some((note) => /not a cross-border fare/.test(note))) return null;
  return { totalPence: Number(totalPence), validUntil, label, range, basis, notes, points };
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
