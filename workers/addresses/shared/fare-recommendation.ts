/**
 * Smart Quote & Approval Centre, Stage 2: private recommended fares (owner only).
 *
 * Pure helpers: turn an enquiry from any of the dashboard's queues into the journeys the
 * existing website calculator prices, list what is missing, and hold the owner's private
 * decision (approve the recommendation, or set his own price).
 *
 * This file contains NO pricing. Every fare comes from the live calculator
 * (workers/addresses/src/owner-fare-recommendation.ts). Missing details are listed, never guessed.
 * Nothing here contacts a customer or changes an enquiry, quotation, booking or payment.
 */
import type { A2aQuoteRequestRecord } from "./a2a-personalised-quote";
import type { BespokeQuoteRecord } from "./bespoke-quote";
import type { BookingJobRecord } from "./booking-job";
import type { PaidBookingDetails } from "./booking-notifications";
import { roundGbp } from "./gbp";
import {
  airportVisitKey, isAirportAccessChoice, parseTerminalAccessChoices, type AirportAccessChoice, type TerminalAccessChoices,
} from "./meet-greet";
import { BUSINESS_CLASS_MAX_PASSENGERS, GROUP_PASSENGER_MAX, MAX_PASSENGERS } from "./passenger-limits";
import { normaliseJourneyAddressLabel } from "./journey-address-label";
import { matchServedAirportCode } from "./served-airports";
import type { ShortNoticeBookingRecord } from "./short-notice-booking";
import { parseLondonLocalDateTime } from "./uk-time";

export const RECOMMENDATION_SOURCES = ["bespoke", "website_request", "personal_quote", "short_notice"] as const;
export type RecommendationSource = (typeof RECOMMENDATION_SOURCES)[number];

export const RECOMMENDATION_VEHICLES = ["saloon", "estate", "seven_seater", "business"] as const;
export type RecommendationVehicle = (typeof RECOMMENDATION_VEHICLES)[number];
export const RECOMMENDATION_VEHICLE_LABELS: Record<RecommendationVehicle, string> = {
  saloon: "Saloon",
  estate: "Estate",
  seven_seater: "7-seater",
  business: "Business Class",
};
/** Existing passenger limits, reused. */
export const RECOMMENDATION_VEHICLE_PASSENGERS: Record<RecommendationVehicle, number> = {
  saloon: MAX_PASSENGERS,
  estate: MAX_PASSENGERS,
  seven_seater: GROUP_PASSENGER_MAX,
  business: BUSINESS_CLASS_MAX_PASSENGERS,
};
export const RECOMMENDATION_MAX_VEHICLES = 6;
export const RECOMMENDATION_MAX_SUITCASES = 60;

/** One thing the calculator prices: a single journey, or an out-and-back return. */
export type RecommendationJourney = {
  key: string;
  label: string;
  pickup: string;
  pickupPlaceId?: string;
  dropoff: string;
  dropoffPlaceId?: string;
  date: string;
  time: string;
  returnJourney: boolean;
  returnDate?: string;
  returnTime?: string;
};

export type RecommendationEnquiry = {
  source: RecommendationSource;
  reference: string;
  /** "event" | "golf" | "business_class" for quotation requests; "other" otherwise. */
  category: "event" | "golf" | "business_class" | "other";
  event?: { title: string; venue: string; date: string };
  journeys: RecommendationJourney[];
  passengers: number | null;
  suitcases: number | null;
  /** The customer's own words when luggage was free text. */
  luggageText?: string;
  suitcasesAreMinimum?: boolean;
  golfBags?: number;
  vehicle: RecommendationVehicle | null;
  stops: string[];
  /** Only choices the customer really made. Anything else stays unknown and is put to the owner. */
  access: { visits: TerminalAccessChoices; outbound: AirportAccessChoice | null; back: AirportAccessChoice | null };
  /** A group or 7-seater vehicle was asked for (golf: worked out from the party size). */
  groupVehicleRequested?: boolean;
  /** Things the customer added in words that may need a vehicle or an extra charge. Owner only. */
  requests: string[];
  /** The quote linked to this request is for a different trip, so nothing was taken from it. */
  linkedQuoteDiffers?: boolean;
  /** A price the customer has already been given (short notice: the card is held for it). */
  customerPriceGbp?: number;
  /** Set when this enquiry must not be priced (paid, closed, cancelled). */
  closedReason?: string;
  notes: string[];
};

