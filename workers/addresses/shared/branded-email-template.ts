/**
 * Central branded email template (email foundations, owner-approved 6 Dec 2026).
 *
 * One layout for every customer email: logo on a navy #071C38 header with an
 * emerald #2FBF4A rule, a white content card, and a navy footer with the website
 * and WhatsApp @belfasttaxi only — never a telephone number. Each email type
 * supplies content (a spec); nothing here builds its own frame.
 *
 * Email-safe HTML: tables, inline styles, web-safe fonts (Georgia headings,
 * Helvetica/Arial body), light colour scheme declared so dark-mode mail apps keep
 * the brand colours readable. Every value is escaped; specs carry plain text only.
 * A plain-text version is generated from the same spec.
 *
 * Not used by any live email yet: each migration stage switches emails over
 * separately, behind its own approval.
 */

import { businessWhatsAppChatUrl } from "./business-email";
import { fareComparisonFigures, fareFigureName as figureName, type FareComparisonEmailBox } from "./fare-comparison-card";

export const BRAND_NAVY = "#071C38";
export const BRAND_EMERALD = "#2FBF4A";
export const BRAND_WHITE = "#FFFFFF";
const INK = "#071C38";
const MUTED = "#4A5B72";
const SOFT = "#F3F6F9";
const LINE = "#E1E7EE";
/** Emerald is not a text colour on white: small green text uses this darker green. */
const GREEN_TEXT = "#16803C";
const SERIF = "Georgia,'Times New Roman',serif";
const SANS = "'Helvetica Neue',Helvetica,Arial,sans-serif";
/** Brand sans (Manrope on the website). Mail apps without it fall back to Helvetica/Arial. */
/** A flat gradient: Gmail/iOS dark mode recolours plain navy backgrounds but leaves background images alone. */
const NAVY_FIXED = `background-color:${BRAND_NAVY};background-image:linear-gradient(${BRAND_NAVY},${BRAND_NAVY});`;
/** Same trick for a pale surround: Gmail/iOS turns a plain pale colour dark instead of pale blue. */
/** Compact (review) layout: footer lives inside the white panel, same styling as the body copy. */
function compactPanelFooterHtml(s: BrandedEmailSpec): string {
  return `<div style="border-top:1px solid ${LINE};margin-top:6px;padding:14px 0 18px;text-align:center;">` +
    `<div style="font:700 15px/1.4 ${BRAND_SANS};color:${INK};">My Airport Taxi NI</div>` +
    `<div style="font:13px/1.7 ${SANS};color:${INK};margin-top:4px;"><a href="${BRAND_WEBSITE_URL}/" style="color:${GREEN_TEXT};text-decoration:none;font-weight:700;">${BRAND_WEBSITE_LABEL}</a></div>` +
    `<div style="font:12px/1.6 ${SANS};color:${MUTED};margin-top:8px;">${escapeEmailHtml(s.footnote ?? "")}<br>` +
    `<a href="${BRAND_WEBSITE_URL}/terms/" style="color:${MUTED};">Terms</a> · <a href="${BRAND_WEBSITE_URL}/privacy/" style="color:${MUTED};">Privacy</a>` +
    (s.unsubscribeUrl ? ` · <a href="${escapeEmailHtml(safeUrl(s.unsubscribeUrl))}" style="color:${MUTED};">${escapeEmailHtml(s.unsubscribeLabel ?? "Unsubscribe")}</a>` : "") +
    `</div></div>`;
}
const SURROUND_LIGHT = "#E9EEF4";
const LIGHT_FIXED = `background-color:${SURROUND_LIGHT};background-image:linear-gradient(${SURROUND_LIGHT},${SURROUND_LIGHT});`;
const BRAND_SANS = "Manrope,'Helvetica Neue',Helvetica,Arial,sans-serif";

export const BRAND_WEBSITE_URL = "https://www.myairporttaxini.co.uk";
export const BRAND_WEBSITE_LABEL = "www.myairporttaxini.co.uk";
export const BRAND_WHATSAPP_HANDLE = "@belfasttaxi";
/** Click-to-chat link: the number is only ever in the href, never shown (existing rule). */
export const BRAND_WHATSAPP_URL = businessWhatsAppChatUrl();
export const BRAND_LOGO_URL = `${BRAND_WEBSITE_URL}/logo-email-wide.png`;
/**
 * Whole email header as one image: navy background, logo and emerald rule built in
 * (1200×178, shown at 600×89). Mail apps in dark mode (Gmail on iPhone) recolour a
 * navy cell to pale, which hid the white lettering of the transparent logo; they do
 * not recolour images, so the header now looks the same in light and dark mode.
 * The original logo files are unchanged.
 */
