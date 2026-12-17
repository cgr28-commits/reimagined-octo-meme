/**
 * Watch-only quote monitoring: what Smart Journey would have said about prices visitors were given.
 * It never changes a price, a booking or an answer, and nobody waits for it. QUOTE_MONITORING_ENABLED = "0" stops it.
 *
 * What counts: a price worked out by the public website calculator over HTTP. The server decides that (the route
 * hands over its ExecutionContext; a signed-in owner is left out), never a field or header a visitor can send.
 * Prices the Worker works out for itself (owner tools, saved quotes, comparisons) are not recorded at all.
 *
 * It is a sample, not proof about every booking: one record per journey asked for, for the first vehicle priced and
 * the outward leg only. A return is kept apart from a one-way. The quote form asks again for every vehicle and
 * passenger count, often from several running copies of the Worker at once. They all use the same key (tripTail), so a
 * trip has one record in each ten minutes, and different trips made at the same moment can't replace each other.
 *
 * How a lost record shows up:
 *   1. An "open" marker is written before the work and removed after it. One left behind is looked up by its own
 *      record key. Only if that is missing is it called lost.
 *   2. If nothing in the background survives, there is no marker either. So the website's own "price shown" message,
 *      a separate request, keeps a time of its own. It is the weaker sign: the browser reports it, a reopened quote
 *      sends it too, and a record made up to ANSWERED_MS earlier hides it.
 *
 * Kept: districts or airport codes, trip date and time, price, and the decision. No address, booking or customer.
 * Limits: TRIPS_PER_DAY for the whole account (near enough: storage lists lag by up to a minute) and
 * RECORDS_PER_HOUR for each running copy of the Worker. Reaching either is noted, and the totals say so.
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
/** For the whole account. Costs and worst cases: docs/quote-monitoring.md. */
export const TRIPS_PER_DAY = 300;
/** Markers looked up one by one in an hourly check. */
export const LOOKUPS_PER_CHECK = 50;
const MIN = 60_000;
const REPEAT_MS = 10 * MIN;
const SHOWN_EVERY_MS = 5 * MIN;
/** Lets the other vehicles' prices, asked for at the same moment, go out first. */
const START_AFTER_MS = 1_500;
const LAST_MS = 9_999_999_999_999;

type Ctx = Pick<ExecutionContext, "waitUntil">;
export type QuoteMonitoringEnv = { QUOTE_MONITORING_ENABLED?: string; TRACKING_STORE?: KVNamespace };
export const quoteMonitoringOn = (env: QuoteMonitoringEnv | undefined): boolean => env?.QUOTE_MONITORING_ENABLED === "1";

/** Newest first, because storage lists keys in order. */
const stamp = (ms: number) => String(LAST_MS - ms).padStart(13, "0");
const stampedAt = (name: string, prefix: string) => LAST_MS - Number(name.slice(prefix.length, prefix.length + 13));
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
    fingerprint: fingerprintOf(trip),
    availability: { ...record.availability, alternatives: record.availability.alternatives?.slice(0, 3) },
    smartReturn,
  };
}

export type QuoteTrip = { pickupLabel: string; dropoffLabel: string; tripDate: string; tripTime: string; returnDate?: string; returnTime?: string };
const isReturn = (trip: QuoteTrip) => trip.returnDate !== undefined;
const fingerprintOf = (trip: QuoteTrip) =>
  [quoteArea(trip.pickupLabel), quoteArea(trip.dropoffLabel), trip.tripDate, trip.tripTime, isReturn(trip) ? "return, outward leg" : "one-way"].join("|").slice(0, 100);

// Per running copy of the Worker.
let seen = new Map<string, number>();
let hour = -1;
let started = 0;
let shownAtMs = 0;
let fullDay = -1;
export function resetQuoteMonitoringMemory(): void {
  seen = new Map();
  hour = -1;
  started = 0;
  shownAtMs = 0;
  fullDay = -1;
}

/** Records one public price after the answer has gone. Returns at once and never throws. */
export function monitorPublicQuote(store: KVNamespace, ctx: Ctx, trip: QuoteTrip, evaluate: () => Promise<SmartShadowRecord>, now = Date.now()): void {
  try {
    const key = [trip.pickupLabel, trip.dropoffLabel, trip.tripDate, trip.tripTime, trip.returnDate ?? "one-way", trip.returnTime ?? ""].join("|").toLowerCase();
    if (now - (seen.get(key) ?? -REPEAT_MS) < REPEAT_MS) return;
    if (fullDay === utcDay(now)) return;
    const thisHour = Math.floor(now / (60 * MIN));
    if (thisHour !== hour) {
      hour = thisHour;
      started = 0;
      for (const [k, at] of seen) if (now - at >= REPEAT_MS) seen.delete(k);
    }
    if (started > RECORDS_PER_HOUR) return;
    started += 1;
    if (started > RECORDS_PER_HOUR) {
      ctx.waitUntil(noteLimit(store, now));
      return;
    }
    seen.set(key, now);
    ctx.waitUntil(record(store, trip, key, evaluate, now).catch((error) => {
      seen.delete(key); // the next price for this trip tries again
      logFailure("quote_shadow_failed", error);
    }));
  } catch (error) {
    logFailure("quote_shadow_failed", error);
  }
}

