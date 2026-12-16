/**
 * Record Unsuccessful Pickup (owner brief, 15 Dec 2026).
 *
 *   driver reports  → the owner is alerted; the booking does not change
 *   owner confirms  → the journey is closed as "unsuccessful pickup" (or the owner records it directly)
 *   owner decides   → no refund / partial / full / pending. Recorded only; no money moves
 *   owner refunds   → optional, separate step through the existing refund engine (RefundCoordinator)
 *   owner notifies  → optional, separate step: neutral wording, exact text approved first
 *   owner corrects  → closed by mistake: reason + owner key; the journey goes back, the incident is kept
 *
 * Nothing here deletes or rewrites booking, payment, amendment, email, GPS or journey records. They
 * are copied into permanent storage first, then given a marker.
 */
import { owedAfterFailures, paidAnotherWayTotal, type PaidAnotherWay } from "../shared/paid-another-way";
import { findTrackingJobsByPaymentReference, getDriverLocationHistory, getTrackingJob, saveTrackingJob } from "./tracking-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { CARD_REFUSED, CARD_REFUSED_TEXT, amountPaidOf, amountRefundedOf, isUncertainEntry, syncPaidBookingRefundTotalsFromSumUp, type RefundEnv } from "./refund-handlers";
import { withKvRetry } from "./kv-retry";
import type { StripeRefund } from "./refund-status";
import { HttpError, auditStatement, corsWithSessionHeader, json, newId, readJson, requireSession, text, type D1Like, type DriverRow } from "./driver-accounts";
import { calendarEventMatchesTrackingJob, pickStoredCalendarEventIdForLeg } from "../shared/refund-leg-cancel";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { remainingRefundableBalance, resolveOperationalStatus, roundGbp } from "../shared/refund-ops";
import { journeyStatusOf, type DriverLocationPoint, type TrackingJobRecord } from "../shared/tracking";
import { isStripeCheckoutId, isStripePaymentIntentId } from "../shared/stripe-payments";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import {
  REFUND_DECISIONS,
  UNSUCCESSFUL_PICKUP_REASON_LABELS,
  UNSUCCESSFUL_PICKUP_STATUS,
  bookingClosedAsUnsuccessful,
  incidentReference,
  keepUnsuccessfulPickup,
  legWasUnsuccessful,
  ownerWarnings,
  validateReport,
  CORRECTION_REASON_MIN,
  INCIDENT_RETENTION_YEARS,
  waitingMinutes,
  type ContactAttempt,
  type PickupLeg,
  type RefundDecision,
  type UnsuccessfulPickupMarker,
  type UnsuccessfulPickupReason,
  type UnsuccessfulPickupReport,
} from "../shared/unsuccessful-pickup";
import { buildUnsuccessfulPickupNotice, noticePaymentLine } from "../shared/unsuccessful-pickup-email";
import { buildIncidentReport, refundShortfall, renderIncidentReportPdf, type EmailEvidence, type IncidentReport, type PortalJobFacts, type ProcessorFacts } from "../shared/unsuccessful-pickup-report";

export type UnsuccessfulPickupEnv = RefundEnv & { DRIVER_DB?: unknown };

export type UnsuccessfulPickupDeps = {
  ownerAuthorized: (request: Request) => boolean;
  corsHeaders: (origin: string | null) => HeadersInit;
  now?: () => Date;
  /** Reads the payment from the processor. Null when it cannot be read; never throws. */
  processorFacts: (record: PaidBookingRecord) => Promise<ProcessorFacts | null>;
  /** Every refund on the payment with its status in Stripe. Null when Stripe can't be asked. */
  stripeRefunds: (record: PaidBookingRecord) => Promise<StripeRefund[] | null>;
  /** Takes a refund that Stripe failed back off the booking's total, once. */
  refundFailed: (paymentReference: string, failed: { refundId: string; amount: number; reason: string; idempotencyKey: string; at: string }) => Promise<PaidBookingRecord | null>;
  emailEvidence: (record: PaidBookingRecord, now: Date) => Promise<EmailEvidence | null>;
  calendar: {
    configured: boolean;
    mark: (eventId: string, note: string, incidentReference: string) => Promise<"marked" | "already_marked" | "not_found">;
    unmark: (eventId: string, incidentReference: string, note: string) => Promise<"restored" | "not_marked" | "other_mark" | "not_found">;
    startOf: (eventId: string) => Promise<string | undefined>;
  };
  /** The newest refund or cancellation on this booking, from the refund lock's own store (always up to date). */
  lastRefund: (paymentReference: string) => Promise<{ idempotencyKey: string; state: string; updatedAt: string } | null>;
  /** Clears the refund lock left by an attempt that failed. False when that attempt is running or was accepted. */
  releaseRefundAttempt: (paymentReference: string, idempotencyKey: string) => Promise<boolean>;
  /** The existing refund route (owner key check, RefundCoordinator, reconciliation). */
  refund: (request: Request, incident: UnsuccessfulPickupMarker) => Promise<Response>;
  notice: {
    live: (to: string) => boolean;
    send: (input: { sendKey: string; to: string; toName: string; ref: string; paymentReference: string; incidentId: string; email: RenderedBrandedEmail }) => Promise<{ sent: boolean; held: boolean; error?: string }>;
  };
  /** Phone alert to the owner that repeats until acknowledged. */
  alertOwner: (input: { incidentId: string; driverId: string; title: string; body: string }) => Promise<void>;
  closeOwnerAlert: (incidentId: string, note: string) => Promise<void>;
};

type Ctx = { db: D1Like; store: KVNamespace; env: UnsuccessfulPickupEnv; deps: UnsuccessfulPickupDeps; cors: HeadersInit; now: () => Date };

type Row = {
  id: string; reference: string; idempotency_key: string; payment_reference: string; customer_reference: string; leg: PickupLeg;
  tracking_token: string; driver_job_id: string; customer_name: string; pickup: string; dropoff: string;
  reason: UnsuccessfulPickupReason; reported_by: "owner" | "driver"; reporter_id: string; reporter_name: string; driver_id: string; driver_name: string;
  scheduled_pickup_at: string; reported_arrival_at: string; system_arrival_at: string; incident_at: string; waiting_minutes: number;
  contact_attempts: string; customer_response: string; statement: string; private_notes: string;
  device_lat: number | null; device_lng: number | null; device_accuracy_m: number | null; evidence_sha256: string; created_at: string;
  state: "awaiting_review" | "closed" | "dismissed" | "corrected"; reviewed_at: string | null; corrected_at: string | null; reopening: string;
  decision: RefundDecision; decision_seq: number; decision_amount_pence: number | null; decision_outside_pence: number; refunded_pence: number; decision_at: string | null;
  refund_state: "none" | "processing" | "refunded" | "failed"; refund_started_at: string | null; refund_audit_id: string; closing: string;
  refunds: string; refund_checked_at: string | null;
};
type NoticeRow = { incident_id: string; attempt: number; status: "sending" | "sent" | "queued" | "failed"; recipient: string; subject: string; body: string; approved_at: string; updated_at: string; error: string };
type PortalJobRow = PortalJobFacts & { driver_id: string; driver_name: string; booking_reference: string; leg: PickupLeg };
type ClosingStep = { ok: boolean; note?: string };
const CLOSING_STEPS = ["journey", "booking", "driverJob", "calendar"] as const;
type Closing = Partial<Record<(typeof CLOSING_STEPS)[number], ClosingStep>>;

const OWNER_PATH = "/owner/unsuccessful-pickups";
const DRIVER_PATH = "/driver-portal/unsuccessful-pickups";
const LIVE_JOB = "('confirmed','on_the_way','arrived')";
const EVIDENCE_PART_CHARS = 200_000;
/** A refund still "processing" after this is treated as interrupted and may be resumed (same key). */
const REFUND_STALE_MS = 2 * 60 * 1000;

export function isUnsuccessfulPickupPath(pathname: string): boolean {
  return pathname.startsWith(OWNER_PATH) || pathname.startsWith(DRIVER_PATH);
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function parse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
const pence = (gbp: number) => Math.round(gbp * 100);
const gbp = (p: number) => roundGbp(p / 100);
const pounds = (n: number) => `£${n.toFixed(2)}`;

function eventStatement(ctx: Ctx, incidentId: string, actor: "owner" | "driver" | "system", kind: string, detail: Record<string, unknown> = {}) {
  return ctx.db
    .prepare("INSERT INTO unsuccessful_pickup_events (incident_id, at, actor, kind, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(incidentId, ctx.now().toISOString(), actor, kind, JSON.stringify(detail));
}

async function getRow(ctx: Ctx, id: string): Promise<Row> {
  const row = id ? await ctx.db.prepare("SELECT * FROM unsuccessful_pickups WHERE id = ?").bind(id).first<Row>() : null;
  if (!row) throw new HttpError(404, "Incident not found.");
  return row;
}

// ---------------------------------------------------------------- reading the booking

type Subject = {
  booking: PaidBookingRecord;
  leg: PickupLeg;
  job: TrackingJobRecord | null;
  portalJob: PortalJobRow | null;
  scheduledPickupAt: string;
  systemArrivalAt: string;
  pickup: string;
  dropoff: string;
  isAirportPickup: boolean;
};

async function loadSubject(ctx: Ctx, paymentReference: string, leg: PickupLeg): Promise<Subject> {
  const booking = await getPaidBookingRecord(ctx.store, paymentReference);
  if (!booking) throw new HttpError(404, "Booking not found.");
  if (leg === "return" && !booking.returnJourney) throw new HttpError(409, "This booking has no return journey.");
  const jobs = await findTrackingJobsByPaymentReference(ctx.store, paymentReference);
  const job = jobs.find((j) => (leg === "return" ? j.journeyLeg === "return" : j.journeyLeg !== "return")) ?? null;
  const portalJob = await ctx.db
    .prepare(
      `SELECT j.*, d.name AS driver_name FROM driver_jobs j JOIN drivers d ON d.id = j.driver_id
       WHERE j.booking_reference = ? AND j.leg = ? AND (j.status <> 'released' OR j.closed_as <> '')
       ORDER BY CASE WHEN j.status IN ${LIVE_JOB} THEN 0 ELSE 1 END, j.created_at DESC LIMIT 1`,
    )
    .bind(paymentReference, leg)
    .first<PortalJobRow>();
  const isReturn = leg === "return";
  const pickupAt = parseLondonLocalDateTime((isReturn ? booking.returnDate : booking.tripDate) ?? "", (isReturn ? booking.returnTime : booking.tripTime) ?? "");
  if (!pickupAt) throw new HttpError(409, "This journey has no pickup date and time.");
  return {
    booking, leg, job, portalJob,
    scheduledPickupAt: pickupAt.toISOString(),
    systemArrivalAt: job?.arrivedPickupAt?.trim() || portalJob?.arrived_at || "",
    pickup: isReturn ? booking.dropoffLabel : booking.pickupLabel,
    dropoff: isReturn ? booking.pickupLabel : booking.dropoffLabel,
    isAirportPickup: Boolean(booking.isAirportTrip) && (isReturn ? booking.isFromAirport === false : booking.isFromAirport === true),
  };
}

/** Why this journey cannot be closed as an unsuccessful pickup, or null. */
function blockedReason(s: Subject): string | null {
  if (s.booking.isRefundTest || s.booking.isAmendmentTestFixture) return "This is a test booking.";
  if (legWasUnsuccessful(s.booking, s.leg)) return "This journey is already recorded as an unsuccessful pickup.";
  if (resolveOperationalStatus(s.booking) === "cancelled" || s.booking.status === "cancelled" || s.booking.status === "refunded") return "This booking is cancelled.";
  if ((s.booking.cancelledLegs ?? []).includes(s.leg) || s.job?.refundedAt) return "This journey is cancelled.";
  if (s.job && journeyStatusOf(s.job) === "completed") return "This journey is marked complete. Reopen the job first if that was a mistake.";
  if ((s.booking.refundHistory ?? []).some(isUncertainEntry)) return "A refund on this booking is still being confirmed. Try again once it has finished.";
  return null;
}

// ---------------------------------------------------------------- evidence copies

function withoutKeys<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? null, (key, v) => (/token$|accesskey$|sessionid$/i.test(key) ? undefined : v))) as T;
}

