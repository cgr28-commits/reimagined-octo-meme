/**
 * Smart Journey Stage 2c: ask whether an optional Smart Journey fare exists for the quote the
 * customer has just been shown. Sends the signed normal-quote receipt, and the return-offer link
 * when the page was opened from one. Any failure or delay simply means no offer; the normal quote
 * is never affected.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

/**
 * The return-offer link this page was opened from, or "" (independent review of #1244, round 2). A return offer
 * (5% off booking the journey back) opens the booking page as /book?returnOffer=…, and that page hands the same
 * value to the quote tool, which sends it with the payment. A Smart Journey fare never combines with a return
 * offer (no discount stacking): the offer service is told, so it answers "no offer" instead of showing a fare
 * the checkout would refuse.
 */
export function returnOfferTokenOnPage(search: string = typeof window === "undefined" ? "" : window.location.search): string {
  try {
    return new URLSearchParams(search).get("returnOffer")?.trim() ?? "";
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
