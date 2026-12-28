/**
 * Golf course landing pages (owner decision, 28 Dec 2026: build now; the SEO freeze is lifted
 * for these three pages only). Also used as Google Ads landing pages, so each course has its
 * own URL.
 *
 * Owner rules: approximate road distances only, never driving times; course facts checked
 * against the course's official website, anything unchecked listed as unverified; customers go
 * to the golf enquiry tool, not the instant airport quote; transportation only; no prices, VAT,
 * surcharges, "chauffeur", "high-spec", Ryder Cup, fleet, or guaranteed luggage, golf bag or
 * vehicle sizes; groups of up to 16 are enquiries only; Business Class on request; waiting time
 * (up to 60 minutes) on airport pickups only; no phone number on these pages (it is on Contact).
 */
import type { GolfCourseId } from "../../shared/golf-enquiry";
import { GOLF_TRANSFERS_PATH, GOLF_TRANSPORT_ONLY } from "./golf-transfers-content";

/** Owner-approved wording, 24 Dec 2026. Do not reword. */
export const GOLF_CLUBS_WORDING =
  "Travelling with golf clubs? Please let us know how many golf bags, suitcases and passengers are travelling so we can confirm suitable transport arrangements before booking.";

export const GOLF_GROUPS_WORDING =
  "Groups of up to 16 are welcome to enquire. A group request is an enquiry only, not a booking, and is subject to vehicle availability.";

export const GOLF_BUSINESS_CLASS_WORDING = "Business Class is available on request, subject to availability.";

export const GOLF_AIRPORT_PICKUP_WORDING =
  "On airport pickups your flight is monitored and up to 60 minutes' waiting is included.";

/**
 * Distances: Google Maps, usual fastest route, each direction, checked 28 December 2026.
 * Stored as Google gave them (miles to one decimal; a figure given in kilometres is converted)
 * and shown rounded to the nearest mile with "About". The kilometre figure is the shown mile
 * figure converted, so the two always agree.
 */
export const GOLF_DISTANCE_NOTE =
  "Approximate road distances by the usual fastest route, checked on 28 December 2026. The route on the day can differ.";

export type GolfCourseDistance = {
  airport: string;
  airportPath: string;
  /** Miles by road from the airport to the course, as measured. */
  toCourse: number;
  /** Miles by road from the course to the airport, as measured. */
  toAirport: number;
};

export type GolfCoursePageData = {
  slug: string;
  path: string;
  courseId: GolfCourseId;
  /** Full name, as the course's own website gives it. */
  name: string;
  /** Short name for buttons and links. */
  shortName: string;
  area: string;
  h1: string;
  seoTitle: string;
  seoDescription: string;
  intro: string;
  /** Licensed hero photograph, or null for a placeholder. */
  hero: null | {
    base: string;
    alt: string;
    credit: { text: string; sourceUrl: string };
    position: string;
  };
  distances: GolfCourseDistance[];
  facts: string[];
  unverified: string[];
  official: { label: string; href: string };
  townLink: { label: string; path: string };
  areaServed: string[];
};

const AIRPORTS = {
  bfs: { airport: "Belfast International Airport", airportPath: "/airports/belfast-international/" },
  bhd: { airport: "Belfast City Airport", airportPath: "/airports/belfast-city/" },
  dub: { airport: "Dublin Airport", airportPath: "/airports/dublin/" },
} as const;

export const GOLF_FACTS_CHECKED = "Course details checked against the course's own website on 28 December 2026.";

