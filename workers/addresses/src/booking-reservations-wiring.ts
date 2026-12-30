/**
 * Smart Journey Stage 2c: the one place every booking channel uses the shared reservation ledger.
 *
 *   reserveForCheckout   before a payment page is created (website quotes, quote links, personal,
 *                        quick and saved quotes, phone links, A2A, bespoke, short-notice holds)
 *   attachCheckout       after the page exists: the hold lasts while it can be paid + 15 minutes
 *   releaseCheckout      the page could not be created, was replaced or was closed
 *   confirmPaid          in the shared finalisation, exactly once per payment
 *   bookingChanged       cancelled / rescheduled bookings (and the Smart Journey offers resting on them)
 *   driverAssigned       another driver accepted a job: the claim moves to them
 *
 * Mode (BOOKING_RESERVATIONS_MODE): "off" (default, production until approved) does nothing at all;
 * "shadow" records claims but never blocks a booking (and leaves outage recovery to the 5-minute pass, so a
 * customer's checkout never waits for it); "enforce" refuses a payment page when the time
 * is taken or the ledger cannot be reached ("Booking and payment must not proceed if essential
 * reservation safety checks fail"). Cancellations, reschedules and confirmations never fail because
 * of the ledger: they log, and the owner is alerted where it matters.
 *
 * Shadow timing: the real payment page keeps its normal lifetime (about 23 hours), but the ledger
 * holds an unpaid page's time only for as long as enforcement would (a 30-minute page plus grace).
 * So what shadow mode logs and alerts on is what enforcement would actually have refused, and a page
 * abandoned hours ago is not reported as a clash.
 */

import { reservationLedger, type ReservationsNamespace } from "./booking-reservations-do";
import type { DriverIdentity } from "./owner-driver-identity";
import { occupancyClaimsForBooking, OWNER_DRIVER, OCCUPANCY_DEFAULTS, ledgerKey, type JourneyDurationSource, type OccupancyClaim } from "../shared/booking-occupancy";
import { estimateDurationMinutes, parseJourneyDurationMinutes } from "../shared/smart-conflict";
import { getPaidBookingRecord } from "./paid-booking-store";
import type { PaidBookingLikeForJobs } from "../shared/smart-conflict";
import type { SjCommitment } from "../shared/smart-journey-diary";
import { expireStripeCheckoutSession, isStripeCheckoutId } from "../shared/stripe-payments";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { handoverAirport, normalizeHandover, type Handover } from "../shared/same-airport-handover";
import { returnLegFieldsIfMissing, routeFieldsForUnmeasuredBooking, type Measure } from "./route-remeasure";
import { closeUnpaidPages, type CloseOutcome, type PageOps } from "./close-unpaid-pages";
import { JOURNEYS_COPY_KEY, type JourneysChange, type JourneysChangeResult, type JourneysDoc } from "../shared/manual-journeys-store";

export type ReservationsMode = "off" | "shadow" | "enforce";

export type ReservationsEnv = {
  BOOKING_RESERVATIONS?: ReservationsNamespace;
  BOOKING_RESERVATIONS_MODE?: string;
};

/** Payment pages created while reservations are enforced can be paid for this long (owner decision). */
export const CHECKOUT_PAGE_MINUTES = 30;
/** Extra time a hold lasts after its payment page stops being payable (owner decision). */
export const RESERVATION_GRACE_MINUTES = 15;

export const RESERVATION_TAKEN_MESSAGE =
  "Sorry, that time has just been booked by someone else. Please choose another time, or contact us and we will help.";
export const RESERVATION_UNAVAILABLE_MESSAGE =
  "We couldn't confirm availability just now, so no payment has been taken. Please try again in a moment.";

export function reservationsMode(env: ReservationsEnv): ReservationsMode {
  if (!env.BOOKING_RESERVATIONS) return "off";
  const m = String(env.BOOKING_RESERVATIONS_MODE ?? "").trim().toLowerCase();
  return m === "enforce" ? "enforce" : m === "shadow" ? "shadow" : "off";
}

type Leg = "outbound" | "return";
const LEGS: Leg[] = ["outbound", "return"];
/** A job marked paid in Booking jobs carries its id (bookingJobLedgerBooking): its recovery marker remembers it. */
const bookingJobOf = (b: unknown): { bookingJobId?: string } => {
  const id = String((b as { bookingJobId?: unknown } | null)?.bookingJobId ?? "").trim();
  return id ? { bookingJobId: id } : {};
};

const checkoutKey = (reference: string, leg: string) => `chk:${reference}:${leg}`;
const paidKey = (paymentReference: string, leg: string, when: number) => `paid:${paymentReference}:${leg}:${when}`;

export type SmartJourneyClaim = { opportunityId: string; sourceRefs: string[]; ifDriverVersion?: number | null };

export type ReserveOutcome =
  | { ok: true; mode: ReservationsMode; keys: string[]; payableMinutes: number | null; replacesKeys?: string[]; measured?: MeasuredRoadTimes }
  | { ok: false; mode: ReservationsMode; code: "time_taken" | "unavailable" | "offer_taken" | "offer_changed"; message: string };

/** Road times measured before the hold, for the caller to keep on the booking so the payment confirms the same times. */
export type MeasuredRoadTimes = { routeDurationMinutes?: number; routeDistanceKm?: number; returnRouteDurationMinutes?: number };

/**
 * The booking to save with the payment page: the road times the hold was measured with are kept on it, so the
 * reservation confirmed at payment is the same length as the hold (19 Dec 2026: a quotation's return leg was held
 * at its measured time but confirmed at the cautious allowance, because the measurement was not kept). Fields the
 * booking already has are never replaced.
 */
export function withHoldRoadTimes<T extends object>(booking: T, outcome: ReserveOutcome | null | undefined): T {
  const m = outcome && outcome.ok ? outcome.measured : undefined;
  if (!m) return booking;
  const b = booking as Record<string, unknown>;
  const next: Record<string, unknown> = { ...b };
  if (Number(m.routeDurationMinutes) > 0 && !(Number(b.routeDurationMinutes) > 0)) {
    next.routeDurationMinutes = m.routeDurationMinutes;
    if (Number(m.routeDistanceKm) > 0 && !(Number(b.routeDistanceKm) > 0)) next.routeDistanceKm = m.routeDistanceKm;
  }
  if (Number(m.returnRouteDurationMinutes) > 0 && !(Number(b.returnRouteDurationMinutes) > 0)) next.returnRouteDurationMinutes = m.returnRouteDurationMinutes;
  return next as T;
}

type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.warn(`[reservations] ${m}`);

/** Customer wording when a discounted fare cannot be started. The normal quote is never affected. */
const DISCOUNT_UNVERIFIED_MESSAGE = "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.";

/** Waits between tries when storing the stop: a short hiccup must not cost the owner the stop. */
const DISCOUNT_STOP_RETRY_MS = [0, 150, 400];

/**
 * The owner's emergency stop for discounted checkouts, kept in the reservation ledger (a Durable Object: one
 * place, strongly consistent, the same everywhere at once). Set or lift it. Tried up to three times. Null means
 * it could NOT be stored: the caller must say so and must not report the stop as made.
 */
export async function setDiscountStop(env: ReservationsEnv, stopped: boolean, note?: string): Promise<{ stopped: boolean; atMs: number | null } | null> {
  if (!env.BOOKING_RESERVATIONS) return null;
  for (const waitMs of DISCOUNT_STOP_RETRY_MS) {
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      const r = await reservationLedger(env.BOOKING_RESERVATIONS).discountStop(stopped, note);
      if (r?.ok && r.stopped === stopped) return { stopped: r.stopped, atMs: r.atMs };
    } catch {
      // tried again below
    }
  }
  return null;
}

/** Reads the stop from the ledger. Null means it could not be verified: discounted checkouts are then refused. */
/** Tests only: stands in for Stripe when discounted pages are closed. */
let discountPageOpsForTests: PageOps | undefined;
export function setDiscountPageOpsForTests(ops: PageOps | undefined): void {
  discountPageOpsForTests = ops;
}

/**
 * The emergency stop also closes every UNPAID discounted (Smart Journey) payment page (owner decision,
 * 18 Dec 2026). A page being paid at that instant, or already paid, is honoured; ordinary pages and confirmed
 * bookings are never touched. Null if the ledger could not be read (the stop itself still stands).
 */
