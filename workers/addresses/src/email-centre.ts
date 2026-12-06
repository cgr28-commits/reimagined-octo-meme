/**
 * Email Centre foundations (owner-approved 6 Dec 2026). Central customer email sending
 * through Resend only, with a ledger record per send, delivery tracking from signed
 * webhooks, safe retries, queued sends during outages, failure alerts to the owner and
 * an owner-only Email Centre API (search, filters, preview).
 *
 * SWITCHED OFF by default (EMAIL_CENTRE_ENABLED != "1"), and no live email uses it
 * yet: each migration stage moves its emails over separately, with its own approval.
 *
 * Routes (only when enabled):
 *   POST /email/resend-events            Resend delivery webhook (signature checked)
 *   GET  /owner/email-centre             list (from, to, q, type, status, ref, tests)
 *   GET  /owner/email-centre/detail      one email: record, history, preview HTML, booking
 *   POST /owner/email-centre/retry       safe retry (same key) / reconcile
 */

import { BUSINESS_MAILBOX } from "../shared/business-email";
import {
  EMAIL_ATTENTION_STATUSES,
  EMAIL_STATUSES,
  EMAIL_STATUS_LABELS,
  MAX_QUEUED_ATTEMPTS,
  dailyQuotaResetAt,
  effectiveEmailStatus,
  emailIdForSendKey,
  isValidSendKey,
  matchesEmailFilter,
  nextAttemptDelayMs,
  reconcileOverdue,
  retryPlan,
  statusForResendEvent,
  toEmailSummary,
  type EmailCentreFilter,
  type EmailRecord,
  type EmailStatus,
  type EmailSummary,
  type EmailTransition,
} from "../shared/email-ledger";
import { AUTOMATED_EMAIL_HEADERS } from "../shared/inbound-email-guard";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import type { EarlyEmailEvent, EmailLedgerBegin } from "./email-ledger-do";
import { verifyResendWebhookSignature } from "./owner-inbox-store";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";

export type EmailCentreEnv = DriverAuthEnv & {
  EMAIL_CENTRE_ENABLED?: string;
  EMAIL_LEDGER?: DurableObjectNamespace;
  TRACKING_STORE?: KVNamespace;
  RESEND_API_KEY?: string;
  BOOKING_FROM_EMAIL?: string;
  /** Signing secret of the SEPARATE Resend webhook for delivery events. */
  RESEND_EMAIL_EVENTS_SECRET?: string;
  /** Comma-separated recipients allowed in preview / staging. Unset in production. */
  EMAIL_CENTRE_ALLOWLIST?: string;
};

export type EmailCentreDeps = {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Owner alert for failed / bounced / uncertain emails (operational path, bookings@). */
  alertOwner?: (env: EmailCentreEnv, alert: { subject: string; body: string }) => Promise<unknown>;
};

const RETENTION_SECONDS = 90 * 86400;
const SUMMARY_KEY = (id: string) => `emailc:rec:${id}`;
const HTML_KEY = (id: string) => `emailc:html:${id}`;
const KEY_OF = (id: string) => `emailc:key:${id}`;
const MSG_KEY = (providerId: string) => `emailc:msg:${providerId}`;
const DAY_PREFIX = "emailc:day:";

export function emailCentreEnabled(env: EmailCentreEnv): boolean {
  return env.EMAIL_CENTRE_ENABLED === "1" && Boolean(env.EMAIL_LEDGER && env.TRACKING_STORE);
}

function nowOf(deps: EmailCentreDeps): Date {
  return deps.now ? deps.now() : new Date();
}

function londonDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);
}

function ledger(env: EmailCentreEnv, sendKey: string) {
  const ns = env.EMAIL_LEDGER!;
  return ns.get(ns.idFromName(`email:${sendKey}`));
}

async function callLedger<T>(env: EmailCentreEnv, sendKey: string, action: string, body: unknown = {}): Promise<T> {
  const res = await ledger(env, sendKey).fetch(`https://email-ledger/${action}`, { method: "POST", body: JSON.stringify(body) });
  return (await res.json()) as T;
}

function earlyLedger(env: EmailCentreEnv, providerMessageId: string) {
  const ns = env.EMAIL_LEDGER!;
  return ns.get(ns.idFromName(`early:${providerMessageId}`));
}

