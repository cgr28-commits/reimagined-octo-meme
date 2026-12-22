/**
 * Browser client for bespoke (Event / Business Class) quote requests.
 * Owner calls send the key ONLY in the X-Owner-Key header — never in the URL.
 */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type {
  BespokeQuoteCategory,
  BespokeQuoteOwnerSummary,
  BespokeQuotePublicView,
  BespokeQuoteRecord,
  BespokeQuoteStatus,
} from "../../shared/bespoke-quote";

const WORKER_BASE = resolveWorkerBaseUrl();

export type BespokeOwnerView = Omit<BespokeQuoteRecord, "quote"> & {
  quote?: Omit<NonNullable<BespokeQuoteRecord["quote"]>, "tokenHash">;
  statusLabel: string;
  estimatedProfitGbp: number | null;
};

export type BespokeNotification = {
  key: string;
  kind: string;
  /** "accepted" = provider accepted the message (NOT proof of delivery). "sent" is a legacy alias. */
  status: "sending" | "accepted" | "sent" | "failed" | "skipped";
  claimedAt: string;
  finishedAt?: string;
  provider?: string;
  providerMessageId?: string;
  error?: string;
  /** Only set from signed provider delivery events. */
  delivery?: "delivered" | "delayed" | "bounced" | "complained" | "failed";
  deliveryAt?: string;
};

export type BespokeCalendarStatus = { configured: boolean; paymentReference?: string; eventIds: string[] };

/** Concerts & Events bookings with more than one journey: one line per driver job (owner view). */
export type OwnerEventJob = {
  number: number;
  of: number;
  label: string;
  reference: string;
  date: string;
  time: string;
  pickup: string;
  destination: string;
  jobCreated: boolean;
  driverName?: string;
  assignmentStatus?: string;
  journeyStatus?: string;
  cancelled?: boolean;
  inCalendar: boolean;
};

export type BespokeOwnerActionInput =
  | { type: "owner_start_review" }
  | {
      type: "owner_update_availability";
      availability: "unknown" | "checking" | "available" | "unavailable";
      availabilityNote?: string;
      driverName?: string;
      vehicleNote?: string;
    }
  | { type: "owner_set_costs"; estimatedDriverCostGbp: number | null; estimatedOtherCostsGbp: number | null; internalNotes?: string }
  | {
      type: "owner_issue_quote";
      amountGbp: number;
      validityHours: number;
      customerMessage?: string;
      confirmIdenticalReissue?: boolean;
      /** Filled in from the recommended fare: the server works it out again and refuses if it changed. */
      basedOn?: QuotationBasis;
      /** The expiry shown in the email preview: the quotation is valid until exactly then. */
      expiresAt?: string;
    }
  | { type: "resend_quote_email" }
  | { type: "resend_notification"; kind: "acknowledgement" | "expiry" }
  | { type: "retry_calendar" }
  | { type: "owner_decline"; note?: string }
  | { type: "owner_cancel"; note?: string }
  | { type: "owner_resolve_review"; resolution: "accept_payment" | "manual_refund_required"; note: string }
  | { type: "owner_record_manual_refund"; paymentReference: string; note: string }
  | {
      type: "owner_record_manual_payment";
      requestId: string;
      agreedAmountGbp: number;
      amountGbp: number;
      method: "bank_transfer" | "cash";
      receivedDate: string;
      receivedTime: string;
      reference?: string;
      internalNote?: string;
      confirmed: true;
      acknowledgedDuplicates?: string[];
    }
  | { type: "owner_void_manual_payment"; entryId: string; note: string }
  | { type: "retry_booking" }
  | { type: "retry_golf_cancellation" }
  | {
      type: "owner_cancel_golf_booking";
      requestId: string;
      mode: "no_refund" | "external_refund";
      refundAmountGbp?: number;
      refundMethod?: "bank_transfer" | "cash";
      refundedDate?: string;
      refundedTime?: string;
      refundReference?: string;
      note: string;
      moneyReturnedConfirmed: boolean;
      notifyCustomer: boolean;
      confirmed: true;
    };

export type GolfPossibleDuplicate = {
  key: string;
  journeyNumber: number;
  candidate: { source: "job" | "booking"; id: string; customerName: string; date: string; time: string; pickup: string; dropoff: string; label: string };
};

export type GolfManualPaymentCheck = {
  totals: { agreedAmountGbp: number | null; receivedGbp: number; outstandingGbp: number | null; paidInFull: boolean };
  completes: boolean;
  journeys: number;
  duplicates: GolfPossibleDuplicate[];
};

export class BespokeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** Full error body (e.g. the possible duplicate jobs). */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function ownerHeaders(ownerKey: string): HeadersInit {
  return { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() };
}

async function parse<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) {
    throw new BespokeApiError(data.error || `Request failed (${response.status})`, response.status, data.code, data as Record<string, unknown>);
  }
  return data;
}

