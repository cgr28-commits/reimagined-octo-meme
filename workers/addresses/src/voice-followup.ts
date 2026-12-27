/**
 * Dropped phone calls → one WhatsApp follow-up with a link to the quote tool.
 *
 * fonio runs an "After the conversation" HTTP request to POST /voice/call-ended with the
 * caller's number and what the AI extracted from the call. We queue a follow-up when:
 *   - (owner, 15 Nov 2026: no longer needs the caller to agree on the call — anyone who rang
 *     and hung up without a link gets one, to the mobile they called from)
 *   - they did NOT already get a booking link (our own send-link marker, or the call says so)
 *   - it was a new enquiry, not about an existing booking or a complaint
 *   - the number is a UK or Irish mobile (owner, 14 Dec 2026: Irish too), and we haven't
 *     followed it up in the last 24 hours (one per number: never a duplicate)
 *   - there was an enquiry (a pickup, destination, quote or call summary) — never after a silent call
 *   - they didn't ask us not to send anything (fonio's do_not_contact, owner 14 Dec 2026)
 * WhatsApp's delivery reports are recorded on the queue entry (accepted → delivered / read, or
 * failed), so the owner sees whether a follow-up really arrived, not just that it was queued.
 * The message is due 1 minute after the call (owner, 15 Nov 2026) and goes on the next
 * 5-minute cron run, using the approved
 * mat_call_followup template. One small KV queue key; an idle cron run is one read.
 */