export async function closeDiscountedPages(env: ReservationsEnv, nowMs = Date.now(), log: Log = defaultLog): Promise<CloseOutcome | null> {
  if (!env.BOOKING_RESERVATIONS) return null;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
  try {
    const listed = await ledger.list(nowMs - 2 * 86_400_000, nowMs + 400 * 86_400_000);
    const pages = listed.reservations
      .filter((r) => r.kind === "smart_journey" && r.stage === "held")
      .map((r) => ({ id: r.id, checkoutId: r.checkoutId ?? null }));
    const release = async (id: string) =>
      ((await ledger.release({ id }, "Smart Journey emergency stop: unpaid page closed", { onlyIfHeld: true }).catch(() => null)) as { ok?: boolean } | null)?.ok === true;
    const out = await closeUnpaidPages(pages, release, { ops: discountPageOpsForTests, log });
    if (pages.length) log(`emergency stop: discounted pages closed ${out.closed}, already paid ${out.alreadyPaid} (honoured), not closed ${out.failed}, holds without a page released ${out.noPage}`);
    return out;
  } catch (error) {
    log(`emergency stop: discounted pages could not be listed: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

export async function readDiscountStop(env: ReservationsEnv): Promise<{ stopped: boolean; atMs: number | null } | null> {
  if (!env.BOOKING_RESERVATIONS) return null;
  try {
    const r = await reservationLedger(env.BOOKING_RESERVATIONS).discountStopState();
    return r?.ok ? { stopped: r.stopped === true, atMs: r.atMs } : null;
  } catch {
    return null;
  }
}

export async function reserveForCheckout(
  env: ReservationsEnv,
  input: {
    booking: PaidBookingLikeForJobs;
    reference: string;
    channel: string;
    driver?: string | null;
    stage?: "held" | "requested";
    /** Requested (short-notice) holds wait for a decision; default: the payment page + grace. */
    holdMinutes?: number;
    smartJourney?: SmartJourneyClaim;
    /** Smart Journey: the whole driver commitment (travel to the passenger, ride, onward travel and margins). */
    interval?: { startMs: number; endMs: number; handover?: Handover | null };
    /** Checkout references of the SAME customer's own unpaid pages this one replaces (worked out on the server). */
    replacesReferences?: string[];
    /** Tests only: the road-time lookup used when the booking has no road time yet. */
    measureRoute?: Measure;
  },
  log: Log = defaultLog,
): Promise<ReserveOutcome> {
  const mode = reservationsMode(env);
  // A discounted (Smart Journey) checkout exists only under enforced reservations: its claim on the ledger is where
  // the owner's emergency stop is decided. Where that cannot happen it is refused, never passed without a claim
  // (owner decision, 17 Dec 2026: refuse new discounted checkouts if the stop cannot be verified).
  if (input.smartJourney && mode !== "enforce") {
    log(`${mode} ${input.channel} ${input.reference}: discounted checkout refused, reservations are not enforced`);
    return { ok: false, mode, code: "offer_changed", message: DISCOUNT_UNVERIFIED_MESSAGE };
  }
  if (mode === "off") return { ok: true, mode, keys: [], payableMinutes: null };
  // A booking with no road time yet (owner-issued quotes: owner-quoted payments, personal and saved quotes) is
  // measured BEFORE its hold, so the hold covers the real drive plus the usual airport waiting and margins
  // instead of the fixed allowance (owner decision, 18 Dec 2026). A Smart Journey claim already carries its
  // whole interval. If the road cannot be measured, the cautious allowance is used, as before, and logged.
  const booking = input.smartJourney ? input.booking : await withMeasuredRoadTime(env, input.booking, input.reference, input.measureRoute, log);
  const claims = occupancyClaimsForBooking(booking, { reference: input.reference, driver: input.driver });
  // The discounted claim is made on the outbound journey. Without one there is nothing to decide the stop against.
  if (input.smartJourney && !claims.some((c) => c.leg === "outbound")) {
    log(`${mode} ${input.channel} ${input.reference}: discounted checkout refused, no journey time to claim`);
    return { ok: false, mode, code: "offer_changed", message: DISCOUNT_UNVERIFIED_MESSAGE };
  }
  if (!claims.length) return { ok: true, mode, keys: [], payableMinutes: mode === "enforce" ? CHECKOUT_PAGE_MINUTES : null };
  // Changes the ledger missed during an outage are brought in first (17 Dec 2026).
  const recovery = await recoveryBeforePayment(env, mode, log);
  if (!recovery.done && mode === "enforce") {
    log(`enforce ${input.channel} ${input.reference}: refused, earlier changes not yet reconciled`);
    return { ok: false, mode, code: "unavailable", message: RESERVATION_UNAVAILABLE_MESSAGE };
  }
  // A paid booking recovery is still holding (its record missing, or its recovery stuck): its time stays taken.
  const heldBy = overlapsHeld(recovery.holds, [...claims, ...(input.interval ? [input.interval] : [])]);
  if (heldBy) {
    log(`${mode} ${input.channel} ${input.reference}: overlaps ${heldBy}, whose time recovery is still holding`);
    if (mode === "enforce") return { ok: false, mode, code: "time_taken", message: RESERVATION_TAKEN_MESSAGE };
  }
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const held: string[] = [];
  // Holds this call actually created (review of #1297, finding 1): on failure only these are let go. An entry the ledger
  // handed back unchanged ("reused": the same reference held or paid before) is never released here.
  const created: string[] = [];
  const fail = async (code: Extract<ReserveOutcome, { ok: false }>["code"], message: string, detail: string): Promise<ReserveOutcome> => {
    for (const key of created) await ledger.release({ idempotencyKey: key }, "checkout not started").catch(() => undefined);
    log(`${mode} ${input.channel} ${input.reference}: ${detail}`);
    // Shadow mode records what would have happened, but never stops a booking.
    return mode === "shadow" ? { ok: true, mode, keys: [], payableMinutes: null } : { ok: false, mode, code, message };
  };
  const holdMs = (input.holdMinutes ?? CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES) * 60_000;
  const replacesKeysOfOthers = (input.replacesReferences ?? []).flatMap((ref) => [checkoutKey(ref, "outbound"), checkoutKey(ref, "return")]);
  for (const c of claims) {
    const key = checkoutKey(input.reference, c.leg);
    const sj = input.smartJourney && c.leg === "outbound" ? input.smartJourney : null;
    const span = sj && input.interval ? input.interval : { startMs: c.startMs, endMs: c.endMs };
    // The booking's other journey, held a moment ago on this same page, is not someone else's booking (independent
    // review of #1286, 20 Dec 2026): a same-day return with a quick turnaround overlapped its own outbound, margins
    // included, and was refused as "just been booked by someone else". Its key only ever names this page's own hold.
    const siblings = claims.filter((o) => o.leg !== c.leg).map((o) => checkoutKey(input.reference, o.leg));
    const replacesKeys = [...replacesKeysOfOthers, ...siblings];
    try {
      const r = await ledger.hold({
        idempotencyKey: key,
        kind: sj ? "smart_journey" : "booking",
        driver: c.driver,
        vehicle: c.vehicle,
        startMs: span.startMs,
        endMs: span.endMs,
        handover: sj && input.interval ? (input.interval.handover ?? null) : c.handover,
        stage: input.stage ?? "held",
        holdMs,
        ...(replacesKeys.length ? { replacesKeys } : {}),
        ...(sj ? { opportunityId: sj.opportunityId, sourceRefs: sj.sourceRefs, ifDriverVersion: sj.ifDriverVersion ?? null } : {}),
      });
      if (!r.ok) {
        if (r.code === "opportunity_taken") return fail("offer_taken", "Sorry, that Smart Journey fare has just been taken. Your normal quote is still available.", r.message);
        if (r.code === "discounts_stopped") return fail("offer_changed", DISCOUNT_UNVERIFIED_MESSAGE, r.message);
        if (r.code === "source_changed" || r.code === "diary_changed") return fail("offer_changed", "Sorry, that Smart Journey fare is no longer available. Your normal quote is still available.", r.message);
        if (r.code === "time_taken") return fail("time_taken", RESERVATION_TAKEN_MESSAGE, r.message);
        return fail("unavailable", RESERVATION_UNAVAILABLE_MESSAGE, `${r.code}: ${r.message}`);
      }
      held.push(key);
      if (!r.reused) created.push(key);
    } catch (error) {
      return fail("unavailable", RESERVATION_UNAVAILABLE_MESSAGE, error instanceof Error ? error.message : "ledger error");
    }
  }
  const measured: MeasuredRoadTimes = {};
  const src = input.booking as { routeDurationMinutes?: unknown; returnRouteDurationMinutes?: unknown };
  if (booking !== input.booking) {
    if (Number(booking.routeDurationMinutes) > 0 && !(Number(src.routeDurationMinutes) > 0)) {
      measured.routeDurationMinutes = Number(booking.routeDurationMinutes);
      if (Number(booking.routeDistanceKm) > 0) measured.routeDistanceKm = Number(booking.routeDistanceKm);
    }
    if (Number(booking.returnRouteDurationMinutes) > 0 && !(Number(src.returnRouteDurationMinutes) > 0)) measured.returnRouteDurationMinutes = Number(booking.returnRouteDurationMinutes);
  }
  return {
    ok: true,
    mode,
    keys: held,
    payableMinutes: mode === "enforce" ? CHECKOUT_PAGE_MINUTES : null,
    ...(replacesKeysOfOthers.length ? { replacesKeys: replacesKeysOfOthers } : {}),
    ...(Object.keys(measured).length ? { measured } : {}),
  };
}

/** Longest wait for a road-time lookup before a hold; after it the cautious allowance is used. */
export const HOLD_MEASURE_TIMEOUT_MS = 6000;

/**
 * The booking with its road time filled in when it has none (each leg on its own route). Unchanged when it
 * already has one, when it cannot be measured in time, or when the lookup fails. Never throws.
 */
export async function withMeasuredRoadTime(
  env: ReservationsEnv,
  booking: PaidBookingLikeForJobs,
  reference: string,
  measure: Measure | undefined,
  log: Log = defaultLog,
): Promise<PaidBookingLikeForJobs> {
  const lacksOutbound = !(Number(booking.routeDurationMinutes) > 0) && !parseJourneyDurationMinutes(booking.journeyDuration);
  const lacksReturn = !!booking.returnJourney && !(Number(booking.returnRouteDurationMinutes) > 0);
  if (!lacksOutbound && !lacksReturn) return booking;
  const keys = env as unknown as { GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
  const lookup = lacksOutbound
    ? routeFieldsForUnmeasuredBooking(keys, booking as never, measure)
    : returnLegFieldsIfMissing(keys, booking as never, measure);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), HOLD_MEASURE_TIMEOUT_MS);
  });
  const fields = await Promise.race([lookup.catch(() => ({})), timeout]);
  if (timer) clearTimeout(timer);
  const got = (fields ?? {}) as { routeDurationMinutes?: number; returnRouteDurationMinutes?: number; routeDistanceKm?: number };
  const next: PaidBookingLikeForJobs = { ...booking };
  if (lacksOutbound && Number(got.routeDurationMinutes) > 0) {
    next.routeDurationMinutes = got.routeDurationMinutes;
    if (Number(got.routeDistanceKm) > 0) next.routeDistanceKm = got.routeDistanceKm;
  }
  if (lacksReturn && Number(got.returnRouteDurationMinutes) > 0) next.returnRouteDurationMinutes = got.returnRouteDurationMinutes;
  const stillOutbound = lacksOutbound && !(Number(next.routeDurationMinutes) > 0);
  const stillReturn = lacksReturn && !(Number(next.returnRouteDurationMinutes) > 0);
  if (stillOutbound || stillReturn) {
    log(`hold ${reference}: road time could not be measured${fields === null ? " in time" : ""} (${[stillOutbound ? "outbound" : "", stillReturn ? "return" : ""].filter(Boolean).join(", ")}); the cautious allowance is held`);
  }
  return next;
}

/** The payment page exists: tie the hold to it (it lasts while payable + 15 minutes). */
/** False if a hold could not take the page (it was released meanwhile, e.g. by the emergency stop). */
export async function attachCheckout(env: ReservationsEnv, outcome: ReserveOutcome, checkoutId: string, payableUntilMs: number | null, log: Log = defaultLog): Promise<boolean> {
  if (!outcome.ok || !outcome.keys.length) return true;
  let allAttached = true;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  // Shadow: the hold keeps the length it was made with (the 30-minute page plus grace that
  // enforcement would give it), whatever the real page's lifetime. See "Shadow timing" above.
  const until = outcome.mode === "shadow" ? null : payableUntilMs;
  for (const key of outcome.keys) {
    const r = (await ledger.attach({ idempotencyKey: key }, checkoutId, until).catch((e) => {
      log(`attach ${key}: ${e instanceof Error ? e.message : e}`);
      return null;
    })) as { ok?: boolean } | null;
    if (r && r.ok === false) allAttached = false;
  }
  return allAttached;
}

/**
 * Is this payment page's own reservation genuinely held, on every leg its booking needs? (30-minute payment window,
 * owner request 21 Dec 2026.) The payment page shows "Your journey is reserved for 30 minutes" only when this says
 * so: enforced, each leg held (not yet paid, not lapsed or released) and attached to this very page. Anything else,
 * including the ledger not answering, is "not held", so the wording is never shown without a real reservation.
 * Read-only.
 */
export async function checkoutReservationStatus(
  env: ReservationsEnv,
  input: { reference: string; checkoutId: string; booking: unknown },
  log: Log = defaultLog,
): Promise<{ held: true; payableUntilMs: number | null } | { held: false }> {
  if (reservationsMode(env) !== "enforce" || !input.reference || !input.checkoutId) return { held: false };
  let legs: string[];
  try {
    legs = occupancyClaimsForBooking(input.booking as PaidBookingLikeForJobs, { reference: input.reference }).map((c) => c.leg);
  } catch {
    return { held: false };
  }
  if (!legs.length) return { held: false };
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  let payableUntilMs: number | null = null;
  for (const leg of legs) {
    const r = await ledger.check({ idempotencyKey: checkoutKey(input.reference, leg) }).catch((e) => {
      log(`reservation status ${input.reference}:${leg}: ${e instanceof Error ? e.message : e}`);
      return null;
    });
    if (!r || !r.ok || r.reservation.stage !== "held" || r.reservation.checkoutId !== input.checkoutId) return { held: false };
    const until = r.reservation.payableUntilMs;
    if (typeof until === "number") payableUntilMs = payableUntilMs === null ? until : Math.min(payableUntilMs, until);
  }
  return { held: true, payableUntilMs };
}

/**
 * Stripe has expired this payment page unpaid (checkout.session.expired), so it can no longer be paid: its own
 * still-unpaid holds are let go at once instead of lapsing 15 minutes later (30-minute payment window, 21 Dec 2026).
 * Only entries still `held` AND attached to this very page are released: a page paid or being paid keeps its time,
 * and a newer page under the same reference is never touched. A delayed or repeated event does nothing more.
 */
export async function releaseExpiredCheckout(
  env: ReservationsEnv,
  input: { reference: string; checkoutId: string },
  log: Log = defaultLog,
): Promise<number> {
  if (reservationsMode(env) === "off" || !input.reference || !input.checkoutId) return 0;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  let released = 0;
  for (const leg of ["outbound", "return"]) {
    const r = await ledger.check({ idempotencyKey: checkoutKey(input.reference, leg) }).catch(() => null);
    if (!r || !r.ok || r.reservation.stage !== "held" || r.reservation.checkoutId !== input.checkoutId) continue;
    const out = (await ledger
      .release({ id: r.reservation.id }, "payment page expired unpaid", { onlyIfHeld: true })
      .catch((e) => {
        log(`expired page ${input.reference}:${leg}: ${e instanceof Error ? e.message : e}`);
        return null;
      })) as { ok?: boolean; reservation?: { stage?: string } } | null;
    if (out?.ok && out.reservation?.stage === "released") released++;
  }
  return released;
}

/**
 * The time the payment page may tell the customer their journey is reserved until, or null (no notice). Only when the
 * hold is genuinely held AND knows when its page stops being payable, and that is not before Stripe's own expiry
 * (a minute's tolerance): a hold that would lapse while its page could still be paid never shows the notice
 * (independent review of #1296, finding 1). Pure.
 */
export function reservedUntilForPage(input: {
  status: { held: true; payableUntilMs: number | null } | { held: false };
  stripeExpiresAtMs: number | null;
  nowMs: number;
}): number | null {
  if (!input.status.held || input.status.payableUntilMs === null) return null;
  const held = input.status.payableUntilMs;
  const stripe = input.stripeExpiresAtMs;
  if (stripe !== null && stripe > held + 60_000) return null;
  const until = stripe ?? held;
  return until > input.nowMs ? until : null;
}

/**
 * Which page's holds a signed Stripe event lets go: only checkout.session.expired for a session Stripe reports
 * expired AND unpaid, naming its reference. Anything else: null. Pure (independent review of #1296, finding 2).
 */
export function expiredPageFromStripeEvent(event: {
  type?: string;
  data?: { object?: { object?: string; id?: string; status?: string; payment_status?: string; client_reference_id?: string | null } };
}): { reference: string; checkoutId: string } | null {
  const obj = event.data?.object;
  if (event.type !== "checkout.session.expired" || obj?.object !== "checkout.session") return null;
  if (obj.status !== "expired" || obj.payment_status !== "unpaid") return null;
  const reference = String(obj.client_reference_id ?? "").trim();
  const checkoutId = String(obj.id ?? "").trim();
  if (!reference || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(checkoutId)) return null;
  return { reference, checkoutId };
}

/** No payment page after all (creation failed, replaced or closed): free the time. */
export async function releaseCheckout(env: ReservationsEnv, reference: string, reason: string, log: Log = defaultLog, opts: { onlyIfHeld?: boolean } = {}): Promise<void> {
  if (reservationsMode(env) === "off") return;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  for (const leg of ["outbound", "return"]) {
    await ledger.release({ idempotencyKey: checkoutKey(reference, leg) }, reason, opts).catch((e) => log(`release ${reference}:${leg}: ${e instanceof Error ? e.message : e}`));
  }
}

/** Strict-only exact original cleanup. Unlike legacy best-effort release,
 * a protected/unknown ledger reply is not evidence the slot was released.
 * A definitely absent leg and an already-released/invalidated leg are safe.
 */
export async function releaseStrictUnpaidCheckout(env: ReservationsEnv, reference: string, reason: string, log: Log = defaultLog): Promise<boolean> {
  if (reservationsMode(env) === "off") return true;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  let safe = true;
  for (const leg of LEGS) {
    try {
      const result = await ledger.release({ idempotencyKey: checkoutKey(reference, leg) }, reason, { onlyIfUnpaid: true }) as { ok?: boolean; message?: string };
      if (result?.ok !== true && !(result?.ok === false && result.message === "Reservation not found.")) {
        safe = false; log("Strict unpaid reservation cleanup refused or uncertain");
      }
    } catch {
      safe = false; log("Strict unpaid reservation cleanup unavailable");
    }
  }
  return safe;
}

/**
 * Withdrawn Smart Journey checkouts: their payment pages are closed at once so they can't be paid.
 * (If one was paid in the same moment, the payment is honoured and the owner is alerted.)
 */
async function closePaymentPages(withdrawn: Array<{ checkoutId?: string | null }>, log: Log): Promise<void> {
  for (const r of withdrawn) {
    if (!r.checkoutId || !isStripeCheckoutId(r.checkoutId)) continue;
    await expireStripeCheckoutSession(r.checkoutId).catch((e) => log(`close page ${r.checkoutId}: ${e instanceof Error ? e.message : e}`));
  }
}

/**
 * `conflicts`: everything the owner should hear about. `clashes`: just the payments recorded onto time something else
 * already had (flagged on their entries), as opposed to a payment the ledger refused to record.
 */
export type ConfirmSummary = { confirmed: number; late: number; conflicts: string[]; clashes?: string[]; pagesClosed?: number; retrying?: boolean; cancelledMeanwhile?: boolean };

/** Tests only: stands in for Stripe when pages are closed. */
let pageOpsForTests: PageOps | undefined;
export function setPageOpsForTests(ops: PageOps | undefined): void {
  pageOpsForTests = ops;
}

/**
 * Time just confirmed (paid, re-synced, corrected or restored) that other customers' UNPAID pages still hold:
 * enforced, those pages are closed so they cannot be paid for the same driver (owner decision, 18 Dec 2026).
 * Watch-only never touches a customer's page; it only logs what enforcement would close.
 */
export async function closeOverlappingPages(env: ReservationsEnv, result: unknown, why: string, log: Log = defaultLog): Promise<CloseOutcome | null> {
  const pages = (result as { openPagesToClose?: Array<{ id: string; checkoutId: string | null }> } | null)?.openPagesToClose ?? [];
  if (!pages.length) return null;
  if (reservationsMode(env) !== "enforce") {
    log(`watch-only: ${pages.length} unpaid page(s) overlap time now paid for (${why}); enforcement would close them`);
    return null;
  }
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const release = async (id: string) => ((await ledger.release({ id }, why, { onlyIfHeld: true }).catch(() => null)) as { ok?: boolean } | null)?.ok === true;
  const out = await closeUnpaidPages(pages, release, { ops: pageOpsForTests, log });
  log(`${why}: unpaid overlapping pages closed ${out.closed}, already paid ${out.alreadyPaid} (honoured, flagged), not closed ${out.failed}`);
  return out;
}

/**
 * Exactly once per payment (called from the shared finalisation). A booking paid without a claim
 * (made before reservations, or on a channel that could not reserve) is recorded so its time is
 * protected from then on. A payment that arrived after its hold lapsed, or that clashes, is still
 * honoured: the conflict is returned for the owner.
 */
export async function confirmPaid(
  env: ReservationsEnv,
  input: {
    booking: PaidBookingLikeForJobs;
    checkoutReference: string;
    paymentReference: string;
    driver?: string | null;
    /** Recovery: only these journeys (the ones not covered yet). Default: every journey of the booking. */
    legs?: Array<"outbound" | "return">;
    /**
     * The checkout hold this booking's journey was made under, when it is not the journey's own leg: a Concerts & Events
     * collection is its own one-journey booking ("-J02"), held at checkout as that checkout's return (review of #1246).
     */
    checkoutLeg?: "outbound" | "return";
    /** Recovery is retrying this booking: a failure here keeps the time its recovery note was written (see putMarker). */
    recovering?: boolean;
  },
  log: Log = defaultLog,
): Promise<ConfirmSummary> {
  const summary: ConfirmSummary = { confirmed: 0, late: 0, conflicts: [] };
  if (reservationsMode(env) === "off") return summary;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  // The booking passed in can predate its saved record: payment saves first and may measure the road time
  // then (16 Dec 2026). Use the saved record's road time when the one given has none. The same for a return
  // leg measured on its own at that point (17 Dec 2026): without it the return was reserved as an estimate
  // although the booking held its real time.
  let booking = input.booking;
  const lacksOutbound = !(Number(booking.routeDurationMinutes) > 0) && !parseJourneyDurationMinutes(booking.journeyDuration);
  const lacksReturn = !!booking.returnJourney && !(Number(booking.returnRouteDurationMinutes) > 0);
  if ((lacksOutbound || lacksReturn) && (env as { TRACKING_STORE?: KVNamespace }).TRACKING_STORE) {
    const saved = await getPaidBookingRecord((env as { TRACKING_STORE: KVNamespace }).TRACKING_STORE, input.paymentReference).catch(() => null);
    if (saved && lacksOutbound && Number(saved.routeDurationMinutes) > 0) booking = { ...booking, routeDurationMinutes: saved.routeDurationMinutes, routeDistanceKm: saved.routeDistanceKm };
    if (saved && lacksReturn && Number(saved.returnRouteDurationMinutes) > 0) booking = { ...booking, returnRouteDurationMinutes: saved.returnRouteDurationMinutes };
  }
  // Each journey's claim is confirmed at the time the booking needs NOW (the ledger sets an ordinary booking's
  // entry to it, whatever length its hold was made with: see decidePayment).
  const every = occupancyClaimsForBooking(booking, { reference: input.paymentReference, driver: input.driver });
  const claims = input.legs ? every.filter((c) => input.legs!.includes(c.leg)) : every;
  let unreachable = false;
  for (const c of claims) {
    try {
      const r = (await ledger.confirm({
        // Without a checkout reference (a booking recorded or recovered after payment), the booking's own key is the
        // one looked up, so two recoveries running at once find the same entry instead of making two (18 Dec 2026).
        idempotencyKey: input.checkoutReference ? checkoutKey(input.checkoutReference, c.leg === "outbound" && input.checkoutLeg ? input.checkoutLeg : c.leg) : paidKey(input.paymentReference, c.leg, c.startMs),
        paymentReference: input.paymentReference,
        fallback: { idempotencyKey: paidKey(input.paymentReference, c.leg, c.startMs), kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs, handover: c.handover },
      })) as { ok: boolean; outcome?: string; ownerAlert?: boolean; code?: string };
      const closed = await closeOverlappingPages(env, r, "time paid for by another booking", log);
      if (closed) summary.pagesClosed = (summary.pagesClosed ?? 0) + closed.closed;
      if (r.ok) summary.confirmed++;
      if (r.outcome === "confirmed_late") summary.late++;
      if (r.ownerAlert) {
        const line = `${input.paymentReference} (${c.leg}): ${r.outcome === "confirmed_with_conflict" ? "paid, but the time clashes with another booking" : "paid after its hold lapsed"}`;
        summary.conflicts.push(line);
        (summary.clashes ??= []).push(line);
      }
      // Refused by the ledger itself (not an outage): retrying would not change it, so the owner is told instead.
      if (!r.ok) summary.conflicts.push(`${input.paymentReference} (${c.leg}): paid, but its time could not be recorded (${r.code ?? "refused"}); please check it`);
    } catch (error) {
      unreachable = true;
      log(`confirm ${input.paymentReference}:${c.leg}: ${error instanceof Error ? error.message : error}`);
    }
  }
  // The ledger could not be reached (owner decision, 18 Dec 2026): the payment stands, and the booking goes on the
  // recovery list. Every checkout, amendment and the 5-minute pass works through that list first, and while it
  // can't be done new payments are refused, so the paid time can't be sold twice while its hold lapses.
  if (unreachable) {
    const held = input.checkoutReference && input.checkoutLeg ? { checkoutLeg: input.checkoutLeg } : {};
    if (await markForReconcile(env as StoreEnv, input.paymentReference, { checkoutReference: input.checkoutReference || undefined, windows: every, ...held, keepAt: input.recovering === true, ...bookingJobOf(input.booking) })) summary.retrying = true;
    else summary.conflicts.push(`${input.paymentReference}: paid, but its time could not be recorded or queued for a retry; please check it`);
  }
  // Cancelled while its payment was being confirmed (independent review, 20 Dec 2026): the cancellation let go of the
  // time first, then this confirmation held it again ("late payment, honoured"). The saved record is read once more;
  // if it now says cancelled, the time just confirmed is let go again. Anything unreadable leaves it held, and the
  // hourly repair (repairCancelledBookingTime) looks again.
  // Only a checkout's own confirmation (the race is the website's: the record is saved, then the ledger told). Recovery
  // and the activation backfill confirm what the booking's records say holds time now; for a Booking job marked paid
  // again after a cancellation, the old "cancelled" record under its reference is out of date (#1283's test 24).
  if (summary.confirmed > 0 && input.checkoutReference && !input.recovering && (env as { TRACKING_STORE?: KVNamespace }).TRACKING_STORE) {
    const now = await getPaidBookingRecord((env as { TRACKING_STORE: KVNamespace }).TRACKING_STORE, input.paymentReference).catch(() => null);
    if (now && (now.operationalStatus === "cancelled" || now.status === "cancelled")) {
      // The same release a cancellation makes: another Booking job sharing the reference keeps its time.
      const released = await import("./booking-protection-paths")
        .then(({ releaseCancelledBookingTime }) => releaseCancelledBookingTime(env as never, now as never, "cancelled while its payment was confirmed", log))
        .catch(() => 0);
      log(`confirm ${input.paymentReference}: the booking was cancelled meanwhile; ${released} entr${released === 1 ? "y" : "ies"} let go`);
      summary.cancelledMeanwhile = true;
    }
  }
  return summary;
}

/**
 * An owner-issued quotation has been paid (18 Dec 2026). Its own module records the payment and the booking but
 * never told the ledger, so the hold made at checkout lapsed after the payment page's time and the paid journeys
 * were left unprotected. Its claim is now confirmed like any other payment: never refused, a clash goes to the
 * owner. Harmless if repeated. Never throws.
 *
 * `paymentRecorded`: the payment is verified and recorded although its booking could not be created yet (the booking
 * step is retried). Its time is confirmed now, so it can't lapse with the payment page's hold meanwhile (review of
 * #1246). Without it, a result that is not paid confirms nothing.
 */
export async function confirmQuotationPayment(
  env: ReservationsEnv,
  pending: { checkoutReference?: string; booking?: unknown; isRefundTest?: boolean },
  done: { paid: boolean; paymentReference: string },
  alert: (body: string) => Promise<unknown>,
  opts: { paymentRecorded?: boolean } = {},
): Promise<ConfirmSummary | null> {
  if (!(done.paid || opts.paymentRecorded === true) || !done.paymentReference || !pending.checkoutReference || !pending.booking || pending.isRefundTest) return null;
  try {
    const s = await confirmPaid(env, { booking: pending.booking as PaidBookingLikeForJobs, checkoutReference: pending.checkoutReference, paymentReference: done.paymentReference });
    if (s.conflicts.length) await alert(s.conflicts.join("; ").slice(0, 140)).catch(() => undefined);
    return s;
  } catch {
    return null;
  }
}

/**
 * One existing entry brought to the time its booking needs, by the same ledger rule a payment uses (owner-approved
 * corrections of records made before that rule: journey-duration-resize.ts). The entry is named by its id, so a
 * second entry is never created. Null if the ledger could not be reached.
 */
export async function alignBookingEntry(
  env: ReservationsEnv,
  input: { entryId: string; paymentReference: string; driver: string; vehicle: string; startMs: number; endMs: number; handover?: Handover | null },
): Promise<{ ok: boolean; outcome?: string; ownerAlert?: boolean; resized?: { fromMinutes: number; toMinutes: number }; pagesClosed?: number } | null> {
  if (reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS) return null;
  try {
    const r = (await reservationLedger(env.BOOKING_RESERVATIONS).confirm({
      id: input.entryId,
      paymentReference: input.paymentReference,
      fallback: { idempotencyKey: paidKey(input.paymentReference, "resize", input.startMs), kind: "booking", driver: input.driver, vehicle: input.vehicle, startMs: input.startMs, endMs: input.endMs, ...(input.handover === undefined ? {} : { handover: input.handover }) },
    })) as { ok: boolean; outcome?: string; ownerAlert?: boolean; resized?: { fromMinutes: number; toMinutes: number }; pagesClosed?: number };
    const closed = await closeOverlappingPages(env, r, "protection corrected onto this time");
    return closed ? { ...r, pagesClosed: closed.closed } : r;
  } catch {
    return null;
  }
}

type BookingSnapshot = PaidBookingLikeForJobs & { paymentReference: string; checkoutReference?: string };

export type AmendmentReservation =
  | { ok: true; mode: ReservationsMode; keys: string[] }
  | { ok: false; mode: ReservationsMode; code: "time_taken" | "unavailable"; message: string };

/** Customer-facing wording when a change cannot be made. Nothing is changed and nothing is charged. */
export const AMENDMENT_TAKEN_MESSAGE =
  "Sorry, that new time is no longer available, so your booking has not been changed. Please choose another time, or contact us and we will help.";
export const AMENDMENT_UNAVAILABLE_MESSAGE =
  "We couldn't confirm availability for the new time just now, so your booking has not been changed and nothing has been charged. Please try again in a moment.";

/**
 * A customer amendment: the NEW time is checked and held on the ledger BEFORE the change is saved, so an
 * amendment can never create a double booking (owner decision, 17 Dec 2026). The booking's own current
 * entries never count against it, and they are released only once the change is saved (bookingChanged),
 * so the original time stays protected until then. The hold uses the keys bookingChanged confirms under,
 * so the saved change adopts it. Enforced: refused on a clash, and refused (nothing changed) if the ledger
 * cannot be reached. Watch-only: never refuses; a clash is logged as before.
 */
export async function reserveAmendment(
  env: ReservationsEnv,
  current: BookingSnapshot,
  proposed: BookingSnapshot,
  opts: { holdMinutes?: number } = {},
  log: Log = defaultLog,
): Promise<AmendmentReservation> {
  const mode = reservationsMode(env);
  if (mode === "off") return { ok: true, mode, keys: [] };
  const before = occupancyClaimsForBooking(current, { reference: current.paymentReference });
  const after = occupancyClaimsForBooking(proposed, { reference: proposed.paymentReference });
  const unchanged = (c: OccupancyClaim) => before.some((b) => b.leg === c.leg && b.startMs === c.startMs && b.endMs === c.endMs && b.vehicle === c.vehicle && sameJourney(b, c));
  const recovery = await recoveryBeforePayment(env, mode, log);
  if (!recovery.done && mode === "enforce") {
    log(`enforce amendment ${current.paymentReference}: refused, earlier changes not yet reconciled`);
    return { ok: false, mode, code: "unavailable", message: AMENDMENT_UNAVAILABLE_MESSAGE };
  }
  // A paid booking recovery is still holding: its time stays taken (the booking's own held time never counts).
  const heldBy = overlapsHeld(recovery.holds.filter((h) => h.ref !== current.paymentReference), after.filter((c) => !unchanged(c)));
  if (heldBy) {
    log(`${mode} amendment ${current.paymentReference}: overlaps ${heldBy}, whose time recovery is still holding`);
    if (mode === "enforce") return { ok: false, mode, code: "time_taken", message: AMENDMENT_TAKEN_MESSAGE };
  }
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const held: string[] = [];
  const fail = async (code: "time_taken" | "unavailable", detail: string): Promise<AmendmentReservation> => {
    for (const key of held) await ledger.release({ idempotencyKey: key }, "amendment not made", { onlyIfHeld: true }).catch(() => undefined);
    log(`${mode} amendment ${current.paymentReference}: ${detail}`);
    if (mode === "shadow") return { ok: true, mode, keys: [] };
    return { ok: false, mode, code, message: code === "time_taken" ? AMENDMENT_TAKEN_MESSAGE : AMENDMENT_UNAVAILABLE_MESSAGE };
  };
  for (const c of after.filter((c) => !unchanged(c))) {
    const key = paidKey(proposed.paymentReference, c.leg, c.startMs);
    try {
      const r = await ledger.hold({
        idempotencyKey: key,
        kind: "booking",
        driver: c.driver,
        vehicle: c.vehicle,
        startMs: c.startMs,
        endMs: c.endMs,
        handover: c.handover,
        stage: "held",
        holdMs: (opts.holdMinutes ?? CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES) * 60_000,
        ownPaymentReference: proposed.paymentReference,
      });
      if (!r.ok) return fail(r.code === "time_taken" ? "time_taken" : "unavailable", `${c.leg} ${r.code}: ${r.message}`);
      held.push(key);
    } catch (error) {
      return fail("unavailable", error instanceof Error ? error.message : "ledger error");
    }
  }
  return { ok: true, mode, keys: held };
}

/**
 * A customer abandoned an amendment that was waiting for a top-up payment: its unpaid holds on the new
 * time are let go (only HELD entries under the amendment's keys; never a confirmed booking). Never throws.
 */
export async function releaseAbandonedAmendment(env: ReservationsEnv, current: BookingSnapshot, proposed: BookingSnapshot): Promise<number> {
  if (reservationsMode(env) === "off") return 0;
  let released = 0;
  try {
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
    const claims = occupancyClaimsForBooking(proposed, { reference: proposed.paymentReference });
    if (!claims.length) return 0;
    const keys = new Set(claims.map((c) => paidKey(proposed.paymentReference, c.leg, c.startMs)));
    const listed = await ledger.list(Math.min(...claims.map((c) => c.startMs)), Math.max(...claims.map((c) => c.endMs)));
    for (const r of listed.reservations) {
      if (r.stage !== "held" || !keys.has(String(r.idempotencyKey ?? ""))) continue;
      const out = (await ledger.release({ id: r.id }, "amendment abandoned").catch(() => null)) as { ok?: boolean } | null;
      if (out?.ok) released++;
    }
  } catch {
    // The hold lapses on its own.
  }
  void current;
  return released;
}

/** The amendment was not saved after all: let its holds go. Never throws. */
export async function releaseAmendment(env: ReservationsEnv, outcome: AmendmentReservation | null): Promise<void> {
  if (!outcome?.ok || !outcome.keys.length) return;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  for (const key of outcome.keys) await ledger.release({ idempotencyKey: key }, "amendment not saved", { onlyIfHeld: true }).catch(() => undefined);
}

function isCancelled(b: BookingSnapshot | null | undefined): boolean {
  return Boolean(b && (b.operationalStatus === "cancelled" || b.status === "cancelled" || b.cancelled));
}

/** Every key a booking's claims may have been stored under. */
function keysFor(b: BookingSnapshot, claims: OccupancyClaim[]): string[] {
  const keys = new Set<string>();
  for (const c of claims) {
    if (b.checkoutReference) keys.add(checkoutKey(b.checkoutReference, c.leg));
    keys.add(paidKey(b.paymentReference, c.leg, c.startMs));
  }
  return [...keys];
}

/**
 * A paid booking's entries on the ledger, found by its payment reference. A booking read back
 * from the booking store does not carry the checkout reference its entry was made under at
 * checkout, so keysFor() alone cannot find that entry. Every confirmed entry carries the payment.
 */
async function entriesOfPayment(ledger: ReturnType<typeof reservationLedger>, paymentReference: string, claims: OccupancyClaim[]): Promise<Array<{ id: string; startMs: number; endMs: number; kind?: string }>> {
  if (!paymentReference || !claims.length) return [];
  const listed = await ledger.list(Math.min(...claims.map((c) => c.startMs)), Math.max(...claims.map((c) => c.endMs)));
  return listed.reservations
    .filter((r) => r.paymentReference === paymentReference && r.stage !== "released" && r.stage !== "invalidated")
    .map((r) => ({ id: r.id, startMs: r.startMs, endMs: r.endMs, kind: r.kind }));
}

export type ChangeSummary = { released: number; reclaimed: number; offersWithdrawn: number; smartJourneyBookingsAffected: string[]; clashes: string[] };

/**
 * The owner's phone alert for a clash found outside a payment (a reschedule, or a job coming back
 * to the owner): the same notification a clashing payment sends. Never throws and never blocks.
 */
export async function alertOwnerOfClash(env: ReservationsEnv, lines: string[], log: Log = defaultLog, title = "Check this booking's time"): Promise<void> {
  if (!lines.length) return;
  if (alertHookForTests) {
    alertHookForTests(lines);
    return;
  }
  try {
    const { notifyOwnerPush } = await import("./owner-push");
    await notifyOwnerPush(env as never, {
      category: "bookings",
      title,
      body: lines.join("; ").slice(0, 140),
      url: "/owner/?ui=mobile#bookings",
    });
  } catch (error) {
    log(`clash alert: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * A paid booking was cancelled or its times changed. Its old claims are released (and replaced by
 * new ones for a reschedule), and every unpaid Smart Journey offer or checkout resting on it is
 * withdrawn. Confirmed Smart Journey bookings keep their agreed price; they are returned for the owner.
 * A new time that clashes with another booking is still accepted (as today); the owner is alerted.
 * Never throws: a cancellation or reschedule must not depend on the ledger.
 */
export async function bookingChanged(env: ReservationsEnv, previous: BookingSnapshot | null, current: BookingSnapshot, log: Log = defaultLog): Promise<ChangeSummary> {
  const summary: ChangeSummary = { released: 0, reclaimed: 0, offersWithdrawn: 0, smartJourneyBookingsAffected: [], clashes: [] };
  if (reservationsMode(env) === "off" || !previous) return summary;
  const cancelled = isCancelled(current) && !isCancelled(previous);
  const before = occupancyClaimsForBooking(previous, { reference: previous.paymentReference });
  const after = cancelled ? [] : occupancyClaimsForBooking(current, { reference: current.paymentReference });
  const same = (a: OccupancyClaim[], b: OccupancyClaim[]) => a.length === b.length && a.every((x, i) => x.startMs === b[i].startMs && x.endMs === b[i].endMs && x.vehicle === b[i].vehicle && sameJourney(x, b[i]));
  if (!cancelled && same(before, after)) return summary;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const changedLegs = cancelled ? undefined : LEGS.filter((leg) => claimsKey(before.filter((c) => c.leg === leg)) !== claimsKey(after.filter((c) => c.leg === leg)));
  let told = false;
  try {
    const why = cancelled ? "booking cancelled" : "booking rescheduled";
    const done = new Set<string>();
    // The booking's own entries, found by payment reference, then any stored under its keys.
    const entries = await entriesOfPayment(ledger, previous.paymentReference, before).catch(() => []);
    // Only the journeys that changed are let go and recorded again (independent review of #1286, 20 Dec 2026): a
    // journey left as it was keeps its entry, its accepted driver and its car. Before, every entry of the payment was
    // released and the unchanged journey recorded again on the owner, so a one-journey cancel or move took the other
    // journey off the driver who had accepted it. When an entry can't be told apart (it overlaps a changed and an
    // unchanged journey), everything is done as before.
    const overlapsAny = (e: { startMs: number; endMs: number }, list: OccupancyClaim[]) => list.some((c) => e.startMs < c.endMs && c.startMs < e.endMs);
    const changedBefore = changedLegs ? before.filter((c) => changedLegs.includes(c.leg)) : before;
    const keptBefore = changedLegs ? before.filter((c) => !changedLegs.includes(c.leg)) : [];
    const scoped = keptBefore.length > 0 && !entries.some((e) => overlapsAny(e, keptBefore) && overlapsAny(e, changedBefore));
    const toRelease = scoped ? entries.filter((e) => !overlapsAny(e, keptBefore)) : entries;
    for (const entry of toRelease) {
      const r = (await ledger.release({ id: entry.id }, why).catch(() => null)) as { ok?: boolean } | null;
      if (r?.ok) {
        summary.released++;
        done.add(entry.id);
      }
    }
    for (const key of keysFor(previous, scoped ? changedBefore : before)) {
      const r = (await ledger.release({ idempotencyKey: key }, why).catch(() => null)) as { ok?: boolean; reservation?: { id?: string } } | null;
      if (r?.ok && !done.has(String(r.reservation?.id ?? ""))) summary.released++;
    }
    for (const c of scoped ? after.filter((x) => changedLegs!.includes(x.leg)) : after) {
      const r = (await ledger.confirm({
        idempotencyKey: paidKey(current.paymentReference, c.leg, c.startMs),
        paymentReference: current.paymentReference,
        fallback: { idempotencyKey: paidKey(current.paymentReference, c.leg, c.startMs), kind: "booking", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs, handover: c.handover },
      })) as { ok?: boolean; ownerAlert?: boolean };
      await closeOverlappingPages(env, r, "booking changed onto this time", log);
      if (r?.ok) summary.reclaimed++;
      if (r?.ownerAlert) summary.clashes.push(`${current.paymentReference} (${c.leg}): new time clashes with another booking`);
    }
    // Smart Journey offers name the diary commitment ids: the payment reference and "<ref>:return".
    // Offers resting on a journey: a journey that no longer runs (the booking, or that journey alone, cancelled) is
    // gone for good; a moved one is withdrawn and restored; with the scoped change, an unchanged journey's are left alone.
    const afterLegIds = new Set(after.map((c) => c.legId));
    for (const sourceRef of new Set((scoped ? changedBefore : before).map((c) => c.legId))) {
      const gone = cancelled || !afterLegIds.has(sourceRef);
      const r = await ledger.sourceChanged(sourceRef, gone ? "cancelled" : "rescheduled");
      summary.offersWithdrawn += r.invalidated.length;
      await closePaymentPages(r.invalidated, log);
      summary.smartJourneyBookingsAffected.push(...r.confirmedAffected.map((x) => x.paymentReference ?? x.id));
      if (!gone) await ledger.sourceRestored(sourceRef).catch(() => undefined);
    }
    told = true;
  } catch (error) {
    log(`booking change ${current.paymentReference}: ${error instanceof Error ? error.message : error}`);
    // The ledger could not be told: reconcile before anyone else can book (see reconcilePending). The marker says the
    // booking was changed, so a Smart Journey entry it moved away from is not taken as covering it (reconcileBooking),
    // and which journeys changed (independent review of #1243, round 3): a journey whose time didn't change keeps its
    // Smart Journey entry as it was paid for. A cancellation changes every journey. And whether the booking now needs no
    // time at all (round 4): an out-of-date copy read later still needs its old time, and must not be taken as current.
    await markForReconcile(env as StoreEnv, current.paymentReference, { windows: after, changed: true, ...(changedLegs ? { changedLegs } : {}), cancelled: after.length === 0, ...bookingJobOf(current) });
  }
  // The ledger was told. A recovery note still waiting for this booking (an earlier change that missed the ledger) now
  // records this latest change, so recovery compares later copies of the booking with it (final review of the release:
  // a booking cancelled during an outage and reinstated afterwards kept a note saying "cancelled", and an old copy read
  // in the next minute was taken as current, freeing the reinstated booking's time). Only a note that exists is updated.
  if (told) await noteLatestChangeIfWaiting(env as StoreEnv, current.paymentReference, { windows: after, changed: true, ...(changedLegs ? { changedLegs } : {}), cancelled: after.length === 0, ...bookingJobOf(current) });
  await alertOwnerOfClash(env, summary.clashes, log);
  return summary;
}

/**
 * Another driver accepted a job: the claim (and any offer resting on the owner's drive) moves.
 *
 * Unless that driver is the owner himself (owner decision, 18 Dec 2026): a job he accepts through his own driver
 * profile stays on his time and his car, exactly like a job he never handed out. When that can't be worked out,
 * the job keeps his time too, which can only turn a customer away, never double-book him; but a job already confirmed
 * with that driver is not taken from them, and nothing is flagged or sent (keepOwnersTimeIfUnsure).
 */
export async function driverAssigned(env: ReservationsEnv, booking: BookingSnapshot, leg: "outbound" | "return", accepted: string | DriverIdentity, log: Log = defaultLog): Promise<void> {
  if (reservationsMode(env) === "off") return;
  const identity: DriverIdentity = typeof accepted === "string" ? { name: accepted } : accepted;
  const driverName = String(identity.name ?? "").trim();
  const { ownerDriverVerdict } = await import("./owner-driver-identity");
  const verdict = driverName ? await ownerDriverVerdict((env as StoreEnv).TRACKING_STORE, identity, log) : "owner";
  if (verdict === "owner") {
    await jobReturnedToOwner(env, booking, leg, log, "you accepted it through your own driver profile, but you already have something at that time");
    return;
  }
  if (verdict === "unknown") {
    const applied = await keepOwnersTimeIfUnsure(env, booking, leg, ledgerKey(driverName, OWNER_DRIVER), log).then(
      () => true,
      async (error) => {
        log(`accepted ${booking.paymentReference}:${leg}: ${error instanceof Error ? error.message : error}`);
        // The ledger could not be told: retried like any recovery, with the same care (nothing forced or taken away).
        const legWindows = isCancelled(booking) ? [] : occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).filter((c) => c.leg === leg);
        await markOwnerRecovery(env as StoreEnv, booking.paymentReference, leg, legWindows, { unsureOf: ledgerKey(driverName, OWNER_DRIVER) });
        return false;
      },
    );
    // A take-back still waiting for recovery is superseded by this acceptance, just applied with the same care: its move
    // back to the owner, forced, must not run afterwards (review of #1246, round 3: it took the job from the driver it is
    // confirmed with, flagged it against a booking the owner already had, and alerted him). As for another driver's
    // acceptance, the marker goes; the owner's time is kept wherever keepOwnersTimeIfUnsure keeps it.
    if (applied) await clearOwnerRecovery(env as StoreEnv, booking.paymentReference, leg);
    return;
  }
  await clearOwnerRecovery(env as StoreEnv, booking.paymentReference, leg);
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const claims = occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).filter((c) => c.leg === leg);
  const driver = ledgerKey(driverName, OWNER_DRIVER);
  // Another driver drives their own car: the owner's car and the owner are both free again.
  const vehicle = driver === OWNER_DRIVER ? undefined : `${driver}-car`.slice(0, 60);
  const move = async (ref: { id?: string; idempotencyKey?: string }) => {
    const r = (await ledger.reassign(ref, { driver, ...(vehicle ? { vehicle } : {}) }).catch(() => null)) as { ok?: boolean; code?: string } | null;
    if (r && r.ok === false && r.code === "time_taken") log(`reassign ${booking.paymentReference}:${leg} to ${driver}: that driver is already booked`);
  };
  // This leg's own entries (found by payment reference), then any stored under the booking's keys.
  const entries = await entriesOfPayment(ledger, booking.paymentReference, claims).catch(() => []);
  const exact = entries.filter((e) => claims.some((c) => c.startMs === e.startMs && c.endMs === e.endMs));
  for (const entry of exact.length ? exact : entries) await move({ id: entry.id });
  for (const key of keysFor(booking, claims)) await move({ idempotencyKey: key });
  for (const c of claims) {
    const r = await ledger.sourceChanged(c.legId, "reassigned").catch((e) => {
      log(`reassign offers ${c.legId}: ${e instanceof Error ? e.message : e}`);
      return null;
    });
    if (r) await closePaymentPages(r.invalidated, log);
  }
}

/**
 * A job is the owner's own again: he took it back from another driver, or offered it to someone who
 * has not accepted yet. Its claim returns to the owner and the owner's vehicle. Safe to call after
 * any assignment change: a claim that is already the owner's is left exactly as it is.
 * If the owner already has another booking at that time the ledger cannot show both, so the claim
 * stays where it is and the owner is alerted. Never throws: taking a job back must not depend on
 * the ledger.
 */
export async function jobReturnedToOwner(
  env: ReservationsEnv,
  booking: BookingSnapshot,
  leg: "outbound" | "return",
  log: Log = defaultLog,
  clashText = "this job is yours again, but you already have something at that time",
): Promise<{ moved: number; clashes: string[] }> {
  if (reservationsMode(env) === "off") return { moved: 0, clashes: [] };
  try {
    return await moveJobToOwner(env, booking, leg, log, { clashText });
  } catch (error) {
    log(`job back to owner ${booking.paymentReference}:${leg}: ${error instanceof Error ? error.message : error}`);
    // The ledger could not be told (18 Dec 2026): left as it is, the owner's time would look free. The move goes on
    // the recovery list, which every checkout and the 5-minute pass work through first, refusing new payments
    // until it is done.
    const legWindows = isCancelled(booking) ? [] : occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).filter((c) => c.leg === leg);
    if (!(await markOwnerRecovery(env as StoreEnv, booking.paymentReference, leg, legWindows)))
      await alertOwnerOfClash(env, [`${booking.paymentReference} (${leg}): this job is yours again, but your diary could not be updated; please check it`], log);
    return { moved: 0, clashes: [] };
  }
}

