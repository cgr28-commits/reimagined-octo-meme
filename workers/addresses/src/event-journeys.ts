/**
 * Concerts & Events: turn one paid event quotation with more than one journey into ONE master
 * booking and ONE driver job per journey (owner decision, 8 Dec 2026 — same model as Golf
 * Transfers, see golf-booking.ts).
 *
 * - Master booking: the paid booking record for the payment reference. It carries the whole
 *   payment, the MAT customer reference, the confirmation and both journeys in its notes, and
 *   it is journey 1's job.
 * - Journey 2: a job record keyed "<payment reference>-J02". Amount 0, pointing at the master,
 *   so revenue and the payment are recorded once. It has its own tracking job, so it is assigned
 *   to a driver and moved through its statuses on its own.
 * - A collection after midnight is dated the NEXT day (its own date and time), so it appears on
 *   the correct day in Jobs, the driver's list and the calendar.
 * - Every step is idempotent: a retry finds what exists and creates only what is missing. The
 *   quotation is marked CONFIRMED only after every journey has its job.
 *
 * Golf and Business Class bookings never come here; single-journey event bookings keep the
 * existing single-record path in bespoke-payment.ts.
 */

import { formatPaidAmount, type PaidBookingDetails } from "../shared/booking-notifications";
import type { BespokePaymentEntry, BespokeQuoteRecord } from "../shared/bespoke-quote";
import { eventJourneyLine, eventJourneyReference, eventJourneysOf, type EventJourney } from "../shared/event-journeys";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { journeyStatusOf } from "../shared/tracking";
import { logBespokeBookingCalendar } from "./bespoke-calendar";
import { buildBespokeBookingDetails, claimCalendarStep, finishCalendarStep, instantLegRoute, type BespokePaymentEnv } from "./bespoke-payment";
import type { BespokeReadyEnv } from "./bespoke-quote-handlers";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { savePaidBookingRecordFromConfirm } from "./refund-handlers";
import { createTrackingJobForPaidBooking } from "./tracking-handlers";
import { attachCalendarEventIdToTrackingJob, findTrackingJobsByPaymentReference, saveTrackingJob } from "./tracking-store";
import { getPendingCheckout } from "./pending-checkout-store";
import { protectEventJourneys, type EventLedgerJourney } from "./booking-protection-paths";

export { eventJourneyReference };

/** Booking details for ONE event journey (jobs, calendar, driver details). */
export function buildEventJourneyBookingDetails(record: BespokeQuoteRecord, journey: EventJourney, count: number): PaidBookingDetails {
  const base = buildBespokeBookingDetails(record);
  return {
    ...base,
    tripLabel: `${base.tripLabel} — journey ${journey.number} of ${count} (${journey.label.toLowerCase()})`,
    pickupLabel: journey.pickup,
    dropoffLabel: journey.destination,
    pickupPlaceId: journey.pickupPlaceId,
    dropoffPlaceId: journey.destinationPlaceId,
    // Each journey is its own job: never an automatic reverse return a driver could follow.
    returnJourney: false,
    tripDate: journey.date,
    tripTime: journey.time,
    returnDate: "",
    returnTime: "",
    flightNumber: journey.number === 1 ? base.flightNumber : "",
    // Its own road time and positions, never the other journey's.
    ...(record.instant?.legs[journey.number - 1] ? instantLegRoute(record.instant.legs[journey.number - 1]!) : {}),
  };
}

export function eventMasterNotes(record: BespokeQuoteRecord): string {
  const journeys = eventJourneysOf(record);
  const j = record.journey;
  return [
    `Concerts & Events booking — ${record.instant ? "priced and booked online" : "manually priced quotation"} ${record.reference} (v${record.quote?.version ?? "?"}).`,
    record.event ? `Event: ${record.event.title}, ${record.event.venue}, ${record.event.date}.` : "",
    `${journeys.length} journeys, each its own driver job, paid in full on this booking.`,
    ...journeys.map((x) => `${eventJourneyLine(x)}.`),
    j.additionalStops.length ? `Stops: ${j.additionalStops.join("; ")}.` : "",
    j.luggage ? `Luggage: ${j.luggage}.` : "",
    j.specialRequirements ? `Requirements: ${j.specialRequirements}.` : "",
    j.groupVehicleRequested ? "Group / 7-seater requested." : "",
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 3000);
}

