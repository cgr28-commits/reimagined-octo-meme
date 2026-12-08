/**
 * Email migration stages 5 and 6 (owner order, 8 Dec 2026): customer cancellation and refund
 * confirmations in the central branded template (Email Centre).
 *
 *  - cancellation_confirmation  every outcome that cancels a booking or a journey (customer
 *                               cancellation over / under 24 hours, goodwill refunds, business
 *                               cancellations, cancellations with no refund)
 *  - refund_confirmation        a refund while the booking stays booked (full or partial)
 *  - golf_cancellation          "Your golf transfers have been cancelled"
 *
 * Built from the EXISTING email's own text (buildCustomerCancellationEmails /
 * buildGolfCancellationEmail), so every amount, the refund timing, the cancellation terms and
 * policy links, the booking reference, the journey and the booking status are exactly the
 * existing email's. No telephone number; WhatsApp @belfasttaxi in the template footer.
 *
 * Used only once a type is in EMAIL_CENTRE_LIVE_TYPES; until then the existing senders run
 * exactly as before.
 */
import { renderBrandedEmail, type BrandedEmailJourney, type EmailStatusTone, type RenderedBrandedEmail } from "./branded-email-template";
import { formatUkDateTime } from "./uk-time";

/** One journey of the booking, as booked (return = from the drop-off back to the pickup). */
export type CancellationJourney = { date: string; time: string; from: string; to: string };

/**
 * What actually happened, from the refund engine (owner corrections, 8 Dec 2026): which journey
 * was cancelled, whether the other is still booked, and how much was refunded. Used for the
 * status line, the journeys and the wording, so the whole booking is only called cancelled when
 * every journey is, and a partial refund is never called full.
 */
export type CancellationContext = {
  cancelBooking: boolean;
  cancelledLeg?: "outbound" | "return";
  /** Journeys cancelled once this action is done (both = the whole booking is cancelled). */
  cancelledLegsAfter?: Array<"outbound" | "return">;
  outbound?: CancellationJourney;
  return?: CancellationJourney;
  refundAmountValue: number;
  cumulativeRefundedValue: number;
  originalAmountValue: number;
  bookingReference: string;
};

const whenOf = (j: CancellationJourney) => formatUkDateTime(j.date, j.time, { withZoneLabel: false }) || [j.date, j.time].filter(Boolean).join(" ");
const describe = (j: CancellationJourney) => `${whenOf(j)}, ${j.from} → ${j.to}`;

function refundWords(c: CancellationContext): "full refund issued" | "partial refund issued" | "no refund issued" {
  if (c.refundAmountValue <= 0) return "no refund issued";
  return c.originalAmountValue - c.cumulativeRefundedValue < 0.01 ? "full refund issued" : "partial refund issued";
}

export const CANCELLATION_EMAIL_TYPE = "cancellation_confirmation";
export const REFUND_EMAIL_TYPE = "refund_confirmation";
export const GOLF_CANCELLATION_EMAIL_TYPE = "golf_cancellation";

type Existing = { subject: string; text: string };

const KV = /^([^:]{2,60}): (.+)$/;
const JOURNEY_KEYS = new Set(["Trip", "When", "Pickup", "Drop-off"]);
const PAYMENT_KEYS = new Set([
  "Amount refunded",
  "Total refunded to date",
  "Original payment amount",
  "Original payment method",
  "Amount retained",
  "Remaining paid",
]);

/** Status line from the existing subject and text: never "refunded in full" unless it was. */
function statusOf(subject: string, text: string): { text: string; tone: EmailStatusTone } {
  const stillBooked = /remains booked|Booking status: Confirmed/i.test(text);
  // One journey of a return cancelled, the other still booked: name the journey, never "booking".
  const leg = /cancelled (return|outbound) journey|Your (return|outbound) journey has been cancelled/i.exec(text);
  if (leg && stillBooked) {
    const which = (leg[1] ?? leg[2]).toLowerCase() === "return" ? "Return" : "Outbound";
    const refunded = /^Cancellation & Refund/.test(subject) || /A refund of /.test(text);
    return { text: `${which} journey cancelled${refunded ? " · refund issued" : ""}`, tone: "info" };
  }
  if (/^Booking Cancellation Confirmed/.test(subject)) return { text: "Booking cancelled", tone: "info" };
  if (/^Cancellation & Refund/.test(subject)) return { text: "Booking cancelled · refund issued", tone: "info" };
  if (/^Full Refund Issued – Booking Remains Confirmed/.test(subject)) return { text: "Full refund issued · journey still booked", tone: "ok" };
  if (/^Full Refund Issued/.test(subject)) return { text: "Full refund issued", tone: "info" };
  if (/^Partial Refund Issued/.test(subject)) return { text: stillBooked ? "Partial refund issued · journey still booked" : "Partial refund issued", tone: stillBooked ? "ok" : "info" };
  return { text: "Booking update", tone: "info" };
}