/**
 * Only the part of the phone's trail that shows the driver at the pickup is copied: from 15 minutes before
 * arrival (or the pickup time, if earlier) to 2 hours after. Where the driver started from isn't kept.
 */
export function aroundPickup(points: DriverLocationPoint[], systemArrivalAt: string, scheduledPickupAt: string): DriverLocationPoint[] {
  const times = [systemArrivalAt, scheduledPickupAt].map((t) => Date.parse(t)).filter(Number.isFinite);
  if (!times.length) return [];
  const from = Math.min(...times) - 15 * 60_000;
  const to = Math.max(...times) + 2 * 60 * 60_000;
  return points
    .filter((p) => Date.parse(p.recordedAt) >= from && Date.parse(p.recordedAt) <= to)
    .map(({ lat, lng, recordedAt, accuracyMeters }) => ({ lat, lng, recordedAt, ...(accuracyMeters != null ? { accuracyMeters } : {}) }));
}

type EvidenceKind = "booking" | "journey" | "gps" | "emails" | "driver_job" | "payment";

async function collectEvidence(ctx: Ctx, s: Subject): Promise<{ parts: Array<{ kind: EvidenceKind; content: string; sha: string }>; sha: string }> {
  // Link and sign-in keys are live keys to the booking, not evidence: they are the only fields left out.
  const booking = withoutKeys(s.booking);
  const journey = withoutKeys(s.job);
  const gps = s.job ? aroundPickup(await getDriverLocationHistory(ctx.store, s.job.token), s.systemArrivalAt, s.scheduledPickupAt) : [];
  const [emails, payment] = await Promise.all([
    ctx.deps.emailEvidence(s.booking, ctx.now()).catch(() => null),
    ctx.deps.processorFacts(s.booking).catch(() => null),
  ]);
  const parts: Array<{ kind: EvidenceKind; content: string; sha: string }> = [];
  for (const [kind, value] of [["booking", booking], ["journey", journey], ["gps", gps], ["emails", emails], ["driver_job", s.portalJob], ["payment", payment]] as Array<[EvidenceKind, unknown]>) {
    const content = JSON.stringify(value ?? null);
    parts.push({ kind, content, sha: await sha256(content) });
  }
  return { parts, sha: await sha256(parts.map((p) => `${p.kind}:${p.sha}`).join("\n")) };
}

