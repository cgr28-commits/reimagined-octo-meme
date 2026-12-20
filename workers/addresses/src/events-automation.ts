/**
 * Weekly events automation — website side (owner, 1 Dec 2026; zero-cost design, owner 2 Dec 2026).
 *
 * The owner's existing Claude scheduled task researches events every Monday and commits a feed to
 * the `events-feed` branch of the public website repository (see shared/events-automation.ts and
 * docs/events-weekly-research-task.md). This Worker, on its EXISTING cron and KV (no new triggers,
 * services or paid APIs):
 *   1. reads the feed from GitHub (at most every 30 minutes, or straight away after "Check now"),
 *   2. re-checks every event against its official page itself (a few pages per 5-minute tick),
 *   3. creates / updates / hides cancelled AUTOMATIC events only, and
 *   4. emails the owner a summary.
 *
 * Security and safety:
 * - No credential is needed or stored: the feed is public event information, and only people with
 *   write access to the repository can change it. The Worker trusts nothing in it without its own
 *   checks, never uses the owner key, and can only write event records ("bevt:") and its own
 *   "evauto:" keys, and send the summary email. It never touches pricing, bookings or other keys.
 * - No paid calls: no Claude API, no Google Places. Only plain page fetches and existing KV/email.
 * - Off unless the Worker var EVENTS_AUTOMATION = "1" AND the owner's dashboard switch is on.
 * - Nothing is ever deleted; a missing, old or broken feed changes nothing.
 * - Every change is written to an append-only audit log.
 */
import {
  BELFAST_VENUES,
  BELFAST_VENUE_OTHER,
  eventCityForArea,
  todayInLondon,
  validateBelfastEventInput,
  type EventCity,
} from "../shared/belfast-events";
import {
  DEFAULT_EVENTS_FEED_API_URL,
  DEFAULT_EVENTS_FEED_URL,
  addDays,
  applyPlannedUpdate,
  buildChangePlan,
  dedupeCandidates,
  htmlToText,
  isOfficialSourceUrl,
  normaliseAutomationSettings,
  parseEventsFeed,
  rollForward,
  summaryEmail,
  verifyCandidateAgainstEvidence,
  verifyCandidateAgainstPage,
  type CandidateEvent,
  type EventsAutomationSettings,
  type EventsFeed,
  type RunSummary,
  type VerifiedEvent,
} from "../shared/events-automation";
import { corsHeaders } from "../shared/google-places";
import { getBelfastEvent, listBelfastEventRecords, listPublicBelfastEvents, type BelfastEventsEnv } from "./belfast-events-handlers";
import { ownerAuthorized } from "./driver-auth";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";

export type EventsAutomationEnv = BelfastEventsEnv &
  WorkerEmailEnv & {
    /** Production switch: "1" lets the website apply the weekly events feed (owner approval required). */
    EVENTS_AUTOMATION?: string;
    /** Optional override of the feed location (default: events-feed branch of the website repo). */
    EVENTS_FEED_URL?: string;
    /** Read-only GitHub token (secret). When set, the feed is read through GitHub's API, which also works for a private repository. */
    EVENTS_FEED_TOKEN?: string;
    BOOKING_TO_EMAIL?: string;
  };

export type EventsAutomationDeps = {
  fetch?: typeof fetch;
  sendEmail?: (to: string, subject: string, body: string) => Promise<boolean>;
};

const K = {
  settings: "evauto:settings",
  state: "evauto:state",
  run: "evauto:run",
  request: "evauto:check-request",
  feed: (runId: string) => `evauto:run:${runId}:feed`,
  progress: (runId: string) => `evauto:run:${runId}:progress`,
  audit: (at: Date, id: string) => `evauto:audit:${inverted(at)}:${id}`.slice(0, 480),
  history: (at: Date) => `evauto:runs:${inverted(at)}`,
};
const AUDIT_PREFIX = "evauto:audit:";
const HISTORY_PREFIX = "evauto:runs:";
const LEASE_MS = 4 * 60_000;
const RUN_STALE_MS = 12 * 3600_000;
/**
 * How often the feed is checked. The research task publishes on Monday mornings, so Monday and
 * Tuesday (London) are checked every 30 minutes and other days every 6 hours. This keeps routine
 * KV writes to roughly 15 a day on quiet days (Workers Free plan: 1,000 KV writes a day for the
 * whole account, shared with bookings).
 */
