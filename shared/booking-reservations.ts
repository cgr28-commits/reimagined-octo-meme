/**
 * Shared booking reservations (Smart Journey Stage 2a) — the decision rules.
 *
 * ONE fleet ledger records every claim on the business's driving time: unpaid checkouts in
 * progress, payments being processed, short-notice requests awaiting a decision, and confirmed
 * bookings — ordinary and Smart Journey alike, for every vehicle category. Each claim names the
 * DRIVER and the VEHICLE it needs; a claim is refused if either is already committed at that time,
 * so one driver can never be booked twice across different vehicle categories (e.g. the owner
 * driving the 7-seater and the saloon at once), and one vehicle never goes out twice.
 *
 * The ledger runs inside one Durable Object, which handles one request at a time with strongly
 * consistent storage, so two customers can never both win the same time or the same empty journey.
 *
 * Everything here is pure (no storage, no network, no clock of its own): the Durable Object loads
 * the state, calls one of these functions and saves what it returns.
 *
 * What the caller supplies (Stage 2c): each claim's [startMs, endMs) is the COMPLETE period the
 * driver is committed — the drive to the pickup from wherever they will be, the journey, airport
 * waiting, the safety buffer, and the drive needed to reach their next commitment — worked out
 * with the Smart Journey diary engine. Because that depends on the neighbouring bookings, the
 * caller passes the driver's diary version it read; if anything changed meanwhile the hold is
 * refused with "diary_changed" and the caller works it out again.
 *
 * What the ledger protects against:
 *  - two customers booking the same empty journey (one live claim per opportunity);
 *  - an ordinary and a Smart Journey booking competing for the same driver or vehicle time;
 *  - overlapping discounted bookings from different opportunities (same rule);
 *  - paying for an opportunity that no longer exists (a cancelled, rescheduled or reassigned
 *    source withdraws every unconfirmed claim resting on it, and refuses new ones);
 *  - expired checkouts causing conflicts (a hold never lapses while its payment page can still be
 *    paid, nor while a payment is being processed; after that it is ignored);
 *  - duplicate or delayed payment confirmations (confirm is idempotent per claim and payment).
 *
 * What it never does: charge, refund, change a price, or delete a confirmed booking. A payment
 * that lands although its hold had lapsed is still confirmed; if it now clashes, it is confirmed
 * with a conflict flag so the owner is told at once (money taken is never silently dropped).
 *
 * No customer details are stored: only references, times, driver and vehicle keys, and the
 * opportunity / source ids.
 *
 * Same-airport handover (owner, 23 Dec 2026): a claim may also carry its journey without the margins (Handover). When one
 * claim's journey ends at the airport the other's starts from, with the same driver and car, their MARGINS may overlap
 * as long as the owner's gap lies between drop-off and landing. The journeys themselves never may. Claims without it
 * (made before this rule) keep the full margins.
 */

import { normalizeHandover, normalizeSameAirportGap, sameAirportHandover, type Handover, type SameAirportGapMinutes } from "./same-airport-handover";

export type ReservationKind = "booking" | "smart_journey";

/**
 * held       — an unpaid checkout in progress (lapses at expiresAtMs, never before the payment
 *              page stops being payable plus a grace period);
 * requested  — a short-notice request awaiting the owner's decision (lapses at its deadline);
 * processing — the customer has paid but the outcome is not yet known (e.g. bank authentication):
 *              holds until confirmed or released, never lapses on its own;
 * confirmed  — paid (or deposit paid / approved and charged);
 * released   — given up (checkout abandoned, payment failed, request declined, booking cancelled);
 * invalidated— its source journey was cancelled, rescheduled or reassigned before payment.
 */
export type ReservationStage = "held" | "requested" | "processing" | "confirmed" | "released" | "invalidated";

export type ReservationEvent = { atMs: number; event: string; note?: string };

export type Reservation = {
  id: string;
  kind: ReservationKind;
  stage: ReservationStage;
  /** Who drives it ("owner" or a driver key). Unassigned bookings use their category's default driver. */
  driver: string;
  /** Which vehicle it needs (a vehicle key or category: "owner-car", "minibus", "executive"). */
  vehicle: string;
  /** The driver's complete committed period (London instants, ms): [startMs, endMs). */
  startMs: number;
  endMs: number;
  /** Smart Journey only: the empty movement this booking uses. One live claim per opportunity. */
  opportunityId: string | null;
  /** Smart Journey only: bookings / owner-planned journeys the opportunity depends on. */
  sourceRefs: string[];
  /** Caller's idempotency key (one per checkout attempt / request / booking). */
  idempotencyKey: string;
  checkoutId: string | null;
  paymentReference: string | null;
  requestReference: string | null;
  /** Until when the attached payment page can be paid (Stripe session expiry). */
  payableUntilMs: number | null;
  /** held / requested only. */
  expiresAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Set when a payment was taken although the time or opportunity was no longer free. */
  conflict: { withIds: string[]; reason: string } | null;
  history: ReservationEvent[];
  /** The journey without its margins, for the same-airport rule. Null: neither end is an airport. Missing: not recorded. */
  handover?: Handover | null;
  /** The owner's same-airport gap when this claim was made: a later change never turns an accepted pair into a clash. */
  sameAirportGapMinutes?: number;
};

export type InvalidSource = { sourceRef: string; reason: SourceChange; atMs: number };

/**
 * The owner's emergency stop for discounted (Smart Journey) checkouts, kept in the ledger so it is the same
 * everywhere at once (owner decision, 17 Dec 2026). While set, no NEW Smart Journey claim can be made, so no
 * discounted payment page can be created. Existing claims, confirmed bookings and payments are not touched.
 */
export type DiscountStop = { atMs: number; note?: string };

export type LedgerState = {
  reservations: Reservation[];
  /** Sources that were cancelled, rescheduled or reassigned: no new claims may rest on them. */
  invalidSources: InvalidSource[];
  /** Bumped whenever a driver's committed time changes; guards travel-time calculations. */
  driverVersions: Record<string, number>;
  /** The owner's-journeys version last synced into the ledger: an older sync is ignored (18 Dec 2026). */
  manualSyncVersion?: number;
  /** Set while discounted checkouts are stopped. Absent or null: not stopped. */
  discountStop?: DiscountStop | null;
  /** The owner's same-airport gap. Missing: the default. */
  sameAirportGapMinutes?: SameAirportGapMinutes;
};

export type SourceChange = "cancelled" | "rescheduled" | "reassigned";

