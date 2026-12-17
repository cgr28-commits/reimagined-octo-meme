/**
 * Incident evidence report. Each section says what it rests on, so a reader (for example a card
 * issuer reviewing a dispute) can tell system records from what the driver says happened.
 * Private notes and the owner's warnings are not inputs: they cannot appear here.
 */
import { PAID_ANOTHER_WAY_LABELS, paidAnotherWayTotal } from "./paid-another-way";
import type { EmailSummary } from "./email-ledger";
import { EMAIL_STATUS_LABELS } from "./email-ledger";
import { grossAmountCollectedOf, netAmountRetainedOf, type PaidBookingRecord } from "./paid-booking-record";
import { amountActuallyRefundedOf } from "./paid-booking-record";
import { SimplePdf } from "./simple-pdf";
import { haversineMeters, type DriverLocationPoint, type TrackingJobRecord } from "./tracking";
import { formatUkDateTime, formatUkInstant } from "./uk-time";
import {
  CONTACT_METHOD_LABELS,
  CONTACT_OUTCOME_LABELS,
  REFUND_DECISION_LABELS,
  UNSUCCESSFUL_PICKUP_REASON_LABELS,
  type ContactAttempt,
  type PickupLeg,
  type RefundDecision,
  type UnsuccessfulPickupReason,
} from "./unsuccessful-pickup";

/** What the payment processor returned when asked. Absent fields were not returned. */
export type ProcessorFacts = {
  checkedAt: string;
  provider: "Stripe";
  paymentId: string;
  mode: "live" | "test" | "unknown";
  status: string;
  amountGbp: number;
  capturedGbp: number;
  refundedGbp: number;
  paidAt: string;
  /** How it was paid, for example "Card" or "Revolut Pay". */
  method?: string;
  card?: string;
  wallet?: string;
  threeDSecure?: string;
  cvcCheck?: string;
  postcodeCheck?: string;
  riskLevel?: string;
  disputed?: boolean;
};

/**
 * Pounds recorded as refunded that the payment processor does not show. 0 when they agree, or when they
 * can't be compared: extra payments on the booking are separate transactions with their own refunds.
 */
export function refundShortfall(booking: PaidBookingRecord, processor: ProcessorFacts | null): number {
  if (!processor || booking.additionalPayments?.length) return 0;
  const short = Math.round((amountActuallyRefundedOf(booking) - paidAnotherWayTotal(booking) - processor.refundedGbp) * 100) / 100;
  return short > 0.005 ? short : 0;
}

export type PortalJobFacts = {
  id: string;
  status: string;
  on_the_way_at: string | null;
  arrived_at: string | null;
  completed_at: string | null;
  arrived_lat: number | null;
  arrived_lng: number | null;
  arrived_accuracy_m: number | null;
};

export type EmailEvidence = { available: boolean; complete: boolean; rows: EmailSummary[] };

export type IncidentForReport = {
  reference: string;
  leg: PickupLeg;
  reason: UnsuccessfulPickupReason;
  reportedBy: "owner" | "driver";
  reporterName: string;
  driverName: string;
  scheduledPickupAt: string;
  reportedArrivalAt: string;
  systemArrivalAt: string;
  incidentAt: string;
  waitingMinutes: number;
  contactAttempts: ContactAttempt[];
  customerResponse: string;
  statement: string;
  device: { lat: number; lng: number; accuracyMetres: number | null } | null;
  evidenceSha256: string;
  createdAt: string;
  state: "awaiting_review" | "closed" | "dismissed" | "corrected";
  reviewedAt: string;
  correctedAt: string;
  decision: RefundDecision;
  decisionAmountGbp: number | null;
  decisionAt: string;
  /** Accepted by the processor but not confirmed as successful, across this payment. */
  refundPendingGbp: number;
  failedRefunds: Array<{ amountGbp: number; at: string; reason: string }>;
};

export type ReportBasis = "verified" | "reported" | "decision" | "limits";
export type ReportRow = { label: string; value: string; source?: string };
export type ReportSection = { title: string; basis: ReportBasis; intro?: string; rows: ReportRow[] };
export type IncidentReport = { title: string; reference: string; generatedAt: string; summary: string; sections: ReportSection[]; evidenceSha256: string };