const FEED_CHECK_BUSY_MS = 30 * 60_000;
const FEED_CHECK_QUIET_MS = 6 * 3600_000;
/**
 * Official pages checked per 5-minute tick. One page per tick keeps each cron run well inside the
 * Workers Free plan's 10 ms CPU limit (fetch waiting time does not count; reading the page does).
 * About 40 events take roughly 3½ hours on a Monday.
 */
const PAGES_PER_TICK = 1;
/** Safe stop after this many failed steps in one update, or at once on an allowance/limit error. */
const MAX_STEP_ERRORS = 3;
const QUOTA_ERROR = /exceed|quota|limit|too many|rate|\b429\b|\b1015\b|billing/i;
const PAGE_TEXT_MAX = 80_000;
const PAGE_HTML_MAX = 600_000;

function inverted(at: Date): string {
  return String(9_999_999_999_999 - at.getTime()).padStart(13, "0");
}

type RunState = {
  id: string;
  trigger: "feed" | "manual";
  feedRunId: string;
  feedGeneratedAt: string;
  startedAt: string;
  step: "verify" | "apply";
  errors: string[];
  leaseUntil?: number;
  stopped?: boolean;
};

type Progress = { candidates: CandidateEvent[]; next: number; verified: VerifiedEvent[]; unverified: RunSummary["unverified"] };
type AutomationState = { lastRollDay?: string; lastFeedCheckAt?: number; lastAppliedFeedRunId?: string; lastFeedError?: string; missingFeedWarnedFor?: string };

async function getJson<T>(store: KVNamespace, key: string): Promise<T | null> {
  return (await store.get(key, "json")) as T | null;
}
async function putJson(store: KVNamespace, key: string, value: unknown, ttlSeconds?: number): Promise<void> {
  await store.put(key, JSON.stringify(value), ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
}

export async function loadAutomationSettings(store: KVNamespace): Promise<EventsAutomationSettings> {
  return normaliseAutomationSettings(await getJson<Partial<EventsAutomationSettings>>(store, K.settings));
}

async function audit(store: KVNamespace, now: Date, entry: Record<string, unknown>): Promise<void> {
  // Append-only: a fresh key per entry, never overwritten or expired.
  const id = `${String(entry.eventId ?? entry.action ?? "run").slice(0, 120)}:${Math.random().toString(36).slice(2, 8)}`;
  await putJson(store, K.audit(now, id), { at: now.toISOString(), ...entry });
}

// ---------------------------------------------------------------------------------------------
// Feed and official pages (plain fetches only)
// ---------------------------------------------------------------------------------------------

async function fetchFeed(env: EventsAutomationEnv, deps: EventsAutomationDeps, now: Date): Promise<{ ok: true; feed: EventsFeed; rejected: number } | { ok: false; error: string }> {
  const token = env.EVENTS_FEED_TOKEN?.trim();
  const base = env.EVENTS_FEED_URL?.trim() || (token ? DEFAULT_EVENTS_FEED_API_URL : DEFAULT_EVENTS_FEED_URL);
  // The token only ever goes to GitHub's API, never to another host named in EVENTS_FEED_URL.
  const viaApi = Boolean(token) && new URL(base).hostname === "api.github.com";
  const headers: Record<string, string> = viaApi
    ? { accept: "application/vnd.github.raw+json", authorization: `Bearer ${token}`, "user-agent": "MyAirportTaxiNI-events-feed", "x-github-api-version": "2022-11-28" }
    : { accept: "application/json" };
  try {
    const res = await (deps.fetch ?? fetch)(`${base}${base.includes("?") ? "&" : "?"}t=${Math.floor(now.getTime() / 60000)}`, { headers });
    if (res.status === 404) return { ok: false, error: "no feed has been published yet" };
    if (!res.ok) return { ok: false, error: `feed could not be read (${res.status})` };
    const text = await res.text();
    if (text.length > 1_000_000) return { ok: false, error: "feed is too large" };
    return parseEventsFeed(JSON.parse(text), now);
  } catch (error) {
    return { ok: false, error: `feed could not be read (${error instanceof Error ? error.message : String(error)})` };
  }
}

async function fetchPageText(deps: EventsAutomationDeps, url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; MyAirportTaxiNI-events-check/1.0; +https://www.myairporttaxini.co.uk/events/)", accept: "text/html,text/plain" },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    // A redirect to a different, non-official site is not evidence from the official page.
    if (res.url && !isOfficialSourceUrl(res.url)) return null;
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/html|text\/plain|application\/xhtml/.test(type)) return null;
    const html = (await res.text()).slice(0, PAGE_HTML_MAX);
    return htmlToText(html).slice(0, PAGE_TEXT_MAX);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function everyDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 120; d = addDays(d, 1)) out.push(d);
  return out;
}

