/**
 * Social Media Centre, Stage 3 Step 1: READ-ONLY Facebook connection (owner approval 17 Dec 2026).
 *
 * - Off unless SOCIAL_FACEBOOK_READ = "1".
 * - Only GET requests, only to graph.facebook.com, only for the one Page in SOCIAL_FACEBOOK_PAGE_ID.
 * - The Page key (SOCIAL_FACEBOOK_PAGE_TOKEN) and the app's id/secret are Cloudflare secrets. They are never
 *   returned, logged or put in a URL that is shown anywhere. Every call carries appsecret_proof.
 * - Before anything is read, Meta is asked what the key can do (debug_token). A key that can publish,
 *   advertise or message is REFUSED and never used. A key that can't be verified is not used either.
 * - business_management (which Meta's documentation requires on business system-user keys) is refused too,
 *   unless SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE = "1" (owner approval) AND the key is a system-user key.
 * - Separate from the WhatsApp integration: different secrets, different code, nothing shared.
 */
import { SOCIAL_CHANNELS, SYSTEM_USER_EXTRA_SCOPE, cleanInstagramHandle, isWriteScope, type ChannelStatus, type FacebookPostSummary } from "../shared/social-channels";

export const GRAPH_ORIGIN = "https://graph.facebook.com";
export const GRAPH_VERSION = "v25.0";
const TIMEOUT_MS = 8000;

export type FacebookReadEnv = {
  SOCIAL_FACEBOOK_READ?: string;
  SOCIAL_FACEBOOK_PAGE_ID?: string;
  SOCIAL_FACEBOOK_PAGE_TOKEN?: string;
  SOCIAL_FACEBOOK_APP_ID?: string;
  SOCIAL_FACEBOOK_APP_SECRET?: string;
  /** "1" only with the owner's approval: accept business_management on a system-user key (Meta requires it there). */
  SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE?: string;
  /** The business's Instagram handle (public). Recorded and compared only; nothing here connects to Instagram. */
  SOCIAL_INSTAGRAM_USERNAME?: string;
};
type FetchLike = (input: string, init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

export const facebookReadEnabled = (env: FacebookReadEnv) => env.SOCIAL_FACEBOOK_READ?.trim() === "1";

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
    res = await fetchImpl(url.toString(), { method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: ctrl.signal });
  } catch {
    throw new GraphError(0, undefined, "Facebook could not be reached.");
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as any;
  // Meta's error text never contains the key, but only its code and a short reason are kept anyway.
  if (!res.ok || body?.error) throw new GraphError(res.status, body?.error?.code, String(body?.error?.message ?? `HTTP ${res.status}`).slice(0, 160));
  return body;
}

const iso = (unix: unknown) => (typeof unix === "number" && unix > 0 ? new Date(unix * 1000).toISOString() : null);

type Verified = { ok: true; token: string; secret: string; pageId: string; status: ChannelStatus } | { ok: false; status: ChannelStatus };

