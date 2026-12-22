import { smartJourneyEmailLines } from "./smart-journey-booking";
import {
  cardBalanceDueDateLabel,
  cardBalanceExplainer,
  isDepositCardBalancePaymentMethod,
} from "./deposit-card-balance";
import { airportDisplayLabel } from "./airport-display-label";
import { formatMarketingOptInLine } from "./marketing";
import { formatHeardAboutLine } from "./heard-about";
import {
  BRAND_EMERALD,
  BRAND_NAVY,
  BUSINESS_MAILBOX,
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_WHATSAPP_TEXT_ROUTE,
  BUSINESS_PHONE_TEL,
  BUSINESS_WEBSITE as CANONICAL_BUSINESS_WEBSITE,
  businessWhatsAppChatUrl,
  businessWhatsAppPublicPageUrl,
  lightCustomerEmailHtml,
  businessEmailClientMeta,
  businessEmailLogoHtml,
  customerEmailHeaderHtml, BUSINESS_LANDLINE_DISPLAY, BUSINESS_LANDLINE_TEL, BUSINESS_WHATSAPP_DIGITS
} from "./business-email";
import { contactVCardPublicUrl, resolveGoogleReviewUrl } from "./business-links";
import { vehicleServiceLabel } from "./booking-notice";
import { customerFacingVehicleName, vehicleCustomerDescription } from "./vehicle-display";
import { formatUkDate, formatUkTime, UK_LOCAL_TIME_LABEL, UK_TIME_ZONE } from "./uk-time";
import {
  formatEmailFareIncludesBlock,
  formatEmailFareIncludesHtml,
  resolveJourneyInclusions,
} from "./journey-inclusions";
import {
  EXPRESS_DROP_OFF_PASSED_ON_NOTE,
  formatAirportAccessOptionCustomerLines,
  formatAirportAccessOptionOwnerLines,
  formatExpressDropOffSummaryLine,
} from "./express-drop-off";
import {
  formatCustomerPromoPricingHtmlRows,
  formatCustomerPromoPricingLines,
} from "./website-promo-pricing";
import {
  REFUND_FUNDS_TIMING,
  REFUND_REASON_LABELS,
  type RefundReasonCategory,
} from "./refund-ops";
import {
  formatAdsAttributionForOwner,
  type AdsAttribution,
} from "./ads-attribution";
import {
  CANCELLATION_POLICY_PATH,
  CONFIRMATION_EMAIL_CANCELLATION_POLICY,
} from "./cancellation-policy";
import {
  AIRPORT_PICKUP_HEADING,
  buildArrivedCompanyVoiceEmailBody,
  buildOnTheWayCompanyVoiceMessage,
  isCompanyVoiceAirportPickup,
  type CompanyVoiceAirportAccessOption,
} from "./company-voice-journey";
import {
  REMAINING_BALANCE_CASH_ONLY,
  cashDueOnTheDayCopy,
  isDepositCashPaymentMethod,
} from "./deposit-cash";
import { formatGbpAmountExact } from "./gbp";

export type PaidBookingDetails = {
  /**
   * Explicit booking type. "bespoke" = manually priced Event / Business Class
   * quotation (not an instant airport booking). Airport automations (return-offer
   * emails, airport pickup reminders) skip these. Missing = ordinary booking.
   */
  bookingType?: "bespoke";
  /** Bespoke quotation reference (MATNI-BQ-…) when bookingType is "bespoke". */
  bespokeQuoteReference?: string;
  /** Selected IDs bound to the validated quote; no new address-precision requirement. */
  pickupPlaceId?: string;
  dropoffPlaceId?: string;
  customerName: string;
  customerEmail: string;
  mobileNumber: string;
  tripLabel: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney: boolean;
  tripDate: string;
  tripTime: string;
  /** Smart Journey fare (Stage 2c, set by the server only). */
  smartJourney?: import("./smart-journey-booking").SmartJourneyBookingFields;
  returnDate: string;
  returnTime: string;
  flightNumber: string;
  returnFlightNumber?: string;
  passengers: number;
  suitcases: number;
  /**
   * false = customer selected 5+ (five or more large bags).
   * true/omitted = the stored count is exact.
   */
  suitcasesExact?: boolean;
  /** Number of child / booster seats requested (0–2). */
  childSeats?: number;
  childSeatNotes?: string;
  vehicle: string;
  journeyDistance?: string;
  journeyDuration?: string;
  isAirportTrip: boolean;
  airportCode?: string;
  isFromAirport?: boolean;
  /** Open-website quote context for authoritative requote / fee resolution. */
  journeyKind?: string;
  pickupAirportCode?: string;
  dropoffAirportCode?: string;
  isAirportToAirport?: boolean;
  expressDropOffSelected?: boolean;
  expressDropOffFee?: number;
  expressDropOffAirport?: "BFS" | "BHD" | null;
  /** Explicit access choice stored with the booking ("express" | "free" | "meet-greet"). */
  airportAccessOption?: "express" | "free" | "meet-greet" | null;
  outboundExpressDropOffSelected?: boolean;
  returnExpressDropOffSelected?: boolean;
  terminalAccessChoices?: import("./meet-greet").TerminalAccessChoices;
  terminalAccessVisits?: import("./meet-greet").QuotedAirportAccessLeg[];
  outboundAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  returnAirportAccessOption?: "express" | "free" | "meet-greet" | null;
  meetGreetFeeGbp?: number;
  outboundAirportAccessChargeGbp?: number;
  returnAirportAccessChargeGbp?: number;
  dublinArrivalTerminal?: "T1" | "T2" | null;
  /** Snapshot of applied promotional pricing (open website). */
  journeyFareBeforePromotionsGbp?: number;
  originalEligibleJourneyPriceGbp?: number;
  returnJourneySavingGbp?: number;
  totalPromotionalSavingGbp?: number;
  airportAccessChargeGbp?: number;
  journeyFareAfterPromotionsGbp?: number;
  nightWeekendSurchargeGbp?: number;
  finalAmountPayableGbp?: number;
  returnOfferSavingGbp?: number;
  returnOfferOriginalPaymentReference?: string;
  /** Email promo code applied by the server at checkout (see shared/promo-code.ts). */
  promoCode?: string;
  promoCodeDiscountRate?: number;
  promoCodeSavingGbp?: number;
  promoEligibleVehicleFareGbp?: number;
  /** Optional per-leg fares — persisted on the paid record when both are known. */
  outboundFare?: number;
  returnFare?: number;
  /** Operational coordinates / route snapshot from the quote or payment resolve. */
  pickupLat?: number | null;
  pickupLng?: number | null;
  dropoffLat?: number | null;
  dropoffLng?: number | null;
  routeDistanceKm?: number | null;
  routeDurationMinutes?: number | null;
  termsAcceptedAt?: string;
  termsVersion?: string;
  cancellationPolicyVersion?: string;
  marketingOptIn?: boolean;
  marketingOptInAt?: string;
  marketingConsentVersion?: string;
  /** Optional "How did you hear about us?" answer from the booking form. */
  heardAbout?: string;
  /** Consented, non-PII campaign attribution; owner/server use only. */
  attribution?: AdsAttribution;
  /** Quote session id for the daily owner quote report. */
  quoteTransactionId?: string;
};

export type PaidBookingReceipt = PaidBookingDetails & {
  amountPaid: string;
  /**
   * Internal / SumUp payment key (transaction code or checkout ref).
   * Prefer {@link customerReference} for customer-facing “Booking reference”.
   */
  paymentReference: string;
  /** Short customer-facing booking reference (MAT-4827). */
  customerReference?: string;
  transactionCode?: string;
  checkoutReference?: string;
  paymentMethod?: "FULL_ONLINE" | "DEPOSIT_CASH" | "DEPOSIT_CARD_BALANCE";
  totalFare?: number;
  onlineAmountPaid?: number;
  cashBalanceDue?: number;
  /** DEPOSIT_CARD_BALANCE: balance to be paid by card link before the journey. */
  cardBalanceDue?: number;
};

export type CustomerPaidBookingEmail = {
  subject: string;
  text: string;
  html: string;
};

function depositCashReceiptDetails(details: PaidBookingReceipt): {
  totalFareLabel: string;
  depositPaidLabel: string;
  cashDueLabel: string;
  cashDueGbp: number;
} | null {
  if (!isDepositCashPaymentMethod(details.paymentMethod)) return null;
  const totalFare =
    typeof details.totalFare === "number" && details.totalFare > 0
      ? details.totalFare
      : null;
  const cashDue =
    typeof details.cashBalanceDue === "number" && details.cashBalanceDue > 0
      ? details.cashBalanceDue
      : null;
  const depositPaid =
    typeof details.onlineAmountPaid === "number" && details.onlineAmountPaid > 0
      ? details.onlineAmountPaid
      : null;
  if (totalFare == null || cashDue == null || depositPaid == null) return null;
  return {
    totalFareLabel: formatGbpAmountExact(totalFare),
    depositPaidLabel: formatGbpAmountExact(depositPaid),
    cashDueLabel: formatGbpAmountExact(cashDue),
    cashDueGbp: cashDue,
  };
}

function cardBalanceReceiptDetails(details: PaidBookingReceipt): {
  totalFareLabel: string;
  depositPaidLabel: string;
  balanceLabel: string;
  dueDateLabel: string;
  explainer: string;
} | null {
  if (!isDepositCardBalancePaymentMethod(details.paymentMethod)) return null;
  const totalFare = Number(details.totalFare);
  const deposit = Number(details.onlineAmountPaid);
  const balance =
    typeof details.cardBalanceDue === "number" ? details.cardBalanceDue : totalFare - deposit;
  if (!(totalFare > 0) || !(deposit > 0) || !(balance > 0)) return null;
  const dueDateLabel = cardBalanceDueDateLabel(details.tripDate, details.tripTime);
  return {
    totalFareLabel: formatGbpAmountExact(totalFare),
    depositPaidLabel: formatGbpAmountExact(deposit),
    balanceLabel: formatGbpAmountExact(balance),
    dueDateLabel,
    explainer: cardBalanceExplainer(balance, dueDateLabel),
  };
}

/** Fare shown in the "Fixed fare" box: the booking total, not just a deposit paid online. */
function fixedFareLabel(details: PaidBookingReceipt): string {
  return (
    depositCashReceiptDetails(details)?.totalFareLabel ??
    cardBalanceReceiptDetails(details)?.totalFareLabel ??
    details.amountPaid
  );
}

const BUSINESS_WEBSITE = CANONICAL_BUSINESS_WEBSITE;
const BUSINESS_EMAIL = BUSINESS_MAILBOX;
const ACCENT = BRAND_EMERALD;
const NAVY = BRAND_NAVY;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const JOURNEY_STATUS_WHATSAPP_LINK_LABEL = "Chat with us on WhatsApp";

/** Driver on the way / arrived emails only — email + WhatsApp, no landline. */
function journeyStatusContactText(businessName: string): string {
  return (
    `Questions? Email us at ${BUSINESS_EMAIL} or chat with us on WhatsApp.\n` +
    `${businessWhatsAppPublicPageUrl()}\n\n` +
    `${businessName}\n${BUSINESS_WEBSITE}`
  );
}

function journeyStatusContactHtml(businessName: string): string {
  const whatsappHref = businessWhatsAppChatUrl();
  return `<tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 32px;font-size:13px;line-height:1.7;color:#64748b;">
              <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong>
              <p style="margin:12px 0 0;">Questions? Email us at <a href="mailto:${BUSINESS_EMAIL}" style="color:${NAVY};">${BUSINESS_EMAIL}</a> or</p>
              <p style="margin:14px 0 0;">
                <a href="${escapeHtml(whatsappHref)}" style="display:inline-block;background:#25D366;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;line-height:1.2;padding:12px 18px;border-radius:8px;">${JOURNEY_STATUS_WHATSAPP_LINK_LABEL}</a>
              </p>
            </td>
          </tr>`;
}


function formatDisplayDateDmy(date: string): string {
  return formatUkDate(date);
}

function formatDisplayTime(time: string): string {
  return formatUkTime(time);
}

function customerServiceLabel(vehicle?: string | null): string {
  const name = customerFacingVehicleName(vehicle);
  return name || vehicleServiceLabel(vehicle);
}

function formatChildSeatsLine(details: Pick<PaidBookingDetails, "childSeats" | "childSeatNotes">): string {
  const seats = Number(details.childSeats);
  if (!Number.isFinite(seats) || seats <= 0) return "";
  const count = Math.min(2, Math.floor(seats));
  const notes = details.childSeatNotes?.trim();
  return `Child seats: ${count}${notes ? ` (${notes})` : ""}`;
}

