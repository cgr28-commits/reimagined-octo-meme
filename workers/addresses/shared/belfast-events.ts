/**
 * Belfast and Dublin event listings (hand-entered by the owner, published only after approval).
 *
 * Rules enforced here, used by the Worker and the website:
 * - Belfast or Dublin (owner, 15 Nov 2026): a listed venue, or another venue whose address
 *   has a Belfast postcode (BT1–BT17) or a Dublin one ("Dublin 1"–"Dublin 24" or a D01–D24 Eircode).
 * - Six categories: concerts, sport, theatre, comedy, festivals, exhibitions.
 * - No images, and no imported text. The summary is written by the owner, who
 *   must confirm that before publishing ("ownWordsConfirmed").
 * - Drafts are never public. Publishing is a separate owner action.
 * - Owner notes and the source note are private and never in the public view.
 */

export const BELFAST_EVENT_SCHEMA_VERSION = 2;

export const BELFAST_EVENT_CATEGORIES = ["concert", "sport", "theatre", "comedy", "festival", "exhibition"] as const;
export type BelfastEventCategory = (typeof BELFAST_EVENT_CATEGORIES)[number];

export const BELFAST_EVENT_CATEGORY_LABELS: Record<BelfastEventCategory, string> = {
  concert: "Concerts",
  sport: "Sport",
  theatre: "Theatre",
  comedy: "Comedy",
  festival: "Festivals",
  exhibition: "Exhibitions",
};

/** Singular labels for an individual listing. */
export const BELFAST_EVENT_CATEGORY_SINGULAR: Record<BelfastEventCategory, string> = {
  concert: "Concert",
  sport: "Sport",
  theatre: "Theatre",
  comedy: "Comedy",
  festival: "Festival",
  exhibition: "Exhibition",
};

export type BelfastVenue = {
  id: string;
  name: string;
  /** Short public address line (area + postcode district). */
  area: string;
};

/**
 * Belfast venues the owner can pick from. Facts only (name and area); no venue
 * descriptions or logos. Venue names change (e.g. SSE Arena → The O2 Belfast),
 * so "other" lets the owner enter a current name with a Belfast postcode.
 */
export const BELFAST_VENUES: readonly BelfastVenue[] = [
  { id: "the-o2-belfast", name: "The O2 Belfast", area: "Titanic Quarter, Belfast BT3" },
  { id: "ulster-hall", name: "Ulster Hall", area: "Bedford Street, Belfast BT2" },
  { id: "waterfront-hall", name: "Belfast Waterfront", area: "Lanyon Place, Belfast BT1" },
  { id: "grand-opera-house", name: "Grand Opera House", area: "Great Victoria Street, Belfast BT2" },
  { id: "lyric-theatre", name: "Lyric Theatre", area: "Ridgeway Street, Belfast BT9" },
  { id: "mac-belfast", name: "The MAC", area: "Cathedral Quarter, Belfast BT1" },
  { id: "the-empire", name: "The Empire Music Hall", area: "Botanic Avenue, Belfast BT7" },
  { id: "limelight", name: "Limelight Belfast", area: "Ormeau Avenue, Belfast BT2" },
  { id: "national-stadium-windsor-park", name: "National Football Stadium at Windsor Park", area: "Donegall Avenue, Belfast BT12" },
  { id: "kingspan-stadium", name: "Affidea Stadium (Ravenhill)", area: "Ravenhill Park, Belfast BT6" },
  { id: "boucher-road-playing-fields", name: "Boucher Road Playing Fields", area: "Boucher Road, Belfast BT12" },
  { id: "stormont-estate", name: "Stormont Estate", area: "Upper Newtownards Road, Belfast BT4" },
  { id: "casement-park", name: "Casement Park", area: "Andersonstown Road, Belfast BT11" },
  { id: "the-oval", name: "The Oval", area: "Mersey Street, Belfast BT4" },
  { id: "titanic-exhibition-centre", name: "Titanic Exhibition Centre", area: "Titanic Quarter, Belfast BT3" },
  { id: "titanic-belfast", name: "Titanic Belfast", area: "Titanic Quarter, Belfast BT3" },
  { id: "botanic-gardens", name: "Botanic Gardens", area: "Stranmillis Road, Belfast BT7" },
  { id: "ormeau-park", name: "Ormeau Park", area: "Ormeau Road, Belfast BT7" },
  { id: "belfast-city-hall", name: "Belfast City Hall grounds", area: "Donegall Square, Belfast BT1" },
  { id: "ulster-museum", name: "Ulster Museum", area: "Botanic Gardens, Belfast BT9" },
  // Dublin (owner, 15 Nov 2026).
  { id: "aviva-stadium", name: "Aviva Stadium", area: "Lansdowne Road, Dublin 4" },
  { id: "croke-park", name: "Croke Park", area: "Jones' Road, Dublin 3" },
  { id: "3arena", name: "3Arena", area: "North Wall Quay, Dublin 1" },
  { id: "marlay-park", name: "Marlay Park", area: "Grange Road, Rathfarnham, Dublin 16" },
  { id: "dublin-city-centre", name: "Dublin city centre", area: "O'Connell Street, Dublin 1" },
  { id: "merrion-square", name: "Merrion Square", area: "Merrion Square, Dublin 2" },
];

