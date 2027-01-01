/**
 * Journey lifecycle + short-lived GPS session tokens + owner evidence pack (JSON).
 * Reuses TRACKING_STORE jobs — no separate booking database.
 */

import { driverMayAct, driverPayments, unconfirmedUpdates } from "./journey-authority-records";
import { sendDriverArrivedWhatsApp, sendDriverOnTheWayWhatsApp, sendTipRequestWhatsApp } from "./whatsapp-templates";
import {
  buildDriverStatusBrandedEmail,
  DRIVER_ARRIVED_EMAIL_TYPE,
  DRIVER_ON_THE_WAY_EMAIL_TYPE,
} from "../shared/journey-emails-branded";
import { DRIVER_STATUS_RELEVANCE, journeyEmailLive, sendJourneyEmailViaCentre } from "./journey-email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { airportPickupContext, airportPickupReminderInput, arrivalsMeetingPlace } from "./airport-pickup-reminder-handlers";
import { parseCustomerTipped, type TipCompletionPayload } from "../shared/journey-tip";
import {
  defaultPostJourneyRequestSettings,
  postJourneyDelayMs,
  tipRequestShouldSend,
} from "../shared/post-journey-requests";
import {
  applyJourneyAction,
  allowedJourneyActions,
  buildPublicTrackUrl,
  customerJourneyLabel,
  driverNamesMatch,
  ensureReviewRequestScheduled,
  formatLondonDateTime,
  isAirportPickupJob,
  jobAssignmentStatus,
  journeyStatusOf,
  TRACKING_SESSION_TTL_SECONDS,
  type DriverLocationPoint,
  type JourneyAction,
  type TrackingJobRecord,
} from "../shared/tracking";
import {
  buildDriverArrivedPickupEmail,
  buildDriverOnTheWayEmail,
  customerFirstName,
} from "../shared/booking-notifications";
import { corsHeaders } from "../shared/google-places";
import { legPickupAirportAccessOption } from "../shared/meet-greet";
import { oweDriverPayOnCompletion, mutateDriverPayFields } from "../shared/driver-pay-ledger";
import { getBookingSettings } from "./booking-settings-store";
import { syncDurableDriverPayFromTracking } from "./driver-pay-sync";
import { authorizeDriverJobAction, sequentialDriverJourneyActions } from "../shared/driver-portal-access";
import { tapWifiCollectedStepEnabled } from "../shared/tap-wifi";
import { readTapWifiOwnerSettings, scheduleTapWifiInvite } from "./tap-wifi-invite";
import { reviewSequenceEngineOn, startReviewSequenceForJob } from "./review-sequence";

/** Customer collected for an assigned driver: only when the guest Wi-Fi invitation covers this job. */
async function tapWifiCollectedStepEnabledForJob(env: Env, record: TrackingJobRecord): Promise<boolean> {
  try {
    return tapWifiCollectedStepEnabled(await readTapWifiOwnerSettings(env.TRACKING_STORE), record);
  } catch {
    return false;
  }
}
import {
  ownerAuthorized,
  type DriverSession,
} from "./driver-auth";
import {
  buildArrivedPickupWhatsAppMessage,
  buildDriverOnTheWayWhatsAppMessage,
  isAirportPickupLabel,
  resolveManualWhatsAppVoice,
} from "../shared/arrival-whatsapp";
import { resolveAuthorizedSession } from "./driver-portal-session";
import { attachTipDecision, tipPayloadForCompletedJob } from "./journey-tip-handlers";
import {
  createTrackingSession,
  createTrackingJobFromBooking,
  findTrackingJobsByPaymentReference,
  getDriverLocationHistory,
  getTrackingJob,
  gpsHistoryTtlSeconds,
  isTrackingJobCancelled,
  saveTrackingJob,
  TRACKING_JOB_TTL_SECONDS,
  trackingStoreConfigured,
} from "./tracking-store";
import { getPaidBookingRecord, paidBookingStoreConfigured, savePaidBookingRecord } from "./paid-booking-store";
import { resolveDublinArrivalTerminalForJob } from "./dublin-terminal-resolve";
import { belfastTerminalAccessAlwaysIncluded } from "./belfast-collection";
import { companyVoiceCollectionAccessOption } from "../shared/company-voice-journey";
import type { PaidBookingDetails } from "../shared/booking-notifications";
import { buildReviewRequestSummary } from "./review-request-handlers";
import {
  trySendBrandedCustomerEmail,
  type WorkerEmailEnv,
} from "./worker-email";

type Env = {
  TRACKING_STORE?: KVNamespace;
  DRIVER_ACCESS_KEY?: string;
  OWNER_ACCESS_KEY?: string;
  DRIVER_NAME?: string;
  DRIVER_ROSTER?: string;
  /** Optional override for GPS audit retention (seconds). */
  TRACKING_GPS_HISTORY_TTL_SECONDS?: string;
  /** Minutes after journey completion before the Google review email (default 120). */
  REVIEW_REQUEST_DELAY_MINUTES?: string;
  /** WhatsApp Business API — not configured in this Worker yet (wa.me links do not count). */
  WHATSAPP_BUSINESS_API_TOKEN?: string;
  WHATSAPP_BUSINESS_PHONE_ID?: string;
  /** SMS provider — not configured in this Worker yet. */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM_NUMBER?: string;
  AERODATABOX_RAPIDAPI_KEY?: string;
} & WorkerEmailEnv;

const BUSINESS_NAME = "My Airport Taxi NI";

export type ArrivalChannelReport = {
  whatsappAutomatic: "AVAILABLE" | "NOT CONFIGURED";
  smsAutomatic: "AVAILABLE" | "NOT CONFIGURED";
  emailFallback: "AVAILABLE" | "NOT AVAILABLE";
};

export function arrivalChannelReport(env: Env): ArrivalChannelReport {
  const whatsapp =
    Boolean(env.WHATSAPP_BUSINESS_API_TOKEN?.trim()) &&
    Boolean(env.WHATSAPP_BUSINESS_PHONE_ID?.trim());
  const sms =
    Boolean(env.TWILIO_ACCOUNT_SID?.trim()) &&
    Boolean(env.TWILIO_AUTH_TOKEN?.trim()) &&
    Boolean(env.TWILIO_FROM_NUMBER?.trim());
  const email = Boolean(env.RESEND_API_KEY?.trim());
  return {
    whatsappAutomatic: whatsapp ? "AVAILABLE" : "NOT CONFIGURED",
    smsAutomatic: sms ? "AVAILABLE" : "NOT CONFIGURED",
    emailFallback: email ? "AVAILABLE" : "NOT AVAILABLE",
  };
}

/**
 * Idempotent customer arrival notification.
 * Prefer WhatsApp Business API → SMS → Resend email. wa.me links are not automatic.
 */
