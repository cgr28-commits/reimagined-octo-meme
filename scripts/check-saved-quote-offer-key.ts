/**
 * Creating the 10% offers' key (#1407): scripts/ci/create-offer-key.mjs run against a stand-in Wrangler. Nothing outside
 * is contacted and no real key exists here.
 *
 *   npm run test:safe -- scripts/check-saved-quote-offer-key.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const KEY = "SAVED_QUOTE_OFFER_HASH_SECRET";
const dir = mkdtempSync(join(tmpdir(), "offer-key-"));
// The stand-in answers "secret list" from a file and keeps what "secret put" was given.
writeFileSync(join(dir, "npx"), `#!${process.execPath}
const fs = require("node:fs"), at = (f) => ${JSON.stringify(dir)} + "/" + f, args = process.argv.slice(2).join(" ");
const plan = JSON.parse(fs.readFileSync(at("plan"), "utf8"));
if (args === "--no-install wrangler secret list") { const n = plan.lists.length > 1 ? plan.lists.shift() : plan.lists[0]; fs.writeFileSync(at("plan"), JSON.stringify(plan)); process.stdout.write(n.out); process.exit(n.code ?? 0); }
if (args === "--no-install wrangler secret put ${KEY}") { fs.appendFileSync(at("put"), fs.readFileSync(0, "utf8") + "\\n"); process.exit(plan.putCode ?? 0); }
process.exit(9);
`);
chmodSync(join(dir, "npx"), 0o755);
const list = (...names: string[]) => ({ out: JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))) });
const without = list("OWNER_ACCESS_KEY", "QUOTE_RECEIPT_SECRET"), with_ = list("QUOTE_RECEIPT_SECRET", KEY);
function run(lists: { out: string; code?: number }[], more: { putCode?: number; env?: Record<string, string> } = {}) {
  writeFileSync(join(dir, "plan"), JSON.stringify({ lists, putCode: more.putCode }));
  rmSync(join(dir, "put"), { force: true });
  const r = spawnSync(process.execPath, [resolve("scripts/ci/create-offer-key.mjs")], {
    encoding: "utf8", env: { PATH: dir, GITHUB_REF: "refs/heads/main", CLOUDFLARE_API_TOKEN: "test", CLOUDFLARE_ACCOUNT_ID: "test", ...more.env },
  });
  const written = existsSync(join(dir, "put")) ? readFileSync(join(dir, "put"), "utf8").trim().split("\n") : [];
  for (const value of written) assert.equal((r.stdout + r.stderr).includes(value), false, "the value is never printed");
  return { code: r.status, said: r.stdout, written };
}

try {
  const made = run([without, with_]);
  assert.deepEqual([made.code, made.written.length], [0, 1], made.said);
  assert.equal(Buffer.from(made.written[0]!, "base64").length, 32, "256 random bits");
  assert.notEqual(run([without, with_]).written[0], made.written[0], "a new value each time");
  console.log("OK  certainly missing: made once, 256 bits, never printed");

  const there = run([with_]);
  assert.deepEqual([there.code, there.written.length], [0, 0]);
  assert.match(there.said, /Not replaced/);
  console.log("OK  already there (or a second run): not replaced");

  for (const [why, bad] of Object.entries({
    "failed": { out: "", code: 1 }, "failed, with a list": { ...without, code: 1 }, "nothing": { out: "" }, "not JSON": { out: "✘ [ERROR] Authentication error" }, "cut short": { out: without.out.slice(0, -5) },
    "an object": { out: '{"result":[]}' }, "null": { out: "null" }, "empty": { out: "[]" }, "rows without names": { out: '[{"name":"QUOTE_RECEIPT_SECRET"},{}]' }, "another Worker": list("SOMETHING_ELSE"),
  })) {
    const r = run([bad]);
    assert.deepEqual([r.code, r.written.length], [1, 0], why);
    assert.match(r.said, /Nothing was written/, why);
  }
  console.log("OK  a failed, empty, odd or cut-short list, or another Worker's: stops, writes nothing");

  for (const env of [{ GITHUB_REF: "refs/heads/claude/some-branch" }, { GITHUB_REF: "" }, { CLOUDFLARE_API_TOKEN: "" }]) assert.deepEqual([run([without], { env }).code, run([without], { env }).written.length], [1, 0]);
  console.log("OK  not from main, or without credentials: stops, writes nothing");

  assert.equal(run([without, without]).code, 1);
  assert.equal(run([without, { out: "oops" }]).code, 1);
  assert.equal(run([without, with_], { putCode: 1 }).code, 1);
  console.log("OK  not confirmed afterwards: says so and fails, never claims success");

  const workflow = readFileSync(".github/workflows/set-saved-quote-offer-key.yml", "utf8");
  assert.match(workflow, /\non:\n {2}workflow_dispatch:\n\npermissions:\n {2}contents: read\n/, "by hand only, read-only");
  assert.match(workflow, /concurrency:\n {2}group: set-saved-quote-offer-key\n {2}cancel-in-progress: false/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(workflow, /wrangler (?:deploy|d1|secret)|echo/i, "deploys nothing and touches no database");
  console.log("OK  the workflow: by hand, from main, one at a time, least access");
  console.log("\nSaved-quote offer key: all checks passed.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
