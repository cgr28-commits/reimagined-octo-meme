/**
 * Watch-only quote monitoring: what Smart Journey would have said about the prices customers were shown.
 * It never changes a price, a booking or an answer, and the customer never waits for it.
 *
 * What counts: a price worked out by the public website calculator over HTTP. The server decides that (the route
 * hands over its ExecutionContext; a signed-in owner is left out), never a field or header a visitor can send.
 * Prices the Worker works out for itself (owner tools, saved quotes, comparisons) are not recorded at all.
 *
 * One record per trip: the quote form asks again for every vehicle and passenger count, and those repeats within
 * REPEAT_MS are skipped. Each record is one storage key, so records made at the same moment can't replace each other.
 *
 * How a lost record shows up:
 *   1. An "open" marker is written before the work and removed after it. One left behind is a price that was shown
 *      and not recorded.
 *   2. If nothing in the background survives, there is no marker either. So the website's own "price shown" message,
 *      a separate request, keeps a time of its own. This is the weaker sign: a reopened quote sends it too.
 *
 * Kept: districts or airport codes, trip date and time, price, and the decision. No address, booking or customer.
 * Cost per trip: see docs/quote-monitoring.md. At most RECORDS_PER_HOUR an hour for each running copy of the Worker;
 * past that the hour is marked, and the totals say "at least".
 */
import { matchServedAirportCode } from "../shared/served-airports";
import type { SmartShadowRecord } from "../shared/smart-shadow";

const RECORD = "smart-ops:shadow:";
const OPEN = "smart-ops:quote-open:";
const LIMITED = "smart-ops:quote-limited:";
export const QUOTE_SHOWN_KEY = "smart-ops:quote-shown-at";
export const QUOTE_WATCH_KEY = "smart-ops:quote-watch";
/** Long enough for the readiness review and the trial around it. */
export const KEEP_SECONDS = 14 * 86_400;
export const RECORDS_PER_HOUR = 60;
const MIN = 60_000;
const REPEAT_MS = 10 * MIN;
const SHOWN_EVERY_MS = 5 * MIN;
/** Lets the other vehicles' prices, asked for at the same moment, go out first. */
const START_AFTER_MS = 1_500;
const LAST_MS = 9_999_999_999_999;

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** Newest first, because storage lists keys in order. */
const stamp = (ms: number) => String(LAST_MS - ms).padStart(13, "0");
const stampedAt = (name: string, prefix: string) => LAST_MS - Number(name.slice(prefix.length, prefix.length + 13));
const idOf = (name: string) => name.slice(name.lastIndexOf(":") + 1);
const logFailure = (event: string, error: unknown) =>
  // The error's name only: its message could name a storage key or a booking.
  console.warn(JSON.stringify({ event, error: error instanceof Error ? error.name : "unknown" }));

/** An airport code, a postcode district or a Dublin number. Never a street. */
export function quoteArea(label: string): string {
  return matchServedAirportCode(label) ?? /\b([A-Z]{1,2}\d[A-Z\d]?)\s*\d[A-Z]{2}\b/i.exec(label)?.[1]?.toUpperCase() ?? /\bDublin \d{1,2}\b/i.exec(label)?.[0] ?? "other";
}

/** The parts worth keeping. Fits in a key's metadata (1,024 bytes), so one list call reads every record. */
export function minimalRecord(record: SmartShadowRecord, trip: QuoteTrip): SmartShadowRecord {
  const { parentBookingId: _booking, ...smartReturn } = record.smartReturn;
  return {
    ...record,
    fingerprint: [quoteArea(trip.pickupLabel), quoteArea(trip.dropoffLabel), trip.tripDate, trip.tripTime].join("|").slice(0, 80),
    availability: { ...record.availability, alternatives: record.availability.alternatives?.slice(0, 3) },
    smartReturn,
  };
}

export type QuoteTrip = { pickupLabel: string; dropoffLabel: string; tripDate: string; tripTime: string };