export async function sendArrivalNotificationIfNeeded(
  env: Env,
  job: TrackingJobRecord,
  options?: { forceRetry?: boolean },
): Promise<TrackingJobRecord> {
  if (job.arrivalNotificationStatus === "sent" && !options?.forceRetry) {
    return job;
  }

  const channels = arrivalChannelReport(env);
  const next: TrackingJobRecord = { ...job };
  // Owner, 25 Dec 2026: where a Belfast pickup booked with the free option is collected.
  const terminalAccessAlwaysIncluded = await belfastTerminalAccessAlwaysIncluded(env.TRACKING_STORE);

  // WhatsApp "driver has arrived" — at airports with where to go + map (approved template only).
  {
    const paid =
      job.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
        ? await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference)
        : null;
    const pickup = airportPickupContext(airportPickupReminderInput(job, paid, terminalAccessAlwaysIncluded));
    // Free Long Stay pick-ups: on hold (owner, Oct 2026) until the free pick-up maps are agreed.
    // pickup.access is what the booking stores, so the hold is unchanged by where it is collected.
    if (pickup?.access !== "free") await sendDriverArrivedWhatsApp(env, {
      jobKey: job.token,
      customerName: job.customerName || paid?.customerName,
      mobile: job.customerMobile || paid?.mobileNumber,
      // Met inside Arrivals (Meet & Greet, Dublin): no map button — plain "arrived" template.
      pickupLabel: pickup?.meetInArrivals ? arrivalsMeetingPlace(pickup) : job.pickupLabel,
      airport:
        pickup && !pickup.meetInArrivals
          ? { airportName: pickup.airportName, directions: pickup.directions, linkPath: pickup.linkPath }
          : null,
    });
  }

  // No fake WhatsApp/SMS automation — only real configured providers.
  if (channels.whatsappAutomatic === "AVAILABLE") {
    // Reserved for future WhatsApp Business API integration.
  }
  if (channels.smsAutomatic === "AVAILABLE") {
    // Reserved for future SMS provider integration.
  }

  if (channels.emailFallback !== "AVAILABLE") {
    next.arrivalNotificationStatus = "not_configured";
    next.arrivalNotificationError =
      "WhatsApp Business API and SMS are not configured; Resend email is also unavailable.";
    return next;
  }

  const paidBooking =
    job.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
      ? await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference)
      : null;
  const emailAddress = job.customerEmail?.trim() || paidBooking?.customerEmail;

  if (!emailAddress?.trim()) {
    next.arrivalNotificationStatus = "failed";
    next.arrivalNotificationError = "No customer email on file for arrival notification";
    return next;
  }

  const arrivedDetails = {
    trackUrl: buildPublicTrackUrl(job.token),
    customerName: job.customerName || customerFirstName(emailAddress),
    bookedPickupTime: job.tripTime,
    pickupLabel: job.pickupLabel,
    isAirportPickup: isAirportPickupJob(job),
    airportCode: job.airportCode ?? paidBooking?.airportCode,
    airportAccessOption:
      legPickupAirportAccessOption(paidBooking, job.journeyLeg, job.airportCode ?? paidBooking?.airportCode) ??
      paidBooking?.airportAccessOption,
    expressDropOffSelected: paidBooking?.expressDropOffSelected,
    expressDropOffAirport: paidBooking?.expressDropOffAirport,
    expressDropOffFee: paidBooking?.expressDropOffFee,
    dublinArrivalTerminal: await resolveDublinArrivalTerminalForJob(job, env),
  };
  const email = buildDriverArrivedPickupEmail(
    // The email template takes the pickup option, not the owner's switch: a free Belfast pickup
    // collected from the paid area is handed over as Terminal Access. Switch off: as stored.
    { ...arrivedDetails, airportAccessOption: companyVoiceCollectionAccessOption({ ...arrivedDetails, terminalAccessAlwaysIncluded }) },
    BUSINESS_NAME,
  );
  const result = await sendDriverStatusEmail(env, job, "arrived", emailAddress.trim(), email);

  if (result.sent) {
    next.arrivalNotificationStatus = "sent";
    next.arrivalNotificationSentAt = new Date().toISOString();
    next.arrivalNotificationProvider = "email";
    delete next.arrivalNotificationError;
  } else if (result.held) {
    // Handed to the Email Centre and awaiting delivery: shown as queued, never as sent.
    next.arrivalNotificationStatus = "queued";
    next.arrivalNotificationError = result.error;
  } else {
    next.arrivalNotificationStatus = "failed";
    next.arrivalNotificationError = result.error || "Arrival notification email failed";
  }

  return next;
}

/**
 * Email migration stage 4: the branded "on the way" / "arrived" email through the Email Centre once
 * its type is live; otherwise the existing sender. A held Email Centre send is never reported as
 * sent: it is recorded as "queued" (awaiting delivery) and goes once, within 30 minutes, only while
 * the journey is still at that stage. A repeat tap reuses the same send key, so it never sends a
 * second copy, and shows "sent" once the Email Centre reports it delivered to the provider.
 */
async function sendDriverStatusEmail(
  env: Env,
  job: TrackingJobRecord,
  kind: "on_the_way" | "arrived",
  to: string,
  email: { subject: string; text: string; html: string },
): Promise<{ sent: boolean; held?: boolean; error?: string }> {
  const type = kind === "arrived" ? DRIVER_ARRIVED_EMAIL_TYPE : DRIVER_ON_THE_WAY_EMAIL_TYPE;
  if (!journeyEmailLive(env, type, to)) {
    return trySendBrandedCustomerEmail(env, {
      to,
      toName: job.customerName,
      subject: email.subject,
      body: email.text,
      htmlBody: email.html,
    });
  }
  const stage = kind === "arrived" ? job.arrivedPickupAt : job.trackingStartedAt;
  return sendJourneyEmailViaCentre(env, emailCentreDeps(env), {
    type,
    sendKey: `driver-${kind}-${job.token}-${(stage ?? "").replace(/[^0-9]/g, "").slice(0, 14)}`,
    to,
    ...(job.customerName ? { toName: job.customerName } : {}),
    ...(job.paymentReference ? { ref: job.paymentReference } : {}),
    email: buildDriverStatusBrandedEmail(email, kind),
    notAfter: new Date(Date.now() + 30 * 60_000).toISOString(),
    relevance: { kind: DRIVER_STATUS_RELEVANCE, ref: `${job.token}|${kind}${job.assignmentVersion ? `|${job.assignmentVersion}` : ""}` },
  });
}

/**
 * Idempotent customer "Driver on the way" notification.
 * Company-voice email only — never owner/assigned-driver identity or vehicle details.
 * WhatsApp live location is optional (“may share”) and uses the same company-voice builder.
 */
