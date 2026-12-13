/**
 * Empty Run (Phase 0 safety fix): what happens when the booking that created an empty journey
 * is cancelled.
 *
 * Two small indexes, keyed by the source booking's payment reference:
 *  - unpaid checkouts started at a special price that rests on it;
 *  - confirmed bookings paid at a special price that rested on it.
 *
 * When the source booking is cancelled:
 *  - every unpaid Stripe payment page started at that special price is closed straight away, so
 *    a customer already on the card screen can no longer pay it (they are shown the current
 *    price if they start again);
 *  - every confirmed discounted booking keeps its agreed price (it is never changed or
 *    cancelled here) and the owner is alerted once by email and phone notification.
 *
 * And when a discounted payment completes after its source was cancelled (the customer paid in
 * the moments before the page closed), the booking stands at its agreed price and the owner is
 * alerted in the same way.
 *
 * Everything here is best effort and never blocks a cancellation, a payment or a booking.
 */
import { getPendingCheckout, savePendingCheckout } from "./pending-checkout-store";
import {
  expireStripeCheckoutSession,
  isStripeCheckoutId,
  retrieveStripeCheckoutSession,
} from "../shared/stripe-payments";
import { getPaidBookingRecord } from "./paid-booking-store";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { readEmptyRunBookingFields } from "../shared/empty-run-record";
import type { PaidBookingRecord } from "../shared/paid-booking-record";

const INDEX_TTL_SECONDS = 60 * 60 * 24 * 400;
const MAX_ENTRIES = 50;
const OWNER_INBOX = "bookings@myairporttaxini.co.uk";

export const emptyRunCheckoutIndexKey = (source: string) => `empty-run:checkouts-by-source:${source.trim()}`;
export const emptyRunBookingIndexKey = (source: string) => `empty-run:bookings-by-source:${source.trim()}`;
const alertKey = (source: string, booking: string) => `empty-run:source-cancelled-alert:${source.trim()}:${booking.trim()}`;

export type EmptyRunDependentsEnv = WorkerEmailEnv & OwnerPushEnv & { BOOKING_TO_EMAIL?: string };

type SessionOps = {
  retrieve: (checkoutId: string) => Promise<{ status: "open" | "complete" | "expired" | null }>;
  expire: (checkoutId: string) => Promise<void>;
};
const stripeOps: SessionOps = { retrieve: retrieveStripeCheckoutSession, expire: expireStripeCheckoutSession };

