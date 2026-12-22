import type { CancellationStanding } from "../../shared/cancellation-deadline";
import type { RefundProgress } from "../../shared/refund-status";
import type { PaidBookingRecord } from "../../shared/paid-booking-record";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

const WORKER_BASE = resolveWorkerBaseUrl();

export type OwnerReviewRequestSummary = {
  status: "not_scheduled" | "scheduled" | "handed_over" | "sent" | "failed";
  scheduledAt?: string;
  dueAt?: string;
  sentAt?: string;
  failedAt?: string;
  lastError?: string;
  /** False means the customer review email was accepted without the owner copy. */
  ownerBccSent?: boolean;
};

export type OwnerJourneyLegSnapshot = {
  token?: string;
  journeyStatus?: string;
  trackingStartedAt?: string;
  arrivedPickupAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  journeyCompletedAt?: string;
  trackingStoppedAt?: string;
  reviewRequest?: OwnerReviewRequestSummary;
};

export type OwnerPaidBookingSummary = Pick<
  PaidBookingRecord,
  | "terminalAccessVisits"
  | "terminalAccessChoices"
  | "paymentReference"
  | "customerReference"
  | "checkoutId"
  | "createdAt"
  | "status"
  | "operationalStatus"
  | "paymentStatus"
  | "transactionId"
  | "customerName"
  | "customerEmail"
  | "mobileNumber"
  | "tripLabel"
  | "pickupLabel"
  | "dropoffLabel"
  | "tripDate"
  | "tripTime"
  | "returnJourney"
  | "returnDate"
  | "returnTime"
  | "amountRefunded"
  | "refundDueAmount"
  | "refundDueReason"
  | "lastUpdatedConfirmationSentAt"
  | "lastUpdatedConfirmationError"
  | "refundHistory"
  | "refundsFailedAtProcessor"
  | "refundsPaidAnotherWay"
  | "cancelledAt"
  | "refundedAt"
  | "termsAcceptedAt"
  | "termsVersion"
  | "cancellationPolicyVersion"
