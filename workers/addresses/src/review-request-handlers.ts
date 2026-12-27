import { sendReviewRequestWhatsApp, whatsAppRecipient } from "./whatsapp-templates";
import { whatsAppCustomerOptedOut } from "./tap-wifi-invite";
import { legacyReviewGuards, noteManualReviewRequest, reviewRequestsBlockedForCustomer, type LegacyReviewGuards } from "./review-sequence";
import { buildGoogleReviewRequestEmail } from "../shared/booking-notifications";
import { resolveGoogleReviewUrl } from "../shared/business-links";
import { corsHeaders } from "../shared/google-places";
import {
  isPostJourneyTestBooking,
  planAutomaticReviewRequest,
  postJourneyDelayMs,
  reviewRequestIdempotencyKey,
  reviewSendGuard,
  type PostJourneyRequestSettings,
} from "../shared/post-journey-requests";
import {
  ensureReviewRequestScheduled,
  getReviewRequestStatus,
  journeyStatusOf,
  type ReviewRequestStatus,
  type TrackingJobRecord,
  eventJourneyAllowsReviewRequest,
} from "../shared/tracking";
import { getBookingSettings } from "./booking-settings-store";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { isMarketingOptedOut } from "./marketing-store";
import { getPaidBookingRecord } from "./paid-booking-store";
import {
  findTrackingJobByPaymentReference,
  getTrackingJob,
  isTrackingJobCancelled,
  listTrackingJobsForRecentDays,
  saveTrackingJob,
  trackingStoreConfigured,
} from "./tracking-store";
import { trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { buildGoogleReviewBrandedEmail } from "../shared/google-review-branded";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreEnv, type EmailCentreDeps } from "./email-centre";

type Env = DriverAuthEnv &
  EmailCentreEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    GOOGLE_REVIEW_URL?: string;
    REVIEW_REQUEST_DELAY_MINUTES?: string;
  };

export type ReviewRequestRunResult = {
  scanned: number;
  eligible: number;
  sent: number;
  skipped: number;
  errors: number;
  scheduled: number;
};

export type ReviewRequestSummary = {
  status: ReviewRequestStatus;
  scheduledAt?: string;
  dueAt?: string;
  sentAt?: string;
  failedAt?: string;
  lastError?: string;
  /** Present after a successful review email. False means the owner copy was not included. */
  ownerBccSent?: boolean;
};

type ReviewEmailSendResult = {
  sent: boolean;
  error?: string;
  provider?: string;
  resendId?: string;
  customerEmail?: string;
  customerName?: string;
  customerEmailSent?: boolean;
  ownerBccSent?: boolean;
  /**
   * Email Centre only: the email was handed over but its outcome is not known yet (or it was
   * skipped as too late). The caller keeps the duplicate-send claim so nothing is sent again
   * automatically; the Email Centre shows it for review.
   */
  outcomeUnknown?: boolean;
};

/** Email Centre type for the branded Google review request (owner-approved, 7 Dec 2026). */
export const GOOGLE_REVIEW_EMAIL_TYPE = "google_review";
/**
 * No retrospective review requests: through the Email Centre a review email is never sent
 * more than this long after it fell due (for example an old failed one being retried).
 */
export const REVIEW_EMAIL_LATEST_AFTER_DUE_MS = 24 * 60 * 60 * 1000;
/** Shown on a booking whose automatic request was cancelled by a stop from the Google reviews screen. */
export const REVIEW_STOPPED_NOTE = "Not sent: review automation was stopped before this request was due.";
/** Shown on the booking when the customer said no ("No thanks", a stop link, STOP) or is on the do-not-send list. */
export const REVIEW_OPTED_OUT_NOTE = "Not sent: the customer asked not to get review requests (or is on your do-not-send list).";

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function reviewUrlFromSettings(settings: PostJourneyRequestSettings, envUrl?: string): string | null {
  return resolveGoogleReviewUrl(settings.googleReviewUrl) || resolveGoogleReviewUrl(envUrl);
}

