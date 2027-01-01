/**
 * Email migration stage 4 (owner order, 8 Dec 2026): journey reminder, driver details and driver
 * status emails through the Email Centre once their type is live. Each caller keeps its existing
 * sender as the "off" path and its own once-only marker (journeyReminderSentAt, the driver-details
 * KV marker, onTheWay/arrivalNotificationSentAt).
 *
 * Reported as sent only when the provider accepted the email. A held email (queued, sending,
 * uncertain) is reported as held: the Email Centre sends it once, after its checks and within its
 * time limit, and a repeat call never makes a second copy (same send key).
 */
import { noticeStillCurrent, type AuthorityEnv } from "./journey-authority";
import { jobAsHeld } from "./journey-authority-records";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import { getTrackingJob } from "./tracking-store";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";

export const JOURNEY_REMINDER_RELEVANCE = "journey_reminder_current";
export const DRIVER_DETAILS_RELEVANCE = "driver_details_current";
export const DRIVER_STATUS_RELEVANCE = "driver_status_current";
export const DRIVER_DETAILS_LATEST_PREFIX = "customer-driver-details:latest:";

export type CentreOutcome = { sent: boolean; held: boolean; error?: string };

export function journeyEmailLive(env: unknown, type: string, to: string): boolean {
  return routeToEmailCentre(env as EmailCentreEnv, type, { to, isTest: false });
}

export async function sendJourneyEmailViaCentre(
  env: unknown,
  deps: EmailCentreDeps,
  input: {
    type: string;
    sendKey: string;
    to: string;
    toName?: string;
    ref?: string;
    email: RenderedBrandedEmail;
    notAfter?: string;
    relevance?: { kind: string; ref: string };
  },
): Promise<CentreOutcome> {
  const r = await sendCentralEmail(env as EmailCentreEnv, deps, {
    sendKey: input.sendKey.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 120),
    type: input.type,
    to: input.to,
    ...(input.toName ? { toName: input.toName } : {}),
    ...(input.ref ? { ref: input.ref } : {}),
    email: input.email,
    ownerCopy: true,
    ...(input.notAfter ? { notAfter: input.notAfter } : {}),
    ...(input.relevance ? { relevance: input.relevance } : {}),
  });
  if (["accepted", "delivered", "delivery_delayed"].includes(r.status)) return { sent: true, held: false };
  if (["queued", "sending", "uncertain"].includes(r.status)) {
    return { sent: false, held: true, error: `Queued — awaiting delivery by the Email Centre (${r.status}); it is sent once, after its checks` };
  }
  return { sent: false, held: false, error: `Email Centre: ${r.status}${r.error ? ` (${r.error})` : ""}` };
}

/** The driver in a held email, with the lock's acceptance when there is one: `who#version#leg#reference`. */
export const driverTag = (who: string, lock: { reference: string; leg: string; version: number } | null) => (lock ? `${who}#${lock.version}#${lock.leg}#${lock.reference}` : who);
function parseDriverTag(tag: string): { reference: string; leg: "outbound" | "return"; version: number } | null {
  const m = /#(\d+)#(outbound|return)#(.+)$/.exec(tag);
  return m ? { version: Number(m[1]), leg: m[2] as "outbound" | "return", reference: m[3] } : null;
}

/** Held driver details: only while this is still the latest driver for the journey. */
export async function driverDetailsStillCurrent(store: KVNamespace, ref: string, env: unknown = {}): Promise<{ ok: boolean; reason?: string }> {
  const at = ref.lastIndexOf("|");
  const jobKey = ref.slice(0, at);
  const who = ref.slice(at + 1);
  const latest = await store.get(`${DRIVER_DETAILS_LATEST_PREFIX}${jobKey}`);
  const changed = { ok: false, reason: "a different driver is now assigned" };
  // Written under the journey lock (#1411): the lock decides too. Unreadable throws, so the email stays held.
  const lock = parseDriverTag(who);
  if (lock && !(await noticeStillCurrent(env as AuthorityEnv, lock))) return changed;
  return latest === who ? { ok: true } : changed;
}

/** Held "driver on the way" / "driver arrived": only while the journey is still at that stage. */
export async function driverStatusStillCurrent(store: KVNamespace, ref: string, env: unknown = {}): Promise<{ ok: boolean; reason?: string }> {
  const [token, kind, version] = ref.split("|");
  const job = await getTrackingJob(store, token);
  if (!job) return { ok: false, reason: "journey not found" };
  if (version) {
    const held = await jobAsHeld(env as AuthorityEnv, job);
    if (!held.confirmed) throw new Error("the driver can't be confirmed");
    if (held.job.assignmentVersion !== Number(version)) return { ok: false, reason: "a different driver is now assigned" };
  }
  const j = job as unknown as Record<string, unknown>;
  if (j.refundedAt) return { ok: false, reason: "journey refunded or cancelled" };
  const status = String(j.journeyStatus ?? "idle");
  if (kind === "arrived") return status === "arrived_pickup" ? { ok: true } : { ok: false, reason: `journey is now ${status}` };
  return status === "tracking" || (status === "idle" && j.sharingActive) ? { ok: true } : { ok: false, reason: `journey is now ${status}` };
}
