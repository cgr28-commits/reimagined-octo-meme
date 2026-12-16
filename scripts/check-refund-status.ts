/**
 * Refund status on the ordinary Cancel / Refund form: pending, successful or failed as Stripe reports it.
 * Real Worker code (refund route, RefundCoordinator, timer) with in-memory storage and a fake Stripe that
 * copies what Stripe's test mode did on 15 Dec 2026. Invented bookings only; nothing leaves the process.
 * Run: npx tsx scripts/check-refund-status.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildOwnerFinancialSummary } from "../shared/owner-financial-summary";
import { processorRefundStatus, refundProgressLabel, refundProgressOf } from "../shared/refund-status";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { handleRefundRequest, handleRefundStatusRequest } from "../workers/addresses/src/refund-handlers";
import { refreshWatchedRefunds } from "../workers/addresses/src/refund-status";
import { KV, OWNER, booking, env, fake, kvData, stripe } from "./unsuccessful-pickup-fakes";
import { heldRefundEmailKey } from "../workers/addresses/src/refund-handlers";

// Every email request's body, so a test can count the ones addressed to the customer.
const emailBodies: string[] = [];
const innerFetch = globalThis.fetch;
globalThis.fetch = (async (u: RequestInfo | URL, i?: RequestInit) => {
  if (!/stripe\.com|googleapis/.test(String(u))) emailBodies.push(String(i?.body ?? ""));
  return innerFetch(u, i);
}) as typeof fetch;
const toCustomer = (address: string) => emailBodies.filter((b) => b.includes(address)).length;

let passed = 0; let failed = 0; let n = 0;
const RealDate = Date; let shift = 0;
globalThis.Date = class extends RealDate { constructor(...a: unknown[]) { super(...((a.length ? a : [RealDate.now() + shift]) as [number])); } static now() { return RealDate.now() + shift; } } as unknown as DateConstructor;
const later = async <T>(minutes: number, run: () => Promise<T>) => { shift += minutes * 60_000; try { return await run(); } finally { shift -= minutes * 60_000; } };
const test = async (name: string, run: () => Promise<void>) => { try { await run(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e instanceof Error ? (e.stack ?? "").split("\n").slice(0, 14).join("\n     ") : e}`); } };
const post = async (fn: typeof handleRefundRequest, body: unknown, key = OWNER) => { const r = await fn(new Request("https://w.test/bookings/refund", { method: "POST", headers: { "X-Owner-Key": key }, body: JSON.stringify(body) }), env as never, null); return { status: r.status, body: (await r.json()) as Record<string, any> }; };
const refund = (ref: string, o: Record<string, unknown> = {}) => post(handleRefundRequest, { paymentReference: ref, actionKind: "partial_refund_keep_active", amount: 30, reasonCategory: "goodwill", ownerNotes: "x", confirmOwnerKey: OWNER, idempotencyKey: `ord-${++n}`, ...o });
const check = (ref: string, key = OWNER) => post(handleRefundStatusRequest as never, { paymentReference: ref }, key);
const rec = async (ref: string) => (await getPaidBookingRecord(KV, ref))!;
const settle = (pi: string, status: "succeeded" | "failed", pence = 0) => { const p = stripe.get(pi)!; const r = p.list!.find((x) => x.status !== "failed" && (!pence || x.amount === pence))!; r.status = status; if (status === "failed") { p.refunded -= r.amount; r.failure_reason = "expired_or_canceled_card"; } };
const ownerEmails = () => fake.outbound.filter((o) => /mailchannels|resend|web3forms/i.test(o)).length;
const refundsThisMonth = (r: Awaited<ReturnType<typeof rec>>) => buildOwnerFinancialSummary([{ ...r, paymentReference: "live-like", customerName: "Pat Customer", customerEmail: "pat@customer.test" } as never], new Date()).refunds.total;

async function main() {
  await test("Stripe's words: only 'succeeded' counts as finished", async () => {
    for (const [a, b] of [["succeeded", "succeeded"], ["failed", "failed"], ["canceled", "failed"], ["pending", "pending"], ["requires_action", "pending"], [null, "pending"]] as const) assert.equal(processorRefundStatus(a), b);
  });
  await test("pending: shown as pending, held back from re-sending, not counted as a completed refund; then successful", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = [];
    const r = await refund(b.ref); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.refundProgress.state, "pending"); assert.equal(r.body.refundProgress.pendingGbp, 30);
    const record = await rec(b.ref); assert.equal(record.amountRefunded, 30); assert.equal(refundProgressLabel(refundProgressOf(record)), "Refund pending"); assert.equal(refundsThisMonth(record), 0, "not a completed refund yet");
    assert.equal((await refund(b.ref, { amount: 71 })).body.ok, false, "a pending refund still uses up the balance"); assert.equal(fake.stripeRefunds.length, 1);
    settle(b.pi, "succeeded"); const c = await check(b.ref); assert.equal(c.body.progress.state, "successful"); assert.equal(c.body.progress.pendingGbp, 0); assert.equal(refundsThisMonth(await rec(b.ref)), 30); assert.equal(refundProgressLabel(c.body.progress), "");
  });
  await test("card refund that succeeds straight away", async () => { const b = await booking(); assert.equal((await refund(b.ref)).body.refundProgress.state, "successful"); });
  await test("failed later: total put right once, owner told once, nothing re-sent, however many late or repeated updates arrive", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = []; await refund(b.ref); settle(b.pi, "failed"); const before = ownerEmails();
    await Promise.all([1, 2, 3, 4].map(() => check(b.ref))); await check(b.ref); await refreshWatchedRefunds(env as never); await later(60 * 24 * 3, () => refreshWatchedRefunds(env as never).then(() => undefined));
    const record = await rec(b.ref); const p = refundProgressOf(record); assert.equal(p.state, "failed"); assert.equal(p.pendingGbp, 0); assert.equal(p.failed[0].amountGbp, 30); assert.equal(p.failed[0].reason, "expired or cancelled card");
    assert.equal(record.amountRefunded, 0); assert.equal(record.refundsFailedAtProcessor!.length, 1); assert.equal(refundsThisMonth(record), 0); assert.deepEqual(fake.stripeRefunds.map((x) => x.amount), [3000]);
    const told = ownerEmails() - before; assert.ok(told > 0, "the owner is told"); await check(b.ref); assert.equal(ownerEmails() - before, told, "and only once");
    assert.equal(record.refundHistory!.filter((e) => e.processorStatus).length, 1); assert.match(record.refundHistory!.find((e) => e.processorStatus)!.failureDetail!, /later failed it/);
  });
  await test("a successful refund that fails days later is found by the timer", async () => {
    const b = await booking(); assert.equal((await refund(b.ref)).body.refundProgress.state, "successful"); settle(b.pi, "failed");
    await later(60, () => refreshWatchedRefunds(env as never).then(() => undefined)); assert.equal(refundProgressOf(await rec(b.ref)).state, "successful", "successful ones are checked once a day");
    await later(60 * 24 * 5, () => refreshWatchedRefunds(env as never).then(() => undefined)); assert.equal(refundProgressOf(await rec(b.ref)).state, "failed"); assert.equal((await rec(b.ref)).amountRefunded, 0);
  });
  await test("retry after a failure: a Revolut Pay refund is sent once more; a failed card is refused for good, in plain words", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = []; await refund(b.ref); settle(b.pi, "failed"); await check(b.ref);
    await later(3, async () => { const r = await refund(b.ref); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(fake.stripeRefunds.length, 2); settle(b.pi, "succeeded"); const p = (await check(b.ref)).body; assert.equal(p.progress.state, "successful"); assert.equal(p.progress.failed.length, 1, "the failed attempt is kept"); assert.equal((await rec(b.ref)).amountRefunded, 30); });
    const c = await booking(); stripe.get(c.pi)!.timed = "fail"; fake.stripeRefunds = []; await refund(c.ref);
    await later(3, async () => { assert.equal((await check(c.ref)).body.progress.state, "failed"); const r = await refund(c.ref); assert.equal(r.body.ok, false); assert.match(r.body.error, /won't send another refund to this card/); assert.doesNotMatch(r.body.error, /ch_|card_/); assert.equal(fake.stripeRefunds.length, 1); });
  });
  await test("cancel + full refund: the booking stays cancelled when the refund fails, and can be refunded again", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = []; const r = await refund(b.ref, { actionKind: "cancel_full_refund", amount: null, reasonCategory: "business_cancelled" }); assert.equal(r.body.refundProgress.state, "pending");
    settle(b.pi, "failed"); await check(b.ref); const record = await rec(b.ref); assert.equal(record.operationalStatus, "cancelled"); assert.equal(record.status, "cancelled"); assert.equal(record.amountRefunded, 0);
    await later(3, async () => { assert.equal((await refund(b.ref, { actionKind: "full_refund_keep_active", amount: null })).status, 200); assert.equal((await rec(b.ref)).operationalStatus, "cancelled"); assert.equal((await rec(b.ref)).amountRefunded, 100); });
  });
  await test("two refunds on one booking: one fails, the other stands", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; await refund(b.ref, { amount: 20 }); await later(3, async () => { await refund(b.ref, { amount: 25 }); }); settle(b.pi, "failed", 2000); settle(b.pi, "succeeded", 2500);
    const p = (await check(b.ref)).body; assert.equal(p.amountRefunded, 25); assert.equal(p.progress.state, "successful"); assert.equal(p.progress.failed.length, 1); assert.equal(p.progress.failed[0].amountGbp, 20);
  });
  await test("Stripe can't be asked: not confirmed, never guessed; put right by the timer", async () => {
    const b = await booking(); const key = env.STRIPE_SECRET_KEY; const real = globalThis.fetch;
    globalThis.fetch = (async (u: RequestInfo | URL, i?: RequestInit) => (String(u).includes("/v1/refunds?") ? new Response("", { status: 500 }) : real(u, i))) as typeof fetch;
    try { const r = await refund(b.ref); assert.equal(r.status, 200); assert.equal(r.body.refundProgress.state, "unconfirmed"); } finally { globalThis.fetch = real; env.STRIPE_SECRET_KEY = key; }
    await later(1, () => refreshWatchedRefunds(env as never).then(() => undefined)); assert.equal(refundProgressOf(await rec(b.ref)).state, "successful");
  });
  await test("same form sent twice: one refund, and the repeat shows today's status", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = []; const body = { idempotencyKey: "same-form-1" }; await refund(b.ref, body); settle(b.pi, "succeeded"); const again = await refund(b.ref, body);
    assert.equal(again.body.alreadyProcessed, true); assert.equal(again.body.refundProgress.state, "successful"); assert.equal(fake.stripeRefunds.length, 1);
  });
  await test("cancel without a refund, and bookings refunded before this existed, show exactly what they did before", async () => {
    const b = await booking(); const r = await refund(b.ref, { actionKind: "cancel_no_refund", amount: null }); assert.equal(r.status, 200); assert.equal(r.body.refundProgress, undefined); assert.equal(refundProgressOf(await rec(b.ref)).state, "none");
    const old = await booking({ amountRefunded: 40, refundHistory: [{ id: "a", refundAmount: 40, success: true, operationState: "completed", requestedAt: new Date().toISOString(), idempotencyKey: "old" }] });
    assert.equal(refundProgressOf(await rec(old.ref)).state, "none"); assert.equal(refundsThisMonth(await rec(old.ref)), 40);
  });
  await test("owner only, and checking never sends a refund", async () => {
    const b = await booking(); fake.stripeRefunds = []; assert.equal((await check(b.ref, "wrong")).status, 401); await check(b.ref); assert.equal(fake.stripeRefunds.length, 0);
    assert.doesNotMatch(readFileSync("workers/addresses/src/refund-status.ts", "utf8"), /"\/refunds"|refundStripePayment|refundSumUpTransaction/, "the follower has no way to send one");
  });
  await test("finished refunds leave the timer's list after 40 days", async () => { await later(60 * 24 * 41, async () => { for (let i = 0; i < 6; i++) await refreshWatchedRefunds(env as never); }); const left = [...kvData.keys()].filter((k) => k.startsWith("refund-watch:")); for (const k of left) assert.equal(refundProgressOf(await rec(k.slice(13))).state, "pending", "only one still pending with Stripe stays on the list"); });
  // Owner decision, 16 Dec 2026: the customer's refund email waits until Stripe confirms the refund succeeded.
  await test("refund email: a pending refund's email waits for Stripe, then goes once when Stripe confirms; repeat checks send nothing", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = [];
    const to = (await rec(b.ref)).customerEmail; const before = toCustomer(to);
    const r = await refund(b.ref); assert.equal(r.body.refundProgress.state, "pending");
    let entry = (await rec(b.ref)).refundHistory!.find((e) => e.processorStatus)!;
    assert.equal(entry.customerEmailStatus, "waiting_for_stripe"); assert.equal(toCustomer(to), before, "nothing sent to the customer while pending");
    assert.ok(kvData.has(heldRefundEmailKey(b.ref, entry.id)), "the email is built and held");
    await check(b.ref); assert.equal(toCustomer(to), before, "still pending: still nothing sent");
    settle(b.pi, "succeeded"); await check(b.ref);
    entry = (await rec(b.ref)).refundHistory!.find((e) => e.id === entry.id)!;
    assert.equal(toCustomer(to), before + 1, "sent once Stripe confirmed"); assert.notEqual(entry.customerEmailStatus, "waiting_for_stripe"); assert.ok(entry.customerEmailStatusAt);
    // The fakes block every email provider, so this send fails: the owner must then be told, with no customer address in it.
    assert.equal(entry.customerEmailStatus, "failed"); assert.ok(emailBodies.some((x) => x.includes("Refund email not sent") && !x.includes(to)), "the owner is told the customer email did not go");
    await Promise.all([1, 2, 3].map(() => check(b.ref))); await later(60 * 24 * 2, () => refreshWatchedRefunds(env as never).then(() => undefined));
    assert.equal(toCustomer(to), before + 1, "and only once"); assert.ok(!kvData.has(heldRefundEmailKey(b.ref, entry.id)), "the held copy is removed");
  });
  await test("refund email: a refund that fails is never announced to the customer", async () => {
    const b = await booking(); stripe.get(b.pi)!.revolut = true; fake.stripeRefunds = [];
    const to = (await rec(b.ref)).customerEmail; const before = toCustomer(to);
    await refund(b.ref); settle(b.pi, "failed"); await check(b.ref); await check(b.ref);
    const entry = (await rec(b.ref)).refundHistory!.find((e) => e.processorStatus)!;
    assert.equal(toCustomer(to), before, "no refund email to the customer"); assert.equal(entry.customerEmailStatus, "skipped");
    assert.ok(!kvData.has(heldRefundEmailKey(b.ref, entry.id)), "the held copy is dropped");
  });
  await test("refund email: a card refund Stripe confirms at once is emailed straight away, once", async () => {
    const b = await booking(); const to = (await rec(b.ref)).customerEmail; const before = toCustomer(to);
    const r = await refund(b.ref); assert.equal(r.body.refundProgress.state, "successful");
    assert.equal(toCustomer(to), before + 1, "sent during the refund request itself"); await check(b.ref); assert.equal(toCustomer(to), before + 1);
  });
  console.log(`\nrefund status: ${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
}
void main();
