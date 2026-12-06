/**
 * Golf Transfers enquiries (owner-approved master implementation plan, 6 Dec 2026).
 *
 * A golf enquiry is a third category of the existing bespoke (manually priced)
 * request system. Nothing here prices a journey: the owner reviews every request
 * and enters the price by hand. This module holds only golf-specific rules:
 *   - the enquiry form fields and their server-side validation
 *   - the list of individual journeys (one job per journey once paid)
 *   - the international phone number (stored in E.164)
 *   - referral / partner tracking and the test-enquiry flag
 *
 * Event and Business Class requests never pass through this file.
 */

import { emailAddressProblem } from "./email-typo";
import { parseLondonLocalDateTime, todayLondonDate } from "./uk-time";

// ---------------------------------------------------------------------------
// Fixed lists
// ---------------------------------------------------------------------------

export const GOLF_REQUEST_TYPES = ["one_journey", "return", "several_days"] as const;
export type GolfRequestType = (typeof GOLF_REQUEST_TYPES)[number];

export const GOLF_REQUEST_TYPE_LABELS: Record<GolfRequestType, string> = {
  one_journey: "One journey",
  return: "Return",
  several_days: "Several days",
};

export const GOLF_AIRPORTS = [
  { id: "dub", label: "Dublin Airport" },
  { id: "bfs", label: "Belfast International Airport" },
  { id: "bhd", label: "Belfast City Airport" },
] as const;
export type GolfAirportId = (typeof GOLF_AIRPORTS)[number]["id"];

/** The ten Northern Ireland courses on the Golf Transfers page, plus "another course". */
export const GOLF_COURSES = [
  { id: "royal-portrush", label: "Royal Portrush", town: "Portrush" },
  { id: "royal-county-down", label: "Royal County Down", town: "Newcastle" },
  { id: "portstewart", label: "Portstewart Golf Club", town: "Portstewart" },
  { id: "castlerock", label: "Castlerock Golf Club", town: "Castlerock" },
  { id: "ardglass", label: "Ardglass Golf Club", town: "Ardglass" },
  { id: "royal-belfast", label: "Royal Belfast", town: "Holywood" },
  { id: "malone", label: "Malone Golf Club", town: "Belfast" },
  { id: "galgorm-castle", label: "Galgorm Castle", town: "Ballymena" },
  { id: "lough-erne", label: "Lough Erne Resort", town: "Enniskillen" },
  { id: "clandeboye", label: "Clandeboye Golf Club", town: "Bangor" },
  { id: "other", label: "Another course in Northern Ireland", town: "" },
] as const;
export type GolfCourseId = (typeof GOLF_COURSES)[number]["id"];

/** One-journey / return endpoints. */
export const GOLF_ENDPOINTS = ["airport_dub", "airport_bfs", "airport_bhd", "accommodation", "course"] as const;
export type GolfEndpoint = (typeof GOLF_ENDPOINTS)[number];

export const GOLF_REFERRAL_SOURCES = [
  { id: "google", label: "Google search" },
  { id: "hotel", label: "Hotel or venue" },
  { id: "golf_club", label: "Golf club" },
  { id: "concierge", label: "Concierge service" },
  { id: "tour_operator", label: "Tour operator or travel advisor" },
  { id: "friend", label: "Friend or family" },
  { id: "returning", label: "Used you before" },
  { id: "other", label: "Other" },
] as const;
export type GolfReferralSource = (typeof GOLF_REFERRAL_SOURCES)[number]["id"];

/**
 * Country or region for the contact number. No default is ever chosen for the
 * customer. "other" means the customer types the full number starting with +.
 */
export const GOLF_PHONE_REGIONS = [
  { id: "AU", label: "Australia", dial: "61" },
  { id: "CA", label: "Canada", dial: "1" },
  { id: "FR", label: "France", dial: "33" },
  { id: "DE", label: "Germany", dial: "49" },
  { id: "IE", label: "Ireland", dial: "353" },
  { id: "NL", label: "Netherlands", dial: "31" },
  { id: "NZ", label: "New Zealand", dial: "64" },
  { id: "ZA", label: "South Africa", dial: "27" },
  { id: "SE", label: "Sweden", dial: "46" },
  { id: "GB", label: "United Kingdom", dial: "44" },
  { id: "US", label: "United States", dial: "1" },
  { id: "other", label: "Another country or region", dial: "" },
] as const;
export type GolfPhoneRegion = (typeof GOLF_PHONE_REGIONS)[number]["id"];

