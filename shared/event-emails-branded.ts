/**
 * Concerts & Events quotation and booking confirmation in the central branded template
 * (Email Centre), showing the FULL route of every journey: where each journey starts and ends,
 * its own date and time, and a plain note when a collection is after midnight.
 *
 * Why these live here and not in shared/bespoke-quote-emails.ts: the existing senders and
 * templates are frozen while the email migration runs (scripts/check-email-foundations.ts), and
 * that guard is not bypassed. These are two NEW Email Centre types. They are used only when the
 * owner switches the type on (EMAIL_CENTRE_LIVE_TYPES); until then the existing quotation and
 * confirmation emails are sent exactly as before, by the existing sender.
 *
 * Subjects, price, validity, references and the quotation link are the existing emails'.
 * The branded template supplies the approved header and footer (website and WhatsApp
 * @belfasttaxi, no telephone numbers). Golf and Business Class never use these builders.
 */
import { RACE_DAY_WAITING_PARAGRAPHS, RACE_DAY_WAITING_TITLE } from "./race-day-waiting";
import { renderBrandedEmail, type BrandedEmailJourney, type RenderedBrandedEmail } from "./branded-email-template";
import type { BespokeQuoteRecord } from "./bespoke-quote";
import { eventJourneyAfterMidnightNote, eventJourneyWhen, eventJourneysOf } from "./event-journeys";
import { formatUkDate, formatUkInstant } from "./uk-time";

export const EVENT_QUOTATION_EMAIL_TYPE = "event_quotation";
export const EVENT_CONFIRMATION_EMAIL_TYPE = "event_confirmation";

const first = (name: string) => (name ?? "").trim().split(/\s+/).filter(Boolean)[0] || "there";
const gbp = (amount: number) => `£${amount.toFixed(2)}`;

/** These builders are for Concerts & Events requests only. */
export function isEventEmailRecord(record: Pick<BespokeQuoteRecord, "category" | "golf">): boolean {
  return record.category === "event" && !record.golf;
}

/** One block per journey: when, from → to, and what the journey is. */
export function eventEmailJourneys(record: BespokeQuoteRecord): BrandedEmailJourney[] {
  return eventJourneysOf(record).map((journey) => {
    const note = eventJourneyAfterMidnightNote(journey);
    return {
      when: eventJourneyWhen(journey),
      from: journey.pickup,
      to: journey.destination,
      detail: note ? `${journey.label} · ${note}` : journey.label,
    };
  });
}

function eventLine(record: BespokeQuoteRecord): string {
  return record.event ? `${record.event.title}, ${record.event.venue} (${formatUkDate(record.event.date)})` : "Concerts & Events transfer";
}

function sharedRows(record: BespokeQuoteRecord): Array<[string, string]> {
  const j = record.journey;
  const rows: Array<[string, string]> = [["Event", eventLine(record)]];
  if (j.additionalStops.length > 0) rows.push(["Additional stops", j.additionalStops.join("; ")]);
  rows.push(["Passengers", String(j.passengers)]);
  if (j.groupVehicleRequested) rows.push(["Group vehicle", "Requested — subject to vehicle and driver availability"]);
  if (j.flightNumber) rows.push(["Flight", j.flightNumber]);
  return rows;
}

/** Only for a booking whose customer was shown the policy before paying (shared/race-day-waiting.ts). */
const waitingSection = (record: BespokeQuoteRecord) =>
  record.waitingPolicy ? { sections: [{ title: RACE_DAY_WAITING_TITLE, paragraphs: [...RACE_DAY_WAITING_PARAGRAPHS] }] } : {};

export function buildEventQuotationBrandedEmail(record: BespokeQuoteRecord, quoteUrl: string): RenderedBrandedEmail {
  if (!isEventEmailRecord(record)) throw new Error("Not a Concerts & Events quotation");
  if (!record.quote) throw new Error("No quotation on record");
  const amount = gbp(record.quote.amountGbp);
  const expires = formatUkInstant(record.quote.expiresAt);
  const journeys = eventEmailJourneys(record);
  const both = journeys.length > 1;
  const message = record.quote.customerMessage?.trim();
  return renderBrandedEmail({
    subject: `Your quotation ${amount} — ${record.reference}`,
    preheader: `Your personalised quotation ${amount}. Your booking is only confirmed once payment has been completed.`,
    eyebrow: "Your personalised quotation",
    headline: `Hi ${first(record.customer.name)}`,
    status: { text: "Quotation · confirmed once paid", tone: "warn" },
    paragraphs: [
      both
        ? `Thank you for your request. We can offer both journeys for ${amount} in total. One payment covers both.`
        : `Thank you for your request. We can offer this journey for ${amount}.`,
      // The owner's blank lines start a new paragraph, as he typed them (18 Dec 2026).
      ...(message ? message.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean) : []),
      `This quotation is valid until ${expires}.`,
    ],
    journeys: { title: both ? "Your journeys" : "Your journey", items: journeys },
    summary: { title: "Your request", rows: [...sharedRows(record), ["Quoted price", both ? `${amount} for both journeys` : amount], ["Reference", record.reference]] },
    ...waitingSection(record),
    note: `Your booking is only confirmed once payment has been completed and we have confirmed it.${
      record.journey.groupVehicleRequested ? " Group and 7-seater vehicles remain subject to availability until confirmed." : ""
    }`,
    button: { label: "View your quotation", url: quoteUrl },
    closingParagraphs: ["Please keep this link private — it is personal to your request."],
  });
}

export function buildEventBookingConfirmationBrandedEmail(
  record: BespokeQuoteRecord,
  details: { bookingReference: string; amountPaidGbp: number },
): RenderedBrandedEmail {
  if (!isEventEmailRecord(record)) throw new Error("Not a Concerts & Events booking");
  const amount = gbp(details.amountPaidGbp);
  const journeys = eventEmailJourneys(record);
  const both = journeys.length > 1;
  return renderBrandedEmail({
    subject: `Booking confirmed — ${details.bookingReference}`,
    preheader: `Payment received — your booking ${details.bookingReference} is confirmed.`,
    eyebrow: "Booking confirmed",
    headline: `Thank you, ${first(record.customer.name)}`,
    status: { text: "Confirmed · paid in full", tone: "ok" },
    paragraphs: [
      `Thank you — your payment of ${amount} has been received and your booking is confirmed.`,
      both ? "We'll send your driver's details closer to each pickup time." : "We'll send your driver's details closer to the pickup time.",
    ],
    journeys: { title: both ? "Your journeys" : "Your journey", items: journeys },
    summary: {
      title: "Your booking",
      rows: [["Booking reference", details.bookingReference], ...sharedRows(record), ["Quotation reference", record.reference]],
    },
    payment: { title: "Payment", rows: [["Amount paid", both ? `${amount} — paid in full for both journeys` : `${amount} — paid in full`]] },
    ...waitingSection(record),
    closingParagraphs: ["Need to change something? Reply to this email and quote your booking reference."],
  });
}
