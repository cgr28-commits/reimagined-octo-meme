// The one list of production release workflows (owner approval 19 Dec 2026). Add a new production
// deploy workflow here (and to release-status.yml's workflow names), not in each workflow file.
// The sandbox overrides both with environment variables.

const DEFAULT_WORKFLOWS = ["deploy-pages.yml", "deploy-worker.yml"];
const DEFAULT_LABELS = {
  "deploy-pages.yml": "Website (GitHub Pages)",
  "deploy-worker.yml": "Cloudflare Worker",
};

/** Other workflows that change the production Worker. They wait in the same queue but have no gate. */
export const QUEUED_WITHOUT_GATE = ["restore-worker-email.yml", "sync-worker-address-secrets.yml", "set-quote-receipt-secret.yml"];

export function releaseWorkflows(env = process.env) {
  const list = String(env.RELEASE_WORKFLOWS || "").split(",").map((name) => name.trim()).filter(Boolean);
  return list.length ? list : [...DEFAULT_WORKFLOWS];
}

export function partLabel(workflowFile, env = process.env) {
  let labels = DEFAULT_LABELS;
  try {
    if (env.RELEASE_LABELS) labels = JSON.parse(env.RELEASE_LABELS);
  } catch {
    // keep the defaults
  }
  return labels[workflowFile] || workflowFile;
}
