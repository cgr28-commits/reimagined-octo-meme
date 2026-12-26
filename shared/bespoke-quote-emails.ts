/**
 * Emails for bespoke (manually priced) Event / Business Class requests.
 * New templates only — existing airport booking emails are not touched.
 *
 * Privacy rules:
 * - Customer emails contain only that customer's own journey and quote.
 * - Customer emails never contain owner notes, costs, profit or availability notes.
 * - The owner alert contains customer contact details (owner mailbox only) but no
 *   dashboard key and no customer quote link.
 * - The quote link carries its token after "#" so it never reaches web-server logs.
 */

import { RACE_DAY_WAITING_PARAGRAPHS, RACE_DAY_WAITING_TITLE } from "./race-day-waiting";
import {
  BRAND_EMERALD,
  BRAND_NAVY,
  BUSINESS_LANDLINE_DISPLAY,
  BUSINESS_MAILBOX,
  BUSINESS_PHONE_DISPLAY,
  BUSINESS_WEBSITE,
  businessEmailClientMeta,
  businessEmailLogoHtml,
  lightCustomerEmailHtml,
} from "./business-email";
import {
  BESPOKE_QUOTE_CATEGORY_LABELS,
  BUSINESS_CLASS_REQUEST_SERVICE_LABELS,
  MANUAL_PAYMENT_METHOD_LABELS,
  type BespokePaymentEntry,
  type BespokeQuoteRecord,
} from "./bespoke-quote";
import { formatUkDate, formatUkInstant } from "./uk-time";
import {
  GOLF_REFERRAL_SOURCES,
  GOLF_REQUEST_TYPE_LABELS,
  golfJourneyLine,
  golfPartyLine,
} from "./golf-enquiry";

export type BespokeEmail = { subject: string; text: string; html: string };

/** Path of the customer quotation page (static, noindex). Token goes in the fragment. */
export const BESPOKE_QUOTATION_PATH = "/quotation/";

