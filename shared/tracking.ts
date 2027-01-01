import { formatUkDateTimeValue, parseLondonLocalIso } from "./uk-time";
import type { UnsuccessfulPickupMarker } from "./unsuccessful-pickup";

/** Lifecycle of an active/completed driver journey (owner/driver controls). */
export type JourneyStatus =
  | "idle"
  | "tracking"
  | "arrived_pickup"
  | "en_route"
  | "arrived_destination"
  | "completed"
  | "stopped"
  /** The driver attended but the journey did not go ahead. Never counts as completed or cancelled. */
  | "unsuccessful_pickup";

export type JourneyAction =
  | "start_tracking"
  | "arrived_pickup"
  | "start_journey"
  | "arrived_destination"
  | "complete_journey"
  | "stop_tracking";

export const JOURNEY_STATUS_LABELS: Record<JourneyStatus, string> = {
  idle: "Driver preparing",
  tracking: "Driver on the way",
  arrived_pickup: "Driver has arrived",
  en_route: "Journey underway",
  arrived_destination: "Arrived at destination",
  completed: "Journey completed",
  stopped: "Tracking stopped",
  // Neutral on purpose: this label can reach the customer's tracking page.
  unsuccessful_pickup: "Booking closed",
};

export type TrackingJobRecord = {
  /** Set when this journey was closed as an unsuccessful pickup (shared/unsuccessful-pickup.ts). */
  unsuccessfulPickup?: UnsuccessfulPickupMarker & { previousStatus: JourneyStatus };
  /**
   * Explicit booking type. "bespoke" = manually priced Event / Business Class
   * quotation (not an instant airport booking). Airport automations (return-offer
   * emails, airport pickup reminders) skip these. Missing = ordinary booking.
   */
  bookingType?: "bespoke";
  /** Bespoke quotation reference (MATNI-BQ-…) when bookingType is "bespoke". */
  bespokeQuoteReference?: string;
  /**
   * Golf Transfers: this job is journey `number` of `of` in one paid golf booking
   * (master = the paid booking's payment reference). Only the last journey sends
   * the automatic review request.
   */
  golfJourney?: { masterPaymentReference: string; number: number; of: number };
  /**
   * Concerts & Events: this job is journey `number` of `of` in one paid event booking
   * (master = the paid booking's payment reference). Each journey is its own job, so it is
   * assigned and progressed on its own. Only the last journey sends the automatic review request.
   */
  eventJourney?: { masterPaymentReference: string; number: number; of: number };
  token: string;
  createdAt: string;
  customerName: string;
  customerEmail?: string;
  customerMobile: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  /** Wall-clock pickup in Europe/London as ISO-like local string YYYY-MM-DDTHH:mm */
  pickupAt: string;
  paymentReference?: string;
  /** Outbound vs return leg for round-trip bookings */
  journeyLeg?: "outbound" | "return";
  /** Token of the paired leg (outbound ↔ return) */
  pairedToken?: string;
  /** Google Calendar event for THIS leg only — never the paired leg. */
  calendarEventId?: string;
  driverLat?: number;
  driverLng?: number;
  driverUpdatedAt?: string;
  sharingActive: boolean;
  /**
   * ISO timestamp when the “tracking is now available” reminder was emailed
   * (sent once when the customer window opens, ~1 hour before pickup).
   */
  sharingReminderSentAt?: string;
  /** ISO timestamp when the post-trip Google review request was scheduled (on journey complete). */
  reviewRequestScheduledAt?: string;
  /** ISO timestamp when the review request email becomes due (~2h after completion by default). */
  reviewRequestDueAt?: string;
  /** ISO timestamp when the post-trip Google review request email was sent */
  reviewRequestSentAt?: string;
  /**
   * Set (and saved) BEFORE a review request is handed to the mail provider, cleared again only
   * when the provider definitely refused it. A job that has this but no reviewRequestSentAt is
   * never sent automatically: the outcome is unknown, so it needs the owner's review.
   */
  reviewRequestClaimedAt?: string;
  /** ISO timestamp of the last failed automated/manual review send attempt */
  reviewRequestFailedAt?: string;
  /** Last review-request send error (Resend/provider) — does not affect journey completion */
  reviewRequestLastError?: string;
  /**
   * Set when this journey was completed while the staged Google review sequence was switched on
   * (shared/review-sequence.ts). The sequence then owns its review requests: the single-request
   * sender above never sends for a job that has this, even if the sequence is later switched off.
   */
  reviewSequenceAt?: string;
  /**
   * Whether the last successful review email included the hidden owner BCC.
   * False means the customer email was accepted and the owner copy was not.
   * Absent on older sends, where the outcome was not recorded.
   */
  reviewRequestOwnerBccSent?: boolean;
  customerSharingActive?: boolean;
  customerLat?: number;
  customerLng?: number;
  customerUpdatedAt?: string;
  isAirportTrip?: boolean;
  isFromAirport?: boolean;
  airportCode?: string;
  flightNumber?: string;
  /** Automatic inbound-flight checks (delays, landing) — see shared/flight-watch.ts. */
  flightWatch?: import("./flight-watch").FlightWatchState;
  termsAcceptedAt?: string;
  termsVersion?: string;
  marketingOptIn?: boolean;
  marketingOptInAt?: string;
  marketingConsentVersion?: string;
  /** Set when a refund is issued — job stays visible on the driver dashboard */
  refundedAt?: string;
  refundAmountLabel?: string;
  /** Name of the driver sharing live location */
  activeDriverName?: string;
  /** Driver the job is assigned to (must accept before it appears on their dashboard) */
  assignedDriverName?: string;
  assignmentStatus?: JobAssignmentStatus;
  assignedAt?: string;
  acceptedAt?: string;
  declinedAt?: string;
  /**
   * Snapshot of assigned-driver operational details at assignment time.
   * Immutable for the journey even if the saved driver profile is edited later.
   */
  assignedDriverMobile?: string;
  assignedDriverEmail?: string;
  assignedDriverCarMake?: string;
  assignedDriverCarModel?: string;
  assignedDriverCarColour?: string;
  assignedDriverReg?: string;
  /**
   * Saved driver profile this job is assigned to.
   * Portal sessions must match this key. A request body cannot substitute another key.
   */
  assignedDriverProfileKey?: string;
  /**
   * Owner-entered amount for this journey (not the customer fare).
   * New records store driverPayAmountPence and derive this label from those pence.
   * Legacy records may contain only text such as "£45" until the next write.
   * Do not pay this through SumUp.
   */
  driverPayAmount?: string;
  /** Integer pence. Source of truth for new driver-pay amounts. */
  driverPayAmountPence?: number;
  /** pending until the journey is completed, then unpaid, then paid when the owner records it. */
  driverPayStatus?: "pending" | "unpaid" | "processing" | "paid" | "failed";
  driverPayPaidAt?: string;
  driverPayMethod?: "bank_transfer" | "cash" | "other";
  /** Owner accounting reference. Not a bank-provider payment id in this ledger. */
  driverPayProviderReference?: string;
  driverPayStatusUpdatedAt?: string;
  /** Snapshot of who the obligation belongs to. Independent of later profile edits. */
  driverPayDriverProfileKey?: string;
  driverPayDriverName?: string;
  /**
   * The owner took this journey himself ("Assign to me", #1411): his full fare, for his own records.
   * Never driver pay and never owed to anyone (shared/owner-self-assign.ts).
   */
  ownerAllocation?: import("./owner-self-assign").OwnerAllocation;
  /** Count of GPS points retained for audit (owner only in API responses) */
  driverLocationPointCount?: number;
  driverLocationRecordedFrom?: string;
  driverLocationRecordedTo?: string;
  /** Operational journey lifecycle for customer status + chargeback evidence */
  journeyStatus?: JourneyStatus;
  trackingStartedAt?: string;
  arrivedPickupAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  journeyCompletedAt?: string;
  trackingStoppedAt?: string;
  /**
   * Arrival-at-pickup customer notification (idempotent).
   * Prefer WhatsApp Business API / SMS when configured; Resend email is the current fallback.
   */
  /** "queued": handed to the Email Centre and awaiting delivery — never shown as sent. */
  arrivalNotificationStatus?: "sent" | "queued" | "failed" | "not_configured" | "skipped";
  arrivalNotificationSentAt?: string;
  arrivalNotificationProvider?: "email" | "sms" | "whatsapp";
  arrivalNotificationError?: string;
  /**
   * Driver-on-the-way customer notification (idempotent).
   * Email/status only — no website live-tracking link and no automated WhatsApp Live Location.
   */
  onTheWayNotificationStatus?: "sent" | "queued" | "failed" | "not_configured" | "skipped";
  onTheWayNotificationSentAt?: string;
  onTheWayNotificationProvider?: "email" | "sms" | "whatsapp";
  onTheWayNotificationError?: string;
  /**
   * Owner answer when completing a job: the customer already tipped (yes)
   * or should receive an optional tip link (no). Absent when a driver completes
   * without that question. Never a fare amount.
   */
  tipDecision?: "yes" | "no";
  /** Opaque public tip token. Present only when a tip request was generated. */
  tipToken?: string;
  /** When the completion thank-you text was first prepared. Repeats do not resend. */
  tipWhatsappPreparedAt?: string;
  /**
   * Append-only owner audit when an accidental completion is reopened.
   * Separate from paid-booking edit history.
   */
  reopenHistory?: JourneyReopenAuditEntry[];
  /**
   * Journey-day airport collection information email (one send per leg).
   * Set only after the provider accepts the message. Absent means not sent.
   */
  airportCollectionInfoSentAt?: string;
  /** Four-hour journey reminder, once per outbound/return tracking leg. */
  journeyReminderSentAt?: string;
  journeyReminderFailedAt?: string;
  journeyReminderLastError?: string;
  /** Earlier name for the same per-leg send. Still treated as already sent. */
  airportPickupReminderSentAt?: string;
  airportPickupReminderFailedAt?: string;
  airportPickupReminderLastError?: string;
};

