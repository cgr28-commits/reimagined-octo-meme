/**
 * Rehearsal of unsuccessful pickups on the deployed staging Worker: real Cloudflare Workers, D1, KV and
 * Durable Objects, and real Stripe in TEST mode. Invented bookings only; email cannot leave the Worker.
 * Run by .github/workflows/incident-staging.yml. Needs INCIDENT_STAGING_URL and INCIDENT_STAGING_OWNER_KEY.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const BASE = (process.env.INCIDENT_STAGING_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.INCIDENT_STAGING_OWNER_KEY ?? "";
if (!/^https:\/\/matni-incident-staging\.[a-z0-9-]+\.workers\.dev$/.test(BASE) || !KEY) { console.error("Refusing to run: not the incident staging Worker."); process.exit(1); }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { "X-Owner-Key": KEY }) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const raw = new TextDecoder("latin1").decode(bytes);
  let parsed: Record<string, any> = {};
  try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* pdf */ }
  return { status: res.status, body: parsed, raw, headers: res.headers };
}
const stg = async (action: string, body: Record<string, unknown> = {}) => {
  const r = await call("POST", `/staging/incident/${action}`, body);
  assert.equal(r.status, 200, `${action}: ${r.raw.slice(0, 300)}`);
  return r.body;
};
const UP = "/owner/unsuccessful-pickups";
const uk = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d).replace(" ", "T");
let n = 0;
const form = (pickupAt: string, o: Record<string, unknown> = {}) => {
  const t = (m: number) => uk(new Date(Date.parse(pickupAt) + m * 60_000));
  return { reason: "customer_denies_booking", arrivedAt: t(-8), incidentAt: t(30), customerResponse: "Said they never made a booking", statement: "The person at the door said they had not booked a taxi. STATEMENTWORD", contactAttempts: [{ method: "in_person", at: t(0), outcome: "spoke" }], privateNotes: "PRIVATENOTE", driverName: "Sam Owner", idempotencyKey: `stg-${Date.now()}-${++n}`, ...o };
};
const record = (b: Record<string, any>, o: Record<string, unknown> = {}) => call("POST", UP, { paymentReference: b.ref, leg: "outbound", ...form(b.pickupAt, o) });
const detail = async (id: string) => (await call("GET", `${UP}/detail?id=${id}`)).body.incident;
const decide = async (id: string, decision: string, amount?: number) => { const r = await patiently(() => call("POST", `${UP}/decision`, { id, decision, amount })); assert.equal(r.status, 200, r.raw); return r.body.incident.decisionSeq as number; };
const refund = (id: string, decisionSeq: number) => call("POST", `${UP}/refund`, { id, decisionSeq, confirm: true, confirmOwnerKey: KEY });
const correct = (id: string, o: Record<string, unknown> = {}) => call("POST", `${UP}/correct`, { id, reason: "Closed the wrong booking by mistake", confirmOwnerKey: KEY, ...o });
const ordinary = (ref: string, o: Record<string, unknown>) => call("POST", "/bookings/refund", { paymentReference: ref, reasonCategory: "other", ownerNotes: "staging", confirmOwnerKey: KEY, idempotencyKey: `stg-ord-${Date.now()}-${++n}`, ...o });
/** The booking store can be a minute behind in another location, so look again until it has caught up. */
const until = async (ref: string, ready: (s: Record<string, any>) => boolean) => { let s = await stg("state", { ref }); for (let i = 0; i < 18 && !ready(s); i++) { await sleep(5000); s = await stg("state", { ref }); } return s; };
/** Repeats a call that is told to wait for the store to catch up. */
const patiently = async (run: () => ReturnType<typeof call>) => { let r = await run(); for (let i = 0; i < 16 && r.status === 409 && /Wait two minutes|hasn't confirmed|still being saved|isn't showing on this booking|only just failed/.test(r.body.error ?? ""); i++) { await sleep(10_000); r = await run(); } return r; };
const total = (s: Record<string, any>) => s.stripe.refunds.filter((r: { status: string }) => r.status !== "failed").reduce((sum: number, r: { amount: number }) => sum + r.amount, 0);

let failed = 0; let passed = 0;
async function test(name: string, run: () => Promise<void>) {
  const t = Date.now();
  try { await run(); passed++; console.log(`PASS  ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e instanceof Error ? (e.stack ?? e.message).split("\n").slice(0, 8).join("\n      ") : e}`); }
}

