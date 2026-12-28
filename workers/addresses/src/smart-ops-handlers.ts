/**
 * Owner Smart Availability / Smart Return APIs.
 * Customer quote responses are never rewritten here.
 */

import { paymentStore, refuseIfTakingPayment } from "./availability-known";
import { withSingleDriverJobs } from "../shared/event-instant-booking";
import { availabilityResourceForVehicle, filterUnavailablePeriodsForResource } from "../shared/availability-resource";
import { ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { getOwnerPricingSettings } from "./owner-pricing-store";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listPaidBookingsForTripRange } from "./paid-booking-store";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { addDaysYmd, londonYmd } from "../shared/upcoming-jobs";
import {
  normalizeSmartOpsConfig,
  DEFAULT_SMART_OPS_CONFIG,
  type SmartOpsConfig,
} from "../shared/smart-ops-config";
import {
  buildQuickBlockRule,
  buildUntilAvailableRule,
  clearActiveQuickBlocks,
  expandSmartAvailabilityIntervals,
  findRequestOnlySmartBlock,
  generateSmartRuleId,
  normalizeSmartAvailabilityException,
  normalizeSmartAvailabilityRule,
  type SmartAvailabilityException,
  type SmartAvailabilityRule,
} from "../shared/smart-availability";
import {
  customerAvailabilityMessage,
  evaluateSmartAvailability,
  occupiedJobsFromPaidBooking,
  runningJobsFromPaidBooking,
  type SmartOccupiedJob,
} from "../shared/smart-conflict";
import {
  evaluateSmartReturn,
  reassessSmartReturnAfterParentCancel,
  type SmartReturnParent,
} from "../shared/smart-return";
import { evaluateSmartOpsShadow } from "../shared/smart-shadow";
import {
  buildEmptyLegsPreviewReport,
  emptyLegsPreviewCsv,
  EMPTY_LEGS_PREVIEW_ASSUMPTIONS,
  validateEmptyLegsPreviewDateRange,
  type EmptyLegDiscountedBooking,
  type EmptyLegSourceJob,
} from "../shared/empty-legs-preview";
import {
  DEFAULT_EMPTY_RUN_SETTINGS,
  EMPTY_RUN_CONFIG_KEY,
  normalizeEmptyRunSettings,
  type EmptyRunSettings,
} from "../shared/empty-run-pricing";
import { readEmptyRunBookingFields } from "../shared/empty-run-record";
import { OPERATING_BASE } from "./operating-base";
import {
  customerSmartAvailabilityPreviewRequested as previewRequestedFromRequest,
  decideCustomerSmartAvailabilityGate,
  DUBLIN_POSITIONING_REASON,
  DUBLIN_POSITIONING_MESSAGE,
  shouldEnforceCustomerSmartAvailability,
  shouldOfferCustomerAlternativeTimes,
  type CustomerBookingAvailabilityInput,
  type CustomerSmartAvailabilityGate,
  requestedJourneysFromCustomerBooking,
  type CustomerPublicAlternativeTime,
} from "../shared/customer-smart-availability";
import { occupancyClaimsForBooking, OWNER_DRIVER } from "../shared/booking-occupancy";
import { nearDublinPositioningLegs, dublinPriorCandidate, dublinLocalConnectionFits, type DublinPositioningLeg, type DublinPriorCandidate } from "../shared/dublin-positioning";
import { namedAsOwner, ownerDriverVerdict, identityOfTrackingJob } from "./owner-driver-identity";
import { listTrackingJobsForDate } from "./tracking-store";
import type { SjStoredChoice } from "../shared/smart-journey-records";
import type { ReservationsEnv } from "./booking-reservations-wiring";
import { competes } from "../shared/booking-reservations";
import { getBookingSettings, normalizeBookingSettings } from "./booking-settings-store";
import { classifyPickupLeadWindow, evaluateOwnerNoAvailability, findRequestOnlyBlockingPeriod } from "../shared/booking-notice";
import { legStartsAtAirport } from "../shared/airport-time-safety";
import { formatLondonClockTime, parseLondonLocalDateTime } from "../shared/uk-time";
import {
  appendSmartShadowRecord,
  getSmartOpsState,
  normalizeSmartOpsState,
  listSmartShadowRecords,
  reassessSmartReturnsForCancelledParent,
  saveSmartOpsState,
} from "./smart-ops-store";

export type SmartOpsEnv = DriverAuthEnv & {
  TRACKING_STORE: KVNamespace;
};

/**
 * Owner Dashboard Estate supplement for Smart Return calculations (never hardcoded here).
 * Returns undefined if the settings cannot be read, so the shared fallback applies.
 */
async function configuredEstatePremiumGbp(store?: KVNamespace): Promise<number | undefined> {
  if (!store) return undefined;
  try {
    return ownerPricingEngineOptions(await getOwnerPricingSettings(store)).estatePremiumGbp;
  } catch {
    return undefined;
  }
}

function unauthorized(): { error: string; status: number } {
  return { error: "Unauthorized", status: 401 };
}

export function paidBookingToOccupiedJob(booking: PaidBookingRecord): SmartOccupiedJob | null {
  return occupiedJobsFromPaidBooking(booking)[0] || null;
}

export function paidBookingToParent(booking: PaidBookingRecord): SmartReturnParent | null {
  // A Smart Return rests on the booking's outward journey: none when that journey was cancelled on its own (review of
  // #1286, 20 Dec 2026).
  const job = runningJobsFromPaidBooking(booking).find((j) => j.leg !== "return") ?? null;
  if (!job) return null;
  return {
    ...job,
    amountGbp: booking.amount,
    confirmedAt: booking.createdAt,
    operationalStatus: booking.operationalStatus,
    paymentStatus: booking.paymentStatus,
  };
}

export async function loadOccupied(
  store: KVNamespace,
  range?: { fromYmd: string; toYmd: string },
): Promise<{
  occupied: SmartOccupiedJob[];
  parents: SmartReturnParent[];
  /** The booking records the jobs were built from (owner reports only). */
  bookings: PaidBookingRecord[];
}> {
  const from = range?.fromYmd || addDaysYmd(londonYmd(), -2);
  const to = range?.toYmd || addDaysYmd(londonYmd(), 180);
  // Trip-day indexes only: every saved booking indexes its trip and return days.
  // (Scanning all booking:ref:* here read every booking ever stored on each
  // availability check — seconds per check, and unbounded KV reads.)
  const ranged = await listPaidBookingsForTripRange(store, from, to, { limit: 400 });
  const bookings = new Map<string, PaidBookingRecord>();
  for (const booking of ranged) {
    bookings.set(booking.paymentReference, booking);
  }
  const occupied: SmartOccupiedJob[] = [];
  const parents: SmartReturnParent[] = [];
  for (const booking of bookings.values()) {
    // Journeys cancelled on their own no longer make the driver busy (20 Dec 2026).
    const jobs = runningJobsFromPaidBooking(booking);
    occupied.push(...jobs);
    const parent = paidBookingToParent(booking);
    if (parent) parents.push(parent);
  }
  return { occupied, parents, bookings: [...bookings.values()] };
}