const utcDay = (ms: number) => Math.floor(ms / 86_400_000);
const noteLimit = (store: KVNamespace, now: number) =>
  store.put(`${LIMITED}${stamp(Math.floor(now / (60 * MIN)) * 60 * MIN)}`, "", { expirationTtl: KEEP_SECONDS }).catch((e) => logFailure("quote_shadow_failed", e));

const hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The same for every copy of the Worker asked about this trip in the same ten minutes. Made from what the record
 * already keeps, plus two characters of the full addresses' hash: enough to keep neighbours apart, and far too
 * little to work an address back from.
 */
async function tripTail(trip: QuoteTrip, key: string, now: number): Promise<string> {
  const kept = [fingerprintOf(trip), trip.returnDate ?? "", trip.returnTime ?? ""].join("|");
  return `${stamp(Math.floor(now / REPEAT_MS) * REPEAT_MS)}:${(await hex(kept)).slice(0, 16)}${(await hex(key)).slice(0, 2)}`;
}

/** Today's trips, recorded or unfinished, across every copy of the Worker, and whether this one is already recorded. */
async function dayState(store: KVNamespace, tail: string, now: number): Promise<"full" | "recorded" | "go"> {
  const [records, open] = await Promise.all([store.list({ prefix: RECORD, limit: TRIPS_PER_DAY + 1 }), store.list({ prefix: OPEN, limit: TRIPS_PER_DAY + 1 })]);
  if (records.keys.some((k) => k.name === `${RECORD}${tail}`)) return "recorded";
  const trips = new Set([...records.keys.map((k) => k.name.slice(RECORD.length)), ...open.keys.map((k) => k.name.slice(OPEN.length)), tail]);
  return [...trips].filter((t) => utcDay(stampedAt(t, "")) === utcDay(now)).length > TRIPS_PER_DAY ? "full" : "go";
}

async function record(store: KVNamespace, trip: QuoteTrip, key: string, evaluate: () => Promise<SmartShadowRecord>, now: number): Promise<void> {
  const tail = await tripTail(trip, key, now);
  const close = () => store.delete(`${OPEN}${tail}`).catch((e) => logFailure("quote_marker_failed", e));
  // The marker goes first, so whatever fails after this can be seen. Without it the record is still worth making.
  await store.put(`${OPEN}${tail}`, "", { expirationTtl: KEEP_SECONDS }).catch((e) => logFailure("quote_marker_failed", e));
  await new Promise((r) => setTimeout(r, START_AFTER_MS));
  // If the day can't be counted, carry on: the hourly limit still holds.
  const day = await dayState(store, tail, now).catch((e) => (logFailure("quote_limit_failed", e), "go" as const));
  if (day === "recorded") return close();
  if (day === "full") {
    fullDay = utcDay(now);
    await noteLimit(store, now);
    return close();
  }
  const metadata = minimalRecord(await evaluate(), trip);
  await store.put(`${RECORD}${tail}`, "", { expirationTtl: KEEP_SECONDS, metadata });
  await close(); // another copy's marker for this trip is the same key
}

/**
 * The website says it has shown a price. Its own request, so it still arrives when the calculator's background work is
 * being lost. Returns at once: the enquiry, its email and its answer never wait for this.
 */
export function noteWebsitePriceShown(env: QuoteMonitoringEnv, ctx: Ctx | undefined, now = Date.now()): void {
  const store = env.TRACKING_STORE;
  if (!store || !ctx || !quoteMonitoringOn(env) || now - shownAtMs < SHOWN_EVERY_MS) return;
  shownAtMs = now;
  try {
    ctx.waitUntil(store.put(QUOTE_SHOWN_KEY, new Date(now).toISOString(), { expirationTtl: 60 * 86_400 }).catch((e) => {
      shownAtMs = 0;
      logFailure("quote_shown_failed", e);
    }));
  } catch (error) {
    logFailure("quote_shown_failed", error);
  }
}

/** Newest records first. `id` is the whole key after its prefix. `complete` is false when there are more than one list call returns. */
export async function readQuoteRecords(store: KVNamespace): Promise<{ records: Array<SmartShadowRecord & { id: string }>; complete: boolean }> {
  const page = await store.list<SmartShadowRecord>({ prefix: RECORD });
  const records = page.keys.flatMap((k) => (k.metadata ? [{ ...k.metadata, id: k.name.slice(RECORD.length) }] : []));
  records.sort((a, b) => b.at.localeCompare(a.at)); // a key only says which ten minutes
  return { records, complete: page.list_complete && records.length === page.keys.length };
}

