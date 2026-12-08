/**
 * Email migration stage 7 (owner priority, 8 Dec 2026): automatic branded acknowledgement for a
 * genuine customer email that reaches the business mailbox.
 *
 * Off until "inbound_ack" is in EMAIL_CENTRE_LIVE_TYPES; there is no old sender, so while it is
 * off nothing is sent. Never blocks storing the email or the owner's phone alert.
 *
 * Sends at most ONE acknowledgement:
 *  - only for a NEW conversation (no In-Reply-To / References, nothing earlier in the thread);
 *  - never for automatic mail, lists, marketing, bounces, spam, service senders or our own mail
 *    (shared/inbound-email-guard.ts);
 *  - never twice to the same sender within 24 hours;
 *  - never more than an hour late (notAfter), and never once the owner has replied in that
 *    conversation (relevance "inbound_unanswered", re-checked before any held / retried send).
 * The Email Centre's send key (one per received email) stops duplicates on webhook retries.
 */
import { decideInboundAcknowledgement, type InboundHeaders } from "../shared/inbound-email-guard";
import { buildInboundAcknowledgementBrandedEmail, INBOUND_ACK_EMAIL_TYPE } from "../shared/inbound-acknowledgement-branded";
import type { InboxMessage } from "../shared/owner-inbox";
import { getInboxMessage, listInboxMessages, saveInboxMessage } from "./owner-inbox-store";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";

export const INBOUND_ACK_RELEVANCE = "inbound_unanswered";
const SENDER_COOLDOWN_SECONDS = 24 * 60 * 60;
const MAX_DELAY_MS = 60 * 60 * 1000;
/** Messages scanned for an earlier part of the same conversation. */
const THREAD_SCAN = 300;

export type InboundAckResult = { sent: boolean; reason: string; status?: string };

function senderKey(email: string): string {
  return `inbox:ack:sender:${email.trim().toLowerCase()}`.slice(0, 480);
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
  env: EmailCentreEnv & { TRACKING_STORE?: KVNamespace },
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
  if (!first.acknowledge) return { sent: false, reason: first.reason };

  // Only a NEW conversation gets an acknowledgement.
  if (message.inReplyTo || message.references) return { sent: false, reason: "reply in an existing conversation" };
  const received = Date.parse(message.at);
  if (!Number.isNaN(received) && now.getTime() - received > MAX_DELAY_MS) return { sent: false, reason: "received over an hour ago" };
  const all = await listInboxMessages(store, THREAD_SCAN);
  const threadAcknowledged = earlierInThread(all, message);
  const senderAcknowledgedRecently = Boolean(await store.get(senderKey(message.counterpartEmail)));
  const decision = decideInboundAcknowledgement({ ...base, threadAcknowledged, senderAcknowledgedRecently });
  if (!decision.acknowledge) return { sent: false, reason: decision.reason };

  // Claim the sender before sending, so a burst of emails gets one acknowledgement.
  await store.put(senderKey(message.counterpartEmail), now.toISOString(), { expirationTtl: SENDER_COOLDOWN_SECONDS });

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
  const all = await listInboxMessages(store, THREAD_SCAN);
  if (ownerRepliedSince(all, message)) return { ok: false, reason: "owner has replied" };
  return { ok: true };
}
