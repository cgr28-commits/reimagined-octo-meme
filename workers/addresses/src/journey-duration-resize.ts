/**
 * Bring an EXISTING reservation to the time its booking needs, with the owner's approval (owner decision,
 * 17 Dec 2026, 22:38: "Show me proposed corrections before changing existing records").
 *
 * From 18 Dec 2026 a payment or a booking change sets an ordinary booking's reservation to the booking's current
 * time by itself (shared/booking-reservations.ts, decidePayment). Reservations confirmed before that can still
 * hold the length their hold was made with: the read-only preview (GET /owner/smart-journey/durations) lists
 * them. This route corrects the ones the owner names, and nothing else:
 *
 *   POST /owner/smart-journey/durations/resize   (owner key)
 *   { "resizes": [{ "ref": "<last 8 of payment ref>", "leg": "outbound", "expectMinutes": 42 }], "apply": true }
 *
 * - Without "apply": true it is a dry run (nothing written).
 * - Only upcoming, active bookings whose journey already has a STORED road time. A journey without one goes
 *   through /owner/smart-journey/durations/apply, which measures and stores it first.
 * - "expectMinutes" is the journey time the owner approved. If the booking's stored time for that journey is not
 *   exactly that figure, the booking is refused.
 * - Only the reservation entry changes, through the same ledger rule a payment uses. The booking record is not
 *   written. No price, customer detail, payment, email, WhatsApp or calendar action is involved.
 * - A Smart Journey reservation holds its whole driver commitment and is never resized here.
 * - "resized" is reported ONLY after the ledger has been read back and holds exactly the booking's time. A longer
 *   time that runs into another paid booking is still set (the drive is real) and reported as a clash.
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { getPaidBookingRecord, listUpcomingPaidBookings } from "./paid-booking-store";
import { alignBookingEntry, listReservationsForMonitoring, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { bookingInactive } from "./smart-journey-self-check";

type Env = DriverAuthEnv & ReservationsEnv & { TRACKING_STORE?: KVNamespace };

export const DURATION_RESIZE_PATHS = new Set(["/owner/smart-journey/durations/resize", "/api/owner/smart-journey/durations/resize"]);

type Rec = Record<string, unknown> & { paymentReference: string };
type Row = {
  ref: string;
  leg: "outbound" | "return";
  expectMinutes: number;
  outcome: "would_resize" | "resized" | "already_correct" | "refused" | "needs_attention";
  reason?: string;
  /** Minutes the reservation holds before and after (its whole length, margins and airport waiting included). */
  heldMinutes?: number;
  neededMinutes?: number;
  before?: string;
  after?: string;
  /** The corrected time runs into another paid booking: set anyway, and flagged for the owner. */
  clash?: boolean;
};
type Entry = { id: string; kind: string; stage: string; paymentReference?: string | null; startMs: number; endMs: number };

