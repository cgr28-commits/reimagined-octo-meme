/**
 * The WhatsApp quotation as one message: a branded picture, the details and benefits as ordinary
 * text, and a "Book now" button (owner-approved Design 3, 19 Dec 2026).
 *
 * - The picture carries the logo, the route, the date, the time and the fixed fare. It is drawn
 *   here (shared/quote-card-render.ts): nothing is fetched, and no picture is ever given a web
 *   address. It names places at town level only, never a house number or a person.
 * - The text under it repeats everything, so it is the accessible alternative and is what the
 *   customer still gets if the picture cannot be made or sent.
 * - Benefits come from the one shared source (shared/quote-benefits.ts).
 */
import { ESTATE_CUSTOMER_NAME, EXECUTIVE_CUSTOMER_NAME, MINIBUS_CUSTOMER_NAME, SALOON_CUSTOMER_NAME } from "./vehicle-display";
import { QUOTE_CARD_LOGO } from "./quote-card-logo";
import {
  QuoteCardCanvas,
  ellipsizeQuoteCardText,
  measureQuoteCardText,
  roundedRectContour,
  quoteCardColor,
  type QuoteCardColor,
  type QuoteCardContour,
  type QuoteCardWeight,
} from "./quote-card-render";
import { quoteBenefitsForQuotedJourney, type QuotedJourneyFacts } from "./quote-benefits";
import { fareComparisonLines, shortFareComparisonLines, type FareComparisonCard, type QuoteCardFareComparison } from "./fare-comparison-card";

export const QUOTE_CARD_WIDTH = 1200;
export const QUOTE_CARD_HEIGHT = 628;
/** No text in the picture is drawn smaller than this (about 10 points in a WhatsApp bubble). */
export const QUOTE_CARD_MIN_TEXT = 36;

const NAVY = quoteCardColor("#071C38");
const EMERALD = quoteCardColor("#2FBF4A");
const WHITE = quoteCardColor("#FFFFFF");
const MUTED = quoteCardColor("#C9D4E2");
/** A lighter navy hairline so the picture keeps an edge inside WhatsApp's dark-mode bubble. */
const EDGE = quoteCardColor("#274B78");

/** The two price tiles, as on the website and in the email. */
const OUR_TILE = quoteCardColor("#EFF9F1");
const METER_TILE = quoteCardColor("#F8FAFC");
const DEEP_GREEN = quoteCardColor("#16703A");

const PAD = 56;
const BAND_TOP = 458;
const AIRPORT_NAMES: Record<string, string> = {
  BFS: "Belfast International Airport",
  BHD: "Belfast City Airport",
  DUB: "Dublin Airport",
  LDY: "City of Derry Airport",
};

export type QuoteCardJourney = QuotedJourneyFacts & {
  returnDate?: string | null;
  returnTime?: string | null;
  passengers?: number | null;
  suitcases?: number | null;
  vehicleChoice?: string | null;
};

export type QuoteCardTimeKind = "flight-lands" | "collection" | "time";
export type QuoteCardLeg = { heading: string | null; dateLabel: string; timeLabel: string | null; timeKind: QuoteCardTimeKind };
export type QuoteCardFacts = {
  fareLabel: string;
  fareCaption: string;
  from: string;
  to: string;
  returnJourney: boolean;
  legs: QuoteCardLeg[];
  partyLabel: string;
  vehicleLabel: string;
  /**
   * Booking picture cards only (20 Dec 2026): the big right-hand words are a status ("On the way")
   * rather than a fare, so they may be drawn smaller. Omitted for the quotation: 216 down to 96.
   */
  fareSizes?: { max: number; min: number };
  /** Booking picture cards only: further muted lines under the party (a flight, a driver). */
  extraLines?: string[];
  /** Festive dates only (#1416): the metered fare beside the fixed one. Omitted: the picture is as before. */
  comparison?: FareComparisonCard | null;
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2027-01-12" becomes "Tue 12 Jan". Anything else is returned unchanged. */
export function quoteCardDateLabel(date: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((date ?? "").trim());
  if (!match) return (date ?? "").trim();
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(parsed.getTime())) return (date ?? "").trim();
  return `${WEEKDAYS[parsed.getUTCDay()]} ${parsed.getUTCDate()} ${MONTHS[parsed.getUTCMonth()]}`;
}

const POSTCODE = /\b(?:[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}|[AC-FHKNPRTV-Y]\d{2}\s?[AC-FHKNPRTV-Y0-9]{4})\b/gi;
const COUNTRY = /^(uk|united kingdom|northern ireland|ireland|republic of ireland|co\.? [a-z]+|county [a-z]+)$/i;

