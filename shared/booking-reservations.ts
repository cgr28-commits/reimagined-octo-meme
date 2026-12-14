/**
 * Shared booking reservations (Smart Journey Stage 2a) — the decision rules.
 *
 * One ledger per vehicle resource (e.g. the owner's car) records every claim on that vehicle's
 * time: unpaid checkouts in progress, short-notice requests awaiting a decision, and confirmed
 * bookings — ordinary and Smart Journey alike. The ledger runs inside one Durable Object per
 * resource, which handles one request at a time with strongly consistent storage, so two
 * customers can never both win the same time or the same empty journey.
 *
 * Everything here is pure (no storage, no network, no clock of its own): the Durable Object loads
 * the state, calls one of these functions and saves what it returns. That keeps every rule
 * testable on its own (scripts/check-booking-reservations.ts).
 *
 * What the ledger protects against:
 *  - two customers booking the same empty journey (one live claim per opportunity);
 *  - an ordinary booking and a Smart Journey booking competing for the same time (one live claim
 *    per moment of the vehicle's time, whatever the kind);
 *  - overlapping discounted bookings from different opportunities (same rule);
 *  - paying for an opportunity that no longer exists (a cancelled, rescheduled or reassigned
 *    source invalidates every unconfirmed claim resting on it, and refuses new ones);
 *  - expired checkouts causing conflicts (holds lapse at their expiry; a lapsed hold is ignored);
 *  - duplicate or delayed payment confirmations (confirm is idempotent per claim and payment).
 *
 * What it never does: charge, refund, change a price, or delete a confirmed booking. A payment
 * that lands after its hold lapsed is still confirmed; if it now clashes, it is confirmed with a
 * conflict flag so the owner is told at once (money taken is never silently dropped).
 *
 * No customer details are stored: only references, times and the opportunity / source ids.
 */

export type ReservationKind = "booking" | "smart_journey";

/**
 * held       — an unpaid checkout in progress (lapses at expiresAtMs);
 * requested  — a short-notice request awaiting the owner's decision (lapses at its deadline);
 * confirmed  — paid (or deposit paid / approved and charged);
 * released   — given up (checkout abandoned, request declined, booking cancelled);
 * invalidated— its source journey was cancelled, rescheduled or reassigned before payment.
 */
export type ReservationStage = "held" | "requested" | "confirmed" | "released" | "invalidated";

export type ReservationEvent = { atMs: number; event: string; note?: string };

export type Reservation = {
  id: string;
  resource: string;
  kind: ReservationKind;
  stage: ReservationStage;
  /** The vehicle's committed time for this booking (London instants, ms): [startMs, endMs). */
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
  /** held / requested only. */
  expiresAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Set when a payment was confirmed although the time or opportunity was no longer free. */
  conflict: { withIds: string[]; reason: string } | null;
  history: ReservationEvent[];
};

export type InvalidSource = { sourceRef: string; reason: SourceChange; atMs: number };

export type LedgerState = {
  reservations: Reservation[];
  /** Sources that were cancelled, rescheduled or reassigned: no new claims may rest on them. */
  invalidSources: InvalidSource[];
};

export type SourceChange = "cancelled" | "rescheduled" | "reassigned";

export const RESERVATION_LIMITS = {
  /** Longest a single claim may cover (a long cross-border day with waiting). */
  maxDurationMs: 24 * 60 * 60_000,
  /** Longest an unpaid checkout may hold time. */
  maxHoldMs: 24 * 60 * 60_000,
  /** Shortest hold (Stripe's own minimum session life is 30 minutes). */
  minHoldMs: 5 * 60_000,
  /** Longest a short-notice request may hold time while waiting for a decision. */
  maxRequestMs: 72 * 60 * 60_000,
  /** Released / invalidated / past claims are kept this long for the owner's records, then pruned. */
  retentionMs: 45 * 24 * 60 * 60_000,
  maxHistory: 20,
  maxSources: 8,
} as const;

/* ---------------------------------------------------------------- helpers */

export function isLive(r: Reservation, nowMs: number): boolean {
  if (r.stage === "confirmed") return true;
  if (r.stage === "held" || r.stage === "requested") return r.expiresAtMs !== null && r.expiresAtMs > nowMs;
  return false;
}