/**
 * Every leg of a booking with its own fare, for the owner's Empty Legs table. A return
 * booking's legs carry a fare only when the two leg fares were stored; a 50/50 split is
 * never invented.
 */
export function emptyLegSourceJobsFromBooking(booking: PaidBookingRecord): EmptyLegSourceJob[] {
  const reference = String(booking.customerReference || booking.paymentReference || "").trim();
  return runningJobsFromPaidBooking(booking).map((job) => {
    const legFare = booking.returnJourney
      ? job.leg === "return"
        ? booking.returnFare
        : booking.outboundFare
      : booking.amount;
    return {
      ...job,
      reference: reference || job.id,
      legAmountGbp: typeof legFare === "number" && Number.isFinite(legFare) && legFare > 0 ? legFare : null,
    };
  });
}

/** A booking paid at an Empty Run price, for the owner's record. Null for every other booking. */
export function emptyRunDiscountedBookingFromRecord(booking: PaidBookingRecord): EmptyLegDiscountedBooking | null {
  if (booking.isRefundTest || booking.isAmendmentTestFixture) return null;
  if (booking.operationalStatus === "cancelled" || booking.status === "cancelled") return null;
  const fields = readEmptyRunBookingFields(booking);
  if (!fields.emptyRunSavingGbp || !fields.emptyRunNormalAmountGbp) return null;
  return {
    reference: String(booking.customerReference || booking.paymentReference || "").trim(),
    tripDate: String(booking.tripDate || ""),
    tripTime: String(booking.tripTime || ""),
    routeLabel: `${booking.pickupLabel || "Pickup"} → ${booking.dropoffLabel || "Drop-off"}`,
    paidGbp: typeof booking.amount === "number" && Number.isFinite(booking.amount) ? booking.amount : null,
    normalGbp: fields.emptyRunNormalAmountGbp,
    savingGbp: fields.emptyRunSavingGbp,
    sourceBookingId: fields.emptyRunSourceBookingId ?? null,
    direction: fields.emptyRunDirection ?? null,
    channel: fields.emptyRunChannel ?? null,
    recordedAt: fields.emptyRunRecordedAt ?? null,
    sourceStillInDiary: null,
  };
}

/** Live Empty Run settings for the owner's table. A read error shows the defaults; it prices nothing. */
async function emptyRunSettingsForOwnerReport(store: KVNamespace): Promise<EmptyRunSettings> {
  try {
    const raw = await store.get(EMPTY_RUN_CONFIG_KEY, "json");
    return raw ? normalizeEmptyRunSettings(raw) : { ...DEFAULT_EMPTY_RUN_SETTINGS };
  } catch {
    return { ...DEFAULT_EMPTY_RUN_SETTINGS };
  }
}

/** Longest wait for the reservations; after it the page is answered without a next time. */
const NEXT_TIME_READ_MS = 2500;

/** Whether a booking is free of every live reservation that day. Reads the ledger once; never writes to it. */
async function reservationsFit(env: object, days: string[], gapMinutes: number): Promise<(booking: CustomerBookingAvailabilityInput) => boolean> {
  const { reservationsMode, listReservationsForMonitoring } = await import("./booking-reservations-wiring");
  if (reservationsMode(env as never) !== "enforce") return () => true;
  const at = days.map((d) => Date.parse(`${d}T12:00:00Z`));
  if (!at.length || at.some((x) => !Number.isFinite(x))) throw new Error("no day");
  const listed = await Promise.race([listReservationsForMonitoring(env as never, Math.min(...at) - 2 * 86_400_000, Math.max(...at) + 2 * 86_400_000), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("slow")), NEXT_TIME_READ_MS))]);
  const live = listed.reservations.filter((r) => r.live);
  return (booking) =>
    occupancyClaimsForBooking(booking as never, { reference: "next-time" })
      .every((c) => !live.some((r) => competes(r, { ...c, sameAirportGapMinutes: gapMinutes })));
}

/** Existing confirmed owner job + ledger + current diary choice, not a GPS assumption. */
async function verifiedDublinPrior(
  store: KVNamespace,
  env: ReservationsEnv | undefined,
  candidate: DublinPriorCandidate,
  leg: DublinPositioningLeg,
  now: Date,
): Promise<boolean> {
  if (!env?.BOOKING_RESERVATIONS) return false;
  const { job, startMs, endMs } = candidate;
  const ref = job.id.replace(/:return$/, "");
  try {
    const [{ SJ_CHOICES_KEY }, { listReservationsForMonitoring, reservationsMode }, tracking] = await Promise.all([
      import("./smart-journey-handlers"),
      import("./booking-reservations-wiring"),
      listTrackingJobsForDate(store, job.tripDate),
    ]);
    if (reservationsMode(env) !== "enforce") return false;
    const t = tracking.find(item => item.paymentReference === ref && (item.journeyLeg ?? "outbound") === (job.leg ?? "outbound"));
    if (!t || t.refundedAt || t.unsuccessfulPickup || t.assignmentStatus === "pending") return false;
    // The actual default-owner tracking job is valid; a missing tracking job is not proof.
    const defaultOwner = (!t.assignmentStatus || t.assignmentStatus === "unassigned") && !t.assignedDriverName;
    const id = identityOfTrackingJob(t);
    const explicitlyOwner = namedAsOwner(id) ||
      (Boolean(id.email || id.mobile || id.registration) && await ownerDriverVerdict(store, id) === "owner");
    if (!defaultOwner && !(t.assignmentStatus === "accepted" && explicitlyOwner)) return false;
    const doc = await store.get<{ items?: Record<string, SjStoredChoice> }>(SJ_CHOICES_KEY, "json");
    const choices = Object.entries(doc?.items ?? {}).filter(([key]) => key.startsWith(`${job.id}>`));
    const ordered = choices.map(([, plan]) => plan).sort((a, b) => String(b.setAt ?? "").localeCompare(String(a.setAt ?? "")));
    const latest = ordered[0];
    if (latest?.choice === "return_home" || latest?.choice === "reposition"
      || ordered.some(plan => plan.setAt === latest?.setAt && plan.choice !== latest?.choice)) return false;
    // Once the planned journey is over, require an actual recently recorded completion and
    // an explicit stay/direct choice. A finished job alone never establishes present location.
    const completed = Date.parse(t.journeyCompletedAt ?? "");
    if (endMs < now.getTime() || t.journeyStatus === "completed" || Number.isFinite(completed)) {
      if (!Number.isFinite(completed) || completed > now.getTime() || now.getTime() - completed > 120 * 60_000
        || !(latest?.choice === "stay" || latest?.choice === "direct")) return false;
      candidate.endMs = Math.max(endMs, completed);
    }
    // The existing reservation ledger must still protect that paid journey on the owner;
    // any intervening commitment (including a manual one) prevents assuming his location.
    const listed = await listReservationsForMonitoring(env, startMs - 60 * 60_000, leg.pickupMs + 1);
    if ((listed.invalidSources ?? []).some(source => source.sourceRef === ref || source.sourceRef === job.id)) return false;
    const ownerLive = listed.reservations.filter(r => r.live && r.driver === OWNER_DRIVER);
    const prior = ownerLive.find(r => r.stage === "confirmed" && r.paymentReference === ref
      && r.startMs <= startMs && r.endMs >= candidate.endMs && !r.conflict);
    if (!prior) return false;
    return !ownerLive.some(r => r.id !== prior.id && r.startMs < leg.pickupMs && r.endMs > candidate.endMs);
  } catch {
    // No diary proof means use the conservative Belfast lead time, never a guessed location.
    return false;
  }
}

