/** Booking change requests: the customer's calls and the owner's (owner brief, 21 Dec 2026). */
import type { CancellationStanding } from "../../shared/cancellation-deadline";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type {
  BookingChangeConflicts,
  BookingChangeFields,
  BookingChangeJourney,
  BookingChangePricing,
  BookingChangeRequest,
  BookingChangeStatus,
} from "../../shared/booking-change";

const WORKER_BASE = resolveWorkerBaseUrl();

export type ChangeDiff = { field: string; label: string; oldValue: string; newValue: string };

/** What the customer sees about their latest request. */
export type CustomerChangeRequest = {
  id: string;
  version: number;
  status: BookingChangeStatus;
  active: boolean;
  statusLabel: string;
  message: string;
  submittedAt: string;
  expiresLabel?: string;
  requested: ChangeDiff[];
  offer?: {
    changes: ChangeDiff[];
    newFareLabel: string;
    additionalPayment: number;
    additionalPaymentLabel: string;
    refundLabel: string | null;
    /** Deposit bookings: how much the unpaid balance goes down by. */
    balanceReductionLabel?: string | null;
    note: string;
    respondBy: string;
  };
};

export type CustomerChangeKey = { token?: string; paymentReference?: string; customerEmail?: string };

export class ChangeRequestError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly changeRequest?: CustomerChangeRequest | null,
  ) {
    super(message);
  }
}

async function customerCall<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${WORKER_BASE}/paid-bookings/change-request${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  }).catch(() => null);
  const payload = response ? ((await response.json().catch(() => null)) as (T & { error?: string; reason?: string; changeRequest?: CustomerChangeRequest | null }) | null) : null;
  if (!response?.ok || !payload) {
    throw new ChangeRequestError(payload?.error || "We couldn’t reach our booking system. Your booking has not been changed. Please try again.", payload?.reason || "", payload?.changeRequest);
  }
  return payload;
}

type Changed = { changeRequest: CustomerChangeRequest };
export const customerChanges = {
  submit: (key: CustomerChangeKey, changes: BookingChangeFields, acceptsCancellationTerms: boolean) => customerCall<Changed>("", { ...key, changes, acceptsCancellationTerms }),
  withdraw: (key: CustomerChangeKey, id: string) => customerCall<Changed>("/withdraw", { ...key, id }),
  respond: (key: CustomerChangeKey, id: string, version: number, accept: boolean) => customerCall<Changed>("/respond", { ...key, id, version, accept }),
  pay: (key: CustomerChangeKey, id: string) => customerCall<{ paymentUrl: string; amountLabel: string }>("/pay", { ...key, id }),
};

/** The owner's card: the whole request, plus values already worked out for display. */
export type OwnerChangeRequest = BookingChangeRequest & {
  statusLabel: string;
  active: boolean;
  requestedDiffs: ChangeDiff[];
  offerDiffs: ChangeDiff[];
  pickupWhen: string;
  returnWhen: string;
  bookingChangedSince: ChangeDiff[];
  currentJourney: BookingChangeJourney;
  /** Whether the booking is refundable, whatever is agreed here. */
  cancellation?: CancellationStanding | null;
  whatsAppUrl: string | null;
};

export type OwnerFareChoice = { mode: "recalculated" | "keep" | "custom"; amount?: number };
export type OwnerDecision = {
  id: string;
  version: number;
  fare: OwnerFareChoice;
  authoriseRefund: boolean;
  acceptConflict: boolean;
  /** The recalculated fare on screen when the owner decided; the server refuses if it has moved. */
  seenFare: number | null;
  note?: string;
  changes?: BookingChangeFields;
};
export type OwnerChangeReply = {
  ok: boolean;
  request: OwnerChangeRequest;
  error?: string;
  code?: string;
  pricing?: BookingChangePricing;
  conflicts?: BookingChangeConflicts;
  customerEmailSent?: boolean;
};

async function ownerCall<T>(ownerKey: string, path: string, body?: Record<string, unknown>): Promise<T & { error?: string }> {
  const response = await fetch(`${WORKER_BASE}/owner/change-requests${path}`, {
    method: body ? "POST" : "GET",
    headers: { Accept: "application/json", "X-Owner-Key": ownerKey.trim(), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => null)) as (T & { error?: string; request?: unknown }) | null;
  // A refused decision still carries the latest request, so the card can show where things stand.
  if (!payload || (!response.ok && !payload.request)) throw new Error(payload?.error || "Couldn’t load change requests. Check your connection and try again.");
  return payload;
}

export const ownerChanges = {
  list: (ownerKey: string) => ownerCall<{ requests: OwnerChangeRequest[]; waiting: number }>(ownerKey, ""),
  preview: (ownerKey: string, id: string, changes?: BookingChangeFields) =>
    ownerCall<{ pricing: BookingChangePricing; conflicts: BookingChangeConflicts; diffs: ChangeDiff[] }>(ownerKey, "/preview", { id, ...(changes ? { changes } : {}) }),
  approve: (ownerKey: string, decision: OwnerDecision) => ownerCall<OwnerChangeReply>(ownerKey, "/approve", decision),
  propose: (ownerKey: string, decision: OwnerDecision) => ownerCall<OwnerChangeReply>(ownerKey, "/propose", decision),
  reject: (ownerKey: string, id: string, version: number, reason: string) => ownerCall<OwnerChangeReply>(ownerKey, "/reject", { id, version, reason }),
};

export type { BookingChangeFields, BookingChangeJourney };
