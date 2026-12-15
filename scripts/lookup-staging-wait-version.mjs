// STAGING ONLY. Waits until a staging Worker is answering with a given version, using Cloudflare's own
// record of each request (wrangler tail). Falls back to a fixed wait if the record carries no version.
//   node scripts/lookup-staging-wait-version.mjs <worker-name> <worker-url> <version-id>
import { spawn } from "node:child_process";

const [name, url, target] = process.argv.slice(2);
if (!/^matni-lookup-staging(-prev)?$/.test(name)) throw new Error("Refusing: not a lookup staging Worker.");
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);
const tail = spawn("npx", ["--yes", "wrangler@3.114.17", "tail", name, "--format", "json"], { cwd: process.env.RUNNER_TEMP ?? "/tmp", stdio: ["ignore", "pipe", "ignore"] });
let text = "";
let scanned = 0;
const versions = []; // version id of each request, in order (null when the record has none)
tail.stdout.on("data", (d) => {
  text += d;
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = scanned; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}" && --depth === 0 && start >= 0) {
      try { const e = JSON.parse(text.slice(start, i + 1)); if (e?.event?.request) versions.push(e.scriptVersion?.id ?? null); } catch { /* partial */ }
      scanned = i + 1;
      start = -1;
    }
  }
});
const done = (msg, code = 0) => { console.log(msg); try { tail.kill("SIGKILL"); } catch { /* gone */ } process.exit(code); };
await new Promise((r) => setTimeout(r, 12000)); // let the tail connect
for (;;) {
  try { await fetch(`${url}/payments/provider-status`, { signal: AbortSignal.timeout(20000) }); } catch { /* keep trying */ }
  await new Promise((r) => setTimeout(r, 4000));
  const last = versions.slice(-3);
  if (last.length === 3 && last.every((v) => v === target)) done(`${name}: the last three requests were answered by version ${target} (after ${secs()} s, ${versions.length} requests watched)`);
  if (versions.length >= 5 && versions.every((v) => v === null) && secs() >= 150) done(`${name}: Cloudflare's request record carries no version id; waited ${secs()} s instead`);
  if (secs() >= 300) done(`${name}: WARNING: version ${target} not confirmed after ${secs()} s (versions seen: ${[...new Set(versions)].join(", ") || "none"}); continuing`);
}