> & {
  /** The cancellation deadline kept from the original pickup (shared/cancellation-deadline.ts). */
  cancellation?: CancellationStanding;
  /** Where refunds stand with Stripe (shared/refund-status.ts). */
  refundProgress?: RefundProgress;
  amountPaid: string;
  /** Current journey fare when provided by the worker. */
  amount?: number;
  originalAmount?: number;
  trackingToken?: string;
  sharingActive?: boolean;
  journeyStatus?: string;
  journeyCompletedAt?: string;
  driverUpdatedAt?: string;
  trackUrl?: string;
  reviewRequest?: OwnerReviewRequestSummary;
  flightNumber?: string;
  returnFlightNumber?: string;
  airportCode?: string;
  isFromAirport?: boolean;
  /** Explicit Express vs free airport access — present on bookings after option was offered. */
  expressDropOffSelected?: boolean;
  expressDropOffFee?: number;
  expressDropOffAirport?: "BFS" | "BHD" | null;
  airportAccessOption?: "express" | "free" | "meet-greet" | null;
  outboundAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  returnAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
  dublinArrivalTerminal?: "T1" | "T2" | null;
  dublinArrivalTerminalSource?: "flight" | "owner" | "unresolved";
  returnDublinArrivalTerminal?: "T1" | "T2" | null;
  returnDublinArrivalTerminalSource?: "flight" | "owner" | "unresolved";
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  notes?: string;
  vehicle?: string;
  assignedDriverName?: string;
  assignedDriverLabel?: string;
  assignmentStatus?: string;
  primaryDriverDefault?: boolean;
  arrivedPickupAt?: string;
  trackingStartedAt?: string;
  journeyStartedAt?: string;
  arrivedDestinationAt?: string;
  trackingStoppedAt?: string;
  outboundLeg?: OwnerJourneyLegSnapshot;
  returnLeg?: OwnerJourneyLegSnapshot;
  arrivalNotificationStatus?: "sent" | "queued" | "failed" | "not_configured" | "skipped" | string;
  arrivalNotificationSentAt?: string;
  arrivalNotificationProvider?: "email" | "sms" | "whatsapp" | string;
  arrivalNotificationError?: string;
  outboundJourneyStatus?: string;
  returnJourneyStatus?: string;
  allLegsCompleted?: boolean;
  nextUnfinishedLegDate?: string;
  nextUnfinishedLegTime?: string;
  outboundFare?: number | null;
  returnFare?: number | null;
  outboundTrackingToken?: string;
  returnTrackingToken?: string;
  cancelledLegs?: Array<"outbound" | "return">;
  unsuccessfulPickups?: PaidBookingRecord["unsuccessfulPickups"];
  outboundCancelledAt?: string;
  returnCancelledAt?: string;
  calendarEventIdsByLeg?: { outbound?: string; return?: string };
  outboundCompletedAt?: string;
  returnCompletedAt?: string;
  additionalPayments?: PaidBookingRecord["additionalPayments"];
  meetGreetUpgrades?: PaidBookingRecord["meetGreetUpgrades"];
  quoteSnapshot?: Record<string, unknown> | null;
  editHistory?: PaidBookingRecord["editHistory"];
  /** Owner-only £1 refund smoke-test — never show in operational lists. */
  isRefundTest?: boolean;
  /** Same-fare amendment fixture — never show in operational lists. */
  isAmendmentTestFixture?: boolean;
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  totalFare?: number;
  onlineAmountPaid?: number;
  cashBalanceDue?: number;
  cashCollected?: boolean;
  cashCollectedAt?: string;
  /** DEPOSIT_CARD_BALANCE: e.g. "Card balance £224.80 — payment link sent". */
  cardBalanceStatusLine?: string;
  /** Stored server upload outcome. Raw click IDs are never sent to the dashboard. */
  googleAdsPaidConversionStatus?:
    | "sent"
    | "skipped_no_click_id"
    | "skipped_not_configured"
    | "skipped_duplicate"
    | "queued_daily_file"
    | "skipped_daily_file_unsupported"
    | "failed";
  googleAdsPaidConversionSentAt?: string;
  googleAdsPaidConversionClickIdType?: "gclid" | "gbraid" | "wbraid";
  googleAdsPaidConversionLastError?: string;
  googleAdsClickIdCaptured?: boolean;
  /** Visitor arrived from a Google ad (recorded even without cookie consent, no click ID). */
  cameFromGoogleAd?: boolean;
  /** Optional "How did you hear about us?" answer. */
  heardAbout?: string;
  returnOffer?: {
    eligible: boolean;
    reason?: string;
    status?: string;
    scheduledAt?: string;
    sentAt?: string;
    expiresAt?: string;
    whatsAppPreparedAt?: string;
    redeemed?: boolean;
    returnBookingPaymentReference?: string;
    canSendNow?: boolean;
    sendBlockedReason?: string;
  };
};

export type OwnerPendingCheckoutSummary = {
  checkoutId: string;
  checkoutReference: string;
  amount: number;
  createdAt: string;
  finalizedAt?: string;
  paymentReference?: string;
  customerName: string;
  customerEmail: string;
  tripLabel: string;
  tripDate: string;
  sumUpStatus?: string;
  sumUpPaid?: boolean;
  paidBookingExists: boolean;
  needsFinalize: boolean;
};

export type FinalizeCheckoutResult = {
  ok: boolean;
  checkoutId?: string;
  action?: string;
  sumUpStatus?: string;
  bookingStatus?: string;
  paid?: boolean;
  customerEmailSent?: boolean;
  ownerEmailSent?: boolean;
  calendarLogged?: boolean;
  calendarEvents?: number;
  paymentReference?: string;
  amountPaid?: string;
  alreadyFinalized?: boolean;
  error?: string;
  message?: string;
  primary?: FinalizeCheckoutResult;
  recovered?: FinalizeCheckoutResult[];
  scanned?: number;
};

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  return ((await response.json().catch(() => null)) as Record<string, unknown> | null) ?? {};
}