/**
 * A driver accepted a job, but whether it is the owner himself can't be told just now: his account or that driver's
 * profile couldn't be read (review of #1246, round 2: the job was forced onto the owner, flagged against a booking he
 * already had, and he was told he had accepted it through his own driver profile, although it was another driver's and
 * already confirmed with them). Now:
 *   - a journey already confirmed with that driver stays with them: nothing is taken away, flagged or sent;
 *   - any other keeps the owner's time (the fail-safe): it is moved back onto him if he is free then. If he already has
 *     something at that time, that time is held anyway, so nothing is forced onto him, flagged or sent.
 * A ledger error is thrown (the caller puts it on the recovery list).
 */
async function keepOwnersTimeIfUnsure(env: ReservationsEnv, booking: BookingSnapshot, leg: "outbound" | "return", acceptedBy: string, log: Log): Promise<void> {
  if (reservationsMode(env) === "off" || isCancelled(booking)) return;
  const claims = occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).filter((c) => c.leg === leg);
  if (!claims.length) return;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const listed = await ledger.list(Math.min(...claims.map((c) => c.startMs)), Math.max(...claims.map((c) => c.endMs)));
  const mine = listed.reservations.filter((r) => r.paymentReference === booking.paymentReference && r.stage !== "released" && r.stage !== "invalidated");
  const exact = mine.filter((e) => claims.some((c) => c.startMs === e.startMs && c.endMs === e.endMs));
  for (const entry of exact.length ? exact : mine) {
    if (entry.driver === acceptedBy) {
      log(`accepted ${booking.paymentReference}:${leg}: whether it is the owner can't be told just now; it stays with ${acceptedBy}, with whom it is confirmed`);
      continue;
    }
    const claim = claims.find((c) => c.startMs === entry.startMs && c.endMs === entry.endMs) ?? claims[0];
    if (entry.driver === claim.driver && entry.vehicle === claim.vehicle) continue;
    const r = (await ledger.reassign({ id: entry.id }, { driver: claim.driver, vehicle: claim.vehicle })) as { ok?: boolean; code?: string };
    if (!r?.ok) log(`accepted ${booking.paymentReference}:${leg}: left where it is (${r?.code ?? "not moved"}); the owner's time then is held already`);
  }
}

