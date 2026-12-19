/**
 * Weekly events automation (owner, 1 Dec 2026; zero-cost design, owner 2 Dec 2026).
 *
 * Who does what (no paid services, no extra subscriptions):
 * - The owner's existing Claude scheduled task researches Belfast and Dublin events every Monday,
 *   opens each official page, and commits a JSON feed (this file's EventsFeed format) to the
 *   `events-feed` branch of the website repository. No API keys, owner key, laptop or browser.
 * - The website Worker (existing cron, existing KV) reads that feed from GitHub, RE-CHECKS every event
 *   against its official page itself, and only then publishes. GitHub write access is the only way
 *   to put a feed there, and the Worker trusts nothing in it without its own checks.
 *
 * Rules (shared by the Worker and the checks):
 * - Only official venue or organiser pages count (ticket resellers, listings sites, Wikipedia and
 *   social media never do). The event name, every date and the venue must appear on that page.
 *   A start time is only kept if it appears on the page too; otherwise the event goes up without one.
 * - The summary must be in the researcher's own words; it is rejected if it repeats a run of eight
 *   or more words from the official page.
 * - Duplicates are matched on venue + date + title, on the official link, and on a stable source
 *   key, so a rescheduled event or one advertised on several sites is never listed twice.
 * - Events the owner entered (or edited) are never changed. Differences are reported instead.
 * - Nothing is ever deleted. Cancelled automatic events are hidden from the listings but keep their
 *   record and id, so links keep working. Events not in a week's feed are left as they are.
 * - High-demand percentages and pickup points are never set or changed, and automatic events do not
 *   affect fares (see publishedVenuePickup).
 */
import {
  BELFAST_EVENT_CATEGORIES,
  BELFAST_EVENT_SCHEMA_VERSION,
  BELFAST_VENUES,
  BELFAST_VENUE_OTHER,
  belfastEventSlug,
  eventCityForArea,
  todayInLondon,
  validateBelfastEventInput,
  type BelfastEventCategory,
  type BelfastEventRecord,
  type EventCity,
} from "./belfast-events";

// ---------------------------------------------------------------------------------------------
// Settings and dates
// ---------------------------------------------------------------------------------------------

export type EventsAutomationSettings = {
  /** Owner switch in the Owner Dashboard. */
  enabled: boolean;
  /** Days ahead accepted from the feed (eight weeks). */
  horizonDays: number;
  updatedAt?: string;
};

export const EVENTS_AUTOMATION_DEFAULTS: EventsAutomationSettings = { enabled: true, horizonDays: 56 };

