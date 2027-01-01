/**
 * The 10% saved-quote offer (issue #1407), and the rules it shares with the WhatsApp price-objection
 * offer (#1398) and the Belfast and Dublin switch (#1419).
 *
 * One place decides whether a journey may have a promotional reduction, how much it is and when it
 * ends, so two channels can never answer differently. Pure rules: storage and sending are in the
 * Worker (workers/addresses/src/promotional-offer.ts). Nothing here changes a fare, a minimum or a
 * booking rule: the ordinary full price stays available beside the offer.
 */
import { BELFAST_CITY_CENTRE, cityOfResolvedPoint, DUBLIN_CITY_CENTRE } from "./belfast-dublin-ends";
import { haversineKm } from "./corridor-fares";
import { isGreaterBelfastServiceAddress, isWithinGreaterBelfastGeofence } from "./ldy-service-area";
import { isExecutiveVehicle } from "./executive-vehicle";
import { matchServedAirportCode } from "./served-airports";
import { parseLondonLocalDateTime, parseLondonLocalIso } from "./uk-time";

/** Owner, 30 Dec 2026: 10% is the most any promotional offer may take off one journey. */
export const PROMOTIONAL_OFFER_PERCENT = 10;
/** Owner, 31 Dec 2026: an offer lasts 24 hours at most (30 minutes before that), or less when the quotation ends sooner. */
export const PROMOTIONAL_OFFER_MAX_MINUTES = 24 * 60;
export const PROMOTIONAL_OFFER_MIN_MINUTES = 5;
/** Used until the owner saves a length, or when what he saved cannot be read: never the longest by accident. */
export const PROMOTIONAL_OFFER_DEFAULT_MINUTES = 30;
/** Owner, 31 Dec 2026: 24 hours "unless the journey is within 24hrs". A pickup nearer than this keeps 30 minutes at most. */
export const PROMOTIONAL_OFFER_SOON_HOURS = 24;
export const PROMOTIONAL_OFFER_SOON_MINUTES = 30;

export type PromotionalOfferSettings = {
  /** The website offer. Off until the owner turns it on. */
  website: "off" | "on";
  minutes: number;
  /** The owner's own extra floor for the vehicle fare (airport charges and tolls left out). 0: only his ordinary minimum fares apply. */
  minimumVehicleFareGbp: number;
  /**
   * When the whole promotion ends (owner, 1 Jan 2027: "I will not always offer 10% off"). One instant for every 10% offer:
   * the website, Belfast ⇄ Dublin, WhatsApp and Olivia. From then on no new offer is made or claimed; one already
   * sent keeps its own deadline. Null: no end, as before.
   */
  endsAt: string | null;
  updatedAt: string | null;
};

export const PROMOTIONAL_OFFER_OFF: PromotionalOfferSettings = {
  website: "off",
  minutes: PROMOTIONAL_OFFER_DEFAULT_MINUTES,
  minimumVehicleFareGbp: 0,
  endsAt: null,
  updatedAt: null,
};
/** What is saved can't be read, and it may have held an end: off, and ended, on every channel rather than run on past it. */
export const PROMOTIONAL_OFFER_UNREADABLE: PromotionalOfferSettings = { ...PROMOTIONAL_OFFER_OFF, endsAt: new Date(0).toISOString() };

/** An exact instant written as this file writes it. Anything else is not an end date. */
const instant = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

/** Has the whole promotion ended? At the very minute chosen, it has. */
export function promotionalOfferEnded(settings: Pick<PromotionalOfferSettings, "endsAt">, now: Date): boolean {
  return settings.endsAt !== null && !(now.getTime() < Date.parse(settings.endsAt));
}