/** The move itself. A ledger error is thrown, so callers can tell it did not happen (and recovery can retry it). */
async function moveJobToOwner(
  env: ReservationsEnv,
  booking: BookingSnapshot,
  leg: "outbound" | "return",
  log: Log,
  opts: { clashText?: string },
): Promise<{ moved: number; clashes: string[] }> {
  const out = { moved: 0, clashes: [] as string[] };
  if (reservationsMode(env) === "off" || isCancelled(booking)) return out;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  // The owner's own claim for this leg: the driver and vehicle the booking would have taken.
  const claims = occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).filter((c) => c.leg === leg);
  if (!claims.length) return out;
  const from = Math.min(...claims.map((c) => c.startMs));
  const to = Math.max(...claims.map((c) => c.endMs));
  const listed = await ledger.list(from, to);
  const mine = listed.reservations.filter((r) => r.paymentReference === booking.paymentReference && r.stage !== "released" && r.stage !== "invalidated");
  const exact = mine.filter((e) => claims.some((c) => c.startMs === e.startMs && c.endMs === e.endMs));
  for (const entry of exact.length ? exact : mine) {
    const claim = claims.find((c) => c.startMs === entry.startMs && c.endMs === entry.endMs) ?? claims[0];
    if (entry.driver === claim.driver && entry.vehicle === claim.vehicle) continue;
    // A paid job coming back is a fact: it always moves to the owner (forced), so the owner's time is never
    // left looking free. A clash with something else at that time is flagged and the owner is alerted.
    const r = (await ledger.reassign({ id: entry.id }, { driver: claim.driver, vehicle: claim.vehicle, force: true })) as { ok?: boolean; code?: string; conflictIds?: string[] };
    if (r?.ok) out.moved++;
    if (r?.ok && r.conflictIds?.length) out.clashes.push(`${booking.paymentReference} (${leg}): ${opts.clashText ?? "this job is yours again, but you already have something at that time"}`);
    if (!r?.ok) log(`job back to owner ${booking.paymentReference}:${leg}: ${r?.code ?? "not moved"}`);
  }
  // The owner's drive exists again, so later offers may rest on it. Only a "reassigned" mark is lifted.
  for (const c of claims) {
    if (listed.invalidSources.some((s) => s.sourceRef === c.legId && s.reason === "reassigned")) await ledger.sourceRestored(c.legId).catch(() => undefined);
  }
  await alertOwnerOfClash(env, out.clashes, log);
  return out;
}

// ── Manual journeys and activation ────────────────────────────────────────────────────────────


export const MANUAL_SYNC_KEY = "smart-journey:ledger-sync:v1";
export const MANUAL_SYNC_DAYS = 60;
/** Commitments that take the owner's time (planned empty drives are available, not taken). */
const PROTECTING_KINDS = new Set(["external_booking", "personal", "school_run", "repositioning"]);

/** The same airports at each end. A drop-off moved off the airport keeps its time but no longer hands over there. */
function sameJourney(a: OccupancyClaim, b: OccupancyClaim): boolean {
  return (a.handover?.from ?? null) === (b.handover?.from ?? null) && (a.handover?.to ?? null) === (b.handover?.to ?? null);
}

type StoreEnv = ReservationsEnv & { TRACKING_STORE?: KVNamespace };

/** A booking's journeys as one comparable string (leg, time and vehicle of each). */
const claimsKey = (claims: OccupancyClaim[]) =>
  claims
    .map((c) => `${c.leg}|${c.startMs}|${c.endMs}|${c.vehicle}${c.handover ? `|${c.handover.from ?? ""}>${c.handover.to ?? ""}` : ""}`)
    .sort()
    .join(",");

/**
 * One paid booking brought into line with the ledger: an entry left at a time the booking moved away from is
 * released, and the booking's current journeys are recorded once (17 Dec 2026). `strict`: ledger errors are
 * thrown rather than skipped, so a caller can tell the reconciliation did not happen.
 *
 * `changed`: the booking was changed (moved or cancelled) while the ledger couldn't be told, so a Smart Journey entry
 * may no longer be where the booking is; `changedLegs`, when known, says which journeys changed (the others are judged
 * as paid for). `changedMeanwhile` in the result: the stored booking changed while this ran (an owner edit), so nothing
 * was released and the caller tries again from the new record (independent review of #1243, round 2).
 *
 * `stored`: reads the booking as it is stored now, for a booking that has no paid booking record (a job marked paid in
 * Booking jobs). Without it the paid booking record is read; a booking with neither is never taken as unchanged, so
 * nothing of it is released (review of #1246). `checkoutLeg`: the checkout hold its journey was made under (confirmPaid).
 *
 * `marker`: when its recovery note was written and the times it remembers. With it, `staleRecord` in the result: the
 * booking record read may be an out-of-date copy (KV can serve one for a minute or so after a change), so nothing was
 * done and the caller tries again later (independent review of #1243, round 3; see recordMayBeOutOfDate below).
 *
 * `strict`: a clash found before a later step fails is kept on the error thrown (`clashes`), so it is still reported.
 */
export async function reconcileBooking(
  env: StoreEnv,
  ledger: ReturnType<typeof reservationLedger>,
  b: BookingSnapshot & { checkoutReference?: string },
  nowMs: number,
  strict: boolean,
  opts: {
    changed?: boolean;
    changedLegs?: Leg[];
    marker?: { atMs: number; windows?: HeldWindow[]; cancelled?: boolean };
    stored?: () => Promise<BookingSnapshot | null>;
    checkoutLeg?: "outbound" | "return";
  } = {},
): Promise<{ claimed: number; staleReleased: number; clashes: string[]; restored: number; reductions: string[]; changedMeanwhile: boolean; staleRecord: boolean }> {
  const out = { claimed: 0, staleReleased: 0, clashes: [] as string[], restored: 0, reductions: [] as string[], changedMeanwhile: false, staleRecord: false };
  /** Payments recorded onto time something else already had: kept if a later step fails (round 3). */
  const flagged: string[] = [];
  const claims = isCancelled(b) ? [] : occupancyClaimsForBooking(b, { reference: b.paymentReference }).filter((c) => c.endMs > nowMs);
  const span = [...claims, { startMs: nowMs, endMs: nowMs + 183 * 86_400_000 } as OccupancyClaim];
  /** `timeToldAtMs`: when the ledger last set the entry's time or stage (a driver change or an attached page sets neither). */
  type Entry = { id: string; startMs: number; endMs: number; handover?: Handover | null; kind?: string; key: string; updatedAtMs: number; timeToldAtMs: number };
  const sjHoldKey = b.checkoutReference ? checkoutKey(b.checkoutReference, "outbound") : "";
  // Every entry of this payment in the next half year (one left at the OLD time need not overlap the new one), and the
  // Smart Journey hold of the checkout it was paid through (not confirmed yet if the payment missed the ledger; in any
  // stage, so a retry after it was let go never confirms it again through the checkout's key).
  const readEntries = async (): Promise<{ mine: Entry[]; sjHold: Entry[] }> => {
    const all = (await ledger.list(Math.min(...span.map((c) => c.startMs)), Math.max(...span.map((c) => c.endMs)))).reservations;
    const entry = (r: (typeof all)[number]): Entry => ({
      id: r.id,
      startMs: r.startMs,
      endMs: r.endMs,
      handover: r.handover,
      kind: r.kind,
      key: String(r.idempotencyKey ?? ""),
      updatedAtMs: Number(r.updatedAtMs) || 0,
      timeToldAtMs: timeToldAt(r),
    });
    return {
      mine: all.filter((r) => r.paymentReference === b.paymentReference && r.stage !== "released" && r.stage !== "invalidated").map(entry),
      sjHold: all.filter((r) => !!sjHoldKey && r.idempotencyKey === sjHoldKey && r.kind === "smart_journey" && !r.paymentReference).map(entry),
    };
  };
  const first = strict ? await readEntries() : await readEntries().catch(() => ({ mine: [] as Entry[], sjHold: [] as Entry[] }));
  const listed = first.mine;
  const overlaps = (e: { startMs: number; endMs: number }, c: { startMs: number; endMs: number }) => e.startMs < c.endMs && c.startMs < e.endMs;
  // A leg's ride runs from its pickup to the end of its journey: its claim without the safety margins.
  const margin = OCCUPANCY_DEFAULTS.safetyMarginMinutes * 60_000;
  // A Smart Journey entry holds the commitment its fare was offered on, which the ledger never resizes. While a journey
  // is as it was paid, that entry covers it (its interval can be tighter than the ordinary window). Once the journey
  // was changed, it covers it only if it covers its whole ride (independent review of #1243, round 2: an old commitment
  // that merely overlapped a moved booking left the end of the new ride unprotected). Only the journeys that changed
  // are judged that way (round 3: the outbound of a booking whose return alone moved was swapped for an ordinary
  // window, flagged against a neighbour, and its Smart Journey sources lost). Not known which: every journey.
  type Span = { startMs: number; endMs: number; kind?: string };
  const legChanged = (c: OccupancyClaim) => opts.changed === true && (!opts.changedLegs || opts.changedLegs.includes(c.leg));
  const sjCovers = (e: Span, c: OccupancyClaim) =>
    e.kind === "smart_journey" && (legChanged(c) ? e.startMs <= c.startMs + margin && e.endMs >= c.endMs - margin : overlaps(e, c));
  const coversClaim = (e: Span, c: OccupancyClaim) => (e.kind === "smart_journey" ? sjCovers(e, c) : overlaps(e, c));
  const covers = (e: Entry) => claims.some((c) => coversClaim(e, c));
  /**
   * KV is eventually consistent (independent review of #1243, round 3): for a minute or so after a booking is saved,
   * another location can still serve the copy from before. Recovery reading such a copy would record the old time and
   * release the new one (a change the ledger has already been told about), or clear its note without recording a time
   * the booking moved to while the ledger was down. The ledger, unlike KV, is always current, so the record is checked
   * against it: it may be out of date if, within the last few minutes,
   *   (a) the ledger was told of a change to this booking after its note was written, at a time this record doesn't
   *       need (a checkout's own entry doesn't count: a booking change never moves one, it only releases it), or
   *   (b) the note was written with times this record doesn't have, and no change the ledger was told of since then
   *       explains the difference.
   * Then nothing is done for this booking on this pass (nothing recorded, nothing released, no alert), and payments
   * wait while enforced. Once the copies have settled, the record is trusted again.
   *
   * Times are compared whole, start AND end (independent review of #1243, round 4: compared by start alone, a drop-off
   * moved further away during an outage, 30 minutes' drive becoming 120, matched the old copy's start; recovery took the
   * old 09:30–11:00 entry as covering the booking and cleared its note, so 11:00–12:30 was never held). A note saying
   * the booking was cancelled remembers no time at all, so an old copy that still needs one disagrees with it (round 4:
   * the cancellation was never applied). Only a change of an entry's time or stage counts as the ledger being told of a
   * change: a driver accepting or taking back the job doesn't (round 4: moving it back to the owner in the same pass
   * made the old entry look newly told, as if it explained the old copy).
   */
  const holdsWhole = (e: Span, c: OccupancyClaim) => (e.kind === "smart_journey" ? sjCovers(e, c) : e.startMs <= c.startMs && e.endMs >= c.endMs);
  const windowsKey = (xs: Array<{ startMs: number; endMs: number }>) =>
    xs
      .map((x) => `${x.startMs}-${x.endMs}`)
      .sort()
      .join(",");
  const recordMayBeOutOfDate = (): boolean => {
    const m = opts.marker;
    if (!strict || !m) return false;
    const recent = (ms: number) => nowMs - ms < RECORD_SETTLE_MS;
    const toldAt = (e: Entry) => (e.key.startsWith("chk:") ? -Infinity : e.timeToldAtMs);
    const markedAt = Number.isFinite(m.atMs) ? m.atMs : -Infinity;
    if (listed.some((e) => toldAt(e) > markedAt && recent(toldAt(e)) && !claims.some((c) => holdsWhole(e, c)))) return true;
    if (!Number.isFinite(m.atMs) || !recent(m.atMs)) return false;
    const remembered = m.cancelled ? [] : (m.windows ?? []).filter((w) => w.endMs > nowMs);
    if (!m.cancelled && !remembered.length) return false;
    if (windowsKey(remembered) === windowsKey(claims)) return false;
    // A record that needs no time at all (it reads as cancelled) while the note remembers times: not trusted until the
    // copies settle (final review of the release: with no journeys to check, every() was always true, so an old
    // "cancelled" copy of a booking reinstated meanwhile was taken as current and its time was freed).
    if (!claims.length) return true;
    return !claims.every((c) => listed.some((e) => toldAt(e) >= m.atMs && holdsWhole(e, c)));
  };
  if (recordMayBeOutOfDate()) {
    out.staleRecord = true;
    return out;
  }
  // Entries left at a time the booking moved away from (owner decision, 18 Dec 2026: released automatically, but
  // ONLY once the booking's new time is recorded and verified in the ledger; until then the old protection stays).
  const stale = listed.filter((x) => !covers(x));
  const staleIds = new Set(stale.map((x) => x.id));
  const firstIds = new Set([...first.mine, ...first.sjHold].map((x) => x.id));
  /** The stored booking still needs exactly the journeys this pass worked from (an owner edit can land meanwhile). */
  const stillAsRead = async (): Promise<boolean> => {
    if (!opts.stored && !env.TRACKING_STORE) return true; // nothing stored to compare with (the activation pass on bookings it was given)
    const stored = opts.stored
      ? await opts.stored().catch(() => null)
      : ((await getPaidBookingRecord(env.TRACKING_STORE!, b.paymentReference).catch(() => null)) as BookingSnapshot | null);
    if (!stored) return false;
    const now = isCancelled(stored) ? [] : occupancyClaimsForBooking(stored, { reference: b.paymentReference }).filter((c) => c.endMs > nowMs);
    return claimsKey(now) === claimsKey(claims);
  };
  // Released only if stale in the FIRST listing and still stale in a fresh one taken after the new time is verified:
  // recording the new time can move an old entry onto it (a payment confirmed through its checkout's own entry: R1),
  // and an entry made meanwhile (an owner edit recording the booking's new time while this ran) was never stale
  // (independent review of #1243, round 2). If the stored booking changed while this ran, nothing is released: the
  // caller keeps the booking on the recovery list and the next pass works from its new record.
  const releaseStale = async () => {
    if ((strict || staleIds.size) && !(await stillAsRead())) {
      out.changedMeanwhile = true;
      return;
    }
    if (!staleIds.size && !strict) return;
    const current = strict ? (await readEntries()).mine : await readEntries().then((x) => x.mine, () => null);
    if (!current) return; // can't be read: the old protection stays (a later pass retries)
    // The ledger's own view of a change made while this ran (round 3): the re-read above can return the same
    // out-of-date copy of the booking. An entry of this payment that this pass didn't make (everything it records is
    // at a time the booking needs), at a time this record doesn't need, means the booking was changed meanwhile.
    if (strict && current.some((x) => !firstIds.has(x.id) && !covers(x))) {
      out.changedMeanwhile = true;
      return;
    }
    for (const e of current.filter((x) => staleIds.has(x.id) && !covers(x))) {
      const r = (await (strict ? ledger.release({ id: e.id }, "booking moved while the ledger was unavailable") : ledger.release({ id: e.id }, "booking moved while the ledger was unavailable").catch(() => null))) as { ok?: boolean } | null;
      if (r?.ok) out.staleReleased++;
    }
  };
  if (!claims.length) {
    // A cancelled booking: nothing replaces its time.
    await releaseStale();
    return out;
  }
  const replaced = async (): Promise<boolean> => {
    const work = async () => {
      await restoreOrRecord();
      return verifyCovered();
    };
    try {
      if (await work()) return true;
    } catch (error) {
      // Strict callers are told; the activation pass (not strict) carries on with the other bookings and this one
      // is retried (independent review, 19 Dec 2026: before, a failed read-back stopped the whole pass).
      if (!stale.length && strict) throw error;
    }
    if (!stale.length) {
      // Retries keep the time the recovery note was written (independent review, 20 Dec 2026), as the branch below does.
      await markForReconcile(env, b.paymentReference, { windows: claims, keepAt: strict });
      return false;
    }
    // Not recorded and verified: the old time stays protected, the owner is told, and the booking stays on the
    // list the next checkout or pass works through first (an automatic retry).
    if (stale.length) {
      // One alert per booking while it waits (the retry runs at every checkout until it succeeds).
      const waiting = await env.TRACKING_STORE?.get(`${RECONCILE_PREFIX}${b.paymentReference}`).catch(() => null);
      if (!waiting) await alertOwnerOfClash(env, [`${b.paymentReference}: the booking's new time could not be confirmed after an outage; its old time is still held. Retrying automatically.`], defaultLog);
      // Entries at a time it moved away from: the booking was changed (which journeys, if its note said; otherwise
      // every one). Recovery retrying keeps the time its note was written (see putMarker).
      await markForReconcile(env, b.paymentReference, { windows: claims, changed: true, ...(opts.changed && opts.changedLegs ? { changedLegs: opts.changedLegs } : {}), keepAt: strict, ...bookingJobOf(b) });
    }
    return false;
  };
  const fmtShort = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
  async function restoreOrRecord(): Promise<void> {
    // Start time AND length are checked (owner decision, 18 Dec 2026). An entry at the right time that does not
    // cover the whole journey (it starts late or ends early) is grown at once: missing protection is restored
    // from the confirmed booking. Time an entry holds beyond what the booking needs is never cut here: it is
    // reported for the owner's approval (the corrections route), because a reduction frees time for others.
    const record: OccupancyClaim[] = [];
    const offSmartJourney: OccupancyClaim[] = [];
    for (const c of claims) {
      const mine = listed.filter((e) => overlaps(e, c));
      if (mine.some((e) => sjCovers(e, c))) continue;
      // A Smart Journey entry is never grown (the ledger never resizes one): only an ordinary entry is.
      const ordinary = mine.filter((e) => e.kind !== "smart_journey");
      if (!ordinary.length) {
        // A journey moved off its Smart Journey commitment is recorded as an ordinary one (recordOffSmartJourney).
        const offSj = legChanged(c) && c.leg === "outbound" && (listed.some((e) => e.kind === "smart_journey") || first.sjHold.length > 0);
        (offSj ? offSmartJourney : record).push(c);
        continue;
      }
      const e = ordinary.sort((x, y) => Math.min(y.endMs, c.endMs) - Math.max(y.startMs, c.startMs) - (Math.min(x.endMs, c.endMs) - Math.max(x.startMs, c.startMs)))[0];
      const want = { startMs: Math.min(e.startMs, c.startMs), endMs: Math.max(e.endMs, c.endMs) };
      // The journey changed ends (off the airport, say) without changing its time: the entry must not go on handing over there.
      const otherJourney = e.handover !== undefined && ((e.handover?.from ?? null) !== (c.handover?.from ?? null) || (e.handover?.to ?? null) !== (c.handover?.to ?? null));
      if (want.startMs !== e.startMs || want.endMs !== e.endMs || otherJourney) {
        const r = strict
          ? await alignBookingEntry(env, { entryId: e.id, paymentReference: b.paymentReference, driver: c.driver, vehicle: c.vehicle, ...want, handover: c.handover })
          : await alignBookingEntry(env, { entryId: e.id, paymentReference: b.paymentReference, driver: c.driver, vehicle: c.vehicle, ...want, handover: c.handover }).catch(() => null);
        if (!r?.ok) {
          if (strict) throw new Error("missing protection could not be restored");
          record.push(c);
          continue;
        }
        out.restored++;
        if (r.ownerAlert) {
          const line = `${b.paymentReference} (${c.leg}): protection restored, but the time clashes with another booking`;
          out.clashes.push(line);
          flagged.push(line);
        }
      }
      if (want.startMs !== c.startMs || want.endMs !== c.endMs) {
        out.reductions.push(
          `${b.paymentReference} (${c.leg}): reserved ${fmtShort(want.startMs)}–${fmtShort(want.endMs)}, the booking needs ${fmtShort(c.startMs)}–${fmtShort(c.endMs)}. Reducing it needs the owner's approval.`,
        );
      }
    }
    out.claimed += claims.length - record.length - offSmartJourney.length;
    if (!record.length && !offSmartJourney.length) return;
    if (strict) {
      // Probe first, so an unreachable ledger is reported rather than swallowed by confirmPaid.
      await ledger.list(nowMs, nowMs + 60_000);
    }
    for (const c of offSmartJourney) await recordOffSmartJourney(c);
    if (!record.length) return;
    // Only the journeys not covered yet (round 2): a covered journey confirmed again under another key would be a second
    // entry for it, flagged as a clash with itself.
    const s = await confirmPaid(env, {
      booking: b,
      checkoutReference: b.checkoutReference ?? "",
      paymentReference: b.paymentReference,
      legs: record.map((c) => c.leg),
      ...(opts.checkoutLeg ? { checkoutLeg: opts.checkoutLeg } : {}),
      recovering: strict,
    });
    out.claimed += s.confirmed;
    out.clashes.push(...s.conflicts);
    flagged.push(...(s.clashes ?? []));
    if (strict && s.confirmed < record.length) throw new Error("not all journeys could be recorded");
  }
  /**
   * A journey moved off its Smart Journey commitment while the ledger couldn't be told (round 2). The ledger never
   * resizes a Smart Journey entry, and a second entry over it would be flagged as a clash with itself. So, as for a
   * customer amendment, the new time is held first (the booking's own entries don't count against it), then the
   * commitment it moved off is let go, then the new time is confirmed. If another booking has the new time meanwhile,
   * the payment still stands: it is recorded with the clash flagged for the owner.
   */
  async function recordOffSmartJourney(c: OccupancyClaim): Promise<void> {
    const key = paidKey(b.paymentReference, c.leg, c.startMs);
    const fallback = { idempotencyKey: key, kind: "booking" as const, driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs, handover: c.handover };
    const held = await ledger.hold({
      ...fallback,
      stage: "held",
      holdMs: (CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES) * 60_000,
      ownPaymentReference: b.paymentReference,
      ...(sjHoldKey ? { replacesKeys: [sjHoldKey] } : {}),
    });
    if (!held.ok && held.code !== "time_taken") throw new Error(`${c.leg}: the new time could not be held (${held.code})`);
    for (const e of new Map([...listed, ...first.sjHold].filter((e) => e.kind === "smart_journey" && overlaps(e, c)).map((e) => [e.id, e])).values()) {
      const r = (await ledger.release({ id: e.id }, "booking moved off its Smart Journey time")) as { ok?: boolean } | null;
      if (!r?.ok) throw new Error(`${c.leg}: the Smart Journey time it moved off could not be let go`);
    }
    const r = (await ledger.confirm({ idempotencyKey: key, paymentReference: b.paymentReference, fallback })) as { ok: boolean; ownerAlert?: boolean; code?: string };
    await closeOverlappingPages(env, r, "booking changed onto this time");
    if (!r.ok) throw new Error(`${c.leg}: the new time could not be recorded (${r.code ?? "refused"})`);
    out.claimed++;
    if (r.ownerAlert) {
      const line = `${b.paymentReference} (${c.leg}): new time clashes with another booking`;
      out.clashes.push(line);
      flagged.push(line);
    }
  }
  /** Read back: every journey of the booking is covered by a confirmed entry of this payment. */
  async function verifyCovered(): Promise<boolean> {
    const now = (await ledger.list(Math.min(...claims.map((c) => c.startMs)), Math.max(...claims.map((c) => c.endMs)))).reservations.filter(
      (r) => r.paymentReference === b.paymentReference && (r.stage === "confirmed" || r.stage === "processing"),
    );
    return claims.every((c) => now.some((r) => (r.kind === "smart_journey" ? sjCovers(r, c) : r.startMs <= c.startMs && r.endMs >= c.endMs)));
  }
  try {
    if (await replaced()) await releaseStale();
    else if (strict) throw new Error("the booking's new time could not be confirmed; its old time is still held");
  } catch (error) {
    // A payment already recorded onto time something else had stays flagged on its entry, and a later pass finds that
    // journey covered and records nothing more for it. So the clash travels with the error, for the owner's alert
    // (independent review of #1243, round 3: it was lost when a later journey failed).
    throw withClashes(error, flagged);
  }
  return out;
}