export type EventCity = "belfast" | "dublin";

/** Which city a venue address is in (Dublin postcodes/Eircodes, otherwise Belfast). */
export function eventCityForArea(area: string): EventCity {
  return DUBLIN_POSTCODE.test(area) ? "dublin" : "belfast";
}

export const BELFAST_VENUE_OTHER = "other";

export const BELFAST_EVENT_STATUSES = ["draft", "published", "postponed", "cancelled"] as const;
export type BelfastEventStatus = (typeof BELFAST_EVENT_STATUSES)[number];

export const BELFAST_EVENT_STATUS_LABELS: Record<BelfastEventStatus, string> = {
  draft: "Draft (not public)",
  published: "Published",
  postponed: "Postponed",
  cancelled: "Cancelled",
};

const LIMITS = {
  title: 120,
  summary: 400,
  venueName: 120,
  venueArea: 160,
  url: 300,
  note: 1000,
} as const;

export type BelfastEventRecord = {
  schemaVersion: number;
  /** URL-safe id, e.g. "belfast-giants-v-cardiff-devils-2026-12-05". Matches the request EVENT_ID pattern. */
  id: string;
  version: number;
  status: BelfastEventStatus;
  title: string;
  category: BelfastEventCategory;
  venueId: string;
  venueName: string;
  venueArea: string;
  /** An additional, specifically named place for collecting event passengers. */
  pickupPoint?: string;
  highDemandPickupPercent?: number;
  /** Europe/London YYYY-MM-DD */
  date: string;
  /** Optional Europe/London HH:MM start time. */
  startTime?: string;
  /** Optional approximate finish time, to help plan return pickups. */
  endTime?: string;
  /** Owner-written summary (plain text). */
  summary: string;
  /** Optional official information link (https). */
  officialUrl?: string;
  /**
   * Internal tour page this listing belongs to (a tour page id from Owner Dashboard → Tour pages).
   * Kept separate from officialUrl. It is only shown publicly while that tour page is published.
   */
  tourPageId?: string;
  /** Owner confirmed the summary is in their own words (required to publish). */
  ownWordsConfirmed: boolean;
  /** PRIVATE: where the owner found the event (never public). */
  sourceNote?: string;
  /** PRIVATE: owner notes (never public). */
  ownerNotes?: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  /**
   * Set only by the weekly events automation (owner, 1 Dec 2026). Events without it were entered by
   * the owner and are never changed automatically. See shared/events-automation.ts.
   */
  managedBy?: "automation";
  /** PRIVATE automation details (never public). */
  automation?: EventAutomationMeta;
  /**
   * Hidden from the public listings (e.g. an automatically cancelled event). The record and its id
   * are kept, so existing links keep working.
   */
  listingHidden?: boolean;
};

/** PRIVATE bookkeeping kept on events created by the weekly automation. */
export type EventAutomationMeta = {
  /** Stable key for matching the same event in later weeks (venue + normalised title + first date). */
  sourceKey: string;
  /** Links several performances of the same show (up to three dates are listed separately). */
  seriesId?: string;
  /** Long runs (e.g. a pantomime): every performance date; the listing shows the next one. */
  performances?: string[];
  /** Official pages the details were checked against. */
  officialUrls: string[];
  lastVerifiedAt: string;
  lastRunId: string;
  /** The owner edited or changed the status of this event: the automation leaves it alone from then on. */
  ownerEdited?: boolean;
};