export function normaliseAutomationSettings(input: Partial<EventsAutomationSettings> | null | undefined): EventsAutomationSettings {
  const s = { ...EVENTS_AUTOMATION_DEFAULTS, ...(input ?? {}) };
  return {
    enabled: s.enabled !== false,
    horizonDays: Math.min(90, Math.max(7, Math.round(Number(s.horizonDays) || 56))),
    ...(s.updatedAt ? { updatedAt: s.updatedAt } : {}),
  };
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------
// The weekly feed written by the Claude scheduled task
// ---------------------------------------------------------------------------------------------

/** Where the scheduled task commits the feed (public repo, dedicated branch: no deploys run). */
export const EVENTS_FEED_BRANCH = "events-feed";
export const EVENTS_FEED_PATH = "events-feed/latest.json";
export const DEFAULT_EVENTS_FEED_URL = `https://raw.githubusercontent.com/cgr28-commits/reimagined-octo-meme/${EVENTS_FEED_BRANCH}/${EVENTS_FEED_PATH}`;
/**
 * The same file through GitHub's contents API. Used when EVENTS_FEED_TOKEN (a read-only token) is set,
 * so the feed still loads once the repository is private. raw.githubusercontent.com only serves
 * public repositories.
 */
export const DEFAULT_EVENTS_FEED_API_URL = `https://api.github.com/repos/cgr28-commits/reimagined-octo-meme/contents/${EVENTS_FEED_PATH}?ref=${EVENTS_FEED_BRANCH}`;
export const EVENTS_FEED_SCHEMA = 1;
/** A feed older than this is ignored (never re-applied weeks later). */
export const EVENTS_FEED_MAX_AGE_DAYS = 8;

export type CandidateEvent = {
  title: string;
  category: BelfastEventCategory;
  /** A listed venue id, or "other". */
  venueId: string;
  venueName?: string;
  /** For "other" venues: street address with a Belfast postcode (BT1–BT17) or a Dublin district/Eircode. */
  venueAddress?: string;
  /** Every performance date (YYYY-MM-DD) within the research window. */
  dates: string[];
  /** A run (e.g. a panto on most days between two dates): first and last date. */
  runStart?: string;
  runEnd?: string;
  /** Show start (not doors), only if the official page states it. */
  startTime?: string;
  endTime?: string;
  officialUrl: string;
  status: "scheduled" | "cancelled" | "postponed";
  /** Own words, 1–2 sentences. */
  summary: string;
  taxiDemand?: "high" | "medium" | "low";
  /**
   * Short exact quotes from the official page (name line, date line, time line) recorded by the
   * researcher. Used only when the Worker itself cannot open a known venue page (some block bots).
   */
  evidence?: string[];
};

export type EventsFeed = {
  schema: number;
  /** ISO timestamp when the scheduled task finished. */
  generatedAt: string;
  /** Unique per weekly run, e.g. "2026-12-07". The Worker applies each runId once. */
  runId: string;
  events: CandidateEvent[];
  /** Found but not confirmed by the researcher (included in the owner's summary). */
  skipped?: Array<{ title: string; city: EventCity; reason: string; url?: string }>;
};

export type FeedParse = { ok: true; feed: EventsFeed; rejected: number } | { ok: false; error: string };

export function parseEventsFeed(raw: unknown, now: Date): FeedParse {
  if (!raw || typeof raw !== "object") return { ok: false, error: "feed is not JSON" };
  const r = raw as Record<string, unknown>;
  if (r.schema !== EVENTS_FEED_SCHEMA) return { ok: false, error: `unsupported feed schema ${String(r.schema)}` };
  const generatedAt = typeof r.generatedAt === "string" ? Date.parse(r.generatedAt) : NaN;
  if (!Number.isFinite(generatedAt)) return { ok: false, error: "feed has no generatedAt" };
  if (generatedAt > now.getTime() + 3600_000) return { ok: false, error: "feed is dated in the future" };
  if (generatedAt < now.getTime() - EVENTS_FEED_MAX_AGE_DAYS * 86400_000) return { ok: false, error: "feed is more than 8 days old" };
  const runId = typeof r.runId === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(r.runId) ? r.runId : "";
  if (!runId) return { ok: false, error: "feed has no valid runId" };
  const list = Array.isArray(r.events) ? r.events.slice(0, 400) : [];
  const events = list.map(sanitiseCandidate).filter((c): c is CandidateEvent => c !== null);
  const skipped = (Array.isArray(r.skipped) ? r.skipped.slice(0, 200) : [])
    .map((s) => {
      const x = (s ?? {}) as Record<string, unknown>;
      const str = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[<>]/g, "").trim().slice(0, n) : "");
      const title = str(x.title, 120);
      if (!title) return null;
      return { title, city: x.city === "dublin" ? ("dublin" as const) : ("belfast" as const), reason: str(x.reason, 200) || "not confirmed", ...(str(x.url, 300) ? { url: str(x.url, 300) } : {}) };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);
  return { ok: true, feed: { schema: EVENTS_FEED_SCHEMA, generatedAt: new Date(generatedAt).toISOString(), runId, events, skipped }, rejected: list.length - events.length };
}

// ---------------------------------------------------------------------------------------------
// Verification against the official page
// ---------------------------------------------------------------------------------------------

/** Ticket resellers, listings/aggregators, encyclopaedias, news and social sites: never "official". */
const NOT_OFFICIAL = [
  "ticketmaster.", "seatgeek.", "viagogo.", "stubhub.", "livenation.", "eventbrite.", "songkick.", "bandsintown.", "jambase.",
  "concertarchives.", "setlist.fm", "wikipedia.", "facebook.", "instagram.", "twitter.", "x.com", "tiktok.", "youtube.",
  "list.co.uk", "nightout.com", "eventworld.", "skiddle.", "allevents.", "whatsonni", "visitbelfast", "discovernorthernireland",
  "visitdublin", "transportforireland", "rugbylad.", "finalwhistle.", "irishnews.", "belfastlive.", "belfasttelegraph.", "rte.ie",
  "independent.ie", "irishtimes.", "bbc.", "shazam.", "koobit.", "ticketsource.", "aol.", "irishroadtrip", "tripadvisor.", "timeout.",
];

/** Known official domains per listed venue (a venue page on these counts as venue-confirmed). */
export const VENUE_DOMAINS: Record<string, string[]> = {
  "the-o2-belfast": ["theo2belfast.com", "ssearenabelfast.com", "belfastgiants.com"],
  "ulster-hall": ["ulsterhall.co.uk", "ulsterorchestra.org.uk"],
  "waterfront-hall": ["waterfront.co.uk", "ulsterorchestra.org.uk"],
  "grand-opera-house": ["goh.co.uk"],
  "lyric-theatre": ["lyrictheatre.co.uk"],
  "mac-belfast": ["themaclive.com"],
  "the-empire": ["thebelfastempire.com"],
  "limelight": ["limelightbelfast.com"],
  "national-stadium-windsor-park": ["irishfa.com", "linfieldfc.com"],
  "kingspan-stadium": ["ulster.rugby"],
  "the-oval": ["glentoran.com"],
  "casement-park": ["antrimgaa.ie", "gaa.ie"],
  "titanic-belfast": ["titanicbelfast.com"],
  "titanic-exhibition-centre": ["titanicexhibitioncentre.co.uk"],
  "belfast-city-hall": ["belfastcity.gov.uk"],
  "botanic-gardens": ["belfastcity.gov.uk"],
  "ormeau-park": ["belfastcity.gov.uk"],
  "boucher-road-playing-fields": ["belfastcity.gov.uk"],
  "ulster-museum": ["nmni.com"],
  "aviva-stadium": ["avivastadium.ie", "irishrugby.ie", "fai.ie", "leinsterrugby.ie"],
  "croke-park": ["crokepark.ie", "gaa.ie"],
  "3arena": ["3arena.ie"],
  "marlay-park": ["marlaypark.ie", "dlrcoco.ie"],
  "dublin-city-centre": ["dublincity.ie", "nyfdublin.com"],
  "merrion-square": ["dublincity.ie"],
};

