/**
 * Cloudflare wiring for the Smart Journey self-check (see smart-journey-self-check.ts).
 * Off unless SMART_JOURNEY_SELF_CHECK = "1". Read-only: it lists bookings, tracking jobs and the
 * reservation ledger, and emails the owner. It never writes to a booking or to the ledger.
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference } from "./tracking-store";
import { listReservationsForMonitoring, manualClaimWindow, readDiscountStop, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { manualCommitments } from "./reservations-activation-handlers";
import { paidBookingJobsForLedger } from "./booking-protection-paths";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { createOwnerDriverCheck, identityOfTrackingJob } from "./owner-driver-identity";
import { offersAllowedHere, offersLive, offersSwitch, type SjOffersEnv } from "./smart-journey-offers";
import { readCorridorPilot } from "./smart-journey-pilot";
import { corridorPilotLive } from "../shared/smart-journey-corridor";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import {
  bookingInactive,
  lastSelfCheckReport,
  runSmartJourneySelfCheck,
  selfCheckHeartbeat,
  SELF_CHECK_HEARTBEAT_PATHS,
  SELF_CHECK_OWNER_PATHS,
  type SelfCheckBooking,
  type SelfCheckInputs,
} from "./smart-journey-self-check";

export type SelfCheckEnv = DriverAuthEnv &
  ReservationsEnv &
  SjOffersEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    SMART_JOURNEY_SELF_CHECK?: string;
    /** The mode the owner has approved; anything else is reported. Default "shadow" (watch-only). */
    SMART_JOURNEY_EXPECTED_MODE?: string;
    /** "1" once the owner has approved customer fares; otherwise fares being on is reported. */
    SMART_JOURNEY_EXPECTED_OFFERS?: string;
    BOOKING_NOTIFICATION_EMAIL?: string;
    BOOKING_TO_EMAIL?: string;
  };

/** The hourly trigger in wrangler.toml; the self-check runs on it. */
export const SELF_CHECK_CRON = "30 * * * *";

export function selfCheckEnabled(env: SelfCheckEnv): boolean {
  return String(env.SMART_JOURNEY_SELF_CHECK ?? "").trim() === "1" && Boolean(env.TRACKING_STORE);
}

async function loadInputs(env: SelfCheckEnv, nowMs: number): Promise<Omit<SelfCheckInputs, "nowMs">> {
  const store = env.TRACKING_STORE!;
  if (!env.BOOKING_RESERVATIONS) throw new Error("reservation ledger not configured");
  const [bookings, switchState, listed] = await Promise.all([
    listUpcomingPaidBookings(store, { pastDays: 1, futureDays: 180, limit: 250 }),
    offersSwitch(store),
    listReservationsForMonitoring(env, nowMs - 2 * 86_400_000, nowMs + 182 * 86_400_000),
  ]);
  const acceptedDrivers = new Map<string, string>();
  // A job the owner accepts through his own driver profile is still his (18 Dec 2026): expected on the owner.
  // If that can't be worked out, it is expected on the owner too, as the ledger does.
  const ownersOwn = createOwnerDriverCheck(store);
  const isOwner = (j: Parameters<typeof identityOfTrackingJob>[0]) => ownersOwn(identityOfTrackingJob(j)).catch(() => true);
  for (const b of bookings as unknown as SelfCheckBooking[]) {
    if (!b?.paymentReference || bookingInactive(b)) continue;
    const days = [String((b as { tripDate?: string }).tripDate ?? ""), String((b as { returnDate?: string }).returnDate ?? "")].filter(Boolean);
    const jobs = await findTrackingJobsByPaymentReference(store, b.paymentReference, days.length ? days : undefined).catch(() => []);
    for (const j of jobs) {
      if (j.assignmentStatus === "accepted" && j.assignedDriverName?.trim() && !(await isOwner(j)))
        acceptedDrivers.set(`${b.paymentReference}:${j.journeyLeg === "return" ? "return" : "outbound"}`, j.assignedDriverName.trim());
    }
  }
  // Jobs the owner marked paid in Booking jobs have no paid booking record. Their time is in the ledger under the
  // job's own reference (booking-protection-paths.ts), so they are checked like any booking rather than their
  // entries being reported as reservations for an unknown payment. Their entries stay on the owner whoever drives
  // them (driver changes are not followed for these jobs), so no accepted driver is looked up for them.
  const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(nowMs + offset * 86_400_000));
  const paidAgain = new Set<string>();
  const paidJobs = await paidBookingJobsForLedger(store, { fromYmd: day(-1), toYmd: day(180) }, { paidAgain }).catch(() => {
    paidAgain.clear();
    return [];
  });
  // What customers can really get, for the summary's wording only: every switch on, and no emergency stop.
  const live = await Promise.all([offersLive(env as never), readCorridorPilot(store), readDiscountStop(env)])
    .then(([switches, pilot, stop]) => switches && corridorPilotLive(pilot) && stop !== null && !stop.stopped)
    .catch(() => null);
  const manual: NonNullable<SelfCheckInputs["manual"]> = [];
  for (const c of await manualCommitments(store, new Date(nowMs)).catch(() => [])) {
    const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
    if (!startMs) continue;
    const w = manualClaimWindow(c, startMs);
    manual.push({ id: c.id, kind: c.kind, startMs, fromMs: w.fromMs, endMs: w.endMs, journeyMinutes: w.journeyMinutes, durationSource: w.durationSource });
  }
  return {
    manual,
    mode: reservationsMode(env),
    expectedMode: String(env.SMART_JOURNEY_EXPECTED_MODE ?? "").trim() || "shadow",
    offers: { enabled: Boolean(switchState.enabled), allowed: offersAllowedHere(env), ...(live === null ? {} : { live }) },
    offersExpected: String(env.SMART_JOURNEY_EXPECTED_OFFERS ?? "").trim() === "1",
    bookings: [...withoutRecordsPaidAgain(bookings as unknown as SelfCheckBooking[], paidAgain), ...(paidJobs as SelfCheckBooking[])],
    ledger: listed.reservations as never,
    acceptedDrivers,
  };
}

