/**
 * Cancelling a booking paid at a Smart Journey fare, with a full refund (rehearsal for #1485). The Worker's own refund route
 * and coordinator, against the repository's stand-in for Stripe. Fictional booking; no network; no real refund.
 */
import assert from "node:assert/strict";
import worker from "../workers/addresses/src/index";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { booking, calendarEvents, env, fake, KV, OWNER, stripe } from "./unsuccessful-pickup-fakes";

const smartJourney = { offerId: "test", priceGbp: 187, normalFareGbp: 233, savingGbp: 46, requestedTime: "13:00", pickupDate: "2026-12-10", pickupTime: "13:00", driveKey: "start>test" };
const refund = async (ref: string, key: string) => {
  const r = await (worker as unknown as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request("https://internal.invalid/bookings/refund", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER }, body: JSON.stringify({ paymentReference: ref, actionKind: "cancel_full_refund", confirmOwnerKey: OWNER, reason: "Test", ownerNotes: "Made-up", notes: "Made-up", idempotencyKey: key }) }),
    env, { waitUntil(p: Promise<unknown>) { void p.catch(() => undefined); }, passThroughOnException() {} });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
async function main() {
  const b = await booking({ amount: 187, totalFare: 187, onlineAmountPaid: 187, paymentMethod: "FULL_ONLINE", smartJourney });
  const first = await refund(b.ref, "test-refund-once");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.refundAmountValue, 187);
  assert.deepEqual(fake.stripeRefunds, [{ pi: b.pi, amount: 18700 }], "exactly what was paid: never the £233 normal fare");
  console.log("PASS the full refund is the £187 paid, once, never the £233 normal fare");
  await refund(b.ref, "test-refund-once");
  await refund(b.ref, "test-refund-again");
  assert.equal(stripe.get(b.pi)!.refunded, 18700);
  assert.equal(fake.stripeRefunds.length, 1);
  console.log("PASS pressed again, with the same request or a new one: nothing more is refunded");
  const after = (await getPaidBookingRecord(KV, b.ref))!;
  assert.equal(after.operationalStatus, "cancelled");
  assert.equal(after.amountRefunded, 187);
  assert.equal(after.smartJourney?.normalFareGbp, 233, "the record of what was agreed is kept");
  assert.match(JSON.stringify(calendarEvents.get(b.ids[0]!)), /cancel/i, "the diary entry shows it");
  console.log("PASS the booking and its diary entry show it cancelled");
  console.log("\nAll Smart Journey refund checks passed. Fictional booking; no network, no real refund.");
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
