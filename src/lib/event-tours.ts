import type { BelfastEventPublic } from "../../shared/belfast-events";

/**
 * Artist / tour landing pages. One page can cover many dates and venues.
 *
 * Owner rules (Dec 2026):
 *  - SEO-page approval is completely separate from event LISTING approval.
 *    `seoApproved` is the only switch that lets a tour page be indexed or listed in the
 *    sitemap; it defaults to false and is never set by approving an event listing.
 *  - Until `seoApproved` is true the page is a draft: noindex, no sitemap entry, and only
 *    reachable on preview builds (NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES=1). Production 404s.
 */
export type TourDate = {
  /** Stable id, never sent as a listed-event id (unknown ids are dropped by the worker). */
  id: string;
  date: string; // YYYY-MM-DD
  startTime?: string;
};

export type TourCity = {
  slug: string;
  city: string;
  country: "Northern Ireland" | "Republic of Ireland";
  venueName: string;
  venueArea: string;
  /** Rough position on the hero map (0-100 each axis). */
  map: { x: number; y: number };
  dates: TourDate[];
  about: string;
  getThere: string;
};

export type EventTour = {
  slug: string;
  path: string;
  artist: string;
  tourName: string;
  year: number;
  seoTitle: string;
  seoDescription: string;
  h1: string;
  intro: string;
  cities: TourCity[];
  seoApproved: boolean;
};

export const GARTH_BROOKS_IRELAND_2027: EventTour = {
  slug: "garth-brooks-ireland-2027",
  path: "/events/garth-brooks-ireland-2027/",
  artist: "Garth Brooks",
  tourName: "Garth Brooks Irish Tour 2027",
  year: 2027,
  seoTitle: "Garth Brooks Irish Tour 2027 Taxi & Transfers | Belfast, Galway, Kilkenny, Limerick, Cork",
  seoDescription:
    "Private taxi and transfer requests for all 11 Garth Brooks Irish Tour 2027 concerts: Belfast, Galway, Kilkenny, Limerick and Cork. Request a personalised quote, including collections after midnight.",
  h1: "Garth Brooks Irish Tour 2027 transfers",
  intro:
    "Private transport to and from every Garth Brooks concert on the Irish Tour 2027. Choose your city and date, tell us where you are travelling from and where you need to be taken afterwards, and we will check availability and send you a personal quotation.",
  seoApproved: false,
  cities: [
    {
      slug: "belfast",
      city: "Belfast",
      country: "Northern Ireland",
      venueName: "Boucher Road Playing Fields",
      venueArea: "Belfast",
      map: { x: 62, y: 18 },
      dates: [
        { id: "belfast-2027-05-21", date: "2027-05-21" },
        { id: "belfast-2027-05-22", date: "2027-05-22" },
        { id: "belfast-2027-05-23", date: "2027-05-23" },
      ],
      about:
        "The tour opens at Boucher Road Playing Fields in south Belfast with three concerts. Roads around the venue are busy before and after each show, so a pre-arranged driver and an agreed collection time make the evening far easier.",
      getThere:
        "We can collect you from your home, hotel or Belfast International and Belfast City airports, and bring you back after the concert, including late-night collections after midnight.",
    },
    {
      slug: "galway",
      city: "Galway",
      country: "Republic of Ireland",
      venueName: "Pearse Stadium",
      venueArea: "Salthill, Galway",
      map: { x: 22, y: 52 },
      dates: [
        { id: "galway-2027-05-29", date: "2027-05-29" },
        { id: "galway-2027-05-30", date: "2027-05-30" },
      ],
      about:
        "Two concerts at Pearse Stadium in Salthill. Galway accommodation fills early for a stadium weekend, so many fans stay further away and need a reliable way to and from the stadium.",
      getThere:
        "Tell us your hotel, address or airport and we will arrange your journey to the stadium and your collection afterwards, subject to availability.",
    },
    {
      slug: "kilkenny",
      city: "Kilkenny",
      country: "Republic of Ireland",
      venueName: "UPMC Nowlan Park",
      venueArea: "Kilkenny",
      map: { x: 52, y: 70 },
      dates: [
        { id: "kilkenny-2027-06-04", date: "2027-06-04" },
        { id: "kilkenny-2027-06-05", date: "2027-06-05" },
      ],
      about:
        "UPMC Nowlan Park hosts two concerts in Kilkenny city. It is a compact city with limited late-night options once the crowds leave, so booking your return in advance is sensible.",
      getThere:
        "We can take you from Kilkenny, nearby towns, Dublin or Belfast and arrange a collection at the time that suits you after the show.",
    },
    {
      slug: "limerick",
      city: "Limerick",
      country: "Republic of Ireland",
      venueName: "TUS Gaelic Grounds",
      venueArea: "Limerick",
      map: { x: 33, y: 66 },
      dates: [
        { id: "limerick-2027-06-11", date: "2027-06-11" },
        { id: "limerick-2027-06-12", date: "2027-06-12" },
      ],
      about:
        "Two concerts at the TUS Gaelic Grounds. Many fans fly into Shannon or travel from across Munster, which makes a single pre-arranged journey in each direction attractive.",
      getThere:
        "Request transport from your address, hotel or Shannon Airport, with a separate return destination if you are staying somewhere different afterwards.",
    },
    {
      slug: "cork",
      city: "Cork",
      country: "Republic of Ireland",
      venueName: "SuperValu Páirc Uí Chaoimh",
      venueArea: "Cork",
      map: { x: 38, y: 84 },
      dates: [
        { id: "cork-2027-06-18", date: "2027-06-18" },
        { id: "cork-2027-06-19", date: "2027-06-19" },
      ],
      about:
        "The tour closes with two concerts at SuperValu Páirc Uí Chaoimh. Final-weekend demand is high, so earlier requests give us the best chance of confirming availability.",
      getThere:
        "Tell us where you are starting from and where you need to finish, including Cork Airport, and we will quote each direction separately.",
    },
  ],
};

export const EVENT_TOURS: EventTour[] = [GARTH_BROOKS_IRELAND_2027];

export function getEventTour(slug: string): EventTour | undefined {
  return EVENT_TOURS.find((t) => t.slug === slug);
}

export function tourConcertCount(tour: EventTour): number {
  return tour.cities.reduce((n, c) => n + c.dates.length, 0);
}

/** Event details handed to the request form for a chosen city and date. */
export function tourDateAsEvent(tour: EventTour, city: TourCity, d: TourDate): BelfastEventPublic {
  return {
    id: `tour-${tour.slug}-${d.id}`,
    status: "published",
    title: `${tour.artist} – ${city.venueName}, ${city.city}`,
    category: "concert",
    categoryLabel: "Concert",
    venueName: city.venueName,
    venueArea: city.venueArea,
    date: d.date,
    ...(d.startTime ? { startTime: d.startTime } : {}),
    summary: `${tour.tourName} at ${city.venueName}, ${city.city}.`,
  };
}

/** Only an owner-approved tour is ever indexable or listed in the sitemap. */
export function tourIsIndexable(tour: EventTour): boolean {
  return tour.seoApproved === true;
}
