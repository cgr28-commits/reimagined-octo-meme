/**
 * Email foundations (Email Centre) — template, central sender, ledger, webhook,
 * queue/outage, reconciliation, owner alerts, owner API and incoming-mail guard.
 * Real EmailLedger Durable Object on fake storage, mock Resend API. No network.
 *
 * Run: npx tsx scripts/check-email-foundations.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { renderBrandedEmail, PHONE_NUMBER_PATTERN, type BrandedEmailSpec } from "../shared/branded-email-template";
import { applyEmailTransition, emailIdForSendKey, toEmailIndexRow, type EmailRecord } from "../shared/email-ledger";
import { decideInboundAcknowledgement, type InboundEmailFacts } from "../shared/inbound-email-guard";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import {
  handleEmailCentreOwnerRoute,
  handleResendEmailEvents,
  retryCentralEmail,
  runEmailCentreSweep,
  sendCentralEmail,
  type EmailCentreEnv,
  routeToEmailCentre,
} from "../workers/addresses/src/email-centre";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);

const kv = new Map<string, { value: string; metadata?: unknown }>();
/** Workers KV calls made by the Email Centre (must stay at zero: it uses Durable Objects only). */
const kvOps = { get: 0, put: 0, delete: 0, list: 0 };
const KV = {
  async get(key: string) {
    kvOps.get += 1;
    return kv.get(key)?.value ?? null;
  },
  async put(key: string, value: string, opts?: { metadata?: unknown }) {
    kvOps.put += 1;
    kv.set(key, { value, metadata: opts?.metadata });
  },
  async delete(key: string) {
    kvOps.delete += 1;
    kv.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number }) {
    kvOps.list += 1;
    const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    return { keys: keys.map((name) => ({ name, metadata: kv.get(name)?.metadata })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

/** Durable Object rows read / written (as Cloudflare bills SQLite-backed storage) and requests. */
const doUse = { requests: 0, rowsRead: 0, rowsWritten: 0, alarmsSet: 0 };
type FakeStorage = { data: Map<string, unknown>; alarm: number | null };
const storages = new Map<string, FakeStorage>();
function fakeState(name = "x"): DurableObjectState {
  const st: FakeStorage = { data: new Map(), alarm: null };
  storages.set(name, st);
  const data = st.data;
  let chain: Promise<unknown> = Promise.resolve();
  const jitter = () => new Promise((r) => setTimeout(r, Math.random() * 2));
  return {
    storage: {
      async get<T>(k: string | string[]) {
        await jitter();
        if (Array.isArray(k)) {
          doUse.rowsRead += k.length;
          return new Map(k.filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))])) as unknown as T;
        }
        doUse.rowsRead += 1;
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        await jitter();
        if (typeof k === "object") {
          for (const [kk, vv] of Object.entries(k)) data.set(kk, structuredClone(vv));
          doUse.rowsWritten += Object.keys(k).length;
          return;
        }
        doUse.rowsWritten += 1;
        data.set(k, structuredClone(v));
      },
      async delete(k: string | string[]) {
        const ks = Array.isArray(k) ? k : [k];
        doUse.rowsWritten += ks.length;
        let n = 0;
        for (const x of ks) if (data.delete(x)) n += 1;
        return Array.isArray(k) ? n : n > 0;
      },
      async list<T>(o: { prefix?: string; start?: string; end?: string; reverse?: boolean; limit?: number } = {}) {
        let keys = [...data.keys()].filter((x) => x.startsWith(o.prefix ?? "") && (o.start === undefined || x >= o.start) && (o.end === undefined || x < o.end)).sort();
        if (o.reverse) keys.reverse();
        keys = keys.slice(0, o.limit ?? keys.length);
        doUse.rowsRead += Math.max(1, keys.length);
        return new Map(keys.map((x) => [x, structuredClone(data.get(x)) as T]));
      },
      async setAlarm(t: number) {
        doUse.rowsWritten += 1;
        doUse.alarmsSet += 1;
        st.alarm = t;
      },
      async getAlarm() {
        return st.alarm;
      },
      async deleteAlarm() {
        st.alarm = null;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = chain.then(fn);
      chain = next.catch(() => undefined);
      return next;
    },
  } as unknown as DurableObjectState;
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
const instances = new Map<string, TestLedger>();
let indexInstance: TestIndex | null = null;
const INDEX = {
  idFromName: (n: string) => n,
  get: () => {
    if (!indexInstance) indexInstance = new TestIndex(fakeState("index"), {});
    return {
      fetch: (url: string, init?: RequestInit) => {
        doUse.requests += 1;
        return indexInstance!.fetch(new Request(url, init));
      },
    };
  },
} as unknown as DurableObjectNamespace;
const LEDGER = {
  idFromName: (n: string) => n,
  get: (id: string) => {
    if (!instances.has(id)) instances.set(id, new TestLedger(fakeState(id), { EMAIL_INDEX: INDEX }));
    const inst = instances.get(id)!;
    return {
      fetch: (url: string, init?: RequestInit) => {
        doUse.requests += 1;
        return inst.fetch(new Request(url, init));
      },
    };
  },
} as unknown as DurableObjectNamespace;
const indexAlarm = () => storages.get("index")?.alarm ?? null;
/** Fire the index alarm if it is due (what Cloudflare does), like production. */
async function fireAlarmIfDue(): Promise<boolean> {
  const at = indexAlarm();
  if (at === null || at > now().getTime() || !indexInstance) return false;
  storages.get("index")!.alarm = null;
  doUse.requests += 1;
  await indexInstance.alarm();
  return true;
}

// Mock Resend: honours Idempotency-Key + identical payload for 24h, like the real service.
type Mode = "ok" | "503" | "429" | "422" | "timeout" | "timeout_after_create" | "daily_quota" | "monthly_quota";
let mode: Mode = "ok";
const created = new Map<string, { id: string; body: string; at: number }>();
const calls: Array<{ key: string; body: string }> = [];
let counter = 0;
const fetchImpl = (async (_url: string, init: RequestInit) => {
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  const body = String(init.body);
  calls.push({ key, body });
  if (mode === "timeout") throw new Error("The operation timed out");
  if (mode === "503") return new Response('{"message":"service unavailable"}', { status: 503 });
  if (mode === "429") return new Response('{"name":"rate_limit_exceeded","message":"Too many requests","statusCode":429}', { status: 429 });
  // Resend's allowance refusals: nothing is created or kept (Resend docs, Dec 2026).
  if (mode === "daily_quota")
    return new Response('{"name":"daily_quota_exceeded","message":"You have reached your daily email quota.","statusCode":429}', { status: 429 });
  if (mode === "monthly_quota")
    return new Response('{"name":"monthly_quota_exceeded","message":"You have reached your monthly email quota.","statusCode":429}', { status: 429 });
  if (mode === "422") return new Response('{"message":"invalid to address"}', { status: 422 });
  const prior = created.get(key);
  if (prior && now().getTime() - prior.at < 24 * 3600_000) {
    if (prior.body !== body) return new Response('{"name":"invalid_idempotent_request"}', { status: 409 });
    return Response.json({ id: prior.id });
  }
  counter += 1;
  const id = `re_${counter}`;
  created.set(key, { id, body, at: now().getTime() });
  if (mode === "timeout_after_create") throw new Error("connection reset after the email was created");
  return Response.json({ id });
}) as unknown as typeof fetch;

const alerts: Array<{ subject: string; body: string }> = [];
const deps = { fetchImpl, now, alertOwner: async (_e: unknown, a: { subject: string; body: string }) => void alerts.push(a) };

const SECRET = "whsec_" + Buffer.from("email-events-secret-for-tests").toString("base64");
const baseEnv: EmailCentreEnv = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: LEDGER,
  EMAIL_INDEX: INDEX,
  TRACKING_STORE: KV,
  RESEND_API_KEY: "re_test_never_sent",
  RESEND_EMAIL_EVENTS_SECRET: SECRET,
  OWNER_ACCESS_KEY: "owner-key-123",
} as unknown as EmailCentreEnv;
let env: EmailCentreEnv = { ...baseEnv };

const spec = (extra: Partial<BrandedEmailSpec> = {}): BrandedEmailSpec => ({
  subject: "Your golf transfers are confirmed — MAT-1042 | My Airport Taxi NI",
  preheader: "Booking MAT-1042",
  eyebrow: "Booking confirmed",
  headline: "Your golf transfers are confirmed",
  status: { text: "Confirmed · paid in full", tone: "ok" },
  paragraphs: ["Thank you, Chris — we have received your payment."],
  journeys: { title: "Booking MAT-1042", items: [{ when: "Fri 15 Jan · 08:40", from: "Dublin Airport", to: "Bushmills Inn", detail: "Flight EI 105" }] },
  payment: { title: "Payment", rows: [["Amount paid", "£860.00 — paid in full"]] },
  button: { label: "Manage your booking", url: "https://www.myairporttaxini.co.uk/manage/abc" },
  ...extra,
});

