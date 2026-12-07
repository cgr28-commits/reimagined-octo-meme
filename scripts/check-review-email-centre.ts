/**
 * Google review request via the Email Centre (owner brought it forward from stage 6, 7 Dec 2026).
 *
 * Real Email Centre ledger/index on fake storage, mock Resend (no network):
 *  R1 routing: only when the Email Centre is on and "google_review" is a live type; otherwise the
 *     existing review sender runs exactly as before;
 *  R2 one journey sends one branded email (approved subject, review link, tagged, owner copy);
 *  R3 the same journey again (cron re-run, double click) never makes a second copy;
 *  R4 no retrospective sends: more than 24 hours after it fell due it is skipped, never sent;
 *  R5 hand-over outcome unknown: reported as unknown (claim kept), and never sent twice;
 *  R6 a definite provider refusal is a failure (not unknown) and nothing is sent;
 *  R7 a deliberate owner resend gets its own key and is not blocked by the 24-hour limit;
 *  R8 held by the sending allowance, then sent after it resets and Delivered: exactly one email;
 *     the booking dashboard says "with the Email Centre" (not "Scheduled") and the Email Centre
 *     shows Queued (held), then Delivered; a manual send meanwhile is refused.
 *
 * Run: npx tsx scripts/check-review-email-centre.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { handleEmailCentreOwnerRoute, handleResendEmailEvents, routeToEmailCentre, runEmailCentreSweep, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { GOOGLE_REVIEW_EMAIL_TYPE, sendReviewRequestViaEmailCentre } from "../workers/addresses/src/review-request-handlers";
import { reviewRequestIdempotencyKey } from "../shared/post-journey-requests";
import { GOOGLE_REVIEW_BRANDED_SUBJECT } from "../shared/google-review-branded";
import { getReviewRequestStatus, type TrackingJobRecord } from "../shared/tracking";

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

const calls: { key: string; body: Record<string, unknown> }[] = [];
const created = new Map<string, string>();
let mode: "ok" | "throw" | "422" | "quota" = "ok";
const resendFetch = (async (_url: string, init: RequestInit) => {
  if (mode === "throw") throw new Error("socket hang up");
  if (mode === "quota") return new Response('{"name":"daily_quota_exceeded","message":"You have reached your daily email sending quota."}', { status: 429 });
  if (mode === "422") return new Response('{"name":"validation_error","message":"Invalid to address"}', { status: 422 });
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  calls.push({ key, body: JSON.parse(String(init.body)) });
  if (!created.has(key)) created.set(key, `re_${created.size + 1}`);
  return Response.json({ id: created.get(key) });
}) as unknown as typeof fetch;
const deps = { fetchImpl: resendFetch, now, alertOwner: async () => undefined };

const SECRET = "whsec_" + Buffer.from("review-events-secret").toString("base64");
function signed(body: string, id: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://worker.example/email/resend-events", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` }, body });
}
const REVIEW_URL = "https://g.page/r/CbzkRdTv-0hNEBM/review";
const env = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: "golf_ack,business_class_ack,event_ack,google_review",
  RESEND_API_KEY: "re_test_never_sent",
  RESEND_EMAIL_EVENTS_SECRET: SECRET,
  OWNER_ACCESS_KEY: "owner-key",
  DRIVER_ACCESS_KEY: "driver-key",
} as unknown as EmailCentreEnv & Record<string, unknown>;

function job(token: string, dueAgoMs: number): TrackingJobRecord {
  const due = new Date(Date.now() - dueAgoMs).toISOString();
  return { token, paymentReference: `MAT-${token}`, journeyStatus: "completed", reviewRequestDueAt: due } as unknown as TrackingJobRecord;
}
const who = { email: "customer@example.com", name: "Pat Murphy" };
const send = (j: TrackingJobRecord, key = reviewRequestIdempotencyKey(j.token)) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sendReviewRequestViaEmailCentre(env as any, j, REVIEW_URL, who, key, deps);

async function main() {
  // R1
  const yes = { to: who.email, isTest: false };
  assert.equal(routeToEmailCentre(env, GOOGLE_REVIEW_EMAIL_TYPE, yes), true, "live type routes");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_CENTRE_LIVE_TYPES: "golf_ack,business_class_ack,event_ack" }, GOOGLE_REVIEW_EMAIL_TYPE, yes), false, "not live → existing sender");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_CENTRE_ENABLED: "0" }, GOOGLE_REVIEW_EMAIL_TYPE, yes), false, "Email Centre off → existing sender");
  assert.equal(routeToEmailCentre({ ...env, EMAIL_LEDGER: undefined }, GOOGLE_REVIEW_EMAIL_TYPE, yes), false, "storage not bound → existing sender");
  console.log("OK  R1 routing: only a live google_review type uses the Email Centre");

  // R2
  const a = await send(job("tok-a", 2 * 3600_000));
  assert.equal(a.sent, true, JSON.stringify(a));
  assert.equal(calls.length, 1);
  const body = calls[0].body as { subject: string; html: string; bcc?: string[]; tags: { name: string; value: string }[]; to: string[] };
  assert.equal(body.subject, GOOGLE_REVIEW_BRANDED_SUBJECT);
  assert.ok(body.html.includes(REVIEW_URL), "existing Google review link");
  assert.ok(body.html.includes("Pat"), "first name");
  assert.ok(!/028 ?9602|07549|07377/.test(body.html), "no phone numbers");
  assert.deepEqual(body.tags, [{ name: "source", value: "email_centre" }]);
  assert.deepEqual(body.bcc, ["bookings@myairporttaxini.co.uk"], "owner copy as today");
  assert.equal(calls[0].key.includes("review-request-tok-a"), true, "same key as the existing sender");
  console.log("OK  R2 one journey → one branded email (approved subject, review link, tagged, owner copy)");

  // R3
  const again = await Promise.all([send(job("tok-a", 2 * 3600_000)), send(job("tok-a", 2 * 3600_000))]);
  assert.equal(calls.length, 1, "no second copy");
  for (const r of again) assert.equal(r.sent, true, "duplicate reports the existing accepted email");
  console.log("OK  R3 repeats and concurrent runs never make a second copy");

  // R4
  const old = await send(job("tok-old", 25 * 3600_000));
  assert.equal(old.sent, false);
  assert.equal(old.outcomeUnknown, true, "claim kept: never retried automatically");
  assert.match(old.error ?? "", /skipped/);
  assert.equal(calls.length, 1, "nothing sent for an old journey");
  console.log("OK  R4 no retrospective sends: >24h after due is skipped, not sent");

  // R5
  mode = "throw";
  const u = await send(job("tok-u", 2 * 3600_000));
  assert.equal(u.sent, false);
  assert.equal(u.outcomeUnknown, true, JSON.stringify(u));
  mode = "ok";
  const u2 = await send(job("tok-u", 2 * 3600_000));
  assert.equal(u2.sent, false, "an uncertain email is not sent again");
  assert.equal(calls.filter((c) => c.key.includes("tok-u")).length, 0, "no provider call after the uncertain attempt");
  console.log("OK  R5 outcome unknown → reported unknown, never sent twice");

  // R6
  mode = "422";
  const f = await send(job("tok-f", 2 * 3600_000));
  assert.equal(f.sent, false);
  assert.notEqual(f.outcomeUnknown, true, "a definite refusal is a failure");
  mode = "ok";
  console.log("OK  R6 definite refusal → failed, nothing sent");

  // R7
  const firstSentAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const r = await send(job("tok-a", 3 * 86_400_000), reviewRequestIdempotencyKey("tok-a", firstSentAt));
  assert.equal(r.sent, true, JSON.stringify(r));
  assert.equal(calls.length, 2, "exactly one more copy for a deliberate owner resend");
  console.log("OK  R7 owner resend: own key, not blocked by the 24-hour limit");

  // R8 — held by the daily sending allowance, then delivered.
  const before = calls.length;
  // Deterministic clock: hold at 20:00 UTC; the allowance resets at midnight UTC (4h later).
  const d0 = new Date();
  clock.offsetMs = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate(), 20, 0) - Date.now();
  mode = "quota";
  const held = { ...job("tok-q", 0), reviewRequestDueAt: new Date(now().getTime() - 2 * 3600_000).toISOString() } as TrackingJobRecord;
  const h = await send(held);
  assert.equal(h.sent, false);
  assert.equal(h.outcomeUnknown, true, "held → outcome unknown, claim kept");
  assert.match(h.error ?? "", /queued/);
  // What the tracking job looks like after maybeProcessReviewRequest keeps the claim:
  const heldJob = { ...held, reviewRequestScheduledAt: held.reviewRequestDueAt, reviewRequestClaimedAt: now().toISOString(), reviewRequestLastError: h.error } as TrackingJobRecord;
  assert.equal(getReviewRequestStatus(heldJob), "handed_over", "booking dashboard: with the Email Centre, not Scheduled");
  const centre = async () => {
    const res = await handleEmailCentreOwnerRoute(
      new Request("https://worker.example/owner/email-centre?type=google_review", { headers: { "X-Owner-Key": "owner-key" } }),
      env, "https://www.myairporttaxini.co.uk", deps,
    );
    const j = (await res!.json()) as { rows?: { sendKey?: string; status: string; type: string }[]; items?: { status: string }[] };
    return (j.rows ?? j.items ?? []).filter((r: { sendKey?: string; type?: string }) => r.type === "google_review" && JSON.stringify(r).includes("tok-q"));
  };
  let rows = await centre();
  assert.equal(rows.length, 1, `Email Centre lists it once: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].status, "queued", "Email Centre: Queued (held for the allowance)");
  // A cron re-run or a manual send meanwhile never makes a second copy.
  mode = "ok";
  const dup = await send(held);
  assert.equal(dup.outcomeUnknown, true);
  assert.equal(calls.length, before, "nothing sent while held");
  // Allowance resets (next midnight UTC + a little): the sweep sends it once.
  const nowD = now();
  const reset = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), nowD.getUTCDate() + 1, 0, 5);
  clock.offsetMs += reset - nowD.getTime();
  const swept = await runEmailCentreSweep(env, deps);
  assert.ok(swept.attempted >= 1, JSON.stringify(swept));
  const qCalls = calls.filter((c) => c.key.includes("tok-q"));
  assert.equal(qCalls.length, 1, "exactly one email after the allowance resets");
  rows = await centre();
  assert.equal(rows[0].status, "accepted");
  const pid = created.get(qCalls[0].key)!;
  const ev = JSON.stringify({ type: "email.delivered", created_at: now().toISOString(), data: { email_id: pid, to: [who.email], tags: { source: "email_centre" } } });
  assert.equal((await handleResendEmailEvents(signed(ev, `evt_${pid}`), env, deps)).status, 200);
  rows = await centre();
  assert.equal(rows[0].status, "delivered", "Email Centre: Delivered");
  await runEmailCentreSweep(env, deps);
  assert.equal(calls.filter((c) => c.key.includes("tok-q")).length, 1, "still exactly one email");
  console.log("OK  R8 held by the allowance → sent once after reset → Delivered; dashboard says check the Email Centre");

  console.log("\nAll review Email Centre checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
