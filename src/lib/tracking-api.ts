import {
  DEMO_DRIVER_KEY,
  DEMO_DRIVER_NAME,
  DEMO_OWNER_KEY,
  enrichDemoJobForOwner,
  getDemoDriverJobs,
  getDemoDriverPendingJobs,
  getDemoDriverStatus,
  getDemoDriverUpcomingJobs,
  getDemoDriverVehicle,
  getDemoDriverVehicleProfiles,
  getDemoOwnerJobs,
  getDemoOwnerLocationHistory,
  getDemoOwnerPendingJobs,
  getDemoOwnerStatus,
  getDemoOwnerUpcomingJobs,
  getDemoOwnerVehicle,
  getDemoOwnerVehicleProfiles,
  getDemoTrackResponse,
  isDemoDriverKey,
  isDemoOwnerKey,
  isDemoTrackToken,
  sanitizeDemoJobForDriver,
} from "@/lib/tracking-demo";
import {
  buildTipPageUrl,
  optionalTipWhatsAppMessage,
  TIPPED_IN_PERSON_MESSAGE,
} from "../../shared/journey-tip";

const DEFAULT_WORKER_BASE = "https://reimagined-octo-meme.cgr28.workers.dev";

function resolveWorkerBaseUrl(): string {
  const bookingsUrl = process.env.NEXT_PUBLIC_BOOKINGS_API_URL?.trim() ?? "";
  if (!bookingsUrl) {
    return DEFAULT_WORKER_BASE;
  }

  try {
    const parsed = new URL(bookingsUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "www.myairporttaxini.co.uk" || host === "myairporttaxini.co.uk") {
      return DEFAULT_WORKER_BASE;
    }

    return bookingsUrl.replace(/\/bookings\/?$/i, "");
  } catch {
    return DEFAULT_WORKER_BASE;
  }
}

const WORKER_BASE = resolveWorkerBaseUrl();

export function isDriverPortalSessionToken(value: string | null | undefined): boolean {
  return (value ?? "").trim().startsWith("dps_");
}

/** A device remembered with the company access key (#1471), not with a saved driver's My Jobs link. */
export function isCompanySessionToken(value: string | null | undefined): boolean {
  return (value ?? "").trim().startsWith("dps_k");
}

function driverAuthHeaders(driverKey: string): Record<string, string> {
  const trimmed = driverKey.trim();
  if (isDriverPortalSessionToken(trimmed)) {
    return { "X-Driver-Session": trimmed };
  }
  if (!trimmed) return {};
  return { "X-Driver-Key": trimmed };
}

function driverGetHeaders(driverKey: string): HeadersInit {
  return {
    Accept: "application/json",
    ...driverAuthHeaders(driverKey),
  };
}

function driverPostHeaders(driverKey: string): HeadersInit {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...driverAuthHeaders(driverKey),
  };
}

/**
 * Worker URL for a driver/owner call. The access key is sent only in the
 * X-Driver-Key / X-Owner-Key / X-Driver-Session headers (driverAuthHeaders),
 * never in the web address, so it can't end up in logs or browser history.
 * `access` is kept in the signature so call sites read the same as before.
 */
function driverKeyedUrl(path: string, _access: string): string {
  return new URL(path, WORKER_BASE).toString();
}

export type DriverStatusResponse = {
  ok: boolean;
  authConfigured: boolean;
  hasDriverKey?: boolean;
  hasOwnerKey?: boolean;
  role?: "owner" | "driver";
  driverName?: string;
  availableDrivers?: string[];
  worker: string;
  error?: string;
};

export async function exchangeDriverPortalAccess(accessToken: string, remember = false): Promise<{
  sessionToken: string;
  driverName?: string;
  expiresAt?: string;
  remember?: boolean;
}> {
  const response = await fetch(`${WORKER_BASE}/driver/portal/exchange`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ access: accessToken.trim(), remember: remember === true }),
  });
  const payload = await parseJsonResponse<{
    ok: true;
    sessionToken: string;
    driverName?: string;
    expiresAt?: string;
  }>(response);
  return payload;
}

/** Sign out / forget this phone: ends the My Jobs session on the server. Best effort for the caller. */
/**
 * Ends a My Jobs session on the server. Resolves true only when the server confirmed it; false on a
 * network error or any non-2xx answer, so the page never claims a server sign-out that didn't happen.
 * Nothing about the token is logged.
 */
/**
 * Swaps an accepted company access key for a session this device can keep, so the key itself is never stored. An owner
 * key is never swapped: "owner-key" means it works for this visit only.
 */
export async function rememberCompanyAccessKey(accessKey: string): Promise<{ sessionToken: string; driverName?: string } | "owner-key"> {
  let response: Response;
  try {
    response = await fetch(`${WORKER_BASE}/driver/portal/remember-key`, {
      method: "POST",
      headers: { Accept: "application/json", "X-Driver-Key": accessKey.trim() },
      cache: "no-store",
    });
  } catch {
    throw new Error("We couldn't reach the server, so this device wasn't remembered. Please try again.");
  }
  const body = (await response.json().catch(() => null)) as { sessionToken?: string; driverName?: string; reason?: string; error?: string } | null;
  if (response.status === 409 && body?.reason === "owner-key") return "owner-key";
  if (!response.ok || !isCompanySessionToken(body?.sessionToken)) throw new Error(body?.error ?? "This device wasn't remembered. Please try again.");
  return { sessionToken: body!.sessionToken!, driverName: body?.driverName };
}

export async function signOutDriverPortalSession(sessionToken: string): Promise<boolean> {
  if (!isDriverPortalSessionToken(sessionToken)) return true;
  try {
    const response = await fetch(`${WORKER_BASE}/driver/portal/sign-out`, {
      method: "POST",
      headers: { Accept: "application/json", "X-Driver-Session": sessionToken.trim() },
    });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { ok?: boolean } | null;
    return body?.ok === true;
  } catch {
    return false;
  }
}

