/**
 * Manage Booking: finding a booking, and what the customer sees after paying for an approved change.
 * Changes themselves are requests the owner approves: see booking-change-requests.ts.
 */

import {
  WITHIN_24H_AMENDMENT_BODY,
  WITHIN_24H_AMENDMENT_HEADLINE,
  isPendingAmendmentExpired,
} from "../shared/booking-amendment";
import { cancellationStanding, onlyMinorChangesOnline } from "../shared/cancellation-deadline";
import { hoursUntilPickup } from "../shared/refund-ops";
import { corsHeaders } from "../shared/google-places";
import { INSTANT_QUOTE_MAX_PASSENGERS } from "../shared/passenger-limits";
import { buildManageBookingUrl } from "../shared/manage-booking-token";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { expireStripeCheckoutSession, isStripeCheckoutId, retrieveStripeCheckoutSession } from "../shared/stripe-payments";
import { bookingClosedReason, latestBookingChange, publicBookingChange, type ChangeRequestEnv } from "./booking-change-requests";
import {
  ensureCustomerBookingReference,
  ensureManageBookingToken,
  getPaidBookingRecord,
  getPaidBookingRecordByManageToken,
  paidBookingStoreConfigured,
  resolvePaidBookingForCustomerLookup,
  updatePaidBookingFields,
} from "./paid-booking-store";
import { getPendingCheckout } from "./pending-checkout-store";

type Env = ChangeRequestEnv;

const FRIENDLY_UPDATE_ERROR =
  "We couldn’t update your booking. Your existing booking has not been changed. Please try again or contact us.";

function jsonResponse(body: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
    },
  });
}

function emailsMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function siteOriginFrom(request: Request, env: Env): string {
  return (
    request.headers.get("Origin")?.replace(/\/$/, "") ||
    env.SITE_ORIGIN?.replace(/\/$/, "") ||
    "https://www.myairporttaxini.co.uk"
  );
}

async function prepareManageRecord(
  store: KVNamespace,
  record: PaidBookingRecord,
): Promise<PaidBookingRecord> {
  let next = await ensureCustomerBookingReference(store, record);
  next = await ensureManageBookingToken(store, next);
  return next;
}

async function publicAmendmentSummary(env: Env, record: PaidBookingRecord, siteOrigin?: string) {
  const cancellation = cancellationStanding(record);
  // Only a change started before approvals were introduced is shown here; approved ones are on the request.
  const pending = record.pendingAmendment?.ownerApprovedAt ? null : record.pendingAmendment;
  const [changeRequest, closedReason] = await Promise.all([
    latestBookingChange(env, record.paymentReference),
    bookingClosedReason(env.TRACKING_STORE as KVNamespace, record),
  ]);
  const manageUrl =
    record.manageBookingToken && siteOrigin
      ? buildManageBookingUrl(siteOrigin, record.manageBookingToken)
      : undefined;
  return {
    paymentReference: record.paymentReference,
    customerReference: record.customerReference || undefined,
    customerName: record.customerName,
    customerEmail: record.customerEmail,
    mobileNumber: record.mobileNumber || "",
    tripDate: record.tripDate,
    tripTime: record.tripTime,
    pickupLabel: record.pickupLabel,
    dropoffLabel: record.dropoffLabel,
    passengers: record.passengers ?? 1,
    suitcases: record.suitcases ?? 0,
    childSeats: record.childSeats ?? 0,
    childSeatNotes: record.childSeatNotes || "",
    flightNumber: record.flightNumber || "",
    returnFlightNumber: record.returnFlightNumber || "",
    isAirportTrip: Boolean(record.isAirportTrip),
    airportCode: record.airportCode || "",
    isFromAirport: Boolean(record.isFromAirport),
    returnJourney: Boolean(record.returnJourney),
    returnDate: record.returnDate || "",
    returnTime: record.returnTime || "",
    /** The customer's latest change request, if any. The booking above is unchanged until it is approved. */
    changeRequest: publicBookingChange(changeRequest),
    changesClosedReason: closedReason,
    maxOnlinePassengers: INSTANT_QUOTE_MAX_PASSENGERS,
    /** Gross money collected (not rewritten on lower-fare until refunded). */
    amountPaidLabel: record.amountPaidLabel,
    /** Current journey / agreed fare. */
    journeyFare: record.amount,
    journeyFareLabel: `£${Number(record.amount || 0).toFixed(2)}`,
    refundDueAmount: record.refundDueAmount ?? 0,
    amountRefunded: record.amountRefunded ?? 0,
    /** Only minor changes can be asked for online now. */
    within24HoursOfPickup: onlyMinorChangesOnline(record),
    cancellation,
    hoursUntilPickup: hoursUntilPickup(record.tripDate, record.tripTime),
    originalTripDate: record.originalTripDate,
    originalTripTime: record.originalTripTime,
    within24hHeadline: WITHIN_24H_AMENDMENT_HEADLINE,
    within24hBody: WITHIN_24H_AMENDMENT_BODY,
    pendingAmendment:
      pending && pending.status === "awaiting_payment"
        ? {
            amendmentId: pending.amendmentId,
            previousFare: pending.previousFare,
            newFare: pending.newFare,
            additionalPaymentAmount: pending.additionalPaymentAmount,
            expiresAt: pending.expiresAt,
            status: pending.status,
            paymentUrl: pending.paymentUrl,
            proposed: pending.proposed,
          }
        : null,
    lastUpdatedConfirmationSentAt: record.lastUpdatedConfirmationSentAt,
    lastUpdatedConfirmationError: record.lastUpdatedConfirmationError,
    manageBookingUrl: manageUrl,
    hasManageToken: Boolean(record.manageBookingToken),
  };
}

export function isPaidBookingAmendLookupPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/amend-lookup" ||
    pathname === "/api/paid-bookings/amend-lookup"
  );
}

export function isPaidBookingAmendSchedulePath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/amend-schedule" ||
    pathname === "/api/paid-bookings/amend-schedule"
  );
}

export function isPaidBookingAmendPayPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/amend-pay" || pathname === "/api/paid-bookings/amend-pay"
  );
}

export function isPaidBookingAmendReturnPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/amend-return" ||
    pathname === "/api/paid-bookings/amend-return"
  );
}

export function isPaidBookingAmendAbandonPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/amend-abandon" ||
    pathname === "/api/paid-bookings/amend-abandon"
  );
}

async function clearExpiredPendingIfNeeded(
  store: KVNamespace,
  record: PaidBookingRecord,
): Promise<PaidBookingRecord> {
  const pending = record.pendingAmendment;
  if (!pending || pending.status !== "awaiting_payment") return record;
  if (!isPendingAmendmentExpired(pending)) return record;
  const updated = await updatePaidBookingFields(
    store,
    record.paymentReference,
    {
      pendingAmendment: {
        ...pending,
        status: "expired",
        paymentUrl: undefined,
        checkoutId: undefined,
      },
    },
    { appendAudit: false },
  );
  if (!updated) return record;
  const cleared = await updatePaidBookingFields(
    store,
    record.paymentReference,
    { pendingAmendment: null },
    { appendAudit: false },
  );
  return cleared || { ...updated, pendingAmendment: null };
}

/** POST — lookup booking for manage-booking UI (token OR ref + email). */
export async function handleCustomerAmendLookup(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400, origin);
  }

  const manageToken = String(body.token ?? body.manageToken ?? "").trim();
  const siteOrigin = siteOriginFrom(request, env);

  if (manageToken) {
    let record = await getPaidBookingRecordByManageToken(env.TRACKING_STORE, manageToken);
    if (!record) {
      return jsonResponse(
        { error: "This manage booking link is invalid or has expired." },
        404,
        origin,
      );
    }
    record = await prepareManageRecord(env.TRACKING_STORE, record);
    record = await clearExpiredPendingIfNeeded(env.TRACKING_STORE, record);
    return jsonResponse(
      { ok: true, booking: await publicAmendmentSummary(env, record, siteOrigin), loadedVia: "token" },
      200,
      origin,
    );
  }

  const paymentReference = String(
    body.paymentReference ?? body.customerReference ?? body.bookingReference ?? "",
  ).trim();
  const customerEmail = String(body.customerEmail ?? "").trim().toLowerCase();
  if (!paymentReference || !customerEmail) {
    return jsonResponse(
      { error: "Booking reference and email are required." },
      400,
      origin,
    );
  }

  let record = await resolvePaidBookingForCustomerLookup(env.TRACKING_STORE, paymentReference);
  if (!record || !emailsMatch(record.customerEmail, customerEmail)) {
    return jsonResponse(
      { error: "We could not find a booking with that reference and email." },
      404,
      origin,
    );
  }

  record = await prepareManageRecord(env.TRACKING_STORE, record);
  record = await clearExpiredPendingIfNeeded(env.TRACKING_STORE, record);

  return jsonResponse(
    { ok: true, booking: await publicAmendmentSummary(env, record, siteOrigin), loadedVia: "reference" },
    200,
    origin,
  );
}

/**
 * POST — abandon a stuck awaiting_payment pending amendment without consuming
 * anything or mutating confirmed journey details.
 */
