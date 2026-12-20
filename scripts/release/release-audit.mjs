#!/usr/bin/env node
// Process audit. Flags changes that reached production outside the agreed process.
//
// Modes (AUDIT_MODE):
//   push      on every push to main: checks the new first-parent commits (merged through a
//             pull request, checks passing) and marks the release as queued in its status comment.
//   schedule  daily: re-checks the last 26 hours of main, which also catches commits that
//             scheduled jobs push with the workflow token (those pushes start no workflows).
//   deploy    when a production-capable deploy workflow finishes on a branch other than main.
//
// Posts on the coordination issue only when there is something to report.
import { readFileSync } from "node:fs";
import { github } from "./github.mjs";
import { releaseWorkflows } from "./config.mjs";
import { auditCommit, auditOffBranchDeploys, short } from "./release-logic.mjs";
import { findPullRequest, findStatusComment, partLabel, postAlert, updateStatus } from "./status-comment.mjs";
import { parseStatus } from "./release-logic.mjs";

const env = process.env;
const gh = github();
const mode = env.AUDIT_MODE || "push";
const branch = env.RELEASE_BRANCH || "main";
const issue = env.STATUS_ISSUE || "";
const workflows = releaseWorkflows(env);

/** The workflow behind a check, from its details link (…/actions/runs/<id>/job/…), filled in below. */
const runNames = new Map();
function suiteName(check) {
  const id = String(check.details_url || "").match(/actions\/runs\/(\d+)/)?.[1];
  return (id && runNames.get(id)) || "workflow";
}