export type QuoteMonitoring = {
  /**
   * ok           public prices have been seen being recorded. Not the same as every price: see `complete`;
   * no_activity  no price has been shown since watching began, so nothing is proved either way;
   * unconfirmed  a price was shown and nothing has been recorded since, for less than a day;
   * gap          prices are missing their records;
   * unknown      this could not be read, so nothing can be said;
   * off          switched off.
   */
  status: "ok" | "no_activity" | "unconfirmed" | "gap" | "unknown" | "off";
  detail: string;
  watchedSince?: string;
  lastRecordAt?: string | null;
  /** Since watching began, up to KEEP_SECONDS back. Samples, not customers. */
  recorded?: number;
  /** Markers whose own record was looked up and is missing. */
  lost?: number;
  /** Markers not looked up this time. They may or may not have a record. */
  unchecked?: number;
  /** A limit was reached, or there were too many to count: `recorded` is a minimum. */
  atLeast?: boolean;
  /** Nothing lost, unchecked or left out by a limit. */
  complete?: boolean;
};

const SETTLE_MS = 20 * MIN; // a key carries the start of its ten minutes; then work still running, and storage catching up
/** A repeat isn't recorded again, so a record this much earlier answers a "price shown" message. */
export const ANSWERED_MS = REPEAT_MS + 2 * MIN;
const UNCONFIRMED_MS = 30 * MIN;
const GAP_MS = 24 * 60 * MIN;
const when = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));

/** One line for the owner's email. */
export function quoteMonitoringLine(q: QuoteMonitoring): string {
  if (q.recorded === undefined) return q.detail;
  const parts = [`${q.atLeast ? "at least " : ""}${q.recorded} recorded`, `${q.lost} missing`, ...(q.unchecked ? [`${q.unchecked} not checked`] : [])];
  return `${q.detail} Since ${when(Date.parse(q.watchedSince!))} (14 days at most): ${parts.join(", ")}.${q.atLeast ? " A limit was reached, so some prices were left out." : ""}`;
}

/**
 * The state of the recording, judged on public prices alone. Keeps one small note of when watching began and the
 * first shown price still waiting for a record, so a gap keeps ageing on quiet days and on busy ones.
 */
export async function checkQuoteMonitoring(env: QuoteMonitoringEnv, nowMs: number): Promise<QuoteMonitoring> {
  if (!quoteMonitoringOn(env)) return { status: "off", detail: "Switched off." };
  try {
    const store = env.TRACKING_STORE!;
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

    // A marker and its record share everything after the prefix. A list can be partial or behind, so being absent from
    // it proves nothing: each marker without a listed record has that record's own key read.
    const listed = new Set(records.records.map((r) => r.id));
    const doubtful = open.keys
      .map((k) => ({ tail: k.name.slice(OPEN.length), at: stampedAt(k.name, OPEN) }))
      .filter((m) => !listed.has(m.tail) && m.at >= sinceMs && nowMs - m.at > SETTLE_MS);
    const looked = doubtful.slice(0, LOOKUPS_PER_CHECK);
    const found = await Promise.all(looked.map((m) => store.getWithMetadata(`${RECORD}${m.tail}`)));
    const lostAt = looked.filter((_, i) => found[i]!.value === null && !found[i]!.metadata).map((m) => m.at);
    const unchecked = doubtful.length - looked.length;

    const shownMs = Date.parse(shown ?? "") || 0;
    let waitingMs = Date.parse(note?.waiting ?? "") || 0;
    const answered = (ms: number) => lastRecordMs >= ms - ANSWERED_MS;
    if (waitingMs && answered(waitingMs)) waitingMs = 0;
    if (!waitingMs && shownMs >= sinceMs && !answered(shownMs)) waitingMs = shownMs;
    const waiting = waitingMs ? new Date(waitingMs).toISOString() : undefined;
    if (!note || note.waiting !== waiting) await store.put(QUOTE_WATCH_KEY, JSON.stringify({ since, ...(waiting ? { waiting } : {}) }));

    const atLeast = !records.complete || limited.keys.length > 0;
    const counts = {
      watchedSince: since,
      lastRecordAt: lastRecordMs ? new Date(lastRecordMs).toISOString() : null,
      recorded: madeAt.length,
      lost: lostAt.length,
      unchecked,
      atLeast,
      complete: !atLeast && !unchecked && !lostAt.length && open.list_complete,
    };
    const recentlyLost = lostAt.filter((ms) => nowMs - ms <= GAP_MS).length;
    if (recentlyLost)
      return { status: "gap", detail: `${recentlyLost} ${recentlyLost === 1 ? "price" : "prices"} worked out in the last day ${recentlyLost === 1 ? "has" : "have"} no record.`, ...counts };
    if (waitingMs && nowMs - waitingMs > GAP_MS)
      return { status: "gap", detail: `The website showed a price on ${when(waitingMs)}, and nothing has been recorded since. Recording may have stopped.`, ...counts };
    if (waitingMs && (nowMs - waitingMs > UNCONFIRMED_MS || !madeAt.length))
      return { status: "unconfirmed", detail: `The website showed a price on ${when(waitingMs)} and no record has followed yet. It could be a saved quote opened again.`, ...counts };
    if (!madeAt.length) return { status: "no_activity", detail: "No website price since watching began, so nothing is proved yet.", ...counts };
    return { status: "ok", detail: `Last record ${when(lastRecordMs)}.`, ...counts };
  } catch (error) {
    logFailure("quote_monitoring_unreadable", error);
    return { status: "unknown", detail: "The quote records could not be read, so this is not known." };
  }
}
