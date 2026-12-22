import {
  FAQ_CANCEL_ANSWER,
  FLIGHT_MONITORING_FAQ_ANSWER,
  FLIGHT_MONITORING_SHORT,
} from "../../shared/cancellation-policy";
import { AIRPORT_HERO } from "./airport-hero";
import { withBasePath } from "./paths";

export const SITE = {
  name: "My Airport Taxi NI",
  tagline: "Airport and long-distance private transfers across Northern Ireland",
  landline: "+447549815538",
  landlineDisplay: "07549 815538",
  /** Office landline (028 9602 2952): desktop header number and mobile Call button. */
  officeLandline: "+442896022952",
  officeLandlineDisplay: "028 9602 2952",
  whatsapp: "447549815538",
  whatsappUsername: "belfasttaxi",
  whatsappDefaultMessage: "Hi, I'd like some help.",
  /**
   * WhatsApp quote assistant — mobile header button and "Need help?". Runs on the
   * business's own number (07549 815538), moved onto 360dialog in Oct 2026.
   */
  whatsappAssistant: "447549815538",
  whatsappAssistantDisplay: "07549 815538",
  /**
   * false = those buttons open the business number instead (e.g. while Meta is still
   * approving the assistant's display name). Set back to true once replies work.
   */
  whatsappAssistantLive: true,
  email: "bookings@myairporttaxini.co.uk",
  url: "https://www.myairporttaxini.co.uk",
} as const;

/**
 * Public SEO / snippet-safe brand blurb — no “from £X” or starting-price marketing.
 * Prefer this in meta, JSON-LD, and footer so search snippets stay aligned.
 */
export const SITE_PUBLIC_SEO_BLURB =
  "Professional airport transfers with clear fixed pricing. Book online 24/7.";

/** Longer homepage / LocalBusiness description (still no static £ amounts). */
export const SITE_PUBLIC_SEO_DESCRIPTION = `${SITE_PUBLIC_SEO_BLURB} Airport pickup and drop-off, flight monitoring, and secure online booking across Northern Ireland and beyond.`;

/** Homepage `<title>` — keep exact; other pages must stay unique. */
export const HOMEPAGE_SEO_TITLE = "Airport Taxi Belfast, NI & Ireland | My Airport Taxi NI";

/** Homepage meta description — waiting applies to airport pickups only. */
export const HOMEPAGE_SEO_DESCRIPTION =
  "Fixed-fare airport taxis from Belfast and across NI to Belfast International, Belfast City and Dublin. Instant online quote and a 5% return discount.";

/**
 * Temporary public holding page. When enabled and before `until`, the site shows
 * a branded offline page (ops routes stay available). After `until`, the full
 * site returns automatically — set enabled back to false when you tidy up.
 */
export const SITE_OFFLINE = {
  enabled: false,
  /** ISO UTC — used when enabled for the expected-return label. */
  until: "2026-08-14T16:00:00.000Z",
  message:
    "We're temporarily offline for a short break and will be back within 48 hours.",
} as const;

/** Paths that stay live while SITE_OFFLINE is active (bookings ops / legal). */
export const SITE_OFFLINE_ALLOWLIST = [
  "/driver-accept",
  "/driver",
  "/owner",
  "/admin",
  "/track",
  "/unsubscribe",
  "/booking-confirmed",
  "/pay",
  "/personal-quote",
  "/quick-quote",
  "/book-quote",
  "/quote",
  "/manage-booking",
  "/tap",
  "/tip",
] as const;

/**
 * Soft-disable public services without deleting code.
 * Set a flag back to true to restore nav, homepage sections, and routes.
 */
export const SERVICE_FLAGS = {
  dayTrips: true,
  chauffeur: false,
  /** Address-to-address quoting UI — code retained in QuoteCard. */
  addressToAddress: true,
  /** George Best Belfast City Airport (BHD). */
  belfastCityAirport: true,
  /** Public tracking demo hub + owner/driver demo links. */
  trackingDemo: false,
  /**
   * Customer SumUp “Pay now” on the website for instant-price vehicles
   * (Standard Saloon / Estate / Minibus). Enquiry-only vehicles still use Request to book.
   */
  customerSumUpPay: true,
  /**
   * Customer website live tracking (homepage section, nav, /track map).
   * Off: drivers share their live location manually on WhatsApp, and the
   * dashboard opens WhatsApp for Driver on the way / Arrived.
   */
  liveDriverTracking: false,
  /** Public driver dashboard — enabled for journey tracking on phone. */
  driverDashboard: true,
} as const;

