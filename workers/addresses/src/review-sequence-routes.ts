/**
 * Google review sequence — HTTP routes (owner brief, 19 Dec 2026).
 *
 * Public (no key; a random token is the only identifier, and unknown tokens reveal nothing):
 *   GET  /review/config   is the booking-form line switched on, and its wording
 *   POST /review/hit      a tap on a tracked link, "I've already left a review" or "Stop review reminders"
 *   POST /review/notice   the customer was shown the booking-form line (and whether they said no thanks)
 *
 * Owner (owner key):
 *   GET  /owner/review-sequence                   settings, template and Email Centre state
 *   POST /owner/review-sequence/settings          save (validated; wording check enforced here; refused if the
 *                                                 settings changed somewhere else since the screen loaded them)
 *   POST /owner/review-sequence/master            review automation on or off, at once (off cancels what is waiting)
 *   POST /owner/review-sequence/engine            switch between today's single request and the sequence
 *   POST /owner/review-sequence/emergency-stop    cancel everything waiting and switch review automation off
 *   POST /owner/review-sequence/cancel-pending    cancel everything waiting, automation stays on
 *   POST /owner/review-sequence/restore-defaults  timings, channels, hours, cooldown, fallback, wording
 *   GET  /owner/review-sequence/report            figures for a period
 *   GET  /owner/review-sequence/pending           what is waiting to be sent
 *   GET  /owner/review-sequence/recent            the newest sequences, with their history
 *   GET  /owner/review-sequence/booking           one booking's review history
 *   POST /owner/review-sequence/booking/cancel    stop one booking's remaining messages (reason required)
 *   POST /owner/review-sequence/booking/reviewed  the customer told the owner they left a review (and its undo)
 *   GET|POST /owner/review-sequence/suppressions  customers never sent a review message
 *   POST /owner/review-sequence/opt-out/undo      a customer who opted out asks to be included again
 *   POST /owner/review-sequence/preview-email     the real template with the given wording (nothing is sent)
 *   POST /owner/review-sequence/test-email        to the business mailbox only, marked TEST
 *   POST /owner/review-sequence/test-whatsapp     to the owner's own mobile only, approved template only
 *   POST /owner/review-sequence/submit-template   send the reminder template to Meta for approval (once)
 *
 * Only submit-template can send a WhatsApp template to Meta, only the reminder, and only when the
 * owner confirms it (approved by Colin, 19 Dec 2026).
 */
import { getBookingSettings, updatePostJourneyRequestSettings } from "./booking-settings-store";
import { ownerAuthorized } from "./driver-auth";
import { emailCentreEnabled, routeToEmailCentre, sendCentralEmail, type EmailCentreDeps } from "./email-centre";
import type { ContactEventInput, HitResult, ReportData } from "./review-sequence-do";
import {
  REVIEW_REMINDER_HEADER_URL,
  effectiveReviewSettings,
  markReviewStoreInUse,
  readReviewSequenceSettings,
  readReviewSequenceSettingsStrict,
  reviewDo,
  reviewReminderTemplateDefinition,
  reviewReminderTemplateStatus,
  saveReviewSequenceSettings,
  stampLegacyNotBefore,
  submitReviewReminderTemplate,
  type ReviewSequenceEnv,
} from "./review-sequence";
import { buildTemplatePayload, whatsAppRecipient } from "./whatsapp-templates";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import { corsHeaders } from "../shared/google-places";
import {
  REVIEW_LIMITS,
  REVIEW_NOTICE_OPT_OUT_LABEL,
  REVIEW_NOTICE_TEXT,
  REVIEW_NO_START_LABELS,
  REVIEW_REMINDER_BODY,
  REVIEW_REMINDER_BUTTON,
  REVIEW_REMINDER_TEMPLATE,
  REVIEW_STAGE_LABELS,
  REVIEW_STAGE_NUMBERS,
  REVIEW_STOP_LABELS,
  classifyReviewLinkHit,
  defaultReviewSequenceSettings,
  normalizeReviewEmail,
  normalizeReviewPhone,
  parseReviewSequenceSettingsInput,
  reviewContactKeys,
  reviewEmailWordingProblems,
  reviewInitialWhatsAppProblem,
  summariseReviewSequences,
  type ReviewEmailWording,
  type EffectiveReviewSettings,
  type ReviewNoStartReason,
  type ReviewSequenceRecord,
  type ReviewSequenceSettings,
  type ReviewStageNo,
} from "../shared/review-sequence";
import { REVIEW_SEQUENCE_EMAIL_TYPES, REVIEW_TEST_TOKEN, buildReviewSequenceEmail } from "../shared/review-sequence-emails";
import { parseLondonLocalDateTime, todayLondonDate } from "../shared/uk-time";
import { postWhatsAppMessage } from "../shared/whatsapp-cloud";

