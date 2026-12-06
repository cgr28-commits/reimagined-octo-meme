#!/usr/bin/env node
/**
 * Staging proof (owner request, 6 Dec 2026): a signed "Delivered" notice that arrives
 * BEFORE the email is logged still updates the Email Centre exactly once, with no
 * manual replay. Runs in GitHub Actions against the deployed preview Worker in the
 * separate staging Cloudflare account. Fails the job on any mismatch.
 *
 * Env: PREVIEW_WORKER_URL, EMAIL_CENTRE_PROOF_KEY, RESEND_EMAIL_EVENTS_SECRET (whsec_…).
 * Nothing secret is printed.
 */
import { createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";

const base = String(process.env.PREVIEW_WORKER_URL ?? "").replace(/\/$/, "");
const proofKey = String(process.env.EMAIL_CENTRE_PROOF_KEY ?? "");
const secret = String(process.env.RESEND_EMAIL_EVENTS_SECRET ?? "");
const localDryRun = process.env.PROOF_LOCAL_DRY_RUN === "1" && /^http:\/\/127\.0\.0\.1:\d+$/.test(base);
if (!localDryRun && !/^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(base)) throw new Error("PREVIEW_WORKER_URL must be the preview workers.dev address");
if (proofKey.length < 32 || !secret.startsWith("whsec_")) throw new Error("proof key / events secret missing");

const run = randomBytes(5).toString("hex");
const log = (line) => console.log(line);

function signedNotice(type, providerId, createdAt, svixId) {
  const body = JSON.stringify({ type, created_at: createdAt, data: { email_id: providerId, to: ["tester"], subject: "STAGING PROOF — not sent" } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${svixId}.${ts}.${body}`).digest("base64");
  return fetch(`${base}/email/resend-events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "svix-id": svixId, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
    body,
  });
}
async function proofSend(sendKey, providerId) {
  const res = await fetch(`${base}/__proof/email-centre/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Proof-Key": proofKey },
    body: JSON.stringify({ sendKey, providerId }),
  });
  assert.equal(res.status, 200, `proof send HTTP ${res.status}`);
  return res.json();
}
async function owner(path) {
  const res = await fetch(`${base}/__proof/email-centre/owner?path=${encodeURIComponent(path)}`, { headers: { "X-Proof-Key": proofKey } });
  assert.equal(res.status, 200, `owner route HTTP ${res.status} for ${path}`);
  return res.json();
}
const idFor = async (sendKey) => {
  const today = new Date().toISOString().slice(0, 10);
  const list = await owner(`/owner/email-centre?from=${today}&to=${today}&tests=1&ref=MAT-STAGING-PROOF&q=${encodeURIComponent("STAGING PROOF")}`);
  return list;
};
const deliveredEntries = (record) => record.history.filter((h) => h.to === "delivered").length;

// Wait for the new secrets to reach the Worker (up to 2 minutes).
for (let i = 0; ; i++) {
  const res = await fetch(`${base}/__proof/email-centre/owner?path=${encodeURIComponent("/owner/email-centre?tests=1")}`, { headers: { "X-Proof-Key": proofKey } }).catch(() => null);
  if (res?.status === 200) break;
  if (i >= 24) throw new Error(`proof routes not ready (HTTP ${res?.status ?? "no answer"})`);
  await new Promise((r) => setTimeout(r, 5000));
}

// 0. The route refuses unsigned and wrongly signed notices.
{
  const res = await fetch(`${base}/email/resend-events`, { method: "POST", body: "{}", headers: { "svix-id": "x", "svix-timestamp": "1", "svix-signature": "v1,AAAA" } });
  assert.equal(res.status, 401, "wrongly signed notice refused");
  log("PASS 0  wrongly signed notice refused (401)");
}

// 1. Delivered (and Resend's retry of it, and an earlier 'sent') arrive BEFORE the email is logged.
const providerId = `re_proof_${run}`;
const sendKey = `proof:early-delivered:${run}`;
const t0 = new Date(Date.now() - 2000).toISOString();
const t1 = new Date().toISOString();
{
  const a = await signedNotice("email.delivered", providerId, t1, `msg_proof_${run}_delivered`);
  assert.equal(a.status, 200);
  assert.equal(await a.text(), "held", "Delivered held, not dropped");
  const b = await signedNotice("email.delivered", providerId, t1, `msg_proof_${run}_delivered`);
  assert.equal(b.status, 200, "Resend retry of the same notice accepted");
  const c = await signedNotice("email.sent", providerId, t0, `msg_proof_${run}_sent`);
  assert.equal(c.status, 200);
  log("PASS 1  signed Delivered (+ its retry, + an earlier Sent) arrived before the email existed: held (200)");
}

// 2. The email is now sent and logged. No replay is requested by anyone.
let record;
{
  const sent = await proofSend(sendKey, providerId);
  assert.equal(sent.ok, true);
  assert.equal(sent.duplicate, false);
  assert.equal(sent.providerCalls, 1, "one call to the (stand-in) email service");
  const list = await idFor(sendKey);
  const rows = list.items.filter((it) => it.subject === "STAGING PROOF — not sent" && it.status && it.id);
  const mine = [];
  for (const row of rows) {
    const d = await owner(`/owner/email-centre/detail?id=${row.id}`);
    if (d.record.sendKey === sendKey) mine.push({ row, d });
  }
  assert.equal(mine.length, 1, "exactly one row for this email in the Email Centre list");
  record = mine[0].d.record;
  assert.equal(mine[0].row.status, "delivered", "Email Centre list shows Delivered");
  assert.equal(record.status, "delivered", "Email Centre detail shows Delivered");
  assert.equal(record.providerMessageId, providerId);
  assert.equal(deliveredEntries(record), 1, "exactly one Delivered entry in the history");
  assert.ok(record.eventsLinkedAt, "held notices handed over automatically");
  log(`PASS 2  email logged → Email Centre shows Delivered, 1 row, 1 Delivered history entry, no replay (history: ${record.history.map((h) => `${h.from}→${h.to}/${h.source}`).join(", ")})`);
}

// 3. The same notices again after logging (Resend retries): nothing changes.
{
  await signedNotice("email.delivered", providerId, t1, `msg_proof_${run}_delivered`);
  await signedNotice("email.sent", providerId, t0, `msg_proof_${run}_sent`);
  const again = await proofSend(sendKey, providerId);
  assert.equal(again.duplicate, true, "the same email again is a duplicate");
  assert.equal(again.providerCalls, 0, "no second call to the email service");
  const d = await owner(`/owner/email-centre/detail?id=${record.id}`);
  assert.equal(d.record.status, "delivered");
  assert.equal(d.record.history.length, record.history.length, "history unchanged");
  assert.equal(deliveredEntries(d.record), 1);
  log("PASS 3  repeated notices and a repeated send change nothing (still 1 Delivered)");
}

// 4. Control: Delivered arriving AFTER logging (the normal order) is applied directly, once.
{
  const pid = `re_proof_${run}_normal`;
  const key = `proof:normal-order:${run}`;
  await proofSend(key, pid);
  const r = await signedNotice("email.delivered", pid, new Date().toISOString(), `msg_proof_${run}_normal`);
  assert.equal(await r.text(), "ok");
  await signedNotice("email.delivered", pid, new Date().toISOString(), `msg_proof_${run}_normal`);
  const list = await idFor(key);
  let found = null;
  for (const row of list.items) {
    const d = await owner(`/owner/email-centre/detail?id=${row.id}`);
    if (d.record.sendKey === key) found = d.record;
  }
  assert.ok(found);
  assert.equal(found.status, "delivered");
  assert.equal(deliveredEntries(found), 1);
  log("PASS 4  normal order (Delivered after logging) also applied exactly once");
}

log(`\nSTAGING PROOF PASSED (run ${run}). No email was sent; the email service was a stand-in.`);