function cityForCandidate(c: CandidateEvent): EventCity {
  const listed = BELFAST_VENUES.find((v) => v.id === c.venueId);
  if (listed) return eventCityForArea(listed.area);
  return eventCityForArea(c.venueAddress ?? "");
}

/** Check one candidate. Returns a verified event, a skip reason, or null (outside the window). */
export async function verifyOne(
  deps: EventsAutomationDeps,
  c: CandidateEvent,
  now: Date,
  horizonDays: number,
): Promise<{ verified: VerifiedEvent } | { skip: string } | null> {
  const today = todayInLondon(now);
  const last = addDays(today, horizonDays);
  const inWindow = c.dates.filter((d) => d >= today && d <= last);
  const runInWindow = Boolean(c.runStart && c.runEnd && c.runEnd >= today && c.runStart <= last);
  if (!inWindow.length && !runInWindow) return null;
  if (!isOfficialSourceUrl(c.officialUrl)) return { skip: "link is not an official venue or organiser page" };
  const text = await fetchPageText(deps, c.officialUrl);
  const check = text ? verifyCandidateAgainstPage(c, text) : verifyCandidateAgainstEvidence(c);
  if (!check.ok) return { skip: check.reasons.join("; ") };

  // Venue and destination for the quote calculator: a listed venue (known address), or another
  // venue whose full address has a Belfast postcode or a Dublin district/Eircode.
  const listed = BELFAST_VENUES.find((v) => v.id === c.venueId);
  let venueName = listed?.name ?? c.venueName ?? "";
  let venueArea = listed?.area ?? c.venueAddress ?? "";
  if (!listed) {
    const v = validateBelfastEventInput({ title: c.title, category: c.category, venueId: BELFAST_VENUE_OTHER, venueName, venueArea, date: inWindow[0] ?? c.runStart, summary: c.summary });
    if (!v.ok) return { skip: `venue address incomplete (${Object.values(v.errors).join(" ")})` };
    if (!/\d|\b(road|street|square|avenue|place|quay|park|lane|way|drive|terrace)\b/i.test(venueArea.split(",")[0] ?? "")) {
      return { skip: "venue needs a street address for the quote calculator" };
    }
    venueName = v.value.venueName;
    venueArea = v.value.venueArea;
  }
  const isRun = Boolean(c.runStart && c.runEnd);
  // A run (e.g. a panto on most days): one listing that shows each day of the run in turn.
  const dates = isRun ? everyDay(c.runStart! > today ? c.runStart! : today, c.runEnd! < last ? c.runEnd! : last) : check.dates.filter((d) => d >= today && d <= last);
  if (!dates.length) return { skip: "no confirmed date in the next eight weeks" };
  return {
    verified: {
      title: c.title,
      category: c.category,
      venueId: listed ? listed.id : BELFAST_VENUE_OTHER,
      venueName,
      venueArea,
      dates,
      isRun,
      ...(check.startTime ? { startTime: check.startTime } : {}),
      ...(check.endTime ? { endTime: check.endTime } : {}),
      officialUrl: c.officialUrl,
      summary: c.summary.slice(0, 400),
      cancelled: check.cancelled,
      postponed: check.postponed,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Apply and report
// ---------------------------------------------------------------------------------------------

async function applyChanges(store: KVNamespace, run: RunState, verified: VerifiedEvent[], settings: EventsAutomationSettings, now: Date) {
  const records = await listBelfastEventRecords(store);
  const plan = buildChangePlan(records, verified, { now, runId: run.feedRunId, horizonDays: settings.horizonDays });
  const out = { created: [] as RunSummary["created"], updated: [] as RunSummary["updated"], hidden: [] as RunSummary["hidden"], ownerReview: [] as RunSummary["ownerReview"], errors: [] as string[] };
  for (const change of plan) {
    try {
      if (change.kind === "create") {
        const key = `bevt:${change.record.id}`;
        if (await store.get(key)) continue; // never overwrite
        await store.put(key, JSON.stringify(change.record));
        await audit(store, now, { runId: run.id, feedRunId: run.feedRunId, action: "create", eventId: change.record.id, after: change.record });
        out.created.push({ id: change.record.id, title: change.record.title, city: change.city, date: change.record.date, venueName: change.record.venueName });
      } else if (change.kind === "update" || change.kind === "hide-cancelled") {
        const current = await getBelfastEvent(store, change.id);
        const next = current ? applyPlannedUpdate(current, change, now) : null;
        if (!current || !next) continue; // changed meanwhile or taken over by the owner: leave it
        await store.put(`bevt:${next.id}`, JSON.stringify(next));
        await audit(store, now, { runId: run.id, feedRunId: run.feedRunId, action: change.kind, eventId: next.id, before: current, after: next });
        if (change.kind === "update") out.updated.push({ id: next.id, title: next.title, city: change.city, changed: change.changed });
        else out.hidden.push({ id: next.id, title: next.title, city: change.city });
      } else if (change.kind === "owner-review") {
        out.ownerReview.push({ id: change.id, title: change.title, city: change.city, note: change.note });
      }
    } catch (error) {
      out.errors.push(`Could not save ${"title" in change ? change.title : "an event"}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
}

function ownerInbox(env: EventsAutomationEnv): string {
  return env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk";
}

async function sendOwnerEmail(env: EventsAutomationEnv, deps: EventsAutomationDeps, subject: string, body: string): Promise<boolean> {
  if (deps.sendEmail) return deps.sendEmail(ownerInbox(env), subject, body).catch(() => false);
  const r = await trySendOwnerOperationalEmail(env, { to: ownerInbox(env), subject, body }).catch(() => ({ sent: false }));
  return Boolean((r as { sent?: boolean }).sent);
}

async function upcomingCounts(store: KVNamespace, now: Date): Promise<{ belfast: number; dublin: number }> {
  const events = await listPublicBelfastEvents(store, now);
  return {
    belfast: events.filter((e) => eventCityForArea(e.venueArea) === "belfast").length,
    dublin: events.filter((e) => eventCityForArea(e.venueArea) === "dublin").length,
  };
}

type Outcome = Pick<RunSummary, "state" | "created" | "updated" | "hidden" | "ownerReview" | "unverified" | "errors">;

async function finishRun(env: EventsAutomationEnv, deps: EventsAutomationDeps, store: KVNamespace, run: RunState, outcome: Outcome, now: Date): Promise<RunSummary> {
  const full: RunSummary = {
    runId: run.id,
    trigger: run.trigger,
    startedAt: run.startedAt,
    finishedAt: now.toISOString(),
    upcoming: await upcomingCounts(store, now),
    feedRunId: run.feedRunId,
    feedGeneratedAt: run.feedGeneratedAt,
    ...outcome,
  };
  await putJson(store, K.history(now), full);
  await audit(store, now, { runId: run.id, feedRunId: run.feedRunId, action: "run-finished", state: full.state, created: full.created.length, updated: full.updated.length, hidden: full.hidden.length, unverified: full.unverified.length });
  const mail = summaryEmail(full);
  if (!(await sendOwnerEmail(env, deps, mail.subject, mail.body))) console.warn("Events automation: summary email not sent");
  const state = (await getJson<AutomationState>(store, K.state)) ?? {};
  state.lastAppliedFeedRunId = run.feedRunId;
  await putJson(store, K.state, state);
  await store.delete(K.run);
  await store.delete(K.feed(run.feedRunId));
  await store.delete(K.progress(run.feedRunId));
  return full;
}

// ---------------------------------------------------------------------------------------------
// Cron tick (state machine on the existing 5-minute cron)
// ---------------------------------------------------------------------------------------------

export function eventsAutomationActive(env: EventsAutomationEnv): boolean {
  return env.EVENTS_AUTOMATION === "1" && Boolean(env.TRACKING_STORE);
}

export async function runDailyRollForward(store: KVNamespace, now: Date): Promise<number> {
  const today = todayInLondon(now);
  let moved = 0;
  for (const r of await listBelfastEventRecords(store)) {
    const next = rollForward(r, today, now);
    if (!next) continue;
    const current = await getBelfastEvent(store, r.id);
    if (!current || current.version !== r.version) continue;
    await store.put(`bevt:${next.id}`, JSON.stringify(next));
    await audit(store, now, { action: "roll-forward", eventId: next.id, before: { date: r.date }, after: { title: next.title, date: next.date } });
    moved += 1;
  }
  return moved;
}

function londonWeekday(now: Date): { weekday: string; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  return { weekday: parts.weekday, hour: Number(parts.hour) };
}

/** Called by the existing 5-minute cron. Does at most one small step per call. */
export async function runEventsAutomationTick(env: EventsAutomationEnv, now = new Date(), deps: EventsAutomationDeps = {}): Promise<string> {
  if (!eventsAutomationActive(env)) return "inactive";
  const store = env.TRACKING_STORE!;
  const state = (await getJson<AutomationState>(store, K.state)) ?? {};
  const today = todayInLondon(now);
  // Owner rule 19 Dec 2026: the dashboard switch stops automatic publishing immediately, including
  // an update already under way and the daily roll-forward of automatic listings.
  const switchedOn = (await loadAutomationSettings(store)).enabled;
  if (!switchedOn) {
    const running = await getJson<RunState>(store, K.run);
    if (running) {
      await finishRun(env, deps, store, running, { state: "stopped", created: [], updated: [], hidden: [], ownerReview: [], unverified: [], errors: ["switched off in the Owner Dashboard; nothing more was changed"] }, now);
      return "stopped";
    }
    return "switched-off";
  }
  if (state.lastRollDay !== today) {
    state.lastRollDay = today;
    await putJson(store, K.state, state);
    await runDailyRollForward(store, now).catch((e) => console.error("Events roll-forward failed", e));
  }

  let run = await getJson<RunState>(store, K.run);
  if (run && Date.parse(run.startedAt) < now.getTime() - RUN_STALE_MS) {
    await finishRun(env, deps, store, run, { state: "failed", created: [], updated: [], hidden: [], ownerReview: [], unverified: [], errors: [...run.errors, "update took too long and was stopped; nothing further was changed"] }, now);
    run = null;
  }

  if (!run) {
    const settings = await loadAutomationSettings(store);
    const manual = Boolean(await store.get(K.request));
    const { weekday: checkDay } = londonWeekday(now);
    const checkEvery = checkDay === "Mon" || checkDay === "Tue" ? FEED_CHECK_BUSY_MS : FEED_CHECK_QUIET_MS;
    const dueCheck = settings.enabled && now.getTime() - (state.lastFeedCheckAt ?? 0) >= checkEvery;
    if (!manual && !dueCheck) return "idle";
    if (manual) await store.delete(K.request);
    state.lastFeedCheckAt = now.getTime();
    const result = await fetchFeed(env, deps, now);
    if (!result.ok) {
      state.lastFeedError = result.error;
      // Monday afternoon with no new feed this week: one heads-up email (listings unchanged).
      const { weekday, hour } = londonWeekday(now);
      if (weekday === "Mon" && hour >= 14 && state.missingFeedWarnedFor !== today && !(state.lastAppliedFeedRunId ?? "").startsWith(today)) {
        state.missingFeedWarnedFor = today;
        await sendOwnerEmail(env, deps, "Weekly events update: no new events list this week", `The website did not receive this week's events list (${result.error}). Your Events page is unchanged.\n\nThis usually means the Monday Claude scheduled task did not finish. You can check it in Claude → Scheduled tasks.`);
      }
      await putJson(store, K.state, state);
      return manual ? `feed-error: ${result.error}` : "idle";
    }
    state.lastFeedError = undefined;
    if (result.feed.runId === state.lastAppliedFeedRunId) {
      await putJson(store, K.state, state);
      return "up-to-date";
    }
    await putJson(store, K.state, state);
    run = { id: `${today}-${Math.random().toString(36).slice(2, 7)}`, trigger: manual ? "manual" : "feed", feedRunId: result.feed.runId, feedGeneratedAt: result.feed.generatedAt, startedAt: now.toISOString(), step: "verify", errors: result.rejected ? [`${result.rejected} feed entries were incomplete and ignored`] : [] };
    await putJson(store, K.feed(run.feedRunId), result.feed, 3 * 86400);
    const candidates = dedupeCandidates(result.feed.events);
    await putJson(store, K.progress(run.feedRunId), { candidates, next: 0, verified: [], unverified: [...(result.feed.skipped ?? [])] } satisfies Progress, 3 * 86400);
    await putJson(store, K.run, run);
    await audit(store, now, { runId: run.id, feedRunId: run.feedRunId, action: "run-started", trigger: run.trigger, events: candidates.length });
    return "started";
  }

  if (run.leaseUntil && run.leaseUntil > now.getTime()) return "busy";
  run.leaseUntil = now.getTime() + LEASE_MS;
  await putJson(store, K.run, run);
  try {
    if (run.stopped) {
      await finishRun(env, deps, store, run, { state: "stopped", created: [], updated: [], hidden: [], ownerReview: [], unverified: [], errors: ["stopped by the owner; nothing more was changed"] }, now);
      return "stopped";
    }
    const settings = await loadAutomationSettings(store);
    const progress = (await getJson<Progress>(store, K.progress(run.feedRunId))) ?? { candidates: [], next: 0, verified: [], unverified: [] };
    if (run.step === "verify") {
      const end = Math.min(progress.next + PAGES_PER_TICK, progress.candidates.length);
      for (let i = progress.next; i < end; i += 1) {
        const c = progress.candidates[i];
        const r = await verifyOne(deps, c, now, settings.horizonDays);
        if (r && "verified" in r) progress.verified.push(r.verified);
        else if (r) progress.unverified.push({ title: c.title, city: cityForCandidate(c), reason: r.skip, url: c.officialUrl });
      }
      progress.next = end;
      await putJson(store, K.progress(run.feedRunId), progress, 3 * 86400);
      if (progress.next >= progress.candidates.length) run.step = "apply";
    } else {
      const applied = await applyChanges(store, run, progress.verified, settings, now);
      const errors = [...run.errors, ...applied.errors];
      await finishRun(env, deps, store, run, { state: errors.length ? "completed-with-errors" : "completed", created: applied.created, updated: applied.updated, hidden: applied.hidden, ownerReview: applied.ownerReview, unverified: progress.unverified, errors }, now);
      return "finished";
    }
    run.leaseUntil = undefined;
    const latest = await getJson<RunState>(store, K.run);
    if (latest?.stopped) run.stopped = true;
    await putJson(store, K.run, run);
    return run.step;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.errors.push(message);
    run.leaseUntil = undefined;
    console.error("Events automation step failed", error);
    // Safe stop: an allowance/limit error, or repeated failures, ends this update and emails the
    // owner instead of retrying every five minutes. Nothing already published is changed.
    if (QUOTA_ERROR.test(message) || run.errors.length >= MAX_STEP_ERRORS) {
      try {
        await finishRun(env, deps, store, run, { state: "failed", created: [], updated: [], hidden: [], ownerReview: [], unverified: [], errors: [QUOTA_ERROR.test(message) ? `A Cloudflare service allowance appears to be used up (${message}). The update was stopped safely; nothing further was changed and no charges are made by this automation.` : `Stopped safely after repeated errors (${message}). Nothing further was changed.`] }, now);
        return "stopped-safely";
      } catch (stopError) {
        console.error("Events automation could not record its safe stop", stopError);
        await sendOwnerEmail(env, deps, "Weekly events update stopped", `The weekly events update hit an error and was stopped (${message}). Your Events page is unchanged.`);
        return "error";
      }
    }
    await putJson(store, K.run, run).catch(() => undefined);
    return "error";
  }
}

// ---------------------------------------------------------------------------------------------
// Owner Dashboard routes: status, on/off, check now, stop
// ---------------------------------------------------------------------------------------------

const OWNER_ROUTE = /^\/(?:api\/)?owner\/events-automation\/?$/;
export function isEventsAutomationPath(pathname: string): boolean {
  return OWNER_ROUTE.test(pathname);
}

function respond(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) } });
}