/**
 * A short place name for the picture. An airport is named in full. A home or street address is
 * reduced to its town or area, so the picture never shows a house number. A named place (a hotel,
 * a station) keeps its name.
 */
export function quoteCardPlaceLabel(address: string | null | undefined, airportCode?: string | null): string {
  if (airportCode && AIRPORT_NAMES[airportCode]) return AIRPORT_NAMES[airportCode]!;
  const parts = (address ?? "")
    .split(",")
    .map((part) => part.replace(POSTCODE, "").replace(/\s+/g, " ").trim())
    .filter((part) => part && !COUNTRY.test(part));
  if (!parts.length) return "Your address";
  // Skip every part that opens with a flat or house number; the first part that does not is the place.
  const streetLevel = (part: string) => /^(flat|apartment|apt|unit|no\.?)?\s*\d/i.test(part);
  return parts.find((part) => !streetLevel(part)) ?? "Your address";
}

/**
 * The vehicle the fare was priced for (the customer's choice only when that is not on record).
 * Nothing is shown when it is unknown: a quotation must never name a vehicle it was not priced for.
 */
function vehicleLabel(journey: QuoteCardJourney): string {
  const raw = (journey.vehicleType?.trim() || journey.vehicleChoice?.trim() || "").toLowerCase();
  if (/business|executive/.test(raw)) return EXECUTIVE_CUSTOMER_NAME;
  if (/minibus|[78]|seven|eight/.test(raw)) return MINIBUS_CUSTOMER_NAME;
  if (/estate/.test(raw)) return ESTATE_CUSTOMER_NAME;
  if (/saloon/.test(raw)) return SALOON_CUSTOMER_NAME;
  return "";
}

function count(value: number | null | undefined, one: string, many: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return `${value} ${value === 1 ? one : many}`;
}

/** What the picture and the message say about a priced journey. */
export function buildQuoteCardFacts(journey: QuoteCardJourney, amountLabel: string, now: Date = new Date()): QuoteCardFacts {
  const benefits = quoteBenefitsForQuotedJourney(journey, now);
  // The addresses decide. Only when a flag claims an airport pickup at an address that is not one
  // ("unverified") is the time left unlabelled, rather than risk calling a collection a landing.
  const kind = (airportPickup: boolean): QuoteCardTimeKind =>
    airportPickup ? "flight-lands" : benefits.waiting === "unverified" ? "time" : "collection";
  const returnJourney = journey.returnJourney === true;
  const legs: QuoteCardLeg[] = [];
  if (journey.outboundDate) {
    legs.push({
      heading: returnJourney ? "Out" : null,
      dateLabel: quoteCardDateLabel(journey.outboundDate),
      timeLabel: journey.outboundTime?.trim() || null,
      timeKind: kind(benefits.pickupAirport !== null),
    });
    if (returnJourney && journey.returnDate) {
      legs.push({
        heading: "Back",
        dateLabel: quoteCardDateLabel(journey.returnDate),
        timeLabel: journey.returnTime?.trim() || null,
        timeKind: kind(benefits.dropoffAirport !== null),
      });
    }
  }
  const party = [count(journey.passengers, "passenger", "passengers"), count(journey.suitcases, "suitcase", "suitcases")].filter(Boolean);
  return {
    fareLabel: amountLabel.trim(),
    fareCaption: returnJourney ? "FIXED RETURN FARE" : "FIXED FARE",
    from: quoteCardPlaceLabel(journey.pickupAddress, benefits.pickupAirport),
    to: quoteCardPlaceLabel(journey.dropoffAddress, benefits.dropoffAirport),
    returnJourney,
    legs,
    partyLabel: party.join(" · "),
    vehicleLabel: vehicleLabel(journey),
  };
}

export function quoteCardTimeLine(leg: QuoteCardLeg): string | null {
  if (!leg.timeLabel) return null;
  if (leg.timeKind === "flight-lands") return `Flight lands ${leg.timeLabel}`;
  if (leg.timeKind === "collection") return `Collection ${leg.timeLabel}`;
  return `Time ${leg.timeLabel}`;
}

export type QuoteCardTextItem = {
  role: string;
  text: string;
  x: number;
  baseline: number;
  weight: QuoteCardWeight;
  size: number;
  color: QuoteCardColor;
  align: "left" | "right";
  letterSpacing: number;
  width: number;
  maxWidth: number;
};
export type QuoteCardArrow = { x: number; y: number; length: number; size: number; double: boolean };
export type QuoteCardTile = { x: number; y: number; width: number; height: number; color: QuoteCardColor };
export type QuoteCardLayout = { texts: QuoteCardTextItem[]; arrows: QuoteCardArrow[]; tiles?: QuoteCardTile[] };