export type RecommendationOverrides = {
  vehicle?: RecommendationVehicle;
  vehicleCount?: number;
  passengers?: number;
  suitcases?: number;
  airportAccess?: AirportAccessChoice;
  /** The owner accepts a fare that leaves the extra stops out. */
  priceWithoutStops?: boolean;
};

export type RecommendationIssue = { code: string; message: string; field?: keyof RecommendationOverrides; journeyKey?: string };

export type ResolvedRecommendationParty = {
  vehicle: RecommendationVehicle;
  vehicleCount: number;
  passengersPerVehicle: number;
  suitcasesPerVehicle: number;
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const text = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim();
const wholeNumber = (v: unknown, min: number): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= min ? n : null;
};

export function recommendationVehicleFromLabel(label: string | null | undefined): RecommendationVehicle | null {
  const v = text(label).toLowerCase();
  if (!v) return null;
  if (/business|executive/.test(v)) return "business";
  if (/minibus|7[\s-]?seat|seven[\s-]?seat/.test(v)) return "seven_seater";
  if (/estate/.test(v)) return "estate";
  if (/saloon/.test(v)) return "saloon";
  return null;
}

/**
 * A concert or event booked both ways with different addresses: two single fares that still earn the return discount
 * (owner, 22 Dec 2026). Golf trips are not included. An exact out-and-back is one return journey, discounted already.
 */
export const isEventReturnPair = (e: Pick<RecommendationEnquiry, "category" | "journeys">): boolean =>
  e.category === "event" && e.journeys.length === 2 && e.journeys.every((j) => !j.returnJourney);

const NO_ACCESS: RecommendationEnquiry["access"] = { visits: {}, outbound: null, back: null };

