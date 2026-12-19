#!/usr/bin/env node
// Checks for the release queue (deployment protection, owner approval 19 Dec 2026).
// Offline: the decisions in scripts/release/release-logic.mjs with simulated run histories,
// and the shape of the production deploy workflows. Run: node scripts/check-release-queue.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GATE_JOB_NAME,
  auditCommit,
  auditOffBranchDeploys,
  classifyRun,
  decideGate,
  emptyStatus,
  parseStatus,
  renderStatus,
} from "./release/release-logic.mjs";

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Simulated GitHub: a linear main branch, runs and their jobs.
const MAIN = ["a1", "b2", "c3", "d4", "e5", "f6"]; // oldest → newest
const compare = async (base, head) => {
  const b = MAIN.indexOf(base);
  const h = MAIN.indexOf(head);
  if (b < 0 || h < 0) return "diverged";
  return h > b ? "ahead" : h < b ? "behind" : "identical";
};
let clock = 0;
const job = (name, conclusion) => ({ name, conclusion });
function run(id, sha, conclusion, jobs) {
  clock += 1;
  return { run: { id, head_sha: sha, status: "completed", conclusion, updated_at: `2026-12-20T10:${String(clock).padStart(2, "0")}:00Z` }, jobs };
}
const deployed = (id, sha) => run(id, sha, "success", [job(GATE_JOB_NAME, "success"), job("build", "success"), job("deploy", "success")]);
const failedDeploy = (id, sha) => run(id, sha, "failure", [job(GATE_JOB_NAME, "success"), job("build", "success"), job("deploy", "failure")]);
const timedOut = (id, sha) => run(id, sha, "cancelled", [job(GATE_JOB_NAME, "success"), job("build", "success"), job("deploy", "cancelled")]);
const held = (id, sha) => run(id, sha, "failure", [job(GATE_JOB_NAME, "failure"), job("build", "skipped"), job("deploy", "skipped")]);
const superseded = (id, sha) => run(id, sha, "success", [job(GATE_JOB_NAME, "success"), job("build", "skipped"), job("deploy", "skipped")]);
const legacy = (id, sha, conclusion) => run(id, sha, conclusion, [job("build", "success"), job("deploy", conclusion === "success" ? "success" : "failure")]);
const cancelledWaiting = (id, sha) => run(id, sha, "cancelled", []);

function history(entries) {
  return entries.map(([workflowFile, { run: r, jobs }]) => ({ workflowFile, run: r, kind: classifyRun(r, jobs) }));
}
const gate = (current, entries, override = "none") =>
  decideGate({ currentRunId: 999, currentSha: current.sha, workflowFile: current.file, override, history: history(entries), compare });
const PAGES = "deploy-pages.yml";
const WORKER = "deploy-worker.yml";

// ---------------------------------------------------------------------------------------------
await check("R1 classification of finished runs", () => {
  assert.equal(classifyRun(deployed(1, "a1").run, deployed(1, "a1").jobs), "real");
  assert.equal(classifyRun(held(2, "a1").run, held(2, "a1").jobs), "held");
  assert.equal(classifyRun(superseded(3, "a1").run, superseded(3, "a1").jobs), "superseded");
  assert.equal(classifyRun(cancelledWaiting(4, "a1").run, []), "not-started");
  assert.equal(classifyRun(legacy(5, "a1", "failure").run, legacy(5, "a1", "failure").jobs), "real", "runs from before the gate still count");
  assert.equal(classifyRun({ status: "in_progress" }, []), "active");
  assert.equal(classifyRun(timedOut(6, "a1").run, timedOut(6, "a1").jobs), "real", "a deploy cancelled by its time limit counts as a failed release");
  // "Re-run failed jobs" on an old release, stopped by the deploy job's re-check: nothing deployed, no hold.
  const stopped = { status: "completed", conclusion: "failure" };
  assert.equal(classifyRun(stopped, [job(GATE_JOB_NAME, "success"), job("build", "success"), { name: "deploy", conclusion: "failure", steps: [{ name: "Release re-check", conclusion: "failure" }, { name: "Deploy", conclusion: "skipped" }] }]), "held");
  assert.equal(classifyRun(stopped, [job(GATE_JOB_NAME, "success"), job("build", "success"), { name: "deploy", conclusion: "failure", steps: [{ name: "Release re-check", conclusion: "success" }, { name: "Deploy", conclusion: "failure" }] }]), "real", "a real deploy failure after a passing re-check still holds");
  // The gate itself cancelled by its time limit: nothing deployed.
  assert.equal(classifyRun({ status: "completed", conclusion: "cancelled" }, [job(GATE_JOB_NAME, "cancelled"), job("build", "skipped")]), "not-started");
});

