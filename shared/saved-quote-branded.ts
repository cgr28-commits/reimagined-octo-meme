/**
 * Email migration Stage 2, group 1 (owner order, 7 Dec 2026): the "Quote saved" email in the
 * central branded template. Subject, wording, price, held-price / validity terms, quote reference
 * and the booking / saved-quote links are the existing email's (shared/saved-quote-emails.ts),
 * unchanged; the template supplies the approved header and footer (website + WhatsApp
 * @belfasttaxi, no phone numbers). The quote is clearly not a booking.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { BUSINESS_WEBSITE } from "./business-email";
import type { FareComparisonEmailBox } from "./fare-comparison-card";
import { buildSavedQuoteCustomerUrl, firstNameFromCustomerName, formatSavedQuoteExpiryLabel, SAVED_QUOTE_ADD_SCHEDULE_COPY, type SavedQuotePromotionalOffer, type SavedQuoteRecord } from "./saved-quote";
import { formatOfferPence, promotionalOfferScope, promotionalOfferUntilLabel } from "./promotional-offer";
import { journeyScheduleLabel, offerCta, offerPrice, quoteDetails, savedQuoteOffer } from "./saved-quote-emails";

export const SAVED_QUOTE_EMAIL_TYPE = "quote_saved";

export function buildSavedQuoteInitialBrandedEmail(
  record: SavedQuoteRecord,
  options?: {
    origin?: string;
    businessName?: string;
    now?: Date;
    /** The festive-date fare explanation (shared/fare-explanation.ts), under the Book now button. Omitted: the email is as before. */
    fareExplanation?: FareComparisonEmailBox | null;
  },
): RenderedBrandedEmail {
  const businessName = options?.businessName ?? "My Airport Taxi NI";
  const origin = options?.origin ?? BUSINESS_WEBSITE;
  const offer = savedQuoteOffer(record, origin, options?.now ?? new Date());
  const cta = offerCta(offer, "Return to My Quote");
  const first = firstNameFromCustomerName(record.customerName);
  const expiry = formatSavedQuoteExpiryLabel(record.expiresAt);
  const price = offerPrice(record, offer);
  const days = Math.round((Date.parse(record.expiresAt) - Date.parse(record.createdAt)) / 86400000);
  const j = record.journey;

  const priceIntro = offer.kind === "held" ? "Your fixed price for this journey is:" : "Your airport transfer quote is:";
  const terms =
    offer.kind === "held"
      ? `Your price of ${offer.held.amountLabel} is held until ${offer.heldUntilLabel}. No obligation to book. No marketing subscription or follow-up messages.`
      : offer.kind === "add-schedule"
        ? `${SAVED_QUOTE_ADD_SCHEDULE_COPY} Your quote can be retrieved for ${days} days. No marketing subscription or follow-up messages.`
        : `Your quote can be retrieved for ${days} days. The fare will be recalculated before booking and may change. No marketing subscription or follow-up messages.`;
  const ctaIntro =
    offer.kind === "held"
      ? "To book at this price and pay securely, use the link below:"
      : offer.kind === "add-schedule"
        ? "To add your date and time and book, use the link below:"
        : "To complete your booking and pay securely, use the link below:";

  return renderBrandedEmail({
    subject: "Your Airport Transfer Quote — My Airport Taxi NI",
    preheader: `Your quote ${record.reference} is saved — your journey has not yet been booked.`,
    eyebrow: "Saved quote",
    headline: `Hi ${first}, your quote is saved`,
    status: { text: "Quote saved · not yet booked", tone: "info" },
    paragraphs: [`Thanks for requesting a quote from ${businessName}.`, `${priceIntro} ${price}`],
    journeys: {
      title: "Your journey",
      items: [
        { when: journeyScheduleLabel(j.tripDate, j.tripTime), from: j.pickupLabel, to: j.dropoffLabel },
        ...(j.returnJourney
          ? [{ when: journeyScheduleLabel(j.returnDate, j.returnTime), from: j.dropoffLabel, to: j.pickupLabel, detail: "Return" }]
          : []),
      ],
    },
    summary: {
      title: "Your quote",
      rows: [
        ["Price", price],
        ["Quote reference", record.reference],
        offer.kind === "held" ? ["Price held until", offer.heldUntilLabel] : ["Valid until", expiry],
        ...quoteDetails(record)
          .split("\n")
          .flatMap((line) => line.split(" · "))
          .map((line): [string, string] => {
            const i = line.indexOf(": ");
            return i > 0 ? [line.slice(0, i), line.slice(i + 2)] : ["Journey type", line];
          }),
      ],
    },
    note: `Your journey has not yet been booked. ${terms} ${ctaIntro}`,
    button: { label: cta.label, url: cta.url },
    ...(offer.kind === "held" && options?.fareExplanation ? { fareComparison: options.fareExplanation } : {}),
    ...(offer.kind === "held" ? { secondaryLink: { label: "View or change your quote (a changed journey is priced again)", url: offer.savedUrl } } : {}),
    showPaymentBadges: true,
  });
}

/**
 * The same email when the customer asked for their quote with the 10% offer (#1407): one journey, the
 * original price, the saving, the new price and the exact time it ends, with one Book now button.
 */
export function buildSavedQuoteOfferBrandedEmail(
  record: SavedQuoteRecord,
  offer: SavedQuotePromotionalOffer,
  options: { origin?: string; now?: Date } = {},
): RenderedBrandedEmail {
  const j = record.journey;
  const until = promotionalOfferUntilLabel(offer.expiresAt, options.now ?? new Date());
  const price = formatOfferPence(offer.totalPence), original = formatOfferPence(offer.originalPence), saving = formatOfferPence(offer.savingPence);
  return renderBrandedEmail({
    subject: `Your quote with ${offer.percent}% off: My Airport Taxi NI`,
    preheader: `Offer valid until ${until} (UK time). Your journey has not yet been booked.`,
    eyebrow: "Your quote",
    headline: `Your price with ${offer.percent}% off is ${price}`,
    status: { text: `Offer valid until ${until} (UK time)`, tone: "warn" },
    paragraphs: ["Here is the quote you asked us to send. It is a fixed price for the journey below, and it is not booked yet."],
    journeys: {
      title: "Your journey",
      items: [{ when: journeyScheduleLabel(j.tripDate, j.tripTime), from: j.pickupLabel, to: j.dropoffLabel }],
    },
    summary: {
      title: "Your price",
      rows: [
        ["Original fixed price", original],
        ["You save", saving],
        ["Your price", price],
        ["Offer valid until", `${until} (UK time)`],
        ["Vehicle", j.vehicle],
        ["Passengers", String(j.passengers)],
        ["Large bags", String(j.suitcases)],
        ["Quote reference", record.reference],
      ],
    },
    note:
      `${promotionalOfferScope(offer)} The offer is for this journey, date and time, and for the email address it was sent to. ` +
      `When it ends you can still book at the full fixed price. We only use your details to send this quote: no marketing or follow-up messages.`,
    button: { label: `Book now at ${price}`, url: offer.bookingUrl },
    secondaryLink: { label: "View your saved quote", url: `${buildSavedQuoteCustomerUrl(record.token, options.origin ?? BUSINESS_WEBSITE)}&edit=1` },
    showPaymentBadges: true,
  });
}
