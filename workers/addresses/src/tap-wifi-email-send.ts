/**
 * Guest Wi-Fi invitation by email through the Email Centre (owner, 13 Dec 2026).
 * One send key per journey leg; a held copy is rechecked (guest_wifi_current) before it goes.
 * No owner copy: this is a short in-journey note and the Email Centre already records it.
 */
import { buildGuestWifiInviteEmail, GUEST_WIFI_EMAIL_RELEVANCE, GUEST_WIFI_EMAIL_TYPE } from "../shared/tap-wifi-email";
import type { TrackingJobRecord } from "../shared/tracking";
import { emailCentreEnabled, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import { BUSINESS_MAILBOX } from "../shared/business-email";

export async function sendGuestWifiEmailViaCentre(
  env: EmailCentreEnv,
  deps: EmailCentreDeps,
  input: { sendKey: string; to: string; toName?: string; ref?: string; job: TrackingJobRecord },
): Promise<{ status: string; error?: string }> {
  const result = await sendCentralEmail(env, deps, {
    sendKey: input.sendKey,
    type: GUEST_WIFI_EMAIL_TYPE,
    to: input.to,
    ...(input.toName ? { toName: input.toName } : {}),
    ...(input.ref ? { ref: input.ref } : {}),
    email: buildGuestWifiInviteEmail({
      customerName: input.job.customerName,
      pickupLabel: input.job.pickupLabel,
      dropoffLabel: input.job.dropoffLabel,
    }),
    ownerCopy: false,
    relevance: { kind: GUEST_WIFI_EMAIL_RELEVANCE, ref: input.job.token },
  });
  return { status: result.status, ...(result.error ? { error: result.error } : {}) };
}

/**
 * Owner-approved controlled test (13 Dec 2026): the real Wi-Fi invitation, through the live Email
 * Centre and Resend, to the business mailbox ONLY (fixed here; never a customer, never an input).
 * Marked as a test in the Email Centre. One per minute (send key), sample journey details.
 */
export async function sendGuestWifiTestEmail(
  env: EmailCentreEnv,
  deps: EmailCentreDeps,
  now: Date = new Date(),
): Promise<{ ok: boolean; status: string; to: string; error?: string }> {
  if (!emailCentreEnabled(env)) return { ok: false, status: "email_centre_off", to: BUSINESS_MAILBOX };
  const minute = now.toISOString().slice(0, 16).replace(/[^0-9]/g, "");
  const result = await sendCentralEmail(env, deps, {
    sendKey: `guest-wifi-test-${minute}`,
    type: GUEST_WIFI_EMAIL_TYPE,
    to: BUSINESS_MAILBOX,
    toName: "My Airport Taxi NI",
    ref: "TEST",
    email: buildGuestWifiInviteEmail({
      customerName: "Colin",
      pickupLabel: "Belfast International Airport",
      dropoffLabel: "Glengormley",
    }),
    ownerCopy: false,
    isTest: true,
  });
  const ok = ["accepted", "delivered", "delivery_delayed", "queued", "sending"].includes(result.status);
  return { ok, status: result.status, to: BUSINESS_MAILBOX, ...(result.error ? { error: result.error } : {}) };
}