function evidenceStatements(ctx: Ctx, incidentId: string, stage: "reported" | "closing" | "correcting", parts: Array<{ kind: EvidenceKind; content: string; sha: string }>) {
  const at = ctx.now().toISOString();
  return parts.flatMap(({ kind, content, sha }) => {
    const out = [];
    for (let i = 0, part = 0; i < content.length; i += EVIDENCE_PART_CHARS, part++) {
      out.push(
        ctx.db
          .prepare("INSERT INTO unsuccessful_pickup_evidence (incident_id, stage, kind, part, content, sha256, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .bind(incidentId, stage, kind, part, content.slice(i, i + EVIDENCE_PART_CHARS), sha, at),
      );
    }
    return out;
  });
}

async function readEvidence(ctx: Ctx, incidentId: string) {
  const rows = (await ctx.db
    .prepare("SELECT kind, content, sha256 FROM unsuccessful_pickup_evidence WHERE incident_id = ? AND stage = 'reported' ORDER BY kind, part")
    .bind(incidentId)
    .all<{ kind: EvidenceKind; content: string; sha256: string }>()).results ?? [];
  const joined = new Map<string, { content: string; sha: string }>();
  for (const r of rows) joined.set(r.kind, { content: (joined.get(r.kind)?.content ?? "") + r.content, sha: r.sha256 });
  let intact = joined.size > 0;
  for (const { content, sha } of joined.values()) if ((await sha256(content)) !== sha) intact = false;
  const get = <T>(kind: EvidenceKind): T | null => parse<T | null>(joined.get(kind)?.content ?? "null", null);
  return {
    intact,
    booking: get<PaidBookingRecord>("booking"),
    journey: get<TrackingJobRecord>("journey"),
    gps: get<DriverLocationPoint[]>("gps") ?? [],
    emails: get<EmailEvidence>("emails"),
    portalJob: get<PortalJobFacts>("driver_job"),
    payment: get<ProcessorFacts>("payment"),
  };
}

// ---------------------------------------------------------------- recording

async function record(
  ctx: Ctx,
  s: Subject,
  report: UnsuccessfulPickupReport,
  who: { by: "owner" | "driver"; reporterId: string; reporterName: string; driverId: string; driverName: string; idempotencyKey: string },
): Promise<{ row: Row; alreadyRecorded: boolean }> {
  const existing = await ctx.db.prepare("SELECT * FROM unsuccessful_pickups WHERE idempotency_key = ?").bind(who.idempotencyKey).first<Row>();
  if (existing) return { row: existing, alreadyRecorded: true };
  const blocked = blockedReason(s);
  if (blocked) throw new HttpError(409, blocked);
  // Never copy, or save over, a booking that a refund has only just changed.
  await bookingIsUpToDate(ctx, s.booking);

  const id = newId("up");
  const at = ctx.now().toISOString();
  const { parts, sha } = await collectEvidence(ctx, s);
  const reference = incidentReference(id);
  const state = who.by === "owner" ? "closed" : "awaiting_review";
  try {
    // One batch: the incident, its evidence copies and its first event are saved together or not at all.
    await ctx.db.batch([
      ctx.db
        .prepare(
          `INSERT INTO unsuccessful_pickups (id, reference, idempotency_key, payment_reference, customer_reference, leg, tracking_token, driver_job_id,
             customer_name, pickup, dropoff, reason, reported_by, reporter_id, reporter_name, driver_id, driver_name, scheduled_pickup_at,
             reported_arrival_at, system_arrival_at, incident_at, waiting_minutes, contact_attempts, customer_response, statement, private_notes,
             device_lat, device_lng, device_accuracy_m, evidence_sha256, created_at, state, reviewed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id, reference, who.idempotencyKey, s.booking.paymentReference, s.booking.customerReference ?? "", s.leg, s.job?.token ?? "", s.portalJob?.id ?? "",
          s.booking.customerName, s.pickup, s.dropoff, report.reason, who.by, who.reporterId, who.reporterName, who.driverId, who.driverName, s.scheduledPickupAt,
          report.arrivedAt, s.systemArrivalAt, report.incidentAt, waitingMinutes(s.systemArrivalAt || report.arrivedAt, report.incidentAt),
          JSON.stringify(report.contactAttempts), report.customerResponse, report.statement, report.privateNotes,
          report.location?.lat ?? null, report.location?.lng ?? null, report.location?.accuracyMetres ?? null, sha, at, state, state === "closed" ? at : null,
        ),
      ...evidenceStatements(ctx, id, "reported", parts),
      eventStatement(ctx, id, who.by, who.by === "owner" ? "recorded_and_closed" : "reported", { reason: report.reason }),
    ]);
  } catch (error) {
    // Two people (or two taps) at once: the unique indexes let exactly one through.
    const same = await ctx.db.prepare("SELECT * FROM unsuccessful_pickups WHERE idempotency_key = ?").bind(who.idempotencyKey).first<Row>();
    if (same) return { row: same, alreadyRecorded: true };
    const open = await ctx.db
      .prepare("SELECT * FROM unsuccessful_pickups WHERE payment_reference = ? AND leg = ? AND state IN ('awaiting_review','closed')")
      .bind(s.booking.paymentReference, s.leg)
      .first<Row>();
    if (open) {
      throw new HttpError(
        409,
        open.state === "awaiting_review" && who.by === "owner"
          ? `${open.reporter_name} has already reported this pickup (${open.reference}). Review that report instead.`
          : `This pickup has already been recorded (${open.reference}).`,
        { incidentId: who.by === "owner" ? open.id : undefined },
      );
    }
    throw error;
  }
  return { row: await getRow(ctx, id), alreadyRecorded: false };
}

// ---------------------------------------------------------------- closing the journey

function markerOf(row: Row): UnsuccessfulPickupMarker {
  return { incidentId: row.id, reference: row.reference, leg: row.leg, reason: row.reason, closedAt: row.reviewed_at ?? row.created_at };
}

/**
 * Applies a confirmed incident to the journey, the booking, the driver's job and the diary. Every
 * step can be repeated safely; a step that fails is reported and can be retried from the incident.
 */
async function applyClosing(ctx: Ctx, row: Row): Promise<Closing> {
  const marker = markerOf(row);
  const closing: Closing = {};
  const step = async (name: keyof Closing, run: () => Promise<string | void>) => {
    try {
      // A correction on another screen stops a closing (or its retry) part-way.
      if ((await getRow(ctx, row.id)).state !== "closed") throw new Error("This incident is no longer closed");
      const note = await run();
      closing[name] = { ok: true, ...(note ? { note } : {}) };
    } catch (error) {
      console.error(`unsuccessful-pickup ${name} failed`, error instanceof Error ? error.message : error);
      closing[name] = { ok: false, note: error instanceof Error ? error.message.slice(0, 200) : "Failed" };
    }
  };

  await step("journey", async () => {
    const job = row.tracking_token ? await getTrackingJob(ctx.store, row.tracking_token) : null;
    if (!job) return "No live job to close";
    if (job.unsuccessfulPickup) return;
    const { leg: _leg, ...rest } = marker;
    const closed = {
      ...job,
      journeyStatus: UNSUCCESSFUL_PICKUP_STATUS,
      unsuccessfulPickup: { ...rest, leg: row.leg, previousStatus: journeyStatusOf(job) },
      // Stops live sharing. Every recorded time, position and message on the job stays as it was.
      sharingActive: false,
      customerSharingActive: false,
    };
    await withKvRetry(() => saveTrackingJob(ctx.store, closed));
  });

  await step("booking", async () => {
    const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
    if (!booking) throw new Error("Booking not found");
    if (legWasUnsuccessful(booking, row.leg)) return;
    const next = { ...booking, unsuccessfulPickups: [...(booking.unsuccessfulPickups ?? []), marker] };
    await withKvRetry(() => savePaidBookingRecord(ctx.store, keepUnsuccessfulPickup(next, null)));
  });

  await step("driverJob", async () => {
    const at = ctx.now().toISOString();
    // Nobody can be offered, or accept, a journey that has been closed.
    const offers = (await ctx.db.prepare("SELECT id FROM job_offers WHERE booking_reference = ? AND leg = ? AND status = 'open'").bind(row.payment_reference, row.leg).all<{ id: string }>()).results ?? [];
    for (const offer of offers) {
      await ctx.db.batch([
        ctx.db.prepare("UPDATE job_offers SET status = 'withdrawn', closed_at = ? WHERE id = ? AND status = 'open'").bind(at, offer.id),
        auditStatement(ctx.db, at, "owner", "owner", "offer.withdrawn", null, { offerId: offer.id, reference: row.payment_reference, leg: row.leg, reason: `Unsuccessful pickup ${row.reference}` }),
      ]);
    }
    const live = await ctx.db
      .prepare(`SELECT id, driver_id, status FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status IN ${LIVE_JOB}`)
      .bind(row.payment_reference, row.leg)
      .first<{ id: string; driver_id: string; status: string }>();
    if (!live) return offers.length ? "The open offer to drivers was withdrawn" : "No open driver portal job";
    await ctx.db.batch([
      ctx.db
        .prepare(`UPDATE driver_jobs SET status = 'released', closed_as = 'unsuccessful_pickup', released_at = ?, release_reason = ? WHERE id = ? AND status IN ${LIVE_JOB}`)
        .bind(at, `Unsuccessful pickup ${row.reference}`, live.id),
      ctx.db.prepare("UPDATE job_change_requests SET status = 'superseded', responded_at = ? WHERE job_id = ? AND status = 'pending'").bind(at, live.id),
      auditStatement(ctx.db, at, "owner", "owner", "job.unsuccessful_pickup", live.driver_id, { jobId: live.id, reference: row.payment_reference, leg: row.leg, incident: row.reference, previousStatus: live.status }),
    ]);
  });

  await step("calendar", async () => {
    if (!ctx.deps.calendar.configured) return "Calendar not connected";
    const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
    const job = row.tracking_token ? await getTrackingJob(ctx.store, row.tracking_token) : null;
    const ids = (booking?.calendarEventIds ?? []).map((id) => id.trim()).filter(Boolean);
    if (!booking || !ids.length) return "No diary entry is linked to this booking";
    let eventId = pickStoredCalendarEventIdForLeg({ cancelLeg: row.leg, jobCalendarEventId: job?.calendarEventId, calendarEventIdsByLeg: booking.calendarEventIdsByLeg }).eventId;
    if (!eventId && !booking.returnJourney && ids.length === 1) eventId = ids[0];
    if (!eventId && job) {
      // Older return bookings: match by start time, never guess between the two journeys.
      for (const id of ids) if (calendarEventMatchesTrackingJob(await ctx.deps.calendar.startOf(id), job)) { eventId = id; break; }
    }
    if (!eventId) throw new Error("Couldn't tell which diary entry is this journey. Please update it yourself.");
    const result = await ctx.deps.calendar.mark(eventId, `${UNSUCCESSFUL_PICKUP_REASON_LABELS[row.reason]}\nIncident: ${row.reference}\nThe payment has not been changed by this.`, row.reference);
    return result === "not_found" ? "The diary entry no longer exists" : undefined;
  });

  await ctx.db.batch([
    ctx.db.prepare("UPDATE unsuccessful_pickups SET closing = ? WHERE id = ?").bind(JSON.stringify(closing), row.id),
    eventStatement(ctx, row.id, "system", "closing_steps", closing),
  ]);
  return closing;
}

// ---------------------------------------------------------------- correcting a mistake

/**
 * Puts a journey back after its incident was closed by mistake. The incident, its evidence and its
 * history stay exactly as they were. No job, booking or diary entry is created: each step only
 * undoes what this incident did, so it can be repeated and can never leave two live jobs.
 */
async function applyReopening(ctx: Ctx, row: Row): Promise<void> {
  const again = await ctx.db
    .prepare("SELECT reference FROM unsuccessful_pickups WHERE payment_reference = ? AND leg = ? AND state = 'closed'")
    .bind(row.payment_reference, row.leg)
    .first<{ reference: string }>();
  if (again) throw new HttpError(409, `This pickup has since been recorded again (${again.reference}), so there is nothing to put back.`);
  const reopening: Closing = {};
  const step = async (name: keyof Closing, run: () => Promise<string | void>) => {
    try {
      const note = await run();
      reopening[name] = { ok: true, ...(note ? { note } : {}) };
    } catch (error) {
      console.error(`unsuccessful-pickup reopen ${name} failed`, error instanceof Error ? error.message : error);
      reopening[name] = { ok: false, note: error instanceof Error ? error.message.slice(0, 200) : "Failed" };
    }
  };

  await step("journey", async () => {
    const job = row.tracking_token ? await getTrackingJob(ctx.store, row.tracking_token) : null;
    if (!job) return "The journey job has expired, so there was nothing to put back";
    if (job.unsuccessfulPickup?.incidentId !== row.id) return;
    const { unsuccessfulPickup, ...rest } = job;
    // Live sharing stays off: the driver starts it again if it is needed.
    await withKvRetry(() => saveTrackingJob(ctx.store, { ...rest, journeyStatus: unsuccessfulPickup.previousStatus }));
  });

  await step("booking", async () => {
    const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
    if (!booking) return "The booking record has expired, so there was nothing to put back";
    const marker = markerOf(row);
    const corrected = { incidentId: row.id, reference: row.reference, leg: row.leg, closedAt: marker.closedAt, correctedAt: row.corrected_at ?? ctx.now().toISOString() };
    const others = (booking.correctedPickups ?? []).filter((m) => m.incidentId !== row.id);
    await withKvRetry(() => savePaidBookingRecord(ctx.store, keepUnsuccessfulPickup({ ...booking, correctedPickups: [...others, corrected] }, null)));
  });

  await step("driverJob", async () => {
    const closed = await ctx.db
      .prepare("SELECT id, driver_id, on_the_way_at, arrived_at FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status = 'released' AND closed_as = 'unsuccessful_pickup' AND release_reason = ?")
      .bind(row.payment_reference, row.leg, `Unsuccessful pickup ${row.reference}`)
      .first<{ id: string; driver_id: string; on_the_way_at: string | null; arrived_at: string | null }>();
    if (!closed) return "No driver portal job to put back";
    const driver = await ctx.db.prepare("SELECT name, status FROM drivers WHERE id = ?").bind(closed.driver_id).first<{ name: string; status: string }>();
    if (driver?.status !== "approved") return `${driver?.name ?? "The driver"} is no longer approved, so the job wasn't put back. Choose a driver yourself if one is needed.`;
    const other = await ctx.db
      .prepare(`SELECT id FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status IN ${LIVE_JOB}`)
      .bind(row.payment_reference, row.leg)
      .first<{ id: string }>();
    if (other) return "Another driver already has this job, so the first one wasn't put back";
    const status = closed.arrived_at ? "arrived" : closed.on_the_way_at ? "on_the_way" : "confirmed";
    // The database allows one live job per journey, so two live jobs are impossible even in a race.
    await ctx.db.batch([
      ctx.db.prepare("UPDATE driver_jobs SET status = ?, closed_as = '', released_at = NULL, release_reason = '' WHERE id = ? AND status = 'released' AND closed_as = 'unsuccessful_pickup'").bind(status, closed.id),
      auditStatement(ctx.db, ctx.now().toISOString(), "owner", "owner", "job.unsuccessful_pickup_corrected", closed.driver_id, { jobId: closed.id, reference: row.payment_reference, leg: row.leg, incident: row.reference, restoredStatus: status }),
    ]);
    return `${driver.name} has the job back. Let them know.`;
  });

  await step("calendar", async () => {
    if (!ctx.deps.calendar.configured) return "Calendar not connected";
    const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
    const note = `The unsuccessful pickup above (${row.reference}) was recorded by mistake. This journey is active again.`;
    // Every linked entry is checked; only the one carrying this incident's mark is changed.
    let otherMark = false;
    for (const id of (booking?.calendarEventIds ?? []).map((x) => x.trim()).filter(Boolean)) {
      const result = await ctx.deps.calendar.unmark(id, row.reference, note);
      if (result === "restored") return;
      if (result === "other_mark") otherMark = true;
    }
    // The other journey of a return can rightly carry its own mark.
    if (otherMark && !booking?.unsuccessfulPickups?.length) throw new Error("The diary entry is still marked as an unsuccessful pickup. Please change its title yourself.");
    return parse<Closing>(row.closing, {}).calendar?.ok && booking?.calendarEventIds?.length ? "No marked diary entry was found" : undefined;
  });

  await ctx.db.batch([
    ctx.db.prepare("UPDATE unsuccessful_pickups SET reopening = ? WHERE id = ?").bind(JSON.stringify(reopening), row.id),
    eventStatement(ctx, row.id, "system", "reopening_steps", reopening),
  ]);
}

async function correct(ctx: Ctx, request: Request, row: Row, body: Record<string, unknown>) {
  // Already corrected: only finish any step that failed.
  if (row.state === "corrected") return applyReopening(ctx, row);
  if (row.state !== "closed") throw new HttpError(409, "Only a closed incident can be corrected.");
  const reason = text(body.reason, 1000);
  if (reason.length < CORRECTION_REASON_MIN) throw new HttpError(400, "Say what was wrong, in a few words. It is kept with the incident.", { field: "reason" });
  const key = text(body.confirmOwnerKey, 300);
  if (!key || !ctx.deps.ownerAuthorized(new Request(request.url, { headers: { "X-Owner-Key": key } }))) throw new HttpError(401, "Re-enter your owner key to correct this incident.");
  if (row.refund_state === "processing") throw new HttpError(409, "A refund is being sent for this incident. Finish it first, then correct the incident.");

  await settleFailedAttempt(ctx, row);
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  if (booking) await bookingIsUpToDate(ctx, booking, row);
  if ((booking?.refundHistory ?? []).some(isUncertainEntry)) throw new HttpError(409, "A refund on this booking is still being confirmed. Try again once it has finished.");
  const refunded = booking ? moneyOf(booking, row).incidentRefunded : gbp(row.refunded_pence + (row.refund_state === "refunded" ? row.decision_amount_pence ?? 0 : 0));
  const notice = await ctx.db.prepare("SELECT status FROM unsuccessful_pickup_notices WHERE incident_id = ?").bind(row.id).first<{ status: string }>();
  const told = notice && notice.status !== "failed" ? notice.status : "none";
  // A correction can't bring money or a message back, so the owner has to say they know that.
  if ((refunded > 0 || told !== "none") && body.acknowledgeSent !== true) {
    throw new HttpError(409, `${refunded > 0 ? `${incidentPendingPence(row) > 0 ? `A refund of ${pounds(gbp(incidentPendingPence(row)))} is already with Stripe and can't be stopped. ` : `${pounds(refunded)} has already been refunded and stays refunded. `}` : ""}${told !== "none" ? "The customer has already been sent a message about this. " : ""}Tick to confirm you know this, then try again.`, { needsAcknowledgement: true });
  }

  const at = ctx.now().toISOString();
  let parts: Awaited<ReturnType<typeof collectEvidence>>["parts"] = [];
  if (booking) parts = (await collectEvidence(ctx, await loadSubject(ctx, row.payment_reference, row.leg))).parts;
  try {
    // All or nothing. The database refuses this while a refund is being sent, or if it was already done.
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO unsuccessful_pickup_corrections (incident_id, at, reason, decision, refunded_pence, customer_message) VALUES (?, ?, ?, ?, ?, ?)").bind(row.id, at, reason, row.decision, pence(refunded), told),
      ctx.db.prepare("UPDATE unsuccessful_pickups SET state = 'corrected', corrected_at = ? WHERE id = ?").bind(at, row.id),
      ...evidenceStatements(ctx, row.id, "correcting", parts),
      eventStatement(ctx, row.id, "owner", "corrected", { reason, decisionBefore: row.decision, refunded, customerMessage: told }),
    ]);
  } catch (error) {
    const now = await getRow(ctx, row.id);
    if (now.state !== "corrected") {
      if (now.refund_state === "processing") throw new HttpError(409, "A refund is being sent for this incident. Finish it first, then correct the incident.");
      throw error;
    }
    return; // A second tap: the first request has done it.
  }
  await applyReopening(ctx, await getRow(ctx, row.id));
}

// ---------------------------------------------------------------- how long it is kept

/** Removes incidents older than the retention period, with everything copied for them. Run by the cron. */
export async function purgeExpiredIncidents(db: D1Like, now: Date): Promise<number> {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - INCIDENT_RETENTION_YEARS);
  const old = (await db.prepare("SELECT id FROM unsuccessful_pickups WHERE created_at < ? ORDER BY created_at LIMIT 20").bind(cutoff.toISOString()).all<{ id: string }>()).results ?? [];
  for (const { id } of old) {
    await db.batch([
      ...["evidence", "events", "notices", "corrections"].map((t) => db.prepare(`DELETE FROM unsuccessful_pickup_${t} WHERE incident_id = ?`).bind(id)),
      db.prepare("DELETE FROM unsuccessful_pickups WHERE id = ?").bind(id),
    ]);
  }
  return old.length;
}