async function reviewEligibilityFlags(
  env: Env,
  job: TrackingJobRecord,
): Promise<{ testBooking: boolean; optedOut: boolean; cancelled: boolean; email: string }> {
  let testBooking = isPostJourneyTestBooking(job);
  let cancelled = isTrackingJobCancelled(job);
  let email = job.customerEmail?.trim() ?? "";
  const paymentReference = job.paymentReference?.trim() ?? "";
  if (paymentReference && env.TRACKING_STORE) {
    const paid = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
    if (paid) {
      if (paid.isRefundTest || paid.isAmendmentTestFixture) testBooking = true;
      if (paid.operationalStatus === "cancelled" || paid.operationalStatus === "unsuccessful_pickup" || paid.cancelledAt?.trim()) cancelled = true;
      if (!email) email = paid.customerEmail?.trim() ?? "";
    }
  }
  const optedOut = email && env.TRACKING_STORE ? await isMarketingOptedOut(env.TRACKING_STORE, email) : false;
  return { testBooking, optedOut, cancelled, email };
}

export function buildReviewRequestSummary(job: TrackingJobRecord): ReviewRequestSummary {
  return {
    status: getReviewRequestStatus(job),
    ...(job.reviewRequestScheduledAt ? { scheduledAt: job.reviewRequestScheduledAt } : {}),
    ...(job.reviewRequestDueAt ? { dueAt: job.reviewRequestDueAt } : {}),
    ...(job.reviewRequestSentAt ? { sentAt: job.reviewRequestSentAt } : {}),
    ...(job.reviewRequestFailedAt ? { failedAt: job.reviewRequestFailedAt } : {}),
    ...(job.reviewRequestLastError ? { lastError: job.reviewRequestLastError } : {}),
    ...(typeof job.reviewRequestOwnerBccSent === "boolean"
      ? { ownerBccSent: job.reviewRequestOwnerBccSent }
      : {}),
  };
}

export function isReviewRequestSendPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/review-request" ||
    pathname === "/api/paid-bookings/review-request"
  );
}