function formatTripScheduleLines(details: PaidBookingDetails): string[] {
  const lines = [
    `Trip: ${details.tripLabel}`,
    `Pickup: ${details.pickupLabel}`,
    `Drop-off: ${details.dropoffLabel}`,
    `Return journey: ${details.returnJourney ? "Yes" : "No"}`,
    `${details.returnJourney ? "Outbound date" : "Date"}: ${formatDisplayDateDmy(details.tripDate)}`,
    `${details.returnJourney ? "Outbound time" : "Time"}: ${formatDisplayTime(details.tripTime)} (${UK_LOCAL_TIME_LABEL})`,
  ];
  lines.push(...smartJourneyEmailLines(details, "owner"));

  if (details.returnJourney) {
    lines.push(
      `Return date: ${formatDisplayDateDmy(details.returnDate)}`,
      `Return time: ${formatDisplayTime(details.returnTime)} (${UK_LOCAL_TIME_LABEL})`,
    );
  }

  if (details.isAirportTrip && details.flightNumber) {
    lines.push(`Flight number for going: ${details.flightNumber}`);
  }

  if (details.isAirportTrip && details.returnFlightNumber) {
    lines.push(`Flight number for collection: ${details.returnFlightNumber}`);
  }

  lines.push(
    `Passengers: ${details.passengers}`,
    `Suitcases: ${details.suitcases}`,
  );
  const childSeatsLine = formatChildSeatsLine(details);
  if (childSeatsLine) lines.push(childSeatsLine);
  lines.push(
    `Service: ${vehicleServiceLabel(details.vehicle)}`,
    `Vehicle: ${details.vehicle}`,
  );

  // Owner/ops: keep distance when present. Customer-facing uses duration only.
  if (details.journeyDistance && details.journeyDuration) {
    lines.push(`Journey: ${details.journeyDistance} · ${details.journeyDuration}`);
  } else if (details.journeyDuration) {
    lines.push(`Estimated journey time: ${details.journeyDuration}`);
  }

  return lines;
}

function formatCustomerTripScheduleLines(details: PaidBookingDetails): string[] {
  const lines = [
    `Trip: ${details.tripLabel}`,
    `Pickup: ${details.pickupLabel}`,
    `Drop-off: ${details.dropoffLabel}`,
    `Return journey: ${details.returnJourney ? "Yes" : "No"}`,
    `${details.returnJourney ? "Outbound date" : "Date"}: ${formatDisplayDateDmy(details.tripDate)}`,
    `${details.returnJourney ? "Outbound time" : "Time"}: ${formatDisplayTime(details.tripTime)} (${UK_LOCAL_TIME_LABEL})`,
  ];
  lines.push(...smartJourneyEmailLines(details, "customer"));

  if (details.returnJourney) {
    lines.push(
      `Return date: ${formatDisplayDateDmy(details.returnDate)}`,
      `Return time: ${formatDisplayTime(details.returnTime)} (${UK_LOCAL_TIME_LABEL})`,
    );
  }

  if (details.isAirportTrip && details.flightNumber) {
    lines.push(`Flight number for going: ${details.flightNumber}`);
  }

  if (details.isAirportTrip && details.returnFlightNumber) {
    lines.push(`Flight number for collection: ${details.returnFlightNumber}`);
  }

  lines.push(
    `Passengers: ${details.passengers}`,
    `Suitcases: ${details.suitcases}`,
  );
  const childSeatsLine = formatChildSeatsLine(details);
  if (childSeatsLine) lines.push(childSeatsLine);
  lines.push(
    `Service: ${customerServiceLabel(details.vehicle)}`,
    `Vehicle: ${vehicleCustomerDescription(details.vehicle) || details.vehicle}`,
  );

  if (details.journeyDuration) {
    lines.push(`Approx. ${details.journeyDuration}`);
  }

  return lines;
}

function formatTripSchedule(details: PaidBookingDetails): string {
  return formatTripScheduleLines(details).join("\n");
}

function formatCustomerTripSchedule(details: PaidBookingDetails): string {
  return formatCustomerTripScheduleLines(details).join("\n");
}

function formatOwnerAttributionBlock(details: Pick<PaidBookingDetails, "attribution">): string {
  const lines = formatAdsAttributionForOwner(details.attribution);
  return lines.length > 0
    ? `\n\nATTRIBUTION\n${"=".repeat(40)}\n${lines.join("\n")}`
    : "";
}

function invoiceRows(details: PaidBookingReceipt): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [
    { label: "Customer", value: details.customerName },
    { label: "Email", value: details.customerEmail },
    { label: "Mobile", value: details.mobileNumber || "Not provided" },
    { label: "Trip", value: details.tripLabel },
    { label: "Pickup", value: details.pickupLabel },
    { label: "Drop-off", value: details.dropoffLabel },
    {
      label: details.returnJourney ? "Outbound date" : "Date",
      value: formatDisplayDateDmy(details.tripDate),
    },
    {
      label: details.returnJourney ? "Outbound time" : "Time",
      value: `${formatDisplayTime(details.tripTime)} (${UK_LOCAL_TIME_LABEL})`,
    },
  ];
  for (const line of smartJourneyEmailLines(details, "customer")) {
    const at = line.indexOf(": ");
    rows.push(at > 0 ? { label: line.slice(0, at), value: line.slice(at + 2) } : { label: "Smart Journey", value: line });
  }

  if (details.returnJourney) {
    rows.push({ label: "Return date", value: formatDisplayDateDmy(details.returnDate) });
    rows.push({
      label: "Return time",
      value: `${formatDisplayTime(details.returnTime)} (${UK_LOCAL_TIME_LABEL})`,
    });
  }

  if (details.isAirportTrip && details.flightNumber) {
    rows.push({
      label: details.returnJourney ? "Outbound flight" : "Flight number",
      value: details.flightNumber,
    });
  }

  if (details.isAirportTrip && details.returnFlightNumber) {
    rows.push({ label: "Return flight", value: details.returnFlightNumber });
  }

  const accessLines = formatAirportAccessOptionCustomerLines({
    expressDropOffSelected: details.expressDropOffSelected,
    expressDropOffFee: details.expressDropOffFee,
    expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
    airportCode: details.airportCode,
    fromAirport: details.isFromAirport,
    returnJourney: details.returnJourney,
    isAirportToAirport: details.isAirportToAirport,
    pickupAirportCode: details.pickupAirportCode,
    dropoffAirportCode: details.dropoffAirportCode,
    outboundExpressDropOffSelected: details.outboundExpressDropOffSelected,
    returnExpressDropOffSelected: details.returnExpressDropOffSelected,
    terminalAccessVisits: details.terminalAccessVisits,
        outboundAirportAccessOption: details.outboundAirportAccessOption,
    returnAirportAccessOption: details.returnAirportAccessOption,
    meetGreetFeeGbp: details.meetGreetFeeGbp,
    airportAccessOption: details.airportAccessOption,
    outboundAirportAccessChargeGbp: details.outboundAirportAccessChargeGbp,
    returnAirportAccessChargeGbp: details.returnAirportAccessChargeGbp,
  });
  for (const accessOption of accessLines) {
    const isLeg = /^(Outbound|Return) airport access:/i.test(accessOption);
    const value = accessOption.replace(
      isLeg ? /^(Outbound|Return) airport access:\s*/i : /^Airport access(?: option)?:\s*/i,
      "",
    );
    const label = accessOption.startsWith("Outbound")
      ? "Outbound airport access"
      : accessOption.startsWith("Return")
        ? "Return airport access"
        : "Airport access option";
    rows.push({ label, value });
  }

  rows.push(
    { label: "Passengers", value: String(details.passengers) },
    { label: "Suitcases", value: String(details.suitcases) },
  );
  const childSeatsLine = formatChildSeatsLine(details);
  if (childSeatsLine) {
    rows.push({
      label: "Child seats",
      value: childSeatsLine.replace(/^Child seats:\s*/, ""),
    });
  }
  rows.push(
    { label: "Service", value: customerServiceLabel(details.vehicle) },
    {
      label: "Vehicle",
      value: vehicleCustomerDescription(details.vehicle) || String(details.vehicle ?? ""),
    },
  );

  // Customer invoice: show estimated time only — distance stays internal/ops.
  if (details.journeyDuration) {
    rows.push({
      label: "Estimated journey time",
      value: details.journeyDuration,
    });
  }

  if (details.customerReference?.trim()) {
    rows.unshift({ label: "Booking reference", value: details.customerReference.trim().toUpperCase() });
  } else if (details.checkoutReference) {
    rows.push({ label: "Booking reference", value: details.checkoutReference });
  }

  return rows;
}

function brandFooterHtml(businessName: string): string {
  return `<tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 32px;font-size:13px;line-height:1.7;color:#64748b;">
              <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong><br />
              <a href="${BUSINESS_WEBSITE}" style="color:${NAVY};">${BUSINESS_WEBSITE.replace("https://", "")}</a> ·
              Call <a href="tel:${BUSINESS_LANDLINE_TEL}" style="color:${NAVY};">${BUSINESS_LANDLINE_DISPLAY}</a> ·
              <a href="https://wa.me/${BUSINESS_WHATSAPP_DIGITS}" style="color:${NAVY};">WhatsApp @belfasttaxi</a> ·
              <a href="mailto:${BUSINESS_EMAIL}" style="color:${NAVY};">${BUSINESS_EMAIL}</a><br />
              <a href="${BUSINESS_WEBSITE}/terms/" style="color:${NAVY};">Terms &amp; Conditions</a> ·
              <a href="${BUSINESS_WEBSITE}/privacy/" style="color:${NAVY};">Privacy Policy</a>
            </td>
          </tr>
          <tr>
            <td style="background:${NAVY};padding:16px 32px;text-align:center;font-size:12px;line-height:1.6;color:#94a3b8;">
              Premium airport transfers across Northern Ireland · Belfast · Dublin · Derry
            </td>
          </tr>`;
}