export const GOLF_COURSE_PAGES: GolfCoursePageData[] = [
  {
    slug: "royal-portrush",
    path: `${GOLF_TRANSFERS_PATH}royal-portrush/`,
    courseId: "royal-portrush",
    name: "Royal Portrush Golf Club",
    shortName: "Royal Portrush",
    area: "Portrush, County Antrim",
    h1: "Private Transfers to Royal Portrush Golf Club",
    seoTitle: "Private Transfer to Royal Portrush Golf Club | Airport Taxi",
    seoDescription:
      "Private golf transfers to Royal Portrush Golf Club from Dublin Airport, Belfast International and Belfast City. Private driver, booked in advance.",
    intro:
      "Private golf transfers and taxi journeys between Dublin Airport, Belfast International, Belfast City and Royal Portrush Golf Club, with a private driver booked in advance.",
    hero: {
      base: "/images/hero/optimized/royal-portrush",
      alt: "Aerial view of Whiterocks beach and the links of Royal Portrush Golf Club, looking towards Portrush",
      credit: {
        text: "Royal Portrush and Whiterocks beach, photo by Adam Montgomery on Unsplash",
        sourceUrl: "https://unsplash.com/photos/VkUgPt4AVWs",
      },
      position: "50% 60%",
    },
    distances: [
      { ...AIRPORTS.bfs, toCourse: 46.4, toAirport: 45.8 },
      { ...AIRPORTS.bhd, toCourse: 61.8, toAirport: 59.8 },
      { ...AIRPORTS.dub, toCourse: 156.6, toAirport: 156 },
    ],
    facts: [
      "The club is on Dunluce Road, Portrush, County Antrim, BT56 8JQ.",
      "It was formed in 1888.",
      "It has two courses, the Dunluce Links and the Valley Links.",
      "The architect Harry Colt was engaged in 1929.",
      "The Open was played here in 1951, 2019 and 2025.",
    ],
    unverified: ["Visitor tee times and booking arrangements. Please check with the club."],
    official: { label: "Royal Portrush Golf Club website", href: "https://www.royalportrushgolfclub.com/" },
    townLink: { label: "Coleraine airport transfers", path: "/locations/coleraine-airport-taxis/" },
    areaServed: ["Portrush", "County Antrim", "Northern Ireland"],
  },
  {
    slug: "royal-county-down",
    path: `${GOLF_TRANSFERS_PATH}royal-county-down/`,
    courseId: "royal-county-down",
    name: "Royal County Down Golf Club",
    shortName: "Royal County Down",
    area: "Newcastle, County Down",
    h1: "Private Transfers to Royal County Down Golf Club",
    seoTitle: "Private Transfer to Royal County Down | Airport Taxi",
    seoDescription:
      "Private golf transfers to Royal County Down Golf Club in Newcastle from Dublin Airport, Belfast International and Belfast City. Private driver, booked in advance.",
    intro:
      "Private golf transfers and taxi journeys between Dublin Airport, Belfast International, Belfast City and Royal County Down Golf Club in Newcastle, with a private driver booked in advance.",
    hero: null,
    distances: [
      { ...AIRPORTS.bfs, toCourse: 41.2, toAirport: 40.2 },
      { ...AIRPORTS.bhd, toCourse: 32.8, toAirport: 35.8 },
      { ...AIRPORTS.dub, toCourse: 81.4, toAirport: 81.3 },
    ],
    facts: [
      "The club is in Newcastle, County Down, beside the Mourne Mountains.",
      "It was founded in 1889.",
      "It has two courses, the Championship Links and the Annesley Links.",
      "It hosted the Curtis Cup in 1968 and the Walker Cup in 2007.",
      "The Senior Open Championship was played here in 2000, 2001 and 2002.",
      "The club welcomes visitors, and tee times are booked with the club.",
    ],
    unverified: ["The club's street address and postcode."],
    official: { label: "Royal County Down Golf Club website", href: "https://www.royalcountydown.org/" },
    townLink: { label: "Newcastle airport transfers", path: "/locations/newcastle-airport-taxis/" },
    areaServed: ["Newcastle, County Down", "County Down", "Northern Ireland"],
  },
  {
    slug: "lough-erne-resort",
    path: `${GOLF_TRANSFERS_PATH}lough-erne-resort/`,
    courseId: "lough-erne",
    name: "Lough Erne Resort",
    shortName: "Lough Erne Resort",
    area: "Enniskillen, County Fermanagh",
    h1: "Private Transfers to Lough Erne Resort Golf",
    seoTitle: "Private Transfer to Lough Erne Resort Golf | Airport Taxi",
    seoDescription:
      "Private golf transfers to Lough Erne Resort, Enniskillen, from Dublin Airport, Belfast International and Belfast City. Private driver, booked in advance.",
    intro:
      "Private golf transfers and taxi journeys between Dublin Airport, Belfast International, Belfast City and the golf courses at Lough Erne Resort near Enniskillen, with a private driver booked in advance.",
    hero: null,
    distances: [
      { ...AIRPORTS.bfs, toCourse: 87.6, toAirport: 86.7 },
      { ...AIRPORTS.bhd, toCourse: 92.3, toAirport: 90.9 },
      { ...AIRPORTS.dub, toCourse: 106.3, toAirport: 106 },
    ],
    facts: [
      "The resort is on Belleek Road, Enniskillen, County Fermanagh, BT93 7ED.",
      "It has 36 holes across two courses, the Faldo Course and the Castle Hume Course.",
      "The Faldo Course was designed by Sir Nick Faldo.",
      "The Castle Hume Course has hosted the Ulster PGA Championship ten times.",
      "Visitors can book a tee time through the resort.",
    ],
    unverified: [
      "The par of each course. The resort's website gives more than one figure.",
      "The year the Faldo Course opened.",
    ],
    official: { label: "Lough Erne Resort golf website", href: "https://www.lougherneresort.com/golf" },
    townLink: { label: "Enniskillen airport transfers", path: "/locations/enniskillen-airport-taxis/" },
    areaServed: ["Enniskillen", "County Fermanagh", "Northern Ireland"],
  },
];

