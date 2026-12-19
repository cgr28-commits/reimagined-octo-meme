/**
 * Google review sequence: every scenario in the owner's brief (19 Dec 2026), run against the real
 * engine, the real ReviewSequences and Email Centre objects on fake storage, a mock Resend and a
 * mock WhatsApp provider, with a clock the check controls. No network. No real customer can be
 * contacted.
 *
 *  E1  single journey: email after 2 hours, WhatsApp after 3 days, email after 7 days; one channel
 *      per stage; three messages at most; links carry a random token and nothing about the customer
 *  E2  return journey: nothing after the outbound leg, one sequence after the final journey
 *  E3  several journeys / vehicles on one booking: one sequence
 *  E4  repeat customers: nothing inside the 90-day cooldown (capitals, phone formats), again after it
 *  E5  customer without WhatsApp: the reminder goes by email once, counted as a fallback
 *  E6  missing permissions: no booking-form line → no reminders; unsubscribed → nothing; no contact → nothing
 *  E7  review link taps at each stage cancel what remains; scanner-like hits do not
 *  E8  opt-outs: email Stop link, WhatsApp STOP (one confirmation), marketing unsubscribe, "no thanks" at booking
 *  E9  cancelled and refunded bookings stop it; a partial refund does not; a reopened journey stops it
 *  E10 two scheduled runs at the same moment send each stage once
 *  E11 outages: a short one is retried without a second copy; after a long one overdue stages are
 *      skipped and no customer gets two messages together
 *  E12 failed delivery: a hard bounce retires email; a WhatsApp failure gives the email fallback
 *  E13 dashboard switches are enforced by the server; a stage switched off cancels its messages;
 *      switching one on sends nothing for earlier journeys; wording check; owner key
 *  E14 nothing leaves outside 09:00–20:00 UK time, and the store is not even asked overnight
 *  E15 emergency stop: everything waiting is cancelled, nothing leaves afterwards, switching back on sends nothing old
 *  E16 today's single-request sender: unchanged while the sequence is off; leaves sequence journeys
 *      alone; honours "no thanks" and WhatsApp STOP
 *  E17 test bookings and unsuccessful pickups never start; unknown tokens reveal nothing; a held
 *      email is not sent after the sequence stops; the reminder template cannot be submitted by accident
 *  E18 report and booking history: clicks are never called reviews
 *  E19 a flood of booking-form records from one address is ignored
 *  E20 the reminder goes to Meta only when the owner sends it, and only once
 *
 * From the independent review (19 Dec 2026):
 *  E21 a review email the Email Centre is holding gets the full last check before it leaves:
 *      sending hours, stops, switches, refunds, cancellations and unsubscribes
 *  E22 a repeated WhatsApp failure report after the email fallback changes nothing
 *  E23 today's sender: its manual send honours the stop list and the sequence; a storage error
 *      cannot leave a request claimed and unsent; a journey already asked is not asked again
 *  E24 follow-up and housekeeping carry on after a switch back; nothing is starved or orphaned
 *  E25 WhatsApp failure news outside the sending hours, and news that arrives early
 *  E26 STOP is honoured for everyone, answered and counted only after a WhatsApp reminder;
 *      opt-outs and "reviewed" marks can be undone by the owner
 *  E27 a sequence that could not start because storage failed is started by the hourly run
 *  E28 Meta: a rejected template, the templates switch; a link visit costs nothing until first use
 *  E29 settings: a stale screen cannot save, a storage error cannot reset anything, unchanged
 *      settings are not rewritten, and the booking-form line needs the website to show it
 *
 * From the second independent review (19 Dec 2026):
 *  E30 today's mode as it goes live: the do-not-send list is honoured, a stop really cancels,
 *      switching back on brings no catch-up, and a storage error sends nothing rather than guess
 *  E31 the preview server can look at the settings, never change them
 *  E32 the initial request by WhatsApp needs the booking-form line or the email fallback
 *  E33 a spam complaint that arrives after "delivered" still stops reminders and opts the customer out
 *  E34 a settings read that fails is never taken as "switched off"; a "No thanks" is not lost
 *  E35 a journey reopened while its first email was held is asked properly when completed again
 *  E36 undo paths: linked opt-outs, the customer's own word, a late "already reviewed", START after STOP
 *
 * From the third independent review (19 Dec 2026), added to the groups above: a "No thanks"
 * outlives the line being switched off, the two dates today's sender goes by cannot be lost to a
 * settings save, the stop note is never written over a manual send, undated records (E30 F to H);
 * nothing is sent from the preview server (E31); a complaint on a stage still recorded as handed
 * over (E33); completed again within the hour (E35); STOP, "No thanks", then START (E36).
 *
 * From that reviewer's follow-up on the fixes: the daily clean-up with only the do-not-send list in
 * use (E24); a failed follow-up does not hold a start back (E27); a booking reopened, completed
 * again or handed to the sequence during the run, records that cannot be dated, the mark when the
 * sequence is switched on, one read of the three records per run and per manual send, the preview
 * message on a manual send (E30 I to L); a complaint reported at the moment of sending (E33);
 * completed again within the hour with a cooldown of 0 days (E35); STOP, the stop link, then START (E36).
 *
 * Run: npx tsx scripts/check-review-sequence-engine.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { EmailLedger } from "../workers/addresses/src/email-ledger-do";
import { EmailIndex } from "../workers/addresses/src/email-index-do";
import { handleResendEmailEvents, runEmailCentreSweep, sendCentralEmail, type EmailCentreDeps } from "../workers/addresses/src/email-centre";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { unsubscribeMarketingEmail } from "../workers/addresses/src/marketing-store";
import { REVIEW_OPTED_OUT_NOTE, REVIEW_STOPPED_NOTE, handleReviewRequestSendRequest, processDueReviewRequests } from "../workers/addresses/src/review-request-handlers";
import { ReviewSequences } from "../workers/addresses/src/review-sequence-do";
import {
  REVIEW_NOTICE_RETRY_PREFIX,
  REVIEW_OPTOUT_PENDING_PREFIX,
  REVIEW_START_RETRY_PREFIX,
  legacyReviewGuards,
  recordBookingReviewNotice,
  retryQueuedBookingReviewNotices,
  reviewRequestsBlockedForCustomer,
  forgetReviewSettingsMemo,
  handleReviewWhatsAppReply,
  processDueReviewStages,
  recordReviewWhatsAppStatus,
  refreshReviewSequenceStatuses,
  reviewDo,
  runReviewDailyTasks,
  reviewReminderTemplateDefinition,
  reviewSequenceEngineOn,
  saveReviewSequenceSettings,
  startReviewSequenceForJob,
  stopReviewSequence,
  type ReviewSequenceDeps,
  type ReviewSequenceEnv,
} from "../workers/addresses/src/review-sequence";
import { handleReviewSequenceRequest } from "../workers/addresses/src/review-sequence-routes";
import { handleJourneyTransitionRequest } from "../workers/addresses/src/journey-handlers";
import { handleReopenJobRequest } from "../workers/addresses/src/reopen-job-handlers";
import { getTrackingJob, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { allWhatsAppTemplateDefinitions } from "../workers/addresses/src/whatsapp-templates";
import { paidBookingRefKey } from "../shared/paid-booking-record";
import { processWhatsAppWebhook } from "../workers/addresses/src/whatsapp-handlers";
import { defaultReviewSequenceSettings, REVIEW_REMINDER_TEMPLATE, REVIEW_STOP_CONFIRMATION, reviewContactKeys, type ReviewSequenceRecord, type ReviewSequenceSettings } from "../shared/review-sequence";
import { reviewStageSendKey } from "../shared/review-sequence-emails";
import type { TrackingJobRecord } from "../shared/tracking";

// ---------------------------------------------------------------------------
// Clock and fakes
// ---------------------------------------------------------------------------

const clock = { ms: Date.parse("2027-01-11T10:00:00Z") }; // Monday 11 January 2027, 10:00 UK
const now = () => new Date(clock.ms);
const at = (iso: string) => {
  clock.ms = Date.parse(iso);
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

class MemoryKv {
  map = new Map<string, string>();
  async get(key: string, type?: string) {
    const hit = this.map.get(key);
    if (hit === undefined) return null;
    return type === "json" ? JSON.parse(hit) : hit;
  }
  async put(key: string, value: string) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async list(options: { prefix?: string; limit?: number } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(options.prefix ?? "")).sort().slice(0, options.limit ?? 1000).map((name) => ({ name }));
    return { keys, list_complete: true, cacheStatus: null };
  }
}

function fakeState(): DurableObjectState {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const st = {
    storage: {
      async get<T>(k: string | string[]) {
        // A small random pause, so overlapping callers really interleave.
        await new Promise((r) => setTimeout(r, Math.random() * 2));
        if (Array.isArray(k)) return new Map(k.filter((x) => data.has(x)).map((x) => [x, structuredClone(data.get(x))])) as unknown as T;
        const v = data.get(k);
        return v === undefined ? undefined : (structuredClone(v) as T);
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        await new Promise((r) => setTimeout(r, Math.random() * 2));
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
      async list(opts: { prefix?: string; start?: string; startAfter?: string; end?: string; limit?: number; reverse?: boolean } = {}) {
        let keys = [...data.keys()].filter((x) => x.startsWith(opts.prefix ?? "")).sort();
        if (opts.start) keys = keys.filter((x) => x >= opts.start!);
        if (opts.startAfter) keys = keys.filter((x) => x > opts.startAfter!);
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
  return st as unknown as DurableObjectState;
}

function namespace<T extends { fetch(r: Request): Promise<Response> }>(make: () => T) {
  const instances = new Map<string, T>();
  const use = { requests: 0 };
  return {
    use,
    ns: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        if (!instances.has(id)) instances.set(id, make());
        const inst = instances.get(id)!;
        return {
          fetch: async (url: string, init?: RequestInit) => {
            use.requests += 1;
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
class TestSequences extends ReviewSequences {
  protected override now(): Date {
    return now();
  }
}

const OWNER_KEY = "owner-key-for-checks";
const SECRET = "whsec_" + Buffer.from("review-sequence-events").toString("base64");
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

type World = ReturnType<typeof makeWorld>;

function makeWorld(options: { templateApproved?: boolean; liveTypes?: string; whatsApp?: boolean; noticeOnWebsite?: boolean } = {}) {
  forgetReviewSettingsMemo();
  const store = new MemoryKv();
  const index = namespace(() => new TestIndex(fakeState(), {}));
  const ledger = namespace(() => new TestLedger(fakeState(), { EMAIL_INDEX: index.ns }));
  const sequences = namespace(() => new TestSequences(fakeState()));
  const emails: Array<{ key: string; to: string; subject: string; html: string; text: string; bcc?: string[] }> = [];
  const resendIds = new Map<string, string>();
  const whatsapps: Array<{ to: string; body: Record<string, any>; id: string }> = [];
  const state = {
    emailMode: "ok" as "ok" | "throw" | "422",
    waMode: "ok" as "ok" | "http503" | "undeliverable" | "throw",
    templateApproved: options.templateApproved ?? true,
    templateLookups: 0,
    /** What Meta holds for the reminder once it has been submitted (null = never submitted). */
    templateWithMeta: null as string | null,
    submissions: [] as Array<Record<string, any>>,
    submitMode: "ok" as "ok" | "refused",
    bannerOnline: true,
    bannerLookups: 0,
  };
  const resendFetch = (async (_url: string, init: RequestInit) => {
    if (state.emailMode === "throw") throw new Error("socket hang up");
    if (state.emailMode === "422") return new Response('{"name":"validation_error","message":"Invalid to address"}', { status: 422 });
    const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
    const body = JSON.parse(String(init.body)) as { to: string[]; subject: string; html: string; text: string; bcc?: string[] };
    if (!resendIds.has(key)) {
      resendIds.set(key, `re_${resendIds.size + 1}`);
      emails.push({ key, to: body.to[0], subject: body.subject, html: body.html, text: body.text, ...(body.bcc ? { bcc: body.bcc } : {}) });
    }
    return Response.json({ id: resendIds.get(key) });
  }) as unknown as typeof fetch;
  const waFetch = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/whatsapp/review-header.jpg")) {
      state.bannerLookups += 1;
      return state.bannerOnline ? new Response("jpeg", { status: 200, headers: { "Content-Type": "image/jpeg" } }) : new Response("Not found", { status: 404, headers: { "Content-Type": "text/html" } });
    }
    if (url.includes("/configs/templates") && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, any>;
      state.submissions.push(body);
      if (state.submitMode === "refused") return new Response(JSON.stringify({ meta: { success: false, developer_message: "Invalid parameter: call +44 7700 900999" } }), { status: 400 });
      state.templateWithMeta = "submitted";
      return Response.json({ id: "tpl_1", status: "submitted" });
    }
    if (url.includes("/configs/templates")) {
      state.templateLookups += 1;
      const reminder = state.templateApproved ? "APPROVED" : state.templateWithMeta;
      return Response.json({ waba_templates: [{ name: "mat_review_request", status: "APPROVED", language: "en_GB" }, ...(reminder ? [{ name: REVIEW_REMINDER_TEMPLATE, status: reminder, language: "en_GB" }] : [])] });
    }
    if (url.includes("/messages")) {
      if (state.waMode === "throw") throw new Error("connection reset");
      if (state.waMode === "http503") return new Response(JSON.stringify({ error: { message: "Service temporarily unavailable" } }), { status: 503 });
      if (state.waMode === "undeliverable") return new Response(JSON.stringify({ error: { message: "Message undeliverable", code: 131026 } }), { status: 400 });
      const body = JSON.parse(String(init?.body ?? "{}"));
      const id = `wamid.CHECK${whatsapps.length + 1}`;
      whatsapps.push({ to: body.to, body, id });
      return Response.json({ messages: [{ id }] });
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const env = {
    TRACKING_STORE: store as unknown as KVNamespace,
    EMAIL_CENTRE_ENABLED: "1",
    EMAIL_LEDGER: ledger.ns,
    EMAIL_INDEX: index.ns,
    EMAIL_CENTRE_LIVE_TYPES: options.liveTypes ?? "google_review,review_initial,review_reminder,review_final",
    RESEND_API_KEY: "re_check_never_sent",
    RESEND_EMAIL_EVENTS_SECRET: SECRET,
    ...(options.whatsApp === false ? {} : { D360_API_KEY: "dummy-360-key" }),
    REVIEW_SEQUENCES: sequences.ns,
    OWNER_ACCESS_KEY: OWNER_KEY,
    DRIVER_ACCESS_KEY: "driver-key-for-checks",
    OWNER_APPROVAL_WHATSAPP: "07700 900999",
    // The website shows the booking-form line (it needs the owner's approval; off as shipped).
    ...(options.noticeOnWebsite === false ? {} : { REVIEW_NOTICE_SITE_LIVE: "1" }),
  } as unknown as ReviewSequenceEnv & Record<string, unknown>;
  const emailDeps: EmailCentreDeps = {
    fetchImpl: resendFetch,
    now,
    alertOwner: async () => undefined,
    stillRelevant: (e, relevance) => emailStillRelevant(e as never, relevance, now()),
  };
  const deps: ReviewSequenceDeps = { now, fetchImpl: waFetch, emailDeps };
  return { store, env, deps, emailDeps, emails, whatsapps, state, sequences, resendIds };
}

let counter = 0;
function job(over: Partial<TrackingJobRecord> = {}): TrackingJobRecord {
  counter += 1;
  return {
    token: `tok-${counter}`,
    createdAt: new Date(clock.ms - 3 * DAY).toISOString(),
    customerName: "Sarah Example",
    customerEmail: "sarah@example.com",
    customerMobile: "07700 900123",
    pickupLabel: "Belfast International Airport",
    dropoffLabel: "Bangor",
    tripDate: new Date(clock.ms - HOUR).toISOString().slice(0, 10),
    tripTime: "09:00",
    pickupAt: new Date(clock.ms - HOUR).toISOString().slice(0, 16),
    sharingActive: false,
    journeyStatus: "completed",
    journeyCompletedAt: now().toISOString(),
    paymentReference: `PAY-${counter}`,
    ...over,
  } as TrackingJobRecord;
}

async function settings(w: World, over: Partial<ReviewSequenceSettings> = {}): Promise<ReviewSequenceSettings> {
  const d = defaultReviewSequenceSettings();
  const s: ReviewSequenceSettings = {
    ...d,
    engine: "sequence",
    engineSince: "2027-01-01T00:00:00.000Z",
    stages: { 1: d.stages[1], 2: { ...d.stages[2], enabled: true }, 3: { ...d.stages[3], enabled: true } },
    bookingNotice: { enabled: true, since: "2027-01-01T00:00:00.000Z" },
    ...over,
  };
  await saveReviewSequenceSettings(w.store as unknown as KVNamespace, s);
  return s;
}

const publicPost = (w: World, path: string, body: unknown, agent = SAFARI, address?: string) =>
  handleReviewSequenceRequest(
    new Request(`https://worker.example${path}`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": agent, ...(address ? { "CF-Connecting-IP": address } : {}) }, body: JSON.stringify(body) }),
    w.env,
    null,
    w.deps,
  );
const ownerRaw = (w: World, path: string, body?: unknown) =>
  handleReviewSequenceRequest(
    new Request(`https://worker.example/owner/review-sequence${path}`, { method: body === undefined ? "GET" : "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    w.env,
    null,
    w.deps,
  );
/**
 * The owner's screen. A settings save goes the way the screen sends it: with the version it loaded
 * (a save without one is refused, see E13). `masterEnabled` in a body is the screen's own switch,
 * which saves at once through its own action.
 */
async function owner(w: World, path: string, body?: unknown) {
  if (path !== "/settings" || !body || typeof body !== "object" || "version" in body) return ownerRaw(w, path, body);
  const { masterEnabled, ...rest } = body as Record<string, unknown>;
  let view = (await (await ownerRaw(w, ""))!.json()) as Record<string, any>;
  if (typeof masterEnabled === "boolean" && masterEnabled !== view.masterEnabled) {
    await ownerRaw(w, "/master", { enabled: masterEnabled });
    view = (await (await ownerRaw(w, ""))!.json()) as Record<string, any>;
  }
  return ownerRaw(w, "/settings", { version: view.version, ...rest });
}

/** The customer is shown the booking-form line (and does not say no thanks). */
const showNotice = (w: World, email = "sarah@example.com", mobile = "07700 900123") => publicPost(w, "/review/notice", { email, mobile });

async function complete(w: World, j: TrackingJobRecord) {
  const saved = { ...j, reviewSequenceAt: j.journeyCompletedAt };
  await saveTrackingJob(w.store as unknown as KVNamespace, saved);
  return startReviewSequenceForJob(w.env, saved, w.deps);
}

const tick = (w: World) => processDueReviewStages(w.env, now(), w.deps);
const seqOf = async (w: World, id: string) => (await reviewDo<{ seq: ReviewSequenceRecord | null; noStart: { reason: string } | null }>(w.env, "get", { id }));
const tokenIn = (html: string) => html.match(/\/review\/\?t=([A-Za-z0-9_-]+)/)?.[1] ?? "";
const statuses = (seq: ReviewSequenceRecord) => [seq.stages[1].status, seq.stages[2].status, seq.stages[3].status];

function signedEvent(type: string, emailId: string) {
  const body = JSON.stringify({ type, created_at: now().toISOString(), data: { email_id: emailId, tags: { source: "email_centre" } } });
  const id = `evt_${Math.random().toString(36).slice(2)}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(SECRET.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://worker.example/email/resend-events", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` }, body });
}

/** The saved review settings record as it is in storage (null = nothing has ever been saved). */
class MemoryKvReader {
  constructor(private readonly w: World) {}
  get() {
    return this.w.store.get("review:sequence:settings", "json");
  }
}