export type ServiceFlagKey = keyof typeof SERVICE_FLAGS;

export const ALL_NAV_LINKS = [
  { label: "Airports", href: "/airports/", service: null },
  { label: "Long-Distance Transfers", href: "/long-distance-transfers/", service: "addressToAddress" as const },
  { label: "Locations", href: "/locations/", service: "addressToAddress" as const },
  { label: "Train Station", href: "/belfast-grand-central-station-taxi/", service: null },
  { label: "Concerts & Events", href: "/events/", service: null },
  { label: "Cruise Transfers", href: "/belfast-cruise-terminal-transfers/", service: null },
  { label: "Tours", href: "/tours/", service: "dayTrips" as const },
  { label: "Vehicles", href: "/#vehicles", service: null },
  { label: "Chauffeur", href: "/#chauffeur", service: "chauffeur" as const },
  { label: "Check Flights", href: "/#flight-status", service: null },
  { label: "Driver Tracking", href: "/#driver-tracking", service: "liveDriverTracking" as const },
  { label: "Areas We Cover", href: "/#areas", service: null },
  { label: "Why Us", href: "/#why-us", service: null },
  { label: "FAQ", href: "/#faq", service: null },
] as const;

function isServiceEnabled(service: ServiceFlagKey | null): boolean {
  if (!service) {
    return true;
  }
  return SERVICE_FLAGS[service];
}

/** Public nav — filtered by SERVICE_FLAGS (code for hidden services is retained). */
export const NAV_LINKS = ALL_NAV_LINKS.filter((link) => isServiceEnabled(link.service)).map(
  ({ label, href }) => ({ label, href }),
);

/**
 * Compact mobile header CTAs only (logo + Menu stay in the bar).
 * Airports / Manage Your Booking live in the hamburger menu on mobile.
 */
export const ALL_MOBILE_QUICK_LINKS = [
  { label: "Get a Quote", href: "/#quote", highlight: true, service: null },
] as const;

export const MOBILE_QUICK_LINKS = ALL_MOBILE_QUICK_LINKS.filter((link) =>
  isServiceEnabled(link.service),
).map(({ label, href, ...rest }) => ({
  label,
  href,
  ...("highlight" in rest ? { highlight: rest.highlight } : {}),
}));

export const ALL_FLIGHT_AIRPORTS = [
  {
    code: "BFS",
    name: "Belfast International",
    subtitle: "Aldergrove",
    officialUrl: "https://www.belfastairport.com/flights/live-flight-information/",
    arrivalsUrl: "https://www.belfastairport.com/flights/arrivals",
    departuresUrl: "https://www.belfastairport.com/flights/departures",
  },
  {
    code: "BHD",
    name: "George Best Belfast City",
    subtitle: "The Heart of Belfast",
    officialUrl: "https://www.belfastcityairport.com/Flight-Info",
    arrivalsUrl: "https://www.belfastcityairport.com/Flight-Info/Arrivals",
    departuresUrl: "https://www.belfastcityairport.com/Flight-Info/Departures",
  },
  {
    code: "DUB",
    name: "Dublin Airport",
    subtitle: "Cross-border transfers",
    officialUrl: "https://www.dublinairport.com/flight-information",
    arrivalsUrl: "https://www.dublinairport.com/flight-information/live-arrivals",
    departuresUrl: "https://www.dublinairport.com/flight-information/live-departures",
  },
  {
    code: "LDY",
    name: "City of Derry",
    subtitle: "Derry~Londonderry",
    officialUrl: "https://www.cityofderryairport.com/flight-information/live-flight-information/",
    arrivalsUrl: "https://www.cityofderryairport.com/flight-information/live-flight-information/",
    departuresUrl: "https://www.cityofderryairport.com/flight-information/live-flight-information/",
  },
] as const;

/** Public flight-status airports — BHD soft-hidden via SERVICE_FLAGS.belfastCityAirport. */
export const FLIGHT_AIRPORTS = ALL_FLIGHT_AIRPORTS.filter(
  (airport) => SERVICE_FLAGS.belfastCityAirport || airport.code !== "BHD",
);

