/**
 * Record Unsuccessful Pickup (owner brief, 15 Dec 2026).
 *
 *   driver reports  → the owner is alerted; the booking does not change
 *   owner confirms  → the journey is closed as "unsuccessful pickup" (or the owner records it directly)
 *   owner decides   → no refund / partial / full / pending. Recorded only; no money moves
 *   owner refunds   → optional, separate step through the existing refund engine (RefundCoordinator)
 *   owner notifies  → optional, separate step: neutral wording, exact text approved first
 *
 * Nothing here deletes or rewrites booking, payment, amendment, email, GPS or journey records. They
 * are copied into permanent storage first, then given a marker.
 */
import { findTrackingJobsByPaymentReference, getDriverLocationHistory, getTrackingJob, saveTrackingJob } from "./tracking-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "./paid-booking-store";
import { amountPaidOf, amountRefundedOf, isUncertainEntry, syncPaidBookingRefundTotalsFromSumUp, type RefundEnv } from "./refund-handlers";
import { HttpError, auditStatement, corsWithSessionHeader, json, newId, readJson, requireSession, text, type D1Like, type DriverRow } from "./driver-accounts";
import { calendarEventMatchesTrackingJob, pickStoredCalendarEventIdForLeg } from "../shared/refund-leg-cancel";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { remainingRefundableBalance, resolveOperationalStatus, roundGbp } from "../shared/refund-ops";
import { journeyStatusOf, type DriverLocationPoint, type TrackingJobRecord } from "../shared/tracking";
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
  waitingMinutes,
  type ContactAttempt,
  type PickupLeg,
  type RefundDecision,
  type UnsuccessfulPickupMarker,
  type UnsuccessfulPickupReason,
  type UnsuccessfulPickupReport,
} from "../shared/unsuccessful-pickup";
import { buildUnsuccessfulPickupNotice, noticePaymentLine } from "../shared/unsuccessful-pickup-email";
import { buildIncidentReport, renderIncidentReportPdf, type EmailEvidence, type IncidentReport, type PortalJobFacts, type ProcessorFacts } from "../shared/unsuccessful-pickup-report";

export type UnsuccessfulPickupEnv = RefundEnv & { DRIVER_DB?: unknown };

export type UnsuccessfulPickupDeps = {
  ownerAuthorized: (request: Request) => boolean;
  corsHeaders: (origin: string | null) => HeadersInit;
  now?: () => Date;
  /** Reads the payment from the processor. Null when it cannot be read; never throws. */
  processorFacts: (record: PaidBookingRecord) => Promise<ProcessorFacts | null>;
  emailEvidence: (record: PaidBookingRecord, now: Date) => Promise<EmailEvidence | null>;
  calendar: {
    configured: boolean;
    mark: (eventId: string, note: string) => Promise<"marked" | "already_marked" | "not_found">;
    startOf: (eventId: string) => Promise<string | undefined>;
  };
  /** The existing refund route (owner key check, RefundCoordinator, reconciliation). */
  refund: (request: Request, unsuccessfulPickupId: string) => Promise<Response>;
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
  state: "awaiting_review" | "closed" | "dismissed"; reviewed_at: string | null;
  decision: RefundDecision; decision_seq: number; decision_amount_pence: number | null; decision_target_pence: number | null; decision_at: string | null;
  refund_state: "none" | "processing" | "refunded" | "failed"; refund_started_at: string | null; refund_audit_id: string; closing: string;
};
type NoticeRow = { incident_id: string; attempt: number; status: "sending" | "sent" | "queued" | "failed"; recipient: string; subject: string; body: string; approved_at: string; updated_at: string; error: string };
type PortalJobRow = PortalJobFacts & { driver_id: string; driver_name: string; booking_reference: string; leg: PickupLeg };
type ClosingStep = { ok: boolean; note?: string };
type Closing = Partial<Record<"journey" | "booking" | "driverJob" | "calendar", ClosingStep>>;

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

type EvidenceKind = "booking" | "journey" | "gps" | "emails" | "driver_job" | "payment";