function dublinHardGate(leg: DublinPositioningLeg): CustomerSmartAvailabilityGate {
  return {
    enforce: true, available: false, blocked: true, reason: DUBLIN_POSITIONING_REASON,
    customerMessage: DUBLIN_POSITIONING_MESSAGE, decision: null, alternativeTimes: [], blockedLeg: leg.leg,
  };
}

/**
 * New customer requests, checkout pages and alternative acceptance only. Capturing an
 * already-authorised unchanged hold on owner approval is not a new checkout; its existing
 * lifecycle is unchanged. Never invent a fresh payment page from an insufficient lead.
 */
export async function newDublinPositioningGate(input: {
  store?: KVNamespace;
  booking: CustomerBookingAvailabilityInput;
  positioningEnv?: ReservationsEnv;
  now?: Date;
  /** Reuse the already read occupancy/settings for the ordinary gate, when present. */
  state?: Awaited<ReturnType<typeof getSmartOpsState>>;
  occupied?: SmartOccupiedJob[];
  settings?: Awaited<ReturnType<typeof getBookingSettings>>;
}): Promise<CustomerSmartAvailabilityGate | null> {
  const now = input.now ?? new Date(Date.now());
  // Avoid any extra reads on other routes or journeys clearly beyond even the maximum buffer.
  const possible = nearDublinPositioningLegs(input.booking, now, 90);
  if (!possible.length) return null;
  let legs = nearDublinPositioningLegs(input.booking, now, DEFAULT_SMART_OPS_CONFIG.buffers.airportPickupBufferMinutes);
  if (!input.store) return legs[0] ? dublinHardGate(legs[0]) : null;
  try {
    const state = input.state ?? await getSmartOpsState(input.store);
    legs = nearDublinPositioningLegs(input.booking, now, state.config.buffers.airportPickupBufferMinutes);
    if (!legs.length) return null;
    const settings = input.settings ?? await getBookingSettings(input.store);
    const day = legs[0].journey.tripDate;
    const occupied = input.occupied ?? (await loadOccupied(input.store, {
      fromYmd: addDaysYmd(day, -1), toYmd: addDaysYmd(day, 1),
    })).occupied;
    for (const leg of legs) {
      const previous = dublinPriorCandidate(leg, occupied);
      if (!previous || !await verifiedDublinPrior(input.store, input.positioningEnv, previous, leg, now)
        || !dublinLocalConnectionFits({ leg, previous, occupied, config: state.config, rules: state.rules,
          exceptions: state.exceptions, legacyPeriods: settings.unavailablePeriods, now, priorVerified: true })) {
        return dublinHardGate(leg);
      }
    }
    return null;
  } catch {
    return (legs[0] ?? possible[0]) ? dublinHardGate(legs[0] ?? possible[0]) : null;
  }
}

