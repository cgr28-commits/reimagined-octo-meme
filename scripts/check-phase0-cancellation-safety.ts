/**
 * Phase 0 (Empty Run safety fix): what happens when the booking that created an empty journey is
 * cancelled, at every stage of a discounted customer's payment, including failures.
 *
 * Isolated: in-memory storage; Stripe, email and phone notifications are stand-ins injected into
 * the module. Nothing live is contacted. The end-to-end versions of the main cases (real quote,
 * payment and confirmation code) are in check-phase0-special-price-safety.ts sections 3i–3k.
 */
import assert from "node:assert/strict";
import {
  EMPTY_RUN_MAX_RETRY_ATTEMPTS,
  EMPTY_RUN_RETRY_KEY,
  emptyRunBookingIndexKey,
  emptyRunCheckoutIndexKey,
  emptyRunRequestIndexKey,
  onEmptyRunSourceCancelled,
  recordEmptyRunBookingConfirmed,
  retryEmptyRunSourceActions,
  type EmptyRunDependentsDeps,
} from "../workers/addresses/src/empty-run-dependents";
import { getPendingCheckout, savePendingCheckout, type PendingCheckoutRecord } from "../workers/addresses/src/pending-checkout-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { shortNoticeRefKey } from "../shared/short-notice-booking";
import type { PaidBookingRecord } from "../shared/paid-booking-record";

const SOURCE = "SRC-PAY-1";
const map = new Map<string, string>();
const kv = {
  async get(key: string, type?: string) {
    const v = map.get(key);
    return v == null ? null : type === "json" ? JSON.parse(v) : v;
  },
  async put(key: string, value: string) {
    map.set(key, value);
  },
  async delete(key: string) {
    map.delete(key);
  },
  async list(options: { prefix?: string } = {}) {
    return { keys: [...map.keys()].filter((k) => !options.prefix || k.startsWith(options.prefix)).map((name) => ({ name })), list_complete: true };
  },
} as unknown as KVNamespace;
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";
const env: Record<string, unknown> = { TRACKING_STORE: kv, BOOKING_TO_EMAIL: "owner@example.invalid", QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator() };

// Stand-ins, with switches to make them fail.
const session = new Map<string, "open" | "complete" | "expired">();
const expired: string[] = [];
let expireFails = false;
let retrieveFails = false;
const emails: string[] = [];
let emailFails = false;
const pushes: string[] = [];
let clock = Date.parse("2026-12-14T10:00:00Z");
const deps: EmptyRunDependentsDeps = {
  sessions: {
    async retrieve(id) {
      if (retrieveFails) throw new Error("Stripe unreachable");
      return { status: session.get(id) ?? null };
    },
    async expire(id) {
      if (expireFails) throw new Error("Stripe refused");
      expired.push(id);
      session.set(id, "expired");
    },
  },
  async sendEmail(_env, payload) {
    if (emailFails) return { sent: false, error: "provider down" };
    emails.push(payload.subject);
    return { sent: true };
  },
  async push(_env, notice) {
    pushes.push(notice.title);
    return { sent: 0, removed: 0 }; // no phone subscribed: email alone decides
  },
  now: () => new Date(clock),
};

function booking(reference: string, extra: Partial<PaidBookingRecord> = {}): PaidBookingRecord {
  return {
    paymentReference: reference,
    customerReference: reference.replace("PAY", "MAT"),
    checkoutId: `co-${reference}`,
    amount: 185,
    currency: "GBP",
    amountPaidLabel: "£185.00",
    originalAmount: 185,
    amountRefunded: 0,
    customerName: "Isolated Customer",
    customerEmail: "customer@example.invalid",
    mobileNumber: "07700900123",
    tripLabel: "Airport drop-off",
    pickupLabel: "Belfast",
    dropoffLabel: "Dublin Airport",
    tripDate: "2031-03-12",
    tripTime: "14:00",
    status: "paid",
    operationalStatus: "confirmed",
    paidAt: "2026-12-13T10:00:00Z",
    ...extra,
  } as PaidBookingRecord;
}
const discounted = (reference: string) =>
  booking(reference, {
    amount: 208,
    emptyRunSavingGbp: 66,
    emptyRunNormalAmountGbp: 274,
    emptyRunSourceBookingId: SOURCE,
    emptyRunChannel: "website",
  } as Partial<PaidBookingRecord>);
