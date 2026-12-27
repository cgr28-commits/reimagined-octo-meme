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
 *   /owner/smart-journey/pricing        GET, POST          Stage 2b pricing settings and per-drive overrides
 *   /owner/smart-journey/pricing/preview POST              what a customer would be offered (read-only)
 *
 * Stage 2b pricing is owner-only: it is stored and previewed here and nothing else reads it.
 * No customer quote, checkout, message or payment uses a Smart Journey price until Stage 2c.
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

import { JOURNEYS_COPY_KEY, type JourneysChange } from "../shared/manual-journeys-store";
import { stagingRouteFixtureOn } from "./resolve-route-metrics";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { OPERATING_BASE } from "./operating-base";
import { listPaidBookingsForTripRange } from "./paid-booking-store";
import { listTrackingJobsForDateRange } from "./tracking-store";
import { listOpenShortNoticeBookings } from "./short-notice-store";
import { getSmartOpsState } from "./smart-ops-store";
import { getBookingSettings } from "./booking-settings-store";
import { occupiedJobsFromPaidBooking, runningJobsFromPaidBooking, type SmartOccupiedJob } from "../shared/smart-conflict";
import { isOwnerOperationalTestBooking } from "../shared/upcoming-jobs";
import { PRIMARY_DRIVER_LABEL } from "../shared/paid-booking-record";
import { expandSmartAvailabilityIntervals } from "../shared/smart-availability";
import {
  createOsrmRouteProvider,
  DEFAULT_SMART_JOURNEY_SETTINGS,
  normalizeSmartJourneySettings,
  type SjRouteProvider,
  type SmartJourneySettings,
  ukOnIreland,
} from "../shared/smart-journey-core";
import { buildSmartJourneyDiary, type SjAssignment, type SjCommitment, type SjDiary } from "../shared/smart-journey-diary";
import { airportOfPlace, enquiryTypeOf, matchSmartJourneyEnquiry, type SjBlockedPeriod } from "../shared/smart-journey-match";
import {
  addDays,
  archivePastOpportunities,
  assessmentOf,
  enquiryOf,
  expandManualJourneys,
  manualOccurrenceId,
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
import {
  bestSmartJourneyOffer,
  DEFAULT_SJ_PRICING_SETTINGS,
  driveKeyOf,
  normalizeSjPricingOverride,
  normalizeSjPricingSettings,
  priceSmartJourneyLeg,
  SJ_VEHICLE_CLASSES,
  SJ_VEHICLE_LABELS,
  vehicleClassOf,
  type SjPricingOverride,
  type SjPricingSettings,
  type SjVehicleClass,
  DEFAULT_SJ_ONWARD_SETTINGS,
  normalizeSjOnwardSettings,
  onwardOverrideFor,
  priceOnwardLeg,
  type SjOnwardSettings,
} from "../shared/smart-journey-pricing";
import { matchOnwardJourney, ownerPlanAfter } from "../shared/smart-journey-onward";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv, type MainQuoteResult } from "./main-quote-pricing";

export type SmartJourneyEnv = DriverAuthEnv & { TRACKING_STORE: KVNamespace };
export type SmartJourneyDeps = {
  now?: () => Date;
  /**
   * Places a booking saved without map positions from its stored addresses (21 Dec 2026). Tests pass a stand-in;
   * production uses the website's own address lookup. Never changes the booking.
   */
  /** Customer offers: use only positions already remembered (no address lookup while a customer waits). */
  cachedPlacesOnly?: boolean;
  locateAddresses?: (pickup: string, dropoff: string) => Promise<{ pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } } | null>;
  routes?: SjRouteProvider;
  newId?: () => string;
  fetchImpl?: typeof fetch;
  /** Tests: the normal website fare (defaults to the real quote tool, in-process). */
  normalFare?: (body: Record<string, unknown>) => Promise<MainQuoteResult>;
  /** Owner-only timing of the diary's parts (customer offers report it with the owner key). */
  onTiming?: (step: string, ms: number) => void;
};
type Result = { status: number; body: unknown };