function airportHeroSlideImage(code: keyof typeof AIRPORT_HERO) {
  return withBasePath(`/images/hero/optimized/${AIRPORT_HERO[code].heroBase}-1920.jpg`);
}

export const ALL_HERO_SLIDES = [
  {
    airportCode: "BFS",
    title: "Belfast International Airport Transfers",
    subtitle:
      "Reliable transfers to and from Aldergrove (BFS) with flight tracking, meet & greet, and 60 minutes complimentary waiting time.",
    image: airportHeroSlideImage("BFS"),
    alt: AIRPORT_HERO.BFS.alt,
    imageClass:
      "hero-photo max-md:scale-[0.88] max-md:origin-center max-md:[object-position:center_40%] md:[object-position:center_center]",
  },
  {
    airportCode: "BFS",
    title: "Belfast International Airport Transfers",
    subtitle:
      "Reliable transfers to and from Aldergrove (BFS) with flight tracking, meet & greet, and 60 minutes complimentary waiting time.",
    image: airportHeroSlideImage("BFS"),
    alt: AIRPORT_HERO.BFS.alt,
    imageClass:
      "hero-photo max-md:scale-[0.9] max-md:origin-center max-md:[object-position:center_35%] md:[object-position:center_45%]",
  },
  {
    airportCode: "BHD",
    title: "Belfast City Airport Transfers",
    subtitle:
      "Quick transfers to George Best Belfast City Airport (BHD) — ideal for business trips and short-haul flights.",
    image: airportHeroSlideImage("BHD"),
    alt: AIRPORT_HERO.BHD.alt,
    imageClass:
      "hero-photo max-md:scale-[0.88] max-md:origin-center max-md:[object-position:center_35%] md:[object-position:center_center]",
  },
  {
    airportCode: "BHD",
    title: "Belfast City Airport Transfers",
    subtitle:
      "Quick transfers to George Best Belfast City Airport (BHD) — ideal for business trips and short-haul flights.",
    image: airportHeroSlideImage("BHD"),
    alt: AIRPORT_HERO.BHD.alt,
    imageClass:
      "hero-photo max-md:scale-[0.9] max-md:origin-center max-md:[object-position:center_45%] md:[object-position:center_center]",
  },
  {
    airportCode: "DUB",
    title: "Dublin Airport Transfers",
    subtitle:
      "Comfortable cross-border transfers to Dublin Airport (DUB) with experienced drivers from Northern Ireland.",
    image: airportHeroSlideImage("DUB"),
    alt: AIRPORT_HERO.DUB.alt,
    imageClass:
      "hero-photo max-md:scale-[0.88] max-md:origin-center max-md:[object-position:center_30%] md:[object-position:center_35%]",
  },
  {
    airportCode: "DUB",
    title: "Dublin Airport Transfers",
    subtitle:
      "Comfortable cross-border transfers to Dublin Airport (DUB) with experienced drivers from Northern Ireland.",
    image: airportHeroSlideImage("DUB"),
    alt: AIRPORT_HERO.DUB.alt,
    imageClass:
      "hero-photo max-md:scale-[0.9] max-md:origin-center max-md:[object-position:center_40%] md:[object-position:center_center]",
  },
  {
    airportCode: "LDY",
    title: "City of Derry Airport Transfers",
    subtitle:
      "Transfers between City of Derry Airport (LDY) and the greater Belfast area — departures from Bangor and Belfast, or airport collections at LDY arrivals.",
    image: airportHeroSlideImage("LDY"),
    alt: AIRPORT_HERO.LDY.alt,
    imageClass:
      "hero-photo max-md:scale-[0.88] max-md:origin-center max-md:[object-position:center_22%] md:[object-position:center_30%]",
  },
  {
    airportCode: "LDY",
    title: "City of Derry Airport Transfers",
    subtitle:
      "Transfers between City of Derry Airport (LDY) and the greater Belfast area — departures from Bangor and Belfast, or airport collections at LDY arrivals.",
    image: airportHeroSlideImage("LDY"),
    alt: AIRPORT_HERO.LDY.alt,
    imageClass:
      "hero-photo max-md:scale-[0.9] max-md:origin-center max-md:[object-position:center_35%] md:[object-position:center_40%]",
  },
] as const;