/**
 * A cancelled or refunded paid record is left out when the Booking job on its reference was marked paid after the record
 * was last cancelled or refunded (follow-up to #1246, 20 Dec 2026; booking-protection-paths.ts, refundFlowState): the time
 * held under that reference is the job's, which is checked as any paid booking. Otherwise "cancelled, but its time is
 * still reserved" was a false alert that invited letting real paid time go. Every other cancelled record is checked as
 * before, so a cancelled booking's time that is really still held is still reported.
 */
function withoutRecordsPaidAgain(records: SelfCheckBooking[], paidAgain: Set<string>): SelfCheckBooking[] {
  return records.filter((r) => !(r?.paymentReference && paidAgain.has(r.paymentReference) && bookingInactive(r)));
}

/** What the check reads, exactly as the hourly run loads it (tests only). */
export const selfCheckInputsForTests = loadInputs;

/** Called from the Worker's scheduled handler on the hourly trigger. Never throws. */
export async function scheduledSmartJourneySelfCheck(env: SelfCheckEnv, now: Date): Promise<void> {
  if (!selfCheckEnabled(env)) return;
  try {
    const to = env.BOOKING_NOTIFICATION_EMAIL?.trim() || env.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX;
    await runSmartJourneySelfCheck({
      store: env.TRACKING_STORE!,
      now: () => now,
      load: (nowMs) => loadInputs(env, nowMs),
      emailOwner: async (subject, body) => {
        const r = await trySendOwnerOperationalEmail(env, { to, subject, body });
        if (r && typeof r === "object" && "ok" in r && (r as { ok: boolean }).ok === false) throw new Error("email not sent");
        return r;
      },
    });
  } catch (error) {
    console.error("Smart Journey self-check failed", error instanceof Error ? error.message : error);
  }
}

/**
 * GET /health/smart-journey-monitor  public: last run times and status only (for the GitHub watchdog).
 * GET /owner/smart-journey/self-check  owner key: the last full report.
 */
export async function handleSelfCheckRoutes(request: Request, env: SelfCheckEnv, pathname: string): Promise<{ status: number; body: unknown } | null> {
  if (SELF_CHECK_HEARTBEAT_PATHS.has(pathname)) {
    if (request.method !== "GET") return { status: 405, body: { error: "Method not allowed" } };
    if (!selfCheckEnabled(env)) return { status: 200, body: { status: "disabled" } };
    return selfCheckHeartbeat(env.TRACKING_STORE);
  }
  if (SELF_CHECK_OWNER_PATHS.has(pathname)) {
    if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
    if (request.method !== "GET") return { status: 405, body: { error: "Method not allowed" } };
    return { status: 200, body: { enabled: selfCheckEnabled(env), report: await lastSelfCheckReport(env.TRACKING_STORE) } };
  }
  return null;
}
