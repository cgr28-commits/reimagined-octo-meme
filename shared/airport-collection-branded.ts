/**
 * Email migration stage 4b (owner approval, 8 Dec 2026): "Important information about your
 * airport collection" in the central branded template (Email Centre type "airport_collection").
 *
 * Built from the EXISTING email's own content (evaluateAirportPickupReminder): the same subject,
 * collection details, the directions for the customer's booked collection option (Express,
 * Free Long Stay, Meet & Greet, Dublin Arrivals), the "when you are ready" instructions, the
 * prefilled WhatsApp message and the same airport map images (only where the existing email has
 * them). The business landline line ("Or call our Business Line") is removed and replaced by the
 * clickable WhatsApp @belfasttaxi link (owner, 8 Dec 2026). Company voice throughout, whoever drives.
 *
 * Used only once "airport_collection" is in EMAIL_CENTRE_LIVE_TYPES; until then the existing
 * sender runs exactly as before.
 */
import { renderBrandedEmail, BRAND_WHATSAPP_HANDLE, BRAND_WHATSAPP_URL, type RenderedBrandedEmail } from "./branded-email-template";
import { normalizeCustomerBookingReference } from "./customer-booking-reference";

export const AIRPORT_COLLECTION_EMAIL_TYPE = "airport_collection";

type Existing = { subject: string; message: string; html: string; whatsAppHref: string };

const SECTION_HEADINGS = new Set(["YOUR COLLECTION", "WHERE TO GO", "WHEN YOU ARE READY", "IF YOU CAN'T SEE YOUR DRIVER"]);
const sentenceCase = (heading: string) => heading.charAt(0) + heading.slice(1).toLowerCase().replace(/\bcan't\b/, "can't");

/** The airport maps in the existing email: title, caption, image and alt text, exactly as they are. */
export function existingAirportMaps(html: string): Array<{ src: string; alt: string; title: string; caption: string }> {
  const decode = (v: string) => v.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  return [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>\s*<p[^>]*>([^<]+)<\/p>\s*<img src="([^"]+)" alt="([^"]*)"/g)].map((m) => ({
    title: decode(m[1]),
    caption: decode(m[2]),
    src: decode(m[3]),
    alt: decode(m[4]),
  }));
}

export function buildAirportCollectionBrandedEmail(existing: Existing, customerReference?: string | null): RenderedBrandedEmail {
  const blocks = existing.message.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const greeting = blocks[0] ?? "";
  const first = /^Hi ([^,]+),$/.exec(greeting)?.[1] ?? "";
  const intro: string[] = [];
  const sections: Array<{ title: string; paragraphs: string[] }> = [];
  const rows: Array<[string, string]> = [];
  let contactIntro = "";
  const closing: string[] = [];
  let seenSection = false;
  for (const block of blocks.slice(1)) {
    const lines = block.split("\n");
    const heading = lines[0];
    if (heading === "YOUR COLLECTION") {
      seenSection = true;
      for (const line of lines.slice(1)) {
        const at = line.indexOf(": ");
        if (at > 0) rows.push([line.slice(0, at), line.slice(at + 2)]);
      }
      continue;
    }
    if (SECTION_HEADINGS.has(heading)) {
      seenSection = true;
      sections.push({ title: sentenceCase(heading), paragraphs: [lines.slice(1).join(" ")] });
      continue;
    }
    if (heading === "MESSAGE US ON WHATSAPP") continue; // the button
    // The landline line is removed (owner, 8 Dec 2026): WhatsApp @belfasttaxi instead.
    if (/^Or call our Business Line:/.test(heading)) continue;
    if (heading === "My Airport Taxi NI") continue; // the template signs off
    if (!seenSection) intro.push(block);
    else if (/please contact us:$/.test(block)) contactIntro = block;
    else closing.push(block);
  }
  const ref = normalizeCustomerBookingReference(customerReference ?? "");
  const maps = existingAirportMaps(existing.html);
  const where = sections.find((s) => s.title === "Where to go");
  const whatsapp = /^https:\/\/(wa\.me|api\.whatsapp\.com)\//.test(existing.whatsAppHref) ? existing.whatsAppHref.replace(/'/g, "%27") : BRAND_WHATSAPP_URL.replace(/'/g, "%27");
  return renderBrandedEmail({
    subject: existing.subject,
    preheader: intro[0] ?? "",
    eyebrow: "Your airport collection",
    headline: first ? `Hi ${first}` : "Your airport collection",
    status: { text: ref ? `Booking ${ref} · collection today` : "Collection today", tone: "ok" },
    paragraphs: intro,
    summary: { title: "Your collection", rows: [...(ref ? ([["Booking reference", ref]] as Array<[string, string]>) : []), ...rows] },
    sections: sections.map((s) => (s === where && maps.length ? { ...s, images: maps } : s)),
    ...(contactIntro ? { note: contactIntro.replace(/:$/, ".") } : {}),
    button: { label: "Message us on WhatsApp", url: whatsapp },
    secondaryLink: { label: `WhatsApp ${BRAND_WHATSAPP_HANDLE}`, url: BRAND_WHATSAPP_URL.replace(/'/g, "%27") },
    closingParagraphs: closing,
  });
}