/** The owner's date and time, as his phone's own picker gives it ("2027-01-06T23:59"), read as UK time. Blank: no end. Undefined: not a real time. */
export function promotionalOfferEndFromUk(value: string): string | null | undefined {
  const typed = value.trim();
  if (!typed) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(typed)) return undefined;
  const iso = parseLondonLocalIso(typed)?.toISOString();
  // 30 February, or an hour the clocks skip, comes back as another time.
  return iso && promotionalOfferEndToUk(iso) === typed ? iso : undefined;
}
/** The other way, for the picker. */
export function promotionalOfferEndToUk(iso: string | null): string {
  if (!iso) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

const whole = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/** Stored settings read back. Anything unclear is off, never on. */
export function parsePromotionalOfferSettings(raw: unknown): PromotionalOfferSettings {
  const complete = readPromotionalOfferChoices(raw);
  if (!complete) return raw && typeof raw === "object" && (raw as { endsAt?: unknown }).endsAt != null ? { ...PROMOTIONAL_OFFER_UNREADABLE } : { ...PROMOTIONAL_OFFER_OFF };
  const at = (raw as { updatedAt?: unknown }).updatedAt;
  return { ...complete, updatedAt: typeof at === "string" ? at : null };
}

export type PromotionalOfferChoices = Pick<PromotionalOfferSettings, "website" | "minutes" | "minimumVehicleFareGbp" | "endsAt">;

/** The owner's choices, or null when any is missing or out of range. No end date given is no end: settings saved before there was one. */
export function readPromotionalOfferChoices(raw: unknown): PromotionalOfferChoices | null {
  if (!raw || typeof raw !== "object") return null;
  const { website, minutes, minimumVehicleFareGbp, endsAt = null } = raw as Record<string, unknown>;
  if (website !== "on" && website !== "off") return null;
  if (!whole(minutes, PROMOTIONAL_OFFER_MIN_MINUTES, PROMOTIONAL_OFFER_MAX_MINUTES)) return null;
  if (!whole(minimumVehicleFareGbp, 0, 1000)) return null;
  if (endsAt !== null && !instant(endsAt)) return null;
  return { website, minutes: minutes as number, minimumVehicleFareGbp: minimumVehicleFareGbp as number, endsAt };
}

type End = { label: string; airportCode?: string | null; lat?: number | null; lng?: number | null };
const BELFAST_POSTCODE = /\bBT(?:[1-9]|1[0-7])\s?\d[A-Z]{2}\b/i;
/** Dublin's own Eircodes and the county's (Swords, Malahide, Dún Laoghaire and so on). */
const DUBLIN_EIRCODE = /\b(?:D(?:0[1-9]|1[0-8]|2[024]|6W)|A9[46]|K(?:3[2-6]|45|56|67|78))\s?[A-Z0-9]{4}\b/i;
/** The city's name, but not a street named after it: "Dublin Road, Belfast" is in Belfast. */
const namesPlace = (label: string, city: "belfast" | "dublin") =>
  new RegExp(`\\b${city}\\b(?!\\s+(?:road|rd|street|st|lane|ln|avenue|ave|park|pk|close|drive|dr|hill|way|terrace|gardens|court|mews)\\b)`, "i").test(label);
function cityOf(end: End): "belfast" | "dublin" | null {
  const code = String(end.airportCode ?? "").toUpperCase();
  if (code === "DUB") return "dublin";
  if (code === "BFS" || code === "BHD") return "belfast";
  if (namesPlace(end.label, "dublin") || DUBLIN_EIRCODE.test(end.label)) return "dublin";
  if (namesPlace(end.label, "belfast") || BELFAST_POSTCODE.test(end.label) || isGreaterBelfastServiceAddress(end.label)) return "belfast";
  return cityOfResolvedPoint({ lat: end.lat, lng: end.lng });
}
/** Somewhere this server can place: a full postcode or Eircode, a served airport, or a real position. */
const placed = (end: End) =>
  Boolean(end.airportCode) || /\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/i.test(end.label) || /\b[AC-FHKNPRTV-Y]\d[0-9W]\s?[0-9AC-FHKNPRTV-Y]{4}\b/i.test(end.label) ||
  (typeof end.lat === "number" && typeof end.lng === "number");
/**
 * Belfast ⇄ Dublin, city or airport, either way. Read widely on purpose: these journeys have a switch of their
 * own (#1419), so any sign of the route keeps the general offer away from it. "Belfast" is the whole greater
 * Belfast service area, as in the WhatsApp offer (#1398), and an end that can't be placed counts as on the route.
 */
export function isBelfastDublinOfferRoute(pickup: End, dropoff: End): boolean {
  const a = cityOf(pickup), b = cityOf(dropoff);
  if (a !== null && b !== null) return a !== b;
  return (a !== null && !placed(dropoff)) || (b !== null && !placed(pickup));
}
/** Enough is known about an end, from its words alone, to say whether it is on that route. */
export const offerEndKnown = (end: End): boolean => cityOf(end) !== null || placed(end);

const DUBLIN_CITY_EIRCODE = /\bD(?:0[1-9]|1[0-8]|2[024]|6W)\s?[A-Z0-9]{4}\b/i;
/** By road, greater Belfast and Dublin are about 130 to 230 km apart. Outside this, an end was not placed correctly. */
const BELFAST_DUBLIN_OFFER_KM = { min: 130, max: 230 };
/** One end, verified: greater Belfast (the service area) or Dublin city, or one of their airports. Words and map must agree. */
function verifiedCityOf(end: End): "belfast" | "dublin" | null {
  const city = cityOf(end);
  if (!city) return null;
  const at = typeof end.lat === "number" && typeof end.lng === "number" ? { lat: end.lat, lng: end.lng } : null;
  const own = city === "belfast" ? BELFAST_CITY_CENTRE : DUBLIN_CITY_CENTRE;
  const other = city === "belfast" ? "dublin" : "belfast";
  const named = matchServedAirportCode(end.label);
  if (named && end.airportCode && named !== end.airportCode.toUpperCase()) return null;
  if (at && haversineKm(at, own) > 60) return null;
  if (named || end.airportCode) return cityOf({ label: "", airportCode: named || end.airportCode }) === city ? city : null;
  const postcode = /\bBT\d{1,2}\s?\d[A-Z]{2}\b/i.test(end.label), eircode = !postcode && (end.label.match(EIRCODE)?.length ?? 0) > 0;
  if (namesPlace(end.label, other)) return null;
  if (city === "belfast") {
    if (eircode) return null;
    return postcode ? city : at && isWithinGreaterBelfastGeofence(at.lat, at.lng) ? city : null;
  }
  if (postcode) return null;
  if (eircode) return DUBLIN_CITY_EIRCODE.test(end.label) ? city : null;
  return at && haversineKm(at, DUBLIN_CITY_CENTRE) <= 12 ? city : null;
}
/**
 * A Belfast ⇄ Dublin journey this server has verified, in either direction: both ends and the road distance. Only
 * these can have the route's own offer. One that looks like the route but can't be verified gets no offer at all.
 */
export function verifiedBelfastDublinOfferRoute(pickup: End, dropoff: End, routeKm: number | null | undefined): boolean {
  if (typeof routeKm !== "number" || !(routeKm >= BELFAST_DUBLIN_OFFER_KM.min && routeKm <= BELFAST_DUBLIN_OFFER_KM.max)) return false;
  const a = verifiedCityOf(pickup), b = verifiedCityOf(dropoff);
  return a !== null && b !== null && a !== b;
}

const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/gi;
const EIRCODE = /\b[AC-FHKNPRTV-Y]\d[0-9W]\s?[0-9AC-FHKNPRTV-Y]{4}\b/gi;
/** Somewhere to stay or visit that is one address by name. A house on "Example Hospital Road" is not. */
const NAMED_PLACE = /\b(?:hotel|hostel|guest\s?house|b&b|bed (?:and|&) breakfast|hospital)\b(?!\s+(?:road|rd|street|st|lane|ln|avenue|ave|park|pk|close|cl|drive|dr|hill|way|terrace|gardens|court|mews)\b)/i;
/**
 * A public building known by name (owner, 31 Dec 2026: yes to the offer for "places like City Hall"). Only when the address
 * starts with the building itself, so "Castle Street", "Station Road" and "Belfast city centre" are not, and only with
 * its full postcode. A street or a town without a house number still gets no offer.
 */
const PUBLIC_PLACE = /^[^,\d]*\b(?:city hall|town hall|guildhall|courthouse|castle|cathedral|university|station|museum|theatre|opera house|arena|stadium|(?:shopping|conference|convention|exhibition|leisure|visitor) centre|(?:cruise|ferry) terminal|zoo|resort|inn)(?:\s+(?:belfast|dublin|lisburn|newry|derry|londonderry|armagh|bangor))?\s*(?:,|$)/i;
const ROAD_END = /\b(?:road|rd|street|st|lane|ln|avenue|ave|drive|dr|way|terrace|row|square|sq|quay|quays|place|pl|crescent|cres|walk|parade|embankment|brae|hill|green|highway|close|cl|court|ct|gardens|grove|rise|mews|park|pk)\.?(?:\s+(?:north|south|east|west|n|s|e|w))?$/i;
/** Not one building, though it comes first: an estate, an area, a town, or a direction to somewhere. */
const NOT_A_BUILDING = /\b(?:meadows?|heights|view|village|estate|cottages|quarter|(?:city|town|village) centre)$|^(?:belfast|dublin|lisburn|newry|derry|londonderry|armagh|bangor|newtownabbey|holywood|antrim|ballymena|coleraine|omagh|enniskillen)$|^(?:near|beside|behind|opposite|outside|corner of|junction of)\b/i;
/**
 * A building with a name in place of a number (owner, 31 Dec 2026: "Hotels etc don't have door numbers they advertise"):
 * its name first, then the road it is on, then its full postcode, as the address search writes them. The name only shows
 * that there is one: words are no proof, so every named building at a postcode counts as the same address, and another
 * name, real or made up, never earns a second offer there.
 */
function isNamedBuilding(label: string): boolean {
  const [name = "", ...rest] = label.replace(UK_POSTCODE, " ").split(",").map((part) => part.trim()).filter(Boolean);
  return Boolean(name) && !/\d/.test(name) && !ROAD_END.test(name) && !NOT_A_BUILDING.test(name) && rest.some((part) => ROAD_END.test(part));
}
/** The flat and house numbers in an address, however they are ordered. "" when it has none. */
function doorOf(label: string): string {
  let rest = label.replace(UK_POSTCODE, " ").replace(EIRCODE, " ").replace(/\bdublin\s+\d{1,2}w?\b/gi, " ");
  const doors: string[] = [];
  rest = rest.replace(/\b(?:flat|apartment|apt|unit|room)\.?\s+(\d+[a-z]?|[a-z])\b/gi, (_, n: string) => (doors.push(`flat${n.toLowerCase()}`), " "));
  for (const n of rest.match(/\b\d+[a-z]?\b/gi) ?? []) doors.push(n.toLowerCase());
  return doors.sort().join("-");
}

/**
 * Which address an end is, for "one offer for a journey", on either channel. An airport is its code. Otherwise it
 * takes a postcode or a position together with the door (or the name of a hotel, or of another building, with its postcode): a postcode or 100 metres alone is a whole
 * street of different customers. An Eircode is one address by itself. Null: not precise enough to tell, so no
 * offer is made and the full price stays open. `written` and `placed` are two ways to know the same address again.
 */
export function promotionalOfferEnd(end: End): { written: string; placed: string | null } | null {
  const airport = matchServedAirportCode(end.label) || end.airportCode;
  if (airport) return { written: airport, placed: airport };
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const position = typeof end.lat === "number" && typeof end.lng === "number" ? `${end.lat.toFixed(3)},${end.lng.toFixed(3)}` : null;
  const postcode = end.label.match(UK_POSTCODE)?.[0], eircode = postcode ? undefined : end.label.match(EIRCODE)?.[0];
  const number = NAMED_PLACE.test(end.label) ? "named" : doorOf(end.label);
  const door = number || (postcode && (PUBLIC_PLACE.test(end.label.replace(UK_POSTCODE, " ").trim()) || isNamedBuilding(end.label)) ? "named" : "");
  const placed = position && door ? `${position}#${door}` : null;
  if (eircode) return { written: plain(eircode), placed };
  if (!door || !(postcode || position)) return null;
  return { written: postcode ? `${plain(postcode)}#${door}` : plain(end.label), placed };
}

/**
 * Dates the owner keeps out of every promotion (Promo Codes: Christmas, Easter, big concerts). New Year's Eve and
 * New Year's Day are the two he let in for this offer (30 Dec 2026, 16:53); nothing else about them changed.
 */
export function promotionalOfferDateExcluded(date: string, ranges: readonly { from: string; to: string }[]): boolean {
  if (/-(?:12-31|01-01)$/.test(date)) return false;
  return ranges.some((range) => date >= range.from && date <= range.to);
}

export type PromotionalOfferRefusal =
  /** The offer for ordinary journeys is switched off on this channel. */
  | "switched_off"
  | "return"
  | "vehicle"
  | "event"
  | "discounted"
  /** Its own switch (#1419) is off or could not be read. */
  | "belfast_dublin"
  /** Looks like Belfast ⇄ Dublin, but an end or the distance could not be verified. */
  | "belfast_dublin_unverified"
  | "address_unclear"
  | "excluded_date"
  | "fixed_minimum"
  | "below_minimum"
  | "no_time_left"
  | "unclear";

/** What the server knows about a quotation. Every field is the server's own, never the browser's. */
export type PromotionalOfferFacts = {
  returnJourney: boolean;
  vehicleType: string;
  eventTransfer?: boolean;
  /** An Empty Run, Smart Journey, promo, loyalty, partner or owner price. */
  alreadyDiscounted: boolean;
  /** The fare rests on a fixed minimum, so a reduction would go under it. */
  heldAtMinimum: boolean;
  pickupDate: string;
  /** The owner's promotion dates to avoid. */
  excludedDates: readonly { from: string; to: string }[];
  pickup: End;
  dropoff: End;
  /** The passenger's own journey by road, as this server measured it. */
  routeKm: number | null | undefined;
  /** The whole price, and the vehicle fare inside it. */
  totalGbp: number;
  vehicleFareGbp: number;
  /** The lowest vehicle fare the owner's pricing allows here (0 when none applies). */
  fareFloorGbp: number;
};

export type PromotionalOfferAmounts = {
  percent: number;
  originalPence: number;
  vehicleFarePence: number;
  savingPence: number;
  totalPence: number;
};

const pence = (gbp: number) => Math.round(gbp * 100);

/** Exactly this percentage of the vehicle fare, 10% at most. A part-penny is dropped, so the saving is never more. */
export function promotionalOfferAmounts(totalGbp: number, vehicleFareGbp: number, percent: number = PROMOTIONAL_OFFER_PERCENT): PromotionalOfferAmounts | null {
  if (!whole(percent, 1, PROMOTIONAL_OFFER_PERCENT)) return null;
  const originalPence = pence(totalGbp), vehicleFarePence = pence(vehicleFareGbp);
  if (!(vehicleFarePence > 0) || !(originalPence >= vehicleFarePence)) return null;
  const savingPence = Math.floor((vehicleFarePence * percent) / 100);
  if (!(savingPence > 0)) return null;
  return { percent, originalPence, vehicleFarePence, savingPence, totalPence: originalPence - savingPence };
}

/**
 * What the owner has switched on, on the channel that is asking. Two separate answers: Belfast ⇄ Dublin follows only
 * its own switch and percentage (#1419), and every other journey only the general one.
 */
export type PromotionalOfferPermission = { general: boolean; belfastDublinPercent: number | null };

export function promotionalOfferFor(
  facts: PromotionalOfferFacts,
  settings: Pick<PromotionalOfferSettings, "minimumVehicleFareGbp">,
  permission: PromotionalOfferPermission,
): { ok: true; amounts: PromotionalOfferAmounts } | { ok: false; reason: PromotionalOfferRefusal } {
  if (facts.returnJourney) return { ok: false, reason: "return" };
  if (isExecutiveVehicle(facts.vehicleType) || !/saloon|estate/i.test(facts.vehicleType)) return { ok: false, reason: "vehicle" };
  if (facts.eventTransfer) return { ok: false, reason: "event" };
  if (facts.alreadyDiscounted) return { ok: false, reason: "discounted" };
  // A holiday rate is part of the ordinary fare, not a discount. A date that can't be read is no date.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(facts.pickupDate.trim())) return { ok: false, reason: "unclear" };
  if (promotionalOfferDateExcluded(facts.pickupDate.trim(), facts.excludedDates)) return { ok: false, reason: "excluded_date" };
  // One percentage for a journey: the route's own, or the general one. Never both, and never one in place of the other.
  let percent = PROMOTIONAL_OFFER_PERCENT;
  if (isBelfastDublinOfferRoute(facts.pickup, facts.dropoff)) {
    if (permission.belfastDublinPercent === null) return { ok: false, reason: "belfast_dublin" };
    if (!verifiedBelfastDublinOfferRoute(facts.pickup, facts.dropoff, facts.routeKm)) return { ok: false, reason: "belfast_dublin_unverified" };
    percent = permission.belfastDublinPercent;
  } else if (!permission.general) return { ok: false, reason: "switched_off" };
  if (!promotionalOfferEnd(facts.pickup) || !promotionalOfferEnd(facts.dropoff)) return { ok: false, reason: "address_unclear" };
  if (facts.heldAtMinimum) return { ok: false, reason: "fixed_minimum" };
  const amounts = promotionalOfferAmounts(facts.totalGbp, facts.vehicleFareGbp, percent);
  if (!amounts) return { ok: false, reason: "unclear" };
  if (amounts.vehicleFarePence < pence(settings.minimumVehicleFareGbp)) return { ok: false, reason: "below_minimum" };
  if (amounts.vehicleFarePence - amounts.savingPence < pence(facts.fareFloorGbp)) return { ok: false, reason: "below_minimum" };
  return { ok: true, amounts };
}

/** How long an offer made now may last for this pickup: the owner's length, or 30 minutes at most when it is less than 24 hours away. */
export function promotionalOfferMinutesFor(input: { now: Date; minutes: number; pickupDate: string; pickupTime: string }): number {
  const minutes = Math.min(PROMOTIONAL_OFFER_MAX_MINUTES, input.minutes);
  const pickup = parseLondonLocalDateTime(input.pickupDate, input.pickupTime);
  const later = pickup && pickup.getTime() - input.now.getTime() >= PROMOTIONAL_OFFER_SOON_HOURS * 3_600_000;
  return later ? minutes : Math.min(PROMOTIONAL_OFFER_SOON_MINUTES, minutes);
}

/**
 * When the offer ends: the owner's minutes from now (30 at most for a pickup less than 24 hours away), or sooner when the full-price quotation ends
 * or online booking closes for this pickup. Null when too little time is left to be fair to anyone.
 */
export function promotionalOfferExpiresAt(input: {
  now: Date;
  minutes: number;
  fullPriceUntil: string;
  pickupDate: string;
  pickupTime: string;
  /** Closer to pickup than this, a booking is only a request the owner approves. */
  noticeHours: number;
}): string | null {
  const pickup = parseLondonLocalDateTime(input.pickupDate, input.pickupTime);
  const fullPriceUntil = Date.parse(input.fullPriceUntil);
  if (!pickup || !Number.isFinite(fullPriceUntil)) return null;
  const minutes = promotionalOfferMinutesFor(input);
  const end = Math.min(
    input.now.getTime() + minutes * 60_000,
    fullPriceUntil,
    pickup.getTime() - Math.max(0, input.noticeHours) * 3_600_000,
  );
  return end - input.now.getTime() >= PROMOTIONAL_OFFER_MIN_MINUTES * 60_000 ? new Date(end).toISOString() : null;
}

/** "Wednesday 30 December, 10:30am", UK time. The minute is never rounded forward. */
export function promotionalOfferUntilLabel(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "";
  const part = (date: Date, options: Intl.DateTimeFormatOptions, type: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ...options }).formatToParts(date).find((p) => p.type === type)?.value ?? "";
  const hour = Number(part(at, { hour: "2-digit", hourCycle: "h23" }, "hour"));
  const minute = part(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, "minute").padStart(2, "0");
  const year = part(at, { year: "numeric" }, "year");
  const day = `${part(at, { weekday: "long" }, "weekday")} ${part(at, { day: "numeric" }, "day")} ${part(at, { month: "long" }, "month")}`;
  return `${day}${year === part(now, { year: "numeric" }, "year") ? "" : ` ${year}`}, ${hour % 12 || 12}:${minute}${hour < 12 ? "am" : "pm"}`;
}