export type DriverLocationPoint = {
  lat: number;
  lng: number;
  recordedAt: string;
  driverName?: string;
  accuracyMeters?: number;
  speedMps?: number;
  headingDegrees?: number;
};

export type JobAssignmentStatus = "unassigned" | "pending" | "accepted" | "declined";

export type TrackingSessionRecord = {
  sessionToken: string;
  jobToken: string;
  createdAt: string;
  expiresAt: string;
  driverName?: string;
  createdByRole: "owner" | "driver";
};

/**
 * Concerts & Events: a booking with several journey jobs asks for a review once, after its
 * final journey. A job that is not part of such a booking is always allowed.
 */
export function eventJourneyAllowsReviewRequest(job: Pick<TrackingJobRecord, "eventJourney">): boolean {
  return !job.eventJourney || job.eventJourney.number === job.eventJourney.of;
}

export function journeyStatusOf(job: Pick<TrackingJobRecord, "journeyStatus">): JourneyStatus {
  return job.journeyStatus ?? "idle";
}

export function customerJourneyLabel(job: Pick<TrackingJobRecord, "journeyStatus" | "sharingActive">): string {
  const status = journeyStatusOf(job);
  if (status === "idle" && job.sharingActive) {
    return JOURNEY_STATUS_LABELS.tracking;
  }
  return JOURNEY_STATUS_LABELS[status];
}

