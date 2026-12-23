/**
 * Booking protection for the paths the 18 Dec 2026 independent audit found outside the ledger (19 Dec 2026).
 *
 *   - Jobs the owner marks paid in Booking jobs (cash, card machine, bank transfer). They have no paid booking
 *     record, so they are put in the ledger from the job itself, under the job's payment reference.
 *   - Concerts & Events bookings with more than one journey. The checkout holds every journey; each journey's
 *     hold is confirmed under that journey's own booking reference (the master for journey 1, "-J02" for the
 *     collection), so a cancellation, an edit, a driver change and recovery all find it.
 *
 * The ledger itself is only reached through booking-reservations-wiring.ts; the ledger rules are unchanged.
 *
 * Why the job's own payment reference (kind "booking", keys "paid:<ref>:<leg>:<start>"): it is the reference
 * the job's driver jobs and any later refund already carry, so the existing helpers (reconcileBooking,
 * bookingChanged) work on these jobs unchanged; and the hourly self-check and the activation backfill load
 * the same jobs (paidBookingJobsForLedger), so their entries are known bookings there (checked for missing,
 * moved and duplicate time) instead of being reported as reservations for an unknown payment.
 *
 * Review of #1246 (19 Dec 2026): a reference is one booking's only (mark-paid refuses one another booking uses), an
 * owner's change moves the job's time as bookingChanged moves a paid booking's (held before it is saved, confirmed
 * after), and an old entry is released only while the job, read back from Booking jobs, still needs what was recorded.
 *
 * Round 2 (19 Dec 2026): a Driver-page move whose job record can't be saved still moves the reservation to the driver
 * job's time (bookingJobNotSaved), and saving again puts the record right; recovery markers remember the job, so a move
 * or a new reference that misses the ledger is recovered from the job (bookingJobForRecovery); and a new reference lets go
 * of only this job's own entries under the old one (releaseOldReferenceEntries).
 *
 * Round 3 (19 Dec 2026): a job is protected at the times its driver jobs show (bookingJobAsDriven), so a record left behind
 * its driver job is never "corrected" back to its old time by marking it paid again or by the activation backfill; and a
 * job that is a booking paid online (bookingPaidOnline) keeps holding its time through that booking alone, also once it
 * is marked paid again under a receipt number.
 */
import {
  alertOwnerOfClash,
  bookingChanged,
  confirmHoldForPayment,
  confirmPaid,
  holdBookingChange,
  listReservationsForMonitoring,
  markForReconcile,
  protectPaidJourneys,
  reconcileBookingNow,
  releaseEntriesWithin,
  reservationsMode,
  withMeasuredRoadTime,
  type ReservationsEnv,
  releaseEntriesOfPayment,
} from "./booking-reservations-wiring";
import { getA2aQuoteByReference } from "./a2a-quote-store";
import { getBookingJob, listAllBookingJobs } from "./booking-job-store";
import { getPaidBookingRecord } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference, isTrackingJobCancelled } from "./tracking-store";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import type { BookingJobRecord } from "../shared/booking-job";
import type { PaidBookingLikeForJobs } from "../shared/smart-conflict";

type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.warn(`[reservations] ${m}`);
type StoreEnv = ReservationsEnv & { TRACKING_STORE?: KVNamespace };

export type LedgerBooking = PaidBookingLikeForJobs & { paymentReference: string; checkoutReference?: string; bookingJobId?: string };

/** One push for clashes found here: the same notice the rest of the ledger sends (alertOwnerOfClash). Never throws. */
async function alertOwner(env: ReservationsEnv, lines: string[]): Promise<void> {
  if (!lines.length) return;
  await alertOwnerOfClash(env, lines).catch(() => undefined);
}

/** A booking's journeys as times (start and end, London instants in ms). */
const windowsOf = (b: LedgerBooking) => occupancyClaimsForBooking(b, { reference: b.paymentReference }).map((c) => ({ startMs: c.startMs, endMs: c.endMs }));

// ── Jobs the owner marks paid in Booking jobs ─────────────────────────────────────────────────────

/** The reference a booking job holds its time under: the one its driver jobs carry. */
export function bookingJobLedgerReference(job: Pick<BookingJobRecord, "id" | "paymentReference">): string {
  return String(job.paymentReference || job.id || "").trim();
}

/** Booking jobs that are bookings (not vehicle enquiries) and are marked paid. */
export function bookingJobHoldsTime(job: BookingJobRecord | null | undefined): job is BookingJobRecord {
  return Boolean(job && job.status === "paid" && job.kind !== "vehicle-enquiry" && job.tripDate && job.tripTime);
}

/** A booking job as the ledger sees it: its journeys, under its payment reference, on the owner. */
export function bookingJobLedgerBooking(job: BookingJobRecord): LedgerBooking {
  return {
    paymentReference: bookingJobLedgerReference(job),
    pickupLabel: job.pickupLabel,
    dropoffLabel: job.dropoffLabel,
    tripDate: job.tripDate,
    tripTime: job.tripTime,
    returnJourney: Boolean(job.returnJourney),
    returnDate: job.returnDate ?? "",
    returnTime: job.returnTime ?? "",
    vehicle: job.vehicle,
    airportCode: job.airportCode ?? null,
    isFromAirport: job.isFromAirport ?? null,
    ...(Number(job.routeDurationMinutes) > 0 ? { routeDurationMinutes: Number(job.routeDurationMinutes) } : {}),
    ...(Number(job.returnRouteDurationMinutes) > 0 ? { returnRouteDurationMinutes: Number(job.returnRouteDurationMinutes) } : {}),
    ...(Number(job.routeDistanceKm) > 0 ? { routeDistanceKm: Number(job.routeDistanceKm) } : {}),
    status: job.status === "cancelled" ? "cancelled" : "confirmed",
    operationalStatus: job.status === "cancelled" ? "cancelled" : "confirmed",
    paymentStatus: "paid",
    // Its recovery marker remembers the job, so recovery can read it back (it has no paid booking record).
    bookingJobId: job.id,
  };
}

/**
 * The job with its road time filled in when it has none (each leg on its own route), so its reservation holds
 * the real drive instead of a cautious estimate. Unchanged if it cannot be measured in time, and while reservations
 * are off: no route lookup is made then (review of #1246). Never throws.
 */
export async function bookingJobWithRoadTime(env: ReservationsEnv, job: BookingJobRecord, log: Log = defaultLog): Promise<BookingJobRecord> {
  if (reservationsMode(env) === "off") return job;
  const measured = await withMeasuredRoadTime(env, bookingJobLedgerBooking(job), bookingJobLedgerReference(job), undefined, log).catch(() => null);
  if (!measured) return job;
  const extra: Pick<BookingJobRecord, "routeDurationMinutes" | "returnRouteDurationMinutes" | "routeDistanceKm"> = {};
  if (Number(measured.routeDurationMinutes) > 0) extra.routeDurationMinutes = Number(measured.routeDurationMinutes);
  if (Number(measured.returnRouteDurationMinutes) > 0) extra.returnRouteDurationMinutes = Number(measured.returnRouteDurationMinutes);
  if (Number(measured.routeDistanceKm) > 0) extra.routeDistanceKm = Number(measured.routeDistanceKm);
  return Object.keys(extra).length ? { ...job, ...extra } : job;
}

