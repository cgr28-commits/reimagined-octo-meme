// STAGING ONLY (PR #1196 rehearsal). "This fix and nothing else": compares the built Worker for main
// (what is live) with the built Worker for this branch. Every added or removed line must be one of
// the four edits in booking-fix-package-v3 (00-booking-lookup-fix/EDITS.md). Anything else stops.
//   node scripts/lookup-staging-bundle-check.mjs <main-index.js> <branch-index.js>
import { readFileSync } from "node:fs";

const norm = (f) =>
  readFileSync(f, "utf8")
    .replace(/(?:\.\.\/)+[^"\s]*?workers\/addresses\/node_modules\//g, "node_modules/")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("//"));
const count = (lines) => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map());
const a = count(norm(process.argv[2]));
const b = count(norm(process.argv[3]));
const removed = [];
const added = [];
for (const [l, n] of a) for (let i = 0; i < n - (b.get(l) ?? 0); i++) removed.push(l);
for (const [l, n] of b) for (let i = 0; i < n - (a.get(l) ?? 0); i++) added.push(l);

const ALLOWED_REMOVED = new Set([
  "if (tripDays) {",
  'mode === "range" ? [booking.tripDate, booking.returnDate ?? ""] : void 0',
]);
const ALLOWED_ADDED = new Set([
  'if (typeof tripDays === "function") {',
  "jobs = await tripDays();",
  "} else if (tripDays) {",
  "function sharedTrackingSearch(store) {",
  "let search;",
  "return () => {",
  "if (!search) {",
  "const today = londonDateString(/* @__PURE__ */ new Date());",
  "search = listTrackingJobsForDateRange(",
  "store,",
  "shiftDateString(today, -PAYMENT_REF_SEARCH_DAYS_BACK),",
  "shiftDateString(today, PAYMENT_REF_SEARCH_DAYS_AHEAD)",
  ");",
  "}",
  "return search;",
  "};",
  '__name(sharedTrackingSearch, "sharedTrackingSearch");',
  "const sharedSearch = sharedTrackingSearch(store);",
  'mode === "range" ? [booking.tripDate, booking.returnDate ?? ""] : sharedSearch',
]);
const badRemoved = removed.filter((l) => !ALLOWED_REMOVED.has(l));
const badAdded = added.filter((l) => !ALLOWED_ADDED.has(l));
console.log(`built Worker vs main: ${removed.length} lines removed, ${added.length} added`);
for (const l of removed) console.log(`  - ${l}`);
for (const l of added) console.log(`  + ${l}`);
if (badRemoved.length || badAdded.length || !removed.length) {
  console.error("STOP: the built Worker contains changes other than this fix.");
  process.exit(1);
}
console.log("OK: this fix and nothing else.");
