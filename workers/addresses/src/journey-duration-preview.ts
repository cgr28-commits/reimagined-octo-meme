/**
 * Journey-time preview (owner decision, 16 Dec 2026): READ-ONLY. For every upcoming booking journey and
 * owner-entered journey it shows where its protected journey time comes from (stored road time,
 * estimate, or fixed allowance), the road time measured now for those without one, the time the
 * reservation currently holds, and what a correction would change. Nothing is written: correcting
 * existing records is a separate step that needs the owner's approval.
 *
 *   GET /owner/smart-journey/durations            (owner key)  ?measure=0 to skip live route lookups
 *
 * Bookings are named by the last 8 characters of their payment reference (owner-only response).
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listUpcomingPaidBookings } from "./paid-booking-store";
import { listReservationsForMonitoring, manualClaimWindow, reservationsMode, type ReservationsEnv } from "./booking-reservations-wiring";
import { manualCommitments } from "./reservations-activation-handlers";
import { occupancyClaimsForBooking, OCCUPANCY_DEFAULTS } from "../shared/booking-occupancy";
import { occupiedJobsFromPaidBooking } from "../shared/smart-conflict";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { returnLegFieldsIfMissing, routeFieldsForUnmeasuredBooking, type Measure } from "./route-remeasure";
import { resolveWorkerTripRouteMetricsForPayment } from "./resolve-route-metrics";
import { bookingInactive, type SelfCheckBooking } from "./smart-journey-self-check";

export const DURATION_PREVIEW_PATHS = new Set(["/owner/smart-journey/durations", "/api/owner/smart-journey/durations"]);

type Env = DriverAuthEnv & ReservationsEnv & { TRACKING_STORE?: KVNamespace; GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };

export type DurationPreviewRow = {
  kind: "booking" | "manual";
  ref: string;
  leg: "outbound" | "return";
  pickupLondon: string;
  airportCollection: boolean;
  source: "stored" | "estimated" | "unknown";
  /** The journey time the reservation rule uses now. */
  protectedJourneyMinutes: number;
  /** Road time measured now (only for journeys without a stored one, when measuring is on). */
  measuredMinutes: number | null;
  /** Which route that measurement is for: this leg itself, or (if the return couldn't be measured) the outbound reversed. */
  measuredFrom: "this_leg" | "outbound_reversed" | null;
  /** ACTUAL protection today: the driving time the ledger entry holds (its length minus margins and waiting), or null if none. */
  reservedJourneyMinutes: number | null;
  /** PROPOSED protection: the journey time a correction would store. */
  proposedJourneyMinutes: number;
  /** Where the proposed time comes from: stored, measured for this leg, or still an estimate (e.g. the outbound reversed). */
  proposedBasis: "stored" | "measured" | "estimated";
  /** How far the actual reservation falls short of the proposed journey time (0 if it covers it). */
  shortfallMinutes: number | null;
  verdict: "ok" | "under_protected" | "over_protected" | "no_reservation" | "not_measured";
  differenceMinutes: number | null;
};

const fmt = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const short = (r: string | null | undefined) => String(r ?? "").slice(-8) || "?";

/** The most bookings one audit reads. More than this and the summary reports listLimitReached = 1. */
export const AUDIT_LIST_LIMIT = 250;

