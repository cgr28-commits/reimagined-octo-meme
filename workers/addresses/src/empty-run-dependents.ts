/**
 * Empty Run (Phase 0 safety fix): what happens when the booking that created an empty journey
 * is cancelled.
 *
 * Three small indexes, keyed by the source booking's payment reference:
 *  - unpaid checkouts started at a special price that rests on it;
 *  - short-notice requests at such a price, waiting for the owner's approval;
 *  - confirmed bookings paid at such a price.
 *
 * When the source booking is cancelled:
 *  - every unpaid Stripe payment page started at that special price is closed at once, so a
 *    customer on the card screen can no longer pay it (they see the current price if they
 *    start again). A page already paid or authorised is never touched;
 *  - the owner is alerted once about every request awaiting approval and every confirmed
 *    booking that rested on it. Their prices are never changed here.
 *
 * A discounted payment that completes after its source was cancelled stands at the agreed
 * price, and the owner is alerted at once.
 *
 * Failures are safe and retried: a page that could not be closed, or an alert that could not
 * be sent, puts the source on a retry list that the five-minute cron works through. Alerts are
 * claimed before sending and marked sent only after a successful send, so they are never
 * duplicated and never lost because of one failed attempt.
 *
 * Nothing here ever blocks a cancellation, a payment or a booking.
 */
import { getPendingCheckout, savePendingCheckout } from "./pending-checkout-store";
import {
  expireStripeCheckoutSession,
  isStripeCheckoutId,
  retrieveStripeCheckoutSession,
} from "../shared/stripe-payments";
import { getPaidBookingRecord } from "./paid-booking-store";
import { getShortNoticeByReference } from "./short-notice-store";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { readEmptyRunBookingFields } from "../shared/empty-run-record";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { PaymentOperationBusy, runPaymentOperation } from "./payment-operation";

const INDEX_TTL_SECONDS = 60 * 60 * 24 * 400;
const CLAIM_TTL_SECONDS = 600;
const MAX_ENTRIES = 50;
/** About three hours of five-minute retries. */
export const EMPTY_RUN_MAX_RETRY_ATTEMPTS = 36;
const OWNER_INBOX = "bookings@myairporttaxini.co.uk";

export const emptyRunCheckoutIndexKey = (source: string) => `empty-run:checkouts-by-source:${source.trim()}`;
export const emptyRunRequestIndexKey = (source: string) => `empty-run:requests-by-source:${source.trim()}`;
export const emptyRunBookingIndexKey = (source: string) => `empty-run:bookings-by-source:${source.trim()}`;
export const EMPTY_RUN_RETRY_KEY = "empty-run:source-cancelled-retry";
const alertKey = (source: string, item: string) => `empty-run:source-cancelled-alert:${source.trim()}:${item.trim()}`;

export type EmptyRunDependentsEnv = WorkerEmailEnv &
  OwnerPushEnv & {
    BOOKING_TO_EMAIL?: string;
    /** The existing single-flight coordinator (Durable Object): makes each alert exactly-once. */
    QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace;
  };

type SessionOps = {
  retrieve: (checkoutId: string) => Promise<{ status: "open" | "complete" | "expired" | null }>;
  expire: (checkoutId: string) => Promise<void>;
};
const stripeOps: SessionOps = { retrieve: retrieveStripeCheckoutSession, expire: expireStripeCheckoutSession };

export type EmptyRunDependentsDeps = {
  sessions?: SessionOps;
  sendEmail?: typeof trySendOwnerOperationalEmail;
  push?: typeof notifyOwnerPush;
  now?: () => Date;
};

export type EmptyRunSourceCancelledResult = {
  closedCheckouts: string[];
  failedCheckouts: string[];
  alerted: string[];
  failedAlerts: string[];
};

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

async function addIndex(store: KVNamespace | undefined, key: (source: string) => string, source: unknown, value: string) {
  const s = String(source ?? "").trim();
  if (!store || !s || !value.trim()) return;
  try {
    await addToList(store, key(s), value.trim());
  } catch (error) {
    console.error("[empty-run] index failed", error instanceof Error ? error.message : "");
  }
}

/** Called when a checkout is created at a special price. */
export async function indexEmptyRunCheckout(store: KVNamespace | undefined, source: unknown, checkoutId: string) {
  await addIndex(store, emptyRunCheckoutIndexKey, source, checkoutId);
}

