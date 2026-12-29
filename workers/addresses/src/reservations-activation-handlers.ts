/**
 * Smart Journey Stage 2c: owner-only activation of the shared reservations and the emergency switch.
 *
 *   GET  /owner/reservations/activation          mode, last manual-journey sync, offers switch
 *   POST /owner/reservations/activation          { dryRun: true }  count what would be put in the ledger
 *                                                { dryRun: false } put upcoming confirmed bookings, open
 *                                                payment pages and manual journeys in the ledger
 *   GET  /owner/smart-journey/offers             the emergency switch for Smart Journey offers
 *   POST /owner/smart-journey/offers             { enabled: boolean }
 *
 * Whether reservations are enforced at all is a server setting (BOOKING_RESERVATIONS_MODE), never
 * this endpoint: production stays off until the owner approves activation.
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { bookingInactive } from "./smart-journey-self-check";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { listRecentPendingCheckouts } from "./pending-checkout-store";
import { backfillReservations, readManualJourneys, reservationsMode, syncManualJourneys, MANUAL_SYNC_KEY, type ReservationsEnv } from "./booking-reservations-wiring";
import { offersAllowedHere, offersSwitch, setOffersSwitch, type SjOffersEnv } from "./smart-journey-offers";
import { expandManualJourneys, addDays, type SjManualJourney } from "../shared/smart-journey-records";
import { SJ_JOURNEYS_KEY } from "./smart-journey-handlers";
import { paidBookingJobsForLedger, storedBookingJob } from "./booking-protection-paths";

export const ACTIVATION_PATHS = new Set(["/owner/reservations/activation", "/api/owner/reservations/activation"]);
/**
 * POST /owner/reservations/repair-cancelled  owner key. Cancelled bookings that still hold time (the same repair the
 * hourly pass runs, 20 Dec 2026). A dry run unless { "dryRun": false } is sent; then only those bookings' own time is
 * let go. Shows reference tails only.
 */
export const REPAIR_CANCELLED_PATHS = new Set(["/owner/reservations/repair-cancelled", "/api/owner/reservations/repair-cancelled"]);
export async function handleRepairCancelled(request: Request, env: Env): Promise<Result> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  if (!env.TRACKING_STORE || !env.BOOKING_RESERVATIONS) return { status: 503, body: { error: "Reservations are not configured" } };
  const mode = reservationsMode(env);
  if (mode === "off") return { status: 409, body: { error: "Reservations are switched off on this server.", mode } };
  const body = (await request.json().catch(() => ({}))) as { dryRun?: unknown };
  const dryRun = body.dryRun !== false;
  const { repairCancelledBookingTime } = await import("./booking-protection-paths");
  const r = await repairCancelledBookingTime(env as never, Date.now(), undefined, { dryRun });
  return { status: 200, body: { mode, dryRun, checked: r.checked, cancelledStillHeld: r.found, released: r.released } };
}

export const OFFERS_SWITCH_PATHS = new Set(["/owner/smart-journey/offers", "/api/owner/smart-journey/offers"]);

type Env = DriverAuthEnv & ReservationsEnv & SjOffersEnv & { TRACKING_STORE?: KVNamespace };
type Result = { status: number; body: unknown };

const londonToday = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);

/** Every manual journey occurrence over the sync window, as diary commitments. */
export async function manualCommitments(store: KVNamespace, now: Date) {
  const doc = (await store.get(SJ_JOURNEYS_KEY, "json").catch(() => null)) as { items?: SjManualJourney[] } | null;
  const today = londonToday(now);
  return expandManualJourneys(doc?.items ?? [], addDays(today, -1), addDays(today, 61));
}

/**
 * The owner's journeys from the reservation ledger (strongly consistent) with their version, for a sync that an
 * older one can never undo. Null version: the ledger could not be read, so the caller does not sync from a copy.
 */
export async function manualJourneysNow(env: Env, now: Date): Promise<{ commitments: ReturnType<typeof expandManualJourneys>; version: number } | null> {
  const doc = await readManualJourneys(env as never);
  if (!doc.fromLedger && env.BOOKING_RESERVATIONS) return null;
  const today = londonToday(now);
  return { commitments: expandManualJourneys(doc.items, addDays(today, -1), addDays(today, 61)), version: doc.version };
}

