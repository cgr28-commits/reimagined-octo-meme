/**
 * Smart Journey (Stage 1b): owner-only routes and separate storage.
 *
 *   /owner/smart-journey/settings       GET, POST          persistent configurable settings
 *   /owner/smart-journey/journeys       GET, POST, PUT, DELETE   manual journeys
 *   /owner/smart-journey/choices        GET, POST, DELETE  vehicle movement overrides
 *   /owner/smart-journey/diary          GET                the diary chain for a date range
 *   /owner/smart-journey/check          POST               check an enquiry (read-only)
 *   /owner/smart-journey/opportunities  GET, POST, PATCH   saved and archived opportunities
 *   /owner/smart-journey/route          GET                a road-route sketch (points only)
 *
 * Smart Journey is OFF until the owner switches it on (settings "activated"). While off, the
 * dashboard shows only the switch; the routes still answer the owner (owner key) so the switch
 * itself and isolated tests work.
 *
 * Every route needs the owner key. Storage uses only keys under "smart-journey:" (never a
 * booking, quote, payment or availability key). Bookings, short-notice requests, driver
 * assignments and Availability are READ only, to build the owner's diary.
 *
 * Nothing here changes a price, quote, booking, payment, message, customer availability, SEO or
 * tracking, and nothing here is reachable by customers.
 */

import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { OPERATING_BASE } from "./operating-base";
import { listPaidBookingsForTripRange } from "./paid-booking-store";
import { listTrackingJobsForDateRange } from "./tracking-store";
import { listOpenShortNoticeBookings } from "./short-notice-store";
import { getSmartOpsState } from "./smart-ops-store";
import { getBookingSettings } from "./booking-settings-store";
import { occupiedJobsFromPaidBooking, type SmartOccupiedJob } from "../shared/smart-conflict";
import { isOwnerOperationalTestBooking } from "../shared/upcoming-jobs";
import { PRIMARY_DRIVER_LABEL } from "../shared/paid-booking-record";
import { expandSmartAvailabilityIntervals } from "../shared/smart-availability";
import {
  createOsrmRouteProvider,
  DEFAULT_SMART_JOURNEY_SETTINGS,
  normalizeSmartJourneySettings,
  type SjRouteProvider,
  type SmartJourneySettings,
} from "../shared/smart-journey-core";
import { buildSmartJourneyDiary, type SjAssignment, type SjCommitment, type SjDiary } from "../shared/smart-journey-diary";
import { matchSmartJourneyEnquiry, type SjBlockedPeriod } from "../shared/smart-journey-match";
import {
  addDays,
  archivePastOpportunities,
  assessmentOf,
  enquiryOf,
  expandManualJourneys,
  normalizeEnquiry,
  normalizeManualJourney,
  normalizeMovementChoice,
  reassessOpportunity,
  SJ_MAX_MANUAL_JOURNEYS,
  SJ_MAX_OPPORTUNITIES,
  type SjManualJourney,
  type SjSavedOpportunity,
  type SjStoredChoice,
} from "../shared/smart-journey-records";

export type SmartJourneyEnv = DriverAuthEnv & { TRACKING_STORE: KVNamespace };
export type SmartJourneyDeps = { now?: () => Date; routes?: SjRouteProvider; newId?: () => string; fetchImpl?: typeof fetch };
type Result = { status: number; body: unknown };

export const SMART_JOURNEY_PREFIX = "smart-journey:";
export const SJ_SETTINGS_KEY = "smart-journey:settings:v1";
export const SJ_JOURNEYS_KEY = "smart-journey:journeys:v1";
export const SJ_CHOICES_KEY = "smart-journey:choices:v1";
export const SJ_OPPORTUNITIES_KEY = "smart-journey:opportunities:v1";
const MAX_RANGE_DAYS = 31;

/** Shown with settings and diaries: the airport figures are planning assumptions only. */
export const AIRPORT_ASSUMPTION_NOTE =
  "Airport collection times are planning assumptions (landing + the configured 'ready' and 'latest' minutes), not a guarantee that a passenger will be ready within that time.";
