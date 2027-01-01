/**
 * "Assign to me" in the Driver App (#1411). Owner key only:
 *   GET  /owner/self-assign   his upcoming journeys: the ones he can take, the ones he has taken, and the rest with why not
 *   POST /owner/self-assign   {token, profileKey, expectedFarePence}: take one
 *
 * A driver session is always refused, even the owner's own My Jobs session: a driver session never becomes the owner.
 * The journey goes to one of his own saved driver profiles, matched on his email, mobile or registration, never on a
 * name alone. His full fare is recorded beside the journey. It is never driver pay and no money moves.
 *
 * Another driver's journey is never taken here. He takes it back in the Owner Dashboard first, as he does today.
 */
import { corsHeaders } from "../shared/google-places";
import { assignmentIdentityFromProfile, driverProfileComplete, OWNER_VEHICLE_PROFILE_KEY, type DriverVehicleProfile } from "../shared/driver-vehicle";
import { clearDriverPayForDeassignment, mutateDriverPayFields } from "../shared/driver-pay-ledger";
import { fullFareForLeg, journeyHolder, selfAssignBlock, type JourneyLeg } from "../shared/owner-self-assign";
import { remainingCashDueGbp } from "../shared/deposit-cash";
import { jobAssignmentStatus, type TrackingJobRecord } from "../shared/tracking";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { deleteDriverAcceptToken, getBookingJob, saveBookingJob } from "./booking-job-store";
import { driverDetailsJobKey, sendCustomerDriverDetailsOnAccept } from "./customer-driver-details";
import type { D1Like } from "./driver-accounts";
import { resolveDriverSession, type DriverAuthEnv } from "./driver-auth";
import { syncDurableDriverPayFromTracking } from "./driver-pay-sync";
import { getDriverVehicleProfile, listOwnerVehicleProfileOptions } from "./driver-vehicle-store";
import { identityOfTrackingJob, mobileDigits, registrationKey } from "./owner-driver-identity";
import { getOwnerAccountProfile } from "./owner-profile-store";
import { getPaidBookingRecord, paidBookingStoreConfigured } from "./paid-booking-store";
import { getTrackingJob, listUpcomingTrackingJobs, saveTrackingJob, trackingStoreConfigured } from "./tracking-store";
import type { WhatsAppTemplateEnv } from "./whatsapp-templates";
import type { WorkerEmailEnv } from "./worker-email";

type Env = DriverAuthEnv & WorkerEmailEnv & WhatsAppTemplateEnv & { TRACKING_STORE?: KVNamespace; DRIVER_DB?: D1Like };

const DAYS_AHEAD = 60;

export function isOwnerSelfAssignPath(pathname: string): boolean {
  return pathname === "/owner/self-assign" || pathname === "/api/owner/self-assign";
}

/** His own complete driver profiles. The spare "owner" slot comes last: his My Jobs link uses the others. */
async function ownDriverProfiles(store: KVNamespace): Promise<DriverVehicleProfile[]> {
  const owner = await getOwnerAccountProfile(store);
  if (!owner) return [];
  const email = owner.email?.trim().toLowerCase();
  const mobile = mobileDigits(owner.mobile);
  const registration = registrationKey(owner.registration);
  const options = await listOwnerVehicleProfileOptions(store, []);
  const profiles = await Promise.all(options.map((option) => getDriverVehicleProfile(store, option.profileKey)));
  return profiles
    .filter((p): p is DriverVehicleProfile => Boolean(p && driverProfileComplete(p)))
    .filter(
      (p) =>
        (Boolean(email) && p.email.trim().toLowerCase() === email) ||
        (Boolean(mobile) && mobileDigits(p.mobile) === mobile) ||
        (Boolean(registration) && registrationKey(p.registration) === registration),
    )
    .sort((a, b) => Number(a.profileKey === OWNER_VEHICLE_PROFILE_KEY) - Number(b.profileKey === OWNER_VEHICLE_PROFILE_KEY));
}

const legOf = (job: TrackingJobRecord): JourneyLeg => (job.journeyLeg === "return" ? "return" : "outbound");

