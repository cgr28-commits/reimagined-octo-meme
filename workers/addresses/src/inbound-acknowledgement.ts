/**
 * Email migration stage 7 (owner priority, 8 Dec 2026): automatic branded acknowledgement for a
 * genuine customer email that reaches the business mailbox.
 *
 * Off until "inbound_ack" is in EMAIL_CENTRE_LIVE_TYPES; there is no old sender, so while it is
 * off nothing is sent. Never blocks storing the email or the owner's phone alert.
 *
 * Sends at most ONE acknowledgement:
 *  - only for a NEW conversation (no In-Reply-To / References, nothing earlier in the thread);
 *  - never for automatic mail, lists, marketing, bounces, out-of-office replies, spam, service
 *    senders, sales pitches or our own mail (shared/inbound-email-guard.ts); a pitch or an unclear
 *    email is marked in the inbox for the owner to review (never deleted, never replied to);
 *  - never twice to the same sender within 24 hours (atomic Durable Object hold);
 *  - never more than an hour late (notAfter), and never once the owner has replied in that
 *    conversation (relevance "inbound_unanswered", re-checked before any held / retried send).
 * The Email Centre's send key (one per received email) stops duplicates on webhook retries.
 *
 * The owner inbox webhook handler itself is unchanged: afterInboundWebhook runs only after it
 * answered "stored" (signature verified, email saved), reads the saved email back, and fetches
 * the email's headers from Resend only for an email that passed the address / subject / body rules.
 */
import { decideInboundAcknowledgement, type InboundHeaders } from "../shared/inbound-email-guard";
import { buildInboundAcknowledgementBrandedEmail, INBOUND_ACK_EMAIL_TYPE } from "../shared/inbound-acknowledgement-branded";
import type { InboxMessage } from "../shared/owner-inbox";
import { getInboxApiKey, getInboxMessage, saveInboxMessage } from "./owner-inbox-store";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import { coordinatorHold } from "./quote-lead-coordinator";

export const INBOUND_ACK_RELEVANCE = "inbound_unanswered";
const SENDER_COOLDOWN_SECONDS = 24 * 60 * 60;
const MAX_DELAY_MS = 60 * 60 * 1000;
/** Most recent inbox messages scanned for an earlier part of the same conversation. */
export const THREAD_SCAN = 200;
const READ_BATCH = 25;

export type InboundAckResult = { sent: boolean; reason: string; status?: string };

/** Durable Object name for the per-sender 24-hour hold. */
export function senderHoldName(email: string): string {
  return `inbound-ack-sender:${email.trim().toLowerCase()}`.slice(0, 480);
}

/** Recent inbox messages, read in small parallel batches (one KV read per message). */
async function recentMessages(store: KVNamespace): Promise<InboxMessage[]> {
  const ids = ((await store.get<string[]>("inbox:index", "json")) ?? []).slice(0, THREAD_SCAN);
  const out: InboxMessage[] = [];
  for (let i = 0; i < ids.length; i += READ_BATCH) {
    const batch = await Promise.all(ids.slice(i, i + READ_BATCH).map((id) => getInboxMessage(store, id)));
    for (const m of batch) if (m) out.push(m);
  }
  return out;
}

function headerMap(raw: unknown): InboundHeaders {
  const out: InboundHeaders = {};
  if (Array.isArray(raw)) {
    for (const h of raw as Array<{ name?: unknown; value?: unknown }>) {
      if (h && typeof h.name === "string") out[h.name] = String(h.value ?? "");
    }
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
  }
  return out;
}

function spamVerdict(data: Record<string, unknown>): "spam" | "not_spam" | "unknown" {
  const v = String((data.spam as { verdict?: unknown } | undefined)?.verdict ?? data.spam_verdict ?? "").toLowerCase();
  return v === "spam" || v === "fail" ? "spam" : v === "not_spam" || v === "pass" ? "not_spam" : "unknown";
}

/**
 * Keeps an email the guard was unsure about (or that reads like a sales pitch) in the inbox, unread,
 * with the reason no automatic reply was sent. Best effort; never deletes or replies.
 */
async function holdForOwnerReview(store: KVNamespace, message: InboxMessage, reason: string): Promise<void> {
  if (message.autoReplyHeld) return;
  await saveInboxMessage(store, { ...message, autoReplyHeld: reason.slice(0, 160) }).catch(() => undefined);
}