/** What the website may show. No private notes, no source, no version. */
export type BelfastEventPublic = {
  id: string;
  status: Exclude<BelfastEventStatus, "draft">;
  title: string;
  category: BelfastEventCategory;
  categoryLabel: string;
  venueName: string;
  venueArea: string;
  pickupPoint?: string;
  highDemandPickupPercent?: number;
  date: string;
  startTime?: string;
  endTime?: string;
  summary: string;
  officialUrl?: string;
  /** Present only when the associated tour page is published. */
  tourPageId?: string;
};

export type BelfastEventInput = Record<string, unknown>;

export type BelfastEventValidation =
  | { ok: true; value: Omit<BelfastEventRecord, "schemaVersion" | "id" | "version" | "status" | "createdAt" | "updatedAt" | "publishedAt"> }
  | { ok: false; errors: Record<string, string> };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const BELFAST_EVENT_ID = /^[a-z0-9][a-z0-9-]{0,119}$/;
/** Tour page ids are their slugs (see EVENT_TOUR_SLUG in shared/event-tours.ts). */
export const BELFAST_EVENT_TOUR_PAGE_ID = /^[a-z0-9](?:[a-z0-9-]{2,78}[a-z0-9])$/;
/**
 * Belfast postcode districts BT1–BT17, plus BT27 (Lisburn: Down Royal Racecourse, added at the
 * owner's request on 10 Dec 2026). Every other district stays refused.
 */
const BELFAST_POSTCODE = /\bBT(?:[1-9]|1[0-7]|27)\b/i;
/** Dublin postal districts ("Dublin 1"–"Dublin 24", "Dublin 6W") or D01–D24 / D6W Eircodes. */
const DUBLIN_POSTCODE = /\bDublin\s+(?:[1-9]|1\d|2[0-4]|6W)\b|\bD(?:0[1-9]|1\d|2[0-4]|6W)\b/i;

function clean(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  // Plain text only: strip control characters, collapse whitespace, no markup.
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
  return text.length > max ? null : text;
}

function isRealDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function todayInLondon(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
}

export function belfastEventSlug(title: string, date: string): string {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90)
    .replace(/-+$/g, "");
  return `${base || "event"}-${date}`;
}

export function validateBelfastEventInput(input: BelfastEventInput): BelfastEventValidation {
  const errors: Record<string, string> = {};
  const field = (key: string, max: number, required: boolean, label: string): string => {
    const value = clean(input[key], max);
    if (value === null) {
      errors[key] = `${label} is too long (maximum ${max} characters).`;
      return "";
    }
    if (required && !value) errors[key] = `${label} is required.`;
    return value;
  };

  const title = field("title", LIMITS.title, true, "Event name");
  if (/[<>]/.test(title)) errors.title = "Use plain text only.";

  const category = input.category;
  if (typeof category !== "string" || !(BELFAST_EVENT_CATEGORIES as readonly string[]).includes(category)) {
    errors.category = "Choose a category.";
  }

  const venueId = typeof input.venueId === "string" ? input.venueId : "";
  let venueName = "";
  let venueArea = "";
  const listed = BELFAST_VENUES.find((v) => v.id === venueId);
  if (listed) {
    venueName = listed.name;
    venueArea = listed.area;
  } else if (venueId === BELFAST_VENUE_OTHER) {
    venueName = field("venueName", LIMITS.venueName, true, "Venue name");
    venueArea = field("venueArea", LIMITS.venueArea, true, "Venue address");
    if (venueArea && !BELFAST_POSTCODE.test(venueArea) && !DUBLIN_POSTCODE.test(venueArea)) {
      errors.venueArea = "Belfast or Dublin events only: include a Belfast postcode (BT1–BT17, or BT27 for Down Royal) or a Dublin one (e.g. Dublin 4 or D04).";
    }
  } else {
    errors.venueId = "Choose a Belfast or Dublin venue.";
  }

  const date = field("date", 10, true, "Date");
  const pickupPoint = field("pickupPoint", LIMITS.venueName, false, "Designated pickup point");
  if (/[<>]/.test(pickupPoint)) errors.pickupPoint = "Use the place name as it appears in address search.";
  const percent = input.highDemandPickupPercent;
  const hasPercent = percent != null && percent !== "";
  const highDemandPickupPercent = typeof percent === "number" || typeof percent === "string" ? Number(percent) : NaN;
  if (hasPercent && (!Number.isInteger(highDemandPickupPercent) || highDemandPickupPercent < 1 || highDemandPickupPercent > 100)) {
    errors.highDemandPickupPercent = "Enter a whole percentage from 1 to 100, or leave this blank.";
  }
  if (date && !isRealDate(date)) errors.date = "Enter a valid date.";
  const startTime = field("startTime", 5, false, "Start time");
  if (startTime && !TIME.test(startTime)) errors.startTime = "Use HH:MM.";
  const endTime = field("endTime", 5, false, "Finish time");
  if (endTime && !TIME.test(endTime)) errors.endTime = "Use HH:MM.";

  const summary = field("summary", LIMITS.summary, true, "Summary");
  if (/[<>]/.test(summary)) errors.summary = "Use plain text only.";

  const officialUrl = field("officialUrl", LIMITS.url, false, "Official link");
  if (officialUrl) {
    try {
      const url = new URL(officialUrl);
      if (url.protocol !== "https:" || url.username || url.password) errors.officialUrl = "Use an https:// link.";
    } catch {
      errors.officialUrl = "Enter a full link starting https://";
    }
  }

  const tourPageId = field("tourPageId", 80, false, "Tour page");
  if (tourPageId && !BELFAST_EVENT_TOUR_PAGE_ID.test(tourPageId)) errors.tourPageId = "Choose a tour page from the list.";

  const sourceNote = field("sourceNote", LIMITS.note, false, "Source note");
  const ownerNotes = field("ownerNotes", LIMITS.note, false, "Notes");
  const ownWordsConfirmed = input.ownWordsConfirmed === true;

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title,
      category: category as BelfastEventCategory,
      venueId: listed ? listed.id : BELFAST_VENUE_OTHER,
      venueName,
      venueArea,
      ...(pickupPoint ? { pickupPoint } : {}),
      ...(hasPercent ? { highDemandPickupPercent } : {}),
      date,
      ...(startTime ? { startTime } : {}),
      ...(endTime ? { endTime } : {}),
      summary,
      ...(officialUrl ? { officialUrl } : {}),
      ...(tourPageId ? { tourPageId } : {}),
      ownWordsConfirmed,
      ...(sourceNote ? { sourceNote } : {}),
      ...(ownerNotes ? { ownerNotes } : {}),
    },
  };
}