async function collectEvidence(ctx: Ctx, s: Subject): Promise<{ parts: Array<{ kind: EvidenceKind; content: string; sha: string }>; sha: string }> {
  // The manage-booking link is a live key to the booking, not evidence: it is the only field left out.
  const { manageBookingToken: _omitted, ...booking } = s.booking;
  const gps = s.job ? await getDriverLocationHistory(ctx.store, s.job.token) : [];
  const [emails, payment] = await Promise.all([
    ctx.deps.emailEvidence(s.booking, ctx.now()).catch(() => null),
    ctx.deps.processorFacts(s.booking).catch(() => null),
  ]);
  const parts: Array<{ kind: EvidenceKind; content: string; sha: string }> = [];
  for (const [kind, value] of [["booking", booking], ["journey", s.job], ["gps", gps], ["emails", emails], ["driver_job", s.portalJob], ["payment", payment]] as Array<[EvidenceKind, unknown]>) {
    const content = JSON.stringify(value ?? null);
    parts.push({ kind, content, sha: await sha256(content) });
  }
  return { parts, sha: await sha256(parts.map((p) => `${p.kind}:${p.sha}`).join("\n")) };
}

function evidenceStatements(ctx: Ctx, incidentId: string, stage: "reported" | "closing", parts: Array<{ kind: EvidenceKind; content: string; sha: string }>) {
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
      .prepare("SELECT * FROM unsuccessful_pickups WHERE payment_reference = ? AND leg = ? AND state <> 'dismissed'")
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
    await saveTrackingJob(ctx.store, {
      ...job,
      journeyStatus: UNSUCCESSFUL_PICKUP_STATUS,
      unsuccessfulPickup: { ...rest, leg: row.leg, previousStatus: journeyStatusOf(job) },
      // Stops live sharing. Every recorded time, position and message on the job stays as it was.
      sharingActive: false,
      customerSharingActive: false,
    });
  });

  await step("booking", async () => {
    const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
    if (!booking) throw new Error("Booking not found");
    if (legWasUnsuccessful(booking, row.leg)) return;
    const next = { ...booking, unsuccessfulPickups: [...(booking.unsuccessfulPickups ?? []), marker] };
    await savePaidBookingRecord(ctx.store, keepUnsuccessfulPickup(next, null));
  });

  await step("driverJob", async () => {
    const at = ctx.now().toISOString();
    const live = await ctx.db
      .prepare(`SELECT id, driver_id, status FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status IN ${LIVE_JOB}`)
      .bind(row.payment_reference, row.leg)
      .first<{ id: string; driver_id: string; status: string }>();
    if (!live) return "No open driver portal job";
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
    const result = await ctx.deps.calendar.mark(eventId, `${UNSUCCESSFUL_PICKUP_REASON_LABELS[row.reason]}\nIncident: ${row.reference}\nThe payment has not been changed by this.`);
    return result === "not_found" ? "The diary entry no longer exists" : undefined;
  });

  await ctx.db.batch([
    ctx.db.prepare("UPDATE unsuccessful_pickups SET closing = ? WHERE id = ?").bind(JSON.stringify(closing), row.id),
    eventStatement(ctx, row.id, "system", "closing_steps", closing),
  ]);
  return closing;
}

// ---------------------------------------------------------------- money

type Money = { paid: number; refunded: number; remaining: number; refundableHere: number; separatePayments: number; incidentRefunded: number };

function moneyOf(booking: PaidBookingRecord, incidentId: string): Money {
  const paid = amountPaidOf(booking);
  const refunded = amountRefundedOf(booking);
  const remaining = remainingRefundableBalance(paid, refunded);
  // Extra card payments (a balance or a top-up) sit on their own transactions, which the refund
  // engine does not reach when the booking is not being cancelled.
  const separatePayments = roundGbp(
    (booking.additionalPayments ?? []).reduce((sum, p) => sum + (p.refundedSeparatelyAt ? 0 : Number(p.amount) || 0), 0),
  );
  const incidentRefunded = roundGbp(
    (booking.refundHistory ?? [])
      .filter((e) => e.idempotencyKey.startsWith(`up-${incidentId}-`) && (e.processorAcceptedAt || e.success))
      .reduce((sum, e) => sum + e.refundAmount, 0),
  );
  return { paid, refunded, remaining, separatePayments, refundableHere: booking.manualPayment ? 0 : roundGbp(Math.max(0, remaining - separatePayments)), incidentRefunded };
}