export async function sendOnTheWayNotificationIfNeeded(
  env: Env,
  job: TrackingJobRecord,
  options?: { forceRetry?: boolean },
): Promise<TrackingJobRecord> {
  if (job.onTheWayNotificationStatus === "sent" && !options?.forceRetry) {
    return job;
  }

  const channels = arrivalChannelReport(env);
  const next: TrackingJobRecord = { ...job };

  // WhatsApp "driver on the way" (approved template only; independent of the email below). The driver's
  // personal WhatsApp from their own phone is in addition to this and to the email.
  await sendDriverOnTheWayWhatsApp(env, {
    jobKey: job.token,
    customerName: job.customerName,
    mobile: job.customerMobile,
    pickupLabel: job.pickupLabel,
    tripTime: job.tripTime,
  });

  if (channels.emailFallback !== "AVAILABLE") {
    next.onTheWayNotificationStatus = "not_configured";
    next.onTheWayNotificationError =
      "Resend email is unavailable for Driver on the way notification.";
    return next;
  }

  const paidBooking =
    job.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
      ? await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference)
      : null;
  const emailAddress = job.customerEmail?.trim() || paidBooking?.customerEmail;

  if (!emailAddress?.trim()) {
    next.onTheWayNotificationStatus = "failed";
    next.onTheWayNotificationError = "No customer email on file for on-the-way notification";
    return next;
  }

  const email = buildDriverOnTheWayEmail(
    {
      trackUrl: buildPublicTrackUrl(job.token),
      customerName: job.customerName || customerFirstName(emailAddress),
      bookedPickupTime: job.tripTime,
      pickupLabel: job.pickupLabel,
      isAirportPickup: isAirportPickupJob(job),
      airportCode: job.airportCode ?? paidBooking?.airportCode,
      airportAccessOption:
        legPickupAirportAccessOption(paidBooking, job.journeyLeg, job.airportCode ?? paidBooking?.airportCode) ??
        paidBooking?.airportAccessOption,
    },
    BUSINESS_NAME,
  );
  const result = await sendDriverStatusEmail(env, job, "on_the_way", emailAddress.trim(), email);

  if (result.sent) {
    next.onTheWayNotificationStatus = "sent";
    next.onTheWayNotificationSentAt = new Date().toISOString();
    next.onTheWayNotificationProvider = "email";
    delete next.onTheWayNotificationError;
  } else if (result.held) {
    // Handed to the Email Centre and awaiting delivery: shown as queued, never as sent.
    next.onTheWayNotificationStatus = "queued";
    next.onTheWayNotificationError = result.error;
  } else {
    next.onTheWayNotificationStatus = "failed";
    next.onTheWayNotificationError = result.error || "On-the-way notification email failed";
  }

  return next;
}

/**
 * First name used in the personal "Driver on the way" WhatsApp. A driver uses their own name. The
 * owner uses their own name only on their own jobs: when another driver is assigned, the owner is
 * not that driver, so no personal name is used and the company wording is sent instead.
 */
export function onTheWayDriverFirstName(
  job: Pick<TrackingJobRecord, "assignedDriverName" | "assignmentStatus">,
  session: { role: string; driverName?: string },
): string | undefined {
  const own = (session.driverName ?? "").trim().split(/\s+/)[0] || undefined;
  if (session.role !== "owner") return own;
  const assigned = job.assignedDriverName?.trim();
  const status = jobAssignmentStatus(job);
  if (assigned && (status === "pending" || status === "accepted") && !driverNamesMatch(assigned, session.driverName)) {
    return undefined;
  }
  return own;
}

/**
 * Manual WhatsApp text for the phone. Voice comes from the authenticated
 * session only — request fields are not read.
 */
async function manualCustomerWhatsAppMessage(
  env: Env,
  job: TrackingJobRecord,
  action: JourneyAction,
  session: DriverSession,
): Promise<string | undefined> {
  if (!session.authorized) return undefined;
  if (action !== "start_tracking" && action !== "arrived_pickup") return undefined;
  // Driver on the way: the owner-driver and any assigned driver both get a personal message with
  // their own first name to send from their own WhatsApp (optional live location afterwards).
  if (action === "start_tracking") {
    return buildDriverOnTheWayWhatsAppMessage({
      customerName: job.customerName,
      bookedPickupTime: job.tripTime,
      driverFirstName: onTheWayDriverFirstName(job, session),
    });
  }
  // Arrived: assigned drivers never open WhatsApp; the customer is emailed instead.
  if (session.role !== "owner") return undefined;

  const paidBooking =
    job.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
      ? await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference)
      : null;
  const voice = resolveManualWhatsAppVoice({
    role: session.role,
    profileKey: session.profileKey,
  });
  const airportCode = job.airportCode ?? paidBooking?.airportCode ?? null;

  return buildArrivedPickupWhatsAppMessage({
    customerName: job.customerName,
    isAirportPickup: isAirportPickupJob(job) || isAirportPickupLabel(job.pickupLabel || ""),
    pickupLabel: job.pickupLabel,
    airportCode,
    airportAccessOption:
        legPickupAirportAccessOption(paidBooking, job.journeyLeg, job.airportCode ?? paidBooking?.airportCode) ??
        paidBooking?.airportAccessOption,
    expressDropOffSelected: paidBooking?.expressDropOffSelected,
    expressDropOffAirport: paidBooking?.expressDropOffAirport,
    expressDropOffFee: paidBooking?.expressDropOffFee,
    dublinArrivalTerminal: await resolveDublinArrivalTerminalForJob(job, env),
    terminalAccessAlwaysIncluded: await belfastTerminalAccessAlwaysIncluded(env.TRACKING_STORE),
    authenticatedRole: voice,
  });
}

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

const JOURNEY_ACTIONS = new Set<JourneyAction>([
  "start_tracking",
  "arrived_pickup",
  "start_journey",
  "arrived_destination",
  "complete_journey",
  "stop_tracking",
]);

function parseJourneyAction(value: unknown): JourneyAction | null {
  const action = String(value ?? "").trim() as JourneyAction;
  return JOURNEY_ACTIONS.has(action) ? action : null;
}

