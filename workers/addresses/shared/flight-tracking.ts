/**
 * Flight Tracking (Flighty calendar integration) — pure rules, no I/O.
 *
 * Which confirmed-booking legs need a flight in the dedicated "Flight Tracking" calendar,
 * how those flights are identified (so two customers on one aircraft share one entry), and
 * exactly what a calendar entry contains. Customer names, phone numbers, addresses, booking
 * references and payment details are never part of a calendar entry.
 */
import { normalizeFlightNumber, isValidFlightNumberFormat, type VerifiedFlight } from "./flight-lookup";
import { isOwnerOperationalTestBooking } from "./upcoming-jobs";

export const FLIGHT_TRACKING_CALENDAR_NAME = "My Airport Taxi NI – Flight Tracking";
/** Only flights arriving within this many days are looked up and added (Flighty tracks near-term flights). */
export const FLIGHT_TRACKING_LOOKAHEAD_DAYS = 45;
/** Marker kept in every entry description so a stray entry can be recognised as ours. */
export const FLIGHT_TRACKING_MARKER = "Added automatically by My Airport Taxi NI for Flighty flight tracking.";

export type FlightLegKind = "outbound" | "return";

const AIRPORTS: Array<{ code: string; name: string; pattern: RegExp }> = [
  { code: "DUB", name: "Dublin Airport", pattern: /dublin airport/i },
  { code: "BHD", name: "George Best Belfast City Airport", pattern: /belfast city airport|george best/i },
  { code: "BFS", name: "Belfast International Airport", pattern: /belfast international|aldergrove/i },
  { code: "LDY", name: "City of Derry Airport", pattern: /derry airport|city of derry/i },
];

export function airportForLabel(label: string | undefined | null): { code: string; name: string } | null {
  if (!label) return null;
  const hit = AIRPORTS.find((a) => a.pattern.test(label));
  return hit ? { code: hit.code, name: hit.name } : null;
}

function airportForCode(code: string | undefined | null): { code: string; name: string } | null {
  const upper = (code ?? "").trim().toUpperCase();
  const hit = AIRPORTS.find((a) => a.code === upper);
  return hit ? { code: hit.code, name: hit.name } : null;
}

/** The booking fields the rules read. A PaidBookingRecord satisfies this. */
export type FlightTrackingBooking = {
  paymentReference: string;
  customerReference?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  tripDate?: string;
  tripTime?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  isFromAirport?: boolean;
  airportCode?: string;
  status?: string;
  operationalStatus?: "confirmed" | "cancelled";
  cancelledAt?: string;
  cancelledLegs?: Array<FlightLegKind>;
  outboundCancelledAt?: string;
  returnCancelledAt?: string;
  isRefundTest?: boolean;
  isAmendmentTestFixture?: boolean;
};

export type FlightDemand = {
  leg: FlightLegKind;
  flightNumber: string;
  /** Pickup date = the flight's scheduled arrival date at our airport (London local, YYYY-MM-DD). */
  date: string;
  pickupTime: string;
  airportCode: string;
  airportName: string;
};

/** True when the whole booking no longer needs a driver. */
export function bookingIsCancelled(booking: FlightTrackingBooking): boolean {
  if (booking.operationalStatus === "cancelled") return true;
  if (booking.cancelledAt) return true;
  return booking.status === "cancelled" || booking.status === "refunded";
}

/**
 * Airport-collection legs of a confirmed booking whose flight we know. Never invents a
 * flight number: a leg with no valid flight number is simply not tracked.
 */
export function flightDemandsForBooking(booking: FlightTrackingBooking): FlightDemand[] {
  if (isOwnerOperationalTestBooking(booking)) return [];
  if (bookingIsCancelled(booking)) return [];
  const cancelled = new Set<FlightLegKind>(booking.cancelledLegs ?? []);
  if (booking.outboundCancelledAt) cancelled.add("outbound");
  if (booking.returnCancelledAt) cancelled.add("return");

  const demands: FlightDemand[] = [];

  const outFlight = normalizeFlightNumber(booking.flightNumber ?? "");
  const outAirport =
    airportForLabel(booking.pickupLabel) ?? (booking.isFromAirport ? airportForCode(booking.airportCode) : null);
  if (!cancelled.has("outbound") && outAirport && isValidFlightNumberFormat(outFlight) && booking.tripDate) {
    demands.push({
      leg: "outbound",
      flightNumber: outFlight,
      date: booking.tripDate,
      pickupTime: booking.tripTime ?? "",
      airportCode: outAirport.code,
      airportName: outAirport.name,
    });
  }

  // The return leg collects from the outbound drop-off.
  const retFlight = normalizeFlightNumber(booking.returnFlightNumber ?? "");
  const retAirport = airportForLabel(booking.dropoffLabel);
  if (
    !cancelled.has("return") &&
    booking.returnJourney &&
    retAirport &&
    isValidFlightNumberFormat(retFlight) &&
    booking.returnDate
  ) {
    demands.push({
      leg: "return",
      flightNumber: retFlight,
      date: booking.returnDate,
      pickupTime: booking.returnTime ?? "",
      airportCode: retAirport.code,
      airportName: retAirport.name,
    });
  }
  return demands;
}

/**
 * One tracked flight = one flight number arriving at one of our airports on one date, however
 * many customers are on it. Used as the store key, so a second booking on the same aircraft
 * attaches to the existing entry instead of creating another.
 */
