/**
 * Social Media Centre store (Stage 2) — Cloudflare Durable Object, one instance ("main").
 *
 * Holds the owner's drafts, approvals, settings and uploaded photos in its own storage, apart from
 * bookings, customers and pricing. It loads state, applies one rule from shared/social-centre.ts and
 * saves. It makes no network requests of any kind, sets no alarm, and so cannot publish anything.
 * Only social-centre.ts (owner-authorised) and social-connection-watch.ts (the automatic connection check) call it.
 *
 * Stage 3 Step 1 adds one record: the result of the automatic check of the read-only Facebook connection, and
 * whether the owner has been told. The decision is made here, one request at a time, so two checks that overlap
 * cannot both raise the same alert. Sending the alert is the Worker's job, not this store's.
 */
import { afterAlertDelivery, claimPendingAlert, CONNECTION_STATES, nextConnectionHealth, type ConnectionHealth, type ConnectionState } from "../shared/social-channels";
import {
  applyEdit, applyFareCheck, applyStep, approvalSource, cleanContent, cleanSettings, DEFAULT_SOCIAL_SETTINGS, duplicateContent, newPost, publishBlockers,
  recordOnPlatform, reviewPost,
  type ListedPrices, type SocialFare, type SocialIssue, type SocialPost, type SocialSettings, type SocialStep,
} from "../shared/social-centre";

const POST = "post:";
const FARE = "fare:";
const PHOTO = "photo:";
const PHOTO_INFO = "photo-info:";
const SETTINGS = "settings";
const HEALTH = "connection-health:facebook";
export const SOCIAL_STORE = "main";
export const MAX_POSTS = 1500;
export const MAX_PHOTOS = 60;
export const MAX_PHOTO_BYTES = 1_500_000;
const FARE_KEEP_MS = 24 * 60 * 60_000;
const REMOVED_KEEP_MS = 90 * 24 * 60 * 60_000;

export type SocialPhotoInfo = { id: string; label: string; type: string; bytes: number; createdAt: string };
export type SocialOp =
  | { op: "list" }
  | { op: "create"; content: unknown; fareId?: string | null; origin?: "owner" | "idea"; listed: ListedPrices }
  | { op: "edit"; id: string; expectedVersion: number; content: unknown; fareId?: string | null; listed: ListedPrices }
  | { op: "duplicate"; id: string }
  | { op: "step"; id: string; step: SocialStep; expectedVersion: number; listed: ListedPrices }
  | { op: "record"; id: string; value: { state: "scheduled" | "published"; at: string; url?: string } | null }
  | { op: "import"; content: unknown; value: { state: "scheduled" | "published"; at: string; url?: string }; listed: ListedPrices }
  | { op: "save-fare"; fare: SocialFare }
  | { op: "fare-check"; id: string; expectedVersion: number; fare: SocialFare }
  | { op: "settings"; settings: unknown }
  | { op: "photo-add"; label: string; type: string; base64: string }
  | { op: "photo-get"; id: string }
  | { op: "photo-remove"; id: string }
  | { op: "blockers"; id: string; listed: ListedPrices }
  | HealthOp;
/** The automatic connection check's record. "at" is the time of the scheduled run that made the request. */
export type HealthOp =
  | { op: "health-get" }
  | { op: "health-apply"; status: { state: ConnectionState; message: string; expiresAt: string | null; dataAccessExpiresAt?: string | null }; at: string }
  | { op: "health-claim"; at: string }
  | { op: "health-delivered"; raisedAt: string; push: boolean; email: boolean; at: string };

type Reply = { status: number; body: Record<string, unknown> };
const fail = (status: number, error: string): Reply => ({ status, body: { error } });

