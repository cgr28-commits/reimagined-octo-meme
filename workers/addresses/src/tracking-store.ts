import { ASSIGNMENT_FIELDS } from "./journey-authority";
import {
  buildPickupDateTimeLocal,
  generateTrackingSessionToken,
  generateTrackingToken,
  shouldStoreGpsPoint,
  selectTrackingJobsForRefundMark,
  TRACKING_SESSION_TTL_SECONDS,
  DEFAULT_GPS_HISTORY_TTL_SECONDS,
  type DriverLocationPoint,
  type TrackingJobRecord,
  type TrackingSessionRecord,
} from "../shared/tracking";
import type { PaidBookingDetails } from "../shared/booking-notifications";
import { refundTestIsolationDecoyPaymentReference } from "../shared/refund-test-isolation";
import type { PaidBookingRecord } from "../shared/paid-booking-record";

const JOB_PREFIX = "track:job:";
const DAY_INDEX_PREFIX = "track:day:";
const REF_INDEX_PREFIX = "track:ref:";
const DRIVER_HISTORY_PREFIX = "track:driver-history:";
const SESSION_PREFIX = "track:session:";
/** Job / day-index / payment-ref index retention (seconds). */
export const TRACKING_JOB_TTL_SECONDS = 60 * 60 * 24 * 45;
const DAY_INDEX_TTL = TRACKING_JOB_TTL_SECONDS;
/** Retain driver GPS audit trail — default ~400 days; overridable via env helper. */
const DRIVER_HISTORY_TTL = DEFAULT_GPS_HISTORY_TTL_SECONDS;
const PAYMENT_REF_SEARCH_DAYS_BACK = 45;
const PAYMENT_REF_SEARCH_DAYS_AHEAD = 60;

function jobKey(token: string): string {
  return `${JOB_PREFIX}${token}`;
}

function dayIndexKey(tripDate: string): string {
  return `${DAY_INDEX_PREFIX}${tripDate}`;
}

function refIndexKey(paymentReference: string): string {
  return `${REF_INDEX_PREFIX}${paymentReference.trim()}`;
}

async function readPaymentReferenceTokens(
  store: KVNamespace,
  paymentReference: string,
): Promise<string[]> {
  const trimmed = paymentReference.trim();
  if (!trimmed) {
    return [];
  }

  const existing = await store.get(refIndexKey(trimmed));
  if (!existing?.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(existing) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((token) => String(token).trim()).filter(Boolean);
    }
  } catch {
    // Legacy single-token string index
  }

  return [existing.trim()];
}

async function indexTrackingJobPaymentReference(
  store: KVNamespace,
  paymentReference: string,
  token: string,
): Promise<void> {
  const trimmed = paymentReference.trim();
  if (!trimmed || !token.trim()) {
    return;
  }

  const tokens = await readPaymentReferenceTokens(store, trimmed);
  // Already indexed — skip rewrite so GPS / status loops do not burn KV writes.
  if (tokens.includes(token)) {
    return;
  }

  tokens.push(token);
  await store.put(refIndexKey(trimmed), JSON.stringify(tokens), {
    expirationTtl: DAY_INDEX_TTL,
  });
}

async function indexTrackingJobOnDay(
  store: KVNamespace,
  tripDate: string,
  token: string,
): Promise<void> {
  const indexKey = dayIndexKey(tripDate);
  const existing = await store.get<string[]>(indexKey, "json");
  const tokens = Array.isArray(existing) ? existing : [];
  if (!tokens.includes(token)) {
    tokens.push(token);
  }
  // Always rewrite so day-index TTL is refreshed (return legs need to survive until travel day).
  await store.put(indexKey, JSON.stringify(tokens), {
    expirationTtl: DAY_INDEX_TTL,
  });
}

export function trackingStoreConfigured(store?: KVNamespace): store is KVNamespace {
  return Boolean(store);
}

type TrackingLegOptions = {
  tripDate: string;
  tripTime: string;
  pickupLabel: string;
  dropoffLabel: string;
  flightNumber?: string;
  isFromAirport?: boolean;
  journeyLeg: "outbound" | "return";
  pairedToken?: string;
};

