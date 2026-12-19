/**
 * Guest Wi-Fi invitation by email (owner, 13 Dec 2026: "Can we send it via email instead?").
 *
 * A service message about the customer's current journey, sent through the Email Centre in the
 * approved central branded template. Purely informational: no offers, reviews or tips.
 * Wording is the owner's WhatsApp text; the greeting and the journey footnote are email-only.
 * Owner (18 Dec 2026): phone charging is available — a short section directly below the button.
 * No cable brand is named.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { TAP_WIFI_INVITE_BUTTON, TAP_WIFI_PAGE_URL } from "./tap-wifi";

export const GUEST_WIFI_EMAIL_TYPE = "guest_wifi_invite";
/** Email Centre relevance kind: a held copy is sent only while the journey is still under way. */
export const GUEST_WIFI_EMAIL_RELEVANCE = "guest_wifi_current";

export const GUEST_WIFI_EMAIL_SUBJECT = "Complimentary guest Wi-Fi for your journey";
export const GUEST_WIFI_EMAIL_HEADLINE = "Sit back, relax & stay connected";
export const GUEST_WIFI_EMAIL_PARAGRAPHS = [
  "We hope you’re enjoying your journey with My Airport Taxi NI.",
  "For your convenience, complimentary guest Wi-Fi is available during your journey.",
  "Simply select the button below or tap the NFC tag or scan the QR code on the back of your seat for Wi-Fi connection details.",
];
export const GUEST_WIFI_EMAIL_CLOSING = "Enjoy your journey!";
/** Owner's wording, 18 Dec 2026. Shown immediately below the Connect to Guest Wi-Fi button. */
export const GUEST_WIFI_EMAIL_CHARGING_TITLE = "Phone Charging Available";
export const GUEST_WIFI_EMAIL_CHARGING_TEXT =
  "Need to charge your phone during your journey? Just ask your driver for a charging cable to suit your phone.";
export const GUEST_WIFI_EMAIL_BUTTON_URL = `${TAP_WIFI_PAGE_URL}#wifi`;

function firstName(name: string | null | undefined): string {
  const first = String(name ?? "").trim().split(/\s+/)[0] ?? "";
  // Only a plausible first name; never an email address or a booking reference.
  return /^[A-Za-zÀ-ÖØ-öø-ÿ'’-]{1,30}$/.test(first) ? first.charAt(0).toUpperCase() + first.slice(1) : "";
}

function shortPlace(label: string | null | undefined): string {
  const text = String(label ?? "").trim();
  if (!text) return "";
  return text.split(",")[0]!.trim().slice(0, 60);
}

export function buildGuestWifiInviteEmail(input: {
  customerName?: string | null;
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
}): RenderedBrandedEmail {
  const first = firstName(input.customerName);
  const from = shortPlace(input.pickupLabel);
  const to = shortPlace(input.dropoffLabel);
  return renderBrandedEmail({
    subject: GUEST_WIFI_EMAIL_SUBJECT,
    preheader: "Complimentary guest Wi-Fi is available during your journey.",
    eyebrow: "Complimentary guest Wi-Fi",
    headline: GUEST_WIFI_EMAIL_HEADLINE,
    paragraphs: [...(first ? [`Hi ${first},`] : []), ...GUEST_WIFI_EMAIL_PARAGRAPHS],
    // Opens the TAP page with the Wi-Fi details already showing (owner, 13 Dec 2026).
    button: { label: TAP_WIFI_INVITE_BUTTON, url: GUEST_WIFI_EMAIL_BUTTON_URL },
    sectionsAfterButton: [{ title: GUEST_WIFI_EMAIL_CHARGING_TITLE, paragraphs: [GUEST_WIFI_EMAIL_CHARGING_TEXT] }],
    closingParagraphs: [GUEST_WIFI_EMAIL_CLOSING],
    ...(from && to ? { footnote: `This email is about your journey today from ${from} to ${to}.` } : {}),
  });
}
