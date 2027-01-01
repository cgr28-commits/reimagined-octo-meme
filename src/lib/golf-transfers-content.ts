/**
 * Golf Transfers page copy (master implementation plan, owner-approved 6 Dec 2026).
 *
 * Owner rules for this page: transportation only (no accommodation, tee times or
 * packages); no capacity, fleet, vehicle make, drive times, printed prices, reply
 * times, "chauffeur" or "high-spec" wording; Business Class on request, subject to
 * availability; no Ryder Cup mention; airports are Dublin, Belfast International and
 * Belfast City; only real reviews; WhatsApp shown as @belfasttaxi.
 */

export const GOLF_TRANSFERS_PATH = "/golf-transfers-northern-ireland/";

/** Unchanged (owner). */
export const GOLF_TRANSFERS_H1 = "Golf Transfers in Northern Ireland";

/** Unchanged (owner). */
export const GOLF_TRANSFERS_SEO_TITLE = "Golf Transfers to Royal Portrush & Royal County Down | Business Class";

/** Owner-approved description (decisions 2 and 14). */
export const GOLF_TRANSFERS_SEO_DESCRIPTION =
  "Private golf transfers to Royal Portrush, Royal County Down and Portstewart, from Belfast and Dublin airports. Business Class on request, fixed fares.";

export const GOLF_POSITIONING_LINE = "Private golf transportation for visiting golfers";

/** Owner, 7 Dec 2026: the golf enquiry is the booking method on this page. */
export const GOLF_QUOTE_EXPLAINER =
  "Tell us your itinerary, passenger numbers and luggage. We reply with a personalised quotation for the journeys you need.";

/** Golf online card payment is switched off for now: payments are by bank transfer, or cash where agreed. */
export const GOLF_PAYMENT_NOTE =
  "Nothing is booked or charged until you accept your quote. Payment is currently by bank transfer, or cash where agreed, as set out in your quote.";

export const GOLF_QUOTE_STEPS = [
  { title: "Send your golf enquiry", body: "Your dates, courses, accommodation, party and luggage. It takes a few minutes and costs nothing." },
  { title: "Receive your personalised quote", body: "We check what is available for your party, luggage and dates, and email you a quotation." },
  { title: "Accept and pay", body: GOLF_PAYMENT_NOTE },
] as const;

export const GOLF_HERO_INTRO =
  "Private, pre-booked transfers from the airport to your hotel and the first tee, with a fixed fare agreed before you book.";

export const GOLF_HERO_ALT =
  "Aerial view of Whiterocks beach and the links of Royal Portrush Golf Club, looking towards Portrush";

export const GOLF_HERO_CREDIT = {
  text: "Royal Portrush and Whiterocks beach, photo by Adam Montgomery on Unsplash",
  sourceUrl: "https://unsplash.com/photos/VkUgPt4AVWs",
} as const;

export const GOLF_AIRPORT_CARDS = [
  { name: "Dublin Airport", path: "/airports/dublin/", linkLabel: "Dublin Airport transfers" },
  { name: "Belfast International Airport", path: "/airports/belfast-international/", linkLabel: "Belfast International transfers" },
  { name: "Belfast City Airport", path: "/airports/belfast-city/", linkLabel: "Belfast City transfers" },
] as const;

export const GOLF_AIRPORT_POINTS = [
  "A fixed price before you book",
  "Your driver booked in advance",
  "Your flight monitored",
  "Up to 60 minutes' waiting included on airport pickups",
  "Cancel up to 24 hours before pickup for a full refund, on transfers booked online at the instant price",
] as const;

/** `coursePage`: the course's own landing page (owner, 28 Dec 2026). All ten courses stay listed here. */
export const GOLF_FEATURED_COURSES = [
  {
    name: "Royal Portrush",
    heading: "Royal Portrush golf transfers",
    area: "Portrush, County Antrim",
    note: "Dunluce Links and Valley Links. Host of The Open in 1951, 2019 and 2025.",
    coursePage: { path: "/golf-transfers-northern-ireland/royal-portrush/", label: "Private transfers to Royal Portrush" },
    townLink: { path: "/locations/coleraine-airport-taxis/", label: "Coleraine airport transfers" },
  },
  {
    name: "Royal County Down",
    heading: "Royal County Down golf transfers",
    area: "Newcastle, County Down",
    note: "Championship links beneath the Mourne Mountains.",
    coursePage: { path: "/golf-transfers-northern-ireland/royal-county-down/", label: "Private transfers to Royal County Down" },
    townLink: { path: "/locations/newcastle-airport-taxis/", label: "Newcastle airport transfers" },
  },
] as const;

export const GOLF_MORE_COURSES = [
  { name: "Portstewart Golf Club", town: "Portstewart" },
  { name: "Castlerock Golf Club", town: "Castlerock" },
  { name: "Ardglass Golf Club", town: "Ardglass" },
  { name: "Royal Belfast", town: "Holywood" },
  { name: "Malone Golf Club", town: "Belfast" },
  { name: "Galgorm Castle", town: "Ballymena" },
  { name: "Lough Erne Resort", town: "Enniskillen", coursePage: "/golf-transfers-northern-ireland/lough-erne-resort/" },
  { name: "Clandeboye Golf Club", town: "Bangor" },
] as const;

