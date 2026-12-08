/**
 * Email migration Stage 2, group 3 (owner order, 8 Dec 2026): the saved-quote reminders and the
 * quote follow-up in the central branded template (Email Centre).
 *
 *  - quote_reminder_first  "Your My Airport Taxi NI quote is still available"
 *  - quote_reminder_final  "Your airport transfer quote expires soon"
 *  - quote_followup        "Your transfer quote is waiting — My Airport Taxi NI"
 *
 * Subjects, wording, prices, held-price / validity terms, references and every link are the
 * existing emails' (shared/saved-quote-emails.ts, workers/addresses/src/quote-contact-followup.ts),
 * unchanged, except that the approved template carries no telephone number: the follow-up's
 * "Any questions?" line keeps reply-by-email and WhatsApp @belfasttaxi. The quote is never shown
 * as a booking. Used only once the owner adds a type to EMAIL_CENTRE_LIVE_TYPES; until then the
 * existing senders run exactly as before.
 */
import { renderBrandedEmail, type BrandedEmailJourney, type RenderedBrandedEmail } from "./branded-email-template";
import { BUSINESS_WEBSITE } from "./business-email";
import { firstNameFromCustomerName, formatSavedQuoteExpiryLabel, SAVED_QUOTE_ADD_SCHEDULE_COPY, type SavedQuoteRecord } from "./saved-quote";
import { journeyScheduleLabel, offerCta, offerPrice, quoteDetails, savedQuoteOffer } from "./saved-quote-emails";
import { formatUkDateTime } from "./uk-time";

export const QUOTE_REMINDER_FIRST_EMAIL_TYPE = "quote_reminder_first";
export const QUOTE_REMINDER_FINAL_EMAIL_TYPE = "quote_reminder_final";
export const QUOTE_FOLLOWUP_EMAIL_TYPE = "quote_followup";

function savedJourneys(record: SavedQuoteRecord): BrandedEmailJourney[] {
  const j = record.journey;
  return [
    { when: journeyScheduleLabel(j.tripDate, j.tripTime), from: j.pickupLabel, to: j.dropoffLabel },
    ...(j.returnJourney ? [{ when: journeyScheduleLabel(j.returnDate, j.returnTime), from: j.dropoffLabel, to: j.pickupLabel, detail: "Return" }] : []),
  ];
}

function detailRows(record: SavedQuoteRecord): Array<[string, string]> {
  return quoteDetails(record)
    .split("\n")
    .flatMap((line) => line.split(" · "))
    .filter((line) => line.trim())
    .map((line): [string, string] => {
      const i = line.indexOf(": ");
      return i > 0 ? [line.slice(0, i), line.slice(i + 2)] : ["Journey type", line];
    });
}

function reminder(record: SavedQuoteRecord, stage: "first" | "final", options?: { origin?: string; businessName?: string; now?: Date }): RenderedBrandedEmail {
  const businessName = options?.businessName ?? "My Airport Taxi NI";
  const origin = options?.origin ?? BUSINESS_WEBSITE;
  const offer = savedQuoteOffer(record, origin, options?.now ?? new Date());
  const cta = offerCta(offer, "Book This Journey");
  const first = firstNameFromCustomerName(record.customerName);
  const expiry = formatSavedQuoteExpiryLabel(record.expiresAt);
  const price = offerPrice(record, offer);
  const held = offer.kind === "held" ? `Your price of ${offer.held.amountLabel} is held until ${offer.heldUntilLabel}.` : "";
  const status =
    stage === "first"
      ? offer.kind === "held"
        ? held
        : offer.kind === "add-schedule"
          ? `Your quote is saved until ${expiry}. ${SAVED_QUOTE_ADD_SCHEDULE_COPY}`
          : `Your quote is saved until ${expiry}.`
      : offer.kind === "held"
        ? held
        : offer.kind === "add-schedule"
          ? `Your saved quote expires on ${expiry}. ${SAVED_QUOTE_ADD_SCHEDULE_COPY}`
          : `Your saved quote expires on ${expiry}.`;
  const priceLabel = stage === "first" ? (offer.kind === "held" ? "Your fixed price" : "Your quote") : offer.kind === "held" ? "Fixed price" : "Quote";
  return renderBrandedEmail({
    subject: stage === "first" ? "Your My Airport Taxi NI quote is still available" : "Your airport transfer quote expires soon",
    preheader:
      stage === "first"
        ? `Your quote ${record.reference} is still available — your journey is not booked yet.`
        : `Your quote ${record.reference} expires soon — your journey is not booked yet.`,
    eyebrow: stage === "first" ? "Quote reminder" : "Quote expires soon",
    headline: stage === "first" ? `Hi ${first}, your quote is still available` : `Hi ${first}, your quote expires soon`,
    status: { text: "Quote saved · not yet booked", tone: stage === "first" ? "info" : "warn" },
    paragraphs: [
      stage === "first" ? "Just a reminder that your airport transfer quote is still available." : `Your ${businessName} quote will expire soon.`,
      `${priceLabel}: ${price}`,
    ],
    journeys: { title: "Your journey", items: savedJourneys(record) },
    summary: {
      title: "Your quote",
      rows: [
        [priceLabel, price],
        ["Quote reference", record.reference],
        offer.kind === "held" ? ["Price held until", offer.heldUntilLabel] : [stage === "first" ? "Saved until" : "Expires on", expiry],
        ...detailRows(record),
      ],
    },
    note: `${status} ${
      stage === "first" ? "Your journey is not booked until payment has been completed." : "After the quote expires, a new quote will be required."
    } ${stage === "first" ? "If you’d like to secure your journey, you can continue below:" : "If you still need the transfer, you can complete your booking below:"}`,
    button: { label: cta.label, url: cta.url },
    ...(offer.kind === "held"
      ? { secondaryLink: { label: "View or change your quote (a changed journey is priced again)", url: offer.savedUrl } }
      : {}),
    showPaymentBadges: true,
  });
}

