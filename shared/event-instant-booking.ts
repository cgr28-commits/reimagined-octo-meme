/**
 * Instant price and online payment on ONE chosen event form (Down Royal, Boxing Day 2026; owner approval 22 Dec 2026).
 *
 * The event, its venue address, date and traffic allowance are fixed here, on the server's side: a browser only ever
 * names the event. Everything else is reused: fares from the website's own calculator, availability from the Smart
 * Availability engine and the reservation ledger, payment and booking from the event quotation path.
 *
 * Owner rules:
 *  - Saloon and Estate are one driver (the owner) and one diary, never two cars. Both journeys booked together get the
 *    website's return discount off the two vehicle fares (owner, 22 Dec 2026). No Smart Journey, Empty Run or promo discount.
 *  - 20 minutes' race traffic on every racecourse journey, on top of the usual buffers.
 *  - 10 minutes' waiting at each pickup (the strict maximum, shared/race-day-waiting.ts), also at his other address
 *    pickups that day when these journeys are checked against them.
 *  - The 7-Seater follows the owner's "Block 7-Seater only" dates. Business Class stays an enquiry.
 *
 * Pure: no storage, no network.
 */
import { evaluateSmartAvailability, resolveSmartOpsPoint, type SmartCoords, type SmartOccupiedJob } from "./smart-conflict";
import type { SmartAvailabilityException, SmartAvailabilityRule } from "./smart-availability";
import type { SmartOpsConfig } from "./smart-ops-config";
import type { UnavailablePeriod } from "./booking-notice";
import { OCCUPANCY_DEFAULTS } from "./booking-occupancy";
import { RACE_DAY_WAITING_MINUTES, RACE_DAY_WAITING_VERSION, type WaitingPolicyRecord } from "./race-day-waiting";
import { parseLondonLocalDateTime } from "./uk-time";

export type InstantEvent = {
  /** Listing ids of this event's page start with this (tourPerformanceAsEvent). */
  eventIdPrefix: string;
  venueName: string;
  venueAddress: string;
  venuePattern: RegExp;
  date: string;
  trafficMinutes: number;
  /** Allowed at each pickup, and the most the driver waits. */
  waitingMinutes: number;
};

export const INSTANT_EVENTS: readonly InstantEvent[] = [
  {
    eventIdPrefix: "tour-down-royal-boxing-day-races-2026-",
    venueName: "Down Royal Racecourse",
    venueAddress: "Down Royal Racecourse, Maze, Lisburn BT27 5RW",
    venuePattern: /\bdown\s*royal\b/i,
    date: "2026-12-26",
    trafficMinutes: 20,
    waitingMinutes: RACE_DAY_WAITING_MINUTES,
  },
];

export function instantEventById(eventId: unknown): InstantEvent | null {
  return typeof eventId === "string" ? (INSTANT_EVENTS.find((e) => eventId.startsWith(e.eventIdPrefix)) ?? null) : null;
}

/** A journey to or from one of these events on its day: never given a Smart Journey fare, wherever it is booked. */
export function isInstantEventJourney(pickup: string, dropoff: string, date: string): boolean {
  return INSTANT_EVENTS.some((e) => e.date === date && (e.venuePattern.test(pickup) || e.venuePattern.test(dropoff)));
}

/** The policy a new event request comes under: only this event, and only when the form that sent it showed the policy. */
export function waitingPolicyFor(event: { venue?: string; date?: string } | undefined, shownVersion: unknown): WaitingPolicyRecord | null {
  if (shownVersion !== RACE_DAY_WAITING_VERSION || !event) return null;
  const e = INSTANT_EVENTS.find((x) => x.date === event.date && x.venuePattern.test(event.venue ?? ""));
  return e ? { minutes: e.waitingMinutes, version: RACE_DAY_WAITING_VERSION } : null;
}

/** Days the owner is the only driver working: his Business Class jobs take his Saloon and Estate time too. */
export const SINGLE_DRIVER_DATES: readonly string[] = ["2026-12-26"];
export const isSingleDriverDate = (date: string | null | undefined) => SINGLE_DRIVER_DATES.includes(String(date ?? "").slice(0, 10));

/**
 * On those days only, a Business Class job counts in the owner's own diary (it normally has a separate one). The 7-Seater
 * keeps its own diary: another driver drives it. Every other day is returned unchanged.
 */
export function withSingleDriverJobs<T extends { tripDate?: string | null; vehicle?: string | null; resource?: string | null }>(jobs: T[], requestedDate: string | null | undefined): T[] {
  if (!isSingleDriverDate(requestedDate)) return jobs;
  return jobs.map((j) => (j.resource === "executive" || /executive|business class/i.test(String(j.vehicle ?? "")) ? { ...j, resource: "owner", vehicle: "Saloon", otherCar: true } : j));
}

export const INSTANT_VEHICLES = ["saloon", "estate"] as const;
export type InstantVehicle = (typeof INSTANT_VEHICLES)[number];
export const INSTANT_MAX_PASSENGERS = 4;

export type InstantLegKind = "to_event" | "from_event";

/** One car's price. `legs` are the one-way fares; the total has the return discount taken off when both ways are booked. */
export type InstantFare = {
  totalGbp: number;
  legs: Array<{ kind: InstantLegKind; fareGbp: number }>;
  returnDiscount?: { percent: number; savingGbp: number };
};

/** One priced journey as the server measured it. `minutes` already includes the traffic and waiting allowances. */
export type InstantLeg = {
  kind: InstantLegKind;
  pickup: string;
  dropoff: string;
  pickupPoint: SmartCoords | null;
  dropoffPoint: SmartCoords | null;
  date: string;
  time: string;
  minutes: number;
  distanceKm?: number;
};

