/**
 * Email migration stage 3 (owner order, 8 Dec 2026): the paid airport booking confirmation and
 * receipt through the Email Centre once "paid_confirmation" is a live type. Called from the one
 * hook in finalize-paid-checkout.ts; otherwise the existing sender runs exactly as before.
 *
 * One confirmation per payment (send key = payment reference): a repeat finalize, a recovery
 * cron or a webhook retry never sends a second copy. A held confirmation is re-checked before it
 * is sent (never after the booking was cancelled). It has no time limit, so a customer always gets
 * their receipt, even if it was held past the pickup time.
 */
import type { PaidBookingReceipt } from "../shared/booking-notifications";
import { buildPaidConfirmationBrandedEmail, PAID_CONFIRMATION_EMAIL_TYPE } from "../shared/paid-confirmation-branded";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import { getPaidBookingRecord } from "./paid-booking-store";

export const PAID_BOOKING_ACTIVE_RELEVANCE = "paid_booking_active";

export function paidConfirmationRoutesToEmailCentre(env: unknown, to: string): boolean {
  return routeToEmailCentre(env as EmailCentreEnv, PAID_CONFIRMATION_EMAIL_TYPE, { to, isTest: false });
}

export async function sendPaidConfirmationViaEmailCentre(
  env: unknown,
  input: { receipt: PaidBookingReceipt; manageUrl?: string; paymentReference: string; to: string; toName?: string },
  deps: EmailCentreDeps = {},
): Promise<{ sent: boolean; error?: string }> {
  const centreEnv = env as EmailCentreEnv;
  const r = await sendCentralEmail(centreEnv, deps, {
    sendKey: `paid-confirmation-${input.paymentReference}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 120),
    type: PAID_CONFIRMATION_EMAIL_TYPE,
    to: input.to,
    ...(input.toName ? { toName: input.toName } : {}),
    ref: input.receipt.customerReference?.trim().toUpperCase() || input.paymentReference,
    email: buildPaidConfirmationBrandedEmail(input.receipt, "My Airport Taxi NI", input.manageUrl ? { manageUrl: input.manageUrl } : {}),
    // Hidden copy to the mailbox, as the existing confirmation has.
    ownerCopy: true,
    // No time limit: the receipt is useful even after the journey, so a held confirmation is
    // still sent once (unless the booking was cancelled meanwhile).
    relevance: { kind: PAID_BOOKING_ACTIVE_RELEVANCE, ref: input.paymentReference },
  });
  // Reported as sent only when the provider accepted it. Queued, sending, uncertain, failed,
  // needs_review and skipped are never reported as sent.
  if (["accepted", "delivered", "delivery_delayed"].includes(r.status)) return { sent: true };
  // Held (queued / sending / uncertain): the Email Centre sends it once, after its checks.
  if (["queued", "sending", "uncertain"].includes(r.status)) return { sent: false, error: `Email Centre: ${r.status} — check the Email Centre before resending` };
  return { sent: false, error: `Email Centre: ${r.status}${r.error ? ` (${r.error})` : ""}` };
}

/** Relevance re-check for a held confirmation (email-centre-wiring.ts). */
export async function paidBookingStillActive(store: KVNamespace, paymentReference: string): Promise<{ ok: boolean; reason?: string }> {
  const record = await getPaidBookingRecord(store, paymentReference);
  if (!record) return { ok: false, reason: "booking not found" };
  if (record.operationalStatus === "unsuccessful_pickup") return { ok: false, reason: "booking closed" };
  if (record.cancelledAt) return { ok: false, reason: "booking cancelled" };
  return { ok: true };
}
