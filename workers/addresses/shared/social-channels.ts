/**
 * Social Media Centre — channels (Stage 3 Step 1: read-only connection).
 *
 * One description per channel, so Instagram can be connected later without changing the screens or the
 * route shapes. Step 1 connects Facebook READ-ONLY with a personal Page key (owner decision, 17 Dec 2026:
 * "option B"). What a key may carry, which app it may come from and what may be read are explicit lists below.
 * Anything that is not on a list is refused.
 */
export type SocialChannel = "facebook" | "instagram";

/**
 * The ONLY permissions a Facebook key may carry. Anything else on a key means the key is refused and never used.
 * Adding a line needs the owner's separate approval, recorded beside it with the date.
 */
export const FACEBOOK_ALLOWED_PERMISSIONS: readonly string[] = [
  "pages_show_list", // approved by the owner 17 Dec 2026
  "pages_read_engagement", // approved by the owner 17 Dec 2026
  // Approved by the owner 17 Dec 2026 (19:15 UK): allowed, NOT required. Meta adds it to every key made through a
  // Facebook login and it cannot be removed. It names the login's name and profile picture. Nothing here ever
  // asks Meta for a person: see FACEBOOK_APPROVED_READS. Not retrieved, not stored, not displayed.
  "public_profile",
];
export const FACEBOOK_LOGIN_BASE_PERMISSION = "public_profile";

/**
 * The one Meta app whose keys this connection accepts (owner decision 17 Dec 2026: "use the separate Meta app
 * without existing publishing permissions"). It is the My Airport Taxi NI developer app that had never been used.
 * App ids are public. A key made for any other app, including the app used in the earlier connection test and the
 * WhatsApp test app, is refused.
 */
export const FACEBOOK_APP_ID = "1828952528073872";

/**
 * The ONLY things the reader may ask Meta for: the key check, and these reads of the configured Page, with exactly
 * these fields. Every one is about the Page. None is about a person, so the login's name, picture or id is never
 * requested. "{page}" is the configured Page id.
 */
export const FACEBOOK_APPROVED_READS: Readonly<Record<string, readonly string[]>> = {
  "/debug_token": [""],
  "/{page}": ["id,name,link,followers_count", "instagram_business_account{id,username}"],
  "/{page}/published_posts": ["id,message,created_time,permalink_url"],
  "/{page}/scheduled_posts": ["id,message,scheduled_publish_time"],
};

export type ChannelInfo = {
  label: string;
  /** Permissions a key must have for the read-only connection. */
  readScopes: readonly string[];
  /** Connectable in this stage? Instagram is designed for, not connected. */
  connectable: boolean;
};

export const SOCIAL_CHANNELS: Record<SocialChannel, ChannelInfo> = {
  facebook: { label: "Facebook", readScopes: ["pages_show_list", "pages_read_engagement"], connectable: true },
  // For later, with its own approval: a professional account linked to the Page, read-only first.
  instagram: { label: "Instagram", readScopes: ["instagram_basic"], connectable: false },
};

export const CONNECTION_STATES = ["switched-off", "not-set-up", "invalid", "too-broad", "missing-permission", "wrong-page", "posts-unreadable", "posts-empty", "error", "connected"] as const;
/**
 * switched-off: SOCIAL_FACEBOOK_READ is not "1".            not-set-up: no Page id or key stored on Cloudflare.
 * invalid: Meta says the key is not valid, or it is not a Page key.   too-broad: the key or the login behind it
 * covers more than the approved list or more than the one Page: refused, never used.
 * missing-permission: an approved permission is missing.    wrong-page: the key belongs to another Page.
 * posts-unreadable: the key and the Page are right, but Meta would not let the Page's published posts be read.
 * posts-empty: the key and the Page are right and Meta answered, but with no published posts at all. This Page has
 * posts, so that is treated as a warning to look into, never as healthy (owner instruction 17 Dec 2026, 19:52).
 * error: Meta could not be reached or answered unexpectedly. connected: read-only, verified, and a published post
 * could be read.
 */
export type ConnectionState = (typeof CONNECTION_STATES)[number];