/** Concerts & Events, Business Class and Golf quotation requests. */
export function enquiryFromBespoke(r: BespokeQuoteRecord): RecommendationEnquiry {
  const j = r.journey;
  const notes: string[] = [];
  const journeys: RecommendationJourney[] = [];
  const open = ["NEW", "REVIEWING", "QUOTED", "EXPIRED", "CUSTOMER_DECLINED"].includes(r.status);

  if (r.golf) {
    const legs = [...r.golf.journeys].sort((a, b) => a.number - b.number);
    const [first, second] = legs;
    const same = (a: string, b: string) => text(a).toLowerCase() === text(b).toLowerCase();
    if (
      r.golf.requestType === "return" && legs.length === 2 && first && second &&
      same(first.pickup, second.destination) && same(first.destination, second.pickup)
    ) {
      journeys.push({
        key: "1", label: "Return journey", pickup: text(first.pickup), dropoff: text(first.destination),
        date: first.date, time: first.time, returnJourney: true, returnDate: second.date, returnTime: second.time,
      });
    } else {
      for (const leg of legs) {
        journeys.push({
          key: String(leg.number), label: `Journey ${leg.number}`, pickup: text(leg.pickup), dropoff: text(leg.destination),
          date: leg.date, time: leg.time, returnJourney: false,
        });
      }
      if (legs.length > 1) notes.push("Each journey is priced on its own, with no return discount. To give one, set your own price.");
    }
    return {
      source: "bespoke", reference: r.reference, category: "golf", journeys,
      passengers: wholeNumber(r.golf.party.golfers + r.golf.party.otherPassengers, 1),
      suitcases: wholeNumber(r.golf.party.suitcases, 0),
      golfBags: r.golf.party.golfBags,
      vehicle: r.golf.vehiclePreference === "business_class" ? "business" : null,
      stops: [], access: NO_ACCESS, notes,
      groupVehicleRequested: j.groupVehicleRequested,
      requests: [...new Set([r.golf.itineraryNotes, j.specialRequirements, ...legs.map((l) => l.note)].map(text).filter(Boolean))],
      ...(open ? {} : { closedReason: "This enquiry is paid, at checkout or closed. Its price is not recalculated." }),
    };
  }

  const outward = {
    pickup: text(j.pickupAddress), ...(j.pickupPlaceId ? { pickupPlaceId: j.pickupPlaceId } : {}),
    dropoff: text(j.destinationAddress), ...(j.destinationPlaceId ? { dropoffPlaceId: j.destinationPlaceId } : {}),
    date: j.date, time: j.time,
  };
  if (j.returnJourney && j.returnLeg) {
    // The way back is a different route, so each is priced on its own. The return discount is taken off the pair afterwards.
    journeys.push({ key: "outbound", label: "Outbound", ...outward, returnJourney: false });
    journeys.push({
      key: "return", label: "Return",
      pickup: text(j.returnLeg.pickupAddress), ...(j.returnLeg.pickupPlaceId ? { pickupPlaceId: j.returnLeg.pickupPlaceId } : {}),
      dropoff: text(j.returnLeg.destinationAddress), ...(j.returnLeg.destinationPlaceId ? { dropoffPlaceId: j.returnLeg.destinationPlaceId } : {}),
      date: text(j.returnDate), time: text(j.returnTime), returnJourney: false,
    });
    notes.push("The return uses different addresses, so each journey is priced on its own route.");
  } else {
    journeys.push({
      key: "main", label: j.returnJourney ? "Return journey" : "Journey", ...outward, returnJourney: j.returnJourney,
      ...(j.returnJourney ? { returnDate: text(j.returnDate), returnTime: text(j.returnTime) } : {}),
    });
  }
  return {
    source: "bespoke", reference: r.reference, category: r.category === "event" ? "event" : "business_class",
    ...(r.event ? { event: { title: r.event.title, venue: r.event.venue, date: r.event.date } } : {}),
    journeys, passengers: wholeNumber(j.passengers, 1), suitcases: null,
    ...(j.luggage ? { luggageText: j.luggage } : {}),
    vehicle: r.category === "business_class" ? "business" : null,
    stops: j.additionalStops.map(text).filter(Boolean), access: NO_ACCESS, notes,
    groupVehicleRequested: j.groupVehicleRequested,
    requests: [text(j.specialRequirements)].filter(Boolean),
    ...(open ? {} : { closedReason: "This enquiry is paid, at checkout or closed. Its price is not recalculated." }),
  };
}

function enquiryFromBooking(
  source: RecommendationSource,
  reference: string,
  b: Pick<PaidBookingDetails, "pickupLabel" | "dropoffLabel" | "tripDate" | "tripTime" | "returnJourney" | "passengers" | "suitcases" | "vehicle"> &
    Partial<PaidBookingDetails>,
): RecommendationEnquiry {
  // Every shape a booking has stored its choices in, most specific first. Bookings from before per-visit
  // choices hold one answer, which was only ever asked about the outbound journey.
  const visits: TerminalAccessChoices = {};
  for (const v of Array.isArray(b.terminalAccessVisits) ? b.terminalAccessVisits : []) {
    if (isAirportAccessChoice(v?.option)) visits[airportVisitKey(v)] = v.option;
  }
  Object.assign(visits, parseTerminalAccessChoices(b.terminalAccessChoices));
  const express = (v: unknown): AirportAccessChoice | null => (v === true ? "express" : v === false ? "free" : null);
  const choice = (v: unknown): AirportAccessChoice | null => (isAirportAccessChoice(v) ? v : null);
  // On a return that starts at an address, the single answer described the return collection, so it isn't used.
  const single = !b.returnJourney || matchServedAirportCode(text(b.pickupLabel)) ? choice(b.airportAccessOption) : null;
  const outbound = choice(b.outboundAirportAccessOption) ?? single ?? express(b.outboundExpressDropOffSelected) ?? express(b.expressDropOffSelected);
  const back = choice(b.returnAirportAccessOption) ?? express(b.returnExpressDropOffSelected);
  const seats = wholeNumber(b.childSeats, 1);
  return {
    source, reference, category: "other",
    journeys: [{
      key: "main", label: b.returnJourney ? "Return journey" : "Journey",
      pickup: text(b.pickupLabel), ...(b.pickupPlaceId ? { pickupPlaceId: b.pickupPlaceId } : {}),
      dropoff: text(b.dropoffLabel), ...(b.dropoffPlaceId ? { dropoffPlaceId: b.dropoffPlaceId } : {}),
      date: text(b.tripDate), time: text(b.tripTime), returnJourney: Boolean(b.returnJourney),
      ...(b.returnJourney ? { returnDate: text(b.returnDate), returnTime: text(b.returnTime) } : {}),
    }],
    passengers: wholeNumber(b.passengers, 1),
    suitcases: wholeNumber(b.suitcases, 0),
    ...(b.suitcasesExact === false ? { suitcasesAreMinimum: true } : {}),
    vehicle: recommendationVehicleFromLabel(b.vehicle),
    stops: [],
    access: { visits, outbound, back },
    notes: [],
    requests: [
      ...(seats ? [`${seats} child seat${seats === 1 ? "" : "s"}`] : []),
      ...[text(b.childSeatNotes)].filter(Boolean),
    ],
  };
}