export type BelfastEventAction =
  | { type: "save"; fields: BelfastEventInput }
  /** Link or unlink the internal tour page. Empty/undefined removes the link. Does not touch the summary. */
  | { type: "tour-page"; tourPageId?: string }
  | { type: "publish" }
  | { type: "unpublish" }
  | { type: "postpone" }
  | { type: "cancel" };

export type BelfastEventActionResult =
  | { ok: true; record: BelfastEventRecord }
  | { ok: false; error: string; errors?: Record<string, string> };

/** Create a new DRAFT. New events are never public until published. */
export function createBelfastEvent(input: BelfastEventInput, now = new Date()): BelfastEventActionResult {
  const v = validateBelfastEventInput(input);
  if (!v.ok) return { ok: false, error: "Please check the highlighted fields.", errors: v.errors };
  const at = now.toISOString();
  return {
    ok: true,
    record: {
      schemaVersion: BELFAST_EVENT_SCHEMA_VERSION,
      id: belfastEventSlug(v.value.title, v.value.date),
      version: 1,
      status: "draft",
      ...v.value,
      createdAt: at,
      updatedAt: at,
    },
  };
}

export function applyBelfastEventAction(
  record: BelfastEventRecord,
  action: BelfastEventAction,
  now = new Date(),
): BelfastEventActionResult {
  const at = now.toISOString();
  // Any owner change to an automatically managed event hands it back to the owner: the weekly
  // automation never edits it again, and an owner status change makes it visible again.
  const ownerTakeover: Partial<BelfastEventRecord> =
    record.managedBy === "automation" && record.automation
      ? { automation: { ...record.automation, ownerEdited: true }, listingHidden: undefined }
      : {};
  const next = (patch: Partial<BelfastEventRecord>): BelfastEventActionResult => ({
    ok: true,
    record: { ...record, ...ownerTakeover, ...patch, version: record.version + 1, updatedAt: at },
  });
  switch (action.type) {
    case "save": {
      const v = validateBelfastEventInput(action.fields);
      if (!v.ok) return { ok: false, error: "Please check the highlighted fields.", errors: v.errors };
      // The id never changes once created, so links and requests keep working.
      const patch: Partial<BelfastEventRecord> = { ...v.value };
      if ("pickupPoint" in action.fields && !v.value.pickupPoint) patch.pickupPoint = undefined;
      if ("highDemandPickupPercent" in action.fields) patch.highDemandPickupPercent = v.value.highDemandPickupPercent;
      if (!v.value.startTime) patch.startTime = undefined;
      if (!v.value.endTime) patch.endTime = undefined;
      if (!v.value.officialUrl) patch.officialUrl = undefined;
      // The tour page link has its own action; a normal save never changes it.
      delete patch.tourPageId;
      if (!v.value.sourceNote) patch.sourceNote = undefined;
      if (!v.value.ownerNotes) patch.ownerNotes = undefined;
      // Editing the public text of a live listing needs the own-words confirmation again.
      if (record.status !== "draft" && !v.value.ownWordsConfirmed) {
        return { ok: false, error: "Confirm the summary is in your own words before saving a published event.", errors: { ownWordsConfirmed: "Required for published events." } };
      }
      return next(patch);
    }
    case "tour-page": {
      const id = typeof action.tourPageId === "string" ? action.tourPageId.trim() : "";
      if (id && !BELFAST_EVENT_TOUR_PAGE_ID.test(id)) return { ok: false, error: "Choose a tour page from the list.", errors: { tourPageId: "Choose a tour page from the list." } };
      if ((record.tourPageId ?? "") === id) return { ok: true, record };
      // Changing the link is not an edit of the public wording: no own-words re-confirmation, and
      // automation-managed listings are not handed over to the owner.
      return {
        ok: true,
        record: { ...record, tourPageId: id || undefined, version: record.version + 1, updatedAt: at },
      };
    }
    case "publish": {
      if (record.status === "published") return { ok: false, error: "This event is already published." };
      if (!record.ownWordsConfirmed) {
        return { ok: false, error: "Confirm the summary is in your own words (no copied text or images) before publishing." };
      }
      if (record.date < todayInLondon(now)) return { ok: false, error: "This event date has passed." };
      return next({ status: "published", publishedAt: record.publishedAt ?? at });
    }
    case "unpublish":
      if (record.status === "draft") return { ok: false, error: "This event is not published." };
      return next({ status: "draft" });
    case "postpone":
      if (record.status === "draft") return { ok: false, error: "Publish the event first, or keep it as a draft." };
      return next({ status: "postponed" });
    case "cancel":
      if (record.status === "draft") return { ok: false, error: "Drafts are not public; edit or leave it instead." };
      return next({ status: "cancelled" });
    default:
      return { ok: false, error: "Unknown action." };
  }
}

