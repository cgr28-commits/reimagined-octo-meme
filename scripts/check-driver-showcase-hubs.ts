/**
 * Regression guard: the homepage "Book. Stay informed. Relax." driver updates showcase
 * (src/components/DriverUpdatesShowcase.tsx) is reused once on every public page that has the
 * instant quote tool, directly under the quote tool, and never on checkout, payment, confirmation,
 * admin or legal pages (owner, 18 Dec 2026: hub pages; 23 Dec 2026: every quote tool page, so the
 * route, long-distance, 7-seater and group landing pages too, and nothing between the quote tool
 * and the showcase: a page's photo band comes after it).
 *
 * Fails when:
 * - a quote tool page stops rendering <DriverUpdatesShowcase />, renders it more than once, puts it
 *   above the quote hero (HeroSlideshow), or puts a photo band (LandingHeroMedia) between the two;
 * - a new page or template uses the quote hero without being listed here (so it cannot go live
 *   without the showcase), or a page held back for an owner decision starts showing it;
 * - the showcase is imported by a page on the excluded list;
 * - a second copy of the showcase is made (the heading or the review quote appears outside the
 *   shared component), or the showcase starts promising automatic GPS tracking.
 *
 * Run: npx tsx scripts/check-driver-showcase-hubs.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import assert from "node:assert/strict";

const root = join(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const TAG = "<DriverUpdatesShowcase />";
const COMPONENT = "src/components/DriverUpdatesShowcase.tsx";

/**
 * Homepage plus every public template that renders the quote hero: the hubs (town, airport,
 * long-distance, events, service hubs) and the landing pages under /transfers/ (airport routes,
 * Belfast and Dublin city, Cork, Derry, 7-seater and group pages).
 */
const PAGES_WITH_SHOWCASE = [
  "src/app/page.tsx",
  "src/app/locations/[slug]/page.tsx",
  "src/app/locations/page.tsx",
  "src/app/airports/[slug]/page.tsx",
  "src/app/airports/page.tsx",
  "src/app/long-distance-transfers/page.tsx",
  "src/app/events/page.tsx",
  "src/app/airport-transfers-northern-ireland/page.tsx",
  "src/app/belfast-cruise-terminal-transfers/page.tsx",
  "src/app/belfast-grand-central-station-taxi/page.tsx",
  "src/app/transfers/[slug]/page.tsx",
  "src/components/CorkTransferLanding.tsx",
  "src/components/DerryTransferLanding.tsx",
  "src/components/DublinCityTransferLanding.tsx",
  "src/components/VitoGroupLanding.tsx",
];

/**
 * Quote tool pages held back for an owner decision. Business Class Dublin Airport: the showcase's
 * example "driver assigned" email names a standard car, and the owner's rule for that page is no
 * make or model (9 Dec 2026). Do not add the showcase there until he says so.
 */
const QUOTE_PAGES_WITHOUT_SHOWCASE = ["src/app/transfers/business-class-dublin-airport/page.tsx"];

/** The quote hero component itself. Every other file that renders it must be listed above, held back or excluded below. */
const QUOTE_HERO_COMPONENT = "src/components/HeroSlideshow.tsx";

/** Booking steps, payment, confirmation, admin and legal pages: never show the showcase. */
const EXCLUDED_DIRS = [
  "src/app/book",
  "src/app/book-quote",
  "src/app/booking-confirmed",
  "src/app/balance-paid",
  "src/app/pay",
  "src/app/quote",
  "src/app/quotation",
  "src/app/quick-quote",
  "src/app/personal-quote",
  "src/app/manage-booking",
  "src/app/my-bookings",
  "src/app/cancellation",
  "src/app/owner",
  "src/app/admin",
  "src/app/driver",
  "src/app/driver-portal",
  "src/app/driver-accept",
  "src/app/terms",
  "src/app/privacy",
  "src/app/photo-credits",
  "src/app/contact",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(tsx?|jsx?)$/.test(name)) out.push(path);
  }
  return out;
}

