import { assertPreviewNotificationsAllowed } from "@/lib/preview-notifications";
import { saveQuoteAdsFields } from "@/lib/ads-attribution";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { AdsAttribution } from "../../shared/ads-attribution";
import type {
  SavedQuoteHeldPricePublic,
  SavedQuoteJourneySnapshot,
  SavedQuotePricingSnapshot,
  SavedQuotePromotionalOfferPublic,
  SavedQuotePublicSummary,
} from "../../shared/saved-quote";
import type { MeasurementConsentState } from "../../shared/saved-quote-ads-attribution";

const WORKER_BASE = resolveWorkerBaseUrl();

export type { SavedQuotePublicSummary, SavedQuoteJourneySnapshot, SavedQuotePricingSnapshot };

export type SaveQuoteRequest = {
  /** "whatsapp_send": we message the link to `mobile`. "whatsapp": customer shares it themselves. */
  channel?: "email" | "whatsapp" | "whatsapp_send";
  /** Mobile to message the quote link to (channel "whatsapp_send"). */
  mobile?: string;
  customerName: string;
  customerEmail: string;
  journey: SavedQuoteJourneySnapshot;
  pricing: SavedQuotePricingSnapshot;
  /** Ask for the 10% offer (#1407), with the price the customer was shown. */
  claimOffer?: true;
  offerTotalPence?: number;
  /** Optional override — defaults to the current browser consent + attribution. */
  measurementConsent?: MeasurementConsentState;
  attribution?: AdsAttribution;
};

export type SaveQuoteResult = {
  ok: true;
  token: string;
  reference: string;
  expiresAt: string;
  expiresAtLabel: string;
  amount: number;
  amountLabel: string;
  currency: "GBP";
  email: string;
  emailSent: boolean;
  emailError?: string;
  /** Channel "whatsapp_send": whether our WhatsApp message was accepted for sending. */
  whatsappSent?: boolean;
  whatsappToSuffix?: string;
  /** Why we could not send (no_held_price, disabled_or_not_approved, send_failed, …). */
  whatsappUnavailableReason?: string;
  quoteUrl: string;
  /** True when a fixed-price booking link is held (journey had a pickup date and time). */
  priceHeld?: boolean;
  heldPrice?: SavedQuoteHeldPricePublic;
  /** Present when the 10% offer was given (#1407). */
  offer?: SavedQuotePromotionalOfferPublic;
  offerMessage?: "sent" | "not_confirmed";
  quote: SavedQuotePublicSummary;
};

/** The server's own answer that a quote was not saved, with its reason. Anything else (no answer at all) is not one. */
export class SaveQuoteRefused extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object") {
    return {};
  }
  return payload as Record<string, unknown>;
}

/** Create a saved quote + send initial email (name + email only). */
export async function saveQuote(input: SaveQuoteRequest): Promise<SaveQuoteResult> {
  assertPreviewNotificationsAllowed();
  const ads = saveQuoteAdsFields();
  const response = await fetch(`${WORKER_BASE}/saved-quotes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      ...input,
      measurementConsent: input.measurementConsent ?? ads.measurementConsent,
      ...(input.attribution
        ? { attribution: input.attribution }
        : ads.attribution
          ? { attribution: ads.attribution }
          : {}),
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    const message = String(payload.error || "Could not save your quote. Please try again.");
    const code = typeof payload.code === "string" ? payload.code : "";
    // A server fault without a reason may have come after the work was done, so it is not a refusal.
    throw response.status < 500 || code ? new SaveQuoteRefused(message, code) : new Error(message);
  }
  if (!payload.token || !payload.reference) {
    throw new Error("Could not save your quote. Please try again.");
  }
  return payload as unknown as SaveQuoteResult;
}

export type FetchSavedQuoteResult =
  | { ok: true; quote: SavedQuotePublicSummary; canBook: true }
  | {
      ok: false;
      error: "booked" | "expired" | "not_found" | string;
      quote?: SavedQuotePublicSummary;
      canBook: false;
      message?: string;
    };

/** Public lookup by opaque token — does not consume the quote. */
export async function fetchSavedQuoteByToken(token: string): Promise<FetchSavedQuoteResult> {
  const response = await fetch(
    `${WORKER_BASE}/saved-quotes/by-token?t=${encodeURIComponent(token.trim())}`,
    {
      headers: { Accept: "application/json" },
      cache: "no-store",
    signal: AbortSignal.timeout(20000),
    },
  );
  const payload = await parseJson(response);
  if (response.status === 404) {
    return {
      ok: false,
      error: "not_found",
      canBook: false,
      message: String(payload.message || payload.error || "Quote not found."),
    };
  }
  if (!response.ok) {
    const err = String(payload.error || "not_found");
    return {
      ok: false,
      error: err,
      canBook: false,
      quote:
        payload.quote && typeof payload.quote === "object"
          ? (payload.quote as SavedQuotePublicSummary)
          : undefined,
      message: String(payload.message || payload.error || "Quote not available."),
    };
  }
  const quote = payload.quote;
  if (!quote || typeof quote !== "object") {
    return { ok: false, error: "not_found", canBook: false, message: "Quote not found." };
  }
  return {
    ok: true,
    quote: quote as SavedQuotePublicSummary,
    canBook: true,
  };
}

export type SavedQuoteRequoteResult = {
  ok: true;
  scheduleChanged: boolean;
  amount: number;
  amountLabel: string;
  lockedOriginalAmount: number;
  originalAmountLabel?: string;
  originalQuoteUntouched?: boolean;
  tripDate?: string;
  tripTime?: string;
};

/** Recalculate fare for a saved quote after a date/time change (does not mutate locked KV price). */
export async function requoteSavedQuote(input: {
  token: string;
  tripDate: string;
  tripTime: string;
  returnDate?: string;
  returnTime?: string;
}): Promise<SavedQuoteRequoteResult> {
  const response = await fetch(`${WORKER_BASE}/saved-quotes/requote`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(input),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not recalculate this quote."));
  }
  return payload as unknown as SavedQuoteRequoteResult;
}
