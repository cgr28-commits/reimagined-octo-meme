/**
 * The WhatsApp offer (issue #1398; with the quotation itself since #1458): the timing of one promised after "too expensive", what a customer's messages mean for it,
 * and its words. Whether a journey may have an offer, how much and until when are the shared rules in
 * promotional-offer.ts, which the website's offer (#1407) uses too.
 */
import { formatOfferPence, promotionalOfferScope, promotionalOfferUntilLabel, type PromotionalOfferAmounts } from "./promotional-offer";
import type { QuoteCardOffer } from "./whatsapp-quote-card";
import { applyCustomerMessage, detectWhatsAppIntent, isWhatsAppNotNeeded, isWhatsAppPriceObjection, type WhatsAppConversation, type WhatsAppQuoteDraft } from "./whatsapp-quote-bot";

/** How long after the objection the offer goes. */
export const PRICE_OFFER_DELAY_MS = 3 * 60 * 1000;
/** Later than this after it was due, it is dropped: never put off indefinitely. */
export const PRICE_OFFER_LATEST_MS = 10 * 60 * 1000;
/** They asked something else while it was checked: the answer waits for this long a quiet spell, so it never talks over them. */
export const PRICE_OFFER_QUIET_MS = 5 * 60 * 1000;
/** WhatsApp certainly refused the answer: tried again this long after, this many times. Never after an unclear result. */
export const PRICE_OFFER_RESEND_MS = 60 * 1000;
export const PRICE_OFFER_RESENDS = 2;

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