async function createTrackingLegRecord(
  store: KVNamespace,
  booking: PaidBookingDetails,
  paymentReference: string | undefined,
  leg: TrackingLegOptions,
): Promise<TrackingJobRecord | null> {
  const pickupAt = buildPickupDateTimeLocal(leg.tripDate, leg.tripTime);
  if (!pickupAt) {
    return null;
  }

  const token = generateTrackingToken();
  const record: TrackingJobRecord = {
    token,
    createdAt: new Date().toISOString(),
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    customerMobile: booking.mobileNumber,
    pickupLabel: leg.pickupLabel,
    dropoffLabel: leg.dropoffLabel,
    tripDate: leg.tripDate,
    tripTime: leg.tripTime,
    pickupAt,
    paymentReference,
    journeyLeg: leg.journeyLeg,
    pairedToken: leg.pairedToken,
    sharingActive: false,
    ...(booking.bookingType === "bespoke"
      ? { bookingType: "bespoke" as const, bespokeQuoteReference: booking.bespokeQuoteReference }
      : {}),
  };

  if (booking.isAirportTrip) {
    record.isAirportTrip = true;
    if (booking.airportCode?.trim()) {
      record.airportCode = booking.airportCode.trim().toUpperCase();
    }
    if (typeof leg.isFromAirport === "boolean") {
      record.isFromAirport = leg.isFromAirport;
    } else if (typeof booking.isFromAirport === "boolean") {
      record.isFromAirport = booking.isFromAirport;
    }
    if (leg.flightNumber?.trim()) {
      record.flightNumber = leg.flightNumber.trim().toUpperCase();
    }
  }

  if (booking.termsAcceptedAt?.trim()) {
    record.termsAcceptedAt = booking.termsAcceptedAt.trim();
  }
  if (booking.termsVersion?.trim()) {
    record.termsVersion = booking.termsVersion.trim();
  }

  if (booking.marketingOptIn) {
    record.marketingOptIn = true;
    if (booking.marketingOptInAt?.trim()) {
      record.marketingOptInAt = booking.marketingOptInAt.trim();
    }
    if (booking.marketingConsentVersion?.trim()) {
      record.marketingConsentVersion = booking.marketingConsentVersion.trim();
    }
  }

  await store.put(jobKey(token), JSON.stringify(record), {
    expirationTtl: DAY_INDEX_TTL,
  });
  await indexTrackingJobOnDay(store, leg.tripDate, token);

  if (paymentReference?.trim()) {
    await indexTrackingJobPaymentReference(store, paymentReference, token);
  }

  return record;
}

function isReturnLegJob(job: TrackingJobRecord, booking: PaidBookingDetails): boolean {
  if (job.journeyLeg === "return") {
    return true;
  }
  if (job.journeyLeg === "outbound") {
    return false;
  }
  // Legacy jobs: treat a same-day match on the return date with swapped addresses as return.
  return (
    Boolean(booking.returnDate?.trim()) &&
    job.tripDate === booking.returnDate?.trim() &&
    job.pickupLabel.trim().toLowerCase() === booking.dropoffLabel.trim().toLowerCase()
  );
}

/**
 * Create outbound (+ return) tracking jobs for a paid booking.
 * Idempotent: skips legs that already exist for the payment reference.
 */
