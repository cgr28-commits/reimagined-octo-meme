/**
 * Social Media Centre, Stage 3 Step 1: READ-ONLY Facebook connection (owner approval 17 Dec 2026, "option B":
 * a personal Page key carrying only the approved permissions).
 *
 * - Off unless SOCIAL_FACEBOOK_READ = "1".
 * - Only GET requests, only to graph.facebook.com, only for the one Page in SOCIAL_FACEBOOK_PAGE_ID. Redirects are
 *   never followed, so the key cannot be sent anywhere else.
 * - The Page key (SOCIAL_FACEBOOK_PAGE_TOKEN) and the app's id/secret are Cloudflare secrets. They are never
 *   returned or logged. Every call carries appsecret_proof.
 * - Before anything is read, Meta is asked what the key is and what it may do (debug_token). The key is used only if
 *   ALL of these hold; otherwise nothing is read from the Page:
 *     1. it is valid and was made for this app;
 *     2. it is a Page key, for this Page (a personal-login key or a business system-user key is refused);
 *     3. every permission it carries is on FACEBOOK_ALLOWED_PERMISSIONS (an explicit list; nothing else passes);
 *     4. it has every permission the reads need;
 *     5. Meta confirms the login behind it was given this one Page only, not other Pages and not "all Pages".
 * - Nothing Meta writes in an error is passed on: only its error numbers, with wording written here.
 * - Separate from the WhatsApp integration: different secrets, different code, nothing shared.
 */
import {
  FACEBOOK_ALLOWED_PERMISSIONS, FACEBOOK_LOGIN_BASE_PERMISSION, SOCIAL_CHANNELS, cleanInstagramHandle,
  type ChannelStatus, type ConnectionState, type FacebookPostSummary,
} from "../shared/social-channels";

export const GRAPH_ORIGIN = "https://graph.facebook.com";
export const GRAPH_VERSION = "v25.0";
const TIMEOUT_MS = 8000;