/** "?", "any update?", "you said you were checking": they are waiting for the answer. Whole message only. */
const ABOUT_IT = "(?: (?:on|about|with|for) (?:that|this|it|(?:the|that|my) (?:price|fare|discount|quote|cost|offer|reduction)))?";
const CHASE = new RegExp(
  `^(?:(?:${[
    "ok(?:ay)?|so|and|well|hi|hello|hey|hiya|sorry|please|thanks",
    "(?:(?:are )?you |anyone |anybody )?(?:still )?there",
    `(?:is there |have you )?(?:got )?any (?:updates?|news|luck|joy|word|answer)(?: yet)?${ABOUT_IT}`,
    `what(?:'s| is) happening${ABOUT_IT}`,
    `(?:what|how) about (?:the|that|my) (?:price|fare|discount|offer|reduction)`,
    `you said (?:that )?you(?:'d| would|'re| were| are|'ll| will) (?:be )?(?:check(?:ing)?|look(?:ing)?|get(?:ting)? back(?: to me)?)(?: (?:it|that))?${ABOUT_IT}`,
    `(?:are )?you still (?:checking|looking)${ABOUT_IT}`,
    `(?:did you|have you|you) (?:check|checked|manage to check|get (?:a chance|time) to check|find out|found out|hear back|heard back)(?: (?:it|that))?(?: yet)?${ABOUT_IT}`,
    "(?:i'?m |i am )?still waiting|(?:i'?m |i am )?waiting",
    "how (?:long|much longer)(?: will (?:it|this|that) (?:take|be))?",
    "when will (?:you|i) (?:know|hear(?: back)?)",
    "(?:can|could|will) you let me know",
  ].join("|")})(?: |$))+$`,
);

/** Anywhere in the message, so "too expensive, no thanks" is a refusal. The bare commands count at the start of any part of it. */
const DECLINED = /(?:^|[,.;:!?-] *|\b(?:so|and|just|please|ok|then) )(?:stop|unsubscribe|leave it|forget it|forget about it|never mind|nevermind|cancel)\b(?! (?:at|by|off|in|for))|\b(?:no thanks?|no thank you|no longer (?:need|want)|do(?:n't| not) (?:need|want) (?:it|this|a taxi|the taxi|one))\b|\b(?:booked (?:elsewhere|already|with someone else)|already booked|found (?:a|another) (?:taxi|driver|company)|not (?:interested|needed|required))\b/;

const NOT_CHANGED = /\b(?:(?:has|have|is|are)(?:n't| not) (?:changed|changing|different)|not changed|unchanged|no changes?|(?:the )?same|correct|(?:that's |that is |all )right|confirmed?)\b/g;
/** Said about the journey, whether or not the rest was understood: "make it 11", "half ten instead", "20 minutes later". */
const CHANGE = /\b(?:instead|actually|make (?:it|that)(?! (?:any |a bit |a little )?(?:cheaper|less|lower))|move (?:it|that)|change|changed|changing|swap|switch(?: to)?|(?:different|another|wrong|new) (?:date|day|time|address|place|airport|pick ?up)|earlier (?:than|time|pick ?up)|later (?:than|time|pick ?up)|(?:minutes?|mins?|hours?|hrs?|days?|weeks?) (?:later|earlier|before|after)|(?:day|week) (?:after|before)|next (?:day|week|month)|not (?:on )?(?:the )?\d)\b/;
/** Amounts of money, percentages, distances and lengths of time say nothing about the journey booked. */
const NOT_A_DETAIL = /[£€$] ?\d+(?:\.\d+)?|\b\d+(?:\.\d+)? ?(?:%|percent|quid|pounds?|euros?|minutes?|mins?|hours?|hrs?|miles?|km)\b/g;
const MONTHS = ["jan(?:uary)?", "feb(?:ruary)?", "mar(?:ch)?", "apr(?:il)?", "may", "june?", "july?", "aug(?:ust)?", "sept?(?:ember)?", "oct(?:ober)?", "nov(?:ember)?", "dec(?:ember)?"];
const DAYS = ["sun(?:day)?", "mon(?:day)?", "tues?(?:day)?", "wed(?:nesday|s)?", "thu(?:rs?(?:day)?)?", "fri(?:day)?", "sat(?:urday)?"];
/** Any date, time or number still in the message is one we could not match to the quotation. */
const ANY_DETAIL = new RegExp(`\\d|\\b(?:${[...MONTHS, ...DAYS].join("|")}|today|tonight|tomorrow|noon|midday|midnight|morning|afternoon|evening|half|quarter|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple|one (?:of us|adult|person|passenger|bag|case|suitcase))\\b`);

/** The message without the details that are exactly the quoted ones. Each is read by what it is: "2 bags" never matches a time or a date. */
function withoutQuotedDetails(words: string, draft: WhatsAppQuoteDraft): string {
  const count = (n: number | undefined, what: string) => (n == null ? [] : [`${n} (?:${what})`]);
  const own: string[] = [...count(draft.passengers, "adults?|people|passengers?|of us"), ...count(draft.suitcases, "bags?|cases?|suitcases?")];
  const [year, month, day] = (draft.outboundDate ?? "").split("-").map(Number);
  if (year && month && day) {
    const d = `0?${day}(?:st|nd|rd|th)?`, m = MONTHS[month - 1], y = `(?:,? ${year})?`;
    own.push(`${d} (?:of )?${m}${y}`, `${m} (?:the )?${d}${y}`, `0?${day}[/-]0?${month}(?:[/-](?:20)?${year % 100})?`, `0?${day}(?:st|nd|rd|th)`, DAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]!);
  }
  const [hour, minute] = (draft.outboundTime ?? "").split(":").map(Number);
  if (hour != null && minute != null && Number.isFinite(hour) && Number.isFinite(minute)) {
    const mm = String(minute).padStart(2, "0"), half = hour < 12 ? "am" : "pm", h12 = hour % 12 || 12;
    own.push(`0?${h12}[:.]${mm} ?${half}`, `0?${hour}[:.]${mm}(?! ?[ap]m)`, ...(minute === 0 ? [`0?${h12} ?${half}`] : []));
  }
  return own.length ? words.replace(new RegExp(`(?<![\\d:./-])\\b(?:${own.join("|")})\\b(?![:/-]?\\d)`, "g"), " ") : words;
}

const FILLER = /\b(?:yes|yep|yeah|aye|ok(?:ay)?|please|thanks|thank you|it'?s?|that'?s?|this|is|are|still|the|a|on|at|for|of|and|as|before|all|both|everything|details?|date|day|time|pick ?up|journey|trip|adults?|people|passengers?|bags?|cases?|suitcases?)\b/g;

/** The rules' own reading of the message would alter the journey. */
function altersTheJourney(words: string, draft: WhatsAppQuoteDraft, now: Date): boolean {
  const copy: WhatsAppConversation = { stage: "quoted", draft: { ...draft }, updatedAt: now.toISOString() };
  // "How long does it take to get to the airport?" names a place without changing one. If the chat does take it as a new address,
  // the quotation is let go there.
  const read = () => {
    const { pickupAddress, dropoffAddress, pickupPlaceId, dropoffPlaceId, airportCode, fromAirport, ...rest } = copy.draft;
    return JSON.stringify(words.includes("?") ? rest : { ...rest, pickupAddress, dropoffAddress, pickupPlaceId, dropoffPlaceId, airportCode, fromAirport });
  };
  const before = read();
  applyCustomerMessage(copy, words, now);
  return read() !== before;
}

/**
 * What a customer's message means for a promised check (#1455). A refusal comes first, then a changed journey, whatever else is said.
 * declined: they no longer want it. change: about another date, time or party, understood or not. chase: they want the answer.
 * unchanged: they only confirmed the journey they were quoted. standing: "ok thanks", a thumbs up, "still too dear". other: a question.
 */
export function priceCheckMessage(text: string, draft: WhatsAppQuoteDraft, now: Date): "declined" | "change" | "chase" | "unchanged" | "standing" | "other" {
  const words = text.toLowerCase().replace(/[’‘]/g, "'").replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, "").replace(/\s+/g, " ").trim();
  if (DECLINED.test(words) || isWhatsAppNotNeeded(text)) return "declined";
  if (/^\[/.test(words)) return leavesPriceOfferStanding(text) ? "standing" : "other";
  // A person, or a fresh start: neither is a wait for this answer.
  const intent = detectWhatsAppIntent(text);
  if (intent === "agent" || intent === "reset" || /\b(?:human|agent|(?:a|real|actual) person|someone|manager|owner)\b/.test(words)) return intent === "reset" ? "change" : "other";
  const affirmed = words.replace(NOT_CHANGED, " ");
  const rest = withoutQuotedDetails(affirmed, draft);
  // Every date, time and number has to be the quoted one. Anything else is for the ordinary chat to clear up.
  if (CHANGE.test(rest) || ANY_DETAIL.test(rest.replace(NOT_A_DETAIL, " ")) || altersTheJourney(words, draft, now)) return "change";
  if (leavesPriceOfferStanding(text)) return "standing";
  if (/^[?!. ]*\?[?!. ]*$/.test(words)) return "chase";
  if (words.length > 120) return "other";
  if (CHASE.test(words.replace(/[?!.,]+/g, " ").replace(/\s+/g, " ").trim())) return "chase";
  // Something was confirmed or repeated, and nothing else was said.
  return !words.includes("?") && rest !== words && !/[\p{L}\p{N}]/u.test(rest.replace(FILLER, " ")) ? "unchanged" : "other";
}

/** The check this chat is waiting on, if any. owed: it was due and could not be answered then. */
export function pendingPriceCheck(conversation: WhatsAppConversation | null | undefined): { quoteId: string; objectionAt: string; dueAt: string; owed: boolean } | null {
  if (!conversation) return null;
  const offer = conversation.priceOffer;
  // Promised before #1455, with no time of its own: no later than when the chat was last updated.
  const it = offer?.state === "checking" ? { quoteId: offer.quoteId, objectionAt: offer.objectionAt ?? conversation.updatedAt, owed: false } : conversation.priceCheckOwed && !offer ? { ...conversation.priceCheckOwed, owed: true } : null;
  const at = Date.parse(it?.objectionAt ?? "");
  return it && Number.isFinite(at) ? { ...it, dueAt: new Date(at + PRICE_OFFER_DELAY_MS).toISOString() } : null;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Sent at once. It promises a check, not a discount, and does not suggest a person is looking. */
export const PRICE_OFFER_ACKNOWLEDGEMENT = "I understand. Let me check whether there's any flexibility on that fare.";

/** To a customer who chases before it is due. Said once; the answer is what comes next. */
export const PRICE_OFFER_STILL_CHECKING = "I'm still checking that fare for you. I'll message you here shortly.";

/** Non-breaking, so a phone never splits the date or the time. */
const until = (expiresAt: string) => `${promotionalOfferUntilLabel(expiresAt).replace(/ /g, "\u00A0")}* (UK\u00A0time)`;

const amountLines = (amounts: PromotionalOfferAmounts) =>
  [`Original price: ${formatOfferPence(amounts.originalPence)}`, `You save: ${formatOfferPence(amounts.savingPence)}`, `New price: *${formatOfferPence(amounts.totalPence)}*`];
/** What the percentage leaves out, when there is any, and whose offer it is. */
const offerTerms = (amounts: PromotionalOfferAmounts) =>
  `${amounts.originalPence > amounts.vehicleFarePence ? `${promotionalOfferScope(amounts)} ` : ""}Please book with this mobile number.`;

/** The offer as it goes with the quotation itself (#1458): said first in the one quotation message, whose button is the offer's. */
export function buildQuotationOffer(amounts: PromotionalOfferAmounts, expiresAt: string): QuoteCardOffer {
  return {
    lead: [[`*${amounts.percent}% off your vehicle fare*`, ...amountLines(amounts)].join("\n"), `*Offer valid until ${until(expiresAt)}`].join("\n\n"),
    terms: offerTerms(amounts),
    originalLabel: formatOfferPence(amounts.originalPence),
  };
}

/** The offer first, each amount on its own line, then the deadline. One Book now button goes with it. */
export function buildPriceOfferText(amounts: PromotionalOfferAmounts, expiresAt: string): string {
  return [
    `If you're happy to book your journey now, I can offer you *${amounts.percent}% off your vehicle fare*.`,
    amountLines(amounts).join("\n"),
    `*Offer valid until ${until(expiresAt)}`,
    offerTerms(amounts),
  ].join("\n\n");
}