export const RESERVATION_LIMITS = {
  /** Longest a single claim may cover (a long cross-border day with waiting). */
  maxDurationMs: 24 * 60 * 60_000,
  /** Longest an unpaid checkout may hold time (Stripe's longest session is 24 hours). */
  maxHoldMs: 25 * 60 * 60_000,
  /** Shortest hold. */
  minHoldMs: 5 * 60_000,
  /** A hold lasts at least this long after its payment page stops being payable. */
  paymentGraceMs: 15 * 60_000,
  /** Longest a short-notice request may hold time while waiting for a decision. */
  maxRequestMs: 72 * 60 * 60_000,
  /** A payment still "processing" after this long is shown to the owner (it keeps holding). */
  processingReviewMs: 24 * 60 * 60_000,
  /** Released / invalidated / past claims are kept this long for the owner's records, then pruned. */
  retentionMs: 45 * 24 * 60 * 60_000,
  maxHistory: 20,
  maxSources: 8,
} as const;

export function emptyLedger(): LedgerState {
  return { reservations: [], invalidSources: [], driverVersions: {} };
}

/* ---------------------------------------------------------------- helpers */

export function isLive(r: Reservation, nowMs: number): boolean {
  if (r.stage === "confirmed" || r.stage === "processing") return true;
  if (r.stage === "held" || r.stage === "requested") return r.expiresAtMs !== null && r.expiresAtMs > nowMs;
  return false;
}