/** A separate, on-demand suggestion: no payment, reservation or normal availability-gate mutation. */
export async function findVerifiedLaterPickup(input: {
  store?: KVNamespace;
  env?: ReservationsEnv;
  booking: CustomerBookingAvailabilityInput;
  leg: "outbound" | "return";
  now?: Date;
}): Promise<(CustomerPublicAlternativeTime & { flightLanding: boolean; requiresApproval: boolean }) | null> {
  const { booking, env, leg } = input;
  if (!input.store || !env || booking.isRefundTest || !booking.pickupLabel || !booking.dropoffLabel
    || availabilityResourceForVehicle(booking.vehicle) !== "owner"
    || !(Number(booking.routeDurationMinutes) > 0)) return null;
  const now = input.now ?? new Date(Date.now());
  const asked = parseLondonLocalDateTime(
    String(leg === "return" ? booking.returnDate : booking.tripDate),
    String(leg === "return" ? booking.returnTime : booking.tripTime),
  );
  if (!asked || (leg === "return" && !booking.returnJourney)) return null;
  const original = requestedJourneysFromCustomerBooking(booking);
  if (original.length !== (booking.returnJourney ? 2 : 1)
    || original.some(j => !parseLondonLocalDateTime(j.tripDate, j.tripTime))) return null;
  const index = leg === "return" ? 1 : 0;
  const limit = Date.now() + NEXT_TIME_READ_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), NEXT_TIME_READ_MS); }),
      (async () => {
        const { reservationsMode, listReservationsForMonitoring } = await import("./booking-reservations-wiring");
        if (reservationsMode(env) !== "enforce" || !env.BOOKING_RESERVATIONS) return null;
        // Reuse the payment step's strict input validation, but never call getSmartOpsState:
        // it can save signed-off flags. Missing documents are not evidence of free time.
        const checkedStore = paymentStore(input.store!);
        // The normal diary reader skips missing records and malformed day indexes. A suggestion
        // must not mistake these failures for a free slot. An absent index can be an empty day;
        // a present corrupt index or missing referenced booking is unknown.
        const store = new Proxy(checkedStore, {
          get(target, name) {
            if (name !== "get") return Reflect.get(target, name);
            return async (key: string, ...args: unknown[]) => {
              const value: unknown = await (target.get as (...args: unknown[]) => Promise<unknown>)(key, ...args);
              if (key.startsWith("booking:trip:") && value !== null
                && !(Array.isArray(value) && value.every(ref => typeof ref === "string" && ref.trim()))) {
                throw new Error("incomplete diary index");
              }
              if (key.startsWith("booking:ref:") &&
                (!value || typeof value !== "object" || !("paymentReference" in value)
                  || value.paymentReference !== key.slice("booking:ref:".length)
                  || !("tripDate" in value) || !("tripTime" in value)
                  || !parseLondonLocalDateTime(String(value.tripDate), String(value.tripTime))
                  || ("returnJourney" in value && value.returnJourney === true
                    && (!("returnDate" in value) || !("returnTime" in value)
                      || !parseLondonLocalDateTime(String(value.returnDate), String(value.returnTime)))))) {
                throw new Error("incomplete indexed booking");
              }
              return value;
            };
          },
        }) as KVNamespace;
        const [rawState, rawSettings] = await Promise.all([
          store.get("smart-ops:state", "json"), store.get("booking:settings", "json"),
        ]);
        if (!rawState || !rawSettings || typeof rawState !== "object" || typeof rawSettings !== "object"
          || !("config" in rawState) || !rawState.config || typeof rawState.config !== "object" || Array.isArray(rawState.config)
          || !("minimumBookingNoticeHours" in rawSettings)
          || !("minimumShortNoticeLeadHours" in rawSettings)
          || typeof rawSettings.minimumBookingNoticeHours !== "number"
          || typeof rawSettings.minimumShortNoticeLeadHours !== "number") return null;
        const state = normalizeSmartOpsState(rawState);
        const settings = normalizeBookingSettings(rawSettings as Parameters<typeof normalizeBookingSettings>[0]);
        const start = Math.max(asked.getTime() + 1, now.getTime());
        const end = start + 24 * 60 * 60_000;
        const days = new Set([londonYmd(new Date(start)), londonYmd(new Date(end)),
          ...original.map(j => j.tripDate)]);
        const snapshots = await Promise.all([...days].map(async day => {
          const center = Date.parse(day + "T12:00:00Z");
          if (!Number.isFinite(center)) throw new Error("invalid day");
          const [diary, ledger] = await Promise.all([
            loadOccupied(store, { fromYmd: addDaysYmd(day, -2), toYmd: addDaysYmd(day, 2) }),
            listReservationsForMonitoring(env, center - 2 * 86_400_000, center + 2 * 86_400_000),
          ]);
          if (diary.bookings.length >= 400 || !Array.isArray(ledger.reservations)
            || !Array.isArray(ledger.invalidSources)
            || ledger.reservations.some(r => !r || typeof r.id !== "string" || !r.id.trim() || typeof r.live !== "boolean"
              || (r.live && (typeof r.driver !== "string" || !r.driver.trim() || typeof r.vehicle !== "string" || !r.vehicle.trim()
                || !Number.isFinite(r.startMs) || !Number.isFinite(r.endMs) || r.endMs <= r.startMs
                || (r.driver === OWNER_DRIVER && r.conflict))))
            || ledger.invalidSources.some(r => !r || typeof r.sourceRef !== "string")) {
            throw new Error("incomplete snapshot");
          }
          return { diary, ledger };
        }));
        const occupied = [...new Map(snapshots.flatMap(x => x.diary.occupied).map(j => [j.id, j])).values()];
        const reserved = [...new Map(snapshots.flatMap(x => x.ledger.reservations).filter(r => r.live).map(r => [r.id, r])).values()];
        const activeRefs = new Set(occupied.flatMap(j => [j.id, j.id.replace(/:return$/, "")]));
        if (snapshots.some(x => x.ledger.invalidSources.some(r => activeRefs.has(r.sourceRef)))) return null;
        const ownerVersions = new Set(snapshots.map(x => x.ledger.driverVersions?.[OWNER_DRIVER] ?? 0));
        if (ownerVersions.size !== 1) return null;
        const localProof = new Map<string, { verified: boolean; endMs: number }>();
        const gap = state.config.buffers.sameAirportGapMinutes;
        const periods = filterUnavailablePeriodsForResource(settings.unavailablePeriods, "owner");
        // Five-minute increments, no same-day-only assumption; verify every candidate rather than
        // treating the owner-review bypass or a disabled ledger as proof of availability.
        for (let ms = Math.ceil(start / 300_000) * 300_000; ms <= end && Date.now() < limit; ms += 300_000) {
          const date = londonYmd(new Date(ms)), time = formatLondonClockTime(new Date(ms));
          // Do not advertise a duplicate/ambiguous DST time as a different instant.
          if (parseLondonLocalDateTime(date, time)?.getTime() !== ms) continue;
          const moved = leg === "return" ? { ...booking, returnDate: date, returnTime: time }
            : { ...booking, tripDate: date, tripTime: time };
          const journeys = requestedJourneysFromCustomerBooking(moved);
          const modes = journeys.map(j => classifyPickupLeadWindow(j.tripDate, j.tripTime, now,
            settings.minimumBookingNoticeHours, settings.minimumShortNoticeLeadHours));
          if (modes.some(m => m === "too_soon" || m === "unknown")) continue;
          if (journeys.length === 2 && parseLondonLocalDateTime(journeys[0].tripDate, journeys[0].tripTime)!.getTime() >=
            parseLondonLocalDateTime(journeys[1].tripDate, journeys[1].tripTime)!.getTime()) continue;
          if (evaluateOwnerNoAvailability(moved, periods, now).blocked) continue;
          const claims = occupancyClaimsForBooking(moved as never, { reference: "next-time" })
            .map(c => ({ ...c, sameAirportGapMinutes: gap }));
          if (claims.length !== journeys.length || claims.some(c => c.durationSource === "unknown"
              || reserved.some(r => competes(r, c))) || (claims.length === 2 && competes(claims[0], claims[1]))) continue;
          if (journeys.some(j => !evaluateSmartAvailability({
            requested: j, occupied: withSingleDriverJobs(occupied, j.tripDate),
            config: state.config, rules: state.rules, exceptions: state.exceptions,
            legacyPeriods: periods, searchAlternatives: false, now,
          }).available)) continue;
          // The same previously confirmed Dublin leg is verified at most once per search.
          // Reapply the local-connection and intervening-ledger checks at each new candidate.
          let positioningFits = true;
          for (const near of nearDublinPositioningLegs(moved, now, state.config.buffers.airportPickupBufferMinutes)) {
            const prior = dublinPriorCandidate(near, occupied);
            if (!prior) { positioningFits = false; break; }
            let proof = localProof.get(prior.job.id);
            if (!proof) {
              const verified = await verifiedDublinPrior(store, env, prior, near, now);
              proof = { verified, endMs: prior.endMs };
              localProof.set(prior.job.id, proof);
            }
            prior.endMs = Math.max(prior.endMs, proof.endMs);
            const ref = prior.job.id.replace(/:return$/, "");
            const ledgerPrior = reserved.find(r => r.driver === OWNER_DRIVER && r.stage === "confirmed"
              && r.paymentReference === ref && r.startMs <= prior.startMs && r.endMs >= prior.endMs && !r.conflict);
            if (!proof.verified || !ledgerPrior || reserved.some(r => r.driver === OWNER_DRIVER
              && r.id !== ledgerPrior.id && r.startMs < near.pickupMs && r.endMs > prior.endMs)
              || !dublinLocalConnectionFits({ leg: near, previous: prior, occupied, config: state.config,
                rules: state.rules, exceptions: state.exceptions, legacyPeriods: periods, now, priorVerified: true })) {
              positioningFits = false; break;
            }
          }
          if (!positioningFits) continue;
          if (Date.now() >= limit) return null;
          const requestOnly = journeys.some(j => Boolean(findRequestOnlyBlockingPeriod(j.tripDate, j.tripTime, periods, now)
            || findRequestOnlySmartBlock({ rules: state.rules, exceptions: state.exceptions, tripDate: j.tripDate, tripTime: j.tripTime })));
          return { tripDate: date, tripTime: time, flightLanding: legStartsAtAirport(journeys[index]),
            requiresApproval: requestOnly || modes.some(m => m === "short_notice") };
        }
        return null;
      })(),
    ]);
  } catch { return null; }
  finally { if (timer) clearTimeout(timer); }
}

/**
 * Customer payment/quote gate. Flag OFF and non-preview → allow.
 * Fail-open on unexpected errors so quoting cannot break. The payment step is refused instead (availability-known.ts).
 */