/** Largest size from `max` down to `min` at which the text fits; at `min` it is cut with an ellipsis. */
function fit(text: string, weight: QuoteCardWeight, max: number, min: number, maxWidth: number, letterSpacing = 0): { text: string; size: number; width: number } {
  for (let size = max; size >= min; size -= 2) {
    const width = measureQuoteCardText(text, weight, size, letterSpacing);
    if (width <= maxWidth) return { text, size, width };
  }
  const cut = ellipsizeQuoteCardText(text, weight, min, maxWidth);
  return { text: cut, size: min, width: measureQuoteCardText(cut, weight, min, letterSpacing) };
}

type PushText = (role: string, fitted: { text: string; size: number; width: number }, x: number, baseline: number, weight: QuoteCardWeight, color: QuoteCardColor, align: "left" | "right", maxWidth: number, letterSpacing?: number) => void;

const COMPARISON_LOGO_WIDTH = 380;

/**
 * The picture with the comparison (#1416): the date and time beside the logo, the two prices as tiles, and
 * under them the tariff, the waiting and what the figure is not. Same size and route band as the ordinary
 * picture, because that shape is known to show whole in WhatsApp. Null when any of those words would have to
 * be cut or drawn too small: the ordinary picture is then used, and the caption carries the comparison.
 */
function layoutComparisonCard(facts: QuoteCardFacts, card: FareComparisonCard): QuoteCardLayout | null {
  const texts: QuoteCardTextItem[] = [];
  const arrows: QuoteCardArrow[] = [];
  const tiles: QuoteCardTile[] = [];
  const right = QUOTE_CARD_WIDTH - PAD;
  let whole = true;
  const push = (role: string, text: string, max: number, min: number, x: number, baseline: number, weight: QuoteCardWeight, color: QuoteCardColor, align: "left" | "right", maxWidth: number) => {
    const fitted = fit(text, weight, max, min, maxWidth);
    if (fitted.text !== text || fitted.width > maxWidth) whole = false;
    texts.push({ role, text: fitted.text, x, baseline, weight, size: fitted.size, color, align, letterSpacing: 0, width: fitted.width, maxWidth });
  };

  const whenMax = QUOTE_CARD_WIDTH - 2 * PAD - COMPARISON_LOGO_WIDTH - 40;
  const [first, second] = facts.legs;
  if (!first) return null; // a festive comparison always has a date
  const when = second
    ? [`Out ${first.dateLabel} ${first.timeLabel ?? ""}`.trim(), `Back ${second.dateLabel} ${second.timeLabel ?? ""}`.trim()]
    : [first.dateLabel, quoteCardTimeLine(first) ?? ""];
  push("when-0", when[0]!, 40, QUOTE_CARD_MIN_TEXT, right, 68, 600, WHITE, "right", whenMax);
  if (when[1]) push("when-1", when[1], 40, QUOTE_CARD_MIN_TEXT, right, 116, 600, WHITE, "right", whenMax);

  const top = 140;
  const height = 162;
  const inset = 28;
  const gap = 20;
  const left = { x: PAD, width: 392 };
  const other = { x: PAD + left.width + gap, width: QUOTE_CARD_WIDTH - 2 * PAD - left.width - gap };
  tiles.push({ x: left.x, y: top, width: left.width, height, color: OUR_TILE }, { x: other.x, y: top, width: other.width, height, color: METER_TILE });
  push("fixed-label", facts.returnJourney ? "Fixed return fare" : "Your fixed fare", 40, QUOTE_CARD_MIN_TEXT, left.x + inset, top + 52, 600, NAVY, "left", left.width - 2 * inset);
  push("fare", facts.fareLabel, 92, 56, left.x + inset, top + 136, 800, DEEP_GREEN, "left", left.width - 2 * inset);
  push("meter-label", card.label.replace(/, both journeys$/, ""), 40, QUOTE_CARD_MIN_TEXT, other.x + inset, top + 52, 600, NAVY, "left", other.width - 2 * inset);
  push("meter-range", card.range, 92, 56, other.x + inset, top + 136, 800, NAVY, "left", other.width - 2 * inset);

  // The picture has room for one metered figure. With both, it is the Northern Ireland one, as before, and
  // the caption gives both (#1427).
  const under = [card.basis, ...card.notes.map((note) => note.replace(/\.$/, ""))];
  if (under.length > 3) return null;
  const start = under.length === 3 ? 348 : 366;
  under.forEach((text, index) => push(`under-${index}`, text, 36, QUOTE_CARD_MIN_TEXT, PAD, start + index * 41, index ? 600 : 800, index ? MUTED : WHITE, "left", QUOTE_CARD_WIDTH - 2 * PAD));

  layoutRouteBand(facts, texts, arrows);
  return whole ? { texts, arrows, tiles } : null;
}