export async function fetchOwnerPaidBookings(
  ownerKey: string,
  options?: {
    days?: number;
    limit?: number;
    mode?: "upcoming" | "recent" | "range";
    from?: string;
    to?: string;
    pastDays?: number;
    futureDays?: number;
    paymentReference?: string;
  },
): Promise<OwnerPaidBookingSummary[]> {
  const days = options?.days ?? 30;
  const limit = options?.limit ?? 100;
  const mode = options?.mode ?? "upcoming";
  const pastDays = options?.pastDays ?? 2;
  const futureDays = options?.futureDays ?? 90;
  const params = new URLSearchParams({
    mode,
    days: String(days),
    limit: String(limit),
    pastDays: String(pastDays),
    futureDays: String(futureDays),
  });
  if (mode === "range") {
    params.set("from", options?.from ?? "");
    params.set("to", options?.to ?? "");
  }
  if (options?.paymentReference?.trim()) {
    params.set("paymentReference", options.paymentReference.trim());
  }
  const response = await fetch(`${WORKER_BASE}/paid-bookings?${params.toString()}`, {
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load paid bookings"));
  }
  return Array.isArray(payload.bookings)
    ? (payload.bookings as OwnerPaidBookingSummary[])
    : [];
}

/** Load one paid booking by SumUp / invoice reference for owner refund UI. */
export async function fetchOwnerPaidBooking(
  ownerKey: string,
  paymentReference: string,
): Promise<OwnerPaidBookingSummary | null> {
  const ref = paymentReference.trim();
  if (!ref) return null;
  const bookings = await fetchOwnerPaidBookings(ownerKey, { paymentReference: ref, limit: 1 });
  return bookings.find((booking) => booking.paymentReference.trim() === ref) ?? bookings[0] ?? null;
}

export async function fetchOwnerPendingCheckouts(
  ownerKey: string,
  options?: { limit?: number },
): Promise<OwnerPendingCheckoutSummary[]> {
  const limit = options?.limit ?? 40;
  const response = await fetch(
    `${WORKER_BASE}/paid-bookings/pending?limit=${encodeURIComponent(String(limit))}`,
    {
      headers: {
        Accept: "application/json",
        "X-Owner-Key": ownerKey.trim(),
      },
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load pending checkouts"));
  }
  return Array.isArray(payload.pending)
    ? (payload.pending as OwnerPendingCheckoutSummary[])
    : [];
}

export async function finalizePaidCheckoutRecovery(
  ownerKey: string,
  options?: { checkoutId?: string; preferTestOnePound?: boolean },
): Promise<FinalizeCheckoutResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/finalize-checkout`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      ...(options?.checkoutId ? { checkoutId: options.checkoutId } : { scan: true }),
      preferTestOnePound: options?.preferTestOnePound ?? true,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok && response.status !== 402) {
    throw new Error(String(payload.error ?? payload.message ?? "Failed to finalize checkout"));
  }
  return payload as unknown as FinalizeCheckoutResult;
}

export type ResendPaidConfirmationResult = {
  ok: boolean;
  paymentReference: string;
  customerEmail: string;
  customerEmailSent: boolean;
  /** Handed to the Email Centre and awaiting delivery (never shown as sent). */
  customerEmailQueued?: boolean;
  ownerEmailSent?: boolean;
  customerEmailError?: string;
  tripLabel?: string;
  amountPaid?: string;
};

export async function resendPaidBookingConfirmation(
  ownerKey: string,
  paymentReference: string,
): Promise<ResendPaidConfirmationResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/resend-confirmation`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ paymentReference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to resend confirmation"));
  }
  return {
    ok: payload.ok === true,
    paymentReference: String(payload.paymentReference ?? paymentReference),
    customerEmail: String(payload.customerEmail ?? ""),
    customerEmailSent: payload.customerEmailSent === true,
    ...(payload.customerEmailQueued === true ? { customerEmailQueued: true } : {}),
    ownerEmailSent: payload.ownerEmailSent === true,
    customerEmailError:
      typeof payload.customerEmailError === "string" ? payload.customerEmailError : undefined,
    tripLabel: typeof payload.tripLabel === "string" ? payload.tripLabel : undefined,
    amountPaid: typeof payload.amountPaid === "string" ? payload.amountPaid : undefined,
  };
}

export type SendReviewRequestResult = {
  ok: boolean;
  alreadySent?: boolean;
  resent?: boolean;
  customerEmail?: string;
  customerEmailSent?: boolean;
  /** False when Resend accepted the customer email without the owner BCC. */
  ownerBccSent?: boolean;
  /** Only "resend" counts as a trustworthy review delivery. */
  provider?: string;
  resendId?: string;
  emailSource?: "tracking" | "paid_booking";
  error?: string;
  reviewRequest?: OwnerReviewRequestSummary;
};