async function resolveJobForOwnerSend(
  store: KVNamespace,
  body: Record<string, unknown>,
): Promise<TrackingJobRecord | null> {
  const token = String(body.token ?? "").trim();
  if (token) {
    return getTrackingJob(store, token);
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  if (paymentReference) {
    return findTrackingJobByPaymentReference(store, paymentReference);
  }

  return null;
}

/**
 * Prefer the tracking job email; fall back to the paid booking record.
 * When the paid booking supplies the address, backfill it onto the job for future cron runs.
 */
export async function resolveReviewRequestRecipient(
  store: KVNamespace,
  job: TrackingJobRecord,
): Promise<{
  email: string;
  name: string;
  source: "tracking" | "paid_booking";
  job: TrackingJobRecord;
} | null> {
  const fromJob = job.customerEmail?.trim() ?? "";
  if (fromJob) {
    return {
      email: fromJob,
      name: job.customerName?.trim() || fromJob,
      source: "tracking",
      job,
    };
  }

  const paymentReference = job.paymentReference?.trim() ?? "";
  if (!paymentReference) {
    return null;
  }

  const paid = await getPaidBookingRecord(store, paymentReference);
  const fromPaid = paid?.customerEmail?.trim() ?? "";
  if (!fromPaid) {
    return null;
  }

  const name = paid?.customerName?.trim() || job.customerName?.trim() || fromPaid;
  const patched: TrackingJobRecord = {
    ...job,
    customerEmail: fromPaid,
    ...(job.customerName?.trim() ? {} : { customerName: name }),
  };

  return {
    email: fromPaid,
    name,
    source: "paid_booking",
    job: patched,
  };
}

async function sendReviewRequestEmail(
  env: Env,
  job: TrackingJobRecord,
  reviewUrl: string,
  recipient: { email: string; name: string },
  idempotencyKey?: string,
  centreDeps: EmailCentreDeps = {},
): Promise<ReviewEmailSendResult> {
  const customerEmail = recipient.email.trim();
  if (!customerEmail) {
    return { sent: false, error: "Customer email is missing" };
  }

  // Owner-approved branded review email via the Email Centre once "google_review" is a live
  // type (EMAIL_CENTRE_LIVE_TYPES). Otherwise the existing sender below runs exactly as before.
  if (
    routeToEmailCentre(env, GOOGLE_REVIEW_EMAIL_TYPE, {
      to: customerEmail,
      isTest: isPostJourneyTestBooking(job),
    })
  ) {
    return sendReviewRequestViaEmailCentre(env, job, reviewUrl, recipient, idempotencyKey, centreDeps);
  }

  const email = buildGoogleReviewRequestEmail(
    {
      customerName: recipient.name,
    },
    reviewUrl,
  );

  const sendResult = await trySendResendOnlyCustomerEmail(env, {
    to: customerEmail,
    toName: recipient.name,
    subject: email.subject,
    body: email.text,
    htmlBody: email.html,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  if (!sendResult.sent || sendResult.provider !== "resend") {
    return {
      sent: false,
      customerEmailSent: false,
      ownerBccSent: false,
      error: sendResult.error || "Review request email failed via Resend",
      provider: sendResult.provider,
      customerEmail,
      customerName: recipient.name,
    };
  }

  const ownerBccSent = sendResult.ownerBcc === true;
  const logDetail = {
    paymentReference: job.paymentReference ?? null,
    resendId: sendResult.resendId ?? null,
    customerEmailSent: true,
    ownerBccSent,
  };
  if (ownerBccSent) {
    console.info("Review request email accepted with owner BCC", logDetail);
  } else {
    console.warn(
      "Review request customer email was sent. Owner BCC copy was not sent.",
      logDetail,
    );
  }

  return {
    sent: true,
    provider: "resend",
    ...(sendResult.resendId ? { resendId: sendResult.resendId } : {}),
    customerEmail,
    customerName: recipient.name,
    customerEmailSent: true,
    ownerBccSent,
  };
}

/**
 * Hand the branded review email to the Email Centre. The send key is the same key the old
 * sender used as its idempotency key, so one journey (or one deliberate owner resend) can only
 * ever create one Email Centre email: a repeat returns the existing record, never a second copy.
 */
export async function sendReviewRequestViaEmailCentre(
  env: Env,
  job: TrackingJobRecord,
  reviewUrl: string,
  recipient: { email: string; name: string },
  idempotencyKey: string | undefined,
  deps: EmailCentreDeps = {},
): Promise<ReviewEmailSendResult> {
  const customerEmail = recipient.email.trim();
  const sendKey = idempotencyKey || reviewRequestIdempotencyKey(job.token);
  const dueMs = Date.parse(job.reviewRequestDueAt ?? "");
  const notAfter = Number.isFinite(dueMs) ? new Date(dueMs + REVIEW_EMAIL_LATEST_AFTER_DUE_MS).toISOString() : undefined;
  const result = await sendCentralEmail(env, deps, {
    sendKey,
    type: GOOGLE_REVIEW_EMAIL_TYPE,
    to: customerEmail,
    toName: recipient.name,
    ...(job.paymentReference ? { ref: job.paymentReference } : {}),
    isTest: isPostJourneyTestBooking(job),
    email: buildGoogleReviewBrandedEmail({ customerName: recipient.name }, reviewUrl),
    ownerCopy: true,
    // A deliberate owner resend has no due-time limit; automatic sends do.
    ...(notAfter && !sendKey.includes("-resend-") ? { notAfter } : {}),
  });
  const base = { provider: "email_centre", customerEmail, customerName: recipient.name, ...(result.id ? { resendId: result.id } : {}) };
  if (result.status === "accepted" || result.status === "delivered" || result.status === "delivery_delayed") {
    return { ...base, sent: true, customerEmailSent: true, ownerBccSent: true };
  }
  if (result.status === "failed" || result.status === "bounced" || result.status === "complained") {
    return { ...base, sent: false, customerEmailSent: false, ownerBccSent: false, error: `Email Centre: ${result.error || result.status}`.slice(0, 300) };
  }
  // queued / sending / uncertain / needs_review / skipped: outcome unknown or deliberately not sent.
  return {
    ...base,
    sent: false,
    outcomeUnknown: true,
    customerEmailSent: false,
    ownerBccSent: false,
    error: `Email Centre: ${result.status}${result.error ? ` (${result.error})` : ""}`.slice(0, 300),
  };
}

export async function processDueReviewRequests(env: Env): Promise<ReviewRequestRunResult> {
  const result: ReviewRequestRunResult = {
    scanned: 0,
    eligible: 0,
    sent: 0,
    skipped: 0,
    errors: 0,
    scheduled: 0,
  };

  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return result;
  }

  const settings = (await getBookingSettings(env.TRACKING_STORE, "mirror")).postJourneyRequests;
  if (!settings.googleReviewRequestsEnabled) {
    return result;
  }

  const reviewUrl = reviewUrlFromSettings(settings, env.GOOGLE_REVIEW_URL);
  if (!reviewUrl) {
    console.warn("Google review URL is not configured — skipping review request emails");
    return result;
  }

  // The do-not-send list and the date of the last stop from the Google reviews screen, read fresh
  // for this run. If they cannot be read nothing is sent this hour; the next run tries again.
  let guards: LegacyReviewGuards;
  try {
    guards = await legacyReviewGuards(env);
  } catch {
    console.warn("Review request run skipped: the review settings or stop records could not be read. Nothing was sent; the next run tries again.");
    return result;
  }

  const jobs = await listTrackingJobsForRecentDays(env.TRACKING_STORE, 7);
  result.scanned = jobs.length;

  for (const job of jobs) {
    const outcome = await maybeProcessReviewRequest(env, job, reviewUrl, settings, guards);
    if (outcome === "sent") {
      result.sent += 1;
      result.eligible += 1;
    } else if (outcome === "scheduled") {
      result.scheduled += 1;
    } else if (outcome === "eligible_error") {
      result.eligible += 1;
      result.errors += 1;
    } else if (outcome === "eligible_skipped") {
      result.eligible += 1;
      result.skipped += 1;
    }
  }

  return result;
}

async function maybeProcessReviewRequest(
  env: Env,
  job: TrackingJobRecord,
  reviewUrl: string,
  settings: PostJourneyRequestSettings,
  guards: LegacyReviewGuards,
): Promise<"not_eligible" | "scheduled" | "eligible_skipped" | "sent" | "eligible_error"> {
  if (reviewSendGuard(job) === "already_sent") {
    return "not_eligible";
  }
  // Completed while the staged review sequence was on: that sequence owns this journey's
  // requests, even if it has since been switched off. Never sent from here as well.
  if (job.reviewSequenceAt?.trim()) {
    return "not_eligible";
  }
  // Golf bookings: one automatic review request, after the final journey only.
  if (job.golfJourney && job.golfJourney.number !== job.golfJourney.of) {
    return "not_eligible";
  }
  // Concerts & Events bookings with more than one journey: the same rule (one request per booking).
  if (!eventJourneyAllowsReviewRequest(job)) {
    return "not_eligible";
  }

  const flags = await reviewEligibilityFlags(env, job);
  const nowMs = Date.now();
  const plan = planAutomaticReviewRequest({
    settings,
    nowMs,
    nowIso: new Date(nowMs).toISOString(),
    journeyStatus: journeyStatusOf(job),
    journeyCompletedAt: job.journeyCompletedAt,
    reviewRequestScheduledAt: job.reviewRequestScheduledAt,
    reviewRequestDueAt: job.reviewRequestDueAt,
    reviewRequestSentAt: job.reviewRequestSentAt,
    refundedAt: job.refundedAt,
    cancelled: flags.cancelled,
    testBooking: flags.testBooking,
    optedOut: flags.optedOut,
  });
  if (plan.action === "skip") {
    return "not_eligible";
  }

  // Review automation was stopped (or switched off and on) from the Google reviews screen after
  // this journey was completed: its request was cancelled then, for good. Said once on the booking,
  // so its review status does not go on reading "scheduled".
  if (guards.notBeforeMs !== null) {
    // Dated by its completion, or (an older record without one) by when its request was first
    // scheduled. A journey that cannot be dated at all is treated as older than the stop.
    const datedMs = [job.journeyCompletedAt, job.reviewRequestScheduledAt].map((iso) => Date.parse(iso ?? "")).find((ms) => Number.isFinite(ms));
    if (datedMs === undefined || datedMs < guards.notBeforeMs) {
      if (job.reviewRequestLastError !== REVIEW_STOPPED_NOTE) {
        // Written onto the newest saved copy, and only if nothing has happened to it meanwhile (the
        // owner may have just sent this request by hand, or reopened the journey).
        const latest = await getTrackingJob(env.TRACKING_STORE!, job.token);
        if (
          latest &&
          journeyStatusOf(latest) === "completed" &&
          reviewSendGuard(latest) === "send" &&
          !latest.reviewSequenceAt?.trim() &&
          latest.reviewRequestLastError !== REVIEW_STOPPED_NOTE &&
          (latest.journeyCompletedAt ?? "") === (job.journeyCompletedAt ?? "")
        ) {
          await saveTrackingJob(env.TRACKING_STORE!, { ...latest, reviewRequestFailedAt: new Date().toISOString(), reviewRequestLastError: REVIEW_STOPPED_NOTE });
        }
      }
      return "not_eligible";
    }
  }

  let current = job;
  const beforeScheduled = Boolean(current.reviewRequestScheduledAt?.trim());
  if (!beforeScheduled) {
    current = {
      ...current,
      reviewRequestScheduledAt: current.reviewRequestScheduledAt ?? new Date(nowMs).toISOString(),
      reviewRequestDueAt: plan.dueAt,
      journeyCompletedAt: current.journeyCompletedAt,
    };
    await saveTrackingJob(env.TRACKING_STORE!, current);
  }

  if (plan.action === "wait") {
    return beforeScheduled ? "not_eligible" : "scheduled";
  }

  // The customer said no to review requests (booking-form line, a stop link, STOP, or the owner's
  // do-not-send list). Checked only now, when a request is really about to go, and the store is
  // asked nothing until the line, the sequence or that list has ever been used. If the answer
  // cannot be read, nothing is sent this hour (nothing has been saved, so the next run tries again).
  try {
    if (await reviewRequestsBlockedForCustomer(env, flags.email || current.customerEmail, current.customerMobile, guards)) {
      // Said once on the booking, so the dashboard shows why (rather than "waiting"). Written onto the
      // newest saved copy, and only if nothing has happened to it meanwhile.
      if (current.reviewRequestLastError !== REVIEW_OPTED_OUT_NOTE) {
        const latest = await getTrackingJob(env.TRACKING_STORE!, current.token);
        if (
          latest &&
          journeyStatusOf(latest) === "completed" &&
          reviewSendGuard(latest) === "send" &&
          !latest.reviewSequenceAt?.trim() &&
          latest.reviewRequestLastError !== REVIEW_OPTED_OUT_NOTE &&
          (latest.journeyCompletedAt ?? "") === (current.journeyCompletedAt ?? "")
        ) {
          await saveTrackingJob(env.TRACKING_STORE!, { ...latest, reviewRequestFailedAt: new Date().toISOString(), reviewRequestLastError: REVIEW_OPTED_OUT_NOTE });
        }
      }
      return "not_eligible";
    }
  } catch {
    console.warn("Review request held: the stop list could not be read", current.token);
    return "not_eligible";
  }

  // Has this number replied STOP on WhatsApp (the marker the guest Wi-Fi invitation already
  // honours)? Read BEFORE the claim below is saved, and never allowed to fail the run: a storage
  // error here must not leave the job claimed with nothing sent. If it cannot be read, the WhatsApp
  // message is left out and the email still goes.
  let whatsAppStopped = false;
  try {
    whatsAppStopped = await whatsAppCustomerOptedOut(env.TRACKING_STORE!, whatsAppRecipient(current.customerMobile));
  } catch {
    whatsAppStopped = true;
  }

  // Duplicate-send lock. Read the newest saved copy, refuse if it was sent or already claimed,
  // then save a claim BEFORE anything is handed to WhatsApp or the mail provider. If the worker
  // stops after sending but before saving "sent", the claim stays and the job is never retried.
  const latest = (await getTrackingJob(env.TRACKING_STORE!, current.token)) ?? current;
  const guard = reviewSendGuard(latest);
  if (guard === "already_sent") return "not_eligible";
  if (guard === "claimed_needs_review") {
    console.warn("Review request skipped: an earlier attempt may already have been sent", latest.token);
    return "eligible_skipped";
  }
  current = { ...current, reviewRequestClaimedAt: new Date().toISOString() };
  await saveTrackingJob(env.TRACKING_STORE!, current);

  // WhatsApp review request (approved template only; once per job, even if the email retries).
  // Not sent to a number that replied STOP (read above, before the claim).
  if (!whatsAppStopped) {
    await sendReviewRequestWhatsApp(env, {
      jobKey: current.token,
      customerName: current.customerName,
      mobile: current.customerMobile,
      tripDate: current.tripDate,
    });
  }

  const recipient = await resolveReviewRequestRecipient(env.TRACKING_STORE!, current);
  if (!recipient) {
    current.reviewRequestFailedAt = new Date().toISOString();
    current.reviewRequestLastError =
      "Customer email is missing on tracking job and paid booking";
    // Nothing was sent to the email provider, so the claim is released.
    delete current.reviewRequestClaimedAt;
    // Keep reviewRequestDueAt so a later retry / manual send can still run after email is fixed.
    await saveTrackingJob(env.TRACKING_STORE!, current);
    return "eligible_error";
  }

  current = { ...recipient.job, reviewRequestClaimedAt: current.reviewRequestClaimedAt };
  const sendResult = await sendReviewRequestEmail(
    env,
    current,
    reviewUrl,
    recipient,
    reviewRequestIdempotencyKey(current.token),
  );
  if (!sendResult.sent && sendResult.outcomeUnknown) {
    // Email Centre: handed over but the outcome is not known yet (or skipped as too late).
    // Keep the claim so it is never sent again automatically; the Email Centre shows it.
    current.reviewRequestLastError = sendResult.error;
    await saveTrackingJob(env.TRACKING_STORE!, current);
    console.warn("Review request handed to the Email Centre; outcome not confirmed", sendResult.error, current.token);
    return "eligible_skipped";
  }
  if (!sendResult.sent) {
    current.reviewRequestFailedAt = new Date().toISOString();
    current.reviewRequestLastError = sendResult.error;
    // The provider did not accept it. Release the claim; the same idempotency key makes any
    // retry within the provider's window return the first message instead of a second one.
    delete current.reviewRequestClaimedAt;
    await saveTrackingJob(env.TRACKING_STORE!, current);
    console.error("Review request email failed", sendResult.error, current.token);
    return "eligible_error";
  }

  current.reviewRequestSentAt = new Date().toISOString();
  current.reviewRequestOwnerBccSent = sendResult.ownerBccSent === true;
  delete current.reviewRequestClaimedAt;
  delete current.reviewRequestFailedAt;
  delete current.reviewRequestLastError;
  await saveTrackingJob(env.TRACKING_STORE!, current);
  return "sent";
}

/**
 * Owner manual send / explicit resend.
 * Default: refuses if already sent. forceResend=true allows a deliberate duplicate.
 * Success only when Resend accepts the message (provider=resend).
 */
export async function handleReviewRequestSendRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — use OWNER_ACCESS_KEY to send review requests." },
      401,
      origin,
    );
  }

  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Tracking store is not configured." }, 503, origin);
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const forceResend = Boolean(body.forceResend);
  const job = await resolveJobForOwnerSend(env.TRACKING_STORE, body);
  if (!job) {
    return jsonResponse(
      { error: "Tracking job not found for that booking. Complete a journey first." },
      404,
      origin,
    );
  }

  if (isTrackingJobCancelled(job) || job.refundedAt?.trim()) {
    return jsonResponse(
      { error: "This booking was cancelled or refunded — review request not sent." },
      400,
      origin,
    );
  }

  if (journeyStatusOf(job) !== "completed") {
    return jsonResponse(
      {
        error: "Journey is not completed yet. Mark the journey completed before sending a review request.",
        reviewRequest: buildReviewRequestSummary(job),
      },
      409,
      origin,
    );
  }

  const flags = await reviewEligibilityFlags(env, job);
  if (flags.cancelled) {
    return jsonResponse(
      { error: "This booking was cancelled or refunded — review request not sent." },
      400,
      origin,
    );
  }
  if (flags.testBooking) {
    return jsonResponse(
      { error: "Test bookings do not receive a Google review request." },
      400,
      origin,
    );
  }
  if (flags.optedOut) {
    return jsonResponse(
      { error: "This customer has opted out — review request not sent." },
      400,
      origin,
    );
  }

  // Asked not to get review requests (a stop link, STOP, "No thanks" when booking, your own
  // do-not-send list) or said they have already left a review. A resend does not override this.
  let blocked: boolean;
  // Read once for this request: used for the check here and for the note after sending.
  let guards: LegacyReviewGuards;
  try {
    guards = await legacyReviewGuards(env);
    blocked = await reviewRequestsBlockedForCustomer(env, flags.email || job.customerEmail, job.customerMobile, guards);
  } catch {
    const onPreview = !(env as { REVIEW_SEQUENCES?: unknown }).REVIEW_SEQUENCES;
    return jsonResponse(
      {
        error: onPreview
          ? "The do-not-send list cannot be checked from the preview server, so nothing was sent. Send it from the live dashboard."
          : "The do-not-send list could not be checked just now, so nothing was sent. Please try again in a minute.",
      },
      503,
      origin,
    );
  }
  if (blocked) {
    return jsonResponse(
      {
        error:
          "This customer asked not to get review requests, said they have already left a review, or is on your do-not-send list. Review request not sent.",
      },
      400,
      origin,
    );
  }
  // Completed while the staged review sequence was on: that sequence sends this journey's
  // requests. From here an email only goes as a deliberate extra copy.
  if (job.reviewSequenceAt?.trim() && !forceResend) {
    return jsonResponse(
      {
        ok: false,
        sequenceOwned: true,
        error:
          "This journey's review requests are sent by the Google reviews sequence, so nothing was sent from here. See Google reviews in the dashboard for what has gone and what is waiting.",
        reviewRequest: buildReviewRequestSummary(job),
      },
      409,
      origin,
    );
  }

  if (reviewSendGuard(job) === "claimed_needs_review" && !forceResend) {
    return jsonResponse(
      {
        ok: false,
        claimedNeedsReview: true,
        error:
          "An earlier review email attempt for this journey may already have been sent. Check before sending again. Use Resend Email Review Request only if you intentionally want another copy.",
        reviewRequest: buildReviewRequestSummary(job),
      },
      409,
      origin,
    );
  }

  if (job.reviewRequestSentAt?.trim() && !forceResend) {
    return jsonResponse(
      {
        ok: false,
        alreadySent: true,
        error:
          "A Google review email was already sent for this journey. Use Resend Email Review Request if you intentionally want another email copy.",
        reviewRequest: buildReviewRequestSummary(job),
      },
      409,
      origin,
    );
  }

  const settings = (await getBookingSettings(env.TRACKING_STORE, "mirror")).postJourneyRequests;
  const reviewUrl = reviewUrlFromSettings(settings, env.GOOGLE_REVIEW_URL);
  if (!reviewUrl) {
    return jsonResponse({ error: "GOOGLE_REVIEW_URL is not configured." }, 503, origin);
  }

  let current = ensureReviewRequestScheduled(job, postJourneyDelayMs(settings));

  const recipient = await resolveReviewRequestRecipient(env.TRACKING_STORE, current);
  if (!recipient) {
    current.reviewRequestFailedAt = new Date().toISOString();
    current.reviewRequestLastError =
      "Customer email is missing on tracking job and paid booking";
    // Keep reviewRequestDueAt — auto schedule remains until a successful send.
    await saveTrackingJob(env.TRACKING_STORE, current);
    return jsonResponse(
      {
        ok: false,
        error: current.reviewRequestLastError,
        reviewRequest: buildReviewRequestSummary(current),
      },
      502,
      origin,
    );
  }

  current = recipient.job;
  const previousSentAt = forceResend ? job.reviewRequestSentAt : undefined;
  current.reviewRequestClaimedAt = new Date().toISOString();
  await saveTrackingJob(env.TRACKING_STORE, current);
  const sendResult = await sendReviewRequestEmail(
    env,
    current,
    reviewUrl,
    recipient,
    reviewRequestIdempotencyKey(current.token, previousSentAt),
  );
  if (!sendResult.sent && sendResult.outcomeUnknown) {
    // Email Centre: outcome not known yet. Keep the claim (no automatic second copy).
    current.reviewRequestLastError = sendResult.error;
    await saveTrackingJob(env.TRACKING_STORE, current);
    return jsonResponse(
      {
        ok: false,
        claimedNeedsReview: true,
        error: `The review email was handed to the Email Centre but its outcome is not confirmed yet (${sendResult.error}). Check the Email Centre before sending again.`,
        reviewRequest: buildReviewRequestSummary(current),
      },
      202,
      origin,
    );
  }
  if (!sendResult.sent) {
    current.reviewRequestFailedAt = new Date().toISOString();
    current.reviewRequestLastError = sendResult.error;
    delete current.reviewRequestClaimedAt;
    // Keep journey completed and reviewRequestDueAt — only review status changes.
    await saveTrackingJob(env.TRACKING_STORE, current);
    return jsonResponse(
      {
        ok: false,
        error: sendResult.error || "Failed to send review request email via Resend",
        provider: sendResult.provider ?? "resend",
        reviewRequest: buildReviewRequestSummary(current),
      },
      502,
      origin,
    );
  }

  current.reviewRequestSentAt = new Date().toISOString();
  current.reviewRequestOwnerBccSent = sendResult.ownerBccSent === true;
  delete current.reviewRequestClaimedAt;
  delete current.reviewRequestFailedAt;
  delete current.reviewRequestLastError;
  await saveTrackingJob(env.TRACKING_STORE, current);
  // Counts towards the customer's review cooldown once the sequence has ever been used. Never throws.
  await noteManualReviewRequest(env, current, recipient.email, guards);

  return jsonResponse(
    {
      ok: true,
      resent: forceResend,
      provider: "resend",
      ...(sendResult.resendId ? { resendId: sendResult.resendId } : {}),
      customerEmail: sendResult.customerEmail ?? current.customerEmail,
      customerEmailSent: true,
      ownerBccSent: sendResult.ownerBccSent === true,
      emailSource: recipient.source,
      reviewRequest: buildReviewRequestSummary(current),
    },
    200,
    origin,
  );
}
