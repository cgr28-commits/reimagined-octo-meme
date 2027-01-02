/**
 * Social Media Centre — draft writer (Stage 2).
 *
 * Plain templates, several per topic, written from facts already on the website. No AI service is
 * called and nothing here costs money. Every result is an editable draft that still has to pass
 * the brand rules and be approved.
 */
import {
  formatSocialGbp, linkUsage, londonLocal, longDate, PAGE_BUTTON_LINE, SOCIAL_SITE, suggestLinkMode, calendarMoment, addDays,
  type SocialContent, type SocialFare, type SocialFareRequest, type SocialPost, type SocialReview, type SocialSettings, type SocialTopic,
} from "./social-centre";

export type SeasonId = "christmas" | "new-year" | "spring" | "summer" | "half-term" | "autumn";
export type DraftInput = {
  topic: SocialTopic;
  /** Any whole number; picks the wording, so "Try another version" just adds one. */
  variant: number;
  fare?: SocialFare | null;
  review?: SocialReview | null;
  event?: { title: string; venue: string; date: string } | null;
  feature?: { name: string; benefit: string } | null;
  season?: SeasonId | null;
  link: SocialContent["link"]["mode"];
  hashtags: string[];
};

const VEHICLE_WORDS: Record<SocialFareRequest["vehicle"], string> = { saloon: "Standard Saloon", estate: "Estate car", business: "Business Class", minibus: "8-seater" };
/** For use inside a sentence. */
const VEHICLE_PHRASE: Record<SocialFareRequest["vehicle"], string> = { saloon: "a Standard Saloon", estate: "an Estate car", business: "Business Class", minibus: "an 8-seater" };
export const TOPIC_PAGE: Record<SocialTopic, string> = {
  fare: "/", review: "/", airport: "/", brand: "/", seasonal: "/", feature: "/",
  "business-class": "/business-class/", golf: "/golf-transfers-northern-ireland/", events: "/events/",
};

type Words = { title: string; kicker: string; heading: string; rows: string[]; footnote?: string; body: string; photo: string; tags: string[] };

const people = (n: number) => (n === 1 ? "1 passenger" : `up to ${n} passengers`);

/** The full fare with every condition that makes it true. Used by the caption, graphic and dashboard. */
export function fareConditions(f: SocialFare): string {
  const r = f.request;
  const when = `${longDate(r.date)} at ${r.time}`;
  const back = r.returnJourney && r.returnDate ? `, returning ${longDate(r.returnDate)} at ${r.returnTime}` : "";
  return `${VEHICLE_WORDS[r.vehicle]}, ${people(r.passengers)}, ${when}${back}`;
}

function fareWords(f: SocialFare, v: number): Words {
  const r = f.request;
  const price = formatSocialGbp(f.amountGbp);
  const trip = `${r.from.label} to ${r.to.label}`;
  const way = r.returnJourney ? "return" : "one way";
  const airport = r.airportCode !== null;
  const collected = airport && r.fromAirport;
  const support = collected
    ? "We monitor your flight, and up to 60 minutes’ waiting from landing is included."
    : "Your driver is booked in advance, and the price is fixed when you book.";
  const sentence = fareConditions(f).replace(VEHICLE_WORDS[r.vehicle], VEHICLE_PHRASE[r.vehicle]);
  const bodies = [
    `${trip} for ${price} ${way}.\n\nThat’s the full website price for ${sentence}.\n\n${support}\n\nFares vary by date and time.`,
    `Planning ahead? ${trip} is ${price} ${way} on ${longDate(r.date)}.\n\nThe price is for ${VEHICLE_PHRASE[r.vehicle]} with ${people(r.passengers)}, ${r.fromAirport ? "collected" : "picked up"} at ${r.time}.${r.returnJourney && r.returnDate ? ` Return on ${longDate(r.returnDate)} at ${r.returnTime}.` : ""}\n\n${support} Other dates and times may be priced differently.`,
    `One fixed price, agreed before you travel.\n\n${trip}: ${price} ${way}\n${fareConditions(f)}\n\n${support} Fares vary by date and time.`,
  ];
  return {
    title: `${trip} · ${price}`, kicker: r.returnJourney ? "Return transfer" : "One-way transfer", heading: `${r.from.label} to ${r.to.label}`,
    rows: [`${price} ${way}, fixed when you book`, longDate(r.date) + `, ${r.time}`, `${VEHICLE_WORDS[r.vehicle]}, ${people(r.passengers)}`],
    footnote: "Website price for this journey. Fares vary by date and time.", body: pick(bodies, v),
    photo: r.airportCode === "DUB" || /dublin/i.test(r.to.label + r.from.label) ? "dublin-airport" : "city-hall", tags: airport ? ["#AirportTransfer"] : ["#PrivateTransfer"],
  };
}