export async function handleJourneyTransitionRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const session = await resolveAuthorizedSession(request, env);
  if (!session.authorized) {
    return jsonResponse({ error: "Unauthorized" }, 401, origin);
  }

  const token = String(body.token ?? "").trim();
  const action = parseJourneyAction(body.action);
  if (!token || !action) {
    return jsonResponse({ error: "Missing token or valid action" }, 400, origin);
  }

  const record = await getTrackingJob(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }

  const operateError = authorizeDriverJobAction(session, record, body, "operate");
  if (operateError) {
    return jsonResponse({ error: operateError }, 409, origin);
  }
  const stopped = await driverMayAct(env as never, session.role, record, (job) => authorizeDriverJobAction(session, job, body, "operate"), { action, driverName: session.role === "driver" ? session.driverName : undefined });
  if (stopped) return jsonResponse({ error: stopped.error }, stopped.status, origin);

  const currentStatus = journeyStatusOf(record);
  const driverMayRepeat =
    (action === "arrived_pickup" && currentStatus === "arrived_pickup") ||
    (action === "start_tracking" &&
      (currentStatus === "tracking" || (currentStatus === "idle" && Boolean(record.sharingActive))));
  const customerCollectedStep =
    session.role === "driver" && action === "start_journey"
      ? await tapWifiCollectedStepEnabledForJob(env, record)
      : false;
  if (
    session.role === "driver" &&
    !sequentialDriverJourneyActions(currentStatus, { customerCollectedStep }).includes(action) &&
    !driverMayRepeat &&
    !(action === "stop_tracking" && record.sharingActive)
  ) {
    return jsonResponse({ error: "That update is not available for this journey yet" }, 409, origin);
  }

  const forceRetryArrival = Boolean(body.retryArrivalNotification);
  const forceRetryOnTheWay = Boolean(body.retryOnTheWayNotification);
  const alreadyArrived =
    action === "arrived_pickup" && journeyStatusOf(record) === "arrived_pickup";
  const alreadyOnTheWay =
    action === "start_tracking" &&
    (journeyStatusOf(record) === "tracking" ||
      (journeyStatusOf(record) === "idle" && Boolean(record.sharingActive)));

  // Idempotent Arrived at Pickup: keep original timestamp; optionally retry notification only.
  if (alreadyArrived) {
    let next = record;
    if (forceRetryArrival || record.arrivalNotificationStatus !== "sent") {
      next = await sendArrivalNotificationIfNeeded(env, record, {
        forceRetry: forceRetryArrival,
      });
      await saveTrackingJob(env.TRACKING_STORE, next);
    }
    const channels = arrivalChannelReport(env);
    const customerWhatsAppMessage = await manualCustomerWhatsAppMessage(env, next, action, session);
    return jsonResponse(
      {
        ok: true,
        token: next.token,
        journeyStatus: journeyStatusOf(next),
        journeyStatusLabel: customerJourneyLabel(next),
        allowedActions: allowedJourneyActions(journeyStatusOf(next)),
        sharingActive: next.sharingActive,
        trackUrl: buildPublicTrackUrl(next.token),
        trackingStartedAt: next.trackingStartedAt,
        arrivedPickupAt: next.arrivedPickupAt,
        journeyStartedAt: next.journeyStartedAt,
        arrivedDestinationAt: next.arrivedDestinationAt,
        journeyCompletedAt: next.journeyCompletedAt,
        trackingStoppedAt: next.trackingStoppedAt,
        arrivalNotificationStatus: next.arrivalNotificationStatus,
        arrivalNotificationSentAt: next.arrivalNotificationSentAt,
        arrivalNotificationProvider: next.arrivalNotificationProvider,
        arrivalNotificationError: next.arrivalNotificationError,
        onTheWayNotificationStatus: next.onTheWayNotificationStatus,
        onTheWayNotificationSentAt: next.onTheWayNotificationSentAt,
        onTheWayNotificationProvider: next.onTheWayNotificationProvider,
        onTheWayNotificationError: next.onTheWayNotificationError,
        arrivalChannels: channels,
        reviewRequest: buildReviewRequestSummary(next),
        idempotent: true,
        ...(customerWhatsAppMessage ? { customerWhatsAppMessage } : {}),
      },
      200,
      origin,
    );
  }

  // Idempotent Driver on the way: keep status; optionally retry email; re-issue GPS session.
  if (alreadyOnTheWay) {
    let next = record;
    if (!next.trackingStartedAt) {
      next = { ...next, trackingStartedAt: new Date().toISOString() };
      await saveTrackingJob(env.TRACKING_STORE, next);
    }
    if (forceRetryOnTheWay || record.onTheWayNotificationStatus !== "sent") {
      next = await sendOnTheWayNotificationIfNeeded(env, next, {
        forceRetry: forceRetryOnTheWay,
      });
      await saveTrackingJob(env.TRACKING_STORE, next);
    }
    let trackingSession: { sessionToken: string; expiresAt: string } | undefined;
    if (next.sharingActive) {
      const created = await createTrackingSession(env.TRACKING_STORE, {
        jobToken: next.token,
        createdByRole: session.authorized && session.role === "owner" ? "owner" : "driver",
        driverName:
          session.authorized && session.role === "driver"
            ? session.driverName
            : next.activeDriverName,
      });
      trackingSession = {
        sessionToken: created.sessionToken,
        expiresAt: created.expiresAt,
      };
    }
    const channels = arrivalChannelReport(env);
    const customerWhatsAppMessage = await manualCustomerWhatsAppMessage(env, next, action, session);
    return jsonResponse(
      {
        ok: true,
        token: next.token,
        journeyStatus: journeyStatusOf(next),
        journeyStatusLabel: customerJourneyLabel(next),
        allowedActions: allowedJourneyActions(journeyStatusOf(next)),
        sharingActive: next.sharingActive,
        trackUrl: buildPublicTrackUrl(next.token),
        trackingStartedAt: next.trackingStartedAt,
        arrivedPickupAt: next.arrivedPickupAt,
        journeyStartedAt: next.journeyStartedAt,
        arrivedDestinationAt: next.arrivedDestinationAt,
        journeyCompletedAt: next.journeyCompletedAt,
        trackingStoppedAt: next.trackingStoppedAt,
        arrivalNotificationStatus: next.arrivalNotificationStatus,
        arrivalNotificationSentAt: next.arrivalNotificationSentAt,
        arrivalNotificationProvider: next.arrivalNotificationProvider,
        arrivalNotificationError: next.arrivalNotificationError,
        onTheWayNotificationStatus: next.onTheWayNotificationStatus,
        onTheWayNotificationSentAt: next.onTheWayNotificationSentAt,
        onTheWayNotificationProvider: next.onTheWayNotificationProvider,
        onTheWayNotificationError: next.onTheWayNotificationError,
        arrivalChannels: channels,
        reviewRequest: buildReviewRequestSummary(next),
        idempotent: true,
        ...(trackingSession ? { trackingSession } : {}),
        ...(customerWhatsAppMessage ? { customerWhatsAppMessage } : {}),
      },
      200,
      origin,
    );
  }

  // Repeating Complete job must not mint another tip link or open WhatsApp again.
  if (action === "complete_journey" && journeyStatusOf(record) === "completed") {
    const owed = oweDriverPayOnCompletion(record, {
      nowIso: new Date().toISOString(),
      cancelled: isTrackingJobCancelled(record),
    });
    if (owed.changed) {
      mutateDriverPayFields(record, owed.job);
      await saveTrackingJob(env.TRACKING_STORE, record);
    }
    await syncDurableDriverPayFromTracking(env.TRACKING_STORE, record, env);
    const tip = await tipPayloadForCompletedJob(record);
    return jsonResponse(
      {
        ok: true,
        token: record.token,
        journeyStatus: journeyStatusOf(record),
        journeyStatusLabel: customerJourneyLabel(record),
        allowedActions: allowedJourneyActions(journeyStatusOf(record)),
        sharingActive: record.sharingActive,
        trackUrl: buildPublicTrackUrl(record.token),
        trackingStartedAt: record.trackingStartedAt,
        arrivedPickupAt: record.arrivedPickupAt,
        journeyStartedAt: record.journeyStartedAt,
        arrivedDestinationAt: record.arrivedDestinationAt,
        journeyCompletedAt: record.journeyCompletedAt,
        trackingStoppedAt: record.trackingStoppedAt,
        reviewRequest: buildReviewRequestSummary(record),
        idempotent: true,
        ...(tip ? { tip } : {}),
      },
      200,
      origin,
    );
  }

  const applied = applyJourneyAction(record, action);
  if (!applied.ok) {
    return jsonResponse({ error: applied.error }, 409, origin);
  }

  let next = applied.job;
  if (session.authorized && session.role === "driver") {
    // No live location tracking for assigned drivers: status updates only.
    next.sharingActive = false;
  }
  if (session.authorized && session.role === "driver" && session.driverName && next.sharingActive) {
    next.activeDriverName = session.driverName;
  } else if (session.authorized && session.role === "owner" && next.sharingActive) {
    next.activeDriverName = next.activeDriverName ?? "Owner";
  }

  let tipPayload: TipCompletionPayload | null = null;
  let reviewSequenceOn = false;
  if (action === "complete_journey") {
    const postJourney = env.TRACKING_STORE
      ? (await getBookingSettings(env.TRACKING_STORE)).postJourneyRequests
      : defaultPostJourneyRequestSettings();
    const customerTipped = parseCustomerTipped(body.customerTipped);
    if (customerTipped !== undefined) {
      const attached = await attachTipDecision(env, next, customerTipped);
      if (!attached.ok) {
        return jsonResponse({ error: attached.error }, 503, origin);
      }
      next = attached.job;
      tipPayload = attached.tip;
      // Not tipped in person: send the optional tip link from the business WhatsApp
      // (approved template only). When it goes, the driver's phone needn't send it too.
      // The owner switch only stops that message. The tip record and tip page stay as they are.
      if (attached.tip.openWhatsApp && next.tipDecision === "no" && next.tipToken) {
        if (tipRequestShouldSend(postJourney, next.tipDecision)) {
          const sent = await sendTipRequestWhatsApp(env, {
            jobKey: next.token,
            customerName: next.customerName,
            mobile: next.customerMobile,
            tipToken: next.tipToken,
          });
          if (sent.sent) tipPayload = { ...attached.tip, openWhatsApp: false };
        } else {
          tipPayload = { ...attached.tip, openWhatsApp: false };
        }
      }
    }
    // Staged Google review sequence (owner switch, off by default). When it is on it owns this
    // journey's review requests, so today's single request is not scheduled for it as well.
    reviewSequenceOn = await reviewSequenceEngineOn(env);
    if (reviewSequenceOn) {
      next = { ...next, reviewSequenceAt: next.reviewSequenceAt ?? (next.journeyCompletedAt?.trim() || new Date().toISOString()) };
    } else if (postJourney.googleReviewRequestsEnabled) {
      next = ensureReviewRequestScheduled(next, postJourneyDelayMs(postJourney));
    }
    const owed = oweDriverPayOnCompletion(next, {
      nowIso: next.journeyCompletedAt?.trim() || new Date().toISOString(),
      cancelled: isTrackingJobCancelled(next),
    });
    if (owed.changed) {
      next = { ...next, ...owed.job };
      mutateDriverPayFields(next, owed.job);
    }
    const paymentReference = next.paymentReference?.trim();
    const completedAt = next.journeyCompletedAt?.trim() || new Date().toISOString();
    if (paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)) {
      const paid = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
      if (paid) {
        const isReturnLeg = next.journeyLeg === "return";
        await savePaidBookingRecord(env.TRACKING_STORE, {
          ...paid,
          ...(isReturnLeg
            ? { returnCompletedAt: paid.returnCompletedAt || completedAt }
            : { outboundCompletedAt: paid.outboundCompletedAt || completedAt }),
        });
      }
    }
  }

  if (action === "arrived_pickup") {
    next = await sendArrivalNotificationIfNeeded(env, next, { forceRetry: forceRetryArrival });
  }

  if (action === "start_tracking") {
    next = await sendOnTheWayNotificationIfNeeded(env, next, {
      forceRetry: forceRetryOnTheWay,
    });
  }

  await saveTrackingJob(env.TRACKING_STORE, next);
  if (action === "complete_journey") {
    await syncDurableDriverPayFromTracking(env.TRACKING_STORE, next, env);
    // Completion is saved. Start the booking's review sequence if this was its final journey.
    // Never throws and never changes this response.
    if (reviewSequenceOn) await startReviewSequenceForJob(env, next);
  }
  if (action === "start_journey" && journeyStatusOf(next) === "en_route") {
    // Customer collected is saved. Queue the guest Wi-Fi invitation (off unless the owner switched it
    // on; eligible driver only). Never throws and never changes this response.
    await scheduleTapWifiInvite(env, next);
  }

  let trackingSession: { sessionToken: string; expiresAt: string } | undefined;
  if (next.sharingActive) {
    const created = await createTrackingSession(env.TRACKING_STORE, {
      jobToken: next.token,
      createdByRole: session.authorized && session.role === "owner" ? "owner" : "driver",
      driverName:
        session.authorized && session.role === "driver"
          ? session.driverName
          : next.activeDriverName,
    });
    trackingSession = {
      sessionToken: created.sessionToken,
      expiresAt: created.expiresAt,
    };
  }

  const channels = arrivalChannelReport(env);
  const customerWhatsAppMessage = await manualCustomerWhatsAppMessage(env, next, action, session);

  return jsonResponse(
    {
      ok: true,
      token: next.token,
      journeyStatus: journeyStatusOf(next),
      journeyStatusLabel: customerJourneyLabel(next),
      allowedActions: allowedJourneyActions(journeyStatusOf(next)),
      sharingActive: next.sharingActive,
      trackUrl: buildPublicTrackUrl(next.token),
      trackingStartedAt: next.trackingStartedAt,
      arrivedPickupAt: next.arrivedPickupAt,
      journeyStartedAt: next.journeyStartedAt,
      arrivedDestinationAt: next.arrivedDestinationAt,
      journeyCompletedAt: next.journeyCompletedAt,
      trackingStoppedAt: next.trackingStoppedAt,
      arrivalNotificationStatus: next.arrivalNotificationStatus,
      arrivalNotificationSentAt: next.arrivalNotificationSentAt,
      arrivalNotificationProvider: next.arrivalNotificationProvider,
      arrivalNotificationError: next.arrivalNotificationError,
      onTheWayNotificationStatus: next.onTheWayNotificationStatus,
      onTheWayNotificationSentAt: next.onTheWayNotificationSentAt,
      onTheWayNotificationProvider: next.onTheWayNotificationProvider,
      onTheWayNotificationError: next.onTheWayNotificationError,
      arrivalChannels: channels,
      reviewRequest: buildReviewRequestSummary(next),
      ...(tipPayload ? { tip: tipPayload } : {}),
      ...(trackingSession ? { trackingSession } : {}),
      ...(customerWhatsAppMessage ? { customerWhatsAppMessage } : {}),
    },
    200,
    origin,
  );
}

