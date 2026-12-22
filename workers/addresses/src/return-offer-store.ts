/**
 * KV persistence for the 5% loyalty offers (TRACKING_STORE; key names predate the loyalty offer).
 * Tokens are stored by SHA-256 hash only — the raw token lives in the email URL.
 */

import {
  RETURN_OFFER_CLAIM_MS,
  RETURN_OFFER_TTL_SECONDS,
  normalizeReturnOfferToken,
  returnOfferBookingKey,
  returnOfferExpiresAt,
  returnOfferOpenIndexKey,
  returnOfferTokenKey,
  type ReturnOfferRecord,
  type ReturnOfferStatus,
} from "../shared/return-offer";

type OpenIndex = { refs: string[]; updatedAt: string };

const OPEN_STATUSES = new Set<ReturnOfferStatus>(["ELIGIBLE", "SCHEDULED", "SENT"]);

async function readOpenIndex(store: KVNamespace): Promise<string[]> {
  const index = await store.get<OpenIndex>(returnOfferOpenIndexKey(), "json");
  return Array.isArray(index?.refs)
    ? index.refs.map((ref) => String(ref).trim()).filter(Boolean)
    : [];
}

async function writeOpenIndex(store: KVNamespace, refs: string[]): Promise<void> {
  const unique = [...new Set(refs.map((ref) => ref.trim()).filter(Boolean))].slice(0, 4000);
  const payload: OpenIndex = { refs: unique, updatedAt: new Date().toISOString() };
  await store.put(returnOfferOpenIndexKey(), JSON.stringify(payload), {
    expirationTtl: RETURN_OFFER_TTL_SECONDS,
  });
}

export async function saveReturnOfferRecord(
  store: KVNamespace,
  record: ReturnOfferRecord,
): Promise<void> {
  const toSave: ReturnOfferRecord = {
    ...record,
    updatedAt: new Date().toISOString(),
  };
  const payload = JSON.stringify(toSave);
  await store.put(returnOfferBookingKey(toSave.originalPaymentReference), payload, {
    expirationTtl: RETURN_OFFER_TTL_SECONDS,
  });
  for (const hash of [toSave.tokenHash, ...(toSave.extraTokenHashes ?? [])].filter(Boolean)) {
    await store.put(returnOfferTokenKey(hash), payload, { expirationTtl: RETURN_OFFER_TTL_SECONDS });
  }

  const open = await readOpenIndex(store);
  const keepOpen = OPEN_STATUSES.has(toSave.status);
  const next = keepOpen
    ? [toSave.originalPaymentReference, ...open.filter((ref) => ref !== toSave.originalPaymentReference)]
    : open.filter((ref) => ref !== toSave.originalPaymentReference);
  await writeOpenIndex(store, next);
}

export async function getReturnOfferByPaymentReference(
  store: KVNamespace,
  paymentReference: string,
): Promise<ReturnOfferRecord | null> {
  const ref = paymentReference.trim();
  if (!ref) return null;
  const record = await store.get<ReturnOfferRecord>(returnOfferBookingKey(ref), "json");
  if (!record?.originalPaymentReference) return null;
  return record;
}

/**
 * Any link to an offer (emailed, or copied for WhatsApp) leads to the booking's one offer record, so every
 * link sees the same status. Links issued before the loyalty offer carry their own copy of the record.
 */
export async function getReturnOfferByTokenHash(
  store: KVNamespace,
  tokenHash: string,
): Promise<ReturnOfferRecord | null> {
  const hash = tokenHash.trim();
  if (!hash || hash.length < 32) return null;
  const linked = await store.get<ReturnOfferRecord>(returnOfferTokenKey(hash), "json");
  if (!linked?.tokenHash) return null;
  const known = (r: ReturnOfferRecord | null) => Boolean(r) && (r!.tokenHash === hash || Boolean(r!.extraTokenHashes?.includes(hash)));
  if (!known(linked)) return null;
  const current = await getReturnOfferByPaymentReference(store, linked.originalPaymentReference);
  if (known(current)) return current;
  // The two copies are written one after the other: a link used seconds after it was made may be ahead.
  return current?.status === "REDEEMED" || current?.status === "CANCELLED" ? current : linked;
}

export async function listOpenReturnOfferRefs(store: KVNamespace): Promise<string[]> {
  return readOpenIndex(store);
}