export const AVAILABILITY_WARNING =
  "Smart Journey never changes customer availability. If this commitment means you cannot take bookings at that time, block it in Availability as well.";

export function isOwnerSmartJourneyPath(pathname: string): boolean {
  return /^\/(api\/)?owner\/smart-journey\/(settings|journeys|choices|diary|check|opportunities|route)$/.test(pathname);
}

type Doc<T> = { version: number; items: T };

async function readDoc<T>(store: KVNamespace, key: string, empty: T): Promise<Doc<T>> {
  const raw = (await store.get(key, "json")) as Doc<T> | null;
  return raw && typeof raw === "object" && "items" in raw ? raw : { version: 0, items: empty };
}

/** Owner-only, single writer. `ifVersion` (when the dashboard sends it) refuses a stale save. */
async function writeDoc<T>(store: KVNamespace, key: string, doc: Doc<T>, ifVersion: unknown): Promise<Doc<T> | null> {
  if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== doc.version) return null;
  const next = { version: doc.version + 1, items: doc.items };
  await store.put(key, JSON.stringify(next));
  return next;
}

export async function loadSmartJourneySettings(store: KVNamespace): Promise<SmartJourneySettings> {
  const raw = await store.get(SJ_SETTINGS_KEY, "json");
  return raw ? normalizeSmartJourneySettings((raw as { settings?: unknown }).settings ?? raw) : { ...DEFAULT_SMART_JOURNEY_SETTINGS };
}

/** Owner switch: off until the owner turns Smart Journey on in the dashboard. */
export async function smartJourneyActivated(store: KVNamespace): Promise<boolean> {
  const raw = (await store.get(SJ_SETTINGS_KEY, "json")) as { activated?: unknown } | null;
  return raw?.activated === true;
}

/** Road shape for a sketch: up to ~120 points from the public routing service, or a straight line marked as such. */
async function routeSketch(from: { lat: number; lng: number }, to: { lat: number; lng: number }, fetchImpl: typeof fetch) {
  const key = (p: { lat: number; lng: number }) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;
  for (const base of ["https://router.project-osrm.org/route/v1/driving", "https://routing.openstreetmap.de/routed-car/route/v1/driving"]) {
    try {
      const r = await fetchImpl(`${base}/${key(from)};${key(to)}?overview=simplified&geometries=geojson`, {
        headers: { Accept: "application/json", "User-Agent": "MyAirportTaxiNI/1.0 (+https://www.myairporttaxini.co.uk/contact/)", Referer: "https://www.myairporttaxini.co.uk/" },
      });
      if (!r.ok) continue;
      const data = (await r.json()) as { code?: string; routes?: Array<{ geometry?: { coordinates?: number[][] } }> };
      const coords = data.routes?.[0]?.geometry?.coordinates;
      if (data.code === "Ok" && Array.isArray(coords) && coords.length >= 2) {
        const step = Math.max(1, Math.ceil(coords.length / 120));
        const points = coords.filter((_, i) => i % step === 0 || i === coords.length - 1).map(([lng, lat]) => [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5]);
        return { points, source: "road" as const };
      }
    } catch {
      // next service
    }
  }
  return { points: [[from.lat, from.lng], [to.lat, to.lng]], source: "straight_line_estimate" as const };
}

function londonToday(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
}

// ── Reading the existing diary (read-only) ─────────────────────────────────────────────────

function assignmentFor(job: { assignmentStatus?: string; assignedDriverName?: string } | undefined): SjAssignment {
  const status = job?.assignmentStatus ?? "unassigned";
  const name = job?.assignedDriverName?.trim() || null;
  const isOwner = !name || name.toLowerCase() === PRIMARY_DRIVER_LABEL.toLowerCase();
  if (status === "accepted" && !isOwner) return { status: "other", driverName: name };
  if (status === "pending" && !isOwner) return { status: "pending_other", driverName: name };
  return { status: "owner" };
}