export async function handleJourneySessionRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const session = await resolveAuthorizedSession(request, env);
  if (!session.authorized) {
    return jsonResponse({ error: "Unauthorized" }, 401, origin);
  }

  const token = String(body.token ?? "").trim();
  if (!token) {
    return jsonResponse({ error: "Missing token" }, 400, origin);
  }

  const record = await getTrackingJob(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }

  const operateError = authorizeDriverJobAction(session, record, body, "operate");
  if (operateError) {
    return jsonResponse({ error: operateError }, 409, origin);
  }
  const stopped = await driverMayAct(env as never, session.role, record, (job) => authorizeDriverJobAction(session, job, body, "operate"));
  if (stopped) return jsonResponse({ error: stopped.error }, stopped.status, origin);

  if (!record.sharingActive) {
    return jsonResponse({ error: "Start tracking before requesting a GPS session" }, 409, origin);
  }

  const created = await createTrackingSession(env.TRACKING_STORE, {
    jobToken: record.token,
    createdByRole: session.authorized && session.role === "owner" ? "owner" : "driver",
    driverName:
      session.authorized && session.role === "driver"
        ? session.driverName
        : record.activeDriverName,
  });

  return jsonResponse(
    {
      ok: true,
      token: record.token,
      sessionToken: created.sessionToken,
      expiresAt: created.expiresAt,
    },
    200,
    origin,
  );
}

