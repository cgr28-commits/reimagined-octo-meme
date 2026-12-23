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
 * Known failures: scripts/known-failing-checks.txt lists checks that already fail on main, each with the
 * failure it gives there:   scripts/check-x.ts | AssertionError [ERR_ASSERTION]: expected # got #
 * A listed check counts as a known failure only when it fails in exactly that way (its first error line,
 * with digits, paths and spacing normalised). A different error, a crash without one, a timeout, or a listed
 * check with no recorded failure is a NEW failure and fails this command. A known failure that now passes is
 * reported, so the list can be shortened. Targeted runs are for development only: the full run stays the
 * release gate.
 *
 *   node scripts/run-checks.mjs --record-known     (on main only) re-run the listed checks and record how each
 *                                                  fails now; checks that pass are dropped from the list.
 *                                                  CI records it with its own workflow (record-known-failures.yml)
 *                                                  so the baseline comes from the environment that enforces it.
 *
 * Live checks: scripts/live-settings-checks.txt lists checks that read LIVE production settings or an outside
 * service. Their result depends on today's live settings or the network, not on the code, so they are not part
 * of the release gate: --all leaves them out, and --live runs only them as a report (never fails the run).
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const LIVE_FILE = opt("--live-list", "scripts/live-settings-checks.txt");
const LIVE = new Set(
  existsSync(LIVE_FILE)
    ? readFileSync(LIVE_FILE, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)
    : [],
);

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

let list = ALL.filter((f) => !LIVE.has(f));
const LIVE_REPORT = has("--live");
if (LIVE_REPORT) {
  list = ALL.filter((f) => LIVE.has(f));
  console.log(`Live settings report: ${list.length} checks that read live settings or outside services (not part of the release gate).`);
} else if (has("--changed")) {
  const base = opt("--changed", "origin/main");
  const changed = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" })
    .split("\n")
    .concat(execFileSync("git", ["diff", "--name-only", "HEAD"], { encoding: "utf8" }).split("\n"))
    .map((s) => s.trim())
    .filter(Boolean);
  list = affected([...new Set(changed)]).filter((f) => !LIVE.has(f));
  console.log(`Targeted run: ${changed.length} changed file(s) since ${base} choose ${list.length} of ${ALL.length} checks.`);
} else if (!has("--all")) {
  console.error("Say --all, --changed <base> or --live.");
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

/**
 * How a failed run failed, normalised so the same failure gives the same signature on every run:
 * the first error line (plus the next line when it ends with ":"), and where in the check script it was
 * raised (file:line). Commit hashes, digits in messages, paths and spacing are normalised.
 * A run with no error line is identified by its last line of output.
 */
function failureSignature(output, code) {
  const lines = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim());
  const norm = (t) =>
    t
      .replace(/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, "<sha>")
      .replace(/(?:\/[\w.@+-]+)+\/([\w.@+-]+)/g, "<path>/$1")
      .replace(/\d+/g, "#")
      .replace(/\s+/g, " ")
      .slice(0, 200);
  const at = lines.findIndex((l) => /^(?:[A-Z]\w*(?:Error|Exception)|Error)(?: \[[A-Z_]+\])?:/.test(l) && !/DeprecationWarning|ExperimentalWarning/.test(l));
  if (at < 0) {
    const last = [...lines].reverse().find((l) => l && !/^\[agent-proxy\]|^npm (notice|warn)/i.test(l)) ?? "";
    return `exit ${code ?? "?"}: ${norm(last)}`;
  }
  let message = lines[at];
  if (/:$/.test(message)) message += " " + (lines.slice(at + 1).find((l) => l) ?? "");
  const where = lines.slice(at + 1).map((l) => /(scripts\/[\w.-]+\.(?:ts|tsx|mts|mjs|cjs|js)):(\d+)/.exec(l)).find(Boolean);
  return norm(message) + (where ? ` @ ${where[1]}:${where[2]}` : "");
}

