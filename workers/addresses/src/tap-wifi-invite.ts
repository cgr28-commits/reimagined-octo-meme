/**
 * Complimentary guest Wi-Fi — settings store and the automatic WhatsApp invitation
 * (owner brief, 13 Dec 2026). Everything defaults to OFF.
 *
 * Flow:
 *   Customer collected (journey action start_journey) is saved
 *     → scheduleTapWifiInvite() queues one invitation for that leg (KV), never blocking the update
 *   every-5-minute cron
 *     → processDueTapWifiInvites() rechecks the job immediately before sending and sends the
 *       approved utility template once, from the business WhatsApp.
 *
 * Delivery is therefore between the configured delay and delay + 5 minutes (the existing cron
 * cadence). No browser timer is involved.
 *
 * Duplicate protection: one state record per tracking token (each leg has its own token), written
 * before queueing; the send is claimed ("sending") before posting; the shared WhatsApp template
 * marker is written after the provider accepts. A failed send is NOT retried automatically
 * (the outcome may be unknown) — it is reported to the owner instead.
 *
 * Privacy: the hotspot password and customer mobile numbers are never logged. State records hold
 * the booking reference, leg and outcome only.
 */

import {
  DEFAULT_TAP_WIFI_OWNER,
  TAP_WIFI_INVITE_BODY,
  TAP_WIFI_INVITE_BUTTON,
  TAP_WIFI_INVITE_HEADER,
  TAP_WIFI_INVITE_TEMPLATE,
  TAP_WIFI_PAGE_URL,
  isWhatsAppStartRequest,
  isWhatsAppStopRequest,
  parseTapWifiOwnerSettings,
  tapWifiDriverEligible,
  tapWifiInviteActive,
  type TapWifiOwnerSettings,
} from "../shared/tap-wifi";
import { postWhatsAppMessage, resolveWhatsAppProvider } from "../shared/whatsapp-cloud";
import type { TrackingJobRecord } from "../shared/tracking";
import {
  WHATSAPP_TEMPLATE_LANGUAGE,
  getTemplateStatuses,
  submitTemplateDefinition,
  whatsAppRecipient,
  type WhatsAppTemplateEnv,
} from "./whatsapp-templates";
import { appendWhatsAppChat } from "./whatsapp-chat-log";

export const TAP_WIFI_SETTINGS_KEY = "tap:guest-wifi-settings";
const QUEUE_PREFIX = "tapwifi:invite:queue:";
const STATE_PREFIX = "tapwifi:invite:state:";
const TEMPLATE_MARKER_PREFIX = `whatsapp:tpl:${TAP_WIFI_INVITE_TEMPLATE}:`;
const STATE_TTL_SECONDS = 60 * 60 * 24 * 45;
const MAX_PER_RUN = 25;

type Kv = Pick<KVNamespace, "get" | "put" | "delete" | "list">;

export type TapWifiInviteEnv = WhatsAppTemplateEnv & { TRACKING_STORE?: KVNamespace };

export type TapWifiInviteStatus = "scheduled" | "sending" | "queued" | "sent" | "skipped" | "failed";

export type TapWifiInviteSkipReason =
  | "invitation_switched_off"
  | "customer_opted_out"
  | "job_not_found"
  | "cancelled"
  | "completed"
  | "not_in_journey"
  | "driver_not_eligible"
  | "driver_changed"
  | "no_mobile"
  | "no_email"
  | "email_centre_off"
  | "whatsapp_not_configured"
  | "template_not_approved";

export type TapWifiInviteState = {
  status: TapWifiInviteStatus;
  token: string;
  reference: string;
  leg: "outbound" | "return";
  profileKey: string;
  collectedAt: string;
  dueAt: string;
  updatedAt: string;
  reason?: TapWifiInviteSkipReason;
  /** How it was (or will be) sent. Missing on states written before email existed = WhatsApp. */
  channel?: "email" | "whatsapp";
  /** Short provider error for failures (never contains the phone number or password). */
  error?: string;
};

