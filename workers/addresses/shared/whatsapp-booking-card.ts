/**
 * What a booking message's picture card says (owner approval, 20 Dec 2026).
 *
 * The card is the live WhatsApp quotation's navy-and-emerald design (shared/whatsapp-quote-card.ts)
 * with a status where the fare would be. Rules:
 * - Everything on it comes from the stored booking (and, for driver messages, the driver details the
 *   driver confirmed). Nothing is guessed: where a fact is missing it is left off, and where the
 *   booking is not in a state the message assumes (cancelled, refunded, a flight already added) there
 *   is no card at all, so the message goes with the usual logo banner.
 * - Places are named at town level (quoteCardPlaceLabel): never a house number or a full address.
 *   The full address stays in the message text, as approved.
 * - No phone numbers and no customer names are drawn.
 */
import { formatPartialRegistration } from "./partial-registration";
import { ESTATE_CUSTOMER_NAME, EXECUTIVE_CUSTOMER_NAME, MINIBUS_CUSTOMER_NAME, SALOON_CUSTOMER_NAME } from "./vehicle-display";
import { matchServedAirportCode } from "./served-airports";
import type { PictureCardKind } from "./whatsapp-picture-cards";
import {
  quoteCardDateLabel,
  quoteCardPlaceLabel,
  type QuoteCardFacts,
  type QuoteCardLeg,
  type QuoteCardTimeKind,
} from "./whatsapp-quote-card";

/** The parts of a paid booking the card may use. */
export type BookingCardBooking = {
  status?: string | null;
  paymentMethod?: string | null;
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  returnJourney?: boolean | null;
  tripDate?: string | null;
  tripTime?: string | null;
  returnDate?: string | null;
  returnTime?: string | null;
  flightNumber?: string | null;
  returnFlightNumber?: string | null;
  passengers?: number | null;
  suitcases?: number | null;
  vehicle?: string | null;
};

/** The parts of a tracked journey (one leg) the card may use. */
export type BookingCardJob = {
  pickupLabel?: string | null;
  dropoffLabel?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  journeyLeg?: "outbound" | "return" | null;
};

export type BookingCardDriver = {
  name?: string | null;
  carColour?: string | null;
  carMake?: string | null;
  carModel?: string | null;
  registration?: string | null;
};

export type BookingCardInput = {
  kind: PictureCardKind;
  booking?: BookingCardBooking | null;
  job?: BookingCardJob | null;
  driver?: BookingCardDriver | null;
};

/** Bookings a customer is still travelling on. */
const ACTIVE_STATUSES = new Set(["confirmed", "partially_refunded"]);

const STATUS_SIZES = { max: 120, min: 72 };

function airportCode(label: string | null | undefined): string | null {
  return label ? matchServedAirportCode(label) : null;
}

function vehicleName(raw: string | null | undefined): string {
  const value = (raw ?? "").trim().toLowerCase();
  if (/business|executive/.test(value)) return EXECUTIVE_CUSTOMER_NAME;
  if (/minibus|[78]|seven|eight/.test(value)) return MINIBUS_CUSTOMER_NAME;
  if (/estate/.test(value)) return ESTATE_CUSTOMER_NAME;
  if (/saloon/.test(value)) return SALOON_CUSTOMER_NAME;
  return "";
}

function count(value: number | null | undefined, one: string, many: string): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return `${value} ${value === 1 ? one : many}`;
}

function cleanFlight(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, "").toUpperCase().slice(0, 10);
}

