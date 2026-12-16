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
import { parseTerminalAccessChoices, type AirportAccessChoice, type TerminalAccessChoices } from "./meet-greet";
import { BUSINESS_CLASS_MAX_PASSENGERS, GROUP_PASSENGER_MAX, MAX_PASSENGERS } from "./passenger-limits";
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
  access: { visits: TerminalAccessChoices; outbound: AirportAccessChoice | null; back: AirportAccessChoice | null; chosen: boolean };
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

const NO_ACCESS: RecommendationEnquiry["access"] = { visits: {}, outbound: null, back: null, chosen: false };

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
      if (legs.length > 1) notes.push("Each journey is priced on its own, so no return discount is included.");
    }
    return {
      source: "bespoke", reference: r.reference, category: "golf", journeys,
      passengers: wholeNumber(r.golf.party.golfers + r.golf.party.otherPassengers, 1),
      suitcases: wholeNumber(r.golf.party.suitcases, 0),
      golfBags: r.golf.party.golfBags,
      vehicle: r.golf.vehiclePreference === "business_class" ? "business" : null,
      stops: [], access: NO_ACCESS, notes,
      ...(open ? {} : { closedReason: "This enquiry is paid, at checkout or closed. Its price is not recalculated." }),
    };
  }

  const outward = {
    pickup: text(j.pickupAddress), ...(j.pickupPlaceId ? { pickupPlaceId: j.pickupPlaceId } : {}),
    dropoff: text(j.destinationAddress), ...(j.destinationPlaceId ? { dropoffPlaceId: j.destinationPlaceId } : {}),
    date: j.date, time: j.time,
  };
  if (j.returnJourney && j.returnLeg) {
    // The way back is a different route, so the calculator's out-and-back return does not apply.
    journeys.push({ key: "outbound", label: "Outbound", ...outward, returnJourney: false });
    journeys.push({
      key: "return", label: "Return",
      pickup: text(j.returnLeg.pickupAddress), ...(j.returnLeg.pickupPlaceId ? { pickupPlaceId: j.returnLeg.pickupPlaceId } : {}),
      dropoff: text(j.returnLeg.destinationAddress), ...(j.returnLeg.destinationPlaceId ? { dropoffPlaceId: j.returnLeg.destinationPlaceId } : {}),
      date: text(j.returnDate), time: text(j.returnTime), returnJourney: false,
    });
    notes.push("The return follows a different route, so both journeys are priced singly with no return discount.");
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
    ...(open ? {} : { closedReason: "This enquiry is paid, at checkout or closed. Its price is not recalculated." }),
  };
}

function enquiryFromBooking(
  source: RecommendationSource,
  reference: string,
  b: Pick<PaidBookingDetails, "pickupLabel" | "dropoffLabel" | "tripDate" | "tripTime" | "returnJourney" | "passengers" | "suitcases" | "vehicle"> &
    Partial<PaidBookingDetails>,
): RecommendationEnquiry {
  const visits = parseTerminalAccessChoices(b.terminalAccessChoices);
  const outbound = b.outboundAirportAccessOption ?? null;
  const back = b.returnAirportAccessOption ?? null;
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
    access: { visits, outbound, back, chosen: Boolean(outbound || back || Object.keys(visits).length) },
    notes: [],
  };
}

/** Website requests (request-only journeys, 7-seater, long distance, Business Class under the instant distance). */
export function enquiryFromBookingJob(job: BookingJobRecord): RecommendationEnquiry {
  return {
    ...enquiryFromBooking("website_request", job.id, { ...job, flightNumber: job.flightNumber ?? "", returnDate: job.returnDate ?? "", returnTime: job.returnTime ?? "" }),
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

/** Changes whenever anything that can affect the fare changes (details only, not settings). */
export function recommendationFingerprint(e: RecommendationEnquiry, o: RecommendationOverrides): string {
  const body = JSON.stringify([
    e.journeys.map((j) => [j.key, j.pickup, j.pickupPlaceId ?? "", j.dropoff, j.dropoffPlaceId ?? "", j.date, j.time, j.returnJourney, j.returnDate ?? "", j.returnTime ?? ""]),
    e.passengers, e.suitcases, e.vehicle, e.stops, e.access.visits, e.access.outbound, e.access.back,
    [o.vehicle ?? null, o.vehicleCount ?? 1, o.passengers ?? null, o.suitcases ?? null, o.airportAccess ?? null, o.priceWithoutStops === true],
  ]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) hash = Math.imul(hash ^ body.charCodeAt(i), 0x01000193) >>> 0;
  return `r1-${hash.toString(16).padStart(8, "0")}-${body.length}`;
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
  fingerprint: string;
  overrides: RecommendationOverrides;
  /** Fare per journey when the decision was made (no customer details). */
  journeys: Array<{ key: string; label: string; fareGbp: number }>;
};

/** Stored privately, apart from the enquiry. Read by no customer page, email, quotation or payment. */
export type FareDecisionRecord = { schemaVersion: 1; version: number; current: FareDecisionEntry | null; history: FareDecisionEntry[] };

export const FARE_DECISION_MIN_GBP = 1;
export const FARE_DECISION_MAX_GBP = 10_000;
const DECISION_HISTORY_LIMIT = 50;

export function fareDecisionKey(source: RecommendationSource, reference: string): string {
  return `owner-fare-decision:${source}:${reference}`;
}

export function fareDifference(recommendedGbp: number, sellingGbp: number): { gbp: number; percent: number } {
  const gbp = roundGbp(sellingGbp - recommendedGbp);
  return { gbp, percent: recommendedGbp > 0 ? Math.round((gbp / recommendedGbp) * 1000) / 10 : 0 };
}

export function applyFareDecision(
  existing: FareDecisionRecord | null,
  input: {
    action: FareDecisionAction; expectedVersion: number; sellingFareGbp?: unknown; reason?: unknown;
    recommendedFareGbp: number; pricingVersion: number; fingerprint: string; overrides: RecommendationOverrides;
    journeys: FareDecisionEntry["journeys"];
    /** True when something is left out of the recommendation (for example extra stops). */
    incompleteFare: boolean;
  },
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
    pricingVersion: input.pricingVersion, fingerprint: input.fingerprint, overrides: input.overrides, journeys: input.journeys,
  };
  return {
    ok: true,
    record: {
      schemaVersion: 1, version: version + 1, current: input.action === "clear" ? null : entry,
      history: [...(existing?.history ?? []), entry].slice(-DECISION_HISTORY_LIMIT),
    },
  };
}

/** The saved price is always kept; this only says whether the enquiry or recommendation moved since. */
export function fareDecisionState(record: FareDecisionRecord | null, fingerprint: string, recommendedGbp: number | null): "none" | "current" | "journey_changed" | "fare_changed" {
  const c = record?.current;
  if (!c) return "none";
  if (c.fingerprint !== fingerprint) return "journey_changed";
  if (recommendedGbp !== null && Math.round(c.recommendedFareGbp * 100) !== Math.round(recommendedGbp * 100)) return "fare_changed";
  return "current";
}
