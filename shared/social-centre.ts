/**
 * Social Media Centre — pure rules (Stage 2, owner only).
 *
 * No storage, no network and no Facebook code in this file. The Durable Object
 * (workers/addresses/src/social-centre-do.ts) loads a post, applies one rule from here and saves
 * the result; the dashboard uses the same rules to explain what is wrong before saving.
 *
 * Two rules are the point of the whole feature:
 *  1. Publishing is switched off in code (SOCIAL_PUBLISHING_AVAILABLE). Stage 2 contains nothing
 *     that can contact Facebook or Instagram.
 *  2. Approval belongs to one exact version of a post. Any change to its words, picture, price,
 *     link or planned time cancels the approval.
 */

/** Stage 2: no publishing code exists. Stage 3 must change this deliberately, in its own reviewed PR. */
export const SOCIAL_PUBLISHING_AVAILABLE = false as boolean;

export const SOCIAL_PLATFORMS = ["facebook", "instagram"] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_TOPICS = ["fare", "review", "airport", "business-class", "golf", "events", "seasonal", "feature", "brand"] as const;
export type SocialTopic = (typeof SOCIAL_TOPICS)[number];
export const SOCIAL_TOPIC_LABEL: Record<SocialTopic, string> = {
  fare: "Fare",
  review: "Google review",
  airport: "Airport transfers",
  "business-class": "Business Class",
  golf: "Golf transfers",
  events: "Concerts & events",
  seasonal: "Seasonal",
  feature: "Website feature",
  brand: "Brand awareness",
};

/** Where the post is in OUR workflow. What Facebook holds is recorded separately in `onPlatform`. */
export type SocialStatus = "draft" | "awaiting_approval" | "approved" | "archived";

export type SocialLink =
  /** No web address in the post; the caption points to the Page's own button. Never uses the allowance. */
  | { mode: "page-button" }
  /** A clickable web address. Uses one of the month's external links. */
  | { mode: "external"; url: string };

export type SocialGraphic = {
  kicker: string;
  heading: string;
  rows: string[];
  footnote: string;
  /** Photo library id, "upload:<id>" for the owner's own photo, or "" for the plain navy design. */
  photo: string;
};

export type SocialFareRequest = {
  from: { label: string; address: string };
  to: { label: string; address: string };
  airportCode: "BFS" | "BHD" | "DUB" | "LDY" | null;
  fromAirport: boolean;
  date: string;
  time: string;
  returnJourney: boolean;
  returnDate?: string;
  returnTime?: string;
  passengers: number;
  suitcases: number;
  vehicle: "saloon" | "estate" | "business" | "minibus";
};

export type SocialFare = {
  request: SocialFareRequest;
  amountGbp: number;
  /** When the website's quotation engine last returned this amount. */
  checkedAt: string;
  state: "current" | "changed" | "unavailable";
  /** Latest website amount when it no longer matches the post. */
  latestGbp?: number;
  note?: string;
  nightWeekendGbp?: number;
  airportCostsGbp?: number;
};

export type SocialReview = { author: string; text: string; confirmedGenuine: boolean };

export type SocialApproval = { version: number; fingerprint: string; at: string };

export type SocialOnPlatform = {
  state: "scheduled" | "published";
  /** London local "YYYY-MM-DDTHH:MM". */
  at: string;
  url?: string;
  /** "owner": typed in by the owner. "api": confirmed by the platform (Stage 3 onwards). */
  recordedBy: "owner" | "api";
  externalId?: string;
};

/** Reserved for later stages so stored posts do not need converting. Nothing fills these in Stage 2. */
export type SocialMetrics = { reach?: number; reactions?: number; comments?: number; shares?: number; linkClicks?: number; at?: string };

export type SocialPost = {
  schema: 1;
  id: string;
  version: number;
  topic: SocialTopic;
  title: string;
  caption: string;
  hashtags: string[];
  link: SocialLink;
  graphic: SocialGraphic;
  platforms: SocialPlatform[];
  /** London local "YYYY-MM-DDTHH:MM"; our own plan only. */
  plannedFor: string | null;
  status: SocialStatus;
  approval: SocialApproval | null;
  onPlatform: Partial<Record<SocialPlatform, SocialOnPlatform>>;
  fare: SocialFare | null;
  review: SocialReview | null;
  /** "weekly-plan" is for the automatic weekly plans of a later stage. */
  origin: "owner" | "idea" | "weekly-plan" | "record";
  metrics: Partial<Record<SocialPlatform, SocialMetrics>>;
  createdAt: string;
  updatedAt: string;
  log: Array<{ at: string; event: string }>;
};

/** The fields the owner can edit. Everything else is set by the rules. */
export type SocialContent = Pick<SocialPost, "topic" | "title" | "caption" | "hashtags" | "link" | "graphic" | "platforms" | "plannedFor" | "fare" | "review">;

