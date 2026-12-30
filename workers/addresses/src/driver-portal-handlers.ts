import { corsHeaders } from "../shared/google-places";
import {
  clearDriverPortalSessionCookie,
  exchangeDriverPortalLink,
  revokeDriverPortalSession,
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
  if (!env.TRACKING_STORE) {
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
  const exchanged = await exchangeDriverPortalLink(env.TRACKING_STORE, access, {
    db: env.DRIVER_DB as SessionDb | undefined,
    remember,
  });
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
  try {
    await revokeDriverPortalSession(env.TRACKING_STORE, token, { db: env.DRIVER_DB as SessionDb | undefined });
  } catch {
    return jsonResponse({ error: "Could not sign out on the server. Please try again." }, 503, origin);
  }
  return jsonResponse({ ok: true }, 200, origin, { "Set-Cookie": clearDriverPortalSessionCookie() });
}