let passed = 0;
async function ok(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`OK  ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

// ---------------------------------------------------------------------------

async function main() {
  await ok("E1 single journey: three stages, one channel each, at the right times", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    await showNotice(w);
    at("2027-01-11T12:05:00Z");
    const j = job();
    assert.deepEqual(await complete(w, j), { started: true });
    const { seq } = await seqOf(w, j.paymentReference!);
    assert.ok(seq);
    assert.deepEqual([seq!.stages[1].dueAt, seq!.stages[2].dueAt, seq!.stages[3].dueAt], ["2027-01-11T14:05:00.000Z", "2027-01-14T12:05:00.000Z", "2027-01-18T12:05:00.000Z"]);
    assert.equal(seq!.noticeShown, true);

    at("2027-01-11T14:00:00Z");
    assert.equal((await tick(w)).checked, 0, "not due yet");
    at("2027-01-11T14:05:30Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 1);
    assert.equal(w.whatsapps.length, 0, "stage 1 is email only: never both channels");
    const first = w.emails[0];
    assert.equal(first.to, "sarah@example.com");
    assert.equal(first.subject, "Thank you for travelling with My Airport Taxi NI 💚");
    assert.ok(first.html.includes("Hi Sarah,"));
    for (const line of [
      "Hi Sarah,",
      "Thank you for choosing My Airport Taxi NI. We hope you enjoyed your journey and everything went smoothly.",
      "As a small local business, your feedback means a great deal to us and helps other customers book with confidence.",
      "If you have a spare minute, we’d really appreciate an honest Google review.",
      "Thank you again for supporting a local business.",
    ]) {
      assert.ok(first.text.includes(line), `the owner's wording: ${line}`);
    }
    assert.ok(!/colin|brian|rice/i.test(first.text + first.html.replace(/<[^>]+>/g, " ")), "the owner's own name is not in the email");
    assert.ok(first.html.includes("Leave a Google Review"));
    assert.ok(first.html.includes("already left a review"));
    assert.ok(first.html.includes("Stop review reminders"));
    assert.ok(!/[⭐★]/u.test(first.html + first.subject), "no stars anywhere");
    assert.ok(!first.bcc, "no hidden owner copy");
    const token = tokenIn(first.html);
    assert.ok(token.length >= 20, "a random token");
    // Nothing about the customer or the booking is in any link.
    const links = [...first.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    for (const link of links) {
      assert.ok(!/sarah|example\.com\/|7700|PAY-|tok-/i.test(link.replace("https://www.myairporttaxini.co.uk", "")), `no customer details in ${link}`);
    }
    assert.ok(!first.html.includes("g.page"), "the Google link itself is not in the email: the tracked page leads there");
    assert.equal((await tick(w)).checked, 0, "a second run sends nothing");

    at("2027-01-14T12:06:00Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 1, "stage 2 is WhatsApp only");
    assert.equal(w.whatsapps.length, 1);
    const wa = w.whatsapps[0];
    assert.equal(wa.to, "447700900123");
    assert.equal(wa.body.template.name, REVIEW_REMINDER_TEMPLATE);
    const comps = wa.body.template.components as Array<Record<string, any>>;
    assert.equal(comps.find((c) => c.type === "body")!.parameters[0].text, "Sarah");
    const buttonToken = comps.find((c) => c.type === "button")!.parameters[0].text;
    assert.ok(buttonToken.length >= 20 && buttonToken !== token, "its own token");
    assert.equal(comps.find((c) => c.type === "header")!.parameters[0].type, "image");

    at("2027-01-18T12:06:00Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 2);
    const last = w.emails[1];
    assert.equal(last.subject, "A little favour from My Airport Taxi NI");
    assert.ok(last.html.includes("This will be our final reminder."));
    for (const line of [
      "Just a final little reminder from us.",
      "If you haven’t already had the opportunity, we’d really appreciate your feedback about your recent journey.",
      "Your review helps us improve our service and supports a small, independent Northern Ireland business.",
      "If you’ve already left a review, thank you so much. We really appreciate your support.",
    ]) {
      assert.ok(last.text.includes(line), `the owner's wording: ${line}`);
    }
    const done = (await seqOf(w, j.paymentReference!)).seq!;
    assert.deepEqual(statuses(done), ["sent", "sent", "sent"]);
    assert.deepEqual([done.status, done.endReason], ["ended", "finished"]);
    at("2027-01-25T12:00:00Z");
    assert.equal((await tick(w)).checked, 0);
    assert.equal(w.emails.length + w.whatsapps.length, 3, "three messages at most");
  });

  await ok("E2 return journey: one sequence, after the final journey", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    await showNotice(w);
    at("2027-01-11T10:00:00Z");
    const out = job({ token: "ret-out", pairedToken: "ret-back", journeyLeg: "outbound", paymentReference: "PAY-RET" });
    const back = job({ token: "ret-back", pairedToken: "ret-out", journeyLeg: "return", paymentReference: "PAY-RET", journeyStatus: "idle", journeyCompletedAt: undefined });
    await saveTrackingJob(w.store as unknown as KVNamespace, back);
    assert.deepEqual(await complete(w, out), { started: false, reason: "not_final_journey" });
    const mid = await seqOf(w, "PAY-RET");
    assert.equal(mid.seq, null);
    assert.equal(mid.noStart?.reason, "not_final_journey", "the wait is on record, so a booking whose final journey never happens is not silent");
    at("2027-01-12T15:00:00Z");
    assert.equal((await tick(w)).checked, 0, "nothing after the outbound leg");
    at("2027-01-16T11:00:00Z");
    assert.deepEqual(await complete(w, { ...back, journeyStatus: "completed", journeyCompletedAt: now().toISOString(), pickupAt: "2027-01-16T10:00" }), { started: true });
    const { seq, noStart: cleared } = await seqOf(w, "PAY-RET");
    assert.equal(seq!.completedAt, "2027-01-16T11:00:00.000Z", "timed from the final journey");
    assert.equal(cleared, null, "the wait is cleared once the final journey starts the sequence");
    const waiting = (await (await owner(w, "/report?days=30"))!.json()) as Record<string, any>;
    assert.ok(!waiting.report.notStarted.some((n: { reason: string }) => n.reason === "not_final_journey"), "and is no longer counted");
    at("2027-01-16T13:01:00Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 1, "one request for the whole booking");
    // The other way round: the return leg was cancelled, so the outbound journey is the final one.
    const w2 = makeWorld();
    await settings(w2);
    const out2 = job({ token: "c-out", pairedToken: "c-back", journeyLeg: "outbound", paymentReference: "PAY-C" });
    await saveTrackingJob(w2.store as unknown as KVNamespace, job({ token: "c-back", pairedToken: "c-out", journeyLeg: "return", paymentReference: "PAY-C", journeyStatus: "completed", refundedAt: now().toISOString() }));
    assert.deepEqual(await complete(w2, out2), { started: true });
    // The outbound leg was never marked Completed (left "on the way"). The return leg is the later
    // of the two, so it is the final journey whatever the first one's status says.
    const w3 = makeWorld();
    await settings(w3);
    at("2027-02-01T10:00:00Z");
    const stuck = job({ token: "s-out", pairedToken: "s-back", journeyLeg: "outbound", paymentReference: "PAY-STUCK", journeyStatus: "en_route", journeyCompletedAt: undefined, pickupAt: "2027-02-01T09:00" });
    await saveTrackingJob(w3.store as unknown as KVNamespace, stuck);
    at("2027-02-05T16:00:00Z");
    const later = job({ token: "s-back", pairedToken: "s-out", journeyLeg: "return", paymentReference: "PAY-STUCK", pickupAt: "2027-02-05T15:00" });
    assert.deepEqual(await complete(w3, later), { started: true }, "the later leg starts the sequence");
    // The outbound leg is then marked Completed days late: no second sequence, and no misleading "not started" entry.
    at("2027-02-06T10:00:00Z");
    assert.equal((await complete(w3, { ...stuck, journeyStatus: "completed", journeyCompletedAt: now().toISOString() })).started, false);
    const stuckSeq = await seqOf(w3, "PAY-STUCK");
    assert.equal(stuckSeq.seq!.completedAt, "2027-02-05T16:00:00.000Z");
    assert.equal(stuckSeq.noStart, null);
    // Legs marked Completed in the wrong order (the later one first): the earlier one changes nothing.
    at("2027-02-10T12:00:00Z");
    const early = job({ token: "o-out", pairedToken: "o-back", journeyLeg: "outbound", paymentReference: "PAY-ORDER", journeyStatus: "idle", journeyCompletedAt: undefined, pickupAt: "2027-02-08T09:00", customerEmail: "order@example.com", customerMobile: "07700 900444" });
    await saveTrackingJob(w3.store as unknown as KVNamespace, early);
    assert.deepEqual(await complete(w3, job({ token: "o-back", pairedToken: "o-out", journeyLeg: "return", paymentReference: "PAY-ORDER", pickupAt: "2027-02-10T11:00", customerEmail: "order@example.com", customerMobile: "07700 900444" })), { started: true });
    // A return leg that never takes place: the booking stays on record as waiting, visible in the report.
    at("2027-03-01T10:00:00Z");
    const lonely = job({ token: "l-out", pairedToken: "l-back", journeyLeg: "outbound", paymentReference: "PAY-LONELY", pickupAt: "2027-03-01T09:00", customerEmail: "lonely@example.com", customerMobile: "07700 900445" });
    await saveTrackingJob(w3.store as unknown as KVNamespace, job({ token: "l-back", pairedToken: "l-out", journeyLeg: "return", paymentReference: "PAY-LONELY", journeyStatus: "idle", journeyCompletedAt: undefined, pickupAt: "2027-03-09T09:00", customerEmail: "lonely@example.com", customerMobile: "07700 900445" }));
    assert.deepEqual(await complete(w3, lonely), { started: false, reason: "not_final_journey" });
    at("2027-03-20T10:00:00Z");
    const lonelyReport = (await (await owner(w3, "/report?days=30"))!.json()) as Record<string, any>;
    assert.deepEqual(lonelyReport.report.notStarted.find((n: { reason: string }) => n.reason === "not_final_journey")?.count, 1);
    // Golf and event bookings keep their last-journey rule.
    assert.deepEqual(await complete(w2, job({ golfJourney: { masterPaymentReference: "PAY-GOLF", number: 1, of: 3 }, customerEmail: "golf@example.com", customerMobile: "07700 900555" })), { started: false, reason: "not_final_journey" });
    const golf = await complete(w2, job({ golfJourney: { masterPaymentReference: "PAY-GOLF", number: 3, of: 3 }, customerEmail: "golf@example.com", customerMobile: "07700 900555" }));
    assert.deepEqual(golf, { started: true });
    assert.ok((await seqOf(w2, "PAY-GOLF")).seq, "keyed to the booking");
  });

  await ok("E3 several journeys on one booking: one sequence", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    const a = job({ token: "veh-1", paymentReference: "PAY-GROUP" });
    const b = job({ token: "veh-2", paymentReference: "PAY-GROUP" });
    const results = await Promise.all([complete(w, a), complete(w, b)]);
    assert.deepEqual(results.map((r) => r.started).sort(), [false, true], "exactly one starts, even when both complete together");
    assert.equal(results.find((r) => !r.started)!.reason, "duplicate");
    at("2027-01-11T12:01:00Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 1);
    // Entered as two separate bookings for the same customer: the cooldown stops the second.
    assert.deepEqual(await complete(w, job({ paymentReference: "PAY-GROUP-2" })), { started: false, reason: "cooldown" });
  });

  await ok("E4 repeat customers: 90-day cooldown, matched by normalised email or phone", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    assert.deepEqual(await complete(w, job()), { started: true });
    at("2027-02-20T10:00:00Z");
    assert.deepEqual(await complete(w, job({ customerEmail: " SARAH@Example.COM ", customerMobile: "" })), { started: false, reason: "cooldown" }, "same email, different capitals");
    assert.deepEqual(await complete(w, job({ customerEmail: "other@example.com", customerMobile: "+44 (0)7700 900123" })), { started: false, reason: "cooldown" }, "same mobile, different format");
    const refused = await seqOf(w, `PAY-${counter}`);
    assert.equal(refused.noStart?.reason, "cooldown", "kept for the report");
    assert.deepEqual(await complete(w, job({ customerEmail: "someone.else@example.com", customerMobile: "07700 900777" })), { started: true }, "a different customer is unaffected");
    at("2027-04-12T10:00:00Z"); // 91 days after the first
    assert.deepEqual(await complete(w, job()), { started: true }, "again after the cooldown");
    // The cooldown is a setting: 0 switches it off.
    const w2 = makeWorld();
    await settings(w2, { cooldownDays: 0 });
    assert.deepEqual(await complete(w2, job()), { started: true });
    assert.deepEqual(await complete(w2, job()), { started: true });
  });

  await ok("E5 customer without WhatsApp: the reminder goes by email, once", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    await showNotice(w, "sarah@example.com", "");
    at("2027-01-11T10:00:00Z");
    const j = job({ customerMobile: "" });
    assert.deepEqual(await complete(w, j), { started: true });
    at("2027-01-11T12:01:00Z");
    await tick(w);
    at("2027-01-14T10:01:00Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.whatsapps.length, 0);
    assert.equal(w.emails.length, 2);
    assert.equal(w.emails[1].subject, "Thank you again from My Airport Taxi NI");
    const { seq } = await seqOf(w, j.paymentReference!);
    assert.deepEqual([seq!.stages[2].status, seq!.stages[2].sentVia, seq!.stages[2].fallbackReason], ["sent", "email", "no_mobile"]);
    assert.equal(w.state.templateLookups > 0, true, "the template was looked up for the WhatsApp stage");
    // Template not approved yet (the state before the owner submits it): same fallback.
    const w2 = makeWorld({ templateApproved: false });
    await settings(w2);
    at("2027-02-01T09:00:00Z");
    await showNotice(w2);
    at("2027-02-01T10:00:00Z");
    const j2 = job();
    await complete(w2, j2);
    at("2027-02-01T12:01:00Z");
    await tick(w2);
    at("2027-02-04T10:01:00Z");
    await tick(w2);
    assert.equal(w2.whatsapps.length, 0, "an unapproved template is never sent");
    assert.equal((await seqOf(w2, j2.paymentReference!)).seq!.stages[2].fallbackReason, "template_not_approved");
    // Fallback switched off: the stage is skipped, the final reminder still goes.
    const w3 = makeWorld({ templateApproved: false });
    await settings(w3, { whatsappEmailFallback: false });
    at("2027-03-01T09:00:00Z");
    await showNotice(w3);
    at("2027-03-01T10:00:00Z");
    const j3 = job();
    await complete(w3, j3);
    at("2027-03-01T12:01:00Z");
    await tick(w3);
    at("2027-03-04T10:01:00Z");
    assert.equal((await tick(w3)).skipped, 1);
    at("2027-03-08T10:01:00Z");
    await tick(w3);
    assert.deepEqual(statuses((await seqOf(w3, j3.paymentReference!)).seq!), ["sent", "skipped", "sent"]);
    assert.equal(w3.emails.length, 2);
  });

  await ok("E6 missing permissions", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    // Never shown the booking-form line: the first request only, as today. No reminders.
    const j = job();
    assert.deepEqual(await complete(w, j), { started: true });
    const { seq } = await seqOf(w, j.paymentReference!);
    assert.deepEqual(statuses(seq!), ["scheduled", "off", "off"]);
    assert.equal(seq!.stages[2].skipReason, "no_notice");
    at("2027-01-11T12:01:00Z");
    await tick(w);
    const after = (await seqOf(w, j.paymentReference!)).seq!;
    assert.deepEqual([after.status, after.endReason], ["ended", "finished"]);
    at("2027-01-20T12:00:00Z");
    await tick(w);
    assert.equal(w.emails.length, 1);
    assert.equal(w.whatsapps.length, 0);
    // Unsubscribed from marketing email: nothing at all.
    await unsubscribeMarketingEmail(w.store as unknown as KVNamespace, "nomail@example.com");
    assert.deepEqual(await complete(w, job({ customerEmail: "nomail@example.com", customerMobile: "07700 900444" })), { started: false, reason: "opted_out" });
    // Sent STOP on WhatsApp at some point: nothing at all.
    await w.store.put("whatsapp:optout:447700900333", now().toISOString());
    assert.deepEqual(await complete(w, job({ customerEmail: "stopper@example.com", customerMobile: "07700 900333" })), { started: false, reason: "opted_out" });
    // No usable email or mobile.
    assert.deepEqual(await complete(w, job({ customerEmail: "", customerMobile: "" })), { started: false, reason: "no_contact" });
    // Mobile only, and the first request is an email: no permitted way to send it.
    assert.deepEqual(await complete(w, job({ customerEmail: "", customerMobile: "07700 900222" })), { started: false, reason: "no_channel" });
    assert.equal(w.emails.length, 1);
  });

  await ok("E7 review link taps cancel what remains; scanner-like hits do not", async () => {
    const run = async (clickAfterStage: 1 | 2 | 3) => {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      if (clickAfterStage >= 2) {
        at("2027-01-14T10:00:30Z");
        await tick(w);
      }
      if (clickAfterStage === 3) {
        at("2027-01-18T10:00:30Z");
        await tick(w);
      }
      return { w, j };
    };
    {
      const { w, j } = await run(1);
      const token = tokenIn(w.emails[0].html);
      // A security scanner opens the link three seconds after sending: saved apart, nothing stops.
      at("2027-01-11T12:00:33Z");
      let res = await publicPost(w, "/review/hit", { t: token });
      assert.equal(((await res.json()) as { url: string }).url, "https://g.page/r/CbzkRdTv-0hNEBM/review");
      let seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.equal(seq.click, undefined);
      assert.equal(seq.suspectedHits?.length, 1);
      assert.equal(seq.status, "active");
      // A scanner's browser, later: still not a click.
      at("2027-01-11T12:30:00Z");
      await publicPost(w, "/review/hit", { t: token }, "Mozilla/5.0 (compatible; Barracuda Sentinel)");
      seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.equal(seq.status, "active");
      assert.equal(seq.suspectedHits?.length, 2);
      // The customer taps.
      at("2027-01-11T18:00:00Z");
      res = await publicPost(w, "/review/hit", { t: token });
      assert.equal(((await res.json()) as { url: string }).url, "https://g.page/r/CbzkRdTv-0hNEBM/review", "only ever the saved Google link");
      seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.click?.stage, seq.click?.via], [1, "email"]);
      assert.deepEqual([seq.status, seq.endReason], ["ended", "clicked"]);
      assert.deepEqual(statuses(seq), ["sent", "cancelled", "cancelled"]);
      // A second tap is not a second click.
      await publicPost(w, "/review/hit", { t: token });
      at("2027-01-20T12:00:00Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 0);
      assert.equal(w.emails.length, 1, "nothing after the click");
    }
    {
      const { w, j } = await run(2);
      const token = (w.whatsapps[0].body.template.components as Array<Record<string, any>>).find((c) => c.type === "button")!.parameters[0].text;
      at("2027-01-14T10:00:33Z"); // a WhatsApp tap seconds after it arrives is genuine
      await publicPost(w, "/review/hit", { t: token });
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.click?.stage, seq.click?.via, seq.endReason], [2, "whatsapp", "clicked"]);
      assert.deepEqual(statuses(seq), ["sent", "sent", "cancelled"]);
      at("2027-01-18T12:00:00Z");
      await tick(w);
      assert.equal(w.emails.length, 1, "no final email after the click");
    }
    {
      const { w, j } = await run(3);
      at("2027-01-19T09:00:00Z");
      await publicPost(w, "/review/hit", { t: tokenIn(w.emails[1].html) });
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.click?.stage, seq.endReason], [3, "finished"], "recorded; there was nothing left to cancel");
    }
  });

  await ok("E8 opt-outs end the sequence on both channels", async () => {
    // Email "Stop review reminders": a page, then a confirm. Only the confirm changes anything.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.ok(w.emails[0].html.includes("&amp;a=stop") || w.emails[0].html.includes("&a=stop"));
      const token = tokenIn(w.emails[0].html);
      at("2027-01-12T09:00:00Z");
      const res = await publicPost(w, "/review/hit", { t: token, a: "stop" });
      assert.deepEqual(await res.json(), { ok: true });
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason, seq.optOut?.source], ["ended", "opted_out", "email_link"]);
      assert.deepEqual(statuses(seq), ["sent", "cancelled", "cancelled"]);
      at("2027-01-20T12:00:00Z");
      await tick(w);
      assert.equal(w.emails.length + w.whatsapps.length, 1);
      // Their next booking, long after any cooldown: still nothing.
      at("2027-09-01T10:00:00Z");
      assert.deepEqual(await complete(w, job()), { started: false, reason: "opted_out" });
    }
    // "I've already left a review".
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-12T09:00:00Z");
      await publicPost(w, "/review/hit", { t: tokenIn(w.emails[0].html), a: "reviewed" });
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason], ["ended", "already_reviewed"]);
      assert.equal(seq.click, undefined, "saying so is not a click");
      at("2027-09-01T10:00:00Z");
      assert.deepEqual(await complete(w, job()), { started: false, reason: "already_reviewed" }, "not asked again");
    }
    // WhatsApp STOP: marked, cancelled, one short confirmation.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 1);
      at("2027-01-14T10:12:00Z");
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "Thanks, lovely journey", w.deps), false, "an ordinary reply is left to the assistant");
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "STOP", w.deps), true, "the confirmation was sent here");
      assert.equal(w.whatsapps.length, 2);
      assert.equal(w.whatsapps[1].body.text.body, REVIEW_STOP_CONFIRMATION);
      assert.equal(w.whatsapps[1].body.type, "text", "a free reply inside their own window, not a template");
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason], ["ended", "opted_out"]);
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "stop", w.deps), false, "no second confirmation");
      assert.equal(w.whatsapps.length, 2);
      at("2027-01-18T12:00:00Z");
      await tick(w);
      assert.equal(w.emails.length, 1, "the final email is cancelled too");
    }
    // A clear "done" after the reminder marks them as reviewed; the assistant still answers as usual.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "Done!", w.deps), false);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "already_reviewed");
      assert.equal(w.whatsapps.length, 1, "no extra message");
    }
    // A bare "done" means a review only when it answers a WhatsApp reminder from the last three days.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      const reviewedAt = async () => (await reviewDo<{ reviewedAt: string | null }>(w.env, "contacts", { keys: (await seqOf(w, j.paymentReference!)).seq!.contactKeys })).reviewedAt;
      // Only the email has gone so far: "done" on WhatsApp is about something else (a booking chat).
      at("2027-01-12T15:00:00Z");
      await handleReviewWhatsAppReply(w.env, "447700900123", "Done", w.deps);
      assert.equal(await reviewedAt(), null);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.status, "active");
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 1);
      // Four days after the reminder, a bare "done" is no longer read as an answer to it.
      at("2027-01-18T10:00:00Z");
      await handleReviewWhatsAppReply(w.env, "447700900123", "done", w.deps);
      assert.equal(await reviewedAt(), null);
      // Naming a review is clear at any point in the month after a review message.
      at("2027-01-25T10:00:00Z");
      await handleReviewWhatsAppReply(w.env, "447700900123", "I’ve left a review", w.deps);
      assert.ok(await reviewedAt());
      // Nobody who was never sent a review message is marked by saying so.
      await handleReviewWhatsAppReply(w.env, "447700900999", "I left a review", w.deps);
      assert.equal((await reviewDo<{ reviewedAt: string | null }>(w.env, "contacts", { keys: await reviewContactKeys("", "447700900999") })).reviewedAt, null);
    }
    // A STOP that arrives too late to answer (a replayed delivery) is still recorded, with no reply.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "STOP", { ...w.deps, canReply: false }), false);
      assert.equal(w.whatsapps.length, 1, "no confirmation");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "opted_out");
    }
    // Unsubscribes from marketing email between stages: the next stage stops.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      await unsubscribeMarketingEmail(w.store as unknown as KVNamespace, "sarah@example.com");
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).stopped, 1);
      assert.equal(w.whatsapps.length, 0);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "opted_out");
    }
    // "No thanks" on the booking form: no sequence at all.
    {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await publicPost(w, "/review/notice", { email: "Sarah@Example.com", mobile: "07700900123", noThanks: true });
      at("2027-01-11T10:00:00Z");
      assert.deepEqual(await complete(w, job()), { started: false, reason: "opted_out" });
      // With the line switched off the route records nothing.
      const w2 = makeWorld();
      await settings(w2, { bookingNotice: { enabled: false, since: null } });
      const res = await publicPost(w2, "/review/notice", { email: "x@example.com", mobile: "", noThanks: true });
      assert.deepEqual(await res.json(), { ok: true, recorded: false });
      assert.equal(w2.sequences.use.requests, 0);
    }
  });

  await ok("E9 cancelled, refunded and reopened bookings", async () => {
    const start = async () => {
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      return { w, j };
    };
    {
      // Refunded after the journey (the journey record is marked refunded).
      const { w, j } = await start();
      await saveTrackingJob(w.store as unknown as KVNamespace, { ...j, refundedAt: "2027-01-12T10:00:00.000Z" });
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).stopped, 1);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.endReason, ...statuses(seq)], ["booking_refunded", "sent", "cancelled", "cancelled"]);
      assert.equal(w.whatsapps.length, 0);
    }
    {
      // Booking cancelled on the paid record.
      const { w, j } = await start();
      await w.store.put(paidBookingRefKey(j.paymentReference!), JSON.stringify({ paymentReference: j.paymentReference, status: "cancelled", operationalStatus: "cancelled", cancelledAt: "2027-01-12T10:00:00.000Z", customerEmail: "sarah@example.com", customerName: "Sarah Example" }));
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "booking_cancelled");
      assert.equal(w.whatsapps.length, 0);
    }
    {
      // A partial refund does not stop it.
      const { w, j } = await start();
      await w.store.put(paidBookingRefKey(j.paymentReference!), JSON.stringify({ paymentReference: j.paymentReference, status: "partially_refunded", paymentStatus: "partially_refunded", customerEmail: "sarah@example.com", customerName: "Sarah Example" }));
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.whatsapps.length, 1);
    }
    {
      // Fully refunded on the paid record.
      const { w, j } = await start();
      await w.store.put(paidBookingRefKey(j.paymentReference!), JSON.stringify({ paymentReference: j.paymentReference, status: "refunded_active", paymentStatus: "fully_refunded", customerEmail: "sarah@example.com", customerName: "Sarah Example" }));
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "booking_refunded");
    }
    {
      // Reopened after the first request went: stopped at once, and not restarted by a second completion.
      const { w, j } = await start();
      assert.equal(await stopReviewSequence(w.env, { journeyToken: j.token }, "journey_reopened"), true);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.endReason, ...statuses(seq)], ["journey_reopened", "sent", "cancelled", "cancelled"]);
      at("2027-01-12T10:00:00Z");
      assert.deepEqual(await complete(w, { ...j, journeyCompletedAt: now().toISOString() }), { started: false, reason: "cooldown" }, "they were asked yesterday");
      at("2027-01-20T12:00:00Z");
      await tick(w);
      assert.equal(w.emails.length + w.whatsapps.length, 1, "nothing more for that booking");
      // Even without the reopen call, the last check before a send sees the journey is no longer completed.
      const again = await start();
      await saveTrackingJob(again.w.store as unknown as KVNamespace, { ...again.j, journeyStatus: "en_route", journeyCompletedAt: undefined });
      at("2027-01-14T10:00:30Z");
      await tick(again.w);
      assert.equal((await seqOf(again.w, again.j.paymentReference!)).seq!.endReason, "journey_reopened");
    }
    {
      // Completed by mistake and reopened before anything was sent: a later completion starts afresh.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      await stopReviewSequence(w.env, { journeyToken: j.token }, "journey_reopened");
      at("2027-01-11T11:30:00Z");
      assert.deepEqual(await complete(w, { ...j, journeyCompletedAt: now().toISOString() }), { started: true });
      at("2027-01-11T13:30:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.emails.length, 1);
    }
  });

  await ok("E10 two scheduled runs at the same moment send each stage once", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    for (let i = 0; i < 6; i += 1) await showNotice(w, `c${i}@example.com`, `0770090${1000 + i}`);
    at("2027-01-11T10:00:00Z");
    for (let i = 0; i < 6; i += 1) await complete(w, job({ customerEmail: `c${i}@example.com`, customerMobile: `0770090${1000 + i}` }));
    at("2027-01-11T12:00:30Z");
    const runs = await Promise.all([tick(w), tick(w), tick(w)]);
    assert.equal(runs.reduce((t, r) => t + r.sent, 0), 6);
    assert.equal(w.emails.length, 6, "one email each");
    assert.equal(new Set(w.emails.map((e) => e.to)).size, 6);
    at("2027-01-14T10:00:30Z");
    await Promise.all([tick(w), tick(w), tick(w), tick(w)]);
    assert.equal(w.whatsapps.length, 6, "one WhatsApp each");
    assert.equal(new Set(w.whatsapps.map((m) => m.to)).size, 6);
    at("2027-01-18T10:00:30Z");
    await Promise.all([tick(w), tick(w)]);
    assert.equal(w.emails.length, 12);
  });

  await ok("E11 outages: safe retries, no late sends, no two messages together", async () => {
    {
      // WhatsApp is down for half an hour: retried, and the customer gets exactly one message.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      w.state.waMode = "http503";
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).deferred, 1);
      at("2027-01-14T10:05:30Z");
      assert.equal((await tick(w)).checked, 0, "not hammered: it waits before trying again");
      w.state.waMode = "ok";
      at("2027-01-14T10:31:00Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.whatsapps.length, 1);
      assert.equal(w.emails.length, 1, "no fallback email for a temporary problem");
    }
    {
      // WhatsApp does not answer at all (the connection drops): it may or may not have taken the
      // message, so it is never sent again. Two days on it is marked failed; the final email still goes.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      w.state.waMode = "throw";
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).failed, 1);
      w.state.waMode = "ok";
      for (const t of ["2027-01-14T10:05:30Z", "2027-01-14T10:35:30Z", "2027-01-15T10:00:30Z"]) {
        at(t);
        assert.equal((await tick(w)).checked, 0);
      }
      assert.equal(w.whatsapps.length, 0, "not sent again");
      assert.equal(w.emails.length, 1, "and no email in its place while the outcome is unknown");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].status, "claimed");
      at("2027-01-16T11:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].status, "failed");
      at("2027-01-18T10:00:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.deepEqual(statuses((await seqOf(w, j.paymentReference!)).seq!), ["sent", "failed", "sent"]);
      assert.equal(w.emails.length, 2);
    }
    {
      // The email service does not answer: outcome unknown, so it is never sent again automatically.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      w.state.emailMode = "throw";
      at("2027-01-11T12:00:30Z");
      await tick(w);
      w.state.emailMode = "ok";
      at("2027-01-11T12:05:30Z");
      assert.equal((await tick(w)).checked, 0, "claimed stages are not picked up again");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].status, "claimed");
      assert.equal(w.emails.length, 0);
    }
    {
      // A long outage: the first request is more than 24 hours late, so it is skipped, never sent late.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-12T13:00:00Z");
      assert.equal((await tick(w)).skipped, 1);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[1].status, seq.stages[1].skipReason, seq.endReason], ["skipped", "overdue", "no_channel"]);
      assert.equal(w.emails.length, 0);
    }
    {
      // Reminders close together, and an outage that ends just before the second is due: the first
      // goes late, and the second waits a full day. Never two messages together.
      const w = makeWorld();
      const d = defaultReviewSequenceSettings();
      await settings(w, { stages: { 1: d.stages[1], 2: { enabled: true, channel: "whatsapp", delayHours: 144 }, 3: { enabled: true, channel: "email", delayHours: 168 } } });
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      // Stage 2 was due Sun 17th 10:00; the job only runs again on Mon 18th at 09:30 (23.5 hours late).
      at("2027-01-18T09:30:00Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.whatsapps.length, 1);
      // Stage 3 is due at 10:00 the same morning.
      at("2027-01-18T10:00:30Z");
      const r = await tick(w);
      assert.deepEqual([r.sent, r.deferred], [0, 1]);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[3].dueAt, "2027-01-19T09:30:00.000Z", "24 hours after the WhatsApp");
      at("2027-01-19T09:30:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.emails.length, 2);
    }
    {
      // The same, but the outage lasts past 24 hours: the overdue reminder is skipped, the next one goes.
      const w = makeWorld();
      const d = defaultReviewSequenceSettings();
      await settings(w, { stages: { 1: d.stages[1], 2: { enabled: true, channel: "whatsapp", delayHours: 144 }, 3: { enabled: true, channel: "email", delayHours: 168 } } });
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-18T10:15:00Z");
      const r1 = await tick(w);
      assert.deepEqual([r1.sent, r1.skipped], [0, 1], "one stage per customer per run");
      at("2027-01-18T10:20:00Z");
      assert.equal((await tick(w)).sent, 1);
      assert.deepEqual(statuses((await seqOf(w, j.paymentReference!)).seq!), ["sent", "skipped", "sent"]);
      assert.equal(w.whatsapps.length, 0);
    }
  });

  await ok("E12 failed delivery", async () => {
    {
      // A hard bounce on the first email: email is retired for that customer and the sequence ends.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      const emailId = w.resendIds.get(w.emails[0].key)!;
      const res = await handleResendEmailEvents(signedEvent("email.bounced", emailId), w.env, w.emailDeps);
      assert.equal(res.status, 200);
      at("2027-01-11T12:30:00Z");
      assert.equal((await refreshReviewSequenceStatuses(w.env, w.deps)).updated, 1);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[1].delivery, seq.endReason], ["bounced", "no_channel"]);
      assert.deepEqual(statuses(seq), ["sent", "cancelled", "cancelled"]);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 0, "no reminder for a request that never arrived");
      // Their next booking after the cooldown: email is not tried again.
      at("2027-06-01T10:00:00Z");
      assert.deepEqual(await complete(w, job()), { started: false, reason: "no_channel" });
    }
    {
      // Delivered is recorded too.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      await handleResendEmailEvents(signedEvent("email.delivered", w.resendIds.get(w.emails[0].key)!), w.env, w.emailDeps);
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].delivery, "delivered");
    }
    {
      // WhatsApp refuses at once (not on WhatsApp): that stage goes by email instead, and WhatsApp is retired.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      w.state.waMode = "undeliverable";
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.whatsapps.length, 0);
      assert.equal(w.emails.length, 2);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].sentVia, seq.stages[2].fallbackReason], ["email", "whatsapp_failed"]);
      const facts = await reviewDo<{ whatsappFailedAt: string | null }>(w.env, "contacts", { keys: seq.contactKeys });
      assert.ok(facts.whatsappFailedAt, "WhatsApp is not used for this customer again");
    }
    {
      // WhatsApp accepts it, then reports it could not be delivered: the same fallback, once.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      const sent = w.whatsapps[0];
      at("2027-01-14T10:01:00Z");
      const failure = { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "Message undeliverable" };
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, failure, w.deps);
      assert.equal(w.emails.length, 2, "the reminder went by email instead");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, failure, w.deps);
      assert.equal(w.emails.length, 2, "a repeated report does not send it again");
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].status, seq.stages[2].sentVia, seq.stages[2].fallbackReason], ["sent", "email", "whatsapp_failed"]);
      // Delivered and read are recorded for a reminder that did arrive.
      const w2 = makeWorld();
      await settings(w2);
      at("2027-02-01T09:00:00Z");
      await showNotice(w2);
      at("2027-02-01T10:00:00Z");
      const j2 = job();
      await complete(w2, j2);
      at("2027-02-01T12:00:30Z");
      await tick(w2);
      at("2027-02-04T10:00:30Z");
      await tick(w2);
      const m = w2.whatsapps[0];
      await recordReviewWhatsAppStatus(w2.env, { id: m.id, status: "read", to: m.to, timestamp: 0 }, undefined, w2.deps);
      await recordReviewWhatsAppStatus(w2.env, { id: m.id, status: "delivered", to: m.to, timestamp: 0 }, undefined, w2.deps);
      assert.equal((await seqOf(w2, j2.paymentReference!)).seq!.stages[2].delivery, "read", "news that arrives out of order does not go backwards");
      await recordReviewWhatsAppStatus(w2.env, { id: "wamid.SOMETHING-ELSE", status: "delivered", to: m.to, timestamp: 0 }, undefined, w2.deps);
    }
  });

  await ok("E12b the WhatsApp reminder as the last message", async () => {
    // The owner uses the first reminder (WhatsApp) and not the final email.
    const lastIsWhatsApp = async () => {
      const w = makeWorld();
      const d = defaultReviewSequenceSettings();
      await settings(w, { stages: { 1: d.stages[1], 2: { ...d.stages[2], enabled: true }, 3: { ...d.stages[3], enabled: false } } });
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      assert.equal((await tick(w)).sent, 1);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, ...statuses(seq)], ["active", "sent", "sent", "off"], "kept open for WhatsApp's delivery news");
      return { w, j, sent: w.whatsapps[0] };
    };
    {
      // WhatsApp reports it undelivered an hour later: it goes by email instead, and then it is finished.
      const { w, j, sent } = await lastIsWhatsApp();
      at("2027-01-14T11:00:00Z");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, { id: sent.id, to: sent.to, timestamp: 0, code: 131049, error: "(#131049) This message was not delivered to maintain healthy ecosystem engagement" }, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].sentVia, seq.stages[2].fallbackReason, seq.status, seq.endReason], ["email", "whatsapp_failed", "ended", "finished"]);
      assert.equal(w.emails.length, 2);
      assert.equal(w.emails[1].subject, "Thank you again from My Airport Taxi NI");
      // Meta's own limit on marketing messages is not the customer's fault: WhatsApp is not retired for them.
      assert.equal((await reviewDo<{ whatsappFailedAt: string | null }>(w.env, "contacts", { keys: seq.contactKeys })).whatsappFailedAt, null);
      assert.equal(seq.email, undefined, "the address is dropped from the record once nothing more can be sent");
    }
    {
      // Delivered: finished straight away.
      const { w, j, sent } = await lastIsWhatsApp();
      at("2027-01-14T10:02:00Z");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "delivered", to: sent.to, timestamp: 0 }, undefined, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason, seq.stages[2].delivery], ["ended", "finished", "delivered"]);
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "read", to: sent.to, timestamp: 0 }, undefined, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].delivery, "read");
    }
    {
      // No news at all: closed by the hourly job once two days have passed.
      const { w, j } = await lastIsWhatsApp();
      at("2027-01-15T10:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.status, "active");
      at("2027-01-16T10:01:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason], ["ended", "finished"]);
    }
    {
      // "Cancel all pending" while it waits: a failure reported afterwards brings no email.
      const { w, j, sent } = await lastIsWhatsApp();
      await owner(w, "/cancel-pending", {});
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "owner_cancelled");
      at("2027-01-14T11:00:00Z");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      assert.equal(w.emails.length, 1, "only the first request");
    }
    {
      // The reminder is switched off while it waits: a failure reported afterwards brings no email.
      const { w, j, sent } = await lastIsWhatsApp();
      const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
      const off = structuredClone(view.settings);
      off.stages[2].enabled = false;
      assert.equal((await owner(w, "/settings", { masterEnabled: true, settings: off }))!.status, 200);
      at("2027-01-14T11:00:00Z");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      assert.equal(w.emails.length, 1);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].status, "failed");
    }
    {
      // A tap on the reminder's button while it waits: counted, and that is the end of it.
      const { w, j, sent } = await lastIsWhatsApp();
      at("2027-01-14T10:20:00Z");
      const token = (sent.body.template.components as Array<Record<string, any>>).find((c) => c.type === "button")!.parameters[0].text;
      await publicPost(w, "/review/hit", { t: token });
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason, seq.click?.stage], ["ended", "clicked", 2]);
    }
  });

  await ok("E13 dashboard switches are enforced by the server", async () => {
    const w = makeWorld();
    at("2027-01-11T08:00:00Z");
    // Owner key needed.
    const noKey = await handleReviewSequenceRequest(new Request("https://worker.example/owner/review-sequence"), w.env, null, w.deps);
    assert.equal(noKey!.status, 401);
    let view = (await (await owner(w, ""))!.json()) as Record<string, any>;
    assert.equal(view.settings.engine, "legacy", "default: today's single request");
    assert.deepEqual([view.settings.stages[2].enabled, view.settings.stages[3].enabled, view.settings.bookingNotice.enabled], [false, false, false]);
    assert.equal(view.masterEnabled, true);
    assert.equal(await reviewSequenceEngineOn(w.env), false);
    // With the default engine a completed journey starts nothing and the store is never touched.
    assert.deepEqual(await startReviewSequenceForJob(w.env, job(), w.deps), { started: false, reason: "engine_legacy" });
    await tick(w);
    assert.equal(w.sequences.use.requests <= 2, true, "only the two overview reads above");

    // Switch the sequence on.
    let res = await owner(w, "/engine", { engine: "sequence" });
    assert.equal(res!.status, 200);
    view = (await res!.json()) as Record<string, any>;
    assert.equal(view.settings.engine, "sequence");
    assert.equal(view.settings.engineSince, "2027-01-11T08:00:00.000Z");
    assert.equal(await reviewSequenceEngineOn(w.env), true);
    // Before go-live approval (the state this change deploys in): the new emails are not on the
    // Email Centre's approved list, so the sequence cannot be switched on and neither can a reminder.
    const wOff = makeWorld({ liveTypes: "google_review" });
    res = await owner(wOff, "/engine", { engine: "sequence" });
    assert.equal(res!.status, 409);
    assert.ok(((await res!.json()) as { error: string }).error.includes("go-live approval"));
    assert.equal(await reviewSequenceEngineOn(wOff.env), false);
    const offView = (await (await owner(wOff, ""))!.json()) as Record<string, any>;
    assert.deepEqual(offView.emailCentre.live, { 1: false, 2: false, 3: false });
    for (const n of [2, 3]) {
      const s2 = structuredClone(offView.settings);
      s2.stages[n].enabled = true;
      res = await owner(wOff, "/settings", { masterEnabled: true, settings: s2 });
      assert.equal(res!.status, 409, `stage ${n} cannot be switched on before approval`);
    }
    // Everything else can still be saved (timings, hours, wording), and nothing is sent.
    const s3 = structuredClone(offView.settings);
    s3.cooldownDays = 120;
    res = await owner(wOff, "/settings", { masterEnabled: true, settings: s3 });
    assert.equal(res!.status, 200);
    assert.equal(((await res!.json()) as Record<string, any>).settings.cooldownDays, 120);
    // Approved for the initial request only: the sequence can be switched on, the reminders cannot.
    const wFirst = makeWorld({ liveTypes: "google_review,review_initial" });
    res = await owner(wFirst, "/engine", { engine: "sequence" });
    assert.equal(res!.status, 200);
    const firstView = (await res!.json()) as Record<string, any>;
    const s4 = structuredClone(firstView.settings);
    s4.stages[3].enabled = true;
    assert.equal((await owner(wFirst, "/settings", { masterEnabled: true, settings: s4 }))!.status, 409);
    // The production settings file: all three are listed (owner go-live, 19 Dec 2026), so his dashboard
    // switches work. Listing them sends nothing: a Worker with them listed and nothing saved is still on
    // today's single request with both reminders off.
    const liveList = readFileSync("workers/addresses/wrangler.toml", "utf8").match(/^EMAIL_CENTRE_LIVE_TYPES = "([^"]*)"/m)?.[1] ?? "";
    for (const t of ["review_initial", "review_reminder", "review_final"]) assert.ok(liveList.split(",").includes(t), `${t} is on the live list`);
    const wLive = makeWorld({ liveTypes: liveList });
    const asDeployed = (await (await owner(wLive, ""))!.json()) as Record<string, any>;
    assert.deepEqual(
      [asDeployed.settings.engine, asDeployed.settings.engineSince, asDeployed.settings.stages[2].enabled, asDeployed.settings.stages[3].enabled, asDeployed.settings.bookingNotice.enabled],
      ["legacy", null, false, false, false],
      "as deployed: today's single request, reminders off, booking-form line off",
    );
    assert.deepEqual(asDeployed.emailCentre.live, { 1: true, 2: true, 3: true });

    // Reminders on, booking-form line on.
    const body = () => {
      const s = structuredClone(view.settings);
      return { masterEnabled: true, settings: { ...s, stages: { 1: s.stages[1], 2: { ...s.stages[2], enabled: true }, 3: { ...s.stages[3], enabled: true } }, bookingNotice: { enabled: true } } };
    };
    res = await owner(w, "/settings", body());
    assert.equal(res!.status, 200);
    view = (await res!.json()) as Record<string, any>;
    assert.deepEqual([view.settings.stages[2].enabled, view.settings.stages[3].enabled, view.settings.bookingNotice.enabled, view.settings.engine], [true, true, true, "sequence"]);
    assert.equal(view.settings.bookingNotice.since, "2027-01-11T08:00:00.000Z");

    // The wording check is enforced on the server, whatever the screen sends.
    const starry = body();
    starry.settings.wording.email[1].button = "⭐ Leave a 5 star review";
    res = await owner(w, "/settings", starry);
    assert.equal(res!.status, 400);
    assert.ok(((await res!.json()) as { error: string }).error.includes("star rating"));
    const bribe = body();
    bribe.settings.wording.email[3].message = "Hi {First Name},\n\nLeave a review for 10% off your next journey.";
    assert.equal((await owner(w, "/settings", bribe))!.status, 400);
    const badOrder = body();
    badOrder.settings.stages[3].delayHours = 80;
    assert.equal((await owner(w, "/settings", badOrder))!.status, 400);
    // A link that is not a Google review link is refused, so the tracked page can only lead to Google.
    res = await owner(w, "/settings", { ...body(), reviewUrl: "https://example.com/review" });
    assert.equal(res!.status, 400);

    // Two customers mid-sequence.
    at("2027-01-11T09:00:00Z");
    await showNotice(w, "a@example.com", "07700 900001");
    await showNotice(w, "b@example.com", "07700 900002");
    at("2027-01-11T10:00:00Z");
    const a = job({ customerEmail: "a@example.com", customerMobile: "07700 900001" });
    const b = job({ customerEmail: "b@example.com", customerMobile: "07700 900002" });
    await complete(w, a);
    await complete(w, b);
    at("2027-01-11T12:00:30Z");
    assert.equal((await tick(w)).sent, 2);

    // Switch the first reminder off: its waiting messages are cancelled, the final reminder stays.
    const off2 = body();
    off2.settings.stages[2].enabled = false;
    res = await owner(w, "/settings", off2);
    assert.deepEqual(((await res!.json()) as { cancelled: Record<string, number> }).cancelled, { stage2: 2 });
    assert.deepEqual(statuses((await seqOf(w, a.paymentReference!)).seq!), ["sent", "cancelled", "scheduled"]);
    // Switch it back on: nothing comes back for those earlier journeys.
    res = await owner(w, "/settings", body());
    at("2027-01-14T10:00:30Z");
    assert.equal((await tick(w)).checked, 0);
    assert.equal(w.whatsapps.length, 0, "switching a stage on sends nothing for earlier journeys");
    // A journey completed after it was switched back on gets it.
    at("2027-01-14T11:00:00Z");
    await showNotice(w, "c@example.com", "07700 900003");
    at("2027-01-14T12:00:00Z");
    const c = job({ customerEmail: "c@example.com", customerMobile: "07700 900003" });
    await complete(w, c);
    assert.deepEqual(statuses((await seqOf(w, c.paymentReference!)).seq!), ["scheduled", "scheduled", "scheduled"]);

    // A changed delay applies to journeys completed afterwards; messages already scheduled keep their time.
    const slower = body();
    slower.settings.stages[3].delayHours = 240;
    await owner(w, "/settings", slower);
    assert.equal((await seqOf(w, a.paymentReference!)).seq!.stages[3].dueAt, "2027-01-18T10:00:00.000Z");

    // Cancel one booking from its history: a reason is required and kept.
    res = await owner(w, "/booking/cancel", { paymentReference: a.paymentReference });
    assert.equal(res!.status, 400);
    res = await owner(w, "/booking/cancel", { paymentReference: a.paymentReference, reason: "Customer asked" });
    const cancelled = ((await res!.json()) as { sequence: Record<string, any> }).sequence;
    assert.deepEqual([cancelled.status, cancelled.endReason, cancelled.endNote], ["ended", "owner_cancelled", "Customer asked"]);
    // Suppress a customer: nothing more for them, now or on later bookings.
    res = await owner(w, "/suppressions", { value: "07700 900002" });
    assert.equal(res!.status, 400, "a reason is needed");
    res = await owner(w, "/suppressions", { value: "07700 900002", note: "Asked not to be contacted" });
    const list = ((await res!.json()) as { items: Array<{ key: string; label: string; note: string }> }).items;
    assert.deepEqual([list.length, list[0].label, list[0].note], [1, "+447700900002", "Asked not to be contacted"]);
    assert.equal((await seqOf(w, b.paymentReference!)).seq!.endReason, "suppressed");
    at("2027-06-01T10:00:00Z");
    assert.deepEqual(await complete(w, job({ customerEmail: "b@example.com", customerMobile: "07700 900002" })), { started: false, reason: "suppressed" });
    res = await owner(w, "/suppressions", { remove: true, key: list[0].key });
    assert.equal(((await res!.json()) as { items: unknown[] }).items.length, 0);

    // Master switch off (on the existing card or this screen): everything waiting is cancelled, for good.
    at("2027-01-14T13:00:00Z");
    const w2 = makeWorld();
    await settings(w2);
    await showNotice(w2);
    at("2027-01-14T14:00:00Z");
    const d = job();
    await complete(w2, d);
    res = await owner(w2, "/master", { enabled: false });
    assert.equal(res!.status, 200);
    const masterOff = (await res!.json()) as Record<string, any>;
    assert.deepEqual([masterOff.masterEnabled, masterOff.cancelled, masterOff.pending], [false, 3, 0], "saved at once, and what was waiting is cancelled");
    assert.deepEqual([(await seqOf(w2, d.paymentReference!)).seq!.endReason], ["automation_off"]);
    assert.equal((await owner(w2, "/master", {}))!.status, 400, "on or off must be said");
    res = await owner(w2, "/master", { enabled: true });
    assert.equal(((await res!.json()) as Record<string, any>).masterEnabled, true);
    at("2027-01-14T16:00:30Z");
    await tick(w2);
    assert.equal(w2.emails.length, 0, "switching back on sends nothing old");

    // Back to today's sender: the sequence's waiting messages are cancelled.
    const w3 = makeWorld();
    await settings(w3);
    at("2027-01-15T10:00:00Z");
    const e = job();
    await complete(w3, e);
    res = await owner(w3, "/engine", { engine: "legacy" });
    assert.equal(((await res!.json()) as { cancelled: number }).cancelled, 1);
    assert.equal(await reviewSequenceEngineOn(w3.env), false);
    at("2027-01-15T12:00:30Z");
    await tick(w3);
    assert.equal(w3.emails.length, 0);

    // Restore defaults: timings, hours, cooldown, wording. Switches and the booking-form line stay.
    const w4 = makeWorld();
    const dflt = defaultReviewSequenceSettings();
    await settings(w4, { cooldownDays: 30, sendFrom: "10:00", sendUntil: "18:00", stages: { 1: dflt.stages[1], 2: { enabled: true, channel: "email", delayHours: 48 }, 3: { enabled: true, channel: "email", delayHours: 96 } } });
    res = await owner(w4, "/restore-defaults", {});
    const restored = ((await res!.json()) as Record<string, any>).settings;
    assert.deepEqual([restored.cooldownDays, restored.sendFrom, restored.sendUntil, restored.stages[2].delayHours, restored.stages[2].channel, restored.stages[3].delayHours], [90, "09:00", "20:00", 72, "whatsapp", 168]);
    assert.deepEqual([restored.stages[2].enabled, restored.stages[3].enabled, restored.bookingNotice.enabled, restored.engine], [true, true, true, "sequence"]);
  });

  await ok("E14 nothing leaves outside 09:00 to 20:00 UK time", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-07-09T21:40:00Z"); // Friday 22:40 British Summer Time
    const j = job();
    await complete(w, j);
    assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].dueAt, "2027-07-10T08:00:00.000Z", "09:00 BST on Saturday");
    const before = w.sequences.use.requests;
    for (const t of ["2027-07-09T23:45:00Z", "2027-07-10T00:10:00Z", "2027-07-10T03:00:00Z", "2027-07-10T07:55:00Z"]) {
      at(t);
      assert.equal((await tick(w)).checked, 0);
    }
    assert.equal(w.sequences.use.requests, before, "overnight the store is not even asked");
    assert.equal(w.emails.length, 0);
    at("2027-07-10T08:00:20Z");
    assert.equal((await tick(w)).sent, 1);
    // The day the clocks go back: due in the small hours, sent at 09:00 GMT.
    const w2 = makeWorld();
    await settings(w2);
    at("2027-10-30T22:30:00Z"); // Saturday 23:30 BST
    const k = job();
    await complete(w2, k);
    assert.equal((await seqOf(w2, k.paymentReference!)).seq!.stages[1].dueAt, "2027-10-31T09:00:00.000Z");
    at("2027-10-31T08:30:00Z");
    assert.equal((await tick(w2)).checked, 0, "08:30 GMT is before the sending hours");
    at("2027-10-31T09:00:10Z");
    assert.equal((await tick(w2)).sent, 1);
    // The owner's own hours are used.
    const w3 = makeWorld();
    await settings(w3, { sendFrom: "10:30", sendUntil: "17:00" });
    at("2027-01-11T15:30:00Z");
    const m = job();
    await complete(w3, m);
    assert.equal((await seqOf(w3, m.paymentReference!)).seq!.stages[1].dueAt, "2027-01-12T10:30:00.000Z", "17:30 is after 17:00");
  });

  await ok("E15 emergency stop", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    for (let i = 0; i < 3; i += 1) await showNotice(w, `e${i}@example.com`, `0770090020${i}`);
    at("2027-01-11T10:00:00Z");
    const jobs = [0, 1, 2].map((i) => job({ customerEmail: `e${i}@example.com`, customerMobile: `0770090020${i}` }));
    for (const j of jobs) await complete(w, j);
    at("2027-01-11T12:00:30Z");
    await tick(w);
    assert.equal(w.emails.length, 3);
    const res = await owner(w, "/emergency-stop", {});
    const out = (await res!.json()) as Record<string, any>;
    assert.deepEqual(out.stopped, { sequences: 3, messages: 6 });
    assert.equal(out.masterEnabled, false, "review automation is switched off");
    assert.equal(out.pending, 0);
    for (const j of jobs) assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "emergency_stop");
    // Nothing leaves afterwards, and nothing new starts.
    at("2027-01-14T10:00:30Z");
    await tick(w);
    assert.equal(w.whatsapps.length, 0);
    assert.deepEqual(await complete(w, job({ customerEmail: "new@example.com", customerMobile: "07700 900299" })), { started: false, reason: "master_off" });
    // Switched back on: nothing old is sent; new journeys start normally.
    const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
    await owner(w, "/settings", { masterEnabled: true, settings: view.settings });
    at("2027-01-18T10:00:30Z");
    await tick(w);
    assert.equal(w.emails.length, 3);
    assert.equal(w.whatsapps.length, 0);
    at("2027-01-18T11:00:00Z");
    assert.deepEqual(await complete(w, job({ customerEmail: "later@example.com", customerMobile: "07700 900288" })), { started: true });
  });

  await ok("E16 the real completion, reopen and single-request code", async () => {
    // These handlers read the real clock, so this group runs at the real time.
    clock.ms = Date.now();
    const todayUk = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
    const legacyEmails: string[] = [];
    const realFetch = globalThis.fetch;
    const useWorld = (w: World) => {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.resend.com/emails")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] };
          legacyEmails.push([body.to].flat().join(","));
          return Response.json({ id: `re_legacy_${legacyEmails.length}` });
        }
        return w.deps.fetchImpl!(input as string, init);
      }) as typeof fetch;
      return { ...w.env, BOOKING_FROM_EMAIL: "bookings@example.com" } as never;
    };
    const customerEmailsTo = (address: string) => legacyEmails.filter((to) => to.includes(address)).length;
    /** A journey the driver is part-way through, dated today (the old sender looks at recent days). */
    const live = (over: Partial<TrackingJobRecord> = {}) =>
      job({ tripDate: todayUk, tripTime: "00:05", pickupAt: `${todayUk}T00:05`, journeyStatus: "en_route", journeyStartedAt: new Date(Date.now() - 600_000).toISOString(), journeyCompletedAt: undefined, ...over });
    const seed = async (w: World, record: TrackingJobRecord) => {
      await saveTrackingJob(w.store as unknown as KVNamespace, record);
      const key = `track:day:${record.tripDate}`;
      const existing = ((await w.store.get(key, "json")) as string[] | null) ?? [];
      await w.store.put(key, JSON.stringify([...existing, record.token]));
    };
    const completeFor = (env: never, token: string) =>
      handleJourneyTransitionRequest(new Request("https://worker.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token, action: "complete_journey" }) }), env, null);
    const makeDue = async (w: World, token: string) => {
      const saved = (await getTrackingJob(w.store as unknown as KVNamespace, token))!;
      await saveTrackingJob(w.store as unknown as KVNamespace, { ...saved, reviewRequestDueAt: new Date(Date.now() - 60_000).toISOString() });
    };
    try {
      // --- A. The sequence is off (the state at deploy): everything works exactly as today. ---
      {
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = live({ customerEmail: "today@example.com", customerMobile: "" });
        await seed(w, j);
        const res = await completeFor(env, j.token);
        assert.equal(res.status, 200, await res.clone().text());
        const saved = (await getTrackingJob(w.store as unknown as KVNamespace, j.token))!;
        assert.equal(saved.journeyStatus, "completed");
        assert.ok(saved.reviewRequestScheduledAt && saved.reviewRequestDueAt, "today's single request is scheduled as before");
        assert.equal(saved.reviewSequenceAt, undefined);
        await makeDue(w, j.token);
        const run = await processDueReviewRequests(env);
        assert.equal(run.sent, 1, JSON.stringify(run));
        assert.equal(customerEmailsTo("today@example.com"), 1, "today's review email went, once");
        assert.equal(w.sequences.use.requests, 0, "the new store is never touched while everything new is off");
        assert.equal(w.emails.length, 0, "and none of the new emails exist");
      }
      // --- B. Booking-form line on, sequence still off: "No thanks" is honoured by today's sender. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        await settings(w, { engine: "legacy", engineSince: null, bookingNotice: { enabled: true, since: new Date(Date.now() - DAY).toISOString() } });
        await publicPost(w, "/review/notice", { email: "nothanks@example.com", mobile: "", noThanks: true });
        await publicPost(w, "/review/notice", { email: "fine@example.com", mobile: "" });
        const no = live({ customerEmail: "nothanks@example.com", customerMobile: "" });
        const yes = live({ customerEmail: "fine@example.com", customerMobile: "" });
        await seed(w, no);
        await seed(w, yes);
        assert.equal((await completeFor(env, no.token)).status, 200);
        assert.equal((await completeFor(env, yes.token)).status, 200);
        await makeDue(w, no.token);
        await makeDue(w, yes.token);
        await processDueReviewRequests(env);
        assert.equal(customerEmailsTo("fine@example.com"), 1);
        assert.equal(customerEmailsTo("nothanks@example.com"), 0, "a customer who ticked No thanks is not asked");
        await processDueReviewRequests(env);
        assert.equal(customerEmailsTo("nothanks@example.com"), 0, "on later runs too");
      }
      // --- C. A number that replied STOP gets no review WhatsApp from today's sender. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        await w.store.put("whatsapp:optout:447700900601", new Date().toISOString());
        const stopped = live({ customerEmail: "stopped@example.com", customerMobile: "07700 900601" });
        const open = live({ customerEmail: "open@example.com", customerMobile: "07700 900602" });
        await seed(w, stopped);
        await seed(w, open);
        await completeFor(env, stopped.token);
        await completeFor(env, open.token);
        await makeDue(w, stopped.token);
        await makeDue(w, open.token);
        await processDueReviewRequests(env);
        const reviewWhatsApps = w.whatsapps.filter((m) => m.body.template?.name === "mat_review_request").map((m) => m.to);
        assert.deepEqual(reviewWhatsApps, ["447700900602"], "only the number that has not said STOP");
        assert.equal(customerEmailsTo("open@example.com"), 1);
      }
      // --- D. The sequence is on: the real completion starts it, the real reopen stops it. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld();
        const env = useWorld(w);
        await settings(w, { engineSince: new Date(Date.now() - DAY).toISOString(), bookingNotice: { enabled: true, since: new Date(Date.now() - DAY).toISOString() } });
        await showNotice(w, "seq@example.com", "07700 900603");
        const j = live({ customerEmail: "seq@example.com", customerMobile: "07700 900603" });
        await seed(w, j);
        clock.ms = Date.now();
        let res = await completeFor(env, j.token);
        assert.equal(res.status, 200, await res.clone().text());
        let saved = (await getTrackingJob(w.store as unknown as KVNamespace, j.token))!;
        assert.ok(saved.reviewSequenceAt, "marked as the sequence's journey");
        assert.equal(saved.reviewRequestScheduledAt, undefined, "today's single request is not scheduled as well");
        let found = await seqOf(w, j.paymentReference!);
        assert.equal(found.seq?.status, "active", "the sequence started from the real completion");
        assert.deepEqual(statuses(found.seq!), ["scheduled", "scheduled", "scheduled"]);
        // The old sender leaves it alone, whatever it finds.
        const run = await processDueReviewRequests(env);
        assert.equal(run.sent, 0);
        assert.equal(legacyEmails.length, 0);
        // Reopened by the owner (completed by mistake): every waiting message is cancelled.
        const reopen = () =>
          handleReopenJobRequest(new Request("https://worker.example/paid-bookings/reopen-job", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ paymentReference: j.paymentReference, trackingToken: j.token }) }), env, null);
        res = await reopen();
        assert.equal(res.status, 200, await res.clone().text());
        saved = (await getTrackingJob(w.store as unknown as KVNamespace, j.token))!;
        assert.notEqual(saved.journeyStatus, "completed");
        assert.equal(saved.reviewSequenceAt, undefined);
        found = await seqOf(w, j.paymentReference!);
        assert.deepEqual([found.seq!.status, found.seq!.endReason, ...statuses(found.seq!)], ["ended", "journey_reopened", "cancelled", "cancelled", "cancelled"]);
        // Completed again, properly this time: one fresh sequence.
        clock.ms = Date.now();
        res = await completeFor(env, j.token);
        assert.equal(res.status, 200, await res.clone().text());
        found = await seqOf(w, j.paymentReference!);
        assert.equal(found.seq?.status, "active");
        // Switched back to today's sender: this journey still belongs to the sequence, so it is not sent twice.
        await owner(w, "/engine", { engine: "legacy" });
        const after = await processDueReviewRequests(env);
        assert.equal(after.sent, 0);
        assert.equal(legacyEmails.length, 0);
        assert.equal(w.emails.length + w.whatsapps.length, 0);
      }
      // --- E. The real WhatsApp webhook: delivery reports, a failure, and STOP. ---
      {
        const webhook = (value: Record<string, unknown>) => ({ entry: [{ changes: [{ field: "messages", value }] }] });
        const ts = () => String(Math.floor(Date.now() / 1000));
        const allDay = { sendFrom: "00:00", sendUntil: "23:59" };
        const reminded = async (mobile: string, email: string) => {
          const w = makeWorld();
          const env = { ...(useWorld(w) as unknown as Record<string, unknown>), WHATSAPP_BOT_ENABLED: "false" } as never;
          await settings(w, { ...allDay, engineSince: new Date(Date.now() - 10 * DAY).toISOString(), bookingNotice: { enabled: true, since: new Date(Date.now() - 10 * DAY).toISOString() } });
          const real = Date.now();
          clock.ms = real - 4 * DAY;
          await showNotice(w, email, mobile);
          clock.ms = real - 3 * DAY - HOUR;
          const j = job({ customerEmail: email, customerMobile: mobile });
          await complete(w, j);
          clock.ms = real - 3 * DAY + HOUR + 60_000;
          assert.equal((await tick(w)).sent, 1);
          clock.ms = real;
          assert.equal((await tick(w)).sent, 1);
          assert.equal(w.whatsapps.length, 1);
          return { w, env, j, sent: w.whatsapps[0] };
        };
        {
          const { w, env, j, sent } = await reminded("07700 900701", "wa1@example.com");
          await processWhatsAppWebhook(webhook({ statuses: [{ id: sent.id, status: "delivered", recipient_id: sent.to, timestamp: ts() }] }), env);
          assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].delivery, "delivered");
          await processWhatsAppWebhook(webhook({ statuses: [{ id: sent.id, status: "read", recipient_id: sent.to, timestamp: ts() }] }), env);
          assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].delivery, "read");
          // A delivery report for some other message (a booking confirmation, say) changes nothing.
          await processWhatsAppWebhook(webhook({ statuses: [{ id: "wamid.NOT-OURS", status: "failed", recipient_id: sent.to, timestamp: ts(), errors: [{ code: 131026, title: "Message undeliverable" }] }] }), env);
          assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].delivery, "read");
          // STOP: one confirmation from here, the assistant does not answer as well, and the
          // existing STOP marker (read by the guest Wi-Fi invitation) is still written.
          const before = w.whatsapps.length;
          await processWhatsAppWebhook(webhook({ messages: [{ id: "wamid.IN1", from: sent.to, timestamp: ts(), type: "text", text: { body: "STOP" } }] }), env);
          assert.equal(w.whatsapps.length, before + 1);
          assert.equal(w.whatsapps[before].body.text.body, REVIEW_STOP_CONFIRMATION);
          assert.ok(await w.store.get(`whatsapp:optout:${sent.to}`), "the existing STOP marker");
          const seq = (await seqOf(w, j.paymentReference!)).seq!;
          assert.deepEqual([seq.status, seq.endReason, ...statuses(seq)], ["ended", "opted_out", "sent", "sent", "cancelled"]);
          // The same message delivered twice by WhatsApp, and a second STOP: no second confirmation.
          await processWhatsAppWebhook(webhook({ messages: [{ id: "wamid.IN1", from: sent.to, timestamp: ts(), type: "text", text: { body: "STOP" } }] }), env);
          await processWhatsAppWebhook(webhook({ messages: [{ id: "wamid.IN2", from: sent.to, timestamp: ts(), type: "text", text: { body: "Stop" } }] }), env);
          assert.equal(w.whatsapps.filter((m) => m.body.text?.body === REVIEW_STOP_CONFIRMATION).length, 1);
        }
        {
          // WhatsApp reports the reminder could not be delivered: it goes by email instead, once.
          const { w, env, j, sent } = await reminded("07700 900702", "wa2@example.com");
          const failed = webhook({ statuses: [{ id: sent.id, status: "failed", recipient_id: sent.to, timestamp: ts(), errors: [{ code: 131026, title: "Message undeliverable" }] }] });
          await processWhatsAppWebhook(failed, env);
          await processWhatsAppWebhook(failed, env);
          const st = (await seqOf(w, j.paymentReference!)).seq!.stages[2];
          assert.deepEqual([st.status, st.sentVia, st.fallbackReason], ["sent", "email", "whatsapp_failed"]);
          // (The webhook sends through the Worker's own fetch, which this group records apart.)
          assert.equal(w.emails.filter((e) => e.to === "wa2@example.com").length + customerEmailsTo("wa2@example.com"), 2, "the first request and one fallback");
        }
        {
          // The customer has switched off marketing messages from the business in WhatsApp itself.
          const { w, env, j, sent } = await reminded("07700 900703", "wa3@example.com");
          await processWhatsAppWebhook(webhook({ statuses: [{ id: sent.id, status: "failed", recipient_id: sent.to, timestamp: ts(), errors: [{ code: 131050, title: "User has stopped marketing messages" }] }] }), env);
          const seq = (await seqOf(w, j.paymentReference!)).seq!;
          assert.deepEqual([seq.status, seq.endReason], ["ended", "opted_out"]);
          assert.equal(w.emails.filter((e) => e.to === "wa3@example.com").length + customerEmailsTo("wa3@example.com"), 1, "no email in its place: they said stop");
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    // Tips, guest Wi-Fi and booking confirmations are separate: this work does not touch their senders.
    for (const file of ["workers/addresses/src/tap-wifi-invite.ts", "workers/addresses/src/tap-wifi-email-send.ts", "workers/addresses/src/journey-tip-handlers.ts", "workers/addresses/src/finalize-paid-checkout.ts"]) {
      assert.ok(!readFileSync(file, "utf8").includes("review-sequence"), `${file} is untouched`);
    }
  });

  await ok("E17 exclusions, unknown tokens, held emails and the template", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    assert.deepEqual(await complete(w, job({ customerName: "Staging Test", customerEmail: "staging-test@example.com" })), { started: false, reason: "test_booking" });
    assert.deepEqual(await complete(w, job({ paymentReference: "stg-test-123", customerEmail: "t2@example.com", customerMobile: "07700 900020" })), { started: false, reason: "test_booking" });
    assert.deepEqual(await complete(w, job({ customerEmail: "ns@example.com", customerMobile: "07700 900021", journeyStatus: "unsuccessful_pickup" })), { started: false, reason: "unsuccessful_pickup" });
    assert.deepEqual(await complete(w, job({ customerEmail: "rf@example.com", customerMobile: "07700 900022", refundedAt: now().toISOString() })), { started: false, reason: "refunded" });
    assert.deepEqual(await complete(w, job({ customerEmail: "late@example.com", customerMobile: "07700 900023", pickupAt: "2027-01-07T09:00" })), { started: false, reason: "completed_late" });
    assert.equal(w.emails.length, 0);
    // An unknown or made-up token reveals nothing, and still only leads to the saved Google link.
    let res = await publicPost(w, "/review/hit", { t: "not-a-real-token" });
    assert.deepEqual(await res.json(), { ok: true, url: "https://g.page/r/CbzkRdTv-0hNEBM/review" });
    res = await publicPost(w, "/review/hit", { t: "not-a-real-token", a: "stop" });
    assert.deepEqual(await res.json(), { ok: false });
    res = await publicPost(w, "/review/hit", { t: "x", url: "https://evil.example/" });
    assert.equal(((await res.json()) as { url: string }).url, "https://g.page/r/CbzkRdTv-0hNEBM/review", "a link in the request is ignored");
    // A held email is not sent once its sequence has stopped.
    const j = job({ customerEmail: "held@example.com", customerMobile: "07700 900030" });
    await complete(w, j);
    const { seq } = await seqOf(w, j.paymentReference!);
    assert.deepEqual(await emailStillRelevant(w.env as never, { kind: "review_sequence_stage", ref: `${seq!.id}|1` }, now()), { ok: false, reason: "stage is scheduled" });
    await reviewDo(w.env, "claim", { id: seq!.id, stage: 1 });
    assert.deepEqual(await emailStillRelevant(w.env as never, { kind: "review_sequence_stage", ref: `${seq!.id}|1` }, now()), { ok: true });
    await stopReviewSequence(w.env, { id: seq!.id }, "owner_cancelled");
    assert.equal((await emailStillRelevant(w.env as never, { kind: "review_sequence_stage", ref: `${seq!.id}|1` }, now())).ok, false);
    // The reminder template: Marketing, the owner's wording, a tracked button, and NOT in the list the
    // existing template-submission route sends to Meta.
    const def = reviewReminderTemplateDefinition();
    assert.equal(def.name, "mat_review_reminder");
    assert.equal(def.category, "MARKETING");
    const bodyText = String((def.components.find((c) => c.type === "BODY") as { text: string }).text);
    assert.ok(bodyText.startsWith("Hi {{1}} 👋"));
    assert.ok(bodyText.includes("an honest Google review"));
    assert.ok(bodyText.endsWith("Reply STOP to opt out of review reminders."));
    assert.ok(!/[⭐★]/u.test(JSON.stringify(def)), "no stars");
    const button = (def.components.find((c) => c.type === "BUTTONS") as { buttons: Array<{ text: string; url: string }> }).buttons[0];
    assert.deepEqual([button.text, button.url], ["Leave a review", "https://www.myairporttaxini.co.uk/review/?t={{1}}"]);
    assert.equal(allWhatsAppTemplateDefinitions().some((d) => String(d.name).startsWith("mat_review_reminder")), false, "cannot be submitted by the existing route");
    // Sending it to Meta (approved by the owner, 19 Dec 2026) has exactly one way in: the owner's
    // confirmed action in the dashboard. No scheduled job, sender or customer route can reach it.
    const engineSource = readFileSync("workers/addresses/src/review-sequence.ts", "utf8");
    const routesSource = readFileSync("workers/addresses/src/review-sequence-routes.ts", "utf8");
    assert.equal(engineSource.split("submitTemplateDefinition(").length - 1, 1, "one place submits, inside submitReviewReminderTemplate");
    assert.equal(engineSource.split("submitReviewReminderTemplate(").length - 1, 1, "defined once, never called from the engine itself");
    assert.equal(routesSource.split("submitReviewReminderTemplate(").length - 1, 1, "called from one route");
    assert.match(routesSource, /if \(sub === "\/submit-template"\) \{[\s\S]{0,260}if \(body\.confirm !== true\) return json\(/, "and only after the owner's confirmation");
    for (const file of ["workers/addresses/src/review-sequence-do.ts", "workers/addresses/src/index.ts", "workers/addresses/src/whatsapp-handlers.ts", "workers/addresses/src/journey-handlers.ts"]) {
      assert.ok(!readFileSync(file, "utf8").includes("submitReviewReminderTemplate"), `${file} cannot send the template to Meta`);
    }
    // Test sends: to the business mailbox or the owner's own mobile only, and never counted.
    res = (await owner(w, "/test-email", { stage: 3 }))!;
    assert.equal(res.status, 200);
    const test = w.emails[w.emails.length - 1];
    assert.equal(test.to, "My Airport Taxi NI <bookings@myairporttaxini.co.uk>");
    assert.ok(test.subject.startsWith("TEST: "));
    assert.equal(tokenIn(test.html), "test");
    res = (await owner(w, "/test-whatsapp", {}))!;
    assert.equal(res.status, 400, "a paid test needs an explicit confirm");
    res = (await owner(w, "/test-whatsapp", { confirm: true }))!;
    assert.equal(res.status, 200);
    assert.equal(w.whatsapps[w.whatsapps.length - 1].to, "447700900999");
    // The live preview is the real template and sends nothing.
    const sentBefore = w.emails.length;
    res = (await owner(w, "/preview-email", { stage: 1, wording: { subject: "Hello", heading: "How was it?", message: "Hi {First Name},\n\nThanks.", button: "Leave a Google Review", closing: "Thank you." } }))!;
    const preview = (await res.json()) as { subject: string; html: string; problems: Record<string, unknown> };
    assert.equal(preview.subject, "Hello");
    assert.ok(preview.html.includes("Hi Sarah,") && preview.html.includes("How was it?"));
    assert.deepEqual(preview.problems, {});
    assert.equal(w.emails.length, sentBefore);
  });

  await ok("E18 report and booking history", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    await showNotice(w);
    await showNotice(w, "second@example.com", "07700 900040");
    at("2027-01-11T10:00:00Z");
    const a = job();
    const b = job({ customerEmail: "second@example.com", customerMobile: "07700 900040" });
    await complete(w, a);
    await complete(w, b);
    await complete(w, job({ customerEmail: "", customerMobile: "" }));
    at("2027-01-11T12:00:30Z");
    await tick(w);
    at("2027-01-14T10:00:30Z");
    await tick(w);
    at("2027-01-14T10:02:00Z");
    const waToken = (w.whatsapps[0].body.template.components as Array<Record<string, any>>).find((c) => c.type === "button")!.parameters[0].text;
    await publicPost(w, "/review/hit", { t: waToken });
    for (const m of w.whatsapps) await recordReviewWhatsAppStatus(w.env, { id: m.id, status: "delivered", to: m.to, timestamp: 0 }, undefined, w.deps);
    await reviewDo(w.env, "google-count", { date: "2027-01-10", count: 23, rating: 5 });
    await reviewDo(w.env, "google-count", { date: "2027-01-14", count: 25, rating: 5 });
    at("2027-01-14T18:00:00Z");
    let res = (await owner(w, "/report?days=7"))!;
    const { report, google } = (await res.json()) as { report: Record<string, any>; google: Record<string, any> };
    assert.equal(report.eligibleBookings, 2);
    assert.deepEqual(report.notStarted, [{ reason: "no_contact", label: "No email or mobile on the booking", count: 1 }]);
    assert.deepEqual([report.initialEmailsSent, report.whatsappRemindersSent, report.finalEmailsSent, report.emailFallbacks], [2, 2, 0, 0]);
    assert.equal(report.uniqueClicks, 1);
    assert.equal(report.pendingNow, 1, "the second customer's final email");
    assert.deepEqual(report.stopped, [{ reason: "clicked", label: "Clicked review link", count: 1 }]);
    assert.deepEqual(report.whatsapp, { sent: 2, delivered: 2, costGbp: 0.049, spendGbp: 0.1, costPerClickGbp: 0.1 });
    assert.equal(report.costPerClickOverallGbp, 0.1);
    assert.deepEqual([google.latest.count, google.atStart.count, google.change], [25, 23, 2]);
    // Clicks are never presented as reviews: the only review figure is Google's own count.
    const text = JSON.stringify(report).toLowerCase();
    assert.ok(!/"reviews?"/.test(text) && !text.includes("reviewcount") && !text.includes("reviewsreceived"));
    // No customer details in the report.
    assert.ok(!/sarah|example\.com|7700/.test(JSON.stringify({ report, google })));
    res = (await owner(w, "/report?from=2027-01-01&to=2027-01-12"))!;
    assert.equal(((await res.json()) as { report: Record<string, any> }).report.whatsappRemindersSent, 0, "a custom range");
    assert.equal((await owner(w, "/report?days=45"))!.status, 400);
    // Booking history.
    res = (await owner(w, `/booking?paymentReference=${a.paymentReference}`))!;
    const history = ((await res.json()) as { sequence: Record<string, any> }).sequence;
    assert.deepEqual(history.stages.map((s: { status: string }) => s.status), ["sent", "sent", "cancelled"]);
    assert.deepEqual([history.endReasonLabel, history.click.stage, history.click.via], ["Clicked review link", 2, "whatsapp"]);
    assert.deepEqual(history.stages[1].delivery, "delivered");
    assert.ok(history.events.length >= 4);
    res = (await owner(w, `/booking?token=${b.token}`))!;
    assert.equal(((await res.json()) as { sequence: Record<string, any> }).sequence.status, "active", "found by journey too");
    // Mark as reviewed from the booking.
    res = (await owner(w, "/booking/reviewed", { paymentReference: b.paymentReference }))!;
    assert.equal(((await res.json()) as { sequence: Record<string, any> }).sequence.endReason, "already_reviewed");
    // Pending list.
    res = (await owner(w, "/pending"))!;
    assert.deepEqual(((await res.json()) as { items: unknown[] }).items, []);
    // Public config for the booking form.
    res = (await handleReviewSequenceRequest(new Request("https://worker.example/review/config"), w.env, null, w.deps))!;
    assert.deepEqual(await res.json(), { notice: true, text: "After your journey we may email or WhatsApp you to ask for a Google review.", optOutLabel: "No thanks" });
  });

  await ok("E19 a flood of booking-form records from one address", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    const shown = async (email: string) => (await reviewDo<{ noticeShownAt: string | null }>(w.env, "contacts", { keys: await reviewContactKeys(email, "") })).noticeShownAt;
    const record = async (email: string, address: string, extra: Record<string, unknown> = {}) =>
      (await ((await publicPost(w, "/review/notice", { email, mobile: "", ...extra }, SAFARI, address))!.json())) as { ok: boolean; recorded: boolean };
    // Thirty records in an hour from one address are taken (a hotel desk booking for many guests).
    for (let i = 1; i <= 30; i += 1) assert.deepEqual(await record(`guest${i}@example.com`, "203.0.113.7"), { ok: true, recorded: true }, `record ${i}`);
    assert.ok(await shown("guest30@example.com"));
    // The thirty-first is answered politely and nothing is stored, a "no thanks" included.
    assert.deepEqual(await record("guest31@example.com", "203.0.113.7"), { ok: true, recorded: false });
    assert.equal(await shown("guest31@example.com"), null);
    assert.deepEqual(await record("guest32@example.com", "203.0.113.7", { noThanks: true }), { ok: true, recorded: false });
    assert.equal((await reviewDo<{ optedOutAt: string | null }>(w.env, "contacts", { keys: await reviewContactKeys("guest32@example.com", "") })).optedOutAt, null);
    // Another visitor is not affected.
    assert.deepEqual(await record("someone@example.com", "198.51.100.20"), { ok: true, recorded: true });
    assert.ok(await shown("someone@example.com"));
    // An hour later the first address is accepted again.
    at("2027-01-11T10:00:01Z");
    assert.deepEqual(await record("guest31@example.com", "203.0.113.7"), { ok: true, recorded: true });
    assert.ok(await shown("guest31@example.com"));
    // The owner's own actions (suppress a customer) are never counted against a visitor.
    for (let i = 1; i <= 35; i += 1) {
      const res = (await owner(w, "/suppressions", { value: `guest${i}@example.com`, note: "Asked by phone" }))!;
      assert.equal(res.status, 200, `owner suppression ${i}`);
    }
  });

  await ok("E20 the reminder goes to Meta only when the owner sends it, and only once", async () => {
    const w = makeWorld({ templateApproved: false });
    await settings(w);
    at("2027-01-11T09:00:00Z");
    const submit = (world: World, body: unknown = { confirm: true }) => owner(world, "/submit-template", body);
    type Answer = { submit?: { ok: boolean; status: string; detail: string }; error?: string; whatsapp?: { status: string } };
    // Only the owner, and only with a deliberate confirmation.
    const noKey = await handleReviewSequenceRequest(
      new Request("https://worker.example/owner/review-sequence/submit-template", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) }),
      w.env,
      null,
      w.deps,
    );
    assert.equal(noKey!.status, 401);
    assert.equal((await submit(w, {}))!.status, 400);
    assert.equal((await submit(w, { confirm: "yes" }))!.status, 400);
    assert.equal(w.state.submissions.length, 0, "nothing reaches Meta without the owner's confirmation");
    // Not while the banner picture is missing from the website (Meta reviews that picture).
    w.state.bannerOnline = false;
    let res = (await submit(w))!;
    let out = (await res.json()) as Answer;
    assert.equal(res.status, 502);
    assert.deepEqual([out.submit!.ok, out.submit!.status], [false, "not_submitted"]);
    assert.match(out.error ?? "", /banner picture is not on the website yet/);
    assert.equal(w.state.submissions.length, 0);
    w.state.bannerOnline = true;
    // Sent: exactly the reminder, as a marketing template, with the banner, the wording and the tracked button.
    res = (await submit(w))!;
    out = (await res.json()) as Answer;
    assert.equal(res.status, 200);
    assert.deepEqual(out.submit, { ok: true, status: "submitted", detail: "Sent to Meta for approval." });
    assert.equal(out.whatsapp!.status, "submitted", "the screen shows the new status straight away");
    assert.equal(w.state.submissions.length, 1);
    const sent = w.state.submissions[0];
    assert.deepEqual([sent.name, sent.category, sent.language], ["mat_review_reminder", "MARKETING", "en_GB"]);
    assert.deepEqual(sent.components, reviewReminderTemplateDefinition().components);
    const [header, bodyPart, buttons] = sent.components;
    assert.deepEqual(header, { type: "HEADER", format: "IMAGE", example: { header_handle: ["https://www.myairporttaxini.co.uk/whatsapp/review-header.jpg"] } });
    assert.ok(bodyPart.text.startsWith("Hi {{1}} 👋") && bodyPart.text.includes("Reply STOP to opt out of review reminders."));
    assert.ok(!/5[\s-]?star|five[\s-]?star|discount|voucher|reward/i.test(bodyPart.text), "no star rating asked for, no reward offered");
    assert.deepEqual(buttons.buttons, [{ type: "URL", text: "Leave a review", url: "https://www.myairporttaxini.co.uk/review/?t={{1}}", example: ["https://www.myairporttaxini.co.uk/review/?t=abc123"] }]);
    // Pressed again (or by a second device): Meta already has it, so nothing is sent again.
    res = (await submit(w))!;
    out = (await res.json()) as Answer;
    assert.deepEqual([res.status, out.submit!.ok, out.submit!.status], [200, true, "submitted"]);
    assert.match(out.submit!.detail, /Already with Meta/);
    assert.equal(w.state.submissions.length, 1);
    // Submitting sent no message to anyone, and a reminder still cannot go by WhatsApp until Meta approves.
    assert.equal(w.whatsapps.length, 0);
    assert.equal(w.emails.length, 0);
    assert.equal((await owner(w, "/test-whatsapp", { confirm: true }))!.status, 409);
    // Meta refuses it: reported in plain words, with no phone number repeated, and it can be tried again.
    const w2 = makeWorld({ templateApproved: false });
    await settings(w2);
    w2.state.submitMode = "refused";
    res = (await submit(w2))!;
    out = (await res.json()) as Answer;
    assert.equal(res.status, 502);
    assert.deepEqual([out.submit!.ok, out.submit!.status], [false, "not_submitted"]);
    assert.match(out.error ?? "", /^Meta did not accept it\./);
    assert.ok(!/7700 900999/.test(out.error ?? ""), "a number in the provider's reply is not repeated");
    // The business WhatsApp not connected: nothing is attempted.
    const w3 = makeWorld({ templateApproved: false, whatsApp: false });
    res = (await submit(w3))!;
    out = (await res.json()) as Answer;
    assert.deepEqual([res.status, out.submit!.status], [502, "whatsapp_not_configured"]);
    assert.equal(w3.state.submissions.length + w3.state.bannerLookups, 0);
    // The existing template route still cannot submit it: it is not in that route's list.
    assert.ok(!allWhatsAppTemplateDefinitions().some((def) => def.name === (REVIEW_REMINDER_TEMPLATE as never)));
  });


  // -------------------------------------------------------------------------
  // From the independent review (19 Dec 2026)
  // -------------------------------------------------------------------------

  /** The email service refuses everything (rate limit or daily allowance) until restore() is called. */
  const refuseEmails = (w: World, body = '{"name":"rate_limit_exceeded","message":"Too many requests"}') => {
    const working = w.emailDeps.fetchImpl!;
    w.emailDeps.fetchImpl = (async () => new Response(body, { status: 429 })) as unknown as typeof fetch;
    return () => {
      w.emailDeps.fetchImpl = working;
    };
  };
  /** The Email Centre's own background run, which sends what it was holding. */
  const sweep = (w: World) => runEmailCentreSweep(w.env, w.emailDeps);
  const remindersOff = () => {
    const d = defaultReviewSequenceSettings();
    return { stages: { 1: d.stages[1], 2: { ...d.stages[2], enabled: false }, 3: { ...d.stages[3], enabled: false } } };
  };

  await ok("E21 a held review email gets the full last check before it leaves", async () => {
    {
      // The daily allowance runs out at 19:00. The Email Centre would try again just after midnight:
      // the email must wait for 09:00, and must not be looked at every ten minutes until then.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T17:00:00Z");
      const j = job();
      await complete(w, j);
      const restore = refuseEmails(w, '{"name":"daily_quota_exceeded","message":"You have reached your daily email sending quota"}');
      at("2027-01-11T19:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].status, "claimed", "handed to the Email Centre, outcome not known");
      restore();
      for (const t of ["2027-01-11T20:30:00Z", "2027-01-11T23:30:00Z", "2027-01-12T00:05:00Z", "2027-01-12T00:35:00Z"]) {
        at(t);
        await sweep(w);
        assert.equal(w.emails.length, 0, `nothing leaves at ${t}`);
      }
      const asked = w.sequences.use.requests;
      for (const t of ["2027-01-12T03:00:00Z", "2027-01-12T06:00:00Z", "2027-01-12T08:59:00Z"]) {
        at(t);
        await sweep(w);
      }
      assert.equal(w.emails.length, 0);
      assert.equal(w.sequences.use.requests, asked, "held until the sending hours start, not re-checked through the night");
      at("2027-01-12T09:00:30Z");
      await sweep(w);
      assert.equal(w.emails.length, 1, "sent when the sending hours start");
      at("2027-01-12T09:30:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[1].status, seq.stages[1].sentVia], ["sent", "email"]);
    }
    {
      // Rate-limited in the last minute of the sending hours: the retry minutes later is outside them.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T17:59:00Z");
      const j = job();
      await complete(w, j);
      const restore = refuseEmails(w);
      at("2027-01-11T19:59:30Z");
      await tick(w);
      restore();
      for (const t of ["2027-01-11T20:03:00Z", "2027-01-11T20:10:00Z", "2027-01-11T20:30:00Z", "2027-01-11T23:30:00Z", "2027-01-12T08:30:00Z"]) {
        at(t);
        await sweep(w);
        assert.equal(w.emails.length, 0, `nothing leaves at ${t}`);
      }
      at("2027-01-12T09:01:00Z");
      await sweep(w);
      assert.equal(w.emails.length, 1);
    }
    /** A first request held by the Email Centre at 12:00, then something changes, then the email service recovers. */
    const heldThen = async (change: (w: World, j: TrackingJobRecord) => Promise<unknown>, over: Partial<ReviewSequenceSettings> = remindersOff()) => {
      const w = makeWorld();
      await settings(w, over);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      const restore = refuseEmails(w);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].status, "claimed");
      at("2027-01-11T12:02:00Z");
      const result = await change(w, j);
      restore();
      for (const t of ["2027-01-11T12:10:00Z", "2027-01-11T12:40:00Z", "2027-01-11T13:40:00Z", "2027-01-11T15:40:00Z"]) {
        at(t);
        await sweep(w);
      }
      at("2027-01-11T16:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      return { w, j, result, seq: (await seqOf(w, j.paymentReference!)).seq! };
    };
    {
      // Nothing changes: the email goes as soon as the service recovers (it is inside the sending hours).
      const { w, seq } = await heldThen(async () => undefined);
      assert.equal(w.emails.length, 1);
      assert.equal(seq.stages[1].status, "sent");
    }
    {
      // "Cancel all pending reminders" with both reminders off (the state at go-live): the held email is not sent.
      const { w, seq, result } = await heldThen((w) => owner(w, "/cancel-pending", {}));
      assert.deepEqual(((await (result as Response).json()) as Record<string, any>).stopped, { sequences: 1, messages: 1 }, "the held email is counted as cancelled");
      assert.equal(w.emails.length, 0, "nothing reaches the customer after the cancel");
      assert.deepEqual([seq.status, seq.endReason, seq.stages[1].status], ["ended", "owner_cancelled", "cancelled"]);
    }
    {
      // The same with reminders on.
      const d = defaultReviewSequenceSettings();
      const { w, seq } = await heldThen((w) => owner(w, "/cancel-pending", {}), { stages: { 1: d.stages[1], 2: { ...d.stages[2], enabled: true }, 3: { ...d.stages[3], enabled: true } } });
      assert.equal(w.emails.length, 0);
      assert.deepEqual([seq.endReason, ...statuses(seq)], ["owner_cancelled", "cancelled", "cancelled", "cancelled"]);
    }
    {
      // The initial request is switched off while one is held: it is not sent.
      const { w, seq } = await heldThen(async (w) => {
        const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
        const s = structuredClone(view.settings);
        s.stages[1].enabled = false;
        return owner(w, "/settings", { settings: s });
      });
      assert.equal(w.emails.length, 0);
      assert.deepEqual([seq.status, seq.stages[1].status], ["ended", "cancelled"]);
    }
    {
      // One booking's messages cancelled, the emergency stop, and switching review automation off.
      for (const act of [
        (w: World, j: TrackingJobRecord) => owner(w, "/booking/cancel", { paymentReference: j.paymentReference, reason: "Customer asked" }),
        (w: World) => owner(w, "/emergency-stop", {}),
        (w: World) => owner(w, "/master", { enabled: false }),
        (w: World) => owner(w, "/engine", { engine: "legacy" }),
      ]) {
        const { w, seq } = await heldThen(act);
        assert.equal(w.emails.length, 0);
        assert.deepEqual([seq.status, seq.stages[1].status], ["ended", "cancelled"]);
      }
    }
    {
      // The booking is refunded, or cancelled, or the customer unsubscribes, while the email is held.
      const refunded = await heldThen((w, j) => saveTrackingJob(w.store as unknown as KVNamespace, { ...j, reviewSequenceAt: j.journeyCompletedAt, refundedAt: now().toISOString() } as TrackingJobRecord));
      assert.equal(refunded.w.emails.length, 0, "not sent after a refund");
      assert.deepEqual([refunded.seq.endReason, refunded.seq.stages[1].status], ["booking_refunded", "cancelled"]);
      const cancelled = await heldThen((w, j) => w.store.put(paidBookingRefKey(j.paymentReference!), JSON.stringify({ paymentReference: j.paymentReference, status: "cancelled", operationalStatus: "cancelled", cancelledAt: now().toISOString(), customerEmail: "sarah@example.com", customerName: "Sarah Example" })));
      assert.equal(cancelled.w.emails.length, 0, "not sent after a cancellation");
      assert.equal(cancelled.seq.endReason, "booking_cancelled");
      const unsubscribed = await heldThen((w) => unsubscribeMarketingEmail(w.store as unknown as KVNamespace, "sarah@example.com"));
      assert.equal(unsubscribed.w.emails.length, 0, "not sent after an unsubscribe");
      assert.equal(unsubscribed.seq.endReason, "opted_out");
    }
    {
      // A later stage held while that stage is switched off: skipped with the reason on record, and
      // the rest of the sequence carries on.
      const w = makeWorld();
      const d = defaultReviewSequenceSettings();
      await settings(w, { stages: { 1: d.stages[1], 2: { ...d.stages[2], enabled: false }, 3: { ...d.stages[3], enabled: true } } });
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 1);
      const restore = refuseEmails(w);
      at("2027-01-18T10:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[3].status, "claimed");
      const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
      const s = structuredClone(view.settings);
      s.stages[3].enabled = false;
      assert.equal((await owner(w, "/settings", { settings: s }))!.status, 200);
      restore();
      at("2027-01-18T10:20:00Z");
      await sweep(w);
      at("2027-01-18T11:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal(w.emails.length, 1, "the final reminder is not sent once it is switched off");
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[3].status, seq.stages[3].skipReason, seq.endReason], ["skipped", "stage_off", "finished"]);
    }
  });

  await ok("E22 a repeated WhatsApp failure report after the email fallback changes nothing", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    await showNotice(w);
    at("2027-01-11T10:00:00Z");
    const j = job();
    await complete(w, j);
    at("2027-01-11T12:00:30Z");
    await tick(w);
    at("2027-01-14T10:00:30Z");
    await tick(w);
    const sent = w.whatsapps[0];
    const failure = { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" };
    at("2027-01-14T10:01:00Z");
    await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, failure, w.deps);
    assert.equal(w.emails.length, 2, "the reminder went by email instead");
    // WhatsApp delivers the same report again (its webhooks are "at least once").
    for (const t of ["2027-01-14T10:01:05Z", "2027-01-14T11:00:00Z"]) {
      at(t);
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, failure, w.deps);
    }
    let seq = (await seqOf(w, j.paymentReference!)).seq!;
    assert.deepEqual([seq.stages[2].status, seq.stages[2].sentVia, seq.stages[2].delivery, seq.stages[2].failedAt ?? null], ["sent", "email", "accepted", null], "the email that went is not marked as failed");
    const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: seq.contactKeys });
    assert.equal(facts.emailFailedAt, null, "and the customer's email address is not retired");
    assert.ok(facts.whatsappFailedAt, "only WhatsApp is");
    assert.equal(w.emails.length, 2, "no third message");
    at("2027-01-18T10:00:30Z");
    assert.equal((await tick(w)).sent, 1, "the final reminder still goes");
    seq = (await seqOf(w, j.paymentReference!)).seq!;
    assert.deepEqual(statuses(seq), ["sent", "sent", "sent"]);
    at("2027-06-01T10:00:00Z");
    assert.deepEqual(await complete(w, job()), { started: true }, "and their next booking after the cooldown is asked as normal");
  });

  await ok("E23 today's sender: manual sends, a storage error at the claim, a journey already asked", async () => {
    clock.ms = Date.now();
    const todayUk = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
    const legacyEmails: string[] = [];
    const realFetch = globalThis.fetch;
    const useWorld = (w: World) => {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.resend.com/emails")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] };
          legacyEmails.push([body.to].flat().join(","));
          return Response.json({ id: `re_legacy_${legacyEmails.length}` });
        }
        return w.deps.fetchImpl!(input as string, init);
      }) as typeof fetch;
      return { ...w.env, BOOKING_FROM_EMAIL: "bookings@example.com" } as never;
    };
    const manualSend = (env: never, token: string, forceResend = false) =>
      handleReviewRequestSendRequest(new Request("https://worker.example/paid-bookings/review-request", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token, ...(forceResend ? { forceResend: true } : {}) }) }), env, null);
    const allDay = () => ({ sendFrom: "00:00", sendUntil: "23:59", engineSince: new Date(Date.now() - 10 * DAY).toISOString(), bookingNotice: { enabled: true, since: new Date(Date.now() - 10 * DAY).toISOString() } });
    try {
      {
        // The customer pressed "Stop review reminders". The existing "Send review request" button
        // on their booking must not send them another one.
        const w = makeWorld();
        const env = useWorld(w);
        await settings(w, allDay());
        const real = Date.now();
        clock.ms = real - 3 * HOUR;
        const j = job({ customerEmail: "optout@example.com", customerMobile: "07700 900811" });
        await complete(w, j);
        clock.ms = real - 30 * 60_000;
        assert.equal((await tick(w)).sent, 1);
        clock.ms = real - 10 * 60_000;
        assert.deepEqual(await (await publicPost(w, "/review/hit", { t: tokenIn(w.emails[0].html), a: "stop" })).json(), { ok: true });
        clock.ms = real;
        for (const force of [false, true]) {
          const res = await manualSend(env, j.token, force);
          assert.equal(res.status, 400, `refused${force ? " even as a resend" : ""}`);
          assert.match(String(((await res.json()) as { error: string }).error), /asked not to get review requests/);
        }
        assert.equal(legacyEmails.length, 0, "nothing was sent to a customer who opted out");

        // A journey the sequence looks after: the button does not add a second request by accident.
        clock.ms = real - 3 * HOUR;
        const k = job({ customerEmail: "owned@example.com", customerMobile: "07700 900812" });
        await complete(w, k);
        clock.ms = real;
        let res = await manualSend(env, k.token);
        assert.equal(res.status, 409);
        assert.equal(((await res.json()) as { sequenceOwned?: boolean }).sequenceOwned, true);
        assert.equal(legacyEmails.length, 0);
        // A deliberate extra copy is still possible, is on the booking's review history, and counts
        // as this customer's last review message (so the sequence's own request keeps its distance).
        res = await manualSend(env, k.token, true);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual([legacyEmails.length, legacyEmails[0].includes("owned@example.com")], [1, true]);
        const seq = (await seqOf(w, k.paymentReference!)).seq!;
        assert.ok(seq.events.some((e) => e.text === "Review email sent by you from the booking"));
        const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: seq.contactKeys });
        assert.ok(facts.lastMessageAt, "counted as a message to this customer");
        clock.ms = real + 5 * 60_000;
        const run = await tick(w);
        assert.deepEqual([run.sent, run.deferred], [0, 1], "the sequence's own first request waits a day after the copy sent by hand");
      }
      {
        // Never switched on: the manual send works exactly as today and the new store is never asked.
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = job({ customerEmail: "plain@example.com", customerMobile: "07700 900813" });
        await saveTrackingJob(w.store as unknown as KVNamespace, j);
        const res = await manualSend(env, j.token);
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(legacyEmails.filter((to) => to.includes("plain@example.com")).length, 1);
        assert.equal(w.sequences.use.requests, 0);
      }
      {
        // Today's automatic request: the storage read for the WhatsApp STOP marker fails once. The
        // request must still go (by email), and the job must not be left claimed with nothing sent.
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = job({ tripDate: todayUk, tripTime: "00:05", pickupAt: `${todayUk}T00:05`, journeyStatus: "en_route", journeyStartedAt: new Date(Date.now() - 600_000).toISOString(), journeyCompletedAt: undefined, customerEmail: "blip@example.com", customerMobile: "07700 900650" });
        await saveTrackingJob(w.store as unknown as KVNamespace, j);
        await w.store.put(`track:day:${j.tripDate}`, JSON.stringify([j.token]));
        const done = await handleJourneyTransitionRequest(new Request("https://worker.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token: j.token, action: "complete_journey" }) }), env, null);
        assert.equal(done.status, 200, await done.clone().text());
        const saved = (await getTrackingJob(w.store as unknown as KVNamespace, j.token))!;
        await saveTrackingJob(w.store as unknown as KVNamespace, { ...saved, reviewRequestDueAt: new Date(Date.now() - 60_000).toISOString() });
        const realGet = w.store.get.bind(w.store);
        let failed = 0;
        w.store.get = (async (key: string, type?: string) => {
          if (key.startsWith("whatsapp:optout:") && failed === 0) {
            failed += 1;
            throw new Error("KV GET failed: 503");
          }
          return realGet(key, type);
        }) as typeof w.store.get;
        const run = await processDueReviewRequests(env);
        assert.equal(failed, 1, "the read really failed");
        assert.equal(run.sent, 1, JSON.stringify(run));
        const after = (await getTrackingJob(w.store as unknown as KVNamespace, j.token))!;
        assert.ok(after.reviewRequestSentAt, "the request was sent");
        assert.equal(after.reviewRequestClaimedAt, undefined, "and no claim is left behind");
        assert.equal(legacyEmails.filter((to) => to.includes("blip@example.com")).length, 1);
        assert.equal(w.whatsapps.filter((m) => m.body.template?.name === "mat_review_request").length, 0, "the WhatsApp message is left out when the STOP marker cannot be read");
        assert.equal((await processDueReviewRequests(env)).sent, 0, "and it is not sent again");
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    {
      // Today's single request already went for this journey; the sequence is then switched on and
      // the journey is reopened and completed again. It is not asked a second time.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job({ reviewRequestScheduledAt: "2027-01-10T10:00:00.000Z", reviewRequestDueAt: "2027-01-10T12:00:00.000Z", reviewRequestSentAt: "2027-01-10T12:30:00.000Z" } as Partial<TrackingJobRecord>);
      assert.deepEqual(await complete(w, j), { started: false, reason: "already_requested" });
      assert.equal((await seqOf(w, j.paymentReference!)).noStart?.reason, "already_requested", "and the reason is on the booking's history");
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 0);
    }
  });

  await ok("E24 follow-up and housekeeping after a switch back; nothing starved or orphaned", async () => {
    {
      // Never used: the daily run asks the store nothing.
      const w = makeWorld();
      at("2027-01-11T05:30:00Z");
      assert.deepEqual(await runReviewDailyTasks(w.env, now()), { purged: false, counted: false });
      assert.equal(w.sequences.use.requests, 0);
    }
    {
      // (Third review, follow-up) Only the do-not-send list has been used and nothing was ever
      // saved: what the store keeps is still cleaned up on time.
      const w = makeWorld();
      at("2027-01-11T10:00:00Z");
      assert.equal((await ownerRaw(w, "/suppressions", { value: "listed@example.com", note: "Asked by phone" }))!.status, 200);
      assert.equal(await w.store.get("review:sequence:settings"), null, "no settings were saved");
      at("2027-01-12T05:30:00Z");
      assert.deepEqual(await runReviewDailyTasks(w.env, now()), { purged: true, counted: false });
    }
    {
      // Used, then switched back to today's request. Old records are still deleted on time, even
      // though the sequence is off and Google's own figure is not being read.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.equal((await owner(w, "/engine", { engine: "legacy" }))!.status, 200);
      assert.ok((await seqOf(w, j.paymentReference!)).seq);
      at("2027-06-01T12:00:00Z");
      assert.deepEqual(await runReviewDailyTasks(w.env, now()), { purged: false, counted: false }, "only in the 05:00 hour");
      at("2027-06-01T04:30:00Z"); // 05:30 UK in summer
      assert.deepEqual(await runReviewDailyTasks(w.env, now()), { purged: true, counted: false });
      assert.ok((await seqOf(w, j.paymentReference!)).seq, "kept while it is inside the retention time");
      at("2028-03-01T05:30:00Z");
      assert.deepEqual(await runReviewDailyTasks(w.env, now()), { purged: true, counted: false });
      assert.equal((await seqOf(w, j.paymentReference!)).seq, null, "deleted after the retention time, with the sequence off");
      assert.deepEqual(await (await publicPost(w, "/review/hit", { t: tokenIn(w.emails[0].html), a: "stop" })).json(), { ok: false }, "and its link token with it");
    }
    {
      // An email was held when the owner switched back to today's request. Its record is still
      // resolved by the hourly run, not left "outcome unknown" for good.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      const restore = refuseEmails(w);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      await owner(w, "/engine", { engine: "legacy" });
      restore();
      at("2027-01-11T12:20:00Z");
      await sweep(w);
      assert.equal(w.emails.length, 0);
      at("2027-01-11T13:00:00Z");
      assert.equal((await refreshReviewSequenceStatuses(w.env, w.deps)).updated, 1, "followed up although the sequence is now off");
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.stages[1].status, seq.email ?? null, seq.mobile ?? null], ["ended", "cancelled", null, null], "resolved, and it no longer holds the customer's address or number");
    }
    {
      // Seventy emails are still waiting for delivery news. A newer email whose outcome is unknown
      // must still be looked up: it is never crowded out.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T10:00:00Z");
      const many = Array.from({ length: 70 }, (_, i) => job({ customerEmail: `many${i}@example.com`, customerMobile: `07700 9005${String(i).padStart(2, "0")}` }));
      for (const j of many) await complete(w, j);
      at("2027-01-11T10:30:00Z");
      const last = job({ customerEmail: "newest@example.com", customerMobile: "07700 900599" });
      await complete(w, last);
      for (const t of ["2027-01-11T12:00:30Z", "2027-01-11T12:05:30Z", "2027-01-11T12:10:30Z"]) {
        at(t);
        await tick(w);
      }
      assert.equal(w.emails.length, 70);
      const restore = refuseEmails(w);
      at("2027-01-11T12:30:30Z");
      await tick(w);
      assert.equal((await seqOf(w, last.paymentReference!)).seq!.stages[1].status, "claimed");
      restore();
      at("2027-01-11T12:45:00Z");
      await sweep(w);
      assert.equal(w.emails.length, 71, "the Email Centre sent it once the service recovered");
      at("2027-01-11T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, last.paymentReference!)).seq!.stages[1].status, "sent", "its outcome is recorded");
    }
    {
      // Completed by mistake and reopened; the customer is then put on the do-not-send list; the
      // journey is completed again. Refused, and the earlier record is still whole and still listed.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T10:00:00Z");
      const j = job({ customerEmail: "reopened@example.com", customerMobile: "07700 900470" });
      await complete(w, j);
      await stopReviewSequence(w.env, { journeyToken: j.token }, "journey_reopened");
      await owner(w, "/suppressions", { value: "reopened@example.com", note: "Asked not to be contacted" });
      at("2027-01-11T11:00:00Z");
      assert.deepEqual(await complete(w, { ...j, journeyCompletedAt: now().toISOString() }), { started: false, reason: "suppressed" });
      const { seq } = await seqOf(w, j.paymentReference!);
      assert.deepEqual([seq!.status, seq!.endReason], ["ended", "journey_reopened"]);
      const recent = (await (await owner(w, "/recent"))!.json()) as { items: Array<{ id: string }> };
      assert.ok(recent.items.some((item) => item.id === seq!.id), "still in the owner's list, not orphaned");
    }
  });

  await ok("E25 WhatsApp failure news outside the sending hours, and news that arrives early", async () => {
    {
      // The reminder is accepted at 19:55 and WhatsApp reports at 20:30 that it could not be
      // delivered. The email goes instead, but not at night: when the sending hours start.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T19:55:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-12T09:00:30Z");
      await tick(w);
      at("2027-01-14T19:55:30Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 1);
      const sent = w.whatsapps[0];
      at("2027-01-14T20:30:00Z");
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      assert.equal(w.emails.length, 1, "nothing is sent at 20:30");
      let seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].status, seq.stages[2].channel, seq.stages[2].dueAt, seq.stages[2].fallbackReason], ["scheduled", "email", "2027-01-15T09:00:00.000Z", "whatsapp_failed"]);
      at("2027-01-14T23:00:00Z");
      await tick(w);
      assert.equal(w.emails.length, 1);
      at("2027-01-15T09:00:30Z");
      assert.equal((await tick(w)).sent, 1, "sent by email when the sending hours start");
      assert.equal(w.emails.length, 2);
      seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].status, seq.stages[2].sentVia, seq.stages[2].fallbackReason], ["sent", "email", "whatsapp_failed"]);
      at("2027-01-15T09:05:00Z");
      const report = ((await (await owner(w, "/report?days=30"))!.json()) as Record<string, any>).report;
      assert.equal(report.emailFallbacks, 1);
      // A second report about the old WhatsApp message changes nothing.
      await recordReviewWhatsAppStatus(w.env, { id: sent.id, status: "failed", to: sent.to, timestamp: 0 }, { id: sent.id, to: sent.to, timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].delivery, "accepted");
    }
    {
      // WhatsApp's failure report overtakes the save of the send it is about. It is kept, and
      // applied the moment that send is recorded, so the email fallback still happens.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:00Z");
      const early = `wamid.CHECK${w.whatsapps.length + 1}`;
      await recordReviewWhatsAppStatus(w.env, { id: early, status: "failed", to: "447700900123", timestamp: 0 }, { id: early, to: "447700900123", timestamp: 0, code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(w.whatsapps[0].id, early, "the send the early report was about");
      let seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].status, seq.stages[2].channel, seq.stages[2].fallbackReason], ["scheduled", "email", "whatsapp_failed"]);
      at("2027-01-14T10:05:30Z");
      assert.equal((await tick(w)).sent, 1);
      assert.equal(w.emails.length, 2, "the reminder went by email instead");
      seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[2].status, seq.stages[2].sentVia], ["sent", "email"]);
    }
  });

  await ok("E26 STOP for everyone; opt-outs and \"reviewed\" marks can be undone by the owner", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T09:00:00Z");
    await showNotice(w);
    const optOuts = async () => ((await (await owner(w, "/report?days=30"))!.json()) as Record<string, any>).report.optOuts.total;
    // A number that has never had a review message replies STOP (to something else). It is honoured
    // for review requests too, but it is not a review opt-out in the figures, and the review
    // confirmation is not sent: the assistant answers it as it always has.
    assert.equal(await handleReviewWhatsAppReply(w.env, "447700900777", "STOP", w.deps), false);
    assert.equal(w.whatsapps.length, 0);
    assert.equal(await optOuts(), 0);
    at("2027-01-11T10:00:00Z");
    assert.deepEqual(await complete(w, job({ customerEmail: "other@example.com", customerMobile: "07700 900777" })), { started: false, reason: "opted_out" });
    // STOP on WhatsApp when the only review message so far was an email: the sequence stops (so it
    // counts), but the review confirmation is still not sent, because no review reminder went there.
    const j = job();
    await complete(w, j);
    at("2027-01-11T12:00:30Z");
    await tick(w);
    assert.equal(w.emails.length, 1);
    assert.equal(await handleReviewWhatsAppReply(w.env, "447700900123", "Stop", w.deps), false);
    assert.equal(w.whatsapps.length, 0, "no review confirmation: the last review message was an email");
    assert.equal((await seqOf(w, j.paymentReference!)).seq!.endReason, "opted_out");
    at("2027-01-11T12:05:00Z");
    assert.equal(await optOuts(), 1, "it stopped a running sequence, so it is counted");

    // Undoing an opt-out, at the customer's own request.
    const w2 = makeWorld();
    await settings(w2, remindersOff());
    at("2027-02-01T10:00:00Z");
    const a = job({ customerEmail: "mistake@example.com", customerMobile: "07700 900480" });
    await complete(w2, a);
    at("2027-02-01T12:00:30Z");
    await tick(w2);
    await publicPost(w2, "/review/hit", { t: tokenIn(w2.emails[0].html), a: "stop" });
    at("2027-06-01T10:00:00Z");
    assert.deepEqual(await complete(w2, job({ customerEmail: "mistake@example.com", customerMobile: "07700 900480" })), { started: false, reason: "opted_out" });
    assert.equal((await owner(w2, "/opt-out/undo", { value: "mistake@example.com" }))!.status, 400, "needs the owner's confirmation");
    assert.equal((await owner(w2, "/opt-out/undo", { value: "nobody@example.com", confirm: true }))!.status, 404);
    assert.equal((await owner(w2, "/opt-out/undo", { value: "not an address", confirm: true }))!.status, 400);
    assert.equal((await owner(w2, "/opt-out/undo", { value: "mistake@example.com", confirm: true }))!.status, 200);
    at("2027-06-02T10:00:00Z");
    assert.deepEqual(await complete(w2, job({ customerEmail: "mistake@example.com", customerMobile: "07700 900480" })), { started: true }, "asked again after the undo");
    // A spam complaint is never undone.
    at("2027-06-02T12:00:30Z");
    await tick(w2);
    await handleResendEmailEvents(signedEvent("email.complained", w2.resendIds.get(w2.emails[w2.emails.length - 1].key)!), w2.env, w2.emailDeps);
    at("2027-06-02T13:00:00Z");
    await refreshReviewSequenceStatuses(w2.env, w2.deps);
    const refusedUndo = await owner(w2, "/opt-out/undo", { value: "mistake@example.com", confirm: true });
    assert.equal(refusedUndo!.status, 409);
    assert.match(String(((await refusedUndo!.json()) as { error: string }).error), /spam/);

    // "Mark as reviewed" pressed on the wrong booking: it can be taken back.
    const w3 = makeWorld();
    await settings(w3, remindersOff());
    at("2027-03-01T10:00:00Z");
    const b = job({ customerEmail: "wrong@example.com", customerMobile: "07700 900481" });
    await complete(w3, b);
    let res = await owner(w3, "/booking/reviewed", { paymentReference: b.paymentReference });
    assert.equal(((await res!.json()) as { sequence: Record<string, any> }).sequence.endReason, "already_reviewed");
    res = await owner(w3, "/booking/reviewed", { paymentReference: b.paymentReference, undo: true });
    const undone = ((await res!.json()) as { sequence: Record<string, any> }).sequence;
    assert.ok(undone.events.some((e: { text: string }) => e.text === "Marked as reviewed by you") && undone.events.some((e: { text: string }) => e.text === "\"Reviewed\" mark removed by you"), "both steps are on the history");
    at("2027-07-01T10:00:00Z");
    assert.deepEqual(await complete(w3, job({ customerEmail: "wrong@example.com", customerMobile: "07700 900481" })), { started: true }, "their next booking after the cooldown is asked");
  });

  await ok("E27 a sequence that could not start is started by the hourly run", async () => {
    const w = makeWorld();
    await settings(w, remindersOff());
    at("2027-01-11T10:00:00Z");
    const ns = w.env.REVIEW_SEQUENCES as unknown as { get: (id: string) => { fetch: (url: string, init?: RequestInit) => Promise<Response> } };
    const realGet = ns.get.bind(ns);
    let failing = true;
    ns.get = (id: string) => {
      const stub = realGet(id);
      return {
        fetch: async (url: string, init?: RequestInit) => {
          if (failing && String(url).endsWith("/start")) throw new Error("Durable Object is overloaded");
          return stub.fetch(url, init);
        },
      };
    };
    const j = job();
    assert.deepEqual(await complete(w, j), { started: false, reason: "error" });
    const note = `${REVIEW_START_RETRY_PREFIX}${j.token}`;
    assert.ok(w.store.map.has(note), "noted to be tried again");
    const puts: string[] = [];
    const realPut = w.store.put.bind(w.store);
    w.store.put = (async (key: string, value: string) => {
      puts.push(key);
      return realPut(key, value);
    }) as typeof w.store.put;
    // Still failing an hour later: the note stays, and is not renewed (the tries end after two days).
    at("2027-01-11T11:00:00Z");
    await refreshReviewSequenceStatuses(w.env, w.deps);
    assert.ok(w.store.map.has(note));
    assert.equal(puts.filter((k) => k === note).length, 0, "not written again");
    assert.equal((await seqOf(w, j.paymentReference!)).seq, null);
    // Storage recovers: the next hourly run starts it, in time for the first request.
    failing = false;
    at("2027-01-11T11:30:00Z");
    await refreshReviewSequenceStatuses(w.env, w.deps);
    assert.ok(!w.store.map.has(note), "the note is cleared");
    assert.equal((await seqOf(w, j.paymentReference!)).seq?.status, "active");
    at("2027-01-11T12:00:30Z");
    assert.equal((await tick(w)).sent, 1);
    assert.equal(w.emails.length, 1);
    // A journey that is no longer completed when its turn comes is dropped.
    const gone = job({ customerEmail: "gone@example.com", customerMobile: "07700 900490" });
    await saveTrackingJob(w.store as unknown as KVNamespace, { ...gone, journeyStatus: "idle", journeyCompletedAt: undefined });
    await realPut(`${REVIEW_START_RETRY_PREFIX}${gone.token}`, "1");
    await refreshReviewSequenceStatuses(w.env, w.deps);
    assert.ok(!w.store.map.has(`${REVIEW_START_RETRY_PREFIX}${gone.token}`));
    assert.equal((await seqOf(w, gone.paymentReference!)).seq, null);
    {
      // (Third review, follow-up) A failure while following up handed-over emails does not hold a
      // waiting start back: the retry runs on its own.
      const w2 = makeWorld();
      await settings(w2, remindersOff());
      at("2027-03-01T10:00:00Z");
      const ns2 = w2.env.REVIEW_SEQUENCES as unknown as { get: (id: string) => { fetch: (url: string, init?: RequestInit) => Promise<Response> } };
      const realGet2 = ns2.get.bind(ns2);
      let failStart = true;
      let failFollowUp = false;
      ns2.get = (id: string) => {
        const stub = realGet2(id);
        return {
          fetch: async (url: string, init?: RequestInit) => {
            if (failStart && String(url).endsWith("/start")) throw new Error("Durable Object is overloaded");
            if (failFollowUp && String(url).endsWith("/claimed")) throw new Error("Durable Object is overloaded");
            return stub.fetch(url, init);
          },
        };
      };
      const k = job({ customerEmail: "held-back@example.com", customerMobile: "07700 900941" });
      assert.deepEqual(await complete(w2, k), { started: false, reason: "error" });
      failStart = false;
      failFollowUp = true;
      at("2027-03-01T11:00:00Z");
      await refreshReviewSequenceStatuses(w2.env, w2.deps);
      failFollowUp = false;
      assert.equal((await seqOf(w2, k.paymentReference!)).seq?.status, "active", "started although the follow-up itself failed that hour");
      assert.ok(!w2.store.map.has(`${REVIEW_START_RETRY_PREFIX}${k.token}`));
    }
  });

  await ok("E28 Meta: a rejected template and the templates switch; a link visit costs nothing until first use", async () => {
    {
      const w = makeWorld({ templateApproved: false });
      await settings(w);
      w.state.templateWithMeta = "REJECTED";
      const res = await owner(w, "/submit-template", { confirm: true });
      assert.equal(res!.status, 502, "a rejected template is not reported as waiting with Meta");
      const body = (await res!.json()) as Record<string, any>;
      assert.equal(body.submit.status, "rejected");
      assert.match(body.error, /rejected/);
      assert.equal(w.state.submissions.length, 0, "and the same wording is not sent again");
    }
    {
      // WhatsApp template messages switched off for the whole business: the paid test respects it.
      const w = makeWorld();
      await settings(w);
      (w.env as Record<string, unknown>).WHATSAPP_TEMPLATES_ENABLED = "false";
      const res = await owner(w, "/test-whatsapp", { confirm: true });
      assert.equal(res!.status, 409);
      assert.equal(w.whatsapps.length, 0);
      assert.equal(((await (await owner(w, ""))!.json()) as Record<string, any>).whatsappTemplatesEnabled, false);
    }
    {
      // Never switched on: a visit with a well-formed (made-up) token asks the store nothing.
      const w = makeWorld();
      const res = await publicPost(w, "/review/hit", { t: "ABCDEFGHIJKLMNOPQRSTUVWX" });
      assert.deepEqual(await res.json(), { ok: true, url: "https://g.page/r/CbzkRdTv-0hNEBM/review" });
      assert.deepEqual(await (await publicPost(w, "/review/hit", { t: "ABCDEFGHIJKLMNOPQRSTUVWX", a: "stop" })).json(), { ok: false });
      assert.equal(w.sequences.use.requests, 0);
    }
  });

  await ok("E29 settings: stale screens, storage errors, unchanged settings, the website gate", async () => {
    const w = makeWorld();
    await settings(w);
    at("2027-01-11T10:00:00Z");
    const screen = (await (await owner(w, ""))!.json()) as Record<string, any>;
    assert.equal(typeof screen.version, "string");
    // A save with no version (or a made-up one) is refused.
    assert.equal((await ownerRaw(w, "/settings", { settings: screen.settings }))!.status, 409);
    assert.equal((await ownerRaw(w, "/settings", { version: "old", settings: screen.settings }))!.status, 409);
    // Review automation is switched off on another device. This phone still shows it on, and the
    // owner changes something unrelated and saves: refused, and automation stays off.
    assert.equal((await owner(w, "/master", { enabled: false }))!.status, 200);
    const stale = structuredClone(screen.settings);
    stale.cooldownDays = 30;
    const refused = await ownerRaw(w, "/settings", { version: screen.version, settings: stale });
    assert.equal(refused!.status, 409);
    const refusedBody = (await refused!.json()) as Record<string, any>;
    assert.deepEqual([refusedBody.stale, refusedBody.ok, refusedBody.masterEnabled, refusedBody.settings.cooldownDays], [true, false, false, 90], "nothing saved, and the answer carries the settings as they really are");
    assert.match(refusedBody.error, /changed somewhere else/);
    // With the fresh screen the same change saves.
    const saved = await ownerRaw(w, "/settings", { version: refusedBody.version, settings: stale });
    assert.equal(saved!.status, 200);
    const after = (await saved!.json()) as Record<string, any>;
    assert.deepEqual([after.settings.cooldownDays, after.masterEnabled], [30, false], "the unrelated change is saved and automation is still off");
    assert.notEqual(after.version, refusedBody.version, "and the version moves on");
    // The initial delay and the review link live with the existing Post-journey settings. A save
    // that does not change them does not rewrite those settings.
    const writes: string[] = [];
    const realPut = w.store.put.bind(w.store);
    w.store.put = (async (key: string, value: string) => {
      writes.push(key);
      return realPut(key, value);
    }) as typeof w.store.put;
    const unchanged = structuredClone(after.settings);
    unchanged.sendUntil = "19:00";
    assert.equal((await ownerRaw(w, "/settings", { version: after.version, settings: unchanged, reviewUrl: after.reviewUrl }))!.status, 200);
    assert.deepEqual(writes, ["review:sequence:settings"], "only the sequence settings were written");
    writes.length = 0;
    const view2 = (await (await owner(w, ""))!.json()) as Record<string, any>;
    const slower = structuredClone(view2.settings);
    slower.stages[1].delayHours = 3;
    assert.equal((await ownerRaw(w, "/settings", { version: view2.version, settings: slower }))!.status, 200);
    assert.ok(writes.some((k) => k !== "review:sequence:settings"), "a changed delay is saved where the delay has always been kept");
    w.store.put = realPut as typeof w.store.put;
    // Storage cannot be read for a moment while a save, the engine switch or a restore is made:
    // nothing is written, and the sequence is not silently switched off.
    const realGet = w.store.get.bind(w.store);
    let failNext = 0;
    w.store.get = (async (key: string, type?: string) => {
      if (key === "review:sequence:settings" && failNext > 0) {
        failNext -= 1;
        throw new Error("KV GET failed: 503");
      }
      return realGet(key, type);
    }) as typeof w.store.get;
    const view3 = (await (await owner(w, ""))!.json()) as Record<string, any>;
    for (const act of [() => ownerRaw(w, "/settings", { version: view3.version, settings: view3.settings }), () => ownerRaw(w, "/restore-defaults", {}), () => ownerRaw(w, "/engine", { engine: "legacy" })]) {
      failNext = 1;
      const res = await act();
      assert.equal(res!.status, 500);
      assert.match(String(((await res!.json()) as { error: string }).error), /Nothing was changed/);
      failNext = 0;
      forgetReviewSettingsMemo();
      assert.equal(await reviewSequenceEngineOn(w.env), true, "the sequence is still on");
    }
    w.store.get = realGet as typeof w.store.get;

    // The booking-form line. Until the website itself shows it, it cannot be switched on, the public
    // answer says it is off, and nothing sent to the record route is kept.
    const off = makeWorld({ noticeOnWebsite: false });
    await settings(off, { bookingNotice: { enabled: false, since: null } });
    const offView = (await (await owner(off, ""))!.json()) as Record<string, any>;
    assert.equal(offView.bookingNoticeOnWebsite, false);
    const wantOn = structuredClone(offView.settings);
    wantOn.bookingNotice = { enabled: true };
    const gate = await owner(off, "/settings", { settings: wantOn });
    assert.equal(gate!.status, 409);
    assert.match(String(((await gate!.json()) as { error: string }).error), /not on the website yet/);
    // Even if a saved setting says on (an older save), the website gate still decides.
    await settings(off, { bookingNotice: { enabled: true, since: "2027-01-01T00:00:00.000Z" } });
    const config = await handleReviewSequenceRequest(new Request("https://worker.example/review/config"), off.env, null, off.deps);
    assert.equal(((await config!.json()) as { notice: boolean }).notice, false);
    const before = off.sequences.use.requests;
    assert.deepEqual(await (await publicPost(off, "/review/notice", { email: "someone@example.com", mobile: "07700 900491", noThanks: true })).json(), { ok: true, recorded: false });
    assert.equal(off.sequences.use.requests, before, "nothing reaches the store");
    // Reminders need the line, so with it off a sequence plans the first request only.
    at("2027-02-01T10:00:00Z");
    const j = job({ customerEmail: "someone@example.com", customerMobile: "07700 900491" });
    await complete(off, j);
    const planned = (await seqOf(off, j.paymentReference!)).seq!;
    assert.deepEqual([planned.noticeShown, ...statuses(planned), planned.stages[2].skipReason], [false, "scheduled", "off", "off", "no_notice"]);
  });

  // -------------------------------------------------------------------------
  // From the second independent review (19 Dec 2026)
  // -------------------------------------------------------------------------

  /** Reads of the saved review settings fail (after `after` good ones) until restore() is called. */
  const failSettingsReads = (w: World, after = 0) => {
    const realGet = w.store.get.bind(w.store);
    let seen = 0;
    w.store.get = (async (key: string, type?: string) => {
      if (key === "review:sequence:settings") {
        seen += 1;
        if (seen > after) throw new Error("KV GET failed: 503");
      }
      return realGet(key, type);
    }) as typeof w.store.get;
    return () => {
      w.store.get = realGet;
    };
  };
  const savedSettings = async (w: World) => (await new MemoryKvReader(w).get()) as Record<string, any> | null;
  /** The two dates today's sender goes by, each under its own key (saving settings never rewrites them). */
  const storeUsedMark = (w: World) => w.store.get("review:sequence:store-used") as Promise<string | null>;
  const notBeforeMark = (w: World) => w.store.get("review:sequence:not-before") as Promise<string | null>;

  await ok("E30 today's mode as it goes live: the do-not-send list, a stop that really cancels, storage errors", async () => {
    // Today's sender reads the real clock, so this group runs at the real time.
    clock.ms = Date.now();
    const todayUk = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
    const legacyEmails: string[] = [];
    const realFetch = globalThis.fetch;
    const useWorld = (w: World) => {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.resend.com/emails")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] };
          legacyEmails.push([body.to].flat().join(","));
          return Response.json({ id: `re_legacy_${legacyEmails.length}` });
        }
        return w.deps.fetchImpl!(input as string, init);
      }) as typeof fetch;
      return { ...w.env, BOOKING_FROM_EMAIL: "bookings@example.com" } as never;
    };
    const customerEmailsTo = (address: string) => legacyEmails.filter((to) => to.includes(address)).length;
    const live = (over: Partial<TrackingJobRecord> = {}) =>
      job({ tripDate: todayUk, tripTime: "00:05", pickupAt: `${todayUk}T00:05`, journeyStatus: "en_route", journeyStartedAt: new Date(Date.now() - 600_000).toISOString(), journeyCompletedAt: undefined, ...over });
    const kv = (w: World) => w.store as unknown as KVNamespace;
    /** Seeded, completed through the real handler, and its request made due. */
    const completedAndDue = async (w: World, env: never, over: Partial<TrackingJobRecord>) => {
      const record = live(over);
      await saveTrackingJob(kv(w), record);
      const key = `track:day:${record.tripDate}`;
      const existing = ((await w.store.get(key, "json")) as string[] | null) ?? [];
      await w.store.put(key, JSON.stringify([...existing, record.token]));
      const res = await handleJourneyTransitionRequest(new Request("https://worker.example/driver/journey", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token: record.token, action: "complete_journey" }) }), env, null);
      assert.equal(res.status, 200, await res.clone().text());
      const saved = (await getTrackingJob(kv(w), record.token))!;
      assert.equal(saved.reviewSequenceAt, undefined, "today's sender looks after this journey");
      await saveTrackingJob(kv(w), { ...saved, reviewRequestDueAt: new Date(Date.now() - 60_000).toISOString() });
      return record;
    };
    const manualSend = (env: never, token: string) =>
      handleReviewRequestSendRequest(new Request("https://worker.example/paid-bookings/review-request", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ token }) }), env, null);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 12));
    /** The owner's screen, at the real time. */
    const ownerNow = (w: World, path: string, body?: unknown) => {
      clock.ms = Date.now();
      return ownerRaw(w, path, body);
    };
    try {
      // --- A. The do-not-send list, with nothing else ever switched on. ---
      {
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        assert.equal(await savedSettings(w), null, "nothing has ever been saved");
        const add = await ownerNow(w, "/suppressions", { value: "never@example.com", note: "Asked by phone not to be contacted" });
        assert.equal(add!.status, 200);
        assert.ok(await storeUsedMark(w), "the list is marked as in use");
        assert.equal(await savedSettings(w), null, "and the settings themselves are still untouched");
        const blocked = await completedAndDue(w, env, { customerEmail: "never@example.com", customerMobile: "07700 900901" });
        await completedAndDue(w, env, { customerEmail: "asked@example.com", customerMobile: "07700 900902" });
        const run = await processDueReviewRequests(env);
        assert.equal(run.sent, 1, JSON.stringify(run));
        assert.equal(customerEmailsTo("asked@example.com"), 1, "everyone else is asked as today");
        assert.equal(customerEmailsTo("never@example.com"), 0, "a customer on the do-not-send list gets no review email");
        assert.equal(w.whatsapps.filter((m) => m.to === "447700900901").length, 0, "and no review WhatsApp");
        assert.equal((await processDueReviewRequests(env)).sent, 0, "on later runs too");
        const byHand = await manualSend(env, blocked.token);
        assert.equal(byHand.status, 400, "the Send review request button refuses too");
        assert.match(String(((await byHand.json()) as { error: string }).error), /do-not-send list/);
        assert.equal(customerEmailsTo("never@example.com"), 0);
        // Listed by mobile number: found although the booking has an email the list has never seen.
        await ownerNow(w, "/suppressions", { value: "07700 900903", note: "Wrong number complaint" });
        await completedAndDue(w, env, { customerEmail: "other-address@example.com", customerMobile: "+44 7700 900903" });
        assert.equal((await processDueReviewRequests(env)).sent, 0);
        assert.equal(customerEmailsTo("other-address@example.com"), 0);
        // Taken off the list: asked at the next run.
        const list = ((await (await ownerNow(w, "/suppressions"))!.json()) as { items: Array<{ key: string; label: string }> }).items;
        await ownerNow(w, "/suppressions", { remove: true, key: list.find((item) => item.label === "never@example.com")!.key });
        assert.equal((await processDueReviewRequests(env)).sent, 1);
        assert.equal(customerEmailsTo("never@example.com"), 1);
      }
      // --- B. Emergency stop in today's mode: cancelled for good, no catch-up when switched back on. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const waiting = await completedAndDue(w, env, { customerEmail: "waiting@example.com", customerMobile: "" });
        await pause();
        const stop = await ownerNow(w, "/emergency-stop", {});
        const stopped = (await stop!.json()) as Record<string, any>;
        assert.deepEqual([stop!.status, stopped.masterEnabled, stopped.stopped], [200, false, { sequences: 0, messages: 0 }]);
        const stoppedAt = (await notBeforeMark(w))!;
        assert.ok(stoppedAt, "the moment of the stop is kept");
        assert.equal(await savedSettings(w), null, "in its own place: the settings are still untouched");
        assert.equal((await processDueReviewRequests(env)).sent, 0, "nothing while automation is off");
        // A journey completed while automation is off.
        await pause();
        const whileOff = await completedAndDue(w, env, { customerEmail: "whileoff@example.com", customerMobile: "" });
        await pause();
        const on = await ownerNow(w, "/master", { enabled: true });
        assert.deepEqual([on!.status, ((await on!.json()) as Record<string, any>).masterEnabled], [200, true]);
        assert.ok((await notBeforeMark(w))! > stoppedAt, "switching back on moves the date forward");
        const afterOn = await processDueReviewRequests(env);
        assert.equal(afterOn.sent, 0, JSON.stringify(afterOn));
        assert.equal(legacyEmails.length, 0, "switching back on brings no catch-up: not the request that was waiting, nor the journey completed while off");
        // Each booking says why, once.
        for (const j of [waiting, whileOff]) {
          const after = (await getTrackingJob(kv(w), j.token))!;
          assert.deepEqual([after.reviewRequestLastError, Boolean(after.reviewRequestFailedAt), after.reviewRequestSentAt, after.reviewRequestClaimedAt], [REVIEW_STOPPED_NOTE, true, undefined, undefined]);
        }
        const noted = JSON.stringify(await getTrackingJob(kv(w), waiting.token));
        assert.equal((await processDueReviewRequests(env)).sent, 0);
        assert.equal(JSON.stringify(await getTrackingJob(kv(w), waiting.token)), noted, "the note is written once, not every hour");
        // A journey completed after automation is back on is asked as usual.
        await pause();
        await completedAndDue(w, env, { customerEmail: "fresh@example.com", customerMobile: "" });
        const later = await processDueReviewRequests(env);
        assert.equal(later.sent, 1, JSON.stringify(later));
        assert.equal(customerEmailsTo("fresh@example.com"), 1);
        // The owner can still ask a cancelled journey by hand.
        const byHand = await manualSend(env, waiting.token);
        assert.equal(byHand.status, 200, await byHand.clone().text());
        assert.equal(customerEmailsTo("waiting@example.com"), 1);
      }
      // --- C. The screen's own switch, off then on, does the same. The older Post-journey card is unchanged. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        await completedAndDue(w, env, { customerEmail: "switch@example.com", customerMobile: "" });
        await pause();
        const version = ((await (await ownerNow(w, ""))!.json()) as Record<string, any>).version as string;
        const off = (await (await ownerNow(w, "/master", { enabled: false }))!.json()) as Record<string, any>;
        assert.equal(off.masterEnabled, false);
        assert.ok(await notBeforeMark(w));
        assert.equal(off.version, version.replace("|on|", "|off|"), "only the switch moved in the screen's version");
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        assert.equal((await processDueReviewRequests(env)).sent, 0);
        assert.equal(legacyEmails.length, 0);
      }
      // --- D. The review settings cannot be read for one run: nothing is sent that hour, then it goes. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = await completedAndDue(w, env, { customerEmail: "blip2@example.com", customerMobile: "" });
        const restore = failSettingsReads(w);
        const held = await processDueReviewRequests(env);
        restore();
        assert.deepEqual([held.sent, legacyEmails.length], [0, 0], "nothing is sent on a guess");
        assert.equal((await getTrackingJob(kv(w), j.token))!.reviewRequestClaimedAt, undefined, "and nothing is left claimed");
        assert.equal((await processDueReviewRequests(env)).sent, 1, "the next run sends it");
      }
      // --- E. The list is in use but cannot be read: held for that hour, and the button says so. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        await ownerNow(w, "/suppressions", { value: "someone@example.com", note: "Asked not to be contacted" });
        const j = await completedAndDue(w, env, { customerEmail: "held@example.com", customerMobile: "" });
        const down = { ...(env as unknown as Record<string, unknown>), REVIEW_SEQUENCES: { idFromName: (name: string) => name, get: () => ({ fetch: async () => { throw new Error("Durable Object is overloaded"); } }) } } as never;
        const run = await processDueReviewRequests(down);
        assert.deepEqual([run.sent, legacyEmails.length], [0, 0]);
        const after = (await getTrackingJob(kv(w), j.token))!;
        assert.deepEqual([after.reviewRequestClaimedAt, after.reviewRequestSentAt], [undefined, undefined], "nothing was claimed or sent");
        const byHand = await manualSend(down, j.token);
        assert.equal(byHand.status, 503);
        assert.match(String(((await byHand.json()) as { error: string }).error), /could not be checked/);
        assert.equal(legacyEmails.length, 0);
        assert.equal((await processDueReviewRequests(env)).sent, 1, "it goes at the next run, once the list can be read");
      }
      // --- F. (Third review) A "No thanks" outlives the booking-form line being switched off again,
      //        and neither date can be lost to a save of the settings. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        clock.ms = Date.now();
        let view = (await (await ownerRaw(w, ""))!.json()) as Record<string, any>;
        const lineOn = structuredClone(view.settings);
        lineOn.bookingNotice = { enabled: true };
        assert.equal((await ownerRaw(w, "/settings", { version: view.version, settings: lineOn }))!.status, 200);
        assert.ok(await storeUsedMark(w), "marked as in use the moment the line is first switched on");
        assert.deepEqual(await (await publicPost(w, "/review/notice", { email: "saidno@example.com", mobile: "07700 900931", noThanks: true })).json(), { ok: true, recorded: true });
        view = (await (await ownerRaw(w, ""))!.json()) as Record<string, any>;
        const lineOff = structuredClone(view.settings);
        lineOff.bookingNotice = { enabled: false };
        assert.equal((await ownerRaw(w, "/settings", { version: view.version, settings: lineOff }))!.status, 200);
        await completedAndDue(w, env, { customerEmail: "saidno@example.com", customerMobile: "07700 900931" });
        assert.equal((await processDueReviewRequests(env)).sent, 0, "the line is off again, the \"No thanks\" still stands");
        assert.equal(customerEmailsTo("saidno@example.com"), 0);
        // A stop, then the settings record is rewritten whole by something that never saw either date
        // (a save racing the stop). Neither date is in that record, so neither can be lost.
        await pause();
        await ownerNow(w, "/emergency-stop", {});
        await saveReviewSequenceSettings(kv(w), defaultReviewSequenceSettings());
        assert.ok((await storeUsedMark(w)) && (await notBeforeMark(w)), "both dates survive a rewrite of the settings");
        await completedAndDue(w, env, { customerEmail: "afterstop@example.com", customerMobile: "" });
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        const run = await processDueReviewRequests(env);
        assert.deepEqual([run.sent, legacyEmails.length], [0, 0], "no catch-up, and the customer who said no is still not asked");
        // Restore defaults and a later save leave them alone too.
        await ownerNow(w, "/restore-defaults", {});
        assert.ok((await storeUsedMark(w)) && (await notBeforeMark(w)));
      }
      // --- G. (Third review) The note on a cancelled booking is never written over something that
      //        happened to it during the same run (here: the owner sends its request by hand). ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = await completedAndDue(w, env, { customerEmail: "byhand@example.com", customerMobile: "" });
        await pause();
        await ownerNow(w, "/emergency-stop", {});
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        // The hourly run has already read this booking (its copy says "not sent") when the owner's
        // manual send lands, just before the run would write its note.
        const realGet = w.store.get.bind(w.store);
        let readsOfBooking = 0;
        let sentByHand = false;
        w.store.get = (async (key: string, type?: string) => {
          if (key.includes(j.token) && !key.startsWith("track:day:")) {
            readsOfBooking += 1;
            if (readsOfBooking === 2 && !sentByHand) {
              sentByHand = true;
              w.store.get = realGet;
              const res = await manualSend(env, j.token);
              assert.equal(res.status, 200, await res.clone().text());
            }
          }
          return realGet(key, type);
        }) as typeof w.store.get;
        await processDueReviewRequests(env);
        w.store.get = realGet;
        assert.equal(sentByHand, true, "the manual send really landed between the run's read and its write");
        const after = (await getTrackingJob(kv(w), j.token))!;
        assert.ok(after.reviewRequestSentAt, "the booking still says the request was sent");
        assert.notEqual(after.reviewRequestLastError, REVIEW_STOPPED_NOTE, "and is not marked as cancelled");
        const again = await manualSend(env, j.token);
        assert.equal(again.status, 409, "so a second press is still refused as already sent");
        assert.equal(customerEmailsTo("byhand@example.com"), 1, "one email, not two");
      }
      // --- H. (Third review) An older record with no completion time is not asked after a stop either. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = await completedAndDue(w, env, { customerEmail: "undated@example.com", customerMobile: "" });
        const saved = (await getTrackingJob(kv(w), j.token))!;
        const undated = { ...saved } as Record<string, unknown>;
        delete undated.journeyCompletedAt;
        await saveTrackingJob(kv(w), undated as unknown as TrackingJobRecord);
        await pause();
        await ownerNow(w, "/emergency-stop", {});
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        assert.equal((await processDueReviewRequests(env)).sent, 0);
        assert.equal(customerEmailsTo("undated@example.com"), 0, "dated by when its request was first scheduled, which was before the stop");
      }
      // --- M. (Owner, 19 Dec 2026) "No thanks" sent inside a booking, in today's single-request mode:
      //        no review email, no review WhatsApp, the booking says why, and the button refuses too. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        assert.equal(await recordBookingReviewNotice(w.env, { email: "nothanks-today@example.com", mobile: "07700 900961", notice: "no_thanks" }), "recorded");
        const j = await completedAndDue(w, env, { customerEmail: "nothanks-today@example.com", customerMobile: "07700 900961" });
        await completedAndDue(w, env, { customerEmail: "asked-today@example.com", customerMobile: "07700 900962" });
        const run = await processDueReviewRequests(env);
        assert.equal(run.sent, 1, JSON.stringify(run));
        assert.equal(customerEmailsTo("nothanks-today@example.com"), 0, "no review email");
        assert.equal(w.whatsapps.filter((m) => m.to === "447700900961").length, 0, "no review WhatsApp");
        assert.equal(customerEmailsTo("asked-today@example.com"), 1, "everyone else as today");
        const after = (await getTrackingJob(kv(w), j.token))!;
        assert.equal(after.reviewRequestLastError, REVIEW_OPTED_OUT_NOTE, "the booking says why, for the dashboard");
        assert.ok(after.reviewRequestFailedAt && !after.reviewRequestSentAt);
        assert.equal((await processDueReviewRequests(env)).sent, 0, "and later runs send nothing either");
        const byHand = await manualSend(env, j.token);
        assert.equal(byHand.status, 400, "the Send review request button refuses");
        assert.equal(customerEmailsTo("nothanks-today@example.com"), 0);
      }
      // --- I. (Third review, follow-up) Other things that can happen to a booking during the same
      //        run: it is reopened (by the real reopen), its status moves on, it is completed again,
      //        or it is handed to the staged sequence. The note is not written over any of them. ---
      for (const change of ["reopened", "no longer completed", "completed again", "handed to the sequence"] as const) {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = await completedAndDue(w, env, { customerEmail: "during-the-run@example.com", customerMobile: "" });
        await pause();
        await ownerNow(w, "/emergency-stop", {});
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        await pause();
        const realGet = w.store.get.bind(w.store);
        let readsOfBooking = 0;
        let changed = false;
        w.store.get = (async (key: string, type?: string) => {
          if (key.includes(j.token) && !key.startsWith("track:day:")) {
            readsOfBooking += 1;
            if (readsOfBooking === 2 && !changed) {
              changed = true;
              w.store.get = realGet;
              if (change === "reopened") {
                const res = await handleReopenJobRequest(
                  new Request("https://worker.example/paid-bookings/reopen-job", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: JSON.stringify({ paymentReference: j.paymentReference, trackingToken: j.token }) }),
                  env,
                  null,
                );
                assert.equal(res.status, 200, await res.clone().text());
              } else {
                const latest = (await getTrackingJob(kv(w), j.token))! as unknown as Record<string, unknown>;
                const next: Record<string, unknown> = { ...latest };
                // The status alone has moved on; the completion time is still on the record.
                if (change === "no longer completed") next.journeyStatus = "en_route";
                else if (change === "completed again") next.journeyCompletedAt = new Date().toISOString();
                else next.reviewSequenceAt = latest.journeyCompletedAt;
                await saveTrackingJob(kv(w), next as unknown as TrackingJobRecord);
              }
            }
          }
          return realGet(key, type);
        }) as typeof w.store.get;
        const first = await processDueReviewRequests(env);
        w.store.get = realGet;
        assert.equal(changed, true, `${change}: the change really landed between the run's read and its write`);
        assert.equal(first.sent, 0, change);
        const after = (await getTrackingJob(kv(w), j.token))!;
        assert.notEqual(after.reviewRequestLastError, REVIEW_STOPPED_NOTE, `${change} during the run: not marked as cancelled`);
        assert.equal(after.reviewRequestFailedAt, undefined, change);
        if (change === "reopened" || change === "no longer completed") assert.notEqual(after.journeyStatus, "completed", `${change}: and it stays that way`);
        if (change === "completed again") {
          // Completed after the stop, so it is a new journey as far as the stop goes: asked at the next run.
          assert.equal((await processDueReviewRequests(env)).sent, 1, "completed again after the stop: asked at the next run");
          assert.equal(customerEmailsTo("during-the-run@example.com"), 1);
        }
      }
      // --- J. (Third review, follow-up) A record that cannot be dated at all: asked as it always was
      //        while no stop is on record; treated as older than the stop once there is one. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const withoutDates = async (email: string) => {
          const j = await completedAndDue(w, env, { customerEmail: email, customerMobile: "" });
          const bare = { ...(await getTrackingJob(kv(w), j.token))! } as Record<string, unknown>;
          delete bare.journeyCompletedAt;
          delete bare.reviewRequestScheduledAt;
          await saveTrackingJob(kv(w), bare as unknown as TrackingJobRecord);
          return j;
        };
        await withoutDates("nodates@example.com");
        assert.equal((await processDueReviewRequests(env)).sent, 1, "no stop on record: a record without dates is asked as before");
        assert.equal(customerEmailsTo("nodates@example.com"), 1);
        const k = await withoutDates("nodates-after-stop@example.com");
        await pause();
        await ownerNow(w, "/emergency-stop", {});
        await pause();
        await ownerNow(w, "/master", { enabled: true });
        assert.equal((await processDueReviewRequests(env)).sent, 0);
        assert.equal(customerEmailsTo("nodates-after-stop@example.com"), 0, "with a stop on record it is treated as older than the stop");
        assert.equal((await getTrackingJob(kv(w), k.token))!.reviewRequestLastError, REVIEW_STOPPED_NOTE, "and its booking says so");
      }
      // --- K. (Third review, follow-up) Switching the staged sequence on marks the stop list as in use. ---
      {
        const w = makeWorld();
        clock.ms = Date.now();
        assert.equal(await storeUsedMark(w), null);
        const res = await ownerRaw(w, "/engine", { engine: "sequence" });
        assert.equal(res!.status, 200, await res!.clone().text());
        assert.ok(await storeUsedMark(w), "marked as in use when the sequence is switched on");
      }
      // --- L. (Third review, follow-up) What today's sender reads, and what a manual send says on
      //        the preview server. ---
      {
        legacyEmails.length = 0;
        const w = makeWorld({ liveTypes: "" });
        const env = useWorld(w);
        const j = await completedAndDue(w, env, { customerEmail: "counted@example.com", customerMobile: "" });
        const other = await completedAndDue(w, env, { customerEmail: "counted-too@example.com", customerMobile: "" });
        const realGet = w.store.get.bind(w.store);
        const reads: string[] = [];
        const counting = (async (key: string, type?: string) => {
          if (key.startsWith("review:sequence:")) reads.push(key);
          return realGet(key, type);
        }) as typeof w.store.get;
        const three = ["review:sequence:not-before", "review:sequence:settings", "review:sequence:store-used"];
        w.store.get = counting;
        const byHand = await manualSend(env, j.token);
        w.store.get = realGet;
        assert.equal(byHand.status, 200, await byHand.clone().text());
        assert.deepEqual([...reads].sort(), three, "a manual send that goes out reads the three records once");
        reads.length = 0;
        w.store.get = counting;
        const run = await processDueReviewRequests(env);
        w.store.get = realGet;
        assert.equal(run.sent, 1, JSON.stringify(run));
        assert.deepEqual([...reads].sort(), three, "an hourly run reads them once, however many requests it sends");
        assert.deepEqual([customerEmailsTo("counted@example.com"), customerEmailsTo("counted-too@example.com")], [1, 1]);
        assert.equal(other.token.length > 0, true);
        // On the preview server, once the stop list is in use: a manual send says where to send it from.
        const third = await completedAndDue(w, env, { customerEmail: "from-preview@example.com", customerMobile: "" });
        await w.store.put("review:sequence:store-used", new Date().toISOString());
        const preview = { ...(env as unknown as Record<string, unknown>) };
        delete preview.REVIEW_SEQUENCES;
        const refused = await manualSend(preview as never, third.token);
        assert.equal(refused.status, 503);
        assert.match(String(((await refused.json()) as { error: string }).error), /preview server/);
        assert.equal(customerEmailsTo("from-preview@example.com"), 0, "and nothing was sent");
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await ok("E31 the preview server can look at the settings, never change them", async () => {
    const w = makeWorld();
    at("2027-01-11T10:00:00Z");
    const preview = { ...(w.env as Record<string, unknown>) };
    delete preview.REVIEW_SEQUENCES;
    const call = (path: string, body?: unknown) =>
      handleReviewSequenceRequest(
        new Request(`https://worker.example/owner/review-sequence${path}`, { method: body === undefined ? "GET" : "POST", headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
        preview as never,
        null,
        w.deps,
      );
    const view = (await (await call(""))!.json()) as Record<string, any>;
    assert.deepEqual([view.available, view.masterEnabled, view.settings.engine], [false, true, "legacy"], "the screen loads and shows the live settings");
    const snapshot = () => JSON.stringify([...w.store.map.entries()].sort());
    const before = snapshot();
    const writes: Array<[string, unknown]> = [
      ["/master", { enabled: false }],
      ["/emergency-stop", {}],
      ["/settings", { version: view.version, settings: view.settings, reviewUrl: view.reviewUrl }],
      ["/restore-defaults", {}],
      ["/engine", { engine: "sequence" }],
      ["/cancel-pending", {}],
      ["/suppressions", { value: "someone@example.com", note: "x" }],
      ["/opt-out/undo", { value: "someone@example.com", confirm: true }],
      // (Third review) Nothing is sent from there either: no test email, test WhatsApp or template to Meta.
      ["/test-email", { stage: 1 }],
      ["/test-whatsapp", { confirm: true }],
      ["/submit-template", { confirm: true }],
    ];
    for (const [path, body] of writes) {
      const res = await call(path, body);
      assert.equal(res!.status, 503, path);
      assert.match(String(((await res!.json()) as { error: string }).error), /preview server/, path);
    }
    assert.equal(snapshot(), before, "nothing in the shared store was changed");
    assert.deepEqual([w.emails.length, w.whatsapps.length, w.state.submissions.length], [0, 0, 0], "and nothing was sent anywhere");
    assert.equal(((await (await call(""))!.json()) as Record<string, any>).masterEnabled, true);
    // A preview of the wording is still only a look.
    assert.equal((await call("/preview-email", { stage: 1 }))!.status, 200);
  });

  await ok("E32 the initial request by WhatsApp needs the booking-form line or the email fallback", async () => {
    const d = defaultReviewSequenceSettings();
    const errorOf = async (res: Response | null) => String(((await res!.json()) as { error?: string }).error ?? "");
    {
      // The line is not on the website: WhatsApp with no fallback would leave every customer with nothing.
      const w = makeWorld({ noticeOnWebsite: false });
      await settings(w, { ...remindersOff(), engine: "legacy", engineSince: null, bookingNotice: { enabled: false, since: null } });
      at("2027-01-11T10:00:00Z");
      const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
      const want = structuredClone(view.settings);
      want.stages[1].channel = "whatsapp";
      want.whatsappEmailFallback = false;
      let res = await owner(w, "/settings", { settings: want });
      assert.equal(res!.status, 400);
      assert.match(await errorOf(res), /Initial request: WhatsApp can only be used.*Nothing was changed/);
      assert.equal(((await (await owner(w, ""))!.json()) as Record<string, any>).settings.stages[1].channel, "email", "nothing was saved");
      // With the fallback on it is saved, and every customer gets the email instead.
      want.whatsappEmailFallback = true;
      res = await owner(w, "/settings", { settings: want });
      assert.equal(res!.status, 200, await res!.clone().text());
      assert.equal((await owner(w, "/engine", { engine: "sequence" }))!.status, 200);
      at("2027-01-11T10:05:00Z");
      const j = job();
      assert.deepEqual(await complete(w, j), { started: true });
      at("2027-01-11T12:05:30Z");
      await tick(w);
      const st = (await seqOf(w, j.paymentReference!)).seq!.stages[1];
      assert.deepEqual([w.whatsapps.length, w.emails.length, st.status, st.sentVia, st.fallbackReason], [0, 1, "sent", "email", "no_permission"]);
    }
    {
      // A combination saved some other way cannot be switched on either.
      const w = makeWorld({ noticeOnWebsite: false });
      await settings(w, { engine: "legacy", engineSince: null, bookingNotice: { enabled: false, since: null }, whatsappEmailFallback: false, stages: { 1: { ...d.stages[1], channel: "whatsapp" }, 2: d.stages[2], 3: d.stages[3] } });
      at("2027-01-11T10:00:00Z");
      const res = await owner(w, "/engine", { engine: "sequence" });
      assert.equal(res!.status, 409);
      assert.match(await errorOf(res), /Initial request: WhatsApp can only be used/);
      assert.equal(await reviewSequenceEngineOn(w.env), false);
    }
    {
      // With the line live it is the owner's choice. Switching the line off in that state is refused.
      const w = makeWorld();
      await settings(w, { engine: "legacy", engineSince: null });
      at("2027-01-11T10:00:00Z");
      const view = (await (await owner(w, ""))!.json()) as Record<string, any>;
      const want = structuredClone(view.settings);
      want.stages[1].channel = "whatsapp";
      want.whatsappEmailFallback = false;
      assert.equal((await owner(w, "/settings", { settings: want }))!.status, 200);
      const lineOff = structuredClone(want);
      lineOff.bookingNotice = { enabled: false };
      const res = await owner(w, "/settings", { settings: lineOff });
      assert.equal(res!.status, 400);
      assert.match(await errorOf(res), /Initial request: WhatsApp can only be used/);
    }
  });

  await ok("E33 a spam complaint that arrives after \"delivered\" still stops reminders and opts the customer out", async () => {
    const event = (w: World, type: string, n = 0) => handleResendEmailEvents(signedEvent(type, w.resendIds.get(w.emails[n].key)!), w.env, w.emailDeps);
    {
      // Reminders on. Delivered and recorded first; the complaint comes a day later. No hourly run
      // has looked since: the reminder is checked at the last moment before it leaves.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 1);
      assert.equal((await event(w, "email.delivered")).status, 200);
      at("2027-01-11T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].delivery, "delivered");
      at("2027-01-12T15:20:00Z");
      assert.equal((await event(w, "email.complained")).status, 200);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal(w.whatsapps.length, 0, "no WhatsApp reminder after a spam complaint");
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason, seq.stages[1].delivery, seq.stages[2].status, seq.stages[3].status], ["ended", "opted_out", "complained", "cancelled", "cancelled"]);
      const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: seq.contactKeys });
      assert.ok(facts.optedOutAt, "the customer is opted out");
      at("2027-01-18T10:00:30Z");
      await tick(w);
      assert.deepEqual([w.emails.length, w.whatsapps.length], [1, 0], "and nothing follows");
      const undo = await owner(w, "/opt-out/undo", { value: "sarah@example.com", confirm: true });
      assert.equal(undo!.status, 409, "a spam complaint is never undone");
    }
    {
      // The same when the reminder would go by email (no WhatsApp number): the held copy is checked too.
      const w = makeWorld();
      await settings(w);
      at("2027-01-11T09:00:00Z");
      await showNotice(w, "emailonly@example.com", "");
      at("2027-01-11T10:00:00Z");
      const j = job({ customerEmail: "emailonly@example.com", customerMobile: "" });
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      await event(w, "email.delivered");
      at("2027-01-11T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      // The reminder email is handed to the Email Centre while the email service is refusing...
      const restore = refuseEmails(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[2].status, "claimed");
      // ...and the complaint about the first email arrives before the service recovers.
      at("2027-01-14T10:05:00Z");
      await event(w, "email.complained");
      restore();
      for (const t of ["2027-01-14T10:15:00Z", "2027-01-14T10:45:00Z", "2027-01-14T11:45:00Z"]) {
        at(t);
        await sweep(w);
      }
      assert.equal(w.emails.length, 1, "the held reminder is not sent after the complaint");
      at("2027-01-14T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.endReason, seq.stages[2].status], ["ended", "opted_out", "cancelled"]);
    }
    {
      // Reminders off: the sequence has long finished. The hourly look at delivered emails finds the
      // complaint (every fourth run), so the customer's next booking is not asked.
      const w = makeWorld();
      await settings(w, { ...remindersOff(), cooldownDays: 0 });
      at("2027-02-01T10:00:00Z");
      const j = job({ customerEmail: "late@example.com", customerMobile: "07700 900911" });
      await complete(w, j);
      at("2027-02-01T12:00:30Z");
      await tick(w);
      await event(w, "email.delivered");
      at("2027-02-01T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.deepEqual([(await seqOf(w, j.paymentReference!)).seq!.status, (await seqOf(w, j.paymentReference!)).seq!.endReason], ["ended", "finished"]);
      at("2027-02-03T09:10:00Z");
      await event(w, "email.complained");
      const keys = await reviewContactKeys("late@example.com", "07700 900911");
      // Between its turns the list of delivered emails is left alone.
      at("2027-02-03T10:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys })).optedOutAt, null);
      at("2027-02-03T12:00:00Z");
      const found = await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal(found.updated, 1);
      assert.ok((await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys })).optedOutAt, "opted out by the complaint");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].delivery, "complained");
      // Looked at again later: nothing more to record.
      at("2027-02-03T16:00:00Z");
      assert.equal((await refreshReviewSequenceStatuses(w.env, w.deps)).updated, 0);
      at("2027-02-10T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "late@example.com", customerMobile: "07700 900911" })), { started: false, reason: "opted_out" });
      const report = ((await (await owner(w, "/report?days=30"))!.json()) as Record<string, any>).report;
      assert.equal(report.optOuts.bySource.spam_complaint, 1);
    }
    {
      // (Third review) The first email was held, then sent by the Email Centre's own run, delivered
      // and marked as spam, all before the hourly follow-up had recorded it as sent. The complaint
      // still opts the customer out.
      const w = makeWorld();
      await settings(w, { ...remindersOff(), cooldownDays: 0 });
      at("2027-03-01T10:00:00Z");
      const j = job({ customerEmail: "early@example.com", customerMobile: "07700 900912" });
      await complete(w, j);
      const restore = refuseEmails(w);
      at("2027-03-01T12:00:30Z");
      await tick(w);
      restore();
      at("2027-03-01T12:15:00Z");
      await sweep(w);
      assert.equal(w.emails.length, 1, "sent by the Email Centre once the service recovered");
      await event(w, "email.delivered");
      at("2027-03-01T12:40:00Z");
      await event(w, "email.complained");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].status, "claimed", "the follow-up has not run yet");
      at("2027-03-01T13:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.stages[1].status, seq.stages[1].delivery, seq.status], ["sent", "complained", "ended"]);
      const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: await reviewContactKeys("early@example.com", "07700 900912") });
      assert.ok(facts.optedOutAt && facts.emailFailedAt, "opted out, and the address is not used again");
      at("2027-03-05T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "early@example.com", customerMobile: "07700 900912" })), { started: false, reason: "opted_out" });
    }
    {
      // (Third review, follow-up) The email service answers "complained" at the very moment the stage
      // is sent (its own record of that send already holds a complaint): opted out there and then.
      const w = makeWorld();
      await settings(w, { ...remindersOff(), cooldownDays: 0 });
      at("2027-03-10T10:00:00Z");
      const j = job({ customerEmail: "pre@example.com", customerMobile: "07700 900555" });
      await complete(w, j);
      const seq0 = (await seqOf(w, j.paymentReference!)).seq!;
      await sendCentralEmail(w.env as never, w.emailDeps, { sendKey: reviewStageSendKey(seq0.id, 1, seq0.createdAt), type: "review_initial", to: "pre@example.com", email: { subject: "x", html: "<p>x</p>", text: "x" }, ownerCopy: false } as never);
      assert.equal(w.emails.length, 1, "the email service has this send on record");
      await event(w, "email.delivered");
      await event(w, "email.complained");
      at("2027-03-10T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 1, "nothing is sent a second time");
      const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: await reviewContactKeys("pre@example.com", "07700 900555") });
      assert.ok(facts.optedOutAt, "opted out by the complaint the email service reported at once");
      at("2027-03-12T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "pre@example.com", customerMobile: "07700 900555" })), { started: false, reason: "opted_out" });
    }
  });

  await ok("E34 a settings read that fails is never taken as \"switched off\"; a \"No thanks\" is not lost", async () => {
    {
      // A held first email is re-checked while the settings cannot be read: it stays held and the
      // sequence stays open. It goes once they can be read again.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      const restoreEmail = refuseEmails(w);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      restoreEmail();
      const restoreKv = failSettingsReads(w);
      at("2027-01-11T12:10:00Z");
      await sweep(w);
      restoreKv();
      const seq = (await seqOf(w, j.paymentReference!)).seq!;
      assert.deepEqual([seq.status, seq.stages[1].status, w.emails.length], ["active", "claimed", 0], "still held, not ended");
      at("2027-01-11T12:25:00Z");
      await sweep(w);
      assert.equal(w.emails.length, 1, "sent once the settings can be read");
    }
    {
      // A journey is completed while the settings cannot be read: noted, and started by the hourly run.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T10:00:00Z");
      const j = job();
      const restoreKv = failSettingsReads(w);
      const out = await complete(w, j);
      restoreKv();
      assert.deepEqual(out, { started: false, reason: "error" });
      assert.ok(await w.store.get(`${REVIEW_START_RETRY_PREFIX}${j.token}`), "noted for the hourly run");
      at("2027-01-11T11:00:00Z");
      await refreshReviewSequenceStatuses(w.env, w.deps);
      assert.equal((await seqOf(w, j.paymentReference!)).seq?.status, "active", "started by the hourly run");
      assert.equal(await w.store.get(`${REVIEW_START_RETRY_PREFIX}${j.token}`), null);
    }
    {
      // WhatsApp reports that a reminder could not be delivered, and the settings cannot be read at
      // that moment. The owner has the email fallback off: no email may go on a guess that it is on.
      const w = makeWorld();
      await settings(w, { whatsappEmailFallback: false });
      at("2027-01-11T09:00:00Z");
      await showNotice(w);
      at("2027-01-11T10:00:00Z");
      const j = job();
      await complete(w, j);
      at("2027-01-11T12:00:30Z");
      await tick(w);
      at("2027-01-14T10:00:30Z");
      await tick(w);
      assert.deepEqual([w.emails.length, w.whatsapps.length], [1, 1]);
      forgetReviewSettingsMemo();
      const restoreKv = failSettingsReads(w, 1);
      await recordReviewWhatsAppStatus(w.env, { id: w.whatsapps[0].id, status: "failed", to: w.whatsapps[0].to, timestamp: 0 }, { code: 131026, error: "(#131026) Message undeliverable" }, w.deps);
      restoreKv();
      assert.equal(w.emails.length, 1, "no fallback email was sent");
      assert.equal((await seqOf(w, j.paymentReference!)).seq!.status, "active", "and nothing was ended on a guess");
    }
    {
      // The booking form sends a "No thanks" at a moment the switch cannot be read: it is still kept.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-01-11T09:00:00Z");
      const restoreKv = failSettingsReads(w);
      const res = await publicPost(w, "/review/notice", { email: "kept@example.com", mobile: "", noThanks: true });
      restoreKv();
      assert.deepEqual(await res!.json(), { ok: true, recorded: true });
      at("2027-01-11T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "kept@example.com", customerMobile: "" })), { started: false, reason: "opted_out" });
    }
  });

  await ok("E35 a journey reopened while its first email was held is asked properly when completed again", async () => {
    const w = makeWorld();
    await settings(w, remindersOff());
    at("2027-01-11T10:00:00Z");
    const j = job();
    await complete(w, j);
    const restore = refuseEmails(w);
    at("2027-01-11T12:00:30Z");
    await tick(w);
    assert.equal((await seqOf(w, j.paymentReference!)).seq!.stages[1].status, "claimed", "held by the email service");
    at("2027-01-11T12:02:00Z");
    assert.equal(await stopReviewSequence(w.env, { journeyToken: j.token }, "journey_reopened"), true);
    restore();
    at("2027-01-11T12:10:00Z");
    await sweep(w);
    assert.equal(w.emails.length, 0, "the held email is not sent");
    at("2027-01-11T13:00:00Z");
    await refreshReviewSequenceStatuses(w.env, w.deps);
    const stopped = (await seqOf(w, j.paymentReference!)).seq!;
    assert.deepEqual([stopped.status, stopped.endReason, stopped.stages[1].status], ["ended", "journey_reopened", "cancelled"]);
    // Completed again, properly this time. The customer was never asked, so the cooldown does not apply.
    at("2027-01-11T15:00:00Z");
    assert.deepEqual(await complete(w, { ...j, journeyCompletedAt: now().toISOString() }), { started: true });
    at("2027-01-11T17:00:30Z");
    await tick(w);
    assert.equal(w.emails.length, 1, "asked once, after the real completion");
    {
      // (Third review) The same, but completed again 25 minutes later, before the hourly follow-up
      // has settled the held email. The start waits and is made by that follow-up.
      const w2 = makeWorld();
      await settings(w2, remindersOff());
      at("2027-02-01T10:00:00Z");
      const k = job({ customerEmail: "quick@example.com", customerMobile: "07700 900913" });
      await complete(w2, k);
      const restore2 = refuseEmails(w2);
      at("2027-02-01T12:00:30Z");
      await tick(w2);
      at("2027-02-01T12:02:00Z");
      assert.equal(await stopReviewSequence(w2.env, { journeyToken: k.token }, "journey_reopened"), true);
      restore2();
      at("2027-02-01T12:10:00Z");
      await sweep(w2);
      assert.equal(w2.emails.length, 0);
      at("2027-02-01T12:27:00Z");
      const again = { ...k, journeyCompletedAt: now().toISOString() };
      assert.deepEqual(await complete(w2, again), { started: false, reason: "cooldown", retry: true });
      assert.ok(await w2.store.get(`${REVIEW_START_RETRY_PREFIX}${k.token}`), "noted for the hourly run");
      assert.equal((await seqOf(w2, k.paymentReference!)).noStart, null, "not recorded as refused");
      at("2027-02-01T13:00:00Z");
      await refreshReviewSequenceStatuses(w2.env, w2.deps);
      assert.equal((await seqOf(w2, k.paymentReference!)).seq?.status, "active", "started by the follow-up, once the held email was settled");
      assert.equal(await w2.store.get(`${REVIEW_START_RETRY_PREFIX}${k.token}`), null);
      at("2027-02-01T14:27:30Z");
      await tick(w2);
      assert.equal(w2.emails.length, 1, "asked once, two hours after the real completion");
    }
    {
      // (Third review, follow-up) The same with the cooldown set to 0 days. The store then answers
      // "duplicate" rather than "cooldown"; the start waits for the held email all the same.
      const w3 = makeWorld();
      await settings(w3, { ...remindersOff(), cooldownDays: 0 });
      at("2027-02-08T10:00:00Z");
      const k = job({ customerEmail: "quick-zero@example.com", customerMobile: "07700 900914" });
      await complete(w3, k);
      const restore3 = refuseEmails(w3);
      at("2027-02-08T12:00:30Z");
      await tick(w3);
      at("2027-02-08T12:02:00Z");
      assert.equal(await stopReviewSequence(w3.env, { journeyToken: k.token }, "journey_reopened"), true);
      restore3();
      at("2027-02-08T12:10:00Z");
      await sweep(w3);
      assert.equal(w3.emails.length, 0);
      at("2027-02-08T12:27:00Z");
      assert.deepEqual(await complete(w3, { ...k, journeyCompletedAt: now().toISOString() }), { started: false, reason: "duplicate", retry: true });
      assert.ok(await w3.store.get(`${REVIEW_START_RETRY_PREFIX}${k.token}`), "noted for the hourly run");
      at("2027-02-08T13:00:00Z");
      await refreshReviewSequenceStatuses(w3.env, w3.deps);
      assert.equal((await seqOf(w3, k.paymentReference!)).seq?.status, "active", "started by the follow-up, once the held email was settled");
      assert.equal(await w3.store.get(`${REVIEW_START_RETRY_PREFIX}${k.token}`), null);
      at("2027-02-08T14:27:30Z");
      await tick(w3);
      assert.equal(w3.emails.length, 1, "asked once");
      // An ordinary second completion of a booking whose sequence is running is still just a duplicate.
      assert.deepEqual(await complete(w3, { ...k, journeyCompletedAt: now().toISOString() }), { started: false, reason: "duplicate" });
      assert.equal(await w3.store.get(`${REVIEW_START_RETRY_PREFIX}${k.token}`), null, "and leaves no retry behind");
    }
    // A sequence whose first email DID go still counts towards the cooldown when reopened.
    at("2027-01-12T10:00:00Z");
    assert.equal(await stopReviewSequence(w.env, { journeyToken: j.token }, "journey_reopened"), false, "nothing left to stop: it had finished");
    at("2027-01-13T10:00:00Z");
    assert.deepEqual(await complete(w, job()), { started: false, reason: "cooldown" });
  });

  await ok("E36 undo paths: linked opt-outs, the customer's own word, a late \"already reviewed\", START after STOP", async () => {
    {
      // "No thanks" when booking (email and mobile), then STOP on WhatsApp. The owner removes the
      // opt-out by typing the mobile number: the customer is not left opted out through the email.
      const w = makeWorld();
      await settings(w, remindersOff());
      at("2027-03-01T09:00:00Z");
      await publicPost(w, "/review/notice", { email: "both@example.com", mobile: "07700 900921", noThanks: true });
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900921", "STOP", w.deps), false);
      at("2027-03-01T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "both@example.com", customerMobile: "07700 900921" })), { started: false, reason: "opted_out" });
      assert.equal((await owner(w, "/opt-out/undo", { value: "07700 900921", confirm: true }))!.status, 200);
      at("2027-03-02T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "both@example.com", customerMobile: "07700 900921" })), { started: true });
    }
    {
      // The customer taps "I've already left a review" days after the sequence finished. It is on the
      // booking's history, once. The owner's own mark and un-mark do not undo what the customer said.
      const w = makeWorld();
      await settings(w, { ...remindersOff(), cooldownDays: 0 });
      at("2027-03-01T10:00:00Z");
      const first = job({ customerEmail: "said@example.com", customerMobile: "07700 900922" });
      await complete(w, first);
      at("2027-03-01T12:00:30Z");
      await tick(w);
      at("2027-03-05T10:00:00Z");
      const token = tokenIn(w.emails[0].html);
      assert.deepEqual(await (await publicPost(w, "/review/hit", { t: token, a: "reviewed" })).json(), { ok: true });
      await publicPost(w, "/review/hit", { t: token, a: "reviewed" });
      const seq = (await seqOf(w, first.paymentReference!)).seq!;
      assert.equal(seq.endReason, "finished", "nothing was left to stop");
      assert.equal(seq.events.filter((e) => e.text === "Customer said they have already left a review").length, 1, "on the history, once");
      await owner(w, "/booking/reviewed", { paymentReference: first.paymentReference });
      const undo = await owner(w, "/booking/reviewed", { paymentReference: first.paymentReference, undo: true });
      assert.deepEqual([undo!.status, ((await undo!.json()) as { stillReviewed?: boolean }).stillReviewed], [200, true]);
      at("2027-03-10T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "said@example.com", customerMobile: "07700 900922" })), { started: false, reason: "already_reviewed" });
    }
    {
      // START after STOP on WhatsApp lifts that opt-out. A "No thanks" when booking is not lifted by START.
      const w = makeWorld();
      await settings(w, { ...remindersOff(), cooldownDays: 0 });
      at("2027-04-01T09:00:00Z");
      await handleReviewWhatsAppReply(w.env, "447700900923", "STOP", w.deps);
      at("2027-04-01T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "start@example.com", customerMobile: "07700 900923" })), { started: false, reason: "opted_out" });
      assert.equal(await handleReviewWhatsAppReply(w.env, "447700900923", "START", w.deps), false, "the assistant answers START itself, as before");
      assert.equal(w.whatsapps.length, 0);
      at("2027-04-02T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "start@example.com", customerMobile: "07700 900923" })), { started: true });
      await publicPost(w, "/review/notice", { email: "nothanks2@example.com", mobile: "07700 900924", noThanks: true });
      await handleReviewWhatsAppReply(w.env, "447700900924", "START", w.deps);
      at("2027-04-03T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "nothanks2@example.com", customerMobile: "07700 900924" })), { started: false, reason: "opted_out" });
      // (Third review) STOP first, then "No thanks" when booking, then START: the later "No thanks"
      // stands for the mobile number as well as the email address.
      await handleReviewWhatsAppReply(w.env, "447700900925", "STOP", w.deps);
      await publicPost(w, "/review/notice", { email: "later-no@example.com", mobile: "07700 900925", noThanks: true });
      await handleReviewWhatsAppReply(w.env, "447700900925", "START", w.deps);
      const byMobile = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: await reviewContactKeys("", "07700 900925") });
      assert.ok(byMobile.optedOutAt, "still opted out by mobile number");
      at("2027-04-04T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "another-address@example.com", customerMobile: "07700 900925" })), { started: false, reason: "opted_out" });
    }
    {
      // (Third review, follow-up) STOP on WhatsApp, then the stop link in an email, then START: the
      // stop link's "no" stands for the mobile number too.
      const w = makeWorld();
      await settings(w, { cooldownDays: 0 });
      at("2027-05-01T09:00:00Z");
      await publicPost(w, "/review/notice", { email: "link@example.com", mobile: "07700 900933" });
      at("2027-05-01T10:00:00Z");
      await complete(w, job({ customerEmail: "link@example.com", customerMobile: "07700 900933" }));
      at("2027-05-01T12:00:30Z");
      await tick(w);
      const token = tokenIn(w.emails[0].html);
      await handleReviewWhatsAppReply(w.env, "447700900933", "STOP", w.deps);
      assert.equal(((await (await publicPost(w, "/review/hit", { t: token, a: "stop" })).json()) as { ok: boolean }).ok, true);
      await handleReviewWhatsAppReply(w.env, "447700900933", "START", w.deps);
      const byMobile = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: await reviewContactKeys("", "07700 900933") });
      assert.ok(byMobile.optedOutAt, "the stop link stands after START");
    }
  });

  await ok("E37 a \"No thanks\" sent inside the booking: both channels, every reminder, never lost, never blocking", async () => {
    {
      // Recorded with the booking: the customer is not asked by email or WhatsApp, by today's single
      // request or by the sequence, and a running sequence loses its reminders.
      const w = makeWorld();
      await settings(w, { cooldownDays: 0 });
      at("2027-06-01T09:00:00Z");
      // A sequence already running for this customer from an earlier booking, reminders waiting.
      await showNotice(w, "both@example.com", "07700 900951");
      const earlier = job({ customerEmail: "both@example.com", customerMobile: "07700 900951" });
      assert.deepEqual(await complete(w, earlier), { started: true });
      at("2027-06-01T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 1, "the initial request went");
      // The next booking carries "No thanks".
      assert.equal(await recordBookingReviewNotice(w.env, { email: "both@example.com", mobile: "07700 900951", notice: "no_thanks" }), "recorded");
      const running = (await seqOf(w, earlier.paymentReference!)).seq!;
      assert.equal(running.status, "ended", "the running sequence stops: no further reminder");
      for (const day of ["2027-06-04T10:00:00Z", "2027-06-08T10:00:00Z", "2027-06-12T10:00:00Z"]) {
        at(day);
        await tick(w);
      }
      assert.deepEqual([w.emails.length, w.whatsapps.length], [1, 0], "no WhatsApp reminder and no final email");
      // By email alone, and by mobile alone: both are covered.
      const guards = await legacyReviewGuards(w.env);
      assert.equal(guards.storeInUse, true, "today's sender asks the stop list");
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "both@example.com", "", guards), true, "email blocked");
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "", "+44 7700 900951", guards), true, "WhatsApp number blocked");
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "someone-else@example.com", "07700 900952", guards), false);
      at("2027-06-20T10:00:00Z");
      assert.deepEqual(await complete(w, job({ customerEmail: "both@example.com", customerMobile: "07700 900951" })), { started: false, reason: "opted_out" });
      assert.deepEqual(await complete(w, job({ customerEmail: "new-address@example.com", customerMobile: "07700 900951" })), { started: false, reason: "opted_out" }, "a later booking with only the same mobile");
      // "shown" is recorded as shown, not as an opt-out.
      assert.equal(await recordBookingReviewNotice(w.env, { email: "fine@example.com", mobile: "", notice: "shown" }), "recorded");
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "fine@example.com", "", guards), false);
    }
    {
      // The store cannot record it at booking time (owner, 19 Dec 2026: "the customer must never receive
      // a review request because of a technical failure"). The booking is not held up; a pending
      // opt-out with NO expiry blocks every send path until the record is made, however long it takes.
      const w = makeWorld();
      await settings(w, { cooldownDays: 0 });
      at("2027-07-01T09:00:00Z");
      // A sequence already running for this customer, reminders on.
      await showNotice(w, "queued@example.com", "07700 900953");
      const earlier = job({ customerEmail: "queued@example.com", customerMobile: "07700 900953" });
      assert.deepEqual(await complete(w, earlier), { started: true });
      at("2027-07-01T12:00:30Z");
      await tick(w);
      assert.equal(w.emails.length, 1);
      // From now on the store refuses to record anything (it can still be read).
      const ns = w.env.REVIEW_SEQUENCES as unknown as { get: (id: string) => { fetch: (url: string, init?: RequestInit) => Promise<Response> } };
      const realGet = ns.get.bind(ns);
      let down = true;
      ns.get = (id: string) => {
        const stub = realGet(id);
        return { fetch: async (url: string, init?: RequestInit) => { if (down && String(url).endsWith("/contact-event")) throw new Error("Durable Object is overloaded"); return stub.fetch(url, init); } };
      };
      const puts: Array<[string, unknown]> = [];
      const realPut = w.store.put.bind(w.store);
      w.store.put = (async (key: string, value: string, options?: unknown) => { puts.push([key, options]); return realPut(key, value); }) as typeof w.store.put;
      assert.equal(await recordBookingReviewNotice(w.env, { email: "queued@example.com", mobile: "07700 900953", notice: "no_thanks" }), "queued", "returns normally: the booking goes on");
      const pending = puts.filter(([k]) => k.startsWith(REVIEW_OPTOUT_PENDING_PREFIX));
      assert.equal(pending.length, 2, "one pending marker for the email address, one for the mobile");
      assert.ok(pending.every(([, options]) => options === undefined), "with no expiry");
      for (const [k] of pending) {
        const raw = String(w.store.map.get(k));
        assert.ok(!raw.includes("queued@example.com") && !raw.includes("900953"), "no address or number stored");
      }
      // Blocked everywhere while pending: today's sender and its button (by email or by mobile alone),
      // a new sequence, and the running sequence's WhatsApp reminder and final email.
      const guards = await legacyReviewGuards(w.env);
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "queued@example.com", "", guards), true);
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "", "07700 900953", { storeInUse: false, notBeforeMs: null }), true, "even before the stop list is in use");
      for (const day of ["2027-07-04T10:00:00Z", "2027-07-08T10:00:00Z", "2027-07-12T10:00:00Z"]) {
        at(day);
        await tick(w);
      }
      assert.deepEqual([w.emails.length, w.whatsapps.length], [1, 0], "no WhatsApp reminder, no final email");
      assert.deepEqual(await complete(w, job({ customerEmail: "queued@example.com", customerMobile: "07700 900953" })), { started: false, reason: "opted_out" });
      // Still failing a month later, long after any 14-day window: still blocked, still waiting.
      at("2027-08-05T10:00:00Z");
      assert.equal((await retryQueuedBookingReviewNotices(w.env)).recorded, 0);
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "queued@example.com", "", guards), true, "blocked 35 days later");
      assert.deepEqual(await complete(w, job({ customerEmail: "queued@example.com", customerMobile: "07700 900953" })), { started: false, reason: "opted_out" });
      // The store recovers: recorded, the markers go, and the customer stays opted out.
      down = false;
      assert.equal((await retryQueuedBookingReviewNotices(w.env)).waiting, 0);
      assert.equal([...w.store.map.keys()].filter((k) => k.startsWith(REVIEW_OPTOUT_PENDING_PREFIX)).length, 0, "markers removed once recorded");
      const facts = await reviewDo<Record<string, string | null>>(w.env, "contacts", { keys: await reviewContactKeys("queued@example.com", "07700 900953") });
      assert.ok(facts.optedOutAt, "now in the store itself");
      assert.equal(await reviewRequestsBlockedForCustomer(w.env, "queued@example.com", "", await legacyReviewGuards(w.env)), true);
      assert.equal([...w.store.map.keys()].filter((k) => k.startsWith(REVIEW_NOTICE_RETRY_PREFIX)).length, 0);
    }
    {
      // Nothing is recorded when the line is not on the website, or when the booking carries no choice.
      const off = makeWorld({ noticeOnWebsite: false });
      assert.equal(await recordBookingReviewNotice(off.env, { email: "a@example.com", notice: "no_thanks" }), "skipped");
      const w = makeWorld();
      assert.equal(await recordBookingReviewNotice(w.env, { email: "a@example.com", notice: undefined }), "skipped");
      assert.equal(await recordBookingReviewNotice(w.env, { email: "a@example.com", notice: "yes please" }), "skipped");
      assert.equal(await recordBookingReviewNotice(w.env, { email: "", mobile: "", notice: "no_thanks" }), "skipped");
    }
  });

  console.log(`All review sequence engine checks passed (${passed}).`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