/** Valid next actions from a journey status (owner/driver one-tap controls). */
export function allowedJourneyActions(status: JourneyStatus): JourneyAction[] {
  switch (status) {
    case "idle":
      // Start GPS, mark arrived (WhatsApp), or complete offline without live GPS.
      return ["start_tracking", "arrived_pickup", "complete_journey"];
    case "stopped":
      // Stop Live Tracking ≠ Complete Journey — owner can still arrive or mark finished.
      return ["start_tracking", "arrived_pickup", "complete_journey"];
    case "tracking":
      return ["arrived_pickup", "stop_tracking", "complete_journey"];
    case "arrived_pickup":
      return ["start_journey", "stop_tracking", "complete_journey"];
    case "en_route":
      return ["arrived_destination", "stop_tracking", "complete_journey"];
    case "arrived_destination":
      return ["complete_journey", "stop_tracking"];
    case "completed":
    case "unsuccessful_pickup":
      return [];
    default:
      // Unknown/legacy statuses: still allow arrive + complete (safe fallbacks).
      return ["start_tracking", "arrived_pickup", "complete_journey"];
  }
}

export function applyJourneyAction(
  job: TrackingJobRecord,
  action: JourneyAction,
  atIso = new Date().toISOString(),
): { ok: true; job: TrackingJobRecord } | { ok: false; error: string } {
  const current = journeyStatusOf(job);
  if (!allowedJourneyActions(current).includes(action)) {
    return {
      ok: false,
      error: `Cannot ${action.replaceAll("_", " ")} while journey is ${JOURNEY_STATUS_LABELS[current].toLowerCase()}`,
    };
  }

  const next: TrackingJobRecord = { ...job };

  switch (action) {
    case "start_tracking":
      next.journeyStatus = "tracking";
      next.trackingStartedAt = atIso;
      next.sharingActive = true;
      delete next.trackingStoppedAt;
      break;
    case "arrived_pickup":
      next.journeyStatus = "arrived_pickup";
      // Preserve the original arrival timestamp on any re-application path.
      if (!next.arrivedPickupAt) {
        next.arrivedPickupAt = atIso;
      }
      next.sharingActive = true;
      break;
    case "start_journey":
      next.journeyStatus = "en_route";
      next.journeyStartedAt = atIso;
      next.sharingActive = true;
      break;
    case "arrived_destination":
      next.journeyStatus = "arrived_destination";
      next.arrivedDestinationAt = atIso;
      next.sharingActive = true;
      break;
    case "complete_journey":
      next.journeyStatus = "completed";
      next.journeyCompletedAt = atIso;
      next.sharingActive = false;
      // Close live sharing safely; keep GPS history / evidence fields intact.
      if (!next.trackingStoppedAt) {
        next.trackingStoppedAt = atIso;
      }
      delete next.driverLat;
      delete next.driverLng;
      delete next.driverUpdatedAt;
      delete next.activeDriverName;
      break;
    case "stop_tracking":
      next.journeyStatus = current === "completed" ? "completed" : "stopped";
      next.trackingStoppedAt = atIso;
      next.sharingActive = false;
      delete next.driverLat;
      delete next.driverLng;
      delete next.driverUpdatedAt;
      delete next.activeDriverName;
      break;
  }

  return { ok: true, job: next };
}

