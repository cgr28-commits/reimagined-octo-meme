/**
 * Email migration stage 3 (owner order, 8 Dec 2026): the paid airport booking confirmation and
 * receipt ("Invoice & booking confirmed") in the central branded template (Email Centre).
 *
 * Content comes from the EXISTING confirmation (shared/booking-notifications.ts, frozen while the
 * migration runs and guarded by check:email-foundations), so every journey detail, payment line,
 * booking reference and the Manage Your Booking link are exactly the existing email's. The
 * cancellation terms are the same policy text the existing confirmation shows. The approved
 * template supplies the header and footer. Owner corrections (8 Dec 2026): airport access charges
 * are marked as included in the fixed fare (the booking total); a deposit booking is never shown
 * as paid in full (its status and payment lines are the existing email's). The: website and WhatsApp @belfasttaxi, no telephone number
 * (questions: reply to the email or WhatsApp).
 *
 * Used only once "paid_confirmation" is in EMAIL_CENTRE_LIVE_TYPES; until then the existing
 * confirmation is sent by the existing sender, unchanged.
 */
import { EXPRESS_DROP_OFF_PASSED_ON_NOTE, hasPaidBelfastTerminalAccess } from "./express-drop-off";
import { renderBrandedEmail, type BrandedEmailJourney, type RenderedBrandedEmail } from "./branded-email-template";
import { buildCustomerConfirmationEmail, type PaidBookingReceipt } from "./booking-notifications";
import { CANCELLATION_POLICY_PATH, CONFIRMATION_EMAIL_CANCELLATION_POLICY } from "./cancellation-policy";
import { BUSINESS_WEBSITE } from "./business-email";
import { SAVE_OUR_DETAILS_DEFAULT_TEXT, SAVE_OUR_DETAILS_HEADING } from "./save-our-details";

export const PAID_CONFIRMATION_EMAIL_TYPE = "paid_confirmation";

type Section = { lines: string[] };

const SHOWN_IN_JOURNEYS = new Set([
  "Pickup",
  "Drop-off",
  "Date",
  "Time",
  "Outbound date",
  "Outbound time",
  "Return date",
  "Return time",
  "Flight number for going",
  "Flight number for collection",
]);

/** Split the existing plain-text confirmation into its named sections. */
function sections(text: string): Record<string, Section> {
  const out: Record<string, Section> = { INTRO: { lines: [] } };
  let current = "INTRO";
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^=+$/.test(line.trim())) continue;
    if (lines[i + 1] && /^=+$/.test(lines[i + 1].trim()) && /^[A-Z][A-Z /]+$/.test(line.trim())) {
      current = line.trim();
      out[current] = { lines: [] };
      continue;
    }
    out[current].lines.push(line);
  }
  return out;
}

const labelled = (line: string): [string, string] | null => {
  const m = /^([^:•]{2,60}): (.+)$/.exec(line.trim());
  return m ? [m[1], m[2]] : null;
};

/**
 * The journeys, booking rows, payment / invoice rows, notes and links of an existing confirmation
 * text (the paid confirmation, or the updated booking confirmation, which share this layout).
 */
/**
 * "Save our details" box for the booking confirmation emails (owner, 20 Dec 2026): the same heading and
 * wording as the WhatsApp message, and a button opening the existing TAP contact card (the .vcf the
 * plain-text email already links to). Replaces the old "Save My Airport Taxi NI to Contacts" text link.
 */
export const SAVE_OUR_DETAILS_EMAIL_HEADING = SAVE_OUR_DETAILS_HEADING;
export const SAVE_OUR_DETAILS_EMAIL_TEXT = SAVE_OUR_DETAILS_DEFAULT_TEXT;
export const SAVE_OUR_DETAILS_EMAIL_BUTTON = "Save our details";

export function saveOurDetailsEmailBox(vcardUrl: string): { heading: string; text: string; label: string; url: string } {
  return { heading: SAVE_OUR_DETAILS_EMAIL_HEADING, text: SAVE_OUR_DETAILS_EMAIL_TEXT, label: SAVE_OUR_DETAILS_EMAIL_BUTTON, url: vcardUrl };
}

