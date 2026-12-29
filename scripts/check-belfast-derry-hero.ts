/**
 * Belfast to Derry page: the landmark picture behind the heading (issue #1368).
 * One file per device, on this page only, with its source record kept.
 * Run: npm run test:safe -- scripts/check-belfast-derry-hero.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");
const css = read("src/app/transfers/belfast-to-derry/derry-hero.css");

const files = [...new Set([...css.matchAll(/url\("(\/images\/[^"]+)"\)/g)].map((m) => m[1]))];
assert.equal(files.length, 12, "four sizes in three formats");
for (const file of files) assert.ok(existsSync(`public${file}`), `${file} is missing`);
console.log("OK  every picture file exists");

const blocks = css.split("@media ").slice(1);
for (const [query, version] of [
  ["(max-width: 767.98px)", "mobile"],
  ["(min-width: 768px) and (max-width: 1199.98px)", "tablet"],
  ["(min-width: 1200px)", "desktop"],
]) {
  const block = blocks.find((b) => b.startsWith(`${query} {`) && b.includes("--derry-photo:"));
  assert.ok(block, `${version}: no picture for ${query}`);
  const used = new Set([...block.matchAll(/belfast-derry-landmarks-([a-z]+)-/g)].map((m) => m[1]));
  assert.deepEqual([...used], [version], `${query} must use only the ${version} picture`);
}
console.log("OK  phones, tablets and desktops each have their own picture, with no overlap");

const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{};]+(?=\{)/g) ?? [];
for (const selector of selectors.map((s) => s.trim()).filter((s) => !s.startsWith("@"))) {
  assert.match(selector, /\.derry-transfer-page/, `not limited to this page: ${selector}`);
}
console.log("OK  every rule is limited to the Belfast to Derry page");

const users = execFileSync("git", ["grep", "--untracked", "-l", "belfast-derry-landmarks", "--", "src"], { encoding: "utf8" }).trim();
assert.equal(users, "src/app/transfers/belfast-to-derry/derry-hero.css", "no other page may use this picture");
assert.match(read("public/images/hero/IMAGE-LICENSE.md"), /belfast-derry-landmarks[\s\S]*composite[\s\S]*17443592[\s\S]*36768913/);
console.log("OK  used on one page, with its sources recorded");