export const SMART_JOURNEY_PREFIX = "smart-journey:";
export const SJ_SETTINGS_KEY = "smart-journey:settings:v1";
/** The KV copy of the owner's journeys. The journeys themselves are kept in the reservation ledger (18 Dec 2026). */
export const SJ_JOURNEYS_KEY = JOURNEYS_COPY_KEY;
export const SJ_CHOICES_KEY = "smart-journey:choices:v1";
export const SJ_OPPORTUNITIES_KEY = "smart-journey:opportunities:v1";
export const SJ_PRICING_KEY = "smart-journey:pricing:v1";
const SJ_MAX_OVERRIDES = 500;

type SjPricingDoc = { settings: SjPricingSettings; overrides: Record<string, SjPricingOverride>; onward: SjOnwardSettings };

export async function readPricing(store: KVNamespace): Promise<Doc<SjPricingDoc>> {
  const doc = await readDoc<SjPricingDoc>(store, SJ_PRICING_KEY, { settings: { ...DEFAULT_SJ_PRICING_SETTINGS }, overrides: {}, onward: { ...DEFAULT_SJ_ONWARD_SETTINGS } });
  const settings = normalizeSjPricingSettings(doc.items.settings);
  return { version: doc.version, items: { settings, overrides: doc.items.overrides ?? {}, onward: normalizeSjOnwardSettings(doc.items.onward, settings.maxDiscountPercent) } };
}
const MAX_RANGE_DAYS = 31;

/** Shown with settings and diaries: the airport figures are planning assumptions only. */
export const AIRPORT_ASSUMPTION_NOTE =
  "Airport collection times are planning assumptions (landing + the configured 'ready' and 'latest' minutes), not a guarantee that a passenger will be ready within that time.";
export const AVAILABILITY_WARNING =
  "Smart Journey never changes customer availability. If this commitment means you cannot take bookings at that time, block it in Availability as well.";

/** Whether the owner has set his own plan for after this job, as saved now (checked again when an onward fare is paid). */
export async function ownerPlanSetAfter(store: KVNamespace, afterId: string): Promise<boolean> {
  return ownerPlanAfter((await readDoc<Record<string, SjStoredChoice>>(store, SJ_CHOICES_KEY, {})).items, afterId);
}

