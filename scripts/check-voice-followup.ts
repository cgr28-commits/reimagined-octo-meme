/** Dropped phone calls: one WhatsApp follow-up with the quote tool link to the caller's mobile (no consent question since 15 Nov 2026). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  VOICE_FOLLOWUP_QUEUE_KEY,
  followUpMobile,
  handleVoiceCallEnded,
  listVoiceFollowUpsForOwner,
  markVoiceLinkSent,
  processVoiceFollowUps,
  recordVoiceFollowUpStatus,
  ukMobileForFollowUp,
} from "../workers/addresses/src/voice-followup";
import { parseWhatsAppWebhook } from "../shared/whatsapp-cloud";
import { whatsAppTemplateDefinitions } from "../workers/addresses/src/whatsapp-templates";

function memoryStore() {
  const kv = new Map<string, string>();
  let reads = 0;
  return {
    kv,
    reads: () => reads,
    async get(key: string, type?: string) { reads++; const v = kv.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key: string, value: string) { kv.set(key, value); },
    async delete(key: string) { kv.delete(key); },
  };
}

const sent: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname.endsWith("/v1/configs/templates")) {
    return Response.json({ waba_templates: [{ name: "mat_call_followup", status: "APPROVED", language: "en_GB" }] });
  }
  if (url.pathname.endsWith("/messages")) { sent.push(JSON.parse(String(init?.body))); return Response.json({ messages: [{ id: "m1" }] }); }
  throw new Error(`Unexpected ${url.href}`);
}) as typeof fetch;

const call = (body: Record<string, unknown>) =>
  new Request("https://w/voice/call-ended", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

async function main() {
  assert.equal(ukMobileForFollowUp("07700 900123"), "447700900123");
  assert.equal(ukMobileForFollowUp("+447700900123"), "447700900123");
  assert.equal(ukMobileForFollowUp("02896022952"), "", "landlines never get WhatsApp");
  assert.equal(ukMobileForFollowUp("{{fromNumber}}"), "");

  const store = memoryStore();
  const env = { TRACKING_STORE: store as unknown as KVNamespace, D360_API_KEY: "k" };
  const t0 = new Date("2026-11-04T13:41:00Z");

  // Existing-booking call → nothing.
  let r: { queued: boolean; reason?: string };
  r = await (await handleVoiceCallEnded(call({ fromNumber: "07700900123", followUpConsent: "yes", existingBooking: "yes" }), env, t0)).json();
  assert.equal(r.queued, false);
  // Landline → nothing.
  r = await (await handleVoiceCallEnded(call({ fromNumber: "02890000000", followUpConsent: "yes" }), env, t0)).json();
  assert.equal(r.queued, false);

  // Owner 15 Nov 2026: hung up before a link → queued once, even without agreeing on the call.
  r = await (await handleVoiceCallEnded(call({ fromNumber: "07700900123", variables: { followup_consent: "no", name: "Marta Kowalska", pickup: "Dublin Airport, Co. Dublin", destination: "West Belfast" } }), env, t0)).json();
  assert.equal(r.queued, true);
  r = await (await handleVoiceCallEnded(call({ fromNumber: "07700900123", followUpConsent: "yes", pickup: "Lisburn", destination: "Dublin Airport" }), env, t0)).json();
  assert.equal(r.queued, false, "one follow-up per number per day");
  assert.equal(r.reason, "already queued today");

  // Owner 14 Dec 2026: Irish mobiles too, same checks; landlines and other countries still never.
  assert.equal(followUpMobile("+353 83 000 0456"), "353830000456");
  assert.equal(followUpMobile("0830000456"), "353830000456");
  assert.equal(followUpMobile("00353861234567"), "353861234567");
  assert.equal(followUpMobile("07700 900123"), "447700900123");
  assert.equal(followUpMobile("+35312345678"), "", "Irish landline");
  assert.equal(followUpMobile("02896022952"), "", "our landline");
  assert.equal(followUpMobile("+14155550123"), "", "other countries unchanged");
  assert.equal(followUpMobile("{{fromNumber}}"), "");
  {
    const si = memoryStore();
    const envI = { ...env, TRACKING_STORE: si as unknown as KVNamespace };
    const ri = await (await handleVoiceCallEnded(call({ fromNumber: "+353830000456", pickup: "Belfast International Airport", destination: "Dublin" }), envI, t0)).json();
    assert.equal(ri.queued, true, "Irish caller gets the follow-up");
    assert.equal(JSON.parse(si.kv.get(VOICE_FOLLOWUP_QUEUE_KEY)!)[0].mobile, "353830000456");
    const ri2 = await (await handleVoiceCallEnded(call({ fromNumber: "+353 83 000 0456", pickup: "Belfast International Airport", destination: "Dublin" }), envI, t0)).json();
    assert.equal(ri2.queued, false, "never a duplicate, however the number is written");
    // Caller said not to send anything → nothing.
    const rn = await (await handleVoiceCallEnded(call({ fromNumber: "07700900999", pickup: "Aghalee", destination: "Dublin Airport", variables: { do_not_contact: "yes" } }), envI, t0)).json();
    assert.equal(rn.queued, false);
    assert.equal(rn.reason, "caller asked not to be contacted");
    // Silent call / no journey → nothing.
    const rs = await (await handleVoiceCallEnded(call({ fromNumber: "07700900998" }), envI, t0)).json();
    assert.equal(rs.queued, false);
    assert.equal(rs.reason, "no journey discussed");
    // Irish caller who got their link on the call is not chased.
    await markVoiceLinkSent(si as unknown as KVNamespace, "+353 87 123 4567");
    const rl = await (await handleVoiceCallEnded(call({ fromNumber: "0871234567", pickup: "Dublin Airport", destination: "Newry" }), envI, t0)).json();
    assert.equal(rl.reason, "link sent on call");
    // Receipt confirmed on the call is kept in the owner's call log.
    await handleVoiceCallEnded(call({ fromNumber: "07700900997", pickup: "Lisburn", destination: "Belfast City Airport", quoteId: "q1", booking_link_sent: "yes", receipt_confirmed: "yes" }), envI, t0);
    const index = JSON.parse(si.kv.get("voice:call-log:index")!);
    const row = JSON.parse(si.kv.get(`voice:call-log:${index[0]}`)!);
    assert.equal(row.receiptConfirmed, "yes");
  }

  // Diverted landline calls: caller ID is our landline, the mobile comes from the call.
  {
    const s3 = memoryStore();
    const env3 = { ...env, TRACKING_STORE: s3 as unknown as KVNamespace };
    const r3 = await (await handleVoiceCallEnded(call({ fromNumber: "+442896022952", mobile: "07700 900789", followUpConsent: "yes", pickup: "Hampton by Hilton Belfast", destination: "Dublin Airport" }), env3, t0)).json();
    assert.equal(r3.queued, true, "uses the mobile given on the call when caller ID is the landline");
    const q3 = JSON.parse(s3.kv.get(VOICE_FOLLOWUP_QUEUE_KEY)!);
    assert.equal(q3[0].mobile, "447700900789");
    const r4 = await (await handleVoiceCallEnded(call({ fromNumber: "+442896022952", mobile: "{{mobile}}", followUpConsent: "yes" }), env3, t0)).json();
    assert.equal(r4.queued, false, "no mobile given on a diverted call → nothing to send");
  }

  // Not due for 1 minute; idle run is one read.
  const before = store.reads();
  let p = await processVoiceFollowUps(env, new Date(t0.getTime() + 30 * 1000));
  assert.equal(p.sent, 0);
  assert.equal(store.reads() - before, 1);

  p = await processVoiceFollowUps(env, new Date(t0.getTime() + 2 * 60 * 1000));
  assert.equal(p.sent, 1);
  assert.equal(sent.length, 1);
  const msg = sent[0] as { to: string; template: { name: string; components: Array<{ parameters: Array<{ text: string }> }> } };
  assert.equal(msg.to, "447700900123");
  assert.equal(msg.template.name, "mat_call_followup");
  assert.deepEqual(msg.template.components[0].parameters.map((x) => x.text), ["there", "a taxi from Dublin Airport to West Belfast"]);
  p = await processVoiceFollowUps(env, new Date(t0.getTime() + 20 * 60 * 1000));
  assert.equal(p.sent, 0, "never twice");

  // Delivery reports: accepted is not delivered; WhatsApp's report moves it on, never backwards.
  let owner = await listVoiceFollowUpsForOwner(store as unknown as KVNamespace);
  assert.equal(owner[0].status, "accepted");
  assert.equal(owner[0].phoneSuffix, "0123");
  assert.ok(!JSON.stringify(owner).includes("447700900123"), "owner list never shows the full number");
  const parsed = parseWhatsAppWebhook({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { statuses: [
      { id: "m1", status: "delivered", recipient_id: "447700900123", timestamp: "1762263800" },
      { id: "other", status: "read", recipient_id: "447700900555", timestamp: "1762263800" },
    ] } }] }],
  });
  assert.equal(parsed.statuses.length, 2);
  for (const u of parsed.statuses) await recordVoiceFollowUpStatus(store as unknown as KVNamespace, u);
  owner = await listVoiceFollowUpsForOwner(store as unknown as KVNamespace);
  assert.equal(owner[0].status, "delivered");
  await recordVoiceFollowUpStatus(store as unknown as KVNamespace, { id: "m1", status: "sent" });
  owner = await listVoiceFollowUpsForOwner(store as unknown as KVNamespace);
  assert.equal(owner[0].status, "delivered", "a late 'sent' report never moves it backwards");
  await recordVoiceFollowUpStatus(store as unknown as KVNamespace, { id: "m1", status: "read" });
  owner = await listVoiceFollowUpsForOwner(store as unknown as KVNamespace);
  assert.equal(owner[0].status, "read");
  assert.equal(await recordVoiceFollowUpStatus(store as unknown as KVNamespace, { id: "not-ours", status: "failed" }), false);

  // Caller who got the booking link on the call is never chased.
  const s2 = memoryStore();
  const env2 = { ...env, TRACKING_STORE: s2 as unknown as KVNamespace };
  await markVoiceLinkSent(env2.TRACKING_STORE, "07700900456");
  r = await (await handleVoiceCallEnded(call({ fromNumber: "+447700900456", followUpConsent: "yes" }), env2, t0)).json();
  assert.equal(r.queued, false);
  assert.equal(r.reason, "link sent on call");
  assert.equal(JSON.parse(s2.kv.get(VOICE_FOLLOWUP_QUEUE_KEY) ?? "[]").length, 0);

  // Template is defined with a static quote-tool button.
  const def = whatsAppTemplateDefinitions().find((d) => d.name === "mat_call_followup");
  assert.ok(def);
  assert.match(JSON.stringify(def), /Get my price/);
  assert.match(JSON.stringify(def), /myairporttaxini\.co\.uk\/\?src=call#quote/);

  const index = readFileSync("workers/addresses/src/index.ts", "utf8");
  assert.match(index, /\/voice\/call-ended/);
  assert.match(index, /processVoiceFollowUps\(env/);
  assert.match(readFileSync("workers/addresses/src/voice-quote.ts", "utf8"), /markVoiceLinkSent\(store, waTo\)/);
  console.log("check-voice-followup: OK");
}
main().catch((e) => { console.error(e); process.exit(1); });
