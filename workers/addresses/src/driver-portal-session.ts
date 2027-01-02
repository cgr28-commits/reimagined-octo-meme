import {
  COMPANY_SESSION_PREFIX,
  createPortalToken,
  DRIVER_PORTAL_COOKIE,
  isPortalLinkToken,
  isPortalSessionToken,
  PORTAL_LINK_PREFIX,
  PORTAL_LINK_TTL_SECONDS,
  PORTAL_SESSION_PREFIX,
  PORTAL_SESSION_TTL_SECONDS,
} from "../shared/driver-portal-access";
import { COMPANY_KEY_PREFIX, companyDriverKeyId, companyDriverName, resolveDriverSession, type DriverAuthEnv, type DriverSession } from "./driver-auth";

export type PortalIdentity = {
  profileKey: string;
  driverName: string;
};

type PortalLinkRecord = PortalIdentity & {
  expiresAt: string;
};

type PortalSessionRecord = PortalIdentity & {
  expiresAt: string;
  /** Signed in with the company driver key: no saved profile, so profileKey is empty. */
  company?: true;
};

function linkKey(token: string): string {
  return `driver-portal-link:${token.trim()}`;
}

function sessionKey(token: string): string {
  return `driver-portal-session:${token.trim()}`;
}

function stillValid(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const time = Date.parse(expiresAt);
  return Number.isFinite(time) && time > Date.now();
}

export async function createDriverPortalLink(
  store: KVNamespace,
  identity: PortalIdentity,
): Promise<string> {
  const token = createPortalToken(PORTAL_LINK_PREFIX);
  const record: PortalLinkRecord = {
    profileKey: identity.profileKey.trim().toLowerCase(),
    driverName: identity.driverName.trim(),
    expiresAt: new Date(Date.now() + PORTAL_LINK_TTL_SECONDS * 1000).toISOString(),
  };
  await store.put(linkKey(token), JSON.stringify(record), {
    expirationTtl: PORTAL_LINK_TTL_SECONDS,
  });
  return token;
}

/**
 * Exchange the My Jobs email link for a driver session. The link keeps working until
 * it expires (14 days), so a driver who opens it again — another browser, the mail
 * app's own browser, a new phone — is not locked out of their jobs.
 */
/* ---------- Driver App sessions with opt-in "Remember me" (owner, 30 Dec 2026) ---------- */

/** Minimal D1 surface used here (matches Cloudflare D1 and the SQLite test harness). */
export interface SessionDb {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<unknown>;
    };
  };
}

export type PortalSessionOptions = {
  /** DRIVER_DB. With it, new sessions live in D1 (instant revocation); without it, the legacy KV path. */
  db?: SessionDb;
  /** Only an explicit `true` remembers the device. */
  remember?: boolean;
  now?: () => Date;
  /** companyDriverKeyId() now. A company-key session made with any other key has ended. */
  companyKeyId?: string | null;
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Not remembered: one 12-hour session, never renewed. */
export const APP_SESSION_SHORT_MS = 12 * HOUR_MS;
/** Remembered: 30 days from the last renewal. */
export const APP_SESSION_REMEMBER_MS = 30 * DAY_MS;
/** Remembered sessions are never kept past 90 days from sign-in. */
export const APP_SESSION_ABSOLUTE_MS = 90 * DAY_MS;
/** A remembered session in use is renewed at most once a day. */
export const APP_SESSION_RENEW_AFTER_MS = DAY_MS;

type AppSessionRow = {
  profile_key: string;
  driver_name: string;
  remember: number;
  renewed_at: string;
  expires_at: string;
  absolute_expires_at: string;
  revoked_at: string | null;
};

/** The session database couldn't be reached: refuse and ask the driver to try again. */
export class SessionStoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Driver session store unavailable");
    this.name = "SessionStoreUnavailableError";
    void cause; // never logged: it could carry query values
  }
}

/** Rows changed by a D1 (`meta.changes`) or SQLite (`changes`) run() result. */
function changedRows(result: unknown): number | null {
  const r = result as { meta?: { changes?: number }; changes?: number } | null;
  const n = r?.meta?.changes ?? r?.changes;
  return typeof n === "number" ? n : null;
}