const fmt = (ms: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const span = (w: { startMs: number; endMs: number }) => `${fmt(w.startMs)}–${fmt(w.endMs)}`;
const mins = (w: { startMs: number; endMs: number }) => Math.round((w.endMs - w.startMs) / 60_000);

export async function handleJourneyDurationResize(request: Request, env: Env, deps: { now?: () => Date } = {}): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (request.method !== "POST") return { status: 405, body: { error: "Method not allowed" } };
  const store = env.TRACKING_STORE;
  if (!store) return { status: 503, body: { error: "Storage is not configured" } };
  if (reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS) return { status: 409, body: { error: "Reservations are switched off." } };
  const body = (await request.json().catch(() => null)) as { resizes?: Array<{ ref?: unknown; leg?: unknown; expectMinutes?: unknown }>; apply?: unknown } | null;
  const list = Array.isArray(body?.resizes) ? body!.resizes! : [];
  if (!list.length || list.length > 5) return { status: 400, body: { error: "Name 1 to 5 journeys." } };
  const parsed = list.map((c) => ({ ref: String(c?.ref ?? "").trim(), leg: c?.leg === undefined ? "outbound" : String(c.leg), expect: Number(c?.expectMinutes) }));
  if (parsed.some((c) => !/^[A-Za-z0-9_-]{8}$/.test(c.ref) || (c.leg !== "outbound" && c.leg !== "return") || !Number.isInteger(c.expect) || c.expect < 5 || c.expect > 600)) {
    return { status: 400, body: { error: "Each journey needs the last 8 characters of the payment reference, the leg (outbound or return) and the approved journey minutes (5–600)." } };
  }
  const apply = body?.apply === true;
  const now = (deps.now ?? (() => new Date()))();

  const upcoming = (await listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 200, limit: 250, keep: (b) => !(b as unknown as { isRefundTest?: boolean }).isRefundTest && !bookingInactive(b as never) })) as unknown as Rec[];
  const rows: Row[] = [];
  let allUpcoming: Rec[] | undefined;
  for (const c of parsed) {
    const leg = c.leg as "outbound" | "return";
    const row: Row = { ref: c.ref, leg, expectMinutes: c.expect, outcome: "refused" };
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
    const booking = (await getPaidBookingRecord(store, matches[0].paymentReference)) as unknown as Rec | null;
    if (!booking) {
      row.reason = "not_found";
      continue;
    }
    if (booking.isRefundTest || bookingInactive(booking as never)) {
      row.reason = "inactive_booking";
      continue;
    }
    const claim = occupancyClaimsForBooking(booking as never, { reference: booking.paymentReference }).find((x) => x.leg === leg);
    if (!claim) {
      row.reason = "no_such_journey";
      continue;
    }
    if (claim.endMs <= now.getTime()) {
      row.reason = "journey_in_the_past";
      continue;
    }
    if (claim.durationSource !== "stored") {
      row.reason = "no_stored_road_time";
      continue;
    }
    if (claim.journeyMinutes !== c.expect) {
      row.reason = "not_the_approved_minutes";
      row.neededMinutes = mins(claim);
      continue;
    }
    // The booking's own entry for this journey: same payment, overlapping the journey, not Smart Journey.
    const entriesOf = async (): Promise<Entry[] | null> => {
      try {
        const listed = await listReservationsForMonitoring(env, Math.min(now.getTime(), claim.startMs) - 2 * 86_400_000, claim.endMs + 2 * 86_400_000);
        return (listed.reservations as Entry[]).filter((r) => r.paymentReference === booking.paymentReference && r.stage !== "released" && r.stage !== "invalidated" && r.startMs < claim.endMs && claim.startMs < r.endMs);
      } catch {
        return null;
      }
    };
    const found = await entriesOf();
    if (!found) {
      row.reason = "ledger_unavailable";
      continue;
    }
    if (found.length !== 1) {
      row.reason = found.length ? "more_than_one_reservation" : "no_reservation";
      continue;
    }
    const entry = found[0];
    row.heldMinutes = mins(entry);
    row.neededMinutes = mins(claim);
    row.before = span(entry);
    row.after = span(claim);
    if (entry.kind !== "booking") {
      row.reason = "smart_journey_commitment";
      continue;
    }
    if (entry.startMs === claim.startMs && entry.endMs === claim.endMs) {
      row.outcome = "already_correct";
      continue;
    }
    if (!apply) {
      row.outcome = "would_resize";
      continue;
    }
    const done = await alignBookingEntry(env, { entryId: entry.id, paymentReference: booking.paymentReference, driver: claim.driver, vehicle: claim.vehicle, startMs: claim.startMs, endMs: claim.endMs, handover: claim.handover });
    // Proved by reading the ledger back: exactly one entry for this journey, holding exactly the booking's time.
    const after = await entriesOf();
    const proved = !!after && after.length === 1 && after[0].id === entry.id && after[0].startMs === claim.startMs && after[0].endMs === claim.endMs;
    row.outcome = done?.ok && proved ? "resized" : "needs_attention";
    if (!done?.ok) row.reason = "ledger_did_not_accept";
    else if (!proved) row.reason = "not_proved_by_reading_back";
    if (done?.ok && done.ownerAlert) row.clash = true;
  }
  return {
    status: 200,
    body: {
      dryRun: !apply,
      note: apply
        ? "Resized rows were proved by reading the reservation back. No booking record, price, payment or customer message was changed. A row marked clash now overlaps another paid booking and needs your decision."
        : "Dry run: nothing was changed.",
      rows,
    },
  };
}
