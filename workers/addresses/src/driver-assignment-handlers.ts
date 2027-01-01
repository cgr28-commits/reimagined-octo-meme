import {
  buildDriverAssignmentEmail,
  driverEmailJobForLeg,
  type BookingJobRecord,
} from "../shared/booking-job";
import { authorizeDriverJobAction, driverPortalMagicLink } from "../shared/driver-portal-access";
import {
  assignmentIdentityFromProfile,
  driverProfileComplete,
  savedProfileAssignmentDecision,
  type DriverVehicleProfile,
} from "../shared/driver-vehicle";
import {
  applyDriverPayAssignment,
  clearDriverPayForDeassignment,
  driverPayBlocksDeassignment,
  driverPayBlocksReassignment,
  mutateDriverPayFields,
  oweDriverPayOnCompletion,
} from "../shared/driver-pay-ledger";
import {
  jobAssignmentStatus,
  journeyStatusOf,
  type JobAssignmentStatus,
  type TrackingJobRecord,
} from "../shared/tracking";
import { enrichDriverJob } from "./driver-booking-handlers";
import {
  isConfiguredDriver,
  listConfiguredDrivers,
  ownerAuthorized,
  type DashboardRole,
  type DriverAuthEnv,
} from "./driver-auth";
import { createDriverPortalLink, resolveAuthorizedSession } from "./driver-portal-session";
import { findSavedDriverProfileByEmail, getDriverVehicleProfile } from "./driver-vehicle-store";
import { corsHeaders } from "../shared/google-places";
import { getOwnerAccountProfile } from "./owner-profile-store";
import {
  deleteDriverAcceptToken,
  generateDriverAcceptToken,
  getBookingJob,
  saveBookingJob,
} from "./booking-job-store";
import {
  getTrackingJob,
  isTrackingJobCancelled,
  saveTrackingJob,
  trackingStoreConfigured,
} from "./tracking-store";
import { trySendEmail, type WorkerEmailEnv } from "./worker-email";
import { syncDurableDriverPayFromTracking } from "./driver-pay-sync";
import { getPaidBookingRecord, paidBookingStoreConfigured } from "./paid-booking-store";
import { remainingCashDueGbp } from "../shared/deposit-cash";
import { driverDetailsJobKey, sendCustomerDriverDetailsOnAccept } from "./customer-driver-details";
import {
  assignmentDetails, claimJourney, holderOfTracking, journeyLeg, journeyReference, longPast, NOBODY, portalHolds, staleCopy,
  type AuthorityEnv,
} from "./journey-authority";
import { jobAsHeld, repairSavedJob, tellOwnerIfDown } from "./journey-authority-records";

type Env = DriverAuthEnv &
  AuthorityEnv &
  WorkerEmailEnv & {
    TRACKING_STORE?: KVNamespace;
    AERODATABOX_RAPIDAPI_KEY?: string;
    SITE_URL?: string;
  };

const BUSINESS_NAME = "My Airport Taxi NI";
const DEFAULT_SITE_URL = "https://www.myairporttaxini.co.uk";

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function siteUrl(env: Env): string {
  return env.SITE_URL?.trim() || DEFAULT_SITE_URL;
}

function stopDriverSharing(record: TrackingJobRecord): void {
  record.sharingActive = false;
  delete record.driverLat;
  delete record.driverLng;
  delete record.driverUpdatedAt;
  delete record.activeDriverName;
}

function clearJobAssignment(record: TrackingJobRecord): void {
  delete record.assignedDriverName;
  delete record.assignmentStatus;
  delete record.assignedAt;
  delete record.acceptedAt;
  delete record.declinedAt;
  delete record.assignedDriverMobile;
  delete record.assignedDriverEmail;
  delete record.assignedDriverCarMake;
  delete record.assignedDriverCarModel;
  delete record.assignedDriverCarColour;
  delete record.assignedDriverReg;
  delete record.assignedDriverProfileKey;
  delete record.driverPayAmount;
  delete record.driverPayAmountPence;
  delete record.driverPayStatus;
  delete record.driverPayPaidAt;
  delete record.driverPayMethod;
  delete record.driverPayProviderReference;
  delete record.driverPayStatusUpdatedAt;
  delete record.driverPayDriverProfileKey;
  delete record.driverPayDriverName;
  stopDriverSharing(record);
}

