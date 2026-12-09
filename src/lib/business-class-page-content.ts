/**
 * Copy, SEO and photography for the Business Class & Executive Transfers page
 * (/business-class/). Kept in one place so wording can be reviewed without
 * touching layout code.
 *
 * Rules (owner, Nov 2026): no named vehicle makes or models, no fleet claims, no
 * 7-seater as standard, no invented reviews, no automatic Business Class fare on
 * this page — enquiries are priced by hand.
 */

export const BUSINESS_CLASS_PAGE_PATH = "/business-class/";
export const BUSINESS_CLASS_ENQUIRY_ANCHOR = "executive-quote";

export const BUSINESS_CLASS_PAGE_SEO_TITLE = "Executive Transfers Belfast & Dublin Airport | My Airport Taxi NI";
export const BUSINESS_CLASS_PAGE_SEO_DESCRIPTION =
  "Premium Business Class airport transfers across Belfast and Northern Ireland, and to and from Dublin Airport. Request your personalised executive travel quote.";

export const BC_HERO = {
  eyebrow: "My Airport Taxi NI | Executive Travel",
  /** The single H1, shown on two lines (a hidden dash joins them for search engines and screen readers). */
  headlineLines: ["Business Class & Executive Transfers", "Belfast & Dublin Airport"],
  /** Shown beneath the H1 in smaller type; not part of the H1. */
  tagline: "Beyond the Ordinary.",
  copy:
    "Experience a higher standard of travel with premium executive airport transfers, corporate transport and private journeys throughout Belfast, Northern Ireland and to and from Dublin Airport.",
  primaryCta: "Request My Business Class Quote",
  secondaryCta: "Chat on WhatsApp",
} as const;

export const BC_INTRO = {
  eyebrow: "Business Class",
  headline: "A Higher Standard of Travel.",
  paragraphs: [
    "Experience a higher standard of travel with My Airport Taxi NI Business Class. Our premium executive transfer service is designed for business travellers, corporate guests and passengers who value comfort, professionalism and discretion.",
    "Whether you are travelling to Dublin Airport, arriving at Belfast International Airport, attending a business meeting in Belfast or arranging transport for visiting executives, our Business Class service provides a personalised travel experience tailored to your requirements.",
    "Every booking is pre-arranged and every detail is agreed in advance, so you deal directly with the people who will look after your travel.",
  ],
  facts: [
    { value: "1–3", label: "passengers per journey" },
    { value: "60", label: "minutes’ waiting on airport collections" },
    { value: "24h", label: "notice to cancel for a full refund" },
  ],
} as const;

export const BC_SERVICES_SECTION = {
  eyebrow: "Executive services",
  headline: "Premium Executive Travel Across Northern Ireland",
  copy:
    "From the airport kerb to the boardroom door, every journey is arranged personally and confirmed in advance.",
} as const;

export type BcService = {
  id: string;
  number: string;
  eyebrow: string;
  title: string;
  lead: string;
  points: readonly string[];
  note?: string;
  /** Optional sub-heading and sentence shown inside the service panel. */
  extra?: { heading: string; body: string };
  photoKey: BcPhotoKey;
};

export const BC_SERVICES: readonly BcService[] = [
  {
    id: "executive-airport-transfers",
    number: "01",
    eyebrow: "Airport",
    title: "Executive Airport Transfers",
    lead:
      "Premium airport travel for business travellers and private clients, in both directions between Belfast, Northern Ireland and Dublin Airport, arranged around your flight rather than the other way round.",
    points: [
      "Belfast City Airport",
      "Belfast International Airport",
      "Dublin Airport",
    ],
    note:
      "Share your flight number and we monitor arrivals, with up to 60 minutes’ waiting included on airport collections. Departures are timed to your check-in, agreed with you in advance.",
    photoKey: "airport",
  },
  {
    id: "corporate-business-travel",
    number: "02",
    eyebrow: "Corporate",
    title: "Corporate & Business Travel",
    lead:
      "Professional, punctual corporate transport in Belfast and across Northern Ireland that reflects well on you and your organisation — from a single meeting to a full programme of guest travel.",
    points: [
      "Business meetings",
      "Visiting executives",
      "Conferences",
      "Corporate events",
      "Business guests",
    ],
    note: "One point of contact, clear itineraries and quotations prepared for each journey.",
    extra: {
      heading: "Executive Hotel and Conference Transfers",
      body:
        "Hotel, conference venue and meeting transfers for you or your guests, including journeys to and from Belfast hotels and corporate offices, quoted for each journey.",
    },
    photoKey: "corporate",
  },
  {
    id: "private-executive-travel",
    number: "03",
    eyebrow: "Private",
    title: "Private Executive Travel",
    lead:
      "Personalised private executive transfers for the occasions that matter, handled with care, courtesy and complete discretion.",
    points: [
      "Premium private journeys",
      "Special occasions",
      "Hotel transfers",
      "Hospitality arrangements",
      "Discreet private travel",
    ],
    note: "Tell us what the day involves and we will arrange the journey around it.",
    photoKey: "private",
  },
];