export type SocialSettings = {
  /** External-link posts allowed in a calendar month. 0 = never use links. */
  monthlyLinkLimit: number;
  /** Compare a new post with everything from this many days. */
  duplicateWindowDays: number;
  /** A price must have been checked within this many minutes of publishing. */
  fareRecheckMinutes: number;
  defaultTime: string;
  defaultHashtags: string[];
  updatedAt?: string;
};

export const DEFAULT_SOCIAL_SETTINGS: SocialSettings = {
  monthlyLinkLimit: 2,
  duplicateWindowDays: 60,
  fareRecheckMinutes: 15,
  defaultTime: "18:00",
  defaultHashtags: ["#MyAirportTaxiNI", "#Belfast", "#NorthernIreland"],
};

export const SOCIAL_SITE = "https://www.myairporttaxini.co.uk";
export const PAGE_BUTTON_LINE = "Tap “Learn more” on our Page for your fixed-price quote.";

const LIMITS = { title: 80, caption: 2200, kicker: 40, heading: 60, row: 70, rows: 4, footnote: 90, hashtags: 10, log: 60 };

/* ------------------------------------------------------------------ dates */

export const LOCAL_DATE_TIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** "Now" as a London wall-clock string, so plain string comparison orders dates correctly. */
export function londonLocal(now: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function realDate(ymd: string): boolean {
  return LOCAL_DATE.test(ymd) && addDays(ymd, 0) === ymd;
}

/** Monday-first weeks covering the month that contains `ymd`. */
export function monthGrid(ymd: string): string[][] {
  const first = `${ymd.slice(0, 7)}-01`;
  let day = addDays(first, -weekdayIndex(first));
  const weeks: string[][] = [];
  do {
    const week: string[] = [];
    for (let i = 0; i < 7; i++) {
      week.push(day);
      day = addDays(day, 1);
    }
    weeks.push(week);
  } while (day.slice(0, 7) === ymd.slice(0, 7));
  return weeks;
}

/** 0 = Monday … 6 = Sunday. */
export function weekdayIndex(ymd: string): number {
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

export function weekDays(ymd: string): string[] {
  const monday = addDays(ymd, -weekdayIndex(ymd));
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

export function longDate(ymd: string): string {
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d))).replace(",", "");
}

export function formatSocialGbp(amount: number): string {
  return `£${amount.toFixed(Number.isInteger(amount) ? 0 : 2)}`;
}

/* ------------------------------------------------------------------ how a post is labelled */

/**
 * The label on every card and in the calendar. "planned" never looks like "facebook-scheduled":
 * a planned post exists only in this dashboard and will not go out by itself.
 */
export type SocialDisplayState = "archived" | "published" | "facebook-scheduled" | "approved" | "awaiting" | "planned" | "draft";

export const SOCIAL_DISPLAY: Record<SocialDisplayState, { label: string; detail: string }> = {
  draft: { label: "Draft", detail: "Not dated. Only in this dashboard." },
  planned: { label: "Planned here only", detail: "On your calendar, not on Facebook." },
  awaiting: { label: "Awaiting approval", detail: "Not on Facebook. Needs your decision." },
  approved: { label: "Approved, not on Facebook", detail: "Ready, but nothing sends it. Schedule it on Facebook yourself." },
  "facebook-scheduled": { label: "Scheduled on Facebook", detail: "Facebook will publish this at the time shown." },
  published: { label: "Published", detail: "Live on the Page." },
  archived: { label: "Removed", detail: "Kept for duplicate checks only." },
};

export function displayState(post: SocialPost, now: Date): SocialDisplayState {
  if (post.status === "archived") return "archived";
  const held = Object.values(post.onPlatform).filter(Boolean) as SocialOnPlatform[];
  if (held.some((x) => x.state === "published" || x.at <= londonLocal(now))) return "published";
  if (held.length) return "facebook-scheduled";
  if (post.status === "approved") return "approved";
  if (post.status === "awaiting_approval") return "awaiting";
  return post.plannedFor ? "planned" : "draft";
}

/** The moment that places a post on the calendar: what Facebook holds wins over our own plan. */
export function calendarMoment(post: SocialPost): string | null {
  return post.onPlatform.facebook?.at ?? post.onPlatform.instagram?.at ?? post.plannedFor;
}

/* ------------------------------------------------------------------ link allowance */

export type LinkUsage = { month: string; limit: number; published: number; scheduled: number; planned: number; used: number; left: number };