export async function fetchDriverStatus(driverKey: string): Promise<DriverStatusResponse> {
  if (isDemoDriverKey(driverKey)) {
    return getDemoDriverStatus();
  }

  if (isDemoOwnerKey(driverKey)) {
    return getDemoOwnerStatus();
  }

  const url = new URL(`${WORKER_BASE}/driver/status`);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(driverKey),
    cache: "no-store",
  });

  const payload = (await response.json().catch(() => null)) as DriverStatusResponse | null;
  if (!payload) {
    throw new Error(`Driver access check failed (${response.status})`);
  }

  return payload;
}

export async function verifyDriverAccessKey(
  driverKey: string,
): Promise<{ ok: boolean; message?: string }> {
  if (isDemoDriverKey(driverKey) || isDemoOwnerKey(driverKey)) {
    return { ok: true };
  }

  const status = await fetchDriverStatus(driverKey);
  if (status.ok) {
    return { ok: true };
  }

  return {
    ok: false,
    message: status.error ?? "Driver key was not accepted.",
  };
}

export type TrackingWindow = {
  open: boolean;
  opensAt: string;
  closesAt: string;
  pickupAt: string;
  reason?: "too_early" | "too_late" | "open";
  opensAtDisplay?: string;
  closesAtDisplay?: string;
};

export type TrackLocation = {
  lat: number;
  lng: number;
  updatedAt: string;
};

export type CustomerVehicleDetails = {
  make: string;
  model: string;
  colour: string;
  registration: string;
  driverName?: string;
};

export type DriverVehicleProfile = {
  profileKey: string;
  displayName: string;
  email: string;
  mobile?: string;
  make: string;
  model: string;
  colour: string;
  registration: string;
  updatedAt: string;
};

export type PublicTrackResponse = {
  ok: true;
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  pickupAt: string;
  pickupDisplay: string;
  trackingWindow: TrackingWindow;
  sharingActive: boolean;
  customerSharingActive: boolean;
  journeyStatus?: JourneyStatus;
  journeyStatusLabel?: string;
  bookingReference?: string;
  driver: TrackLocation | null;
  customer?: TrackLocation | null;
  vehicle?: CustomerVehicleDetails;
  trackUrl: string;
};

export type JourneyStatus =
  | "idle"
  | "tracking"
  | "arrived_pickup"
  | "en_route"
  | "arrived_destination"
  | "completed"
  | "stopped";

export type JourneyAction =
  | "start_tracking"
  | "arrived_pickup"
  | "start_journey"
  | "arrived_destination"
  | "complete_journey"
  | "stop_tracking";

export const JOURNEY_ACTION_LABELS: Record<JourneyAction, string> = {
  start_tracking: "Driver on the way",
  arrived_pickup: "🚕 Arrived at Pickup",
  // Owner decision 13 Dec 2026: the step is called Customer collected in both dashboards.
  // Customers still see "Journey underway".
  start_journey: "Customer collected",
  arrived_destination: "Arrived at destination",
  complete_journey: "Complete journey",
  stop_tracking: "Stop tracking",
};

export type DriverFlight = {
  flightNumber: string;
  airline: string;
  date: string;
  scheduledTime: string;
  scheduledTimeLabel: string;
  airportCode: string;
  airportName: string;
  departureAirport: string;
  arrivalAirport: string;
  status?: string;
  /** Latest expected / actual landing, local "HH:MM". */
  expectedTime?: string | null;
  /** Expected minus scheduled, minutes (positive = late). */
  delayMinutes?: number | null;
  /** True once an actual (runway) landing time is reported. */
  actualReported?: boolean;
};

export type JobAssignmentStatus = "unassigned" | "pending" | "accepted" | "declined";

export type DriverLocationPoint = {
  lat: number;
  lng: number;
  recordedAt: string;
  driverName?: string;
  accuracyMeters?: number;
  speedMps?: number;
  headingDegrees?: number;
};

export type DriverJob = PublicTrackResponse & {
  token: string;
  /** Guest Wi-Fi: this (eligible) driver also gets the Customer collected step. */
  customerCollectedStep?: boolean;
  /** Guest Wi-Fi: owner's Apple Shortcut to open after Customer collected is saved. */
  hotspotShortcutUrl?: string;
  customerMobile?: string;
  customerEmail?: string;
  paymentReference?: string;
  amountPaidLabel?: string;
  bookingStatus?:
    | "confirmed"
    | "partially_refunded"
    | "refunded_active"
    | "refunded"
    | "cancelled";
  refundAmountLabel?: string;
  activeDriverName?: string;
  assignedDriverName?: string;
  assignedDriverMobile?: string;
  assignedDriverCarMake?: string;
  assignedDriverCarModel?: string;
  assignedDriverCarColour?: string;
  assignedDriverReg?: string;
  driverPayAmount?: string;
  driverPayAmountPence?: number;
  driverPayStatus?: "pending" | "unpaid" | "processing" | "paid" | "failed";
  driverPayPaidAt?: string;
  driverPayMethod?: "bank_transfer" | "cash" | "other";
  driverPayProviderReference?: string;
  bookingReference?: string;
  assignmentStatus?: JobAssignmentStatus;
  assignedAt?: string;
  acceptedAt?: string;
  declinedAt?: string;
  driverLocationPointCount?: number;
  driverLocationRecordedFrom?: string;
  driverLocationRecordedTo?: string;
  journeyStatus?: JourneyStatus;
  journeyStatusLabel?: string;
  allowedJourneyActions?: JourneyAction[];
  trackingStartedAt?: string;
  arrivedPickupAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  journeyCompletedAt?: string;
  isAirportPickup?: boolean;
  flightNumber?: string | null;
  airportCode?: string | null;
  airportAccessOption?: "express" | "free" | "meet-greet" | null;
  dublinArrivalTerminal?: "T1" | "T2" | null;
  journeyLeg?: "outbound" | "return" | null;
  flight?: DriverFlight | null;
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  cashBalanceDue?: number;
  cashCollected?: boolean;
  cashCollectedAt?: string;
  passengers?: number;
  suitcases?: number;
  bookedVehicle?: string;
  notes?: string;
  childSeats?: number;
  childSeatNotes?: string;
};

