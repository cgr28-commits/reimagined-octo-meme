import { BUSINESS_NAME } from "./business-email";
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { firstNameFromCustomerName, formatReturnOfferPercent } from "./return-offer";
import { formatUkDate, todayLondonDate } from "./uk-time";

export type ReturnOfferEmail = RenderedBrandedEmail;

/** The 5% loyalty offer email (owner wording, 21 Dec 2026), for any future airport transfer. */
export function buildReturnOfferEmail(input: {
  customerName: string;
  ctaUrl: string;
  expiresAt?: string;
}): ReturnOfferEmail {
  const saving = formatReturnOfferPercent();
  const until = input.expiresAt ? formatUkDate(todayLondonDate(new Date(input.expiresAt))) : "";
  return renderBrandedEmail({
    subject: `A little thank you: ${saving} off your next airport transfer`,
    eyebrow: "A little thank you",
    headline: `${saving} off your next airport transfer`,
    preheader: `Your exclusive ${saving} discount will be applied automatically.`,
    paragraphs: [
      `Hi ${firstNameFromCustomerName(input.customerName)},`,
      `Thank you for choosing ${BUSINESS_NAME}.`,
      `As a valued customer, we’re delighted to offer you an exclusive ${saving} discount on your next airport transfer.`,
      "Whether you’re returning home, flying through a different airport or planning your next trip, use your personalised link below to choose your pickup location, destination, date and time.",
      `Your exclusive ${saving} discount will be applied automatically.`,
    ],
    button: { label: `Claim my ${saving} discount`, url: input.ctaUrl },
    showPaymentBadges: true,
    closingParagraphs: [
      `Your offer is personal to you and can be used once${until ? `, until ${until}` : " within 12 months"}. It can’t be combined with other discounts.`,
      "We look forward to welcoming you again!",
    ],
  });
}