/** Counts every post that uses (or is set to use) a web address in the month. */
export function linkUsage(posts: SocialPost[], month: string, settings: SocialSettings, now: Date, excludeId?: string): LinkUsage {
  const out = { month, limit: settings.monthlyLinkLimit, published: 0, scheduled: 0, planned: 0, used: 0, left: 0 };
  for (const p of posts) {
    if (p.id === excludeId || p.link.mode !== "external" || calendarMoment(p)?.slice(0, 7) !== month) continue;
    const state = displayState(p, now);
    if (state === "archived") continue;
    if (state === "published") out.published++;
    else if (state === "facebook-scheduled") out.scheduled++;
    else out.planned++;
  }
  out.used = out.published + out.scheduled + out.planned;
  out.left = Math.max(0, out.limit - out.used);
  return out;
}

/** Topics where a direct link is worth one of the month's few places, best first. */
const LINK_WORTH: SocialTopic[] = ["fare", "business-class", "events", "golf"];

/** A suggestion only; the owner decides. The last link of a month is kept for a fare or Business Class. */
export function suggestLinkMode(topic: SocialTopic, usage: LinkUsage): { mode: SocialLink["mode"]; reason: string } {
  if (usage.left === 0) return { mode: "page-button", reason: `All ${usage.limit} web links for the month are used, so this points to the button on your Page.` };
  if (!LINK_WORTH.includes(topic)) return { mode: "page-button", reason: "This topic works without a web link. Keep the allowance for fares and Business Class." };
  if (usage.left === 1 && LINK_WORTH.indexOf(topic) > 1) return { mode: "page-button", reason: "One web link left this month. Best kept for a fare or Business Class post." };
  return { mode: "external", reason: `Worth a web link. ${usage.left} of ${usage.limit} left this month.` };
}

/** Our own address with campaign tags, so a later stage can match bookings to posts (existing utm_ fields). */
export function trackedLink(url: string, post: { id: string; topic: SocialTopic }, platform: SocialPlatform = "facebook"): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", platform);
  u.searchParams.set("utm_medium", "organic_social");
  u.searchParams.set("utm_campaign", post.topic);
  u.searchParams.set("utm_content", post.id);
  return u.toString();
}

/* ------------------------------------------------------------------ brand rules */

export type SocialIssue = { level: "stop" | "check"; code: string; message: string };

/**
 * Personal names are never written in this public repository. They are compared as fingerprints
 * (32-bit FNV-1a of the lower-case word), so the rule works without naming anybody.
 */
