/**
 * Regression guard: every public page with a quote calculator uses the shared two-column desktop
 * layout (owner, 1 Dec 2026 — see "Desktop quote layout" in AGENTS.md).
 *
 * How the layout is applied:
 * - HeroSlideshow marks its section with data-desktop-split; desktop-home-twocolumn.css lays out
 *   that section in two columns at 1200px+. Every page built on HeroSlideshow inherits it.
 * - A page that builds its own hero marks its wrapper with data-desktop-split-page="<name>" and has
 *   matching 1200px+ rules (EMERGE Belfast in desktop-home-twocolumn.css, Business Class in
 *   business-class.css).
 *
 * This check fails when:
 * - a component renders the quote calculator (<QuoteCard>) or the executive enquiry form
 *   (<ExecutiveQuoteForm>) outside HeroSlideshow without a data-desktop-split-page marker, unless
 *   it is on the short list of non-landing booking steps below;
 * - HeroSlideshow loses its data-desktop-split marker, or the shared stylesheet is no longer loaded
 *   or no longer styles the marker at 1200px+;
 * - an unused legacy wrapper (LocationQuoteSection) is put back on a page.
 *
 * Run: npx tsx scripts/check-desktop-quote-layout.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(__dirname, "..");
const src = join(root, "src");
const failures: string[] = [];
const fail = (message: string) => failures.push(message);

/** Booking steps and owner tools, not landing pages. They are noindex and keep their own layout (owner, 1 Dec 2026). */
const EXEMPT = new Map<string, string>([
  ["src/app/book/ReturnOfferBookClient.tsx", "return-offer booking step (/book/, noindex)"],
]);

/** Components that define a calculator, not pages that place one. */
const DEFINITIONS = new Set(["src/components/QuoteCard.tsx", "src/components/business-class/ExecutiveQuoteForm.tsx"]);

