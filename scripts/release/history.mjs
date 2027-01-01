// Reads and classifies the finished runs of the release workflows (used by the gate and the status job).
import { classifyRun } from "./release-logic.mjs";

const EVENTS = new Set(["push", "workflow_dispatch"]);
const PER_PAGE = 50;

/**
 * Newest first per workflow. Pages back through history (held runs can pile up during a long
 * hold) until it finds the run that decides the hold and, for `workflowFile`, the last deploy.
 * @returns {Promise<{history: Array, incomplete: string[]}>} `incomplete` lists workflows whose
 *   runs exist but in which no real release was found within `maxPages` (the gate then holds).
 */
export async function loadHistory(gh, { workflows, branch, currentRunId, workflowFile, maxPages = 6 }) {
  const history = [];
  const incomplete = [];
  for (const file of workflows) {
    let foundReal = false;
    let foundDeployed = false;
    let sawRuns = false;
    let done = false;
    for (let page = 1; page <= maxPages && !done; page += 1) {
      const data = await gh.get(`/repos/{repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=${PER_PAGE}&page=${page}`);
      const runs = data.workflow_runs || [];
      for (const run of runs) {
        if (!EVENTS.has(run.event) || run.id === currentRunId) continue;
        sawRuns = true;
        const jobs = await gh.get(`/repos/{repo}/actions/runs/${run.id}/jobs?per_page=50`);
        const kind = classifyRun(run, jobs.jobs);
        history.push({ workflowFile: file, run, kind, automated: isAutomatedRun(run) });
        if (kind === "real") {
          // A successful automated redeploy (site watchdog, health check) doesn't decide the hold.
          if (!(isAutomatedRun(run) && run.conclusion === "success")) foundReal = true;
          if (run.conclusion === "success") foundDeployed = true;
        }
        if (foundReal && (file !== workflowFile || foundDeployed)) {
          done = true;
          break;
        }
      }
      if (runs.length < PER_PAGE) break;
    }
    if (sawRuns && !foundReal) incomplete.push(file);
  }
  return { history, incomplete };
}

/** Runs dispatched by a workflow (site watchdog, daily health check, auto-merge) rather than a person or a merge. */
export function isAutomatedRun(run) {
  return run.event === "workflow_dispatch" && /\[bot\]$/.test(run.triggering_actor?.login || run.actor?.login || "");
}
