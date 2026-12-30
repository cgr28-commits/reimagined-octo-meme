/**
 * Artist / tour landing pages — shared model, validation and state machine.
 *
 * One page can group many performances at one or more venues (for example the Garth Brooks
 * Irish Tour 2027: 11 concerts in five cities).
 *
 * Owner rules (Dec 2026):
 *  - SEO landing-page approval is completely separate from event LISTING approval. Nothing in
 *    this module reads or changes a Belfast event's listing status, and approving a listing
 *    never creates or publishes a tour page.
 *  - Nothing is public until the owner publishes it. Publishing needs the "own words"
 *    confirmation and (when a hero image is uploaded) the image-licence confirmation.
 *  - The page URL (slug) is fixed once a page has been published, to protect SEO.
 *  - We never sell tickets, so no Event structured data is produced from this model.
 */

export const EVENT_TOUR_SCHEMA_VERSION = 1;
export const EVENT_TOUR_STATUSES = ["draft", "published"] as const;
export type EventTourStatus = (typeof EVENT_TOUR_STATUSES)[number];

export const EVENT_TOUR_STATUS_LABELS: Record<EventTourStatus, string> = {
  draft: "Draft (not public)",
  published: "Published",
};

/**
 * What the owner sees. "unpublished" is a page that WAS public and has been taken down again
 * (stored status "draft" + unpublishedAt); a "draft" has never been public.
 */
export type EventTourDisplayStatus = "draft" | "published" | "unpublished";
export const EVENT_TOUR_DISPLAY_STATUS_LABELS: Record<EventTourDisplayStatus, string> = {
  draft: "Draft",
  published: "Published",
  unpublished: "Unpublished",
};
export function eventTourDisplayStatus(r: Pick<EventTourRecord, "status" | "unpublishedAt">): EventTourDisplayStatus {
  if (r.status === "published") return "published";
  return r.unpublishedAt ? "unpublished" : "draft";
}

/**
 * The website is static, so publishing or unpublishing only shows on the site after the site has
 * been rebuilt. This records the last rebuild request for a page so a failed or missing rebuild
 * is visible in the dashboard and can be retried. Owner-only; never part of the public page.
 */
export type TourRebuildState = {
  /** What the website should show once rebuilt. */
  wants: "live" | "removed";
  /** When this change was made (publish / unpublish). */
  changedAt: string;
  /** When a rebuild was last asked for (publish, unpublish or Retry). */
  requestedAt?: string;
  /** How many times a rebuild has been asked for since the change. */
  attempts: number;
  /**
   * Result of asking GitHub to start the rebuild. "none" = not asked yet (for example a published
   * page was edited: the owner chooses when to update the website).
   */
  request: "none" | "started" | "failed" | "not_configured";
  requestError?: string;
  /** Last look at the website itself. */
  checkedAt?: string;
  site?: "live" | "not_live" | "unknown";
  /** Last known GitHub run for the rebuild (only with a configured token). */
  run?: { status: string; conclusion?: string; url?: string };
};

export type TourRebuildHealth = "done" | "needs_rebuild" | "in_progress" | "overdue" | "failed" | "not_configured";
/** A rebuild normally finishes in a few minutes; after this it is shown as overdue. */
export const TOUR_REBUILD_OVERDUE_MS = 20 * 60_000;

/** One plain verdict for the dashboard. */
export function tourRebuildHealth(state: TourRebuildState, now = new Date()): TourRebuildHealth {
  const wantLive = state.wants === "live";
  if ((wantLive && state.site === "live") || (!wantLive && state.site === "not_live")) return "done";
  if (state.request === "failed") return "failed";
  const conclusion = state.run?.conclusion;
  if (conclusion && conclusion !== "success" && conclusion !== "skipped" && conclusion !== "neutral") return "failed";
  if (state.request === "not_configured") return "not_configured";
  if (state.request === "none") return "needs_rebuild";
  const since = Date.parse(state.requestedAt ?? state.changedAt);
  if (Number.isFinite(since) && now.getTime() - since > TOUR_REBUILD_OVERDUE_MS) return "overdue";
  return "in_progress";
}