/** Earlier messages in the same conversation (anything before this one, either direction). */
function earlierInThread(all: InboxMessage[], message: InboxMessage): boolean {
  const at = Date.parse(message.at);
  return all.some((m) => m.id !== message.id && m.threadKey === message.threadKey && (Number.isNaN(at) || Date.parse(m.at) <= at));
}

/** Owner reply in the conversation after the email (the acknowledgement itself does not count). */
export function ownerRepliedSince(all: InboxMessage[], message: InboxMessage): boolean {
  const at = Date.parse(message.at);
  return all.some(
    (m) => m.direction === "out" && !m.id.startsWith("out-ack-") && m.threadKey === message.threadKey && Date.parse(m.at) >= at,
  );
}

export async function maybeAcknowledgeInboundEmail(
  env: EmailCentreEnv & { TRACKING_STORE?: KVNamespace; QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace },
  deps: EmailCentreDeps,
  input: { message: InboxMessage; data: Record<string, unknown>; emailId: string; now?: Date },
): Promise<InboundAckResult> {
  const { message, data, emailId } = input;
  const now = input.now ?? new Date();
  const store = env.TRACKING_STORE;
  if (!store) return { sent: false, reason: "no storage" };
  if (message.direction !== "in") return { sent: false, reason: "not a received email" };
  // Off unless the owner has switched the type on (no old sender exists for this email).
  if (!routeToEmailCentre(env, INBOUND_ACK_EMAIL_TYPE, { to: message.counterpartEmail, isTest: false })) {
    return { sent: false, reason: "inbound_ack not live" };
  }

  const headers = headerMap(data.headers);
  const base = {
    from: message.counterpartEmail,
    subject: message.subject,
    headers,
    bodyText: message.text,
    spamVerdict: spamVerdict(data),
    ...(typeof data.return_path === "string" ? { returnPath: data.return_path } : {}),
    ...(typeof headers["Content-Type"] === "string" ? { contentType: headers["Content-Type"] } : {}),
  };
  // Cheap rules first (no storage reads for automatic mail).
  const first = decideInboundAcknowledgement({ ...base, threadAcknowledged: false, senderAcknowledgedRecently: false });
  if (!first.acknowledge) {
    if (first.review) await holdForOwnerReview(store, message, first.reason);
    return { sent: false, reason: first.reason };
  }

  // Only a NEW conversation gets an acknowledgement.
  if (message.inReplyTo || message.references) return { sent: false, reason: "reply in an existing conversation" };
  const received = Date.parse(message.at);
  if (!Number.isNaN(received) && now.getTime() - received > MAX_DELAY_MS) return { sent: false, reason: "received over an hour ago" };
  const coordinator = env.QUOTE_LEAD_COORDINATOR;
  if (!coordinator) return { sent: false, reason: "sender hold not bound" };
  const all = await recentMessages(store);
  const threadAcknowledged = earlierInThread(all, message);
  const decision = decideInboundAcknowledgement({ ...base, threadAcknowledged, senderAcknowledgedRecently: false });
  if (!decision.acknowledge) return { sent: false, reason: decision.reason };

  // Atomic 24-hour hold per sender (Durable Object): simultaneous emails get ONE acknowledgement.
  if (!(await coordinatorHold(coordinator, senderHoldName(message.counterpartEmail), SENDER_COOLDOWN_SECONDS))) {
    return { sent: false, reason: "sender acknowledged in the last 24 hours" };
  }

  const receivedAt = Number.isNaN(received) ? now : new Date(received);
  const email = buildInboundAcknowledgementBrandedEmail({
    ...(message.counterpartName ? { customerName: message.counterpartName } : {}),
    subject: message.subject,
    receivedAt: receivedAt.toISOString(),
  });
  const result = await sendCentralEmail(env, deps, {
    sendKey: `inbound-ack:${emailId}`.slice(0, 200),
    type: INBOUND_ACK_EMAIL_TYPE,
    to: message.counterpartEmail,
    ...(message.counterpartName ? { toName: message.counterpartName } : {}),
    ...(message.bookingRef ? { ref: message.bookingRef } : {}),
    isTest: false,
    email,
    // Hidden copy to the mailbox like other customer emails; that copy is skipped by the inbox.
    ownerCopy: true,
    notAfter: new Date(receivedAt.getTime() + MAX_DELAY_MS).toISOString(),
    relevance: { kind: INBOUND_ACK_RELEVANCE, ref: message.id },
    ...(message.messageId ? { inReplyTo: message.messageId } : {}),
  });

  const handedOver = ["accepted", "delivered", "delivery_delayed", "queued", "sending", "uncertain"].includes(result.status);
  if (handedOver && !result.duplicate) {
    // Shown in the owner's conversation view, marked as automatic.
    await saveInboxMessage(store, {
      id: `out-ack-${emailId}`.slice(0, 120),
      direction: "out",
      counterpartEmail: message.counterpartEmail,
      ...(message.counterpartName ? { counterpartName: message.counterpartName } : {}),
      subject: email.subject,
      text: `[Automatic acknowledgement — Email Centre]\n\n${email.text}`,
      at: now.toISOString(),
      ...(message.messageId ? { inReplyTo: message.messageId } : {}),
      ...(message.bookingRef ? { bookingRef: message.bookingRef } : {}),
      read: true,
      threadKey: message.threadKey,
    }).catch(() => undefined);
  }
  return { sent: handedOver, reason: result.duplicate ? "duplicate" : result.error || result.status, status: result.status };
}

