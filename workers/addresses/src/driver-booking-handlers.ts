import { removeFlightyFlightEvents, resyncFlightyFlightEvents } from "./flighty-calendar";
import { tapWifiCustomerCollectedFlag, tapWifiShortcutActive, tapWifiShortcutUrl } from "../shared/tap-wifi";
import { readTapWifiOwnerSettings } from "./tap-wifi-invite";
import { buildPickupDateTimeLocal } from "../shared/tracking";
import type { TrackingJobRecord } from "../shared/tracking";
import { isAirportPickupJob } from "../shared/tracking";
import { driverPayAmountVisibleForJob } from "./driver-pay-sync";
import { lookupFlight, type VerifiedFlight } from "../shared/flight-lookup";
import {
  chooseDublinArrivalTerminal,
  parseDublinArrivalTerminal,
} from "../shared/dublin-arrival-terminal";
import {
  getGoogleAccessToken,
  parseServiceAccountJson,
  rescheduleCalendarEvents,
  transferEventEndDateTime,
} from "./google-calendar";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import {
  getPaidBookingRecord,
  paidBookingStoreConfigured,
  updatePaidBookingFields,
} from "./paid-booking-store";
import { getBookingJob, saveBookingJob } from "./booking-job-store";
import { calendarEventIdsForEdit } from "../shared/refund-leg-cancel";
import type { BookingJobRecord } from "../shared/booking-job";
import { routeFieldsAfterAddressChange, type Measure } from "./route-remeasure";
import { bookingJobBehindDriverJob, bookingJobForReference, bookingJobHoldsTime, bookingJobNotSaved, holdBookingJobChange, settleBookingJobChange } from "./booking-protection-paths";
import { reservationsMode } from "./booking-reservations-wiring";
import {
  getTrackingJob,
  reindexTrackingJobDate,
  saveTrackingJob,
  trackingStoreConfigured,
} from "./tracking-store";
import { publicTrackPayload } from "./tracking-handlers";
import { corsHeaders } from "../shared/google-places";
import { driverTerminalAccessVisitNote } from "../shared/terminal-access-config";
import { belfastTerminalAccessAlwaysIncluded } from "./belfast-collection";
import {
  ownerAuthorized,
  sanitizeDriverJobForRole,
  type DashboardRole,
} from "./driver-auth";

type Env = {
  TRACKING_STORE?: KVNamespace;
  DRIVER_ACCESS_KEY?: string;
  OWNER_ACCESS_KEY?: string;
  DRIVER_NAME?: string;
  DRIVER_ROSTER?: string;
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_CALENDAR_ID?: string;
  AERODATABOX_RAPIDAPI_KEY?: string;
  /** Shared booking reservations (the ledger); route lookups for a changed address. */
  BOOKING_RESERVATIONS?: DurableObjectNamespace;
  BOOKING_RESERVATIONS_MODE?: string;
  GOOGLE_PLACES_API_KEY?: string;
  GETADDRESS_API_KEY?: string;
};

const AIRPORT_NAMES: Record<string, string> = {
  BFS: "Belfast International",
  BHD: "George Best Belfast City",
  DUB: "Dublin Airport",
  LDY: "City of Derry",
};

function calendarConfigured(env: Env): boolean {
  return Boolean(
    env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON?.trim() && env.GOOGLE_CALENDAR_ID?.trim(),
  );
}

async function resolveDriverFlight(
  record: TrackingJobRecord,
  env: Env,
): Promise<VerifiedFlight | null> {
  if (
    !record.isAirportTrip ||
    !record.isFromAirport ||
    !record.flightNumber?.trim() ||
    !record.airportCode?.trim()
  ) {
    return null;
  }

  const apiKey = env.AERODATABOX_RAPIDAPI_KEY?.trim();
  if (!apiKey) {
    return null;
  }

  try {
    const result = await lookupFlight(apiKey, {
      flightNumber: record.flightNumber,
      tripDate: record.tripDate,
      airportCode: record.airportCode,
      airportName: AIRPORT_NAMES[record.airportCode] ?? record.airportCode,
      direction: "from-airport",
    });

    return result.ok ? result.flight : null;
  } catch (error) {
    console.error("Driver flight lookup failed", error);
    return null;
  }
}

