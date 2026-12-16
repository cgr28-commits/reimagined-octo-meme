#!/usr/bin/env node
/**
 * Runs the repository's check scripts (scripts/check-*), several at a time.
 *
 *   node scripts/run-checks.mjs --all                       every check script (what CI runs before release)
 *   node scripts/run-checks.mjs --changed origin/main       targeted: only the checks that can be affected by the files
 *                                                           changed since that commit (for use while developing)
 *   node scripts/run-checks.mjs --all --shard 2/6           one sixth of the list (CI runs the six side by side)
 *   options: --jobs 4  --timeout 300  --known-failing scripts/known-failing-checks.txt  --list
 *            --no-browser   leave out the browser (Playwright) checks, which have their own review workflows
 *
 * "Targeted" follows imports: a check is chosen when it, or anything it imports (directly or through other
 * files), changed, or when it names a changed file in a string (checks that read source files). Changes to
 * package.json, the lockfiles, tsconfig or this runner choose every check.
 *
 * Known failures: scripts/known-failing-checks.txt lists checks that already fail on main. They are still
 * run and reported, but only a NEW failure fails this command. A known failure that now passes is reported,
 * so the list can be shortened. Targeted runs are for development only: the full run stays the release gate.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);
const ROOT = process.cwd();
const JOBS = Math.max(1, Number(opt("--jobs", "4")) || 4);
const TIMEOUT_S = Math.max(10, Number(opt("--timeout", "300")) || 300);
const KNOWN_FILE = opt("--known-failing", "scripts/known-failing-checks.txt");
const SHARD = opt("--shard", "");

const ALL = readdirSync("scripts")
  .filter((f) => /^check-.*\.(ts|tsx|mts|mjs|cjs)$/.test(f))
  .map((f) => `scripts/${f}`)
  .sort();

/** Every check that can be affected by the given changed files. */
function affected(changed) {
  if (changed.some((f) => /^(package(-lock)?\.json|workers\/addresses\/package(-lock)?\.json|tsconfig[^/]*\.json|workers\/addresses\/tsconfig[^/]*\.json|scripts\/run-checks\.mjs)$/.test(f))) return ALL;
  const exts = [".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", "/index.ts", "/index.tsx"];
  const resolve = (from, spec) => {
    if (spec.startsWith("@/")) spec = path.join(ROOT, "src", spec.slice(2));
    else if (spec.startsWith(".")) spec = path.resolve(path.dirname(from), spec);
    else return null;
    for (const e of ["", ...exts]) {
      const p = spec + e;
      if (existsSync(p) && statSync(p).isFile()) return path.relative(ROOT, p).split(path.sep).join("/");
    }
    return null;
  };
  const importsOf = new Map();
  const read = (file) => {
    if (importsOf.has(file)) return importsOf.get(file);
    const deps = new Set();
    importsOf.set(file, deps);
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return deps;
    }
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      const r = resolve(path.join(ROOT, file), m[1]);
      if (r) deps.add(r);
    }
    return deps;
  };
  const changedSet = new Set(changed);
  const memo = new Map();
  const reaches = (file, seen = new Set()) => {
    if (memo.has(file)) return memo.get(file);
    if (changedSet.has(file)) return memo.set(file, true), true;
    if (seen.has(file)) return false;
    seen.add(file);
    for (const d of read(file)) if (reaches(d, seen)) return memo.set(file, true), true;
    return false;
  };
  return ALL.filter((check) => {
    if (reaches(check)) return true;
    // Checks that read source files as text name them in a string.
    const text = readFileSync(check, "utf8");
    return changed.some((f) => /\.(ts|tsx|mts|mjs|cjs|js|json|toml|yml|yaml|md|css|html)$/.test(f) && text.includes(f.replace(/^\.\//, "")));
  });
}

let list = ALL;
if (has("--changed")) {
  const base = opt("--changed", "origin/main");
  const changed = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" })
    .split("\n")
    .concat(execFileSync("git", ["diff", "--name-only", "HEAD"], { encoding: "utf8" }).split("\n"))
    .map((s) => s.trim())
    .filter(Boolean);
  list = affected([...new Set(changed)]);
  console.log(`Targeted run: ${changed.length} changed file(s) since ${base} choose ${list.length} of ${ALL.length} checks.`);
} else if (!has("--all")) {
  console.error("Say --all or --changed <base>.");
  process.exit(2);
}
if (has("--no-browser")) {
  // Browser checks (Playwright) run in their own review workflows, which install the browsers they pin.
  const before = list.length;
  list = list.filter((f) => !/["']playwright["']|playwright\/test|from ["']playwright/.test(readFileSync(f, "utf8")));
  console.log(`--no-browser: ${before - list.length} browser checks left to their own workflows.`);
}
if (SHARD) {
  const [i, n] = SHARD.split("/").map(Number);
  if (!(i >= 1 && n >= 1 && i <= n)) {
    console.error(`Bad --shard ${SHARD}`);
    process.exit(2);
  }
  list = list.filter((_, k) => k % n === i - 1);
}
if (has("--list")) {
  console.log(list.join("\n"));
  process.exit(0);
}

const known = new Set(
  existsSync(KNOWN_FILE)
    ? readFileSync(KNOWN_FILE, "utf8")
        .split("\n")
        .map((l) => l.replace(/#.*/, "").trim())
        .filter(Boolean)
    : [],
);

function runOne(file) {
  const command = /\.(mjs|cjs)$/.test(file) ? ["node", [file]] : ["npx", ["tsx", file]];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command[0], command[1], { cwd: ROOT, env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_S * 1000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ file, ok: code === 0, timedOut: signal === "SIGKILL", seconds: Math.round((Date.now() - started) / 1000), tail: out.trim().split("\n").slice(-25).join("\n") });
    });
  });
}

const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(JOBS, list.length) }, async () => {
    while (next < list.length) {
      const file = list[next++];
      const r = await runOne(file);
      results.push(r);
      const mark = r.ok ? "pass" : known.has(file) ? "fail (known)" : "FAIL";
      console.log(`${mark.padEnd(13)} ${file} (${r.seconds}s${r.timedOut ? ", timed out" : ""})`);
    }
  }),
);

const failed = results.filter((r) => !r.ok);
const fresh = failed.filter((r) => !known.has(r.file));
const fixed = results.filter((r) => r.ok && known.has(r.file));
for (const r of fresh) console.log(`\n── New failure: ${r.file}\n${r.tail}`);
console.log(
  `\n${results.length} checks run: ${results.length - failed.length} passed, ${failed.length - fresh.length} known failures, ${fresh.length} new failures.` +
    (fixed.length ? ` Now passing, can leave the known list: ${fixed.map((r) => r.file).join(", ")}.` : ""),
);
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `\n### Check scripts${SHARD ? ` (part ${SHARD})` : ""}\n\n${results.length} run, ${fresh.length} new failures, ${failed.length - fresh.length} known.\n${fresh.map((r) => `- **${r.file}**`).join("\n")}\n`,
  );
}
process.exit(fresh.length ? 1 : 0);
