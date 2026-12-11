/**
 * The only thing booking code ever does for Flighty flight tracking: flag a booking for a re-check.
 * Kept dependency-free so the booking store can call it without importing the calendar code.
 */
export const dirtyKey = (ref: string) => `flighttrack:dirty:${ref}`;
const DIRTY_TTL = 60 * 60 * 24 * 7;

/**
 * Note that a booking needs its flights re-checked. One KV write, fully caught: this can never
 * fail or slow a booking, payment or confirmation. The calendar work happens later, from the cron.
 */
export async function markFlightTrackingDirty(store: KVNamespace | undefined, paymentReference: string | undefined): Promise<void> {
  try {
    const ref = paymentReference?.trim();
    if (!store || !ref) return;
    await store.put(dirtyKey(ref), new Date().toISOString(), { expirationTtl: DIRTY_TTL });
  } catch {
    // Never let flight tracking interrupt a booking.
  }
}

/** True when a saved booking mentions a flight (so it is worth re-checking) or has legs recorded already. */
export function bookingMentionsFlight(record: { flightNumber?: string; returnFlightNumber?: string }): boolean {
  return Boolean(record.flightNumber?.trim() || record.returnFlightNumber?.trim());
}