export function overlaps(a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

function withEvent(r: Reservation, nowMs: number, event: string, note?: string): Reservation {
  const history = [...r.history, { atMs: nowMs, event, ...(note ? { note } : {}) }].slice(-RESERVATION_LIMITS.maxHistory);
  return { ...r, updatedAtMs: nowMs, history };
}

function replace(state: LedgerState, next: Reservation): LedgerState {
  return { ...state, reservations: state.reservations.map((r) => (r.id === next.id ? next : r)) };
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/** Live claims that would clash with [startMs, endMs) or with the same opportunity. */
export function findConflicts(
  state: LedgerState,
  claim: { id?: string; resource: string; startMs: number; endMs: number; opportunityId: string | null },
  nowMs: number,
): { time: Reservation[]; opportunity: Reservation[] } {
  const live = state.reservations.filter((r) => r.id !== claim.id && r.resource === claim.resource && isLive(r, nowMs));
  return {
    time: live.filter((r) => overlaps(r, claim)),
    opportunity: claim.opportunityId ? live.filter((r) => r.opportunityId === claim.opportunityId) : [],
  };
}

function invalidSourceOf(state: LedgerState, refs: string[]): InvalidSource | null {
  return state.invalidSources.find((s) => refs.includes(s.sourceRef)) ?? null;
}

function findClaim(state: LedgerState, ref: { id?: string | null; idempotencyKey?: string | null; checkoutId?: string | null }): Reservation | null {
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

/* ---------------------------------------------------------------- hold / request */

export type HoldInput = {
  idempotencyKey: string;
  resource: string;
  kind: ReservationKind;
  startMs: number;
  endMs: number;
  /** "held" for a checkout (minutes until it lapses), "requested" for a short-notice request. */
  stage?: "held" | "requested";
  holdMs: number;
  opportunityId?: string | null;
  sourceRefs?: string[];
  checkoutId?: string | null;
  requestReference?: string | null;
};

export type HoldResult =
  | { ok: true; reservation: Reservation; reused: boolean }
  | {
      ok: false;
      code: "invalid" | "time_taken" | "opportunity_taken" | "source_changed";
      message: string;
      conflictIds?: string[];
    };

/**
 * Claims time (and, for Smart Journey, an opportunity) for a checkout or a request.
 * The same idempotency key returns the same live claim, so a double-click or a retried request
 * never creates two holds.
 */
export function decideHold(state: LedgerState, input: HoldInput, nowMs: number, newId: () => string): { state: LedgerState; result: HoldResult } {
  const idempotencyKey = str(input.idempotencyKey, 160);
  const resource = str(input.resource, 60);
  const kind = input.kind === "smart_journey" ? "smart_journey" : input.kind === "booking" ? "booking" : null;
  const stage = input.stage === "requested" ? "requested" : "held";
  const opportunityId = str(input.opportunityId, 160) || null;
  const sourceRefs = [...new Set((Array.isArray(input.sourceRefs) ? input.sourceRefs : []).map((s) => str(s, 160)).filter(Boolean))];
  const maxHold = stage === "requested" ? RESERVATION_LIMITS.maxRequestMs : RESERVATION_LIMITS.maxHoldMs;
  const invalid = (message: string) => ({ state, result: { ok: false as const, code: "invalid" as const, message } });

  if (!idempotencyKey) return invalid("An idempotency key is required.");
  if (!resource) return invalid("A vehicle resource is required.");
  if (!kind) return invalid("Unknown reservation kind.");
  if (!Number.isFinite(input.startMs) || !Number.isFinite(input.endMs) || input.endMs <= input.startMs) return invalid("The end must be after the start.");
  if (input.endMs - input.startMs > RESERVATION_LIMITS.maxDurationMs) return invalid("A reservation can cover at most 24 hours.");
  if (input.endMs <= nowMs) return invalid("That time has already passed.");
  if (!Number.isFinite(input.holdMs) || input.holdMs < RESERVATION_LIMITS.minHoldMs || input.holdMs > maxHold) return invalid("Hold length out of range.");
  if (kind === "smart_journey" && !opportunityId) return invalid("A Smart Journey reservation must name its opportunity.");
  if (kind === "smart_journey" && sourceRefs.length === 0) return invalid("A Smart Journey reservation must name its source journey.");
  if (sourceRefs.length > RESERVATION_LIMITS.maxSources) return invalid("Too many source journeys.");

  // Idempotent retry: the same key while the claim is still live returns it unchanged.
  const existing = state.reservations
    .filter((r) => r.idempotencyKey === idempotencyKey)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
  if (existing && isLive(existing, nowMs)) {
    const sameClaim = existing.resource === resource && existing.startMs === input.startMs && existing.endMs === input.endMs && existing.opportunityId === opportunityId;
    if (sameClaim) return { state, result: { ok: true, reservation: existing, reused: true } };
    return invalid("This checkout already holds a different time. Start a new checkout to change it.");
  }

  const bad = invalidSourceOf(state, sourceRefs);
  if (bad) {
    return {
      state,
      result: { ok: false, code: "source_changed", message: `The journey this offer depends on was ${bad.reason}. This offer is no longer available.` },
    };
  }

  const conflicts = findConflicts(state, { resource, startMs: input.startMs, endMs: input.endMs, opportunityId }, nowMs);
  if (conflicts.opportunity.length) {
    return {
      state,
      result: { ok: false, code: "opportunity_taken", message: "Someone else is already booking this journey.", conflictIds: conflicts.opportunity.map((r) => r.id) },
    };
  }
  if (conflicts.time.length) {
    return {
      state,
      result: { ok: false, code: "time_taken", message: "The vehicle is already committed at that time.", conflictIds: conflicts.time.map((r) => r.id) },
    };
  }

  const reservation: Reservation = {
    id: newId(),
    resource,
    kind,
    stage,
    startMs: input.startMs,
    endMs: input.endMs,
    opportunityId,
    sourceRefs,
    idempotencyKey,
    checkoutId: str(input.checkoutId, 200) || null,
    paymentReference: null,
    requestReference: str(input.requestReference, 120) || null,
    expiresAtMs: nowMs + input.holdMs,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    conflict: null,
    history: [{ atMs: nowMs, event: stage }],
  };
  return { state: { ...state, reservations: [...state.reservations, reservation] }, result: { ok: true, reservation, reused: false } };
}

/** Attaches the payment page id once it exists (the hold is taken before the page is made). */
export function decideAttachCheckout(
  state: LedgerState,
  ref: { id?: string | null; idempotencyKey?: string | null },
  checkoutId: string,
  nowMs: number,
): { state: LedgerState; result: { ok: boolean; reservation?: Reservation; message?: string } } {
  const r = findClaim(state, ref);
  const id = str(checkoutId, 200);
  if (!r || !id) return { state, result: { ok: false, message: "Reservation not found." } };
  if (!isLive(r, nowMs)) return { state, result: { ok: false, message: "This reservation has lapsed." } };
  if (r.checkoutId === id) return { state, result: { ok: true, reservation: r } };
  const next = withEvent({ ...r, checkoutId: id }, nowMs, "checkout_attached");
  return { state: replace(state, next), result: { ok: true, reservation: next } };
}

/* ---------------------------------------------------------------- check before payment */

export type CheckResult =
  | { ok: true; reservation: Reservation }
  | { ok: false; code: "not_found" | "lapsed" | "released" | "invalidated" | "source_changed"; message: string };

/** Re-validates a claim just before the customer pays (payment page load / pay button). */
export function checkReservation(state: LedgerState, ref: { id?: string | null; idempotencyKey?: string | null; checkoutId?: string | null }, nowMs: number): CheckResult {
  const r = findClaim(state, ref);
  if (!r) return { ok: false, code: "not_found", message: "This booking hold was not found. Please get a new quote." };
  if (r.stage === "invalidated") return { ok: false, code: "invalidated", message: "This offer is no longer available because the journey it depended on changed." };
  if (r.stage === "released") return { ok: false, code: "released", message: "This booking hold was released. Please get a new quote." };
  if (!isLive(r, nowMs)) return { ok: false, code: "lapsed", message: "This booking hold has expired. Please get a new quote." };
  const bad = invalidSourceOf(state, r.sourceRefs);
  if (bad && r.stage !== "confirmed") {
    return { ok: false, code: "source_changed", message: `The journey this offer depends on was ${bad.reason}. This offer is no longer available.` };
  }
  return { ok: true, reservation: r };
}

/* ---------------------------------------------------------------- confirm after payment */

export type ConfirmResult =
  | { ok: true; reservation: Reservation; outcome: "confirmed" | "already_confirmed" | "confirmed_late" | "confirmed_with_conflict"; ownerAlert: boolean }
  | { ok: false; code: "invalid" | "different_payment"; message: string; reservation?: Reservation };

/**
 * Records a payment against its claim. Called by payment finalisation (which is itself
 * exactly-once per checkout). Repeated or delayed confirmations of the same payment are harmless.
 *
 * A payment is never refused here — the money has been taken. If its hold had lapsed or its
 * source changed, the booking is still confirmed:
 *  - "confirmed_late" when the time (and opportunity) are still free;
 *  - "confirmed_with_conflict" when they are not — flagged for the owner to resolve.
 * The agreed price is always honoured; nothing here changes a price or charges anyone.
 */
export function decideConfirm(
  state: LedgerState,
  input: {
    id?: string | null;
    idempotencyKey?: string | null;
    checkoutId?: string | null;
    paymentReference: string;
    /** Used only when no claim exists at all (e.g. a booking made before reservations existed). */
    fallback?: Omit<HoldInput, "holdMs" | "stage">;
  },
  nowMs: number,
  newId: () => string,
): { state: LedgerState; result: ConfirmResult } {
  const paymentReference = str(input.paymentReference, 160);
  if (!paymentReference) return { state, result: { ok: false, code: "invalid", message: "A payment reference is required." } };
  let r = findClaim(state, input);

  if (!r && input.fallback) {
    // A paid booking with no claim: record it so later checks see the time as taken.
    const f = input.fallback;
    const claim: Reservation = {
      id: newId(),
      resource: str(f.resource, 60),
      kind: f.kind === "smart_journey" ? "smart_journey" : "booking",
      stage: "held",
      startMs: f.startMs,
      endMs: f.endMs,
      opportunityId: str(f.opportunityId, 160) || null,
      sourceRefs: [...new Set((f.sourceRefs ?? []).map((s) => str(s, 160)).filter(Boolean))],
      idempotencyKey: str(f.idempotencyKey, 160) || `payment:${paymentReference}`,
      checkoutId: str(f.checkoutId ?? input.checkoutId, 200) || null,
      paymentReference: null,
      requestReference: str(f.requestReference, 120) || null,
      expiresAtMs: nowMs, // already lapsed: confirm below decides late / conflict like any late payment
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      conflict: null,
      history: [{ atMs: nowMs, event: "recorded_from_payment" }],
    };
    if (!claim.resource || !(claim.endMs > claim.startMs)) {
      return { state, result: { ok: false, code: "invalid", message: "Reservation not found and no valid booking time given." } };
    }
    state = { ...state, reservations: [...state.reservations, claim] };
    r = claim;
  }
  if (!r) return { state, result: { ok: false, code: "invalid", message: "Reservation not found." } };

  if (r.stage === "confirmed") {
    if (r.paymentReference === paymentReference) return { state, result: { ok: true, reservation: r, outcome: "already_confirmed", ownerAlert: false } };
    // A second, different payment for the same claim: never a second booking. The owner decides.
    return {
      state,
      result: { ok: false, code: "different_payment", message: "This reservation is already confirmed by a different payment.", reservation: r },
    };
  }

  const stillHeld = isLive(r, nowMs) && (r.stage === "held" || r.stage === "requested");
  const bad = invalidSourceOf(state, r.sourceRefs);
  if (stillHeld && !bad) {
    const next = withEvent({ ...r, stage: "confirmed", paymentReference, expiresAtMs: null }, nowMs, "confirmed");
    return { state: replace(state, next), result: { ok: true, reservation: next, outcome: "confirmed", ownerAlert: false } };
  }

  // Late payment (hold lapsed, released, invalidated, or the source changed): honour it.
  const conflicts = findConflicts(state, r, nowMs);
  const clashing = [...conflicts.time, ...conflicts.opportunity];
  const reasons: string[] = [];
  if (clashing.length) reasons.push("the time or empty journey was taken by another booking");
  if (bad) reasons.push(`the source journey was ${bad.reason}`);
  if (r.stage === "invalidated" && !bad) reasons.push("the offer had been withdrawn");
  if (clashing.length || bad || r.stage === "invalidated") {
    const next = withEvent(
      {
        ...r,
        stage: "confirmed",
        paymentReference,
        expiresAtMs: null,
        conflict: { withIds: [...new Set(clashing.map((c) => c.id))], reason: reasons.join("; ") },
      },
      nowMs,
      "confirmed_with_conflict",
      reasons.join("; "),
    );
    return { state: replace(state, next), result: { ok: true, reservation: next, outcome: "confirmed_with_conflict", ownerAlert: true } };
  }
  const next = withEvent({ ...r, stage: "confirmed", paymentReference, expiresAtMs: null }, nowMs, "confirmed_late");
  return { state: replace(state, next), result: { ok: true, reservation: next, outcome: "confirmed_late", ownerAlert: false } };
}

/* ---------------------------------------------------------------- release */

/**
 * Gives up a claim: an abandoned or closed checkout, a declined or expired request, or a cancelled
 * booking. Releasing twice is harmless.
 */
export function decideRelease(
  state: LedgerState,
  ref: { id?: string | null; idempotencyKey?: string | null; checkoutId?: string | null },
  reason: string,
  nowMs: number,
): { state: LedgerState; result: { ok: boolean; reservation?: Reservation; message?: string } } {
  const r = findClaim(state, ref);
  if (!r) return { state, result: { ok: false, message: "Reservation not found." } };
  if (r.stage === "released" || r.stage === "invalidated") return { state, result: { ok: true, reservation: r } };
  const next = withEvent({ ...r, stage: "released", expiresAtMs: null }, nowMs, "released", str(reason, 120) || undefined);
  return { state: replace(state, next), result: { ok: true, reservation: next } };
}

/* ---------------------------------------------------------------- source changes */

export type SourceChangeResult = {
  /** Unpaid Smart Journey claims withdrawn: the caller closes these payment pages at once. */
  invalidated: Reservation[];
  /** Confirmed Smart Journey bookings that rested on the source: price honoured, owner alerted. */
  confirmedAffected: Reservation[];
};

/**
 * The source journey behind Smart Journey offers was cancelled, rescheduled or reassigned.
 * Every unconfirmed claim resting on it is withdrawn and no new claim may rest on it.
 * Confirmed bookings are never changed; they are reported for the owner.
 */
export function decideSourceChanged(state: LedgerState, sourceRef: string, change: SourceChange, nowMs: number): { state: LedgerState; result: SourceChangeResult } {
  const ref = str(sourceRef, 160);
  if (!ref) return { state, result: { invalidated: [], confirmedAffected: [] } };
  const invalidated: Reservation[] = [];
  const confirmedAffected: Reservation[] = [];
  const reservations = state.reservations.map((r) => {
    if (!r.sourceRefs.includes(ref)) return r;
    if (r.stage === "confirmed") {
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
  return { state: { reservations, invalidSources }, result: { invalidated, confirmedAffected } };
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
 * Returns when the next hold lapses, for the Durable Object alarm.
 */
export function sweepLedger(state: LedgerState, nowMs: number): { state: LedgerState; nextExpiryMs: number | null; lapsed: number; pruned: number } {
  let lapsed = 0;
  const kept: Reservation[] = [];
  let pruned = 0;
  for (const r of state.reservations) {
    let cur = r;
    if ((r.stage === "held" || r.stage === "requested") && r.expiresAtMs !== null && r.expiresAtMs <= nowMs) {
      cur = withEvent({ ...r, stage: "released", expiresAtMs: null }, nowMs, "lapsed");
      lapsed++;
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
  return { state: { reservations: kept, invalidSources }, nextExpiryMs: expiries.length ? Math.min(...expiries) : null, lapsed, pruned };
}

/** Claims overlapping [fromMs, toMs) for the owner's view (references and times only). */
export function listReservations(state: LedgerState, fromMs: number, toMs: number, nowMs: number) {
  return state.reservations
    .filter((r) => r.startMs < toMs && r.endMs > fromMs)
    .sort((a, b) => a.startMs - b.startMs)
    .map((r) => ({ ...r, live: isLive(r, nowMs) }));
}
