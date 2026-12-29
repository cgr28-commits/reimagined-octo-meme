/**
 * The value message for a quotation (issue #1390): reassurance first, then the fixed price with
 * the two journey amounts of a return, then an optional and clearly labelled meter estimate, then
 * the benefits that apply to this journey.
 *
 * When it is used (owner request, 29 Dec 2026):
 * - a customer says their quote is expensive: the reply; and
 * - a journey on Christmas Eve, Christmas Day, New Year's Eve or New Year's Day: the first quotation
 *   carries the same comparison (no extra follow-up message is created).
 *
 * Wording only. It never sends anything, never changes a price, never offers a discount and never
 * bypasses approval, availability, consent, payment or request-only rules: the channel that already
 * sends the quotation decides whether and when a message goes out.
 *
 * Every number comes from the quotation or from shared/ni-taxi-meter.ts. Nothing here is worked out
 * by a language model. The fixed fare is never described as cheaper than a metered taxi.
 */

import { formatGbpAmount, penceToGbp } from "./gbp";
import {
  NI_METER_RATES,
  niMeterRange,
  type NiMeterComparison,
  type NiMeterLegEstimate,
  type NiMeterRange,
  type NiMeterRateId,
} from "./ni-taxi-meter";
import { FREE_CANCELLATION_WINDOW_HOURS, type QuoteBenefit, type QuoteBenefits } from "./quote-benefits";
import type { OwnerEnteredLegAmounts, ReturnLegBreakdown } from "./return-leg-breakdown";

export type QuoteValueTrigger = "price_objection" | "festive_quotation";

export type QuoteValueMessageInput = {
  trigger: QuoteValueTrigger;
  /** The fixed fare already quoted: what the customer pays. Shown whether or not it is below the estimate. */
  fixedTotalGbp: number;
  returnJourney: boolean;
  /** The two journey amounts from the quote engine's components. Null: none can be shown. */
  legs?: ReturnLegBreakdown | null;
  /** The two journey amounts the owner typed with an owner-priced total, already validated. */
  ownerLegs?: OwnerEnteredLegAmounts | null;
  /** The meter estimate. Null or without a usable figure: the comparison is left out. */
  comparison?: NiMeterComparison | null;
  /** The journey's benefits from shared/quote-benefits.ts (the one source for every channel). */
  benefits: QuoteBenefits;
  /** Hours from now to the first pickup. Missing: the date and time are not chosen yet. */
  hoursUntilPickup?: number | null;
  /**
   * What to do when our fixed fare is ABOVE the top of the estimate. "omit" (default): leave the
   * comparison out, because it does not support the message. "show": state it anyway.
   * Either way the fixed fare is shown, and it is never called cheaper.
   */
  comparisonWhenFixedAbove?: "omit" | "show";
};

/** Why a message carries no meter estimate. For the owner's preview and for tests, never for the customer. */
export type QuoteValueComparisonOmitted = "no_supportable_estimate" | "fixed_fare_above_estimate";

export type QuoteValueMessage = {
  trigger: QuoteValueTrigger;
  /** Always first (owner refinement, 29 Dec 2026). */
  reassurance: string;
  /** The fixed fare, with the two journey amounts of a return when they are known. */
  price: string;
  /** The meter estimate and its assumptions. Empty when no estimate can be supported. */
  comparison: string[];
  /** Set when the comparison was left out, with the reason. */
  comparisonOmitted: QuoteValueComparisonOmitted | null;
  /** What the agreed fare covers, then the benefits that apply to this journey. */
  covers: string;
  benefits: string[];
  closing: string;
};

/** Driver details: the owner's wording, with the short-notice form inside 24 hours. */
export const DRIVER_DETAILS_NORMAL = "We normally send your driver's contact details 24 hours before pickup";
export const DRIVER_DETAILS_SHORT_NOTICE = "We send your driver's contact details as soon as your driver is assigned";

export function quoteValueReassurance(hoursUntilPickup?: number | null): string {
  const shortNotice = typeof hoursUntilPickup === "number" && Number.isFinite(hoursUntilPickup) && hoursUntilPickup < 24;
  return (
    "Book with confidence. Once your booking is confirmed, your driver is arranged for your agreed pickup, day or night. " +
    `${shortNotice ? DRIVER_DETAILS_SHORT_NOTICE : DRIVER_DETAILS_NORMAL}, and your agreed fare stays fixed regardless of traffic.`
  );
}