async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stores one Driver App session, by hash only. Returns when it ends. */
async function saveAppSession(
  db: SessionDb,
  s: { sessionToken: string; profileKey: string; driverName: string; remember: boolean; now: Date },
): Promise<string> {
  const absolute = new Date(s.now.getTime() + (s.remember ? APP_SESSION_ABSOLUTE_MS : APP_SESSION_SHORT_MS));
  const expires = new Date(
    Math.min(s.now.getTime() + (s.remember ? APP_SESSION_REMEMBER_MS : APP_SESSION_SHORT_MS), absolute.getTime()),
  );
  try {
    await db
      .prepare(
        "INSERT INTO driver_app_sessions (token_hash, profile_key, driver_name, remember, created_at, renewed_at, expires_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await hashSessionToken(s.sessionToken),
        s.profileKey,
        s.driverName,
        s.remember ? 1 : 0,
        s.now.toISOString(),
        s.now.toISOString(),
        expires.toISOString(),
        absolute.toISOString(),
      )
      .run();
  } catch (error) {
    throw new SessionStoreUnavailableError(error);
  }
  return expires.toISOString();
}

/**
 * "Remember me" after signing in with the company driver key (#1471). The key is checked exactly as it is for any other
 * request, then swapped for a random session, so the key itself is never kept on the device. The session is the same
 * company driver the key is: never the owner, and never a saved driver.
 */
export async function rememberCompanyDriver(
  request: Request,
  env: DriverAuthEnv,
  options: { db: SessionDb; now?: () => Date },
): Promise<{ kind: "invalid" } | { kind: "owner-key" } | { kind: "unavailable" } | { kind: "ok"; sessionToken: string; driverName: string; expiresAt: string }> {
  // Only the header: never a key in the address, or an owner header passed off as a driver's.
  const key = request.headers.get("X-Driver-Key")?.trim();
  if (!key) return { kind: "invalid" };
  const session = resolveDriverSession(new Request("https://driver.invalid/", { headers: { "X-Driver-Key": key } }), env);
  if (!session.authorized) return { kind: "invalid" };
  if (session.role === "owner") return { kind: "owner-key" };
  const keyId = await companyDriverKeyId(env);
  if (!keyId) return { kind: "unavailable" };
  const sessionToken = createPortalToken(COMPANY_SESSION_PREFIX);
  const driverName = companyDriverName(env);
  const expiresAt = await saveAppSession(options.db, {
    sessionToken, profileKey: keyId, driverName, remember: true, now: (options.now ?? (() => new Date()))(),
  });
  return { kind: "ok", sessionToken, driverName, expiresAt };
}

/** Owner control: ends every remembered sign-in made with the company driver key. */
export async function revokeCompanyKeySessions(db: SessionDb, now: Date = new Date()): Promise<{ revoked: number }> {
  const at = now.toISOString();
  const result = await db
    .prepare(
      "UPDATE driver_app_sessions SET revoked_at = ? WHERE substr(profile_key, 1, ?) = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
    )
    .bind(at, COMPANY_KEY_PREFIX.length, COMPANY_KEY_PREFIX, at, at)
    .run();
  return { revoked: changedRows(result) ?? 0 };
}

export async function exchangeDriverPortalLink(
  store: KVNamespace,
  accessToken: string,
  options: PortalSessionOptions = {},
): Promise<{ sessionToken: string; driverName: string; profileKey: string; expiresAt: string; remember: boolean } | null> {
  const token = accessToken.trim();
  if (!isPortalLinkToken(token)) {
    return null;
  }
  const record = await store.get<PortalLinkRecord>(linkKey(token), "json");
  if (!record || !stillValid(record.expiresAt) || !record.profileKey?.trim()) {
    return null;
  }

  if (record.profileKey.trim().toLowerCase().startsWith(COMPANY_KEY_PREFIX)) {
    return null; // Reserved for the company driver key.
  }

  const sessionToken = createPortalToken(PORTAL_SESSION_PREFIX);
  const rememberRequested = options.remember === true;
  if (options.db) {
    const now = (options.now ?? (() => new Date()))();
    const remember = options.remember === true;
    const profileKey = record.profileKey.trim().toLowerCase();
    const driverName = record.driverName?.trim() || "Driver";
    // No quiet fallback to longer-lived, slower-to-revoke KV storage: on an error the caller refuses and the
    // driver tries again. Older KV sessions that already exist are still honoured (see the read).
    const expiresAt = await saveAppSession(options.db, { sessionToken, profileKey, driverName, remember, now });
    return { sessionToken, driverName, profileKey, expiresAt, remember };
  }
  // Without a session database (tests and unconfigured Workers only): the original KV session.
  void rememberRequested;
  const ttlSeconds = PORTAL_SESSION_TTL_SECONDS;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const session: PortalSessionRecord = {
    profileKey: record.profileKey.trim().toLowerCase(),
    driverName: record.driverName?.trim() || "Driver",
    expiresAt,
  };
  await store.put(sessionKey(sessionToken), JSON.stringify(session), {
    expirationTtl: ttlSeconds,
  });
  return {
    sessionToken,
    driverName: session.driverName,
    profileKey: session.profileKey,
    expiresAt,
    remember: false,
  };
}