/**
 * Owner-only historical Journey Evidence pack (full GPS trail + booking/payment/timeline).
 * Read-only — does not mutate tracking or GPS history.
 * Lookup by tracking token and/or payment reference (same resolution pattern as diagnostic).
 * Customer tracking tokens must never unlock this endpoint (ownerAuthorized only).
 */
export async function handleJourneyEvidenceRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("token")?.trim() ?? "";
  const paymentReference = url.searchParams.get("paymentReference")?.trim() ?? "";
  if (!token && !paymentReference) {
    return jsonResponse({ error: "Missing paymentReference or token" }, 400, origin);
  }

  const store = env.TRACKING_STORE;
  let record: TrackingJobRecord | null = null;

  if (token) {
    record = await getTrackingJob(store, token);
  }

  if (!record && paymentReference) {
    const jobs = await findTrackingJobsByPaymentReference(store, paymentReference);
    record = jobs[0] ?? null;
  }

  let paid =
    paymentReference && paidBookingStoreConfigured(store)
      ? await getPaidBookingRecord(store, paymentReference)
      : null;

  if (!record && paid?.trackingToken?.trim()) {
    record = await getTrackingJob(store, paid.trackingToken.trim());
  }

  if (!record) {
    return jsonResponse(
      {
        error: "Tracking job not found for that booking.",
        paymentReference: paymentReference || null,
        paidBookingFound: Boolean(paid),
      },
      404,
      origin,
    );
  }

  if (!paid && record.paymentReference && paidBookingStoreConfigured(store)) {
    paid = await getPaidBookingRecord(store, record.paymentReference);
  }

  const unconfirmed = await unconfirmedUpdates(store, record.token).catch(() => []);
  const paidDrivers = await driverPayments(env as never, record).catch(() => []);
  const points = await getDriverLocationHistory(store, record.token);
  const fields = pointFieldPresence(points);
  const firstPoint = points[0];
  const lastPoint = points.at(-1);
  const recordedFrom = record.driverLocationRecordedFrom ?? firstPoint?.recordedAt;
  const recordedTo = record.driverLocationRecordedTo ?? lastPoint?.recordedAt;

  const started = record.trackingStartedAt ?? record.journeyStartedAt;
  const ended =
    record.journeyCompletedAt ?? record.arrivedDestinationAt ?? record.trackingStoppedAt;
  let durationMinutes: number | undefined;
  if (started && ended) {
    const ms = new Date(ended).getTime() - new Date(started).getTime();
    if (Number.isFinite(ms) && ms >= 0) {
      durationMinutes = Math.round(ms / 60000);
    }
  }

  let gpsTrailDurationMinutes: number | undefined;
  if (recordedFrom && recordedTo) {
    const ms = new Date(recordedTo).getTime() - new Date(recordedFrom).getTime();
    if (Number.isFinite(ms) && ms >= 0) {
      gpsTrailDurationMinutes = Math.round(ms / 60000);
    }
  }

  const routeReconstructable = points.length >= 2 && fields.hasLatLng;
  const paymentLinked = Boolean(paid?.paymentReference || record.paymentReference?.trim());
  const journeyCompleted = journeyStatusOf(record) === "completed";

  const bookingReference =
    paid?.paymentReference ?? record.paymentReference ?? record.token;

  return jsonResponse(
    {
      ok: true,
      readOnly: true,
      ownerOnly: true,
      customerSeesHistoricalRoute: false,
      evidence: {
        businessName: "My Airport Taxi NI",
        generatedAt: new Date().toISOString(),
        disclaimer:
          "Automatically generated journey record from the booking system. Intended as supporting operational evidence; it does not guarantee the outcome of any payment dispute.",
        integrityNotes: [
          "RECORDED FACTS come from stored booking, payment, journey-event, and GPS records.",
          "Derived values (for example duration) are calculated only from stored timestamps.",
          "GPS points were recorded by the driver's device associated with this booking session.",
          "This record does not prove the identity of any passenger in the vehicle.",
          "This record does not claim that a named customer was physically present unless a separate verifiable mechanism records that.",
          "Pickup and destination addresses are stored as text; they are not geocoded onto the map for evidence.",
          "Customers never receive this historical route — live tracking remains live-pin only.",
        ],
        ...(paidDrivers.length ? { driverPaymentsRecorded: paidDrivers } : {}),
        ...(unconfirmed.length ? { unconfirmedDriverUpdates: unconfirmed } : {}),
        summary: {
          journeyRecorded: points.length > 0,
          gpsPointCount: points.length,
          routeReconstructable,
          paymentLinked,
          journeyCompleted,
        },
        bookingReference,
        paymentReference: record.paymentReference ?? paid?.paymentReference,
        amountPaid: paid?.amountPaidLabel,
        amount: typeof paid?.amount === "number" ? paid.amount : undefined,
        currency: paid?.currency,
        paymentStatus: paid?.status ?? (record.paymentReference ? "confirmed" : undefined),
        paymentCreatedAt: paid?.createdAt,
        checkoutId: paid?.checkoutId,
        transactionId: paid?.transactionId,
        transactionCode: paid?.transactionCode,
        amountRefunded: typeof paid?.amountRefunded === "number" ? paid.amountRefunded : undefined,
        refundHistory: paid?.refundHistory,
        termsAcceptedAt: paid?.termsAcceptedAt,
        termsVersion: paid?.termsVersion,
        cancellationPolicyVersion: paid?.cancellationPolicyVersion,
        cancelledAt: paid?.cancelledAt,
        refundedAt: paid?.refundedAt,
        assignedDriverName: record.assignedDriverName,
        paymentAuthorisationWording:
          "Customer authorised card payment for the quoted fare for the booked transfer service, subject to the Terms & Conditions and cancellation policy version shown at checkout.",
        paymentLinkageStatus: paymentLinked
          ? "Payment reference linked to tracking session"
          : "Payment reference not linked",
        bookingCreatedAt: paid?.createdAt ?? record.createdAt,
        customerName: record.customerName || paid?.customerName || "",
        customerMobile: record.customerMobile || paid?.mobileNumber,
        customerEmail: record.customerEmail || paid?.customerEmail,
        pickupLabel: record.pickupLabel || paid?.pickupLabel || "",
        dropoffLabel: record.dropoffLabel || paid?.dropoffLabel || "",
        tripLabel: paid?.tripLabel,
        tripType: paid?.returnJourney
          ? "Return journey"
          : paid?.isAirportTrip
            ? "Airport transfer"
            : "One-way",
        tripDate: record.tripDate || paid?.tripDate || "",
        tripTime: record.tripTime || paid?.tripTime || "",
        pickupDisplay: formatLondonDateTime(record.pickupAt),
        flightNumber: record.flightNumber || paid?.flightNumber,
        vehicle: paid?.vehicle,
        journeyStatus: journeyStatusOf(record),
        journeyStatusLabel: customerJourneyLabel(record),
        trackingStartedAt: record.trackingStartedAt,
        arrivedPickupAt: record.arrivedPickupAt,
        journeyStartedAt: record.journeyStartedAt,
        arrivedDestinationAt: record.arrivedDestinationAt,
        journeyCompletedAt: record.journeyCompletedAt,
        trackingStoppedAt: record.trackingStoppedAt,
        durationMinutes,
        gpsTrailDurationMinutes,
        pointCount: points.length,
        recordedFrom,
        recordedTo,
        fieldsStored: {
          latitudeLongitude: fields.hasLatLng,
          accuracyMeters: fields.hasAccuracy,
          speedMps: fields.hasSpeed,
          headingDegrees: fields.hasHeading,
        },
        routeReconstructable,
        sessionId: record.token,
        trackUrl: buildPublicTrackUrl(record.token),
        timeline: [
          { id: "booking_created", label: "Booking created", at: paid?.createdAt ?? record.createdAt },
          { id: "payment_received", label: "Payment received", at: paid?.createdAt },
          { id: "tracking_started", label: "Tracking started", at: record.trackingStartedAt },
          { id: "arrived_pickup", label: "Driver arrived at pickup", at: record.arrivedPickupAt },
          {
            id: "journey_started",
            label: "Passenger journey started",
            at: record.journeyStartedAt,
          },
          {
            id: "arrived_destination",
            label: "Arrived destination",
            at: record.arrivedDestinationAt,
          },
          { id: "journey_completed", label: "Journey completed", at: record.journeyCompletedAt },
          { id: "tracking_stopped", label: "Tracking stopped", at: record.trackingStoppedAt },
        ],
        points,
      },
    },
    200,
    origin,
  );
}