/** Where everything goes. Pure, so the fit of long names and big fares can be checked without drawing. */
export function layoutQuoteCard(facts: QuoteCardFacts): QuoteCardLayout {
  const compared = facts.comparison ? layoutComparisonCard(facts, facts.comparison) : null;
  if (compared) return compared;
  const texts: QuoteCardTextItem[] = [];
  const arrows: QuoteCardArrow[] = [];
  const right = QUOTE_CARD_WIDTH - PAD;
  const push = (role: string, fitted: { text: string; size: number; width: number }, x: number, baseline: number, weight: QuoteCardWeight, color: QuoteCardColor, align: "left" | "right", maxWidth: number, letterSpacing = 0) =>
    texts.push({ role, text: fitted.text, x, baseline, weight, size: fitted.size, color, align, letterSpacing, width: fitted.width, maxWidth });

  // Right: caption, the fare, the vehicle.
  const captionMax = QUOTE_CARD_WIDTH - PAD - 560;
  push("fare-caption", fit(facts.fareCaption, 800, 40, QUOTE_CARD_MIN_TEXT, captionMax, 4), right, 96, 800, EMERALD, "right", captionMax, 4);
  const fareMax = 470;
  const fare = fit(facts.fareLabel, 800, facts.fareSizes?.max ?? 216, facts.fareSizes?.min ?? 96, fareMax);
  const fareBaseline = 128 + Math.round(fare.size * 0.72);
  push("fare", fare, right, fareBaseline, 800, WHITE, "right", fareMax);
  const vehicle = fit(facts.vehicleLabel, 600, 42, QUOTE_CARD_MIN_TEXT, fareMax);
  if (facts.vehicleLabel) push("vehicle", vehicle, right, Math.min(fareBaseline + 64, BAND_TOP - 28), 600, MUTED, "right", fareMax);

  // Left: the date and time of each leg, then the party.
  const leftMax = right - Math.max(fare.width, vehicle.width) - 44 - PAD;
  const lines: { role: string; text: string; weight: QuoteCardWeight; size: number; color: QuoteCardColor }[] = [];
  const two = facts.legs.length > 1;
  if (!facts.legs.length) {
    lines.push({ role: "date", text: "Choose your date and time", weight: 800, size: 46, color: WHITE });
    lines.push({ role: "time", text: "when you book", weight: 600, size: 42, color: MUTED });
  }
  facts.legs.forEach((leg, index) => {
    lines.push({ role: `date-${index}`, text: leg.heading ? `${leg.heading} · ${leg.dateLabel}` : leg.dateLabel, weight: 600, size: two ? 38 : 46, color: MUTED });
    const time = quoteCardTimeLine(leg);
    if (time) lines.push({ role: `time-${index}`, text: time, weight: 800, size: two ? 44 : 56, color: WHITE });
  });
  if (facts.partyLabel) lines.push({ role: "party", text: facts.partyLabel, weight: 600, size: two ? 38 : 42, color: MUTED });
  (facts.extraLines ?? []).forEach((text, index) => {
    if (text.trim()) lines.push({ role: `extra-${index}`, text: text.trim(), weight: 600, size: two ? 36 : 40, color: MUTED });
  });
  const fitted = lines.map((line) => ({ line, fitted: fit(line.text, line.weight, line.size, QUOTE_CARD_MIN_TEXT, leftMax) }));
  const lineHeight = (size: number, role: string) => Math.round(size * (role.startsWith("time") ? 1.42 : 1.3));
  const areaTop = 156;
  const areaBottom = BAND_TOP - 18;
  // Booking cards: an extra line that does not fit above the band is left off (it is in the text).
  const heightOf = () => fitted.reduce((sum, item) => sum + lineHeight(item.fitted.size, item.line.role), 0);
  while (heightOf() > areaBottom - areaTop && fitted.length && fitted[fitted.length - 1]!.line.role.startsWith("extra-")) fitted.pop();
  const blockHeight = heightOf();
  let top = areaTop + Math.max(0, Math.round((areaBottom - areaTop - blockHeight) / 2));
  for (const item of fitted) {
    const height = lineHeight(item.fitted.size, item.line.role);
    push(item.line.role, item.fitted, PAD, top + Math.round(item.fitted.size * 0.86), item.line.weight, item.line.color, "left", leftMax);
    top += height;
  }

  layoutRouteBand(facts, texts, arrows);
  return { texts, arrows };
}

