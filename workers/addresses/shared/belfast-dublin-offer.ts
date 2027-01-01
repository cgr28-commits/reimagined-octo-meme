/**
 * The owner's own switches and percentage for promotional offers on Belfast ⇄ Dublin journeys (issue #1419,
 * 30 Dec 2026). Settings only: which journeys count, and every other rule, are in promotional-offer.ts, which
 * the website offer (#1407) and the WhatsApp price-objection offer (#1398) both use.
 *
 * Separate from the 10% offers' own switches, both ways: this route can have an offer while other journeys have
 * none, and the other way round. Off is the default, and anything missing or unreadable is off. Off never falls
 * back to the 10% offer for other journeys.
 */
export const BELFAST_DUBLIN_OFFER_SETTINGS_KEY = "belfast-dublin-offer:settings";
export const BELFAST_DUBLIN_OFFER_MAX_PERCENT = 10;

export type BelfastDublinOfferSettings = {
  /** Beside the price on the website. */
  website: "off" | "on";
  /** After "too expensive" on WhatsApp. "owner": only the owner's verified mobile. */
  whatsapp: "off" | "owner" | "on";
  /** 1 to 10, of the vehicle fare. */
  percent: number;
  updatedAt: string | null;
};
export type BelfastDublinOfferChoices = Pick<BelfastDublinOfferSettings, "website" | "whatsapp" | "percent">;

export const BELFAST_DUBLIN_OFFER_OFF: BelfastDublinOfferSettings = { website: "off", whatsapp: "off", percent: BELFAST_DUBLIN_OFFER_MAX_PERCENT, updatedAt: null };

/** The owner's three choices, or null when any is missing or out of range. */
export function readBelfastDublinOfferChoices(raw: unknown): BelfastDublinOfferChoices | null {
  if (!raw || typeof raw !== "object") return null;
  const { website, whatsapp, percent } = raw as Record<string, unknown>;
  if (website !== "on" && website !== "off") return null;
  if (whatsapp !== "on" && whatsapp !== "owner" && whatsapp !== "off") return null;
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 1 || percent > BELFAST_DUBLIN_OFFER_MAX_PERCENT) return null;
  return { website, whatsapp, percent };
}

export function parseBelfastDublinOfferSettings(raw: unknown): BelfastDublinOfferSettings {
  const choices = readBelfastDublinOfferChoices(raw);
  if (!choices) return { ...BELFAST_DUBLIN_OFFER_OFF };
  const at = (raw as { updatedAt?: unknown }).updatedAt;
  return { ...choices, updatedAt: typeof at === "string" ? at : null };
}