// Per running copy of the Worker.
let seen = new Map<string, number>();
let hour = -1;
let started = 0;
let shownAtMs = 0;
export function resetQuoteMonitoringMemory(): void {
  seen = new Map();
  hour = -1;
  started = 0;
  shownAtMs = 0;
}

/** Records one public price after the answer has gone. Returns at once and never throws. */
export function monitorPublicQuote(store: KVNamespace, ctx: Ctx, trip: QuoteTrip, evaluate: () => Promise<SmartShadowRecord>, now = Date.now()): void {
  try {
    const key = [trip.pickupLabel, trip.dropoffLabel, trip.tripDate, trip.tripTime].join("|").toLowerCase();
    if (now - (seen.get(key) ?? -REPEAT_MS) < REPEAT_MS) return;
    const thisHour = Math.floor(now / (60 * MIN));
    if (thisHour !== hour) {
      hour = thisHour;
      started = 0;
      for (const [k, at] of seen) if (now - at >= REPEAT_MS) seen.delete(k);
    }
    if (started > RECORDS_PER_HOUR) return;
    started += 1;
    if (started > RECORDS_PER_HOUR) {
      ctx.waitUntil(store.put(`${LIMITED}${stamp(thisHour * 60 * MIN)}`, "", { expirationTtl: KEEP_SECONDS }).catch((e) => logFailure("quote_shadow_failed", e)));
      return;
    }
    seen.set(key, now);
    ctx.waitUntil(record(store, trip, evaluate, now).catch((error) => {
      seen.delete(key); // the next price for this trip tries again
      logFailure("quote_shadow_failed", error);
    }));
  } catch (error) {
    logFailure("quote_shadow_failed", error);
  }
}

async function record(store: KVNamespace, trip: QuoteTrip, evaluate: () => Promise<SmartShadowRecord>, now: number): Promise<void> {
  const tail = `${stamp(now)}:${crypto.randomUUID().slice(0, 8)}`;
  // Without its marker a lost record could not be seen, but it is still worth trying to make it.
  const opened = await store.put(`${OPEN}${tail}`, "", { expirationTtl: KEEP_SECONDS }).then(() => true, (e) => (logFailure("quote_marker_failed", e), false));
  await new Promise((r) => setTimeout(r, START_AFTER_MS));
  const metadata = minimalRecord(await evaluate(), trip);
  await store.put(`${RECORD}${tail}`, "", { expirationTtl: KEEP_SECONDS, metadata });
  // A marker that can't be removed is matched to its record when read.
  if (opened) await store.delete(`${OPEN}${tail}`).catch((e) => logFailure("quote_marker_failed", e));
}

/** The website says it has shown a price. Its own request, so it still arrives when background work is being lost. */
export async function noteWebsitePriceShown(store: KVNamespace | undefined, now = Date.now()): Promise<void> {
  if (!store || now - shownAtMs < SHOWN_EVERY_MS) return;
  shownAtMs = now;
  await store.put(QUOTE_SHOWN_KEY, new Date(now).toISOString(), { expirationTtl: 60 * 86_400 }).catch((e) => {
    shownAtMs = 0;
    logFailure("quote_shown_failed", e);
  });
}

/** Newest records first. `complete` is false when there are more than one list call returns. */
export async function readQuoteRecords(store: KVNamespace): Promise<{ records: Array<SmartShadowRecord & { id: string }>; complete: boolean }> {
  const page = await store.list<SmartShadowRecord>({ prefix: RECORD });
  const records = page.keys.flatMap((k) => (k.metadata ? [{ ...k.metadata, id: idOf(k.name) }] : []));
  return { records, complete: page.list_complete && records.length === page.keys.length };
}

export type QuoteMonitoring = {
  /**
   * ok           prices are being recorded;
   * no_activity  no price has been shown since watching began, so nothing is proved either way;
   * unconfirmed  a price was shown and nothing has been recorded since, for less than a day;
   * gap          prices were shown and not recorded;
   * unknown      this could not be read, so nothing can be said.
   */
  status: "ok" | "no_activity" | "unconfirmed" | "gap" | "unknown";
  detail: string;
  watchedSince?: string;
  lastRecordAt?: string | null;
  /** Since watching began, up to KEEP_SECONDS back. */
  recorded?: number;
  lost?: number;
  /** The counts are a minimum: too many to list in one go, or the hourly limit was reached. */
  atLeast?: boolean;
};