// ---------------------------------------------------------------- money

type Money = { paid: number; refunded: number; remaining: number; refundableHere: number; separatePayments: number; incidentRefunded: number };

/** One key per decision: a retry resumes the same operation, a new decision is a new one. */
const refundKey = (row: Pick<Row, "id" | "decision_seq">) => `up-${row.id}-${row.decision_seq}`;
const accepted = (e: { processorAcceptedAt?: string; processorFailedAt?: string; success?: boolean }) => !e.processorFailedAt && Boolean(e.processorAcceptedAt || e.success);

/** Refunds on the payment that the dashboard has no accepted entry for: made in Stripe, or sent with the reply lost. */
function outsidePence(booking: PaidBookingRecord, stripeRefundedGbp = 0): number {
  const recorded = (booking.refundHistory ?? []).filter(accepted).reduce((sum, e) => sum + pence(e.refundAmount), 0);
  return Math.max(0, pence(Math.max(amountRefundedOf(booking), stripeRefundedGbp)) - recorded);
}

/** How much of the current decision has already reached the customer. Another journey's refund never counts. */
function coveredPence(row: Row, booking: PaidBookingRecord, stripeRefundedGbp = 0): number {
  if (row.decision_amount_pence == null) return 0;
  // After a failure the decision has a new key; what went through under the earlier key still counts.
  const keys = new Set([refundKey(row), ...refundsOf(row).filter((r) => !r.outside && r.status !== "failed" && r.at >= (row.decision_at ?? "")).map((r) => r.key)]);
  const sent = (booking.refundHistory ?? []).filter((e) => keys.has(e.idempotencyKey) && accepted(e)).reduce((sum, e) => sum + pence(e.refundAmount), 0);
  const outside = Math.max(0, outsidePence(booking, stripeRefundedGbp) - row.decision_outside_pence);
  return Math.min(row.decision_amount_pence, sent + outside);
}

// ---------------------------------------------------------------- refund status, from Stripe

/** One refund for an incident. `id` is empty until it has been found in Stripe; "*" stands for several made outside the dashboard. */
type TrackedRefund = { id: string; p: number; status: "pending" | "succeeded" | "failed" | "unknown" | "paid_another_way"; seq: number; at: string; key: string; outside: boolean; reason?: string };
const refundsOf = (row: Pick<Row, "refunds">) => parse<TrackedRefund[]>(row.refunds ?? "[]", []);
const unconfirmed = (r: TrackedRefund) => r.status === "pending" || r.status === "unknown";
/** The part of what Stripe already sent for this decision that isn't being followed yet. */
const outsideToTrack = (row: Row, covered: number) => Math.max(0, covered - refundsOf(row).filter((r) => r.outside && r.status !== "failed" && r.at >= (row.decision_at ?? "")).reduce((n, r) => n + r.p, 0));
/** Accepted by Stripe for this incident, but not confirmed as successful. */
const incidentPendingPence = (row: Pick<Row, "refunds">) => refundsOf(row).filter(unconfirmed).reduce((n, r) => n + r.p, 0);
/** Stripe can fail a refund up to about 30 days after it succeeded. */
const REFUND_WATCH_MS = 40 * 24 * 60 * 60_000;

/** What the owner sees. "refunded" in the database only means accepted, so it is never shown as it is. */
export function shownRefundState(row: Pick<Row, "refund_state" | "refunds" | "decision_seq" | "decision_at">): "none" | "processing" | "pending" | "unconfirmed" | "successful" | "failed" | "paid_another_way" {
  if (row.refund_state !== "refunded") return row.refund_state;
  const mine = refundsOf(row).filter((r) => r.status !== "failed" && (r.seq === row.decision_seq || r.at >= (row.decision_at ?? "")));
  if (mine.some((r) => r.status === "unknown")) return "unconfirmed";
  if (!mine.length) return "successful"; // Nothing was left to send for this decision.
  if (mine.some((r) => r.status === "pending")) return "pending";
  return mine.some((r) => r.status === "paid_another_way") ? "paid_another_way" : "successful";
}

async function incidentsOnPayment(ctx: Ctx, paymentReference: string): Promise<Row[]> {
  return (await ctx.db.prepare("SELECT * FROM unsuccessful_pickups WHERE payment_reference = ?").bind(paymentReference).all<Row>()).results ?? [];
}
async function pendingOnPayment(ctx: Ctx, paymentReference: string): Promise<number> {
  return (await incidentsOnPayment(ctx, paymentReference)).reduce((n, r) => n + incidentPendingPence(r), 0);
}

/**
 * Brings an incident's refunds into line with Stripe: pending → successful or failed. A refund that
 * failed is taken off the booking and the incident goes back to "refund failed", ready for the owner
 * to send again. Nothing is ever sent from here.
 */
async function refreshRefund(ctx: Ctx, row: Row, force = false): Promise<Row> {
  const before = refundsOf(row);
  const now = ctx.now();
  const open = before.some((r) => unconfirmed(r) || now.getTime() - Date.parse(r.at) < 60 * 60_000); // also while it is fresh
  if (!open && !before.some((r) => r.status === "succeeded" && now.getTime() - Date.parse(r.at) < REFUND_WATCH_MS)) return row;
  if (!force && row.refund_checked_at && now.getTime() - Date.parse(row.refund_checked_at) < (open ? 3_000 : 10 * 60_000)) return row;
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  const onStripe = booking ? await ctx.deps.stripeRefunds(booking) : null;
  if (!booking || !onStripe) return row;

  const taken = new Set((await incidentsOnPayment(ctx, row.payment_reference)).flatMap((r) => refundsOf(r).map((x) => x.id)).filter(Boolean));
  const since = Date.parse(row.decision_at ?? "") - 60_000;
  const after: TrackedRefund[] = [];
  for (const r of before) {
    if (r.id) { after.push({ ...r }); continue; }
    const free = onStripe.filter((s) => !taken.has(s.id) && s.createdMs >= since).sort((a, b) => b.createdMs - a.createdMs);
    const others = (booking.refundHistory ?? []).filter((e) => e.idempotencyKey !== r.key && e.requestedAt > (row.decision_at ?? "")).map((e) => pence(e.refundAmount));
    const found = r.outside ? free.filter((s) => !others.includes(s.pence)) : free.filter((s) => s.pence === r.p).slice(0, 1);
    if (found.length) for (const s of found) { taken.add(s.id); after.push({ ...r, id: s.id, p: s.pence }); }
    else after.push(r.outside && onStripe.length ? { ...r, id: "*" } : { ...r });
  }
  for (const r of after) {
    if (r.id === "*") { r.status = onStripe.some((s) => s.status === "pending") ? "pending" : "succeeded"; continue; }
    const s = onStripe.find((x) => x.id === r.id);
    if (s) { r.status = s.status; if (s.reason) r.reason = s.reason; }
  }

  const wasFailed = new Set(before.filter((r) => r.status === "failed").map((r) => r.id));
  const failed = after.filter((r) => r.status === "failed" && !wasFailed.has(r.id));
  let updated = booking;
  if (failed.length) {
    const last = await ctx.deps.lastRefund(row.payment_reference);
    if (last?.state === "processing") return row; // Another refund on this booking is being sent; look again shortly.
    // Failed before this copy of the booking shows it was sent: saving now would wipe the refund's history entry. Look again shortly.
    if (failed.some((r) => !r.outside && now.getTime() - Date.parse(r.at) < 10 * 60_000 && !(booking.refundHistory ?? []).some((e) => e.idempotencyKey === r.key && (accepted(e) || e.processorFailedAt)))) return row;
    for (const r of failed) updated = (await ctx.deps.refundFailed(row.payment_reference, { refundId: r.id, amount: gbp(r.p), reason: r.reason ?? "", idempotencyKey: r.outside ? "" : r.key, at: now.toISOString() })) ?? updated;
  }
  const closed = row.state === "closed";
  const thisDecision = failed.filter((r) => r.seq === row.decision_seq);
  const earlier = failed.filter((r) => r.seq !== row.decision_seq);
  const sum = (list: TrackedRefund[]) => list.reduce((n, r) => n + r.p, 0);
  const next: Row = {
    ...row, refunds: JSON.stringify(after), refund_checked_at: now.toISOString(),
    // A new decision number gives the next attempt its own key, so neither our lock nor Stripe treats it as a repeat.
    ...(closed && thisDecision.length ? { refund_state: "failed" as const, decision_seq: row.decision_seq + 1, refund_started_at: null } : {}),
    ...(closed && earlier.length ? { refunded_pence: Math.max(0, row.refunded_pence - sum(earlier)), decision_outside_pence: Math.max(0, row.decision_outside_pence - sum(earlier.filter((r) => r.outside))) } : {}),
  };
  // refreshRefund can run twice at once (screen and timer): only the one that saw the latest state saves.
  const saved = await ctx.db
    .prepare(
      closed && failed.length
        ? "UPDATE unsuccessful_pickups SET refunds = ?, refund_checked_at = ?, refund_state = ?, decision_seq = ?, refund_started_at = ?, refunded_pence = ?, decision_outside_pence = ? WHERE id = ? AND refunds = ? AND decision_seq = ? AND state = 'closed' RETURNING id"
        : "UPDATE unsuccessful_pickups SET refunds = ?, refund_checked_at = ? WHERE id = ? AND refunds = ? AND decision_seq = ? RETURNING id",
    )
    .bind(next.refunds, next.refund_checked_at, ...(closed && failed.length ? [next.refund_state, next.decision_seq, next.refund_started_at, next.refunded_pence, next.decision_outside_pence] : []), row.id, row.refunds, row.decision_seq)
    .first<{ id: string }>();
  if (!saved) return getRow(ctx, row.id);

  const confirmed = after.filter((r) => r.status === "succeeded" && before.some((b) => unconfirmed(b) && (b.id === r.id || (!b.id && b.key === r.key))));
  if (confirmed.length) await eventStatement(ctx, row.id, "system", "refund_confirmed", { amount: gbp(sum(confirmed)), refundIds: confirmed.map((r) => r.id) }).run();
  for (const r of failed) {
    await eventStatement(ctx, row.id, "system", "refund_failed_later", { amount: gbp(r.p), error: r.reason ?? "", refundId: r.id, refundedTotal: amountRefundedOf(updated), incidentTotal: moneyOf(updated, next).incidentRefunded }).run();
  }
  if (failed.length) {
    await ctx.deps.alertOwner({ incidentId: row.id, driverId: row.driver_id, title: "A refund failed", body: `${pounds(gbp(sum(failed)))} for ${row.customer_reference || row.reference} didn't reach the customer. Open the incident to decide what to do.` }).catch(() => undefined);
  }
  return next;
}