/** Public hero slides — BHD soft-hidden via SERVICE_FLAGS.belfastCityAirport. */
export const HERO_SLIDES = ALL_HERO_SLIDES.filter(
  (slide) => SERVICE_FLAGS.belfastCityAirport || slide.airportCode !== "BHD",
);

/**
 * Single hero image for the homepage (faster load; H1 stays permanent).
 * Prefer the Antrim Coast landmark — strong Northern Ireland atmosphere.
 */
export const HERO_IMAGE = {
  image: withBasePath("/images/hero/antrim-coast.jpg"),
  alt: "Giant's Causeway and the Antrim Coast under blue skies",
  imageClass:
    "hero-photo max-md:scale-[0.88] max-md:origin-center max-md:[object-position:center_40%] md:[object-position:center_center]",
} as const;

/** Full airport catalogue (includes BHD for restore / pricing engine). */
export const ALL_AIRPORTS = [
  {
    code: "BFS",
    name: "Belfast International",
    basePrice: 45,
    /** Short customer-facing CTA shown on airport cards (not a marketing fare). */
    distance: "Get a fixed quote",
    duration: "~30 min from Belfast",
    mapLabel: "Belfast International Airport, Aldergrove, UK",
    mapLocation: { lat: 54.6575, lng: -6.2158 },
    description:
      "Direct transfers to and from Aldergrove with live flight monitoring and complimentary waiting time.",
  },
  {
    code: "BHD",
    name: "George Best Belfast City",
    basePrice: 34,
    distance: "Get a fixed quote",
    duration: "~15 min from city centre",
    mapLabel: "George Best Belfast City Airport, Belfast, UK",
    mapLocation: { lat: 54.6181, lng: -5.8724 },
    description:
      "Quick, convenient transfers to the heart of Belfast — ideal for business and short-haul flights.",
  },
  {
    code: "DUB",
    name: "Dublin Airport",
    basePrice: 180,
    distance: "Get a fixed quote",
    duration: "~2 hrs from Belfast",
    mapLabel: "Dublin Airport, Ireland",
    mapLocation: { lat: 53.4213, lng: -6.2701 },
    description:
      "Comfortable cross-border transfers between Belfast and Dublin Airport, with fixed quotes and applicable M1 tolls included.",
  },
  {
    code: "LDY",
    name: "City of Derry",
    basePrice: 35,
    distance: "Get a fixed quote",
    duration: "Belfast area to Derry Airport",
    mapLabel: "City of Derry Airport, Airport Road, Eglinton, UK",
    mapLocation: { lat: 55.0428, lng: -7.1611 },
    description:
      "Transfers between City of Derry Airport and the greater Belfast area — departures from Bangor, Belfast, Lisburn and surrounds, or airport collections at LDY arrivals heading east.",
  },
] as const;

/** Public airports — BHD soft-hidden via SERVICE_FLAGS.belfastCityAirport. */
export const AIRPORTS = ALL_AIRPORTS.filter(
  (airport) => SERVICE_FLAGS.belfastCityAirport || airport.code !== "BHD",
);
export const AREAS = [
  "Belfast City Centre",
  "Lisburn",
  "Bangor",
  "Newtownabbey",
  "Holywood",
  "Carrickfergus",
  "Antrim",
  "Ballyclare",
  "Ballymena",
  "Coleraine",
  "Derry / Londonderry",
  "Newry",
  "Armagh",
  "Portadown",
  "Lurgan",
  "Downpatrick",
  "Newcastle",
  "Larne",
  "Banbridge",
  "Enniskillen",
  "Omagh",
  "Cookstown",
  "Newtownards",
  "Comber",
  "Dundonald",
  "Hillsborough",
  "Carryduff",
  "Moira",
  "Glengormley",
  "Whiteabbey",
] as const;