export const TAP_WIFI_SKIP_LABELS: Record<TapWifiInviteSkipReason, string> = {
  invitation_switched_off: "Guest Wi-Fi or the invitation switched off before sending",
  customer_opted_out: "Customer has asked for no WhatsApp messages",
  job_not_found: "Booking no longer found",
  cancelled: "Booking cancelled or refunded",
  completed: "Journey already completed",
  not_in_journey: "Journey no longer in progress",
  driver_not_eligible: "Driver not eligible",
  driver_changed: "Driver changed before sending",
  no_mobile: "No customer mobile",
  no_email: "No customer email address",
  email_centre_off: "Guest Wi-Fi email not switched on in the Email Centre",
  whatsapp_not_configured: "Business WhatsApp not configured",
  template_not_approved: "WhatsApp template not approved by Meta yet",
};

// ---------------------------------------------------------------------------
// WhatsApp opt-outs
// ---------------------------------------------------------------------------

/**
 * Permanent opt-out marker per WhatsApp number, written when a customer sends STOP / unsubscribe /
 * opt out to the business number (whatsapp-handlers) and cleared by START. Holds no message text.
 */
export const WHATSAPP_OPT_OUT_PREFIX = "whatsapp:optout:";

export async function recordWhatsAppOptOutMessage(
  store: Pick<KVNamespace, "put" | "delete"> | undefined,
  phone: string,
  text: string | null | undefined,
): Promise<void> {
  if (!store || !phone || !text) return;
  try {
    if (isWhatsAppStopRequest(text)) await store.put(WHATSAPP_OPT_OUT_PREFIX + phone, new Date().toISOString());
    else if (isWhatsAppStartRequest(text)) await store.delete(WHATSAPP_OPT_OUT_PREFIX + phone);
  } catch {
    // Best-effort: never affects the reply to the customer.
  }
}

/**
 * Has this customer asked for no WhatsApp messages? Checks the permanent marker, and the chat
 * transcript (last 30 days) for a STOP that was never followed by START — covering messages
 * received before the marker existed.
 */
export async function whatsAppCustomerOptedOut(store: Pick<KVNamespace, "get">, phone: string): Promise<boolean> {
  if (!phone) return false;
  if (await store.get(WHATSAPP_OPT_OUT_PREFIX + phone)) return true;
  const chat = (await store.get("whatsapp:chat:" + phone, "json").catch(() => null)) as
    | { messages?: Array<{ from?: string; text?: string }> }
    | null;
  let optedOut = false;
  for (const m of chat?.messages ?? []) {
    if (m.from !== "customer") continue;
    if (isWhatsAppStopRequest(m.text)) optedOut = true;
    else if (isWhatsAppStartRequest(m.text)) optedOut = false;
  }
  return optedOut;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function readTapWifiOwnerSettings(store: Pick<KVNamespace, "get"> | undefined): Promise<TapWifiOwnerSettings> {
  if (!store) return structuredClone(DEFAULT_TAP_WIFI_OWNER);
  const raw = await store.get(TAP_WIFI_SETTINGS_KEY, "json");
  return parseTapWifiOwnerSettings(raw) ?? structuredClone(DEFAULT_TAP_WIFI_OWNER);
}

export async function saveTapWifiOwnerSettings(store: Pick<KVNamespace, "put">, settings: TapWifiOwnerSettings): Promise<void> {
  await store.put(TAP_WIFI_SETTINGS_KEY, JSON.stringify(settings));
}

// ---------------------------------------------------------------------------
// Template (draft — kept OUT of whatsAppTemplateDefinitions so the existing
// /whatsapp/templates?submit=1 route can never submit it before the owner approves)
// ---------------------------------------------------------------------------

/** Exactly what would be submitted to Meta once the owner approves. Utility, no variables. */
export function tapWifiInviteTemplateDefinition(): { name: string; category: "UTILITY"; language: string; components: Array<Record<string, unknown>> } {
  return {
    name: TAP_WIFI_INVITE_TEMPLATE,
    category: "UTILITY",
    language: WHATSAPP_TEMPLATE_LANGUAGE,
    components: [
      // Meta does not allow emoji in a text header, so the first line is bold body text.
      { type: "BODY", text: `*${TAP_WIFI_INVITE_HEADER}*\n\n${TAP_WIFI_INVITE_BODY}` },
      { type: "BUTTONS", buttons: [{ type: "URL", text: TAP_WIFI_INVITE_BUTTON, url: TAP_WIFI_PAGE_URL }] },
    ],
  };
}

/**
 * Owner-only (approved 13 Dec 2026): submit mat_guest_wifi — and nothing else — to Meta for review.
 * Never resubmits: if the provider already has the template, its status is returned.
 */
export async function submitTapWifiTemplate(
  env: TapWifiInviteEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: string; detail: string }> {
  const provider = resolveWhatsAppProvider(env);
  if (!provider) return { ok: false, status: "whatsapp_not_configured", detail: "Business WhatsApp is not configured." };
  const before = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) as Record<string, string> | null;
  if (before === null) return { ok: false, status: "unknown", detail: "Could not read the template list from WhatsApp. Nothing was submitted." };
  if (before[TAP_WIFI_INVITE_TEMPLATE]) {
    return { ok: true, status: before[TAP_WIFI_INVITE_TEMPLATE], detail: "Already submitted to Meta." };
  }
  const def = tapWifiInviteTemplateDefinition();
  const result = await submitTemplateDefinition(
    env,
    provider,
    def as unknown as Parameters<typeof submitTemplateDefinition>[2],
    fetchImpl,
  );
  const after = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) as Record<string, string> | null;
  return { ok: result.ok, status: after?.[TAP_WIFI_INVITE_TEMPLATE] ?? (result.ok ? "pending" : "not_submitted"), detail: result.detail };
}

