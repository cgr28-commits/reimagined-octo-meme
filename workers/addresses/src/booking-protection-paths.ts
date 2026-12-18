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
 */
import {
  confirmHoldForPayment,
  markForReconcile,
  protectPaidJourneys,
  reconcileBookingNow,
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
 * the real drive instead of a cautious estimate. Unchanged if it cannot be measured in time. Never throws.
 */
export async function bookingJobWithRoadTime(env: ReservationsEnv, job: BookingJobRecord, log: Log = defaultLog): Promise<BookingJobRecord> {
  const measured = await withMeasuredRoadTime(env, bookingJobLedgerBooking(job), bookingJobLedgerReference(job), undefined, log).catch(() => null);
  if (!measured) return job;
  const extra: Pick<BookingJobRecord, "routeDurationMinutes" | "returnRouteDurationMinutes" | "routeDistanceKm"> = {};
  if (Number(measured.routeDurationMinutes) > 0) extra.routeDurationMinutes = Number(measured.routeDurationMinutes);
  if (Number(measured.returnRouteDurationMinutes) > 0) extra.returnRouteDurationMinutes = Number(measured.returnRouteDurationMinutes);
  if (Number(measured.routeDistanceKm) > 0) extra.routeDistanceKm = Number(measured.routeDistanceKm);
  return Object.keys(extra).length ? { ...job, ...extra } : job;
}

export type JobProtection = { ok: boolean; recorded: number; clashes: string[]; skipped?: string; error?: string };

/**
 * Puts a paid booking job's journeys in the ledger, or brings them to the job's current time (a moved journey's
 * old entry is released only once the new time is recorded and verified). Never refuses: a clash is recorded,
 * flagged and the owner is alerted, as for any paid booking. `ok: false` means the ledger could not be told:
 * under enforcement the caller then refuses the change, so the owner's time is never left unprotected. A job
 * with a paid booking record of its own (paid online) is protected by that record and skipped. Never throws.
 */
export async function protectBookingJob(env: StoreEnv, job: BookingJobRecord, opts: { nowMs?: number; log?: Log } = {}): Promise<JobProtection> {
  const log = opts.log ?? defaultLog;
  if (reservationsMode(env) === "off") return { ok: true, recorded: 0, clashes: [], skipped: "reservations off" };
  if (!bookingJobHoldsTime(job)) return { ok: true, recorded: 0, clashes: [], skipped: "not a paid booking" };
  const booking = bookingJobLedgerBooking(job);
  if (!booking.paymentReference) return { ok: true, recorded: 0, clashes: [], skipped: "no reference" };
  try {
    if (env.TRACKING_STORE && (await getPaidBookingRecord(env.TRACKING_STORE, booking.paymentReference))) {
      return { ok: true, recorded: 0, clashes: [], skipped: "protected by its paid booking record" };
    }
    const r = await reconcileBookingNow(env, booking, opts.nowMs ?? Date.now());
    await alertOwner(env, r.clashes);
    return { ok: true, recorded: r.claimed + r.restored, clashes: r.clashes };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`booking job ${booking.paymentReference}: ${message}`);
    return { ok: false, recorded: 0, clashes: [], error: message };
  }
}

/** The paid booking job a payment reference belongs to (by id, then by the reference its driver jobs carry). */
export async function bookingJobForReference(store: KVNamespace, reference: string): Promise<BookingJobRecord | null> {
  const ref = String(reference ?? "").trim();
  if (!ref) return null;
  const direct = await getBookingJob(store, ref);
  if (direct && bookingJobLedgerReference(direct) === ref) return direct;
  return (await listAllBookingJobs(store)).find((j) => bookingJobLedgerReference(j) === ref) ?? null;
}

/**
 * Paid booking jobs with no paid booking record, as ledger bookings, for the hourly self-check and the activation
 * backfill. Only jobs with a journey on or after `fromYmd` and on or before `toYmd`.
 */
export async function paidBookingJobsForLedger(store: KVNamespace, range: { fromYmd: string; toYmd: string }): Promise<LedgerBooking[]> {
  const out: LedgerBooking[] = [];
  const seen = new Set<string>();
  for (const job of await listAllBookingJobs(store)) {
    if (!bookingJobHoldsTime(job)) continue;
    const days = [job.tripDate, job.returnJourney ? job.returnDate ?? "" : ""].filter(Boolean);
    if (!days.some((d) => d >= range.fromYmd && d <= range.toYmd)) continue;
    const booking = bookingJobLedgerBooking(job);
    if (!booking.paymentReference || seen.has(booking.paymentReference)) continue;
    seen.add(booking.paymentReference);
    if (await getPaidBookingRecord(store, booking.paymentReference).catch(() => null)) continue;
    out.push(booking);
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
  // Journey 1 retried by the recovery pass adopts the checkout's outward hold (not a second entry beside it).
  const first = input.journeys.find((j) => j.leg === "outbound");
  if (checkoutReference && first && checked?.retrying.includes(first.paymentReference)) {
    await markForReconcile(env, first.paymentReference, { checkoutReference });
  }
  return { adopted, recorded: checked?.recorded ?? 0, retrying: checked?.retrying ?? [], clashes: [...clashes, ...(checked?.clashes ?? [])] };
}
