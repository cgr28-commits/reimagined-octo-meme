/**
 * The owner's own journeys (OTS jobs, personal time, school runs, planned empty drives) as one document,
 * changed ONLY by applying one change to the newest copy (18 Dec 2026, owner decision).
 *
 * Before, the document lived in KV and each change was read, edited and written back. KV can serve an
 * out-of-date copy for up to a minute at another Cloudflare location, so two quick changes answered at two
 * locations could silently lose the first, and its reservation was then released. Now the document is kept
 * in the reservation ledger's Durable Object (one writer, strongly consistent) and each change is applied
 * there, in order, to the newest copy. A change based on an out-of-date view of the SAME journey is refused,
 * never applied over the newer one. The KV document stays as a copy for read-only reports.
 */
import type { SjManualJourney } from "./smart-journey-records";

/** The KV copy (formerly the only store). */
export const JOURNEYS_COPY_KEY = "smart-journey:journeys:v1";

export type JourneysDoc = { version: number; items: SjManualJourney[] };

export type JourneysChange =
  | { action: "add"; journey: SjManualJourney }
  /** `baseUpdatedAt`: the journey's updatedAt as the editor last saw it. A different one means another device changed it. */
  | { action: "update"; journey: SjManualJourney; baseUpdatedAt?: string | null }
  | { action: "delete"; id: string; baseUpdatedAt?: string | null };

export type JourneysChangeResult =
  | { ok: true; version: number; items: SjManualJourney[]; previous: SjManualJourney | null }
  | { ok: false; code: "stale" | "missing" | "full" | "exists" | "invalid"; message: string; version: number; items: SjManualJourney[] };

export const STALE_JOURNEY_MESSAGE = "This journey was changed on another device a moment ago. Reload and try again: nothing was saved.";
export const STALE_DIARY_MESSAGE = "The diary changed since you opened it. Reload and try again.";

export function applyJourneysChange(doc: JourneysDoc, change: JourneysChange, ifVersion: number | null | undefined, max: number): JourneysChangeResult {
  const refuse = (code: Extract<JourneysChangeResult, { ok: false }>["code"], message: string): JourneysChangeResult => ({ ok: false, code, message, version: doc.version, items: doc.items });
  if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== doc.version) return refuse("stale", STALE_DIARY_MESSAGE);
  if (change.action === "add") {
    if (!change.journey?.id) return refuse("invalid", "No journey given.");
    if (doc.items.some((j) => j.id === change.journey.id)) return refuse("exists", "That journey is already saved.");
    if (doc.items.length >= max) return refuse("full", `Up to ${max} manual journeys.`);
    return { ok: true, version: doc.version + 1, items: [...doc.items, change.journey], previous: null };
  }
  const id = change.action === "delete" ? change.id : change.journey?.id;
  const existing = doc.items.find((j) => j.id === id) ?? null;
  if (!existing) return refuse("missing", "That journey no longer exists.");
  if (change.baseUpdatedAt && change.baseUpdatedAt !== existing.updatedAt) return refuse("stale", STALE_JOURNEY_MESSAGE);
  if (change.action === "delete") return { ok: true, version: doc.version + 1, items: doc.items.filter((j) => j.id !== id), previous: existing };
  return { ok: true, version: doc.version + 1, items: doc.items.map((j) => (j.id === id ? change.journey : j)), previous: existing };
}