export async function readDriverPortalSession(
  store: KVNamespace,
  sessionToken: string,
  options: PortalSessionOptions = {},
): Promise<PortalSessionRecord | null> {
  const token = sessionToken.trim();
  if (!isPortalSessionToken(token)) {
    return null;
  }
  // A company-key session lives only in the database, and only its own kind of token can open one.
  const companyToken = token.startsWith(COMPANY_SESSION_PREFIX);
  if (companyToken && !options.db) return null;
  if (options.db) {
    const now = (options.now ?? (() => new Date()))();
    const tokenHash = await hashSessionToken(token);
    // On a database error a D1 session can't be read, so it is refused (fails closed); only a session
    // issued in KV before 30 Dec 2026 (a genuine legacy session, to its own deadline) is read below.
    let row: AppSessionRow | null = null;
    try {
      row = await options.db
        .prepare(
          "SELECT profile_key, driver_name, remember, renewed_at, expires_at, absolute_expires_at, revoked_at FROM driver_app_sessions WHERE token_hash = ?",
        )
        .bind(tokenHash)
        .first<AppSessionRow>();
    } catch {
      row = null;
    }
    if (row) {
      const at = now.getTime();
      if (row.revoked_at || Date.parse(row.expires_at) <= at || Date.parse(row.absolute_expires_at) <= at) {
        return null;
      }
      const company = row.profile_key.startsWith(COMPANY_KEY_PREFIX);
      if (company !== companyToken) return null;
      // A key has been changed or removed since. Every sign-in made with other keys is ended for good, so putting the old
      // key back doesn't bring them back.
      if (company && row.profile_key !== options.companyKeyId) {
        await options.db
          .prepare("UPDATE driver_app_sessions SET revoked_at = ? WHERE substr(profile_key, 1, ?) = ? AND profile_key <> ? AND revoked_at IS NULL")
          .bind(now.toISOString(), COMPANY_KEY_PREFIX.length, COMPANY_KEY_PREFIX, options.companyKeyId ?? "")
          .run()
          .catch(() => undefined);
        return null;
      }
      let expiresAt = row.expires_at;
      if (row.remember === 1 && at - Date.parse(row.renewed_at) >= APP_SESSION_RENEW_AFTER_MS) {
        const renewed = new Date(Math.min(at + APP_SESSION_REMEMBER_MS, Date.parse(row.absolute_expires_at))).toISOString();
        try {
          // Guarded: a revoked or expired session is never brought back by a renewal racing a sign-out.
          const result = await options.db
            .prepare(
              "UPDATE driver_app_sessions SET expires_at = ?, renewed_at = ? WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
            )
            .bind(renewed, now.toISOString(), tokenHash, now.toISOString())
            .run();
          if (changedRows(result) === 0) {
            // Nothing renewed: a sign-out (or expiry) won the race. Re-read instead of assuming success.
            const after = await options.db
              .prepare("SELECT expires_at, revoked_at FROM driver_app_sessions WHERE token_hash = ?")
              .bind(tokenHash)
              .first<{ expires_at: string; revoked_at: string | null }>();
            if (!after || after.revoked_at || Date.parse(after.expires_at) <= at) return null;
            expiresAt = after.expires_at;
          } else {
            expiresAt = renewed;
          }
        } catch {
          // Renewal is best effort: the session keeps its current expiry and the next request tries again.
        }
      }
      if (company) return { profileKey: "", driverName: row.driver_name, expiresAt, company };
      return { profileKey: row.profile_key, driverName: row.driver_name, expiresAt };
    }
    if (companyToken) return null;
    // Not in D1: an older KV session (issued before 30 Dec 2026), read below until it expires.
  }
  const record = await store.get<PortalSessionRecord>(sessionKey(token), "json");
  if (!record || !stillValid(record.expiresAt) || !record.profileKey?.trim()) {
    return null;
  }
  // Only what an older session holds: nothing stored there can claim to be the company driver.
  return { profileKey: record.profileKey, driverName: record.driverName, expiresAt: record.expiresAt };
}

/**
 * Sign out / forget this device: ends the session on the server at once (D1), and deletes an
 * older KV session. Safe to call with an unknown or already-ended token.
 */
