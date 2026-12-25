/**
 * Pages that do not fetch other pages' data ahead of a tap (owner, 25 Dec 2026).
 *
 * Next.js normally downloads the data of every page linked from what is on screen. On these two that was
 * four other pages on first load on a phone, and about 58 by the foot of the page. Here a linked page is
 * fetched when the customer taps its link. The links themselves are unchanged.
 */
const LIGHT_LOADING_PATHS = new Set(["/transfers/belfast-to-dublin-airport", "/transfers/dublin-airport-to-belfast"]);

export function isLightLoadingPath(pathname: string | null | undefined): boolean {
  return LIGHT_LOADING_PATHS.has((pathname ?? "").replace(/\/+$/, ""));
}
