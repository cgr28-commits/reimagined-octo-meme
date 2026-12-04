/**
 * Public chrome must not show a prominent landline Call CTA.
 * Mobile menu keeps Get a Quote, WhatsApp @belfasttaxi, Contact, Manage Your Booking.
 * Run: npx tsx scripts/check-public-nav-no-landline.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

const header = read("src/components/Header.tsx");
const footer = read("src/components/FooterContact.tsx");
const contact = read("src/app/contact/ContactCardClient.tsx");
const contactPage = read("src/app/contact/page.tsx");
const quoteHelp = read("src/components/QuoteHelpContact.tsx");
const holding = read("src/components/HoldingPage.tsx");
const track = read("src/app/track/page.tsx");
const data = read("src/lib/data.ts");
const terms = read("src/app/terms/page.tsx");
const emails = read("shared/booking-notifications.ts");

console.log("=== Public navigation has no landline Call CTA ===");

const navStart = header.indexOf('aria-label="Mobile navigation"');
assert.ok(navStart > 0, "mobile navigation landmark");
const navEnd = header.indexOf("</nav>", navStart);
assert.ok(navEnd > navStart, "mobile navigation closes");
const mobileNav = header.slice(navStart, navEnd);

for (const required of [
  "Get a Quote",
  "WhatsApp @{SITE.whatsappUsername}",
  "Manage Your Booking",
  'href="/contact/"',
]) {
  assert.ok(mobileNav.includes(required), `mobile menu must contain ${required}`);
}
assert.match(mobileNav, /href="\/contact\/"[\s\S]*?\n\s*Contact\n/);
assert.match(data, /whatsappUsername:\s*"belfasttaxi"/);

assert.doesNotMatch(mobileNav, /tel:/);
assert.doesNotMatch(mobileNav, /Call \{SITE\.landlineDisplay\}/);
assert.doesNotMatch(mobileNav, /07549 815538/);
assert.doesNotMatch(mobileNav, /07549 815538/);
assert.doesNotMatch(header, /href=\{`tel:\$\{SITE\.landline\}`\}/);
assert.doesNotMatch(header, /Call \{SITE\.landlineDisplay\}/);
// Owner decision 17 Nov 2026 (live with #1009): the phone number appears only on the Contact page
// ("Business Line"), not in the header on any device. (Supersedes the 8 Nov header Call button.)
assert.doesNotMatch(header, /CallUsButton|data-header-call|data-mobile-header-call|tel:/);
assert.doesNotMatch(header, /officeLandlineDisplay/);
const contactCard = read("src/app/contact/ContactCardClient.tsx");
assert.match(contactCard, /Business Line/);
assert.match(contactCard, /SITE\.officeLandlineDisplay/);
assert.match(data, /officeLandline:\s*"\+442896022952"/);

const desktopCtasStart = header.indexOf("Desktop/laptop CTAs");
assert.ok(desktopCtasStart > 0);
const desktopCtas = header.slice(desktopCtasStart, header.indexOf("Mobile only", desktopCtasStart));
assert.match(desktopCtas, /Get a Quote/);
// Manage Your Booking moved from the header bar to a footer button (1e5daa99, 8 Nov 2026).
assert.match(read("src/components/Footer.tsx"), /data-footer-manage-booking[\s\S]*Manage Your Booking/);
assert.doesNotMatch(desktopCtas, /tel:/);
console.log("OK  mobile + desktop nav keep Quote / WhatsApp / Contact / Manage Booking; no Call CTA");

// Owner request (Nov 2026): 07549 is WhatsApp only; the only number to call is 028 9602 2952.
// Final owner decision (17 Nov 2026): the footer shows email, WhatsApp @belfasttaxi and a Contact
// link; no phone number at all (the Business Line is on the Contact page only).
assert.doesNotMatch(footer, /tel:/);
assert.doesNotMatch(footer, /SITE\.landlineDisplay|officeLandlineDisplay/);
assert.match(footer, /data-footer-contact-link/);
assert.doesNotMatch(footer, /Call or WhatsApp/);
assert.doesNotMatch(footer, /Call us|Call \{SITE\.landlineDisplay\}/);
assert.match(footer, /WhatsApp @\{SITE\.whatsappUsername\}/);
assert.match(footer, /SITE\.email/);
console.log("OK  footer has email, WhatsApp, and a quiet business line");

assert.doesNotMatch(contact, /tel:\$\{SITE\.landline\}/);
// Owner decision later on 17 Nov 2026 (supersedes "no number on Contact"): the Contact page is the
// one place showing "Business Line — 028 9602 2952" as click-to-call.
assert.match(contact, /tel:\$\{SITE\.officeLandline\}/);
assert.match(contact, /Business Line/);
assert.match(contact, /SITE\.landlineDisplay/);
assert.match(contact, /WhatsApp only/);
assert.doesNotMatch(contact, /Call or WhatsApp/);
assert.match(contact, /Get a quote/);
assert.match(contact, /whatsAppChatUrl\(\)/);
assert.match(contact, /@\{SITE\.whatsappUsername\}/);
assert.doesNotMatch(contactPage, /Call \$\{SITE\.landlineDisplay\}/);
console.log("OK  Contact page keeps quote + WhatsApp, with no landline number");

assert.doesNotMatch(quoteHelp, /tel:/);
assert.doesNotMatch(quoteHelp, /landlineDisplay|07549 815538/);
assert.match(quoteHelp, /WhatsApp us/);
assert.doesNotMatch(holding, /tel:/);
assert.doesNotMatch(holding, /Call \{SITE\.landlineDisplay\}/);
assert.match(holding, /WhatsApp @\{SITE\.whatsappUsername\}/);
assert.doesNotMatch(track, /Or call \{SITE\.landlineDisplay\}/);
console.log("OK  quote help, holding page, and track page have no landline CTA");

assert.match(data, /landline:\s*"\+447549815538"/);
assert.match(data, /landlineDisplay:\s*"07549 815538"/);
assert.match(terms, /BUSINESS_LEGAL\.phoneDisplay/);
assert.match(emails, /BUSINESS_PHONE_DISPLAY/);
console.log("OK  landline remains in site data, legal, and booking emails");

console.log("\nAll public-nav no-landline checks passed.");