export function tapWifiInviteChatText(): string {
  return `*${TAP_WIFI_INVITE_HEADER}*\n\n${TAP_WIFI_INVITE_BODY}\n\n[Button: ${TAP_WIFI_INVITE_BUTTON}]`;
}

// ---------------------------------------------------------------------------
// Scheduling (called after Customer collected is saved)
// ---------------------------------------------------------------------------

function legOf(job: TrackingJobRecord): "outbound" | "return" {
  return job.journeyLeg === "return" ? "return" : "outbound";
}

function referenceOf(job: TrackingJobRecord): string {
  return (job.paymentReference?.trim() || job.token).slice(0, 64);
}

export type ScheduleResult = { scheduled: boolean; reason?: string };

/**
 * Queue the invitation for this leg. Never throws: the journey update has already been saved and
 * must not be affected by anything here.
 */
export async function scheduleTapWifiInvite(
  env: TapWifiInviteEnv,
  job: TrackingJobRecord,
  now: Date = new Date(),
): Promise<ScheduleResult> {
  try {
    const store = env.TRACKING_STORE;
    if (!store) return { scheduled: false, reason: "no_store" };
    const settings = await readTapWifiOwnerSettings(store);
    // Guest Wi-Fi master switch overrides the invitation switch.
    if (!tapWifiInviteActive(settings)) return { scheduled: false, reason: "invitation_switched_off" };
    if (!tapWifiDriverEligible(settings, job)) return { scheduled: false, reason: "driver_not_eligible" };
    if (job.refundedAt?.trim()) return { scheduled: false, reason: "cancelled" };
    // Repeated taps, retries and re-opened journeys: one invitation per leg, ever.
    if (await store.get(STATE_PREFIX + job.token)) return { scheduled: false, reason: "already_scheduled" };
    if (await store.get(TEMPLATE_MARKER_PREFIX + job.token)) return { scheduled: false, reason: "already_sent" };

    const collectedAt = job.journeyStartedAt?.trim() || now.toISOString();
    const dueAt = new Date(now.getTime() + settings.invite.delayMinutes * 60_000).toISOString();
    const state: TapWifiInviteState = {
      status: "scheduled",
      token: job.token,
      reference: referenceOf(job),
      leg: legOf(job),
      profileKey: String(job.assignedDriverProfileKey ?? "").trim().toLowerCase(),
      collectedAt,
      dueAt,
      updatedAt: now.toISOString(),
      channel: settings.invite.channel,
    };
    await writeState(store, state);
    await store.put(QUEUE_PREFIX + job.token, JSON.stringify({ token: job.token, dueAt }), {
      expirationTtl: STATE_TTL_SECONDS,
    });
    return { scheduled: true };
  } catch (error) {
    console.error("Guest Wi-Fi invitation could not be scheduled", error instanceof Error ? error.message : String(error));
    return { scheduled: false, reason: "error" };
  }
}

