/**
 * The "Save our details" contact card, built from the TAP contact card (shared/contact-vcard.ts),
 * the single source of truth. Kept apart from shared/save-our-details.ts because the vCard embeds
 * the logo, which the dashboard must not download.
 */
import { CONTACT_VCARD } from "./contact-vcard";
import type { BusinessContactFacts } from "./save-our-details";

/** Reads the business details out of the TAP vCard (unfolded), so nothing is typed twice. */
export function businessContactFacts(vcard: string = CONTACT_VCARD): BusinessContactFacts {
  const lines = vcard.replace(/\r\n[ \t]/g, "").split(/\r?\n/);
  const value = (test: (key: string) => boolean): string => {
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      if (test(line.slice(0, colon).toUpperCase())) return line.slice(colon + 1).trim();
    }
    return "";
  };
  return {
    name: value((k) => k === "FN"),
    title: value((k) => k === "TITLE"),
    businessLine: value((k) => k.startsWith("TEL") && /WORK|VOICE/.test(k) && !/CELL|MSG/.test(k)),
    whatsApp: value((k) => k.startsWith("TEL") && /CELL|MSG/.test(k)),
    email: value((k) => k.startsWith("EMAIL")),
    website: value((k) => k === "URL" || k.startsWith("URL;")),
  };
}

/** The WhatsApp "contacts" message (native contact card with Message and Save contact buttons). */
export function buildSaveOurDetailsContactsMessage(facts: BusinessContactFacts = businessContactFacts()): Record<string, unknown> {
  const phones: Record<string, string>[] = [];
  if (facts.businessLine) phones.push({ phone: facts.businessLine, type: "WORK" });
  if (facts.whatsApp) phones.push({ phone: facts.whatsApp, type: "CELL", wa_id: facts.whatsApp.replace(/\D/g, "") });
  return {
    type: "contacts",
    contacts: [
      {
        name: { formatted_name: facts.name, first_name: facts.name },
        org: { company: facts.name, ...(facts.title ? { title: facts.title } : {}) },
        phones,
        ...(facts.email ? { emails: [{ email: facts.email, type: "WORK" }] } : {}),
        ...(facts.website ? { urls: [{ url: facts.website, type: "WORK" }] } : {}),
      },
    ],
  };
}

