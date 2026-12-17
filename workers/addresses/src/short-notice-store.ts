/**
 * KV store for short-notice booking requests (awaiting Owner approval → SumUp).
 */

import type { ShortNoticeBookingRecord } from "../shared/short-notice-booking";
import {
  isShortNoticeActiveOnDashboard,
  isShortNoticeArchivedRecord,
  SHORT_NOTICE_RESPONSE_EXPIRED_ADMIN_MESSAGE,
  shortNoticeAcceptTokenKey,
  shortNoticeArchivedIndexKey,
  shortNoticeDecisionKey,
  shortNoticeOpenIndexKey,
  shortNoticeRefKey,
  shortNoticeTokenKey,
} from "../shared/short-notice-booking";

const TTL_SECONDS = 60 * 60 * 24 * 45;

type RefIndex = { references: string[]; updatedAt: string };

async function readRefIndex(store: KVNamespace, key: string): Promise<string[]> {
  const index = await store.get<RefIndex>(key, "json");
  return Array.isArray(index?.references) ? index.references.map(String) : [];
}

async function writeRefIndex(
  store: KVNamespace,
  key: string,
  references: string[],
): Promise<void> {
  const unique = [...new Set(references.map((r) => r.trim()).filter(Boolean))].slice(0, 300);
  const payload: RefIndex = { references: unique, updatedAt: new Date().toISOString() };
  await store.put(key, JSON.stringify(payload), {
    expirationTtl: TTL_SECONDS,
  });
}

export async function saveShortNoticeBooking(
  store: KVNamespace,
  record: ShortNoticeBookingRecord,
): Promise<void> {
  const json = JSON.stringify(record);
  await store.put(shortNoticeRefKey(record.reference), json, { expirationTtl: TTL_SECONDS });
  await store.put(shortNoticeTokenKey(record.paymentToken), record.reference, {
    expirationTtl: TTL_SECONDS,
  });
  if (record.acceptToken?.trim()) {
    await store.put(shortNoticeAcceptTokenKey(record.acceptToken), record.reference, {
      expirationTtl: TTL_SECONDS,
    });
  }

  // Durable deadline timer for requests waiting on the owner (idempotent).
  if (
    record.status === "SHORT_NOTICE_AWAITING_APPROVAL" &&
    record.underMinimumNotice &&
    record.shortNoticeExpiresAt
  ) {
    await scheduleShortNoticeDeadline(record.reference, record.shortNoticeExpiresAt);
  }

  const open = await readRefIndex(store, shortNoticeOpenIndexKey());
  const keepOpen = isShortNoticeActiveOnDashboard(record);
  const nextOpen = keepOpen
    ? [record.reference, ...open.filter((r) => r !== record.reference)]
    : open.filter((r) => r !== record.reference);
  await writeRefIndex(store, shortNoticeOpenIndexKey(), nextOpen);

  const archived = await readRefIndex(store, shortNoticeArchivedIndexKey());
  const keepArchived = isShortNoticeArchivedRecord(record);
  const nextArchived = keepArchived
    ? [record.reference, ...archived.filter((r) => r !== record.reference)]
    : archived.filter((r) => r !== record.reference);
  await writeRefIndex(store, shortNoticeArchivedIndexKey(), nextArchived);
}

export async function getShortNoticeByReference(
  store: KVNamespace,
  reference: string,
): Promise<ShortNoticeBookingRecord | null> {
  const record = await store.get<ShortNoticeBookingRecord>(
    shortNoticeRefKey(reference),
    "json",
  );
  if (!record?.reference || !record.paymentToken) return null;
  return record;
}

export async function getShortNoticeByToken(
  store: KVNamespace,
  token: string,
): Promise<ShortNoticeBookingRecord | null> {
  const reference = await store.get(shortNoticeTokenKey(token.trim()));
  if (!reference?.trim()) return null;
  return getShortNoticeByReference(store, reference.trim());
}

export async function getShortNoticeByAcceptToken(
  store: KVNamespace,
  token: string,
): Promise<ShortNoticeBookingRecord | null> {
  const reference = await store.get(shortNoticeAcceptTokenKey(token.trim()));
  if (!reference?.trim()) return null;
  return getShortNoticeByReference(store, reference.trim());
}