export type DriverJobsResponse = {
  ok: true;
  scope?: string;
  date: string;
  role?: "owner" | "driver";
  driverName?: string;
  /** The lock on who has each job couldn't be read, so drivers shown are only the last saved ones (#1411). */
  assignmentsUnconfirmed?: boolean;
  jobs: DriverJob[];
};

export const ASSIGNMENTS_UNCONFIRMED = "Drivers can't be confirmed just now, so the drivers shown may be out of date. Check with the office before acting on a job.";

export type DriverBookingUpdateInput = {
  token: string;
  tripDate?: string;
  tripTime?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  customerMobile?: string;
  flightNumber?: string;
};

export type DriverBookingUpdateResponse = {
  ok: true;
  job: DriverJob;
  warnings?: string[];
};

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error?: unknown }).error)
        : "Request failed";
    throw new Error(message);
  }

  return payload as T;
}

export async function fetchPublicTrack(token: string): Promise<PublicTrackResponse> {
  if (isDemoTrackToken(token)) {
    return getDemoTrackResponse(token);
  }

  const response = await fetch(`${WORKER_BASE}/track/${encodeURIComponent(token)}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });

  return parseJsonResponse<PublicTrackResponse>(response);
}

export async function fetchDriverJobs(
  driverKey: string,
  options?: {
    date?: string;
    scope?: "date" | "upcoming" | "pending" | "range";
    days?: number;
    from?: string;
    to?: string;
  },
): Promise<DriverJobsResponse> {
  if (isDemoDriverKey(driverKey)) {
    if (options?.scope === "upcoming") {
      return getDemoDriverUpcomingJobs();
    }
    if (options?.scope === "pending") {
      return getDemoDriverPendingJobs();
    }
    if (options?.scope === "range") {
      return getDemoDriverUpcomingJobs();
    }
    return getDemoDriverJobs(options?.date);
  }

  if (isDemoOwnerKey(driverKey)) {
    if (options?.scope === "upcoming") {
      return getDemoOwnerUpcomingJobs();
    }
    if (options?.scope === "pending") {
      return getDemoOwnerPendingJobs();
    }
    if (options?.scope === "range") {
      return getDemoOwnerUpcomingJobs();
    }
    return getDemoOwnerJobs(options?.date);
  }

  const url = new URL(`${WORKER_BASE}/driver/jobs`);
  if (options?.scope === "upcoming" || options?.scope === "pending") {
    url.searchParams.set("scope", options.scope);
    if (options.days) {
      url.searchParams.set("days", String(options.days));
    }
  } else if (options?.scope === "range") {
    url.searchParams.set("scope", "range");
    if (options.from) url.searchParams.set("from", options.from);
    if (options.to) url.searchParams.set("to", options.to);
  } else if (options?.date) {
    url.searchParams.set("date", options.date);
  }

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(driverKey),
    cache: "no-store",
  });

  return parseJsonResponse<DriverJobsResponse>(response);
}

export async function updateDriverBooking(
  driverKey: string,
  input: DriverBookingUpdateInput,
): Promise<DriverBookingUpdateResponse> {
  if (isDemoDriverKey(driverKey)) {
    const jobs = getDemoDriverUpcomingJobs().jobs;
    const job = jobs.find((entry) => entry.token === input.token);
    if (!job) {
      throw new Error("Job not found");
    }

    return {
      ok: true,
      job: sanitizeDemoJobForDriver({
        ...job,
        tripDate: input.tripDate ?? job.tripDate,
        tripTime: input.tripTime ?? job.tripTime,
        pickupLabel: input.pickupLabel ?? job.pickupLabel,
        dropoffLabel: input.dropoffLabel ?? job.dropoffLabel,
        flightNumber: input.flightNumber ?? job.flightNumber,
      }),
    };
  }

  if (isDemoOwnerKey(driverKey)) {
    const jobs = getDemoOwnerUpcomingJobs().jobs;
    const job = jobs.find((entry) => entry.token === input.token);
    if (!job) {
      throw new Error("Job not found");
    }

    return {
      ok: true,
      job: enrichDemoJobForOwner({
        ...job,
        tripDate: input.tripDate ?? job.tripDate,
        tripTime: input.tripTime ?? job.tripTime,
        pickupLabel: input.pickupLabel ?? job.pickupLabel,
        dropoffLabel: input.dropoffLabel ?? job.dropoffLabel,
        customerMobile: input.customerMobile ?? job.customerMobile,
        flightNumber: input.flightNumber ?? job.flightNumber,
      }),
    };
  }

  const response = await fetch(
    `${WORKER_BASE}/driver/bookings/update`,
    {
      method: "POST",
      headers: driverPostHeaders(driverKey),
      body: JSON.stringify(input),
    },
  );

  return parseJsonResponse<DriverBookingUpdateResponse>(response);
}

export async function setDriverSharing(
  driverKey: string,
  token: string,
  active: boolean,
): Promise<{ ok: true; trackUrl: string }> {
  if (isDemoDriverKey(driverKey) && isDemoTrackToken(token)) {
    const trackUrl = getDemoTrackResponse(token).trackUrl;
    return { ok: true, trackUrl };
  }

  const response = await fetch(driverKeyedUrl("/driver/sharing", driverKey), {
    method: "POST",
    headers: driverPostHeaders(driverKey),
    body: JSON.stringify({ token, active }),
  });

  return parseJsonResponse<{ ok: true; trackUrl: string }>(response);
}

export type JourneyTransitionResponse = {
  ok: true;
  token: string;
  journeyStatus: JourneyStatus;
  journeyStatusLabel: string;
  allowedActions: JourneyAction[];
  sharingActive: boolean;
  trackUrl: string;
  trackingStartedAt?: string;
  arrivedPickupAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  journeyCompletedAt?: string;
  trackingStoppedAt?: string;
  arrivalNotificationStatus?: string;
  arrivalNotificationSentAt?: string;
  arrivalNotificationProvider?: string;
  arrivalNotificationError?: string;
  onTheWayNotificationStatus?: string;
  onTheWayNotificationSentAt?: string;
  onTheWayNotificationProvider?: string;
  onTheWayNotificationError?: string;
  idempotent?: boolean;
  tip?: {
    decision: "yes" | "no";
    whatsappMessage: string;
    openWhatsApp: boolean;
  };
  trackingSession?: { sessionToken: string; expiresAt: string };
  reviewRequest?: {
    status: "not_scheduled" | "scheduled" | "handed_over" | "sent" | "failed";
    scheduledAt?: string;
    dueAt?: string;
    sentAt?: string;
    failedAt?: string;
    lastError?: string;
  };
  /** Manual WhatsApp text chosen from the authenticated session. Absent for Complete journey. */
  customerWhatsAppMessage?: string;
};

export async function postJourneyAction(
  accessKey: string,
  token: string,
  action: JourneyAction,
  options?: {
    retryArrivalNotification?: boolean;
    retryOnTheWayNotification?: boolean;
    customerTipped?: boolean;
  },
): Promise<JourneyTransitionResponse> {
  if (isDemoDriverKey(accessKey) || isDemoOwnerKey(accessKey)) {
    const trackUrl = isDemoTrackToken(token)
      ? getDemoTrackResponse(token).trackUrl
      : `https://www.myairporttaxini.co.uk/track/?id=${encodeURIComponent(token)}`;
    const demoTip =
      action === "complete_journey" && typeof options?.customerTipped === "boolean"
        ? options.customerTipped
          ? {
              decision: "yes" as const,
              whatsappMessage: TIPPED_IN_PERSON_MESSAGE,
              openWhatsApp: true,
            }
          : {
              decision: "no" as const,
              whatsappMessage: optionalTipWhatsAppMessage(
                buildTipPageUrl("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
              ),
              openWhatsApp: true,
            }
        : undefined;
    return {
      ok: true,
      token,
      journeyStatus: action === "complete_journey" ? "completed" : action === "stop_tracking" ? "stopped" : "tracking",
      journeyStatusLabel: "Demo journey",
      allowedActions: [],
      sharingActive: action !== "complete_journey" && action !== "stop_tracking",
      trackUrl,
      ...(demoTip ? { tip: demoTip } : {}),
      trackingSession:
        action === "complete_journey" || action === "stop_tracking"
          ? undefined
          : { sessionToken: "demo-session", expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    };
  }

  const response = await fetch(
    driverKeyedUrl("/driver/journey", accessKey),
    {
      method: "POST",
      headers: driverPostHeaders(accessKey),
      body: JSON.stringify({
        token,
        action,
        ...(options?.retryArrivalNotification ? { retryArrivalNotification: true } : {}),
        ...(options?.retryOnTheWayNotification ? { retryOnTheWayNotification: true } : {}),
        ...(typeof options?.customerTipped === "boolean"
          ? { customerTipped: options.customerTipped }
          : {}),
      }),
    },
  );

  return parseJsonResponse<JourneyTransitionResponse>(response);
}

export async function fetchJourneySession(
  accessKey: string,
  token: string,
): Promise<{ ok: true; sessionToken: string; expiresAt: string }> {
  if (isDemoDriverKey(accessKey) || isDemoOwnerKey(accessKey)) {
    return {
      ok: true,
      sessionToken: "demo-session",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
  }

  const response = await fetch(
    driverKeyedUrl("/driver/journey/session", accessKey),
    {
      method: "POST",
      headers: driverPostHeaders(accessKey),
      body: JSON.stringify({ token }),
    },
  );

  return parseJsonResponse<{ ok: true; sessionToken: string; expiresAt: string }>(response);
}

export type JourneyEvidenceTimelineEvent = {
  id: string;
  label: string;
  at?: string;
};

export type JourneyEvidencePack = {
  businessName: string;
  generatedAt?: string;
  disclaimer: string;
  integrityNotes?: string[];
  summary?: {
    journeyRecorded: boolean;
    gpsPointCount: number;
    routeReconstructable: boolean;
    paymentLinked: boolean;
    journeyCompleted: boolean;
  };
  bookingReference: string;
  paymentReference?: string;
  amountPaid?: string;
  amount?: number;
  currency?: string;
  paymentStatus?: string;
  paymentCreatedAt?: string;
  checkoutId?: string;
  transactionId?: string;
  transactionCode?: string;
  amountRefunded?: number;
  refundHistory?: Array<{
    id: string;
    refundAmount: number;
    cumulativeRefundedAmount: number;
    remainingBalance: number;
    fullOrPartial: string;
    cancelBooking: boolean;
    reasonCategory: string;
    ownerNotes: string;
    customerFacingReason?: string;
    requestedAt: string;
    completedAt?: string;
    success: boolean;
    sumUpStatus?: string;
    sumUpReference?: string;
    customerEmailStatus: string;
    ownerEmailStatus: string;
  }>;
  termsAcceptedAt?: string;
  termsVersion?: string;
  cancellationPolicyVersion?: string;
  cancelledAt?: string;
  refundedAt?: string;
  assignedDriverName?: string;
  paymentAuthorisationWording?: string;
  paymentLinkageStatus?: string;
  bookingCreatedAt?: string;
  customerName: string;
  customerMobile?: string;
  customerEmail?: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripLabel?: string;
  tripType?: string;
  tripDate: string;
  tripTime: string;
  pickupDisplay: string;
  flightNumber?: string;
  vehicle?: string;
  journeyStatus: JourneyStatus;
  journeyStatusLabel: string;
  trackingStartedAt?: string;
  arrivedPickupAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  journeyCompletedAt?: string;
  trackingStoppedAt?: string;
  durationMinutes?: number;
  gpsTrailDurationMinutes?: number;
  pointCount: number;
  recordedFrom?: string;
  recordedTo?: string;
  fieldsStored?: {
    latitudeLongitude: boolean;
    accuracyMeters: boolean;
    speedMps: boolean;
    headingDegrees: boolean;
  };
  routeReconstructable?: boolean;
  sessionId?: string;
  trackUrl: string;
  timeline?: JourneyEvidenceTimelineEvent[];
  points: DriverLocationPoint[];
};

export async function fetchJourneyEvidence(
  ownerKey: string,
  options: { token?: string; paymentReference?: string },
): Promise<{ ok: true; evidence: JourneyEvidencePack; customerSeesHistoricalRoute: false }> {
  const token = options.token?.trim() ?? "";
  const paymentReference = options.paymentReference?.trim() ?? "";
  if (!token && !paymentReference) {
    throw new Error("Missing payment reference or tracking token");
  }

  if (isDemoOwnerKey(ownerKey)) {
    const history = getDemoOwnerLocationHistory(token || "demo-token");
    const now = new Date().toISOString();
    return {
      ok: true,
      customerSeesHistoricalRoute: false,
      evidence: {
        businessName: "My Airport Taxi NI",
        generatedAt: now,
        disclaimer:
          "Automatically generated journey record from the booking system. Intended as supporting operational evidence; it does not guarantee the outcome of any payment dispute.",
        integrityNotes: [
          "Demo evidence only — not a live booking record.",
          "GPS points were recorded by the driver's device associated with this booking session.",
          "This record does not prove the identity of any passenger in the vehicle.",
        ],
        summary: {
          journeyRecorded: history.count > 0,
          gpsPointCount: history.count,
          routeReconstructable: history.count >= 2,
          paymentLinked: true,
          journeyCompleted: true,
        },
        bookingReference: paymentReference || "DEMO-REF",
        paymentReference: paymentReference || "DEMO-REF",
        amountPaid: "£1.00",
        paymentStatus: "confirmed",
        paymentLinkageStatus: "Payment reference linked to tracking session",
        bookingCreatedAt: now,
        customerName: "Demo Customer",
        customerEmail: "demo@example.com",
        customerMobile: "07700900000",
        pickupLabel: "Demo pickup",
        dropoffLabel: "Demo drop-off",
        tripType: "One-way",
        tripDate: new Date().toISOString().slice(0, 10),
        tripTime: "10:00",
        pickupDisplay: "Demo pickup time",
        journeyStatus: "completed",
        journeyStatusLabel: "Journey completed",
        pointCount: history.count,
        routeReconstructable: history.count >= 2,
        fieldsStored: {
          latitudeLongitude: true,
          accuracyMeters: true,
          speedMps: true,
          headingDegrees: true,
        },
        timeline: [
          { id: "booking_created", label: "Booking created", at: now },
          { id: "payment_received", label: "Payment received", at: now },
          { id: "tracking_started", label: "Tracking started", at: now },
          { id: "arrived_pickup", label: "Driver arrived at pickup" },
          { id: "journey_started", label: "Passenger journey started" },
          { id: "arrived_destination", label: "Arrived destination" },
          { id: "journey_completed", label: "Journey completed", at: now },
          { id: "tracking_stopped", label: "Tracking stopped" },
        ],
        points: history.points,
        trackUrl: `https://www.myairporttaxini.co.uk/track/?id=${token || "demo-token"}`,
      },
    };
  }

  const url = new URL(`${WORKER_BASE}/paid-bookings/journey-evidence`);
  if (token) url.searchParams.set("token", token);
  if (paymentReference) url.searchParams.set("paymentReference", paymentReference);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });

  const payload = await parseJsonResponse<{
    ok: true;
    evidence: JourneyEvidencePack;
    customerSeesHistoricalRoute?: boolean;
  }>(response);

  return {
    ok: true,
    customerSeesHistoricalRoute: false,
    evidence: payload.evidence,
  };
}

export async function ensurePaidBookingTracking(
  ownerKey: string,
  paymentReference: string,
): Promise<{ ok: true; alreadyExisted: boolean; token: string; trackUrl: string }> {
  if (isDemoOwnerKey(ownerKey)) {
    return {
      ok: true,
      alreadyExisted: true,
      token: "demo-token",
      trackUrl: "https://www.myairporttaxini.co.uk/track/?id=demo-token",
    };
  }

  const response = await fetch(
    `${WORKER_BASE}/paid-bookings/ensure-tracking`,
    {
      method: "POST",
      headers: driverPostHeaders(ownerKey),
      body: JSON.stringify({ paymentReference }),
    },
  );

  return parseJsonResponse<{
    ok: true;
    alreadyExisted: boolean;
    token: string;
    trackUrl: string;
  }>(response);
}

export type OwnerAccountProfile = {
  profileKey: "owner";
  displayName: string;
  email: string;
  mobile?: string;
  make: string;
  model: string;
  colour: string;
  registration: string;
  updatedAt: string;
};

export async function fetchOwnerAccountProfile(
  ownerKey: string,
): Promise<{ profile: OwnerAccountProfile | null; complete: boolean }> {
  if (isDemoOwnerKey(ownerKey)) {
    return {
      profile: {
        profileKey: "owner",
        displayName: "Owner",
        email: "owner@example.com",
        mobile: "07700900123",
        make: "Mercedes-Benz",
        model: "E-Class",
        colour: "Black",
        registration: "ABC 1234",
        updatedAt: new Date().toISOString(),
      },
      complete: true,
    };
  }

  const url = new URL(`${WORKER_BASE}/owner/profile`);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });

  const payload = await parseJsonResponse<{
    ok: true;
    profile: OwnerAccountProfile | null;
    complete?: boolean;
  }>(response);

  return {
    profile: payload.profile ?? null,
    complete: payload.complete === true,
  };
}

