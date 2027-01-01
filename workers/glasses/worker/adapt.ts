/** Booking-system records to the small shapes the glasses rules use. No phone, email or payment secrets. */
import { legPickupAirportAccessOption, standardPickupExplanation } from "../../../shared/meet-greet";
import type { OwnerOpsBookingJob, OwnerOpsPaidBooking } from "../../../shared/owner-dashboard-ops";
import type { PaidBookingRecord } from "../../../shared/paid-booking-record";
import { getServedAirport, matchServedAirportCode } from "../../../shared/served-airports";
import type { TapWifiOwnerSettings } from "../../../shared/tap-wifi";
import { isAirportPickupJob, jobAssignmentStatus, journeyStatusOf, type TrackingJobRecord } from "../../../shared/tracking";
import { parseLondonLocalDateTime } from "../../../shared/uk-time";
import { isOwnerOperationalTestBooking } from "../../../shared/upcoming-jobs";
import type { SourceJourney } from "../src/core/snapshot";

export type JourneysRead = { journeys: SourceJourney[]; wifi: TapWifiOwnerSettings; reads: number };
export type MoneyRead = { bookings: OwnerOpsPaidBooking[]; bookingJobs: OwnerOpsBookingJob[]; reads: number };

const SHORT_AIRPORT: Record<string, string> = { BFS: "Belfast International", BHD: "Belfast City", DUB: "Dublin Airport", LDY: "City of Derry" };
const NOT_A_TOWN = /^(?:bt\d{1,2}\s*\d?[a-z]{0,2}|[a-z]\d[\dw]\s*[a-z0-9]{4}|uk|united kingdom|northern ireland|ireland|(?:co\.?|county)\s.+)$/i;

/** The town or airport only. It shows while details are hidden, so it must never be a street address. */
export function areaOf(label: string): string {
  const airport = matchServedAirportCode(label);
  if (airport) return SHORT_AIRPORT[airport] ?? getServedAirport(airport)?.label ?? "Airport";
  const parts = label.split(",").map((p) => p.trim().replace(/\s+bt\d{1,2}\s*\d[a-z]{2}$/i, "")).filter((p) => p && !NOT_A_TOWN.test(p));
  const town = parts.length > 1 ? parts[parts.length - 1] : "";
  return town && !/\d/.test(town) ? town : "Address in details";
}

const legOf = (job: TrackingJobRecord) => (job.journeyLeg === "return" ? "return" : "outbound");

function legCancelled(job: TrackingJobRecord, paid: PaidBookingRecord | undefined): boolean {
  if (paid) {
    if (paid.status === "cancelled" || paid.status === "refunded" || paid.operationalStatus === "cancelled") return true;
    if (paid.cancelledLegs?.includes(legOf(job))) return true;
    // "refunded_active": the money went back but the journey still runs.
    return false;
  }
  return Boolean(job.refundedAt);
}

const pounds = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? `£${n.toFixed(2)}` : "");

function paymentLabel(paid: PaidBookingRecord): string {
  if (paid.cashBalanceDue && !paid.cashCollected) return `${pounds(paid.cashBalanceDue)} cash to collect`;
  if (paid.paymentMethod === "DEPOSIT_CARD_BALANCE") {
    return paid.additionalPayments?.some((p) => p.kind === "card-balance") ? "Paid in full" : "Deposit paid, balance due by card";
  }
  if (paid.status === "partially_refunded") return "Part refunded";
  if (paid.status === "refunded_active") return "Refunded, journey still on";
  return "Paid";
}

