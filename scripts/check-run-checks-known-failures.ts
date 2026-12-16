/**
 * The check runner's known-failure list (PR #1206, review of e091d5b): a listed check counts as a known
 * failure only when it fails exactly as recorded on main. A different failure, a crash, a timeout or a
 * listed check with no recorded failure must turn the run red.
 *   npx tsx scripts/check-run-checks-known-failures.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const runner = path.resolve("scripts/run-checks.mjs");
const dir = mkdtempSync(path.join(tmpdir(), "run-checks-"));
mkdirSync(path.join(dir, "scripts"));
const fixture = (name: string, body: string) => writeFileSync(path.join(dir, "scripts", name), body);

// Fails the same way every run, though the numbers in the message change.
fixture("check-known-same.mjs", `import assert from "node:assert/strict"; assert.equal(${Date.now() % 7} + 1, 999, "fare was " + Math.random());\n`);
// Listed with one failure, now fails with a different one (a new regression in a known-failing script).
fixture("check-known-different.mjs", `throw new TypeError("Cannot read properties of undefined (reading 'price')");\n`);
// Listed, now crashes without any error line.
fixture("check-known-crash.mjs", `process.exit(3);\n`);
// Listed, now hangs.
fixture("check-known-timeout.mjs", `setInterval(() => {}, 1000);\n`);
// Listed but with no recorded failure.
fixture("check-known-nosig.mjs", `throw new Error("anything");\n`);
// Listed, passes now.
fixture("check-known-fixed.mjs", `console.log("ok");\n`);
// Not listed: a plain new failure, and a passing check.
fixture("check-new.mjs", `throw new Error("brand new");\n`);
fixture("check-pass.mjs", `console.log("fine");\n`);

const knownFile = path.join(dir, "known.txt");
const recordOnMain = () => {
  // Record the "main" behaviour of the listed checks with the runner's own --record-known.
  fixture("check-known-different.mjs", `import assert from "node:assert/strict"; assert.ok(false, "old known problem");\n`);
  fixture("check-known-crash.mjs", `import assert from "node:assert/strict"; assert.ok(false, "old crash-free problem");\n`);
  fixture("check-known-timeout.mjs", `import assert from "node:assert/strict"; assert.ok(false, "old quick problem");\n`);
  fixture("check-known-fixed.mjs", `throw new Error("was broken");\n`);
  writeFileSync(
    knownFile,
    [
      "# test list",
      "scripts/check-known-same.mjs",
      "scripts/check-known-different.mjs",
      "scripts/check-known-crash.mjs",
      "scripts/check-known-timeout.mjs",
      "scripts/check-known-fixed.mjs",
      "",
    ].join("\n"),
  );
  execFileSync("node", [runner, "--all", "--record-known", "--jobs", "4", "--timeout", "10", "--known-failing", knownFile], { cwd: dir, encoding: "utf8" });
  // A listed line without a recorded failure.
  writeFileSync(knownFile, readFileSync(knownFile, "utf8") + "scripts/check-known-nosig.mjs\n");
};

function run(): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync("node", [runner, "--all", "--jobs", "8", "--timeout", "10", "--known-failing", knownFile], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    const err = e as { status: number; stdout: string };
    return { code: err.status, out: err.stdout };
  }
}

try {
  recordOnMain();
  const recorded = readFileSync(knownFile, "utf8");
  assert.match(recorded, /^scripts\/check-known-same\.mjs \| AssertionError \[ERR_ASSERTION\]: fare was #\.# @ scripts\/check-known-same\.mjs:1$/m, recorded);
  assert.match(recorded, /^scripts\/check-known-different\.mjs \| AssertionError \[ERR_ASSERTION\]: old known problem @ scripts\/check-known-different\.mjs:1$/m);
  console.log("OK  --record-known records each listed check's failure, digits normalised");

  // Same state as "main": nothing new.
  let r = run();
  assert.equal(r.code, 1, "check-new and the no-signature line still fail it");
  assert.match(r.out, /fail \(known\)\s+scripts\/check-known-same\.mjs/);
  console.log("OK  a listed check that fails exactly as recorded is a known failure (even with different numbers)");

  // Now the regressions on the branch.
  fixture("check-known-different.mjs", `throw new TypeError("Cannot read properties of undefined (reading 'price')");\n`);
  fixture("check-known-crash.mjs", `process.exit(3);\n`);
  fixture("check-known-timeout.mjs", `setInterval(() => {}, 1000);\n`);
  fixture("check-known-fixed.mjs", `console.log("ok");\n`);
  r = run();
  assert.equal(r.code, 1);
  const newOnes = [...r.out.matchAll(/── New failure: (scripts\/\S+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(newOnes, [
    "scripts/check-known-crash.mjs",
    "scripts/check-known-different.mjs",
    "scripts/check-known-nosig.mjs",
    "scripts/check-known-timeout.mjs",
    "scripts/check-new.mjs",
  ]);
  assert.match(r.out, /check-known-different\.mjs \(listed as a known failure, but it failed differently\.\n\s+expected: AssertionError \[ERR_ASSERTION\]: old known problem @ scripts\/check-known-different\.mjs:1\n\s+got:\s+TypeError: Cannot read properties/);
  assert.match(r.out, /check-known-crash\.mjs \(listed as a known failure, but it failed differently\.[\s\S]*?got:\s+exit 3: /);
  assert.match(r.out, /check-known-timeout\.mjs \(timed out\)/);
  assert.match(r.out, /check-known-nosig\.mjs \(listed as a known failure with no recorded failure/);
  assert.match(r.out, /fail \(known\)\s+scripts\/check-known-same\.mjs/);
  assert.match(r.out, /Now passing, can leave the known list: scripts\/check-known-fixed\.mjs/);
  assert.match(r.out, /8 checks run: 2 passed, 1 known failures, 5 new failures\./);
  console.log("OK  a different error, a crash, a timeout or a missing record in a listed check turns the run red");

  // The same message raised by a DIFFERENT assertion in a listed script is a new failure.
  fixture("check-known-same.mjs", `import assert from "node:assert/strict";\n// moved\nassert.equal(1, 999, "fare was " + Math.random());\n`);
  r = run();
  assert.match(r.out, /check-known-same\.mjs \(listed as a known failure, but it failed differently\.[\s\S]*?expected: [^\n]*:1\n\s+got:[^\n]*:3/);
  console.log("OK  the same message from a different assertion (another line of the script) is a new failure");

  // A check that writes a temporary page into src/app never runs alongside one that scans the pages.
  for (const f of ["check-known-same.mjs", "check-known-different.mjs", "check-known-crash.mjs", "check-known-timeout.mjs", "check-known-nosig.mjs", "check-known-fixed.mjs", "check-new.mjs"])
    rmSync(path.join(dir, "scripts", f));
  mkdirSync(path.join(dir, "src", "app"), { recursive: true });
  fixture(
    "check-writes-page.mjs",
    `import fs from "node:fs"; const p = "src/app/harness-check"; fs.mkdirSync(p, { recursive: true }); fs.writeFileSync(p + "/page.tsx", "x"); await new Promise((r) => setTimeout(r, 3000)); fs.rmSync(p, { recursive: true });\n`,
  );
  for (let i = 0; i < 6; i++)
    fixture(`check-scans-pages-${i}.mjs`, `import fs from "node:fs"; await new Promise((r) => setTimeout(r, ${i * 400})); if (fs.readdirSync("src/app").some((d) => d.endsWith("-check"))) { throw new Error("saw a temporary page"); }\n`);
  writeFileSync(knownFile, "");
  r = run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /8 checks run: 8 passed, 0 known failures, 0 new failures\./);
  assert.ok(r.out.trim().split("\n").filter((l) => /^pass /.test(l)).pop()!.includes("check-writes-page.mjs"), "the page writer runs last, on its own");
  console.log("OK  checks that write temporary pages run on their own, so page-scanning checks never see them");

  // Live checks (read live settings / outside services) are not part of the gate, and --live reports them.
  fixture("check-live-pricing.mjs", `throw new Error("night pricing must stay off");\n`);
  writeFileSync(path.join(dir, "live.txt"), "scripts/check-live-pricing.mjs\n");
  const gate = (() => {
    try {
      return { code: 0, out: execFileSync("node", [runner, "--all", "--jobs", "8", "--timeout", "10", "--known-failing", knownFile, "--live-list", "live.txt"], { cwd: dir, encoding: "utf8" }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  })();
  assert.equal(gate.code, 0, gate.out);
  assert.doesNotMatch(gate.out, /check-live-pricing/, "a live check never runs in the gate");
  const live = execFileSync("node", [runner, "--live", "--jobs", "2", "--timeout", "10", "--live-list", "live.txt"], { cwd: dir, encoding: "utf8" });
  assert.match(live, /check-live-pricing\.mjs: Error: night pricing must stay off/);
  assert.match(live, /Not part of the release gate/);
  console.log("OK  live-settings checks are left out of the gate and run only as a report (--live), which never fails");

  // Recording without browser checks keeps listed entries it did not run, unchanged.
  fixture("check-browser-thing.mjs", `import "playwright"; throw new Error("x");\n`);
  writeFileSync(knownFile, "scripts/check-browser-thing.mjs | Error: recorded with browsers\n");
  execFileSync("node", [runner, "--all", "--no-browser", "--record-known", "--jobs", "2", "--timeout", "10", "--known-failing", knownFile, "--live-list", "live.txt"], { cwd: dir, encoding: "utf8" });
  assert.equal(readFileSync(knownFile, "utf8"), "scripts/check-browser-thing.mjs | Error: recorded with browsers\n", "a check not run is never dropped as 'passes now'");
  console.log("OK  recording with --no-browser keeps the browser checks' entries untouched");
  rmSync(path.join(dir, "scripts", "check-browser-thing.mjs"));

  // The real list: every line carries a recorded failure.
  const real = readFileSync("scripts/known-failing-checks.txt", "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"));
  assert.ok(real.length > 0);
  for (const l of real) assert.match(l, /^scripts\/check-[\w.-]+ \| \S/, `no recorded failure: ${l}`);
  const liveReal = readFileSync("scripts/live-settings-checks.txt", "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"));
  for (const l of liveReal) assert.ok(!real.some((k) => k.startsWith(l + " ")), `${l} is a live check and must not also be a known failure`);
  for (const wf of [".github/workflows/record-known-failures.yml", ".github/workflows/check-scripts.yml"]) assert.ok(readFileSync(wf, "utf8").includes("--no-browser"), `${wf} uses CI's settings`);
  assert.match(readFileSync(".github/workflows/record-known-failures.yml", "utf8"), /ref: main/);
  assert.match(readFileSync(".github/workflows/check-scripts.yml", "utf8"), /live-settings-report:[\s\S]*continue-on-error: true/);
  console.log(`OK  all ${real.length} lines of scripts/known-failing-checks.txt carry a failure recorded on main`);
  console.log("\nAll check-runner known-failure checks passed.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
