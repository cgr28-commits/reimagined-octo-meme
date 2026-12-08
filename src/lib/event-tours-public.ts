/**
 * Tour landing pages: the pieces that are safe in the browser (flag, default hero, hero address).
 * Build-time loading of the pages lives in event-tours-build.ts (server only: it reads a file).
 *
 * Draft previews: the built-in Garth Brooks template renders as a draft ONLY on preview builds
 * (NEXT_PUBLIC_EVENT_TOUR_DRAFTS = "1"); a production build never renders a draft.
 */
import { EVENTS_REQUEST_PAGES_ENABLED } from "@/lib/events-public";
import { withBasePath } from "@/lib/paths";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { EventTourPublic } from "../../shared/event-tours";

export const EVENT_TOUR_DRAFTS_ENABLED = EVENTS_REQUEST_PAGES_ENABLED && process.env.NEXT_PUBLIC_EVENT_TOUR_DRAFTS === "1";

/**
 * Built-in hero used until the owner uploads one in the dashboard. AI-generated artwork supplied
 * by the owner: a generic country performer seen from behind. It is NOT a photograph of any
 * artist and no artist image rights are claimed; the page carries a non-affiliation notice.
 */
export const DEFAULT_TOUR_HERO = {
  src: "/events/country-concert-hero.webp",
  alt: "Illustration of a country performer in a cowboy hat, seen from behind with an acoustic guitar, facing a large concert crowd under stage lights",
};

export function tourHeroSrc(tour: EventTourPublic): { src: string; alt: string } {
  if (tour.hero) return { src: `${resolveWorkerBaseUrl()}/events/tours/hero/${tour.id}?v=${tour.hero.stamp}`, alt: tour.hero.alt };
  return { src: withBasePath(DEFAULT_TOUR_HERO.src), alt: DEFAULT_TOUR_HERO.alt };
}