export const GOLF_TRANSPORT_ONLY =
  "We provide transportation only. Accommodation, tee-time reservations and golf holiday packages are arranged by you or your tour operator.";

/** "Flying in from the United States or Canada" — checked against official sources, December 2026. */
export const GOLF_TRAVEL_CHECKED = "Travel information checked December 2026.";
export const GOLF_TRAVEL_INFO = [
  {
    title: "UK travel authorisation (ETA)",
    text: "Northern Ireland is part of the United Kingdom. If you travel on a United States or Canadian passport you usually need a UK Electronic Travel Authorisation (ETA) before you travel, unless you also hold a British or Irish passport. Apply through the official UK ETA app or on GOV.UK, and do it well before you fly.",
    link: { href: "https://www.gov.uk/guidance/apply-for-an-electronic-travel-authorisation-eta", label: "Check and apply on GOV.UK" },
  },
  {
    title: "Landing at Dublin",
    text: "Dublin Airport is in the Republic of Ireland, which has its own entry rules. You do not need a UK ETA to enter Ireland, but you do need one to travel on to Northern Ireland, including by road.",
    link: { href: "https://www.irishimmigration.ie/coming-to-visit-ireland/visit-ireland-travel-path/", label: "Irish entry rules for your passport" },
  },
  {
    title: "Money",
    text: "Northern Ireland uses pounds sterling. The Republic of Ireland, including Dublin Airport, uses the euro. Our quotes are in pounds sterling.",
  },
  {
    title: "On the road",
    text: "Traffic drives on the left in both Northern Ireland and the Republic of Ireland. Distances are signed in miles in Northern Ireland and in kilometres in the Republic. With a private driver booked in advance, you do not need to drive after a long flight.",
  },
  {
    title: "Time and power",
    text: "Northern Ireland and the Republic of Ireland are on the same time. Sockets take the three-pin UK plug at 230 volts, so bring an adaptor and check your chargers.",
  },
  {
    title: "Flying home",
    text: "Most direct flights from Dublin to the United States clear US immigration and customs at Dublin Airport before you board. That takes extra time, so follow your airline's advice on when to arrive, and tell us your flight time when you enquire.",
  },
] as const;

export const GOLF_COUNT_ON = [
  "Fixed price before you book",
  "Driver booked in advance",
  "Flight monitored on airport pickups",
  "Up to 60 minutes' waiting on airport pickups",
  "Personalised quotes for golf trips",
] as const;

/** Ten questions (owner-approved wording). */
export const GOLF_FAQS = [
  {
    question: "How do I arrange golf transportation?",
    answer:
      "Send a golf enquiry with your dates, courses, party and luggage. We reply with a personalised quote. Payment is currently by bank transfer, or cash where agreed, as set out in your quote. For a single airport transfer without golf bags you can get a price and book online straight away.",
  },
  { question: "Which airports do you collect from?", answer: "Belfast International, Belfast City and Dublin Airport." },
  {
    question: "Will our golf bags fit?",
    answer:
      "That depends on your party, your luggage and the vehicle available on your dates. Tell us how many golf bags and suitcases you have and we will check before we quote.",
  },
  {
    question: "We are a larger group. Can you help?",
    answer:
      "You are welcome to enquire. A larger group request is an enquiry only, not a booking. Like all golf transportation, it is subject to vehicle availability and luggage capacity. Send your numbers and dates and we will tell you what we can provide.",
  },
  {
    question: "Can you drive us to a different course each day?",
    answer: "Yes, subject to availability. Send your plan and we will quote for the journeys we can provide.",
  },
  {
    question: "Can you take us from our accommodation to the course?",
    answer:
      "Yes, as part of your golf itinerary. Tell us your tee-off time and where you are staying, and we will include it in your personalised quote.",
  },
  { question: "Can we request a Business Class car?", answer: "Yes, on request and subject to availability." },
  { question: "Do you book tee times or accommodation?", answer: GOLF_TRANSPORT_ONLY.replace("We provide", "No. We provide") },
  {
    question: "What if our flight is delayed?",
    answer: "We monitor your flight, and airport pickups include up to 60 minutes' waiting.",
  },
  {
    question: "What if our plans change?",
    answer:
      "A transfer booked online at the instant price can be cancelled up to 24 hours before pickup for a full refund. For a golf trip quoted personally, your quote sets out the terms.",
  },
] as const;

export const GOLF_USEFUL_PAGES = [
  { label: "Dublin Airport transfers", path: "/airports/dublin/" },
  { label: "Belfast International Airport", path: "/airports/belfast-international/" },
  { label: "Belfast City Airport", path: "/airports/belfast-city/" },
  { label: "Newcastle, County Down", path: "/locations/newcastle-airport-taxis/" },
  { label: "Coleraine", path: "/locations/coleraine-airport-taxis/" },
  { label: "Ballymena", path: "/locations/ballymena-airport-taxis/" },
  { label: "Enniskillen", path: "/locations/enniskillen-airport-taxis/" },
  { label: "Business Class", path: "/business-class/" },
  { label: "Private tours", path: "/private-tours/" },
  { label: "Long-distance transfers", path: "/long-distance-transfers/" },
  { label: "Contact", path: "/contact/" },
] as const;