export type JobProtection = { ok: boolean; recorded: number; clashes: string[]; reductions?: string[]; skipped?: string; error?: string };

/** What mark-paid needs to know about the reference a job is about to be marked paid under. */
export type ReferenceCheck = {
  /** Plain-English refusal when another booking already uses the reference (the job is then not marked paid). */
  refusal: string | null;
  /** The reference is also another job's: recorded from before references were checked. Its time is then only added to. */
  sharedReference: boolean;
};

/**
 * One reference, one booking (review of #1246). Driver jobs, refunds, cancellations and the reservation ledger all find a
 * booking by its payment reference, so a reference another booking already uses ties the two together: one's
 * cancellation or move released the other's time, and the second got no driver job. A reference already used by another
 * job in Booking jobs (as its own reference or as its id) or by a booking paid online is refused, in every mode (this is
 * about the records, not only reservations). Marking a job paid again under the reference it already has is never refused.
 */
export async function checkPaymentReference(store: KVNamespace, job: BookingJobRecord, reference: string): Promise<ReferenceCheck> {
  const ref = String(reference ?? "").trim();
  const saved = String(job.paymentReference ?? "").trim();
  const others = (await listAllBookingJobs(store)).filter((j) => j.id !== job.id && (j.id === ref || String(j.paymentReference ?? "").trim() === ref));
  if (job.status === "paid" && ref === saved) return { refusal: null, sharedReference: others.length > 0 };
  const blankHint = ref === job.id ? "" : ", or leave it blank to use this booking's own reference";
  if (others.length) {
    return {
      refusal: `The payment reference ${ref} is already used by another booking (${others[0].id}). Each booking needs its own reference, so this job has not been marked paid. Please enter a different reference, for example the receipt number${blankHint}.`,
      sharedReference: true,
    };
  }
  if (await getPaidBookingRecord(store, ref)) {
    return {
      refusal: `The payment reference ${ref} already belongs to a booking paid online. Each booking needs its own reference, so this job has not been marked paid. Please enter a different reference, for example the receipt number${blankHint}.`,
      sharedReference: false,
    };
  }
  return { refusal: null, sharedReference: false };
}

/**
 * A booking job as the self-check and the backfill load it: which job it is, and whether its reference is its own.
 * `addOnly`: whether its record matches its driver jobs couldn't be read, so its time is only added to, never released.
 */
export type LedgerBookingJob = LedgerBooking & { bookingJobId: string; sharedReference: boolean; addOnly?: boolean };

/**
 * A booking job at the times its driver jobs show (review of #1246, round 3). The Driver page moves the driver job first;
 * when the job record then can't be saved, the record is behind (bookingJobNotSaved) and the driver job is what the owner
 * will drive. `behind`: a journey's date or time differs from the record's; the job returned then carries the driver jobs'
 * date and time for it, so its reservation is worked out from the time he will drive, never moved back to the record's.
 * Throws if the driver jobs can't be read.
 */
export async function bookingJobAsDriven(store: KVNamespace, job: BookingJobRecord): Promise<{ job: BookingJobRecord; behind: boolean }> {
  const reference = bookingJobLedgerReference(job);
  const days = [job.tripDate, job.returnJourney ? job.returnDate ?? "" : ""].filter(Boolean);
  const legs = await findTrackingJobsByPaymentReference(store, reference, days);
  const outbound = legs.find((l) => l.journeyLeg !== "return" && (l.tripDate !== job.tripDate || l.tripTime !== job.tripTime));
  const back = job.returnJourney ? legs.find((l) => l.journeyLeg === "return" && (l.tripDate !== job.returnDate || l.tripTime !== job.returnTime)) : undefined;
  if (!outbound && !back) return { job, behind: false };
  return {
    job: {
      ...job,
      ...(outbound ? { tripDate: outbound.tripDate, tripTime: outbound.tripTime } : {}),
      ...(back ? { returnDate: back.tripDate, returnTime: back.tripTime } : {}),
    },
    behind: true,
  };
}

/**
 * The reference of the booking paid online that this job is, if any: its paid booking record already holds the job's time
 * (review of #1246, round 3). Found by the job's own reference or id (a job made for an online booking carries that
 * booking's reference), or by the personalised quote linked to it once the customer paid it (an enquiry). It stays that
 * booking after the owner marks it paid again under a receipt number, so its time is never held a second time under the
 * receipt (the same trip twice, and a false clash alert). Null when it is none; throws if this can't be read.
 */
export async function bookingPaidOnline(store: KVNamespace, job: BookingJobRecord): Promise<string | null> {
  const refs = [bookingJobLedgerReference(job), job.id];
  const quote = String(job.sentQuoteReference ?? "").trim();
  if (quote) refs.push(String((await getA2aQuoteByReference(store, quote))?.paymentReference ?? ""));
  for (const ref of new Set(refs.map((r) => String(r ?? "").trim()).filter(Boolean))) {
    const record = await getPaidBookingRecord(store, ref);
    if (record && recordStillHoldsTime(record, ref)) return ref;
  }
  return null;
}

/**
 * A paid booking record that still holds a journey's time: not cancelled, refunded or a no-show, and with a journey to
 * hold (final review of the release: a cancelled or refunded online booking, or the record the cancel flow saves for a
 * cancelled job, was taken as still holding the job's time, so a job paid again in cash under a receipt held nothing and
 * a rival checkout was accepted under enforcement). When in doubt the job holds its own time: at worst the same trip is
 * held twice and flagged, never left free.
 */
function recordStillHoldsTime(record: unknown, reference: string): boolean {
  const r = record as PaidBookingLikeForJobs & { cancelled?: unknown; status?: unknown; operationalStatus?: unknown };
  const status = String(r.status ?? "").toLowerCase();
  if (r.cancelled || String(r.operationalStatus ?? "").toLowerCase() === "cancelled" || ["cancelled", "refunded", "unsuccessful_pickup"].includes(status)) return false;
  try {
    return occupancyClaimsForBooking(r, { reference }).length > 0;
  } catch {
    return false;
  }
}

/** A paid booking record that no longer needs any time: cancelled, refunded or a no-show. */
function recordInactive(record: unknown): boolean {
  const r = record as { cancelled?: unknown; status?: unknown; operationalStatus?: unknown } | null;
  if (!r) return false;
  const status = String(r.status ?? "").toLowerCase();
  return Boolean(r.cancelled) || String(r.operationalStatus ?? "").toLowerCase() === "cancelled" || ["cancelled", "refunded", "unsuccessful_pickup"].includes(status);
}

/**
 * The last time the refund flow changed this record: a cancellation or a refund, the latest of them, by when each was
 * asked for or accepted. Not when its side effects finished (completedAt): an accepted cancellation whose emails or
 * calendar steps finish after the job was marked paid again would otherwise look newer than the payment (independent
 * re-review of #1291, R-1). NaN if none shows.
 */
