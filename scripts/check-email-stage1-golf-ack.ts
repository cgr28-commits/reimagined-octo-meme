/**
 * Email migration Stage 1 — golf enquiry acknowledgement only (owner-approved build, 7 Dec 2026).
 *
 * Proves, with the real bespoke-quote handler + coordinator and the real Email Centre
 * ledger/index on fake storage (mock Resend, no network):
 *  S1 routing gates: only an allowlisted TEST golf enquiry may use the Email Centre;
 *  S2 that enquiry is sent once by the Email Centre (tagged, same idempotency key) and never by the old sender;
 *  S3 everyone else stays on the old sender, untouched by the Email Centre;
 *  S4 repeated / concurrent submissions send exactly once;
 *  S5 a signed, tagged Delivered notice updates the test record even when it arrives early;
 *  S6 untagged notices are answered 200 and nothing is stored, looked up or logged;
 *  S7 lock claimed but the email cannot be queued: visible as failed, never sent by either sender,
 *     never auto-retried; a deliberate owner resend sends exactly one;
 *  S8 hand-over outcome unknown: stays "sending" (visible, never auto-retried), old sender not used.
 *
 * Run: npx tsx scripts/check-email-stage1-golf-ack.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { BespokeQuoteCoordinator } from "../workers/addresses/src/bespoke-quote-coordinator";
import { handleBespokeQuoteRoute, sendOnce, type BespokeQuoteEnv } from "../workers/addresses/src/bespoke-quote-handlers";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { handleResendEmailEvents, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import type { EmailRecord } from "../shared/email-ledger";
import { buildGolfAcknowledgementBrandedEmail } from "../shared/golf-acknowledgement-branded";

const realNow = Date.now();
const clock = { offsetMs: 0 };
const now = () => new Date(Date.now() + clock.offsetMs);
function isoDate(daysAhead: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(realNow + daysAhead * 86_400_000));
}

// ---------------------------------------------------------------------------
// Fake storage, Durable Objects, KV
// ---------------------------------------------------------------------------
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
class TestBespoke extends BespokeQuoteCoordinator {
  protected override now(): Date {
    return now();
  }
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
let ledgerFailAction: string | null = null;
const index = namespace(() => new TestIndex(fakeState(), {}));
const ledger = namespace(() => new TestLedger(fakeState(), { EMAIL_INDEX: index.ns }), { failOn: () => ledgerFailAction });
const bespoke = namespace(() => new TestBespoke(fakeState()));
const kv = new Map<string, string>();
const KV = {
  async get(k: string, type?: string) {
    const v = kv.get(k) ?? null;
    return v !== null && type === "json" ? JSON.parse(v) : v;
  },
  async put(k: string, v: string) {
    kv.set(k, v);
  },
  async delete(k: string) {
    kv.delete(k);
  },
  async list(o: { prefix?: string } = {}) {
    return { keys: [...kv.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;

// ---------------------------------------------------------------------------
// Mock Resend (Email Centre path) and the OLD sender (mock of today's customer sender)
// ---------------------------------------------------------------------------
type ResendCall = { key: string; body: Record<string, unknown> };
const resendCalls: ResendCall[] = [];
const resendCreated = new Map<string, { id: string; body: string }>();
let onResendCreate: ((id: string) => Promise<void>) | null = null;
let throwOnResend = false;
let resend503 = false;
let resend422 = false;
const resendFetch = (async (_url: string, init: RequestInit) => {
  if (throwOnResend) throw new Error("socket hang up");
  if (resend503) return new Response('{"message":"service unavailable"}', { status: 503 });
  if (resend422) return new Response('{"name":"validation_error","message":"Invalid to address"}', { status: 422 });
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  const body = String(init.body);
  resendCalls.push({ key, body: JSON.parse(body) });
  const prior = resendCreated.get(key);
  if (prior) return prior.body === body ? Response.json({ id: prior.id }) : new Response('{"name":"invalid_idempotent_request"}', { status: 409 });
  const id = `re_${resendCreated.size + 1}`;
  resendCreated.set(key, { id, body });
  if (onResendCreate) await onResendCreate(id); // e.g. Delivered notice arriving before the send is logged
  return Response.json({ id });
}) as unknown as typeof fetch;

type OldSend = { audience: "customer" | "owner"; to: string; subject: string; key?: string };
const oldSends: OldSend[] = [];
let oldCustomerThrows = false;
const oldMailer = (audience: "customer" | "owner") => async (_env: unknown, p: { to: string; subject: string; idempotencyKey?: string }) => {
  if (audience === "customer" && oldCustomerThrows) throw new Error("Worker stopped mid-send (outcome unknown)");
  oldSends.push({ audience, to: p.to, subject: p.subject, key: p.idempotencyKey });
  return { sent: true, provider: "resend", resendId: `old_${oldSends.length}` };
};
const centreAlerts: string[] = [];
const deps = {
  fetchImpl: (async () => Response.json({ success: true, hostname: "www.myairporttaxini.co.uk", action: "bespoke_quote_request" })) as typeof fetch,
  sendCustomerEmail: oldMailer("customer"),
  sendOwnerEmail: oldMailer("owner"),
  emailCentre: { fetchImpl: resendFetch, now, alertOwner: async (_e: unknown, a: { subject: string }) => void centreAlerts.push(a.subject) },
};

const SECRET = "whsec_" + Buffer.from("stage1-events-secret").toString("base64");
const ALLOWED = "colin.test@example.com";
/** One allowlisted test address per section (the request form limits submissions per address per day). */
const T = (i: number) => (i === 0 ? ALLOWED : `colin.t${i}@example.com`);
const TESTERS = Array.from({ length: 10 }, (_, i) => T(i));
const baseEnv = {
  TRACKING_STORE: KV,
  BESPOKE_QUOTE_COORDINATOR: bespoke.ns,
  BESPOKE_QUOTES_ENABLED: "1",
  GOLF_ENQUIRIES_ENABLED: "1",
  GOLF_PAYMENTS_ENABLED: "0",
  GOLF_TEST_EMAILS: [...TESTERS, "other.owner.test@example.com"].join(","),
  TURNSTILE_SECRET_KEY: "test",
  OWNER_ACCESS_KEY: "owner-key-123",
  DRIVER_ACCESS_KEY: "driver-key-456",
  RESEND_API_KEY: "re_test_never_sent",
  // Stage 1 configuration under test:
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_TYPES: "golf_ack",
  EMAIL_CENTRE_ALLOWLIST: TESTERS.join(","),
  RESEND_EMAIL_EVENTS_SECRET: SECRET,
} as unknown as BespokeQuoteEnv & EmailCentreEnv & Record<string, unknown>;
let env = { ...baseEnv };

