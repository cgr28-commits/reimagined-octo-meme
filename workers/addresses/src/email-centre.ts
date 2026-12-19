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

import type { EmailRelevance } from "./email-ledger-do";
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
  reconcileDelayMs,
  reconcileOverdue,
  retryPlan,
  statusForResendEvent,
  indexRowToSummary,
  toEmailIndexRow,
  type EmailIndexRow,
  type EmailCentreFilter,
  type EmailRecord,
  type EmailStatus,
  type EmailSummary,
  type EmailTransition,
} from "../shared/email-ledger";
import { AUTOMATED_EMAIL_HEADERS } from "../shared/inbound-email-guard";
import type { RenderedBrandedEmail } from "../shared/branded-email-template";
import type { EarlyEmailEvent, EmailLedgerBegin } from "./email-ledger-do";
import { EMAIL_INDEX_NAME, SWEEP_BATCH } from "./email-index-do";
import { verifyResendWebhookSignature } from "./owner-inbox-store";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";

export type EmailCentreEnv = DriverAuthEnv & {
  EMAIL_CENTRE_ENABLED?: string;
  EMAIL_LEDGER?: DurableObjectNamespace;
  /** Email Centre list and background schedule (one Durable Object). No Workers KV is used. */
  EMAIL_INDEX?: DurableObjectNamespace;
  RESEND_API_KEY?: string;
  BOOKING_FROM_EMAIL?: string;
  /** Signing secret of the SEPARATE Resend webhook for delivery events. */
  RESEND_EMAIL_EVENTS_SECRET?: string;
  /** Comma-separated recipients allowed in preview / staging. Unset in production. */
  EMAIL_CENTRE_ALLOWLIST?: string;
  /**
   * Comma-separated email types that existing senders hand to the Email Centre
   * (Stage 1: "golf_ack" only). Unset = none: every email stays on its old sender.
   */
  EMAIL_CENTRE_TYPES?: string;
  /**
   * Comma-separated email types migrated for EVERY recipient (owner-approved stage by stage;
   * 7 Dec 2026: "golf_ack"). Types listed here skip the test-only gates below.
   */
  EMAIL_CENTRE_LIVE_TYPES?: string;
};

/** Tag on every email the Email Centre sends; delivery notices without it are ignored. */
export const EMAIL_CENTRE_TAG = { name: "source", value: "email_centre" } as const;

/** True only for a notice whose email carries the Email Centre tag (Resend sends tags as an object or a list). */
export function hasEmailCentreTag(tags: unknown): boolean {
  if (Array.isArray(tags)) {
    return tags.some((t) => t && typeof t === "object" && (t as { name?: unknown }).name === EMAIL_CENTRE_TAG.name && (t as { value?: unknown }).value === EMAIL_CENTRE_TAG.value);
  }
  if (tags && typeof tags === "object") return (tags as Record<string, unknown>)[EMAIL_CENTRE_TAG.name] === EMAIL_CENTRE_TAG.value;
  return false;
}

/**
 * Stage 1 routing (owner-approved 7 Dec 2026, test mode): an existing sender hands an
 * email to the Email Centre ONLY when every gate passes. Anything else stays on the
 * old sender exactly as today — never skipped, never sent by both.
 *  1. the Email Centre is on (EMAIL_CENTRE_ENABLED = "1" with its storage bound);
 *  2. the type is listed in EMAIL_CENTRE_TYPES;
 *  3. the enquiry is a test enquiry;
 *  4. the recipient is on EMAIL_CENTRE_ALLOWLIST, which must not be empty.
 * Real customers (non-test enquiries) are never routed in Stage 1's test mode.
 * A type listed in EMAIL_CENTRE_LIVE_TYPES (an owner-approved migrated stage) is routed for
 * every recipient once the Email Centre is on.
 */