export async function saveOwnerAccountProfile(
  ownerKey: string,
  input: {
    displayName: string;
    email: string;
    mobile?: string;
    make: string;
    model: string;
    colour: string;
    registration: string;
  },
): Promise<OwnerAccountProfile> {
  if (isDemoOwnerKey(ownerKey)) {
    return {
      profileKey: "owner",
      displayName: input.displayName,
      email: input.email,
      mobile: input.mobile,
      make: input.make,
      model: input.model,
      colour: input.colour,
      registration: input.registration.toUpperCase(),
      updatedAt: new Date().toISOString(),
    };
  }

  const response = await fetch(
    `${WORKER_BASE}/owner/profile`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Owner-Key": ownerKey.trim(),
      },
      body: JSON.stringify(input),
    },
  );

  const payload = await parseJsonResponse<{
    ok: true;
    profile: OwnerAccountProfile;
    complete?: boolean;
  }>(response);

  if (!payload.profile?.email || payload.complete === false) {
    throw new Error("Owner profile was not saved on the server");
  }

  return payload.profile;
}

export async function fetchDriverVehicleProfiles(
  accessKey: string,
): Promise<Array<{ profileKey: string; displayName: string; complete?: boolean; saved?: boolean }>> {
  if (isDemoOwnerKey(accessKey)) {
    return getDemoOwnerVehicleProfiles();
  }

  if (isDemoDriverKey(accessKey)) {
    return getDemoDriverVehicleProfiles();
  }

  const url = new URL(`${WORKER_BASE}/driver/vehicle/profiles`);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(accessKey),
    cache: "no-store",
  });

  const payload = await parseJsonResponse<{
    ok: true;
    profiles: Array<{ profileKey: string; displayName: string; complete?: boolean; saved?: boolean }>;
  }>(response);
  return payload.profiles;
}