export async function fetchOwnerBespokeRequests(
  ownerKey: string,
  filters: { category?: BespokeQuoteCategory; status?: BespokeQuoteStatus; cursor?: string } = {},
): Promise<{ items: BespokeQuoteOwnerSummary[]; cursor?: string; publicEnabled: boolean }> {
  const url = new URL(`${WORKER_BASE}/owner/bespoke-quotes`);
  if (filters.category) url.searchParams.set("category", filters.category);
  if (filters.status) url.searchParams.set("status", filters.status);
  if (filters.cursor) url.searchParams.set("cursor", filters.cursor);
  url.searchParams.set("limit", "100");
  return parse(await fetch(url.toString(), { headers: ownerHeaders(ownerKey), cache: "no-store" }));
}

export async function fetchOwnerBespokeRequest(
  ownerKey: string,
  reference: string,
): Promise<{ request: BespokeOwnerView; notifications: BespokeNotification[]; calendar?: BespokeCalendarStatus; eventJobs?: OwnerEventJob[] }> {
  const url = new URL(`${WORKER_BASE}/owner/bespoke-quotes/detail`);
  url.searchParams.set("reference", reference);
  return parse(await fetch(url.toString(), { headers: ownerHeaders(ownerKey), cache: "no-store" }));
}

export async function postOwnerBespokeAction(
  ownerKey: string,
  input: { reference: string; expectedVersion: number; idempotencyKey: string; action: BespokeOwnerActionInput },
): Promise<{
  request: BespokeOwnerView;
  notifications: BespokeNotification[];
  changed: boolean;
  replayed?: boolean;
  customerLink?: string;
  email?: { key: string; status: string };
  calendar?: BespokeCalendarStatus;
  calendarResult?: string;
}> {
  return parse(
    await fetch(`${WORKER_BASE}/owner/bespoke-quotes/action`, {
      method: "POST",
      headers: ownerHeaders(ownerKey),
      body: JSON.stringify(input),
    }),
  );
}

/** What the quotation form used from the recommended fare (Smart Quote). Checked again by the server before sending. */
export type QuotationBasis = {
  revision: string;
  overrides: unknown;
  /** The suggested explanation exactly as suggested, while it is still in the message. */
  explanation?: string;
  explanationAtOwnPrice?: boolean;
};

/** The quotation email as it would be sent now. Read-only: nothing is saved or sent, and its button goes nowhere. */
export async function previewOwnerQuotation(
  ownerKey: string,
  input: { reference: string; amountGbp: number; validityHours: number; customerMessage: string },
): Promise<{ subject: string; html: string; text: string; amountGbp: number; expiresAt: string; customerMessage: string; version: number }> {
  return parse(
    await fetch(`${WORKER_BASE}/owner/bespoke-quotes/quote-preview`, {
      method: "POST",
      headers: ownerHeaders(ownerKey),
      body: JSON.stringify(input),
    }),
  );
}

/** Golf: read-only check before recording a bank transfer / cash payment. */
export async function checkGolfManualPayment(
  ownerKey: string,
  input: { reference: string; expectedVersion: number; amountGbp: number; agreedAmountGbp: number },
): Promise<GolfManualPaymentCheck> {
  return parse(
    await fetch(`${WORKER_BASE}/owner/bespoke-quotes/action`, {
      method: "POST",
      headers: ownerHeaders(ownerKey),
      body: JSON.stringify({
        reference: input.reference,
        expectedVersion: input.expectedVersion,
        idempotencyKey: newIdempotencyKey(),
        action: { type: "check_manual_payment", amountGbp: input.amountGbp, agreedAmountGbp: input.agreedAmountGbp },
      }),
    }),
  );
}

export function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

// ---------------------------------------------------------------------------
// Customer quotation page
// ---------------------------------------------------------------------------

export async function fetchBespokeQuotation(
  token: string,
): Promise<{ quote: BespokeQuotePublicView; paymentAvailable: boolean }> {
  return parse(
    await fetch(`${WORKER_BASE}/bespoke-quotes/view`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      referrerPolicy: "no-referrer",
      cache: "no-store",
    }),
  );
}

export async function declineBespokeQuotation(
  token: string,
): Promise<{ quote: BespokeQuotePublicView; paymentAvailable: boolean }> {
  return parse(
    await fetch(`${WORKER_BASE}/bespoke-quotes/decline`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      referrerPolicy: "no-referrer",
    }),
  );
}

/** "Accept and pay": returns our own Stripe card page URL. The amount is never sent by the browser. */
export async function startBespokeQuotationCheckout(token: string): Promise<{ paymentUrl: string; checkoutId: string }> {
  return parse(
    await fetch(`${WORKER_BASE}/bespoke-quotes/checkout`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      referrerPolicy: "no-referrer",
      cache: "no-store",
    }),
  );
}

/** After returning from payment: confirms with Stripe (server-side) and reports the status. */
export async function fetchBespokePaymentStatus(
  token: string,
  checkoutId: string,
): Promise<{
  quote?: BespokeQuotePublicView;
  status?: string;
  /** Golf only: the Worker's once-only "Golf booking paid" report (Stripe-verified value). */
  conversion?: { transactionId: string; valueGbp: number; currency: "GBP" };
  /** An event priced and booked online: the existing "Paid Booking" conversion (Stripe-verified value). */
  paidBooking?: { transactionId: string; valueGbp: number; currency: "GBP" };
}> {
  return parse(
    await fetch(`${WORKER_BASE}/bespoke-quotes/payment-status`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ token, checkoutId }),
      referrerPolicy: "no-referrer",
      cache: "no-store",
    }),
  );
}
