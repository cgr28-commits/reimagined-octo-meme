/**
 * Email foundations (Email Centre) — template, central sender, ledger, webhook,
 * queue/outage, reconciliation, owner alerts, owner API and incoming-mail guard.
 * Real EmailLedger Durable Object on fake storage, mock Resend API. No network.
 *
 * Run: npx tsx scripts/check-email-foundations.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { renderBrandedEmail, PHONE_NUMBER_PATTERN, type BrandedEmailSpec } from "../shared/branded-email-template";
import { applyEmailTransition, emailIdForSendKey, type EmailRecord } from "../shared/email-ledger";
import { decideInboundAcknowledgement, type InboundEmailFacts } from "../shared/inbound-email-guard";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import {
  handleEmailCentreOwnerRoute,
  handleResendEmailEvents,
  retryCentralEmail,
  runEmailCentreSweep,
  sendCentralEmail,
  type EmailCentreEnv,
} from "../workers/addresses/src/email-centre";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);

const kv = new Map<string, { value: string; metadata?: unknown }>();
const KV = {
  async get(key: string) {
    return kv.get(key)?.value ?? null;
  },
  async put(key: string, value: string, opts?: { metadata?: unknown }) {
    kv.set(key, { value, metadata: opts?.metadata });
  },
  async delete(key: string) {
    kv.delete(key);
  },
  async list(opts: { prefix?: string; limit?: number }) {
    const keys = [...kv.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).sort();
    return { keys: keys.map((name) => ({ name, metadata: kv.get(name)?.metadata })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    storage: {
      async get<T>(k: string) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string, v: unknown) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        data.set(k, structuredClone(v));
      },
      async delete(k: string) {
        return data.delete(k);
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
const instances = new Map<string, TestLedger>();
const LEDGER = {
  idFromName: (n: string) => n,
  get: (id: string) => {
    if (!instances.has(id)) instances.set(id, new TestLedger(fakeState()));
    const inst = instances.get(id)!;
    return { fetch: (url: string, init?: RequestInit) => inst.fetch(new Request(url, init)) };
  },
} as unknown as DurableObjectNamespace;

// Mock Resend: honours Idempotency-Key + identical payload for 24h, like the real service.
type Mode = "ok" | "503" | "429" | "422" | "timeout" | "timeout_after_create";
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
  if (mode === "429") return new Response('{"message":"rate limit"}', { status: 429 });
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

async function main() {
  console.log("=== E1. Template: brand, footer rule, escaping, plain text ===");
  const r = renderBrandedEmail(spec());
  for (const must of ["#071C38", "#2FBF4A", "logo-email-wide.png", "@belfasttaxi", "www.myairporttaxini.co.uk", "Terms", "Privacy", 'name="color-scheme" content="light"'])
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
  assert.ok(kv.get(`emailc:html:${ok.id}`)?.value.includes("Your golf transfers are confirmed"));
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
  const ev = (type: string) => JSON.stringify({ type, created_at: now().toISOString(), data: { email_id: target.providerMessageId } });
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
  const bev = JSON.stringify({ type: "email.bounced", data: { email_id: bounceTarget.providerMessageId, bounce: { message: "Mailbox does not exist" } } });
  await handleResendEmailEvents(signed(bev, "evt_b1"), env, deps);
  const bounced = await record("test-email:2");
  assert.equal(bounced.status, "bounced");
  assert.equal(bounced.lastError, "Mailbox does not exist");
  assert.equal(alerts.filter((a) => a.subject.includes("Bounced")).length, 1);
  await handleResendEmailEvents(signed(JSON.stringify({ type: "email.delivered", data: { email_id: bounceTarget.providerMessageId } }), "evt_b2"), env, deps);
  assert.equal((await record("test-email:2")).status, "bounced", "a bounce is final");
  assert.equal((await retryCentralEmail(env, deps, bounced.id)).ok, false, "no resend to a bounced address");

  console.log("=== E10. Email Centre API: owner only; search and filters; detail with preview and booking ===");
  assert.equal((await owner("/owner/email-centre", {}, "wrong")).status, 401);
  const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now().getTime() + ms));
  const D0 = day(-3 * 86400_000);
  const D1 = day(86400_000);
  const all = await owner(`/owner/email-centre?from=${D0}&to=${D1}`);
  assert.equal(all.status, 200, JSON.stringify(all.json));
  assert.ok(all.json.items.length >= 7, `${all.json.items.length} items: ${JSON.stringify(all.json.counts)} keys=${[...kv.keys()].filter((k) => k.startsWith("emailc:day:")).length}`);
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

  console.log("=== E13. Live emails untouched: off in production; no existing sender uses the Email Centre ===");
  assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /EMAIL_CENTRE_ENABLED = "0"/);
  const users = execSync(`grep -rlE 'from "[./a-z-]*/email-centre"|sendCentralEmail\\(' workers/addresses/src shared src || true`, { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.deepEqual(
    users,
    ["workers/addresses/src/email-centre-wiring.ts", "workers/addresses/src/email-centre.ts", "workers/addresses/src/index.ts"].sort(),
    `only the Email Centre itself: ${users.join(", ")}`,
  );
  const changed = execSync("git diff --name-only origin/main...HEAD -- workers/addresses/src/worker-email.ts shared/booking-notifications.ts shared/bespoke-quote-emails.ts shared/business-email.ts workers/addresses/src/owner-inbox-handlers.ts workers/addresses/src/owner-inbox-store.ts || true", { encoding: "utf8" }).trim();
  assert.equal(changed, "", `existing email senders, templates and the inbox are unchanged: ${changed}`);

  console.log("\nAll email foundation checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