/** Owner-facing label for the status a reopened job returns to. */
export function ownerReopenStatusLabel(status: JourneyStatus): string {
  switch (status) {
    case "idle":
      return "Booked / Not started";
    case "tracking":
      return "Driver on the way";
    case "arrived_pickup":
      return "Arrived";
    case "en_route":
      return "Journey started";
    case "arrived_destination":
      return "Arrived at destination";
    case "completed":
      return "Completed";
    case "stopped":
      return "Tracking stopped";
    case "unsuccessful_pickup":
      return "Unsuccessful pickup";
  }
}

/**
 * Most advanced legitimate journey stage recorded before Complete job.
 * Uses existing status values. Completion itself is not a stage to restore.
 */
export function proposedStatusBeforeCompletion(
  job: Pick<
    TrackingJobRecord,
    "arrivedDestinationAt" | "journeyStartedAt" | "arrivedPickupAt" | "trackingStartedAt"
  >,
): Exclude<JourneyStatus, "completed" | "stopped" | "unsuccessful_pickup"> {
  if (job.arrivedDestinationAt?.trim()) return "arrived_destination";
  if (job.journeyStartedAt?.trim()) return "en_route";
  if (job.arrivedPickupAt?.trim()) return "arrived_pickup";
  if (job.trackingStartedAt?.trim()) return "tracking";
  return "idle";
}

/** Complete job writes tracking-stopped and leg timestamps at the same instant. */
export const COMPLETION_CLOCK_TOLERANCE_MS = 2000;

export function completionTimestampsMatch(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const a = left?.trim();
  const b = right?.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return false;
  return Math.abs(aMs - bMs) <= COMPLETION_CLOCK_TOLERANCE_MS;
}

export type JourneyReopenReviewOutcome = "cancelled" | "already_sent" | "none";

export type JourneyReopenAuditEntry = {
  reopenedAt: string;
  reopenedBy: "owner";
  summary: "Job reopened by owner";
  previousStatus: "completed";
  restoredStatus: JourneyStatus;
  originalCompletionTimestamp: string;
  reviewRequest: JourneyReopenReviewOutcome;
};

export type ReopenCompletedJourneyResult = {
  changed: boolean;
  job: TrackingJobRecord;
  restoredStatus: JourneyStatus;
  restoredStatusLabel: string;
  reviewOutcome: JourneyReopenReviewOutcome;
  reviewMessage: string | null;
  audit: JourneyReopenAuditEntry | null;
  unpaidTipTokenToDelete: string | null;
  completionTimestamp: string | null;
};

const REOPEN_ACTIVE_SHARING = new Set<JourneyStatus>([
  "tracking",
  "arrived_pickup",
  "en_route",
  "arrived_destination",
]);