/**
 * Owner-only: create tracking job(s) for an existing paid booking that has none.
 * Safe for recovering older paid bookings / test fixtures — no new SumUp charge.
 */
export async function handleEnsureTrackingRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }
  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Paid booking store is not configured" }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  if (!paymentReference) {
    return jsonResponse({ error: "Missing paymentReference" }, 400, origin);
  }

  const paid = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!paid) {
    return jsonResponse({ error: `No paid booking for ${paymentReference}` }, 404, origin);
  }
  if (paid.status === "refunded" || paid.status === "cancelled") {
    return jsonResponse(
      { error: "Cannot create tracking for a cancelled or refunded booking" },
      400,
      origin,
    );
  }

  if (paid.trackingToken?.trim()) {
    const existing = await getTrackingJob(env.TRACKING_STORE, paid.trackingToken);
    // Still run createTrackingJobFromBooking below when return fields exist so a
    // missing return leg is created even if the outbound token is already set.
    if (existing && !(paid.returnJourney && paid.returnDate?.trim() && paid.returnTime?.trim())) {
      return jsonResponse(
        {
          ok: true,
          alreadyExisted: true,
          token: existing.token,
          trackUrl: buildPublicTrackUrl(existing.token),
        },
        200,
        origin,
      );
    }
  }

  const booking: PaidBookingDetails = {
    customerName: paid.customerName,
    customerEmail: paid.customerEmail,
    mobileNumber: paid.mobileNumber,
    tripLabel: paid.tripLabel,
    pickupLabel: paid.pickupLabel,
    dropoffLabel: paid.dropoffLabel,
    returnJourney: paid.returnJourney,
    tripDate: paid.tripDate,
    tripTime: paid.tripTime,
    returnDate: paid.returnDate ?? "",
    returnTime: paid.returnTime ?? "",
    flightNumber: paid.flightNumber ?? "",
    returnFlightNumber: paid.returnFlightNumber ?? "",
    passengers: paid.passengers ?? 1,
    suitcases: paid.suitcases ?? 0,
    vehicle: paid.vehicle ?? "Saloon",
    isAirportTrip: paid.isAirportTrip ?? false,
    airportCode: paid.airportCode,
    isFromAirport: paid.isFromAirport,
  };

  const beforeJobs = paid.paymentReference
    ? await findTrackingJobsByPaymentReference(env.TRACKING_STORE, paymentReference)
    : [];
  const hadReturnBefore = beforeJobs.some((job) => job.journeyLeg === "return");

  const record = await createTrackingJobFromBooking(
    env.TRACKING_STORE,
    booking,
    paymentReference,
  );
  if (!record) {
    return jsonResponse({ error: "Could not create tracking job for this booking" }, 502, origin);
  }

  const afterJobs = await findTrackingJobsByPaymentReference(env.TRACKING_STORE, paymentReference);
  const hasReturnAfter = afterJobs.some((job) => job.journeyLeg === "return");
  const returnLegCreated = Boolean(paid.returnJourney && !hadReturnBefore && hasReturnAfter);
  const alreadyExisted = beforeJobs.length > 0 && !returnLegCreated;

  await savePaidBookingRecord(env.TRACKING_STORE, {
    ...paid,
    trackingToken: record.token,
  });

  return jsonResponse(
    {
      ok: true,
      alreadyExisted,
      token: record.token,
      trackUrl: buildPublicTrackUrl(record.token),
      returnLegCreated,
      trackingJobCount: afterJobs.length,
    },
    200,
    origin,
  );
}

export function isJourneyTransitionPath(pathname: string): boolean {
  return pathname === "/driver/journey" || pathname === "/api/driver/journey";
}

export function isJourneySessionPath(pathname: string): boolean {
  return (
    pathname === "/driver/journey/session" || pathname === "/api/driver/journey/session"
  );
}

export function isJourneyEvidencePath(pathname: string): boolean {
  return (
    pathname === "/driver/journey/evidence" ||
    pathname === "/api/driver/journey/evidence" ||
    pathname === "/paid-bookings/journey-evidence" ||
    pathname === "/api/paid-bookings/journey-evidence"
  );
}

/** Owner-only read-only tracking diagnostic (by payment reference or job token). */
export function isJourneyDiagnosticPath(pathname: string): boolean {
  return (
    pathname === "/driver/journey/diagnostic" ||
    pathname === "/api/driver/journey/diagnostic" ||
    pathname === "/paid-bookings/tracking-diagnostic" ||
    pathname === "/api/paid-bookings/tracking-diagnostic"
  );
}

export function isEnsureTrackingPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/ensure-tracking" ||
    pathname === "/api/paid-bookings/ensure-tracking"
  );
}