/** Called when a short-notice request is created at a special price. */
export async function indexEmptyRunRequest(store: KVNamespace | undefined, source: unknown, reference: string) {
  await addIndex(store, emptyRunRequestIndexKey, source, reference);
}

function isCancelled(record: { operationalStatus?: string; status?: string } | null | undefined): boolean {
  return Boolean(record && (record.operationalStatus === "cancelled" || record.status === "cancelled"));
}

function money(value: number | undefined | null): string {
  return typeof value === "number" && Number.isFinite(value) ? `£${value.toFixed(2)}` : "—";
}

type RetryEntry = { source: string; attempts: number; firstAt: string };

async function readRetries(store: KVNamespace): Promise<RetryEntry[]> {
  try {
    const raw = await store.get(EMPTY_RUN_RETRY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.source === "string") : [];
  } catch {
    return [];
  }
}

async function scheduleRetry(store: KVNamespace, source: string, now: Date) {
  const list = await readRetries(store);
  if (list.some((e) => e.source === source)) return;
  list.push({ source, attempts: 0, firstAt: now.toISOString() });
  await store.put(EMPTY_RUN_RETRY_KEY, JSON.stringify(list.slice(-MAX_ENTRIES)), { expirationTtl: INDEX_TTL_SECONDS });
}

/**
 * One alert per (source, item), however often it is triggered. Runs inside the existing
 * single-flight coordinator, so two runs at the same moment cannot both send; marked sent only
 * after a send succeeds, so a failed send is retried rather than lost.
 */
async function alertOnce(
  env: EmptyRunDependentsEnv,
  sourceId: string,
  item: string,
  message: { subject: string; body: string; pushTitle: string; pushBody: string },
  deps: EmptyRunDependentsDeps,
): Promise<"sent" | "already" | "failed"> {
  if (!env.QUOTE_LEAD_COORDINATOR) return alertOnceStored(env, sourceId, item, message, deps);
  try {
    const { result, reused } = await runPaymentOperation({
      namespace: env.QUOTE_LEAD_COORDINATOR,
      key: `empty-run-alert:${sourceId}:${item}`,
      run: () => alertOnceStored(env, sourceId, item, message, deps),
      // Only a failed send may be attempted again.
      retrySafe: (outcome) => outcome === "failed",
    });
    return reused ? "already" : result;
  } catch (error) {
    // Another run is sending this alert right now; if it fails, the retry list picks it up.
    if (error instanceof PaymentOperationBusy) return "already";
    return "failed";
  }
}

async function alertOnceStored(
  env: EmptyRunDependentsEnv,
  sourceId: string,
  item: string,
  message: { subject: string; body: string; pushTitle: string; pushBody: string },
  deps: EmptyRunDependentsDeps,
): Promise<"sent" | "already" | "failed"> {
  const store = env.TRACKING_STORE!;
  const key = alertKey(sourceId, item);
  const now = (deps.now ?? (() => new Date()))();
  const existing = await store.get(key);
  if (existing) {
    try {
      const state = JSON.parse(existing) as { state?: string; at?: string };
      if (state.state === "sent") return "already";
      if (state.state === "sending" && now.getTime() - Date.parse(state.at ?? "") < CLAIM_TTL_SECONDS * 1000) return "already";
    } catch {
      return "already";
    }
  }
  await store.put(key, JSON.stringify({ state: "sending", at: now.toISOString() }), { expirationTtl: CLAIM_TTL_SECONDS });
  const sendEmail = deps.sendEmail ?? trySendOwnerOperationalEmail;
  const push = deps.push ?? notifyOwnerPush;
  const email = await sendEmail(env, { to: env.BOOKING_TO_EMAIL?.trim() || OWNER_INBOX, subject: message.subject, body: message.body })
    .catch(() => ({ sent: false }));
  const phone = await push(env, {
    category: "cancellations",
    title: message.pushTitle,
    body: message.pushBody,
    url: "/owner/",
    tag: `empty-run-${sourceId}-${item}`,
  }).catch(() => ({ sent: 0, removed: 0 }));
  if (email.sent || phone.sent > 0) {
    await store.put(key, JSON.stringify({ state: "sent", at: now.toISOString(), email: email.sent, phone: phone.sent }), {
      expirationTtl: INDEX_TTL_SECONDS,
    });
    console.log(JSON.stringify({ event: "empty_run_source_cancelled_alert" }));
    return "sent";
  }
  await store.delete(key);
  return "failed";
}