async function persistDublinTerminalFromVerifiedFlight(
  env: Env,
  job: TrackingJobRecord,
  paidRecord: PaidBookingRecord | null,
  flight: VerifiedFlight | null,
): Promise<"T1" | "T2" | null> {
  const isReturn = job.journeyLeg === "return";
  const stored = isReturn
    ? paidRecord?.returnDublinArrivalTerminal
    : paidRecord?.dublinArrivalTerminal;
  const source = isReturn
    ? paidRecord?.returnDublinArrivalTerminalSource
    : paidRecord?.dublinArrivalTerminalSource;
  const fromFlight = parseDublinArrivalTerminal(flight?.arrivalTerminal);
  const resolved = chooseDublinArrivalTerminal({ stored, source, fromFlight });

  if (
    resolved &&
    paidRecord &&
    env.TRACKING_STORE &&
    paidBookingStoreConfigured(env.TRACKING_STORE) &&
    source !== "owner" &&
    stored !== resolved
  ) {
    try {
      await updatePaidBookingFields(
        env.TRACKING_STORE,
        paidRecord.paymentReference,
        isReturn
          ? {
              returnDublinArrivalTerminal: resolved,
              returnDublinArrivalTerminalSource: "flight",
            }
          : {
              dublinArrivalTerminal: resolved,
              dublinArrivalTerminalSource: "flight",
            },
        { appendAudit: true, changedBy: "System" },
      );
    } catch {
      /* best-effort persist */
    }
  }

  return resolved;
}

