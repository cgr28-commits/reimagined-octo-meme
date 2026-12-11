/**
 * Flight Tracking: keeps a dedicated Google Calendar ("My Airport Taxi NI – Flight Tracking")
 * in step with the flights of confirmed airport collections, so Flighty (Pro, calendar sync)
 * can import them into My Flights.
 *
 * How it stays safe:
 *  - Booking, payment and email code only ever calls markFlightTrackingDirty(), which is one
 *    small, fully caught KV write. The calendar work itself runs from the cron / dashboard, never
 *    inside a customer request, so a calendar or flight-data failure cannot touch a booking.
 *  - The calendar is derived from the confirmed bookings each time ("desired state"), so new,
 *    edited, cancelled and back-filled bookings all take the same path.
 *  - One calendar entry per flight (not per customer). Each entry remembers which bookings need it
 *    and is only removed when none do.
 *  - Calendar entries hold flight facts only: no names, phone numbers, addresses, booking
 *    references or payment details. Missing flight facts are never guessed — no entry is made.
 */
import {
  buildFlightCalendarEvent,
  flightDemandsForBooking,
  flightIdentity,
  flightWindow,
  FLIGHT_TRACKING_CALENDAR_NAME,
  trackedDetailsFromLookup,
  type FlightCalendarEvent,
  type FlightDemand,
  type FlightLegKind,
  type TrackedFlightDetails,
} from "../shared/flight-tracking";
import { lookupFlight, type FlightLookupResult } from "../shared/flight-lookup";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { londonYmd, addDaysYmd } from "../shared/upcoming-jobs";
import { getGoogleAccessToken, parseServiceAccountJson } from "./google-calendar";
import { dirtyKey } from "./flight-tracking-dirty";
import { getPaidBookingRecord, listPaidBookingsForTripRange } from "./paid-booking-store";

// ---------- types ----------

export type FlightTrackingEnv = {
  TRACKING_STORE?: KVNamespace;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  /** The job diary. Flight entries are NEVER written here; only used to pick who the new calendar is shared with. */
  GOOGLE_CALENDAR_ID?: string;
  /** Calendar id of "My Airport Taxi NI – Flight Tracking" (preferred: owner creates it and shares it with the service account). */
  FLIGHT_TRACKING_CALENDAR_ID?: string;
  /** Google account to share an automatically created calendar with (defaults to GOOGLE_CALENDAR_ID when that is an email). */
  FLIGHT_TRACKING_SHARE_WITH?: string;
  AERODATABOX_RAPIDAPI_KEY?: string;
};

export type EntryState = "pending" | "synced" | "error" | "lookup_failed";

export type FlightTrackingEntry = {
  identity: string;
  flightNumber: string;
  /** Scheduled arrival date at our airport (London local). */
  date: string;
  airportCode: string;
  airportName: string;
  /** "<paymentReference>:<leg>" for every confirmed booking leg that needs this flight. */
  refs: string[];
  details?: TrackedFlightDetails;
  state: EntryState;
  calendarId?: string;
  eventId?: string;
  /** Signature of the entry last written to the calendar. */
  signature?: string;
  calendarKey?: string;
  lastLookupAt?: string;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  errorCode?: string;
  error?: string;
  /** Set when a refresh could not confirm the flight any more; the last verified data is kept. */
  refreshWarning?: string;
  createdAt: string;
  updatedAt: string;
};

export type FlightTrackingLeg = {
  paymentReference: string;
  leg: FlightLegKind;
  /** Owner-facing booking reference (MAT-1234). Not shown in the calendar. */
  customerReference?: string;
  flightNumber: string;
  date: string;
  airportCode: string;
  /** "tracking" = attached to an entry; "too_early" = flight is further away than the look-ahead. */
  state: "tracking" | "too_early";
  identity: string;
  updatedAt: string;
};

export type FlightTrackingSettings = {
  enabled: boolean;
  /** Calendar created automatically (when no FLIGHT_TRACKING_CALENDAR_ID is configured). */
  calendarId?: string;
  enabledAt?: string;
  lastRunAt?: string;
  lastFullRunAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  updatedAt?: string;
};

export type CalendarEntryInput = Pick<FlightCalendarEvent, "summary" | "description" | "location" | "startUtc" | "endUtc" | "calendarKey">;