/** Bottom band: the route, as large as it will go. */
function layoutRouteBand(facts: QuoteCardFacts, texts: QuoteCardTextItem[], arrows: QuoteCardArrow[]): void {
  const push: PushText = (role, fitted, x, baseline, weight, color, align, maxWidth, letterSpacing = 0) =>
    texts.push({ role, text: fitted.text, x, baseline, weight, size: fitted.size, color, align, letterSpacing, width: fitted.width, maxWidth });
  const bandMax = QUOTE_CARD_WIDTH - 2 * PAD;
  const arrowLength = (size: number) => Math.round(size * 1.05);
  const gap = (size: number) => Math.round(size * 0.42);
  let placed = false;
  for (let size = 60; size >= 46 && !placed; size -= 2) {
    const fromWidth = measureQuoteCardText(facts.from, 800, size);
    const toWidth = measureQuoteCardText(facts.to, 800, size);
    if (fromWidth + toWidth + arrowLength(size) + 2 * gap(size) > bandMax) continue;
    const baseline = BAND_TOP + 85 + Math.round(size * 0.36);
    push("route-from", { text: facts.from, size, width: fromWidth }, PAD, baseline, 800, NAVY, "left", bandMax);
    arrows.push({ x: PAD + fromWidth + gap(size), y: baseline - size * 0.36, length: arrowLength(size), size, double: facts.returnJourney });
    push("route-to", { text: facts.to, size, width: toWidth }, PAD + fromWidth + arrowLength(size) + 2 * gap(size), baseline, 800, NAVY, "left", bandMax);
    placed = true;
  }
  if (!placed) {
    const from = fit(facts.from, 800, 54, 40, bandMax);
    const size = Math.min(from.size, fit(facts.to, 800, 54, 40, bandMax - arrowLength(54) - gap(54)).size);
    const fromLine = fit(facts.from, 800, size, size, bandMax);
    const toMax = bandMax - arrowLength(size) - gap(size);
    const toLine = fit(facts.to, 800, size, size, toMax);
    const first = BAND_TOP + 30 + Math.round(size * 0.74);
    const second = first + Math.round(size * 1.24);
    push("route-from", fromLine, PAD, first, 800, NAVY, "left", bandMax);
    arrows.push({ x: PAD, y: second - size * 0.36, length: arrowLength(size), size, double: facts.returnJourney });
    push("route-to", toLine, PAD + arrowLength(size) + gap(size), second, 800, NAVY, "left", toMax);
  }
}

function arrowContours(arrow: QuoteCardArrow): QuoteCardContour[] {
  const t = arrow.size * 0.115;
  const head = arrow.size * 0.34;
  const { x, y, length } = arrow;
  const shaftStart = arrow.double ? x + head * 0.7 : x;
  const shaftEnd = x + length - head * 0.7;
  const contours: QuoteCardContour[] = [[shaftStart, y - t / 2, shaftEnd, y - t / 2, shaftEnd, y + t / 2, shaftStart, y + t / 2]];
  contours.push([x + length, y, x + length - head, y - head * 0.78, x + length - head, y + head * 0.78]);
  if (arrow.double) contours.push([x, y, x + head, y + head * 0.78, x + head, y - head * 0.78]);
  return contours;
}

/** Draws the picture. */
export function drawQuoteCard(facts: QuoteCardFacts): QuoteCardCanvas {
  const canvas = new QuoteCardCanvas(QUOTE_CARD_WIDTH, QUOTE_CARD_HEIGHT, NAVY);
  canvas.fillRect(0, 0, QUOTE_CARD_WIDTH, 4, EDGE);
  canvas.fillRect(0, 0, 4, BAND_TOP, EDGE);
  canvas.fillRect(QUOTE_CARD_WIDTH - 4, 0, 4, BAND_TOP, EDGE);
  canvas.fillRect(0, BAND_TOP, QUOTE_CARD_WIDTH, QUOTE_CARD_HEIGHT - BAND_TOP, EMERALD);

  const layout = layoutQuoteCard(facts);
  const logoWidth = layout.tiles ? COMPARISON_LOGO_WIDTH : 470;
  const scale = logoWidth / QUOTE_CARD_LOGO.width;
  for (const shape of QUOTE_CARD_LOGO.shapes) {
    const contours = shape.contours.map((contour) => contour.map((value, index) => (index % 2 === 0 ? PAD + value * scale : 40 + value * scale)));
    canvas.fill(contours, quoteCardColor(shape.fill), { evenOdd: true });
  }

  for (const tile of layout.tiles ?? []) canvas.fill([roundedRectContour(tile.x, tile.y, tile.width, tile.height, 22)], tile.color);
  for (const item of layout.texts) {
    canvas.text(item.text, item.x, item.baseline, { weight: item.weight, size: item.size, color: item.color, align: item.align, letterSpacing: item.letterSpacing });
  }
  for (const arrow of layout.arrows) {
    for (const contour of arrowContours(arrow)) canvas.fill([contour], NAVY);
  }
  return canvas;
}

