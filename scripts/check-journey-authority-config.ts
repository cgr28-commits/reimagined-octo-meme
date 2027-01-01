/**
 * The journey lock's setting (#1411). "enforce" and "guarded" are deployed with JOURNEY_AUTHORITY_PERMANENT = "1", and once
 * that is on main it can't be taken away, so an outage can never make the site forget the lock was on.
 * Run: npm run test:safe -- scripts/check-journey-authority-config.ts
 */
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (toml: string, name: string) => new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, "m").exec(toml)?.[1] ?? "";
function problem(before: string, after: string): string | null {
  const mode = read(after, "JOURNEY_AUTHORITY");
  const permanent = read(after, "JOURNEY_AUTHORITY_PERMANENT") === "1";
  if (!["", "off", "record", "enforce", "guarded"].includes(mode)) return `JOURNEY_AUTHORITY "${mode}" isn't a setting`;
  if (["enforce", "guarded"].includes(mode) && !permanent) return `"${mode}" needs JOURNEY_AUTHORITY_PERMANENT = "1"`;
  if (read(before, "JOURNEY_AUTHORITY_PERMANENT") === "1" && !permanent) return "JOURNEY_AUTHORITY_PERMANENT can't be removed";
  if (permanent && !["enforce", "guarded"].includes(mode)) return 'once permanent, the setting is "enforce" or "guarded"';
  return null;
}
const on = 'JOURNEY_AUTHORITY = "enforce"\nJOURNEY_AUTHORITY_PERMANENT = "1"';
const back = 'JOURNEY_AUTHORITY = "guarded"\nJOURNEY_AUTHORITY_PERMANENT = "1"';
for (const [before, after, allowed] of [
  ["", "", true], ["", 'JOURNEY_AUTHORITY = "record"', true], ["", on, true], [on, back, true], [back, on, true],
  ["", 'JOURNEY_AUTHORITY = "enforce"', false], [on, "", false], [on, 'JOURNEY_AUTHORITY = "record"', false], [on, 'JOURNEY_AUTHORITY = "off"\nJOURNEY_AUTHORITY_PERMANENT = "1"', false], ["", 'JOURNEY_AUTHORITY = "on"', false],
] as const) assert.equal(problem(before, after) === null, allowed, `${before} -> ${after}`);

const file = "workers/addresses/wrangler.toml";
const main = execSync(`git show origin/main:${file}`, { encoding: "utf8", maxBuffer: 1e8 });
assert.equal(problem(main, readFileSync(file, "utf8")), null);
console.log("check-journey-authority-config: the setting is allowed, and its permanent mark is kept.");