/**
 * Owner only: signs out every phone that is signed in to My Jobs (the Driver App) for one saved
 * driver profile, remembered or not. Only sessions end: jobs, profile and role are untouched.
 */
export type RevokeDriverAppSessionsResult =
  | { kind: "done"; revoked: number; displayName: string }
  /** The server refused before changing anything (not signed in as owner, unknown driver, bad request). */
  | { kind: "refused"; message: string }
  /** No clear answer (network error, server error, unreadable reply): phones may or may not be signed out. */
  | { kind: "unconfirmed" };

/** `companyKey` ends every device remembered with the company access key instead of one driver's. */
export async function revokeDriverAppSessions(ownerKey: string, target: string | { companyKey: true }): Promise<RevokeDriverAppSessionsResult> {
  let response: Response;
  try {
    response = await fetch(`${WORKER_BASE}/driver/portal/revoke-profile`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
      body: JSON.stringify(typeof target === "string" ? { profileKey: target } : target),
      cache: "no-store",
    });
  } catch {
    return { kind: "unconfirmed" };
  }
  const payload = (await response.json().catch(() => null)) as { ok?: boolean; revoked?: unknown; displayName?: unknown; error?: unknown } | null;
  if (response.ok && payload?.ok === true && typeof payload.revoked === "number") {
    return { kind: "done", revoked: payload.revoked, displayName: typeof payload.displayName === "string" ? payload.displayName : "" };
  }
  if ([400, 401, 403, 404].includes(response.status)) {
    return { kind: "refused", message: typeof payload?.error === "string" ? payload.error : "The server refused this request." };
  }
  return { kind: "unconfirmed" };
}