export function wordFingerprint(word: string): number {
  let h = 0x811c9dc5;
  for (const ch of word.toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
const PRIVATE_NAME_FINGERPRINTS = new Set([0x296f3852, 0x552c2b0, 0xe9d30093]);

const US_SPELLINGS: Record<string, string> = {
  center: "centre", color: "colour", favorite: "favourite", traveler: "traveller", travelers: "travellers", traveling: "travelling",
  traveled: "travelled", canceled: "cancelled", personalized: "personalised", organize: "organise", organized: "organised",
  specialize: "specialise", neighborhood: "neighbourhood", apologize: "apologise", realize: "realise", customized: "customised",
  recognize: "recognise", gray: "grey", theater: "theatre", license: "licence", vacation: "holiday", sidewalk: "pavement",
};

const stop = (code: string, message: string): SocialIssue => ({ level: "stop", code, message });
const check = (code: string, message: string): SocialIssue => ({ level: "check", code, message });

/** Every word that would be seen by the public, in one string. */
export function publicText(c: Pick<SocialContent, "caption" | "hashtags" | "graphic">): string {
  const g = c.graphic;
  return [c.caption, c.hashtags.join(" "), g.kicker, g.heading, ...g.rows, g.footnote].join("\n").normalize("NFKC").replace(/[​-‍⁠﻿­]/g, "");
}

const PRICE = /£\s?(\d[\d,]*(?:\.\d{1,2})?)/g;
const WEB_ADDRESS = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:co\.uk|com|org|net|ie|uk|ly|me|app)\b(?:\/\S*)?/gi;

/** Prices the website lists on their own, read live from the owner's pricing settings by the server. */
export type ListedPrices = { meetGreetGbp: number[] };
const NO_LISTED: ListedPrices = { meetGreetGbp: [] };

export function checkBrandRules(c: Pick<SocialContent, "topic" | "caption" | "hashtags" | "graphic" | "link" | "fare" | "review">, listed: ListedPrices = NO_LISTED): SocialIssue[] {
  const out: SocialIssue[] = [];
  const text = publicText(c);
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];

  if (words.some((w) => PRIVATE_NAME_FINGERPRINTS.has(wordFingerprint(w)))) out.push(stop("personal-name", "A personal name is in this post. Posts always speak as the company."));
  if (/\bwi[\s.\p{Pd}]*fi\b|\bguest (?:internet|network)\b|\bfree (?:internet|hotspot)\b/iu.test(text)) out.push(stop("wifi", "Guest Wi-Fi is never advertised. Take the mention out."));
  if (/\b(?:I|I'm|I’m|I'll|I’ll|I've|I’ve|I'd|I’d)\b/.test(withoutReview(text, c.review)) || /\b(?:my (?:car|cab|van|family|vehicle)|sole trader|one[- ]man|just me|owner[- ]driver|family[- ]run)\b/i.test(withoutReview(text, c.review)))
    out.push(stop("team-voice", "Write as “we” and “our team”, not as one person."));
  if (/(?:\+44|\b0)(?:[\s()-]*\d){9,10}\b/.test(text)) out.push(stop("phone", "Phone numbers are kept off posts."));
  if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text)) out.push(stop("email", "Email addresses are kept off posts."));
  if (/\bBT\d{1,2}\s?\d[A-Z]{2}\b/i.test(text)) out.push(stop("postcode", "A full postcode is in this post. Use the town or area instead."));
  if (/\bMAT-?[A-Z0-9]{3,}\b/.test(text) || /\bbooking (?:ref|reference|number)\b/i.test(text)) out.push(stop("booking-reference", "Booking references must never be published."));
  if (/\bhigh[- ]spec/i.test(text)) out.push(stop("high-spec", "“High-spec” isn’t wording we use for the vehicles."));
  if (/\b(?:vito|v-?class|mercedes)\b/i.test(text) && /\b(?:7|seven|8|eight)[- ]?seat|minibus|group/i.test(text)) out.push(stop("seven-seater-make", "The 8-seater’s make is never named."));
  if (/24\s?\/\s?7|24 hours a day|round the clock/i.test(text) && !/book(?:ing)? online 24\s?\/\s?7|online booking 24\s?\/\s?7/i.test(text)) out.push(stop("24-7", "Only “book online 24/7” is accurate. Drivers aren’t promised 24/7."));
  if (/\b(?:surcharge|uplift|vat)\b/i.test(text)) out.push(stop("pricing-wording", "Leave surcharge and VAT wording out of posts. Show the full website fare only."));
  if (/\b(?:cheapest|lowest price|best price|unbeatable|beat any (?:price|quote)|guaranteed availability|number one|no\.? ?1 taxi)\b/i.test(text)) out.push(stop("unproven-claim", "This claim can’t be backed up. Remove it."));
  for (const m of text.matchAll(/(\d{1,2})\s?%/g)) if (m[1] !== "5") { out.push(check("discount", `Check the ${m[1]}% offer is live on the website. Only the 5% return saving is standing.`)); break; }

  const prices = [...text.matchAll(PRICE)].map((m) => Number(m[1].replace(/,/g, "")))
    .filter((p) => !(/meet (?:&|and) greet/i.test(text) && listed.meetGreetGbp.length > 0 && listed.meetGreetGbp.every((x) => x === p)));
  if (prices.length) {
    if (c.topic === "events") out.push(stop("event-price", "Concerts and events are by personalised quote, so no prices in event posts."));
    else if (!c.fare) out.push(stop("unchecked-price", "This price didn’t come from the website’s quote. Use the fare generator."));
    else if (prices.some((p) => p !== c.fare!.amountGbp)) out.push(stop("price-mismatch", `The website quoted ${formatSocialGbp(c.fare.amountGbp)}. Every price in the post must match it.`));
    else if (!text.includes(String(Number(c.fare.request.date.slice(8, 10))))) out.push(check("price-date", "Say which date the price is for, as fares vary by date and time."));
  }
  if (/\bfrom £/i.test(text)) out.push(stop("from-price", "“From £…” suggests a lowest price. Give the exact journey, date and time instead."));

  const addresses = c.caption.match(WEB_ADDRESS) ?? [];
  if (addresses.length && c.link.mode !== "external") out.push(stop("hidden-link", "The caption contains a web address, which uses your monthly link allowance. Choose “Web link” or take it out."));
  if (addresses.length) out.push(check("typed-link", "Leave the web address out of the caption. The link is added for you."));
  if (c.link.mode === "external" && !isOwnSite(c.link.url)) out.push(stop("link-site", "Links must go to myairporttaxini.co.uk."));

  for (const w of new Set(words)) if (US_SPELLINGS[w]) out.push(check("british-english", `British English: “${US_SPELLINGS[w]}” instead of “${w}”.`));
  if (c.hashtags.length > 5) out.push(check("hashtags", "Three to five hashtags read best."));
  if (!c.graphic.photo) out.push(check("photo", "No photo chosen. A genuine photo usually does better than a plain design."));

  if (c.topic === "review") {
    if (!c.review?.text.trim() || !c.review.author.trim()) out.push(stop("review-missing", "Add the customer’s review and first name."));
    else {
      if (!c.review.confirmedGenuine) out.push(stop("review-unconfirmed", "Confirm the review was copied from Google exactly as written."));
      if (!squash(text).includes(squash(c.review.text))) out.push(stop("review-altered", "The review in the post no longer matches what the customer wrote."));
    }
  }
  return out;
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function withoutReview(text: string, review: SocialReview | null): string {
  return review?.text.trim() ? text.split(review.text.trim()).join(" ") : text;
}
export function isOwnSite(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "myairporttaxini.co.uk" || u.hostname === "www.myairporttaxini.co.uk") && !u.username && !u.port;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ duplicates */

