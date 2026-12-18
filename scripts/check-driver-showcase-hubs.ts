/**
 * Regression guard: the homepage "Book. Stay informed. Relax." driver updates showcase
 * (src/components/DriverUpdatesShowcase.tsx) is reused once on every public hub page, directly
 * below the quote area, and never on checkout, payment, confirmation, admin or legal pages
 * (owner, 18 Dec 2026).
 *
 * Fails when:
 * - a hub template stops rendering <DriverUpdatesShowcase />, renders it more than once, or puts it
 *   above the quote hero (HeroSlideshow) instead of below it;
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

/** Homepage plus every public hub template (town, airport, long-distance, events, service hubs). */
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
];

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
  const hero = source.indexOf("<HeroSlideshow");
  assert.ok(hero >= 0 && hero < source.indexOf(TAG), `${page}: showcase sits below the quote hero`);
  console.log(`OK  ${page}`);
}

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