export function flightIdentity(demand: Pick<FlightDemand, "flightNumber" | "airportCode" | "date">): string {
  return `${normalizeFlightNumber(demand.flightNumber)}_${demand.airportCode.toUpperCase()}_${demand.date}`;
}

/** Whole days from `today` (YYYY-MM-DD) to `date` (YYYY-MM-DD). */
export function daysBetweenYmd(today: string, date: string): number {
  const a = Date.parse(`${today}T12:00:00Z`);
  const b = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  return Math.round((b - a) / 86_400_000);
}

export type FlightWindow = "past" | "tracking" | "too_early";

/** Past flights are left alone; flights further out than the look-ahead wait until they are closer. */
export function flightWindow(date: string, todayYmd: string): FlightWindow {
  const days = daysBetweenYmd(todayYmd, date);
  if (Number.isNaN(days)) return "past";
  if (days < -1) return "past";
  if (days > FLIGHT_TRACKING_LOOKAHEAD_DAYS) return "too_early";
  return "tracking";
}

/** The verified flight data a calendar entry is built from. Nothing here is guessed. */
export type TrackedFlightDetails = {
  flightNumber: string;
  airline: string;
  airlineIata: string | null;
  departureIata: string;
  arrivalIata: string;
  departureAirportName: string | null;
  arrivalAirportName: string | null;
  departureScheduledUtc: string;
  arrivalScheduledUtc: string;
  departureScheduledLocal: string | null;
  arrivalScheduledLocal: string | null;
};

const IATA = /^[A-Z]{3}$/;

/** Flight facts from a verified lookup, or null when anything the entry needs is missing. */
export function trackedDetailsFromLookup(flightNumber: string, flight: VerifiedFlight): TrackedFlightDetails | null {
  const dep = flight.departureIata?.trim().toUpperCase() ?? "";
  const arr = flight.arrivalIata?.trim().toUpperCase() ?? "";
  if (!IATA.test(dep) || !IATA.test(arr)) return null;
  if (!flight.departureScheduledUtc || !flight.arrivalScheduledUtc) return null;
  const start = Date.parse(flight.departureScheduledUtc);
  const end = Date.parse(flight.arrivalScheduledUtc);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return null;
  const number = normalizeFlightNumber(flightNumber);
  if (!isValidFlightNumberFormat(number)) return null;
  return {
    flightNumber: number,
    airline: flight.airline && flight.airline !== "Airline" ? flight.airline : "",
    airlineIata: flight.airlineIata ?? null,
    departureIata: dep,
    arrivalIata: arr,
    departureAirportName: flight.departureAirportName ?? null,
    arrivalAirportName: flight.arrivalAirportName ?? null,
    departureScheduledUtc: new Date(start).toISOString(),
    arrivalScheduledUtc: new Date(end).toISOString(),
    departureScheduledLocal: flight.departureScheduledLocal ?? null,
    arrivalScheduledLocal: flight.arrivalScheduledLocal ?? null,
  };
}

/** "Flight: BA1234 from LHR to BFS" */
export function flightTrackingTitle(details: Pick<TrackedFlightDetails, "flightNumber" | "departureIata" | "arrivalIata">): string {
  return `Flight: ${normalizeFlightNumber(details.flightNumber)} from ${details.departureIata} to ${details.arrivalIata}`;
}

/**
 * Key stored on the calendar entry (hidden extended property) so an existing entry for the
 * same aircraft is found and reused even if our own records were lost.
 */
export function flightCalendarKey(details: Pick<TrackedFlightDetails, "flightNumber" | "departureScheduledUtc">): string {
  return `${normalizeFlightNumber(details.flightNumber)}@${details.departureScheduledUtc}`;
}

export type FlightCalendarEvent = {
  summary: string;
  description: string;
  location: string;
  startUtc: string;
  endUtc: string;
  calendarKey: string;
  /** Changes whenever anything shown in the entry changes. */
  signature: string;
};

function airportLine(iata: string, name: string | null): string {
  return name ? `${name} (${iata})` : iata;
}

/** The complete calendar entry for a flight. Contains flight facts only — no customer data. */
export function buildFlightCalendarEvent(details: TrackedFlightDetails): FlightCalendarEvent {
  const lines = [
    details.airline ? `Airline: ${details.airline}${details.airlineIata ? ` (${details.airlineIata})` : ""}` : null,
    `Flight number: ${normalizeFlightNumber(details.flightNumber)}`,
    `Departure airport: ${airportLine(details.departureIata, details.departureAirportName)}`,
    `Arrival airport: ${airportLine(details.arrivalIata, details.arrivalAirportName)}`,
    `Scheduled departure: ${details.departureScheduledLocal ? `${details.departureScheduledLocal} local, ` : ""}${details.departureScheduledUtc}`,
    `Scheduled arrival: ${details.arrivalScheduledLocal ? `${details.arrivalScheduledLocal} local, ` : ""}${details.arrivalScheduledUtc}`,
    "",
    FLIGHT_TRACKING_MARKER,
  ].filter((line): line is string => line !== null);
  const event = {
    summary: flightTrackingTitle(details),
    description: lines.join("\n"),
    location: airportLine(details.departureIata, details.departureAirportName),
    startUtc: details.departureScheduledUtc,
    endUtc: details.arrivalScheduledUtc,
    calendarKey: flightCalendarKey(details),
  };
  return { ...event, signature: [event.summary, event.description, event.location, event.startUtc, event.endUtc].join("|") };
}
