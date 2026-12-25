/**
 * Where a standard (no Meet & Greet) Belfast airport pickup happens, as the checkout describes it.
 *
 * Colin, 25 Dec 2026: "All collections now are from the paid locations not long stay".
 *
 * With the owner switch "Always include Belfast airport access charges" on (the live setting), the
 * Terminal Access charge is part of every standard fare and the driver collects from the paid pickup
 * area close to the terminal. The checkout's Meet & Greet question still said "meet your driver at the
 * Long Stay collection point" under "No thanks, standard airport pickup".
 *
 * Run: npm run test:safe -- scripts/check-standard-pickup-wording.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { standardPickupExplanation } from "../shared/meet-greet";

const tail = "Flight monitoring and up to 60 minutes’ free waiting are included either way.";
let checks = 0;
const ok = (label: string) => { checks++; console.log(`OK  ${label}`); };

// Switch on: the paid pickup area, in the same words as the "Terminal pickup included" panel below it.
for (const code of ["BFS", "BHD"]) {
  const text = standardPickupExplanation(code, { terminalIncluded: true });
  assert.equal(text, `Standard pickup: meet your driver at the designated pickup area, close to the terminal. ${tail}`);
  assert.doesNotMatch(text, /long stay/i, `${code}: no Long Stay once the terminal charge is always included`);
  assert.doesNotMatch(text, /minute walk/i, `${code}: no walking time to a car park`);
}
ok("Switch on: the standard Belfast pickup is the designated pickup area close to the terminal, never Long Stay");

// Switch off: the free option is still offered, so its collection point is still named. Unchanged.
assert.equal(standardPickupExplanation("BFS"), `Standard pickup: meet your driver at the Long Stay collection point, about a 4 minute walk from the terminal. ${tail}`);
assert.equal(standardPickupExplanation("BHD"), `Standard pickup: meet your driver at the Long Stay collection point, about a 5–10 minute walk from the terminal. ${tail}`);
assert.equal(standardPickupExplanation("BFS", { terminalIncluded: false }), standardPickupExplanation("BFS"));
ok("Switch off: unchanged");

// Dublin: customers are met in Arrivals either way. Unchanged, whatever the Belfast switch says.
const dublin = `Standard pickup: after collecting your baggage, wait in Arrivals for your driver. ${tail}`;
assert.equal(standardPickupExplanation("DUB"), dublin);
assert.equal(standardPickupExplanation("DUB", { terminalIncluded: true }), dublin);
assert.equal(standardPickupExplanation(null, { terminalIncluded: true }), dublin);
ok("Dublin: unchanged");

// The checkout passes the switch through, and uses the same words as the panel under it.
const read = (file: string) => readFileSync(file, "utf8");
const options = read("src/components/TerminalAccessOptions.tsx");
assert.match(options, /standardPickupExplanation\(airportCode, \{ terminalIncluded \}\)/, "The checkout tells the sentence whether the terminal charge is included");
assert.equal((options.match(/standardPickupExplanation\(/g) ?? []).length, 1);
assert.match(options, /Meet your driver at the designated pickup area, close to the terminal\./, "The panel under the question uses the same description");
assert.match(read("src/components/QuoteCard.tsx"), /terminalIncluded=\{publicPricing\.terminalAccess\.alwaysIncluded === true\}/, "The checkout reads the switch from the dashboard settings");
assert.equal(read("shared/meet-greet.ts"), read("workers/addresses/shared/meet-greet.ts"), "The Worker's copy is in step");
ok("Wiring: the checkout reads the dashboard switch and passes it to the sentence");

console.log(`PASS ${checks} groups`);
