import { cancellationStanding } from "../shared/cancellation-deadline";
import { refundProgressOf } from "../shared/refund-status";
import { cardBalanceOwnerStatusLine } from "../shared/deposit-card-balance";
import { claimConfirmationResendWindow, CONFIRMATION_RESENT_RECENTLY_MESSAGE, type ResendWindowEnv } from "./confirmation-resend-window";
import { buildUpdatedConfirmationBrandedEmail, UPDATED_CONFIRMATION_EMAIL_TYPE } from "../shared/updated-confirmation-branded";
import { routeToEmailCentre, type EmailCentreEnv } from "./email-centre";
import { sendJourneyEmailViaCentre } from "./journey-email-centre";
import { emailCentreDeps } from "./email-centre-wiring";
import { UPDATED_CONFIRMATION_RELEVANCE } from "./send-updated-confirmation";
import {
  buildCustomerConfirmationEmail,
  buildOwnerPaidBookingEmail,
  buildUpdatedBookingConfirmationEmail,
  type PaidBookingDetails,
  type PaidBookingReceipt,
} from "../shared/booking-notifications";
import { paidBookingRecordToReceipt } from "../shared/paid-booking-canonical";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { pickAdsClickIdentifier } from "../shared/google-ads-click-conversions";
import { cameFromGoogleAd } from "../shared/ads-attribution";
import { corsHeaders } from "../shared/google-places";
import { ownerAuthorized, resolveDriverSession, type DriverAuthEnv } from "./driver-auth";
import type { LogPaidBookingCalendarFn } from "./finalize-paid-checkout";
import {
  getPaidBookingRecord,
  listUpcomingPaidBookings,
  listPaidBookingsForTripRange,
  listRecentPaidBookings,
  listPaidBookingsCreatedSince,
  paidBookingStoreConfigured,
  updatePaidBookingFields,
} from "./paid-booking-store";
import {
  PRIMARY_DRIVER_LABEL,
  resolveAssignedDriverLabel,
} from "../shared/paid-booking-record";
import { resolveOperationalStatus } from "../shared/refund-ops";
import { isOwnerOperationalTestBooking, londonYmd } from "../shared/upcoming-jobs";
import {
  buildOwnerCashReceived,
  buildOwnerFinancialSummary,
  londonYearRangeContaining,
} from "../shared/owner-financial-summary";
import {
  findTrackingJobByPaymentReference,
  findTrackingJobsByPaymentReference,
  sharedTrackingSearch,
  getTrackingJob,
  listTrackingJobsForDate,
  listTrackingJobsForDateRange,
} from "./tracking-store";
import {
  buildReturnOfferAdminSummary,
  hasCorrespondingReturnBooking,
  paidBookingToReturnOfferSnapshot,
} from "../shared/return-offer";
import { getReturnOfferByPaymentReference } from "./return-offer-store";
import {
  buildPublicTrackUrl,
  journeyStatusOf,
  resolveEmailTrackUrl,
} from "../shared/tracking";
import type { TrackingJobRecord } from "../shared/tracking";
import { getPendingCheckout, pendingCheckoutStoreConfigured } from "./pending-checkout-store";
import {
  buildPendingCheckoutOwnerViews,
  recoverPaidButUnfinalizedCheckouts,
  recoverPaidCheckout,
} from "./recover-paid-checkouts";
import { buildReviewRequestSummary } from "./review-request-handlers";
import {
  trySendBrandedCustomerEmail,
  trySendOwnerOperationalEmail,
  type WorkerEmailEnv,
} from "./worker-email";

type Env = DriverAuthEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    SUMUP_API_KEY?: string;
    GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
    GOOGLE_CALENDAR_ID?: string;
  };

const BUSINESS_NAME = "My Airport Taxi NI";

function ownerJourneyLegSnapshot(job: TrackingJobRecord | null | undefined) {
  if (!job?.token) return undefined;
  return {
    token: job.token,
    journeyStatus: journeyStatusOf(job),
    trackingStartedAt: job.trackingStartedAt,
    arrivedPickupAt: job.arrivedPickupAt,
    journeyStartedAt: job.journeyStartedAt,
    arrivedDestinationAt: job.arrivedDestinationAt,
    journeyCompletedAt: job.journeyCompletedAt,
    trackingStoppedAt: job.trackingStoppedAt,
    reviewRequest: buildReviewRequestSummary(job),
  };
}

/** Nothing left to do on this leg: completed, or closed as an unsuccessful pickup. */
function legFinished(status: string | undefined): boolean {
  return status === "completed" || status === "unsuccessful_pickup";
}