export function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function isOfficialSourceUrl(url: string): boolean {
  const host = hostOf(url);
  if (!host) return false;
  return !NOT_OFFICIAL.some((bad) =>
    bad.endsWith(".")
      ? host.includes(bad) || host.startsWith(bad) || host.includes(`.${bad}`)
      : bad.includes(".")
        ? host === bad || host.endsWith(`.${bad}`)
        : host.includes(bad),
  );
}

export function normaliseUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    const drop: string[] = [];
    u.searchParams.forEach((_value, key) => {
      if (/^(utm_|fbclid|gclid|ref)/i.test(key)) drop.push(key);
    });
    for (const key of drop) u.searchParams.delete(key);
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

/** Accent-folded, lower-case, punctuation-free text for matching. */
export function foldText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&amp;/g, "&")
    .replace(/&/g, " and ")
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9:.]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&[a-z]+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOP = new Set([
  "the", "and", "a", "an", "of", "at", "in", "on", "for", "with", "to", "live", "tour", "presents", "present", "featuring", "feat",
  "concert", "show", "belfast", "dublin", "2026", "2027", "2028", "uk", "ireland", "irish", "world", "night", "evening", "vs", "v", "x",
]);

export function titleTokens(title: string): string[] {
  return [...new Set(foldText(title).replace(/[:.]/g, " ").split(" ").filter((w) => w.length >= 3 && !STOP.has(w)))];
}

/**
 * True when one title is the other plus extra words, e.g. "Two Door Cinema Club" and
 * "Two Door Cinema Club: UK Tour 2027" (owner rule 19 Dec 2026: duplicates under other spellings).
 * The shorter title needs at least two meaningful words, so "Live" or "Christmas" alone never match.
 */
export function titleContains(a: string, b: string): boolean {
  const x = titleTokens(a);
  const y = titleTokens(b);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length < 2) return false;
  const longSet = new Set(long);
  return short.every((w) => longSet.has(w));
}

/** London clock time now, "HH:MM". */
function londonClock(now: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
}

/** A start time today that is still at least an hour away (London). Unknown time → false. */
export function startsLaterToday(startTime: string | undefined, now: Date): boolean {
  if (!startTime || !/^\d{2}:\d{2}$/.test(startTime)) return false;
  const [h, m] = londonClock(now).split(":").map(Number);
  const [sh, sm] = startTime.split(":").map(Number);
  return sh * 60 + sm - (h * 60 + m) >= 60;
}

