import { TERMS_SECTIONS } from "./terms";
import { CANCELLATION_POLICY_SECTIONS, DEPOSIT_CASH_POLICY_TITLE, SPECIFIC_DATE_TRANSPORT_NOTE } from "../../shared/cancellation-policy";
import {
  PROPOSED_FLIGHT_DISRUPTION_TITLE,
  PROPOSED_FLIGHT_DISRUPTION_PARAGRAPHS,
  PROPOSED_ORIGINAL_24H,
  PROPOSED_ORDINARY_LATE,
  PROPOSED_FLIGHT_LOSS_PARAGRAPHS,
  PROPOSED_COMPANY_CANCEL,
  PROPOSED_RIGHTS,
} from "../../shared/flight-disruption-proposal";

// Presentation-only legal preview. Do not import into booking or message code.
// Production remains on the current terms, even if this draft is built.
export const showFlightDisruptionProposal = process.env.VERCEL_ENV === "preview";

const depositFlightException = "Flight disruption within 24 hours is assessed individually under the flight disruption provisions below. The unpaid cash balance is not charged automatically.";

export const PROPOSED_TERMS_SECTIONS = TERMS_SECTIONS.map((section) => {
  if (section.title === "Significant flight delays") {
    return { title: PROPOSED_FLIGHT_DISRUPTION_TITLE, content: PROPOSED_FLIGHT_DISRUPTION_PARAGRAPHS };
  }
  if (section.title !== "Cancellations & Refunds" || !("subsections" in section)) return section;
  return {
    ...section,
    content: ["The same cancellation policy applies to airport, long-distance and cross-border transfers. Flight disruption is assessed under the provisions below. Existing confirmed bookings keep the terms agreed at the time of booking."],
    subsections: section.subsections.map((sub) => {
      if (sub.subtitle === "At least 24 hours before pickup") return { ...sub, content: [PROPOSED_ORIGINAL_24H] };
      if (sub.subtitle === "Less than 24 hours before pickup") return { ...sub, content: [PROPOSED_ORDINARY_LATE] };
      if (sub.subtitle === DEPOSIT_CASH_POLICY_TITLE) return { ...sub, content: [...sub.content, depositFlightException] };
      if (sub.subtitle === "Significant flight delays") return { subtitle: PROPOSED_FLIGHT_DISRUPTION_TITLE, content: PROPOSED_FLIGHT_LOSS_PARAGRAPHS };
      if (sub.subtitle === "Cancellations by us") return { ...sub, content: [PROPOSED_COMPANY_CANCEL] };
      return sub;
    }),
    footer: `${PROPOSED_RIGHTS} ${SPECIFIC_DATE_TRANSPORT_NOTE}`,
  };
});

export const PROPOSED_CANCELLATION_SECTIONS = CANCELLATION_POLICY_SECTIONS.map((section) => {
  if (section.title === "At least 24 hours before pickup") return { ...section, content: [PROPOSED_ORIGINAL_24H] };
  if (section.title === "Less than 24 hours before pickup") return { ...section, content: [PROPOSED_ORDINARY_LATE] };
  if (section.title === DEPOSIT_CASH_POLICY_TITLE) return { ...section, content: [...section.content, depositFlightException] };
  if (section.title === "Significant flight delays") return { title: PROPOSED_FLIGHT_DISRUPTION_TITLE, content: [...PROPOSED_FLIGHT_DISRUPTION_PARAGRAPHS.map((p) => p.replaceAll("Section 12", "this Cancellation Policy")), ...PROPOSED_FLIGHT_LOSS_PARAGRAPHS, "Non-airport pickups include 10 minutes complimentary waiting time."] };
  if (section.title === "Cancellation by My Airport Taxi NI") return { ...section, content: [PROPOSED_COMPANY_CANCEL] };
  if (section.title === "Your rights") return { ...section, content: [PROPOSED_RIGHTS, SPECIFIC_DATE_TRANSPORT_NOTE] };
  return section;
});