/**
 * Website requests (request-only journeys, 7-seater, long distance, Business Class under the instant distance).
 * The request itself holds no airport access or child seat choice. Its linked quote does when one was saved.
 * It is used only if it is the same trip in every detail that matters. If the owner has since offered something
 * different, what the customer first asked for is used instead, on the same condition.
 */
export function enquiryFromBookingJob(job: BookingJobRecord, linked: A2aQuoteRequestRecord | null = null): RecommendationEnquiry {
  const key = (v: unknown) => text(v).toLowerCase();
  const place = (v: unknown) => key(normaliseJourneyAddressLabel(text(v)));
  const sameTrip = (q: PaidBookingDetails) =>
    place(q.pickupLabel) === place(job.pickupLabel) && place(q.dropoffLabel) === place(job.dropoffLabel) &&
    // Only compared when both sides saved one: the quote form doesn't keep them.
    (!q.pickupPlaceId || !job.pickupPlaceId || q.pickupPlaceId === job.pickupPlaceId) &&
    (!q.dropoffPlaceId || !job.dropoffPlaceId || q.dropoffPlaceId === job.dropoffPlaceId) &&
    text(q.tripDate) === text(job.tripDate) && text(q.tripTime) === text(job.tripTime) &&
    Boolean(q.returnJourney) === Boolean(job.returnJourney) &&
    (!job.returnJourney || (text(q.returnDate) === text(job.returnDate) && text(q.returnTime) === text(job.returnTime))) &&
    Number(q.passengers) === Number(job.passengers) && Number(q.suitcases) === Number(job.suitcases) &&
    recommendationVehicleFromLabel(q.vehicle) === recommendationVehicleFromLabel(job.vehicle);
  const q = [linked?.booking, linked?.originalBooking].find((b) => b && sameTrip(b));
  const { terminalAccessChoices, terminalAccessVisits, airportAccessOption, outboundAirportAccessOption, returnAirportAccessOption, outboundExpressDropOffSelected, returnExpressDropOffSelected, expressDropOffSelected, childSeats, childSeatNotes, suitcasesExact } = q ?? ({} as Partial<PaidBookingDetails>);
  const e = enquiryFromBooking("website_request", job.id, {
    ...job, flightNumber: job.flightNumber ?? "", returnDate: job.returnDate ?? "", returnTime: job.returnTime ?? "",
    terminalAccessChoices, terminalAccessVisits, airportAccessOption, outboundAirportAccessOption, returnAirportAccessOption, outboundExpressDropOffSelected, returnExpressDropOffSelected, expressDropOffSelected, childSeats, childSeatNotes, suitcasesExact,
  });
  return {
    ...e,
    ...(linked && !q ? { linkedQuoteDiffers: true } : {}),
    requests: [...e.requests, ...[text(job.message)].filter(Boolean)],
    ...(job.status === "awaiting_payment" ? {} : { closedReason: "This request is paid or cancelled. Its price is not recalculated." }),
  };
}

export function enquiryFromPersonalQuote(q: A2aQuoteRequestRecord): RecommendationEnquiry {
  const open = ["AWAITING_QUOTE", "QUOTE_APPROVED_AWAITING_PAYMENT", "EXPIRED"].includes(q.status);
  return {
    ...enquiryFromBooking("personal_quote", q.reference, q.booking),
    ...(open ? {} : { closedReason: "This quote is paid or cancelled. Its price is not recalculated." }),
  };
}