async function resolveSavedAssignmentProfile(
  store: KVNamespace,
  profileKey: string,
  email: string,
): Promise<
  | { ok: true; profile: DriverVehicleProfile | null }
  | { ok: false; error: string }
> {
  if (profileKey) {
    const loaded = await getDriverVehicleProfile(store, profileKey);
    const decision = savedProfileAssignmentDecision({
      requestedProfileKey: profileKey,
      loadedProfile: loaded,
      suppliedEmail: email,
    });
    if (!decision.ok) return decision;
    return { ok: true, profile: decision.profile };
  }
  if (email) {
    const byEmail = await findSavedDriverProfileByEmail(store, email);
    if (byEmail && driverProfileComplete(byEmail)) {
      return { ok: true, profile: byEmail };
    }
  }
  return { ok: true, profile: null };
}

async function clearLinkedBookingAssignment(
  store: KVNamespace,
  record: TrackingJobRecord,
): Promise<void> {
  const ids = [record.paymentReference?.trim(), `track-${record.token}`].filter(
    (id): id is string => Boolean(id),
  );
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const job = await getBookingJob(store, id);
    if (!job) continue;
    await deleteDriverAcceptToken(store, job.driverAcceptToken);
    await saveBookingJob(store, {
      ...job,
      driverAssignmentStatus: "unassigned",
      driverAcceptToken: undefined,
      driverProfileKey: undefined,
      driverFirstName: undefined,
      driverEmail: undefined,
      driverMobile: undefined,
      driverCarMake: undefined,
      driverCarModel: undefined,
      driverCarColour: undefined,
      driverReg: undefined,
      driverPayAmount: undefined,
      driverPayAmountPence: undefined,
      driverAcceptedAt: undefined,
      driverDeclinedAt: undefined,
    });
  }
}

/**
 * Shared reservations (Stage 2c): a job that no other driver has accepted is the owner's own time.
 * Called after the owner offers a job or takes one back. A claim that is already the owner's is left
 * as it is. Never throws: the owner's change must not depend on the ledger.
 */
async function returnJobToOwnerOnLedger(env: Env, record: TrackingJobRecord): Promise<void> {
  if (!record.paymentReference || !paidBookingStoreConfigured(env.TRACKING_STORE)) return;
  try {
    const paidRecord = await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference);
    if (!paidRecord) return;
    const { jobReturnedToOwner } = await import("./booking-reservations-wiring");
    await jobReturnedToOwner(env as never, paidRecord, record.journeyLeg === "return" ? "return" : "outbound");
  } catch {
    // Fail-open: the owner's change stands.
  }
}

function assignmentFields(record: TrackingJobRecord) {
  return {
    assignedDriverName: record.assignedDriverName,
    assignmentStatus: jobAssignmentStatus(record),
    assignedAt: record.assignedAt,
    acceptedAt: record.acceptedAt,
    declinedAt: record.declinedAt,
  };
}

function bookingJobFromTracking(
  record: TrackingJobRecord,
  id: string,
): BookingJobRecord {
  return {
    id,
    createdAt: record.createdAt || new Date().toISOString(),
    status: "paid",
    kind: "booking-request",
    customerName: record.customerName,
    customerEmail: record.customerEmail ?? "",
    customerMobile: record.customerMobile,
    tripLabel: "Airport transfer",
    pickupLabel: record.pickupLabel,
    dropoffLabel: record.dropoffLabel,
    returnJourney: false,
    tripDate: record.tripDate,
    tripTime: record.tripTime,
    flightNumber: record.flightNumber,
    passengers: 1,
    suitcases: 0,
    vehicle: "",
    isAirportTrip: Boolean(record.isAirportTrip),
    airportCode: record.airportCode,
    isFromAirport: record.isFromAirport,
    paymentReference: record.paymentReference || id,
    paidAt: new Date().toISOString(),
    amountPaidLabel: undefined,
  };
}

export async function handleDriverRosterRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }

  return jsonResponse(
    {
      ok: true,
      drivers: listConfiguredDrivers(env),
    },
    200,
    origin,
  );
}

