/**
 * Cloudflare wiring for the Smart Journey self-check (see smart-journey-self-check.ts).
 * Off unless SMART_JOURNEY_SELF_CHECK = "1". Read-only: it lists bookings, tracking jobs and the
 * reservation ledger, and emails the owner. It never writes to a booking or to the ledger.
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference } from "./tracking-store";
import { listReservationsForMonitoring, manualClaimWindow, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { manualCommitments } from "./reservations-activation-handlers";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { offersAllowedHere, offersSwitch, type SjOffersEnv } from "./smart-journey-offers";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { QUOTE_LEADS_LAST_AT_KEY } from "./quote-stats";
import { lastSmartShadowAt } from "./smart-ops-store";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import {
  bookingInactive,
  lastSelfCheckReport,
  runSmartJourneySelfCheck,
  selfCheckHeartbeat,
  SELF_CHECK_HEARTBEAT_PATHS,
  SELF_CHECK_OWNER_PATHS,
  SELF_CHECK_QUOTES_SINCE_KEY,
  type SelfCheckBooking,
  type SelfCheckInputs,
} from "./smart-journey-self-check";

export type SelfCheckEnv = DriverAuthEnv &
  ReservationsEnv &
  SjOffersEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    BOOKING_COUNTER?: KVNamespace;
    SMART_JOURNEY_SELF_CHECK?: string;
    /** The mode the owner has approved; anything else is reported. Default "shadow" (watch-only). */
    SMART_JOURNEY_EXPECTED_MODE?: string;
    BOOKING_NOTIFICATION_EMAIL?: string;
    BOOKING_TO_EMAIL?: string;
  };

/** The hourly trigger in wrangler.toml; the self-check runs on it. */
export const SELF_CHECK_CRON = "30 * * * *";

export function selfCheckEnabled(env: SelfCheckEnv): boolean {
  return String(env.SMART_JOURNEY_SELF_CHECK ?? "").trim() === "1" && Boolean(env.TRACKING_STORE);
}

/** Never stops the booking checks: if it can't be read this hour, it is left out and logged. */
async function loadQuoteMonitoring(env: SelfCheckEnv, nowMs: number): Promise<SelfCheckInputs["quoteMonitoring"]> {
  try {
    const store = env.TRACKING_STORE!;
    if (!env.BOOKING_COUNTER) return undefined;
    let watchedSince = await store.get(SELF_CHECK_QUOTES_SINCE_KEY);
    if (!watchedSince) {
      watchedSince = new Date(nowMs).toISOString();
      await store.put(SELF_CHECK_QUOTES_SINCE_KEY, watchedSince);
    }
    const [lastQuoteAt, lastRecordAt] = await Promise.all([env.BOOKING_COUNTER.get(QUOTE_LEADS_LAST_AT_KEY), lastSmartShadowAt(store)]);
    return { lastQuoteAt, lastRecordAt, watchedSince };
  } catch (error) {
    console.warn(JSON.stringify({ event: "quote_monitoring_check_failed", error: error instanceof Error ? error.name : "unknown" }));
    return undefined;
  }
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
  for (const b of bookings as unknown as SelfCheckBooking[]) {
    if (!b?.paymentReference || bookingInactive(b)) continue;
    const days = [String((b as { tripDate?: string }).tripDate ?? ""), String((b as { returnDate?: string }).returnDate ?? "")].filter(Boolean);
    const jobs = await findTrackingJobsByPaymentReference(store, b.paymentReference, days.length ? days : undefined).catch(() => []);
    for (const j of jobs) {
      if (j.assignmentStatus === "accepted" && j.assignedDriverName?.trim())
        acceptedDrivers.set(`${b.paymentReference}:${j.journeyLeg === "return" ? "return" : "outbound"}`, j.assignedDriverName.trim());
    }
  }
  const manual: NonNullable<SelfCheckInputs["manual"]> = [];
  for (const c of await manualCommitments(store, new Date(nowMs)).catch(() => [])) {
    const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
    if (!startMs) continue;
    const w = manualClaimWindow(c, startMs);
    manual.push({ id: c.id, kind: c.kind, startMs, fromMs: w.fromMs, endMs: w.endMs, journeyMinutes: w.journeyMinutes, durationSource: w.durationSource });
  }
  return {
    manual,
    quoteMonitoring: await loadQuoteMonitoring(env, nowMs),
    mode: reservationsMode(env),
    expectedMode: String(env.SMART_JOURNEY_EXPECTED_MODE ?? "").trim() || "shadow",
    offers: { enabled: Boolean(switchState.enabled), allowed: offersAllowedHere(env) },
    bookings: bookings as unknown as SelfCheckBooking[],
    ledger: listed.reservations as never,
    acceptedDrivers,
  };
}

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