/**
 * Undo a Complete job. Restores the last recorded stage and removes only
 * completion-generated fields. A second call is a no-op.
 * Tip metadata is kept unless the caller has proved it is non-financial
 * and belongs to this completion (`preserveTipMetadata: false`).
 */
export function reopenCompletedJourney(
  job: TrackingJobRecord,
  options?: { nowIso?: string; preserveTipMetadata?: boolean },
): ReopenCompletedJourneyResult {
  const current = journeyStatusOf(job);
  if (current !== "completed") {
    return {
      changed: false,
      job,
      restoredStatus: current,
      restoredStatusLabel: ownerReopenStatusLabel(current),
      reviewOutcome: "none",
      reviewMessage: null,
      audit: null,
      unpaidTipTokenToDelete: null,
      completionTimestamp: null,
    };
  }

  const nowIso = options?.nowIso?.trim() || new Date().toISOString();
  const completedAt = job.journeyCompletedAt?.trim() || "";
  const restoredStatus = proposedStatusBeforeCompletion(job);
  const next: TrackingJobRecord = { ...job, journeyStatus: restoredStatus };
  delete next.journeyCompletedAt;

  const stoppedAt = job.trackingStoppedAt?.trim();
  const stopIsCompletionOnly =
    !stoppedAt || (Boolean(completedAt) && completionTimestampsMatch(stoppedAt, completedAt));
  if (stopIsCompletionOnly) {
    delete next.trackingStoppedAt;
    next.sharingActive = REOPEN_ACTIVE_SHARING.has(restoredStatus);
  } else {
    next.sharingActive = false;
  }

  let unpaidTipTokenToDelete: string | null = null;
  const clearTipMetadata = options?.preserveTipMetadata === false;
  if (clearTipMetadata) {
    const tipToken = next.tipToken?.trim();
    if (tipToken) unpaidTipTokenToDelete = tipToken;
    delete next.tipDecision;
    delete next.tipToken;
    delete next.tipWhatsappPreparedAt;
  }

  // The staged review sequence (if any) is stopped by the caller; a later completion may start again.
  delete next.reviewSequenceAt;

  let reviewOutcome: JourneyReopenReviewOutcome = "none";
  if (job.reviewRequestSentAt?.trim()) {
    reviewOutcome = "already_sent";
  } else if (
    job.reviewRequestScheduledAt?.trim() ||
    job.reviewRequestDueAt?.trim() ||
    job.reviewRequestFailedAt?.trim()
  ) {
    reviewOutcome = "cancelled";
    delete next.reviewRequestScheduledAt;
    delete next.reviewRequestDueAt;
    delete next.reviewRequestFailedAt;
    delete next.reviewRequestLastError;
  }

  const audit: JourneyReopenAuditEntry = {
    reopenedAt: nowIso,
    reopenedBy: "owner",
    summary: "Job reopened by owner",
    previousStatus: "completed",
    restoredStatus,
    originalCompletionTimestamp: completedAt,
    reviewRequest: reviewOutcome,
  };
  next.reopenHistory = [...(job.reopenHistory ?? []), audit];

  const reviewMessage =
    reviewOutcome === "cancelled"
      ? "Pending review request cancelled"
      : reviewOutcome === "already_sent"
        ? "Review request had already been sent"
        : null;

  return {
    changed: true,
    job: next,
    restoredStatus,
    restoredStatusLabel: ownerReopenStatusLabel(restoredStatus),
    reviewOutcome,
    reviewMessage,
    audit,
    unpaidTipTokenToDelete,
    completionTimestamp: completedAt || null,
  };
}

export function normalizeDriverName(name: string): string {
  return name.trim();
}

