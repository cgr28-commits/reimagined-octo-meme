/**
 * Email migration Stage 2, group 2 part 1 (owner order, 7 Dec 2026): personalised pricing and
 * payment-link emails in the central branded template.
 *  - short-notice "booking request has been accepted" (payment link + deadline);
 *  - short-notice alternative pickup time offer (accept / decline);
 *  - personalised quote / alternative journey offer (Owner "Send price" and A2A quotes).
 * Subjects, wording, prices, deadlines, validity, references and every payment / response link
 * are the existing emails' (unchanged); the template supplies the approved header and footer
 * (website + WhatsApp @belfasttaxi, no phone numbers).
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { formatCustomerPaymentDeadline, formatUkDateTime } from "./uk-time";
import type { ShortNoticePaymentLinkEmailDetails } from "./short-notice-payment-email";
import type { ShortNoticeAlternativeOfferEmailDetails } from "./short-notice-alternative-email";
import { journeyLines, type A2aQuotePaymentLinkEmailDetails } from "./a2a-quote-payment-email";
import { formatA2aQuoteValidityLabel } from "./a2a-personalised-quote";

export const SHORT_NOTICE_PAYMENT_EMAIL_TYPE = "short_notice_payment";
export const SHORT_NOTICE_ALTERNATIVE_EMAIL_TYPE = "short_notice_alternative";
export const PERSONAL_QUOTE_EMAIL_TYPE = "personal_quote";

const first = (name: string) => name.trim().split(/\s+/).filter(Boolean)[0] || "there";
const when = (d: string, t: string) => formatUkDateTime(d, t, { withZoneLabel: false }) || `${d} ${t}`;
const rows = (lines: string[]): Array<[string, string]> =>
  lines.map((l) => {
    const i = l.indexOf(": ");
    return i > 0 ? [l.slice(0, i), l.slice(i + 2)] : ["", l];
  });

export function buildShortNoticePaymentLinkBrandedEmail(d: ShortNoticePaymentLinkEmailDetails, businessName = "My Airport Taxi NI"): RenderedBrandedEmail {
  const deadline = d.paymentExpiresAt ? formatCustomerPaymentDeadline(d.paymentExpiresAt) : null;
  const payUrl = d.payUrl.trim();
  return renderBrandedEmail({
    subject: `Your ${businessName} booking request has been accepted`,
    preheader: "Good news — your journey is available. Complete payment to confirm your booking.",
    eyebrow: "Booking request accepted",
    headline: `Hi ${first(d.customerName)}`,
    status: { text: "Reserved · confirmed once paid", tone: "warn" },
    paragraphs: [
      "Good news — we have availability for your requested journey.",
      `Your transfer request has been accepted at the quoted price of ${d.amountLabel}.`,
    ],
    journeys: { title: "Journey", items: [{ when: when(d.tripDate, d.tripTime), from: d.pickupLabel, to: d.dropoffLabel }] },
    summary: { title: "Your booking request", rows: [["Quoted price", d.amountLabel], ["Request reference", d.reference]] },
    note: deadline
      ? `Your journey is available and has been reserved for you. Please complete payment by ${deadline.time} on ${deadline.date} to confirm your booking. If payment is not completed by this time, the reservation will expire automatically.`
      : "Your journey is available and has been reserved for you. Please complete payment to confirm your booking. If payment is not completed in time, the reservation will expire automatically.",
    button: { label: "Pay securely", url: payUrl },
    secondaryLink: { label: payUrl, url: payUrl },
    showPaymentBadges: true,
    closingParagraphs: [
      "Your booking will be confirmed once payment has been successfully completed.",
      `Thank you for choosing ${businessName}.`,
    ],
  });
}

export function buildShortNoticeAlternativeOfferBrandedEmail(d: ShortNoticeAlternativeOfferEmailDetails, businessName = "My Airport Taxi NI"): RenderedBrandedEmail {
  const responseUrl = d.acceptUrl.trim();
  const declineUrl = (d.declineUrl ?? d.acceptUrl).trim();
  const note = d.ownerNote?.trim() ?? "";
  return renderBrandedEmail({
    subject: `Alternative pickup time available — ${businessName}`,
    preheader: "We can offer an alternative pickup time. No payment has been taken.",
    eyebrow: "Alternative pickup time",
    headline: `Hi ${first(d.customerName)}`,
    status: { text: "Alternative offered · not yet booked", tone: "info" },
    paragraphs: [
      "Thank you for your booking request.",
      `We're unable to accommodate your original requested pickup time of ${when(d.originalDate, d.originalTime)}.`,
      "However, we can offer the following alternative:",
    ],
    journeys: { title: "Journey", items: [{ when: `New pickup time: ${when(d.offeredDate, d.offeredTime)}`, from: d.pickupLabel, to: d.dropoffLabel }] },
    summary: {
      title: "Alternative offer",
      rows: [["New pickup time", when(d.offeredDate, d.offeredTime)], ["Quoted price", d.amountLabel], ["Request reference", d.reference]],
    },
    ...(note ? { note: `Note from us: ${note}` } : {}),
    closingParagraphs: [
      "If this alternative works for you, please accept it using the button below.",
      "If the new time does not suit, you can decline the alternative.",
      "No payment has been taken.",
    ],
    button: { label: "Accept alternative time", url: responseUrl },
    secondaryLink: { label: "Decline alternative", url: declineUrl },
  });
}

export function buildPersonalQuoteBrandedEmail(d: A2aQuotePaymentLinkEmailDetails): RenderedBrandedEmail {
  const validity = formatA2aQuoteValidityLabel(d.validityMinutes);
  const counter = Boolean(d.isCounterOffer);
  const offered = {
    pickupLabel: d.pickupLabel, dropoffLabel: d.dropoffLabel, tripDate: d.tripDate, tripTime: d.tripTime,
    returnJourney: d.returnJourney, returnDate: d.returnDate, returnTime: d.returnTime, passengers: d.passengers, suitcases: d.suitcases,
  };
  const original = {
    pickupLabel: d.originalPickupLabel || d.pickupLabel, dropoffLabel: d.originalDropoffLabel || d.dropoffLabel,
    tripDate: d.originalTripDate || d.tripDate, tripTime: d.originalTripTime || d.tripTime,
    returnJourney: d.originalReturnJourney ?? d.returnJourney, returnDate: d.originalReturnDate || d.returnDate,
    returnTime: d.originalReturnTime || d.returnTime, passengers: d.originalPassengers ?? d.passengers, suitcases: d.originalSuitcases ?? d.suitcases,
  };
  const subject = counter
    ? `Alternative journey offer ${d.amountLabel} — valid for ${validity}`
    : `Your personalised quote ${d.amountLabel} — valid for ${validity}`;
  return renderBrandedEmail({
    subject,
    preheader: counter ? "An alternative we can offer — review the details before paying." : `Your personalised quote ${d.amountLabel}. Your booking is only confirmed once payment has been completed.`,
    eyebrow: counter ? "Alternative journey offer" : "Your personalised quote",
    headline: `Hi ${first(d.customerName)}`,
    status: { text: `Quote · valid for ${validity} · confirmed once paid`, tone: "warn" },
    paragraphs: counter
      ? ["Unfortunately, we’re unable to offer your journey exactly as originally requested. However, we can offer the alternative shown below. Please review the updated journey details carefully before making payment."]
      : [`Your requested journey has been approved at ${d.amountLabel}.`, `This quote is valid for ${validity}.`],
    // Counter-offer: the original request first, then what we can offer (the existing order).
    ...(counter
      ? {
          summary: { title: "Your original request", rows: rows(journeyLines(original)) },
          payment: { title: "What we can offer", rows: [...rows(journeyLines({ ...offered, includePrice: d.amountLabel })), ["Reference", d.reference]] },
        }
      : { summary: { title: "Your journey", rows: [...rows(journeyLines({ ...offered, includePrice: d.amountLabel })), ["Reference", d.reference]] } }),
    note: counter
      ? `This offer is valid for ${validity}. Your booking is only confirmed once payment has been completed. Payment accepts these amended journey details.`
      : "Your booking is only confirmed once payment has been completed. Availability may change if payment is not made within this time.",
    button: { label: counter ? "Accept Changes & Pay Securely" : "Pay Securely", url: d.payUrl },
    showPaymentBadges: true,
  });
}