const gbp = (pence: number) => formatGbpAmount(penceToGbp(pence));

function priceSentence(input: QuoteValueMessageInput): string {
  const total = formatGbpAmount(input.fixedTotalGbp);
  if (!input.returnJourney) return `Your fixed fare is ${total}.`;
  const legs = input.legs;
  if (legs?.ok) {
    const discount =
      legs.returnSavingPence > 0
        ? `, including your ${legs.returnDiscountPercentLabel} return discount (a saving of ${legs.returnSavingLabel})`
        : "";
    return `Your fixed return fare is ${total}${discount}. Outbound ${legs.outbound.amountLabel}; return ${legs.return.amountLabel}.`;
  }
  if (input.ownerLegs?.ok) {
    return `Your fixed return fare is ${total}. Outbound ${input.ownerLegs.outboundLabel}; return ${input.ownerLegs.returnLabel}.`;
  }
  // A total with no reliable amounts for each journey: say so, and invent nothing.
  return `Your fixed return fare is ${total} for both journeys.`;
}

type EstimatedLeg = Extract<NiMeterLegEstimate, { ok: true }>;

function milesLabel(miles: number): string {
  return `${Number.isInteger(miles) ? miles : miles.toFixed(1)} miles`;
}

function distancePhrase(legs: EstimatedLeg[]): string {
  if (legs.length === 1) return milesLabel(legs[0]!.distanceMiles);
  const [first, second] = legs;
  return first!.distanceMiles === second!.distanceMiles
    ? `${milesLabel(first!.distanceMiles)} each way`
    : `${milesLabel(first!.distanceMiles)} out and ${milesLabel(second!.distanceMiles)} back`;
}

function rateName(id: NiMeterRateId): string {
  return `${NI_METER_RATES[id].name}, ${NI_METER_RATES[id].short}`;
}

/** "Rate 1, weekday daytime", "Rate 1 out, Rate 2 back", or a spread with the reason for it. */
function tariffPhrase(legs: EstimatedLeg[]): string {
  const low = Math.min(...legs.map((leg) => leg.lowRate)) as NiMeterRateId;
  const high = Math.max(...legs.map((leg) => leg.highRate)) as NiMeterRateId;
  if (low === high) return rateName(low);
  if (legs.length === 2 && legs.every((leg) => leg.lowRate === leg.highRate)) {
    return `${NI_METER_RATES[legs[0]!.lowRate].name} out, ${NI_METER_RATES[legs[1]!.lowRate].name} back`;
  }
  const spread = `${NI_METER_RATES[low].name} to ${NI_METER_RATES[high].name}`;
  return legs.some((leg) => leg.specialDayUnverified) && !legs.some((leg) => leg.crossesTariffChange)
    ? `${spread}, as it is a bank holiday period`
    : `${spread}, as your journey is close to a change of rate`;
}

function assumptionSentence(legs: EstimatedLeg[]): string {
  const delay = Math.max(...legs.map((leg) => leg.highDelayMinutes));
  const each = legs.length > 1 ? " on each journey" : "";
  const charges = legs.reduce((sum, leg) => sum + leg.likeForLikePence, 0);
  const passengers = legs.some((leg) => leg.extraPassengerPence > 0);
  const extras = [
    charges > 0 ? `includes the same ${gbp(charges)} of tolls and airport charges as your quote` : "",
    passengers ? "includes the meter's £1 charge for each passenger after the fourth" : "",
  ].filter(Boolean);
  const waiting = delay > 0 ? `allows for 0 to ${delay} minutes of waiting or slow traffic${each}` : "allows for no waiting or slow traffic";
  return `That ${[waiting, ...extras].join(" and ")}.`;
}

const ESTIMATE_CAVEAT = "It is an estimate of the legal maximum for Class A and B taxis, not a quote, and actual metered fares vary.";
const CROSS_BORDER_CAVEAT =
  "The Northern Ireland meter is not confirmed to apply across the border, so this is an illustration, not a competing fare, and actual metered fares vary.";

function rate3Sentence(range: NiMeterRange | null | undefined, scope: string): string {
  return range
    ? `For illustration only: at the weekend and bank-holiday rate (Rate 3) the same estimate would be ${range.label}${scope}. That rate does not apply at your journey times.`
    : "";
}

