import type { EventTourPublic } from "../../shared/event-tours";

/**
 * Race-day pages (for example Down Royal Boxing Day) use race wording instead of concert wording.
 * A page counts as race day when every one of its venues is a racecourse, so existing concert
 * and tour pages are never affected and no stored page data or dashboard field changes.
 */
export function isRaceDayTour(tour: Pick<EventTourPublic, "venues">): boolean {
  return tour.venues.length > 0 && tour.venues.every((v) => /racecourse/i.test(v.venueName));
}
