/**
 * Email migration stage 8 (owner order, 8 Dec 2026): the remaining transactional customer emails
 * in the central branded template (Email Centre).
 *
 *  - card_balance          "Your balance of £X is now due", the reminder, the final reminder, and
 *                          "Balance received — you're all paid"
 *  - short_notice_declined "Booking Request Unavailable" (owner decline, or no response in time)
 *  - account_login_code    "123456 is your My Airport Taxi NI sign-in code"
 *
 * Each is built from the EXISTING email's own text, so every amount, deadline, payment link,
 * reference, journey and instruction is exactly the existing email's. The telephone number in the
 * existing sign-offs is removed (reply to the email or WhatsApp @belfasttaxi).
 *
 * Used only once a type is in EMAIL_CENTRE_LIVE_TYPES; until then the existing senders run.
 */
import { renderBrandedEmail, type BrandedEmailJourney, type EmailStatusTone, type RenderedBrandedEmail } from "./branded-email-template";

export const CARD_BALANCE_EMAIL_TYPE = "card_balance";
export const SHORT_NOTICE_DECLINED_EMAIL_TYPE = "short_notice_declined";
export const ACCOUNT_LOGIN_CODE_EMAIL_TYPE = "account_login_code";

type Existing = { subject: string; text: string };

const KV = /^([^:]{2,40}): (.+)$/;
const SIGNOFF = /^(My Airport Taxi NI( · .*)?|https:\/\/www\.myairporttaxini\.co\.uk\/?|Call: .*|Email: .*|Any questions\? .*)$/;

/** Plain-text blocks of an existing email, without its greeting and contact sign-off. */
function blocksOf(text: string) {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const greeting = blocks[0] ?? "";
  const first = /^Hi ([^,]+),$/.exec(greeting)?.[1] ?? "";
  const body = blocks.slice(/^Hi\b[^\n]*,$/.test(greeting) ? 1 : 0).map((b) => b.split("\n").map((l) => l.trim()).filter((l) => !SIGNOFF.test(l))).filter((ls) => ls.length);
  return { first, body };
}

export type CardBalanceKind = "link" | "reminder" | "final" | "paid";

/** Card balance emails (card-balance.ts), branded. */
export function buildCardBalanceBrandedEmail(existing: Existing, kind: CardBalanceKind, payUrl?: string): RenderedBrandedEmail {
  const { first, body } = blocksOf(existing.text);
  const paragraphs: string[] = [];
  const rows: Array<[string, string]> = [];
  const journeys: BrandedEmailJourney[] = [];
  let payLabel = "";
  let warning = "";
  for (const lines of body) {
    if (lines.some((l) => l.includes(" → "))) {
      const route = lines.find((l) => l.includes(" → "))!;
      const [from, to] = route.split(" → ");
      const when = lines.map((l) => /^Pickup: (.+)$/.exec(l)?.[1]).find(Boolean) ?? "";
      journeys.push({ when, from, to });
      for (const l of lines) {
        const m = KV.exec(l);
        if (m && m[1] !== "Pickup") rows.push([m[1], m[2]]);
      }
      continue;
    }
    if (lines[0] === "Pay securely by card here:") { payLabel = "Pay securely by card"; continue; }
    if (/^Please pay by /.test(lines[0])) { warning = lines.join(" "); continue; }
    paragraphs.push(lines.join(" "));
  }
  const balance = rows.find(([k]) => k === "Balance due")?.[1];
  const status: { text: string; tone: EmailStatusTone } =
    kind === "paid"
      ? { text: "Balance received · fully paid", tone: "ok" }
      : kind === "final"
        ? { text: `Final reminder · ${balance ?? "balance"} due`, tone: "warn" }
        : { text: `Balance due · ${balance ?? ""}`.trim(), tone: "warn" };
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: paragraphs[0] ?? "",
    eyebrow: kind === "paid" ? "Payment received" : kind === "final" ? "Final reminder" : "Balance due",
    headline: first ? `Hi ${first}` : "Your booking",
    status,
    paragraphs,
    ...(journeys.length ? { journeys: { title: "Your journey", items: journeys } } : {}),
    ...(rows.length ? { summary: { title: kind === "paid" ? "Booking details" : "Balance details", rows } } : {}),
    ...(warning ? { note: warning } : {}),
    ...(kind !== "paid" && payUrl && payLabel ? { button: { label: balance ? `Pay ${balance} by card` : payLabel, url: payUrl } } : {}),
    ...(kind !== "paid" && payUrl ? { showPaymentBadges: false } : {}),
    closingParagraphs: ["Any questions? Just reply to this email, or WhatsApp us at @belfasttaxi."],
  });
}

/** "Booking Request Unavailable" (short-notice decline / response expiry), branded. */
export function buildShortNoticeDeclinedBrandedEmail(existing: Existing): RenderedBrandedEmail {
  const { first, body } = blocksOf(existing.text);
  const paragraphs: string[] = [];
  const rows: Array<[string, string]> = [];
  const journeys: BrandedEmailJourney[] = [];
  const closing: string[] = [];
  for (const lines of body) {
    const route = lines.find((l) => l.includes(" → "));
    if (route) {
      const [from, to] = route.split(" → ");
      const when = lines.find((l) => l !== route && !KV.test(l)) ?? "";
      journeys.push({ when, from, to });
      for (const l of lines) {
        const m = KV.exec(l);
        if (m) rows.push([m[1], m[2]]);
      }
      continue;
    }
    if (/^We[’']d be glad to help with another time/.test(lines[0])) { closing.push(lines.join(" ")); continue; }
    paragraphs.push(lines.join(" "));
  }
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: paragraphs.find((p) => /sorry/i.test(p)) ?? paragraphs[0] ?? "",
    eyebrow: "Booking request",
    headline: first ? `Hi ${first}` : "Your booking request",
    status: { text: "Not confirmed · no payment taken", tone: "info" },
    paragraphs,
    ...(journeys.length ? { journeys: { title: "Your requested journey", items: journeys } } : {}),
    ...(rows.length ? { summary: { title: "Request details", rows } } : {}),
    closingParagraphs: closing,
  });
}

/** Sign-in code for My bookings, branded (the code shown large, as today). */
export function buildAccountLoginCodeBrandedEmail(existing: Existing, code: string): RenderedBrandedEmail {
  const { first, body } = blocksOf(existing.text);
  const lines = body.map((ls) => ls.join(" "));
  const expires = lines.find((l) => /^It expires in /.test(l)) ?? "";
  const [expiry, ...ignore] = expires.split(/(?<=minutes\.) /);
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: `Your sign-in code is ${code}`,
    eyebrow: "My bookings",
    headline: first ? `Hi ${first}` : "Your sign-in code",
    paragraphs: lines.filter((l) => l !== expires).map((l) => l.replace(/ is: \d+$/, " is:")),
    summary: { title: "Sign-in code", rows: [["Code", code]] },
    note: expiry,
    closingParagraphs: [ignore.join(" ")].filter(Boolean),
    omitSignoff: false,
  });
}