function lastRefundFlowChangeMs(record: unknown): number {
  const r = record as { cancelledAt?: unknown; refundedAt?: unknown; refundHistory?: unknown };
  const history = Array.isArray(r.refundHistory) ? (r.refundHistory as Array<Record<string, unknown> | null>) : [];
  const times = [r.cancelledAt, r.refundedAt, ...history.flatMap((e) => [e?.requestedAt, e?.processorAcceptedAt])]
    .map((v) => Date.parse(String(v ?? "")))
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : NaN;
}

/**
 * When the booking was last cancelled: its cancellation time, or a later cancellation in its refund history. A booking can
 * be cancelled again after a Booking job on it was marked paid again, and the refund flow keeps the first cancelledAt
 * (independent review of #1291, S-1). Only cancellations that went through count: a part refund, a refund that kept the
 * booking running, a single journey cancelled, or an attempt that failed never do. 0 if none shows.
 */
function lastCancelledAtMs(record: unknown): number {
  const r = record as { cancelledAt?: unknown; refundHistory?: unknown } | null;
  const history = Array.isArray(r?.refundHistory) ? (r!.refundHistory as Array<Record<string, unknown> | null>) : [];
  // When it was asked for or accepted, not when its side effects finished (R-1, as lastRefundFlowChangeMs).
  const times = [r?.cancelledAt, ...history.filter((e) => e?.cancelBooking === true && e?.success === true).flatMap((e) => [e?.requestedAt, e?.processorAcceptedAt])]
    .map((v) => Date.parse(String(v ?? "")))
    .filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : 0;
}

/** A paid booking record cancelled outright (the rule the hourly repair uses). */
function recordCancelled(record: unknown): boolean {
  const r = record as { operationalStatus?: unknown; status?: unknown } | null;
  return Boolean(r) && (r!.operationalStatus === "cancelled" || r!.status === "cancelled");
}

/**
 * Whether the Booking job `jobId` holding time under `reference` was marked paid after the booking under that reference
 * was last cancelled: the customer paid after all, so the time under the reference is the job's now, not the cancelled
 * booking's. True when that can't be told (no paid or cancellation time), so the job's time is kept. False when the
 * record isn't cancelled or the job doesn't hold time under the reference. Throws if the job can't be read.
 */
export async function bookingJobPaidSinceCancellation(store: KVNamespace, record: unknown, reference: string, jobId: string): Promise<boolean> {
  if (!recordCancelled(record)) return false;
  const job = await getBookingJob(store, jobId);
  if (!bookingJobHoldsTime(job) || bookingJobLedgerReference(job) !== reference) return false;
  return paidSinceCancellation(job, lastCancelledAtMs(record));
}

/** A job marked paid after `cancelledAtMs`, or one whose paid time (or the cancellation's) can't be read. */
function paidSinceCancellation(job: BookingJobRecord, cancelledAtMs: number): boolean {
  const at = Date.parse(String(job.paidAt ?? ""));
  return !Number.isFinite(at) || !cancelledAtMs || at > cancelledAtMs;
}

/**
 * Whether `copy` is the Driver page's copy of `of` (driver-assignment-handlers.ts, bookingJobFromTracking): when a driver is
 * emailed for a job paid under a receipt number, the Driver page makes a second paid job from that journey's driver job.
 * It is told by what the Driver page writes: its id is the reference, it is one-way, it is at the time of one of `of`'s
 * journeys, and it carries the time its driver job was made (`madeAt`: when the reference's driver jobs were made), which
 * a booking made any other way never does. An older job sharing the reference (from before references were checked) is
 * another booking, even for the same customer at the same time (independent review of #1283, rounds 4 to 6).
 */
function isDriverPageCopy(copy: BookingJobRecord, of: BookingJobRecord, reference: string, madeAt: ReadonlySet<string>): boolean {
  if (copy.id !== reference || copy.id === of.id || copy.returnJourney) return false;
  if (!madeAt.has(String(copy.createdAt ?? "").trim())) return false;
  const at = `${copy.tripDate} ${copy.tripTime}`;
  return at === `${of.tripDate} ${of.tripTime}` || Boolean(of.returnJourney && at === `${of.returnDate} ${of.returnTime}`);
}

/** When the driver jobs on a reference were made (a Driver-page copy carries the time of the one it was made from). */
async function driverJobsMadeAt(store: KVNamespace, reference: string): Promise<Set<string>> {
  const legs = await findTrackingJobsByPaymentReference(store, reference);
  return new Set(legs.map((l) => String(l.createdAt ?? "").trim()).filter(Boolean));
}

/**
 * Where a Booking job stands after a cancellation through the refund flow (follow-up to #1246, 20 Dec 2026). The refund
 * flow saves a cancelled paid booking record under the job's reference, marks its driver jobs refunded, and leaves the
 * Booking job itself showing "paid".
 *  - "cancelled": the job's booking was cancelled in full and nothing was marked paid on its reference since. It holds no
 *    time: the self-check doesn't report its journeys as missing, and the activation backfill doesn't hold them again.
 *  - "paid_again": the job was marked paid after the record was last cancelled or refunded. It is paid, and the cancelled
 *    record under its reference is the old booking's: the self-check checks the job and leaves that record out.
 *  - null: anything else (no such record, or a case below). The job holds its time as before, and the record is checked
 *    as before.
 * "cancelled" is deliberately narrow, so a job that still needs its time is never left out:
 *  - the record under the job's OWN reference is cancelled and shows when (a record on another reference, such as an
 *    online booking the job was linked to, never cancels the job);
 *  - the reference belongs to one booking: at most one job on it besides the Driver page's copy of that job
 *    (isDriverPageCopy). Older jobs sharing a reference ("cash", or another job's id) can't say which one was cancelled,
 *    so those stay as before;
 *  - every job on the reference was last marked paid at or before the latest cancellation (lastCancelledAtMs);
 *  - every driver job on the reference is cancelled, with one for each journey: a single journey cancelled through the
 *    refund flow leaves the other journey's driver job running, and that journey keeps its time.
 * Throws if it can't be read.
 */
