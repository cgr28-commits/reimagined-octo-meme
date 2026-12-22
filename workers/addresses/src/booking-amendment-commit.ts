/**
 * The one place an approved change is written to a paid booking (owner brief, 21 Dec 2026): the booking
 * record, its history, the shared reservation, the driver's tracking records, the calendar and the updated
 * confirmation. Called only after the owner's approval and, when there is extra to pay, after Stripe
 * confirms the payment. Applies only the fields that were agreed.
 */
import { summarizeAmendmentChanges, type DateTimeAmendmentAuditEntry } from "../shared/booking-amendment";
import type { PaidBookingAmendmentEvent, PaidBookingRecord } from "../shared/paid-booking-record";
import { matchServedAirportCode } from "../shared/served-airports";
import { calendarEventIdsForEdit } from "../shared/refund-leg-cancel";
import { buildPickupDateTimeLocal } from "../shared/tracking";
import { resyncFlightyFlightEvents } from "./flighty-calendar";
import { getGoogleAccessToken, parseServiceAccountJson, rescheduleCalendarEvents, transferEventEndDateTime } from "./google-calendar";
import { getPaidBookingRecord, updatePaidBookingFields, type PaidBookingUpdateFields } from "./paid-booking-store";
import { syncReturnLegTrackingJob } from "./return-leg-sync";
import { routeFieldsAfterAddressChange } from "./route-remeasure";
import { sendUpdatedConfirmationForPaymentReference } from "./send-updated-confirmation";
import { findTrackingJobByPaymentReference, getTrackingJob, reindexTrackingJobDate, saveTrackingJob } from "./tracking-store";
import type { WorkerEmailEnv } from "./worker-email";

export type AmendmentCommitEnv = WorkerEmailEnv & {
  TRACKING_STORE: KVNamespace;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
};

type Proposed = Record<string, string | number | boolean | null | undefined>;

const TEXT_FIELDS = ["tripDate", "tripTime", "pickupLabel", "dropoffLabel", "pickupPlaceId", "dropoffPlaceId", "returnDate", "returnTime"] as const;
/** These may be cleared, so an empty value is a real change. */
const CLEARABLE_FIELDS = ["flightNumber", "returnFlightNumber", "childSeatNotes", "mobileNumber", "notes"] as const;
const COUNT_FIELDS = ["passengers", "suitcases", "childSeats"] as const;

/** Airport details that follow from the addresses. A journey no longer touching an airport loses them. */
export function airportFieldsForAddresses(
  pickupLabel: string,
  dropoffLabel: string,
  current: Pick<PaidBookingRecord, "airportCode" | "isFromAirport" | "isAirportTrip" | "pickupLabel" | "dropoffLabel">,
): { airportCode?: string; isFromAirport: boolean; isAirportTrip: boolean } {
  const pickup = matchServedAirportCode(pickupLabel);
  const dropoff = matchServedAirportCode(dropoffLabel);
  if (pickup && dropoff) return { airportCode: dropoff, isFromAirport: true, isAirportTrip: true };
  if (pickup) return { airportCode: pickup, isFromAirport: true, isAirportTrip: true };
  if (dropoff) return { airportCode: dropoff, isFromAirport: false, isAirportTrip: true };
  if (pickupLabel === current.pickupLabel && dropoffLabel === current.dropoffLabel) {
    return { airportCode: current.airportCode, isFromAirport: Boolean(current.isFromAirport), isAirportTrip: Boolean(current.isAirportTrip) };
  }
  return { airportCode: "", isFromAirport: false, isAirportTrip: false };
}

/** The booking fields an agreed change writes. Everything else on the booking stays as it is. */
export function amendedBookingFields(booking: PaidBookingRecord, proposed: Proposed): PaidBookingUpdateFields {
  const fields: Record<string, unknown> = {};
  for (const f of TEXT_FIELDS) if (typeof proposed[f] === "string" && proposed[f]) fields[f] = proposed[f];
  for (const f of CLEARABLE_FIELDS) if (proposed[f] !== undefined && proposed[f] !== null) fields[f] = String(proposed[f]);
  for (const f of COUNT_FIELDS) if (proposed[f] !== undefined && proposed[f] !== null) fields[f] = Number(proposed[f]);
  // A new address without a Google id must not keep the old address's id.
  if (fields.pickupLabel && fields.pickupLabel !== booking.pickupLabel && !fields.pickupPlaceId) fields.pickupPlaceId = "";
  if (fields.dropoffLabel && fields.dropoffLabel !== booking.dropoffLabel && !fields.dropoffPlaceId) fields.dropoffPlaceId = "";
  if (fields.pickupLabel || fields.dropoffLabel) {
    Object.assign(fields, airportFieldsForAddresses(String(fields.pickupLabel ?? booking.pickupLabel), String(fields.dropoffLabel ?? booking.dropoffLabel), booking));
  }
  return fields as PaidBookingUpdateFields;
}