export async function fetchDriverVehicle(
  accessKey: string,
  profile?: string,
): Promise<DriverVehicleProfile | null> {
  if (isDemoOwnerKey(accessKey)) {
    return getDemoOwnerVehicle(profile);
  }

  if (isDemoDriverKey(accessKey)) {
    return getDemoDriverVehicle();
  }

  const url = new URL(`${WORKER_BASE}/driver/vehicle`);
  if (profile?.trim()) {
    url.searchParams.set("profile", profile.trim());
  }

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(accessKey),
    cache: "no-store",
  });

  const payload = await parseJsonResponse<{ ok: true; profile: DriverVehicleProfile | null }>(response);
  return payload.profile;
}

export async function saveDriverVehicle(
  accessKey: string,
  input: {
    profile?: string;
    createNew?: boolean;
    displayName?: string;
    email: string;
    mobile?: string;
    make: string;
    model: string;
    colour: string;
    registration: string;
  },
): Promise<{ profile: DriverVehicleProfile; emailSent?: boolean; emailWarning?: string }> {
  if (isDemoOwnerKey(accessKey)) {
    const createdKey = input.createNew
      ? (input.displayName ?? "").trim().toLowerCase().replace(/\s+/g, "-")
      : input.profile;
    const demoProfile = getDemoOwnerVehicle(createdKey);
    return {
      profile: {
        ...demoProfile,
        profileKey: input.createNew ? createdKey || demoProfile.profileKey : demoProfile.profileKey,
        email: input.email,
        mobile: input.mobile,
        make: input.make,
        model: input.model,
        colour: input.colour,
        registration: input.registration,
        displayName: input.displayName ?? demoProfile.displayName,
      },
      emailSent: false,
      emailWarning: "Demo mode — no email sent.",
    };
  }

  if (isDemoDriverKey(accessKey)) {
    return {
      profile: {
        ...getDemoDriverVehicle(),
        email: input.email,
        mobile: input.mobile,
        make: input.make,
        model: input.model,
        colour: input.colour,
        registration: input.registration,
        displayName: input.displayName ?? DEMO_DRIVER_NAME,
      },
      emailSent: false,
      emailWarning: "Demo mode — no email sent.",
    };
  }

  const response = await fetch(`${WORKER_BASE}/driver/vehicle`, {
    method: "POST",
    headers: driverPostHeaders(accessKey),
    body: JSON.stringify(input),
  });

  const payload = await parseJsonResponse<{
    ok: true;
    profile: DriverVehicleProfile;
    complete?: boolean;
    emailSent?: boolean;
    emailWarning?: string;
  }>(response);

  if (!payload.profile?.profileKey || !payload.profile.email) {
    throw new Error("Driver profile was not saved on the server");
  }

  return payload;
}