/** Comparison only: the customer already has a price and their card is held for it. */
export function enquiryFromShortNotice(s: ShortNoticeBookingRecord): RecommendationEnquiry {
  const open = ["SHORT_NOTICE_AWAITING_APPROVAL", "SHORT_NOTICE_ALTERNATIVE_OFFERED"].includes(s.status);
  return {
    ...enquiryFromBooking("short_notice", s.reference, s.booking),
    customerPriceGbp: s.amount,
    ...(open ? {} : { closedReason: "This request is no longer waiting for you. Its price is not recalculated." }),
  };
}

// ---------------------------------------------------------------------------
// What is missing
// ---------------------------------------------------------------------------

export function parseRecommendationOverrides(raw: unknown): { ok: true; value: RecommendationOverrides } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The journey details are invalid." };
  const r = raw as Record<string, unknown>;
  const value: RecommendationOverrides = {};
  const given = (k: string) => r[k] !== undefined && r[k] !== null && r[k] !== "";
  if (given("vehicle")) {
    if (!(RECOMMENDATION_VEHICLES as readonly unknown[]).includes(r.vehicle)) return { ok: false, error: "Choose a vehicle from the list." };
    value.vehicle = r.vehicle as RecommendationVehicle;
  }
  for (const [key, min, max, label] of [
    ["vehicleCount", 1, RECOMMENDATION_MAX_VEHICLES, "Number of vehicles"],
    ["passengers", 1, 40, "Passengers"],
    ["suitcases", 0, RECOMMENDATION_MAX_SUITCASES, "Suitcases"],
  ] as const) {
    if (!given(key)) continue;
    const n = wholeNumber(r[key], min);
    if (n === null || n > max) return { ok: false, error: `${label} must be a whole number from ${min} to ${max}.` };
    value[key] = n;
  }
  if (given("airportAccess")) {
    if (!["free", "express", "meet-greet"].includes(String(r.airportAccess))) return { ok: false, error: "Choose an airport access option from the list." };
    value.airportAccess = r.airportAccess as AirportAccessChoice;
  }
  if (r.priceWithoutStops === true) value.priceWithoutStops = true;
  return { ok: true, value };
}

/**
 * Everything the calculator needs, or the list of what is missing. Never fills a gap with a guess:
 * a vehicle or luggage count the customer did not give has to come from the owner.
 */