export type ChannelStatus = {
  channel: SocialChannel;
  state: ConnectionState;
  message: string;
  page?: { id: string; name: string; link?: string; followers?: number };
  key?: {
    type: string;
    /** null = Meta gives no end date. */
    expiresAt: string | null;
    /** Meta's data-access date for the login behind the key, when it gives one (shown, never relied on). */
    dataAccessExpiresAt: string | null;
    scopes: string[];
    /** Carried by the key but not on the approved list. */
    refusedScopes: string[];
    missingScopes: string[];
  };
  /** Instagram only: the account the owner has named for the business (without the @). Recorded, not connected. */
  account?: string;
  /** Instagram only: whether the Facebook Page reports a linked Instagram professional account. */
  linked?: { known: boolean; id?: string; username?: string };
  checkedAt: string;
};

export type FacebookPostSummary = { id: string; message: string; at: string; url?: string; state: "published" | "scheduled" };

/** Plain-English label for the dashboard. */
export const CONNECTION_LABEL: Record<ConnectionState, string> = {
  "switched-off": "Off",
  "not-set-up": "Not connected",
  invalid: "Key not valid",
  "too-broad": "Key refused",
  "missing-permission": "Permission missing",
  "wrong-page": "Wrong Page",
  "posts-unreadable": "Can’t read posts",
  "posts-empty": "No posts returned",
  error: "Couldn’t check",
  connected: "Connected, read-only",
};

/** An Instagram handle as typed ("@MyAirportTaxiNI") to its plain form, or "" if it isn't a valid handle. */
export function cleanInstagramHandle(value: unknown): string {
  const handle = String(value ?? "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(handle) ? handle : "";
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Days left before a key runs out (null when there is no end date). */
export function daysLeft(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null;
  return Math.floor((Date.parse(iso) - now.getTime()) / DAY);
}

/* ------------------------------------------------------------------ automatic check and owner alert */

/** While the connection works it is checked this often; while it doesn't, on every hourly trigger. */
export const HEALTH_CHECK_EVERY_MS = 6 * HOUR;
/** Meta being unreachable is only reported after this many checks in a row, so a blip doesn't alert the owner. */
export const HEALTH_ERRORS_BEFORE_ALERT = 3;
/** A deadline (the key's end date or Meta's data-access deadline, whichever is earlier) is flagged this many days ahead. */
export const HEALTH_ENDING_DAYS = 14;
/** A phone notification that didn't get through is tried again this many times (hourly) while the email has. */
export const ALERT_PUSH_TRIES = 3;
/** After this many hourly tries with nothing delivered the alert is dropped. The dashboard still shows the state. */
export const ALERT_MAX_TRIES = 24;

export type AlertKind = "down" | "ending" | "restored";
/** title + short: the phone notification. subject + body: the email. */
export type ConnectionAlert = { kind: AlertKind; title: string; short: string; subject: string; body: string };
export type PendingAlert = ConnectionAlert & {
  raisedAt: string;
  push: boolean;
  email: boolean;
  tries: number;
  /** Set while one run is sending it, so a second run at the same moment doesn't send it too. */
  claimedAt?: string | null;
};
/** How long one run may hold an alert before another may take it over (a run that died mid-send). */
export const ALERT_CLAIM_MS = 10 * 60_000;

export type ConnectionHealth = {
  /** Result of the last automatic check. */
  state: ConnectionState;
  message: string;
  checkedAt: string;
  /** Has an automatic check ever found it working? Until then nobody is alerted: the owner is still setting it up. */
  everConnected: boolean;
  /** Automatic checks in a row that did not come back "connected". */
  failures: number;
  failingSince: string | null;
  /** What the owner has been told, or is being told, about the present situation. */
  alerted: "none" | "down" | "ending";
  /** The key's end date at the last check, if it has one. */
  expiresAt: string | null;
  /** Meta's data-access deadline for the login behind the key at the last check, if Meta gave one. */
  dataAccessExpiresAt: string | null;
  /** An alert that still has to reach the owner. A channel is marked only when it reports delivery. */
  pending: PendingAlert | null;
  /** The last alert that reached the owner, and how. */
  lastAlert: { kind: AlertKind; at: string; push: boolean; email: boolean } | null;
};

/** What the dashboard is told about the automatic check (the alert's wording stays on the server). */
export type ConnectionWatchSummary = {
  /** Is the automatic check running? Only while the connection is switched on. */
  on: boolean;
  everyHours: number;
  /** Where the email alert goes. */
  alertsTo: string;
  health: (Omit<ConnectionHealth, "pending"> & { pending: Pick<PendingAlert, "kind" | "raisedAt" | "push" | "email" | "tries"> | null }) | null;
};
export function connectionWatchSummary(on: boolean, alertsTo: string, health: ConnectionHealth | null): ConnectionWatchSummary {
  const p = health?.pending;
  return {
    on,
    everyHours: HEALTH_CHECK_EVERY_MS / HOUR,
    alertsTo,
    health: health ? { ...health, pending: p ? { kind: p.kind, raisedAt: p.raisedAt, push: p.push, email: p.email, tries: p.tries } : null } : null,
  };
}

export const CONNECTION_GUIDE_URL = "https://github.com/cgr28-commits/reimagined-octo-meme/blob/main/docs/social-media-centre-facebook-connection.md";

/** Is an automatic check due on this trigger? */
export function healthCheckDue(prev: ConnectionHealth | null, now: Date): boolean {
  if (!prev) return true;
  const age = now.getTime() - Date.parse(prev.checkedAt);
  if (!Number.isFinite(age) || age < 0) return true;
  // One minute of slack, so a trigger that fires a few seconds early still counts.
  return age >= (prev.state === "connected" ? HEALTH_CHECK_EVERY_MS : HOUR) - 60_000;
}

const ukDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
/** "17 December at 19:30", UK time. Built from two parts so every runtime words it the same way. */
export const ukMoment = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "Europe/London" })} at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/London" })}`;
};
const WHERE = "In your dashboard: More → Social Media Centre → Settings → Connections → Check connection.";
const UNAFFECTED = "Your Social Media Centre itself is unaffected: drafts, approvals and the calendar all still work. Nothing is published automatically, and nothing on Facebook has been changed.";