export function bespokeQuotationUrl(token: string, siteOrigin = BUSINESS_WEBSITE): string {
  return `${siteOrigin.replace(/\/+$/, "")}${BESPOKE_QUOTATION_PATH}#t=${encodeURIComponent(token)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || "there";
}

function gbp(amount: number): string {
  return `£${amount.toFixed(2)}`;
}

function serviceLine(record: BespokeQuoteRecord): string {
  if (record.category === "event" && record.event) {
    return `${record.event.title}, ${record.event.venue} (${formatUkDate(record.event.date)})`;
  }
  if (record.serviceType) return BUSINESS_CLASS_REQUEST_SERVICE_LABELS[record.serviceType];
  return BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
}

/** Golf: the whole itinerary, one line per journey (customer-safe). */
function golfLines(record: BespokeQuoteRecord): Array<[string, string]> {
  const g = record.golf!;
  const lines: Array<[string, string]> = [["Service", `Golf transfers — ${GOLF_REQUEST_TYPE_LABELS[g.requestType].toLowerCase()}`]];
  for (const j of g.journeys) lines.push([`Journey ${j.number}`, golfJourneyLine(j)]);
  lines.push(["Party", golfPartyLine(g.party)]);
  if (g.vehiclePreference === "business_class") lines.push(["Vehicle", "Business Class requested — subject to availability"]);
  return lines;
}

/** Customer-safe journey lines (their own details only). */
export function journeyLines(record: BespokeQuoteRecord): Array<[string, string]> {
  if (record.golf) return golfLines(record);
  const j = record.journey;
  const lines: Array<[string, string]> = [
    [record.category === "event" ? "Event" : "Service", serviceLine(record)],
    ["Pickup", j.pickupAddress],
    ["Destination", j.destinationAddress],
    ["Date and time", `${formatUkDate(j.date)} at ${j.time}`],
  ];
  if (j.returnJourney && j.returnDate && j.returnTime) {
    lines.push(["Return", `${formatUkDate(j.returnDate)} at ${j.returnTime}`]);
  }
  if (j.additionalStops.length > 0) lines.push(["Additional stops", j.additionalStops.join("; ")]);
  lines.push(["Passengers", String(j.passengers)]);
  if (j.groupVehicleRequested) lines.push(["Group vehicle", "Requested — subject to vehicle and driver availability"]);
  if (j.flightNumber) lines.push(["Flight", j.flightNumber]);
  return lines;
}

function linesText(lines: Array<[string, string]>): string[] {
  return lines.map(([k, v]) => `${k}: ${v}`);
}

function linesHtml(lines: Array<[string, string]>): string {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">${lines
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 8px 6px 0;vertical-align:top;color:#9fb3c8;font-size:14px;white-space:nowrap;">${escapeHtml(k)}</td><td style="padding:6px 0;font-size:14px;color:#ffffff;">${escapeHtml(v)}</td></tr>`,
    )
    .join("")}</table>`;
}

const CONTACT_TEXT = `My Airport Taxi NI · Call ${BUSINESS_LANDLINE_DISPLAY} · WhatsApp ${BUSINESS_PHONE_DISPLAY} · ${BUSINESS_MAILBOX}`;

/** Golf emails: WhatsApp as @belfasttaxi and no telephone number (owner rule, Nov 2026). */
const GOLF_CONTACT_TEXT = `My Airport Taxi NI · WhatsApp @belfasttaxi · ${BUSINESS_MAILBOX}`;

function contactText(record: BespokeQuoteRecord): string {
  return record.golf ? GOLF_CONTACT_TEXT : CONTACT_TEXT;
}

function contactFooter(record: BespokeQuoteRecord): string | undefined {
  return record.golf
    ? `<p style="margin:24px 0 0;font-size:13px;color:#9fb3c8;">${escapeHtml(GOLF_CONTACT_TEXT)}<br/>${escapeHtml(BUSINESS_WEBSITE)}</p>`
    : undefined;
}

function shell(label: string, bodyHtml: string, footerHtml?: string): string {
  return lightCustomerEmailHtml(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
${businessEmailClientMeta()}</head>
<body style="margin:0;padding:0;background:#0b1f33;font-family:Arial,Helvetica,sans-serif;color:#ffffff;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b1f33;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:560px;background:${BRAND_NAVY};border-radius:16px;overflow:hidden;">
        <tr><td style="padding:28px 28px 12px;text-align:center;">
          ${businessEmailLogoHtml()}
          <div style="margin-top:12px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:${BRAND_EMERALD};font-weight:bold;">My Airport Taxi NI</div>
          <p style="margin:8px 0 0;font-size:13px;letter-spacing:0.08em;text-transform:uppercase;color:${BRAND_EMERALD};">${escapeHtml(label)}</p>
        </td></tr>
        <tr><td style="padding:12px 28px 28px;font-size:15px;line-height:1.55;color:#e6eef7;">
          ${bodyHtml}
          ${footerHtml ?? `<p style="margin:24px 0 0;font-size:13px;color:#9fb3c8;">${escapeHtml(CONTACT_TEXT)}<br/>${escapeHtml(BUSINESS_WEBSITE)}</p>`}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`);
}

// ---------------------------------------------------------------------------
// 1. Customer acknowledgement
// ---------------------------------------------------------------------------