export function titleSimilarity(a: string, b: string): number {
  const x = new Set(titleTokens(a));
  const y = new Set(titleTokens(b));
  if (!x.size || !y.size) return foldText(a) === foldText(b) ? 1 : 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  return shared / Math.min(x.size, y.size) * (shared / Math.max(x.size, y.size)) ** 0.5;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Ways an official page may write a date (folded text). */
export function dateSpellings(date: string): { withYear: string[]; withoutYear: string[] } {
  const [y, m, d] = date.split("-").map(Number);
  const month = MONTHS[m - 1];
  const mon = month.slice(0, 3);
  const sept = m === 9 ? ["sept"] : [];
  const day = String(d);
  const dd = day.padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  const ord = d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th";
  const months = [month, mon, ...sept];
  const withoutYear = months.flatMap((mo) => [`${day} ${mo}`, `${day}${ord} ${mo}`, `${day} ${ord} ${mo}`, `${mo} ${day}`, `${mo} ${day}${ord}`]);
  const withYear = [
    ...withoutYear.map((s) => `${s} ${y}`),
    `${dd}.${mm}.${y}`, `${day}.${m}.${y}`, `${dd}.${mm}.${String(y).slice(2)}`, `${y}-${mm}-${dd}`,
    `${dd} ${mm} ${y}`, `${day} ${m} ${y}`, // from dd/mm/yyyy after folding
    `${dd} ${mm} ${String(y).slice(2)}`,
  ];
  return { withYear, withoutYear };
}

function containsPhrase(folded: string, phrase: string): boolean {
  const re = new RegExp(`(^|[^a-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
  return re.test(folded);
}

export function pageShowsDate(folded: string, date: string): boolean {
  const { withYear, withoutYear } = dateSpellings(date);
  if (withYear.some((p) => containsPhrase(folded, p))) return true;
  // Many event pages leave out the year; accept day + month (the date is already inside the 8-week window).
  return withoutYear.some((p) => containsPhrase(folded, p));
}

export function timeSpellings(time: string): string[] {
  const [h, m] = time.split(":").map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const ap = h < 12 ? "am" : "pm";
  const mm = String(m).padStart(2, "0");
  const list = [`${String(h).padStart(2, "0")}:${mm}`, `${h}:${mm}`, `${String(h).padStart(2, "0")}.${mm}`, `${h12}:${mm}${ap}`, `${h12}:${mm} ${ap}`, `${h12}.${mm}${ap}`, `${h12}.${mm} ${ap}`];
  if (m === 0) list.push(`${h12}${ap}`, `${h12} ${ap}`);
  return list;
}

export function pageShowsTime(folded: string, time: string): boolean {
  return timeSpellings(time).some((t) => containsPhrase(folded, t));
}

/** True if the summary repeats eight or more consecutive words from the page (copied text). */
export function summaryCopiesPage(summary: string, foldedPage: string): boolean {
  const words = foldText(summary).replace(/[:.]/g, " ").split(" ").filter(Boolean);
  const page = ` ${foldedPage.replace(/[:.]/g, " ")} `;
  for (let i = 0; i + 8 <= words.length; i += 1) {
    if (page.includes(` ${words.slice(i, i + 8).join(" ")} `)) return true;
  }
  return false;
}

export function venueAliases(venueId: string, venueName?: string): string[] {
  const listed = BELFAST_VENUES.find((v) => v.id === venueId);
  const extra: Record<string, string[]> = {
    "the-o2-belfast": ["sse arena", "o2 belfast", "odyssey"],
    "kingspan-stadium": ["affidea stadium", "kingspan stadium", "ravenhill"],
    "national-stadium-windsor-park": ["windsor park", "national football stadium"],
    "waterfront-hall": ["waterfront"],
    "grand-opera-house": ["grand opera house", "opera house"],
    "boucher-road-playing-fields": ["boucher"],
    "belfast-city-hall": ["city hall"],
    "aviva-stadium": ["aviva"],
    "3arena": ["3arena", "3 arena"],
  };
  return [...new Set([listed?.name, venueName, ...(extra[venueId] ?? [])].filter((x): x is string => Boolean(x)).map((x) => foldText(x)))];
}

export type Verification = {
  ok: boolean;
  reasons: string[];
  /** Dates confirmed on the page (a run counts if its first and last date are shown). */
  dates: string[];
  startTime?: string;
  endTime?: string;
  cancelled: boolean;
  postponed: boolean;
};

export function verifyCandidateAgainstPage(c: CandidateEvent, pageText: string): Verification {
  const folded = foldText(pageText);
  const reasons: string[] = [];
  const tokens = titleTokens(c.title);
  const found = tokens.filter((t) => containsPhrase(folded, t));
  const titleOk = tokens.length ? found.length / tokens.length >= 0.6 : containsPhrase(folded, foldText(c.title));
  if (!titleOk) reasons.push("event name not found on the official page");

  const host = hostOf(c.officialUrl) ?? "";
  const venueByDomain = (VENUE_DOMAINS[c.venueId] ?? []).some((d) => host === d || host.endsWith(`.${d}`));
  const venueByText = venueAliases(c.venueId, c.venueName).some((a) => containsPhrase(folded, a));
  if (!venueByDomain && !venueByText) reasons.push("venue not confirmed on the official page");

  let dates: string[] = [];
  if (c.runStart && c.runEnd) {
    if (pageShowsDate(folded, c.runStart) && pageShowsDate(folded, c.runEnd)) dates = [...new Set([c.runStart, ...c.dates, c.runEnd])].sort();
    else reasons.push("run dates not found on the official page");
  } else {
    dates = c.dates.filter((d) => pageShowsDate(folded, d));
    if (!dates.length) reasons.push("date not found on the official page");
  }
  const startTime = c.startTime && pageShowsTime(folded, c.startTime) ? c.startTime : undefined;
  const endTime = c.endTime && pageShowsTime(folded, c.endTime) ? c.endTime : undefined;
  const cancelled = c.status === "cancelled" && /\b(cancelled|canceled|has been called off)\b/.test(folded);
  const postponed = c.status === "postponed" && /\b(postponed|rescheduled|new date)\b/.test(folded);
  if (summaryCopiesPage(c.summary, folded)) reasons.push("summary repeats wording from the official page");
  return { ok: reasons.length === 0, reasons, dates, startTime, endTime, cancelled, postponed };
}

/** True if the official link is on a known official domain for this listed venue. */
export function isKnownVenueDomain(venueId: string, url: string): boolean {
  const host = hostOf(url) ?? "";
  return (VENUE_DOMAINS[venueId] ?? []).some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Fallback when the Worker cannot open the official page itself (some venue sites block automated
 * requests): only for a listed venue's own official domain, and only if the researcher's exact
 * quotes from that page show the name and every date. Times are kept only if quoted too.
 */
export function verifyCandidateAgainstEvidence(c: CandidateEvent): Verification {
  if (c.venueId === BELFAST_VENUE_OTHER || !isKnownVenueDomain(c.venueId, c.officialUrl)) {
    return { ok: false, reasons: ["official page could not be opened to check the details"], dates: [], cancelled: false, postponed: false };
  }
  if (!c.evidence?.length) {
    return { ok: false, reasons: ["official page could not be opened and no quotes from it were recorded"], dates: [], cancelled: false, postponed: false };
  }
  const v = verifyCandidateAgainstPage({ ...c, venueId: c.venueId }, c.evidence.join(" \n "));
  // The summary must not repeat the quotes either; verifyCandidateAgainstPage already checks that.
  return v;
}

// ---------------------------------------------------------------------------------------------
// Candidate clean-up and de-duplication
// ---------------------------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function sanitiseCandidate(raw: unknown): CandidateEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max) : "");
  const title = str(r.title, 120);
  const category = (BELFAST_EVENT_CATEGORIES as readonly string[]).includes(String(r.category)) ? (r.category as BelfastEventCategory) : null;
  const venueId = typeof r.venueId === "string" && (BELFAST_VENUES.some((v) => v.id === r.venueId) || r.venueId === BELFAST_VENUE_OTHER) ? r.venueId : BELFAST_VENUE_OTHER;
  const dates = Array.isArray(r.dates) ? [...new Set(r.dates.filter((d): d is string => typeof d === "string" && DATE_RE.test(d)))].sort() : [];
  const officialUrl = str(r.officialUrl, 300);
  const summary = str(r.summary, 400);
  if (!title || !category || !officialUrl || !summary || (!dates.length && !(typeof r.runStart === "string" && typeof r.runEnd === "string"))) return null;
  const status = r.status === "cancelled" || r.status === "postponed" ? r.status : "scheduled";
  const c: CandidateEvent = { title, category, venueId, dates, officialUrl, status, summary };
  if (venueId === BELFAST_VENUE_OTHER) {
    c.venueName = str(r.venueName, 120);
    c.venueAddress = str(r.venueAddress, 160);
  }
  if (typeof r.runStart === "string" && DATE_RE.test(r.runStart) && typeof r.runEnd === "string" && DATE_RE.test(r.runEnd) && r.runStart <= r.runEnd) {
    c.runStart = r.runStart;
    c.runEnd = r.runEnd;
  }
  if (typeof r.startTime === "string" && TIME_RE.test(r.startTime)) c.startTime = r.startTime;
  if (typeof r.endTime === "string" && TIME_RE.test(r.endTime)) c.endTime = r.endTime;
  if (r.taxiDemand === "high" || r.taxiDemand === "medium" || r.taxiDemand === "low") c.taxiDemand = r.taxiDemand;
  if (Array.isArray(r.evidence)) {
    const ev = r.evidence.map((e) => str(e, 300)).filter(Boolean).slice(0, 6);
    if (ev.length) c.evidence = ev;
  }
  return c;
}

export function venueKeyOf(e: { venueId: string; venueName?: string }): string {
  return e.venueId !== BELFAST_VENUE_OTHER ? e.venueId : `other:${foldText(e.venueName ?? "")}`;
}

export function sourceKeyFor(c: { venueId: string; venueName?: string; title: string }): string {
  return `${venueKeyOf(c)}|${titleTokens(c.title).sort().join("-")}`.slice(0, 200);
}

/** Merge reports of the same event (from several research tasks or sites). */
export function dedupeCandidates(list: CandidateEvent[]): CandidateEvent[] {
  const out: CandidateEvent[] = [];
  for (const c of list) {
    const same = out.find(
      (o) =>
        (normaliseUrl(o.officialUrl) === normaliseUrl(c.officialUrl) && titleSimilarity(o.title, c.title) >= 0.5) ||
        (venueKeyOf(o) === venueKeyOf(c) && titleSimilarity(o.title, c.title) >= 0.6 && o.dates.some((d) => c.dates.includes(d))),
    );
    if (!same) {
      out.push({ ...c, dates: [...c.dates] });
      continue;
    }
    same.dates = [...new Set([...same.dates, ...c.dates])].sort();
    same.startTime ??= c.startTime;
    same.endTime ??= c.endTime;
    if (c.runStart && (!same.runStart || c.runStart < same.runStart)) same.runStart = c.runStart;
    if (c.runEnd && (!same.runEnd || c.runEnd > same.runEnd)) same.runEnd = c.runEnd;
    if (c.status !== "scheduled") same.status = c.status;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Planning changes against the existing listings
// ---------------------------------------------------------------------------------------------

/** A candidate that passed every check, with only the confirmed details. */
export type VerifiedEvent = {
  title: string;
  category: BelfastEventCategory;
  venueId: string;
  venueName: string;
  venueArea: string;
  /** Confirmed dates within the window, ascending. */
  dates: string[];
  isRun: boolean;
  startTime?: string;
  endTime?: string;
  officialUrl: string;
  summary: string;
  cancelled: boolean;
  postponed: boolean;
};

export type PlannedChange =
  | { kind: "create"; record: BelfastEventRecord; city: EventCity }
  | { kind: "update"; id: string; expectedVersion: number; patch: Partial<BelfastEventRecord>; changed: string[]; title: string; city: EventCity }
  | { kind: "hide-cancelled"; id: string; expectedVersion: number; title: string; city: EventCity }
  | { kind: "owner-review"; id: string; title: string; city: EventCity; note: string }
  | { kind: "unchanged"; id: string; title: string };

/** Fields the automation owns on its own events. Pickup point and high-demand % are never in this list. */
const AUTOMATION_FIELDS = ["title", "category", "venueId", "venueName", "venueArea", "date", "startTime", "endTime", "officialUrl"] as const;

function cityOf(e: { venueArea: string }): EventCity {
  return eventCityForArea(e.venueArea);
}

function isOwners(r: BelfastEventRecord): boolean {
  return r.managedBy !== "automation" || Boolean(r.automation?.ownerEdited);
}

/** Existing record that is the same event (same venue, overlapping date or same official link). */
export function findMatch(records: BelfastEventRecord[], v: VerifiedEvent, date: string): { record: BelfastEventRecord; rescheduled: boolean } | null {
  const key = sourceKeyFor(v);
  const url = normaliseUrl(v.officialUrl);
  const vk = venueKeyOf(v);
  const exact = records.find(
    (r) =>
      (r.date === date || r.automation?.performances?.includes(date)) &&
      ((venueKeyOf(r) === vk && titleSimilarity(r.title, v.title) >= 0.5) ||
        (r.officialUrl && normaliseUrl(r.officialUrl) === url && titleSimilarity(r.title, v.title) >= 0.3)),
  );
  if (exact) return { record: exact, rescheduled: false };
  // Rescheduled: the same show (source key, official link or a near-identical title at the venue)
  // listed on a date the official page no longer shows. Only within ~4 months, and only one match.
  const moved = records.filter(
    (r) =>
      !v.dates.includes(r.date) &&
      Math.abs(Date.parse(r.date) - Date.parse(date)) <= 120 * 86400000 &&
      (r.automation?.sourceKey === key ||
        (r.officialUrl && normaliseUrl(r.officialUrl) === url && titleSimilarity(r.title, v.title) >= 0.5) ||
        (venueKeyOf(r) === vk && titleSimilarity(r.title, v.title) >= 0.85)),
  );
  return moved.length === 1 ? { record: moved[0], rescheduled: true } : null;
}

export function buildChangePlan(
  records: BelfastEventRecord[],
  verified: VerifiedEvent[],
  opts: { now: Date; runId: string; horizonDays: number },
): PlannedChange[] {
  const today = todayInLondon(opts.now);
  const last = addDays(today, opts.horizonDays);
  const at = opts.now.toISOString();
  const plan: PlannedChange[] = [];
  const touched = new Set<string>();
  const pool = [...records];

  for (const v of verified) {
    const dates = v.dates.filter((d) => d >= today && d <= last);
    if (!dates.length) continue;
    const city = cityOf(v);
    // Long runs and shows with more than three dates: one listing showing the next performance.
    // Up to three dates: one listing per date, linked by a series id.
    const groups: Array<{ date: string; performances?: string[] }> = v.isRun || dates.length > 3 ? [{ date: dates[0], performances: dates }] : dates.map((d) => ({ date: d }));
    const seriesId = groups.length > 1 ? belfastEventSlug(v.title, dates[0]) : undefined;
    for (const g of groups) {
      const match = findMatch(pool, v, g.date);
      if (match && touched.has(match.record.id)) continue;
      if (match) {
        const r = match.record;
        touched.add(r.id);
        if (isOwners(r)) {
          const notes: string[] = [];
          if (match.rescheduled) notes.push(`the official page now shows ${g.date} (yours: ${r.date})`);
          if (v.startTime && r.startTime && v.startTime !== r.startTime) notes.push(`start time ${v.startTime} (yours: ${r.startTime})`);
          if (venueKeyOf(r) !== venueKeyOf(v)) notes.push(`venue ${v.venueName} (yours: ${r.venueName})`);
          if (v.cancelled && r.status !== "cancelled") notes.push("the official page says it is cancelled");
          if (v.postponed && r.status !== "postponed") notes.push("the official page says it is postponed");
          plan.push(notes.length ? { kind: "owner-review", id: r.id, title: r.title, city: cityOf(r), note: notes.join("; ") } : { kind: "unchanged", id: r.id, title: r.title });
          continue;
        }
        if (v.cancelled) {
          if (!r.listingHidden || r.status !== "cancelled") plan.push({ kind: "hide-cancelled", id: r.id, expectedVersion: r.version, title: r.title, city: cityOf(r) });
          else plan.push({ kind: "unchanged", id: r.id, title: r.title });
          continue;
        }
        const next: Partial<BelfastEventRecord> = {
          title: r.title, // keep the established name unless the event itself changed
          category: v.category,
          venueId: v.venueId,
          venueName: v.venueName,
          venueArea: v.venueArea,
          date: g.date,
          startTime: v.startTime ?? (match.rescheduled ? undefined : r.startTime),
          endTime: v.endTime ?? (match.rescheduled ? undefined : r.endTime),
          officialUrl: v.officialUrl,
        };
        if (titleSimilarity(r.title, v.title) < 0.5) next.title = v.title;
        const changed = AUTOMATION_FIELDS.filter((f) => (next as Record<string, unknown>)[f] !== (r as Record<string, unknown>)[f]);
        const statusPatch: Partial<BelfastEventRecord> = v.postponed && r.status === "published" ? { status: "postponed" } : !v.postponed && r.status === "postponed" ? { status: "published" } : {};
        if (statusPatch.status) changed.push("status" as never);
        const perfChanged = JSON.stringify(g.performances ?? null) !== JSON.stringify(r.automation?.performances ?? null);
        const automation = {
          ...(r.automation ?? { sourceKey: sourceKeyFor(v), officialUrls: [] }),
          ...(g.performances ? { performances: g.performances } : { performances: undefined }),
          officialUrls: [...new Set([...(r.automation?.officialUrls ?? []), v.officialUrl])].slice(-5),
          lastVerifiedAt: at,
          lastRunId: opts.runId,
        };
        if (changed.length || perfChanged) {
          plan.push({ kind: "update", id: r.id, expectedVersion: r.version, patch: { ...next, ...statusPatch, automation }, changed: perfChanged && !changed.length ? ["performances"] : changed, title: r.title, city: cityOf(r) });
        } else {
          plan.push({ kind: "unchanged", id: r.id, title: r.title });
        }
        continue;
      }
      if (v.cancelled) continue; // never list a cancelled event
      // Owner rule 19 Dec 2026: never publish an expired event. A new listing for today needs a
      // known start time at least an hour away; without one it is left out.
      if (g.date === today && !startsLaterToday(v.startTime, opts.now)) continue;
      // Owner decision 4 Dec 2026: never publish a duplicate. A listing for (nearly) the same title
      // on the same date in the same city — e.g. added by hand or by the weekly Chrome task under
      // a different venue spelling or link — goes to owner review instead of a second listing.
      const sameSlug = belfastEventSlug(v.title, g.date);
      const lookalike = pool.find(
        (r) =>
          (r.date === g.date || r.automation?.performances?.includes(g.date)) &&
          cityOf(r) === city &&
          (r.id === sameSlug || titleSimilarity(r.title, v.title) >= 0.85 || titleContains(r.title, v.title)),
      );
      if (lookalike) {
        if (!touched.has(lookalike.id)) {
          touched.add(lookalike.id);
          plan.push({
            kind: "owner-review",
            id: lookalike.id,
            title: lookalike.title,
            city: cityOf(lookalike),
            note: `possible duplicate: the official listing shows "${v.title}" at ${v.venueName} on ${g.date}; not added again`,
          });
        }
        continue;
      }
      const input = {
        title: v.title,
        category: v.category,
        venueId: v.venueId,
        ...(v.venueId === BELFAST_VENUE_OTHER ? { venueName: v.venueName, venueArea: v.venueArea } : {}),
        date: g.date,
        ...(v.startTime ? { startTime: v.startTime } : {}),
        ...(v.endTime ? { endTime: v.endTime } : {}),
        summary: v.summary,
        officialUrl: v.officialUrl,
        ownWordsConfirmed: true,
        sourceNote: `Weekly events automation (Claude), run ${opts.runId}`,
      };
      const valid = validateBelfastEventInput(input);
      if (!valid.ok) continue;
      const id = sameSlug;
      if (pool.some((r) => r.id === id)) continue; // never a "-auto" copy of an existing listing
      const record: BelfastEventRecord = {
        schemaVersion: BELFAST_EVENT_SCHEMA_VERSION,
        id,
        version: 1,
        status: v.postponed ? "postponed" : "published",
        ...valid.value,
        createdAt: at,
        updatedAt: at,
        publishedAt: at,
        managedBy: "automation",
        automation: {
          sourceKey: sourceKeyFor(v),
          ...(seriesId ? { seriesId } : {}),
          ...(g.performances ? { performances: g.performances } : {}),
          officialUrls: [v.officialUrl],
          lastVerifiedAt: at,
          lastRunId: opts.runId,
        },
      };
      // Never set by the automation.
      delete (record as Partial<BelfastEventRecord>).pickupPoint;
      delete (record as Partial<BelfastEventRecord>).highDemandPickupPercent;
      pool.push(record);
      touched.add(id);
      plan.push({ kind: "create", record, city });
    }
  }
  return plan;
}

/**
 * Apply a planned update to the record as it is NOW (re-read just before writing). Returns null if
 * the record changed since planning, the owner took it over, or it is not an automatic event.
 * Pickup point and high-demand % always come from the current record.
 */
export function applyPlannedUpdate(current: BelfastEventRecord, change: Extract<PlannedChange, { kind: "update" | "hide-cancelled" }>, now: Date): BelfastEventRecord | null {
  if (current.version !== change.expectedVersion) return null;
  if (isOwners(current)) return null;
  const base = { ...current, version: current.version + 1, updatedAt: now.toISOString() };
  if (change.kind === "hide-cancelled") return { ...base, status: "cancelled", listingHidden: true };
  const next: BelfastEventRecord = { ...base, ...change.patch, pickupPoint: current.pickupPoint, highDemandPickupPercent: current.highDemandPickupPercent };
  if (!next.pickupPoint) delete next.pickupPoint;
  if (next.highDemandPickupPercent == null) delete next.highDemandPickupPercent;
  for (const k of ["startTime", "endTime"] as const) if (!next[k]) delete next[k];
  if (next.automation && !next.automation.performances) delete next.automation.performances;
  return next;
}

/**
 * Daily: an automatic long-run listing moves on to its next performance once a date has passed,
 * keeping its id (so links keep working). Owner events are never touched.
 */
export function rollForward(record: BelfastEventRecord, today: string, now: Date): BelfastEventRecord | null {
  if (isOwners(record) || !record.automation?.performances?.length || record.date >= today) return null;
  const next = record.automation.performances.find((d) => d >= today);
  if (!next || next === record.date) return null;
  return { ...record, date: next, version: record.version + 1, updatedAt: now.toISOString() };
}

// ---------------------------------------------------------------------------------------------
// Weekly summary
// ---------------------------------------------------------------------------------------------

export type RunSummary = {
  runId: string;
  trigger: "feed" | "manual";
  startedAt: string;
  finishedAt?: string;
  state: "completed" | "completed-with-errors" | "failed" | "stopped";
  created: Array<{ id: string; title: string; city: EventCity; date: string; venueName: string }>;
  updated: Array<{ id: string; title: string; city: EventCity; changed: string[] }>;
  hidden: Array<{ id: string; title: string; city: EventCity }>;
  ownerReview: Array<{ id: string; title: string; city: EventCity; note: string }>;
  unverified: Array<{ title: string; city: EventCity; reason: string; url?: string }>;
  errors: string[];
  upcoming: { belfast: number; dublin: number };
  /** The weekly feed this run applied. */
  feedRunId?: string;
  feedGeneratedAt?: string;
};

const fmtDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

export function summaryEmail(s: RunSummary): { subject: string; body: string } {
  const lines: string[] = [];
  const byCity = <T extends { city: EventCity }>(list: T[], city: EventCity) => list.filter((x) => x.city === city);
  const headline =
    s.state === "failed"
      ? "Events update could not run this week. Your existing listings are unchanged."
      : s.state === "stopped"
        ? "Events update was stopped. Nothing more was changed."
        : `${s.created.length} new, ${s.updated.length} updated, ${s.hidden.length} cancelled and hidden.`;
  lines.push(headline, "");
  for (const city of ["belfast", "dublin"] as const) {
    const label = city === "belfast" ? "BELFAST" : "DUBLIN";
    lines.push(`${label} — ${s.upcoming[city]} upcoming events on the Events page`);
    const c = byCity(s.created, city);
    if (c.length) {
      lines.push("New:");
      for (const e of c) lines.push(`  • ${e.title} — ${e.venueName} — ${fmtDate(e.date)}`);
    }
    const u = byCity(s.updated, city);
    if (u.length) {
      lines.push("Updated:");
      for (const e of u) lines.push(`  • ${e.title} (${e.changed.join(", ")})`);
    }
    const h = byCity(s.hidden, city);
    if (h.length) {
      lines.push("Cancelled (hidden from the listings):");
      for (const e of h) lines.push(`  • ${e.title}`);
    }
    lines.push("");
  }
  if (s.ownerReview.length) {
    lines.push("Your own events that may need a look (not changed):");
    for (const e of s.ownerReview) lines.push(`  • ${e.title}: ${e.note}`);
    lines.push("");
  }
  if (s.unverified.length) {
    lines.push("Skipped — could not be confirmed on an official page:");
    for (const e of s.unverified.slice(0, 40)) lines.push(`  • ${e.title} (${e.city === "belfast" ? "Belfast" : "Dublin"}): ${e.reason}`);
    if (s.unverified.length > 40) lines.push(`  …and ${s.unverified.length - 40} more (see Owner Dashboard → Belfast events → Automatic updates).`);
    lines.push("");
  }
  if (s.errors.length) {
    lines.push("Errors:");
    for (const e of s.errors) lines.push(`  • ${e}`);
    lines.push("");
  }
  if (s.feedRunId) lines.push(`Weekly research: ${s.feedRunId} (found by your Claude scheduled task, checked again by the website before publishing). No extra cost.`);
  lines.push("To remove an event: Owner Dashboard → More → Belfast events, open it and tap Unpublish. The automation will not change it again.");
  return { subject: `Weekly events update: ${headline}`, body: lines.join("\n") };
}