export async function renderQuoteCardPng(facts: QuoteCardFacts): Promise<Uint8Array> {
  return drawQuoteCard(facts).toPng();
}

// ---------------------------------------------------------------------------------------------
// The message that carries the picture.

export const QUOTE_CARD_BODY_MAX = 1024;
export const QUOTE_CARD_FOOTER_MAX = 60;
export const QUOTE_CARD_BUTTON_MAX = 20;
export const QUOTE_CARD_BUTTON_LABEL = "Book now";

export type QuoteCardMessageInput = {
  amountLabel: string;
  journey: QuoteCardJourney;
  now?: Date;
  /** How long the booking link lasts (24, or 2 for pickups under 24 hours away). */
  linkHours: number;
  /** Sentences today's quotation already sends in special cases: short notice, request only. */
  notes?: string[];
  /** Festive dates only (#1416): the comparison, carried by this one message instead of a second one. */
  fareComparison?: QuoteCardFareComparison | null;
  /** A promotional offer that goes with this quotation (#1458). amountLabel is then the offer's price. */
  offer?: QuoteCardOffer | null;
};

/** Said in the one quotation message: first the offer, its amounts and its deadline, and after the benefits what it covers. */
export type QuoteCardOffer = { lead: string; terms: string; originalLabel: string };
const OFFER_FOOTER = "Tap Book now to pay securely.";

/** The picture with an offer: the price to pay, and the ordinary one it is instead of. */
export function withQuoteCardOffer(facts: QuoteCardFacts, offer: QuoteCardOffer | null | undefined): QuoteCardFacts {
  return offer ? { ...facts, fareCaption: "YOUR OFFER PRICE", vehicleLabel: [facts.vehicleLabel, `was ${offer.originalLabel}`].filter(Boolean).join(" · ") } : facts;
}

/** "Thu 31 Dec 14:30", UK time: when the stored quotation ends. */
export function quoteCardValidUntil(expiresAt: string | null | undefined): string | null {
  const at = new Date(expiresAt ?? "");
  if (!expiresAt || Number.isNaN(at.getTime())) return null;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return `${quoteCardDateLabel(date)} ${time}`;
}

/** The line under a Book now message: the stored expiry when it is known, or how long the link lasts. */
export function quoteCardFooter(expiresAt: string | null | undefined, hours: number | null | undefined): string {
  const until = quoteCardValidUntil(expiresAt);
  const valid = until ? ` Valid until ${until}.` : hours != null && hours >= 1 ? ` Link valid for ${hours} hour${hours === 1 ? "" : "s"}.` : "";
  return `Tap Book now to pay securely.${valid}`;
}

const starred = (text: string) => `*${text}*`;

/** Said whenever a festive quotation could not carry an address whole, so a short one is never taken for the full one. */
export const QUOTE_CARD_ADDRESSES_SHORTENED = "(Addresses shortened here. Your booking link shows them in full.)";

/**
 * The quotation with the comparison in it: price first, then the metered fare, the journey and what's
 * included, all as real text whether or not the picture shows it too. Null when it cannot fit whole.
 */