function parse(existing: Existing) {
  const blocks = existing.text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const greeting = blocks[0] ?? "";
  const first = /^Hi ([^,]+),$/.exec(greeting)?.[1] ?? "";
  const paragraphs: string[] = [];
  const payment: string[] = [];
  const closing: string[] = [];
  const summary: Array<[string, string]> = [];
  const money: Array<[string, string]> = [];
  const journeys: BrandedEmailJourney[] = [];
  const links: Array<{ label: string; url: string }> = [];
  let inPayment = false;
  let afterDetails = false;
  for (const block of blocks.slice(/^Hi [^,]+,$/.test(greeting) ? 1 : 0)) {
    const lines = block.split("\n").map((l) => l.trim());
    if (lines[0] === "My Airport Taxi NI" || lines[0] === "Kind regards,") continue; // the template signs off
    if (block === "About your payment") { inPayment = true; continue; }
    if (lines.every((l) => KV.test(l))) {
      const pairs = lines.map((l) => KV.exec(l)!).map((m) => [m[1], m[2]] as [string, string]);
      const get = (k: string) => pairs.find(([key]) => key === k)?.[1];
      if (get("Pickup") || get("Drop-off")) {
        journeys.push({ when: get("When") ?? "", from: get("Pickup") ?? "", to: get("Drop-off") ?? "", ...(get("Trip") ? { detail: get("Trip")! } : {}) });
      }
      for (const [k, v] of pairs) {
        if (JOURNEY_KEYS.has(k) && (get("Pickup") || get("Drop-off"))) continue;
        (PAYMENT_KEYS.has(k) ? money : summary).push([k, v]);
      }
      afterDetails = true;
      continue;
    }
    if (lines.length === 3 && lines[2].includes(" → ")) {
      const [from, to] = lines[2].split(" → ");
      journeys.push({ when: lines[1], from, to, detail: lines[0] });
      continue;
    }
    if (lines.length === 2 && !lines[0].includes(":") && !/[.!?]$/.test(lines[0]) && lines[1].length < 60) {
      summary.push([lines[0], lines[1]]);
      continue;
    }
    if (/^You can read our .+ here:$/.test(lines[0]) && lines.slice(1).every((l) => /^https:\/\//.test(l))) {
      for (const url of lines.slice(1)) links.push({ label: /\/terms\/?$/.test(url) ? "Terms & Conditions" : /cancellation/.test(url) ? "Cancellation Policy" : url, url });
      (inPayment ? payment : paragraphs).push(lines[0].replace(/ here:$/, " using the links below."));
      continue;
    }
    if (/^(Thank you for choosing|We apologise for the inconvenience)/.test(block)) { closing.push(block); continue; }
    if (inPayment) payment.push(lines.join(" "));
    else if (afterDetails) closing.push(lines.join(" "));
    else paragraphs.push(lines.join(" "));
  }
  return { first, paragraphs, payment, closing, summary, money, journeys, links };
}

/** Customer cancellation or refund confirmation (refund-handlers), branded. */
export function buildCancellationRefundBrandedEmail(existing: Existing, context?: CancellationContext): RenderedBrandedEmail {
  const p = parse(existing);
  const c = context;
  // One journey of a return cancelled (owner correction, 8 Dec 2026): name it with its date, time
  // and route, confirm the other is still booked, and never call the whole booking cancelled
  // unless every journey now is.
  if (c?.cancelledLeg && c.outbound && c.return) {
    const leg = c.cancelledLeg;
    const other = leg === "return" ? "outbound" : "return";
    const cancelled = c[leg]!;
    const remaining = c[other]!;
    const bothCancelled = (c.cancelledLegsAfter ?? []).includes(other);
    const Leg = leg === "return" ? "Return" : "Outbound";
    const refund = refundWords(c);
    const subject = `${bothCancelled ? "Booking Cancelled" : `${Leg} Journey Cancelled`}${c.refundAmountValue > 0 ? " & Refund" : ""} – ${c.bookingReference}`;
    const refundLine = p.paragraphs.find((x) => /^A refund of /.test(x));
    const paragraphs = [
      `Your ${leg} journey on ${describe(cancelled)} has been cancelled.`,
      ...(refundLine ? [refundLine] : c.refundAmountValue > 0 ? [] : ["No refund is due for this journey."]),
      bothCancelled
        ? `Your ${other} journey was cancelled earlier, so your whole booking is now cancelled.`
        : `Your ${other} journey on ${describe(remaining)} is still booked as scheduled.`,
    ];
    const summary = p.summary
      .filter(([k]) => k !== "Booking status")
      .concat([["Booking status", bothCancelled ? "Cancelled — both journeys cancelled" : `${Leg} journey cancelled; ${other} journey still booked`]]);
    return renderBrandedEmail({
      subject,
      preheader: paragraphs[0],
      eyebrow: bothCancelled ? "Cancellation confirmed" : "Journey cancelled",
      headline: p.first ? `Hi ${p.first}` : "Your cancellation",
      status: { text: `${bothCancelled ? "Booking cancelled" : `${Leg} journey cancelled`} · ${refund === "no refund issued" ? "no refund due" : refund}`, tone: "info" },
      paragraphs,
      journeys: {
        title: "Your journeys",
        items: (["outbound", "return"] as const).map((l) => ({
          when: whenOf(c[l]!),
          from: c[l]!.from,
          to: c[l]!.to,
          detail: `${l === "outbound" ? "Outbound" : "Return"} · ${l === leg || bothCancelled ? "cancelled" : "still booked"}`,
        })),
      },
      summary: { title: "Booking details", rows: summary },
      ...(p.money.length ? { payment: { title: "Refund details", rows: p.money } } : {}),
      ...(p.payment.length ? { note: `About your payment: ${p.payment.join(" ")}` } : {}),
      ...(p.links[0] ? { button: p.links[0] } : {}),
      ...(p.links[1] ? { secondaryLink: p.links[1] } : {}),
      closingParagraphs: p.closing,
    });
  }
  const cancelled = c ? c.cancelBooking : /^(Booking Cancellation Confirmed|Cancellation & Refund)/.test(existing.subject);
  // Whole booking of a return cancelled: show both journeys, each marked cancelled.
  const journeys =
    c && c.cancelBooking && c.outbound && c.return
      ? (["outbound", "return"] as const).map((l) => ({ when: whenOf(c[l]!), from: c[l]!.from, to: c[l]!.to, detail: `${l === "outbound" ? "Outbound" : "Return"} · cancelled` }))
      : p.journeys;
  const status = c
    ? c.cancelBooking
      ? { text: `Booking cancelled · ${refundWords(c)}`, tone: "info" as EmailStatusTone }
      : { text: `${refundWords(c) === "full refund issued" ? "Full refund issued" : "Partial refund issued"} · journey still booked`, tone: "ok" as EmailStatusTone }
    : statusOf(existing.subject, existing.text);
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: p.paragraphs[0] ?? p.payment[0] ?? "",
    eyebrow: cancelled ? "Cancellation confirmed" : "Refund confirmation",
    headline: p.first ? `Hi ${p.first}` : cancelled ? "Your cancellation" : "Your refund",
    status,
    paragraphs: p.paragraphs,
    ...(journeys.length ? { journeys: { title: cancelled ? "Cancelled booking" : "Your booking", items: journeys } } : {}),
    ...(p.summary.length ? { summary: { title: "Booking details", rows: p.summary } } : {}),
    ...(p.money.length ? { payment: { title: "Refund details", rows: p.money } } : {}),
    // "About your payment" (refund due or not, refund timing, nothing more to pay): highlighted.
    ...(p.payment.length ? { note: `About your payment: ${p.payment.join(" ")}` } : {}),
    ...(p.links[0] ? { button: p.links[0] } : {}),
    ...(p.links[1] ? { secondaryLink: p.links[1] } : {}),
    closingParagraphs: p.closing,
  });
}