async function listPrefix(store: KVNamespace, prefix: string, limit: number): Promise<unknown[]> {
  const page = await store.list({ prefix, limit });
  const values = await Promise.all(page.keys.map((k) => store.get(k.name, "json")));
  return values.filter(Boolean);
}

export async function handleEventsAutomationRoute(request: Request, env: EventsAutomationEnv, origin: string | null, now = new Date()): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized — owner access required." }, 401, origin);
  const store = env.TRACKING_STORE;
  if (!store) return respond({ error: "Storage is not configured" }, 503, origin);
  if (request.method === "GET") {
    const [settings, state, run, runs, auditLog, requested] = await Promise.all([
      loadAutomationSettings(store),
      getJson<AutomationState>(store, K.state),
      getJson<RunState>(store, K.run),
      listPrefix(store, HISTORY_PREFIX, 8),
      listPrefix(store, AUDIT_PREFIX, 60),
      store.get(K.request),
    ]);
    const progress = run ? await getJson<Progress>(store, K.progress(run.feedRunId)) : null;
    return respond(
      {
        ok: true,
        active: eventsAutomationActive(env),
        settings,
        feed: { lastAppliedRunId: state?.lastAppliedFeedRunId ?? null, lastError: state?.lastFeedError ?? null, lastCheckedAt: state?.lastFeedCheckAt ? new Date(state.lastFeedCheckAt).toISOString() : null },
        run: run ? { id: run.id, trigger: run.trigger, feedRunId: run.feedRunId, startedAt: run.startedAt, step: run.step, checked: progress?.next ?? 0, total: progress?.candidates.length ?? 0 } : null,
        checkRequested: Boolean(requested),
        runs,
        audit: auditLog,
      },
      200,
      origin,
    );
  }
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405, origin);
  const text = await request.text();
  if (text.length > 4096) return respond({ error: "Invalid request." }, 400, origin);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return respond({ error: "Invalid request." }, 400, origin);
  }
  if (body.action === "save-settings") {
    const current = await loadAutomationSettings(store);
    const next = normaliseAutomationSettings({ ...current, ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}), updatedAt: now.toISOString() });
    await putJson(store, K.settings, next);
    await audit(store, now, { action: "settings", by: "owner", before: current, after: next });
    return respond({ ok: true, settings: next }, 200, origin);
  }
  if (body.action === "check-now") {
    if (!eventsAutomationActive(env)) return respond({ ok: false, error: "The automation is not switched on for this site yet." }, 409, origin);
    if (await store.get(K.run)) return respond({ ok: false, error: "An update is already running." }, 409, origin);
    await store.put(K.request, now.toISOString(), { expirationTtl: 86400 });
    await audit(store, now, { action: "check-requested", by: "owner" });
    return respond({ ok: true, message: "The website will check for this week's events list within 5 minutes." }, 200, origin);
  }
  if (body.action === "stop-run") {
    const run = await getJson<RunState>(store, K.run);
    await store.delete(K.request);
    if (run) {
      run.stopped = true;
      run.leaseUntil = undefined;
      await putJson(store, K.run, run);
    }
    await audit(store, now, { action: "stop-requested", by: "owner" });
    return respond({ ok: true }, 200, origin);
  }
  return respond({ ok: false, error: "Unknown action." }, 400, origin);
}
