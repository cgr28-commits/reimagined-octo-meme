import { BUSINESS_NAME } from "./business-email";
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import {
  firstNameFromCustomerName,
  formatReturnOfferPercent,
  type ReturnOfferDirection,
} from "./return-offer";

export type ReturnOfferEmail = RenderedBrandedEmail;

export function buildReturnOfferEmail(input: {
  direction: ReturnOfferDirection;
  customerName: string;
  airportName: string;
  ctaUrl: string;
}): ReturnOfferEmail {
  const first = firstNameFromCustomerName(input.customerName);
  const airport = input.airportName.trim() || "the airport";
  const saving = formatReturnOfferPercent();
  const visitor = input.direction === "airport_to_local";
  const subject = visitor
    ? `Need a transfer back to the airport? Save ${saving}`
    : `Need your journey home? Save ${saving} on your return`;

  return renderBrandedEmail({
    subject,
    eyebrow: visitor ? "Return airport transfer" : "Return journey offer",
    headline: subject,
    preheader: `Your ${saving} return saving will be applied automatically.`,
    paragraphs: [
      `Hi ${first},`,
      visitor
        ? "We hope you’re enjoying your stay."
        : `Thanks for booking your journey to ${airport} with ${BUSINESS_NAME}.`,
      visitor
        ? `If you haven’t arranged your journey back to ${airport} yet, you can book your airport transfer with ${BUSINESS_NAME} and save ${saving}.`
        : `If you haven’t arranged your journey home yet, you can book your return airport transfer with us and save ${saving}.`,
      "Use the button below and we’ll reverse your original journey for you.",
      visitor
        ? "You can change the pickup date, time or location before booking."
        : "You can change the date, time or locations before booking.",
    ],
    button: {
      label: visitor ? `Book My Airport Return & Save ${saving}` : `Book My Return & Save ${saving}`,
      url: input.ctaUrl,
    },
    showPaymentBadges: true,
    closingParagraphs: [`Your ${saving} return saving will be applied automatically.`],
  });
}
