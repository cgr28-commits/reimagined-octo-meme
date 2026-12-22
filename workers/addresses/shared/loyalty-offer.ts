/**
 * Customer Loyalty Discount (owner, 21 Dec 2026): the personalised 5% offer sent after a booking.
 *
 * It replaces the old "reverse your original journey" return offer. The customer picks any pickup,
 * destination, date, time, passengers and luggage; the 5% applies to any ONE airport transfer. Each
 * offer is personal, used once, and lasts 12 months from the day it was issued. Links already sent
 * keep working under the same rules.
 *
 * The storage keys, the /book?returnOffer= link and the *ReturnOffer* names are kept on purpose, so
 * every link and booking record made before this change still resolves.
 *
 * Not the same thing as the standard 5% discount for booking outbound and return together
 * (shared/return-journey-discount.ts), which is separate and unchanged. The two never combine.
 */

export const LOYALTY_OFFER_VALIDITY_MONTHS = 12;

/** 12 calendar months after the offer was issued. */
export function loyaltyOfferExpiry(issuedAt: Date | string, months = LOYALTY_OFFER_VALIDITY_MONTHS): string {
  const d = new Date(issuedAt);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString();
}

/** The owner's wording (21 Dec 2026). Change it only with his approval. */
export function buildLoyaltyOfferWhatsAppMessage(offerUrl: string): string {
  return [
    "🎁 A little thank you – 5% OFF your next airport transfer!",
    "Thank you for choosing My Airport Taxi NI.",
    "As a valued customer, we’re delighted to offer you an exclusive 5% discount on your next airport transfer.",
    "Whether you’re returning home, flying through a different airport or planning your next trip, simply use your personalised link below to choose your pickup location, destination, date and time.",
    "Your exclusive 5% discount will be applied automatically.",
    "👇 Claim your exclusive 5% discount",
    offerUrl,
    "We look forward to welcoming you again!",
    "My Airport Taxi NI",
  ].join("\n\n");
}

export type LoyaltyOfferProblem =
  | "invalid_token"
  | "redeemed"
  | "expired"
  | "not_available"
  | "not_airport_transfer"
  | "return_booking"
  | "not_combinable"
  | "in_use"
  | "unavailable";

/** Customer wording when the 5% cannot be used. Nothing has been charged in any of these cases. */
export function loyaltyOfferProblemMessage(reason: string): string {
  switch (reason) {
    case "redeemed":
      return "This 5% offer has already been used. Each offer can be used once.";
    case "expired":
      return "This 5% offer has expired. Offers last 12 months from the day they are sent.";
    case "not_airport_transfer":
      return "Your 5% offer is for airport transfers. Please choose an airport as your pickup or destination.";
    case "return_booking":
      return "Your 5% offer is for one journey. Return journeys booked together have their own 5% discount on our website.";
    case "not_combinable":
      return "Your 5% offer can't be combined with another discount. Please refresh your quote and try again.";
    case "in_use":
      return "Your 5% offer is already being used for another booking. Please finish that booking, or contact us and we will help.";
    case "unavailable":
      return "We couldn't check your 5% offer just now, so nothing has been charged. Please try again in a moment.";
    default:
      return "This offer link is invalid or no longer available.";
  }
}
