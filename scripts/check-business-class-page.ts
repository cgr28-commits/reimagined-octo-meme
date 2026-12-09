/**
 * Business Class page (/business-class/) checks.
 * Run: npx tsx scripts/check-business-class-page.ts
 *
 * - Every journey purpose the form sends is a valid Business Class service type.
 * - A typical enquiry from the page passes the existing backend validation.
 * - Passenger ceiling (3), return ordering and consent are enforced server-side.
 * - Page copy makes no vehicle-make, fleet or 7-seater claims and invents no reviews.
 * - Every licensed photograph exists in all formats/sizes; placeholders say so.
 * - The page, nav link and sitemap entry stay off unless the build switch is on.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import {
  BUSINESS_CLASS_REQUEST_SERVICE_TYPES,
  validateBespokeQuoteRequest,
} from "../shared/bespoke-quote";
import * as content from "../src/lib/business-class-page-content";
import * as dublin from "../src/lib/business-class-dublin-content";

const root = join(__dirname, "..");
let passed = 0;
function ok(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const formSource = readFileSync(join(root, "src/components/business-class/ExecutiveQuoteForm.tsx"), "utf8");
const pageSource = readFileSync(join(root, "src/app/business-class/page.tsx"), "utf8");

console.log("=== Form → backend mapping ===");
ok("every purpose maps to an allowed Business Class service type", () => {
  const mapped = [...formSource.matchAll(/^\s+(airport|corporate|private|other): "([a-z_]+)",$/gm)].map((m) => m[2]);
  assert.equal(mapped.length, 4, "expected four purpose mappings");
  for (const t of mapped) assert.ok((BUSINESS_CLASS_REQUEST_SERVICE_TYPES as readonly string[]).includes(t), t);
});

const now = new Date("2026-11-16T10:00:00Z");
const base = {
  category: "business_class",
  serviceType: "other",
  customerName: "Alex Example",
  customerEmail: "alex@example.com",
  customerPhone: "07700 900123",
  pickupAddress: "The Merchant Hotel, Skipper Street, Belfast",
  destinationAddress: "Dublin Airport",
  date: "2026-12-02",
  time: "06:30",
  returnJourney: true,
  returnDate: "2026-12-05",
  returnTime: "18:15",
  passengers: 3,
  luggage: "2 large suitcases",
  flightNumber: "EI3327",
  specialRequirements: "Name board please",
  termsAccepted: true,
  privacyAcknowledged: true,
  termsVersion: "test",
};

ok("typical page enquiry (purpose Other, return) validates", () => {
  const r = validateBespokeQuoteRequest(base, now);
  assert.ok(r.ok, JSON.stringify(!r.ok && r.errors));
});
ok("each purpose validates", () => {
  for (const serviceType of ["executive_airport", "corporate", "bespoke_private", "other"]) {
    const r = validateBespokeQuoteRequest({ ...base, serviceType }, now);
    assert.ok(r.ok, serviceType);
  }
});
ok("4 passengers rejected (Business Class max 3)", () => {
  const r = validateBespokeQuoteRequest({ ...base, passengers: 4 }, now);
  assert.ok(!r.ok && r.errors.passengers);
});
ok("return before outward rejected", () => {
  const r = validateBespokeQuoteRequest({ ...base, returnDate: "2026-12-02", returnTime: "05:00" }, now);
  assert.ok(!r.ok && r.errors.returnTime);
});
ok("missing consent rejected", () => {
  const r = validateBespokeQuoteRequest({ ...base, termsAccepted: false, privacyAcknowledged: false }, now);
  assert.ok(!r.ok && r.errors.termsAccepted && r.errors.privacyAcknowledged);
});
ok("unknown purpose rejected", () => {
  const r = validateBespokeQuoteRequest({ ...base, serviceType: "limousine" }, now);
  assert.ok(!r.ok && r.errors.serviceType);
});

console.log("=== Copy rules ===");
const copy = JSON.stringify(content) + pageSource + formSource;
ok("no vehicle makes, fleet or 7-seater claims", () => {
  for (const banned of [/mercedes/i, /\bbmw\b/i, /lexus/i, /\bfleet\b/i, /7[- ]?seater/i, /people carrier/i, /chauffeur-qualified/i]) {
    assert.ok(!banned.test(copy), `found ${banned}`);
  }
});
ok("no reviews, ratings or prices on the page", () => {
  for (const banned of [/★/, /review/i, /£\s?\d/]) assert.ok(!banned.test(JSON.stringify(content) + pageSource), `found ${banned}`);
});
ok("required headings present", () => {
  // One H1, shown on two lines, with the tagline beneath it in smaller type (not inside the H1).
  assert.deepEqual(content.BC_HERO.headlineLines, ["Business Class & Executive Transfers", "Belfast & Dublin Airport"]);
  assert.equal(content.BC_HERO.tagline, "Beyond the Ordinary.");
  assert.equal(pageSource.match(/<h1\b/g)?.length ?? 0, 1);
  assert.ok(pageSource.indexOf("</h1>") < pageSource.indexOf("BC_HERO.tagline"), "tagline sits under the H1");
  assert.equal(content.BC_INTRO.headline, "A Higher Standard of Travel.");
  assert.equal(content.BC_SERVICES_SECTION.headline, "Premium Executive Travel Across Northern Ireland");
  assert.equal(content.BC_COVERAGE.headline, "Business Class Airport Transfers Belfast & Dublin");
  assert.equal(content.BC_WHY.headline, "Why Choose My Airport Taxi NI Business Class?");
  assert.equal(content.BC_ENQUIRY.headline, "Request Your Personalised Business Class Quote");
  assert.equal(content.BC_FAQS_HEADING, "Business Class Airport Transfer FAQs");
  assert.deepEqual(content.BC_COVERAGE.airports.map((a) => a.title), [
    "Belfast International Airport Executive Transfers",
    "Belfast City Airport Executive Transfers",
    "Executive Transfers to and from Dublin Airport",
  ]);
  assert.equal(content.BC_SERVICES[1].extra?.heading, "Executive Hotel and Conference Transfers");
});
ok("SEO title and description (owner brief, 9 Dec 2026)", () => {
  assert.equal(content.BUSINESS_CLASS_PAGE_SEO_TITLE, "Executive Transfers Belfast & Dublin Airport | My Airport Taxi NI");
  assert.equal(
    content.BUSINESS_CLASS_PAGE_SEO_DESCRIPTION,
    "Premium Business Class airport transfers across Belfast and Northern Ireland, and to and from Dublin Airport. Request your personalised executive travel quote.",
  );
  assert.ok(content.BUSINESS_CLASS_PAGE_SEO_DESCRIPTION.length <= 165);
  assert.match(content.BC_HERO.copy, /^Experience a higher standard of travel with premium executive airport transfers, corporate transport and private journeys throughout Belfast, Northern Ireland and to and from Dublin Airport\.$/);
});
ok("page title and description differ from the Business Class Dublin Airport page", () => {
  const dub = dublin;
  assert.notEqual(content.BUSINESS_CLASS_PAGE_SEO_TITLE, dub.BUSINESS_CLASS_DUBLIN_SEO_TITLE);
  assert.notEqual(content.BUSINESS_CLASS_PAGE_SEO_DESCRIPTION, dub.BUSINESS_CLASS_DUBLIN_SEO_DESCRIPTION);
  assert.notEqual(content.BC_HERO.headlineLines.join(" "), dub.BUSINESS_CLASS_DUBLIN_H1);
});
ok("FAQs: the twelve requested questions, with live location optional and not guaranteed", () => {
  assert.equal(content.BC_PAGE_FAQS.length, 12);
  const live = content.BC_PAGE_FAQS.find((f) => /live location/i.test(f.question));
  assert.ok(live && /optional/i.test(live.answer) && /not guaranteed/i.test(live.answer));
  const all = JSON.stringify(content.BC_PAGE_FAQS);
  assert.match(all, /up to three passengers/);
  assert.match(all, /Meet & Greet with a name board/);
  assert.doesNotMatch(all, /£|chauffeur|24\/7/i);
});
ok("contextual links point at existing pages", () => {
  for (const href of [
    "/airports/belfast-international/", "/airports/belfast-city/", "/transfers/business-class-dublin-airport/",
    "/airports/dublin/", "/transfers/belfast-to-dublin-airport/", "/transfers/dublin-airport-to-belfast/", "/long-distance-transfers/",
    "/golf-transfers-northern-ireland/", "/private-tours/",
  ]) {
    assert.ok(pageSource.includes(href) || JSON.stringify(content.BC_COVERAGE).includes(href), href);
    const sitemapXml = readFileSync(join(root, "public/sitemap.xml"), "utf8");
    assert.ok(sitemapXml.includes(`https://www.myairporttaxini.co.uk${href}</loc>`), `${href} missing from sitemap`);
  }
});

console.log("=== Photography ===");
ok("licensed photographs exist in AVIF, WebP and JPEG at every width", () => {
  for (const photo of Object.values(content.BC_PHOTOS)) {
    if (photo.kind !== "licensed") continue;
    for (const w of photo.widths) {
      for (const ext of ["avif", "webp", "jpg"]) {
        const f = join(root, "public", photo.dir ?? "/images/business-class", `${photo.baseName}-${w}.${ext}`);
        assert.ok(existsSync(f), f);
      }
    }
    assert.ok(photo.source && photo.alt.length > 20);
    if (/Representative image/.test(photo.alt) === false) assert.ok(!/saloon|car|vehicle/i.test(photo.alt), "vehicle photos must be marked representative");
  }
});
ok("placeholders are labelled as placeholders, never as licensed", () => {
  const src = readFileSync(join(root, "src/components/business-class/BcPicture.tsx"), "utf8");
  assert.ok(src.includes("Photograph to follow"));
  for (const photo of Object.values(content.BC_PHOTOS)) {
    if (photo.kind === "placeholder") assert.ok(photo.brief.length > 40);
  }
});

console.log("=== Launch switch ===");
ok("page, nav link and sitemap follow BUSINESS_CLASS_PAGE_PUBLIC_ENABLED", () => {
  assert.ok(pageSource.includes("if (!BUSINESS_CLASS_PAGE_PUBLIC_ENABLED) notFound();"));
  const nav = readFileSync(join(root, "src/lib/public-nav.ts"), "utf8");
  assert.ok(nav.includes("BUSINESS_CLASS_PAGE_PUBLIC_ENABLED"));
  const sitemap = readFileSync(join(root, "scripts/generate-sitemap.mjs"), "utf8");
  assert.ok(sitemap.includes('{ path: "/business-class/", source: "src/app/business-class/page.tsx" }'));
  // The Worker imports src/lib/data.ts: it must never read process.env.
  const data = readFileSync(join(root, "src/lib/data.ts"), "utf8");
  assert.ok(!/process\.env/.test(data), "src/lib/data.ts must not use process.env (breaks the Worker)");
});
ok("form falls back to a ready-written email while online enquiries are off", () => {
  assert.ok(formSource.includes("if (!onlineAvailable)") && formSource.includes("mailto:${SITE.email}"));
});

console.log(`\nAll ${passed} Business Class page checks passed.`);