export async function fetchDriverRoster(ownerKey: string): Promise<string[]> {
  if (isDemoOwnerKey(ownerKey)) {
    return [...getDemoOwnerStatus().availableDrivers ?? []];
  }

  const url = new URL(`${WORKER_BASE}/driver/roster`);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(ownerKey),
    cache: "no-store",
  });

  const payload = await parseJsonResponse<{ ok: true; drivers: string[] }>(response);
  return payload.drivers;
}

export type AssignDriverDetails = {
  driverFirstName: string;
  driverEmail?: string;
  driverMobile?: string;
  driverCarMake?: string;
  driverCarModel?: string;
  driverCarColour?: string;
  driverReg?: string;
  driverPayAmount?: string;
  driverProfileKey?: string;
};

export async function assignJobToDriver(
  ownerKey: string,
  token: string,
  driverNameOrDetails: string | AssignDriverDetails,
): Promise<{ ok: true; job: DriverJob; emailed?: boolean }> {
  const details: AssignDriverDetails =
    typeof driverNameOrDetails === "string"
      ? { driverFirstName: driverNameOrDetails }
      : driverNameOrDetails;
  const driverName = details.driverFirstName.trim();

  if (isDemoOwnerKey(ownerKey)) {
    const job =
      getDemoOwnerUpcomingJobs().jobs.find((entry) => entry.token === token) ??
      getDemoOwnerPendingJobs().jobs.find((entry) => entry.token === token) ??
      getDemoOwnerJobs().jobs.find((entry) => entry.token === token);

    if (!job) {
      throw new Error("Job not found");
    }

    return {
      ok: true,
      emailed: Boolean(details.driverEmail && details.driverPayAmount),
      job: enrichDemoJobForOwner({
        ...job,
        assignedDriverName: driverName,
        assignmentStatus: "pending",
        assignedAt: new Date().toISOString(),
      }),
    };
  }

  const response = await fetch(`${WORKER_BASE}/driver/assign`, {
    method: "POST",
    headers: driverPostHeaders(ownerKey),
    body: JSON.stringify({
      token,
      driverName,
      driverFirstName: driverName,
      driverEmail: details.driverEmail?.trim() || undefined,
      driverMobile: details.driverMobile?.trim() || undefined,
      driverCarMake: details.driverCarMake?.trim() || undefined,
      driverCarModel: details.driverCarModel?.trim() || undefined,
      driverCarColour: details.driverCarColour?.trim() || undefined,
      driverReg: details.driverReg?.trim() || undefined,
      driverPayAmount: details.driverPayAmount?.trim() || undefined,
      driverProfileKey: details.driverProfileKey?.trim() || undefined,
    }),
  });

  return parseJsonResponse<{ ok: true; job: DriverJob; emailed?: boolean }>(response);
}

export async function deassignJob(
  ownerKey: string,
  token: string,
): Promise<{ ok: true; job: DriverJob }> {
  if (isDemoOwnerKey(ownerKey)) {
    const job =
      getDemoOwnerUpcomingJobs().jobs.find((entry) => entry.token === token) ??
      getDemoOwnerPendingJobs().jobs.find((entry) => entry.token === token) ??
      getDemoOwnerJobs().jobs.find((entry) => entry.token === token);

    if (!job) {
      throw new Error("Job not found");
    }

    const cleared = { ...job };
    delete cleared.assignedDriverName;
    delete cleared.assignedAt;
    delete cleared.acceptedAt;
    delete cleared.declinedAt;

    return {
      ok: true,
      job: enrichDemoJobForOwner({
        ...cleared,
        assignmentStatus: "unassigned",
      }),
    };
  }

  const response = await fetch(`${WORKER_BASE}/driver/deassign`, {
    method: "POST",
    headers: driverPostHeaders(ownerKey),
    body: JSON.stringify({ token }),
  });

  return parseJsonResponse<{ ok: true; job: DriverJob }>(response);
}