export function routeToEmailCentre(env: EmailCentreEnv, type: string, facts: { to: string; isTest: boolean }): boolean {
  if (!emailCentreEnabled(env)) return false;
  // Migrated stage (owner-approved): this type goes through the Email Centre for everyone.
  const live = (env.EMAIL_CENTRE_LIVE_TYPES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (live.includes(type)) return true;
  const types = (env.EMAIL_CENTRE_TYPES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!types.includes(type)) return false;
  if (facts.isTest !== true) return false;
  const list = (env.EMAIL_CENTRE_ALLOWLIST ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return list.length > 0 && list.includes(facts.to.trim().toLowerCase());
}

export type EmailCentreDeps = {
  fetchImpl?: typeof fetch;
  /**
   * Current-status check for a held email (see SendCentralEmailInput.relevance). Returns
   * { ok: false, reason } when the email would now be wrong. Throwing = cannot tell: the email
   * stays held and is checked again later (never sent unchecked).
   */
  stillRelevant?: (env: EmailCentreEnv, relevance: EmailRelevance) => Promise<{ ok: boolean; reason?: string }>;
  now?: () => Date;
  /** Owner alert for failed / bounced / uncertain emails (operational path, bookings@). */
  alertOwner?: (env: EmailCentreEnv, alert: { subject: string; body: string }) => Promise<unknown>;
};

export function emailCentreEnabled(env: EmailCentreEnv): boolean {
  return env.EMAIL_CENTRE_ENABLED === "1" && Boolean(env.EMAIL_LEDGER && env.EMAIL_INDEX);
}

async function callIndex<T>(env: EmailCentreEnv, action: string, body: unknown = {}): Promise<T> {
  const ns = env.EMAIL_INDEX!;
  const res = await ns.get(ns.idFromName(EMAIL_INDEX_NAME)).fetch(`https://email-index/${action}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Email Centre index HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Delivery records for one booking (read-only), used as evidence. The list is kept for 90 days.
 * `complete` is false when the window held more emails than one lookup returns.
 */
export async function listEmailsForBooking(
  env: EmailCentreEnv,
  refs: string[],
  from: string,
  to: string,
): Promise<{ available: boolean; complete: boolean; rows: EmailSummary[] }> {
  if (!emailCentreEnabled(env) || !env.EMAIL_INDEX) return { available: false, complete: false, rows: [] };
  const wanted = new Set(refs.map((r) => r.trim().toUpperCase()).filter(Boolean));
  const { rows } = await callIndex<{ rows: EmailIndexRow[] }>(env, "list", { from, to, limit: 2000 });
  return {
    available: true,
    complete: rows.length < 2000,
    rows: rows.filter((r) => wanted.has(String(r.ref ?? "").trim().toUpperCase())).map(indexRowToSummary),
  };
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
  await callLedger(env, sendKey, "mark-linked");
  return applied;
}

async function transition(env: EmailCentreEnv, deps: EmailCentreDeps, sendKey: string, t: Omit<EmailTransition, "at"> & { at?: string }, expectStatus?: EmailStatus) {
  const res = await callLedger<{ changed: boolean; record: EmailRecord }>(env, sendKey, "transition", {
    transition: { ...t, at: t.at ?? nowOf(deps).toISOString() },
    ...(expectStatus ? { expectStatus } : {}),
  });
  if (res.changed) await maybeAlertOwner(env, deps, res.record);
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
  /** Do not send after this time (ISO), e.g. a reminder after the pickup: skipped, never sent late. */
  notAfter?: string;
  /** Thread the email under a message the customer sent (automatic acknowledgements only). */
  inReplyTo?: string;
  /**
   * The booking / quotation this email depends on. Before any send that is not the immediate
   * first attempt (a held, queued or retried email), deps.stillRelevant re-checks it; if it is no
   * longer current (confirmed, cancelled, paid, expired, superseded) the email is skipped.
   */
  relevance?: EmailRelevance;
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

/** A single Message-ID such as <abc@host>; anything else is dropped (never header injection). */
function threadHeader(value: string | undefined): string {
  const v = String(value ?? "").trim();
  return /^<[^<>\s\r\n]{3,250}>$/.test(v) ? v : "";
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
    headers: {
      ...AUTOMATED_EMAIL_HEADERS,
      "X-Entity-Ref-ID": emailIdForSendKey(input.sendKey),
      ...(threadHeader(input.inReplyTo) ? { "In-Reply-To": threadHeader(input.inReplyTo), References: threadHeader(input.inReplyTo) } : {}),
    },
    tags: [EMAIL_CENTRE_TAG],
  });
}

/** Email Centre statuses whose outcome is not known yet: a resend could make a second copy. */
export const EMAIL_OUTCOME_PENDING: readonly EmailStatus[] = ["queued", "sending", "uncertain", "needs_review", "accepted", "delivery_delayed"];

/**
 * Current status of one Email Centre email, for "may I resend?" decisions.
 * Throws if the Email Centre cannot be read: callers must then refuse (fail closed).
 */
export async function centralEmailStatus(env: EmailCentreEnv, sendKey: string): Promise<EmailStatus | null> {
  if (!env.EMAIL_LEDGER || !isValidSendKey(sendKey)) throw new Error("email_centre_unavailable");
  const got = await callLedger<{ record?: EmailRecord | null }>(env, sendKey, "get");
  return got.record?.status ?? null;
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
    ...(input.notAfter ? { notAfter: input.notAfter } : {}),
    ...(input.relevance ? { relevance: input.relevance } : {}),
    payload: providerPayload(env, input),
  };
  // No record, no send: if Cloudflare cannot store the record (error or quota), nothing is sent.
  let started: { created: boolean; record: EmailRecord; error?: string };
  try {
    started = await callLedger<{ created: boolean; record: EmailRecord; error?: string }>(env, input.sendKey, "begin", begin);
  } catch (error) {
    return { ok: false, duplicate: false, status: "failed", error: `ledger_unavailable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200) };
  }
  if (!started.record) return { ok: false, duplicate: false, status: "failed", error: started.error ?? "ledger_error" };
  if (!started.created) return { ok: true, duplicate: true, status: started.record.status, id: started.record.id };
  if (input.notAfter && nowOf(deps).getTime() > Date.parse(input.notAfter)) {
    await transition(env, deps, input.sendKey, { to: "skipped", source: "system", note: "too late to be useful — not sent" });
    return { ok: true, duplicate: false, status: "skipped", id: started.record.id };
  }
  if (!allowlisted(env, input.to)) {
    await transition(env, deps, input.sendKey, { to: "skipped", source: "system", note: "recipient not on the preview allowlist" });
    return { ok: true, duplicate: false, status: "skipped", id: started.record.id };
  }
  const attempted = await attempt(env, deps, input.sendKey, "send", { firstAttempt: true });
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
  opts: { firstAttempt?: boolean } = {},
): Promise<{ status: EmailStatus; error?: string }> {
  const token = crypto.randomUUID();
  const lease = await callLedger<{ acquired: boolean }>(env, sendKey, "lease", { token, ttlMs: 60_000 });
  if (!lease.acquired) return { status: "sending", error: "attempt_in_progress" };
  try {
    const state = await callLedger<{ record: EmailRecord; payload?: string; relevance?: EmailRelevance }>(env, sendKey, "get", { includePayload: true });
    const record = state.record;
    if (!state.payload) return { status: record.status, error: "payload_missing" };
    // An email that may already have reached the provider is only ever reconciled.
    if (record.mayHaveBeenSent) mode = "reconcile";
    if (reconcileOverdue(record, nowOf(deps))) {
      await markNeedsReview(env, deps, record);
      return { status: "needs_review" };
    }
    if (mode === "send" && !["queued", "failed"].includes(record.status)) return { status: record.status };
    if (mode === "reconcile" && !["uncertain", "sending", "queued", "failed"].includes(record.status)) return { status: record.status };
    // Too late to be useful (e.g. a reminder after the pickup) and never reached the provider: skip it.
    if (record.notAfter && !record.mayHaveBeenSent && record.status === "queued" && nowOf(deps).getTime() > Date.parse(record.notAfter)) {
      await transition(env, deps, sendKey, { to: "skipped", source: "system", note: "too late to be useful — not sent" });
      return { status: "skipped" };
    }
    // A held / queued / retried email: is the booking or quotation it is about still current?
    // (The immediate first attempt is sent the moment its sender decided it, so it is not re-checked.)
    if (!opts.firstAttempt && state.relevance && deps.stillRelevant && ["queued", "failed", "uncertain", "sending"].includes(record.status)) {
      let check: { ok: boolean; reason?: string };
      try {
        check = await deps.stillRelevant(env, state.relevance);
      } catch (error) {
        // A check may ask for the email to stay held until a set time (review emails outside their
        // sending hours carry holdUntil). Anything else is checked again in 10 minutes, as before.
        const nowMs = nowOf(deps).getTime();
        const untilMs = Date.parse(String((error as { holdUntil?: unknown } | null)?.holdUntil ?? ""));
        const heldOnPurpose = Number.isFinite(untilMs) && untilMs > nowMs;
        const nextMs = heldOnPurpose ? Math.min(untilMs, nowMs + 24 * 3_600_000) : nowMs + 10 * 60_000;
        const why = error instanceof Error ? error.message : "error";
        await transition(env, deps, sendKey, {
          to: "queued",
          source: "system",
          // A hold until a set time is not a fault (a review email outside its sending hours): say so plainly.
          error: heldOnPurpose ? `Held on purpose: ${why}. Checked again at the next attempt time.` : `Could not check the booking / quotation before sending (${why}); held and checked again.`,
          nextAttemptAt: new Date(nextMs).toISOString(),
        });
        return { status: "queued", error: "relevance_check_failed" };
      }
      if (!check.ok) {
        if (record.mayHaveBeenSent) {
          // An earlier try may have reached the customer: never send again (it would now be
          // wrong), and do not claim it was never sent. Shown as "Needs review".
          await transition(env, deps, sendKey, { to: "needs_review", source: "system", note: `no longer current (${check.reason ?? "status changed"}); an earlier try may have been delivered — not sent again` });
          return { status: "needs_review" };
        }
        await transition(env, deps, sendKey, { to: "skipped", source: "system", note: `no longer current — not sent (${check.reason ?? "status changed"})` });
        return { status: "skipped" };
      }
    }
    if (!env.RESEND_API_KEY?.trim()) {
      await transition(env, deps, sendKey, { to: mode === "reconcile" ? "uncertain" : "queued", source: "system", error: "Resend is not configured", nextAttemptAt: new Date(nowOf(deps).getTime() + 15 * 60_000).toISOString() });
      return { status: mode === "reconcile" ? "uncertain" : "queued", error: "not_configured" };
    }
    // Record "sending" BEFORE the request. If Cloudflare cannot store it (error or quota),
    // nothing is sent. If the reply cannot be recorded afterwards, the email stays
    // "sending", which is only ever reconciled with the same key — never sent afresh.
    await transition(env, deps, sendKey, { to: "sending", source: "system", note: mode === "reconcile" ? "follow-up check" : undefined });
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
        nextAttemptAt: new Date(nowOf(deps).getTime() + reconcileDelayMs(record.attempts + 1)).toISOString(),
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
        nextAttemptAt: new Date(nowOf(deps).getTime() + reconcileDelayMs(record.attempts + 1)).toISOString(),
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
      // Rate limit (429): refused, not taken. Outage (5xx): it MAY have been taken, so from
      // now on it is only ever retried with the same key inside the window, never sent afresh.
      await transition(env, deps, sendKey, {
        to: "queued",
        source: "provider",
        error: detail,
        countAttempt: true,
        ...(res.status >= 500 ? { mayHaveBeenSent: true } : {}),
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
  const { row } = await callIndex<{ row: EmailIndexRow | null }>(env, "get", { id });
  return row?.sendKey ?? null;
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
/**
 * Background work for the emails that are DUE (from the index, no scan): send a queued
 * email, run a follow-up check, mark "Needs review" on time, skip one that is too late,
 * or finish a hand-over of held delivery notices. Delivery itself comes from Resend's
 * webhook. Called by the index's alarm, which only exists while something is due.
 * Stops early on a provider outage (the rest wait for the next alarm, with backoff).
 */
export async function runEmailCentreSweep(
  env: EmailCentreEnv,
  deps: EmailCentreDeps = {},
  opts: { limit?: number } = {},
): Promise<{ checked: number; attempted: number; deferred?: boolean }> {
  if (!emailCentreEnabled(env)) return { checked: 0, attempted: 0 };
  const now = nowOf(deps);
  const { rows } = await callIndex<{ rows: EmailIndexRow[] }>(env, "due", { now: now.toISOString(), limit: opts.limit ?? SWEEP_BATCH });
  let checked = 0;
  let attempted = 0;
  let outages = 0;
  for (const row of rows) {
    checked += 1;
    const { record } = await callLedger<{ record: EmailRecord }>(env, row.sendKey, "get");
    if (!record) continue;
    // Overdue first, whatever the next try time: it must show "Needs review" on time.
    if (reconcileOverdue(record, now)) {
      await markNeedsReview(env, deps, record);
      continue;
    }
    if ((record.status === "accepted" || record.status === "delivery_delayed") && record.providerMessageId && !record.eventsLinkedAt) {
      await linkEarlyEvents(env, deps, record.sendKey, record.providerMessageId).catch(() => 0);
      continue;
    }
    const notYet = record.nextAttemptAt && Date.parse(record.nextAttemptAt) > now.getTime();
    const tooLate = record.notAfter && Date.parse(record.notAfter) <= now.getTime() && !record.mayHaveBeenSent && record.status === "queued";
    if (notYet && !tooLate) {
      // Woken early (an index row older than the record): push the fresh row so the schedule is right.
      await callIndex(env, "upsert", { row: toEmailIndexRow(record) }).catch(() => undefined);
      continue;
    }
    let result: { status: EmailStatus; error?: string } | null = null;
    if (record.status === "queued") result = await attempt(env, deps, record.sendKey, "send");
    else if (record.status === "uncertain" || record.status === "sending") result = await attempt(env, deps, record.sendKey, "reconcile");
    if (!result) continue;
    attempted += 1;
    // Circuit breaker: two outages in a row (or a failed single probe) means the provider is
    // down — stop now; the index then sends one probe at a time with a widening gap.
    outages = /^(5\d\d|429)/.test(result.error ?? "") ? outages + 1 : 0;
    if (outages >= 2 || (rows.length === 1 && outages === 1)) return { checked, attempted, deferred: true };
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
  let event: { type?: string; created_at?: string; data?: { email_id?: string; tags?: unknown; bounce?: { message?: string }; failed?: { reason?: string } } };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Bad payload", { status: 400 });
  }
  // Resend sends notices for EVERY email on the account. Only Email Centre emails carry
  // its tag; anything else (older senders, other products) is answered 200 and dropped:
  // nothing is stored, looked up or logged for it.
  if (!hasEmailCentreTag(event.data?.tags)) return new Response("ignored", { status: 200 });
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
  // The Durable Object for this Resend email id knows its email once it is logged; until
  // then it holds the notice (no Workers KV, so no eventual-consistency gap either).
  let held: { held?: boolean; sendKey?: string };
  try {
    held = await callEarly<{ held?: boolean; sendKey?: string }>(env, emailId, "early-hold", { event: e });
  } catch {
    // Cloudflare error or quota: ask Resend to deliver the notice again later.
    return new Response("Try again", { status: 503 });
  }
  if (held.held) return new Response("held", { status: 200 });
  if (!held.sendKey) return new Response("Try again", { status: 503 });
  try {
    await applyProviderEvent(env, deps, held.sendKey, e);
  } catch {
    return new Response("Try again", { status: 503 });
  }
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
    // One request to the index (no scan): rows by creation time, widened by a day either
    // side for the UK clock, then kept to the London dates asked for.
    const shift = (day: string, n: number) => {
      const d = new Date(`${day}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + n);
      return d.toISOString().slice(0, 10);
    };
    const { rows } = await callIndex<{ rows: EmailIndexRow[] }>(env, "list", { from: `${shift(fromClamped, -1)}T00:00:00.000Z`, to: `${shift(to, 1)}T23:59:59.999Z`, limit: 2000 });
    for (const row of rows) {
      const day = londonDay(new Date(row.createdAt));
      if (day < fromClamped || day > to) continue;
      const summary = indexRowToSummary(row);
      types.add(summary.type);
      // Show "Needs review" as soon as an uncertain email passes the window, even before the alarm runs.
      const shown = { ...summary, status: effectiveEmailStatus(summary, nowOf(deps)) };
      if (matchesEmailFilter(shown, filter)) items.push(shown);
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
    // The email as sent: from the exact request stored with the record (no separate copy).
    const { payload } = await callLedger<{ payload?: string }>(env, sendKey, "get", { includePayload: true });
    let html: string | null = null;
    try {
      html = payload ? String((JSON.parse(payload) as { html?: string }).html ?? "") || null : null;
    } catch {
      html = null;
    }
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