let ip = 0;
let n = 0;
function golfEnquiry(email: string, extra: Record<string, unknown> = {}) {
  n += 1;
  return {
    category: "golf",
    golfRequestType: "several_days",
    arrivalDate: isoDate(40 + n),
    departureDate: isoDate(43 + n),
    arrivalAirport: "dub",
    arrivalFlightNumber: "EI 105",
    accommodations: [{ name: "Bushmills Inn", address: "9 Dunluce Road, Bushmills BT57 8QG" }],
    rounds: [
      { courseId: "royal-portrush", date: isoDate(41 + n), teeOffTime: "09:10" },
      { courseId: "portstewart", date: isoDate(42 + n), teeOffTime: "10:00" },
    ],
    itineraryNotes: `Trip ${n}`,
    golfers: 4,
    otherPassengers: 0,
    golfBags: 4,
    suitcases: 4,
    vehiclePreference: "none",
    customerName: "Chris Golfer",
    customerEmail: email,
    phoneRegion: "GB",
    phoneNumber: "07700 900123",
    referralSource: "google",
    termsAccepted: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...extra,
  };
}
async function call(path: string, body: unknown, opts: { owner?: boolean; method?: string; sameIp?: boolean } = {}) {
  if (!opts.sameIp) ip += 1;
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": `10.1.${Math.floor(ip / 250)}.${ip % 250}` };
  if (opts.owner) headers["X-Owner-Key"] = "owner-key-123";
  const res = await handleBespokeQuoteRoute(
    new Request(`https://worker.example${path}`, { method: opts.method ?? "POST", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    env as never,
    "https://www.myairporttaxini.co.uk",
    deps as never,
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, text };
}
async function detail(ref: string) {
  return (await call(`/owner/bespoke-quotes/detail?reference=${ref}`, undefined, { owner: true, method: "GET" })).json;
}
async function ackEntry(ref: string) {
  const d = await detail(ref);
  return (d.notifications as Array<{ key: string; kind: string; status: string; provider?: string; error?: string }>).find((x) => x.key === "ack");
}
async function centreRecord(sendKey: string): Promise<EmailRecord | null> {
  const r = await ledger.ns.get(ledger.ns.idFromName(`email:${sendKey}`) as never).fetch("https://x/get", { method: "POST", body: "{}" });
  return ((await r.json()) as { record?: EmailRecord | null }).record ?? null;
}
const customerOld = () => oldSends.filter((s) => s.audience === "customer");
function signed(body: string, id: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://worker.example/email/resend-events", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
    body,
  });
}
const notice = (type: string, emailId: string, tags?: unknown) =>
  JSON.stringify({ type, created_at: now().toISOString(), data: { email_id: emailId, to: [ALLOWED], ...(tags !== undefined ? { tags } : {}) } });
const sendKeyFor = (ref: string, key = "ack") => `bq-${ref}-${key}`.replace(/[^A-Za-z0-9_-]/g, "-");

let resendCounter = 0;
async function resendAck(ref: string, key = `resend-ack-${++resendCounter}-xxxx`) {
  return call(
    "/owner/bespoke-quotes/action",
    { reference: ref, expectedVersion: (await detail(ref)).request.version, idempotencyKey: key, action: { type: "resend_notification", kind: "acknowledgement" } },
    { owner: true },
  );
}

