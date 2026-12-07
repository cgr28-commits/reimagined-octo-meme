/**
 * Google review request in the central branded template (owner-approved design,
 * 7 Dec 2026). A personal thank-you with one prominent review button: no phone number,
 * WhatsApp line, offer or other call to action. NOT wired to any live send; the live
 * review emails move at migration stage 6.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";

export const GOOGLE_REVIEW_BRANDED_SUBJECT = "Every journey matters — how was yours?";

export function reviewFirstName(fullName: string | undefined | null): string {
  return String(fullName ?? "").trim().split(/\s+/).filter(Boolean)[0] || "there";
}

export function buildGoogleReviewBrandedEmail(
  details: { customerName: string },
  reviewUrl: string,
): RenderedBrandedEmail {
  const name = reviewFirstName(details.customerName);
  return renderBrandedEmail({
    subject: GOOGLE_REVIEW_BRANDED_SUBJECT,
    preheader: "Thank you for travelling with us. A quick Google review makes a real difference.",
    eyebrow: "",
    headline: "Every journey matters.",
    subheadline: "Your experience matters to us, too.",
    paragraphs: [
      `Hi ${name},`,
      "Thank you for trusting My Airport Taxi NI with your recent airport transfer.",
      "As an independent local business, every customer and every journey means a great deal to us.",
      "We’d love to hear about your experience. Taking a moment to leave us a Google review helps our small business grow and helps other travellers book with confidence.",
    ],
    button: { label: "Leave a Google Review", url: reviewUrl },
    prominentButton: true,
    closingParagraphs: [
      "It only takes a moment, but makes a real difference.",
      "Thank you for supporting a local business. We look forward to welcoming you again.",
    ],
    omitSignoff: true,
    hideWhatsApp: true,
    footnote: "Professional. Reliable. Personal.",
  });
}
