/**
 * Smart Journey Stage 2c: the time a booking takes the driver and the vehicle, for the shared
 * reservation ledger (shared/booking-reservations.ts).
 *
 * Pure, no storage. One claim per journey leg:
 *   start = pickup − safety margin (the car must be there, not on another job)
 *   end   = pickup + airport waiting (collections only) + journey time + safety margin
 *
 * The drive to the pickup is deliberately not added here: where the car comes from depends on the
 * diary, which Smart Availability and the Smart Journey matcher already check at quote time. The
 * ledger's job is to stop two payments taking the same time.
 *
 * Driver: the owner, unless the booking is assigned to (and accepted by) another driver.
 * Vehicle: the resource the booking uses (owner car, 7-Seater or Business Class), so a driver is
 * never double-booked across vehicle categories and a vehicle is never double-booked across drivers.
 */

import { occupiedJobsFromPaidBooking, type PaidBookingLikeForJobs } from "./smart-conflict";
import { parseLondonLocalDateTime } from "./uk-time";

export const OWNER_DRIVER = "owner";
export const OCCUPANCY_DEFAULTS = {
  safetyMarginMinutes: 30,
  airportWaitMinutes: 60,
  /** Used when a booking has no journey time (never shorter than an hour). */
  fallbackJourneyMinutes: 60,
};

export type OccupancyClaim = {
  /** "<paymentOrCheckoutReference>" or "<ref>:return". */
  legId: string;
  leg: "outbound" | "return";
  driver: string;
  vehicle: string;
  startMs: number;
  endMs: number;
};

const VEHICLE_KEY: Record<string, string> = { owner: "owner-car", minibus: "seven-seater", executive: "business-class" };

/** Ledger keys are lower-case letters, digits and - _ : only. */
export function ledgerKey(value: string, fallback: string): string {
  const k = String(value || "").toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(k) ? k : fallback;
}

export function occupancyClaimsForBooking(
  booking: PaidBookingLikeForJobs,
  opts: { reference: string; driver?: string | null; returnDriver?: string | null; settings?: Partial<typeof OCCUPANCY_DEFAULTS> } ,
): OccupancyClaim[] {
  const s = { ...OCCUPANCY_DEFAULTS, ...(opts.settings ?? {}) };
  const jobs = occupiedJobsFromPaidBooking({ ...booking, paymentReference: opts.reference });
  const out: OccupancyClaim[] = [];
  for (const job of jobs) {
    const pickupMs = parseLondonLocalDateTime(job.tripDate, job.tripTime)?.getTime() ?? NaN;
    if (!Number.isFinite(pickupMs)) continue;
    const journey = job.durationMinutes > 0 ? job.durationMinutes : s.fallbackJourneyMinutes;
    const wait = job.isFromAirport ? s.airportWaitMinutes : 0;
    const leg = job.leg === "return" ? "return" : "outbound";
    const driverName = leg === "return" ? opts.returnDriver ?? opts.driver : opts.driver;
    out.push({
      legId: job.id,
      leg,
      driver: ledgerKey(driverName || OWNER_DRIVER, OWNER_DRIVER),
      vehicle: VEHICLE_KEY[job.resource ?? "owner"] ?? "owner-car",
      startMs: pickupMs - s.safetyMarginMinutes * 60_000,
      endMs: pickupMs + (wait + journey + s.safetyMarginMinutes) * 60_000,
    });
  }
  return out;
}