import { sendCallFollowUpWhatsApp, whatsAppRecipient, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { appendVoiceCallLog } from "./voice-call-log-store";
import { normalizeReceiptConfirmed, VOICE_OUT_OF_AREA_OUTCOME } from "../shared/voice-call-log";
import { claimLinkDeliveryAlert } from "./voice-link-delivery";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import type { WorkerEmailEnv } from "./worker-email";
import { isVoiceOutOfAreaAddress, VOICE_OUT_OF_AREA_REASON } from "../shared/voice-service-area";
import { callerMobileForLink, sendPromisedQuoteLink, type PromisedLinkResult } from "./voice-promised-link";

export const VOICE_FOLLOWUP_QUEUE_KEY = "voice:followup:queue";
/** Get Quote said "out of area" for this caller's mobile (owner, 27 Dec 2026); kept 6 hours. */
const OUT_OF_AREA_PREFIX = "voice:out-of-area:";
const OUT_OF_AREA_TTL_SECONDS = 6 * 60 * 60;
const LINK_SENT_PREFIX = "voice:link-sent:";
/** WhatsApp message id → follow-up, so a delivery report can be matched (kept 3 days). */
const MESSAGE_PREFIX = "voice:followup:msg:";
const MESSAGE_TTL_SECONDS = 3 * 24 * 60 * 60;
const DELAY_MS = 60 * 1000;
const KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const MAX_QUEUE = 100;
const MAX_SENDS_PER_RUN = 5;

type Env = WhatsAppTemplateEnv & OwnerPushEnv & WorkerEmailEnv & { TRACKING_STORE?: KVNamespace; VOICE_WEBHOOK_SECRET?: string };

/** Caller's number as the owner would dial it ("07700 900321", "+353 83 000 0123"), or "". */
export function callBackNumber(raw: string): string {
  const d = raw.replace(/[^\d+]/g, "");
  if (!d || /^\{\{/.test(raw)) return "";
  let m = d.match(/^(?:\+44|0044|0)(7\d{3})(\d{6})$/);
  if (m) return `0${m[1]} ${m[2]}`;
  m = d.match(/^(?:\+44|0044|0)(28)(\d{4})(\d{4})$/);
  if (m) return `0${m[1]} ${m[2]} ${m[3]}`;
  m = d.match(/^(?:\+353|00353)(8\d)(\d{3})(\d{4})$/);
  if (m) return `+353 ${m[1]} ${m[2]} ${m[3]}`;
  if (/^\+?\d{8,15}$/.test(d)) return d;
  return "";
}

/**
 * Owner, 14 Dec 2026: a new enquiry that ended without a price is a booking we may lose.
 * Alert the owner straight away so he can ring back. Never for existing bookings, calls that
 * got a price or a link, or silent calls with no journey.
 */
export function missedQuoteAlert(input: {
  quoteId: string;
  linkSent: boolean;
  existingBooking: boolean;
  pickup: string;
  destination: string;
  callerNumber: string;
  name: string;
  when: string;
  reason: string;
}): { title: string; body: string } | null {
  if (input.quoteId || input.linkSent || input.existingBooking) return null;
  if (!input.pickup && !input.destination) return null;
  const place = (v: string) => v.replace(/\(.*?\)/g, "").split(",")[0]!.trim().slice(0, 40);
  const journey = [input.pickup && place(input.pickup), input.destination && place(input.destination)].filter(Boolean).join(" → ");
  const who = input.callerNumber || "number withheld";
  const body = [
    `${input.name ? `${input.name}, ` : ""}${who}`,
    journey,
    input.when,
    input.reason ? `Why: ${input.reason}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { title: input.callerNumber ? `No price given — ring back ${input.callerNumber}` : "No price given on a call", body: body.slice(0, 220) };
}

export type VoiceFollowUpEntry = {
  mobile: string;
  name: string;
  enquiry: string;
  createdAt: string;
  dueAt: string;
  /** When WhatsApp accepted the message (it may still not arrive — see deliveryStatus). */
  sentAt?: string;
  skipped?: string;
  messageId?: string;
  /** What WhatsApp reported back: accepted (no report yet), sent, delivered, read or failed. */
  deliveryStatus?: VoiceFollowUpDeliveryStatus;
  deliveryAt?: string;
  deliveryError?: string;
};

export type VoiceFollowUpDeliveryStatus = "accepted" | "sent" | "delivered" | "read" | "failed";
const DELIVERY_RANK: Record<VoiceFollowUpDeliveryStatus, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

function reply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** fonio may wrap fields (parameters / variables / data) — flatten one level. */
function flatten(body: unknown): Record<string, unknown> {
  const root = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  let out: Record<string, unknown> = { ...root };
  for (const key of ["parameters", "variables", "extractedVariables", "extracted_variables", "data", "call"]) {
    const inner = root[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) out = { ...out, ...(inner as object) };
  }
  return out;
}

function pick(input: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = input[key];
    if (value != null && String(value).trim() && !/^\{\{.*\}\}$/.test(String(value).trim())) return String(value).trim();
  }
  return "";
}

function truthy(value: string): boolean {
  return /^(yes|y|true|1|agreed|ok|okay)$/i.test(value.trim());
}

/** A UK mobile in the form WhatsApp needs, or "" for landlines / withheld / foreign. */
export function ukMobileForFollowUp(raw: string): string {
  const digits = raw.replace(/[^\d+]/g, "");
  if (!/^(\+?44|0)7\d{9}$/.test(digits)) return "";
  return whatsAppRecipient(digits);
}

/**
 * A UK (07…) or Irish (08…) mobile in the form WhatsApp needs, or "" for landlines, withheld
 * and other countries. Same checks as before for UK numbers (owner, 14 Dec 2026: Irish too).
 */
export function followUpMobile(raw: string): string {
  if (/^\{\{/.test(raw.trim())) return "";
  const uk = ukMobileForFollowUp(raw);
  if (uk) return uk;
  const to = whatsAppRecipient(raw.replace(/[^\d+]/g, ""));
  return /^3538[3-9]\d{7}$/.test(to) ? to : "";
}

/** Called by /voice/send-link on success, so a caller who got their link isn't chased. */
export async function markVoiceLinkSent(store: KVNamespace, mobile: string): Promise<void> {
  const to = followUpMobile(mobile);
  if (!to) return;
  await store.put(`${LINK_SENT_PREFIX}${to}`, new Date().toISOString(), { expirationTtl: 6 * 60 * 60 });
}

/**
 * Get Quote's own out-of-area answer, carried to After Call by the caller's mobile (the number
 * fonio sends both tools as {{personNumber}}). Landlines and withheld numbers are never keyed, so
 * the diverted business landline can't link two callers. A later real quote clears it.
 */
export async function markVoiceOutOfArea(store: KVNamespace, rawNumber: string): Promise<void> {
  const to = followUpMobile(rawNumber);
  if (!to) return;
  await store.put(`${OUT_OF_AREA_PREFIX}${to}`, new Date().toISOString(), { expirationTtl: OUT_OF_AREA_TTL_SECONDS });
}

export async function clearVoiceOutOfArea(store: KVNamespace, rawNumber: string): Promise<void> {
  const to = followUpMobile(rawNumber);
  if (!to) return;
  await store.delete(`${OUT_OF_AREA_PREFIX}${to}`);
}

async function hasVoiceOutOfArea(store: KVNamespace, rawNumber: string): Promise<boolean> {
  const to = followUpMobile(rawNumber);
  return Boolean(to && (await store.get(`${OUT_OF_AREA_PREFIX}${to}`)));
}

/** fonio's quote_fail_reason when the caller was told the journey is outside our usual area. */
const OUT_OF_AREA_REASON_TEXT = /\bout[\s-]of[\s-]area\b|outside (?:of )?our (?:usual )?area|\boutOfArea\b/i;

async function readQueue(store: KVNamespace): Promise<VoiceFollowUpEntry[]> {
  const value = await store.get<VoiceFollowUpEntry[]>(VOICE_FOLLOWUP_QUEUE_KEY, "json");
  return Array.isArray(value) ? value : [];
}

function prune(queue: VoiceFollowUpEntry[], now: number): VoiceFollowUpEntry[] {
  return queue.filter((e) => now - Date.parse(e.createdAt) < KEEP_MS).slice(-MAX_QUEUE);
}

function enquiryLabel(pickup: string, destination: string): string {
  const place = (s: string) => s.split(",")[0]!.trim().slice(0, 60);
  if (pickup && destination) return `a taxi from ${place(pickup)} to ${place(destination)}`;
  if (destination) return `a taxi to ${place(destination)}`;
  if (pickup) return `a taxi from ${place(pickup)}`;
  return "your transfer";
}

/** POST /voice/call-ended — fonio "After the conversation" request. */
export async function handleVoiceCallEnded(request: Request, env: Env, now = new Date()): Promise<Response> {
  const store = env.TRACKING_STORE;
  if (!store) return reply({ ok: false }, 503);
  // Auth is enforced in the Worker router via voiceAuthDenied (Bearer or X-Voice-Secret).

  const input = flatten(await request.json().catch(() => null));
  // Calls reach the assistant diverted from our landline, so caller ID is usually
  // 028 9602 2952. Prefer the mobile the caller gave on the call, then caller ID.
  const mobile =
    [
      "mobile",
      "callerMobile",
      "caller_mobile",
      "customerMobile",
      "customer_mobile",
      "fromNumber",
      "from_number",
      "callerNumber",
      "caller_number",
      "from",
      "phone",
      "personNumber",
    ]
      .map((key) => followUpMobile(pick(input, [key])))
      .find(Boolean) ?? "";
  const linkSentOnCall = truthy(pick(input, ["bookingLinkSent", "booking_link_sent", "link_sent"]));
  const existingBooking = truthy(pick(input, ["existingBooking", "existing_booking", "about_existing_booking"]));
  const name = pick(input, ["name", "callerName", "caller_name", "firstName"]).slice(0, 40);
  const pickup = pick(input, ["pickup", "pickupAddress", "pickup_address", "from_location"]);
  const destination = pick(input, ["destination", "dropoff", "destination_address", "to_location"]);
  const summary = pick(input, ["summary", "plainTranscript", "transcript", "callSummary", "conversationSummary"]);
  const conversationId = pick(input, ["conversationId", "conversation_id", "id", "callId", "call_id"]);
  const direction = pick(input, ["direction", "callDirection"]) || "inbound";
  const quoteId = pick(input, ["quoteId", "quote_id"]);
  const bookingReference = pick(input, ["bookingReference", "booking_reference"]);
  // The caller said not to send them anything / they don't use WhatsApp (fonio After Call field).
  const doNotContact = truthy(
    pick(input, ["doNotContact", "do_not_contact", "noContact", "no_contact", "contactOptOut", "contact_opt_out"]),
  );
  const enquiry = enquiryLabel(pickup, destination);
  // Owner, 14 Dec 2026: whether the caller confirmed on the call that the link / form arrived.
  const receiptConfirmed = normalizeReceiptConfirmed(pick(input, ["receiptConfirmed", "receipt_confirmed"]));
  const callerNumber = callBackNumber(pick(input, ["fromNumber", "from_number", "callerNumber", "caller_number", "personNumber", "from"]));
  const when = [pick(input, ["journeyDate", "journey_date", "date"]), pick(input, ["journeyTime", "journey_time", "time"])]
    .filter(Boolean)
    .join(" ")
    .slice(0, 40);
  // Owner, 27 Dec 2026: Olivia gives no phone price for the far west (Fermanagh, Tyrone, Derry);
  // the owner rings back with one. No automatic WhatsApp to the quote tool, which would price it.
  // Signals, strongest first: Get Quote's own out-of-area answer for this caller, fonio's quote
  // failure reason, then the addresses as heard. A real quote on the call always wins, and an
  // existing-booking or do-not-contact call is never turned into a promised ring-back.
  const quoteFailReason = pick(input, ["quoteFailReason", "quote_fail_reason"]);
  const callerIdRaw = pick(input, ["fromNumber", "from_number", "callerNumber", "caller_number", "personNumber", "from"]);
  const outOfArea =
    !quoteId &&
    !existingBooking &&
    !doNotContact &&
    ((await hasVoiceOutOfArea(store, callerIdRaw)) ||
      OUT_OF_AREA_REASON_TEXT.test(quoteFailReason) ||
      isVoiceOutOfAreaAddress(pickup) ||
      isVoiceOutOfAreaAddress(destination));
  const reason = (outOfArea ? VOICE_OUT_OF_AREA_REASON : quoteFailReason || summary).slice(0, 120);

  // Olivia said the booking link was sent (fonio's after-call flag): make sure it really was. She once
  // said "I am sending it now" without calling Send Booking Link. Sent only to the caller's own caller ID
  // as fonio reports it (never a number spoken on the call, owner rule of 14 Dec 2026), never when the
  // caller asked not to be contacted, and de-duplicated per quote, so a link that did go out during the
  // call is never sent twice. If it can't be sent, the owner is emailed the details instead.
  let promisedLink: PromisedLinkResult | "" = "";
  if (linkSentOnCall && quoteId && !doNotContact) {
    const callerIdMobile = callerMobileForLink(pick(input, ["fromNumber", "from_number", "callerNumber", "caller_number", "personNumber"]));
    promisedLink = await sendPromisedQuoteLink(env, store, { quoteId, mobile: callerIdMobile, name, conversationId }).catch(
      () => "failed" as const,
    );
  }

  let followUpQueued = false;
  let followUpReason = "";

  const skip = async (reason: string) => {
    followUpReason = reason;
    console.log(JSON.stringify({ event: "voice_followup_skipped", reason, phoneSuffix: mobile.slice(-4) }));
  };

  if (!mobile) await skip("not a UK or Irish mobile");
  else if (linkSentOnCall || existingBooking) await skip(linkSentOnCall ? "link sent on call" : "existing booking");
  else if (doNotContact) await skip("caller asked not to be contacted");
  else if (outOfArea) await skip("out of area: owner rings back");
  else if (await store.get(`${LINK_SENT_PREFIX}${mobile}`)) await skip("link sent on call");
  else if (!pickup && !destination && !quoteId && !summary) await skip("no journey discussed");
  else {
    const t = now.getTime();
    const queue = prune(await readQueue(store), t);
    if (queue.some((e) => e.mobile === mobile && t - Date.parse(e.createdAt) < 24 * 60 * 60 * 1000)) {
      await skip("already queued today");
    } else {
      queue.push({
        mobile,
        // "Hi there": a name caught on a short call is often misheard (15 Nov 2026).
        name: "",
        enquiry,
        createdAt: now.toISOString(),
        dueAt: new Date(t + DELAY_MS).toISOString(),
      });
      await store.put(VOICE_FOLLOWUP_QUEUE_KEY, JSON.stringify(queue));
      followUpQueued = true;
      console.log(JSON.stringify({ event: "voice_followup_queued", phoneSuffix: mobile.slice(-4) }));
    }
  }

  const outcome = outOfArea
    ? VOICE_OUT_OF_AREA_OUTCOME
    : followUpQueued
    ? "follow_up_queued"
    : promisedLink === "sent"
      ? "booking_link_sent_after_call"
      : promisedLink && promisedLink !== "already_sent"
        ? `link_promised_not_sent:${promisedLink}`
        : linkSentOnCall
          ? "booking_link_sent"
          : existingBooking
            ? "existing_booking"
            : followUpReason || "logged";

  try {
    await appendVoiceCallLog(store, {
      mobile,
      conversationId,
      direction,
      summary: summary || (name ? `Call with ${name}: ${enquiry}` : enquiry),
      outcome,
      followUpQueued,
      quoteId,
      bookingReference,
      enquiry,
      receiptConfirmed,
      outOfArea,
      now,
    });
  } catch (error) {
    console.error("voice call log failed", error instanceof Error ? error.message : error);
  }

  let ownerAlerted = false;
  const alert = missedQuoteAlert({
    quoteId,
    linkSent: linkSentOnCall,
    existingBooking,
    pickup,
    destination,
    callerNumber,
    name,
    when,
    reason,
  });
  if (alert) {
    const pushed = await notifyOwnerPush(
      env,
      { category: "calls", title: alert.title, body: alert.body, url: "/owner/?ui=mobile#home", tag: `missed-quote-${conversationId || callerNumber}` },
      fetch,
      { ignorePrefs: true },
    ).catch(() => ({ sent: 0, removed: 0 }));
    ownerAlerted = pushed.sent > 0;
    console.log(JSON.stringify({ event: "voice_missed_quote_alert", sent: pushed.sent, phoneSuffix: callerNumber.slice(-4) }));
  }

  // Owner, 14 Dec 2026: the caller wanted the booking link but it never reached them (and no
  // other way worked before the call ended) → one immediate alert with the number, journey,
  // price and why. Never for a price-only call, a declined link or "I'll book later".
  let linkDeliveryAlerted = false;
  const linkAlert = await claimLinkDeliveryAlert(store, { quoteId, conversationId, callerNumber, name }).catch(() => null);
  if (linkAlert) {
    const pushed = await notifyOwnerPush(
      env,
      { category: "calls", title: linkAlert.title, body: linkAlert.body, url: "/owner/?ui=mobile#home", tag: linkAlert.tag },
      fetch,
      { ignorePrefs: true },
    ).catch(() => ({ sent: 0, removed: 0 }));
    linkDeliveryAlerted = pushed.sent > 0;
    console.log(JSON.stringify({ event: "voice_link_delivery_alert", sent: pushed.sent, phoneSuffix: callerNumber.slice(-4) }));
  }

  return reply({ ok: true, queued: followUpQueued, ownerAlerted, linkDeliveryAlerted, ...(followUpQueued ? {} : { reason: followUpReason || "logged" }), logged: true });
}

/** 5-minute cron: send due follow-ups. Empty or not-yet-due queue costs one read. */
export async function processVoiceFollowUps(
  env: Env,
  now = new Date(),
): Promise<{ sent: number; skipped: number; errors: number }> {
  const result = { sent: 0, skipped: 0, errors: 0 };
  const store = env.TRACKING_STORE;
  if (!store) return result;
  const queue = await readQueue(store);
  if (queue.length === 0) return result;
  const t = now.getTime();
  const due = queue.filter((e) => !e.sentAt && !e.skipped && Date.parse(e.dueAt) <= t).slice(0, MAX_SENDS_PER_RUN);
  if (due.length === 0) {
    const pruned = prune(queue, t);
    if (pruned.length !== queue.length) await store.put(VOICE_FOLLOWUP_QUEUE_KEY, JSON.stringify(pruned));
    return result;
  }
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
  for (const entry of due) {
    try {
      if (await store.get(`${LINK_SENT_PREFIX}${entry.mobile}`)) {
        entry.skipped = "link sent";
        result.skipped++;
        continue;
      }
      const sent = await sendCallFollowUpWhatsApp(env, {
        mobile: entry.mobile,
        customerName: entry.name,
        enquiry: entry.enquiry,
        dayKey,
      });
      if (sent.sent) {
        entry.sentAt = now.toISOString();
        entry.deliveryStatus = "accepted";
        if (sent.messageId) {
          entry.messageId = sent.messageId;
          await store.put(`${MESSAGE_PREFIX}${sent.messageId}`, entry.mobile, { expirationTtl: MESSAGE_TTL_SECONDS });
        }
        result.sent++;
      } else if (sent.reason === "disabled_or_not_approved" && t - Date.parse(entry.createdAt) < 60 * 60 * 1000) {
        // Template still in review — try again on later runs for up to an hour.
      } else {
        entry.skipped = sent.reason === "already_sent" ? "already sent today" : `not sent: ${sent.reason}`;
        if (sent.reason === "send_failed") result.errors++;
        else result.skipped++;
      }
    } catch (error) {
      entry.skipped = "error";
      result.errors++;
      console.error("Voice follow-up failed", error instanceof Error ? error.message : error);
    }
  }
  await store.put(VOICE_FOLLOWUP_QUEUE_KEY, JSON.stringify(prune(queue, t)));
  return result;
}

/**
 * WhatsApp delivery report for a message we sent (called from the WhatsApp webhook). Only
 * reports for our call follow-ups change anything: one KV read for every other message.
 * Statuses only move forward (accepted → sent → delivered → read); failed is always kept.
 */
export async function recordVoiceFollowUpStatus(
  store: KVNamespace,
  update: { id: string; status: "sent" | "delivered" | "read" | "failed"; timestamp?: number; error?: string },
  now = new Date(),
): Promise<boolean> {
  if (!update.id) return false;
  const mobile = await store.get(`${MESSAGE_PREFIX}${update.id}`);
  if (!mobile) return false;
  const queue = await readQueue(store);
  const entry = queue.find((e) => e.messageId === update.id);
  if (!entry) return false;
  const current = entry.deliveryStatus ?? "accepted";
  if (current === "failed" || DELIVERY_RANK[update.status] <= DELIVERY_RANK[current]) return true;
  entry.deliveryStatus = update.status;
  entry.deliveryAt = update.timestamp ? new Date(update.timestamp * 1000).toISOString() : now.toISOString();
  if (update.status === "failed" && update.error) entry.deliveryError = update.error.slice(0, 160);
  await store.put(VOICE_FOLLOWUP_QUEUE_KEY, JSON.stringify(queue));
  console.log(JSON.stringify({ event: "voice_followup_delivery", status: update.status, phoneSuffix: mobile.slice(-4) }));
  return true;
}

/** Follow-ups from the last 2 days for the owner: last 4 digits only, never the full number. */
export async function listVoiceFollowUpsForOwner(store: KVNamespace): Promise<
  Array<{
    phoneSuffix: string;
    enquiry: string;
    createdAt: string;
    status: "waiting" | "skipped" | VoiceFollowUpDeliveryStatus;
    sentAt?: string;
    deliveryAt?: string;
    note?: string;
  }>
> {
  const queue = await readQueue(store);
  return queue.map((e) => ({
    phoneSuffix: e.mobile.slice(-4),
    enquiry: e.enquiry,
    createdAt: e.createdAt,
    status: e.skipped ? ("skipped" as const) : e.sentAt ? (e.deliveryStatus ?? "accepted") : ("waiting" as const),
    ...(e.sentAt ? { sentAt: e.sentAt } : {}),
    ...(e.deliveryAt ? { deliveryAt: e.deliveryAt } : {}),
    ...(e.skipped || e.deliveryError ? { note: e.skipped || e.deliveryError } : {}),
  }));
}