async function main() {
  // A new secret takes a little while to reach every Cloudflare location.
  let streak = 0;
  for (let i = 0; i < 120 && streak < 8; i++) { streak = (await call("GET", UP)).status === 200 ? streak + 1 : 0; await sleep(1500); }
  assert.equal(streak, 8, "staging owner key not accepted");
  await stg("flag", { name: "stripe-down", on: false }); await stg("flag", { name: "calendar-down", on: false });

  console.log(`Payments: ${(await stg("stripe")).realStripeTestMode ? "REAL Stripe, test mode" : "Stripe stand-in (the test key is not available to this branch)"}`);

  await test("owner key is required; the wrong key is refused", async () => {
    for (const h of [{}, { "X-Owner-Key": "wrong" }]) for (const p of [UP, `${UP}/detail?id=x`, `${UP}/report.pdf?id=x`]) assert.equal((await call("GET", p, undefined, h as Record<string, string>)).status, 401, p);
    for (const p of ["", "/close", "/correct", "/refund", "/decision", "/notice", "/note", "/dismiss"]) assert.equal((await call("POST", UP + p, {}, {})).status, 401, p);
  });

  await test("closing: booking, Stripe payment and journey times unchanged; diary marked; nothing earned or refunded", async () => {
    const b = await stg("seed", { amount: 68 }); const before = await stg("state", { ref: b.ref });
    assert.equal(before.stripe.livemode, false); assert.equal(before.stripe.status, "succeeded");
    const r = await record(b); assert.equal(r.status, 201, r.raw.slice(0, 300));
    const i = r.body.incident; assert.equal(i.needsFinishing, false, JSON.stringify(i.closing)); assert.equal(i.decision, "pending");
    const after = await until(b.ref, (x) => Boolean(x.booking.unsuccessfulPickups) && x.jobs[0]?.journeyStatus === "unsuccessful_pickup");
    const { unsuccessfulPickups, operationalStatus, ...rest } = after.booking; const { operationalStatus: _, ...orig } = before.booking;
    assert.deepEqual(rest, orig); assert.equal(operationalStatus, "unsuccessful_pickup"); assert.equal(unsuccessfulPickups.length, 1);
    assert.equal(after.jobs[0].arrivedPickupAt, before.jobs[0].arrivedPickupAt); assert.equal(after.jobs[0].trackingStartedAt, before.jobs[0].trackingStartedAt);
    assert.match(after.events[0].summary, /^UNSUCCESSFUL PICKUP — /); assert.equal(after.events[0].status, "confirmed"); assert.match(after.events[0].description, /^Original diary notes/);
    assert.equal(total(after), 0);
    const text = JSON.stringify(i.report); assert.match(text, /TEST MODE/); assert.match(text, /Visa ending 4242/); assert.match(text, /Booking confirmed/); assert.match(text, /GPS trail/); assert.doesNotMatch(text, /PRIVATENOTE/);
    const pdf = await call("GET", `${UP}/report.pdf?id=${i.id}`); assert.equal(pdf.status, 200); assert.match(pdf.raw, /^%PDF-/); assert.equal(pdf.headers.get("cache-control"), "no-store");
  });

  await test("five people record the same pickup at once: one incident", async () => {
    const b = await stg("seed"); const rs = await Promise.all(Array.from({ length: 5 }, () => record(b)));
    assert.equal(rs.filter((r) => r.status === 201).length, 1, rs.map((r) => r.status).join()); assert.equal((await until(b.ref, (x) => Boolean(x.booking.unsuccessfulPickups))).booking.unsuccessfulPickups.length, 1);
  });

  await test("eight refund requests at once: one real Stripe refund", async () => {
    const b = await stg("seed"); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 40);
    assert.equal(total(await stg("state", { ref: b.ref })), 0, "the decision moved no money");
    const rs = await Promise.all(Array.from({ length: 8 }, () => refund(id, seq)));
    assert.equal(rs.filter((r) => r.status === 200 && !r.body.refund?.alreadyRefunded).length, 1, rs.map((r) => `${r.status}:${r.body.error ?? ""}`).join(" | "));
    assert.equal((await detail(id)).money.refunded, 40, "the owner sees the new total at once"); const s = await until(b.ref, (x) => x.booking.amountRefunded === 40); assert.deepEqual(s.stripe.refunds.map((r: { amount: number }) => r.amount), [4000]); assert.equal(s.booking.amountRefunded, 40); assert.equal(s.booking.operationalStatus, "unsuccessful_pickup");
    assert.equal((await refund(id, seq)).body.refund.alreadyRefunded, true); assert.equal((await decide(id, "full")) > seq, true);
    assert.equal((await refund(id, seq)).status, 409, "an old decision can't be used");
    const rest = await patiently(() => refund(id, seq + 1)); assert.equal(rest.status, 200, rest.raw.slice(0, 300)); assert.equal(total(await stg("state", { ref: b.ref })), 10000);
  });

  await test("refunds made separately in Stripe are found: only the difference is sent, then nothing", async () => {
    const b = await stg("seed"); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 50);
    await stg("stripe-refund", { ref: b.ref, pence: 2000 });
    const r = await refund(id, seq); assert.equal(r.status, 200, r.raw.slice(0, 300)); assert.equal(r.body.refund.amount, 30);
    const s = await until(b.ref, (x) => x.booking.amountRefunded === 50); assert.deepEqual(s.stripe.refunds.map((x: { amount: number }) => x.amount).sort(), [2000, 3000]); assert.equal(s.booking.amountRefunded, 50);
    const c = await stg("seed"); const cid = (await record(c)).body.incident.id; const cseq = await decide(cid, "full"); await stg("stripe-refund", { ref: c.ref, pence: 10000 });
    assert.equal((await refund(cid, cseq)).body.refund.alreadyRefunded, true); assert.equal((await stg("state", { ref: c.ref })).stripe.refunds.length, 1);
  });

  const status = async (id: string) => (await call("POST", `${UP}/refund-status`, { id })).body.incident;
  /** Waits for Stripe to finish, or fail, a refund. Never sends anything. */
  const settles = async (id: string, to: string, minutes = 6) => { let i = await status(id); for (let k = 0; k < minutes * 12 && i.refundState !== to; k++) { await sleep(5000); i = await status(id); } assert.equal(i.refundState, to, `still ${i.refundState}`); return i; };
  const stripeNow = async (ref: string) => (await stg("state", { ref })).stripe as { refunded: number; refunds: Array<{ id: string; amount: number; status: string }> };

  await test("pending refund: shown as pending, never as refunded, until Stripe confirms it", async () => {
    const b = await stg("seed", { card: "pm_card_pendingRefund" }); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 30);
    const r = await refund(id, seq); assert.equal(r.status, 200, r.raw.slice(0, 300)); const first = r.body.incident;
    console.log(`      straight after sending: ${first.refundState}; Stripe: ${(await stripeNow(b.ref)).refunds.map((x) => `${x.status} ${x.amount}`).join()}`);
    assert.equal(first.refundState, "pending"); assert.equal(first.money.pending, 30); assert.doesNotMatch(JSON.stringify(first.report), /"Refunded so far","value":"£30/);
    assert.equal((await refund(id, seq)).body.refund.alreadyRefunded, true); assert.equal((await call("POST", `${UP}/decision`, { id, decision: "full" })).status, 409);
    const done = await settles(id, "successful"); assert.equal(done.money.pending, 0); assert.match(JSON.stringify(done.report), /"Refunded so far","value":"£30/); assert.equal((await stripeNow(b.ref)).refunds.length, 1);
  });

  await test("failed refund: found after Stripe first accepted it, total put right; Stripe refuses the card again and the owner is told what to do", async () => {
    const b = await stg("seed", { card: "pm_card_refundFail" }); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 30);
    const r = await refund(id, seq); assert.equal(r.status, 200, r.raw.slice(0, 300)); console.log(`      straight after sending: ${r.body.incident.refundState}`);
    const bad = await settles(id, "failed"); const s = await stripeNow(b.ref); console.log(`      Stripe: ${s.refunds.map((x) => x.status).join()}, its refunded total is now ${s.refunded}`);
    assert.equal(bad.money.refunded, 0); assert.equal(bad.refunds.at(-1).status, "failed"); assert.match(JSON.stringify(bad.report), /did not reach the customer/); assert.equal(s.refunds.length, 1, "nothing re-sent by itself");
    assert.equal((await refund(id, seq)).status, 409, "the old button can't send it again"); await until(b.ref, (x) => x.booking.amountRefunded === 0);
    await sleep(95_000); const next = (await detail(id)).decisionSeq; const again = await patiently(() => refund(id, next)); assert.equal(again.status, 409); assert.match(again.body.error, /Stripe won't send another refund to this card/);
    const left = await detail(id); assert.equal(left.refundState, "failed"); assert.equal(left.refundNeedsAnotherWay, true); assert.equal(left.money.refunded, 0); assert.equal((await stripeNow(b.ref)).refunds.length, 1, "no second refund");
    const rs = await Promise.all([1, 2, 3, 4].map(() => refund(id, next))); assert.ok(rs.every((x) => x.status !== 200), "repeats send nothing"); assert.equal((await stripeNow(b.ref)).refunds.length, 1, "still one refund in Stripe");
  });

  await test("Revolut Pay: paid and refunded, status follows Stripe, over-refund and duplicates refused", async () => {
    const b = await stg("seed", { card: "revolut_pay", amount: 150 });
    if (b.authorise) console.log(`      ${execFileSync("python3", ["scripts/authorise-stripe-test-payment.py", b.authorise], { encoding: "utf8" }).trim()}`);
    let paid = await stg("state", { ref: b.ref }); for (let k = 0; k < 24 && paid.stripe.status !== "succeeded"; k++) { await sleep(5000); paid = await stg("state", { ref: b.ref }); }
    assert.equal(paid.stripe.status, "succeeded"); assert.equal(paid.stripe.livemode, false);
    const rec = await record(b); const { id } = rec.body.incident; assert.match(JSON.stringify(rec.body.incident.report), /"Paid with","value":"Revolut Pay"/); assert.equal((await stripeNow(b.ref)).refunds.length, 0, "recording it refunds nothing");
    assert.equal((await call("POST", `${UP}/decision`, { id, decision: "no_refund" })).status, 200); assert.equal((await stripeNow(b.ref)).refunds.length, 0, "no refund means no refund");
    const seq = await decide(id, "partial", 40); const rs = await Promise.all([1, 2, 3, 4, 5].map(() => refund(id, seq))); assert.equal(rs.filter((r) => r.status === 200 && !r.body.refund.alreadyRefunded).length, 1, rs.map((r) => `${r.status}:${r.body.error ?? ""}`).join(" | "));
    console.log(`      straight after sending: ${rs.find((r) => r.status === 200)!.body.incident.refundState}; Stripe: ${(await stripeNow(b.ref)).refunds.map((x) => x.status).join()}`);
    const done = await settles(id, "successful"); assert.equal(done.money.refunded, 40); const s = await stripeNow(b.ref); assert.equal(s.refunds.length, 1); assert.match(s.refunds[0].id, /^pyr_/);
    assert.equal((await patiently(() => call("POST", `${UP}/decision`, { id, decision: "partial", amount: 120 }))).status, 400, "more than is left");
  });

  await test("Stripe unreachable: nothing sent, and the same refund works once when it is back", async () => {
    const b = await stg("seed"); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 25);
    await stg("flag", { name: "stripe-down", on: true });
    try { const r = await refund(id, seq); assert.notEqual(r.status, 200, r.raw.slice(0, 200)); } finally { await stg("flag", { name: "stripe-down", on: false }); }
    assert.equal((await detail(id)).refundState, "failed"); assert.equal(total(await stg("state", { ref: b.ref })), 0);
    const r = await refund(id, seq); assert.equal(r.status, 200, r.raw.slice(0, 300)); assert.equal(total(await stg("state", { ref: b.ref })), 2500);
  });

  await test("a failed refund, then a changed decision: the booking is not locked", async () => {
    const b = await stg("seed"); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 25);
    await stg("flag", { name: "stripe-down", on: true }); try { await refund(id, seq); } finally { await stg("flag", { name: "stripe-down", on: false }); }
    assert.equal((await call("POST", `${UP}/decision`, { id, decision: "partial", amount: 15 })).status, 409, "a minute to be sure of Stripe's answer");
    await sleep(65_000); const next = await decide(id, "partial", 15); const r = await refund(id, next); assert.equal(r.status, 200, r.raw.slice(0, 300)); assert.equal(total(await stg("state", { ref: b.ref })), 1500);
  });

  await test("both journeys unsuccessful, the same amount decided on each: both are paid in full", async () => {
    const b = await stg("seed", { returnJourney: true, amount: 200, minutesAgo: 300, returnMinutesAgo: 60 });
    const out = (await record(b)).body.incident.id; const t = (m: number) => uk(new Date(Date.now() - m * 60_000));
    const back = await call("POST", UP, { paymentReference: b.ref, leg: "return", ...form(b.pickupAt, { arrivedAt: t(60), incidentAt: t(20), contactAttempts: [{ method: "call", at: t(30), outcome: "no_answer" }] }) }); assert.equal(back.status, 201, back.raw.slice(0, 300));
    const ret = back.body.incident.id; const [x, y] = [await decide(out, "partial", 50), await decide(ret, "partial", 50)];
    assert.equal((await refund(out, x)).status, 200); const soon = await refund(ret, y); assert.equal(soon.status, 409, soon.raw.slice(0, 300)); assert.match(soon.body.error, /Wait two minutes/);
    const r = await patiently(() => refund(ret, y)); assert.equal(r.status, 200, r.raw.slice(0, 300)); assert.equal(total(await stg("state", { ref: b.ref })), 10000);
  });

  await test("a payment the customer's bank is disputing is not refunded as well", async () => {
    const b = await stg("seed", { card: "pm_card_createDispute" });
    let s = await stg("state", { ref: b.ref }); for (let i = 0; i < 20 && !s.stripe.disputed; i++) { await sleep(3000); s = await stg("state", { ref: b.ref }); }
    assert.equal(s.stripe.disputed, true, "Stripe did not open the test dispute");
    const { id } = (await record(b)).body.incident; const seq = await decide(id, "full"); const r = await refund(id, seq);
    assert.equal(r.status, 409, r.raw.slice(0, 200)); assert.match(r.body.error, /dispute/); assert.equal((await stg("state", { ref: b.ref })).stripe.refunds.length, 0);
    assert.match(JSON.stringify((await detail(id)).report), /marked as disputed|"Dispute"/);
  });

  await test("return booking: one journey unsuccessful, the other stays live; both refunded at once adds up", async () => {
    const b = await stg("seed", { returnJourney: true, amount: 200 }); const before = await stg("state", { ref: b.ref });
    const { id } = (await record(b)).body.incident; let s = await until(b.ref, (x) => Boolean(x.booking.unsuccessfulPickups));
    const ret = (x: Record<string, any>) => x.jobs.find((j: { journeyLeg: string }) => j.journeyLeg === "return");
    assert.deepEqual(ret(s), ret(before)); assert.deepEqual(s.events[1], before.events[1]); assert.equal(s.booking.operationalStatus, "confirmed");
    for (const o of [{ actionKind: "cancel_full_refund" }, { actionKind: "full_refund_keep_active" }, { actionKind: "partial_refund_keep_active", amount: 10 }, { actionKind: "cancel_leg_partial_refund", cancelLeg: "outbound", trackingToken: b.token, amount: 10 }]) assert.notEqual((await ordinary(b.ref, o)).body.ok, true, o.actionKind);
    assert.equal(total(await stg("state", { ref: b.ref })), 0);
    const seq = await decide(id, "partial", 60); const leg = { actionKind: "cancel_leg_partial_refund", cancelLeg: "return", trackingToken: b.returnToken, amount: 100 };
    const [r, c] = await Promise.all([refund(id, seq), ordinary(b.ref, leg)]);
    if (r.status !== 200) { const again = await patiently(() => refund(id, seq)); assert.equal(again.status, 200, again.raw.slice(0, 300)); }
    if (!c.body.ok) { const again = await ordinary(b.ref, leg); assert.equal(again.body.ok, true, again.raw.slice(0, 300)); }
    s = await until(b.ref, (x) => Math.round((x.booking.amountRefunded ?? 0) * 100) === total(x) && x.booking.operationalStatus === "unsuccessful_pickup");
    assert.equal(s.stripe.refunds.filter((x: { amount: number }) => x.amount === 10000).length, 1, JSON.stringify(s.stripe.refunds)); assert.deepEqual(s.stripe.refunds.map((x: { amount: number }) => x.amount).sort(), [10000, 6000], "both paid in full");
    assert.equal(Math.round(s.booking.amountRefunded * 100), total(s)); assert.equal(s.booking.operationalStatus, "unsuccessful_pickup"); assert.equal(s.events[1].status, "cancelled"); assert.match(s.events[0].summary, /^UNSUCCESSFUL/);
  });

  await test("correction: everything goes back, the report stays, no money moves", async () => {
    const b = await stg("seed", { driver: true }); const before = await stg("state", { ref: b.ref });
    const { id } = (await record(b)).body.incident; assert.equal((await stg("state", { ref: b.ref })).driverJobs[0].closed_as, "unsuccessful_pickup");
    const seq = await decide(id, "full"); assert.equal((await correct(id, { confirmOwnerKey: "wrong" })).status, 401); assert.equal((await correct(id, { reason: "no" })).status, 400);
    const report = (await detail(id)).report.sections.find((x: { title: string }) => x.title === "What was reported");
    const rs = await Promise.all([correct(id), correct(id), correct(id)]); assert.ok(rs.every((r) => r.status === 200), rs.map((r) => `${r.status} ${r.body.error ?? ""}`).join(" | "));
    const s = await until(b.ref, (x) => Boolean(x.booking.correctedPickups) && x.jobs[0]?.journeyStatus === "arrived_pickup"); const { correctedPickups, ...rest } = s.booking;
    assert.deepEqual(rest, before.booking); assert.equal(correctedPickups.length, 1); assert.equal(s.events[0].summary, before.events[0].summary); assert.equal(s.events[0].colorId, "5"); assert.deepEqual(s.driverJobs.map((j: { status: string }) => j.status), ["arrived"]);
    assert.equal(s.jobs.length, 1); assert.equal(s.jobs[0].journeyStatus, "arrived_pickup"); assert.equal((await refund(id, seq)).status, 409); assert.equal(total(await stg("state", { ref: b.ref })), 0);
    const i = await detail(id); assert.equal(i.state, "corrected"); assert.deepEqual(i.report.sections.find((x: { title: string }) => x.title === "What was reported"), report); assert.match(i.report.summary, /^WITHDRAWN/);
    const again = await record(b); assert.equal(again.status, 201, again.raw.slice(0, 300)); assert.notEqual(again.body.incident.id, id);
  });

  await test("correction and refund at the same moment: one wins, never both", async () => {
    for (let k = 0; k < 4; k++) {
      const b = await stg("seed"); const { id } = (await record(b)).body.incident; const seq = await decide(id, "partial", 20);
      const [r, c] = k % 2 ? await Promise.all([refund(id, seq), correct(id)]) : (await Promise.all([correct(id), refund(id, seq)])).reverse();
      const i = await detail(id); const s = await until(b.ref, (x) => Boolean(x.booking.correctedPickups) === (i.state === "corrected"));
      if (i.state === "corrected") { assert.equal(total(s), 0); assert.equal(s.booking.unsuccessfulPickups, undefined); assert.equal(r.status, 409); } else { assert.equal(c.status, 409); assert.equal(total(s), 2000); }
    }
  });

  await test("diary unavailable: the incident is saved, the owner is told, and Try again finishes it", async () => {
    const b = await stg("seed"); await stg("flag", { name: "calendar-down", on: true }); let id = "";
    try { const r = await record(b); id = r.body.incident.id; assert.equal(r.body.incident.needsFinishing, true); } finally { await stg("flag", { name: "calendar-down", on: false }); }
    assert.equal((await call("POST", `${UP}/close`, { id })).body.incident.needsFinishing, false); assert.match((await stg("state", { ref: b.ref })).events[0].summary, /^UNSUCCESSFUL PICKUP — Casey/);
  });

  await test("driver reports; can't see the record afterwards; the booking waits for the owner", async () => {
    const b = await stg("seed", { driver: true }); const h = { "X-Driver-Account-Session": b.driverSession };
    const { privateNotes: _p, driverName: _d, ...body } = form(b.pickupAt, { reason: "customer_no_show", contactAttempts: [{ method: "call", at: uk(new Date()), outcome: "no_answer" }] });
    const r = await call("POST", "/driver-portal/unsuccessful-pickups", { ...body, jobId: b.jobId }, h); assert.equal(r.status, 201, r.raw.slice(0, 300)); assert.deepEqual(Object.keys(r.body).sort(), ["alreadyRecorded", "ok", "reference"]);
    assert.equal((await call("GET", UP, undefined, h)).status, 401); assert.equal((await stg("state", { ref: b.ref })).booking.operationalStatus, "confirmed");
    const other = await stg("seed", { driver: true }); assert.equal((await call("POST", "/driver-portal/unsuccessful-pickups", { ...body, idempotencyKey: "stolen-job-1", jobId: other.jobId }, h)).status, 404, "another driver's job");
    const list = (await call("GET", UP)).body.incidents; const mine = list.find((i: { paymentReference: string }) => i.paymentReference === b.ref); assert.equal(mine.state, "awaiting_review");
    assert.equal((await call("POST", `${UP}/close`, { id: mine.id })).status, 200); assert.equal((await stg("state", { ref: b.ref })).driverJobs[0].closed_as, "unsuccessful_pickup");
  });

  await test("recorded a month late, like the reference case: original times kept, later write-up shown as later", async () => {
    const b = await stg("seed", { minutesAgo: 30 * 24 * 60 }); const before = await stg("state", { ref: b.ref }); const r = await record(b); assert.equal(r.status, 201, r.raw.slice(0, 300));
    const { unsuccessfulPickups: _u, operationalStatus: _s, ...rest } = (await until(b.ref, (x) => Boolean(x.booking.unsuccessfulPickups))).booking; const { operationalStatus: _o, ...orig } = before.booking; assert.deepEqual(rest, orig);
    assert.equal(r.body.incident.scheduledPickupAt, new Date(Math.floor(Date.parse(b.pickupAt) / 60000) * 60000).toISOString()); assert.equal(r.body.incident.decision, "pending"); assert.ok(r.body.incident.warnings.some((w: string) => /isn't a no-show/.test(w)));
  });

  await test("the customer message is off: an approved message is refused", async () => {
    const b = await stg("seed"); const i = (await record(b)).body.incident; assert.equal(i.notice.sendingOn, false); assert.doesNotMatch(i.notice.preview.text, /STATEMENTWORD|PRIVATENOTE|denie|no.?show/i);
    const r = await call("POST", `${UP}/notice`, { id: i.id, approved: true, previewHash: i.notice.preview.hash }); assert.equal(r.status, 409); assert.match(r.body.error, /not switched on/);
  });

  await test("evidence survives real Cloudflare expiry of the journey, GPS and booking", async () => {
    const b = await stg("seed"); const { id } = (await record(b)).body.incident; const before = await detail(id);
    const { keys } = await stg("expire-soon", { ref: b.ref, booking: true }); assert.ok(keys.length >= 3, JSON.stringify(keys));
    let s = await stg("state", { ref: b.ref }); for (let k = 0; k < 24 && (s.booking || s.jobs.length); k++) { await sleep(10_000); s = await stg("state", { ref: b.ref }); }
    assert.equal(s.booking, null, "the booking expired"); assert.equal(s.jobs.length, 0, "the journey job expired");
    const after = await detail(id); const keep = (i: Record<string, any>) => i.report.sections.filter((x: { title: string }) => !["Payment", "What this report does not show"].includes(x.title));
    assert.equal(after.evidenceIntact, true); assert.deepEqual(keep(after), keep(before)); assert.match((await call("GET", `${UP}/report.pdf?id=${id}`)).raw, /^%PDF-/);
  });

  // ── PR #1200 / #1201: the ordinary Cancel / Refund form, on real Stripe test mode (owner approval, 16 Dec 2026) ──
  const formStatus = async (ref: string) => (await call("POST", "/bookings/refund-status", { paymentReference: ref })).body;
  const formSettles = async (ref: string, to: string, minutes = 6) => { let p = await formStatus(ref); for (let k = 0; k < minutes * 12 && p?.progress?.state !== to; k++) { await sleep(5000); p = await formStatus(ref); } assert.equal(p?.progress?.state, to, `refund still ${p?.progress?.state}`); return p; };
  const tracked = (s: Record<string, any>) => (s.booking.refundHistory ?? []).filter((e: Record<string, any>) => e.processorStatus).at(-1);
  let failedFormRef = "";
  await test("#1200 ordinary form, pending refund: shown as pending; the customer email waits until Stripe confirms, then is sent once", async () => {
    const b = await stg("seed", { card: "pm_card_pendingRefund" });
    const r = await ordinary(b.ref, { actionKind: "partial_refund_keep_active", amount: 30 }); assert.equal(r.status, 200, r.raw.slice(0, 300));
    console.log(`      straight after sending: ${r.body.refundProgress?.state}; Stripe: ${(await stripeNow(b.ref)).refunds.map((x) => `${x.status} ${x.amount}`).join()}`);
    assert.notEqual(r.body.refundProgress?.state, "successful", "not shown as refunded while Stripe has it pending");
    const held = await until(b.ref, (x) => Boolean(tracked(x)));
    assert.equal(tracked(held).customerEmailStatus, "waiting_for_stripe", "the customer email is held while the refund is pending");
    await formSettles(b.ref, "successful");
    const after = await until(b.ref, (x) => tracked(x)?.customerEmailStatus !== "waiting_for_stripe");
    console.log(`      once Stripe confirmed: customer email ${tracked(after).customerEmailStatus} at ${tracked(after).customerEmailStatusAt} (email cannot leave staging)`);
    assert.notEqual(tracked(after).customerEmailStatus, "waiting_for_stripe"); assert.ok(tracked(after).customerEmailStatusAt);
    await formStatus(b.ref); await formStatus(b.ref);
    assert.equal((await stg("state", { ref: b.ref })).booking.refundHistory.filter((e: Record<string, any>) => e.customerEmailStatusAt).length, 1, "released once");
    assert.equal((await stripeNow(b.ref)).refunds.length, 1, "one Stripe refund");
  });
  await test("#1200 ordinary form, refund that fails: total put right; nothing re-sent; the customer email is not left waiting", async () => {
    const b = await stg("seed", { card: "pm_card_refundFail" }); failedFormRef = b.ref;
    const r = await ordinary(b.ref, { actionKind: "partial_refund_keep_active", amount: 30 }); assert.equal(r.status, 200, r.raw.slice(0, 300));
    console.log(`      straight after sending: ${r.body.refundProgress?.state}`);
    await formSettles(b.ref, "failed");
    const s = await until(b.ref, (x) => x.booking.amountRefunded === 0 && ["skipped", "sent", "failed", "pending"].includes(tracked(x)?.customerEmailStatus));
    console.log(`      customer email: ${tracked(s).customerEmailStatus}; Stripe: ${(await stripeNow(b.ref)).refunds.map((x) => x.status).join()}`);
    assert.equal(s.booking.amountRefunded, 0);
    // Never announced if it fails before Stripe confirms; a refund Stripe first reports "succeeded" and fails later was emailed at success, as before.
    assert.ok(["skipped", "sent", "failed"].includes(tracked(s).customerEmailStatus), tracked(s).customerEmailStatus);
    assert.equal((await stripeNow(b.ref)).refunds.length, 1, "nothing re-sent");
  });
  await test("#1201 Paid another way after that failure: recorded once; repeats and over-payment refused; nothing through Stripe", async () => {
    assert.ok(failedFormRef, "needs the failed refund above");
    const s = await until(failedFormRef, (x) => (x.booking.refundsFailedAtProcessor ?? []).length > 0);
    const failedId = s.booking.refundsFailedAtProcessor[0].id;
    const body = { paymentReference: failedFormRef, failedRefundId: failedId, amount: 30, paidOn: uk(new Date()).slice(0, 10), method: "bank_transfer", reference: "STG-BANK-1", recordedBy: "Staging", idempotencyKey: `stg-paw-${Date.now()}`, confirmed: true, confirmOwnerKey: KEY };
    const first = await patiently(() => call("POST", "/bookings/refund-paid-another-way", body)); assert.equal(first.status, 200, first.raw.slice(0, 300));
    const again = await call("POST", "/bookings/refund-paid-another-way", body); assert.equal(again.body.alreadyRecorded, true, again.raw.slice(0, 300));
    const over = await call("POST", "/bookings/refund-paid-another-way", { ...body, idempotencyKey: `stg-paw-over-${Date.now()}` }); assert.notEqual(over.status, 200, "the failed refund is already covered");
    const after = await until(failedFormRef, (x) => x.booking.amountRefunded === 30);
    console.log(`      recorded: £${after.booking.amountRefunded} refunded in total; Stripe refunds: ${(await stripeNow(failedFormRef)).refunds.length}`);
    assert.equal((await stripeNow(failedFormRef)).refunds.length, 1, "nothing sent through Stripe");
  });

  await test("nothing tried to reach a customer, and no live address was contacted", async () => {
    const { blocked } = await stg("blocked"); console.log(`      blocked in this location: ${JSON.stringify([...new Set(blocked)])}`);
    assert.equal((await call("GET", "/staging/sandbox-status")).body.sandbox, true);
  });
  console.log(`\nincident staging rehearsal: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
void main();
