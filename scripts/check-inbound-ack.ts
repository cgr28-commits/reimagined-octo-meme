/**
 * Email migration stage 7 (owner priority, 8 Dec 2026): automatic branded acknowledgement for a
 * genuine customer email to the business mailbox, through the Email Centre ("inbound_ack").
 *
 *  I1 wording: says the email arrived and we will reply personally; never a booking, price,
 *     quotation or confirmation; no phone numbers; WhatsApp @belfasttaxi footer; threads as "Re:";
 *  I2 off unless "inbound_ack" is live: the email is stored exactly as before and nothing is sent;
 *  I3 live: ONE acknowledgement for a new customer email, threaded under it, with automatic-mail
 *     headers, a hidden copy to the mailbox, and a marked copy in the owner's conversation view;
 *  I4 webhook retries and a second delivery of the same email never send a second copy;
 *  I5 never for: our own mail, no-reply / system senders, Auto-Submitted, out-of-office, mailing
 *     lists, bounces / delivery reports, spam, service senders (fonio, Bark), marketing emails,
 *     replies in an existing conversation, or a sender acknowledged in the last 24 hours;
 *  I6 held emails: skipped once the owner has replied or after an hour; otherwise sent once;
 *  I7 an Email Centre failure never stops the email being stored.
 *
 * Run: npx tsx scripts/check-inbound-ack.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { handleResendInboundWebhook } from "../workers/addresses/src/owner-inbox-handlers";
import { listInboxMessages, saveInboxMessage, signResendWebhookForTest } from "../workers/addresses/src/owner-inbox-store";
import { buildInboundAcknowledgementBrandedEmail, inboundAckSubject } from "../shared/inbound-acknowledgement-branded";
import { inboxThreadKey } from "../shared/owner-inbox";
import type { EmailRelevance } from "../workers/addresses/src/email-ledger-do";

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
const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) { const v = kv.get(k) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string) { kv.set(k, v); },
  async delete(k: string) { kv.delete(k); },
  async list(o: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;

type Sent = { to: string[]; bcc?: string[]; subject: string; text: string; html: string; headers: Record<string, string> };
const sent: Sent[] = [];
let busy = false;
let explode = false;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/emails/receiving/")) return new Response("{}", { status: 404 });
  if (!u.startsWith("https://api.resend.com/emails")) throw new Error(`unexpected fetch ${u}`);
  if (explode) throw new Error("simulated network failure");
  if (busy) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  sent.push(JSON.parse(String(init?.body ?? "{}")) as Sent);
  return Response.json({ id: `re_${sent.length}` });
}) as typeof fetch;

const SECRET = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const baseEnv = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  RESEND_API_KEY: "re_test_never_sent",
  RESEND_WEBHOOK_SECRET: SECRET,
  OWNER_ACCESS_KEY: "owner-key",
  BOOKING_FROM_EMAIL: "bookings@myairporttaxini.co.uk",
  TRACKING_STORE: KV,
};
const LIVE = "golf_ack,inbound_ack";
const env = { ...baseEnv, EMAIL_CENTRE_LIVE_TYPES: LIVE } as unknown as EmailCentreEnv & Record<string, unknown>;
const offEnv = { ...baseEnv, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" } as unknown as EmailCentreEnv & Record<string, unknown>;
const deps = { now, alertOwner: async () => undefined, stillRelevant: (e: EmailCentreEnv, r: EmailRelevance) => emailStillRelevant(e as never, r, now()) };
const PHONE = /(?:\+?44\s?|0)(?:\d[\s-]?){9,10}\b/;
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&rsquo;|&#39;/g, "’").replace(/\s+/g, " ");

let seq = 0;
type Mail = { from?: string; subject?: string; text?: string; headers?: Record<string, string>; message_id?: string; spam?: unknown; return_path?: string; id?: string; svix?: string };
async function receive(m: Mail, e: unknown = env) {
  seq += 1;
  const emailId = m.id ?? `rcv-${seq}`;
  const data = {
    email_id: emailId,
    from: m.from ?? `Aoife Kelly <aoife${seq}@example.com>`,
    to: ["bookings@myairporttaxini.co.uk"],
    subject: m.subject ?? "Taxi to Belfast International on Friday",
    text: m.text ?? "Hi, could you give me a price for 2 people from Lisburn on Friday at 5am? Thanks",
    created_at: now().toISOString(),
    message_id: m.message_id ?? `<msg-${seq}@mail.example.com>`,
    headers: m.headers ?? {},
    ...(m.spam ? { spam: m.spam } : {}),
    ...(m.return_path !== undefined ? { return_path: m.return_path } : {}),
  };
  const body = JSON.stringify({ type: "email.received", data });
  const id = m.svix ?? `msg_${seq}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await handleResendInboundWebhook(
    new Request("https://w/inbound/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": await signResendWebhookForTest(SECRET, id, ts, body) }, body }),
    e as never,
    fetch,
    deps,
  );
  return { res, emailId, text: await res.text() };
}

async function main() {
  // I1 — wording.
  const e = buildInboundAcknowledgementBrandedEmail({ customerName: "Aoife Kelly", subject: "Fwd: Taxi on Friday", receivedAt: "2026-12-08T10:15:00.000Z" });
  const v = visible(e.html);
  assert.equal(e.subject, "Re: Taxi on Friday");
  assert.equal(inboundAckSubject("(no subject)"), "We’ve received your email");
  for (const s of ["Thank you, Aoife", "your email has reached us", "We read every email personally and will reply as soon as we can.", "This is not a booking confirmation.", "Email received · not a booking", "Taxi on Friday", "@belfasttaxi"]) assert.ok(v.includes(s) || e.text.includes(s), s);
  assert.ok(!/£|\bconfirmed\b|booking is confirmed|has been booked|quote of/i.test(v), "no price, confirmation or quotation wording");
  assert.ok(!PHONE.test(v + e.text), "no phone numbers");
  assert.equal(buildInboundAcknowledgementBrandedEmail({ customerName: "info@acme.com", subject: "x", receivedAt: "" }).text.includes("Thank you, there"), true, "no odd names");
  console.log("OK  I1 says it arrived and we'll reply personally; not a booking; no price; no phone numbers; threads as Re:");

  // I2 — off.
  const off = await receive({}, offEnv);
  assert.equal(off.text, "stored");
  assert.equal(sent.length, 0, "nothing sent while inbound_ack is not live");
  assert.ok((await listInboxMessages(KV)).some((m) => m.id === `in-${off.emailId}`), "email stored as before");
  console.log("OK  I2 off unless inbound_ack is live: stored as before, nothing sent");

  // I3 — live, one acknowledgement.
  const on = await receive({ message_id: "<CAF-abc123@mail.gmail.com>" });
  assert.equal(on.text, "stored");
  assert.equal(sent.length, 1, "one acknowledgement");
  const s1 = sent[0];
  assert.match(s1.to[0], /aoife\d+@example\.com/);
  assert.deepEqual(s1.bcc, ["bookings@myairporttaxini.co.uk"]);
  assert.equal(s1.subject, "Re: Taxi to Belfast International on Friday");
  assert.equal(s1.headers["In-Reply-To"], "<CAF-abc123@mail.gmail.com>");
  assert.equal(s1.headers["Auto-Submitted"], "auto-generated");
  assert.equal(s1.headers["X-Auto-Response-Suppress"], "All");
  const stored = await listInboxMessages(KV);
  const copy = stored.find((m) => m.id === `out-ack-${on.emailId}`);
  assert.ok(copy && copy.direction === "out" && copy.text.startsWith("[Automatic acknowledgement"), "marked copy in the conversation");
  assert.equal(await centralEmailStatus(env, `inbound-ack:${on.emailId}`), "accepted");
  console.log("OK  I3 one acknowledgement, threaded, automatic headers, mailbox copy, marked in the conversation");

  // I4 — retries.
  const before4 = sent.length;
  await receive({ id: on.emailId, svix: `msg_${seq}` });
  await receive({ id: on.emailId, from: `Aoife Kelly <aoife${seq - 1}@example.com>` });
  assert.equal(sent.length, before4, "webhook retry / second delivery: no second copy");
  console.log("OK  I4 webhook retries and repeat deliveries never send a second copy");

  // I5 — exclusions.
  const before5 = sent.length;
  const cases: Array<[string, Mail]> = [
    ["own mail", { from: "bookings@myairporttaxini.co.uk", subject: "Paid booking — X — £41" }],
    ["no-reply", { from: "no-reply@airline.example" }],
    ["Auto-Submitted", { headers: { "Auto-Submitted": "auto-replied" } }],
    ["out of office", { subject: "Out of Office: Taxi" }],
    ["automatic reply", { subject: "Automatic reply: your booking" }],
    ["mailing list", { headers: { "List-Unsubscribe": "<mailto:u@x.example>" } }],
    ["precedence bulk", { headers: { Precedence: "bulk" } }],
    ["bounce", { return_path: "<>" }],
    ["delivery report", { subject: "Undeliverable: Your quote", from: "postmaster@outlook.com" }],
    ["spam", { headers: { "X-Spam-Flag": "YES" } }],
    ["fonio", { from: "app@user-mail.fonio.info", subject: "New phone call (fonio) - check for booking request" }],
    ["Bark", { from: "emma.thompson@cmail.bark.com", subject: "Colin, there's no hidden costs at Bark" }],
    ["marketing footer", { from: "news@shop.example", text: "Big sale! Unsubscribe or manage preferences" }],
    ["reply", { headers: { "In-Reply-To": "<x@y>" } }],
  ];
  for (const [what, m] of cases) {
    await receive(m);
    assert.equal(sent.length, before5, `no acknowledgement: ${what}`);
  }
  // Existing conversation (same sender + subject already in the inbox).
  await saveInboxMessage(KV, { id: "out-owner-1", direction: "out", counterpartEmail: "sean@example.com", subject: "Re: Return trip", text: "Hi Sean", at: new Date(Date.now() - 3600_000).toISOString(), read: true, threadKey: inboxThreadKey("sean@example.com", "Return trip") });
  await receive({ from: "Sean <sean@example.com>", subject: "Return trip" });
  assert.equal(sent.length, before5, "existing conversation");
  // Same sender twice: one acknowledgement within 24 hours.
  await receive({ from: "Niamh <niamh@example.com>", subject: "Question one" });
  await receive({ from: "Niamh <niamh@example.com>", subject: "Question two" });
  assert.equal(sent.length, before5 + 1, "one acknowledgement per sender per 24 hours");
  console.log("OK  I5 never for own / no-reply / automatic / out-of-office / lists / bounces / spam / fonio / Bark / marketing / replies / existing conversations / repeat senders");

  // I6 — held emails.
  busy = true;
  const replied = await receive({ from: "Ciara <ciara@example.com>", subject: "Golf trip" });
  const waiting = await receive({ from: "Owen <owen@example.com>", subject: "Concert pickup" });
  const late = await receive({ from: "Ruth <ruth@example.com>", subject: "Airport run" });
  busy = false;
  for (const r of [replied, waiting, late]) assert.equal(await centralEmailStatus(env, `inbound-ack:${r.emailId}`), "queued", "held");
  // Owner replies to Ciara before the held acknowledgement goes.
  await saveInboxMessage(KV, { id: "out-owner-2", direction: "out", counterpartEmail: "ciara@example.com", subject: "Re: Golf trip", text: "Hi Ciara", at: new Date(Date.now() + 60_000).toISOString(), read: true, threadKey: inboxThreadKey("ciara@example.com", "Golf trip") });
  const before6 = sent.length;
  clock.offsetMs += 20 * 60_000;
  await runEmailCentreSweep(env, deps);
  clock.offsetMs += 20 * 60_000;
  await runEmailCentreSweep(env, deps);
  assert.equal(await centralEmailStatus(env, `inbound-ack:${replied.emailId}`), "skipped", "owner replied → skipped");
  assert.ok(["accepted", "delivered"].includes(String(await centralEmailStatus(env, `inbound-ack:${waiting.emailId}`))), "still unanswered → sent");
  const sent6 = sent.slice(before6).map((x) => x.to[0]);
  assert.equal(sent6.filter((t) => t.includes("ciara")).length, 0);
  assert.equal(sent6.filter((t) => t.includes("owen")).length, 1, "sent once");
  // Ruth: held past an hour → skipped, never late.
  busy = true;
  const ruthHeld = await receive({ from: "Ruth Two <ruth2@example.com>", subject: "Late" });
  busy = false;
  clock.offsetMs += 70 * 60_000;
  await runEmailCentreSweep(env, deps);
  await runEmailCentreSweep(env, deps);
  assert.equal(await centralEmailStatus(env, `inbound-ack:${ruthHeld.emailId}`), "skipped", "over an hour late → skipped");
  assert.equal(sent.filter((x) => x.to[0].includes("ruth2")).length, 0);
  console.log("OK  I6 held: skipped once the owner has replied or after an hour; otherwise sent once");

  // I7 — failure never blocks storing.
  explode = true;
  const boom = await receive({ from: "Pat <pat@example.com>", subject: "Hello" });
  explode = false;
  assert.equal(boom.text, "stored");
  assert.ok((await listInboxMessages(KV)).some((m) => m.id === `in-${boom.emailId}`));
  console.log("OK  I7 an Email Centre failure never stops the email being stored");
  console.log("\nAll inbound acknowledgement checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
