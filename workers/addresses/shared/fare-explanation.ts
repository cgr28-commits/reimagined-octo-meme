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
 *   meter estimate can be supported (never for Business Class; across the border only Belfast and
 *   Dublin, as an illustration).
 *
 * Off until the owner switches it on, one switch per channel (fare-explanation-settings.ts). Off
 * means every message is exactly what it was. No price, offer, link life, booking rule, follow-up or consent rule is changed.
 */
import { storedCityEnd, type CityEnd } from "./belfast-dublin-ends";
import type { FareExplanationFigures } from "./fare-explanation-settings";
import { isFestiveComparisonDate } from "./ni-taxi-meter";
import { quickQuoteStandsAt, type QuickQuoteRecord } from "./quick-quote";
import { pickQuotedJourneyFacts, quoteAirportNamedBy } from "./quote-benefits";
import { buildQuoteClarity, meterJurisdictionOf, type QuoteClarity, type QuotePositioningRecord } from "./quote-clarity";
import {
  DRIVER_DETAILS_SHORT_NOTICE,
  quoteValueSpokenBrief,
  type QuoteValueTrigger,
} from "./quote-value-message";
import { buildIrishMeterIllustration, irishIllustrationAllowed, usableEurGbpRate, type IrishMeterIllustration, type IrishMeterRateId } from "./irish-taxi-meter";
import { isExecutiveVehicle } from "./executive-vehicle";
import { isGreaterBelfastServiceAddress } from "./ldy-service-area";
import { isServedAirportLabel } from "./served-airports";
import { fareComparisonLines, IRISH_POUNDS_NOTE, type FareComparisonCard, type FareComparisonEmailBox, type QuoteCardFareComparison } from "./fare-comparison-card";
import type { WebsiteFareComparison } from "./website-fare-comparison";

// ---------------------------------------------------------------------------
// The stored quotation → the explanation
// ---------------------------------------------------------------------------

type QuotationJourney = QuickQuoteRecord["journey"];

/**
 * What an explanation is worked out from. A stored Quick Quote has all of it. The website's quote
 * reply, which is not stored, is put in the same shape by the server (website-fare-comparison.ts in
 * the Worker), so the two can never state different figures for the same journey.
 */
export type ExplainableQuotation = Pick<
  QuickQuoteRecord,
  | "journey" | "fareParts" | "pricingSource" | "specialPriceEnded" | "emptyRun" | "expiresAt" | "status"
  | "quotedAmount" | "quotedAmountLabel" | "discountType" | "discountAmount"
