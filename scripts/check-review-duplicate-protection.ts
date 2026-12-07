/**
 * Google review request: duplicate-send protection (owner request, 7 Dec 2026).
 * Runs the REAL worker review-request code against an in-memory KV and a mock Resend API
 * (no network). A "provider" that behaves like Resend: the same Idempotency-Key returns the
 * first message instead of sending a second one.
 *
 * Run: npx tsx scripts/check-review-duplicate-protection.ts
 */
import assert from "node:assert/strict";
import {
  handleReviewRequestSendRequest,
  processDueReviewRequests,
} from "../workers/addresses/src/review-request-handlers";
import { getTrackingJob, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import {
  reviewRequestIdempotencyKey,
  reviewSendGuard,
} from "../shared/post-journey-requests";
import type { TrackingJobRecord } from "../shared/tracking";

type Behaviour = "ok" | "refuse" | "network_error";
const provider = { behaviour: "ok" as Behaviour, calls: [] as Array<{ key: string; to: string }>, unique: new Map<string, string>(), toByKey: new Map<string, string>() };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://api.resend.com/emails")) {
    return new Response(JSON.stringify({}), { status: 200 });
  }
  const headers = new Headers(init?.headers);
  const key = headers.get("Idempotency-Key") ?? "";
  const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] };
  provider.calls.push({ key, to: String(body.to) });
  if (provider.behaviour === "refuse") {
    return new Response(JSON.stringify({ name: "validation_error", message: "refused" }), { status: 422 });
  }
  if (provider.behaviour === "network_error") throw new Error("socket closed");
  provider.toByKey.set(key, String(body.to));
  if (!provider.unique.has(key)) provider.unique.set(key, `re_${provider.unique.size + 1}`);
  return new Response(JSON.stringify({ id: provider.unique.get(key) }), { status: 200 });
}) as typeof fetch;

function memoryKv() {
  const opts = { failWhen: undefined as undefined | ((value: string) => boolean) };
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string) {
      const raw = data.get(key);
      if (raw == null) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      if (opts.failWhen?.(value)) throw new Error("KV write failed");
      data.set(key, value);
    },
    async delete(key: string) { data.delete(key); },
    async list() { return { keys: [], list_complete: true }; },
  };
  return { data, opts, store: store as unknown as KVNamespace };
}

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
function job(token: string, over: Partial<TrackingJobRecord> = {}): TrackingJobRecord {
  const done = new Date(Date.now() - 3 * 3_600_000).toISOString();
  return {
    token, createdAt: done, customerName: "Sarah Jones", customerEmail: `${token}@example.com`,
    customerMobile: "", pickupLabel: "1 Test St, Belfast", dropoffLabel: "Belfast International Airport",
    tripDate: today, tripTime: "10:00", pickupAt: `${today}T10:00`, sharingActive: false,
    paymentReference: `PAY-${token}`, journeyStatus: "completed", journeyCompletedAt: done,
    reviewRequestScheduledAt: done, reviewRequestDueAt: new Date(Date.now() - 3_600_000).toISOString(),
    ...over,
  } as TrackingJobRecord;
}
async function seed(store: KVNamespace, record: TrackingJobRecord) {
  await saveTrackingJob(store, record);
  const key = "track:day:" + record.tripDate;
  const existing = ((await store.get(key, "json")) as string[] | null) ?? [];
  await store.put(key, JSON.stringify([...existing, record.token]));
}
const envFor = (store: KVNamespace) => ({
  TRACKING_STORE: store, RESEND_API_KEY: "re_test", BOOKING_FROM_EMAIL: "bookings@example.com",
  OWNER_ACCESS_KEY: "owner-key", GOOGLE_REVIEW_URL: "https://g.page/r/CbzkRdTv-0hNEBM/review",
});
function reset(behaviour: Behaviour = "ok") { provider.behaviour = behaviour; provider.calls = []; provider.unique = new Map(); provider.toByKey = new Map(); }
const uniqueSends = () => provider.unique.size;
const isCustomerCall = (c: { to: string }) => /@example\.com/.test(c.to) && !/bookings@/.test(c.to);
const customerEmails = () => [...provider.unique.keys()].filter((k) => /@example\.com/.test(provider.toByKey.get(k) ?? "")).length;
let n = 0;
const ok = (name: string) => { n += 1; console.log(`ok ${n} - ${name}`); };

// Pure guard
assert.equal(reviewSendGuard({}), "send");
assert.equal(reviewSendGuard({ reviewRequestClaimedAt: "x" }), "claimed_needs_review");
assert.equal(reviewSendGuard({ reviewRequestClaimedAt: "x", reviewRequestSentAt: "y" }), "already_sent");
assert.notEqual(reviewRequestIdempotencyKey("ABC"), reviewRequestIdempotencyKey("ABC", "2026-12-07T10:00:00Z"));
ok("guard: sent beats claim, claim blocks, resend gets its own provider key");