async function readList(store: KVNamespace, key: string): Promise<string[]> {
  try {
    const raw = await store.get(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map((v) => String(v)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function addToList(store: KVNamespace, key: string, value: string): Promise<void> {
  const list = await readList(store, key);
  if (list.includes(value)) return;
  await store.put(key, JSON.stringify([...list, value].slice(-MAX_ENTRIES)), { expirationTtl: INDEX_TTL_SECONDS });
}

/** Called when a checkout is created at a special price. */
export async function indexEmptyRunCheckout(
  store: KVNamespace | undefined,
  sourceBookingId: string | undefined | null,
  checkoutId: string,
): Promise<void> {
  const source = String(sourceBookingId ?? "").trim();
  if (!store || !source || !checkoutId.trim()) return;
  try {
    await addToList(store, emptyRunCheckoutIndexKey(source), checkoutId.trim());
  } catch (error) {
    console.error("[empty-run] checkout index failed", error instanceof Error ? error.message : "");
  }
}

function isCancelled(record: PaidBookingRecord | null | undefined): boolean {
  return Boolean(record && (record.operationalStatus === "cancelled" || record.status === "cancelled"));
}

function money(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value) ? `£${value.toFixed(2)}` : "—";
}

/** One alert per (source, discounted booking), however many times it is triggered. */
async function alertOwner(
  env: EmptyRunDependentsEnv,
  source: PaidBookingRecord | null,
  sourceId: string,
  booking: PaidBookingRecord,
  deps: { sendEmail?: typeof trySendOwnerOperationalEmail; push?: typeof notifyOwnerPush } = {},
): Promise<boolean> {
  const store = env.TRACKING_STORE;
  if (!store) return false;
  const bookingRef = String(booking.customerReference || booking.paymentReference || "").trim();
  const key = alertKey(sourceId, booking.paymentReference || bookingRef);
  if (await store.get(key)) return false;
  await store.put(key, new Date().toISOString(), { expirationTtl: INDEX_TTL_SECONDS });
  const fields = readEmptyRunBookingFields(booking);
  const sourceRef = String(source?.customerReference || sourceId).trim();
  const subject = `Empty Run: booking ${sourceRef} cancelled — discounted booking ${bookingRef} stands`;
  const body = [
    `Booking ${sourceRef} has been cancelled. It created the empty journey that booking ${bookingRef} was sold into at an Empty Run price.`,
    "",
    `Booking ${bookingRef}: ${booking.tripDate || ""} ${booking.tripTime || ""}, ${booking.pickupLabel || "pickup"} → ${booking.dropoffLabel || "drop-off"}.`,
    `Paid ${money(booking.amount)} (standard fare ${money(fields.emptyRunNormalAmountGbp)}, saving ${money(fields.emptyRunSavingGbp)}).`,
    "",
    "Nothing has been changed for the customer. Their booking and agreed price stand.",
    "Please check your plan for that journey: it may now stand alone.",
  ].join("\n");
  const sendEmail = deps.sendEmail ?? trySendOwnerOperationalEmail;
  const push = deps.push ?? notifyOwnerPush;
  await sendEmail(env, { to: env.BOOKING_TO_EMAIL?.trim() || OWNER_INBOX, subject, body }).catch(() => undefined);
  await push(env, {
    category: "cancellations",
    title: "Discounted booking now stands alone",
    body: `${sourceRef} was cancelled. ${bookingRef} keeps its agreed price — check your plan.`,
    url: "/owner/",
    tag: `empty-run-source-${sourceId}`,
  }).catch(() => undefined);
  console.log(JSON.stringify({ event: "empty_run_source_cancelled_alert" }));
  return true;
}

/**
 * Called when a booking is confirmed. Records it against its source, and alerts the owner at once
 * if the source was cancelled before this payment completed.
 */
export async function recordEmptyRunBookingConfirmed(
  env: EmptyRunDependentsEnv,
  booking: PaidBookingRecord,
  deps: { sendEmail?: typeof trySendOwnerOperationalEmail; push?: typeof notifyOwnerPush } = {},
): Promise<{ alerted: boolean }> {
  const store = env.TRACKING_STORE;
  const source = String(readEmptyRunBookingFields(booking).emptyRunSourceBookingId ?? "").trim();
  if (!store || !source || !booking.paymentReference) return { alerted: false };
  try {
    await addToList(store, emptyRunBookingIndexKey(source), booking.paymentReference);
    const sourceRecord = await getPaidBookingRecord(store, source).catch(() => null);
    if (isCancelled(sourceRecord)) {
      return { alerted: await alertOwner(env, sourceRecord, source, booking, deps) };
    }
  } catch (error) {
    console.error("[empty-run] booking index failed", error instanceof Error ? error.message : "");
  }
  return { alerted: false };
}

/** Called once when a booking becomes cancelled. */
export async function onEmptyRunSourceCancelled(
  env: EmptyRunDependentsEnv,
  source: PaidBookingRecord,
  deps: {
    sessions?: SessionOps;
    sendEmail?: typeof trySendOwnerOperationalEmail;
    push?: typeof notifyOwnerPush;
  } = {},
): Promise<{ closedCheckouts: string[]; alertedBookings: string[] }> {
  const result = { closedCheckouts: [] as string[], alertedBookings: [] as string[] };
  const store = env.TRACKING_STORE;
  const sourceId = String(source.paymentReference ?? "").trim();
  if (!store || !sourceId) return result;
  const sessions = deps.sessions ?? stripeOps;

  // 1. Unpaid payment pages at a special price resting on this booking: close them.
  for (const checkoutId of await readList(store, emptyRunCheckoutIndexKey(sourceId))) {
    try {
      const pending = await getPendingCheckout(store, checkoutId);
      if (!pending || pending.finalizedAt || pending.paymentReference || pending.supersededAt) continue;
      if (!isStripeCheckoutId(checkoutId)) continue;
      const session = await sessions.retrieve(checkoutId);
      if (session.status !== "open") continue; // paid, card held or already closed: leave alone
      const stamp = new Date().toISOString();
      // Recorded first, so Stripe's "expired" event is not reported to the owner as a failed payment.
      await savePendingCheckout(store, {
        ...pending,
        supersededAt: stamp,
        unsuccessfulEmailSentAt: pending.unsuccessfulEmailSentAt ?? stamp,
      });
      await sessions.expire(checkoutId);
      result.closedCheckouts.push(checkoutId);
    } catch (error) {
      console.error("[empty-run] close checkout failed", error instanceof Error ? error.message : "");
    }
  }

  // 2. Confirmed bookings paid at a special price resting on this booking: price stands, alert.
  for (const reference of await readList(store, emptyRunBookingIndexKey(sourceId))) {
    try {
      const booking = await getPaidBookingRecord(store, reference);
      if (!booking || isCancelled(booking)) continue;
      if (await alertOwner(env, source, sourceId, booking, deps)) result.alertedBookings.push(reference);
    } catch (error) {
      console.error("[empty-run] dependent alert failed", error instanceof Error ? error.message : "");
    }
  }
  if (result.closedCheckouts.length || result.alertedBookings.length) {
    console.log(JSON.stringify({ event: "empty_run_source_cancelled", closed: result.closedCheckouts.length, alerted: result.alertedBookings.length }));
  }
  return result;
}