const source = () => booking(SOURCE, { customerReference: "MAT-SRC" });
const cancelledSource = () => booking(SOURCE, { customerReference: "MAT-SRC", operationalStatus: "cancelled", status: "cancelled" } as Partial<PaidBookingRecord>);

async function checkout(id: string, state: "open" | "complete" | "expired" | null, extra: Partial<PendingCheckoutRecord> = {}) {
  await savePendingCheckout(kv, {
    checkoutId: id,
    checkoutReference: `ref-${id}`,
    amount: 208,
    booking: { customerEmail: "customer@example.invalid", emptyRunSourceBookingId: SOURCE } as never,
    createdAt: "2026-12-14T09:55:00Z",
    ...extra,
  } as PendingCheckoutRecord);
  if (state) session.set(id, state);
  const list = JSON.parse(map.get(emptyRunCheckoutIndexKey(SOURCE)) ?? "[]") as string[];
  map.set(emptyRunCheckoutIndexKey(SOURCE), JSON.stringify([...new Set([...list, id])]));
}

function reset() {
  map.clear();
  env.QUOTE_LEAD_COORDINATOR = isolatedPaymentCoordinator();
  session.clear();
  expired.length = 0;
  emails.length = 0;
  pushes.length = 0;
  expireFails = retrieveFails = emailFails = false;
  clock += 3_600_000;
}
const retries = () => JSON.parse(map.get(EMPTY_RUN_RETRY_KEY) ?? "[]") as Array<{ source: string; attempts: number }>;

