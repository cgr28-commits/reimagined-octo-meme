/**
 * Owner Smart Availability / Smart Return APIs.
 * Customer quote responses are never rewritten here.
 */

import { availabilityErrorForOwner, availabilityFailsClosed, AvailabilitySettingsUnreadableError, confirmAvailability, keepAvailabilityMirror, readAvailabilityReview, type AvailabilityRecord, type AvailabilityReview } from "./availability-settings-read";
import { withSingleDriverJobs } from "../shared/event-instant-booking";
import { filterUnavailablePeriodsForResource } from "../shared/availability-resource";
import { ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { getOwnerPricingSettings } from "./owner-pricing-store";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { listPaidBookingsForTripRange } from "./paid-booking-store";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { addDaysYmd, londonYmd } from "../shared/upcoming-jobs";
import {
  normalizeSmartOpsConfig,
  type SmartOpsConfig,
} from "../shared/smart-ops-config";
import {
  buildQuickBlockRule,
  buildUntilAvailableRule,
  clearActiveQuickBlocks,
  expandSmartAvailabilityIntervals,
  generateSmartRuleId,
  normalizeSmartAvailabilityException,
  normalizeSmartAvailabilityRule,
  type SmartAvailabilityException,
  type SmartAvailabilityRule,
  compactUnavailableRuleLabel,
  selectActiveUnavailableRules,
  smartAvailabilityEffect,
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
  shouldEnforceCustomerSmartAvailability,
  shouldOfferCustomerAlternativeTimes,
  type CustomerBookingAvailabilityInput,
  type CustomerSmartAvailabilityGate,
} from "../shared/customer-smart-availability";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { competes } from "../shared/booking-reservations";
import { getBookingSettings, normalizeBookingSettings } from "./booking-settings-store";
import { formatUnavailablePeriodRangeLabel, listActiveUnavailablePeriods, type UnavailablePeriod } from "../shared/booking-notice";
import {
  appendSmartShadowRecord,
  getSmartOpsState,
  listSmartShadowRecords,
  reassessSmartReturnsForCancelledParent,
  saveSmartOpsState,
  normalizeSmartOpsState,
  type SmartOpsState,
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

/**
 * Customer payment/quote gate. Flag OFF and non-preview → allow.
 * If the owner's rules, his saved periods or his diary are not known, the answer is `unchecked`: the payment
 * step refuses and can be tried again, no other times are offered, and the quote page still shows the price.
 */
export async function enforceCustomerSmartAvailabilityGate(input: {
  store?: KVNamespace;
  booking: CustomerBookingAvailabilityInput;
  origin?: string | null;
  previewRequested?: boolean;
  previewWorkerEnforce?: boolean;
  now?: Date;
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
    // His settings, not known: never "available". Anything else (his diary, for example) is not known either.
    if (error instanceof AvailabilitySettingsUnreadableError) return { ...allow, unchecked: true };
    console.warn(JSON.stringify({ event: "availability_check_failed", error: error instanceof Error ? error.message : String(error) }));
    return availabilityFailsClosed(input.store) ? { ...allow, unchecked: true } : allow;
  }
}

/**
 * True when the time clashes with bookings already taken and the owner's booking-clash
 * setting takes it as a request to confirm (instead of blocking it). Throws when it cannot be worked out.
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
    // Not knowing his settings or his diary is not "no": the caller stops instead of booking without asking him.
    if (error instanceof AvailabilitySettingsUnreadableError) throw error;
    console.warn(JSON.stringify({ event: "booking_clash_check_failed", error: error instanceof Error ? error.message : String(error) }));
    if (!availabilityFailsClosed(store)) return false;
    throw new AvailabilitySettingsUnreadableError("diary");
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
  await keepAvailabilityMirror(env.TRACKING_STORE);
  let state: SmartOpsState;
  try {
    state = await getSmartOpsState(env.TRACKING_STORE, "latest");
  } catch (error) {
    const said = availabilityErrorForOwner(error, false);
    if (said) return said;
    throw error;
  }
  const shadow = await listSmartShadowRecords(env.TRACKING_STORE);
  // "unavailable": it could not be told whether he has something to confirm. The page then offers no confirmation.
  const review = await readAvailabilityReview(env.TRACKING_STORE, describeForReview).catch(() => "unavailable" as const);
  return { ok: true, state, shadow, review };
}

const reviewSettings = (value: unknown) => normalizeBookingSettings({ updatedAt: "", ...(value as object) });

/** Everything he confirms, in words: his blocks and periods still to come, and his booking settings. For his eyes only. */
function describeForReview(now: Record<AvailabilityRecord, unknown>, before: Partial<Record<AvailabilityRecord, unknown>>): Pick<AvailabilityReview, "blocks" | "settings" | "missing"> {
  const today = londonYmd();
  const effect = (r: SmartAvailabilityRule) => `${compactUnavailableRuleLabel(r, today)}${smartAvailabilityEffect(r) === "request_only" ? " (requests only)" : ""}`;
  const period = (p: UnavailablePeriod) =>
    `${formatUnavailablePeriodRangeLabel(p)}${p.mode === "request_only" ? " (requests only)" : ""}${p.resource === "minibus" ? " (7-Seater)" : p.resource === "executive" ? " (Business Class)" : ""}`;
  const rules = (v: unknown) => selectActiveUnavailableRules(normalizeSmartOpsState(v).rules);
  const periods = (v: unknown) => listActiveUnavailablePeriods(reviewSettings(v).unavailablePeriods);
  const state = normalizeSmartOpsState(now["smart-ops:state"]);
  const s = reviewSettings(now["booking:settings"]);
  const kept = new Set([...rules(now["smart-ops:state"]).map((r) => r.id), ...periods(now["booking:settings"]).map((p) => p.id)]);
  const minutes = (n: number) => `${n} minutes`;
  const hours = (n: number) => `${n} ${n === 1 ? "hour" : "hours"}`;
  const onOff = (on: boolean) => (on ? "On" : "Off");
  return {
    blocks: [...rules(now["smart-ops:state"]).map(effect), ...periods(now["booking:settings"]).map(period)],
    missing: [
      ...rules(before["smart-ops:state"]).filter((r) => !kept.has(r.id)).map(effect),
      ...periods(before["booking:settings"]).filter((p) => !kept.has(p.id)).map(period),
    ],
    settings: [
      ["Booking notice", hours(s.minimumBookingNoticeHours)],
      ["7-Seater notice", hours(s.minibusMinimumBookingNoticeHours)],
      ["Shortest notice for a request", hours(s.minimumShortNoticeLeadHours)],
      ["Your time to answer a request", hours(s.shortNoticeConfirmationWindowHours)],
      ["Customer’s time to pay", minutes(s.customerPaymentWindowMinutes)],
      ["Morning start", s.ownerMorningStartTime],
      ["Same-airport gap", minutes(state.config.buffers.sameAirportGapMinutes)],
      ["When a time clashes", state.config.bookingClash.whenFull === "block" ? "Refuse" : "Ask you"],
      ["Bookings at the same time", String(state.config.bookingClash.maxAtSameTime)],
      ["20% deposit by card", onOff(s.cardBalanceDeposit.enabled)],
      ["Deposit and cash", onOff(s.depositCash.enabled)],
      ["Google review requests", onOff(s.postJourneyRequests.googleReviewRequestsEnabled)],
      ["Return offer emails", onOff(Boolean(s.returnOffersEnabledSince))],
    ],
  };
}

export async function handleOwnerSaveSmartOps(...args: Parameters<typeof saveOwnerSmartOps>) {
  try {
    return await saveOwnerSmartOps(...args);
  } catch (error) {
    // Never reported as saved.
    const said = availabilityErrorForOwner(error, true);
    if (said) return said;
    throw error;
  }
}

/**
 * Once the availability record is on: the reservation ledger's copy of the same-airport gap is made the saved one.
 * Also run every five minutes. Only from the confirmed record: while it is not known or not confirmed, the ledger is
 * left alone (and no payment is taken). Never fails.
 */
export async function keepSameAirportGap(env: object): Promise<void> {
  try {
    const store = (env as { TRACKING_STORE?: KVNamespace }).TRACKING_STORE;
    if (!store) return;
    const { readSameAirportGap, saveSameAirportGap } = await import("./booking-reservations-wiring");
    for (let round = 0; round < 3; round += 1) {
      const ledger = await readSameAirportGap(env as never);
      const saved = (await getSmartOpsState(store)).config.buffers.sameAirportGapMinutes;
      if (!availabilityFailsClosed(store) || ledger === null || ledger === saved) return;
      await saveSameAirportGap(env as never, saved);
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "same_airport_gap_check_failed", error: error instanceof Error ? error.message : String(error) }));
  }
}