/**
 * Airport coverage (page section). Only the three airports Business Class serves; journeys run in
 * both directions and never imply a Dublin-based local taxi service.
 */
export const BC_COVERAGE = {
  eyebrow: "Airport coverage",
  headline: "Business Class Airport Transfers Belfast & Dublin",
  copy:
    "Business Class transfers are available to and from Belfast International Airport, Belfast City Airport and Dublin Airport, for hotels, corporate offices, business meetings, conferences and private destinations.",
  airports: [
    {
      id: "coverage-bfs",
      title: "Belfast International Airport Executive Transfers",
      body:
        "Arrivals and departures at Belfast International for visiting executives, early flights and onward journeys to Belfast, hotels, offices and private destinations across Northern Ireland.",
      links: [{ label: "Belfast International Airport transfers", href: "/airports/belfast-international/" }],
    },
    {
      id: "coverage-bhd",
      title: "Belfast City Airport Executive Transfers",
      body:
        "A convenient option for city-centre hotels, meetings and corporate guests, with journeys arranged to and from Belfast City Airport around your flight times.",
      links: [{ label: "Belfast City Airport transfers", href: "/airports/belfast-city/" }],
    },
    {
      id: "coverage-dub",
      title: "Executive Transfers to and from Dublin Airport",
      body:
        "Executive journeys between Belfast and Dublin Airport in both directions, and to or from other Northern Ireland destinations by arrangement, subject to route eligibility.",
      links: [
        { label: "Business Class Dublin Airport", href: "/transfers/business-class-dublin-airport/" },
        { label: "Dublin Airport transfers", href: "/airports/dublin/" },
        { label: "Belfast to Dublin Airport", href: "/transfers/belfast-to-dublin-airport/" },
        { label: "Dublin Airport to Belfast", href: "/transfers/dublin-airport-to-belfast/" },
      ],
    },
  ],
} as const;

export const BC_WHY = {
  eyebrow: "Why Business Class",
  headline: "Why Choose My Airport Taxi NI Business Class?",
  items: [
    {
      title: "Professional and courteous",
      body: "A punctual, well-presented service from first message to final drop-off.",
      icon: "handshake",
    },
    {
      title: "Pre-arranged journeys",
      body: "Every journey is booked and planned in advance — never hailed, never left to chance.",
      icon: "calendar",
    },
    {
      title: "Personal attention",
      body: "Flight times, meeting points, luggage and timings are agreed with you individually.",
      icon: "attention",
    },
    {
      title: "Clear, individual quotations",
      body: "A personal quotation prepared for your journey, confirmed before you pay anything.",
      icon: "quote",
    },
    {
      title: "Comfortable, considered travel",
      body: "A premium saloon for up to three passengers, with the space to work, rest or prepare.",
      icon: "seat",
    },
    {
      title: "Discreet communication",
      body: "Your plans stay between us. We keep messages clear, brief and professional.",
      icon: "discreet",
    },
  ],
} as const;

export const BC_ENQUIRY = {
  eyebrow: "Your Business Class quote",
  headline: "Request Your Personalised Business Class Quote",
  copy:
    "Tell us about your journey and we’ll prepare a personalised quotation based on your travel requirements.",
  steps: [
    "Send your journey details — it takes about two minutes.",
    "We check availability and prepare your personal quotation.",
    "Your booking is confirmed only when you accept and pay.",
  ],
} as const;

/**
 * Photography. `licensed` photographs are the owner's own (supplied 15 Nov 2026 or already
 * on the homepage) or Creative Commons photographs credited at /photo-credits/.
 * `placeholder` entries render a clearly labelled panel (none in use at the moment).
 * Vehicles shown are representative: the alt text says so and no make is named in copy.
 */
export type BcPhotoKey = "hero" | "intro" | "airport" | "corporate" | "private";

export type BcPhoto =
  | {
      kind: "licensed";
      baseName: string;
      /** Folder under /public. Defaults to /images/business-class. */
      dir?: string;
      widths: readonly number[];
      width: number;
      height: number;
      alt: string;
      /** Shown under the photograph when the licence asks for a credit. */
      credit?: string;
      source: string;
    }
  | {
      kind: "placeholder";
      label: string;
      brief: string;
    };

export const BC_HERO_PORTRAIT = {
  baseName: "business-class-airport-arrival-twilight-portrait",
  widths: [640, 752],
} as const;