export function overlaps(a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

export type Claimed = { driver: string; vehicle: string; startMs: number; endMs: number; handover?: Handover | null; sameAirportGapMinutes?: number; createdAtMs?: number };

/** The gap this pair was (or is being) accepted with: the one in force when the later of the two claims was made. */
function gapForPair(a: Claimed, b: Claimed): number | null {
  const later = (a.createdAtMs ?? Infinity) >= (b.createdAtMs ?? Infinity) ? a : b;
  return typeof later.sameAirportGapMinutes === "number" ? later.sameAirportGapMinutes : null;
}

/** The safety margin each side of a claim: the only part of its time that may be shared at an airport. */
const SHARED_MARGIN_MS = 30 * 60_000;

/**
 * Same driver, same car, already at the airport the next journey starts from, with the owner's gap between them. Only
 * MARGINS are shared: a Smart Journey claim also reserves the drives before and after its ride, and those stay taken (so
 * does any time a claim holds beyond its recorded journey).
 */
export function handsOverAtSameAirport(a: Claimed, b: Claimed): boolean {
  if (a.driver !== b.driver || a.vehicle !== b.vehicle) return false;
  const gap = gapForPair(a, b);
  if (gap === null || sameAirportHandover(a.handover, b.handover, gap) !== "fits") return false;
  const [first, second] = a.handover!.pickupMs < b.handover!.pickupMs ? [a, b] : [b, a];
  const busyUntil = Math.max(first.handover!.endsByMs, first.endMs - SHARED_MARGIN_MS);
  const busyFrom = Math.min(second.handover!.pickupMs, second.startMs + SHARED_MARGIN_MS);
  return busyUntil <= busyFrom;
}

/** Two claims compete when they overlap in time and need the same driver or the same vehicle. */
export function competes(a: Claimed, b: Claimed): boolean {
  return overlaps(a, b) && (a.driver === b.driver || a.vehicle === b.vehicle) && !handsOverAtSameAirport(a, b);
}

function withEvent(r: Reservation, nowMs: number, event: string, note?: string): Reservation {
  const history = [...r.history, { atMs: nowMs, event, ...(note ? { note } : {}) }].slice(-RESERVATION_LIMITS.maxHistory);
  return { ...r, updatedAtMs: nowMs, history };
}

function bump(versions: Record<string, number>, ...drivers: string[]): Record<string, number> {
  const next = { ...versions };
  for (const d of new Set(drivers.filter(Boolean))) next[d] = (next[d] ?? 0) + 1;
  return next;
}

function replace(state: LedgerState, next: Reservation, bumpDrivers: string[] = []): LedgerState {
  return {
    ...state,
    reservations: state.reservations.map((r) => (r.id === next.id ? next : r)),
    driverVersions: bumpDrivers.length ? bump(state.driverVersions, ...bumpDrivers) : state.driverVersions,
  };
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

const KEY = /^[a-z0-9][a-z0-9:_-]{0,59}$/;

/** Live claims that would compete with this one, by time and driver/vehicle, or by opportunity. */
export function findConflicts(
  state: LedgerState,
  claim: Claimed & { id?: string; opportunityId: string | null },
  nowMs: number,
): { time: Reservation[]; opportunity: Reservation[] } {
  const live = state.reservations.filter((r) => r.id !== claim.id && isLive(r, nowMs));
  return {
    time: live.filter((r) => competes(r, claim)),
    opportunity: claim.opportunityId ? live.filter((r) => r.opportunityId === claim.opportunityId) : [],
  };
}

function invalidSourceOf(state: LedgerState, refs: string[]): InvalidSource | null {
  return state.invalidSources.find((s) => refs.includes(s.sourceRef)) ?? null;
}

type Ref = { id?: string | null; idempotencyKey?: string | null; checkoutId?: string | null };

function findClaim(state: LedgerState, ref: Ref): Reservation | null {
  const id = str(ref.id, 80);
  const key = str(ref.idempotencyKey, 160);
  const checkoutId = str(ref.checkoutId, 200);
  // Newest first: a retried checkout may have older, lapsed claims under the same key.
  const sorted = [...state.reservations].sort((a, b) => b.createdAtMs - a.createdAtMs);
  return (
    (id && sorted.find((r) => r.id === id)) ||
    (key && sorted.find((r) => r.idempotencyKey === key)) ||
    (checkoutId && sorted.find((r) => r.checkoutId === checkoutId)) ||
    null
  );
}

/** A hold never lapses before its payment page stops being payable, plus a grace period. */
function holdExpiry(nowMs: number, holdMs: number, payableUntilMs: number | null): number {
  const base = nowMs + holdMs;
  return payableUntilMs ? Math.max(base, payableUntilMs + RESERVATION_LIMITS.paymentGraceMs) : base;
}

/* ---------------------------------------------------------------- hold / request */

export type HoldInput = {
  idempotencyKey: string;
  kind: ReservationKind;
  driver: string;
  vehicle: string;
  startMs: number;
  endMs: number;
  /** "held" for a checkout, "requested" for a short-notice request. */
  stage?: "held" | "requested";
  /** Minimum hold (the configurable checkout reservation period, 30 minutes initially). */
  holdMs: number;
  /** Until when the payment page can be paid, when already known. */
  payableUntilMs?: number | null;
  /** The driver's diary version the occupancy period was worked out against. */
  ifDriverVersion?: number | null;
  opportunityId?: string | null;
  sourceRefs?: string[];
  checkoutId?: string | null;
  requestReference?: string | null;
  /**
   * The same customer's own unpaid payment pages this hold replaces (their idempotency keys, worked out on
   * the server). Only HELD (unpaid) entries under these keys are set aside for the conflict check, so a
   * customer going back to change their time is never refused by their own earlier page. They are NOT
   * released here: they keep protecting the earlier page until the new page actually exists (the caller
   * releases them then, only if still unpaid), so a failed replacement never leaves the old page unprotected.
   */
  replacesKeys?: string[];
  /**
   * A paid booking moving to a new time (an amendment): its own current entries never count against the
   * new time. They are released only once the amendment is saved (bookingChanged), never here.
   */
  ownPaymentReference?: string | null;
  /** The journey without its margins (see Handover). Null when neither end is an airport. */
  handover?: Handover | null;
};

export type HoldResult =
  | { ok: true; reservation: Reservation; reused: boolean; driverVersion: number }
  | {
      ok: false;
      code: "invalid" | "time_taken" | "opportunity_taken" | "source_changed" | "diary_changed" | "discounts_stopped";
      message: string;
      conflictIds?: string[];
      driverVersion?: number;
    };

/**
 * Claims the driver's and vehicle's time (and, for Smart Journey, an opportunity) for a checkout
 * or a request. The same idempotency key returns the same live claim, so a double-click or a
 * retried request never creates two holds.
 */
export function decideHold(state: LedgerState, input: HoldInput, nowMs: number, newId: () => string): { state: LedgerState; result: HoldResult } {
  const idempotencyKey = str(input.idempotencyKey, 160);
  const driver = str(input.driver, 60).toLowerCase();
  const vehicle = str(input.vehicle, 60).toLowerCase();
  const kind = input.kind === "smart_journey" ? "smart_journey" : input.kind === "booking" ? "booking" : null;
  const stage = input.stage === "requested" ? "requested" : "held";
  const opportunityId = str(input.opportunityId, 160) || null;
  const sourceRefs = [...new Set((Array.isArray(input.sourceRefs) ? input.sourceRefs : []).map((s) => str(s, 160)).filter(Boolean))];
  const payableUntilMs = typeof input.payableUntilMs === "number" && Number.isFinite(input.payableUntilMs) ? input.payableUntilMs : null;
  const maxHold = stage === "requested" ? RESERVATION_LIMITS.maxRequestMs : RESERVATION_LIMITS.maxHoldMs;
  const version = state.driverVersions[driver] ?? 0;
  const invalid = (message: string) => ({ state, result: { ok: false as const, code: "invalid" as const, message } });

  if (!idempotencyKey) return invalid("An idempotency key is required.");
  if (!KEY.test(driver)) return invalid("A driver is required.");
  if (!KEY.test(vehicle)) return invalid("A vehicle is required.");
  if (!kind) return invalid("Unknown reservation kind.");
  if (!Number.isFinite(input.startMs) || !Number.isFinite(input.endMs) || input.endMs <= input.startMs) return invalid("The end must be after the start.");
  if (input.endMs - input.startMs > RESERVATION_LIMITS.maxDurationMs) return invalid("A reservation can cover at most 24 hours.");
  if (input.endMs <= nowMs) return invalid("That time has already passed.");
  if (!Number.isFinite(input.holdMs) || input.holdMs < RESERVATION_LIMITS.minHoldMs || input.holdMs > maxHold) return invalid("Hold length out of range.");
  if (payableUntilMs !== null && (payableUntilMs < nowMs || payableUntilMs - nowMs > RESERVATION_LIMITS.maxHoldMs)) return invalid("Payment page expiry out of range.");
  if (kind === "smart_journey" && !opportunityId) return invalid("A Smart Journey reservation must name its opportunity.");
  if (kind === "smart_journey" && sourceRefs.length === 0) return invalid("A Smart Journey reservation must name its source journey.");
  if (sourceRefs.length > RESERVATION_LIMITS.maxSources) return invalid("Too many source journeys.");

  // Idempotent retry: the same key while the claim is still live returns it unchanged.
  const existing = state.reservations
    .filter((r) => r.idempotencyKey === idempotencyKey)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
  if (existing && isLive(existing, nowMs)) {
    const sameClaim =
      existing.driver === driver && existing.vehicle === vehicle && existing.startMs === input.startMs && existing.endMs === input.endMs && existing.opportunityId === opportunityId;
    // Same time but a different journey (the drop-off moved off the airport, say): decided again below as a new claim
    // would be, against everyone else's time. The entry itself is only changed when the booking is confirmed.
    const sameJourney = existing.handover === undefined || input.handover === undefined || JSON.stringify(normalizeHandover(input.handover)) === JSON.stringify(existing.handover);
    if (sameClaim && !sameJourney) {
      const own = str(input.ownPaymentReference, 160);
      const keys = new Set((Array.isArray(input.replacesKeys) ? input.replacesKeys : []).map((k) => str(k, 160)).filter(Boolean));
      const asNow = { ...existing, handover: normalizeHandover(input.handover) };
      const clash = findConflicts(state, asNow, nowMs).time.filter((r) => !(own && r.paymentReference === own) && !(r.stage === "held" && keys.has(r.idempotencyKey)));
      if (clash.length) return { state, result: { ok: false, code: "time_taken", message: "The driver or vehicle is already committed at that time.", conflictIds: clash.map((r) => r.id) } };
      // An unpaid hold takes the new journey now, so nobody can be let in beside the old one. A paid entry waits for its confirmation.
      if (existing.stage === "held") {
        const next = withEvent(asNow, nowMs, "journey_updated");
        return { state: replace(state, next, [driver]), result: { ok: true, reservation: next, reused: true, driverVersion: version + 1 } };
      }
    }
    if (sameClaim) return { state, result: { ok: true, reservation: existing, reused: true, driverVersion: version } };
    return invalid("This checkout already holds a different time. Start a new checkout to change it.");
  }

  // The owner's emergency stop: no NEW discounted claim, so no discounted payment page. Decided here, in the one
  // place every discounted checkout must pass, in the same step as the claim itself. A customer who already
  // holds their claim (above) is not affected: a payment already under way is honoured.
  if (kind === "smart_journey" && state.discountStop) {
    return { state, result: { ok: false, code: "discounts_stopped", message: "Smart Journey fares are stopped by the owner.", driverVersion: version } };
  }

  // The occupancy period (travel, waiting, buffers) was worked out against the neighbours the
  // caller read; if the driver's diary changed since, it must be worked out again.
  if (typeof input.ifDriverVersion === "number" && input.ifDriverVersion !== version) {
    return {
      state,
      result: { ok: false, code: "diary_changed", message: "The driver's diary changed while this was being worked out. Please try again.", driverVersion: version },
    };
  }

  const bad = invalidSourceOf(state, sourceRefs);
  if (bad) {
    return {
      state,
      result: { ok: false, code: "source_changed", message: `The journey this offer depends on was ${bad.reason}. This offer is no longer available.` },
    };
  }

  const replaceKeys = new Set((Array.isArray(input.replacesKeys) ? input.replacesKeys : []).map((k) => str(k, 160)).filter(Boolean));
  replaceKeys.delete(idempotencyKey);
  const ownPayment = str(input.ownPaymentReference, 160);
  const replaceable = (r: Reservation) => r.stage === "held" && replaceKeys.has(r.idempotencyKey);
  const own = (r: Reservation) => Boolean(ownPayment) && r.paymentReference === ownPayment;
  // Recorded only for a claim that says where its journey starts and ends: nothing else can hand over at an airport.
  const route = input.handover === undefined ? {} : { handover: normalizeHandover(input.handover), sameAirportGapMinutes: normalizeSameAirportGap(state.sameAirportGapMinutes) };
  const found = findConflicts(state, { driver, vehicle, startMs: input.startMs, endMs: input.endMs, opportunityId, ...route }, nowMs);
  const conflicts = { time: found.time.filter((r) => !replaceable(r) && !own(r)), opportunity: found.opportunity.filter((r) => !replaceable(r)) };
  if (conflicts.opportunity.length) {
    return {
      state,
      result: { ok: false, code: "opportunity_taken", message: "Someone else is already booking this journey.", conflictIds: conflicts.opportunity.map((r) => r.id) },
    };
  }
  if (conflicts.time.length) {
    return {
      state,
      result: { ok: false, code: "time_taken", message: "The driver or vehicle is already committed at that time.", conflictIds: conflicts.time.map((r) => r.id) },
    };
  }

  const reservation: Reservation = {
    id: newId(),
    kind,
    stage,
    driver,
    vehicle,
    startMs: input.startMs,
    endMs: input.endMs,
    opportunityId,
    sourceRefs,
    idempotencyKey,
    checkoutId: str(input.checkoutId, 200) || null,
    paymentReference: null,
    requestReference: str(input.requestReference, 120) || null,
    payableUntilMs,
    expiresAtMs: holdExpiry(nowMs, input.holdMs, payableUntilMs),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    conflict: null,
    history: [{ atMs: nowMs, event: stage }],
    ...route,
  };
  const base = state;
  const driverVersions = bump(base.driverVersions, driver);
  return {
    state: { ...base, reservations: [...base.reservations, reservation], driverVersions },
    result: { ok: true, reservation, reused: false, driverVersion: driverVersions[driver] },
  };
}

/**
 * Attaches the payment page once it exists, with how long it can be paid. The hold is extended
 * (never shortened) so it cannot lapse while the page can still be paid.
 */
export function decideAttachCheckout(
  state: LedgerState,
  ref: Ref,
  checkoutId: string,
  payableUntilMs: number | null,
  nowMs: number,
): { state: LedgerState; result: { ok: boolean; reservation?: Reservation; message?: string } } {
  const r = findClaim(state, ref);
  const id = str(checkoutId, 200);
  if (!r || !id) return { state, result: { ok: false, message: "Reservation not found." } };
  if (!isLive(r, nowMs) || r.stage !== "held") return { state, result: { ok: false, message: "This reservation is no longer held." } };
  if (r.checkoutId && r.checkoutId !== id) return { state, result: { ok: false, message: "This reservation already belongs to another payment page." } };
  const until = typeof payableUntilMs === "number" && Number.isFinite(payableUntilMs) ? payableUntilMs : r.payableUntilMs;
  if (until !== null && (until < nowMs || until - nowMs > RESERVATION_LIMITS.maxHoldMs)) return { state, result: { ok: false, message: "Payment page expiry out of range." } };
  const expiresAtMs = Math.max(r.expiresAtMs ?? nowMs, until !== null ? until + RESERVATION_LIMITS.paymentGraceMs : 0);
  if (r.checkoutId === id && r.payableUntilMs === until && r.expiresAtMs === expiresAtMs) return { state, result: { ok: true, reservation: r } };
  const next = withEvent({ ...r, checkoutId: id, payableUntilMs: until, expiresAtMs }, nowMs, "checkout_attached");
  return { state: replace(state, next), result: { ok: true, reservation: next } };
}

/* ---------------------------------------------------------------- check before payment */

export type CheckResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; code: "not_found" | "lapsed" | "released" | "invalidated" | "source_changed"; message: string };

/** Re-validates a claim just before the customer pays (payment page load / pay button). */
export function checkReservation(state: LedgerState, ref: Ref, nowMs: number): CheckResult {
  const r = findClaim(state, ref);
  if (!r) return { ok: false, code: "not_found", message: "This booking hold was not found. Please get a new quote." };
  if (r.stage === "invalidated") return { ok: false, code: "invalidated", message: "This offer is no longer available because the journey it depended on changed." };
  if (r.stage === "released") return { ok: false, code: "released", message: "This booking hold was released. Please get a new quote." };
  if (!isLive(r, nowMs)) return { ok: false, code: "lapsed", message: "This booking hold has expired. Please get a new quote." };
  const bad = invalidSourceOf(state, r.sourceRefs);
  if (bad && r.stage !== "confirmed" && r.stage !== "processing") {
    return { ok: false, code: "source_changed", message: `The journey this offer depends on was ${bad.reason}. This offer is no longer available.` };
  }
  return { ok: true, reservation: r };
}

/* ---------------------------------------------------------------- payment outcome */

export type ConfirmResult =
  | {
      ok: true;
      reservation: Reservation;
      outcome: "confirmed" | "already_confirmed" | "processing" | "already_processing" | "confirmed_late" | "confirmed_with_conflict";
      ownerAlert: boolean;
      /** Set when the entry was brought to the booking's current time (see decidePayment). Minutes held before and after. */
      resized?: { fromMinutes: number; toMinutes: number };
    }
  | { ok: false; code: "invalid" | "different_payment"; message: string; reservation?: Reservation };

type PaymentInput = Ref & {
  paymentReference: string;
  /**
   * The booking as it stands now. Creates the claim when none exists (e.g. a booking made before reservations
   * existed), and gives an ordinary booking's claim its current time (see decidePayment).
   */
  fallback?: Omit<HoldInput, "holdMs" | "stage" | "ifDriverVersion" | "payableUntilMs">;
};

/** Recorded on a paid entry whose corrected journey time runs into another paid booking. */
export const LONGER_JOURNEY_CONFLICT = "the journey takes longer than the time first held, and the extra time overlaps another booking";
const REPLACED_PAGE_CONFLICT = "paid while the same time was already paid (a replaced payment page)";

/** Takes a claim to "processing" or "confirmed", honouring a payment that arrived late. */
function decidePayment(state: LedgerState, input: PaymentInput, target: "processing" | "confirmed", nowMs: number, newId: () => string): { state: LedgerState; result: ConfirmResult } {
  const paymentReference = str(input.paymentReference, 160);
  if (!paymentReference) return { state, result: { ok: false, code: "invalid", message: "A payment reference is required." } };
  // An entry already recorded for this payment under its fallback key is the same claim (independent review of
  // #1243): two recoveries running at once must find it rather than each recording another.
  let r = findClaim(state, input) ?? (input.fallback?.idempotencyKey ? findClaim(state, { idempotencyKey: input.fallback.idempotencyKey }) : null);

  if (!r && input.fallback) {
    // A paid booking with no claim: record it so later checks see the time as taken.
    const f = input.fallback;
    const claim: Reservation = {
      id: newId(),
      kind: f.kind === "smart_journey" ? "smart_journey" : "booking",
      stage: "held",
      driver: str(f.driver, 60).toLowerCase(),
      vehicle: str(f.vehicle, 60).toLowerCase(),
      startMs: f.startMs,
      endMs: f.endMs,
      opportunityId: str(f.opportunityId, 160) || null,
      sourceRefs: [...new Set((f.sourceRefs ?? []).map((s) => str(s, 160)).filter(Boolean))],
      idempotencyKey: str(f.idempotencyKey, 160) || `payment:${paymentReference}`,
      checkoutId: str(f.checkoutId ?? input.checkoutId, 200) || null,
      paymentReference: null,
      requestReference: str(f.requestReference, 120) || null,
      payableUntilMs: null,
      expiresAtMs: nowMs, // already lapsed: decided below like any late payment
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      conflict: null,
      history: [{ atMs: nowMs, event: "recorded_from_payment" }],
      ...(f.handover === undefined ? {} : { handover: normalizeHandover(f.handover), sameAirportGapMinutes: normalizeSameAirportGap(state.sameAirportGapMinutes) }),
    };
    if (!KEY.test(claim.driver) || !KEY.test(claim.vehicle) || !(claim.endMs > claim.startMs)) {
      return { state, result: { ok: false, code: "invalid", message: "Reservation not found and no valid booking time given." } };
    }
    state = { ...state, reservations: [...state.reservations, claim] };
    r = claim;
  }
  if (!r) return { state, result: { ok: false, code: "invalid", message: "Reservation not found." } };

  // A released claim brought back for the same booking (17 Dec 2026): the booking's CURRENT window wins.
  // Re-syncing a booking whose journey time changed but whose pickup time did not (same key) must not
  // revive the old length — e.g. an owner-approved road-time correction or an address change.
  const fw = input.fallback;
  // The journey the booking makes now. A new time without one says nothing about its ends: the old one no longer holds.
  const moved = Boolean(fw && (fw.startMs !== r.startMs || fw.endMs !== r.endMs));
  // A claim made before this rule takes the gap in force now, with the journey it is given.
  const route: { handover?: Handover | null; sameAirportGapMinutes?: number } = fw && fw.handover !== undefined ? { handover: normalizeHandover(fw.handover), sameAirportGapMinutes: r.sameAirportGapMinutes ?? normalizeSameAirportGap(state.sameAirportGapMinutes) } : moved && r.handover ? { handover: null } : {};
  const routeChanged = "handover" in route && JSON.stringify(route.handover) !== JSON.stringify(r.handover);
  if (r.stage === "released" && fw && r.kind === "booking" && routeChanged && !moved) r = { ...r, ...route };
  if (r.stage === "released" && fw && Number.isFinite(fw.startMs) && Number.isFinite(fw.endMs) && fw.endMs > fw.startMs && (fw.startMs !== r.startMs || fw.endMs !== r.endMs)) {
    r = withEvent({ ...r, startMs: fw.startMs, endMs: fw.endMs, ...route }, nowMs, "window_updated", `${Math.round((r.endMs - r.startMs) / 60_000)}→${Math.round((fw.endMs - fw.startMs) / 60_000)} min`);
  }

  // The same rule for an ordinary booking's claim in EVERY stage (owner decision, 17 Dec 2026). A hold is made
  // with what was known at checkout; by payment the booking may carry its measured road time, and a later re-sync
  // may carry a corrected one. Confirming at the first length left entries too long (free time refused) or too
  // short (real driving unprotected). A Smart Journey claim is left alone: its interval is the whole driver
  // commitment the fare was offered on, not the ordinary booking window.
  const madeWith = { startMs: r.startMs, endMs: r.endMs, handover: r.handover };
  const current =
    r.kind === "booking" &&
    r.stage !== "released" &&
    fw &&
    Number.isFinite(fw.startMs) &&
    Number.isFinite(fw.endMs) &&
    fw.endMs > fw.startMs &&
    fw.endMs - fw.startMs <= RESERVATION_LIMITS.maxDurationMs &&
    (fw.startMs !== r.startMs || fw.endMs !== r.endMs || routeChanged)
      ? { startMs: fw.startMs, endMs: fw.endMs, ...route }
      : null;
  const resized = current && (current.startMs !== madeWith.startMs || current.endMs !== madeWith.endMs) ? { fromMinutes: Math.round((madeWith.endMs - madeWith.startMs) / 60_000), toMinutes: Math.round((current.endMs - current.startMs) / 60_000) } : undefined;
  const toCurrent = (x: Reservation): Reservation => (current ? (resized ? withEvent({ ...x, ...current }, nowMs, "window_updated", `${resized.fromMinutes}→${resized.toMinutes} min`) : withEvent({ ...x, ...current }, nowMs, "journey_updated")) : x);
  const paid = (o: Reservation) => o.stage === "confirmed" || o.stage === "processing";
  /** Paid bookings the corrected time runs into that the first time did not. The payment is never refused. */
  const grownInto = (x: Reservation) => (current ? findConflicts(state, x, nowMs).time.filter((o) => paid(o) && !competes(o, { ...x, ...madeWith })) : []);
  const withGrowth = (x: Reservation, into: Reservation[]): Reservation =>
    into.length ? { ...x, conflict: { withIds: [...new Set([...(x.conflict?.withIds ?? []), ...into.map((o) => o.id)])], reason: x.conflict?.reason && !x.conflict.reason.includes(LONGER_JOURNEY_CONFLICT) ? `${x.conflict.reason}; ${LONGER_JOURNEY_CONFLICT}` : LONGER_JOURNEY_CONFLICT } } : x;

  if (r.stage === "confirmed" || r.stage === "processing") {
    if (r.paymentReference && r.paymentReference !== paymentReference) {
      // A second, different payment for the same claim: never a second booking. The owner decides.
      return { state, result: { ok: false, code: "different_payment", message: "This reservation already has a different payment.", reservation: r } };
    }
    if (!current) {
      if (r.stage === "confirmed") return { state, result: { ok: true, reservation: r, outcome: "already_confirmed", ownerAlert: false } };
      if (target === "processing") return { state, result: { ok: true, reservation: r, outcome: "already_processing", ownerAlert: false } };
      // processing → confirmed: the time has been protected throughout.
      const next = withEvent({ ...r, stage: "confirmed", paymentReference }, nowMs, "confirmed");
      return { state: replace(state, next), result: { ok: true, reservation: next, outcome: "confirmed", ownerAlert: !!r.conflict } };
    }
    // The paid entry takes the booking's current time. Driving it newly covers that another paid booking already
    // holds is flagged for the owner; nothing is refused, moved or charged.
    const moved = toCurrent(r);
    const into = grownInto(moved);
    const flagged = withGrowth(moved, into);
    if (r.stage === "confirmed" || target === "processing") {
      const outcome = into.length && r.stage === "confirmed" ? "confirmed_with_conflict" : r.stage === "confirmed" ? "already_confirmed" : "already_processing";
      return { state: replace(state, flagged, [r.driver]), result: { ok: true, reservation: flagged, outcome, ownerAlert: into.length > 0, ...(resized ? { resized } : {}) } };
    }
    const next = withEvent({ ...flagged, stage: "confirmed", paymentReference }, nowMs, "confirmed");
    return { state: replace(state, next, [r.driver]), result: { ok: true, reservation: next, outcome: into.length ? "confirmed_with_conflict" : "confirmed", ownerAlert: !!r.conflict || into.length > 0, ...(resized ? { resized } : {}) } };
  }

  const stillHeld = isLive(r, nowMs) && (r.stage === "held" || r.stage === "requested");
  const bad = invalidSourceOf(state, r.sourceRefs);
  r = toCurrent(r);
  if (stillHeld && !bad) {
    // Holds are normally exclusive. Two exceptions end in a payment for time that is already paid, and both are
    // flagged for the owner, never recorded silently as a second booking for that time:
    //  - a customer's replacement page, held alongside their earlier page (17 Dec 2026), when BOTH get paid (a race);
    //  - a journey that takes longer than the time first held (above), where the extra time is already paid.
    const overlapping = findConflicts(state, r, nowMs).time.filter(paid);
    const fromGrowth = current ? overlapping.filter((o) => !competes(o, { ...r, ...madeWith })) : [];
    const reason = !overlapping.length ? "" : fromGrowth.length === overlapping.length ? LONGER_JOURNEY_CONFLICT : fromGrowth.length ? `${REPLACED_PAGE_CONFLICT}; ${LONGER_JOURNEY_CONFLICT}` : REPLACED_PAGE_CONFLICT;
    const flagged = overlapping.length ? { conflict: { withIds: [...new Set([...(r.conflict?.withIds ?? []), ...overlapping.map((o) => o.id)])], reason } } : {};
    const next = withEvent({ ...r, ...flagged, stage: target, paymentReference, expiresAtMs: null }, nowMs, target);
    return {
      state: replace(state, next, current ? [r.driver] : []),
      result: { ok: true, reservation: next, outcome: overlapping.length && target === "confirmed" ? "confirmed_with_conflict" : target, ownerAlert: overlapping.length > 0, ...(resized ? { resized } : {}) },
    };
  }

  // Late payment (hold lapsed, released, invalidated, or the source changed): honour it.
  const conflicts = findConflicts(state, r, nowMs);
  // The same booking's other journey (a same-day return with a quick turnaround) is not a clash (review of #1286).
  const clashing = [...conflicts.time.filter((o) => !paymentReference || o.paymentReference !== paymentReference), ...conflicts.opportunity];
  const reasons: string[] = [];
  if (clashing.length) reasons.push("the time or empty journey was taken by another booking");
  if (bad) reasons.push(`the source journey was ${bad.reason}`);
  if (r.stage === "invalidated" && !bad) reasons.push("the offer had been withdrawn");
  const flagged = clashing.length > 0 || !!bad || r.stage === "invalidated";
  const next = withEvent(
    {
      ...r,
      stage: target,
      paymentReference,
      expiresAtMs: null,
      conflict: flagged ? { withIds: [...new Set(clashing.map((c) => c.id))], reason: reasons.join("; ") } : null,
    },
    nowMs,
    flagged ? `${target}_with_conflict` : `${target}_late`,
    reasons.join("; ") || undefined,
  );
  const outcome = target === "processing" ? "processing" : flagged ? "confirmed_with_conflict" : "confirmed_late";
  return { state: replace(state, next, [r.driver]), result: { ok: true, reservation: next, outcome, ownerAlert: flagged, ...(resized ? { resized } : {}) } };
}

/**
 * The customer has paid but the outcome is not known yet (e.g. bank authentication or a payment
 * method that settles later). The time stays protected until confirm or release.
 */
export function decideProcessing(state: LedgerState, input: PaymentInput, nowMs: number, newId: () => string) {
  return decidePayment(state, input, "processing", nowMs, newId);
}

/**
 * Records a successful payment against its claim. Called by payment finalisation (which is itself
 * exactly-once per checkout). Repeated or delayed confirmations of the same payment are harmless.
 *
 * A payment is never refused here — the money has been taken. If its hold had lapsed or its
 * source changed, the booking is still confirmed: "confirmed_late" when the time and opportunity
 * are still free, "confirmed_with_conflict" (owner alerted) when they are not. Nothing here
 * changes a price or charges anyone.
 */
export function decideConfirm(state: LedgerState, input: PaymentInput, nowMs: number, newId: () => string) {
  return withOpenPages(decidePayment(state, input, "confirmed", nowMs, newId), nowMs);
}

/** An unpaid payment page whose hold overlaps time that is now paid for: it must be closed (18 Dec 2026). */
export type OpenPageToClose = { id: string; idempotencyKey: string; checkoutId: string | null; kind: Reservation["kind"] };

/**
 * Unpaid pages (live holds of OTHER payments) that overlap the entry as it now stands. Holds are normally
 * exclusive, so this is empty except where protection just grew or was restored: a journey found longer at
 * payment, a re-sync with a corrected time, recovery after an outage, or a same-customer replacement page.
 * Left open, such a page could be paid and the driver booked twice. The caller closes them.
 */
export function openPagesOverlapping(state: LedgerState, entry: Reservation, nowMs: number): OpenPageToClose[] {
  if (entry.stage !== "confirmed" && entry.stage !== "processing") return [];
  return findConflicts(state, entry, nowMs)
    .time.filter((o) => o.stage === "held" && (!entry.paymentReference || o.paymentReference !== entry.paymentReference))
    .map((o) => ({ id: o.id, idempotencyKey: o.idempotencyKey, checkoutId: o.checkoutId ?? null, kind: o.kind }));
}

function withOpenPages<T extends { state: LedgerState; result: unknown }>(d: T, nowMs: number): T {
  const res = d.result as { ok?: boolean; reservation?: Reservation };
  if (!res?.ok || !res.reservation) return d;
  const pages = openPagesOverlapping(d.state, res.reservation, nowMs);
  return pages.length ? ({ ...d, result: { ...(d.result as object), openPagesToClose: pages } } as T) : d;
}

/* ---------------------------------------------------------------- owner's journeys */

export type ManualSyncInput = {
  /** The owner's-journeys version these claims were worked out from. */
  version: number;
  wanted: Array<{ key: string; startMs: number; endMs: number; handover?: Handover | null }>;
  /** Entries starting after this are outside the sync window and are left alone. */
  horizonEndMs: number;
  driver: string;
  vehicle: string;
};

/**
 * The owner's journeys brought into the ledger in ONE step, from one version of the journeys (18 Dec 2026).
 * Each wanted journey is claimed; a manual entry no longer wanted is released. A sync worked out from an
 * OLDER version than one already applied is ignored, so a slow request can never release the protection of
 * a journey added after it.
 */
export function decideManualSync(state: LedgerState, input: ManualSyncInput, nowMs: number, newId: () => string) {
  const last = state.manualSyncVersion ?? -1;
  if (!(Number.isFinite(input.version) && input.version >= last)) {
    return { state, result: { ok: true as const, skipped: true, appliedVersion: last, claimed: 0, released: 0, clashes: [] as string[], openPagesToClose: [] as OpenPageToClose[] } };
  }
  const wanted = new Map(input.wanted.map((w) => [w.key, w]));
  let next = state;
  let released = 0;
  let claimed = 0;
  const clashes: string[] = [];
  const pages: OpenPageToClose[] = [];
  for (const r of state.reservations) {
    if (!r.idempotencyKey?.startsWith("manual:") || wanted.has(r.idempotencyKey)) continue;
    if (r.stage === "released" || r.stage === "invalidated" || r.endMs <= nowMs || r.startMs > input.horizonEndMs) continue;
    const d = decideRelease(next, { id: r.id }, "manual journey changed", nowMs);
    if (d.result.ok) {
      next = d.state;
      released++;
    }
  }
  for (const [key, w] of wanted) {
    const d = decideConfirm(next, { idempotencyKey: key, paymentReference: key, fallback: { idempotencyKey: key, kind: "booking", driver: input.driver, vehicle: input.vehicle, startMs: w.startMs, endMs: w.endMs, ...(w.handover === undefined ? {} : { handover: w.handover }) } }, nowMs, newId);
    next = d.state;
    const res = d.result as { ok?: boolean; outcome?: string; ownerAlert?: boolean; openPagesToClose?: OpenPageToClose[] };
    if (res.ok && res.outcome !== "already_confirmed") claimed++;
    if (res.ownerAlert) clashes.push(key);
    if (res.openPagesToClose?.length) pages.push(...res.openPagesToClose);
  }
  next = { ...next, manualSyncVersion: input.version };
  return { state: next, result: { ok: true as const, skipped: false, appliedVersion: input.version, claimed, released, clashes, openPagesToClose: pages } };
}

/* ---------------------------------------------------------------- same-airport gap */

/** The owner's same-airport gap, for claims made from now on. Claims already made keep the gap they were accepted with. */
export function decideSameAirportGap(state: LedgerState, minutes: number): { state: LedgerState; result: { ok: true; minutes: number; changed: boolean } } {
  const next = normalizeSameAirportGap(minutes);
  const current = normalizeSameAirportGap(state.sameAirportGapMinutes);
  if (state.sameAirportGapMinutes === next) return { state, result: { ok: true, minutes: next, changed: false } };
  return { state: { ...state, sameAirportGapMinutes: next }, result: { ok: true, minutes: next, changed: next !== current } };
}

/**
 * The journey of a claim made before the same-airport rule, filled in once from its booking. Only while the claim still
 * has exactly the time it was worked out for, and never over one already recorded. Its time does not change.
 */
export function decideRecordHandover(state: LedgerState, input: { id: string; startMs: number; endMs: number; handover: Handover | null }, nowMs: number): { state: LedgerState; result: { ok: boolean } } {
  const r = state.reservations.find((x) => x.id === input.id);
  if (!r || r.handover !== undefined || !isLive(r, nowMs) || r.startMs !== input.startMs || r.endMs !== input.endMs) return { state, result: { ok: false } };
  return { state: replace(state, withEvent({ ...r, handover: normalizeHandover(input.handover) }, nowMs, "journey_recorded")), result: { ok: true } };
}

/* ---------------------------------------------------------------- emergency stop for discounted checkouts */

export type DiscountStopResult = { ok: true; stopped: boolean; atMs: number | null; changed: boolean };

/**
 * Sets or lifts the emergency stop. Stopping twice keeps the first time; lifting when not stopped does nothing.
 * Nothing else in the ledger changes: no claim is released, moved or flagged.
 */
export function decideDiscountStop(state: LedgerState, stopped: boolean, nowMs: number, note?: string): { state: LedgerState; result: DiscountStopResult } {
  const current = state.discountStop ?? null;
  if (stopped) {
    if (current) return { state, result: { ok: true, stopped: true, atMs: current.atMs, changed: false } };
    const text = str(note, 120);
    return { state: { ...state, discountStop: { atMs: nowMs, ...(text ? { note: text } : {}) } }, result: { ok: true, stopped: true, atMs: nowMs, changed: true } };
  }
  if (!current) return { state, result: { ok: true, stopped: false, atMs: null, changed: false } };
  return { state: { ...state, discountStop: null }, result: { ok: true, stopped: false, atMs: null, changed: true } };
}

/* ---------------------------------------------------------------- release */

/**
 * Gives up a claim: an abandoned or closed checkout, a failed payment, a declined or expired
 * request, or a cancelled booking. Releasing twice is harmless.
 */
export function decideRelease(state: LedgerState, ref: Ref, reason: string, nowMs: number, opts: { onlyIfHeld?: boolean; onlyIfUnpaid?: boolean } = {}): { state: LedgerState; result: { ok: boolean; reservation?: Reservation; message?: string } } {
  const r = findClaim(state, ref);
  if (!r) return { state, result: { ok: false, message: "Reservation not found." } };
  // A replaced page is let go only while still unpaid: if it was paid (or is being paid) meanwhile, it stays.
  if (opts.onlyIfHeld && r.stage !== "held") return { state, result: { ok: false, reservation: r, message: `Not released: ${r.stage}.` } };
  // A short-notice request reserves time as "requested"; an expired or
  // replaced authorisation can free only unpaid requested/held entries.
  if (opts.onlyIfUnpaid && !["held","requested","released","invalidated"].includes(r.stage)) {
    return { state, result: { ok: false, reservation: r, message: `Not released: ${r.stage}.` } };
  }
  if (r.stage === "released" || r.stage === "invalidated") return { state, result: { ok: true, reservation: r } };
  const next = withEvent({ ...r, stage: "released", expiresAtMs: null }, nowMs, "released", str(reason, 120) || undefined);
  return { state: replace(state, next, [r.driver]), result: { ok: true, reservation: next } };
}

/* ---------------------------------------------------------------- reassignment */

/**
 * Moves a claim to another driver and/or vehicle (e.g. the owner assigns a job to another driver,
 * freeing his own time). Refused if the new driver or vehicle is already committed then.
 */
export function decideReassign(
  state: LedgerState,
  ref: Ref,
  to: { driver?: string | null; vehicle?: string | null; force?: boolean },
  nowMs: number,
): { state: LedgerState; result: { ok: true; reservation: Reservation; conflictIds?: string[] } | { ok: false; code: "not_found" | "invalid" | "time_taken"; message: string; conflictIds?: string[] } } {
  const r = findClaim(state, ref);
  if (!r) return { state, result: { ok: false, code: "not_found", message: "Reservation not found." } };
  if (!isLive(r, nowMs)) return { state, result: { ok: false, code: "invalid", message: "Only live reservations can be reassigned." } };
  const driver = to.driver ? str(to.driver, 60).toLowerCase() : r.driver;
  const vehicle = to.vehicle ? str(to.vehicle, 60).toLowerCase() : r.vehicle;
  if (!KEY.test(driver) || !KEY.test(vehicle)) return { state, result: { ok: false, code: "invalid", message: "Unknown driver or vehicle." } };
  if (driver === r.driver && vehicle === r.vehicle) return { state, result: { ok: true, reservation: r } };
  const clash = findConflicts(state, { ...r, driver, vehicle }, nowMs).time;
  if (clash.length && !to.force) {
    return { state, result: { ok: false, code: "time_taken", message: "That driver or vehicle is already committed at that time.", conflictIds: clash.map((c) => c.id) } };
  }
  // Forced (a PAID job coming back to the owner): the ledger must show who really drives it, so the move
  // always happens. A clash is recorded on the entry for the owner, never hidden by leaving the time free.
  const moved = { ...r, driver, vehicle, ...(clash.length ? { conflict: { withIds: [...new Set([...(r.conflict?.withIds ?? []), ...clash.map((c) => c.id)])], reason: "job returned to the owner while that time was already committed" } } : {}) };
  const next = withEvent(moved, nowMs, "reassigned", `${r.driver}/${r.vehicle} → ${driver}/${vehicle}${clash.length ? " (clash flagged)" : ""}`);
  return { state: replace(state, next, [r.driver, driver]), result: { ok: true, reservation: next, ...(clash.length ? { conflictIds: clash.map((c) => c.id) } : {}) } };
}

/* ---------------------------------------------------------------- source changes */

export type SourceChangeResult = {
  /** Unpaid Smart Journey claims withdrawn: the caller closes these payment pages at once. */
  invalidated: Reservation[];
  /** Paid or processing Smart Journey bookings that rested on the source: price honoured, owner alerted. */
  confirmedAffected: Reservation[];
};

/**
 * The source journey behind Smart Journey offers was cancelled, rescheduled or reassigned.
 * Every unconfirmed claim resting on it is withdrawn and no new claim may rest on it.
 * Confirmed (and processing) bookings are never changed; they are reported for the owner.
 */
export function decideSourceChanged(state: LedgerState, sourceRef: string, change: SourceChange, nowMs: number): { state: LedgerState; result: SourceChangeResult } {
  const ref = str(sourceRef, 160);
  if (!ref) return { state, result: { invalidated: [], confirmedAffected: [] } };
  const invalidated: Reservation[] = [];
  const confirmedAffected: Reservation[] = [];
  const reservations = state.reservations.map((r) => {
    if (!r.sourceRefs.includes(ref)) return r;
    if (r.stage === "confirmed" || r.stage === "processing") {
      confirmedAffected.push(r);
      return r;
    }
    if (r.stage === "held" || r.stage === "requested") {
      const next = withEvent({ ...r, stage: "invalidated" as const, expiresAtMs: null }, nowMs, "invalidated", `source ${change}`);
      invalidated.push(next);
      return next;
    }
    return r;
  });
  const invalidSources = [...state.invalidSources.filter((s) => s.sourceRef !== ref), { sourceRef: ref, reason: change, atMs: nowMs }];
  return {
    state: { ...state, reservations, invalidSources, driverVersions: bump(state.driverVersions, ...invalidated.map((r) => r.driver)) },
    result: { invalidated, confirmedAffected },
  };
}

/**
 * The owner confirms a changed source can carry offers again (e.g. a reschedule he has checked).
 * Withdrawn claims stay withdrawn; only new claims may rest on it.
 */
export function decideSourceRestored(state: LedgerState, sourceRef: string): LedgerState {
  const ref = str(sourceRef, 160);
  return { ...state, invalidSources: state.invalidSources.filter((s) => s.sourceRef !== ref) };
}

/* ---------------------------------------------------------------- housekeeping */

/**
 * Turns lapsed holds into released ones (for the owner's records) and prunes old history.
 * Lapsed holds are already ignored everywhere, so this is tidying, not a correctness step.
 * Processing payments never lapse here; those older than a day are listed for the owner.
 * Returns when the next hold lapses, for the Durable Object alarm, and which payment pages lapsed
 * (Stage 2c checks each with Stripe before treating its time as free for good).
 */
export function sweepLedger(
  state: LedgerState,
  nowMs: number,
): { state: LedgerState; nextExpiryMs: number | null; lapsed: Reservation[]; pruned: number; staleProcessing: Reservation[] } {
  const lapsed: Reservation[] = [];
  const kept: Reservation[] = [];
  let pruned = 0;
  for (const r of state.reservations) {
    let cur = r;
    if ((r.stage === "held" || r.stage === "requested") && r.expiresAtMs !== null && r.expiresAtMs <= nowMs) {
      cur = withEvent({ ...r, stage: "released", expiresAtMs: null }, nowMs, "lapsed");
      lapsed.push(cur);
    }
    const finished = cur.stage === "released" || cur.stage === "invalidated" || (cur.stage === "confirmed" && cur.endMs < nowMs);
    if (finished && Math.max(cur.updatedAtMs, cur.endMs) < nowMs - RESERVATION_LIMITS.retentionMs) {
      pruned++;
      continue;
    }
    kept.push(cur);
  }
  const expiries = kept.filter((r) => isLive(r, nowMs) && r.expiresAtMs !== null).map((r) => r.expiresAtMs as number);
  const invalidSources = state.invalidSources.filter((s) => s.atMs > nowMs - RESERVATION_LIMITS.retentionMs);
  const staleProcessing = kept.filter((r) => r.stage === "processing" && nowMs - r.updatedAtMs > RESERVATION_LIMITS.processingReviewMs);
  return {
    state: { ...state, reservations: kept, invalidSources, driverVersions: lapsed.length ? bump(state.driverVersions, ...lapsed.map((r) => r.driver)) : state.driverVersions },
    nextExpiryMs: expiries.length ? Math.min(...expiries) : null,
    lapsed,
    pruned,
    staleProcessing,
  };
}

/** Claims overlapping [fromMs, toMs) for the owner's view (references and times only). */
export function listReservations(state: LedgerState, fromMs: number, toMs: number, nowMs: number, driver?: string | null) {
  const d = driver ? str(driver, 60).toLowerCase() : null;
  return state.reservations
    .filter((r) => r.startMs < toMs && r.endMs > fromMs && (!d || r.driver === d))
    .sort((a, b) => a.startMs - b.startMs)
    .map((r) => ({ ...r, live: isLive(r, nowMs) }));
}
