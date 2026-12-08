/**
 * Concerts & Events: the journeys of one event request / booking.
 *
 * An event booking is ONE master booking with ONE agreed payment. Each journey leg (the trip
 * to the event, and the collection afterwards) is its own journey with its own route, date and
 * time, and becomes its own driver job (same model as Golf Transfers: master + "-J02").
 *
 * Pure functions only: used by the Worker (jobs, calendar), the emails and the dashboards.
 * Golf and Business Class records never produce event journeys.
 */

import type { BespokeQuoteJourney, BespokeQuoteRecord } from "./bespoke-quote";
import { formatUkDateTime } from "./uk-time";

export type EventJourneyKind = "outbound" | "return";

export type EventJourney = {
  /** 1 = the first journey (the master booking's own job). */
  number: number;
  kind: EventJourneyKind;
  /** Short plain label, e.g. "To the event". */
  label: string;
  pickup: string;
  pickupPlaceId?: string;
  destination: string;
  destinationPlaceId?: string;
  /** Europe/London YYYY-MM-DD: the date the car is needed, so an after-midnight collection is the NEXT day. */
  date: string;
  /** Europe/London HH:MM */
  time: string;
  /** This journey starts on a later calendar day than journey 1 (for example a 00:45 collection). */
  laterDay: boolean;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

function weekdayName(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? "" : WEEKDAYS[d.getUTCDay()];
}

/** Journeys of an event request, in travel order. Always at least one. */
export function eventJourneysOfJourney(j: BespokeQuoteJourney): EventJourney[] {
  const legs = j.serviceLegs ?? [];
  const knowsLegs = legs.length > 0;
  const first: EventJourney = {
    number: 1,
    kind: "outbound",
    label: knowsLegs ? (legs.includes("to_event") ? "To the event" : "Collection from the event") : "Outward journey",
    pickup: j.pickupAddress,
    ...(j.pickupPlaceId ? { pickupPlaceId: j.pickupPlaceId } : {}),
    destination: j.destinationAddress,
    ...(j.destinationPlaceId ? { destinationPlaceId: j.destinationPlaceId } : {}),
    date: j.date,
    time: j.time,
    laterDay: false,
  };
  if (!j.returnJourney || !j.returnDate || !j.returnTime) return [first];
  // A stated return route is used as given; otherwise the return is the outward journey reversed.
  const second: EventJourney = j.returnLeg
    ? {
        number: 2,
        kind: "return",
        label: knowsLegs ? "Collection from the event" : "Return journey",
        pickup: j.returnLeg.pickupAddress,
        ...(j.returnLeg.pickupPlaceId ? { pickupPlaceId: j.returnLeg.pickupPlaceId } : {}),
        destination: j.returnLeg.destinationAddress,
        ...(j.returnLeg.destinationPlaceId ? { destinationPlaceId: j.returnLeg.destinationPlaceId } : {}),
        date: j.returnDate,
        time: j.returnTime,
        laterDay: j.returnDate > j.date,
      }
    : {
        number: 2,
        kind: "return",
        label: knowsLegs ? "Collection from the event" : "Return journey",
        pickup: j.destinationAddress,
        ...(j.destinationPlaceId ? { pickupPlaceId: j.destinationPlaceId } : {}),
        destination: j.pickupAddress,
        ...(j.pickupPlaceId ? { destinationPlaceId: j.pickupPlaceId } : {}),
        date: j.returnDate,
        time: j.returnTime,
        laterDay: j.returnDate > j.date,
      };
  return [first, second];
}

/** Event journeys of a quotation record. Empty for Golf and Business Class (they never use this model). */
export function eventJourneysOf(record: Pick<BespokeQuoteRecord, "category" | "golf" | "journey">): EventJourney[] {
  if (record.category !== "event" || record.golf) return [];
  return eventJourneysOfJourney(record.journey);
}

/** True when the booking needs more than one driver job (master + journey jobs). */
export function isMultiJourneyEvent(record: Pick<BespokeQuoteRecord, "category" | "golf" | "journey">): boolean {
  return eventJourneysOf(record).length > 1;
}

/** Job key for journey n: the master payment reference for journey 1, "-J02"… after (same shape as Golf). */
export function eventJourneyReference(masterPaymentReference: string, number: number): string {
  return number === 1 ? masterPaymentReference : `${masterPaymentReference}-J${String(number).padStart(2, "0")}`;
}

/** "22-05-2027 at 00:45" — the same date wording as the other customer emails. */
export function eventJourneyWhen(journey: Pick<EventJourney, "date" | "time">): string {
  return formatUkDateTime(journey.date, journey.time, { withZoneLabel: false }) || `${journey.date} ${journey.time}`;
}

/**
 * A collection in the small hours belongs to the night before in everyday speech
 * ("after the Friday concert") but is dated the next day. Say so, so nobody reads the wrong day.
 */
export function eventJourneyAfterMidnightNote(journey: EventJourney): string {
  if (!journey.laterDay) return "";
  const day = weekdayName(journey.date);
  const hour = Number(journey.time.slice(0, 2));
  if (Number.isFinite(hour) && hour < 6) return `After midnight — early hours of ${day || journey.date}`;
  return day ? `On ${day}` : "";
}

/** One operational line per journey, e.g. "J2 Collection from the event: 22-05-2027 at 00:45, A → B". */
export function eventJourneyLine(journey: EventJourney): string {
  return `J${journey.number} ${journey.label}: ${eventJourneyWhen(journey)}, ${journey.pickup} → ${journey.destination}`;
}
