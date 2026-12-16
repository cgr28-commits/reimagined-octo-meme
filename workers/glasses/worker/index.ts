/**
 * The glasses Worker: the app at /glasses/ and its small API. It holds no booking storage, no owner
 * or driver key, and no way to send a message. Bookings come from the private reader.
 */
import { hashSecret } from "../src/core/sessions";
import { STAGING, type Env } from "./types";
export { GlassesHub } from "./hub";

const SESSION = "__Host-glasses";
const PAIRING = "__Host-glasses-pair";
const TEST_OWNER = "__Host-glasses-test-owner";
const MAX_BODY = 4096;
const TEST_ROOMS_PER_DAY = 200;
const ROOM = /^try-[a-z0-9]{24}$/;

const SECURITY: Record<string, string> = {
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=31536000",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  // Only the staging test page may frame the app, and only from the same address.
  "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; ${STAGING ? "frame-src 'self'; " : ""}base-uri 'none'; form-action 'none'; frame-ancestors ${STAGING ? "'self'" : "'none'"}`,
};

function json(body: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ ...SECURITY, "Content-Type": "application/json", "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}
const cookie = (name: string, value: string, seconds: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;
const readCookie = (request: Request, name: string): string[] => {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim().split(".");
  }
  return [];
};
/** Production has one hub. Staging gives each tester their own. */
const validRoom = (room: string | undefined) => (STAGING ? (room && ROOM.test(room) ? room : null) : "main");
const hub = (env: Env, room: string) => env.HUB.get(env.HUB.idFromName(room));
const random = (bytes: number, alphabet: string) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => alphabet[b % alphabet.length]).join("");

/** Changes must come from our own page: right origin, JSON body, small. */
async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json({ error: "Wrong origin" }, 403);
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return json({ error: "JSON only" }, 415);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: "Too large" }, 413);
  try {
    const body = JSON.parse(text || "{}");
    return body && typeof body === "object" && !Array.isArray(body) ? body : json({ error: "Bad request" }, 400);
  } catch {
    return json({ error: "Bad request" }, 400);
  }
}

async function glassesApi(path: string, request: Request, env: Env): Promise<Response | null> {
  if (path === "snapshot" && request.method === "GET") {
    const [roomPart, token = null] = readCookie(request, SESSION);
    const room = validRoom(roomPart);
    if (!room) return json({ denied: "unknown_device" }, 401);
    const result = await hub(env, room).snapshot(token);
    if (result.ok) return json(result.snapshot);
    if ("unavailable" in result) return json({ error: "Bookings could not be read" }, 503);
    const gone = result.reason === "revoked" || result.reason === "expired" || result.reason === "unknown_device";
    return json({ denied: result.reason }, 401, gone ? [cookie(SESSION, "", 0)] : []);
  }
  if (request.method !== "POST" || !["pair/start", "pair/check", "step"].includes(path)) return null;
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (path === "pair/start") {
    const room = validRoom(String(body.room ?? ""));
    if (!room) return json({ error: "Open the glasses from the test page." }, 400);
    const started = await hub(env, room).pairStart();
    if (!started) return json({ error: "Too many codes. Wait 10 minutes." }, 429);
    return json({ code: started.code, expiresAt: started.expiresAt }, 200, [cookie(PAIRING, `${room}.${started.code}.${started.deviceSecret}`, 300)]);
  }
  if (path === "pair/check") {
    const [roomPart, code = "", secret = ""] = readCookie(request, PAIRING);
    const room = validRoom(roomPart);
    if (!room || !code || !secret) return json({ state: "expired" });
    const result = await hub(env, room).pairCheck(code, secret);
    if (result.state !== "paired") return json({ state: result.state });
    return json({ state: "paired" }, 200, [cookie(SESSION, `${room}.${result.sessionToken}`, 30 * 24 * 3600), cookie(PAIRING, "", 0)]);
  }
  const [roomPart, token = null] = readCookie(request, SESSION);
  const room = validRoom(roomPart);
  if (!room) return json({ denied: "unknown_device" }, 401);
  const result = await hub(env, room).step(token);
  return "denied" in result ? json(result, 401) : json(result, 403);
}

/** Who may change settings. In production this will be the signed-in Owner Dashboard (needs approval). */
async function ownerRoom(request: Request, env: Env): Promise<string | null> {
  if (!STAGING) return null;
  const [roomPart, token = ""] = readCookie(request, TEST_OWNER);
  const room = validRoom(roomPart);
  if (!room || !token) return null;
  return (await hub(env, room).isTestOwner(await hashSecret(token))) ? room : null;
}

async function ownerApi(path: string, request: Request, env: Env): Promise<Response | null> {
  const room = await ownerRoom(request, env);
  if (!room) return json({ error: "Owner sign-in needed" }, 401);
  const h = hub(env, room);
  if (path === "owner/state" && request.method === "GET") return json({ room, ...(await h.ownerState()) });
  if (request.method !== "POST") return null;
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (path === "owner/settings") {
    await h.changeSettings(body);
    return json({ ok: true });
  }
  if (path === "owner/approve") {
    const result = await h.approve(String(body.code ?? "").slice(0, 20), String(body.wearer ?? "").slice(0, 60));
    return json(result, result.ok ? 200 : 400);
  }
  if (path === "owner/remove") return json({ ok: await h.revoke(String(body.device ?? "").slice(0, 40)) });
  return null;
}

async function stagingApi(path: string, request: Request, env: Env): Promise<Response | null> {
  if (!STAGING || path !== "staging/room" || request.method !== "POST") return null;
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!(await hub(env, "lobby").claimTestRoom(TEST_ROOMS_PER_DAY))) return json({ error: "All of today's test rooms are used. Try again tomorrow." }, 429);
  const room = `try-${random(24, "abcdefghijkmnpqrstuvwxyz23456789")}`;
  const token = random(40, "abcdefghijkmnpqrstuvwxyz23456789");
  if (!(await hub(env, room).openTestRoom(await hashSecret(token)))) return json({ error: "Could not open a test room." }, 503);
  return json({ room }, 201, [cookie(TEST_OWNER, `${room}.${token}`, 24 * 3600), cookie(SESSION, "", 0)]);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const api = url.pathname.match(/^\/glasses\/api\/([a-z/]+)$/)?.[1];
    try {
      if (api) {
        const answer = api.startsWith("owner/") ? await ownerApi(api, request, env) : api.startsWith("staging/") ? await stagingApi(api, request, env) : await glassesApi(api, request, env);
        return answer ?? json({ error: "Not found" }, 404);
      }
      if ((request.method !== "GET" && request.method !== "HEAD") || !/^\/(glasses(\/|$)|robots\.txt$)/.test(url.pathname)) return json({ error: "Not found" }, 404);
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      for (const [k, v] of Object.entries(SECURITY)) headers.set(k, v);
      const versioned = /\/assets\/.+-[\w-]{8}\.\w+$/.test(url.pathname) && asset.ok;
      headers.set("Cache-Control", versioned ? "public, max-age=31536000, immutable" : "no-store");
      return new Response(asset.body, { status: asset.status, headers });
    } catch (error) {
      console.error("glasses: request failed", api ?? "page", error instanceof Error ? error.message : "unknown");
      return json({ error: "Something went wrong" }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
