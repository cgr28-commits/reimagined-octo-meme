/**
 * Golf Transfers: turn one paid golf quotation into ONE master booking and ONE job
 * per journey (owner-approved master implementation plan, 6 Dec 2026).
 *
 * - Master booking: the existing paid booking record for the payment reference.
 *   It carries the whole payment, the MAT customer reference, the confirmation and
 *   the full itinerary in its notes, and it is journey 1's job.
 * - Journeys 2+: a job record each, keyed "<payment reference>-J02", "-J03", …
 *   (master reference + journey number). Amount 0, pointing at the master, so
 *   revenue is recorded once. Each has its own tracking job, so each journey can be
 *   assigned to a driver on its own.
 * - Every step is idempotent: a retry finds what already exists and creates only
 *   what is missing. The quotation is marked CONFIRMED only after every job exists.
 *
 * Event and Business Class bookings never come here.
 */

import { formatPaidAmount, type PaidBookingDetails } from "../shared/booking-notifications";
import type { BespokeQuoteRecord, BespokePaymentEntry } from "../shared/bespoke-quote";
import { manualMethodsLabel } from "../shared/golf-manual-payment";
import { GOLF_REQUEST_TYPE_LABELS, golfJourneyLine, golfPartyLine, type GolfJourney } from "../shared/golf-enquiry";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { savePaidBookingRecordFromConfirm } from "./refund-handlers";
import { createTrackingJobForPaidBooking } from "./tracking-handlers";
import { attachCalendarEventIdToTrackingJob, findTrackingJobsByPaymentReference, saveTrackingJob } from "./tracking-store";
import { logBespokeBookingCalendar } from "./bespoke-calendar";
import { claimCalendarStep, finishCalendarStep, type BespokePaymentEnv } from "./bespoke-payment";
import { protectPaidJourneys } from "./booking-reservations-wiring";
import type { BespokeReadyEnv } from "./bespoke-quote-handlers";

const KIND_LABELS: Record<GolfJourney["kind"], string> = {
  airport_pickup: "airport pickup",
  airport_dropoff: "airport drop-off",
  to_course: "to the course",
  from_course: "from the course",
  transfer: "transfer",
};

/** Job key for journey n: the master payment reference for journey 1, "-J02"… after. */
export function golfJourneyReference(masterPaymentReference: string, number: number): string {
  return number === 1 ? masterPaymentReference : `${masterPaymentReference}-J${String(number).padStart(2, "0")}`;
}

export function golfVehicleLabel(record: BespokeQuoteRecord): string {
  return (
    record.owner.vehicleNote?.trim() ||
    (record.golf?.vehiclePreference === "business_class" ? "Business Class (as agreed)" : "Golf transfer (as agreed)")
  );
}

/** Booking details for ONE golf journey (jobs, calendar, driver details). */
export function buildGolfJourneyBookingDetails(record: BespokeQuoteRecord, journey: GolfJourney): PaidBookingDetails {
  const g = record.golf!;
  const count = g.journeys.length;
  return {
    customerName: record.customer.name,
    customerEmail: record.customer.email,
    mobileNumber: record.customer.phone,
    tripLabel: `Golf transfer ${journey.number} of ${count} — ${KIND_LABELS[journey.kind]}`,
    pickupLabel: journey.pickup,
    dropoffLabel: journey.destination,
    returnJourney: false,
    tripDate: journey.date,
    tripTime: journey.time,
    returnDate: "",
    returnTime: "",
    flightNumber: journey.flightNumber ?? "",
    passengers: g.party.golfers + g.party.otherPassengers,
    suitcases: g.party.suitcases + g.party.golfBags,
    vehicle: golfVehicleLabel(record),
    // Same as other bespoke bookings: airport automations (flight watch, airport
    // fees, return offers, pickup reminders) skip these.
    isAirportTrip: false,
    bookingType: "bespoke",
    bespokeQuoteReference: record.reference,
  };
}

export function golfMasterNotes(record: BespokeQuoteRecord): string {
  const g = record.golf!;
  return [
    `Golf transfers (${GOLF_REQUEST_TYPE_LABELS[g.requestType].toLowerCase()}) — quotation ${record.reference} (v${record.quote?.version ?? "?"}).`,
    `${g.journeys.length} journey${g.journeys.length === 1 ? "" : "s"}, paid in full on this booking${
      record.payments.some((p) => p.manual && p.outcome === "accepted") ? " by bank transfer / cash (recorded by the owner — no online payment)" : ""
    }.`,
    `Party: ${golfPartyLine(g.party)}.`,
    ...g.journeys.map((j) => `J${j.number}: ${golfJourneyLine(j)}.`),
    g.itineraryNotes ? `Customer notes: ${g.itineraryNotes}` : "",
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 3000);
}