async function writeState(store: Pick<KVNamespace, "put">, state: TapWifiInviteState): Promise<void> {
  await store.put(STATE_PREFIX + state.token, JSON.stringify(state), {
    expirationTtl: STATE_TTL_SECONDS,
    metadata: { status: state.status, updatedAt: state.updatedAt },
  });
}

// ---------------------------------------------------------------------------
// Sending (cron)
// ---------------------------------------------------------------------------

export type TapWifiInviteDeps = {
  getJob: (token: string) => Promise<TrackingJobRecord | null>;
  /** Paid booking status for the job, when known ("cancelled", "refunded", …). */
  bookingStatus?: (job: TrackingJobRecord) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  /**
   * Email channel: hand the invitation to the Email Centre (sendCentralEmail). Returns the Email
   * Centre status. Missing → the Email Centre is not wired → reported as switched off, nothing sent.
   */
  sendEmail?: (input: { sendKey: string; to: string; toName?: string; ref?: string; job: TrackingJobRecord }) => Promise<{
    status: string;
    error?: string;
  }>;
  /** Email Centre on AND guest_wifi_invite listed in EMAIL_CENTRE_LIVE_TYPES (go-live is a reviewed change). */
  emailCentreOn?: () => boolean;
};

export type ProcessResult = { checked: number; sent: number; skipped: number; failed: number };

/** Why this invitation must not go now, or null if it may. Run immediately before sending. */
export async function tapWifiInviteBlocker(
  settings: TapWifiOwnerSettings,
  state: TapWifiInviteState,
  job: TrackingJobRecord | null,
  bookingStatus: string | null,
): Promise<TapWifiInviteSkipReason | null> {
  if (!tapWifiInviteActive(settings)) return "invitation_switched_off";
  if (!job) return "job_not_found";
  if (job.refundedAt?.trim() || bookingStatus === "cancelled" || bookingStatus === "refunded") return "cancelled";
  const status = job.journeyStatus ?? "idle";
  if (status === "completed") return "completed";
  if (status !== "en_route") return "not_in_journey";
  const key = String(job.assignedDriverProfileKey ?? "").trim().toLowerCase();
  if (key !== state.profileKey) return "driver_changed";
  if (!tapWifiDriverEligible(settings, job)) return "driver_not_eligible";
  const channel = state.channel ?? "whatsapp";
  if (channel === "whatsapp" && !whatsAppRecipient(job.customerMobile)) return "no_mobile";
  if (channel === "email" && !tapWifiCustomerEmail(job.customerEmail)) return "no_email";
  return null;
}

