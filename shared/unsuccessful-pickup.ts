/**
 * Record Unsuccessful Pickup (owner brief, 15 Dec 2026): shared rules.
 *
 * - An unsuccessful pickup is its own outcome: not Completed (nothing was earned) and not
 *   Cancelled (nobody cancelled). Payment records are untouched by it.
 * - The incident (what happened) and the refund decision (what to do about the money) are separate.
 *   Recording either one never moves money.
 * - Existing booking, payment, amendment, email and GPS records are only ever added to.
 */
import { parseLondonLocalDateTime } from "./uk-time";

export const UNSUCCESSFUL_PICKUP_STATUS = "unsuccessful_pickup" as const;
export const UNSUCCESSFUL_PICKUP_LABEL = "Unsuccessful pickup";

export type PickupLeg = "outbound" | "return";

export const UNSUCCESSFUL_PICKUP_REASONS = [
  "customer_no_show",
  "customer_denies_booking",
  "customer_refused_transport",
  "incorrect_pickup_address",
  "customer_uncontactable",
  "other",
] as const;
export type UnsuccessfulPickupReason = (typeof UNSUCCESSFUL_PICKUP_REASONS)[number];

export const UNSUCCESSFUL_PICKUP_REASON_LABELS: Record<UnsuccessfulPickupReason, string> = {
  customer_no_show: "Customer no-show",
  customer_denies_booking: "Customer denies making booking",
  customer_refused_transport: "Customer refused transport",
  incorrect_pickup_address: "Incorrect pickup address",
  customer_uncontactable: "Customer unavailable or uncontactable",
  other: "Other circumstances",
};

/** Reasons that rest on trying to reach the customer, so at least one attempt must be recorded. */
const REASONS_NEEDING_CONTACT: readonly UnsuccessfulPickupReason[] = ["customer_no_show", "customer_uncontactable"];

export const CONTACT_METHODS = ["call", "whatsapp", "text", "email", "in_person"] as const;
export type ContactMethod = (typeof CONTACT_METHODS)[number];
export const CONTACT_METHOD_LABELS: Record<ContactMethod, string> = {
  call: "Phone call",
  whatsapp: "WhatsApp",
  text: "Text message",
  email: "Email",
  in_person: "At the door / in person",
};
export const CONTACT_OUTCOMES = ["no_answer", "voicemail", "sent_no_reply", "replied", "spoke", "not_delivered"] as const;
export type ContactOutcome = (typeof CONTACT_OUTCOMES)[number];
export const CONTACT_OUTCOME_LABELS: Record<ContactOutcome, string> = {
  no_answer: "No answer",
  voicemail: "Left a voicemail",
  sent_no_reply: "Sent, no reply",
  replied: "Customer replied",
  spoke: "Spoke to someone",
  not_delivered: "Didn't go through",
};
export type ContactAttempt = { method: ContactMethod; at: string; outcome: ContactOutcome };

export const REFUND_DECISIONS = ["pending", "no_refund", "partial", "full"] as const;
export type RefundDecision = (typeof REFUND_DECISIONS)[number];
export const REFUND_DECISION_LABELS: Record<RefundDecision, string> = {
  pending: "Refund decision pending",
  no_refund: "No refund",
  partial: "Partial refund",
  full: "Full refund",
};

/** Small marker added to the booking and the journey job. The full record lives in the database. */
export type UnsuccessfulPickupMarker = {
  incidentId: string;
  reference: string;
  leg: PickupLeg;
  reason: UnsuccessfulPickupReason;
  closedAt: string;
};

/** Left on the booking when a closed incident is corrected, so an older copy can't bring it back. */
export type CorrectedPickupMarker = { incidentId: string; reference: string; leg: PickupLeg; closedAt: string; correctedAt: string };

type MarkedBooking = {
  returnJourney?: boolean;
  unsuccessfulPickups?: UnsuccessfulPickupMarker[];
  correctedPickups?: CorrectedPickupMarker[];
  cancelledLegs?: Array<PickupLeg>;
};

export function legWasUnsuccessful(record: { unsuccessfulPickups?: UnsuccessfulPickupMarker[] } | null | undefined, leg: PickupLeg): boolean {
  return (record?.unsuccessfulPickups ?? []).some((m) => m.leg === leg);
}

/**
 * True when nothing on the booking is left to do: every journey was unsuccessful, or the others
 * were cancelled on their own. A return booking with one journey still to go is not closed.
 */
export function bookingClosedAsUnsuccessful(record: MarkedBooking | null | undefined): boolean {
  if (!record?.unsuccessfulPickups?.length) return false;
  const legs: PickupLeg[] = record.returnJourney ? ["outbound", "return"] : ["outbound"];
  return legs.every((leg) => legWasUnsuccessful(record, leg) || (record.cancelledLegs ?? []).includes(leg));
}

/**
 * Applied on every refund-engine save: the engine only knows confirmed / cancelled, so without
 * this a refund would turn the booking back into "confirmed". Also used when an incident is corrected.
 */