const FILLER = new Set(["the", "a", "an", "and", "to", "of", "for", "in", "on", "your", "our", "we", "you", "is", "with", "at", "it", "or", "be"]);
function shingles(text: string): Set<string> {
  const w = squash(text.replace(PAGE_BUTTON_LINE, " ")).split(" ").filter((x) => x && !FILLER.has(x));
  if (w.length < 3) return new Set(w);
  return new Set(w.slice(0, -1).map((x, i) => `${x} ${w[i + 1]}`));
}
/** 0 = nothing shared, 1 = the same wording. */
export function similarity(a: string, b: string): number {
  const x = shingles(a);
  const y = shingles(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const s of x) if (y.has(s)) both++;
  return both / (x.size + y.size - both);
}

function dayGap(a: string, b: string): number {
  const t = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.abs(t(a) - t(b)) / 86_400_000;
}

export function checkDuplicates(c: Pick<SocialContent, "caption" | "plannedFor" | "fare"> & { id?: string }, posts: SocialPost[], settings: SocialSettings, now: Date): SocialIssue[] {
  const mine = c.plannedFor ?? londonLocal(now);
  let worst: { score: number; post: SocialPost } | null = null;
  const out: SocialIssue[] = [];
  for (const p of posts) {
    if (p.id === c.id) continue;
    // A removed draft was never seen by anyone, so only removed posts that went out still count.
    if (p.status === "archived" && !Object.keys(p.onPlatform).length) continue;
    const theirs = calendarMoment(p) ?? p.updatedAt.slice(0, 16);
    if (dayGap(mine, theirs) > settings.duplicateWindowDays) continue;
    const score = similarity(c.caption, p.caption);
    if (!worst || score > worst.score) worst = { score, post: p };
    if (c.fare && p.fare && p.status !== "archived" && sameJourney(c.fare.request, p.fare.request) && dayGap(mine, theirs) < 14 && !out.length)
      out.push(check("same-journey", `“${p.title}” advertises the same journey within two weeks.`));
  }
  if (worst && worst.score >= 0.6) out.unshift(stop("duplicate", `Nearly the same wording as “${worst.post.title}”. Reword it or wait.`));
  else if (worst && worst.score >= 0.35) out.unshift(check("similar", `Similar wording to “${worst.post.title}”.`));
  return out;
}

function sameJourney(a: SocialFareRequest, b: SocialFareRequest): boolean {
  const pair = (r: SocialFareRequest) => [squash(r.from.address), squash(r.to.address)].sort().join("|");
  return pair(a) === pair(b) && a.vehicle === b.vehicle;
}

/* ------------------------------------------------------------------ all checks together */

export function reviewPost(c: SocialContent & { id?: string }, posts: SocialPost[], settings: SocialSettings, now: Date, listed: ListedPrices = NO_LISTED): SocialIssue[] {
  const out = [...checkBrandRules(c, listed), ...checkDuplicates(c, posts, settings, now)];
  const nowLocal = londonLocal(now);
  if (!c.caption.trim()) out.unshift(stop("no-caption", "Write a caption."));
  if (c.plannedFor && c.plannedFor < nowLocal) out.push(check("past", "The planned time has passed. Choose a new one."));
  if (c.link.mode === "external") {
    const usage = linkUsage(posts, (c.plannedFor ?? nowLocal).slice(0, 7), settings, now, c.id);
    if (usage.left < 1) out.push(stop("link-limit", `The ${usage.limit} web links for that month are used. Point to the button on your Page instead.`));
  }
  if (c.fare) {
    const travel = `${c.fare.request.date}T${c.fare.request.time}`;
    if (travel <= (c.plannedFor ?? nowLocal) || travel <= nowLocal) out.push(stop("fare-expired", "The journey date is before the post goes out. Check a fare for a later date."));
    if (c.fare.state === "changed") out.push(stop("fare-changed", `The website now quotes ${formatSocialGbp(c.fare.latestGbp ?? 0)}. Update the post before approving it.`));
    if (c.fare.state === "unavailable") out.push(stop("fare-unavailable", c.fare.note || "The website can’t price this journey right now."));
  }
  return out;
}

/**
 * The final gate a later stage must pass immediately before publishing. In Stage 2 it always
 * refuses, because SOCIAL_PUBLISHING_AVAILABLE is false.
 */
