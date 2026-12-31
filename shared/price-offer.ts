/**
 * The WhatsApp price-objection offer (issue #1398): its timing, what a customer's messages mean for it,
 * and its words. Whether a journey may have an offer, how much and until when are the shared rules in
 * promotional-offer.ts, which the website's offer (#1407) uses too.
 */
import { PROMOTIONAL_OFFER_PERCENT, formatOfferPence, promotionalOfferScope, promotionalOfferUntilLabel, type PromotionalOfferAmounts } from "./promotional-offer";
import { isWhatsAppPriceObjection, type WhatsAppConversation } from "./whatsapp-quote-bot";

/** How long after the objection the offer goes. */
export const PRICE_OFFER_DELAY_MS = 3 * 60 * 1000;
/** Later than this after it was due, it is dropped: never put off indefinitely. */
export const PRICE_OFFER_LATEST_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// What a customer's messages after the objection mean for the offer
// ---------------------------------------------------------------------------

const ACKNOWLEDGEMENT =
  /^(?:(?:ok(?:ay)?|k|grand|great|perfect|lovely|brilliant|cool|sure|yes(?: please)?|please(?: do)?|thanks?(?: you)?|thank you(?: very much| so much)?|cheers|ta|no (?:problem|worries)|that(?:'?s| is| would be) (?:great|grand|good|fine|lovely|brilliant)|much appreciated|will do|let me know|i(?:'?ll| will) wait)[\s,.!]*)+$/i;

/** "Ok thanks", a thumbs up or "still too dear" leave the promised check standing. Anything else is a conversation, which it never interrupts. */
export function leavesPriceOfferStanding(text: string): boolean {
  const t = text.trim().replace(/[’‘]/g, "'");
  if (/^\[(?:Reacted .+|Removed a reaction|Sticker)\]$/.test(t)) return true;
  const words = t.replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, "").trim();
  if (!words) return true;
  return ACKNOWLEDGEMENT.test(words) || (words.length <= 80 && !words.includes("?") && isWhatsAppPriceObjection(words));
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Sent at once. It promises a check, not a discount, and does not suggest a person is looking. */
export const PRICE_OFFER_ACKNOWLEDGEMENT = "I understand. Let me check whether there's any flexibility on that fare.";

/** Non-breaking, so a phone never splits the date or the time. */
const until = (expiresAt: string) => `${promotionalOfferUntilLabel(expiresAt).replace(/ /g, "\u00A0")}* (UK\u00A0time)`;

/** The offer first, each amount on its own line, then the deadline. One Book now button goes with it. */
export function buildPriceOfferText(amounts: PromotionalOfferAmounts, expiresAt: string): string {
  return [
    `If you're happy to book your journey now, I can offer you *${PROMOTIONAL_OFFER_PERCENT}% off your vehicle fare*.`,
    [`Original price: ${formatOfferPence(amounts.originalPence)}`, `You save: ${formatOfferPence(amounts.savingPence)}`, `New price: *${formatOfferPence(amounts.totalPence)}*`].join("\n"),
    `*Offer valid until ${until(expiresAt)}`,
    `${amounts.originalPence > amounts.vehicleFarePence ? `${promotionalOfferScope(amounts)} ` : ""}Please book with this mobile number.`,
  ].join("\n\n");
}

/** The check was promised and there is no discount to give: say so, with the price that still stands. */
export function buildNoPriceOfferText(amountLabel: string, expiresAt: string | null): string {
  const valid = expiresAt ? `\n\n*Quote valid until ${until(expiresAt)}` : "";
  return `Thanks for waiting. I've checked, and I can't reduce the fare for this journey. Your fixed fare of *${amountLabel}* is still available.${valid}`;
}

/** The one quiet-quote reminder in the owner's words (30 Dec 2026). No discount, ever. */
export const QUICK_REMINDER_QUESTION = "Would you like to go ahead with your booking, or do you have any questions?";
export const QUICK_REMINDER_DELAY_MS = 5 * 60 * 1000;

/** For the assistant, in place of the 5% offer's note. It never states an amount or a deadline of its own. */
export function whatsAppPriceOfferNote(offer: NonNullable<WhatsAppConversation["priceOffer"]>): string {
  if (offer.state === "checking") {
    return "They said the price is too high and the system is checking the fare; it will message them itself in a few minutes. Never say what the outcome will be, never offer, promise or hint at a discount, and never send another price.";
  }
  if (offer.state === "issued") {
    return `They have already been sent a one-time 10% offer with its own Book now button (shown in the chat above), valid until ${promotionalOfferUntilLabel(offer.expiresAt)} UK time. Point them to that message. No further discount is available and the deadline can't be extended.`;
  }
  return "No discount is available for this journey. Never offer, promise or hint at one; stay friendly and point them to their fixed price above.";
}

/**
 * The conversation as it stands now: while the offer lasts, "book it" means the offer; once it has ended,
 * the full-price quotation again, so the customer is never pointed at a link that has run out.
 */
export function withCurrentPriceOffer<T extends WhatsAppConversation | null>(conversation: T, now: Date): T {
  const offer = conversation?.priceOffer;
  if (!conversation || offer?.state !== "issued" || conversation.lastQuoteUrl !== offer.url || Date.parse(offer.expiresAt) > now.getTime()) return conversation;
  return { ...conversation, lastQuoteUrl: offer.originalUrl, lastQuoteAmountLabel: offer.originalAmountLabel, priceOffer: { state: "none", quoteId: offer.quoteId } };
}