export const REPORT_BASIS_LABELS: Record<ReportBasis, string> = {
  verified: "VERIFIED RECORD",
  reported: "REPORTED, NOT VERIFIED",
  decision: "BUSINESS DECISION",
  limits: "LIMITS OF THIS REPORT",
};

const when = (iso?: string | null) => (iso ? formatUkInstant(iso, { includeYear: true, withZoneLabel: false }) : "");
const money = (n: number) => `£${n.toFixed(2)}`;
const minutes = (n: number) => `${n} minute${n === 1 ? "" : "s"}`;

function metres(a: { lat: number; lng: number }, lat?: number | null, lng?: number | null): number | null {
  return typeof lat === "number" && typeof lng === "number" ? Math.round(haversineMeters(a.lat, a.lng, lat, lng)) : null;
}

const CHANGE_LABELS: Record<string, string> = {
  tripDate: "Pickup date", tripTime: "Pickup time", returnDate: "Return date", returnTime: "Return time", pickupLabel: "Pickup", dropoffLabel: "Drop-off", passengers: "Passengers", suitcases: "Suitcases",
  childSeats: "Child seats", vehicle: "Vehicle", flightNumber: "Flight", returnFlightNumber: "Return flight", customerName: "Name", customerEmail: "Email", mobileNumber: "Mobile",
};

/** A date or time change is stored in two lists at once, so it is matched up and counted once. */
export function bookingChanges(b: Pick<PaidBookingRecord, "amendmentHistory" | "dateTimeAmendmentHistory">): Array<{ at: string; by: string; lines: string[] }> {
  const shown = (v: unknown) => (v === undefined || v === null || v === "" ? "not given" : String(v));
  const full = (b.amendmentHistory ?? []).map((a) => ({
    at: a.changedAt,
    by: a.changedBy,
    lines: Object.entries(CHANGE_LABELS)
      .filter(([k]) => (k in (a.before ?? {}) || k in (a.after ?? {})) && shown(a.before?.[k]) !== shown(a.after?.[k]))
      .map(([k, label]) => `${label}: ${shown(a.before?.[k])} to ${shown(a.after?.[k])}`),
  }));
  const close = (x: string, y: string) => Math.abs(Date.parse(x) - Date.parse(y)) < 5000;
  const dateOnly = (b.dateTimeAmendmentHistory ?? [])
    .filter((d) => !full.some((f) => close(f.at, d.changedAt)))
    .map((d) => ({ at: d.changedAt, by: d.changedBy, lines: [`Pickup: ${d.previousTripDate} ${d.previousTripTime} to ${d.newTripDate} ${d.newTripTime}`] }));
  return [...full, ...dateOnly].sort((x, y) => x.at.localeCompare(y.at));
}