/** The calendar operations the sync needs (real Google implementation below; faked in tests). */
export type FlightCalendarApi = {
  /** Resolve the dedicated calendar (creating and sharing it the first time if needed). Throws a plain-English error. */
  calendarId(): Promise<string>;
  /** True when the dedicated calendar is already known. Never creates anything. */
  configured(): Promise<boolean>;
  findByKey(calendarId: string, key: string): Promise<string | null>;
  insert(calendarId: string, event: CalendarEntryInput): Promise<string>;
  /** "missing" when the entry was deleted from the calendar by hand. */
  patch(calendarId: string, eventId: string, event: CalendarEntryInput): Promise<"ok" | "missing">;
  remove(calendarId: string, eventId: string): Promise<void>;
};

export type FlightTrackingDeps = {
  store: KVNamespace;
  now: () => Date;
  calendar: FlightCalendarApi;
  lookup: (input: { flightNumber: string; tripDate: string; airportCode: string; airportName: string }) => Promise<FlightLookupResult>;
  loadBooking: (paymentReference: string) => Promise<PaidBookingRecord | null>;
  listUpcomingBookings: (fromYmd: string, toYmd: string) => Promise<PaidBookingRecord[]>;
};

export { markFlightTrackingDirty, bookingMentionsFlight } from "./flight-tracking-dirty";

// ---------- keys ----------

const SETTINGS_KEY = "flighttrack:settings";
const LOCK_KEY = "flighttrack:lock";
const entryKey = (identity: string) => `flighttrack:entry:${identity}`;
const legKey = (ref: string, leg: FlightLegKind) => `flighttrack:leg:${ref}:${leg}`;
const ENTRY_TTL = 60 * 60 * 24 * 90;
const LOCK_TTL = 240;
const MAX_LOOKUPS_PER_RUN = 20;
const MAX_DIRTY_PER_RUN = 25;
const HOUR = 3_600_000;
const TRANSIENT_LOOKUP_CODES = ["api_unavailable", "upstream_error", "rate_limited"];

const LEGS: FlightLegKind[] = ["outbound", "return"];

// ---------- settings ----------

export async function getFlightTrackingSettings(store: KVNamespace): Promise<FlightTrackingSettings> {
  const raw = await store.get<FlightTrackingSettings>(SETTINGS_KEY, "json");
  return { enabled: false, ...(raw && typeof raw === "object" ? raw : {}) };
}

async function saveSettings(store: KVNamespace, patch: Partial<FlightTrackingSettings>, now: Date): Promise<FlightTrackingSettings> {
  const next = { ...(await getFlightTrackingSettings(store)), ...patch, updatedAt: now.toISOString() };
  await store.put(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

// ---------- store helpers ----------

async function getEntry(store: KVNamespace, identity: string): Promise<FlightTrackingEntry | null> {
  const entry = await store.get<FlightTrackingEntry>(entryKey(identity), "json");
  return entry && typeof entry === "object" && entry.identity ? entry : null;
}

async function putEntry(deps: FlightTrackingDeps, entry: FlightTrackingEntry): Promise<void> {
  entry.updatedAt = deps.now().toISOString();
  await deps.store.put(entryKey(entry.identity), JSON.stringify(entry), { expirationTtl: ENTRY_TTL });
}

async function getLeg(store: KVNamespace, ref: string, leg: FlightLegKind): Promise<FlightTrackingLeg | null> {
  const record = await store.get<FlightTrackingLeg>(legKey(ref, leg), "json");
  return record && typeof record === "object" && record.identity ? record : null;
}

async function listKeys(store: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await store.list({ prefix, cursor, limit: 200 });
    names.push(...result.keys.map((k) => k.name));
    if (result.list_complete) break;
    cursor = result.cursor;
  }
  return names;
}

const refOf = (ref: string, leg: FlightLegKind) => `${ref}:${leg}`;

function errorText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : fallback;
  return message.replace(/\s+/g, " ").slice(0, 240) || fallback;
}

// ---------- run context (lookup budget, results, touched flights) ----------

export type RunSummary = {
  checkedBookings: number;
  created: number;
  updated: number;
  removed: number;
  lookups: number;
  failed: number;
  waiting: number;
  errors: string[];
};

type RunContext = {
  deps: FlightTrackingDeps;
  force: boolean;
  lookupsLeft: number;
  summary: RunSummary;
  touched: Set<string>;
  /** Flights newly created or newly attached to a booking in this run (always worth a fresh lookup). */
  fresh: Set<string>;
};

