#!/usr/bin/env node
// Checks for the release queue (deployment protection, owner approval 19 Dec 2026).
// Offline: the decisions in scripts/release/release-logic.mjs with simulated run histories,
// and the shape of the production deploy workflows. Run: node scripts/check-release-queue.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { QUEUED_WITHOUT_GATE, releaseWorkflows } from "./release/config.mjs";
import { loadHistory } from "./release/history.mjs";
import { updateStatus } from "./release/status-comment.mjs";
import {
  GATE_JOB_NAME,
  postDeployWarning,
  safeName,
  statusState,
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

await check("R12 rollout: a legacy failed run still holds, a legacy run cancelled by the old cancel-in-progress doesn't", async () => {
  assert.equal((await gate({ sha: "c3", file: PAGES }, [[PAGES, legacy(1, "b2", "failure")]])).state, "held");
  const cancelledLegacy = run(2, "b2", "cancelled", [job("build", "success"), job("deploy", "cancelled")]);
  assert.equal(classifyRun(cancelledLegacy.run, cancelledLegacy.jobs), "not-started");
  assert.equal((await gate({ sha: "c3", file: PAGES }, [[PAGES, deployed(1, "a1")], [PAGES, cancelledLegacy]])).state, "deploy");
});

await check("R15 the release-paused label stops every release, recovery and watchdog included", async () => {
  for (const override of ["none", "recover", "watchdog"]) {
    const d = await decideGate({ currentRunId: 999, currentSha: "e5", workflowFile: PAGES, override, history: history([[PAGES, deployed(1, "d4")]]), compare, paused: true });
    assert.equal(d.state, "held");
    assert.match(d.reason, /release-paused/);
  }
  const pausedRun = run(5, "e5", "failure", [job(GATE_JOB_NAME, "failure"), job("build", "skipped")]);
  assert.equal(classifyRun(pausedRun.run, pausedRun.jobs), "held", "a paused run never counts as a failed release");
  // After the label is removed, the next release deploys normally (no recovery needed).
  assert.equal((await gate({ sha: "f6", file: PAGES }, [[PAGES, deployed(1, "d4")], [PAGES, pausedRun]])).state, "deploy");
});

await check("R13 a successful automated redeploy (watchdog, health check) does not clear a hold", async () => {
  const entries = history([[WORKER, failedDeploy(1, "c3")], [PAGES, deployed(2, "d4")]]);
  entries[1].automated = true;
  const d = await decideGate({ currentRunId: 999, currentSha: "e5", workflowFile: WORKER, history: entries, compare });
  assert.equal(d.state, "held", "the watchdog's success must not lift the Worker's hold");
  // ...but its deploy still counts as live code for the superseded check.
  const older = await decideGate({ currentRunId: 999, currentSha: "c3", workflowFile: PAGES, override: "recover", history: entries, compare });
  assert.equal(older.state, "superseded");
});

await check("R14 history too long to find the last release: hold (fail safe), unless recovering", async () => {
  const d = await decideGate({ currentRunId: 999, currentSha: "e5", workflowFile: PAGES, history: [], incomplete: [PAGES], compare });
  assert.equal(d.state, "held");
  assert.equal((await decideGate({ currentRunId: 999, currentSha: "e5", workflowFile: PAGES, override: "recover", history: [], incomplete: [PAGES], compare })).state, "deploy");
});

// ---------------------------------------------------------------------------------------------
// History loading against a simulated GitHub API (paging, event filter, early stop, fail safe).
function fakeGitHub(runsByWorkflow, jobsByRun) {
  const calls = [];
  return {
    calls,
    repo: "o/r",
    async get(path) {
      calls.push(path);
      const runs = path.match(/workflows\/([^/]+)\/runs\?.*page=(\d+)/);
      if (runs) {
        const all = runsByWorkflow[runs[1]] || [];
        const page = Number(runs[2]);
        return { workflow_runs: all.slice((page - 1) * 50, page * 50) };
      }
      const jobs = path.match(/runs\/(\d+)\/jobs/);
      if (jobs) return { jobs: jobsByRun[jobs[1]] || [] };
      throw new Error(`unexpected ${path}`);
    },
  };
}
function series(file, specs) {
  // specs newest first: [kind, sha, extra]
  const runs = [];
  const jobs = {};
  specs.forEach(([type, sha, extra = {}], i) => {
    const id = Number(`${file === PAGES ? 1 : 2}${String(i).padStart(4, "0")}`);
    const made = { deployed, failedDeploy, held, superseded }[type](id, sha);
    runs.push({ ...made.run, event: extra.event || "push", triggering_actor: { login: extra.actor || "colin" } });
    jobs[id] = made.jobs;
  });
  return { runs, jobs };
}

await check("H1 a long hold (more held runs than one page) is still found", async () => {
  const pages = series(PAGES, [...Array.from({ length: 75 }, () => ["held", "e5"]), ["failedDeploy", "c3"], ["deployed", "b2"]]);
  const worker = series(WORKER, [["deployed", "b2"]]);
  // The Worker's success is older than the Pages failure.
  worker.runs[0].updated_at = "2026-12-01T00:00:00Z";
  const gh = fakeGitHub({ [PAGES]: pages.runs, [WORKER]: worker.runs }, { ...pages.jobs, ...worker.jobs });
  const { history: h, incomplete } = await loadHistory(gh, { workflows: [PAGES, WORKER], branch: "main", currentRunId: 999, workflowFile: WORKER });
  assert.deepEqual(incomplete, []);
  const d = await decideGate({ currentRunId: 999, currentSha: "f6", workflowFile: WORKER, history: h, incomplete, compare });
  assert.equal(d.state, "held", "the failure 76 runs back still holds");
  assert.ok(gh.calls.some((c) => /page=2/.test(c)), "it read the second page");
});

await check("H2 beyond the search limit: fail safe (hold)", async () => {
  const pages = series(PAGES, Array.from({ length: 120 }, () => ["held", "e5"]));
  const gh = fakeGitHub({ [PAGES]: pages.runs }, pages.jobs);
  const { incomplete } = await loadHistory(gh, { workflows: [PAGES], branch: "main", currentRunId: 999, workflowFile: PAGES, maxPages: 2 });
  assert.deepEqual(incomplete, [PAGES]);
});

await check("H3 stops early, skips other events and the current run, marks automated runs", async () => {
  const pages = series(PAGES, [["deployed", "d4", { event: "workflow_dispatch", actor: "github-actions[bot]" }], ["deployed", "c3", { event: "schedule" }], ["deployed", "b2"], ["failedDeploy", "a1"]]);
  const gh = fakeGitHub({ [PAGES]: pages.runs }, pages.jobs);
  const { history: h } = await loadHistory(gh, { workflows: [PAGES], branch: "main", currentRunId: 999, workflowFile: PAGES });
  assert.deepEqual(h.map((e) => e.run.head_sha), ["d4", "b2"], "schedule run skipped; stopped at the first real, non-automated release");
  assert.equal(h[0].automated, true);
  assert.equal(h[1].automated, false);
});

// ---------------------------------------------------------------------------------------------
await check("T1 status states, including runs that couldn't start and gate errors", () => {
  const r = (conclusion) => ({ status: "completed", conclusion });
  assert.equal(statusState("not-started", r("startup_failure"), []), "start-failed");
  assert.equal(statusState("real", r("success"), []), "deployed");
  assert.equal(statusState("real", r("failure"), []), "failed");
  assert.equal(statusState("superseded", r("success"), []), "superseded");
  assert.equal(statusState("held", r("failure"), [job(GATE_JOB_NAME, "failure")], { state: "held" }), "held");
  assert.equal(statusState("held", r("failure"), [job(GATE_JOB_NAME, "failure")], { state: "paused" }), "paused");
  assert.equal(statusState("held", r("failure"), [job(GATE_JOB_NAME, "failure")], {}), "gate-error", "a failed gate that recorded no decision is an error, not a hold");
  assert.equal(statusState("held", r("failure"), [{ name: "deploy", conclusion: "failure", steps: [{ name: "Release re-check", conclusion: "failure" }] }], { state: "deploying" }), "stopped");
});

await check("T2 status comment: concurrent writers don't lose updates; duplicates are merged", async () => {
  const comments = [];
  let nextId = 1;
  let interfere = 1; // another writer overwrites our first write once
  const gh = {
    repo: "o/r",
    async get(path) {
      if (/\/commits\/[^/]+\/pulls$/.test(path)) return [];
      if (/\/commits\//.test(path)) return { commit: { committer: { date: "2026-12-20T10:00:00Z" } } };
      if (/issues\/7\/comments/.test(path)) return comments.map((c) => ({ ...c }));
      throw new Error(path);
    },
    async post(path, body) { comments.push({ id: nextId++, body: body.body }); },
    async patch(path, body) {
      const id = Number(path.split("/").pop());
      const c = comments.find((x) => x.id === id);
      if (interfere-- > 0) {
        const other = parseStatus(c.body) || emptyStatus("abc");
        other.parts["x.yml"] = { label: "X", state: "deployed", runId: 5, at: "2026-12-20T10:09:00Z" };
        c.body = renderStatus(other); // the other writer's version wins this round
        return;
      }
      c.body = body.body;
    },
    async delete(path) { const id = Number(path.split("/").pop()); comments.splice(comments.findIndex((c) => c.id === id), 1); },
  };
  // Two comments already exist for the commit (two writers created one each).
  const a = emptyStatus("abc"); a.parts["a.yml"] = { label: "A", state: "deploying", runId: 1, at: "2026-12-20T10:01:00Z" };
  const b = emptyStatus("abc"); b.parts["b.yml"] = { label: "B", state: "queued", runId: 2, at: "2026-12-20T10:02:00Z" };
  comments.push({ id: nextId++, body: renderStatus(a) }, { id: nextId++, body: renderStatus(b) });
  const result = await updateStatus(gh, { issue: 7, sha: "abc", sleep: async () => {}, mutate(data) { data.parts["a.yml"] = { label: "A", state: "deployed", runId: 1, at: "2026-12-20T10:05:00Z" }; } });
  assert.equal(result.ok, true);
  assert.equal(comments.length, 1, "the duplicate was folded in and deleted");
  const final = parseStatus(comments[0].body);
  assert.equal(final.parts["a.yml"].state, "deployed", "our change survived the other writer");
  assert.equal(final.parts["x.yml"].state, "deployed", "the other writer's row was kept");

  // Without interference, a duplicate's rows are folded into the kept comment.
  interfere = 0;
  comments.push({ id: nextId++, body: renderStatus(b) });
  await updateStatus(gh, { issue: 7, sha: "abc", sleep: async () => {}, mutate(data) { data.audit = { findings: [] }; } });
  assert.equal(comments.length, 1);
  const merged = parseStatus(comments[0].body);
  assert.equal(merged.parts["b.yml"].state, "queued", "the duplicate's row was kept");
  assert.equal(merged.parts["a.yml"].state, "deployed");
  assert.deepEqual(merged.audit, { findings: [] });
});

await check("T4 a failed non-critical post-deploy step warns but the release counts as deployed", () => {
  const steps = [{ name: "Deploy main worker (reimagined-octo-meme)", conclusion: "success" }, { name: "Resend latest paid confirmation when trigger requests it", conclusion: "success" }, { name: "Non-critical post-deploy warning", conclusion: "success" }];
  const jobs = [job(GATE_JOB_NAME, "success"), job("build", "success"), { name: "deploy", conclusion: "success", steps }];
  const r = { status: "completed", conclusion: "success" };
  assert.equal(classifyRun(r, jobs), "real");
  assert.equal(statusState("real", r, jobs), "deployed");
  assert.equal(postDeployWarning(jobs), true);
  assert.equal(postDeployWarning([{ name: "deploy", steps: [{ name: "Non-critical post-deploy warning", conclusion: "skipped" }] }]), false);
  // In the workflow: both optional steps continue on error, and the warning step names them.
  const text = readFileSync(".github/workflows/deploy-worker.yml", "utf8");
  for (const id of ["seed_fixture", "resend_confirmation"]) assert.match(text, new RegExp(`id: ${id}\\n\\s+continue-on-error: true`));
  assert.match(text, /- name: Non-critical post-deploy warning\n\s+if: \$\{\{ steps\.seed_fixture\.outcome == 'failure' \|\| steps\.resend_confirmation\.outcome == 'failure' \}\}/);
  assert.doesNotMatch(text.slice(text.indexOf("- name: Deploy main worker"), text.indexOf("- name: Check for PAID")), /continue-on-error/, "the deploy itself is never allowed to fail quietly");
});

await check("T3 names from GitHub can't mention people or break code spans in public comments", () => {
  assert.equal(safeName("@colin `x` <b>"), "colin x b");
  const findings = auditCommit({ commit: { sha: "abcdef1", message: "Booking 12345 for someone @someone", author: "@evil`" }, pr: null, prChecks: [] });
  assert.doesNotMatch(findings[0].text, /@|12345|Booking/, "no mention and no commit message text");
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

await check("W1b one list of release workflows; the other Worker-changing workflows wait in the same queue", () => {
  assert.deepEqual(releaseWorkflows({}), ["deploy-pages.yml", "deploy-worker.yml"]);
  for (const text of [pages, worker]) assert.doesNotMatch(text, /RELEASE_WORKFLOWS:/, "production workflows use config.mjs, not their own copy");
  for (const file of QUEUED_WITHOUT_GATE) {
    const text = read(`.github/workflows/${file}`);
    assert.match(text, /\nconcurrency:\n(?:\s*#.*\n)*\s+group: production-release\n\s+queue: max\n/, `${file} waits in the release queue`);
    for (const j of jobsOf(text)) assert.match(j.text, /timeout-minutes: \d+/, `${file}: ${j.name} has a time limit`);
  }
  // Nothing else may join the production queue without being listed.
  for (const file of readdirSync(".github/workflows")) {
    const text = read(`.github/workflows/${file}`);
    if (/group: production-release/.test(text)) assert.ok(releaseWorkflows({}).includes(file) || QUEUED_WITHOUT_GATE.includes(file), `${file} is in the production queue but not listed in config.mjs`);
  }
});

await check("W2 every job has a time limit; the gate runs first and decides", () => {
  for (const [file, text] of [["deploy-pages.yml", pages], ["deploy-worker.yml", worker]]) {
    const jobs = jobsOf(text);
    assert.equal(jobs[0].name, "gate", `${file}: gate is the first job`);
    assert.match(jobs[0].text, new RegExp(`name: ${GATE_JOB_NAME}\\n`), `${file}: the gate job keeps the name the scripts look for`);
    assert.match(jobs[0].text, /STATUS_ISSUE: "1208"/);
    assert.match(jobs[0].text, /issues: write/);
    for (const j of jobs) assert.match(j.text, /timeout-minutes: \d+/, `${file}: ${j.name} has a time limit`);
    const build = jobs.find((j) => j.name === "build");
    assert.match(build.text, /needs: gate\n\s+if: needs\.gate\.outputs\.deploy == 'true'/, `${file}: build waits for the gate`);
    const deploy = jobs.find((j) => j.name === "deploy");
    assert.match(deploy.text, /needs: build/, `${file}: deploy follows build`);
    const recheckAt = deploy.text.indexOf("name: Release re-check\n");
    assert.ok(recheckAt > 0, `${file}: the deploy job re-checks before deploying`);
    assert.match(deploy.text, /RELEASE_RECHECK: "1"\n\s+RELEASE_PAUSE_ISSUE: "1208"/, `${file}: the re-check also honours a pause`);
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
  for (const name of ["Deploy GitHub Pages", "Deploy Cloudflare Worker", "Deploy Private Tours Worker (production, manual)"]) {
    assert.ok(statusWf.includes(`- ${name}\n`), `release-status listens to ${name}`);
  }
  assert.match(read(".github/workflows/deploy-tours-production.yml"), /^name: Deploy Private Tours Worker \(production, manual\)$/m, "the Tours workflow name matches");
  assert.match(pages, /^name: Deploy GitHub Pages$/m);
  assert.match(worker, /^name: Deploy Cloudflare Worker$/m);
  assert.match(read(".github/workflows/restore-worker-email.yml"), /^name: Restore production worker email$/m);
  assert.match(read(".github/workflows/sync-worker-address-secrets.yml"), /^name: Sync worker address secrets$/m);
  for (const text of [statusWf, auditWf]) {
    assert.doesNotMatch(text, /production-release/, "reporting never waits in the release queue");
    assert.doesNotMatch(text, /secrets\./, "reporting uses no secrets");
    assert.doesNotMatch(text, /contents: write|pull-requests: write|actions: write/, "reporting can't change code or runs");
    assert.match(text, /timeout-minutes: \d+/);
  }
});

console.log(`All release queue checks passed (${passed}).`);