export const GOLF_MAX_ROUNDS = 12;
export const GOLF_MAX_ACCOMMODATIONS = 4;
export const GOLF_MAX_PASSENGERS = 16;
/** Arrival + departure + two journeys per round, with room for owner additions. */
export const GOLF_MAX_JOURNEYS = 30;
export const GOLF_REQUEST_MAX_DAYS_AHEAD = 550;
export const GOLF_MAX_TRIP_DAYS = 21;

const LIMITS = {
  name: 100,
  email: 254,
  phone: 20,
  accommodationName: 120,
  address: 300,
  courseOther: 120,
  notes: 1500,
  referredBy: 120,
  partnerTag: 40,
  flight: 10,
  journeyNote: 200,
  termsVersion: 40,
} as const;

// ---------------------------------------------------------------------------
// Stored shapes
// ---------------------------------------------------------------------------

export type GolfJourneyKind = "airport_pickup" | "airport_dropoff" | "to_course" | "from_course" | "transfer";

/** One driven journey. After payment each becomes its own job. */
export type GolfJourney = {
  /** 1-based, contiguous, in date/time order. Job key = master reference + this number. */
  number: number;
  kind: GolfJourneyKind;
  /** Europe/London YYYY-MM-DD */
  date: string;
  /** Europe/London HH:MM. "" = the owner sets it before quoting. */
  time: string;
  pickup: string;
  destination: string;
  flightNumber?: string;
  /** Customer-safe note, e.g. "Tee-off 09:10". */
  note?: string;
};

export type GolfRound = {
  courseId: GolfCourseId;
  courseOther?: string;
  date: string;
  teeOffTime: string;
  returnCollectionTime?: string;
};

export type GolfAccommodation = { name: string; address: string };

export type GolfParty = { golfers: number; otherPassengers: number; golfBags: number; suitcases: number };

export type GolfDetails = {
  requestType: GolfRequestType;
  /** Several days only. */
  arrivalDate?: string;
  departureDate?: string;
  arrivalAirport?: GolfAirportId | "none";
  accommodations: GolfAccommodation[];
  rounds: GolfRound[];
  party: GolfParty;
  vehiclePreference: "none" | "business_class";
  itineraryNotes?: string;
  phoneRegion: GolfPhoneRegion;
  /** The number exactly as the customer typed it (the record's customer.phone is E.164). */
  phoneAsTyped?: string;
  referral: {
    source?: GolfReferralSource;
    referredBy?: string;
    partnerTag?: string;
    /** Page the enquiry was sent from (path only). */
    landingPage?: string;
    /** Referring site's host name only. */
    referrer?: string;
    /** Google Ads click id, only when the visitor accepted measurement cookies. */
    gclid?: string;
  };
  /** The individual journeys the quote covers. The owner can amend them before quoting. */
  journeys: GolfJourney[];
  /** Owner-only: "busy period" flag (6–26 Sep 2027). Never shown to customers. */
  busyPeriod?: boolean;
  /** Flagged tests never report conversions. */
  isTest: boolean;
  /** Once-only conversion markers, claimed by the Worker. */
  conversion?: { enquiryClaimedAt?: string; bookingClaimedAt?: string };
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const FLIGHT_NUMBER = /^[A-Z0-9]{2,3}\s?\d{1,4}[A-Z]?$/;
const PARTNER_TAG = /^[a-z0-9][a-z0-9-]{0,39}$/;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Same rule as the bespoke request system: trim, drop control characters, collapse spaces. */
function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(CONTROL_CHARS, "").replace(/[ \t]+/g, " ").trim();
  return cleaned.length > maxLength ? "\u0000TOO_LONG" : cleaned;
}

function tooLong(value: string): boolean {
  return value === "\u0000TOO_LONG";
}