export function buildIncidentReport(input: {
  incident: IncidentForReport;
  /** The booking, journey, GPS, emails and portal job exactly as copied when the incident was recorded. */
  booking: PaidBookingRecord;
  journey: TrackingJobRecord | null;
  gps: DriverLocationPoint[];
  emails: EmailEvidence | null;
  portalJob: PortalJobFacts | null;
  /** Newest processor answer available, and the booking's money today. */
  processor: ProcessorFacts | null;
  currentBooking: PaidBookingRecord | null;
  generatedAt: string;
}): IncidentReport {
  const { incident: i, booking: b, journey: j, gps, emails, portalJob, processor } = input;
  const isReturn = i.leg === "return";
  const from = isReturn ? b.dropoffLabel : b.pickupLabel;
  const to = isReturn ? b.pickupLabel : b.dropoffLabel;
  const pickupPoint = isReturn ? { lat: b.dropoffLat, lng: b.dropoffLng } : { lat: b.pickupLat, lng: b.pickupLng };
  const reporter = i.reportedBy === "driver" ? "the driver" : "the business owner";
  const money_ = input.currentBooking ?? b;
  const missing: string[] = [];

  const booking: ReportRow[] = [
    { label: "Booking reference", value: b.customerReference || b.paymentReference },
    { label: "Booked by", value: [b.customerName, b.customerEmail, b.mobileNumber].filter(Boolean).join("\n"), source: "Details entered when the booking was made" },
    { label: "Booking made", value: when(b.createdAt) },
    { label: "Journey", value: `${from} → ${to}${b.returnJourney ? `\n(${isReturn ? "return" : "outbound"} journey of a return booking)` : ""}` },
    { label: "Scheduled pickup", value: when(i.scheduledPickupAt) },
  ];
  if (b.termsAcceptedAt) {
    booking.push({ label: "Terms accepted", value: `${when(b.termsAcceptedAt)}${b.termsVersion ? ` (Terms version: ${b.termsVersion})` : ""}`, source: "Recorded at checkout" });
  } else missing.push("No record of when the Terms were accepted is stored on this booking.");
  const changes = bookingChanges(b);
  booking.push({ label: "Changes to the booking", value: changes.length ? `${changes.length} recorded before this incident` : "None recorded" });
  for (const c of changes) booking.push({ label: `Changed ${when(c.at)}`, value: c.lines.join("\n") || "Details confirmed with no change to the journey", source: `Recorded as made by ${c.by === "Customer" ? "the customer, online" : c.by === "Owner" ? "the business" : "the system"}` });

  const payment: ReportRow[] = [
    { label: "Paid by customer", value: money(grossAmountCollectedOf(money_)), source: "Booking payment record" },
  ];
  if (processor) {
    payment.push({ label: `${processor.provider} payment`, value: `${processor.paymentId}\nStatus: ${processor.status} · ${money(processor.capturedGbp)} collected${processor.mode === "test" ? " · TEST MODE" : ""}`, source: `${processor.provider} record read ${when(processor.checkedAt)}` });
    if (processor.method && processor.method !== "Card") payment.push({ label: "Paid with", value: processor.method, source: `Returned by ${processor.provider}` });
    if (processor.card) payment.push({ label: "Card used", value: [processor.card, processor.wallet].filter(Boolean).join(" · ") });
    const checks = [
      processor.threeDSecure && `3D Secure: ${processor.threeDSecure}`,
      processor.cvcCheck && `Security code check: ${processor.cvcCheck}`,
      processor.postcodeCheck && `Postcode check: ${processor.postcodeCheck}`,
      processor.riskLevel && `Risk level: ${processor.riskLevel}`,
    ].filter(Boolean) as string[];
    if (checks.length) payment.push({ label: "Card checks", value: checks.join("\n"), source: `Results returned by ${processor.provider}` });
    if (!processor.threeDSecure && !processor.cvcCheck && !processor.postcodeCheck) missing.push(`${processor.provider} returned no card checks (3D Secure, security code or postcode) for this payment.`);
    if (processor.disputed) payment.push({ label: "Dispute", value: "This payment is marked as disputed" });
  } else missing.push("The payment processor could not be asked about this payment when the report was made.");
  const refunded = Math.round(Math.max(0, amountActuallyRefundedOf(money_) - paidAnotherWayTotal(money_) - i.refundPendingGbp) * 100) / 100;
  payment.push({ label: "Refunded so far", value: refunded > 0 ? money(refunded) : "Nothing refunded" });
  if (i.refundPendingGbp > 0) payment.push({ label: "Refund in progress", value: `${money(i.refundPendingGbp)} sent, not yet confirmed as successful` });
  for (const f of i.failedRefunds) payment.push({ label: "Failed refund", value: `${money(f.amountGbp)}, sent ${when(f.at)}, did not reach the customer${f.reason ? ` (${f.reason})` : ""}` });
  // Wallet refunds (Revolut Pay) start as pending in Stripe and can still fail, which lowers Stripe's total again.
  const short = refundShortfall(money_, processor);
  if (short) payment.push({ label: "Refund not confirmed", value: `${processor!.provider} shows ${money(processor!.refundedGbp)} refunded`, source: `${processor!.provider} record read ${when(processor!.checkedAt)}` });
  payment.push({ label: "Retained", value: money(netAmountRetainedOf(money_)) });

  const emailRows: ReportRow[] = (emails?.rows ?? [])
    .filter((e) => !e.isTest)
    .sort((x, y) => x.createdAt.localeCompare(y.createdAt))
    .map((e) => ({ label: when(e.createdAt), value: `${e.subject}\nTo ${e.to} · ${EMAIL_STATUS_LABELS[e.status]}`, source: `Last status ${when(e.updatedAt)}` }));
  if (!emails?.available) missing.push("Email delivery records were not available when the incident was recorded.");
  else if (!emails.complete) missing.push("There were too many emails to search in one go, so the email list may be incomplete.");
  else if (!emailRows.length) missing.push("No emails for this booking were found in the delivery records (they go back 90 days).");

  const journey: ReportRow[] = [];
  const step = (label: string, iso: string | null | undefined, source: string) => iso && journey.push({ label, value: when(iso), source });
  step("Driver set off", j?.trackingStartedAt ?? portalJob?.on_the_way_at, "Saved by the system when the button was tapped");
  if (i.systemArrivalAt) step("Driver marked as arrived", i.systemArrivalAt, "Saved by the system when the button was tapped");
  else missing.push("Nobody tapped Arrived for this job, so there is no system record of the arrival time.");
  if (j?.arrivalNotificationSentAt) journey.push({ label: "Arrival message", value: `Sent to the customer ${when(j.arrivalNotificationSentAt)}${j.arrivalNotificationProvider ? ` by ${j.arrivalNotificationProvider}` : ""}` });
  if (portalJob?.arrived_lat != null && portalJob.arrived_lng != null) {
    const far = metres({ lat: portalJob.arrived_lat, lng: portalJob.arrived_lng }, pickupPoint.lat, pickupPoint.lng);
    journey.push({
      label: "Phone location at arrival",
      value: `${portalJob.arrived_lat.toFixed(5)}, ${portalJob.arrived_lng.toFixed(5)}${far != null ? `\nAbout ${far} metres from the booked pickup point` : ""}`,
      source: `Recorded by the driver's phone${portalJob.arrived_accuracy_m != null ? `, accurate to about ${Math.round(portalJob.arrived_accuracy_m)} metres` : ""}`,
    });
  }
  if (i.device) {
    const far = metres(i.device, pickupPoint.lat, pickupPoint.lng);
    journey.push({
      label: "Phone location when the incident was sent",
      value: `${i.device.lat.toFixed(5)}, ${i.device.lng.toFixed(5)}${far != null ? `\nAbout ${far} metres from the booked pickup point` : ""}`,
      source: `Recorded by the phone at ${when(i.createdAt)}${i.device.accuracyMetres != null ? `, accurate to about ${i.device.accuracyMetres} metres` : ""}. The incident may have been written up after leaving.`,
    });
  }
  if (gps.length) {
    journey.push({ label: "GPS trail", value: `${gps.length} points from ${when(gps[0].recordedAt)} to ${when(gps[gps.length - 1].recordedAt)}`, source: "Recorded by the driver's phone; the part around the pickup is kept with the incident" });
  }
  if (!gps.length && !i.device && portalJob?.arrived_lat == null) missing.push("No phone location was recorded for this pickup.");
  const completedAt = j?.journeyCompletedAt || portalJob?.completed_at;
  if (completedAt) journey.push({ label: "Marked complete", value: when(completedAt), source: "Saved by the system. This conflicts with an unsuccessful pickup." });
  journey.push({ label: "Incident recorded", value: when(i.createdAt), source: "Server time" });

  const reported: ReportRow[] = [
    { label: "Reason", value: UNSUCCESSFUL_PICKUP_REASON_LABELS[i.reason] },
    { label: "Driver", value: i.driverName },
    { label: "Reported by", value: i.reporterName === "Owner" ? "The business owner" : `${i.reporterName} (${i.reportedBy === "driver" ? "driver" : "owner"})` },
    { label: "Arrived", value: when(i.reportedArrivalAt) },
    { label: "Pickup given up", value: when(i.incidentAt) },
    { label: "Waited", value: minutes(i.waitingMinutes), source: i.systemArrivalAt ? "From the system arrival time to the reported end" : "Worked out from the two reported times" },
    {
      label: "Attempts to contact the customer",
      value: i.contactAttempts.length
        ? i.contactAttempts.map((a) => `${when(a.at)} · ${CONTACT_METHOD_LABELS[a.method]} · ${CONTACT_OUTCOME_LABELS[a.outcome]}`).join("\n")
        : "None reported",
    },
    { label: "Customer's response", value: i.customerResponse },
    { label: "What happened", value: i.statement },
  ];

  const decision: ReportRow[] = [
    { label: "Incident", value: i.state === "closed" ? `Confirmed by the owner ${when(i.reviewedAt)}` : i.state === "corrected" ? `Closed ${when(i.reviewedAt)}, then withdrawn by the owner ${when(i.correctedAt)} as recorded by mistake. This report is kept for the record and should not be relied on as an unsuccessful pickup.` : i.state === "dismissed" ? `Not upheld by the owner ${when(i.reviewedAt)}` : "Waiting for the owner's review" },
    { label: "Refund decision", value: `${REFUND_DECISION_LABELS[i.decision]}${i.decision === "partial" && i.decisionAmountGbp != null ? ` (${money(i.decisionAmountGbp)})` : ""}${i.decisionAt ? `, recorded ${when(i.decisionAt)}` : ""}` },
    ...(money_.refundsPaidAnotherWay ?? []).map((p) => ({ label: "Paid another way", value: `${money(p.amount)} on ${p.paidOn.split("-").reverse().join("-")}, ${PAID_ANOTHER_WAY_LABELS[p.method].toLowerCase()}${p.reference ? ` (${p.reference})` : ""}`, source: `Recorded by ${p.recordedBy}, ${when(p.recordedAt)}, after a refund failed. Paid outside the system, so not verified here` })),
  ];

  const sections: ReportSection[] = [
    { title: "Booking", basis: "verified", rows: booking },
    { title: "Payment", basis: "verified", rows: payment },
    ...(emailRows.length ? [{ title: "Emails sent to the customer", basis: "verified" as const, intro: "“Delivered” means the customer's mail server accepted the email, not that it was read.", rows: emailRows }] : []),
    { title: "Journey records", basis: "verified", rows: journey },
    { title: "What was reported", basis: "reported", intro: `This is the account given by ${reporter}. The system did not check it.`, rows: reported },
    { title: "Decision", basis: "decision", rows: decision },
    {
      title: "What this report does not show",
      basis: "limits",
      rows: [
        ...missing.map((value) => ({ label: "Not available", value })),
        { label: "Identity", value: "These records do not prove who was at the pickup address or who made the booking or the payment." },
        { label: "Outcome", value: "This is supporting evidence. It does not decide any payment dispute." },
      ],
    },
  ];
  return {
    title: "Unsuccessful pickup: incident evidence report",
    reference: i.reference,
    generatedAt: input.generatedAt,
    summary: `${i.state === "corrected" ? "WITHDRAWN · " : ""}${UNSUCCESSFUL_PICKUP_REASON_LABELS[i.reason]} · ${formatUkDateTime(isReturn ? b.returnDate ?? "" : b.tripDate, isReturn ? b.returnTime ?? "" : b.tripTime, { withZoneLabel: false })} · Booking ${b.customerReference || b.paymentReference}`,
    sections,
    evidenceSha256: i.evidenceSha256,
  };
}