/** Ask Meta what the stored key is and what it may do. Nothing is read from the Page unless this passes. */
export async function verifyFacebookKey(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<Verified> {
  const base = { channel: "facebook" as const, checkedAt: now.toISOString() };
  if (!facebookReadEnabled(env)) return { ok: false, status: { ...base, state: "switched-off", message: "The Facebook connection is switched off." } };
  const pageId = env.SOCIAL_FACEBOOK_PAGE_ID?.trim() ?? "";
  const token = env.SOCIAL_FACEBOOK_PAGE_TOKEN?.trim() ?? "";
  const appId = env.SOCIAL_FACEBOOK_APP_ID?.trim() ?? "";
  const secret = env.SOCIAL_FACEBOOK_APP_SECRET?.trim() ?? "";
  if (!/^\d{5,25}$/.test(pageId) || !token || !/^\d{5,25}$/.test(appId) || !secret) {
    return { ok: false, status: { ...base, state: "not-set-up", message: "No Facebook Page key is stored on Cloudflare yet." } };
  }
  let d: any;
  try {
    d = (await graphGet("/debug_token", { input_token: token }, `${appId}|${secret}`, secret, fetchImpl))?.data ?? {};
  } catch (e) {
    return { ok: false, status: { ...base, state: "error", message: `Couldn’t check the key with Meta: ${(e as Error).message}` } };
  }
  const scopes: string[] = Array.isArray(d.scopes) ? d.scopes.map(String) : [];
  const required = SOCIAL_CHANNELS.facebook.readScopes;
  const type = String(d.type ?? "unknown");
  const approvedScopes: string[] = type === "SYSTEM_USER" && env.SOCIAL_FACEBOOK_ALLOW_BUSINESS_SCOPE?.trim() === "1" ? scopes.filter((s) => s === SYSTEM_USER_EXTRA_SCOPE) : [];
  const key = {
    type,
    expiresAt: iso(d.expires_at),
    dataAccessExpiresAt: iso(d.data_access_expires_at),
    scopes,
    refusedScopes: scopes.filter((s) => isWriteScope(s) && !approvedScopes.includes(s)),
    missingScopes: required.filter((s) => !scopes.includes(s)),
    approvedScopes,
  };
  if (!d.is_valid) return { ok: false, status: { ...base, state: "invalid", message: "Meta says this key is no longer valid. A new read-only key is needed.", key } };
  if (String(d.app_id ?? "") !== appId) return { ok: false, status: { ...base, state: "invalid", message: "This key was made for a different Meta app.", key } };
  if (key.refusedScopes.length) {
    const onlyBusiness = type === "SYSTEM_USER" && key.refusedScopes.length === 1 && key.refusedScopes[0] === SYSTEM_USER_EXTRA_SCOPE;
    const message = onlyBusiness
      ? `This system-user key carries ${SYSTEM_USER_EXTRA_SCOPE}. Meta asks for that on system-user keys, but it is more than read-only and hasn’t been approved for this dashboard, so the key is not used.`
      : `This key can do more than read (${key.refusedScopes.join(", ")}), so it is not used. Make a key with read-only permissions.`;
    return { ok: false, status: { ...base, state: "too-broad", message, key } };
  }
  if (key.type !== "PAGE" && key.type !== "SYSTEM_USER") return { ok: false, status: { ...base, state: "invalid", message: `This is a ${key.type.toLowerCase()} key; a Page key is needed.`, key } };
  if (key.type === "PAGE" && d.profile_id && String(d.profile_id) !== pageId) return { ok: false, status: { ...base, state: "wrong-page", message: "This key belongs to a different Facebook Page.", key } };
  if (key.missingScopes.length) return { ok: false, status: { ...base, state: "missing-permission", message: `The key is missing: ${key.missingScopes.join(", ")}.`, key } };
  let pageToken = token;
  if (key.type === "SYSTEM_USER") {
    // A business "system user" key (Meta's recommended non-expiring key) reads a Page through that Page's own
    // key, which Meta hands back on a read. It stays in memory for this request only.
    try {
      const p = await graphGet(`/${pageId}`, { fields: "access_token" }, token, secret, fetchImpl);
      pageToken = typeof p?.access_token === "string" ? p.access_token : "";
    } catch {
      pageToken = "";
    }
    if (!pageToken) {
      const hint = scopes.includes(SYSTEM_USER_EXTRA_SCOPE) ? "" : ` Meta’s documentation also says a system-user key needs ${SYSTEM_USER_EXTRA_SCOPE}.`;
      return { ok: false, status: { ...base, state: "wrong-page", message: `Meta didn’t let this key open the My Airport Taxi NI Page. Check the Page is assigned to the system user.${hint}`, key } };
    }
  }
  const message = approvedScopes.length ? `Connected. The dashboard only reads. The key also carries ${approvedScopes.join(", ")}, which you approved because Meta requires it for system-user keys.` : "Connected, read-only.";
  return { ok: true, token: pageToken, secret, pageId, status: { ...base, state: "connected", message, key } };
}

/** Status for both channels. Instagram is designed for; it is only reported, never connected, in Step 1. */
export async function socialConnectionStatus(env: FacebookReadEnv, now: Date, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ChannelStatus[]> {
  const v = await verifyFacebookKey(env, now, fetchImpl);
  const handle = cleanInstagramHandle(env.SOCIAL_INSTAGRAM_USERNAME);
  const named = handle ? `@${handle}` : "";
  const instagram: ChannelStatus = {
    channel: "instagram", state: "not-set-up",
    message: named ? `${named} is noted as your Instagram account. It isn’t connected yet. That is a later, separate step.` : "Planned for later. Nothing is connected.",
    ...(handle ? { account: handle } : {}), linked: { known: false }, checkedAt: now.toISOString(),
  };
  if (!v.ok) return [v.status, instagram];
  const fb = v.status;
  try {
    const p = await graphGet(`/${v.pageId}`, { fields: "id,name,link,followers_count" }, v.token, v.secret, fetchImpl);
    if (String(p.id) !== v.pageId) return [{ ...fb, state: "wrong-page", message: "This key opens a different Facebook Page." }, instagram];
    fb.page = { id: String(p.id), name: String(p.name ?? ""), ...(p.link ? { link: String(p.link) } : {}), ...(typeof p.followers_count === "number" ? { followers: p.followers_count } : {}) };
  } catch (e) {
    return [{ ...fb, state: "error", message: `The key checked out, but the Page couldn’t be read: ${(e as Error).message}` }, instagram];
  }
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
    return { status: { ...v.status, state: "error", message: `Couldn’t read the Page’s posts: ${(e as Error).message}` }, published: [], scheduled: null };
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