export function resolveRecommendationInputs(
  e: RecommendationEnquiry,
  o: RecommendationOverrides,
  now: Date,
): { missing: RecommendationIssue[]; party: ResolvedRecommendationParty | null } {
  const missing: RecommendationIssue[] = [];
  const add = (code: string, message: string, extra: Partial<RecommendationIssue> = {}) => missing.push({ code, message, ...extra });

  if (e.journeys.length === 0) add("no_journeys", "There are no journeys to price.");
  for (const j of e.journeys) {
    const at = { journeyKey: j.key };
    const where = e.journeys.length > 1 ? `${j.label}: ` : "";
    if (j.pickup.length < 3) add("pickup", `${where}the pickup address is missing.`, at);
    if (j.dropoff.length < 3) add("dropoff", `${where}the destination is missing.`, at);
    if (j.pickup && j.pickup.toLowerCase() === j.dropoff.toLowerCase()) add("same_address", `${where}the pickup and destination are the same.`, at);
    const out = DATE.test(j.date) && TIME.test(j.time) ? parseLondonLocalDateTime(j.date, j.time) : null;
    if (!DATE.test(j.date)) add("date", `${where}the date is missing.`, at);
    if (!TIME.test(j.time)) add("time", `${where}the pickup time is missing.`, at);
    if (DATE.test(j.date) && TIME.test(j.time) && !out) add("time", `${where}the date or time is not valid.`, at);
    if (out && out.getTime() <= now.getTime()) add("past", `${where}the pickup time has passed.`, at);
    if (j.returnJourney) {
      const rd = text(j.returnDate), rt = text(j.returnTime);
      if (!DATE.test(rd)) add("return_date", `${where}the return date is missing.`, at);
      if (!TIME.test(rt)) add("return_time", `${where}the return time is missing.`, at);
      const back = DATE.test(rd) && TIME.test(rt) ? parseLondonLocalDateTime(rd, rt) : null;
      if (DATE.test(rd) && TIME.test(rt) && !back) add("return_time", `${where}the return date or time is not valid.`, at);
      if (out && back && back.getTime() <= out.getTime()) add("return_order", `${where}the return is before the outbound journey.`, at);
    }
  }

  const passengers = o.passengers ?? e.passengers;
  const suitcases = o.suitcases ?? e.suitcases;
  const vehicle = o.vehicle ?? e.vehicle;
  const count = o.vehicleCount ?? 1;
  if (passengers === null) add("passengers", "The number of passengers is missing.", { field: "passengers" });
  if (vehicle === null) add("vehicle", "The customer hasn't chosen a vehicle. Choose one.", { field: "vehicle" });
  if (suitcases === null) {
    add("suitcases", e.luggageText ? `Luggage was written as "${e.luggageText}". Enter the number of suitcases.` : "The luggage is missing. Enter the number of suitcases.", { field: "suitcases" });
  }
  if (e.stops.length && o.priceWithoutStops !== true) {
    add("stops", `The calculator doesn't price extra stops (${e.stops.length} requested). Choose whether to see the fare without them.`, { field: "priceWithoutStops" });
  }
  if (passengers !== null && vehicle !== null) {
    const limit = RECOMMENDATION_VEHICLE_PASSENGERS[vehicle];
    if (Math.ceil(passengers / count) > limit) {
      add("capacity", `${passengers} passengers won't fit ${count} ${RECOMMENDATION_VEHICLE_LABELS[vehicle]}${count === 1 ? "" : " vehicles"} (maximum ${limit} each). Change the vehicle or add another.`, { field: "vehicleCount" });
    }
  }
  if (missing.length || passengers === null || suitcases === null || vehicle === null) return { missing, party: null };
  return {
    missing,
    party: { vehicle, vehicleCount: count, passengersPerVehicle: Math.ceil(passengers / count), suitcasesPerVehicle: Math.ceil(suitcases / count) },
  };
}

/** The same text for the same content, whatever order the fields were built in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Everything the customer asked for. Our own wording and the enquiry's status are left out. */
export function enquiryIdentity(e: RecommendationEnquiry): string {
  return canonicalJson({ ...e, notes: undefined, closedReason: undefined });
}

// ---------------------------------------------------------------------------
// The owner's private decision
// ---------------------------------------------------------------------------

export type FareDecisionAction = "approve" | "amend" | "clear";

export type FareDecisionEntry = {
  at: string;
  action: FareDecisionAction;
  recommendedFareGbp: number;
  sellingFareGbp: number | null;
  differenceGbp: number | null;
  differencePercent: number | null;
  reason?: string;
  pricingVersion: number;
  /** Server-made digests (no customer details): the enquiry, and the priced result with its checks. */
  enquiryDigest: string;
  resultDigest: string;
  /** Exactly what was approved (details, choices, settings, result, checks), and the owner's settings on their own. */
  revision: string;
  settingsDigest: string;
  overrides: RecommendationOverrides;
  /** Fare per journey when the decision was made (no customer details). */
  journeys: Array<{ key: string; label: string; fareGbp: number }>;
};

/** Stored privately, apart from the enquiry. Read by no customer page, email, quotation or payment. */
export type FareDecisionRecord = { schemaVersion: 1; version: number; current: FareDecisionEntry | null; history: FareDecisionEntry[] };

export const FARE_DECISION_MIN_GBP = 1;
export const FARE_DECISION_MAX_GBP = 10_000;
const DECISION_HISTORY_LIMIT = 50;

/** Name of the private durable record for one enquiry. Never the quotation's own record. */
export function fareDecisionKey(source: RecommendationSource, reference: string): string {
  return `fare-decision:${source}:${reference}`;
}

