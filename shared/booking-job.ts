/** Owner-managed booking jobs: request → paid → assign driver by email. */

import { formatPartialRegistration } from "./partial-registration";
import { MEET_GREET_DESCRIPTION, MEET_GREET_DRIVER_NOTE } from "./meet-greet";
import { formatUkDateTime } from "./uk-time";
import type { AdsAttribution } from "./ads-attribution";
import { lightCustomerEmailHtml,
  businessEmailClientMeta, businessEmailLogoHtml } from "./business-email";

function formatJobDateDmy(date: string): string {
  if (!date) return "";
  const iso = date.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`;
  return date;
}

export type BookingJobStatus = "awaiting_payment" | "paid" | "cancelled";

export type DriverAssignmentStatus = "unassigned" | "pending" | "accepted" | "declined";

export type BookingJobKind = "booking-request" | "vehicle-enquiry";

export type BookingJobRecord = {
  id: string;
  createdAt: string;
  status: BookingJobStatus;
  kind: BookingJobKind;
  customerName: string;
  customerEmail: string;
  customerMobile: string;
  tripLabel: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney: boolean;
  tripDate: string;
  tripTime: string;
  returnDate?: string;
  returnTime?: string;
  flightNumber?: string;
  returnFlightNumber?: string;
  /** Leg the current driver assignment is for (set by per-leg assignment). */
  assignedLeg?: "outbound" | "return";
  /** The lock's version for each journey when the driver was asked (#1411). A link from an earlier request is refused. */
  assignmentVersions?: { outbound?: number; return?: number };
  passengers: number;
  suitcases: number;
  vehicle: string;
  quotedPrice?: string | null;
  isAirportTrip: boolean;
  airportCode?: string;
  isFromAirport?: boolean;
  /** Present when the quote form had a Google place id. Not required to accept a request. */
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
  /** Stable quote session id used to return the same MATNI reference on a repeat submit. */
  quoteTransactionId?: string;
  message?: string;
  /** Consented campaign attribution, visible only in the owner booking record. */
  attribution?: AdsAttribution;
  amountPaidLabel?: string;
  /**
   * Road time of the journey (and of the return, when measured on its own), saved when the owner marks the job
   * paid or changes an address, so its reserved time holds the real drive (booking protection, 19 Dec 2026).
   */
  routeDurationMinutes?: number | null;
  returnRouteDurationMinutes?: number | null;
  routeDistanceKm?: number | null;
  /** Personalised quote (MATNI-AQ-…) linked to this enquiry: created by the website for a
   * manual-quote request, or by Owner "Send price". */
  sentQuoteReference?: string;
  /** Price the Owner sent to the customer, e.g. "£185.00". */
  sentQuotePriceLabel?: string;
  sentQuoteAt?: string;
  sentQuoteExpiresAt?: string;
  paymentReference?: string;
  paidAt?: string;
  calendarEventIds?: string[];
  calendarLogged?: boolean;
  driverFirstName?: string;
  driverEmail?: string;
  driverMobile?: string;
  driverCarMake?: string;
  driverCarModel?: string;
  driverCarColour?: string;
  driverReg?: string;
  /** Saved DriverVehicleProfile this assignment belongs to. */
  driverProfileKey?: string;
  /**
   * Permanent driver-account id (drv_…) of the assigned driver. The reliable link between a
   * booking and a driver account; email/mobile are only a fallback for older assignments.
   */
  driverAccountId?: string;
  /**
   * Display label for the agreed driver pay on this assignment email.
   * Derived from driverPayAmountPence for new assignments. The tracking journey
   * remains the payment record. Not a SumUp payout.
   */
  driverPayAmount?: string;
  /** Integer pence agreed for this assignment. Payment status lives on the tracking journey. */
  driverPayAmountPence?: number;
  driverAssignmentStatus?: DriverAssignmentStatus;
  driverAcceptToken?: string;
  assignedAt?: string;
  driverAcceptedAt?: string;
  driverDeclinedAt?: string;
};

export function bookingJobKey(id: string): string {
  return `booking-job:${id.trim()}`;
}

export function bookingJobDayIndexKey(tripDate: string): string {
  return `booking-job-day:${tripDate.trim()}`;
}

/** Index by London calendar day the enquiry was created (YYYY-MM-DD). */
export function bookingJobCreatedDayIndexKey(createdDate: string): string {
  return `booking-job-created:${createdDate.trim()}`;
}

export function driverAcceptKey(token: string): string {
  return `driver-accept:${token.trim()}`;
}

export function bookingJobAssignmentLabel(
  status: DriverAssignmentStatus | undefined,
): string {
  switch (status) {
    case "pending":
      return "Awaiting driver confirmation";
    case "accepted":
      return "Driver confirmed";
    case "declined":
      return "Driver declined";
    default:
      return "Unassigned";
  }
}

/** Customer-facing first name only — never include surname. */
export function driverDisplayFirstName(fullName: string | undefined | null): string {
  const trimmed = fullName?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed.split(/\s+/)[0] ?? "";
}

/**
 * The driver email must describe the leg being assigned. A return booking has
 * one booking job (outbound details) but a tracking job per leg, so take the
 * pickup, drop-off, date, time and flight from the assigned leg.
 */
export function driverEmailJobForLeg(
  job: BookingJobRecord,
  leg: {
    journeyLeg?: "outbound" | "return";
    pickupLabel?: string;
    dropoffLabel?: string;
    tripDate?: string;
    tripTime?: string;
  },
): BookingJobRecord {
  const isReturn = leg.journeyLeg === "return";
  return {
    ...job,
    pickupLabel: leg.pickupLabel?.trim() || (isReturn ? job.dropoffLabel : job.pickupLabel),
    dropoffLabel: leg.dropoffLabel?.trim() || (isReturn ? job.pickupLabel : job.dropoffLabel),
    tripDate: leg.tripDate?.trim() || (isReturn ? job.returnDate || job.tripDate : job.tripDate),
    tripTime: leg.tripTime?.trim() || (isReturn ? job.returnTime || job.tripTime : job.tripTime),
    flightNumber: isReturn ? job.returnFlightNumber || undefined : job.flightNumber,
    // One leg per email: never append the other leg's return line.
    returnJourney: false,
    returnDate: undefined,
    returnTime: undefined,
  };
}

export function buildDriverAssignmentEmail(options: {
  job: BookingJobRecord;
  acceptUrl: string;
  businessName?: string;
  cashBalanceDue?: number;
  meetGreetSelected?: boolean;
  /** Single-use My Jobs link for this saved driver. */
  portalUrl?: string;
}): { subject: string; text: string; html: string } {
  const businessName = options.businessName ?? "My Airport Taxi NI";
  const job = options.job;
  const driverName = driverDisplayFirstName(job.driverFirstName) || "Driver";
  const pay = job.driverPayAmount?.trim() || "TBC";
  const vehicleLine = [job.driverCarMake, job.driverCarModel, job.driverReg]
    .filter(Boolean)
    .join(" ");

  const subject = `Job assignment — ${formatJobDateDmy(job.tripDate)} ${job.tripTime} — please confirm`;

  const lines = [
    `Hi ${driverName},`,
    "",
    `You have been assigned a job with ${businessName}.`,
    "",
    "Job details",
    `Customer: ${job.customerName}`,
    `Pickup: ${job.pickupLabel}`,
    `Drop-off: ${job.dropoffLabel}`,
    `Date: ${formatJobDateDmy(job.tripDate)}`,
    `Pick up time: ${job.tripTime}`,
    job.returnJourney && job.returnDate
      ? `Return: ${formatJobDateDmy(job.returnDate)} at ${job.returnTime ?? ""}`
      : null,
    job.flightNumber ? `Flight: ${job.flightNumber}` : null,
    `Passengers: ${job.passengers}`,
    `Suitcases: ${job.suitcases}`,
    `Vehicle type booked: ${job.vehicle}`,
    options.meetGreetSelected ? `Outbound collection — ${MEET_GREET_DRIVER_NOTE}` : null,
    vehicleLine ? `Your vehicle on this job: ${vehicleLine}` : null,
    job.driverMobile?.trim() ? `Your mobile on file: ${job.driverMobile.trim()}` : null,
    "",
    `Your pay for this journey: ${pay}`,
    "You will be paid after each journey (usually the next day).",
    typeof options.cashBalanceDue === "number" && options.cashBalanceDue > 0
      ? `CASH TO COLLECT: £${options.cashBalanceDue.toFixed(2)}`
      : null,
    "",
    "Customer contact details are shown in My Jobs after you accept this job.",
    "Open My Jobs with the private link below. It works only for you and only shows jobs assigned to you.",
    options.portalUrl ? `My Jobs: ${options.portalUrl}` : null,
    "Please confirm you accept this job:",
    options.acceptUrl,
    "",
    `Reference: ${job.id}`,
    "",
    businessName,
  ].filter((line): line is string => line !== null);

  const text = lines.join("\n");

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background:#071c38;font-family:Arial,sans-serif;color:#e8edf5;">
  <div style="max-width:560px;margin:0 auto;padding:24px;">
    <h1 style="color:#2fbf4a;font-size:22px;">Job assignment</h1>
    <p>Hi ${escapeHtml(driverName)},</p>
    <p>You have been assigned a job with <strong>${escapeHtml(businessName)}</strong>.</p>
    <div style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:12px;padding:16px;margin:20px 0;">
      <p style="margin:0 0 8px;"><strong>Customer:</strong> ${escapeHtml(job.customerName)}</p>
      <p style="margin:0 0 8px;"><strong>Pickup:</strong> ${escapeHtml(job.pickupLabel)}</p>
      <p style="margin:0 0 8px;"><strong>Drop-off:</strong> ${escapeHtml(job.dropoffLabel)}</p>
      <p style="margin:0 0 8px;"><strong>Date:</strong> ${escapeHtml(formatJobDateDmy(job.tripDate))}</p>
      <p style="margin:0 0 8px;"><strong>Pick up time:</strong> ${escapeHtml(job.tripTime)}</p>
      ${
        job.flightNumber
          ? `<p style="margin:0 0 8px;"><strong>Flight:</strong> ${escapeHtml(job.flightNumber)}</p>`
          : ""
      }
      <p style="margin:0 0 8px;"><strong>Passengers / suitcases:</strong> ${job.passengers} / ${job.suitcases}</p>
      ${options.meetGreetSelected ? `<p style="margin:0 0 8px;">${escapeHtml(`Outbound collection — ${MEET_GREET_DRIVER_NOTE}`)}</p>` : ""}
      <p style="margin:0;"><strong>Your pay for this journey:</strong> ${escapeHtml(pay)}</p>
      ${
        typeof options.cashBalanceDue === "number" && options.cashBalanceDue > 0
          ? `<p style="margin:12px 0 0;font-weight:700;color:#fbbf24;">CASH TO COLLECT: £${options.cashBalanceDue.toFixed(2)}</p>`
          : ""
      }
    </div>
    <p style="color:#c5d0e0;font-size:14px;">You will be paid after each journey (usually the next day).</p>
    <p style="color:#c5d0e0;font-size:14px;">Customer contact details appear in My Jobs after you accept.</p>
    <p style="color:#c5d0e0;font-size:14px;">Open My Jobs with your private link. It works only for you and only shows jobs assigned to you.</p>
    ${
      options.portalUrl
        ? `<p style="margin:0 0 12px;"><a href="${escapeHtml(options.portalUrl)}" style="color:#2fbf4a;font-weight:700;">Open My Jobs</a></p>`
        : ""
    }
    <p style="margin:28px 0;">
      <a href="${escapeHtml(options.acceptUrl)}" style="display:inline-block;background:#2fbf4a;color:#071c38;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:10px;">
        Confirm I accept this job
      </a>
    </p>
    <p style="font-size:12px;color:#8a97ab;">Reference: ${escapeHtml(job.id)}</p>
  </div>
</body>
</html>`;

  return { subject, text, html };
}

