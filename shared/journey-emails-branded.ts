/**
 * Email migration stage 4 (owner order, 8 Dec 2026): journey reminders and operational
 * notifications in the central branded template (Email Centre).
 *
 *  - journey_reminder    "Journey reminder — MAT-…" (about 4 hours before pickup)
 *  - driver_details      "Your driver details — …"
 *  - driver_on_the_way   "Your driver is on the way — …"
 *  - driver_arrived      "Your driver has arrived — …" / the airport pick-up heading
 *
 * Each is built from the EXISTING email's own content (its subject and plain text), so every
 * detail, the booking reference, the cash-to-pay line and the WhatsApp help link are exactly the
 * existing email's. The approved template supplies the header and footer (website and WhatsApp
 * @belfasttaxi). The driver's own mobile number stays in "Your driver details": the customer needs
 * it on the day. The business's numbers are never added.
 *
 * Used only once a type is in EMAIL_CENTRE_LIVE_TYPES; until then the existing senders run
 * exactly as before.
 */
import { renderBrandedEmail, BRAND_WHATSAPP_HANDLE, BRAND_WHATSAPP_URL, type RenderedBrandedEmail } from "./branded-email-template";

export const JOURNEY_REMINDER_EMAIL_TYPE = "journey_reminder";
export const DRIVER_DETAILS_EMAIL_TYPE = "driver_details";
export const DRIVER_ON_THE_WAY_EMAIL_TYPE = "driver_on_the_way";
export const DRIVER_ARRIVED_EMAIL_TYPE = "driver_arrived";

type Existing = { subject: string; text: string };

const kv = (line: string): [string, string] | null => {
  const m = /^([^:]{2,40}): (.+)$/.exec(line.trim());
  return m ? [m[1], m[2]] : null;
};
const firstNameFrom = (greeting: string) => /^Hi ([^,]+),$/.exec(greeting.trim())?.[1] ?? "";
const safeWhatsApp = (url: string) => (/^https:\/\/(wa\.me|api\.whatsapp\.com)\//.test(url) ? url.replace(/'/g, "%27") : BRAND_WHATSAPP_URL.replace(/'/g, "%27"));

/** "Journey reminder — MAT-…": greeting, intro, the journey rows, cash line, WhatsApp help. */
export function buildJourneyReminderBrandedEmail(existing: Existing): RenderedBrandedEmail {
  const lines = existing.text.split("\n").map((l) => l.trim());
  const greeting = lines[0] ?? "";
  const intro = lines.find((l, i) => i > 0 && l.startsWith("This is a reminder")) ?? "";
  const headAt = lines.findIndex((l) => /^(JOURNEY|RETURN JOURNEY)$/.test(l));
  const rows: Array<[string, string]> = [];
  let i = headAt + 1;
  for (; headAt >= 0 && i < lines.length && lines[i]; i++) {
    const pair = kv(lines[i]);
    if (pair) rows.push(pair);
  }
  const cashLine = lines.find((l) => /^Please have .+ in cash ready for your driver\./.test(l)) ?? "";
  const whatsApp = lines.find((l) => /^https:\/\//.test(l)) ?? BRAND_WHATSAPP_URL;
  const isReturn = lines[headAt] === "RETURN JOURNEY";
  const get = (k: string) => rows.find(([key]) => key === k)?.[1] ?? "";
  const first = firstNameFrom(greeting);
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: intro,
    eyebrow: isReturn ? "Return journey reminder" : "Journey reminder",
    headline: first ? `Hi ${first}` : `Your ${isReturn ? "return " : ""}journey reminder`,
    status: { text: "Booking confirmed · see you soon", tone: "ok" },
    paragraphs: [intro],
    journeys: {
      title: isReturn ? "Your return journey" : "Your journey",
      items: [{ when: `${get("Date")} at ${get("Pickup time")}`, from: get("Pickup"), to: get("Drop-off") }],
    },
    summary: { title: "Your booking", rows: rows.filter(([k]) => !["Pickup", "Drop-off", "Date", "Pickup time"].includes(k)) },
    ...(cashLine ? { note: cashLine } : {}),
    button: { label: "Message us on WhatsApp", url: safeWhatsApp(whatsApp) },
    closingParagraphs: ["If you need help, use the WhatsApp button above, or reply to this email."],
  });
}

