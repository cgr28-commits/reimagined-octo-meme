/**
 * The 10% promotional offer: its rules, its amounts and its words (issue #1398).
 *
 * One policy for every channel that may make this offer. Today that is only the WhatsApp reply to a
 * genuine "that's too expensive". The website's saved-quote offer (#1407) and the separate
 * Belfast and Dublin offer (#1419) are meant to use the same rules, so no customer can have two.
 *
 * Nothing here sends, stores or prices anything. The fare always comes from a stored quotation made by
 * the website's own calculator, and the offer is worked out from that quotation's figures.
 */
import { storedCityEnd } from "./belfast-dublin-ends";
import { isGreaterBelfastServiceAddress } from "./ldy-service-area";
import { quoteAirportNamedBy } from "./quote-benefits";
import { quickQuoteCalculatedAmount, quickQuoteStandsAt, type QuickQuoteFareParts, type QuickQuoteRecord } from "./quick-quote";
import { isWhatsAppPriceObjection, type WhatsAppConversation } from "./whatsapp-quote-bot";

/** The most any promotional discount may be on one journey (owner, 30 Dec 2026). */
export const PRICE_OFFER_PERCENT = 10;
/** The longest an offer lasts. It ends sooner when the quotation does, and is never extended. */
export const PRICE_OFFER_VALID_MS = 30 * 60 * 1000;
/** How long after the objection the offer goes. */
export const PRICE_OFFER_DELAY_MS = 3 * 60 * 1000;
/** Later than this after it was due, it is dropped: never put off indefinitely. */
export const PRICE_OFFER_LATEST_MS = 10 * 60 * 1000;
/** An offer with less time than this would run out as it is opened, so none is made. */
export const PRICE_OFFER_MIN_VALID_MS = 10 * 60 * 1000;
/** One offer to a customer in this time, whatever the journey: changing a detail never earns another. */
export const PRICE_OFFER_CUSTOMER_GAP_MS = 24 * 60 * 60 * 1000;

/** Kept on the offered quotation. The full-price quotation it came from is a separate, untouched record. */
export type QuickQuotePriceOffer = {
  channel: "whatsapp_price_objection";
  percent: number;
  originalQuoteId: string;
  originalAmount: number;
  originalAmountLabel: string;
  savingLabel: string;
  /** The ledger that allows one offer and one payment page. An opaque code: never a phone number. */
  ledger: string;
};

export type PriceOfferRefusal =
  | "not_open"
  | "return_journey"
  | "vehicle"
  | "not_calculator_price"
  | "already_discounted"
  | "special_price"
  | "event"
  | "no_schedule"
  | "blackout_date"
  | "belfast_dublin"
  | "price_changed"
  | "fare_parts_unknown"
  | "below_minimum"
  | "expiring";

/** No offer for a pickup on 31 December or 1 January, any year, any hour (owner, 30 Dec 2026). The pickup date is local time. */
export function isPriceOfferBlackoutDate(date: string | null | undefined): boolean {
  const day = /^\d{4}-(\d{2}-\d{2})$/.exec(String(date ?? "").trim())?.[1];
  return day === "12-31" || day === "01-01";
}

const DUBLIN_TEXT = /\bdublin\b|\bD(?:0[1-9]|1[0-8]|2[024]|6W)\s?[A-Z0-9]{4}\b/i;

/**
 * Could this be a Belfast and Dublin journey? Those have their own switch (#1419), so the general
 * offer must never reach one. It errs towards yes: a journey wrongly held back only keeps its full
 * price, while one let through would be a discount the owner did not switch on.
 */
