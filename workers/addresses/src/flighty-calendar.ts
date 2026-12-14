/**
 * Booking-side hooks for Flighty flight tracking.
 *
 * Booking, edit, refund and cancellation code calls these when a booking changes. They no longer
 * touch Google Calendar themselves: each just flags the booking for a re-check, which the cron
 * (or the Owner Dashboard "Sync now") then applies to the dedicated
 * "My Airport Taxi NI – Flight Tracking" calendar — see flight-tracking.ts.
 *
 * This replaces the earlier approach that wrote flight-shaped entries into the job diary with the
 * customer's name and the payment reference in them (switched off since Nov 2026).
 */
import { markFlightTrackingDirty } from "./flight-tracking";

export { airportForLabel } from "../shared/flight-tracking";

type HookEnv = { TRACKING_STORE?: KVNamespace };

/** Flag a booking for a flight re-check after its flights, dates or cancellation state changed. Never throws. */
export async function resyncFlightyFlightEvents(
  env: HookEnv,
  record: { paymentReference?: string },
): Promise<{ created: number; error?: string }> {
  await markFlightTrackingDirty(env.TRACKING_STORE, record.paymentReference);
  return { created: 0 };
}

/**
 * Flag a booking whose flights may no longer be needed (cancelled, refunded, leg cancelled).
 * The re-check reads the booking itself, so the whole booking or one leg is handled the same way.
 */
export async function removeFlightyFlightEvents(
  env: HookEnv,
  paymentReference: string,
  _leg?: "outbound" | "return",
): Promise<{ removed: number; error?: string }> {
  await markFlightTrackingDirty(env.TRACKING_STORE, paymentReference);
  return { removed: 0 };
}