/** "Your golf transfers have been cancelled", branded (every cancelled journey, refund line). */
export function buildGolfCancellationBrandedEmail(existing: Existing): RenderedBrandedEmail {
  const lines = existing.text.split("\n").map((l) => l.trim());
  const first = /^Hi ([^,]+),$/.exec(lines[0] ?? "")?.[1] ?? "";
  const at = lines.indexOf("Cancelled journeys");
  const before = lines.slice(1, at).filter(Boolean);
  const rows: Array<[string, string]> = [];
  const paragraphs: string[] = [];
  for (const line of before) {
    const m = KV.exec(line);
    if (m) rows.push([m[1], m[2]]);
    else paragraphs.push(line);
  }
  let i = at + 1;
  const details: Array<[string, string]> = [];
  for (; at >= 0 && i < lines.length && lines[i]; i++) {
    const m = KV.exec(lines[i]);
    if (!m) continue;
    details.push([m[1], m[2]]);
  }
  const closing = lines.slice(i).filter((l) => l && !["Kind regards,", "My Airport Taxi NI", "Private Golf & Airport Transfers", "www.myairporttaxini.co.uk"].includes(l));
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: paragraphs[0] ?? "",
    eyebrow: "Golf transfers cancelled",
    headline: first ? `Hi ${first}` : "Your golf transfers",
    status: { text: "Golf transfers cancelled", tone: "info" },
    paragraphs,
    summary: { title: "Booking details", rows },
    ...(details.length ? { payment: { title: "Cancelled journeys", rows: details } } : {}),
    closingParagraphs: closing,
  });
}
