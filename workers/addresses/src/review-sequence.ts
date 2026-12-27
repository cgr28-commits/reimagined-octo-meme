/**
 * Google review sequence — the Worker side (owner brief, 19 Dec 2026).
 *
 *   journey completed (complete_journey, saved)
 *     → startReviewSequenceForJob(): one sequence per booking, after its final journey
 *   existing every-5-minute cron
 *     → processDueReviewStages(): claims each due stage in the ReviewSequences Durable Object,
 *       re-reads the booking, the switches and the stop lists, then sends by the Email Centre or
 *       the approved WhatsApp template and reports the outcome back
 *   existing hourly cron
 *     → refreshReviewSequenceStatuses(): delivery news for emails handed to the Email Centre
 *
 * Everything is OFF until the owner switches the engine to "sequence" in the dashboard: with the
 * default "legacy" engine none of this runs and today's single request is sent exactly as before.
 *
 * Never throws into a booking, journey or webhook flow: every entry point catches and logs.
 * Logs carry no customer names, emails or numbers.
 */
import { getBookingSettings } from "./booking-settings-store";
import { centralEmailStatus, routeToEmailCentre, sendCentralEmail, type EmailCentreDeps, type EmailCentreEnv } from "./email-centre";
import { getGoogleReviewSummary } from "./google-reviews";
import { isMarketingOptedOut } from "./marketing-store";
import { getPaidBookingRecord } from "./paid-booking-store";
import { REVIEW_SEQUENCES_NAME, type ContactEventInput, type DeliveryInput, type ReviewDueItem, type ReviewStageOutcome } from "./review-sequence-do";
import { whatsAppCustomerOptedOut } from "./tap-wifi-invite";
import { getTrackingJob, isTrackingJobCancelled } from "./tracking-store";
import { appendWhatsAppChat } from "./whatsapp-chat-log";
import { WHATSAPP_TEMPLATE_LANGUAGE, buildTemplatePayload, getTemplateStatuses, submitTemplateDefinition, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { resolveGoogleReviewUrl } from "../shared/business-links";
import { reviewFirstName } from "../shared/google-review-branded";
import { defaultPostJourneyRequestSettings, isPostJourneyTestBooking } from "../shared/post-journey-requests";
import {
  REVIEW_OVERDUE_MS,
  REVIEW_PAGE_PATH,
  REVIEW_REMINDER_BODY,
  REVIEW_REMINDER_BUTTON,
  REVIEW_REMINDER_TEMPLATE,
  REVIEW_NOT_BEFORE_KEY,
  REVIEW_SEQUENCE_SETTINGS_KEY,
  REVIEW_SKIP_LABELS,
  REVIEW_STAGE_NUMBERS,
  REVIEW_STOP_CONFIRMATION,
  REVIEW_STORE_USED_KEY,
  decideReviewSequenceStart,
  decideReviewStageSend,
  defaultReviewSequenceSettings,
  emptyReviewContactFacts,
  reviewedReplyKind,
  normalizeReviewEmail,
  normalizeReviewPhone,
  nextSendTime,
  normalizeReviewSequenceSettings,
  reviewContactKeys,
  withinSendingHours,
  type EffectiveReviewSettings,
  type ReviewChannel,
  type ReviewChannelFacts,
  type ReviewContactFacts,
  type ReviewJourneyFacts,
  type ReviewNoStartReason,
  type ReviewSequenceRecord,
  type ReviewSequenceSettings,
  type ReviewStageNo,
  type ReviewStageSkipReason,
  type ReviewStopReason,
} from "../shared/review-sequence";
import { REVIEW_SEQUENCE_EMAIL_TYPES, buildReviewSequenceEmail, reviewStageSendKey } from "../shared/review-sequence-emails";
import { isWhatsAppStartRequest, isWhatsAppStopRequest } from "../shared/tap-wifi";
import { eventJourneyAllowsReviewRequest, journeyStatusOf, type TrackingJobRecord } from "../shared/tracking";
import { nowLondonTime, parseLondonLocalIso, todayLondonDate } from "../shared/uk-time";
import { postWhatsAppMessage, resolveWhatsAppProvider, type WhatsAppDeliveryFailure, type WhatsAppStatusUpdate } from "../shared/whatsapp-cloud";

export type ReviewSequenceEnv = EmailCentreEnv &
  WhatsAppTemplateEnv & {
    TRACKING_STORE?: KVNamespace;
    REVIEW_SEQUENCES?: DurableObjectNamespace;
    GOOGLE_REVIEW_URL?: string;
  };

export type ReviewSequenceDeps = {
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Email Centre dependencies (index.ts passes emailCentreDeps(env)). */
  emailDeps?: EmailCentreDeps;
};

const SITE = "https://www.myairporttaxini.co.uk";
/**
 * Banner for the WhatsApp reminder (logo, the Google mark, "Review us on Google"):
 * public/whatsapp/review-header.jpg. It is supplied with every send, so the picture Meta sees with
 * the template is only its sample. The template cannot be submitted until the file is online.
 */
export const REVIEW_REMINDER_HEADER_URL = `${SITE}/whatsapp/review-header.jpg`;
/** Email Centre recheck for a held review email (email-centre-wiring.ts). ref = "<sequence id>|<stage>". */
export const REVIEW_STAGE_RELEVANCE = "review_sequence_stage";
/** A journey whose sequence could not be started because storage failed. Tried again each hour for two days. */
export const REVIEW_START_RETRY_PREFIX = "review:sequence:start-retry:";
const START_RETRY_SECONDS = 2 * 86_400;
/** After the sequence is switched back off, what it left behind is still followed up for this long. */
const FOLLOW_UP_AFTER_SWITCH_OFF_MS = 60 * 86_400_000;

/**
 * Thrown by the Email Centre recheck to keep a review email held until a set time (the next
 * sending hour) instead of sending or dropping it.
 */
export class ReviewEmailHold extends Error {
  constructor(message: string, readonly holdUntil: string) {
    super(message);
  }
}
const RETRY_AFTER_MS = 30 * 60 * 1000;
const MAX_PER_RUN = 25;
/** How recently a review WhatsApp must have gone for a STOP reply to get the review confirmation. */
const STOP_REPLY_WINDOW_MS = 30 * 86_400_000;
const SHORT_REPLY_WINDOW_MS = 3 * 86_400_000;

const nowOf = (deps: ReviewSequenceDeps) => deps.now?.() ?? new Date();

function logError(event: string, error: unknown): void {
  console.error(JSON.stringify({ event, error: error instanceof Error ? error.message : String(error) }).slice(0, 400));
}

export async function reviewDo<T>(env: ReviewSequenceEnv, action: string, body: unknown = {}): Promise<T> {
  const ns = env.REVIEW_SEQUENCES;
  if (!ns) throw new Error("review_sequences_unbound");
  const res = await ns.get(ns.idFromName(REVIEW_SEQUENCES_NAME)).fetch(`https://review-sequences/${action}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`review sequences HTTP ${res.status}`);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function readReviewSequenceSettings(store: Pick<KVNamespace, "get"> | undefined): Promise<ReviewSequenceSettings> {
  if (!store) return defaultReviewSequenceSettings();
  const raw = await store.get(REVIEW_SEQUENCE_SETTINGS_KEY, "json").catch(() => null);
  return normalizeReviewSequenceSettings(raw);
}

/**
 * For anything that saves: a storage error is an error, never "no settings yet". (The forgiving read
 * above answers with the safe defaults, which a save would then write over the real settings.)
 */
export async function readReviewSequenceSettingsStrict(store: Pick<KVNamespace, "get">): Promise<ReviewSequenceSettings> {
  return normalizeReviewSequenceSettings(await store.get(REVIEW_SEQUENCE_SETTINGS_KEY, "json"));
}

export async function saveReviewSequenceSettings(store: Pick<KVNamespace, "put">, settings: ReviewSequenceSettings): Promise<void> {
  await store.put(REVIEW_SEQUENCE_SETTINGS_KEY, JSON.stringify(settings));
  settingsMemo = null;
}

/**
 * Settings for the webhook hooks only (WhatsApp delivery reports and replies arrive for every
 * message the business sends, not just review reminders). Remembered for a few minutes so those
 * hooks cost no storage read each time. Sending and starting always read the saved settings.
 */
let settingsMemo: { at: number; value: ReviewSequenceSettings } | null = null;
const SETTINGS_MEMO_MS = 5 * 60 * 1000;

async function reviewSettingsForHooks(env: ReviewSequenceEnv): Promise<ReviewSequenceSettings> {
  if (settingsMemo && Date.now() - settingsMemo.at < SETTINGS_MEMO_MS) return settingsMemo.value;
  // A storage error is an error here (each hook catches it): it is never remembered as "nothing saved".
  const value = env.TRACKING_STORE ? await readReviewSequenceSettingsStrict(env.TRACKING_STORE) : defaultReviewSequenceSettings();
  settingsMemo = { at: Date.now(), value };
  return value;
}

/** For checks that swap the stored settings underneath the Worker. */
export function forgetReviewSettingsMemo(): void {
  settingsMemo = null;
}

/** Sequence settings joined with the existing master switch, initial delay and review link. */
export async function effectiveReviewSettings(env: ReviewSequenceEnv, sequence?: ReviewSequenceSettings): Promise<EffectiveReviewSettings> {
  const seq = sequence ?? (await readReviewSequenceSettings(env.TRACKING_STORE));
  const post = env.TRACKING_STORE ? (await getBookingSettings(env.TRACKING_STORE, "mirror")).postJourneyRequests : defaultPostJourneyRequestSettings();
  return {
    ...seq,
    stages: { ...seq.stages, 1: { ...seq.stages[1], delayHours: post.delayHours } },
    masterEnabled: post.googleReviewRequestsEnabled,
    reviewUrl: resolveGoogleReviewUrl(post.googleReviewUrl) || resolveGoogleReviewUrl(env.GOOGLE_REVIEW_URL) || "",
  };
}

/**
 * The same, for anything that sends, starts or stops on the answer: a storage error is thrown, not
 * answered with the defaults (which say "switched off" and would end or skip a running sequence).
 */
async function effectiveReviewSettingsStrict(env: ReviewSequenceEnv): Promise<EffectiveReviewSettings> {
  return effectiveReviewSettings(env, await readReviewSequenceSettingsStrict(env.TRACKING_STORE!));
}

/**
 * The stop list can now have something in it to honour (the owner's do-not-send list, the
 * booking-form line or the sequence is being used): from here on today's sender asks the store
 * before it sends. Kept under its own key, which saving settings never rewrites. Never cleared.
 */
export async function markReviewStoreInUse(store: Pick<KVNamespace, "get" | "put">, nowIso: string): Promise<void> {
  if (await store.get(REVIEW_STORE_USED_KEY)) return;
  await store.put(REVIEW_STORE_USED_KEY, nowIso);
}

/**
 * Review automation was stopped, or switched off or on, from the Google reviews screen. Today's
 * sender never asks a journey completed before this moment. Its own key; only ever moves forward.
 */
export async function stampLegacyNotBefore(store: Pick<KVNamespace, "get" | "put">, nowIso: string): Promise<void> {
  const saved = await store.get(REVIEW_NOT_BEFORE_KEY);
  if (saved && saved >= nowIso) return;
  await store.put(REVIEW_NOT_BEFORE_KEY, nowIso);
}

/** True when the staged sequence (not today's single request) handles newly completed journeys. */
export async function reviewSequenceEngineOn(env: ReviewSequenceEnv): Promise<boolean> {
  // The saved switch decides, even in a Worker without the sequence store (the preview Worker shares
  // the live settings): a journey completed there is then left alone rather than given today's request.
  if (!env.TRACKING_STORE) return false;
  try {
    return (await readReviewSequenceSettings(env.TRACKING_STORE)).engine === "sequence";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Starting a sequence
// ---------------------------------------------------------------------------

export function reviewSequenceIdForJob(job: Pick<TrackingJobRecord, "golfJourney" | "eventJourney" | "paymentReference" | "token">): string {
  const master = job.golfJourney?.masterPaymentReference || job.eventJourney?.masterPaymentReference;
  return String(master || job.paymentReference || job.token || "").trim().replace(/\|/g, "_").slice(0, 160);
}

type PaidLike = Awaited<ReturnType<typeof getPaidBookingRecord>>;

function bookingCancelled(paid: PaidLike): boolean {
  return Boolean(paid) && (paid!.operationalStatus === "cancelled" || paid!.status === "cancelled" || Boolean(paid!.cancelledAt?.trim()));
}

function bookingFullyRefunded(paid: PaidLike): boolean {
  return Boolean(paid) && (paid!.status === "refunded" || paid!.status === "refunded_active" || paid!.paymentStatus === "fully_refunded");
}

const pickupMsOf = (job: TrackingJobRecord): number | null => (job.pickupAt ? parseLondonLocalIso(job.pickupAt)?.getTime() ?? null : null);

/**
 * Golf and event bookings: the last journey. Return bookings: the later of the two legs, or either
 * leg once the other is done or not going ahead. The later leg counts whatever the earlier one's
 * status says, so a leg that was never marked Completed cannot hold the request back for good.
 */
async function isFinalJourney(store: KVNamespace, job: TrackingJobRecord): Promise<boolean> {
  if (job.golfJourney && job.golfJourney.number !== job.golfJourney.of) return false;
  if (!eventJourneyAllowsReviewRequest(job)) return false;
  const pairedToken = job.pairedToken?.trim();
  if (!pairedToken) return true;
  const paired = await getTrackingJob(store, pairedToken);
  if (!paired || isTrackingJobCancelled(paired)) return true;
  if (journeyStatusOf(paired) === "completed") return true;
  const mine = pickupMsOf(job);
  const theirs = pickupMsOf(paired);
  if (mine !== null && theirs !== null && mine !== theirs) return mine > theirs;
  return job.journeyLeg === "return";
}

async function journeyFacts(store: KVNamespace, job: TrackingJobRecord, paid: PaidLike): Promise<ReviewJourneyFacts> {
  const completedMs = Date.parse(job.journeyCompletedAt ?? "");
  const pickup = job.pickupAt ? parseLondonLocalIso(job.pickupAt) : null;
  return {
    status: journeyStatusOf(job),
    completedAtMs: Number.isFinite(completedMs) ? completedMs : null,
    pickupAtMs: pickup ? pickup.getTime() : null,
    isFinalJourney: await isFinalJourney(store, job),
    cancelled: bookingCancelled(paid),
    // A refund recorded against this journey itself, or the whole booking refunded. A partial refund does not count.
    refunded: Boolean(job.refundedAt?.trim()) || bookingFullyRefunded(paid),
    unsuccessfulPickup: Boolean(job.unsuccessfulPickup) || journeyStatusOf(job) === "unsuccessful_pickup" || paid?.operationalStatus === "unsuccessful_pickup",
    testBooking: isPostJourneyTestBooking(job) || paid?.isRefundTest === true || paid?.isAmendmentTestFixture === true,
  };
}

async function customerUnsubscribed(store: KVNamespace, email: string, whatsapp: string): Promise<boolean> {
  if (email && (await isMarketingOptedOut(store, email))) return true;
  return Boolean(whatsapp) && (await whatsAppCustomerOptedOut(store, whatsapp));
}

/**
 * Called once a completed journey has been saved. Starts the booking's sequence when this was
 * its final journey and the customer qualifies. Never throws and never changes the response.
 */
export async function startReviewSequenceForJob(
  env: ReviewSequenceEnv,
  job: TrackingJobRecord,
  deps: ReviewSequenceDeps = {},
  /** The hourly second try: a storage error is not noted again, so the tries end after two days. */
  isRetry = false,
): Promise<{ started: boolean; reason?: ReviewNoStartReason | "error"; /** Not started yet: the hourly run tries again. */ retry?: boolean }> {
  try {
    const store = env.TRACKING_STORE;
    if (!store || !env.REVIEW_SEQUENCES) return { started: false, reason: "engine_legacy" };
    // Read strictly: this journey is already marked as the sequence's, so a storage error must end in
    // the retry below, never in "the sequence is off" (which would leave it with no request at all).
    const settings = await effectiveReviewSettingsStrict(env);
    if (settings.engine !== "sequence") return { started: false, reason: "engine_legacy" };
    const now = nowOf(deps);
    const payRef = job.golfJourney?.masterPaymentReference?.trim() || job.eventJourney?.masterPaymentReference?.trim() || job.paymentReference?.trim() || "";
    const paid = payRef ? await getPaidBookingRecord(store, payRef) : null;
    const journey = await journeyFacts(store, job, paid);
    const email = normalizeReviewEmail(job.customerEmail || paid?.customerEmail);
    const whatsapp = normalizeReviewPhone(job.customerMobile);
    const keys = await reviewContactKeys(email, whatsapp);
    const contact = keys.length ? await withPendingOptOut(env, keys, await reviewDo<ReviewContactFacts>(env, "contacts", { keys })) : emptyReviewContactFacts();
    const decision = decideReviewSequenceStart({
      settings,
      nowMs: now.getTime(),
      journey,
      contact,
      unsubscribed: await customerUnsubscribed(store, email, whatsapp),
      channels: { email, whatsapp, emailFailed: Boolean(contact.emailFailedAt), whatsappFailed: Boolean(contact.whatsappFailedAt), whatsappPermission: false, templateApproved: null, whatsappConfigured: null },
    });
    const id = reviewSequenceIdForJob(job);
    if (!id) return { started: false, reason: "no_contact" };
    // Today's single request already went (or was handed over) for this journey, before the
    // sequence was switched on: it is not asked a second time.
    if (job.reviewRequestSentAt?.trim() || job.reviewRequestClaimedAt?.trim()) {
      await reviewDo(env, "no-start", { id, reason: "already_requested" });
      return { started: false, reason: "already_requested" };
    }
    // Completed by mistake, reopened and completed again while the first sequence's email was still
    // held by the email service. Once that email is dropped the customer has never been asked, the
    // old sequence no longer stands in the way and the cooldown no longer applies (see the store's
    // forgetNeverAsked), so this start is tried again by the hourly run instead of being refused
    // for good. The store answers "cooldown", or "duplicate" when the cooldown is 0 days.
    const waitsForHeldEmail = async (reason: ReviewNoStartReason): Promise<{ started: false; reason: ReviewNoStartReason; retry: true } | null> => {
      const before = (await reviewDo<{ seq: ReviewSequenceRecord | null }>(env, "get", { id })).seq;
      const heldAfterReopen = before?.status === "ended" && before.endReason === "journey_reopened" && REVIEW_STAGE_NUMBERS.some((n) => before.stages[n].status === "claimed");
      if (!heldAfterReopen) return null;
      if (job.token && !isRetry) await store.put(`${REVIEW_START_RETRY_PREFIX}${job.token}`, "1", { expirationTtl: START_RETRY_SECONDS });
      return { started: false, reason, retry: true };
    };
    if (!decision.start) {
      if (decision.reason === "cooldown") {
        const waiting = await waitsForHeldEmail("cooldown");
        if (waiting) return waiting;
      }
      // Kept for the booking's history and the report. A booking still waiting for its final
      // journey is kept too: the entry is removed when that journey starts the sequence, and stays
      // if it never takes place.
      if (decision.reason !== "engine_legacy") await reviewDo(env, "no-start", { id, reason: decision.reason });
      return { started: false, reason: decision.reason };
    }
    const seq: ReviewSequenceRecord = {
      id,
      ...(paid?.customerReference?.trim() ? { ref: paid.customerReference.trim() } : payRef ? { ref: payRef } : {}),
      ...(payRef ? { payRef } : {}),
      tokens: [job.token, ...(job.pairedToken?.trim() ? [job.pairedToken.trim()] : [])],
      createdAt: now.toISOString(),
      completedAt: new Date(journey.completedAtMs!).toISOString(),
      firstName: reviewFirstName(job.customerName || paid?.customerName),
      ...(email ? { email } : {}),
      ...(whatsapp ? { mobile: whatsapp } : {}),
      contactKeys: keys,
      noticeShown: decision.noticeShown,
      stages: decision.stages,
      status: "active",
      events: [],
    };
    const started = await reviewDo<{ created: boolean; reason?: ReviewNoStartReason }>(env, "start", { seq, cooldownDays: settings.cooldownDays });
    if (!started.created) {
      const reason = started.reason ?? "duplicate";
      if (reason === "duplicate" || reason === "cooldown") {
        const waiting = await waitsForHeldEmail(reason);
        if (waiting) return waiting;
      }
      if (reason !== "duplicate") await reviewDo(env, "no-start", { id, reason });
      return { started: false, reason };
    }
    return { started: true };
  } catch (error) {
    logError("review_sequence_start_failed", error);
    // Storage failed. This journey already belongs to the sequence, so it is noted to be tried
    // again by the hourly run rather than left with no request and no record.
    if (job.token && !isRetry) await env.TRACKING_STORE?.put(`${REVIEW_START_RETRY_PREFIX}${job.token}`, "1", { expirationTtl: START_RETRY_SECONDS }).catch(() => undefined);
    return { started: false, reason: "error" };
  }
}

/** Hourly: journeys whose sequence could not be started because storage failed at the time. */
async function retryFailedReviewStarts(env: ReviewSequenceEnv, deps: ReviewSequenceDeps): Promise<number> {
  const store = env.TRACKING_STORE!;
  const listed = await store.list({ prefix: REVIEW_START_RETRY_PREFIX, limit: 25 });
  let started = 0;
  for (const { name } of listed.keys) {
    const job = await getTrackingJob(store, name.slice(REVIEW_START_RETRY_PREFIX.length));
    if (!job || journeyStatusOf(job) !== "completed") {
      await store.delete(name);
      continue;
    }
    const out = await startReviewSequenceForJob(env, job, deps, true);
    // Started, or refused for a real reason (which is now recorded). A storage error, or a start
    // still waiting for a held email to be settled, keeps the note until it expires (two days).
    if (out.reason !== "error" && !out.retry) await store.delete(name);
    if (out.started) started += 1;
  }
  return started;
}

/** Journey reopened, or the owner cancels from the booking. Never throws. */
export async function stopReviewSequence(
  env: ReviewSequenceEnv,
  target: { id?: string; journeyToken?: string },
  reason: ReviewStopReason,
  note?: string,
): Promise<boolean> {
  if (!env.REVIEW_SEQUENCES) return false;
  try {
    const out = await reviewDo<{ stopped: boolean }>(env, "stop", { ...target, reason, ...(note ? { note } : {}) });
    return out.stopped;
  } catch (error) {
    logError("review_sequence_stop_failed", error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// WhatsApp reminder (sent only once Meta has approved the template)
// ---------------------------------------------------------------------------

/**
 * Exactly what is submitted to Meta. Kept OUT of whatsAppTemplateDefinitions, so the existing
 * template-submission route cannot submit it: only the owner's own action below can.
 */
export function reviewReminderTemplateDefinition(): { name: string; category: "MARKETING"; language: string; components: Array<Record<string, unknown>> } {
  return {
    name: REVIEW_REMINDER_TEMPLATE,
    category: "MARKETING",
    language: WHATSAPP_TEMPLATE_LANGUAGE,
    components: [
      { type: "HEADER", format: "IMAGE", example: { header_handle: [REVIEW_REMINDER_HEADER_URL] } },
      { type: "BODY", text: REVIEW_REMINDER_BODY, example: { body_text: [["Sarah"]] } },
      { type: "BUTTONS", buttons: [{ type: "URL", text: REVIEW_REMINDER_BUTTON, url: `${SITE}${REVIEW_PAGE_PATH}?t={{1}}`, example: [`${SITE}${REVIEW_PAGE_PATH}?t=abc123`] }] },
    ],
  };
}

export function reviewReminderChatText(firstName: string): string {
  return `${REVIEW_REMINDER_BODY.replace("{{1}}", () => firstName)}\n\n[Button: ${REVIEW_REMINDER_BUTTON}]`;
}

/**
 * Owner-only (Colin approved sending it to Meta, 19 Dec 2026): submit mat_review_reminder, and
 * nothing else, to Meta for review. Submitting costs nothing and sends no message to anyone.
 * Never resubmits: if WhatsApp already has the template, its status is returned. Refuses while the
 * banner picture is not on the website, because Meta reviews (and later shows) that picture.
 */
export async function submitReviewReminderTemplate(env: ReviewSequenceEnv, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; status: string; detail: string }> {
  const provider = resolveWhatsAppProvider(env);
  if (!provider) return { ok: false, status: "whatsapp_not_configured", detail: "The business WhatsApp is not connected. Nothing was sent to Meta." };
  const before = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) as Record<string, string> | null;
  if (before === null) return { ok: false, status: "unknown", detail: "Could not read the template list from WhatsApp. Nothing was sent to Meta." };
  const held = before[REVIEW_REMINDER_TEMPLATE];
  // The same wording would be rejected again: it has to be changed first, which is not a dashboard action.
  if (held === "rejected") return { ok: false, status: held, detail: "Meta rejected this reminder. Its wording has to change before it can be sent again, so nothing was sent." };
  if (held) return { ok: true, status: held, detail: "Already with Meta. Nothing was sent again." };
  let bannerOnline = false;
  try {
    const picture = await fetchImpl(REVIEW_REMINDER_HEADER_URL, { method: "GET" });
    bannerOnline = picture.ok && (picture.headers.get("Content-Type") ?? "").toLowerCase().startsWith("image/");
  } catch {
    bannerOnline = false;
  }
  if (!bannerOnline) return { ok: false, status: "not_submitted", detail: "The banner picture is not on the website yet. Nothing was sent to Meta." };
  const result = await submitTemplateDefinition(env, provider, reviewReminderTemplateDefinition() as unknown as Parameters<typeof submitTemplateDefinition>[2], fetchImpl);
  const after = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) as Record<string, string> | null;
  // The provider's own words can be long: keep the first part, and never a phone number.
  const detail = result.ok ? "Sent to Meta for approval." : `Meta did not accept it. ${result.detail.replace(/\+?\d[\d\s]{8,}/g, "[number]").slice(0, 300)}`;
  return { ok: result.ok, status: after?.[REVIEW_REMINDER_TEMPLATE] ?? (result.ok ? "pending" : "not_submitted"), detail };
}

export async function reviewReminderTemplateStatus(env: ReviewSequenceEnv, fetchImpl?: typeof fetch): Promise<string> {
  if (!resolveWhatsAppProvider(env)) return "whatsapp_not_configured";
  const statuses = (await getTemplateStatuses(env, { fetchImpl })) as Record<string, string> | null;
  return statuses?.[REVIEW_REMINDER_TEMPLATE] ?? "not_submitted";
}

async function whatsAppChannelState(env: ReviewSequenceEnv, deps: ReviewSequenceDeps): Promise<{ configured: boolean; approved: boolean }> {
  const configured = Boolean(resolveWhatsAppProvider(env));
  if (!configured || env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() === "false") return { configured, approved: false };
  return { configured, approved: (await reviewReminderTemplateStatus(env, deps.fetchImpl)) === "approved" };
}

export type WhatsAppFailureKind = "retry" | "undeliverable" | "opted_out" | "this_message" | "unknown";

/** What a WhatsApp error means for the customer and for this stage. */
export function classifyWhatsAppFailure(error: string | undefined, code?: number): WhatsAppFailureKind {
  const text = String(error ?? "");
  const found = code ?? Number(text.match(/\(code (\d+)/)?.[1] ?? NaN);
  // The customer chose, in WhatsApp itself, to stop marketing messages from this business.
  if (found === 131050) return "opted_out";
  // Not on WhatsApp, blocked the number, or cannot receive this kind of message.
  if (found === 131026 || found === 131021 || found === 131030) return "undeliverable";
  if (/HTTP (429|5\d\d)/.test(text) || [130429, 131000, 131016, 131048, 131056, 133004, 80007].includes(found)) return "retry";
  // No answer at all (the connection dropped): WhatsApp may or may not have taken it. Never sent
  // again automatically, the same rule the existing WhatsApp sender follows.
  if (!Number.isFinite(found) && !/HTTP \d/.test(text)) return "unknown";
  // Anything else (template paused or rejected, Meta's per-person marketing limit) affects only this message.
  return "this_message";
}

// ---------------------------------------------------------------------------
// Sending due stages
// ---------------------------------------------------------------------------

export type ReviewRunResult = { checked: number; sent: number; deferred: number; skipped: number; stopped: number; failed: number };

type StageFacts = {
  booking: { cancelled: boolean; refunded: boolean; completed: boolean };
  contact: ReviewContactFacts;
  unsubscribed: boolean;
  channels: ReviewChannelFacts;
};

async function stageFacts(env: ReviewSequenceEnv, seq: ReviewSequenceRecord, stage: ReviewStageNo, deps: ReviewSequenceDeps, as?: ReviewChannel): Promise<StageFacts> {
  const store = env.TRACKING_STORE!;
  const job = seq.tokens[0] ? await getTrackingJob(store, seq.tokens[0]) : null;
  const paid = seq.payRef ? await getPaidBookingRecord(store, seq.payRef) : null;
  const contact = seq.contactKeys.length
    ? await withPendingOptOut(env, seq.contactKeys, await reviewDo<ReviewContactFacts>(env, "contacts", { keys: seq.contactKeys }))
    : emptyReviewContactFacts();
  const email = normalizeReviewEmail(seq.email);
  const whatsapp = normalizeReviewPhone(seq.mobile);
  // The template is only looked up for a stage that wants WhatsApp.
  const wa = (as ?? seq.stages[stage].channel) === "whatsapp" ? await whatsAppChannelState(env, deps) : null;
  return {
    booking: {
      cancelled: bookingCancelled(paid) || Boolean(job?.unsuccessfulPickup),
      refunded: Boolean(job?.refundedAt?.trim()) || bookingFullyRefunded(paid),
      // The journey record expires after 45 days. Without it, the paid booking decides.
      completed: job ? journeyStatusOf(job) === "completed" : true,
    },
    contact,
    unsubscribed: await customerUnsubscribed(store, email, whatsapp),
    channels: {
      email,
      whatsapp,
      emailFailed: Boolean(contact.emailFailedAt),
      whatsappFailed: Boolean(contact.whatsappFailedAt),
      whatsappPermission: seq.noticeShown,
      templateApproved: wa ? wa.approved : null,
      whatsappConfigured: wa ? wa.configured : null,
    },
  };
}

async function sendStageEmail(
  env: ReviewSequenceEnv,
  settings: EffectiveReviewSettings,
  seq: ReviewSequenceRecord,
  stage: ReviewStageNo,
  deps: ReviewSequenceDeps,
  fallbackReason?: ReviewStageSkipReason,
): Promise<ReviewStageOutcome> {
  const st = seq.stages[stage];
  const to = normalizeReviewEmail(seq.email);
  const type = REVIEW_SEQUENCE_EMAIL_TYPES[stage];
  const sendKey = reviewStageSendKey(seq.id, stage, seq.createdAt);
  const extra = fallbackReason ? { fallbackReason } : {};
  if (!to) return { kind: "skipped", reason: "no_email" };
  if (!st.token) return { kind: "failed", error: "No link token for this stage" };
  if (!routeToEmailCentre(env, type, { to, isTest: seq.isTest === true })) {
    // Email Centre off, or this type not switched on yet: try again later, never another sender.
    return { kind: "retry", error: "Email Centre is off for this email type", nextAt: new Date(nowOf(deps).getTime() + RETRY_AFTER_MS).toISOString() };
  }
  const dueMs = Date.parse(st.dueAt);
  const result = await sendCentralEmail(env, deps.emailDeps ?? {}, {
    sendKey,
    type,
    to,
    ...(seq.ref ? { ref: seq.ref } : {}),
    isTest: seq.isTest === true,
    email: buildReviewSequenceEmail({ stage, wording: settings.wording.email[stage], customerName: seq.firstName, token: st.token }),
    // No hidden copy to the business: the booking history and the Email Centre show every send.
    ownerCopy: false,
    ...(Number.isFinite(dueMs) ? { notAfter: new Date(dueMs + REVIEW_OVERDUE_MS).toISOString() } : {}),
    relevance: { kind: REVIEW_STAGE_RELEVANCE, ref: `${seq.id}|${stage}` },
  });
  if (result.status === "accepted" || result.status === "delivered" || result.status === "delivery_delayed") {
    return { kind: "sent", via: "email", sendKey, delivery: result.status === "delivered" ? "delivered" : "accepted", ...extra };
  }
  if (result.status === "skipped") return { kind: "skipped", reason: result.error === "email_centre_off" ? "email_centre_off" : "overdue" };
  if (result.status === "failed" || result.status === "bounced" || result.status === "complained") {
    if (result.status !== "failed") await reviewDo(env, "contact-event", { keys: seq.contactKeys.filter((k) => k.startsWith("e:")), kind: "email_failed" } satisfies ContactEventInput).catch(() => undefined);
    if (result.status === "complained") await reviewDo(env, "contact-event", { keys: seq.contactKeys, kind: "opted_out", source: "spam_complaint" } satisfies ContactEventInput).catch(() => undefined);
    return { kind: "failed", error: `Email Centre: ${result.error || result.status}` };
  }
  // queued / sending / uncertain / needs_review: handed over, outcome not known yet. Never sent twice.
  return { kind: "unknown", via: "email", sendKey, error: `Email Centre: ${result.status}`, ...extra };
}

async function sendStageWhatsApp(
  env: ReviewSequenceEnv,
  settings: EffectiveReviewSettings,
  seq: ReviewSequenceRecord,
  stage: ReviewStageNo,
  deps: ReviewSequenceDeps,
): Promise<ReviewStageOutcome> {
  const st = seq.stages[stage];
  const to = normalizeReviewPhone(seq.mobile);
  if (!to || !st.token) return { kind: "skipped", reason: "no_mobile" };
  const payload = buildTemplatePayload(REVIEW_REMINDER_TEMPLATE as never, [seq.firstName], st.token, REVIEW_REMINDER_HEADER_URL);
  const sent = await postWhatsAppMessage(env, to, payload, deps.fetchImpl ?? fetch);
  if (sent.sent) {
    await appendWhatsAppChat(env.TRACKING_STORE, to, { from: "assistant", text: reviewReminderChatText(seq.firstName) }).catch(() => undefined);
    return { kind: "sent", via: "whatsapp", ...(sent.messageId ? { messageId: sent.messageId } : {}) };
  }
  const kind = classifyWhatsAppFailure(sent.error);
  if (kind === "unknown") return { kind: "unknown", via: "whatsapp", error: sent.error ?? "No answer from WhatsApp" };
  if (kind === "retry") return { kind: "retry", error: sent.error ?? "WhatsApp send failed", nextAt: new Date(nowOf(deps).getTime() + RETRY_AFTER_MS).toISOString() };
  if (kind === "opted_out") {
    await reviewDo(env, "contact-event", { keys: seq.contactKeys, kind: "opted_out", source: "whatsapp_stop" } satisfies ContactEventInput).catch(() => undefined);
    return { kind: "failed", error: "Customer has stopped marketing messages in WhatsApp" };
  }
  if (kind === "undeliverable") {
    await reviewDo(env, "contact-event", { keys: seq.contactKeys.filter((k) => k.startsWith("p:")), kind: "whatsapp_failed" } satisfies ContactEventInput).catch(() => undefined);
  }
  // WhatsApp cannot take this message: the stage goes by email instead, where permitted.
  const canEmail = settings.whatsappEmailFallback && Boolean(normalizeReviewEmail(seq.email)) && !(await reviewDo<ReviewContactFacts>(env, "contacts", { keys: seq.contactKeys })).emailFailedAt;
  if (canEmail) return sendStageEmail(env, settings, seq, stage, deps, "whatsapp_failed");
  return { kind: "failed", error: sent.error ?? "WhatsApp send failed" };
}

/**
 * Just before a reminder leaves: has an earlier email of this sequence bounced, or been marked as
 * spam, since it was delivered? That news reaches the Email Centre first, so it is read here at
 * the last moment and recorded (a spam complaint opts the customer out and ends the sequence).
 * A lookup that fails is thrown: the reminder then waits and is checked again, never sent unchecked.
 */
async function recordLateEmailNews(env: ReviewSequenceEnv, seq: ReviewSequenceRecord, stage: ReviewStageNo): Promise<boolean> {
  let found = false;
  for (const n of REVIEW_STAGE_NUMBERS) {
    if (n >= stage) break;
    const st = seq.stages[n];
    if (st.status !== "sent" || (st.sentVia ?? st.channel) !== "email" || !st.sendKey) continue;
    if (st.delivery === "bounced" || st.delivery === "complained") continue;
    const status = await centralEmailStatus(env, st.sendKey);
    if (status !== "bounced" && status !== "complained") continue;
    await reviewDo(env, "delivery", { id: seq.id, stage: n, status } satisfies DeliveryInput);
    found = true;
  }
  return found;
}

/** A last check said the whole sequence must stop. */
async function applyStageStop(env: ReviewSequenceEnv, seq: ReviewSequenceRecord, reason: ReviewStopReason, facts: StageFacts): Promise<void> {
  if (reason === "opted_out" && facts.unsubscribed && !facts.contact.optedOutAt) {
    // Unsubscribed from marketing email, or sent STOP on WhatsApp, since the sequence started.
    await reviewDo(env, "contact-event", { keys: seq.contactKeys, kind: "opted_out", source: "marketing_unsubscribe" } satisfies ContactEventInput);
  } else {
    await reviewDo(env, "stop", { id: seq.id, reason });
  }
}

async function processOne(env: ReviewSequenceEnv, settings: EffectiveReviewSettings, item: ReviewDueItem, deps: ReviewSequenceDeps): Promise<keyof Omit<ReviewRunResult, "checked">> {
  const { stage } = item;
  let seq = item.seq;
  const now = nowOf(deps);
  if (stage > 1 && (await recordLateEmailNews(env, seq, stage))) {
    // The news is recorded. Carry on only if the sequence is still running, with what is now known.
    const fresh = (await reviewDo<{ seq: ReviewSequenceRecord | null }>(env, "get", { id: seq.id })).seq;
    if (!fresh || fresh.status !== "active" || fresh.stages[stage].status !== "scheduled") return "stopped";
    seq = fresh;
  }
  const facts = await stageFacts(env, seq, stage, deps);
  const decision = decideReviewStageSend({
    settings,
    nowMs: now.getTime(),
    stage: seq.stages[stage],
    firstRequestSent: stage === 1 || seq.stages[1].status === "sent",
    ...facts,
  });
  if (decision.action === "stop") {
    await applyStageStop(env, seq, decision.reason, facts);
    return "stopped";
  }
  if (decision.action === "defer") {
    await reviewDo(env, "defer", { id: seq.id, stage, until: new Date(decision.untilMs).toISOString() });
    return "deferred";
  }
  // Claim before anything leaves: an overlapping run gets "not ok" and sends nothing.
  const claimed = await reviewDo<{ ok: boolean; seq?: ReviewSequenceRecord }>(env, "claim", { id: seq.id, stage });
  if (!claimed.ok || !claimed.seq) return "skipped";
  if (decision.action === "skip") {
    await reviewDo(env, "result", { id: seq.id, stage, outcome: { kind: "skipped", reason: decision.reason } satisfies ReviewStageOutcome });
    return "skipped";
  }
  let outcome: ReviewStageOutcome;
  try {
    outcome =
      decision.via === "email"
        ? await sendStageEmail(env, settings, claimed.seq, stage, deps, decision.fallbackReason)
        : await sendStageWhatsApp(env, settings, claimed.seq, stage, deps);
  } catch (error) {
    // Something broke mid-send: the outcome is unknown, so it stays claimed and is never repeated.
    outcome = { kind: "unknown", via: decision.via, error: error instanceof Error ? error.message : String(error) };
  }
  // A temporary problem is retried only while the stage is still inside its 24 hours.
  if (outcome.kind === "retry" && Date.parse(outcome.nextAt) - Date.parse(claimed.seq.stages[stage].plannedAt) > REVIEW_OVERDUE_MS + 14 * 3_600_000) {
    outcome = { kind: "failed", error: outcome.error };
  }
  await reviewDo(env, "result", { id: seq.id, stage, outcome });
  return outcome.kind === "sent" ? "sent" : outcome.kind === "retry" ? "deferred" : outcome.kind === "skipped" ? "skipped" : "failed";
}

/**
 * Existing 5-minute cron. With the default "legacy" engine this is one settings read and nothing
 * else. Outside the sending hours nothing can be sent, so the Durable Object is not even asked.
 */
export async function processDueReviewStages(env: ReviewSequenceEnv, now: Date, deps: ReviewSequenceDeps = {}): Promise<ReviewRunResult> {
  const result: ReviewRunResult = { checked: 0, sent: 0, deferred: 0, skipped: 0, stopped: 0, failed: 0 };
  if (!env.TRACKING_STORE || !env.REVIEW_SEQUENCES) return result;
  const sequence = await readReviewSequenceSettings(env.TRACKING_STORE);
  if (sequence.engine !== "sequence") return result;
  const settings = await effectiveReviewSettings(env, sequence);
  const withNow: ReviewSequenceDeps = { ...deps, now: deps.now ?? (() => now) };
  if (!settings.masterEnabled) {
    // The master switch on the existing Post-journey card went off: cancel what is waiting, for good.
    const swept = await reviewDo<{ sequences: number }>(env, "stop-all", { reason: "automation_off" });
    result.stopped = swept.sequences;
    return result;
  }
  if (!withinSendingHours(now.getTime(), settings.sendFrom, settings.sendUntil)) return result;
  const { items } = await reviewDo<{ items: ReviewDueItem[] }>(env, "due", { limit: MAX_PER_RUN });
  for (const item of items) {
    result.checked += 1;
    try {
      result[await processOne(env, settings, item, withNow)] += 1;
    } catch (error) {
      result.failed += 1;
      logError("review_sequence_stage_failed", error);
    }
  }
  return result;
}

/**
 * Existing hourly cron: look up emails handed to the Email Centre whose outcome was not known,
 * record delivery news, and give up on anything unconfirmed after two days.
 */
export async function refreshReviewSequenceStatuses(env: ReviewSequenceEnv, deps: ReviewSequenceDeps = {}): Promise<{ checked: number; updated: number }> {
  const out = { checked: 0, updated: 0 };
  if (!env.TRACKING_STORE || !env.REVIEW_SEQUENCES) return out;
  let sequenceOn = false;
  try {
    const saved = await readReviewSequenceSettings(env.TRACKING_STORE);
    const nowMs = nowOf(deps).getTime();
    // Switched back to today's request: what the sequence handed over is still followed up for a
    // while, so no record is left "outcome unknown" with the customer's details in it.
    const recentlyOn = Boolean(saved.engineSince) && nowMs - Date.parse(saved.engineSince!) < FOLLOW_UP_AFTER_SWITCH_OFF_MS;
    if (saved.engine !== "sequence" && !recentlyOn) return out;
    sequenceOn = saved.engine === "sequence";
    // Sequences that were only waiting for WhatsApp's delivery news, and have waited long enough.
    await reviewDo(env, "settle-waiting");
    const { items } = await reviewDo<{ items: ReviewDueItem[] }>(env, "claimed");
    for (const { seq, stage } of items) {
      out.checked += 1;
      const st = seq.stages[stage];
      const stale = st.status === "claimed" && nowMs - Date.parse(st.claimedAt ?? "") > 2 * 86_400_000;
      const status = st.sendKey ? await centralEmailStatus(env, st.sendKey).catch(() => null) : null;
      if (st.status === "claimed") {
        let outcome: ReviewStageOutcome | null = null;
        if (status === "accepted" || status === "delivered" || status === "delivery_delayed") {
          outcome = { kind: "sent", via: "email", ...(st.sendKey ? { sendKey: st.sendKey } : {}), delivery: status === "delivered" ? "delivered" : "accepted", ...(st.fallbackReason ? { fallbackReason: st.fallbackReason } : {}) };
        } else if (status === "skipped") outcome = { kind: "skipped", reason: st.skipReason ?? "overdue" };
        else if (status === "bounced" || status === "complained") {
          // It did go, and has since bounced or been marked as spam: recorded as sent, then the news
          // is applied (a complaint opts the customer out), exactly as for an email recorded earlier.
          outcome = { kind: "sent", via: "email", ...(st.sendKey ? { sendKey: st.sendKey } : {}), delivery: "accepted", ...(st.fallbackReason ? { fallbackReason: st.fallbackReason } : {}) };
        } else if (status === "failed") outcome = { kind: "failed", error: `Email Centre: ${status}` };
        else if (stale) outcome = { kind: "failed", error: "Outcome not confirmed" };
        if (!outcome) continue;
        await reviewDo(env, "result", { id: seq.id, stage, outcome });
        if (status === "bounced" || status === "complained") await reviewDo(env, "delivery", { id: seq.id, stage, status } satisfies DeliveryInput);
        out.updated += 1;
      } else if ((status === "delivered" || status === "bounced" || status === "complained") && status !== st.delivery) {
        // Includes news that comes after "delivered": a spam complaint or a late bounce.
        await reviewDo(env, "delivery", { id: seq.id, stage, status } satisfies DeliveryInput);
        out.updated += 1;
      }
    }
  } catch (error) {
    logError("review_sequence_refresh_failed", error);
  }
  // After the held emails above have been settled: a start that was waiting for one can now go.
  // On its own, so a failure in the follow-up above never holds a start back.
  if (sequenceOn) {
    try {
      await retryFailedReviewStarts(env, deps);
    } catch (error) {
      logError("review_sequence_start_retry_failed", error);
    }
  }
  return out;
}

/**
 * Once a day (existing hourly cron, in the 05:00 hour UK time):
 *  - housekeeping, whenever the owner has ever saved or used anything here (the do-not-send list
 *    counts): old sequences, tokens and customer matches are deleted on time, whichever sender is
 *    in use;
 *  - Google's own review count for the Results screen, while the sequence is on. It reads the
 *    figure the website badge already fetched: no extra call to Google.
 */
export async function runReviewDailyTasks(env: ReviewSequenceEnv, now: Date): Promise<{ purged: boolean; counted: boolean }> {
  const done = { purged: false, counted: false };
  if (!env.TRACKING_STORE || !env.REVIEW_SEQUENCES || !nowLondonTime(now).startsWith("05:")) return done;
  let saved: ReviewSequenceSettings;
  let storeUsed = false;
  try {
    saved = await readReviewSequenceSettings(env.TRACKING_STORE);
    // The do-not-send list or the booking-form line has been used, though nothing was ever saved.
    storeUsed = Boolean(await env.TRACKING_STORE.get(REVIEW_STORE_USED_KEY));
  } catch {
    return done;
  }
  // Never used: nothing is stored, so nothing is asked.
  if (saved.engine !== "sequence" && !saved.engineSince && !saved.updatedAt && !storeUsed) return done;
  try {
    await reviewDo(env, "purge", { cooldownDays: saved.cooldownDays });
    done.purged = true;
  } catch (error) {
    logError("review_sequence_purge_failed", error);
  }
  if (saved.engine !== "sequence") return done;
  try {
    const summary = await getGoogleReviewSummary(env.TRACKING_STORE);
    const fresh = summary && now.getTime() - Date.parse(summary.updatedAt) < 36 * 3_600_000;
    // A day Google could not be read has no figure. It is never saved as zero.
    if (summary && fresh) {
      await reviewDo(env, "google-count", { date: todayLondonDate(now), count: summary.count, rating: summary.rating });
      done.counted = true;
    }
  } catch (error) {
    logError("review_sequence_google_count_failed", error);
  }
  return done;
}

/**
 * Email Centre recheck. A review email the Email Centre could not send at once (rate limit, daily
 * allowance, no answer) is sent later by the Email Centre itself, so it gets the same last check
 * here that every stage gets before it leaves:
 *  - anything that would stop the sequence stops it, and the email is not sent;
 *  - a stage that would now be skipped (switched off, too late, address bounced) is not sent;
 *  - outside the sending hours it stays held until they start (ReviewEmailHold).
 */
export async function reviewStageStillCurrent(env: ReviewSequenceEnv, ref: string, deps: ReviewSequenceDeps = {}): Promise<{ ok: boolean; reason?: string }> {
  const cut = ref.lastIndexOf("|");
  const id = ref.slice(0, cut);
  const stage = Number(ref.slice(cut + 1)) as ReviewStageNo;
  let { seq } = await reviewDo<{ seq: ReviewSequenceRecord | null }>(env, "get", { id });
  if (seq && seq.status === "active" && stage > 1 && seq.stages[stage]?.status === "claimed" && (await recordLateEmailNews(env, seq, stage))) {
    seq = (await reviewDo<{ seq: ReviewSequenceRecord | null }>(env, "get", { id })).seq;
  }
  const st = seq?.stages[stage];
  if (!seq || !st) return { ok: false, reason: "sequence not found" };
  if (st.status !== "claimed") return { ok: false, reason: `stage is ${st.status}` };
  if (seq.status === "ended") return { ok: false, reason: `sequence stopped (${seq.endReason ?? "ended"})` };
  // Read strictly: a storage error keeps the email held and checked again, instead of reading as
  // "automation switched off" and ending the sequence.
  const settings = await effectiveReviewSettingsStrict(env);
  // Judged as the email it is, whatever channel the stage was planned for (an email sent instead of WhatsApp).
  const facts = await stageFacts(env, seq, stage, deps, "email");
  const decision = decideReviewStageSend({
    settings,
    nowMs: nowOf(deps).getTime(),
    stage: { ...st, channel: "email" },
    firstRequestSent: stage === 1 || seq.stages[1].status === "sent",
    ...facts,
  });
  if (decision.action === "send") return { ok: true };
  if (decision.action === "defer") {
    throw new ReviewEmailHold(decision.why === "outside_hours" ? "outside the review sending hours" : "too soon after this customer's last review message", new Date(decision.untilMs).toISOString());
  }
  if (decision.action === "stop") {
    await applyStageStop(env, seq, decision.reason, facts);
    return { ok: false, reason: `sequence stopped (${decision.reason})` };
  }
  // Kept with the stage, so its history says why it was not sent once the Email Centre has let it go.
  await reviewDo(env, "held-skip", { id, stage, reason: decision.reason }).catch(() => undefined);
  return { ok: false, reason: REVIEW_SKIP_LABELS[decision.reason] };
}

// ---------------------------------------------------------------------------
// WhatsApp webhook hooks
// ---------------------------------------------------------------------------

/** Delivery report for a message we sent. Unknown message ids are ignored (they are not review reminders). */
export async function recordReviewWhatsAppStatus(
  env: ReviewSequenceEnv,
  update: WhatsAppStatusUpdate,
  failure: WhatsAppDeliveryFailure | undefined,
  deps: ReviewSequenceDeps = {},
): Promise<void> {
  if (!env.REVIEW_SEQUENCES || !env.TRACKING_STORE || update.status === "sent") return;
  try {
    if ((await reviewSettingsForHooks(env)).engine !== "sequence") return;
    if (update.status !== "failed") {
      await reviewDo(env, "delivery", { messageId: update.id, status: update.status } satisfies DeliveryInput);
      return;
    }
    const kind = classifyWhatsAppFailure(failure?.error, failure?.code);
    if (kind === "opted_out") {
      const known = await reviewDo<{ ok: boolean }>(env, "delivery", { messageId: update.id, status: "failed", permanent: false, ...(failure?.error ? { error: failure.error } : {}) } satisfies DeliveryInput);
      const keys = await reviewContactKeys("", update.to);
      // Honoured whichever message it was about. Counted as a review opt-out only for a review reminder.
      await reviewDo(env, "contact-event", { keys, kind: "opted_out", source: "whatsapp_stop", count: known.ok } satisfies ContactEventInput);
      return;
    }
    const settings = await effectiveReviewSettingsStrict(env);
    const nowMs = nowOf(deps).getTime();
    const inHours = withinSendingHours(nowMs, settings.sendFrom, settings.sendUntil);
    // WhatsApp could not deliver it: that stage goes by email instead, where permitted. Inside the
    // sending hours it is sent now; outside them it waits for the next start, like any other stage.
    const done = await reviewDo<{ ok: boolean; fallback?: ReviewDueItem }>(env, "delivery", {
      messageId: update.id,
      status: "failed",
      permanent: kind === "undeliverable",
      fallbackToEmail: settings.whatsappEmailFallback && settings.masterEnabled,
      ...(inHours ? {} : { deferEmailTo: new Date(nextSendTime(nowMs, settings.sendFrom, settings.sendUntil)).toISOString() }),
      holdIfUnknown: true,
      ...(failure?.error ? { error: failure.error } : {}),
    } satisfies DeliveryInput);
    if (!done.ok || !done.fallback) return;
    const { seq, stage } = done.fallback;
    const unsubscribed = await customerUnsubscribed(env.TRACKING_STORE, normalizeReviewEmail(seq.email), "");
    let outcome: ReviewStageOutcome;
    try {
      outcome = !settings.stages[stage].enabled
        ? { kind: "failed", error: "WhatsApp could not deliver; this stage has since been switched off" }
        : unsubscribed
          ? { kind: "failed", error: "WhatsApp could not deliver; email not permitted" }
          : await sendStageEmail(env, settings, seq, stage, deps, "whatsapp_failed");
    } catch (error) {
      outcome = { kind: "unknown", via: "email", error: error instanceof Error ? error.message : String(error), fallbackReason: "whatsapp_failed" };
    }
    if (outcome.kind === "retry") outcome = { kind: "failed", error: outcome.error };
    await reviewDo(env, "result", { id: seq.id, stage, outcome });
  } catch (error) {
    logError("review_sequence_whatsapp_status_failed", error);
  }
}

/**
 * A customer's WhatsApp reply. STOP ends every review reminder for them; a clear "done" marks them
 * as having left a review. Returns true only when this sent the STOP confirmation itself, so the
 * assistant does not answer the same message a second time.
 */
export async function handleReviewWhatsAppReply(
  env: ReviewSequenceEnv,
  phone: string,
  text: string | null | undefined,
  /** canReply false: the message is too old to answer (a replayed delivery). It is still recorded. */
  deps: ReviewSequenceDeps & { canReply?: boolean } = {},
): Promise<boolean> {
  const stop = isWhatsAppStopRequest(text);
  const start = !stop && isWhatsAppStartRequest(text);
  const reviewed = stop || start ? null : reviewedReplyKind(text);
  if ((!stop && !start && !reviewed) || !env.REVIEW_SEQUENCES || !env.TRACKING_STORE) return false;
  try {
    const settings = await reviewSettingsForHooks(env);
    if (settings.engine !== "sequence" && !settings.engineSince) return false; // never used: nothing to stop
    const keys = await reviewContactKeys("", phone);
    if (!keys.length) return false;
    if (start) {
      // START after STOP: the customer asked for messages again. Only an opt-out that came from a
      // WhatsApp STOP is lifted; a stop link, "No thanks" when booking or a spam complaint stays.
      await reviewDo(env, "contact-event", { keys, kind: "opted_in", onlySource: "whatsapp_stop" } satisfies ContactEventInput);
      return false;
    }
    const facts = await reviewDo<ReviewContactFacts>(env, "contacts", { keys });
    const lastMs = facts.lastMessageAt ? Date.parse(facts.lastMessageAt) : NaN;
    const recent = Number.isFinite(lastMs) && nowOf(deps).getTime() - lastMs < STOP_REPLY_WINDOW_MS;
    const lastWaMs = facts.lastWhatsAppAt ? Date.parse(facts.lastWhatsAppAt) : NaN;
    // A review reminder went to this number on WhatsApp in the last month.
    const answersWhatsApp = Number.isFinite(lastWaMs) && nowOf(deps).getTime() - lastWaMs < STOP_REPLY_WINDOW_MS;
    if (stop) {
      // STOP is honoured for every customer. It is only counted as a review opt-out, and only
      // answered here, when it follows a review reminder on WhatsApp.
      await reviewDo(env, "contact-event", { keys, kind: "opted_out", source: "whatsapp_stop", count: answersWhatsApp } satisfies ContactEventInput);
      if (!answersWhatsApp || facts.optedOutAt || deps.canReply === false) return false;
      const sent = await postWhatsAppMessage(env, phone, { type: "text", text: { body: REVIEW_STOP_CONFIRMATION } }, deps.fetchImpl ?? fetch);
      if (!sent.sent) return false;
      await appendWhatsAppChat(env.TRACKING_STORE, phone, { from: "assistant", text: REVIEW_STOP_CONFIRMATION }).catch(() => undefined);
      return true;
    }
    // Naming a review counts for a month after any review message. A bare "done" only counts when
    // it answers a WhatsApp reminder sent in the last three days.
    const answersReminder = Number.isFinite(lastWaMs) && nowOf(deps).getTime() - lastWaMs < SHORT_REPLY_WINDOW_MS;
    if (reviewed === "explicit" ? recent : answersReminder) await reviewDo(env, "contact-event", { keys, kind: "reviewed" } satisfies ContactEventInput);
    return false;
  } catch (error) {
    logError("review_sequence_whatsapp_reply_failed", error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Customer stop list for the existing single-request sender
// ---------------------------------------------------------------------------

/** What today's single-request sender needs to know before it sends anything. */
export type LegacyReviewGuards = {
  /** The stop list has something in it to honour (the line, the sequence or the do-not-send list has been used). */
  storeInUse: boolean;
  /** Journeys completed before this are never asked (review automation was stopped from the Google reviews screen). */
  notBeforeMs: number | null;
};

/**
 * Read fresh, once per run. Throws on a storage error, so the hourly run sends nothing that hour
 * and tries again the next. (Answering "nothing saved" instead would let it ask a customer on the
 * do-not-send list, or a journey whose request was cancelled by a stop.)
 */
export async function legacyReviewGuards(env: ReviewSequenceEnv): Promise<LegacyReviewGuards> {
  const store = env.TRACKING_STORE;
  if (!store) return { storeInUse: false, notBeforeMs: null };
  const [saved, storeUsed, stopped] = await Promise.all([readReviewSequenceSettingsStrict(store), store.get(REVIEW_STORE_USED_KEY), store.get(REVIEW_NOT_BEFORE_KEY)]);
  const notBefore = stopped ? Date.parse(stopped) : NaN;
  return {
    // The line or the sequence being on counts too, whatever the mark says.
    storeInUse: Boolean(storeUsed) || saved.bookingNotice.enabled || Boolean(saved.engineSince),
    notBeforeMs: Number.isFinite(notBefore) ? notBefore : null,
  };
}

/** A booking-form record the Durable Object could not take at the time, waiting to be retried. */
export const REVIEW_NOTICE_RETRY_PREFIX = "review:notice-retry:";
const NOTICE_RETRY_SECONDS = 14 * 24 * 60 * 60;

/**
 * A customer's "No thanks" that is not yet in the review store: one key per email address / mobile
 * number (one-way keys only), with NO expiry. While any exists, every review send path treats the
 * customer as opted out. Removed only after the opt-out is safely recorded in the store.
 */
export const REVIEW_OPTOUT_PENDING_PREFIX = "review:optout-pending:";

/** True while an opt-out for any of these keys is waiting to be recorded. Throws on a storage error (callers then send nothing). */
export async function reviewOptOutPending(env: Pick<ReviewSequenceEnv, "TRACKING_STORE">, keys: string[]): Promise<boolean> {
  if (!env.TRACKING_STORE || !keys.length) return false;
  const found = await Promise.all(keys.map((key) => env.TRACKING_STORE!.get(`${REVIEW_OPTOUT_PENDING_PREFIX}${key}`)));
  return found.some(Boolean);
}

/** The store's facts, with a still-pending opt-out counted as opted out. */
async function withPendingOptOut(env: ReviewSequenceEnv, keys: string[], facts: ReviewContactFacts): Promise<ReviewContactFacts> {
  if (facts.optedOutAt || !(await reviewOptOutPending(env, keys))) return facts;
  return { ...facts, optedOutAt: new Date().toISOString() };
}

/** What the booking form's review line showed the customer, sent inside the booking itself. */
export type BookingReviewNotice = "shown" | "no_thanks";

export function parseBookingReviewNotice(value: unknown): BookingReviewNotice | undefined {
  return value === "shown" || value === "no_thanks" ? value : undefined;
}

/**
 * Records the review line's choice that arrived WITH a booking (paid checkout or booking request),
 * so a customer's "No thanks" does not depend on the page's separate background save. Never throws
 * and never holds up the booking. A "No thanks" is first written as a pending opt-out (no expiry)
 * that every send path honours; it is cleared only once recorded in the store, and the hourly run
 * retries it for as long as it takes. A "shown" record that fails is simply retried for 14 days.
 * A "No thanks" covers the email address and mobile number together: no channel, no reminder.
 */
export async function recordBookingReviewNotice(
  env: ReviewSequenceEnv & { REVIEW_NOTICE_SITE_LIVE?: string },
  input: { email?: string; mobile?: string; notice?: unknown },
  nowIso = new Date().toISOString(),
): Promise<"recorded" | "queued" | "skipped" | "lost"> {
  const notice = parseBookingReviewNotice(input.notice);
  if (!notice || env.REVIEW_NOTICE_SITE_LIVE?.trim() !== "1" || !env.REVIEW_SEQUENCES || !env.TRACKING_STORE) return "skipped";
  let keys: string[];
  try {
    keys = await reviewContactKeys(input.email, input.mobile);
  } catch (error) {
    logError("review_notice_keys_failed", error);
    return "skipped";
  }
  if (!keys.length) return "skipped";
  const event: ContactEventInput = notice === "no_thanks" ? { keys, kind: "opted_out", source: "booking_form" } : { keys, kind: "notice" };
  let pendingWritten = false;
  if (notice === "no_thanks") {
    // FIRST, before anything that can fail: a pending marker per key, with no expiry. Every review
    // send path counts it as an opt-out, so no request goes while the real record is outstanding.
    try {
      await Promise.all(keys.map((key) => env.TRACKING_STORE!.put(`${REVIEW_OPTOUT_PENDING_PREFIX}${key}`, JSON.stringify(event))));
      pendingWritten = true;
    } catch (error) {
      logError("review_optout_pending_failed", error);
    }
  }
  try {
    // Today's sender then asks the stop list for this customer, whatever the switches say later.
    if (notice === "no_thanks") await markReviewStoreInUse(env.TRACKING_STORE, nowIso);
    await reviewDo(env, "contact-event", event);
    if (pendingWritten) await Promise.all(keys.map((key) => env.TRACKING_STORE!.delete(`${REVIEW_OPTOUT_PENDING_PREFIX}${key}`))).catch(() => undefined);
    return "recorded";
  } catch (error) {
    if (notice === "no_thanks") {
      logError("review_notice_record_failed", error);
      if (pendingWritten) return "queued";
      console.error("REVIEW OPT-OUT NOT SAVED: a booking-form \"No thanks\" could not be recorded or marked pending");
      return "lost";
    }
    logError("review_notice_record_failed", error);
    try {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
      // Only the one-way keys are kept, never the address or number.
      await env.TRACKING_STORE.put(`${REVIEW_NOTICE_RETRY_PREFIX}${id}`, JSON.stringify(event), { expirationTtl: NOTICE_RETRY_SECONDS });
      return "queued";
    } catch (queueError) {
      console.error("REVIEW NOTICE NOT SAVED: a booking-form review choice could not be recorded or queued", queueError);
      return "lost";
    }
  }
}

/** Hourly: records booking-form choices that were queued because the store could not take them. */
export async function retryQueuedBookingReviewNotices(env: ReviewSequenceEnv): Promise<{ recorded: number; waiting: number }> {
  const out = { recorded: 0, waiting: 0 };
  if (!env.TRACKING_STORE || !env.REVIEW_SEQUENCES) return out;
  // Pending opt-outs first. They never expire: retried every hour until recorded.
  try {
    const { keys } = await env.TRACKING_STORE.list({ prefix: REVIEW_OPTOUT_PENDING_PREFIX, limit: 100 });
    for (const { name } of keys) {
      const raw = await env.TRACKING_STORE.get(name);
      if (!raw) continue;
      try {
        const event = JSON.parse(raw) as ContactEventInput;
        await markReviewStoreInUse(env.TRACKING_STORE, new Date().toISOString());
        await reviewDo(env, "contact-event", event);
        await Promise.all([name, ...event.keys.map((key) => `${REVIEW_OPTOUT_PENDING_PREFIX}${key}`)].map((k) => env.TRACKING_STORE!.delete(k)));
        out.recorded += 1;
      } catch (error) {
        logError("review_optout_retry_failed", error);
        out.waiting += 1;
      }
    }
  } catch (error) {
    logError("review_optout_retry_list_failed", error);
  }
  try {
    const { keys } = await env.TRACKING_STORE.list({ prefix: REVIEW_NOTICE_RETRY_PREFIX, limit: 100 });
    for (const { name } of keys) {
      const raw = await env.TRACKING_STORE.get(name);
      if (!raw) continue;
      try {
        const event = JSON.parse(raw) as ContactEventInput;
        if (event.kind === "opted_out") await markReviewStoreInUse(env.TRACKING_STORE, new Date().toISOString());
        await reviewDo(env, "contact-event", event);
        await env.TRACKING_STORE.delete(name);
        out.recorded += 1;
      } catch (error) {
        logError("review_notice_retry_failed", error);
        out.waiting += 1;
      }
    }
  } catch (error) {
    logError("review_notice_retry_list_failed", error);
  }
  return out;
}

/**
 * Has this customer said no to review requests (the booking-form line, a stop link, STOP, or the
 * owner's do-not-send list), or said they have already left a review? Used by today's sender too.
 * Asks the store nothing until the line, the sequence or the do-not-send list has ever been used.
 * Throws when the answer cannot be read: the caller then sends nothing rather than guess.
 */
export async function reviewRequestsBlockedForCustomer(
  env: ReviewSequenceEnv,
  email: string | undefined,
  mobile: string | undefined,
  guards?: LegacyReviewGuards,
): Promise<boolean> {
  const keys = await reviewContactKeys(email, mobile);
  if (!keys.length) return false;
  // A "No thanks" still waiting to be recorded blocks first, whatever else is known.
  if (await reviewOptOutPending(env, keys)) return true;
  const known = guards ?? (await legacyReviewGuards(env));
  if (!known.storeInUse) return false;
  const facts = await reviewDo<ReviewContactFacts>(env, "contacts", { keys });
  return Boolean(facts.optedOutAt || facts.suppressedAt || facts.reviewedAt);
}

/**
 * The owner sent a review request by hand from the booking (today's sender). Noted against the
 * customer so the cooldown counts it, and in the booking's sequence history when it has one.
 * Costs nothing until the sequence, the booking-form line or the do-not-send list has ever been used. Never throws.
 */
export async function noteManualReviewRequest(
  env: ReviewSequenceEnv,
  job: Pick<TrackingJobRecord, "token" | "customerEmail" | "customerMobile">,
  email?: string,
  /** What the same request already read before sending, so it is not read twice. */
  guards?: LegacyReviewGuards,
): Promise<void> {
  if (!env.REVIEW_SEQUENCES || !env.TRACKING_STORE) return;
  try {
    if (!(guards ?? (await legacyReviewGuards(env))).storeInUse) return;
    const keys = await reviewContactKeys(email || job.customerEmail, job.customerMobile);
    if (keys.length) await reviewDo(env, "contact-event", { keys, kind: "messaged" } satisfies ContactEventInput);
    await reviewDo(env, "note", { journeyToken: job.token, text: "Review email sent by you from the booking" });
  } catch (error) {
    logError("review_sequence_manual_note_failed", error);
  }
}

export { REVIEW_STAGE_NUMBERS };