function bookingAlert(source: PaidBookingRecord | null, sourceId: string, booking: PaidBookingRecord) {
  const bookingRef = String(booking.customerReference || booking.paymentReference || "").trim();
  const sourceRef = String(source?.customerReference || sourceId).trim();
  const fields = readEmptyRunBookingFields(booking);
  return {
    subject: `Empty Run: booking ${sourceRef} cancelled — discounted booking ${bookingRef} stands`,
    body: [
      `Booking ${sourceRef} has been cancelled. It created the empty journey that booking ${bookingRef} was sold into at an Empty Run price.`,
      "",
      `Booking ${bookingRef}: ${booking.tripDate || ""} ${booking.tripTime || ""}, ${booking.pickupLabel || "pickup"} → ${booking.dropoffLabel || "drop-off"}.`,
      `Paid ${money(booking.amount)} (standard fare ${money(fields.emptyRunNormalAmountGbp)}, saving ${money(fields.emptyRunSavingGbp)}).`,
      "",
      "Nothing has been changed for the customer. Their booking and agreed price stand.",
      "Please check your plan for that journey: it may now stand alone.",
    ].join("\n"),
    pushTitle: "Discounted booking now stands alone",
    pushBody: `${sourceRef} was cancelled. ${bookingRef} keeps its agreed price — check your plan.`,
  };
}

/**
 * Called when a booking is confirmed. Records it against its source and alerts the owner at
 * once if the source was cancelled before this payment completed.
 */
export async function recordEmptyRunBookingConfirmed(
  env: EmptyRunDependentsEnv,
  booking: PaidBookingRecord,
  deps: EmptyRunDependentsDeps = {},
): Promise<{ alerted: boolean }> {
  const store = env.TRACKING_STORE;
  const source = String(readEmptyRunBookingFields(booking).emptyRunSourceBookingId ?? "").trim();
  if (!store || !source || !booking.paymentReference) return { alerted: false };
  try {
    await addToList(store, emptyRunBookingIndexKey(source), booking.paymentReference);
    const sourceRecord = await getPaidBookingRecord(store, source).catch(() => null);
    if (isCancelled(sourceRecord)) {
      const outcome = await alertOnce(env, source, booking.paymentReference, bookingAlert(sourceRecord, source, booking), deps);
      if (outcome === "failed") await scheduleRetry(store, source, (deps.now ?? (() => new Date()))());
      return { alerted: outcome === "sent" };
    }
  } catch (error) {
    console.error("[empty-run] booking index failed", error instanceof Error ? error.message : "");
  }
  return { alerted: false };
}

