/**
 * Whether a paid booking is refundable (owner's decisions, 22 Dec 2026). All times are Northern Ireland time.
 *
 *  - More than 24 hours before pickup: full refund of what was paid. 24 hours or less: non-refundable.
 *  - Moving a booking never extends its deadline, and one that has become non-refundable stays that way.
 *  - Customers who booked before this rule keep the terms they booked under. Where their booking was moved
 *    and it isn't clear which date counts, the answer is "review": the owner decides, nothing is automatic.
 *  - Nothing is made up: only pickups actually recorded on the booking are ever used.
 *
 * This decides whether a refund is DUE. The owner can still give one at his discretion, with a written note,
 * and a cancellation by us is still refunded in full.
 */
import { CANCELLATION_POLICY_VERSION } from "./refund-ops";
import { formatUkInstant, parseLondonLocalDateTime } from "./uk-time";

export const CANCELLATION_NOTICE_HOURS = 24;
const NOTICE_MS = CANCELLATION_NOTICE_HOURS * 3_600_000;
/** A booking saved for the first time within this long of being made is a new one, not an old one re-saved. */
const NEW_BOOKING_MS = 3_600_000;

export type CancellationTermsRecord = {
  tripDate: string;
  tripTime: string;
  createdAt?: string;
  cancellationPolicyVersion?: string;
  /** The pickup in force when the booking was first moved under this rule. Never changes afterwards. */
  deadlineTripDate?: string;
  deadlineTripTime?: string;
  /** The customer agreed to this rule when booking, or when asking for a change. Absent = older terms. */
  deadlineRuleAgreed?: "booking" | "change";
  /** The deadline that had already passed when the booking was next moved. Never cleared. */
  nonRefundableSince?: string;
  /** History kept from before this rule. */
  originalTripDate?: string;
  originalTripTime?: string;
  dateTimeAmendmentCount?: number;
  dateTimeAmendmentHistory?: Array<{ previousTripDate?: string; previousTripTime?: string }>;
  amendmentHistory?: Array<{ before?: { tripDate?: string; tripTime?: string } }>;
  editHistory?: Array<{ field: string; previousValue: string }>;
};

export type CancellationStatus = "refundable" | "non_refundable" | "review";

const pickupMs = (date: string | undefined, time: string | undefined): number | null =>
  date?.trim() && time?.trim() ? (parseLondonLocalDateTime(date.trim(), time.trim().slice(0, 5))?.getTime() ?? null) : null;

const ruleAgreed = (b: CancellationTermsRecord) => Boolean(b.deadlineRuleAgreed) || b.cancellationPolicyVersion === CANCELLATION_POLICY_VERSION;

/** Pickups recorded before the booking was moved. unknown = it was moved, but from what isn't recorded. */
function recordedPickups(b: CancellationTermsRecord): { pickups: number[]; unknown: boolean } {
  const found: Array<number | null> = [];
  const edit = (field: string) => b.editHistory?.find((e) => e.field === field)?.previousValue;
  const editedDate = edit("tripDate");
  const editedTime = edit("tripTime");
  if (editedDate !== undefined || editedTime !== undefined) found.push(pickupMs(editedDate ?? b.tripDate, editedTime ?? b.tripTime));
  if (b.originalTripDate || b.originalTripTime) found.push(pickupMs(b.originalTripDate, b.originalTripTime));
  const moved = b.dateTimeAmendmentHistory?.[0];
  if (moved) found.push(pickupMs(moved.previousTripDate, moved.previousTripTime));
  const amended = b.amendmentHistory?.[0];
  if (amended) found.push(pickupMs(amended.before?.tripDate, amended.before?.tripTime));
  const pickups = found.filter((ms): ms is number => ms !== null);
  return { pickups, unknown: !pickups.length && (found.length > 0 || Number(b.dateTimeAmendmentCount) > 0) };
}

type Windows = {
  /** From here a cancellation is non-refundable. */
  finalFrom: number | null;
  /** From here the owner decides, because the booking was moved under older terms. */
  reviewFrom: number | null;
  unknown: boolean;
  /** Exactly 24 hours before counts as late (this rule) or in time (the older terms: "at least 24 hours"). */
  inclusive: boolean;
};

function windowsOf(b: CancellationTermsRecord): Windows {
  const agreed = ruleAgreed(b);
  const current = pickupMs(b.tripDate, b.tripTime);
  const kept = pickupMs(b.deadlineTripDate, b.deadlineTripTime);
  const since = Date.parse(b.nonRefundableSince ?? "");
  // A booking made under this rule has its own deadline, so its history has nothing to add.
  const madeUnderRule = b.deadlineRuleAgreed === "booking" || b.cancellationPolicyVersion === CANCELLATION_POLICY_VERSION;
  const history = madeUnderRule ? { pickups: [], unknown: false } : recordedPickups(b);
  const firm = [current === null ? null : current - NOTICE_MS, Number.isFinite(since) ? since : null, agreed && kept !== null ? kept - NOTICE_MS : null].filter((ms): ms is number => ms !== null);
  const finalFrom = firm.length ? Math.min(...firm) : null;
  const unsure = [...history.pickups, ...(!agreed && kept !== null ? [kept] : [])].map((ms) => ms - NOTICE_MS).filter((ms) => finalFrom === null || ms < finalFrom);
  return { finalFrom, reviewFrom: unsure.length ? Math.min(...unsure) : null, unknown: current === null || history.unknown, inclusive: agreed };
}

