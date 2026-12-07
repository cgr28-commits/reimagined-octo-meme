#!/usr/bin/env node
/**
 * After the KV daily reset (owner request, 6 Dec 2026): verify the TEST email sent in run #27
 * (Email Centre id em_1b3b484d4c6d5c8b) is recorded exactly once as Delivered — WITHOUT sending
 * anything. Copies records made by the old KV design into the new index first (one-off).
 * Env: PREVIEW_WORKER_URL, EMAIL_CENTRE_PROOF_KEY.
 */
import assert from "node:assert/strict";

const base = String(process.env.PREVIEW_WORKER_URL ?? "").replace(/\/$/, "");
const key = String(process.env.EMAIL_CENTRE_PROOF_KEY ?? "");
const ID = "em_1b3b484d4c6d5c8b";
if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(base) || key.length < 32) throw new Error("set PREVIEW_WORKER_URL and EMAIL_CENTRE_PROOF_KEY");
const h = { "X-Proof-Key": key };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = async (path) => {
  const res = await fetch(`${base}/__proof/email-centre/owner?path=${encodeURIComponent(path)}`, { headers: h });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`owner route HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
};

for (let i = 0, ok = 0; ok < 6; i++) {
  if (i > 60) throw new Error("staging Worker not ready");
  const r = await fetch(`${base}/__proof/email-centre/index-stats`, { headers: h }).catch(() => null);
  ok = r?.status === 200 ? ok + 1 : 0;
  await sleep(3000);
}
const before = await (await fetch(`${base}/__proof/email-centre/index-stats`, { headers: h })).json();
const copy = await (await fetch(`${base}/__proof/email-centre/reindex-legacy`, { method: "POST", headers: h })).json();
console.log(`COPY    old KV records found: ${copy.found}, copied to the index: ${copy.copied?.length} (${copy.kvLists} KV list request)`);
const mine = (copy.copied ?? []).find((c) => c.id === ID);
assert.ok(mine, "the TEST email's record was found");

const d = await owner(`/owner/email-centre/detail?id=${ID}`);
const r = d.record;
const delivered = r.history.filter((x) => x.to === "delivered");
console.log(`DETAIL  status=${r.status} attempts=${r.attempts} delivered entries=${delivered.length} (source ${delivered.map((x) => x.source).join(",")}) history: ${r.history.map((x) => `${x.from}→${x.to}/${x.source}`).join(", ")}`);
assert.equal(r.status, "delivered", "recorded as Delivered");
assert.equal(delivered.length, 1, "exactly one Delivered entry");
assert.equal(delivered[0].source, "webhook", "Delivered came from Resend's notice");
assert.equal(r.attempts, 1, "sent once");
assert.equal(d.retry.allowed, false, "no resend offered");

const list = await owner("/owner/email-centre?from=2026-12-06&to=2026-12-07&tests=1&ref=MAT-STAGING-RESEND");
const rows = list.items.filter((x) => x.id === ID);
console.log(`LIST    rows for this email: ${rows.length}, status ${rows.map((x) => x.status).join(",")}`);
assert.equal(rows.length, 1, "exactly one row in the Email Centre list");
assert.equal(rows[0].status, "delivered");

const after = await (await fetch(`${base}/__proof/email-centre/index-stats`, { headers: h })).json();
console.log(`INDEX   pending before=${before.pending} after=${after.pending}; alarm=${after.alarm ?? "none"} (no background work queued)`);
assert.equal(after.pending, 0, "nothing queued to send");
console.log("\nVERIFIED: the existing TEST email is recorded exactly once as Delivered. Nothing was sent.");
