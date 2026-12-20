/**
 * Email migration stages 5 and 6 (owner order, 8 Dec 2026): customer cancellation and refund
 * confirmations, and the golf cancellation email, in the branded template.
 *
 *  X1 every line of every existing cancellation / refund email is kept (customer cancellations
 *     over and under 24 hours, goodwill and Meet & Greet refunds, business cancellations with and
 *     without a refund, cancellations with no refund, one journey of a return, full and partial
 *     refunds while the journey stays booked); same subject; the policy links; status line never
 *     says "full refund" for a partial one, or "still booked" for a cancellation; no phone number;
 *  X2 golf cancellation: every cancelled journey, the refund line, the booking reference;
 *  X3 live in production (owner approval, 8 Dec 2026); rollback: existing senders; one hand-over each;
 *  X4 ON: one email per refund action (a retry or recovery run sends nothing more); a held email
 *     is recorded as "pending", never as "sent"; it has no time limit, so it is always sent once;
 *     rollback while held sends one copy.
 *
 * Run: npx tsx scripts/check-cancellation-emails.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, sendCentralEmail, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { buildCustomerCancellationEmails, type CancellationEmailDetails } from "../shared/booking-notifications";
import { buildGolfCancellationEmail } from "../shared/bespoke-quote-emails";
import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import {
  buildCancellationRefundBrandedEmail, buildGolfCancellationBrandedEmail, type CancellationContext,
  CANCELLATION_EMAIL_TYPE, GOLF_CANCELLATION_EMAIL_TYPE, REFUND_EMAIL_TYPE,
} from "../shared/cancellation-emails-branded";
import { sendJourneyEmailViaCentre } from "../workers/addresses/src/journey-email-centre";
import type { EmailRelevance } from "../workers/addresses/src/email-ledger-do";

const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) { const v = kv.get(k) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string) { kv.set(k, v); },
  async delete(k: string) { kv.delete(k); },
  async list(o: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);
const doUse = { requests: 0, writes: 0 };
function fakeState(): DurableObjectState & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const st = {
    data,
    storage: {
      async get<T>(k: string | string[]) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        if (Array.isArray(k)) return new Map(k.filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))])) as unknown as T;
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        doUse.writes += 1;
        if (typeof k === "object") for (const [kk, vv] of Object.entries(k)) data.set(kk, structuredClone(vv));
        else data.set(k, structuredClone(v));
      },
      async delete(k: string | string[]) {
        if (Array.isArray(k)) return k.filter((x) => data.delete(x)).length;
        return data.delete(k);
      },
      async deleteAll() {
        data.clear();
      },
      async list(opts: { prefix?: string; start?: string; end?: string; limit?: number; reverse?: boolean } = {}) {
        let keys = [...data.keys()].filter((x) => x.startsWith(opts.prefix ?? "")).sort();
        if (opts.start) keys = keys.filter((x) => x >= opts.start!);
        if (opts.end) keys = keys.filter((x) => x < opts.end!);
        if (opts.reverse) keys.reverse();
        if (opts.limit) keys = keys.slice(0, opts.limit);
        return new Map(keys.map((x) => [x, structuredClone(data.get(x))]));
      },
      async setAlarm(t: number) {
        alarm = t;
      },
      async getAlarm() {
        return alarm;
      },
      async deleteAlarm() {
        alarm = null;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  return st as unknown as DurableObjectState & { data: Map<string, unknown> };
}
function namespace<T extends { fetch(r: Request): Promise<Response> }>(make: () => T, opts: { failOn?: () => string | null } = {}) {
  const instances = new Map<string, T>();
  return {
    instances,
    ns: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        if (!instances.has(id)) instances.set(id, make());
        const inst = instances.get(id)!;
        return {
          fetch: async (url: string, init?: RequestInit) => {
            doUse.requests += 1;
            const fail = opts.failOn?.();
            if (fail && String(url).endsWith(`/${fail}`)) throw new Error("simulated Cloudflare storage outage");
            return inst.fetch(new Request(url, init));
          },
        };
      },
    } as unknown as DurableObjectNamespace,
  };
}
class TestLedger extends EmailLedger {
  protected override now(): Date {
    return now();
  }
}
class TestIndex extends EmailIndex {
  protected override now(): Date {
    return now();
  }
}
const index = namespace(() => new TestIndex(fakeState(), {}));
const ledger = namespace(() => new TestLedger(fakeState(), { EMAIL_INDEX: index.ns }));

// Every Resend call goes through global fetch here: Email Centre sends carry their send key as the
// Idempotency-Key; anything else is the existing sender (or an owner alert).
const centreCalls: { key: string; body: Record<string, unknown> }[] = [];
const oldCalls: { key: string; subject: string; text: string }[] = [];
const created = new Map<string, string>();
let limited = false;
const CENTRE_KEY = /^refund-email-/;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!String(url).includes("api.resend.com")) throw new Error(`unexpected fetch ${url}`);
  const key = new Headers(init?.headers).get("Idempotency-Key") ?? "";
  const body = JSON.parse(String(init?.body ?? "{}"));
  if (limited) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  if (CENTRE_KEY.test(key) && isCentreSend(body)) centreCalls.push({ key, body });
  else oldCalls.push({ key, subject: body.subject, text: body.text });
  const id = key || `old-${oldCalls.length}`;
  if (!created.has(id)) created.set(id, `re_${created.size + 1}`);
  return Response.json({ id: created.get(id) });
}) as typeof fetch;
// The Email Centre's hand-over always sends the branded template (header image + approved footer).
const isCentreSend = (body: { html?: string }) => /header-navy\.png/.test(String(body.html ?? ""));
const deps = { now, alertOwner: async () => undefined };
const sweepDeps = { ...deps, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };


const ALL = [CANCELLATION_EMAIL_TYPE, REFUND_EMAIL_TYPE, GOLF_CANCELLATION_EMAIL_TYPE].join(",");
const env = {
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: ledger.ns, EMAIL_INDEX: index.ns, EMAIL_CENTRE_LIVE_TYPES: ALL,
  RESEND_API_KEY: "re_test_never_sent", BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk", TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as typeof env;
const PHONE = /028 ?9602|07549|\+44 ?7549|\+44 ?28|447549/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const noWa = (v: string) => v.replace(/https:\/\/wa\.me\/[^"\s<]+/g, "");

const d = (o: Partial<CancellationEmailDetails>): CancellationEmailDetails => ({
  customerName: "Jordan Ellis", paymentReference: "TAAATEST006", customerReference: "MAT-9100", refundAmount: "£0.00", refundAmountValue: 0,
  originalAmount: "£35.00", originalAmountValue: 35, cumulativeRefunded: "£0.00", remainingPaid: "£35.00", tripLabel: "Airport pickup",
  pickupLabel: "Belfast City Centre", dropoffLabel: "George Best Belfast City Airport", tripDate: "2026-10-06", tripTime: "12:55",
  cancelBooking: true, within24h: true, reasonCategory: "customer_cancelled_under_24h", bookingRemainsActive: false, actionKind: "cancel_no_refund",
  cancellationReceivedAt: "2026-10-06T09:00:00Z", ownerNotes: "SECRET_OWNER_NOTE", ...o,
} as CancellationEmailDetails);
const full = { within24h: false, refundAmount: "£35.00", refundAmountValue: 35, cumulativeRefunded: "£35.00", remainingPaid: "£0.00" };
// One journey of a return cancelled: the real refund engine sends cancelBooking=false.
const LEG = { cancelBooking: false, bookingRemainsActive: true, within24h: false, refundAmount: "£17.50", refundAmountValue: 17.5, cumulativeRefunded: "£17.50", remainingPaid: "£17.50", tripLabel: "Belfast City Centre ↔ BHD (return)", reasonCategory: "customer_cancelled_over_24h", actionKind: "cancel_leg_partial_refund" };
const OUT = { date: "2026-10-06", time: "12:55", from: "Belfast City Centre", to: "George Best Belfast City Airport" };
const RET = { date: "2026-10-13", time: "18:30", from: "George Best Belfast City Airport", to: "Belfast City Centre" };
const money = (v: string) => Number(v.replace(/[^\d.]/g, ""));
function contextFor(name: string, x: CancellationEmailDetails): CancellationContext {
  const isReturn = Boolean(x.cancelledLeg) || /return/.test(name);
  return {
    cancelBooking: x.cancelBooking, ...(x.cancelledLeg ? { cancelledLeg: x.cancelledLeg } : {}),
    cancelledLegsAfter: /both now cancelled/.test(name) ? ["outbound", "return"] : x.cancelledLeg ? [x.cancelledLeg] : [],
    outbound: OUT, ...(isReturn ? { return: RET } : {}),
    refundAmountValue: x.refundAmountValue, cumulativeRefundedValue: money(x.cumulativeRefunded), originalAmountValue: x.originalAmountValue,
    bookingReference: x.customerReference || x.paymentReference,
  };
}
const VARIANTS: Array<[string, Partial<CancellationEmailDetails>]> = [
  ["under 24h, no refund", {}],
  ["under 24h, goodwill part refund", { refundAmount: "£10.00", refundAmountValue: 10, cumulativeRefunded: "£10.00", remainingPaid: "£25.00", actionKind: "cancel_partial_refund" } as never],
  ["under 24h, Meet & Greet refund", { refundAmount: "£15.00", refundAmountValue: 15, cumulativeRefunded: "£15.00", remainingPaid: "£20.00", meetGreetRefund: true } as never],
  ["over 24h, full refund", { ...full, reasonCategory: "customer_cancelled_over_24h", actionKind: "cancel_full_refund" } as never],
  ["over 24h, partial refund on cancel", { within24h: false, refundAmount: "£20.00", refundAmountValue: 20, cumulativeRefunded: "£20.00", remainingPaid: "£15.00", reasonCategory: "customer_cancelled_over_24h", actionKind: "cancel_partial_refund" } as never],
  ["business cancelled, refund", { ...full, reasonCategory: "business_cancelled", actionKind: "cancel_full_refund" } as never],
  ["business cancelled, no refund", { within24h: false, reasonCategory: "business_cancelled" } as never],
  ["cancel, no refund (goodwill £0, over 24h)", { within24h: false, reasonCategory: "goodwill" } as never],
  ["return journey cancelled, refund", { ...LEG, cancelledLeg: "return" } as never],
  ["outbound journey cancelled, refund", { ...LEG, cancelledLeg: "outbound" } as never],
  ["second journey cancelled (both now cancelled)", { ...LEG, cancelledLeg: "return", cumulativeRefunded: "£35.00", remainingPaid: "£0.00" } as never],
  ["whole return booking cancelled, full refund", { ...full, reasonCategory: "customer_cancelled_over_24h", actionKind: "cancel_full_refund" } as never],
  ["no customer reference", { ...full, customerReference: undefined, reasonCategory: "customer_cancelled_over_24h" } as never],
  ["refund, journey stays booked (partial)", { cancelBooking: false, bookingRemainsActive: true, within24h: false, refundAmount: "£10.00", refundAmountValue: 10, cumulativeRefunded: "£10.00", remainingPaid: "£25.00", reasonCategory: "goodwill", actionKind: "partial_refund" } as never],
  ["refund, journey stays booked (full)", { ...full, cancelBooking: false, bookingRemainsActive: true, reasonCategory: "goodwill", actionKind: "full_refund" } as never],
  ["refund, second partial (running total)", { cancelBooking: false, bookingRemainsActive: true, within24h: false, refundAmount: "£5.00", refundAmountValue: 5, cumulativeRefunded: "£15.00", remainingPaid: "£20.00", reasonCategory: "goodwill", actionKind: "partial_refund" } as never],
];

function keepsEveryLine(name: string, oldText: string, b: { text: string; html: string }) {
  for (const raw of oldText.split("\n")) {
    const line = raw.trim();
    if (!line || /^Hi [^,]+,$/.test(line) || line === "My Airport Taxi NI" || /^https:\/\/www\.myairporttaxini\.co\.uk\/?$/.test(line)) continue;
    if (line === "About your payment") { assert.ok(b.text.includes("About your payment: "), `${name}: payment section`); continue; }
    if (/^https:\/\//.test(line)) { assert.ok(hrefs(b.html).includes(line) && b.text.includes(line), `${name}: link ${line}`); continue; }
    if (/^You can read our .+ here:$/.test(line)) { assert.ok(b.text.includes(line.replace(/ here:$/, " using the links below.")), `${name}: ${line}`); continue; }
    const kvm = /^(Trip|When|Pickup|Drop-off): (.+)$/.exec(line);
    if (kvm) { assert.ok(b.text.includes(kvm[2]), `${name}: ${line} (in the journey panel)`); continue; }
    if (line.includes(" → ")) { for (const part of line.split(" → ")) assert.ok(b.text.includes(part), `${name}: ${part}`); continue; }
    assert.ok(b.text.includes(line), `${name}: keeps "${line}"`);
  }
}

async function main() {
  console.log("=== X1. Every line of every cancellation / refund email kept; status honest; no phone ===");
  let n = 0;
  for (const [name, o] of VARIANTS) {
    const details = d(o);
    const old = buildCustomerCancellationEmails(details).customer;
    assert.ok(old, `${name}: the existing builder sends a customer email`);
    const ctx = contextFor(name, details);
    const b = buildCancellationRefundBrandedEmail(old!, ctx);
    n++;
    const status = /^(Booking cancelled|Partial refund issued|Full refund issued|Return journey cancelled|Outbound journey cancelled)[^\n]*$/m.exec(b.text)?.[0] ?? "";
    const full = ctx.originalAmountValue - ctx.cumulativeRefundedValue < 0.01;
    const refundWords = ctx.refundAmountValue <= 0 ? "no refund issued" : full ? "full refund issued" : "partial refund issued";
    if (details.cancelledLeg) {
      const both = /both now cancelled/.test(name);
      const Leg = details.cancelledLeg === "return" ? "Return" : "Outbound";
      const cancelled = details.cancelledLeg === "return" ? RET : OUT;
      const other = details.cancelledLeg === "return" ? OUT : RET;
      const fmt = (j: typeof OUT) => `${j.date.slice(8, 10)}-${j.date.slice(5, 7)}-${j.date.slice(0, 4)} at ${j.time}, ${j.from} → ${j.to}`;
      assert.ok(b.text.includes(`Your ${details.cancelledLeg} journey on ${fmt(cancelled)} has been cancelled.`), `${name}: names the cancelled journey with date, time and route`);
      if (both) {
        assert.equal(status, `Booking cancelled · ${refundWords}`, `${name}: whole booking only once every journey is cancelled`);
        assert.ok(b.text.includes("so your whole booking is now cancelled"));
        assert.match(b.subject, /^Booking Cancelled & Refund – MAT-9100$/);
      } else {
        assert.equal(status, `${Leg} journey cancelled · ${refundWords}`, `${name}: status names the journey (${status})`);
        assert.ok(b.text.includes(`journey on ${fmt(other)} is still booked as scheduled.`), `${name}: confirms the remaining journey with date, time and route`);
        assert.ok(!/Your booking has been (successfully )?cancelled|Booking status: Cancelled/.test(b.text), `${name}: never says the whole booking is cancelled`);
        assert.match(b.subject, new RegExp(`^${Leg} Journey Cancelled & Refund – MAT-9100$`));
      }
      assert.ok(b.text.includes(details.refundAmount) && b.text.includes("Please allow 5–7 working days"), `${name}: refund amount and timing kept`);
      for (const row of ["Amount refunded: ", "Total refunded to date: ", "Original payment amount: ", "Original payment method: ", "Booking reference: MAT-9100"]) assert.ok(b.text.includes(row), `${name}: ${row}`);
    } else {
      assert.equal(b.subject, old!.subject, `${name}: same subject`);
      if (ctx.return && details.cancelBooking) {
        // Whole return booking: both journeys shown, each with its own date, time and route.
        for (const j of [OUT, RET]) assert.ok(b.text.includes(`${j.from} → ${j.to}`) && b.text.includes(`${j.date.slice(8, 10)}-${j.date.slice(5, 7)}-${j.date.slice(0, 4)} at ${j.time}`), `${name}: journey ${j.from} → ${j.to}`);
        assert.equal((b.text.match(/ · cancelled\)/g) ?? []).length, 2, `${name}: both journeys marked cancelled`);
        const oldNoJourney = old!.text.split("\n").filter((l) => !/^(Airport pickup|\d+ \w+ \d{4} · .+|.+ → .+)$/.test(l.trim())).join("\n");
        keepsEveryLine(name, oldNoJourney, b);
      } else keepsEveryLine(name, old!.text, b);
      if (details.cancelBooking) assert.equal(status, `Booking cancelled · ${refundWords}`, `${name}: honest status (${status})`);
      else assert.equal(status, `${full ? "Full" : "Partial"} refund issued · journey still booked`, `${name}: honest status (${status})`);
    }
    if (details.refundAmountValue > 0) assert.ok(b.text.includes(details.refundAmount), `${name}: refund amount`);
    assert.ok(!PHONE.test(noWa(b.text)) && !PHONE.test(noWa(b.html)), `${name}: no telephone number`);
    assert.ok(!b.text.includes("SECRET_OWNER_NOTE") && !b.html.includes("SECRET_OWNER_NOTE"), `${name}: never owner notes`);
    assert.ok(/#071C38/i.test(b.html) && /header-navy\.png/.test(b.html) && b.html.includes("@belfasttaxi"), `${name}: branded`);
  }
  console.log(`OK  X1 ${n} cancellation / refund outcomes: every line kept, honest status, policy links, no phone, no owner notes`);

  console.log("=== X2. Golf cancellation ===");
  {
    const journeys = [
      { number: 1, date: "2027-05-12", time: "10:15", pickup: "Belfast International Airport (BFS)", destination: "Royal Portrush Golf Club", flightNumber: "EZY123" },
      { number: 2, date: "2027-05-13", time: "", pickup: "Royal Portrush Golf Club", destination: "Royal County Down", note: "pickup time to be agreed" },
    ];
    for (const refund of [null, { mode: "external_refund", refundMethod: "bank_transfer", refundAmountGbp: 120, refundedAt: "2027-05-01T10:00:00Z", refundReference: "REFUND-1" }]) {
      const record = { reference: "MATNI-BQ-1", customer: { name: "Tom Brown", email: "t@example.com" },
        golf: { requestType: "several_days", journeys, party: { golfers: 4, otherPassengers: 0, golfBags: 4, suitcases: 4 } },
        golfCancellation: { ...(refund ?? { mode: "cancel_only" }) } } as unknown as BespokeQuoteRecord;
      const old = buildGolfCancellationEmail(record, "MAT-0169");
      const b = buildGolfCancellationBrandedEmail(old);
      assert.equal(b.subject, old.subject);
      for (const raw of old.text.split("\n")) {
        const line = raw.trim();
        if (!line || /^Hi [^,]+,$/.test(line) || ["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk"].includes(line)) continue;
        if (line === "Cancelled journeys") { assert.ok(b.text.includes("Cancelled journeys")); continue; }
        assert.ok(b.text.includes(line), `golf: keeps "${line}"`);
      }
      assert.ok(!PHONE.test(noWa(b.text)) && !PHONE.test(noWa(b.html)), "golf: no telephone number");
      assert.ok(/#071C38/i.test(b.html) && b.html.includes("@belfasttaxi"));
    }
  }
  console.log("OK  X2 golf cancellation: every cancelled journey, refund line (when refunded), booking reference; no phone");

  console.log("=== X3. OFF: not live; existing senders; one hand-over each ===");
  {
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    for (const t of ALL.split(",")) {
      assert.ok(live.includes(t), `${t}: live in production (owner approval, 8 Dec 2026)`);
      assert.equal(routeToEmailCentre(offEnv, t, { to: "j@example.com", isTest: false }), false, `${t}: off when removed (rollback)`);
    }
    const refunds = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
    assert.equal(refunds.match(/sendRefundEmailViaCentre\(env, \{/g)?.length, 1, "one hand-over point for cancellation / refund emails");
    // Since #1200 (16 Dec 2026) the choice is made first and the email sent (or held for Stripe) after: same rule.
    assert.match(refunds, /const viaCentre = routeToEmailCentre\(env as unknown as EmailCentreEnv, centreType, \{ to: record\.customerEmail, isTest: false \}\);\s*const held: HeldRefundEmail = viaCentre\s*\? \{\s*via: "centre"/, "either the Email Centre or the existing sender, never both: the choice");
    assert.match(refunds, /return held\.via === "centre"\s*\? sendRefundEmailViaCentre\(env, \{[^]*?: trySendBrandedCustomerEmail\(/, "either the Email Centre or the existing sender, never both: the send");
    assert.match(refunds, /const centreType = input\.cancelBooking \|\| cancelledLeg \? CANCELLATION_EMAIL_TYPE : REFUND_EMAIL_TYPE;/, "a cancelled journey is always a cancellation email");
    assert.match(refunds, /buildCancellationRefundBrandedEmail\(customerExisting, \{\s*cancelBooking: input\.cancelBooking,\s*\.\.\.\(cancelledLeg \? \{ cancelledLeg \} : \{\}\),\s*cancelledLegsAfter: record\.cancelledLegs \?\? \[\],/, "the engine's own facts decide which journey is cancelled");
    assert.match(refunds, /sendKey: `refund-email-\$\{record\.paymentReference\}-\$\{input\.auditId\}`/, "one email per refund action");
    assert.match(refunds, /const suppressCustomerEmails = record\.isRefundTest === true \|\| unsuccessfulPickupRefund;/, "refund tests still never email the customer");
    // The exact rule, so it can't be widened: only a refund that neither cancels the booking nor one journey of it.
    assert.match(
      refunds,
      /const unsuccessfulPickupRefund =\s*Boolean\(record\.unsuccessfulPickups\?\.length\) && !input\.cancelBooking && !cancelledLeg;/,
      "only a refund sent from an unsuccessful pickup is held back; cancelling the other journey still emails the customer",
    );
    assert.equal((refunds.match(/suppressCustomerEmails\b/g) ?? []).length, 3, "no other use of the suppression switch");
    const bespoke = readFileSync("workers/addresses/src/bespoke-quote-handlers.ts", "utf8");
    assert.equal(bespoke.match(/golfCancellationHandover\(env, latest, /g)?.length, 1, "golf cancellation: one hand-over");
  }
  console.log("OK  X3 off: existing senders unchanged; refund tests still suppressed; one hand-over each");

  console.log("=== X4. ON: one email per refund action; held = pending, never sent; always sent once ===");
  {
    const old = buildCustomerCancellationEmails(d({ ...full, reasonCategory: "customer_cancelled_over_24h" } as never)).customer!;
    const send = (key: string, e = env) => sendJourneyEmailViaCentre(e, deps, { type: CANCELLATION_EMAIL_TYPE, sendKey: key, to: "j@example.com", email: buildCancellationRefundBrandedEmail(old) });
    const r1 = await send("refund-email-PAY1-audit1");
    const r2 = await send("refund-email-PAY1-audit1");
    assert.deepEqual([r1.sent, r2.sent], [true, true]);
    assert.equal(centreCalls.filter((c) => c.key === "refund-email-PAY1-audit1").length, 1, "a retry sends nothing more");
    assert.deepEqual(centreCalls[0].body.bcc, ["bookings@myairporttaxini.co.uk"], "mailbox copy");
    limited = true;
    const held = await send("refund-email-PAY2-audit1");
    assert.deepEqual([held.sent, held.held], [false, true], "held: not sent");
    const refunds = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
    assert.match(refunds, /customerEmailStatus = customerEmailResult\.sent \? "sent" : "held" in customerEmailResult && customerEmailResult\.held \? "pending" : "failed";/, "held is recorded as pending");
    const rb = await send("refund-email-PAY3-audit1");
    assert.equal(rb.held, true);
    limited = false;
    // No time limit: still sent days later; rollback while held also sends one copy.
    clock.offsetMs += 3 * 24 * 3600_000;
    await runEmailCentreSweep(env, sweepDeps as never);
    await runEmailCentreSweep(offEnv, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "refund-email-PAY2-audit1"), "accepted", "held confirmation still sent once");
    assert.equal(await centralEmailStatus(env, "refund-email-PAY3-audit1"), "accepted", "rollback while held: one copy");
    for (const k of ["refund-email-PAY2-audit1", "refund-email-PAY3-audit1"]) assert.equal(centreCalls.filter((c) => c.key === k).length, 1, `${k}: one copy`);
    void sendCentralEmail;
  }
  console.log("OK  X4 on: one per refund action; held = pending (never sent), always delivered once; rollback one copy");
  console.log("=== X5. One journey cancelled with no refund (owner decision, 8 Dec 2026) ===");
  {
    const old = buildCustomerCancellationEmails(d({ ...LEG, refundAmount: "£0.00", refundAmountValue: 0, cumulativeRefunded: "£0.00", remainingPaid: "£35.00", cancelledLeg: "return" } as never)).customer;
    assert.equal(old, null, "the existing builder sends nothing for this case");
    const b = buildCancellationRefundBrandedEmail(
      { subject: "", text: "Hi Jordan,\n\nCustomer: Jordan Ellis\nBooking reference: MAT-9100", html: "" } as never,
      { cancelBooking: false, cancelledLeg: "return", cancelledLegsAfter: ["return"], outbound: OUT, return: RET, refundAmountValue: 0, cumulativeRefundedValue: 0, originalAmountValue: 35, bookingReference: "MAT-9100" },
    );
    assert.equal(b.subject, "Return Journey Cancelled – MAT-9100");
    assert.ok(b.text.includes("Your return journey on 13-10-2026 at 18:30, George Best Belfast City Airport → Belfast City Centre has been cancelled."));
    assert.ok(b.text.includes("No refund is due for this journey."), "confirms no refund is due");
    assert.ok(b.text.includes("Your outbound journey on 06-10-2026 at 12:55, Belfast City Centre → George Best Belfast City Airport is still booked as scheduled."));
    assert.match(b.text, /^Return journey cancelled · no refund due$/m);
    assert.ok(!/refund issued|refunded/i.test(b.text), "never claims a refund");
    const refunds = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
    assert.match(refunds, /!emailBundle\.customer &&\s*cancelledLeg &&\s*input\.refundAmount <= 0 &&\s*routeToEmailCentre\(env as unknown as EmailCentreEnv, CANCELLATION_EMAIL_TYPE/, "only through the Email Centre");
    assert.match(refunds, /if \(customerExisting && !suppressCustomerEmails\)/, "£1 Refund Tests still never email the customer");
  }
  console.log("OK  X5 one journey cancelled, no refund: names it, no refund due, other journey still booked");
  console.log("\nAll cancellation and refund email checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
