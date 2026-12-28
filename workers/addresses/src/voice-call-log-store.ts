/**
 * Persist redacted fonio call summaries for the owner dashboard.
 */
import {
  VOICE_CALL_LOG_INDEX_KEY,
  VOICE_CALL_LOG_MAX,
  VOICE_CALL_LOG_TTL_SECONDS,
  phoneSuffixFromMobile,
  summarizeVoiceCallDay,
  toOwnerVoiceCallLog,
  truncateVoiceText,
  voiceCallLogKey,
  type VoiceCallLogEntry,
} from "../shared/voice-call-log";
import { corsHeaders } from "../shared/google-places";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listVoiceFollowUpsForOwner } from "./voice-followup";

export async function appendVoiceCallLog(
  store: KVNamespace,
  input: {
    mobile?: string;
    conversationId?: string;
    direction?: string;
    summary?: string;
    outcome?: string;
    followUpQueued?: boolean;
    quoteId?: string;
    bookingReference?: string;
    enquiry?: string;
    receiptConfirmed?: "yes" | "no" | "not_asked";
    outOfArea?: boolean;
    now?: Date;
  },
): Promise<VoiceCallLogEntry> {
  const now = input.now ?? new Date();
  const id = `vc_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const entry: VoiceCallLogEntry = toOwnerVoiceCallLog({
    id,
    createdAt: now.toISOString(),
    phoneSuffix: phoneSuffixFromMobile(input.mobile ?? ""),
    conversationId: String(input.conversationId ?? "").trim(),
    direction: String(input.direction ?? "inbound").trim() || "inbound",
    summary: truncateVoiceText(String(input.summary ?? ""), 400),
    outcome: truncateVoiceText(String(input.outcome ?? ""), 80),
    followUpQueued: Boolean(input.followUpQueued),
    quoteId: input.quoteId?.trim() || undefined,
    bookingReference: input.bookingReference?.trim() || undefined,
    enquiry: truncateVoiceText(String(input.enquiry ?? ""), 120),
    ...(input.receiptConfirmed ? { receiptConfirmed: input.receiptConfirmed } : {}),
    ...(input.outOfArea ? { outOfArea: true } : {}),
  });

  await store.put(voiceCallLogKey(id), JSON.stringify(entry), {
    expirationTtl: VOICE_CALL_LOG_TTL_SECONDS,
  });

  const index = (await store.get<string[]>(VOICE_CALL_LOG_INDEX_KEY, "json")) ?? [];
  const next = [id, ...index.filter((x) => x !== id)].slice(0, VOICE_CALL_LOG_MAX);
  await store.put(VOICE_CALL_LOG_INDEX_KEY, JSON.stringify(next), {
    expirationTtl: VOICE_CALL_LOG_TTL_SECONDS,
  });
  return entry;
}

export async function listVoiceCallLogs(
  store: KVNamespace,
  limit = 50,
): Promise<VoiceCallLogEntry[]> {
  const index = (await store.get<string[]>(VOICE_CALL_LOG_INDEX_KEY, "json")) ?? [];
  const ids = index.slice(0, Math.min(Math.max(limit, 1), VOICE_CALL_LOG_MAX));
  const rows: VoiceCallLogEntry[] = [];
  for (const id of ids) {
    const row = await store.get<VoiceCallLogEntry>(voiceCallLogKey(id), "json");
    if (row?.id) rows.push(toOwnerVoiceCallLog(row));
  }
  return rows;
}

/**
 * Counts for the last 24 hours from the whole stored log (up to VOICE_CALL_LOG_MAX rows),
 * independent of the listing page size. `limitedSample` is true when the log is full and its
 * oldest row is still inside the window, so older calls in the window may have dropped off.
 */
export async function voiceCallDayCounts(
  store: KVNamespace,
  now = new Date(),
  /** Rows already read for the listing: reused when they already cover the whole window. */
  page?: { rows: VoiceCallLogEntry[]; requested: number },
): Promise<ReturnType<typeof summarizeVoiceCallDay> & { limitedSample: boolean }> {
  const since = now.getTime() - 24 * 60 * 60 * 1000;
  const pageCoversWindow =
    page != null &&
    (page.rows.length < Math.max(page.requested, 1) || page.rows.some((c) => Date.parse(c.createdAt) < since));
  const all = pageCoversWindow ? page!.rows : await listVoiceCallLogs(store, VOICE_CALL_LOG_MAX);
  const inWindow = all.filter((c) => Date.parse(c.createdAt) >= since);
  const limitedSample = all.length >= VOICE_CALL_LOG_MAX && inWindow.length === all.length;
  return { ...summarizeVoiceCallDay(inWindow), limitedSample };
}

type OwnerEnv = DriverAuthEnv & { TRACKING_STORE?: KVNamespace };

/** GET /owner/voice-calls — recent redacted phone call summaries. */
export async function handleOwnerVoiceCalls(
  request: Request,
  env: OwnerEnv,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return new Response(JSON.stringify({ error: "Unauthorized — owner access required" }), {
      status: 401,
      headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
    });
  }
  const store = env.TRACKING_STORE;
  if (!store) {
    return new Response(JSON.stringify({ error: "Store not configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
    });
  }
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") ?? "50");
  const calls = await listVoiceCallLogs(store, Number.isFinite(limit) ? limit : 50);
  // Last 2 days of WhatsApp follow-ups with their real delivery status (owner, 14 Dec 2026).
  const followUps = await listVoiceFollowUpsForOwner(store);
  // Daily phone report counts for the last 24 hours (out-of-area ring-backs on their own line).
  // Read from the whole stored log, not the page `limit`, and say if the log itself was full.
  const last24h = await voiceCallDayCounts(store, new Date(), { rows: calls, requested: Number.isFinite(limit) ? limit : 50 });
  return new Response(JSON.stringify({ ok: true, calls, followUps, last24h }), {
    status: 200,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}