export function tourRebuildMessage(state: TourRebuildState, now = new Date()): string {
  const health = tourRebuildHealth(state, now);
  const wantLive = state.wants === "live";
  if (health === "done") return wantLive ? "Live on the website." : "Removed from the website.";
  if (health === "failed") {
    const conclusion = state.run?.conclusion;
    const ended =
      conclusion === "cancelled" ? "the website rebuild was cancelled" : conclusion === "timed_out" ? "the website rebuild timed out" : "the website rebuild failed";
    const why = state.request === "failed" ? state.requestError || "the rebuild could not be started" : ended;
    return wantLive
      ? `Not on the website yet: ${why}. Press Retry website rebuild.`
      : `Still on the website: ${why}. Press Retry website rebuild.`;
  }
  if (health === "needs_rebuild") {
    return wantLive
      ? "Changed since the website was last built. Press Update the website to put these changes live."
      : "Unpublished here. Press Update the website to take the page off the website.";
  }
  if (health === "not_configured") {
    return wantLive
      ? "Published here, but automatic website rebuilds are not set up. The page appears on the next website deploy."
      : "Unpublished here, but automatic website rebuilds are not set up. The page stays on the website until the next website deploy.";
  }
  if (health === "overdue") {
    return wantLive
      ? "The website rebuild has not finished after 20 minutes. The page is not on the website yet. Press Retry website rebuild."
      : "The website rebuild has not finished after 20 minutes. The page is still on the website. Press Retry website rebuild.";
  }
  return wantLive ? "Website rebuild in progress. The page appears in a few minutes." : "Website rebuild in progress. The page comes off the website in a few minutes.";
}

export type TourVenue = {
  key: string;
  city: string;
  country: string;
  venueName: string;
  venueArea: string;
  about: string;
  getThere: string;
};

export type TourPerformance = {
  id: string;
  venueKey: string;
  date: string; // YYYY-MM-DD
  startTime?: string;
  /** Set when the performance came from an approved Belfast event listing (reference only). */
  listedEventId?: string;
};

export type TourFaq = { question: string; answer: string };

export type TourHeroImage = {
  contentType: "image/jpeg" | "image/png" | "image/webp";
  bytes: number;
  alt: string;
  licenceConfirmed: boolean;
  uploadedAt: string;
};

export type EventTourSeo = { title: string; description: string; h1: string; intro: string };

export type EventTourRecord = {
  schemaVersion: number;
  id: string;
  version: number;
  status: EventTourStatus;
  artist: string;
  tourName: string;
  seo: EventTourSeo;
  venues: TourVenue[];
  performances: TourPerformance[];
  faqs: TourFaq[];
  hero?: TourHeroImage;
  ownWordsConfirmed: boolean;
  ownerNotes: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  /** Set when a published page is taken down; cleared when it is published again. */
  unpublishedAt?: string;
  /** The owner has published this page at least once, so its URL can no longer change. */
  slugLocked: boolean;
  /** Last website rebuild for this page (see TourRebuildState). */
  rebuild?: TourRebuildState;
};

/** What the public page and the sitemap may see. */
export type EventTourPublic = {
  id: string;
  path: string;
  artist: string;
  tourName: string;
  seo: EventTourSeo;
  venues: TourVenue[];
  performances: TourPerformance[];
  faqs: TourFaq[];
  hero?: { alt: string; stamp: string };
  updatedAt: string;
};

