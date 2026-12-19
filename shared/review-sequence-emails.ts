/**
 * Google review sequence emails (owner brief, 19 Dec 2026), in the central branded template.
 *
 * Same layout as the review email the owner approved on 7 Dec 2026 (logo header, small Google
 * mark, brand-sans heading, one full-width emerald button), with the owner's new wording and
 * three things that are always present and cannot be edited away:
 *   - the review button (a tracked link that can only lead to the saved Google review link);
 *   - "I've already left a review";
 *   - "Stop review reminders" in the footer.
 * The final reminder says it is the final reminder.
 */
import { BRAND_WEBSITE_URL, renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { GOOGLE_G_ICON_URL, reviewFirstName } from "./google-review-branded";
import { fillReviewFirstName, reviewLinkUrl, reviewMessageParagraphs, type ReviewEmailWording, type ReviewStageNo } from "./review-sequence";

/** Email Centre types. Each must be listed in EMAIL_CENTRE_LIVE_TYPES before it can send. */
export const REVIEW_SEQUENCE_EMAIL_TYPES: Record<ReviewStageNo, string> = {
  1: "review_initial",
  2: "review_reminder",
  3: "review_final",
};

export const REVIEW_ALREADY_LEFT_LABEL = "I’ve already left a review";
export const REVIEW_STOP_LABEL = "Stop review reminders";
export const REVIEW_FINAL_LINE = "This will be our final reminder.";
export const REVIEW_EMAIL_SUBHEADING = "Your experience matters to us.";
/** Token used by test sends: the page works, nothing is counted. */
export const REVIEW_TEST_TOKEN = "test";

/**
 * One email per stage per sequence: the Email Centre never sends the same key twice. `startedAt`
 * (when the sequence started) is part of it, because a journey completed by mistake, reopened and
 * completed again starts a new sequence for the same booking, whose emails are new emails.
 */
export function reviewStageSendKey(sequenceId: string, stage: ReviewStageNo, startedAt?: string): string {
  // Send keys allow letters, digits and : . _ - @ / only.
  const started = String(startedAt ?? "").replace(/\D/g, "").slice(0, 14);
  return `review-seq:${sequenceId.replace(/[^A-Za-z0-9._\-@/]/g, "_").slice(0, 150)}:s${stage}${started ? `:${started}` : ""}`;
}

export function buildReviewSequenceEmail(input: {
  stage: ReviewStageNo;
  wording: ReviewEmailWording;
  customerName: string;
  /** Random token for this message. Nothing about the customer is in the link. */
  token: string;
  siteUrl?: string;
  test?: boolean;
}): RenderedBrandedEmail {
  const site = input.siteUrl ?? BRAND_WEBSITE_URL;
  const firstName = reviewFirstName(input.customerName);
  // {First Name} works in the subject, heading, message and closing line (never in the button).
  const closing = fillReviewFirstName(input.wording.closing, firstName).trim();
  return renderBrandedEmail({
    subject: `${input.test ? "TEST: " : ""}${fillReviewFirstName(input.wording.subject, firstName)}`,
    preheader:
      input.stage === 1
        ? "Thank you for travelling with us. A quick Google review makes a real difference."
        : "If you have a spare minute, we’d really appreciate an honest Google review.",
    eyebrow: "",
    headline: fillReviewFirstName(input.wording.heading, firstName),
    subheadline: REVIEW_EMAIL_SUBHEADING,
    paragraphs: reviewMessageParagraphs(input.wording.message, firstName),
    button: { label: input.wording.button, url: reviewLinkUrl(site, input.token) },
    prominentButton: true,
    secondaryLink: { label: REVIEW_ALREADY_LEFT_LABEL, url: reviewLinkUrl(site, input.token, "reviewed") },
    closingParagraphs: [...(closing ? [closing] : []), ...(input.stage === 3 ? [REVIEW_FINAL_LINE] : [])],
    omitSignoff: true,
    hideWhatsApp: true,
    compactSans: true,
    headerIconUrl: GOOGLE_G_ICON_URL,
    headerIconAlt: "Google",
    footnote: "Professional. Reliable. Personal.",
    unsubscribeUrl: reviewLinkUrl(site, input.token, "stop"),
    unsubscribeLabel: REVIEW_STOP_LABEL,
  });
}
