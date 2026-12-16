/** Unsuccessful pickups — browser client (owner dashboard + driver portal). */
import { DRIVER_ACCOUNT_SESSION_HEADER, DriverAccountsError, request } from "@/lib/driver-accounts-api";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type { ContactMethod, ContactOutcome, PickupLeg, RefundDecision, UnsuccessfulPickupReason } from "../../shared/unsuccessful-pickup";
import type { IncidentReport } from "../../shared/unsuccessful-pickup-report";

export type IncidentSummary = {
  id: string; reference: string; bookingReference: string; paymentReference: string; leg: PickupLeg; customerName: string; pickup: string; dropoff: string;
  reason: UnsuccessfulPickupReason; reasonLabel: string; reportedBy: "owner" | "driver"; reporterName: string; driverName: string; scheduledPickupAt: string; createdAt: string;
  state: "awaiting_review" | "closed" | "dismissed" | "corrected"; correctedAt: string | null; decision: RefundDecision; refundState: "none" | "processing" | "pending" | "unconfirmed" | "successful" | "failed" | "paid_another_way"; needsFinishing: boolean;
};
export type IncidentDetail = IncidentSummary & {
  privateNotes: string;
  closing: Partial<Record<"journey" | "booking" | "driverJob" | "calendar", { ok: boolean; note?: string }>>;
  correction: { at: string; reason: string; decision: RefundDecision; refunded_pence: number; customer_message: string } | null;
  reviewedAt: string | null;
  evidenceIntact: boolean;
  warnings: string[];
  money: { paid: number; refunded: number; remaining: number; refundableHere: number; separatePayments: number; incidentRefunded: number; /** Accepted by Stripe, not yet successful. Included in refunded. */ pending: number; /** Paid outside Stripe after a refund failed. Included in refunded. */ paidAnotherWay: number } | null;
  failedRefundsOwed: Array<{ refundId: string; failedGbp: number; owedGbp: number; at: string }>;
  /** Stripe has refused to refund this card again after a failure. */
  refundNeedsAnotherWay: boolean;
  refunds: Array<{ amount: number; status: "pending" | "succeeded" | "failed" | "unknown" | "paid_another_way"; at: string; reason: string; current: boolean }>;
  otherJourneyOpen: boolean;
  decisionSeq: number;
  decisionAmount: number | null;
  decisionAt: string | null;
  report: IncidentReport;
  notice: {
    sendingOn: boolean;
    preview: { to: string; subject: string; text: string; hash: string; includesPayment: boolean; paymentLineAvailable: boolean } | null;
    last: { status: "sending" | "sent" | "queued" | "failed"; to: string; at: string; error: string } | null;
  };
  history: Array<{ at: string; actor: "owner" | "driver" | "system"; kind: string; detail: Record<string, unknown> }>;
};
export type IncidentPrefill = { scheduledPickupAt: string; systemArrivalAt: string; driverName: string; blocked: string | null; existing: { id: string; reference: string; state: string } | null };

export type IncidentFormBody = {
  reason: UnsuccessfulPickupReason; arrivedAt: string; incidentAt: string; contactAttempts: Array<{ method: ContactMethod; at: string; outcome: ContactOutcome }>; noContactAttempts: boolean;
  customerResponse: string; statement: string; privateNotes?: string; driverName?: string; reporterName?: string; idempotencyKey: string; location: { lat: number; lng: number; accuracy: number } | null;
};

// Full addresses on purpose. The publishing step (scripts/fix-github-pages-paths.mjs) rewrites
// an address held in a constant as if it were a page link, which would break these requests on the live site only.
const owner = (key: string) => ({ "X-Owner-Key": key.trim() });
type WithIncident = { incident: IncidentDetail };

export const ownerIncidents = {
  list: (key: string) => request<{ awaitingReview: number; incidents: IncidentSummary[] }>("/owner/unsuccessful-pickups", { headers: owner(key) }),
  prefill: (key: string, paymentReference: string, leg: PickupLeg) =>
    request<IncidentPrefill>(`/owner/unsuccessful-pickups/prefill?paymentReference=${encodeURIComponent(paymentReference)}&leg=${leg}`, { headers: owner(key) }),
  detail: (key: string, id: string, includePayment = false) => request<WithIncident>(`/owner/unsuccessful-pickups/detail?id=${encodeURIComponent(id)}${includePayment ? "&payment=1" : ""}`, { headers: owner(key) }),
  record: (key: string, paymentReference: string, leg: PickupLeg, body: IncidentFormBody) => request<WithIncident>("/owner/unsuccessful-pickups", { headers: owner(key), body: { ...body, paymentReference, leg } }),
  close: (key: string, id: string, note: string) => request<WithIncident>("/owner/unsuccessful-pickups/close", { headers: owner(key), body: { id, note } }),
  dismiss: (key: string, id: string, note: string) => request<WithIncident>("/owner/unsuccessful-pickups/dismiss", { headers: owner(key), body: { id, note } }),
  /** Puts the journey back after an incident was closed by mistake. Called again, it only finishes failed steps. */
  correct: (key: string, id: string, reason: string, confirmOwnerKey: string, acknowledgeSent: boolean) =>
    request<WithIncident>("/owner/unsuccessful-pickups/correct", { headers: owner(key), body: { id, reason, confirmOwnerKey, acknowledgeSent } }),
  note: (key: string, id: string, note: string) => request<WithIncident>("/owner/unsuccessful-pickups/note", { headers: owner(key), body: { id, note } }),
  decide: (key: string, id: string, decision: RefundDecision, amount: number | null, note: string) => request<WithIncident>("/owner/unsuccessful-pickups/decision", { headers: owner(key), body: { id, decision, amount, note } }),
  refund: (key: string, id: string, decisionSeq: number, confirmOwnerKey: string) =>
    request<WithIncident & { refund: { alreadyRefunded: boolean; amount?: number } }>("/owner/unsuccessful-pickups/refund", { headers: owner(key), body: { id, decisionSeq, confirm: true, confirmOwnerKey } }),
  /** Asks Stripe for the refund's current status. Never sends anything. */
  refundStatus: (key: string, id: string) => request<WithIncident>("/owner/unsuccessful-pickups/refund-status", { headers: owner(key), body: { id } }),
  notify: (key: string, id: string, previewHash: string, includePayment: boolean) => request<WithIncident>("/owner/unsuccessful-pickups/notice", { headers: owner(key), body: { id, approved: true, previewHash, includePayment } }),
  /** The PDF, fetched with the key in a header (never in the web address). */
  report: async (key: string, id: string, reference: string): Promise<File> => {
    const response = await fetch(`${resolveWorkerBaseUrl()}/owner/unsuccessful-pickups/report.pdf?id=${encodeURIComponent(id)}`, { headers: owner(key), cache: "no-store" });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new DriverAccountsError(payload.error || "The report could not be made.", response.status);
    }
    return new File([await response.blob()], `incident-${reference}.pdf`, { type: "application/pdf" });
  },
};

export const driverIncidents = {
  report: (session: string, jobId: string, body: IncidentFormBody) =>
    request<{ reference: string; alreadyRecorded: boolean }>("/driver-portal/unsuccessful-pickups", { headers: { [DRIVER_ACCOUNT_SESSION_HEADER]: session }, body: { ...body, jobId } }),
};

/** "2026-12-15T08:05" on the UK clock, whatever the phone's own time zone is. */
export function ukLocalInput(value: string | Date): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}
