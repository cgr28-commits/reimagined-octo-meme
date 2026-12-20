/**
 * Phone "Send Website Link" tool (POST /voice/website-link, owner 14 Dec 2026).
 * Mocked WhatsApp (360dialog) and email — nothing real is sent.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleVoiceWebsiteLink, VOICE_WEBSITE_LINKS_PER_HOUR, VOICE_WEBSITE_URL } from "../workers/addresses/src/voice-website-link";
import { handleVoiceCallEnded, processVoiceFollowUps } from "../workers/addresses/src/voice-followup";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    kv,
    async get(key: string, type?: string) { const v = kv.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key: string, value: string) { kv.set(key, value); },
    async delete(key: string) { kv.delete(key); },
  };
}

const waSent: Array<Record<string, unknown>> = [];
const mailSent: Array<Record<string, unknown>> = [];
let waFail = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname.endsWith("/v1/configs/templates")) {
    return Response.json({ waba_templates: [{ name: "mat_call_followup", status: "APPROVED", language: "en_GB" }] });
  }
  if (url.pathname.endsWith("/messages")) {
    if (waFail) return Response.json({ error: "nope" }, { status: 400 });
    waSent.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: [{ id: "m1" }] });
  }
  if (url.hostname.includes("resend")) {
    mailSent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "e1" });
  }
  throw new Error(`Unexpected ${url.href}`);
}) as typeof fetch;

/** Email (and any number that isn't the caller ID) needs the tool's read-back confirmed first. */
async function confirmedEmail(body: Record<string, unknown>, env: unknown, at: Date) {
  const first = await (await handleVoiceWebsiteLink(req(body), env as never, at)).json();
  if (!first.needsConfirmation) return first;
  return (await handleVoiceWebsiteLink(req({ ...body, confirmToken: first.confirmToken, readBackAnswer: "yes" }), env as never, at)).json();
}

