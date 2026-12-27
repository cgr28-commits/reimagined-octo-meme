/**
 * Post-call summaries from fonio ("After the conversation" HTTP Request).
 * Store only what ops need; redact mobiles in owner listings.
 */

export type VoiceCallLogEntry = {
  id: string;
  createdAt: string;
  /** Last 4 digits only when we recognised a UK/IE mobile; otherwise empty. */
  phoneSuffix: string;
  conversationId: string;
  direction: string;
  /** Short AI summary from fonio — not a full transcript dump. */
  summary: string;
  /** Outcome flags the assistant reported (quote given, link sent, etc.). */
  outcome: string;
  followUpQueued: boolean;
  quoteId?: string;
  bookingReference?: string;
  /** Truncated enquiry labels only (no full street addresses). */
  enquiry: string;
  /**
   * Owner, 14 Dec 2026: did the caller confirm the link / form arrived while still on the call?
   * "yes", "no", or "not_asked" (nothing sent, or they ended the call first).
   */
  receiptConfirmed?: "yes" | "no" | "not_asked";
  /** Owner, 27 Dec 2026: no phone price (Fermanagh / Tyrone / Derry area); the owner rings back. */
  outOfArea?: boolean;
};

/** Call-log outcome for an out-of-area call: a deliberate ring-back, not a failed call. */
export const VOICE_OUT_OF_AREA_OUTCOME = "out_of_area_ring_back";

/** fonio's After Call receipt_confirmed answer → yes / no / not_asked. */
export function normalizeReceiptConfirmed(raw: string): "yes" | "no" | "not_asked" {
  const v = String(raw ?? "").trim().toLowerCase();
  if (/^(yes|y|true|1|received|confirmed)$/.test(v)) return "yes";
  if (/^(no|n|false|0|not received|not_received)$/.test(v)) return "no";
  return "not_asked";
}

export const VOICE_CALL_LOG_INDEX_KEY = "voice:call-log:index";
export const VOICE_CALL_LOG_TTL_SECONDS = 60 * 60 * 24 * 60; // 60 days
export const VOICE_CALL_LOG_MAX = 200;

export function voiceCallLogKey(id: string): string {
  return `voice:call-log:${id.trim()}`;
}

export function phoneSuffixFromMobile(mobile: string): string {
  const digits = mobile.replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

export function truncateVoiceText(value: string, max = 400): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().replace(/\s+/g, " ");
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
}

/** Build a redacted owner-facing row (never includes full mobile or transcript). */
export function toOwnerVoiceCallLog(entry: VoiceCallLogEntry): VoiceCallLogEntry {
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    phoneSuffix: entry.phoneSuffix,
    conversationId: entry.conversationId.slice(0, 64),
    direction: entry.direction.slice(0, 16),
    summary: truncateVoiceText(entry.summary, 400),
    outcome: truncateVoiceText(entry.outcome, 80),
    followUpQueued: Boolean(entry.followUpQueued),
    ...(entry.quoteId ? { quoteId: entry.quoteId.slice(0, 64) } : {}),
    ...(entry.bookingReference ? { bookingReference: entry.bookingReference.slice(0, 32) } : {}),
    enquiry: truncateVoiceText(entry.enquiry, 120),
    ...(entry.receiptConfirmed ? { receiptConfirmed: entry.receiptConfirmed } : {}),
    ...(entry.outOfArea ? { outOfArea: true } : {}),
  };
}

export type VoiceCallDaySummary = {
  /** Every distinct call, out-of-area ring-backs included. */
  calls: number;
  /** Calls with a journey discussed (calls minus silent). */
  enquiries: number;
  silent: number;
  quoted: number;
  linksSent: number;
  existingBookings: number;
  /** Deliberate ring-backs (owner, 27 Dec 2026). Never counted as unsuccessful. */
  outOfAreaRingBacks: number;
  /** Genuine enquiries that ended with no price, no link and no ring-back rule. */
  unsuccessful: number;
  /**
   * True when any row had no conversation id: repeat events were then matched by last 4 digits,
   * enquiry and outcome within 2 minutes, which can merge two real calls or split a late retry.
   * Report these counts as approximate.
   */
  approximate: boolean;
};

const isOutOfAreaEntry = (e: VoiceCallLogEntry) => Boolean(e.outOfArea) || e.outcome === VOICE_OUT_OF_AREA_OUTCOME;
const isLinkSentEntry = (e: VoiceCallLogEntry) => /^booking_link_sent/.test(e.outcome) || e.outcome === "link sent on call";
const isExistingEntry = (e: VoiceCallLogEntry) => e.outcome === "existing_booking" || e.outcome === "existing booking";
const isSilentEntry = (e: VoiceCallLogEntry) => e.outcome === "no journey discussed";

/**
 * Counts for the daily phone report. One row per call: repeat After Call events for the same
 * conversation (fonio retries) are merged first (by conversationId, or see the retry rule below), so a call is counted once however many
 * quote attempts or deliveries it had. Out-of-area ring-backs stay in the call total but never
 * in the unsuccessful subtotal; every other call is classified exactly as before.
 */
export function summarizeVoiceCallDay(entries: VoiceCallLogEntry[]): VoiceCallDaySummary {
  const byCall = new Map<string, VoiceCallLogEntry[]>();
  // fonio may send no conversation id. Then a retried After Call event is recognised only as the
  // same last 4 digits, enquiry and outcome within 2 minutes; anything else is a separate call.
  const RETRY_MS = 2 * 60 * 1000;
  const sorted = [...entries].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const entry of sorted) {
    let key = entry.conversationId?.trim();
    if (!key && entry.phoneSuffix) {
      for (const [k, rows] of byCall) {
        const last = rows[rows.length - 1]!;
        if (
          k.startsWith("noid:") &&
          last.phoneSuffix === entry.phoneSuffix &&
          last.enquiry === entry.enquiry &&
          last.outcome === entry.outcome &&
          Math.abs(Date.parse(entry.createdAt) - Date.parse(last.createdAt)) <= RETRY_MS
        ) {
          key = k;
          break;
        }
      }
      key ||= `noid:${entry.id}`;
    }
    key ||= `noid:${entry.id}`;
    byCall.set(key, [...(byCall.get(key) ?? []), entry]);
  }
  const summary: VoiceCallDaySummary = {
    calls: 0, enquiries: 0, silent: 0, quoted: 0, linksSent: 0, existingBookings: 0, outOfAreaRingBacks: 0, unsuccessful: 0,
    approximate: entries.some((e) => !e.conversationId?.trim()),
  };
  for (const rows of byCall.values()) {
    summary.calls += 1;
    const quoted = rows.some((e) => Boolean(e.quoteId));
    const linkSent = rows.some(isLinkSentEntry);
    const existing = rows.some(isExistingEntry);
    const outOfArea = !quoted && rows.some(isOutOfAreaEntry);
    const silent = !quoted && !linkSent && !existing && !outOfArea && rows.every(isSilentEntry);
    if (silent) {
      summary.silent += 1;
      continue;
    }
    summary.enquiries += 1;
    if (quoted) summary.quoted += 1;
    if (linkSent) summary.linksSent += 1;
    if (existing) summary.existingBookings += 1;
    if (outOfArea) summary.outOfAreaRingBacks += 1;
    else if (!quoted && !linkSent && !existing) summary.unsuccessful += 1;
  }
  return summary;
}