export const BC_PHOTOS: Record<BcPhotoKey, BcPhoto> = {
  hero: {
    kind: "licensed",
    baseName: "business-class-airport-arrival-twilight",
    widths: [960, 1280, 1672],
    width: 1672,
    height: 941,
    alt: "Representative image: a black executive saloon waiting outside a glass airport terminal at twilight",
    source: "Supplied by the owner, 15 Nov 2026",
  },
  intro: {
    kind: "licensed",
    baseName: "business-class-executive-interior",
    widths: [800, 1122],
    width: 1122,
    height: 1402,
    alt: "Representative image: the rear cabin of an executive saloon with black leather seats and soft amber lighting",
    source: "Supplied by the owner, 15 Nov 2026",
  },
  airport: {
    kind: "licensed",
    baseName: "business-class-executive-dublin",
    dir: "/images/hero/optimized",
    widths: [960, 1920],
    width: 1920,
    height: 1280,
    alt: "Representative image: a driver holding the rear door of a black executive saloon for passengers at Dublin Airport Terminal 2",
    source: "Owner's homepage Business Class photograph",
  },
  corporate: {
    kind: "licensed",
    baseName: "business-class-belfast-titanic-quarter-hero",
    widths: [1280, 1920, 2560],
    width: 2560,
    height: 1440,
    alt: "The faceted glass and metal facade of Titanic Belfast in Belfast’s Titanic Quarter",
    credit: "Titanic Belfast — Juan Antonio Segal, CC BY 2.0",
    source: "Wikimedia Commons, CC BY 2.0",
  },
  private: {
    kind: "licensed",
    baseName: "business-class-hotel-arrival-evening",
    widths: [640, 752],
    width: 752,
    height: 941,
    alt: "Representative image: a black executive saloon at a softly lit hotel entrance in the evening",
    source: "Supplied by the owner, 15 Nov 2026",
  },
};

export const BC_FAQS_HEADING = "Business Class Airport Transfer FAQs";

/**
 * Answers follow the existing operating rules: up to 3 passengers and 2 standard suitcases, quotations
 * prepared individually, Meet & Greet with a name board on Business Class airport pickups, and live
 * location through WhatsApp offered as an option only.
 */
export const BC_PAGE_FAQS = [
  {
    question: "What is a Business Class airport transfer?",
    answer:
      "A Business Class transfer is a pre-booked private journey in a premium vehicle for up to three passengers, arranged around your flight, meeting or hotel timings and confirmed in advance. It suits business travellers, corporate guests and anyone who values comfort and discretion.",
  },
  {
    question: "Do you provide executive airport transfers from Belfast to Dublin Airport?",
    answer:
      "Yes. Business Class is available from Belfast and across Northern Ireland to Dublin Airport. Send your journey details for a personalised quotation, or see the Belfast to Dublin Airport and Business Class Dublin Airport pages for more on the route.",
  },
  {
    question: "Can you collect me from Dublin Airport and take me to Northern Ireland?",
    answer:
      "Yes. Business Class runs from Dublin Airport to Belfast and to other Northern Ireland destinations by arrangement, subject to route eligibility. Tell us your destination and timings and we will confirm what we can arrange. Business Class airport pickups include Meet & Greet with a name board.",
  },
  {
    question: "Do you provide Business Class transfers from Belfast International Airport?",
    answer:
      "Yes. Business Class is available to and from Belfast International Airport. Add your flight number and we monitor arrivals, with up to 60 minutes’ waiting included on airport collections.",
  },
  {
    question: "Do you cover Belfast City Airport?",
    answer:
      "Yes. Business Class transfers are available to and from Belfast City Airport as well as Belfast International and Dublin Airport.",
  },
  {
    question: "Can I arrange transport for visiting business executives?",
    answer:
      "Yes. Send us the guests’ arrival details, destinations and any timings and we will prepare a quotation for each journey, with one point of contact for the arrangements.",
  },
  {
    question: "Do you provide executive hotel and conference transfers?",
    answer:
      "Yes. We can quote for transfers to and from hotels, conference venues, corporate offices and business meetings in Belfast and across Northern Ireland, subject to availability.",
  },
  {
    question: "How many passengers and suitcases can Business Class accommodate?",
    answer:
      "Business Class carries up to three passengers and up to two standard suitcases (23kg). If you have a larger group or more luggage, contact us and we will suggest the best option.",
  },
  {
    question: "Can I arrange a return journey?",
    answer:
      "Yes. Add a return date and time to your enquiry and we include both journeys in your personalised quotation.",
  },
  {
    question: "Is Meet & Greet included with Business Class?",
    answer:
      "Business Class airport pickups include Meet & Greet with a name board and luggage assistance. Share your flight number when you enquire so we can plan the collection.",
  },
  {
    question: "Can my driver share their live location?",
    answer:
      "Your driver may be able to share their live location with you through WhatsApp’s own location feature on the day. This is optional and not guaranteed, and you do not need a tracking app.",
  },
  {
    question: "How do I request a Business Class quotation?",
    answer:
      "Complete the enquiry form on this page with your journey details. We check availability and email a personal quotation; nothing is charged until you accept it and pay. For eligible journeys of 50 miles or more, you can also see an instant Business Class price in the quote tool.",
  },
] as const;