export async function sendOwnerReviewRequest(
  ownerKey: string,
  options: { paymentReference?: string; token?: string; forceResend?: boolean },
): Promise<SendReviewRequestResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/review-request`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      ...(options.paymentReference ? { paymentReference: options.paymentReference } : {}),
      ...(options.token ? { token: options.token } : {}),
      ...(options.forceResend ? { forceResend: true } : {}),
    }),
  });
  const payload = await parseJson(response);
  const reviewRequest =
    payload.reviewRequest && typeof payload.reviewRequest === "object"
      ? (payload.reviewRequest as OwnerReviewRequestSummary)
      : undefined;
  const provider = typeof payload.provider === "string" ? payload.provider : undefined;
  const resendId = typeof payload.resendId === "string" ? payload.resendId : undefined;
  const emailSource =
    payload.emailSource === "tracking" || payload.emailSource === "paid_booking"
      ? payload.emailSource
      : undefined;

  if (!response.ok) {
    return {
      ok: false,
      alreadySent: payload.alreadySent === true,
      error: String(payload.error ?? "Failed to send review request"),
      provider,
      resendId,
      emailSource,
      reviewRequest,
    };
  }

  const ok = payload.ok === true && provider === "resend";
  const ownerBccSent =
    payload.ownerBccSent === true ? true : payload.ownerBccSent === false ? false : undefined;
  return {
    ok,
    resent: payload.resent === true,
    customerEmail: typeof payload.customerEmail === "string" ? payload.customerEmail : undefined,
    customerEmailSent: payload.customerEmailSent === true,
    ...(ownerBccSent === undefined ? {} : { ownerBccSent }),
    provider,
    resendId,
    emailSource,
    ...(ok
      ? {}
      : {
          error:
            typeof payload.error === "string"
              ? payload.error
              : "Review request was not accepted by Resend",
        }),
    reviewRequest,
  };
}

export type ReopenOwnerJobResult = {
  ok: boolean;
  idempotent: boolean;
  paymentReference: string;
  trackingToken?: string;
  journeyStatus?: string;
  restoredStatus: string;
  restoredStatusLabel: string;
  originalCompletionTimestamp?: string | null;
  reviewRequestOutcome?: "cancelled" | "already_sent" | "none";
  reviewMessage?: string | null;
  reviewRequest?: OwnerReviewRequestSummary;
};

/** Owner-only operational undo for an accidental Complete job. */
export async function reopenOwnerJob(
  ownerKey: string,
  options: { paymentReference: string; trackingToken?: string },
): Promise<ReopenOwnerJobResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/reopen-job`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      paymentReference: options.paymentReference,
      ...(options.trackingToken ? { trackingToken: options.trackingToken } : {}),
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok || payload.ok !== true) {
    throw new Error(String(payload.error ?? "Could not reopen this job"));
  }
  return {
    ok: true,
    idempotent: payload.idempotent === true,
    paymentReference: String(payload.paymentReference ?? options.paymentReference),
    trackingToken: typeof payload.trackingToken === "string" ? payload.trackingToken : undefined,
    journeyStatus: typeof payload.journeyStatus === "string" ? payload.journeyStatus : undefined,
    restoredStatus: String(payload.restoredStatus ?? ""),
    restoredStatusLabel: String(payload.restoredStatusLabel ?? payload.restoredStatus ?? ""),
    originalCompletionTimestamp:
      typeof payload.originalCompletionTimestamp === "string"
        ? payload.originalCompletionTimestamp
        : null,
    reviewRequestOutcome:
      payload.reviewRequestOutcome === "cancelled" ||
      payload.reviewRequestOutcome === "already_sent" ||
      payload.reviewRequestOutcome === "none"
        ? payload.reviewRequestOutcome
        : "none",
    reviewMessage: typeof payload.reviewMessage === "string" ? payload.reviewMessage : null,
    reviewRequest:
      payload.reviewRequest && typeof payload.reviewRequest === "object"
        ? (payload.reviewRequest as OwnerReviewRequestSummary)
        : undefined,
  };
}

