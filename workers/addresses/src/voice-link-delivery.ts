/**
 * Booking-link delivery problems on a phone call → one immediate owner alert (owner, 14 Dec 2026).
 *
 * /voice/send-link records each attempt for the quote: a failure (WhatsApp or email didn't send,
 * or the number / email couldn't be used) or a success. When the call ends (/voice/call-ended),
 * the owner is alerted only if:
 *   - the caller asked for / accepted the booking link (Send Booking Link was called), and
 *   - at least one attempt failed, and
 *   - no attempt for that quote succeeded by the end of the call (no alternative worked).
 * Callers who only wanted a price, declined the link or said they'd book later never call
 * Send Booking Link, so they never trigger this. One alert per quote / call, never twice.
 */

export const LINK_DELIVERY_PREFIX = "voice:link-delivery:";
const ALERTED_PREFIX = "voice:link-delivery-alerted:";
const TTL_SECONDS = 24 * 60 * 60;

export type LinkDeliveryFailureReason =
  | "whatsapp_failed"
  | "email_failed"
  | "invalid_mobile"
  | "invalid_email"
  | "caller_id_unavailable"
  | "link_unavailable";

export type LinkDeliveryRecord = {
  quoteId: string;
  journey: string;
  price: string;
  when: string;
  failures: Array<{ reason: LinkDeliveryFailureReason; channel: "whatsapp" | "email"; at: string }>;
  deliveredAt?: string;
  deliveredChannel?: "whatsapp" | "email";
};

const REASON_TEXT: Record<LinkDeliveryFailureReason, string> = {
  whatsapp_failed: "WhatsApp didn't send",
  email_failed: "email didn't send",
  invalid_mobile: "number given couldn't take WhatsApp",
  invalid_email: "email address couldn't be used",
  caller_id_unavailable: "no usable mobile for WhatsApp",
  link_unavailable: "booking link wasn't available",
};

async function read(store: KVNamespace, quoteId: string): Promise<LinkDeliveryRecord | null> {
  return (await store.get<LinkDeliveryRecord>(`${LINK_DELIVERY_PREFIX}${quoteId}`, "json")) ?? null;
}

async function write(store: KVNamespace, record: LinkDeliveryRecord): Promise<void> {
  await store.put(`${LINK_DELIVERY_PREFIX}${record.quoteId}`, JSON.stringify(record), { expirationTtl: TTL_SECONDS });
}

type QuoteDetails = { journey?: string; price?: string; when?: string };

/** A send attempt for this quote failed (called by /voice/send-link). */
export async function recordLinkDeliveryFailure(
  store: KVNamespace,
  quoteId: string,
  failure: { reason: LinkDeliveryFailureReason; channel: "whatsapp" | "email" },
  details: QuoteDetails = {},
  now = new Date(),
): Promise<void> {
  if (!quoteId) return;
  const existing = await read(store, quoteId);
  const record: LinkDeliveryRecord = existing ?? {
    quoteId,
    journey: String(details.journey ?? "").slice(0, 120),
    price: String(details.price ?? "").slice(0, 40),
    when: String(details.when ?? "").slice(0, 60),
    failures: [],
  };
  record.failures = [...record.failures, { ...failure, at: now.toISOString() }].slice(-5);
  await write(store, record);
}

/** The link for this quote reached WhatsApp / email (called by /voice/send-link on success). */
export async function recordLinkDelivered(
  store: KVNamespace,
  quoteId: string,
  channel: "whatsapp" | "email",
  now = new Date(),
): Promise<void> {
  if (!quoteId) return;
  const existing = await read(store, quoteId);
  // Nothing failed before: no record needed (keeps successful calls to one read).
  if (!existing) return;
  existing.deliveredAt = now.toISOString();
  existing.deliveredChannel = channel;
  await write(store, existing);
}

/**
 * At the end of the call: the alert to send, or null. Claims the alert (one per quote and per
 * call) before returning it, so a repeated After Call webhook never alerts twice.
 */
export async function claimLinkDeliveryAlert(
  store: KVNamespace,
  input: { quoteId: string; conversationId: string; callerNumber: string; name: string },
  now = new Date(),
): Promise<{ title: string; body: string; tag: string } | null> {
  if (!input.quoteId) return null;
  const record = await read(store, input.quoteId);
  if (!record || record.failures.length === 0 || record.deliveredAt) return null;
  const keys = [`${ALERTED_PREFIX}q:${input.quoteId}`];
  if (input.conversationId) keys.push(`${ALERTED_PREFIX}c:${input.conversationId}`);
  for (const key of keys) if (await store.get(key)) return null;
  for (const key of keys) await store.put(key, now.toISOString(), { expirationTtl: TTL_SECONDS });

  const reasons = [...new Set(record.failures.map((f) => REASON_TEXT[f.reason]))].join("; ");
  const who = input.callerNumber || "number withheld";
  const body = [
    `${input.name ? `${input.name}, ` : ""}${who}`,
    record.journey,
    record.when,
    record.price ? `Quoted ${record.price}` : "",
    `Why: ${reasons}`,
  ]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 240);
  return {
    title: input.callerNumber ? `Booking link not delivered — ring back ${input.callerNumber}` : "Booking link not delivered on a call",
    body,
    tag: `link-delivery-${input.quoteId}`,
  };
}