type RouteEnv = ReviewSequenceEnv & {
  OWNER_APPROVAL_WHATSAPP?: string;
  /**
   * "1" only once the website itself shows the booking-form line (the site is built with
   * NEXT_PUBLIC_REVIEW_NOTICE=1, which needs the owner's approval of the line and its privacy
   * paragraph). Until then the line cannot be switched on here, whatever the dashboard sends.
   */
  REVIEW_NOTICE_SITE_LIVE?: string;
};

/** The website shows the booking-form line, so it can be switched on and its records are accepted. */
export function reviewNoticeOnWebsite(env: RouteEnv): boolean {
  return env.REVIEW_NOTICE_SITE_LIVE?.trim() === "1";
}

/**
 * What a settings screen was looking at when it was opened. A save carries it back, and is refused
 * if anything here has changed since (another phone, the Post-journey card, an emergency stop).
 */
export function reviewSettingsVersion(settings: EffectiveReviewSettings): string {
  return [settings.updatedAt ?? "new", settings.engine, settings.masterEnabled ? "on" : "off", settings.stages[1].delayHours, settings.reviewUrl].join("|");
}
export type ReviewRouteDeps = { now?: () => Date; fetchImpl?: typeof fetch; emailDeps?: EmailCentreDeps };

const PUBLIC_PATHS = new Set(["/review/config", "/review/hit", "/review/notice"]);
const OWNER_PREFIX = "/owner/review-sequence";
/** Reasons the owner picks from when cancelling a booking's messages (kept with the stop). */
export const REVIEW_OWNER_CANCEL_REASONS = ["Customer asked", "Sent by mistake", "Wrong contact details", "Complaint being handled", "Other"] as const;

function stripApi(pathname: string): string {
  return pathname.startsWith("/api/") ? pathname.slice(4) : pathname;
}

export function isReviewSequencePath(pathname: string): boolean {
  const path = stripApi(pathname);
  return PUBLIC_PATHS.has(path) || path === OWNER_PREFIX || path.startsWith(`${OWNER_PREFIX}/`);
}

function json(body: unknown, status: number, origin: string | null, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin), ...extra },
  });
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const text = await request.text();
    if (text.length > 20_000) return {};
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const nowOf = (deps: ReviewRouteDeps) => deps.now?.() ?? new Date();

/** The visitor's address as a short one-way hash, used only to count booking-form records per visitor. */
async function visitorKey(request: Request): Promise<string> {
  const address = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`review-notice:${address}`));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleReviewSequenceRequest(request: Request, env: RouteEnv, origin: string | null, deps: ReviewRouteDeps = {}): Promise<Response | null> {
  const path = stripApi(new URL(request.url).pathname);
  if (!isReviewSequencePath(path)) return null;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  try {
    if (PUBLIC_PATHS.has(path)) return await handlePublic(request, env, origin, path, deps);
    if (!ownerAuthorized(request, env)) return json({ error: "Unauthorized" }, 401, origin);
    return await handleOwner(request, env, origin, path.slice(OWNER_PREFIX.length) || "/", deps);
  } catch (error) {
    console.error(JSON.stringify({ event: "review_sequence_route_failed", path, error: error instanceof Error ? error.message : String(error) }).slice(0, 400));
    return json({ error: "Something went wrong. Nothing was changed." }, 500, origin);
  }
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

async function handlePublic(request: Request, env: RouteEnv, origin: string | null, path: string, deps: ReviewRouteDeps): Promise<Response> {
  if (path === "/review/config") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, origin);
    const settings = await readReviewSequenceSettings(env.TRACKING_STORE);
    const on = reviewNoticeOnWebsite(env) && settings.bookingNotice.enabled && Boolean(env.REVIEW_SEQUENCES);
    // Cacheable for a few minutes: the same answer for everyone, and it saves Worker requests.
    return json({ notice: on, text: REVIEW_NOTICE_TEXT, optOutLabel: REVIEW_NOTICE_OPT_OUT_LABEL }, 200, origin, { "Cache-Control": "public, max-age=300" });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  const body = await readBody(request);

  if (path === "/review/notice") {
    if (!reviewNoticeOnWebsite(env) || !env.REVIEW_SEQUENCES || !env.TRACKING_STORE) return json({ ok: true, recorded: false }, 200, origin);
    // The page only sends this after showing the line. If the switch cannot be read just now the
    // record is still kept: a "No thanks" must not be lost to a storage error.
    const settings = await readReviewSequenceSettingsStrict(env.TRACKING_STORE).catch(() => null);
    if (settings && !settings.bookingNotice.enabled) return json({ ok: true, recorded: false }, 200, origin);
    const keys = await reviewContactKeys(String(body.email ?? ""), String(body.mobile ?? ""));
    if (!keys.length) return json({ ok: true, recorded: false }, 200, origin);
    // One real customer makes one of these per booking, so a flood from one address is ignored.
    const from = await visitorKey(request);
    const event: ContactEventInput = body.noThanks === true ? { keys, kind: "opted_out", source: "booking_form", from } : { keys, kind: "notice", from };
    const out = await reviewDo<{ limited?: boolean }>(env, "contact-event", event);
    return json({ ok: true, recorded: out.limited !== true }, 200, origin);
  }

  // /review/hit
  const token = String(body.t ?? "").trim().slice(0, 80);
  const action = body.a === "reviewed" || body.a === "stop" ? body.a : "click";
  const settings = await effectiveReviewSettings(env);
  // The only place a tracked link can lead: the saved Google review link. Never a value from the request.
  const url = settings.reviewUrl;
  // Never switched on: no token has ever been issued, so the store is not asked.
  const everUsed = settings.engine === "sequence" || Boolean(settings.engineSince);
  if (!token || token === REVIEW_TEST_TOKEN || !env.REVIEW_SEQUENCES || !everUsed || !/^[A-Za-z0-9_-]{24}$/.test(token)) {
    // Test sends and unknown visitors: the page still works, nothing is recorded.
    return json(action === "click" ? { ok: true, url } : { ok: token === REVIEW_TEST_TOKEN }, 200, origin);
  }
  if (action !== "click") {
    const result = await reviewDo<HitResult>(env, "hit", { token, kind: action });
    return json({ ok: result.known }, 200, origin);
  }
  const peek = await reviewDo<HitResult>(env, "hit", { token, kind: "peek" });
  if (!peek.known) return json({ ok: true, url }, 200, origin);
  const verdict = classifyReviewLinkHit({
    via: peek.via,
    sentAtMs: peek.sentAt ? Date.parse(peek.sentAt) : null,
    nowMs: nowOf(deps).getTime(),
    userAgent: request.headers.get("User-Agent"),
    network: (request as unknown as { cf?: { asOrganization?: string } }).cf?.asOrganization ?? null,
  });
  await reviewDo<HitResult>(env, "hit", { token, kind: "click", ...(verdict === "human" ? {} : { why: verdict }) });
  return json({ ok: true, url }, 200, origin);
}