async function refundFlowState(store: KVNamespace, job: BookingJobRecord, all?: BookingJobRecord[]): Promise<"cancelled" | "paid_again" | null> {
  const reference = bookingJobLedgerReference(job);
  if (!reference) return null;
  const record = await getPaidBookingRecord(store, reference);
  if (!record || !recordInactive(record)) return null;
  const paidAt = Date.parse(String(job.paidAt ?? ""));
  const lastChange = lastRefundFlowChangeMs(record);
  if (Number.isFinite(paidAt) && Number.isFinite(lastChange) && paidAt > lastChange) return "paid_again";
  // The latest cancellation that went through (S-1: cancelled again after being paid again counts from then).
  const cancelledAt = lastCancelledAtMs(record);
  if (!cancelledAt) return null;
  const holders = (all ?? (await listAllBookingJobs(store))).filter((j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === reference);
  if (!holders.some((j) => j.id === job.id)) return null;
  const named = holders.filter((j) => j.id !== reference);
  if (named.length > 1) return null;
  const copy = holders.find((j) => j.id === reference);
  if (copy && named.length === 1 && !isDriverPageCopy(copy, named[0], reference, await driverJobsMadeAt(store, reference))) return null;
  const paidBefore = (j: BookingJobRecord) => {
    const at = Date.parse(String(j.paidAt ?? ""));
    return Number.isFinite(at) && at <= cancelledAt;
  };
  if (!holders.every(paidBefore)) return null;
  const days = [...new Set(holders.flatMap((j) => [j.tripDate, j.returnJourney ? j.returnDate ?? "" : ""]).filter(Boolean))];
  const legs = await findTrackingJobsByPaymentReference(store, reference, days);
  if (!legs.length || !legs.every((l) => isTrackingJobCancelled(l))) return null;
  if (!legs.some((l) => l.journeyLeg !== "return")) return null;
  if (holders.some((j) => j.returnJourney) && !legs.some((l) => l.journeyLeg === "return")) return null;
  return "cancelled";
}

/**
 * Reads a booking job back as the ledger sees it, for reconcileBooking's `stored` (review of #1246): the job as it is
 * saved now, under the same reference, if it still holds time, at the times its driver jobs show (round 3). A reference
 * shared with another job never reads back, nor does a job whose driver jobs couldn't be read when it was loaded
 * (`addOnly`), so nothing of it is released (its time is only added to). Undefined for a booking that is not a booking job.
 */
export function storedBookingJob(
  store: KVNamespace,
  b: { paymentReference: string; bookingJobId?: string; sharedReference?: boolean; addOnly?: boolean },
): (() => Promise<LedgerBooking | null>) | undefined {
  const id = String(b.bookingJobId ?? "").trim();
  if (!id) return undefined;
  return async () => {
    if (b.sharedReference || b.addOnly) return null;
    const job = await getBookingJob(store, id);
    if (!bookingJobHoldsTime(job) || bookingJobLedgerReference(job) !== b.paymentReference) return null;
    return bookingJobLedgerBooking((await bookingJobAsDriven(store, job)).job);
  };
}

/**
 * Puts a paid booking job's journeys in the ledger, or brings them to the job's current time (a moved journey's
 * old entry is released only once the new time is recorded and verified, and only while the job as saved still needs
 * what was recorded). Never refuses: a clash is recorded, flagged and the owner is alerted, as for any paid booking.
 * Time held beyond what the job needs is reported (`reductions`, logged), never cut: that needs the owner's approval.
 * `ok: false` means the ledger could not be told: under enforcement the caller then refuses the change, so the owner's
 * time is never left unprotected. A job that is a booking paid online (bookingPaidOnline) is protected by that booking's
 * record and skipped. A job is protected at the times its driver jobs show (round 3: a record left behind its driver job
 * had its old time recorded again and the time the owner will drive released). Never throws.
 */
export async function protectBookingJob(env: StoreEnv, job: BookingJobRecord, opts: { nowMs?: number; log?: Log; sharedReference?: boolean } = {}): Promise<JobProtection> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off") return { ok: true, recorded: 0, clashes: [], skipped: "reservations off" };
  if (!bookingJobHoldsTime(job)) return { ok: true, recorded: 0, clashes: [], skipped: "not a paid booking" };
  const reference = bookingJobLedgerReference(job);
  if (!reference) return { ok: true, recorded: 0, clashes: [], skipped: "no reference" };
  try {
    const store = env.TRACKING_STORE;
    if (store && (await bookingPaidOnline(store, job))) {
      return { ok: true, recorded: 0, clashes: [], skipped: "protected by its paid booking record" };
    }
    // (A reference shared with another job can't be told apart from it by its driver jobs: its record's times are only
    // added to, as before.)
    const driven = store && !opts.sharedReference ? await bookingJobAsDriven(store, job) : { job, behind: false };
    if (driven.behind) log(`booking job ${reference}: its record is behind its driver job; protected at the driver job's time`);
    const booking = bookingJobLedgerBooking(driven.job);
    const stored = store ? storedBookingJob(store, { paymentReference: reference, bookingJobId: job.id, sharedReference: opts.sharedReference }) : undefined;
    const r = await reconcileBookingNow(env, booking, opts.nowMs ?? Date.now(), stored ? { stored } : {});
    for (const line of r.reductions) log(`booking job: ${line}`);
    await alertOwner(env, r.clashes);
    return { ok: true, recorded: r.claimed + r.restored, clashes: r.clashes, ...(r.reductions.length ? { reductions: r.reductions } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`booking job ${reference}: ${message}`);
    return { ok: false, recorded: 0, clashes: [], error: message };
  }
}

/**
 * A job that is a booking paid online, marked paid again under another reference (a receipt number): the booking paid
 * online it is (bookingPaidOnline), whose own record keeps holding its time, so neither step of the change touches the
 * ledger (review of #1246, round 3: the trip was held again under the receipt, flagged as clashing with itself, and the
 * owner alerted). Null for any other change: a Driver-page edit keeps its reference. Throws if it can't be read.
 */
async function paidOnlineReferenceChange(env: StoreEnv, before: BookingJobRecord, after: BookingJobRecord): Promise<string | null> {
  if (!env.TRACKING_STORE || bookingJobLedgerReference(before) === bookingJobLedgerReference(after)) return null;
  return bookingPaidOnline(env.TRACKING_STORE, before);
}

/**
 * An owner's change to a paid booking job, step 1 of 2 (review of #1246): an edit on the Driver page, or the job marked
 * paid again under a new reference. Its new time is held BEFORE the change is saved (holdBookingChange: the job's own
 * entries never count against it). `ok: false` means the ledger could not be told: under enforcement the caller refuses
 * the change, so nothing is saved. A reference shared with another job (from before references were checked) can't be
 * moved safely, so the new time is only added (protectBookingJob) and step 2 leaves it. A booking paid online given a
 * receipt number is skipped, as protectBookingJob skips it (round 3). Never throws.
 */
export async function holdBookingJobChange(env: StoreEnv, before: BookingJobRecord, after: BookingJobRecord, opts: { sharedReference?: boolean; log?: Log } = {}): Promise<JobProtection> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off") return { ok: true, recorded: 0, clashes: [], skipped: "reservations off" };
  if (!bookingJobHoldsTime(after)) return { ok: true, recorded: 0, clashes: [], skipped: "not a paid booking" };
  try {
    const online = await paidOnlineReferenceChange(env, before, after);
    if (online) {
      log(`booking job ${after.id}: paid online as ${online}; its time stays held under that payment, not ${bookingJobLedgerReference(after)}`);
      return { ok: true, recorded: 0, clashes: [], skipped: "protected by its paid booking record" };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`booking job ${bookingJobLedgerReference(after)}: ${message}`);
    return { ok: false, recorded: 0, clashes: [], error: message };
  }
  if (opts.sharedReference) {
    log(`booking job ${after.id}: its reference ${bookingJobLedgerReference(after)} is shared with another job; its new time is added, nothing is released`);
    return protectBookingJob(env, after, { sharedReference: true, log });
  }
  try {
    const r = await holdBookingChange(env, bookingJobLedgerBooking(before), bookingJobLedgerBooking(after));
    return { ok: true, recorded: r.held, clashes: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`booking job ${bookingJobLedgerReference(after)}: ${message}`);
    return { ok: false, recorded: 0, clashes: [], error: message };
  }
}