/** The earlier of the key's end date and Meta's data-access deadline, with which of the two it is. */
export function earliestDeadline(expiresAt: string | null | undefined, dataAccessExpiresAt: string | null | undefined): { at: string; kind: "key" | "data-access" } | null {
  const key = expiresAt && Number.isFinite(Date.parse(expiresAt)) ? expiresAt : null;
  const data = dataAccessExpiresAt && Number.isFinite(Date.parse(dataAccessExpiresAt)) ? dataAccessExpiresAt : null;
  if (key && (!data || Date.parse(key) <= Date.parse(data))) return { at: key, kind: "key" };
  return data ? { at: data, kind: "data-access" } : null;
}

function downAlert(state: ConnectionState, message: string, nowIso: string, failingSince: string): ConnectionAlert {
  const since = failingSince !== nowIso ? ` It has been failing since ${ukMoment(failingSince)}.` : "";
  if (state === "posts-unreadable") {
    return {
      kind: "down",
      title: "Facebook posts can’t be read",
      short: "The key still works, but your Page’s posts can’t be read. Open the Social Media Centre to check it.",
      subject: "Facebook connection can no longer read your Page’s posts",
      body: `Your dashboard’s read-only Facebook connection can no longer read the posts on your Page. It was checked on ${ukMoment(nowIso)}.${since}\n\nWhat the check found: ${CONNECTION_LABEL[state]}. ${message}\n\nThe key itself is still valid and still belongs to your Page.\n\n${UNAFFECTED}\n\nWhat to do: ${WHERE}\nIf it still can’t read posts, tell Claude what the card says. No permission will be added to fix this without your approval.\n\nYou’ll get one more message when it is working again.`,
    };
  }
  if (state === "posts-empty") {
    return {
      kind: "down",
      title: "Facebook returned no posts",
      short: "The key still works, but Facebook returned no posts for your Page. That is unexpected and needs a look.",
      subject: "Facebook connection: no posts came back for your Page",
      body: `Your dashboard’s read-only Facebook connection asked for your Page’s published posts and none came back. It was checked on ${ukMoment(nowIso)}.${since}\n\nWhat the check found: ${CONNECTION_LABEL[state]}. ${message}\n\nThe key itself is still valid and still belongs to your Page. Because your Page has posts, this is treated as a warning and not as a healthy connection.\n\n${UNAFFECTED}\n\nWhat to do: ${WHERE} Then tap Show recent Facebook posts.\nIf it still shows no posts, tell Claude what the card says so it can be looked into. No permission will be added to fix this without your approval.\n\nYou’ll get one more message when posts come back.`,
    };
  }
  return {
    kind: "down",
    title: "Facebook connection stopped working",
    short: `${CONNECTION_LABEL[state]}. Open the Social Media Centre to check it.`,
    subject: "Facebook connection has stopped working",
    body: `Your dashboard’s read-only Facebook connection has stopped working. It was checked on ${ukMoment(nowIso)}.${since}\n\nWhat the check found: ${CONNECTION_LABEL[state]}. ${message}\n\n${UNAFFECTED}\n\nWhat to do: ${WHERE}\nIf it still isn’t working, make a new key by following the set-up guide:\n${CONNECTION_GUIDE_URL}\n\nYou’ll get one more message when it is working again.`,
  };
}
function endingAlert(deadline: { at: string; kind: "key" | "data-access" }, left: number): ConnectionAlert {
  const when = left <= 0 ? "today" : left === 1 ? "tomorrow" : `in ${left} days`;
  const date = ukDate(deadline.at);
  if (deadline.kind === "data-access") {
    return {
      kind: "ending",
      title: "Facebook data-access deadline",
      short: `Meta’s data-access deadline for the connection is ${when} (${date}). Details are in the email.`,
      subject: `Facebook connection: Meta’s data-access deadline is ${date}`,
      body: `Meta has put a data-access deadline on the login behind your dashboard’s read-only Facebook connection: ${date} (${when}).\n\nIt is still working now. After that date Meta may stop letting the key read your Page until you log in to Facebook again for this app. Meta lists both permissions on the key among those that don’t expire, so the date may pass with no effect. To be certain, make a new key before then by following the set-up guide (about 20 minutes):\n${CONNECTION_GUIDE_URL}\n\nIf you leave it and the connection does stop, you’ll be told at the next check.\n\n${UNAFFECTED}`,
    };
  }
  return {
    kind: "ending",
    title: "Facebook key ends soon",
    short: `The key ends ${when} (${date}). A new one is needed before then.`,
    subject: `Facebook key ends on ${date}`,
    body: `The key behind your dashboard’s read-only Facebook connection has an end date: ${date} (${when}).\n\nIt is still working now. A key made by following the whole set-up guide has no end date, so this usually means the “extend” step was missed. To keep the connection working, make a new key before then:\n${CONNECTION_GUIDE_URL}\n\n${UNAFFECTED}`,
  };
}
function restoredAlert(nowIso: string): ConnectionAlert {
  return {
    kind: "restored",
    title: "Facebook connection working again",
    short: "The read-only connection to your Facebook Page is working again.",
    subject: "Facebook connection is working again",
    body: `Your dashboard’s read-only Facebook connection was checked on ${ukMoment(nowIso)} and is working again.\n\nNothing else has changed. It still can’t post, edit or delete anything.`,
  };
}