// ---------------------------------------------------------------------------
// Owner
// ---------------------------------------------------------------------------

function emailTypesLive(env: RouteEnv): Record<ReviewStageNo, boolean> {
  const live = (n: ReviewStageNo) => routeToEmailCentre(env, REVIEW_SEQUENCE_EMAIL_TYPES[n], { to: "", isTest: false });
  return { 1: live(1), 2: live(2), 3: live(3) };
}

async function overview(env: RouteEnv, deps: ReviewRouteDeps) {
  const settings = await effectiveReviewSettings(env);
  const available = Boolean(env.REVIEW_SEQUENCES && env.TRACKING_STORE);
  const pending = available ? await reviewDo<{ total: number }>(env, "pending", { limit: 1 }).catch(() => ({ total: 0 })) : { total: 0 };
  const suppressed = available ? await reviewDo<{ items: unknown[] }>(env, "suppressions").catch(() => ({ items: [] })) : { items: [] };
  const { masterEnabled, reviewUrl, ...sequence } = settings;
  return {
    ok: true,
    /** False when the sequence store is not bound in this Worker (preview): everything stays on today's sender. */
    available,
    settings: sequence,
    masterEnabled,
    reviewUrl,
    /** Sent back with a save, which is refused if the settings changed somewhere else in between. */
    version: reviewSettingsVersion(settings),
    /** The website shows the booking-form line. Until it does, the line cannot be switched on and reminders reach no one. */
    bookingNoticeOnWebsite: reviewNoticeOnWebsite(env),
    whatsappTemplatesEnabled: env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() !== "false",
    testWhatsAppReady: Boolean(whatsAppRecipient(env.OWNER_APPROVAL_WHATSAPP)),
    limits: REVIEW_LIMITS,
    stageLabels: REVIEW_STAGE_LABELS,
    cancelReasons: REVIEW_OWNER_CANCEL_REASONS,
    whatsapp: {
      template: REVIEW_REMINDER_TEMPLATE,
      status: await reviewReminderTemplateStatus(env, deps.fetchImpl).catch(() => "unknown"),
      body: REVIEW_REMINDER_BODY,
      button: REVIEW_REMINDER_BUTTON,
      bannerUrl: REVIEW_REMINDER_HEADER_URL,
    },
    // "live" = this stage's email has had go-live approval (it is on the Email Centre's approved list).
    // Until then the sequence cannot be switched on and that reminder's switch cannot be turned on.
    emailCentre: { on: emailCentreEnabled(env), live: emailTypesLive(env) },
    pending: pending.total,
    suppressed: suppressed.items.length,
  };
}