const snapshot = (b: PaidBookingRecord, amount: number) => ({
  tripDate: b.tripDate,
  tripTime: b.tripTime,
  pickupLabel: b.pickupLabel,
  dropoffLabel: b.dropoffLabel,
  returnDate: b.returnDate,
  returnTime: b.returnTime,
  passengers: b.passengers,
  suitcases: b.suitcases,
  childSeats: b.childSeats,
  flightNumber: b.flightNumber,
  returnFlightNumber: b.returnFlightNumber,
  mobileNumber: b.mobileNumber,
  amount,
});

export type AmendmentCommitResult =
  | { ok: true; alreadyCommitted: boolean; booking: PaidBookingRecord; customerEmailSent: boolean; emailWarning?: string; warnings: string[] }
  | { ok: false; error: string };

export async function commitBookingAmendment(input: {
  env: AmendmentCommitEnv;
  booking: PaidBookingRecord;
  amendmentId: string;
  proposed: Proposed;
  previousFare: number;
  newFare: number;
  changedBy: "Customer" | "Owner";
  historyNote: string;
  fareNote: string;
  idempotencyKey: string;
  /** The customer agreed that moving the booking keeps its cancellation deadline. */
  acceptsCancellationTerms?: boolean;
  /** Money fields that belong to this change (a top-up received, or a refund the owner authorised). */
  moneyFields?: PaidBookingUpdateFields;
  topUp?: { amount: number; paymentReference: string };
  ownerOverride?: PaidBookingAmendmentEvent["ownerOverride"];
}): Promise<AmendmentCommitResult> {
  const { env, booking, amendmentId } = input;
  const store = env.TRACKING_STORE;
  const ref = booking.paymentReference;
  // A retry after an interruption never applies the same change twice.
  if ((booking.amendmentHistory ?? []).some((e) => e.amendmentId === amendmentId)) {
    return { ok: true, alreadyCommitted: true, booking, customerEmailSent: Boolean(booking.lastUpdatedConfirmationSentAt), warnings: [] };
  }

  const fields = amendedBookingFields(booking, input.proposed);
  const after = { ...booking, ...fields } as PaidBookingRecord;
  const changedAt = new Date().toISOString();
  const scheduleOrRouteChanged = (["tripDate", "tripTime", "pickupLabel", "dropoffLabel", "returnDate", "returnTime", "passengers", "suitcases", "childSeats"] as const)
    .some((f) => (after[f] ?? "") !== (booking[f] ?? ""));
  const historyEntry: DateTimeAmendmentAuditEntry = {
    changedAt,
    previousTripDate: booking.tripDate,
    previousTripTime: booking.tripTime,
    newTripDate: after.tripDate,
    newTripTime: after.tripTime,
    changedBy: input.changedBy,
    farePreserved: Math.abs(input.newFare - input.previousFare) < 0.005,
    previousFare: input.previousFare,
    newFare: input.newFare,
    notes: input.historyNote,
  };
  const event: PaidBookingAmendmentEvent = {
    amendmentId,
    changedAt,
    changedBy: input.changedBy,
    before: snapshot(booking, input.previousFare),
    after: snapshot(after, input.newFare),
    previousFare: input.previousFare,
    newFare: input.newFare,
    difference: Math.round((input.newFare - input.previousFare) * 100) / 100,
    ...(input.topUp ? { additionalPaymentAmount: input.topUp.amount, additionalPaymentReference: input.topUp.paymentReference } : {}),
    ...(input.ownerOverride ? { ownerOverride: input.ownerOverride } : {}),
    idempotencyKey: input.idempotencyKey,
  };
  // A changed address gets its road time measured again (or cleared): reservations never keep the old route's.
  const routePatch = await routeFieldsAfterAddressChange(env, booking, { pickupLabel: fields.pickupLabel, dropoffLabel: fields.dropoffLabel });
  const updated = await updatePaidBookingFields(
    store,
    ref,
    {
      ...routePatch,
      ...fields,
      ...(input.moneyFields ?? {}),
      amount: input.newFare,
      originalTripDate: booking.originalTripDate || booking.tripDate,
      originalTripTime: booking.originalTripTime || booking.tripTime,
      ...(input.acceptsCancellationTerms && !booking.deadlineRuleAgreed ? { deadlineRuleAgreed: "change" as const } : {}),
      ...(scheduleOrRouteChanged
        ? {
            dateTimeAmendmentCount: Math.max(0, Number(booking.dateTimeAmendmentCount) || 0) + 1,
            dateTimeAmendmentHistory: [...(booking.dateTimeAmendmentHistory ?? []), historyEntry],
          }
        : {}),
      amendmentHistory: [...(booking.amendmentHistory ?? []), event],
      pendingAmendment: null,
    },
    { appendAudit: true, changedBy: input.changedBy },
  );
  if (!updated) return { ok: false, error: "The booking could not be updated." };

  // Shared reservations: the new time is claimed and offers resting on the old one end.
  await import("./booking-reservations-wiring")
    .then(({ bookingChanged }) => bookingChanged(env as never, booking, updated))
    .catch(() => undefined);

  const warnings: string[] = [];
  const token = updated.trackingToken?.trim();
  const job = (token ? await getTrackingJob(store, token) : null) ?? (await findTrackingJobByPaymentReference(store, ref));
  if (job) {
    const previousDate = job.tripDate;
    job.tripDate = updated.tripDate;
    job.tripTime = updated.tripTime;
    job.pickupLabel = updated.pickupLabel;
    job.dropoffLabel = updated.dropoffLabel;
    job.customerMobile = updated.mobileNumber;
    if (updated.flightNumber !== undefined) job.flightNumber = updated.flightNumber || undefined;
    const pickupAt = buildPickupDateTimeLocal(job.tripDate, job.tripTime);
    if (pickupAt) job.pickupAt = pickupAt;
    await saveTrackingJob(store, job);
    if (job.tripDate !== previousDate) await reindexTrackingJobDate(store, job.token, previousDate, job.tripDate);
  }
  // The return leg has its own tracking record, running the other way.
  const returnLeg = await syncReturnLegTrackingJob(store, booking, updated, job);
  const returnMoved = booking.returnDate !== updated.returnDate || booking.returnTime !== updated.returnTime;
  if (returnMoved && updated.returnJourney && returnLeg?.status === "skipped") {
    warnings.push(`Return journey's driver record not moved: ${returnLeg.reason}.`);
  }

  if (env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && env.GOOGLE_CALENDAR_ID?.trim() && updated.calendarEventIds.length > 0) {
    try {
      const accessToken = await getGoogleAccessToken(parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON));
      const legs = calendarEventIdsForEdit(updated);
      const move = async (ids: string[], date: string, time: string, location: string, was: string) => {
        const startDateTime = `${date}T${time}`;
        const result = await rescheduleCalendarEvents(accessToken, env.GOOGLE_CALENDAR_ID!.trim(), ids, {
          startDateTime,
          endDateTime: transferEventEndDateTime(startDateTime),
          location,
          updateNote: `Approved change ${changedAt}\nWas: ${was}\nNow: ${date} ${time}\nFare: £${input.previousFare.toFixed(2)} → £${input.newFare.toFixed(2)}\n`,
        });
        warnings.push(...(result?.errors ?? []).map((m) => `Calendar: ${m}`));
      };
      await move(legs.outbound, updated.tripDate, updated.tripTime, updated.pickupLabel, `${booking.tripDate} ${booking.tripTime}`);
      if (legs.return && updated.returnJourney && returnMoved && updated.returnDate && updated.returnTime) {
        await move([legs.return], updated.returnDate, updated.returnTime, updated.dropoffLabel, `${booking.returnDate ?? ""} ${booking.returnTime ?? ""}`);
      }
    } catch (error) {
      // A calendar failure must not undo an approved (and possibly paid) change.
      warnings.push(error instanceof Error ? error.message : "Calendar update failed");
    }
  }
  const flighty = await resyncFlightyFlightEvents(env, updated);
  if (flighty?.error) warnings.push(`Flight entry: ${flighty.error}`);

  const whatChanged = summarizeAmendmentChanges(booking as unknown as Record<string, unknown>, updated as unknown as Record<string, unknown>);
  const email = await sendUpdatedConfirmationForPaymentReference({
    env,
    paymentReference: ref,
    whatChanged: whatChanged.length ? whatChanged : ["Booking details updated"],
    fareNote: input.fareNote,
    amendmentId,
  });
  return {
    ok: true,
    alreadyCommitted: false,
    booking: (await getPaidBookingRecord(store, ref)) || updated,
    customerEmailSent: Boolean(email?.sent),
    ...(email?.sent ? {} : { emailWarning: email?.error || "Confirmation email failed" }),
    warnings,
  };
}
