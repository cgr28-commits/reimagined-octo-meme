/**
 * Email migration stage 8 (owner order, 8 Dec 2026): card balance, short-notice "Booking Request
 * Unavailable" and account sign-in code emails in the branded template; golf test emails only to
 * the owner's approved test addresses.
 *
 *  T1 card balance (due, reminder, final reminder, paid): every line kept (balance, total,
 *     deadline, journey, reference, the pay link as the button); no telephone number;
 *  T2 "Booking Request Unavailable": every line (no payment taken, authorisation cancelled,
 *     journey, request reference); no telephone number;
 *  T3 sign-in code: the code, expiry and "ignore" line; no mailbox copy; never after 10 minutes;
 *  T4 OFF (production today): not live; one hand-over point each;
 *  T5 ON: one email each; held = queued (never sent); a held balance request is never sent once
 *     paid or after the cancellation deadline; a held "unavailable" email never after approval;
 *  T6 golf test bookings email only approved test addresses.
 *
 * Run: npx tsx scripts/check-transactional-emails.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { buildCardBalanceCustomerEmail } from "../workers/addresses/src/card-balance";
import { buildShortNoticeDeclineEmail } from "../shared/short-notice-decline-email";
import { buildCustomerLoginCodeEmail } from "../shared/customer-account";
import { sendJourneyEmailViaCentre } from "../workers/addresses/src/journey-email-centre";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import {
  ACCOUNT_LOGIN_CODE_EMAIL_TYPE, buildAccountLoginCodeBrandedEmail, buildCardBalanceBrandedEmail, buildShortNoticeDeclinedBrandedEmail,
  CARD_BALANCE_EMAIL_TYPE, SHORT_NOTICE_DECLINED_EMAIL_TYPE,
} from "../shared/transactional-emails-branded";
import { CARD_BALANCE_DUE_RELEVANCE } from "../workers/addresses/src/card-balance";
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
const CENTRE_KEY = /^(card-balance|short-notice-unavailable-|login-code-)/;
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


const ALL = [CARD_BALANCE_EMAIL_TYPE, SHORT_NOTICE_DECLINED_EMAIL_TYPE, ACCOUNT_LOGIN_CODE_EMAIL_TYPE].join(",");
const env = {
  EMAIL_CENTRE_ENABLED: "1", EMAIL_LEDGER: ledger.ns, EMAIL_INDEX: index.ns, EMAIL_CENTRE_LIVE_TYPES: ALL,
  RESEND_API_KEY: "re_test_never_sent", BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk", TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as typeof env;
const PHONE = /028 ?9602|07549|\+44 ?7549|\+44 ?28|447549/;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
const noWa = (v: string) => v.replace(/https:\/\/wa\.me\/[^"\s<]+/g, "");
const SIGNOFF = /^(My Airport Taxi NI( · .*)?|https:\/\/www\.myairporttaxini\.co\.uk\/?|Call: .*|Email: .*|Any questions\? .*)$/;
function keeps(name: string, oldText: string, b: { text: string; html: string }, extra: (line: string) => boolean = () => false) {
  for (const raw of oldText.split("\n")) {
    const line = raw.trim();
    if (!line || /^Hi\b[^\n]*,$/.test(line) || SIGNOFF.test(line) || extra(line)) continue;
    if (line.includes(" → ")) { for (const part of line.split(" → ")) assert.ok(b.text.includes(part), `${name}: ${part}`); continue; }
    const m = /^Pickup: (.+)$/.exec(line);
    if (m) { assert.ok(b.text.includes(m[1]), `${name}: ${line}`); continue; }
    assert.ok(b.text.includes(line), `${name}: keeps "${line}"`);
  }
  assert.ok(!PHONE.test(noWa(b.text)) && !PHONE.test(noWa(b.html)), `${name}: no telephone number`);
  assert.ok(/#071C38/i.test(b.html) && /header-navy\.png/.test(b.html) && b.html.includes("@belfasttaxi"), `${name}: branded`);
}

const pickup = new Date(Date.now() + 9 * 24 * 3600_000);
const pDate = pickup.toISOString().slice(0, 10);
const record = {
  paymentReference: "CB-1", customerReference: "MAT-7001", customerName: "Alex Example", customerEmail: "alex@example.com", mobileNumber: "07700900123",
  pickupLabel: "249 Rashee Road, Ballyclare", dropoffLabel: "Dublin Airport", tripDate: pDate, tripTime: "10:00", amount: 260, currency: "GBP",
  status: "confirmed", createdAt: new Date().toISOString(), paymentMethod: "DEPOSIT_CARD_BALANCE", cardBalance: { status: "link_sent", paidAmountGbp: 0 },
} as never;
const PAY = "https://www.myairporttaxini.co.uk/pay-balance/?ref=CB-1&t=abc";

async function main() {
  console.log("=== T1. Card balance emails ===");
  for (const kind of ["link", "reminder", "final", "paid"] as const) {
    const old = buildCardBalanceCustomerEmail({ kind, record, balanceGbp: 208, payUrl: kind === "paid" ? undefined : PAY });
    const b = buildCardBalanceBrandedEmail(old, kind, kind === "paid" ? undefined : PAY);
    assert.equal(b.subject, old.subject, `${kind}: same subject`);
    keeps(`card balance ${kind}`, old.text, b, (l) => l === "Pay securely by card here:" || l === PAY);
    if (kind !== "paid") {
      assert.ok(hrefs(b.html).includes(PAY), `${kind}: the same payment link`);
      assert.match(b.html, />Pay £208\.00 by card</, `${kind}: pay button with the balance`);
    } else assert.ok(!hrefs(b.html).includes(PAY), "paid: no payment link");
    assert.ok(PHONE.test(old.text), `${kind}: (the existing email shows the landline)`);
  }
  console.log("OK  T1 card balance due / reminder / final / paid: every line, pay link, no phone");

  console.log("=== T2. Booking Request Unavailable ===");
  {
    const old = buildShortNoticeDeclineEmail({ customerName: "Sam Lee", customerEmail: "s@example.com", pickupLabel: "Belfast City Hall", dropoffLabel: "Belfast International Airport (BFS)", tripDate: pDate, tripTime: "05:30", reference: "SN-1234" });
    const b = buildShortNoticeDeclinedBrandedEmail(old);
    assert.equal(b.subject, old.subject);
    keeps("unavailable", old.text, b);
    assert.match(b.text, /^Not confirmed · no payment taken$/m);
  }
  console.log("OK  T2 every line kept (nothing charged, authorisation cancelled, journey, reference), no phone");

  console.log("=== T3. Sign-in code ===");
  {
    for (const name of ["Alex Example", ""]) {
      const old = buildCustomerLoginCodeEmail({ code: "482913", name, siteUrl: "https://www.myairporttaxini.co.uk" });
      const b = buildAccountLoginCodeBrandedEmail(old, "482913");
      assert.equal(b.subject, old.subject);
      keeps("login code", old.text, b, (l) => /^Your code to sign in to My bookings is: \d+$/.test(l) || /^It expires in /.test(l));
      assert.ok(b.text.includes("Your code to sign in to My bookings is:") && b.text.includes("Code: 482913"), "the code");
      assert.ok(b.text.includes("It expires in 10 minutes.") && b.text.includes("nobody can sign in without the code"), "expiry and ignore line");
    }
    const src = readFileSync("workers/addresses/src/customer-account-handlers.ts", "utf8");
    assert.match(src, /notAfter: new Date\(Date\.now\(\) \+ 10 \* 60_000\)\.toISOString\(\),\s*ownerCopy: false,/, "never after expiry; no mailbox copy");
  }
  console.log("OK  T3 code, expiry, ignore line; no mailbox copy; never after 10 minutes");

  console.log("=== T4. OFF: not live; one hand-over each ===");
  {
    const live = (/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"$/m.exec(readFileSync("workers/addresses/wrangler.toml", "utf8"))?.[1] ?? "").split(",");
    for (const t of ALL.split(",")) {
      assert.ok(!live.includes(t), `${t}: not live until the owner approves`);
      assert.equal(routeToEmailCentre(offEnv, t, { to: "a@example.com", isTest: false }), false);
    }
    const cb = readFileSync("workers/addresses/src/card-balance.ts", "utf8");
    assert.equal(cb.match(/CARD_BALANCE_EMAIL_TYPE, \{ to: record\.customerEmail/g)?.length, 1);
    const sn = readFileSync("workers/addresses/src/short-notice-handlers.ts", "utf8");
    assert.equal(sn.match(/return sendUnavailableEmail\(env, record, email\);/g)?.length, 2, "decline and no-response expiry share one hand-over");
    assert.match(sn, /sendKey: `short-notice-unavailable-\$\{record\.reference\}`/, "one email per request");
  }
  console.log("OK  T4 off: existing senders unchanged; one hand-over each");

  console.log("=== T5. ON: one each; held = queued; re-checked ===");
  {
    const old = buildCardBalanceCustomerEmail({ kind: "link", record, balanceGbp: 208, payUrl: PAY });
    const send = (key: string, ref: string, notAfter?: string) => sendJourneyEmailViaCentre(env, deps, { type: CARD_BALANCE_EMAIL_TYPE, sendKey: key, to: "alex@example.com", email: buildCardBalanceBrandedEmail(old, "link", PAY), ...(notAfter ? { notAfter } : {}), relevance: { kind: CARD_BALANCE_DUE_RELEVANCE, ref } });
    await savePaidBookingRecord(KV, record);
    const r1 = await send("card-balance-link-CB-1", "CB-1");
    const r2 = await send("card-balance-link-CB-1", "CB-1");
    assert.deepEqual([r1.sent, r2.sent], [true, true]);
    assert.equal(centreCalls.filter((c) => c.key === "card-balance-link-CB-1").length, 1, "one email");
    limited = true;
    await savePaidBookingRecord(KV, { ...(record as object), paymentReference: "CB-2" } as never);
    await savePaidBookingRecord(KV, { ...(record as object), paymentReference: "CB-3" } as never);
    const held = await send("card-balance-final-CB-2", "CB-2");
    assert.deepEqual([held.sent, held.held], [false, true], "queued, never sent");
    await send("card-balance-final-CB-3", "CB-3");
    await send("card-balance-final-CB-4", "CB-3", new Date(Date.now() + 5 * 60_000).toISOString());
    limited = false;
    await savePaidBookingRecord(KV, { ...(record as object), paymentReference: "CB-2", cardBalance: { status: "paid", paidAmountGbp: 208 } } as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    clock.offsetMs += 10 * 60_000; await runEmailCentreSweep(env, sweepDeps as never);
    assert.equal(await centralEmailStatus(env, "card-balance-final-CB-2"), "skipped", "paid meanwhile: never sent");
    assert.equal(await centralEmailStatus(env, "card-balance-final-CB-3"), "accepted", "still due: sent once");
    assert.notEqual(await centralEmailStatus(env, "card-balance-final-CB-4"), "accepted", "never after its deadline");
    const sn = readFileSync("workers/addresses/src/short-notice-handlers.ts", "utf8");
    assert.match(sn, /if \(send\.sent \|\| send\.queued\) \{\s*record = \{ \.\.\.latest, \.\.\.\(send\.sent \? \{ declineEmailSentAt: nowIso \} : \{ declineEmailQueuedAt: nowIso \}\)/, "decline: queued recorded as queued, never sent");
    assert.match(sn, /record\.status === "SHORT_NOTICE_DECLINED" \|\| isShortNoticeResponseExpiredRecord\(record\)/, "held unavailable email only while still declined / expired");
  }
  console.log("OK  T5 on: one each; queued never sent; paid / past deadline → never sent; still due → once");

  console.log("=== T6. Golf test bookings: approved test addresses only ===");
  {
    const src = readFileSync("workers/addresses/src/bespoke-quote-handlers.ts", "utf8");
    assert.match(src, /if \(audience === "customer" && centre\?\.isTest && !parseOwnerTestEmails\(env\.GOLF_TEST_EMAILS\)\.includes\(email\.to\.trim\(\)\.toLowerCase\(\)\)\) \{\s*return finish\("skipped", \{ error: "test_recipient_not_approved" \}\);/);
    assert.ok(src.indexOf("test_recipient_not_approved") < src.indexOf("routeToEmailCentre(env as unknown as EmailCentreEnv, centre.type"), "checked before any send");
    assert.match(src, /isTest: centre\.isTest,/, "marked Test in the Email Centre");
  }
  console.log("OK  T6 golf test emails only to approved test addresses, marked Test");
  console.log("\nAll stage 8 transactional email checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