export function driverNamesMatch(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (!left?.trim() || !right?.trim()) {
    return false;
  }

  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function jobAssignmentStatus(
  job: Pick<TrackingJobRecord, "assignmentStatus">,
): JobAssignmentStatus {
  return job.assignmentStatus ?? "unassigned";
}

export function jobVisibleToDriver(
  job: Pick<TrackingJobRecord, "assignedDriverName" | "assignmentStatus">,
  driverName: string,
): boolean {
  const status = jobAssignmentStatus(job);
  if (status !== "pending" && status !== "accepted") {
    return false;
  }

  return driverNamesMatch(job.assignedDriverName, driverName);
}

export function driverCanOperateJob(
  job: Pick<TrackingJobRecord, "assignedDriverName" | "assignmentStatus">,
  driverName: string,
): boolean {
  return jobAssignmentStatus(job) === "accepted" && driverNamesMatch(job.assignedDriverName, driverName);
}

export function jobPendingForDriver(
  job: Pick<TrackingJobRecord, "assignedDriverName" | "assignmentStatus">,
  driverName: string,
): boolean {
  return jobAssignmentStatus(job) === "pending" && driverNamesMatch(job.assignedDriverName, driverName);
}

export function isAirportPickupJob(
  job: Pick<TrackingJobRecord, "isAirportTrip" | "isFromAirport">,
): boolean {
  return Boolean(job.isAirportTrip && job.isFromAirport);
}

export function driverCanViewFlightInfo(
  job: Pick<
    TrackingJobRecord,
    "assignedDriverName" | "assignmentStatus" | "isAirportTrip" | "isFromAirport"
  >,
  driverName: string,
): boolean {
  return isAirportPickupJob(job) && jobVisibleToDriver(job, driverName);
}

/** Customer map freshness (hide stale live pin). */
export const LOCATION_STALE_MS = 5 * 60 * 1000;
/** Driver dashboard warning when GPS updates stop (iPhone/browser suspension). */
export const DRIVER_GPS_STALE_MS = 2 * 60 * 1000;
/** Minimum metres between stored GPS audit points (unless interval elapsed). */
export const GPS_MIN_MOVE_METERS = 25;
/** Minimum seconds between stored GPS audit points when barely moving. */
export const GPS_MIN_INTERVAL_MS = 20_000;
/** Default retention for GPS audit trail (seconds). Overridable via WORKER env. */
export const DEFAULT_GPS_HISTORY_TTL_SECONDS = 60 * 60 * 24 * 400;
/** Tracking session lifetime for GPS posts (no long-lived owner key on device). */
export const TRACKING_SESSION_TTL_SECONDS = 60 * 60 * 8;

export function isLocationFresh(
  updatedAt: string | undefined,
  now = Date.now(),
  maxAgeMs = LOCATION_STALE_MS,
): boolean {
  if (!updatedAt) {
    return false;
  }

  const updated = new Date(updatedAt).getTime();
  if (Number.isNaN(updated)) {
    return false;
  }

  return now - updated < maxAgeMs;
}

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const r = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

export function shouldStoreGpsPoint(
  previous: DriverLocationPoint | undefined,
  next: Pick<DriverLocationPoint, "lat" | "lng" | "recordedAt">,
): boolean {
  if (!previous) {
    return true;
  }

  const prevAt = new Date(previous.recordedAt).getTime();
  const nextAt = new Date(next.recordedAt).getTime();
  if (!Number.isFinite(prevAt) || !Number.isFinite(nextAt)) {
    return true;
  }

  if (nextAt - prevAt >= GPS_MIN_INTERVAL_MS) {
    return true;
  }

  return haversineMeters(previous.lat, previous.lng, next.lat, next.lng) >= GPS_MIN_MOVE_METERS;
}

export type TrackingWindow = {
  open: boolean;
  opensAt: string;
  closesAt: string;
  pickupAt: string;
  reason?: "too_early" | "too_late" | "open";
};

const OPEN_BEFORE_MS = 60 * 60 * 1000;
const CLOSE_AFTER_MS = 90 * 60 * 1000;

/** Default delay after journey completion before the Google review email (minutes). */
export const DEFAULT_REVIEW_REQUEST_DELAY_MINUTES = 120;

/** Default delay in ms (override via REVIEW_REQUEST_DELAY_MINUTES worker var). */
export const REVIEW_REQUEST_DELAY_MS = DEFAULT_REVIEW_REQUEST_DELAY_MINUTES * 60 * 1000;

/** How long before pickup the customer-facing live map opens. */
export const CUSTOMER_TRACKING_OPEN_BEFORE_MS = OPEN_BEFORE_MS;

/**
 * "handed_over": the review email was handed to the mail service but its outcome is not
 * confirmed here (for example held by the Email Centre for the sending allowance). The Email
 * Centre shows its delivery; nothing is sent again automatically.
 */
export type ReviewRequestStatus = "not_scheduled" | "scheduled" | "handed_over" | "sent" | "failed";

export function resolveReviewRequestDelayMs(configuredMinutes?: string | number): number {
  const raw =
    typeof configuredMinutes === "number"
      ? configuredMinutes
      : Number(String(configuredMinutes ?? "").trim());
  if (Number.isFinite(raw) && raw >= 0 && raw <= 60 * 24 * 14) {
    return Math.round(raw) * 60 * 1000;
  }
  return REVIEW_REQUEST_DELAY_MS;
}

export function getReviewRequestStatus(
  job: Pick<
    TrackingJobRecord,
    | "journeyStatus"
    | "journeyCompletedAt"
    | "reviewRequestScheduledAt"
    | "reviewRequestSentAt"
    | "reviewRequestFailedAt"
    | "reviewRequestClaimedAt"
  >,
): ReviewRequestStatus {
  if (job.reviewRequestSentAt?.trim()) {
    return "sent";
  }
  if (job.reviewRequestClaimedAt?.trim()) {
    return "handed_over";
  }
  if (job.reviewRequestFailedAt?.trim()) {
    return "failed";
  }
  if (job.reviewRequestScheduledAt?.trim() || journeyStatusOf(job) === "completed") {
    if (journeyStatusOf(job) === "completed" || job.journeyCompletedAt?.trim()) {
      return job.reviewRequestScheduledAt?.trim() ? "scheduled" : "not_scheduled";
    }
  }
  return "not_scheduled";
}

/**
 * Idempotently schedule a review request when a journey is marked completed.
 * Does nothing if already scheduled/sent, or if the journey is not completed.
 */
export function ensureReviewRequestScheduled(
  job: TrackingJobRecord,
  delayMs: number = REVIEW_REQUEST_DELAY_MS,
  nowIso = new Date().toISOString(),
): TrackingJobRecord {
  if (journeyStatusOf(job) !== "completed") {
    return job;
  }
  if (job.reviewRequestSentAt?.trim()) {
    return job;
  }
  if (job.reviewRequestScheduledAt?.trim() && job.reviewRequestDueAt?.trim()) {
    return job;
  }

  const completedAt = job.journeyCompletedAt?.trim() || nowIso;
  const completedMs = Date.parse(completedAt);
  const dueAt = Number.isFinite(completedMs)
    ? new Date(completedMs + delayMs).toISOString()
    : new Date(Date.parse(nowIso) + delayMs).toISOString();

  return {
    ...job,
    journeyCompletedAt: job.journeyCompletedAt ?? completedAt,
    reviewRequestScheduledAt: job.reviewRequestScheduledAt ?? nowIso,
    reviewRequestDueAt: job.reviewRequestDueAt ?? dueAt,
  };
}

export function getReviewRequestDueAt(
  job: Pick<TrackingJobRecord, "reviewRequestDueAt" | "journeyCompletedAt">,
  delayMs: number = REVIEW_REQUEST_DELAY_MS,
): Date | null {
  if (job.reviewRequestDueAt?.trim()) {
    const parsed = Date.parse(job.reviewRequestDueAt);
    return Number.isFinite(parsed) ? new Date(parsed) : null;
  }
  if (job.journeyCompletedAt?.trim()) {
    const completedMs = Date.parse(job.journeyCompletedAt);
    return Number.isFinite(completedMs) ? new Date(completedMs + delayMs) : null;
  }
  return null;
}

/** True when a completed journey’s review email is due and not yet sent. */
export function isReviewRequestDue(
  job: Pick<
    TrackingJobRecord,
    | "journeyStatus"
    | "journeyCompletedAt"
    | "reviewRequestDueAt"
    | "reviewRequestSentAt"
    | "refundedAt"
  >,
  delayMs: number = REVIEW_REQUEST_DELAY_MS,
  now = Date.now(),
): boolean {
  if (job.reviewRequestSentAt?.trim()) {
    return false;
  }
  if (job.refundedAt?.trim()) {
    return false;
  }
  if (journeyStatusOf(job) !== "completed") {
    return false;
  }
  const dueAt = getReviewRequestDueAt(job, delayMs);
  return dueAt !== null && now >= dueAt.getTime();
}

export function buildPickupDateTimeLocal(tripDate: string, tripTime: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate) || !/^\d{2}:\d{2}$/.test(tripTime)) {
    return null;
  }

  return `${tripDate}T${tripTime}`;
}

