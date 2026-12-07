/**
 * Email Centre ledger: one record per customer email ("send"), keyed by a stable send
 * key (e.g. "golf-confirmation:MATNI-BQ-…:v2"). The same key always means the same
 * email, so retries, double clicks, webhooks and Worker restarts can never create a
 * second copy. Pure rules here; the EmailLedger Durable Object applies them atomically.
 *
 * Status honesty (owner rule, 6 Dec 2026):
 *  - "accepted" = the email service took it. "delivered" ONLY from a signed delivery
 *    webhook; never inferred.
 *  - "uncertain" = the request may or may not have reached the service (timeout,
 *    lost response). It is never re-sent blindly: it is reconciled by repeating the
 *    IDENTICAL request with the SAME idempotency key while the service still holds
 *    that key (24 hours at Resend), which returns the original email if it was sent.
 *    After that window it needs owner review; nothing is sent automatically.
 *  - "queued" = the service was unavailable or rate-limited (429 / 5xx); safe to
 *    retry with the same key later.
 */

export const EMAIL_STATUSES = [
  "queued",
  "sending",
  "uncertain",
  "accepted",
  "delivery_delayed",
  "delivered",
  "bounced",
  "complained",
  "failed",
  "needs_review",
  "skipped",
] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export const EMAIL_STATUS_LABELS: Record<EmailStatus, string> = {
  queued: "Queued",
  sending: "Sending",
  uncertain: "Uncertain — checking",
  accepted: "Accepted",
  delivery_delayed: "Delivery delayed",
  delivered: "Delivered",
  bounced: "Bounced",
  complained: "Marked as spam",
  failed: "Failed",
  needs_review: "Needs review",
  skipped: "Not sent (test / switched off)",
};

/** Statuses the owner is alerted about once. */
export const EMAIL_ATTENTION_STATUSES: readonly EmailStatus[] = ["failed", "bounced", "complained", "needs_review"];

export type EmailQuotaHold = "daily_quota" | "monthly_quota";

export type EmailEventSource = "system" | "provider" | "webhook" | "owner" | "sweep";

export type EmailHistoryEntry = {
  at: string;
  from: EmailStatus | "new";
  to: EmailStatus;
  source: EmailEventSource;
  note?: string;
};

export type EmailRecord = {
  /** Short stable id derived from the send key (used in URLs). */
  id: string;
  sendKey: string;
  /** e.g. "golf_confirmation", "airport_quote", "inbound_ack". */
  type: string;
  to: string;
  toName?: string;
  subject: string;
  /** Booking / enquiry reference (MAT-…, MATNI-BQ-…, payment reference). */
  ref?: string;
  isTest: boolean;
  status: EmailStatus;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  /** First attempt time: the provider keeps an idempotency key 24h from here. */
  firstAttemptAt?: string;
  nextAttemptAt?: string;
  providerMessageId?: string;
  lastError?: string;
  deliveredAt?: string;
  ownerAlertedAt?: string;
  /**
   * Set once a request may have reached the email service without a confirmed reply
   * (no response / timeout). From then on the email can only be reconciled with the
   * same key inside the provider's 24-hour window, never sent as a new copy.
   */
  mayHaveBeenSent?: boolean;
  /** Early delivery events (held before the email was logged) have been handed over. */
  eventsLinkedAt?: string;
  /** Refused because the Resend allowance is used up; waits for the reset (not a failed try). */
  heldFor?: EmailQuotaHold;
  /**
   * Do not send after this time (e.g. a pickup reminder is useless after the pickup).
   * An email that never reached the provider is then skipped, never sent late.
   */
  notAfter?: string;
  /** Increases on every change; the index ignores an update older than what it holds. */
  version?: number;
  /** Provider webhook event ids already applied (dedupe). */
  webhookEventIds: string[];
  history: EmailHistoryEntry[];
};

/** Resend keeps idempotency keys 24 hours; reconcile only well inside that window. */
export const RECONCILE_WINDOW_MS = 23 * 3600_000;
export const MAX_QUEUED_ATTEMPTS = 8;
const HISTORY_LIMIT = 50;

/**
 * Exponential backoff with jitter for a send the provider refused (outage / rate limit):
 * 1, 2, 4, 8, 16, 32, 60, 60 minutes (±20%), so many queued emails do not retry in step.
 */
