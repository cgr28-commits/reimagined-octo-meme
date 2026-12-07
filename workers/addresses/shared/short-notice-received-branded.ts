/**
 * Email migration Stage 2, group 1 (owner order, 7 Dec 2026): the short-notice "request received"
 * acknowledgement in the central branded template. Subject, wording, journey, quoted price,
 * reference, card-hold and next-step lines are the existing email's
 * (shared/short-notice-request-received-email.ts), unchanged; the template supplies the approved
 * header and footer (website + WhatsApp @belfasttaxi, no phone numbers). It never reads as a
 * confirmed booking.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { MINIBUS_NOTICE_BODY, MINIBUS_NOTICE_HEADING } from "./availability-resource";
import { LUGGAGE_CAPACITY_RECEIVED_BODY, hasLuggageCapacityHold } from "./vehicle-capacity";
import { formatUkDateTime } from "./uk-time";
import type { ShortNoticeRequestReceivedEmailDetails } from "./short-notice-request-received-email";

export const SHORT_NOTICE_RECEIVED_EMAIL_TYPE = "short_notice_received";

export function buildShortNoticeRequestReceivedBrandedEmail(details: ShortNoticeRequestReceivedEmailDetails): RenderedBrandedEmail {
  const first = details.customerName.trim().split(/\s+/).filter(Boolean)[0] || "there";
  const subject = details.minibusNotice ? MINIBUS_NOTICE_HEADING : "Booking Request Received";
  const reason = hasLuggageCapacityHold(details.holdReasons)
    ? LUGGAGE_CAPACITY_RECEIVED_BODY
    : details.minibusNotice
      ? MINIBUS_NOTICE_BODY
      : "Your booking request has been received and is awaiting confirmation. Your transfer is not yet confirmed.";
  const paymentLine = details.cardHeld
    ? `A temporary authorisation of ${details.amountLabel} has been placed on your card. This is not a charge — payment is only taken once your booking is confirmed. If we can’t confirm it, the authorisation is cancelled and you won’t be charged.`
    : "No payment has been taken.";
  const when = formatUkDateTime(details.tripDate, details.tripTime, { withZoneLabel: false }) || `${details.tripDate} ${details.tripTime}`;
  return renderBrandedEmail({
    subject,
    preheader: "Request received — your transfer is not yet confirmed.",
    eyebrow: "Booking request received",
    headline: `Thank you, ${first}`,
    status: { text: "Request received · not yet confirmed", tone: "info" },
    paragraphs: [details.cardHeld ? "Thanks for your booking." : "Thanks for your booking request.", reason],
    journeys: { title: "Your journey", items: [{ when, from: details.pickupLabel, to: details.dropoffLabel }] },
    summary: { title: "Your request", rows: [["Quoted price", details.amountLabel], ["Request reference", details.reference]] },
    closingParagraphs: [
      "Your transfer is confirmed once you receive your booking confirmation email. Please check your inbox, including your spam or junk folder.",
      paymentLine,
    ],
  });
}
