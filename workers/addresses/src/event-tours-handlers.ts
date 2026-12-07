/**
 * Artist / tour landing pages — Worker routes (isolated module).
 *
 * Public (404 unless BESPOKE_QUOTES_ENABLED / EVENTS_HUB_PUBLIC = "1"):
 *   GET /events/tours/public          → published tours only, public fields only
 *   GET /events/tours/hero/<id>       → hero image of a PUBLISHED tour only
 *
 * Owner (X-Owner-Key header only; ?key= refused):
 *   GET  /owner/event-tours                    → every tour incl. drafts and private notes
 *   POST /owner/event-tours/action             → { action: "create"|"save"|"publish"|"unpublish", id?, expectedVersion?, fields? }
 *   POST /owner/event-tours/hero               → { id, expectedVersion, contentType, data (base64), alt, licenceConfirmed } or { id, expectedVersion, remove: true }
 *   GET  /owner/event-tours/hero/<id>          → hero image of any tour (for the owner preview)
 *   POST /owner/event-tours/rebuild            → asks GitHub to rebuild the site, only when GITHUB_REBUILD_TOKEN is set
 *
 * Storage: TRACKING_STORE (KV), prefixes "etour:" (record) and "etourimg:" (image) only.
 * Listing approval of Belfast events ("bevt:") is never read or written here.
 */
import { corsHeaders } from "../shared/google-places";
import {
  EVENT_TOUR_MAX_HERO_BYTES,
  EVENT_TOUR_SCHEMA_VERSION,
  applyEventTourAction,
  createEventTour,
  setTourHero,
  toEventTourPublic,
  type EventTourAction,
  type EventTourPublic,
  type EventTourRecord,
  type TourHeroImage,
} from "../shared/event-tours";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";

export type EventToursEnv = DriverAuthEnv & {
  TRACKING_STORE?: KVNamespace;
  BESPOKE_QUOTES_ENABLED?: string;
  EVENTS_HUB_PUBLIC?: string;
  /** Optional. Fine-grained GitHub token allowed to start the site build workflow. */
  GITHUB_REBUILD_TOKEN?: string;
  GITHUB_REPOSITORY?: string;
};

const TOUR_PREFIX = "etour:";
const IMAGE_PREFIX = "etourimg:";
const MAX_JSON_BYTES = 24 * 1024;
const MAX_HERO_BODY_BYTES = Math.ceil(EVENT_TOUR_MAX_HERO_BYTES * 1.4) + 2048;
const MAX_TOURS = 200;
const ROUTE = /^\/(?:api\/)?(?:events\/tours\/(?:public|hero\/[a-z0-9-]+)|owner\/event-tours(?:\/(?:action|hero(?:\/[a-z0-9-]+)?|rebuild))?)\/?$/;

export function isEventToursPath(pathname: string): boolean {
  return ROUTE.test(pathname);
}

function respond(body: unknown, status: number, origin: string | null, cache = "no-store"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": cache, ...corsHeaders(origin) },
  });
}

const tourKey = (id: string) => `${TOUR_PREFIX}${id}`;
const imageKey = (id: string) => `${IMAGE_PREFIX}${id}`;
const publicEnabled = (env: EventToursEnv) => env.BESPOKE_QUOTES_ENABLED === "1" || env.EVENTS_HUB_PUBLIC === "1";

export async function listEventTourRecords(store: KVNamespace): Promise<EventTourRecord[]> {
  const out: EventTourRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix: TOUR_PREFIX, cursor, limit: 1000 });
    for (const key of page.keys) {
      const record = await store.get<EventTourRecord>(key.name, "json");
      if (record && typeof record.id === "string") out.push(record);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && out.length < MAX_TOURS);
  return out.sort((a, b) => a.tourName.localeCompare(b.tourName));
}

export async function getEventTour(store: KVNamespace, id: string): Promise<EventTourRecord | null> {
  if (!/^[a-z0-9-]{3,80}$/.test(id)) return null;
  return store.get<EventTourRecord>(tourKey(id), "json");
}