export async function buildDurationPreview(env: Env, opts: { nowMs: number; measure: boolean; measureRoute?: Measure }): Promise<{ rows: DurationPreviewRow[]; summary: Record<string, number> }> {
  const store = env.TRACKING_STORE!;
  const measureRoute = opts.measureRoute ?? resolveWorkerTripRouteMetricsForPayment;
  const [bookings, listed] = await Promise.all([
    // Only bookings that still hold time count towards the 250, so cancelled ones can never push a live
    // booking out of the audit. If the list is still full, the summary says so (listLimitReached).
    listUpcomingPaidBookings(store, { pastDays: 1, futureDays: 180, limit: AUDIT_LIST_LIMIT, keep: (b) => !(b as unknown as SelfCheckBooking).isRefundTest && !bookingInactive(b as unknown as SelfCheckBooking) }),
    reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS
      ? Promise.resolve({ reservations: [] as Array<{ paymentReference: string | null; stage: string; startMs: number; endMs: number; idempotencyKey: string }> })
      : listReservationsForMonitoring(env, opts.nowMs - 2 * 86_400_000, opts.nowMs + 182 * 86_400_000),
  ]);
  const live = listed.reservations.filter((r) => r.stage !== "released" && r.stage !== "invalidated");
  const s = OCCUPANCY_DEFAULTS;
  const rows: DurationPreviewRow[] = [];

  for (const b of bookings as unknown as SelfCheckBooking[]) {
    if (!b?.paymentReference || b.isRefundTest || bookingInactive(b)) continue;
    const claims = occupancyClaimsForBooking(b, { reference: b.paymentReference }).filter((c) => c.endMs > opts.nowMs);
    if (!claims.length) continue;
    // Each leg measured on its own route (the return reversed), so a return with different roads gets its own time.
    let measuredOut: number | null = null;
    let measuredBack: number | null = null;
    const outboundClaim = claims.find((c) => c.leg === "outbound");
    if (opts.measure && claims.some((c) => c.durationSource !== "stored")) {
      if (outboundClaim?.durationSource === "stored" || (!outboundClaim && claims.every((c) => c.leg === "return"))) {
        // Verified outbound: keep it, measure only the return leg on its own route.
        const stored = occupiedJobsFromPaidBooking({ ...b, paymentReference: b.paymentReference }).find((j) => j.leg !== "return");
        measuredOut = stored && stored.durationMinutes > 0 ? Math.round(stored.durationMinutes) : null;
        const back = await returnLegFieldsIfMissing(env, b as never, measureRoute).catch(() => ({}) as { returnRouteDurationMinutes?: number | null });
        measuredBack = Number(back.returnRouteDurationMinutes) > 0 ? Math.round(Number(back.returnRouteDurationMinutes)) : null;
      } else {
        const fields = await routeFieldsForUnmeasuredBooking(env, b as never, measureRoute).catch(() => ({}) as { routeDurationMinutes?: number | null; returnRouteDurationMinutes?: number | null });
        measuredOut = Number(fields.routeDurationMinutes) > 0 ? Math.round(Number(fields.routeDurationMinutes)) : null;
        measuredBack = Number(fields.returnRouteDurationMinutes) > 0 ? Math.round(Number(fields.returnRouteDurationMinutes)) : null;
      }
    }
    const jobs = occupiedJobsFromPaidBooking({ ...b, paymentReference: b.paymentReference });
    for (const c of claims) {
      const job = jobs.find((j) => (j.leg === "return" ? "return" : "outbound") === c.leg);
      const airport = Boolean(job?.isFromAirport);
      const wait = airport ? s.airportWaitMinutes : 0;
      const entry = live.find((r) => r.paymentReference === b.paymentReference && r.startMs === c.startMs) ??
        live.find((r) => r.paymentReference === b.paymentReference && r.startMs < c.endMs && c.startMs < r.endMs);
      const reserved = entry ? Math.round((entry.endMs - entry.startMs) / 60_000) - 2 * s.safetyMarginMinutes - wait : null;
      const own = c.leg === "return" ? measuredBack : measuredOut;
      const measured = own ?? (c.leg === "return" ? measuredOut : null);
      const measuredFrom: DurationPreviewRow["measuredFrom"] = own !== null ? "this_leg" : measured !== null ? "outbound_reversed" : null;
      // A measurement of this leg replaces the estimate. A reverse fallback stays an estimate and never
      // proposes less than the cautious time the rule already uses.
      const proposed = c.durationSource === "stored" ? c.journeyMinutes : own !== null ? own : Math.max(measured ?? 0, c.journeyMinutes);
      const proposedBasis: DurationPreviewRow["proposedBasis"] = c.durationSource === "stored" ? "stored" : own !== null ? "measured" : "estimated";
      const difference = reserved === null ? null : proposed - reserved;
      const shortfall = reserved === null ? null : Math.max(0, proposed - reserved);
      const verdict: DurationPreviewRow["verdict"] =
        reserved === null ? "no_reservation"
        : c.durationSource !== "stored" && own === null && (difference ?? 0) > 5 ? "under_protected"
        : c.durationSource !== "stored" && own === null ? "not_measured"
        : (difference ?? 0) > 5 ? "under_protected"
        : (difference ?? 0) < -15 ? "over_protected"
        : "ok";
      rows.push({
        kind: "booking",
        ref: short(b.paymentReference),
        leg: c.leg,
        pickupLondon: fmt(c.startMs + s.safetyMarginMinutes * 60_000),
        airportCollection: airport,
        source: c.durationSource,
        protectedJourneyMinutes: c.journeyMinutes,
        measuredMinutes: c.durationSource === "stored" ? null : measured,
        measuredFrom: c.durationSource === "stored" ? null : measuredFrom,
        reservedJourneyMinutes: reserved,
        proposedJourneyMinutes: proposed,
        proposedBasis,
        shortfallMinutes: shortfall,
        verdict,
        differenceMinutes: difference,
      });
    }
  }

  // Owner-entered journeys (own jobs, external bookings): their rule and what the ledger holds now.
  for (const c of await manualCommitments(store, new Date(opts.nowMs))) {
    const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
    if (!startMs || startMs < opts.nowMs) continue;
    const w = manualClaimWindow(c, startMs);
    const entry = live.find((r) => String(r.idempotencyKey ?? "").startsWith(`manual:${c.id}:`));
    const reservedLen = entry ? Math.round((entry.endMs - entry.startMs) / 60_000) : null;
    const proposedLen = Math.round((w.endMs - w.fromMs) / 60_000);
    const difference = reservedLen === null ? null : proposedLen - reservedLen;
    rows.push({
      kind: "manual",
      ref: c.kind,
      leg: "outbound",
      pickupLondon: fmt(startMs),
      airportCollection: c.airport?.role === "collection",
      source: w.durationSource,
      protectedJourneyMinutes: w.journeyMinutes,
      measuredMinutes: null,
      measuredFrom: null,
      // Owner journeys: compared on the whole held window (margins, waiting and journey included).
      reservedJourneyMinutes: reservedLen,
      proposedJourneyMinutes: proposedLen,
      proposedBasis: w.durationSource === "stored" ? "stored" : "estimated",
      shortfallMinutes: reservedLen === null ? null : Math.max(0, proposedLen - reservedLen),
      verdict: reservedLen === null ? "no_reservation" : (difference ?? 0) > 5 ? "under_protected" : (difference ?? 0) < -15 ? "over_protected" : "ok",
      differenceMinutes: difference,
    });
  }

  rows.sort((a, b) => a.pickupLondon.localeCompare(b.pickupLondon));
  const summary: Record<string, number> = {
    journeys: rows.length,
    totalShortfallMinutes: rows.reduce((t, r) => t + (r.shortfallMinutes ?? 0), 0),
    bookingsRead: bookings.length,
    listLimitReached: bookings.length >= AUDIT_LIST_LIMIT ? 1 : 0,
  };
  for (const r of rows) {
    summary[`source_${r.source}`] = (summary[`source_${r.source}`] ?? 0) + 1;
    summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
  }
  return { rows, summary };
}

export async function handleJourneyDurationPreview(request: Request, env: Env, deps: { now?: () => Date; measureRoute?: Measure } = {}): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (request.method !== "GET") return { status: 405, body: { error: "Method not allowed" } };
  if (!env.TRACKING_STORE) return { status: 503, body: { error: "Storage is not configured" } };
  const measure = new URL(request.url).searchParams.get("measure") !== "0";
  try {
    const preview = await buildDurationPreview(env, { nowMs: (deps.now ?? (() => new Date()))().getTime(), measure, measureRoute: deps.measureRoute });
    return { status: 200, body: { readOnly: true, note: "Nothing was changed. Correcting records needs the owner's approval.", ...preview } };
  } catch (error) {
    return { status: 503, body: { error: "The preview could not be built just now.", detail: error instanceof Error ? error.message.slice(0, 120) : "unknown" } };
  }
}
