/**
 * The fare explanation in customer messages (issue #1390, owner instruction 29 Dec 2026).
 *
 * Connects the tested helpers from #1392 to the channels that already send quotations: the two
 * journey amounts (return-leg-breakdown.ts), the labelled Northern Ireland meter estimate
 * (ni-taxi-meter.ts) and the value message (quote-value-message.ts). It works nothing out itself:
 * every figure comes from the stored quotation and those helpers.
 *
 * When it is used:
 * - a customer says the price is too high: the WhatsApp reply and Olivia's answer; and
 * - the first quotation for a journey on Christmas Eve, Christmas Day, New Year's Eve or New Year's
 *   Day: WhatsApp, the "Quote saved" email and Olivia. The figure itself appears only where the
 *   meter estimate can be supported (never across the border, never for Business Class).
 *
 * Off until the owner switches it on, one switch per channel (fare-explanation-settings.ts). Off
 * means every message is exactly what it was. No price, offer, link life, booking rule, follow-up or consent rule is changed.
 */
import { isFestiveComparisonDate } from "./ni-taxi-meter";
import { quickQuoteStandsAt, type QuickQuoteRecord } from "./quick-quote";
import { pickQuotedJourneyFacts, quoteAirportNamedBy } from "./quote-benefits";
import { buildQuoteClarity, type QuoteClarity, type QuotePositioningRecord } from "./quote-clarity";
import {
  quoteValueComparisonParagraphs,
  quoteValueSpokenBrief,
  type QuoteValueMessage,
  type QuoteValueTrigger,
} from "./quote-value-message";
import { isGreaterBelfastServiceAddress } from "./ldy-service-area";
import { isServedAirportLabel } from "./served-airports";

// ---------------------------------------------------------------------------
// The stored quotation → the explanation
// ---------------------------------------------------------------------------

type QuotationJourney = QuickQuoteRecord["journey"];

/** A journey date is one of the four festive days the comparison goes with a first quotation for. */
export function isFestiveQuotation(journey: Pick<QuotationJourney, "outboundDate" | "returnJourney" | "returnDate">): boolean {
  return isFestiveComparisonDate(journey.outboundDate) || (journey.returnJourney === true && isFestiveComparisonDate(journey.returnDate));
}

/** An address outside Greater Belfast (the existing service-area boundary). An airport is never out of area. */
function outOfAreaAddress(address: string | null | undefined): boolean {
  const text = String(address ?? "").trim();
  if (!text || quoteAirportNamedBy(text) || isServedAirportLabel(text)) return false;
  return !isGreaterBelfastServiceAddress(text);
}

/**
 * The stored quotation's own facts about reaching an out-of-area pickup. The calculator measures the
 * drive to the end that is not an airport, or to the further end of an address-to-address journey.
 * When both ends are out of area it is not known which that was, so nothing is said.
 */
export function positioningRecord(record: QuickQuoteRecord): QuotePositioningRecord | null {
  const parts = record.fareParts;
  if (!parts || record.pricingSource !== "website-pricing-engine") return null;
  const pickupOut = outOfAreaAddress(record.journey.pickupAddress);
  const dropoffOut = outOfAreaAddress(record.journey.dropoffAddress);
  return {
    chargeInFare: parts.travelToPickupInFare === true,
    measuredTo: pickupOut === dropoffOut ? null : pickupOut ? "pickup" : "dropoff",
    fareBasis: record.emptyRun ? "special_price" : "engine",
  };
}

/**
 * What makes a quotation bookable now, established by the server when it is used
 * (workers/addresses/src/fare-explanation-eligibility.ts). A stored quotation does not say whether the
 * owner has to confirm it first, so this is always passed in and never guessed from the record.
 */
export type FareExplanationBasis = "instant" | "owner_approved";

/**
 * The explanation for a stored Quick Quote, or null without a basis or when the quotation can no
 * longer be booked at its price. WhatsApp quotations, Olivia's quotations and the held price in the "Quote saved" email
 * are all Quick Quotes, so every channel states the same figures for the same quotation.
 */
