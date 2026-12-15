// STAGING ONLY (PR #1198 rehearsal). For the record: the lines that differ between the built Worker
// for PR #1196 on main and the built Worker with PR #1198 on top. Information only; the gate is the
// source comparison in the workflow (only PR #1198's six Worker files may differ).
//   node scripts/return-staging-bundle-diff.mjs <pr1196-index.js> <pr1198-index.js>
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
console.log(`built Worker, PR #1198 on top of PR #1196: ${removed.length} lines removed, ${added.length} added`);
for (const l of removed.slice(0, 150)) console.log(`  - ${l.slice(0, 220)}`);
for (const l of added.slice(0, 300)) console.log(`  + ${l.slice(0, 220)}`);
if (!added.length) {
  console.error("STOP: the two builds are identical, so PR #1198 is not in the second one.");
  process.exit(1);
}