function parseLondonLocal(isoLocal: string): Date | null {
  const trimmed = isoLocal.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return parseLondonLocalIso(`${trimmed}:00`);
  }
  return parseLondonLocalIso(trimmed);
}

export function getJobCompletionAt(pickupAt: string): Date | null {
  const pickup = parseLondonLocal(pickupAt);
  if (!pickup) {
    return null;
  }

  return new Date(pickup.getTime() + CLOSE_AFTER_MS);
}

export function getTrackingWindow(pickupAt: string, now = new Date()): TrackingWindow {
  const pickup = parseLondonLocal(pickupAt);
  if (!pickup) {
    return {
      open: false,
      opensAt: pickupAt,
      closesAt: pickupAt,
      pickupAt,
      reason: "too_early",
    };
  }

  const opensAt = new Date(pickup.getTime() - OPEN_BEFORE_MS);
  const closesAt = new Date(pickup.getTime() + CLOSE_AFTER_MS);
  const open = now >= opensAt && now <= closesAt;

  return {
    open,
    opensAt: opensAt.toISOString(),
    closesAt: closesAt.toISOString(),
    pickupAt,
    reason: now < opensAt ? "too_early" : now > closesAt ? "too_late" : "open",
  };
}

export function formatLondonDateTime(iso: string): string {
  return formatUkDateTimeValue(iso, { withZoneLabel: true, includeYear: false });
}

