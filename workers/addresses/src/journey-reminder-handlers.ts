import { cashDueForLegGbp, remainingCashDueGbp } from "../shared/deposit-cash";
import { evaluateJourneyReminder, resolveJourneyReminderCustomerName } from "../shared/journey-reminder";
import { airportPickupReminderInput } from "./airport-pickup-reminder-handlers";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { getPaidBookingRecord } from "./paid-booking-store";
import { getTrackingJob, listUpcomingTrackingJobs, saveTrackingJob } from "./tracking-store";
import type { TrackingJobRecord } from "../shared/tracking";
import { trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { sendJourneyReminderWhatsApp, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { matchServedAirportCode } from "../shared/served-airports";
import { buildJourneyReminderBrandedEmail, JOURNEY_REMINDER_EMAIL_TYPE } from "../shared/journey-emails-branded";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import type { EmailCentreDeps } from "./email-centre";
import { JOURNEY_REMINDER_RELEVANCE, journeyEmailLive, sendJourneyEmailViaCentre } from "./journey-email-centre";

type Env = WorkerEmailEnv & WhatsAppTemplateEnv & { TRACKING_STORE?: KVNamespace };

/**
 * This leg's half of an uncollected Deposit + Cash balance. When the other
 * leg of a return is cancelled the balance is unsettled, so state no amount.
 */
function journeyReminderCashDue(paid: PaidBookingRecord, leg: "outbound" | "return"): number {
  const cashDue = remainingCashDueGbp(paid);
  if (!cashDue) return 0;
  if (paid.returnJourney) {
    const other = leg === "return" ? "outbound" : "return";
    const otherCancelledAt = other === "return" ? paid.returnCancelledAt : paid.outboundCancelledAt;
    if (paid.cancelledLegs?.includes(other) || otherCancelledAt?.trim()) return 0;
  }
  return cashDueForLegGbp(cashDue, paid.returnJourney === true, leg);
}

/**
 * The reminder for one tracking job as it stands now: the same details, wording and fingerprint
 * whether it is about to be sent or a held copy is being re-checked by the Email Centre.
 */
export async function currentJourneyReminder(job: TrackingJobRecord, paid: PaidBookingRecord, now: Date, reminderSentAt: string | undefined) {
  const current = airportPickupReminderInput(job, paid);
  // A whitespace-only/placeholder name on an older payment must not hide the tracking name.
  const legacy = paid as typeof paid & { firstName?: string; customerFirstName?: string; name?: string };
  current.customerName = resolveJourneyReminderCustomerName(
    paid.customerName, job.customerName, legacy.customerFirstName, legacy.firstName, legacy.name,
  );
  const decision = evaluateJourneyReminder({ ...current,
    reminderSentAt: reminderSentAt,
    refundedAt: paid.refundedAt || job.refundedAt,
    passengers: paid.passengers, suitcases: paid.suitcases,
    // Older paid records have no exact-quantity flag; preserve 5+ as a lower bound.
    suitcasesExact: (paid as typeof paid & { suitcasesExact?: boolean }).suitcasesExact ?? ((paid.suitcases ?? 0) < 5),
    vehicle: paid.vehicle,
    cashDueGbp: journeyReminderCashDue(paid, job.journeyLeg === "return" ? "return" : "outbound"),
  }, now);
  if (!decision.eligible) return { current, decision, fingerprint: "" };
  // Resend also deduplicates retries if overlapping KV writes lose the sent stamp.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    `${current.customerEmail}\n${decision.subject}\n${decision.text}\n${decision.html}`));
  const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return { current, decision, fingerprint };
}

/** Held journey reminder (Email Centre re-check): still due, and its details unchanged. */
export async function journeyReminderStillCurrent(store: KVNamespace, ref: string, now = new Date()): Promise<{ ok: boolean; reason?: string }> {
  const at = ref.lastIndexOf("|");
  const token = ref.slice(0, at);
  const fingerprint = ref.slice(at + 1);
  const job = await getTrackingJob(store, token);
  if (!job?.paymentReference) return { ok: false, reason: "journey not found" };
  const paid = await getPaidBookingRecord(store, job.paymentReference);
  if (!paid || (job.journeyLeg === "return" && !paid.returnJourney)) return { ok: false, reason: "booking not found" };
  const { decision, fingerprint: now_ } = await currentJourneyReminder(job, paid, now, undefined);
  if (!decision.eligible) return { ok: false, reason: `reminder no longer due (${decision.reason})` };
  if (now_ !== fingerprint) return { ok: false, reason: "journey details changed since the reminder was prepared" };
  return { ok: true };
}

/** Each leg is evaluated separately using current booking details, not the quote snapshot. */
export async function processDueJourneyReminders(env: Env, now = new Date(), deps: EmailCentreDeps = {}) {
  const result = { scanned: 0, eligible: 0, sent: 0, held: 0, errors: 0 };
  if (!env.TRACKING_STORE) return result;
  // Tomorrow is included because a four-hour lead can cross midnight.
  const jobs = await listUpcomingTrackingJobs(env.TRACKING_STORE, 1);
  const seen = new Set<string>();
  for (const job of jobs) {
    if (seen.has(job.token)) continue;
    seen.add(job.token);
    result.scanned++;
    if (job.journeyReminderSentAt || !job.paymentReference) continue;
    const paid = await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference);
    if (!paid || (job.journeyLeg === "return" && !paid.returnJourney)) continue; // Never remind unpaid requests or orphaned tracking records.
    const { current, decision, fingerprint } = await currentJourneyReminder(job, paid, now, job.journeyReminderSentAt);
    if (!decision.eligible) continue;
    result.eligible++;
    const to = current.customerEmail!.trim();
    // Email migration stage 4: branded reminder via the Email Centre once "journey_reminder" is live.
    const send = journeyEmailLive(env, JOURNEY_REMINDER_EMAIL_TYPE, to)
      ? await sendJourneyEmailViaCentre(env, deps, {
          type: JOURNEY_REMINDER_EMAIL_TYPE,
          sendKey: `journey-reminder-${job.token}-${fingerprint.slice(0, 32)}`,
          to,
          toName: current.customerName || "Customer",
          ref: paid.customerReference || job.paymentReference,
          email: buildJourneyReminderBrandedEmail({ subject: decision.subject, text: decision.text }),
          // A reminder is never sent after the pickup time, or once the journey changed.
          notAfter: parseLondonLocalDateTime(current.tripDate ?? "", current.tripTime ?? "")!.toISOString(),
          relevance: { kind: JOURNEY_REMINDER_RELEVANCE, ref: `${job.token}|${fingerprint}` },
        })
      : await trySendResendOnlyCustomerEmail(env, {
          idempotencyKey: `journey-reminder-${job.token}-${fingerprint}`,
          to, toName: current.customerName || "Customer",
          subject: decision.subject, body: decision.text, htmlBody: decision.html,
        });
    // Handed to the Email Centre but held: it sends once after its checks; never re-sent from here.
    const handedOver = send.sent || ("held" in send && send.held === true);
    // WhatsApp copy for pickups that aren't at an airport (airport collections get the
    // airport pickup message with directions instead). Approved template only; never blocks.
    if (handedOver && !matchServedAirportCode(current.pickupLabel ?? "")) {
      await sendJourneyReminderWhatsApp(env, {
        jobKey: job.token,
        customerName: current.customerName,
        mobile: job.customerMobile || paid.mobileNumber,
        tripDate: current.tripDate,
        tripTime: current.tripTime,
        pickupLabel: current.pickupLabel,
        dropoffLabel: current.dropoffLabel,
      });
    }
    if (handedOver) {
      // Once-only marker (internal, never shown to customers or as "sent"): a held reminder is the
      // Email Centre's to send once, so this job is never offered a second reminder.
      job.journeyReminderSentAt = now.toISOString();
      delete job.journeyReminderFailedAt;
      delete job.journeyReminderLastError;
      if (send.sent) result.sent++;
      else result.held++;
    } else {
      job.journeyReminderFailedAt = now.toISOString();
      job.journeyReminderLastError = send.error || "Journey reminder email failed";
      result.errors++;
    }
    await saveTrackingJob(env.TRACKING_STORE, job);
  }
  return result;
}