function londonYmdNow(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDaysYmd(day: string, offset: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/**
 * Build a minimal paid-booking-shaped record from a tracking job when the
 * SumUp paid-booking KV row is missing (finalize gap) so Upcoming Jobs still lists it.
 */
function syntheticPaidBookingFromTrackingJob(job: TrackingJobRecord): PaidBookingRecord | null {
  const paymentReference = job.paymentReference?.trim();
  if (!paymentReference) return null;
  if (job.refundedAt) return null;
  // Never invent operational rows for tagged owner/test payment refs.
  if (isOwnerOperationalTestBooking({ paymentReference })) return null;

  return {
    paymentReference,
    checkoutId: "",
    amount: 0,
    currency: "GBP",
    amountPaidLabel: "",
    customerName: job.customerName || "Customer",
    customerEmail: job.customerEmail || "",
    mobileNumber: job.customerMobile || "",
    tripLabel: `${job.pickupLabel} → ${job.dropoffLabel}`,
    pickupLabel: job.pickupLabel,
    dropoffLabel: job.dropoffLabel,
    returnJourney: false,
    tripDate: job.tripDate,
    tripTime: job.tripTime,
    flightNumber: job.flightNumber,
    trackingToken: job.token,
    calendarEventIds: [],
    status: "confirmed",
    createdAt: job.createdAt,
  };
}

/**
 * Current secure customer track URL for a paid booking confirmation / resend.
 * Uses the booking's tracking token (or payment-ref lookup). Skips refunded /
 * missing jobs so expired or revoked tokens are never emailed.
 */
export async function resolvePaidBookingTrackUrl(
  store: KVNamespace,
  record: { trackingToken?: string; paymentReference?: string },
): Promise<string | undefined> {
  const token = record.trackingToken?.trim();
  let job: TrackingJobRecord | null = null;

  if (token) {
    job = await getTrackingJob(store, token);
  }

  if (!job && record.paymentReference?.trim()) {
    job = await findTrackingJobByPaymentReference(store, record.paymentReference.trim());
  }

  return resolveEmailTrackUrl(job);
}

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function recordToDetails(record: PaidBookingRecord): PaidBookingDetails {
  return paidBookingRecordToReceipt(record);
}

function recordToReceipt(record: PaidBookingRecord): PaidBookingReceipt {
  return paidBookingRecordToReceipt(record);
}

/** Owner dashboard may show the upload error, never the raw click identifier. */
function redactGoogleAdsOwnerError(
  error: string | undefined,
  attribution: PaidBookingRecord["attribution"],
): string | undefined {
  if (!error?.trim()) return undefined;
  let text = error.trim();
  for (const id of [attribution?.gclid, attribution?.wbraid, attribution?.gbraid]) {
    if (id && id.length >= 6) text = text.split(id).join("[click id]");
  }
  return text.slice(0, 500);
}

function googleAdsOwnerStatusFields(booking: PaidBookingRecord) {
  const click = pickAdsClickIdentifier(booking.attribution);
  const clickIdType = booking.googleAdsPaidConversionClickIdType ?? click?.type;
  const lastError =
    booking.googleAdsPaidConversionStatus === "failed"
      ? redactGoogleAdsOwnerError(booking.googleAdsPaidConversionLastError, booking.attribution)
      : undefined;
  return {
    googleAdsPaidConversionStatus: booking.googleAdsPaidConversionStatus,
    googleAdsPaidConversionSentAt: booking.googleAdsPaidConversionSentAt,
    googleAdsPaidConversionClickIdType: clickIdType,
    googleAdsClickIdCaptured: Boolean(click || booking.googleAdsPaidConversionClickIdType),
    cameFromGoogleAd: cameFromGoogleAd(booking.attribution) || Boolean(booking.googleAdsPaidConversionClickIdType),
    ...(lastError ? { googleAdsPaidConversionLastError: lastError } : {}),
  };
}

export async function handlePaidBookingsListRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — use OWNER_ACCESS_KEY to list paid bookings." },
      401,
      origin,
    );
  }

  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  const store = env.TRACKING_STORE;
  const url = new URL(request.url);
  const paymentReferenceFilter = url.searchParams.get("paymentReference")?.trim() ?? "";
  const mode = String(url.searchParams.get("mode") || "upcoming").trim().toLowerCase();
  const days = Number(url.searchParams.get("days") || "30");
  const limit = Number(url.searchParams.get("limit") || "100");
  const pastDays = Number(url.searchParams.get("pastDays") || "2");
  const futureDays = Number(url.searchParams.get("futureDays") || "90");

  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  let bookings: PaidBookingRecord[] = [];
  if (paymentReferenceFilter) {
    const record = await getPaidBookingRecord(store, paymentReferenceFilter);
    if (record && !isOwnerOperationalTestBooking(record)) {
      bookings = [record];
    }
  } else if (mode === "range") {
    // The month grid includes adjacent weeks, at most 42 days in total.
    const validDay = (day: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
      const date = new Date(day + "T12:00:00Z");
      return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day);
    };
    if (!validDay(from) || !validDay(to) || to < from || Date.parse(to) - Date.parse(from) > 41 * 86400000) {
      return jsonResponse({ error: "Choose a calendar range of 1 to 42 days." }, 400, origin);
    }
    bookings = await listPaidBookingsForTripRange(store, from, to, { limit: Number.isFinite(limit) ? limit : 100 });
  } else if (mode === "recent" || mode === "created") {
    // Upcoming Jobs default: journey/pickup date (not payment-created date).
    bookings = await listRecentPaidBookings(store, { days, limit });
  } else {
    bookings = await listUpcomingPaidBookings(store, {
      pastDays: Number.isFinite(pastDays) ? pastDays : 2,
      futureDays: Number.isFinite(futureDays) ? futureDays : 90,
      limit: Number.isFinite(limit) ? limit : 100,
    });
  }

  // Also merge tracking jobs in the journey-date window. Covers finalize gaps where a
  // live tracking job exists for e.g. 19 Aug but the paid-booking KV row is missing.
  if (!paymentReferenceFilter && mode !== "recent" && mode !== "created") {
    const today = londonYmdNow();
    const past = Number.isFinite(pastDays) ? pastDays : 2;
    const future = Number.isFinite(futureDays) ? futureDays : 90;
    const fromDate = mode === "range" ? from : addDaysYmd(today, -past);
    const toDate = mode === "range" ? to : addDaysYmd(today, future);
    const trackJobs = await listTrackingJobsForDateRange(store, fromDate, toDate);
    const byRef = new Map(bookings.map((b) => [b.paymentReference, b]));

    for (const job of trackJobs) {
      if (journeyStatusOf(job) === "completed" || job.unsuccessfulPickup) continue;
      if (job.refundedAt) continue;
      const paymentReference = job.paymentReference?.trim();
      if (!paymentReference || byRef.has(paymentReference)) continue;
      // Isolation decoys / tagged test refs never enter the operational list via merge.
      if (isOwnerOperationalTestBooking({ paymentReference })) continue;

      const paid = await getPaidBookingRecord(store, paymentReference);
      if (paid) {
        if (isOwnerOperationalTestBooking(paid)) continue;
        byRef.set(paymentReference, paid);
        continue;
      }

      // Return legs alone must not invent a synthetic outbound-shaped paid row.
      if (job.journeyLeg === "return") continue;

      const synthetic = syntheticPaidBookingFromTrackingJob(job);
      if (synthetic) byRef.set(paymentReference, synthetic);
    }

    bookings = [...byRef.values()]
      .filter((record) => !isOwnerOperationalTestBooking(record))
      .sort((a, b) =>
        `${a.tripDate}T${a.tripTime}`.localeCompare(`${b.tripDate}T${b.tripTime}`),
      )
      .slice(0, Number.isFinite(limit) ? limit : 100);
  }

  // Defence in depth: never return owner/test fixtures on the normal list endpoint.
  bookings = bookings.filter((record) => !isOwnerOperationalTestBooking(record));

  // One tracking search per request, shared by bookings whose payment-reference index is missing.
  const sharedSearch = sharedTrackingSearch(store);
  const enriched = await Promise.all(
    bookings.map(async (booking) => {
      let sharingActive = false;
      let journeyStatus: string | undefined;
      let journeyCompletedAt: string | undefined;
      let driverUpdatedAt: string | undefined;
      let trackUrl: string | undefined;
      let reviewRequest: ReturnType<typeof buildReviewRequestSummary> | undefined;
      let assignedDriverName: string | undefined;
      let assignmentStatus: string | undefined;
      let arrivedPickupAt: string | undefined;
      let arrivalNotificationStatus: string | undefined;
      let arrivalNotificationSentAt: string | undefined;
      let arrivalNotificationProvider: string | undefined;
      let arrivalNotificationError: string | undefined;
      let passengers: number | undefined;
      let suitcases: number | undefined;
      let childSeats: number | undefined;
      let childSeatNotes: string | undefined;
      let notes: string | undefined;
      let flightNumber: string | undefined;
      let returnFlightNumber: string | undefined;
      let vehicle: string | undefined;
      let editHistory = booking.editHistory ?? [];
      let trackingToken = booking.trackingToken;

      passengers = booking.passengers;
      suitcases = booking.suitcases;
      childSeats = booking.childSeats;
      childSeatNotes = booking.childSeatNotes;
      notes = booking.notes;
      flightNumber = booking.flightNumber;
      returnFlightNumber = booking.returnFlightNumber;
      vehicle = booking.vehicle;

      const token = booking.trackingToken?.trim();
      let job = token ? await getTrackingJob(store, token) : null;
      let linkedJobs: TrackingJobRecord[] = [];
      if (booking.paymentReference?.trim()) {
        const ref = booking.paymentReference.trim();
        linkedJobs = await findTrackingJobsByPaymentReference(
          store,
          ref,
          mode !== "range"
            ? sharedSearch
            : !booking.returnJourney
              ? [booking.tripDate, booking.returnDate ?? ""]
              : async () => {
                  // Calendar view, return booking without an index: the jobs on the booking's own dates,
                  // plus the request's shared search when the return leg is not among them (it can be
                  // filed under an older date). Both legs are then found, so the index that
                  // findTrackingJobsByPaymentReference rebuilds lists both legs, not the outbound alone.
                  const days = [...new Set([booking.tripDate, booking.returnDate ?? ""].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
                  const byDay = (await Promise.all(days.map((d) => listTrackingJobsForDate(store, d)))).flat();
                  if (byDay.some((j) => j.paymentReference?.trim() === ref && j.journeyLeg === "return")) return byDay;
                  const seen = new Set(byDay.map((j) => j.token));
                  return [...byDay, ...(await sharedSearch()).filter((j) => !seen.has(j.token))];
                },
        );
        if (!job) {
          job =
            linkedJobs.find((entry) => entry.journeyLeg !== "return") ??
            linkedJobs[0] ??
            null;
        }
      }

      const outboundJob =
        linkedJobs.find((entry) => entry.journeyLeg === "outbound") ??
        linkedJobs.find((entry) => entry.journeyLeg !== "return") ??
        (!booking.returnJourney ? job : null);
      const returnJob = linkedJobs.find((entry) => entry.journeyLeg === "return") ?? null;

      const outboundJourneyStatus = outboundJob
        ? journeyStatusOf(outboundJob)
        : job && job.journeyLeg !== "return"
          ? journeyStatusOf(job)
          : undefined;
      const returnJourneyStatus = returnJob ? journeyStatusOf(returnJob) : undefined;

      const allLegsCompleted = booking.returnJourney
        ? outboundJourneyStatus === "completed" && returnJourneyStatus === "completed"
        : outboundJourneyStatus === "completed" ||
          (!outboundJob && job ? journeyStatusOf(job) === "completed" : false);

      // Active leg for dashboard controls: first unfinished leg (never skip past unfinished outbound).
      if (booking.returnJourney) {
        if (!legFinished(outboundJourneyStatus) && outboundJob) {
          job = outboundJob;
        } else if (!legFinished(returnJourneyStatus) && returnJob) {
          job = returnJob;
        } else if (returnJob) {
          job = returnJob;
        } else if (outboundJob) {
          job = outboundJob;
        }
      } else if (outboundJob) {
        job = outboundJob;
      }

      let nextUnfinishedLegDate: string | undefined = booking.tripDate;
      let nextUnfinishedLegTime: string | undefined = booking.tripTime;
      if (booking.returnJourney) {
        const outboundDone = legFinished(outboundJourneyStatus);
        const returnDone = legFinished(returnJourneyStatus);
        if (outboundDone && returnDone) {
          // Fully finished — do not advertise a fake "next" unfinished leg.
          nextUnfinishedLegDate = undefined;
          nextUnfinishedLegTime = undefined;
        } else if (outboundDone) {
          nextUnfinishedLegDate = booking.returnDate ?? booking.tripDate;
          nextUnfinishedLegTime = booking.returnTime ?? booking.tripTime;
        } else {
          nextUnfinishedLegDate = booking.tripDate;
          nextUnfinishedLegTime = booking.tripTime;
        }
      } else if (
        legFinished(outboundJourneyStatus) ||
        (job && legFinished(journeyStatusOf(job)))
      ) {
        nextUnfinishedLegDate = undefined;
        nextUnfinishedLegTime = undefined;
      }

      // Prefer the latest real journeyCompletedAt across linked legs (return finishes later).
      const completionCandidates = [outboundJob, returnJob, job]
        .map((entry) => entry?.journeyCompletedAt?.trim())
        .filter((value): value is string => Boolean(value))
        .sort();
      if (completionCandidates.length > 0) {
        journeyCompletedAt = completionCandidates[completionCandidates.length - 1];
      }

      if (job) {
        trackingToken = job.token;
        sharingActive = Boolean(job.sharingActive);
        journeyStatus = journeyStatusOf(job);
        if (!journeyCompletedAt) journeyCompletedAt = job.journeyCompletedAt;
        driverUpdatedAt = job.driverUpdatedAt;
        trackUrl = buildPublicTrackUrl(job.token);
        reviewRequest = buildReviewRequestSummary(job);
        assignedDriverName = job.assignedDriverName;
        assignmentStatus = job.assignmentStatus;
        arrivedPickupAt = job.arrivedPickupAt;
        arrivalNotificationStatus = job.arrivalNotificationStatus;
        arrivalNotificationSentAt = job.arrivalNotificationSentAt;
        arrivalNotificationProvider = job.arrivalNotificationProvider;
        arrivalNotificationError = job.arrivalNotificationError;
        if (!flightNumber && job.flightNumber) flightNumber = job.flightNumber;
      }

      // Jordan Sample–class repair at the API boundary: if the return tracking job is
      // missing so returnJourneyStatus never becomes "completed", but outbound is done,
      // the active journey is completed, and the return pickup day is already past —
      // treat the booking as fully completed and stop advertising a next unfinished leg.
      const todayYmd = londonYmdNow();
      const returnDateYmd = booking.returnDate?.trim() ?? "";
      const returnDayPast =
        Boolean(booking.returnJourney) &&
        /^\d{4}-\d{2}-\d{2}$/.test(returnDateYmd) &&
        returnDateYmd < todayYmd;
      let resolvedAllLegsCompleted = allLegsCompleted;
      if (
        booking.returnJourney &&
        !resolvedAllLegsCompleted &&
        // An unsuccessful return leg is finished, but must never be reported as completed (earned).
        returnJourneyStatus !== "unsuccessful_pickup" &&
        outboundJourneyStatus === "completed" &&
        (journeyStatus === "completed" || Boolean(journeyCompletedAt?.trim())) &&
        returnDayPast
      ) {
        resolvedAllLegsCompleted = true;
        nextUnfinishedLegDate = undefined;
        nextUnfinishedLegTime = undefined;
      }

      return {
        ...googleAdsOwnerStatusFields(booking),
        ...(booking.heardAbout ? { heardAbout: booking.heardAbout } : {}),
        paymentReference: booking.paymentReference,
        customerReference: booking.customerReference,
        checkoutId: booking.checkoutId,
        createdAt: booking.createdAt,
        status: booking.status,
        operationalStatus: booking.operationalStatus ?? resolveOperationalStatus(booking),
        paymentStatus: booking.paymentStatus,
        amountPaid: booking.amountPaidLabel,
        amount: booking.amount,
        paymentMethod: booking.paymentMethod,
        totalFare: booking.totalFare,
        onlineAmountPaid: booking.onlineAmountPaid,
        cashBalanceDue: booking.cashBalanceDue,
        cashCollected: booking.cashCollected === true,
        cashCollectedAt: booking.cashCollectedAt,
        ...(booking.paymentMethod === "DEPOSIT_CARD_BALANCE"
          ? { cardBalanceStatusLine: cardBalanceOwnerStatusLine(booking) ?? undefined }
          : {}),
        amountRefunded: booking.amountRefunded ?? 0,
        refundDueAmount: booking.refundDueAmount ?? 0,
        refundDueReason: booking.refundDueReason,
        originalAmount: booking.originalAmount,
        transactionId: booking.transactionId,
        refundHistory: booking.refundHistory,
        refundProgress: refundProgressOf(booking),
        refundsFailedAtProcessor: booking.refundsFailedAtProcessor,
        refundsPaidAnotherWay: booking.refundsPaidAnotherWay,
        cancelledAt: booking.cancelledAt,
        refundedAt: booking.refundedAt,
        termsAcceptedAt: booking.termsAcceptedAt,
        termsVersion: booking.termsVersion,
        cancellationPolicyVersion: booking.cancellationPolicyVersion,
        cancellation: cancellationStanding(booking),
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        mobileNumber: booking.mobileNumber,
        tripLabel: booking.tripLabel,
        pickupLabel: booking.pickupLabel,
        dropoffLabel: booking.dropoffLabel,
        tripDate: booking.tripDate,
        tripTime: booking.tripTime,
        returnJourney: booking.returnJourney,
        returnDate: booking.returnDate,
        returnTime: booking.returnTime,
        flightNumber,
        returnFlightNumber,
        airportCode: booking.airportCode || undefined,
        isFromAirport:
          typeof booking.isFromAirport === "boolean"
            ? booking.isFromAirport
            : undefined,
        expressDropOffSelected:
          typeof booking.expressDropOffSelected === "boolean"
            ? booking.expressDropOffSelected
            : undefined,
        expressDropOffFee:
          typeof booking.expressDropOffFee === "number" &&
          Number.isFinite(booking.expressDropOffFee)
            ? booking.expressDropOffFee
            : undefined,
        expressDropOffAirport: booking.expressDropOffAirport || undefined,
        meetGreetFeeGbp: booking.meetGreetFeeGbp,
        outboundAirportAccessChargeGbp:
          typeof booking.outboundAirportAccessChargeGbp === "number" &&
          Number.isFinite(booking.outboundAirportAccessChargeGbp)
            ? booking.outboundAirportAccessChargeGbp
            : undefined,
        returnAirportAccessChargeGbp:
          typeof booking.returnAirportAccessChargeGbp === "number" &&
          Number.isFinite(booking.returnAirportAccessChargeGbp)
            ? booking.returnAirportAccessChargeGbp
            : undefined,
        terminalAccessChoices: booking.terminalAccessChoices,
        terminalAccessVisits: booking.terminalAccessVisits,
        outboundAirportAccessOption:
          booking.outboundAirportAccessOption === "express" ||
          booking.outboundAirportAccessOption === "free" ||
          booking.outboundAirportAccessOption === "meet-greet"
            ? booking.outboundAirportAccessOption
            : undefined,
        returnAirportAccessOption:
          booking.returnAirportAccessOption === "express" ||
          booking.returnAirportAccessOption === "free" ||
          booking.returnAirportAccessOption === "meet-greet"
            ? booking.returnAirportAccessOption
            : undefined,
        airportAccessOption:
          booking.airportAccessOption === "express" ||
          booking.airportAccessOption === "free" ||
          booking.airportAccessOption === "meet-greet"
            ? booking.airportAccessOption
            : undefined,
        dublinArrivalTerminal:
          booking.dublinArrivalTerminal === "T1" || booking.dublinArrivalTerminal === "T2"
            ? booking.dublinArrivalTerminal
            : booking.dublinArrivalTerminal === null
              ? null
              : undefined,
        dublinArrivalTerminalSource: booking.dublinArrivalTerminalSource,
        returnDublinArrivalTerminal:
          booking.returnDublinArrivalTerminal === "T1" ||
          booking.returnDublinArrivalTerminal === "T2"
            ? booking.returnDublinArrivalTerminal
            : booking.returnDublinArrivalTerminal === null
              ? null
              : undefined,
        returnDublinArrivalTerminalSource: booking.returnDublinArrivalTerminalSource,
        passengers,
        suitcases,
        childSeats,
        childSeatNotes,
        notes,
        vehicle,
        trackingToken,
        sharingActive,
        journeyStatus,
        journeyCompletedAt,
        driverUpdatedAt,
        trackUrl,
        assignedDriverName,
        assignmentStatus,
        assignedDriverLabel: resolveAssignedDriverLabel(assignedDriverName),
        primaryDriverDefault: !assignedDriverName?.trim(),
        arrivedPickupAt,
        trackingStartedAt: job?.trackingStartedAt,
        journeyStartedAt: job?.journeyStartedAt,
        arrivedDestinationAt: job?.arrivedDestinationAt,
        trackingStoppedAt: job?.trackingStoppedAt,
        outboundLeg: ownerJourneyLegSnapshot(outboundJob),
        returnLeg: ownerJourneyLegSnapshot(returnJob),
        arrivalNotificationStatus,
        arrivalNotificationSentAt,
        arrivalNotificationProvider,
        arrivalNotificationError,
        outboundJourneyStatus,
        returnJourneyStatus,
        allLegsCompleted: resolvedAllLegsCompleted,
        nextUnfinishedLegDate,
        nextUnfinishedLegTime,
        outboundTrackingToken: outboundJob?.token,
        returnTrackingToken: returnJob?.token,
        cancelledLegs: booking.cancelledLegs,
        unsuccessfulPickups: booking.unsuccessfulPickups,
        outboundCancelledAt: booking.outboundCancelledAt,
        returnCancelledAt: booking.returnCancelledAt,
        calendarEventIdsByLeg: booking.calendarEventIdsByLeg,
        outboundFare: booking.outboundFare,
        returnFare: booking.returnFare,
        outboundCompletedAt: booking.outboundCompletedAt || outboundJob?.journeyCompletedAt,
        returnCompletedAt: booking.returnCompletedAt || returnJob?.journeyCompletedAt,
        additionalPayments: booking.additionalPayments,
        meetGreetUpgrades: booking.meetGreetUpgrades,
        quoteSnapshot: booking.quoteSnapshot,
        editHistory,
        isRefundTest: booking.isRefundTest === true ? true : undefined,
        isAmendmentTestFixture:
          booking.isAmendmentTestFixture === true ? true : undefined,
        ...(reviewRequest ? { reviewRequest } : {}),
        ...(await (async () => {
          if (!booking.paymentReference) return {};
          const offerRecord = await getReturnOfferByPaymentReference(
            store,
            booking.paymentReference,
          );
          const snapshot = paidBookingToReturnOfferSnapshot(booking);
          const correspondingReturnBooked = hasCorrespondingReturnBooking(
            snapshot,
            bookings.map(paidBookingToReturnOfferSnapshot),
          );
          return {
            returnOffer: buildReturnOfferAdminSummary({
              booking: snapshot,
              record: offerRecord,
              correspondingReturnBooked,
              journeyCompletedAt,
            }),
          };
        })()),
      };
    }),
  );

  return jsonResponse(
    {
      ok: true,
      count: enriched.length,
      mode: mode === "recent" || mode === "created" ? "recent" : "upcoming",
      primaryDriverLabel: PRIMARY_DRIVER_LABEL,
      bookings: enriched,
    },
    200,
    origin,
  );
}

export async function handlePaidBookingResendRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — use OWNER_ACCESS_KEY to resend confirmations." },
      401,
      origin,
    );
  }

  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  const latest = Boolean(body.latest);

  let record: PaidBookingRecord | null = null;
  if (paymentReference) {
    record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  } else if (latest) {
    const recent = await listRecentPaidBookings(env.TRACKING_STORE, { days: 14, limit: 1 });
    record = recent[0] ?? null;
  }

  if (!record) {
    return jsonResponse(
      {
        error: paymentReference
          ? `No paid booking found for ${paymentReference}`
          : "No recent paid booking found to resend.",
      },
      404,
      origin,
    );
  }

  if (record.status === "refunded" || record.status === "cancelled") {
    return jsonResponse(
      { error: "That booking was cancelled or refunded — confirmation not resent." },
      400,
      origin,
    );
  }

  // Rolling 2-minute window per booking (PR #1207 review): a second tap, a retry or another device
  // within 2 minutes of a resend sends nothing.
  if ((await claimConfirmationResendWindow(env as ResendWindowEnv, record.paymentReference)) === "recent") {
    return jsonResponse(
      { error: CONFIRMATION_RESENT_RECENTLY_MESSAGE, code: "resent_recently", paymentReference: record.paymentReference, customerEmailSent: false },
      409,
      origin,
    );
  }

  const receipt = recordToReceipt(record);
  const trackUrl = await resolvePaidBookingTrackUrl(env.TRACKING_STORE, record);
  // Resend uses updated-confirmation template from the canonical record only
  // (never pending-checkout.booking — that snapshot is frozen at payment time).
  const customerEmail = buildUpdatedBookingConfirmationEmail(receipt, BUSINESS_NAME, {
    trackUrl,
    fareNote: "No change to your fare",
  });
  const ownerEmail = buildOwnerPaidBookingEmail(receipt, BUSINESS_NAME, {
    trackUrl,
  });

  // Email migration stage 7: owner resend of the confirmation, branded, through the Email Centre
  // once "updated_confirmation" is live. Each resend click is its own email, as today. A held one is
  // re-checked (never after a cancellation) and reported as queued, never as sent.
  const customerEmailResult: { sent: boolean; held?: boolean; error?: string; provider?: string; ownerBcc?: unknown } = routeToEmailCentre(env as unknown as EmailCentreEnv, UPDATED_CONFIRMATION_EMAIL_TYPE, { to: record.customerEmail, isTest: false })
    ? await sendJourneyEmailViaCentre(env, emailCentreDeps(env), {
        type: UPDATED_CONFIRMATION_EMAIL_TYPE,
        // One email per claimed resend: the rolling 2-minute window above stops a second tap.
        sendKey: `updated-confirmation-resend-${record.paymentReference}-${Date.now()}`,
        to: record.customerEmail,
        toName: record.customerName,
        ref: record.customerReference || record.paymentReference,
        email: buildUpdatedConfirmationBrandedEmail(receipt, BUSINESS_NAME, { trackUrl, fareNote: "No change to your fare" }),
        relevance: { kind: UPDATED_CONFIRMATION_RELEVANCE, ref: `${record.paymentReference}|` },
      })
    : await trySendBrandedCustomerEmail(env, {
        to: record.customerEmail,
        toName: record.customerName,
        subject: customerEmail.subject,
        body: customerEmail.text,
        htmlBody: customerEmail.html,
      });

  if (customerEmailResult.sent) {
    await updatePaidBookingFields(
      env.TRACKING_STORE,
      record.paymentReference,
      {
        lastUpdatedConfirmationSentAt: new Date().toISOString(),
        lastUpdatedConfirmationError: "",
      },
      { appendAudit: false },
    );
  } else {
    await updatePaidBookingFields(
      env.TRACKING_STORE,
      record.paymentReference,
      {
        lastUpdatedConfirmationError: customerEmailResult.held
          ? "Queued — awaiting delivery by the Email Centre"
          : customerEmailResult.error || "Updated confirmation email failed",
      },
      { appendAudit: false },
    );
  }

  const bookingsInbox =
    env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk";

  const ownerEmailResult = await trySendOwnerOperationalEmail(env, {
    to: bookingsInbox,
    subject: `[Resent] ${ownerEmail.subject}`,
    body: `${ownerEmail.body}\n\n(This is a manual resend of the paid booking confirmation.)`,
  });
  const ownerNotifySent = ownerEmailResult.sent;

  return jsonResponse(
    {
      ok: customerEmailResult.sent,
      paymentReference: record.paymentReference,
      customerEmail: record.customerEmail,
      trackUrlIncluded: Boolean(trackUrl),
      ...(trackUrl ? { trackUrl } : {}),
      customerEmailSent: customerEmailResult.sent,
      ...(customerEmailResult.held ? { customerEmailQueued: true } : {}),
      customerEmailProvider: customerEmailResult.provider ?? (customerEmailResult.held || customerEmailResult.sent ? "email-centre" : undefined),
      customerEmailError: customerEmailResult.error,
      ownerEmailSent: ownerNotifySent,
      ownerEmailProvider: ownerEmailResult.provider,
      ownerEmailError: ownerNotifySent ? undefined : ownerEmailResult.error,
      // The Email Centre always copies bookings@ (hidden BCC) on a sent email.
      bookingsCopySent: Boolean(customerEmailResult.ownerBcc) || (customerEmailResult.sent && customerEmailResult.provider === undefined),
      tripLabel: record.tripLabel,
      amountPaid: record.amountPaidLabel,
      createdAt: record.createdAt,
      confirmationPickupLabel: receipt.pickupLabel,
      pickupLabel: record.pickupLabel,
      resendOnly: true,
      subject: customerEmail.subject,
    },
    customerEmailResult.sent || customerEmailResult.held ? 200 : 502,
    origin,
  );
}

export async function handlePendingCheckoutsListRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — use OWNER_ACCESS_KEY to list pending checkouts." },
      401,
      origin,
    );
  }

  if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") || "40");
  const pending = await buildPendingCheckoutOwnerViews(env, { limit });

  return jsonResponse(
    {
      ok: true,
      count: pending.length,
      needsFinalizeCount: pending.filter((item) => item.needsFinalize).length,
      pending,
    },
    200,
    origin,
  );
}

/**
 * One-shot idempotent recovery for a PAID SumUp checkout that never finalized
 * (or for scanning recent pending checkouts). Does not create a new payment.
 */
export async function handleFinalizeCheckoutRequest(
  request: Request,
  env: Env,
  origin: string | null,
  logPaidBookingCalendar: LogPaidBookingCalendarFn,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      {
        error:
          "Unauthorized — use OWNER_ACCESS_KEY (or DRIVER_ACCESS_KEY) to recover a paid checkout.",
      },
      401,
      origin,
    );
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const checkoutId = String(body.checkoutId ?? "").trim();
  const preferTestOnePound = Boolean(body.preferTestOnePound ?? body.latestTest ?? true);
  const scan = Boolean(body.scan ?? !checkoutId);

  if (checkoutId) {
    const result = await recoverPaidCheckout({
      env,
      checkoutId,
      logPaidBookingCalendar,
    });
    const ok =
      result.action === "finalized" ||
      result.action === "already_finalized" ||
      result.action === "calendar_backfill";
    return jsonResponse(
      {
        ok,
        ...result,
      },
      ok ? 200 : result.action === "skipped" ? 402 : 502,
      origin,
    );
  }

  if (!scan) {
    return jsonResponse({ error: "Provide checkoutId or set scan: true." }, 400, origin);
  }

  const sweep = await recoverPaidButUnfinalizedCheckouts({
    env,
    logPaidBookingCalendar,
    preferTestOnePound,
    limit: Number(body.limit ?? 40),
  });

  return jsonResponse(
    {
      ok: sweep.ok,
      scanned: sweep.scanned,
      recovered: sweep.recovered,
      primary: sweep.primary,
      message: sweep.primary
        ? `Recovery ${sweep.primary.action} for ${sweep.primary.checkoutId}`
        : "No PAID-but-unfinalized pending checkouts found.",
    },
    sweep.ok || sweep.recovered.length === 0 ? 200 : 502,
    origin,
  );
}