/**
 * The check was promised and there is no discount to give: say so. standing: the price, only when it can still be
 * booked. late: too long after it was promised, so it says sorry and does not claim a check was made.
 */
export function buildNoPriceOfferText(standing: { amountLabel: string; expiresAt: string | null } | null, late = false): string {
  const no = late ? "Sorry for the delay. I can't reduce the fare for this journey." : "Thanks for waiting. I've checked, and I can't reduce the fare for this journey.";
  if (!standing) return `${no} If you'd still like to travel, just reply here and we can look at a new quote.`;
  const valid = standing.expiresAt ? `\n\n*Quote valid until ${until(standing.expiresAt)}` : "";
  return `${no} Your fixed fare of *${standing.amountLabel}* is still available.${valid}`;
}

/** The one quiet-quote reminder in the owner's words (30 Dec 2026). No discount, ever. */
export const QUICK_REMINDER_QUESTION = "Would you like to go ahead with your booking, or do you have any questions?";
export const QUICK_REMINDER_DELAY_MS = 5 * 60 * 1000;

/** For the assistant, in place of the 5% offer's note. It never states an amount or a deadline of its own. */
export function whatsAppPriceOfferNote(offer: NonNullable<WhatsAppConversation["priceOffer"]>): string {
  if (offer.state === "checking") {
    return "They said the price is too high and the system is checking the fare; it will message them itself in a few minutes. Never say what the outcome will be, never offer, promise or hint at a discount, and never send another price. Don't ask them to confirm or repeat any journey detail while it is being checked.";
  }
  if (offer.state === "issued") {
    return `They have already been sent a one-time discount offer with its own Book now button (shown in the chat above), valid until ${promotionalOfferUntilLabel(offer.expiresAt)} UK time. Point them to that message. No further discount is available and the deadline can't be extended.`;
  }
  return "No discount is available for this journey. Never offer, promise or hint at one; stay friendly and point them to their fixed price above.";
}

/** The note for this chat, a check still owed included. */
export function whatsAppPriceOfferNoteFor(conversation: WhatsAppConversation | null | undefined): string | null {
  if (conversation?.priceOffer) return whatsAppPriceOfferNote(conversation.priceOffer);
  return conversation?.priceCheckOwed ? whatsAppPriceOfferNote({ state: "checking", quoteId: conversation.priceCheckOwed.quoteId }) : null;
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