const AIRPORT: Words[] = [
  { title: "Flight monitoring", kicker: "Airport pickups", heading: "Flight delayed? We’ll know", rows: ["We monitor your flight", "Up to 60 minutes’ waiting included", "Fixed price, agreed before you travel"], photo: "city-hall", tags: ["#AirportTransfer"],
    body: "Flight running late? Give us your flight number when you book and our team monitors it for you.\n\nAirport pickups include up to 60 minutes’ waiting from the time you actually land, so there’s no need to rush through baggage reclaim." },
  { title: "Four airports", kicker: "Airport transfers", heading: "Door to door, every airport", rows: ["Belfast International", "Belfast City", "Dublin Airport", "City of Derry"], photo: "dublin-airport", tags: ["#AirportTransfer", "#DublinAirport"],
    body: "Belfast International, Belfast City, Dublin or City of Derry: whichever airport you’re flying from, we’ll take you door to door.\n\nYour price is fixed when you book and your driver is arranged in advance." },
  { title: "Early flight", kicker: "Airport transfers", heading: "Early flight? Sorted", rows: ["Driver booked in advance", "Fixed price, no meter", "Free cancellation up to 24 hours before"], photo: "belfast-lough", tags: ["#AirportTransfer"],
    body: "An early flight is easier when the lift is already arranged.\n\nBook your transfer ahead and your price is fixed. If plans change, cancel up to 24 hours before pickup for a full refund." },
];
const BUSINESS: Words[] = [
  { title: "Business Class", kicker: "Business Class", heading: "Arrive ready", rows: ["Premium vehicle", "Meet & Greet included at the airport", "Belfast and Dublin"], photo: "titanic", tags: ["#BusinessClass", "#BusinessTravel"],
    body: "Meetings in Dublin, a client arriving in Belfast, or simply a better way to travel.\n\nOur Business Class transfers come with a premium vehicle and a pre-booked driver, for up to three passengers. Airport pickups include Meet & Greet." },
  { title: "Client arriving", kicker: "Business Class", heading: "Looking after a client?", rows: ["Driver waiting with a name board", "Flight monitored", "Up to three passengers"], photo: "titanic", tags: ["#BusinessClass", "#CorporateTravel"],
    body: "First impressions start at arrivals.\n\nWith our Business Class service, your client is met inside the terminal by a driver with a name board, then driven to the door in a premium vehicle. We monitor the flight, so you can get on with your day." },
  { title: "Belfast–Dublin work day", kicker: "Business Class", heading: "Belfast to Dublin, quietly", rows: ["Work or rest on the way", "Door to door", "Fixed price, agreed in advance"], photo: "dublin-airport", tags: ["#BusinessClass", "#Dublin"],
    body: "Two hours in the back of a premium vehicle is time to prepare, make calls or switch off.\n\nOur Business Class transfers run door to door between Belfast and Dublin, at a price fixed before you travel." },
];
const GOLF: Words[] = [
  { title: "Golf transfers", kicker: "Golf transfers", heading: "Clubs, bags and the first tee", rows: ["Tell us about your golf bags", "Airport, hotel and course", "Personal quote for your group"], photo: "portrush", tags: ["#GolfNorthernIreland", "#GolfTravel"],
    body: "Bringing a group over to play? Tell us your courses and dates, and how many golf bags, suitcases and passengers are travelling so we can confirm suitable transport arrangements before booking.\n\nAirport to hotel, hotel to course and back again, planned around your tee times." },
  { title: "Golf trip planning", kicker: "Golf transfers", heading: "You book the tee times", rows: ["We plan the driving", "One team for the whole trip", "Enquire online"], photo: "portrush", tags: ["#GolfNorthernIreland", "#GolfTravel"],
    body: "You sort the tee times. We’ll sort the driving.\n\nSend us your golf itinerary and we’ll come back with a personal quote covering airport, hotel and course transfers for your group." },
];
const BRAND: Words[] = [
  { title: "How it works", kicker: "How it works", heading: "Booked in minutes", rows: ["Enter your journey", "See your fixed price", "Book online"], photo: "titanic", tags: ["#AirportTransfer"],
    body: "Three steps and your transfer is arranged:\n\n1. Enter your journey on our website.\n2. See your fixed price.\n3. Book online, day or night.\n\nOur team takes care of the rest." },
  { title: "Plans change", kicker: "Good to know", heading: "Plans change. That’s fine", rows: ["Cancel up to 24 hours before pickup", "Full refund", "No awkward questions"], photo: "belfast-lough", tags: ["#TravelTips"],
    body: "Plans change. If you cancel your transfer more than 24 hours before pickup, you get a full refund.\n\nIt’s one of the reasons people book with us early rather than leaving it to the last minute." },
  { title: "More than airports", kicker: "Across Ireland", heading: "Not only airports", rows: ["Rail stations and cruise terminals", "Hotels and city breaks", "Private transfers, door to door"], photo: "grand-central", tags: ["#PrivateTransfer"],
    body: "We’re My Airport Taxi NI, but it isn’t only airports.\n\nOur team also covers rail stations, cruise terminals, hotels and private transfers across Ireland, all at a price agreed before you travel." },
];
const SEASONS: Record<SeasonId, Words[]> = {
  christmas: [
    { title: "Home for Christmas", kicker: "Christmas travel", heading: "Home for Christmas", rows: ["Collecting family from the airport?", "We monitor the flight", "Driver booked in advance"], photo: "christmas-city-hall", tags: ["#HomeForChristmas"],
      body: "Someone flying home for Christmas? We’ll be there when they land.\n\nGive us the flight number when you book and our team keeps an eye on it. Dates around Christmas fill early, so it’s worth arranging the transfer soon." },
  ],
  "new-year": [
    { title: "New year travel", kicker: "New year travel", heading: "First trip of the year?", rows: ["Fixed price when you book", "Belfast and Dublin airports", "Free cancellation up to 24 hours before"], photo: "belfast-lough", tags: ["#NewYearTravel"],
      body: "Booked something to look forward to in the new year? Add the airport transfer while you remember.\n\nYour price is fixed when you book, and you can cancel up to 24 hours before pickup for a full refund." },
  ],
  spring: [{ title: "Spring breaks", kicker: "Spring breaks", heading: "Spring city break?", rows: ["Door to door to the airport", "Fixed price when you book", "Driver arranged in advance"], photo: "dublin-airport", tags: ["#CityBreak"],
    body: "Lighter evenings and a city break to look forward to.\n\nBook your airport transfer now and it’s one less thing to think about: door to door, with your price fixed in advance." }],
  summer: [{ title: "Summer holidays", kicker: "Summer holidays", heading: "The holiday starts at your door", rows: ["Tell us how many cases you have", "Fixed price when you book", "Return pickup with flight monitoring"], photo: "belfast-lough", tags: ["#SummerHolidays"],
    body: "No airport parking and no early-morning juggling of cases.\n\nWe’ll collect you from the door and be there when you land again. Tell us how many suitcases and passengers are travelling so we can confirm suitable transport arrangements before booking." }],
  "half-term": [{ title: "Half-term", kicker: "Half-term travel", heading: "Away for half-term?", rows: ["Family airport transfers", "Fixed price when you book", "Flight monitored on the way home"], photo: "belfast-lough", tags: ["#HalfTerm"],
    body: "Half-term flights mean busy airports. Arrange the transfer early and the journey there is sorted.\n\nTell us about any child seats when you book and our team will come back to you." }],
  autumn: [{ title: "Autumn breaks", kicker: "Autumn breaks", heading: "One more trip this year?", rows: ["Belfast and Dublin airports", "Fixed price when you book", "Driver arranged in advance"], photo: "causeway", tags: ["#AutumnBreak"],
    body: "There’s still time for one more trip this year.\n\nWhichever airport you’re using, we’ll take you door to door at a price fixed before you travel." }],
};