const SETTLE_MS = 10 * MIN; // work still running, and storage lists catching up
const UNCONFIRMED_MS = 30 * MIN;
const GAP_MS = 24 * 60 * MIN;
const when = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));

/**
 * The state of the recording, judged on public prices alone. Keeps one small note of when watching began and the
 * first shown price still waiting for a record, so a gap keeps ageing on quiet days and on busy ones.
 */
export async function checkQuoteMonitoring(store: KVNamespace, nowMs: number): Promise<QuoteMonitoring> {
  try {
    const [note, shown, records, open, limited] = await Promise.all([
      store.get<{ since: string; waiting?: string }>(QUOTE_WATCH_KEY, "json"),
      store.get(QUOTE_SHOWN_KEY),
      readQuoteRecords(store),
      store.list({ prefix: OPEN }),
      store.list({ prefix: LIMITED, limit: 1 }),
    ]);
    const since = note?.since ?? new Date(nowMs).toISOString();
    const sinceMs = Date.parse(since);
    const madeAt = records.records.map((r) => Date.parse(r.at)).filter((ms) => ms >= sinceMs);
    const lastRecordMs = Math.max(0, ...madeAt);
    const recordIds = new Set(records.records.map((r) => r.id));
    const lostAt = open.keys.filter((k) => !recordIds.has(idOf(k.name))).map((k) => stampedAt(k.name, OPEN)).filter((ms) => ms >= sinceMs && nowMs - ms > SETTLE_MS);

    const shownMs = Date.parse(shown ?? "") || 0;
    let waitingMs = Date.parse(note?.waiting ?? "") || 0;
    // Repeats of a trip aren't recorded again, so a record shortly before the message answers it as well.
    const answered = (ms: number) => lastRecordMs >= ms - UNCONFIRMED_MS;
    if (waitingMs && answered(waitingMs)) waitingMs = 0;
    if (!waitingMs && shownMs >= sinceMs && !answered(shownMs)) waitingMs = shownMs;
    const waiting = waitingMs ? new Date(waitingMs).toISOString() : undefined;
    if (!note || note.waiting !== waiting) await store.put(QUOTE_WATCH_KEY, JSON.stringify({ since, ...(waiting ? { waiting } : {}) }));

    const counts = {
      watchedSince: since,
      lastRecordAt: lastRecordMs ? new Date(lastRecordMs).toISOString() : null,
      recorded: madeAt.length,
      lost: lostAt.length,
      atLeast: !records.complete || !open.list_complete || limited.keys.length > 0,
    };
    const recentlyLost = lostAt.filter((ms) => nowMs - ms <= GAP_MS).length;
    if (recentlyLost)
      return { status: "gap", detail: `${open.list_complete ? "" : "At least "}${recentlyLost} ${recentlyLost === 1 ? "price" : "prices"} shown in the last day ${recentlyLost === 1 ? "was" : "were"} not recorded.`, ...counts };
    if (waitingMs && nowMs - waitingMs > GAP_MS)
      return { status: "gap", detail: `A price was shown on ${when(waitingMs)}, and nothing has been recorded since. Recording may have stopped.`, ...counts };
    if (waitingMs && (nowMs - waitingMs > UNCONFIRMED_MS || !madeAt.length))
      return { status: "unconfirmed", detail: `A price was shown on ${when(waitingMs)} and no record has followed yet. It could be a saved quote opened again.`, ...counts };
    if (!madeAt.length && shownMs < sinceMs) return { status: "no_activity", detail: "No website price has been shown since watching began.", ...counts };
    return { status: "ok", detail: "Website prices are being recorded.", ...counts };
  } catch (error) {
    logFailure("quote_monitoring_unreadable", error);
    return { status: "unknown", detail: "The quote records could not be read, so this is not known." };
  }
}