export function buildBespokeRequestAcknowledgementEmail(record: BespokeQuoteRecord): BespokeEmail {
  if (record.golf) return buildGolfAcknowledgementEmail(record);
  const kind = BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
  const subject = `We've received your ${kind} request — ${record.reference}`;
  const lines = journeyLines(record);
  const groupNote = record.journey.groupVehicleRequested
    ? "Group and 7-seater vehicles are subject to vehicle and driver availability."
    : "";
  const text = [
    `Hi ${firstName(record.customer.name)},`,
    "",
    `Thank you — we've received your ${kind.toLowerCase()} request.`,
    "This is a quotation request, not a confirmed booking. We'll check availability and send you a personalised quotation.",
    ...(groupNote ? ["", groupNote] : []),
    "",
    ...linesText(lines),
    "",
    `Reference: ${record.reference}`,
    "",
    contactText(record),
    BUSINESS_WEBSITE,
  ].join("\n");
  const html = shell(
    "Request received",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(firstName(record.customer.name))},</p>
     <p style="margin:0 0 12px;">Thank you — we've received your ${escapeHtml(kind.toLowerCase())} request.</p>
     <p style="margin:0 0 16px;"><strong style="color:#fff;">This is a quotation request, not a confirmed booking.</strong> We'll check availability and send you a personalised quotation.</p>
     ${groupNote ? `<p style="margin:0 0 16px;">${escapeHtml(groupNote)}</p>` : ""}
     ${linesHtml(lines)}
     <p style="margin:16px 0 0;">Reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// 2. Owner alert (owner mailbox only)
// ---------------------------------------------------------------------------

export function buildBespokeOwnerNewRequestEmail(record: BespokeQuoteRecord, dashboardUrl = `${BUSINESS_WEBSITE}/owner/`): BespokeEmail {
  const kind = BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
  const j = record.journey;
  const subject = `New ${kind} request — ${record.reference} — ${formatUkDate(j.date)} ${j.time}`;
  const lines: Array<[string, string]> = [
    ...journeyLines(record),
    ["Customer", record.customer.name],
    ["Email", record.customer.email],
    ["Telephone", record.customer.phone],
    ...(record.golf ? golfOwnerLines(record) : []),
    ...(!record.golf && j.luggage ? ([["Luggage", j.luggage]] as Array<[string, string]>) : []),
    ...(j.specialRequirements ? ([["Requirements", j.specialRequirements]] as Array<[string, string]>) : []),
    ["Submitted", formatUkInstant(record.createdAt)],
  ];
  // Dashboard link carries NO key — the owner signs in as usual.
  const text = [
    `New ${kind.toLowerCase()} request (manual quotation needed).`,
    "",
    ...linesText(lines),
    "",
    `Reference: ${record.reference}`,
    `Open the Owner Dashboard → More → ${record.golf ? "Golf enquiries" : "Event & Business Class"}: ${dashboardUrl}`,
  ].join("\n");
  const html = shell(
    "New quotation request",
    `<p style="margin:0 0 16px;">New ${escapeHtml(kind.toLowerCase())} request — manual quotation needed.</p>
     ${linesHtml(lines)}
     <p style="margin:16px 0 0;">Reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>
     <p style="margin:12px 0 0;">Open the Owner Dashboard → More → ${record.golf ? "Golf enquiries" : "Event &amp; Business Class"}: <a href="${escapeHtml(dashboardUrl)}" style="color:${BRAND_EMERALD};">${escapeHtml(dashboardUrl)}</a></p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// 3. Customer quotation
// ---------------------------------------------------------------------------

export function buildBespokeQuotationEmail(record: BespokeQuoteRecord, quoteUrl: string): BespokeEmail {
  if (!record.quote) throw new Error("No quotation on record");
  const amount = gbp(record.quote.amountGbp);
  const expires = formatUkInstant(record.quote.expiresAt);
  const subject = `Your quotation ${amount} — ${record.reference}`;
  const lines = journeyLines(record);
  const message = record.quote.customerMessage;
  const text = [
    `Hi ${firstName(record.customer.name)},`,
    "",
    `Thank you for your request. We can offer this journey for ${amount}.`,
    ...(message ? ["", message] : []),
    "",
    `This quotation is valid until ${expires}.`,
    "Your booking is only confirmed once payment has been completed and we have confirmed it.",
    ...(record.journey.groupVehicleRequested ? ["Group and 7-seater vehicles remain subject to availability until confirmed."] : []),
    "",
    ...linesText(lines),
    "",
    `Reference: ${record.reference}`,
    `View your quotation: ${quoteUrl}`,
    "",
    "Please keep this link private — it is personal to your request.",
    "",
    contactText(record),
    BUSINESS_WEBSITE,
  ].join("\n");
  const html = shell(
    "Your quotation",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(firstName(record.customer.name))},</p>
     <p style="margin:0 0 12px;">Thank you for your request. <strong style="color:#fff;">We can offer this journey for ${escapeHtml(amount)}.</strong></p>
     ${message ? `<p style="margin:0 0 12px;white-space:pre-line;">${escapeHtml(message)}</p>` : ""}
     <p style="margin:0 0 12px;">This quotation is valid until <strong style="color:#fff;">${escapeHtml(expires)}</strong>.</p>
     <p style="margin:0 0 16px;">Your booking is only confirmed once payment has been completed and we have confirmed it.</p>
     ${linesHtml(lines)}
     <p style="margin:16px 0 20px;">Reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>
     <p style="margin:0 0 12px;text-align:center;"><a href="${escapeHtml(quoteUrl)}" style="display:inline-block;padding:14px 24px;border-radius:12px;background:${BRAND_EMERALD};color:${BRAND_NAVY};font-weight:bold;text-decoration:none;">View your quotation</a></p>
     <p style="margin:0;font-size:13px;color:#9fb3c8;">Please keep this link private — it is personal to your request.</p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

/**
 * Owner's copy of a quotation that has just gone to the customer.
 * Deliberately carries NO quotation link or token: that link opens the customer's
 * private quotation and payment page, so it stays with the customer only.
 */
export function buildBespokeOwnerQuotationCopyEmail(record: BespokeQuoteRecord, dashboardUrl = `${BUSINESS_WEBSITE}/owner/`): BespokeEmail {
  if (!record.quote) throw new Error("No quotation on record");
  const amount = gbp(record.quote.amountGbp);
  const expires = formatUkInstant(record.quote.expiresAt);
  const message = record.quote.customerMessage;
  const lines: Array<[string, string]> = [
    ...journeyLines(record),
    ["Customer", record.customer.name],
    ["Email", record.customer.email],
    ["Telephone", record.customer.phone],
    ["Quoted price", amount],
    ["Valid until", expires],
  ];
  const subject = `Quotation sent: ${amount} to ${record.customer.name} — ${record.reference}`;
  const text = [
    `Your quotation of ${amount} has been emailed to ${record.customer.name} (${record.customer.email}).`,
    ...(message ? ["", "Your message to the customer:", message] : []),
    "",
    ...linesText(lines),
    "",
    `Reference: ${record.reference}`,
    "This copy does not include the customer's private quotation link.",
    `Owner Dashboard: ${dashboardUrl}`,
  ].join("\n");
  const html = shell(
    "Quotation sent",
    `<p style="margin:0 0 16px;">Your quotation of <strong style="color:#fff;">${escapeHtml(amount)}</strong> has been emailed to ${escapeHtml(record.customer.name)} (${escapeHtml(record.customer.email)}).</p>
     ${message ? `<p style="margin:0 0 12px;white-space:pre-line;">${escapeHtml(message)}</p>` : ""}
     ${linesHtml(lines)}
     <p style="margin:16px 0 0;">Reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>
     <p style="margin:12px 0 0;font-size:13px;color:#9fb3c8;">This copy does not include the customer's private quotation link.</p>
     <p style="margin:12px 0 0;">Owner Dashboard: <a href="${escapeHtml(dashboardUrl)}" style="color:${BRAND_EMERALD};">${escapeHtml(dashboardUrl)}</a></p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// 4. Quotation expired
// ---------------------------------------------------------------------------

export function buildBespokeQuotationExpiredEmail(record: BespokeQuoteRecord): BespokeEmail {
  const subject = `Your quotation has expired — ${record.reference}`;
  const text = [
    `Hi ${firstName(record.customer.name)},`,
    "",
    `Your quotation for ${serviceLine(record)} on ${formatUkDate(record.journey.date)} has now expired, so it can no longer be paid.`,
    "If you would still like to travel, just reply to this email or contact us and we'll check availability again.",
    "",
    `Reference: ${record.reference}`,
    "",
    contactText(record),
    BUSINESS_WEBSITE,
  ].join("\n");
  const html = shell(
    "Quotation expired",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(firstName(record.customer.name))},</p>
     <p style="margin:0 0 12px;">Your quotation for ${escapeHtml(serviceLine(record))} on ${escapeHtml(formatUkDate(record.journey.date))} has now expired, so it can no longer be paid.</p>
     <p style="margin:0 0 12px;">If you would still like to travel, just reply to this email or contact us and we'll check availability again.</p>
     <p style="margin:16px 0 0;">Reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// 5. Customer booking confirmation (new template — airport confirmations untouched)
// ---------------------------------------------------------------------------

export function buildBespokeBookingConfirmationEmail(
  record: BespokeQuoteRecord,
  details: { bookingReference: string; amountPaidGbp: number; payment?: BespokePaymentEntry },
): BespokeEmail {
  if (record.golf) return buildGolfBookingConfirmationEmail(record, details);
  const amount = gbp(details.amountPaidGbp);
  const subject = `Booking confirmed — ${details.bookingReference}`;
  const lines = journeyLines(record);
  const text = [
    `Hi ${firstName(record.customer.name)},`,
    "",
    `Thank you — your payment of ${amount} has been received and your booking is confirmed.`,
    "We'll send your driver's details closer to the pickup time.",
    "",
    ...linesText(lines),
    "",
    ...(record.waitingPolicy ? [RACE_DAY_WAITING_TITLE, ...RACE_DAY_WAITING_PARAGRAPHS, ""] : []),
    `Booking reference: ${details.bookingReference}`,
    `Quotation reference: ${record.reference}`,
    "",
    "Need to change something? Reply to this email or contact us and quote your booking reference.",
    "",
    contactText(record),
    BUSINESS_WEBSITE,
  ].join("\n");
  const html = shell(
    "Booking confirmed",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(firstName(record.customer.name))},</p>
     <p style="margin:0 0 12px;"><strong style="color:#fff;">Thank you — your payment of ${escapeHtml(amount)} has been received and your booking is confirmed.</strong></p>
     <p style="margin:0 0 16px;">We'll send your driver's details closer to the pickup time.</p>
     ${linesHtml(lines)}
     ${record.waitingPolicy ? `<p style="margin:16px 0 8px;"><strong style="color:#fff;">${escapeHtml(RACE_DAY_WAITING_TITLE)}</strong></p>${RACE_DAY_WAITING_PARAGRAPHS.map((p) => `<p style="margin:0 0 10px;">${escapeHtml(p)}</p>`).join("")}` : ""}
     <p style="margin:16px 0 0;">Booking reference: <strong style="color:#fff;">${escapeHtml(details.bookingReference)}</strong></p>
     <p style="margin:4px 0 0;font-size:13px;color:#9fb3c8;">Quotation reference: ${escapeHtml(record.reference)}</p>
     <p style="margin:16px 0 0;">Need to change something? Reply to this email or contact us and quote your booking reference.</p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// 6. Owner payment alert (confirmed booking, or payment needing review)
// ---------------------------------------------------------------------------

export function buildBespokeOwnerPaymentEmail(
  record: BespokeQuoteRecord,
  details: {
    outcome: "confirmed" | "review" | "booking_pending";
    paymentReference: string;
    amountPaidGbp: number;
    bookingReference?: string;
    reviewReasons?: string[];
  },
  dashboardUrl = `${BUSINESS_WEBSITE}/owner/`,
): BespokeEmail {
  const kind = BESPOKE_QUOTE_CATEGORY_LABELS[record.category];
  const amount = gbp(details.amountPaidGbp);
  const subject =
    details.outcome === "review"
      ? `ACTION NEEDED — payment needs review — ${record.reference} (${amount})`
      : details.outcome === "booking_pending"
        ? `ACTION NEEDED — paid, booking not yet created — ${record.reference} (${amount})`
        : `Paid and confirmed — ${kind} — ${details.bookingReference ?? record.reference} (${amount})`;
  const lines: Array<[string, string]> = [
    ...journeyLines(record),
    ["Customer", record.customer.name],
    ["Email", record.customer.email],
    ["Telephone", record.customer.phone],
    ["Amount paid", amount],
    ["Payment reference", details.paymentReference],
    ...(details.bookingReference ? ([["Booking reference", details.bookingReference]] as Array<[string, string]>) : []),
    ...(details.reviewReasons?.length ? ([["Review reasons", details.reviewReasons.join("; ")]] as Array<[string, string]>) : []),
  ];
  const lead =
    details.outcome === "review"
      ? "A payment was received that was NOT confirmed automatically. No booking was created and nothing was refunded. Please review it in the Owner Dashboard."
      : details.outcome === "booking_pending"
        ? "The payment is recorded, but creating the booking failed. It will be retried automatically; please check the Owner Dashboard."
        : "Payment received and the booking has been created in Jobs and the Calendar.";
  const text = [lead, "", ...linesText(lines), "", `Quotation reference: ${record.reference}`, `Owner Dashboard → More → Event & Business Class: ${dashboardUrl}`].join("\n");
  const html = shell(
    details.outcome === "confirmed" ? "Booking paid" : "Action needed",
    `<p style="margin:0 0 16px;">${escapeHtml(lead)}</p>
     ${linesHtml(lines)}
     <p style="margin:16px 0 0;">Quotation reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>
     <p style="margin:12px 0 0;">Owner Dashboard → More → Event &amp; Business Class: <a href="${escapeHtml(dashboardUrl)}" style="color:${BRAND_EMERALD};">${escapeHtml(dashboardUrl)}</a></p>`,
    contactFooter(record),
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Golf Transfers: owner-only extra lines, and the acknowledgement (owner's wording)
// ---------------------------------------------------------------------------

function golfOwnerLines(record: BespokeQuoteRecord): Array<[string, string]> {
  const g = record.golf!;
  const lines: Array<[string, string]> = [];
  if (g.arrivalDate && g.departureDate) {
    lines.push(["Trip", `${formatUkDate(g.arrivalDate)} to ${formatUkDate(g.departureDate)}`]);
  }
  g.accommodations.forEach((a, i) => lines.push([`Accommodation ${i + 1}`, `${a.name}, ${a.address}`]));
  g.rounds.forEach((r, i) => {
    if (!r.teeOffTime) return;
    lines.push([`Round ${i + 1}`, `${formatUkDate(r.date)} tee-off ${r.teeOffTime}${r.returnCollectionTime ? `, collect ${r.returnCollectionTime}` : ""}`]);
  });
  const source = GOLF_REFERRAL_SOURCES.find((x) => x.id === g.referral.source)?.label;
  if (source) lines.push(["Found us via", source]);
  if (g.referral.referredBy) lines.push(["Referred by", g.referral.referredBy]);
  if (g.referral.partnerTag) lines.push(["Partner link", g.referral.partnerTag]);
  if (g.isTest) lines.push(["Test", "Flagged as a test enquiry (no conversion is recorded)"]);
  lines.push(["Note", "Check vehicle availability and luggage capacity before quoting. Set every pickup time in the dashboard."]);
  return lines;
}

export const GOLF_ACKNOWLEDGEMENT_SUBJECT = "We've received your golf transfer enquiry | My Airport Taxi NI";

/** Owner-approved wording (6 Dec 2026). No personal name in the signature. */
export function buildGolfAcknowledgementEmail(record: BespokeQuoteRecord): BespokeEmail {
  const name = firstName(record.customer.name);
  const paragraphs = [
    "Thank you for choosing My Airport Taxi NI to help plan your golf transportation.",
    "We have received your enquiry and will personally review your itinerary, luggage requirements and vehicle availability before providing your personalised quotation.",
  ];
  const notConfirmed = "No payment has been taken, and your booking is not confirmed at this stage.";
  const closing = "We look forward to helping you enjoy your golfing trip.";
  const signature = ["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk"];
  const text = [
    `Hi ${name},`,
    "",
    ...paragraphs.flatMap((p) => [p, ""]),
    `Enquiry reference: ${record.reference}`,
    "",
    notConfirmed,
    "",
    closing,
    "",
    ...signature,
  ].join("\n");
  const footer = `<p style="margin:24px 0 0;">${signature.map((l) => escapeHtml(l)).join("<br/>")}</p>`;
  const html = shell(
    "Golf enquiry received",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(name)},</p>
     ${paragraphs.map((p) => `<p style="margin:0 0 12px;">${escapeHtml(p)}</p>`).join("")}
     <p style="margin:0 0 12px;">Enquiry reference: <strong style="color:#fff;">${escapeHtml(record.reference)}</strong></p>
     <p style="margin:0 0 12px;">${escapeHtml(notConfirmed)}</p>
     <p style="margin:0;">${escapeHtml(closing)}</p>`,
    footer,
  );
  return { subject: GOLF_ACKNOWLEDGEMENT_SUBJECT, text, html };
}

// ---------------------------------------------------------------------------
// Golf booking confirmation (online or manual payment) — full itinerary + payment
// ---------------------------------------------------------------------------

export const GOLF_CONFIRMATION_SUBJECT_PREFIX = "Your golf transfers are confirmed";

function golfPaymentLines(details: { amountPaidGbp: number; payment?: BespokePaymentEntry }): Array<[string, string]> {
  const p = details.payment;
  const method = p?.manual
    ? p.manual.methods.map((m, i) => (i === 0 ? MANUAL_PAYMENT_METHOD_LABELS[m] : MANUAL_PAYMENT_METHOD_LABELS[m].toLowerCase())).join(" and ")
    : "Card (paid online)";
  const receivedAt = p?.manual?.receivedAt ?? p?.recordedAt;
  const lines: Array<[string, string]> = [
    ["Amount paid", `${gbp(details.amountPaidGbp)} — paid in full`],
    ["Payment method", method],
  ];
  if (receivedAt) lines.push(["Payment received", formatUkInstant(receivedAt, { includeYear: true })]);
  const refs = p?.manual?.references ?? [];
  if (refs.length > 0) lines.push(["Your payment reference", refs.join(", ")]);
  return lines;
}

export function buildGolfBookingConfirmationEmail(
  record: BespokeQuoteRecord,
  details: { bookingReference: string; amountPaidGbp: number; payment?: BespokePaymentEntry },
): BespokeEmail {
  const name = firstName(record.customer.name);
  const subject = `${GOLF_CONFIRMATION_SUBJECT_PREFIX} — ${details.bookingReference} | My Airport Taxi NI`;
  const itinerary = golfLines(record);
  const payment = golfPaymentLines(details);
  const intro = "Thank you — we have received your payment and your golf transfers are confirmed.";
  const driver = "We will send your driver's details closer to each pickup time.";
  const change = "Need to change something? Reply to this email and quote your booking reference.";
  const signature = ["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk"];
  const text = [
    `Hi ${name},`,
    "",
    intro,
    driver,
    "",
    `Booking reference: ${details.bookingReference}`,
    "",
    "Your itinerary",
    ...linesText(itinerary),
    "",
    "Payment",
    ...linesText(payment),
    "",
    change,
    "",
    ...signature,
  ].join("\n");
  const footer = `<p style="margin:24px 0 0;">${signature.map((l) => escapeHtml(l)).join("<br/>")}</p>`;
  const html = shell(
    "Golf transfers confirmed",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(name)},</p>
     <p style="margin:0 0 12px;"><strong style="color:#fff;">${escapeHtml(intro)}</strong></p>
     <p style="margin:0 0 16px;">${escapeHtml(driver)}</p>
     <p style="margin:0 0 16px;">Booking reference: <strong style="color:#fff;">${escapeHtml(details.bookingReference)}</strong></p>
     <p style="margin:0 0 8px;font-weight:700;color:#fff;">Your itinerary</p>
     ${linesHtml(itinerary)}
     <p style="margin:16px 0 8px;font-weight:700;color:#fff;">Payment</p>
     ${linesHtml(payment)}
     <p style="margin:16px 0 0;">${escapeHtml(change)}</p>`,
    footer,
  );
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Golf cancellation (owner chooses whether to send it; sent once only)
// ---------------------------------------------------------------------------

export const GOLF_CANCELLATION_SUBJECT_PREFIX = "Your golf transfers have been cancelled";

export function buildGolfCancellationEmail(record: BespokeQuoteRecord, bookingReference: string): BespokeEmail {
  const c = record.golfCancellation!;
  const name = firstName(record.customer.name);
  const subject = `${GOLF_CANCELLATION_SUBJECT_PREFIX} — ${bookingReference} | My Airport Taxi NI`;
  const itinerary = golfLines(record);
  const refundLine =
    c.mode === "external_refund" && c.refundMethod
      ? `We have returned ${gbp(c.refundAmountGbp)} to you by ${MANUAL_PAYMENT_METHOD_LABELS[c.refundMethod].toLowerCase()}${
          c.refundedAt ? ` on ${formatUkInstant(c.refundedAt, { includeYear: true, withZoneLabel: false })}` : ""
        }${c.refundReference ? ` (reference ${c.refundReference})` : ""}.`
      : "";
  const intro = "Your golf transfers below have been cancelled, and the journeys have been removed from our schedule.";
  const questions = "If you have any questions, reply to this email and quote your booking reference.";
  const signature = ["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk"];
  const text = [
    `Hi ${name},`,
    "",
    intro,
    ...(refundLine ? ["", refundLine] : []),
    "",
    `Booking reference: ${bookingReference}`,
    "",
    "Cancelled journeys",
    ...linesText(itinerary),
    "",
    questions,
    "",
    ...signature,
  ].join("\n");
  const footer = `<p style="margin:24px 0 0;">${signature.map((l) => escapeHtml(l)).join("<br/>")}</p>`;
  const html = shell(
    "Golf transfers cancelled",
    `<p style="margin:0 0 12px;">Hi ${escapeHtml(name)},</p>
     <p style="margin:0 0 12px;"><strong style="color:#fff;">${escapeHtml(intro)}</strong></p>
     ${refundLine ? `<p style="margin:0 0 12px;">${escapeHtml(refundLine)}</p>` : ""}
     <p style="margin:0 0 16px;">Booking reference: <strong style="color:#fff;">${escapeHtml(bookingReference)}</strong></p>
     <p style="margin:0 0 8px;font-weight:700;color:#fff;">Cancelled journeys</p>
     ${linesHtml(itinerary)}
     <p style="margin:16px 0 0;">${escapeHtml(questions)}</p>`,
    footer,
  );
  return { subject, text, html };
}