/** Kept on the quotation record so the hold, the jobs and later availability checks use the same times. */
export type InstantBookingDetails = {
  vehicle: InstantVehicle;
  vehicleLabel: string;
  trafficMinutes: number;
  /** Waiting already inside each leg's minutes. Missing on bookings made before 22 Dec 2026: 0. */
  waitingMinutes?: number;
  legs: Array<InstantLeg & { fareGbp: number }>;
  /** Taken off the two fares above for booking both ways together. */
  returnDiscountGbp?: number;
};

export function sevenSeaterFullMessage(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  const month = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][(m ?? 1) - 1];
  return `7-Seater: No availability left for ${d} ${month}`;
}

export type TakenInterval = { startMs: number; endMs: number };

export type DiaryInput = {
  /** Every job the owner drives near the day, whatever the car. */
  occupied: SmartOccupiedJob[];
  /** Time already held or booked in the reservation ledger (its own margins included). */
  taken: TakenInterval[];
  rules: SmartAvailabilityRule[];
  exceptions: SmartAvailabilityException[];
  /** The owner's own blocked periods only. */
  periods: UnavailablePeriod[];
  config: SmartOpsConfig;
  now: Date;
};

const MIN = 60_000;
export const minutesOf = (date: string, time: string) => parseLondonLocalDateTime(date, time)?.getTime() ?? NaN;

/** The time a leg takes in the ledger: the same margins as occupancyClaimsForBooking (no airport collections here). */
export function legInterval(leg: Pick<InstantLeg, "date" | "time" | "minutes">): TakenInterval {
  const at = minutesOf(leg.date, leg.time);
  return { startMs: at - OCCUPANCY_DEFAULTS.safetyMarginMinutes * MIN, endMs: at + (leg.minutes + OCCUPANCY_DEFAULTS.safetyMarginMinutes) * MIN };
}

export function legAsJob(leg: InstantLeg, id: string): SmartOccupiedJob {
  return {
    id, pickupLabel: leg.pickup, dropoffLabel: leg.dropoff, pickup: leg.pickupPoint, dropoff: leg.dropoffPoint,
    tripDate: leg.date, tripTime: leg.time, durationMinutes: leg.minutes, vehicle: "Saloon", resource: "owner",
  };
}

/** Jobs near the leg that can't be placed on a map: the drive to or from them can't be checked. */
export function unplacedJobs(occupied: SmartOccupiedJob[], date: string): SmartOccupiedJob[] {
  return occupied.filter(
    (j) => j.tripDate === date && (!resolveSmartOpsPoint(j.pickup, j.pickupLabel, j.airportCode) || !resolveSmartOpsPoint(j.dropoff, j.dropoffLabel, j.airportCode)),
  );
}

/** Can the owner drive this leg: his diary with driving time between jobs, his blocked times, and the ledger. */
export function legFits(leg: InstantLeg, diary: DiaryInput, sibling?: InstantLeg | null): boolean {
  const at = minutesOf(leg.date, leg.time);
  if (!Number.isFinite(at) || at <= diary.now.getTime()) return false;
  const span = legInterval(leg);
  if (diary.taken.some((t) => t.startMs < span.endMs && t.endMs > span.startMs)) return false;
  const occupied = sibling ? [...diary.occupied, legAsJob(sibling, "same-booking")] : diary.occupied;
  return evaluateSmartAvailability({
    requested: { pickupLabel: leg.pickup, dropoffLabel: leg.dropoff, pickup: leg.pickupPoint, dropoff: leg.dropoffPoint, tripDate: leg.date, tripTime: leg.time, durationMinutes: leg.minutes, vehicle: "Saloon" },
    occupied, rules: diary.rules, exceptions: diary.exceptions, legacyPeriods: diary.periods, config: diary.config, searchAlternatives: false, now: diary.now,
  }).available;
}

/** How much later than asked another time may be. */
const LATEST_ALTERNATIVE_MINUTES: Record<InstantLegKind, number> = { to_event: 120, from_event: 180 };

const hhmm = (total: number) => `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

/**
 * Other times the owner could do, nearest first, up to four: up to an hour earlier or later, then a little later the same day.
 * `allowed` is the owner's notice and request-only rules. The fare is not changed: it is worked out again for the time chosen.
 */
export async function alternativeTimes(
  leg: InstantLeg,
  diary: DiaryInput,
  sibling: InstantLeg | null,
  allowed: (time: string) => Promise<boolean> | boolean,
): Promise<string[]> {
  const [h, m] = leg.time.split(":").map(Number);
  const asked = h! * 60 + m!;
  const siblingAt = sibling ? minutesOf(sibling.date, sibling.time) : null;
  const offsets: number[] = [];
  for (let s = 15; s <= 60; s += 15) offsets.push(-s, s);
  // Not hours later: a journey there must still be worth making, and nobody waits all evening to be collected.
  for (let s = 75; s <= LATEST_ALTERNATIVE_MINUTES[leg.kind]; s += 15) offsets.push(s);
  const found: string[] = [];
  for (const off of offsets) {
    if (found.length >= 4) break;
    const t = asked + off;
    if (t < 0 || t >= 24 * 60) continue;
    const time = hhmm(t);
    const moved = { ...leg, time };
    // The collection stays after the journey there, and the journey there before the collection.
    if (siblingAt !== null) {
      const at = minutesOf(leg.date, time);
      if (leg.kind === "to_event" ? at >= siblingAt : at <= siblingAt) continue;
    }
    if (legFits(moved, diary, sibling) && (await allowed(time))) found.push(time);
  }
  return found.sort();
}

