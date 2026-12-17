/**
 * Automatic check of the read-only Facebook connection, with an owner alert (owner request, 17 Dec 2026:
 * "Include a notification if the connection expires, is revoked or stops working").
 *
 * Meta does not tell anyone when a key stops working, so the Worker's hourly trigger asks:
 *   - while the connection works, every 6 hours; while it doesn't, every hour;
 *   - each check is three GET requests to Meta through social-facebook-read.ts, so every rule there applies: what
 *     the key is; the Page's name; and one published post, to prove posts can still be read (owner request,
 *     17 Dec 2026, 19:18). The post's content is thrown away: only "it could be read" or "it couldn't" is kept.
 *     Scheduled posts and Instagram are not part of the check. Nothing is ever written to Facebook;
 *   - the result, and whether the owner has been told, are kept in the Social Centre's own storage;
 *   - the owner gets a phone notification and an email when it stops working (including when posts can no longer
 *     be read), 14 days before the earlier of the key's end date and Meta's data-access deadline when Meta gives
 *     either, and when it is working again. Once each: there are no hourly reminders;
 *   - a channel counts as sent only when it reports delivery. One that failed is tried again at the next hourly run.
 *
 * Inert unless the Social Media Centre AND the Facebook connection are both switched on. It does not run on
 * staging: the Worker's scheduled handler returns early there.
 */
import { BUSINESS_MAILBOX } from "../shared/business-email";
import { healthCheckDue, type AlertKind, type ConnectionHealth, type ConnectionState, type PendingAlert } from "../shared/social-channels";
import { notifyOwnerPush, type OwnerPushEnv } from "./owner-push";
import { deliveredResult } from "./site-watch";
import { SOCIAL_STORE, type HealthOp } from "./social-centre-do";
import { facebookConnectionStatus, facebookReadEnabled, type FacebookReadEnv, type FetchLike } from "./social-facebook-read";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";

/** The hourly trigger in wrangler.toml. */
export const SOCIAL_WATCH_CRON = "30 * * * *";
/** A tapped notification opens the dashboard's More tab, where the Social Media Centre is listed. */
export const SOCIAL_WATCH_PUSH_URL = "/owner/?ui=mobile#more";

export type SocialWatchEnv = FacebookReadEnv &
  OwnerPushEnv &
  WorkerEmailEnv & {
    SOCIAL_CENTRE_ENABLED?: string;
    SOCIAL_CENTRE?: DurableObjectNamespace;
    BOOKING_NOTIFICATION_EMAIL?: string;
    BOOKING_TO_EMAIL?: string;
  };

export const socialWatchEnabled = (env: SocialWatchEnv) => env.SOCIAL_CENTRE_ENABLED?.trim() === "1" && Boolean(env.SOCIAL_CENTRE) && facebookReadEnabled(env);
/** The same address the other owner alerts use. */
export const socialAlertAddress = (env: Pick<SocialWatchEnv, "BOOKING_NOTIFICATION_EMAIL" | "BOOKING_TO_EMAIL">) =>
  env.BOOKING_NOTIFICATION_EMAIL?.trim() || env.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX;

/** What the Social Centre store answers to the connection-check requests. */
export type HealthReply = { status: number; body: { health?: ConnectionHealth | null; alert?: AlertKind | null; pending?: PendingAlert | null } };
export type SocialWatchDeps = {
  fetchImpl?: FetchLike;
  store?: (op: HealthOp) => Promise<HealthReply>;
  notify?: (title: string, body: string) => Promise<unknown>;
  email?: (subject: string, body: string) => Promise<unknown>;
};
export type SocialWatchResult = {
  outcome: "off" | "not-due" | "checked" | "failed";
  state?: ConnectionState;
  /** The alert this run raised, if any. */
  alert?: AlertKind | null;
  /** Which channels delivered on this run. */
  delivered?: { push: boolean; email: boolean };
};

function defaultDeps(env: SocialWatchEnv): Required<SocialWatchDeps> {
  return {
    fetchImpl: (input, init) => fetch(input, init),
    store: async (op) => {
      const stub = env.SOCIAL_CENTRE!.get(env.SOCIAL_CENTRE!.idFromName(SOCIAL_STORE));
      const r = await stub.fetch("https://social-centre.invalid/", { method: "POST", body: JSON.stringify(op) });
      return { status: r.status, body: (await r.json()) as HealthReply["body"] };
    },
    // Sent whatever the notification switches say: those cover business events, and the owner asked for this alert.
    notify: (title, body) =>
      notifyOwnerPush(env, { category: "messages", title, body: body.slice(0, 140), url: SOCIAL_WATCH_PUSH_URL, tag: "social-connection" }, fetch, { ignorePrefs: true }),
    email: (subject, body) => trySendOwnerOperationalEmail(env, { to: socialAlertAddress(env), subject, body }),
  };
}

const attempt = async (send: () => Promise<unknown>): Promise<boolean> => {
  try {
    return deliveredResult(await send());
  } catch {
    return false;
  }
};

/** Called from the Worker's hourly trigger. Never throws. */
export async function runSocialConnectionWatch(env: SocialWatchEnv, now: Date, deps: SocialWatchDeps = {}): Promise<SocialWatchResult> {
  if (!socialWatchEnabled(env)) return { outcome: "off" };
  const d = { ...defaultDeps(env), ...deps };
  const at = now.toISOString();
  try {
    let health = (await d.store({ op: "health-get" })).body.health ?? null;
    let alert: AlertKind | null = null;
    const due = healthCheckDue(health, now);
    if (due) {
      const status = await facebookConnectionStatus(env, now, d.fetchImpl);
      const saved = await d.store({ op: "health-apply", status: { state: status.state, message: status.message, expiresAt: status.key?.expiresAt ?? null, dataAccessExpiresAt: status.key?.dataAccessExpiresAt ?? null }, at });
      if (saved.status !== 200 || !saved.body.health) throw new Error("the result could not be saved");
      health = saved.body.health;
      alert = saved.body.alert ?? null;
    }
    const outcome = due ? "checked" : "not-due";
    if (!health?.pending) return { outcome, state: health?.state, alert };

    // Something is owed to the owner: a new alert, or one a channel failed to deliver last time.
    const p = (await d.store({ op: "health-claim", at })).body.pending ?? null;
    if (!p) return { outcome, state: health.state, alert };
    const push = p.push ? false : await attempt(() => d.notify(p.title, p.short));
    const email = p.email ? false : await attempt(() => d.email(p.subject, p.body));
    await d.store({ op: "health-delivered", raisedAt: p.raisedAt, push, email, at });
    if (!push && !email && !p.push && !p.email) console.warn(JSON.stringify({ event: "social_connection_alert_undelivered", kind: p.kind, tries: p.tries + 1 }));
    return { outcome, state: health.state, alert, delivered: { push, email } };
  } catch (error) {
    console.warn(JSON.stringify({ event: "social_connection_watch_failed", message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
    return { outcome: "failed" };
  }
}