function buildInvoiceHtml(
  details: PaidBookingReceipt,
  businessName: string,
  manageUrl?: string,
): string {
  const customerRef =
    details.customerReference?.trim().toUpperCase() ||
    details.checkoutReference?.trim() ||
    "";
  const customerName = escapeHtml(customerFirstName(details.customerName));
  const rowsHtml = invoiceRows(details)
    .map(
      (row) =>
        `<tr><td style="padding:10px 0;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:14px;width:38%;vertical-align:top;">${escapeHtml(row.label)}</td><td style="padding:10px 0;border-bottom:1px solid #e2e8f0;color:${NAVY};font-size:14px;font-weight:600;vertical-align:top;">${escapeHtml(row.value)}</td></tr>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>Invoice — ${escapeHtml(businessName)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:${NAVY};padding:28px 32px;text-align:center;">
              ${businessEmailLogoHtml()}
              <div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">Invoice &amp; booking confirmation</div>
              <div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">Thank you, ${customerName}</div>
              ${
                customerRef
                  ? `<div style="margin-top:14px;display:inline-block;background:rgba(16,185,129,0.15);border:1px solid ${ACCENT};border-radius:10px;padding:10px 16px;font-size:15px;color:#ffffff;"><span style="color:${ACCENT};font-size:11px;letter-spacing:0.08em;text-transform:uppercase;font-weight:bold;">Booking reference</span><br /><span style="font-size:22px;font-weight:bold;letter-spacing:0.04em;">${escapeHtml(customerRef)}</span></div>`
                  : ""
              }
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 8px;font-size:15px;line-height:1.7;color:#334155;">
              <p style="margin:0 0 16px;">${
                depositCashReceiptDetails(details)
                  ? `We've received your deposit and your airport transfer with <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong> is confirmed. ${REMAINING_BALANCE_CASH_ONLY}`
                  : cardBalanceReceiptDetails(details)
                    ? `We've received your deposit and your airport transfer with <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong> is confirmed. ${escapeHtml(cardBalanceReceiptDetails(details)!.explainer)}`
                    : `Your card payment has been received and your airport transfer with <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong> is confirmed. Please keep this invoice for your records.`
              }</p>
              ${
                customerRef
                  ? `<p style="margin:0 0 16px;font-size:15px;"><strong style="color:${NAVY};">Booking reference:</strong> ${escapeHtml(customerRef)}</p>`
                  : ""
              }
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f0fdf4;border:1px solid #bbf7d0;border-left:4px solid ${ACCENT};border-radius:10px;">
                <tr>
                  <td style="padding:20px 24px;">
                    <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:${ACCENT};font-weight:bold;margin-bottom:12px;">Payment summary</div>
                    <div style="font-size:28px;font-weight:bold;color:${NAVY};line-height:1.2;margin-bottom:12px;">${escapeHtml(
                      depositCashReceiptDetails(details)?.totalFareLabel ||
                        cardBalanceReceiptDetails(details)?.totalFareLabel ||
                        details.amountPaid,
                    )}</div>
                    <div style="display:inline-block;background:${ACCENT};color:${NAVY};font-size:12px;font-weight:bold;letter-spacing:0.06em;text-transform:uppercase;padding:6px 12px;border-radius:999px;margin-bottom:12px;">${
                      depositCashReceiptDetails(details) || cardBalanceReceiptDetails(details)
                        ? "Deposit paid"
                        : "Paid in full"
                    }</div>
                    <div style="font-size:14px;line-height:1.8;color:#475569;">
                      ${(() => {
                        const deposit = depositCashReceiptDetails(details);
                        if (deposit) {
                          return (
                            `<strong>Booking total:</strong> ${escapeHtml(deposit.totalFareLabel)}<br />` +
                            `<strong>Deposit paid online:</strong> ${escapeHtml(deposit.depositPaidLabel)}<br />` +
                            `<strong>Cash due on the day:</strong> ${escapeHtml(deposit.cashDueLabel)}<br />` +
                            `<strong style="color:${NAVY};">${escapeHtml(cashDueOnTheDayCopy(deposit.cashDueGbp))}</strong><br />` +
                            `${escapeHtml(REMAINING_BALANCE_CASH_ONLY)}<br />`
                          );
                        }
                        const cardBalance = cardBalanceReceiptDetails(details);
                        if (cardBalance) {
                          return (
                            `<strong>Booking total:</strong> ${escapeHtml(cardBalance.totalFareLabel)}<br />` +
                            `<strong>Deposit paid today:</strong> ${escapeHtml(cardBalance.depositPaidLabel)}<br />` +
                            `<strong>Balance by card:</strong> ${escapeHtml(cardBalance.balanceLabel)} — payment link emailed ${escapeHtml(cardBalance.dueDateLabel)}<br />`
                          );
                        }
                        const promoRows = formatCustomerPromoPricingHtmlRows(
                          details,
                          details.amountPaid,
                        );
                        if (promoRows.length > 1) {
                          return promoRows
                            .map(
                              (row) =>
                                `<strong>${escapeHtml(row.label)}:</strong> ${escapeHtml(row.value)}<br />`,
                            )
                            .join("");
                        }
                        return "";
                      })()}
                      ${customerRef ? `<strong>Booking reference:</strong> ${escapeHtml(customerRef)}<br />` : ""}
                      <strong>Payment method:</strong> ${
                        depositCashReceiptDetails(details)
                          ? "Deposit by card + cash on the day"
                          : cardBalanceReceiptDetails(details)
                            ? "Deposit by card, balance by card before your journey"
                            : "Card"
                      }<br />
                      <strong>Status:</strong> ${
                        depositCashReceiptDetails(details)
                          ? "Booking confirmed — cash balance due"
                          : cardBalanceReceiptDetails(details)
                            ? "Booking confirmed — card balance due before your journey"
                            : "Paid &amp; confirmed"
                      }
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 32px 8px;">
              <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:${ACCENT};font-weight:bold;margin-bottom:12px;">Booking details</div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rowsHtml}</table>
              
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                <tr>
                  <td style="padding:16px 20px;">
                    ${formatEmailFareIncludesHtml(
                      resolveJourneyInclusions({
                        isAirportTrip: details.isAirportTrip,
                        isFromAirport: Boolean(details.isFromAirport),
                        returnJourney: details.returnJourney,
                        airportCode: details.airportCode,
                        addressToAddress: !details.isAirportTrip,
                      }),
                      fixedFareLabel(details),
                    )}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ${
            manageUrl
              ? `<tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;">
                <tr>
                  <td style="padding:20px 24px;text-align:center;">
                    <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#047857;font-weight:bold;margin-bottom:10px;">Need to change something?</div>
                    <div style="font-size:14px;line-height:1.7;color:#475569;margin-bottom:14px;">
                      Update your pickup, destination, date, time, or passenger details online.
                    </div>
                    <a href="${escapeHtml(manageUrl)}" style="display:inline-block;background:${ACCENT};color:${NAVY};text-decoration:none;font-size:15px;font-weight:bold;padding:14px 24px;border-radius:8px;">Manage Your Booking</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>`
              : ""
          }
          <tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                <tr>
                  <td style="padding:20px 24px;">
                    <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:${ACCENT};font-weight:bold;margin-bottom:12px;">Save us for your next journey</div>
                    <div style="font-size:14px;line-height:1.8;color:#475569;">
                      Keep ${escapeHtml(businessName)} in your contacts so we&apos;re easy to find whenever you need another airport transfer.
                    </div>
                    <div style="margin-top:12px;">
                      <a href="${escapeHtml(contactVCardPublicUrl())}" style="display:inline-block;background:${NAVY};color:#ffffff;text-decoration:none;font-size:14px;font-weight:bold;padding:12px 20px;border-radius:8px;">Save My Airport Taxi NI to Contacts</a>
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 8px;">
              <div style="font-size:13px;line-height:1.7;color:#64748b;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:16px 20px;">
                <strong style="color:#92400e;">Cancellation policy:</strong>
                ${CONFIRMATION_EMAIL_CANCELLATION_POLICY}
                See our <a href="${BUSINESS_WEBSITE}${CANCELLATION_POLICY_PATH}" style="color:${NAVY};">Cancellation Policy</a> and <a href="${BUSINESS_WEBSITE}/terms/" style="color:${NAVY};">Terms &amp; Conditions</a> for full details.
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 32px 28px;font-size:14px;line-height:1.7;color:#475569;">
              <p style="margin:0 0 12px;">We will contact you if we need any further information before your journey.</p>
              <p style="margin:0;">Questions? Reply to this email, call <a href="tel:${BUSINESS_LANDLINE_TEL}" style="color:${NAVY};">${BUSINESS_LANDLINE_DISPLAY}</a>, <a href="https://wa.me/${BUSINESS_WHATSAPP_DIGITS}" style="color:${NAVY};">WhatsApp @belfasttaxi</a>, or email <a href="mailto:${BUSINESS_EMAIL}" style="color:${NAVY};">${BUSINESS_EMAIL}</a>.</p>
            </td>
          </tr>
          ${brandFooterHtml(businessName)}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/** Clarify legacy short airport labels in email output without changing stored bookings. */
function withAirportDisplayLabels<T extends PaidBookingDetails>(details: T): T {
  const pickupCode = details.pickupAirportCode ||
    (details.isAirportTrip && details.isFromAirport ? details.airportCode : null);
  const dropoffCode = details.dropoffAirportCode ||
    (details.isAirportTrip && !details.isFromAirport ? details.airportCode : null);
  return { ...details,
    pickupLabel: airportDisplayLabel(details.pickupLabel, pickupCode),
    dropoffLabel: airportDisplayLabel(details.dropoffLabel, dropoffCode),
  };
}

export function buildCustomerConfirmationEmail(
  details: PaidBookingReceipt,
  businessName = "My Airport Taxi NI",
  options?: { trackUrl?: string; manageUrl?: string },
): CustomerPaidBookingEmail {
  details = withAirportDisplayLabels(details);
  // Website driver tracking is retired: drivers share their location on WhatsApp.
  void options?.trackUrl;
  const manageUrl = options?.manageUrl?.trim();
  const customerRef =
    details.customerReference?.trim().toUpperCase() ||
    details.checkoutReference?.trim() ||
    "";
  const subject = customerRef
    ? `Invoice & booking confirmed — ${customerRef}`
    : `Invoice & booking confirmed — ${businessName}`;

  const text =
    `Dear ${customerFirstName(details.customerName)},\n\n` +
    `Thank you for your booking with ${businessName}. ${
      depositCashReceiptDetails(details)
        ? `We've received your deposit and your transfer is confirmed. ${REMAINING_BALANCE_CASH_ONLY}`
        : cardBalanceReceiptDetails(details)
          ? `We've received your deposit and your transfer is confirmed. ${cardBalanceReceiptDetails(details)!.explainer}`
          : "Your card payment has been received and your transfer is confirmed."
    }\n\n` +
    (customerRef ? `Booking reference: ${customerRef}\n\n` : "") +
    `${BUSINESS_WEBSITE}\n` +
    `Call: ${BUSINESS_LANDLINE_DISPLAY} · WhatsApp: ${BUSINESS_WHATSAPP_TEXT_ROUTE}\n` +
    `Email: ${BUSINESS_EMAIL}\n\n` +
    `Please find your invoice details below.\n\n` +
    `BOOKING DETAILS\n` +
    `${"=".repeat(40)}\n` +
    (customerRef ? `Booking reference: ${customerRef}\n` : "") +
    `Customer: ${details.customerName}\n` +
    `Email: ${details.customerEmail}\n` +
    `Mobile: ${details.mobileNumber || "Not provided"}\n` +
    `${formatCustomerTripSchedule(details)}\n` +
    `\n` +
    `${formatEmailFareIncludesBlock(
      resolveJourneyInclusions({
        isAirportTrip: details.isAirportTrip,
        isFromAirport: Boolean(details.isFromAirport),
        returnJourney: details.returnJourney,
        airportCode: details.airportCode,
        addressToAddress: !details.isAirportTrip,
      }),
      fixedFareLabel(details),
    )}\n` +
    (() => {
      const accessLines = formatAirportAccessOptionCustomerLines({
        expressDropOffSelected: details.expressDropOffSelected,
        expressDropOffFee: details.expressDropOffFee,
        expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
        airportCode: details.airportCode,
        fromAirport: details.isFromAirport,
        returnJourney: details.returnJourney,
        isAirportToAirport: details.isAirportToAirport,
        pickupAirportCode: details.pickupAirportCode,
        dropoffAirportCode: details.dropoffAirportCode,
        outboundExpressDropOffSelected: details.outboundExpressDropOffSelected,
        returnExpressDropOffSelected: details.returnExpressDropOffSelected,
        terminalAccessVisits: details.terminalAccessVisits,
        outboundAirportAccessOption: details.outboundAirportAccessOption,
        returnAirportAccessOption: details.returnAirportAccessOption,
        meetGreetFeeGbp: details.meetGreetFeeGbp,
        airportAccessOption: details.airportAccessOption,
        outboundAirportAccessChargeGbp: details.outboundAirportAccessChargeGbp,
        returnAirportAccessChargeGbp: details.returnAirportAccessChargeGbp,
      });
      if (accessLines.length === 0) return "\n";
      const breakdown = formatExpressDropOffSummaryLine({
        expressDropOffSelected: details.expressDropOffSelected,
        expressDropOffFee: details.expressDropOffFee,
        expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
        fromAirport: details.isFromAirport,
      });
      const meetGreetShown = accessLines.some((line) => line.includes("Meet & Greet"));
      return (
        `${accessLines.join("\n")}\n` +
        (breakdown &&
        !meetGreetShown &&
        !accessLines.some((line) => line.includes(breakdown))
          ? `${breakdown}\n`
          : "") +
        `${EXPRESS_DROP_OFF_PASSED_ON_NOTE}\n\n`
      );
    })() +
    `PAYMENT / INVOICE\n` +
    `${"=".repeat(40)}\n` +
    (() => {
      const deposit = depositCashReceiptDetails(details);
      if (deposit) {
        return (
          `Booking total: ${deposit.totalFareLabel}\n` +
          `Deposit paid online: ${deposit.depositPaidLabel}\n` +
          `Cash due on the day: ${deposit.cashDueLabel}\n` +
          `${cashDueOnTheDayCopy(deposit.cashDueGbp)}\n` +
          `${REMAINING_BALANCE_CASH_ONLY}\n`
        );
      }
      const cardBalance = cardBalanceReceiptDetails(details);
      if (cardBalance) {
        return (
          `Booking total: ${cardBalance.totalFareLabel}\n` +
          `Deposit paid today: ${cardBalance.depositPaidLabel}\n` +
          `Balance by card: ${cardBalance.balanceLabel} — payment link emailed ${cardBalance.dueDateLabel}\n`
        );
      }
      const promoLines = formatCustomerPromoPricingLines(details, details.amountPaid);
      if (promoLines.length > 1) {
        return `${promoLines.join("\n")}\n`;
      }
      return `Amount paid: ${details.amountPaid}\n`;
    })() +
    (customerRef ? `Booking reference: ${customerRef}\n` : "") +
    `Payment method: ${
      depositCashReceiptDetails(details)
        ? "Deposit by card + cash on the day"
        : cardBalanceReceiptDetails(details)
          ? "Deposit by card, balance by card before your journey"
          : "Card"
    }\n` +
    `Status: ${
      depositCashReceiptDetails(details)
        ? "Booking confirmed — cash balance due"
        : cardBalanceReceiptDetails(details)
          ? "Booking confirmed — card balance due before your journey"
          : "Paid & confirmed"
    }\n` +
    (manageUrl
      ? `\nMANAGE YOUR BOOKING\n${"=".repeat(40)}\n` +
        `Need to change pickup, destination, date, time, or passenger details?\n` +
        `Manage Your Booking:\n${manageUrl}\n`
      : "") +
    `\nSAVE US FOR YOUR NEXT JOURNEY\n${"=".repeat(40)}\n` +
    `Keep ${businessName} in your contacts so we're easy to find whenever you need another airport transfer.\n` +
    `Save My Airport Taxi NI to Contacts:\n${contactVCardPublicUrl()}\n` +
    `\nWe will contact you if we need any further information before your journey.\n\n` +
    `If you have questions, reply to this email, call ${BUSINESS_LANDLINE_DISPLAY}, WhatsApp ${BUSINESS_WHATSAPP_TEXT_ROUTE}, or contact us at ${BUSINESS_EMAIL}.\n\n` +
    `${businessName}\n` +
    `${BUSINESS_WEBSITE}`;

  const html = customerEmailHeaderHtml(buildInvoiceHtml(details, businessName, manageUrl));

  return { subject, text, html };
}