export function fareDifference(recommendedGbp: number, sellingGbp: number): { gbp: number; percent: number } {
  const gbp = roundGbp(sellingGbp - recommendedGbp);
  return { gbp, percent: recommendedGbp > 0 ? Math.round((gbp / recommendedGbp) * 1000) / 10 : 0 };
}

export type FareDecisionInput = {
  action: FareDecisionAction; expectedVersion: number; sellingFareGbp?: unknown; reason?: unknown;
  recommendedFareGbp: number; pricingVersion: number; enquiryDigest: string; resultDigest: string; revision: string; settingsDigest: string; overrides: RecommendationOverrides;
  journeys: FareDecisionEntry["journeys"];
  /** True when something is left out of the recommendation (for example extra stops). */
  incompleteFare: boolean;
};

export function applyFareDecision(
  existing: FareDecisionRecord | null,
  input: FareDecisionInput,
  now: Date,
): { ok: true; record: FareDecisionRecord } | { ok: false; code: string; error: string } {
  const version = existing?.version ?? 0;
  if (input.expectedVersion !== version) return { ok: false, code: "version_conflict", error: "This price was changed elsewhere. Check it and try again." };
  let selling: number | null = null;
  if (input.action === "approve") {
    if (input.incompleteFare) return { ok: false, code: "incomplete_fare", error: "This fare leaves out the extra stops. Enter your own price instead." };
    selling = input.recommendedFareGbp;
  } else if (input.action === "amend") {
    const n = typeof input.sellingFareGbp === "number" ? input.sellingFareGbp : Number.NaN;
    if (!Number.isFinite(n) || n < FARE_DECISION_MIN_GBP || n > FARE_DECISION_MAX_GBP) {
      return { ok: false, code: "invalid_price", error: `Enter a price between £${FARE_DECISION_MIN_GBP} and £${FARE_DECISION_MAX_GBP}.` };
    }
    selling = roundGbp(n);
  }
  const reason = text(input.reason).slice(0, 300);
  const diff = selling === null ? null : fareDifference(input.recommendedFareGbp, selling);
  const entry: FareDecisionEntry = {
    at: now.toISOString(), action: input.action, recommendedFareGbp: input.recommendedFareGbp, sellingFareGbp: selling,
    differenceGbp: diff?.gbp ?? null, differencePercent: diff?.percent ?? null, ...(reason ? { reason } : {}),
    pricingVersion: input.pricingVersion,
    enquiryDigest: input.enquiryDigest, resultDigest: input.resultDigest, revision: input.revision, settingsDigest: input.settingsDigest, overrides: input.overrides, journeys: input.journeys,
  };
  return {
    ok: true,
    record: {
      schemaVersion: 1, version: version + 1, current: input.action === "clear" ? null : entry,
      history: [...(existing?.history ?? []), entry].slice(-DECISION_HISTORY_LIMIT),
    },
  };
}

export type FareDecisionState = "none" | "current" | "details_changed" | "no_fare" | "fare_changed" | "basis_changed";

/**
 * The saved price is always kept. Anything but "current" means: look at it again before using it.
 * "current" means the same details, fare, charges, rates and checks when worked out again with today's settings.
 * It does not mean the settings are untouched: fareDecisionSettingsMoved says that separately.
 */
export function fareDecisionState(
  record: FareDecisionRecord | null,
  now: { enquiryDigest: string; resultDigest: string | null; recommendedFareGbp: number | null },
): FareDecisionState {
  const c = record?.current;
  if (!c) return "none";
  if (c.enquiryDigest !== now.enquiryDigest) return "details_changed";
  if (now.recommendedFareGbp === null || now.resultDigest === null) return "no_fare";
  if (Math.round(c.recommendedFareGbp * 100) !== Math.round(now.recommendedFareGbp * 100)) return "fare_changed";
  // Same total, but a charge, rate, route or warning behind it is different.
  return c.resultDigest === now.resultDigest ? "current" : "basis_changed";
}

/** The owner's settings have been edited since, even though this fare came out the same in every part. */
export function fareDecisionSettingsMoved(record: FareDecisionRecord | null, settingsDigest: string | null): boolean {
  return Boolean(record?.current && settingsDigest && record.current.settingsDigest !== settingsDigest);
}