/** Legacy wrapper with the old desktop layout: allowed to exist only while no page uses it. */
const LEGACY_WRAPPERS = ["LocationQuoteSection"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "archive" || name === "node_modules") continue;
      walk(path, out);
    } else if (/\.(tsx|ts)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

const files = walk(src);
const rel = (path: string) => relative(root, path).split("\\").join("/");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// 1. Every calculator placement is covered by the shared layout.
const CALCULATOR = /<(QuoteCard|ExecutiveQuoteForm)\b/;
const placements: string[] = [];
for (const file of files) {
  const path = rel(file);
  if (DEFINITIONS.has(path)) continue;
  const text = readFileSync(file, "utf8");
  if (!CALCULATOR.test(text)) continue;
  placements.push(path);
  if (path === "src/components/HeroSlideshow.tsx") continue;
  if (EXEMPT.has(path)) continue;
  if (/data-desktop-split-page="[a-z0-9-]+"/.test(text)) continue;
  if (LEGACY_WRAPPERS.some((name) => path.endsWith(`/${name}.tsx`))) continue;
  fail(
    `${path} places a quote calculator outside the shared desktop layout. Build the page on HeroSlideshow, ` +
      `or mark its wrapper with data-desktop-split-page and add 1200px+ rules (see AGENTS.md → Desktop quote layout).`,
  );
}

// 2. Legacy wrappers stay unused.
for (const name of LEGACY_WRAPPERS) {
  const users = files.filter((f) => !f.endsWith(`/${name}.tsx`) && new RegExp(`<${name}\\b`).test(readFileSync(f, "utf8")));
  for (const user of users) fail(`${rel(user)} uses ${name}, which has the old desktop quote layout. Use HeroSlideshow instead.`);
}

// 3. Marked pages have matching desktop rules.
const twoColumnCss = read("src/app/desktop-home-twocolumn.css");
const businessCss = read("src/app/business-class/business-class.css");
const allCss = `${twoColumnCss}\n${businessCss}`;
for (const path of placements) {
  const marker = /data-desktop-split-page="([a-z0-9-]+)"/.exec(read(path))?.[1];
  if (!marker) continue;
  if (!/\[data-desktop-split-page\]/.test(allCss) && !allCss.includes(`[data-desktop-split-page="${marker}"]`)) {
    fail(`${path} is marked data-desktop-split-page="${marker}" but no stylesheet lays it out.`);
  }
}
if (!/data-desktop-split-page="emerge"/.test(read("src/components/EmergeBelfastPageClient.tsx"))) {
  fail("EMERGE Belfast page lost its data-desktop-split-page marker.");
}
if (!/data-desktop-split-page="business-class"/.test(read("src/app/business-class/page.tsx"))) {
  fail("Business Class page lost its data-desktop-split-page marker.");
}
// The hero copy must say it is the hero copy, so only the visible copy loads spam protection and the
// page's quote links reach the visible form on desktops.
if (!/<div className="bc-hero__enquiry"[^>]*>\s*<ExecutiveQuoteForm placement="hero" \/>/.test(read("src/app/business-class/page.tsx"))) {
  fail("Business Class hero no longer holds the executive enquiry form for desktops.");
}
{
  const form = read("src/components/business-class/ExecutiveQuoteForm.tsx");
  // Two copies of the form are on the page; only the visible one may load Cloudflare spam protection.
  if (!/isVisibleCopy && <TurnstileWidget/.test(form)) {
    fail("ExecutiveQuoteForm loads Cloudflare spam protection in both copies (it must load only in the visible copy).");
  }
  // On desktops the page's quote links must lead to the visible form beside the heading.
  if (!/placement !== "hero" \|\| !desktopSplit/.test(form) || !/\[data-desktop-split-slot\] \[data-bc-executive-quote-form\]/.test(form)) {
    fail("ExecutiveQuoteForm no longer sends desktop quote links to the visible hero form.");
  }
}
if (!/\.emerge-page\[data-desktop-split-page\][^{]*> #quote\s*\{[^}]*grid-column:\s*2/.test(twoColumnCss)) {
  fail("desktop-home-twocolumn.css no longer places the EMERGE Belfast calculator in the right-hand column.");
}
if (!/\.bc-page \.bc-hero__enquiry\s*\{\s*display:\s*none;/.test(businessCss)) {
  fail("business-class.css must hide the hero enquiry slot below 1200px (phones and tablets keep the form lower down).");
}
if (!/@media \(min-width: 1200px\)\s*\{[\s\S]*\.bc-page \.bc-hero__enquiry\s*\{\s*display:\s*block;/.test(businessCss)) {
  fail("business-class.css no longer shows the enquiry form beside the heading at 1200px+.");
}

// 4. The shared hero keeps its marker and the stylesheet stays wired up.
const hero = read("src/components/HeroSlideshow.tsx");
if (!/data-desktop-split=""/.test(hero)) fail('HeroSlideshow.tsx must keep data-desktop-split="" on its section.');
if (!/import "\.\/desktop-home-twocolumn\.css";/.test(read("src/app/layout.tsx"))) {
  fail("src/app/layout.tsx must import ./desktop-home-twocolumn.css.");
}
if (!/^@media \(min-width: 1200px\)/m.test(twoColumnCss)) fail("desktop-home-twocolumn.css must stay scoped to 1200px+.");
if (!/section\.homepage-hero\[data-desktop-split\]/.test(twoColumnCss)) {
  fail("desktop-home-twocolumn.css no longer styles section.homepage-hero[data-desktop-split].");
}
// Phones and tablets: the shared stylesheet must not add rules below 1200px.
for (const match of twoColumnCss.matchAll(/@media\s*\(([^)]*)\)/g)) {
  if (!/min-width:\s*1200px/.test(match[1])) fail(`desktop-home-twocolumn.css has a media query other than 1200px+: (${match[1]})`);
}

if (failures.length) {
  console.error(`Desktop quote layout check failed (${failures.length}):`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log(`Desktop quote layout check passed: ${placements.length} calculator placements covered (${[...EXEMPT.values()].join("; ")} exempt).`);