/**
 * Shows a payment made outside Stripe on the incident whose refund failed. The booking already has it; this
 * only updates the incident, once per payment. The failed refund stays on the record as it was.
 */
export async function noteIncidentPaidAnotherWay(env: UnsuccessfulPickupEnv, paymentReference: string, entry: PaidAnotherWay): Promise<void> {
  if (!env.DRIVER_DB || !env.TRACKING_STORE) return;
  const ctx = { db: env.DRIVER_DB as D1Like, store: env.TRACKING_STORE, env, cors: {}, now: () => new Date() } as unknown as Ctx;
  let rows: Row[];
  try {
    rows = await incidentsOnPayment(ctx, paymentReference);
  } catch (error) {
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) return; // not set up yet
    throw error;
  }
  const row = rows.find((r) => refundsOf(r).some((x) => x.id === entry.failedRefundId));
  if (!row || refundsOf(row).some((r) => r.id === entry.id)) return;
  const booking = await getPaidBookingRecord(ctx.store, paymentReference);
  if (!booking) return;
  const refunds = JSON.stringify([...refundsOf(row), { id: entry.id, p: pence(entry.amount), status: "paid_another_way", seq: row.decision_seq, at: entry.recordedAt, key: "", outside: true } satisfies TrackedRefund]);
  const settled = row.state === "closed" && row.refund_state === "failed" && coveredPence({ ...row, refunds }, booking) >= (row.decision_amount_pence ?? 0);
  const saved = await ctx.db
    .prepare(settled ? "UPDATE unsuccessful_pickups SET refunds = ?, refund_state = 'refunded' WHERE id = ? AND refunds = ? AND decision_seq = ? RETURNING id" : "UPDATE unsuccessful_pickups SET refunds = ? WHERE id = ? AND refunds = ? AND decision_seq = ? RETURNING id")
    .bind(refunds, row.id, row.refunds, row.decision_seq)
    .first<{ id: string }>();
  if (!saved) throw new HttpError(409, "This incident changed on another screen. Reload and press the button again: it won't be recorded twice.");
  await eventStatement(ctx, row.id, "owner", "refund_paid_another_way", { amount: entry.amount, paidOn: entry.paidOn, method: entry.method, reference: entry.reference, recordedBy: entry.recordedBy, failedRefundId: entry.failedRefundId, refundedTotal: amountRefundedOf(booking), incidentTotal: moneyOf(booking, { ...row, refunds }).incidentRefunded }).run();
}

/** Run by the cron: pending refunds each time, successful ones once a day while Stripe could still fail them. */
export async function refreshIncidentRefunds(env: UnsuccessfulPickupEnv, deps: UnsuccessfulPickupDeps): Promise<number> {
  if (!env.DRIVER_DB || !env.TRACKING_STORE) return 0;
  const ctx: Ctx = { db: env.DRIVER_DB as D1Like, store: env.TRACKING_STORE, env, deps, cors: {}, now: deps.now ?? (() => new Date()) };
  const ago = (ms: number) => new Date(ctx.now().getTime() - ms).toISOString();
  const rows = (await ctx.db
    .prepare(
      `SELECT * FROM unsuccessful_pickups WHERE decision_at > ? AND (refunds LIKE '%"status":"pending"%' OR refunds LIKE '%"status":"unknown"%'
         OR (refunds LIKE '%"status":"succeeded"%' AND COALESCE(refund_checked_at, '') < ?))
       ORDER BY COALESCE(refund_checked_at, '') LIMIT 10`,
    )
    .bind(ago(REFUND_WATCH_MS), ago(24 * 60 * 60_000))
    .all<Row>()).results ?? [];
  for (const row of rows) {
    await refreshRefund(ctx, row, true).catch((error) => console.error("refund status check failed", error instanceof Error ? error.message : error));
    // One that couldn't be checked goes to the back of the queue, so it never holds up the rest.
    await ctx.db.prepare("UPDATE unsuccessful_pickups SET refund_checked_at = ? WHERE id = ? AND COALESCE(refund_checked_at, '') = ?").bind(ctx.now().toISOString(), row.id, row.refund_checked_at ?? "").run();
  }
  return rows.length;
}

function moneyOf(booking: PaidBookingRecord, row: Row): Money {
  const paid = amountPaidOf(booking);
  const refunded = amountRefundedOf(booking);
  const remaining = remainingRefundableBalance(paid, refunded);
  // Extra card payments (a balance or a top-up) sit on their own transactions, which the refund
  // engine does not reach when the booking is not being cancelled.
  const separatePayments = roundGbp(
    (booking.additionalPayments ?? []).reduce((sum, p) => sum + (p.refundedSeparatelyAt ? 0 : Number(p.amount) || 0), 0),
  );
  return {
    paid, refunded, remaining, separatePayments,
    refundableHere: booking.manualPayment ? 0 : roundGbp(Math.max(0, remaining - separatePayments)),
    incidentRefunded: gbp(row.refunded_pence + coveredPence(row, booking)),
  };
}

/**
 * The booking store can be a minute behind after a refund. Working out what is owed from an old copy
 * could count one journey's refund as the other's, so wait until the newest refund shows on the booking.
 */
async function bookingIsUpToDate(ctx: Ctx, booking: PaidBookingRecord, row?: Row): Promise<void> {
  if (row && refundsOf(row).some((r) => r.status === "failed" && !booking.refundsFailedAtProcessor?.some((f) => f.id === r.id))) {
    throw new HttpError(409, "The failed refund is still being taken off this booking everywhere. Wait two minutes, then try again.");
  }
  const last = await ctx.deps.lastRefund(booking.paymentReference);
  if (!last || (last.state !== "completed" && last.state !== "processor_accepted")) return;
  if (ctx.now().getTime() - Date.parse(last.updatedAt) > 10 * 60_000) return;
  if ((booking.refundHistory ?? []).some((e) => e.idempotencyKey === last.idempotencyKey && (accepted(e) || e.processorFailedAt))) return;
  throw new HttpError(409, "The last refund or cancellation on this booking is still being saved everywhere. Wait two minutes, then try again.");
}

/**
 * After a failed attempt, Stripe is asked what really happened before anything else is allowed, and
 * only then is the refund lock for that attempt cleared. A minute's grace covers a slow reply.
 */
async function settleFailedAttempt(ctx: Ctx, row: Row): Promise<void> {
  if (row.refund_state !== "failed") return;
  if (row.refund_started_at && ctx.now().getTime() - Date.parse(row.refund_started_at) < 60_000) {
    throw new HttpError(409, "The last refund attempt only just failed. Wait a minute, so Stripe can be checked, then try again.");
  }
  await reconciledBooking(ctx, row.payment_reference);
  if (!(await ctx.deps.releaseRefundAttempt(row.payment_reference, refundKey(row)))) {
    throw new HttpError(409, "The last refund attempt is still being settled. Press Try the refund again first.");
  }
}

/** Bring the booking's refunded total into line with the processor before any decision or refund. */
async function reconciledBooking(ctx: Ctx, paymentReference: string): Promise<PaidBookingRecord> {
  const booking = await getPaidBookingRecord(ctx.store, paymentReference);
  if (!booking) throw new HttpError(404, "Booking not found.");
  if (booking.manualPayment) return booking;
  try {
    return (await syncPaidBookingRefundTotalsFromSumUp(ctx.env, booking)).record;
  } catch (error) {
    console.error("unsuccessful-pickup payment check failed", error instanceof Error ? error.message : error);
    throw new HttpError(503, "The payment couldn't be checked, so nothing was changed or refunded. Try again in a few minutes.");
  }
}

