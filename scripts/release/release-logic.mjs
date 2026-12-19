// Release protection: the decisions, with no network access, so they can be tested offline.
// Colin's approval, 19 Dec 2026: queue production deploys instead of cancelling them, hold the
// queue after a failed release, report on #1208 and flag merges that skip the agreed process.
//
// The production deploy workflows share one GitHub Actions concurrency group with `queue: max`,
// so only one runs at a time and later ones wait (first in, first out, up to 100). Each starts
// with a "Release gate" job that calls decideGate() below.

export const GATE_JOB_NAME = "Release gate";
export const RECHECK_STEP_NAME = "Release re-check";

const FAILED = new Set(["failure", "cancelled", "timed_out", "startup_failure", "action_required", "stale"]);

/**
 * What a finished run of a release workflow means for later releases.
 *  - "real":        it tried to deploy (or is from before the gate existed). Its conclusion counts.
 *  - "held":        the gate or the deploy job's re-check stopped it (release hold, superseded on
 *                   re-run, or the check itself failed). Nothing deployed.
 *  - "superseded":  the gate skipped it because newer code was already live. Nothing deployed.
 *  - "not-started": cancelled while waiting in the queue, before any job ran. Nothing deployed.
 *  - "active":      still waiting or running.
 */
export function classifyRun(run, jobs) {
  if (!run || run.status !== "completed") return "active";
  const list = Array.isArray(jobs) ? jobs : [];
  const gate = list.find((job) => job.name === GATE_JOB_NAME);
  const others = list.filter((job) => job.name !== GATE_JOB_NAME);
  const ran = (job) => job.conclusion && job.conclusion !== "skipped";
  if (!gate) return others.some(ran) ? "real" : "not-started";
  if (gate.conclusion === "failure") return "held";
  // The deploy job's own re-check stopped it (for example "Re-run failed jobs" on an old release):
  // nothing deployed, so it doesn't count as a failed release.
  const stoppedByRecheck = others.some((job) => (job.steps || []).some((step) => step.name === RECHECK_STEP_NAME && step.conclusion === "failure"));
  if (stoppedByRecheck) return "held";
  if (gate.conclusion !== "success") return "not-started";
  return others.some(ran) ? "real" : "superseded";
}

/** Latest first, by when the run finished. */
export function byFinishedDesc(a, b) {
  return String(b.updated_at).localeCompare(String(a.updated_at)) || b.id - a.id;
}

/**
 * Decide whether this run may deploy.
 * @param {object} input
 * @param {number} input.currentRunId
 * @param {string} input.currentSha
 * @param {string} input.workflowFile   this workflow's file name
 * @param {string} input.override       "none" | "recover" | "watchdog"
 * @param {Array<{workflowFile:string, run:object, kind:string}>} input.history finished runs of every release workflow on the release branch
 * @param {(base:string, head:string) => Promise<string>} input.compare  GitHub compare status of head relative to base: "ahead" | "behind" | "identical" | "diverged"
 * @returns {Promise<{deploy:boolean, state:"deploy"|"held"|"superseded", reason:string, blocking?:object, lastDeployed?:object}>}
 */
export async function decideGate({ currentRunId, currentSha, workflowFile, override = "none", history, compare }) {
  const others = (history || []).filter((entry) => entry.run.id !== currentRunId);

  // 1. Release hold: the most recent release that actually tried to deploy, of ANY release
  //    workflow (website or Worker), must have succeeded.
  const lastReal = others.filter((entry) => entry.kind === "real").sort((a, b) => byFinishedDesc(a.run, b.run))[0];
  const overriding = override === "recover" || override === "watchdog";
  if (lastReal && FAILED.has(lastReal.run.conclusion) && !overriding) {
    return {
      deploy: false,
      state: "held",
      blocking: lastReal,
      reason: `Release hold: the last release (${lastReal.workflowFile}, run ${lastReal.run.id}, commit ${short(lastReal.run.head_sha)}) ended "${lastReal.run.conclusion}". Nothing more deploys until a recovery release succeeds.`,
    };
  }

  // 2. Never deploy older code over newer code. The queue is first in, first out, but GitHub
  //    does not guarantee the order, so check what this workflow last deployed.
  const lastDeployed = others
    .filter((entry) => entry.workflowFile === workflowFile && entry.kind === "real" && entry.run.conclusion === "success")
    .sort((a, b) => byFinishedDesc(a.run, b.run))[0];
  if (lastDeployed && lastDeployed.run.head_sha && lastDeployed.run.head_sha !== currentSha) {
    const status = await compare(currentSha, lastDeployed.run.head_sha);
    if (status === "ahead") {
      return {
        deploy: false,
        state: "superseded",
        lastDeployed,
        reason: `Superseded: newer code (${short(lastDeployed.run.head_sha)}) is already live from run ${lastDeployed.run.id}, so ${short(currentSha)} is not deployed over it.`,
      };
    }
    if (status === "diverged" && !overriding) {
      return {
        deploy: false,
        state: "held",
        blocking: lastDeployed,
        reason: `Release hold: ${short(currentSha)} and the live code ${short(lastDeployed.run.head_sha)} have diverged (was the release branch rewritten?). Recover deliberately.`,
      };
    }
  }

  const note = overriding && lastReal && FAILED.has(lastReal.run.conclusion)
    ? ` ${override === "watchdog" ? "Site watchdog emergency redeploy" : "Recovery release"}: clears the hold left by run ${lastReal.run.id} if it succeeds.`
    : "";
  return { deploy: true, state: "deploy", lastDeployed, reason: `Clear to deploy ${short(currentSha)}.${note}` };
}

export function short(sha) {
  return String(sha || "").slice(0, 7);
}