export async function handleDriverAssignRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const token = String(body.token ?? "").trim();
  const driverFirstName = String(body.driverFirstName ?? body.driverName ?? "").trim();
  const driverEmail = String(body.driverEmail ?? "").trim().toLowerCase();
  const driverMobile = String(body.driverMobile ?? body.driverPhone ?? "").trim();
  const driverCarMake = String(body.driverCarMake ?? "").trim();
  const driverCarModel = String(body.driverCarModel ?? "").trim();
  const driverCarColour = String(body.driverCarColour ?? "").trim();
  const driverReg = String(body.driverReg ?? "").trim().toUpperCase();
  const driverPayAmount = String(body.driverPayAmount ?? "").trim();
  const requestedProfileKey = String(body.driverProfileKey ?? body.profileKey ?? "").trim();
  const emailAssign = Boolean(driverEmail || driverPayAmount);

  if (!token || !driverFirstName) {
    return jsonResponse({ error: "Missing token or driver name" }, 400, origin);
  }

  if (emailAssign) {
    if (!driverEmail || !driverPayAmount) {
      return jsonResponse(
        { error: "Enter driver email and the amount you are paying them" },
        400,
        origin,
      );
    }
    if (!driverMobile) {
      return jsonResponse({ error: "Enter the driver’s mobile number" }, 400, origin);
    }
    if (!driverCarMake || !driverCarModel || !driverCarColour || !driverReg) {
      return jsonResponse(
        { error: "Complete the driver’s vehicle details (make, model, colour, registration) before assigning" },
        400,
        origin,
      );
    }
    if (!driverEmail.includes("@")) {
      return jsonResponse({ error: "Enter a valid driver email" }, 400, origin);
    }
  } else if (!isConfiguredDriver(env, driverFirstName)) {
    return jsonResponse(
      { error: "Unknown driver — check DRIVER_ROSTER or DRIVER_NAME" },
      400,
      origin,
    );
  }

  const record = await getTrackingJob(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }

  if (isTrackingJobCancelled(record)) {
    return jsonResponse({ error: record.unsuccessfulPickup ? "This pickup was recorded as unsuccessful, so the job is closed" : "This booking has been cancelled" }, 409, origin);
  }

  const paidBlock = driverPayBlocksReassignment(record);
  if (paidBlock) {
    return jsonResponse({ error: paidBlock }, 409, origin);
  }

  const resolvedProfile = await resolveSavedAssignmentProfile(
    env.TRACKING_STORE,
    requestedProfileKey,
    driverEmail,
  );
  if (!resolvedProfile.ok) {
    return jsonResponse({ error: resolvedProfile.error }, 400, origin);
  }
  const assignedProfile = resolvedProfile.profile;
  const identity = assignedProfile ? assignmentIdentityFromProfile(assignedProfile) : null;

  const now = new Date().toISOString();
  const seen = holderOfTracking(record);
  record.assignedDriverName = identity?.driverFirstName || driverFirstName;
  record.assignmentStatus = "pending";
  record.assignedAt = now;
  delete record.acceptedAt;
  delete record.declinedAt;
  // Snapshot operational driver details onto the tracking job (immutable for this journey).
  const assignedMobile = identity?.driverMobile || driverMobile;
  const assignedEmail = identity?.driverEmail || driverEmail;
  const assignedMake = identity?.driverCarMake || driverCarMake;
  const assignedModel = identity?.driverCarModel || driverCarModel;
  const assignedColour = identity?.driverCarColour || driverCarColour;
  const assignedReg = identity?.driverReg || driverReg;
  if (assignedMobile) record.assignedDriverMobile = assignedMobile;
  else delete record.assignedDriverMobile;
  if (assignedEmail) record.assignedDriverEmail = assignedEmail;
  else delete record.assignedDriverEmail;
  if (assignedMake) record.assignedDriverCarMake = assignedMake;
  else delete record.assignedDriverCarMake;
  if (assignedModel) record.assignedDriverCarModel = assignedModel;
  else delete record.assignedDriverCarModel;
  if (assignedColour) record.assignedDriverCarColour = assignedColour;
  else delete record.assignedDriverCarColour;
  if (assignedReg) record.assignedDriverReg = assignedReg;
  else delete record.assignedDriverReg;
  if (driverPayAmount) {
    const applied = applyDriverPayAssignment(record, {
      amountInput: driverPayAmount,
      driverName: identity?.driverFirstName || driverFirstName,
      profileKey: assignedProfile?.profileKey,
      nowIso: now,
    });
    if (!applied.ok) {
      return jsonResponse({ error: applied.error }, 400, origin);
    }
    mutateDriverPayFields(record, applied.record);
    if (journeyStatusOf(record) === "completed") {
      const owed = oweDriverPayOnCompletion(record, { nowIso: now, cancelled: false });
      if (owed.changed) mutateDriverPayFields(record, owed.job);
    }
  } else {
    const cleared = clearDriverPayForDeassignment(record);
    if (!cleared.ok) {
      return jsonResponse({ error: cleared.error }, 409, origin);
    }
    mutateDriverPayFields(record, cleared.record);
  }
  if (assignedProfile) record.assignedDriverProfileKey = assignedProfile.profileKey;
  else delete record.assignedDriverProfileKey;
  stopDriverSharing(record);

  // The lock decides first (#1411). Nothing is saved or sent unless this claim wins.
  const leg = journeyLeg(record);
  const claim = await claimJourney(env, {
    reference: journeyReference(record), legs: [leg], to: holderOfTracking(record), details: assignmentDetails(record), actor: "owner", route: "driver.assign",
    tripDate: record.tripDate, decide: (current, is) => portalHolds(current) ?? staleCopy(seen, current, is),
    recorded: async () => seen,
  });
  if (!claim.ok) {
    await repairSavedJob(env, record);
    return jsonResponse({ error: claim.error }, claim.status, origin);
  }
  if (claim.versions[leg]) record.assignmentVersion = claim.versions[leg];

  await saveTrackingJob(env.TRACKING_STORE, record);
  await syncDurableDriverPayFromTracking(env.TRACKING_STORE, record, env);
  // Shared reservations (Stage 2c): until the new driver accepts, the job is the owner's time
  // (also when it was another driver's before this change).
  await returnJobToOwnerOnLedger(env, record);

  let emailed = false;
  let acceptUrl: string | undefined;
  let emailError: string | undefined;

  if (emailAssign) {
    const bookingId =
      record.paymentReference?.trim() ||
      String(body.bookingJobId ?? "").trim() ||
      `track-${token}`;

    let bookingJob = await getBookingJob(env.TRACKING_STORE, bookingId);
    if (!bookingJob && record.paymentReference?.trim()) {
      bookingJob = await getBookingJob(env.TRACKING_STORE, record.paymentReference.trim());
    }
    if (!bookingJob) {
      bookingJob = bookingJobFromTracking(record, bookingId);
    }

    if (bookingJob.status === "awaiting_payment") {
      bookingJob = {
        ...bookingJob,
        status: "paid",
        paidAt: now,
        paymentReference: bookingJob.paymentReference || record.paymentReference || bookingJob.id,
      };
    }

    const acceptToken = generateDriverAcceptToken();
    if (bookingJob.driverAcceptToken && bookingJob.driverAcceptToken !== acceptToken) {
      await deleteDriverAcceptToken(env.TRACKING_STORE, bookingJob.driverAcceptToken);
    }
    const updatedBooking: BookingJobRecord = {
      ...bookingJob,
      driverFirstName: identity?.driverFirstName || driverFirstName,
      driverEmail: identity?.driverEmail || driverEmail,
      driverMobile: identity?.driverMobile || driverMobile || undefined,
      driverCarMake: identity?.driverCarMake || driverCarMake || undefined,
      driverCarModel: identity?.driverCarModel || driverCarModel || undefined,
      driverCarColour: identity?.driverCarColour || driverCarColour || undefined,
      driverReg: identity?.driverReg || driverReg || undefined,
      driverPayAmount: record.driverPayAmount,
      driverPayAmountPence: record.driverPayAmountPence,
      driverProfileKey: assignedProfile?.profileKey,
      driverAssignmentStatus: "pending",
      driverAcceptToken: acceptToken,
      assignedLeg: record.journeyLeg === "return" ? "return" : "outbound",
      assignmentVersions: claim.versions[leg] ? { [leg]: claim.versions[leg] } : undefined,
      assignedAt: now,
      driverAcceptedAt: undefined,
      driverDeclinedAt: undefined,
    };

    await saveBookingJob(env.TRACKING_STORE, updatedBooking);

    acceptUrl = `${siteUrl(env).replace(/\/$/, "")}/driver-accept/?token=${encodeURIComponent(acceptToken)}`;
    let portalUrl: string | undefined;
    if (assignedProfile) {
      const accessToken = await createDriverPortalLink(env.TRACKING_STORE, {
        profileKey: assignedProfile.profileKey,
        driverName: identity?.driverFirstName || assignedProfile.displayName || driverFirstName,
      });
      portalUrl = driverPortalMagicLink(siteUrl(env), accessToken);
    }
    const paidRecord =
      paidBookingStoreConfigured(env.TRACKING_STORE) && record.paymentReference
        ? await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference)
        : null;
    const cashDue = paidRecord ? remainingCashDueGbp(paidRecord) : 0;
    const email = buildDriverAssignmentEmail({
      job: driverEmailJobForLeg(updatedBooking, record),
      meetGreetSelected: typeof paidRecord?.meetGreetFeeGbp === "number" && record.journeyLeg !== "return",
      acceptUrl,
      businessName: BUSINESS_NAME,
      ...(cashDue > 0 ? { cashBalanceDue: cashDue } : {}),
      ...(portalUrl ? { portalUrl } : {}),
    });

    const sendResult = await trySendEmail(env, {
      to: identity?.driverEmail || driverEmail,
      toName: identity?.driverFirstName || driverFirstName,
      subject: email.subject,
      body: email.text,
      htmlBody: email.html,
      requireHtml: true,
    });

    emailed = sendResult.sent;
    if (!sendResult.sent) {
      emailError = sendResult.error || "Failed to email driver";
    } else {
      // Always keep an owner copy of exactly what the driver was emailed.
      const ownerTo = "bookings@myairporttaxini.co.uk";
      const ownerCopy = await trySendEmail(env, {
        to: ownerTo,
        toName: BUSINESS_NAME,
        subject: `[Driver assignment copy] ${email.subject}`,
        body:
          `This is a copy of the assignment email sent to ${identity?.driverFirstName || driverFirstName} <${identity?.driverEmail || driverEmail}>.\n\n` +
          email.text,
        htmlBody: email.html,
        requireHtml: true,
      });
      if (!ownerCopy.sent) {
        console.warn("Owner driver-assignment copy failed", ownerCopy.error);
      }
    }
  }

  // Owner assigned the job to himself: no accept step, so send the customer
  // their driver details now (same email other drivers' customers get).
  if (!emailAssign && (await rosterNameIsOwner(env, record.assignedDriverName ?? driverFirstName))) {
    const paid =
      !record.customerEmail?.trim() && record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
        ? await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference).catch(() => null)
        : null;
    const sent = await sendCustomerDriverDetailsOnAccept(env, {
      jobKey: driverDetailsJobKey(record.paymentReference || record.token, record.journeyLeg),
      customerName: record.customerName,
      customerEmail: record.customerEmail?.trim() || paid?.customerEmail,
      customerMobile: record.customerMobile?.trim() || paid?.mobileNumber,
      tripDate: record.tripDate,
      tripTime: record.tripTime,
      pickupLabel: record.pickupLabel,
      dropoffLabel: record.dropoffLabel,
      driverName: record.assignedDriverName,
      driverEmail: record.assignedDriverEmail,
      driverMobile: record.assignedDriverMobile,
      carMake: record.assignedDriverCarMake,
      carModel: record.assignedDriverCarModel,
      carColour: record.assignedDriverCarColour,
      registration: record.assignedDriverReg,
      ownerIsDriver: true,
      paymentReference: record.paymentReference,
      journeyLeg: record.journeyLeg ?? "outbound",
      airportCode: record.airportCode,
      assignmentVersion: record.assignmentVersion,
    }).catch((error: unknown) => ({ sent: false as const, reason: "send_failed" as const, error: String(error) }));
    if (!sent.sent && sent.reason === "send_failed") {
      console.warn("Customer driver-details email (owner self-assign) failed", sent.error);
    }
  }

  const role: DashboardRole = "owner";
  const job = await enrichDriverJob(record, env, origin, role);

  if (emailAssign && !emailed) {
    return jsonResponse(
      {
        ok: false,
        error: emailError || "Failed to email driver",
        job,
        acceptUrl,
        ...assignmentFields(record),
      },
      502,
      origin,
    );
  }

  return jsonResponse(
    {
      ok: true,
      job,
      emailed,
      acceptUrl,
      ...assignmentFields(record),
    },
    200,
    origin,
  );
}

