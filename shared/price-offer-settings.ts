/**
 * The owner's switches for the WhatsApp price-objection offer (issue #1398). Light on purpose: the
 * owner page and the channel read it without the offer's own rules. Everything is off by default.
 */
export const PRICE_OFFER_SETTINGS_KEY = "price-offer:settings";

/** "owner": only the owner's verified mobile gets it, so he can try it before customers do. */
export type PriceOfferMode = "off" | "owner" | "on";

export type PriceOfferSettings = {
  /**
   * Off: "too expensive" is answered exactly as before, with the instant 5% offer. On: the delayed 10%
   * offer takes its place, and the 5% offer is not made, so nobody can be sent both.
   */
  whatsapp: PriceOfferMode;
  /** The one quiet-quote reminder: off keeps its present timing and words; on sends it after five quiet minutes. */
  quickReminder: "off" | "on";
  updatedAt: string | null;
};

export const PRICE_OFFER_OFF: PriceOfferSettings = { whatsapp: "off", quickReminder: "off", updatedAt: null };

/** Anything unreadable is off. */
export function parsePriceOfferSettings(raw: unknown): PriceOfferSettings {
  if (!raw || typeof raw !== "object") return { ...PRICE_OFFER_OFF };
  const value = raw as Record<string, unknown>;
  return {
    whatsapp: value.whatsapp === "on" || value.whatsapp === "owner" ? value.whatsapp : "off",
    quickReminder: value.quickReminder === "on" ? "on" : "off",
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
  };
}