/**
 * An owner's change to a paid booking job, step 2 of 2, once the change is saved: its time MOVES, as bookingChanged moves a
 * paid booking's (review of #1246: before, a move that overlapped the old time grew the reservation instead). The old
 * time is released and the new time confirmed, adopting what step 1 held, so it is never flagged as clashing with itself
 * and never free in between. Under a new reference, the old reference's time is released and the job's confirmed under
 * the new one. A clash is flagged and the owner alerted. If the ledger can't be told now, the change goes on the recovery
 * list, which holds the new time. A booking paid online given a receipt number is left to its own record, as in step 1
 * (round 3). Never throws.
 */
export async function settleBookingJobChange(env: StoreEnv, before: BookingJobRecord, after: BookingJobRecord, opts: { sharedReference?: boolean; log?: Log } = {}): Promise<void> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off" || opts.sharedReference || !bookingJobHoldsTime(after)) return;
  const previous = bookingJobLedgerBooking(before);
  const current = bookingJobLedgerBooking(after);
  try {
    if (previous.paymentReference === current.paymentReference) {
      await bookingChanged(env, previous, current, log);
      return;
    }
    // (Step 1 already asked; if this can't be read now, the move goes ahead as step 1 decided.)
    if (await paidOnlineReferenceChange(env, before, after).catch(() => null)) return;
    // Under a new reference: the job's own entries under the old reference are let go (never another booking's that
    // shares it: review of #1246, round 2), then its time is confirmed under the new one, adopting what step 1 held (which
    // keeps the time meanwhile). If the old entries can't be let go, nothing is confirmed yet (it would be flagged as a
    // clash with them): the new reference goes on the recovery list remembering the old one, and the next pass finishes
    // the move. If the confirmation can't reach the ledger, confirmPaid puts the new reference on that list itself.
    const store = env.TRACKING_STORE;
    const released = store
      ? await releaseOldReferenceEntries(env, store, { reference: previous.paymentReference, windows: windowsOf(previous), newReference: current.paymentReference }, log).then(
          () => true,
          (error) => {
            log(`booking job ${previous.paymentReference}: ${error instanceof Error ? error.message : error}`);
            return false;
          },
        )
      : false;
    if (!released) {
      if (!(await markForReconcile(env, current.paymentReference, { windows: windowsOf(current), previousReference: previous.paymentReference, previousWindows: windowsOf(previous), bookingJobId: after.id })))
        await alertOwner(env, [`${current.paymentReference}: marked paid under this new reference, but your diary couldn't be updated or queued for a retry; please check it`]);
      return;
    }
    const s = await confirmPaid(env, { booking: current, checkoutReference: "", paymentReference: current.paymentReference }, log);
    await alertOwner(env, s.conflicts);
  } catch (error) {
    log(`booking job ${current.paymentReference}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * The entries a booking job held under the reference it was marked paid under before, let go now that it holds (or is
 * about to hold) its time under its new one. Review of #1246, round 2: every entry of the old reference was let go,
 * including another job's that shared it (a rival could then book that job's time). Now, if another paid job in Booking
 * jobs, or a booking paid online, still holds that reference, only this job's own entries go: those at the times it
 * held there and at no time the other needs. Otherwise every entry of the old reference goes (it was this job's alone,
 * including any left at a time it moved away from). Throws if the ledger or the jobs can't be read, so nothing is let go.
 */
export async function releaseOldReferenceEntries(
  env: StoreEnv,
  store: KVNamespace,
  input: { reference: string; windows: Array<{ startMs: number; endMs: number }>; newReference: string },
  log: Log = defaultLog,
): Promise<number> {
  const reference = String(input.reference ?? "").trim();
  if (!reference || reference === input.newReference || reservationsMode(env) === "off") return 0;
  const why = "job marked paid under a new reference";
  const others = (await listAllBookingJobs(store)).filter((j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === reference);
  const paid = await getPaidBookingRecord(store, reference);
  if (!others.length && !paid) return releaseEntriesWithin(env, reference, {}, why);
  const keep = [...others.map((j) => windowsOf(bookingJobLedgerBooking(j))).flat(), ...(paid ? windowsOf({ ...(paid as unknown as LedgerBooking), paymentReference: reference }) : [])];
  log(`booking job ${input.newReference}: its old reference ${reference} is also another booking's; only its own entries there are let go`);
  return releaseEntriesWithin(env, reference, { within: input.windows, keep }, why);
}

/**
 * A booking cancelled through the refund flow lets go of the time held under its payment reference, but never another
 * booking's (independent review of #1246, 20 Dec 2026). A reference saved before each booking needed its own can be
 * shared by older paid Booking jobs: the entries over their journeys are kept, and only the cancelled booking's are
 * released. A job whose journeys overlap the cancelled booking's is taken to be that booking itself, and so is the Driver
 * page's copy of that job (follow-up to #1246: a copy made for the return kept the cancelled booking's return held).
 * Never throws: if the Booking jobs can't be read, nothing is released (the time stays held, which can only turn a
 * customer away, and the hourly self-check reports it).
 */
export async function releaseCancelledBookingTime(env: StoreEnv, cancelled: LedgerBooking, why: string, log: Log = defaultLog): Promise<number> {
  const reference = String(cancelled.paymentReference ?? "").trim();
  if (!reference || reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS) return 0;
  try {
    // Its journeys as booked (the record is cancelled now, so its status is set aside to read them).
    // Every journey as booked, including any cancelled on its own (review of #1286): the booking itself is still told
    // apart from another job sharing the reference.
    const own = windowsOf({ ...cancelled, paymentReference: reference, status: "confirmed", operationalStatus: "confirmed", cancelled: false, cancelledLegs: [], outboundCancelledAt: undefined, returnCancelledAt: undefined } as LedgerBooking);
    const overlaps = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) => a.startMs < b.endMs && b.startMs < a.endMs;
    const onReference = env.TRACKING_STORE
      ? (await listAllBookingJobs(env.TRACKING_STORE)).filter((j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === reference)
      : [];
    const isTheBooking = (j: BookingJobRecord) => windowsOf(bookingJobLedgerBooking(j)).some((w) => own.some((o) => overlaps(w, o)));
    const theBooking = onReference.filter(isTheBooking);
    const madeAt = env.TRACKING_STORE && onReference.length > theBooking.length ? await driverJobsMadeAt(env.TRACKING_STORE, reference) : new Set<string>();
    const others = onReference.filter((j) => !isTheBooking(j) && !theBooking.some((b) => isDriverPageCopy(j, b, reference, madeAt)));
    if (!others.length) return releaseEntriesOfPayment(env, reference, why, log);
    log(`cancelled ${reference}: the reference is also another booking's; its journeys keep their time`);
    return releaseEntriesWithin(env, reference, { keep: others.map((j) => windowsOf(bookingJobLedgerBooking(j))).flat() }, why);
  } catch (error) {
    log(`cancelled ${reference}: ${error instanceof Error ? error.message : error}; its time stays held`);
    return 0;
  }
}

/**
 * Hourly repair (independent review, 20 Dec 2026): a paid booking that is cancelled but still holds time. A cancellation
 * lets go of its time when it is made, but a release that failed part-way, a cancellation made while the ledger was
 * switched off, or a payment confirmed just after the cancellation could leave time held, and cancelling again does
 * nothing. Only bookings whose own record says they need no time at all (the same rule the ledger uses) are let go,
 * through releaseCancelledBookingTime, so another booking sharing the reference keeps its time. A refunded booking that
 * still runs keeps its time, and so does a Booking job marked paid again after its booking was cancelled. Never throws;
 * anything that can't be read is left held (which can only turn a customer away) and the self-check keeps reporting it.
 */
export async function repairCancelledBookingTime(
  env: StoreEnv,
  nowMs = Date.now(),
  log: Log = defaultLog,
  opts: { dryRun?: boolean } = {},
): Promise<{ checked: number; released: number; found: string[] }> {
  const out = { checked: 0, released: 0, found: [] as string[] };
  if (reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS || !env.TRACKING_STORE) return out;
  try {
    const { reservations } = await listReservationsForMonitoring(env, nowMs - 2 * 86_400_000, nowMs + 400 * 86_400_000);
    // Each live entry's newest change: a booking whose entries or record changed in the last few minutes is left for a
    // later pass (review of #1286: a copy still reading "cancelled" just after a payment brought the booking back must
    // not free its time; the same settle time the recovery pass waits).
    const SETTLE_MS = 5 * 60_000;
    const lastChange = new Map<string, number>();
    for (const r of reservations as Array<{ stage?: string; endMs?: number; paymentReference?: string | null; createdAtMs?: number; updatedAtMs?: number; timeToldAtMs?: number }>) {
      if (!((r.stage === "confirmed" || r.stage === "processing") && Number(r.endMs) > nowMs && r.paymentReference)) continue;
      const ref = String(r.paymentReference);
      const at = Math.max(Number(r.createdAtMs) || 0, Number(r.updatedAtMs) || 0, Number(r.timeToldAtMs) || 0);
      lastChange.set(ref, Math.max(lastChange.get(ref) ?? 0, at));
    }
    const refs = new Set(lastChange.keys());
    // At most 300 a pass, taking a different slice each hour so every booking is reached.
    const all = [...refs].sort();
    const from = all.length > 300 ? (Math.floor(nowMs / 3_600_000) * 300) % all.length : 0;
    /** Booking jobs: read at most once a pass, and only once a cancelled booking still holding time is found. */
    let jobs: Promise<BookingJobRecord[] | null> | undefined;
    for (const ref of [...all.slice(from), ...all.slice(0, from)].slice(0, 300)) {
      const record = await getPaidBookingRecord(env.TRACKING_STORE, ref).catch(() => null);
      if (!record) continue; // a Booking job, or not readable: left to its own path
      out.checked++;
      // The latest cancellation that went through (S-1: a booking cancelled again after a Booking job on it was marked
      // paid again counts from the second cancellation; the record keeps the first cancelledAt).
      const cancelledAt = lastCancelledAtMs(record);
      if (nowMs - Math.max(lastChange.get(ref) ?? 0, cancelledAt) < SETTLE_MS) continue;
      if (!recordCancelled(record)) continue;
      if (occupancyClaimsForBooking(record as never, { reference: ref }).length) continue;
      // A Booking job for this same trip on the reference, marked paid after the booking was last cancelled: the customer
      // paid after all and the owner marked the job paid again, so the time under the reference is that job's now, not the
      // cancelled booking's (independent test session, 21 Dec 2026: the repair let it go, and under enforcement a rival
      // was accepted). It is left held, and so is the time when that can't be told (no paid or cancellation time, or the
      // Booking jobs can't be read): the self-check reports time a cancelled booking still holds. A job at another time on
      // the reference is kept by releaseCancelledBookingTime, as before.
      jobs ??= listAllBookingJobs(env.TRACKING_STORE).catch(() => null);
      const listed = await jobs;
      if (!listed) continue;
      const asBooked = windowsOf({ ...(record as unknown as LedgerBooking), paymentReference: ref, status: "confirmed", operationalStatus: "confirmed", cancelled: false, cancelledLegs: [], outboundCancelledAt: undefined, returnCancelledAt: undefined } as LedgerBooking);
      const sameTrip = listed.filter(
        (j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === ref && windowsOf(bookingJobLedgerBooking(j)).some((w) => asBooked.some((o) => w.startMs < o.endMs && o.startMs < w.endMs)),
      );
      if (sameTrip.some((j) => paidSinceCancellation(j, cancelledAt))) {
        log(`repair ${ref}: a Booking job for this trip was marked paid after the cancellation, or that can't be told; its time is left held`);
        continue;
      }
      // Reference tails only (the repository and its reports are public): enough for the owner to match his diary.
      out.found.push(`…${ref.slice(-6)}`);
      if (opts.dryRun) continue;
      const n = await releaseCancelledBookingTime(env, record as unknown as LedgerBooking, "repair: cancelled booking still held", log);
      if (n > 0) {
        out.released += n;
        log(`repaired ${ref}: cancelled, ${n} entr${n === 1 ? "y" : "ies"} let go`);
      }
    }
  } catch (error) {
    log(`cancelled-booking repair: ${error instanceof Error ? error.message : error}; nothing changed`);
  }
  return out;
}

/**
 * A booking job to recover from (it has no paid booking record), named by the id its recovery marker remembers: the job as
 * the ledger sees it, and how to read it back (review of #1246, round 2). `gone`: the job no longer holds this time
 * (cancelled, or marked paid again under another reference). `sharedReference`: another paid job holds the same
 * reference, so this one can't be recovered on its own (its entries can't be told from the other's). `behind`: the job
 * record shows a different date or time from its driver job (its save failed when the driver job was moved; the owner
 * was told), so recovery doesn't work from the record until it is put right. Null when the job can't be found. Booking
 * jobs are listed at most once per recovery call (`seen`). Throws if they can't be read.
 */
export async function bookingJobForRecovery(
  store: KVNamespace,
  reference: string,
  bookingJobId: string,
  seen: { all?: Promise<unknown[]> } = {},
): Promise<
  | { booking: LedgerBooking; stored: () => Promise<LedgerBooking | null>; gone?: undefined; sharedReference?: undefined; behind?: undefined }
  | { booking?: undefined; gone: true; sharedReference?: undefined; behind?: undefined }
  | { booking?: undefined; gone?: undefined; sharedReference: true; behind?: undefined }
  | { booking?: undefined; gone?: undefined; sharedReference?: undefined; behind: true }
  | null
> {
  const job = await getBookingJob(store, bookingJobId);
  if (!job) return null;
  if (!bookingJobHoldsTime(job) || bookingJobLedgerReference(job) !== reference) return { gone: true };
  const all = (await (seen.all ??= listAllBookingJobs(store))) as BookingJobRecord[];
  // The Driver page's copy of this job is part of its booking (follow-up to #1283): only another booking makes it shared.
  const others = all.filter((j) => j.id !== job.id && bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === reference);
  if (others.length) {
    const madeAt = await driverJobsMadeAt(store, reference);
    if (others.some((j) => !isDriverPageCopy(j, job, reference, madeAt))) return { sharedReference: true };
  }
  if ((await bookingJobAsDriven(store, job)).behind) return { behind: true };
  return { booking: bookingJobLedgerBooking(job), stored: storedBookingJob(store, { paymentReference: reference, bookingJobId: job.id })! };
}

/**
 * The Driver page saved a booking job's new time on its driver job, but the Booking jobs record itself could not be
 * saved, even when tried again (review of #1246, round 2: the edit still reported success, the ledger kept the old time
 * confirmed with only a 45-minute hold at the new one, and saving again did nothing because the driver job already
 * showed the new time). The driver job is what the owner will drive, so the reservation moves to its time all the same
 * (step 2, as if the record had been saved), and he is told: saving the job again on the Driver page brings the record
 * into line (bookingJobBehindDriverJob). The message says the new time is reserved only when step 1 held it (round 3: it
 * said so in watch-only mode with the ledger down, when nothing was). Never throws.
 */
export async function bookingJobNotSaved(
  env: StoreEnv,
  before: BookingJobRecord,
  after: BookingJobRecord,
  opts: { leg: "outbound" | "return"; held: boolean; sharedReference?: boolean; log?: Log },
): Promise<void> {
  const log = opts.log ?? defaultLog;
  const reserved = reservationsMode(env) !== "off" && opts.held;
  // A shared reference had its new time added in step 1 already (nothing is moved for it).
  if (reserved && !opts.sharedReference) await settleBookingJobChange(env, before, after, { log });
  const date = opts.leg === "return" ? after.returnDate ?? "" : after.tripDate;
  const time = opts.leg === "return" ? after.returnTime ?? "" : after.tripTime;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`)) : date;
  const ref = bookingJobLedgerReference(after);
  log(`booking job ${ref}: its driver job was moved but the job record could not be saved${reserved ? "" : "; its new time is not reserved"}`);
  await alertOwner(env, [`${ref}: Booking jobs not updated after your move to ${time} ${day}.${reserved ? " New time reserved; save" : " Save"} it again on the Driver page.`]);
}

/**
 * A booking job whose record is behind its driver job (its save failed when the driver job was moved): the date or time
 * the driver job shows for its journey isn't the job's. Saving the driver job again then brings the job into line, and
 * its reservation with it (review of #1246, round 2). False for anything else, or if it can't be told.
 */
export async function bookingJobBehindDriverJob(
  store: KVNamespace,
  driverJob: { paymentReference?: string | null; journeyLeg?: string | null; tripDate: string; tripTime: string },
): Promise<boolean> {
  const ref = String(driverJob.paymentReference ?? "").trim();
  if (!ref || (await getPaidBookingRecord(store, ref))) return false;
  const found = await bookingJobForReference(store, ref);
  const job = found.job;
  if (!job || found.sharedReference || !bookingJobHoldsTime(job)) return false;
  return driverJob.journeyLeg === "return"
    ? Boolean(job.returnJourney) && (job.returnDate !== driverJob.tripDate || job.returnTime !== driverJob.tripTime)
    : job.tripDate !== driverJob.tripDate || job.tripTime !== driverJob.tripTime;
}

/**
 * The paid booking job a payment reference belongs to (the reference its driver jobs carry: its own, or its id). Jobs
 * marked paid under one reference before references were checked (review of #1246) are told apart by the journey being
 * edited, as it was before the edit; if that still matches more than one, none is returned. `sharedReference` says the
 * reference is not one job's alone.
 *
 * The Driver page's copy of a job (isDriverPageCopy: made when a driver is emailed for a job paid under a receipt number)
 * is part of that job's booking, not another booking (follow-up to #1283, 20 Dec 2026): the job was matched twice, neither
 * was moved, and the new time of a moved journey wasn't held. The job is returned, not shared, with its copies in `copies`
 * (they follow the job), when the journey being edited is the job's own or no job's (its record is behind its driver job).
 */
export async function bookingJobForReference(
  store: KVNamespace,
  reference: string,
  journey?: { leg: "outbound" | "return"; date: string; time: string },
): Promise<{ job: BookingJobRecord | null; sharedReference: boolean; copies?: BookingJobRecord[] }> {
  const ref = String(reference ?? "").trim();
  if (!ref) return { job: null, sharedReference: false };
  const holders = (await listAllBookingJobs(store)).filter((j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === ref);
  if (holders.length <= 1) return { job: holders[0] ?? null, sharedReference: false };
  const onJourney = (j: BookingJobRecord) =>
    Boolean(journey) && (journey!.leg === "return" ? Boolean(j.returnJourney) && j.returnDate === journey!.date && j.returnTime === journey!.time : j.tripDate === journey!.date && j.tripTime === journey!.time);
  const madeAt = await driverJobsMadeAt(store, ref);
  const own = holders.filter((j) => !holders.some((o) => isDriverPageCopy(j, o, ref, madeAt)));
  // The job and its copies: when the journey being edited is the job's own, or no job's at all (the job's record is behind
  // its driver job, as a lone job's may be). If it is only another job's, that job is told apart as before.
  if (own.length === 1 && (!journey || onJourney(own[0]) || !holders.some(onJourney))) return { job: own[0], sharedReference: false, copies: holders.filter((j) => j.id !== own[0].id) };
  const same = journey ? holders.filter(onJourney) : [];
  return { job: same.length === 1 ? same[0] : null, sharedReference: true };
}

/**
 * Paid booking jobs with no paid booking record, as ledger bookings, for the hourly self-check and the activation
 * backfill. Only jobs with a journey on or after `fromYmd` and on or before `toYmd`. Every job is included, also one
 * sharing its reference with another (from before references were checked): each is checked and protected, and
 * `sharedReference` keeps the backfill from releasing either one's time (review of #1246: only the first was loaded).
 *
 * Round 3: each job is loaded at the times its driver jobs show (bookingJobAsDriven), so the backfill never records a
 * record's old time and releases the time the owner will drive, and the self-check checks what he will drive. If its
 * driver jobs can't be read, its record's times are loaded `addOnly` (added to, never released). A job that is a booking
 * paid online is left to that booking's record (bookingPaidOnline), also once given a receipt number. A job cancelled in
 * full through the refund flow is left out; the reference of one marked paid again since goes in `notes.paidAgain`
 * (refundFlowState).
 */
export async function paidBookingJobsForLedger(
  store: KVNamespace,
  range: { fromYmd: string; toYmd: string },
  notes?: { paidAgain?: Set<string> },
): Promise<LedgerBookingJob[]> {
  const jobs = (await listAllBookingJobs(store)).filter(bookingJobHoldsTime);
  const byReference = new Map<string, BookingJobRecord[]>();
  for (const job of jobs) byReference.set(bookingJobLedgerReference(job), [...(byReference.get(bookingJobLedgerReference(job)) ?? []), job]);
  // The Driver page's copy of a job is part of that job's booking (independent review of #1285): it isn't loaded on its
  // own, and it doesn't make the job's reference shared, so the job is loaded at the times its driver jobs show and a
  // moved journey's old time can be let go. If the reference's driver jobs can't be read, no copy is recognised and the
  // reference is treated as shared, as before (its time is only added to).
  const copies = new Set<string>();
  for (const [reference, list] of byReference) {
    if (list.length < 2 || !reference) continue;
    const madeAt = await driverJobsMadeAt(store, reference).catch(() => new Set<string>());
    for (const j of list) if (list.some((o) => isDriverPageCopy(j, o, reference, madeAt))) copies.add(j.id);
  }
  const holders = new Map<string, number>();
  for (const job of jobs) if (!copies.has(job.id)) holders.set(bookingJobLedgerReference(job), (holders.get(bookingJobLedgerReference(job)) ?? 0) + 1);
  const out: LedgerBookingJob[] = [];
  for (const job of jobs) {
    if (copies.has(job.id)) continue;
    const days = [job.tripDate, job.returnJourney ? job.returnDate ?? "" : ""].filter(Boolean);
    if (!days.some((d) => d >= range.fromYmd && d <= range.toYmd)) continue;
    const reference = bookingJobLedgerReference(job);
    if (!reference) continue;
    if (await bookingPaidOnline(store, job).catch(() => null)) continue;
    // After a cancellation through the refund flow (refundFlowState): a job cancelled in full holds no time (no false
    // "missing", no re-hold); a job marked paid again since is noted, so the self-check leaves the old record out.
    const refundState = await refundFlowState(store, job, jobs).catch(() => null);
    if (refundState === "cancelled") continue;
    if (refundState === "paid_again") notes?.paidAgain?.add(reference);
    const sharedReference = (holders.get(reference) ?? 0) > 1;
    // A shared reference's driver jobs can't be told apart: its record's times are loaded (and only added to).
    const driven = sharedReference ? null : await bookingJobAsDriven(store, job).catch(() => null);
    out.push({ ...bookingJobLedgerBooking(driven?.job ?? job), bookingJobId: job.id, sharedReference, ...(driven || sharedReference ? {} : { addOnly: true }) });
  }
  return out;
}

// ── Concerts & Events with more than one journey ──────────────────────────────────────────────────

export type EventLedgerJourney = {
  /** The journey's booking reference: the master payment for journey 1, "<master>-J02" for the collection. */
  paymentReference: string;
  /** The checkout hold this journey was held under: journey 1 = the outbound hold, the collection = the return hold. */
  leg: "outbound" | "return";
  /** The journey as its own booking (one leg). */
  booking: PaidBookingLikeForJobs;
};

/**
 * Every journey of a multi-journey event booking holds the owner's time under its own booking reference.
 * The checkout held them as one booking (outbound + return); each hold is confirmed for its journey (one step
 * in the ledger, so the time is never released in between), then every journey is checked and anything still
 * missing is recorded (protectPaidJourneys: a journey that cannot be recorded goes on the recovery list).
 * Never refused: a clash is flagged and the owner is alerted. Harmless when repeated. Never throws.
 */
export async function protectEventJourneys(
  env: StoreEnv,
  input: { checkoutReference?: string | null; journeys: EventLedgerJourney[] },
  log: Log = defaultLog,
): Promise<{ adopted: number; recorded: number; retrying: string[]; clashes: string[] } | null> {
  if (reservationsMode(env) === "off" || !input.journeys.length || !env.BOOKING_RESERVATIONS) return null;
  const clashes: string[] = [];
  let adopted = 0;
  const checkoutReference = String(input.checkoutReference ?? "").trim();
  if (checkoutReference) {
    for (const j of input.journeys) {
      const claim = occupancyClaimsForBooking(j.booking, { reference: j.paymentReference }).find((c) => c.leg === "outbound");
      if (!claim) continue;
      try {
        const r = await confirmHoldForPayment(
          env,
          {
            idempotencyKey: `chk:${checkoutReference}:${j.leg}`,
            paymentReference: j.paymentReference,
            fallback: { idempotencyKey: `paid:${j.paymentReference}:outbound:${claim.startMs}`, kind: "booking", driver: claim.driver, vehicle: claim.vehicle, startMs: claim.startMs, endMs: claim.endMs, handover: claim.handover },
          },
          "time paid for by an event booking",
          log,
        );
        if (r?.ok) adopted++;
        else log(`event ${j.paymentReference}: hold ${j.leg} not adopted (${r?.code ?? "refused"}); recorded on its own below`);
        if (r?.ownerAlert) clashes.push(`${j.paymentReference}: paid, but the time clashes with another booking`);
      } catch (error) {
        // Recorded (or put on the recovery list) by protectPaidJourneys below.
        log(`event ${j.paymentReference}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
  await alertOwner(env, clashes);
  const checked = await protectPaidJourneys(
    env,
    input.journeys.map((j) => ({ ...j.booking, paymentReference: j.paymentReference })),
    Date.now(),
    log,
  ).catch(() => null);
  // A journey that could not be recorded goes on the recovery list with its own times and the checkout hold it was paid
  // through (review of #1246). The times keep it held if its booking isn't recorded yet (a payment under review, or the
  // booking step failed): before, recovery found no booking, told the owner and dropped it, and both journeys could be
  // sold once the checkout's holds lapsed. The hold is adopted when it is recovered (journey 1 the outward hold, the
  // collection the return hold), rather than a second entry beside it being flagged as a clash with the booking's own hold.
  const retrying = checked ? checked.retrying : input.journeys.map((j) => j.paymentReference);
  for (const j of input.journeys.filter((x) => retrying.includes(x.paymentReference))) {
    const windows = occupancyClaimsForBooking(j.booking, { reference: j.paymentReference }).map((c) => ({ startMs: c.startMs, endMs: c.endMs }));
    if (!(await markForReconcile(env, j.paymentReference, { windows, ...(checkoutReference ? { checkoutReference, checkoutLeg: j.leg } : {}) }))) {
      log(`event ${j.paymentReference}: its times could not be added to the recovery list`);
    }
  }
  return { adopted, recorded: checked?.recorded ?? 0, retrying, clashes: [...clashes, ...(checked?.clashes ?? [])] };
}