export async function enforceCustomerSmartAvailabilityGate(input: {
  store?: KVNamespace;
  booking: CustomerBookingAvailabilityInput;
  origin?: string | null;
  previewRequested?: boolean;
  previewWorkerEnforce?: boolean;
  now?: Date;
  /** Existing bounded ledger read only for a possible Dublin local connection. */
  positioningEnv?: ReservationsEnv;
  /** The page's own check: also work out the next time that can be booked, with the reservations read from here. */
  nextTimeFrom?: object;
}): Promise<CustomerSmartAvailabilityGate> {
  const allow: CustomerSmartAvailabilityGate = {
    enforce: false,
    available: true,
    blocked: false,
    customerMessage: null,
    reason: null,
    decision: null,
    alternativeTimes: [],
  };
  // Check the physical lead before the generic short-notice request bypass and even if the optional
  // conflict display is off. Only new Dublin owner-car pickups are affected.
  const positioning = input.positioningEnv ? await newDublinPositioningGate(input) : null;
  if (positioning) return positioning;
  if (!input.store) return allow;
  try {
    const state = await getSmartOpsState(input.store);
    const enforce = shouldEnforceCustomerSmartAvailability({
      smartAvailabilityFlag: state.config.flags.smartAvailability === true,
      origin: input.origin,
      previewRequested: input.previewRequested === true,
      previewWorkerEnforce: input.previewWorkerEnforce === true,
    });
    if (!enforce) return allow;
    const settings = await getBookingSettings(input.store);
    const tripDate = String(input.booking.tripDate || "");
    const { occupied } = await loadOccupied(input.store, {
      fromYmd: addDaysYmd(tripDate || londonYmd(), -3),
      toYmd: addDaysYmd(tripDate || londonYmd(), 3),
    });
    const decide = (more: Pick<Parameters<typeof decideCustomerSmartAvailabilityGate>[0], "findNextTime" | "fitsReservations"> = {}) => decideCustomerSmartAvailabilityGate({
      enforce: true,
      booking: input.booking,
      // On a day the owner is the only driver, his Business Class jobs take his Saloon and Estate time (22 Dec 2026).
      occupied: withSingleDriverJobs(occupied, tripDate),
      rules: state.rules,
      exceptions: state.exceptions,
      legacyPeriods: settings.unavailablePeriods,
      noticeHours: settings.minimumBookingNoticeHours,
      config: state.config,
      offerAlternatives: shouldOfferCustomerAlternativeTimes({
        alternativeTimeSuggestionsFlag: state.config.flags.alternativeTimeSuggestions === true,
        origin: input.origin,
        previewRequested: input.previewRequested === true,
        previewWorkerEnforce: input.previewWorkerEnforce === true,
      }),
      now: input.now,
      ...more,
    });
    const gate = decide();
    if (!gate.blocked || !input.nextTimeFrom) return gate;
    // The page is told the next time that really can be booked: also free of unpaid pages, other jobs he entered himself
    // and anything else already reserved. If those can't be read, no time is promised.
    // Whatever happens here, the time stays refused.
    try {
      const days = [input.booking.tripDate, ...(input.booking.returnJourney ? [input.booking.returnDate] : [])].map((d) => String(d || "")).filter(Boolean);
      const withNext = decide({ findNextTime: true, fitsReservations: await reservationsFit(input.nextTimeFrom, days, state.config.buffers.sameAirportGapMinutes) });
      return withNext.blocked ? withNext : gate;
    } catch {
      return gate;
    }
  } catch (error) {
    refuseIfTakingPayment(input.store, error);
    return allow;
  }
}

/**
 * True when the time clashes with bookings already taken and the owner's booking-clash
 * setting takes it as a request to confirm (instead of blocking it). Fails closed to false.
 */
/**
 * Jobs another driver has ACCEPTED do not take the owner's own time (17 Dec 2026): without this, a booking
 * given to another driver still sent the next customer for that time to the owner for approval. Only the
 * requested day and the days either side are looked up. A failed lookup keeps the job (cautious).
 */
export async function withoutJobsAcceptedByOtherDrivers(store: KVNamespace, occupied: SmartOccupiedJob[], tripDate: string): Promise<SmartOccupiedJob[]> {
  const days = new Set([addDaysYmd(tripDate, -1), tripDate, addDaysYmd(tripDate, 1)]);
  const near = occupied.filter((j) => days.has(String(j.tripDate || "")));
  const refs = [...new Set(near.map((j) => String(j.id || "").replace(/:return$/, "")).filter(Boolean))];
  const elsewhere = new Set<string>();
  // A job the owner accepts through his own driver profile still takes his time (18 Dec 2026). If that can't be
  // worked out, the job is kept (cautious), like a failed lookup.
  const { createOwnerDriverCheck, identityOfTrackingJob } = await import("./owner-driver-identity");
  const ownersOwn = createOwnerDriverCheck(store);
  for (const ref of refs.slice(0, 40)) {
    try {
      const { findTrackingJobsByPaymentReference } = await import("./tracking-store");
      for (const t of await findTrackingJobsByPaymentReference(store, ref, [...days])) {
        if (t.assignmentStatus === "accepted" && t.assignedDriverName?.trim() && !(await ownersOwn(identityOfTrackingJob(t)).catch(() => true)))
          elsewhere.add(`${ref}:${t.journeyLeg === "return" ? "return" : "outbound"}`);
      }
    } catch {
      // keep the job
    }
  }
  if (!elsewhere.size) return occupied;
  return occupied.filter((j) => {
    const ref = String(j.id || "").replace(/:return$/, "");
    return !elsewhere.has(`${ref}:${j.leg === "return" ? "return" : "outbound"}`);
  });
}

export async function bookingClashNeedsRequest(
  store: KVNamespace,
  booking: CustomerBookingAvailabilityInput,
  now = new Date(),
): Promise<boolean> {
  try {
    const state = await getSmartOpsState(store);
    if (state.config.flags.smartAvailability !== true) return false;
    // Only the "request" setting can take a clash as a request (decideCustomerSmartAvailabilityGate), so with "block" the
    // answer is no without looking anything up.
    if (state.config.bookingClash?.whenFull === "block") return false;
    const tripDate = String(booking.tripDate || "");
    if (!tripDate) return false;
    const settings = await getBookingSettings(store);
    const loaded = await loadOccupied(store, {
      fromYmd: addDaysYmd(tripDate, -3),
      toYmd: addDaysYmd(tripDate, 3),
    });
    const occupied = withSingleDriverJobs(loaded.occupied, tripDate);
    const gate = decideCustomerSmartAvailabilityGate({
      enforce: true,
      booking,
      occupied: await withoutJobsAcceptedByOtherDrivers(store, occupied, tripDate),
      rules: state.rules,
      exceptions: state.exceptions,
      legacyPeriods: settings.unavailablePeriods,
      noticeHours: settings.minimumBookingNoticeHours,
      config: state.config,
      offerAlternatives: false,
      now,
    });
    return gate.requestOnly === true;
  } catch (error) {
    refuseIfTakingPayment(store, error);
    return false;
  }
}

export function customerSmartAvailabilityPreviewRequested(request: Request): boolean {
  return previewRequestedFromRequest({
    headers: request.headers,
    url: request.url,
  });
}

export function isOwnerSmartOpsPath(pathname: string): boolean {
  return (
    pathname === "/owner/smart-ops" ||
    pathname === "/api/owner/smart-ops" ||
    pathname === "/owner/smart-ops/evaluate" ||
    pathname === "/api/owner/smart-ops/evaluate" ||
    pathname === "/owner/smart-ops/calendar" ||
    pathname === "/api/owner/smart-ops/calendar" ||
    pathname === "/owner/smart-ops/empty-legs" ||
    pathname === "/api/owner/smart-ops/empty-legs" ||
    pathname === "/owner/smart-ops/shadow" ||
    pathname === "/api/owner/smart-ops/shadow"
  );
}