/** Driver Portal: a live offer or confirmed job for this journey, which the booking record may not show. */
async function portalBlock(db: D1Like | undefined, reference: string, leg: JourneyLeg, nowIso: string): Promise<string | null> {
  if (!db) return null;
  const live = await db
    .prepare(
      `SELECT d.name AS name FROM driver_jobs j JOIN drivers d ON d.id = j.driver_id
       WHERE j.booking_reference = ? AND j.leg = ? AND j.status IN ('confirmed','on_the_way','arrived')`,
    )
    .bind(reference, leg)
    .first<{ name: string }>();
  if (live) return `${live.name} already has this journey in the Driver Portal. Take it back in the Owner Dashboard first.`;
  const offer = await db
    .prepare("SELECT id FROM job_offers WHERE booking_reference = ? AND leg = ? AND status = 'open' AND expires_at > ?")
    .bind(reference, leg, nowIso)
    .first<{ id: string }>();
  return offer ? "This journey is on offer to drivers. Withdraw the offer in the Owner Dashboard first." : null;
}

/** An assignment recorded on the booking only (by email or the portal), not on the journey. */
async function bookingBlock(store: KVNamespace, reference: string, leg: JourneyLeg, returnJourney: boolean): Promise<string | null> {
  const job = await getBookingJob(store, reference);
  if (job?.driverAssignmentStatus !== "pending" && job?.driverAssignmentStatus !== "accepted") return null;
  // On a return booking the record names one journey's driver. Without a leg, it could be this one.
  if (returnJourney && job.assignedLeg && job.assignedLeg !== leg) return null;
  return `${job.driverFirstName?.trim() || "Another driver"} already has this booking. Take it back in the Owner Dashboard first.`;
}

async function bookingOf(store: KVNamespace, job: TrackingJobRecord): Promise<PaidBookingRecord | null> {
  const reference = job.paymentReference?.trim();
  return reference && paidBookingStoreConfigured(store) ? getPaidBookingRecord(store, reference) : null;
}

type Look = { state: "available" | "mine" | "blocked"; reason?: string; farePence?: number; estimatedSplit?: boolean; booking: PaidBookingRecord | null };

/** One set of rules for the list and for taking a journey, so the button never promises what the server refuses. */
async function look(env: Env, store: KVNamespace, job: TrackingJobRecord, ownKeys: string[], now: Date): Promise<Look> {
  const booking = await bookingOf(store, job);
  const leg = legOf(job);
  const blocked = (reason: string): Look => ({ state: "blocked", reason, booking });
  const pickup = parseLondonLocalDateTime(job.tripDate, job.tripTime);
  const notAllowed = selfAssignBlock(job, booking, now.getTime(), pickup ? pickup.getTime() : null);
  const holder = journeyHolder(job, ownKeys);
  const fare = booking ? fullFareForLeg(booking, leg) : null;
  const fareFields = fare?.ok ? { farePence: fare.farePence, estimatedSplit: fare.estimatedSplit } : {};
  if (notAllowed || !booking) return blocked(notAllowed ?? "There is no confirmed payment record for this journey.");
  if (holder === "me") return { state: "mine", booking, ...fareFields };
  if (holder === "other") {
    const waiting = jobAssignmentStatus(job) === "pending" ? "has been asked to take" : "has";
    return blocked(`${job.assignedDriverName?.trim() || "Another driver"} ${waiting} this journey. Take it back in the Owner Dashboard first.`);
  }
  const reference = booking.paymentReference;
  const elsewhere =
    (await bookingBlock(store, reference, leg, booking.returnJourney)) ?? (await portalBlock(env.DRIVER_DB, reference, leg, now.toISOString()));
  if (elsewhere) return blocked(elsewhere);
  if (job.driverPayStatus === "paid") return blocked("A driver payment is already recorded for this journey, so it can't be changed here.");
  if (!fare?.ok) return blocked(fare?.reason ?? "The fare could not be worked out.");
  // Half of the total is only a guide. A guess is never recorded as his fare (review of #1464).
  if (fare.estimatedSplit)
    return { ...blocked("This return booking has no separate price for each journey, so its fare can't be recorded here."), ...fareFields };
  return { state: "available", booking, ...fareFields };
}

