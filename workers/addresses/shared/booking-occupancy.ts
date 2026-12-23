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
 *
 * Journey time (owner decision, 16 Dec 2026: no booking may be under-protected for lack of one):
 *   - "stored": the road time saved with the booking (measured at quote or payment, or after an edit);
 *   - "estimated": no stored time, so a cautious road estimate from the two ends (40 mph + 5 minutes,
 *     never under 30 minutes). It runs longer than the real drive for typical routes;
 *   - "unknown": neither end could be placed, so a generous fixed allowance (2 hours, 4 for long-distance
 *     routes such as Dublin or Derry) rather than a short default.
 * Every claim says which it used, so estimated reservations can be listed and corrected. A flat
 * 60-minute default is no longer used: it under-protected long journeys.
 */

import { estimateDurationMinutes, isAirportPickupJourney, isLongDistanceJourney, occupiedJobsFromPaidBooking, type PaidBookingLikeForJobs } from "./smart-conflict";
import { parseLondonLocalDateTime } from "./uk-time";
import { handoverAirport, normalizeHandover, type Handover } from "./same-airport-handover";

export const OWNER_DRIVER = "owner";
export const OCCUPANCY_DEFAULTS = {
  safetyMarginMinutes: 30,
  airportWaitMinutes: 60,
  /** No stored time and neither end can be placed: a generous allowance, not a short default. */
  unknownJourneyMinutes: 120,
  /** As above, for a long-distance route (Dublin, Derry, ...). */
  unknownLongJourneyMinutes: 240,
  /** An estimate is never shorter than this. */
  minimumEstimatedMinutes: 30,
};

export type JourneyDurationSource = "stored" | "estimated" | "unknown";

export type OccupancyClaim = {
  /** "<paymentOrCheckoutReference>" or "<ref>:return". */
  legId: string;
  leg: "outbound" | "return";
  driver: string;
  vehicle: string;
  startMs: number;
  endMs: number;
  /** The journey time used, and where it came from (see above). */
  journeyMinutes: number;
  durationSource: JourneyDurationSource;
  /** The journey without the margins, for the same-airport rule. Null: neither end is an airport, or its length is unknown. */
  handover: Handover | null;
};

const VEHICLE_KEY: Record<string, string> = { owner: "owner-car", minibus: "seven-seater", executive: "business-class" };

/** Ledger keys are lower-case letters, digits and - _ : only. */
export function ledgerKey(value: string, fallback: string): string {
  const k = String(value || "").toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(k) ? k : fallback;
}

/** The journeys of a booking cancelled on their own (the rest of the booking stands). */
export function cancelledLegsOf(booking: unknown): Set<"outbound" | "return"> {
  const b = (booking ?? {}) as { cancelledLegs?: unknown; outboundCancelledAt?: unknown; returnCancelledAt?: unknown };
  const out = new Set<"outbound" | "return">();
  if (Array.isArray(b.cancelledLegs)) for (const l of b.cancelledLegs) if (l === "outbound" || l === "return") out.add(l);
  if (typeof b.outboundCancelledAt === "string" && b.outboundCancelledAt.trim()) out.add("outbound");
  if (typeof b.returnCancelledAt === "string" && b.returnCancelledAt.trim()) out.add("return");
  return out;
}

export function occupancyClaimsForBooking(
  booking: PaidBookingLikeForJobs,
  opts: { reference: string; driver?: string | null; returnDriver?: string | null; settings?: Partial<typeof OCCUPANCY_DEFAULTS> } ,
): OccupancyClaim[] {
  const s = { ...OCCUPANCY_DEFAULTS, ...(opts.settings ?? {}) };
  const jobs = occupiedJobsFromPaidBooking({ ...booking, paymentReference: opts.reference });
  const out: OccupancyClaim[] = [];
  // One journey of a return cancelled on its own (cancel_leg_partial_refund) no longer needs its time (independent
  // review, 20 Dec 2026: a one-journey cancellation released neither journey, because the claims were unchanged).
  const gone = cancelledLegsOf(booking);
  for (const job of jobs) {
    if (gone.has(job.leg === "return" ? "return" : "outbound")) continue;
    const pickupMs = parseLondonLocalDateTime(job.tripDate, job.tripTime)?.getTime() ?? NaN;
    if (!Number.isFinite(pickupMs)) continue;
    const { journey, source } = journeyTimeFor(job, s);
    // Airport waiting for any collection at a served airport, by flag OR by the pickup address (18 Dec 2026):
    // owner-quoted bookings carry no airport flag, so a Dublin Airport collection was protected without the
    // hour the driver may wait for the passenger.
    const wait = isAirportPickupJourney(job) ? s.airportWaitMinutes : 0;
    const leg = job.leg === "return" ? "return" : "outbound";
    const driverName = leg === "return" ? opts.returnDriver ?? opts.driver : opts.driver;
    out.push({
      legId: job.id,
      leg,
      driver: ledgerKey(driverName || OWNER_DRIVER, OWNER_DRIVER),
      vehicle: VEHICLE_KEY[job.resource ?? "owner"] ?? "owner-car",
      startMs: pickupMs - s.safetyMarginMinutes * 60_000,
      endMs: pickupMs + (wait + journey + s.safetyMarginMinutes) * 60_000,
      journeyMinutes: journey,
      durationSource: source,
      handover: source === "unknown" ? null : normalizeHandover({ from: handoverAirport(job.pickupLabel), to: handoverAirport(job.dropoffLabel), pickupMs, endsByMs: pickupMs + (wait + journey) * 60_000 }),
    });
  }
  return out;
}

type OccupiedJob = ReturnType<typeof occupiedJobsFromPaidBooking>[number];

/** The journey time a leg is protected for, and its source (stored, estimated or unknown). */
export function journeyTimeFor(job: OccupiedJob, s: typeof OCCUPANCY_DEFAULTS = OCCUPANCY_DEFAULTS): { journey: number; source: JourneyDurationSource } {
  const where = { pickupLabel: job.pickupLabel, dropoffLabel: job.dropoffLabel, airportCode: job.airportCode ?? null };
  // A return reusing the outbound's road time was never measured itself: an estimate, never "stored".
  // It keeps the outbound's time as a floor and takes the cautious road estimate when that is longer.
  if (job.durationMinutes > 0 && job.durationEstimated) {
    const estimate = job.pickup && job.dropoff ? Math.max(s.minimumEstimatedMinutes, estimateDurationMinutes({ ...where, pickup: job.pickup, dropoff: job.dropoff })) : 0;
    return { journey: Math.max(Math.round(job.durationMinutes), estimate), source: "estimated" };
  }
  if (job.durationMinutes > 0) return { journey: Math.round(job.durationMinutes), source: "stored" };
  if (job.pickup && job.dropoff) {
    const estimate = estimateDurationMinutes({ ...where, pickup: job.pickup, dropoff: job.dropoff });
    return { journey: Math.max(s.minimumEstimatedMinutes, estimate), source: "estimated" };
  }
  const long = isLongDistanceJourney({ ...where, pickup: job.pickup, dropoff: job.dropoff });
  return { journey: long ? s.unknownLongJourneyMinutes : s.unknownJourneyMinutes, source: "unknown" };
}