export function publishBlockers(post: SocialPost, fingerprint: string, posts: SocialPost[], settings: SocialSettings, now: Date, listed: ListedPrices = NO_LISTED): string[] {
  const out: string[] = [];
  if (!SOCIAL_PUBLISHING_AVAILABLE) out.push("Publishing is switched off.");
  if (post.status !== "approved" || !post.approval) out.push("Not approved.");
  else if (post.approval.version !== post.version || post.approval.fingerprint !== fingerprint) out.push("Changed since it was approved.");
  if (Object.keys(post.onPlatform).length) out.push("Already on Facebook.");
  for (const i of reviewPost(post, posts, settings, now, listed)) if (i.level === "stop") out.push(i.message);
  if (post.fare && now.getTime() - Date.parse(post.fare.checkedAt) > settings.fareRecheckMinutes * 60_000) out.push("The fare needs checking again.");
  return out;
}

/* ------------------------------------------------------------------ clean input */

// Unchecked input from the browser; every field below is converted before it is used.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const text = (v: unknown, max: number, multiline = false): string => {
  if (typeof v !== "string") return "";
  const s = v.normalize("NFC").replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]+/g, multiline ? "" : " ");
  return s.trim().slice(0, max);
};

export function cleanHashtags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : [];
  const out: string[] = [];
  for (const item of raw) {
    const body = String(item).replace(/[^\p{L}\p{N}_]/gu, "").slice(0, 40);
    if (body && !out.some((t) => t.toLowerCase() === `#${body}`.toLowerCase())) out.push(`#${body}`);
  }
  return out.slice(0, LIMITS.hashtags);
}

export function cleanFareRequest(v: unknown, now: Date): { ok: true; value: SocialFareRequest } | { ok: false; error: string } {
  const r = (v ?? {}) as Record<string, Loose>;
  const end = (e: Loose) => ({ label: text(e?.label, 60), address: text(e?.address, 200) });
  const from = end(r.from);
  const to = end(r.to);
  if (!from.address || !to.address || !from.label || !to.label) return { ok: false, error: "Choose where the journey starts and ends." };
  if (squash(from.address) === squash(to.address)) return { ok: false, error: "Choose two different places." };
  const date = text(r.date, 10);
  const time = text(r.time, 5);
  if (!realDate(date) || !LOCAL_TIME.test(time)) return { ok: false, error: "Choose the date and time of the journey." };
  if (`${date}T${time}` <= londonLocal(now)) return { ok: false, error: "Choose a journey date in the future." };
  const returnJourney = r.returnJourney === true;
  const returnDate = text(r.returnDate, 10);
  const returnTime = text(r.returnTime, 5);
  if (returnJourney && (!realDate(returnDate) || !LOCAL_TIME.test(returnTime) || `${returnDate}T${returnTime}` <= `${date}T${time}`)) return { ok: false, error: "Choose a return date and time after the outward journey." };
  const vehicle = (["saloon", "estate", "business", "minibus"] as const).find((x) => x === r.vehicle);
  if (!vehicle) return { ok: false, error: "Choose a vehicle." };
  const most = vehicle === "minibus" ? 8 : vehicle === "business" ? 3 : 4;
  const passengers = Math.floor(Number(r.passengers));
  const suitcases = Math.floor(Number(r.suitcases));
  if (!(passengers >= 1 && passengers <= most)) return { ok: false, error: `Choose between 1 and ${most} passengers for that vehicle.` };
  if (!(suitcases >= 0 && suitcases <= 10)) return { ok: false, error: "Check the number of suitcases." };
  const airportCode = (["BFS", "BHD", "DUB", "LDY"] as const).find((x) => x === r.airportCode) ?? null;
  return { ok: true, value: { from, to, airportCode, fromAirport: r.fromAirport === true, date, time, returnJourney, ...(returnJourney ? { returnDate, returnTime } : {}), passengers, suitcases, vehicle } };
}

/**
 * Turn whatever the browser sent into editable content. A fare sent by the browser is ignored:
 * only the server's own quotation result (passed as `fare`) is ever stored.
 */
