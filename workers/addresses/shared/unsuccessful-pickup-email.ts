/**
 * Optional customer message after an unsuccessful pickup. Neutral wording, sent only after the
 * owner approves the exact text.
 *
 * The input type is the safeguard: the incident reason, statement, contact attempts, customer
 * response and private notes are not parameters, so they cannot reach the customer. Addresses are
 * left out too, because the person at this email may say the booking is not theirs.
 */
import { BRAND_WHATSAPP_HANDLE, renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { REFUND_FUNDS_TIMING } from "./refund-ops";
import type { RefundDecision } from "./unsuccessful-pickup";
import { formatUkDateTime } from "./uk-time";

export const UNSUCCESSFUL_PICKUP_EMAIL_TYPE = "unsuccessful_pickup_notice";
export const UNSUCCESSFUL_PICKUP_RELEVANCE = "unsuccessful_pickup_closed";

export type UnsuccessfulPickupNoticeInput = {
  customerName: string;
  bookingReference: string;
  tripDate: string;
  tripTime: string;
  /** The other journey of a return booking, when it is still going ahead. */
  otherJourneyStillBooked?: { date: string; time: string } | null;
  /** Owner's choice: say where the payment stands, or leave payment out. */
  includePayment: boolean;
  decision: RefundDecision;
  /** Refunded for this incident according to the payment records, never just the decision. */
  refundedGbp: number;
};

/** The payment sentence, from what has actually happened. Empty when there is nothing safe to say. */
export function noticePaymentLine(input: Pick<UnsuccessfulPickupNoticeInput, "decision" | "refundedGbp">): string {
  if (input.refundedGbp > 0.005) {
    return `A refund of £${input.refundedGbp.toFixed(2)} has been issued to the original payment method. ${REFUND_FUNDS_TIMING}`;
  }
  if (input.decision === "pending") return "We are reviewing the payment for this booking and will write to you once that is finished.";
  if (input.decision === "no_refund") return "Under our booking terms, no refund is due for this journey.";
  return ""; // A refund was decided but has not gone through: never announce it early.
}

export function buildUnsuccessfulPickupNotice(input: UnsuccessfulPickupNoticeInput): RenderedBrandedEmail {
  const when = formatUkDateTime(input.tripDate, input.tripTime, { withZoneLabel: false }) || `${input.tripDate} ${input.tripTime}`.trim();
  const first = input.customerName.trim().split(/\s+/)[0] || "there";
  const payment = input.includePayment ? noticePaymentLine(input) : "";
  const other = input.otherJourneyStillBooked;
  const otherWhen = other ? formatUkDateTime(other.date, other.time, { withZoneLabel: false }) || `${other.date} ${other.time}`.trim() : "";
  return renderBrandedEmail({
    subject: `About your booking ${input.bookingReference}`,
    preheader: "An update on your booked transfer.",
    eyebrow: "Booking update",
    headline: "About your booked transfer",
    paragraphs: [
      `Hi ${first},`,
      `Our records show that the transfer booked for ${when} did not go ahead. ${
        other ? `Your other journey on ${otherWhen} is still booked.` : "That journey is now closed and nothing further is scheduled."
      }`,
      ...(payment ? [payment] : []),
      `If you think this is a mistake or would like to talk it through, please reply to this email or message us on WhatsApp ${BRAND_WHATSAPP_HANDLE}.`,
    ],
    summary: { title: "Booking", rows: [["Reference", input.bookingReference], ["Transfer booked for", when]] },
  });
}
