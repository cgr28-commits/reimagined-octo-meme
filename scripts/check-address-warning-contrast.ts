/**
 * The quote tool's "Add a house number or building name to your drop-off" warning is readable on the light phone and
 * tablet design (issue #1372), and only that warning is restyled.
 * Run: npm run test:safe -- scripts/check-address-warning-contrast.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync("src/app/globals.css", "utf8");
const card = readFileSync("src/components/QuoteCard.tsx", "utf8");

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const rules = css.split("\n").filter((line) => line.includes("{") && line.includes("data-incomplete-dropoff-address"));
assert.equal(rules.length, 2, "one rule for the box and one for its text");
for (const rule of rules) {
  assert.match(
    rule,
    /^\s*html\[data-mobile-light\] \.quote-flow \[data-incomplete-dropoff-address\]( p)? \{/,
    "limited to this warning on the light phone and tablet design",
  );
}
const background = rules[0].match(/background-color: (#[0-9a-f]{6}) !important/)?.[1];
const text = rules[1].match(/ color: (#[0-9a-f]{6}) !important/)?.[1];
const fill = rules[1].match(/-webkit-text-fill-color: (#[0-9a-f]{6})/)?.[1];
assert.ok(background && text, "solid background and text colours");
assert.equal(fill, text, "Safari's text fill matches the text colour");
const ratio = contrast(text, background);
assert.ok(ratio >= 4.5, `text contrast is ${ratio.toFixed(2)}:1, needs at least 4.5:1`);

const warning = card.slice(card.indexOf(") : isIncompleteDropoffAddress ? ("), card.indexOf(") : isOutOfAreaPickupJourney ? ("));
assert.match(warning, /role="alert"\s+data-incomplete-dropoff-address/, "still announced as an alert");
assert.match(warning, /\{INCOMPLETE_DROPOFF_ADDRESS_MESSAGE\}/, "still shows the same message");

console.log(`Address warning contrast check passed (${ratio.toFixed(2)}:1).`);