/** Relevance re-check for a held / retried acknowledgement (email-centre-wiring.ts). */
export async function inboundAckStillRelevant(store: KVNamespace, inboxMessageId: string): Promise<{ ok: boolean; reason?: string }> {
  const message = await getInboxMessage(store, inboxMessageId);
  if (!message) return { ok: false, reason: "email not found" };
  if (message.archived) return { ok: false, reason: "email archived" };
  const all = await recentMessages(store);
  if (ownerRepliedSince(all, message)) return { ok: false, reason: "owner has replied" };
  return { ok: true };
}

type AckEnv = EmailCentreEnv & {
  TRACKING_STORE?: KVNamespace;
  QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace;
  RESEND_INBOX_API_KEY?: string;
  RESEND_API_KEY?: string;
};

/** Received email's full details (headers, spam verdict) from Resend; {} if unavailable. */
async function receivedEmailDetails(env: AckEnv, store: KVNamespace, emailId: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  const key = (await getInboxApiKey(store)) || env.RESEND_INBOX_API_KEY?.trim() || env.RESEND_API_KEY?.trim() || "";
  if (!key) return null;
  const res = await fetchImpl(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
}

/**
 * Run after the inbox webhook handler. Returns the handler's response unchanged (same status and
 * body). The acknowledgement work runs in the background (waitUntil) so the webhook answers at once.
 */
export async function afterInboundWebhook(
  env: AckEnv,
  deps: EmailCentreDeps,
  requestCopy: Request,
  handlerResponse: Response,
  ctx?: { waitUntil(p: Promise<unknown>): void },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (handlerResponse.status !== 200) return handlerResponse;
  const bodyText = await handlerResponse.text();
  const passThrough = new Response(bodyText, { status: handlerResponse.status, headers: handlerResponse.headers });
  // Only a newly stored email (not a duplicate, an ignored event or our own copy).
  if (bodyText !== "stored") return passThrough;
  // Cheapest gate first: nothing is read unless the owner has switched the type on.
  if (!routeToEmailCentre(env, INBOUND_ACK_EMAIL_TYPE, { to: "customer@example.com", isTest: false })) return passThrough;
  const work = (async () => {
    const store = env.TRACKING_STORE;
    if (!store) return;
    const event = JSON.parse(await requestCopy.text()) as { data?: Record<string, unknown> };
    const emailId = String(event.data?.email_id ?? event.data?.id ?? "").trim();
    if (!emailId) return;
    const message = await getInboxMessage(store, `in-${emailId}`.slice(0, 120));
    if (!message) return;
    // Rules that need no headers first, so automatic mail never costs an API call or storage reads.
    const pre = decideInboundAcknowledgement({
      from: message.counterpartEmail,
      subject: message.subject,
      headers: {},
      bodyText: message.text,
      threadAcknowledged: false,
      senderAcknowledgedRecently: false,
    });
    if (!pre.acknowledge) {
      if (pre.review && !message.inReplyTo && !message.references) await holdForOwnerReview(store, message, pre.reason);
      return;
    }
    if (message.inReplyTo || message.references) return;
    const details = await receivedEmailDetails(env, store, emailId, fetchImpl).catch(() => null);
    // Without the headers we cannot rule out an automatic reply or a mailing list: do not reply.
    const headers = details?.headers;
    if (!details || !headers || typeof headers !== "object" || !Object.keys(headers as object).length) return;
    await maybeAcknowledgeInboundEmail(env, deps, { message, data: { ...event.data, ...details }, emailId });
  })().catch(() => undefined);
  if (ctx) ctx.waitUntil(work);
  else await work;
  return passThrough;
}