function ownerView(seq: ReviewSequenceRecord) {
  return {
    id: seq.id,
    ref: seq.ref ?? null,
    firstName: seq.firstName,
    status: seq.status,
    createdAt: seq.createdAt,
    completedAt: seq.completedAt,
    noticeShown: seq.noticeShown,
    endedAt: seq.endedAt ?? null,
    endReason: seq.endReason ?? null,
    endReasonLabel: seq.endReason ? REVIEW_STOP_LABELS[seq.endReason] : null,
    endNote: seq.endNote ?? null,
    // A click, never a review.
    click: seq.click ?? null,
    suspectedAutomatedHits: seq.suspectedHits?.length ?? 0,
    stages: REVIEW_STAGE_NUMBERS.map((n) => {
      const st = seq.stages[n];
      return {
        stage: n,
        label: REVIEW_STAGE_LABELS[n],
        channel: st.channel,
        sentVia: st.sentVia ?? null,
        fallbackReason: st.fallbackReason ?? null,
        status: st.status,
        skipReason: st.skipReason ?? null,
        plannedAt: st.plannedAt,
        dueAt: st.dueAt,
        heldForSendingHours: st.status === "scheduled" && st.dueAt !== st.plannedAt,
        sentAt: st.sentAt ?? null,
        delivery: st.delivery ?? null,
        deliveredAt: st.deliveredAt ?? null,
        readAt: st.readAt ?? null,
        failedAt: st.failedAt ?? null,
        error: st.error ?? null,
        byOwner: st.byOwner === true,
      };
    }),
    events: seq.events,
  };
}

async function findSequence(env: RouteEnv, source: URLSearchParams | Record<string, unknown>) {
  const get = (k: string) => String((source instanceof URLSearchParams ? source.get(k) : source[k]) ?? "").trim();
  const id = get("paymentReference").replace(/\|/g, "_").slice(0, 160);
  const token = get("token");
  let found = id ? await reviewDo<{ seq: ReviewSequenceRecord | null; noStart: { at: string; reason: ReviewNoStartReason } | null }>(env, "get", { id }) : { seq: null, noStart: null };
  if (!found.seq && token) {
    const byToken = await reviewDo<{ seq: ReviewSequenceRecord | null; noStart: { at: string; reason: ReviewNoStartReason } | null }>(env, "get", { journeyToken: token });
    found = { seq: byToken.seq, noStart: found.noStart };
  }
  return found;
}

function periodFrom(url: URL, now: Date): { fromMs: number; toMs: number } | null {
  const from = url.searchParams.get("from")?.trim() ?? "";
  const to = url.searchParams.get("to")?.trim() ?? "";
  if (from || to) {
    // Whole UK calendar days, both ends included.
    const start = parseLondonLocalDateTime(from, "00:00");
    const endDay = parseLondonLocalDateTime(to || todayLondonDate(now), "00:00");
    if (!start || !endDay) return null;
    const end = parseLondonLocalDateTime(new Date(endDay.getTime() + 36 * 3_600_000).toISOString().slice(0, 10), "00:00");
    if (!end || end.getTime() <= start.getTime() || end.getTime() - start.getTime() > 400 * 86_400_000) return null;
    return { fromMs: start.getTime(), toMs: end.getTime() };
  }
  const days = Number(url.searchParams.get("days") ?? "30");
  if (![7, 30, 90].includes(days)) return null;
  return { fromMs: now.getTime() - days * 86_400_000, toMs: now.getTime() };
}

const NO_STORE = "This is the preview server. Review settings can be looked at here, but they are only changed, and anything only sent, on the live system. Nothing was changed or sent.";
const STALE_SETTINGS = "These settings were changed somewhere else after this screen was opened, so nothing was saved. The screen now shows them as they are: make your change again.";

