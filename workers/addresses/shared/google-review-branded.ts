/**
 * Google review request in the central branded template (owner-approved design,
 * revised 7 Dec 2026 after the iPhone test). A short personal thank-you with a small
 * Google logo, brand-sans headline and one prominent review button: no phone number,
 * WhatsApp line, offer or other call to action. Sent through the Email Centre once
 * "google_review" is in EMAIL_CENTRE_LIVE_TYPES (owner brought it forward, 7 Dec 2026).
 */
import { renderBrandedEmail, BRAND_WEBSITE_URL, type RenderedBrandedEmail } from "./branded-email-template";

export const GOOGLE_REVIEW_BRANDED_SUBJECT = "Every journey matters — how was yours?";
/** Small Google "G" (the website's own google-g asset as a 96px PNG). Hosted once this PR is deployed. */
export const GOOGLE_G_ICON_URL = `${BRAND_WEBSITE_URL}/email/google-g.png`;

export function reviewFirstName(fullName: string | undefined | null): string {
  return String(fullName ?? "").trim().split(/\s+/).filter(Boolean)[0] || "there";
}

export function buildGoogleReviewBrandedEmail(
  details: { customerName: string },
  reviewUrl: string,
  options: { iconUrl?: string; lightSurround?: boolean } = {},
): RenderedBrandedEmail {
  const name = reviewFirstName(details.customerName);
  return renderBrandedEmail({
    subject: GOOGLE_REVIEW_BRANDED_SUBJECT,
    preheader: "Thank you for travelling with us. A quick Google review makes a real difference.",
    eyebrow: "",
    headline: "How was your journey?",
    subheadline: "Your experience matters to us.",
    paragraphs: [
      `Hi ${name},`,
      "Thank you for choosing My Airport Taxi NI for your recent airport transfer.",
      "We’d love to hear about your experience. Your Google review helps our independent local business grow and helps other travellers book with confidence.",
    ],
    button: { label: "Leave a Google Review", url: reviewUrl },
    prominentButton: true,
    closingParagraphs: [
      "It only takes a moment to make a difference.",
      "Thank you for supporting a local business.",
      "We look forward to welcoming you again.",
    ],
    omitSignoff: true,
    hideWhatsApp: true,
    compactSans: true,
    ...(options.lightSurround ? { lightSurround: true } : {}),
    headerIconUrl: options.iconUrl ?? GOOGLE_G_ICON_URL,
    headerIconAlt: "Google",
    footnote: "Professional. Reliable. Personal.",
  });
}