/** Bring the booking's refunded total into line with the processor before any decision or refund. */
async function reconciledBooking(ctx: Ctx, paymentReference: string): Promise<PaidBookingRecord> {
  const booking = await getPaidBookingRecord(ctx.store, paymentReference);
  if (!booking) throw new HttpError(404, "Booking not found.");
  if (booking.manualPayment) return booking;
  return (await syncPaidBookingRefundTotalsFromSumUp(ctx.env, booking)).record;
}

async function decide(ctx: Ctx, row: Row, body: Record<string, unknown>) {
  if (row.state !== "closed") throw new HttpError(409, "Confirm the incident before deciding on a refund.");
  if (row.refund_state === "processing") throw new HttpError(409, "A refund is being sent. Wait for it to finish.");
  const decision = text(body.decision, 20) as RefundDecision;
  if (!REFUND_DECISIONS.includes(decision)) throw new HttpError(400, "Choose a refund decision.");
  const note = text(body.note, 1000);
  const money = moneyOf(await reconciledBooking(ctx, row.payment_reference), row.id);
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
  // The target is a total for the booking, so carrying the same decision out twice cannot refund twice.
  const target = amount == null ? null : pence(money.refunded) + pence(amount);
  const results = (await ctx.db.batch([
    ctx.db
      .prepare(
        `UPDATE unsuccessful_pickups SET decision = ?, decision_seq = ?, decision_amount_pence = ?, decision_target_pence = ?, decision_at = ?, refund_state = 'none', refund_started_at = NULL, refund_audit_id = ''
         WHERE id = ? AND decision_seq = ? AND refund_state <> 'processing'`,
      )
      .bind(decision, seq, amount == null ? null : pence(amount), target, at, row.id, row.decision_seq),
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

  const now = ctx.now();
  const staleBefore = new Date(now.getTime() - REFUND_STALE_MS).toISOString();
  // Only one request can move this decision to "processing". A second tap, or a second device,
  // stops here and never reaches the payment processor.
  const claimed = await ctx.db
    .prepare(
      `UPDATE unsuccessful_pickups SET refund_state = 'processing', refund_started_at = ?
       WHERE id = ? AND decision_seq = ? AND (refund_state IN ('none','failed') OR (refund_state = 'processing' AND refund_started_at <= ?))
       RETURNING id`,
    )
    .bind(now.toISOString(), row.id, row.decision_seq, staleBefore)
    .first<{ id: string }>();
  if (!claimed) throw new HttpError(409, "This refund is already being sent. Wait a moment, then reload.");

  const finish = async (state: "refunded" | "failed", auditId: string, kind: string, detail: Record<string, unknown>) => {
    await ctx.db.batch([
      ctx.db.prepare("UPDATE unsuccessful_pickups SET refund_state = ?, refund_audit_id = ? WHERE id = ? AND decision_seq = ?").bind(state, auditId, row.id, row.decision_seq),
      eventStatement(ctx, row.id, state === "refunded" ? "owner" : "system", kind, detail),
    ]);
  };
  try {
    const booking = await reconciledBooking(ctx, row.payment_reference);
    const money = moneyOf(booking, row.id);
    const due = gbp((row.decision_target_pence ?? 0) - pence(money.refunded));
    if (due <= 0.005) {
      await finish("refunded", "", "refund_already_covered", { refundedTotal: money.refunded });
      return { alreadyRefunded: true };
    }
    if (booking.manualPayment) throw new HttpError(409, "This booking was paid by bank transfer or cash, so it can't be refunded to a card from here.");
    if (due > money.refundableHere + 0.005) {
      throw new HttpError(409, `Only ${pounds(money.refundableHere)} can be refunded from here. ${money.separatePayments > 0 ? `${pounds(money.separatePayments)} was paid separately and needs refunding in Stripe.` : ""}`.trim());
    }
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
          idempotencyKey: `up-${row.id}-${row.decision_seq}`,
          confirmOwnerKey,
        }),
      }),
      row.id,
    );
    const result = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; auditId?: string; refundAmountValue?: number; warnings?: string[] };
    if (!response.ok || !result.ok) {
      throw new HttpError(response.status === 401 ? 401 : 409, result.error || "The refund did not go through.");
    }
    const sent = result.refundAmountValue ?? 0;
    await finish("refunded", result.auditId ?? "", "refund_sent", { amount: sent, auditId: result.auditId ?? "", warnings: result.warnings ?? [] });
    return { alreadyRefunded: false, amount: sent };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The refund did not go through.";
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
  const money = moneyOf(booking, row.id);
  const input = {
    customerName: booking.customerName,
    bookingReference: booking.customerReference || booking.paymentReference,
    tripDate: (isReturn ? booking.returnDate : booking.tripDate) ?? "",
    tripTime: (isReturn ? booking.returnTime : booking.tripTime) ?? "",
    otherJourneyStillBooked: otherOpen ? { date: booking.returnDate ?? "", time: booking.returnTime ?? "" } : null,
    includePayment,
    decision: row.decision,
    refundedGbp: money.incidentRefunded,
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
      `INSERT INTO unsuccessful_pickup_notices (incident_id, attempt, status, recipient, subject, body, approved_at, updated_at) VALUES (?, 1, 'sending', ?, ?, ?, ?, ?)
       ON CONFLICT (incident_id) DO UPDATE SET attempt = attempt + 1, status = 'sending', recipient = excluded.recipient, subject = excluded.subject, body = excluded.body, approved_at = excluded.approved_at, updated_at = excluded.updated_at, error = ''
       WHERE unsuccessful_pickup_notices.status = 'failed'
       RETURNING attempt`,
    )
    .bind(row.id, to, email.subject, email.text, at, at)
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