function comparisonMessageBody(input: QuoteCardMessageInput, extra: QuoteCardFareComparison, now: Date): string | null {
  const facts = buildQuoteCardFacts(input.journey, input.amountLabel, now);
  // "Pre-booked driver" and when their details come are one line.
  const listed = quoteCardBenefitLines(quoteBenefitsForQuotedJourney(input.journey, now));
  const driver = listed.indexOf("✓ Pre-booked driver");
  if (driver >= 0) listed[driver] = `✓ Pre-booked driver – ${extra.driverDetails}`;
  const benefits = [...listed, ...(driver >= 0 ? [] : [`✓ Driver’s ${extra.driverDetails}`]), ...extra.points.map((point) => `✓ ${point}`)];
  const pickup = (input.journey.pickupAddress ?? "").trim() || facts.from;
  const dropoff = (input.journey.dropoffAddress ?? "").trim() || facts.to;
  const build = (from: string, to: string, closing: boolean, comparison = extra.comparison ? fareComparisonLines(extra.comparison, starred) : null) =>
    [
      input.offer?.lead ?? "",
      [input.offer ? "" : starred(`${facts.fareLabel} ${facts.returnJourney ? "fixed return fare" : "fixed fare"}`), extra.legs].filter(Boolean).join("\n"),
      comparison ? comparison.join("\n") : "",
      [
        `From: ${from}`,
        `To: ${to}`,
        from !== pickup || to !== dropoff ? QUOTE_CARD_ADDRESSES_SHORTENED : "",
        ...facts.legs.map((leg) => `${leg.heading ? `${leg.heading}: ` : ""}${[leg.dateLabel, quoteCardTimeLine(leg)].filter(Boolean).join(" · ")}`),
        [facts.partyLabel, facts.vehicleLabel].filter(Boolean).join(" · "),
      ].filter(Boolean).join("\n"),
      ["*What's included*", ...benefits].join("\n"),
      ...(input.notes ?? []).map((note) => note.trim()),
      extra.note,
      input.offer?.terms ?? "",
      closing ? "Need to change anything? Simply reply to this message." : "",
    ].filter(Boolean).join("\n\n");
  const fits = (body: string) => body.length <= QUOTE_CARD_BODY_MAX;
  if (extra.comparison?.also) {
    // Both figures (#1427), in full or in fewer words, when they fit with the addresses whole. When they don't, the message is the one the
    // Northern Ireland figure has always had: the Irish one never shortens it or adds a second message.
    const { also, ...first } = extra.comparison;
    const short = shortFareComparisonLines({ ...first, also }, starred);
    const both = [build(pickup, dropoff, true), build(pickup, dropoff, false), ...(short ? [build(pickup, dropoff, false, short)] : [])].find(fits);
    if (both) return both;
    return comparisonMessageBody(input, { ...extra, comparison: first }, now);
  }
  return [build(pickup, dropoff, true), build(pickup, dropoff, false), build(trimmedAddress(pickup, 2), trimmedAddress(dropoff, 2), false), build(facts.from, facts.to, false)]
    .find(fits) ?? null;
}