/** path -> recorded signature ("" when none is recorded: such a line protects nothing). */
const knownLines = existsSync(KNOWN_FILE) ? readFileSync(KNOWN_FILE, "utf8").split("\n") : [];
const known = new Map();
for (const raw of knownLines) {
  if (/^\s*#/.test(raw) || !raw.trim()) continue;
  const [file, ...rest] = raw.split(" | ");
  known.set(file.trim(), rest.join(" | ").trim());
}
const RECORD = has("--record-known");
if (RECORD) list = list.filter((f) => known.has(f));

/** Every check runs behind the test safety guard: no outside connections, no production credentials. */
function testEnv() {
  const guard = `--require=${fileURLToPath(new URL("./test-safety/guard.cjs", import.meta.url))}`;
  const options = process.env.NODE_OPTIONS ?? "";
  return {
    ...process.env,
    CI: "1",
    NODE_OPTIONS: options.includes(guard) ? options : `${guard} ${options}`.trim(),
    TEST_SAFETY_LIVE_READ: LIVE_REPORT ? "1" : "",
  };
}

function runOne(file) {
  const command = /\.(mjs|cjs)$/.test(file) ? ["node", [file]] : ["npx", ["tsx", file]];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command[0], command[1], { cwd: ROOT, env: testEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_S * 1000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const timedOut = signal === "SIGKILL";
      resolve({
        file,
        ok: code === 0,
        timedOut,
        signature: code === 0 ? "" : timedOut ? "timed out" : failureSignature(out, code),
        seconds: Math.round((Date.now() - started) / 1000),
        tail: out.trim().split("\n").slice(-25).join("\n"),
      });
    });
  });
}

/** A failure is known only if the check is listed AND fails exactly as recorded (never a timeout). */
const isKnown = (r) => !r.ok && !r.timedOut && known.has(r.file) && known.get(r.file) !== "" && known.get(r.file) === r.signature;

// Checks that write a temporary page into src/app (src/app/<name>-check) run on their own, after the others:
// while such a page exists, checks that scan the site's pages see it, so results would depend on timing.
const writesPages = (f) => /src\/app\/[A-Za-z_-]+-check/.test(readFileSync(f, "utf8"));
const solo = list.filter(writesPages);
const parallel = list.filter((f) => !solo.includes(f));

const results = [];
const report = (r) => {
  results.push(r);
  const mark = r.ok ? "pass" : isKnown(r) ? "fail (known)" : "FAIL";
  console.log(`${mark.padEnd(13)} ${r.file} (${r.seconds}s${r.timedOut ? ", timed out" : ""})`);
};
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(JOBS, parallel.length) }, async () => {
    while (next < parallel.length) report(await runOne(parallel[next++]));
  }),
);
for (const file of solo) report(await runOne(file));

if (RECORD) {
  const { writeFileSync } = await import("node:fs");
  const bySig = new Map(results.filter((r) => !r.ok && !r.timedOut).map((r) => [r.file, r.signature]));
  const out = [];
  for (const raw of knownLines) {
    if (/^\s*#/.test(raw) || !raw.trim()) {
      out.push(raw);
      continue;
    }
    const file = raw.split(" | ")[0].trim();
    const ran = results.find((r) => r.file === file);
    if (bySig.has(file)) out.push(`${file} | ${bySig.get(file)}`);
    else if (!ran) out.push(raw); // not run here (e.g. a browser check with --no-browser): left unchanged
    else console.log(`${ran.timedOut ? "timed out (not recorded)" : "passes now (dropped)"}: ${file}`);
  }
  writeFileSync(KNOWN_FILE, out.join("\n").replace(/\n*$/, "\n"));
  console.log(`Recorded ${bySig.size} known failures in ${KNOWN_FILE}.`);
  process.exit(0);
}

if (LIVE_REPORT) {
  // A report, not a gate: show what live settings and outside services look like today.
  for (const r of results) if (!r.ok) console.log(`\n── ${r.file}: ${r.signature}\n${r.tail}`);
  console.log(`\nLive settings report: ${results.filter((r) => r.ok).length} passed, ${results.filter((r) => !r.ok).length} reported. Not part of the release gate.`);
  process.exit(0);
}

const failed = results.filter((r) => !r.ok);
const fresh = failed.filter((r) => !isKnown(r));
const fixed = results.filter((r) => r.ok && known.has(r.file));
for (const r of fresh) {
  const why = r.timedOut
    ? "timed out"
    : known.has(r.file)
      ? known.get(r.file)
        ? `listed as a known failure, but it failed differently.\n   expected: ${known.get(r.file)}\n   got:      ${r.signature}`
        : "listed as a known failure with no recorded failure, so it counts as new"
      : r.signature;
  console.log(`\n── New failure: ${r.file} (${why})\n${r.tail}`);
}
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
