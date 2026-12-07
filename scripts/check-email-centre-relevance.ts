/**
 * Email Centre: a held email re-checks the booking / quotation it is about before sending
 * (owner, 7 Dec 2026: "queued emails check the current status, not only expiry times").
 *
 *  C1 short-notice acknowledgement held, then the request is approved → skipped, never sent;
 *     still awaiting approval → sent once;
 *  C2 Quote saved held, then booked / expired / held price lapsed → skipped; still open → sent once;
 *  C3 an earlier try that may have reached the provider + request approved → Needs review, not sent again;
 *     the status check cannot run (storage error) → stays held and is checked again; never sent unchecked;
 *  C4 the immediate first send is not delayed by the check;
 *  C5 the real checks (emailStillRelevant) read the current records: awaiting / approved / declined /
 *     paid / expired requests; saved / booked / expired quotes and lapsed held prices.
 *
 * Run: npx tsx scripts/check-email-centre-relevance.ts
 */
import assert from "node:assert/strict";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { centralEmailStatus, runEmailCentreSweep, sendCentralEmail, type EmailCentreEnv } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { saveShortNoticeBooking } from "../workers/addresses/src/short-notice-store";
import { saveSavedQuoteRecord } from "../workers/addresses/src/saved-quote-store";
import { computeSavedQuoteExpiresAt, type SavedQuoteRecord } from "../shared/saved-quote";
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

const calls: string[] = [];
let down = false;
let outage = false;
const resendFetch = (async (_url: string, init: RequestInit) => {
  if (down) return new Response('{"name":"rate_limit_exceeded","message":"Too many requests"}', { status: 429 });
  if (outage) return new Response('{"message":"service unavailable"}', { status: 503 });
  const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
  calls.push(key);
  return Response.json({ id: `re_${calls.length}` });
}) as unknown as typeof fetch;

const status = new Map<string, { ok: boolean; reason?: string } | "throw">();
const deps = {
  fetchImpl: resendFetch,
  now,
  alertOwner: async () => undefined,
  stillRelevant: async (_e: unknown, r: EmailRelevance) => {
    const s = status.get(`${r.kind}:${r.ref}`) ?? { ok: true };
    if (s === "throw") throw new Error("storage unavailable");
    return s;
  },
};
const env = {
  EMAIL_CENTRE_ENABLED: "1",
  EMAIL_LEDGER: ledger.ns,
  EMAIL_INDEX: index.ns,
  EMAIL_CENTRE_LIVE_TYPES: "short_notice_received,quote_saved",
  RESEND_API_KEY: "re_test_never_sent",
  OWNER_ACCESS_KEY: "owner-key",
  TRACKING_STORE: KV,
} as unknown as EmailCentreEnv & Record<string, unknown>;
const email = { subject: "Booking Request Received", html: "<p>x</p>", text: "x" };
const send = (key: string, relevance: EmailRelevance) =>
  sendCentralEmail(env, deps, { sendKey: key, type: "short_notice_received", to: "c@example.com", email, relevance, notAfter: new Date(now().getTime() + 3600_000).toISOString() });
async function later(min: number) {
  clock.offsetMs += min * 60_000;
  await runEmailCentreSweep(env, deps);
}