function comparisonLines(input: QuoteValueMessageInput): { lines: string[]; omitted: QuoteValueComparisonOmitted | null } {
  const none = { lines: [] as string[], omitted: "no_supportable_estimate" as const };
  const above = { lines: [] as string[], omitted: "fixed_fare_above_estimate" as const };
  const showAbove = input.comparisonWhenFixedAbove === "show";
  const comparison = input.comparison;
  if (!comparison) return none;
  const estimated = comparison.legs.filter((leg): leg is EstimatedLeg => leg.ok);
  if (!estimated.length) return none;
  const crossBorder = estimated.some((leg) => leg.basis === "cross_border_illustration");

  if (comparison.complete && comparison.total) {
    if (comparison.fixedPosition === "fixed_above_range" && !showAbove) return above;
    const tariff = tariffPhrase(estimated);
    const scope = estimated.length > 1 ? " for both journeys" : "";
    const lead = crossBorder
      ? `For illustration only: if the Northern Ireland maximum meter tariff (${tariff}) applied to the whole journey of ${distancePhrase(estimated)}, the meter would show ${comparison.total.label}${scope}.`
      : `For comparison: at the Northern Ireland maximum meter tariff for your journey times (${tariff}), a metered taxi for ${distancePhrase(estimated)} would show ${comparison.total.label}${scope}.`;
    return {
      lines: [
        lead,
        assumptionSentence(estimated),
        crossBorder ? "" : rate3Sentence(comparison.rate3Illustration, scope),
        crossBorder ? CROSS_BORDER_CAVEAT : ESTIMATE_CAVEAT,
      ].filter(Boolean),
      omitted: null,
    };
  }

  // One journey of a return can be estimated and the other cannot (it starts in the Republic of
  // Ireland, for example). The estimate is then for that one journey, beside that journey's own
  // amount. Without a reliable amount for the journey there is nothing to set it beside: leave it out.
  if (estimated.length !== 1 || !input.legs?.ok) return none;
  const leg = estimated[0]!;
  if (leg.leg !== "outbound" && leg.leg !== "return") return none;
  const name = leg.leg === "outbound" ? "outbound" : "return";
  const amount = input.legs[leg.leg].amountLabel;
  if (input.legs[leg.leg].amountPence > leg.highPence && !showAbove) return above;
  const tariff = tariffPhrase([leg]);
  const range = niMeterRange(leg.lowPence, leg.highPence).label;
  const other = comparison.legs.find((entry) => !entry.ok);
  const otherName = name === "outbound" ? "return" : "outbound";
  const whyNot =
    other && !other.ok && other.reason === "roi_origin"
      ? `We give no estimate for your ${otherName} journey: it starts in the Republic of Ireland, where taxis have their own separate tariff.`
      : `We give no estimate for your ${otherName} journey.`;
  return {
    lines: [
      leg.basis === "cross_border_illustration"
        ? `For illustration only, for your ${name} journey (${amount} in your quote): if the Northern Ireland maximum meter tariff (${tariff}) applied to the whole ${milesLabel(leg.distanceMiles)}, the meter would show ${range}.`
        : `For comparison, for your ${name} journey (${amount} in your quote): at the Northern Ireland maximum meter tariff for that time (${tariff}), a metered taxi for ${milesLabel(leg.distanceMiles)} would show ${range}.`,
      assumptionSentence([leg]),
      whyNot,
      leg.basis === "cross_border_illustration" ? CROSS_BORDER_CAVEAT : ESTIMATE_CAVEAT,
    ].filter(Boolean),
    omitted: null,
  };
}

/** Benefits already covered by the reassurance paragraph, so they are not said twice. */
const IN_REASSURANCE = new Set<QuoteBenefit["id"]>(["fixed-price", "driver"]);

function benefitLines(benefits: QuoteBenefits): string[] {
  const lines = benefits.benefits.filter((benefit) => !IN_REASSURANCE.has(benefit.id) && benefit.id !== "cancellation").map((benefit) => benefit.text);
  // The same line the WhatsApp quotation already carries (owner, 20 Dec 2026).
  lines.push("Live driver updates – on the way & arrived");
  if (benefits.freeCancellationAvailable) lines.push(`Free cancellation up to ${FREE_CANCELLATION_WINDOW_HOURS} hours before collection`);
  return lines;
}

/** The traffic point is already made in the reassurance, so it is not repeated here. */
export const QUOTE_VALUE_COVERS = "Our agreed fare covers the whole private vehicle and the charges already in your quote.";