await check("R2 normal releases deploy in turn", async () => {
  const d = await gate({ sha: "c3", file: PAGES }, [[PAGES, deployed(1, "b2")], [WORKER, deployed(2, "b2")]]);
  assert.equal(d.state, "deploy");
  assert.equal(d.deploy, true);
});

await check("R3 a failed release holds every later release, website and Worker", async () => {
  const entries = [[PAGES, deployed(1, "b2")], [WORKER, failedDeploy(2, "c3")]];
  const p = await gate({ sha: "d4", file: PAGES }, entries);
  const w = await gate({ sha: "d4", file: WORKER }, entries);
  assert.equal(p.state, "held");
  assert.equal(w.state, "held");
  assert.equal(p.deploy, false);
  assert.match(p.reason, /deploy-worker\.yml/);
});

await check("R4 the hold persists through held runs until a recovery release succeeds", async () => {
  const entries = [[PAGES, deployed(1, "b2")], [WORKER, failedDeploy(2, "c3")], [PAGES, held(3, "c3")], [PAGES, held(4, "d4")], [WORKER, held(5, "d4")]];
  assert.equal((await gate({ sha: "e5", file: PAGES }, entries)).state, "held");
  const recovery = await gate({ sha: "e5", file: WORKER }, entries, "recover");
  assert.equal(recovery.state, "deploy");
  assert.match(recovery.reason, /Recovery release/);
  // After the recovery release succeeds, the queue moves again.
  const after = [...entries, [WORKER, deployed(6, "e5")]];
  assert.equal((await gate({ sha: "e5", file: PAGES }, after)).state, "deploy");
  assert.equal((await gate({ sha: "f6", file: WORKER }, after)).state, "deploy");
});

await check("R5 re-running the failed run itself is allowed (its own failure doesn't hold it)", async () => {
  const entries = [[PAGES, deployed(1, "b2")], [WORKER, failedDeploy(999, "c3")]];
  const d = await decideGate({ currentRunId: 999, currentSha: "c3", workflowFile: WORKER, history: history(entries), compare });
  assert.equal(d.state, "deploy");
});

await check("R6 an abandoned deploy (time limit) holds the queue", async () => {
  const entries = [[PAGES, timedOut(1, "b2")]];
  assert.equal((await gate({ sha: "c3", file: WORKER }, entries)).state, "held");
});

await check("R7 older code is never deployed over newer code", async () => {
  const entries = [[PAGES, deployed(1, "d4")]];
  const d = await gate({ sha: "c3", file: PAGES }, entries);
  assert.equal(d.state, "superseded");
  assert.equal(d.deploy, false);
  // Same commit again (a manual redeploy) is fine.
  assert.equal((await gate({ sha: "d4", file: PAGES }, entries)).state, "deploy");
  // The other workflow's newer deploy doesn't supersede this one.
  assert.equal((await gate({ sha: "c3", file: WORKER }, entries)).state, "deploy");
});

await check("R8 superseded and held runs never count as the last release", async () => {
  const entries = [[PAGES, deployed(1, "b2")], [WORKER, deployed(2, "b2")], [PAGES, superseded(3, "a1")], [WORKER, cancelledWaiting(4, "c3")]];
  assert.equal((await gate({ sha: "d4", file: WORKER }, entries)).state, "deploy");
});

await check("R9 a rewritten main branch holds unless recovering", async () => {
  const entries = [[PAGES, deployed(1, "zz")]];
  assert.equal((await gate({ sha: "c3", file: PAGES }, entries)).state, "held");
  assert.equal((await gate({ sha: "c3", file: PAGES }, entries, "recover")).state, "deploy");
});

await check("R10 the site watchdog's emergency redeploy goes through a hold", async () => {
  const entries = [[PAGES, failedDeploy(1, "c3")]];
  const d = await gate({ sha: "d4", file: PAGES }, entries, "watchdog");
  assert.equal(d.state, "deploy");
  assert.match(d.reason, /watchdog/);
  assert.equal((await gate({ sha: "d4", file: PAGES }, entries, "nonsense")).state, "held", "unknown overrides are ignored");
});

await check("R11 first release ever (no history) deploys", async () => {
  assert.equal((await gate({ sha: "a1", file: PAGES }, [])).state, "deploy");
});

