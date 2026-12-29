/**
 * The value message for a quotation (issue #1390): reassurance first, then the fixed price with
 * the two journey amounts of a return, then a clearly labelled meter estimate where one can be
 * supported, then the benefits that apply to this journey.
 *
 * When it is used (owner request, 29 Dec 2026):
 * - a customer says their quote is expensive: a brief reply; and
 * - a journey on Christmas Eve, Christmas Day, New Year's Eve or New Year's Day: the first quotation
 *   carries the same comparison with every applicable benefit (no extra follow-up message is created).
 *
 * Wording only. It never sends anything, never changes a price, never offers a discount and never
 * bypasses approval, availability, consent, payment or request-only rules: the channel that already
 * sends the quotation decides whether and when a message goes out. The existing one-time 5% offer
 * is not read, repeated or changed here: the caller passes the amount the customer pays as it
 * stands, after any offer the existing rules have already applied.
 *
 * Every number comes from the quotation or from shared/ni-taxi-meter.ts. Nothing here is worked out
 * by a language model. The estimate is given whether or not our fare is above it, and the fixed
 * fare is never described as cheaper than a metered taxi.
 *
 * Each channel is written from the same facts (`comparisonFacts`), so the spoken version carries
 * the same tariff, waiting assumption, scope and maximum-estimate caveat as the written ones.
 */

import { formatGbpAmount, penceToGbp } from "./gbp";
import {
  NI_METER_RATES,
  niMeterRange,
  type NiMeterComparison,
  type NiMeterLegEstimate,
  type NiMeterRateId,
} from "./ni-taxi-meter";
import {
  ADDRESS_WAITING_MINUTES,
  AIRPORT_WAITING_MINUTES,
  FREE_CANCELLATION_WINDOW_HOURS,
  type QuoteBenefit,
  type QuoteBenefits,
} from "./quote-benefits";
import type { OwnerEnteredLegAmounts, ReturnLegBreakdown } from "./return-leg-breakdown";

export type QuoteValueTrigger = "price_objection" | "festive_quotation";

export type QuoteValueMessageInput = {
  trigger: QuoteValueTrigger;
  /**
   * The amount the customer pays for this quotation as it stands now: the existing approved amount,
   * after any offer the existing rules have already applied. Shown whether or not it is below the estimate.
   */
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
   * True only when the customer already holds a link that books this quotation now: approved where
   * approval is needed, and not expired. Otherwise no booking line is written at all.
   */
  bookingLinkAvailable?: boolean;
  /**
   * What to do when our fixed fare is ABOVE the top of the estimate. "show" (default; owner,
   * 29 Dec 2026): give the estimate anyway, a fair comparison whichever is higher. "omit": leave it
   * out. Either way the fixed fare is shown, and it is never called cheaper.
   */
  comparisonWhenFixedAbove?: "show" | "omit";
  /**
   * "from_belfast" only when the server's own record of this quotation shows that its fare includes
   * the driver's travel from Belfast to a pickup outside the Belfast area (pickupPositioningFact in
   * shared/quote-clarity.ts). Missing or anything else: nothing is said about where the driver
   * starts. A Smart Journey fare, a driver already nearby or an owner-typed price never sets it.
   */
  pickupPositioning?: QuotePickupPositioning;
};

/** A server-side fact about the pickup. Only "from_belfast" writes anything. */
export type QuotePickupPositioning = "from_belfast" | null;

/** Why a message carries no meter estimate. For the owner's preview and for tests, never for the customer. */
export type QuoteValueComparisonOmitted = "no_supportable_estimate" | "fixed_fare_above_estimate";