async function callEarly<T>(env: EmailCentreEnv, providerMessageId: string, action: string, body: unknown = {}): Promise<T> {
  const res = await earlyLedger(env, providerMessageId).fetch(`https://email-ledger/${action}`, { method: "POST", body: JSON.stringify(body) });
  return (await res.json()) as T;
}

/** Apply one signed provider event to its email (each event id at most once). */
async function applyProviderEvent(env: EmailCentreEnv, deps: EmailCentreDeps, sendKey: string, e: Omit<EarlyEmailEvent, "receivedAt">) {
  const status = statusForResendEvent(e.type);
  if (!status) return { changed: false };
  return transition(env, deps, sendKey, {
    to: status,
    source: "webhook",
    at: e.createdAt && !Number.isNaN(Date.parse(e.createdAt)) ? new Date(e.createdAt).toISOString() : undefined,
    webhookEventId: e.webhookEventId,
    ...(e.error ? { error: e.error } : {}),
  });
}

/**
 * Once an email has its provider id, hand over any delivery events that arrived
 * before it was logged, oldest first, and apply them (no manual replay). Safe to
 * repeat: each event id is applied once.
 */
async function linkEarlyEvents(env: EmailCentreEnv, deps: EmailCentreDeps, sendKey: string, providerMessageId: string): Promise<number> {
  const res = await callEarly<{ linked?: boolean; events?: EarlyEmailEvent[] }>(env, providerMessageId, "early-link", { sendKey });
  if (!res.linked) return 0;
  const events = [...(res.events ?? [])].sort((a, b) => (a.createdAt ?? a.receivedAt).localeCompare(b.createdAt ?? b.receivedAt));
  let applied = 0;
  for (const e of events) {
    const r = await applyProviderEvent(env, deps, sendKey, e);
    if (r.changed) applied += 1;
  }
  const marked = await callLedger<{ changed: boolean; record: EmailRecord }>(env, sendKey, "mark-linked");
  if (marked.changed) await mirror(env, marked.record);
  return applied;
}

/** Mirror the record into KV: list metadata, day index (sorted by key), id → send key. */
async function mirror(env: EmailCentreEnv, record: EmailRecord): Promise<void> {
  const kv = env.TRACKING_STORE!;
  const summary = toEmailSummary(record);
  const day = londonDay(new Date(record.createdAt));
  await kv.put(SUMMARY_KEY(record.id), JSON.stringify(summary), { expirationTtl: RETENTION_SECONDS });
  await kv.put(`${DAY_PREFIX}${day}:${record.createdAt}:${record.id}`, "1", { expirationTtl: RETENTION_SECONDS, metadata: summary });
  await kv.put(KEY_OF(record.id), record.sendKey, { expirationTtl: RETENTION_SECONDS });
  if (record.providerMessageId) await kv.put(MSG_KEY(record.providerMessageId), record.sendKey, { expirationTtl: RETENTION_SECONDS });
}

async function transition(env: EmailCentreEnv, deps: EmailCentreDeps, sendKey: string, t: Omit<EmailTransition, "at"> & { at?: string }, expectStatus?: EmailStatus) {
  const res = await callLedger<{ changed: boolean; record: EmailRecord }>(env, sendKey, "transition", {
    transition: { ...t, at: t.at ?? nowOf(deps).toISOString() },
    ...(expectStatus ? { expectStatus } : {}),
  });
  if (res.changed) {
    await mirror(env, res.record);
    await maybeAlertOwner(env, deps, res.record);
  }
  return res;
}