export const WHY_CHOOSE_US = [
  {
    title: "Live flight monitoring",
    description: FLIGHT_MONITORING_SHORT,
  },
  {
    title: "A driver reserved for your journey",
    description:
      "Your confirmed transfer has a driver and pickup time allocated in advance, with travel-day updates provided where applicable. On travel day we email you when your driver is on the way, and they may share their live location via WhatsApp when appropriate.",
  },
  {
    title: "Business Class Meet & Greet",
    description:
      "Business Class airport pickups include Meet & Greet in arrivals with a name board and luggage assistance. Saloon, Estate and 7 Seater pickups use the agreed airport pickup point. Share your flight number when you book.",
  },
  {
    title: "60 minutes airport waiting",
    description:
      "Airport pickups include up to 60 minutes complimentary waiting time, giving you time to clear passport control, collect your luggage and make your way to the agreed pickup point.",
  },
  {
    title: "Clear fixed quotes",
    description:
      "See only the inclusions that apply to your journey — express airport fees where relevant, Dublin tolls where they apply, and simple fixed prices for address-to-address trips.",
  },
  {
    title: "Book online 24/7",
    description:
      "Request a transfer online any time — including early mornings, late nights, bank holidays and Christmas. Bookings are confirmed in advance for your chosen pickup time.",
  },
  {
    title: "Cars and 7-seater airport transfers",
    description:
      "Choose Saloon, Estate, Business Class or a 7 Seater Minibus when available. Saloon and Estate carry up to 4 passengers, Business Class up to 3 and the minibus up to 7; enter your travel date, time, passengers and luggage for a suitable vehicle and a fixed quote.",
  },
] as const;

export const DRIVER_TRACKING_HIGHLIGHTS = [
  {
    title: "Driver on the way email",
    description:
      "When your driver is coming to collect you, we send a Driver on the way email so you know they are en route.",
  },
  {
    title: "WhatsApp when appropriate",
    description:
      "Your driver may share their live location with you via WhatsApp when appropriate. Live location sharing stays manual inside WhatsApp.",
  },
  {
    title: "Arrived at pickup message",
    description:
      "When your driver arrives, you receive an arrival update and can continue on WhatsApp if you need anything.",
  },
] as const;

export const CHAUFFEUR_SERVICES = [
  {
    title: "Business travel",
    description:
      "Discreet, punctual transport for meetings, conferences, and corporate clients across Belfast and Northern Ireland.",
  },
  {
    title: "Airport & executive runs",
    description:
      "Premium airport transfers and executive journeys with flight monitoring, meet & greet, and complimentary waiting time.",
  },
  {
    title: "Events & special occasions",
    description:
      "Weddings, celebrations, and nights out — your driver on hand for pickups and drop-offs when you need them.",
  },
  {
    title: "As-directed hire",
    description:
      "Hourly or full-day private hire with multiple stops. Tell us your plans and we will quote for the journey.",
  },
] as const;