export function buildOwnerPaidBookingEmail(
  details: PaidBookingReceipt,
  businessName = "My Airport Taxi NI",
  options?: { trackUrl?: string },
): { subject: string; body: string } {
  details = withAirportDisplayLabels(details);
  // Customer website track links are retired; ignore any trackUrl for owner alerts too.
  void options?.trackUrl;
  const deposit = depositCashReceiptDetails(details);
  const subject = deposit
    ? `Paid booking — CASH DUE ${deposit.cashDueLabel} — ${details.customerName}`
    : `Paid booking — ${details.customerName} — ${details.amountPaid}`;

  const body =
    `New paid booking via ${businessName} website.\n\n` +
    `CUSTOMER\n` +
    `${"=".repeat(40)}\n` +
    `Name: ${details.customerName}\n` +
    `Email: ${details.customerEmail}\n` +
    `Mobile: ${details.mobileNumber || "Not provided"}\n\n` +
    `TRIP\n` +
    `${"=".repeat(40)}\n` +
    `${formatTripSchedule(details)}\n` +
    (() => {
      const ownerAccess = formatAirportAccessOptionOwnerLines({
        expressDropOffSelected: details.expressDropOffSelected,
        expressDropOffFee: details.expressDropOffFee,
        expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
        airportCode: details.airportCode,
        fromAirport: details.isFromAirport,
        returnJourney: details.returnJourney,
        isAirportToAirport: details.isAirportToAirport,
        pickupAirportCode: details.pickupAirportCode,
        dropoffAirportCode: details.dropoffAirportCode,
        outboundExpressDropOffSelected: details.outboundExpressDropOffSelected,
        returnExpressDropOffSelected: details.returnExpressDropOffSelected,
        terminalAccessVisits: details.terminalAccessVisits,
        outboundAirportAccessOption: details.outboundAirportAccessOption,
        returnAirportAccessOption: details.returnAirportAccessOption,
        meetGreetFeeGbp: details.meetGreetFeeGbp,
        airportAccessOption: details.airportAccessOption,
        outboundAirportAccessChargeGbp: details.outboundAirportAccessChargeGbp,
        returnAirportAccessChargeGbp: details.returnAirportAccessChargeGbp,
      });
      if (ownerAccess.length === 0) return "";
      const detail = formatAirportAccessOptionCustomerLines({
        expressDropOffSelected: details.expressDropOffSelected,
        expressDropOffFee: details.expressDropOffFee,
        expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
        airportCode: details.airportCode,
        fromAirport: details.isFromAirport,
        returnJourney: details.returnJourney,
        isAirportToAirport: details.isAirportToAirport,
        pickupAirportCode: details.pickupAirportCode,
        dropoffAirportCode: details.dropoffAirportCode,
        outboundExpressDropOffSelected: details.outboundExpressDropOffSelected,
        returnExpressDropOffSelected: details.returnExpressDropOffSelected,
        terminalAccessVisits: details.terminalAccessVisits,
        outboundAirportAccessOption: details.outboundAirportAccessOption,
        returnAirportAccessOption: details.returnAirportAccessOption,
        meetGreetFeeGbp: details.meetGreetFeeGbp,
        airportAccessOption: details.airportAccessOption,
        outboundAirportAccessChargeGbp: details.outboundAirportAccessChargeGbp,
        returnAirportAccessChargeGbp: details.returnAirportAccessChargeGbp,
      });
      return (
        `\n${ownerAccess.join("\n")}\n` +
        (detail.length > 0 ? `${detail.join("\n")}\n` : "") +
        `${EXPRESS_DROP_OFF_PASSED_ON_NOTE}\n`
      );
    })() +
    `\n` +
    `PAYMENT\n` +
    `${"=".repeat(40)}\n` +
    (deposit
      ? `Payment method: DEPOSIT + CASH\n` +
        `Booking total: ${deposit.totalFareLabel}\n` +
        `Deposit paid: ${deposit.depositPaidLabel}\n` +
        `CASH DUE: ${deposit.cashDueLabel}\n`
      : cardBalanceReceiptDetails(details)
        ? `Payment method: DEPOSIT + CARD BALANCE\n` +
          `Booking total: ${cardBalanceReceiptDetails(details)!.totalFareLabel}\n` +
          `Deposit paid: ${cardBalanceReceiptDetails(details)!.depositPaidLabel}\n` +
          `Card balance due: ${cardBalanceReceiptDetails(details)!.balanceLabel} — link emailed to customer ${cardBalanceReceiptDetails(details)!.dueDateLabel}; auto-cancels (deposit refunded) 3 days before pickup if unpaid\n`
        : `Amount paid: ${details.amountPaid}\n`) +
    (details.customerReference
      ? `Customer booking reference: ${details.customerReference.trim().toUpperCase()}\n`
      : "") +
    `Payment reference: ${details.paymentReference}\n` +
    (details.transactionCode ? `Transaction code: ${details.transactionCode}\n` : "") +
    (details.checkoutReference ? `Checkout reference: ${details.checkoutReference}\n` : "") +
    `Status: ${
      deposit
        ? "DEPOSIT PAID (verified) — CASH DUE ON THE DAY"
        : cardBalanceReceiptDetails(details)
          ? "DEPOSIT PAID (verified) — CARD BALANCE DUE BEFORE THE JOURNEY"
          : "PAID (verified)"
    }` +
    (details.termsAcceptedAt
      ? `\nTerms accepted: ${details.termsAcceptedAt}${details.termsVersion ? ` (${details.termsVersion})` : ""}`
      : "") +
    (() => {
      const marketingLine = formatMarketingOptInLine(details);
      return marketingLine ? `\n${marketingLine}` : "";
    })() +
    (() => {
      const heardLine = formatHeardAboutLine(details);
      return heardLine ? `\n${heardLine}` : "";
    })() +
    formatOwnerAttributionBlock(details);

  return { subject, body };
}

/** Sent as soon as the customer opens SumUp — even if payment later fails or is abandoned. */
export function buildOwnerPaymentAttemptEmail(
  details: PaidBookingDetails,
  options: {
    amountLabel: string;
    checkoutId: string;
    checkoutReference?: string;
  },
  businessName = "My Airport Taxi NI",
): { subject: string; body: string } {
  const subject = `Customer details captured — payment started — ${options.amountLabel}`;

  const body =
    `A customer entered their details and started online card payment on the ${businessName} website.\n` +
    `Payment is NOT confirmed yet — contact details below are from the booking form (stored server-side before payment).\n\n` +
    `CUSTOMER\n` +
    `${"=".repeat(40)}\n` +
    `Name: ${details.customerName}\n` +
    `Email: ${details.customerEmail}\n` +
    `Mobile: ${details.mobileNumber || "Not provided"}\n\n` +
    `TRIP\n` +
    `${"=".repeat(40)}\n` +
    `${formatTripSchedule(details)}\n\n` +
    `PAYMENT\n` +
    `${"=".repeat(40)}\n` +
    `Quoted fare: ${options.amountLabel}\n` +
    `Checkout id: ${options.checkoutId}\n` +
    (options.checkoutReference ? `Checkout / booking reference: ${options.checkoutReference}\n` : "") +
    `Status: PAYMENT STARTED — NOT YET PAID\n` +
    (details.termsAcceptedAt
      ? `Terms accepted: ${details.termsAcceptedAt}${details.termsVersion ? ` (${details.termsVersion})` : ""}\n`
      : "") +
    `\nYou will get a separate “Paid booking” email once payment is confirmed.` +
    formatOwnerAttributionBlock(details);

  return { subject, body };
}

/** Sent when SumUp reports the checkout did not complete successfully. */
export function buildOwnerPaymentUnsuccessfulEmail(
  details: PaidBookingDetails,
  options: {
    amountLabel: string;
    checkoutId: string;
    checkoutReference?: string;
    sumUpStatus?: string;
  },
  businessName = "My Airport Taxi NI",
): { subject: string; body: string } {
  const status = options.sumUpStatus?.trim() || "UNSUCCESSFUL";
  const subject = `Card payment unsuccessful — ${details.customerName} — ${options.amountLabel}`;

  const body =
    `A customer’s card payment did not complete on the ${businessName} website.\n` +
    `No card payment was taken. Contact details are below so you can follow up.\n\n` +
    `CUSTOMER\n` +
    `${"=".repeat(40)}\n` +
    `Name: ${details.customerName}\n` +
    `Email: ${details.customerEmail}\n` +
    `Mobile: ${details.mobileNumber || "Not provided"}\n\n` +
    `TRIP\n` +
    `${"=".repeat(40)}\n` +
    `${formatTripSchedule(details)}\n\n` +
    `PAYMENT\n` +
    `${"=".repeat(40)}\n` +
    `Quoted amount: ${options.amountLabel}\n` +
    `Checkout id: ${options.checkoutId}\n` +
    (options.checkoutReference ? `Checkout reference: ${options.checkoutReference}\n` : "") +
    `Status: ${status} (not paid)\n` +
    formatOwnerAttributionBlock(details);

  return { subject, body };
}

export function formatPaidAmount(amount: number, currency = "GBP"): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount);
}

export type TrackingReminderDetails = {
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  /** Invoice / payment / checkout reference shown to the customer */
  bookingReference?: string;
};

function formatTripDateTime(tripDate: string, tripTime: string): string {
  if (!tripDate || !tripTime) {
    return "";
  }

  const date = formatDisplayDateDmy(tripDate);
  const time = formatDisplayTime(tripTime);
  return date ? `${date} at ${time} (${UK_LOCAL_TIME_LABEL})` : "";
}

function buildTrackingReminderHtml(
  details: TrackingReminderDetails,
  trackUrl: string,
  businessName: string,
): string {
  const customerName = escapeHtml(details.customerName);
  const pickup = escapeHtml(details.pickupLabel);
  const dropoff = escapeHtml(details.dropoffLabel);
  const when = escapeHtml(formatTripDateTime(details.tripDate, details.tripTime));
  const bookingReference = details.bookingReference?.trim()
    ? escapeHtml(details.bookingReference.trim())
    : "";

  return lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>Live tracking — ${escapeHtml(businessName)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:${NAVY};padding:28px 32px;text-align:center;">
              ${businessEmailLogoHtml()}
              <div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">${escapeHtml(businessName)}</div>
              <div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">Your driver tracking is now available</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 8px;font-size:15px;line-height:1.7;color:#334155;">
              <p style="margin:0 0 16px;">Hi ${customerName}, live driver tracking for your transfer is now available. Use the secure link below to open your tracking page.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                <tr>
                  <td style="padding:20px 24px;font-size:14px;line-height:1.8;color:#475569;">
                    ${when ? `<strong>Pickup time:</strong> ${when}<br />` : ""}
                    ${bookingReference ? `<strong>Booking reference:</strong> ${bookingReference}<br />` : ""}
                    <strong>Pickup:</strong> ${pickup}<br />
                    <strong>Drop-off:</strong> ${dropoff}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 32px 28px;text-align:center;">
              <a href="${escapeHtml(trackUrl)}" style="display:inline-block;background:${NAVY};color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 28px;border-radius:8px;">Track Your Driver</a>
              <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#64748b;">Or copy this link:<br /><a href="${escapeHtml(trackUrl)}" style="color:${NAVY};word-break:break-all;">${escapeHtml(trackUrl)}</a></p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 32px;font-size:13px;line-height:1.7;color:#64748b;">
              <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong><br />
              Questions? <a href="mailto:${BUSINESS_EMAIL}" style="color:${NAVY};">${BUSINESS_EMAIL}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);
}