/** An error carrying the clashes found before it (see reconcileBooking). */
function withClashes(error: unknown, clashes: string[]): unknown {
  if (!clashes.length) return error;
  const e = error instanceof Error ? error : new Error(String(error));
  return Object.assign(e, { clashes: [...clashes] });
}
const clashesOf = (error: unknown): string[] => {
  const c = (error as { clashes?: unknown } | null)?.clashes;
  return Array.isArray(c) ? c.filter((x): x is string => typeof x === "string") : [];
};

/**
 * How long a booking record read from KV may still be an older copy after a change elsewhere. KV serves a cached value
 * at other locations for about a minute after it changes; this leaves a wide margin. See reconcileBooking.
 */
const RECORD_SETTLE_MS = 5 * 60_000;

/** Ledger events that change neither an entry's time nor its stage: a driver accepting or taking back the job, a page attached. */
const UNTIMED_EVENTS = new Set(["reassigned", "checkout_attached"]);
/** When the ledger last set an entry's time or stage (see reconcileBooking): its newest event other than those. */
function timeToldAt(r: { updatedAtMs?: unknown; history?: Array<{ atMs?: unknown; event?: unknown }> }): number {
  const history = Array.isArray(r.history) ? r.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (!UNTIMED_EVENTS.has(String(history[i]?.event ?? ""))) return Number(history[i]?.atMs) || 0;
  }
  return Number(r.updatedAtMs) || 0;
}

const RECONCILE_PREFIX = "reservations:reconcile:";

/**
 * Golf bookings (owner decision, 18 Dec 2026: protect them whether or not one falls in the trial). A golf booking
 * is saved as one booking per journey, by bank transfer or cash ("Paid another way") or online, and none of
 * those journeys used to reach the ledger: the owner's time was left open until the hourly check reported it.
 * Each journey is now recorded as a confirmed booking the moment it is saved. Add-only: protection that is
 * missing is added or grown, nothing is ever shortened (reductions stay with the owner, as everywhere else).
 * A paid booking is never refused: a clash is recorded and the owner is alerted. If the ledger cannot be
 * reached, the journey goes on the list every checkout works through first (reconcilePending), so it is
 * retried automatically, and the owner is told once. Never throws.
 */
export async function protectPaidJourneys(
  env: ReservationsEnv,
  bookings: Array<PaidBookingLikeForJobs & { paymentReference: string }>,
  nowMs = Date.now(),
  log: Log = defaultLog,
): Promise<{ recorded: number; retrying: string[]; clashes: string[] } | null> {
  if (reservationsMode(env) === "off" || !bookings.length) return null;
  const out = { recorded: 0, retrying: [] as string[], clashes: [] as string[] };
  let ledger: ReturnType<typeof reservationLedger>;
  try {
    ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  } catch {
    return null;
  }
  for (const b of bookings) {
    try {
      const r = await reconcileBooking(env as StoreEnv, ledger, b as BookingSnapshot, nowMs, true);
      out.recorded += r.claimed + r.restored;
      out.clashes.push(...r.clashes);
    } catch (error) {
      log(`protect ${b.paymentReference}: ${error instanceof Error ? error.message : error}`);
      await markForReconcile(env as StoreEnv, b.paymentReference);
      out.retrying.push(b.paymentReference);
    }
  }
  const alerts = [...out.clashes];
  if (out.retrying.length) alerts.push(`${out.retrying.join(", ")}: not yet protected (reservations unavailable); retrying automatically`);
  await alertOwnerOfClash(env, alerts, log);
  return out;
}

/**
 * A booking change the ledger could not be told about (it was unreachable). The booking is put on a list
 * that every new checkout and customer amendment works through first (reconcilePending), so its new time is
 * protected before anyone else can take it, without waiting for the hourly pass. Never throws.
 */
/**
 * Like markForReconcile, but proves the marker was stored by reading it back. Returns false if it could not be
 * stored (callers must then report that the booking was NOT marked). 17 Dec 2026. Merged into the marker like any
 * other write (independent review of #1243, round 2: it replaced the note, and with it the times the marker held).
 */
export async function markForReconcileChecked(env: StoreEnv, paymentReference: string): Promise<boolean> {
  const key = `${RECONCILE_PREFIX}${paymentReference}`;
  try {
    const written = await putMarker(env, key, {});
    return !!written && readNote(await env.TRACKING_STORE!.get(key)).at === written.at;
  } catch {
    return false;
  }
}

/** A time a recovery marker keeps held while its booking can't be recovered (start and end, London instants in ms). */
type HeldWindow = { startMs: number; endMs: number };

/**
 * What a recovery marker remembers besides the booking: when the change it recovers was missed (`at`), the checkout its
 * hold was made under, the times the booking needs (so they can still be held if its record is missing or its recovery
 * stays stuck), whether the booking was changed while the ledger couldn't be told and which journeys (`changedLegs`;
 * absent: every journey), whether the last change missed left the booking needing no time at all (`cancelled`: a
 * cancellation, or a no-show), how often recovery has failed while the ledger answered and since when, clashes found
 * while recovering it that the owner is still to be told about, and when each alert was sent: recovery not done yet
 * (`alertedAt`), the booking not recorded yet, recovery stuck, a clash. Each alert is sent at most once.
 */
type ReconcileNote = {
  at?: string;
  checkoutReference?: string;
  /** The checkout's hold this booking's journey was made under, when not its own leg (confirmPaid's checkoutLeg). */
  checkoutLeg?: "outbound" | "return";
  windows?: HeldWindow[];
  changed?: boolean;
  changedLegs?: Leg[];
  cancelled?: boolean;
  /**
   * A booking job marked paid again under this (new) reference: the reference it held its time under before, and the
   * times it held there, so only its own entries there are let go once it holds its time here (review of #1246, round 2).
   */
  previousReference?: string;
  previousWindows?: HeldWindow[];
  /** An owner marker for a job a driver accepted when it couldn't be told whether it was the owner: that driver's key. */
  unsureOf?: string;
  /** A job marked paid in Booking jobs (it has no paid booking record): recovered from the job itself. */
  bookingJobId?: string;
  failures?: number;
  firstFailedAt?: string;
  clashes?: string[];
  alertedAt?: string;
  unrecordedAlertedAt?: string;
  stuckAlertedAt?: string;
  clashAlertedAt?: string;
};

type MarkerNote = {
  checkoutReference?: string;
  checkoutLeg?: "outbound" | "return";
  windows?: HeldWindow[];
  changed?: boolean;
  changedLegs?: Leg[];
  /** Set by a booking change (true: it needs no time any more; false: it does again); absent: as it was. */
  cancelled?: boolean;
  keepAt?: boolean;
  previousReference?: string;
  previousWindows?: HeldWindow[];
  /** Owner markers only: set (or, with null, cleared) on every write. */
  unsureOf?: string | null;
  bookingJobId?: string;
};

/** A recovery note that is already waiting for this booking takes this note's details; none is created (see bookingChanged). */
async function noteLatestChangeIfWaiting(env: StoreEnv, paymentReference: string, note: MarkerNote): Promise<void> {
  const store = env.TRACKING_STORE;
  if (!store) return;
  const key = `${RECONCILE_PREFIX}${paymentReference}`;
  if (!(await store.get(key).catch(() => null))) return;
  await putMarker(env, key, note);
}

export async function markForReconcile(env: StoreEnv, paymentReference: string, note: MarkerNote = {}): Promise<boolean> {
  return (await putMarker(env, `${RECONCILE_PREFIX}${paymentReference}`, note)) !== null;
}

/** A marker lasts 14 days from its last write, and never ends less than a day after the last time it holds. */
const MARKER_TTL_SECONDS = 14 * 86_400;
function markerTtl(note: ReconcileNote, nowMs = Date.now()): number {
  // Round 2: times held for a paid booking with no record lapsed 14 days after the last write, even if still ahead.
  const lastEnd = Math.max(0, ...(note.windows ?? []).map((w) => w.endMs));
  return Math.max(MARKER_TTL_SECONDS, Math.ceil((lastEnd + 86_400_000 - nowMs) / 1000));
}

/**
 * A marker is (re)written keeping everything an earlier one remembered (its checkout, its times, its failures, the
 * alerts sent). If the earlier one can't be read (tried twice), a note carrying the booking's times is still written,
 * as those are what recovery needs; a note without times is not, as it could replace times the marker holds with none
 * (independent review of #1243, round 2). Returns what was written, or null.
 *
 * Changed journeys add up across writes (absent on either side: every journey). `at` records when a change was missed;
 * recovery retrying a booking (`keepAt`) is not a new missed change, so it keeps the time already there (round 3:
 * recovery compares it with when the ledger was last told of a change; see reconcileBooking).
 */