export function buildSavedQuoteFirstReminderBrandedEmail(record: SavedQuoteRecord, options?: { origin?: string; businessName?: string; now?: Date }): RenderedBrandedEmail {
  return reminder(record, "first", options);
}

export function buildSavedQuoteFinalReminderBrandedEmail(record: SavedQuoteRecord, options?: { origin?: string; businessName?: string; now?: Date }): RenderedBrandedEmail {
  return reminder(record, "final", options);
}

/** "Your transfer quote is waiting" (customers who added contact details but never reached payment). */
export function buildQuoteFollowUpBrandedEmail(input: {
  name: string;
  journey: { pickupLabel: string; dropoffLabel: string; tripDate?: string; tripTime?: string; estimatedPrice?: string };
  url: string;
  priceLabel?: string;
  /** Every follow-up carries a one-click unsubscribe link (owner decision, 8 Dec 2026). */
  unsubscribeUrl?: string;
}): RenderedBrandedEmail {
  const j = input.journey;
  const first = input.name.split(/\s+/)[0] || "there";
  const pickup = j.tripDate && j.tripTime ? formatUkDateTime(j.tripDate, j.tripTime) : "date to be chosen";
  const priceLabel = input.priceLabel || j.estimatedPrice;
  const priceLine = priceLabel ? `Your fixed price of ${priceLabel} is ready to book.` : "Your fixed price is ready to book.";
  return renderBrandedEmail({
    subject: "Your transfer quote is waiting — My Airport Taxi NI",
    preheader: "Your journey isn't booked yet — here are the details in case you'd like to go ahead.",
    eyebrow: "Your quote",
    headline: `Hi ${first}, your quote is waiting`,
    status: { text: "Quote · not yet booked", tone: "info" },
    paragraphs: ["Thanks for getting a quote from My Airport Taxi NI. Your journey isn't booked yet, so here are the details in case you'd like to go ahead."],
    journeys: { title: "Your journey", items: [{ when: pickup, from: j.pickupLabel, to: j.dropoffLabel }] },
    ...(priceLabel ? { summary: { title: "Your quote", rows: [["Fixed price", priceLabel]] } } : {}),
    note: priceLine,
    button: { label: "Book my transfer", url: input.url },
    showPaymentBadges: true,
    closingParagraphs: [
      "Fixed price, a pre-booked local driver and free cancellation up to 24 hours before pickup.",
      "Any questions? Just reply to this email, or WhatsApp us at @belfasttaxi.",
      ...(input.unsubscribeUrl ? ["You're receiving this because you asked us for a quote. Don't want these emails? You can unsubscribe at any time using the link below."] : []),
    ],
    ...(input.unsubscribeUrl ? { unsubscribeUrl: input.unsubscribeUrl } : {}),
  });
}