async function latestCheckRuns(sha) {
  const all = [];
  for (let page = 1; page <= 5; page += 1) {
    const data = await gh.get(`/repos/{repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    all.push(...(data.check_runs || []));
    if ((data.check_runs || []).length < 100) break;
  }
  // A re-run makes a new check run with the same name in the same check suite: only the latest
  // counts. Different workflows can share a job name ("validate"), so the suite is part of the key.
  const latest = new Map();
  for (const check of all) {
    const key = `${check.check_suite?.id || ""}:${check.name}`;
    const prev = latest.get(key);
    if (!prev || String(check.started_at) > String(prev.started_at)) latest.set(key, check);
  }
  for (const check of latest.values()) {
    const id = String(check.details_url || "").match(/actions\/runs\/(\d+)/)?.[1];
    if (id && !runNames.has(id) && check.conclusion && !["success", "skipped", "neutral"].includes(check.conclusion)) {
      runNames.set(id, (await gh.get(`/repos/{repo}/actions/runs/${id}`).catch(() => ({}))).name || "workflow");
    }
  }
  return [...latest.values()].map((check) => ({ ...check, name: check.app?.slug === "github-actions" ? `${check.name} (${suiteName(check)})` : check.name }));
}

/** First-parent commits on main, newest first, from `head` back to (not including) `stopAt` or `since`. */
async function firstParentCommits(head, { stopAt = null, since = null, max = 30 } = {}) {
  const commits = [];
  let sha = head;
  while (sha && commits.length < max) {
    if (stopAt && sha === stopAt) break;
    const commit = await gh.get(`/repos/{repo}/commits/${sha}`);
    if (since && new Date(commit.commit.committer.date) < since) break;
    commits.push({ sha: commit.sha, message: commit.commit.message, author: commit.author?.login || commit.commit.author?.name || "" });
    sha = commit.parents?.[0]?.sha || null;
  }
  return commits;
}

/** GitHub links a merge commit to its pull request a little after the push: ask a few times. */
async function pullRequestFor(sha) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const pr = await findPullRequest(gh, sha);
    if (pr) return pr;
    if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, attempt * 10000));
  }
  return null;
}

async function auditCommits(commits) {
  const results = [];
  for (const commit of commits) {
    const pr = await pullRequestFor(commit.sha);
    const prChecks = pr?.headSha ? await latestCheckRuns(pr.headSha) : [];
    results.push({ commit, pr, findings: auditCommit({ commit, pr, prChecks, branch }) });
  }
  return results;
}

async function report(results) {
  const warnings = results.flatMap((result) => result.findings.filter((finding) => finding.severity === "warning"));
  const infos = results.flatMap((result) => result.findings.filter((finding) => finding.severity === "info"));
  for (const finding of [...warnings, ...infos]) console.log(`${finding.severity === "warning" ? "::warning::" : ""}${finding.text}`);
  if (!warnings.length) return;
  await postAlert(gh, {
    issue,
    body: [
      `⚠️ **Release process check (${mode})**: ${warnings.length} finding(s).`,
      "",
      ...warnings.map((finding) => `- ${finding.text}`),
      "",
      "Nothing was blocked or rolled back by this check; it reports only. Colin decides what, if anything, to do.",
      "",
      "_Posted by the release queue_",
    ].join("\n"),
  });
}

if (mode === "push") {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const before = /^0+$/.test(event.before || "") ? null : event.before;
  const commits = await firstParentCommits(env.GITHUB_SHA, { stopAt: before, max: 20 });
  const results = await auditCommits(commits);
  await report(results);

  // Mark this release as waiting in the queue (the deploy runs start a few seconds after the push).
  await new Promise((resolve) => setTimeout(resolve, 20000));
  const waiting = [];
  for (const file of workflows) {
    const data = await gh.get(`/repos/{repo}/actions/workflows/${file}/runs?head_sha=${env.GITHUB_SHA}&per_page=5`);
    const run = (data.workflow_runs || []).find((item) => item.status !== "completed");
    if (run) waiting.push({ file, run });
  }
  const own = results.find((result) => result.commit.sha === env.GITHUB_SHA);
  await updateStatus(gh, {
    issue,
    sha: env.GITHUB_SHA,
    mutate(data) {
      for (const { file, run } of waiting) {
        if (!data.parts[file]) data.parts[file] = { label: partLabel(file), state: "queued", runId: run.id, at: run.created_at };
      }
      data.audit = { findings: (own?.findings || []).filter((finding) => finding.severity === "warning").map((finding) => finding.text) };
    },
  });
} else if (mode === "schedule") {
  const since = new Date(Date.now() - 26 * 60 * 60 * 1000);
  const head = (await gh.get(`/repos/{repo}/branches/${branch}`)).commit.sha;
  const commits = await firstParentCommits(head, { since, max: 50 });
  // Commits already checked on their own push carry the result in their status comment: skip
  // those. This pass is for commits that started no workflow: pushes and merges made with the
  // workflow token (scheduled jobs, the Cursor auto-merge workflow if it is switched back on).
  const unaudited = [];
  for (const commit of commits) {
    const status = issue ? await findStatusComment(gh, issue, commit.sha).catch(() => null) : null;
    if (status && parseStatus(status.body)?.audit) continue;
    unaudited.push(commit);
  }
  const results = await auditCommits(unaudited);
  await report(results);
  // Record what was reported, so tomorrow's pass (its window overlaps by two hours) doesn't repeat it.
  for (const result of results) {
    const warnings = result.findings.filter((finding) => finding.severity === "warning").map((finding) => finding.text);
    if (warnings.length) await updateStatus(gh, { issue, sha: result.commit.sha, mutate(data) { data.audit = { findings: warnings }; } });
  }
} else if (mode === "deploy") {
  const run = await gh.get(`/repos/{repo}/actions/runs/${env.RUN_ID}`);
  const findings = auditOffBranchDeploys([run], { releaseBranch: branch });
  await report([{ commit: { sha: run.head_sha }, findings }]);
} else {
  console.log(`::error::Unknown AUDIT_MODE ${mode}`);
  process.exit(1);
}
console.log(`Release audit (${mode}) done${mode === "push" ? ` for ${short(env.GITHUB_SHA)}` : ""}.`);