export function buildTrackingReminderEmail(
  details: TrackingReminderDetails,
  trackUrl: string,
  businessName = "My Airport Taxi NI",
): CustomerPaidBookingEmail {
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const subject = `Your driver tracking is now available | ${businessName}`;
  const bookingReference = details.bookingReference?.trim();

  const text =
    `Hi ${details.customerName},\n\n` +
    `Live driver tracking for your transfer is now available.\n\n` +
    (when ? `Pickup time: ${when}\n` : "") +
    (bookingReference ? `Booking reference: ${bookingReference}\n` : "") +
    `Pickup: ${details.pickupLabel}\n` +
    `Drop-off: ${details.dropoffLabel}\n\n` +
    `Track Your Driver:\n${trackUrl}\n\n` +
    `${businessName}\n${BUSINESS_WEBSITE}`;

  const html = buildTrackingReminderHtml(details, trackUrl, businessName);

  return { subject, text, html };
}

export type RefundConfirmationDetails = {
  customerName: string;
  paymentReference: string;
  refundAmount: string;
  tripLabel: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
};

function buildRefundConfirmationHtml(
  details: RefundConfirmationDetails,
  businessName: string,
): string {
  const customerName = escapeHtml(details.customerName);
  const when = escapeHtml(formatTripDateTime(details.tripDate, details.tripTime));

  return lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>Refund confirmation — ${escapeHtml(businessName)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:${NAVY};padding:28px 32px;text-align:center;">
              ${businessEmailLogoHtml()}
              <div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">Refund confirmation</div>
              <div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">Your refund is on its way, ${customerName}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 8px;font-size:15px;line-height:1.7;color:#334155;">
              <p style="margin:0 0 16px;">We've processed a refund of <strong style="color:${NAVY};font-size:17px;">${escapeHtml(details.refundAmount)}</strong> for your booking with ${escapeHtml(businessName)}. The amount should return to your original payment method within <strong>5&ndash;7 working days</strong>, depending on your bank or card provider.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 32px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
                <tr>
                  <td style="padding:20px 24px;">
                    <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:${ACCENT};font-weight:bold;margin-bottom:12px;">Refund summary</div>
                    <div style="font-size:28px;font-weight:bold;color:${NAVY};line-height:1.2;margin-bottom:12px;">${escapeHtml(details.refundAmount)}</div>
                    <div style="font-size:14px;line-height:1.8;color:#475569;">
                      <strong>Original reference:</strong> ${escapeHtml(details.paymentReference)}<br />
                      <strong>Trip:</strong> ${escapeHtml(details.tripLabel)}<br />
                      ${when ? `<strong>Journey:</strong> ${when}<br />` : ""}
                      <strong>Pickup:</strong> ${escapeHtml(details.pickupLabel)}<br />
                      <strong>Drop-off:</strong> ${escapeHtml(details.dropoffLabel)}<br />
                      <strong>Status:</strong> Cancelled and refunded
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 32px 28px;font-size:14px;line-height:1.7;color:#475569;">
              <p style="margin:0;">If you have any questions about this refund, reply to this email or contact us at <a href="mailto:${BUSINESS_EMAIL}" style="color:${NAVY};">${BUSINESS_EMAIL}</a>.</p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 32px;font-size:13px;line-height:1.7;color:#64748b;">
              <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong><br />
              <a href="${BUSINESS_WEBSITE}" style="color:${NAVY};">${BUSINESS_WEBSITE.replace(/^https:\/\//, "")}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);
}

export function buildCustomerRefundConfirmationEmail(
  details: RefundConfirmationDetails,
  businessName = "My Airport Taxi NI",
): CustomerPaidBookingEmail {
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const subject = `Refund confirmation — ${details.refundAmount} — ${businessName}`;

  const text =
    `Hi ${details.customerName},\n\n` +
    `Refund amount: ${details.refundAmount}\n\n` +
    `We've processed a refund of ${details.refundAmount} for your booking with ${businessName}.\n\n` +
    `Original reference: ${details.paymentReference}\n` +
    `Trip: ${details.tripLabel}\n` +
    (when ? `Journey: ${when}\n` : "") +
    `Pickup: ${details.pickupLabel}\n` +
    `Drop-off: ${details.dropoffLabel}\n\n` +
    `The refund should appear on your original payment method within 5-7 working days.\n\n` +
    `Questions? Contact us at ${BUSINESS_EMAIL}.\n\n` +
    `${businessName}\n${BUSINESS_WEBSITE}`;

  const html = buildRefundConfirmationHtml(details, businessName);

  return { subject, text, html };
}

export function buildOwnerRefundConfirmationEmail(
  details: RefundConfirmationDetails,
  businessName = "My Airport Taxi NI",
): { subject: string; body: string } {
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const subject = `Refund issued — ${details.customerName} — ${details.refundAmount}`;

  const body =
    `A refund was issued via ${businessName}.\n\n` +
    `CUSTOMER\n${"=".repeat(40)}\n` +
    `Name: ${details.customerName}\n\n` +
    `REFUND\n${"=".repeat(40)}\n` +
    `Amount refunded: ${details.refundAmount}\n` +
    `Original reference: ${details.paymentReference}\n\n` +
    `TRIP\n${"=".repeat(40)}\n` +
    `Trip: ${details.tripLabel}\n` +
    (when ? `Journey: ${when}\n` : "") +
    `Pickup: ${details.pickupLabel}\n` +
    `Drop-off: ${details.dropoffLabel}\n\n` +
    `Calendar events marked as cancelled and the booking marked as refunded on the driver dashboard.`;

  return { subject, body };
}

export type CancellationEmailDetails = RefundConfirmationDetails & {
  /** Customer-facing MAT-#### reference; customer copy falls back to the payment reference. */
  customerReference?: string;
  refundAmountValue: number;
  originalAmount: string;
  originalAmountValue: number;
  cumulativeRefunded: string;
  remainingPaid: string;
  cancelBooking: boolean;
  within24h: boolean;
  /** The booking was moved after it was made, so its deadline is not 24 hours before the current pickup. */
  deadlineKept?: boolean;
  reasonCategory: string;
  customerFacingReason?: string;
  bookingRemainsActive: boolean;
  actionKind: string;
  cancelledLeg?: "outbound" | "return";
  /** Internal only — never included in customer-facing emails. */
  ownerNotes?: string;
  auditId?: string;
  sumUpTransactionId?: string;
  cumulativeRefundedValue?: number;
  amountRetained?: string;
  /** When the customer cancelled (ISO); shown to them as "Cancellation received". */
  cancellationReceivedAt?: string;
  /** The refund is exactly the booking's Meet & Greet charge (named in the customer email). */
  meetGreetRefund?: boolean;
  paymentStatusAfter?: string;
  operationalStatusAfter?: string;
  initiatedBy?: string;
};

function isFullyRefundedMoney(details: CancellationEmailDetails): boolean {
  const remainingNum = Number(String(details.remainingPaid).replace(/[^\d.]/g, ""));
  if (Number.isFinite(remainingNum) && remainingNum <= 0.001) return true;
  return details.originalAmountValue - details.refundAmountValue < 0.01;
}

function customerRefundTypeLabel(
  details: CancellationEmailDetails,
  fullyRefunded: boolean,
): string {
  if (details.cancelBooking && details.refundAmountValue > 0) {
    return "Cancellation & Refund";
  }
  if (fullyRefunded) return "Full Refund";
  return "Partial Refund";
}

function customerBookingStatusLabel(details: CancellationEmailDetails): string {
  if (details.operationalStatusAfter?.trim()) {
    return details.operationalStatusAfter.trim();
  }
  if (details.cancelBooking || !details.bookingRemainsActive) {
    return "Cancelled";
  }
  return "Confirmed — journey remains booked as scheduled";
}

function reasonLabelForOwner(reasonCategory: string): string {
  if (reasonCategory in REFUND_REASON_LABELS) {
    return REFUND_REASON_LABELS[reasonCategory as RefundReasonCategory];
  }
  return reasonCategory;
}

/**
 * Dedicated owner audit body for refund/cancellation outcomes.
 * Includes internal notes and references that must never go to the customer.
 */
export function buildOwnerRefundAuditEmailBody(
  details: CancellationEmailDetails,
  businessName = "My Airport Taxi NI",
): string {
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const cumulativeLabel =
    details.cumulativeRefundedValue != null
      ? formatPaidAmount(details.cumulativeRefundedValue)
      : details.cumulativeRefunded;
  const timestamp = new Date().toISOString();
  const notes = details.ownerNotes?.trim() || "(none)";

  return (
    `Refund / cancellation audit — ${businessName}\n\n` +
    `CUSTOMER\n${"=".repeat(40)}\n` +
    `Name: ${details.customerName}\n` +
    `Booking reference: ${details.paymentReference}\n\n` +
    `OPERATION\n${"=".repeat(40)}\n` +
    `Reason: ${reasonLabelForOwner(details.reasonCategory)}\n` +
    `Action kind: ${details.actionKind}\n` +
    `Initiated by: ${details.initiatedBy?.trim() || "owner"}\n` +
    `Owner notes (internal): ${notes}\n` +
    (details.customerFacingReason
      ? `Customer-facing reason: ${details.customerFacingReason}\n`
      : "") +
    `Past the cancellation deadline: ${details.within24h ? "Yes" : "No"}\n` +
    (details.cancellationReceivedAt
      ? `Cancellation received: ${formatCancellationReceived(details.cancellationReceivedAt)}\n`
      : "") +
    `\nMONEY\n${"=".repeat(40)}\n` +
    `Amount refunded (this operation): ${details.refundAmount}\n` +
    `Cumulative refunded to date: ${cumulativeLabel}\n` +
    `Original payment: ${details.originalAmount}\n` +
    `Remaining balance: ${details.remainingPaid}\n` +
    (details.amountRetained ? `Amount retained: ${details.amountRetained}\n` : "") +
    (details.paymentStatusAfter
      ? `Payment status after: ${details.paymentStatusAfter}\n`
      : "") +
    `\nBOOKING STATUS\n${"=".repeat(40)}\n` +
    `Cancel booking: ${details.cancelBooking ? "Yes" : "No"}\n` +
    (details.cancelledLeg ? `Cancelled leg: ${details.cancelledLeg}\n` : "") +
    `Booking remains active: ${details.bookingRemainsActive ? "Yes" : "No"}\n` +
    `Booking status: ${customerBookingStatusLabel(details)}\n` +
    (details.operationalStatusAfter
      ? `Operational status after: ${details.operationalStatusAfter}\n`
      : "") +
    `\nREFERENCES\n${"=".repeat(40)}\n` +
    (details.sumUpTransactionId
      ? `Card transaction / reference: ${details.sumUpTransactionId}\n`
      : `Card transaction / reference: (not recorded)\n`) +
    `Payment / booking reference: ${details.paymentReference}\n` +
    (details.auditId ? `Audit ID: ${details.auditId}\n` : "Audit ID: (not recorded)\n") +
    `Timestamp: ${timestamp}\n\n` +
    `TRIP\n${"=".repeat(40)}\n` +
    `Trip: ${details.tripLabel}\n` +
    (when ? `Journey: ${when}\n` : "") +
    `Pickup: ${details.pickupLabel}\n` +
    `Drop-off: ${details.dropoffLabel}\n`
  );
}

function buildOwnerCancellationEmail(
  details: CancellationEmailDetails,
  subject: string,
  businessName: string,
): { subject: string; body: string } {
  return {
    subject,
    body: buildOwnerRefundAuditEmailBody(details, businessName),
  };
}

/** Customer-facing refund/cancellation intent paragraph(s). Never includes ownerNotes. */
function buildCustomerRefundIntentCopy(details: CancellationEmailDetails): {
  fullyRefunded: boolean;
  refundType: string;
  intentText: string;
  intentHtml: string;
  bookingStatus: string;
} {
  const fullyRefunded = isFullyRefundedMoney(details);
  const refundType = customerRefundTypeLabel(details, fullyRefunded);
  const bookingStatus = customerBookingStatusLabel(details);
  const remainsActive = details.bookingRemainsActive && !details.cancelBooking;
  const amount = details.refundAmount;
  const cancelledLegLabel =
    details.cancelledLeg === "return"
      ? "return journey"
      : details.cancelledLeg === "outbound"
        ? "outbound journey"
        : null;
  const remainingLegLabel =
    details.cancelledLeg === "return"
      ? "outbound journey"
      : details.cancelledLeg === "outbound"
        ? "return journey"
        : null;

  let intentText: string;
  let intentHtml: string;

  if (cancelledLegLabel && remainingLegLabel) {
    intentText =
      (details.refundAmountValue > 0
        ? `A refund of ${amount} has been issued to your original payment method for the cancelled ${cancelledLegLabel}. ${REFUND_FUNDS_TIMING}\n\n`
        : `Your ${cancelledLegLabel} has been cancelled.\n\n`) +
      `Your ${remainingLegLabel} remains booked as scheduled.`;
    intentHtml =
      (details.refundAmountValue > 0
        ? `<p>A refund of <strong>${escapeHtml(amount)}</strong> has been issued to your original payment method for the cancelled ${escapeHtml(cancelledLegLabel)}. ${escapeHtml(REFUND_FUNDS_TIMING)}</p>`
        : `<p>Your ${escapeHtml(cancelledLegLabel)} has been cancelled.</p>`) +
      `<p><strong>Your ${escapeHtml(remainingLegLabel)} remains booked as scheduled.</strong></p>`;
  } else if (details.cancelBooking && details.refundAmountValue > 0) {
    intentText =
      `Your booking has been cancelled. A refund of ${amount} has been issued to your original payment method. ${REFUND_FUNDS_TIMING}`;
    intentHtml =
      `<p>Your booking has been cancelled. A refund of <strong>${escapeHtml(amount)}</strong> has been issued to your original payment method. ${escapeHtml(REFUND_FUNDS_TIMING)}</p>`;
  } else if (fullyRefunded && remainsActive) {
    intentText =
      `A full refund of ${amount} has been issued to your original payment method. ${REFUND_FUNDS_TIMING}\n\n` +
      `Your journey has NOT been cancelled and remains booked as scheduled.`;
    intentHtml =
      `<p>A full refund of <strong>${escapeHtml(amount)}</strong> has been issued to your original payment method. ${escapeHtml(REFUND_FUNDS_TIMING)}</p>` +
      `<p><strong>Your journey has NOT been cancelled and remains booked as scheduled.</strong></p>`;
  } else if (!fullyRefunded && details.refundAmountValue > 0) {
    intentText =
      `A partial refund of ${amount} has been issued to your original payment method. ${REFUND_FUNDS_TIMING}` +
      (remainsActive
        ? `\n\nYour journey remains booked as scheduled.`
        : details.cancelBooking
          ? `\n\nYour booking has been cancelled.`
          : "");
    intentHtml =
      `<p>A partial refund of <strong>${escapeHtml(amount)}</strong> has been issued to your original payment method. ${escapeHtml(REFUND_FUNDS_TIMING)}</p>` +
      (remainsActive
        ? `<p>Your journey remains booked as scheduled.</p>`
        : details.cancelBooking
          ? `<p>Your booking has been cancelled.</p>`
          : "");
  } else {
    intentText =
      `A refund of ${amount} has been issued to your original payment method. ${REFUND_FUNDS_TIMING}`;
    intentHtml =
      `<p>A refund of <strong>${escapeHtml(amount)}</strong> has been issued to your original payment method. ${escapeHtml(REFUND_FUNDS_TIMING)}</p>`;
  }

  return { fullyRefunded, refundType, intentText, intentHtml, bookingStatus };
}

function customerFacingCancellationRef(details: CancellationEmailDetails): string {
  return details.customerReference?.trim().toUpperCase() || details.paymentReference;
}

function buildCustomerRefundDetailsBlock(details: CancellationEmailDetails): {
  text: string;
  html: string;
} {
  const { fullyRefunded, refundType, bookingStatus } = buildCustomerRefundIntentCopy(details);
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const showCumulative =
    details.refundAmountValue > 0 &&
    (details.cumulativeRefunded.trim() !== details.refundAmount.trim() || !fullyRefunded);

  const text =
    `Customer: ${details.customerName}\n` +
    `Booking reference: ${customerFacingCancellationRef(details)}\n` +
    `Refund type: ${refundType}\n` +
    `Amount refunded: ${details.refundAmount}\n` +
    (showCumulative ? `Total refunded to date: ${details.cumulativeRefunded}\n` : "") +
    `Original payment amount: ${details.originalAmount}\n` +
    `Booking status: ${bookingStatus}\n` +
    `Original payment method: Card — refund returned to your original payment method\n` +
    `Trip: ${details.tripLabel}\n` +
    (when ? `When: ${when}\n` : "") +
    `Pickup: ${details.pickupLabel}\n` +
    `Drop-off: ${details.dropoffLabel}\n` +
    (details.customerFacingReason ? `Note: ${details.customerFacingReason}\n` : "");

  const html =
    `<p>` +
    `<strong>Customer:</strong> ${escapeHtml(details.customerName)}<br/>` +
    `<strong>Booking reference:</strong> ${escapeHtml(customerFacingCancellationRef(details))}<br/>` +
    `<strong>Refund type:</strong> ${escapeHtml(refundType)}<br/>` +
    `<strong>Amount refunded:</strong> ${escapeHtml(details.refundAmount)}<br/>` +
    (showCumulative
      ? `<strong>Total refunded to date:</strong> ${escapeHtml(details.cumulativeRefunded)}<br/>`
      : "") +
    `<strong>Original payment amount:</strong> ${escapeHtml(details.originalAmount)}<br/>` +
    `<strong>Booking status:</strong> ${escapeHtml(bookingStatus)}<br/>` +
    `<strong>Original payment method:</strong> Card — refund returned to your original payment method<br/>` +
    `<strong>Trip:</strong> ${escapeHtml(details.tripLabel)}<br/>` +
    (when ? `<strong>When:</strong> ${escapeHtml(when)}<br/>` : "") +
    `<strong>Pickup:</strong> ${escapeHtml(details.pickupLabel)}<br/>` +
    `<strong>Drop-off:</strong> ${escapeHtml(details.dropoffLabel)}` +
    (details.customerFacingReason
      ? `<br/><strong>Note:</strong> ${escapeHtml(details.customerFacingReason)}`
      : "") +
    `</p>`;

  return { text, html };
}

const CUSTOMER_CANCELLATION_OPENING = "Your booking has been successfully cancelled.";

const NON_REFUNDABLE_WITHIN_24H_PAYMENT =
  "As we received your cancellation less than 24 hours before your scheduled pickup, no refund is due under the cancellation terms agreed when you booked, subject to your statutory rights.";

/** The same decision when the booking was moved: the deadline stayed where it was. */
const NON_REFUNDABLE_AFTER_CHANGE_PAYMENT =
  "Your booking was changed after you made it, and changing a booking does not extend its cancellation deadline. As we received your cancellation after that deadline, no refund is due under the cancellation terms agreed when you booked, subject to your statutory rights.";

const nonRefundablePayment = (details: { deadlineKept?: boolean }) =>
  details.deadlineKept ? NON_REFUNDABLE_AFTER_CHANGE_PAYMENT : NON_REFUNDABLE_WITHIN_24H_PAYMENT;

const CUSTOMER_POLICY_ACCEPTED_LINE = "You can read our Cancellation Policy and Terms & Conditions here:";
const CANCELLATION_POLICY_URL = `${BUSINESS_WEBSITE}${CANCELLATION_POLICY_PATH}`;

/** Late cancellation: the unpaid balance (cash or card) is never chased. Kept gentle on purpose. */
const NO_FURTHER_PAYMENT_LINE = "There is nothing more for you to pay for this booking.";

const CUSTOMER_STATUTORY_RIGHTS_LINE = "Your statutory rights are not affected.";

/** Customer cancellation emails only. Stored pickup date/time stay UK wall-clock. */
/** "6 November 2026 at 7:45pm" in UK time. */
export function formatCancellationReceived(iso: string | undefined): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: UK_TIME_ZONE,
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const dayPeriod = String(parts.dayPeriod ?? "").toLowerCase().replace(/\./g, "").replace(/\s/g, "");
  return `${parts.day} ${parts.month} ${parts.year} at ${parts.hour}:${parts.minute}${dayPeriod}`;
}

function formatCustomerFacingCancellationWhen(tripDate: string, tripTime: string): string {
  const iso = String(tripDate || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const clock = String(tripTime || "").trim().match(/^(\d{1,2}):(\d{2})/);
  if (!iso || !clock) return formatTripDateTime(tripDate, tripTime);
  const formattedDate = new Intl.DateTimeFormat("en-GB", {
    timeZone: UK_TIME_ZONE,
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), 12)));
  const hours = Number(clock[1]);
  const minutes = clock[2];
  const suffix = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 || 12;
  return `${formattedDate} · ${hour12}:${minutes}${suffix}`;
}

function customerCancellationClosing(businessName: string): string {
  return `Thank you for choosing ${businessName}. We hope we can welcome you on another journey in the future.`;
}

function buildCustomerCancellationConfirmation(input: {
  details: CancellationEmailDetails;
  businessName: string;
  paymentParagraphs: string[];
  statutoryRights: boolean;
  /** Point to the cancellation policy and terms the customer accepted when booking. */
  policyLink?: boolean;
}): { text: string; html: string } {
  const { details, businessName } = input;
  const when = formatCustomerFacingCancellationWhen(details.tripDate, details.tripTime);
  const ref = customerFacingCancellationRef(details);
  const closing = customerCancellationClosing(businessName);
  const route = [details.pickupLabel, details.dropoffLabel].filter(Boolean).join(" → ");
  const paymentText = input.paymentParagraphs.join("\n\n");
  const received = formatCancellationReceived(details.cancellationReceivedAt);
  const text =
    `Hi ${customerFirstName(details.customerName)},\n\n` +
    `${CUSTOMER_CANCELLATION_OPENING}\n\n` +
    `${details.tripLabel}\n` +
    (when ? `${when}\n` : "") +
    (route ? `${route}\n` : "") +
    `\nBooking reference\n${ref}\n` +
    (received ? `\nCancellation received\n${received}\n` : "") +
    `\n` +
    `About your payment\n\n${paymentText}\n\n` +
    (input.policyLink ? `${CUSTOMER_POLICY_ACCEPTED_LINE}\n${CANCELLATION_POLICY_URL}\n${BUSINESS_WEBSITE}/terms/\n\n` : "") +
    (input.statutoryRights ? `${CUSTOMER_STATUTORY_RIGHTS_LINE}\n\n` : "") +
    `${closing}\n\n` +
    `${businessName}\n${BUSINESS_WEBSITE}`;

  const paymentHtml = input.paymentParagraphs
    .map(
      (paragraph) =>
        `<p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:#334155;">${escapeHtml(paragraph)}</p>`,
    )
    .join("");
  const policyHtml = input.policyLink
    ? `<p style="margin:0 0 12px;font-size:16px;line-height:1.5;color:#334155;">You can read our ` +
      `<a href="${CANCELLATION_POLICY_URL}" style="color:${NAVY};">Cancellation Policy</a> and ` +
      `<a href="${BUSINESS_WEBSITE}/terms/" style="color:${NAVY};">Terms &amp; Conditions</a>.</p>`
    : "";
  const statutoryHtml = input.statutoryRights
    ? `<p style="margin:4px 0 0;font-size:12px;line-height:1.45;color:#64748b;">${escapeHtml(CUSTOMER_STATUTORY_RIGHTS_LINE)}</p>`
    : "";

  const html = lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
<title>Cancellation confirmed — ${escapeHtml(businessName)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;-webkit-text-size-adjust:100%;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;">
<tr><td style="background:${NAVY};padding:28px 24px 26px;text-align:center;">
${businessEmailLogoHtml()}
<div style="margin-top:18px;font-size:12px;line-height:1.3;letter-spacing:0.14em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">Cancellation confirmed</div>
<div style="margin-top:8px;font-size:26px;line-height:1.25;color:#ffffff;font-weight:bold;">Booking cancelled</div>
<div style="margin-top:10px;font-size:13px;line-height:1.4;color:#c9d4e0;">Booking reference: ${escapeHtml(ref)}</div>
</td></tr>
<tr><td style="padding:28px 22px 8px;font-size:16px;line-height:1.5;color:#334155;">
<p style="margin:0 0 18px;">Hi ${escapeHtml(customerFirstName(details.customerName))},</p>
<p style="margin:0 0 18px;">${escapeHtml(CUSTOMER_CANCELLATION_OPENING)}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
<tr><td style="padding:18px 18px 16px;">
<div style="font-size:17px;line-height:1.35;font-weight:bold;color:${NAVY};">${escapeHtml(details.tripLabel)}</div>
${when ? `<div style="margin-top:6px;font-size:16px;line-height:1.45;color:#334155;">${escapeHtml(when)}</div>` : ""}
${route ? `<div style="margin-top:8px;font-size:14px;line-height:1.45;color:#64748b;">${escapeHtml(route)}</div>` : ""}
<div style="margin-top:16px;font-size:12px;line-height:1.3;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">Booking reference</div>
<div style="margin-top:3px;font-size:15px;line-height:1.4;color:${NAVY};">${escapeHtml(ref)}</div>
${received ? `<div style="margin-top:14px;font-size:12px;line-height:1.3;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">Cancellation received</div>
<div style="margin-top:3px;font-size:15px;line-height:1.4;color:${NAVY};">${escapeHtml(received)}</div>` : ""}
</td></tr>
</table>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 8px;background:#f7f8fa;border:1px solid #e6ebf0;border-radius:12px;">
<tr><td style="padding:18px 18px 16px;">
<div style="margin:0 0 10px;font-size:15px;line-height:1.35;font-weight:bold;color:${NAVY};">About your payment</div>
${paymentHtml}
${policyHtml}
${statutoryHtml}
</td></tr>
</table>
</td></tr>
<tr><td style="padding:8px 22px 28px;font-size:16px;line-height:1.5;color:#334155;">
<p style="margin:0;">${escapeHtml(closing)}</p>
</td></tr>
<tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:18px 22px;font-size:13px;line-height:1.5;color:#64748b;">
<strong style="color:${NAVY};">${escapeHtml(businessName)}</strong><br />
<a href="${BUSINESS_WEBSITE}" style="color:${NAVY};text-decoration:none;">${BUSINESS_WEBSITE.replace(/^https:\/\//, "")}</a>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`);

  return { text, html };
}

/**
 * Choose the correct customer + owner email for a refund/cancellation outcome.
 * Never returns a customer “refund completed” template when refundAmountValue is 0
 * unless it is an explicit cancellation notice.
 * Customer emails never include ownerNotes.
 */
export function buildCustomerCancellationEmails(
  details: CancellationEmailDetails,
  businessName = "My Airport Taxi NI",
): {
  customer: CustomerPaidBookingEmail | null;
  owner: { subject: string; body: string } | null;
} {
  const when = formatTripDateTime(details.tripDate, details.tripTime);
  const ref = customerFacingCancellationRef(details);
  const isBusiness = details.reasonCategory === "business_cancelled";

  // Business cancels → apology + refund/cancellation confirmation (when money returned).
  if (isBusiness && details.cancelBooking) {
    if (details.refundAmountValue > 0) {
      const { intentText, intentHtml, refundType } = buildCustomerRefundIntentCopy(details);
      const detailsBlock = buildCustomerRefundDetailsBlock(details);
      const subject = `Cancellation & Refund – ${ref}`;
      const text =
        `Hi ${customerFirstName(details.customerName)},\n\n` +
        `We're sorry — ${businessName} has had to cancel your booking.\n\n` +
        `${intentText}\n\n` +
        `${detailsBlock.text}\n` +
        `We apologise for the inconvenience and hope to welcome you again soon.\n\n` +
        `${businessName}\n${BUSINESS_WEBSITE}`;
      const html = buildSimpleBrandedEmailHtml({
        title: refundType,
        headline: `We're sorry, ${escapeHtml(details.customerName)}`,
        bodyHtml:
          `<p>We're sorry — ${escapeHtml(businessName)} has had to cancel your booking.</p>` +
          intentHtml +
          detailsBlock.html +
          `<p>We apologise for the inconvenience and hope to welcome you again soon.</p>`,
        businessName,
      });
      return {
        customer: { subject, text, html },
        owner: buildOwnerCancellationEmail(
          details,
          `Business cancellation — ${details.customerName} — ${ref}`,
          businessName,
        ),
      };
    }

    const subject = `Booking Cancellation Confirmed – ${ref}`;
    const text =
      `Hi ${customerFirstName(details.customerName)},\n\n` +
      `We're sorry — ${businessName} has had to cancel your booking ${ref}.\n\n` +
      `Trip: ${details.tripLabel}\n` +
      (when ? `When: ${when}\n` : "") +
      `Pickup: ${details.pickupLabel}\n` +
      `Drop-off: ${details.dropoffLabel}\n\n` +
      `Please contact us if you have any questions about payment.\n\n` +
      `We apologise for the inconvenience and hope to welcome you again soon.\n\n` +
      `${businessName}\n${BUSINESS_WEBSITE}`;
    const html = buildSimpleBrandedEmailHtml({
      title: "Booking cancelled",
      headline: `We're sorry, ${escapeHtml(details.customerName)}`,
      bodyHtml:
        `<p>We have had to cancel booking <strong>${escapeHtml(ref)}</strong>.</p>` +
        `<p>${escapeHtml(details.tripLabel)}${when ? `<br/>${escapeHtml(when)}` : ""}<br/>` +
        `${escapeHtml(details.pickupLabel)} → ${escapeHtml(details.dropoffLabel)}</p>` +
        `<p>Please contact us if you have any questions about payment.</p>`,
      businessName,
    });
    return {
      customer: { subject, text, html },
      owner: buildOwnerCancellationEmail(
        details,
        `Business cancellation — ${details.customerName} — ${ref}`,
        businessName,
      ),
    };
  }

  // Cancel within 24h, no refund
  if (details.cancelBooking && details.refundAmountValue <= 0 && details.within24h) {
    const subject = `Booking Cancellation Confirmed – ${ref}`;
    const confirmation = buildCustomerCancellationConfirmation({
      details,
      businessName,
      // "subject to your statutory rights" is in the non-refundable sentence itself.
      statutoryRights: false,
      policyLink: true,
      paymentParagraphs: [nonRefundablePayment(details), NO_FURTHER_PAYMENT_LINE],
    });
    return {
      customer: { subject, text: confirmation.text, html: lightCustomerEmailHtml(confirmation.html) },
      owner: buildOwnerCancellationEmail(
        details,
        `Cancellation (<24h, no refund) — ${details.customerName} — ${ref}`,
        businessName,
      ),
    };
  }

  // Cancel within 24h with a goodwill part refund (e.g. Meet & Greet): fare otherwise kept.
  if (
    details.cancelBooking &&
    details.within24h &&
    details.refundAmountValue > 0 &&
    !isFullyRefundedMoney(details)
  ) {
    const subject = `Booking Cancellation Confirmed – ${ref}`;
    const what = details.meetGreetRefund
      ? `the Meet & Greet charge of ${details.refundAmount}`
      : details.refundAmount;
    const confirmation = buildCustomerCancellationConfirmation({
      details,
      businessName,
      // "subject to your statutory rights" is in the non-refundable sentence itself.
      statutoryRights: false,
      policyLink: true,
      paymentParagraphs: [
        nonRefundablePayment(details),
        `As a goodwill gesture, we have refunded ${what} to your original payment method. ${REFUND_FUNDS_TIMING}`,
        NO_FURTHER_PAYMENT_LINE,
      ],
    });
    return {
      customer: { subject, text: confirmation.text, html: lightCustomerEmailHtml(confirmation.html) },
      owner: buildOwnerCancellationEmail(
        details,
        `Cancellation (<24h, goodwill refund ${details.refundAmount}) — ${details.customerName} — ${ref}`,
        businessName,
      ),
    };
  }

  // Cancel >24h with full refund (explicit parentheses — avoid && / || precedence bugs)
  if (
    details.cancelBooking &&
    details.refundAmountValue > 0 &&
    !details.within24h &&
    (details.remainingPaid.replace(/[^\d.]/g, "") === "0" ||
      details.originalAmountValue - details.refundAmountValue < 0.01)
  ) {
    const subject = `Cancellation & Refund – ${ref}`;
    const confirmation = buildCustomerCancellationConfirmation({
      details,
      businessName,
      statutoryRights: false,
      paymentParagraphs: [
        `A refund of ${details.refundAmount} has been issued to your original payment method. ${REFUND_FUNDS_TIMING}`,
        details.deadlineKept ? "Your cancellation was received before your cancellation deadline." : "Your cancellation was received at least 24 hours before pickup.",
      ],
    });
    return {
      customer: { subject, text: confirmation.text, html: lightCustomerEmailHtml(confirmation.html) },
      owner: buildOwnerCancellationEmail(
        details,
        `Cancellation & refund — ${details.customerName} — ${details.refundAmount}`,
        businessName,
      ),
    };
  }

  // Partial or full refund while booking may remain active or be cancelled
  if (details.refundAmountValue > 0) {
    const { fullyRefunded, intentText, intentHtml, refundType } =
      buildCustomerRefundIntentCopy(details);
    const detailsBlock = buildCustomerRefundDetailsBlock(details);
    const remainsActive = details.bookingRemainsActive && !details.cancelBooking;

    const subject =
      details.cancelBooking
        ? `Cancellation & Refund – ${ref}`
        : fullyRefunded && remainsActive
          ? `Full Refund Issued – Booking Remains Confirmed – ${ref}`
          : fullyRefunded
            ? `Full Refund Issued – ${ref}`
            : `Partial Refund Issued – ${ref}`;

    const text =
      `Hi ${customerFirstName(details.customerName)},\n\n` +
      `${intentText}\n\n` +
      `${detailsBlock.text}\n` +
      `${businessName}\n${BUSINESS_WEBSITE}`;

    const html = buildSimpleBrandedEmailHtml({
      title: refundType,
      headline: `${escapeHtml(refundType)} — ${escapeHtml(ref)}`,
      bodyHtml: intentHtml + detailsBlock.html,
      businessName,
    });

    return {
      customer: { subject, text, html },
      owner: buildOwnerCancellationEmail(
        details,
        `${refundType} — ${details.customerName} — ${details.refundAmount}`,
        businessName,
      ),
    };
  }

  // Cancel without refund outside the <24h template (e.g. goodwill cancel £0)
  if (details.cancelBooking) {
    const subject = `Booking Cancellation Confirmed – ${ref}`;
    const text =
      `Hi ${customerFirstName(details.customerName)},\n\n` +
      `Your booking ${ref} has been cancelled.\n\n` +
      `Customer: ${details.customerName}\n` +
      `Booking reference: ${ref}\n` +
      `Trip: ${details.tripLabel}\n` +
      (when ? `When: ${when}\n` : "") +
      `Pickup: ${details.pickupLabel}\n` +
      `Drop-off: ${details.dropoffLabel}\n\n` +
      `No refund was issued for this cancellation.\n\n` +
      `${businessName}\n${BUSINESS_WEBSITE}`;
    return {
      customer: {
        subject,
        text,
        html: buildSimpleBrandedEmailHtml({
          title: "Cancellation confirmed",
          headline: `Booking cancelled — ${escapeHtml(ref)}`,
          bodyHtml: `<p>Your booking has been cancelled. No refund was issued for this cancellation.</p>`,
          businessName,
        }),
      },
      owner: buildOwnerCancellationEmail(
        details,
        `Cancellation (no refund) — ${details.customerName} — ${ref}`,
        businessName,
      ),
    };
  }

  return { customer: null, owner: null };
}

function buildSimpleBrandedEmailHtml(input: {
  title: string;
  headline: string;
  bodyHtml: string;
  businessName: string;
}): string {
  return lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
<title>${escapeHtml(input.title)} — ${escapeHtml(input.businessName)}</title></head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;"><tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td style="background:${NAVY};padding:28px 32px;text-align:center;">
${businessEmailLogoHtml()}
<div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">${escapeHtml(input.title)}</div>
<div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">${input.headline}</div>
</td></tr>
<tr><td style="padding:28px 32px;font-size:15px;line-height:1.7;color:#334155;">${input.bodyHtml}</td></tr>
<tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:20px 32px;font-size:13px;color:#64748b;">
<strong style="color:${NAVY};">${escapeHtml(input.businessName)}</strong><br />
<a href="${BUSINESS_WEBSITE}" style="color:${NAVY};">${BUSINESS_WEBSITE.replace(/^https:\/\//, "")}</a>
</td></tr>
</table></td></tr></table>
</body></html>`);
}

export type GoogleReviewRequestDetails = {
  customerName: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  tripDate?: string;
  tripTime?: string;
};

/** Safe first-name greeting token — never empty. */
export function customerFirstName(fullName: string): string {
  const first = fullName.trim().split(/\s+/).filter(Boolean)[0];
  return first || "there";
}

function buildGoogleReviewRequestHtml(
  details: GoogleReviewRequestDetails,
  reviewUrl: string,
  businessName: string,
): string {
  const firstName = escapeHtml(customerFirstName(details.customerName));
  const safeReviewUrl = escapeHtml(reviewUrl);

  return lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>How was your journey — ${escapeHtml(businessName)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#ffffff;padding:20px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background:#ffffff;padding:24px 24px 20px;text-align:left;border-top:4px solid ${ACCENT};border-bottom:1px solid #e2e8f0;">
              ${businessEmailLogoHtml(200)}
              <h1 style="margin:20px 0 0;font-size:26px;line-height:1.25;letter-spacing:-0.5px;color:${NAVY};font-weight:bold;">How was your journey?</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 24px 0;font-size:15px;line-height:1.65;color:#334155;">
              <p style="margin:0 0 16px;font-weight:bold;">Hi ${firstName},</p>
              <p style="margin:0 0 16px;">Thank you for travelling with ${escapeHtml(businessName)}.<br />We hope you had a comfortable journey and felt well looked after.</p>
              <p style="margin:0;">As a small independent business, your support means a great deal to us. Every booking helps us grow, and we’re grateful you chose to travel with us.</p>
              <p style="margin:16px 0 0;">If you have a moment, please share your experience on Google. An honest review makes a real difference: it helps new customers feel confident booking with us and supports a small business like ours.</p>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 24px;text-align:left;">
              <a href="${safeReviewUrl}" style="display:inline-block;background:${ACCENT};color:${NAVY};text-decoration:none;font-size:15px;line-height:1.4;font-weight:bold;padding:14px 22px;border-radius:6px;">Leave a Google Review</a>
              <p style="margin:14px 0 0;font-size:12px;line-height:1.5;color:#64748b;">Or copy this link:<br /><a href="${safeReviewUrl}" style="color:${NAVY};word-break:break-all;">${safeReviewUrl}</a></p>
            </td>
          </tr>
          <tr>
            <td style="padding:0 24px 24px;font-size:15px;line-height:1.65;color:#334155;">
              <p style="margin:0 0 16px;">Thank you again for supporting ${escapeHtml(businessName)}. We’d love to welcome you back for your next journey.</p>
              <p style="margin:0;">Kind regards,<br /><strong>${escapeHtml(businessName)}</strong></p>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:18px 24px;font-size:12px;line-height:1.6;color:#64748b;">
              <strong style="color:${NAVY};">${escapeHtml(businessName)}</strong><br />
              <a href="${BUSINESS_WEBSITE}" style="color:${NAVY};">${BUSINESS_WEBSITE.replace(/^https:\/\//, "")}</a> ·
              Call <a href="tel:${BUSINESS_LANDLINE_TEL}" style="color:${NAVY};">${BUSINESS_LANDLINE_DISPLAY}</a> ·
              <a href="https://wa.me/${BUSINESS_WHATSAPP_DIGITS}" style="color:${NAVY};">WhatsApp @belfasttaxi</a>
            </td>
          </tr>
          <tr>
            <td style="background:${NAVY};padding:0 24px 18px;text-align:left;font-size:11px;line-height:1.5;color:#94a3b8;">
              Premium airport transfers across Northern Ireland · Belfast · Dublin · Derry
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);
}

export function buildGoogleReviewRequestEmail(
  details: GoogleReviewRequestDetails,
  reviewUrl: string,
  businessName = "My Airport Taxi NI",
): CustomerPaidBookingEmail {
  const firstName = customerFirstName(details.customerName);
  const subject = `How was your journey with ${businessName}?`;

  const text =
    `Hi ${firstName},\n\n` +
    `Thank you for travelling with ${businessName}.\n\n` +
    `We hope you had a comfortable journey and felt well looked after.\n\n` +
    `As a small independent business, your support means a great deal to us. Every booking helps us grow, and we’re grateful you chose to travel with us.\n\n` +
    `If you have a moment, please share your experience on Google. An honest review makes a real difference: it helps new customers feel confident booking with us and supports a small business like ours.\n\n` +
    `Leave a Google Review:\n${reviewUrl}\n\n` +
    `Thank you again for supporting ${businessName}. We’d love to welcome you back for your next journey.\n\n` +
    `Kind regards,\n` +
    `${businessName}\n` +
    `${BUSINESS_WEBSITE}`;

  const html = buildGoogleReviewRequestHtml(details, reviewUrl, businessName);

  return { subject, text, html };
}

/**
 * WhatsApp prefill for the same Google review request.
 * Uses the email text so the wording and review link cannot drift.
 */
export function buildGoogleReviewRequestWhatsAppMessage(
  details: GoogleReviewRequestDetails,
  reviewUrl?: string,
): string {
  const url = (reviewUrl?.trim() || resolveGoogleReviewUrl() || "").trim();
  return buildGoogleReviewRequestEmail(details, url).text;
}

export type ArrivalNotificationDetails = {
  customerName: string;
  bookedPickupTime?: string;
  pickupLabel?: string;
  isAirportPickup?: boolean;
  airportCode?: string | null;
  airportAccessOption?: CompanyVoiceAirportAccessOption | null;
  expressDropOffSelected?: boolean | null;
  expressDropOffAirport?: string | null;
  expressDropOffFee?: number | null;
  dublinArrivalTerminal?: "T1" | "T2" | string | null;
  /** @deprecated Operator identity must not appear in customer email. */
  driverFirstName?: string;
  /** @deprecated Not shown to customers — kept optional for call-site compatibility. */
  driverMobile?: string;
  /** @deprecated Vehicle details must not appear in customer email. */
  vehicleColour?: string;
  /** @deprecated Vehicle details must not appear in customer email. */
  partialRegistration?: string;
  /**
   * Private per-journey tracking link, active only after the driver starts sharing.
   */
  trackUrl?: string;
};

/** Customer message when the driver taps Arrived at Pickup. */
export function buildDriverArrivedPickupEmail(
  details: ArrivalNotificationDetails,
  businessName = "My Airport Taxi NI",
): CustomerPaidBookingEmail {
  void details.driverFirstName;
  void details.driverMobile;
  void details.vehicleColour;
  void details.partialRegistration;
  void details.trackUrl;
  const booking = {
    customerName: details.customerName,
    bookedPickupTime: details.bookedPickupTime,
    pickupLabel: details.pickupLabel,
    isAirportPickup: details.isAirportPickup,
    airportCode: details.airportCode,
    airportAccessOption: details.airportAccessOption,
    expressDropOffSelected: details.expressDropOffSelected,
    expressDropOffAirport: details.expressDropOffAirport,
    expressDropOffFee: details.expressDropOffFee,
    dublinArrivalTerminal: details.dublinArrivalTerminal,
  };
  const airportPickup = isCompanyVoiceAirportPickup(booking);
  const statusHeading = airportPickup ? AIRPORT_PICKUP_HEADING : "Your driver has arrived";
  const subject = airportPickup
    ? `${AIRPORT_PICKUP_HEADING} — ${businessName}`
    : `Your driver has arrived — ${businessName}`;
  const bodyLine = buildArrivedCompanyVoiceEmailBody(booking);

  const text = `${bodyLine}\n\n${journeyStatusContactText(businessName)}`;

  const html = lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:${NAVY};padding:28px 32px;text-align:center;">
              ${businessEmailLogoHtml()}
              <div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">${escapeHtml(businessName)}</div>
              <div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">${escapeHtml(statusHeading)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;font-size:15px;line-height:1.7;color:#334155;">
              <p style="margin:0;">${escapeHtml(bodyLine)}</p>
            </td>
          </tr>
          ${journeyStatusContactHtml(businessName)}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);

  return { subject, text, html };
}

/**
 * Customer message when driver/owner marks Driver on the way.
 * Company voice only — identical for owner-operated and assigned-driver journeys.
 * The private tracking link waits until the driver starts sharing GPS.
 */
export function buildDriverOnTheWayEmail(
  details: ArrivalNotificationDetails,
  businessName = "My Airport Taxi NI",
): CustomerPaidBookingEmail {
  void details.driverMobile;
  void details.driverFirstName;
  void details.vehicleColour;
  void details.partialRegistration;
  // Website driver tracking is retired: drivers share their location on WhatsApp.
  void details.trackUrl;
  const subject = `Your driver is on the way — ${businessName}`;
  const statusHeading = "Your driver is on the way";
  const bodyLine = buildOnTheWayCompanyVoiceMessage({
    customerName: details.customerName,
    bookedPickupTime: details.bookedPickupTime,
  }).replace(" We may also share a live location with you here on WhatsApp.", "");

  const text = `${bodyLine}\n\n${journeyStatusContactText(businessName)}`;

  const html = lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
${businessEmailClientMeta()}
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2b3c;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="640" cellspacing="0" cellpadding="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 8px 32px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:${NAVY};padding:28px 32px;text-align:center;">
              ${businessEmailLogoHtml()}
              <div style="margin-top:16px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${ACCENT};font-weight:bold;">${escapeHtml(businessName)}</div>
              <div style="margin-top:8px;font-size:22px;line-height:1.35;color:#ffffff;font-weight:bold;">${escapeHtml(statusHeading)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;font-size:15px;line-height:1.7;color:#334155;">
              <p style="margin:0;">${escapeHtml(bodyLine)}</p>
            </td>
          </tr>
          ${journeyStatusContactHtml(businessName)}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`);

  return { subject, text, html };
}

/** Customer email after a confirmed booking amendment (auto or resend). */
export function buildUpdatedBookingConfirmationEmail(
  receipt: PaidBookingReceipt,
  businessName = "My Airport Taxi NI",
  options?: {
    trackUrl?: string;
    manageUrl?: string;
    /** Concise “What changed” bullets (optional). */
    whatChanged?: string[];
    /** Fare position line, e.g. "No change to your fare" / "Additional payment received: £14". */
    fareNote?: string;
  },
): CustomerPaidBookingEmail {
  const base = buildCustomerConfirmationEmail(receipt, businessName, options);
  const displayRef =
    receipt.customerReference?.trim().toUpperCase() || receipt.paymentReference;
  const subject = `Updated Booking Confirmation – ${displayRef}`;
  const whatChangedBlock =
    options?.whatChanged && options.whatChanged.length > 0
      ? `What changed\n${options.whatChanged.map((line) => `• ${line}`).join("\n")}\n\n`
      : "";
  const fareBlock = options?.fareNote ? `${options.fareNote}\n\n` : "";
  const intro =
    `Dear ${customerFirstName(receipt.customerName)},\n\n` +
    `Your booking has been updated.\n\n` +
    fareBlock +
    whatChangedBlock +
    `Please review the updated journey details below.\n\n`;

  const detailsStart = base.text.indexOf("BOOKING DETAILS");
  const text =
    detailsStart >= 0
      ? intro + base.text.slice(detailsStart)
      : intro +
        base.text.replace(
          /^Dear [^\n]+,\n\n[\s\S]*?\n\nPlease find your invoice details below\.\n\n/,
          "",
        );

  let html = base.html
    .replace(
      /Your card payment has been received and your transfer is confirmed\.?/i,
      "Your booking has been updated. Please review the updated journey details below.",
    )
    .replace(/Thank you for your booking with [^.<]+?\./i, "Your booking has been updated.")
    .replace(
      /(<div\b(?=[^>]*\bclass="[^"]*\bmatni-customer-title\b)[^>]*>)([^<]*)(<\/div>)/,
      (_match, start, _heading, end) => `${start}Your booking has been updated, ${escapeHtml(customerFirstName(receipt.customerName))}${end}`,
    );

  if (options?.fareNote || (options?.whatChanged && options.whatChanged.length > 0)) {
    const extraBits: string[] = [];
    if (options.fareNote) {
      extraBits.push(
        `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;"><strong>${escapeHtml(options.fareNote)}</strong></p>`,
      );
    }
    if (options.whatChanged && options.whatChanged.length > 0) {
      extraBits.push(
        `<p style="margin:0 0 6px;font-size:13px;letter-spacing:0.04em;text-transform:uppercase;color:#64748b;">What changed</p>`,
        `<ul style="margin:0 0 16px;padding-left:18px;color:#334155;font-size:14px;line-height:1.6;">${options.whatChanged
          .map((line) => `<li>${escapeHtml(line)}</li>`)
          .join("")}</ul>`,
      );
    }
    const introPattern = /(Your booking has been updated\. Please review the updated journey details below\.)/i;
    if (introPattern.test(html)) {
      html = html.replace(introPattern, `$1${extraBits.join("")}`);
    } else {
      // The original confirmation uses an inline brand name in its introduction.
      // Keep that layout while inserting amendment details in the visible HTML.
      html = html.replace(
        /(<p\b[^>]*>)Your card payment has been received[\s\S]*?<\/p>/i,
        `$1Your booking has been updated. Please review the updated journey details below.</p>${extraBits.join("")}`,
      );
    }
  }

  return { subject, text, html };
}