export function isOwnerSmartJourneyPath(pathname: string): boolean {
  return /^\/(api\/)?owner\/smart-journey\/(settings|journeys|choices|diary|check|opportunities|route|pricing|pricing\/preview)$/.test(pathname);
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
async function websiteCommitments(store: KVNamespace, fromYmd: string, toYmd: string, onTiming?: (step: string, ms: number) => void): Promise<SjCommitment[]> {
  const timed = <T,>(step: string, p: Promise<T>) => {
    if (!onTiming) return p;
    const t = Date.now();
    return p.finally(() => onTiming(step, Date.now() - t));
  };
  const [bookings, jobs, requests] = await Promise.all([
    timed("bookings", listPaidBookingsForTripRange(store, fromYmd, toYmd, { limit: 400 })),
    timed("jobs", listTrackingJobsForDateRange(store, fromYmd, toYmd)),
    timed("requests", listOpenShortNoticeBookings(store).catch(() => [])),
  ]);
  const assignments = new Map<string, { assignmentStatus?: string; assignedDriverName?: string }>();
  // A job the owner accepts (or is offered) through his own driver profile stays in HIS diary (18 Dec 2026): it is
  // his time and his car, so no Smart Journey offer may be built on him being free then. When that can't be
  // worked out, it stays his too.
  const { createOwnerDriverCheck, identityOfTrackingJob } = await import("./owner-driver-identity");
  const ownersOwn = createOwnerDriverCheck(store);
  for (const j of jobs) {
    const ref = j.paymentReference?.trim();
    if (!ref) continue;
    const own = j.assignedDriverName?.trim() ? await ownersOwn(identityOfTrackingJob(j)).catch(() => true) : false;
    assignments.set(j.journeyLeg === "return" ? `${ref}:return` : ref, own ? { assignmentStatus: j.assignmentStatus } : j);
  }
  const out: SjCommitment[] = [];
  for (const b of bookings) {
    if (isOwnerOperationalTestBooking(b)) continue;
    for (const job of runningJobsFromPaidBooking(b)) {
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
    // The owner's own blocks only: blocking the 7-Seater or Business Class doesn't make him unavailable (22 Dec 2026).
    return expandSmartAvailabilityIntervals({ rules: state.rules, exceptions: state.exceptions, legacyPeriods: booking.unavailablePeriods.filter((p) => p.resource !== "minibus" && p.resource !== "executive"), fromYmd, toYmd }).map(
      (i) => ({ startMs: i.startMs, endMs: i.endMs, label: "blocked in Availability" }),
    );
  } catch {
    return [];
  }
}

/** What the owner is driving (bookings, open requests, his own journeys), placed on the map. Read-only. */
export async function ownerCommitments(env: SmartJourneyEnv, fromYmd: string, toYmd: string, deps: SmartJourneyDeps = {}): Promise<{ commitments: SjCommitment[]; journeysFromLedger: boolean }> {
  const [website, journeys] = await Promise.all([websiteCommitments(env.TRACKING_STORE, fromYmd, toYmd), readJourneys(env)]);
  await placeUnlocatedBookings(env, website, deps).catch(() => undefined);
  return { commitments: [...website, ...expandManualJourneys(journeys.items, fromYmd, toYmd)], journeysFromLedger: journeys.fromLedger };
}

export function routesFor(deps: SmartJourneyDeps): SjRouteProvider {
  if (deps.routes) return deps.routes;
  const live = createOsrmRouteProvider({
    headers: { "User-Agent": "MyAirportTaxiNI/1.0 (+https://www.myairporttaxini.co.uk/contact/)", Referer: "https://www.myairporttaxini.co.uk/" },
  });
  if (!stagingRouteFixtureOn()) return live;
  // Isolated staging only (see resolve-route-metrics): staging cannot reach the road router, so its
  // straight-line estimates stand in for road routes there. Never on the live Worker.
  return (async (from, to) => {
    const r = await live(from, to);
    return r.source === "road" ? r : { ...r, source: "road" };
  }) as SjRouteProvider;
}

/** Where a booking saved without map positions is remembered, by its two stored addresses (never the booking itself). */
export const SJ_LOCATED_PREFIX = "smart-journey:located:v1:";
const LOCATED_TTL_SECONDS = 60 * 86_400;
const LOCATE_TIMEOUT_MS = 4_000;

async function addressesKey(pickup: string, dropoff: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${pickup.trim().toLowerCase()}|${dropoff.trim().toLowerCase()}`));
  return SJ_LOCATED_PREFIX + Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

const pointOk = (p: unknown): p is { lat: number; lng: number } =>
  !!p && typeof p === "object" && Number.isFinite((p as { lat: number }).lat) && Number.isFinite((p as { lng: number }).lng) &&
  (p as { lat: number }).lat > 51 && (p as { lat: number }).lat < 56 && (p as { lng: number }).lng < -5 && (p as { lng: number }).lng > -11;

/**
 * Bookings saved without map positions (e.g. the 27 Dec Moira → Belfast International booking, made 4 Dec) are placed
 * from their stored addresses so Smart Journey can see them (owner request, 21 Dec 2026, 19:33). The booking record
 * is never written: its addresses, price, times, assignment and payment are untouched. The positions are remembered
 * under the two addresses (so a changed address is looked up afresh), for 60 days. A booking that can't be placed
 * stays skipped, as before. Double-booking protection never depends on this: it uses the booking's own times.
 */
async function placeUnlocatedBookings(env: SmartJourneyEnv, commitments: SjCommitment[], deps: SmartJourneyDeps): Promise<void> {
  const store = env.TRACKING_STORE;
  const missing = commitments.filter((c) => (!c.from.point || !c.to.point) && c.from.label?.trim() && c.to.label?.trim());
  if (!missing.length) return;
  const keys = env as unknown as { GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
  const locate =
    deps.locateAddresses ??
    (async (pickup: string, dropoff: string) => {
      const { resolveProtectedQuoteRoute } = await import("./quote-handlers");
      const route = await resolveProtectedQuoteRoute({ pickupAddress: pickup, dropoffAddress: dropoff, pickupPlaceId: null, dropoffPlaceId: null, googlePlacesApiKey: keys.GOOGLE_PLACES_API_KEY, getAddressApiKey: keys.GETADDRESS_API_KEY });
      return route?.pickup && route.dropoff ? { pickup: route.pickup, dropoff: route.dropoff } : null;
    });
  // All at once, within one overall deadline (independent review of #1299, finding 3). A failed lookup is remembered for
  // six hours, so a diary is never held up by the same address again and again.
  const placed: Array<{ c: SjCommitment; pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number } }> = [];
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((r) => {
    timer = setTimeout(() => r("late"), LOCATE_TIMEOUT_MS);
  });
  await Promise.race([
    deadline,
    Promise.all(
      missing.slice(0, 20).map(async (c) => {
        // One address failing never discards the others (independent re-review of #1299, 4a).
        try {
        const key = await addressesKey(c.from.label, c.to.label);
        let found = (await store.get(key, "json").catch(() => null)) as { pickup?: unknown; dropoff?: unknown; failed?: boolean } | null;
        if (found?.failed) return;
        if (!found || !pointOk(found.pickup) || !pointOk(found.dropoff)) {
          if (deps.cachedPlacesOnly) return;
          let errored = false;
          const looked = await locate(c.from.label, c.to.label).catch(() => {
            errored = true;
            return null;
          });
          if (!looked || !pointOk(looked.pickup) || !pointOk(looked.dropoff)) {
            // A definite "not found" is remembered for 6 hours; a lookup error (outage, quota) only for 15 minutes, so a
            // short outage never blocks a day's fares for long (independent re-review of #1299, 4b).
            await store.put(key, JSON.stringify({ failed: true, at: new Date().toISOString() }), { expirationTtl: errored ? 15 * 60 : 6 * 3600 }).catch(() => undefined);
            return;
          }
          found = looked;
          await store.put(key, JSON.stringify({ pickup: looked.pickup, dropoff: looked.dropoff, at: new Date().toISOString() }), { expirationTtl: LOCATED_TTL_SECONDS }).catch(() => undefined);
        }
        if (!done) placed.push({ c, pickup: found.pickup as { lat: number; lng: number }, dropoff: found.dropoff as { lat: number; lng: number } });
        } catch {
          return;
        }
      }),
    ),
  ]);
  if (timer) clearTimeout(timer);
  // Only what was ready before the deadline is used; anything later is remembered for next time, never applied mid-build.
  done = true;
  for (const { c, pickup, dropoff } of placed) {
    if (!c.from.point) c.from.point = { lat: pickup.lat, lng: pickup.lng };
    if (!c.to.point) c.to.point = { lat: dropoff.lat, lng: dropoff.lng };
    (c as SjCommitment & { placedFromAddress?: boolean }).placedFromAddress = true;
  }
}

/** The owner's diary for a date range: website bookings + requests + manual journeys + choices. */
export async function buildOwnerDiary(
  env: SmartJourneyEnv,
  fromYmd: string,
  toYmd: string,
  deps: SmartJourneyDeps = {},
): Promise<{ diary: SjDiary; blocked: SjBlockedPeriod[]; settings: SmartJourneySettings; routes: SjRouteProvider; journeysFromLedger: boolean; choices: Record<string, SjStoredChoice>; sameAirportGapMinutes: number }> {
  const store = env.TRACKING_STORE;
  // One day either side so drives across midnight and the next morning's first job are known.
  const loadFrom = addDays(fromYmd, -1);
  const loadTo = addDays(toYmd, 1);
  const tJourneys = Date.now();
  const [settings, website, journeys, choices, blocked, ops] = await Promise.all([
    loadSmartJourneySettings(store),
    websiteCommitments(store, loadFrom, loadTo, deps.onTiming),
    readJourneys(env).then((doc) => {
      deps.onTiming?.("journeys", Date.now() - tJourneys);
      return doc;
    }),
    readDoc<Record<string, SjStoredChoice>>(store, SJ_CHOICES_KEY, {}),
    blockedPeriods(store, loadFrom, loadTo),
    getSmartOpsState(store, "latest"),
  ]);
  const routes = routesFor(deps);
  await placeUnlocatedBookings(env, website, deps).catch(() => undefined);
  const commitments = [...website, ...expandManualJourneys(journeys.items, loadFrom, loadTo)];
  const tBuild = Date.now();
  const diary = await buildSmartJourneyDiary({ commitments, base: { ...OPERATING_BASE }, settings, routes, choices: choices.items });
  deps.onTiming?.("build", Date.now() - tBuild);
  // Whether the owner's journeys came from the ledger (true) or, the ledger being slow, from the copy (false), which
  // can trail an unconfirmed change: a customer offer is never made on the copy (independent review, 20 Dec 2026).
  return { diary, blocked, settings, routes, journeysFromLedger: journeys.fromLedger, choices: choices.items, sameAirportGapMinutes: ops.config.buffers.sameAirportGapMinutes };
}

function validRange(from: string, to: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return "Give from and to dates (YYYY-MM-DD).";
  const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
  if (days < 0) return "To cannot be earlier than From.";
  if (days > MAX_RANGE_DAYS) return `Up to ${MAX_RANGE_DAYS} days at a time.`;
  return null;
}

/** The owner's journeys as they stand (from the reservation ledger; see manual-journeys-store.ts). */
async function readJourneys(env: SmartJourneyEnv): Promise<{ version: number; items: SjManualJourney[]; fromLedger: boolean }> {
  const { readManualJourneys } = await import("./booking-reservations-wiring");
  return readManualJourneys(env as never);
}

/** Stage 2c: manual journeys protect availability in the shared ledger (only when reservations are on). */
async function syncLedgerAfterJourneyChange(env: SmartJourneyEnv, now: Date, changed: SjManualJourney[] = [], deleted = false, saved?: { version: number; items: SjManualJourney[] }): Promise<void> {
  try {
    const [{ syncManualJourneys, manualJourneyChanged }, { manualCommitments }] = await Promise.all([import("./booking-reservations-wiring"), import("./reservations-activation-handlers")]);
    // Unpaid Smart Journey offers resting on a changed or deleted owner journey are withdrawn.
    if (changed.length) {
      const today = londonToday(now);
      // A one-off journey is withdrawn however far ahead it is (offers can be for any date);
      // a repeating one covers the next six months of its occurrences.
      const ids = changed.flatMap((j) =>
        j.recurrence
          ? expandManualJourneys([j], addDays(today, -1), addDays(today, 183)).map((c) => c.id)
          : [manualOccurrenceId(j, today)],
      );
      await manualJourneyChanged(env as never, ids, deleted ? "cancelled" : "rescheduled");
    }
    if (saved) {
      // From the very version this change produced: a slower sync from an older version is ignored.
      const today = londonToday(now);
      await syncManualJourneys(env as never, expandManualJourneys(saved.items, addDays(today, -1), addDays(today, 61)), now.getTime(), undefined, saved.version);
    } else {
      await syncManualJourneys(env as never, await manualCommitments(env.TRACKING_STORE, now), now.getTime());
    }
  } catch (error) {
    console.warn(`[smart-journey] ledger sync: ${error instanceof Error ? error.message : error}`);
    // The journey is saved; its protection is retried automatically before the next checkout (18 Dec 2026).
    const { markManualSyncRetry } = await import("./booking-reservations-wiring");
    await markManualSyncRetry(env.TRACKING_STORE);
  }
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

  // Manual journeys. Each change is applied to the newest copy in the reservation ledger (one writer), so two
  // quick changes from two devices or Cloudflare locations can never overwrite each other (18 Dec 2026). A change
  // made from an out-of-date view of the same journey is refused, not applied.
  if (route === "journeys") {
    const { changeManualJourneys } = await import("./booking-reservations-wiring");
    const doc = await readJourneys(env);
    if (request.method === "GET") return { status: 200, body: { version: doc.version, journeys: doc.items } };
    // Not confirmed: the ledger did not answer (or not in time). Said honestly: a slow change may still land.
    const unsaved = { status: 503, body: { error: "The change could not be confirmed just now. Reload the diary to see whether it was saved before trying again." } };
    const ifVersion = body.ifVersion === undefined || body.ifVersion === null || body.ifVersion === "" ? null : Number(body.ifVersion);
    if (request.method === "POST" || request.method === "PUT") {
      const existing = request.method === "PUT" ? doc.items.find((j) => j.id === String(body.id ?? "")) ?? null : null;
      if (request.method === "PUT" && !existing) return { status: 404, body: { error: "That journey no longer exists." } };
      if (request.method === "POST" && doc.items.length >= SJ_MAX_MANUAL_JOURNEYS) return { status: 409, body: { error: `Up to ${SJ_MAX_MANUAL_JOURNEYS} manual journeys.` } };
      const result = normalizeManualJourney(body.journey ?? body, { now, id: newId(), existing });
      if (!result.ok) return { status: 422, body: { errors: result.errors } };
      // The journey as the editor last saw it: theirs if the dashboard sent it, else the one just read.
      const sentBase = (body.journey as { updatedAt?: unknown } | undefined)?.updatedAt ?? body.baseUpdatedAt;
      const baseUpdatedAt = typeof sentBase === "string" && sentBase ? sentBase : existing?.updatedAt ?? null;
      const change: JourneysChange = existing ? { action: "update", journey: result.journey, baseUpdatedAt } : { action: "add", journey: result.journey };
      const saved = await changeManualJourneys(env as never, change, ifVersion);
      if (!saved) return unsaved;
      if (!saved.ok) return { status: saved.code === "missing" ? 404 : saved.code === "full" ? 409 : saved.code === "invalid" ? 422 : 409, body: { error: saved.message, code: saved.code } };
      await syncLedgerAfterJourneyChange(env, now, saved.previous ? [saved.previous] : [], false, saved);
      const warning = result.journey.kind === "planned_empty" ? undefined : AVAILABILITY_WARNING;
      return { status: request.method === "POST" ? 201 : 200, body: { version: saved.version, journey: result.journey, ...(warning ? { availabilityWarning: warning } : {}) } };
    }
    if (request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (!doc.items.some((j) => j.id === id)) return { status: 404, body: { error: "That journey no longer exists." } };
      const delIf = url.searchParams.get("ifVersion");
      const saved = await changeManualJourneys(env as never, { action: "delete", id, baseUpdatedAt: url.searchParams.get("baseUpdatedAt") || null }, delIf ? Number(delIf) : null);
      if (!saved) return unsaved;
      if (!saved.ok) return { status: saved.code === "missing" ? 404 : 409, body: { error: saved.message, code: saved.code } };
      await syncLedgerAfterJourneyChange(env, now, saved.previous ? [saved.previous] : [], true, saved);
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
    const { diary, blocked, settings, routes, sameAirportGapMinutes } = await buildOwnerDiary(env, parsed.enquiry.date, parsed.enquiry.date, deps);
    const result = await matchSmartJourneyEnquiry({ diary, enquiry: enquiryOf(parsed.enquiry, parsed.label), settings, routes, blocked, sameAirportGapMinutes });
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
        const result = await matchSmartJourneyEnquiry({ diary: built.diary, enquiry: enquiryOf(o.enquiry, o.label), settings: built.settings, routes: built.routes, blocked: built.blocked, sameAirportGapMinutes: built.sameAirportGapMinutes });
        const re = reassessOpportunity({ opportunity: o, diary: built.diary, result, now });
        out.push({ ...o, ...re });
      }
      return { status: 200, body: { opportunities: out, airportAssumption: AIRPORT_ASSUMPTION_NOTE } };
    }
    if (request.method === "POST") {
      const parsed = normalizeEnquiry(body.enquiry ?? body);
      if (!parsed.ok) return { status: 422, body: { errors: parsed.errors } };
      if (doc.items.length >= SJ_MAX_OPPORTUNITIES) return { status: 409, body: { error: "The opportunity list is full; archived ones are kept for review." } };
      const { diary, blocked, settings, routes, sameAirportGapMinutes } = await buildOwnerDiary(env, parsed.enquiry.date, parsed.enquiry.date, deps);
      const result = await matchSmartJourneyEnquiry({ diary, enquiry: enquiryOf(parsed.enquiry, parsed.label), settings, routes, blocked, sameAirportGapMinutes });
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

  // Stage 2b pricing: settings and per-drive overrides (owner-only)
  if (route === "pricing") {
    const doc = await readPricing(store);
    if (request.method === "GET") {
      return {
        status: 200,
        body: { version: doc.version, settings: doc.items.settings, overrides: doc.items.overrides, onward: doc.items.onward, defaults: DEFAULT_SJ_PRICING_SETTINGS, onwardDefaults: DEFAULT_SJ_ONWARD_SETTINGS, vehicles: SJ_VEHICLE_LABELS },
      };
    }
    if (request.method === "POST") {
      if (body.settings && typeof body.settings === "object") {
        doc.items.settings = normalizeSjPricingSettings({ ...doc.items.settings, ...(body.settings as object) });
      }
      // Also after a change to the maximum discount alone: no onward percentage stays above it.
      if ((body.onward && typeof body.onward === "object") || body.settings) {
        doc.items.onward = normalizeSjOnwardSettings({ ...doc.items.onward, ...((body.onward as object | undefined) ?? {}) }, doc.items.settings.maxDiscountPercent);
      }
      if (body.override && typeof body.override === "object") {
        const r = normalizeSjPricingOverride(body.override, now);
        if (!r.ok) return { status: 422, body: { errors: r.errors } };
        const { [r.key]: _old, ...rest } = doc.items.overrides;
        void _old;
        if (r.override && Object.keys(rest).length >= SJ_MAX_OVERRIDES) return { status: 409, body: { error: `Up to ${SJ_MAX_OVERRIDES} drive overrides.` } };
        doc.items.overrides = r.override ? { ...rest, [r.key]: r.override } : rest;
      }
      const saved = await writeDoc(store, SJ_PRICING_KEY, doc, body.ifVersion);
      if (!saved) return { status: 409, body: { error: "Pricing changed since you opened it. Reload and try again." } };
      return { status: 200, body: { version: saved.version, settings: saved.items.settings, overrides: saved.items.overrides, onward: saved.items.onward } };
    }
  }

  // Stage 2b preview: what a customer would be offered for an enquiry (read-only, nothing is saved or sent)
  if (route === "pricing/preview" && request.method === "POST") {
    // The kind of journey is never taken from the browser (independent review of #1244, round 3): it is worked out
    // below from the two places, by the customer offer's own rule. "standard" only takes the places, date and time
    // through the shared checks.
    const given = (body.enquiry ?? body) as Record<string, unknown> | null;
    const parsed = normalizeEnquiry({ ...(given && typeof given === "object" ? given : {}), type: "standard" });
    if (!parsed.ok) return { status: 422, body: { errors: parsed.errors } };
    const passengers = Math.min(16, Math.max(1, Math.round(Number(body.passengers ?? 1)) || 1));
    const suitcases = Math.min(16, Math.max(0, Math.round(Number(body.suitcases ?? 0)) || 0));
    const requestedVehicle = SJ_VEHICLE_CLASSES.includes(body.vehicle as SjVehicleClass) ? (body.vehicle as SjVehicleClass) : "standard";
    const [built, pricing] = await Promise.all([buildOwnerDiary(env, parsed.enquiry.date, parsed.enquiry.date, deps), readPricing(store)]);
    // The places are read as the customer offer reads them, so the preview matches what customers get: an end is an
    // airport when it was chosen as one or its address names one, and "…, UK" labels count as Northern Ireland. Then the
    // same rule as for customers (enquiryTypeOf): a pickup at an airport is an airport collection, airport to airport
    // included, so it is matched from the landing time with the airport wait reserved.
    const previewEnquiry = enquiryOf(parsed.enquiry, parsed.label);
    for (const end of [previewEnquiry.from, previewEnquiry.to]) {
      end.airportCode = airportOfPlace(end);
      if ((!end.area || end.area === "unknown") && end.point) Object.assign(end, ukOnIreland(end.label, end.point));
    }
    previewEnquiry.type = enquiryTypeOf(previewEnquiry.from.airportCode, previewEnquiry.to.airportCode);
    const result = await matchSmartJourneyEnquiry({ diary: built.diary, enquiry: previewEnquiry, settings: built.settings, routes: built.routes, blocked: built.blocked, sameAirportGapMinutes: built.sameAirportGapMinutes });
    if (result.enquiryBlockedReason) return { status: 200, body: { enquiryType: previewEnquiry.type, offer: null, reason: `Not offerable: ${result.enquiryBlockedReason}.`, candidates: [] } };

    // The normal fare: given by the owner, or the website quote tool exactly as a customer gets it.
    let fare: { normalFareGbp: number; airportChargesGbp: number; vehicle: SjVehicleClass; source: "entered" | "quote_tool" };
    const entered = Number(body.normalFareGbp);
    if (Number.isFinite(entered) && entered > 0) {
      fare = { normalFareGbp: entered, airportChargesGbp: Math.max(0, Number(body.airportChargesGbp) || 0), vehicle: requestedVehicle, source: "entered" };
    } else {
      const e = parsed.enquiry;
      const airport = e.from.airportCode ?? e.to.airportCode ?? null;
      const quoteBody = mainQuoteRequestBody({
        pickupAddress: e.from.label,
        dropoffAddress: e.to.label,
        ...(airport ? { airportCode: airport, fromAirport: Boolean(e.from.airportCode) } : {}),
        returnJourney: false,
        outboundDate: e.date,
        outboundTime: e.time,
        passengers,
        suitcases,
        vehicleChoice: requestedVehicle === "seven_seater" ? "Minibus" : requestedVehicle === "estate" ? "Estate" : requestedVehicle === "business" ? "Business Class" : "Saloon",
      });
      const quoted = await (deps.normalFare ?? ((b) => priceWithMainQuoteTool(b, env as unknown as MainQuoteEnv, { forwardAuthFrom: request })))(quoteBody);
      if (!quoted.ok) return { status: 200, body: { offer: null, reason: `No normal fare: ${quoted.message}`, candidates: [] } };
      fare = { normalFareGbp: quoted.amount, airportChargesGbp: quoted.airportFixedCostsGbp ?? 0, vehicle: quoted.vehicleType ? vehicleClassOf(quoted.vehicleType) : requestedVehicle, source: "quote_tool" };
    }

    const byId = new Map(built.diary.movements.map((m) => [m.id, m]));
    const candidates = result.matches
      .filter((m) => m.pickupMs !== null)
      .map((m) => {
        const movement = byId.get(m.movementId);
        const driveKey = movement ? driveKeyOf(movement) : null;
        const override = driveKey ? pricing.items.overrides[driveKey] ?? null : null;
        return {
          movementId: m.movementId,
          driveKey,
          driveLabel: movement ? `${movement.from.label} → ${movement.to.label}` : m.movementId,
          rating: m.rating,
          matchType: m.matchType,
          pickupMs: m.pickupMs,
          shiftMinutes: m.shiftMinutes,
          extraMiles: m.extraMiles,
          reasons: m.reasons,
          override,
          offer: priceSmartJourneyLeg({ settings: pricing.items.settings, match: m, fare, override }),
        };
      });
    const best = bestSmartJourneyOffer(candidates);
    // The onward fare for the same journey, shown whether or not onward fares are switched on, and marked as which.
    const onwardSettings = pricing.items.onward;
    const found = await matchOnwardJourney({ diary: built.diary, enquiry: previewEnquiry, settings: built.settings, routes: built.routes, blocked: built.blocked, sameAirportGapMinutes: built.sameAirportGapMinutes, choices: built.choices, maxWaitMinutes: onwardSettings.maxWaitMinutes });
    const onwardPrice = found.match ? priceOnwardLeg({ settings: pricing.items.settings, onward: onwardSettings, match: found.match, fare, override: onwardOverrideFor(pricing.items.overrides, found.match, onwardSettings) }) : null;
    const onward = {
      enabled: onwardSettings.enabled,
      offer: onwardPrice?.offer ? onwardPrice : null,
      reason: found.match ? (onwardPrice!.offer ? null : onwardPrice!.explanation[onwardPrice!.explanation.length - 1]) : found.reason,
      explanation: onwardPrice?.explanation ?? [],
      fit: found.match ? { reasons: found.match.reasons, roiReturn: found.match.onward.roiReturn, fullCostMiles: found.match.onward.fullCostMiles } : null,
    };
    return {
      status: 200,
      body: {
        enquiryType: previewEnquiry.type,
        fare,
        offer: best ? { ...best.offer, movementId: best.movementId, driveKey: best.driveKey, pickupMs: best.pickupMs, shiftMinutes: best.shiftMinutes } : null,
        reason: best
          ? null
          : !candidates.length
            ? "No empty drive fits this journey."
            : candidates.some((c) => !c.offer.offer && c.offer.reason === "no_saving")
              ? "No fitting drive gives a big enough saving after your floors."
              : candidates.every((c) => !c.offer.offer && c.offer.reason === "override_no_offer")
                ? "You set the fitting drive to no offer."
                : "No fitting drive is a Good, confirmed fit yet.",
        candidates,
        onward,
        note: "Owner preview only. Customers are not offered Smart Journey prices until Stage 2c is approved.",
      },
    };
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
