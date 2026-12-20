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
 * - The road is measured again now. If today's measurement is not EXACTLY the approved figure (whole
 *   minutes), the booking is refused: the owner approved a specific number (review, 17 Dec).
 * - The only fields written are `routeDurationMinutes` and a `durationCorrection` audit note. Price,
 *   customer details, pickup date/time, addresses and payment fields are checked to be unchanged
 *   before saving. No email, WhatsApp, calendar or payment action runs.
 * - The reservation is then re-synced through the normal booking-change path (`bookingChanged`).
 * - "applied" is reported ONLY after the reservation ledger has been read back and holds exactly the
 *   corrected booking's windows, and the saved booking reads back as written. If either check fails, the
 *   booking and its reservation are put back as they were ("rolled_back"). If even that cannot be
 *   verified, the booking is marked for the hourly reconciliation and reported "needs_attention".
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { getPaidBookingRecord, listUpcomingPaidBookings, savePaidBookingRecord } from "./paid-booking-store";
import { bookingChanged, listReservationsForMonitoring, markForReconcileChecked, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { routeFieldsForUnmeasuredBooking, type Measure } from "./route-remeasure";
import { resolveWorkerTripRouteMetricsForPayment } from "./resolve-route-metrics";
import { bookingInactive } from "./smart-journey-self-check";

type Env = DriverAuthEnv & ReservationsEnv & { TRACKING_STORE?: KVNamespace; GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };

export const DURATION_APPLY_PATHS = new Set(["/owner/smart-journey/durations/apply", "/api/owner/smart-journey/durations/apply"]);

/** The only fields this route may change on a booking record. */
export const DURATION_APPLY_FIELDS = new Set(["routeDurationMinutes", "durationCorrection"]);

type Rec = Record<string, unknown> & { paymentReference: string };
type Row = {
  ref: string;
  outcome: "would_apply" | "applied" | "already_stored" | "refused" | "rolled_back" | "superseded" | "needs_attention";
  /** Only for superseded / needs_attention: whether the reconciliation marker was stored AND read back. */
  markerSaved?: boolean;
  reason?: string;
  measuredMinutes?: number | null;
  expectMinutes?: number;
  windowBefore?: string[];
  windowAfter?: string[];
  ledgerBefore?: string[];
  ledgerAfter?: string[];
  released?: number;
  clashes?: number;
};

const fmt = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const windows = (b: Rec) => occupancyClaimsForBooking(b as never, { reference: b.paymentReference }).map((c) => `${fmt(c.startMs)}–${fmt(c.endMs)}`);


type Win = { startMs: number; endMs: number };
const label = (w: string) => {
  const [a, b] = w.split("-").map(Number);
  return `${fmt(a)}–${fmt(b)}`;
};
/** The windows a booking's reservation should hold, as "start-end" strings, sorted. */
export function expectedWindows(b: Rec): string[] {
  return occupancyClaimsForBooking(b as never, { reference: b.paymentReference }).map((c) => `${c.startMs}-${c.endMs}`).sort();
}
/** The live windows the ledger holds for this booking (throws if the ledger can't be read). */
async function ledgerWindows(env: Env, b: Rec, now: Date): Promise<string[]> {
  const claims = occupancyClaimsForBooking(b as never, { reference: b.paymentReference });
  const from = Math.min(now.getTime(), ...claims.map((c) => c.startMs)) - 2 * 86_400_000;
  const to = Math.max(now.getTime(), ...claims.map((c) => c.endMs)) + 2 * 86_400_000;
  const listed = await listReservationsForMonitoring(env as unknown as ReservationsEnv, from, to);
  return listed.reservations
    .filter((r: { paymentReference?: string | null; stage: string }) => r.paymentReference === b.paymentReference && r.stage !== "released" && r.stage !== "invalidated")
    .map((r: Win) => `${r.startMs}-${r.endMs}`)
    .sort();
}
const sameRecord = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Step = { outcome: Row["outcome"]; reason?: string; released?: number; clashes?: number; ledger?: string[]; markerSaved?: boolean };

/**
 * A newer change (amendment, cancellation, owner edit) reached the booking while this correction was running.
 * Nothing of ours is written over it: the newer change's own path re-syncs its reservation, and the booking is
 * marked for the hourly reconciliation as a backstop. Reported as NOT applied.
 */
async function superseded(env: Env, ref: string, reason: string, now: Date, b: Rec): Promise<Step> {
  const markerSaved = await markForReconcileChecked(env as never, ref);
  const held = await ledgerWindows(env, b, now).catch(() => null);
  return {
    outcome: markerSaved ? "superseded" : "needs_attention",
    reason: markerSaved ? `${reason}; a newer change was kept, booking marked for reconciliation` : `${reason}; a newer change was kept, but the reconciliation marker could NOT be saved — check this booking`,
    ledger: held ?? [],
    markerSaved,
  };
}

/** Writes one correction and proves it; puts everything back if it can't be proved; never overwrites a newer change. */
async function applyOne(env: Env, store: KVNamespace, current: Rec, next: Rec, now: Date, before: string[]): Promise<Step> {
  const read = () => getPaidBookingRecord(store, current.paymentReference).catch(() => null) as Promise<Rec | null>;
  // 0. The booking must still be exactly what was checked (the road measurement takes a moment).
  const fresh = await read();
  if (!sameRecord(fresh, current)) return { outcome: "refused", reason: "booking_changed_meanwhile", ledger: before };
  // 1. The booking record.
  try {
    await savePaidBookingRecord(store, next as never);
  } catch {
    const now1 = await read();
    if (sameRecord(now1, current)) {
      const held = await ledgerWindows(env, current, now).catch(() => null);
      if (held && held.join("|") === before.join("|")) return { outcome: "refused", reason: "booking_save_failed", ledger: held };
      return rollBack(env, store, current, next, now, before, "booking_save_failed");
    }
    if (!sameRecord(now1, next)) return superseded(env, current.paymentReference, "booking_save_failed", now, (now1 ?? current) as Rec);
    // The save did land after all: carry on as if it had succeeded.
  }
  // 2. The reservation, through the normal booking-change path.
  const summary = await bookingChanged(env as unknown as ReservationsEnv, current as never, next as never, () => undefined).catch(() => null);
  // 3. Proof: both read back exactly as intended.
  const saved = await read();
  if (!sameRecord(saved, next)) {
    // A newer change replaced our record after we wrote it: never roll back over it.
    return superseded(env, current.paymentReference, "booking_changed_during_correction", now, (saved ?? next) as Rec);
  }
  const held = await ledgerWindows(env, next, now).catch(() => null);
  if (summary && held && held.join("|") === expectedWindows(next).join("|")) return { outcome: "applied", released: summary.released, clashes: summary.clashes.length, ledger: held };
  return rollBack(env, store, current, next, now, before, !summary ? "ledger_update_failed" : "ledger_not_updated");
}

/**
 * Restores the booking exactly as it was and re-syncs its reservation from it, then proves both. The
 * reservation then holds the booking's own current rule (for these bookings the cautious estimate, which is
 * at least as long as the time it held before) or, if the re-sync didn't change it, the time it held before.
 * Only ever restores over OUR OWN write: if the booking has changed since, the newer change is kept.
 */
async function rollBack(env: Env, store: KVNamespace, current: Rec, next: Rec, now: Date, before: string[], reason: string): Promise<Step> {
  const read = () => getPaidBookingRecord(store, current.paymentReference).catch(() => null) as Promise<Rec | null>;
  const mine = await read();
  if (!sameRecord(mine, next) && !sameRecord(mine, current)) return superseded(env, current.paymentReference, reason, now, (mine ?? current) as Rec);
  try {
    if (sameRecord(mine, next)) await savePaidBookingRecord(store, current as never);
  } catch {
    /* proven or not below */
  }
  // Re-sync the reservation only if the booking is now exactly the original (a newer change re-syncs itself).
  const restoredRecord = await read();
  if (!sameRecord(restoredRecord, current)) {
    if (!sameRecord(restoredRecord, next)) return superseded(env, current.paymentReference, reason, now, (restoredRecord ?? current) as Rec);
  } else {
    await bookingChanged(env as unknown as ReservationsEnv, next as never, current as never, () => undefined).catch(() => null);
  }
  const saved = await read();
  const held = await ledgerWindows(env, current, now).catch(() => null);
  // Proved when the booking is exactly as it was and its reservation holds either its previous time or the
  // booking's own current rule (never less protection than before the attempt).
  const restored = held && (held.join("|") === before.join("|") || held.join("|") === expectedWindows(current).join("|"));
  if (sameRecord(saved, current) && restored) return { outcome: "rolled_back", reason, ledger: held };
  if (saved && !sameRecord(saved, current) && !sameRecord(saved, next)) return superseded(env, current.paymentReference, reason, now, saved);
  // Could not prove the original state: the hourly reconciliation re-syncs this booking — but only if the marker
  // is really stored; otherwise say so plainly.
  const markerSaved = await markForReconcileChecked(env as never, current.paymentReference);
  return {
    outcome: "needs_attention",
    reason: markerSaved ? `${reason}; restore not verified, marked for reconciliation` : `${reason}; restore not verified and the reconciliation marker could NOT be saved — check this booking`,
    ledger: held ?? [],
    markerSaved,
  };
}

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

  const upcoming = (await listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 200, limit: 250, keep: (b) => !(b as unknown as { isRefundTest?: boolean }).isRefundTest && !bookingInactive(b as never) })) as unknown as Rec[];
  const rows: Row[] = [];
  let allUpcoming: Rec[] | undefined;
  for (const c of parsed) {
    const row: Row = { ref: c.ref, outcome: "refused", expectMinutes: c.expect };
    rows.push(row);
    const matches = upcoming.filter((b) => typeof b?.paymentReference === "string" && b.paymentReference.endsWith(c.ref));
    if (matches.length !== 1) {
      if (!matches.length) {
        // Not among bookings that hold time: say why if it is a cancelled or refund-test booking.
        allUpcoming ??= (await listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 200, limit: 250, })) as unknown as Rec[];
        const inactive = allUpcoming.filter((b) => typeof b?.paymentReference === "string" && b.paymentReference.endsWith(c.ref));
        row.reason = inactive.length ? "inactive_booking" : "not_found";
        continue;
      }
      row.reason = "ambiguous_reference";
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
    if (measured !== c.expect) {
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
    // The ledger must be reachable and hold this booking exactly as it is now before anything is written.
    if (reservationsMode(env as unknown as ReservationsEnv) === "off") {
      row.reason = "reservations_off";
      continue;
    }
    // (Its current window is the stale one being corrected, so only its presence is required here.)
    const before = await ledgerWindows(env, current, now).catch(() => null);
    if (!before || before.length !== expectedWindows(current).length) {
      row.reason = before ? "ledger_not_as_expected" : "ledger_unavailable";
      row.ledgerBefore = before ? before.map(label) : [];
      continue;
    }
    row.ledgerBefore = before.map(label);
    const step = await applyOne(env, store, current, next, now, before);
    row.outcome = step.outcome;
    if (step.reason) row.reason = step.reason;
    row.released = step.released;
    row.clashes = step.clashes;
    row.ledgerAfter = (step.ledger ?? []).map(label);
    if (step.markerSaved !== undefined) row.markerSaved = step.markerSaved;
  }
  return {
    status: 200,
    body: {
      dryRun: !apply,
      note: apply
        ? "Applied rows were proved: the booking reads back as written and the reservation holds exactly its new time. Rolled-back rows were restored and proved; needs_attention rows are marked for reconciliation."
        : "Dry run: nothing was changed.",
      rows,
    },
  };
}
