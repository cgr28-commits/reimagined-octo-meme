// One status comment per released commit on the coordination issue (#1208), edited in place.
import { STATUS_MARKER, emptyStatus, parseStatus, renderStatus } from "./release-logic.mjs";

export async function findPullRequest(gh, sha) {
  try {
    const pulls = await gh.get(`/repos/{repo}/commits/${sha}/pulls`);
    const merged = (pulls || []).filter((pr) => pr.merged_at);
    // The merge commit of a merge or squash; for a rebase merge, any merged PR containing the commit.
    const pr = merged.find((item) => item.merge_commit_sha === sha) || merged[0] || null;
    return pr ? { number: pr.number, title: pr.title, mergedBy: pr.merged_by?.login || null, headSha: pr.head?.sha || null } : null;
  } catch {
    return null;
  }
}

export async function findStatusComment(gh, issue, sha) {
  return (await findStatusComments(gh, issue, sha))[0] || null;
}

/** Every status comment for the commit, oldest first (two writers may both have created one). */
async function findStatusComments(gh, issue, sha) {
  let since = "";
  try {
    const commit = await gh.get(`/repos/{repo}/commits/${sha}`);
    const date = new Date(commit.commit.committer.date);
    since = new Date(date.getTime() - 60 * 60 * 1000).toISOString();
  } catch {
    since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  }
  const marker = `${STATUS_MARKER} sha=${sha} -->`;
  const found = [];
  for (let page = 1; page <= 10; page += 1) {
    const comments = await gh.get(`/repos/{repo}/issues/${issue}/comments?since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
    found.push(...(comments || []).filter((comment) => String(comment.body || "").startsWith(marker)));
    if (!comments || comments.length < 100) break;
  }
  return found.sort((a, b) => a.id - b.id);
}

/**
 * Read the commit's status comment (creating it if needed), apply `mutate`, and save it.
 * Never throws: status reporting must not stop a deploy.
 */
export async function updateStatus(gh, { issue, sha, mutate, attempts = 4, sleep = defaultSleep }) {
  if (!issue) return { ok: false, reason: "no issue configured" };
  try {
    // The gate, the status job and the process check can write at nearly the same moment. Each
    // writer re-reads after writing and tries again if its change was overwritten.
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let comments = await findStatusComments(gh, issue, sha);
      // Two writers both created a comment: keep the oldest, fold the others in, delete them.
      const [keep, ...extra] = comments;
      const data = (keep && parseStatus(keep.body)) || emptyStatus(sha);
      for (const comment of extra) {
        const other = parseStatus(comment.body);
        if (other) {
          for (const [key, part] of Object.entries(other.parts || {})) if (!data.parts[key] || String(part.at) > String(data.parts[key].at)) data.parts[key] = part;
          if (other.audit && !data.audit) data.audit = other.audit;
        }
        await gh.delete(`/repos/{repo}/issues/comments/${comment.id}`).catch(() => undefined);
      }
      if (!data.pr) data.pr = await findPullRequest(gh, sha);
      mutate(data);
      const want = JSON.stringify(data);
      const body = renderStatus(data, { repo: gh.repo });
      if (keep) await gh.patch(`/repos/{repo}/issues/comments/${keep.id}`, { body });
      else await gh.post(`/repos/{repo}/issues/${issue}/comments`, { body });
      // Check what is there now; done if our change survived (another writer's later change is fine).
      await sleep(1000 + Math.floor(Math.random() * 2000));
      comments = await findStatusComments(gh, issue, sha);
      const now = comments.length === 1 ? parseStatus(comments[0].body) : null;
      if (now && containsChange(now, JSON.parse(want), mutate)) return { ok: true };
    }
    console.log(`::warning::Release status on #${issue} for ${sha.slice(0, 7)} may be out of date (busy).`);
    return { ok: false, reason: "busy" };
  } catch (error) {
    console.log(`::warning::Could not update the release status on #${issue}: ${error.message}`);
    return { ok: false, reason: error.message };
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True if applying `mutate` to what's there now would change nothing, i.e. our change is in place. */
function containsChange(now, _wanted, mutate) {
  const copy = JSON.parse(JSON.stringify(now));
  mutate(copy);
  return JSON.stringify(copy) === JSON.stringify(now);
}

export async function postAlert(gh, { issue, body }) {
  if (!issue) return;
  try {
    await gh.post(`/repos/{repo}/issues/${issue}/comments`, { body });
  } catch (error) {
    console.log(`::warning::Could not post the release alert on #${issue}: ${error.message}`);
  }
}

export { partLabel } from "./config.mjs";