export const BRAND_HEADER_IMAGE_URL = `${BRAND_WEBSITE_URL}/email/header-navy.png`;
export const BRAND_PAYMENT_BADGES_URL = `${BRAND_WEBSITE_URL}/email/payment-methods.png`;

export type EmailStatusTone = "ok" | "info" | "warn" | "stop";

export type BrandedEmailJourney = {
  /** e.g. "Fri 15 Jan 2027 · 14:20" */
  when: string;
  from: string;
  to: string;
  detail?: string;
};

export type BrandedEmailSpec = {
  subject: string;
  /** Hidden preview line shown by mail apps after the subject. */
  preheader?: string;
  /** Small label above the headline, e.g. "Booking confirmed". */
  eyebrow: string;
  headline: string;
  /** Status label, e.g. ["Confirmed · paid", "ok"] or ["Not booked yet", "info"]. */
  status?: { text: string; tone: EmailStatusTone };
  paragraphs: string[];
  journeys?: { title: string; items: BrandedEmailJourney[] };
  summary?: { title: string; rows: Array<[string, string]> };
  payment?: { title: string; rows: Array<[string, string]> };
  note?: string;
  /**
   * Titled information sections (e.g. "Where to go"), each with paragraphs and, optionally, images
   * from the business website only (airport maps). Shown after the summary / payment panels.
   */
  sections?: Array<{ title: string; paragraphs: string[]; images?: Array<{ src: string; alt: string; title?: string; caption?: string }> }>;
  button?: { label: string; url: string };
  /**
   * Titled sections shown immediately below the button, in the same panel style as `sections`
   * (e.g. "Phone Charging Available" under the guest Wi-Fi button). Optional; unused by other emails.
   */
  sectionsAfterButton?: Array<{ title: string; paragraphs: string[] }>;
  /** "Fixed fare vs metered fare" (#1416): real text in two price tiles, below the button. Festive quotations only. */
  fareComparison?: FareComparisonEmailBox;
  secondaryLink?: { label: string; url: string };
  /**
   * "Save our details" box (owner, 20 Dec 2026): a heading, a sentence and a navy button that opens
   * the TAP contact card. Shown where `secondaryLink` would be; used by the booking confirmations.
   */
  saveContact?: { heading: string; text: string; label: string; url: string };
  showPaymentBadges?: boolean;
  closingParagraphs?: string[];
  /** Marketing emails must carry an unsubscribe link. */
  unsubscribeUrl?: string;
  /** Words for that link (default "Unsubscribe"), e.g. "Stop review reminders". */
  unsubscribeLabel?: string;
  footnote?: string;
  /** Review-request layout: one full-width centred button, no WhatsApp line in the footer. */
  prominentButton?: boolean;
  /** Optional line under the headline (review-request layout). */
  subheadline?: string;
  /**
   * Review-request layout: brand sans (Manrope, then Helvetica/Arial) for the headline and
   * subheadline instead of the serif, compact spacing, and a small logo image above the headline.
   */
  compactSans?: boolean;
  /** Review-request layout: pale surround instead of navy (fallback if a mail app turns navy pale). */
  lightSurround?: boolean;
  headerIconUrl?: string;
  headerIconAlt?: string;
  /** Leave the WhatsApp line out of the footer (HTML and plain text). */
  hideWhatsApp?: boolean;
  /** Replace the standard "Kind regards, My Airport Taxi NI" sign-off (the footer still names the business). */
  omitSignoff?: boolean;
};

export type RenderedBrandedEmail = { subject: string; html: string; text: string };

const TONES: Record<EmailStatusTone, { bg: string; fg: string }> = {
  ok: { bg: "#E4F6E9", fg: GREEN_TEXT },
  info: { bg: "#EAF1FB", fg: "#1D4E89" },
  warn: { bg: "#FFF4DB", fg: "#8A5A00" },
  stop: { bg: "#FDECEC", fg: "#B42318" },
};