async function saveSettings(env: RouteEnv, body: Record<string, unknown>, now: Date): Promise<{ status: number; body: Record<string, unknown> }> {
  const store = env.TRACKING_STORE;
  // A Worker without the sequence store (the preview site) shares the live settings: it can show
  // them, never change them.
  if (!store || !env.REVIEW_SEQUENCES) return { status: 503, body: { error: NO_STORE } };
  // A storage error here must stop the save: the forgiving read would answer with the defaults and
  // the save would then write them over the real settings (switching the sequence off).
  const previous = await readReviewSequenceSettingsStrict(store);
  const before = await effectiveReviewSettings(env, previous);
  if (typeof body.version !== "string" || body.version !== reviewSettingsVersion(before)) return { status: 409, body: { ok: false, error: STALE_SETTINGS, stale: true } };
  const parsed = parseReviewSequenceSettingsInput(body.settings, previous, now.toISOString());
  if (!parsed.ok) return { status: 400, body: { error: parsed.errors[0], errors: parsed.errors } };
  // A reminder can only be switched on once its email has had go-live approval (the Email Centre's
  // list of approved customer emails, which only changes with the owner's recorded approval).
  const live = emailTypesLive(env);
  for (const n of [2, 3] as const) {
    if (parsed.settings.stages[n].enabled && !previous.stages[n].enabled && !live[n]) {
      return { status: 409, body: { error: `${REVIEW_STAGE_LABELS[n]}: not approved for go-live yet, so it cannot be switched on. Nothing was changed.` } };
    }
  }
  // The booking-form line can only be switched on once the website itself shows it.
  if (parsed.settings.bookingNotice.enabled && !previous.bookingNotice.enabled && !reviewNoticeOnWebsite(env)) {
    return { status: 409, body: { error: "The booking-form line is not on the website yet, so it cannot be switched on. Nothing was changed." } };
  }
  // The initial request by WhatsApp, with no email fallback, while nobody can have been shown the
  // booking-form line: every completed journey would get nothing.
  const initialProblem = reviewInitialWhatsAppProblem(parsed.settings, parsed.settings.bookingNotice.enabled && reviewNoticeOnWebsite(env));
  if (initialProblem) return { status: 400, body: { error: `${initialProblem} Nothing was changed.` } };
  const current = (await getBookingSettings(store, "latest")).postJourneyRequests;
  const delayHours = parsed.settings.stages[1].delayHours;
  const reviewUrl = typeof body.reviewUrl === "string" ? body.reviewUrl : undefined;
  // The initial delay and the review link stay where they have always been saved, and are only
  // written when this save really changes them. The master switch has its own action.
  if (delayHours !== current.delayHours || (reviewUrl !== undefined && reviewUrl.trim() !== (current.googleReviewUrl ?? "").trim())) {
    try {
      await updatePostJourneyRequestSettings(store, {
        tipRequestsEnabled: current.tipRequestsEnabled,
        googleReviewRequestsEnabled: current.googleReviewRequestsEnabled,
        delayHours,
        googleReviewUrl: reviewUrl ?? current.googleReviewUrl,
      });
    } catch (error) {
      return { status: 400, body: { error: error instanceof Error ? error.message : "Could not save the review settings." } };
    }
  }
  // From the first time the booking-form line is on, a customer can have said "No thanks": today's
  // sender asks the stop list from then on, for good (also after the line is switched off again).
  // Saved first, and under its own key, so there is never a "No thanks" the sender does not look for.
  if (parsed.settings.bookingNotice.enabled && !previous.bookingNotice.enabled) await markReviewStoreInUse(store, now.toISOString());
  await saveReviewSequenceSettings(store, parsed.settings);
  const cancelled: Record<string, number> = {};
  if (env.REVIEW_SEQUENCES) {
    // Switching a stage off cancels its waiting messages, for good.
    for (const n of REVIEW_STAGE_NUMBERS) {
      if (previous.stages[n].enabled && !parsed.settings.stages[n].enabled) {
        cancelled[`stage${n}`] = (await reviewDo<{ messages: number }>(env, "stop-all", { reason: "automation_off", stage: n })).messages;
      }
    }
  }
  return { status: 200, body: { ok: true, cancelled } };
}