// ---------------------------------------------------------------------------------------------
// Status comment on the coordination issue: one comment per released commit, updated in place.

export const STATUS_MARKER = "<!-- release-status";

const STATE_TEXT = {
  queued: "⏳ Waiting in the release queue",
  deploying: "🚀 Deploying",
  deployed: "✅ Deployed",
  failed: "❌ Failed: release hold is on",
  held: "⏸️ Held: an earlier release failed, nothing deployed",
  superseded: "↷ Skipped: newer code already live",
  "not-started": "⊘ Cancelled before it started",
};

export function emptyStatus(sha) {
  return { sha, pr: null, parts: {}, audit: null };
}

export function parseStatus(body) {
  const match = String(body || "").match(/<!-- release-data (\{[\s\S]*?\}) -->/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function renderStatus(data, { repo } = {}) {
  const runUrl = (id) => (repo && id ? `https://github.com/${repo}/actions/runs/${id}` : "");
  const lines = [];
  lines.push(`${STATUS_MARKER} sha=${data.sha} -->`);
  const pr = data.pr ? ` from #${data.pr.number}` : " (no pull request found)";
  lines.push(`**Release \`${short(data.sha)}\`${pr}**: updated automatically by the release queue.`);
  lines.push("");
  lines.push("| Part | State | When (UTC) | Run |");
  lines.push("|---|---|---|---|");
  const order = Object.keys(data.parts).sort();
  for (const key of order) {
    const part = data.parts[key];
    const url = runUrl(part.runId);
    lines.push(`| ${part.label} | ${STATE_TEXT[part.state] || part.state} | ${part.at ? part.at.slice(11, 16) : ""} | ${url ? `[run](${url})` : ""} |`);
  }
  if (!order.length) lines.push("| (none yet) | | | |");
  const notes = order.map((key) => data.parts[key]).filter((part) => part.note).map((part) => `- ${part.label}: ${part.note}`);
  if (notes.length) {
    lines.push("");
    lines.push(...notes);
  }
  if (data.audit) {
    lines.push("");
    lines.push(data.audit.findings.length
      ? `**Process check:** ⚠️ ${data.audit.findings.length} finding(s), posted separately on this issue.`
      : "**Process check:** ✓ merged through a pull request with its checks passing.");
  }
  if (Object.values(data.parts).some((part) => part.state === "failed" || part.state === "held")) {
    lines.push("");
    lines.push(RECOVERY_TEXT);
  }
  lines.push("");
  lines.push(`<!-- release-data ${JSON.stringify(data)} -->`);
  return lines.join("\n");
}

export const RECOVERY_TEXT = [
  "**Release hold. To recover (needs Colin's approval, like any deploy):** fix the cause, then either",
  "re-run the failed run (\"Re-run all jobs\"), or run each held workflow on `main` from Actions with",
  "`release_override = recover` (for example `gh workflow run deploy-worker.yml --ref main -f release_override=recover`,",
  "then the same for `deploy-pages.yml`). The first successful release clears the hold; the waiting releases then continue.",
].join(" ");

// ---------------------------------------------------------------------------------------------
// Process audit: merges that skip the agreed process.

/** Commits that scheduled jobs push to main by design (they deploy with the next release). */
export const KNOWN_AUTOMATED_COMMITS = [
  /^chore: daily health check auto-fix/,
  /^chore: auto-calibrate airport pricing from daily OTS check/,
];

/**
 * @param {object} input
 * @param {{sha:string, message:string, author:string}} input.commit  a first-parent commit on main
 * @param {object|null} input.pr          the merged pull request whose merge commit this is, if any
 * @param {Array<{name:string, conclusion:string|null, status:string}>} input.prChecks  check runs on the PR's head commit
 * @returns {Array<{severity:"warning"|"info", text:string}>}
 */
export function auditCommit({ commit, pr, prChecks, branch = "main" }) {
  const findings = [];
  const firstLine = String(commit.message || "").split("\n")[0];
  if (!pr) {
    if (KNOWN_AUTOMATED_COMMITS.some((re) => re.test(firstLine))) {
      findings.push({ severity: "info", text: `Automated commit \`${short(commit.sha)}\` ("${firstLine}") went straight to main by design; it goes live with the next release.` });
    } else {
      findings.push({ severity: "warning", text: `\`${short(commit.sha)}\` reached ${branch} without a pull request ("${firstLine.slice(0, 80)}", by ${commit.author || "unknown"}).` });
    }
    return findings;
  }
  const bad = (prChecks || []).filter((check) => check.status === "completed" && FAILED.has(check.conclusion));
  const pending = (prChecks || []).filter((check) => check.status !== "completed");
  if (bad.length) {
    findings.push({ severity: "warning", text: `#${pr.number} was merged with ${bad.length} failing check(s): ${bad.slice(0, 6).map((check) => check.name).join(", ")}${bad.length > 6 ? ", …" : ""}.` });
  }
  if (pending.length) {
    findings.push({ severity: "warning", text: `#${pr.number} was merged while ${pending.length} check(s) were still running: ${pending.slice(0, 6).map((check) => check.name).join(", ")}${pending.length > 6 ? ", …" : ""}.` });
  }
  return findings;
}

/** Production-capable deploy runs that did not come from the release branch. */
export function auditOffBranchDeploys(runs, { releaseBranch = "main" } = {}) {
  return (runs || [])
    .filter((run) => run.head_branch !== releaseBranch)
    .map((run) => ({
      severity: "warning",
      text: `Production deploy workflow "${run.name}" ran from branch \`${run.head_branch}\` (run ${run.id}, ${run.event}, ${run.conclusion || run.status}). Production deploys should only come from \`${releaseBranch}\` through the release queue.`,
    }));
}
