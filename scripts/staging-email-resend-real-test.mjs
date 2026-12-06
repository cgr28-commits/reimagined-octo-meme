#!/usr/bin/env node
/**
 * Isolated REAL Resend test (owner-approved setup, 6 Dec 2026). ONE TEST email through the
 * staging Email Centre, sent by a SEPARATE Resend team from onboarding@resend.dev to the
 * owner's Resend login address. Passes only if Resend's real delivery notice, arriving at
 * the staging webhook route, marks it Delivered in the Email Centre exactly once.
 *
 * Env: PREVIEW_WORKER_URL, EMAIL_CENTRE_PROOF_KEY, RESEND_TEST_MODE ("dry-run" | "send-one").
 * dry-run checks everything up to the send and sends NOTHING. Prints no address, key or secret.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const base = String(process.env.PREVIEW_WORKER_URL ?? "").replace(/\/$/, "");
const proofKey = String(process.env.EMAIL_CENTRE_PROOF_KEY ?? "");
if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(base)) throw new Error("PREVIEW_WORKER_URL must be the preview workers.dev address");
if (proofKey.length < 32) throw new Error("proof key missing");
const mode = String(process.env.RESEND_TEST_MODE ?? "");
if (mode !== "dry-run" && mode !== "send-one") throw new Error('RESEND_TEST_MODE must be "dry-run" or "send-one"');

const run = randomBytes(5).toString("hex");
const sendKey = `proof:resend-real:${run}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => console.log(line);
const delivered = (record) => record.history.filter((h) => h.to === "delivered");

async function owner(path) {
  const res = await fetch(`${base}/__proof/email-centre/owner?path=${encodeURIComponent(path)}`, { headers: { "X-Proof-Key": proofKey } });
  if (res.status !== 200) console.log(`owner route HTTP ${res.status}: ${(await res.text()).slice(0, 1200)}`);
  assert.equal(res.status, 200, `owner route HTTP ${res.status}`);
  return res.json();
}

// 0. Wait until the run's secrets are live everywhere (8 good checks in a row, up to 3 minutes).
{
  let streak = 0;
  for (let i = 0; streak < 8; i++) {
    if (i > 60) throw new Error("staging Worker not ready within 3 minutes");
    const res = await fetch(`${base}/__proof/email-centre/owner?path=${encodeURIComponent("/owner/email-centre?tests=1")}`, { headers: { "X-Proof-Key": proofKey } }).catch(() => null);
    // The send route must exist (this branch deployed) AND see the test settings: an invalid
    // send key is then refused with 400 (409 = test settings not live yet; 404 = old code).
    const probe = await fetch(`${base}/__proof/email-centre/real-send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Proof-Key": proofKey },
      body: JSON.stringify({ sendKey: "readiness-probe" }),
    }).catch(() => null);
    if (probe?.status === 404 && i > 20) throw new Error("the staging Worker does not have the isolated-test route: deploy this branch to the preview first");
    streak = res?.status === 200 && probe?.status === 400 ? streak + 1 : 0;
    await sleep(3000);
  }
  log("READY   staging Worker has this run's settings");
}

if (mode === "dry-run") {
  // Show the real route is wired with this run's settings, without sending: a wrong proof key is
  // refused, and an invalid send key is refused before anything reaches Resend.
  const wrong = await fetch(`${base}/__proof/email-centre/real-send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Proof-Key": "x".repeat(64) },
    body: JSON.stringify({ sendKey }),
  });
  assert.equal(wrong.status, 401, "wrong proof key refused");
  log("DRY RUN wrong proof key refused (401); invalid send key refused before Resend (400)");
  log("DRY RUN would send ONE TEST email: from My Airport Taxi NI <onboarding@resend.dev> to the test inbox,");
  log("        subject \"TEST — Email Centre delivery check (staging)\", via the separate account's sending-only key,");
  log("        then wait up to 10 minutes for Resend's real Delivered notice and check it is recorded exactly once.");
  log(`\nDRY RUN PASSED (run ${run}). Nothing was sent.`);
  process.exit(0);
}

// 1. ONE real email through the Email Centre (separate Resend team, onboarding@resend.dev).
const sent = await (
  await fetch(`${base}/__proof/email-centre/real-send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Proof-Key": proofKey },
    body: JSON.stringify({ sendKey }),
  })
).json();
assert.equal(sent.error, undefined, `send refused: ${sent.error}`);
assert.equal(sent.duplicate, false);
assert.equal(sent.status, "accepted", `Resend did not accept it (status ${sent.status})`);
log(`PASS 1  one TEST email accepted by Resend (Email Centre id ${sent.id})`);

// 2. Wait for Resend's REAL delivery notice (up to 10 minutes). Nobody replays anything.
let record;
{
  const started = Date.now();
  for (;;) {
    const d = await owner(`/owner/email-centre/detail?id=${sent.id}`).catch(() => null);
    record = d?.record ?? record;
    if (record?.status === "delivered") break;
    if (record && ["bounced", "complained", "failed"].includes(record.status)) throw new Error(`Resend reported ${record.status}: ${record.lastError ?? ""}`);
    if (Date.now() - started > 10 * 60_000) throw new Error(`no Delivered notice within 10 minutes (status ${record?.status ?? "unknown"})`);
    await sleep(10_000);
  }
  const notice = delivered(record)[0];
  assert.equal(notice.source, "webhook", "Delivered came from Resend's notice");
  assert.ok(record.webhookEventIds.length >= 1, "a signed Resend notice id was recorded");
  log(`PASS 2  Resend's real notice marked it Delivered after ~${Math.round((Date.now() - started) / 1000)}s (history: ${record.history.map((h) => `${h.from}→${h.to}/${h.source}`).join(", ")})`);
}

// 3. Exactly once: wait 2 more minutes for any repeat notices, then check again.
await sleep(120_000);
{
  const d = await owner(`/owner/email-centre/detail?id=${sent.id}`);
  assert.equal(d.record.status, "delivered");
  assert.equal(delivered(d.record).length, 1, "exactly one Delivered entry");
  assert.equal(d.record.attempts, 1, "sent once");
  const today = new Date().toISOString().slice(0, 10);
  let rows = [];
  for (let i = 0; i < 12; i++) {
    const list = await owner(`/owner/email-centre?from=${today}&to=${today}&tests=1&ref=MAT-STAGING-RESEND`);
    rows = list.items.filter((it) => it.id === sent.id);
    if (rows.length === 1 && rows[0].status === "delivered") break;
    await sleep(10_000);
  }
  assert.equal(rows.length, 1, "exactly one row in the Email Centre list");
  assert.equal(rows[0].status, "delivered", "list shows Delivered");
  log("PASS 3  after 2 more minutes: still exactly 1 Delivered, 1 send, 1 row in the Email Centre list");
}

// 4. The same email again is a duplicate: nothing is sent.
{
  const again = await (
    await fetch(`${base}/__proof/email-centre/real-send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Proof-Key": proofKey },
      body: JSON.stringify({ sendKey }),
    })
  ).json();
  assert.equal(again.duplicate, true, "repeat refused as a duplicate");
  log("PASS 4  repeating the send is a duplicate: no second email");
}

log(`\nISOLATED RESEND TEST PASSED (run ${run}). One TEST email sent from onboarding@resend.dev to the test inbox.`);
log("Next (owner, in the test Resend account only): delete the test webhook and revoke the sending-only test key.");
