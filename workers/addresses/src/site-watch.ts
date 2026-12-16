/**
 * Live website check from the Worker's own 5-minute schedule (16 Dec 2026).
 *
 * The GitHub "Live site watchdog" is scheduled every 15 minutes, but GitHub runs scheduled workflows
 * on a best-effort basis: in December 2026 it ran one to three times a day. Cloudflare runs this
 * Worker's cron reliably, so the same check runs here as well:
 *
 *   - every 15 minutes the homepage is fetched and checked with the watchdog's rules
 *     (HTTP 200, not the repository README, the built site's markers present);
 *   - a failure is checked again at the next 5-minute run, so one slow answer is not an alarm;
 *   - a confirmed problem sends the owner a phone notification and an email, at most once an hour
 *     while it lasts, and one "back up" message when it is over.
 *
 * It only reads the website and alerts. It never redeploys or changes anything: the GitHub watchdog
 * keeps doing the automatic redeploy when it runs. No new credentials are needed.
 */
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { DEFAULT_BOOKING_EMAIL, trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";

export const SITE_WATCH_URL = "https://www.myairporttaxini.co.uk/";
export const SITE_WATCH_STATE_KEY = "site-watch:state:v1";
/** Minutes between routine checks. A suspected or confirmed problem is checked every run (5 minutes). */
export const SITE_WATCH_EVERY_MINUTES = 15;
/** While the site stays down, the owner is reminded at most this often. */
export const SITE_WATCH_REALERT_MS = 60 * 60_000;

export type SiteWatchState = {
  /** First failed check of a suspected problem (not yet confirmed). */
  pendingSince?: string;
  /** A confirmed problem is in progress. */
  down?: boolean;
  problem?: string;
  alertedAt?: string;
  lastCheckedAt?: string;
};

export type SiteWatchDeps = {
  fetchImpl?: typeof fetch;
  notify?: (title: string, body: string) => Promise<unknown>;
  email?: (subject: string, body: string) => Promise<unknown>;
};

export type SiteWatchResult = {
  checked: boolean;
  problem: string | null;
  /** "suspected": first failure, rechecked at the next run. "alerted" / "reminded": the owner was told. */
  outcome: "skipped" | "ok" | "suspected" | "alerted" | "reminded" | "still_down" | "recovered";
};

/** The watchdog's rules (.github/workflows/site-watchdog.yml). Null when the live site is fine. */
export async function checkLiveSite(fetchImpl: typeof fetch = fetch, url = SITE_WATCH_URL, nowMs = Date.now()): Promise<string | null> {
  try {
    const response = await fetchImpl(`${url}?watchdog=${nowMs}`, {
      headers: { "Cache-Control": "no-cache", "User-Agent": "MyAirportTaxiNI-site-watch" },
      redirect: "follow",
    });
    if (response.status !== 200) return `HTTP ${response.status}`;
    const body = await response.text();
    const title = (/<title>([^<]*)/i.exec(body)?.[1] ?? "").trim();
    if (/reimagined-octo-meme/i.test(title)) return `the repository README is being served instead of the website (title: ${title})`;
    if (body.includes("npm run dev")) return "the repository README is being served instead of the website";
    if (!body.includes("/_next/")) return `the built website's files are missing from the page (title: ${title || "none"})`;
    return null;
  } catch {
    return "the website did not answer";
  }
}

type Env = OwnerPushEnv & WorkerEmailEnv & { TRACKING_STORE?: KVNamespace; BOOKING_TO_EMAIL?: string };

function defaultDeps(env: Env): Required<SiteWatchDeps> {
  return {
    fetchImpl: fetch,
    // Urgent: sent whatever the notification switches say (the switches cover business events).
    notify: (title, body) =>
      notifyOwnerPush(env, { category: "messages", title, body: body.slice(0, 140), url: SITE_WATCH_URL, tag: "site-watch" }, fetch, { ignorePrefs: true }),
    email: (subject, body) =>
      trySendOwnerOperationalEmail(env, { to: env.BOOKING_TO_EMAIL?.trim() || DEFAULT_BOOKING_EMAIL, subject, body }),
  };
}

/** Called from every 5-minute cron run. Never throws. */
export async function runSiteWatch(env: Env, now: Date, deps: SiteWatchDeps = {}): Promise<SiteWatchResult> {
  const store = env.TRACKING_STORE;
  if (!store) return { checked: false, problem: null, outcome: "skipped" };
  const d = { ...defaultDeps(env), ...deps };
  try {
    const state = ((await store.get(SITE_WATCH_STATE_KEY, "json").catch(() => null)) as SiteWatchState | null) ?? {};
    const suspected = Boolean(state.pendingSince || state.down);
    if (!suspected && now.getUTCMinutes() % SITE_WATCH_EVERY_MINUTES !== 0) return { checked: false, problem: null, outcome: "skipped" };
    const checkedAt = now.toISOString();
    const problem = await checkLiveSite(d.fetchImpl, SITE_WATCH_URL, now.getTime());

    if (!problem) {
      await store.put(SITE_WATCH_STATE_KEY, JSON.stringify({ lastCheckedAt: checkedAt } satisfies SiteWatchState));
      if (state.down) {
        const since = state.pendingSince ? ` It was first seen at ${state.pendingSince.slice(11, 16)} UTC.` : "";
        await d.notify("Website is back up", "www.myairporttaxini.co.uk is serving the website again.").catch(() => undefined);
        await d.email("Website is back up: www.myairporttaxini.co.uk", `The website is serving normally again (checked ${checkedAt}).${since}\n\nThe problem was: ${state.problem ?? "unknown"}.`).catch(() => undefined);
        return { checked: true, problem: null, outcome: "recovered" };
      }
      return { checked: true, problem: null, outcome: "ok" };
    }

    if (!suspected) {
      // First failure: check again at the next run before telling anyone.
      await store.put(SITE_WATCH_STATE_KEY, JSON.stringify({ pendingSince: checkedAt, problem, lastCheckedAt: checkedAt } satisfies SiteWatchState));
      return { checked: true, problem, outcome: "suspected" };
    }

    const lastAlertMs = state.alertedAt ? Date.parse(state.alertedAt) : 0;
    const alertNow = !state.down || !Number.isFinite(lastAlertMs) || now.getTime() - lastAlertMs >= SITE_WATCH_REALERT_MS;
    const next: SiteWatchState = {
      pendingSince: state.pendingSince ?? checkedAt,
      down: true,
      problem,
      alertedAt: alertNow ? checkedAt : state.alertedAt,
      lastCheckedAt: checkedAt,
    };
    await store.put(SITE_WATCH_STATE_KEY, JSON.stringify(next));
    if (alertNow) {
      const body =
        `The website check found a problem twice in a row: ${problem}.\n\n` +
        `First seen: ${next.pendingSince}. Checked again: ${checkedAt}.\n\n` +
        "Nothing was changed automatically from here. The GitHub watchdog redeploys the website when it runs; " +
        "you can also run \"Deploy GitHub Pages\" from the repository's Actions tab.";
      await d.notify("Website problem", `www.myairporttaxini.co.uk: ${problem}`).catch(() => undefined);
      await d.email("Website problem: www.myairporttaxini.co.uk", body).catch(() => undefined);
      return { checked: true, problem, outcome: state.down ? "reminded" : "alerted" };
    }
    return { checked: true, problem, outcome: "still_down" };
  } catch (error) {
    console.warn(JSON.stringify({ event: "site_watch_error", message: error instanceof Error ? error.message : "unknown" }));
    return { checked: false, problem: null, outcome: "skipped" };
  }
}