export function mayBeBelfastDublin(
  journey: Pick<QuickQuoteRecord["journey"], "pickupAddress" | "dropoffAddress">,
  parts: Pick<QuickQuoteFareParts, "pickupCity" | "dropoffCity" | "routeDistanceKm">,
): boolean {
  const ends = [
    { address: String(journey.pickupAddress ?? ""), city: storedCityEnd(parts.pickupCity) },
    { address: String(journey.dropoffAddress ?? ""), city: storedCityEnd(parts.dropoffCity) },
  ];
  const airport = (address: string) => quoteAirportNamedBy(address);
  const dublin = ends.map(({ address, city }) => city === "dublin" || airport(address) === "DUB" || DUBLIN_TEXT.test(address));
  const belfast = ends.map(
    ({ address, city }) =>
      city === "belfast" || airport(address) === "BFS" || airport(address) === "BHD" || /\bbelfast\b/i.test(address) || isGreaterBelfastServiceAddress(address),
  );
  return (dublin[0]! && belfast[1]!) || (dublin[1]! && belfast[0]!);
}

const pence = (gbp: number) => Math.round(gbp * 100);

export type PriceOfferAmounts = {
  originalGbp: number;
  savingGbp: number;
  offerGbp: number;
  /** Charges the discount does not touch: tolls, airport and access charges. */
  fixedChargesGbp: number;
};

/** The calculator's answer for the same journey now. */
export type PriceOfferFreshPrice = {
  calculatedFareGbp: number;
  specialPrice: boolean;
  fareParts: QuickQuoteFareParts | null;
  /** The owner's lowest vehicle fare for this journey, before tolls and airport charges. */
  minimumFareGbp: number;
};

/**
 * What the offer would be for this quotation, or why there is none. Everything uncertain is a no.
 * The saving is 10% of the vehicle fare only, rounded down to a penny so it is never above 10%.
 */
export function priceOfferFor(
  record: QuickQuoteRecord,
  fresh: PriceOfferFreshPrice,
  now: Date,
): { ok: true; amounts: PriceOfferAmounts; expiresAt: string } | { ok: false; reason: PriceOfferRefusal } {
  const no = (reason: PriceOfferRefusal) => ({ ok: false as const, reason });
  const j = record.journey;
  // "open" only: once a payment page exists for the quotation, the customer is already paying.
  if (record.status !== "open" || !quickQuoteStandsAt(record, now)) return no("not_open");
  if (j.returnJourney) return no("return_journey");
  const vehicle = String(j.vehicleType ?? j.vehicleChoice ?? "");
  if (!/saloon|estate/i.test(vehicle) || /executive|business|minibus|seater/i.test(vehicle)) return no("vehicle");
  if (record.pricingSource !== "website-pricing-engine" || record.createdByOwner) return no("not_calculator_price");
  if ((record.discountType ?? "none") !== "none" || record.priceOffer) return no("already_discounted");
  if (record.emptyRun || record.specialPriceEnded || fresh.specialPrice) return no("special_price");
  if (j.eventTransfer || j.eventName) return no("event");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(j.outboundDate ?? "") || !/^\d{2}:\d{2}$/.test(j.outboundTime ?? "")) return no("no_schedule");
  if (isPriceOfferBlackoutDate(j.outboundDate)) return no("blackout_date");
  const parts = fresh.fareParts;
  if (!parts || typeof parts.outboundFixedGbp !== "number") return no("fare_parts_unknown");
  if (mayBeBelfastDublin(j, parts)) return no("belfast_dublin");

  const calculated = pence(quickQuoteCalculatedAmount(record));
  if (pence(fresh.calculatedFareGbp) !== calculated) return no("price_changed");
  const access = pence(record.quotedAmount) - calculated;
  if (access !== pence(j.expressDropOffFee ?? 0)) return no("fare_parts_unknown");
  const fixed = pence(parts.outboundFixedGbp);
  const vehicleFare = calculated - fixed;
  if (!(vehicleFare > 0)) return no("fare_parts_unknown");
  const saving = Math.floor((vehicleFare * PRICE_OFFER_PERCENT) / 100);
  if (saving < 1) return no("below_minimum");
  // The owner's own minimum fares are the floor: the offer never takes a fare under them.
  if (!(fresh.minimumFareGbp >= 0) || vehicleFare - saving < pence(fresh.minimumFareGbp)) return no("below_minimum");

  const originalEnds = record.expiresAt === null ? Infinity : Date.parse(record.expiresAt);
  const ends = Math.min(now.getTime() + PRICE_OFFER_VALID_MS, originalEnds);
  if (!(ends - now.getTime() >= PRICE_OFFER_MIN_VALID_MS)) return no("expiring");
  return {
    ok: true,
    amounts: {
      originalGbp: record.quotedAmount,
      savingGbp: saving / 100,
      offerGbp: (pence(record.quotedAmount) - saving) / 100,
      fixedChargesGbp: (fixed + access) / 100,
    },
    expiresAt: new Date(ends).toISOString(),
  };
}