async function decide(ctx: Ctx, row: Row, body: Record<string, unknown>) {
  if (row.state !== "closed") throw new HttpError(409, "Confirm the incident before deciding on a refund.");
  if (row.refund_state === "processing") throw new HttpError(409, "A refund is being sent. Wait for it to finish.");
  const decision = text(body.decision, 20) as RefundDecision;
  if (!REFUND_DECISIONS.includes(decision)) throw new HttpError(400, "Choose a refund decision.");
  const note = text(body.note, 1000);
  if (incidentPendingPence(row) > 0) throw new HttpError(409, `Stripe hasn't confirmed the ${pounds(gbp(incidentPendingPence(row)))} refund yet. Change the decision once it has succeeded or failed.`);
  await settleFailedAttempt(ctx, row);
  const stored = await getPaidBookingRecord(ctx.store, row.payment_reference);
  if (stored) await bookingIsUpToDate(ctx, stored, row);
  const booking = await reconciledBooking(ctx, row.payment_reference);
  const money = moneyOf(booking, row);
  if (money.incidentRefunded > 0 && (decision === "no_refund" || decision === "pending")) {
    throw new HttpError(409, `${pounds(money.incidentRefunded)} has already been refunded for this incident, so the decision can't go back to ${decision === "pending" ? "pending" : "no refund"}.`);
  }
  let amount: number | null = null;
  if (decision === "partial") {
    amount = typeof body.amount === "number" ? roundGbp(body.amount) : Number.NaN;
    if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "Enter the amount to refund.");
    if (amount > money.refundableHere + 0.001) throw new HttpError(400, `The most that can be refunded here is ${pounds(money.refundableHere)}.`);
  }
  if (decision === "full") {
    if (money.remaining <= 0.005) throw new HttpError(409, "There is nothing left to refund on this booking.");
    amount = money.refundableHere;
  }
  const at = ctx.now().toISOString();
  const seq = row.decision_seq + 1;
  const results = (await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE unsuccessful_pickups SET decision = ?, decision_seq = ?, decision_amount_pence = ?, decision_outside_pence = ?, refunded_pence = ?, decision_at = ?, refund_state = 'none', refund_started_at = NULL, refund_audit_id = ''
         WHERE id = ? AND decision_seq = ? AND refund_state <> 'processing' AND state = 'closed'`,
      )
      .bind(decision, seq, amount == null ? null : pence(amount), outsidePence(booking), pence(money.incidentRefunded), at, row.id, row.decision_seq),
    eventStatement(ctx, row.id, "owner", "refund_decision", { decision, amount, note, seq, moneyMoved: false }),
  ])) as Array<{ changes?: number; meta?: { changes?: number } }>;
  if (Number(results[0]?.meta?.changes ?? results[0]?.changes ?? 1) === 0) throw new HttpError(409, "This decision was changed on another screen. Reload and try again.");
}

async function refund(ctx: Ctx, request: Request, row: Row, body: Record<string, unknown>) {
  if (row.state !== "closed") throw new HttpError(409, "Confirm the incident first.");
  if (row.decision !== "partial" && row.decision !== "full") throw new HttpError(409, "Record a partial or full refund decision first.");
  if (Number(body.decisionSeq) !== row.decision_seq) throw new HttpError(409, "The refund decision has changed. Reload and check it again.");
  if (body.confirm !== true) throw new HttpError(400, "Tick the box to confirm the refund.");
  const confirmOwnerKey = text(body.confirmOwnerKey, 300);
  if (!confirmOwnerKey) throw new HttpError(400, "Re-enter your owner key to confirm the refund.");
  if (row.refund_state === "refunded") return { alreadyRefunded: true };

  // Checked before the claim, so being asked to wait is not recorded as a failed refund; checked again after it.
  const before = await getPaidBookingRecord(ctx.store, row.payment_reference);
  if (before) await bookingIsUpToDate(ctx, before, row);
  const now = ctx.now();
  const staleBefore = new Date(now.getTime() - REFUND_STALE_MS).toISOString();
  // Only one request can move this decision to "processing". A second tap, or a second device,
  // stops here and never reaches the payment processor.
  const claimed = await ctx.db
    .prepare(
      `UPDATE unsuccessful_pickups SET refund_state = 'processing', refund_started_at = ?
       WHERE id = ? AND state = 'closed' AND decision_seq = ? AND (refund_state IN ('none','failed') OR (refund_state = 'processing' AND refund_started_at <= ?))
       RETURNING id`,
    )
    .bind(now.toISOString(), row.id, row.decision_seq, staleBefore)
    .first<{ id: string }>();
  if (!claimed) throw new HttpError(409, "This refund is already being sent. Wait a moment, then reload.");

  // "refunded" here only means Stripe accepted it. What the owner sees comes from Stripe's own status (refreshRefund).
  const finish = async (state: "refunded" | "failed", auditId: string, kind: string, detail: Record<string, unknown>, track: Array<Pick<TrackedRefund, "p" | "outside">> = []) => {
    await ctx.db.batch([
      ...track.filter((t) => t.p > 0).map((t) => ctx.db.prepare("UPDATE unsuccessful_pickups SET refunds = json_insert(refunds, '$[#]', json(?)) WHERE id = ? AND decision_seq = ?").bind(JSON.stringify({ id: "", status: "unknown", seq: row.decision_seq, at: ctx.now().toISOString(), key: refundKey(row), ...t }), row.id, row.decision_seq)),
      ctx.db.prepare("UPDATE unsuccessful_pickups SET refund_state = ?, refund_audit_id = ? WHERE id = ? AND decision_seq = ?").bind(state, auditId, row.id, row.decision_seq),
      eventStatement(ctx, row.id, state === "refunded" ? "owner" : "system", kind, detail),
    ]);
  };
  try {
    const stored = await getPaidBookingRecord(ctx.store, row.payment_reference);
    if (stored) await bookingIsUpToDate(ctx, stored, row);
    const booking = await reconciledBooking(ctx, row.payment_reference);
    const money = moneyOf(booking, row);
    // Ask Stripe directly as well. Without a definite answer nothing is sent, because a refund made in
    // the Stripe Dashboard could otherwise be repeated.
    const onStripe = !booking.manualPayment && (isStripePaymentIntentId(booking.transactionId) || isStripeCheckoutId(booking.checkoutId));
    const facts = !onStripe ? null : await ctx.deps.processorFacts(booking).catch(() => null);
    if (onStripe && !facts) throw new HttpError(503, "Stripe couldn't be checked, so nothing was refunded. Try again in a few minutes.");
    if (facts?.disputed) throw new HttpError(409, "The customer's bank has a dispute open on this payment. Nothing was refunded: answer it in Stripe, so the customer isn't paid twice.");
    // What is owed is worked out for this decision alone: a refund for the other journey doesn't
    // count, but one made in Stripe since the decision does.
    const covered = coveredPence(row, booking, facts?.refundedGbp);
    const unmatched = covered > 0 && (booking.refundHistory ?? []).some((e) => e.idempotencyKey !== refundKey(row) && !accepted(e) && !e.processorFailedAt && e.refundAmount > 0 && e.requestedAt > (row.decision_at ?? ""));
    if (unmatched) throw new HttpError(409, "Another refund on this booking didn't finish, so it isn't clear what Stripe has sent. Check the payment in Stripe, then save your decision again.");
    let due = gbp((row.decision_amount_pence ?? 0) - covered);
    // "Full" means everything left, so it follows the balance if some of it has gone back another way.
    if (row.decision === "full") due = Math.min(due, money.refundableHere);
    if (due <= 0.005) {
      if (row.refund_state === "failed") await ctx.deps.releaseRefundAttempt(row.payment_reference, refundKey(row));
      await finish("refunded", "", "refund_already_covered", { amount: gbp(covered), refundedTotal: Math.max(money.refunded, facts?.refundedGbp ?? 0), incidentTotal: gbp(row.refunded_pence + covered) }, [{ p: outsideToTrack(row, covered), outside: true }]);
      return { alreadyRefunded: true };
    }
    if (booking.manualPayment) throw new HttpError(409, "This booking was paid by bank transfer or cash, so it can't be refunded from here.");
    if (due > money.refundableHere + 0.005) {
      throw new HttpError(409, `Only ${pounds(money.refundableHere)} can be refunded from here. ${money.separatePayments > 0 ? `${pounds(money.separatePayments)} was paid separately and needs refunding in Stripe.` : ""}`.trim());
    }
    // Stripe treats the same amount on the same payment within a minute as one request.
    const recent = (booking.refundHistory ?? []).some((e) => (accepted(e) || e.processorFailedAt) && Math.abs(e.refundAmount - due) < 0.005 && now.getTime() - Date.parse(e.processorAcceptedAt ?? "") < 90_000);
    if (recent) throw new HttpError(409, "A refund of the same amount went through on this booking moments ago. Wait two minutes, then send this one.");
    await eventStatement(ctx, row.id, "owner", "refund_requested", { amount: due, decision: row.decision, seq: row.decision_seq }).run();
    const response = await ctx.deps.refund(
      new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify({
          paymentReference: row.payment_reference,
          actionKind: "partial_refund_keep_active",
          cancelBooking: false,
          refundFullRemaining: false,
          amount: due,
          reasonCategory: "other",
          ownerNotes: `Unsuccessful pickup ${row.reference}`,
          // Same decision = same key, so a retry resumes the same operation.
          idempotencyKey: refundKey(row),
          confirmOwnerKey,
        }),
      }),
      markerOf(row),
    );
    const result = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; auditId?: string; refundAmountValue?: number; cumulativeRefunded?: number; warnings?: string[] };
    if (!response.ok || !result.ok) {
      throw new HttpError(response.status === 401 ? 401 : 409, result.error || "The refund did not go through.");
    }
    const sent = result.refundAmountValue ?? 0;
    if (sent < due - 0.005) throw new HttpError(409, `Stripe shows ${pounds(sent)} sent instead of ${pounds(due)}. Wait a minute, then press Try the refund again: only what is missing will be sent.`);
    await finish("refunded", result.auditId ?? "", "refund_sent", { amount: sent, refundedTotal: result.cumulativeRefunded ?? roundGbp(money.refunded + sent), incidentTotal: roundGbp(gbp(row.refunded_pence + covered) + sent), auditId: result.auditId ?? "", warnings: result.warnings ?? [] }, [{ p: pence(sent), outside: false }, { p: outsideToTrack(row, covered), outside: true }]);
    await ctx.deps.closeOwnerAlert(row.id, "Refund sent again").catch(() => undefined);
    return { alreadyRefunded: false, amount: sent };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The refund did not go through.";
    // Seen in Stripe's test mode: once a refund to a card has failed, Stripe refuses every later one to that card.
    if (CARD_REFUSED.test(message) || message === CARD_REFUSED_TEXT) {
      await finish("failed", "", "refund_failed", { error: CARD_REFUSED_TEXT, cannotRetry: true });
      throw new HttpError(409, CARD_REFUSED_TEXT);
    }
    await finish("failed", "", "refund_failed", { error: message.slice(0, 300) });
    throw error;
  }
}

// ---------------------------------------------------------------- customer message

async function noticeFor(ctx: Ctx, row: Row, booking: PaidBookingRecord, includePayment: boolean) {
  const isReturn = row.leg === "return";
  const otherLeg: PickupLeg = isReturn ? "outbound" : "return";
  const otherAt = isReturn ? null : parseLondonLocalDateTime(booking.returnDate ?? "", booking.returnTime ?? "");
  const otherOpen =
    booking.returnJourney && otherAt && otherAt.getTime() > ctx.now().getTime() && !legWasUnsuccessful(booking, otherLeg) && !(booking.cancelledLegs ?? []).includes(otherLeg);
  const money = moneyOf(booking, row);
  const input = {
    customerName: booking.customerName,
    bookingReference: booking.customerReference || booking.paymentReference,
    tripDate: (isReturn ? booking.returnDate : booking.tripDate) ?? "",
    tripTime: (isReturn ? booking.returnTime : booking.tripTime) ?? "",
    otherJourneyStillBooked: otherOpen ? { date: booking.returnDate ?? "", time: booking.returnTime ?? "" } : null,
    includePayment,
    decision: row.decision,
    // Nothing is said about a refund until Stripe has confirmed all of it, nor about one paid another way:
    // the approved wording says it went back to the original payment method.
    refundedGbp: incidentPendingPence(row) > 0 || refundsOf(row).some((r) => r.status === "paid_another_way") ? 0 : money.incidentRefunded,
  };
  const email = buildUnsuccessfulPickupNotice(input);
  const to = booking.customerEmail.trim();
  return { email, to, hash: await sha256(`${to}\n${email.subject}\n${email.html}`), paymentLineAvailable: Boolean(noticePaymentLine(input)) };
}

async function sendNotice(ctx: Ctx, row: Row, body: Record<string, unknown>) {
  if (row.state !== "closed") throw new HttpError(409, "Confirm the incident first.");
  if (body.approved !== true) throw new HttpError(400, "Approve the wording before it is sent.");
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  if (!booking) throw new HttpError(404, "Booking not found.");
  const { email, to, hash } = await noticeFor(ctx, row, booking, body.includePayment === true);
  if (!to) throw new HttpError(409, "There is no email address on this booking.");
  if (text(body.previewHash, 80) !== hash) throw new HttpError(409, "The message has changed since you read it. Check the new wording and approve it again.");
  if (!ctx.deps.notice.live(to)) throw new HttpError(409, "Sending this message is not switched on yet.");
  const at = ctx.now().toISOString();
  const claimed = await ctx.db
    .prepare(
      `INSERT INTO unsuccessful_pickup_notices (incident_id, attempt, status, recipient, subject, body, approved_at, updated_at)
       SELECT id, 1, 'sending', ?, ?, ?, ?, ? FROM unsuccessful_pickups WHERE id = ? AND state = 'closed'
       ON CONFLICT (incident_id) DO UPDATE SET attempt = attempt + 1, status = 'sending', recipient = excluded.recipient, subject = excluded.subject, body = excluded.body, approved_at = excluded.approved_at, updated_at = excluded.updated_at, error = ''
       WHERE unsuccessful_pickup_notices.status = 'failed'
       RETURNING attempt`,
    )
    .bind(to, email.subject, email.text, at, at, row.id)
    .first<{ attempt: number }>();
  if (!claimed) throw new HttpError(409, "The customer has already been sent this message.");
  await eventStatement(ctx, row.id, "owner", "customer_message_approved", { to, subject: email.subject, body: email.text }).run();
  let result: { sent: boolean; held: boolean; error?: string };
  try {
    // A new key only after a definite failure, so an uncertain send is never repeated.
    result = await ctx.deps.notice.send({ sendKey: `unsuccessful-pickup-${row.id}-${claimed.attempt}`, to, toName: booking.customerName, ref: booking.customerReference || booking.paymentReference, paymentReference: row.payment_reference, incidentId: row.id, email });
  } catch (error) {
    result = { sent: false, held: true, error: error instanceof Error ? error.message : "Unknown" };
  }
  const status = result.sent ? "sent" : result.held ? "queued" : "failed";
  await ctx.db.batch([
    ctx.db.prepare("UPDATE unsuccessful_pickup_notices SET status = ?, updated_at = ?, error = ? WHERE incident_id = ?").bind(status, ctx.now().toISOString(), (result.error ?? "").slice(0, 300), row.id),
    eventStatement(ctx, row.id, "system", `customer_message_${status}`, result.error ? { detail: result.error.slice(0, 300) } : {}),
  ]);
}

// ---------------------------------------------------------------- views

/** Straight after a refund the booking store can still show the old total; the incident's own history doesn't. */
function withSavedTotals(money: Money, events: Array<{ kind: string; detail: string }>, booking: PaidBookingRecord): Money {
  let { refunded, incidentRefunded } = money;
  // Totals from before a refund failed no longer hold.
  const lastFailure = events.map((e) => e.kind).lastIndexOf("refund_failed_later");
  if (lastFailure >= 0) {
    const d = parse<{ refundId?: string; refundedTotal?: number; incidentTotal?: number }>(events[lastFailure].detail, {});
    if (!booking.refundsFailedAtProcessor?.some((f) => f.id === d.refundId)) { refunded = d.refundedTotal ?? refunded; incidentRefunded = d.incidentTotal ?? incidentRefunded; }
  }
  for (const e of events.slice(lastFailure + 1)) {
    const d = parse<{ refundedTotal?: number; incidentTotal?: number }>(e.detail, {});
    if (typeof d.refundedTotal === "number") refunded = Math.max(refunded, d.refundedTotal);
    if (typeof d.incidentTotal === "number") incidentRefunded = Math.max(incidentRefunded, d.incidentTotal);
  }
  const ahead = roundGbp(refunded - money.refunded);
  return { ...money, refunded, incidentRefunded, remaining: roundGbp(Math.max(0, money.remaining - ahead)), refundableHere: roundGbp(Math.max(0, money.refundableHere - ahead)) };
}

function listView(row: Row) {
  const closing = parse<Closing>(row.closing, {});
  return {
    id: row.id, reference: row.reference, bookingReference: row.customer_reference || row.payment_reference, paymentReference: row.payment_reference, leg: row.leg,
    customerName: row.customer_name, pickup: row.pickup, dropoff: row.dropoff, reason: row.reason, reasonLabel: UNSUCCESSFUL_PICKUP_REASON_LABELS[row.reason],
    reportedBy: row.reported_by, reporterName: row.reporter_name, driverName: row.driver_name, scheduledPickupAt: row.scheduled_pickup_at, createdAt: row.created_at,
    state: row.state, decision: row.decision, refundState: shownRefundState(row),
    correctedAt: row.corrected_at,
    needsFinishing:
      (row.state === "closed" && CLOSING_STEPS.some((k) => !closing[k]?.ok)) ||
      (row.state === "corrected" && CLOSING_STEPS.some((k) => !parse<Closing>(row.reopening, {})[k]?.ok)),
  };
}

async function eventsOf(ctx: Ctx, row: Row) {
  return (await ctx.db.prepare("SELECT at, actor, kind, detail FROM unsuccessful_pickup_events WHERE incident_id = ? ORDER BY seq").bind(row.id).all<{ at: string; actor: string; kind: string; detail: string }>()).results ?? [];
}

async function reportFor(ctx: Ctx, row: Row, processor?: ProcessorFacts | null): Promise<{ report: IncidentReport; intact: boolean }> {
  const evidence = await readEvidence(ctx, row.id);
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  // The same total as the screen shows, so a report made straight after a refund doesn't say "Nothing refunded".
  const refunded = booking ? withSavedTotals(moneyOf(booking, row), await eventsOf(ctx, row), booking).refunded : 0;
  if (!evidence.booking) throw new HttpError(500, "The stored evidence for this incident could not be read.");
  return {
    intact: evidence.intact,
    report: buildIncidentReport({
      incident: {
        reference: row.reference, leg: row.leg, reason: row.reason, reportedBy: row.reported_by, reporterName: row.reporter_name, driverName: row.driver_name,
        scheduledPickupAt: row.scheduled_pickup_at, reportedArrivalAt: row.reported_arrival_at, systemArrivalAt: row.system_arrival_at, incidentAt: row.incident_at,
        waitingMinutes: row.waiting_minutes, contactAttempts: parse<ContactAttempt[]>(row.contact_attempts, []), customerResponse: row.customer_response, statement: row.statement,
        device: row.device_lat != null && row.device_lng != null ? { lat: row.device_lat, lng: row.device_lng, accuracyMetres: row.device_accuracy_m } : null,
        evidenceSha256: row.evidence_sha256, createdAt: row.created_at, state: row.state, reviewedAt: row.reviewed_at ?? "", correctedAt: row.corrected_at ?? "",
        decision: row.decision, decisionAmountGbp: row.decision_amount_pence == null ? null : gbp(row.decision_amount_pence), decisionAt: row.decision_at ?? "",
        refundPendingGbp: gbp(await pendingOnPayment(ctx, row.payment_reference)),
        failedRefunds: refundsOf(row).filter((r) => r.status === "failed").map((r) => ({ amountGbp: gbp(r.p), at: r.at, reason: r.reason ?? "" })),
      },
      booking: evidence.booking, journey: evidence.journey, gps: evidence.gps, emails: evidence.emails, portalJob: evidence.portalJob,
      processor: processor ?? evidence.payment,
      currentBooking: booking && refunded !== amountRefundedOf(booking) ? { ...booking, amountRefunded: refunded } : booking,
      generatedAt: ctx.now().toISOString(),
    }),
  };
}

async function detailView(ctx: Ctx, row: Row, includePayment: boolean) {
  const events = await eventsOf(ctx, row);
  const notice = await ctx.db.prepare("SELECT * FROM unsuccessful_pickup_notices WHERE incident_id = ?").bind(row.id).first<NoticeRow>();
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  const { report, intact } = await reportFor(ctx, row);
  // If the marker has gone from the booking (an older copy was saved over it), say so and let the owner
  // put it back. The booking store can lag by a minute, so a fresh incident isn't reported.
  // The same the other way round after a correction.
  const settledFor = ctx.now().getTime() - Date.parse(row.corrected_at ?? row.reviewed_at ?? row.created_at);
  const onBooking = Boolean(booking?.unsuccessfulPickups?.some((m) => m.incidentId === row.id));
  const markerLost = Boolean(booking) && settledFor > 120_000 && ((row.state === "closed" && !onBooking) || (row.state === "corrected" && onBooking));
  const preview = booking ? await noticeFor(ctx, row, booking, includePayment) : null;
  // A refund Stripe accepted can still fail days later (it starts as "pending" for Revolut Pay).
  const facts = booking && !booking.manualPayment && amountRefundedOf(booking) > 0 ? await ctx.deps.processorFacts(booking).catch(() => null) : null;
  const short = booking ? refundShortfall(booking, facts) : 0;
  const airport = Boolean(booking?.isAirportTrip) && (row.leg === "return" ? booking?.isFromAirport === false : booking?.isFromAirport === true);
  return {
    ...listView(row),
    privateNotes: row.private_notes,
    ...(markerLost ? { needsFinishing: true } : {}),
    closing: { ...parse<Closing>(row.state === "corrected" ? row.reopening : row.closing, {}), ...(markerLost ? { booking: { ok: false, note: "The booking doesn't match this incident." } } : {}) },
    correction: await ctx.db.prepare("SELECT at, reason, decision, refunded_pence, customer_message FROM unsuccessful_pickup_corrections WHERE incident_id = ?").bind(row.id).first(),
    reviewedAt: row.reviewed_at,
    evidenceIntact: intact,
    warnings: [...(short ? [`Stripe shows ${pounds(short)} less refunded than this booking does, so a refund may have failed. Check the payment in Stripe before telling the customer it's on its way.`] : []), ...ownerWarnings({
      reason: row.reason, isAirportPickup: airport, scheduledPickupAt: row.scheduled_pickup_at, reportedArrivalAt: row.reported_arrival_at, systemArrivalAt: row.system_arrival_at,
      incidentAt: row.incident_at, contactAttempts: parse<ContactAttempt[]>(row.contact_attempts, []),
    })],
    money: booking ? { ...withSavedTotals(moneyOf(booking, row), events, booking), pending: gbp(await pendingOnPayment(ctx, row.payment_reference)), paidAnotherWay: paidAnotherWayTotal(booking) } : null,
    failedRefundsOwed: booking ? owedAfterFailures(booking).filter((f) => f.owedGbp > 0 && refundsOf(row).some((r) => r.id === f.refundId)) : [],
    refundNeedsAnotherWay: row.refund_state === "failed" && events.slice(events.map((e) => e.kind).lastIndexOf("refund_decision") + 1).some((e) => parse<{ cannotRetry?: boolean }>(e.detail, {}).cannotRetry),
    refunds: refundsOf(row).map((r) => ({ amount: gbp(r.p), status: r.status, at: r.at, reason: r.reason ?? "", current: r.seq === row.decision_seq })),
    otherJourneyOpen: Boolean(booking?.returnJourney && !bookingClosedAsUnsuccessful(booking)),
    decisionSeq: row.decision_seq,
    decisionAmount: row.decision_amount_pence == null ? null : gbp(row.decision_amount_pence),
    decisionAt: row.decision_at,
    report,
    notice: {
      sendingOn: preview ? ctx.deps.notice.live(preview.to) : false,
      preview: preview ? { to: preview.to, subject: preview.email.subject, text: preview.email.text, hash: preview.hash, includesPayment: includePayment, paymentLineAvailable: preview.paymentLineAvailable } : null,
      last: notice ? { status: notice.status, to: notice.recipient, at: notice.updated_at, error: notice.error } : null,
    },
    history: events.map((e) => ({ at: e.at, actor: e.actor, kind: e.kind, detail: parse<Record<string, unknown>>(e.detail, {}) })),
  };
}

