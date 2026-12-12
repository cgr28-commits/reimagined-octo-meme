/**
 * Google review numbers come from one live source (owner, 12 Dec 2026):
 * no hard-coded rating or count anywhere on the website, every display uses
 * src/lib/google-review-summary.ts, and bad or missing data is left out.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseGoogleReviewSummary } from "../src/lib/google-review-summary";

// 1. Parsing: only sensible numbers survive; nothing invented.
assert.deepEqual(parseGoogleReviewSummary({ rating: 5, count: 22 }), { rating: "5.0", count: 22 });
assert.deepEqual(parseGoogleReviewSummary({ rating: 4.86, count: 0 }), { rating: "4.9" });
assert.deepEqual(parseGoogleReviewSummary({ rating: "5.0", count: 23 }), { rating: "5.0", count: 23 });
assert.equal(parseGoogleReviewSummary({ rating: 0, count: 0 }), null);
assert.equal(parseGoogleReviewSummary({ rating: 7, count: -3 }), null);
assert.equal(parseGoogleReviewSummary(null), null);
assert.equal(parseGoogleReviewSummary("22"), null);

// 2. No hard-coded review counts or rating constants in website code.
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(tsx?|css)$/.test(name)) files.push(p);
  }
};
walk("src");
files.push("shared/google-business-profile.ts");
const offenders: string[] = [];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  if (/GOOGLE_REVIEW_(COUNT|RATING)/.test(text)) offenders.push(`${file}: GOOGLE_REVIEW_COUNT/RATING constant`);
  if (/\b\d{1,4}\s+(Google\s+)?reviews\b/i.test(text.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ""))) offenders.push(`${file}: literal review count`);
}
assert.deepEqual(offenders, [], `Hard-coded Google review numbers:\n${offenders.join("\n")}`);

// 3. Every review display reads the shared source.
for (const file of ["src/components/GoogleReviewsBadge.tsx", "src/components/QuoteVehicleCategories.tsx"]) {
  assert.match(readFileSync(file, "utf8"), /useGoogleReviewSummary\(\)/, `${file} must use useGoogleReviewSummary`);
}
console.log("check-google-review-single-source: OK");