function isRealDate(date: string): boolean {
  if (!DATE.test(date)) return false;
  const d = new Date(`${date}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function addDaysIso(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

function readBool(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === 1 || value === "on";
}

function readCount(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

export function golfAirportLabel(id: string): string {
  return GOLF_AIRPORTS.find((a) => a.id === id)?.label ?? "Airport";
}

export function golfCourseLabel(round: Pick<GolfRound, "courseId" | "courseOther">): string {
  if (round.courseId === "other") return round.courseOther || "Golf course to be confirmed";
  const course = GOLF_COURSES.find((c) => c.id === round.courseId);
  return course ? `${course.label}, ${course.town}` : "Golf course";
}

function accommodationLabel(a: GolfAccommodation): string {
  return [a.name, a.address].filter(Boolean).join(", ");
}

export function golfPassengerCount(party: GolfParty): number {
  return party.golfers + party.otherPassengers;
}

// ---------------------------------------------------------------------------
// Phone: country or region + number → E.164
// ---------------------------------------------------------------------------

/**
 * Build an E.164 number. Never guesses the country: the customer chose it.
 * Returns null when the result is not a plausible international number.
 */
export function toE164(region: string, rawNumber: string): string | null {
  const raw = rawNumber.trim();
  if (!/^[+(\d][\d\s().-]*$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, "");
  let e164: string;
  if (raw.startsWith("+")) {
    e164 = `+${digits}`;
    const entry = GOLF_PHONE_REGIONS.find((r) => r.id === region);
    // A + number must match the chosen region's dialling code (except "other").
    if (entry && entry.dial && !digits.startsWith(entry.dial)) return null;
  } else if (raw.startsWith("00")) {
    e164 = `+${digits.slice(2)}`;
  } else {
    const entry = GOLF_PHONE_REGIONS.find((r) => r.id === region);
    if (!entry || !entry.dial) return null;
    // Drop a national trunk prefix (0) where the country uses one.
    const national = entry.dial === "1" ? digits.replace(/^1(?=\d{10}$)/, "") : digits.replace(/^0+/, "");
    e164 = `+${entry.dial}${national}`;
  }
  const total = e164.length - 1;
  if (total < 8 || total > 15) return null;
  if (e164.startsWith("+44") && total !== 12) return null;
  if (e164.startsWith("+1") && total !== 11) return null;
  if (e164.startsWith("+353") && (total < 11 || total > 12)) return null;
  return e164;
}

// ---------------------------------------------------------------------------
// Partner link tag (after "#", e.g. /golf-transfers-northern-ireland/#partner=slieve-hotel)
// ---------------------------------------------------------------------------

export function parseGolfPartnerTag(hash: string): string | undefined {
  const m = /(?:^#|[#&])partner=([a-z0-9-]{1,40})(?:&|$)/i.exec(hash || "");
  const tag = m?.[1]?.toLowerCase();
  return tag && PARTNER_TAG.test(tag) ? tag : undefined;
}

// ---------------------------------------------------------------------------
// Test flag
// ---------------------------------------------------------------------------

/**
 * Tests never claim a conversion. Flagged when: the preview Worker handles it,
 * the address is on the owner's test list, or the name or notes contain the
 * word TEST (any case) as a whole word.
 */
export function golfIsTestEnquiry(input: {
  previewEnvironment?: boolean;
  email: string;
  name: string;
  notes?: string;
  ownerTestEmails?: readonly string[];
}): boolean {
  if (input.previewEnvironment) return true;
  const email = input.email.trim().toLowerCase();
  if ((input.ownerTestEmails ?? []).some((e) => e.trim().toLowerCase() === email && email)) return true;
  if (/^test[+.@]/.test(email) || /\+test@/.test(email)) return true;
  return /\btest\b/i.test(`${input.name} ${input.notes ?? ""}`);
}

export function parseOwnerTestEmails(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
}

// ---------------------------------------------------------------------------
// Journeys
// ---------------------------------------------------------------------------

function endpointLabel(
  endpoint: GolfEndpoint,
  ctx: { accommodation?: GolfAccommodation; round?: GolfRound },
): string {
  if (endpoint.startsWith("airport_")) return golfAirportLabel(endpoint.slice("airport_".length));
  if (endpoint === "accommodation") return ctx.accommodation ? accommodationLabel(ctx.accommodation) : "Accommodation";
  return ctx.round ? golfCourseLabel(ctx.round) : "Golf course";
}

function kindFor(from: GolfEndpoint, to: GolfEndpoint): GolfJourneyKind {
  if (from.startsWith("airport_")) return "airport_pickup";
  if (to.startsWith("airport_")) return "airport_dropoff";
  if (to === "course") return "to_course";
  if (from === "course") return "from_course";
  return "transfer";
}

/**
 * Sort by date, then time, then renumber 1..N. A journey without a time yet keeps its
 * place after the journey before it on the same day (or `sortTime` when given, e.g.
 * just before the tee-off for a trip to the course).
 */
export function numberGolfJourneys(
  journeys: Array<Omit<GolfJourney, "number"> & { number?: number; sortTime?: string }>,
): GolfJourney[] {
  let lastDate = "";
  let lastKey = "00:00";
  const keyed = journeys.map((j, i) => {
    if (j.date !== lastDate) {
      lastDate = j.date;
      lastKey = "00:00";
    }
    const key = j.time || j.sortTime || lastKey;
    lastKey = key;
    return { j, i, key };
  });
  return keyed
    .sort((a, b) => {
      if (a.j.date !== b.j.date) return a.j.date < b.j.date ? -1 : 1;
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return a.i - b.i;
    })
    .map(({ j }, index) => {
      const { sortTime: _s, number: _n, ...rest } = j;
      void _s;
      void _n;
      return { ...rest, number: index + 1 };
    });
}

/** Every journey has a date, a pickup time, a pickup and a destination. */
export function golfJourneysComplete(journeys: readonly GolfJourney[]): boolean {
  return (
    journeys.length > 0 &&
    journeys.length <= GOLF_MAX_JOURNEYS &&
    journeys.every((j) => isRealDate(j.date) && TIME.test(j.time) && j.pickup.trim().length >= 3 && j.destination.trim().length >= 3)
  );
}

/** First journey (by date and time). Used to fill the shared record's single-journey fields. */
export function firstGolfJourney(journeys: readonly GolfJourney[]): GolfJourney | undefined {
  return numberGolfJourneys([...journeys])[0];
}

// ---------------------------------------------------------------------------
// Owner amendments to the journey list (before quoting)
// ---------------------------------------------------------------------------

export type GolfJourneyEditResult = { ok: true; journeys: GolfJourney[] } | { ok: false; error: string };

/** Validate an owner-edited journey list. Past dates are refused; times may stay "" until quoting. */
export function validateOwnerGolfJourneys(raw: unknown, now: Date): GolfJourneyEditResult {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: "Add at least one journey." };
  if (raw.length > GOLF_MAX_JOURNEYS) return { ok: false, error: `Up to ${GOLF_MAX_JOURNEYS} journeys.` };
  const today = todayLondonDate(now);
  const latest = addDaysIso(today, GOLF_REQUEST_MAX_DAYS_AHEAD);
  const kinds: GolfJourneyKind[] = ["airport_pickup", "airport_dropoff", "to_course", "from_course", "transfer"];
  const out: Array<Omit<GolfJourney, "number">> = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object") return { ok: false, error: `Journey ${i + 1} is invalid.` };
    const r = item as Record<string, unknown>;
    const date = cleanText(r.date, 10);
    const time = cleanText(r.time, 5);
    const pickup = cleanText(r.pickup, LIMITS.address);
    const destination = cleanText(r.destination, LIMITS.address);
    const note = cleanText(r.note, LIMITS.journeyNote);
    const flight = cleanText(r.flightNumber, LIMITS.flight).toUpperCase();
    const kind = kinds.includes(r.kind as GolfJourneyKind) ? (r.kind as GolfJourneyKind) : "transfer";
    if ([date, time, pickup, destination, note, flight].some(tooLong)) return { ok: false, error: `Journey ${i + 1}: a field is too long.` };
    if (!isRealDate(date) || date < today || date > latest) return { ok: false, error: `Journey ${i + 1}: enter a valid future date.` };
    if (time && !TIME.test(time)) return { ok: false, error: `Journey ${i + 1}: enter the time as HH:MM.` };
    if (time && date === today) {
      const at = parseLondonLocalDateTime(date, time);
      if (!at || at.getTime() <= now.getTime()) return { ok: false, error: `Journey ${i + 1}: the time has passed.` };
    }
    if (pickup.length < 3 || destination.length < 3) return { ok: false, error: `Journey ${i + 1}: enter the pickup and destination.` };
    if (flight && !FLIGHT_NUMBER.test(flight)) return { ok: false, error: `Journey ${i + 1}: flight number is invalid.` };
    out.push({
      kind,
      date,
      time,
      pickup,
      destination,
      ...(flight ? { flightNumber: flight.replace(/\s+/g, "") } : {}),
      ...(note ? { note } : {}),
    });
  }
  return { ok: true, journeys: numberGolfJourneys(out) };
}

// ---------------------------------------------------------------------------
// Customer enquiry validation (the browser form mirrors these rules)
// ---------------------------------------------------------------------------

export type ValidatedGolfEnquiry = {
  customer: { name: string; email: string; phone: string };
  golf: GolfDetails;
  /** First-journey summary for the shared record's single-journey fields. */
  firstJourney: { pickup: string; destination: string; date: string; time: string; flightNumber?: string };
  passengers: number;
  consent: { termsAcceptedAt: string; termsVersion: string; privacyAcknowledged: true };
};

export type GolfValidationResult = { ok: true; value: ValidatedGolfEnquiry } | { ok: false; errors: Record<string, string> };

export function validateGolfEnquiry(
  input: Record<string, unknown>,
  now = new Date(),
  options: { previewEnvironment?: boolean; ownerTestEmails?: readonly string[]; severalDaysEnabled?: boolean } = {},
): GolfValidationResult {
  const errors: Record<string, string> = {};
  const text = (field: string, max: number, required: boolean, label: string): string => {
    const value = cleanText(input[field], max);
    if (tooLong(value)) {
      errors[field] = `${label} is too long.`;
      return "";
    }
    if (required && !value) errors[field] = `${label} is required.`;
    return value;
  };
  const today = todayLondonDate(now);
  const latest = addDaysIso(today, GOLF_REQUEST_MAX_DAYS_AHEAD);
  const dateField = (field: string, label: string, required = true): string => {
    const value = text(field, 10, required, label);
    if (!value) return "";
    if (!isRealDate(value)) errors[field] = `Enter a valid ${label.toLowerCase()}.`;
    else if (value < today || value > latest) errors[field] = "Choose a date between today and 18 months ahead.";
    return errors[field] ? "" : value;
  };
  const timeField = (field: string, label: string, required = true): string => {
    const value = text(field, 5, required, label);
    if (value && !TIME.test(value)) {
      errors[field] = "Enter the time as HH:MM.";
      return "";
    }
    return value;
  };
  const flightField = (field: string): string | undefined => {
    const raw = text(field, LIMITS.flight, false, "Flight number").toUpperCase();
    if (!raw) return undefined;
    if (!FLIGHT_NUMBER.test(raw)) {
      errors[field] = "Enter a valid flight number, e.g. EI3256.";
      return undefined;
    }
    return raw.replace(/\s+/g, "");
  };
  const future = (field: string, date: string, time: string) => {
    if (!date || !time || errors[field]) return;
    const at = parseLondonLocalDateTime(date, time);
    if (!at || at.getTime() <= now.getTime()) errors[field] = "This time has passed.";
  };

  // Request type
  const requestType = input.golfRequestType;
  if (!(GOLF_REQUEST_TYPES as readonly unknown[]).includes(requestType)) {
    return { ok: false, errors: { golfRequestType: "Choose one journey, return or several days." } };
  }
  const type = requestType as GolfRequestType;
  if (type === "several_days" && options.severalDaysEnabled === false) {
    return { ok: false, errors: { golfRequestType: "For a trip over several days, please email us your plan." } };
  }

  // Party
  const golfers = readCount(input.golfers);
  const others = readCount(input.otherPassengers) ?? (input.otherPassengers === undefined || input.otherPassengers === "" ? 0 : null);
  const golfBags = readCount(input.golfBags) ?? (input.golfBags === undefined || input.golfBags === "" ? 0 : null);
  const suitcases = readCount(input.suitcases) ?? (input.suitcases === undefined || input.suitcases === "" ? 0 : null);
  if (golfers === null) errors.golfers = "Enter the number of golfers.";
  if (others === null) errors.otherPassengers = "Enter a number.";
  if (golfBags === null || (golfBags ?? 0) > 40) errors.golfBags = "Enter the number of golf travel bags.";
  if (suitcases === null || (suitcases ?? 0) > 40) errors.suitcases = "Enter the number of suitcases.";
  const passengers = (golfers ?? 0) + (others ?? 0);
  if (golfers !== null && others !== null) {
    if (passengers < 1) errors.golfers = "Enter at least one passenger.";
    else if (passengers > GOLF_MAX_PASSENGERS) {
      errors.golfers = `For more than ${GOLF_MAX_PASSENGERS} passengers, please email us.`;
    }
  }
  const vehiclePreference = input.vehiclePreference === "business_class" ? "business_class" : "none";

  // Trip
  const accommodations: GolfAccommodation[] = [];
  const rounds: GolfRound[] = [];
  const journeys: Array<Omit<GolfJourney, "number"> & { sortTime?: string }> = [];
  let arrivalDate: string | undefined;
  let departureDate: string | undefined;
  let arrivalAirport: GolfAirportId | "none" | undefined;

  const readAccommodation = (nameField: string, addressField: string, required: boolean): GolfAccommodation | null => {
    const name = text(nameField, LIMITS.accommodationName, required, "Accommodation name");
    const address = text(addressField, LIMITS.address, required, "Accommodation address");
    if (address && address.length < 5) errors[addressField] = "Please enter the full address.";
    return name || address ? { name, address } : null;
  };

  if (type === "one_journey" || type === "return") {
    const from = input.collectFrom as GolfEndpoint;
    const to = input.takeTo as GolfEndpoint;
    if (!(GOLF_ENDPOINTS as readonly unknown[]).includes(from)) errors.collectFrom = "Choose where we collect you.";
    if (!(GOLF_ENDPOINTS as readonly unknown[]).includes(to)) errors.takeTo = "Choose where we take you.";
    if (from && to && from === to && from !== "course") errors.takeTo = "Choose a different destination.";
    const needsAccommodation = from === "accommodation" || to === "accommodation";
    const accommodation = needsAccommodation ? readAccommodation("accommodationName", "accommodationAddress", true) : null;
    if (accommodation) accommodations.push(accommodation);
    let round: GolfRound | undefined;
    if (from === "course" || to === "course") {
      const courseId = input.courseId as GolfCourseId;
      if (!GOLF_COURSES.some((c) => c.id === courseId)) errors.courseId = "Choose the golf course.";
      const courseOther = courseId === "other" ? text("courseOther", LIMITS.courseOther, true, "Course name") : "";
      round = { courseId, ...(courseOther ? { courseOther } : {}), date: "", teeOffTime: "" };
    }
    const date = dateField("journeyDate", "Date");
    const time = timeField("journeyTime", "Time");
    future("journeyTime", date, time);
    const touchesAirport = from?.startsWith?.("airport_") || to?.startsWith?.("airport_");
    const flightNumber = touchesAirport ? flightField("flightNumber") : undefined;
    const ctx = { ...(accommodation ? { accommodation } : {}), ...(round ? { round } : {}) };
    if (!errors.collectFrom && !errors.takeTo && date && time) {
      journeys.push({
        kind: kindFor(from, to),
        date,
        time,
        pickup: endpointLabel(from, ctx),
        destination: endpointLabel(to, ctx),
        ...(flightNumber ? { flightNumber } : {}),
      });
    }
    if (round && date) rounds.push({ ...round, date, teeOffTime: "" });
    if (type === "return") {
      const returnDate = dateField("returnDate", "Return date");
      const returnTime = timeField("returnTime", "Return time");
      if (returnDate && returnTime && date && time && !errors.returnTime) {
        const out = parseLondonLocalDateTime(date, time);
        const back = parseLondonLocalDateTime(returnDate, returnTime);
        if (!out || !back || back.getTime() <= out.getTime()) errors.returnTime = "The return must be after the first journey.";
      }
      if (!errors.collectFrom && !errors.takeTo && returnDate && returnTime && !errors.returnTime) {
        journeys.push({
          kind: kindFor(to, from),
          date: returnDate,
          time: returnTime,
          pickup: endpointLabel(to, ctx),
          destination: endpointLabel(from, ctx),
        });
      }
    }
  } else {
    arrivalDate = dateField("arrivalDate", "Arrival date") || undefined;
    departureDate = dateField("departureDate", "Departure date") || undefined;
    if (arrivalDate && departureDate) {
      if (departureDate < arrivalDate) errors.departureDate = "Departure must be on or after arrival.";
      else if (daysBetween(arrivalDate, departureDate) > GOLF_MAX_TRIP_DAYS) {
        errors.departureDate = `For trips longer than ${GOLF_MAX_TRIP_DAYS} days, please email us.`;
      }
    }
    const airport = input.arrivalAirport;
    if (airport === "none") arrivalAirport = "none";
    else if (GOLF_AIRPORTS.some((a) => a.id === airport)) arrivalAirport = airport as GolfAirportId;
    else errors.arrivalAirport = "Choose where you arrive.";
    const flightNumber = arrivalAirport && arrivalAirport !== "none" ? flightField("arrivalFlightNumber") : undefined;

    const rawAccommodations = Array.isArray(input.accommodations) ? input.accommodations : [];
    if (rawAccommodations.length > GOLF_MAX_ACCOMMODATIONS) errors.accommodations = `Up to ${GOLF_MAX_ACCOMMODATIONS} accommodations.`;
    for (const [i, a] of rawAccommodations.slice(0, GOLF_MAX_ACCOMMODATIONS).entries()) {
      const r = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
      const name = cleanText(r.name, LIMITS.accommodationName);
      const address = cleanText(r.address, LIMITS.address);
      if (tooLong(name) || tooLong(address)) errors[`accommodations.${i}`] = "Accommodation details are too long.";
      else if (!name && !address) continue;
      else if (!name || address.length < 5) errors[`accommodations.${i}`] = "Enter the accommodation name and full address.";
      else accommodations.push({ name, address });
    }
    if (accommodations.length === 0 && !errors.accommodations && !Object.keys(errors).some((k) => k.startsWith("accommodations."))) {
      errors["accommodations.0"] = "Enter where you are staying.";
    }

    const rawRounds = Array.isArray(input.rounds) ? input.rounds : [];
    if (rawRounds.length > GOLF_MAX_ROUNDS) errors.rounds = `Up to ${GOLF_MAX_ROUNDS} rounds.`;
    for (const [i, item] of rawRounds.slice(0, GOLF_MAX_ROUNDS).entries()) {
      const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const courseId = r.courseId as GolfCourseId;
      const courseOther = cleanText(r.courseOther, LIMITS.courseOther);
      const date = cleanText(r.date, 10);
      const tee = cleanText(r.teeOffTime, 5);
      const back = cleanText(r.returnCollectionTime, 5);
      const key = `rounds.${i}`;
      if (!GOLF_COURSES.some((c) => c.id === courseId)) errors[`${key}.courseId`] = "Choose the course.";
      else if (courseId === "other" && (!courseOther || tooLong(courseOther))) errors[`${key}.courseOther`] = "Enter the course name.";
      if (!isRealDate(date)) errors[`${key}.date`] = "Enter the date of this round.";
      else if (arrivalDate && departureDate && (date < arrivalDate || date > departureDate)) {
        errors[`${key}.date`] = "This round is outside your arrival and departure dates.";
      } else if (date < today || date > latest) errors[`${key}.date`] = "Choose a future date.";
      if (!TIME.test(tee)) errors[`${key}.teeOffTime`] = "Enter the tee-off time.";
      if (back && !TIME.test(back)) errors[`${key}.returnCollectionTime`] = "Enter the time as HH:MM.";
      else if (back && TIME.test(tee) && back <= tee) errors[`${key}.returnCollectionTime`] = "Return collection must be after tee-off.";
      if (!Object.keys(errors).some((k) => k.startsWith(`${key}.`))) {
        rounds.push({
          courseId,
          ...(courseId === "other" ? { courseOther } : {}),
          date,
          teeOffTime: tee,
          ...(back ? { returnCollectionTime: back } : {}),
        });
      }
    }
    if (rawRounds.length === 0) errors["rounds.0.courseId"] = "Add at least one round, or choose One journey.";

    if (!Object.keys(errors).length && arrivalDate && departureDate && arrivalAirport) {
      const stay = accommodations[0];
      const lastStay = accommodations[accommodations.length - 1];
      if (arrivalAirport !== "none") {
        journeys.push({
          kind: "airport_pickup",
          date: arrivalDate,
          time: "",
          pickup: golfAirportLabel(arrivalAirport),
          destination: accommodationLabel(stay),
          ...(flightNumber ? { flightNumber } : {}),
          note: "Pickup time set from your flight arrival",
          sortTime: "00:00",
        });
      }
      for (const round of rounds) {
        const course = golfCourseLabel(round);
        journeys.push({
          kind: "to_course",
          date: round.date,
          time: "",
          pickup: accommodationLabel(stay),
          destination: course,
          note: `Tee-off ${round.teeOffTime}`,
          sortTime: round.teeOffTime,
        });
        journeys.push({
          kind: "from_course",
          date: round.date,
          time: round.returnCollectionTime ?? "",
          pickup: course,
          destination: accommodationLabel(stay),
          ...(round.returnCollectionTime ? {} : { note: "Return collection time to be agreed", sortTime: `${round.teeOffTime}+` }),
        });
      }
      if (arrivalAirport !== "none") {
        journeys.push({
          kind: "airport_dropoff",
          date: departureDate,
          time: "",
          pickup: accommodationLabel(lastStay),
          destination: golfAirportLabel(arrivalAirport),
          note: "Pickup time agreed with you before quoting",
          sortTime: "23:59",
        });
      }
    }
  }

  const itineraryNotes = text("itineraryNotes", LIMITS.notes, false, "Additional requirements");

  // Customer
  const name = text("customerName", LIMITS.name, true, "Full name");
  if (name && name.length < 2) errors.customerName = "Please enter your full name.";
  const email = text("customerEmail", LIMITS.email, true, "Email address").toLowerCase();
  if (email) {
    const problem = emailAddressProblem(email);
    if (problem) errors.customerEmail = problem;
  }
  const phoneRegion = input.phoneRegion as GolfPhoneRegion;
  if (!GOLF_PHONE_REGIONS.some((r) => r.id === phoneRegion)) errors.phoneRegion = "Choose your country or region.";
  const phoneRaw = text("phoneNumber", LIMITS.phone, true, "Contact number");
  let phone = "";
  if (phoneRaw && !errors.phoneRegion) {
    phone = toE164(phoneRegion, phoneRaw) ?? "";
    if (!phone) {
      errors.phoneNumber =
        phoneRegion === "other" ? "Enter the full number starting with + and the country code." : "Please check the number for the country you chose.";
    }
  }

  // Referral
  const sourceRaw = input.referralSource;
  const source = GOLF_REFERRAL_SOURCES.some((s) => s.id === sourceRaw) ? (sourceRaw as GolfReferralSource) : undefined;
  const referredBy = text("referredBy", LIMITS.referredBy, false, "Who referred you");
  const partnerRaw = cleanText(input.partnerTag, LIMITS.partnerTag).toLowerCase();
  const partnerTag = partnerRaw && !tooLong(partnerRaw) && PARTNER_TAG.test(partnerRaw) ? partnerRaw : undefined;
  const landingRaw = cleanText(input.landingPage, 200);
  const landingPage = landingRaw && !tooLong(landingRaw) && /^\/[A-Za-z0-9/_-]*$/.test(landingRaw) ? landingRaw : undefined;
  const referrerRaw = cleanText(input.referrer, 120).toLowerCase();
  const referrer = referrerRaw && !tooLong(referrerRaw) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(referrerRaw) ? referrerRaw : undefined;
  const gclidRaw = cleanText(input.gclid, 200);
  const gclid = readBool(input.measurementConsent) && gclidRaw && !tooLong(gclidRaw) && /^[A-Za-z0-9_-]{10,200}$/.test(gclidRaw) ? gclidRaw : undefined;

  // Consent
  if (!readBool(input.termsAccepted)) errors.termsAccepted = "Please accept the Terms & Conditions.";
  const termsVersion = cleanText(input.termsVersion, LIMITS.termsVersion);
  if (!termsVersion || tooLong(termsVersion)) errors.termsVersion = "Terms version is missing.";

  if (journeys.length === 0 && Object.keys(errors).length === 0) errors.golfRequestType = "Tell us about at least one journey.";
  if (journeys.length > GOLF_MAX_JOURNEYS) errors.rounds = "Too many journeys for one enquiry. Please email us.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const numbered = numberGolfJourneys(journeys);
  const first = numbered[0];
  return {
    ok: true,
    value: {
      customer: { name, email, phone },
      passengers,
      golf: {
        requestType: type,
        ...(arrivalDate ? { arrivalDate } : {}),
        ...(departureDate ? { departureDate } : {}),
        ...(arrivalAirport ? { arrivalAirport } : {}),
        accommodations,
        rounds,
        party: { golfers: golfers ?? 0, otherPassengers: others ?? 0, golfBags: golfBags ?? 0, suitcases: suitcases ?? 0 },
        vehiclePreference,
        ...(itineraryNotes ? { itineraryNotes } : {}),
        phoneRegion,
        phoneAsTyped: phoneRaw,
        referral: {
          ...(source ? { source } : {}),
          ...(referredBy ? { referredBy } : {}),
          ...(partnerTag ? { partnerTag } : {}),
          ...(landingPage ? { landingPage } : {}),
          ...(referrer ? { referrer } : {}),
          ...(gclid ? { gclid } : {}),
        },
        journeys: numbered,
        isTest: golfIsTestEnquiry({
          previewEnvironment: options.previewEnvironment,
          email,
          name,
          notes: itineraryNotes,
          ownerTestEmails: options.ownerTestEmails,
        }),
      },
      firstJourney: {
        pickup: first.pickup,
        destination: first.destination,
        date: first.date,
        time: first.time,
        ...(first.flightNumber ? { flightNumber: first.flightNumber } : {}),
      },
      consent: { termsAcceptedAt: now.toISOString(), termsVersion, privacyAcknowledged: true },
    },
  };
}

// ---------------------------------------------------------------------------
// Customer-safe itinerary lines (emails, quotation page)
// ---------------------------------------------------------------------------

export function formatGolfDate(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function golfJourneyLine(j: GolfJourney): string {
  const when = `${formatGolfDate(j.date)}${j.time ? ` at ${j.time}` : ""}`;
  const flight = j.flightNumber ? ` · flight ${j.flightNumber}` : "";
  const note = j.note ? ` (${j.note})` : "";
  return `${when}: ${j.pickup} → ${j.destination}${flight}${note}`;
}

export function golfPartyLine(party: GolfParty): string {
  const people = `${party.golfers} golfer${party.golfers === 1 ? "" : "s"}${
    party.otherPassengers ? `, ${party.otherPassengers} other passenger${party.otherPassengers === 1 ? "" : "s"}` : ""
  }`;
  return `${people}; ${party.golfBags} golf travel bag${party.golfBags === 1 ? "" : "s"}, ${party.suitcases} suitcase${party.suitcases === 1 ? "" : "s"}`;
}