function listView(row: Row) {
  const closing = parse<Closing>(row.closing, {});
  return {
    id: row.id, reference: row.reference, bookingReference: row.customer_reference || row.payment_reference, paymentReference: row.payment_reference, leg: row.leg,
    customerName: row.customer_name, pickup: row.pickup, dropoff: row.dropoff, reason: row.reason, reasonLabel: UNSUCCESSFUL_PICKUP_REASON_LABELS[row.reason],
    reportedBy: row.reported_by, reporterName: row.reporter_name, driverName: row.driver_name, scheduledPickupAt: row.scheduled_pickup_at, createdAt: row.created_at,
    state: row.state, decision: row.decision, refundState: row.refund_state,
    needsFinishing: row.state === "closed" && (["journey", "booking", "driverJob", "calendar"] as const).some((k) => !closing[k]?.ok),
  };
}

async function reportFor(ctx: Ctx, row: Row, processor?: ProcessorFacts | null): Promise<{ report: IncidentReport; intact: boolean }> {
  const evidence = await readEvidence(ctx, row.id);
  if (!evidence.booking) throw new HttpError(500, "The stored evidence for this incident could not be read.");
  return {
    intact: evidence.intact,
    report: buildIncidentReport({
      incident: {
        reference: row.reference, leg: row.leg, reason: row.reason, reportedBy: row.reported_by, reporterName: row.reporter_name, driverName: row.driver_name,
        scheduledPickupAt: row.scheduled_pickup_at, reportedArrivalAt: row.reported_arrival_at, systemArrivalAt: row.system_arrival_at, incidentAt: row.incident_at,
        waitingMinutes: row.waiting_minutes, contactAttempts: parse<ContactAttempt[]>(row.contact_attempts, []), customerResponse: row.customer_response, statement: row.statement,
        device: row.device_lat != null && row.device_lng != null ? { lat: row.device_lat, lng: row.device_lng, accuracyMetres: row.device_accuracy_m } : null,
        evidenceSha256: row.evidence_sha256, createdAt: row.created_at, state: row.state, reviewedAt: row.reviewed_at ?? "",
        decision: row.decision, decisionAmountGbp: row.decision_amount_pence == null ? null : gbp(row.decision_amount_pence), decisionAt: row.decision_at ?? "",
      },
      booking: evidence.booking, journey: evidence.journey, gps: evidence.gps, emails: evidence.emails, portalJob: evidence.portalJob,
      processor: processor ?? evidence.payment,
      currentBooking: await getPaidBookingRecord(ctx.store, row.payment_reference),
      generatedAt: ctx.now().toISOString(),
    }),
  };
}