async function handleOwner(request: Request, env: RouteEnv, origin: string | null, sub: string, deps: ReviewRouteDeps): Promise<Response> {
  const url = new URL(request.url);
  const now = nowOf(deps);
  const store = env.TRACKING_STORE;
  const isGet = request.method === "GET";
  const isPost = request.method === "POST";
  const needStore = () => json({ error: NO_STORE }, 503, origin);

  if (sub === "/") {
    if (!isGet) return json({ error: "Method not allowed" }, 405, origin);
    return json(await overview(env, deps), 200, origin);
  }
  if (isGet && sub === "/report") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    const period = periodFrom(url, now);
    if (!period) return json({ error: "Choose 7, 30 or 90 days, or a start and end date." }, 400, origin);
    const data = await reviewDo<ReportData>(env, "report", { from: new Date(period.fromMs).toISOString(), to: new Date(period.toMs).toISOString() });
    const settings = await readReviewSequenceSettings(store);
    const report = summariseReviewSequences(data.sequences, data.noStarts, data.optOuts, { ...period, costGbp: settings.whatsappCostGbp });
    const { latest, atStart } = data.google;
    return json(
      {
        ok: true,
        report,
        // Google's own count. Kept apart from the figures above: it is never matched to a click or a customer.
        // "change" needs two different days: one figure on its own says nothing about movement.
        google: { latest, atStart, change: latest && atStart && latest.date !== atStart.date ? latest.count - atStart.count : null },
      },
      200,
      origin,
    );
  }
  if (isGet && sub === "/pending") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    return json({ ok: true, ...(await reviewDo<Record<string, unknown>>(env, "pending", { limit: 100 })) }, 200, origin);
  }
  if (isGet && sub === "/recent") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    const { items } = await reviewDo<{ items: ReviewSequenceRecord[] }>(env, "recent", { limit: 40 });
    return json({ ok: true, items: items.map(ownerView) }, 200, origin);
  }
  if (isGet && sub === "/booking") {
    const saved = await readReviewSequenceSettings(store);
    const engine = saved.engine;
    // Never switched on: there is no history to look up, so the store is not asked.
    if (!env.REVIEW_SEQUENCES || (engine === "legacy" && !saved.engineSince)) return json({ ok: true, engine, sequence: null, noStart: null }, 200, origin);
    const found = await findSequence(env, url.searchParams);
    return json(
      {
        ok: true,
        engine,
        sequence: found.seq ? ownerView(found.seq) : null,
        noStart: found.noStart ? { ...found.noStart, label: REVIEW_NO_START_LABELS[found.noStart.reason] } : null,
      },
      200,
      origin,
    );
  }
  if (sub === "/suppressions" && isGet) {
    if (!env.REVIEW_SEQUENCES) return needStore();
    return json({ ok: true, ...(await reviewDo<Record<string, unknown>>(env, "suppressions")) }, 200, origin);
  }
  if (!isPost) return json({ error: "Method not allowed" }, 405, origin);
  const body = await readBody(request);

  if (sub === "/settings") {
    const saved = await saveSettings(env, body, now);
    // A refused stale save still answers with the settings as they are now, so the screen can show them.
    const withScreen = saved.status === 200 || saved.body.stale === true;
    return json(withScreen ? { ...(await overview(env, deps)), ...saved.body } : saved.body, saved.status, origin);
  }
  if (sub === "/master") {
    // Review automation on or off, saved at once (the same switch as the Post-journey card).
    if (!store || !env.REVIEW_SEQUENCES) return needStore();
    if (typeof body.enabled !== "boolean") return json({ error: "Review automation: choose on or off." }, 400, origin);
    const current = (await getBookingSettings(store, "latest")).postJourneyRequests;
    let cancelled = 0;
    if (current.googleReviewRequestsEnabled !== body.enabled) {
      // Journeys completed before this moment are never asked by today's sender either: switching
      // off cancels what was waiting for good, and switching back on brings no catch-up. On: the
      // date is saved before the switch, so nothing old can go in between. Off: the switch comes
      // first (it is what stops sending); switching back on saves the date again in any case.
      if (body.enabled) await stampLegacyNotBefore(store, now.toISOString());
      await updatePostJourneyRequestSettings(store, { ...current, googleReviewRequestsEnabled: body.enabled });
      if (!body.enabled) {
        await stampLegacyNotBefore(store, now.toISOString()).catch(() => undefined);
        // Everything the sequence has waiting is cancelled too, for good.
        cancelled = (await reviewDo<{ messages: number }>(env, "stop-all", { reason: "automation_off" })).messages;
      }
    }
    return json({ ...(await overview(env, deps)), cancelled }, 200, origin);
  }
  if (sub === "/engine") {
    if (!store || !env.REVIEW_SEQUENCES) return needStore();
    const engine = body.engine === "sequence" ? "sequence" : body.engine === "legacy" ? "legacy" : null;
    if (!engine) return json({ error: "Choose the sequence or today's single request." }, 400, origin);
    const previous = await readReviewSequenceSettingsStrict(store);
    if (previous.engine === engine) return json(await overview(env, deps), 200, origin);
    if (engine === "sequence") {
      const settings = await effectiveReviewSettings(env, previous);
      if (!settings.reviewUrl) return json({ error: "Save your Google review link first." }, 409, origin);
      if (!emailTypesLive(env)[1]) {
        return json({ error: "The new review emails have not had go-live approval yet, so the sequence cannot be switched on. Nothing was changed." }, 409, origin);
      }
      const initialProblem = reviewInitialWhatsAppProblem(previous, previous.bookingNotice.enabled && reviewNoticeOnWebsite(env));
      if (initialProblem) return json({ error: `${initialProblem} Nothing was changed.` }, 409, origin);
    }
    if (engine === "sequence") await markReviewStoreInUse(store, now.toISOString());
    await saveReviewSequenceSettings(store, { ...previous, engine, engineSince: now.toISOString(), updatedAt: now.toISOString() });
    let cancelled = 0;
    // Going back to today's sender: everything the sequence had waiting is cancelled, for good.
    if (engine === "legacy") cancelled = (await reviewDo<{ messages: number }>(env, "stop-all", { reason: "automation_off" })).messages;
    return json({ ...(await overview(env, deps)), cancelled }, 200, origin);
  }
  if (sub === "/emergency-stop") {
    if (!store || !env.REVIEW_SEQUENCES) return needStore();
    const current = (await getBookingSettings(store, "latest")).postJourneyRequests;
    // Switch review automation off first, so nothing new starts or sends while the rest is cancelled.
    await updatePostJourneyRequestSettings(store, { ...current, googleReviewRequestsEnabled: false });
    // Today's single request too: a journey completed before this moment is never asked, even after
    // automation is switched back on (which saves the date again in any case).
    await stampLegacyNotBefore(store, now.toISOString()).catch(() => undefined);
    const stopped = await reviewDo<{ sequences: number; messages: number }>(env, "stop-all", { reason: "emergency_stop" });
    return json({ ...(await overview(env, deps)), stopped }, 200, origin);
  }
  if (sub === "/cancel-pending") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    const stopped = await reviewDo<{ sequences: number; messages: number }>(env, "stop-all", { reason: "owner_cancelled" });
    return json({ ...(await overview(env, deps)), stopped }, 200, origin);
  }
  if (sub === "/restore-defaults") {
    if (!store || !env.REVIEW_SEQUENCES) return needStore();
    const previous = await readReviewSequenceSettingsStrict(store);
    const d = defaultReviewSequenceSettings();
    const current = (await getBookingSettings(store, "latest")).postJourneyRequests;
    // Timings, channels, sending hours, cooldown, fallback and wording. The on/off switches, the
    // booking-form line, the cost setting and the review link are left as they are.
    const next: ReviewSequenceSettings = {
      ...previous,
      stages: {
        1: { ...d.stages[1], enabled: previous.stages[1].enabled },
        2: { ...d.stages[2], enabled: previous.stages[2].enabled },
        3: { ...d.stages[3], enabled: previous.stages[3].enabled },
      },
      whatsappEmailFallback: d.whatsappEmailFallback,
      cooldownDays: d.cooldownDays,
      sendFrom: d.sendFrom,
      sendUntil: d.sendUntil,
      wording: d.wording,
      updatedAt: now.toISOString(),
    };
    await updatePostJourneyRequestSettings(store, { ...current, delayHours: d.stages[1].delayHours });
    await saveReviewSequenceSettings(store, next);
    return json(await overview(env, deps), 200, origin);
  }
  if (sub === "/booking/cancel" || sub === "/booking/reviewed") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    const found = await findSequence(env, body);
    if (!found.seq) return json({ error: "No review sequence was found for that booking." }, 404, origin);
    let stillReviewed = false;
    if (sub === "/booking/cancel") {
      const reason = String(body.reason ?? "").trim();
      if (!(REVIEW_OWNER_CANCEL_REASONS as readonly string[]).includes(reason)) return json({ error: "Pick a reason for cancelling." }, 400, origin);
      await reviewDo(env, "stop", { id: found.seq.id, reason: "owner_cancelled", note: reason });
    } else if (body.undo === true) {
      // Marked by mistake. What was cancelled stays cancelled; the customer can be asked again after a
      // later booking, unless they have also said themselves that they left a review (that stays).
      const undone = await reviewDo<{ ok: boolean; refused?: string }>(env, "contact-event", { keys: found.seq.contactKeys, kind: "unreviewed" } satisfies ContactEventInput);
      stillReviewed = undone.refused === "customer_said";
      await reviewDo(env, "note", { id: found.seq.id, text: "\"Reviewed\" mark removed by you" });
    } else {
      await reviewDo(env, "contact-event", { keys: found.seq.contactKeys, kind: "reviewed", by: "owner" } satisfies ContactEventInput);
      await reviewDo(env, "note", { id: found.seq.id, text: "Marked as reviewed by you" });
    }
    const after = await reviewDo<{ seq: ReviewSequenceRecord | null }>(env, "get", { id: found.seq.id });
    return json({ ok: true, sequence: after.seq ? ownerView(after.seq) : null, ...(stillReviewed ? { stillReviewed: true } : {}) }, 200, origin);
  }
  if (sub === "/suppressions") {
    if (!env.REVIEW_SEQUENCES) return needStore();
    if (body.remove === true) {
      const key = String(body.key ?? "").trim();
      if (!/^[ep]:[0-9a-f]{64}$/.test(key)) return json({ error: "That entry was not found." }, 400, origin);
      await reviewDo(env, "contact-event", { keys: [key], kind: "unsuppressed" } satisfies ContactEventInput);
    } else {
      const value = String(body.value ?? "").trim();
      const note = String(body.note ?? "").trim();
      const email = normalizeReviewEmail(value);
      const phone = email ? "" : normalizeReviewPhone(value);
      if (!email && !phone) return json({ error: "Enter the customer's email address or mobile number." }, 400, origin);
      if (!note) return json({ error: "Add a short reason, so the list makes sense later." }, 400, origin);
      const keys = await reviewContactKeys(email, phone);
      // From the first entry on, today's single-request sender asks this list before it sends
      // (saved first: an entry must never exist that the sender does not know to look for).
      if (store) await markReviewStoreInUse(store, now.toISOString());
      await reviewDo(env, "contact-event", { keys, kind: "suppressed", label: email || `+${phone}`, note } satisfies ContactEventInput);
    }
    return json({ ok: true, ...(await reviewDo<Record<string, unknown>>(env, "suppressions")) }, 200, origin);
  }
  if (sub === "/opt-out/undo") {
    // Only at the customer's own request. A spam complaint, a WhatsApp STOP and a marketing
    // unsubscribe are kept elsewhere and are not changed by this.
    if (!env.REVIEW_SEQUENCES) return needStore();
    const value = String(body.value ?? "").trim();
    const email = normalizeReviewEmail(value);
    const phone = email ? "" : normalizeReviewPhone(value);
    if (!email && !phone) return json({ error: "Enter the customer's email address or mobile number." }, 400, origin);
    if (body.confirm !== true) return json({ error: "Confirm that the customer asked to get review requests again." }, 400, origin);
    const out = await reviewDo<{ ok: boolean; refused?: string }>(env, "contact-event", { keys: await reviewContactKeys(email, phone), kind: "opted_in" } satisfies ContactEventInput);
    if (out.refused === "spam_complaint") return json({ ok: false, error: "This customer marked a review email as spam, so they stay opted out." }, 409, origin);
    if (!out.ok) return json({ ok: false, error: "No opt-out was found for that email address or mobile number." }, 404, origin);
    return json({ ok: true }, 200, origin);
  }
  if (sub === "/preview-email" || sub === "/test-email") {
    const stage = Number(body.stage) as ReviewStageNo;
    if (!REVIEW_STAGE_NUMBERS.includes(stage)) return json({ error: "Choose which email." }, 400, origin);
    const settings = await readReviewSequenceSettings(store);
    let wording: ReviewEmailWording = settings.wording.email[stage];
    if (sub === "/preview-email" && body.wording && typeof body.wording === "object") {
      const w = body.wording as Record<string, unknown>;
      wording = { subject: String(w.subject ?? ""), heading: String(w.heading ?? ""), message: String(w.message ?? ""), button: String(w.button ?? ""), closing: String(w.closing ?? "") };
    }
    const email = buildReviewSequenceEmail({ stage, wording, customerName: "Sarah", token: REVIEW_TEST_TOKEN, test: sub === "/test-email" });
    if (sub === "/preview-email") return json({ ok: true, subject: email.subject, html: email.html, problems: reviewEmailWordingProblems(wording) }, 200, origin);
    if (!env.REVIEW_SEQUENCES) return needStore();
    if (!emailCentreEnabled(env)) return json({ ok: false, error: "The Email Centre is switched off, so a test cannot be sent." }, 409, origin);
    const minute = now.toISOString().slice(0, 16).replace(/[^0-9]/g, "");
    // To the business mailbox ONLY (fixed here; never a customer, never an input). Marked as a test.
    const result = await sendCentralEmail(env, deps.emailDeps ?? {}, {
      sendKey: `review-test-s${stage}-${minute}`,
      type: REVIEW_SEQUENCE_EMAIL_TYPES[stage],
      to: BUSINESS_MAILBOX,
      toName: "My Airport Taxi NI",
      ref: "TEST",
      email,
      ownerCopy: false,
      isTest: true,
    });
    const ok = ["accepted", "delivered", "delivery_delayed", "queued", "sending"].includes(result.status);
    return json({ ok, status: result.status, to: BUSINESS_MAILBOX, ...(result.error ? { error: result.error } : {}) }, ok ? 200 : 502, origin);
  }
  if (sub === "/test-whatsapp") {
    // A real template message: Meta charges for it, so the owner confirms each one.
    if (!env.REVIEW_SEQUENCES) return needStore();
    if (body.confirm !== true) return json({ error: "Confirm the test: it is a real WhatsApp message and Meta charges for it." }, 400, origin);
    if (env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() === "false") return json({ ok: false, error: "WhatsApp template messages are switched off, so a test cannot be sent." }, 409, origin);
    const to = whatsAppRecipient(env.OWNER_APPROVAL_WHATSAPP);
    if (!to) return json({ ok: false, error: "Your own mobile number is not saved in the Worker settings." }, 409, origin);
    const status = await reviewReminderTemplateStatus(env, deps.fetchImpl);
    if (status !== "approved") return json({ ok: false, status, error: "Meta has not approved the reminder template, so a test cannot be sent." }, 409, origin);
    const payload = buildTemplatePayload(REVIEW_REMINDER_TEMPLATE as never, ["there"], REVIEW_TEST_TOKEN, REVIEW_REMINDER_HEADER_URL);
    const sent = await postWhatsAppMessage(env, to, payload, deps.fetchImpl ?? fetch);
    return json({ ok: sent.sent, ...(sent.error ? { error: sent.error.replace(/\+?\d[\d\s]{6,}/g, "[number]").slice(0, 200) } : {}) }, sent.sent ? 200 : 502, origin);
  }
  if (sub === "/submit-template") {
    // Sends the reminder's wording and banner to Meta for review. No message goes to anyone.
    if (!env.REVIEW_SEQUENCES) return needStore();
    if (body.confirm !== true) return json({ error: "Confirm that the reminder should be sent to Meta for approval." }, 400, origin);
    const submit = await submitReviewReminderTemplate(env, deps.fetchImpl ?? fetch);
    return json({ ...(await overview(env, deps)), submit, ...(submit.ok ? {} : { error: submit.detail }) }, submit.ok ? 200 : 502, origin);
  }
  return json({ error: "Not found" }, 404, origin);
}

/** For the checks: the exact template that would be submitted, and proof it is not in the public list. */
export { reviewReminderTemplateDefinition };