async function putMarker(env: StoreEnv, key: string, note: MarkerNote): Promise<ReconcileNote | null> {
  try {
    const store = env.TRACKING_STORE;
    if (!store) return null;
    const windows = (note.windows ?? []).filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.endMs > w.startMs).map((w) => ({ startMs: w.startMs, endMs: w.endMs }));
    const read = () => store.get(key).then(readNote, () => undefined);
    const before = (await read()) ?? (await read());
    if (!before && !windows.length) return null;
    const legsOf = (n: { changed?: boolean; changedLegs?: Leg[] } | undefined): Leg[] | null =>
      !n?.changed ? [] : Array.isArray(n.changedLegs) ? n.changedLegs.filter((l) => LEGS.includes(l)) : null;
    const was = legsOf(before);
    const adding = legsOf(note);
    const changedLegs = was === null || adding === null ? null : LEGS.filter((l) => was.includes(l) || adding.includes(l));
    const changed = before?.changed === true || note.changed === true;
    const { changedLegs: _earlier, unsureOf: _unsure, cancelled: wasCancelled, ...kept } = before ?? {};
    void _earlier;
    const unsureOf = note.unsureOf === undefined ? _unsure : note.unsureOf;
    const previousWindows = (note.previousWindows ?? []).filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.endMs > w.startMs).map((w) => ({ startMs: w.startMs, endMs: w.endMs }));
    // The latest booking change says whether the booking still needs time (round 4: a cancellation wasn't recorded).
    const cancelled = note.cancelled ?? wasCancelled === true;
    const value: ReconcileNote = {
      ...kept,
      at: note.keepAt && before?.at ? before.at : new Date(Date.now()).toISOString(),
      ...(note.checkoutReference ? { checkoutReference: note.checkoutReference } : {}),
      ...(note.checkoutLeg ? { checkoutLeg: note.checkoutLeg } : {}),
      ...(windows.length ? { windows } : {}),
      ...(changed ? { changed: true } : {}),
      ...(changed && changedLegs ? { changedLegs } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(note.previousReference ? { previousReference: note.previousReference, previousWindows } : {}),
      ...(unsureOf ? { unsureOf } : {}),
      ...(note.bookingJobId ? { bookingJobId: note.bookingJobId } : {}),
    };
    await store.put(key, JSON.stringify(value), { expirationTtl: markerTtl(value) });
    return value;
  } catch {
    // Not queued: the caller tells the owner, and the hourly self-check reports the booking as unprotected.
    return null;
  }
}

/** Owner recovery markers: `reservations:reconcile:owner:<paymentReference>:<leg>`. */
const OWNER_RECOVERY_TAG = "owner:";

/**
 * A job that should be the owner's again could not be moved back (ledger unreachable): retried like any recovery.
 * `unsureOf`: it was accepted by this driver while it couldn't be told whether that is the owner; it is then retried with
 * the same care (keepOwnersTimeIfUnsure), unless a later write says the job is his for certain.
 */
export async function markOwnerRecovery(env: StoreEnv, paymentReference: string, leg: "outbound" | "return", windows: HeldWindow[] = [], opts: { unsureOf?: string } = {}): Promise<boolean> {
  return (await putMarker(env, `${RECONCILE_PREFIX}${OWNER_RECOVERY_TAG}${paymentReference}:${leg}`, { windows, unsureOf: opts.unsureOf ?? null })) !== null;
}

/** Another driver now has the job for real: a pending move back to the owner is no longer wanted. */
async function clearOwnerRecovery(env: StoreEnv, paymentReference: string, leg: "outbound" | "return"): Promise<void> {
  await env.TRACKING_STORE?.delete(`${RECONCILE_PREFIX}${OWNER_RECOVERY_TAG}${paymentReference}:${leg}`).catch(() => undefined);
}

/** Older markers hold just a time; newer ones a small JSON note. */
function readNote(raw: string | null): ReconcileNote {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as ReconcileNote) : { at: raw };
  } catch {
    return { at: raw };
  }
}

/**
 * Bookings recovered per call (each is several ledger and KV calls). Markers left over that may still matter make the
 * call report "not done", so enforcement refuses; the next call goes on with them. Markers whose booking isn't recorded
 * yet aren't counted (they only hold their times). Most markers read per call: beyond that, what the rest need can't be
 * known, so the call is not done.
 */
/** Set when a change to the owner's journeys was saved but its ledger sync failed (18 Dec 2026). */
export const MANUAL_SYNC_RETRY_KEY = "reservations:manual-sync-retry";

/**
 * A journey change whose ledger sync failed is synced again here, from the journeys in the ledger and their
 * version (so it can never undo a newer sync). Runs with the pending pass before every checkout and amendment.
 * True when nothing was waiting or the retry succeeded. Never throws.
 */
export async function retryManualSync(env: StoreEnv, nowMs = Date.now(), log: Log = defaultLog): Promise<boolean> {
  const store = env.TRACKING_STORE;
  if (!store || !env.BOOKING_RESERVATIONS || reservationsMode(env) === "off") return true;
  try {
    if (!(await store.get(MANUAL_SYNC_RETRY_KEY))) return true;
    const doc = await readManualJourneys(env);
    if (!doc.fromLedger) return false; // never sync from a copy that could be out of date
    const { expandManualJourneys, addDays } = await import("../shared/smart-journey-records");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(nowMs));
    await syncManualJourneys(env, expandManualJourneys(doc.items, addDays(today, -1), addDays(today, 61)), nowMs, log, doc.version);
    await store.delete(MANUAL_SYNC_RETRY_KEY);
    log(`owner journeys: an earlier failed ledger sync was retried and succeeded (version ${doc.version})`);
    return true;
  } catch (error) {
    log(`owner journeys: retry of a failed ledger sync failed again: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

const RECONCILE_BATCH = 20;
const RECONCILE_READ_LIMIT = 200;
/** Most list pages followed per call (a page can come back empty while deleted keys are still counted). */
const RECONCILE_LIST_PAGES = 10;
/**
 * A booking whose recovery keeps failing although the ledger answers (a fault a retry can't fix) stops pausing
 * every payment after this long and this many tries: from then on only ITS times are refused, and the owner is told.
 * Only tries made while the ledger answers count (independent review of #1243, round 2).
 */
const STUCK_AFTER_MS = 15 * 60_000;
const STUCK_AFTER_FAILURES = 3;

/** The alerts a recovery marker records, each sent at most once (see ReconcileNote). */
type AlertKind = "alertedAt" | "unrecordedAlertedAt" | "stuckAlertedAt" | "clashAlertedAt";

export type RecoveryState = {
  /**
   * false: recovery isn't finished (an outage, an unreadable list or marker, a booking that may still matter that this
   * call didn't get to, a booking record that may be out of date) — refuse.
   */
  done: boolean;
  /** Times that stay refused although recovery is otherwise finished: a booking whose record is missing, or stuck. */
  holds: Array<HeldWindow & { ref: string }>;
};

/** Tests only: the owner's phone alert is sent through this instead. */
let alertHookForTests: ((lines: string[]) => void) | undefined;
export function setAlertHookForTests(hook: ((lines: string[]) => void) | undefined): void {
  alertHookForTests = hook;
}

/**
 * Works through bookings waiting to be reconciled (owner rule, 18 Dec 2026: if recovery fails, refuse bookings rather
 * than risk double-booking him).
 *
 *   done = false   an outage, an unreadable list, or a booking that may still matter waiting beyond this call's share of
 *                  work: the caller refuses every new payment while enforced, so a new booking can never take a time a
 *                  missed change needed. The next call goes on from there (round 3: a first batch that could never be
 *                  finished used to block the rest for good).
 *   holds          a booking whose record is missing (e.g. a quotation payment waiting for the owner's review), or whose
 *                  recovery keeps failing although the ledger answers: only ITS times are refused, so one fault a
 *                  retry can't fix never pauses every payment for days. The owner is told. One whose times aren't
 *                  known (nothing remembered, its record unreadable) holds nothing extra once stuck: its existing
 *                  reservation stays on the ledger, other payments continue, and the owner is told to check it.
 *   cleared        a marker with nothing left to protect (every time it remembers, and its booking's, has passed).
 *
 * `alert`: only the scheduled pass tells the owner (each alert once per booking), so checkouts running at the same
 * moment never send the same alert twice.
 *
 * A marker is only ever changed on top of what it holds at that moment (KV has no compare-and-swap, so it is read
 * again just before each write); one that can't be read is never written over or removed, and one rewritten while
 * this pass ran (a newer change) is kept for the next pass.
 */
export async function recoverPending(env: StoreEnv, nowMs = Date.now(), log: Log = defaultLog, opts: { alert?: boolean } = {}): Promise<RecoveryState> {
  // An owner's journey whose protection is still waiting (#1231) counts like a booking waiting to be recovered: while
  // enforced, a payment is refused until it is protected (independent review, 19 Dec 2026).
  const manual = await manualSyncRecovery(env, nowMs, log, opts.alert === true);
  const state = await recoverBookings(env, nowMs, log, opts);
  if (!manual.ok) return { ...state, done: false };
  return manual.holds.length ? { ...state, holds: [...state.holds, ...manual.holds] } : state;
}

type ManualRetryNote = { since: string; failures: number; alertedAt?: string };

/**
 * The owner's-journeys retry, narrowed like a stuck booking (independent reviews, 20 Dec 2026). A retry that keeps
 * failing used to refuse every payment for up to 14 days with no alert. Now:
 *   - while it is new (under 3 failures, or under 15 minutes): every payment is refused, as before;
 *   - once stuck, and only if the ledger can still be READ: the times of his journeys as the ledger holds them stay
 *     refused (the ledger's own list, never the KV copy, which can miss a change whose answer was lost); other times
 *     can be booked again. If the ledger can't be read, everything stays refused.
 *   - the scheduled pass alerts Colin once when it becomes stuck.
 * Never throws.
 */
async function manualSyncRecovery(env: StoreEnv, nowMs: number, log: Log, alert: boolean): Promise<{ ok: boolean; holds: Array<HeldWindow & { ref: string }> }> {
  if (await retryManualSync(env, nowMs, log)) return { ok: true, holds: [] };
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, holds: [] };
  try {
    const raw = await store.get(MANUAL_SYNC_RETRY_KEY);
    if (!raw) return { ok: true, holds: [] };
    let note: ManualRetryNote;
    try {
      const parsed = JSON.parse(raw) as Partial<ManualRetryNote>;
      note = { since: String(parsed.since ?? ""), failures: Number(parsed.failures) || 0, ...(parsed.alertedAt ? { alertedAt: String(parsed.alertedAt) } : {}) };
    } catch {
      note = { since: raw, failures: 0 }; // older plain timestamp
    }
    if (!Number.isFinite(Date.parse(note.since))) note.since = new Date(nowMs).toISOString();
    note.failures += 1;
    const stuck = note.failures >= STUCK_AFTER_FAILURES && nowMs - Date.parse(note.since) >= STUCK_AFTER_MS;
    const doc = stuck ? await readManualJourneys(env).catch(() => null) : null;
    const readable = !!doc && doc.fromLedger;
    if (stuck && alert && !note.alertedAt) {
      const watchOnly = reservationsMode(env) !== "enforce";
      await alertOwnerOfClash(env as never, [
        watchOnly
          ? "Your diary journeys couldn't be re-protected after a change (watch-only: nothing is refused). Please check your diary."
          : readable
            ? "Your diary journeys aren't fully protected yet. Customers can't book over them, but please check your diary."
            : "Your diary journeys can't be checked right now, so online bookings are paused. Please check your diary.",
      ], log, "Check your diary").catch(() => undefined);
      note.alertedAt = new Date(nowMs).toISOString();
    }
    await store.put(MANUAL_SYNC_RETRY_KEY, JSON.stringify(note), { expirationTtl: 14 * 86_400 }).catch(() => undefined);
    if (!stuck || !readable || !doc) return { ok: false, holds: [] };
    const { expandManualJourneys, addDays } = await import("../shared/smart-journey-records");
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(nowMs));
    const holds: Array<HeldWindow & { ref: string }> = [];
    for (const c of expandManualJourneys(doc.items, addDays(today, -1), addDays(today, MANUAL_SYNC_DAYS + 1))) {
      const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
      if (!startMs || startMs < nowMs - 86_400_000) continue;
      const { fromMs, endMs } = manualClaimWindow(c, startMs);
      holds.push({ startMs: fromMs, endMs, ref: `manual:${c.id}` });
    }
    log(`owner journeys: re-sync stuck (${note.failures} failures since ${note.since}); ${holds.length} journey time(s) kept refused from the ledger's list, others bookable`);
    return { ok: true, holds };
  } catch {
    return { ok: false, holds: [] };
  }
}