function childNotes(record: BespokeQuoteRecord, journey: GolfJourney, masterLabel: string): string {
  return [
    `Golf journey ${journey.number} of ${record.golf!.journeys.length}. Paid in full on ${masterLabel} (quotation ${record.reference}).`,
    "Do not refund here: refunds and cancellations are handled on the master booking.",
    journey.note ? `Note: ${journey.note}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export type GolfBookingCreation = {
  bookingReference: string;
  calendarEvents: number;
  trackingCreated: boolean;
  calendarUncertain?: string;
  /** Calendar steps to mark done once the records are saved. */
  pendingCalendarFinishes: string[];
};

/**
 * Create (or complete) the master booking and every journey job. Throws if any
 * job is still missing at the end, so the caller never marks the booking CONFIRMED
 * with a journey missing.
 */
export async function createGolfBookingRecords(
  env: BespokePaymentEnv & BespokeReadyEnv,
  record: BespokeQuoteRecord,
  payment: BespokePaymentEntry,
): Promise<GolfBookingCreation> {
  const store = env.TRACKING_STORE!;
  const g = record.golf;
  if (!g || g.journeys.length === 0) throw new Error("golf booking has no journeys");
  const journeys = [...g.journeys].sort((a, b) => a.number - b.number);
  const count = journeys.length;
  const master = payment.paymentReference;
  // Manual (bank transfer / cash) payment: say so everywhere; there is no Stripe payment.
  const amountLabel = payment.manual
    ? `${formatPaidAmount(payment.amountGbp)} paid by ${manualMethodsLabel(payment.manual.methods)}`
    : formatPaidAmount(payment.amountGbp);
  let calendarEvents = 0;
  let trackingCreated = false;
  let calendarUncertain: string | undefined;
  const pendingCalendarFinishes: string[] = [];

  // 1. Master booking (journey 1). Claims the MAT customer reference once.
  const first = buildGolfJourneyBookingDetails(record, journeys[0]);
  const existingMaster = await getPaidBookingRecord(store, master);
  const base = {
    env: env as never,
    booking: first,
    checkoutId: payment.checkoutId ?? "",
    amount: payment.amountGbp,
    currency: "GBP",
    amountPaidLabel: amountLabel,
    paymentReference: master,
    paymentMethod: "FULL_ONLINE" as const,
    totalFare: payment.amountGbp,
    onlineAmountPaid: payment.amountGbp,
    cashBalanceDue: 0,
  };
  const customerReference = await savePaidBookingRecordFromConfirm({
    ...base,
    trackingToken: existingMaster?.trackingToken,
    calendarEventIds: existingMaster?.calendarEventIds ?? [],
    ...(existingMaster?.calendarEventIdsByLeg ? { calendarEventIdsByLeg: existingMaster.calendarEventIdsByLeg } : {}),
  });
  const masterSaved = await getPaidBookingRecord(store, master);
  if (!masterSaved) throw new Error("golf master booking not readable after save");
  const masterLabel = customerReference || masterSaved.customerReference || master;

  // 2. One job record + tracking job + calendar event per journey.
  for (const journey of journeys) {
    const ref = golfJourneyReference(master, journey.number);
    const details = buildGolfJourneyBookingDetails(record, journey);
    let paid: PaidBookingRecord | null = journey.number === 1 ? masterSaved : await getPaidBookingRecord(store, ref);
    if (!paid) {
      paid = {
        paymentReference: ref,
        checkoutId: "",
        amount: 0,
        currency: "GBP",
        amountPaidLabel: `Included in ${masterLabel}`,
        customerName: details.customerName,
        customerEmail: details.customerEmail,
        mobileNumber: details.mobileNumber,
        tripLabel: details.tripLabel,
        pickupLabel: details.pickupLabel,
        dropoffLabel: details.dropoffLabel,
        returnJourney: false,
        tripDate: details.tripDate,
        tripTime: details.tripTime,
        ...(details.flightNumber ? { flightNumber: details.flightNumber } : {}),
        passengers: details.passengers,
        suitcases: details.suitcases,
        vehicle: details.vehicle,
        notes: childNotes(record, journey, masterLabel),
        paymentMethod: "FULL_ONLINE",
        totalFare: 0,
        onlineAmountPaid: 0,
        cashBalanceDue: 0,
        isAirportTrip: false,
        bookingType: "bespoke",
        bespokeQuoteReference: record.reference,
        calendarEventIds: [],
        status: "confirmed",
        operationalStatus: "confirmed",
        paymentStatus: "paid",
        createdAt: new Date().toISOString(),
      };
    }
    paid = { ...paid, golfJourneyNumber: journey.number, golfJourneyCount: count, golfMasterPaymentReference: master };

    // Tracking job (idempotent per reference).
    const tracking = await createTrackingJobForPaidBooking(env as never, details, ref);
    if (tracking.created) trackingCreated = true;
    if (tracking.token) paid.trackingToken = tracking.token;
    for (const job of await findTrackingJobsByPaymentReference(store, ref)) {
      if (job.golfJourney?.number !== journey.number || job.golfJourney.of !== count) {
        await saveTrackingJob(store, { ...job, golfJourney: { masterPaymentReference: master, number: journey.number, of: count } });
      }
    }

    // Calendar (claimed once per journey; never retried automatically after an uncertain answer).
    // Test golf bookings never write to the owner's real diary.
    if ((paid.calendarEventIds ?? []).length === 0 && !calendarUncertain && !g.isTest) {
      const step = await claimCalendarStep(env, record.reference, ref);
      if (step.claimed) {
        const calendar = await logBespokeBookingCalendar(env, details, journey.number === 1 ? amountLabel : `Included in ${masterLabel}`, ref).catch(
          (error: unknown) => ({ status: "uncertain" as const, eventIds: [] as string[], error: error instanceof Error ? error.message : "calendar error" }),
        );
        if (calendar.status === "logged") {
          paid.calendarEventIds = calendar.eventIds;
          paid.calendarEventIdsByLeg = calendar.byLeg;
          pendingCalendarFinishes.push(ref);
        } else if (calendar.status === "uncertain") {
          calendarUncertain = `journey ${journey.number}: ${calendar.error}`;
          await finishCalendarStep(env, record.reference, ref, { status: "failed", error: calendar.error });
        } else {
          await finishCalendarStep(env, record.reference, ref, { status: "skipped", error: "calendar not configured" });
        }
      } else if (step.status !== "accepted" && step.status !== "skipped") {
        calendarUncertain = calendarUncertain ?? `journey ${journey.number}: an earlier calendar attempt did not complete`;
      }
    }
    const eventId = paid.calendarEventIdsByLeg?.outbound;
    if (eventId) {
      for (const job of await findTrackingJobsByPaymentReference(store, ref)) {
        await attachCalendarEventIdToTrackingJob(store, job.token, eventId);
      }
    }
    calendarEvents += (paid.calendarEventIds ?? []).length;

    if (journey.number === 1) {
      paid = { ...paid, notes: golfMasterNotes(record) };
      if (payment.manual) {
        paid = {
          ...paid,
          manualPayment: {
            methods: [...payment.manual.methods],
            receivedAt: payment.manual.receivedAt,
            references: [...payment.manual.references],
          },
        };
      }
    }
    await savePaidBookingRecord(store, paid);
  }

  // 3. Every journey must have its job before the booking can be confirmed.
  const savedJourneys: PaidBookingRecord[] = [];
  for (const journey of journeys) {
    const ref = golfJourneyReference(master, journey.number);
    const jobs = await findTrackingJobsByPaymentReference(store, ref);
    const saved = await getPaidBookingRecord(store, ref);
    if (jobs.length === 0 || !saved) throw new Error(`golf journey ${journey.number} job missing`);
    savedJourneys.push(saved);
  }

  // 4. Booking protection (owner decision, 18 Dec 2026): every journey holds the owner's time from the moment it
  // is saved, online or "Paid another way". Test golf bookings never hold real time. Never throws or blocks.
  if (!g.isTest) await protectPaidJourneys(env as never, savedJourneys as never).catch(() => null);

  return {
    bookingReference: masterLabel,
    calendarEvents,
    trackingCreated,
    ...(calendarUncertain ? { calendarUncertain } : {}),
    pendingCalendarFinishes,
  };
}

/** Owner "Retry calendar" for a golf booking: only journeys without an event. */
export async function retryGolfCalendar(
  env: BespokePaymentEnv,
  record: BespokeQuoteRecord,
  payment: BespokePaymentEntry,
): Promise<{ ok: boolean; status: string; eventIds: string[] }> {
  const store = env.TRACKING_STORE;
  if (!store || !record.golf) return { ok: false, status: "not_configured", eventIds: [] };
  // Test golf bookings never write to the owner's real diary.
  if (record.golf.isTest) return { ok: false, status: "test_booking", eventIds: [] };
  const eventIds: string[] = [];
  for (const journey of [...record.golf.journeys].sort((a, b) => a.number - b.number)) {
    const ref = golfJourneyReference(payment.paymentReference, journey.number);
    const paid = await getPaidBookingRecord(store, ref);
    if (!paid) return { ok: false, status: `journey_${journey.number}_missing`, eventIds };
    if ((paid.calendarEventIds ?? []).length > 0) {
      eventIds.push(...paid.calendarEventIds);
      continue;
    }
    const label = journey.number === 1 ? paid.amountPaidLabel || formatPaidAmount(payment.amountGbp) : paid.amountPaidLabel;
    const calendar = await logBespokeBookingCalendar(env, buildGolfJourneyBookingDetails(record, journey), label, ref).catch(
      (error: unknown) => ({ status: "uncertain" as const, eventIds: [] as string[], error: error instanceof Error ? error.message : "calendar error" }),
    );
    if (calendar.status !== "logged") return { ok: false, status: calendar.status, eventIds };
    await savePaidBookingRecord(store, { ...paid, calendarEventIds: calendar.eventIds, calendarEventIdsByLeg: calendar.byLeg });
    const eventId = calendar.byLeg.outbound;
    if (eventId) {
      for (const job of await findTrackingJobsByPaymentReference(store, ref)) await attachCalendarEventIdToTrackingJob(store, job.token, eventId);
    }
    eventIds.push(...calendar.eventIds);
  }
  return { ok: true, status: "logged", eventIds };
}