export async function listPublicEventTours(store: KVNamespace): Promise<EventTourPublic[]> {
  const records = await listEventTourRecords(store);
  return records.map(toEventTourPublic).filter((t): t is EventTourPublic => t !== null);
}

async function readJson(request: Request, max: number): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > max) return null;
  const text = await request.text();
  if (text.length > max) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Image type from the file's own first bytes, never from what the browser claims. */
export function sniffImageType(bytes: Uint8Array): TourHeroImage["contentType"] | null {
  if (bytes.length > 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (
    bytes.length > 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  return null;
}

function decodeBase64(data: string): Uint8Array | null {
  try {
    const bin = atob(data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function serveImage(store: KVNamespace, id: string, origin: string | null, cache: string): Promise<Response> {
  const stored = await store.get(imageKey(id), "arrayBuffer");
  const record = await getEventTour(store, id);
  if (!stored || !record?.hero) return respond({ error: "Not found" }, 404, origin);
  return new Response(stored, {
    status: 200,
    headers: { "Content-Type": record.hero.contentType, "X-Content-Type-Options": "nosniff", "Cache-Control": cache, ...corsHeaders(origin) },
  });
}

export async function handleEventToursRoute(
  request: Request,
  env: EventToursEnv,
  origin: string | null,
  now = new Date(),
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  const path = url.pathname.replace(/^\/api/, "").replace(/\/$/, "");

  if (path === "/events/tours/public") {
    if (!publicEnabled(env)) return respond({ error: "Not found" }, 404, origin);
    if (request.method !== "GET") return respond({ error: "Method not allowed" }, 405, origin);
    if (!env.TRACKING_STORE) return respond({ error: "Temporarily unavailable" }, 503, origin);
    const tours = await listPublicEventTours(env.TRACKING_STORE);
    return respond({ ok: true, tours, schemaVersion: EVENT_TOUR_SCHEMA_VERSION, generatedAt: now.toISOString() }, 200, origin, "public, max-age=300");
  }

  const publicHero = /^\/events\/tours\/hero\/([a-z0-9-]+)$/.exec(path);
  if (publicHero) {
    if (!publicEnabled(env)) return respond({ error: "Not found" }, 404, origin);
    if (request.method !== "GET") return respond({ error: "Method not allowed" }, 405, origin);
    if (!env.TRACKING_STORE) return respond({ error: "Temporarily unavailable" }, 503, origin);
    const record = await getEventTour(env.TRACKING_STORE, publicHero[1]);
    if (!record || record.status !== "published") return respond({ error: "Not found" }, 404, origin);
    // The image URL carries a version stamp, so it can be cached for a long time.
    return serveImage(env.TRACKING_STORE, publicHero[1], origin, "public, max-age=86400");
  }

  // Owner routes
  if (url.searchParams.has("key")) {
    return respond({ error: "Send the owner key in the X-Owner-Key header, not the URL." }, 400, origin);
  }
  if (!ownerAuthorized(request, env)) return respond({ error: "Unauthorized — owner access required." }, 401, origin);
  if (!env.TRACKING_STORE) return respond({ error: "Storage is not configured" }, 503, origin);
  const store = env.TRACKING_STORE;

  if (path === "/owner/event-tours" && request.method === "GET") {
    return respond({ ok: true, tours: await listEventTourRecords(store), publicEnabled: publicEnabled(env), rebuildConfigured: Boolean(env.GITHUB_REBUILD_TOKEN) }, 200, origin);
  }

  const ownerHero = /^\/owner\/event-tours\/hero\/([a-z0-9-]+)$/.exec(path);
  if (ownerHero && request.method === "GET") return serveImage(store, ownerHero[1], origin, "private, no-store");

  if (path === "/owner/event-tours/action" && request.method === "POST") {
    const body = await readJson(request, MAX_JSON_BYTES);
    if (!body) return respond({ error: "Invalid request." }, 400, origin);
    const action = body.action;
    const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};

    if (action === "create") {
      const created = createEventTour(fields, now);
      if (!created.ok) return respond(created, 400, origin);
      if (await store.get(tourKey(created.record.id))) {
        return respond({ ok: false, error: "A page with this address already exists. Edit that one instead." }, 409, origin);
      }
      await store.put(tourKey(created.record.id), JSON.stringify(created.record));
      return respond({ ok: true, record: created.record }, 201, origin);
    }

    const id = typeof body.id === "string" ? body.id : "";
    const current = id ? await getEventTour(store, id) : null;
    if (!current) return respond({ ok: false, error: "Page not found." }, 404, origin);
    if (body.expectedVersion !== current.version) {
      return respond({ ok: false, error: "This page was changed on another device. Refresh and try again.", record: current }, 409, origin);
    }
    let typed: EventTourAction | null = null;
    if (action === "save") typed = { type: "save", fields };
    else if (action === "publish" || action === "unpublish") typed = { type: action };
    if (!typed) return respond({ ok: false, error: "Unknown action." }, 400, origin);
    // The page address cannot change once published (protects SEO); it is not part of "save" at all.
    const result = applyEventTourAction(current, typed, now);
    if (!result.ok) return respond(result, 400, origin);
    await store.put(tourKey(result.record.id), JSON.stringify(result.record));
    return respond({ ok: true, record: result.record }, 200, origin);
  }

  if (path === "/owner/event-tours/hero" && request.method === "POST") {
    const body = await readJson(request, MAX_HERO_BODY_BYTES);
    if (!body) return respond({ ok: false, error: "The image is too large or the request was invalid (maximum 1.5 MB)." }, 400, origin);
    const id = typeof body.id === "string" ? body.id : "";
    const current = id ? await getEventTour(store, id) : null;
    if (!current) return respond({ ok: false, error: "Page not found." }, 404, origin);
    if (body.expectedVersion !== current.version) {
      return respond({ ok: false, error: "This page was changed on another device. Refresh and try again.", record: current }, 409, origin);
    }
    if (body.remove === true) {
      await store.delete(imageKey(id));
      const next = setTourHero(current, null, now);
      // A published page with no uploaded image keeps working with the built-in illustrated hero.
      await store.put(tourKey(id), JSON.stringify(next));
      return respond({ ok: true, record: next }, 200, origin);
    }
    const alt = typeof body.alt === "string" ? body.alt.trim().slice(0, 200) : "";
    if (alt.length < 8) return respond({ ok: false, error: "Describe the image (at least 8 characters).", errors: { alt: "Describe the image." } }, 400, origin);
    if (body.licenceConfirmed !== true) {
      return respond({ ok: false, error: "Confirm you own or are licensed to use this image commercially.", errors: { licenceConfirmed: "Required." } }, 400, origin);
    }
    const bytes = typeof body.data === "string" ? decodeBase64(body.data) : null;
    if (!bytes || bytes.length === 0) return respond({ ok: false, error: "The image could not be read." }, 400, origin);
    if (bytes.length > EVENT_TOUR_MAX_HERO_BYTES) return respond({ ok: false, error: "The image is larger than 1.5 MB." }, 413, origin);
    const contentType = sniffImageType(bytes);
    if (!contentType) return respond({ ok: false, error: "Use a JPEG, PNG or WebP image." }, 400, origin);
    await store.put(imageKey(id), bytes);
    const hero: TourHeroImage = { contentType, bytes: bytes.length, alt, licenceConfirmed: true, uploadedAt: now.toISOString() };
    const next = setTourHero(current, hero, now);
    await store.put(tourKey(id), JSON.stringify(next));
    return respond({ ok: true, record: next }, 200, origin);
  }

  if (path === "/owner/event-tours/rebuild" && request.method === "POST") {
    // Optional: lets "Publish" start a site rebuild so the page appears without waiting for the next deploy.
    if (!env.GITHUB_REBUILD_TOKEN) {
      return respond({ ok: false, configured: false, error: "Automatic rebuild is not set up. The page goes live on the next site deploy." }, 200, origin);
    }
    const repo = env.GITHUB_REPOSITORY || "cgr28-commits/reimagined-octo-meme";
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/deploy-pages.yml/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_REBUILD_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "my-airport-taxi-ni-worker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    return respond({ ok: response.status === 204, configured: true, status: response.status }, response.status === 204 ? 200 : 502, origin);
  }

  return respond({ error: "Not found" }, 404, origin);
}