async function detailView(ctx: Ctx, row: Row, includePayment: boolean) {
  const events = (await ctx.db.prepare("SELECT at, actor, kind, detail FROM unsuccessful_pickup_events WHERE incident_id = ? ORDER BY seq").bind(row.id).all<{ at: string; actor: string; kind: string; detail: string }>()).results ?? [];
  const notice = await ctx.db.prepare("SELECT * FROM unsuccessful_pickup_notices WHERE incident_id = ?").bind(row.id).first<NoticeRow>();
  const booking = await getPaidBookingRecord(ctx.store, row.payment_reference);
  const { report, intact } = await reportFor(ctx, row);
  const preview = booking ? await noticeFor(ctx, row, booking, includePayment) : null;
  const airport = Boolean(booking?.isAirportTrip) && (row.leg === "return" ? booking?.isFromAirport === false : booking?.isFromAirport === true);
  return {
    ...listView(row),
    privateNotes: row.private_notes,
    closing: parse<Closing>(row.closing, {}),
    reviewedAt: row.reviewed_at,
    evidenceIntact: intact,
    warnings: ownerWarnings({
      reason: row.reason, isAirportPickup: airport, scheduledPickupAt: row.scheduled_pickup_at, reportedArrivalAt: row.reported_arrival_at, systemArrivalAt: row.system_arrival_at,
      incidentAt: row.incident_at, contactAttempts: parse<ContactAttempt[]>(row.contact_attempts, []),
    }),
    money: booking ? moneyOf(booking, row.id) : null,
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
      return json({ ok: true, awaitingReview: rows.filter((r) => r.state === "awaiting_review").length, incidents: rows.map(listView) }, 200, cors);
    }
    if (path === "/prefill") {
      const s = await loadSubject(ctx, text(url.searchParams.get("paymentReference"), 120), url.searchParams.get("leg") === "return" ? "return" : "outbound");
      const open = await db.prepare("SELECT id, reference, state FROM unsuccessful_pickups WHERE payment_reference = ? AND leg = ? AND state <> 'dismissed'").bind(s.booking.paymentReference, s.leg).first<{ id: string; reference: string; state: string }>();
      return json(
        {
          ok: true, scheduledPickupAt: s.scheduledPickupAt, systemArrivalAt: s.systemArrivalAt,
          driverName: s.portalJob?.driver_name || (s.job?.assignmentStatus === "accepted" ? s.job.assignedDriverName ?? "" : ""),
          blocked: open ? null : blockedReason(s), existing: open ? { id: open.id, reference: open.reference, state: open.state } : null,
        },
        200, cors,
      );
    }
    const row = await getRow(ctx, text(url.searchParams.get("id"), 64));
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
    if (row.state === "awaiting_review") {
      const subject = await loadSubject(ctx, row.payment_reference, row.leg);
      const blocked = blockedReason(subject);
      if (blocked) throw new HttpError(409, blocked);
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
    return detail(row.id, 200, { refund: result });
  }
  if (path === "/notice") {
    await sendNotice(ctx, row, body);
    return detail(row.id);
  }
  throw new HttpError(404, "Not found.");
}
