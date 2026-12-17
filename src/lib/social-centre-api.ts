import type { ListedPrices, SocialContent, SocialFare, SocialFareRequest, SocialIssue, SocialPost, SocialSettings, SocialStep } from "../../shared/social-centre";
import type { ChannelStatus, ConnectionState, ConnectionWatchSummary, FacebookPostSummary } from "../../shared/social-channels";
import { resolveWorkerBaseUrl } from "./worker-api";

const BASE = `${resolveWorkerBaseUrl()}/owner/social`;

export type SocialUpload = { id: string; label: string; bytes: number; createdAt: string };
export type SocialState = {
  posts: SocialPost[];
  settings: SocialSettings;
  photos: SocialUpload[];
  listed: ListedPrices;
  publishing: { available: boolean; facebookConnected: boolean; instagramConnected: boolean };
  /** Set only when the read-only Facebook connection has worked before and the automatic check now finds it not working. */
  connection?: { state: ConnectionState; since: string | null } | null;
};
export type SavedPost = { post: SocialPost; issues: SocialIssue[] };
export type OnFacebook = { state: "scheduled" | "published"; at: string; url?: string };

/** `post` comes back on some refusals (for example when the fare changed), so the screen can show the held version. */
export class SocialApiError extends Error {
  constructor(message: string, readonly status: number, readonly post?: SocialPost) {
    super(message);
  }
}

async function call<T>(ownerKey: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
      cache: "no-store",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new SocialApiError("No connection. Nothing was saved. Try again.", 0);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; post?: SocialPost };
  if (!res.ok) throw new SocialApiError(data.error || `Request failed (${res.status})`, res.status, data.post);
  return data;
}

export const socialApi = (key: string) => ({
  load: () => call<SocialState>(key, ""),
  fare: (request: SocialFareRequest) => call<{ fareId: string; fare: SocialFare }>(key, "/fare", request),
  create: (content: SocialContent, fareId: string | null, origin: "owner" | "idea") => call<SavedPost>(key, "/posts", { content, fareId, origin }),
  edit: (post: Pick<SocialPost, "id" | "version">, content: SocialContent, fareId?: string | null) =>
    call<SavedPost>(key, `/posts/${post.id}/edit`, { expectedVersion: post.version, content, ...(fareId === undefined ? {} : { fareId }) }),
  duplicate: (id: string) => call<SavedPost>(key, `/posts/${id}/duplicate`, {}),
  step: (post: Pick<SocialPost, "id" | "version">, step: SocialStep) => call<SavedPost>(key, `/posts/${post.id}/${step}`, { expectedVersion: post.version }),
  recheck: (post: Pick<SocialPost, "id" | "version">) => call<SavedPost>(key, `/posts/${post.id}/recheck`, { expectedVersion: post.version }),
  record: (id: string, value: OnFacebook | null) => call<SavedPost>(key, `/posts/${id}/record`, { value }),
  importPost: (content: SocialContent, value: OnFacebook) => call<SavedPost>(key, "/import", { content, value }),
  settings: (settings: SocialSettings) => call<{ settings: SocialSettings }>(key, "/settings", { settings }),
  addPhoto: (label: string, base64: string) => call<{ photo: SocialUpload }>(key, "/photos", { label, base64 }),
  getPhoto: (id: string) => call<{ base64: string }>(key, `/photos/${id}/get`, {}),
  removePhoto: (id: string) => call<{ ok: true }>(key, `/photos/${id}/remove`, {}),
});
export type SocialApi = ReturnType<typeof socialApi>;

/** Stage 3 Step 1: read-only connection (separate calls, only when the owner asks). */
export type FacebookPosts = { status: ChannelStatus; published: FacebookPostSummary[]; scheduled: FacebookPostSummary[] | null; scheduledNote?: string };
export const socialConnectionApi = (key: string) => ({
  status: () => call<{ channels: ChannelStatus[]; watch?: ConnectionWatchSummary }>(key, "/connections"),
  facebookPosts: () => call<FacebookPosts>(key, "/facebook/posts"),
});
