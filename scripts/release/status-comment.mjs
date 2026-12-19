// One status comment per released commit on the coordination issue (#1208), edited in place.
import { STATUS_MARKER, emptyStatus, parseStatus, renderStatus } from "./release-logic.mjs";

export async function findPullRequest(gh, sha) {
  try {
    const pulls = await gh.get(`/repos/{repo}/commits/${sha}/pulls`);
    const merged = (pulls || []).filter((pr) => pr.merged_at);
    const exact = merged.find((pr) => pr.merge_commit_sha === sha);
    const pr = exact || null;
    return pr ? { number: pr.number, title: pr.title, mergedBy: pr.merged_by?.login || null, headSha: pr.head?.sha || null } : null;
  } catch {
    return null;
  }
}

export async function findStatusComment(gh, issue, sha) {
  let since = "";
  try {
    const commit = await gh.get(`/repos/{repo}/commits/${sha}`);
    const date = new Date(commit.commit.committer.date);
    since = new Date(date.getTime() - 60 * 60 * 1000).toISOString();
  } catch {
    since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  }
  const marker = `${STATUS_MARKER} sha=${sha} -->`;
  for (let page = 1; page <= 10; page += 1) {
    const comments = await gh.get(`/repos/{repo}/issues/${issue}/comments?since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
    const found = (comments || []).find((comment) => String(comment.body || "").startsWith(marker));
    if (found) return found;
    if (!comments || comments.length < 100) break;
  }
  return null;
}

/**
 * Read the commit's status comment (creating it if needed), apply `mutate`, and save it.
 * Never throws: status reporting must not stop a deploy.
 */
export async function updateStatus(gh, { issue, sha, mutate }) {
  if (!issue) return { ok: false, reason: "no issue configured" };
  try {
    const existing = await findStatusComment(gh, issue, sha);
    const data = (existing && parseStatus(existing.body)) || emptyStatus(sha);
    if (!data.pr) data.pr = await findPullRequest(gh, sha);
    mutate(data);
    const body = renderStatus(data, { repo: gh.repo });
    if (existing) await gh.patch(`/repos/{repo}/issues/comments/${existing.id}`, { body });
    else await gh.post(`/repos/{repo}/issues/${issue}/comments`, { body });
    return { ok: true };
  } catch (error) {
    console.log(`::warning::Could not update the release status on #${issue}: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

export async function postAlert(gh, { issue, body }) {
  if (!issue) return;
  try {
    await gh.post(`/repos/{repo}/issues/${issue}/comments`, { body });
  } catch (error) {
    console.log(`::warning::Could not post the release alert on #${issue}: ${error.message}`);
  }
}

export function partLabel(workflowFile) {
  const labels = safeJson(process.env.RELEASE_LABELS) || {
    "deploy-pages.yml": "Website (GitHub Pages)",
    "deploy-worker.yml": "Cloudflare Worker",
  };
  return labels[workflowFile] || workflowFile;
}

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