export async function tryClaimReturnOfferSend(
  store: KVNamespace,
  paymentReference: string,
): Promise<{ ok: true; claimId: string; record: ReturnOfferRecord } | { ok: false; reason: string }> {
  const record = await getReturnOfferByPaymentReference(store, paymentReference);
  if (!record) return { ok: false, reason: "missing" };
  // An offer copied for WhatsApp first is SENT without an email: it can still be emailed once.
  if (record.emailSentAt || record.status === "REDEEMED") {
    return { ok: false, reason: "already_sent" };
  }
  if (record.status !== "SCHEDULED" && record.status !== "ELIGIBLE" && record.status !== "SENT") {
    return { ok: false, reason: "status" };
  }
  if (record.sendClaimId && record.sendClaimedAt) {
    const claimedMs = Date.parse(record.sendClaimedAt);
    if (Number.isFinite(claimedMs) && Date.now() - claimedMs < RETURN_OFFER_CLAIM_MS) {
      return { ok: false, reason: "claimed" };
    }
  }

  const claimId = crypto.randomUUID();
  const claimedAt = new Date().toISOString();
  await saveReturnOfferRecord(store, {
    ...record,
    sendClaimId: claimId,
    sendClaimedAt: claimedAt,
    status: record.status === "SENT" ? "SENT" : "SCHEDULED",
  });

  const verified = await getReturnOfferByPaymentReference(store, paymentReference);
  if (!verified || verified.sendClaimId !== claimId || verified.emailSentAt) {
    return { ok: false, reason: "lost_race" };
  }
  return { ok: true, claimId, record: verified };
}

export async function clearReturnOfferSendClaim(
  store: KVNamespace,
  paymentReference: string,
  claimId: string,
): Promise<void> {
  const record = await getReturnOfferByPaymentReference(store, paymentReference);
  if (!record) return;
  if (record.sendClaimId !== claimId || record.emailSentAt) return;
  await saveReturnOfferRecord(store, {
    ...record,
    sendClaimId: undefined,
    sendClaimedAt: undefined,
  });
}

/** Adds a link to the offer. The first link starts the 12 months; later ones never extend them. */
function withNewLink(record: ReturnOfferRecord, tokenHash: string, at: string): ReturnOfferRecord {
  const issuedAt = record.issuedAt || record.emailSentAt || at;
  return {
    ...record,
    ...(record.tokenHash
      ? { extraTokenHashes: [...(record.extraTokenHashes ?? []), tokenHash].slice(-10) }
      : { tokenHash }),
    status: "SENT",
    issuedAt,
    expiresAt: returnOfferExpiresAt({ ...record, issuedAt }),
  };
}

export async function markReturnOfferSent(
  store: KVNamespace,
  paymentReference: string,
  input: { tokenHash: string; claimId: string },
): Promise<ReturnOfferRecord | null> {
  const record = await getReturnOfferByPaymentReference(store, paymentReference);
  if (!record) return null;
  if (record.emailSentAt || record.status === "REDEEMED") return record;
  if (record.sendClaimId !== input.claimId) return record;
  const sentAt = new Date().toISOString();
  const updated: ReturnOfferRecord = { ...withNewLink(record, input.tokenHash, sentAt), emailSentAt: sentAt };
  await saveReturnOfferRecord(store, updated);
  return updated;
}

/** The owner copied the offer for WhatsApp: one more link to the same single-use offer. */
export async function markReturnOfferPreparedForWhatsApp(
  store: KVNamespace,
  record: ReturnOfferRecord,
  tokenHash: string,
): Promise<ReturnOfferRecord> {
  const at = new Date().toISOString();
  const updated: ReturnOfferRecord = { ...withNewLink(record, tokenHash, at), whatsAppPreparedAt: at };
  await saveReturnOfferRecord(store, updated);
  return updated;
}

const VALIDITY_UPGRADE_KEY = "return-offer:twelve-month-validity:v1";

/**
 * Once: offers already sent were stored for 120 days with a 30-day end date. Saving them again keeps
 * them, and gives them 12 months from the day they were sent. Sends nothing.
 */
export async function upgradeIssuedOffersOnce(store: KVNamespace): Promise<number> {
  if (await store.get(VALIDITY_UPGRADE_KEY)) return 0;
  let upgraded = 0;
  for (const ref of await readOpenIndex(store)) {
    const record = await getReturnOfferByPaymentReference(store, ref);
    if (record?.status !== "SENT") continue;
    await saveReturnOfferRecord(store, { ...record, issuedAt: record.issuedAt || record.emailSentAt, expiresAt: returnOfferExpiresAt(record) });
    upgraded++;
  }
  await store.put(VALIDITY_UPGRADE_KEY, new Date().toISOString());
  return upgraded;
}

export async function markReturnOfferRedeemed(
  store: KVNamespace,
  paymentReference: string,
  returnBookingPaymentReference: string,
): Promise<ReturnOfferRecord | null> {
  const record = await getReturnOfferByPaymentReference(store, paymentReference);
  if (!record) return null;
  if (record.status === "REDEEMED") return record;
  const updated: ReturnOfferRecord = {
    ...record,
    status: "REDEEMED",
    redeemedAt: new Date().toISOString(),
    returnBookingPaymentReference,
  };
  await saveReturnOfferRecord(store, updated);
  return updated;
}

export function normalizeIncomingReturnOfferToken(token: string): string {
  return normalizeReturnOfferToken(token);
}