export async function createTrackingJobFromBooking(
  store: KVNamespace,
  booking: PaidBookingDetails,
  paymentReference?: string,
): Promise<TrackingJobRecord | null> {
  const paymentRef = paymentReference?.trim() || undefined;
  const existing = paymentRef
    ? await findTrackingJobsByPaymentReference(store, paymentRef)
    : [];

  let outbound =
    existing.find((job) => !isReturnLegJob(job, booking)) ??
    null;

  if (!outbound) {
    outbound = await createTrackingLegRecord(store, booking, paymentRef, {
      tripDate: booking.tripDate,
      tripTime: booking.tripTime,
      pickupLabel: booking.pickupLabel,
      dropoffLabel: booking.dropoffLabel,
      flightNumber: booking.flightNumber,
      isFromAirport: booking.isFromAirport,
      journeyLeg: "outbound",
    });
  } else if (!outbound.journeyLeg) {
    outbound.journeyLeg = "outbound";
    await saveTrackingJob(store, outbound);
  }

  if (!outbound) {
    return null;
  }

  const returnDate = booking.returnDate?.trim() || "";
  const returnTime = booking.returnTime?.trim() || "";
  if (booking.returnJourney && returnDate && returnTime) {
    let returnJob =
      existing.find((job) => isReturnLegJob(job, booking)) ??
      null;

    if (!returnJob) {
      const dayJobs = await listTrackingJobsForDate(store, returnDate);
      // Only adopt an existing day job when paymentReference matches exactly.
      // Never fuzzy-match by customer name / swapped addresses / time — that can
      // wrongly pair two different bookings and let a refund on A mutate B.
      returnJob =
        paymentRef
          ? dayJobs.find((job) => job.paymentReference?.trim() === paymentRef) ?? null
          : null;
    }

    if (!returnJob) {
      const returnIsFromAirport =
        typeof booking.isFromAirport === "boolean" ? !booking.isFromAirport : undefined;
      returnJob = await createTrackingLegRecord(store, booking, paymentRef, {
        tripDate: returnDate,
        tripTime: returnTime,
        pickupLabel: booking.dropoffLabel,
        dropoffLabel: booking.pickupLabel,
        flightNumber: booking.returnFlightNumber || undefined,
        isFromAirport: returnIsFromAirport,
        journeyLeg: "return",
        pairedToken: outbound.token,
      });
    }

    if (returnJob) {
      let dirty = false;
      if (returnJob.journeyLeg !== "return") {
        returnJob.journeyLeg = "return";
        dirty = true;
      }
      if (returnJob.pairedToken !== outbound.token) {
        returnJob.pairedToken = outbound.token;
        dirty = true;
      }
      if (dirty) {
        await saveTrackingJob(store, returnJob);
      }

      if (outbound.pairedToken !== returnJob.token || outbound.journeyLeg !== "outbound") {
        outbound.pairedToken = returnJob.token;
        outbound.journeyLeg = "outbound";
        await saveTrackingJob(store, outbound);
      }
    }
  }

  return outbound;
}

export async function getTrackingJob(
  store: KVNamespace,
  token: string,
): Promise<TrackingJobRecord | null> {
  const record = await store.get<TrackingJobRecord>(jobKey(token), "json");
  if (!record?.token) {
    return null;
  }

  return record;
}

export type SaveTrackingJobOptions = {
  /**
   * When false, skip payment-ref index maintenance (job put only).
   * Use for high-frequency GPS live-pin updates where the token was indexed at create time.
   */
  indexPaymentReference?: boolean;
};

export async function attachCalendarEventIdToTrackingJob(
  store: KVNamespace,
  token: string,
  calendarEventId: string,
): Promise<boolean> {
  const eventId = calendarEventId.trim();
  const job = await getTrackingJob(store, token);
  if (!job || !eventId) return false;
  if (job.calendarEventId?.trim() === eventId) return true;
  await saveTrackingJob(store, { ...job, calendarEventId: eventId });
  return true;
}

/**
 * Many routes read a job, change one thing and save it all back (GPS, reminders, reviews, flights). If a driver was
 * assigned or taken off in between, the newer assignment is kept (#1411). Does nothing until the lock writes versions.
 */
async function keepNewerAssignment(store: KVNamespace, record: TrackingJobRecord): Promise<void> {
  const saved = await getTrackingJob(store, record.token).catch(() => null);
  if (!saved?.assignmentVersion || saved.assignmentVersion <= (record.assignmentVersion ?? 0)) return;
  const from = saved as unknown as Record<string, unknown>;
  const to = record as unknown as Record<string, unknown>;
  for (const key of ASSIGNMENT_FIELDS) {
    if (from[key] === undefined) delete to[key];
    else to[key] = from[key];
  }
  record.assignmentVersion = saved.assignmentVersion;
}

export async function saveTrackingJob(
  store: KVNamespace,
  record: TrackingJobRecord,
  options?: SaveTrackingJobOptions,
): Promise<void> {
  await keepNewerAssignment(store, record);
  await store.put(jobKey(record.token), JSON.stringify(record), {
    expirationTtl: DAY_INDEX_TTL,
  });

  if (options?.indexPaymentReference === false) {
    return;
  }

  if (record.paymentReference?.trim()) {
    await indexTrackingJobPaymentReference(store, record.paymentReference, record.token);
  }
}

