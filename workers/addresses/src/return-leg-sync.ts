/**
 * Keeps a return booking's return-leg tracking record in step with the booking.
 *
 * Before this, changing a booking (owner edit, customer amendment, paid top-up) moved only the
 * outbound tracking record. The return leg stayed filed under its old date, with the old times and
 * addresses, so Drivers & tracking showed it on the wrong day, and once the payment-reference index
 * expired (45 days) dashboard lookups by the booking's dates could no longer find it.
 *
 * Only what actually changed on the booking is copied, so a return leg that was adjusted by hand is
 * not overwritten by an unrelated edit. A leg that has started, finished, been refunded or been
 * closed for any other reason is never moved. Saving a booking also repairs a return leg that was
 * left on an old date by an earlier edit (the booking's return date is the source of truth).
 * Stores nothing new: it updates the existing tracking record and its day list.
 */
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { buildPickupDateTimeLocal, journeyStatusOf, type TrackingJobRecord } from "../shared/tracking";
import {
  findTrackingJobsByPaymentReference,
  getTrackingJob,
  reindexTrackingJobDate,
  saveTrackingJob,
} from "./tracking-store";

type BookingFields = Pick<
  PaidBookingRecord,
  | "paymentReference"
  | "returnJourney"
  | "returnDate"
  | "returnTime"
  | "returnFlightNumber"
  | "pickupLabel"
  | "dropoffLabel"
  | "customerName"
  | "customerEmail"
  | "mobileNumber"
>;

export type ReturnLegSyncResult =
  | { status: "moved" | "updated" | "unchanged"; token: string; previousDate?: string }
  | { status: "skipped"; reason: string; token?: string };

/** Never move a leg that is under way, finished, refunded or otherwise closed. */
export function returnLegIsSettled(job: TrackingJobRecord): string | null {
  if (job.refundedAt?.trim()) return "the return leg was refunded";
  const record = job as TrackingJobRecord & { unsuccessfulPickup?: unknown };
  if (record.unsuccessfulPickup) return "the return leg was closed as an unsuccessful pickup";
  const status = journeyStatusOf(job);
  if (status && status !== "idle") return `the return leg is ${status.replace(/_/g, " ")}`;
  return null;
}

export async function findReturnLegJob(
  store: KVNamespace,
  paymentReference: string,
  outbound?: TrackingJobRecord | null,
): Promise<TrackingJobRecord | null> {
  const ref = paymentReference.trim();
  const paired = outbound?.pairedToken?.trim();
  if (paired) {
    const job = await getTrackingJob(store, paired);
    if (job && job.journeyLeg === "return" && job.paymentReference?.trim() === ref) return job;
  }
  const jobs = await findTrackingJobsByPaymentReference(store, ref);
  return jobs.find((job) => job.journeyLeg === "return") ?? null;
}

/**
 * @param before the booking before the change (null when unknown: then only the date/time repair runs)
 * @param after  the booking as saved
 */
export async function syncReturnLegTrackingJob(
  store: KVNamespace,
  before: BookingFields | null,
  after: BookingFields,
  outbound?: TrackingJobRecord | null,
): Promise<ReturnLegSyncResult> {
  if (!after.returnJourney) return { status: "skipped", reason: "one-way booking" };
  const returnDate = after.returnDate?.trim() ?? "";
  const returnTime = after.returnTime?.trim() ?? "";
  if (!returnDate || !returnTime) return { status: "skipped", reason: "no return date or time" };

  const job = await findReturnLegJob(store, after.paymentReference, outbound);
  if (!job) return { status: "skipped", reason: "no return-leg tracking record" };
  const settled = returnLegIsSettled(job);
  if (settled) return { status: "skipped", reason: settled, token: job.token };

  const next: TrackingJobRecord = { ...job };
  const changed = (a?: string | null, b?: string | null) => (a ?? "").trim() !== (b ?? "").trim();

  // Date and time: the booking is the source of truth (this also repairs earlier misfiled legs).
  next.tripDate = returnDate;
  next.tripTime = returnTime;
  const pickupAt = buildPickupDateTimeLocal(returnDate, returnTime);
  if (!pickupAt) return { status: "skipped", reason: "invalid return date or time", token: job.token };
  next.pickupAt = pickupAt;

  // Everything else only when the booking itself changed it (a hand-adjusted leg is left alone).
  if (before) {
    // The return leg runs the other way: it starts at the booking's drop-off.
    if (changed(before.dropoffLabel, after.dropoffLabel) && after.dropoffLabel?.trim()) next.pickupLabel = after.dropoffLabel;
    if (changed(before.pickupLabel, after.pickupLabel) && after.pickupLabel?.trim()) next.dropoffLabel = after.pickupLabel;
    if (changed(before.returnFlightNumber, after.returnFlightNumber)) next.flightNumber = after.returnFlightNumber?.trim() || undefined;
    if (changed(before.customerName, after.customerName) && after.customerName?.trim()) next.customerName = after.customerName;
    if (changed(before.customerEmail, after.customerEmail) && after.customerEmail?.trim()) next.customerEmail = after.customerEmail;
    if (changed(before.mobileNumber, after.mobileNumber) && after.mobileNumber?.trim()) next.customerMobile = after.mobileNumber;
  }

  if (JSON.stringify(next) === JSON.stringify(job)) return { status: "unchanged", token: job.token };
  await saveTrackingJob(store, next);
  if (next.tripDate !== job.tripDate) {
    await reindexTrackingJobDate(store, job.token, job.tripDate, next.tripDate);
    return { status: "moved", token: job.token, previousDate: job.tripDate };
  }
  return { status: "updated", token: job.token };
}
