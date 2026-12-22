/**
 * Paid booking amendment policy.
 *
 * Canonical state after finalize: PaidBookingRecord (KV booking:ref:{ref}).
 *
 * Customers never change a booking themselves (owner, 21 Dec 2026). They send a change request
 * (shared/booking-change.ts) that the owner approves, rejects or answers with an alternative:
 * - ≤24h before confirmed pickup (Europe/London): journey changes are not taken online — contact required.
 * - Any extra payment is taken only after approval; the booking changes only once it is paid.
 *
 * Owner/admin may amend anytime (completed-journey protections still apply)
 * and may optionally override the authoritative fare (audit logged).
 *
 * Saved quotes remain separate: schedule changes recalculate without mutating
 * the locked original quote price.
 */

import { hoursUntilPickup, isWithin24HoursOfPickup } from "./refund-ops";
import { formatUkDate, formatUkTime } from "./uk-time";
import type {
  PaidBookingRecord,
  PendingBookingAmendment,
} from "./paid-booking-record";

/** One free customer self-service material/schedule amendment when >24h before pickup. */
export const FREE_CUSTOMER_DATE_TIME_AMENDMENTS = 1;

export const BOOKING_AMENDMENT_POLICY_VERSION = "August 2026 v2";

export type DateTimeAmendmentActor = "Customer" | "Owner" | "System";

export type DateTimeAmendmentAuditEntry = {
  changedAt: string;
  previousTripDate: string;
  previousTripTime: string;
  newTripDate: string;
  newTripTime: string;
  changedBy: DateTimeAmendmentActor;
  /** @deprecated Prefer amendmentHistory fare fields — schedule changes now reprice. */
  farePreserved: boolean;
  previousFare?: number;
  newFare?: number;
  notes?: string;
};

/** Fields that always trigger authoritative server-side repricing. */
export const MATERIAL_REPRICE_FIELDS = [
  "pickupLabel",
  "dropoffLabel",
  "airportCode",
  "isFromAirport",
  "tripDate",
  "tripTime",
  "returnJourney",
  "returnDate",
  "returnTime",
  "passengers",
  "suitcases",
  "childSeats",
  "vehicle",
] as const;

export type MaterialRepriceField = (typeof MATERIAL_REPRICE_FIELDS)[number];

/** Fields that usually update without repricing. */
export const NON_REPRICE_FIELDS = [
  "customerName",
  "customerEmail",
  "mobileNumber",
  "flightNumber",
  "returnFlightNumber",
  "notes",
  "childSeatNotes",
] as const;

export type CustomerScheduleAmendmentDecision =
  | {
      ok: true;
      reason: "free_schedule_amendment_repriced";
      /** Schedule/material self-service always reprices from current authoritative pricing. */
      farePreserved: false;
      hoursUntilPickup: number;
      amendmentsUsed: number;
      amendmentsRemainingAfter: number;
    }
  | {
      ok: false;
      reason:
        | "within_24_hours"
        | "free_quota_exhausted"
        | "material_journey_change"
        | "invalid_schedule"
        | "booking_not_amendable"
        | "no_change"
        | "capacity_not_online"
        | "awaiting_extra_payment";
      message: string;
      hoursUntilPickup?: number | null;
      contactRequired?: boolean;
    };

export type PaidBookingAmendmentView = {
  tripDate: string;
  tripTime: string;
  pickupLabel: string;
  dropoffLabel: string;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  airportCode?: string;
  isFromAirport?: boolean;
  status?: string;
  operationalStatus?: string;
  paymentStatus?: string;
  dateTimeAmendmentCount?: number;
  amountRefunded?: number;
  amount?: number;
  pendingAmendment?: { status?: string } | null;
  mobileNumber?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  notes?: string;
};

export type ProposedBookingAmendment = {
  tripDate?: string;
  tripTime?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  airportCode?: string;
  isFromAirport?: boolean;
  vehicle?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  customerName?: string;
  customerEmail?: string;
  mobileNumber?: string;
  notes?: string;
};

