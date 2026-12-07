/**
 * Build-time and browser loading of tour landing pages.
 *
 * Build: live Worker (published tours only) → nothing. A Worker outage never breaks the build.
 * Draft previews: the built-in Garth Brooks template renders as a draft ONLY on preview builds
 * (NEXT_PUBLIC_EVENT_TOUR_DRAFTS = "1"); a production build never renders a draft.
 */
import { BESPOKE_PUBLIC_PAGES_ENABLED } from "@/lib/bespoke-public";
import { withBasePath } from "@/lib/paths";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import {
  GARTH_BROOKS_TEMPLATE,
  createEventTour,
  toTourView,
  type EventTourPublic,
} from "../../shared/event-tours";

export const EVENT_TOUR_DRAFTS_ENABLED = BESPOKE_PUBLIC_PAGES_ENABLED && process.env.NEXT_PUBLIC_EVENT_TOUR_DRAFTS === "1";

/** Built-in hero used until the owner uploads one in the dashboard. */
export const DEFAULT_TOUR_HERO = {
  src: "/events/country-concert-hero.webp",
  alt: "A country performer in a cowboy hat, seen from behind with an acoustic guitar, facing a large concert crowd under stage lights",
};

export function tourHeroSrc(tour: EventTourPublic): { src: string; alt: string } {
  if (tour.hero) return { src: `${resolveWorkerBaseUrl()}/events/tours/hero/${tour.id}?v=${tour.hero.stamp}`, alt: tour.hero.alt };
  return { src: withBasePath(DEFAULT_TOUR_HERO.src), alt: DEFAULT_TOUR_HERO.alt };
}

function templateDraft(): EventTourPublic | null {
  const created = createEventTour(GARTH_BROOKS_TEMPLATE, new Date("2026-12-07T00:00:00Z"));
  return created.ok ? toTourView(created.record) : null;
}

export async function loadBuildTimeEventTours(): Promise<{ tour: EventTourPublic; published: boolean }[]> {
  if (!BESPOKE_PUBLIC_PAGES_ENABLED) return [];
  const out = new Map<string, { tour: EventTourPublic; published: boolean }>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(`${resolveWorkerBaseUrl()}/events/tours/public`, { signal: controller.signal, cache: "no-store" });
    if (response.ok) {
      const data = (await response.json()) as { tours?: EventTourPublic[] };
      for (const tour of data.tours ?? []) out.set(tour.id, { tour, published: true });
    }
  } catch {
    /* fall through: a Worker outage never breaks the build */
  } finally {
    clearTimeout(timer);
  }
  if (EVENT_TOUR_DRAFTS_ENABLED) {
    const draft = templateDraft();
    if (draft && !out.has(draft.id)) out.set(draft.id, { tour: draft, published: false });
  }
  return [...out.values()];
}
