/**
 * Owner "Resend confirmation" (PR #1207 review, 16 Dec 2026): a rolling 2-minute window per booking.
 *
 * The first resend claims an atomic, time-limited hold on its own Durable Object (QuoteLeadCoordinator
 * "hold"). Any further resend of the same booking's confirmation within 2 minutes of that claim is
 * refused without sending. The window is measured from the moment of the claim, not a clock bucket, so
 * taps at 12:01:59 and 12:02:00 can never both send.
 *
 * Only the owner's manual resend uses this. Confirmations sent for an amendment are never held back.
 */
import { coordinatorHold } from "./quote-lead-coordinator";

export const CONFIRMATION_RESEND_WINDOW_SECONDS = 120;

export function confirmationResendHoldName(paymentReference: string): string {
  return `updated-confirmation-resend:${paymentReference.trim()}`.slice(0, 480);
}

export type ResendWindowEnv = { QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace };

/**
 * "claimed": this resend may send. "recent": another resend of this confirmation was sent less than
 * 2 minutes ago — do not send. "unavailable": the hold is not bound (tests / local dev only).
 */
export async function claimConfirmationResendWindow(
  env: ResendWindowEnv,
  paymentReference: string,
): Promise<"claimed" | "recent" | "unavailable"> {
  const ns = env.QUOTE_LEAD_COORDINATOR;
  if (!ns) return "unavailable";
  return (await coordinatorHold(ns, confirmationResendHoldName(paymentReference), CONFIRMATION_RESEND_WINDOW_SECONDS)) ? "claimed" : "recent";
}

export const CONFIRMATION_RESENT_RECENTLY_MESSAGE =
  "This confirmation was re-sent less than 2 minutes ago, so it was not sent again. Wait 2 minutes if you really need to send it once more.";