export async function enrichDriverJob(
  job: TrackingJobRecord,
  env: Env,
  origin: string | null,
  role: DashboardRole = "owner",
) {
  const flight = await resolveDriverFlight(job, env);
  const paidRecord =
    job.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
      ? await getPaidBookingRecord(env.TRACKING_STORE, job.paymentReference)
      : null;

  const bookingJob =
    job.paymentReference && env.TRACKING_STORE
      ? (await getBookingJob(env.TRACKING_STORE, job.paymentReference)) ??
        (await getBookingJob(env.TRACKING_STORE, job.token))
      : null;

  // Prefer paid booking combined status; refunded_active stays active operationally.
  const bookingStatus =
    paidRecord?.status ??
    (job.refundedAt ? "refunded" : "confirmed");

  // Snapshot priority: tracking job assignment snapshot → booking job → (name from assignment).
  const assignedDriverName =
    job.assignedDriverName?.trim() || bookingJob?.driverFirstName?.trim() || undefined;
  const assignedDriverMobile =
    job.assignedDriverMobile?.trim() || bookingJob?.driverMobile?.trim() || undefined;
  const assignedDriverCarMake =
    job.assignedDriverCarMake?.trim() || bookingJob?.driverCarMake?.trim() || undefined;
  const assignedDriverCarModel =
    job.assignedDriverCarModel?.trim() || bookingJob?.driverCarModel?.trim() || undefined;
  const assignedDriverCarColour =
    job.assignedDriverCarColour?.trim() || bookingJob?.driverCarColour?.trim() || undefined;
  const assignedDriverReg =
    job.assignedDriverReg?.trim() || bookingJob?.driverReg?.trim() || undefined;
  const driverPayAmount = await driverPayAmountVisibleForJob(
    env.TRACKING_STORE,
    job,
    bookingJob?.driverPayAmount,
  );

  const assignmentStatus =
    job.assignmentStatus ?? bookingJob?.driverAssignmentStatus ?? "unassigned";

  // Guest Wi-Fi: offer Customer collected to an eligible assigned driver; the owner's iPhone may
  // also open its hotspot Shortcut after saving it (owner switch, off by default).
  const tapWifi = await readTapWifiOwnerSettings(env.TRACKING_STORE).catch(() => null);
  const customerCollectedStep = tapWifiCustomerCollectedFlag(tapWifi, job);
  const hotspotShortcutUrl =
    tapWifi && tapWifiShortcutActive(tapWifi, job) ? tapWifiShortcutUrl(tapWifi.shortcut.name) : undefined;

  const customerFacingRef =
    paidRecord?.customerReference?.trim() ||
    (role === "owner" ? job.paymentReference : undefined);

  // Belfast airport visits of this leg, for the driver's notes. Owner, 25 Dec 2026: everyone is picked
  // up and dropped off at the express lanes, so a visit booked with the free option names the express
  // lane while the switch is on. The switch is only read for a leg that has such a visit.
  const legAccessVisits = (paidRecord?.terminalAccessVisits ?? []).filter(
    visit => visit.leg === (job.journeyLeg === "return" ? "return" : "outbound"),
  );
  const terminalAccessAlwaysIncluded = legAccessVisits.some(visit => visit.option === "free")
    ? await belfastTerminalAccessAlwaysIncluded(env.TRACKING_STORE)
    : false;

  return sanitizeDriverJobForRole(
    {
      ...publicTrackPayload(job, origin, { includeCustomerLocation: true }),
      token: job.token,
      customerMobile: job.customerMobile,
      paymentReference: job.paymentReference,
      bookingReference: customerFacingRef,
      amountPaidLabel: paidRecord?.amountPaidLabel,
      bookingStatus,
      customerCollectedStep,
      ...(hotspotShortcutUrl ? { hotspotShortcutUrl } : {}),
      refundAmountLabel: paidRecord?.refundAmountLabel ?? job.refundAmountLabel,
      activeDriverName: job.activeDriverName,
      assignedDriverName,
      assignmentStatus,
      assignedAt: job.assignedAt ?? bookingJob?.assignedAt,
      acceptedAt: job.acceptedAt ?? bookingJob?.driverAcceptedAt,
      declinedAt: job.declinedAt ?? bookingJob?.driverDeclinedAt,
      assignedDriverMobile,
      assignedDriverCarMake,
      assignedDriverCarModel,
      assignedDriverCarColour,
      assignedDriverReg,
      driverPayAmount,
      driverPayAmountPence: role === "owner" ? job.driverPayAmountPence : undefined,
      driverPayStatus: job.driverPayStatus,
      driverPayPaidAt: job.driverPayStatus === "paid" ? job.driverPayPaidAt : undefined,
      driverPayMethod: role === "owner" ? job.driverPayMethod : undefined,
      driverPayProviderReference: role === "owner" ? job.driverPayProviderReference : undefined,
      driverPayDriverName: role === "owner" ? job.driverPayDriverName : undefined,
      passengers: paidRecord?.passengers ?? bookingJob?.passengers,
      suitcases: paidRecord?.suitcases ?? bookingJob?.suitcases,
      bookedVehicle: paidRecord?.vehicle || bookingJob?.vehicle || undefined,
      notes:
        [paidRecord?.notes, paidRecord?.childSeatNotes, bookingJob?.message,
          legAccessVisits.map(visit => driverTerminalAccessVisitNote(visit, terminalAccessAlwaysIncluded)).join("; ")]
          .map((part) => part?.trim())
          .filter(Boolean)
          .join("\n") || undefined,
      childSeats: paidRecord?.childSeats,
      paymentMethod: paidRecord?.paymentMethod,
      cashBalanceDue: paidRecord?.cashBalanceDue,
      cashCollected: paidRecord?.cashCollected === true,
      cashCollectedAt: paidRecord?.cashCollectedAt,
      driverLocationPointCount: job.driverLocationPointCount,
      driverLocationRecordedFrom: job.driverLocationRecordedFrom,
      driverLocationRecordedTo: job.driverLocationRecordedTo,
      isAirportPickup: isAirportPickupJob(job),
      flightNumber: job.flightNumber ?? null,
      airportCode: job.airportCode ?? paidRecord?.airportCode ?? null,
      airportAccessOption:
        (job.journeyLeg === "return"
          ? paidRecord?.returnAirportAccessOption
          : paidRecord?.outboundAirportAccessOption) ??
        paidRecord?.airportAccessOption ??
        null,
      dublinArrivalTerminal: await persistDublinTerminalFromVerifiedFlight(
        env,
        job,
        paidRecord,
        flight,
      ),
      flight,
    },
    role,
    {
      // Customer mobile only after the driver accepts — not while pending.
      includeCustomerMobile: role === "owner" || assignmentStatus === "accepted",
    },
  );
}

export type DriverBookingUpdateBody = {
  token?: string;
  tripDate?: string;
  tripTime?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  customerMobile?: string;
  flightNumber?: string;
};

function isValidDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isValidTime(value: string): boolean {
  return /^\d{2}:\d{2}$/.test(value);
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

/** A changed address is measured only while reservations are on; off, its old road time is just cleared (review of #1246). */
const notMeasured: Measure = async () => ({ ok: false, reason: "missing_endpoint" });
function routeLookup(env: Env): Measure | undefined {
  return reservationsMode(env as never) === "off" ? notMeasured : undefined;
}

export async function handleDriverUpdateBookingRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  // Booking edits are owner-only. Driver keys must not update trip/customer fields.
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — booking edits require the owner access key" },
      401,
      origin,
    );
  }

  const role: DashboardRole = "owner";

  let body: DriverBookingUpdateBody;
  try {
    body = (await request.json()) as DriverBookingUpdateBody;
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const token = String(body.token ?? "").trim();
  if (!token) {
    return jsonResponse({ error: "Missing token" }, 400, origin);
  }

  const record = await getTrackingJob(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }

  if (record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)) {
    const paidRecord = await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference);
    if (paidRecord?.status === "refunded" || paidRecord?.status === "cancelled") {
      return jsonResponse({ error: "This booking has been refunded" }, 409, origin);
    }
  }

  const previousDate = record.tripDate;
  const previousTime = record.tripTime;
  const previousPickup = record.pickupLabel;
  const previousDropoff = record.dropoffLabel;
  const previousMobile = record.customerMobile;
  const previousFlight = record.flightNumber ?? "";

  if (body.tripDate !== undefined) {
    const tripDate = String(body.tripDate).trim();
    if (!isValidDate(tripDate)) {
      return jsonResponse({ error: "Invalid trip date" }, 400, origin);
    }
    record.tripDate = tripDate;
  }

  if (body.tripTime !== undefined) {
    const tripTime = String(body.tripTime).trim();
    if (!isValidTime(tripTime)) {
      return jsonResponse({ error: "Invalid trip time" }, 400, origin);
    }
    record.tripTime = tripTime;
  }

  if (body.pickupLabel !== undefined) {
    record.pickupLabel = String(body.pickupLabel).trim();
  }

  if (body.dropoffLabel !== undefined) {
    record.dropoffLabel = String(body.dropoffLabel).trim();
  }

  if (body.customerMobile !== undefined) {
    record.customerMobile = String(body.customerMobile).trim();
  }

  if (body.flightNumber !== undefined) {
    const flightNumber = String(body.flightNumber).trim();
    record.flightNumber = flightNumber ? flightNumber.toUpperCase() : undefined;
  }

  const pickupAt = buildPickupDateTimeLocal(record.tripDate, record.tripTime);
  if (!pickupAt) {
    return jsonResponse({ error: "Invalid trip date or time" }, 400, origin);
  }

  const changed =
    record.tripDate !== previousDate ||
    record.tripTime !== previousTime ||
    record.pickupLabel !== previousPickup ||
    record.dropoffLabel !== previousDropoff ||
    record.customerMobile !== previousMobile ||
    (record.flightNumber ?? "") !== previousFlight;

  // A job marked paid in Booking jobs whose record wasn't updated when its driver job was moved (review of #1246, round
  // 2) is brought into line when the owner saves the driver job again, with nothing else changed: the job and its
  // reserved time follow the driver job, as for a move.
  const jobBehind = !changed && Boolean(record.paymentReference) && (await bookingJobBehindDriverJob(env.TRACKING_STORE, record).catch(() => false));
  if (!changed && !jobBehind) {
    return jsonResponse({ ok: true, job: await enrichDriverJob(record, env, origin, role) }, 200, origin);
  }

  const isReturnLeg = record.journeyLeg === "return";
  // Booking protection (19 Dec 2026): an edit here moves the booking's reserved time, exactly as the dashboard's
  // owner edit does (paid-booking-edit-handlers.ts). Before, the booking moved and the ledger kept the old time,
  // so the new time could be sold to someone else.
  const paidBefore =
    record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
      ? await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference)
      : null;
  // A job the owner marked paid in Booking jobs has no paid booking record: its reserved time follows the job,
  // so the job moves with its driver job. Its new time is held BEFORE anything is saved, and under enforcement
  // the edit is refused if the ledger can't take it (it is not on the recovery list). Once saved, the time moves
  // as the dashboard edit moves a paid booking's (review of #1246: a move overlapping the old time used to grow
  // the reservation instead).
  const journeyChanged =
    jobBehind ||
    record.tripDate !== previousDate ||
    record.tripTime !== previousTime ||
    (!isReturnLeg && (record.pickupLabel !== previousPickup || record.dropoffLabel !== previousDropoff));
  let jobChange: { before: BookingJobRecord; after: BookingJobRecord; sharedReference: boolean; held: boolean; copies: BookingJobRecord[] } | null = null;
  if (!paidBefore && record.paymentReference && journeyChanged) {
    const found = await bookingJobForReference(env.TRACKING_STORE, record.paymentReference, {
      leg: isReturnLeg ? "return" : "outbound",
      date: previousDate,
      time: previousTime,
    }).catch(() => ({ job: null, sharedReference: false, copies: [] as BookingJobRecord[] }));
    const job = found.job;
    if (bookingJobHoldsTime(job)) {
      let jobAfter: BookingJobRecord;
      if (isReturnLeg) {
        jobAfter = { ...job, returnDate: record.tripDate, returnTime: record.tripTime };
      } else {
        const route = await routeFieldsAfterAddressChange(env, job, { pickupLabel: record.pickupLabel, dropoffLabel: record.dropoffLabel }, routeLookup(env));
        jobAfter = {
          ...job,
          tripDate: record.tripDate,
          tripTime: record.tripTime,
          pickupLabel: record.pickupLabel,
          dropoffLabel: record.dropoffLabel,
          ...("routeDurationMinutes" in route
            ? { routeDurationMinutes: route.routeDurationMinutes ?? null, returnRouteDurationMinutes: route.returnRouteDurationMinutes ?? null, routeDistanceKm: route.routeDistanceKm ?? null }
            : {}),
        };
      }
      const protection = await holdBookingJobChange(env as never, job, jobAfter, { sharedReference: found.sharedReference });
      if (!protection.ok && reservationsMode(env as never) === "enforce") {
        return jsonResponse(
          {
            error: "We couldn't update your diary just now, so this booking has not been changed. Please try again in a minute.",
            code: "reservation_unavailable",
          },
          503,
          origin,
        );
      }
      jobChange = { before: job, after: jobAfter, sharedReference: found.sharedReference, held: protection.ok, copies: found.copies ?? [] };
    }
  }

  record.pickupAt = pickupAt;
  await saveTrackingJob(env.TRACKING_STORE, record);

  if (record.tripDate !== previousDate) {
    await reindexTrackingJobDate(env.TRACKING_STORE, token, previousDate, record.tripDate);
  }

  const warnings: string[] = [];

  if (jobChange) {
    // The Booking jobs list shows the job at the time its driver job and its reservation now have. A save that fails is
    // tried again: KV can fail for a moment.
    let saved = false;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      saved = await saveBookingJob(env.TRACKING_STORE, jobChange.after).then(
        () => true,
        () => false,
      );
    }
    if (saved) {
      // Its reserved time then moves: the old time released, the new one confirmed (adopting what was held above).
      if (jobChange.held) await settleBookingJobChange(env as never, jobChange.before, jobChange.after, { sharedReference: jobChange.sharedReference });
      // The Driver page's copy made for this journey moves with it, so it stays the job's copy (follow-up to #1283): the copy
      // at the job's time for this journey before the change. It is read again first and only its journey changes, so a
      // driver's answer saved meanwhile is kept. Best effort: a copy left at the old time is only held there again by the
      // backfill (and reported), never less.
      const before = jobChange.before;
      const beforeAt = isReturnLeg ? `${before.returnDate} ${before.returnTime}` : `${before.tripDate} ${before.tripTime}`;
      for (const copy of jobChange.copies) {
        if (`${copy.tripDate} ${copy.tripTime}` !== beforeAt) continue;
        try {
          const fresh = await getBookingJob(env.TRACKING_STORE, copy.id);
          if (!fresh || `${fresh.tripDate} ${fresh.tripTime}` !== beforeAt) continue;
          await saveBookingJob(env.TRACKING_STORE, { ...fresh, tripDate: record.tripDate, tripTime: record.tripTime, pickupLabel: record.pickupLabel, dropoffLabel: record.dropoffLabel });
        } catch {
          warnings.push("Driver-page copy of the booking job could not be updated");
        }
      }
    } else {
      // The driver job, which the owner will drive, is saved: its time is confirmed all the same, and he is told the job
      // record is behind and how to put it right (review of #1246, round 2: only a 45-minute hold kept the new time).
      warnings.push("Booking job could not be updated");
      await bookingJobNotSaved(env as never, jobChange.before, jobChange.after, { leg: isReturnLeg ? "return" : "outbound", held: jobChange.held, sharedReference: jobChange.sharedReference });
    }
  }

  if (record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE) && !jobChange) {
    // A return-leg card belongs to the booking's return journey. Its date and time go to the
    // booking's return fields; they must never be copied over the outbound journey (which used to
    // happen). The leg keeps its own addresses, so the booking's outbound addresses are left alone.
    // A changed address gets its road time measured again (or cleared), as the dashboard's owner edit does.
    const routePatch =
      !isReturnLeg && paidBefore
        ? await routeFieldsAfterAddressChange(env, paidBefore, { pickupLabel: record.pickupLabel, dropoffLabel: record.dropoffLabel }, routeLookup(env))
        : {};
    const updated = await updatePaidBookingFields(
      env.TRACKING_STORE,
      record.paymentReference,
      isReturnLeg
        ? {
            returnDate: record.tripDate,
            returnTime: record.tripTime,
            mobileNumber: record.customerMobile,
          }
        : {
            tripDate: record.tripDate,
            tripTime: record.tripTime,
            pickupLabel: record.pickupLabel,
            dropoffLabel: record.dropoffLabel,
            mobileNumber: record.customerMobile,
            ...routePatch,
          },
      { appendAudit: false },
    );
    // Shared reservations: the old time is released and the new time recorded, as for the dashboard's owner edit.
    // A new time that clashes with another booking is still saved; the owner is alerted. Never blocks the edit;
    // if the ledger can't be told, the booking goes on the recovery list (bookingChanged).
    if (updated && paidBefore) {
      await import("./booking-reservations-wiring")
        .then(({ bookingChanged }) => bookingChanged(env as never, paidBefore as never, updated as never))
        .catch(() => undefined);
    }
    const returnEventId = isReturnLeg && updated ? calendarEventIdsForEdit(updated).return : null;

    if (!updated) {
      warnings.push("Paid booking record could not be updated");
    } else if (isReturnLeg && !returnEventId) {
      // No separate calendar entry for the return: leave the outbound entry where it is.
    } else if (calendarConfigured(env) && updated.calendarEventIds.length > 0) {
      try {
        const serviceAccount = parseServiceAccountJson(env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON!);
        const accessToken = await getGoogleAccessToken(serviceAccount);
        const startDateTime = `${record.tripDate}T${record.tripTime}`;
        const updateNote =
          `Updated via driver dashboard at ${new Date().toISOString()}\n` +
          (record.tripDate !== previousDate || record.tripTime !== previousTime
            ? `Was: ${previousDate} ${previousTime}\nNow: ${record.tripDate} ${record.tripTime}\n`
            : "") +
          (record.pickupLabel !== previousPickup
            ? `Pickup was: ${previousPickup}\nPickup now: ${record.pickupLabel}\n`
            : "") +
          (record.dropoffLabel !== previousDropoff
            ? `Drop-off was: ${previousDropoff}\nDrop-off now: ${record.dropoffLabel}\n`
            : "");

        const result = await rescheduleCalendarEvents(
          accessToken,
          env.GOOGLE_CALENDAR_ID!.trim(),
          isReturnLeg && returnEventId ? [returnEventId] : [updated.calendarEventIds[0]!],
          {
            startDateTime,
            endDateTime: transferEventEndDateTime(startDateTime),
            location: record.pickupLabel,
            updateNote,
          },
        );

        if (result.errors.length > 0) {
          warnings.push(...result.errors.map((message) => `Calendar: ${message}`));
        }
      } catch (error) {
        warnings.push(
          error instanceof Error ? error.message : "Calendar update failed",
        );
      }
    }
  }

  if (record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)) {
    const fresh = await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference);
    if (fresh) {
      const flighty = await resyncFlightyFlightEvents(env, fresh);
      if (flighty.error) warnings.push(`Flight entry: ${flighty.error}`);
    }
  }

  const job = await enrichDriverJob(record, env, origin, role);

  return jsonResponse(
    {
      ok: true,
      job,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    200,
    origin,
  );
}