export const FAQS = [
  {
    question: "Are airport fees included?",
    answer:
      "Yes where they apply — they are part of your fixed fare, not optional extras. Dublin Airport pickup/parking (£5) is included on airport pickups together with M1 tolls where they apply; Dublin Airport drop-off fee is £0 (M1 tolls still apply). City of Derry Airport pickup (£2.50) and drop-off (£1) are included where they apply. Belfast International and Belfast City include Express Pickup or Express Drop-Off and the applicable access charge in the fixed fare. You only see the inclusions that match your direction of travel.",
  },
  {
    question: "How much airport waiting time is included?",
    answer:
      "Airport pickups include up to 60 minutes complimentary waiting time, giving you time to clear passport control, collect your luggage and make your way to the agreed pickup point. Pickups from non-airport locations include up to 10 minutes complimentary waiting time from the agreed pickup time. Waiting beyond the complimentary period may be charged.",
  },
  {
    question: "Do you monitor flights?",
    answer: FLIGHT_MONITORING_FAQ_ANSWER,
  },
  {
    question: "Is meet & greet available?",
    answer:
      "Meet & Greet with a name board and luggage assistance is included with Business Class airport pickups. For eligible Belfast International, Belfast City and Dublin airport collections, you can add optional Meet & Greet after your contact details at the price shown. Share your flight number so we can plan the collection.",
  },
  {
    question: "How many passengers can I book for?",
    answer:
      "Cars carry up to 4 passengers. A 7 Seater Minibus carries up to 7 when available. Enter your travel date and time with your passenger and suitcase numbers; the quote recommends a vehicle and shows the options available for your booking.",
  },
  {
    question: "Are tolls included?",
    answer:
      "Applicable road tolls are only mentioned when they form part of your quoted fare. Dublin Airport journeys include the M1 toll allowance on both pickup and drop-off legs. Ordinary Northern Ireland address-to-address journeys do not add separate toll charges.",
  },
  {
    question: "Can I book a return journey?",
    answer:
      "Yes — choose Return on the quote form. Each leg shows its own inclusions (for example drop-off fee outbound and pickup fee plus airport waiting on the return).",
  },
  {
    question: "How do I pay?",
    answer:
      "Get your fixed price online. Eligible Saloon and Estate bookings can be confirmed securely by card. On some website instant quotes you may also be offered Deposit + Cash: pay a card deposit to confirm, then pay the remaining balance in cash to your driver on the day. With Deposit + Cash, card payment is not available for the remaining balance. For journeys at least 30 days ahead you can instead pay a 20% card deposit and the balance by card later: we email a payment link 7 days before, and if it isn't paid 3 days before pickup the booking is cancelled and your deposit refunded in full. Short-notice pickups may need Owner availability confirmation before payment. Bank transfer can be arranged where agreed.",
  },
  {
    question: "Can I cancel my booking?",
    answer:
      FAQ_CANCEL_ANSWER,
  },
  {
    question: "Can I change the date or time of my booking?",
    answer:
      "You can request any change through Manage Your Booking more than 24 hours before your original pickup. From 24 hours before, until your pickup time, you can only ask online about minor details: flight numbers, flight delays, passengers, luggage and pickup instructions. For a new date, airport, pickup address or destination in that time, please message us on WhatsApp. Every request needs our approval and depends on availability and price. Your original booking stays confirmed and unchanged until we confirm the change in writing and receive any extra payment. A request we haven’t approved expires at your pickup time, and an extra payment must be made within 24 hours, or by your pickup time if sooner. Changing a booking never extends its cancellation deadline, and a non-refundable booking stays non-refundable. If we have sent you a personalised quote, contact us to change its date or time; if you saved a quote yourself on our website, changing the date recalculates the fare.",
  },
  {
    question: "What is included in the price?",
    answer:
      "Your fixed price depends on the journey. Airport pickups: 60 minutes complimentary waiting, plus Dublin Airport pickup/parking (£5) and M1 tolls where they apply, or City of Derry Airport pickup (£2.50) where charged. Airport drop-offs: City of Derry Airport drop-off (£1) where charged; Dublin Airport drop-off fee is £0 (M1 tolls still apply). Belfast International and Belfast City include Express Pickup or Express Drop-Off and the applicable access charge in the fixed fare. Address-to-address: fixed price for your journey with 10 minutes complimentary waiting at non-airport pickups.",
  },
  {
    question: "Do you cover City of Derry Airport?",
    answer:
      "Yes. City of Derry Airport (LDY) transfers are between LDY and the greater Belfast area (for example Belfast, Bangor, Lisburn and surrounds). Select City of Derry Airport in the quote tool — pickup (£2.50) or drop-off (£1) is included in your fixed fare where it applies.",
  },
  {
    question: "Do you cover journeys in the Republic of Ireland?",
    answer:
      "Yes. Confirmed Greater Belfast pickups can receive instant fixed quotes to addresses throughout Northern Ireland and the Republic of Ireland. Existing eligible airport routes keep their online quotes. Other out-of-area pickups use a tailored fixed-quote request where required.",
  },
  {
    question: "What is Business Class?",
    answer:
      "Business Class is a premium executive car, such as a Mercedes, BMW or Lexus, for up to 3 passengers. On journeys of 50 miles or more you can book it at the fixed price shown in the quote; on shorter journeys it is a request and we confirm the price and availability before you pay. Child seats are not available in Business Class.",
  },
  {
    question: "Do you do taxis to concerts and events?",
    answer:
      "Yes. We do fixed-price, pre-booked taxis to and from concerts, matches, shows and festivals in Belfast and Dublin. Upcoming events are listed on our Concerts & Events page (myairporttaxini.co.uk/events). For big events availability is limited, so booking early is advisable.",
  },
  {
    question: "Do you provide child seats or booster seats?",
    answer:
      "Child seats and boosters can be requested when you book, but availability is not guaranteed. Ask in advance so we can check. If a legally required child seat cannot be provided, we may be unable to carry the journey.",
  },
  {
    question: "Can I track my driver on the day of travel?",
    answer:
      "On travel day we email you when your driver is on the way. Your driver may share their live location with you via WhatsApp when appropriate. We do not use a website live-tracking page.",
  },
  {
    question: "What currency are prices quoted in?",
    answer:
      "All prices on this website are quoted in pounds sterling (GBP), including cross-border journeys unless we agree otherwise in writing before you travel.",
  },
] as const;

