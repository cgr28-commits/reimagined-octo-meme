/**
 * Apply owner-approved journey-time corrections (owner decision, 17 Dec 2026).
 *
 * The read-only preview (GET /owner/smart-journey/durations) shows bookings whose reservation uses an
 * estimate or a fixed allowance. This route stores the measured road time on the bookings the owner
 * names, and nothing else:
 *
 *   POST /owner/smart-journey/durations/apply   (owner key)
 *   { "corrections": [{ "ref": "<last 8 of payment ref>", "expectMinutes": 23 }], "apply": true }
 *
 * - Without "apply": true it is a dry run (nothing written).
 * - Only one-way, upcoming, active bookings with NO stored road time. A booking that already has one is
 *   left alone.
 * - The road is measured again now. If today's measurement differs from the approved figure by more
 *   than 3 minutes, the booking is refused (the owner approved a specific number).
 * - The only fields written are `routeDurationMinutes` and a `durationCorrection` audit note. Price,
 *   customer details, pickup date/time, addresses and payment fields are checked to be unchanged
 *   before saving. No email, WhatsApp, calendar or payment action runs.
 * - The reservation is then re-synced through the normal booking-change path (`bookingChanged`).
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { getPaidBookingRecord, listUpcomingPaidBookings, savePaidBookingRecord } from "./paid-booking-store";
import { bookingChanged, listReservationsForMonitoring, type ReservationsEnv } from "./booking-reservations-wiring";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { routeFieldsForUnmeasuredBooking, type Measure } from "./route-remeasure";
import { resolveWorkerTripRouteMetricsForPayment } from "./resolve-route-metrics";
import { bookingInactive } from "./smart-journey-self-check";

type Env = DriverAuthEnv & ReservationsEnv & { TRACKING_STORE?: KVNamespace; GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };

export const DURATION_APPLY_PATHS = new Set(["/owner/smart-journey/durations/apply", "/api/owner/smart-journey/durations/apply"]);

/** The only fields this route may change on a booking record. */
export const DURATION_APPLY_FIELDS = new Set(["routeDurationMinutes", "durationCorrection"]);
const TOLERANCE_MINUTES = 3;

type Rec = Record<string, unknown> & { paymentReference: string };
type Row = {
  ref: string;
  outcome: "would_apply" | "applied" | "already_stored" | "refused";
  reason?: string;
  measuredMinutes?: number | null;
  expectMinutes?: number;
  windowBefore?: string[];
  windowAfter?: string[];
  ledgerAfter?: string[];
  released?: number;
  clashes?: number;
};

const fmt = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const windows = (b: Rec) => occupancyClaimsForBooking(b as never, { reference: b.paymentReference }).map((c) => `${fmt(c.startMs)}–${fmt(c.endMs)}`);

/** Keys whose values differ between two records (shallow, JSON-compared). */
export function changedKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

export async function handleJourneyDurationApply(
  request: Request,
  env: Env,
  deps: { now?: () => Date; measureRoute?: Measure } = {},
): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const store = env.TRACKING_STORE;
  if (!store) return { status: 503, body: { error: "Storage is not configured" } };
  const body = (await request.json().catch(() => null)) as { corrections?: Array<{ ref?: unknown; expectMinutes?: unknown }>; apply?: unknown } | null;
  const list = Array.isArray(body?.corrections) ? body!.corrections! : [];
  if (!list.length || list.length > 5) return { status: 400, body: { error: "Name 1 to 5 bookings." } };
  const parsed = list.map((c) => ({ ref: String(c?.ref ?? "").trim(), expect: Number(c?.expectMinutes) }));
  if (parsed.some((c) => !/^[A-Za-z0-9_-]{8}$/.test(c.ref) || !Number.isInteger(c.expect) || c.expect < 5 || c.expect > 600)) {
    return { status: 400, body: { error: "Each correction needs the last 8 characters of the payment reference and the approved minutes (5–600)." } };
  }
  const apply = body?.apply === true;
  const now = (deps.now ?? (() => new Date()))();
  const measure = deps.measureRoute ?? resolveWorkerTripRouteMetricsForPayment;

  const upcoming = (await listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 200, limit: 250 })) as unknown as Rec[];
  const rows: Row[] = [];
  for (const c of parsed) {
    const row: Row = { ref: c.ref, outcome: "refused", expectMinutes: c.expect };
    rows.push(row);
    const matches = upcoming.filter((b) => typeof b?.paymentReference === "string" && b.paymentReference.endsWith(c.ref));
    if (matches.length !== 1) {
      row.reason = matches.length ? "ambiguous_reference" : "not_found";
      continue;
    }
    const current = (await getPaidBookingRecord(store, matches[0].paymentReference)) as unknown as Rec | null;
    if (!current) {
      row.reason = "not_found";
      continue;
    }
    if (current.isRefundTest || bookingInactive(current as never)) {
      row.reason = "inactive_booking";
      continue;
    }
    if (current.returnJourney) {
      row.reason = "return_journeys_not_supported";
      continue;
    }
    if (Number(current.routeDurationMinutes) > 0) {
      row.outcome = "already_stored";
      row.measuredMinutes = Math.round(Number(current.routeDurationMinutes));
      continue;
    }
    const claims = occupancyClaimsForBooking(current as never, { reference: current.paymentReference });
    if (!claims.some((x) => x.endMs > now.getTime())) {
      row.reason = "journey_in_the_past";
      continue;
    }
    const fields = (await routeFieldsForUnmeasuredBooking(env, current as never, measure).catch(() => ({}))) as { routeDurationMinutes?: number | null };
    const measured = Number(fields.routeDurationMinutes) > 0 ? Math.round(Number(fields.routeDurationMinutes)) : null;
    row.measuredMinutes = measured;
    if (measured === null) {
      row.reason = "could_not_measure";
      continue;
    }
    if (Math.abs(measured - c.expect) > TOLERANCE_MINUTES) {
      row.reason = "measurement_differs_from_approval";
      continue;
    }
    const next: Rec = {
      ...current,
      routeDurationMinutes: measured,
      durationCorrection: { at: now.toISOString(), minutes: measured, approvedMinutes: c.expect, previous: "estimate", by: "owner" },
    };
    const changed = changedKeys(current, next);
    if (changed.some((k) => !DURATION_APPLY_FIELDS.has(k))) {
      row.reason = "unexpected_field_change";
      continue;
    }
    row.windowBefore = windows(current);
    row.windowAfter = windows(next);
    if (!apply) {
      row.outcome = "would_apply";
      continue;
    }
    await savePaidBookingRecord(store, next as never);
    const summary = await bookingChanged(env as unknown as ReservationsEnv, current as never, next as never).catch(() => null);
    row.released = summary?.released ?? 0;
    row.clashes = summary?.clashes.length ?? 0;
    try {
      const listed = await listReservationsForMonitoring(env as unknown as ReservationsEnv, now.getTime() - 86_400_000, now.getTime() + 200 * 86_400_000);
      row.ledgerAfter = listed.reservations
        .filter((r) => r.paymentReference === current.paymentReference && r.stage !== "released" && r.stage !== "invalidated")
        .map((r) => `${fmt(r.startMs)}–${fmt(r.endMs)}`);
    } catch {
      row.ledgerAfter = [];
    }
    row.outcome = "applied";
  }
  return {
    status: 200,
    body: { dryRun: !apply, note: apply ? "Only the road time was stored on the bookings listed." : "Dry run: nothing was changed.", rows },
  };
}