/** Called once when a booking becomes cancelled, and again by the retry cron after a failure. */
export async function onEmptyRunSourceCancelled(
  env: EmptyRunDependentsEnv,
  source: PaidBookingRecord,
  deps: EmptyRunDependentsDeps = {},
): Promise<EmptyRunSourceCancelledResult> {
  const result: EmptyRunSourceCancelledResult = { closedCheckouts: [], failedCheckouts: [], alerted: [], failedAlerts: [] };
  const store = env.TRACKING_STORE;
  const sourceId = String(source.paymentReference ?? "").trim();
  if (!store || !sourceId) return result;
  const sessions = deps.sessions ?? stripeOps;
  const now = (deps.now ?? (() => new Date()))();

  // 1. Unpaid payment pages at a special price resting on this booking: close them.
  for (const checkoutId of await readList(store, emptyRunCheckoutIndexKey(sourceId))) {
    try {
      const pending = await getPendingCheckout(store, checkoutId);
      if (!pending || pending.finalizedAt || pending.paymentReference || pending.supersededAt) continue;
      if (!isStripeCheckoutId(checkoutId)) continue;
      const session = await sessions.retrieve(checkoutId);
      // Paid, card authorised, or already closed: never touched. A payment that completes is
      // confirmed at the agreed price and alerted on through recordEmptyRunBookingConfirmed.
      if (session.status !== "open") continue;
      const stamp = now.toISOString();
      // Quietly: the expiry this causes must not be reported to the owner as a failed payment.
      await savePendingCheckout(store, { ...pending, unsuccessfulEmailSentAt: pending.unsuccessfulEmailSentAt ?? stamp });
      try {
        await sessions.expire(checkoutId);
      } catch (error) {
        // Put the record back exactly as it was, so a retry starts clean.
        await savePendingCheckout(store, pending);
        throw error;
      }
      await savePendingCheckout(store, {
        ...pending,
        unsuccessfulEmailSentAt: pending.unsuccessfulEmailSentAt ?? stamp,
        supersededAt: stamp,
      });
      result.closedCheckouts.push(checkoutId);
    } catch (error) {
      result.failedCheckouts.push(checkoutId);
      console.error("[empty-run] close checkout failed", error instanceof Error ? error.message : "");
    }
  }

  // 2. Short-notice requests at such a price, still waiting for the owner: alert once.
  for (const reference of await readList(store, emptyRunRequestIndexKey(sourceId))) {
    try {
      const request = await getShortNoticeByReference(store, reference);
      if (!request) continue;
      if (request.status !== "SHORT_NOTICE_AWAITING_APPROVAL" && request.status !== "SHORT_NOTICE_ALTERNATIVE_OFFERED") continue;
      const sourceRef = String(source.customerReference || sourceId).trim();
      const outcome = await alertOnce(env, sourceId, `request:${reference}`, {
        subject: `Empty Run: booking ${sourceRef} cancelled — request ${reference} awaiting your approval`,
        body: [
          `Booking ${sourceRef} has been cancelled. It created the empty journey behind the special price on short-notice request ${reference}, which is waiting for your approval.`,
          "",
          `Price on the request: ${money(Number(request.amount))}.`,
          "If you approve, the customer pays that price. If that journey no longer suits your plan, decline it as usual and the card hold is released.",
        ].join("\n"),
        pushTitle: "Check a request before approving",
        pushBody: `${sourceRef} was cancelled. Request ${reference} was priced on its empty journey.`,
      }, deps);
      if (outcome === "sent") result.alerted.push(`request:${reference}`);
      if (outcome === "failed") result.failedAlerts.push(`request:${reference}`);
    } catch (error) {
      result.failedAlerts.push(`request:${reference}`);
      console.error("[empty-run] request alert failed", error instanceof Error ? error.message : "");
    }
  }

  // 3. Confirmed bookings paid at such a price: price stands, alert once.
  for (const reference of await readList(store, emptyRunBookingIndexKey(sourceId))) {
    try {
      const booking = await getPaidBookingRecord(store, reference);
      if (!booking || isCancelled(booking)) continue;
      const outcome = await alertOnce(env, sourceId, reference, bookingAlert(source, sourceId, booking), deps);
      if (outcome === "sent") result.alerted.push(reference);
      if (outcome === "failed") result.failedAlerts.push(reference);
    } catch (error) {
      result.failedAlerts.push(reference);
      console.error("[empty-run] dependent alert failed", error instanceof Error ? error.message : "");
    }
  }

  if (result.failedCheckouts.length || result.failedAlerts.length) await scheduleRetry(store, sourceId, now);
  if (result.closedCheckouts.length || result.alerted.length || result.failedCheckouts.length || result.failedAlerts.length) {
    console.log(JSON.stringify({
      event: "empty_run_source_cancelled",
      closed: result.closedCheckouts.length,
      alerted: result.alerted.length,
      failed: result.failedCheckouts.length + result.failedAlerts.length,
    }));
  }
  return result;
}

/** Five-minute cron: retry what failed. Safe to run any number of times. */
export async function retryEmptyRunSourceActions(
  env: EmptyRunDependentsEnv,
  deps: EmptyRunDependentsDeps = {},
): Promise<{ retried: number; done: number; gaveUp: number }> {
  const out = { retried: 0, done: 0, gaveUp: 0 };
  const store = env.TRACKING_STORE;
  if (!store) return out;
  const list = await readRetries(store);
  if (!list.length) return out;
  const keep: RetryEntry[] = [];
  for (const entry of list) {
    out.retried++;
    const source = await getPaidBookingRecord(store, entry.source).catch(() => null);
    if (!source || !isCancelled(source)) {
      out.done++;
      continue;
    }
    const result = await onEmptyRunSourceCancelled(env, source, deps);
    if (!result.failedCheckouts.length && !result.failedAlerts.length) {
      out.done++;
      continue;
    }
    const attempts = entry.attempts + 1;
    if (attempts >= EMPTY_RUN_MAX_RETRY_ATTEMPTS) {
      out.gaveUp++;
      console.error(JSON.stringify({ event: "empty_run_retry_gave_up", source: entry.source }));
      continue;
    }
    keep.push({ ...entry, attempts });
  }
  // Entries added by this run's own calls are already in `keep` or were finished above.
  await store.put(EMPTY_RUN_RETRY_KEY, JSON.stringify(keep), { expirationTtl: INDEX_TTL_SECONDS });
  return out;
}