function view(job: TrackingJobRecord, l: Look) {
  const cash = l.booking ? remainingCashDueGbp(l.booking) : 0;
  return {
    token: job.token,
    state: l.state,
    ...(l.reason ? { reason: l.reason } : {}),
    customerName: job.customerName,
    pickupLabel: job.pickupLabel,
    dropoffLabel: job.dropoffLabel,
    tripDate: job.tripDate,
    tripTime: job.tripTime,
    journeyLeg: legOf(job),
    returnBooking: Boolean(l.booking?.returnJourney),
    ...(l.farePence ? { farePence: l.farePence, estimatedSplit: l.estimatedSplit } : {}),
    ...(l.state === "mine" && job.ownerAllocation ? { recordedFarePence: job.ownerAllocation.farePence } : {}),
    ...(cash > 0 ? { bookingCashDue: cash } : {}),
  };
}

/** The booking record shows him as the driver too, as for any accepted driver, but with no pay. */
async function recordOnBooking(store: KVNamespace, booking: PaidBookingRecord, leg: JourneyLeg, profile: DriverVehicleProfile, nowIso: string): Promise<void> {
  const job = await getBookingJob(store, booking.paymentReference);
  if (!job) return;
  const hadThisLeg = job.assignedLeg === leg;
  // It names one driver for the whole booking, so on a return booking it is only tidied for this journey.
  if (booking.returnJourney && !hadThisLeg) return;
  await deleteDriverAcceptToken(store, job.driverAcceptToken);
  const me = assignmentIdentityFromProfile(profile);
  await saveBookingJob(store, {
    ...job,
    driverAccountId: undefined,
    driverAcceptToken: undefined,
    driverPayAmount: undefined,
    driverPayAmountPence: undefined,
    driverDeclinedAt: undefined,
    driverProfileKey: me.driverProfileKey,
    driverFirstName: me.driverFirstName,
    driverEmail: me.driverEmail,
    driverMobile: me.driverMobile,
    driverCarMake: me.driverCarMake,
    driverCarModel: me.driverCarModel,
    driverCarColour: me.driverCarColour,
    driverReg: me.driverReg,
    driverAssignmentStatus: "accepted",
    assignedLeg: leg,
    assignedAt: nowIso,
    driverAcceptedAt: nowIso,
  });
}

/** Tells the customer who is driving: the same once-only message they get when any driver accepts. */
async function tellCustomer(env: Env, job: TrackingJobRecord, booking: PaidBookingRecord): Promise<string> {
  const result = await sendCustomerDriverDetailsOnAccept(env, {
    jobKey: driverDetailsJobKey(booking.paymentReference, job.journeyLeg),
    customerName: job.customerName,
    customerEmail: job.customerEmail?.trim() || booking.customerEmail,
    customerMobile: job.customerMobile?.trim() || booking.mobileNumber,
    tripDate: job.tripDate,
    tripTime: job.tripTime,
    pickupLabel: job.pickupLabel,
    dropoffLabel: job.dropoffLabel,
    driverName: job.assignedDriverName,
    driverEmail: job.assignedDriverEmail,
    driverMobile: job.assignedDriverMobile,
    carMake: job.assignedDriverCarMake,
    carModel: job.assignedDriverCarModel,
    carColour: job.assignedDriverCarColour,
    registration: job.assignedDriverReg,
    ownerIsDriver: true,
    paymentReference: booking.paymentReference,
    journeyLeg: legOf(job),
    airportCode: job.airportCode,
  }).catch(() => ({ sent: false as const, reason: "send_failed" as const }));
  return result.sent ? "sent" : result.reason;
}