export async function handleOwnerGetSmartOps(request: Request, env: SmartOpsEnv) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const state = await getSmartOpsState(env.TRACKING_STORE);
  const shadow = await listSmartShadowRecords(env.TRACKING_STORE);
  return { ok: true, state, shadow };
}

export async function handleOwnerSaveSmartOps(
  request: Request,
  env: SmartOpsEnv,
  body: Record<string, unknown>,
) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const current = await getSmartOpsState(env.TRACKING_STORE);
  const action = String(body.action || "save_config");

  if (action === "save_config") {
    const incoming = body.config && typeof body.config === "object" ? body.config : {};
    const incomingFlags =
      incoming && typeof incoming === "object" && "flags" in incoming && incoming.flags && typeof incoming.flags === "object"
        ? (incoming.flags as Record<string, unknown>)
        : {};
    const config = normalizeSmartOpsConfig({
      ...current.config,
      ...incoming,
      // A buffer the page didn't send keeps its saved value.
      buffers: { ...current.config.buffers, ...((incoming as { buffers?: object }).buffers ?? {}) },
      flags: {
        ...current.config.flags,
        ...incomingFlags,
        // Signed-off customer flags. Owner Test Tool still evaluates fully.
        smartAvailability: true,
        alternativeTimeSuggestions: true,
        smartReturnPricing: false,
        returnCorridorMatching: false,
        backupDriverCapacity: false,
        shadowMode: true,
      },
      updatedAt: new Date().toISOString(),
    });
    // The reservation ledger decides at checkout with its own copy of this gap, so it is told first: if it can't be, nothing
    // is saved and the two protections never work to different gaps.
    const askedGap = (incoming as { buffers?: { sameAirportGapMinutes?: unknown } }).buffers?.sameAirportGapMinutes;
    if (askedGap !== undefined && askedGap !== config.buffers.sameAirportGapMinutes) return { error: "Choose one of the listed same-airport gaps.", status: 400 };
    if (askedGap !== undefined) {
      const changed = config.buffers.sameAirportGapMinutes !== current.config.buffers.sameAirportGapMinutes;
      const { saveSameAirportGap } = await import("./booking-reservations-wiring");
      // Sent again when unchanged, to put right a save that only half landed; another setting never waits for it.
      if (!(await saveSameAirportGap(env as never, config.buffers.sameAirportGapMinutes)) && changed)
        return { error: "Not saved: the booking protection could not be reached. Please try again in a minute.", status: 503 };
    }
    const state = await saveSmartOpsState(env.TRACKING_STORE, { ...current, config });
    const triedUnsignedOn =
      incomingFlags.smartReturnPricing === true ||
      incomingFlags.returnCorridorMatching === true ||
      incomingFlags.backupDriverCapacity === true;
    const triedSignedOffOff =
      incomingFlags.smartAvailability === false ||
      incomingFlags.alternativeTimeSuggestions === false;
    return {
      ok: true,
      state,
      locked:
        triedUnsignedOn || triedSignedOffOff || incomingFlags.shadowMode === false
          ? "Smart Availability and Alternative Times stay ON. Smart Return, corridor matching and backup capacity stay OFF. Shadow mode stays ON."
          : undefined,
    };
  }

  if (action === "quick_block") {
    if (body.kind === "until") {
      const rule = buildUntilAvailableRule(String(body.endLocal || ""));
      if (!rule) {
        return {
          error: "Choose a time after now. Overnight times need tomorrow’s date.",
          status: 400,
        };
      }
      const state = await saveSmartOpsState(env.TRACKING_STORE, {
        ...current,
        rules: [...current.rules, rule],
      });
      return { ok: true, state, rule };
    }
    const kind = body.kind === "rest_of_today" || body.kind === "whole_day" ? body.kind : "hours";
    const hours = Number(body.hours) || 1;
    const rule = buildQuickBlockRule(kind, hours);
    if (!rule) return { error: "Could not create that unavailable period", status: 400 };
    const state = await saveSmartOpsState(env.TRACKING_STORE, {
      ...current,
      rules: [...current.rules, rule],
    });
    return { ok: true, state, rule };
  }

  if (action === "available_now") {
    const rules = clearActiveQuickBlocks(current.rules, new Date());
    const state = await saveSmartOpsState(env.TRACKING_STORE, { ...current, rules });
    return { ok: true, state };
  }

  if (action === "save_rule") {
    const rule = normalizeSmartAvailabilityRule(body.rule as Partial<SmartAvailabilityRule>);
    if (!rule) return { error: "Invalid availability rule", status: 400 };
    const exists = current.rules.some((item) => item.id === rule.id);
    const rules = exists
      ? current.rules.map((item) => (item.id === rule.id ? rule : item))
      : [...current.rules, rule];
    const state = await saveSmartOpsState(env.TRACKING_STORE, { ...current, rules });
    return { ok: true, state, rule };
  }

  if (action === "delete_rule") {
    const id = String(body.id || "").trim();
    const state = await saveSmartOpsState(env.TRACKING_STORE, {
      ...current,
      rules: current.rules.filter((rule) => rule.id !== id),
      exceptions: current.exceptions.filter((item) => item.ruleId !== id),
    });
    return { ok: true, state };
  }

  if (action === "toggle_rule") {
    const id = String(body.id || "").trim();
    const state = await saveSmartOpsState(env.TRACKING_STORE, {
      ...current,
      rules: current.rules.map((rule) =>
        rule.id === id ? { ...rule, enabled: !rule.enabled, updatedAt: new Date().toISOString() } : rule,
      ),
    });
    return { ok: true, state };
  }

  if (action === "save_exception") {
    const exception = normalizeSmartAvailabilityException({
      ...(body.exception as Partial<SmartAvailabilityException>),
      id: (body.exception as { id?: string } | undefined)?.id || generateSmartRuleId("ex"),
    });
    if (!exception) return { error: "Invalid exception", status: 400 };
    const exists = current.exceptions.some((item) => item.id === exception.id);
    const exceptions = exists
      ? current.exceptions.map((item) => (item.id === exception.id ? exception : item))
      : [...current.exceptions, exception];
    const state = await saveSmartOpsState(env.TRACKING_STORE, { ...current, exceptions });
    return { ok: true, state, exception };
  }

  if (action === "delete_exception") {
    const id = String(body.id || "").trim();
    const state = await saveSmartOpsState(env.TRACKING_STORE, {
      ...current,
      exceptions: current.exceptions.filter((item) => item.id !== id),
    });
    return { ok: true, state };
  }

  if (action === "reassess_link") {
    const parentId = String(body.parentBookingId || "").trim();
    const automatic = await reassessSmartReturnsForCancelledParent(env.TRACKING_STORE, parentId);
    const refreshed = await getSmartOpsState(env.TRACKING_STORE);
    const flagged = refreshed.links
      .filter((link) => link.parentBookingId === parentId)
      .map((link) => ({
        link,
        reassessment: reassessSmartReturnAfterParentCancel({
          confirmedLinkedFareGbp: link.linkedFareGbp,
          standaloneMinGbp: link.standaloneMinGbp,
        }),
      }));
    return { ok: true, state: refreshed, flagged, automatic };
  }

  return { error: "Unknown action", status: 400 };
}