/**
 * Customer-facing driver details, sent when an assigned driver accepts the job:
 * first name, mobile and partial registration (e.g. "CR66 ***"). Never the
 * surname, driver email, full registration or driver pay.
 */
export function buildCustomerDriverDetailsEmail(options: {
  job: BookingJobRecord;
  businessName?: string;
  /** Customer bought Meet & Greet for this pick-up: driver waits in arrivals with a name board. */
  meetGreet?: boolean;
}): { subject: string; text: string; html: string } {
  const businessName = options.businessName ?? "My Airport Taxi NI";
  const job = options.job;
  const driverFirst = driverDisplayFirstName(job.driverFirstName) || "your driver";
  const vehicle = [job.driverCarColour, job.driverCarMake, job.driverCarModel]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  const when =
    formatUkDateTime(job.tripDate ?? "", job.tripTime ?? "", { withZoneLabel: false }) ||
    [job.tripDate, job.tripTime].filter(Boolean).join(" ");
  const customerName = job.customerName?.trim().split(/\s+/)[0] || "there";
  const driverMobile = job.driverMobile?.trim() || "";
  const partialReg = formatPartialRegistration(job.driverReg);

  const subject = when
    ? `Your driver details — ${when} — ${businessName}`
    : `Your driver details — ${businessName}`;

  const lines = [
    `Hi ${customerName},`,
    "",
    when
      ? `Here are your driver details for ${when}:`
      : "Here are your driver details for your airport transfer:",
    "",
    `Driver: ${driverFirst}`,
    driverMobile ? `Driver mobile: ${driverMobile}` : null,
    vehicle ? `Vehicle: ${vehicle}` : null,
    partialReg ? `Registration: ${partialReg}` : null,
    "",
    `Pickup: ${job.pickupLabel}`,
    `Drop-off: ${job.dropoffLabel}`,
    "",
    ...(options.meetGreet ? [`Meet & Greet: ${MEET_GREET_DESCRIPTION}`, ""] : []),
    "If you need to change anything, reply to this email or WhatsApp us.",
    "",
    businessName,
  ].filter((line): line is string => line !== null);

  const text = lines.join("\n");

  const html = lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${businessEmailClientMeta()}
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#071c38;font-family:Arial,Helvetica,sans-serif;color:#071c38;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td class="matni-header" style="text-align:center;padding:28px 32px;background:#071c38;">
      ${businessEmailLogoHtml()}
      <div style="margin-top:16px;font-size:16px;line-height:1.35;color:#ffffff;font-weight:bold;">Your driver details</div>
</td></tr>
<tr><td style="padding:28px 32px;font-size:15px;line-height:1.6;color:#071c38;">
    <p style="margin:0 0 14px;">Hi ${escapeHtml(customerName)},</p>
    <p style="margin:0 0 14px;">${
      when
        ? `Here are your driver details for <strong>${escapeHtml(when)}</strong>:`
        : "Here are your driver details for your airport transfer:"
    }</p>
    <div style="background:#f7f9fc;border:1px solid #e2e8f0;border-radius:10px;padding:16px 18px;margin:20px 0;">
      <p style="margin:0 0 8px;"><strong>Driver:</strong> ${escapeHtml(driverFirst)}</p>
      ${
        driverMobile
          ? `<p style="margin:0 0 8px;"><strong>Driver mobile:</strong> <a href="tel:${escapeHtml(driverMobile.replace(/[^\d+]/g, ""))}" style="color:#13892a;">${escapeHtml(driverMobile)}</a></p>`
          : ""
      }
      ${vehicle ? `<p style="margin:0 0 8px;"><strong>Vehicle:</strong> ${escapeHtml(vehicle)}</p>` : ""}
      ${partialReg ? `<p style="margin:0 0 8px;"><strong>Registration:</strong> ${escapeHtml(partialReg)}</p>` : ""}
      <p style="margin:0 0 8px;"><strong>Pickup:</strong> ${escapeHtml(job.pickupLabel)}</p>
      <p style="margin:0;"><strong>Drop-off:</strong> ${escapeHtml(job.dropoffLabel)}</p>
    </div>
    ${
      options.meetGreet
        ? `<p style="margin:0 0 16px;"><strong style="color:#13892a;">Meet &amp; Greet:</strong> ${escapeHtml(MEET_GREET_DESCRIPTION)}</p>`
        : ""
    }
    <p style="margin:0;">If you need to change anything, reply to this email or WhatsApp us.</p>
</td></tr>
<tr><td style="padding:18px 32px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.6;color:#33445a;"><strong>${escapeHtml(businessName)}</strong></td></tr>
</table></td></tr></table>
</body>
</html>`);

  return { subject, text, html };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