(async () => {
// 1 + 2. Sends once, then never again on later runs
{
  reset(); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("tok1"));
  const r1 = await processDueReviewRequests(env as never);
  assert.equal(r1.sent, 1);
  const firstRunCalls = provider.calls.length;
  assert.equal(customerEmails(), 1);
  const saved = (await getTrackingJob(store, "tok1"))!;
  assert.ok(saved.reviewRequestSentAt); assert.equal(saved.reviewRequestClaimedAt, undefined);
  for (let i = 0; i < 3; i += 1) await processDueReviewRequests(env as never);
  assert.equal(provider.calls.length, firstRunCalls, "only the first run reached the provider");
  assert.equal(customerEmails(), 1, "one customer email");
  ok("one send, then later runs never reach the provider");
}

// 3. Overlapping runs: provider idempotency collapses to a single customer email
{
  reset(); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("tok2"));
  await Promise.all([processDueReviewRequests(env as never), processDueReviewRequests(env as never)]);
  const customerKeys = new Set(provider.calls.filter(isCustomerCall).map((c) => c.key));
  assert.equal(customerKeys.size, 1, "both runs used the same idempotency key");
  assert.equal(provider.calls.filter(isCustomerCall).length >= 1, true);
  assert.equal(customerEmails(), 1);
  ok("overlapping runs share one idempotency key → provider sends one customer email");
}

// 4. Worker stops after the email is accepted but before "sent" is saved
{
  reset(); const { store, opts } = memoryKv(); const env = envFor(store);
  opts.failWhen = (v) => v.includes("reviewRequestSentAt");
  await seed(store, job("tok3"));
  await assert.rejects(processDueReviewRequests(env as never), /KV write failed/);
  const afterCrash = provider.calls.length;
  const claimed = (await getTrackingJob(store, "tok3"))!;
  assert.ok(claimed.reviewRequestClaimedAt, "claim survived the crash");
  assert.equal(claimed.reviewRequestSentAt, undefined);
  opts.failWhen = undefined; // storage healthy again
  for (let i = 0; i < 3; i += 1) {
    const r = await processDueReviewRequests(env as never);
    assert.equal(r.sent, 0);
  }
  assert.equal(provider.calls.length, afterCrash, "no further provider calls after the crash");
  const owner = await handleReviewRequestSendRequest(
    new Request("https://x/paid-bookings/review-request", { method: "POST", headers: { "X-Owner-Key": "owner-key" }, body: JSON.stringify({ token: "tok3" }) }),
    env as never, null);
  assert.equal(owner.status, 409);
  assert.equal(((await owner.json()) as { claimedNeedsReview?: boolean }).claimedNeedsReview, true);
  assert.equal(provider.calls.length, afterCrash, "manual send is also blocked");
  ok("crash after send: never retried automatically or by a normal manual send; owner is told to check");
}

// 5. Provider refuses: claim released, one later retry sends exactly once
{
  reset("refuse"); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("tok4"));
  const r1 = await processDueReviewRequests(env as never);
  assert.equal(r1.errors, 1); assert.equal(customerEmails(), 0);
  const failed = (await getTrackingJob(store, "tok4"))!;
  assert.equal(failed.reviewRequestClaimedAt, undefined);
  assert.ok(failed.reviewRequestFailedAt);
  provider.behaviour = "ok";
  const r2 = await processDueReviewRequests(env as never);
  assert.equal(r2.sent, 1);
  await processDueReviewRequests(env as never);
  assert.equal(customerEmails(), 1);
  ok("provider refusal is retried and still ends with exactly one customer email");
}

// 6. Network error while sending: the retry reuses the same provider key
{
  reset("network_error"); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("tok5"));
  await processDueReviewRequests(env as never);
  provider.behaviour = "ok";
  await processDueReviewRequests(env as never);
  const keys = new Set(provider.calls.filter(isCustomerCall).map((c) => c.key));
  assert.equal(keys.size, 1, "failed attempt and retry share one idempotency key");
  assert.equal(customerEmails(), 1);
  ok("transport error then retry: same provider key, one customer email");
}

// 7. Only completed, eligible journeys
{
  reset(); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("a1", { journeyStatus: "arrived", journeyCompletedAt: undefined, reviewRequestScheduledAt: undefined, reviewRequestDueAt: undefined }));
  await seed(store, job("a2", { journeyStatus: "in_progress", journeyCompletedAt: undefined, reviewRequestScheduledAt: undefined, reviewRequestDueAt: undefined }));
  await seed(store, job("a3", { refundedAt: new Date().toISOString() }));
  await seed(store, job("a4", { reviewRequestSentAt: new Date().toISOString() }));
  await seed(store, job("a5", { journeyCompletedAt: new Date().toISOString(), reviewRequestDueAt: new Date(Date.now() + 3_600_000).toISOString() })); // completed 0h ago: not due
  await processDueReviewRequests(env as never);
  assert.equal(provider.calls.length, 0);
  ok("not-completed, refunded, already-sent and not-yet-due journeys never reach the provider");
}

// 8. Owner manual send and deliberate resend
{
  reset(); const { store } = memoryKv(); const env = envFor(store);
  await seed(store, job("m1"));
  const send = (body: Record<string, unknown>) => handleReviewRequestSendRequest(
    new Request("https://x/paid-bookings/review-request", { method: "POST", headers: { "X-Owner-Key": "owner-key" }, body: JSON.stringify(body) }), env as never, null);
  assert.equal((await send({ token: "m1" })).status, 200);
  const first = provider.calls.length;
  assert.equal((await send({ token: "m1" })).status, 409, "second normal send refused");
  assert.equal(provider.calls.length, first);
  assert.equal((await send({ token: "m1", forceResend: true })).status, 200);
  const keys = new Set(provider.calls.filter(isCustomerCall).map((c) => c.key));
  assert.equal(keys.size, 2, "deliberate resend uses its own key");
  ok("manual send once; repeat refused; deliberate resend is explicit and separate");
}

console.log(`\n${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