/** Owner-only read-only tracking diagnostic (Worker validates OWNER_ACCESS_KEY server-side). */
export type TrackingDiagnosticReport = {
  ok: boolean;
  readOnly: boolean;
  paymentReference: string | null;
  paidBookingFound?: boolean;
  sessionFound: boolean;
  sessionCount?: number;
  sessionId?: string;
  paymentReferenceLinked?: boolean;
  gpsPointCount?: number;
  firstPointAt?: string | null;
  lastPointAt?: string | null;
  fieldsStored?: {
    latitudeLongitude: boolean;
    accuracyMeters: boolean;
    speedMps: boolean;
    headingDegrees: boolean;
  };
  trackingStartedAt?: string | null;
  trackingStoppedAt?: string | null;
  journeyEvents?: {
    journeyStatus: string;
    trackingStartedAt: string | null;
    arrivedPickupAt: string | null;
    journeyStartedAt: string | null;
    arrivedDestinationAt: string | null;
    journeyCompletedAt: string | null;
    trackingStoppedAt: string | null;
    sharingActive: boolean;
  };
  storage?: {
    location: string;
    binding: string;
    jobKeyPrefix?: string;
    historyKeyPrefix?: string;
    paymentRefIndexPrefix?: string;
    durableObject: boolean;
    d1: boolean;
  };
  retention?: {
    trackingJobTtlDays: number;
    gpsHistoryTtlDays: number;
    gpsSessionTtlHours: number;
    note: string;
  };
  routeReconstructable?: boolean;
  customerSeesHistoricalRoute: boolean;
  customerPrivacy?: {
    livePinOnly: boolean;
    historicalTrailExposed: boolean;
    historicalEvidenceOwnerOnly: boolean;
  };
  sessions?: TrackingDiagnosticReport[];
  error?: string;
};

export async function fetchTrackingDiagnostic(
  ownerKey: string,
  paymentReference: string,
): Promise<TrackingDiagnosticReport> {
  const ref = paymentReference.trim();
  const response = await fetch(
    `${WORKER_BASE}/paid-bookings/tracking-diagnostic?paymentReference=${encodeURIComponent(ref)}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Owner-Key": ownerKey.trim(),
      },
      cache: "no-store",
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load tracking diagnostic"));
  }
  return payload as unknown as TrackingDiagnosticReport;
}

export type RefundDiagnosticsReport = {
  ok: boolean;
  coordinatorConfigured: boolean;
  sumUpConfigured: boolean;
  paymentReference: string;
  transactionId?: string | null;
  transactionCode?: string | null;
  checkoutId?: string | null;
  currency?: string;
  originalAmount: number;
  amountRefunded: number;
  remainingRefundable: number;
  /** True when this diagnostics call raised local amountRefunded from SumUp. */
  syncedFromProcessor?: boolean;
  amountPaidLabel?: string;
  combinedStatus?: string;
  operationalStatus?: string;
  paymentStatus?: string;
  cancelledAt?: string | null;
  refundedAt?: string | null;
  calendarEventCount?: number;
  trackingTokenPresent?: boolean;
  latestRefundOperation?: {
    auditId: string;
    operationState: string;
    actionKind?: string;
    refundAmount: number;
    cumulativeRefundedAmount: number;
    remainingBalance: number;
    amountRetained?: number | null;
    cancelBooking: boolean;
    reasonCategory?: string;
    reasonLabel?: string | null;
    ownerNotes?: string | null;
    ownerNotesAt?: string | null;
    initiatedBy?: string | null;
    within24HoursOfPickup?: boolean | null;
    bookingStatusAfter?: string | null;
    success: boolean;
    sumUpStatus?: string | null;
    sumUpTransactionId?: string | null;
    customerEmailStatus: string;
    ownerEmailStatus: string;
    requestedAt: string;
    processorAcceptedAt?: string | null;
    completedAt?: string | null;
    failureDetail?: string | null;
    idempotencyKeySuffix?: string | null;
  } | null;
  refundHistoryCount?: number;
  recentAudits?: Array<{
    auditId: string;
    operationState: string;
    refundAmount: number;
    cancelBooking: boolean;
    customerEmailStatus: string;
    ownerEmailStatus: string;
    requestedAt: string;
    completedAt?: string | null;
    success: boolean;
  }>;
  error?: string;
};

/** Owner-only read-only refund diagnostics (no secrets). */
export async function fetchRefundDiagnostics(
  ownerKey: string,
  paymentReference: string,
): Promise<RefundDiagnosticsReport> {
  const ref = paymentReference.trim();
  const response = await fetch(
    `${WORKER_BASE}/paid-bookings/refund-diagnostics?paymentReference=${encodeURIComponent(ref)}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Owner-Key": ownerKey.trim(),
      },
      cache: "no-store",
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load refund diagnostics"));
  }
  return payload as unknown as RefundDiagnosticsReport;
}