async function maybeAlertOwner(env: EmailCentreEnv, deps: EmailCentreDeps, record: EmailRecord): Promise<void> {
  if (!EMAIL_ATTENTION_STATUSES.includes(record.status) || record.ownerAlertedAt || record.isTest || !deps.alertOwner) return;
  // Claim the alert first (once per email), then send it.
  const claimed = await callLedger<{ changed: boolean }>(env, record.sendKey, "mark-alerted").catch(() => ({ changed: false }));
  if (!claimed.changed) return;
  await deps
    .alertOwner(env, {
      subject: `Email Centre: ${EMAIL_STATUS_LABELS[record.status]} — ${record.subject}`.slice(0, 200),
      body: [
        `An email needs your attention in Owner Dashboard → Email Centre.`,
        ``,
        `Status: ${EMAIL_STATUS_LABELS[record.status]}`,
        `To: ${record.toName ? `${record.toName} <${record.to}>` : record.to}`,
        `Subject: ${record.subject}`,
        record.ref ? `Booking / enquiry: ${record.ref}` : "",
        record.lastError ? `Error: ${record.lastError}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    })
    .catch(() => undefined);
}

export type SendCentralEmailInput = {
  /** Stable key for THIS email (same key = same email). */
  sendKey: string;
  type: string;
  to: string;
  toName?: string;
  ref?: string;
  isTest?: boolean;
  email: RenderedBrandedEmail;
  /** Hidden copy to the business mailbox (as today's customer emails). */
  ownerCopy?: boolean;
};

export type SendCentralEmailResult = {
  ok: boolean;
  duplicate: boolean;
  status: EmailStatus;
  id?: string;
  error?: string;
};

function allowlisted(env: EmailCentreEnv, to: string): boolean {
  const list = (env.EMAIL_CENTRE_ALLOWLIST ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return list.length === 0 || list.includes(to.trim().toLowerCase());
}

/** Build the exact provider request once; every attempt sends these bytes. */
function providerPayload(env: EmailCentreEnv, input: SendCentralEmailInput): string {
  const fromEmail = env.BOOKING_FROM_EMAIL?.trim() || BUSINESS_MAILBOX;
  return JSON.stringify({
    from: `My Airport Taxi NI <${fromEmail}>`,
    to: [input.toName ? `${input.toName.replace(/[<>"]/g, "")} <${input.to}>` : input.to],
    ...(input.ownerCopy ? { bcc: [BUSINESS_MAILBOX] } : {}),
    reply_to: fromEmail,
    subject: input.email.subject,
    html: input.email.html,
    text: input.email.text,
    headers: { ...AUTOMATED_EMAIL_HEADERS, "X-Entity-Ref-ID": emailIdForSendKey(input.sendKey) },
  });
}

/**
 * Send one customer email through the ledger. Never sends the same send key twice:
 * an existing record is returned as a duplicate (use retryCentralEmail to retry).
 */
export async function sendCentralEmail(
  env: EmailCentreEnv,
  deps: EmailCentreDeps,
  input: SendCentralEmailInput,
): Promise<SendCentralEmailResult> {
  if (!emailCentreEnabled(env)) return { ok: false, duplicate: false, status: "skipped", error: "email_centre_off" };
  if (!isValidSendKey(input.sendKey)) return { ok: false, duplicate: false, status: "failed", error: "invalid_send_key" };
  const begin: EmailLedgerBegin = {
    sendKey: input.sendKey,
    type: input.type,
    to: input.to,
    ...(input.toName ? { toName: input.toName } : {}),
    subject: input.email.subject,
    ...(input.ref ? { ref: input.ref } : {}),
    isTest: input.isTest === true,
    payload: providerPayload(env, input),
  };
  const started = await callLedger<{ created: boolean; record: EmailRecord; error?: string }>(env, input.sendKey, "begin", begin);
  if (!started.record) return { ok: false, duplicate: false, status: "failed", error: started.error ?? "ledger_error" };
  if (!started.created) return { ok: true, duplicate: true, status: started.record.status, id: started.record.id };
  await env.TRACKING_STORE!.put(HTML_KEY(started.record.id), input.email.html, { expirationTtl: RETENTION_SECONDS });
  await mirror(env, started.record);
  if (!allowlisted(env, input.to)) {
    await transition(env, deps, input.sendKey, { to: "skipped", source: "system", note: "recipient not on the preview allowlist" });
    return { ok: true, duplicate: false, status: "skipped", id: started.record.id };
  }
  const attempted = await attempt(env, deps, input.sendKey, "send");
  return { ok: attempted.status !== "failed", duplicate: false, status: attempted.status, id: started.record.id, ...(attempted.error ? { error: attempted.error } : {}) };
}

/** Resend's allowance refusals (429 daily_quota_exceeded / monthly_quota_exceeded). */
export function quotaRefusal(status: number, body: string): "daily_quota" | "monthly_quota" | null {
  if (status !== 429) return null;
  let name = "";
  try {
    name = String((JSON.parse(body) as { name?: string }).name ?? "");
  } catch {
    name = "";
  }
  if (name === "daily_quota_exceeded" || /daily (email )?(sending )?quota/i.test(body)) return "daily_quota";
  if (name === "monthly_quota_exceeded" || /monthly (email )?(sending )?quota/i.test(body)) return "monthly_quota";
  return null;
}

/** Record "Needs review" for an email that can no longer be reconciled. Nothing is re-sent. */
async function markNeedsReview(env: EmailCentreEnv, deps: EmailCentreDeps, record: EmailRecord): Promise<void> {
  await transition(
    env,
    deps,
    record.sendKey,
    { to: "needs_review", source: "sweep", note: "delivery not confirmed within the provider's 24-hour window; nothing re-sent" },
    record.status,
  );
}

/** One provider attempt under a short lease. Same key + identical payload every time. */
async function attempt(
  env: EmailCentreEnv,
  deps: EmailCentreDeps,
  sendKey: string,
  mode: "send" | "reconcile",
): Promise<{ status: EmailStatus; error?: string }> {
  const token = crypto.randomUUID();
  const lease = await callLedger<{ acquired: boolean }>(env, sendKey, "lease", { token, ttlMs: 60_000 });
  if (!lease.acquired) return { status: "sending", error: "attempt_in_progress" };
  try {
    const state = await callLedger<{ record: EmailRecord; payload?: string }>(env, sendKey, "get", { includePayload: true });
    const record = state.record;
    if (!state.payload) return { status: record.status, error: "payload_missing" };
    // An email that may already have reached the provider is only ever reconciled.
    if (record.mayHaveBeenSent) mode = "reconcile";
    if (reconcileOverdue(record, nowOf(deps))) {
      await markNeedsReview(env, deps, record);
      return { status: "needs_review" };
    }
    if (mode === "send" && !["queued", "failed"].includes(record.status)) return { status: record.status };
    if (mode === "reconcile" && !["uncertain", "queued", "failed"].includes(record.status)) return { status: record.status };
    if (!env.RESEND_API_KEY?.trim()) {
      await transition(env, deps, sendKey, { to: mode === "reconcile" ? "uncertain" : "queued", source: "system", error: "Resend is not configured", nextAttemptAt: new Date(nowOf(deps).getTime() + 15 * 60_000).toISOString() });
      return { status: mode === "reconcile" ? "uncertain" : "queued", error: "not_configured" };
    }
    const fetchImpl = deps.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
          "Content-Type": "application/json",
          "Idempotency-Key": sendKey,
        },
        body: state.payload,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      // The request may have reached the provider: never blind re-send. Reconcile later.
      const message = error instanceof Error ? error.message : "network error";
      await transition(env, deps, sendKey, {
        to: "uncertain",
        source: "provider",
        error: `No response from the email service (${message}).`,
        countAttempt: true,
        nextAttemptAt: new Date(nowOf(deps).getTime() + 5 * 60_000).toISOString(),
      });
      return { status: "uncertain", error: message };
    }
    const text = await res.text().catch(() => "");
    if (res.ok) {
      let id = "";
      try {
        id = String((JSON.parse(text) as { id?: string }).id ?? "");
      } catch {
        id = "";
      }
      if (!id) {
        await transition(env, deps, sendKey, { to: "uncertain", source: "provider", error: "Accepted without an email id.", countAttempt: true, nextAttemptAt: new Date(nowOf(deps).getTime() + 5 * 60_000).toISOString() });
        return { status: "uncertain" };
      }
      const done = await transition(env, deps, sendKey, { to: "accepted", source: "provider", providerMessageId: id, countAttempt: true, note: mode === "reconcile" ? "reconciled with the same key" : undefined });
      // Delivery events that arrived before this moment are applied now (the sweep repeats this if it fails).
      await linkEarlyEvents(env, deps, sendKey, id).catch(() => 0);
      return { status: done.record?.status ?? "accepted" };
    }
    const detail = `${res.status}: ${text.slice(0, 300)}`;
    const quota = quotaRefusal(res.status, text);
    if (quota) {
      // The allowance is used up: Resend did not take the email and will not keep it.
      // Hold it until the allowance resets. This is not a failed try and uses up no retries.
      const until = quota === "daily_quota" ? dailyQuotaResetAt(nowOf(deps)) : new Date(nowOf(deps).getTime() + 6 * 3600_000);
      const why =
        quota === "daily_quota"
          ? `Resend daily allowance used up. Held; sends automatically after it resets at midnight UTC.`
          : `Resend monthly allowance used up. Held; tried again every 6 hours until the allowance resets or the plan is upgraded.`;
      await transition(env, deps, sendKey, {
        to: mode === "reconcile" ? "uncertain" : "queued",
        source: "provider",
        error: why,
        note: quota === "daily_quota" ? "daily allowance used up — held" : "monthly allowance used up — held",
        heldFor: quota,
        nextAttemptAt: until.toISOString(),
      });
      return { status: mode === "reconcile" ? "uncertain" : "queued", error: quota };
    }
    if (mode === "reconcile") {
      // The follow-up check did not get an answer. The first request may still have
      // been sent, so never mark it failed (which would allow a new copy): stay
      // "uncertain" and try the same check again; past the window it becomes
      // "Needs review".
      await transition(env, deps, sendKey, {
        to: "uncertain",
        source: "provider",
        error: `Follow-up check failed (${detail}).`,
        countAttempt: true,
        nextAttemptAt: new Date(nowOf(deps).getTime() + nextAttemptDelayMs(record.attempts + 1)).toISOString(),
      });
      return { status: "uncertain", error: detail };
    }
    if (res.status === 409 && /concurrent/i.test(text)) {
      await transition(env, deps, sendKey, { to: "uncertain", source: "provider", error: detail, countAttempt: true, nextAttemptAt: new Date(nowOf(deps).getTime() + 60_000).toISOString() });
      return { status: "uncertain", error: detail };
    }
    if (res.status === 429 || res.status >= 500) {
      const attempts = record.attempts + 1;
      if (attempts >= MAX_QUEUED_ATTEMPTS) {
        await transition(env, deps, sendKey, { to: "failed", source: "provider", error: `Gave up after ${attempts} tries. ${detail}`, countAttempt: true });
        return { status: "failed", error: detail };
      }
      // Outage or rate limit: the provider did not take it. Safe to retry with the same key.
      await transition(env, deps, sendKey, {
        to: "queued",
        source: "provider",
        error: detail,
        countAttempt: true,
        nextAttemptAt: new Date(nowOf(deps).getTime() + nextAttemptDelayMs(attempts)).toISOString(),
      });
      return { status: "queued", error: detail };
    }
    // 4xx: the request itself was refused (bad address, invalid payload). Owner decides.
    await transition(env, deps, sendKey, { to: "failed", source: "provider", error: detail, countAttempt: true });
    return { status: "failed", error: detail };
  } finally {
    await callLedger(env, sendKey, "lease-release", { token }).catch(() => undefined);
  }
}

async function sendKeyForId(env: EmailCentreEnv, id: string): Promise<string | null> {
  if (!/^em_[0-9a-f]{16}$/.test(id)) return null;
  return env.TRACKING_STORE!.get(KEY_OF(id));
}

/** Owner retry: same key for queued / failed; reconcile for uncertain. Never a new copy. */
export async function retryCentralEmail(env: EmailCentreEnv, deps: EmailCentreDeps, id: string) {
  const sendKey = await sendKeyForId(env, id);
  if (!sendKey) return { ok: false, error: "not_found" };
  const { record } = await callLedger<{ record: EmailRecord }>(env, sendKey, "get");
  if (reconcileOverdue(record, nowOf(deps))) {
    await markNeedsReview(env, deps, record);
    return { ok: false, error: retryPlan(record, nowOf(deps)).reason, status: "needs_review" as EmailStatus };
  }
  const plan = retryPlan(record, nowOf(deps));
  if (!plan.allowed) return { ok: false, error: plan.reason, status: record.status };
  const result = await attempt(env, deps, sendKey, plan.mode === "reconcile" ? "reconcile" : "send");
  return { ok: true, status: result.status, ...(result.error ? { error: result.error } : {}) };
}

/** Cron: retry due queued sends and reconcile uncertain ones (only when switched on). */
export async function runEmailCentreSweep(env: EmailCentreEnv, deps: EmailCentreDeps = {}): Promise<{ checked: number; attempted: number }> {
  if (!emailCentreEnabled(env)) return { checked: 0, attempted: 0 };
  const now = nowOf(deps);
  // Three days back: an email created late on a day reaches 25 hours two days later.
  const days = [londonDay(new Date(now.getTime() - 2 * 86400_000)), londonDay(new Date(now.getTime() - 86400_000)), londonDay(now)];
  let checked = 0;
  let attempted = 0;
  for (const day of days) {
    const page = await env.TRACKING_STORE!.list<EmailSummary>({ prefix: `${DAY_PREFIX}${day}:`, limit: 1000 });
    for (const key of page.keys) {
      const s = key.metadata;
      if (s && (s.status === "accepted" || s.status === "delivery_delayed") && !s.eventsLinkedAt) {
        // Hand-over did not finish when it was accepted: finish it now.
        const sendKey = await sendKeyForId(env, s.id);
        const { record } = sendKey ? await callLedger<{ record: EmailRecord }>(env, sendKey, "get") : { record: null as EmailRecord | null };
        if (record?.providerMessageId && !record.eventsLinkedAt) await linkEarlyEvents(env, deps, record.sendKey, record.providerMessageId).catch(() => 0);
        continue;
      }
      if (!s || (s.status !== "queued" && s.status !== "uncertain")) continue;
      checked += 1;
      const sendKey = await sendKeyForId(env, s.id);
      if (!sendKey) continue;
      const { record } = await callLedger<{ record: EmailRecord }>(env, sendKey, "get");
      // Overdue first, whatever the next try time: it must show "Needs review" on time.
      if (reconcileOverdue(record, now)) {
        await markNeedsReview(env, deps, record);
        continue;
      }
      if (record.nextAttemptAt && Date.parse(record.nextAttemptAt) > now.getTime()) continue;
      if (record.status === "queued") {
        await attempt(env, deps, sendKey, "send");
        attempted += 1;
      } else if (record.status === "uncertain") {
        await attempt(env, deps, sendKey, "reconcile");
        attempted += 1;
      }
    }
  }
  return { checked, attempted };
}

function respond(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    },
  });
}