export function keepUnsuccessfulPickup<T extends MarkedBooking & { operationalStatus?: string }>(next: T, stored: T | null): T {
  const union = <M extends { incidentId: string }>(a: M[] = [], b: M[] = []) => [...a, ...b.filter((m) => !a.some((x) => x.incidentId === m.incidentId))];
  const corrected = union(next.correctedPickups, stored?.correctedPickups);
  // A correction always wins: a save that started before it must not mark the journey again.
  const markers = union(next.unsuccessfulPickups, stored?.unsuccessfulPickups).filter((m) => !corrected.some((c) => c.incidentId === m.incidentId));
  if (!markers.length && !corrected.length) return next;
  const merged = { ...next, unsuccessfulPickups: markers.length ? markers : undefined, ...(corrected.length ? { correctedPickups: corrected } : {}) };
  if (bookingClosedAsUnsuccessful(merged)) return { ...merged, operationalStatus: UNSUCCESSFUL_PICKUP_STATUS };
  return merged.operationalStatus === UNSUCCESSFUL_PICKUP_STATUS ? { ...merged, operationalStatus: "confirmed" } : merged;
}

// ---------------------------------------------------------------- what was reported

export type UnsuccessfulPickupReport = {
  reason: UnsuccessfulPickupReason;
  /** When the driver says they arrived (ISO). */
  arrivedAt: string;
  /** When waiting stopped / the pickup was given up (ISO): the incident date and time. */
  incidentAt: string;
  contactAttempts: ContactAttempt[];
  customerResponse: string;
  /** What happened. Goes into the evidence report. */
  statement: string;
  /** Never leaves the dashboard: not in the report, not in any email. */
  privateNotes: string;
  location: { lat: number; lng: number; accuracyMetres: number | null } | null;
};

/** Kept for payment disputes, accounts and legal claims (matches the published privacy notice). */
export const INCIDENT_RETENTION_YEARS = 6;
export const CORRECTION_REASON_MIN = 10;
export const STATEMENT_MIN = 20;
export const STATEMENT_MAX = 3000;
/** An incident can be recorded from shortly before the pickup time (the driver may be early). */
export const EARLIEST_BEFORE_PICKUP_MS = 2 * 60 * 60 * 1000;
/** Far enough back for a late write-up, short enough to catch a wrong date. */
const LATEST_ARRIVAL_BEFORE_PICKUP_MS = 6 * 60 * 60 * 1000;

function clean(value: unknown, max: number): string {
  // eslint-disable-next-line no-control-regex
  return String(value ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);
}

/** "2026-12-15T08:05" (UK clock, as typed) → ISO. */
export function ukLocalToIso(value: unknown): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  return parseLondonLocalDateTime(m[1], m[2])?.toISOString() ?? null;
}

/** Between the clock minutes shown to people, so 08:56 to 09:40 is always 44. */
export function waitingMinutes(arrivedAt: string, incidentAt: string): number {
  const minute = (iso: string) => Math.floor(Date.parse(iso) / 60000);
  return Math.max(0, minute(incidentAt) - minute(arrivedAt));
}