export const EVENT_TOUR_PATH_PREFIX = "/events/";
export const EVENT_TOUR_SLUG = /^[a-z0-9](?:[a-z0-9-]{2,78}[a-z0-9])$/;
/** Existing /events/ routes a tour page must never shadow. */
export const EVENT_TOUR_RESERVED_SLUGS = [
  "transfer-request",
  "tour-preview",
  "emerge-belfast-taxi",
  "foo-fighters-croke-park-taxi",
  "tours",
  "new",
  "admin",
];
export const EVENT_TOUR_MAX_HERO_BYTES = 1_500_000;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_VENUES = 12;
const MAX_PERFORMANCES = 60;
const MAX_FAQS = 12;

export function tourPath(slug: string): string {
  return `${EVENT_TOUR_PATH_PREFIX}${slug}/`;
}

export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

function str(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
}

function validDate(iso: string): boolean {
  if (!DATE.test(iso)) return false;
  const d = new Date(`${iso}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

export type TourFieldErrors = Record<string, string>;

type Parsed = {
  artist: string;
  tourName: string;
  seo: EventTourSeo;
  venues: TourVenue[];
  performances: TourPerformance[];
  faqs: TourFaq[];
  ownWordsConfirmed: boolean;
  ownerNotes: string;
};

function parseFields(fields: Record<string, unknown>, errors: TourFieldErrors): Parsed {
  const artist = str(fields.artist, 80);
  const tourName = str(fields.tourName, 120);
  if (artist.length < 2) errors.artist = "Enter the artist or tour name.";
  if (tourName.length < 4) errors.tourName = "Enter the tour or page name.";

  const seoRaw = (fields.seo && typeof fields.seo === "object" ? fields.seo : {}) as Record<string, unknown>;
  const seo: EventTourSeo = {
    title: str(seoRaw.title, 120),
    description: str(seoRaw.description, 320),
    h1: str(seoRaw.h1, 120),
    intro: str(seoRaw.intro, 900),
  };

  const venues: TourVenue[] = [];
  const rawVenues = Array.isArray(fields.venues) ? fields.venues.slice(0, MAX_VENUES) : [];
  const seenKeys = new Set<string>();
  rawVenues.forEach((v, i) => {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const venueName = str(o.venueName, 120);
    const city = str(o.city, 80);
    let key = str(o.key, 60) || slugify(`${city}-${venueName}`) || `venue-${i + 1}`;
    if (seenKeys.has(key)) key = `${key}-${i + 1}`;
    seenKeys.add(key);
    if (venueName.length < 2) errors[`venues.${i}.venueName`] = "Enter the venue.";
    if (city.length < 2) errors[`venues.${i}.city`] = "Enter the city.";
    venues.push({
      key,
      city,
      country: str(o.country, 60),
      venueName,
      venueArea: str(o.venueArea, 120) || city,
      about: str(o.about, 700),
      getThere: str(o.getThere, 700),
    });
  });
  if (venues.length === 0) errors.venues = "Add at least one venue.";

  const performances: TourPerformance[] = [];
  const rawPerf = Array.isArray(fields.performances) ? fields.performances.slice(0, MAX_PERFORMANCES) : [];
  const seenPerf = new Set<string>();
  rawPerf.forEach((p, i) => {
    const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
    const venueKey = str(o.venueKey, 60);
    const date = str(o.date, 10);
    const startTime = str(o.startTime, 5);
    if (!seenKeys.has(venueKey)) errors[`performances.${i}.venueKey`] = "Choose a venue for this date.";
    if (!validDate(date)) errors[`performances.${i}.date`] = "Enter a valid date.";
    if (startTime && !TIME.test(startTime)) errors[`performances.${i}.startTime`] = "Use a 24-hour time such as 19:30.";
    const id = `${venueKey}-${date}`;
    if (seenPerf.has(id)) errors[`performances.${i}.date`] = "This venue and date is already added.";
    seenPerf.add(id);
    const listedEventId = str(o.listedEventId, 120);
    performances.push({ id, venueKey, date, ...(startTime ? { startTime } : {}), ...(listedEventId ? { listedEventId } : {}) });
  });
  if (performances.length === 0) errors.performances = "Add at least one performance date.";
  performances.sort((a, b) => (a.date + (a.startTime ?? "")).localeCompare(b.date + (b.startTime ?? "")));

  const faqs: TourFaq[] = [];
  const rawFaqs = Array.isArray(fields.faqs) ? fields.faqs.slice(0, MAX_FAQS) : [];
  rawFaqs.forEach((f) => {
    const o = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
    const question = str(o.question, 200);
    const answer = str(o.answer, 1200);
    if (question && answer) faqs.push({ question, answer });
  });

  return {
    artist,
    tourName,
    seo,
    venues,
    performances,
    faqs,
    ownWordsConfirmed: fields.ownWordsConfirmed === true,
    ownerNotes: str(fields.ownerNotes, 2000),
  };
}

export type TourResult<T> = { ok: true; record: T } | { ok: false; errors: TourFieldErrors; error: string };

function fail(errors: TourFieldErrors): { ok: false; errors: TourFieldErrors; error: string } {
  return { ok: false, errors, error: "Please check the highlighted fields." };
}

export function createEventTour(fields: Record<string, unknown>, now = new Date()): TourResult<EventTourRecord> {
  const errors: TourFieldErrors = {};
  const parsed = parseFields(fields, errors);
  const slug = str(fields.slug, 80) || slugify(parsed.tourName);
  if (!EVENT_TOUR_SLUG.test(slug)) errors.slug = "Use 4–80 lowercase letters, numbers and hyphens for the page address.";
  else if (EVENT_TOUR_RESERVED_SLUGS.includes(slug)) errors.slug = "That page address is reserved. Choose another.";
  if (Object.keys(errors).length) return fail(errors);
  const iso = now.toISOString();
  return {
    ok: true,
    record: {
      schemaVersion: EVENT_TOUR_SCHEMA_VERSION,
      id: slug,
      version: 1,
      status: "draft",
      ...parsed,
      createdAt: iso,
      updatedAt: iso,
      slugLocked: false,
    },
  };
}

export type EventTourAction = { type: "save"; fields: Record<string, unknown> } | { type: "publish" } | { type: "unpublish" };

/** Problems that stop a page being published (all must be fixed by the owner). */
export function publishBlockers(r: EventTourRecord): TourFieldErrors {
  const e: TourFieldErrors = {};
  if (r.seo.title.length < 20 || r.seo.title.length > 70) e["seo.title"] = "The SEO title should be 20–70 characters.";
  if (r.seo.description.length < 70 || r.seo.description.length > 170) e["seo.description"] = "The meta description should be 70–170 characters.";
  if (r.seo.h1.length < 8) e["seo.h1"] = "Add the page heading (H1).";
  if (r.seo.intro.length < 60) e["seo.intro"] = "Write an introduction of at least 60 characters.";
  if (r.venues.some((v) => v.about.length < 40 || v.getThere.length < 40)) {
    e.venues = "Each venue needs its own “about” and “getting there” text (at least 40 characters each).";
  }
  if (r.faqs.length < 3) e.faqs = "Add at least three questions and answers.";
  if (!r.ownWordsConfirmed) e.ownWordsConfirmed = "Confirm the text is in your own words (not copied) before publishing.";
  if (r.hero && !r.hero.licenceConfirmed) e.hero = "Confirm you are entitled to use the hero image commercially and that it does not show the artist's likeness.";
  if (r.hero && r.hero.alt.length < 8) e["hero.alt"] = "Describe the hero image for screen readers.";
  return e;
}

export function applyEventTourAction(current: EventTourRecord, action: EventTourAction, now = new Date()): TourResult<EventTourRecord> {
  const iso = now.toISOString();
  if (action.type === "save") {
    const errors: TourFieldErrors = {};
    const parsed = parseFields(action.fields, errors);
    if (Object.keys(errors).length) return fail(errors);
    return {
      ok: true,
      record: {
        ...current,
        ...parsed,
        // A page that was published keeps its confirmation unless the owner changes it.
        version: current.version + 1,
        updatedAt: iso,
        // Edits to a PUBLISHED page are not on the website until it is rebuilt: say so.
        ...(current.status === "published" ? { rebuild: contentChanged(iso) } : {}),
      },
    };
  }
  if (action.type === "publish") {
    const errors = publishBlockers(current);
    if (Object.keys(errors).length) return fail(errors);
    const { unpublishedAt: _wasUnpublished, ...rest } = current;
    void _wasUnpublished;
    return {
      ok: true,
      record: {
        ...rest,
        status: "published",
        slugLocked: true,
        publishedAt: current.publishedAt ?? iso,
        version: current.version + 1,
        updatedAt: iso,
        rebuild: contentChanged(iso),
      },
    };
  }
  // Unpublish. A page that was never public simply stays a draft (nothing to remove from the site).
  if (current.status !== "published") return { ok: true, record: { ...current, version: current.version + 1, updatedAt: iso } };
  return {
    ok: true,
    record: {
      ...current,
      status: "draft",
      unpublishedAt: iso,
      version: current.version + 1,
      updatedAt: iso,
      rebuild: { wants: "removed", changedAt: iso, attempts: 0, request: "none" },
    },
  };
}

function contentChanged(iso: string): TourRebuildState {
  return { wants: "live", changedAt: iso, attempts: 0, request: "none" };
}

/** Record the outcome of asking for a website rebuild (publish, unpublish or Retry). */
export function withRebuildRequest(
  current: EventTourRecord,
  outcome: { request: Exclude<TourRebuildState["request"], "none">; error?: string },
  now = new Date(),
): EventTourRecord {
  if (!current.rebuild) return current;
  const { requestError: _old, run: _run, ...keep } = current.rebuild;
  void _old;
  void _run;
  return {
    ...current,
    rebuild: {
      ...keep,
      request: outcome.request,
      ...(outcome.error ? { requestError: outcome.error.slice(0, 200) } : {}),
      // Only a real attempt counts and restarts the clock.
      ...(outcome.request === "started" || outcome.request === "failed" ? { requestedAt: now.toISOString(), attempts: keep.attempts + 1 } : {}),
    },
  };
}

/** Record what the website and (optionally) GitHub say about the rebuild. */
export function withRebuildCheck(
  current: EventTourRecord,
  seen: { site: NonNullable<TourRebuildState["site"]>; run?: TourRebuildState["run"] },
  now = new Date(),
): EventTourRecord {
  if (!current.rebuild) return current;
  return { ...current, rebuild: { ...current.rebuild, site: seen.site, checkedAt: now.toISOString(), ...(seen.run ? { run: seen.run } : {}) } };
}

export function setTourHero(current: EventTourRecord, hero: TourHeroImage | null, now = new Date()): EventTourRecord {
  const iso = now.toISOString();
  const next: EventTourRecord = {
    ...current,
    version: current.version + 1,
    updatedAt: iso,
    // A new image on a PUBLISHED page is not on the website until it is rebuilt.
    ...(current.status === "published" ? { rebuild: contentChanged(iso) } : {}),
  };
  if (hero) next.hero = hero;
  else delete next.hero;
  // A replaced image must be re-confirmed, so an unpublished page cannot go live unchecked.
  return next;
}

export function toEventTourPublic(r: EventTourRecord): EventTourPublic | null {
  if (r.status !== "published") return null;
  return toTourView(r);
}

/** Same shape for the owner preview of a draft (never served publicly). */
export function toTourView(r: EventTourRecord): EventTourPublic {
  return {
    id: r.id,
    path: tourPath(r.id),
    artist: r.artist,
    tourName: r.tourName,
    seo: r.seo,
    venues: r.venues,
    performances: r.performances,
    faqs: r.faqs,
    ...(r.hero ? { hero: { alt: r.hero.alt, stamp: String(Date.parse(r.hero.uploadedAt) || 0) } } : {}),
    updatedAt: r.updatedAt,
  };
}

export function tourConcertCount(tour: Pick<EventTourPublic, "performances">): number {
  return tour.performances.length;
}

/** Venues in the order of their first performance, each with its dates. */
export function tourVenueGroups(tour: Pick<EventTourPublic, "venues" | "performances">) {
  const byKey = new Map(tour.venues.map((v) => [v.key, v]));
  const order: string[] = [];
  for (const p of tour.performances) if (!order.includes(p.venueKey)) order.push(p.venueKey);
  return order
    .map((key) => byKey.get(key))
    .filter((v): v is TourVenue => Boolean(v))
    .map((venue) => ({ venue, dates: tour.performances.filter((p) => p.venueKey === venue.key) }));
}

/** Event details for the request form, from a chosen performance. Never carries a listed-event id. */
export function tourPerformanceAsEvent(tour: Pick<EventTourPublic, "id" | "artist">, venue: TourVenue, p: TourPerformance) {
  return {
    id: `tour-${tour.id}-${p.id}`,
    status: "published" as const,
    title: `${tour.artist} – ${venue.venueName}, ${venue.city}`,
    category: "concert" as const,
    categoryLabel: "Concert",
    venueName: venue.venueName,
    venueArea: venue.venueArea,
    date: p.date,
    ...(p.startTime ? { startTime: p.startTime } : {}),
    summary: `${tour.artist} at ${venue.venueName}, ${venue.city}.`,
  };
}

// ── Template: Garth Brooks Irish Tour 2027 (own words; not copied from any source) ─────────────
type V = Omit<TourVenue, "key"> & { key: string };
const v = (x: V): TourVenue => x;

export const GARTH_BROOKS_TEMPLATE: Record<string, unknown> = {
  slug: "garth-brooks-ireland-2027",
  artist: "Garth Brooks",
  tourName: "Garth Brooks Irish Tour 2027",
  seo: {
    title: "Garth Brooks Irish Tour 2027 Taxi & Transfers | Belfast to Cork",
    description:
      "Private taxi and transfer requests for all 11 Garth Brooks Irish Tour 2027 concerts in Belfast, Galway, Kilkenny, Limerick and Cork, including collections after midnight.",
    h1: "Garth Brooks Irish Tour 2027 transfers",
    intro:
      "Private transport to and from every concert on the Irish Tour 2027. Choose your city and date, tell us where you are travelling from and where you need to be taken afterwards, and we will check availability and send you a personal quotation. We are an independent taxi service, not connected with the artist, the promoter or the ticket sellers.",
  },
  venues: [
    v({
      key: "belfast-boucher-road",
      city: "Belfast",
      country: "Northern Ireland",
      venueName: "Boucher Road Playing Fields",
      venueArea: "Belfast",
      about:
        "The tour opens at Boucher Road Playing Fields in south Belfast with three concerts. Roads around the venue are busy before and after each show, so a pre-arranged driver and an agreed collection time make the evening far easier.",
      getThere:
        "We can collect you from your home, hotel or Belfast International and Belfast City airports, and bring you back after the concert, including late-night collections after midnight.",
    }),
    v({
      key: "galway-pearse-stadium",
      city: "Galway",
      country: "Republic of Ireland",
      venueName: "Pearse Stadium",
      venueArea: "Salthill, Galway",
      about:
        "Two concerts at Pearse Stadium in Salthill. Galway accommodation fills early for a stadium weekend, so many fans stay further away and need a reliable way to and from the stadium.",
      getThere:
        "Tell us your hotel, address or airport and we will arrange your journey to the stadium and your collection afterwards, subject to availability.",
    }),
    v({
      key: "kilkenny-nowlan-park",
      city: "Kilkenny",
      country: "Republic of Ireland",
      venueName: "UPMC Nowlan Park",
      venueArea: "Kilkenny",
      about:
        "UPMC Nowlan Park hosts two concerts in Kilkenny city. It is a compact city with limited late-night options once the crowds leave, so booking your return in advance is sensible.",
      getThere:
        "We can take you from Kilkenny, nearby towns, Dublin or Belfast and arrange a collection at the time that suits you after the show.",
    }),
    v({
      key: "limerick-gaelic-grounds",
      city: "Limerick",
      country: "Republic of Ireland",
      venueName: "TUS Gaelic Grounds",
      venueArea: "Limerick",
      about:
        "Two concerts at the TUS Gaelic Grounds. Many fans fly into Shannon or travel from across Munster, which makes a single pre-arranged journey in each direction attractive.",
      getThere:
        "Request transport from your address, hotel or Shannon Airport, with a separate return destination if you are staying somewhere different afterwards.",
    }),
    v({
      key: "cork-pairc-ui-chaoimh",
      city: "Cork",
      country: "Republic of Ireland",
      venueName: "SuperValu Páirc Uí Chaoimh",
      venueArea: "Cork",
      about:
        "The tour closes with two concerts at SuperValu Páirc Uí Chaoimh. Final-weekend demand is high, so earlier requests give us the best chance of confirming availability.",
      getThere:
        "Tell us where you are starting from and where you need to finish, including Cork Airport, and we will quote each direction separately.",
    }),
  ],
  performances: [
    { venueKey: "belfast-boucher-road", date: "2027-05-21" },
    { venueKey: "belfast-boucher-road", date: "2027-05-22" },
    { venueKey: "belfast-boucher-road", date: "2027-05-23" },
    { venueKey: "galway-pearse-stadium", date: "2027-05-29" },
    { venueKey: "galway-pearse-stadium", date: "2027-05-30" },
    { venueKey: "kilkenny-nowlan-park", date: "2027-06-04" },
    { venueKey: "kilkenny-nowlan-park", date: "2027-06-05" },
    { venueKey: "limerick-gaelic-grounds", date: "2027-06-11" },
    { venueKey: "limerick-gaelic-grounds", date: "2027-06-12" },
    { venueKey: "cork-pairc-ui-chaoimh", date: "2027-06-18" },
    { venueKey: "cork-pairc-ui-chaoimh", date: "2027-06-19" },
  ],
  faqs: [
    {
      question: "Which Garth Brooks Irish Tour 2027 concerts can you cover?",
      answer:
        "All 11 concerts: Belfast (Boucher Road Playing Fields) on 21, 22 and 23 May; Galway (Pearse Stadium) on 29 and 30 May; Kilkenny (UPMC Nowlan Park) on 4 and 5 June; Limerick (TUS Gaelic Grounds) on 11 and 12 June; and Cork (SuperValu Páirc Uí Chaoimh) on 18 and 19 June 2027.",
    },
    {
      question: "Is my journey confirmed when I send a request?",
      answer:
        "No. Your request is an enquiry. We check availability, send you a personal quotation by email, and your journey is only confirmed once you accept it and pay online.",
    },
    {
      question: "Can you collect me after midnight?",
      answer:
        "Yes. You can ask for a collection at any time after the concert, including after midnight, and choose a different drop-off from your outward pick-up. Every journey is subject to availability and our approval of the price.",
    },
    {
      question: "Can I be collected from an airport or hotel?",
      answer:
        "Yes. For each journey you can choose an address, a hotel or an airport, and your outward and return destinations, dates and times can be completely different.",
    },
    {
      question: "What about larger groups?",
      answer:
        "Our cars carry up to 4 passengers. For 5 or more people you can request an 8-seater. It is subject to availability, and we confirm the vehicle in your quotation before you pay.",
    },
  ],
  ownWordsConfirmed: false,
  ownerNotes: "",
};