export async function handleOwnerSelfAssignRequest(request: Request, env: Env, origin: string | null, now: () => Date = () => new Date()): Promise<Response> {
  const respond = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
    });
  if (request.method !== "GET" && request.method !== "POST") return respond({ error: "Method not allowed" }, 405);
  // Stricter than ownerAuthorized: the driver key never counts as the owner here, even where no owner key is set.
  const session = resolveDriverSession(request, env);
  if (request.headers.get("X-Driver-Session")?.trim() || !session.authorized || session.role !== "owner" || new URL(request.url).searchParams.has("key"))
    return respond({ error: "Unauthorized — owner access required" }, 401);
  if (!trackingStoreConfigured(env.TRACKING_STORE)) return respond({ error: "Jobs are not available just now" }, 503);
  const store = env.TRACKING_STORE;

  try {
    const profiles = await ownDriverProfiles(store);
    const ownKeys = profiles.map((p) => p.profileKey.toLowerCase());
    const profileViews = profiles.map((p) => ({ profileKey: p.profileKey, displayName: p.displayName, vehicle: `${p.colour} ${p.make} ${p.model}`.trim(), registration: p.registration }));

    if (request.method === "GET") {
      const at = now();
      const jobs = await listUpcomingTrackingJobs(store, DAYS_AHEAD);
      const looked = await Promise.all(jobs.map(async (job) => view(job, await look(env, store, job, ownKeys, at))));
      looked.sort((a, b) => `${a.tripDate} ${a.tripTime}`.localeCompare(`${b.tripDate} ${b.tripTime}`));
      return respond({ ok: true, daysAhead: DAYS_AHEAD, profiles: profileViews, jobs: looked }, 200);
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return respond({ error: "Invalid JSON" }, 400);
    const token = String(body.token ?? "").trim();
    const profileKey = String(body.profileKey ?? "").trim().toLowerCase();
    if (!token || !profileKey) return respond({ error: "Missing journey or driver profile" }, 400);
    const profile = profiles.find((p) => p.profileKey.toLowerCase() === profileKey);
    if (!profile) return respond({ error: "That isn't one of your own complete driver profiles. Check your profile in the Owner Dashboard." }, 403);
    const job = await getTrackingJob(store, token);
    if (!job) return respond({ error: "Job not found" }, 404);

    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const l = await look(env, store, job, ownKeys, nowDate);
    if (l.state === "blocked" || !l.booking) return respond({ error: l.reason ?? "This journey can't be taken here." }, 409);
    const alreadyMine = l.state === "mine";
    // Assigned to him before this existed: left exactly as it is, including any pay he entered.
    if (alreadyMine && !job.ownerAllocation) return respond({ ok: true, alreadyMine, customerDetails: "unchanged", job: view(job, l) }, 200);

    if (!alreadyMine) {
      if (body.expectedFarePence !== l.farePence)
        return respond({ error: "The fare has changed since you opened this. Refresh and check it again.", farePence: l.farePence }, 409);
      // A driver who declined may have left a pay amount behind. It was never owed.
      const cleared = clearDriverPayForDeassignment(job);
      if (!cleared.ok) return respond({ error: cleared.error }, 409);
      mutateDriverPayFields(job, cleared.record);
      const me = assignmentIdentityFromProfile(profile);
      job.assignedDriverName = me.driverFirstName;
      job.assignedDriverProfileKey = me.driverProfileKey;
      job.assignedDriverEmail = me.driverEmail;
      job.assignedDriverMobile = me.driverMobile;
      job.assignedDriverCarMake = me.driverCarMake;
      job.assignedDriverCarModel = me.driverCarModel;
      job.assignedDriverCarColour = me.driverCarColour;
      job.assignedDriverReg = me.driverReg;
      job.assignmentStatus = "accepted";
      job.assignedAt = nowIso;
      job.acceptedAt = nowIso;
      delete job.declinedAt;
      job.ownerAllocation = { farePence: l.farePence!, profileKey: profile.profileKey, at: nowIso };
      await saveTrackingJob(store, job);
    }

    // Everything below is safe to repeat, so a second tap finishes anything the first one missed.
    await syncDurableDriverPayFromTracking(store, job);
    await recordOnBooking(store, l.booking, legOf(job), profile, nowIso);
    try {
      // His own time already: this keeps it his, as when he accepts through his driver profile.
      const { driverAssigned } = await import("./booking-reservations-wiring");
      await driverAssigned(env as never, l.booking, legOf(job), identityOfTrackingJob(job));
    } catch {
      // Fail-open, as for every other acceptance: an unassigned journey is already held as his time.
    }
    const customerDetails = await tellCustomer(env, job, l.booking);
    return respond({ ok: true, alreadyMine, customerDetails, job: view(job, { ...l, state: "mine" }) }, 200);
  } catch (error) {
    console.error("owner self-assign", error instanceof Error ? error.message : "failed");
    return respond({ error: "That couldn't be completed just now. Refresh to see whether the job is yours before trying again." }, 503);
  }
}