export function toJourney(job: TrackingJobRecord, paid: PaidBookingRecord | undefined): SourceJourney | null {
  const at = parseLondonLocalDateTime(job.tripDate, job.tripTime);
  if (!at || (job.paymentReference && isOwnerOperationalTestBooking(paid ?? { paymentReference: job.paymentReference }))) return null;
  const collectAt = at.toISOString();
  const leg = legOf(job);
  const access = legPickupAirportAccessOption(paid, leg, job.airportCode);
  const meetAndGreet = access === "meet-greet";
  const terminal = leg === "return" ? paid?.returnDublinArrivalTerminal : paid?.dublinArrivalTerminal;
  const airport = areaOf(job.pickupLabel);
  const legFare = leg === "return" ? paid?.returnFare : paid?.outboundFare;
  return {
    id: job.token,
    customerReference: paid?.customerReference ?? "No reference",
    customerName: job.customerName,
    collectAt,
    pickupLabel: job.pickupLabel,
    pickupArea: airport,
    dropoffLabel: job.dropoffLabel,
    passengers: paid?.passengers ?? 0,
    suitcases: paid?.suitcases ?? 0,
    bookedVehicle: paid?.vehicle ?? "Not recorded",
    notes: [paid?.notes, paid?.childSeats ? `Child seats: ${paid.childSeats}${paid.childSeatNotes ? `, ${paid.childSeatNotes}` : ""}.` : ""].filter(Boolean).join(" "),
    // A return booking's price covers both journeys unless each leg's fare was stored.
    quotedPrice: !paid ? "Not recorded" : paid.returnJourney ? (legFare ? pounds(legFare) : `${pounds(paid.amount)} both ways`) : pounds(paid.amount),
    paymentLabel: paid ? paymentLabel(paid) : "Check the dashboard",
    driverPayAmount: job.driverPayAmount,
    assignmentStatus: jobAssignmentStatus(job),
    assignedDriverProfileKey: job.assignedDriverProfileKey,
    assignedDriverName: job.assignedDriverName,
    journeyStatus: journeyStatusOf(job),
    cancelled: legCancelled(job, paid),
    collection: isAirportPickupJob(job)
      ? {
          airport: airport === "Dublin Airport" && terminal ? `Dublin, Terminal ${terminal.slice(1)}` : airport,
          flightNumber: job.flightNumber ?? "",
          // For an airport collection the booked time is the flight's booked arrival.
          bookedArrival: collectAt,
          meetAndGreet,
          instructions: meetAndGreet
            ? "Meet inside arrivals with the name board, then walk the passenger to the car."
            : standardPickupExplanation(job.airportCode).replace(/ ?Flight monitoring and up to 60 minutes.*$/, "").replace(/^Standard pickup: /, "") || "Standard collection. See the booking for the meeting point.",
        }
      : undefined,
  };
}

/** Only what the dashboard's revenue rules read. Names and contact details are left out. */
export function toMoneyBookings(jobs: TrackingJobRecord[], paid: Map<string, PaidBookingRecord>): OwnerOpsPaidBooking[] {
  const byRef = new Map<string, TrackingJobRecord[]>();
  for (const job of jobs) {
    const ref = job.paymentReference?.trim();
    if (ref && paid.has(ref)) byRef.set(ref, [...(byRef.get(ref) ?? []), job]);
  }
  return [...byRef].map(([ref, legs]) => {
    const b = paid.get(ref)!;
    const out = legs.find((j) => legOf(j) === "outbound");
    const back = legs.find((j) => legOf(j) === "return");
    return {
      paymentReference: ref,
      createdAt: b.createdAt,
      status: b.status,
      operationalStatus: b.operationalStatus,
      tripDate: b.tripDate,
      tripTime: b.tripTime,
      returnJourney: b.returnJourney,
      returnDate: b.returnDate,
      returnTime: b.returnTime,
      amount: b.amount,
      originalAmount: b.originalAmount,
      additionalPayments: b.additionalPayments?.map((p) => ({ amount: p.amount, paidAt: p.paidAt })),
      outboundFare: b.outboundFare,
      returnFare: b.returnFare,
      outboundJourneyStatus: out && journeyStatusOf(out),
      returnJourneyStatus: back && journeyStatusOf(back),
      outboundCompletedAt: out?.journeyCompletedAt,
      returnCompletedAt: back?.journeyCompletedAt,
      cancelledAt: b.cancelledAt,
      cancelledLegs: b.cancelledLegs,
      outboundCancelledAt: b.outboundCancelledAt,
      returnCancelledAt: b.returnCancelledAt,
      expressDropOffFee: b.expressDropOffFee,
      outboundAirportAccessChargeGbp: b.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: b.returnAirportAccessChargeGbp,
    };
  });
}