await check("R12 legacy failed runs from before the gate also hold (safe rollout)", async () => {
  const entries = [[PAGES, legacy(1, "b2", "failure")]];
  assert.equal((await gate({ sha: "c3", file: PAGES }, entries)).state, "held");
});

// ---------------------------------------------------------------------------------------------
await check("S1 status comment round-trips and shows recovery steps on a hold", () => {
  const data = emptyStatus("c3c3c3c3c3");
  data.pr = { number: 1260, title: "x" };
  data.parts[PAGES] = { label: "Website (GitHub Pages)", state: "deployed", runId: 11, at: "2026-12-20T10:05:00Z" };
  data.parts[WORKER] = { label: "Cloudflare Worker", state: "failed", runId: 12, at: "2026-12-20T10:07:00Z", note: 'ended "failure".' };
  data.audit = { findings: [] };
  const body = renderStatus(data, { repo: "o/r" });
  assert.ok(body.startsWith("<!-- release-status sha=c3c3c3c3c3 -->"));
  assert.deepEqual(parseStatus(body), data);
  assert.match(body, /\| Website \(GitHub Pages\) \| ✅ Deployed \| 10:05 \| \[run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/11\) \|/);
  assert.match(body, /Release hold/);
  assert.match(body, /Process check:\*\* ✓/);
  const ok = renderStatus({ ...data, parts: { [PAGES]: data.parts[PAGES] } });
  assert.doesNotMatch(ok, /Release hold/);
});

await check("S2 status text holds no customer data fields", () => {
  const body = renderStatus({ sha: "a1", pr: { number: 1, title: "t" }, parts: {}, audit: null });
  assert.doesNotMatch(body, /@|customer|email|phone/i);
});

// ---------------------------------------------------------------------------------------------
await check("A1 process check: merge through a PR with passing checks is clean", () => {
  const findings = auditCommit({ commit: { sha: "c3", message: "Merge pull request #1" }, pr: { number: 1 }, prChecks: [{ name: "x", status: "completed", conclusion: "success" }, { name: "y", status: "completed", conclusion: "skipped" }] });
  assert.deepEqual(findings, []);
});

