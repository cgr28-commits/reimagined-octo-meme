/**
 * Email migration stage 7 (owner priority, 8 Dec 2026): ONE branded automatic acknowledgement
 * for a genuine customer email sent to the business mailbox. It only says the email arrived and
 * that we will reply personally. It never reads as a booking, quotation, price or confirmation,
 * and carries no phone number (footer: website + WhatsApp @belfasttaxi).
 * Sent through the Email Centre as "inbound_ack" once that type is in EMAIL_CENTRE_LIVE_TYPES.
 */
import { renderBrandedEmail, BRAND_WEBSITE_URL, type RenderedBrandedEmail } from "./branded-email-template";

export const INBOUND_ACK_EMAIL_TYPE = "inbound_ack";

export function inboundAckSubject(theirSubject: string): string {
  const base = String(theirSubject ?? "")
    .replace(/^\s*((re|fw|fwd|aw|sv)\s*:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);
  return base && base !== "(no subject)" ? `Re: ${base}` : "We’ve received your email";
}

function firstName(name: string | undefined): string {
  const first = String(name ?? "").trim().split(/\s+/).filter(Boolean)[0] ?? "";
  // Only a plausible personal first name; never an address, company tag or number.
  return /^[\p{L}][\p{L}'’-]{0,30}$/u.test(first) ? first : "there";
}

function receivedLabel(receivedAt: string): string {
  const at = new Date(receivedAt);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleString("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function buildInboundAcknowledgementBrandedEmail(details: {
  customerName?: string;
  subject: string;
  receivedAt: string;
}): RenderedBrandedEmail {
  const rows: Array<[string, string]> = [];
  const theirSubject = String(details.subject ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
  if (theirSubject && theirSubject !== "(no subject)") rows.push(["Subject", theirSubject]);
  const when = receivedLabel(details.receivedAt);
  if (when) rows.push(["Received", when]);
  return renderBrandedEmail({
    subject: inboundAckSubject(details.subject),
    preheader: "Your email has reached us. We’ll reply personally as soon as we can.",
    eyebrow: "Email received",
    headline: `Thank you, ${firstName(details.customerName)}`,
    status: { text: "Email received · not a booking", tone: "info" },
    paragraphs: [
      "Thanks for getting in touch with My Airport Taxi NI. This is an automatic note to let you know your email has reached us.",
      "We read every email personally and will reply as soon as we can.",
    ],
    ...(rows.length ? { summary: { title: "Your email", rows } } : {}),
    note: "This is not a booking confirmation. A journey is only booked once you receive a booking confirmation email from us.",
    button: { label: "Get an instant quote", url: BRAND_WEBSITE_URL },
    closingParagraphs: [
      "If your journey is within the next 24 hours, please also message us on WhatsApp so we see it straight away.",
      "There’s no need to send your email again.",
    ],
  });
}