function pointFieldPresence(points: DriverLocationPoint[]) {
  let hasLatLng = false;
  let hasAccuracy = false;
  let hasSpeed = false;
  let hasHeading = false;
  for (const point of points) {
    if (typeof point.lat === "number" && typeof point.lng === "number") {
      hasLatLng = true;
    }
    if (typeof point.accuracyMeters === "number" && Number.isFinite(point.accuracyMeters)) {
      hasAccuracy = true;
    }
    if (typeof point.speedMps === "number" && Number.isFinite(point.speedMps)) {
      hasSpeed = true;
    }
    if (typeof point.headingDegrees === "number" && Number.isFinite(point.headingDegrees)) {
      hasHeading = true;
    }
  }
  return { hasLatLng, hasAccuracy, hasSpeed, hasHeading };
}

function buildSessionDiagnostic(
  job: TrackingJobRecord,
  points: DriverLocationPoint[],
  options: {
    paymentReferenceQueried: string;
    paidBookingLinked: boolean;
    gpsHistoryTtlSeconds: number;
  },
) {
  const fields = pointFieldPresence(points);
  const first = points[0];
  const last = points.at(-1);
  return {
    sessionFound: true as const,
    sessionId: job.token,
    paymentReference: job.paymentReference ?? null,
    paymentReferenceLinked:
      options.paidBookingLinked ||
      Boolean(job.paymentReference?.trim()) ||
      job.paymentReference?.trim() === options.paymentReferenceQueried,
    gpsPointCount: points.length,
    firstPointAt: first?.recordedAt ?? job.driverLocationRecordedFrom ?? null,
    lastPointAt: last?.recordedAt ?? job.driverLocationRecordedTo ?? null,
    fieldsStored: {
      latitudeLongitude: fields.hasLatLng,
      accuracyMeters: fields.hasAccuracy,
      speedMps: fields.hasSpeed,
      headingDegrees: fields.hasHeading,
    },
    trackingStartedAt: job.trackingStartedAt ?? null,
    trackingStoppedAt: job.trackingStoppedAt ?? null,
    journeyEvents: {
      journeyStatus: journeyStatusOf(job),
      trackingStartedAt: job.trackingStartedAt ?? null,
      arrivedPickupAt: job.arrivedPickupAt ?? null,
      journeyStartedAt: job.journeyStartedAt ?? null,
      arrivedDestinationAt: job.arrivedDestinationAt ?? null,
      journeyCompletedAt: job.journeyCompletedAt ?? null,
      trackingStoppedAt: job.trackingStoppedAt ?? null,
      sharingActive: Boolean(job.sharingActive),
    },
    storage: {
      location: "cloudflare_kv",
      binding: "TRACKING_STORE",
      jobKeyPrefix: "track:job:",
      historyKeyPrefix: "track:driver-history:",
      paymentRefIndexPrefix: "track:ref:",
      durableObject: false,
      d1: false,
    },
    retention: {
      trackingJobTtlDays: Math.round(TRACKING_JOB_TTL_SECONDS / (60 * 60 * 24)),
      gpsHistoryTtlDays: Math.round(options.gpsHistoryTtlSeconds / (60 * 60 * 24)),
      gpsSessionTtlHours: Math.round(TRACKING_SESSION_TTL_SECONDS / (60 * 60)),
      note: "Read-only diagnostic. No journey data was modified.",
    },
    routeReconstructable: points.length >= 2 && fields.hasLatLng,
    customerSeesHistoricalRoute: false,
    customerPrivacy: {
      livePinOnly: true,
      historicalTrailExposed: false,
      historicalEvidenceOwnerOnly: true,
    },
  };
}

/**
 * Owner-only, read-only tracking diagnostic for a payment reference (or job token).
 * Uses server-side OWNER_ACCESS_KEY validation. Never returns secrets or full GPS trails.
 * Does not create, delete, or mutate tracking data.
 */
export async function handleTrackingDiagnosticRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }

  const url = new URL(request.url);
  const paymentReference = url.searchParams.get("paymentReference")?.trim() ?? "";
  const token = url.searchParams.get("token")?.trim() ?? "";
  if (!paymentReference && !token) {
    return jsonResponse(
      { error: "Missing paymentReference or token" },
      400,
      origin,
    );
  }

  const store = env.TRACKING_STORE;
  const historyTtl = gpsHistoryTtlSeconds(env);

  let jobs: TrackingJobRecord[] = [];
  if (token) {
    const job = await getTrackingJob(store, token);
    if (job) {
      jobs = [job];
    }
  } else {
    jobs = await findTrackingJobsByPaymentReference(store, paymentReference);
  }

  const paid =
    paymentReference && paidBookingStoreConfigured(store)
      ? await getPaidBookingRecord(store, paymentReference)
      : jobs[0]?.paymentReference && paidBookingStoreConfigured(store)
        ? await getPaidBookingRecord(store, jobs[0].paymentReference)
        : null;

  // If paid booking has a trackingToken but ref index missed it, resolve that job too.
  if (jobs.length === 0 && paid?.trackingToken?.trim()) {
    const linked = await getTrackingJob(store, paid.trackingToken.trim());
    if (linked) {
      jobs = [linked];
    }
  }

  if (jobs.length === 0) {
    return jsonResponse(
      {
        ok: true,
        readOnly: true,
        paymentReference: paymentReference || null,
        sessionFound: false,
        sessions: [],
        paidBookingFound: Boolean(paid),
        paymentReferenceLinked: Boolean(paid),
        storage: {
          location: "cloudflare_kv",
          binding: "TRACKING_STORE",
          durableObject: false,
          d1: false,
        },
        retention: {
          trackingJobTtlDays: Math.round(TRACKING_JOB_TTL_SECONDS / (60 * 60 * 24)),
          gpsHistoryTtlDays: Math.round(historyTtl / (60 * 60 * 24)),
          gpsSessionTtlHours: Math.round(TRACKING_SESSION_TTL_SECONDS / (60 * 60)),
          note: "Read-only diagnostic. No journey data was modified.",
        },
        customerSeesHistoricalRoute: false,
        customerPrivacy: {
          livePinOnly: true,
          historicalTrailExposed: false,
          historicalEvidenceOwnerOnly: true,
        },
      },
      200,
      origin,
    );
  }

  const sessions = [];
  for (const job of jobs) {
    const points = await getDriverLocationHistory(store, job.token);
    sessions.push(
      buildSessionDiagnostic(job, points, {
        paymentReferenceQueried: paymentReference || job.paymentReference?.trim() || "",
        paidBookingLinked: Boolean(paid),
        gpsHistoryTtlSeconds: historyTtl,
      }),
    );
  }

  const primary = sessions[0];

  return jsonResponse(
    {
      ok: true,
      readOnly: true,
      // Flat primary fields for the single-job report format.
      ...primary,
      paymentReference: paymentReference || primary.paymentReference,
      paidBookingFound: Boolean(paid),
      sessionFound: true,
      sessionCount: sessions.length,
      sessions,
    },
    200,
    origin,
  );
}