/**
 * Decide what to record, and whether to tell the owner, after one automatic check.
 * - Stops working (revoked, no longer valid, refused, wrong Page, key removed, posts no longer readable): one alert,
 *   at the first failed check.
 * - Meta can't be reached: one alert, only after HEALTH_ERRORS_BEFORE_ALERT checks in a row.
 * - A deadline: one alert HEALTH_ENDING_DAYS days before the EARLIER of the key's end date and Meta's data-access
 *   deadline, when Meta supplies either.
 * - Working again after a "stopped" alert: one alert.
 * Nothing is sent before the connection has worked once.
 */
export function nextConnectionHealth(
  prev: ConnectionHealth | null,
  status: { state: ConnectionState; message: string; expiresAt: string | null; dataAccessExpiresAt?: string | null },
  now: Date,
): { health: ConnectionHealth; alert: ConnectionAlert | null } {
  const nowIso = now.toISOString();
  const expiresAt = status.expiresAt ?? null;
  const dataAccessExpiresAt = status.dataAccessExpiresAt ?? null;
  const carried = { pending: prev?.pending ?? null, lastAlert: prev?.lastAlert ?? null };
  let alert: ConnectionAlert | null = null;
  let health: ConnectionHealth;

  if (status.state === "connected") {
    const deadline = earliestDeadline(expiresAt, dataAccessExpiresAt);
    const left = deadline ? daysLeft(deadline.at, now) : null;
    // A deadline that has already passed while the connection still works needs no warning.
    const ending = deadline !== null && left !== null && left >= 0 && left <= HEALTH_ENDING_DAYS;
    if (prev?.alerted === "down") alert = restoredAlert(nowIso);
    else if (ending && prev?.alerted !== "ending") alert = endingAlert(deadline, left);
    // If "working again" is going out now, a deadline notice (when one is due) follows at the next check.
    const alerted = ending && alert?.kind !== "restored" ? "ending" : "none";
    health = { state: "connected", message: status.message, checkedAt: nowIso, everConnected: true, failures: 0, failingSince: null, alerted, expiresAt, dataAccessExpiresAt, ...carried };
  } else {
    const wasFailing = prev !== null && prev.state !== "connected";
    const failures = (wasFailing ? prev.failures : 0) + 1;
    const failingSince = wasFailing && prev.failingSince ? prev.failingSince : nowIso;
    const everConnected = prev?.everConnected ?? false;
    const certain = status.state !== "error";
    const already = prev?.alerted === "down";
    const tell = everConnected && !already && (certain || failures >= HEALTH_ERRORS_BEFORE_ALERT);
    if (tell) alert = downAlert(status.state, status.message, nowIso, failingSince);
    health = { state: status.state, message: status.message, checkedAt: nowIso, everConnected, failures, failingSince, alerted: tell || already ? "down" : (prev?.alerted ?? "none"), expiresAt, dataAccessExpiresAt, ...carried };
  }

  if (alert) {
    // Recovered before "it stopped" reached the owner on any channel: there is nothing to report.
    if (alert.kind === "restored" && health.pending?.kind === "down" && !health.pending.push && !health.pending.email) {
      health.pending = null;
      alert = null;
    } else {
      health.pending = { ...alert, raisedAt: nowIso, push: false, email: false, tries: 0 };
    }
  }
  return { health, alert };
}

