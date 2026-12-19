#!/usr/bin/env node
// Runs when a production deploy workflow finishes (workflow_run). Records the outcome in the
// commit's release status comment on #1208 and, if a release failed, posts one alert there.
//
// Environment: RUN_ID (the finished run), STATUS_ISSUE, RELEASE_LABELS (optional JSON).
import { github } from "./github.mjs";
import { RECOVERY_TEXT, classifyRun, short } from "./release-logic.mjs";
import { partLabel, postAlert, updateStatus } from "./status-comment.mjs";

const gh = github();
const runId = Number(process.env.RUN_ID);
const issue = process.env.STATUS_ISSUE || "";

const run = await gh.get(`/repos/{repo}/actions/runs/${runId}`);
const jobs = await gh.get(`/repos/{repo}/actions/runs/${runId}/jobs?per_page=50`);
const kind = classifyRun(run, jobs.jobs);
const workflowFile = String(run.path || "").split("/").pop();
const label = partLabel(workflowFile);

const state =
  kind === "real" ? (run.conclusion === "success" ? "deployed" : "failed")
  : kind === "held" ? "held"
  : kind === "superseded" ? "superseded"
  : "not-started";

await updateStatus(gh, {
  issue,
  sha: run.head_sha,
  mutate(data) {
    const previous = data.parts[workflowFile] || {};
    data.parts[workflowFile] = {
      label,
      state,
      runId,
      at: run.updated_at,
      note: state === "failed" ? (run.conclusion === "cancelled" ? "stopped: it ran past its time limit or was cancelled." : `ended "${run.conclusion}".`) : previous.note,
    };
  },
});

if (state === "failed") {
  const failedJobs = (jobs.jobs || []).filter((job) => job.conclusion && !["success", "skipped"].includes(job.conclusion)).map((job) => `${job.name} (${job.conclusion})`);
  await postAlert(gh, {
    issue,
    body: [
      `❌ **Release failed: ${label}, commit \`${short(run.head_sha)}\`** ([run ${runId}](${run.html_url})). ${failedJobs.length ? `Failed: ${failedJobs.join(", ")}.` : ""}`,
      "",
      "**The release queue is now on hold.** Later website and Worker releases wait and will not deploy until a recovery release succeeds. The live site and Worker keep running the last successful release.",
      "",
      RECOVERY_TEXT,
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
}

console.log(`${label} run ${runId} (${short(run.head_sha)}): ${state}`);