/** May this offered quotation be paid for now? Checked by the checkout itself, whatever a message or page says. */
export function priceOfferRedeemable(
  record: QuickQuoteRecord,
  original: Pick<QuickQuoteRecord, "status"> | null,
  now: Date,
): { ok: true } | { ok: false; error: string } {
  if (!record.priceOffer) return { ok: true };
  if (isPriceOfferBlackoutDate(record.journey.outboundDate)) return { ok: false, error: "This offer can't be used for journeys on 31 December or 1 January. Your original quote is still in your messages." };
  if (original?.status === "paid") return { ok: false, error: "This journey has already been booked and paid for." };
  if (record.expiresAt === null || !quickQuoteStandsAt(record, now)) return { ok: false, error: PRICE_OFFER_EXPIRED };
  return { ok: true };
}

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
export const PRICE_OFFER_EXPIRED = "This 10% offer has ended. Your original quote is still in your messages if it is within its own time limit.";
export const PRICE_OFFER_FIXED_JOURNEY =
  "This 10% offer is only for the date and time you were quoted. To change them, please use your original quote or message us.";

const money = (gbp: number) => `£${gbp.toFixed(Number.isInteger(gbp) ? 0 : 2)}`;

/** "Wed 30 December, 5:25pm", UK time. Shown to the minute the offer is still open, never rounded forward. */
export function priceOfferDeadline(expiresAt: string): string {
  const at = new Date(expiresAt);
  const day = at.toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long" }).replace(",", "");
  const time = at.toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "numeric", minute: "2-digit", hour12: true }).replace(/\s/g, "").toLowerCase().replace(/^0:/, "12:");
  return `${day}, ${time}`;
}
/** Non-breaking, so a phone never splits the date or the time. */
const unbroken = (text: string) => text.replace(/ /g, "\u00A0");

/** The offer first, each amount on its own line, then the deadline. One Book now button goes with it. */
export function buildPriceOfferText(amounts: PriceOfferAmounts, expiresAt: string): string {
  return [
    `If you're happy to book your journey now, I can offer you *${PRICE_OFFER_PERCENT}% off your journey fare*.`,
    [`Original price: ${money(amounts.originalGbp)}`, `You save: ${money(amounts.savingGbp)}`, `New price: *${money(amounts.offerGbp)}*`].join("\n"),
    `*Offer valid until ${unbroken(priceOfferDeadline(expiresAt))}* (UK\u00A0time)`,
    amounts.fixedChargesGbp > 0
      ? `The ${PRICE_OFFER_PERCENT}% is off the vehicle fare. Tolls and airport charges of ${money(amounts.fixedChargesGbp)} are included and stay the same.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The check was promised and there is no discount to give: say so, with the price that still stands. */
export function buildNoPriceOfferText(amountLabel: string, expiresAt: string | null): string {
  const until = expiresAt ? `\n\n*Quote valid until ${unbroken(priceOfferDeadline(expiresAt))}* (UK\u00A0time)` : "";
  return `Thanks for waiting. I've checked, and I can't reduce the fare for this journey. Your fixed fare of *${amountLabel}* is still available.${until}`;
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
    return `They have already been sent a one-time 10% offer with its own Book now button (shown in the chat above), valid until ${priceOfferDeadline(offer.expiresAt)} UK time. Point them to that message. No further discount is available and the deadline can't be extended.`;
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