/** Public projection, or null when the event must not be shown (drafts, past events). */
export function toBelfastEventPublic(
  record: BelfastEventRecord,
  now = new Date(),
  /** Ids of tour pages that are currently published. The link is dropped for any other id. */
  publishedTourIds?: ReadonlySet<string>,
): BelfastEventPublic | null {
  if (record.status === "draft") return null;
  if (record.listingHidden) return null;
  if (record.date < todayInLondon(now)) return null;
  return {
    id: record.id,
    status: record.status,
    title: record.title,
    category: record.category,
    categoryLabel: BELFAST_EVENT_CATEGORY_SINGULAR[record.category],
    venueName: record.venueName,
    venueArea: record.venueArea,
    ...(record.pickupPoint ? { pickupPoint: record.pickupPoint } : {}),
    ...(record.status === "published" && record.highDemandPickupPercent ? { highDemandPickupPercent: record.highDemandPickupPercent } : {}),
    date: record.date,
    ...(record.startTime ? { startTime: record.startTime } : {}),
    ...(record.endTime ? { endTime: record.endTime } : {}),
    summary: record.summary,
    ...(record.officialUrl ? { officialUrl: record.officialUrl } : {}),
    ...(record.tourPageId && publishedTourIds?.has(record.tourPageId) ? { tourPageId: record.tourPageId } : {}),
  };
}

export function sortBelfastEvents<T extends { date: string; startTime?: string; title: string }>(events: T[]): T[] {
  return [...events].sort(
    (a, b) =>
      a.date.localeCompare(b.date) || (a.startTime ?? "99").localeCompare(b.startTime ?? "99") || a.title.localeCompare(b.title),
  );
}

/** Customers may request a transfer for a listed event only while it is published (not postponed/cancelled). */
export function belfastEventAcceptsRequests(event: Pick<BelfastEventPublic, "status">): boolean {
  return event.status === "published";
}
