// Minimal GitHub REST client for the release scripts (Node 20+, no dependencies).
// Uses the workflow's own GITHUB_TOKEN; nothing else is needed.

export function github({ token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, api = process.env.GITHUB_API_URL || "https://api.github.com" } = {}) {
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");

  async function request(method, path, body) {
    const url = path.startsWith("http") ? path : `${api}${path.replace("{repo}", repo)}`;
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "release-queue",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.ok) return response.status === 204 ? null : response.json();
      // Retry GitHub's short outages and rate limits a few times before giving up.
      if ((response.status >= 500 || response.status === 429) && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
        continue;
      }
      const text = await response.text().catch(() => "");
      throw new Error(`GitHub ${method} ${path} failed: ${response.status} ${text.slice(0, 300)}`);
    }
  }

  return {
    repo,
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
    delete: (path) => request("DELETE", path),
  };
}

export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const line = `${name}=${String(value).replace(/\r?\n/g, " ")}\n`;
  if (file) {
    return import("node:fs").then((fs) => fs.appendFileSync(file, line));
  }
  process.stdout.write(`[output] ${line}`);
  return Promise.resolve();
}

export function summary(text) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return Promise.resolve();
  return import("node:fs").then((fs) => fs.appendFileSync(file, `${text}\n`));
}