export function getGolfCoursePage(slug: string): GolfCoursePageData | undefined {
  return GOLF_COURSE_PAGES.find((c) => c.slug === slug);
}

/** Course page path for a course on the main Golf Transfers page, if it has one. */
export function golfCoursePagePath(courseName: string): string | undefined {
  return GOLF_COURSE_PAGES.find((c) => c.shortName === courseName || c.name === courseName)?.path;
}

export function roundMiles(miles: number): number {
  return Math.round(miles);
}

export function milesToKm(miles: number): number {
  return Math.round(miles * 1.609344);
}

export function golfCourseFaqs(c: GolfCoursePageData) {
  const [bfs, bhd, dub] = c.distances;
  return [
    {
      question: `How do I arrange a private transfer to ${c.shortName}?`,
      answer: `Send a golf enquiry with your dates, airport or accommodation, passengers and luggage. We reply with a personalised quotation for the journeys you need. Nothing is booked until you accept your quote.`,
    },
    {
      question: `How far is ${c.shortName} from the airports?`,
      answer: `By road it is about ${roundMiles(bfs.toCourse)} miles from Belfast International Airport, about ${roundMiles(bhd.toCourse)} miles from Belfast City Airport and about ${roundMiles(dub.toCourse)} miles from Dublin Airport. These are approximate distances.`,
    },
    {
      question: `Can you take us from Dublin Airport to ${c.shortName}?`,
      answer: `Yes, subject to availability. We collect from Dublin Airport, Belfast International and Belfast City, and can take you to the course or to your accommodation. ${GOLF_AIRPORT_PICKUP_WORDING}`,
    },
    { question: "Can we bring our golf clubs?", answer: GOLF_CLUBS_WORDING },
    { question: "We are a group. Can you help?", answer: `${GOLF_GROUPS_WORDING} ${GOLF_BUSINESS_CLASS_WORDING}` },
    {
      question: "Do you book tee times or accommodation?",
      answer: GOLF_TRANSPORT_ONLY.replace("We provide", "No. We provide"),
    },
  ];
}