export function buildQuoteValueMessage(input: QuoteValueMessageInput): QuoteValueMessage {
  const comparison = comparisonLines(input);
  return {
    trigger: input.trigger,
    reassurance: quoteValueReassurance(input.hoursUntilPickup),
    price: priceSentence(input),
    comparison: comparison.lines,
    comparisonOmitted: comparison.omitted,
    covers: QUOTE_VALUE_COVERS,
    benefits: benefitLines(input.benefits),
    closing: "You can book online 24/7 with your booking link.",
  };
}

// ---------------------------------------------------------------------------
// Channel wording. Each channel says the same facts in the same order.
// ---------------------------------------------------------------------------

/** WhatsApp text: a reply to a price objection, or the note that goes with a festive-date quotation. */
export function renderQuoteValueWhatsApp(message: QuoteValueMessage): string {
  const opening = message.trigger === "price_objection" ? "I understand, and thank you for telling us. " : "";
  return [
    `${opening}${message.reassurance}`,
    message.price.replace(/(Your fixed (?:return )?fare is )(£\d+(?:\.\d{2})?)/, "$1*$2*"),
    message.comparison.join(" "),
    [message.covers, ...message.benefits.map((line) => `✓ ${line}`)].join("\n"),
    message.closing,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function renderQuoteValueEmailText(message: QuoteValueMessage): string {
  return [
    message.reassurance,
    message.price,
    message.comparison.join(" "),
    [message.covers, ...message.benefits.map((line) => `- ${line}`)].join("\n"),
    message.closing,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The section as it would sit inside the branded customer email (navy and emerald from
 * shared/business-email.ts are passed in, so this module stays free of the template).
 */
export function renderQuoteValueEmailHtml(message: QuoteValueMessage, brand: { navy: string; emeraldText: string }): string {
  const paragraph = (text: string, extra = "") => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;${extra}">${escapeHtml(text)}</p>`;
  const comparison = message.comparison.length
    ? `<div style="margin:0 0 14px;padding:12px 14px;border-left:3px solid ${brand.navy};background:#f1f5f9;font-size:14px;line-height:1.6;color:#334155;">${message.comparison.map(escapeHtml).join(" ")}</div>`
    : "";
  const benefits = message.benefits
    .map((line) => `<tr><td style="padding:0 8px 6px 0;vertical-align:top;color:${brand.emeraldText};font-weight:bold;">&#10003;</td><td style="padding:0 0 6px;font-size:14px;line-height:1.5;color:#334155;">${escapeHtml(line)}</td></tr>`)
    .join("");
  const [heading, ...rest] = message.reassurance.split(". ");
  return [
    `<p style="margin:0 0 6px;font-size:17px;line-height:1.4;color:${brand.navy};font-weight:bold;">${escapeHtml(heading ?? "")}</p>`,
    paragraph(rest.join(". ")),
    paragraph(message.price, `color:${brand.navy};font-weight:bold;`),
    comparison,
    paragraph(message.covers),
    `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 14px;">${benefits}</table>`,
    paragraph(message.closing),
  ].join("\n");
}

/** "£75.20" as it is spoken: "75 pounds 20". */
function spoken(label: string): string {
  return label.replace(/£(\d+)(?:\.(\d{2}))?/g, (_match, pounds: string, pence?: string) => (pence && pence !== "00" ? `${pounds} pounds ${Number(pence)}` : `${pounds} pounds`));
}

/**
 * The same message for the phone assistant: short sentences, "we" and "our", no brand name, no list.
 * The estimate keeps its two limits: it is a maximum-meter estimate, and real metered fares vary.
 */
export function renderQuoteValueVoice(message: QuoteValueMessage): string {
  const reassurance = message.reassurance
    .replace(/^Book with confidence\. /, "")
    .replace("your agreed fare stays fixed regardless of traffic", "the agreed fare stays fixed whatever the traffic");
  const comparison = message.comparison.length
    ? `${message.comparison[0]!.replace(/\s*\([^)]*\)/g, "").replace(/^For comparison: /, "For comparison, ").replace(/^For illustration only: /, "As an illustration only, ")} That's only an estimate of the maximum meter fare, and real metered fares vary.`
    : "";
  const price = message.price.replace(/ \(a saving of ([^)]+)\)/, ", a saving of $1").replace(/(\d+)%/g, "$1 percent");
  return spoken([message.trigger === "price_objection" ? "I understand." : "", reassurance, price, comparison].filter(Boolean).join(" "))
    .replace(/–/g, " to ")
    .replace(/\s+/g, " ")
    .trim();
}