function pick<T>(list: T[], v: number): T {
  return list[((Math.trunc(v) % list.length) + list.length) % list.length];
}

export function variantCount(topic: SocialTopic, season?: SeasonId | null): number {
  if (topic === "airport") return AIRPORT.length;
  if (topic === "business-class") return BUSINESS.length;
  if (topic === "golf") return GOLF.length;
  if (topic === "brand") return BRAND.length;
  if (topic === "seasonal") return SEASONS[season ?? "christmas"].length;
  return topic === "fare" ? 3 : topic === "events" || topic === "review" ? 2 : 1;
}

/** Shortens on a word boundary so the graphic never runs over. */
export function shorten(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).replace(/\s+\S*$/, "").replace(/[.,;:\s]+$/, "")}…`;
}

function words(input: DraftInput): Words | string {
  const v = input.variant;
  switch (input.topic) {
    case "fare":
      return input.fare ? fareWords(input.fare, v) : "Get a website fare first.";
    case "airport":
      return pick(AIRPORT, v);
    case "business-class":
      return pick(BUSINESS, v);
    case "golf":
      return pick(GOLF, v);
    case "brand":
      return pick(BRAND, v);
    case "seasonal":
      return pick(SEASONS[input.season ?? "christmas"], v);
    case "review": {
      const r = input.review;
      if (!r?.text.trim() || !r.author.trim()) return "Paste the review and add the customer’s first name.";
      const thanks = pick(["Thank you for travelling with us.", "Reviews like this make our team’s day. Thank you."], v);
      // The customer's words appear exactly as written: in full in the caption, and on the picture only when they fit.
      const fits = r.text.length <= 60 && !r.text.includes("\n");
      return {
        title: `Review · ${r.author}`, kicker: "Google review", heading: fits ? `“${r.text}”` : "What our customers say", rows: [`${r.author}, on Google`], photo: "belfast-lough", tags: ["#CustomerReview"],
        body: `“${r.text}”\n${r.author}, on Google\n\n${thanks}`,
      };
    }
    case "events": {
      const e = input.event;
      if (!e?.title || !e.date) return "Choose an event first.";
      const when = longDate(e.date);
      const bodies = [
        `Going to ${e.title}? ${e.venue ? `${e.venue}, ` : ""}${when}.\n\nOur team can take you there, home again, or both. Tell us where you’re travelling from and we’ll send a personalised quote.\n\nTransfers are subject to availability.`,
        `${e.title}${e.venue ? ` at ${e.venue}` : ""} on ${when}.\n\nArrange the journey home before you go, so there’s no waiting about afterwards. Send us your details for a personalised quote, subject to availability.`,
      ];
      return { title: shorten(e.title, 70), kicker: "Concerts & events", heading: shorten(e.title, 48), rows: [when, ...(e.venue ? [shorten(e.venue, 60)] : []), "There, home again, or both"], footnote: "Personalised quote, subject to availability. Not affiliated with the event or venue.", photo: "titanic", tags: ["#BelfastEvents"], body: pick(bodies, v) };
    }
    case "feature": {
      const f = input.feature;
      if (!f?.name.trim() || !f.benefit.trim()) return "Say what the feature is and how it helps customers.";
      return { title: f.name, kicker: "New on our website", heading: shorten(f.name, 48), rows: [shorten(f.benefit, 70)], photo: "titanic", tags: ["#BookOnline"], body: `New on our website: ${f.name}.\n\n${f.benefit}` };
    }
  }
}

export function writeDraft(input: DraftInput): { ok: true; content: SocialContent } | { ok: false; error: string } {
  const w = words(input);
  if (typeof w === "string") return { ok: false, error: w };
  const external = input.link === "external";
  return {
    ok: true,
    content: {
      topic: input.topic, title: w.title.slice(0, 80), caption: external ? w.body : `${w.body}\n\n${input.topic === "events" || input.topic === "golf" ? "Tap “Learn more” on our Page to request a quote." : PAGE_BUTTON_LINE}`,
      hashtags: [...input.hashtags, ...w.tags].filter((t, i, all) => all.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i).slice(0, 5),
      link: external ? { mode: "external", url: SOCIAL_SITE + TOPIC_PAGE[input.topic] } : { mode: "page-button" },
      graphic: { kicker: w.kicker.slice(0, 40), heading: w.heading.slice(0, 60), rows: w.rows, footnote: w.footnote ?? "", photo: w.photo },
      platforms: ["facebook"], plannedFor: null, fare: input.topic === "fare" ? (input.fare ?? null) : null, review: input.topic === "review" ? (input.review ?? null) : null,
    },
  };
}

/* ------------------------------------------------------------------ what to post next */

export type SocialIdea = { topic: SocialTopic; season?: SeasonId; why: string; suggestedFor: string; link: SocialContent["link"]["mode"] };

export function seasonFor(ymd: string): SeasonId {
  const md = ymd.slice(5);
  if (md >= "11-20" && md <= "12-23") return "christmas";
  if (md >= "12-24" || md <= "01-31") return "new-year";
  if (md >= "02-01" && md <= "02-20") return "half-term";
  if (md < "05-15") return "spring";
  if (md < "08-31") return "summer";
  if (md >= "10-15" && md < "11-05") return "half-term";
  return "autumn";
}

/**
 * Three suggestions for the next week or so: the topics the Page has gone longest without, on free
 * days, with the link allowance spent where it counts. Suggestions are shown to the owner and are
 * never saved or approved by themselves.
 */
export function suggestIdeas(posts: SocialPost[], settings: SocialSettings, now: Date): SocialIdea[] {
  const today = londonLocal(now).slice(0, 10);
  const live = posts.filter((p) => p.status !== "archived");
  const last = (t: SocialTopic) => live.filter((p) => p.topic === t).map((p) => (calendarMoment(p) ?? p.updatedAt).slice(0, 10)).sort().at(-1) ?? "0000-00-00";
  const pool: Array<{ topic: SocialTopic; why: string }> = [
    { topic: "fare", why: "A checked fare gives people a reason to book." },
    { topic: "business-class", why: "Keeps Business Class in view on Belfast and Dublin routes." },
    { topic: "seasonal", why: "Fits what people are planning now." },
    { topic: "review", why: "Genuine reviews build trust." },
    { topic: "airport", why: "Explains what is included with an airport pickup." },
    { topic: "events", why: "Catches people planning the journey home." },
    { topic: "golf", why: "Golf groups plan months ahead." },
    { topic: "brand", why: "Reminds people how simple booking is." },
  ];
  const taken = new Set(live.map((p) => calendarMoment(p)?.slice(0, 10)).filter(Boolean));
  const free: string[] = [];
  for (let i = 1; i <= 21 && free.length < 3; i++) {
    const d = addDays(today, i);
    // Two clear days between suggestions keeps the Page to about three posts a week.
    if (!taken.has(d) && (!free.length || d >= addDays(free.at(-1)!, 2))) free.push(d);
  }
  const ranked = pool.map((p, i) => ({ ...p, i, last: last(p.topic) })).sort((a, b) => (a.last === b.last ? a.i - b.i : a.last < b.last ? -1 : 1));
  let spent = 0;
  return ranked.slice(0, free.length).map((p, i) => {
    const usage = linkUsage(posts, free[i].slice(0, 7), settings, now);
    const link = suggestLinkMode(p.topic, { ...usage, left: Math.max(0, usage.left - spent) }).mode;
    if (link === "external") spent++;
    const ago = p.last === "0000-00-00" ? "Not posted yet." : "";
    return { topic: p.topic, ...(p.topic === "seasonal" ? { season: seasonFor(free[i]) } : {}), why: [p.why, ago].filter(Boolean).join(" "), suggestedFor: `${free[i]}T${settings.defaultTime}`, link };
  });
}