/** FAQs actually rendered on the homepage (schema must match this list). */
export function getVisibleFaqs() {
  return FAQS.filter((faq) => {
    if (!SERVICE_FLAGS.chauffeur && /chauffeur/i.test(faq.question)) {
      return false;
    }
    if (!SERVICE_FLAGS.dayTrips && /day trip/i.test(faq.question)) {
      return false;
    }
    return true;
  });
}

export const VEHICLE_FLEET = [
  {
    name: "Estate Car",
    capacity: "1–4 passengers",
    description:
      "1–4 passengers — spacious estate with a large boot for family holidays and airport luggage. Instant online price.",
    enquiryOnly: false,
    requestQuote: false,
    partnerOperated: false,
  },
  {
    name: "Standard Saloon",
    capacity: "1–4 passengers",
    description: "1–4 passengers — ideal for solo travellers and couples with light luggage. Instant online price.",
    enquiryOnly: false,
    requestQuote: false,
    partnerOperated: false,
  },
  {
    name: "Business Class",
    capacity: "1–4 passengers",
    description:
      "Premium executive vehicle. Book and pay online when Business Class is available.",
    enquiryOnly: false,
    requestQuote: false,
    partnerOperated: false,
  },
] as const;

export const VEHICLE_TYPES = [
  "Standard Saloon (1–4 passengers)",
  "Estate Car (1–4 passengers)",
  "Executive Saloon (1–4 passengers)",
  "Minibus (5–7 passengers)",
] as const;

export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const MINIBUS_VEHICLE_TYPE: VehicleType = "Minibus (5–7 passengers)";

/** Maximum passengers accepted on the online quote and booking form / APIs. */
export const MAX_ONLINE_PASSENGERS = 4;

/** Vehicles that cannot be instantly confirmed — enquiry / request-a-quote flow. */
export const ENQUIRY_ONLY_VEHICLE_TYPES: readonly VehicleType[] = [];

/** @deprecated Public site no longer offers Minibus quote-request — kept empty. */
export const REQUEST_QUOTE_VEHICLE_TYPES: readonly VehicleType[] = [];

/** Saloon, Estate and Executive can be paid online. Minibus is kept for owner short-notice and Quick Quote as well. */
export const INSTANT_PAY_VEHICLE_TYPES: readonly VehicleType[] = [
  "Standard Saloon (1–4 passengers)",
  "Estate Car (1–4 passengers)",
  "Executive Saloon (1–4 passengers)",
  MINIBUS_VEHICLE_TYPE,
];

/** @deprecated Not shown on the public site — retained for owner Quick Quote tooling. */
export const MINIBUS_PARTNER_NOTE =
  "Owner/Driver Quick Quote only: Minibus (5–7 passengers) uses existing central pricing for partner work. Not offered on the public website.";

/** Short guidance kept for ops/docs — not shown in the public quote UI. */
export const VEHICLE_BOOKING_GUIDANCE = [
  "1–4 passengers: Saloon or Estate instant quote where eligible. Pay online by card to confirm.",
  "Cars carry up to 4 passengers; the 7 Seater Minibus carries up to 7 when enabled and available.",
] as const;

export {
  isFivePlusLuggage,
  needsLuggageCapacityConfirmation,
  LUGGAGE_CAPACITY_CONFIRMATION_BODY,
  LUGGAGE_CAPACITY_CONFIRMATION_CTA,
  LUGGAGE_CAPACITY_CONFIRMATION_HEADING,
} from "../../shared/vehicle-capacity";

export function isVehicleEnquiryOnly(vehicleType: string): boolean {
  return (ENQUIRY_ONLY_VEHICLE_TYPES as readonly string[]).includes(vehicleType);
}

export function isVehicleRequestQuote(vehicleType: string): boolean {
  return (REQUEST_QUOTE_VEHICLE_TYPES as readonly string[]).includes(vehicleType);
}

export function isInstantPayVehicle(vehicleType: string): boolean {
  return (INSTANT_PAY_VEHICLE_TYPES as readonly string[]).includes(vehicleType);
}

/** Request-quote vehicles may show an indicative online price. Executive shows a fixed fare. */
export function showsOnlineGuidePrice(vehicleType: string): boolean {
  return isVehicleRequestQuote(vehicleType);
}