export function cleanContent(v: unknown, fare: SocialFare | null): { ok: true; value: SocialContent } | { ok: false; error: string } {
  const r = (v ?? {}) as Record<string, Loose>;
  const topic = SOCIAL_TOPICS.find((t) => t === r.topic);
  if (!topic) return { ok: false, error: "Choose what the post is about." };
  const caption = text(r.caption, LIMITS.caption, true);
  const title = text(r.title, LIMITS.title) || SOCIAL_TOPIC_LABEL[topic];
  const g = (r.graphic ?? {}) as Record<string, Loose>;
  const plannedFor = r.plannedFor == null || r.plannedFor === "" ? null : String(r.plannedFor);
  if (plannedFor !== null && (!LOCAL_DATE_TIME.test(plannedFor) || !realDate(plannedFor.slice(0, 10)))) return { ok: false, error: "Check the planned date and time." };
  const link: SocialLink = r.link?.mode === "external" ? { mode: "external", url: text(r.link.url, 300) || `${SOCIAL_SITE}/` } : { mode: "page-button" };
  const platforms = SOCIAL_PLATFORMS.filter((p) => Array.isArray(r.platforms) && r.platforms.includes(p));
  const review = r.review && typeof r.review === "object" ? { author: text(r.review.author, 40), text: text(r.review.text, 800, true), confirmedGenuine: r.review.confirmedGenuine === true } : null;
  const photo = text(g.photo, 60);
  return {
    ok: true,
    value: {
      topic,
      title,
      caption,
      hashtags: cleanHashtags(r.hashtags),
      link,
      graphic: {
        kicker: text(g.kicker, LIMITS.kicker),
        heading: text(g.heading, LIMITS.heading),
        rows: (Array.isArray(g.rows) ? g.rows : []).map((x: unknown) => text(x, LIMITS.row)).filter(Boolean).slice(0, LIMITS.rows),
        footnote: text(g.footnote, LIMITS.footnote),
        photo: /^(?:upload:)?[a-z0-9-]{0,48}$/.test(photo) ? photo : "",
      },
      platforms: platforms.length ? platforms : ["facebook"],
      plannedFor,
      fare,
      review: topic === "review" ? review : null,
    },
  };
}

export function cleanSettings(v: unknown, current: SocialSettings): { ok: true; value: SocialSettings } | { ok: false; error: string } {
  const r = { ...current, ...((v ?? {}) as Record<string, unknown>) };
  const whole = (x: unknown, min: number, max: number) => (typeof x === "number" && Number.isInteger(x) && x >= min && x <= max ? x : null);
  const monthlyLinkLimit = whole(r.monthlyLinkLimit, 0, 100);
  const duplicateWindowDays = whole(r.duplicateWindowDays, 7, 365);
  const fareRecheckMinutes = whole(r.fareRecheckMinutes, 1, 120);
  if (monthlyLinkLimit === null) return { ok: false, error: "The monthly link limit must be a whole number from 0 to 100." };
  if (duplicateWindowDays === null) return { ok: false, error: "The duplicate check must be between 7 and 365 days." };
  if (fareRecheckMinutes === null) return { ok: false, error: "The fare recheck must be between 1 and 120 minutes." };
  if (typeof r.defaultTime !== "string" || !LOCAL_TIME.test(r.defaultTime)) return { ok: false, error: "Choose a usual posting time." };
  return { ok: true, value: { monthlyLinkLimit, duplicateWindowDays, fareRecheckMinutes, defaultTime: r.defaultTime, defaultHashtags: cleanHashtags(r.defaultHashtags) } };
}

/* ------------------------------------------------------------------ approval */

/** Everything the public would see, plus when. The order is fixed so the same post always matches. */
export function approvalSource(p: SocialContent): string {
  const g = p.graphic;
  return JSON.stringify([
    1, p.topic, p.caption, p.hashtags, p.link.mode, p.link.mode === "external" ? p.link.url : "",
    g.kicker, g.heading, g.rows, g.footnote, g.photo, [...p.platforms].sort(), p.plannedFor,
    p.fare ? [p.fare.amountGbp, p.fare.request] : null, p.review ? [p.review.author, p.review.text] : null,
  ]);
}

const logged = (p: SocialPost, at: string, event: string): SocialPost["log"] => [...p.log, { at, event }].slice(-LIMITS.log);

export function newPost(id: string, content: SocialContent, origin: SocialPost["origin"], nowIso: string): SocialPost {
  return {
    schema: 1, id, version: 1, ...content, status: "draft", approval: null, onPlatform: {}, origin, metrics: {},
    createdAt: nowIso, updatedAt: nowIso, log: [{ at: nowIso, event: origin === "record" ? "Recorded from Facebook" : "Draft created" }],
  };
}

/** Save an edit. If anything the public would see changed, approval is cancelled and it is a draft again. */
export function applyEdit(post: SocialPost, content: SocialContent, nowIso: string): SocialPost {
  if (approvalSource(post) === approvalSource(content)) return { ...post, title: content.title, fare: content.fare, updatedAt: nowIso };
  const wasPast = post.status !== "draft";
  return {
    ...post, ...content, version: post.version + 1, status: "draft", approval: null, updatedAt: nowIso,
    log: logged(post, nowIso, post.status === "approved" ? "Edited — approval cancelled" : wasPast ? "Edited — back to draft" : "Edited"),
  };
}

/** Store a fresh website quotation against the post. A different price cancels any approval. */
export function applyFareCheck(post: SocialPost, fare: SocialFare, nowIso: string): SocialPost {
  if (fare.state === "current") return { ...post, fare, updatedAt: nowIso };
  return {
    ...post, fare, status: post.status === "archived" ? "archived" : "draft", approval: null, updatedAt: nowIso,
    log: logged(post, nowIso, fare.state === "changed" ? `Website fare changed to ${formatSocialGbp(fare.latestGbp ?? 0)} — held` : "Fare could not be confirmed — held"),
  };
}