let n = 0;
async function send(extra: Record<string, unknown> = {}) {
  n += 1;
  return sendCentralEmail(env, deps, {
    sendKey: `test-email:${n}`,
    type: "golf_confirmation",
    to: "chris@example.com",
    toName: "Chris Golfer",
    ref: "MAT-1042",
    email: renderBrandedEmail(spec()),
    ...extra,
  } as never);
}
async function record(sendKey: string): Promise<EmailRecord> {
  const r = await LEDGER.get(LEDGER.idFromName(`email:${sendKey}`) as never).fetch("https://x/get", { method: "POST", body: "{}" });
  return ((await r.json()) as { record: EmailRecord }).record;
}
function signed(body: string, id = `msg_${Math.random()}`) {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://worker.example/email/resend-events", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
    body,
  });
}
async function owner(path: string, init: RequestInit = {}, key = "owner-key-123") {
  const res = await handleEmailCentreOwnerRoute(
    new Request(`https://worker.example${path}`, { ...init, headers: { "X-Owner-Key": key, "Content-Type": "application/json" } }),
    env,
    "https://www.myairporttaxini.co.uk",
    { ...deps, bookingLookup: async (_e, ref) => (ref === "MAT-1042" ? { customerReference: "MAT-1042", pickup: "Dublin Airport" } : null) },
  );
  return { status: res!.status, json: await res!.json() };
}

const deliveredCountOf = (r: EmailRecord) => r.history.filter((h) => h.to === "delivered").length;