export function validateReport(
  body: Record<string, unknown>,
  facts: { scheduledPickupAt: string; now: Date },
): { ok: true; report: UnsuccessfulPickupReport } | { ok: false; error: string; field: string } {
  const bad = (field: string, error: string) => ({ ok: false as const, field, error });
  const reason = String(body.reason ?? "") as UnsuccessfulPickupReason;
  if (!UNSUCCESSFUL_PICKUP_REASONS.includes(reason)) return bad("reason", "Choose what happened.");
  const pickupMs = Date.parse(facts.scheduledPickupAt);
  if (!Number.isFinite(pickupMs)) return bad("reason", "This journey has no pickup time recorded.");
  if (facts.now.getTime() < pickupMs - EARLIEST_BEFORE_PICKUP_MS) {
    return bad("incidentAt", "It's too early to record an unsuccessful pickup for this journey.");
  }
  const arrivedAt = ukLocalToIso(body.arrivedAt);
  if (!arrivedAt) return bad("arrivedAt", "Enter the time the driver arrived.");
  const incidentAt = ukLocalToIso(body.incidentAt);
  if (!incidentAt) return bad("incidentAt", "Enter the time the pickup was given up.");
  const slack = 2 * 60 * 1000;
  if (Date.parse(incidentAt) > facts.now.getTime() + slack) return bad("incidentAt", "That time hasn't happened yet.");
  if (Date.parse(incidentAt) < Date.parse(arrivedAt)) return bad("incidentAt", "The pickup can't be given up before the driver arrived.");
  if (Date.parse(arrivedAt) < pickupMs - LATEST_ARRIVAL_BEFORE_PICKUP_MS) return bad("arrivedAt", "That arrival is hours before the pickup. Check the date and time.");
  if (Date.parse(incidentAt) - Date.parse(arrivedAt) > 12 * 60 * 60 * 1000) return bad("incidentAt", "That's more than 12 hours of waiting. Check the date and time.");

  const rawAttempts = Array.isArray(body.contactAttempts) ? body.contactAttempts.slice(0, 20) : [];
  const contactAttempts: ContactAttempt[] = [];
  for (const raw of rawAttempts as Array<Record<string, unknown>>) {
    const method = String(raw?.method ?? "") as ContactMethod;
    const outcome = String(raw?.outcome ?? "") as ContactOutcome;
    const at = ukLocalToIso(raw?.at);
    if (!CONTACT_METHODS.includes(method) || !CONTACT_OUTCOMES.includes(outcome) || !at) {
      return bad("contactAttempts", "Each contact attempt needs how, when and the result.");
    }
    if (Date.parse(at) > facts.now.getTime() + slack) return bad("contactAttempts", "A contact attempt is in the future. Check its time.");
    contactAttempts.push({ method, at, outcome });
  }
  contactAttempts.sort((a, b) => a.at.localeCompare(b.at));
  if (!contactAttempts.length && REASONS_NEEDING_CONTACT.includes(reason)) {
    return bad("contactAttempts", "Add at least one attempt to contact the customer.");
  }
  if (!contactAttempts.length && body.noContactAttempts !== true) {
    return bad("contactAttempts", "Add a contact attempt, or tick that none were made.");
  }
  const customerResponse = clean(body.customerResponse, 1000);
  if (customerResponse.length < 3) return bad("customerResponse", "Say how the customer responded, or choose No response.");
  const statement = clean(body.statement, STATEMENT_MAX);
  if (statement.length < STATEMENT_MIN) return bad("statement", "Explain what happened in a sentence or two.");

  const loc = (body.location ?? null) as { lat?: unknown; lng?: unknown; accuracy?: unknown } | null;
  const lat = typeof loc?.lat === "number" ? loc.lat : Number.NaN;
  const lng = typeof loc?.lng === "number" ? loc.lng : Number.NaN;
  const located = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  const accuracy = typeof loc?.accuracy === "number" && loc.accuracy >= 0 ? Math.min(Math.round(loc.accuracy), 100_000) : null;
  return {
    ok: true,
    report: {
      reason, arrivedAt, incidentAt, contactAttempts, customerResponse, statement,
      privateNotes: clean(body.privateNotes, 2000),
      location: located ? { lat, lng, accuracyMetres: accuracy } : null,
    },
  };
}

/**
 * The published Terms treat a pickup as a no-show only after the complimentary waiting period:
 * 60 minutes for airport pickups (from landing), 10 minutes elsewhere.
 */
export function complimentaryWaitingMinutes(isAirportPickup: boolean): number {
  return isAirportPickup ? 60 : 10;
}

/** Points for the owner to check. They never block anything and never appear in the report. */
export function ownerWarnings(input: {
  reason: UnsuccessfulPickupReason;
  isAirportPickup: boolean;
  scheduledPickupAt: string;
  reportedArrivalAt: string;
  systemArrivalAt: string;
  incidentAt: string;
  contactAttempts: ContactAttempt[];
}): string[] {
  const out: string[] = [];
  const allowed = complimentaryWaitingMinutes(input.isAirportPickup);
  const from = Math.max(Date.parse(input.scheduledPickupAt), Date.parse(input.reportedArrivalAt));
  const waited = Math.floor((Date.parse(input.incidentAt) - from) / 60000);
  if (["customer_no_show", "customer_uncontactable"].includes(input.reason) && waited < allowed) {
    out.push(
      `Waiting stopped ${Math.max(0, waited)} minutes after the pickup time. Your Terms allow ${allowed} minutes${input.isAirportPickup ? " from landing for airport pickups" : " for this pickup"} before a no-show.`,
    );
  }
  const lateBy = Math.floor((Date.parse(input.systemArrivalAt || input.reportedArrivalAt) - Date.parse(input.scheduledPickupAt)) / 60000);
  if (!input.isAirportPickup && lateBy >= 5) {
    out.push(`${input.systemArrivalAt ? "Arrived was tapped" : "The driver arrived"} ${lateBy} minutes after the pickup time. If the driver was there sooner, say so in a private note. If not, it may matter to what the customer is owed.`);
  }
  if (!input.systemArrivalAt) out.push("Nobody tapped Arrived for this job, so the arrival time rests on the report alone.");
  else if (Math.abs(Date.parse(input.systemArrivalAt) - Date.parse(input.reportedArrivalAt)) > 10 * 60000) {
    out.push("The arrival time reported is more than 10 minutes away from when Arrived was tapped.");
  }
  if (input.reason === "customer_denies_booking") {
    out.push("A denied booking isn't a no-show, and it doesn't settle whether a refund is due. Check who made the booking and how it was paid before you decide.");
  }
  if (!input.contactAttempts.length) out.push("No attempt to contact the customer was recorded.");
  return out;
}

export function incidentReference(id: string): string {
  return `UP-${id.replace(/[^a-z0-9]/gi, "").slice(-6).toUpperCase()}`;
}