export type FareDifferenceKind = "none" | "additional_payment" | "refund_due";

export type FareDifferencePreview = {
  previousFare: number;
  newFare: number;
  difference: number;
  kind: FareDifferenceKind;
  label: string;
};

export function normalizeScheduleDate(value: string): string {
  return String(value ?? "").trim();
}

export function normalizeScheduleTime(value: string): string {
  const raw = String(value ?? "").trim();
  if (/^\d{2}:\d{2}$/.test(raw)) return raw;
  if (/^\d{2}:\d{2}:\d{2}$/.test(raw)) return raw.slice(0, 5);
  return raw;
}

export function isValidScheduleDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(normalizeScheduleDate(value));
}

export function isValidScheduleTime(value: string): boolean {
  return /^\d{2}:\d{2}$/.test(normalizeScheduleTime(value));
}

function bookingIsActiveForAmendment(booking: PaidBookingAmendmentView): boolean {
  if (booking.operationalStatus === "cancelled" || booking.operationalStatus === "unsuccessful_pickup") return false;
  if (booking.status === "cancelled" || booking.status === "refunded") return false;
  if (booking.paymentStatus === "fully_refunded") return false;
  const refunded = Number(booking.amountRefunded) || 0;
  const amount = Number(booking.amount) || 0;
  if (amount > 0 && refunded > 0 && refunded + 0.001 >= amount) return false;
  return true;
}