async function main() {
  // C4 — immediate first send, no delay from the check.
  status.set("short_notice_awaiting:MAT-1", { ok: false, reason: "would block if checked" });
  const first = await send("sn-MAT-1-received", { kind: "short_notice_awaiting", ref: "MAT-1" });
  assert.equal(first.status, "accepted", "first send goes straight out");
  console.log("OK  C4 the immediate first send is not re-checked or delayed");

  // C1 — held (provider down), then approved.
  down = true;
  const held = await send("sn-MAT-2-received", { kind: "short_notice_awaiting", ref: "MAT-2" });
  assert.equal(held.status, "queued");
  down = false;
  status.set("short_notice_awaiting:MAT-2", { ok: false, reason: "request is now SHORT_NOTICE_APPROVED" });
  await later(15);
  await later(15);
  assert.equal(await centralEmailStatus(env, "sn-MAT-2-received"), "skipped");
  assert.equal(calls.filter((k) => k.includes("MAT-2")).length, 0, "never sent after approval");
  down = true;
  await send("sn-MAT-3-received", { kind: "short_notice_awaiting", ref: "MAT-3" });
  down = false;
  await later(15);
  await later(15);
  assert.equal(calls.filter((k) => k.includes("MAT-3")).length, 1, "still awaiting approval → sent once");
  console.log("OK  C1 held acknowledgement: skipped once the request is approved; sent once while still awaiting");

  // C2 — saved quote held, then booked.
  down = true;
  await send("quote-saved-Q1", { kind: "saved_quote_open", ref: "tok1|held" });
  await send("quote-saved-Q2", { kind: "saved_quote_open", ref: "tok2|held" });
  down = false;
  status.set("saved_quote_open:tok1|held", { ok: false, reason: "quote is booked" });
  await later(15);
  await later(15);
  assert.equal(await centralEmailStatus(env, "quote-saved-Q1"), "skipped");
  assert.equal(calls.filter((k) => k.includes("Q1")).length, 0);
  assert.equal(calls.filter((k) => k.includes("Q2")).length, 1);
  console.log("OK  C2 held Quote saved: skipped once booked; sent once while still open");

  // C3 — check cannot run.
  down = true;
  await send("sn-MAT-4-received", { kind: "short_notice_awaiting", ref: "MAT-4" });
  down = false;
  status.set("short_notice_awaiting:MAT-4", "throw");
  await later(15);
  await later(15);
  assert.equal(await centralEmailStatus(env, "sn-MAT-4-received"), "queued", "held, not sent unchecked");
  assert.equal(calls.filter((k) => k.includes("MAT-4")).length, 0);
  status.set("short_notice_awaiting:MAT-4", { ok: true });
  await later(11);
  await later(11);
  assert.equal(calls.filter((k) => k.includes("MAT-4")).length, 1, "sent once the check succeeds (still inside its time limit)");
  // C3b — a 5xx try may have reached the provider; the request is then approved.
  outage = true;
  await send("sn-MAT-5-received", { kind: "short_notice_awaiting", ref: "MAT-5" });
  outage = false;
  status.set("short_notice_awaiting:MAT-5", { ok: false, reason: "request is now SHORT_NOTICE_APPROVED" });
  await later(15);
  await later(15);
  assert.equal(await centralEmailStatus(env, "sn-MAT-5-received"), "needs_review", "may have been delivered: Needs review, not sent again");
  assert.equal(calls.filter((k) => k.includes("MAT-5")).length, 0);
  console.log("OK  C3 check cannot run → stays held and is re-checked; never sent unchecked");

  // C5 — the real checks.
  const t = now();
  const base = { reference: "MAT-9", paymentToken: "s".repeat(40), booking: { customerEmail: "c@example.com", customerName: "C", tripDate: "2027-01-20", tripTime: "09:00" }, history: [], createdAt: t.toISOString(), updatedAt: t.toISOString() };
  for (const [st, ok] of [["SHORT_NOTICE_AWAITING_APPROVAL", true], ["SHORT_NOTICE_APPROVED", false], ["SHORT_NOTICE_DECLINED", false], ["SHORT_NOTICE_PAID", false], ["SHORT_NOTICE_EXPIRED", false], ["SHORT_NOTICE_ALTERNATIVE_OFFERED", false]] as const) {
    await saveShortNoticeBooking(KV, { ...base, status: st } as never);
    assert.equal((await emailStillRelevant(env as never, { kind: "short_notice_awaiting", ref: "MAT-9" }, t)).ok, ok, st);
  }
  assert.equal((await emailStillRelevant(env as never, { kind: "short_notice_awaiting", ref: "MAT-404" }, t)).ok, false, "missing request");
  const heldUntil = new Date(t.getTime() + 2 * 3600_000).toISOString();
  const q: SavedQuoteRecord = {
    id: "1".repeat(24), reference: "MAT-261207-1000-ABCD", token: "d".repeat(48), customerName: "Sam", customerEmail: "s@example.com",
    journey: { pickupLabel: "A", dropoffLabel: "B", isAirportTrip: true, tripDate: "2027-01-20", tripTime: "09:00", returnJourney: false, passengers: 2, suitcases: 1, vehicle: "Saloon", tripLabel: "x" },
    pricing: { totalAmount: 50, currency: "GBP", amountLabel: "£50.00" }, status: "saved", createdAt: t.toISOString(), expiresAt: computeSavedQuoteExpiresAt(t),
    heldPrice: { quickQuoteId: "e".repeat(48), bookingUrl: "https://www.myairporttaxini.co.uk/book-quote/?id=x", amount: 50, amountLabel: "£50", heldUntil },
  } as SavedQuoteRecord;
  const ref = { kind: "saved_quote_open", ref: `${q.token}|held` };
  await saveSavedQuoteRecord(KV, q);
  assert.equal((await emailStillRelevant(env as never, ref, t)).ok, true, "open quote, live held price");
  assert.equal((await emailStillRelevant(env as never, ref, new Date(Date.parse(heldUntil) + 1000))).ok, false, "held price lapsed");
  await saveSavedQuoteRecord(KV, { ...q, status: "booked" });
  assert.equal((await emailStillRelevant(env as never, ref, t)).ok, false, "booked");
  await saveSavedQuoteRecord(KV, { ...q, status: "expired" });
  assert.equal((await emailStillRelevant(env as never, ref, t)).ok, false, "expired");
  assert.equal((await emailStillRelevant(env as never, { kind: "saved_quote_open", ref: `${"f".repeat(48)}|open` }, t)).ok, false, "missing quote");
  console.log("OK  C5 real checks: only an awaiting request / an open quote with a live held price passes");

  console.log("\nAll Email Centre status-check checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
