/**
 * Migration Stage 1 (owner-approved 7 Dec 2026): the Business Class and Event request
 * acknowledgements in the central branded template. Wording, subject and journey details are
 * the existing acknowledgement's (shared/bespoke-quote-emails.ts), unchanged; the branded
 * template supplies the approved footer (website + WhatsApp @belfasttaxi, no phone numbers).
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { journeyLines } from "./bespoke-quote-emails";
import { BESPOKE_QUOTE_CATEGORY_LABELS, type BespokeQuoteRecord } from "./bespoke-quote";
import { eventEmailJourneys, isEventEmailRecord } from "./event-emails-branded";

/** Rows the journeys block shows instead, for Concerts & Events requests. */
const ROUTE_ROWS = new Set(["Pickup", "Destination", "Date and time", "Return"]);

function firstName(name: string): string {
  return (name ?? "").trim().split(/\s+/)[0] || "there";
}

/** Email Centre type for this request's acknowledgement (golf has its own). */
export function bespokeAckType(record: BespokeQuoteRecord): "business_class_ack" | "event_ack" | null {
  if (record.golf) return null;
  if (record.category === "business_class") return "business_class_ack";
  if (record.category === "event") return "event_ack";
  return null;
}

/** Customer-facing names (owner, 7 Dec 2026: Events are "Concerts & Events"; proper nouns keep capitals). */
function serviceName(record: BespokeQuoteRecord): string {
  return record.category === "event" ? "Concerts & Events transfer" : record.category === "business_class" ? "Business Class transfer" : BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
}

export function buildBespokeAcknowledgementBrandedEmail(record: BespokeQuoteRecord): RenderedBrandedEmail {
  const kind = serviceName(record);
  const groupNote = record.journey.groupVehicleRequested
    ? "Group and 7-seater vehicles are subject to vehicle and driver availability."
    : "";
  return renderBrandedEmail({
    subject: `We've received your ${kind} request — ${record.reference}`,
    preheader: "Quotation request received — this is not a confirmed booking. We'll send your personalised quotation.",
    eyebrow: `${kind.replace(/ transfer$/, "")} request received`,
    headline: `Thank you, ${firstName(record.customer.name)}`,
    status: { text: "Quotation request · not a confirmed booking", tone: "info" },
    paragraphs: [
      `Thank you — we've received your ${kind} request.`,
      "This is a quotation request, not a confirmed booking. We'll check availability and send you a personalised quotation.",
      ...(groupNote ? [groupNote] : []),
    ],
    // Concerts & Events (owner, 8 Dec 2026): every journey with its own start, end, date and time —
    // a return from somewhere other than the venue, or a collection after midnight, is shown as asked.
    ...(isEventEmailRecord(record)
      ? (() => {
          const journeys = eventEmailJourneys(record);
          return {
            journeys: { title: journeys.length > 1 ? "Your journeys" : "Your journey", items: journeys },
            summary: { title: "Your request", rows: [["Reference", record.reference] as [string, string], ...journeyLines(record).filter(([k]) => !ROUTE_ROWS.has(k))] },
          };
        })()
      : { summary: { title: "Your request", rows: [["Reference", record.reference], ...journeyLines(record)] } }),
  });
}