async function fingerprint(post: SocialPost): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(approvalSource(post)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

export class SocialCentre {
  constructor(
    private readonly state: DurableObjectState,
    _env: unknown,
  ) {}

  async fetch(request: Request): Promise<Response> {
    let body: SocialOp;
    try {
      body = (await request.json()) as SocialOp;
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const r = await this.state.blockConcurrencyWhile(() => this.run(body, new Date()));
    return Response.json(r.body, { status: r.status });
  }

  private async posts(): Promise<SocialPost[]> {
    return [...(await this.state.storage.list<SocialPost>({ prefix: POST })).values()];
  }
  private async settings(): Promise<SocialSettings> {
    return { ...DEFAULT_SOCIAL_SETTINGS, ...((await this.state.storage.get<SocialSettings>(SETTINGS)) ?? {}) };
  }
  private async fare(id: string | null | undefined, existing: SocialFare | null, now: Date): Promise<{ ok: true; fare: SocialFare | null } | { ok: false }> {
    if (id === undefined) return { ok: true, fare: existing };
    if (id === null) return { ok: true, fare: null };
    const saved = await this.state.storage.get<SocialFare>(FARE + id);
    return saved && now.getTime() - Date.parse(saved.checkedAt) < FARE_KEEP_MS ? { ok: true, fare: saved } : { ok: false };
  }

  /** The connection-check record. Storage only, like everything else here. */
  private async health(body: HealthOp, now: Date): Promise<Reply> {
    const s = this.state.storage;
    const prev = (await s.get<ConnectionHealth>(HEALTH)) ?? null;
    if (body.op === "health-get") return { status: 200, body: { ok: true, health: prev } };
    const at = Number.isFinite(Date.parse(String(body.at))) ? new Date(body.at) : now;
    if (body.op === "health-apply") {
      const state = body.status?.state;
      // "switched-off" is never recorded: the check does not run while the connection is off.
      if (!CONNECTION_STATES.includes(state) || state === "switched-off") return fail(422, "Unknown connection state.");
      const date = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);
      const r = nextConnectionHealth(prev, { state, message: String(body.status.message ?? "").slice(0, 500), expiresAt: date(body.status.expiresAt), dataAccessExpiresAt: date(body.status.dataAccessExpiresAt) }, at);
      await s.put(HEALTH, r.health);
      return { status: 200, body: { ok: true, health: r.health, alert: r.alert?.kind ?? null } };
    }
    if (body.op === "health-claim") {
      const c = claimPendingAlert(prev, at);
      if (c.pending && c.health) await s.put(HEALTH, c.health);
      return { status: 200, body: { ok: true, pending: c.pending } };
    }
    const next = afterAlertDelivery(prev, { raisedAt: String(body.raisedAt), push: body.push === true, email: body.email === true }, at);
    if (next && next !== prev) await s.put(HEALTH, next);
    return { status: 200, body: { ok: true, health: next } };
  }

  async run(body: SocialOp, now: Date): Promise<Reply> {
    if (body.op === "health-get" || body.op === "health-apply" || body.op === "health-claim" || body.op === "health-delivered") return this.health(body, now);
    const s = this.state.storage;
    const nowIso = now.toISOString();
    const posts = await this.posts();
    const settings = await this.settings();
    const saved = async (post: SocialPost, listed?: ListedPrices): Promise<Reply> => {
      await s.put(POST + post.id, post);
      return { status: 200, body: { ok: true, post, issues: reviewPost(post, posts.filter((p) => p.id !== post.id), settings, now, listed) } };
    };
    const found = "id" in body && body.op !== "photo-get" && body.op !== "photo-remove" ? posts.find((p) => p.id === body.id) : undefined;
    const missing = fail(404, "That post no longer exists.");

    switch (body.op) {
      case "list": {
        // Housekeeping: drafts removed 90 days ago that never reached Facebook, and old unused quotations.
        const old = posts.filter((p) => p.status === "archived" && !Object.keys(p.onPlatform).length && now.getTime() - Date.parse(p.updatedAt) > REMOVED_KEEP_MS);
        if (old.length) await s.delete(old.slice(0, 100).map((p) => POST + p.id));
        const fares = await s.list<SocialFare>({ prefix: FARE });
        const stale = [...fares].filter(([, f]) => now.getTime() - Date.parse(f.checkedAt) >= FARE_KEEP_MS).map(([k]) => k);
        if (stale.length) await s.delete(stale.slice(0, 100));
        const photos = [...(await s.list<SocialPhotoInfo>({ prefix: PHOTO_INFO })).values()];
        // For the Overview's notice: only when the connection has worked before and the automatic check now finds it not working.
        const h = await s.get<ConnectionHealth>(HEALTH);
        const connection = h && h.everConnected && h.state !== "connected" ? { state: h.state, since: h.failingSince } : null;
        return { status: 200, body: { ok: true, posts: posts.filter((p) => !old.includes(p)), settings, photos, connection, now: nowIso } };
      }
      case "create": {
        if (posts.length >= MAX_POSTS) return fail(409, "The Social Media Centre is full. Remove some old drafts first.");
        const f = await this.fare(body.fareId ?? null, null, now);
        if (!f.ok) return fail(409, "That fare check has expired. Check the fare again.");
        const c = cleanContent(body.content, f.fare);
        if (!c.ok) return fail(422, c.error);
        return saved(newPost(newId(), c.value, body.origin === "idea" ? "idea" : "owner", nowIso), body.listed);
      }
      case "edit": {
        if (!found) return missing;
        if (found.status === "archived") return fail(409, "Restore the post before editing it.");
        if (body.expectedVersion !== found.version) return fail(409, "This post changed since you opened it. Look at the latest version first.");
        if (Object.keys(found.onPlatform).length) return fail(409, "This post is on Facebook. Change it there, or duplicate it here.");
        const f = await this.fare(body.fareId, found.fare, now);
        if (!f.ok) return fail(409, "That fare check has expired. Check the fare again.");
        const c = cleanContent(body.content, f.fare);
        if (!c.ok) return fail(422, c.error);
        return saved(applyEdit(found, c.value, nowIso), body.listed);
      }
      case "duplicate":
        if (!found) return missing;
        if (posts.length >= MAX_POSTS) return fail(409, "The Social Media Centre is full. Remove some old drafts first.");
        return saved(newPost(newId(), duplicateContent(found), "owner", nowIso));
      case "step": {
        if (!found) return missing;
        const issues = reviewPost(found, posts, settings, now, body.listed);
        const r = applyStep(found, body.step, { nowIso, fingerprint: await fingerprint(found), expectedVersion: body.expectedVersion, issues });
        return r.ok ? saved(r.post, body.listed) : fail(409, r.error);
      }
      case "record": {
        if (!found) return missing;
        const r = recordOnPlatform(found, "facebook", body.value, now);
        return r.ok ? saved(r.post) : fail(409, r.error);
      }
      case "import": {
        // A post the owner already has on Facebook, added so the calendar, link count and duplicate check know about it.
        if (posts.length >= MAX_POSTS) return fail(409, "The Social Media Centre is full. Remove some old drafts first.");
        const c = cleanContent(body.content, null);
        if (!c.ok) return fail(422, c.error);
        if (!c.value.caption) return fail(422, "Paste the post’s wording.");
        const draft = newPost(newId(), c.value, "record", nowIso);
        const r = recordOnPlatform({ ...draft, status: "approved" }, "facebook", body.value, now);
        return r.ok ? saved({ ...r.post, log: draft.log }, body.listed) : fail(422, r.error);
      }
      case "save-fare": {
        const id = newId();
        await s.put(FARE + id, body.fare);
        return { status: 200, body: { ok: true, fareId: id, fare: body.fare } };
      }
      case "fare-check": {
        if (!found?.fare) return missing;
        if (body.expectedVersion !== found.version) return fail(409, "This post changed since you opened it. Look at the latest version first.");
        return saved(applyFareCheck(found, body.fare, nowIso));
      }
      case "settings": {
        const r = cleanSettings(body.settings, settings);
        if (!r.ok) return fail(422, r.error);
        const value = { ...r.value, updatedAt: nowIso };
        await s.put(SETTINGS, value);
        return { status: 200, body: { ok: true, settings: value } };
      }
      case "photo-add": {
        const infos = await s.list<SocialPhotoInfo>({ prefix: PHOTO_INFO });
        if (infos.size >= MAX_PHOTOS) return fail(409, `You can keep ${MAX_PHOTOS} photos. Remove one first.`);
        let bytes: Uint8Array;
        try {
          bytes = Uint8Array.from(atob(body.base64), (c) => c.charCodeAt(0));
        } catch {
          return fail(422, "That photo couldn’t be read.");
        }
        // JPEG only: the dashboard re-draws every photo first, which also strips its location data.
        if (bytes.length > MAX_PHOTO_BYTES) return fail(413, "That photo is too large.");
        if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) return fail(422, "That photo couldn’t be read.");
        const info: SocialPhotoInfo = { id: newId(), label: body.label.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60) || "My photo", type: "image/jpeg", bytes: bytes.length, createdAt: nowIso };
        await s.put({ [PHOTO + info.id]: bytes, [PHOTO_INFO + info.id]: info });
        return { status: 200, body: { ok: true, photo: info } };
      }
      case "photo-get": {
        const bytes = await s.get<Uint8Array>(PHOTO + body.id);
        if (!bytes) return fail(404, "That photo no longer exists.");
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { status: 200, body: { ok: true, base64: btoa(bin) } };
      }
      case "photo-remove": {
        const used = posts.find((p) => p.status !== "archived" && p.graphic.photo === `upload:${body.id}`);
        if (used) return fail(409, `That photo is used in “${used.title}”.`);
        await s.delete([PHOTO + body.id, PHOTO_INFO + body.id]);
        return { status: 200, body: { ok: true } };
      }
      case "blockers":
        if (!found) return missing;
        return { status: 200, body: { ok: true, blockers: publishBlockers(found, await fingerprint(found), posts, settings, now, body.listed) } };
      default:
        return fail(400, "Unknown request.");
    }
  }
}

export type { SocialIssue };
