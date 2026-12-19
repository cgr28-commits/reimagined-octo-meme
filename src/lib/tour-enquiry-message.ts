import { formatUkDate, formatUkSubmissionTime } from "@/lib/format-datetime";
import { formatMarketingOptInLine } from "../../shared/marketing";

export type TourEnquiryDetails = {
  /** Google review line on the booking form: "shown", or "no_thanks" when the customer ticked No thanks. */
  reviewNotice?: "shown" | "no_thanks";
  customerName: string;
  customerEmail: string;
  mobileNumber: string;
  tourTitle: string;
  travelDate: string;
  groupSize: number;
  pickupLocation: string;
  notes: string;
  bookingReference?: string;
  termsAcceptedAt?: string;
  termsVersion?: string;
  marketingOptIn?: boolean;
  marketingOptInAt?: string;
  marketingConsentVersion?: string;
};

export function buildTourEnquiryMessage(
  details: TourEnquiryDetails,
  bookingReference?: string,
): string {
  const reference = bookingReference ?? details.bookingReference;

  return (
    `Hi, I would like to request the following day trip. It is not confirmed until payment instructions are sent.\n\n` +
    (reference ? `Request reference: ${reference}\n` : "") +
    `Name: ${details.customerName}\n` +
    (details.customerEmail ? `Email: ${details.customerEmail}\n` : "") +
    (details.mobileNumber ? `Mobile: ${details.mobileNumber}\n` : "") +
    `Day trip: ${details.tourTitle}\n` +
    `Preferred date: ${formatUkDate(details.travelDate)}\n` +
    `Group size: ${details.groupSize}\n` +
    `Pickup location: ${details.pickupLocation}\n` +
    (details.notes ? `Notes: ${details.notes}\n` : "") +
    (details.termsAcceptedAt
      ? `Terms accepted: ${details.termsAcceptedAt}${details.termsVersion ? ` (${details.termsVersion})` : ""}\n`
      : "") +
    (() => {
      const marketingLine = formatMarketingOptInLine(details);
      return marketingLine ? `${marketingLine}\n` : "";
    })() +
    `Submitted: ${formatUkSubmissionTime()}\n`
  );
}