function fromOccupied(job: SmartOccupiedJob, status: SjCommitment["status"], assignment: SjAssignment, label: string): SjCommitment {
  const airportCode = (job.airportCode ?? null) as NonNullable<SjCommitment["airport"]>["code"] | null;
  return {
    id: job.id,
    kind: "website_booking",
    label,
    date: job.tripDate,
    time: job.tripTime,
    from: { label: job.pickupLabel, point: job.pickup ?? null, airportCode: job.isFromAirport ? airportCode : null },
    to: { label: job.dropoffLabel, point: job.dropoff ?? null, airportCode: job.isFromAirport ? null : airportCode },
    drivingMinutes: job.durationMinutes || null,
    airport: airportCode ? { code: airportCode, role: job.isFromAirport ? "collection" : "dropoff" } : null,
    status,
    assignment,
  };
}

/** Website bookings (paid = confirmed) and open short-notice requests (unconfirmed), with assignments. */
async function websiteCommitments(store: KVNamespace, fromYmd: string, toYmd: string): Promise<SjCommitment[]> {
  const [bookings, jobs, requests] = await Promise.all([
    listPaidBookingsForTripRange(store, fromYmd, toYmd, { limit: 400 }),
    listTrackingJobsForDateRange(store, fromYmd, toYmd),
    listOpenShortNoticeBookings(store).catch(() => []),
  ]);
  const assignments = new Map<string, { assignmentStatus?: string; assignedDriverName?: string }>();
  for (const j of jobs) {
    const ref = j.paymentReference?.trim();
    if (!ref) continue;
    assignments.set(j.journeyLeg === "return" ? `${ref}:return` : ref, j);
  }
  const out: SjCommitment[] = [];
  for (const b of bookings) {
    if (isOwnerOperationalTestBooking(b)) continue;
    for (const job of occupiedJobsFromPaidBooking(b)) {
      out.push(fromOccupied(job, "confirmed", assignmentFor(assignments.get(job.id)), `Website booking ${b.customerReference ?? b.paymentReference}${job.leg === "return" ? " (return)" : ""}`));
    }
  }
  for (const r of requests) {
    for (const job of occupiedJobsFromPaidBooking({ ...r.booking, paymentReference: `request:${r.reference}` })) {
      if (job.tripDate < fromYmd || job.tripDate > toYmd) continue;
      out.push(fromOccupied(job, "tentative", { status: "owner" }, `Request ${r.reference} (awaiting approval or payment)`));
    }
  }
  return out;
}

async function blockedPeriods(store: KVNamespace, fromYmd: string, toYmd: string): Promise<SjBlockedPeriod[]> {
  try {
    const [state, booking] = await Promise.all([getSmartOpsState(store), getBookingSettings(store)]);
    return expandSmartAvailabilityIntervals({ rules: state.rules, exceptions: state.exceptions, legacyPeriods: booking.unavailablePeriods, fromYmd, toYmd }).map(
      (i) => ({ startMs: i.startMs, endMs: i.endMs, label: "blocked in Availability" }),
    );
  } catch {
    return [];
  }
}

function routesFor(deps: SmartJourneyDeps): SjRouteProvider {
  return (
    deps.routes ??
    createOsrmRouteProvider({
      headers: { "User-Agent": "MyAirportTaxiNI/1.0 (+https://www.myairporttaxini.co.uk/contact/)", Referer: "https://www.myairporttaxini.co.uk/" },
    })
  );
}

/** The owner's diary for a date range: website bookings + requests + manual journeys + choices. */
export async function buildOwnerDiary(
  env: SmartJourneyEnv,
  fromYmd: string,
  toYmd: string,
  deps: SmartJourneyDeps = {},
): Promise<{ diary: SjDiary; blocked: SjBlockedPeriod[]; settings: SmartJourneySettings; routes: SjRouteProvider }> {
  const store = env.TRACKING_STORE;
  // One day either side so drives across midnight and the next morning's first job are known.
  const loadFrom = addDays(fromYmd, -1);
  const loadTo = addDays(toYmd, 1);
  const [settings, website, journeys, choices, blocked] = await Promise.all([
    loadSmartJourneySettings(store),
    websiteCommitments(store, loadFrom, loadTo),
    readDoc<SjManualJourney[]>(store, SJ_JOURNEYS_KEY, []),
    readDoc<Record<string, SjStoredChoice>>(store, SJ_CHOICES_KEY, {}),
    blockedPeriods(store, loadFrom, loadTo),
  ]);
  const routes = routesFor(deps);
  const commitments = [...website, ...expandManualJourneys(journeys.items, loadFrom, loadTo)];
  const diary = await buildSmartJourneyDiary({ commitments, base: { ...OPERATING_BASE }, settings, routes, choices: choices.items });
  return { diary, blocked, settings, routes };
}

