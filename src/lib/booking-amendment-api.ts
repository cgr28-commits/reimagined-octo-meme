import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { CustomerChangeRequest } from "@/lib/booking-change-api";

const WORKER_BASE = resolveWorkerBaseUrl();

export type ManageBookingSummary = {
  paymentReference: string;
  customerReference?: string;
  customerName: string;
  customerEmail?: string;
  mobileNumber?: string;
  tripDate: string;
  tripTime: string;
  pickupLabel: string;
  dropoffLabel: string;
  passengers?: number;
  suitcases?: number;
  childSeats?: number;
  childSeatNotes?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  isAirportTrip?: boolean;
  airportCode?: string;
  isFromAirport?: boolean;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  /** Latest change request. The booking itself stays as shown until it is approved. */
  changeRequest?: CustomerChangeRequest | null;
  /** Why this booking can no longer be changed (cancelled, completed), or null. */
  changesClosedReason?: string | null;
  maxOnlinePassengers?: number;
  amountPaidLabel: string;
  journeyFare?: number;
  journeyFareLabel?: string;
  refundDueAmount?: number;
  amountRefunded?: number;
  /** Past the cancellation deadline of the original pickup: only minor changes online, and non-refundable. */
  within24HoursOfPickup: boolean;
  cancellation?: { nonRefundable: boolean; kept: boolean; deadline: string | null; deadlineLabel: string };
  hoursUntilPickup: number | null;
  originalTripDate?: string;
  originalTripTime?: string;
  within24hHeadline: string;
  within24hBody: string;
  /** A change started before approvals were introduced and never paid. It can only be cancelled. */
  pendingAmendment?: {
    amendmentId: string;
    previousFare: number;
    newFare: number;
    additionalPaymentAmount: number;
    expiresAt?: string;
    status?: string;
    paymentUrl?: string;
    proposed?: Record<string, string | number | boolean | null | undefined>;
  } | null;
  lastUpdatedConfirmationSentAt?: string;
  lastUpdatedConfirmationError?: string;
  manageBookingUrl?: string;
  hasManageToken?: boolean;
};

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object") return {};
  return payload as Record<string, unknown>;
}

export async function lookupBookingForAmendment(input: {
  paymentReference?: string;
  customerEmail?: string;
  token?: string;
}): Promise<ManageBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/amend-lookup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not find that booking."));
  }
  return payload.booking as ManageBookingSummary;
}

export async function abandonPendingAmendment(input: {
  paymentReference?: string;
  customerEmail?: string;
  token?: string;
}): Promise<ManageBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/amend-abandon`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.booking) {
    throw new Error(String(payload.error || "Could not cancel the pending payment request."));
  }
  return payload.booking as ManageBookingSummary;
}

/** After the payment page — load amended booking using checkout id only (no email in URL). */
export async function loadBookingAfterAmendmentReturn(input: {
  checkoutId: string;
}): Promise<{
  booking: ManageBookingSummary;
  customerEmailSent: boolean;
  amendmentCommitted: boolean;
  paymentReference: string;
}> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/amend-return`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok || !payload.booking) {
    throw new Error(String(payload.error || "Could not reload the amended booking."));
  }
  return {
    booking: payload.booking as ManageBookingSummary,
    customerEmailSent: Boolean(payload.customerEmailSent),
    amendmentCommitted: Boolean(payload.amendmentCommitted),
    paymentReference: String(payload.paymentReference || ""),
  };
}
