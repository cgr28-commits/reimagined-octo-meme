/**
 * "Paid another way": recording money already paid outside Stripe after a refund failed.
 * Real Worker code, in-memory storage, fake Stripe. Invented bookings only; nothing leaves the process.
 * Run: npx tsx scripts/check-paid-another-way.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildOwnerFinancialSummary } from "../shared/owner-financial-summary";
import { owedAfterFailures } from "../shared/paid-another-way";
import { refundProgressOf } from "../shared/refund-status";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handlePaidAnotherWayRequest, handleRefundRequest, handleRefundStatusRequest } from "../workers/addresses/src/refund-handlers";
import { handleUnsuccessfulPickupRequest, type UnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups";
import { buildUnsuccessfulPickupDeps } from "../workers/addresses/src/unsuccessful-pickups-wiring";
import { KV, OWNER, booking, env, fake, stripe } from "./unsuccessful-pickup-fakes";

let passed = 0; let failed = 0; let n = 0; let shift = 0; const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a: unknown[]) { super(...((a.length ? a : [RealDate.now() + shift]) as [number])); } static now() { return RealDate.now() + shift; } } as unknown as DateConstructor;
const test = async (name: string, run: () => Promise<void>) => { try { await run(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e instanceof Error ? (e.stack ?? "").split("\n").slice(0, 14).join("\n     ") : e}`); } };
const post = async (fn: typeof handleRefundRequest, body: unknown, key = OWNER) => { const r = await fn(new Request("https://w.test/x", { method: "POST", headers: { "X-Owner-Key": key }, body: JSON.stringify(body) }), env as never, null); return { status: r.status, body: (await r.json()) as Record<string, any> }; };
const refund = (ref: string, o: Record<string, unknown> = {}) => post(handleRefundRequest, { paymentReference: ref, actionKind: "partial_refund_keep_active", amount: 30, reasonCategory: "goodwill", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: `ord-${++n}`, ...o });
const check = (ref: string) => post(handleRefundStatusRequest as never, { paymentReference: ref });
const rec = async (ref: string) => (await getPaidBookingRecord(KV, ref))!;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
const pay = (ref: string, failedRefundId: string, o: Record<string, unknown> = {}, key = OWNER) => post(handlePaidAnotherWayRequest as never, { paymentReference: ref, failedRefundId, amount: 30, paidOn: today(), method: "bank_transfer", reference: "Refund MAT", recordedBy: "Sam Owner", confirmed: true, confirmOwnerKey: OWNER, idempotencyKey: `paw-form-${++n}-x`, ...o }, key);
const settleFail = (pi: string) => { const p = stripe.get(pi)!; const r = p.list!.find((x) => x.status !== "failed")!; r.status = "failed"; r.failure_reason = "expired_or_canceled_card"; p.refunded -= r.amount; };
/** A booking whose £30 card refund Stripe accepted and then failed. */
const failedOne = async (amount = 30) => { const b = await booking(); await refund(b.ref, { amount }); settleFail(b.pi); await check(b.ref); const id = (await rec(b.ref)).refundsFailedAtProcessor![0].id; fake.stripeRefunds = []; fake.outbound.length = 0; return { ...b, id }; };
const month = (r: Awaited<ReturnType<typeof rec>>) => buildOwnerFinancialSummary([{ ...r, paymentReference: "live-like", customerName: "Pat Customer", customerEmail: "pat@customer.test" } as never], new Date()).refunds.total;
const deps = { ...buildUnsuccessfulPickupDeps(env as never, { ownerAuthorized: (r) => r.headers.get("X-Owner-Key") === OWNER, corsHeaders: () => ({}) }, { ownerAuthorized: () => true, corsHeaders: () => ({}), getBooking: async () => null, listUpcomingBookings: async () => [], notifyOwner: async () => undefined } as never) } as UnsuccessfulPickupDeps;
const up = async (method: string, path: string, body?: unknown) => { const r = (await handleUnsuccessfulPickupRequest(new Request(`https://w.test/owner/unsuccessful-pickups${path}`, { method, headers: { "X-Owner-Key": OWNER }, body: body ? JSON.stringify(body) : undefined }), env as never, deps))!; return { status: r.status, body: (await r.json()) as Record<string, any> }; };