const req = (body: unknown) =>
  new Request("https://w/voice/website-link", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

async function main() {
  const t0 = new Date("2026-12-14T10:15:00Z");
  const store = memoryStore();
  const env = { TRACKING_STORE: store as unknown as KVNamespace, D360_API_KEY: "k", RESEND_API_KEY: "re_test" };

  // WhatsApp to the UK mobile the caller is calling from (fonio wraps fields in parameters).
  let r = await (await handleVoiceWebsiteLink(req({ parameters: { channel: "whatsapp", mobile: "07700 900321", callerNumber: "+447700900321", pickup: "26 Brookdown Manor, BT67 9ZZ", dropoff: "Dublin Airport" } }), env, t0)).json();
  assert.equal(r.ok, true);
  assert.equal(r.channel, "whatsapp");
  assert.match(r.say, /WhatsApp/);
  assert.equal(waSent.length, 1);
  const msg = JSON.stringify(waSent[0]);
  assert.match(msg, /mat_call_followup/);
  assert.match(msg, /447700900321/);
  assert.match(msg, /Brookdown Manor to Dublin Airport/);
  console.log("OK  WhatsApp website link to caller's UK mobile (approved template, no price needed)");

  // The after-call follow-up must not send the same link again.
  const ended = await (await handleVoiceCallEnded(
    new Request("https://w/voice/call-ended", { method: "POST", body: JSON.stringify({ fromNumber: "+447700900321" }), headers: { "Content-Type": "application/json" } }),
    env,
    t0,
  )).json();
  assert.equal(ended.queued, false);
  await processVoiceFollowUps(env, new Date(t0.getTime() + 10 * 60 * 1000));
  assert.equal(waSent.length, 1);
  console.log("OK  no duplicate after-call follow-up");

  // Same caller asks again today → not resent, still told it's on WhatsApp.
  r = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "+447700900321", callerNumber: "+447700900321" }), env, t0)).json();
  assert.equal(r.ok, true);
  assert.equal(waSent.length, 1);
  console.log("OK  once a day per number");

  // Irish mobile works for WhatsApp.
  r = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "+353830000123", callerNumber: "+353830000123", dropoff: "Dublin" }), env, t0)).json();
  assert.equal(r.ok, true);
  assert.match(JSON.stringify(waSent[1]), /353830000123/);
  console.log("OK  Irish mobile by WhatsApp");

  // Email.
  r = await confirmedEmail({ channel: "email", email: "Sam@Example.com", name: "Sam Smith" }, env, t0);
  assert.equal(r.ok, true);
  assert.equal(r.channel, "email");
  assert.equal(mailSent.length, 1);
  assert.match(JSON.stringify(mailSent[0]), /sam@example\.com/);
  assert.ok(JSON.stringify(mailSent[0]).includes(VOICE_WEBSITE_URL));
  console.log("OK  email website link");

  r = await confirmedEmail({ channel: "email", email: "sam@example.com" }, env, t0);
  assert.equal(r.ok, true);
  assert.equal(mailSent.length, 1, "same email address not mailed twice in a day");
  console.log("OK  once a day per email address");

  // Missing details → asks one thing, sends nothing.
  r = await (await handleVoiceWebsiteLink(req({ channel: "email", email: "{{email}}" }), env, t0)).json();
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["email"]);
  r = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "{{mobile}}" }), env, t0)).json();
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["mobile"]);
  r = await (await handleVoiceWebsiteLink(req({ channel: "text", mobile: "028 9602 2952" }), env, t0)).json();
  assert.equal(r.ok, false, "landline is not WhatsApp");
  assert.equal(mailSent.length, 1);
  console.log("OK  missing/landline details ask, never send by text");

  // WhatsApp failure → offers email / website, never claims sent.
  waFail = true;
  r = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "07700900999", callerNumber: "07700900999" }), env, t0)).json();
  assert.equal(r.ok, false);
  assert.match(r.say, /email|myairporttaxini\.co\.uk/);
  waFail = false;
  console.log("OK  WhatsApp failure offers email / website");

  // Hourly cap across everyone: over it, nothing is sent and the website is read out.
  {
    const capStore = memoryStore();
    const capEnv = { ...env, TRACKING_STORE: capStore as unknown as KVNamespace };
    const before = waSent.length;
    for (let i = 0; i < VOICE_WEBSITE_LINKS_PER_HOUR; i++) {
      const ok = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: `0770090${String(1000 + i)}`, callerNumber: `0770090${String(1000 + i)}` }), capEnv, t0)).json();
      assert.equal(ok.ok, true);
    }
    const over = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "07700905555", callerNumber: "07700905555" }), capEnv, t0)).json();
    assert.equal(over.ok, false);
    assert.match(over.say, /myairporttaxini\.co\.uk/);
    assert.equal(waSent.length, before + VOICE_WEBSITE_LINKS_PER_HOUR);
    const overMail = await confirmedEmail({ channel: "email", email: "new@example.com" }, capEnv, t0);
    assert.equal(overMail.ok, false);
    const nextHour = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "07700905555", callerNumber: "07700905555" }), capEnv, new Date(t0.getTime() + 60 * 60 * 1000))).json();
    assert.equal(nextHour.ok, true);
  }
  console.log(`OK  at most ${VOICE_WEBSITE_LINKS_PER_HOUR} sends an hour in total`);

  // No KV store → limits can't be kept, so nothing is sent.
  {
    const before = waSent.length;
    const r2 = await (await handleVoiceWebsiteLink(req({ channel: "whatsapp", mobile: "07700906666", callerNumber: "07700906666" }), { D360_API_KEY: "k" }, t0)).json();
    assert.equal(r2.ok, false);
    assert.equal(waSent.length, before);
  }
  console.log("OK  no store → nothing sent");

  // Wiring + docs.
  const index = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(index, /voicePath === "\/voice\/website-link"/);
  assert.match(readFileSync("docs/fonio-tool-config.md", "utf8"), /\/voice\/website-link/);
  console.log("OK  route behind voice auth + documented");

  console.log("check-voice-website-link: OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