/** Take the pending alert for sending. A second run arriving within ALERT_CLAIM_MS gets nothing. */
export function claimPendingAlert(health: ConnectionHealth | null, now: Date): { health: ConnectionHealth | null; pending: PendingAlert | null } {
  const p = health?.pending;
  if (!health || !p) return { health, pending: null };
  const heldFor = p.claimedAt ? now.getTime() - Date.parse(p.claimedAt) : Number.POSITIVE_INFINITY;
  if (Number.isFinite(heldFor) && heldFor >= 0 && heldFor < ALERT_CLAIM_MS) return { health, pending: null };
  const pending = { ...p, claimedAt: now.toISOString() };
  return { health: { ...health, pending }, pending };
}

/** Record which channels delivered the pending alert. It stays pending until it has got through (see the limits above). */
export function afterAlertDelivery(health: ConnectionHealth | null, result: { raisedAt: string; push: boolean; email: boolean }, now: Date): ConnectionHealth | null {
  const p = health?.pending;
  if (!health || !p || p.raisedAt !== result.raisedAt) return health; // a newer alert has replaced it
  const push = p.push || result.push;
  const email = p.email || result.email;
  const tries = p.tries + 1;
  const done = (email && (push || tries >= ALERT_PUSH_TRIES)) || tries >= ALERT_MAX_TRIES;
  if (!done) return { ...health, pending: { ...p, push, email, tries, claimedAt: null } };
  return { ...health, pending: null, lastAlert: push || email ? { kind: p.kind, at: now.toISOString(), push, email } : health.lastAlert };
}
