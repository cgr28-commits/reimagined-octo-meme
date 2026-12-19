#!/usr/bin/env node
// Release gate: the first job of every production deploy workflow.
// Decides whether this run deploys, is held (an earlier release failed) or is superseded
// (newer code is already live). Writes `deploy=true|false` to the job outputs.
// Exit code 1 means "held": the run shows red and nothing deploys.
//
// Environment (set in the workflow):
//   RELEASE_WORKFLOWS  comma-separated workflow file names that make up a release
//   RELEASE_BRANCH     the release branch (main)
//   RELEASE_OVERRIDE   none | recover | watchdog (workflow_dispatch input)
//   STATUS_ISSUE       coordination issue number for the status comment (1208); empty to skip
//   RELEASE_RECHECK    "1" in the deploy job itself: re-checks just before deploying and fails
//                      the job (without updating #1208) if the release may no longer deploy. This
//                      covers "Re-run failed jobs", which re-runs a failed deploy job without its gate.
import { github, setOutput, summary } from "./github.mjs";
import { classifyRun, decideGate } from "./release-logic.mjs";
import { partLabel, updateStatus } from "./status-comment.mjs";

const env = process.env;
const workflowFile = (env.GITHUB_WORKFLOW_REF || "").split("@")[0].split("/").pop();
const workflows = (env.RELEASE_WORKFLOWS || "").split(",").map((name) => name.trim()).filter(Boolean);
const branch = env.RELEASE_BRANCH || "main";
const override = ["recover", "watchdog"].includes(env.RELEASE_OVERRIDE) ? env.RELEASE_OVERRIDE : "none";
const currentRunId = Number(env.GITHUB_RUN_ID);
const currentSha = env.GITHUB_SHA;
const issue = env.STATUS_ISSUE || "";
const recheck = env.RELEASE_RECHECK === "1";

if (!workflowFile || !workflows.includes(workflowFile)) {
  console.log(`::error::Release gate: this workflow (${workflowFile || "unknown"}) is not listed in RELEASE_WORKFLOWS (${workflows.join(", ")}).`);
  process.exit(1);
}
if ((env.GITHUB_REF_NAME || branch) !== branch) {
  console.log(`::error::Release gate: production deploys only run from ${branch}, not ${env.GITHUB_REF_NAME}.`);
  await setOutput("deploy", "false");
  process.exit(1);
}

const gh = github();

/** Finished runs of every release workflow, newest first, classified; stops early per workflow. */
async function loadHistory() {
  const history = [];
  for (const file of workflows) {
    const data = await gh.get(`/repos/{repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=20`);
    const runs = (data.workflow_runs || []).filter((run) => ["push", "workflow_dispatch"].includes(run.event));
    let foundReal = false;
    let foundDeployed = false;
    for (const run of runs) {
      if (run.id === currentRunId) continue;
      const jobs = await gh.get(`/repos/{repo}/actions/runs/${run.id}/jobs?per_page=50`);
      const kind = classifyRun(run, jobs.jobs);
      history.push({ workflowFile: file, run, kind });
      if (kind === "real") {
        foundReal = true;
        if (run.conclusion === "success") foundDeployed = true;
      }
      // The newest real run decides the hold; this workflow also needs its newest successful deploy.
      if (foundReal && (file !== workflowFile || foundDeployed)) break;
    }
  }
  return history;
}

async function compare(base, head) {
  const result = await gh.get(`/repos/{repo}/compare/${base}...${head}`);
  return result.status;
}

let decision;
try {
  decision = await decideGate({ currentRunId, currentSha, workflowFile, override, history: await loadHistory(), compare });
} catch (error) {
  // If GitHub can't be read, fail safe: do not deploy blind. The run shows red; re-run it.
  console.log(`::error::Release gate could not check the release history: ${error.message}`);
  await setOutput("deploy", "false");
  process.exit(1);
}

const label = partLabel(workflowFile);
console.log(`${decision.state.toUpperCase()}: ${decision.reason}`);
if (recheck) {
  if (decision.deploy) process.exit(0);
  console.log(`::error::Deploy stopped by the release re-check: ${decision.reason} If this was "Re-run failed jobs" on an old release, use "Re-run all jobs" or a recovery release on main instead.`);
  process.exit(1);
}
await summary(`### Release gate: ${decision.state}\n\n${decision.reason}\n`);
await setOutput("deploy", decision.deploy ? "true" : "false");
await setOutput("state", decision.state);

const now = new Date().toISOString();
await updateStatus(gh, {
  issue,
  sha: currentSha,
  mutate(data) {
    data.parts[workflowFile] = {
      label,
      state: decision.deploy ? "deploying" : decision.state,
      runId: currentRunId,
      at: now,
      note: decision.deploy ? (override !== "none" ? decision.reason : undefined) : decision.reason,
    };
  },
});

// A held run fails on purpose (red in Actions; nothing deployed). The alert for the hold itself
// was posted when the release failed (release-status.mjs), so held runs only update their own
// status comment instead of posting again.
if (decision.state === "held") {
  console.log(`::error::${decision.reason}`);
  process.exit(1);
}
