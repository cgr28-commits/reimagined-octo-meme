/** Customer emails for booking change requests, in the central branded template (owner brief, 21 Dec 2026). */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { BOOKING_CHANGE_RECEIVED_MESSAGE, bookingChangeDiffs, money, type BookingChangeRequest } from "./booking-change";
import { CHANGED_BOOKING_CANCELLATION_POLICY } from "./cancellation-policy";
import { formatUkInstant } from "./uk-time";

export type BookingChangeEmailKind = "received" | "payment" | "rejected" | "alternative";

const firstName = (name: string) => name.trim().split(/\s+/)[0] || "there";

/**
 * The fourth stage, "amended booking confirmed", is the existing Updated Booking Confirmation email, sent
 * only once the change is final.
 */
export function buildBookingChangeEmail(kind: BookingChangeEmailKind, request: BookingChangeRequest, manageUrl: string): RenderedBrandedEmail {
  const ref = request.customerReference || request.paymentReference;
  const offer = request.offer;
  const changes = kind === "received" || kind === "rejected" ? request.requested : offer?.changes ?? request.requested;
  const rows = bookingChangeDiffs(request.original, changes).map((d): [string, string] => [d.label, `${d.oldValue} → ${d.newValue}`]);
  const until = offer ? formatUkInstant(offer.expiresAt) : "";
  const common = {
    summary: { title: kind === "alternative" ? "What we can offer" : "Changes requested", rows },
    closingParagraphs: [...(kind === "rejected" ? [] : [CHANGED_BOOKING_CANCELLATION_POLICY]), "If you have questions, reply to this email or WhatsApp us at @belfasttaxi."],
  };
  const hi = `Hi ${firstName(request.customerName)},`;
  if (kind === "received") {
    return renderBrandedEmail({
      ...common,
      subject: `We’ve received your change request – ${ref}`,
      eyebrow: "Change request received",
      headline: "Your change request is with us",
      status: { text: "Pending approval", tone: "info" },
      paragraphs: [hi, BOOKING_CHANGE_RECEIVED_MESSAGE],
      button: { label: "View your request", url: manageUrl },
    });
  }
  if (kind === "rejected") {
    return renderBrandedEmail({
      ...common,
      subject: `About your change request – ${ref}`,
      eyebrow: "Change request",
      headline: "We can’t make this change",
      status: { text: "Original booking still confirmed", tone: "ok" },
      paragraphs: [
        hi,
        "We’re sorry, we can’t make the change you asked for. Your original booking remains confirmed and unchanged.",
        ...(request.rejectionReason ? [request.rejectionReason] : []),
        "If you’d like to look at other options, message us and we’ll do our best to help.",
      ],
      button: { label: "View your booking", url: manageUrl },
    });
  }
  const pay = offer?.additionalPayment ?? 0;
  if (kind === "alternative") {
    return renderBrandedEmail({
      ...common,
      subject: `An alternative for your booking – ${ref}`,
      eyebrow: "Alternative offered",
      headline: "Here’s what we can do",
      status: { text: "Waiting for your answer", tone: "info" },
      paragraphs: [
        hi,
        "We can’t do exactly what you asked, but we can offer the arrangements below.",
        ...(offer?.note ? [offer.note] : []),
        pay > 0
          ? `The new fare would be ${money(offer!.newFare)}, so there would be ${money(pay)} extra to pay.`
          : offer?.refundAuthorised || offer?.balanceReduction
            ? `The new fare would be ${money(offer.newFare)}. ${[
                offer.balanceReduction ? `Your remaining balance would go down by ${money(offer.balanceReduction)}.` : "",
                offer.refundAuthorised ? `We would refund ${money(offer.refundAuthorised)}.` : "",
              ].filter(Boolean).join(" ")}`
            : "There is nothing extra to pay.",
        `Please accept or decline by ${until}. Your original booking stays confirmed and unchanged unless you accept.`,
      ],
      button: { label: "Accept or decline", url: manageUrl },
    });
  }
  return renderBrandedEmail({
    ...common,
    subject: `Your change is approved: payment needed – ${ref}`,
    eyebrow: "Change approved",
    headline: "One step left to confirm your change",
    status: { text: `${money(pay)} to pay`, tone: "warn" },
    paragraphs: [
      hi,
      `We’ve approved your change. The new fare is ${money(offer?.newFare ?? 0)}, so there is ${money(pay)} extra to pay.`,
      `Please pay by ${until}. Your new time is reserved once you open the payment page.`,
      "Your original booking stays confirmed and unchanged until this payment is made.",
    ],
    showPaymentBadges: true,
    button: { label: `Pay ${money(pay)} and confirm`, url: manageUrl },
  });
}