export function buildPublicTrackUrl(token: string, siteUrl = "https://www.myairporttaxini.co.uk"): string {
  return `${siteUrl.replace(/\/$/, "")}/track/?id=${encodeURIComponent(token)}`;
}

/**
 * Choose tracking jobs that may be marked refunded with booking A.
 * Never includes a paired/related job whose paymentReference differs.
 */
export function selectTrackingJobsForRefundMark(input: {
  primary: TrackingJobRecord;
  relatedByPaymentRef: TrackingJobRecord[];
  pairedJob?: TrackingJobRecord | null;
}): TrackingJobRecord[] {
  const paymentRef = input.primary.paymentReference?.trim() || "";
  const byToken = new Map<string, TrackingJobRecord>();
  byToken.set(input.primary.token, input.primary);

  for (const job of input.relatedByPaymentRef) {
    if (!job?.token) continue;
    if (!paymentRef) {
      // Without a payment ref, never fan out — only the primary token is safe.
      continue;
    }
    if (job.paymentReference?.trim() === paymentRef) {
      byToken.set(job.token, job);
    }
  }

  const paired = input.pairedJob ?? null;
  if (paired?.token && paymentRef && paired.paymentReference?.trim() === paymentRef) {
    byToken.set(paired.token, paired);
  }

  return [...byToken.values()];
}

/** True once the customer tracking window has opened (~1 hour before pickup) and not yet closed. */
export function isTrackingAvailableReminderDue(pickupAt: string, now = Date.now()): boolean {
  const window = getTrackingWindow(pickupAt, new Date(now));
  return window.open;
}

/**
 * Whether the ~1-hour tracking-available reminder should be sent for this job.
 * Pure check — does not send email or mutate state.
 */
export function evaluateTrackingAvailableReminder(
  job: Pick<
    TrackingJobRecord,
    "token" | "refundedAt" | "sharingReminderSentAt" | "customerEmail" | "pickupAt" | "unsuccessfulPickup"
  >,
  now = Date.now(),
): "not_eligible" | "eligible" {
  if (job.sharingReminderSentAt) {
    return "not_eligible";
  }
  if (!job.customerEmail?.trim()) {
    return "not_eligible";
  }
  if (job.refundedAt?.trim() || job.unsuccessfulPickup) {
    return "not_eligible";
  }
  if (!resolveEmailTrackUrl(job)) {
    return "not_eligible";
  }
  if (!isTrackingAvailableReminderDue(job.pickupAt, now)) {
    return "not_eligible";
  }
  return "eligible";
}

/**
 * Secure customer track URL for emails. Returns undefined when the job is missing,
 * refunded/cancelled, or has no token — never invents links from payment refs or secrets.
 */
export function resolveEmailTrackUrl(
  job: Pick<TrackingJobRecord, "token" | "refundedAt" | "unsuccessfulPickup"> | null | undefined,
  siteUrl?: string,
): string | undefined {
  const token = job?.token?.trim();
  if (!token) {
    return undefined;
  }
  if (job?.refundedAt?.trim() || job?.unsuccessfulPickup) {
    return undefined;
  }
  return buildPublicTrackUrl(token, siteUrl);
}

export function generateTrackingToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function generateTrackingSessionToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