// ---------------------------------------------------------------- routes

export async function handleUnsuccessfulPickupRequest(request: Request, env: UnsuccessfulPickupEnv, deps: UnsuccessfulPickupDeps): Promise<Response | null> {
  const url = new URL(request.url);
  if (!isUnsuccessfulPickupPath(url.pathname)) return null;
  const cors = corsWithSessionHeader(deps.corsHeaders(request.headers.get("Origin")));
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!env.DRIVER_DB || !env.TRACKING_STORE) return json({ ok: false, error: "Not found." }, 404, cors);
  const ctx: Ctx = { db: env.DRIVER_DB as D1Like, store: env.TRACKING_STORE, env, deps, cors, now: deps.now ?? (() => new Date()) };
  try {
    const path = url.pathname.replace(/\/+$/, "");
    if (path === DRIVER_PATH && request.method === "POST") return await driverReport(request, ctx);
    if (!path.startsWith(OWNER_PATH)) throw new HttpError(404, "Not found.");
    if (!deps.ownerAuthorized(request)) throw new HttpError(401, "Owner sign-in required.");
    return await ownerRoute(request, url, path.slice(OWNER_PATH.length), ctx);
  } catch (error) {
    if (error instanceof HttpError) return json({ ok: false, error: error.message, ...error.extra }, error.status, cors);
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(message)) return json({ ok: false, error: "Unsuccessful pickups are not set up on this site yet.", notReady: true }, 503, cors);
    console.error("unsuccessful-pickups error", message);
    return json({ ok: false, error: "Something went wrong. Nothing has been sent or refunded unless it says so." }, 500, cors);
  }
}