export async function reindexTrackingJobDate(
  store: KVNamespace,
  token: string,
  oldDate: string,
  newDate: string,
): Promise<void> {
  if (oldDate === newDate) {
    return;
  }

  const oldTokens = await store.get<string[]>(dayIndexKey(oldDate), "json");
  if (Array.isArray(oldTokens)) {
    const filtered = oldTokens.filter((entry) => entry !== token);
    if (filtered.length === 0) {
      await store.delete(dayIndexKey(oldDate));
    } else {
      await store.put(dayIndexKey(oldDate), JSON.stringify(filtered), {
        expirationTtl: DAY_INDEX_TTL,
      });
    }
  }

  const newTokens = await store.get<string[]>(dayIndexKey(newDate), "json");
  const merged = Array.isArray(newTokens) ? newTokens : [];
  if (!merged.includes(token)) {
    merged.push(token);
    await store.put(dayIndexKey(newDate), JSON.stringify(merged), {
      expirationTtl: DAY_INDEX_TTL,
    });
  }
}

export async function listTrackingJobsForDate(
  store: KVNamespace,
  tripDate: string,
): Promise<TrackingJobRecord[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate)) {
    return [];
  }

  const tokens = await store.get<string[]>(dayIndexKey(tripDate), "json");
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return [];
  }

  const jobs = await Promise.all(tokens.map((token) => getTrackingJob(store, token)));
  return jobs
    .filter((job): job is TrackingJobRecord => Boolean(job))
    .sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
}