export async function processDueTapWifiInvites(
  env: TapWifiInviteEnv,
  now: Date,
  deps: TapWifiInviteDeps,
): Promise<ProcessResult> {
  const result: ProcessResult = { checked: 0, sent: 0, skipped: 0, failed: 0 };
  const store = env.TRACKING_STORE;
  if (!store) return result;
  const listed = await store.list({ prefix: QUEUE_PREFIX, limit: 200 });
  for (const key of listed.keys) {
    if (result.checked >= MAX_PER_RUN) break;
    const queued = (await store.get(key.name, "json")) as { token?: string; dueAt?: string } | null;
    const token = queued?.token ?? key.name.slice(QUEUE_PREFIX.length);
    if (!queued?.dueAt || Date.parse(queued.dueAt) > now.getTime()) continue;
    result.checked += 1;
    try {
      const outcome = await processOne(env, store, token, now, deps);
      result[outcome] += 1;
    } catch (error) {
      // Leave it for the owner to see; never retry blindly.
      result.failed += 1;
      const state = (await store.get(STATE_PREFIX + token, "json")) as TapWifiInviteState | null;
      if (state && state.status !== "sent") {
        await writeState(store, { ...state, status: "failed", error: "Unexpected error", updatedAt: now.toISOString() });
      }
      await store.delete(key.name);
      console.error("Guest Wi-Fi invitation failed", error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}

async function processOne(
  env: TapWifiInviteEnv,
  store: Kv,
  token: string,
  now: Date,
  deps: TapWifiInviteDeps,
): Promise<"sent" | "skipped" | "failed"> {
  const queueKey = QUEUE_PREFIX + token;
  const state = (await store.get(STATE_PREFIX + token, "json")) as TapWifiInviteState | null;
  // Anything other than "scheduled" has already been handled (or is being handled).
  if (!state || state.status !== "scheduled") {
    await store.delete(queueKey);
    return "skipped";
  }
  const finish = async (next: Partial<TapWifiInviteState> & { status: TapWifiInviteStatus }) => {
    await writeState(store, { ...state, ...next, updatedAt: now.toISOString() });
    await store.delete(queueKey);
  };

  // Recheck everything immediately before sending.
  const settings = await readTapWifiOwnerSettings(store);
  const job = await deps.getJob(token);
  const bookingStatus = job && deps.bookingStatus ? await deps.bookingStatus(job) : null;
  const blocker = await tapWifiInviteBlocker(settings, state, job, bookingStatus);
  if (blocker) {
    await finish({ status: "skipped", reason: blocker });
    return "skipped";
  }
  if ((state.channel ?? "whatsapp") === "email") {
    return sendInviteEmail(store, state, job!, now, deps, finish);
  }
  if (await store.get(TEMPLATE_MARKER_PREFIX + token)) {
    await finish({ status: "sent" });
    return "skipped";
  }
  // Existing WhatsApp permissions: the customer's own opt-out.
  if (await whatsAppCustomerOptedOut(store, whatsAppRecipient(job!.customerMobile))) {
    await finish({ status: "skipped", reason: "customer_opted_out" });
    return "skipped";
  }
  if (!resolveWhatsAppProvider(env)) {
    await finish({ status: "skipped", reason: "whatsapp_not_configured" });
    return "skipped";
  }
  // Existing WhatsApp permissions: the global template switch and Meta approval of this template.
  const templatesOn = env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() !== "false";
  const statuses = templatesOn ? await getTemplateStatuses(env, { fetchImpl: deps.fetchImpl }) : null;
  if (!templatesOn || (statuses as Record<string, string> | null)?.[TAP_WIFI_INVITE_TEMPLATE] !== "approved") {
    await finish({ status: "skipped", reason: "template_not_approved" });
    return "skipped";
  }

  const to = whatsAppRecipient(job!.customerMobile);
  // Claim before posting so an overlapping run cannot send a second copy.
  await writeState(store, { ...state, status: "sending", updatedAt: now.toISOString() });
  const payload = {
    type: "template",
    template: { name: TAP_WIFI_INVITE_TEMPLATE, language: { code: WHATSAPP_TEMPLATE_LANGUAGE }, components: [] },
  };
  const sent = await postWhatsAppMessage(env, to, payload, deps.fetchImpl ?? fetch);
  if (!sent.sent) {
    const error = String(sent.error ?? "Send failed").replace(/\+?\d[\d\s]{6,}/g, "[number]").slice(0, 200);
    await finish({ status: "failed", error });
    return "failed";
  }
  await store.put(TEMPLATE_MARKER_PREFIX + token, now.toISOString(), { expirationTtl: STATE_TTL_SECONDS });
  await finish({ status: "sent" });
  await appendWhatsAppChat(store as KVNamespace, to, { from: "assistant", text: tapWifiInviteChatText() }).catch(() => undefined);
  return "sent";
}

/** A plausible customer email address, or "". */
export function tapWifiCustomerEmail(value: string | null | undefined): string {
  const email = String(value ?? "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254 ? email : "";
}

/** Same send key for the same journey leg, so the Email Centre never makes a second copy. */
export function tapWifiEmailSendKey(token: string): string {
  return ("guest-wifi-" + token).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 120);
}

async function sendInviteEmail(
  store: Kv,
  state: TapWifiInviteState,
  job: TrackingJobRecord,
  now: Date,
  deps: TapWifiInviteDeps,
  finish: (next: Partial<TapWifiInviteState> & { status: TapWifiInviteStatus }) => Promise<void>,
): Promise<"sent" | "skipped" | "failed"> {
  if (!deps.sendEmail || !(deps.emailCentreOn?.() ?? false)) {
    await finish({ status: "skipped", reason: "email_centre_off" });
    return "skipped";
  }
  const to = tapWifiCustomerEmail(job.customerEmail);
  // Claim before handing over; the Email Centre's own send key also prevents a second copy.
  await writeState(store, { ...state, status: "sending", updatedAt: now.toISOString() });
  const result = await deps.sendEmail({
    sendKey: tapWifiEmailSendKey(state.token),
    to,
    ...(job.customerName ? { toName: job.customerName } : {}),
    ref: state.reference,
    job,
  });
  if (["accepted", "delivered", "delivery_delayed"].includes(result.status)) {
    await finish({ status: "sent" });
    return "sent";
  }
  if (["queued", "sending", "uncertain"].includes(result.status)) {
    // Held by the Email Centre: it sends once, after rechecking the journey is still under way.
    await finish({ status: "queued" });
    return "sent";
  }
  if (result.status === "skipped") {
    await finish({ status: "skipped", reason: "not_in_journey" });
    return "skipped";
  }
  const error = `Email Centre: ${result.status}${result.error ? ` (${result.error})` : ""}`.replace(/[^\s@]+@[^\s@]+/g, "[email]").slice(0, 200);
  await finish({ status: "failed", error });
  return "failed";
}

/** Email Centre recheck for a held invitation email: only while the journey is still under way. */
export async function guestWifiEmailStillCurrent(
  store: KVNamespace,
  token: string,
  getJob: (token: string) => Promise<TrackingJobRecord | null>,
): Promise<{ ok: boolean; reason?: string }> {
  const settings = await readTapWifiOwnerSettings(store);
  if (!tapWifiInviteActive(settings)) return { ok: false, reason: "guest Wi-Fi or the invitation is switched off" };
  const job = await getJob(token);
  if (!job) return { ok: false, reason: "journey not found" };
  if (job.refundedAt?.trim()) return { ok: false, reason: "journey refunded or cancelled" };
  if ((job.journeyStatus ?? "idle") !== "en_route") return { ok: false, reason: `journey is now ${job.journeyStatus ?? "idle"}` };
  if (!tapWifiDriverEligible(settings, job)) return { ok: false, reason: "driver no longer eligible" };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Owner reporting
// ---------------------------------------------------------------------------

export type TapWifiInviteReportRow = Pick<
  TapWifiInviteState,
  "status" | "reference" | "leg" | "collectedAt" | "dueAt" | "updatedAt" | "reason" | "error" | "channel"
> & { reasonLabel?: string };

/** Most recent invitations for Owner Dashboard → Tap & Scan (no phone numbers). */
export async function recentTapWifiInvites(store: Kv | undefined, limit = 20): Promise<TapWifiInviteReportRow[]> {
  if (!store) return [];
  const listed = await store.list({ prefix: STATE_PREFIX, limit: 200 });
  const keys = [...listed.keys]
    .sort((a, b) => String((b.metadata as { updatedAt?: string } | undefined)?.updatedAt ?? "").localeCompare(
      String((a.metadata as { updatedAt?: string } | undefined)?.updatedAt ?? ""),
    ))
    .slice(0, limit);
  const rows: TapWifiInviteReportRow[] = [];
  for (const key of keys) {
    const state = (await store.get(key.name, "json")) as TapWifiInviteState | null;
    if (!state) continue;
    rows.push({
      status: state.status,
      reference: state.reference,
      leg: state.leg,
      collectedAt: state.collectedAt,
      dueAt: state.dueAt,
      updatedAt: state.updatedAt,
      ...(state.reason ? { reason: state.reason, reasonLabel: TAP_WIFI_SKIP_LABELS[state.reason] } : {}),
      ...(state.error ? { error: state.error } : {}),
      channel: state.channel ?? "whatsapp",
    });
  }
  return rows;
}

/** Template status for the dashboard: approved / pending / not submitted. */
export async function tapWifiTemplateStatus(env: TapWifiInviteEnv): Promise<string> {
  try {
    if (!resolveWhatsAppProvider(env)) return "whatsapp_not_configured";
    const statuses = await getTemplateStatuses(env);
    const status = (statuses as Record<string, string> | null)?.[TAP_WIFI_INVITE_TEMPLATE];
    return typeof status === "string" ? status : "not_submitted";
  } catch {
    return "unknown";
  }
}
