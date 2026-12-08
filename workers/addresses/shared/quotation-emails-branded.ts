/**
 * Email migration Stage 2, group 2 part 2 (owner order, 8 Dec 2026): the Business Class and Golf
 * QUOTATION and QUOTATION EXPIRED emails in the central branded template (Email Centre).
 *
 * Subjects, prices, validity dates, references, itinerary lines, payment wording and the
 * quotation link are the existing emails' (shared/bespoke-quote-emails.ts), unchanged. The
 * template supplies the approved header and footer (website and WhatsApp @belfasttaxi, no
 * telephone numbers). Golf online card payments stay off: these emails never mention card
 * payment; payment arrangements are on the quotation page exactly as today.
 *
 * New Email Centre types, used only once the owner adds them to EMAIL_CENTRE_LIVE_TYPES; until
 * then the existing emails are sent by the existing sender, unchanged. Concerts & Events use
 * shared/event-emails-branded.ts, never these builders.
 */
import { renderBrandedEmail, type BrandedEmailJourney, type RenderedBrandedEmail } from "./branded-email-template";
import { BESPOKE_QUOTE_CATEGORY_LABELS, BUSINESS_CLASS_REQUEST_SERVICE_LABELS, type BespokeQuoteRecord } from "./bespoke-quote";
import { formatGolfDate, GOLF_REQUEST_TYPE_LABELS, golfPartyLine } from "./golf-enquiry";
import { formatUkDate, formatUkInstant } from "./uk-time";

export const GOLF_QUOTATION_EMAIL_TYPE = "golf_quotation";
export const BUSINESS_CLASS_QUOTATION_EMAIL_TYPE = "business_class_quotation";
export const GOLF_QUOTATION_EXPIRED_EMAIL_TYPE = "golf_quotation_expired";
export const BUSINESS_CLASS_QUOTATION_EXPIRED_EMAIL_TYPE = "business_class_quotation_expired";

const first = (name: string) => (name ?? "").trim().split(/\s+/).filter(Boolean)[0] || "there";
const gbp = (amount: number) => `£${amount.toFixed(2)}`;

/** Which product a record is, for these builders: golf, Business Class, or neither. */
export function quotationProduct(record: Pick<BespokeQuoteRecord, "category" | "golf">): "golf" | "business_class" | null {
  if (record.golf) return "golf";
  if (record.category === "business_class") return "business_class";
  return null;
}

/** Golf: every journey of the itinerary, in order (the existing email's journey lines). */
function golfJourneys(record: BespokeQuoteRecord): BrandedEmailJourney[] {
  return record.golf!.journeys.map((j) => {
    // The template numbers the journeys itself ("Journey 1 · …").
    const detail = [j.flightNumber ? `flight ${j.flightNumber}` : "", j.note ?? ""].filter(Boolean).join(" · ");
    return { when: `${formatGolfDate(j.date)}${j.time ? ` at ${j.time}` : ""}`, from: j.pickup, to: j.destination, ...(detail ? { detail } : {}) };
  });
}

/** Business Class: the requested journey as the customer entered it (return shown as its date and time, as today). */
function businessClassJourney(record: BespokeQuoteRecord): BrandedEmailJourney[] {
  const j = record.journey;
  return [{ when: `${formatUkDate(j.date)} at ${j.time}`, from: j.pickupAddress, to: j.destinationAddress }];
}

function serviceRow(record: BespokeQuoteRecord): [string, string] {
  if (record.golf) return ["Service", `Golf transfers — ${GOLF_REQUEST_TYPE_LABELS[record.golf.requestType].toLowerCase()}`];
  return ["Service", record.serviceType ? BUSINESS_CLASS_REQUEST_SERVICE_LABELS[record.serviceType] : "Business Class transfer"];
}

/** The existing email's other itinerary lines (everything except the route itself). */
function detailRows(record: BespokeQuoteRecord): Array<[string, string]> {
  const rows: Array<[string, string]> = [serviceRow(record)];
  if (record.golf) {
    rows.push(["Party", golfPartyLine(record.golf.party)]);
    if (record.golf.vehiclePreference === "business_class") rows.push(["Vehicle", "Business Class requested — subject to availability"]);
    return rows;
  }
  const j = record.journey;
  if (j.returnJourney && j.returnDate && j.returnTime) rows.push(["Return", `${formatUkDate(j.returnDate)} at ${j.returnTime}`]);
  if (j.additionalStops.length > 0) rows.push(["Additional stops", j.additionalStops.join("; ")]);
  rows.push(["Passengers", String(j.passengers)]);
  if (j.groupVehicleRequested) rows.push(["Group vehicle", "Requested — subject to vehicle and driver availability"]);
  if (j.flightNumber) rows.push(["Flight", j.flightNumber]);
  return rows;
}

export function buildQuotationBrandedEmail(record: BespokeQuoteRecord, quoteUrl: string): RenderedBrandedEmail {
  const product = quotationProduct(record);
  if (!product) throw new Error("Not a Golf or Business Class quotation");
  if (!record.quote) throw new Error("No quotation on record");
  const amount = gbp(record.quote.amountGbp);
  const expires = formatUkInstant(record.quote.expiresAt);
  const journeys = product === "golf" ? golfJourneys(record) : businessClassJourney(record);
  const message = record.quote.customerMessage?.trim();
  return renderBrandedEmail({
    subject: `Your quotation ${amount} — ${record.reference}`,
    preheader: `Your personalised quotation ${amount}. Your booking is only confirmed once payment has been completed.`,
    eyebrow: product === "golf" ? "Your golf transfer quotation" : "Your Business Class quotation",
    headline: `Hi ${first(record.customer.name)}`,
    status: { text: "Quotation · confirmed once paid", tone: "warn" },
    paragraphs: [
      `Thank you for your request. We can offer this journey for ${amount}.`,
      ...(message ? [message] : []),
      `This quotation is valid until ${expires}.`,
    ],
    journeys: { title: journeys.length > 1 ? "Your journeys" : "Your journey", items: journeys },
    summary: { title: "Your request", rows: [...detailRows(record), ["Quoted price", amount], ["Reference", record.reference]] },
    note: `Your booking is only confirmed once payment has been completed and we have confirmed it.${
      record.journey.groupVehicleRequested ? " Group and 7-seater vehicles remain subject to availability until confirmed." : ""
    }`,
    button: { label: "View your quotation", url: quoteUrl },
    closingParagraphs: ["Please keep this link private — it is personal to your request."],
  });
}

/** The existing expiry email's service wording ("for <service> on <date>"). */
function expiredServiceLine(record: BespokeQuoteRecord): string {
  if (record.serviceType) return BUSINESS_CLASS_REQUEST_SERVICE_LABELS[record.serviceType];
  return BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
}

export function buildQuotationExpiredBrandedEmail(record: BespokeQuoteRecord): RenderedBrandedEmail {
  if (!quotationProduct(record)) throw new Error("Not a Golf or Business Class quotation");
  return renderBrandedEmail({
    subject: `Your quotation has expired — ${record.reference}`,
    preheader: "This quotation can no longer be paid. Reply if you would still like to travel.",
    eyebrow: "Quotation expired",
    headline: `Hi ${first(record.customer.name)}`,
    status: { text: "Expired · can no longer be paid", tone: "stop" },
    paragraphs: [
      `Your quotation for ${expiredServiceLine(record)} on ${formatUkDate(record.journey.date)} has now expired, so it can no longer be paid.`,
      "If you would still like to travel, just reply to this email or contact us and we'll check availability again.",
    ],
    summary: { title: "Your request", rows: [["Reference", record.reference]] },
  });
}