export async function handleOwnerEvaluateSmartOps(
  request: Request,
  env: SmartOpsEnv,
  body: Record<string, unknown>,
) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const state = await getSmartOpsState(env.TRACKING_STORE);
  const settings = await getBookingSettings(env.TRACKING_STORE);
  const tripDate = String(body.tripDate || londonYmd());
  const { occupied, parents } = await loadOccupied(env.TRACKING_STORE, {
    fromYmd: addDaysYmd(tripDate, -3),
    toYmd: addDaysYmd(tripDate, 3),
  });
  const requested = {
    pickupLabel: String(body.pickupLabel || ""),
    dropoffLabel: String(body.dropoffLabel || ""),
    tripDate,
    tripTime: String(body.tripTime || ""),
    vehicle: String(body.vehicle || "Saloon"),
    airportCode: body.airportCode ? String(body.airportCode) : null,
    isFromAirport: body.isFromAirport === true,
    durationMinutes: Number(body.durationMinutes) || undefined,
    pickup:
      Number.isFinite(Number(body.pickupLat)) && Number.isFinite(Number(body.pickupLng))
        ? { lat: Number(body.pickupLat), lng: Number(body.pickupLng) }
        : undefined,
    dropoff:
      Number.isFinite(Number(body.dropoffLat)) && Number.isFinite(Number(body.dropoffLng))
        ? { lat: Number(body.dropoffLat), lng: Number(body.dropoffLng) }
        : undefined,
  };
  const config: SmartOpsConfig = state.config;
  const availability = evaluateSmartAvailability({
    requested,
    occupied,
    rules: state.rules,
    exceptions: state.exceptions,
    legacyPeriods: settings.unavailablePeriods,
    config,
    ownerOverride: body.ownerOverride === true,
  });
  const smartReturn = evaluateSmartReturn({
    request: {
      ...requested,
      normalJourneyFareGbp: Number(body.normalJourneyFareGbp) || 0,
      airportFixedCostsGbp: Number(body.airportFixedCostsGbp) || 0,
      airportAccessChargeGbp: Number(body.airportAccessChargeGbp) || 0,
    },
    parents,
    config,
    forceEnabled: true,
    estatePremiumGbp: await configuredEstatePremiumGbp(env.TRACKING_STORE),
  });
  const previous = occupied.find((job) => job.id === availability.diagnostics.previousBookingId);
  const next = occupied.find((job) => job.id === availability.diagnostics.nextBookingId);
  return {
    ok: true,
    availability,
    smartReturn,
    occupiedCount: occupied.length,
    occupiedJobs: occupied,
    customerMessage: customerAvailabilityMessage(availability, requested.tripTime),
    diagnostics: {
      requestedPickup: availability.diagnostics.requestedPickupLocal,
      estimatedJourneyDuration: availability.diagnostics.estimatedJourneyDurationMinutes,
      estimatedCompletion: availability.diagnostics.estimatedCompletionLocal,
      operationalBuffer: availability.bufferMinutes,
      minTurnaround: availability.diagnostics.minTurnaroundMinutes,
      expectedFinishingLocation: availability.diagnostics.expectedFinishingLocation,
      previousBooking: previous
        ? { id: previous.id, tripDate: previous.tripDate, tripTime: previous.tripTime, label: `${previous.pickupLabel} → ${previous.dropoffLabel}` }
        : null,
      previousBookingPickupLocal: availability.diagnostics.previousBookingPickupLocal,
      previousBookingTripDate: availability.diagnostics.previousBookingTripDate,
      previousBookingTripTime: availability.diagnostics.previousBookingTripTime,
      previousBookingDurationMinutes: availability.diagnostics.previousBookingDurationMinutes,
      previousBookingCompletionLocal: availability.diagnostics.previousBookingCompletionLocal,
      previousBookingDestination: availability.diagnostics.previousBookingDestination,
      previousBookingOperationalEndLocal: availability.diagnostics.previousBookingOperationalEndLocal,
      previousPositioningNeededMinutes: availability.diagnostics.previousPositioningNeededMinutes,
      earliestReadyAfterPreviousLocal: availability.diagnostics.earliestReadyAfterPreviousLocal,
      earliestBookablePassengerLocal: availability.diagnostics.earliestBookablePassengerLocal,
      proposedAirportBufferMinutes: availability.diagnostics.proposedAirportBufferMinutes,
      proposedOnSiteDeadlineLocal: availability.diagnostics.proposedOnSiteDeadlineLocal,
      conflictBookingId: availability.diagnostics.conflictBookingId,
      conflictKind: availability.diagnostics.conflictKind,
      conflictSummary: availability.diagnostics.conflictSummary,
      nextBooking: next
        ? { id: next.id, tripDate: next.tripDate, tripTime: next.tripTime, label: `${next.pickupLabel} → ${next.dropoffLabel}` }
        : null,
      previousPositioningMinutes: availability.diagnostics.previousPositioningMinutes,
      nextPositioningMinutes: availability.diagnostics.nextPositioningMinutes,
      positioningMinutes: availability.diagnostics.positioningMinutes,
      positioningFrom: availability.diagnostics.positioningFromLabel,
      positioningTo: availability.diagnostics.positioningToLabel,
      positioningFromCoords: availability.diagnostics.positioningFromCoords,
      positioningToCoords: availability.diagnostics.positioningToCoords,
      positioningCoordsKnown: availability.diagnostics.positioningCoordsKnown,
      positioningTravelMinutes: availability.diagnostics.positioningTravelMinutes,
      positioningNeededMinutes: availability.diagnostics.positioningNeededMinutes,
      positioningGapMinutes: availability.diagnostics.positioningGapMinutes,
      earliestReadyLocal: availability.diagnostics.earliestReadyLocal,
      nextPickupLocal: availability.diagnostics.nextPickupLocal,
      nextBookingTripDate: availability.diagnostics.nextBookingTripDate,
      nextBookingTripTime: availability.diagnostics.nextBookingTripTime,
      nextBookingResolvedLocal: availability.diagnostics.nextBookingResolvedLocal,
      proposedPickupResolvedLocal: availability.diagnostics.proposedPickupResolvedLocal,
      proposedCompletionResolvedLocal: availability.diagnostics.proposedCompletionResolvedLocal,
      comparisonFromLocal: availability.diagnostics.comparisonFromLocal,
      comparisonToLocal: availability.diagnostics.comparisonToLocal,
      sameCalendarDayAsNext: availability.diagnostics.sameCalendarDayAsNext,
      blockedTimeOverlap: availability.diagnostics.blockedTimeOverlap,
      blockingInterval: availability.diagnostics.blockingInterval,
      available: availability.available,
      reason: availability.reason,
      alternativeReason: availability.alternativeReason,
      suggestedAlternatives: availability.alternatives,
      normalFare: Number(body.normalJourneyFareGbp) || 0,
      smartReturnEligible: smartReturn.eligible,
      smartReturnParent: smartReturn.parentBookingId || null,
      smartReturnFare: smartReturn.finalSmartFareGbp,
      saving: smartReturn.savingGbp,
      returnRouteDeviation: smartReturn.deviationMiles,
    },
    config,
    customerFacingFlagsOff: {
      smartAvailability: config.flags.smartAvailability,
      alternativeTimeSuggestions: config.flags.alternativeTimeSuggestions,
      smartReturnPricing: config.flags.smartReturnPricing,
    },
  };
}