async function saveOwnerSmartOps(
  request: Request,
  env: SmartOpsEnv,
  body: Record<string, unknown>,
) {
  if (!ownerAuthorized(request, env)) return unauthorized();
  const action = String(body.action || "save_config");

  // He has checked the list on his dashboard (see availability-authority.ts).
  if (action === "confirm_availability") {
    await confirmAvailability(env.TRACKING_STORE, { token: body.token, setAgain: body.setAgain }, describeForReview, (record, shown) =>
      record === "booking:settings" ? reviewSettings(shown) : normalizeSmartOpsState(shown),
    );
    await keepSameAirportGap(env);
    return { ok: true, state: await getSmartOpsState(env.TRACKING_STORE, "latest"), review: null };
  }

  const current = await getSmartOpsState(env.TRACKING_STORE, "latest");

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
    // The reservation ledger decides at checkout with its own copy of this gap. A longer gap is told to the ledger before it
    // is saved, a shorter one after: wherever a save stops, the ledger never allows a tighter turnaround than the saved one.
    const askedGap = (incoming as { buffers?: { sameAirportGapMinutes?: unknown } }).buffers?.sameAirportGapMinutes;
    const gap = config.buffers.sameAirportGapMinutes;
    const gapBefore = current.config.buffers.sameAirportGapMinutes;
    if (askedGap !== undefined && askedGap !== gap) return { error: "Choose one of the listed same-airport gaps.", status: 400 };
    const { readSameAirportGap, saveSameAirportGap } = await import("./booking-reservations-wiring");
    if (askedGap !== undefined) {
      const reached = gap < gapBefore ? await readSameAirportGap(env as never).then(() => true, () => false) : await saveSameAirportGap(env as never, gap);
      // Sent again when unchanged, to put right a save that only half landed; another setting never waits for it.
      if (!reached && gap !== gapBefore) return { error: "Not saved: the booking protection could not be reached. Please try again in a minute.", status: 503 };
    }
    const recordOn = availabilityFailsClosed(env.TRACKING_STORE);
    let state: SmartOpsState;
    try {
      state = await saveSmartOpsState(env.TRACKING_STORE, { ...current, config });
    } catch (error) {
      // Not saved: the ledger goes back to the saved gap. If that can't be read or sent, it keeps the longer one.
      if (askedGap !== undefined && gap > gapBefore) await (recordOn ? keepSameAirportGap(env) : saveSameAirportGap(env as never, gapBefore));
      throw error;
    }
    if (askedGap !== undefined && gap < gapBefore) await saveSameAirportGap(env as never, gap);
    // Two saves at once: the ledger ends with the gap that was saved last.
    if (askedGap !== undefined && recordOn) await keepSameAirportGap(env);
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
    const refreshed = await getSmartOpsState(env.TRACKING_STORE, "latest");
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
  const state = await getSmartOpsState(env.TRACKING_STORE, "latest");
  const settings = await getBookingSettings(env.TRACKING_STORE, "latest");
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
  const state = await getSmartOpsState(env.TRACKING_STORE, "latest");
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
  const state = await getSmartOpsState(env.TRACKING_STORE, "latest");
  const settings = await getBookingSettings(env.TRACKING_STORE, "latest");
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
    const state = await getSmartOpsState(input.store, "mirror");
    if (!state.config.flags.shadowMode) return;
    const settings = await getBookingSettings(input.store, "mirror");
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