export type OwnerEditBookingInput = {
  paymentReference: string;
  tripDate?: string;
  tripTime?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  customerName?: string;
  customerEmail?: string;
  mobileNumber?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  dublinArrivalTerminal?: "T1" | "T2" | "" | null;
  returnDublinArrivalTerminal?: "T1" | "T2" | "" | null;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  notes?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  tripLabel?: string;
  vehicle?: string;
  /** When true with material changes, keep current agreed fare and record server calculated as override. */
  keepAgreedFare?: boolean;
  agreedFare?: number;
  sendUpdatedConfirmation?: boolean;
};

export type OwnerEditBookingResult = {
  ok: boolean;
  paymentReference: string;
  booking?: OwnerPaidBookingSummary & {
    editHistory?: PaidBookingRecord["editHistory"];
    calendarEventIds?: string[];
  };
  fareMayNeedManualAdjustment?: boolean;
  fareAdjustmentMessage?: string;
  serverCalculatedFare?: number | null;
  currentAgreedFare?: number;
  keepAgreedFare?: boolean;
  paymentPreserved?: boolean;
  calendarUpdated?: boolean;
  customerEmailSent?: boolean;
  customerEmailError?: string;
  warnings?: string[];
  error?: string;
};

export async function editOwnerPaidBooking(
  ownerKey: string,
  input: OwnerEditBookingInput,
): Promise<OwnerEditBookingResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/edit`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify(input),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    return {
      ok: false,
      paymentReference: input.paymentReference,
      error: String(payload.error ?? "Failed to edit booking"),
    };
  }
  return {
    ok: payload.ok === true,
    paymentReference: String(payload.paymentReference ?? input.paymentReference),
    booking: payload.booking as OwnerEditBookingResult["booking"],
    fareMayNeedManualAdjustment: payload.fareMayNeedManualAdjustment === true,
    fareAdjustmentMessage:
      typeof payload.fareAdjustmentMessage === "string"
        ? payload.fareAdjustmentMessage
        : undefined,
    serverCalculatedFare:
      typeof payload.serverCalculatedFare === "number" ? payload.serverCalculatedFare : null,
    currentAgreedFare:
      typeof payload.currentAgreedFare === "number" ? payload.currentAgreedFare : undefined,
    keepAgreedFare: payload.keepAgreedFare === true,
    paymentPreserved: payload.paymentPreserved === true,
    calendarUpdated: payload.calendarUpdated === true,
    customerEmailSent: payload.customerEmailSent === true,
    customerEmailError:
      typeof payload.customerEmailError === "string" ? payload.customerEmailError : undefined,
    warnings: Array.isArray(payload.warnings)
      ? payload.warnings.map((w) => String(w))
      : undefined,
  };
}

export type SendManualReturnOfferResult = {
  /** WhatsApp only: the ready message, and a link that opens the customer's chat with it filled in. */
  message?: string;
  whatsAppUrl?: string;
  ok: boolean;
  paymentReference: string;
  customerEmail?: string;
  sentAt?: string;
  returnOffer?: OwnerPaidBookingSummary["returnOffer"];
  error?: string;
  reason?: string;
};

/** 5% loyalty offer: "email" sends it; "whatsapp" only prepares the message for the owner to send. */
export async function sendManualReturnOfferNow(
  ownerKey: string,
  paymentReference: string,
  channel: "email" | "whatsapp" = "email",
): Promise<SendManualReturnOfferResult> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/return-offer/send`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ paymentReference, channel }),
  });
  const payload = await parseJson(response);
  const returnOffer =
    payload.returnOffer && typeof payload.returnOffer === "object"
      ? (payload.returnOffer as OwnerPaidBookingSummary["returnOffer"])
      : undefined;
  if (!response.ok || payload.ok !== true) {
    return {
      ok: false,
      paymentReference,
      returnOffer,
      reason: typeof payload.reason === "string" ? payload.reason : undefined,
      error: String(payload.error ?? "The offer could not be prepared"),
    };
  }
  return {
    ok: true,
    paymentReference: String(payload.paymentReference ?? paymentReference),
    customerEmail: typeof payload.customerEmail === "string" ? payload.customerEmail : undefined,
    sentAt: typeof payload.sentAt === "string" ? payload.sentAt : undefined,
    message: typeof payload.message === "string" ? payload.message : undefined,
    whatsAppUrl: typeof payload.whatsAppUrl === "string" ? payload.whatsAppUrl : undefined,
    returnOffer,
  };
}