await check("A2 process check: direct push, failing and unfinished checks are flagged", () => {
  const direct = auditCommit({ commit: { sha: "c3c3c3c", message: "hotfix\n\nbody", author: "someone" }, pr: null, prChecks: [] });
  assert.equal(direct[0].severity, "warning");
  assert.match(direct[0].text, /reached main without a pull request/);
  const failing = auditCommit({ commit: { sha: "c3" }, pr: { number: 7 }, prChecks: [{ name: "browser-review", status: "completed", conclusion: "failure" }, { name: "lint", status: "in_progress", conclusion: null }] });
  assert.equal(failing.length, 2);
  assert.match(failing[0].text, /#7 was merged with 1 failing check\(s\): browser-review/);
  assert.match(failing[1].text, /still running: lint/);
});

await check("A3 process check: the two scheduled bots' commits are information, not warnings", () => {
  for (const message of ["chore: daily health check auto-fix", "chore: auto-calibrate airport pricing from daily OTS check"]) {
    const findings = auditCommit({ commit: { sha: "c3", message }, pr: null, prChecks: [] });
    assert.equal(findings[0].severity, "info");
  }
});

await check("A4 process check: production deploy workflows run from another branch are flagged", () => {
  const findings = auditOffBranchDeploys([
    { id: 1, name: "Sync worker address secrets", head_branch: "cursor/fix-site-issues-514b", event: "push", conclusion: "success" },
    { id: 2, name: "Deploy Cloudflare Worker", head_branch: "main", event: "push", conclusion: "success" },
  ]);
  assert.equal(findings.length, 1);
  assert.match(findings[0].text, /cursor\/fix-site-issues-514b/);
});

// ---------------------------------------------------------------------------------------------
// The workflows themselves.
const read = (path) => readFileSync(path, "utf8");
const pages = read(".github/workflows/deploy-pages.yml");
const worker = read(".github/workflows/deploy-worker.yml");
const statusWf = read(".github/workflows/release-status.yml");
const auditWf = read(".github/workflows/release-audit.yml");
const watchdog = read(".github/workflows/site-watchdog.yml");

function jobsOf(text) {
  const body = text.slice(text.indexOf("\njobs:\n"));
  const names = [...body.matchAll(/^ {2}([a-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
  return names.map((name, i) => {
    const start = body.indexOf(`\n  ${name}:`);
    const next = i + 1 < names.length ? body.indexOf(`\n  ${names[i + 1]}:`) : body.length;
    return { name, text: body.slice(start, next) };
  });
}

await check("W1 both production deploy workflows share one queued release group, never cancelling", () => {
  for (const [file, text] of [["deploy-pages.yml", pages], ["deploy-worker.yml", worker]]) {
    const top = text.slice(0, text.indexOf("\njobs:\n"));
    assert.match(top, /\nconcurrency:\n(?:\s*#.*\n)*\s+group: production-release\n\s+queue: max\n/, `${file}: workflow-level production-release group with queue: max`);
    assert.doesNotMatch(text, /cancel-in-progress:\s*true/, `${file}: never cancels`);
  }
});

await check("W2 every job has a time limit; the gate runs first and decides", () => {
  for (const [file, text] of [["deploy-pages.yml", pages], ["deploy-worker.yml", worker]]) {
    const jobs = jobsOf(text);
    assert.equal(jobs[0].name, "gate", `${file}: gate is the first job`);
    assert.match(jobs[0].text, new RegExp(`name: ${GATE_JOB_NAME}\\n`), `${file}: the gate job keeps the name the scripts look for`);
    assert.match(jobs[0].text, /RELEASE_WORKFLOWS: deploy-pages\.yml,deploy-worker\.yml\n/);
    assert.match(jobs[0].text, /STATUS_ISSUE: "1208"/);
    assert.match(jobs[0].text, /issues: write/);
    for (const j of jobs) assert.match(j.text, /timeout-minutes: \d+/, `${file}: ${j.name} has a time limit`);
    const build = jobs.find((j) => j.name === "build");
    assert.match(build.text, /needs: gate\n\s+if: needs\.gate\.outputs\.deploy == 'true'/, `${file}: build waits for the gate`);
    const deploy = jobs.find((j) => j.name === "deploy");
    assert.match(deploy.text, /needs: build/, `${file}: deploy follows build`);
    const recheckAt = deploy.text.indexOf("name: Release re-check\n");
    assert.ok(recheckAt > 0, `${file}: the deploy job re-checks before deploying`);
    assert.match(deploy.text, /RELEASE_RECHECK: "1"/);
    assert.match(deploy.text, /actions: read/, `${file}: the re-check can read run history`);
    const firstDeployStep = Math.min(...["deploy-pages@", "wrangler", "npm ci"].map((t) => deploy.text.indexOf(t)).filter((i) => i >= 0));
    assert.ok(recheckAt < firstDeployStep, `${file}: the re-check comes before any deploy step`);
    assert.match(text, /release_override:\n\s+description:[^\n]+\n\s+type: choice\n\s+options: \[none, recover, watchdog\]\n\s+default: none/, `${file}: recovery input`);
  }
});

await check("W3 deploy steps themselves are untouched: secrets, environment and deploy actions still present", () => {
  assert.match(pages, /uses: actions\/deploy-pages@v4/);
  assert.match(pages, /environment:\n\s+name: github-pages/);
  assert.match(pages, /permissions:\n\s+contents: read\n\s+pages: write\n\s+id-token: write/);
  assert.match(worker, /npm run -s check:golf-release/, "the Worker release checks still run");
  assert.match(worker, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/);
  assert.match(pages, /branches: \[main\]/);
  assert.match(worker, /branches: \[main\]/);
});

await check("W4 the watchdog's redeploy uses the watchdog override", () => {
  assert.match(watchdog, /gh workflow run deploy-pages\.yml --repo "\$GITHUB_REPOSITORY" --ref main -f release_override=watchdog/);
});

await check("W5 status and audit workflows: names match, minimal permissions, never in the release group", () => {
  for (const name of ["Deploy GitHub Pages", "Deploy Cloudflare Worker"]) {
    assert.ok(statusWf.includes(`- ${name}\n`), `release-status listens to ${name}`);
  }
  assert.match(pages, /^name: Deploy GitHub Pages$/m);
  assert.match(worker, /^name: Deploy Cloudflare Worker$/m);
  assert.match(read(".github/workflows/restore-worker-email.yml"), /^name: Restore production worker email$/m);
  assert.match(read(".github/workflows/sync-worker-address-secrets.yml"), /^name: Sync worker address secrets$/m);
  for (const text of [statusWf, auditWf]) {
    assert.doesNotMatch(text, /production-release/, "reporting never waits in the release queue");
    assert.doesNotMatch(text, /secrets\./, "reporting uses no secrets");
    assert.doesNotMatch(text, /contents: write|pull-requests: write|actions: write/, "reporting can't change code or runs");
    assert.match(text, /timeout-minutes: 5/);
  }
});

console.log(`All release queue checks passed (${passed}).`);