export async function respondToJobAssignment(
  driverKey: string,
  token: string,
  action: "accept" | "decline",
): Promise<{ ok: true; job: DriverJob }> {
  if (isDemoDriverKey(driverKey)) {
    const pending = getDemoDriverPendingJobs().jobs.find((entry) => entry.token === token);
    if (!pending) {
      throw new Error("This job is not awaiting your response");
    }

    if (action === "decline") {
      return {
        ok: true,
        job: sanitizeDemoJobForDriver({
          ...pending,
          assignmentStatus: "declined",
          declinedAt: new Date().toISOString(),
        }),
      };
    }

    return {
      ok: true,
      job: sanitizeDemoJobForDriver({
        ...pending,
        assignmentStatus: "accepted",
        acceptedAt: new Date().toISOString(),
      }),
    };
  }

  const response = await fetch(
    driverKeyedUrl("/driver/assignment", driverKey),
    {
      method: "POST",
      headers: driverPostHeaders(driverKey),
      body: JSON.stringify({ token, action }),
    },
  );

  return parseJsonResponse<{ ok: true; job: DriverJob }>(response);
}

export async function fetchDriverLocationHistory(
  ownerKey: string,
  token: string,
): Promise<{
  ok: true;
  token: string;
  count: number;
  recordedFrom?: string;
  recordedTo?: string;
  points: DriverLocationPoint[];
}> {
  if (isDemoOwnerKey(ownerKey)) {
    return getDemoOwnerLocationHistory(token);
  }

  const url = new URL(`${WORKER_BASE}/driver/location-history`);
  url.searchParams.set("token", token);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: driverGetHeaders(ownerKey),
    cache: "no-store",
  });

  return parseJsonResponse<{
    ok: true;
    token: string;
    count: number;
    recordedFrom?: string;
    recordedTo?: string;
    points: DriverLocationPoint[];
  }>(response);
}

export async function postDriverLocation(
  driverKey: string,
  token: string,
  lat: number,
  lng: number,
  extras?: {
    sessionToken?: string;
    accuracy?: number;
    speed?: number;
    heading?: number;
  },
): Promise<{
  ok: true;
  pointCount?: number;
  stored?: boolean;
  throttled?: boolean;
  jobPersisted?: boolean;
}> {
  if (isDemoDriverKey(driverKey) || isDemoOwnerKey(driverKey)) {
    return { ok: true, pointCount: 1, stored: true, jobPersisted: true };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...driverAuthHeaders(driverKey),
  };
  const sessionToken = extras?.sessionToken?.trim();
  if (sessionToken) {
    headers["X-Tracking-Session"] = sessionToken;
  }

  const url = driverKeyedUrl("/driver/location", driverKey);

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      token,
      lat,
      lng,
      ...(sessionToken ? { sessionToken } : {}),
      ...(typeof extras?.accuracy === "number" ? { accuracy: extras.accuracy } : {}),
      ...(typeof extras?.speed === "number" ? { speed: extras.speed } : {}),
      ...(typeof extras?.heading === "number" ? { heading: extras.heading } : {}),
    }),
  });

  return parseJsonResponse<{
    ok: true;
    pointCount?: number;
    stored?: boolean;
    throttled?: boolean;
    jobPersisted?: boolean;
  }>(response);
}

export async function setCustomerSharing(
  token: string,
  active: boolean,
): Promise<{ ok: true; customerSharingActive: boolean }> {
  if (isDemoTrackToken(token)) {
    return { ok: true, customerSharingActive: active };
  }

  const response = await fetch(`${WORKER_BASE}/track/sharing`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token, active }),
  });

  return parseJsonResponse<{ ok: true; customerSharingActive: boolean }>(response);
}

export async function postCustomerLocation(
  token: string,
  lat: number,
  lng: number,
): Promise<void> {
  if (isDemoTrackToken(token)) {
    return;
  }

  const response = await fetch(`${WORKER_BASE}/track/location`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ token, lat, lng }),
  });

  await parseJsonResponse<{ ok: true }>(response);
}

export function buildWhatsAppTrackLink(trackUrl: string, customerName: string): string {
  const message = `Hi ${customerName}, you can follow your driver's live location here when they are on the way: ${trackUrl}`;
  return `https://wa.me/?text=${encodeURIComponent(message)}`;
}

import { driverDisplayFirstName } from "../../shared/booking-job";
export { driverDisplayFirstName };

/** Customer-facing driver details for WhatsApp — first name only, never email. */
export function buildWhatsAppDriverDetailsLink(options: {
  customerName: string;
  customerMobile?: string;
  tripDate?: string;
  tripTime?: string;
  driverName?: string;
  driverMobile?: string;
  carMake?: string;
  carModel?: string;
  carColour?: string;
  reg?: string;
}): string {
  const vehicle = [options.carColour, options.carMake, options.carModel]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  const when = [options.tripDate, options.tripTime].filter(Boolean).join(" ");
  const driverFirst = driverDisplayFirstName(options.driverName);
  const lines = [
    `Hi ${options.customerName.trim() || "there"},`,
    "",
    when
      ? `Here are your driver details for ${when}:`
      : "Here are your driver details for your airport transfer:",
    driverFirst ? `Driver: ${driverFirst}` : null,
    vehicle ? `Vehicle: ${vehicle}` : null,
    options.reg?.trim() ? `Registration: ${options.reg.trim().toUpperCase()}` : null,
    "",
    "My Airport Taxi NI",
  ].filter((line): line is string => line !== null);

  const digits = (options.customerMobile ?? "").replace(/\D/g, "");
  const waNumber =
    digits.length >= 10
      ? digits.startsWith("44")
        ? digits
        : digits.startsWith("0")
          ? `44${digits.slice(1)}`
          : digits
      : "";

  const text = encodeURIComponent(lines.join("\n"));
  return waNumber ? `https://wa.me/${waNumber}?text=${text}` : `https://wa.me/?text=${text}`;
}
