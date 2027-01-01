import { corsHeaders } from "../shared/google-places";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { getDriverVehicleProfile } from "./driver-vehicle-store";
import {
  clearDriverPortalSessionCookie,
  exchangeDriverPortalLink,
  revokeDriverAppSessionsForProfile,
  revokeDriverPortalSession,
  SessionStoreUnavailableError,
  type SessionDb,
} from "./driver-portal-session";

type Env = {
  TRACKING_STORE?: KVNamespace;
  SITE_URL?: string;
  DRIVER_DB?: unknown;
};

const DEFAULT_SITE_URL = "https://www.myairporttaxini.co.uk";

function jsonResponse(
  body: unknown,
  status: number,
  origin: string | null,
  extraHeaders?: HeadersInit,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

export async function handleDriverPortalExchangeRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!env.TRACKING_STORE || !env.DRIVER_DB) {
    return jsonResponse({ error: "Driver portal is not configured" }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const access = String(body.access ?? body.token ?? "").trim();
  if (!access) {
    return jsonResponse({ error: "Missing access link" }, 400, origin);
  }

  // "Remember me on this phone" is opt-in: only an explicit true remembers the device.
  const remember = body.remember === true;
  let exchanged: Awaited<ReturnType<typeof exchangeDriverPortalLink>>;
  try {
    exchanged = await exchangeDriverPortalLink(env.TRACKING_STORE, access, {
      db: env.DRIVER_DB as SessionDb,
      remember,
    });
  } catch (error) {
    if (error instanceof SessionStoreUnavailableError) {
      return jsonResponse({ error: "My Jobs couldn't sign you in just now. Please try again in a minute." }, 503, origin);
    }
    throw error;
  }
  if (!exchanged) {
    return jsonResponse({ error: "This My Jobs link is invalid or has expired. Ask the office to resend it." }, 401, origin);
  }

  return jsonResponse(
    {
      ok: true,
      sessionToken: exchanged.sessionToken,
      driverName: exchanged.driverName,
      expiresAt: exchanged.expiresAt,
      remember: exchanged.remember,
      jobsUrl: `${(env.SITE_URL?.trim() || DEFAULT_SITE_URL).replace(/\/$/, "")}/driver/`,
    },
    200,
    origin,
    // No session cookie any more: the Worker is on another site, so iOS Safari blocks it, and the
    // app sends the token in the X-Driver-Session header. Clear any cookie left by older exchanges.
    { "Set-Cookie": clearDriverPortalSessionCookie() },
  );
}

/** Sign out / forget this phone: ends the Driver App session on the server straight away. */
export async function handleDriverPortalSignOutRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const token = request.headers.get("X-Driver-Session")?.trim() ?? "";
  const { confirmed } = await revokeDriverPortalSession(env.TRACKING_STORE, token, {
    db: env.DRIVER_DB as SessionDb | undefined,
  });
  if (!confirmed) {
    return jsonResponse(
      { ok: false, error: "Signed out on this phone, but the server couldn't confirm it. Please try again." },
      503,
      origin,
      { "Set-Cookie": clearDriverPortalSessionCookie() },
    );
  }
  return jsonResponse({ ok: true }, 200, origin, { "Set-Cookie": clearDriverPortalSessionCookie() });
}

/** Owner only: end all My Jobs sessions for one Driver App profile. */
export async function handleOwnerRevokeDriverAppSessionsRequest(
  request: Request,
  env: Env & DriverAuthEnv,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized" }, 401, origin);
  }
  if (!env.DRIVER_DB || !env.TRACKING_STORE) {
    return jsonResponse({ error: "Driver sessions are not configured" }, 503, origin);
  }
  let body: { profileKey?: unknown } = {};
  try {
    body = (await request.json()) as { profileKey?: unknown };
  } catch {
    // handled below
  }
  const profileKey = typeof body.profileKey === "string" ? body.profileKey.trim() : "";
  if (!profileKey) {
    return jsonResponse({ error: "profileKey is required" }, 400, origin);
  }
  try {
    // Only a saved driver profile can be chosen: an unknown or mistyped key is refused, not silently "0 ended".
    const profile = await getDriverVehicleProfile(env.TRACKING_STORE, profileKey);
    if (!profile) {
      return jsonResponse({ error: "That driver profile wasn't found." }, 404, origin);
    }
    // Only sessions are ended: the driver's jobs, role and profile are not touched.
    const { revoked } = await revokeDriverAppSessionsForProfile(env.DRIVER_DB as SessionDb, profile.profileKey);
    return jsonResponse({ ok: true, revoked, profileKey: profile.profileKey, displayName: profile.displayName }, 200, origin);
  } catch {
    return jsonResponse({ ok: false, error: "Could not reach driver sessions. Please try again." }, 503, origin);
  }
}