/** The estimate as facts, so every channel says the same thing in its own words. */
export type QuoteValueComparisonFacts = {
  basis: "ni" | "cross_border_illustration";
  /** The whole quotation, or the one journey an estimate exists for. */
  scope: "quotation" | "outbound" | "return";
  journeys: number;
  lowPounds: number;
  highPounds: number;
  /** "around £74–£97" */
  rangeLabel: string;
  /** "17.6 miles each way" */
  distance: string;
  /** "Rate 1 out and Rate 2 back" */
  tariff: string;
  /** "That is at the weekday daytime rate out and the weekday night rate back." */
  tariffSpoken: string;
  highDelayMinutes: number;
  /**
   * left_out_in_our_fare: tolls and airport charges are not in the estimate; our fare includes them.
   * left_out: not in the estimate (none known in our fare). verified_included: a checked charge is in
   * the estimate on every journey. verified_partly: on some journeys only.
   */
  charges: "left_out_in_our_fare" | "left_out" | "verified_included" | "verified_partly";
  /** "£3 for Belfast International Airport drop-off charge" */
  verifiedCharges: string | null;
  extraPassengerCharge: boolean;
  /** The weekend and bank-holiday rate on every journey, as a labelled hypothetical. */
  rate3: { lowPounds: number; highPounds: number; rangeLabel: string; note: string } | null;
};

export type QuoteValueMessage = {
  trigger: QuoteValueTrigger;
  /** "brief": the reply to a price objection. "full": a first quotation, which keeps every applicable benefit. */
  length: "brief" | "full";
  /** Always first (owner refinement, 29 Dec 2026). */
  reassurance: string;
  /** The fixed fare, with the two journey amounts of a return when they are known. */
  price: string;
  /**
   * Out-of-area pickup: that the service is based in Belfast and the fixed quote allows for the
   * travel to reach the pickup. Empty unless the quotation's own record supports it. No amount, no
   * mileage and no address is ever given.
   */
  outOfArea: string;
  /** The meter estimate with its assumptions, as written sentences. Empty when no estimate can be supported. */
  comparison: string[];
  comparisonFacts: QuoteValueComparisonFacts | null;
  /** Set when the comparison was left out, with the reason. */
  comparisonOmitted: QuoteValueComparisonOmitted | null;
  /** What the agreed fare covers. */
  covers: string;
  /** Every benefit that applies to this journey, one per line: for a first quotation. */
  benefits: string[];
  /** What the fare covers and the same benefits by name, in one sentence: for the brief reply. */
  benefitsReminder: string;
  /** The booking line, or empty when the quotation cannot be booked with a link the customer holds. */
  closing: string;
};

/**
 * The four points the owner asked to emphasise (29 Dec 2026, 19:53): a 24/7 service, guaranteed
 * collection for confirmed bookings, the driver's contact details 24 hours before pickup, and a
 * fixed fare whatever the traffic. The guarantee is only ever said of a confirmed booking. The owner
 * confirmed this wording at 21:29 that day, told that the Terms let us cancel with a full refund.
 */
export const COLLECTION_GUARANTEED = "Our service runs 24/7, and once your booking is confirmed your collection is guaranteed, day or night.";

/** Driver details: the owner's wording, with the short-notice form inside 24 hours. */
export const DRIVER_DETAILS_NORMAL = "We normally send your driver's contact details 24 hours before pickup";
export const DRIVER_DETAILS_SHORT_NOTICE = "We send your driver's contact details as soon as your driver is assigned";

