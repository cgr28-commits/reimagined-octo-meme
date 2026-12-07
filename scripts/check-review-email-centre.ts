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
 *  R7 a deliberate owner resend gets its own key and is not blocked by the 24-hour limit.
 *
 * Run: npx tsx scripts/check-review-email-centre.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { routeToEmailCentre, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { GOOGLE_REVIEW_EMAIL_TYPE, sendReviewRequestViaEmailCentre } from "../workers/addresses/src/review-request-handlers";
import { reviewRequestIdempotencyKey } from "../shared/post-journey-requests";
import { GOOGLE_REVIEW_BRANDED_SUBJECT } from "../shared/google-review-branded";
import type { TrackingJobRecord } from "../shared/tracking";

const now = () => new Date();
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
let mode: "ok" | "throw" | "422" = "ok";
const resendFetch = (async (_url: string, init: RequestInit) => {
  if (mode === "throw") throw new Error("socket hang up");
  if (mode === "422") return new Response('{"name":"validation_error","message":"Invalid to address"}', { status: 422 });
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  calls.push({ key, body: JSON.parse(String(init.body)) });
  if (!created.has(key)) created.set(key, `re_${created.size + 1}`);
  return Response.json({ id: created.get(key) });
}) as unknown as typeof fetch;
const deps = { fetchImpl: resendFetch, now, alertOwner: async () => undefined };

const REVIEW_URL = "https://g.page/r/CbzkRdTv-0hNEBM/review";
const env = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: "golf_ack,business_class_ack,event_ack,google_review",
  RESEND_API_KEY: "re_test_never_sent",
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

  console.log("\nAll review Email Centre checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