/** Never allow a phone number into a customer footer or the template's fixed copy. */
export const PHONE_NUMBER_PATTERN = /(?:\+?44\s?|0)(?:\d[\s-]?){9,10}\b/;

export function escapeEmailHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeUrl(url: string): string {
  return /^https:\/\/[^\s"'<>]+$/.test(url) ? url : BRAND_WEBSITE_URL;
}

/** Footer/WhatsApp link: escape the query string's ampersands for HTML. */
const WHATSAPP_HREF = escapeEmailHtml(BRAND_WHATSAPP_URL);

/** Wrap very long words (addresses, URLs) inside the card instead of clipping or scrolling sideways. */
const WRAP = "word-break:break-word;overflow-wrap:anywhere;";

/**
 * A value is "wide" when it will not sit comfortably beside its label on a phone: an email
 * address, or anything longer than about 22 characters. Wide values get the full card width with
 * the label above; short ones keep the two-column layout.
 */
function isWideValue(v: string): boolean {
  return v.includes("@") || v.length > 22;
}

/** "A → B" shown as two full-width lines with a small downward arrow between them. */
function stackedRoute(v: string): string | null {
  const parts = v.split(" → ").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  return parts
    .map((p) => `<div style="${WRAP}">${escapeEmailHtml(p)}</div>`)
    .join(`<div style="font:700 14px/1.2 ${SANS};color:${GREEN_TEXT};padding:2px 0;" aria-hidden="true">&#8595;</div>`);
}

function rowsHtml(rows: Array<[string, string]>): string {
  return rows
    .map(([k, v]) => {
      if (isWideValue(v)) {
        return (
          `<tr><td colspan="2" style="padding:9px 0;border-bottom:1px solid ${LINE};">` +
          `<div style="font:13px/1.45 ${SANS};color:${MUTED};">${escapeEmailHtml(k)}</div>` +
          `<div style="font:600 14px/1.45 ${SANS};color:${INK};margin-top:2px;${WRAP}">${stackedRoute(v) ?? escapeEmailHtml(v)}</div>` +
          `</td></tr>`
        );
      }
      return (
        `<tr><td class="lab" style="padding:9px 12px 9px 0;font:13px/1.45 ${SANS};color:${MUTED};vertical-align:top;width:38%;border-bottom:1px solid ${LINE};">${escapeEmailHtml(k)}</td>` +
        `<td style="padding:9px 0;font:600 14px/1.45 ${SANS};color:${INK};vertical-align:top;border-bottom:1px solid ${LINE};${WRAP}">${escapeEmailHtml(v)}</td></tr>`
      );
    })
    .join("");
}

function panel(title: string, inner: string): string {
  return (
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${SOFT};border-radius:14px;margin:8px 0 20px;" bgcolor="${SOFT}"><tr><td style="padding:16px 18px;">` +
    `<div style="font:700 12px/1.3 ${SANS};letter-spacing:.08em;text-transform:uppercase;color:${MUTED};margin-bottom:4px;">${escapeEmailHtml(title)}</div>` +
    `${inner}</td></tr></table>`
  );
}

function journeysHtml(items: BrandedEmailJourney[]): string {
  return items
    .map(
      (j, i) =>
        `<tr><td style="padding:12px 0;border-bottom:1px solid ${LINE};">` +
        `<div style="font:700 12px/1.3 ${SANS};letter-spacing:.06em;text-transform:uppercase;color:${GREEN_TEXT};">Journey ${i + 1} · ${escapeEmailHtml(j.when)}</div>` +
        `<div style="font:600 15px/1.45 ${SANS};color:${INK};margin-top:4px;${WRAP}">${escapeEmailHtml(j.from)}</div>` +
        `<div style="font:700 15px/1.2 ${SANS};color:${GREEN_TEXT};padding:2px 0;" aria-hidden="true">&#8595;</div>` +
        `<div style="font:600 15px/1.45 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(j.to)}</div>` +
        (j.detail ? `<div style="font:13px/1.45 ${SANS};color:${MUTED};margin-top:2px;">${escapeEmailHtml(j.detail)}</div>` : "") +
        `</td></tr>`,
    )
    .join("");
}

/** Amounts and the waiting time stay on one line; everything else wraps. */
const keepTogether = (text: string) =>
  escapeEmailHtml(text).replace(/0–\d+ min waiting|cross-border|[£€][\d,.]*\d/g, (words) => `<span style="white-space:nowrap;">${words}</span>`);

/**
 * "Fixed fare vs metered fare", as on the website. Ordinary amounts sit side by side at every width; long ones
 * side by side on a wide screen and one above the other on a phone (inline blocks, so no media query is needed).
 */
function fareComparisonHtml(box: FareComparisonEmailBox): string {
  const line = (text: string, style: string) => `<div style="${style}${WRAP}">${text}</div>`;
  const tile = (label: string, amount: string, ours: boolean) =>
    `<div style="font:600 13px/1.35 ${SANS};color:${INK};">${escapeEmailHtml(label)}</div>` +
    `<div style="font:800 20px/1.25 ${SANS};color:${ours ? GREEN_TEXT : INK};margin-top:4px;white-space:nowrap;">${escapeEmailHtml(amount)}</div>`;
  const cell = (ours: boolean) => `padding:12px 10px;border:1px solid ${ours ? "#BFE3C7" : "#D6DFEA"};border-radius:12px;background:${ours ? "#EFF9F1" : "#F8FAFC"};vertical-align:top;text-align:left;`;
  const small = (text: string) => line(keepTogether(text), `margin-top:4px;font:13px/1.5 ${SANS};color:${MUTED};`);
  const bg = (ours: boolean) => (ours ? "#EFF9F1" : "#F8FAFC");
  const c = box.comparison;
  const figures = c ? fareComparisonFigures(c) : [];
  let tiles = "";
  if (c) {
    const prices: Array<[string, string, boolean]> = [["Your fixed fare", box.fixedFareLabel, true], [c.label, c.range, false]];
    tiles =
      box.fixedFareLabel.length + c.range.length <= 13
        ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:12px 0 0;border-collapse:separate;"><tr>` +
          prices.map(([label, amount, ours]) => `<td width="${ours ? "39%" : "59%"}" bgcolor="${bg(ours)}" style="${cell(ours)}">${tile(label, amount, ours)}</td>`).join(`<td width="2%" style="width:2%;min-width:6px;padding:0 3px;font-size:0;">&nbsp;</td>`) +
          `</tr></table>`
        : `<div style="margin:4px 0 0;font-size:0;">` +
          prices.map(([label, amount, ours]) => `<div style="display:inline-block;width:100%;max-width:226px;margin:8px 8px 0 0;vertical-align:top;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td bgcolor="${bg(ours)}" style="${cell(ours)}">${tile(label, amount, ours)}</td></tr></table></div>`).join("") +
          `</div>`;
    // The Irish figure is the smaller one, in euro, across the box under the two prices (#1427).
    if (c.also) {
      tiles +=
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 0;border-collapse:separate;"><tr><td bgcolor="${bg(false)}" style="${cell(false)}">` +
        `<span style="font:600 13px/1.5 ${SANS};color:${INK};">${escapeEmailHtml(c.also.label)}</span> ` +
        `<span style="font:700 15px/1.5 ${SANS};color:${INK};white-space:nowrap;">${escapeEmailHtml(c.also.range)}</span></td></tr></table>`;
    }
  }
  return (
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${BRAND_WHITE};border:1px solid #BCD8C2;border-radius:14px;margin:8px 0 20px;border-collapse:separate;" bgcolor="${BRAND_WHITE}"><tr><td style="padding:16px;">` +
    `<div style="font:700 13px/1.3 ${SANS};letter-spacing:.04em;text-transform:uppercase;color:${GREEN_TEXT};">${escapeEmailHtml(box.title)}</div>` +
    tiles +
    figures.map((one) => line(keepTogether(figures.length > 1 ? `${figureName(one.label)}: ${one.basis}` : one.basis), `margin-top:12px;font:600 14px/1.45 ${SANS};color:${INK};`) + one.notes.map(small).join("")).join("") +
    box.details.map(small).join("") +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:12px;${c || box.details.length ? `border-top:1px solid ${LINE};` : ""}">` +
    box.points
      .map((point, i) => `<tr><td width="22" style="width:22px;padding:${i ? 5 : 10}px 0 0;font:700 14px/1.45 ${SANS};color:${GREEN_TEXT};vertical-align:top;">&#10003;</td><td style="padding:${i ? 5 : 10}px 0 0;font:600 14px/1.45 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(point)}</td></tr>`)
      .join("") +
    `</table></td></tr></table>`
  );
}

function fareComparisonText(box: FareComparisonEmailBox): string[] {
  const c = box.comparison;
  return [
    box.title,
    ...(c ? [`Your fixed fare: ${box.fixedFareLabel}`, ...fareComparisonFigures(c).flatMap((one) => [`${one.label}: ${one.range}`, one.basis, ...one.notes])] : []),
    ...box.details,
    ...box.points.map((point) => `✓ ${point}`),
    "",
  ];
}

const para = (p: string) => `<p style="margin:0 0 14px;font:15px/1.6 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(p)}</p>`;


const paraCompact = (p: string) => `<p style="margin:0 0 10px;font:15px/1.55 ${SANS};color:${INK};">${escapeEmailHtml(p)}</p>`;

function defaultHeadHtml(s: BrandedEmailSpec): string {
  return `${s.eyebrow ? `<div style="font:700 12px/1.3 ${SANS};letter-spacing:.12em;text-transform:uppercase;color:${GREEN_TEXT};margin-bottom:10px;">${escapeEmailHtml(s.eyebrow)}</div>` : ""}
<h1 style="margin:0 0 ${s.subheadline ? "6" : "14"}px;font:700 28px/1.2 ${SERIF};color:${BRAND_NAVY};">${escapeEmailHtml(s.headline)}</h1>
${s.subheadline ? `<p style="margin:0 0 20px;font:700 18px/1.4 ${SERIF};color:${GREEN_TEXT};">${escapeEmailHtml(s.subheadline)}</p>` : ""}`;
}

/** Review-request head: small logo, then a centred brand-sans headline and subheadline. */
function compactHeadHtml(s: BrandedEmailSpec): string {
  const icon = s.headerIconUrl
    ? `<div style="text-align:center;margin:0 0 8px;"><img src="${escapeEmailHtml(s.headerIconUrl)}" alt="${escapeEmailHtml(s.headerIconAlt ?? "")}" width="28" height="28" style="display:inline-block;width:28px;height:28px;border:0;"></div>`
    : "";
  return `${icon}<h1 style="margin:0 0 4px;text-align:center;font:800 26px/1.2 ${BRAND_SANS};color:${BRAND_NAVY};">${escapeEmailHtml(s.headline)}</h1>
${s.subheadline ? `<p style="margin:0 0 14px;padding:0 0 14px;border-bottom:1px solid ${LINE};text-align:center;font:700 16px/1.4 ${BRAND_SANS};color:${GREEN_TEXT};">${escapeEmailHtml(s.subheadline)}</p>` : ""}`;
}

/** First closing line sits under the button as a muted note, the rest after a thin rule. */
function compactClosingHtml(items: string[]): string {
  if (!items.length) return "";
  const [first, ...rest] = items;
  return `<p style="margin:0 0 12px;text-align:center;font:13px/1.5 ${SANS};color:${MUTED};">${escapeEmailHtml(first)}</p>` +
    (rest.length
      ? `<div style="border-top:1px solid ${LINE};padding-top:12px;">${rest.map((p, i) => `<p style="margin:0 0 8px;text-align:center;font:${i === 0 ? "700 15px" : "400 14px"}/1.5 ${SANS};color:${INK};">${escapeEmailHtml(p)}</p>`).join("")}</div>`
      : "");
}

/**
 * Plain-text links show the URL in full, so a WhatsApp click-to-chat link would
 * expose the number. Show the handle instead (the number is never displayed).
 */
function textLink(label: string, url: string): string {
  const safe = safeUrl(url);
  if (/^https:\/\/(wa\.me|api\.whatsapp\.com|wa\.link)\//i.test(safe)) {
    return label.includes(BRAND_WHATSAPP_HANDLE) ? label : `${label}: WhatsApp ${BRAND_WHATSAPP_HANDLE}`;
  }
  return `${label}: ${safe}`;
}

export function renderBrandedEmail(spec: BrandedEmailSpec): RenderedBrandedEmail {
  const s = spec;
  const status = s.status
    ? `<div style="margin:0 0 18px;"><span style="display:inline-block;padding:5px 12px;border-radius:999px;background:${TONES[s.status.tone].bg};color:${TONES[s.status.tone].fg};font:700 12px/1.2 ${SANS};">${escapeEmailHtml(s.status.text)}</span></div>`
    : "";
  const journeys = s.journeys
    ? panel(s.journeys.title, `<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${journeysHtml(s.journeys.items)}</table>`)
    : "";
  const summary = s.summary ? panel(s.summary.title, `<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rowsHtml(s.summary.rows)}</table>`) : "";
  const payment = s.payment ? panel(s.payment.title, `<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rowsHtml(s.payment.rows)}</table>`) : "";
  const sections = (s.sections ?? [])
    .map((sec) =>
      panel(
        sec.title,
        sec.paragraphs.map((p) => `<p style="margin:6px 0 8px;font:14px/1.6 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(p)}</p>`).join("") +
          (sec.images ?? [])
            .filter((img) => img.src.startsWith(`${BRAND_WEBSITE_URL}/`) && safeUrl(img.src) === img.src)
            .map(
              (img) =>
                `<div style="margin:14px 0 4px;">${img.title ? `<div style="font:700 15px/1.4 ${SANS};color:${INK};margin-bottom:4px;">${escapeEmailHtml(img.title)}</div>` : ""}` +
                `${img.caption ? `<div style="font:13px/1.5 ${SANS};color:${MUTED};margin-bottom:8px;">${escapeEmailHtml(img.caption)}</div>` : ""}` +
                `<img src="${escapeEmailHtml(img.src)}" alt="${escapeEmailHtml(img.alt)}" width="528" style="display:block;width:100%;max-width:528px;height:auto;border:0;border-radius:10px;background:#ffffff;"></div>`,
            )
            .join(""),
      ),
    )
    .join("");
  const afterButton = (s.sectionsAfterButton ?? [])
    .map((sec) =>
      panel(sec.title, sec.paragraphs.map((p) => `<p style="margin:6px 0 8px;font:14px/1.6 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(p)}</p>`).join("")),
    )
    .join("");
  const note = s.note
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 18px;"><tr><td style="border-left:4px solid ${BRAND_EMERALD};background:#F7FBF8;padding:12px 14px;font:14px/1.55 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(s.note)}</td></tr></table>`
    : "";
  const button = s.button && s.prominentButton
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:${s.compactSans ? "4px 0 10px" : "10px 0 14px"};"><tr><td align="center" style="background-color:${BRAND_EMERALD};background-image:linear-gradient(${BRAND_EMERALD},${BRAND_EMERALD});border-radius:14px;" bgcolor="${BRAND_EMERALD}"><a href="${escapeEmailHtml(safeUrl(s.button.url))}" style="display:block;padding:${s.compactSans ? "17px 20px" : "20px 24px"};font:800 18px/1.2 ${s.compactSans ? BRAND_SANS : SANS};color:${BRAND_NAVY};-webkit-text-fill-color:${BRAND_NAVY};text-align:center;text-decoration:none;">${escapeEmailHtml(s.button.label)}</a></td></tr></table>`
    : s.button
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:6px 0 18px;"><tr><td style="background:${BRAND_EMERALD};border-radius:12px;" bgcolor="${BRAND_EMERALD}"><a href="${escapeEmailHtml(safeUrl(s.button.url))}" style="display:inline-block;padding:15px 28px;font:700 16px/1.2 ${SANS};color:${BRAND_NAVY};-webkit-text-fill-color:${BRAND_NAVY};text-decoration:none;">${escapeEmailHtml(s.button.label)}</a></td></tr></table>`
    : "";
  const secondary = s.secondaryLink
    ? `<p style="margin:0 0 ${s.compactSans ? 12 : 18}px;${s.compactSans ? "text-align:center;" : ""}font:${s.compactSans ? 13 : 14}px/1.5 ${SANS};"><a href="${escapeEmailHtml(safeUrl(s.secondaryLink.url))}" style="color:${GREEN_TEXT};font-weight:700;text-decoration:underline;">${escapeEmailHtml(s.secondaryLink.label)}</a></p>`
    : "";
  const saveContact = s.saveContact
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${SOFT};border-radius:14px;margin:4px 0 20px;border-left:4px solid ${BRAND_EMERALD};" bgcolor="${SOFT}"><tr><td style="padding:16px 18px;">` +
      `<p style="margin:0 0 6px;font:700 17px/1.3 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(s.saveContact.heading)}</p>` +
      `<p style="margin:0 0 14px;font:14px/1.6 ${SANS};color:${INK};${WRAP}">${escapeEmailHtml(s.saveContact.text)}</p>` +
      `<table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="${NAVY_FIXED}border-radius:12px;" bgcolor="${BRAND_NAVY}"><a href="${escapeEmailHtml(safeUrl(s.saveContact.url))}" style="display:inline-block;padding:13px 22px;font:700 15px/1.2 ${SANS};color:${BRAND_WHITE};-webkit-text-fill-color:${BRAND_WHITE};text-decoration:none;">${escapeEmailHtml(s.saveContact.label)}</a></td></tr></table>` +
      `</td></tr></table>`
    : "";
  const badges = s.showPaymentBadges
    ? `<p style="margin:0 0 16px;"><img src="${BRAND_PAYMENT_BADGES_URL}" alt="Visa, Mastercard, American Express, Apple Pay, Google Pay" width="240" style="display:block;width:240px;max-width:100%;height:auto;border:0;"></p>`
    : "";
  const unsubscribe = s.unsubscribeUrl
    ? ` · <a href="${escapeEmailHtml(safeUrl(s.unsubscribeUrl))}" style="color:#C9D4E2;">${escapeEmailHtml(s.unsubscribeLabel ?? "Unsubscribe")}</a>`
    : "";
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeEmailHtml(s.subject)}</title>
<style>:root{color-scheme:light;supported-color-schemes:light}body{margin:0;padding:0;background:${BRAND_NAVY}}
@media (max-width:520px){.card{border-radius:0!important}.pad{padding-left:20px!important;padding-right:20px!important}h1{font-size:24px!important}.lab{width:42%!important}}</style></head>
<body style="margin:0;${s.compactSans ? (s.lightSurround ? LIGHT_FIXED : NAVY_FIXED) : `background:${BRAND_NAVY};`}" bgcolor="${BRAND_NAVY}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeEmailHtml(s.preheader ?? "")}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="${s.compactSans ? (s.lightSurround ? LIGHT_FIXED : NAVY_FIXED) : `background:${BRAND_NAVY};`}" bgcolor="${BRAND_NAVY}"><tr><td align="center" style="${s.compactSans ? `${s.lightSurround ? LIGHT_FIXED : NAVY_FIXED}padding:16px 10px;` : "padding:24px 10px;"}" bgcolor="${BRAND_NAVY}">
<table role="presentation" class="card" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:${BRAND_WHITE};border-radius:18px;overflow:hidden;" bgcolor="${BRAND_WHITE}">
<tr><td align="center" style="${s.compactSans ? NAVY_FIXED : `background:${BRAND_NAVY};`}padding:0;line-height:0;font-size:0;" bgcolor="${BRAND_NAVY}">
<a href="${BRAND_WEBSITE_URL}/" style="text-decoration:none;display:block;"><img src="${BRAND_HEADER_IMAGE_URL}" alt="My Airport Taxi NI" width="600" style="display:block;width:100%;max-width:600px;height:auto;margin:0 auto;border:0;color:${BRAND_WHITE};font:700 16px ${SANS};"></a></td></tr>
<tr><td class="pad" style="padding:${s.compactSans ? "22px 28px 6px" : "30px 36px 8px"};">
${s.compactSans ? compactHeadHtml(s) : defaultHeadHtml(s)}
${status}${s.paragraphs.map(s.compactSans ? paraCompact : para).join("")}${journeys}${summary}${payment}${sections}${note}${button}${s.fareComparison ? fareComparisonHtml(s.fareComparison) : ""}${afterButton}${secondary}${saveContact}${badges}${s.compactSans ? compactClosingHtml(s.closingParagraphs ?? []) : (s.closingParagraphs ?? []).map(para).join("")}
${s.compactSans ? compactPanelFooterHtml(s) : ""}${s.compactSans ? "" : s.omitSignoff ? `<div style="height:${s.compactSans ? 6 : 18}px;line-height:${s.compactSans ? 6 : 18}px;font-size:0;">&nbsp;</div>` : `<p style="margin:8px 0 26px;font:15px/1.6 ${SANS};color:${INK};">Kind regards,<br><strong>My Airport Taxi NI</strong></p>`}
</td></tr>
${s.compactSans ? "" : `<tr><td align="center" style="background:${BRAND_NAVY};padding:24px 24px 26px;" bgcolor="${BRAND_NAVY}">
<div style="font:700 15px/1.4 ${SERIF};color:${BRAND_WHITE};-webkit-text-fill-color:${BRAND_WHITE};">My Airport Taxi NI</div>
<div style="font:13px/1.7 ${SANS};color:#C9D4E2;margin-top:6px;">
<a href="${BRAND_WEBSITE_URL}/" style="color:${BRAND_EMERALD};text-decoration:none;font-weight:700;">${BRAND_WEBSITE_LABEL}</a>${s.hideWhatsApp ? "" : `<br>
WhatsApp <a href="${WHATSAPP_HREF}" style="color:${BRAND_EMERALD};text-decoration:none;font-weight:700;">${BRAND_WHATSAPP_HANDLE}</a>`}</div>
<div style="font:11px/1.6 ${SANS};color:#8FA3BD;margin-top:10px;">${escapeEmailHtml(s.footnote ?? "Private airport and golf transfers across Northern Ireland and Ireland")}<br>
<a href="${BRAND_WEBSITE_URL}/terms/" style="color:#C9D4E2;">Terms</a> · <a href="${BRAND_WEBSITE_URL}/privacy/" style="color:#C9D4E2;">Privacy</a>${unsubscribe}</div>
</td></tr>`}</table></td></tr></table></body></html>`;

  const finalHtml = s.compactSans ? html.replace(/ bgcolor="[^"]*"/g, "").replace("body{margin:0;padding:0;background:#071C38}", "body{margin:0;padding:0}") : html;
  const lines: string[] = [s.headline, ...(s.subheadline ? [s.subheadline] : []), "", ...(s.status ? [s.status.text, ""] : []), ...s.paragraphs.flatMap((p) => [p, ""])];
  if (s.journeys) {
    lines.push(s.journeys.title);
    s.journeys.items.forEach((j, i) => lines.push(`Journey ${i + 1} · ${j.when}: ${j.from} → ${j.to}${j.detail ? ` (${j.detail})` : ""}`));
    lines.push("");
  }
  for (const block of [s.summary, s.payment]) {
    if (!block) continue;
    lines.push(block.title, ...block.rows.map(([k, v]) => `${k}: ${v}`), "");
  }
  for (const sec of s.sections ?? []) {
    lines.push(sec.title, ...sec.paragraphs);
    for (const img of sec.images ?? []) lines.push(`${img.title ?? img.alt} — shown in the HTML version of this email.`);
    lines.push("");
  }
  if (s.note) lines.push(s.note, "");
  if (s.button) lines.push(textLink(s.button.label, s.button.url), "");
  if (s.fareComparison) lines.push(...fareComparisonText(s.fareComparison));
  for (const sec of s.sectionsAfterButton ?? []) lines.push(sec.title, ...sec.paragraphs, "");
  if (s.secondaryLink) lines.push(textLink(s.secondaryLink.label, s.secondaryLink.url), "");
  if (s.saveContact) lines.push(s.saveContact.heading, s.saveContact.text, textLink(s.saveContact.label, s.saveContact.url), "");
  for (const p of s.closingParagraphs ?? []) lines.push(p, "");
  if (!s.omitSignoff) lines.push("Kind regards,");
  lines.push("My Airport Taxi NI", BRAND_WEBSITE_LABEL);
  if (!s.hideWhatsApp) lines.push(`WhatsApp ${BRAND_WHATSAPP_HANDLE}`);
  if (s.unsubscribeUrl) lines.push("", `${s.unsubscribeLabel ?? "Unsubscribe"}: ${safeUrl(s.unsubscribeUrl)}`);
  return { subject: s.subject, html: finalHtml, text: lines.join("\n") };
}
