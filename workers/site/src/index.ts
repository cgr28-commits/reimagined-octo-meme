/**
 * Website host on Cloudflare (Workers static assets): serves the same static build that GitHub
 * Pages serves today (`out/`, after scripts/fix-github-pages-paths.mjs).
 *
 * - Staging (SITE_STAGING="1"): owner-only. HTTP Basic auth with user "owner" and the staging owner
 *   key, plus noindex, so search engines and customers never see it.
 * - Production (SITE_STAGING unset): public on the real domain only. Its *.workers.dev address stays
 *   owner-only and noindex, so the copy can be checked before the switch without being a public duplicate.
 *
 * GitHub Pages answers "/page" with a 301 to "/page/"; Cloudflare's asset handler uses 307. Search
 * engines treat 301 as permanent, so the Worker turns those trailing-slash 307s into 301s to keep
 * URLs and SEO signals exactly as they are now.
 */
export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  SITE_STAGING?: string;
  SITE_STAGING_PASSWORD?: string;
  /** Optional build marker returned as X-Site-Build (used by the rollback rehearsal). */
  SITE_BUILD?: string;
}

function unauthorised(): Response {
  return new Response("Staging copy: owner sign-in required.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="My Airport Taxi NI staging", charset="UTF-8"', "X-Robots-Tag": "noindex, nofollow" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function stagingAllowed(request: Request, password: string | undefined): boolean {
  if (!password) return false;
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(header.slice(6));
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  return sep > 0 && decoded.slice(0, sep) === "owner" && timingSafeEqual(decoded.slice(sep + 1), password);
}

export async function serveSite(request: Request, env: Env): Promise<Response> {
  const staging = env.SITE_STAGING === "1" || new URL(request.url).hostname.endsWith(".workers.dev");
  if (staging && !stagingAllowed(request, env.SITE_STAGING_PASSWORD)) return unauthorised();
  const res = await env.ASSETS.fetch(request);
  let out = res;
  if (res.status === 307) {
    const location = res.headers.get("Location") ?? "";
    const from = new URL(request.url);
    const to = new URL(location, from);
    if (to.origin === from.origin && to.pathname === `${from.pathname}/`) {
      out = new Response(null, { status: 301, headers: { Location: `${to.pathname}${to.search}` } });
    }
  }
  if (staging || env.SITE_BUILD) {
    out = new Response(out.body, out);
    if (staging) out.headers.set("X-Robots-Tag", "noindex, nofollow");
    if (env.SITE_BUILD) out.headers.set("X-Site-Build", env.SITE_BUILD);
  }
  return out;
}

export default { fetch: serveSite };
