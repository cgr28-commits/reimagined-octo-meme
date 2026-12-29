/**
 * "Save our details" (owner, 20 Dec 2026): after a customer's first confirmed booking, one short
 * WhatsApp message inviting them to save My Airport Taxi NI, followed by a native WhatsApp contact
 * card. Off by default; the owner switches it on in the WhatsApp Message Centre.
 *
 * - The contact card is built from the TAP contact card (shared/contact-vcard.ts, generated from
 *   the same source as /contact.vcf), so there is one source of truth. It carries the business name,
 *   business line, WhatsApp number, bookings email and website. Never a personal name or address.
 * - WhatsApp only lets a business send a contact card inside the 24-hour customer service window
 *   (the customer messaged us in the last 24 hours). Outside it the message waits until the customer
 *   next writes to us, and lapses after their journey.
 * - Where WhatsApp refuses the contact card, a "Save contact" button message that opens the existing
 *   TAP contact card (/contact.vcf, logo included) is sent instead.
 */

export const SAVE_OUR_DETAILS_HEADING = "📲 Save our details";
export const SAVE_OUR_DETAILS_DEFAULT_TEXT =
  "Save My Airport Taxi NI to your contacts so you can easily recognise our messages, contact us about your journey and book with us again.";
export const SAVE_OUR_DETAILS_TEXT_MAX = 600;
export const SAVE_OUR_DETAILS_BUTTON = "Save contact";
/** The TAP contact card as served by the Worker (iPhone opens it as Create New Contact; keeps the logo). */
export const SAVE_OUR_DETAILS_VCARD_URL = "https://reimagined-octo-meme.cgr28.workers.dev/contact.vcf";
/** How long after the booking is confirmed the message is due (the confirmation always goes first). */
export const SAVE_OUR_DETAILS_DELAY_MS = 2 * 60 * 1000;

export type SaveOurDetailsSettings = {
  enabled: boolean;
  /** The introductory wording under the heading (owner-editable). */
  text: string;
  updatedAt?: string;
  /** When it was last switched on: only bookings confirmed after this are ever sent it. */
  enabledAt?: string;
};

export const DEFAULT_SAVE_OUR_DETAILS_SETTINGS: SaveOurDetailsSettings = { enabled: false, text: SAVE_OUR_DETAILS_DEFAULT_TEXT };

export function parseSaveOurDetailsSettings(value: unknown): SaveOurDetailsSettings | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.enabled !== "boolean") return null;
  const text = typeof v.text === "string" ? v.text.replace(/\r\n/g, "\n").trim() : "";
  if (!text || text.length > SAVE_OUR_DETAILS_TEXT_MAX) return null;
  return {
    enabled: v.enabled,
    text,
    ...(typeof v.updatedAt === "string" ? { updatedAt: v.updatedAt } : {}),
    ...(typeof v.enabledAt === "string" ? { enabledAt: v.enabledAt } : {}),
  };
}

/** The intro as it appears in WhatsApp (bold heading, then the owner's wording). */
export function saveOurDetailsIntro(settings: Pick<SaveOurDetailsSettings, "text">): string {
  return `*${SAVE_OUR_DETAILS_HEADING}*\n\n${settings.text.trim()}`;
}

export type BusinessContactFacts = {
  name: string;
  title: string;
  businessLine: string;
  whatsApp: string;
  email: string;
  website: string;
};

/** UK display form of an E.164 number: "+442896022952" → "028 9602 2952", "+447549815538" → "07549 815538". */
export function ukDisplayNumber(e164: string): string {
  const digits = e164.replace(/\D/g, "");
  if (!digits.startsWith("44")) return e164;
  const national = `0${digits.slice(2)}`;
  if (/^07\d{9}$/.test(national)) return `${national.slice(0, 5)} ${national.slice(5)}`;
  if (/^02\d{9}$/.test(national)) return `${national.slice(0, 3)} ${national.slice(3, 7)} ${national.slice(7)}`;
  return national;
}

/** The intro: the navy-and-emerald brand banner with the wording as its caption. */
export function buildSaveOurDetailsIntroMessage(settings: Pick<SaveOurDetailsSettings, "text">, bannerUrl: string): Record<string, unknown> {
  return { type: "image", image: { link: bannerUrl, caption: saveOurDetailsIntro(settings).slice(0, 1024) } };
}

/** Used only where WhatsApp refused the contact card: one message with a button to the TAP contact card. */
export function buildSaveOurDetailsButtonMessage(settings: Pick<SaveOurDetailsSettings, "text">, bannerUrl: string): Record<string, unknown> {
  return {
    type: "interactive",
    interactive: {
      type: "cta_url",
      header: { type: "image", image: { link: bannerUrl } },
      body: { text: saveOurDetailsIntro(settings).slice(0, 1024) },
      footer: { text: "Opens our contact card" },
      action: { name: "cta_url", parameters: { display_text: SAVE_OUR_DETAILS_BUTTON, url: SAVE_OUR_DETAILS_VCARD_URL } },
    },
  };
}

/** "+44 7700 900101" → "•••0101": the dashboard history never shows a customer's full number. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits ? `•••${digits.slice(-4)}` : "";
}
