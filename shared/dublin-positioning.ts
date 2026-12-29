/** Owner's travel-time rule, 27 Dec 2026. This does not change fares or Smart Journey discounts. */
import { availabilityResourceForVehicle } from "./availability-resource";
import { requestedJourneysFromCustomerBooking, type CustomerBookingAvailabilityInput } from "./customer-smart-availability";
import { corridorSideOf } from "./smart-journey-corridor";
import { handoverAirport, sameAirportHandover } from "./same-airport-handover";
import { evaluateSmartAvailability, handoverOf, isAirportPickupJourney, type SmartOccupiedJob, type SmartRequestedJourney } from "./smart-conflict";
import type { SmartOpsConfig } from "./smart-ops-config";
import { parseLondonLocalDateTime } from "./uk-time";
import type { SmartAvailabilityException, SmartAvailabilityRule } from "./smart-availability";
import type { UnavailablePeriod } from "./booking-notice";

export const DUBLIN_BASE_DRIVE_MINUTES = 120;
const MIN = 60_000;
/** A planned connection is not evidence of staying in Dublin indefinitely. */
const RECENT_CONNECTION_MINUTES = 120;

export function isDublinPosition(point: SmartRequestedJourney["pickup"], label: string, conservativeRequest = false): boolean {
  if (point && Number.isFinite(point.lat) && Number.isFinite(point.lng)) {
    if (corridorSideOf(point, { towns: [] })?.side === "south") return true;
    if (!conservativeRequest) return false;
  }
  if (handoverAirport(label) === "DUB") return true;
  // Only a real city/locality component or a Dublin routing key, not e.g. Dublin Road, Belfast.
  const clean = String(label || "").trim();
  if (/\b(?:Belfast|Northern Ireland|BT\d{1,2})\b/i.test(clean)) return false;
  return /(?:^|,\s*)(?:County\s+)?Dublin(?:\s+\d{1,2}[wW]?)?(?:,\s*(?:Ireland|Republic of Ireland))?$/i.test(clean)
    || /\bD(?:0[1-9]|1[0-8]|20|22|24|6W)\s?[A-Z0-9]{4}\b/i.test(clean);
}

export type DublinPositioningLeg = { leg: "outbound" | "return"; journey: SmartRequestedJourney; pickupMs: number; baseLeadMinutes: number };
export function nearDublinPositioningLegs(
  booking: CustomerBookingAvailabilityInput, now: Date, airportBufferMinutes: number,
): DublinPositioningLeg[] {
  if (booking.isRefundTest || availabilityResourceForVehicle(booking.vehicle) !== "owner") return [];
  return requestedJourneysFromCustomerBooking(booking).flatMap((journey, index) => {
    if (!isDublinPosition(journey.pickup, journey.pickupLabel, true)) return [];
    const pickup = parseLondonLocalDateTime(journey.tripDate, journey.tripTime);
    if (!pickup) return [];
    const airport = isAirportPickupJourney(journey);
    const baseLeadMinutes = DUBLIN_BASE_DRIVE_MINUTES + (airport ? airportBufferMinutes : 0);
    return pickup.getTime() - now.getTime() < baseLeadMinutes * MIN
      ? [{ leg: index === 0 ? "outbound" as const : "return" as const, journey, pickupMs: pickup.getTime(), baseLeadMinutes }]
      : [];
  });
}

export type DublinPriorCandidate = { job: SmartOccupiedJob; startMs: number; endMs: number };
/** The latest paid diary job preceding the proposed pickup; never leapfrog an intervening job. */
export function dublinPriorCandidate(
  leg: DublinPositioningLeg, occupied: SmartOccupiedJob[],
): DublinPriorCandidate | null {
  const previous = occupied.flatMap(job => {
    if (job.cancelled || job.operationalStatus === "cancelled" || job.operationalStatus === "unsuccessful_pickup"
      || job.status === "cancelled") return [];
    const start = parseLondonLocalDateTime(job.tripDate, job.tripTime)?.getTime();
    return start != null && start < leg.pickupMs ? [{ job, startMs: start }] : [];
  }).sort((a, b) => b.startMs - a.startMs)[0];
  if (!previous) return null;
  const { job, startMs } = previous;
  if (availabilityResourceForVehicle(job.vehicle) !== "owner" || job.otherCar
    || (!job.dropoff && handoverAirport(job.dropoffLabel) !== "DUB") || !isDublinPosition(job.dropoff, job.dropoffLabel)
    || job.paymentStatus === "fully_refunded" || job.durationEstimated || !(job.durationMinutes > 0)) return null;
  const endMs = handoverOf(job)?.endsByMs ?? startMs + (job.durationMinutes + (isAirportPickupJourney(job) ? 60 : 0)) * MIN;
  if (endMs > leg.pickupMs || leg.pickupMs - endMs > RECENT_CONNECTION_MINUTES * MIN) return null;
  return { job, startMs, endMs };
}

/** The existing conflict, turnaround and airport buffer engine remains authoritative for a proven local connection. */
export function dublinLocalConnectionFits(input: {
  leg: DublinPositioningLeg;
  previous: DublinPriorCandidate;
  occupied: SmartOccupiedJob[];
  config: SmartOpsConfig;
  rules?: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: UnavailablePeriod[];
  now: Date;
  /** Only caller-verified confirmed owner reservation + assignment + plan. */
  priorVerified: boolean;
}): boolean {
  if (!input.priorVerified || input.leg.pickupMs <= input.now.getTime()) return false;
  const decision = evaluateSmartAvailability({
    requested: input.leg.journey, occupied: input.occupied, config: input.config,
    rules: input.rules, exceptions: input.exceptions, legacyPeriods: input.legacyPeriods,
    searchAlternatives: false, now: input.now,
  });
  if (!decision.available || decision.diagnostics.previousBookingId !== input.previous.job.id) return false;
  // A genuine same-airport handover keeps the owner's single gap to the landing, not a second preparation buffer.
  const same = sameAirportHandover(handoverOf(input.previous.job), handoverOf(input.leg.journey), input.config.buffers.sameAirportGapMinutes);
  if (same != null) return same === "fits" && input.previous.endMs + input.config.buffers.sameAirportGapMinutes * MIN <= input.leg.pickupMs;
  // The prior airport collection includes its full waiting time. Its measured end is
  // therefore a stronger floor than the engine's ordinary prior-journey end estimate.
  const positioning = decision.diagnostics.previousPositioningNeededMinutes;
  const buffer = isAirportPickupJourney(input.leg.journey) ? input.config.buffers.airportPickupBufferMinutes : 0;
  return positioning != null && input.previous.endMs + (positioning + buffer) * MIN <= input.leg.pickupMs;
}