for (const page of PAGES_WITH_SHOWCASE) {
  const source = read(page);
  const count = source.split(TAG).length - 1;
  assert.equal(count, 1, `${page}: showcase rendered ${count} times (expected exactly once)`);
  assert.match(source, /import DriverUpdatesShowcase from "@\/components\/DriverUpdatesShowcase";/, `${page}: imports the shared component`);
  // Below every quote hero in the file (the Belfast and Dublin city template renders one of two).
  const hero = source.lastIndexOf("<HeroSlideshow");
  const showcase = source.indexOf(TAG);
  assert.ok(hero >= 0 && hero < showcase, `${page}: showcase sits below the quote hero`);
  // Directly under the quote tool: the page's photo band (if it has one) comes after the showcase.
  assert.ok(!source.slice(hero, showcase).includes("<LandingHeroMedia"), `${page}: a photo band sits between the quote tool and the showcase`);
  console.log(`OK  ${page}`);
}

// Every quote tool page has it: no file may render the quote hero without being listed above,
// apart from the booking steps on the excluded list.
const excluded = (rel: string) => EXCLUDED_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
const heroUsers = walk(join(root, "src"))
  .map((file) => relative(root, file).split("\\").join("/"))
  .filter((rel) => rel !== QUOTE_HERO_COMPONENT && /<HeroSlideshow\b/.test(read(rel)));
for (const rel of heroUsers) {
  assert.ok(
    PAGES_WITH_SHOWCASE.includes(rel) || QUOTE_PAGES_WITHOUT_SHOWCASE.includes(rel) || excluded(rel),
    `${rel}: renders the quote hero but is not listed in PAGES_WITH_SHOWCASE. Add <DriverUpdatesShowcase /> below its quote hero and list it here.`,
  );
}
for (const page of QUOTE_PAGES_WITHOUT_SHOWCASE) {
  assert.ok(heroUsers.includes(page), `${page}: held back as a quote tool page but no longer renders the quote hero`);
  assert.ok(!read(page).includes("DriverUpdatesShowcase"), `${page}: held back for an owner decision, so the showcase must not appear here yet`);
}
for (const page of PAGES_WITH_SHOWCASE) {
  assert.ok(heroUsers.includes(page), `${page}: listed as a quote tool page but no longer renders the quote hero`);
}
console.log(`OK  every quote hero page is covered (${PAGES_WITH_SHOWCASE.length} templates with the showcase, ${QUOTE_PAGES_WITHOUT_SHOWCASE.length} held back for an owner decision)`);

for (const dir of EXCLUDED_DIRS) {
  for (const file of walk(join(root, dir))) {
    assert.ok(!readFileSync(file, "utf8").includes("DriverUpdatesShowcase"), `${relative(root, file)}: showcase must not appear here`);
  }
}
console.log(`OK  not on ${EXCLUDED_DIRS.length} excluded page groups (checkout, payment, confirmation, admin, legal)`);

// One shared component: its wording lives only in the component file.
const component = read(COMPONENT);
for (const file of walk(join(root, "src"))) {
  const rel = relative(root, file);
  if (rel === COMPONENT) continue;
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes("shared his parked live position"), `${rel}: review quote copied outside the shared component`);
  assert.ok(!/Book\.\s*<span[^>]*>Stay informed\./.test(text), `${rel}: showcase heading copied outside the shared component`);
}
console.log("OK  single shared component (no copies)");

// Live location stays optional; no automatic GPS tracking promise.
assert.match(component, /Optional WhatsApp live location/);
assert.match(component, /if they share it/);
assert.ok(!/\bGPS\b|automatic(ally)? track/i.test(component.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), "showcase copy must not promise GPS or automatic tracking");
assert.equal((component.match(/<h1\b/g) ?? []).length, 0, "showcase adds no H1");
console.log("OK  live location optional; no GPS promise; no H1");