const TAGS: Record<ReportBasis, { bg: [number, number, number]; fg: [number, number, number] }> = {
  verified: { bg: [228, 246, 233], fg: [22, 101, 52] },
  reported: { bg: [255, 244, 219], fg: [138, 90, 0] },
  decision: { bg: [234, 241, 251], fg: [29, 78, 137] },
  limits: { bg: [238, 241, 245], fg: [71, 85, 105] },
};

export function renderIncidentReportPdf(report: IncidentReport): Uint8Array {
  const pdf = new SimplePdf({ title: `${report.title} ${report.reference}`, footer: `My Airport Taxi NI · ${report.reference} · Made ${when(report.generatedAt)}` });
  pdf.banner("Incident evidence report", `My Airport Taxi NI · ${report.reference} · Made ${when(report.generatedAt)}`, [7, 28, 56], [47, 191, 74]);
  pdf.text(report.summary, { size: 12, bold: true, color: [7, 28, 56] });
  pdf.gap(4);
  pdf.text("Each section is marked with what it rests on. Times are UK local time.", { size: 9, color: [91, 107, 128] });
  for (const section of report.sections) {
    pdf.heading(section.title, { label: REPORT_BASIS_LABELS[section.basis], ...TAGS[section.basis] });
    if (section.intro) {
      pdf.text(section.intro, { size: 9, color: [91, 107, 128] });
      pdf.gap(4);
    }
    for (const row of section.rows) pdf.row(row.label, row.value, row.source);
  }
  pdf.gap(10);
  pdf.text(`Fingerprint of the records copied when the incident was recorded (SHA-256): ${report.evidenceSha256}`, { size: 7.5, color: [91, 107, 128] });
  return pdf.build();
}
