/**
 * Email migration stage 7 (owner priority, 8 Dec 2026): automatic branded acknowledgement for a
 * genuine customer email to the business mailbox, through the Email Centre ("inbound_ack").
 *
 *  I1 wording: says the email arrived and we will reply personally; never a booking, price,
 *     quotation or confirmation; no phone numbers; WhatsApp @belfasttaxi footer; threads as "Re:";
 *  I2 off unless "inbound_ack" is live: the email is stored exactly as before and nothing is sent;
 *  I3 live: ONE acknowledgement for a new customer email, threaded under it (Re:, In-Reply-To,
 *     References), replies going to bookings@, automatic-mail headers, a hidden copy to the mailbox,
 *     a marked copy in the owner's conversation, and an Email Centre record that turns Delivered;
 *  I4 webhook retries and a second delivery of the same email never send a second copy;
 *  I5 never for: our own mail, no-reply / system senders, Auto-Submitted, out-of-office, mailing
 *     lists, bounces / delivery reports, spam, service senders (fonio, Bark), marketing emails,
 *     replies in an existing conversation, or a sender acknowledged in the last 24 hours;
 *  I6 held emails: skipped once the owner has replied or after an hour; otherwise sent once;
 *  I7 an Email Centre failure never stops the email being stored;
 *  I8 simultaneous emails from one sender: exactly ONE acknowledgement (atomic 24-hour hold);
 *  I9 storage use: automatic / service mail costs no extra reads; a genuine email a bounded number.
 *
 * Run: npx tsx scripts/check-inbound-ack.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { createHmac } from "node:crypto";
import { centralEmailStatus, handleEmailCentreOwnerRoute, handleResendEmailEvents, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";
import { THREAD_SCAN, afterInboundWebhook } from "../workers/addresses/src/inbound-acknowledgement";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { handleOwnerInboxThread, handleResendInboundWebhook } from "../workers/addresses/src/owner-inbox-handlers";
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
const kvUse = { reads: 0, writes: 0 };
const KV = {
  async get(k: string, type?: string) { kvUse.reads += 1; const v = kv.get(k) ?? null; return v !== null && type === "json" ? JSON.parse(v) : v; },
  async put(k: string, v: string) { kvUse.writes += 1; kv.set(k, v); },
  async delete(k: string) { kv.delete(k); },
  async list(o: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" }; },
} as unknown as KVNamespace;

type Sent = { to: string[]; bcc?: string[]; reply_to?: string; subject: string; text: string; html: string; headers: Record<string, string>; id?: string };
const sent: Sent[] = [];
let busy = false;
let explode = false;
const received = new Map<string, Record<string, unknown>>();
const api = { detailFetches: 0 };
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/emails/receiving/")) {
    api.detailFetches += 1;
    const d = received.get(decodeURIComponent(u.split("/").pop() ?? ""));
    return d ? Response.json(d) : new Response("{}", { status: 404 });
  }
  if (!u.startsWith("https://api.resend.com/emails")) throw new Error(`unexpected fetch ${u}`);
  if (explode) throw new Error("simulated network failure");
  if (busy) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  const mail = JSON.parse(String(init?.body ?? "{}")) as Sent;
  mail.id = `re_${sent.length + 1}`;
  sent.push(mail);
  return Response.json({ id: mail.id });
}) as typeof fetch;

const SECRET = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
const coordinator = namespace(() => new QuoteLeadCoordinator(fakeState()) as never);
const baseEnv = {
  QUOTE_LEAD_COORDINATOR: coordinator.ns,
  RESEND_EMAIL_EVENTS_SECRET: SECRET,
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

function signedEvent(body: string, id: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://worker.example/email/resend-events", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` }, body });
}

/** Extra work the acknowledgement step adds while inbound_ack is off. */
async function measureOff() {
  const r0 = kvUse.reads, w0 = kvUse.writes, a0 = api.detailFetches;
  const plain = await (async () => {
    const r1 = kvUse.reads, w1 = kvUse.writes, a1 = api.detailFetches;
    seq += 1;
    const emailId = `rcv-${seq}`;
    const meta = { email_id: emailId, from: `Off <off${seq}@example.com>`, to: ["bookings@myairporttaxini.co.uk"], subject: "Off test", created_at: now().toISOString(), message_id: `<off-${seq}@x>` };
    received.set(emailId, { ...meta, headers: { "Message-ID": `<off-${seq}@x>` }, text: "hi" });
    const body = JSON.stringify({ type: "email.received", data: meta });
    const id = `msg_${seq}`, ts = String(Math.floor(Date.now() / 1000));
    await handleResendInboundWebhook(new Request("https://w/inbound/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": await signResendWebhookForTest(SECRET, id, ts, body) }, body }), offEnv as never);
    return { r: kvUse.reads - r1, w: kvUse.writes - w1, a: api.detailFetches - a1 };
  })();
  const r2 = kvUse.reads, w2 = kvUse.writes, a2 = api.detailFetches;
  await receive({ from: `Off Two <off2-${seq}@example.com>`, subject: "Off test two" }, offEnv);
  void r0; void w0; void a0;
  return { reads: kvUse.reads - r2 - plain.r, writes: kvUse.writes - w2 - plain.w, apiCalls: api.detailFetches - a2 - plain.a };
}