>;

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
export function positioningRecord(record: ExplainableQuotation): QuotePositioningRecord | null {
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

const BELFAST_CITY_DISTRICT = /\bBT(?:[1-9]|1[0-7])\s*\d[A-Z]{2}\b/i;
const DUBLIN_CITY_EIRCODE = /\bD(?:0[1-9]|1[0-8]|2[024]|6W)\s?[A-Z0-9]{4}\b/i;
/** One comma-separated part of the address is the city itself: never a street, a hotel or a county named after it. */
const namesCity = (address: string, city: RegExp) => address.split(",").some((part) => city.test(part.trim()));

/** A full Eircode of any routing area (D6W is the one that is not a letter and two digits). */
const EIRCODE = /\b(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[AC-FHKNPRTV-Y0-9]{4}\b/i;

/**
 * What the address text alone says about one end of a journey. A city (or its airport) when the text
 * verifies it. "elsewhere" when the text is specific and is not that city: another airport, a full
 * postcode outside BT1 to BT17, or a full Eircode outside Dublin city. Null when it cannot be told:
 * a place held by its name only, or a street with no postcode.
 */
function cityFromText(address: string): CityEnd | "elsewhere" | null {
  const airport = quoteAirportNamedBy(address);
  if (airport) return airport === "DUB" ? "dublin" : airport === "BFS" || airport === "BHD" ? "belfast" : "elsewhere";
  const side = meterJurisdictionOf({ address });
  if (side === "NI") {
    // A full postcode decides; without one, the city has to be named.
    if (/\bBT\d{1,2}\s*\d[A-Z]{2}\b/i.test(address)) return BELFAST_CITY_DISTRICT.test(address) ? "belfast" : "elsewhere";
    return namesCity(address, /^belfast$/i) ? "belfast" : null;
  }
  if (side === "ROI") {
    // A full Eircode decides, as a full postcode does above: "Swords, K67 ..., Dublin" is not Dublin city
    // whatever follows it. Without one, the city has to be named.
    if (EIRCODE.test(address)) return DUBLIN_CITY_EIRCODE.test(address) ? "dublin" : "elsewhere";
    return namesCity(address, /^dublin(?: (?:[1-9]|1\d|2[0-4]|6w))?$/i) ? "dublin" : null;
  }
  return null;
}

/** What the server resolved each end of a quotation to when it priced it (QuickQuoteFareParts). */
export type ResolvedCityEnds = { pickupCity?: unknown; dropoffCity?: unknown };

/**
 * Belfast or Dublin for one end, or null. The text decides when it can. When it cannot tell, the
 * city the server resolved that address to counts (belfast-dublin-ends.ts: within 6 km of the city
 * centre, from the server's own lookup of the address text). What the text does say is never
 * overridden: not somewhere else it is specific about, and not the side of the border it names.
 * Where the text names one city and the server placed the address in the other, there is no figure.
 */
function belfastOrDublin(address: string, resolvedCity?: unknown): CityEnd | null {
  if (!String(address ?? "").trim()) return null;
  const fromText = cityFromText(address);
  if (fromText === "elsewhere") return null;
  const resolved = storedCityEnd(resolvedCity);
  // The words name one city and the server placed the address in the other: the two disagree, so no figure.
  if (fromText) return resolved && resolved !== fromText ? null : fromText;
  if (!resolved) return null;
  // An airport is verified by its name alone, above. Any other mention of one is left as it was.
  if (/\bairport\b/i.test(address)) return null;
  const side = meterJurisdictionOf({ address });
  if ((side === "ROI" && resolved === "belfast") || (side === "NI" && resolved === "dublin")) return null;
  return resolved;
}

/** By road, any Belfast and Dublin ends are about 150 to 190 km apart. Outside this, one end was not placed correctly. */
const BELFAST_DUBLIN_KM = { min: 130, max: 230 };

/**
 * A verified Belfast to Dublin or Dublin to Belfast journey, city or airport at each end: the only
 * cross-border journey given an illustration (owner, 29 Dec 2026). Every other one has no figure.
 *
 * 30 Dec 2026: a place held by its name only ("Belfast City Hall") could not be verified from its
 * text, so the owner's own Belfast to Dublin test got no figure. `resolved` is what the server
 * resolved each end to when it priced the journey, and is used only where the text cannot tell.
 */
export function isBelfastDublinJourney(
  journey: Pick<QuotationJourney, "pickupAddress" | "dropoffAddress">,
  routeDistanceKm: number | null | undefined,
  resolved?: ResolvedCityEnds | null,
): boolean {
  if (typeof routeDistanceKm !== "number" || !(routeDistanceKm >= BELFAST_DUBLIN_KM.min && routeDistanceKm <= BELFAST_DUBLIN_KM.max)) return false;
  const ends = [belfastOrDublin(journey.pickupAddress, resolved?.pickupCity), belfastOrDublin(journey.dropoffAddress, resolved?.dropoffCity)];
  return ends.includes("belfast") && ends.includes("dublin");
}

/**
 * What makes a quotation bookable now, established by the server when it is used
 * (workers/addresses/src/fare-explanation-eligibility.ts). A stored quotation does not say whether the
 * owner has to confirm it first, so this is always passed in and never guessed from the record.
 */
export type FareExplanationBasis = "instant" | "owner_approved";

/** The figures for one stored quotation, with what the wording needs from it. */
export type FareExplanation = QuoteClarity & {
  /** The customer's own journey: "Mon 18 Jan at 09:30", and the return when there is one. */
  when: string;
  /** The stored amount, exactly as quoted. */
  fixedFareLabel: string;
  returnJourney: boolean;
  outboundDate: string;
  /** Republic of Ireland meter rates over the same route (#1427), only when the owner's own switch for it allows. */
  irish: IrishMeterIllustration | null;
};

/**
 * The explanation for a stored Quick Quote, or null without a basis or when the quotation can no
 * longer be booked at its price. WhatsApp quotations, Olivia's quotations and the held price in the "Quote saved" email
 * are all Quick Quotes, so every channel states the same figures for the same quotation.
 */
export function explainQuickQuote(
  record: ExplainableQuotation,
  trigger: QuoteValueTrigger,
  options: { basis: FareExplanationBasis | null; now?: Date } & Partial<FareExplanationFigures>,
): FareExplanation | null {
  const now = options.now ?? new Date(Date.now());
  const j = record.journey;
  const parts = record.pricingSource === "website-pricing-engine" ? record.fareParts ?? null : null;
  const approved = options.basis === "instant" || options.basis === "owner_approved";
  if (!approved || record.specialPriceEnded || !quickQuoteStandsAt(record, now)) return null;
  // Belfast and Dublin have the owner's own setting; the other one is for journeys inside Northern Ireland.
  const dublinRoute = isBelfastDublinJourney(j, parts?.routeDistanceKm, parts);
  // On that verified journey, an end the server resolved to one of the two cities is in that city's
  // jurisdiction even when its text does not say so (a hotel held by its name).
  const side = (city: unknown) => (dublinRoute ? (storedCityEnd(city) === "belfast" ? "NI" : storedCityEnd(city) === "dublin" ? "ROI" : null) : null);
  const dublin = options.dublin ?? "omit";
  const clarity = buildQuoteClarity({
    trigger,
    journey: {
      ...pickQuotedJourneyFacts(j),
      returnDate: j.returnDate ?? null,
      returnTime: j.returnTime ?? null,
      passengers: j.passengers,
      pickupResolvedSide: side(parts?.pickupCity),
      dropoffResolvedSide: side(parts?.dropoffCity),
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
    meter: { crossBorder: dublinRoute && dublin !== "off" ? "illustration_both_ways" : "omit" },
    comparisonWhenFixedAbove: dublinRoute ? (dublin === "show" ? "show" : "omit") : options.whenAbove ?? "omit",
    now,
  });
  if (!clarity) return null;
  const irish = dublinRoute ? irishFigure(record, parts, clarity, options, now) : null;
  const when = [whenLabel(j.outboundDate, j.outboundTime), j.returnJourney ? whenLabel(j.returnDate, j.returnTime) : ""].filter(Boolean).join(" and ");
  return { ...clarity, when, fixedFareLabel: record.quotedAmountLabel, returnJourney: j.returnJourney === true, outboundDate: j.outboundDate ?? "", irish };
}

/**
 * The Irish illustration for a verified Belfast and Dublin quotation, on the same passenger route and
 * dates as the Northern Ireland one, and independent of it: each has its own switch and its own rule.
 */
function irishFigure(
  record: ExplainableQuotation,
  parts: ExplainableQuotation["fareParts"] | null,
  clarity: QuoteClarity,
  options: Partial<FareExplanationFigures>,
  now: Date,
): IrishMeterIllustration | null {
  const mode = options.irish ?? "off";
  const j = record.journey;
  if (mode === "off" || !parts || isExecutiveVehicle(j.vehicleType)) return null;
  const illustration = buildIrishMeterIllustration({
    legs: [
      { date: j.outboundDate, time: j.outboundTime, airportCollection: Boolean(clarity.benefits.pickupAirport) },
      ...(j.returnJourney ? [{ date: j.returnDate, time: j.returnTime, airportCollection: Boolean(clarity.benefits.dropoffAirport) }] : []),
    ],
    distanceKm: parts.routeDistanceKm,
    durationMinutes: parts.routeDurationMinutes,
    rate: usableEurGbpRate(options.eurGbp, now),
  });
  return illustration && irishIllustrationAllowed(mode, illustration, record.quotedAmount) ? illustration : null;
}

// ---------------------------------------------------------------------------
// Wording for each channel: short, and led by the numbers (owner, 29 Dec 2026, 22:25)
// ---------------------------------------------------------------------------

/** WhatsApp's limit for a message that carries the Book now button. */
export const FARE_EXPLANATION_WHATSAPP_MAX = 1024;

export type BookNowOffer = {
  percent: number;
  /** The offered price, exactly as the existing offer quotes it. */
  amountLabel: string;
  previousAmountLabel?: string;
};

/** "Mon 18 Jan at 09:30" */
function whenLabel(date: string | undefined, time: string | undefined): string {
  const day = new Date(`${date}T12:00:00Z`);
  if (!time || Number.isNaN(day.getTime())) return "";
  return `${day.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).replace(",", "")} at ${time}`;
}

const shortNotice = (explanation: FareExplanation) => explanation.message.reassurance.includes(DRIVER_DETAILS_SHORT_NOTICE);

/** The website box, in the owner's design of 30 Dec 2026. */
const GUARANTEE_POINT = "Guaranteed collection once confirmed";
/** WhatsApp and email also say the service is 24/7 (owner, 29 Dec 2026); the collection is still only guaranteed once confirmed. */
const SERVICE_POINT = "24/7 service · guaranteed collection once confirmed";
const TRAFFIC_POINT = "No extra charge for traffic";
const driverDetails = (explanation: FareExplanation) =>
  shortNotice(explanation) ? "contact details sent once your driver is assigned" : "contact details normally 24 hours before pickup";
const driverPoint = (explanation: FareExplanation) => `Driver’s ${driverDetails(explanation)}`;
/** Short ticks, not paragraphs (owner, 30 Dec 2026). The guarantee is only ever of a confirmed booking. */
const fareExplanationPoints = (explanation: FareExplanation) => [SERVICE_POINT, driverPoint(explanation), TRAFFIC_POINT];
const ticks = (points: string[]) => points.map((point) => `✓ ${point}`).join("\n");

function fixedFareLine(explanation: FareExplanation, bold: (text: string) => string): string {
  const legs = explanation.legs?.ok ? ` (outbound ${explanation.legs.outbound.amountLabel}, return ${explanation.legs.return.amountLabel})` : "";
  return `Your fixed${explanation.returnJourney ? " return" : ""} fare: ${bold(explanation.fixedFareLabel)}${legs}`;
}

const starred = (text: string) => `*${text}*`;
const paragraphs = (parts: string[]) => parts.filter(Boolean).join("\n\n");

const legAmounts = (explanation: FareExplanation) =>
  explanation.legs?.ok ? `Outbound ${explanation.legs.outbound.amountLabel}; return ${explanation.legs.return.amountLabel}.` : "";
const comparisonText = (explanation: FareExplanation) => {
  const card = buildFareComparisonCard(explanation);
  return card ? fareComparisonLines(card, starred).join("\n") : "";
};

/**
 * WhatsApp reply to "that's too expensive". With the existing one-time offer, its own sentence is
 * used word for word in place of the plain price. The Book now button (or link) goes with it.
 */
export function buildPriceObjectionText(explanation: FareExplanation, offer?: BookNowOffer | null): string {
  const legs = legAmounts(explanation);
  const price = offer
    ? `If you book now, I can give you *${offer.percent}% off* — your new price is *${offer.amountLabel}*` +
      `${offer.previousAmountLabel ? ` (was ${offer.previousAmountLabel})` : ""} 🎉${legs ? `\n${legs}` : ""}`
    : fixedFareLine(explanation, starred);
  return paragraphs(["I understand.", price, comparisonText(explanation), explanation.message.outOfArea, ticks(fareExplanationPoints(explanation))]);
}

/** The explanation inside the owner's own copyable reply, which has the price's link and expiry itself. */
export function buildFestiveQuotationNote(explanation: FareExplanation): string {
  return paragraphs([fixedFareLine(explanation, starred), comparisonText(explanation), explanation.message.outOfArea, ticks(fareExplanationPoints(explanation))]);
}

/**
 * What follows a festive WhatsApp quotation that could not carry the comparison itself (picture
 * quotations switched off or refused, or the longest addresses). The quotation above has the Book now
 * link, so this has none; it repeats the price only beside the figure it is compared with.
 */
export function buildFestiveFollowOnNote(explanation: FareExplanation, validUntil?: string | null): string {
  const comparison = comparisonText(explanation);
  return paragraphs([
    comparison && fixedFareLine(explanation, starred),
    comparison,
    explanation.message.outOfArea,
    ticks([SERVICE_POINT, driverPoint(explanation)]),
    validUntil ? `Your quote above is valid until ${validUntil}.` : "",
  ]);
}

/** The comparison for the one WhatsApp quotation message: its picture and its caption (#1416). */
export function buildQuoteCardFareComparison(explanation: FareExplanation, expiresAt?: string | null): QuoteCardFareComparison {
  return {
    comparison: buildFareComparisonCard(explanation),
    legs: legAmounts(explanation),
    // "Fixed fare – no extra charge for traffic" is already under What's included.
    points: [SERVICE_POINT],
    driverDetails: driverDetails(explanation),
    note: explanation.message.outOfArea,
    expiresAt: expiresAt ?? null,
  };
}

/** The box in the branded "Quote saved" email, shown under its Book now button. */
export function buildFareExplanationEmailBox(explanation: FareExplanation): FareComparisonEmailBox {
  const comparison = buildFareComparisonCard(explanation);
  return {
    title: comparison ? "Fixed fare vs metered fare" : "Book with confidence",
    fixedFareLabel: explanation.fixedFareLabel,
    comparison,
    details: [legAmounts(explanation), explanation.message.outOfArea].filter(Boolean),
    points: fareExplanationPoints(explanation),
  };
}

const FESTIVE_DAYS: Record<string, string> = { "12-24": "Christmas Eve", "12-25": "Christmas Day", "12-31": "New Year’s Eve", "01-01": "New Year’s Day" };

/** "New Year’s Day tariff" only when the Christmas and New Year rate is the one that applies; otherwise the rate that does. */
function tariffWords(tariff: string, date: string, returnJourney: boolean): string {
  const named = /^Rate (\d) \((.+)\)$/.exec(tariff);
  if (!named) return tariff; // "Rate 4 out and Rate 1 back", or a journey close to a change of rate
  const words = (named[1] === "4" && !returnJourney && FESTIVE_DAYS[date.slice(5)]) || named[2]!;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} tariff`;
}

const IRISH_RATE_NAMES: Record<IrishMeterRateId, string> = { standard: "Standard", premium: "Premium", special: "Special" };
/** "Premium rate", "Standard to Premium rate"; a return at different rates names each journey's. */
function irishRateWords(rates: IrishMeterRateId[][]): string {
  const named = rates.map((leg) => (leg.length > 1 ? `${IRISH_RATE_NAMES[leg[0]!]} to ${IRISH_RATE_NAMES[leg[leg.length - 1]!]}` : IRISH_RATE_NAMES[leg[0]!]));
  return named.length > 1 && named[0] !== named[1] ? `${named[0]} rate out, ${named[1]} rate back` : `${named[0]} rate`;
}
const span = (sign: string, low: number, high: number) => (low === high ? `${sign}${low}` : `${sign}${low}–${sign}${high}`);

function buildIrishComparisonCard(irish: IrishMeterIllustration): FareComparisonCard {
  const both = irish.rates.length > 1;
  return {
    label: `Illustrative Irish metered fare${both ? ", both journeys" : ""}`,
    // Pounds first and the euro small (owner, 30 Dec 2026, 22:47). Without an exchange rate only the euro is known.
    range: irish.pounds ? span("£", irish.pounds.low, irish.pounds.high) : span("€", irish.lowEuro, irish.highEuro),
    ...(irish.pounds ? { euro: span("€", irish.lowEuro, irish.highEuro) } : {}),
    basis: `${irishRateWords(irish.rates)} · 0–${irish.waitingMinutes} min waiting${both ? " each way" : ""}`,
    notes: [
      "Irish rates, whole route: illustration, not a cross-border fare.",
      "Excludes booking and passenger fees, tolls and airport charges.",
      irish.pounds ? `${IRISH_POUNDS_NOTE} ${rateDay(irish.pounds.rateDate)}.` : "",
    ].filter(Boolean),
  };
}
/** "30 Dec": never more than a week old. */
const rateDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** The comparison for one quotation, or null when there is no figure to give. One source for every channel that shows it. */
export function buildFareComparisonCard(explanation: FareExplanation): FareComparisonCard | null {
  const ni = buildNiComparisonCard(explanation);
  const irish = explanation.irish ? buildIrishComparisonCard(explanation.irish) : null;
  return ni && irish ? { ...ni, also: irish } : ni ?? irish;
}

function buildNiComparisonCard(explanation: FareExplanation): FareComparisonCard | null {
  const facts = explanation.message.comparisonFacts;
  if (!facts || facts.scope !== "quotation") return null;
  const illustration = facts.basis === "cross_border_illustration";
  const each = facts.journeys > 1 ? " each way" : "";
  const waiting = facts.highDelayMinutes > 0 ? `0–${facts.highDelayMinutes} min waiting${each}` : "no extra waiting";
  return {
    label: `${illustration ? "Illustrative" : "Estimated"} NI metered fare${facts.journeys > 1 ? ", both journeys" : ""}`,
    range: facts.rangeLabel.replace(/^around /, ""),
    basis: `${tariffWords(facts.tariff, explanation.outboundDate, explanation.returnJourney)} · ${waiting}`,
    notes: [
      illustration ? "NI tariff illustration only, not a cross-border fare." : "",
      facts.charges === "left_out" || facts.charges === "left_out_in_our_fare" ? "Excludes tolls and airport charges." : `Includes ${facts.verifiedCharges}.`,
      facts.extraPassengerCharge ? "Includes the meter’s £1 for each passenger after the fourth." : "",
    ].filter(Boolean),
  };
}

/**
 * The "Fixed fare vs metered fare" box on the website's quote screen (#1405; owner's design, 30 Dec
 * 2026), or null when there is no figure: the price and the page's own benefits are already there.
 * The words are the server's. The page only decides whether its price is still the one named here.
 */
export function buildWebsiteFareComparison(
  explanation: FareExplanation,
  binding: { totalGbp: number; validUntil: string },
): WebsiteFareComparison | null {
  const card = buildFareComparisonCard(explanation);
  return card && { totalPence: Math.round(binding.totalGbp * 100), validUntil: binding.validUntil, ...card, points: [GUARANTEE_POINT, TRAFFIC_POINT] };
}

/** What Olivia adds to a festive quotation. The price has just been said, so it is not repeated. */
export function buildFestiveQuotationSpoken(explanation: FareExplanation): string {
  return quoteValueSpokenBrief(explanation.message, irishSpoken(explanation.irish));
}

/** What Olivia says once if the caller finds it dear. Kept short: calls are charged. */
export function buildPriceObjectionSpoken(explanation: FareExplanation): string {
  return `I understand. ${quoteValueSpokenBrief(explanation.message, irishSpoken(explanation.irish))}`;
}

/** The Irish illustration as it is spoken: said to be an example first, and not a real cross-border fare last. */
function irishSpoken(irish: IrishMeterIllustration | null): string {
  if (!irish) return "";
  const range = (low: number, high: number) => (low === high ? `${low}` : `${low} to ${high}`);
  const both = irish.rates.length > 1;
  const euro = `${range(irish.lowEuro, irish.highEuro)} euro`;
  const amount = irish.pounds ? `${range(irish.pounds.low, irish.pounds.high)} pounds${both ? " for both journeys" : ""}, that's ${euro}` : `${euro}${both ? " for both journeys" : ""}`;
  return (
    `As an example only, Republic of Ireland meter rates over the whole route would be around ${amount}, ` +
    `at the ${irishRateWords(irish.rates).toLowerCase()}, with up to ${irish.waitingMinutes} minutes' waiting${both ? " each way" : ""}, before booking and passenger fees, tolls and airport charges. That isn't an actual cross-border fare.`
  );
}