export function isPaidBookingsListPath(pathname: string): boolean {
  return pathname === "/paid-bookings" || pathname === "/api/paid-bookings";
}

export function isPaidBookingsFinancialSummaryPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/financial-summary" ||
    pathname === "/api/paid-bookings/financial-summary"
  );
}

/**
 * Owner financial totals from genuine paid-booking payment/refund records.
 * Independent of which journey cards are visible on the dashboard.
 */
export async function handlePaidBookingsFinancialSummaryRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }

  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — financial summary requires OWNER_ACCESS_KEY." },
      401,
      origin,
    );
  }

  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  const today = londonYmd();
  const yearRange = londonYearRangeContaining(today);
  // KV records TTL ~400 days — scan that window so refunds on older payments still appear.
  const scanFrom = addDaysYmd(today, -400);
  const records = await listPaidBookingsCreatedSince(env.TRACKING_STORE, scanFrom, {
    limit: 800,
  });

  const byRef = new Map<string, (typeof records)[number]>();
  for (const record of records) {
    if (!record.paymentReference?.trim()) continue;
    if (isOwnerOperationalTestBooking(record)) continue;
    byRef.set(record.paymentReference, record);
  }

  const uniqueRecords = [...byRef.values()];
  const summary = buildOwnerFinancialSummary(uniqueRecords, new Date());
  const cashReceived = buildOwnerCashReceived(uniqueRecords, new Date());

  return jsonResponse(
    {
      ok: true,
      asOfDay: summary.asOfDay,
      week: summary.week,
      month: summary.month,
      year: summary.year,
      refunds: summary.refunds,
      cashReceived,
      scanned: byRef.size,
      scanFrom,
      yearFrom: yearRange.fromDay,
    },
    200,
    origin,
  );
}