async function main() {
  console.log("=== E1. Template: brand, footer rule, escaping, plain text ===");
  const r = renderBrandedEmail(spec());
  for (const must of ["#071C38", "#2FBF4A", "email/header-navy.png", "@belfasttaxi", "www.myairporttaxini.co.uk", "Terms", "Privacy", 'name="color-scheme" content="light"'])
    assert.ok(r.html.includes(must), must);
  const visible = r.html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visible, PHONE_NUMBER_PATTERN, "no telephone number in visible HTML");
  assert.doesNotMatch(r.text, PHONE_NUMBER_PATTERN, "no telephone number in plain text");
  assert.doesNotMatch(r.html, /028 9602|07549|07377/, "no business phone numbers anywhere");
  assert.match(r.text, /Journey 1 · Fri 15 Jan · 08:40: Dublin Airport → Bushmills Inn/);
  assert.doesNotMatch(r.html, /Unsubscribe/, "transactional emails have no unsubscribe");
  const evil = renderBrandedEmail(spec({ headline: '<script>alert(1)</script>', button: { label: "x", url: 'javascript:alert(1)' } }));
  assert.doesNotMatch(evil.html, /<script>|javascript:/, "text escaped, unsafe links replaced");
  assert.match(renderBrandedEmail(spec({ unsubscribeUrl: "https://www.myairporttaxini.co.uk/unsubscribe/x" })).html, /Unsubscribe/);
  assert.match(r.html, /color:#071C38;-webkit-text-fill-color:#071C38;text-decoration:none;">Manage your booking/, "navy text on the emerald button");
  // Header image has its navy background built in (no transparency), so dark mode cannot hide the logo.
  const png = readFileSync("public/email/header-navy.png");
  assert.equal(png.readUInt32BE(16), 1200, "header image 1200px wide (600 at 2x)");
  assert.equal(png[25], 2, "header image is solid RGB, no transparent background");
  assert.match(r.html, /<img src="https:\/\/www\.myairporttaxini\.co\.uk\/email\/header-navy\.png"[^>]*width="600"/);
  assert.doesNotMatch(r.html, /logo-email-wide\.png/, "the transparent logo is no longer used in emails");
  const wa = renderBrandedEmail(spec({ button: { label: "Message us on WhatsApp", url: "https://wa.me/447549815538" } }));
  assert.doesNotMatch(wa.text, /7549|wa\.me/, "plain text shows WhatsApp @belfasttaxi, never the number");
  assert.match(wa.text, /Message us on WhatsApp: WhatsApp @belfasttaxi/);

  console.log("=== E2. Switched off: nothing sent, routes closed ===");
  env = { ...baseEnv, EMAIL_CENTRE_ENABLED: "0" };
  const off = await send();
  assert.equal(off.status, "skipped");
  assert.equal(calls.length, 0);
  assert.equal((await owner("/owner/email-centre")).status, 404);
  assert.equal((await handleResendEmailEvents(signed("{}"), env, deps)).status, 404);
  env = { ...baseEnv };

  console.log("=== E3. Send: accepted, same key as idempotency key, automated headers, preview stored ===");
  const ok = await send();
  assert.equal(ok.status, "accepted");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, `test-email:${n}`);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.headers["Auto-Submitted"], "auto-generated");
  assert.equal(body.from, "My Airport Taxi NI <bookings@myairporttaxini.co.uk>");
  const det3 = await owner(`/owner/email-centre/detail?id=${ok.id}`);
  assert.ok(String((det3.json as { html?: string }).html).includes("Your golf transfers are confirmed"), "email as sent comes from the stored request");
  const rec = await record(`test-email:${n}`);
  assert.equal(rec.providerMessageId, "re_1");
  assert.equal(rec.status, "accepted", "accepted, NOT delivered, until the webhook says so");

  console.log("=== E4. Duplicates: same key again and 5 at once → one email ===");
  const again = await sendCentralEmail(env, deps, { sendKey: `test-email:${n}`, type: "golf_confirmation", to: "chris@example.com", email: r });
  assert.equal(again.duplicate, true);
  assert.equal(calls.length, 1);
  n += 1;
  const key5 = `test-email:${n}`;
  const burst = await Promise.all(Array.from({ length: 5 }, () => sendCentralEmail(env, deps, { sendKey: key5, type: "t", to: "a@example.com", email: r })));
  assert.equal(burst.filter((b) => !b.duplicate).length, 1);
  assert.equal(calls.filter((c) => c.key === key5).length, 1, "one provider request for five clicks");

  console.log("=== E5. Outage (503 / 429): queued, retried later with the same key and identical bytes ===");
  mode = "503";
  const q = await send();
  assert.equal(q.status, "queued");
  const qKey = `test-email:${n}`;
  assert.equal((await runEmailCentreSweep(env, deps)).attempted, 0, "not before the retry time");
  mode = "ok";
  clock.offsetMs += 2 * 60_000;
  await runEmailCentreSweep(env, deps);
  assert.equal((await record(qKey)).status, "accepted");
  const qCalls = calls.filter((c) => c.key === qKey);
  assert.equal(qCalls.length, 2);
  assert.equal(qCalls[0].body, qCalls[1].body, "identical payload on retry");
  mode = "429";
  assert.equal((await send()).status, "queued", "rate limit queues too");
  mode = "ok";

  console.log("=== E6. Uncertain (no response): never blind re-sent; reconciled with the same key ===");
  mode = "timeout_after_create";
  const u = await send();
  const uKey = `test-email:${n}`;
  assert.equal(u.status, "uncertain");
  assert.equal(created.size >= 1, true);
  mode = "ok";
  const createdBefore = counter;
  const retried = await retryCentralEmail(env, deps, emailIdForSendKey(uKey));
  assert.equal(retried.status, "accepted");
  assert.equal(counter, createdBefore, "the email service returned the original: no second email");
  const ur = await record(uKey);
  assert.ok(ur.history.some((h) => h.note === "reconciled with the same key"));

  console.log("=== E7. Uncertain past the 24h key window → needs review, nothing sent, owner told once ===");
  mode = "timeout";
  await send();
  const oldKey = `test-email:${n}`;
  mode = "ok";
  clock.offsetMs += 24 * 3600_000;
  const before = calls.filter((c) => c.key === oldKey).length;
  await runEmailCentreSweep(env, deps);
  await runEmailCentreSweep(env, deps);
  assert.equal((await record(oldKey)).status, "needs_review");
  assert.equal(calls.filter((c) => c.key === oldKey).length, before, "no automatic resend once it cannot be reconciled");
  assert.equal(alerts.filter((a) => a.subject.includes("Needs review")).length, 1, "owner alerted once");
  const refused = await retryCentralEmail(env, deps, emailIdForSendKey(oldKey));
  assert.equal(refused.ok, false, "owner retry also refused: check with the customer first");

  console.log("=== E8. Refused by the service (422) → failed, owner told once; safe retry with the same key ===");
  mode = "422";
  const f = await send();
  const fKey = `test-email:${n}`;
  assert.equal(f.status, "failed");
  assert.equal(alerts.filter((a) => a.body.includes(fKey) || a.subject.includes("Failed")).length >= 1, true);
  const failedAlerts = alerts.length;
  mode = "ok";
  const fr = await retryCentralEmail(env, deps, emailIdForSendKey(fKey));
  assert.equal(fr.status, "accepted");
  assert.equal(alerts.length, failedAlerts, "no extra alert");

  console.log("=== E9. Delivery webhook: signed, once per event, forward only; delivered only from here ===");
  const target = await record(`test-email:3`);
  const ev = (type: string) => JSON.stringify({ type, created_at: now().toISOString(), data: { tags: { source: "email_centre" }, email_id: target.providerMessageId } });
  const bad = new Request("https://worker.example/email/resend-events", { method: "POST", headers: { "svix-id": "x", "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,AAAA" }, body: ev("email.delivered") });
  assert.equal((await handleResendEmailEvents(bad, env, deps)).status, 401);
  assert.equal((await handleResendEmailEvents(signed(ev("email.delivered"), "evt_1"), env, deps)).status, 200);
  assert.equal((await record("test-email:3")).status, "delivered");
  await handleResendEmailEvents(signed(ev("email.sent"), "evt_2"), env, deps);
  assert.equal((await record("test-email:3")).status, "delivered", "a late 'sent' never moves it back");
  const histLen = (await record("test-email:3")).history.length;
  await handleResendEmailEvents(signed(ev("email.delivered"), "evt_1"), env, deps);
  assert.equal((await record("test-email:3")).history.length, histLen, "same event id applied once");
  const sysDelivered = applyEmailTransition(await record(`test-email:2`), { to: "delivered", source: "system", at: now().toISOString() });
  assert.equal(sysDelivered, null, "nothing but the webhook can mark an email delivered");
  const bounceTarget = await record(`test-email:2`);
  const bev = JSON.stringify({ type: "email.bounced", data: { tags: { source: "email_centre" }, email_id: bounceTarget.providerMessageId, bounce: { message: "Mailbox does not exist" } } });
  await handleResendEmailEvents(signed(bev, "evt_b1"), env, deps);
  const bounced = await record("test-email:2");
  assert.equal(bounced.status, "bounced");
  assert.equal(bounced.lastError, "Mailbox does not exist");
  assert.equal(alerts.filter((a) => a.subject.includes("Bounced")).length, 1);
  await handleResendEmailEvents(signed(JSON.stringify({ type: "email.delivered", data: { tags: { source: "email_centre" }, email_id: bounceTarget.providerMessageId } }), "evt_b2"), env, deps);
  assert.equal((await record("test-email:2")).status, "bounced", "a bounce is final");
  assert.equal((await retryCentralEmail(env, deps, bounced.id)).ok, false, "no resend to a bounced address");

  console.log("=== E10. Email Centre API: owner only; search and filters; detail with preview and booking ===");
  assert.equal((await owner("/owner/email-centre", {}, "wrong")).status, 401);
  const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now().getTime() + ms));
  const D0 = day(-3 * 86400_000);
  const D1 = day(86400_000);
  const all = await owner(`/owner/email-centre?from=${D0}&to=${D1}`);
  assert.equal(all.status, 200, JSON.stringify(all.json));
  assert.ok(all.json.items.length >= 7, `${all.json.items.length} items: ${JSON.stringify(all.json.counts)}`);
  assert.ok(all.json.types.includes("golf_confirmation"));
  const byName = await owner(`/owner/email-centre?from=${D0}&to=${D1}&q=chris%20golfer`);
  assert.ok(byName.json.items.length >= 1 && byName.json.items.every((i: { to: string }) => i.to === "chris@example.com"));
  const byRef = await owner(`/owner/email-centre?from=${D0}&to=${D1}&ref=mat-1042`);
  assert.ok(byRef.json.items.every((i: { ref?: string }) => i.ref === "MAT-1042"));
  const attention = await owner(`/owner/email-centre?from=${D0}&to=${D1}&status=attention`);
  assert.ok(attention.json.items.some((i: { status: string }) => i.status === "bounced"));
  assert.ok(attention.json.items.every((i: { status: string }) => ["failed", "bounced", "complained", "needs_review", "queued", "uncertain"].includes(i.status)));
  const delivered = await owner(`/owner/email-centre?from=${D0}&to=${D1}&status=delivered`);
  assert.equal(delivered.json.items.length, 1);
  const none = await owner(`/owner/email-centre?from=2000-01-01&to=2000-01-02`);
  assert.equal(none.json.items.length, 0, "date range respected");
  const detail = await owner(`/owner/email-centre/detail?id=${emailIdForSendKey("test-email:4")}`);
  assert.equal(detail.status, 200);
  assert.ok(String(detail.json.html).includes("<!DOCTYPE html>"), "email preview as sent");
  assert.equal(detail.json.booking.pickup, "Dublin Airport", "associated booking details");
  assert.equal(detail.json.retry.allowed, false);
  const panel = readFileSync("src/components/OwnerEmailCentrePanel.tsx", "utf8");
  assert.match(panel, /sandbox=""/, "preview iframe is fully sandboxed");
  const tests = await sendCentralEmail(env, deps, { sendKey: "test-email:is-test", type: "t", to: "owner.test@example.com", isTest: true, email: r });
  assert.equal(tests.status, "accepted");
  const hidden = await owner(`/owner/email-centre?from=${D0}&to=${D1}`);
  assert.equal(hidden.json.items.some((i: { id: string }) => i.id === tests.id), false, "tests hidden by default");
  const shown = await owner(`/owner/email-centre?from=${D0}&to=${D1}&tests=1`);
  assert.equal(shown.json.items.some((i: { id: string }) => i.id === tests.id), true);

  console.log("=== E11. Preview allowlist: other recipients are never emailed ===");
  env = { ...baseEnv, EMAIL_CENTRE_ALLOWLIST: "tester@example.com" };
  const c0 = calls.length;
  assert.equal((await send({ to: "real.customer@example.com" })).status, "skipped");
  assert.equal(calls.length, c0);
  assert.equal((await send({ to: "tester@example.com" })).status, "accepted");
  env = { ...baseEnv };

  console.log("=== E12. Incoming email acknowledgements: loop, list, bounce, spam, repeat guards ===");
  const base: InboundEmailFacts = { from: "Sarah Smith <sarah@example.com>", subject: "Pickup from Belfast International", headers: {}, threadAcknowledged: false, senderAcknowledgedRecently: false };
  assert.equal(decideInboundAcknowledgement(base).acknowledge, true);
  const no = (f: Partial<InboundEmailFacts>) => assert.equal(decideInboundAcknowledgement({ ...base, ...f }).acknowledge, false, JSON.stringify(f));
  no({ headers: { "Auto-Submitted": "auto-replied" } });
  no({ headers: { Precedence: "bulk" } });
  no({ headers: { "List-Unsubscribe": "<mailto:x>" } });
  no({ headers: { "X-Autoreply": "yes" } });
  no({ subject: "Out of Office: back Monday" });
  no({ subject: "Automatic reply: Pickup" });
  no({ subject: "Undeliverable: Your booking" });
  no({ from: "MAILER-DAEMON@mail.example.com" });
  no({ from: "noreply@airline.example" });
  no({ returnPath: "<>" });
  no({ contentType: "multipart/report; report-type=delivery-status" });
  no({ spamVerdict: "spam" });
  no({ headers: { "X-Spam-Flag": "YES" } });
  no({ from: "bookings@myairporttaxini.co.uk" });
  no({ threadAcknowledged: true });
  no({ senderAcknowledgedRecently: true });
  assert.equal(decideInboundAcknowledgement({ ...base, headers: { "Auto-Submitted": "no" } }).acknowledge, true, "'no' means a person sent it");


  // -------------------------------------------------------------------------
  // Owner go-live proofs (7 Dec 2026 request)
  // -------------------------------------------------------------------------
  const setClock = (iso: string) => {
    clock.offsetMs = Date.parse(iso) - Date.now();
  };
  const sweepEvery5Min = async (untilIso: string) => {
    let runs = 0;
    while (now().getTime() < Date.parse(untilIso)) {
      clock.offsetMs += 5 * 60_000;
      await runEmailCentreSweep(env, deps);
      runs += 1;
    }
    return runs;
  };

  console.log("=== E14. Accepted but reply lost, follow-up checks fail → 'Needs review' at 25h, no second email ===");
  // Late in the evening on purpose: 25 hours later is two calendar days on.
  setClock("2027-03-09T23:40:00Z");
  mode = "timeout_after_create"; // Resend creates the email, then the reply is lost.
  const lostKey = "proof:lost-response:1";
  const lost = await sendCentralEmail(env, deps, {
    sendKey: lostKey,
    type: "golf_confirmation",
    to: "proof-one@example.com",
    toName: "Proof One",
    ref: "MAT-PROOF-1",
    email: renderBrandedEmail(spec({ subject: "PROOF 1 — lost response" })),
  });
  assert.equal(lost.status, "uncertain", "no reply: uncertain, not sent again");
  const providerEmailsAfterSend = counter;
  const firstAttemptAt = (await record(lostKey)).firstAttemptAt!;
  // Every follow-up check fails, in every way, for 25 hours: outage, no reply, rate limit, allowance.
  const failures: Mode[] = ["503", "timeout", "429", "503", "daily_quota", "timeout", "503"];
  let i = 0;
  const seen = new Set<string>();
  let turnedAt = "";
  while (now().getTime() < Date.parse(firstAttemptAt) + 25 * 3600_000 - 10 * 60_000) {
    mode = failures[i++ % failures.length];
    clock.offsetMs += 5 * 60_000;
    await runEmailCentreSweep(env, deps);
    const st = (await record(lostKey)).status;
    if (st === "needs_review" && !turnedAt) turnedAt = now().toISOString();
    if (st !== "needs_review") seen.add(st);
    // Owner presses "Retry safely" now and then during the window: still only a check.
    if (i % 40 === 0) await retryCentralEmail(env, deps, emailIdForSendKey(lostKey));
  }
  assert.deepEqual([...seen], ["uncertain"], `'Uncertain' while it can still be checked, never 'Failed' (saw ${[...seen].join(", ")})`);
  const turnedAfterH = (Date.parse(turnedAt) - Date.parse(firstAttemptAt)) / 3600_000;
  assert.ok(turnedAfterH > 23 && turnedAfterH <= 23.1, `became 'Needs review' at the 23h safety point, before Resend forgets the key at 24h (${turnedAfterH.toFixed(2)}h)`);
  const checksMade = calls.filter((c) => c.key === lostKey);
  assert.ok(checksMade.length > 8, `follow-up checks kept going beyond the 8-try limit (${checksMade.length})`);
  assert.ok(checksMade.every((c) => c.body === checksMade[0].body), "every check repeats the identical request with the same key");
  assert.equal(counter, providerEmailsAfterSend, "inside the window the email service never created a second email");
  // 25 hours after the first attempt. Show it before the sweep runs (API must not depend on it).
  setClock(new Date(Date.parse(firstAttemptAt) + 25 * 3600_000).toISOString());
  mode = "ok";
  const callsAt25h = calls.filter((c) => c.key === lostKey).length;
  const listed = await owner(`/owner/email-centre?from=2027-03-09&to=2027-03-11&ref=MAT-PROOF-1`);
  const row = (listed.json as { items: Array<{ status: string }> }).items[0];
  assert.equal(row.status, "needs_review", "list API: Needs review at 25h");
  const nrFilter = await owner(`/owner/email-centre?from=2027-03-09&to=2027-03-11&status=needs_review`);
  assert.equal((nrFilter.json as { items: unknown[] }).items.length, 1, "filter by status finds it");
  const det = await owner(`/owner/email-centre/detail?id=${emailIdForSendKey(lostKey)}`);
  const dj = det.json as { record: EmailRecord; retry: { allowed: boolean; reason: string } };
  assert.equal(dj.record.status, "needs_review", "detail API: Needs review");
  assert.equal(dj.retry.allowed, false, "Retry button off");
  const pressed = await owner("/owner/email-centre/retry", { method: "POST", body: JSON.stringify({ id: emailIdForSendKey(lostKey) }) });
  assert.equal(pressed.status, 409, "retry API refuses");
  assert.equal((pressed.json as { ok: boolean }).ok, false);
  await runEmailCentreSweep(env, deps);
  await sweepEvery5Min(new Date(now().getTime() + 6 * 3600_000).toISOString());
  const dup = await sendCentralEmail(env, deps, {
    sendKey: lostKey, type: "golf_confirmation", to: "proof-one@example.com", email: renderBrandedEmail(spec({ subject: "PROOF 1 — lost response" })),
  });
  assert.equal(dup.duplicate, true, "the original trigger firing again is a duplicate, not a new send");
  assert.equal(calls.filter((c) => c.key === lostKey).length, callsAt25h, "no request at all to the email service from 25h on");
  assert.equal(counter, providerEmailsAfterSend, "exactly one email ever created");
  assert.equal((await record(lostKey)).status, "needs_review");
  assert.equal(alerts.filter((a) => a.subject.includes("PROOF 1") && a.subject.includes("Needs review")).length, 1, "owner told once");
  console.log(`    ${checksMade.length} follow-up checks failed; Needs review from ${turnedAfterH.toFixed(2)}h; 1 email at the provider; Needs review shown at 25h; retry refused.`);

  // Same failure, but the background sweep never runs at all (e.g. cron missed): the dashboard
  // and API must still show "Needs review" at 25h and refuse a second send.
  setClock("2027-03-12T10:00:00Z");
  mode = "timeout_after_create";
  const noSweepKey = "proof:lost-response:no-sweep";
  await sendCentralEmail(env, deps, {
    sendKey: noSweepKey, type: "airport_quote", to: "proof-five@example.com", ref: "MAT-PROOF-5", email: renderBrandedEmail(spec({ subject: "PROOF 5" })),
  });
  const createdNoSweep = counter;
  clock.offsetMs += 25 * 3600_000;
  mode = "ok";
  const ns1 = (await owner(`/owner/email-centre?from=2027-03-12&to=2027-03-13&ref=MAT-PROOF-5`)).json as { items: Array<{ status: string }> };
  assert.equal(ns1.items[0].status, "needs_review", "list shows Needs review without any sweep");
  const ns2 = (await owner(`/owner/email-centre/detail?id=${emailIdForSendKey(noSweepKey)}`)).json as { record: EmailRecord; retry: { allowed: boolean } };
  assert.equal(ns2.record.status, "needs_review", "opening it records Needs review");
  assert.equal(ns2.retry.allowed, false);
  assert.equal((await owner("/owner/email-centre/retry", { method: "POST", body: JSON.stringify({ id: emailIdForSendKey(noSweepKey) }) })).status, 409);
  assert.equal(calls.filter((c) => c.key === noSweepKey).length, 1, "only the original request");
  assert.equal(counter, createdNoSweep, "no second email");

  console.log("=== E15. Daily allowance used up → held until midnight UTC, no retries used up, then sent once ===");
  setClock("2027-03-20T15:00:00Z");
  mode = "daily_quota";
  const quotaKey = "proof:daily-quota:1";
  const held = await sendCentralEmail(env, deps, {
    sendKey: quotaKey,
    type: "journey_reminder",
    to: "proof-two@example.com",
    toName: "Proof Two",
    ref: "MAT-PROOF-2",
    email: renderBrandedEmail(spec({ subject: "PROOF 2 — daily allowance" })),
  });
  assert.equal(held.status, "queued", "queued, not failed");
  let hr = await record(quotaKey);
  assert.equal(hr.heldFor, "daily_quota");
  assert.equal(hr.attempts, 0, "the refusal is not counted as a try");
  assert.equal(hr.nextAttemptAt, "2027-03-21T00:02:00.000Z", "next try just after Resend's midnight-UTC reset");
  const sweeps = await sweepEvery5Min("2027-03-20T23:59:00Z");
  hr = await record(quotaKey);
  assert.equal(hr.status, "queued", `still queued after ${sweeps} sweeps`);
  assert.equal(hr.attempts, 0, "no retries used up while held");
  assert.equal(calls.filter((c) => c.key === quotaKey).length, 1, "not hammered: no request until the reset");
  const heldRow = (await owner(`/owner/email-centre?from=2027-03-20&to=2027-03-20&ref=MAT-PROOF-2`)).json as { items: Array<{ status: string; heldFor?: string }> };
  assert.equal(heldRow.items[0].status, "queued");
  assert.equal(heldRow.items[0].heldFor, "daily_quota", "dashboard can show it is held for the allowance");
  // After the reset the allowance is used up again straight away (e.g. inbound mail): held again, still no tries used.
  await sweepEvery5Min("2027-03-21T00:05:00Z");
  hr = await record(quotaKey);
  assert.equal(hr.status, "queued");
  assert.equal(hr.attempts, 0);
  assert.equal(hr.nextAttemptAt, "2027-03-22T00:02:00.000Z", "held until the next reset");
  // A whole day of refusals would previously have exhausted the 8 tries in about 3 hours.
  await sweepEvery5Min("2027-03-21T23:59:00Z");
  assert.equal((await record(quotaKey)).status, "queued", "never 'Failed' while waiting for the allowance");
  mode = "ok";
  await sweepEvery5Min("2027-03-22T00:05:00Z");
  hr = await record(quotaKey);
  assert.equal(hr.status, "accepted", "sent after the allowance reset");
  assert.equal(hr.heldFor, undefined, "hold cleared");
  const quotaCalls = calls.filter((c) => c.key === quotaKey);
  assert.equal(quotaCalls.length, 3, "one request per day: first try, after reset 1 (refused), after reset 2 (sent)");
  assert.ok(quotaCalls.every((c) => c.body === quotaCalls[0].body), "identical request every time");
  assert.equal(alerts.filter((a) => a.subject.includes("PROOF 2")).length, 0, "no failure alert: it never failed");
  // Monthly allowance: held, checked every 6 hours, not counted as tries.
  mode = "monthly_quota";
  const monthly = await sendCentralEmail(env, deps, {
    sendKey: "proof:monthly-quota:1", type: "journey_reminder", to: "proof-three@example.com", email: renderBrandedEmail(spec({ subject: "PROOF 3" })),
  });
  assert.equal(monthly.status, "queued");
  await sweepEvery5Min(new Date(now().getTime() + 30 * 3600_000).toISOString());
  const mr = await record("proof:monthly-quota:1");
  assert.equal(mr.status, "queued");
  assert.equal(mr.heldFor, "monthly_quota");
  assert.equal(mr.attempts, 0);
  assert.equal(calls.filter((c) => c.key === "proof:monthly-quota:1").length, 6, "one check every 6 hours (0, 6, 12, 18, 24, 30h)");
  // An ordinary rate limit (not the allowance) still uses the normal short backoff.
  mode = "429";
  await sendCentralEmail(env, deps, { sendKey: "proof:rate-limit:1", type: "x_test", to: "proof-four@example.com", email: renderBrandedEmail(spec({ subject: "PROOF 4" })) });
  const rr = await record("proof:rate-limit:1");
  assert.equal(rr.attempts, 1);
  assert.equal(rr.heldFor, undefined);
  mode = "ok";
  console.log(`    held through ${sweeps} sweeps with 0 tries used; sent once after the midnight-UTC reset.`);

  console.log("=== E16. Delivered notice arriving BEFORE the email is logged → applied exactly once, no manual replay ===");
  setClock("2027-04-02T10:00:00Z");
  mode = "ok";
  const evFor = (type: string, providerId: string, at: string) => JSON.stringify({ type, created_at: at, data: { tags: { source: "email_centre" }, email_id: providerId } });
  const deliveredCount = (r: EmailRecord) => r.history.filter((h) => h.to === "delivered").length;
  // (a) Resend reports "delivered" (and retries it) before our Worker has logged the email.
  const nextId = `re_${counter + 1}`;
  const early1 = await handleResendEmailEvents(signed(evFor("email.delivered", nextId, "2027-04-02T10:00:03Z"), "evt_early_1"), env, deps);
  assert.equal(early1.status, 200);
  assert.equal(await early1.text(), "held", "held, not dropped as 'unknown email'");
  assert.equal((await handleResendEmailEvents(signed(evFor("email.delivered", nextId, "2027-04-02T10:00:03Z"), "evt_early_1"), env, deps)).status, 200, "Resend's own retry of the same notice");
  await handleResendEmailEvents(signed(evFor("email.sent", nextId, "2027-04-02T10:00:01Z"), "evt_early_0"), env, deps);
  const earlyKey = "proof:early-delivered:1";
  const earlySend = await sendCentralEmail(env, deps, {
    sendKey: earlyKey, type: "golf_confirmation", to: "proof-six@example.com", ref: "MAT-PROOF-6", email: renderBrandedEmail(spec({ subject: "PROOF 6" })),
  });
  assert.equal(earlySend.status, "accepted");
  let er = await record(earlyKey);
  assert.equal(er.providerMessageId, nextId);
  assert.equal(er.status, "delivered", "applied automatically when the email was logged");
  assert.equal(deliveredCount(er), 1, "exactly one Delivered entry");
  assert.ok(er.eventsLinkedAt, "hand-over recorded");
  // The same notice again after it was logged, and a stale 'sent': no change.
  const histBefore = er.history.length;
  await handleResendEmailEvents(signed(evFor("email.delivered", nextId, "2027-04-02T10:00:03Z"), "evt_early_1"), env, deps);
  await handleResendEmailEvents(signed(evFor("email.sent", nextId, "2027-04-02T10:00:01Z"), "evt_early_0"), env, deps);
  er = await record(earlyKey);
  assert.equal(er.history.length, histBefore, "repeat notices change nothing");
  assert.equal(er.status, "delivered");
  const erList = (await owner(`/owner/email-centre?from=2027-04-02&to=2027-04-02&ref=MAT-PROOF-6`)).json as { items: Array<{ status: string }> };
  assert.equal(erList.items.length, 1, "one row in the Email Centre");
  assert.equal(erList.items[0].status, "delivered", "Email Centre list shows Delivered");
  // The sweep later does not apply it again.
  await sweepEvery5Min("2027-04-02T10:30:00Z");
  assert.equal(deliveredCount(await record(earlyKey)), 1);

  // (b) Reply lost (uncertain) and Delivered arrives before the follow-up check: applied when reconciled.
  mode = "timeout_after_create";
  const lostId = `re_${counter + 1}`;
  const lostKey2 = "proof:early-delivered:lost-reply";
  await sendCentralEmail(env, deps, { sendKey: lostKey2, type: "golf_confirmation", to: "proof-seven@example.com", email: renderBrandedEmail(spec({ subject: "PROOF 7" })) });
  assert.equal((await record(lostKey2)).status, "uncertain");
  assert.equal(await (await handleResendEmailEvents(signed(evFor("email.delivered", lostId, now().toISOString()), "evt_lost_d"), env, deps)).text(), "held");
  mode = "ok";
  await sweepEvery5Min(new Date(now().getTime() + 10 * 60_000).toISOString()); // the automatic follow-up check
  const lr = await record(lostKey2);
  assert.equal(lr.status, "delivered", "delivered once the follow-up check linked it — nobody replayed anything");
  assert.equal(deliveredCount(lr), 1);

  // (c) Race: the notice and the send at the same moment, 25 times.
  for (let k = 0; k < 25; k++) {
    const id = `re_${counter + 1}`;
    const key = `proof:race:${k}`;
    const [sent, hooked] = await Promise.all([
      sendCentralEmail(env, deps, { sendKey: key, type: "x_test", to: `race${k}@example.com`, email: renderBrandedEmail(spec({ subject: `RACE ${k}` })) }),
      handleResendEmailEvents(signed(evFor("email.delivered", id, now().toISOString()), `evt_race_${k}`), env, deps),
    ]);
    assert.equal(sent.status === "accepted" || sent.status === "delivered", true);
    assert.equal(hooked.status, 200);
    const rr2 = await record(key);
    assert.equal(rr2.providerMessageId, id);
    assert.equal(rr2.status, "delivered", `race ${k}: delivered`);
    assert.equal(deliveredCount(rr2), 1, `race ${k}: exactly once`);
  }

  // (d) The Worker stops after logging but before the hand-over: the sweep finishes it.
  const realFetch = LEDGER.get;
  const stopKey = "proof:early-delivered:stopped";
  const stopId = `re_${counter + 1}`;
  await handleResendEmailEvents(signed(evFor("email.delivered", stopId, now().toISOString()), "evt_stop_d"), env, deps);
  (LEDGER as unknown as { get: typeof realFetch }).get = ((id: string) => {
    const stub = realFetch(id as never);
    if (String(id).startsWith("early:")) return { fetch: async () => { throw new Error("worker stopped"); } };
    return stub;
  }) as typeof realFetch;
  await sendCentralEmail(env, deps, { sendKey: stopKey, type: "x_test", to: "proof-eight@example.com", email: renderBrandedEmail(spec({ subject: "PROOF 8" })) });
  (LEDGER as unknown as { get: typeof realFetch }).get = realFetch;
  assert.equal((await record(stopKey)).status, "accepted", "hand-over did not happen yet");
  await sweepEvery5Min(new Date(now().getTime() + 5 * 60_000).toISOString());
  const sr = await record(stopKey);
  assert.equal(sr.status, "delivered", "the sweep finished the hand-over");
  assert.equal(deliveredCount(sr), 1);

  // (e) Notices for emails not sent through the Email Centre (older senders) are answered 200 and never touch a record.
  const foreign = await handleResendEmailEvents(signed(evFor("email.delivered", "re_live_old_sender", now().toISOString()), "evt_foreign"), env, deps);
  assert.equal(foreign.status, 200);
  console.log("    held before logging, applied once on logging (and after a lost reply), 25 races exact, sweep completes an interrupted hand-over.");

  console.log("=== E17. Isolated Resend test: staging may email the test inbox ONLY from onboarding@resend.dev ===");
  {
    const { installPreviewOutboundGuard } = await import("../workers/addresses/src/preview-entry");
    const realGlobalFetch = globalThis.fetch;
    const reached: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      reached.push(String(new Request(input as RequestInfo, init).url));
      return Response.json({ id: "re_stub" });
    }) as typeof fetch;
    try {
      installPreviewOutboundGuard({ PREVIEW_EMAIL_ALLOWLIST: "tester@example.com", EMAIL_TEST_INBOX: "owner-login@example.com" } as never);
      const post = (body: unknown) => fetch("https://api.resend.com/emails", { method: "POST", body: JSON.stringify(body) });
      assert.equal((await post({ from: "My Airport Taxi NI <onboarding@resend.dev>", to: ["owner-login@example.com"] })).status, 200, "test sender → test inbox: allowed");
      assert.equal((await post({ from: "My Airport Taxi NI <bookings@myairporttaxini.co.uk>", to: ["owner-login@example.com"] })).status, 403, "live domain → test inbox: blocked");
      assert.equal((await post({ from: "onboarding@resend.dev", to: ["customer@example.com"] })).status, 403, "test sender → anyone else: blocked");
      assert.equal((await post({ from: "onboarding@resend.dev", to: ["owner-login@example.com"], bcc: ["bookings@myairporttaxini.co.uk"] })).status, 403, "no extra recipients");
      assert.equal(reached.length, 1, "only the one allowed call left the Worker");
    } finally {
      globalThis.fetch = realGlobalFetch;
    }
    const live = readFileSync("workers/addresses/wrangler.toml", "utf8");
    assert.doesNotMatch(live, /EMAIL_TEST_|onboarding@resend\.dev/, "nothing of the test in the live config");
    const wf = readFileSync(".github/workflows/deploy-bespoke-preview.yml", "utf8");
    const job = wf.slice(wf.indexOf("\n  resend-test:"));
    assert.ok(job.length > 100, "the Resend test job lives in the existing preview workflow");
    assert.match(job, /environment: resend-email-test/, "runs only in the protected environment (owner approval)");
    assert.match(job, /github\.ref == 'refs\/heads\/claude\/email-foundations'/);
    assert.match(job, /inputs\.resend_test == 'dry-run' \|\| inputs\.resend_test == 'send-one'/);
    assert.match(wf, /resend_test:[\s\S]*?default: "off"/, "off unless chosen by hand");
    assert.match(wf, /^run-name: .*resend_test=\$\{\{ inputs\.resend_test \|\| 'off' \}\}/m, "the run title shows the chosen mode");
    assert.doesNotMatch(wf, /secrets\.RESEND_API_KEY\b/, "the live Resend key is never read");
    assert.doesNotMatch(job, /api\.resend\.com\/api-keys\/|api\.resend\.com\/webhooks|method: "DELETE"/, "nothing in Resend is deleted or revoked by the workflow");
    assert.match(job, /is NOT sending-only/, "a key that can read domains or keys is refused");
    assert.doesNotMatch(job, /wrangler deploy|-c "\$WRANGLER_CONFIG"/, "the test job never deploys or uses a config file");
    assert.equal(existsSync(".github/workflows/email-centre-resend-test.yml"), false, "no separate test workflow");
  }

  console.log("=== E18. Efficiency rework: Durable Object index, alarm-driven, zero Workers KV ===");
  {
    // In production Cloudflare hands the index its Worker environment; here, the test env.
    EmailIndex.sweepRunner = (_e, opts) => runEmailCentreSweep(env, deps, opts);
    const evFor = (type: string, providerId: string, at: string) => JSON.stringify({ type, created_at: at, data: { tags: { source: "email_centre" }, email_id: providerId } });
    const snap = () => ({ ...doUse });
    const diff = (a: typeof doUse, b: typeof doUse) => ({ requests: b.requests - a.requests, rowsRead: b.rowsRead - a.rowsRead, rowsWritten: b.rowsWritten - a.rowsWritten, alarmsSet: b.alarmsSet - a.alarmsSet });
    /** Step the clock minute by minute, firing the index alarm when due (what Cloudflare does). */
    async function simulate(minutes: number, each?: (minute: number) => Promise<void>) {
      let fired = 0;
      for (let m = 0; m < minutes; m++) {
        if (each) await each(m);
        clock.offsetMs += 60_000;
        if (await fireAlarmIfDue()) fired += 1;
      }
      return fired;
    }
    const pendingCount = async () => ((await (await INDEX.get("index" as never).fetch("https://email-index/stats", { method: "POST", body: "{}" })).json()) as { pending: number; alarm: string | null });
    const kvBefore = { ...kvOps };
    const deliver = async (key: string) => {
      const r = await record(key);
      if (r.providerMessageId) await handleResendEmailEvents(signed(evFor("email.delivered", r.providerMessageId, now().toISOString()), `evt_${key}`), env, deps);
    };

    // (a) Nothing pending → no alarm → no background work at all.
    setClock("2027-05-03T12:00:00Z");
    await simulate(2);
    const idle0 = snap();
    const firedIdle = await simulate(24 * 60);
    assert.equal(firedIdle, 0, "no alarms while nothing is due");
    assert.deepEqual(diff(idle0, snap()), { requests: 0, rowsRead: 0, rowsWritten: 0, alarmsSet: 0 }, "an idle day costs nothing");
    console.log("    idle day: 0 alarms, 0 requests, 0 rows");

    // (b) Normal day: 30 emails, delivered by Resend's webhook. Measure per email.
    setClock("2027-05-05T07:00:00Z");
    mode = "ok";
    const n0 = snap();
    const normalKeys: string[] = [];
    const normalFired = await simulate(15 * 60, async (m) => {
      if (m % 30 === 0) {
        const key = `load:normal:${m}`;
        normalKeys.push(key);
        await sendCentralEmail(env, deps, { sendKey: key, type: "booking_confirmation", to: `n${m}@example.com`, email: renderBrandedEmail(spec({ subject: `N ${m}` })) });
        await deliver(key);
      }
    });
    const normal = diff(n0, snap());
    for (const k of normalKeys) assert.equal((await record(k)).status, "delivered");
    assert.equal((await pendingCount()).pending, 0, "nothing left pending");
    assert.equal(indexAlarm(), null, "alarm cleared when nothing is due");
    console.log(`    normal day, ${normalKeys.length} emails: ${normal.requests} DO requests, ${normal.rowsRead} rows read, ${normal.rowsWritten} rows written, ${normalFired} alarms`);

    // (c) Busy period: 200 emails in 2 hours.
    setClock("2027-05-06T08:00:00Z");
    const b0 = snap();
    const busyKeys: string[] = [];
    await simulate(120, async () => {
      for (let i = 0; i < 2; i++) {
        const key = `load:busy:${busyKeys.length}`;
        busyKeys.push(key);
        await sendCentralEmail(env, deps, { sendKey: key, type: "booking_confirmation", to: `b${busyKeys.length}@example.com`, email: renderBrandedEmail(spec({ subject: `B ${busyKeys.length}` })) });
        await deliver(key);
      }
    });
    const busy = diff(b0, snap());
    assert.equal(busyKeys.length, 240);
    for (const k of busyKeys.slice(0, 20)) assert.equal(deliveredCountOf(await record(k)), 1);
    console.log(`    busy, ${busyKeys.length} emails in 2h: ${busy.requests} DO requests, ${busy.rowsWritten} rows written`);

    // (d) Provider outage: Resend 503 for 3 hours while 60 emails queue; then recovers.
    setClock("2027-05-07T09:00:00Z");
    mode = "503";
    const createdBefore = counter;
    const outKeys: string[] = [];
    for (let i = 0; i < 60; i++) {
      const key = `load:outage:${i}`;
      outKeys.push(key);
      await sendCentralEmail(env, deps, { sendKey: key, type: "booking_confirmation", to: `o${i}@example.com`, email: renderBrandedEmail(spec({ subject: `O ${i}` })) });
    }
    const o0 = snap();
    const callsBefore = calls.length;
    const outFired = await simulate(180);
    const outageCalls = calls.length - callsBefore;
    assert.ok(outageCalls <= 60 + 12, `during the outage: the 60 first tries plus only a few probes (${outageCalls} calls)`);
    mode = "ok";
    await simulate(180);
    for (const k of outKeys) {
      const r = await record(k);
      assert.ok(["accepted", "delivered"].includes(r.status), `${k} sent after the outage (${r.status})`);
    }
    assert.equal(counter - createdBefore, 60, "exactly 60 emails created at the provider: no duplicates");
    const outage = diff(o0, snap());
    console.log(`    outage 3h (60 queued): ${outageCalls} provider calls during it, ${outFired} alarms; after recovery all 60 sent once; ${outage.requests} DO requests`);

    // (e) Accumulated queue: daily allowance used up with 150 queued; after the reset, sent in batches.
    setClock("2027-05-08T20:00:00Z");
    mode = "daily_quota";
    const qKeys: string[] = [];
    for (let i = 0; i < 150; i++) {
      const key = `load:quota:${i}`;
      qKeys.push(key);
      await sendCentralEmail(env, deps, { sendKey: key, type: "booking_confirmation", to: `q${i}@example.com`, email: renderBrandedEmail(spec({ subject: `Q ${i}` })) });
    }
    const qCalls0 = calls.length;
    await simulate(3 * 60 + 50); // until 23:50 UTC
    assert.equal(calls.length - qCalls0, 0, "no requests while waiting for the allowance");
    mode = "ok";
    const q0 = snap();
    const created0 = counter;
    const alarmTimes: number[] = [];
    for (let m = 0; m < 120; m++) {
      clock.offsetMs += 60_000;
      if (await fireAlarmIfDue()) alarmTimes.push(now().getTime());
    }
    for (const k of qKeys) assert.equal((await record(k)).status, "accepted", `${k} sent after the reset`);
    assert.equal(counter - created0, 150, "each queued email sent exactly once");
    const minGap = Math.min(...alarmTimes.slice(1).map((t, i) => t - alarmTimes[i]));
    assert.ok(minGap >= 30_000, "alarms at least 30 s apart");
    console.log(`    accumulated queue of 150 after the reset: sent in ${alarmTimes.length} alarms (≤10 per alarm), ${diff(q0, snap()).requests} DO requests`);

    // (f) Too late to be useful: a reminder queued in an outage is skipped, never sent late.
    setClock("2027-05-10T03:00:00Z");
    mode = "503";
    await sendCentralEmail(env, deps, { sendKey: "load:reminder:late", type: "journey_reminder", to: "r@example.com", notAfter: "2027-05-10T04:00:00Z", email: renderBrandedEmail(spec({ subject: "Reminder" })) });
    const lateCreated = counter;
    // 503 may have been taken, so it is only reconciled; make the provider answer "never had it".
    mode = "429";
    await simulate(90);
    const lr = await record("load:reminder:late");
    assert.ok(["skipped", "needs_review", "uncertain", "queued"].includes(lr.status));
    mode = "429";
    await sendCentralEmail(env, deps, { sendKey: "load:reminder:late2", type: "journey_reminder", to: "r2@example.com", notAfter: new Date(now().getTime() + 30 * 60_000).toISOString(), email: renderBrandedEmail(spec({ subject: "Reminder 2" })) });
    mode = "ok";
    clock.offsetMs += 31 * 60_000;
    await fireAlarmIfDue();
    await runEmailCentreSweep(env, deps);
    assert.equal((await record("load:reminder:late2")).status, "skipped", "refused before the cut-off, then too late: skipped, not sent");
    assert.equal(counter, lateCreated, "no late reminder reached the provider");
    const already = await sendCentralEmail(env, deps, { sendKey: "load:reminder:past", type: "journey_reminder", to: "r3@example.com", notAfter: new Date(now().getTime() - 60_000).toISOString(), email: renderBrandedEmail(spec({ subject: "Reminder 3" })) });
    assert.equal(already.status, "skipped", "already too late when asked: skipped at once");

    // (g) Cloudflare refuses to store the record: nothing is sent.
    const realGet = LEDGER.get;
    (LEDGER as unknown as { get: unknown }).get = () => ({ fetch: async () => { throw new Error("Durable Object rows written limit exceeded"); } });
    const callsG = calls.length;
    const refusedStore = await sendCentralEmail(env, deps, { sendKey: "load:no-store", type: "x_test", to: "g@example.com", email: renderBrandedEmail(spec()) });
    (LEDGER as unknown as { get: unknown }).get = realGet;
    assert.equal(refusedStore.ok, false);
    assert.match(String(refusedStore.error), /ledger_unavailable/);
    assert.equal(calls.length, callsG, "no record, no send");

    // (h) Reply arrives but cannot be recorded (Cloudflare error): stays "sending", reconciled with the same key, never sent twice.
    mode = "ok";
    setClock("2027-05-11T10:00:00Z");
    const hKey = "load:reply-not-recorded";
    const created1 = counter;
    let failAccepted = true;
    (LEDGER as unknown as { get: unknown }).get = (id: string) => {
      const stub = (realGet as (i: string) => { fetch: (u: string, i?: RequestInit) => Promise<Response> })(id);
      return {
        fetch: async (u: string, init?: RequestInit) => {
          if (failAccepted && id === `email:${hKey}` && u.endsWith("/transition") && String(init?.body).includes('"to":"accepted"')) {
            failAccepted = false;
            throw new Error("Durable Object storage error");
          }
          return stub.fetch(u, init);
        },
      };
    };
    await sendCentralEmail(env, deps, { sendKey: hKey, type: "x_test", to: "h@example.com", email: renderBrandedEmail(spec()) }).catch(() => undefined);
    (LEDGER as unknown as { get: unknown }).get = realGet;
    assert.equal((await record(hKey)).status, "sending", "reply not recorded: left as 'sending'");
    await simulate(10);
    const hr2 = await record(hKey);
    assert.equal(hr2.status, "accepted", "follow-up check with the same key recovered it");
    assert.equal(counter - created1, 1, "exactly one email at the provider");

    // (i) Index unreachable for a while: the ledger retries; the index catches up; nothing scanned.
    const realIndexGet = INDEX.get;
    (INDEX as unknown as { get: unknown }).get = () => ({ fetch: async () => { throw new Error("index unavailable"); } });
    await sendCentralEmail(env, deps, { sendKey: "load:index-down", type: "x_test", to: "i@example.com", email: renderBrandedEmail(spec()) }).catch(() => undefined);
    (INDEX as unknown as { get: unknown }).get = realIndexGet;
    const ledgerState = storages.get("email:load:index-down")!;
    assert.ok((ledgerState.data.get("indexRetries") as number) >= 1, "failed index update recorded");
    assert.ok(ledgerState.alarm !== null, "ledger alarm set to retry");
    await instances.get("email:load:index-down")!.alarm();
    const iRow = ((await (await INDEX.get("index" as never).fetch("https://email-index/get", { method: "POST", body: JSON.stringify({ id: emailIdForSendKey("load:index-down") }) })).json()) as { row: { version: number } | null }).row;
    assert.ok(iRow, "index caught up after the retry");
    assert.equal(iRow!.version, (await record("load:index-down")).version, "with the latest version");

    // (j) Out-of-order index updates: an older version never overwrites a newer one.
    const latest = await record("load:index-down");
    const stale = await (await INDEX.get("index" as never).fetch("https://email-index/upsert", { method: "POST", body: JSON.stringify({ row: { ...toEmailIndexRow(latest), version: 1, status: "queued" } }) })).json() as { changed: boolean };
    assert.equal(stale.changed, false, "stale update ignored");

    // (k) The Email Centre made no Workers KV calls at all.
    assert.deepEqual({ get: kvOps.get - kvBefore.get, put: kvOps.put - kvBefore.put, delete: kvOps.delete - kvBefore.delete, list: kvOps.list - kvBefore.list }, { get: 0, put: 0, delete: 0, list: 0 }, "zero Workers KV operations");
    assert.deepEqual(kvOps, { get: 0, put: 0, delete: 0, list: 0 }, "zero Workers KV operations across every test");
    console.log(`    Workers KV operations by the Email Centre across all tests: ${JSON.stringify(kvOps)}`);
    (globalThis as { __emailCentreLoad?: unknown }).__emailCentreLoad = { normal, normalEmails: normalKeys.length, busy, busyEmails: busyKeys.length, outage, outageCalls };
  }

  console.log("=== E13. Live emails untouched: off in production; no existing sender uses the Email Centre ===");
  {
    // Production is OFF, except during an owner-approved stage, which must also set the exact
    // routing restrictions (verified against all four gates further down).
    const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
    const on = toml.match(/^EMAIL_CENTRE_ENABLED = "([^"]*)"/m)?.[1];
    assert.ok(on === "0" || on === "1", "EMAIL_CENTRE_ENABLED is set explicitly");
    if (on === "1") {
      const live = toml.match(/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"/m)?.[1];
      if (live !== undefined) {
        // Approved migrated stages only (Stage 1: golf enquiry acknowledgements).
        // Owner-approved migrated types (7 Dec 2026): request acknowledgements (Stage 1), the
        // branded Google review request (brought forward from stage 6), and Stage 2 group 1:
        // short-notice request acknowledgements and the "Quote saved" email.
        // Stage 2 group 2 part 1: short-notice payment link, alternative time, personalised quote.
        // Stage 7 (owner go-live 8 Dec 2026): automatic acknowledgement of customer emails.
        // Stage 2 group 2 part 2 (owner go-live 8 Dec 2026): Golf / Business Class quotation and expiry.
        // Stage 2 group 3: quote_followup. Stage 3 (owner go-live 8 Dec 2026): paid_confirmation.
        // Stage 4 (owner approval 8 Dec 2026): journey_reminder, driver_details, driver_on_the_way, driver_arrived.
        const approved = ["golf_ack", "business_class_ack", "event_ack", "google_review", "short_notice_received", "quote_saved", "short_notice_payment", "short_notice_alternative", "personal_quote", "inbound_ack", "golf_quotation", "business_class_quotation", "golf_quotation_expired", "business_class_quotation_expired", "quote_followup", "paid_confirmation", "journey_reminder", "driver_details", "driver_on_the_way", "driver_arrived", "airport_collection", "cancellation_confirmation", "refund_confirmation", "golf_cancellation", "updated_confirmation", "golf_booking_confirmation", "business_class_booking_confirmation", "card_balance", "short_notice_declined", "event_quotation", "event_confirmation",
          // Guest Wi-Fi invitation (owner approval, 13 Dec 2026). Still gated by the Tap & Scan switches.
          "guest_wifi_invite",
          // Staged Google review sequence (owner go-live, 19 Dec 2026). Listing them sends nothing: the
          // sequence and each reminder still have to be switched on by the owner in the dashboard.
          "review_initial", "review_reminder", "review_final"];
        for (const t of live.split(",").map((x) => x.trim()).filter(Boolean)) assert.ok(approved.includes(t), `${t} is not an approved migrated type`);
        assert.doesNotMatch(toml, /^EMAIL_CENTRE_(TYPES|ALLOWLIST) =/m, "no leftover test routing alongside a live stage");
      } else {
        assert.match(toml, /^EMAIL_CENTRE_TYPES = "golf_ack"$/m, "on only with golf_ack routing");
        assert.match(toml, /^EMAIL_CENTRE_ALLOWLIST = "colinrice876@gmail\.com"$/m, "on only with the owner's test address allowlisted");
      }
    }
  }
  // Staging proof routes: preview Worker only, never the live one.
  assert.doesNotMatch(readFileSync("workers/addresses/wrangler.toml", "utf8"), /EMAIL_CENTRE_TEST_HOOKS|EMAIL_CENTRE_PROOF_KEY/, "no proof hooks in the live config");
  const proofImporters = execSync(`grep -rl 'preview-email-proof' workers/addresses/src shared src || true`, { encoding: "utf8" }).split("\n").filter(Boolean);
  assert.deepEqual(proofImporters, ["workers/addresses/src/preview-entry.ts"], "only the preview entry loads the proof routes");
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^main = "src\/index\.ts"/m, "the live Worker starts from index.ts, not the preview entry");
  const users = execSync(`grep -rlE 'from "[./a-z-]*/email-centre"|sendCentralEmail\\(' workers/addresses/src shared src || true`, { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
  {
    // That file is allowed for one type only. It must never send as a type that is already live.
    const wiring = readFileSync("workers/addresses/src/unsuccessful-pickups-wiring.ts", "utf8");
    assert.deepEqual(wiring.match(/\btype: [^,\n]+/g), ["type: UNSUCCESSFUL_PICKUP_EMAIL_TYPE"], "unsuccessful pickups send only their own type");
    assert.match(wiring, /journeyEmailLive\(env, UNSUCCESSFUL_PICKUP_EMAIL_TYPE, to\)/, "and only when that type is live");
    assert.match(readFileSync("shared/unsuccessful-pickup-email.ts", "utf8"), /UNSUCCESSFUL_PICKUP_EMAIL_TYPE = "unsuccessful_pickup_notice"/);
  }
  assert.deepEqual(
    users,
    [
      // Stage 1 (owner-approved build, 7 Dec 2026): the golf enquiry acknowledgement only, behind routeToEmailCentre().
      "workers/addresses/src/bespoke-quote-handlers.ts",
      "workers/addresses/src/email-centre-wiring.ts",
      "workers/addresses/src/email-centre.ts",
      "workers/addresses/src/index.ts",
      "workers/addresses/src/preview-email-proof.ts",
      // Google review request (owner brought it forward from stage 6, 7 Dec 2026), behind routeToEmailCentre().
      "workers/addresses/src/review-request-handlers.ts",
      // Stage 2 group 1 (owner order, 7 Dec 2026): short-notice acknowledgement and "Quote saved", behind routeToEmailCentre().
      "workers/addresses/src/saved-quote-handlers.ts",
      // Stage 2 group 2 part 1 (owner order, 7 Dec 2026): personalised quote / payment-link emails.
      "workers/addresses/src/a2a-quote-handlers.ts",
      "workers/addresses/src/short-notice-handlers.ts",
      // Stage 7 (owner priority, 8 Dec 2026): automatic acknowledgement of customer emails ("inbound_ack").
      "workers/addresses/src/inbound-acknowledgement.ts",
      // Stage 2 group 3 (owner order, 8 Dec 2026): the "Your transfer quote is waiting" follow-up.
      "workers/addresses/src/quote-contact-followup.ts",
      // Stage 3 (owner order, 8 Dec 2026): the paid airport booking confirmation and receipt.
      "workers/addresses/src/paid-confirmation-email.ts",
      // Stage 4 (owner order, 8 Dec 2026): journey reminder, driver details, driver on the way / arrived.
      "workers/addresses/src/journey-email-centre.ts",
      "workers/addresses/src/journey-reminder-handlers.ts",
      // Stage 4b (owner approval, 8 Dec 2026): the airport collection information email.
      "workers/addresses/src/airport-pickup-reminder-handlers.ts",
      // Stages 5 / 6 (owner order, 8 Dec 2026): cancellation and refund confirmations.
      "workers/addresses/src/refund-handlers.ts",
      // Stage 7 (owner order, 8 Dec 2026): the updated booking confirmation (amendment and resend).
      "workers/addresses/src/send-updated-confirmation.ts",
      "workers/addresses/src/paid-booking-handlers.ts",
      // Stage 8 (owner order, 8 Dec 2026): card balance emails. The account sign-in code stays on its
      // existing sender: authentication codes never enter the Email Centre (owner, 8 Dec 2026).
      "workers/addresses/src/card-balance.ts",
      // Guest Wi-Fi invitation by email (owner request, 13 Dec 2026): a service message about the current
      // journey, gated by the owner's Tap & Scan switches AND routeToEmailCentre (EMAIL_CENTRE_LIVE_TYPES).
      "workers/addresses/src/tap-wifi-email-send.ts",
      // Unsuccessful pickup message (draft PR, for owner approval): its type, unsuccessful_pickup_notice, is
      // deliberately absent from the approved live types above, so it can't send until the owner approves it.
      "workers/addresses/src/unsuccessful-pickups-wiring.ts",
      // Google review sequence (owner go-live, 19 Dec 2026): its types review_initial, review_reminder
      // and review_final are on the approved live list above. Nothing is sent until the owner switches
      // the sequence on in the dashboard (the saved default is today's single request, reminders off).
      // The routes file sends only the owner's own test email, to the business mailbox.
      "workers/addresses/src/review-sequence.ts",
      "workers/addresses/src/review-sequence-routes.ts",
    ].sort(),
    `only the Email Centre itself and the approved migrated senders: ${users.join(", ")}`,
  );
  {
    const handlers = readFileSync("workers/addresses/src/bespoke-quote-handlers.ts", "utf8");
    assert.equal((handlers.match(/sendCentralEmail\(/g) ?? []).length, 1, "one hand-over point");
    assert.match(handlers, /routeToEmailCentre\(env as unknown as EmailCentreEnv, centre\.type/, "the hand-over is gated by routeToEmailCentre");
    assert.equal((handlers.match(/type: "golf_ack"/g) ?? []).length, 1, "golf acknowledgement handed over in one place");
    assert.match(handlers, /function ackHandover\(/, "acknowledgements are the only emails handed over");
    assert.equal((handlers.match(/ackHandover\(env, /g) ?? []).length, 2, "used for the acknowledgement and its owner resend only");
    // Production routing: either not configured, or exactly the owner-approved Stage 1 live test
    // (golf_ack only, allowlist = the owner's test address only). Checked against all four gates.
    const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
    const prodVar = (name: string) => toml.match(new RegExp(`^${name} = "([^"]*)"`, "m"))?.[1];
    const prod = {
      EMAIL_CENTRE_ENABLED: prodVar("EMAIL_CENTRE_ENABLED"),
      EMAIL_CENTRE_TYPES: prodVar("EMAIL_CENTRE_TYPES"),
      EMAIL_CENTRE_ALLOWLIST: prodVar("EMAIL_CENTRE_ALLOWLIST"),
    };
    const liveTypes = prodVar("EMAIL_CENTRE_LIVE_TYPES");
    if (liveTypes !== undefined) {
      const live = { EMAIL_CENTRE_ENABLED: prod.EMAIL_CENTRE_ENABLED, EMAIL_CENTRE_LIVE_TYPES: liveTypes, EMAIL_LEDGER: {} as DurableObjectNamespace, EMAIL_INDEX: {} as DurableObjectNamespace } as never;
      const on = prod.EMAIL_CENTRE_ENABLED === "1";
      for (const t of liveTypes.split(",").map((x) => x.trim()).filter(Boolean)) {
        assert.equal(routeToEmailCentre(live, t, { to: "customer@example.com", isTest: false }), on, `${t}: Email Centre for every customer`);
      }
      for (const other of ["bespoke_quotation", "quotation_expired", "owner_new_request", "booking_confirmation", "pickup_reminder", "refund", "account_login_code"]) {
        assert.equal(routeToEmailCentre(live, other, { to: "customer@example.com", isTest: false }), false, `${other} stays on its existing sender`);
      }
      console.log(`OK  production: ${liveTypes} live for every customer (enabled=${prod.EMAIL_CENTRE_ENABLED}); every other email on its existing sender`);
    }
    if (prod.EMAIL_CENTRE_TYPES !== undefined || prod.EMAIL_CENTRE_ALLOWLIST !== undefined) {
      assert.equal(prod.EMAIL_CENTRE_TYPES, "golf_ack", "production routes golf_ack only");
      assert.equal(prod.EMAIL_CENTRE_ALLOWLIST, "colinrice876@gmail.com", "production allowlist = the owner's test address only");
      const testEmails = prodVar("GOLF_TEST_EMAILS") ?? "";
      assert.ok(testEmails.split(",").includes("colinrice876@gmail.com"), "the allowlisted address is a golf test address");
      const live = { ...prod, EMAIL_LEDGER: {} as DurableObjectNamespace, EMAIL_INDEX: {} as DurableObjectNamespace } as never; // both bound in wrangler.toml
      assert.equal(routeToEmailCentre(live, "golf_ack", { to: "colinrice876@gmail.com", isTest: true }), prod.EMAIL_CENTRE_ENABLED === "1", "gate 1: on/off");
      assert.equal(routeToEmailCentre(live, "golf_quotation", { to: "colinrice876@gmail.com", isTest: true }), false, "gate 2: other types stay on the old sender");
      assert.equal(routeToEmailCentre(live, "golf_ack", { to: "colinrice876@gmail.com", isTest: false }), false, "gate 3: a real (non-test) enquiry stays on the old sender");
      assert.equal(routeToEmailCentre(live, "golf_ack", { to: "bookings@myairporttaxini.co.uk", isTest: true }), false, "gate 4: another test address stays on the old sender");
      assert.equal(routeToEmailCentre(live, "golf_ack", { to: "customer@example.com", isTest: false }), false, "a real customer stays on the old sender");
      console.log(`OK  production routing = Stage 1 live test (enabled=${prod.EMAIL_CENTRE_ENABLED}): golf_ack, owner test address only; 4 gates verified`);
    }
  }
  // Owner, 30 Dec 2026 (#1395): "7-seater" becomes "8-seater" in the existing emails. That exact swap and nothing else.
  const at = (ref: string, file: string) => execSync(`git show ${ref}:${file}`, { encoding: "utf8", maxBuffer: 1e8 });
  const onlySeatWording = (file: string) => at("$(git merge-base origin/main HEAD)", file).replace(/7-seater/g, "8-seater") === at("HEAD", file).replace(/7-seater/g, "8-seater");
  const changed = execSync("git diff --name-only origin/main...HEAD -- workers/addresses/src/worker-email.ts shared/booking-notifications.ts shared/bespoke-quote-emails.ts shared/business-email.ts workers/addresses/src/owner-inbox-handlers.ts workers/addresses/src/owner-inbox-store.ts || true", { encoding: "utf8" }).trim()
    .split("\n").filter((file) => file && !onlySeatWording(file)).join("\n");
  assert.equal(changed, "", `existing email senders, templates and the inbox are unchanged: ${changed}`);

  console.log("\nAll email foundation checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