export type SocialStep = "submit" | "approve" | "send-back" | "remove" | "restore";

export function applyStep(
  post: SocialPost,
  step: SocialStep,
  ctx: { nowIso: string; fingerprint: string; expectedVersion: number; issues: SocialIssue[] },
): { ok: true; post: SocialPost } | { ok: false; error: string } {
  if (ctx.expectedVersion !== post.version) return { ok: false, error: "This post changed since you opened it. Look at the latest version first." };
  const stops = ctx.issues.filter((i) => i.level === "stop");
  const held = Object.values(post.onPlatform).some(Boolean);
  const to = (status: SocialStatus, event: string, approval: SocialApproval | null = null) =>
    ({ ok: true as const, post: { ...post, status, approval, updatedAt: ctx.nowIso, log: logged(post, ctx.nowIso, event) } });
  switch (step) {
    case "submit":
      if (post.status !== "draft") return { ok: false, error: "Only a draft can be sent for approval." };
      if (stops.length) return { ok: false, error: stops[0].message };
      return to("awaiting_approval", "Sent for approval");
    case "approve":
      if (post.status !== "awaiting_approval") return { ok: false, error: "Send the post for approval first." };
      if (stops.length) return { ok: false, error: stops[0].message };
      return to("approved", `Approved (version ${post.version})`, { version: post.version, fingerprint: ctx.fingerprint, at: ctx.nowIso });
    case "send-back":
      if (post.status !== "awaiting_approval" && post.status !== "approved") return { ok: false, error: "This post isn’t waiting for approval." };
      if (held) return { ok: false, error: "This post is on Facebook. Change it there first." };
      return to("draft", "Moved back to drafts");
    case "remove":
      if (post.status === "archived") return { ok: false, error: "Already removed." };
      if (held) return { ok: false, error: "This post is recorded as being on Facebook. Removing it here would not take it off Facebook, so delete it there and clear the record first." };
      return to("archived", "Draft removed");
    case "restore":
      if (post.status !== "archived") return { ok: false, error: "This post hasn’t been removed." };
      return to("draft", "Restored to drafts");
  }
}

/** The owner recording what Facebook holds. This never contacts Facebook. */
export function recordOnPlatform(
  post: SocialPost,
  platform: SocialPlatform,
  value: { state: "scheduled" | "published"; at: string; url?: string } | null,
  now: Date,
): { ok: true; post: SocialPost } | { ok: false; error: string } {
  const nowIso = now.toISOString();
  if (value === null) {
    if (!post.onPlatform[platform]) return { ok: false, error: "There is no Facebook record to clear." };
    const onPlatform = { ...post.onPlatform };
    delete onPlatform[platform];
    return { ok: true, post: { ...post, onPlatform, status: "draft", approval: null, updatedAt: nowIso, log: logged(post, nowIso, "Facebook record cleared") } };
  }
  if (post.status !== "approved") return { ok: false, error: "Approve the post before marking it as on Facebook." };
  if (!LOCAL_DATE_TIME.test(value.at) || !realDate(value.at.slice(0, 10))) return { ok: false, error: "Enter the date and time shown on Facebook." };
  const past = value.at <= londonLocal(now);
  if (value.state === "scheduled" && past) return { ok: false, error: "That time has passed. Mark it as published instead." };
  if (value.state === "published" && !past) return { ok: false, error: "That time is in the future. Mark it as scheduled instead." };
  let url: string | undefined;
  if (value.url) {
    try {
      const u = new URL(value.url);
      if (u.protocol === "https:" && /(^|\.)(facebook|instagram|fb)\.(com|me)$/.test(u.hostname)) url = u.toString().slice(0, 400);
    } catch {
      /* ignored below */
    }
    if (!url) return { ok: false, error: "Paste the post’s Facebook address, or leave it blank." };
  }
  return {
    ok: true,
    post: {
      ...post, onPlatform: { ...post.onPlatform, [platform]: { state: value.state, at: value.at, ...(url ? { url } : {}), recordedBy: "owner" } }, updatedAt: nowIso,
      log: logged(post, nowIso, value.state === "scheduled" ? "Marked as scheduled on Facebook" : "Marked as published"),
    },
  };
}

/** A fresh draft with the same content. A copied price is marked for checking; links are not copied. */
export function duplicateContent(post: SocialPost): SocialContent {
  return {
    topic: post.topic, title: `${post.title} (copy)`.slice(0, LIMITS.title), caption: post.caption, hashtags: [...post.hashtags], link: { mode: "page-button" },
    graphic: { ...post.graphic, rows: [...post.graphic.rows] }, platforms: [...post.platforms], plannedFor: null,
    fare: post.fare ? { ...post.fare, checkedAt: new Date(0).toISOString() } : null, review: post.review ? { ...post.review } : null,
  };
}