async function recoverBookings(env: StoreEnv, nowMs: number, log: Log, opts: { alert?: boolean }): Promise<RecoveryState> {
  const store = env.TRACKING_STORE;
  if (!store || reservationsMode(env) === "off") return { done: true, holds: [] };
  const keys: string[] = [];
  let complete = false;
  try {
    let cursor: string | undefined;
    for (let page = 0; page < RECONCILE_LIST_PAGES; page++) {
      const listed = (await store.list({ prefix: RECONCILE_PREFIX, ...(cursor ? { cursor } : {}) })) as { keys: Array<{ name: string }>; list_complete?: boolean; cursor?: string };
      keys.push(...listed.keys.map((k) => k.name));
      if (listed.list_complete !== false || !listed.cursor) {
        complete = true;
        break;
      }
      cursor = listed.cursor;
    }
  } catch (error) {
    // Whether anything is waiting can't be known: treat it as waiting (refuse rather than risk a double booking).
    log(`recovery list unreadable: ${error instanceof Error ? error.message : error}`);
    return { done: false, holds: [] };
  }
  const holds: RecoveryState["holds"] = [];
  // More waiting than one call can even read: what the rest need can't be known, so not done (refuse).
  let done = complete && keys.length <= RECONCILE_READ_LIMIT;
  if (!keys.length) return { done, holds };
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const iso = new Date(nowMs).toISOString();
  /** One change applied to the marker as it is NOW (read again first). Null if it can't be read, is gone, or isn't saved. */
  const update = async (key: string, change: (n: ReconcileNote) => ReconcileNote): Promise<ReconcileNote | null> => {
    const raw = await store.get(key).catch(() => undefined);
    if (raw === undefined || raw === null) return null; // unreadable: left as it is; gone: recovered meanwhile, never recreated
    const latest = readNote(raw);
    const next = change(latest);
    if (JSON.stringify(next) === JSON.stringify(latest)) return latest;
    return store.put(key, JSON.stringify(next), { expirationTtl: markerTtl(next, nowMs) }).then(
      () => next,
      () => null,
    );
  };
  /** Each alert at most once per booking: recorded before it is sent, and not sent if it can't be recorded (the next pass tries again). */
  const tell = async (key: string, kind: AlertKind, line: string): Promise<boolean> => {
    if (!opts.alert) return false;
    let first = false;
    const saved = await update(key, (n) => {
      if (n[kind]) return n;
      first = true;
      const next: ReconcileNote = { ...n };
      next[kind] = iso;
      return next;
    });
    if (first && saved) await alertOwnerOfClash(env, [line], log);
    return !!saved;
  };
  /** A recovered booking's marker is removed, unless a newer change was recorded on it meanwhile (the next pass recovers that). */
  const clear = async (key: string, seen: ReconcileNote) => {
    const raw = await store.get(key).catch(() => undefined);
    if (raw === undefined || (raw !== null && readNote(raw).at !== seen.at)) return;
    await store.delete(key).catch(() => undefined);
  };
  const addClashes = (n: ReconcileNote, lines: string[]): ReconcileNote => ({ ...n, clashes: [...new Set([...(n.clashes ?? []), ...lines])].slice(0, 6) });
  const enforced = reservationsMode(env) === "enforce";
  /** Recovery keeps failing although the ledger answers (see STUCK_AFTER_MS): only its own times stay refused. */
  const stuckBy = (n: ReconcileNote) => (n.failures ?? 0) >= STUCK_AFTER_FAILURES && nowMs - Date.parse(n.firstFailedAt ?? "") >= STUCK_AFTER_MS;
  /** Every time it remembers has ended (round 3). */
  const allPassed = (n: ReconcileNote) => !!n.windows?.length && n.windows.every((w) => w.endMs <= nowMs);
  /**
   * Nothing is left to protect: every time the marker remembers has ended, and so has every journey of its booking (when
   * it could be read). Any later time the booking has came from a change the ledger was told of, or that change's own
   * marker would remember it.
   */
  const over = (n: ReconcileNote, booking: BookingSnapshot | null) =>
    allPassed(n) && !(booking && !isCancelled(booking) && occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).some((c) => c.endMs > nowMs));
  /** The times a marker keeps held when its booking can't be recovered: what it remembers, else what the booking needs. */
  const heldTimes = (n: ReconcileNote, booking: BookingSnapshot | null): HeldWindow[] =>
    n.windows?.length
      ? n.windows
      : booking && !isCancelled(booking)
        ? occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).map((c) => ({ startMs: c.startMs, endMs: c.endMs }))
        : [];
  // What each marker remembers is read first (independent review of #1243, round 3), so the work can be ordered: one
  // batch of markers that can't be finished (stuck, or waiting for a booking record) always came first, so the rest were
  // never reached and every payment stayed paused for good. Now the work that may still matter goes first, oldest
  // first; then stuck ones (a retry might fix them; meanwhile only their own times are refused); then markers whose
  // times have all passed. A marker that can't be read is left exactly as it is (round 2: one failed read wiped the
  // times it held): nothing is written over it, and this call is not done.
  type Waiting = { key: string; ref: string; ownerLeg: string[] | null; note: ReconcileNote };
  const waiting: Waiting[] = [];
  for (const key of keys.slice(0, RECONCILE_READ_LIMIT)) {
    const rest = key.slice(RECONCILE_PREFIX.length);
    const ownerLeg = rest.startsWith(OWNER_RECOVERY_TAG) ? rest.slice(OWNER_RECOVERY_TAG.length).split(":") : null;
    const ref = ownerLeg ? ownerLeg[0] : rest;
    let raw: string | null;
    try {
      raw = await store.get(key);
    } catch (error) {
      log(`reconcile ${ref}: its marker can't be read (${error instanceof Error ? error.message : error}); left as it is for the next pass`);
      done = false;
      continue;
    }
    if (raw === null) continue; // recovered meanwhile
    waiting.push({ key, ref, ownerLeg, note: readNote(raw) });
  }
  const rank = (n: ReconcileNote) => (allPassed(n) ? 2 : stuckBy(n) ? 1 : 0);
  const atOf = (n: ReconcileNote) => {
    const t = Date.parse(n.at ?? "");
    return Number.isFinite(t) ? t : 0;
  };
  waiting.sort((a, b) => rank(a.note) - rank(b.note) || atOf(a.note) - atOf(b.note) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let budget = RECONCILE_BATCH;
  /** Booking jobs, read at most once per call, to tell whether one's reference is shared (bookingJobForRecovery). */
  const jobsSeen: { all?: Promise<unknown[]> } = {};
  for (const { key, ref, ownerLeg, note } of waiting) {
    let booking: (BookingSnapshot & { checkoutReference?: string }) | null = null;
    /** How to read the booking back when it is a job marked paid in Booking jobs (it has no paid booking record). */
    let stored: (() => Promise<BookingSnapshot | null>) | undefined;
    try {
      booking = (await getPaidBookingRecord(store, ref)) as (BookingSnapshot & { checkoutReference?: string }) | null;
      // A cancelled paid record whose Booking job (named by the marker) was marked paid again since: the customer paid
      // after all, so the time under the reference is the job's, and the job is recovered, not the cancelled booking
      // (independent review of #1291, S-2: recovery read the old cancelled record and let the re-paid job's time go).
      // When that can't be read, the job is recovered too: its time is kept.
      if (booking && note.bookingJobId) {
        const paths = await import("./booking-protection-paths");
        if (await paths.bookingJobPaidSinceCancellation(store, booking, ref, note.bookingJobId).catch(() => true)) booking = null;
      }
      // No paid booking record: a job the owner marked paid in Booking jobs is recovered from the job itself, like any
      // booking (review of #1246, round 2: it never was, and he was told its booking wasn't recorded yet).
      const job = booking || !note.bookingJobId ? null : await (await import("./booking-protection-paths")).bookingJobForRecovery(store, ref, note.bookingJobId, jobsSeen);
      if (job?.booking) {
        booking = job.booking;
        stored = job.stored;
      } else if (job?.gone) {
        // The job no longer holds this time (cancelled, or marked paid again under another reference, whose own steps
        // look after it): nothing is left here to protect.
        log(`reconcile ${ref}: its booking job no longer holds this time; cleared`);
        await clear(key, note);
        continue;
      } else if (job?.behind && !over(note, null)) {
        // Its record is behind its driver job (saving it failed when the driver job was moved; the owner was told then).
        // Nothing is worked out from the record meanwhile: the times the marker remembers stay held, as does whatever
        // the ledger has, until the owner saves the job again on the Driver page.
        log(`reconcile ${ref}: its Booking jobs record is behind its driver job; its times stay held until it is saved again`);
        holds.push(...(note.windows ?? []).map((w) => ({ ...w, ref })));
        continue;
      }
      if (!booking) {
        // Its times have all passed: nothing is left to hold, so it is cleared quietly (round 3; it used to stay for 14 days).
        if (over(note, null)) {
          log(`reconcile ${ref}: no booking record and its times have passed; cleared`);
          await clear(key, note);
          continue;
        }
        // No booking record (yet): its times stay held from what the marker remembers, until the record appears (the
        // next pass then recovers it) or the times have passed. Without remembered times nothing can be held: the
        // owner is told and the marker is cleared. Booking jobs sharing this reference (from before references were
        // checked) can't be told apart, so theirs are held in the same way, and he is told that instead.
        const shared = job?.sharedReference === true;
        if (note.windows?.length) {
          holds.push(...note.windows.map((w) => ({ ...w, ref })));
          await tell(
            key,
            "unrecordedAlertedAt",
            shared
              ? `${ref}: more than one booking job uses this reference, so its reservation can't be recovered automatically. Its time stays held; please check them.`
              : `${ref}: paid, but its booking isn't recorded yet. Its time stays held until it is; please check it.`,
          );
          continue;
        }
        // (Left for the scheduled pass, which tells him: a checkout clearing it first meant he was never told.)
        if (!opts.alert) continue;
        const line = shared
          ? `${ref}: more than one booking job uses this reference, so a reservation waiting for recovery can't be put right automatically; please check them.`
          : `${ref}: a reservation waiting for recovery has no booking record; please check it.`;
        if (await tell(key, "unrecordedAlertedAt", line)) await clear(key, note);
        continue;
      }
      if (budget <= 0) {
        // This call's share of work is done (round 3). One that may still matter keeps the call from being done, so
        // payments wait (the next call picks it up); a stuck one keeps only its own times held; one whose times have
        // all passed can wait.
        if (stuckBy(note)) holds.push(...heldTimes(note, booking).map((w) => ({ ...w, ref })));
        else if (!over(note, booking)) done = false;
        continue;
      }
      budget--;
      let clashes: string[] = [];
      if (ownerLeg) {
        // A job that became the owner's again while the ledger was unreachable: put it back on him now. One accepted by a
        // driver who may or may not be him (unsureOf) is retried with the same care: nothing forced or taken away.
        const leg = ownerLeg[1] === "return" ? "return" : "outbound";
        if (note.unsureOf) await keepOwnersTimeIfUnsure(env, booking, leg, note.unsureOf, log);
        else await moveJobToOwner(env, booking, leg, log, {});
      } else {
        // A booking job marked paid again under this new reference (review of #1246, round 2): its new time is held
        // first (its entries under the old reference don't count against it), then its own entries under the old
        // reference are let go (never another booking's that shares it), then its time is recorded under this one below.
        if (note.previousReference) {
          const paths = await import("./booking-protection-paths");
          await holdBookingChange(env, { paymentReference: note.previousReference } as BookingSnapshot, booking, nowMs);
          await paths.releaseOldReferenceEntries(env, store, { reference: note.previousReference, windows: note.previousWindows ?? [], newReference: ref }, log);
        }
        const withCheckout = note.checkoutReference && !booking.checkoutReference ? { ...booking, checkoutReference: note.checkoutReference } : booking;
        // A Concerts & Events collection adopts the checkout's return hold it was paid through (review of #1246), rather
        // than a second entry beside that hold being flagged as a clash with the booking's own hold.
        const heldAs = note.checkoutLeg && withCheckout.checkoutReference === note.checkoutReference ? { checkoutLeg: note.checkoutLeg } : {};
        const r = await reconcileBooking(env, ledger, withCheckout, nowMs, true, {
          changed: note.changed === true,
          changedLegs: note.changedLegs,
          marker: { atMs: Date.parse(note.at ?? ""), windows: note.windows, cancelled: note.cancelled === true },
          ...heldAs,
          ...(stored ? { stored } : {}),
        });
        if (r.restored) log(`reconcile ${ref}: missing protection restored on ${r.restored} journey(s)`);
        // Reported, never applied: the daily check lists it too, and the owner approves any reduction.
        for (const line of r.reductions) log(`reconcile: ${line}`);
        clashes = r.clashes;
        if (r.changedMeanwhile || r.staleRecord) {
          // The booking changed while this ran (an owner edit), or the copy read may be older than a change the ledger
          // already has (round 3): nothing was released, it stays on the list, and the next pass works from its
          // current record (independent review of #1243, round 2). No alert: this settles by itself.
          log(
            r.staleRecord
              ? `reconcile ${ref}: the booking record read may be older than a change the ledger already has; it is recovered on a later pass`
              : `reconcile ${ref}: the booking changed while it was being recovered; it is recovered again on the next pass`,
          );
          done = false;
          if (clashes.length) await update(key, (n) => addClashes(n, clashes));
          continue;
        }
      }
      // A payment recorded onto time another booking already holds is flagged on its entry, and the owner is told once,
      // by the scheduled pass (round 2: he was never told). A checkout that recovers it leaves the marker for that pass.
      if ((clashes.length || note.clashes?.length) && !note.clashAlertedAt && !over(note, booking)) {
        const pending = clashes.length ? (await update(key, (n) => addClashes(n, clashes)))?.clashes : note.clashes;
        if (!opts.alert || !pending?.length) continue;
        if (!(await tell(key, "clashAlertedAt", pending.join("; ")))) continue;
      }
      await clear(key, note);
    } catch (error) {
      log(`reconcile ${ref}: ${error instanceof Error ? error.message : error}`);
      // Nothing is left to protect, whatever went wrong (round 3).
      if (over(note, booking)) {
        await clear(key, note);
        continue;
      }
      // An outage, or a fault a retry can't fix? Only the second may narrow the refusal, and only after a while: tries
      // made while the ledger is unreachable don't count (round 2: after a long outage, the first glitch narrowed it).
      const reachable = await ledger.list(nowMs, nowMs + 60_000).then(
        () => true,
        () => false,
      );
      const known = heldTimes(note, booking);
      // A clash found before the failure (round 3): kept for the owner's alert once the booking is recovered.
      const found = clashesOf(error);
      const counted = (n: ReconcileNote): ReconcileNote => ({
        ...(found.length ? addClashes(n, found) : n),
        ...(reachable ? { failures: Math.min((n.failures ?? 0) + 1, STUCK_AFTER_FAILURES), firstFailedAt: n.firstFailedAt ?? iso } : {}),
        ...(!n.windows?.length && known.length ? { windows: known } : {}),
      });
      const next = (await update(key, counted)) ?? counted(note);
      const windows = next.windows ?? [];
      const stuck = reachable && (next.failures ?? 0) >= STUCK_AFTER_FAILURES && nowMs - Date.parse(next.firstFailedAt ?? iso) >= STUCK_AFTER_MS;
      if (stuck) {
        // Only its own times stay refused. With none known (nothing remembered, its record unreadable) nothing extra is
        // held, so one booking can't pause every payment for good: its existing reservation stays, and the owner is told.
        holds.push(...windows.map((w) => ({ ...w, ref })));
        await tell(
          key,
          "stuckAlertedAt",
          windows.length
            ? `${ref}: its reservation can't be recovered automatically. Its time stays held and other bookings continue; please check it.`
            : `${ref}: its reservation can't be recovered automatically and its time isn't known, so other bookings continue. Please check it now.`,
        );
      } else {
        done = false;
        const effect = enforced ? "so new online payments are paused until it is" : "(watch-only: nothing is refused)";
        await tell(key, "alertedAt", `${ref}: its reservation could not be recovered yet, ${effect}. Retrying automatically.`);
      }
    }
  }
  return { done, holds };
}

/** As recoverPending; true when nothing waiting stops new payments (held times aside). */
export async function reconcilePending(env: StoreEnv, nowMs = Date.now(), log: Log = defaultLog): Promise<boolean> {
  return (await recoverPending(env, nowMs, log)).done;
}

/**
 * Recovery run by a customer's checkout or amendment before its time is held. Only while enforced, when its outcome can
 * refuse the payment. Watch-only never refuses, so the customer's page doesn't wait for it (independent review of
 * #1243, round 4: every live checkout read up to 200 recovery notes and their bookings first); the 5-minute pass does
 * the work instead.
 */
async function recoveryBeforePayment(env: ReservationsEnv, mode: ReservationsMode, log: Log): Promise<RecoveryState> {
  return mode === "enforce" ? recoverPending(env as StoreEnv, Date.now(), log) : { done: true, holds: [] };
}

/** A new claim that overlaps a time recovery is still holding. */
function overlapsHeld(holds: RecoveryState["holds"], spans: Array<{ startMs: number; endMs: number }>): string | null {
  for (const h of holds) if (spans.some((s) => s.startMs < h.endMs && h.startMs < s.endMs)) return h.ref;
  return null;
}

/**
 * The 5-minute pass (18 Dec 2026): recovery runs even when nobody is checking out, so a missed confirmation or a
 * change made during an outage is put right within minutes of the ledger coming back. It is the only caller that
 * alerts the owner. Inert while reservations are off. Never throws.
 */
/**
 * Paid bookings reserved before the same-airport rule (23 Dec 2026): the airports each journey starts and ends at are
 * filled in once, from the booking, so the next customer can be taken after them. No time, stage or price changes, and a
 * booking that can't be read or no longer has exactly the reserved time keeps the full margins. Never throws.
 */
export async function recordMissingHandovers(env: StoreEnv, nowMs = Date.now(), log: Log = defaultLog): Promise<number> {
  if (reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS || !env.TRACKING_STORE) return 0;
  let recorded = 0;
  try {
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
    const missing = (await ledger.list(nowMs, nowMs + 400 * 86_400_000)).reservations.filter((r) => r.live && r.stage === "confirmed" && r.kind === "booking" && r.handover === undefined && r.paymentReference && !String(r.idempotencyKey).startsWith("manual:"));
    for (const r of missing.slice(0, 40)) {
      const booking = (await getPaidBookingRecord(env.TRACKING_STORE, r.paymentReference!)) as BookingSnapshot | null;
      const claim = booking && !isCancelled(booking) ? occupancyClaimsForBooking(booking, { reference: booking.paymentReference }).find((c) => c.startMs === r.startMs && c.endMs === r.endMs) : null;
      // Not readable, or not as reserved, just now: left alone with its full margins, and looked at again next time.
      if (!claim) continue;
      if ((await ledger.recordHandover({ id: r.id, startMs: r.startMs, endMs: r.endMs, handover: claim.handover })).ok) recorded++;
    }
    if (recorded) log(`same-airport rule: ${recorded} earlier reservation(s) completed`);
  } catch (error) {
    log(`same-airport rule: ${error instanceof Error ? error.message : error}`);
  }
  return recorded;
}

/** The owner's same-airport gap saved to the ledger. False if it could not be (the caller then saves nothing). */
export async function saveSameAirportGap(env: ReservationsEnv, minutes: number): Promise<boolean> {
  if (!env.BOOKING_RESERVATIONS) return true;
  return reservationLedger(env.BOOKING_RESERVATIONS).setSameAirportGap(minutes).then((r) => r.ok === true, () => false);
}

export async function scheduledReconcile(env: StoreEnv, nowMs = Date.now(), log: Log = defaultLog): Promise<void> {
  try {
    await recoverPending(env, nowMs, log, { alert: true });
  } catch (error) {
    log(`scheduled recovery: ${error instanceof Error ? error.message : error}`);
  }
  await recordMissingHandovers(env, nowMs, log);
}

/**
 * External bookings, school runs, personal commitments and repositioning drives protect the owner's
 * availability: each occurrence over the next 60 days is a confirmed claim in the shared ledger, so
 * a customer payment for that time is refused. Removed or moved occurrences are released.
 * Runs when a manual journey changes, and daily to roll the window forward.
 */
/**
 * The time an owner-entered journey holds (16 Dec 2026). With an end time from the owner, exactly that
 * block. Otherwise the same rule as a booking: 30 minutes before, then the journey (its driving time, or a
 * cautious road estimate between its two places, never a flat 60 minutes), 60 minutes' waiting for an
 * airport collection, and 30 minutes after.
 */
export function manualClaimWindow(c: SjCommitment, startMs: number): { fromMs: number; endMs: number; journeyMinutes: number; durationSource: JourneyDurationSource; handover: Handover | null } {
  // A job he drives that ends (or starts) at an airport hands over there as a booking does; nothing else he entered does.
  const journeyTo = (endsByMs: number): Handover | null =>
    c.kind === "external_booking" ? normalizeHandover({ from: handoverAirport(c.from?.label), to: handoverAirport(c.to?.label), pickupMs: startMs, endsByMs }) : null;
  if (c.durationMinutes && c.durationMinutes > 0) {
    const minutes = Math.max(15, Math.min(24 * 60, Math.round(c.durationMinutes)));
    return { fromMs: startMs, endMs: startMs + minutes * 60_000, journeyMinutes: minutes, durationSource: "stored", handover: journeyTo(startMs + minutes * 60_000) };
  }
  const s = OCCUPANCY_DEFAULTS;
  let journey: number;
  let source: JourneyDurationSource;
  if (c.drivingMinutes && c.drivingMinutes > 0) {
    journey = Math.round(c.drivingMinutes);
    source = "stored";
  } else if (c.from?.point && c.to?.point) {
    journey = Math.max(s.minimumEstimatedMinutes, estimateDurationMinutes({ pickup: c.from.point, dropoff: c.to.point, pickupLabel: c.from.label, dropoffLabel: c.to.label, airportCode: c.airport?.code ?? null }));
    source = "estimated";
  } else {
    journey = s.unknownLongJourneyMinutes;
    source = "unknown";
  }
  journey = Math.min(24 * 60, journey);
  const wait = c.airport?.role === "collection" ? s.airportWaitMinutes : 0;
  return {
    fromMs: startMs - s.safetyMarginMinutes * 60_000,
    endMs: startMs + (wait + journey + s.safetyMarginMinutes) * 60_000,
    journeyMinutes: journey,
    durationSource: source,
    handover: source === "unknown" ? null : journeyTo(startMs + (wait + journey) * 60_000),
  };
}

// ── The owner's journeys, kept in the ledger (18 Dec 2026) ─────────────────────────────────────

async function journeysCopy(store: KVNamespace | undefined): Promise<JourneysDoc> {
  const raw = (await store?.get(JOURNEYS_COPY_KEY, "json").catch(() => null)) as JourneysDoc | null;
  return raw && Array.isArray(raw.items) ? { version: Number(raw.version) || 0, items: raw.items } : { version: 0, items: [] };
}

/**
 * The copy to seed a ledger that has never held the journeys. Null when the copy can't be read (independent review of
 * #1284, 20 Dec 2026): seeding from a failed read would start the ledger with no journeys, which it would then report
 * as the truth. A copy that was never written is a real empty list.
 */
async function seedCopy(store: KVNamespace | undefined): Promise<JourneysDoc | null> {
  if (!store) return { version: 0, items: [] };
  let raw: unknown;
  try {
    raw = await store.get(JOURNEYS_COPY_KEY, "json");
  } catch {
    return null;
  }
  if (raw === null || raw === undefined) return { version: 0, items: [] };
  const doc = raw as Partial<JourneysDoc>;
  return Array.isArray(doc.items) ? { version: Number(doc.version) || 0, items: doc.items } : null;
}

/**
 * The owner's journeys as they stand. From the ledger (strongly consistent) whenever it has a binding; the KV
 * copy only when there is no ledger binding, or, for reading, when the ledger cannot be reached
 * (`fromLedger: false`): a reader then sees what it saw before this change.
 */
/** A read of the journeys from the ledger that takes longer than this falls back to the copy. */
export const JOURNEYS_READ_TIMEOUT_MS = 2500;
/** A change not confirmed by the ledger within this is reported as not confirmed (it may still land). */
export const JOURNEYS_WRITE_TIMEOUT_MS = 8000;

export async function readManualJourneys(env: StoreEnv): Promise<JourneysDoc & { fromLedger: boolean }> {
  if (!env.BOOKING_RESERVATIONS) return { ...(await journeysCopy(env.TRACKING_STORE)), fromLedger: false };
  const fromLedger = async (): Promise<JourneysDoc | null> => {
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
    let r = await ledger.journeysGet();
    if (!r.ok) {
      const seed = await seedCopy(env.TRACKING_STORE);
      if (!seed) return null;
      r = await ledger.journeysGet(seed);
    }
    return r.ok ? { version: r.version, items: r.items } : null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), JOURNEYS_READ_TIMEOUT_MS);
  });
  const doc = await Promise.race([fromLedger().catch(() => null), late]);
  if (timer) clearTimeout(timer);
  if (doc) return { ...doc, fromLedger: true };
  // A reader (the diary, an offer) is never held up by the ledger: it sees the copy instead.
  return { ...(await journeysCopy(env.TRACKING_STORE)), fromLedger: false };
}

/**
 * One change applied to the newest journeys in the ledger, then copied to KV. Null if the ledger cannot be
 * reached: the change is NOT saved and the owner is told (never written to the copy alone, which could lose it).
 * Without a ledger binding (tests, old set-ups) the change is applied to the KV document as before.
 */
export async function changeManualJourneys(env: StoreEnv, change: JourneysChange, ifVersion?: number | null): Promise<JourneysChangeResult | null> {
  const store = env.TRACKING_STORE;
  if (!env.BOOKING_RESERVATIONS) {
    const { applyJourneysChange } = await import("../shared/manual-journeys-store");
    const { SJ_MAX_MANUAL_JOURNEYS } = await import("../shared/smart-journey-records");
    const r = applyJourneysChange(await journeysCopy(store), change, ifVersion, SJ_MAX_MANUAL_JOURNEYS);
    if (r.ok) await store?.put(JOURNEYS_COPY_KEY, JSON.stringify({ version: r.version, items: r.items }));
    return r;
  }
  try {
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
    const apply = async () => {
      let r = await ledger.journeysChange(change, ifVersion);
      if (!r.ok && r.code === "needs_seed") {
        const seed = await seedCopy(store);
        if (!seed) return null;
        r = await ledger.journeysChange(change, ifVersion, seed);
      }
      return !r.ok && r.code === "needs_seed" ? null : (r as JourneysChangeResult);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), JOURNEYS_WRITE_TIMEOUT_MS);
    });
    const res = await Promise.race([apply(), late]);
    if (timer) clearTimeout(timer);
    if (!res) {
      // Not confirmed in time, but the change may still land (independent review, 19 Dec 2026). The retry mark makes
      // the next checkout or pass re-sync protection from the ledger's own journeys, whatever happened.
      await markManualSyncRetry(store);
      return null;
    }
    // The copy for read-only reports. It can trail the ledger briefly; nothing decides on it.
    if (res.ok) await store?.put(JOURNEYS_COPY_KEY, JSON.stringify({ version: res.version, items: res.items })).catch(() => undefined);
    return res;
  } catch {
    await markManualSyncRetry(store);
    return null;
  }
}

