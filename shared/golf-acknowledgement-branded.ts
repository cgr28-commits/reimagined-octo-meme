/**
 * Stage 1 (preview only, owner-approved 7 Dec 2026): the golf enquiry acknowledgement
 * in the central branded template. Wording is the owner-approved golf acknowledgement
 * (6 Dec 2026), unchanged. NOT wired to any live send.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { GOLF_ACKNOWLEDGEMENT_SUBJECT } from "./bespoke-quote-emails";
import type { BespokeQuoteRecord } from "./bespoke-quote";
import { formatUkDate } from "./uk-time";

function firstName(name: string): string {
  return (name ?? "").trim().split(/\s+/)[0] || "there";
}

export function buildGolfAcknowledgementBrandedEmail(record: BespokeQuoteRecord): RenderedBrandedEmail {
  const g = record.golf;
  const rows: Array<[string, string]> = [["Enquiry reference", record.reference]];
  if (g?.arrivalDate && g?.departureDate) {
    // Several-day trip: the trip dates and how many rounds are planned.
    rows.push(["Trip dates", `${formatUkDate(g.arrivalDate)} to ${formatUkDate(g.departureDate)}`]);
    if (g.rounds?.length) rows.push(["Rounds", String(g.rounds.length)]);
  } else {
    // One journey (or a few without trip dates): the journey date(s), not a rounds count.
    const dates = [...new Set((g?.journeys ?? []).map((j) => j.date).filter(Boolean))].sort();
    if (dates.length === 1) rows.push(["Journey date", formatUkDate(dates[0])]);
    else if (dates.length > 1) rows.push(["Journey dates", `${formatUkDate(dates[0])} to ${formatUkDate(dates[dates.length - 1])}`]);
  }
  return renderBrandedEmail({
    subject: GOLF_ACKNOWLEDGEMENT_SUBJECT,
    preheader: "Enquiry received — this is not a booking confirmation. We'll send your personalised quotation.",
    eyebrow: "Golf enquiry received",
    headline: `Thank you, ${firstName(record.customer.name)}`,
    status: { text: "Enquiry received · not a confirmed booking", tone: "info" },
    paragraphs: [
      "Thank you for choosing My Airport Taxi NI to help plan your golf transportation.",
      "We have received your enquiry and will personally review your itinerary, luggage requirements and vehicle availability before providing your personalised quotation.",
    ],
    summary: { title: "Your enquiry", rows },
    note: "No payment has been taken, and your booking is not confirmed at this stage.",
    // The template adds the standard "Kind regards, My Airport Taxi NI" sign-off.
    closingParagraphs: ["We look forward to helping you enjoy your golfing trip."],
  });
}
