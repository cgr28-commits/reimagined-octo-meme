/**
 * Guest Wi-Fi invitation by email through the Email Centre (owner, 13 Dec 2026).
 * One send key per journey leg; a held copy is rechecked (guest_wifi_current) before it goes.
 * No owner copy: this is a short in-journey note and the Email Centre already records it.
 */
import { buildGuestWifiInviteEmail, GUEST_WIFI_EMAIL_RELEVANCE, GUEST_WIFI_EMAIL_TYPE } from "../shared/tap-wifi-email";
import type { TrackingJobRecord } from "../shared/tracking";
import { sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";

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