function statusAt(w: Windows, at: number): CancellationStatus {
  const passed = (ms: number | null) => ms !== null && (w.inclusive ? at >= ms : at > ms);
  if (passed(w.finalFrom)) return "non_refundable";
  return w.unknown || passed(w.reviewFrom) ? "review" : "refundable";
}

export function cancellationStatus(b: CancellationTermsRecord, at = new Date(Date.now())): CancellationStatus {
  return statusAt(windowsOf(b), at.getTime());
}

/** The moment the full refund stops being certain. Null when that isn't known. */
export function cancellationDeadlineOf(b: CancellationTermsRecord): Date | null {
  const w = windowsOf(b);
  const ms = w.reviewFrom ?? w.finalFrom;
  return w.unknown || ms === null ? null : new Date(ms);
}

/** The deadline is no longer simply 24 hours before the current pickup, so it needs spelling out. */
export function cancellationDeadlineWasKept(b: CancellationTermsRecord): boolean {
  const deadline = cancellationDeadlineOf(b);
  const pickup = pickupMs(b.tripDate, b.tripTime);
  return Boolean(deadline && pickup !== null && deadline.getTime() !== pickup - NOTICE_MS);
}

/**
 * From 24 hours before pickup only minor changes can be asked for online: the pickup in force now, and the one
 * in force when the booking was first moved under this rule. Moves made before the rule don't count.
 */
export function onlyMinorChangesOnline(b: CancellationTermsRecord, at = new Date(Date.now())): boolean {
  const current = pickupMs(b.tripDate, b.tripTime);
  if (current === null) return true;
  const kept = pickupMs(b.deadlineTripDate, b.deadlineTripTime);
  const since = Date.parse(b.nonRefundableSince ?? "");
  return at.getTime() >= Math.min(current - NOTICE_MS, kept === null ? Infinity : kept - NOTICE_MS, Number.isFinite(since) ? since : Infinity);
}

/**
 * Carries the terms from the stored booking onto the copy about to replace it. Used by the one function that
 * writes bookings, so every route that can move a booking is covered, and none can reset or remove the terms.
 */
export function keepCancellationTerms<T extends CancellationTermsRecord>(stored: CancellationTermsRecord | null | undefined, next: T, now = new Date(Date.now())): T {
  if (!stored?.tripDate) {
    // A brand new booking follows this rule, unless its page still showed the customer the older terms.
    const age = now.getTime() - Date.parse(next.createdAt ?? "");
    const isNew = age < NEW_BOOKING_MS && (!next.cancellationPolicyVersion || next.cancellationPolicyVersion === CANCELLATION_POLICY_VERSION);
    return isNew && !next.deadlineRuleAgreed ? { ...next, deadlineRuleAgreed: "booking" } : next;
  }
  const moved = stored.tripDate !== next.tripDate || (stored.tripTime ?? "").slice(0, 5) !== (next.tripTime ?? "").slice(0, 5);
  const carried: Partial<CancellationTermsRecord> = {};
  for (const field of ["deadlineTripDate", "deadlineTripTime", "deadlineRuleAgreed", "nonRefundableSince", "originalTripDate", "originalTripTime", "cancellationPolicyVersion"] as const) {
    if (stored[field]) Object.assign(carried, { [field]: stored[field] });
  }
  if (moved && !carried.deadlineTripDate) {
    carried.deadlineTripDate = stored.tripDate;
    carried.deadlineTripTime = stored.tripTime;
  }
  if (moved && !carried.nonRefundableSince) {
    const w = windowsOf(stored);
    if (statusAt(w, now.getTime()) === "non_refundable") carried.nonRefundableSince = new Date(w.finalFrom!).toISOString();
  }
  return { ...next, ...carried };
}

export type CancellationStanding = {
  status: CancellationStatus;
  nonRefundable: boolean;
  needsReview: boolean;
  /** Not simply 24 hours before the current pickup. */
  kept: boolean;
  deadline: string | null;
  deadlineLabel: string;
  windows: Windows;
};

/** For the customer and the owner: where this booking stands today. */
export function cancellationStanding(b: CancellationTermsRecord, now = new Date(Date.now())): CancellationStanding {
  const windows = windowsOf(b);
  const status = statusAt(windows, now.getTime());
  // Once it is final, the date that matters is the one that made it so.
  const deadline = status === "non_refundable" ? new Date(windows.finalFrom!) : cancellationDeadlineOf(b);
  return {
    status,
    nonRefundable: status === "non_refundable",
    needsReview: status === "review",
    kept: cancellationDeadlineWasKept(b),
    deadline: deadline?.toISOString() ?? null,
    deadlineLabel: deadline ? formatUkInstant(deadline.toISOString()) : "",
    windows,
  };
}

/** The same decision for another moment, e.g. when the customer actually told us. For the refund form. */
export function standingAt(standing: Pick<CancellationStanding, "windows">, at: Date): CancellationStatus {
  return statusAt(standing.windows, at.getTime());
}

/** One line for the updated confirmation, only when the deadline is not the usual one. */
export function cancellationDeadlineNote(b: CancellationTermsRecord, now = new Date(Date.now())): string {
  const s = cancellationStanding(b, now);
  if (s.needsReview) return "If you need to cancel, please contact us and we’ll check the terms you booked under.";
  if (!s.kept || !s.deadline) return "";
  return s.nonRefundable
    ? "This booking is non-refundable. Its cancellation deadline has passed, and changing the booking does not reset it."
    : `To cancel for a full refund, please tell us before ${s.deadlineLabel}. Changing the booking does not extend this.`;
}