export type FacebookReadEnv = {
  SOCIAL_FACEBOOK_READ?: string;
  SOCIAL_FACEBOOK_PAGE_ID?: string;
  SOCIAL_FACEBOOK_PAGE_TOKEN?: string;
  SOCIAL_FACEBOOK_APP_ID?: string;
  SOCIAL_FACEBOOK_APP_SECRET?: string;
  /** The business's Instagram handle (public). Recorded and compared only; nothing here connects to Instagram. */
  SOCIAL_INSTAGRAM_USERNAME?: string;
};
export type FetchLike = (input: string, init: { method: "GET"; redirect: "manual"; headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

export const facebookReadEnabled = (env: FacebookReadEnv) => env.SOCIAL_FACEBOOK_READ?.trim() === "1";

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** Meta's error numbers in plain words. Meta's own error text is never used: it can repeat what it was sent. */
function graphReason(status: number, code?: number, subcode?: number): string {
  const ref = code ? ` (Meta code ${code}${subcode ? `/${subcode}` : ""})` : status ? ` (HTTP ${status})` : "";
  const why =
    code === 190 ? "Meta did not accept the key"
    : code === 10 || (code !== undefined && code >= 200 && code < 300) ? "Meta says this key isn’t allowed to read that"
    : code === 4 || code === 17 || code === 32 || code === 613 ? "Meta is limiting requests for the moment"
    : code === 1 || code === 2 || status >= 500 ? "Meta had a temporary problem"
    : "Meta did not accept the request";
  return why + ref;
}

class GraphError extends Error {
  constructor(readonly status: number, readonly code: number | undefined, message: string) {
    super(message);
  }
}

/** The only way this module talks to Meta: a GET to graph.facebook.com. */
async function graphGet(path: string, params: Record<string, string>, token: string, appSecret: string, fetchImpl: FetchLike): Promise<any> {
  if (!/^\/[A-Za-z0-9_/]+$/.test(path)) throw new GraphError(0, undefined, "bad path");
  const url = new URL(`${GRAPH_ORIGIN}/${GRAPH_VERSION}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("appsecret_proof", await hmacHex(appSecret, token));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), { method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ctrl.signal });
  } catch {
    throw new GraphError(0, undefined, "Facebook could not be reached");
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || body?.error) throw new GraphError(res.status, num(body?.error?.code), graphReason(res.status, num(body?.error?.code), num(body?.error?.error_subcode)));
  return body;
}

const iso = (unix: unknown) => (typeof unix === "number" && unix > 0 ? new Date(unix * 1000).toISOString() : null);

/** Why Meta says a key is no longer valid, from the numbers it gives. */
function invalidReason(error: any): string {
  const code = num(error?.code);
  const sub = num(error?.subcode) ?? num(error?.error_subcode);
  const why =
    sub === 460 ? "Your Facebook password was changed after the key was made, which cancels it."
    : sub === 458 ? "The app’s access was removed from your Facebook account."
    : sub === 463 ? "The key has expired."
    : sub === 492 ? "The Facebook login that made the key no longer has a role on the Page."
    : sub === 459 || sub === 464 ? "Facebook wants you to log in and confirm your account before the key will work again."
    : "Meta says this key is no longer valid (cancelled, revoked or expired).";
  return `${why} A new read-only key is needed.${code ? ` (Meta code ${code}${sub ? `/${sub}` : ""})` : ""}`;
}

const list = (items: readonly string[]) => items.join(", ");
const pageScoped = (scope: string) => scope.startsWith("pages_");
/** A permission name as Meta writes them. Anything else is shown as a placeholder (and is refused: it is not on the list). */
const UNRECOGNISED = "(unrecognised)";
const permissionName = (value: unknown) => (typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : UNRECOGNISED);

type Verified = { ok: true; token: string; secret: string; pageId: string; status: ChannelStatus } | { ok: false; status: ChannelStatus };

/** Ask Meta what the stored key is and what it may do. Nothing is read from the Page unless this passes. */
export async function verifyFacebookKey(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<Verified> {
  const base = { channel: "facebook" as const, checkedAt: now.toISOString() };
  const refuse = (state: ConnectionState, message: string, key?: ChannelStatus["key"]): Verified => ({ ok: false, status: { ...base, state, message, ...(key ? { key } : {}) } });
  if (!facebookReadEnabled(env)) return refuse("switched-off", "The Facebook connection is switched off.");
  const pageId = env.SOCIAL_FACEBOOK_PAGE_ID?.trim() ?? "";
  const token = env.SOCIAL_FACEBOOK_PAGE_TOKEN?.trim() ?? "";
  const appId = env.SOCIAL_FACEBOOK_APP_ID?.trim() ?? "";
  const secret = env.SOCIAL_FACEBOOK_APP_SECRET?.trim() ?? "";
  if (!/^\d{5,25}$/.test(pageId) || !token || !/^\d{5,25}$/.test(appId) || !secret) return refuse("not-set-up", "No Facebook Page key is stored on Cloudflare yet.");

  let d: any;
  try {
    d = (await graphGet("/debug_token", { input_token: token }, `${appId}|${secret}`, secret, fetchImpl))?.data ?? {};
  } catch (e) {
    return refuse("error", `Couldn’t check the key with Meta: ${(e as Error).message}.`);
  }
  const granular: { scope: string; targets: string[] | null }[] = (Array.isArray(d.granular_scopes) ? d.granular_scopes : []).map((g: any) => ({
    scope: permissionName(g?.scope),
    targets: Array.isArray(g?.target_ids) ? g.target_ids.map(String) : null,
  }));
  // Everything the key carries, from both of Meta's lists.
  const scopes = [...new Set<string>([...(Array.isArray(d.scopes) ? d.scopes.map(permissionName) : []), ...granular.map((g) => g.scope)])];
  const required = SOCIAL_CHANNELS.facebook.readScopes;
  const type = String(d.type ?? "unknown");
  const key = {
    type,
    expiresAt: iso(d.expires_at),
    dataAccessExpiresAt: iso(d.data_access_expires_at),
    scopes,
    refusedScopes: scopes.filter((s) => !FACEBOOK_ALLOWED_PERMISSIONS.includes(s)),
    missingScopes: required.filter((s) => !scopes.includes(s)),
  };

  // 1. Valid, and made for this app.
  if (d.is_valid !== true) return refuse("invalid", invalidReason(d.error), key);
  if (String(d.app_id ?? "") !== appId) return refuse("invalid", "This key was made for a different Meta app.", key);
  // 2. A Page key, for this Page.
  if (type !== "PAGE") {
    const kind = type === "USER" ? "personal-login" : type === "SYSTEM_USER" ? "business system-user" : type.toLowerCase();
    return refuse("invalid", `This is a ${kind} key. Only the Page’s own key is accepted.`, key);
  }
  const profile = d.profile_id === undefined || d.profile_id === null ? "" : String(d.profile_id);
  if (!profile) return refuse("wrong-page", "Meta didn’t say which Page this key belongs to, so it is not used.", key);
  if (profile !== pageId) return refuse("wrong-page", "This key belongs to a different Facebook Page.", key);
  // 3. Nothing beyond the approved list.
  if (key.refusedScopes.length) {
    const only = key.refusedScopes.length === 1;
    const message =
      only && key.refusedScopes[0] === FACEBOOK_LOGIN_BASE_PERMISSION
        ? `This key carries ${FACEBOOK_LOGIN_BASE_PERMISSION}, which Meta adds to every key made by logging in to Facebook. It isn’t on your approved list (${list(FACEBOOK_ALLOWED_PERMISSIONS)}), so the key is not used.`
        : `This key carries ${list(key.refusedScopes)}, which ${only ? "isn’t" : "aren’t"} on your approved list (${list(FACEBOOK_ALLOWED_PERMISSIONS)}), so the key is not used.`;
    return refuse("too-broad", message, key);
  }
  // 4. Everything the reads need.
  if (key.missingScopes.length) return refuse("missing-permission", `The key is missing: ${list(key.missingScopes)}.`, key);
  // 5. The login behind the key was given this one Page, and Meta says so.
  for (const scope of scopes.filter(pageScoped)) {
    // Every entry Meta gives for the permission must name this Page and no other.
    const entries = granular.filter((g) => g.scope === scope);
    if (!entries.length) return refuse("too-broad", "Meta didn’t confirm which Pages the login behind this key was given, so the limit to your one Page couldn’t be checked and the key is not used.", key);
    for (const entry of entries) {
      if (!entry.targets) return refuse("too-broad", "The Facebook login behind this key was given all your Pages, including any added later. Make the key again and choose only My Airport Taxi NI.", key);
      const others = new Set(entry.targets.filter((id) => id !== pageId)).size;
      if (others || !entry.targets.includes(pageId)) {
        return refuse("too-broad", `The Facebook login behind this key was ${others ? `also given ${others} other Page${others === 1 ? "" : "s"}` : "not given this Page"}. Make the key again and choose only My Airport Taxi NI.`, key);
      }
    }
  }
  return { ok: true, token, secret, pageId, status: { ...base, state: "connected", message: "Connected, read-only. Meta confirms the key is limited to this one Page.", key } };
}

/** The Facebook connection alone: the key check, then the Page's name. Used by the dashboard and by the automatic check. */
async function facebookStatus(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike): Promise<{ v: Verified; status: ChannelStatus }> {
  const v = await verifyFacebookKey(env, now, fetchImpl);
  if (!v.ok) return { v, status: v.status };
  try {
    const p = await graphGet(`/${v.pageId}`, { fields: "id,name,link,followers_count" }, v.token, v.secret, fetchImpl);
    if (String(p.id) !== v.pageId) return { v, status: { ...v.status, state: "wrong-page", message: "This key opens a different Facebook Page." } };
    const page = { id: String(p.id), name: String(p.name ?? ""), ...(p.link ? { link: String(p.link) } : {}), ...(typeof p.followers_count === "number" ? { followers: p.followers_count } : {}) };
    return { v, status: { ...v.status, page } };
  } catch (e) {
    const gone = e instanceof GraphError && e.code === 190;
    return { v, status: { ...v.status, state: gone ? "invalid" : "error", message: `The key checked out, but the Page couldn’t be read: ${(e as Error).message}.` } };
  }
}
export async function facebookConnectionStatus(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ChannelStatus> {
  return (await facebookStatus(env, now, fetchImpl)).status;
}

/** Status for both channels. Instagram is designed for; it is only reported, never connected, in Step 1. */
export async function socialConnectionStatus(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ChannelStatus[]> {
  const { v, status: fb } = await facebookStatus(env, now, fetchImpl);
  const handle = cleanInstagramHandle(env.SOCIAL_INSTAGRAM_USERNAME);
  const named = handle ? `@${handle}` : "";
  const instagram: ChannelStatus = {
    channel: "instagram", state: "not-set-up",
    message: named ? `${named} is noted as your Instagram account. It isn’t connected yet. That is a later, separate step.` : "Planned for later. Nothing is connected.",
    ...(handle ? { account: handle } : {}), linked: { known: false }, checkedAt: now.toISOString(),
  };
  if (!v.ok || fb.state !== "connected") return [fb, instagram];
  // Instagram compatibility: ask (read-only) whether an Instagram professional account is linked. Without the
  // Instagram permission Meta may not say; that is reported as unknown, not as an error.
  try {
    const ig = await graphGet(`/${v.pageId}`, { fields: "instagram_business_account{id,username}" }, v.token, v.secret, fetchImpl);
    const acct = ig?.instagram_business_account;
    instagram.linked = acct?.id ? { known: true, id: String(acct.id), ...(acct.username ? { username: String(acct.username) } : {}) } : { known: true };
    const found = acct?.username ? String(acct.username).toLowerCase() : "";
    if (!acct?.id) instagram.message = named ? `${named} isn’t linked to your Facebook Page yet. It needs to be before it can be connected.` : "No Instagram account is linked to the Page yet.";
    else if (named && found && found !== handle) instagram.message = `Your Facebook Page is linked to a different Instagram account (@${found}), not ${named}.`;
    else instagram.message = `${named && found ? named : "An Instagram account"} is linked to your Facebook Page. Connecting it here is a later, separate step.`;
  } catch {
    instagram.message = named ? `${named} is noted as your Instagram account. Whether it is linked to your Page will show once Instagram is connected.` : "Planned for later. Whether an account is linked will show once Instagram is connected.";
  }
  return [fb, instagram];
}

/** Recent published posts and anything Facebook holds as scheduled. Read-only. */
export async function readFacebookPosts(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<{ status: ChannelStatus; published: FacebookPostSummary[]; scheduled: FacebookPostSummary[] | null; scheduledNote?: string }> {
  const v = await verifyFacebookKey(env, now, fetchImpl);
  if (!v.ok) return { status: v.status, published: [], scheduled: null };
  const map = (state: "published" | "scheduled") => (p: any): FacebookPostSummary => ({
    id: String(p.id),
    message: String(p.message ?? "").slice(0, 600),
    at: state === "scheduled" ? (iso(p.scheduled_publish_time) ?? String(p.created_time ?? "")) : String(p.created_time ?? ""),
    ...(p.permalink_url ? { url: String(p.permalink_url) } : {}),
    state,
  });
  let published: FacebookPostSummary[] = [];
  try {
    const r = await graphGet(`/${v.pageId}/published_posts`, { fields: "id,message,created_time,permalink_url", limit: "15" }, v.token, v.secret, fetchImpl);
    published = (Array.isArray(r?.data) ? r.data : []).map(map("published"));
  } catch (e) {
    return { status: { ...v.status, state: "error", message: `Couldn’t read the Page’s posts: ${(e as Error).message}.` }, published: [], scheduled: null };
  }
  // Meta may want a publishing permission to list scheduled posts. Step 1 never asks for one, so a refusal
  // here is expected and shown as "not available yet" rather than as a failure.
  try {
    const r = await graphGet(`/${v.pageId}/scheduled_posts`, { fields: "id,message,scheduled_publish_time", limit: "15" }, v.token, v.secret, fetchImpl);
    return { status: v.status, published, scheduled: (Array.isArray(r?.data) ? r.data : []).map(map("scheduled")) };
  } catch {
    return { status: v.status, published, scheduled: null, scheduledNote: "Facebook doesn’t show scheduled posts to a read-only key. They’ll appear once publishing is approved in a later step." };
  }
}