/** Marks the owner's journeys for a ledger re-sync (MANUAL_SYNC_RETRY_KEY, 14 days). Never throws. */
export async function markManualSyncRetry(store: KVNamespace | undefined): Promise<void> {
  if (!store) return;
  // An existing note is kept (its failure count and first-failure time decide when the retry counts as stuck).
  if (await store.get(MANUAL_SYNC_RETRY_KEY).catch(() => null)) return;
  await store.put(MANUAL_SYNC_RETRY_KEY, JSON.stringify({ since: new Date().toISOString(), failures: 0 }), { expirationTtl: 14 * 86_400 }).catch(() => undefined);
}

export async function syncManualJourneys(env: StoreEnv, commitments: SjCommitment[], nowMs: number, log: Log = defaultLog, version?: number): Promise<{ claimed: number; released: number; clashes: string[]; skipped?: boolean }> {
  const out = { claimed: 0, released: 0, clashes: [] as string[] };
  if (reservationsMode(env) === "off" || !env.TRACKING_STORE) return out;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  if (typeof version === "number") {
    // One step in the ledger, from one version of the journeys: an older sync can never undo a newer one.
    const wanted: Array<{ key: string; startMs: number; endMs: number; handover: Handover | null }> = [];
    for (const c of commitments) {
      if (!PROTECTING_KINDS.has(c.kind)) continue;
      const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
      if (!startMs || startMs < nowMs - 86_400_000 || startMs > nowMs + MANUAL_SYNC_DAYS * 86_400_000) continue;
      const { fromMs, endMs, handover } = manualClaimWindow(c, startMs);
      if (endMs <= nowMs) continue;
      wanted.push({ key: `manual:${c.id}:${fromMs}:${endMs}`.slice(0, 160), startMs: fromMs, endMs, handover });
    }
    const r = await ledger.manualSync({ version, wanted, horizonEndMs: nowMs + MANUAL_SYNC_DAYS * 86_400_000, driver: OWNER_DRIVER, vehicle: "owner-car" });
    await closeOverlappingPages(env, r, "owner journey added over this time", log);
    if (!r.skipped) await env.TRACKING_STORE.put(MANUAL_SYNC_KEY, JSON.stringify({ keys: wanted.map((w) => w.key), syncedAt: new Date(nowMs).toISOString(), version })).catch(() => undefined);
    return { claimed: r.claimed, released: r.released, clashes: r.clashes, ...(r.skipped ? { skipped: true } : {}) };
  }
  const previous = ((await env.TRACKING_STORE.get(MANUAL_SYNC_KEY, "json").catch(() => null)) as { keys?: string[] } | null)?.keys ?? [];
  const wanted = new Map<string, { startMs: number; endMs: number; handover: Handover | null }>();
  for (const c of commitments) {
    if (!PROTECTING_KINDS.has(c.kind)) continue;
    const startMs = parseLondonLocalDateTime(c.date, c.time)?.getTime();
    if (!startMs || startMs < nowMs - 86_400_000 || startMs > nowMs + MANUAL_SYNC_DAYS * 86_400_000) continue;
    const { fromMs, endMs, handover } = manualClaimWindow(c, startMs);
    if (endMs <= nowMs) continue;
    // The key includes the time, so a moved occurrence is a new claim and the old one is released.
    wanted.set(`manual:${c.id}:${fromMs}:${endMs}`.slice(0, 160), { startMs: fromMs, endMs, handover });
  }
  for (const key of previous) {
    if (wanted.has(key)) continue;
    const r = (await ledger.release({ idempotencyKey: key }, "manual journey changed").catch(() => null)) as { ok?: boolean } | null;
    if (r?.ok) out.released++;
  }
  for (const [key, span] of wanted) {
    try {
      const r = (await ledger.confirm({
        idempotencyKey: key,
        paymentReference: key,
        fallback: { idempotencyKey: key, kind: "booking", driver: OWNER_DRIVER, vehicle: "owner-car", startMs: span.startMs, endMs: span.endMs, handover: span.handover },
      })) as { ok?: boolean; outcome?: string; ownerAlert?: boolean };
      await closeOverlappingPages(env, r, "owner journey added over this time", log);
      if (r?.ok && r.outcome !== "already_confirmed") out.claimed++;
      if (r?.ownerAlert) out.clashes.push(key);
    } catch (error) {
      log(`manual ${key}: ${error instanceof Error ? error.message : error}`);
    }
  }
  await env.TRACKING_STORE.put(MANUAL_SYNC_KEY, JSON.stringify({ keys: [...wanted.keys()], syncedAt: new Date(nowMs).toISOString() }));
  return out;
}

/** Read-only listing of the ledger for monitoring (the Smart Journey self-check). Throws if it can't be read. */
export async function listReservationsForMonitoring(env: ReservationsEnv, fromMs: number, toMs: number) {
  if (!env.BOOKING_RESERVATIONS) throw new Error("reservation ledger not configured");
  return reservationLedger(env.BOOKING_RESERVATIONS).list(fromMs, toMs);
}

export type ActivationReport = {
  mode: ReservationsMode;
  dryRun: boolean;
  paidBookings: { checked: number; claimed: number; clashes: string[]; staleReleased?: number; restored?: number; reductionsNeedingApproval?: string[] };
  openPaymentPages: { checked: number; held: number; clashes: string[] };
};

/**
 * Before reservations are switched on: every upcoming confirmed booking and every payment page that
 * could still be paid is put in the ledger, so nothing already agreed can be double-booked.
 * A dry run counts them and writes nothing. Safe to run more than once.
 */
export async function backfillReservations(
  env: StoreEnv,
  input: {
    dryRun: boolean;
    nowMs: number;
    paid: Array<BookingSnapshot & { checkoutReference?: string }>;
    pending: Array<{ checkoutReference: string; checkoutId: string; booking: PaidBookingLikeForJobs; createdAt: string; finalizedAt?: string; supersededAt?: string; checkoutKind?: string; isRefundTest?: boolean }>;
    /** How to read back a booking that has no paid booking record (a job marked paid in Booking jobs): see reconcileBooking. */
    stored?: (b: BookingSnapshot) => (() => Promise<BookingSnapshot | null>) | undefined;
  },
): Promise<ActivationReport> {
  const mode = reservationsMode(env);
  const report: ActivationReport = { mode, dryRun: input.dryRun, paidBookings: { checked: 0, claimed: 0, clashes: [] }, openPaymentPages: { checked: 0, held: 0, clashes: [] } };
  const ledger = mode === "off" ? null : reservationLedger(env.BOOKING_RESERVATIONS!);
  for (const b of input.paid) {
    if (isCancelled(b) || (b as { isRefundTest?: boolean }).isRefundTest) continue;
    const claims = occupancyClaimsForBooking(b, { reference: b.paymentReference }).filter((c) => c.endMs > input.nowMs);
    if (!claims.length) continue;
    report.paidBookings.checked++;
    if (input.dryRun || !ledger) continue;
    const stored = input.stored?.(b);
    const r = await reconcileBooking(env, ledger, b, input.nowMs, false, stored ? { stored } : {});
    report.paidBookings.claimed += r.claimed;
    if (r.restored) report.paidBookings.restored = (report.paidBookings.restored ?? 0) + r.restored;
    if (r.reductions.length) (report.paidBookings.reductionsNeedingApproval ??= []).push(...r.reductions);
    if (r.staleReleased) report.paidBookings.staleReleased = (report.paidBookings.staleReleased ?? 0) + r.staleReleased;
    report.paidBookings.clashes.push(...r.clashes);
  }
  const STRIPE_PAGE_MS = 23 * 60 * 60_000;
  for (const p of input.pending) {
    if (p.finalizedAt || p.supersededAt || p.isRefundTest || p.checkoutKind === "amendment-topup" || p.checkoutKind === "refund-test") continue;
    const created = Date.parse(p.createdAt);
    if (!Number.isFinite(created)) continue;
    // Enforced: an open page holds its time until it can no longer be paid. Shadow: only for as long as
    // enforcement would have held a page opened at that moment (see "Shadow timing" above).
    const shadowUntilMs = created + (CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES) * 60_000;
    const payableUntilMs = mode === "shadow" ? null : created + STRIPE_PAGE_MS;
    if ((payableUntilMs ?? shadowUntilMs) <= input.nowMs) continue;
    report.openPaymentPages.checked++;
    if (input.dryRun || !ledger) continue;
    for (const c of occupancyClaimsForBooking(p.booking, { reference: p.checkoutReference })) {
      const r = await ledger
        .hold({
          idempotencyKey: checkoutKey(p.checkoutReference, c.leg),
          kind: "booking",
          driver: c.driver,
          vehicle: c.vehicle,
          startMs: c.startMs,
          endMs: c.endMs,
          handover: c.handover,
          holdMs: payableUntilMs === null ? Math.max(5 * 60_000, shadowUntilMs - input.nowMs) : RESERVATION_GRACE_MINUTES * 60_000,
          payableUntilMs,
        })
        .catch((e) => ({ ok: false as const, code: "invalid" as const, message: e instanceof Error ? e.message : "error" }));
      if (r.ok) {
        report.openPaymentPages.held++;
        await ledger.attach({ idempotencyKey: checkoutKey(p.checkoutReference, c.leg) }, p.checkoutId, payableUntilMs).catch(() => undefined);
      } else report.openPaymentPages.clashes.push(`${p.checkoutReference} (${c.leg}): ${r.message}`);
    }
  }
  return report;
}

/** An owner journey was edited or deleted: unpaid Smart Journey offers resting on it are withdrawn. */
export async function manualJourneyChanged(env: ReservationsEnv, commitmentIds: string[], change: "cancelled" | "rescheduled", log: Log = defaultLog): Promise<number> {
  if (reservationsMode(env) === "off") return 0;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  let withdrawn = 0;
  for (const id of new Set(commitmentIds)) {
    try {
      const r = await ledger.sourceChanged(id, change);
      withdrawn += r.invalidated.length;
      await closePaymentPages(r.invalidated, log);
      // An edited journey can carry new offers once rebuilt (it gets a new diary version anyway).
      if (change === "rescheduled") await ledger.sourceRestored(id);
    } catch (error) {
      log(`manual change ${id}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return withdrawn;
}

/* ---------------------------------------------------------------- paths found outside the ledger (19 Dec 2026) */
// Ledger steps for the paths the independent audit of 18 Dec 2026 found outside the ledger (booking-protection-paths.ts
// and the quotation payment page). Here so that only this module talks to the ledger; added at the end so nothing
// above changes.

/**
 * One booking brought into line with the ledger now, exactly as the recovery pass does (missing journeys recorded,
 * a moved journey's old entry released only once its new time is recorded and verified; a clash is recorded and
 * returned, never refused). For a booking the recovery pass cannot load (a job marked paid in Booking jobs has no
 * paid booking record), so a ledger failure is thrown to the caller instead of being queued. `stored` reads that
 * booking back as it is stored now: an old entry is released only while the stored booking still needs exactly what
 * this pass recorded (review of #1246: without it nothing was ever released for such a booking).
 */
export async function reconcileBookingNow(env: ReservationsEnv, booking: BookingSnapshot, nowMs = Date.now(), opts: { stored?: () => Promise<BookingSnapshot | null> } = {}) {
  return reconcileBooking(env as StoreEnv, reservationLedger(env.BOOKING_RESERVATIONS!), booking, nowMs, true, opts.stored ? { stored: opts.stored } : {});
}

/**
 * The first step of an owner's change to a booking the recovery pass can't load (a job marked paid in Booking jobs, moved on
 * the Driver page or marked paid again under a new reference; review of #1246). The journeys the change needs are held
 * BEFORE it is saved, as a customer amendment's are: the booking's own current entries never count against them, so a
 * move onto time it partly holds already is never flagged as a clash with itself. Once saved, the change is confirmed
 * (bookingChanged, or confirmPaid for a new reference), which releases the old time and adopts these holds, so the new
 * time is never free while the change is made. A clash never refuses the change (a paid booking is never refused): that
 * journey is not held, and confirming the change flags the clash for the owner. Throws if the ledger can't be reached, so
 * the caller can refuse the change before anything is saved.
 */
export async function holdBookingChange(env: ReservationsEnv, previous: BookingSnapshot, next: BookingSnapshot, nowMs = Date.now()): Promise<{ held: number; taken: number }> {
  const out = { held: 0, taken: 0 };
  if (reservationsMode(env) === "off" || isCancelled(next)) return out;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS!);
  const before = isCancelled(previous) ? [] : occupancyClaimsForBooking(previous, { reference: previous.paymentReference });
  const sameReference = previous.paymentReference === next.paymentReference;
  const unchanged = (c: OccupancyClaim) => sameReference && before.some((b) => b.leg === c.leg && b.startMs === c.startMs && b.endMs === c.endMs && b.vehicle === c.vehicle && sameJourney(b, c));
  for (const c of occupancyClaimsForBooking(next, { reference: next.paymentReference }).filter((x) => x.endMs > nowMs && !unchanged(x))) {
    const r = await ledger.hold({
      idempotencyKey: paidKey(next.paymentReference, c.leg, c.startMs),
      kind: "booking",
      driver: c.driver,
      vehicle: c.vehicle,
      startMs: c.startMs,
      endMs: c.endMs,
      handover: c.handover,
      stage: "held",
      holdMs: (CHECKOUT_PAGE_MINUTES + RESERVATION_GRACE_MINUTES) * 60_000,
      ownPaymentReference: previous.paymentReference,
    });
    if (r.ok) out.held++;
    else if (r.code === "time_taken") out.taken++;
  }
  return out;
}

/**
 * Every live entry of one payment released: a cancelled booking holds no time at all, including time its record
 * doesn't show (a job marked paid in Booking jobs, read back from one of its driver jobs). Never throws: if the
 * ledger can't be reached the time stays held (it can only turn a customer away) and the self-check reports it.
 */
export async function releaseEntriesOfPayment(env: ReservationsEnv, paymentReference: string, why: string, log: Log = defaultLog): Promise<number> {
  const ref = String(paymentReference ?? "").trim();
  if (!ref || reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS) return 0;
  let released = 0;
  try {
    const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
    const nowMs = Date.now();
    for (const e of await entriesOfPayment(ledger, ref, [{ startMs: nowMs - 2 * 86_400_000, endMs: nowMs + 400 * 86_400_000 } as OccupancyClaim])) {
      const r = (await ledger.release({ id: e.id }, why).catch(() => null)) as { ok?: boolean } | null;
      if (r?.ok) released++;
    }
  } catch (error) {
    log(`release ${ref}: ${error instanceof Error ? error.message : error}`);
  }
  return released;
}

/**
 * Live entries of one payment let go: those overlapping `within` (all of them, over the next 400 days, when it is
 * absent), except any overlapping `keep` (time another booking under the same reference needs). Review of #1246, round
 * 2: a job marked paid again under a new reference released every entry of the old one, another job's included. Throws
 * if the ledger can't be reached, so the caller can retry.
 */
export async function releaseEntriesWithin(env: ReservationsEnv, paymentReference: string, opts: { within?: HeldWindow[]; keep?: HeldWindow[] }, why: string): Promise<number> {
  const ref = String(paymentReference ?? "").trim();
  if (!ref || reservationsMode(env) === "off" || !env.BOOKING_RESERVATIONS) return 0;
  const nowMs = Date.now();
  const span = opts.within ?? [{ startMs: nowMs - 2 * 86_400_000, endMs: nowMs + 400 * 86_400_000 }];
  if (!span.length) return 0;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
  const overlap = (a: HeldWindow, b: HeldWindow) => a.startMs < b.endMs && b.startMs < a.endMs;
  let released = 0;
  for (const e of await entriesOfPayment(ledger, ref, span as OccupancyClaim[])) {
    if (opts.within && !opts.within.some((w) => overlap(e, w))) continue;
    if ((opts.keep ?? []).some((w) => overlap(e, w))) continue;
    const r = (await ledger.release({ id: e.id }, why)) as { ok?: boolean } | null;
    if (r?.ok) released++;
  }
  return released;
}

/**
 * A checkout hold confirmed for one payment in a single ledger step (the time is never released in between): the
 * hold is adopted, or, if it has gone, the payment's own entry is recorded from the fallback. Unpaid pages that
 * overlap it are closed (enforcement only). A clash is recorded and flagged (ownerAlert), never refused. Throws if
 * the ledger can't be reached.
 */
export async function confirmHoldForPayment(
  env: ReservationsEnv,
  input: Parameters<ReturnType<typeof reservationLedger>["confirm"]>[0],
  why: string,
  log: Log = defaultLog,
): Promise<{ ok?: boolean; outcome?: string; ownerAlert?: boolean; code?: string }> {
  const r = (await reservationLedger(env.BOOKING_RESERVATIONS!).confirm(input)) as { ok?: boolean; outcome?: string; ownerAlert?: boolean; code?: string };
  await closeOverlappingPages(env, r, why, log);
  return r;
}

/**
 * Ties the hold to its payment page, as attachCheckout does, and says whether every hold took the page. False only
 * when the ledger refused (the hold was released while the page was being made): the page must then be closed and
 * never handed out. An unreachable ledger is not a refusal: the hold made moments before outlasts the page.
 */
export async function attachCheckoutChecked(env: ReservationsEnv, outcome: ReserveOutcome, checkoutId: string, payableUntilMs: number | null, log: Log = defaultLog): Promise<boolean> {
  if (!outcome.ok || !outcome.keys.length || !env.BOOKING_RESERVATIONS) return true;
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
  // Shadow: the hold keeps the length it was made with, as in attachCheckout.
  const until = outcome.mode === "shadow" ? null : payableUntilMs;
  let all = true;
  for (const key of outcome.keys) {
    const r = (await ledger.attach({ idempotencyKey: key }, checkoutId, until).catch((e) => {
      log(`attach ${key}: ${e instanceof Error ? e.message : e}`);
      return null;
    })) as { ok?: boolean } | null;
    if (r && r.ok === false) all = false;
  }
  return all;
}

/** The owner's reserved time between two moments, for checking whether he is free (event instant booking, 22 Dec 2026). Read only. */
export async function ownerReservationsBetween(env: ReservationsEnv, fromMs: number, toMs: number) {
  return (await reservationLedger(env.BOOKING_RESERVATIONS!).list(fromMs, toMs, OWNER_DRIVER)).reservations;
}