export function confirmationParts(existingText: string, details: PaidBookingReceipt) {
  const existing = { text: existingText };
  const s = sections(existing.text);
  const intro = s.INTRO.lines.map((l) => l.trim()).filter(Boolean);
  const greeting = intro[0] ?? "";
  const first = greeting.replace(/^Dear\s+/, "").replace(/,$/, "") || "there";
  const thanks = intro[1] ?? "";

  // BOOKING DETAILS: the itinerary rows, then the fare / "Includes" block.
  const booking = s["BOOKING DETAILS"]?.lines ?? [];
  const fareAt = booking.findIndex((l) => /^Fixed fare: /.test(l.trim()));
  const detailLines = (fareAt >= 0 ? booking.slice(0, fareAt) : booking).map((l) => l.trim()).filter(Boolean);
  const fareLines = (fareAt >= 0 ? booking.slice(fareAt) : []).map((l) => l.trim()).filter(Boolean);
  const rows: Array<[string, string]> = [];
  const values: Record<string, string> = {};
  for (const line of detailLines) {
    const kv = labelled(line);
    if (kv) {
      values[kv[0]] = kv[1];
      // Route, dates, times and flights are shown in the journey blocks above the rows.
      if (!SHOWN_IN_JOURNEYS.has(kv[0])) rows.push(kv);
    } else if (/^Approx\. /.test(line)) rows.push(["Estimated journey time", line.replace(/^Approx\.\s*/, "")]);
    else rows.push(["Note", line]);
  }

  // Each journey with its own full route, date, time and flight.
  const ret = values["Return journey"] === "Yes";
  const outWhen = `${values[ret ? "Outbound date" : "Date"] ?? ""} at ${values[ret ? "Outbound time" : "Time"] ?? ""}`.trim();
  const journeys: BrandedEmailJourney[] = [
    {
      when: outWhen,
      from: values.Pickup ?? details.pickupLabel,
      to: values["Drop-off"] ?? details.dropoffLabel,
      ...(values["Flight number for going"] ? { detail: `${ret ? "Outbound · " : ""}flight ${values["Flight number for going"]}` } : ret ? { detail: "Outbound" } : {}),
    },
    ...(ret
      ? [
          {
            when: `${values["Return date"] ?? ""} at ${values["Return time"] ?? ""}`,
            from: values["Drop-off"] ?? details.dropoffLabel,
            to: values.Pickup ?? details.pickupLabel,
            detail: values["Flight number for collection"] ? `Return · flight ${values["Flight number for collection"]}` : "Return",
          },
        ]
      : []),
  ];

  // Fare, "Includes" and airport-access lines; then the PAYMENT / INVOICE lines.
  const payRows: Array<[string, string]> = [];
  const notes: string[] = [];
  let includesHead = "";
  for (const line of fareLines) {
    if (line === "Includes:") continue;
    if (/^[A-Z][A-Za-z ]+:$/.test(line)) {
      includesHead = line.replace(/:$/, "");
      continue;
    }
    if (line.startsWith("•")) {
      payRows.push(["Includes", `${includesHead ? `${includesHead}: ` : ""}${line.replace(/^•\s*/, "")}`]);
      continue;
    }
    const kv = labelled(line);
    // Airport access charges are part of the fixed fare (the booking total), never extra.
    // Meet & Greet is priced in its own "Meet & Greet" invoice row, so its description row carries no
    // second price and no "included in the fixed fare" note: it appears once in the itemised total.
    if (kv && /airport access( option)?$/i.test(kv[0]) && /^Meet & Greet/i.test(kv[1])) {
      payRows.push([kv[0], kv[1].replace(/\s+—\s+£\d+(?:\.\d{1,2})?(?=[.\s]|$)/, "")]);
    } else if (kv && /airport access( option)?$/i.test(kv[0])) payRows.push([kv[0], `${kv[1]} (included in the fixed fare)`]);
    else if (kv) payRows.push(kv);
    else notes.push(line);
  }
  for (const line of (s["PAYMENT / INVOICE"]?.lines ?? []).map((l) => l.trim()).filter(Boolean)) {
    const kv = labelled(line);
    if (kv) payRows.push(kv);
    else notes.push(line);
  }
  // The Express access note is about the Belfast airports' own charge: shown only when this booking paid one.
  const expressNoteAt = notes.indexOf(EXPRESS_DROP_OFF_PASSED_ON_NOTE);
  if (
    expressNoteAt >= 0 &&
    !hasPaidBelfastTerminalAccess({
      ...details,
      fromAirport: details.isFromAirport,
      expressDropOffAirport: details.expressDropOffAirport ?? details.airportCode,
    })
  ) {
    notes.splice(expressNoteAt, 1);
  }
  // Customer invoices show every amount to two decimal places (£5 → £5.00, £0 → £0.00).
  for (const row of payRows) row[1] = row[1].replace(/£(\d+)(?![\d.])/g, "£$1.00");
  const status = payRows.find(([k]) => k === "Status")?.[1] ?? "Paid & confirmed";

  const manage = (s["MANAGE YOUR BOOKING"]?.lines ?? []).map((l) => l.trim()).find((l) => /^https:\/\//.test(l));
  const vcard = (s["SAVE US FOR YOUR NEXT JOURNEY"]?.lines ?? []).map((l) => l.trim()).find((l) => /^https:\/\//.test(l));

  return { s, intro, first, thanks, journeys, rows, payRows, notes, status, manage, vcard };
}

export function buildPaidConfirmationBrandedEmail(
  details: PaidBookingReceipt,
  businessName = "My Airport Taxi NI",
  options?: { manageUrl?: string },
): RenderedBrandedEmail {
  const existing = buildCustomerConfirmationEmail(details, businessName, options);
  const { first, thanks, journeys, rows, payRows, notes, status, manage, vcard } = confirmationParts(existing.text, details);
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: `${thanks}`.slice(0, 140),
    eyebrow: "Booking confirmed",
    headline: `Thank you, ${first}`,
    status: { text: status, tone: /cash balance due|card balance due/i.test(status) ? "info" : "ok" },
    paragraphs: [thanks, "Please find your invoice details below."].filter(Boolean),
    journeys: { title: journeys.length > 1 ? "Your journeys" : "Your journey", items: journeys },
    summary: { title: "Booking details", rows },
    payment: { title: "Payment / invoice", rows: payRows },
    ...(notes.length ? { note: notes.join(" ") } : {}),
    ...(manage ? { button: { label: "Manage Your Booking", url: manage } } : {}),
    ...(vcard ? { saveContact: saveOurDetailsEmailBox(vcard) } : {}),
    closingParagraphs: [
      ...(manage ? ["Need to change pickup, destination, date, time, or passenger details? Use Manage Your Booking above."] : []),
      `Cancellation policy: ${CONFIRMATION_EMAIL_CANCELLATION_POLICY} Full details: ${BUSINESS_WEBSITE}${CANCELLATION_POLICY_PATH} and ${BUSINESS_WEBSITE}/terms/`,
      "We will contact you if we need any further information before your journey.",
      "If you have questions, reply to this email or WhatsApp us at @belfasttaxi.",
    ],
  });
}