/** "30 minutes", "1 hour", "24 hours": how long an offer lasts, for customers and the owner alike. */
export function promotionalOfferDurationLabel(minutes: number): string {
  const [count, unit] = minutes >= 60 && minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** "£103", "£93.60" */
export function formatOfferPence(value: number): string {
  return `£${(value / 100).toFixed(value % 100 === 0 ? 0 : 2)}`;
}

/** Said wherever airport charges or tolls are inside the price, so the percentage is never read as one of everything. */
export function promotionalOfferScope(amounts: Pick<PromotionalOfferAmounts, "originalPence" | "vehicleFarePence" | "percent">): string {
  const vehicle = formatOfferPence(amounts.vehicleFarePence);
  return amounts.originalPence === amounts.vehicleFarePence
    ? `${amounts.percent}% off your ${vehicle} vehicle fare.`
    : `${amounts.percent}% off your ${vehicle} vehicle fare. Airport charges and tolls stay the same.`;
}

/** What the quote page is told: the figures for one exact total, never a promise that it is claimed. */
export type WebsiteQuoteOffer = PromotionalOfferAmounts & {
  minutes: number;
  /** When the whole promotion ends, only when the owner has set an end. Never a claimed offer's own deadline. */
  promotionEndsAt?: string;
  /** WhatsApp has approved a message for this offer. Otherwise it goes by email only. */
  whatsapp: boolean;
};

/** The server's reply read back. Anything that doesn't add up is no offer at all. */
export function parseWebsiteQuoteOffer(raw: unknown): WebsiteQuoteOffer | null {
  if (!raw || typeof raw !== "object") return null;
  const { percent, originalPence, vehicleFarePence, savingPence, totalPence, minutes, promotionEndsAt } = raw as Record<string, unknown>;
  if (!whole(percent, 1, PROMOTIONAL_OFFER_PERCENT)) return null;
  if (!whole(minutes, PROMOTIONAL_OFFER_MIN_MINUTES, PROMOTIONAL_OFFER_MAX_MINUTES)) return null;
  if (![originalPence, vehicleFarePence, savingPence, totalPence].every((v) => whole(v, 1, 1_000_000))) return null;
  const again = promotionalOfferAmounts(Number(originalPence) / 100, Number(vehicleFarePence) / 100, Number(percent));
  if (!again || again.savingPence !== savingPence || again.totalPence !== totalPence) return null;
  if (promotionEndsAt !== undefined && !instant(promotionEndsAt)) return null;
  return { ...again, minutes: minutes as number, whatsapp: (raw as { whatsapp?: unknown }).whatsapp === true, ...(promotionEndsAt ? { promotionEndsAt } : {}) };
}

/** Kept with a quotation that carries an offer. The claim itself is in the offers table. */
export type QuotationPromotionalOffer = {
  claimId: string;
  source: "website" | "whatsapp";
  channel: "email" | "whatsapp";
  amounts: PromotionalOfferAmounts;
  /** The same journey at the ordinary price, for when the offer has ended. */
  fullPriceQuoteId: string;
};

/** The offer as the booking page, the saved quote and the message show it. */
export type PublicPromotionalOffer = PromotionalOfferAmounts & {
  channel: "email" | "whatsapp";
  expiresAt: string;
  untilLabel: string;
};

/** Stored on a booking made with an offer, so the owner sees what was taken off. */
export type BookingPromotionalOffer = {
  claimId: string;
  source: "website" | "whatsapp";
  percent: number;
  originalFareGbp: number;
  savingGbp: number;
};

export const OFFER_UNAVAILABLE_MESSAGE =
  "Sorry, this offer isn't available for this journey. Your fixed price is unchanged and you can still book it.";
export const OFFER_NO_WHATSAPP_MESSAGE = "We can't send this offer by WhatsApp yet. Please choose email.";
export const OFFER_ALREADY_USED_MESSAGE =
  "An offer has already been sent for this journey. Please use that message, or book at your usual fixed price.";
export const OFFER_CONTACT_BUSY_MESSAGE =
  "We have already sent you an offer. Please use that one, or book this journey at your usual fixed price.";
export const OFFER_PRICE_CHANGED_MESSAGE =
  "Your price has just been updated. Please check it and try again.";
export const OFFER_NOT_SENT_MESSAGE = {
  email: "We couldn't send that email, so your offer hasn't started. Please check the address or try WhatsApp.",
  whatsapp: "We couldn't send that WhatsApp message, so your offer hasn't started. Please check the number or try email.",
} as const;
export const OFFER_ENDED_MESSAGE = "This offer has ended. You can still book this journey at the full fixed price.";
export const OFFER_FIXED_TIME_MESSAGE =
  "This offer is for the date and time you were quoted. To change them, please get a new quote.";
export const OFFER_CONTACT_MESSAGE = {
  email: "This offer is for the email address it was sent to. Please book with that email address.",
  whatsapp: "This offer is for the mobile number it was sent to. Please book with that number.",
} as const;
export const OFFER_IN_USE_MESSAGE =
  "This offer is already being used on another payment page, or has been used. Please finish that payment, or book at the full fixed price.";
export const OFFER_CHECK_FAILED_MESSAGE =
  "We couldn't check your offer just now. Please try again in a moment.";

/** The offer kept on a booking's own details, read back. Anything that isn't one the server wrote is none. */
export function bookedPromotionalOffer(booking: object): BookingPromotionalOffer | undefined {
  const raw = (booking as { promotionalOffer?: unknown }).promotionalOffer;
  if (!raw || typeof raw !== "object") return undefined;
  const { claimId, source, percent, originalFareGbp, savingGbp } = raw as Record<string, unknown>;
  if (typeof claimId !== "string" || !claimId || claimId.length > 80 || (source !== "website" && source !== "whatsapp")) return undefined;
  if (![percent, originalFareGbp, savingGbp].every((v) => typeof v === "number" && Number.isFinite(v) && v > 0)) return undefined;
  return { claimId, source, percent: percent as number, originalFareGbp: originalFareGbp as number, savingGbp: savingGbp as number };
}
