/**
 * Staging and preview systems must never use the live Google Places key.
 *
 * 15–18 Dec 2026: the bespoke-preview staging Worker had the live key, and its 5-minute
 * unfinished-payment job (emails blocked on staging) re-priced the same test checkouts every
 * run through paid Text Search lookups — about £76 of Google charges the owner never approved.
 * Previews may only use the separate GOOGLE_PLACES_API_KEY_STAGING secret, and must remove any
 * leftover key when that secret is not set.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Old secret names: deleted from the repo once the live deploy uses _LIVE, so stale branches find nothing.
const OLD_KEY = /secrets\.GOOGLE_(PLACES_API|API|MAPS_API)_KEY\b/;
const LIVE_KEY = /secrets\.GOOGLE_PLACES_API_KEY_LIVE\b/;
// Only these deploy the live website and live Worker.
const PRODUCTION = new Set(["deploy-pages.yml", "deploy-worker.yml", "sync-worker-address-secrets.yml"]);

const dir = ".github/workflows";
const offenders: string[] = [];
for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  const text = readFileSync(`${dir}/${name}`, "utf8");
  text.split("\n").forEach((line, i) => {
    if (OLD_KEY.test(line)) offenders.push(`${name}:${i + 1} (old secret name)`);
    if (!PRODUCTION.has(name) && LIVE_KEY.test(line)) offenders.push(`${name}:${i + 1}`);
  });
  if (PRODUCTION.has(name)) assert.match(text, LIVE_KEY, `${name} reads the live key from GOOGLE_PLACES_API_KEY_LIVE`);
}
// The live site must refuse to publish without its key rather than ship with address search broken.
assert.match(readFileSync(`${dir}/deploy-pages.yml`, "utf8"), /GOOGLE_PLACES_API_KEY_LIVE is not set\. Not publishing[^\n]*\n\s*exit 1/);
assert.deepEqual(offenders, [], `Live Google key used by a staging/preview workflow: ${offenders.join(", ")}`);
console.log("OK  no staging or preview workflow uses the live Google key");

for (const name of ["deploy-bespoke-preview.yml", "deploy-pages-preview.yml", "whatsapp-meta-staging.yml"]) {
  const text = readFileSync(`${dir}/${name}`, "utf8");
  assert.match(text, /secrets\.GOOGLE_PLACES_API_KEY_STAGING/, `${name} uses only the staging key`);
  assert.match(text, /scripts\/ensure-no-preview-google-key\.sh/, `${name} removes and verifies removal of a leftover key`);
}
console.log("OK  previews use only the staging key and remove any leftover Google key");

// The removal script must FAIL SAFE: run it against a fake wrangler in each situation.
const tmp = mkdtempSync(join(tmpdir(), "gkey-"));
function run(listOutput: string | null): number {
  writeFileSync(
    join(tmp, "npx"),
    [
      "#!/usr/bin/env bash",
      // npx wrangler secret <delete|list> …
      'if [ "$3" = "delete" ]; then exit 1; fi',
      listOutput === null ? "exit 1" : `cat <<'JSON'\n${listOutput}\nJSON`,
    ].join("\n"),
  );
  chmodSync(join(tmp, "npx"), 0o755);
  const r = spawnSync("bash", ["scripts/ensure-no-preview-google-key.sh", "-c", "x.toml"], {
    env: { ...process.env, PATH: `${tmp}:${process.env.PATH}` },
    encoding: "utf8",
  });
  return r.status ?? -1;
}
assert.equal(run('[{"name":"OWNER_ACCESS_KEY","type":"secret_text"}]'), 0, "Key gone: passes");
assert.equal(run('[{"name":"GOOGLE_PLACES_API_KEY","type":"secret_text"}]'), 1, "Key still there after delete: fails");
assert.equal(run(null), 1, "Secret list cannot be read: fails");
assert.equal(run("Not logged in"), 1, "Unreadable secret list: fails");
assert.equal(run("Fetching secrets...\n[]"), 0, "wrangler banner before the list is tolerated");
console.log("OK  leftover-key removal is verified by read-back and fails safe (never a silent pass)");