export async function revokeDriverPortalSession(
  store: KVNamespace | undefined,
  sessionToken: string,
  options: PortalSessionOptions = {},
): Promise<{ confirmed: boolean }> {
  const token = sessionToken.trim();
  if (!isPortalSessionToken(token)) {
    // Nothing that could be a session: there is nothing to end.
    return { confirmed: true };
  }
  // The legacy KV copy is deleted first and on its own, so a D1 outage can't keep an old session alive.
  let confirmed = true;
  if (store) {
    try {
      await store.delete(sessionKey(token));
    } catch {
      confirmed = false;
    }
  }
  if (options.db) {
    try {
      const now = (options.now ?? (() => new Date()))();
      await options.db
        .prepare("UPDATE driver_app_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .bind(now.toISOString(), await hashSessionToken(token))
        .run();
    } catch {
      confirmed = false;
    }
  }
  return { confirmed };
}

/** Clears the legacy session cookie (set by older exchanges; the app itself sends the token in a header). */
export function clearDriverPortalSessionCookie(): string {
  return [`${DRIVER_PORTAL_COOKIE}=`, "HttpOnly", "Secure", "SameSite=None", "Path=/", "Max-Age=0"].join("; ");
}

export function driverPortalSessionCookie(sessionToken: string): string {
  return [
    `${DRIVER_PORTAL_COOKIE}=${encodeURIComponent(sessionToken)}`,
    "HttpOnly",
    "Secure",
    "SameSite=None",
    "Path=/",
    `Max-Age=${PORTAL_SESSION_TTL_SECONDS}`,
  ].join("; ");
}

function cookieValue(request: Request, name: string): string {
  const cookie = request.headers.get("Cookie") ?? "";
  const parts = cookie.split(";");
  for (const part of parts) {
    const [rawName, ...rest] = part.split("=");
    if (rawName?.trim() !== name) continue;
    try {
      return decodeURIComponent(rest.join("=").trim());
    } catch {
      return rest.join("=").trim();
    }
  }
  return "";
}

/**
 * A presented portal credential that fails must not fall through to an access key.
 * Header is preferred over the cookie. Keys are used only when neither is present.
 */
export async function resolveAuthorizedSession(
  request: Request,
  env: DriverAuthEnv & { TRACKING_STORE?: KVNamespace; DRIVER_DB?: unknown },
): Promise<DriverSession> {
  const header = request.headers.get("X-Driver-Session")?.trim() ?? "";
  const cookie = header ? "" : cookieValue(request, DRIVER_PORTAL_COOKIE);
  const presented = header || cookie;
  if (presented) {
    if (!env.TRACKING_STORE) {
      return { authorized: false };
    }
    let session: PortalSessionRecord | null = null;
    try {
      session = await readDriverPortalSession(env.TRACKING_STORE, presented, {
        db: env.DRIVER_DB as SessionDb | undefined,
        companyKeyId: await companyDriverKeyId(env),
      });
    } catch {
      // Fail closed: an error never falls back to an access key.
      session = null;
    }
    if (!session) {
      return { authorized: false };
    }
    // The same identity the company key itself gives: no saved profile, and the name set for it now.
    if (session.company) return { authorized: true, role: "driver", driverName: companyDriverName(env) };
    return {
      authorized: true,
      role: "driver",
      driverName: session.driverName,
      profileKey: session.profileKey,
    };
  }
  return resolveDriverSession(request, env);
}

/**
 * For the routes that take an access key and not a saved driver's My Jobs session (own vehicle details, cash collected).
 * A device remembered with the company key may use them as the key does. A My Jobs session still may not.
 */
export async function resolveAccessKeySession(
  request: Request,
  env: DriverAuthEnv & { TRACKING_STORE?: KVNamespace; DRIVER_DB?: unknown },
): Promise<DriverSession> {
  if (!request.headers.get("X-Driver-Session")?.trim()) return resolveDriverSession(request, env);
  const session = await resolveAuthorizedSession(request, env);
  return session.authorized && !session.profileKey ? session : { authorized: false };
}

/**
 * Owner control: ends every My Jobs session stored for one Driver App profile (a lost phone, or a
 * driver who has left). Driver App profiles have no disabled / removed state of their own, so this
 * is the way to stop a remembered phone early. Only live sessions made since this update are ended and
 * counted. Sessions from before this update live only in KV under the token and can't be listed by
 * profile: they still end at their own 30-day deadline. This does NOT cancel the driver's My Jobs link
 * (reusable until it expires): links aren't stored by profile, so that needs a separate change.
 */
export async function revokeDriverAppSessionsForProfile(
  db: SessionDb,
  profileKey: string,
  now: Date = new Date(),
): Promise<{ revoked: number }> {
  const key = profileKey.trim().toLowerCase();
  if (!key) return { revoked: 0 };
  // Only sessions that are still live are ended and counted: expired ones already can't be used.
  const at = now.toISOString();
  const result = await db
    .prepare(
      "UPDATE driver_app_sessions SET revoked_at = ? WHERE profile_key = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
    )
    .bind(at, key, at, at)
    .run();
  return { revoked: changedRows(result) ?? 0 };
}