function validRange(from: string, to: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return "Give from and to dates (YYYY-MM-DD).";
  const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
  if (days < 0) return "To cannot be earlier than From.";
  if (days > MAX_RANGE_DAYS) return `Up to ${MAX_RANGE_DAYS} days at a time.`;
  return null;
}

// ── Routes ─────────────────────────────────────────────────────────────────────────────────

export async function handleOwnerSmartJourney(request: Request, env: SmartJourneyEnv, deps: SmartJourneyDeps = {}): Promise<Result> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/(api\/)?owner\/smart-journey\//, "");
  const store = env.TRACKING_STORE;
  const now = (deps.now ?? (() => new Date()))();
  const newId = deps.newId ?? (() => crypto.randomUUID().replace(/-/g, "").slice(0, 16));
  let body: Record<string, unknown> = {};
  if (request.method === "POST" || request.method === "PUT" || request.method === "PATCH") {
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return { status: 400, body: { error: "Invalid JSON" } };
    }
  }

  // Settings
  if (route === "settings") {
    if (request.method === "GET") {
      return {
        status: 200,
        body: { activated: await smartJourneyActivated(store), settings: await loadSmartJourneySettings(store), defaults: DEFAULT_SMART_JOURNEY_SETTINGS, airportAssumption: AIRPORT_ASSUMPTION_NOTE },
      };
    }
    if (request.method === "POST") {
      const current = await loadSmartJourneySettings(store);
      const activated = typeof body.activated === "boolean" ? body.activated : await smartJourneyActivated(store);
      const settings = body.settings && typeof body.settings === "object" ? normalizeSmartJourneySettings({ ...current, ...(body.settings as object) }) : current;
      await store.put(SJ_SETTINGS_KEY, JSON.stringify({ settings, activated, updatedAt: now.toISOString() }));
      return { status: 200, body: { activated, settings, airportAssumption: AIRPORT_ASSUMPTION_NOTE } };
    }
  }

  // Manual journeys
  if (route === "journeys") {
    const doc = await readDoc<SjManualJourney[]>(store, SJ_JOURNEYS_KEY, []);
    if (request.method === "GET") return { status: 200, body: { version: doc.version, journeys: doc.items } };
    if (request.method === "POST" || request.method === "PUT") {
      const existing = request.method === "PUT" ? doc.items.find((j) => j.id === String(body.id ?? "")) ?? null : null;
      if (request.method === "PUT" && !existing) return { status: 404, body: { error: "That journey no longer exists." } };
      if (request.method === "POST" && doc.items.length >= SJ_MAX_MANUAL_JOURNEYS) return { status: 409, body: { error: `Up to ${SJ_MAX_MANUAL_JOURNEYS} manual journeys.` } };
      const result = normalizeManualJourney(body.journey ?? body, { now, id: newId(), existing });
      if (!result.ok) return { status: 422, body: { errors: result.errors } };
      doc.items = existing ? doc.items.map((j) => (j.id === existing.id ? result.journey : j)) : [...doc.items, result.journey];
      const saved = await writeDoc(store, SJ_JOURNEYS_KEY, doc, body.ifVersion);
      if (!saved) return { status: 409, body: { error: "The diary changed since you opened it. Reload and try again." } };
      const warning = result.journey.kind === "planned_empty" ? undefined : AVAILABILITY_WARNING;
      return { status: request.method === "POST" ? 201 : 200, body: { version: saved.version, journey: result.journey, ...(warning ? { availabilityWarning: warning } : {}) } };
    }
    if (request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (!doc.items.some((j) => j.id === id)) return { status: 404, body: { error: "That journey no longer exists." } };
      doc.items = doc.items.filter((j) => j.id !== id);
      const saved = await writeDoc(store, SJ_JOURNEYS_KEY, doc, url.searchParams.get("ifVersion") ?? undefined);
      if (!saved) return { status: 409, body: { error: "The diary changed since you opened it. Reload and try again." } };
      return { status: 200, body: { version: saved.version, deleted: id } };
    }
  }

  // Movement overrides
  if (route === "choices") {
    const doc = await readDoc<Record<string, SjStoredChoice>>(store, SJ_CHOICES_KEY, {});
    if (request.method === "GET") return { status: 200, body: { version: doc.version, choices: doc.items } };
    if (request.method === "POST") {
      const result = normalizeMovementChoice(body, now);
      if (!result.ok) return { status: 422, body: { errors: result.errors } };
      doc.items = { ...doc.items, [result.key]: result.choice };
      const saved = await writeDoc(store, SJ_CHOICES_KEY, doc, body.ifVersion);
      if (!saved) return { status: 409, body: { error: "The diary changed since you opened it. Reload and try again." } };
      return { status: 200, body: { version: saved.version, key: result.key, choice: result.choice } };
    }
    if (request.method === "DELETE") {
      const key = url.searchParams.get("key") ?? "";
      if (!(key in doc.items)) return { status: 404, body: { error: "No choice is set for that gap." } };
      const { [key]: _removed, ...rest } = doc.items;
      void _removed;
      doc.items = rest;
      const saved = await writeDoc(store, SJ_CHOICES_KEY, doc, undefined);
      return { status: 200, body: { version: saved!.version, cleared: key } };
    }
  }

  // Diary
  if (route === "diary" && request.method === "GET") {
    const from = url.searchParams.get("from") ?? londonToday(now);
    const to = url.searchParams.get("to") ?? from;
    const bad = validRange(from, to);
    if (bad) return { status: 400, body: { error: bad } };
    const { diary, blocked, settings } = await buildOwnerDiary(env, from, to, deps);
    const inRange = (day: string) => day >= from && day <= to;
    return {
      status: 200,
      body: {
        from,
        to,
        base: diary.base,
        settings,
        airportAssumption: AIRPORT_ASSUMPTION_NOTE,
        labels: "All times are planned and all miles are road-route estimates (or straight-line estimates where marked); none are verified actual figures.",
        segments: diary.segments.filter((s) => inRange(s.type === "empty" ? s.movement.day : s.day)),
        days: diary.days.filter((d) => inRange(d.day)),
        otherDrivers: diary.otherDrivers.filter((c) => inRange(c.date)),
        skipped: diary.skipped,
        blocked: blocked.filter((b) => b.endMs >= Date.parse(`${from}T00:00:00Z`) - 86_400_000),
      },
    };
  }

  // Check an enquiry (read-only)
  if (route === "check" && request.method === "POST") {
    const parsed = normalizeEnquiry(body.enquiry ?? body);
    if (!parsed.ok) return { status: 422, body: { errors: parsed.errors } };
    const { diary, blocked, settings, routes } = await buildOwnerDiary(env, parsed.enquiry.date, parsed.enquiry.date, deps);
    const result = await matchSmartJourneyEnquiry({ diary, enquiry: enquiryOf(parsed.enquiry, parsed.label), settings, routes, blocked });
    return { status: 200, body: { result, airportAssumption: AIRPORT_ASSUMPTION_NOTE } };
  }

  // Saved and archived opportunities
  if (route === "opportunities") {
    const doc = await readDoc<SjSavedOpportunity[]>(store, SJ_OPPORTUNITIES_KEY, []);
    if (request.method === "GET") {
      // Archive (never delete) the ones whose date has passed.
      if (archivePastOpportunities(doc.items, londonToday(now), now) > 0) await writeDoc(store, SJ_OPPORTUNITIES_KEY, doc, undefined);
      const includeArchived = url.searchParams.get("include") === "archived";
      const shown = doc.items.filter((o) => includeArchived || o.status === "saved");
      // Re-check every saved one against the diary as it is now.
      const diaries = new Map<string, Awaited<ReturnType<typeof buildOwnerDiary>>>();
      const out = [];
      for (const o of shown) {
        if (o.status === "archived") {
          out.push({ ...o, state: "archived", changes: [], current: null });
          continue;
        }
        let built = diaries.get(o.enquiry.date);
        if (!built) {
          built = await buildOwnerDiary(env, o.enquiry.date, o.enquiry.date, deps);
          diaries.set(o.enquiry.date, built);
        }
        const result = await matchSmartJourneyEnquiry({ diary: built.diary, enquiry: enquiryOf(o.enquiry, o.label), settings: built.settings, routes: built.routes, blocked: built.blocked });
        const re = reassessOpportunity({ opportunity: o, diary: built.diary, result, now });
        out.push({ ...o, ...re });
      }
      return { status: 200, body: { opportunities: out, airportAssumption: AIRPORT_ASSUMPTION_NOTE } };
    }
    if (request.method === "POST") {
      const parsed = normalizeEnquiry(body.enquiry ?? body);
      if (!parsed.ok) return { status: 422, body: { errors: parsed.errors } };
      if (doc.items.length >= SJ_MAX_OPPORTUNITIES) return { status: 409, body: { error: "The opportunity list is full; archived ones are kept for review." } };
      const { diary, blocked, settings, routes } = await buildOwnerDiary(env, parsed.enquiry.date, parsed.enquiry.date, deps);
      const result = await matchSmartJourneyEnquiry({ diary, enquiry: enquiryOf(parsed.enquiry, parsed.label), settings, routes, blocked });
      if (result.enquiryBlockedReason) return { status: 422, body: { errors: [`Not offerable: ${result.enquiryBlockedReason}.`] } };
      const opportunity: SjSavedOpportunity = {
        id: newId(),
        ...(parsed.label ? { label: parsed.label } : {}),
        ...(parsed.note ? { note: parsed.note } : {}),
        enquiry: parsed.enquiry,
        status: "saved",
        savedAt: now.toISOString(),
        assessment: assessmentOf(result, diary, now),
      };
      doc.items = [...doc.items, opportunity];
      await writeDoc(store, SJ_OPPORTUNITIES_KEY, doc, undefined);
      return { status: 201, body: { opportunity } };
    }
    if (request.method === "PATCH") {
      const o = doc.items.find((x) => x.id === String(body.id ?? ""));
      if (!o) return { status: 404, body: { error: "That opportunity no longer exists." } };
      if (body.action === "archive") {
        o.status = "archived";
        o.archivedReason = "owner";
        o.archivedAt = now.toISOString();
      } else if (body.action === "restore") {
        if (o.enquiry.date < londonToday(now)) return { status: 409, body: { error: "Its date has passed; it stays archived." } };
        o.status = "saved";
        delete o.archivedReason;
        delete o.archivedAt;
      } else {
        return { status: 422, body: { errors: ["Choose archive or restore."] } };
      }
      await writeDoc(store, SJ_OPPORTUNITIES_KEY, doc, undefined);
      return { status: 200, body: { opportunity: o } };
    }
  }

  // Road-route sketch (owner-only, read-only)
  if (route === "route" && request.method === "GET") {
    const parse = (v: string | null) => {
      const [lat, lng] = String(v ?? "").split(",").map(Number);
      return Number.isFinite(lat) && Number.isFinite(lng) && lat > 49.5 && lat < 61 && lng > -11 && lng < 2 ? { lat, lng } : null;
    };
    const from = parse(url.searchParams.get("from"));
    const to = parse(url.searchParams.get("to"));
    if (!from || !to) return { status: 400, body: { error: "Give from and to as lat,lng." } };
    return { status: 200, body: await routeSketch(from, to, deps.fetchImpl ?? fetch) };
  }

  return { status: 405, body: { error: "Method not allowed" } };
}