export function nextAttemptDelayMs(attempts: number, random: () => number = Math.random): number {
  const minutes = Math.min(60, 2 ** Math.min(Math.max(attempts - 1, 0), 6));
  return Math.round(minutes * 60_000 * (0.8 + 0.4 * random()));
}

/**
 * Follow-up checks for an email that may already have been sent (same key, identical
 * request): 5, 10, 20, 40, 80, then every 120 minutes (±20%), until it is confirmed or
 * the reconcile window ends ("Needs review"). Few checks, never a blind resend.
 */
export function reconcileDelayMs(checks: number, random: () => number = Math.random): number {
  const minutes = Math.min(120, 5 * 2 ** Math.min(Math.max(checks - 1, 0), 5));
  return Math.round(minutes * 60_000 * (0.8 + 0.4 * random()));
}

/** A link of held delivery notices that did not finish is retried after this. */
export const LINK_RETRY_MS = 2 * 60_000;

/**
 * When does this email next need background work, if ever? null = nothing to do (no
 * background processing). Delivery status itself comes from Resend's webhook; the only
 * checks are for emails that genuinely need one.
 */
export function emailDueAt(r: EmailRecord): string | null {
  const overdueAt = r.firstAttemptAt ? new Date(Date.parse(r.firstAttemptAt) + RECONCILE_WINDOW_MS + 1).toISOString() : undefined;
  const earliest = (...xs: Array<string | undefined>) => xs.filter((x): x is string => Boolean(x)).sort()[0] ?? null;
  switch (r.status) {
    case "queued":
      // Never sent: next try (or the cut-off, to record it as skipped on time).
      if (r.mayHaveBeenSent) return earliest(r.nextAttemptAt, overdueAt);
      return earliest(r.nextAttemptAt, r.notAfter);
    case "uncertain":
      return earliest(r.nextAttemptAt, overdueAt) ?? r.updatedAt;
    case "sending":
      // Stuck "sending" (the Worker stopped, or the reply could not be recorded): check it.
      return earliest(new Date(Date.parse(r.updatedAt) + 5 * 60_000).toISOString(), overdueAt);
    case "failed":
      // Not retried automatically; one that may have been sent still turns "Needs review" on time.
      return r.mayHaveBeenSent ? (overdueAt ?? null) : null;
    case "accepted":
    case "delivery_delayed":
      // Held delivery notices still to hand over (normally done at once).
      return r.providerMessageId && !r.eventsLinkedAt ? new Date(Date.parse(r.updatedAt) + LINK_RETRY_MS).toISOString() : null;
    default:
      return null;
  }
}