export function roundMoneyGbp(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function describeFareDifference(previousFare: number, newFare: number): FareDifferencePreview {
  const previous = roundMoneyGbp(previousFare);
  const next = roundMoneyGbp(newFare);
  const difference = roundMoneyGbp(next - previous);
  if (Math.abs(difference) < 0.005) {
    return {
      previousFare: previous,
      newFare: next,
      difference: 0,
      kind: "none",
      label: "No change to your fare",
    };
  }
  if (difference > 0) {
    return {
      previousFare: previous,
      newFare: next,
      difference,
      kind: "additional_payment",
      label: `Additional payment required: £${difference.toFixed(2)}`,
    };
  }
  return {
    previousFare: previous,
    newFare: next,
    difference: Math.abs(difference),
    kind: "refund_due",
    label: `Refund due: £${Math.abs(difference).toFixed(2)}`,
  };
}

export function materialFieldsChanged(
  current: PaidBookingAmendmentView,
  proposed: ProposedBookingAmendment,
): MaterialRepriceField[] {
  const changed: MaterialRepriceField[] = [];
  const numOr = (value: unknown, fallback: number) => {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const checks: Array<[MaterialRepriceField, string | number | boolean | undefined, string | number | boolean | undefined]> = [
    ["pickupLabel", proposed.pickupLabel, current.pickupLabel],
    ["dropoffLabel", proposed.dropoffLabel, current.dropoffLabel],
    ["airportCode", proposed.airportCode, current.airportCode],
    ["isFromAirport", proposed.isFromAirport, current.isFromAirport],
    ["tripDate", proposed.tripDate !== undefined ? normalizeScheduleDate(proposed.tripDate) : undefined, normalizeScheduleDate(current.tripDate)],
    ["tripTime", proposed.tripTime !== undefined ? normalizeScheduleTime(proposed.tripTime) : undefined, normalizeScheduleTime(current.tripTime)],
    ["returnJourney", proposed.returnJourney, current.returnJourney],
    ["returnDate", proposed.returnDate, current.returnDate],
    ["returnTime", proposed.returnTime, current.returnTime],
    [
      "passengers",
      proposed.passengers !== undefined ? numOr(proposed.passengers, 1) : undefined,
      numOr(current.passengers, 1),
    ],
    [
      "suitcases",
      proposed.suitcases !== undefined ? numOr(proposed.suitcases, 0) : undefined,
      numOr(current.suitcases, 0),
    ],
    [
      "childSeats",
      proposed.childSeats !== undefined ? numOr(proposed.childSeats, 0) : undefined,
      numOr(current.childSeats, 0),
    ],
    ["vehicle", proposed.vehicle, undefined],
  ];
  for (const [field, next, prev] of checks) {
    if (next === undefined) continue;
    if (typeof next === "string" && typeof prev === "string") {
      if (next.trim() !== String(prev ?? "").trim()) changed.push(field);
      continue;
    }
    if (next !== prev) changed.push(field);
  }
  return changed;
}

type AmendmentFieldKind = "text" | "date" | "time" | "count" | "yes-no";

const AMENDMENT_SUMMARY_FIELDS: Array<[key: string, label: string, kind: AmendmentFieldKind]> = [
  ["pickupLabel", "Pickup address", "text"],
  ["dropoffLabel", "Destination", "text"],
  ["tripDate", "Pickup date", "date"],
  ["tripTime", "Pickup time", "time"],
  ["returnJourney", "Return journey", "yes-no"],
  ["returnDate", "Return date", "date"],
  ["returnTime", "Return time", "time"],
  ["passengers", "Passengers", "count"],
  ["suitcases", "Suitcases", "count"],
  ["childSeats", "Child seats", "count"],
  ["airportCode", "Airport", "text"],
  ["flightNumber", "Flight number", "text"],
  ["returnFlightNumber", "Return flight number", "text"],
  ["customerName", "Name", "text"],
  ["customerEmail", "Email", "text"],
  ["mobileNumber", "Mobile", "text"],
  ["vehicle", "Vehicle", "text"],
];

/**
 * Customer-facing "What changed" lines, old → new ("Pickup time: 05:30 → 06:00").
 * Unset and empty/zero/false compare equal, so a booking saved without child
 * seats is not reported as a child seat change when only the time moves.
 */
export function summarizeAmendmentChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  const display = (kind: AmendmentFieldKind, value: unknown): string => {
    const text = String(value ?? "").trim();
    if (kind === "count") return String(Number(value) || 0);
    if (kind === "yes-no") return value === true || text === "true" ? "Yes" : "No";
    if (kind === "date") return text ? formatUkDate(text) : "";
    if (kind === "time") return text ? formatUkTime(text) : "";
    return text;
  };
  const lines: string[] = [];
  for (const [key, label, kind] of AMENDMENT_SUMMARY_FIELDS) {
    if (!(key in after)) continue;
    const was = display(kind, before[key]);
    const now = display(kind, after[key]);
    if (was === now) continue;
    if (kind === "yes-no") lines.push(now === "Yes" ? "Return journey added" : "Return journey removed");
    else if (!was) lines.push(`${label}: ${now}`);
    else lines.push(`${label}: ${was} → ${now || "removed"}`);
  }
  return lines;
}

/**
 * Gate customer self-service before preview/commit.
 * Material journey changes are allowed when >24h + quota remaining — they must
 * still go through server-side authoritative repricing (not fare-preserved).
 */
export function evaluateCustomerAmendmentAccess(input: {
  booking: PaidBookingAmendmentView;
  proposed: ProposedBookingAmendment;
  now?: Date;
}): CustomerScheduleAmendmentDecision {
  const now = input.now ?? new Date();
  const booking = input.booking;

  if (!bookingIsActiveForAmendment(booking)) {
    return {
      ok: false,
      reason: "booking_not_amendable",
      message: "This booking can no longer be changed online.",
    };
  }

  if (booking.pendingAmendment?.status === "awaiting_payment") {
    return {
      ok: false,
      reason: "awaiting_extra_payment",
      message:
        "An amendment payment is already in progress for this booking. Please complete or abandon that payment first.",
    };
  }

  const proposedDate =
    input.proposed.tripDate !== undefined
      ? normalizeScheduleDate(input.proposed.tripDate)
      : normalizeScheduleDate(booking.tripDate);
  const proposedTime =
    input.proposed.tripTime !== undefined
      ? normalizeScheduleTime(input.proposed.tripTime)
      : normalizeScheduleTime(booking.tripTime);

  if (input.proposed.tripDate !== undefined || input.proposed.tripTime !== undefined) {
    if (!isValidScheduleDate(proposedDate) || !isValidScheduleTime(proposedTime)) {
      return {
        ok: false,
        reason: "invalid_schedule",
        message: "Please enter a valid pickup date and time.",
      };
    }
  }

  const changed = materialFieldsChanged(booking, {
    ...input.proposed,
    tripDate: input.proposed.tripDate !== undefined ? proposedDate : undefined,
    tripTime: input.proposed.tripTime !== undefined ? proposedTime : undefined,
  });

  const nonMaterialTouched = NON_REPRICE_FIELDS.some((field) => {
    const value = input.proposed[field as keyof ProposedBookingAmendment];
    if (value === undefined) return false;
    const current = (booking as Record<string, unknown>)[field];
    return String(value).trim() !== String(current ?? "").trim();
  });

  if (changed.length === 0 && !nonMaterialTouched) {
    return {
      ok: false,
      reason: "no_change",
      message: "The proposed details match your current booking.",
    };
  }

  // Non-material-only (name/email/mobile/flight/notes): allowed without 24h / quota burn.
  if (changed.length === 0 && nonMaterialTouched) {
    return {
      ok: true,
      reason: "free_schedule_amendment_repriced",
      farePreserved: false,
      hoursUntilPickup: hoursUntilPickup(booking.tripDate, booking.tripTime, now) ?? 0,
      amendmentsUsed: Math.max(0, Math.floor(Number(booking.dateTimeAmendmentCount) || 0)),
      amendmentsRemainingAfter: Math.max(
        0,
        FREE_CUSTOMER_DATE_TIME_AMENDMENTS -
          Math.max(0, Math.floor(Number(booking.dateTimeAmendmentCount) || 0)),
      ),
    };
  }

  const currentDate = normalizeScheduleDate(booking.tripDate);
  const currentTime = normalizeScheduleTime(booking.tripTime);
  const hours = hoursUntilPickup(currentDate, currentTime, now);
  if (hours == null || isWithin24HoursOfPickup(currentDate, currentTime, now)) {
    return {
      ok: false,
      reason: "within_24_hours",
      message:
        "As your pickup is within 24 hours, changes cannot be made automatically. Please contact My Airport Taxi NI.",
      hoursUntilPickup: hours,
      contactRequired: true,
    };
  }

  const used = Math.max(0, Math.floor(Number(booking.dateTimeAmendmentCount) || 0));
  if (used >= FREE_CUSTOMER_DATE_TIME_AMENDMENTS) {
    return {
      ok: false,
      reason: "free_quota_exhausted",
      message:
        "Your free online change has already been used. Further changes need approval from My Airport Taxi NI.",
      hoursUntilPickup: hours,
      contactRequired: true,
    };
  }

  return {
    ok: true,
    reason: "free_schedule_amendment_repriced",
    farePreserved: false,
    hoursUntilPickup: hours,
    amendmentsUsed: used,
    amendmentsRemainingAfter: FREE_CUSTOMER_DATE_TIME_AMENDMENTS - used - 1,
  };
}

/**
 * Evaluate a customer self-service date/time amendment against stored booking state.
 * Material pickup/destination/party changes use the same 24h + quota gate and must reprice.
 */
export function evaluateCustomerDateTimeAmendment(input: {
  booking: PaidBookingAmendmentView;
  newTripDate: string;
  newTripTime: string;
  proposedPickupLabel?: string;
  proposedDropoffLabel?: string;
  proposedPassengers?: number;
  proposedSuitcases?: number;
  now?: Date;
}): CustomerScheduleAmendmentDecision {
  return evaluateCustomerAmendmentAccess({
    booking: input.booking,
    proposed: {
      tripDate: input.newTripDate,
      tripTime: input.newTripTime,
      pickupLabel: input.proposedPickupLabel,
      dropoffLabel: input.proposedDropoffLabel,
      passengers: input.proposedPassengers,
      suitcases: input.proposedSuitcases,
    },
    now: input.now,
  });
}

/** Customer-facing copy when self-service is blocked inside 24 hours. */
export const WITHIN_24H_AMENDMENT_HEADLINE = "Need to change your journey?";
export const WITHIN_24H_AMENDMENT_BODY =
  "Your travel date, airport, pickup address and destination can’t be changed online from 24 hours before your original pickup time. Please message us on WhatsApp and we’ll do our best to help, subject to availability. Any change we agree does not make your booking refundable.";

export const FREE_AMENDMENT_HINT =
  "One free online change is available more than 24 hours before pickup. Fare may change if journey details differ.";

/**
 * Saved quotes: any date/time change must leave the original locked price untouched
 * and force a fresh authoritative calculation for the new schedule.
 */
export function savedQuoteScheduleChanged(
  locked: { tripDate: string; tripTime: string },
  proposed: { tripDate: string; tripTime: string },
): boolean {
  return (
    normalizeScheduleDate(locked.tripDate) !== normalizeScheduleDate(proposed.tripDate) ||
    normalizeScheduleTime(locked.tripTime) !== normalizeScheduleTime(proposed.tripTime)
  );
}

/** Generate a stable opaque amendment id (hex). */
export function generateAmendmentId(bytes = 16): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Hours an unpaid higher-fare amendment proposal remains payable. */
export const PENDING_AMENDMENT_EXPIRY_HOURS = 6;

export function computePendingAmendmentExpiresAt(
  createdAt: Date = new Date(),
  hours = PENDING_AMENDMENT_EXPIRY_HOURS,
): string {
  return new Date(createdAt.getTime() + hours * 60 * 60 * 1000).toISOString();
}

export function isPendingAmendmentExpired(
  pending: { expiresAt?: string; status?: string },
  now: Date = new Date(),
): boolean {
  if (pending.status === "expired") return true;
  if (pending.status === "abandoned" || pending.status === "committed") return false;
  if (!pending.expiresAt) return false;
  return Date.parse(pending.expiresAt) <= now.getTime();
}

/**
 * Customer self-service fields exposed in /manage-booking/.
 * Fare-sensitive fields always reprice via the authoritative website quote engine.
 * Online passenger capacity remains the instant-quote maximum (4).
 */
export const CUSTOMER_SELF_SERVICE_AMENDMENT_FIELDS = [
  "tripDate",
  "tripTime",
  "pickupLabel",
  "dropoffLabel",
  "passengers",
  "suitcases",
  "childSeats",
  "childSeatNotes",
  "flightNumber",
  "mobileNumber",
] as const;

/** Lower-fare self-service amendments require contact (no automatic refund). */
export const LOWER_FARE_CONTACT_HEADLINE = "This change reduces your journey fare";
export const LOWER_FARE_CONTACT_BODY =
  "Please contact us to complete this amendment. We will not change your paid amount automatically.";

export type ValidatePendingAmendmentResult =
  | { ok: true; pending: PendingBookingAmendment; booking: PaidBookingRecord }
  | { ok: false; reason: string; message: string; booking?: PaidBookingRecord };

/** Re-validate before creating/taking a SumUp top-up for a pending higher-fare amendment. */
export function validatePendingAmendmentForPayment(input: {
  booking: PaidBookingRecord;
  amendmentId?: string;
  now?: Date;
  /**
   * Stripe has already confirmed this payment. The time limit was checked when the page was made and the
   * page closes before the offer ends, so a customer who paid in time is never refused here.
   */
  alreadyPaid?: boolean;
}): ValidatePendingAmendmentResult {
  const now = input.now ?? new Date();
  const booking = input.booking;

  if (
    booking.status === "cancelled" ||
    booking.status === "refunded" ||
    booking.operationalStatus === "cancelled" ||
    booking.operationalStatus === "unsuccessful_pickup" ||
    booking.paymentStatus === "fully_refunded"
  ) {
    return {
      ok: false,
      reason: "booking_not_amendable",
      message: "This booking can no longer be changed online.",
      booking,
    };
  }

  const pending = booking.pendingAmendment;
  if (!pending || pending.status !== "awaiting_payment") {
    return {
      ok: false,
      reason: "no_pending_amendment",
      message: "There is no amendment awaiting payment for this booking.",
      booking,
    };
  }

  if (input.amendmentId && pending.amendmentId !== input.amendmentId) {
    return {
      ok: false,
      reason: "superseded",
      message: "This amendment proposal is no longer current.",
      booking,
    };
  }

  // The owner approves every customer change before anything can be paid (21 Dec 2026).
  if (!pending.ownerApprovedAt && !input.alreadyPaid) {
    return {
      ok: false,
      reason: "approval_required",
      message: "This change needs our approval first. Please send a change request.",
      booking,
    };
  }

  if (!(input.alreadyPaid && pending.ownerApprovedAt) && isPendingAmendmentExpired(pending, now)) {
    return {
      ok: false,
      reason: "expired",
      message: "This amendment payment link has expired. Please start a new change request.",
      booking,
    };
  }

  // 24h gate uses the *confirmed* (current) pickup — cannot escape late policy mid-top-up. A change the
  // owner has approved himself is his decision, and its own time limit applies instead.
  if (!pending.ownerApprovedAt && isWithin24HoursOfPickup(booking.tripDate, booking.tripTime, now)) {
    return {
      ok: false,
      reason: "within_24_hours",
      message:
        "Your pickup is now within 24 hours, so this change cannot be completed automatically. Please contact My Airport Taxi NI.",
      booking,
    };
  }

  if (
    typeof pending.additionalPaymentAmount !== "number" ||
    !Number.isFinite(pending.additionalPaymentAmount) ||
    pending.additionalPaymentAmount <= 0
  ) {
    return {
      ok: false,
      reason: "invalid_amount",
      message: "The additional payment amount is invalid.",
      booking,
    };
  }

  return { ok: true, pending, booking };
}

/** Build a pending amendment record for a higher-fare schedule change (before SumUp). */
export function buildHigherFarePendingAmendment(input: {
  paymentReference: string;
  amendmentId?: string;
  previousFare: number;
  newFare: number;
  proposed: Record<string, string | number | boolean | null | undefined>;
  createdBy?: "Owner" | "Customer";
  ownerApprovedAt?: string;
  acceptsCancellationTerms?: boolean;
  expiresAt?: string;
  now?: Date;
}): PendingBookingAmendment {
  const now = input.now ?? new Date();
  const amendmentId = input.amendmentId || generateAmendmentId();
  const fare = describeFareDifference(input.previousFare, input.newFare);
  return {
    amendmentId,
    createdAt: now.toISOString(),
    expiresAt: input.expiresAt ?? computePendingAmendmentExpiresAt(now),
    createdBy: input.createdBy ?? "Customer",
    ...(input.ownerApprovedAt ? { ownerApprovedAt: input.ownerApprovedAt } : {}),
    ...(input.acceptsCancellationTerms ? { acceptsCancellationTerms: true } : {}),
    proposed: input.proposed,
    previousFare: fare.previousFare,
    newFare: fare.newFare,
    additionalPaymentAmount: fare.difference,
    idempotencyKey: `amend-pay:${input.paymentReference}:${amendmentId}`,
    status: "awaiting_payment",
  };
}