export function quoteValueReassurance(hoursUntilPickup?: number | null): string {
  const shortNotice = typeof hoursUntilPickup === "number" && Number.isFinite(hoursUntilPickup) && hoursUntilPickup < 24;
  return (
    `Book with confidence. ${COLLECTION_GUARANTEED} ` +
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

const RATE_SPOKEN: Record<NiMeterRateId, string> = {
  1: "the weekday daytime rate",
  2: "the weekday night rate",
  3: "the weekend and bank holiday rate",
  4: "the Christmas and New Year rate",
};

/** The tariff as written ("Rate 1 out and Rate 2 back") and as a spoken sentence. */
function tariffPhrases(legs: EstimatedLeg[]): { written: string; spoken: string } {
  const low = Math.min(...legs.map((leg) => leg.lowRate)) as NiMeterRateId;
  const high = Math.max(...legs.map((leg) => leg.highRate)) as NiMeterRateId;
  if (low === high) {
    return { written: `${NI_METER_RATES[low].name} (${NI_METER_RATES[low].short})`, spoken: `That is at ${RATE_SPOKEN[low]}.` };
  }
  if (legs.length === 2 && legs.every((leg) => leg.lowRate === leg.highRate)) {
    const [out, back] = legs;
    return {
      written: `${NI_METER_RATES[out!.lowRate].name} out and ${NI_METER_RATES[back!.lowRate].name} back`,
      spoken: `That is at ${RATE_SPOKEN[out!.lowRate]} out and ${RATE_SPOKEN[back!.lowRate]} back.`,
    };
  }
  const bankHoliday = legs.some((leg) => leg.specialDayUnverified) && !legs.some((leg) => leg.crossesTariffChange);
  const why = bankHoliday ? "it is a bank holiday period" : "your journey is close to a change of rate";
  return {
    written: `${NI_METER_RATES[low].name} to ${NI_METER_RATES[high].name}, as ${why}`,
    spoken: `That covers ${RATE_SPOKEN[low]} up to ${RATE_SPOKEN[high]}, as ${why}.`,
  };
}

function chargesFacts(legs: EstimatedLeg[]): Pick<QuoteValueComparisonFacts, "charges" | "verifiedCharges"> {
  const verified = legs.filter((leg) => leg.charges === "verified");
  if (verified.length) {
    const pence = verified.reduce((sum, leg) => sum + leg.verifiedChargePence, 0);
    const labels = [...new Set(verified.map((leg) => leg.verifiedChargeLabel).filter(Boolean))].join(" and ");
    return { charges: verified.length === legs.length ? "verified_included" : "verified_partly", verifiedCharges: `${gbp(pence)} for ${labels}` };
  }
  const inOurFare = legs.some((leg) => (leg.chargesInOurQuotePence ?? 0) > 0);
  return { charges: inOurFare ? "left_out_in_our_fare" : "left_out", verifiedCharges: null };
}

/** "assumes 0–30 minutes of extra waiting on each journey; tolls and airport charges excluded, though your fixed fare includes them" */
function assumptionsWritten(facts: QuoteValueComparisonFacts): string {
  const each = facts.journeys > 1 ? " on each journey" : "";
  const waiting = facts.highDelayMinutes > 0 ? `assumes 0–${facts.highDelayMinutes} minutes of extra waiting${each}` : "assumes no extra waiting";
  const charges =
    facts.charges === "verified_included"
      ? `includes ${facts.verifiedCharges}`
      : facts.charges === "verified_partly"
        ? `includes ${facts.verifiedCharges}, with other tolls and airport charges excluded`
        : facts.charges === "left_out_in_our_fare"
          ? "tolls and airport charges excluded, though your fixed fare includes them"
          : "tolls, airport and parking charges excluded";
  const passengers = facts.extraPassengerCharge ? "; includes the meter's £1 charge for each passenger after the fourth" : "";
  return `${waiting}; ${charges}${passengers}`;
}

const ESTIMATE_CAVEAT = "It is an estimate, not a quote, and actual metered fares vary.";
const CROSS_BORDER_CAVEAT =
  "This is not an actual cross-border or Irish metered fare: the Northern Ireland tariff does not set fares in the Republic of Ireland.";

function rate3Facts(comparison: NiMeterComparison, journeys: number): QuoteValueComparisonFacts["rate3"] {
  const illustration = comparison.rate3Illustration;
  if (!illustration) return null;
  // Name the journey the rate does not apply to. It is never said to apply where it does not.
  const note =
    illustration.appliesTo.length === 0
      ? `It does not apply at your journey time${journeys > 1 ? "s" : ""}.`
      : `It does not apply to your ${illustration.doesNotApplyTo[0] === "outbound" ? "outbound" : "return"} journey as booked.`;
  return { lowPounds: illustration.lowPounds, highPounds: illustration.highPounds, rangeLabel: illustration.label, note };
}

function rate3Sentence(facts: QuoteValueComparisonFacts): string {
  if (!facts.rate3) return "";
  const both = facts.journeys > 1 ? " on both journeys" : "";
  return `Illustration only: the weekend and bank-holiday rate (Rate 3)${both} would give ${facts.rate3.rangeLabel}. ${facts.rate3.note}`;
}

type ComparisonResult = { lines: string[]; facts: QuoteValueComparisonFacts | null; omitted: QuoteValueComparisonOmitted | null };

function comparisonLines(input: QuoteValueMessageInput): ComparisonResult {
  const none: ComparisonResult = { lines: [], facts: null, omitted: "no_supportable_estimate" };
  const above: ComparisonResult = { lines: [], facts: null, omitted: "fixed_fare_above_estimate" };
  const omitAbove = input.comparisonWhenFixedAbove === "omit";
  const comparison = input.comparison;
  if (!comparison) return none;
  const estimated = comparison.legs.filter((leg): leg is EstimatedLeg => leg.ok);
  if (!estimated.length) return none;

  const factsFor = (legs: EstimatedLeg[], scope: QuoteValueComparisonFacts["scope"], lowPence: number, highPence: number): QuoteValueComparisonFacts => {
    const range = niMeterRange(lowPence, highPence);
    const tariff = tariffPhrases(legs);
    return {
      basis: legs.some((leg) => leg.basis === "cross_border_illustration") ? "cross_border_illustration" : "ni",
      scope,
      journeys: legs.length,
      lowPounds: range.lowPounds,
      highPounds: range.highPounds,
      rangeLabel: range.label,
      distance: distancePhrase(legs),
      tariff: tariff.written,
      tariffSpoken: tariff.spoken,
      highDelayMinutes: Math.max(...legs.map((leg) => leg.highDelayMinutes)),
      ...chargesFacts(legs),
      extraPassengerCharge: legs.some((leg) => leg.extraPassengerPence > 0),
      rate3: scope === "quotation" ? rate3Facts(comparison, legs.length) : null,
    };
  };

  if (comparison.complete && comparison.total) {
    if (omitAbove) {
      // Where our own charges are not known the fare cannot be placed like for like. A fare above the
      // top of the estimate as it stands is then treated as above it: this setting errs towards leaving out.
      const fixedPence = Math.round(Number(input.fixedTotalGbp) * 100);
      const isAbove =
        comparison.fixedPosition === "fixed_above_range" || (comparison.fixedPosition == null && fixedPence > comparison.total.highPence);
      if (isAbove) return above;
    }
    const facts = factsFor(estimated, "quotation", comparison.total.lowPence, comparison.total.highPence);
    const scope = facts.journeys > 1 ? " for both journeys" : "";
    const lead =
      facts.basis === "cross_border_illustration"
        ? `For illustration only: Northern Ireland Class A/B maximum-meter rates over the whole route, ${facts.distance} at ${facts.tariff}, come to ${facts.rangeLabel}${scope} (${assumptionsWritten(facts)}).`
        : `For comparison, based on ${facts.distance} at ${facts.tariff}, an indicative Northern Ireland Class A/B maximum-meter fare is ${facts.rangeLabel}${scope} (${assumptionsWritten(facts)}).`;
    return {
      lines: [lead, facts.basis === "cross_border_illustration" ? CROSS_BORDER_CAVEAT : ESTIMATE_CAVEAT, rate3Sentence(facts)].filter(Boolean),
      facts,
      omitted: null,
    };
  }

  // An estimate for one journey of a return exists only for the cross-border illustration the owner
  // can choose: the outbound journey is illustrated and the journey back, which starts in the
  // Republic of Ireland, has none. Any other half-estimated return (a missing route or time, a
  // figure that was refused) shows no estimate at all.
  if (estimated.length !== 1 || !input.legs?.ok) return none;
  const leg = estimated[0]!;
  if (leg.basis !== "cross_border_illustration") return none;
  if (leg.leg !== "outbound" && leg.leg !== "return") return none;
  const amount = input.legs[leg.leg].amountLabel;
  if (input.legs[leg.leg].amountPence > leg.highPence && omitAbove) return above;
  const facts = factsFor([leg], leg.leg, leg.lowPence, leg.highPence);
  const other = comparison.legs.find((entry) => !entry.ok);
  const otherName = leg.leg === "outbound" ? "return" : "outbound";
  const whyNot =
    other && !other.ok && other.reason === "roi_origin"
      ? `We give no estimate for your ${otherName} journey: it starts in the Republic of Ireland, where taxis have their own separate tariff.`
      : `We give no estimate for your ${otherName} journey.`;
  return {
    lines: [
      `For illustration only, for your ${leg.leg} journey (${amount} in your quote): Northern Ireland Class A/B maximum-meter rates over the whole route, ${facts.distance} at ${facts.tariff}, come to ${facts.rangeLabel} (${assumptionsWritten(facts)}).`,
      whyNot,
      CROSS_BORDER_CAVEAT,
    ],
    facts,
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

function joinList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * One sentence for the brief reply: what the agreed fare covers, then the service benefits that
 * apply to this journey, by name only.
 */
function benefitsReminder(benefits: QuoteBenefits): string {
  const items: string[] = [];
  if (benefits.benefits.some((benefit) => benefit.id === "flight-monitoring")) items.push("flight monitoring");
  if (benefits.waiting === "airport") items.push(`up to ${AIRPORT_WAITING_MINUTES} minutes' waiting from landing`);
  else if (benefits.waiting === "address") items.push(`${ADDRESS_WAITING_MINUTES} minutes' waiting at your pickup`);
  else if (benefits.waiting === "both") items.push(`up to ${AIRPORT_WAITING_MINUTES} minutes' waiting on your airport collection`);
  // "unverified": which waiting applies is not known, so none is promised here.
  // Driver contact details are already in the reassurance, so driver updates are not repeated here.
  if (benefits.freeCancellationAvailable) items.push(`free cancellation up to ${FREE_CANCELLATION_WINDOW_HOURS} hours before collection`);
  return items.length ? `${QUOTE_VALUE_COVERS.replace(/\.$/, "")}, with ${joinList(items)}.` : QUOTE_VALUE_COVERS;
}

/** The traffic point is already made in the reassurance, so it is not repeated here. */
export const QUOTE_VALUE_COVERS = "Our agreed fare covers the whole private vehicle and the charges already in your quote.";
export const QUOTE_VALUE_BOOKING_LINE = "You can book online 24/7 with your booking link.";
/**
 * Out-of-area pickups (owner's wording, 29 Dec 2026). Inside a value message the traffic point is
 * already made by the reassurance, so only these two sentences are used there.
 */
export const OUT_OF_AREA_PICKUP =
  "Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any necessary travel to reach you.";
/** The same on its own, where no reassurance paragraph goes with it: the owner's three sentences in full. */
export const OUT_OF_AREA_PICKUP_STANDALONE = `${OUT_OF_AREA_PICKUP} Once your booking is confirmed, your agreed fare will not increase because of traffic.`;
/** As it is spoken: "we", no list, no brand name. */
const OUT_OF_AREA_PICKUP_SPOKEN = "We are based in Belfast, so for a pickup outside the Belfast area your fixed quote already allows for the travel to reach you.";

export function buildQuoteValueMessage(input: QuoteValueMessageInput): QuoteValueMessage {
  const comparison = comparisonLines(input);
  return {
    trigger: input.trigger,
    length: input.trigger === "price_objection" ? "brief" : "full",
    reassurance: quoteValueReassurance(input.hoursUntilPickup),
    price: priceSentence(input),
    // Only on the server's own fact. Never inferred from an address, a distance or a price.
    outOfArea: input.pickupPositioning === "from_belfast" ? OUT_OF_AREA_PICKUP : "",
    comparison: comparison.lines,
    comparisonFacts: comparison.facts,
    comparisonOmitted: comparison.omitted,
    covers: QUOTE_VALUE_COVERS,
    benefits: benefitLines(input.benefits),
    benefitsReminder: benefitsReminder(input.benefits),
    closing: input.bookingLinkAvailable === true ? QUOTE_VALUE_BOOKING_LINE : "",
  };
}

// ---------------------------------------------------------------------------
// Channel wording. Each channel says the same facts in the same order.
// ---------------------------------------------------------------------------

/**
 * The estimate as paragraphs: the estimate with its limits, then the hypothetical bank-holiday
 * line on its own, so the two are never read as one figure.
 */
export function quoteValueComparisonParagraphs(message: QuoteValueMessage): string[] {
  const illustration = message.comparison.filter((line) => line.startsWith("Illustration only:"));
  const estimate = message.comparison.filter((line) => !line.startsWith("Illustration only:"));
  return [estimate.join(" "), ...illustration].filter(Boolean);
}

/** WhatsApp text: a brief reply to a price objection, or the note that goes with a festive-date quotation. */
export function renderQuoteValueWhatsApp(message: QuoteValueMessage): string {
  const brief = message.length === "brief";
  return [
    `${message.trigger === "price_objection" ? "I understand. " : ""}${message.reassurance}`,
    message.price.replace(/(Your fixed (?:return )?fare is )(£\d+(?:\.\d{2})?)/, "$1*$2*"),
    message.outOfArea,
    ...quoteValueComparisonParagraphs(message),
    brief ? message.benefitsReminder : [message.covers, ...message.benefits.map((line) => `✓ ${line}`)].join("\n"),
    message.closing,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function renderQuoteValueEmailText(message: QuoteValueMessage): string {
  const brief = message.length === "brief";
  return [
    message.reassurance,
    message.price,
    message.outOfArea,
    ...quoteValueComparisonParagraphs(message),
    brief ? message.benefitsReminder : [message.covers, ...message.benefits.map((line) => `- ${line}`)].join("\n"),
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
    ? `<div style="margin:0 0 14px;padding:12px 14px;border-left:3px solid ${brand.navy};background:#f1f5f9;font-size:14px;line-height:1.6;color:#334155;">${quoteValueComparisonParagraphs(message)
        .map((text, index) => `<p style="margin:${index ? "10px" : "0"} 0 0;">${escapeHtml(text)}</p>`)
        .join("")}</div>`
    : "";
  const benefits = message.benefits
    .map((line) => `<tr><td style="padding:0 8px 6px 0;vertical-align:top;color:${brand.emeraldText};font-weight:bold;">&#10003;</td><td style="padding:0 0 6px;font-size:14px;line-height:1.5;color:#334155;">${escapeHtml(line)}</td></tr>`)
    .join("");
  const [heading, ...rest] = message.reassurance.split(". ");
  return [
    `<p style="margin:0 0 6px;font-size:17px;line-height:1.4;color:${brand.navy};font-weight:bold;">${escapeHtml(heading ?? "")}</p>`,
    paragraph(rest.join(". ")),
    paragraph(message.price, `color:${brand.navy};font-weight:bold;`),
    message.outOfArea ? paragraph(message.outOfArea) : "",
    comparison,
    ...(message.length === "brief"
      ? [paragraph(message.benefitsReminder)]
      : [paragraph(message.covers), `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 14px;">${benefits}</table>`]),
    message.closing ? paragraph(message.closing) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** "£75.20" as it is spoken: "75 pounds 20". */
function spoken(label: string): string {
  return label.replace(/£(\d+)(?:\.(\d{2}))?/g, (_match, pounds: string, pence?: string) => (pence && pence !== "00" ? `${pounds} pounds ${Number(pence)}` : `${pounds} pounds`));
}

/**
 * The estimate as it is spoken. It is written from the facts, not cut down from the written text,
 * so it always carries the tariff, the waiting assumption, what is left out, and that it is only an
 * estimate of the legal maximum. If those cannot all be said, no number is said.
 */
function spokenComparison(message: QuoteValueMessage): string {
  const facts = message.comparisonFacts;
  if (!facts || !message.comparison.length) return "";
  const range = facts.lowPounds === facts.highPounds ? `around ${facts.lowPounds} pounds` : `around ${facts.lowPounds} to ${facts.highPounds} pounds`;
  const scope = facts.scope !== "quotation" ? ` for your ${facts.scope} journey` : facts.journeys > 1 ? " for both journeys" : "";
  const each = facts.journeys > 1 ? " on each journey" : "";
  const waiting = facts.highDelayMinutes > 0 ? `up to ${facts.highDelayMinutes} minutes of extra waiting${each}` : "no extra waiting";
  const charges =
    facts.charges === "verified_included"
      ? `includes ${spoken(facts.verifiedCharges ?? "")}`
      : facts.charges === "verified_partly"
        ? `includes ${spoken(facts.verifiedCharges ?? "")}, and leaves out other tolls and airport charges`
        : facts.charges === "left_out_in_our_fare"
          ? "leaves out tolls and airport charges, which our fixed fare includes"
          : "leaves out tolls, airport and parking charges";
  const passengers = facts.extraPassengerCharge ? " It includes the meter's charge of 1 pound for each passenger after the fourth." : "";
  const assumptions = `${facts.tariffSpoken} It allows for ${waiting} and ${charges}.${passengers}`;
  return facts.basis === "cross_border_illustration"
    ? `As an illustration only, Northern Ireland meter rates over the whole route would come to ${range}${scope}. ${assumptions} It isn't a real cross-border or Irish meter fare.`
    : `For comparison, the legal maximum meter fare for a taxi in Northern Ireland would be ${range}${scope}. ${assumptions} It's only an estimate of the maximum, not a quote, and real metered fares vary.`;
}

const asSpeech = (text: string) => spoken(text).replace(/24\/7/g, "24 hours a day, 7 days a week").replace(/–/g, " to ").replace(/\s+/g, " ").trim();

/** The reassurance as it is spoken, on its own (for a quotation whose price has just been said). */
export function quoteValueSpokenReassurance(message: QuoteValueMessage): string {
  return asSpeech(
    message.reassurance
      .replace(/^Book with confidence\. /, "")
      .replace("your agreed fare stays fixed regardless of traffic", "the agreed fare stays fixed whatever the traffic"),
  );
}

/** The out-of-area sentence as it is spoken, or empty when the quotation does not support it. */
export function quoteValueSpokenOutOfArea(message: QuoteValueMessage): string {
  return message.outOfArea ? OUT_OF_AREA_PICKUP_SPOKEN : "";
}

/** The estimate as it is spoken, with its tariff, waiting assumption, scope and limits, or empty. */
export function quoteValueSpokenComparison(message: QuoteValueMessage): string {
  return asSpeech(spokenComparison(message));
}

/**
 * The shortest spoken form, for a call whose price has just been said: the four points in one
 * sentence, then the estimate with its rate, its waiting, what it leaves out and that it is only an
 * estimate. Across the border it is said to be an illustration, before and after the figure.
 */
export function quoteValueSpokenBrief(message: QuoteValueMessage): string {
  const details = message.reassurance.includes(DRIVER_DETAILS_SHORT_NOTICE)
    ? "we send your driver's contact details as soon as they are assigned"
    : "we normally send your driver's contact details 24 hours before";
  const facts = message.comparisonFacts;
  let estimate = "";
  if (facts && message.comparison.length && facts.scope === "quotation") {
    const range = facts.lowPounds === facts.highPounds ? `around ${facts.lowPounds} pounds` : `around ${facts.lowPounds} to ${facts.highPounds} pounds`;
    const each = facts.journeys > 1 ? " each way" : "";
    const waiting = facts.highDelayMinutes > 0 ? `up to ${facts.highDelayMinutes} minutes of extra waiting${each}` : "no extra waiting";
    const charges =
      facts.charges === "left_out_in_our_fare"
        ? "leaves out tolls and airport charges, which our fare includes"
        : facts.charges === "left_out"
          ? "leaves out tolls and airport charges"
          : `includes ${spoken(facts.verifiedCharges ?? "")}`;
    const crossBorder = facts.basis === "cross_border_illustration";
    const lead = crossBorder
      ? "As an illustration only, Northern Ireland meter rates over the whole route would come to"
      : "For comparison, the legal maximum meter fare in Northern Ireland would be";
    estimate =
      `${lead} ${range}${facts.journeys > 1 ? " for both journeys" : ""}. ${facts.tariffSpoken} It allows for ${waiting}, ${charges}, ` +
      (crossBorder ? "and isn't a real cross-border or Irish meter fare." : "and is only an estimate, not a quote.");
  }
  return asSpeech(
    [
      `We run 24 hours a day, and once your booking is confirmed your collection is guaranteed, ${details}, and your fare stays fixed whatever the traffic.`,
      quoteValueSpokenOutOfArea(message),
      estimate,
    ].filter(Boolean).join(" "),
  );
}

/**
 * The same message for the phone assistant: short sentences, "we" and "our", no brand name, no
 * list, and never the letters "NI". The hypothetical bank-holiday illustration is left to the
 * written channels: a call carries one estimate, with its limits said in full.
 */
export function renderQuoteValueVoice(message: QuoteValueMessage): string {
  const price = message.price.replace(/ \(a saving of ([^)]+)\)/, ", a saving of $1").replace(/(\d+)%/g, "$1 percent");
  return asSpeech(
    [
      message.trigger === "price_objection" ? "I understand." : "",
      quoteValueSpokenReassurance(message),
      price,
      quoteValueSpokenOutOfArea(message),
      quoteValueSpokenComparison(message),
    ].filter(Boolean).join(" "),
  );
}