/** URL-safe id for a send key (FNV-1a 64-bit, hex). Stable; collisions are checked by the DO. */
export function emailIdForSendKey(sendKey: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < sendKey.length; i++) {
    const c = sendKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
  }
  return `em_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function isValidSendKey(sendKey: unknown): sendKey is string {
  return typeof sendKey === "string" && /^[A-Za-z0-9:._\-@/]{6,200}$/.test(sendKey);
}

const RANK: Record<EmailStatus, number> = {
  queued: 1,
  sending: 2,
  uncertain: 2,
  needs_review: 3,
  failed: 3,
  skipped: 3,
  accepted: 4,
  delivery_delayed: 5,
  delivered: 6,
  bounced: 7,
  complained: 8,
};

export type EmailTransition = {
  to: EmailStatus;
  source: EmailEventSource;
  at: string;
  note?: string;
  providerMessageId?: string;
  error?: string;
  nextAttemptAt?: string;
  countAttempt?: boolean;
  webhookEventId?: string;
  heldFor?: EmailQuotaHold;
  /** The request may have reached the provider (no reply, a 5xx, or stuck "sending"). */
  mayHaveBeenSent?: boolean;
};

/**
 * Apply one status change. Returns the new record, or null when the change is not
 * allowed (stale or out-of-order event). Rules:
 *  - "delivered" / "bounced" / "complained" / "delivery_delayed" only from a webhook.
 *  - Webhook events never move a record backwards (a late "sent" after "delivered").
 *  - A webhook event id is applied once.
 *  - Terminal bounce / complaint is never overwritten.
 */
export function applyEmailTransition(record: EmailRecord, t: EmailTransition): EmailRecord | null {
  if (t.webhookEventId && record.webhookEventIds.includes(t.webhookEventId)) return null;
  const webhookOnly: EmailStatus[] = ["delivered", "bounced", "complained", "delivery_delayed"];
  if (webhookOnly.includes(t.to) && t.source !== "webhook") return null;
  // A bounce or spam complaint is final.
  if (record.status === "complained") return null;
  if (record.status === "bounced" && t.to !== "complained") return null;
  if (t.source === "webhook") {
    // A notice that repeats the current status changes nothing (e.g. "sent" after we logged "accepted").
    if (t.to === record.status) return null;
    // Webhooks only move forward through the delivery lifecycle.
    if (RANK[t.to] < RANK[record.status] && !(t.to === "failed" && record.status !== "delivered")) return null;
  }
  const next: EmailRecord = {
    ...record,
    status: t.to,
    updatedAt: t.at,
    ...(t.providerMessageId ? { providerMessageId: t.providerMessageId } : {}),
    ...(t.error ? { lastError: t.error.slice(0, 500) } : {}),
    ...(t.to === "delivered" ? { deliveredAt: t.at } : {}),
    webhookEventIds: t.webhookEventId ? [...record.webhookEventIds, t.webhookEventId].slice(-30) : record.webhookEventIds,
    history: [
      ...record.history,
      { at: t.at, from: record.status, to: t.to, source: t.source, ...(t.note ? { note: t.note.slice(0, 300) } : {}) },
    ].slice(-HISTORY_LIMIT),
  };
  next.version = (record.version ?? 0) + 1;
  if (t.countAttempt) {
    next.attempts = record.attempts + 1;
    next.firstAttemptAt = record.firstAttemptAt ?? t.at;
  }
  if (t.to === "uncertain" || t.mayHaveBeenSent) next.mayHaveBeenSent = true;
  // "sending" is recorded BEFORE each request: from here the provider key window runs.
  if (t.to === "sending" && !next.firstAttemptAt) next.firstAttemptAt = t.at;
  if (t.heldFor) next.heldFor = t.heldFor;
  else delete next.heldFor;
  if (t.nextAttemptAt) next.nextAttemptAt = t.nextAttemptAt;
  else if (t.to !== "queued" && t.to !== "uncertain") delete next.nextAttemptAt;
  return next;
}

/** May the owner (or the sweep) attempt this send again, and how? */
/**
 * True when an email that may already have reached the provider can no longer be
 * reconciled (its first attempt is older than the reconcile window). Such an email
 * must show "Needs review" and must never be sent again automatically.
 */
export function reconcileOverdue(
  r: Pick<EmailRecord, "status" | "firstAttemptAt" | "mayHaveBeenSent">,
  now: Date,
): boolean {
  const open = r.status === "uncertain" || r.status === "sending" || (r.mayHaveBeenSent === true && (r.status === "queued" || r.status === "failed"));
  if (!open || !r.firstAttemptAt) return false;
  return now.getTime() - Date.parse(r.firstAttemptAt) > RECONCILE_WINDOW_MS;
}

/** Status to show: an overdue uncertain email is "Needs review" even before the sweep records it. */
export function effectiveEmailStatus(
  r: Pick<EmailRecord, "status" | "firstAttemptAt" | "mayHaveBeenSent">,
  now: Date,
): EmailStatus {
  return reconcileOverdue(r, now) ? "needs_review" : r.status;
}

/** Next midnight UTC, when Resend resets the daily allowance (plus a 2-minute margin). */
export function dailyQuotaResetAt(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 2, 0));
  return d;
}

export function retryPlan(record: EmailRecord, now: Date): { allowed: boolean; mode?: "same_key" | "reconcile"; reason: string } {
  if (reconcileOverdue(record, now)) {
    return { allowed: false, reason: "Delivery could not be confirmed and is too old to reconcile. Check with the customer before sending again." };
  }
  if (record.mayHaveBeenSent && (record.status === "queued" || record.status === "failed")) {
    return { allowed: true, mode: "reconcile", reason: "May already have been sent: repeats the identical request with the same key, so the email service returns the original instead of a second copy." };
  }
  switch (record.status) {
    case "queued":
    case "failed":
      return { allowed: true, mode: "same_key", reason: "Not accepted yet: retrying with the same send key cannot create a second copy." };
    case "sending":
    case "uncertain": {
      const first = record.firstAttemptAt ? Date.parse(record.firstAttemptAt) : now.getTime();
      if (now.getTime() - first > RECONCILE_WINDOW_MS) {
        return { allowed: false, reason: "The first attempt is too old to reconcile safely. Check with the customer before sending again." };
      }
      return { allowed: true, mode: "reconcile", reason: "Repeats the identical request with the same key; the email service returns the original if it was sent." };
    }
    case "needs_review":
      return { allowed: false, reason: "Delivery could not be confirmed and is too old to reconcile. Check with the customer before sending again." };
    case "bounced":
      return { allowed: false, reason: "The address rejected the email. Correct the address first." };
    case "complained":
      return { allowed: false, reason: "The customer marked this as spam. Do not resend." };
    default:
      return { allowed: false, reason: "Already accepted by the email service." };
  }
}

/** Map a Resend webhook event type to a ledger status. */
export function statusForResendEvent(type: string): EmailStatus | null {
  switch (type) {
    case "email.sent":
      return "accepted";
    case "email.delivered":
      return "delivered";
    case "email.delivery_delayed":
      return "delivery_delayed";
    case "email.bounced":
      return "bounced";
    case "email.complained":
      return "complained";
    case "email.failed":
      return "failed";
    default:
      return null;
  }
}

/** Owner list summary (small, for KV list metadata). */
export type EmailSummary = Pick<
  EmailRecord,
  "id" | "type" | "to" | "subject" | "ref" | "status" | "createdAt" | "updatedAt" | "isTest" | "attempts" | "firstAttemptAt" | "mayHaveBeenSent" | "heldFor" | "nextAttemptAt" | "eventsLinkedAt"
> & {
  toName?: string;
};

export function toEmailSummary(r: EmailRecord): EmailSummary {
  return {
    id: r.id,
    type: r.type,
    to: r.to,
    ...(r.toName ? { toName: r.toName.slice(0, 60) } : {}),
    subject: r.subject.slice(0, 140),
    ...(r.ref ? { ref: r.ref } : {}),
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    isTest: r.isTest,
    attempts: r.attempts,
    ...(r.firstAttemptAt ? { firstAttemptAt: r.firstAttemptAt } : {}),
    ...(r.mayHaveBeenSent ? { mayHaveBeenSent: true } : {}),
    ...(r.heldFor ? { heldFor: r.heldFor } : {}),
    ...(r.nextAttemptAt ? { nextAttemptAt: r.nextAttemptAt } : {}),
    ...(r.eventsLinkedAt ? { eventsLinkedAt: r.eventsLinkedAt } : {}),
  };
}

/** One row of the Email Centre index (owner list + background schedule). */
export type EmailIndexRow = EmailSummary & {
  sendKey: string;
  version: number;
  /** When background work is next due; null = none. */
  dueAt: string | null;
};

export function toEmailIndexRow(r: EmailRecord): EmailIndexRow {
  return { ...toEmailSummary(r), sendKey: r.sendKey, version: r.version ?? 0, dueAt: emailDueAt(r) };
}

/** The owner list shows summaries only (no internal keys or schedule). */
export function indexRowToSummary(row: EmailIndexRow): EmailSummary {
  const { sendKey: _k, version: _v, dueAt: _d, ...summary } = row;
  return summary;
}

export type EmailCentreFilter = {
  q?: string;
  type?: string;
  status?: EmailStatus | "attention";
  ref?: string;
  includeTests?: boolean;
};

/** Search: customer name or address, subject or booking reference (case-insensitive). */
export function matchesEmailFilter(s: EmailSummary, f: EmailCentreFilter): boolean {
  if (!f.includeTests && s.isTest) return false;
  if (f.type && s.type !== f.type) return false;
  if (f.status === "attention") {
    if (!EMAIL_ATTENTION_STATUSES.includes(s.status) && s.status !== "queued" && s.status !== "uncertain") return false;
  } else if (f.status && s.status !== f.status) return false;
  if (f.ref && (s.ref ?? "").toUpperCase() !== f.ref.trim().toUpperCase()) return false;
  if (f.q) {
    const q = f.q.trim().toLowerCase();
    const hay = [s.to, s.toName ?? "", s.subject, s.ref ?? ""].join(" ").toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}