function childNotes(record: BespokeQuoteRecord, journey: EventJourney, count: number, masterLabel: string): string {
  return [
    `Concerts & Events journey ${journey.number} of ${count} (${journey.label.toLowerCase()}). Paid in full on ${masterLabel} (quotation ${record.reference}).`,
    record.event ? `Event: ${record.event.title}, ${record.event.venue}.` : "",
    "Do not refund here: refunds and cancellations are made on the main booking, which closes every journey together.",
  ]
    .filter(Boolean)
    .join(" ");
}

export type EventBookingCreation = {
  bookingReference: string;
  calendarEvents: number;
  trackingCreated: boolean;
  calendarUncertain?: string;
  /** Calendar steps to mark done once the records are saved. */
  pendingCalendarFinishes: string[];
};

/**
 * Create (or complete) the master booking and every journey job. Throws if any job is still
 * missing at the end, so the caller never marks the booking CONFIRMED with a journey missing.
 */
export async function createEventBookingRecords(
  env: BespokePaymentEnv & BespokeReadyEnv,
  record: BespokeQuoteRecord,
  payment: BespokePaymentEntry,
): Promise<EventBookingCreation> {
  const store = env.TRACKING_STORE!;
  const journeys = eventJourneysOf(record);
  if (journeys.length < 2) throw new Error("event booking has fewer than two journeys");
  const count = journeys.length;
  const master = payment.paymentReference;
  const amountLabel = formatPaidAmount(payment.amountGbp);
  let calendarEvents = 0;
  let trackingCreated = false;
  let calendarUncertain: string | undefined;
  const pendingCalendarFinishes: string[] = [];

  // 1. Master booking (journey 1). Claims the MAT customer reference once per payment reference.
  const first = buildEventJourneyBookingDetails(record, journeys[0], count);
  const existingMaster = await getPaidBookingRecord(store, master);
  const customerReference = await savePaidBookingRecordFromConfirm({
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
    trackingToken: existingMaster?.trackingToken,
    calendarEventIds: existingMaster?.calendarEventIds ?? [],
    ...(existingMaster?.calendarEventIdsByLeg ? { calendarEventIdsByLeg: existingMaster.calendarEventIdsByLeg } : {}),
  });
  const masterSaved = await getPaidBookingRecord(store, master);
  if (!masterSaved) throw new Error("event master booking not readable after save");
  const masterLabel = customerReference || masterSaved.customerReference || master;

  // 2. One job record + tracking job + calendar event per journey.
  for (const journey of journeys) {
    const ref = eventJourneyReference(master, journey.number);
    const details = buildEventJourneyBookingDetails(record, journey, count);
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
        passengers: details.passengers,
        suitcases: details.suitcases,
        vehicle: details.vehicle,
        ...(record.instant?.legs[journey.number - 1] ? instantLegRoute(record.instant.legs[journey.number - 1]!) : {}),
        notes: childNotes(record, journey, count, masterLabel),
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
    // The master keeps no "master" pointer, so it stays refundable through the normal refund flow.
    paid = {
      ...paid,
      eventJourneyNumber: journey.number,
      eventJourneyCount: count,
      ...(journey.number > 1 ? { eventMasterPaymentReference: master } : {}),
    };

    // Tracking job (idempotent per reference): exactly one job per journey.
    const tracking = await createTrackingJobForPaidBooking(env as never, details, ref);
    if (tracking.created) trackingCreated = true;
    if (tracking.token) paid.trackingToken = tracking.token;
    for (const job of await findTrackingJobsByPaymentReference(store, ref)) {
      if (job.eventJourney?.number !== journey.number || job.eventJourney.of !== count) {
        await saveTrackingJob(store, { ...job, eventJourney: { masterPaymentReference: master, number: journey.number, of: count } });
      }
    }

    // Calendar (claimed once per journey; never retried automatically after an uncertain answer).
    if ((paid.calendarEventIds ?? []).length === 0 && !calendarUncertain) {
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

    if (journey.number === 1) paid = { ...paid, notes: eventMasterNotes(record) };
    await savePaidBookingRecord(store, paid);
  }

  // 3. Every journey must have exactly its own job before the booking can be confirmed.
  for (const journey of journeys) {
    const ref = eventJourneyReference(master, journey.number);
    const jobs = await findTrackingJobsByPaymentReference(store, ref);
    const saved = await getPaidBookingRecord(store, ref);
    if (jobs.length === 0 || !saved) throw new Error(`event journey ${journey.number} job missing`);
  }

  // 4. Booking protection (19 Dec 2026): every journey holds the owner's time under its own booking reference from
  // the moment it is saved, as golf journeys do. The checkout held the journeys as one booking (outward + return);
  // each hold is confirmed for its own journey, so a cancellation, an edit, a driver change and the recovery pass
  // all find the collection, not only journey 1. Never blocks the booking: a journey that can't be recorded goes
  // on the recovery list.
  const pendingCheckout = payment.checkoutId ? await getPendingCheckout(store, payment.checkoutId).catch(() => null) : null;
  await protectEventJourneys(env as never, {
    checkoutReference: pendingCheckout?.checkoutReference ?? null,
    journeys: await eventLedgerJourneys(store, record, master, pendingCheckout?.booking),
  }).catch(() => null);

  return {
    bookingReference: masterLabel,
    calendarEvents,
    trackingCreated,
    ...(calendarUncertain ? { calendarUncertain } : {}),
    pendingCalendarFinishes,
  };
}

/**
 * Every journey of a multi-journey event booking as the reservation ledger holds it: under its own booking
 * reference (the master payment for journey 1, "-J02" for the collection), with the hold the checkout made for
 * it (journey 1 = the outward hold, the collection = the return hold). The saved journey booking is used when it
 * exists (its road time may have been measured); before that, the journey as quoted.
 */
export async function eventLedgerJourneys(
  store: KVNamespace | undefined,
  record: BespokeQuoteRecord,
  master: string,
  measured?: { routeDurationMinutes?: unknown; returnRouteDurationMinutes?: unknown } | null,
): Promise<EventLedgerJourney[]> {
  const journeys = eventJourneysOf(record);
  const out: EventLedgerJourney[] = [];
  for (const journey of journeys) {
    const ref = eventJourneyReference(master, journey.number);
    const saved = store ? await getPaidBookingRecord(store, ref).catch(() => null) : null;
    const booking = saved ?? buildEventJourneyBookingDetails(record, journey, journeys.length);
    out.push({
      paymentReference: ref,
      leg: journey.number === 1 ? "outbound" : "return",
      booking: withHeldRoadTime(booking, journey.number, journeys.length, measured),
    });
  }
  return out;
}

/**
 * The road time measured for the checkout's hold, given to the journey it was measured for (journey 1 = the outward
 * hold, the collection of a two-journey booking = the return hold), so each journey is confirmed at the length it was
 * held (20 Dec 2026: the collection was held at 62 min but confirmed at 90, its booking carrying no road time). A time
 * the journey's booking already has is never replaced.
 */
export function withHeldRoadTime<T extends { routeDurationMinutes?: unknown }>(
  booking: T,
  number: number,
  count: number,
  measured?: { routeDurationMinutes?: unknown; returnRouteDurationMinutes?: unknown } | null,
): T {
  if (!measured || Number(booking.routeDurationMinutes) > 0) return booking;
  const minutes = number === 1 ? Number(measured.routeDurationMinutes) : number === 2 && count === 2 ? Number(measured.returnRouteDurationMinutes) : NaN;
  return minutes > 0 ? { ...booking, routeDurationMinutes: minutes } : booking;
}

/** Calendar event ids of every journey of a confirmed multi-journey event booking. */
export async function eventCalendarEventIds(store: KVNamespace, record: BespokeQuoteRecord, payment: BespokePaymentEntry): Promise<string[]> {
  const ids: string[] = [];
  for (const journey of eventJourneysOf(record)) {
    const paid = await getPaidBookingRecord(store, eventJourneyReference(payment.paymentReference, journey.number));
    ids.push(...(paid?.calendarEventIds ?? []));
  }
  return ids;
}

/** Owner "Retry calendar" for a multi-journey event booking: only journeys without an event. */
export async function retryEventCalendar(
  env: BespokePaymentEnv,
  record: BespokeQuoteRecord,
  payment: BespokePaymentEntry,
): Promise<{ ok: boolean; status: string; eventIds: string[] }> {
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, status: "not_configured", eventIds: [] };
  const journeys = eventJourneysOf(record);
  const eventIds: string[] = [];
  for (const journey of journeys) {
    const ref = eventJourneyReference(payment.paymentReference, journey.number);
    const paid = await getPaidBookingRecord(store, ref);
    if (!paid) return { ok: false, status: `journey_${journey.number}_missing`, eventIds };
    if ((paid.calendarEventIds ?? []).length > 0) {
      eventIds.push(...paid.calendarEventIds);
      continue;
    }
    const label = journey.number === 1 ? paid.amountPaidLabel || formatPaidAmount(payment.amountGbp) : paid.amountPaidLabel;
    const calendar = await logBespokeBookingCalendar(env, buildEventJourneyBookingDetails(record, journey, journeys.length), label, ref).catch(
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

// ---------------------------------------------------------------------------
// Owner view: one line per journey job (driver + status), read-only
// ---------------------------------------------------------------------------

export type EventJobSummary = {
  number: number;
  of: number;
  label: string;
  /** Job reference: the payment reference for journey 1, "…-J02" for journey 2. */
  reference: string;
  date: string;
  time: string;
  pickup: string;
  destination: string;
  /** Job exists in Owner Jobs (false only while a booking is still being created). */
  jobCreated: boolean;
  driverName?: string;
  assignmentStatus?: string;
  journeyStatus?: string;
  cancelled?: boolean;
  inCalendar: boolean;
};

export async function eventJobsSummary(store: KVNamespace, record: BespokeQuoteRecord, payment: BespokePaymentEntry): Promise<EventJobSummary[]> {
  const journeys = eventJourneysOf(record);
  if (journeys.length < 2) return [];
  const out: EventJobSummary[] = [];
  for (const journey of journeys) {
    const ref = eventJourneyReference(payment.paymentReference, journey.number);
    const paid = await getPaidBookingRecord(store, ref);
    const job = (await findTrackingJobsByPaymentReference(store, ref))[0];
    out.push({
      number: journey.number,
      of: journeys.length,
      label: journey.label,
      reference: ref,
      // The job's own date and time win: the owner may have amended a job after booking.
      date: job?.tripDate ?? paid?.tripDate ?? journey.date,
      time: job?.tripTime ?? paid?.tripTime ?? journey.time,
      pickup: job?.pickupLabel ?? paid?.pickupLabel ?? journey.pickup,
      destination: job?.dropoffLabel ?? paid?.dropoffLabel ?? journey.destination,
      jobCreated: Boolean(job && paid),
      ...(job?.assignedDriverName ? { driverName: job.assignedDriverName } : {}),
      ...(job?.assignmentStatus ? { assignmentStatus: job.assignmentStatus } : {}),
      ...(job ? { journeyStatus: journeyStatusOf(job) } : {}),
      ...(job?.refundedAt || paid?.operationalStatus === "cancelled" ? { cancelled: true } : {}),
      inCalendar: (paid?.calendarEventIds ?? []).length > 0,
    });
  }
  return out;
}