/**
 * Read-only Empty Legs preview for the Owner portal.
 * Never unlocks Smart Return flags, never writes pricing, never mutates bookings.
 */
export async function handleOwnerEmptyLegsPreview(request: Request, env: SmartOpsEnv) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const url = new URL(request.url);
  const from = url.searchParams.get("from") || londonYmd();
  const to = url.searchParams.get("to") || addDaysYmd(from, 21);
  const range = validateEmptyLegsPreviewDateRange(from, to);
  if (!range.ok) {
    return { error: range.error, status: 400 };
  }
  const format = String(url.searchParams.get("format") || "json").toLowerCase();
  const state = await getSmartOpsState(env.TRACKING_STORE);
  const shadow = await listSmartShadowRecords(env.TRACKING_STORE);
  const { occupied, parents, bookings } = await loadOccupied(env.TRACKING_STORE, {
    fromYmd: addDaysYmd(range.fromYmd, -1),
    toYmd: addDaysYmd(range.toYmd, 1),
  });
  const emptyRunSettings = await emptyRunSettingsForOwnerReport(env.TRACKING_STORE);
  // Diary mode: with the operating base the table lists only journeys the car really makes
  // empty (home to a pickup, a drop-off back home). The base is used for distances and is
  // never sent to the browser.
  const report = buildEmptyLegsPreviewReport({
    parents,
    occupied,
    liveConfig: state.config,
    shadow,
    fromYmd: range.fromYmd,
    toYmd: range.toYmd,
    estatePremiumGbp: await configuredEstatePremiumGbp(env.TRACKING_STORE),
    base: OPERATING_BASE,
    legs: bookings.flatMap(emptyLegSourceJobsFromBooking),
    emptyRunSettings,
    discountedBookings: bookings
      .map(emptyRunDiscountedBookingFromRecord)
      .filter((item): item is EmptyLegDiscountedBooking => item != null),
  });

  if (format === "csv") {
    return {
      ok: true as const,
      csv: emptyLegsPreviewCsv(report),
      filename: `empty-legs-preview-${range.fromYmd}-to-${range.toYmd}.csv`,
      assumptions: EMPTY_LEGS_PREVIEW_ASSUMPTIONS,
      liveSmartReturnPricing: report.liveSmartReturnPricing,
      liveReturnCorridorMatching: report.liveReturnCorridorMatching,
    };
  }

  return {
    ok: true as const,
    report,
    /** Explicit safety mirror for the UI banner: this table never switches a discount on. */
    discountsActive: false,
    unlockBlocked: true,
    /** Whether the live Empty Run discount (the switch above the table) is on. */
    emptyRunDiscountLive: emptyRunSettings.enabled,
    message: `Read-only: nothing here changes a price. Fares shown are estimates under the live Empty Run rule (${emptyRunSettings.maxDiscountPercent}% off, never below £${emptyRunSettings.minFareGbp}); the real price is worked out when a customer asks.`,
  };
}

export async function handleOwnerSmartOpsCalendar(request: Request, env: SmartOpsEnv) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const url = new URL(request.url);
  const from = url.searchParams.get("from") || londonYmd();
  const to = url.searchParams.get("to") || addDaysYmd(from, 6);
  const state = await getSmartOpsState(env.TRACKING_STORE);
  const settings = await getBookingSettings(env.TRACKING_STORE);
  const { occupied, parents } = await loadOccupied(env.TRACKING_STORE, {
    fromYmd: addDaysYmd(from, -1),
    toYmd: addDaysYmd(to, 1),
  });
  const intervalWindow = {
    rules: state.rules,
    exceptions: state.exceptions,
    fromYmd: from,
    toYmd: to,
    // The owner's own blocks: a 7-Seater or Business Class block is not his unavailable time.
    legacyPeriods: filterUnavailablePeriodsForResource(settings.unavailablePeriods, "owner"),
  };
  const hardIntervals = expandSmartAvailabilityIntervals({
    ...intervalWindow,
    include: "hard" as const,
  });
  const requestOnlyIntervals = expandSmartAvailabilityIntervals({
    ...intervalWindow,
    include: "request_only" as const,
  });
  const intervals = [
    ...hardIntervals.map((interval) => ({ ...interval, status: "unavailable" as const })),
    ...requestOnlyIntervals.map((interval) => ({ ...interval, status: "request_only" as const })),
  ];
  const bookings = occupied
    .filter((job) => job.tripDate >= from && job.tripDate <= to)
    .map((job) => ({
      id: job.id,
      tripDate: job.tripDate,
      tripTime: job.tripTime,
      status: "booked" as const,
    }));
  return {
    ok: true,
    from,
    to,
    bookings,
    unavailable: intervals.map((interval) => ({
      ruleId: interval.ruleId,
      startLocal: interval.startLocal,
      endLocal: interval.endLocal,
      recurring: interval.recurring,
      status: interval.status,
    })),
    opportunities: state.config.flags.shadowMode
      ? parents
          .filter((parent) => parent.tripDate >= addDaysYmd(from, -1) && parent.tripDate <= to)
          .slice(0, 12)
          .map((parent) => ({
            parentId: parent.id,
            tripDate: parent.tripDate,
            tripTime: parent.tripTime,
            status: "return_opportunity" as const,
          }))
      : [],
  };
}

export async function recordQuoteShadowSafely(input: {
  store?: KVNamespace;
  requested: {
    pickupLabel: string;
    dropoffLabel: string;
    tripDate: string;
    tripTime: string;
    vehicle?: string | null;
    airportCode?: string | null;
    isFromAirport?: boolean | null;
    durationMinutes?: number;
  };
  liveQuoted: boolean;
  liveAmountGbp?: number;
}): Promise<void> {
  if (!input.store) return;
  try {
    const state = await getSmartOpsState(input.store);
    if (!state.config.flags.shadowMode) return;
    const settings = await getBookingSettings(input.store);
    const requestedDate = input.requested.tripDate || londonYmd();
    const { occupied, parents } = await loadOccupied(input.store, {
      fromYmd: addDaysYmd(requestedDate, -3),
      toYmd: addDaysYmd(requestedDate, 3),
    });
    const record = evaluateSmartOpsShadow({
      requested: input.requested,
      occupied,
      parents,
      rules: state.rules,
      exceptions: state.exceptions,
      legacyPeriods: settings.unavailablePeriods,
      config: state.config,
      liveQuoted: input.liveQuoted,
      liveAmountGbp: input.liveAmountGbp,
      normalJourneyFareGbp: input.liveAmountGbp,
      estatePremiumGbp: await configuredEstatePremiumGbp(input.store),
    });
    await appendSmartShadowRecord(input.store, record);
  } catch {
    // Fail-open: shadow must never break the live quote.
  }
}
