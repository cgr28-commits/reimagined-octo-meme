/**
 * The owner's own switch and percentage for promotional offers on Belfast ⇄ Dublin journeys (issue #1419,
 * 30 Dec 2026). Settings only: which journeys count, and every other rule, are in promotional-offer.ts, which
 * the website offer (#1407) and the WhatsApp price-objection offer (#1398) both use.
 *
 * Off is the default, and anything missing or unreadable is off. Off means no offer on this route at all: it
 * never falls back to the 10% offer for other journeys.
 */
export const BELFAST_DUBLIN_OFFER_SETTINGS_KEY = "belfast-dublin-offer:settings";
export const BELFAST_DUBLIN_OFFER_MAX_PERCENT = 10;

export type BelfastDublinOfferSettings = {
  offer: "off" | "on";
  /** 1 to 10, of the vehicle fare. */
  percent: number;
  updatedAt: string | null;
};
export type BelfastDublinOfferChoices = Pick<BelfastDublinOfferSettings, "offer" | "percent">;

export const BELFAST_DUBLIN_OFFER_OFF: BelfastDublinOfferSettings = { offer: "off", percent: BELFAST_DUBLIN_OFFER_MAX_PERCENT, updatedAt: null };

/** The owner's two choices, or null when either is missing or out of range. */
export function readBelfastDublinOfferChoices(raw: unknown): BelfastDublinOfferChoices | null {
  if (!raw || typeof raw !== "object") return null;
  const { offer, percent } = raw as Record<string, unknown>;
  if (offer !== "on" && offer !== "off") return null;
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 1 || percent > BELFAST_DUBLIN_OFFER_MAX_PERCENT) return null;
  return { offer, percent };
}

export function parseBelfastDublinOfferSettings(raw: unknown): BelfastDublinOfferSettings {
  const choices = readBelfastDublinOfferChoices(raw);
  if (!choices) return { ...BELFAST_DUBLIN_OFFER_OFF };
  const at = (raw as { updatedAt?: unknown }).updatedAt;
  return { ...choices, updatedAt: typeof at === "string" ? at : null };
}