function newRun(deps: FlightTrackingDeps, force: boolean): RunContext {
  return {
    deps,
    force,
    lookupsLeft: MAX_LOOKUPS_PER_RUN,
    touched: new Set(),
    fresh: new Set(),
    summary: { checkedBookings: 0, created: 0, updated: 0, removed: 0, lookups: 0, failed: 0, waiting: 0, errors: [] },
  };
}

// ---------- booking -> legs -> entries ----------

async function detachLeg(run: RunContext, existing: FlightTrackingLeg): Promise<void> {
  const { store } = run.deps;
  await store.delete(legKey(existing.paymentReference, existing.leg));
  const entry = await getEntry(store, existing.identity);
  if (!entry) return;
  const token = refOf(existing.paymentReference, existing.leg);
  if (entry.refs.includes(token)) {
    entry.refs = entry.refs.filter((r) => r !== token);
    await putEntry(run.deps, entry);
  }
  run.touched.add(entry.identity);
}

/**
 * Bring one booking's legs in line with what the booking says now. Only attaches / detaches;
 * calendar writes happen afterwards in syncTouchedEntries.
 */
export async function reconcileBooking(run: RunContext, paymentReference: string, record: PaidBookingRecord | null): Promise<void> {
  const { deps } = run;
  const today = londonYmd(deps.now());
  const wanted = new Map<FlightLegKind, FlightDemand>();
  if (record) for (const demand of flightDemandsForBooking(record)) wanted.set(demand.leg, demand);
  run.summary.checkedBookings += 1;

  for (const leg of LEGS) {
    const demand = wanted.get(leg);
    const existing = await getLeg(deps.store, paymentReference, leg);

    if (!demand) {
      if (existing) await detachLeg(run, existing);
      continue;
    }

    const identity = flightIdentity(demand);
    if (existing && existing.identity !== identity) await detachLeg(run, existing);

    const window = flightWindow(demand.date, today);
    if (window === "past") {
      // Finished flights are left exactly as they are in the calendar.
      if (existing && existing.identity === identity) await detachPastLeg(run, existing);
      continue;
    }

    if (window === "too_early") {
      const waiting: FlightTrackingLeg = {
        paymentReference,
        leg,
        customerReference: record?.customerReference,
        flightNumber: demand.flightNumber,
        date: demand.date,
        airportCode: demand.airportCode,
        state: "too_early",
        identity,
        updatedAt: deps.now().toISOString(),
      };
      await deps.store.put(legKey(paymentReference, leg), JSON.stringify(waiting), { expirationTtl: ENTRY_TTL });
      run.summary.waiting += 1;
      continue;
    }

    let entry = await getEntry(deps.store, identity);
    const nowIso = deps.now().toISOString();
    if (!entry) {
      entry = {
        identity,
        flightNumber: demand.flightNumber,
        date: demand.date,
        airportCode: demand.airportCode,
        airportName: demand.airportName,
        refs: [],
        state: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }
    const token = refOf(paymentReference, leg);
    if (!entry.refs.includes(token)) {
      entry.refs.push(token);
      run.fresh.add(identity);
    }
    await putEntry(deps, entry);
    const attached: FlightTrackingLeg = {
      paymentReference,
      leg,
      customerReference: record?.customerReference,
      flightNumber: demand.flightNumber,
      date: demand.date,
      airportCode: demand.airportCode,
      state: "tracking",
      identity,
      updatedAt: nowIso,
    };
    await deps.store.put(legKey(paymentReference, leg), JSON.stringify(attached), { expirationTtl: ENTRY_TTL });
    run.touched.add(identity);
  }
}

/** A finished leg keeps its calendar entry (history); only our bookkeeping link is dropped. */
async function detachPastLeg(run: RunContext, existing: FlightTrackingLeg): Promise<void> {
  await run.deps.store.delete(legKey(existing.paymentReference, existing.leg));
}

// ---------- entries -> calendar ----------

async function lookupDetails(run: RunContext, entry: FlightTrackingEntry): Promise<"ok" | "failed" | "budget"> {
  if (run.lookupsLeft <= 0) return "budget";
  run.lookupsLeft -= 1;
  run.summary.lookups += 1;
  const nowIso = run.deps.now().toISOString();
  entry.lastLookupAt = nowIso;
  entry.lastAttemptAt = nowIso;
  const result = await run.deps
    .lookup({ flightNumber: entry.flightNumber, tripDate: entry.date, airportCode: entry.airportCode, airportName: entry.airportName })
    .catch((error): FlightLookupResult => ({ ok: false, error: errorText(error, "Flight lookup failed"), code: "upstream_error" }));
  if (!result.ok) {
    if (entry.details) {
      // Never drop verified data because a refresh failed; just flag it.
      entry.refreshWarning = result.error;
      return "ok";
    }
    entry.state = "lookup_failed";
    entry.errorCode = result.code;
    entry.error = result.error;
    return "failed";
  }
  const details = trackedDetailsFromLookup(entry.flightNumber, result.flight);
  if (!details) {
    if (entry.details) {
      entry.refreshWarning = "The flight data returned was incomplete, so the entry was left as it was.";
      return "ok";
    }
    entry.state = "lookup_failed";
    entry.errorCode = "incomplete";
    entry.error = "The flight was found but its airports or times were incomplete, so nothing was added.";
    return "failed";
  }
  entry.details = details;
  entry.refreshWarning = undefined;
  return "ok";
}

/** Create / update / remove the calendar entry for one flight. Never throws. */
export async function syncEntry(run: RunContext, identity: string): Promise<void> {
  const { deps } = run;
  const entry = await getEntry(deps.store, identity);
  if (!entry) return;
  const nowIso = deps.now().toISOString();
  try {
    // No booking needs this flight any more.
    if (entry.refs.length === 0) {
      if (entry.eventId && entry.calendarId) {
        await deps.calendar.remove(entry.calendarId, entry.eventId);
        run.summary.removed += 1;
      }
      await deps.store.delete(entryKey(identity));
      return;
    }

    const needsLookup = !entry.details || entry.state === "lookup_failed";
    if (needsLookup) {
      // A flight the provider could not find is asked about again every few hours, not every run.
      const sinceAttempt = entry.lastAttemptAt ? (deps.now().getTime() - Date.parse(entry.lastAttemptAt)) / HOUR : Number.POSITIVE_INFINITY;
      if (entry.state === "lookup_failed" && !TRANSIENT_LOOKUP_CODES.includes(entry.errorCode ?? "") && sinceAttempt < 6 && !run.force && !run.fresh.has(identity)) return;
      const outcome = await lookupDetails(run, entry);
      if (outcome === "budget") {
        entry.state = "pending";
        await putEntry(deps, entry);
        return;
      }
      if (outcome === "failed") {
        run.summary.failed += 1;
        await putEntry(deps, entry);
        return;
      }
    }

    const details = entry.details!;
    const built = buildFlightCalendarEvent(details);
    const calendarId = await deps.calendar.calendarId();
    if (entry.eventId && entry.signature === built.signature && entry.calendarId === calendarId) {
      entry.state = "synced";
      entry.error = undefined;
      entry.errorCode = undefined;
      await putEntry(deps, entry);
      return;
    }

    entry.lastAttemptAt = nowIso;
    let eventId = entry.calendarId === calendarId ? entry.eventId : undefined;
    let wasUpdate = false;
    if (eventId) {
      const result = await deps.calendar.patch(calendarId, eventId, built);
      if (result === "missing") eventId = undefined;
      else wasUpdate = true;
    }
    if (!eventId) {
      // Reuse an entry that already exists for this aircraft (for example if our records were lost).
      const found = await deps.calendar.findByKey(calendarId, built.calendarKey);
      if (found) {
        await deps.calendar.patch(calendarId, found, built);
        eventId = found;
      } else {
        eventId = await deps.calendar.insert(calendarId, built);
      }
    }
    if (wasUpdate) run.summary.updated += 1;
    else run.summary.created += 1;
    Object.assign(entry, {
      state: "synced" as const,
      calendarId,
      eventId,
      signature: built.signature,
      calendarKey: built.calendarKey,
      lastSuccessAt: nowIso,
      error: undefined,
      errorCode: undefined,
    });
    await putEntry(deps, entry);
  } catch (error) {
    run.summary.failed += 1;
    const message = errorText(error, "Calendar update failed");
    run.summary.errors.push(message);
    entry.state = "error";
    entry.error = message;
    entry.errorCode = "calendar";
    entry.lastAttemptAt = nowIso;
    await putEntry(deps, entry).catch(() => undefined);
  }
}

async function syncTouchedEntries(run: RunContext): Promise<void> {
  for (const identity of run.touched) await syncEntry(run, identity);
  run.touched.clear();
}

// ---------- scheduled / on-demand runs ----------

async function withLock<T>(store: KVNamespace, fn: () => Promise<T>): Promise<T | null> {
  if (await store.get(LOCK_KEY)) return null;
  // Write our own token, then read it back: if another run wrote after us, it owns the lock.
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await store.put(LOCK_KEY, token, { expirationTtl: LOCK_TTL });
  if ((await store.get(LOCK_KEY)) !== token) return null;
  try {
    return await fn();
  } finally {
    if ((await store.get(LOCK_KEY).catch(() => null)) === token) await store.delete(LOCK_KEY).catch(() => undefined);
  }
}

async function finishRun(deps: FlightTrackingDeps, run: RunContext, full: boolean): Promise<void> {
  const now = deps.now();
  const patch: Partial<FlightTrackingSettings> = { lastRunAt: now.toISOString() };
  if (full) patch.lastFullRunAt = now.toISOString();
  if (run.summary.created || run.summary.updated || run.summary.removed) patch.lastSuccessAt = now.toISOString();
  if (run.summary.errors.length) {
    patch.lastError = run.summary.errors[0];
    patch.lastErrorAt = now.toISOString();
  } else if (run.summary.failed === 0) {
    patch.lastError = undefined;
    patch.lastErrorAt = undefined;
  }
  await saveSettings(deps.store, patch, now);
}

/** Re-check the bookings flagged since the last run (every few minutes). */
export async function processDirtyBookings(deps: FlightTrackingDeps): Promise<RunSummary | null> {
  const settings = await getFlightTrackingSettings(deps.store);
  if (!settings.enabled) return null;
  return withLock(deps.store, async () => {
    const run = newRun(deps, false);
    const names = (await listKeys(deps.store, "flighttrack:dirty:")).slice(0, MAX_DIRTY_PER_RUN);
    if (names.length === 0) return run.summary;
    for (const name of names) {
      const ref = name.replace("flighttrack:dirty:", "");
      try {
        await reconcileBooking(run, ref, await deps.loadBooking(ref));
        await deps.store.delete(name);
      } catch (error) {
        run.summary.errors.push(errorText(error, "Booking check failed"));
      }
    }
    await syncTouchedEntries(run);
    await finishRun(deps, run, false);
    return run.summary;
  });
}

function hoursUntil(iso: string | undefined, now: Date): number {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : (t - now.getTime()) / HOUR;
}

/**
 * Full check: every confirmed upcoming booking (back-fills existing ones), anything we hold for
 * a booking that has since been cancelled or deleted, retries of failed entries, and a refresh
 * of flight times for flights that are close. `force` (dashboard Retry) retries everything now.
 */
export async function runFullReconcile(deps: FlightTrackingDeps, options: { force?: boolean; ignoreEnabled?: boolean } = {}): Promise<RunSummary | null> {
  const settings = await getFlightTrackingSettings(deps.store);
  if (!settings.enabled && !options.ignoreEnabled) return null;
  return withLock(deps.store, async () => {
    const run = newRun(deps, Boolean(options.force));
    const now = deps.now();
    const today = londonYmd(now);
    const from = addDaysYmd(today, -1);
    const to = addDaysYmd(today, 60);
    const seen = new Set<string>();
    try {
      for (const record of await deps.listUpcomingBookings(from, to)) {
        if (!record.paymentReference || seen.has(record.paymentReference)) continue;
        seen.add(record.paymentReference);
        await reconcileBooking(run, record.paymentReference, record);
      }
    } catch (error) {
      run.summary.errors.push(errorText(error, "Could not list bookings"));
    }

    // Anything we track for a booking that was not in that list (cancelled, refunded, moved, deleted).
    for (const name of await listKeys(deps.store, "flighttrack:leg:")) {
      const ref = name.slice("flighttrack:leg:".length).replace(/:(outbound|return)$/, "");
      if (seen.has(ref)) continue;
      seen.add(ref);
      try {
        await reconcileBooking(run, ref, await deps.loadBooking(ref));
      } catch (error) {
        run.summary.errors.push(errorText(error, "Booking check failed"));
      }
    }

    // Finish pending entries, retry failures, and refresh flight times that may have changed.
    for (const name of await listKeys(deps.store, "flighttrack:entry:")) {
      const entry = await deps.store.get<FlightTrackingEntry>(name, "json");
      if (!entry?.identity) continue;
      if (entry.refs.length === 0) {
        run.touched.add(entry.identity);
        continue;
      }
      if (flightWindow(entry.date, today) === "past") continue;
      if (entry.state === "pending" || entry.state === "error" || entry.state === "lookup_failed") {
        run.touched.add(entry.identity);
      } else if (entry.details) {
        const toDeparture = hoursUntil(entry.details.departureScheduledUtc, now);
        const sinceLookup = entry.lastLookupAt ? (now.getTime() - Date.parse(entry.lastLookupAt)) / HOUR : Number.POSITIVE_INFINITY;
        const dueEvery = toDeparture <= 72 ? 6 : 24;
        if (toDeparture > -2 && (options.force || sinceLookup >= dueEvery)) {
          if (await refreshEntry(run, entry)) run.touched.add(entry.identity);
        }
      }
    }

    await syncTouchedEntries(run);
    await finishRun(deps, run, true);
    return run.summary;
  });
}

/** Re-ask the flight data provider; true when the entry should be re-synced. */
async function refreshEntry(run: RunContext, entry: FlightTrackingEntry): Promise<boolean> {
  const before = JSON.stringify(entry.details);
  const outcome = await lookupDetails(run, entry);
  await putEntry(run.deps, entry);
  if (outcome !== "ok") return false;
  return JSON.stringify(entry.details) !== before;
}

/** Turn the integration on or off. Turning it on queues the back-fill immediately. */
export async function setFlightTrackingEnabled(deps: FlightTrackingDeps, enabled: boolean): Promise<FlightTrackingSettings> {
  const now = deps.now();
  return saveSettings(deps.store, enabled ? { enabled: true, enabledAt: now.toISOString() } : { enabled: false }, now);
}

// ---------- dashboard view ----------

export type FlightTrackingRow = {
  identity: string;
  flightNumber: string;
  arrivalAirportCode: string;
  arrivalAirportName: string;
  departureIata: string | null;
  /** Scheduled arrival, ISO UTC, and the local label when known. */
  scheduledArrivalUtc: string | null;
  scheduledArrivalLocal: string | null;
  date: string;
  bookings: number;
  status: "synced" | "pending" | "error" | "lookup_failed" | "waiting";
  statusLabel: string;
  lastSuccessAt: string | null;
  error: string | null;
  warning: string | null;
};

export type FlightTrackingView = {
  enabled: boolean;
  calendarName: string;
  calendarReady: boolean;
  calendarProblem: string | null;
  lastSuccessAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  counts: { synced: number; needsAttention: number; waiting: number };
  rows: FlightTrackingRow[];
};

const STATUS_LABEL: Record<FlightTrackingRow["status"], string> = {
  synced: "In calendar",
  pending: "Waiting to sync",
  error: "Calendar error",
  lookup_failed: "No flight data",
  waiting: "Too early to add",
};

export async function flightTrackingView(deps: FlightTrackingDeps): Promise<FlightTrackingView> {
  const settings = await getFlightTrackingSettings(deps.store);
  const rows: FlightTrackingRow[] = [];
  const today = londonYmd(deps.now());
  for (const name of await listKeys(deps.store, "flighttrack:entry:")) {
    const entry = await deps.store.get<FlightTrackingEntry>(name, "json");
    if (!entry?.identity || entry.refs.length === 0 || flightWindow(entry.date, today) === "past") continue;
    rows.push({
      identity: entry.identity,
      flightNumber: entry.flightNumber,
      arrivalAirportCode: entry.airportCode,
      arrivalAirportName: entry.details?.arrivalAirportName ?? entry.airportName,
      departureIata: entry.details?.departureIata ?? null,
      scheduledArrivalUtc: entry.details?.arrivalScheduledUtc ?? null,
      scheduledArrivalLocal: entry.details?.arrivalScheduledLocal ?? null,
      date: entry.date,
      bookings: entry.refs.length,
      status: entry.state,
      statusLabel: STATUS_LABEL[entry.state],
      lastSuccessAt: entry.lastSuccessAt ?? null,
      error: entry.error ?? null,
      warning: entry.refreshWarning ?? null,
    });
  }
  const seenWaiting = new Set<string>();
  for (const name of await listKeys(deps.store, "flighttrack:leg:")) {
    const leg = await deps.store.get<FlightTrackingLeg>(name, "json");
    if (!leg || leg.state !== "too_early" || seenWaiting.has(leg.identity)) continue;
    seenWaiting.add(leg.identity);
    const airport = flightAirportName(leg.airportCode);
    rows.push({
      identity: leg.identity,
      flightNumber: leg.flightNumber,
      arrivalAirportCode: leg.airportCode,
      arrivalAirportName: airport,
      departureIata: null,
      scheduledArrivalUtc: null,
      scheduledArrivalLocal: null,
      date: leg.date,
      bookings: 1,
      status: "waiting",
      statusLabel: STATUS_LABEL.waiting,
      lastSuccessAt: null,
      error: null,
      warning: null,
    });
  }
  rows.sort((a, b) => (a.scheduledArrivalUtc ?? `${a.date}T12:00:00Z`).localeCompare(b.scheduledArrivalUtc ?? `${b.date}T12:00:00Z`));

  const calendarReady = await deps.calendar.configured().catch(() => false);
  const calendarProblem = calendarReady
    ? null
    : "No Flight Tracking calendar yet. It is created the first time Flight Tracking runs, or set FLIGHT_TRACKING_CALENDAR_ID to use one you made.";

  return {
    enabled: settings.enabled,
    calendarName: FLIGHT_TRACKING_CALENDAR_NAME,
    calendarReady,
    calendarProblem,
    lastSuccessAt: settings.lastSuccessAt ?? null,
    lastRunAt: settings.lastRunAt ?? null,
    lastError: settings.lastError ?? null,
    lastErrorAt: settings.lastErrorAt ?? null,
    counts: {
      synced: rows.filter((r) => r.status === "synced").length,
      needsAttention: rows.filter((r) => ["error", "lookup_failed", "pending"].includes(r.status)).length,
      waiting: rows.filter((r) => r.status === "waiting").length,
    },
    rows: rows.slice(0, 120),
  };
}

function flightAirportName(code: string): string {
  return (
    { DUB: "Dublin Airport", BHD: "George Best Belfast City Airport", BFS: "Belfast International Airport", LDY: "City of Derry Airport" } as Record<string, string>
  )[code] ?? code;
}

// ---------- real dependencies (Google Calendar REST, existing flight lookup) ----------

const CAL = "https://www.googleapis.com/calendar/v3";

function entryBody(event: CalendarEntryInput) {
  return {
    summary: event.summary,
    description: event.description,
    location: event.location,
    start: { dateTime: event.startUtc, timeZone: "UTC" },
    end: { dateTime: event.endUtc, timeZone: "UTC" },
    transparency: "transparent",
    reminders: { useDefault: false, overrides: [] },
    // Hidden from the calendar UI and from Flighty; lets us find this aircraft's entry again.
    extendedProperties: { private: { matniFlightKey: event.calendarKey } },
  };
}

export function createGoogleFlightCalendarApi(
  env: FlightTrackingEnv,
  store: KVNamespace | undefined,
  fetchImpl: typeof fetch = fetch,
  getToken?: () => Promise<string>,
): FlightCalendarApi {
  let token: string | null = null;
  let resolved: string | null = null;

  const authed = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!token) {
      if (getToken) token = await getToken();
      else {
        if (!env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim()) throw new Error("Google Calendar credentials are not configured.");
        token = await getGoogleAccessToken(parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON));
      }
    }
    return fetchImpl(`${CAL}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  };
  const fail = async (what: string, response: Response): Promise<never> => {
    const detail = (await response.text().catch(() => "")).slice(0, 160);
    throw new Error(`${what} failed (${response.status}) ${detail}`.trim());
  };

  async function resolveCalendarId(): Promise<string> {
    if (resolved) return resolved;
    const configured = env.FLIGHT_TRACKING_CALENDAR_ID?.trim();
    if (configured) return (resolved = configured);
    const saved = store ? (await getFlightTrackingSettings(store)).calendarId : undefined;
    if (saved) return (resolved = saved);

    // Look for the calendar by name, then create it and share it with the owner.
    const list = await authed("/users/me/calendarList?minAccessRole=writer&maxResults=250");
    if (!list.ok) await fail("Finding the Flight Tracking calendar", list);
    const items = ((await list.json()) as { items?: Array<{ id?: string; summary?: string }> }).items ?? [];
    const existing = items.find((item) => item.summary === FLIGHT_TRACKING_CALENDAR_NAME && item.id);
    let id = existing?.id;
    if (!id) {
      const created = await authed("/calendars", {
        method: "POST",
        body: JSON.stringify({ summary: FLIGHT_TRACKING_CALENDAR_NAME, timeZone: "Europe/London" }),
      });
      if (!created.ok) await fail("Creating the Flight Tracking calendar", created);
      id = ((await created.json()) as { id?: string }).id;
      if (!id) throw new Error("Google did not return the new calendar id.");
      const shareWith = env.FLIGHT_TRACKING_SHARE_WITH?.trim() || (env.GOOGLE_CALENDAR_ID?.includes("@") ? env.GOOGLE_CALENDAR_ID.trim() : "");
      if (shareWith) {
        const shared = await authed(`/calendars/${encodeURIComponent(id)}/acl?sendNotifications=true`, {
          method: "POST",
          body: JSON.stringify({ role: "writer", scope: { type: "user", value: shareWith } }),
        });
        if (!shared.ok) await fail("Sharing the Flight Tracking calendar", shared);
      }
    }
    if (store) await saveSettings(store, { calendarId: id }, new Date());
    return (resolved = id);
  }

  return {
    calendarId: resolveCalendarId,
    async configured() {
      if (env.FLIGHT_TRACKING_CALENDAR_ID?.trim()) return true;
      return Boolean(store && (await getFlightTrackingSettings(store)).calendarId);
    },
    async findByKey(calendarId, key) {
      const params = new URLSearchParams({ privateExtendedProperty: `matniFlightKey=${key}`, maxResults: "5", singleEvents: "true" });
      const response = await authed(`/calendars/${encodeURIComponent(calendarId)}/events?${params}`);
      if (!response.ok) await fail("Looking for an existing flight entry", response);
      const items = ((await response.json()) as { items?: Array<{ id?: string; status?: string }> }).items ?? [];
      return items.find((item) => item.id && item.status !== "cancelled")?.id ?? null;
    },
    async insert(calendarId, event) {
      const response = await authed(`/calendars/${encodeURIComponent(calendarId)}/events`, { method: "POST", body: JSON.stringify(entryBody(event)) });
      if (!response.ok) await fail("Adding the flight to the calendar", response);
      const id = ((await response.json()) as { id?: string }).id;
      if (!id) throw new Error("Google did not return the new event id.");
      return id;
    },
    async patch(calendarId, eventId, event) {
      const response = await authed(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...entryBody(event), status: "confirmed" }),
      });
      if (response.status === 404 || response.status === 410) return "missing";
      if (!response.ok) await fail("Updating the flight in the calendar", response);
      return "ok";
    },
    async remove(calendarId, eventId) {
      const response = await authed(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404 && response.status !== 410) await fail("Removing the flight from the calendar", response);
    },
  };
}

/** Real dependencies for the worker. Returns null when storage is not available. */
export function flightTrackingDepsFromEnv(env: FlightTrackingEnv): FlightTrackingDeps | null {
  const store = env.TRACKING_STORE;
  if (!store) return null;
  return {
    store,
    now: () => new Date(),
    calendar: createGoogleFlightCalendarApi(env, store),
    lookup: (input) =>
      lookupFlight(env.AERODATABOX_RAPIDAPI_KEY, { ...input, direction: "from-airport" }),
    loadBooking: (ref) => getPaidBookingRecord(store, ref),
    listUpcomingBookings: (from, to) => listPaidBookingsForTripRange(store, from, to, { limit: 400 }),
  };
}

/** Cron entry point. Never throws. */
export async function runFlightTrackingCron(env: FlightTrackingEnv, full: boolean): Promise<void> {
  try {
    const deps = flightTrackingDepsFromEnv(env);
    if (!deps) return;
    const summary = full ? await runFullReconcile(deps) : await processDirtyBookings(deps);
    if (summary && (summary.created || summary.updated || summary.removed || summary.failed || summary.errors.length)) {
      console.log("Flight tracking", full ? "full" : "dirty", JSON.stringify({ ...summary, errors: summary.errors.slice(0, 3) }));
    }
  } catch (error) {
    console.error("Flight tracking run failed", error instanceof Error ? error.message : "");
  }
}