/** Resend delivery webhook: signed, deduplicated per event, forward-only status changes. */
export async function handleResendEmailEvents(request: Request, env: EmailCentreEnv, deps: EmailCentreDeps = {}): Promise<Response> {
  if (!emailCentreEnabled(env) || !env.RESEND_EMAIL_EVENTS_SECRET) return new Response("Not found", { status: 404 });
  const body = await request.text();
  const ok = await verifyResendWebhookSignature({
    secret: env.RESEND_EMAIL_EVENTS_SECRET,
    id: request.headers.get("svix-id"),
    timestamp: request.headers.get("svix-timestamp"),
    signatureHeader: request.headers.get("svix-signature"),
    body,
  });
  if (!ok) return new Response("Invalid signature", { status: 401 });
  let event: { type?: string; created_at?: string; data?: { email_id?: string; bounce?: { message?: string }; failed?: { reason?: string } } };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Bad payload", { status: 400 });
  }
  const status = statusForResendEvent(String(event.type ?? ""));
  const emailId = event.data?.email_id;
  if (!status || !emailId) return new Response("ignored", { status: 200 });
  const webhookEventId = request.headers.get("svix-id") ?? "";
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(webhookEventId) || !/^[A-Za-z0-9_-]{1,120}$/.test(emailId)) return new Response("Bad payload", { status: 400 });
  const e = {
    webhookEventId,
    type: String(event.type),
    ...(event.created_at ? { createdAt: String(event.created_at).slice(0, 40) } : {}),
    ...(event.data?.bounce?.message ? { error: event.data.bounce.message.slice(0, 300) } : {}),
    ...(event.data?.failed?.reason ? { error: event.data.failed.reason.slice(0, 300) } : {}),
  };
  let sendKey = await env.TRACKING_STORE!.get(MSG_KEY(emailId));
  if (!sendKey) {
    // Not logged yet (or not an Email Centre email): hold it with its provider id. If the
    // email was linked in the meantime, the hold answers with its send key instead.
    const held = await callEarly<{ held?: boolean; sendKey?: string }>(env, emailId, "early-hold", { event: e });
    if (held.held) return new Response("held", { status: 200 });
    sendKey = held.sendKey ?? null;
    if (!sendKey) return new Response("Try again", { status: 503 });
  }
  await applyProviderEvent(env, deps, sendKey, e);
  return new Response("ok", { status: 200 });
}