function firstName(value: string | null | undefined): string {
  const first = (value ?? "").trim().split(/\s+/)[0] ?? "";
  return /^[\p{L}'-]{1,20}$/u.test(first) ? first : "";
}

type Leg = { pickup: string; dropoff: string; date: string; time: string; flight: string; isReturn: boolean };

/** The journey this message is about: the tracked leg when there is one, else the booking's first leg. */
function legOf(input: BookingCardInput): Leg | null {
  const b = input.booking ?? null;
  const j = input.job ?? null;
  const isReturn = j?.journeyLeg === "return";
  if (j && (j.pickupLabel || b)) {
    return {
      pickup: (j.pickupLabel ?? (isReturn ? b?.dropoffLabel : b?.pickupLabel) ?? "").trim(),
      dropoff: (j.dropoffLabel ?? (isReturn ? b?.pickupLabel : b?.dropoffLabel) ?? "").trim(),
      date: (j.tripDate ?? (isReturn ? b?.returnDate : b?.tripDate) ?? "").trim(),
      time: (j.tripTime ?? (isReturn ? b?.returnTime : b?.tripTime) ?? "").trim(),
      flight: cleanFlight(isReturn ? b?.returnFlightNumber : b?.flightNumber),
      isReturn,
    };
  }
  if (!b) return null;
  return {
    pickup: (b.pickupLabel ?? "").trim(),
    dropoff: (b.dropoffLabel ?? "").trim(),
    date: (b.tripDate ?? "").trim(),
    time: (b.tripTime ?? "").trim(),
    flight: cleanFlight(b.flightNumber),
    isReturn: false,
  };
}

function timeKind(_pickup: string): QuoteCardTimeKind {
  // A booking's time is the collection the customer booked (at an airport too): never called a landing.
  return "collection";
}

function dateOnly(legs: QuoteCardLeg[]): QuoteCardLeg[] {
  return legs.map((l) => ({ ...l, timeLabel: null }));
}

/**
 * The card for one message, or null when the message should go with the usual banner.
 * Pure: the same booking always gives the same card.
 */
export function buildBookingCardFacts(input: BookingCardInput): QuoteCardFacts | null {
  const b = input.booking ?? null;
  if (b && !ACTIVE_STATUSES.has(String(b.status ?? ""))) return null;
  const leg = legOf(input);
  if (!leg || !leg.pickup || !leg.dropoff) return null;

  const from = quoteCardPlaceLabel(leg.pickup, airportCode(leg.pickup));
  const to = quoteCardPlaceLabel(leg.dropoff, airportCode(leg.dropoff));
  const party = b ? [count(b.passengers, "passenger", "passengers"), count(b.suitcases, "suitcase", "suitcases")].filter(Boolean).join(" · ") : "";
  const vehicle = b ? vehicleName(b.vehicle) : "";
  const oneLeg: QuoteCardLeg[] = leg.date
    ? [{ heading: null, dateLabel: quoteCardDateLabel(leg.date), timeLabel: leg.time || null, timeKind: timeKind(leg.pickup) }]
    : [];
  const flightLine = leg.flight ? `Flight ${leg.flight}` : "";
  const base = { from, to, returnJourney: false, legs: oneLeg, partyLabel: party, vehicleLabel: vehicle, fareSizes: STATUS_SIZES };

  switch (input.kind) {
    case "booking_confirmed": {
      // Paid status comes from the booking record only.
      if (!b || b.status !== "confirmed") return null;
      const deposit = b.paymentMethod === "DEPOSIT_CASH" || b.paymentMethod === "DEPOSIT_CARD_BALANCE";
      const returnJourney = b.returnJourney === true;
      const legs: QuoteCardLeg[] = [];
      if (b.tripDate) {
        legs.push({
          heading: returnJourney ? "Out" : null,
          dateLabel: quoteCardDateLabel(b.tripDate),
          timeLabel: b.tripTime?.trim() || null,
          timeKind: timeKind(b.pickupLabel ?? ""),
        });
        if (returnJourney && b.returnDate) {
          legs.push({
            heading: "Back",
            dateLabel: quoteCardDateLabel(b.returnDate),
            timeLabel: b.returnTime?.trim() || null,
            timeKind: timeKind(b.dropoffLabel ?? ""),
          });
        }
      }
      const flights = [cleanFlight(b.flightNumber), returnJourney ? cleanFlight(b.returnFlightNumber) : ""].filter(Boolean);
      return {
        ...base,
        from: quoteCardPlaceLabel(b.pickupLabel, airportCode(b.pickupLabel)),
        to: quoteCardPlaceLabel(b.dropoffLabel, airportCode(b.dropoffLabel)),
        returnJourney,
        legs,
        fareCaption: "BOOKING CONFIRMED",
        fareLabel: deposit ? "Deposit paid" : "Paid",
        extraLines: flights.length ? [`Flight ${flights.join(" · ")}`] : [],
      };
    }
    case "add_flight_number": {
      // The request only makes sense while the flight is missing; once added the card would be wrong.
      if (!b) return null;
      if (airportCode(leg.pickup)) {
        if (leg.flight) return null;
        return { ...base, fareCaption: "FLIGHT NUMBER", fareLabel: "Please add", extraLines: [] };
      }
      // The airport collection is the way back.
      const back = b.returnJourney === true && !input.job ? b : null;
      if (!back || !airportCode(back.dropoffLabel) || cleanFlight(back.returnFlightNumber) || !back.returnDate) return null;
      return {
        ...base,
        from: quoteCardPlaceLabel(back.dropoffLabel, airportCode(back.dropoffLabel)),
        to: quoteCardPlaceLabel(back.pickupLabel, airportCode(back.pickupLabel)),
        legs: [{ heading: null, dateLabel: quoteCardDateLabel(back.returnDate), timeLabel: back.returnTime?.trim() || null, timeKind: "collection" }],
        fareCaption: "FLIGHT NUMBER",
        fareLabel: "Please add",
        extraLines: [],
      };
    }
    case "journey_reminder":
      if (!leg.time) return null;
      // The collection time is the big figure, so the left side gives the date only.
      return { ...base, legs: dateOnly(oneLeg), fareCaption: "JOURNEY REMINDER", fareLabel: leg.time, extraLines: flightLine ? [flightLine] : [] };
    case "airport_pickup":
      if (!leg.time || !airportCode(leg.pickup)) return null;
      return { ...base, legs: dateOnly(oneLeg), fareCaption: "AIRPORT COLLECTION", fareLabel: leg.time, extraLines: flightLine ? [flightLine] : [] };
    case "driver_details": {
      const d = input.driver ?? null;
      const reg = formatPartialRegistration(d?.registration);
      const car = [d?.carColour, d?.carMake, d?.carModel].map((v) => String(v ?? "").trim()).filter(Boolean).join(" ");
      const name = firstName(d?.name);
      if (!reg && !car && !name) return null;
      return {
        ...base,
        fareCaption: "YOUR DRIVER",
        fareLabel: name || "Your driver",
        vehicleLabel: car.slice(0, 40),
        extraLines: reg ? [`Reg ${reg}`] : [],
      };
    }
    case "driver_on_the_way":
      return { ...base, fareCaption: "DRIVER UPDATE", fareLabel: "On the way", extraLines: [] };
    case "driver_arrived":
      return { ...base, fareCaption: "DRIVER UPDATE", fareLabel: "Arrived", extraLines: [] };
    default:
      return null;
  }
}

/**
 * A made-up booking for the dashboard preview and tests (no real customer, place-level labels only
 * as a real booking would give them). Every message type has one.
 */
export function sampleBookingCardInput(kind: PictureCardKind): BookingCardInput {
  const booking: BookingCardBooking = {
    status: "confirmed",
    paymentMethod: "FULL_ONLINE",
    pickupLabel: "12 Example Avenue, Belfast BT1 1AA",
    dropoffLabel: "Dublin Airport (DUB), Dublin",
    returnJourney: kind === "booking_confirmed",
    tripDate: "2027-01-14",
    tripTime: "05:30",
    returnDate: "2027-01-21",
    returnTime: "18:45",
    flightNumber: kind === "add_flight_number" ? null : "EI3328",
    returnFlightNumber: null,
    passengers: 2,
    suitcases: 2,
    vehicle: "Business Class",
  };
  if (kind === "add_flight_number" || kind === "airport_pickup" || kind === "driver_arrived") {
    // An airport collection: Dublin Airport to the (made-up) home address.
    return {
      kind,
      booking: { ...booking, pickupLabel: booking.dropoffLabel, dropoffLabel: booking.pickupLabel, flightNumber: kind === "add_flight_number" ? null : "EI3329" },
      job: null,
    };
  }
  return {
    kind,
    booking,
    job: null,
    driver: kind === "driver_details" ? { name: "Sam Example", carColour: "Black", carMake: "Skoda", carModel: "Superb", registration: "AB12 CDE" } : null,
  };
}
