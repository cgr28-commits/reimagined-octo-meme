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
import { readdirSync, readFileSync } from "node:fs";

const LIVE_KEY = /secrets\.GOOGLE_(PLACES_API|API|MAPS_API)_KEY\b/;
// Only these deploy the live website and live Worker.
const PRODUCTION = new Set(["deploy-pages.yml", "deploy-worker.yml", "sync-worker-address-secrets.yml"]);

const dir = ".github/workflows";
const offenders: string[] = [];
for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  if (PRODUCTION.has(name)) continue;
  const text = readFileSync(`${dir}/${name}`, "utf8");
  text.split("\n").forEach((line, i) => {
    if (LIVE_KEY.test(line)) offenders.push(`${name}:${i + 1}`);
  });
}
assert.deepEqual(offenders, [], `Live Google key used by a staging/preview workflow: ${offenders.join(", ")}`);
console.log("OK  no staging or preview workflow uses the live Google key");

for (const name of ["deploy-bespoke-preview.yml", "deploy-pages-preview.yml", "whatsapp-meta-staging.yml"]) {
  const text = readFileSync(`${dir}/${name}`, "utf8");
  assert.match(text, /secrets\.GOOGLE_PLACES_API_KEY_STAGING/, `${name} uses only the staging key`);
  assert.match(text, /secret delete GOOGLE_PLACES_API_KEY/, `${name} removes a leftover key when no staging key is set`);
}
console.log("OK  previews use only the staging key and remove any leftover Google key");
