/**
 * Build-time loading of tour landing pages (server only: used by the /events/ pages while the
 * site is built, never bundled for the browser).
 *
 * Published tours come from the list scripts/generate-sitemap.mjs resolved for THIS build
 * (public/events/tour-pages.json), so the pages and the sitemap always agree. Outside a build
 * (for example `npm run dev`) the Worker is asked directly. A Worker outage never breaks a build.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";
import { EVENT_TOUR_DRAFTS_ENABLED } from "@/lib/event-tours-public";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { GARTH_BROOKS_TEMPLATE, createEventTour, toTourView, type EventTourPublic } from "../../shared/event-tours";

function templateDraft(): EventTourPublic | null {
  const created = createEventTour(GARTH_BROOKS_TEMPLATE, new Date("2026-12-07T00:00:00Z"));
  return created.ok ? toTourView(created.record) : null;
}

/** Written by scripts/generate-sitemap.mjs at the start of every `npm run build`. */
type TourBuildManifest = { generatedAtMs?: number; source?: string; tours?: EventTourPublic[] };
const BUILD_MANIFEST_MAX_AGE_MS = 30 * 60_000;

/**
 * The published tours this BUILD was resolved with (one list for the pages and the sitemap).
 * Only a file written by this build is used; an older or missing file (for example `npm run dev`)
 * returns null and the Worker is asked directly instead.
 */
async function readBuildManifest(): Promise<EventTourPublic[] | null> {
  try {
    const raw = await readFile(join(process.cwd(), "public", "events", "tour-pages.json"), "utf8");
    const manifest = JSON.parse(raw) as TourBuildManifest;
    const age = typeof manifest.generatedAtMs === "number" ? Date.now() - manifest.generatedAtMs : Number.NaN;
    if (!Number.isFinite(age) || age < 0 || age > BUILD_MANIFEST_MAX_AGE_MS) return null;
    return Array.isArray(manifest.tours) ? manifest.tours : null;
  } catch {
    return null;
  }
}

async function fetchPublishedTours(): Promise<EventTourPublic[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(`${resolveWorkerBaseUrl()}/events/tours/public`, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) return [];
    const data = (await response.json()) as { tours?: EventTourPublic[] };
    return data.tours ?? [];
  } catch {
    return []; // a Worker outage never breaks a local build
  } finally {
    clearTimeout(timer);
  }
}

export async function loadBuildTimeEventTours(): Promise<{ tour: EventTourPublic; published: boolean }[]> {
  if (!EVENTS_REQUEST_PAGES_ENABLED) return [];
  const out = new Map<string, { tour: EventTourPublic; published: boolean }>();
  const published = (await readBuildManifest()) ?? (await fetchPublishedTours());
  for (const tour of published) out.set(tour.id, { tour, published: true });
  if (EVENT_TOUR_DRAFTS_ENABLED) {
    const draft = templateDraft();
    if (draft && !out.has(draft.id)) out.set(draft.id, { tour: draft, published: false });
  }
  return [...out.values()];
}
