/**
 * Smart Journey Stage 2c: ask whether an optional Smart Journey fare exists for the quote the
 * customer has just been shown. Sends only the signed normal-quote receipt. Any failure or delay
 * simply means no offer; the normal quote is never affected.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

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
    const response = await fetch(`${resolveWorkerBaseUrl()}/quote/smart-journey`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ quoteReceipt }),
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