async function main() {
  await test("records it: amount, date, method, who and when; failed attempt kept; no money, Stripe or customer contact", async () => {
    const b = await failedOne(); const r = await pay(b.ref, b.id); assert.equal(r.status, 200, JSON.stringify(r.body));
    const x = await rec(b.ref); const p = x.refundsPaidAnotherWay![0]; assert.deepEqual([p.amount, p.paidOn, p.method, p.reference, p.recordedBy, p.failedRefundId], [30, today(), "bank_transfer", "Refund MAT", "Sam Owner", b.id]); assert.ok(Date.parse(p.recordedAt));
    assert.equal(x.amountRefunded, 30); assert.equal(x.refundHistory!.filter((e) => e.processorStatus === "failed").length, 1); assert.equal(x.refundsFailedAtProcessor!.length, 1);
    assert.equal(refundProgressOf(x).state, "paid_another_way"); assert.equal(month(x), 30, "counts as refunded, once"); assert.equal(fake.stripeRefunds.length, 0); assert.deepEqual(fake.outbound, []);
  });
  await test("the file that records it has no way to send money or a message", async () => { const code = readFileSync("workers/addresses/src/paid-another-way.ts", "utf8"); assert.doesNotMatch(code, /fetch\(|stripe-payments|sumup|[eE]mail\(|sendWhats/); });
  await test("needs a confirmed failure: not for a pending, successful or unknown refund", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; await refund(b.ref); const pending = (await rec(b.ref)).refundHistory!.find((e) => e.processorStatus)!.processorRefundId!;
    assert.equal((await pay(b.ref, pending)).status, 409); stripe.get(b.pi)!.list![0].status = "succeeded"; await check(b.ref); assert.equal((await pay(b.ref, pending)).status, 409); assert.equal((await pay(b.ref, "re_madeup")).status, 409); assert.equal((await rec(b.ref)).refundsPaidAnotherWay, undefined);
  });
  await test("owner only, key re-entered, tick required, and sensible details", async () => {
    const b = await failedOne(); assert.equal((await pay(b.ref, b.id, {}, "wrong")).status, 401); assert.equal((await pay(b.ref, b.id, { confirmOwnerKey: "wrong" })).status, 401);
    for (const [o, field] of [[{ confirmed: false }, "confirmed"], [{ amount: 0 }, "amount"], [{ amount: -5 }, "amount"], [{ amount: 10.005 }, "amount"], [{ amount: "30" }, "amount"], [{ paidOn: "2099-01-01" }, "paidOn"], [{ paidOn: "soon" }, "paidOn"], [{ method: "crypto" }, "method"], [{ method: "other", reference: "" }, "reference"], [{ reference: "12-34-56 12345678" }, "reference"], [{ recordedBy: "" }, "recordedBy"]] as const) { const r = await pay(b.ref, b.id, o); assert.equal(r.status, 400, JSON.stringify(o)); assert.equal(r.body.field, field); }
    assert.equal((await pay(b.ref, b.id, { paidOn: "2020-01-01" })).status, 400, "before the booking existed"); assert.equal((await rec(b.ref)).amountRefunded, 0);
  });
  await test("no duplicates: double tap, five at once, and the same form after a lost reply", async () => {
    const b = await failedOne(); const same = { idempotencyKey: "paw-the-same-form" }; const rs = await Promise.all([1, 2, 3, 4, 5].map(() => pay(b.ref, b.id, same))); assert.ok(rs.every((r) => r.status === 200)); assert.equal(rs.filter((r) => !r.body.alreadyRecorded).length, 1); assert.equal((await rec(b.ref)).refundsPaidAnotherWay!.length, 1); assert.equal((await rec(b.ref)).amountRefunded, 30);
    const c = await failedOne(); const ds = await Promise.all([1, 2, 3].map(() => pay(c.ref, c.id))); assert.equal(ds.filter((r) => r.status === 200).length, 1, "two screens, different forms"); assert.equal((await rec(c.ref)).amountRefunded, 30);
  });
  await test("part payments add up and never go over the failed refund", async () => {
    const b = await failedOne(); assert.equal((await pay(b.ref, b.id, { amount: 12.5 })).status, 200); const p = refundProgressOf(await rec(b.ref)); assert.equal(p.state, "failed"); assert.equal(p.failed[0].owedGbp, 17.5);
    const over = await pay(b.ref, b.id, { amount: 17.51 }); assert.equal(over.status, 400); assert.match(over.body.error, /Only £17\.50/); assert.equal((await pay(b.ref, b.id, { amount: 17.5, method: "cash" })).status, 200); assert.equal((await pay(b.ref, b.id, { amount: 0.01 })).status, 409); assert.equal((await rec(b.ref)).amountRefunded, 30); assert.equal(refundProgressOf(await rec(b.ref)).state, "paid_another_way");
  });
  await test("never more than the customer paid, with other refunds before and after", async () => {
    const b = await failedOne(100); shift += 5 * 60_000; stripe.get(b.pi)!.revolut = true; await refund(b.ref, { amount: 60 }); stripe.get(b.pi)!.list![0].status = "succeeded"; await check(b.ref);
    assert.equal(owedAfterFailures(await rec(b.ref))[0].owedGbp, 40, "the later refund already made good £60"); assert.equal((await pay(b.ref, b.id, { amount: 41 })).status, 400); assert.equal((await pay(b.ref, b.id, { amount: 40 })).status, 200); assert.equal((await rec(b.ref)).amountRefunded, 100);
    const more = await refund(b.ref, { amount: 1 }); assert.notEqual(more.body.ok, true, "nothing left to refund"); assert.equal(stripe.get(b.pi)!.refunded, 6000);
  });
  await test("a later Stripe refund on the same booking still adds up", async () => {
    const b = await failedOne(); await pay(b.ref, b.id); shift += 5 * 60_000; const r = await refund(b.ref, { amount: 20 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.warnings?.some((w: string) => /differs/.test(w)) ?? false, false); assert.equal((await rec(b.ref)).amountRefunded, 50); assert.equal(stripe.get(b.pi)!.refunded, 2000); assert.equal(month(await rec(b.ref)), 50);
  });
  await test("an older copy of the booking saved over it is put right by pressing again, without recording twice", async () => {
    const b = await failedOne(); const old = await rec(b.ref); const form = { idempotencyKey: "paw-stale-copy-form" }; await pay(b.ref, b.id, form); await savePaidBookingRecord(KV, old); assert.equal((await rec(b.ref)).amountRefunded, 0);
    const again = await pay(b.ref, b.id, form); assert.equal(again.body.alreadyRecorded, true); assert.equal((await rec(b.ref)).amountRefunded, 30); await savePaidBookingRecord(KV, old); assert.equal((await pay(b.ref, b.id)).status, 409, "a different form can't record it again either"); 
  });
  await test("a cancelled booking stays cancelled and shows as refunded", async () => {
    const b = await booking(); await refund(b.ref, { actionKind: "cancel_full_refund", amount: null, reasonCategory: "business_cancelled" }); settleFail(b.pi); await check(b.ref); const id = (await rec(b.ref)).refundsFailedAtProcessor![0].id; assert.equal((await pay(b.ref, id, { amount: 100 })).status, 200); const x = await rec(b.ref); assert.equal(x.operationalStatus, "cancelled"); assert.equal(x.status, "refunded");
  });
  await test("unsuccessful pickup: the incident, its history, report and totals all show it; part payment keeps it open; customer wording stays silent", async () => {
    const at = (m: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(Date.now() - m * 60_000)).replace(" ", "T");
    const b = await booking({ tripDate: at(60).slice(0, 10), tripTime: at(60).slice(11) }, { tripDate: at(60).slice(0, 10), tripTime: at(60).slice(11), pickupAt: at(60) });
    const made = await up("POST", "", { paymentReference: b.ref, leg: "outbound", reason: "customer_denies_booking", arrivedAt: at(65), incidentAt: at(20), customerResponse: "Said no", statement: "The person at the door said they had not booked.", contactAttempts: [{ method: "call", at: at(50), outcome: "no_answer" }], driverName: "Sam Owner", idempotencyKey: "paw-incident-1" }); assert.equal(made.status, 201, JSON.stringify(made.body)); const id = made.body.incident.id;
    await up("POST", "/decision", { id, decision: "partial", amount: 30 }); const seq = (await up("GET", `/detail?id=${id}`)).body.incident.decisionSeq; await up("POST", "/refund", { id, decisionSeq: seq, confirm: true, confirmOwnerKey: OWNER }); settleFail(b.pi);
    const bad = (await up("POST", "/refund-status", { id })).body.incident; assert.equal(bad.refundState, "failed"); assert.equal(bad.failedRefundsOwed[0].owedGbp, 30); fake.stripeRefunds = []; const rid = bad.failedRefundsOwed[0].refundId;
    await pay(b.ref, rid, { amount: 10 }); let i = (await up("GET", `/detail?id=${id}`)).body.incident; assert.equal(i.refundState, "failed"); assert.equal(i.failedRefundsOwed[0].owedGbp, 20); assert.equal(i.money.paidAnotherWay, 10);
    const last = { amount: 20, idempotencyKey: "paw-incident-last" }; await pay(b.ref, rid, last); await pay(b.ref, rid, last); i = (await up("GET", `/detail?id=${id}&payment=1`)).body.incident; assert.equal(i.refundState, "paid_another_way"); assert.equal(i.money.paidAnotherWay, 30); assert.equal(i.failedRefundsOwed.length, 0);
    assert.equal(i.history.filter((h: { kind: string }) => h.kind === "refund_paid_another_way").length, 2); assert.equal(i.refunds.filter((r: { status: string }) => r.status === "failed").length, 1, "the failed attempt is kept");
    const rows = i.report.sections.flatMap((s: { basis: string; rows: Array<{ label: string; value: string }> }) => s.rows.map((r) => ({ ...r, basis: s.basis }))); const p = rows.filter((r: { label: string }) => r.label === "Paid another way"); assert.equal(p.length, 2); assert.ok(p.every((r: { basis: string }) => r.basis === "decision"), "never shown as a verified payment"); assert.equal(rows.find((r: { label: string }) => r.label === "Refunded so far").value, "Nothing refunded"); assert.ok(rows.some((r: { label: string }) => r.label === "Failed refund"));
    assert.doesNotMatch(i.notice.preview.text, /original payment method/); assert.equal(i.warnings.some((w: string) => /less refunded/.test(w)), false); const again = await up("POST", "/refund", { id, decisionSeq: i.decisionSeq, confirm: true, confirmOwnerKey: OWNER }); assert.equal(again.body.refund.alreadyRefunded, true); assert.equal(fake.stripeRefunds.length, 0);
  });
  console.log(`\npaid another way: ${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
}
void main();