export type EmailCentreBookingLookup = (env: EmailCentreEnv, ref: string) => Promise<Record<string, unknown> | null>;

/** Owner-only Email Centre API. */
export async function handleEmailCentreOwnerRoute(
  request: Request,
  env: EmailCentreEnv,
  origin: string | null,
  deps: EmailCentreDeps & { bookingLookup?: EmailCentreBookingLookup } = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/owner/email-centre")) return null;
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized" }, 401, origin);
  if (!emailCentreEnabled(env)) return respond({ error: "The Email Centre is switched off.", enabled: false }, 404, origin);
  const kv = env.TRACKING_STORE!;

  if (url.pathname === "/owner/email-centre" && request.method === "GET") {
    const today = londonDay(nowOf(deps));
    const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("from") ?? "") ? url.searchParams.get("from")! : londonDay(new Date(nowOf(deps).getTime() - 6 * 86400_000));
    const to = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to")! : today;
    // At most 92 days per search (the ledger keeps 90 days).
    const earliest = new Date(`${to}T12:00:00Z`);
    earliest.setUTCDate(earliest.getUTCDate() - 91);
    const fromClamped = from < earliest.toISOString().slice(0, 10) ? earliest.toISOString().slice(0, 10) : from;
    const statusParam = url.searchParams.get("status") ?? "";
    const filter: EmailCentreFilter = {
      q: url.searchParams.get("q")?.slice(0, 100) || undefined,
      type: url.searchParams.get("type")?.slice(0, 60) || undefined,
      ref: url.searchParams.get("ref")?.slice(0, 80) || undefined,
      status: statusParam === "attention" || (EMAIL_STATUSES as readonly string[]).includes(statusParam) ? (statusParam as EmailCentreFilter["status"]) : undefined,
      includeTests: url.searchParams.get("tests") === "1",
    };
    const items: EmailSummary[] = [];
    const types = new Set<string>();
    let day = fromClamped;
    let guard = 0;
    while (day <= to && guard < 92) {
      guard += 1;
      let cursor: string | undefined;
      do {
        const page = await kv.list<EmailSummary>({ prefix: `${DAY_PREFIX}${day}:`, limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const k of page.keys) {
          if (!k.metadata) continue;
          types.add(k.metadata.type);
          // Show "Needs review" as soon as an uncertain email passes the window, even if the sweep has not run yet.
          const shown = { ...k.metadata, status: effectiveEmailStatus(k.metadata, nowOf(deps)) };
          if (matchesEmailFilter(shown, filter)) items.push(shown);
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      const d = new Date(`${day}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      day = d.toISOString().slice(0, 10);
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    // One row per email: an index key per status change may exist; keep the newest summary.
    const byId = new Map<string, EmailSummary>();
    for (const it of items) if (!byId.has(it.id) || byId.get(it.id)!.updatedAt < it.updatedAt) byId.set(it.id, it);
    const list = [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 500);
    const counts: Record<string, number> = {};
    for (const it of list) counts[it.status] = (counts[it.status] ?? 0) + 1;
    return respond({ ok: true, from: fromClamped, to, items: list, counts, types: [...types].sort() }, 200, origin);
  }

  if (url.pathname === "/owner/email-centre/detail" && request.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    const sendKey = await sendKeyForId(env, id);
    if (!sendKey) return respond({ error: "Not found" }, 404, origin);
    let { record } = await callLedger<{ record: EmailRecord }>(env, sendKey, "get");
    if (reconcileOverdue(record, nowOf(deps))) {
      await markNeedsReview(env, deps, record);
      record = (await callLedger<{ record: EmailRecord }>(env, sendKey, "get")).record;
    }
    const html = await kv.get(HTML_KEY(id));
    const booking = record.ref && deps.bookingLookup ? await deps.bookingLookup(env, record.ref).catch(() => null) : null;
    return respond({ ok: true, record, html, booking, retry: retryPlan(record, nowOf(deps)) }, 200, origin);
  }

  if (url.pathname === "/owner/email-centre/retry" && request.method === "POST") {
    const body = (await request.json().catch(() => ({}))) as { id?: string };
    const result = await retryCentralEmail(env, deps, String(body.id ?? ""));
    return respond(result, result.ok ? 200 : 409, origin);
  }

  return respond({ error: "Not found" }, 404, origin);
}