export async function handleReservationsActivation(request: Request, env: Env, deps: { now?: () => Date } = {}): Promise<Result> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (!env.TRACKING_STORE) return { status: 503, body: { error: "Storage is not configured" } };
  const now = (deps.now ?? (() => new Date()))();
  const mode = reservationsMode(env);
  if (request.method === "GET") {
    const sync = (await env.TRACKING_STORE.get(MANUAL_SYNC_KEY, "json").catch(() => null)) as { keys?: string[]; syncedAt?: string } | null;
    return { status: 200, body: { mode, manualJourneysProtected: sync?.keys?.length ?? 0, lastSyncedAt: sync?.syncedAt ?? null } };
  }
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const body = (await request.json().catch(() => ({}))) as { dryRun?: unknown };
  const dryRun = body.dryRun !== false;
  if (!dryRun && mode === "off") return { status: 409, body: { error: "Reservations are switched off on this server.", mode } };
  const [paidRecords, pending] = await Promise.all([
    // Only bookings that still hold time count towards the 250 (cancelled ones once pushed later bookings out).
    listUpcomingPaidBookings(env.TRACKING_STORE, { pastDays: 1, futureDays: 180, limit: 250, keep: (b) => !(b as unknown as { isRefundTest?: boolean }).isRefundTest && !bookingInactive(b as never) }),
    listRecentPendingCheckouts(env.TRACKING_STORE, { limit: 200 }),
  ]);
  // Jobs the owner marked paid in Booking jobs (no paid booking record) are put in the ledger too, under the
  // job's own reference, like any upcoming booking (booking protection, 19 Dec 2026).
  const day = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now.getTime() + offset * 86_400_000));
  const paid = [...paidRecords, ...(await paidBookingJobsForLedger(env.TRACKING_STORE, { fromYmd: day(-1), toYmd: day(400) }).catch(() => []))];
  // A job is read back from Booking jobs before any old entry of it is released (review of #1246: it has no paid
  // booking record, so nothing of it was ever released).
  const store = env.TRACKING_STORE;
  const report = await backfillReservations(env, {
    dryRun,
    nowMs: now.getTime(),
    paid: paid as never,
    pending: pending as never,
    stored: (b) => storedBookingJob(store, b as never) as never,
  });
  // The owner's journeys come from the ledger with their version (#1231), so an older sync can never undo a newer one.
  const journeys = dryRun ? null : await manualJourneysNow(env, now);
  const manual = dryRun ? null : journeys ? await syncManualJourneys(env, journeys.commitments, now.getTime(), undefined, journeys.version) : { claimed: 0, released: 0, clashes: [], notSynced: "the owner's journeys could not be read from the ledger; nothing was changed" };
  return { status: 200, body: { ...report, manualJourneys: manual } };
}

export async function handleOffersSwitch(request: Request, env: Env, deps: { now?: () => Date } = {}): Promise<Result> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (!env.TRACKING_STORE) return { status: 503, body: { error: "Storage is not configured" } };
  const allowed = offersAllowedHere(env);
  if (request.method === "GET") return { status: 200, body: { ...(await offersSwitch(env.TRACKING_STORE)), allowedOnThisServer: allowed } };
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const body = (await request.json().catch(() => ({}))) as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return { status: 422, body: { errors: ["Say on or off."] } };
  // Turning offers off is always allowed (the emergency switch). Turning them on needs this server to allow them.
  if (body.enabled && !allowed) return { status: 409, body: { error: "Smart Journey offers are not switched on for customers on this server yet.", allowedOnThisServer: false } };
  const saved = await setOffersSwitch(env.TRACKING_STORE, body.enabled, (deps.now ?? (() => new Date()))());
  return { status: 200, body: { ...saved, allowedOnThisServer: allowed } };
}

/** Daily roll-forward of the manual-journey claims (at most every 12 hours). Never throws. */
export async function scheduledManualJourneySync(env: Env, now: Date): Promise<void> {
  try {
    if (reservationsMode(env) === "off" || !env.TRACKING_STORE) return;
    const sync = (await env.TRACKING_STORE.get(MANUAL_SYNC_KEY, "json").catch(() => null)) as { syncedAt?: string } | null;
    if (sync?.syncedAt && now.getTime() - Date.parse(sync.syncedAt) < 12 * 3_600_000) return;
    const journeys = await manualJourneysNow(env, now);
    if (!journeys) return; // never sync from a copy that could be out of date
    await syncManualJourneys(env, journeys.commitments, now.getTime(), undefined, journeys.version);
  } catch (error) {
    console.warn(`[reservations] manual sync: ${error instanceof Error ? error.message : error}`);
  }
}