export function isPaidBookingResendPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/resend-confirmation" ||
    pathname === "/api/paid-bookings/resend-confirmation"
  );
}

export function isPaidBookingEditPath(pathname: string): boolean {
  return pathname === "/paid-bookings/edit" || pathname === "/api/paid-bookings/edit";
}

export function isPaidBookingUpdatedConfirmationPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/send-updated-confirmation" ||
    pathname === "/api/paid-bookings/send-updated-confirmation"
  );
}

export function isPendingCheckoutsListPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/pending" || pathname === "/api/paid-bookings/pending"
  );
}

export function isFinalizeCheckoutPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/finalize-checkout" ||
    pathname === "/api/paid-bookings/finalize-checkout"
  );
}

export function isPaidBookingCashCollectedPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/cash-collected" ||
    pathname === "/api/paid-bookings/cash-collected"
  );
}

/**
 * Owner or assigned driver marks the cash balance collected.
 * Does not change fare, deposit, or refund figures.
 */
export async function handlePaidBookingCashCollectedRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }
  const session = resolveDriverSession(request, env);
  if (!session.authorized) {
    return jsonResponse({ error: "Unauthorized" }, 401, origin);
  }
  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured" }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  if (!paymentReference) {
    return jsonResponse({ error: "Missing payment reference" }, 400, origin);
  }

  const record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!record) {
    return jsonResponse({ error: "Booking not found" }, 404, origin);
  }
  if (record.paymentMethod !== "DEPOSIT_CASH") {
    return jsonResponse({ error: "This booking has no cash balance." }, 409, origin);
  }

  if (session.role === "driver" && session.driverName) {
    const jobs = await findTrackingJobsByPaymentReference(
      env.TRACKING_STORE,
      paymentReference,
    );
    const assigned = jobs.some(
      (job) =>
        (job.assignmentStatus === "accepted" || job.assignmentStatus === "pending") &&
        job.assignedDriverName?.trim().toLowerCase() === session.driverName?.trim().toLowerCase(),
    );
    if (!assigned) {
      return jsonResponse(
        { error: "Only the assigned driver or owner can mark cash collected." },
        403,
        origin,
      );
    }
  }

  const collected = body.collected !== false;
  const now = new Date().toISOString();
  const updated = await updatePaidBookingFields(env.TRACKING_STORE, paymentReference, {
    cashCollected: collected,
    cashCollectedAt: collected ? now : "",
    cashCollectedBy: collected
      ? session.role === "owner"
        ? "owner"
        : session.driverName || "driver"
      : "",
  });

  return jsonResponse(
    {
      ok: true,
      paymentReference,
      cashCollected: updated?.cashCollected === true,
      cashCollectedAt: updated?.cashCollectedAt,
      cashBalanceDue: updated?.cashBalanceDue ?? record.cashBalanceDue,
    },
    200,
    origin,
  );
}
