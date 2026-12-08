/**
 * Email migration stage 7 (owner order, 8 Dec 2026): "Updated Booking Confirmation – MAT-…" (sent
 * after an amendment, or when the owner resends a confirmation) in the central branded template,
 * Email Centre type "updated_confirmation".
 *
 * Built from the EXISTING updated confirmation (buildUpdatedBookingConfirmationEmail, frozen while
 * the migration runs) with the same layout as the approved paid confirmation: what changed, the
 * fare note, every journey with its own route, date, time and flight, the booking rows, the payment
 * / invoice lines (deposits and balances exactly as recorded), Manage Your Booking and Save to
 * Contacts. The telephone number in the existing sign-off is removed (WhatsApp @belfasttaxi).
 *
 * Used only once "updated_confirmation" is in EMAIL_CENTRE_LIVE_TYPES.
 */
import { renderBrandedEmail, type RenderedBrandedEmail } from "./branded-email-template";
import { buildUpdatedBookingConfirmationEmail, type PaidBookingReceipt } from "./booking-notifications";
import { confirmationParts } from "./paid-confirmation-branded";

export const UPDATED_CONFIRMATION_EMAIL_TYPE = "updated_confirmation";

type UpdatedOptions = Parameters<typeof buildUpdatedBookingConfirmationEmail>[2];

export function buildUpdatedConfirmationBrandedEmail(
  details: PaidBookingReceipt,
  businessName = "My Airport Taxi NI",
  options?: UpdatedOptions,
): RenderedBrandedEmail {
  const existing = buildUpdatedBookingConfirmationEmail(details, businessName, options);
  const { s, journeys, rows, payRows, notes, status, manage, vcard } = confirmationParts(existing.text, details);
  const intro = s.INTRO.lines.map((l) => l.trim()).filter(Boolean);
  const first = (intro[0] ?? "").replace(/^Dear\s+/, "").replace(/,$/, "") || "there";
  const changedAt = intro.indexOf("What changed");
  const changes = changedAt >= 0 ? intro.slice(changedAt + 1).filter((l) => l.startsWith("•")).map((l) => l.replace(/^•\s*/, "")) : [];
  // "Your booking has been updated.", what changed (each change), the fare note, "Please review…".
  const rest = intro.slice(1).filter((l) => !l.startsWith("•") && l !== "What changed");
  const paragraphs = [
    ...rest.slice(0, 1),
    ...changes.map((c) => `What changed: ${c}`),
    ...rest.slice(1),
  ];
  const closing = existing.text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^We will contact you /.test(l));
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: paragraphs[0] ?? "Your booking has been updated.",
    eyebrow: "Booking updated",
    headline: `Hi ${first}`,
    status: { text: `Booking updated · ${status}`, tone: /cash balance due|card balance due/i.test(status) ? "info" : "ok" },
    paragraphs,
    journeys: { title: journeys.length > 1 ? "Your updated journeys" : "Your updated journey", items: journeys },
    summary: { title: "Booking details", rows },
    payment: { title: "Payment / invoice", rows: payRows },
    ...(notes.length ? { note: notes.join(" ") } : {}),
    ...(manage ? { button: { label: "Manage Your Booking", url: manage } } : {}),
    ...(vcard ? { secondaryLink: { label: `Save ${businessName} to Contacts`, url: vcard } } : {}),
    closingParagraphs: [
      ...(manage ? ["Need to change pickup, destination, date, time, or passenger details? Use Manage Your Booking above."] : []),
      ...closing,
      "If you have questions, reply to this email or WhatsApp us at @belfasttaxi.",
    ],
  });
}