/** "Your driver details": driver, driver mobile, vehicle, partial registration, route, Meet & Greet. */
export function buildDriverDetailsBrandedEmail(existing: Existing): RenderedBrandedEmail {
  const lines = existing.text.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = firstNameFrom(lines[0] ?? "");
  const lead = lines[1] ?? "Here are your driver details:";
  const driverRows: Array<[string, string]> = [];
  let pickup = "";
  let dropoff = "";
  let meetGreet = "";
  for (const line of lines.slice(2)) {
    const pair = kv(line);
    if (!pair) continue;
    if (pair[0] === "Pickup") pickup = pair[1];
    else if (pair[0] === "Drop-off") dropoff = pair[1];
    else if (pair[0] === "Meet & Greet") meetGreet = pair[1];
    else driverRows.push(pair);
  }
  const when = /for (.+):$/.exec(lead)?.[1] ?? "";
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: lead,
    eyebrow: "Your driver details",
    headline: first ? `Hi ${first}` : "Your driver details",
    status: { text: "Driver assigned", tone: "ok" },
    paragraphs: [lead],
    summary: { title: "Your driver", rows: driverRows },
    journeys: { title: "Your journey", items: [{ when: when || "Your transfer", from: pickup, to: dropoff }] },
    ...(meetGreet ? { note: `Meet & Greet: ${meetGreet}` } : {}),
    secondaryLink: { label: `WhatsApp ${BRAND_WHATSAPP_HANDLE}`, url: BRAND_WHATSAPP_URL.replace(/'/g, "%27") },
    closingParagraphs: ["If you need to change anything, reply to this email or WhatsApp us."],
  });
}

/** The plain-text sign-off block: the business name, then only the website address. */
function isCompanySignOff(block: string): boolean {
  const [first, ...rest] = block.split("\n").map((line) => line.trim()).filter(Boolean);
  return /^My Airport Taxi NI$/i.test(first ?? "") && rest.length > 0 && rest.every((line) => /^https?:\/\/(www\.)?myairporttaxini\.co\.uk\/?$/i.test(line));
}

/** "Your driver is on the way" / "Your driver has arrived": the company-voice message, unchanged. */
export function buildDriverStatusBrandedEmail(existing: Existing, kind: "on_the_way" | "arrived"): RenderedBrandedEmail {
  const blocks = existing.text.split("\n\n").map((block) => block.trim()).filter(Boolean);
  // On the way: the text is heading, booking time, message paragraphs, then the contact footer.
  const onTheWay = kind === "on_the_way" && blocks.length > 2;
  const body = onTheWay ? blocks[1] ?? "" : blocks[0] ?? "";
  const heading = onTheWay
    ? blocks[0]
    : existing.subject.replace(/\s+—\s+My Airport Taxi NI$/, "").replace(/^[^A-Za-z]+/, "");
  // The existing email ends with a "My Airport Taxi NI / website" sign-off block. The branded
  // footer already shows the name, website and WhatsApp, so it is left out of the body (owner,
  // 12 Dec 2026) — otherwise it appeared mid-email above the WhatsApp link.
  const paragraphs = onTheWay
    ? blocks.slice(1).filter((block) => !/^Questions\?/.test(block) && !isCompanySignOff(block))
    : [body];
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: body.slice(0, 140),
    eyebrow: kind === "on_the_way" ? "On the way" : "Driver arrived",
    headline: heading,
    paragraphs,
    secondaryLink: { label: `WhatsApp ${BRAND_WHATSAPP_HANDLE}`, url: BRAND_WHATSAPP_URL.replace(/'/g, "%27") },
    closingParagraphs: ["Questions? Reply to this email or chat with us on WhatsApp."],
  });
}