export function explainQuickQuote(
  record: QuickQuoteRecord,
  trigger: QuoteValueTrigger,
  options: { basis: FareExplanationBasis | null; whenAbove?: "show" | "omit"; now?: Date },
): QuoteClarity | null {
  const now = options.now ?? new Date(Date.now());
  const j = record.journey;
  const parts = record.pricingSource === "website-pricing-engine" ? record.fareParts ?? null : null;
  const approved = options.basis === "instant" || options.basis === "owner_approved";
  if (!approved || record.specialPriceEnded || !quickQuoteStandsAt(record, now)) return null;
  return buildQuoteClarity({
    trigger,
    journey: {
      ...pickQuotedJourneyFacts(j),
      returnDate: j.returnDate ?? null,
      returnTime: j.returnTime ?? null,
      passengers: j.passengers,
    },
    fixedTotalGbp: record.quotedAmount,
    status: "bookable",
    engine: parts,
    outboundAirportAccessGbp: parts?.outboundAccessGbp ?? null,
    returnAirportAccessGbp: parts?.returnAccessGbp ?? null,
    returnDiscountRate: parts?.returnDiscountRate ?? null,
    // The one-time 5% offer, or the owner's own discount, exactly as the quotation holds it.
    otherFareDiscountGbp: (record.discountType ?? "none") === "none" ? 0 : record.discountAmount ?? null,
    wholePoundTotal: parts?.wholePoundTotal,
    route: parts ? { distanceKm: parts.routeDistanceKm, durationMinutes: parts.routeDurationMinutes } : null,
    // The calculator prices both journeys of a return on this one road distance.
    returnIsOutboundReversed: parts != null,
    positioning: positioningRecord(record),
    comparisonWhenFixedAbove: options.whenAbove ?? "omit",
    now,
  });
}

// ---------------------------------------------------------------------------
// Wording for each channel
// ---------------------------------------------------------------------------

/** WhatsApp's limit for a message that carries the Book now button. */
export const FARE_EXPLANATION_WHATSAPP_MAX = 1024;

const boldPrice = (price: string) => price.replace(/(Your fixed (?:return )?fare is )(£\d+(?:\.\d{2})?)/, "$1*$2*");

/** Paragraphs that must stay, then the ones left out (last first) when the button message would be too long. */
function fitted(required: string[], optional: string[], max: number): string {
  const extras = optional.filter(Boolean);
  for (let keep = extras.length; keep > 0; keep -= 1) {
    const text = [...required, ...extras.slice(0, keep)].filter(Boolean).join("\n\n");
    if (text.length <= max) return text;
  }
  return required.filter(Boolean).join("\n\n");
}

function splitComparison(message: QuoteValueMessage): { estimate: string; illustration: string } {
  const paragraphs = quoteValueComparisonParagraphs(message);
  return {
    estimate: paragraphs.find((p) => !p.startsWith("Illustration only:")) ?? "",
    illustration: paragraphs.find((p) => p.startsWith("Illustration only:")) ?? "",
  };
}

export type BookNowOffer = {
  percent: number;
  /** The offered price, exactly as the existing offer quotes it. */
  amountLabel: string;
  previousAmountLabel?: string;
};

/**
 * WhatsApp reply to "that's too expensive". With the existing one-time offer, its own sentence is
 * used word for word in place of the plain price. The Book now button (or link) goes with it. What
 * the fare includes is already listed in the quotation above, so it is not said again.
 */
export function buildPriceObjectionText(clarity: QuoteClarity, offer?: BookNowOffer | null, max = FARE_EXPLANATION_WHATSAPP_MAX): string {
  const m = clarity.message;
  const legs = clarity.legs?.ok ? ` Outbound ${clarity.legs.outbound.amountLabel}; return ${clarity.legs.return.amountLabel}.` : "";
  const price = offer
    ? `If you book now, I can give you *${offer.percent}% off* — your new price is *${offer.amountLabel}*` +
      `${offer.previousAmountLabel ? ` (was ${offer.previousAmountLabel})` : ""} 🎉${legs ? `\n${legs.trim()}` : ""}`
    : boldPrice(m.price);
  const { estimate, illustration } = splitComparison(m);
  return fitted([`I understand. ${m.reassurance}`, price, m.outOfArea, estimate], [illustration], max);
}

/** The note under a WhatsApp quotation for a festive date. What's included is already in the quotation above. */
export function buildFestiveQuotationNote(clarity: QuoteClarity, max = FARE_EXPLANATION_WHATSAPP_MAX): string {
  const m = clarity.message;
  const { estimate, illustration } = splitComparison(m);
  return fitted([m.reassurance, boldPrice(m.price), m.outOfArea, estimate], [illustration], max);
}

/** The section in the branded "Quote saved" email, shown under its Book now button. */
export function buildFareExplanationEmailSection(clarity: QuoteClarity): { title: string; paragraphs: string[] } {
  const m = clarity.message;
  return {
    title: "Your fixed fare explained",
    paragraphs: [m.reassurance, m.price, m.outOfArea, ...quoteValueComparisonParagraphs(m)].filter(Boolean),
  };
}

/** What Olivia adds to a festive quotation. The price has just been said, so it is not repeated. */
export function buildFestiveQuotationSpoken(clarity: QuoteClarity): string {
  return quoteValueSpokenBrief(clarity.message);
}

/** What Olivia says once if the caller finds it dear. Kept short: the caller has the price, and calls are charged. */
export function buildPriceObjectionSpoken(clarity: QuoteClarity): string {
  return `I understand. ${quoteValueSpokenBrief(clarity.message)}`;
}
