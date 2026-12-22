/**
 * Smart Journey Stage 2c: ask whether an optional Smart Journey fare exists for the quote the
 * customer has just been shown. Sends the signed normal-quote receipt, and the return-offer link
 * on the return-offer booking page. Any failure or delay simply means no offer; the normal quote
 * is never affected.
 */
import { BASE_PATH } from "@/lib/paths";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

/**
 * The return-offer booking page (src/app/book/page.tsx with ReturnOfferBookClient): the only page that hands a
 * return-offer link to the quote tool. The static site serves it as /book/.
 */
export const RETURN_OFFER_PAGE_PATH = "/book";

/** The page a path names: without the site's base path, index.html or a trailing slash. */
function pagePath(pathname: string): string {
  let path = pathname.split(/[?#]/)[0] || "/";
  if (BASE_PATH && (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`))) path = path.slice(BASE_PATH.length);
  return path.replace(/\/index\.html$/, "").replace(/\/+$/, "") || "/";
}

/**
 * The return-offer link to send with the offer request, or "" (independent review of #1244, rounds 2 and 3). A return
 * offer (5% off booking the journey back) opens the booking page as /book?returnOffer=…; that page reads the link from
 * the address and hands it to the quote tool, which sends it with the payment. A Smart Journey fare never combines
 * with a return offer (no discount stacking), so there the offer service is told and answers "no offer" instead of
 * showing a fare the checkout would refuse. The link is read on that page only: anywhere else the quote tool never
 * sends it with the payment, so a stray ?returnOffer= must not hide a Smart Journey fare the checkout would accept.
 */
export function returnOfferTokenOnPage(
  location: { pathname?: string; search?: string } | null = typeof window === "undefined" ? null : window.location,
): string {
  try {
    if (!location || pagePath(location.pathname ?? "") !== RETURN_OFFER_PAGE_PATH) return "";
    return new URLSearchParams(location.search ?? "").get("returnOffer")?.trim() ?? "";
  } catch {
    return "";
  }
}

export type SmartJourneyCustomerOffer = {
  token: string;
  priceGbp: number;
  normalFareGbp: number;
  savingGbp: number;
  pickupDate: string;
  pickupTime: string;
  requestedTime: string;
  timeChanged: boolean;
  /** Follows on from another job nearby, rather than a drive already going this way (22 Dec 2026). */
  onward?: boolean;
  airportCollection: boolean;
  expiresAt: string;
};

export async function fetchSmartJourneyOffer(quoteReceipt: string, signal?: AbortSignal): Promise<SmartJourneyCustomerOffer | null> {
  try {
    const returnOfferToken = returnOfferTokenOnPage();
    const response = await fetch(`${resolveWorkerBaseUrl()}/quote/smart-journey`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(returnOfferToken ? { quoteReceipt, returnOfferToken } : { quoteReceipt }),
      signal,
    });
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as { offer?: SmartJourneyCustomerOffer | null } | null;
    const offer = body?.offer;
    if (!offer || typeof offer.token !== "string" || !(offer.priceGbp > 0) || !(offer.savingGbp > 0)) return null;
    return offer;
  } catch {
    return null;
  }
}

/**
 * Tells the server the offer card was actually shown (pilot report: offers displayed vs generated). Sends only
 * the signed offer token; fire-and-forget, once per offer, never affects the page.
 */
const reportedShown = new Set<string>();
export function reportSmartJourneyOfferShown(token: string): void {
  if (!token || reportedShown.has(token)) return;
  reportedShown.add(token);
  try {
    void fetch(`${resolveWorkerBaseUrl()}/quote/smart-journey/shown`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    /* never affects the page */
  }
}