async function main() {
  console.log("=== S1. Routing gates: only an allowlisted TEST golf acknowledgement may use the Email Centre ===");
  const yes = { to: ALLOWED, isTest: true };
  assert.equal(routeToEmailCentre(env, "golf_ack", yes), true);
  assert.equal(routeToEmailCentre(env, "golf_ack", { to: "COLIN.TEST@example.com ", isTest: true }), true, "address match ignores case/space");
  assert.equal(routeToEmailCentre(env, "golf_ack", { to: ALLOWED, isTest: false }), false, "real (non-test) enquiry → old sender");
  assert.equal(routeToEmailCentre(env, "golf_ack", { to: "someone@example.com", isTest: true }), false, "not on the allowlist → old sender");
  assert.equal(routeToEmailCentre(env, "golf_quotation", yes), false, "other email types → old sender");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_CENTRE_ALLOWLIST: "" }, "golf_ack", yes), false, "empty allowlist routes nobody");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_CENTRE_TYPES: "" }, "golf_ack", yes), false, "no types listed → none routed");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_CENTRE_ENABLED: "0" }, "golf_ack", yes), false, "Email Centre off (production today)");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_LEDGER: undefined }, "golf_ack", yes), false, "storage not bound → old sender");
  console.log("OK  all four gates required; production config (EMAIL_CENTRE_ENABLED=0) routes nothing");

  console.log("=== S2. Allowlisted test enquiry: Email Centre sends once; old sender never used for it ===");
  const r1 = await call("/bespoke-quotes/request", golfEnquiry(ALLOWED));
  assert.equal(r1.status, 201, r1.text);
  const ref1: string = r1.json.reference;
  assert.equal(customerOld().length, 0, "old sender sent no customer email");
  assert.equal(oldSends.filter((s) => s.audience === "owner").length, 1, "owner's new-enquiry alert unchanged (old operational path)");
  assert.equal(resendCalls.length, 1, "exactly one provider request");
  const sent = resendCalls[0];
  assert.equal(sent.key, sendKeyFor(ref1), "same Idempotency-Key the old sender would use");
  assert.deepEqual(sent.body.tags, [{ name: "source", value: "email_centre" }], "tagged as an Email Centre email");
  assert.equal(sent.body.subject, "We've received your golf transfer enquiry | My Airport Taxi NI");
  assert.match(String(sent.body.text), /not confirmed at this stage/);
  assert.match(String(sent.body.text), /Enquiry received · not a confirmed booking/);
  const visible = String(sent.body.html).replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visible, /(?:\+?44\s?|0)(?:\d[\s-]?){9,10}\b/, "no phone number shown (WhatsApp number only inside its link)");
  assert.doesNotMatch(String(sent.body.text), /(?:\+?44\s?|0)(?:\d[\s-]?){9,10}\b/, "no phone number in the plain-text version");
  const e1 = await ackEntry(ref1);
  assert.equal(e1?.status, "accepted");
  const rec1 = await centreRecord(sendKeyFor(ref1));
  assert.ok(rec1, "Email Centre record exists");
  assert.equal(rec1!.type, "golf_ack");
  assert.equal(rec1!.isTest, true);
  assert.equal(rec1!.ref, ref1);
  assert.equal(rec1!.status, "accepted");
  const preview = buildGolfAcknowledgementBrandedEmail({
    reference: ref1,
    customer: { name: "Chris Golfer" },
    golf: { arrivalDate: isoDate(40), departureDate: isoDate(43), rounds: [{}, {}] },
  } as never);
  assert.equal(preview.subject, sent.body.subject, "previewed email = sent email");
  console.log(`OK  ${ref1}: 1 Email Centre send (tagged, key ${sent.key}), 0 old customer sends, owner alert unchanged`);

  console.log("=== S3. Everyone else stays on the old sender, untouched by the Email Centre ===");
  const before = { resend: resendCalls.length, old: customerOld().length, ledgers: ledger.instances.size };
  const cases: Array<[string, () => Promise<{ status: number; json: { reference: string } }>]> = [
    ["real customer (not a test enquiry)", () => call("/bespoke-quotes/request", golfEnquiry("real.golfer@example.com"))],
    ["test enquiry, address not allowlisted", () => call("/bespoke-quotes/request", golfEnquiry("other.owner.test@example.com"))],
    ["real customer whose address IS allowlisted but enquiry not marked test", async () => {
      env = { ...baseEnv, GOLF_TEST_EMAILS: "" }; // T(1) is allowlisted, but this enquiry is not a test
      try {
        return await call("/bespoke-quotes/request", golfEnquiry(T(1), { itineraryNotes: "Real trip" }));
      } finally {
        env = { ...baseEnv };
      }
    }],
    ["Email Centre off", async () => {
      env = { ...baseEnv, EMAIL_CENTRE_ENABLED: "0", GOLF_TEST_EMAILS: "off.test@example.com", EMAIL_CENTRE_ALLOWLIST: "off.test@example.com" };
      try {
        return await call("/bespoke-quotes/request", golfEnquiry("off.test@example.com"));
      } finally {
        env = { ...baseEnv };
      }
    }],
    ["golf_ack not listed", async () => {
      env = { ...baseEnv, EMAIL_CENTRE_TYPES: "", GOLF_TEST_EMAILS: "types.test@example.com", EMAIL_CENTRE_ALLOWLIST: "types.test@example.com" };
      try {
        return await call("/bespoke-quotes/request", golfEnquiry("types.test@example.com"));
      } finally {
        env = { ...baseEnv };
      }
    }],
    ["empty allowlist", async () => {
      env = { ...baseEnv, EMAIL_CENTRE_ALLOWLIST: "", GOLF_TEST_EMAILS: "empty.test@example.com" };
      try {
        return await call("/bespoke-quotes/request", golfEnquiry("empty.test@example.com"));
      } finally {
        env = { ...baseEnv };
      }
    }],
  ];
  for (const [label, run] of cases) {
    const oldBefore = customerOld().length;
    const r = await run();
    assert.equal(r.status, 201, label);
    assert.equal(customerOld().length, oldBefore + 1, `${label}: old sender sent the acknowledgement`);
    const e = await ackEntry(r.json.reference);
    assert.equal(e?.status, "accepted", label);
    assert.equal(await centreRecord(sendKeyFor(r.json.reference)), null, `${label}: no Email Centre record`);
    console.log(`OK  ${label} → old sender`);
  }
  assert.equal(resendCalls.length, before.resend, "Email Centre made no provider request for any of them");
  // Event / Business Class acknowledgements are never handed over (not golf).
  assert.equal(customerOld().length, before.old + cases.length);

  console.log("=== S4. Repeated and concurrent submissions send exactly once ===");
  const twiceBody = golfEnquiry(T(2), { itineraryNotes: "Double-click trip" });
  const a = await call("/bespoke-quotes/request", twiceBody, { sameIp: true });
  const b = await call("/bespoke-quotes/request", twiceBody, { sameIp: true });
  assert.equal(a.json.reference, b.json.reference, "duplicate submission maps to the same enquiry");
  assert.equal(b.json.duplicate, true);
  const conc = golfEnquiry(T(3), { itineraryNotes: "Concurrent trip" });
  const many = await Promise.all(Array.from({ length: 6 }, () => call("/bespoke-quotes/request", conc, { sameIp: true })));
  const refs = new Set(many.filter((m) => m.status < 300).map((m) => m.json.reference));
  assert.equal(refs.size, 1, "six concurrent submissions → one enquiry");
  const concRef = [...refs][0];
  // Direct re-runs of the same send-once key (e.g. a retried Worker) also send nothing more.
  for (let i = 0; i < 3; i++) {
    const again = await sendOnce(env as never, deps as never, concRef, "ack", "request_acknowledgement", "customer", () => ({ subject: "x", text: "x", html: "x", to: T(3) }), {
      type: "golf_ack",
      isTest: true,
      build: () => preview,
    });
    assert.equal(again.status, "already_claimed");
  }
  const keysSent = (ref: string) => resendCalls.filter((c) => c.key === sendKeyFor(ref)).length;
  assert.equal(keysSent(a.json.reference), 1, "double submission: one email");
  assert.equal(keysSent(concRef), 1, "six concurrent submissions + 3 retries: one email");
  assert.equal(customerOld().filter((s) => [ALLOWED, T(2), T(3)].includes(s.to)).length, 0, "old sender never sent to the routed test addresses");
  console.log("OK  2 identical + 6 concurrent submissions + 3 retried runs → 1 email each, old sender 0");

  console.log("=== S5. Signed, tagged Delivered notice arriving EARLY still updates the test record (once) ===");
  let earlyResponse = "";
  onResendCreate = async (id) => {
    // Resend reports Delivered before the Email Centre has recorded the provider's reply.
    const res = await handleResendEmailEvents(signed(notice("email.delivered", id, { source: "email_centre" }), `evt_early_${id}`), env, deps.emailCentre);
    earlyResponse = `${res.status} ${await res.text()}`;
  };
  const r5 = await call("/bespoke-quotes/request", golfEnquiry(T(4), { itineraryNotes: "Early notice trip" }));
  onResendCreate = null;
  assert.equal(earlyResponse, "200 held", "early notice held, not dropped");
  const rec5 = await centreRecord(sendKeyFor(r5.json.reference));
  assert.equal(rec5?.status, "delivered", "test record shows Delivered");
  assert.equal(rec5!.history.filter((h) => h.to === "delivered").length, 1);
  // Resend retries the same notice; a second, list-form-tagged notice; neither adds a second Delivered entry.
  const pid = rec5!.providerMessageId!;
  await handleResendEmailEvents(signed(notice("email.delivered", pid, { source: "email_centre" }), `evt_early_${pid}`), env, deps.emailCentre);
  await handleResendEmailEvents(signed(notice("email.delivered", pid, [{ name: "source", value: "email_centre" }]), `evt_list_${pid}`), env, deps.emailCentre);
  const rec5b = await centreRecord(sendKeyFor(r5.json.reference));
  assert.equal(rec5b!.history.filter((h) => h.to === "delivered").length, 1, "exactly one Delivered entry");
  console.log(`OK  early Delivered held, applied on logging → ${r5.json.reference} delivered, 1 entry (retries ignored)`);

  console.log("=== S6. Untagged notices: answered 200; nothing stored, looked up or logged ===");
  const logged: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const capture = (...xs: unknown[]) => void logged.push(xs.map(String).join(" "));
  const usage = { req: doUse.requests, writes: doUse.writes, ledgers: ledger.instances.size, kv: kv.size };
  console.log = console.error = console.warn = console.info = capture;
  const untaggedResults: string[] = [];
  try {
    for (const [label, body] of [
      ["no tags (an old-sender email)", notice("email.delivered", "re_old_sender_1")],
      ["other product's tags", notice("email.bounced", "re_other_2", { category: "confirm_email" })],
      ["wrong value", notice("email.delivered", "re_other_3", { source: "bookings" })],
      ["untagged notice for a REAL Email Centre id", notice("email.bounced", pid)],
    ] as const) {
      const res = await handleResendEmailEvents(signed(body, `evt_untagged_${label.length}`), env, deps.emailCentre);
      untaggedResults.push(`${label}: ${res.status} ${await res.text()}`);
    }
  } finally {
    Object.assign(console, orig);
  }
  for (const r of untaggedResults) assert.match(r, /: 200 ignored$/, r);
  assert.equal(logged.length, 0, `nothing logged: ${logged.join(" | ")}`);
  assert.equal(doUse.requests, usage.req, "no Durable Object request");
  assert.equal(doUse.writes, usage.writes, "no storage write");
  assert.equal(ledger.instances.size, usage.ledgers, "no record created");
  assert.equal(kv.size, usage.kv, "no KV write");
  assert.equal((await centreRecord(sendKeyFor(r5.json.reference)))!.status, "delivered", "untagged bounce did not change the real record");
  // A forged notice (bad signature) is refused before anything is read.
  const forged = new Request("https://worker.example/email/resend-events", {
    method: "POST",
    headers: { "svix-id": "evt_forged", "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,AAAA" },
    body: notice("email.delivered", pid, { source: "email_centre" }),
  });
  const reqBeforeForged = doUse.requests;
  assert.equal((await handleResendEmailEvents(forged, env, deps.emailCentre)).status, 401);
  assert.equal(doUse.requests, reqBeforeForged, "forged notice touched nothing");
  console.log("OK  4 untagged notices → 200 ignored; 0 storage requests, 0 writes, 0 log lines; forged → 401");

  console.log("=== S7. Lock claimed but the email cannot be queued → visible, never sent by both, recoverable ===");
  ledgerFailAction = "begin";
  const resendBefore = resendCalls.length;
  const oldBefore7 = customerOld().length;
  const body7 = golfEnquiry(T(5), { itineraryNotes: "Storage outage trip" });
  const r7 = await call("/bespoke-quotes/request", body7, { sameIp: true });
  ledgerFailAction = null;
  assert.equal(r7.status, 201, "the enquiry itself is saved and acknowledged to the website");
  const ref7: string = r7.json.reference;
  const e7 = await ackEntry(ref7);
  assert.equal(e7?.status, "failed", "acknowledgement shows as failed in the owner's golf enquiry");
  assert.match(String(e7?.error), /email_centre_not_sent/, "with the reason");
  assert.equal(resendCalls.length, resendBefore, "Email Centre sent nothing");
  assert.equal(customerOld().length, oldBefore7, "old sender NOT used as a fallback");
  // Not auto-retried: a repeat submission, a retried run and an hour later send nothing.
  const repeat7 = await call("/bespoke-quotes/request", body7, { sameIp: true });
  assert.equal(repeat7.json.reference, ref7, "the repeat maps to the same enquiry");
  clock.offsetMs += 3600_000;
  const retried = await sendOnce(env as never, deps as never, ref7, "ack", "request_acknowledgement", "customer", () => ({ subject: "x", text: "x", html: "x", to: T(5) }), {
    type: "golf_ack",
    isTest: true,
    build: () => preview,
  });
  assert.equal(retried.status, "already_claimed");
  assert.equal(resendCalls.length, resendBefore, "still nothing sent");
  assert.equal(customerOld().length, oldBefore7, "still nothing from the old sender");
  // Recovery: the owner deliberately resends the acknowledgement → exactly one email.
  const ownerResend = async () => resendAck(ref7, "recover-ack-0001");
  const resend = await ownerResend();
  if (resend.status === 200) {
    assert.equal(resendCalls.length, resendBefore + 1, "deliberate resend → one email (Email Centre, test address)");
    const again = await ownerResend();
    assert.equal(again.status, 200);
    assert.equal(resendCalls.length, resendBefore + 1, "the same resend tapped twice → still one email");
    console.log("OK  queue failure → 'failed' with reason, 0 sends from either system, not auto-retried; owner resend → exactly 1");
  } else {
    console.log(`NOTE owner resend route answered ${resend.status}: ${resend.text.slice(0, 120)}`);
    throw new Error("owner resend of the acknowledgement must work for recovery");
  }

  console.log("=== S8. Hand-over outcome unknown → stays 'sending' (visible, never auto-retried), old sender not used ===");
  const r8 = await call("/bespoke-quotes/request", golfEnquiry(T(6), { itineraryNotes: "Unknown outcome trip" }));
  const ref8: string = r8.json.reference;
  // Simulate the hand-over itself throwing for a fresh key on that enquiry.
  const throwingDeps = { ...deps, emailCentre: { ...deps.emailCentre, now: () => { throw new Error("worker died mid hand-over"); } } };
  const oldBefore8 = customerOld().length;
  const silenced = console.error;
  console.error = () => undefined;
  const out8 = await sendOnce(env as never, throwingDeps as never, ref8, "ack:resend-unknown", "request_acknowledgement", "customer", () => ({ subject: "x", text: "x", html: "x", to: T(6) }), {
    type: "golf_ack",
    isTest: true,
    build: () => preview,
  });
  console.error = silenced;
  assert.ok(out8.status === "sending" || out8.status === "failed", `outcome ${out8.status}`);
  const d8 = await detail(ref8);
  const entry8 = d8.notifications.find((x: { key: string }) => x.key === "ack:resend-unknown");
  assert.ok(entry8 && entry8.status !== "accepted", "not reported as sent");
  assert.equal(customerOld().length, oldBefore8, "old sender not used");
  console.log(`OK  unknown outcome → '${entry8.status}' (visible), no old-sender copy`);

  console.log("=== S9. Server refuses a resend while delivery is uncertain (even from a stale dashboard tab) ===");
  {
    const quiet = console.error;
    console.error = () => undefined;
    try {
    // (a) Old sender stopped mid-send → "sending" (outcome unknown). Real customer, not routed.
    oldCustomerThrows = true;
    const ra = await call("/bespoke-quotes/request", golfEnquiry("stuck.customer@example.com"));
    oldCustomerThrows = false;
    const refA: string = ra.json.reference;
    assert.equal((await ackEntry(refA))?.status, "sending");
    const sendsA = customerOld().length;
    const refusedA = await resendAck(refA);
    assert.equal(refusedA.status, 409, refusedA.text);
    assert.equal(refusedA.json.code, "delivery_uncertain");
    clock.offsetMs += 2 * 3600_000; // shown as "Needs review" after 30 minutes — still refused
    assert.equal((await resendAck(refA)).status, 409, "still refused when it shows Needs review");
    assert.equal(customerOld().length, sendsA, "nothing sent");
    console.log("OK  (a) old sender stuck on Sending → resend refused (409), also after it shows Needs review");

    // (b) Email Centre: provider reply lost → uncertain; then Needs review after the 24h key window.
    throwOnResend = true;
    const rb = await call("/bespoke-quotes/request", golfEnquiry(T(7), { itineraryNotes: "Lost reply trip" }));
    throwOnResend = false;
    const refB: string = rb.json.reference;
    const statusB = (await centreRecord(sendKeyFor(refB)))!.status;
    assert.ok(["sending", "uncertain", "queued"].includes(statusB), `Email Centre status ${statusB}`);
    const callsB = resendCalls.length;
    assert.equal((await resendAck(refB)).status, 409, `refused while ${statusB}`);
    clock.offsetMs += 26 * 3600_000;
    for (let i = 0; i < 3; i++) await runEmailCentreSweep(env, deps.emailCentre, { limit: 10 }).catch(() => undefined);
    const laterB = (await centreRecord(sendKeyFor(refB)))!.status;
    const refusedB = await resendAck(refB);
    assert.equal(refusedB.status, 409, `refused while ${laterB}`);
    assert.equal(resendCalls.length >= callsB, true);
    const newSendsB = resendCalls.slice(callsB).filter((c) => !c.key.startsWith(sendKeyFor(refB))).length;
    assert.equal(newSendsB, 0, "no new email for that enquiry under a different key");
    console.log(`OK  (b) Email Centre uncertain (${statusB} → ${laterB}) → resend refused (409); no second copy`);

    // (c) Email Centre queued during a Resend outage (not sent yet, will retry with the same key) → refused.
    resend503 = true;
    const rc = await call("/bespoke-quotes/request", golfEnquiry(T(8), { itineraryNotes: "Outage trip" }));
    resend503 = false;
    const refC: string = rc.json.reference;
    assert.equal((await centreRecord(sendKeyFor(refC)))!.status, "queued");
    assert.equal((await resendAck(refC)).status, 409, "queued → refused (the queue sends it)");
    console.log("OK  (c) queued for retry → resend refused");

    // (d) Email Centre cannot be read → refused (fail closed).
    ledgerFailAction = "get";
    assert.equal((await resendAck(refC)).status, 409, "Email Centre unavailable → refused");
    ledgerFailAction = null;
    console.log("OK  (d) Email Centre unavailable → resend refused");

    // (e) Known outcome: delivered → a deliberate resend is allowed (exactly one).
    const before = resendCalls.length;
    assert.equal((await resendAck(ref1)).status, 409, "accepted but not yet delivered → refused");
    const refE: string = r5.json.reference;
    assert.equal((await centreRecord(sendKeyFor(refE)))!.status, "delivered");
    const okResend = await resendAck(refE);
    assert.equal(okResend.status, 200, okResend.text);
    assert.equal(resendCalls.length - before, 1, "exactly one email");
    console.log("OK  (e) accepted-not-delivered → refused; delivered (known outcome) → deliberate resend allowed (1 email)");
    } finally {
      console.error = quiet;
    }
  }

  console.log("=== S10. Genuine golf enquiries (EMAIL_CENTRE_LIVE_TYPES=golf_ack): Email Centre for everyone, golf only ===");
  const liveEnv = { ...baseEnv, EMAIL_CENTRE_TYPES: "", EMAIL_CENTRE_ALLOWLIST: "", EMAIL_CENTRE_LIVE_TYPES: "golf_ack", GOLF_TEST_EMAILS: "" };
  assert.equal(routeToEmailCentre(liveEnv, "golf_ack", { to: "anyone@example.com", isTest: false }), true, "real customer routed");
  assert.equal(routeToEmailCentre(liveEnv, "bespoke_ack", { to: "anyone@example.com", isTest: false }), false, "Business Class / Events stay on the old sender");
  assert.equal(routeToEmailCentre(liveEnv, "golf_quotation", { to: "anyone@example.com", isTest: false }), false, "golf quotations stay on the old sender");
  assert.equal(routeToEmailCentre({ ...liveEnv, EMAIL_CENTRE_ENABLED: "0" }, "golf_ack", { to: "anyone@example.com", isTest: false }), false, "switch off → old sender");
  env = liveEnv;
  const sends10 = resendCalls.length;
  const old10 = customerOld().length;
  const r10 = await call("/bespoke-quotes/request", golfEnquiry("real.customer.10@example.com", {
    golfRequestType: "one_journey",
    collectFrom: "airport_dub",
    takeTo: "course",
    courseId: "royal-portrush",
    journeyDate: isoDate(25),
    journeyTime: "10:15",
    flightNumber: "ei105",
  }));
  assert.equal(r10.status, 201, r10.text);
  const ref10: string = r10.json.reference;
  assert.equal(resendCalls.length, sends10 + 1, "one Email Centre send");
  assert.equal(customerOld().length, old10, "no old-sender copy");
  const body10 = resendCalls[resendCalls.length - 1].body;
  assert.deepEqual(body10.tags, [{ name: "source", value: "email_centre" }]);
  assert.equal(resendCalls[resendCalls.length - 1].key, sendKeyFor(ref10));
  const rec10 = await centreRecord(sendKeyFor(ref10));
  assert.equal(rec10?.isTest, false, "recorded as a real customer email");
  // Signed, tagged Delivered → recorded once.
  await handleResendEmailEvents(signed(notice("email.delivered", rec10!.providerMessageId!, { source: "email_centre" }), "evt_live_10"), env, deps.emailCentre);
  const rec10b = await centreRecord(sendKeyFor(ref10));
  assert.equal(rec10b?.status, "delivered");
  assert.equal(rec10b!.history.filter((h) => h.to === "delivered").length, 1);
  console.log(`OK  real golf enquiry ${ref10} → 1 Email Centre email (tagged), Delivered once; other types stay on the old sender`);

  console.log("=== S10b. Wording: single-journey enquiry shows its journey date, not a rounds count ===");
  const text10 = String(body10.text);
  assert.match(text10, /Journey date/, "journey date shown");
  assert.doesNotMatch(text10, /Rounds/, "no rounds count for a single journey");
  const several = buildGolfAcknowledgementBrandedEmail({
    reference: "REF",
    customer: { name: "A B" },
    golf: { arrivalDate: isoDate(40), departureDate: isoDate(43), rounds: [{}, {}], journeys: [] },
  } as never);
  assert.match(several.text, /Trip dates/);
  assert.match(several.text, /Rounds: 2|Rounds\s+2/);
  console.log("OK  one journey → 'Journey date'; several days → 'Trip dates' + rounds");

  console.log("=== S11. Historical enquiries are never resent when the migration is switched on ===");
  env = { ...baseEnv, EMAIL_CENTRE_ENABLED: "0" };
  const histBody = golfEnquiry("historic.customer@example.com", { itineraryNotes: "Before the switch" });
  const h = await call("/bespoke-quotes/request", histBody, { sameIp: true });
  const histRef: string = h.json.reference;
  assert.equal((await ackEntry(histRef))?.status, "accepted", "acknowledged by the old sender");
  env = liveEnv;
  const sends11 = resendCalls.length;
  const old11 = customerOld().length;
  const again11 = await call("/bespoke-quotes/request", histBody, { sameIp: true });
  assert.equal(again11.json.reference, histRef, "same enquiry");
  const rerun11 = await sendOnce(env as never, deps as never, histRef, "ack", "request_acknowledgement", "customer", () => ({ subject: "x", text: "x", html: "x", to: "historic.customer@example.com" }), {
    type: "golf_ack",
    isTest: false,
    build: () => preview,
  });
  assert.equal(rerun11.status, "already_claimed");
  for (let i = 0; i < 2; i++) await runEmailCentreSweep(env, deps.emailCentre, { limit: 50 }).catch(() => undefined);
  assert.equal(resendCalls.length, sends11, "Email Centre sent nothing for the historical enquiry");
  assert.equal(customerOld().length, old11, "old sender sent nothing more");
  assert.equal(await centreRecord(sendKeyFor(histRef)), null, "no backfilled Email Centre record");
  console.log("OK  enquiry acknowledged before the switch → nothing resent or backfilled after it");

  console.log("=== S12. Provider refuses the email → Failed in the Email Centre and the golf panel, never sent by both ===");
  resend422 = true;
  const r12 = await call("/bespoke-quotes/request", golfEnquiry("bad.address.12@example.com"));
  resend422 = false;
  const ref12: string = r12.json.reference;
  const rec12 = await centreRecord(sendKeyFor(ref12));
  assert.equal(rec12?.status, "failed", "Email Centre shows Failed");
  assert.ok(rec12?.lastError, "with the provider's reason");
  assert.match(String((await ackEntry(ref12))?.error), /email_centre_not_sent: .*422/, "golf panel shows why");
  const e12 = await ackEntry(ref12);
  assert.equal(e12?.status, "failed", "golf panel shows failed");
  assert.equal(customerOld().filter((x) => x.to === "bad.address.12@example.com").length, 0, "old sender not used");
  console.log(`OK  refused → Email Centre 'failed' (${String(rec12?.lastError).slice(0, 40)}), golf panel 'failed', no old-sender copy`);

  console.log("=== S13. Immediate rollback: switched off → new enquiries on the old sender; uncertain ones never resent ===");
  throwOnResend = true;
  const r13 = await call("/bespoke-quotes/request", golfEnquiry("uncertain.13@example.com"));
  throwOnResend = false;
  const ref13: string = r13.json.reference;
  const st13 = (await centreRecord(sendKeyFor(ref13)))!.status;
  env = { ...baseEnv, EMAIL_CENTRE_ENABLED: "0" }; // rollback
  const sends13 = resendCalls.length;
  const old13 = customerOld().length;
  const after = await call("/bespoke-quotes/request", golfEnquiry("after.rollback@example.com"));
  assert.equal(after.status, 201);
  assert.equal(customerOld().length, old13 + 1, "new enquiry acknowledged by the old sender");
  assert.equal(resendCalls.length, sends13, "Email Centre sends nothing new");
  assert.equal((await resendAck(ref13)).status, 409, "uncertain email cannot be resent after rollback");
  assert.equal(customerOld().filter((x) => x.to === "uncertain.13@example.com").length, 0, "old sender never picks up the uncertain one");
  console.log(`OK  rollback: new enquiry → old sender; uncertain (${st13}) acknowledgement not resent by either system`);
  env = { ...baseEnv };

  console.log("=== S14. Business Class and Event acknowledgements via the Email Centre (live), branded, once each ===");
  const bcEvt = { ...baseEnv, EMAIL_CENTRE_TYPES: "", EMAIL_CENTRE_ALLOWLIST: "", EMAIL_CENTRE_LIVE_TYPES: "golf_ack,business_class_ack,event_ack", GOLF_TEST_EMAILS: "colin.test@example.com" };
  env = bcEvt;
  const bcBody = (email: string, extra: Record<string, unknown> = {}) => ({
    category: "business_class",
    serviceType: "corporate",
    customerName: "Alex Smith",
    customerEmail: email,
    customerPhone: "+44 7700 900456",
    pickupAddress: "Belfast International Airport, BT29 4AB",
    destinationAddress: "Titanic Belfast, BT3 9EP",
    date: isoDate(14 + (n++ % 20)),
    time: "09:30",
    passengers: 3,
    flightNumber: "ezy 1234",
    luggage: "2 cabin bags",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...extra,
  });
  const evBody = (email: string, extra: Record<string, unknown> = {}) => ({
    category: "event",
    customerName: "Jane Doe",
    customerEmail: email,
    customerPhone: "07700 900123",
    pickupAddress: "12 Main Street, Lisburn BT27 4AA",
    destinationAddress: "The O2 Belfast, Belfast BT3 9QQ",
    date: isoDate(30 + (n++ % 20)),
    time: "18:00",
    returnJourney: false,
    passengers: 6,
    groupVehicleRequested: true,
    additionalStops: [],
    eventTitle: "Example Concert",
    eventDate: isoDate(30),
    eventVenue: "The O2 Belfast",
    eventId: "example-concert-belfast-2026",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-10",
    turnstileToken: "x",
    ...extra,
  });
  for (const [label, body, type, subjectRe] of [
    ["Business Class", bcBody("real.exec@example.com"), "business_class_ack", /^We've received your Business Class transfer request — MATNI-/],
    ["Event", evBody("real.fan@example.com"), "event_ack", /^We've received your Concerts & Events transfer request — MATNI-/],
  ] as const) {
    const sends = resendCalls.length;
    const olds = customerOld().length;
    const r = await call("/bespoke-quotes/request", body);
    assert.equal(r.status, 201, `${label}: ${r.text}`);
    const ref: string = r.json.reference;
    assert.equal(resendCalls.length, sends + 1, `${label}: one Email Centre send`);
    assert.equal(customerOld().length, olds, `${label}: no old-sender copy`);
    const sent14 = resendCalls[resendCalls.length - 1];
    assert.equal(sent14.key, sendKeyFor(ref), `${label}: same idempotency key as the old sender`);
    assert.deepEqual(sent14.body.tags, [{ name: "source", value: "email_centre" }]);
    assert.match(String(sent14.body.subject), subjectRe, `${label}: existing subject kept`);
    const t = String(sent14.body.text);
    assert.match(t, /This is a quotation request, not a confirmed booking\./, `${label}: existing wording kept`);
    assert.match(t, /Quotation request · not a confirmed booking/);
    assert.match(t, new RegExp(`Reference: ${ref}`));
    // Business Class keeps its "Pickup:" rows; Concerts & Events lists every journey as
    // "start → end" with its own date and time (owner, 8 Dec 2026).
    if (label === "Event") assert.match(t, /Your journey[\s\S]*\S → \S/, "Event: journey block with start → end");
    else assert.match(t, /Pickup: /);
    if (label === "Event") assert.match(t, /subject to vehicle and driver availability/, "group vehicle note kept");
    assert.doesNotMatch(t, /(?:\+?44\s?|0)(?:\d[\s-]?){9,10}\b/, `${label}: no phone number (approved footer)`);
    assert.doesNotMatch(String(sent14.body.html).replace(/<[^>]+>/g, " "), /028 9602|07549/, `${label}: no phone number shown`);
    const rec = await centreRecord(sendKeyFor(ref));
    assert.equal(rec?.type, type);
    assert.equal(rec?.isTest, false);
    await handleResendEmailEvents(signed(notice("email.delivered", rec!.providerMessageId!, { source: "email_centre" }), `evt_${type}`), env, deps.emailCentre);
    await handleResendEmailEvents(signed(notice("email.delivered", rec!.providerMessageId!, { source: "email_centre" }), `evt_${type}`), env, deps.emailCentre);
    const rec2 = await centreRecord(sendKeyFor(ref));
    assert.equal(rec2?.status, "delivered");
    assert.equal(rec2!.history.filter((h) => h.to === "delivered").length, 1, `${label}: Delivered once`);
    // Double submit → same enquiry, still one email.
    const again = await call("/bespoke-quotes/request", body, { sameIp: true });
    assert.equal(resendCalls.filter((c) => c.key === sendKeyFor(ref)).length, 1, `${label}: repeat submission → still one email`);
    assert.ok(again.status < 500);
    console.log(`OK  ${label} ${ref} → 1 branded Email Centre email (${type}), existing subject/wording, no phone, Delivered once`);
  }
  // Test addresses are marked Test.
  const tr = await call("/bespoke-quotes/request", bcBody("colin.test@example.com"));
  assert.equal((await centreRecord(sendKeyFor(tr.json.reference)))?.isTest, true, "owner test address → Test");
  console.log("OK  owner test address → Email Centre record marked Test");

  console.log("=== S15. Only acknowledgements move; each stage independent ===");
  for (const other of ["bespoke_quotation", "quotation_expired", "owner_new_request", "booking_confirmation", "pickup_reminder"]) {
    assert.equal(routeToEmailCentre(bcEvt, other, { to: "x@example.com", isTest: false }), false, `${other} stays on its existing sender`);
  }
  env = { ...bcEvt, EMAIL_CENTRE_LIVE_TYPES: "golf_ack" }; // golf live, Business Class / Events not
  const olds15 = customerOld().length;
  const sends15 = resendCalls.length;
  await call("/bespoke-quotes/request", bcBody("not.migrated.yet@example.com"));
  await call("/bespoke-quotes/request", evBody("not.migrated.fan@example.com"));
  assert.equal(customerOld().length, olds15 + 2, "Business Class / Events on the old sender until their stage is live");
  assert.equal(resendCalls.length, sends15, "Email Centre not used for them");
  console.log("OK  quotations/expiry/owner alerts/bookings/reminders stay put; Business Class/Events only when listed");

  console.log("=== S16. Historical Business Class / Event requests are never resent or backfilled ===");
  env = { ...bcEvt, EMAIL_CENTRE_ENABLED: "0" };
  const histBc = bcBody("historic.exec@example.com");
  const hb = await call("/bespoke-quotes/request", histBc, { sameIp: true });
  assert.equal((await ackEntry(hb.json.reference))?.status, "accepted");
  env = bcEvt;
  const sends16 = resendCalls.length;
  const olds16 = customerOld().length;
  await call("/bespoke-quotes/request", histBc, { sameIp: true });
  for (let i = 0; i < 2; i++) await runEmailCentreSweep(env, deps.emailCentre, { limit: 50 }).catch(() => undefined);
  assert.equal(resendCalls.length, sends16);
  assert.equal(customerOld().length, olds16);
  assert.equal(await centreRecord(sendKeyFor(hb.json.reference)), null);
  console.log("OK  acknowledged before the switch → nothing resent or backfilled");

  console.log("=== S17. Failures, uncertain sends and rollback (Business Class / Events) ===");
  resend422 = true;
  const f17 = await call("/bespoke-quotes/request", evBody("bad.address.17@example.com"));
  resend422 = false;
  assert.equal((await centreRecord(sendKeyFor(f17.json.reference)))?.status, "failed", "refused → Failed in the Email Centre");
  assert.equal((await ackEntry(f17.json.reference))?.status, "failed", "and in the Events panel");
  const okResend17 = await resendAck(f17.json.reference);
  assert.equal(okResend17.status, 200, "known not sent → deliberate resend allowed");
  throwOnResend = true;
  const u17 = await call("/bespoke-quotes/request", bcBody("uncertain.17@example.com"));
  throwOnResend = false;
  const sends17 = resendCalls.length;
  assert.equal((await resendAck(u17.json.reference)).status, 409, "uncertain → resend refused");
  env = { ...bcEvt, EMAIL_CENTRE_ENABLED: "0" }; // rollback
  const olds17 = customerOld().length;
  await call("/bespoke-quotes/request", bcBody("after.rollback.17@example.com"));
  assert.equal(customerOld().length, olds17 + 1, "after rollback: old sender");
  assert.equal((await resendAck(u17.json.reference)).status, 409, "uncertain still not resendable after rollback");
  assert.equal(resendCalls.length, sends17, "Email Centre sent nothing more");
  assert.equal(customerOld().filter((x) => x.to === "uncertain.17@example.com").length, 0, "old sender never picks it up");
  console.log("OK  refused → Failed + resend allowed; uncertain → refused (also after rollback); rollback → old sender");
  env = { ...baseEnv };

  console.log(`\nAll Stage 1 acknowledgement checks passed (golf, Business Class, Events). Provider requests: ${resendCalls.length}; old customer sends: ${customerOld().length}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