export async function handleCustomerAmendAbandon(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400, origin);
  }

  const paymentReference = String(body.paymentReference ?? "").trim();
  const customerEmail = String(body.customerEmail ?? "").trim().toLowerCase();
  const manageToken = String(body.token ?? "").trim();

  let record: PaidBookingRecord | null = null;
  if (manageToken) {
    record = await getPaidBookingRecordByManageToken(env.TRACKING_STORE, manageToken);
  } else if (paymentReference && customerEmail) {
    record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
    if (record && !emailsMatch(record.customerEmail, customerEmail)) {
      record = null;
    }
  }

  if (!record) {
    return jsonResponse(
      { error: "We could not find a booking with that reference and email." },
      404,
      origin,
    );
  }

  const pending = record.pendingAmendment;
  if (!pending || pending.status !== "awaiting_payment") {
    const prepared = await prepareManageRecord(env.TRACKING_STORE, record);
    return jsonResponse(
      {
        ok: true,
        abandoned: false,
        message: "There is no pending amendment payment to cancel.",
        booking: await publicAmendmentSummary(env, prepared, siteOriginFrom(request, env)),
      },
      200,
      origin,
    );
  }

  if (pending.ownerApprovedAt) {
    return jsonResponse({ error: "Please refresh this page to see your change request.", reason: "approval_required" }, 409, origin);
  }
  // Its payment page is closed first, so it can't be paid after it has been cancelled.
  if (pending.checkoutId && isStripeCheckoutId(pending.checkoutId)) {
    try {
      const session = await retrieveStripeCheckoutSession(pending.checkoutId);
      if (session.status === "complete") return jsonResponse({ error: "This payment has just been made, so your change is being confirmed." }, 409, origin);
      if (session.status === "open") await expireStripeCheckoutSession(pending.checkoutId);
    } catch {
      return jsonResponse({ error: FRIENDLY_UPDATE_ERROR }, 503, origin);
    }
  }

  const updated = await updatePaidBookingFields(
    env.TRACKING_STORE,
    record.paymentReference,
    {
      pendingAmendment: {
        ...pending,
        status: "abandoned",
        paymentUrl: undefined,
        checkoutId: undefined,
      },
    },
    { appendAudit: true, changedBy: "Customer" },
  );

  if (!updated) {
    return jsonResponse({ error: FRIENDLY_UPDATE_ERROR }, 500, origin);
  }
  // The new time held for this abandoned change is let go at once (17 Dec 2026).
  await import("./booking-reservations-wiring")
    .then(({ releaseAbandonedAmendment }) => releaseAbandonedAmendment(env as never, record as never, { ...record, ...(pending.proposed ?? {}) } as never))
    .catch(() => undefined);

  const prepared = await prepareManageRecord(env.TRACKING_STORE, updated);
  return jsonResponse(
    {
      ok: true,
      abandoned: true,
      message:
        "The incomplete payment request was cancelled. Your original booking is unchanged.",
      booking: await publicAmendmentSummary(env, prepared, siteOriginFrom(request, env)),
    },
    200,
    origin,
  );
}

/**
 * POST — the old "change it yourself" and "pay for my change" calls. Customers can no longer change a booking
 * themselves (owner, 21 Dec 2026): nothing is priced, held, charged or saved here, whatever is sent. An old
 * page left open is told to send a change request instead (booking-change-requests.ts).
 */
export function handleCustomerAmendRetired(origin: string | null): Response {
  return jsonResponse(
    {
      error: "Booking changes now need our approval. Please refresh this page and choose “Request a Booking Change”. Your booking has not been changed.",
      reason: "approval_required",
    },
    409,
    origin,
  );
}

/**
 * POST — after SumUp return: resolve booking from amendment-topup checkout id.
 */
export async function handleCustomerAmendReturn(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  if (!paidBookingStoreConfigured(env.TRACKING_STORE)) {
    return jsonResponse({ error: "Booking store is not configured." }, 503, origin);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400, origin);
  }

  const checkoutId = String(body.checkoutId ?? body.checkout_id ?? "").trim();
  if (!checkoutId) {
    return jsonResponse({ error: "Missing checkoutId." }, 400, origin);
  }

  const pending = await getPendingCheckout(env.TRACKING_STORE, checkoutId);
  if (!pending || pending.checkoutKind !== "amendment-topup") {
    return jsonResponse(
      { error: "No amendment payment was found for this checkout." },
      404,
      origin,
    );
  }

  const paymentReference = String(pending.amendmentBookingPaymentReference || "").trim();
  if (!paymentReference) {
    return jsonResponse({ error: "Amendment payment is missing its booking link." }, 404, origin);
  }

  let record = await getPaidBookingRecord(env.TRACKING_STORE, paymentReference);
  if (!record) {
    return jsonResponse({ error: "Booking not found for this amendment payment." }, 404, origin);
  }

  record = await prepareManageRecord(env.TRACKING_STORE, record);

  // Paid isn't the same as changed: only the payment recorded on the booking itself counts.
  const committed = (record.additionalPayments ?? []).some((p) => p.checkoutId === checkoutId);

  return jsonResponse(
    {
      ok: true,
      checkoutId,
      finalized: Boolean(pending.finalizedAt),
      amendmentCommitted: committed,
      paymentReference: record.paymentReference,
      customerEmailSent: Boolean(record.lastUpdatedConfirmationSentAt),
      customerEmailError: record.lastUpdatedConfirmationError || undefined,
      booking: await publicAmendmentSummary(env, record, siteOriginFrom(request, env)),
    },
    200,
    origin,
  );
}