export async function listOpenShortNoticeBookings(
  store: KVNamespace,
): Promise<ShortNoticeBookingRecord[]> {
  const refs = await readRefIndex(store, shortNoticeOpenIndexKey());
  const records: ShortNoticeBookingRecord[] = [];
  // Read in parallel batches (17 Dec 2026): one-by-one reads made Smart Journey offers slow once many
  // requests were open. Same records, same filter, same order.
  for (let i = 0; i < refs.length; i += 25) {
    const batch = await Promise.all(refs.slice(i, i + 25).map((reference) => getShortNoticeByReference(store, reference)));
    for (const record of batch) {
      if (record && isShortNoticeActiveOnDashboard(record)) {
        records.push(record);
      }
    }
  }
  return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listArchivedShortNoticeBookings(
  store: KVNamespace,
): Promise<ShortNoticeBookingRecord[]> {
  const refs = await readRefIndex(store, shortNoticeArchivedIndexKey());
  const records: ShortNoticeBookingRecord[] = [];
  for (const reference of refs) {
    const record = await getShortNoticeByReference(store, reference);
    if (record && isShortNoticeArchivedRecord(record)) {
      records.push(record);
    }
  }
  return records.sort((a, b) => {
    const aAt = a.removedFromDashboardAt || a.declinedAlternativeAt || a.declinedAt || a.updatedAt;
    const bAt = b.removedFromDashboardAt || b.declinedAlternativeAt || b.declinedAt || b.updatedAt;
    return bAt.localeCompare(aAt);
  });
}

export function generateShortNoticeReference(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MATNI-SN-${stamp}-${rand}`;
}

export function generatePaymentToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type ShortNoticeDecisionAction = "approve" | "decline" | "expire";

export type ShortNoticeDecisionClaim =
  | { ok: true; alreadyClaimed: false }
  | { ok: true; alreadyClaimed: true; existingAction: ShortNoticeDecisionAction }
  | { ok: false; error: string; existingAction?: ShortNoticeDecisionAction };

type DecisionLockRecord = {
  token: string;
  action: ShortNoticeDecisionAction;
  at: string;
};

function decisionConflictMessage(action: ShortNoticeDecisionAction): string {
  if (action === "expire") return SHORT_NOTICE_RESPONSE_EXPIRED_ADMIN_MESSAGE;
  if (action === "approve") {
    return "This request is already being approved. Refresh and try again.";
  }
  return "This request is already being declined. Refresh and try again.";
}

/**
 * Best-effort exclusive claim for owner approve/decline (and customer
 * accept/decline of an alternative time).
 *
 * Cloudflare KV has no compare-and-swap / if-not-exists, so this
 * write-then-re-read lock is the strongest guard available without
 * Durable Objects. A residual last-writer race remains theoretically
 * possible if two puts land before either verify-read.
 */
let decisionCoordinator: DurableObjectNamespace | undefined;

/** Bind the Durable Object lock (index.ts sets this per request / cron / alarm). */
export function configureShortNoticeDecisionCoordinator(ns: DurableObjectNamespace | undefined): void {
  if (ns) decisionCoordinator = ns;
}

async function callDecisionCoordinator<T>(reference: string, body: unknown): Promise<T> {
  const ns = decisionCoordinator!;
  const stub = ns.get(ns.idFromName(reference.trim()));
  const res = await stub.fetch("https://short-notice-decision/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as T;
}

/** Start (or restart) the durable deadline timer for a request. Never throws. */
export async function scheduleShortNoticeDeadline(reference: string, deadlineAt: string | undefined): Promise<boolean> {
  if (!decisionCoordinator || !deadlineAt) return false;
  try {
    const result = await callDecisionCoordinator<{ ok: boolean }>(reference, {
      op: "schedule",
      reference,
      deadlineAt,
    });
    return result.ok;
  } catch (error) {
    console.error("Short-notice deadline schedule failed", reference, error instanceof Error ? error.message : "");
    return false;
  }
}

/** Free an approve claim when the card could not be charged, so the owner can retry. */
export async function releaseShortNoticeDecision(
  reference: string,
  action: ShortNoticeDecisionAction,
): Promise<void> {
  if (!decisionCoordinator) return;
  try {
    await callDecisionCoordinator(reference, { op: "release", action });
  } catch (error) {
    console.error("Short-notice decision release failed", reference, error instanceof Error ? error.message : "");
  }
}

/**
 * Exclusive decision claim. Uses the Durable Object lock (atomic, deadline
 * enforced) when bound; falls back to the older KV write-then-read lock.
 */
export async function claimShortNoticeDecision(
  store: KVNamespace,
  reference: string,
  action: ShortNoticeDecisionAction,
  options: { deadlineAt?: string } = {},
): Promise<ShortNoticeDecisionClaim> {
  if (decisionCoordinator) {
    try {
      return await callDecisionCoordinator<ShortNoticeDecisionClaim>(reference, {
        op: "claim",
        action,
        ...(options.deadlineAt ? { deadlineAt: options.deadlineAt } : {}),
      });
    } catch (error) {
      console.error("Short-notice decision lock unavailable", reference, error instanceof Error ? error.message : "");
      return { ok: false, error: "Could not confirm the decision lock. Please try again." };
    }
  }
  if (action !== "expire" && options.deadlineAt && Date.now() >= new Date(options.deadlineAt).getTime()) {
    return { ok: false, error: decisionConflictMessage("expire"), existingAction: "expire" };
  }
  const key = shortNoticeDecisionKey(reference);
  const existingRaw = await store.get(key);
  if (existingRaw) {
    try {
      const existing = JSON.parse(existingRaw) as DecisionLockRecord;
      if (existing.action && existing.action !== action) {
        return {
          ok: false,
          error: decisionConflictMessage(existing.action),
          existingAction: existing.action,
        };
      }
      if (existing.action === action) {
        return { ok: true, alreadyClaimed: true, existingAction: action };
      }
    } catch {
      // Replace a corrupt lock below.
    }
  }

  const token = crypto.randomUUID();
  const lock: DecisionLockRecord = {
    token,
    action,
    at: new Date().toISOString(),
  };
  await store.put(key, JSON.stringify(lock), { expirationTtl: TTL_SECONDS });

  const verifiedRaw = await store.get(key);
  if (!verifiedRaw) {
    return { ok: false, error: "Could not confirm the decision lock. Please try again." };
  }
  try {
    const verified = JSON.parse(verifiedRaw) as DecisionLockRecord;
    if (verified.token === token && verified.action === action) {
      return { ok: true, alreadyClaimed: false };
    }
    if (verified.action === action) {
      return { ok: true, alreadyClaimed: true, existingAction: action };
    }
    return {
      ok: false,
      error: decisionConflictMessage(verified.action),
      existingAction: verified.action,
    };
  } catch {
    return { ok: false, error: "Could not confirm the decision lock. Please try again." };
  }
}