export async function sendUpdatedBookingConfirmation(
  ownerKey: string,
  paymentReference: string,
): Promise<{ ok: boolean; customerEmail?: string; error?: string }> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/send-updated-confirmation`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ paymentReference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    return {
      ok: false,
      error: String(payload.error ?? "Failed to send updated confirmation"),
    };
  }
  return {
    ok: payload.ok === true && payload.customerEmailSent === true,
    customerEmail: typeof payload.customerEmail === "string" ? payload.customerEmail : undefined,
    ...(payload.customerEmailSent === true
      ? {}
      : { error: String(payload.error ?? "Updated confirmation was not sent") }),
  };
}

export type OwnerFinancialSummaryResponse = {
  ok: boolean;
  asOfDay: string;
  week: import("../../shared/owner-financial-summary").OwnerFinancialBucket;
  month: import("../../shared/owner-financial-summary").OwnerFinancialBucket;
  year: import("../../shared/owner-financial-summary").OwnerFinancialBucket;
  refunds: import("../../shared/owner-financial-summary").OwnerFinancialBucket;
  cashReceived?: import("../../shared/owner-financial-summary").OwnerCashReceivedPeriods;
  scanned?: number;
  error?: string;
};

/** Owner financial totals from payment/refund records (not visible job cards). */
export async function fetchOwnerFinancialSummary(
  ownerKey: string,
): Promise<OwnerFinancialSummaryResponse> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/financial-summary`, {
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Failed to load financial summary"));
  }
  return payload as unknown as OwnerFinancialSummaryResponse;
}

export async function markPaidBookingCashCollected(
  access: { ownerKey?: string; driverKey?: string },
  paymentReference: string,
  collected = true,
): Promise<{
  ok: true;
  paymentReference: string;
  cashCollected: boolean;
  cashCollectedAt?: string;
  cashBalanceDue?: number;
}> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (access.ownerKey?.trim()) {
    headers["X-Owner-Key"] = access.ownerKey.trim();
  } else if (access.driverKey?.trim()) {
    headers["X-Driver-Key"] = access.driverKey.trim();
  } else {
    throw new Error("Owner or driver access is required");
  }
  const response = await fetch(`${WORKER_BASE}/paid-bookings/cash-collected`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      paymentReference: paymentReference.trim(),
      collected,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error ?? "Could not update cash collected"));
  }
  return payload as {
    ok: true;
    paymentReference: string;
    cashCollected: boolean;
    cashCollectedAt?: string;
    cashBalanceDue?: number;
  };
}

export async function sendMeetGreetEmailNow(ownerKey: string, paymentReference: string, leg: "outbound" | "return") {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/send-meet-greet`, { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": ownerKey }, body: JSON.stringify({ paymentReference, leg }) });
  const payload = await response.json();
  if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not send Meet & Greet email");
  return payload as { ok: true; sent: number; alreadySent: number };
}

export async function validateOwnerBookingAds(ownerKey: string, paymentReference: string): Promise<string> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/ads-diagnostic`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    body: JSON.stringify({ paymentReference }), cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) throw new Error(String(payload.error || "Validation unavailable"));
  return String(payload.detail || payload.status);
}
