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
 */
import {
  bookingChanged,
  confirmHoldForPayment,
  confirmPaid,
  holdBookingChange,
  markForReconcile,
  protectPaidJourneys,
  reconcileBookingNow,
  releaseEntriesOfPayment,
  reservationsMode,
  withMeasuredRoadTime,
  type ReservationsEnv,
} from "./booking-reservations-wiring";
import { getBookingJob, listAllBookingJobs } from "./booking-job-store";
import { getPaidBookingRecord } from "./paid-booking-store";
import { notifyOwnerPush } from "./owner-push";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import type { BookingJobRecord } from "../shared/booking-job";
import type { PaidBookingLikeForJobs } from "../shared/smart-conflict";

type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.warn(`[reservations] ${m}`);
type StoreEnv = ReservationsEnv & { TRACKING_STORE?: KVNamespace };

export type LedgerBooking = PaidBookingLikeForJobs & { paymentReference: string; checkoutReference?: string };

/** One push for clashes found here: the same notice the rest of the ledger sends. Never throws. */
async function alertOwner(env: ReservationsEnv, lines: string[]): Promise<void> {
  if (!lines.length) return;
  await notifyOwnerPush(env as never, {
    category: "bookings",
    title: "Check this booking's time",
    body: lines.join("; ").slice(0, 140),
    url: "/owner/?ui=mobile#bookings",
  }).catch(() => undefined);
}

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

/** A booking job as the self-check and the backfill load it: which job it is, and whether its reference is its own. */
export type LedgerBookingJob = LedgerBooking & { bookingJobId: string; sharedReference: boolean };

/**
 * Reads a booking job back as the ledger sees it, for reconcileBooking's `stored` (review of #1246): the job as it is
 * saved now, under the same reference, if it still holds time. A reference shared with another job never reads back,
 * so nothing of either job is released (its time is only added to). Undefined for a booking that is not a booking job.
 */
export function storedBookingJob(store: KVNamespace, b: { paymentReference: string; bookingJobId?: string; sharedReference?: boolean }): (() => Promise<LedgerBooking | null>) | undefined {
  const id = String(b.bookingJobId ?? "").trim();
  if (!id) return undefined;
  return async () => {
    if (b.sharedReference) return null;
    const job = await getBookingJob(store, id);
    return bookingJobHoldsTime(job) && bookingJobLedgerReference(job) === b.paymentReference ? bookingJobLedgerBooking(job) : null;
  };
}

/**
 * Puts a paid booking job's journeys in the ledger, or brings them to the job's current time (a moved journey's
 * old entry is released only once the new time is recorded and verified, and only while the job as saved still needs
 * what was recorded). Never refuses: a clash is recorded, flagged and the owner is alerted, as for any paid booking.
 * Time held beyond what the job needs is reported (`reductions`, logged), never cut: that needs the owner's approval.
 * `ok: false` means the ledger could not be told: under enforcement the caller then refuses the change, so the owner's
 * time is never left unprotected. A job with a paid booking record of its own (paid online) is protected by that record
 * and skipped. Never throws.
 */
export async function protectBookingJob(env: StoreEnv, job: BookingJobRecord, opts: { nowMs?: number; log?: Log; sharedReference?: boolean } = {}): Promise<JobProtection> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off") return { ok: true, recorded: 0, clashes: [], skipped: "reservations off" };
  if (!bookingJobHoldsTime(job)) return { ok: true, recorded: 0, clashes: [], skipped: "not a paid booking" };
  const booking = bookingJobLedgerBooking(job);
  if (!booking.paymentReference) return { ok: true, recorded: 0, clashes: [], skipped: "no reference" };
  try {
    if (env.TRACKING_STORE && (await getPaidBookingRecord(env.TRACKING_STORE, booking.paymentReference))) {
      return { ok: true, recorded: 0, clashes: [], skipped: "protected by its paid booking record" };
    }
    const stored = env.TRACKING_STORE ? storedBookingJob(env.TRACKING_STORE, { paymentReference: booking.paymentReference, bookingJobId: job.id, sharedReference: opts.sharedReference }) : undefined;
    const r = await reconcileBookingNow(env, booking, opts.nowMs ?? Date.now(), stored ? { stored } : {});
    for (const line of r.reductions) log(`booking job: ${line}`);
    await alertOwner(env, r.clashes);
    return { ok: true, recorded: r.claimed + r.restored, clashes: r.clashes, ...(r.reductions.length ? { reductions: r.reductions } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`booking job ${booking.paymentReference}: ${message}`);
    return { ok: false, recorded: 0, clashes: [], error: message };
  }
}