function keyOf(body: Record<string, unknown>): string {
  const key = text(body.idempotencyKey, 80);
  if (!/^[A-Za-z0-9-]{8,80}$/.test(key)) throw new HttpError(400, "Please reload the page and try again.");
  return key;
}

async function driverReport(request: Request, ctx: Ctx): Promise<Response> {
  const { driver } = (await requireSession(request, { db: ctx.db, cors: ctx.cors, now: ctx.now, token: () => "" })) as { driver: DriverRow };
  if (driver.status !== "approved") throw new HttpError(403, "Jobs open once your account is approved.");
  const body = await readJson(request);
  // Looked up by job id AND this driver: one driver can never report on another driver's job.
  const job = await ctx.db
    .prepare("SELECT id, booking_reference, leg, status FROM driver_jobs WHERE id = ? AND driver_id = ?")
    .bind(text(body.jobId, 64), driver.id)
    .first<{ id: string; booking_reference: string; leg: PickupLeg; status: string }>();
  if (!job) throw new HttpError(404, "Job not found.");
  const key = `drv-${driver.id}-${keyOf(body)}`;
  const repeat = await ctx.db.prepare("SELECT reference FROM unsuccessful_pickups WHERE idempotency_key = ?").bind(key).first<{ reference: string }>();
  if (repeat) return json({ ok: true, reference: repeat.reference, alreadyRecorded: true }, 200, ctx.cors);
  if (job.status !== "on_the_way" && job.status !== "arrived") throw new HttpError(409, "You can report this once you've set off for the job and before it's complete.");
  const subject = await loadSubject(ctx, job.booking_reference, job.leg);
  const valid = validateReport(body, { scheduledPickupAt: subject.scheduledPickupAt, now: ctx.now() });
  if (!valid.ok) throw new HttpError(400, valid.error, { field: valid.field });
  // Private notes are the owner's field; a driver's report has none.
  const { row, alreadyRecorded } = await record(ctx, subject, { ...valid.report, privateNotes: "" }, {
    by: "driver", reporterId: driver.id, reporterName: driver.name, driverId: driver.id, driverName: driver.name, idempotencyKey: key,
  });
  if (!alreadyRecorded) {
    await ctx.deps.alertOwner({
      incidentId: row.id, driverId: driver.id,
      title: `Unsuccessful pickup: ${row.customer_reference || row.payment_reference}`,
      body: `${driver.name.split(" ")[0]} reports: ${UNSUCCESSFUL_PICKUP_REASON_LABELS[row.reason]}. The booking is unchanged until you review it.`,
    }).catch((error) => console.error("unsuccessful-pickup alert failed", error instanceof Error ? error.message : error));
  }
  return json({ ok: true, reference: row.reference, alreadyRecorded }, alreadyRecorded ? 200 : 201, ctx.cors);
}

async function ownerRoute(request: Request, url: URL, path: string, ctx: Ctx): Promise<Response> {
  const { db, cors } = ctx;
  const detail = async (id: string, status = 200, extra: Record<string, unknown> = {}) =>
    json({ ok: true, ...extra, incident: await detailView(ctx, await getRow(ctx, id), false) }, status, cors);

  if (request.method === "GET") {
    if (path === "") {
      const rows = (await db.prepare("SELECT * FROM unsuccessful_pickups ORDER BY CASE state WHEN 'awaiting_review' THEN 0 ELSE 1 END, created_at DESC LIMIT 200").bind().all<Row>()).results ?? [];
      const waiting = rows.filter((r) => incidentPendingPence(r) > 0).slice(0, 5);
      const fresh = new Map((await Promise.all(waiting.map((r) => refreshRefund(ctx, r).catch(() => r)))).map((r) => [r.id, r]));
      return json({ ok: true, awaitingReview: rows.filter((r) => r.state === "awaiting_review").length, incidents: rows.map((r) => listView(fresh.get(r.id) ?? r)) }, 200, cors);
    }
    if (path === "/prefill") {
      const s = await loadSubject(ctx, text(url.searchParams.get("paymentReference"), 120), url.searchParams.get("leg") === "return" ? "return" : "outbound");
      const open = await db.prepare("SELECT id, reference, state FROM unsuccessful_pickups WHERE payment_reference = ? AND leg = ? AND state IN ('awaiting_review','closed')").bind(s.booking.paymentReference, s.leg).first<{ id: string; reference: string; state: string }>();
      return json(
        {
          ok: true, scheduledPickupAt: s.scheduledPickupAt, systemArrivalAt: s.systemArrivalAt,
          driverName: s.portalJob?.driver_name || (s.job?.assignmentStatus === "accepted" ? s.job.assignedDriverName ?? "" : ""),
          blocked: open ? null : blockedReason(s), existing: open ? { id: open.id, reference: open.reference, state: open.state } : null,
        },
        200, cors,
      );
    }
    let row = await getRow(ctx, text(url.searchParams.get("id"), 64));
    row = await refreshRefund(ctx, row).catch(() => row);
    if (path === "/detail") return json({ ok: true, incident: await detailView(ctx, row, url.searchParams.get("payment") === "1") }, 200, cors);
    if (path === "/report.pdf") {
      const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
      const { report, intact } = await reportFor(ctx, row, booking ? await ctx.deps.processorFacts(booking).catch(() => null) : null);
      if (!intact) throw new HttpError(500, "The stored evidence no longer matches its fingerprint, so the report was not made.");
      const pdf = renderIncidentReportPdf(report);
      await eventStatement(ctx, row.id, "owner", "report_downloaded", { bytes: pdf.length }).run();
      const headers = new Headers(cors);
      headers.set("content-type", "application/pdf");
      headers.set("cache-control", "no-store");
      headers.set("content-disposition", `attachment; filename="incident-${row.reference}.pdf"`);
      return new Response(pdf as unknown as BodyInit, { status: 200, headers });
    }
    throw new HttpError(404, "Not found.");
  }
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
  const body = await readJson(request);

  if (path === "") {
    const subject = await loadSubject(ctx, text(body.paymentReference, 120), body.leg === "return" ? "return" : "outbound");
    const valid = validateReport(body, { scheduledPickupAt: subject.scheduledPickupAt, now: ctx.now() });
    if (!valid.ok) throw new HttpError(400, valid.error, { field: valid.field });
    const driverName = text(body.driverName, 80);
    if (driverName.length < 2) throw new HttpError(400, "Enter the driver's name.", { field: "driverName" });
    const { row, alreadyRecorded } = await record(ctx, subject, valid.report, {
      by: "owner", reporterId: "owner", reporterName: text(body.reporterName, 80) || "Owner", driverId: subject.portalJob?.driver_id ?? "", driverName, idempotencyKey: `own-${keyOf(body)}`,
    });
    if (!alreadyRecorded) await applyClosing(ctx, row);
    return detail(row.id, alreadyRecorded ? 200 : 201, { alreadyRecorded });
  }

  const row = await getRow(ctx, text(body.id, 64));
  if (path === "/close") {
    if (row.state === "dismissed") throw new HttpError(409, "This report was dismissed.");
    if (row.state === "corrected") throw new HttpError(409, "This incident was corrected, so it can't be closed again. Record a new one if you need to.");
    if (row.state === "awaiting_review") {
      const subject = await loadSubject(ctx, row.payment_reference, row.leg);
      const blocked = blockedReason(subject);
      if (blocked) throw new HttpError(409, blocked);
      await bookingIsUpToDate(ctx, subject.booking);
      const { parts } = await collectEvidence(ctx, subject);
      try {
        await db.batch([
          db.prepare("UPDATE unsuccessful_pickups SET state = 'closed', reviewed_at = ? WHERE id = ? AND state = 'awaiting_review'").bind(ctx.now().toISOString(), row.id),
          ...evidenceStatements(ctx, row.id, "closing", parts),
          eventStatement(ctx, row.id, "owner", "confirmed", { note: text(body.note, 1000) }),
        ]);
      } catch (error) {
        // A second tap: the evidence copy already exists, so the first request has closed it.
        if ((await getRow(ctx, row.id)).state !== "closed") throw error;
        return detail(row.id, 200, { alreadyClosed: true });
      }
      await ctx.deps.closeOwnerAlert(row.id, "Reviewed: confirmed as an unsuccessful pickup").catch(() => undefined);
    }
    // Also the retry path for an incident whose closing steps did not all finish.
    await applyClosing(ctx, await getRow(ctx, row.id));
    return detail(row.id);
  }
  if (path === "/dismiss") {
    const note = text(body.note, 1000);
    if (note.length < 5) throw new HttpError(400, "Say why you're dismissing this report. It is kept with the incident.");
    if (row.state !== "awaiting_review") throw new HttpError(409, "This incident has already been reviewed.");
    await db.batch([
      db.prepare("UPDATE unsuccessful_pickups SET state = 'dismissed', reviewed_at = ? WHERE id = ? AND state = 'awaiting_review'").bind(ctx.now().toISOString(), row.id),
      eventStatement(ctx, row.id, "owner", "dismissed", { note }),
    ]);
    await ctx.deps.closeOwnerAlert(row.id, "Reviewed: report dismissed").catch(() => undefined);
    return detail(row.id);
  }
  if (path === "/refund-status") {
    await refreshRefund(ctx, row, true);
    return detail(row.id);
  }
  if (path === "/correct") {
    await correct(ctx, request, row, body);
    return detail(row.id);
  }
  if (path === "/note") {
    const note = text(body.note, 2000);
    if (note.length < 3) throw new HttpError(400, "Write a note first.");
    await eventStatement(ctx, row.id, "owner", "private_note", { note }).run();
    return detail(row.id);
  }
  if (path === "/decision") {
    await decide(ctx, row, body);
    return detail(row.id);
  }
  if (path === "/refund") {
    const result = await refund(ctx, request, row, body);
    // The refund is sent whatever happens here; without an answer it shows as not confirmed.
    await refreshRefund(ctx, await getRow(ctx, row.id), true).catch((error) => console.error("refund status check failed", error instanceof Error ? error.message : error));
    return detail(row.id, 200, { refund: result });
  }
  if (path === "/notice") {
    await sendNotice(ctx, row, body);
    return detail(row.id);
  }
  throw new HttpError(404, "Not found.");
}
