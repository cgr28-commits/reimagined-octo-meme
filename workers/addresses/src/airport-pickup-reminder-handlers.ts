/**
 * Hourly journey-day email for customers collected from an airport.
 * Uses Resend, the same customer-email path as other scheduled reminders.
 * Does not open WhatsApp or SMS, and does not call a paid SMS provider.
 */

import { jobAsHeld } from "./journey-authority-records";
import {
  buildAirportPickupReminderDirections,
  evaluateAirportPickupReminder,
  resolveReminderAirportAccess,
  type AirportPickupReminderInput,
} from "../shared/airport-pickup-reminder";
import { getServedAirport, matchServedAirportCode } from "../shared/served-airports";
import { buildWhatsAppPickupInfo } from "../shared/whatsapp-pickup-info";
import { airportPickupLinkPath, sendAirportPickupWhatsApp, sendJourneyReminderWhatsApp, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { legPickupAirportAccessOption } from "../shared/meet-greet";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { TrackingJobRecord } from "../shared/tracking";
import { getPaidBookingRecord } from "./paid-booking-store";
import { getTrackingJob, listUpcomingTrackingJobs, saveTrackingJob, trackingStoreConfigured } from "./tracking-store";
import { trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { AIRPORT_COLLECTION_EMAIL_TYPE, buildAirportCollectionBrandedEmail } from "../shared/airport-collection-branded";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import type { EmailCentreDeps } from "./email-centre";
import { journeyEmailLive, sendJourneyEmailViaCentre } from "./journey-email-centre";
import { belfastTerminalAccessAlwaysIncluded } from "./belfast-collection";

export const AIRPORT_COLLECTION_RELEVANCE = "airport_collection_current";

async function airportCollectionFingerprint(decision: { subject: string; text: string; html: string }): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${decision.subject}\n${decision.text}\n${decision.html}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Held airport collection email (Email Centre re-check): still due, and its content unchanged. */
export async function airportCollectionStillCurrent(store: KVNamespace, ref: string, now = new Date()): Promise<{ ok: boolean; reason?: string }> {
  const at = ref.lastIndexOf("|");
  const token = ref.slice(0, at);
  const fingerprint = ref.slice(at + 1);
  const job = await getTrackingJob(store, token);
  if (!job) return { ok: false, reason: "journey not found" };
  const paid = job.paymentReference?.trim() ? await getPaidBookingRecord(store, job.paymentReference.trim()) : null;
  // The owner's switch is part of what the email says, so a held copy is compared like for like.
  const alwaysIncluded = await belfastTerminalAccessAlwaysIncluded(store);
  const decision = evaluateAirportPickupReminder({ ...airportPickupReminderInput(job, paid, alwaysIncluded), reminderSentAt: undefined }, now);
  if (!decision.eligible) return { ok: false, reason: `no longer due (${decision.reason})` };
  if ((await airportCollectionFingerprint(decision)) !== fingerprint) return { ok: false, reason: "collection details changed since the email was prepared" };
  return { ok: true };
}

type Env = WorkerEmailEnv & WhatsAppTemplateEnv & {
  TRACKING_STORE?: KVNamespace;
};

export type AirportPickupReminderRunResult = {
  scanned: number;
  eligible: number;
  sent: number;
  skipped: number;
  /** Handed to the Email Centre and awaiting delivery (never counted as sent). */
  held?: number;
  errors: number;
};

export type AirportPickupContext = {
  airportCode: "BFS" | "BHD" | "DUB";
  airportName: string;
  access: "express" | "free" | "meet-greet" | null;
  directions: string;
  /** Path after the site origin for the WhatsApp map button. */
  linkPath: string;
  /** Driver meets the customer inside Arrivals (Meet & Greet, all Dublin): no map button. */
  meetInArrivals: boolean;
  /** Customer paid for Meet & Greet: driver holds a name board. */
  nameBoard: boolean;
};

/** "Pickup"/"arrived at" wording for customers met inside Arrivals (no map). */
export function arrivalsMeetingPlace(pickup: AirportPickupContext): string {
  return pickup.nameBoard
    ? `the arrivals hall at ${pickup.airportName}, with a name board showing your name`
    : `the arrivals hall at ${pickup.airportName}`;
}

/**
 * Where an airport collection customer should go, for WhatsApp: same directions as the
 * collection email, plus the map link (Express map, free Long Stay page, Dublin car parks,
 * or the airport guide). Null when the pickup is not at BFS/BHD/DUB or has no directions.
 */
export function airportPickupContext(input: AirportPickupReminderInput): AirportPickupContext | null {
  const directions = buildAirportPickupReminderDirections(input);
  const code = matchServedAirportCode(input.pickupLabel ?? "");
  if (!directions || (code !== "BFS" && code !== "BHD" && code !== "DUB")) return null;
  const access = resolveReminderAirportAccess(input, code);
  const mapImageUrl = buildWhatsAppPickupInfo(input)?.mapImageUrl ?? null;
  return {
    airportCode: code,
    airportName: getServedAirport(code)?.name || input.pickupLabel || "the airport",
    access,
    directions,
    linkPath: airportPickupLinkPath({ airportCode: code, access, mapImageUrl }),
    meetInArrivals: access === "meet-greet" || code === "DUB",
    nameBoard:
      code === "DUB"
        ? legPickupAirportAccessOption(input, input.journeyLeg, code) === "meet-greet"
        : access === "meet-greet",
  };
}

export function airportPickupReminderInput(
  job: TrackingJobRecord,
  paid: PaidBookingRecord | null,
  /** The owner's switch "Always include Belfast airport access charges" (belfastTerminalAccessAlwaysIncluded). */
  terminalAccessAlwaysIncluded = false,
): AirportPickupReminderInput {
  const leg = job.journeyLeg === "return" ? "return" : "outbound";
  // Build from the paid booking at send time so a changed pickup, airport,
  // or return leg is used. The tracking job is only the fallback.
  const schedule =
    leg === "return"
      ? {
          tripDate: paid?.returnDate?.trim() || job.tripDate,
          tripTime: paid?.returnTime?.trim() || job.tripTime,
          pickupLabel: paid?.dropoffLabel?.trim() || job.pickupLabel,
          dropoffLabel: paid?.pickupLabel?.trim() || job.dropoffLabel,
        }
      : {
          tripDate: paid?.tripDate?.trim() || job.tripDate,
          tripTime: paid?.tripTime?.trim() || job.tripTime,
          pickupLabel: paid?.pickupLabel?.trim() || job.pickupLabel,
          dropoffLabel: paid?.dropoffLabel?.trim() || job.dropoffLabel,
        };
  const isFromAirport =
    typeof paid?.isFromAirport === "boolean"
      ? leg === "return"
        ? !paid.isFromAirport
        : paid.isFromAirport
      : job.isFromAirport;
  return {
    customerName: paid?.customerName || job.customerName,
    customerEmail: paid?.customerEmail || job.customerEmail,
    pickupLabel: schedule.pickupLabel,
    dropoffLabel: schedule.dropoffLabel,
    tripDate: schedule.tripDate,
    tripTime: schedule.tripTime,
    journeyLeg: leg,
    isFromAirport,
    airportCode: job.airportCode || paid?.airportCode,
    flightNumber: job.flightNumber,
    airportAccessOption: paid?.airportAccessOption,
    terminalAccessVisits: paid?.terminalAccessVisits,
    outboundAirportAccessOption: paid?.outboundAirportAccessOption,
    returnAirportAccessOption: paid?.returnAirportAccessOption,
    expressDropOffSelected: paid?.expressDropOffSelected,
    outboundExpressDropOffSelected: paid?.outboundExpressDropOffSelected,
    returnExpressDropOffSelected: paid?.returnExpressDropOffSelected,
    expressDropOffFee:
      leg === "return"
        ? paid?.returnAirportAccessChargeGbp
        : (paid?.outboundAirportAccessChargeGbp ?? paid?.expressDropOffFee),
    expressDropOffAirport: paid?.expressDropOffAirport,
    dublinArrivalTerminal: paid?.dublinArrivalTerminal,
    returnDublinArrivalTerminal: paid?.returnDublinArrivalTerminal,
    reminderSentAt: job.airportCollectionInfoSentAt || job.airportPickupReminderSentAt,
    refundedAt: job.refundedAt,
    operationalStatus: paid?.operationalStatus,
    bookingStatus: paid?.status,
    cancelledLegs: paid?.cancelledLegs,
    outboundCancelledAt: paid?.outboundCancelledAt,
    returnCancelledAt: paid?.returnCancelledAt,
    journeyStatus: job.journeyStatus,
    isRefundTest: paid?.isRefundTest,
    // Explicit type from the paid record, or the tracking job if the record is unavailable.
    bookingType: paid?.bookingType ?? job.bookingType,
    assignedDriverMobile: job.assignedDriverMobile,
    customerReference: paid?.customerReference,
    // Only set when on, so the input is unchanged while the switch is off.
    ...(terminalAccessAlwaysIncluded ? { terminalAccessAlwaysIncluded: true } : {}),
  };
}

export async function processDueAirportPickupReminders(
  env: Env,
  now: Date = new Date(),
  deps: EmailCentreDeps = {},
): Promise<AirportPickupReminderRunResult> {
  const result: AirportPickupReminderRunResult = {
    scanned: 0,
    eligible: 0,
    sent: 0,
    skipped: 0,
    errors: 0,
  };

  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return result;
  }

  const jobs = await listUpcomingTrackingJobs(env.TRACKING_STORE, 1);
  result.scanned = jobs.length;
  // Read once per run: where a Belfast pickup booked with the free option is collected.
  const alwaysIncluded = jobs.length > 0 ? await belfastTerminalAccessAlwaysIncluded(env.TRACKING_STORE) : false;

  for (const job of jobs) {
    const outcome = await maybeSendAirportPickupReminder(env, job, now, deps, alwaysIncluded);
    if (outcome === "sent") {
      result.sent += 1;
      result.eligible += 1;
    } else if (outcome === "held") {
      result.held = (result.held ?? 0) + 1;
      result.eligible += 1;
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

async function maybeSendAirportPickupReminder(
  env: Env,
  job: TrackingJobRecord,
  now: Date,
  deps: EmailCentreDeps = {},
  terminalAccessAlwaysIncluded = false,
): Promise<"not_eligible" | "eligible_skipped" | "sent" | "held" | "eligible_error"> {
  if (job.airportCollectionInfoSentAt?.trim() || job.airportPickupReminderSentAt?.trim()) {
    return "not_eligible";
  }

  const paymentReference = job.paymentReference?.trim() ?? "";
  const paid = paymentReference
    ? await getPaidBookingRecord(env.TRACKING_STORE!, paymentReference)
    : null;
  const reminderInput = airportPickupReminderInput(job, paid, terminalAccessAlwaysIncluded);
  if (reminderInput.assignedDriverMobile) {
    // The driver's number as the lock has it, or none when that can't be checked (#1411).
    const held = await jobAsHeld(env as never, job);
    reminderInput.assignedDriverMobile = held.confirmed ? held.job.assignedDriverMobile : undefined;
  }
  const decision = evaluateAirportPickupReminder(reminderInput, now);
  if (!decision.eligible) {
    return "not_eligible";
  }

  // The WhatsApp below goes by what the booking stores (pickup.access), so the owner's October hold on
  // free pick-ups still covers one that is now collected from the paid area. Lifting it is his decision.
  // WhatsApp copy: where to meet the driver + map button (approved template only; once per job).
  const pickup = airportPickupContext(reminderInput);
  // Free Long Stay pick-ups: on hold (owner, Oct 2026) until the free pick-up maps are agreed.
  if (pickup?.meetInArrivals) {
    // Met inside Arrivals: no map. Approved button-free reminder template.
    await sendJourneyReminderWhatsApp(env, {
      jobKey: job.token,
      customerName: job.customerName || paid?.customerName,
      mobile: job.customerMobile || paid?.mobileNumber,
      tripDate: reminderInput.tripDate,
      tripTime: reminderInput.tripTime,
      pickupLabel: arrivalsMeetingPlace(pickup).replace(/^the a/, "A"),
      dropoffLabel: job.dropoffLabel || paid?.dropoffLabel,
    });
  } else if (pickup && pickup.access !== "free") {
    await sendAirportPickupWhatsApp(env, {
      jobKey: job.token,
      customerName: job.customerName || paid?.customerName,
      mobile: job.customerMobile || paid?.mobileNumber,
      tripDate: reminderInput.tripDate,
      tripTime: reminderInput.tripTime,
      airportName: pickup.airportName,
      directions: pickup.directions,
      linkPath: pickup.linkPath,
    });
  }

  const email = (job.customerEmail || paid?.customerEmail || "").trim();
  const name = (job.customerName || paid?.customerName || email).trim();
  // Email migration stage 4b: the branded email through the Email Centre once "airport_collection"
  // is live (the WhatsApp copy above is unchanged). A held email is the Email Centre's to send once,
  // after its checks, so this job is never offered a second copy; it is never counted as sent.
  if (journeyEmailLive(env, AIRPORT_COLLECTION_EMAIL_TYPE, email)) {
    const fingerprint = await airportCollectionFingerprint(decision);
    const pickupAt = parseLondonLocalDateTime(String(reminderInput.tripDate ?? ""), String(reminderInput.tripTime ?? ""));
    const centre = await sendJourneyEmailViaCentre(env, deps, {
      type: AIRPORT_COLLECTION_EMAIL_TYPE,
      sendKey: `airport-collection-${job.token}-${fingerprint.slice(0, 32)}`,
      to: email,
      toName: name,
      ...(paid?.customerReference || paymentReference ? { ref: paid?.customerReference || paymentReference } : {}),
      email: buildAirportCollectionBrandedEmail(decision, reminderInput.customerReference),
      ...(pickupAt ? { notAfter: pickupAt.toISOString() } : {}),
      relevance: { kind: AIRPORT_COLLECTION_RELEVANCE, ref: `${job.token}|${fingerprint}` },
    });
    if (!centre.sent && !centre.held) {
      job.airportPickupReminderFailedAt = new Date().toISOString();
      job.airportPickupReminderLastError = centre.error || "Airport pickup reminder email failed";
      await saveTrackingJob(env.TRACKING_STORE!, job);
      console.error("Airport pickup reminder email failed", job.airportPickupReminderLastError, job.token);
      return "eligible_error";
    }
    job.airportCollectionInfoSentAt = new Date().toISOString();
    delete job.airportPickupReminderFailedAt;
    delete job.airportPickupReminderLastError;
    await saveTrackingJob(env.TRACKING_STORE!, job);
    return centre.sent ? "sent" : "held";
  }

  const sendResult = await trySendResendOnlyCustomerEmail(env, {
    to: email,
    toName: name,
    subject: decision.subject,
    body: decision.text,
    htmlBody: decision.html,
  });

  if (!sendResult.sent || sendResult.provider !== "resend") {
    job.airportPickupReminderFailedAt = new Date().toISOString();
    job.airportPickupReminderLastError = sendResult.error || "Airport pickup reminder email failed";
    await saveTrackingJob(env.TRACKING_STORE!, job);
    console.error("Airport pickup reminder email failed", job.airportPickupReminderLastError, job.token);
    return "eligible_error";
  }

  job.airportCollectionInfoSentAt = new Date().toISOString();
  delete job.airportPickupReminderFailedAt;
  delete job.airportPickupReminderLastError;
  await saveTrackingJob(env.TRACKING_STORE!, job);
  return "sent";
}