function trimmedAddress(address: string | null | undefined, segments: number): string {
  const parts = (address ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  return parts.slice(0, segments).join(", ") || "Your address";
}

/**
 * The text of the message. It stands on its own: the fare, both addresses in full, each date and
 * time with what the time means, the party, the vehicle, every benefit and how to book.
 */
/**
 * Compact "What's included" for the WhatsApp quotation (owner, 20 Dec 2026): shorter lines, plus live
 * driver updates and Wi-Fi/charging where available. Every benefit still comes from the shared source;
 * only the wording is tightened. Terminal access keeps the owner's exact wording.
 */
export function quoteCardBenefitLines(benefits: ReturnType<typeof quoteBenefitsForQuotedJourney>): string[] {
  const short = (b: { id: string; text: string }): string => {
    if (b.id === "fixed-price") return "Fixed fare – no extra charge for traffic";
    if (b.id === "terminal-access") return b.text;
    return b.text
      .replace(/ – no extra charge$/, "")
      .replace(/^Outward journey: /, "Outward: ")
      .replace(/^Return journey: /, "Return: ")
      .replace(/(\d+) minutes' complimentary waiting at your pickup address/, "$1 minutes' free waiting at pickup")
      .replace(/([Uu]p to \d+) minutes' complimentary waiting from landing/, "$1 minutes' free waiting after landing")
      .replace(/(\d+) minutes at other pickups/, "$1 at other pickups");
  };
  const out: string[] = [];
  for (const b of benefits.benefits) {
    if (b.id === "cancellation") continue;
    out.push(short(b));
    if (b.id === "driver") out.push("Live driver updates – on the way & arrived");
  }
  out.push("Complimentary Wi-Fi & phone charging, where available");
  const cancellation = benefits.benefits.find((b) => b.id === "cancellation");
  if (cancellation) out.push(cancellation.text);
  return out.map((line) => `✓ ${line}`);
}

/**
 * The message text. With the picture above it (`withPicture`), the fare, dates, times, party and vehicle
 * are already in the picture, so the text keeps only the exact addresses and what's included (owner,
 * 20 Dec 2026: no duplication). Without the picture (banner fallback) the text carries everything.
 */
export function buildQuoteCardMessageText(input: QuoteCardMessageInput, options: { withPicture?: boolean } = {}): { body: string; footer: string; button: string; fareComparison?: true } {
  const now = input.now ?? new Date();
  const compared = input.fareComparison ? comparisonMessageBody(input, input.fareComparison, now) : null;
  if (compared) {
    return { body: compared, footer: input.offer ? OFFER_FOOTER : quoteCardFooter(input.fareComparison!.expiresAt, input.linkHours).slice(0, QUOTE_CARD_FOOTER_MAX), button: QUOTE_CARD_BUTTON_LABEL, fareComparison: true };
  }
  const facts = buildQuoteCardFacts(input.journey, input.amountLabel, now);
  const benefits = quoteCardBenefitLines(quoteBenefitsForQuotedJourney(input.journey, now));
  const compact = options.withPicture === true;
  const pickup = (input.journey.pickupAddress ?? "").trim() || facts.from;
  const dropoff = (input.journey.dropoffAddress ?? "").trim() || facts.to;
  const build = (from: string, to: string, closing: boolean) => {
    const lines: string[] = input.offer ? [input.offer.lead, ""] : compact ? [] : [`*${facts.fareLabel} ${facts.returnJourney ? "fixed return fare" : "fixed fare"}*`];
    lines.push(`From: ${from}`, `To: ${to}`);
    if (input.fareComparison && (from !== pickup || to !== dropoff)) lines.push(QUOTE_CARD_ADDRESSES_SHORTENED);
    if (!compact) {
      if (!facts.legs.length) lines.push("Date and time: you choose them when you book");
      for (const leg of facts.legs) {
        const time = quoteCardTimeLine(leg);
        lines.push(`${leg.heading ? `${leg.heading}: ` : ""}${leg.dateLabel}${time ? ` · ${time}` : ""}`);
      }
      lines.push([facts.partyLabel, facts.vehicleLabel].filter(Boolean).join(" · "));
    } else if (!facts.legs.length) {
      lines.push("Date and time: you choose them when you book");
    }
    lines.push("", "*What's included*", ...benefits);
    for (const note of input.notes ?? []) if (note.trim()) lines.push("", note.trim());
    if (input.offer) lines.push("", input.offer.terms);
    if (closing) lines.push("", "Need to change anything? Simply reply to this message.");
    return lines.join("\n");
  };
  let body = build(pickup, dropoff, true);
  if (body.length > QUOTE_CARD_BODY_MAX) body = build(pickup, dropoff, false);
  if (body.length > QUOTE_CARD_BODY_MAX) body = build(trimmedAddress(pickup, 2), trimmedAddress(dropoff, 2), false);
  // Last resort: place names cut to a line each. The fare, the times and every benefit always stay.
  const clip = (value: string) => (value.length > 80 ? `${value.slice(0, 79).trimEnd()}…` : value);
  if (body.length > QUOTE_CARD_BODY_MAX) body = build(clip(facts.from), clip(facts.to), false);
  const hours = input.linkHours;
  return {
    body,
    // A festive quotation always gives its stored expiry, also when the comparison follows on its own.
    footer: (input.offer ? OFFER_FOOTER : input.fareComparison
      ? quoteCardFooter(input.fareComparison.expiresAt, hours)
      : `Tap Book now to pay securely. Link valid for ${hours} hour${hours === 1 ? "" : "s"}.`
    ).slice(0, QUOTE_CARD_FOOTER_MAX),
    button: QUOTE_CARD_BUTTON_LABEL,
  };
}

/**
 * The WhatsApp "call-to-action URL" message. The header is the picture by media id (uploaded
 * straight to WhatsApp) or, when there is no picture, a static brand banner by link. A customer's
 * picture is never referred to by link.
 */
export function buildQuoteCardInteractive(input: {
  body: string;
  footer: string;
  button: string;
  url: string;
  header?: { mediaId: string } | { staticBannerUrl: string } | null;
}): Record<string, unknown> {
  const header = !input.header
    ? {}
    : "mediaId" in input.header
      ? { header: { type: "image", image: { id: input.header.mediaId } } }
      : { header: { type: "image", image: { link: input.header.staticBannerUrl } } };
  return {
    type: "interactive",
    interactive: {
      type: "cta_url",
      ...header,
      body: { text: input.body.slice(0, QUOTE_CARD_BODY_MAX) },
      footer: { text: input.footer.slice(0, QUOTE_CARD_FOOTER_MAX) },
      action: { name: "cta_url", parameters: { display_text: input.button.slice(0, QUOTE_CARD_BUTTON_MAX), url: input.url } },
    },
  };
}
