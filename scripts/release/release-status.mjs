#!/usr/bin/env node
// Runs when a production deploy workflow finishes (workflow_run). Records the outcome in the
// commit's release status comment on #1208 and posts one alert there when someone needs to act:
// a failed release (hold on), a run that couldn't start, a gate error, or a hold being cleared
// while another part still has changes waiting.
//
// Environment: RUN_ID (the finished run), STATUS_ISSUE, RELEASE_BRANCH, RELEASE_WORKFLOWS/RELEASE_LABELS (optional).
import { partLabel, releaseWorkflows } from "./config.mjs";
import { github } from "./github.mjs";
import { RECOVERY_TEXT, classifyRun, parseStatus, postDeployWarning, short, statusState } from "./release-logic.mjs";
import { findStatusComment, postAlert, updateStatus } from "./status-comment.mjs";

const gh = github();
const runId = Number(process.env.RUN_ID);
const issue = process.env.STATUS_ISSUE || "";
const branch = process.env.RELEASE_BRANCH || "main";

const run = await gh.get(`/repos/{repo}/actions/runs/${runId}`);
const jobs = (await gh.get(`/repos/{repo}/actions/runs/${runId}/jobs?per_page=50`)).jobs || [];
const kind = classifyRun(run, jobs);
const workflowFile = String(run.path || "").split("/").pop();
const label = partLabel(workflowFile);

const existing = issue ? await findStatusComment(gh, issue, run.head_sha).catch(() => null) : null;
const previous = (existing && parseStatus(existing.body)?.parts?.[workflowFile]) || {};
const state = statusState(kind, run, jobs, previous);

const NOTES = {
  failed: run.conclusion === "cancelled" ? "stopped: it ran past its time limit or was cancelled." : `ended "${run.conclusion}".`,
  "start-failed": "the workflow could not start (usually a workflow file error).",
  stopped: "its deploy job's re-check found newer code live or a hold, so it stopped before deploying.",
  "gate-error": "the release gate could not read GitHub; nothing deployed. Re-run it (\"Re-run all jobs\").",
};

await updateStatus(gh, {
  issue,
  sha: run.head_sha,
  mutate(data) {
    const warning = state === "deployed" && postDeployWarning(jobs) ? "deployed, but a non-critical post-deploy step failed (see the warning on this issue)." : undefined;
    data.parts[workflowFile] = { label, state, runId, at: run.updated_at, note: warning || NOTES[state] || previous.note };
  },
});

const link = `[run ${runId}](${run.html_url})`;
if (state === "failed") {
  const failedJobs = jobs.filter((job) => job.conclusion && !["success", "skipped"].includes(job.conclusion)).map((job) => `${job.name} (${job.conclusion})`);
  await postAlert(gh, {
    issue,
    body: [
      `❌ **Release failed: ${label}, commit \`${short(run.head_sha)}\`** (${link}). ${failedJobs.length ? `Failed: ${failedJobs.join(", ")}.` : ""}`,
      "",
      "**The release queue is now on hold.** Later website and Worker releases will not deploy until a recovery release succeeds. What is live stays as it was after the last successful deploy.",
      "",
      RECOVERY_TEXT,
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
} else if (state === "start-failed" || state === "gate-error") {
  await postAlert(gh, {
    issue,
    body: [
      `⚠️ **Release not deployed: ${label}, commit \`${short(run.head_sha)}\`** (${link}): ${NOTES[state]}`,
      "",
      "This is not a release hold, but this commit is not live for this part until it is re-run or a later release deploys.",
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
}

if (state === "deployed" && postDeployWarning(jobs)) {
  await postAlert(gh, {
    issue,
    body: [
      `⚠️ **Deployed with a warning: ${label}, commit \`${short(run.head_sha)}\`** (${link}).`,
      "",
      "A non-critical step after the deploy failed (the test-fixture seeding or the paid-confirmation resend; the run's warnings say which). The release itself succeeded and the queue is **not** on hold, but someone should check that step.",
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
}

if (state === "deployed" && /clears the hold/.test(previous.note || "")) {
  // A recovery release cleared the hold. Remind about any other part whose latest run was held.
  const waiting = [];
  for (const file of releaseWorkflows()) {
    if (file === workflowFile) continue;
    const data = await gh.get(`/repos/{repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=1`);
    const last = data.workflow_runs?.[0];
    if (!last) continue;
    const lastJobs = (await gh.get(`/repos/{repo}/actions/runs/${last.id}/jobs?per_page=50`)).jobs || [];
    if (classifyRun(last, lastJobs) !== "held") continue;
    // Its next run may already be waiting in the queue (for example the other half of the same
    // recovery): then nothing needs doing.
    const open = await gh.get(`/repos/{repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&per_page=10`);
    if ((open.workflow_runs || []).some((item) => item.status !== "completed" && item.id > last.id)) continue;
    waiting.push(`${partLabel(file)} (last run ${last.id} was held, commit \`${short(last.head_sha)}\`)`);
  }
  await postAlert(gh, {
    issue,
    body: [
      `✅ **Release hold cleared** by the recovery release of ${label}, commit \`${short(run.head_sha)}\` (${link}).`,
      "",
      waiting.length
        ? `Still to deploy: ${waiting.join("; ")}. Run a recovery release for it on \`main\` (needs Colin's approval), or it goes live with the next merge that changes it.`
        : "No other release part was left held.",
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
}

console.log(`${label} run ${runId} (${short(run.head_sha)}): ${state}`);