let seq = 0;
type Mail = { noHeaders?: boolean; from?: string; subject?: string; text?: string; headers?: Record<string, string>; message_id?: string; spam?: unknown; return_path?: string; id?: string; svix?: string };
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
    // Resend returns the full header set for a received email; a real one always has some.
    headers: m.noHeaders ? {} : { "Message-ID": m.message_id ?? `<msg-${seq}@mail.example.com>`, ...(m.headers ?? {}) },
    ...(m.spam ? { spam: m.spam } : {}),
    ...(m.return_path !== undefined ? { return_path: m.return_path } : {}),
  };
  received.set(emailId, data);
  // The webhook itself carries metadata only (no headers or body), as Resend sends it.
  const { headers: _h, text: _t, ...meta } = data;
  void _h;
  void _t;
  const body = JSON.stringify({ type: "email.received", data: meta });
  const id = m.svix ?? `msg_${seq}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const req = new Request("https://w/inbound/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": await signResendWebhookForTest(SECRET, id, ts, body) }, body });
  // Exactly what index.ts does: the unchanged inbox handler, then the acknowledgement step.
  const copy = req.clone();
  const res = await afterInboundWebhook(e as never, deps, copy, await handleResendInboundWebhook(req, e as never), undefined, fetch);
  return { res, emailId, text: await res.text() };
}

async function main() {
  // I1 — wording.
  const e = buildInboundAcknowledgementBrandedEmail({ customerName: "Aoife Kelly", subject: "Fwd: Taxi on Friday", receivedAt: "2026-12-08T10:15:00.000Z" });
  const v = visible(e.html);
  assert.equal(e.subject, "Re: Taxi on Friday");
  assert.equal(inboundAckSubject("(no subject)"), "We’ve received your email");
  for (const t of ["Thank you, Aoife", "your email has reached us", "We read every email personally and will reply as soon as we can.", "This is not a booking confirmation.", "Email received · not a booking", "Taxi on Friday", "If your journey is within the next 24 hours, please contact us on WhatsApp."]) assert.ok(v.includes(t), t);
  assert.ok(!/Get an instant quote|instant quote/i.test(v + e.text), "no quote button");
  assert.ok(!/£|\bconfirmed\b|has been booked|quote of|immediately|straight away|right away|within (an|one|\d+) (hour|minute)/i.test(v), "no price, confirmation, quotation or promise of an immediate reply");
  assert.ok(!PHONE.test(v + e.text), "no phone numbers");
  // WhatsApp @belfasttaxi is a clickable link (in the body and the footer), never the number.
  const waLinks = [...e.html.matchAll(/<a href="(https:\/\/wa\.me\/[^"]+)"[^>]*>([^<]+)<\/a>/g)];
  assert.ok(waLinks.some((m) => m[2] === "WhatsApp @belfasttaxi"), "body link labelled WhatsApp @belfasttaxi");
  assert.ok(waLinks.some((m) => m[2] === "@belfasttaxi"), "footer link");
  assert.ok(e.text.includes("WhatsApp @belfasttaxi") && !/wa\.me/.test(e.text), "plain text shows the handle, not the link number");
  // Company logo: the same hosted PNG header as every live branded email (Gmail / Outlook cannot show SVG).
  assert.match(e.html, /<img src="https:\/\/www\.myairporttaxini\.co\.uk\/email\/header-navy\.png" alt="My Airport Taxi NI" width="600"/);
  assert.ok(/#071C38/i.test(e.html) && /#2FBF4A/i.test(e.html), "navy and emerald branding");
  assert.ok(!/<button|class="?btn|Get an instant/i.test(e.html), "no call-to-action button");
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
  assert.equal(s1.headers.References, "<CAF-abc123@mail.gmail.com>", "threads in Gmail, Apple Mail and Outlook");
  assert.equal(s1.reply_to, "bookings@myairporttaxini.co.uk", "customer replies go to the business inbox");
  assert.equal(s1.headers["Auto-Submitted"], "auto-generated");
  assert.equal(s1.headers["X-Auto-Response-Suppress"], "All");
  const stored = await listInboxMessages(KV);
  const copy = stored.find((m) => m.id === `out-ack-${on.emailId}`);
  assert.ok(copy && copy.direction === "out" && copy.text.startsWith("[Automatic acknowledgement"), "marked copy in the conversation");
  assert.equal(await centralEmailStatus(env, `inbound-ack:${on.emailId}`), "accepted");
  // Owner Dashboard: the conversation shows the customer's email and the marked acknowledgement.
  const inMsg = stored.find((m) => m.id === `in-${on.emailId}`)!;
  const th = await handleOwnerInboxThread(new Request(`https://w/owner/inbox/thread?thread=${encodeURIComponent(inMsg.threadKey)}`, { headers: { "X-Owner-Key": "owner-key" } }), env as never, null);
  const thj = (await th.json()) as { messages: { id: string; direction: string }[] };
  assert.deepEqual(thj.messages.map((m) => m.direction), ["in", "out"], "conversation: customer email then acknowledgement");
  // Email Centre: listed as inbound_ack; signed Delivered event → Delivered.
  const centreRows = async () => {
    const res = await handleEmailCentreOwnerRoute(new Request("https://worker.example/owner/email-centre?type=inbound_ack", { headers: { "X-Owner-Key": "owner-key" } }), env, "https://www.myairporttaxini.co.uk", deps);
    const j = (await res!.json()) as { rows?: { type: string; status: string }[]; items?: { type: string; status: string }[] };
    return (j.rows ?? j.items ?? []).filter((r) => r.type === "inbound_ack");
  };
  assert.equal((await centreRows()).length, 1, "Email Centre lists the acknowledgement");
  const ev = JSON.stringify({ type: "email.delivered", created_at: now().toISOString(), data: { email_id: s1.id, to: s1.to, tags: { source: "email_centre" } } });
  assert.equal((await handleResendEmailEvents(signedEvent(ev, `evt_${s1.id}`), env, deps)).status, 200);
  assert.equal(await centralEmailStatus(env, `inbound-ack:${on.emailId}`), "delivered", "delivery tracked");
  assert.equal((await centreRows())[0].status, "delivered");
  console.log("OK  I3 one acknowledgement, threaded (Re:, In-Reply-To, References), replies to bookings@, automatic headers, mailbox copy, in the conversation, Delivered in the Email Centre");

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
    ["headers unavailable (cannot rule out automatic mail)", { noHeaders: true }],
  ];
  for (const [what, m] of cases) {
    await receive(m);
    assert.equal(sent.length, before5, `no acknowledgement: ${what}`);
  }
  // Existing conversation (same sender + subject already in the inbox).
  await saveInboxMessage(KV, { id: "out-owner-1", direction: "out", counterpartEmail: "sean@example.com", subject: "Re: Return trip", text: "Hi Sean", at: new Date(Date.now() - 3600_000).toISOString(), read: true, threadKey: inboxThreadKey("sean@example.com", "Return trip") });
  await receive({ from: "Sean <sean@example.com>", subject: "Return trip" });
  assert.equal(sent.length, before5, "existing conversation");
  // A real customer on googlemail.com is acknowledged.
  await receive({ from: "Robin <robin.sample@example.com>", subject: "Airport run Saturday" });
  assert.equal(sent.length, before5 + 1, "googlemail.com customer acknowledged");
  // Same sender twice: one acknowledgement within 24 hours.
  await receive({ from: "Niamh <niamh@example.com>", subject: "Question one" });
  await receive({ from: "Niamh <niamh@example.com>", subject: "Question two" });
  assert.equal(sent.length, before5 + 2, "one acknowledgement per sender per 24 hours");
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

  // I8 — simultaneous emails from one sender.
  const before8 = sent.length;
  await Promise.all([1, 2, 3, 4, 5].map((n) => receive({ from: "Maeve <maeve@example.com>", subject: `Question ${n}` })));
  assert.equal(sent.filter((x) => x.to[0].includes("maeve")).length, 1, "five at once → one acknowledgement");
  assert.equal(sent.length, before8 + 1);
  console.log("OK  I8 simultaneous emails from one sender → exactly one acknowledgement (atomic hold)");

  // I9 — storage use per email (on top of storing the email, which is unchanged).
  // Baseline: the same kind of email from a different sender with the acknowledgement off.
  const measure = async (m: Mail, other: Mail) => {
    const base = await (async () => { const r0 = kvUse.reads, w0 = kvUse.writes; await receive(other, offEnv); return { r: kvUse.reads - r0, w: kvUse.writes - w0 }; })();
    const r0 = kvUse.reads, w0 = kvUse.writes, a0 = api.detailFetches;
    await receive(m);
    return { extraReads: kvUse.reads - r0 - base.r, extraWrites: kvUse.writes - w0 - base.w, extraApiCalls: api.detailFetches - a0 - 1 };
  };
  const auto = await measure({ from: "app@user-mail.fonio.info", subject: "New phone call (fonio)" }, { from: "app@user-mail.fonio.info", subject: "New phone call (fonio) 2" });
  assert.deepEqual(auto, { extraReads: 1, extraWrites: 0, extraApiCalls: 0 }, `automatic mail: one read of the stored email, nothing else: ${JSON.stringify(auto)}`);
  const sentBefore9 = sent.length;
  const genuine = await measure({ from: "Grace <grace@example.com>", subject: "Wedding transfers" }, { from: "Hugh <hugh@example.com>", subject: "Hotel pickup" });
  assert.equal(sent.length, sentBefore9 + 1, "the measured genuine email was acknowledged");
  assert.ok(genuine.extraReads <= THREAD_SCAN + 3, `bounded reads: ${JSON.stringify(genuine)}`);
  assert.ok(genuine.extraWrites <= 2, `two extra writes (acknowledgement copy + index): ${JSON.stringify(genuine)}`);
  assert.equal(genuine.extraApiCalls, 1, "one extra Resend read (the email's headers)");
  // Off (today's production): nothing at all is read.
  const offRes = await measureOff();
  assert.deepEqual(offRes, { reads: 0, writes: 0, apiCalls: 0 }, `off: no extra work: ${JSON.stringify(offRes)}`);
  console.log(`OK  I9 storage: off +0; automatic mail +1 read, no API call; genuine email +${genuine.extraReads} reads (cap ${THREAD_SCAN}), +${genuine.extraWrites} writes, +1 Resend read`);
  console.log("\nAll inbound acknowledgement checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