/** Roster self-assign by the owner: name matches the owner profile, or the roster is just the owner. */
async function rosterNameIsOwner(env: Env, name: string): Promise<boolean> {
  const first = (value: string | null | undefined) =>
    String(value ?? "").trim().split(/\s+/)[0]?.toLowerCase() || "";
  const assigned = first(name);
  if (!assigned || !env.TRACKING_STORE) return false;
  const owner = await getOwnerAccountProfile(env.TRACKING_STORE).catch(() => null);
  const ownerFirst = first(owner?.displayName);
  if (ownerFirst) return ownerFirst === assigned;
  const roster = listConfiguredDrivers(env);
  return roster.length === 1 && first(roster[0]) === assigned;
}

export async function handleDriverDeassignRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  if (!ownerAuthorized(request, env)) {
    return jsonResponse({ error: "Unauthorized — owner access required" }, 401, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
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

  if (isTrackingJobCancelled(record)) {
    return jsonResponse({ error: record.unsuccessfulPickup ? "This pickup was recorded as unsuccessful, so the job is closed" : "This booking has been cancelled" }, 409, origin);
  }

  const paidDeassignBlock = driverPayBlocksDeassignment(record);
  if (paidDeassignBlock) {
    return jsonResponse({ error: paidDeassignBlock }, 409, origin);
  }

  if (jobAssignmentStatus(record) === "unassigned") {
    return jsonResponse({ error: "This job is not assigned to a driver" }, 409, origin);
  }

  const seen = holderOfTracking(record);
  const leg = journeyLeg(record);
  const claim = await claimJourney(env, {
    reference: journeyReference(record), legs: [leg], to: NOBODY, actor: "owner", route: "driver.deassign",
    tripDate: record.tripDate, decide: (current, is) => (current.kind === "none" ? "done" : portalHolds(current) ?? staleCopy(seen, current, is)),
    recorded: async () => seen,
  });
  if (!claim.ok) {
    await repairSavedJob(env, record);
    return jsonResponse({ error: claim.error }, claim.status, origin);
  }

  await clearLinkedBookingAssignment(env.TRACKING_STORE, record);
  clearJobAssignment(record);
  if (claim.versions[leg]) record.assignmentVersion = claim.versions[leg];
  await saveTrackingJob(env.TRACKING_STORE, record);
  await syncDurableDriverPayFromTracking(env.TRACKING_STORE, record, env);
  // Shared reservations (Stage 2c): the job is the owner's own again, so its time is his again.
  await returnJobToOwnerOnLedger(env, record);

  const job = await enrichDriverJob(record, env, origin, "owner");

  return jsonResponse(
    {
      ok: true,
      job,
      ...assignmentFields(record),
    },
    200,
    origin,
  );
}

export async function handleDriverAssignmentResponseRequest(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!trackingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Live tracking is not configured" }, 503, origin);
  }

  const session = await resolveAuthorizedSession(request, env);
  if (!session.authorized || session.role !== "driver" || (!session.driverName && !session.profileKey)) {
    return jsonResponse({ error: "Unauthorized — driver access required" }, 401, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400, origin);
  }

  const token = String(body.token ?? "").trim();
  const action = String(body.action ?? "").trim().toLowerCase();

  if (!token || (action !== "accept" && action !== "decline")) {
    return jsonResponse({ error: "Missing token or invalid action (accept/decline)" }, 400, origin);
  }

  const record = await getTrackingJob(env.TRACKING_STORE, token);
  if (!record) {
    return jsonResponse({ error: "Job not found" }, 404, origin);
  }

  if (isTrackingJobCancelled(record)) {
    return jsonResponse({ error: record.unsuccessfulPickup ? "This pickup was recorded as unsuccessful, so the job is closed" : "This booking has been cancelled" }, 409, origin);
  }

  if (jobAssignmentStatus(record) !== "pending") {
    return jsonResponse({ error: "This job is not awaiting your response" }, 409, origin);
  }

  const accessError = authorizeDriverJobAction(session, record, body, "view") ?? authorizeDriverJobAction(session, (await jobAsHeld(env, record)).job, body, "view");
  if (accessError) {
    return jsonResponse({ error: accessError }, 403, origin);
  }

  const now = new Date().toISOString();
  const seen = holderOfTracking(record);
  if (action === "accept") {
    record.assignmentStatus = "accepted";
    record.acceptedAt = now;
    delete record.declinedAt;
  } else {
    record.assignmentStatus = "declined";
    record.declinedAt = now;
    delete record.acceptedAt;
    stopDriverSharing(record);
  }

  // The lock decides first (#1411): only the driver being asked now can answer.
  const leg = journeyLeg(record);
  const claim = await claimJourney(env, {
    reference: journeyReference(record), legs: [leg], to: holderOfTracking(record), details: assignmentDetails(record), actor: "driver", route: `driver.assignment.${action}`,
    tripDate: record.tripDate,
    decide: async (current, is) => {
      const asked = record.assignmentVersion;
      if (longPast(record.tripDate)) return { code: "trip_past", message: "This trip is long past, so it can't be answered now." };
      const mine = await is(seen);
      if (action === "accept" && mine && current.state === "accepted") return "done";
      if (action === "decline" && current.kind === "none" && current.enforced && current.version > (asked ?? 0)) return "done";
      if (!mine || current.state !== "offered") return { code: "not_waiting", message: "This job is no longer waiting for your answer. Refresh My Jobs." };
      return asked && current.enforced && asked !== current.version ? { code: "stale_answer", message: "This job has changed since you were asked. Refresh My Jobs and check it again." } : null;
    },
    recorded: async () => seen,
  });
  if (!claim.ok) {
    await tellOwnerIfDown(env, claim);
    await repairSavedJob(env, record);
    return jsonResponse({ error: claim.error }, claim.status, origin);
  }
  if (claim.versions[leg]) record.assignmentVersion = claim.versions[leg];

  await saveTrackingJob(env.TRACKING_STORE, record);

  // Shared reservations (Stage 2c): an accepted job is now that driver's time, not the owner's.
  if (action === "accept" && record.paymentReference && record.assignedDriverName && paidBookingStoreConfigured(env.TRACKING_STORE)) {
    try {
      const paidRecord = await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference);
      if (paidRecord) {
        const { driverAssigned } = await import("./booking-reservations-wiring");
        const { identityOfTrackingJob } = await import("./owner-driver-identity");
        // The owner accepting through his own driver profile keeps the job on his time (18 Dec 2026).
        await driverAssigned(env as never, paidRecord, record.journeyLeg === "return" ? "return" : "outbound", identityOfTrackingJob(record));
      }
    } catch {
      // Fail-open: the driver's acceptance stands.
    }
  }

  if (action === "accept") {
    // Email the customer their driver's first name, mobile and partial reg.
    // Never blocks the driver's accept: failures are logged only.
    const paid =
      !record.customerEmail?.trim() && record.paymentReference && paidBookingStoreConfigured(env.TRACKING_STORE)
        ? await getPaidBookingRecord(env.TRACKING_STORE, record.paymentReference).catch(() => null)
        : null;
    const sent = await sendCustomerDriverDetailsOnAccept(env, {
      jobKey: driverDetailsJobKey(record.paymentReference || record.token, record.journeyLeg),
      customerName: record.customerName,
      customerEmail: record.customerEmail?.trim() || paid?.customerEmail,
      customerMobile: record.customerMobile?.trim() || paid?.mobileNumber,
      tripDate: record.tripDate,
      tripTime: record.tripTime,
      pickupLabel: record.pickupLabel,
      dropoffLabel: record.dropoffLabel,
      driverName: record.assignedDriverName,
      driverEmail: record.assignedDriverEmail,
      driverMobile: record.assignedDriverMobile,
      carMake: record.assignedDriverCarMake,
      carModel: record.assignedDriverCarModel,
      carColour: record.assignedDriverCarColour,
      registration: record.assignedDriverReg,
      paymentReference: record.paymentReference,
      journeyLeg: record.journeyLeg ?? "outbound",
      airportCode: record.airportCode,
      assignmentVersion: record.assignmentVersion,
    }).catch((error: unknown) => ({ sent: false as const, reason: "send_failed" as const, error: String(error) }));
    if (!sent.sent && sent.reason === "send_failed") {
      console.warn("Customer driver-details email failed", sent.error);
    }
  }

  const job = await enrichDriverJob(record, env, origin, "driver");

  return jsonResponse(
    {
      ok: true,
      action,
      job,
      ...assignmentFields(record),
    },
    200,
    origin,
  );
}

export type { JobAssignmentStatus };