async function main() {
  console.error = () => undefined;
  const log = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("{")) return;
    log(...args);
  };

  // 1. Cancellation before checkout: nothing has been started, so there is nothing to close and
  // nobody to alert. (The customer's later payment attempt is refused by the special-price check:
  // check-phase0-special-price-safety section 3, "source cancelled".)
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  let r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r, { closedCheckouts: [], failedCheckouts: [], alerted: [], failedAlerts: [] });
  assert.equal(emails.length, 0);
  console.log("OK  1 cancellation before checkout: nothing to close, nothing sent");

  // 2. Cancellation while the customer is entering card details: their open page is closed.
  reset();
  await checkout("cs_test_card", "open");
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.closedCheckouts, ["cs_test_card"]);
  assert.deepEqual(expired, ["cs_test_card"]);
  const closed = await getPendingCheckout(kv, "cs_test_card");
  assert.ok(closed?.supersededAt, "marked closed");
  assert.ok(closed?.unsuccessfulEmailSentAt, "the expiry is not reported to you as a failed payment");
  assert.equal(retries().length, 0);
  console.log("OK  2 cancellation while entering card details: page closed at Stripe");

  // 3. Cancellation during payment processing: Stripe will not close a page whose payment is
  // under way. Nothing is marked closed, the attempt is retried, and if the payment completes the
  // booking stands at the agreed price with an alert (case 4 / 5).
  reset();
  await checkout("cs_test_processing", "open");
  expireFails = true;
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.failedCheckouts, ["cs_test_processing"]);
  const untouched = await getPendingCheckout(kv, "cs_test_processing");
  assert.equal(untouched?.supersededAt, undefined, "not marked closed when Stripe refused");
  assert.equal(untouched?.unsuccessfulEmailSentAt, undefined, "record put back exactly as it was");
  assert.deepEqual(retries().map((e) => e.source), [SOURCE], "queued for retry");
  // The payment then completes: Stripe reports the page complete. The retry leaves it alone.
  session.set("cs_test_processing", "complete");
  expireFails = false;
  await savePaidBookingRecord(kv, cancelledSource());
  const retry = await retryEmptyRunSourceActions(env as never, deps);
  assert.equal(retry.done, 1);
  assert.equal(retries().length, 0);
  assert.equal(expired.length, 0, "a completed payment is never expired");
  // Confirmation of that payment: price stands, one alert.
  const paidDuringProcessing = discounted("PAY-PROC");
  await savePaidBookingRecord(kv, paidDuringProcessing);
  assert.deepEqual(await recordEmptyRunBookingConfirmed(env as never, paidDuringProcessing, deps), { alerted: true });
  assert.equal(emails.length, 1);
  assert.equal((await getPaidBookingRecord(kv, "PAY-PROC"))?.amount, 208, "agreed price stands");
  console.log("OK  3 cancellation during payment processing: not forced closed, retried, payment honoured with one alert");

  // 4. Payment completed immediately before the cancellation: booking confirmed first, source
  // cancelled after. Its page is complete (never touched); one alert; price stands.
  reset();
  await savePaidBookingRecord(kv, source());
  const paidFirst = discounted("PAY-FIRST");
  await savePaidBookingRecord(kv, paidFirst);
  await checkout("cs_test_paidfirst", "complete", { finalizedAt: "2026-12-14T09:58:00Z", paymentReference: "PAY-FIRST" });
  assert.deepEqual(await recordEmptyRunBookingConfirmed(env as never, paidFirst, deps), { alerted: false }, "source still confirmed: no alert yet");
  await savePaidBookingRecord(kv, cancelledSource());
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.alerted, ["PAY-FIRST"]);
  assert.equal(expired.length, 0);
  assert.equal(emails.length, 1);
  assert.match(emails[0]!, /discounted booking MAT-FIRST stands/);
  const stillPaid = await getPaidBookingRecord(kv, "PAY-FIRST");
  assert.equal(stillPaid?.amount, 208);
  assert.equal(stillPaid?.operationalStatus, "confirmed");
  console.log("OK  4 payment completed just before cancellation: booking and price stand, one alert");

  // 5. Card authorised, awaiting your approval (short-notice hold): the authorised page is never
  // touched; you are alerted before approving; approving later confirms at the agreed price, and
  // the confirmation does not alert a second time for the same request.
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  await checkout("cs_test_hold", "complete");
  map.set(shortNoticeRefKey("SN-1"), JSON.stringify({ reference: "SN-1", paymentToken: "t", status: "SHORT_NOTICE_AWAITING_APPROVAL", amount: 208 }));
  map.set(emptyRunRequestIndexKey(SOURCE), JSON.stringify(["SN-1"]));
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.alerted, ["request:SN-1"]);
  assert.equal(expired.length, 0, "an authorised card is never touched");
  assert.match(emails[0]!, /request SN-1 awaiting your approval/);
  // A request you already declined is not alerted on.
  map.set(shortNoticeRefKey("SN-2"), JSON.stringify({ reference: "SN-2", paymentToken: "t", status: "SHORT_NOTICE_DECLINED", amount: 208 }));
  map.set(emptyRunRequestIndexKey(SOURCE), JSON.stringify(["SN-1", "SN-2"]));
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.alerted, [], "SN-1 already alerted, SN-2 declined");
  console.log("OK  5 authorisation awaiting your approval: card untouched, you are alerted once before approving");

  // 6. Duplicate and delayed payment confirmations (webhooks): the same booking confirmed twice,
  // or long after the cancellation, alerts exactly once.
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  const late = discounted("PAY-LATE");
  await savePaidBookingRecord(kv, late);
  clock += 6 * 3_600_000; // delayed by hours
  assert.deepEqual(await recordEmptyRunBookingConfirmed(env as never, late, deps), { alerted: true });
  assert.deepEqual(await recordEmptyRunBookingConfirmed(env as never, late, deps), { alerted: false });
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.alerted, []);
  assert.equal(emails.length, 1);
  assert.deepEqual(JSON.parse(map.get(emptyRunBookingIndexKey(SOURCE))!), ["PAY-LATE"], "recorded once");
  console.log("OK  6 duplicate and delayed confirmations: one alert, recorded once");

  // 7. Failure to close a Stripe page (Stripe unreachable, then Stripe refusing): retried by the
  // five-minute cron until it works; gives up after about three hours, by which time a page left
  // open has expired on its own or been paid (and alerted on).
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  await checkout("cs_test_flaky", "open");
  retrieveFails = true;
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.failedCheckouts, ["cs_test_flaky"]);
  retrieveFails = false;
  expireFails = true;
  assert.equal((await retryEmptyRunSourceActions(env as never, deps)).done, 0);
  assert.equal(retries()[0]!.attempts, 1);
  expireFails = false;
  assert.equal((await retryEmptyRunSourceActions(env as never, deps)).done, 1);
  assert.deepEqual(expired, ["cs_test_flaky"]);
  assert.equal(retries().length, 0);
  // Never succeeding: stops after the limit.
  await checkout("cs_test_stuck", "open");
  expireFails = true;
  await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  let gaveUp = 0;
  for (let i = 0; i < EMPTY_RUN_MAX_RETRY_ATTEMPTS + 2; i++) gaveUp += (await retryEmptyRunSourceActions(env as never, deps)).gaveUp;
  assert.equal(gaveUp, 1);
  assert.equal(retries().length, 0);
  console.log("OK  7 failure to close a Stripe page: put back, retried every five minutes, then stops");

  // 8. Failure to send your notification: not marked sent, retried, sent once when it works.
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  const stands = discounted("PAY-STANDS");
  await savePaidBookingRecord(kv, stands);
  map.set(emptyRunBookingIndexKey(SOURCE), JSON.stringify(["PAY-STANDS"]));
  emailFails = true;
  r = await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(r.failedAlerts, ["PAY-STANDS"]);
  assert.equal(emails.length, 0);
  assert.equal(retries().length, 1);
  emailFails = false;
  await retryEmptyRunSourceActions(env as never, deps);
  assert.equal(emails.length, 1, "sent on retry");
  await retryEmptyRunSourceActions(env as never, deps);
  await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.equal(emails.length, 1, "never twice");
  // Two runs at the same moment: the second sees the claim and does not send.
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  await savePaidBookingRecord(kv, stands);
  map.set(emptyRunBookingIndexKey(SOURCE), JSON.stringify(["PAY-STANDS"]));
  const [a, b] = await Promise.all([
    onEmptyRunSourceCancelled(env as never, cancelledSource(), deps),
    onEmptyRunSourceCancelled(env as never, cancelledSource(), deps),
  ]);
  assert.equal(a.alerted.length + b.alerted.length, 1, "one of two simultaneous runs sends");
  assert.equal(emails.length, 1);
  console.log("OK  8 failure to send your notification: retried, sent once; simultaneous runs send once");

  // 9. Repeated cancellation events: nothing is closed or sent twice.
  reset();
  await savePaidBookingRecord(kv, cancelledSource());
  await checkout("cs_test_once", "open");
  await savePaidBookingRecord(kv, stands);
  map.set(emptyRunBookingIndexKey(SOURCE), JSON.stringify(["PAY-STANDS"]));
  for (let i = 0; i < 5; i++) await onEmptyRunSourceCancelled(env as never, cancelledSource(), deps);
  assert.deepEqual(expired, ["cs_test_once"]);
  assert.equal(emails.length, 1);
  // A source that is no longer cancelled (reinstated) drops off the retry list without action.
  map.set(EMPTY_RUN_RETRY_KEY, JSON.stringify([{ source: SOURCE, attempts: 0, firstAt: "x" }]));
  await savePaidBookingRecord(kv, source());
  const before = emails.length;
  assert.equal((await retryEmptyRunSourceActions(env as never, deps)).done, 1);
  assert.equal(emails.length, before);
  console.log("OK  9 repeated cancellation events: closed once, alerted once");

  // The customer's booking is never changed by any of this.
  for (const ref of ["PAY-PROC", "PAY-FIRST", "PAY-LATE", "PAY-STANDS"]) {
    const record = await getPaidBookingRecord(kv, ref);
    if (record) {
      assert.equal(record.amount, 208, `${ref} keeps its agreed price`);
      assert.notEqual(record.operationalStatus, "cancelled");
    }
  }
  console.log("All Phase 0 cancellation safety checks passed.");
}

main().catch((error) => {
  console.error = (globalThis as { __err?: typeof console.error }).__err ?? process.stderr.write.bind(process.stderr);
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