/**
 * An owner's change to a paid booking job, step 1 of 2 (review of #1246): an edit on the Driver page, or the job marked
 * paid again under a new reference. Its new time is held BEFORE the change is saved (holdBookingChange: the job's own
 * entries never count against it). `ok: false` means the ledger could not be told: under enforcement the caller refuses
 * the change, so nothing is saved. A reference shared with another job (from before references were checked) can't be
 * moved safely, so the new time is only added (protectBookingJob) and step 2 leaves it. Never throws.
 */
export async function holdBookingJobChange(env: StoreEnv, before: BookingJobRecord, after: BookingJobRecord, opts: { sharedReference?: boolean; log?: Log } = {}): Promise<JobProtection> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off") return { ok: true, recorded: 0, clashes: [], skipped: "reservations off" };
  if (!bookingJobHoldsTime(after)) return { ok: true, recorded: 0, clashes: [], skipped: "not a paid booking" };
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
 * list, which holds the new time. Never throws.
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
    await releaseEntriesOfPayment(env, previous.paymentReference, "job marked paid under a new reference", log);
    const s = await confirmPaid(env, { booking: current, checkoutReference: "", paymentReference: current.paymentReference }, log);
    await alertOwner(env, s.conflicts);
  } catch (error) {
    log(`booking job ${current.paymentReference}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * The paid booking job a payment reference belongs to (the reference its driver jobs carry: its own, or its id). Jobs
 * marked paid under one reference before references were checked (review of #1246) are told apart by the journey being
 * edited, as it was before the edit; if that still matches more than one, none is returned. `sharedReference` says the
 * reference is not one job's alone.
 */
export async function bookingJobForReference(
  store: KVNamespace,
  reference: string,
  journey?: { leg: "outbound" | "return"; date: string; time: string },
): Promise<{ job: BookingJobRecord | null; sharedReference: boolean }> {
  const ref = String(reference ?? "").trim();
  if (!ref) return { job: null, sharedReference: false };
  const holders = (await listAllBookingJobs(store)).filter((j) => bookingJobHoldsTime(j) && bookingJobLedgerReference(j) === ref);
  if (holders.length <= 1) return { job: holders[0] ?? null, sharedReference: false };
  const same = journey
    ? holders.filter((j) => (journey.leg === "return" ? j.returnJourney && j.returnDate === journey.date && j.returnTime === journey.time : j.tripDate === journey.date && j.tripTime === journey.time))
    : [];
  return { job: same.length === 1 ? same[0] : null, sharedReference: true };
}

/**
 * Paid booking jobs with no paid booking record, as ledger bookings, for the hourly self-check and the activation
 * backfill. Only jobs with a journey on or after `fromYmd` and on or before `toYmd`. Every job is included, also one
 * sharing its reference with another (from before references were checked): each is checked and protected, and
 * `sharedReference` keeps the backfill from releasing either one's time (review of #1246: only the first was loaded).
 */
export async function paidBookingJobsForLedger(store: KVNamespace, range: { fromYmd: string; toYmd: string }): Promise<LedgerBookingJob[]> {
  const jobs = (await listAllBookingJobs(store)).filter(bookingJobHoldsTime);
  const holders = new Map<string, number>();
  for (const job of jobs) holders.set(bookingJobLedgerReference(job), (holders.get(bookingJobLedgerReference(job)) ?? 0) + 1);
  const out: LedgerBookingJob[] = [];
  for (const job of jobs) {
    const days = [job.tripDate, job.returnJourney ? job.returnDate ?? "" : ""].filter(Boolean);
    if (!days.some((d) => d >= range.fromYmd && d <= range.toYmd)) continue;
    const booking = bookingJobLedgerBooking(job);
    if (!booking.paymentReference) continue;
    if (await getPaidBookingRecord(store, booking.paymentReference).catch(() => null)) continue;
    out.push({ ...booking, bookingJobId: job.id, sharedReference: (holders.get(booking.paymentReference) ?? 0) > 1 });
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
            fallback: { idempotencyKey: `paid:${j.paymentReference}:outbound:${claim.startMs}`, kind: "booking", driver: claim.driver, vehicle: claim.vehicle, startMs: claim.startMs, endMs: claim.endMs },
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
