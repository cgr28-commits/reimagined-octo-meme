/**
 * Email Centre wiring for index.ts: booking lookup for the preview panel and the
 * owner alert path. Kept apart so index.ts only gains a few guarded lines.
 */
import { getBespokeQuoteState } from "./bespoke-quote-handlers";
import { toBespokeQuoteOwnerSummary } from "../shared/bespoke-quote";
import { getPaidBookingRecord, getPaidBookingRecordByCustomerReference } from "./paid-booking-store";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import type { EmailCentreDeps, EmailCentreEnv } from "./email-centre";
import { BUSINESS_MAILBOX } from "../shared/business-email";

/** Customer-safe booking summary for the Email Centre preview (owner-only route). */
export async function emailCentreBookingLookup(
  env: EmailCentreEnv & { BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace; TRACKING_STORE?: KVNamespace },
  ref: string,
): Promise<Record<string, unknown> | null> {
  const store = env.TRACKING_STORE;
  if (!store) return null;
  if (/^MATNI-BQ-/i.test(ref) && env.BESPOKE_QUOTE_COORDINATOR) {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, ref.toUpperCase());
    return state.record ? { kind: "quotation", ...toBespokeQuoteOwnerSummary(state.record), bookingReference: state.record.bookingReference } : null;
  }
  const paid = /^MAT-/i.test(ref) ? await getPaidBookingRecordByCustomerReference(store, ref) : await getPaidBookingRecord(store, ref);
  if (!paid) return null;
  return {
    kind: "booking",
    customerReference: paid.customerReference,
    paymentReference: paid.paymentReference,
    customerName: paid.customerName,
    tripLabel: paid.tripLabel,
    pickup: paid.pickupLabel,
    dropoff: paid.dropoffLabel,
    date: paid.tripDate,
    time: paid.tripTime,
    amountPaid: paid.amountPaidLabel,
    status: paid.status,
  };
}

export function emailCentreDeps(env: WorkerEmailEnv): EmailCentreDeps & { bookingLookup: typeof emailCentreBookingLookup } {
  return {
    bookingLookup: emailCentreBookingLookup,
    alertOwner: (_e, alert) =>
      trySendOwnerOperationalEmail(env, { to: env.BOOKING_NOTIFICATION_EMAIL?.trim() || BUSINESS_MAILBOX, subject: alert.subject, body: alert.body }),
  };
}