function londonDateString(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function shiftDateString(dateStr: string, days: number): string {
  const base = new Date(`${dateStr}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export async function listTrackingJobsForDateRange(
  store: KVNamespace,
  fromDate: string,
  toDate: string,
): Promise<TrackingJobRecord[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    return [];
  }

  if (fromDate > toDate) {
    return [];
  }

  const jobs: TrackingJobRecord[] = [];
  let cursor = fromDate;

  while (cursor <= toDate) {
    const dayJobs = await listTrackingJobsForDate(store, cursor);
    jobs.push(...dayJobs);
    cursor = shiftDateString(cursor, 1);
  }

  return jobs.sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
}

export async function listUpcomingTrackingJobs(
  store: KVNamespace,
  daysAhead = 60,
): Promise<TrackingJobRecord[]> {
  const today = londonDateString(new Date());
  const end = shiftDateString(today, Math.max(0, daysAhead));
  return listTrackingJobsForDateRange(store, today, end);
}

export async function listTrackingJobsForRecentDays(
  store: KVNamespace,
  daysBack: number,
): Promise<TrackingJobRecord[]> {
  const today = londonDateString(new Date());
  const jobs: TrackingJobRecord[] = [];

  for (let offset = 0; offset <= daysBack; offset += 1) {
    const tripDate = shiftDateString(today, -offset);
    const dayJobs = await listTrackingJobsForDate(store, tripDate);
    jobs.push(...dayJobs);
  }

  return jobs;
}

export async function findTrackingJobsByPaymentReference(
  store: KVNamespace,
  paymentReference: string,
  tripDays?: string[] | (() => Promise<TrackingJobRecord[]>),
): Promise<TrackingJobRecord[]> {
  const trimmed = paymentReference.trim();
  if (!trimmed) {
    return [];
  }

  const tokens = await readPaymentReferenceTokens(store, trimmed);
  const fromIndex: TrackingJobRecord[] = [];
  for (const token of tokens) {
    const job = await getTrackingJob(store, token);
    if (job?.paymentReference?.trim() === trimmed) {
      fromIndex.push(job);
    }
  }

  if (fromIndex.length > 0) {
    return fromIndex;
  }

  let jobs: TrackingJobRecord[];
  if (typeof tripDays === "function") {
    // Shared request-wide search (see sharedTrackingSearch): same window and matching as below.
    jobs = await tripDays();
  } else if (tripDays) {
    const dates = [...new Set(tripDays.filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day)))];
    jobs = (await Promise.all(dates.map(day => listTrackingJobsForDate(store, day)))).flat();
  } else {
    const today = londonDateString(new Date());
    const fromDate = shiftDateString(today, -PAYMENT_REF_SEARCH_DAYS_BACK);
    const toDate = shiftDateString(today, PAYMENT_REF_SEARCH_DAYS_AHEAD);
    jobs = await listTrackingJobsForDateRange(store, fromDate, toDate);
  }
  const matches = jobs.filter((job) => job.paymentReference?.trim() === trimmed);

  for (const match of matches) {
    await indexTrackingJobPaymentReference(store, trimmed, match.token);
  }

  return matches;
}

/**
 * The same 45-days-back / 60-days-ahead search that findTrackingJobsByPaymentReference runs when no
 * trip days are given, but run at most once and shared by every booking in one request. Pass the
 * returned function as `tripDays`. It runs only if some booking has no payment-reference index.
 */
export function sharedTrackingSearch(store: KVNamespace): () => Promise<TrackingJobRecord[]> {
  let search: Promise<TrackingJobRecord[]> | undefined;
  return () => {
    if (!search) {
      const today = londonDateString(new Date());
      search = listTrackingJobsForDateRange(
        store,
        shiftDateString(today, -PAYMENT_REF_SEARCH_DAYS_BACK),
        shiftDateString(today, PAYMENT_REF_SEARCH_DAYS_AHEAD),
      );
    }
    return search;
  };
}

export async function findTrackingJobByPaymentReference(
  store: KVNamespace,
  paymentReference: string,
): Promise<TrackingJobRecord | null> {
  const matches = await findTrackingJobsByPaymentReference(store, paymentReference);
  if (matches.length === 0) {
    return null;
  }

  return (
    matches.find((job) => job.journeyLeg !== "return") ??
    matches[0] ??
    null
  );
}

export async function cancelTrackingJob(store: KVNamespace, token: string): Promise<boolean> {
  const record = await getTrackingJob(store, token);
  if (!record) {
    return false;
  }

  await store.delete(jobKey(token));

  if (record.paymentReference?.trim()) {
    const remaining = (await readPaymentReferenceTokens(store, record.paymentReference)).filter(
      (entry) => entry !== token,
    );
    if (remaining.length === 0) {
      await store.delete(refIndexKey(record.paymentReference));
    } else {
      await store.put(refIndexKey(record.paymentReference), JSON.stringify(remaining), {
        expirationTtl: DAY_INDEX_TTL,
      });
    }
  }

  const indexKey = dayIndexKey(record.tripDate);
  const existing = await store.get<string[]>(indexKey, "json");
  if (Array.isArray(existing)) {
    const tokens = existing.filter((entry) => entry !== token);
    if (tokens.length === 0) {
      await store.delete(indexKey);
    } else {
      await store.put(indexKey, JSON.stringify(tokens), {
        expirationTtl: DAY_INDEX_TTL,
      });
    }
  }

  return true;
}

/**
 * The journey is not going ahead: refunded / cancelled, or closed as an unsuccessful pickup. Every
 * follow-up that skips cancelled jobs (reviews, reminders, flight checks, driver pay) skips both.
 */
export function isTrackingJobCancelled(record: TrackingJobRecord): boolean {
  return Boolean(record.refundedAt?.trim()) || Boolean(record.unsuccessfulPickup);
}

export { selectTrackingJobsForRefundMark };

/**
 * Owner-only: attach a tagged tracking job (+ intentional foreign paired decoy)
 * to an isRefundTest paid booking so refund isolation can be verified live.
 *
 * Never fuzzy-matches day jobs. Never adopts or mutates unrelated customer jobs.
 * Decoy uses a synthetic paymentReference that cannot collide with SumUp refs.
 */
export async function ensureRefundTestIsolationTrackingPair(
  store: KVNamespace,
  record: PaidBookingRecord,
): Promise<{
  primary: TrackingJobRecord;
  decoy: TrackingJobRecord;
  created: boolean;
  decoyPaymentReference: string;
}> {
  if (!record.isRefundTest) {
    throw new Error("Isolation tracking is only allowed for isRefundTest bookings");
  }

  const paymentRef = record.paymentReference.trim();
  if (!paymentRef) {
    throw new Error("Missing paymentReference on refund-test booking");
  }

  const decoyPaymentReference = refundTestIsolationDecoyPaymentReference(paymentRef);
  const existingPrimary = await findTrackingJobsByPaymentReference(store, paymentRef);
  const existingDecoy = await findTrackingJobsByPaymentReference(store, decoyPaymentReference);

  let primary =
    existingPrimary.find((job) => job.journeyLeg !== "return") ?? existingPrimary[0] ?? null;
  let decoy = existingDecoy[0] ?? null;

  if (primary && decoy) {
    let dirty = false;
    if (primary.pairedToken !== decoy.token) {
      primary = { ...primary, pairedToken: decoy.token };
      dirty = true;
    }
    if (decoy.pairedToken !== primary.token) {
      decoy = { ...decoy, pairedToken: primary.token };
      await saveTrackingJob(store, decoy);
    }
    if (dirty) {
      await saveTrackingJob(store, primary);
    }
    return { primary, decoy, created: false, decoyPaymentReference };
  }

  const tripDate = /^\d{4}-\d{2}-\d{2}$/.test(record.tripDate)
    ? record.tripDate
    : new Date().toISOString().slice(0, 10);
  const tripTime = /^\d{2}:\d{2}$/.test(record.tripTime) ? record.tripTime : "12:00";
  const pickupAt = buildPickupDateTimeLocal(tripDate, tripTime) || `${tripDate}T${tripTime}`;
  const createdAt = new Date().toISOString();

  if (!primary) {
    primary = {
      token: generateTrackingToken(),
      createdAt,
      customerName: "REFUND TEST (Owner)",
      customerEmail: record.customerEmail,
      customerMobile: record.mobileNumber,
      pickupLabel: "REFUND TEST — isolation primary (not a real pickup)",
      dropoffLabel: "REFUND TEST — isolation primary (not a real drop-off)",
      tripDate,
      tripTime,
      pickupAt,
      paymentReference: paymentRef,
      journeyLeg: "outbound",
      journeyStatus: "idle",
      sharingActive: false,
    };
    await store.put(jobKey(primary.token), JSON.stringify(primary), {
      expirationTtl: DAY_INDEX_TTL,
    });
    await indexTrackingJobOnDay(store, tripDate, primary.token);
    await indexTrackingJobPaymentReference(store, paymentRef, primary.token);
  }

  if (!decoy) {
    decoy = {
      token: generateTrackingToken(),
      createdAt,
      customerName: "REFUND TEST ISOLATION DECOY",
      customerEmail: record.customerEmail,
      customerMobile: "07700000000",
      pickupLabel: "REFUND TEST — isolation decoy (never a customer job)",
      dropoffLabel: "REFUND TEST — isolation decoy (never a customer job)",
      tripDate,
      tripTime,
      pickupAt,
      paymentReference: decoyPaymentReference,
      journeyLeg: "return",
      journeyStatus: "idle",
      sharingActive: false,
    };
    await store.put(jobKey(decoy.token), JSON.stringify(decoy), {
      expirationTtl: DAY_INDEX_TTL,
    });
    await indexTrackingJobOnDay(store, tripDate, decoy.token);
    await indexTrackingJobPaymentReference(store, decoyPaymentReference, decoy.token);
  }

  // Intentionally cross-wire foreign payment refs — this is the bleed scenario #351 blocks.
  primary = { ...primary, pairedToken: decoy.token, journeyLeg: "outbound" };
  decoy = { ...decoy, pairedToken: primary.token, journeyLeg: "return" };
  await saveTrackingJob(store, primary);
  await saveTrackingJob(store, decoy);

  return { primary, decoy, created: true, decoyPaymentReference };
}

export async function markTrackingJobRefunded(
  store: KVNamespace,
  token: string,
  refundAmountLabel?: string,
  options?: { closeJourney?: boolean; onlyThisJob?: boolean },
): Promise<boolean> {
  const record = await getTrackingJob(store, token);
  if (!record) {
    return false;
  }

  if (options?.onlyThisJob) {
    const refundedAt = new Date().toISOString();
    const closeJourney = options.closeJourney === true;
    const updated: TrackingJobRecord = {
      ...record,
      sharingActive: false,
      customerSharingActive: false,
      refundedAt,
      ...(refundAmountLabel?.trim() ? { refundAmountLabel: refundAmountLabel.trim() } : {}),
      ...(closeJourney
        ? {
            journeyStatus: "completed" as const,
            journeyCompletedAt: record.journeyCompletedAt?.trim() || refundedAt,
            trackingStoppedAt: record.trackingStoppedAt?.trim() || refundedAt,
          }
        : {}),
    };
    await saveTrackingJob(store, updated);
    return true;
  }

  const paymentRef = record.paymentReference?.trim() || "";
  const related = paymentRef
    ? await findTrackingJobsByPaymentReference(store, paymentRef)
    : [];

  let pairedJob: TrackingJobRecord | null = null;
  const pairedToken = record.pairedToken?.trim();
  if (pairedToken) {
    pairedJob = await getTrackingJob(store, pairedToken);
  }

  const toMark = selectTrackingJobsForRefundMark({
    primary: record,
    relatedByPaymentRef: related,
    pairedJob,
  });

  let marked = false;
  const refundedAt = new Date().toISOString();
  const closeJourney = options?.closeJourney === true;
  for (const job of toMark) {
    const updated: TrackingJobRecord = {
      ...job,
      sharingActive: false,
      customerSharingActive: false,
      refundedAt,
      ...(refundAmountLabel?.trim() ? { refundAmountLabel: refundAmountLabel.trim() } : {}),
      ...(closeJourney
        ? {
            journeyStatus: "completed" as const,
            journeyCompletedAt: job.journeyCompletedAt?.trim() || refundedAt,
            trackingStoppedAt: job.trackingStoppedAt?.trim() || refundedAt,
          }
        : {}),
    };
    await saveTrackingJob(store, updated);
    marked = true;
  }

  return marked;
}

function driverHistoryKey(token: string): string {
  return `${DRIVER_HISTORY_PREFIX}${token}`;
}

function sessionKey(sessionToken: string): string {
  return `${SESSION_PREFIX}${sessionToken.trim()}`;
}

export async function createTrackingSession(
  store: KVNamespace,
  input: {
    jobToken: string;
    createdByRole: "owner" | "driver";
    driverName?: string;
    ttlSeconds?: number;
  },
): Promise<TrackingSessionRecord> {
  const ttl = Math.max(60 * 30, Math.min(input.ttlSeconds ?? TRACKING_SESSION_TTL_SECONDS, 60 * 60 * 24));
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + ttl * 1000);
  const record: TrackingSessionRecord = {
    sessionToken: generateTrackingSessionToken(),
    jobToken: input.jobToken.trim(),
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    createdByRole: input.createdByRole,
    ...(input.driverName?.trim() ? { driverName: input.driverName.trim() } : {}),
  };
  await store.put(sessionKey(record.sessionToken), JSON.stringify(record), {
    expirationTtl: ttl,
  });
  return record;
}

export async function getTrackingSession(
  store: KVNamespace,
  sessionToken: string,
): Promise<TrackingSessionRecord | null> {
  const record = await store.get<TrackingSessionRecord>(sessionKey(sessionToken), "json");
  if (!record?.sessionToken || !record.jobToken) {
    return null;
  }
  if (new Date(record.expiresAt).getTime() < Date.now()) {
    return null;
  }
  return record;
}

/** GPS audit retention — default ~400 days; override with TRACKING_GPS_HISTORY_TTL_SECONDS (≥30 days). */
export function gpsHistoryTtlSeconds(env: {
  TRACKING_GPS_HISTORY_TTL_SECONDS?: string;
}): number {
  const raw = Number(env.TRACKING_GPS_HISTORY_TTL_SECONDS?.trim());
  if (Number.isFinite(raw) && raw >= 60 * 60 * 24 * 30) {
    return Math.floor(raw);
  }
  return DEFAULT_GPS_HISTORY_TTL_SECONDS;
}

export async function revokeTrackingSessionsForJob(
  store: KVNamespace,
  _jobToken: string,
): Promise<void> {
  // Sessions expire via TTL; active session tokens are rotated on stop/complete.
  // No list API in KV — callers issue a fresh session only while tracking is active.
  void store;
  void _jobToken;
}

/**
 * Append a GPS audit point when it moved/aged enough. Always returns the history length
 * (even when the point was skipped as redundant).
 */
export async function appendDriverLocationPoint(
  store: KVNamespace,
  token: string,
  point: DriverLocationPoint,
  options?: { historyTtlSeconds?: number },
): Promise<{ pointCount: number; stored: boolean }> {
  const key = driverHistoryKey(token);
  const existing = await store.get<DriverLocationPoint[]>(key, "json");
  const history = Array.isArray(existing) ? existing : [];
  const previous = history.at(-1);
  const storePoint = shouldStoreGpsPoint(previous, point);
  if (storePoint) {
    history.push(point);
    await store.put(key, JSON.stringify(history), {
      expirationTtl: options?.historyTtlSeconds ?? DRIVER_HISTORY_TTL,
    });
  }
  return { pointCount: history.length, stored: storePoint };
}

export async function getDriverLocationHistory(
  store: KVNamespace,
  token: string,
): Promise<DriverLocationPoint[]> {
  const history = await store.get<DriverLocationPoint[]>(driverHistoryKey(token), "json");
  return Array.isArray(history) ? history : [];
}
