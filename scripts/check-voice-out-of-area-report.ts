/**
 * Daily phone report: out-of-area ring-backs on their own line (owner, 27 Dec 2026).
 * Fictional records only (scripts/fixtures/fictional-customers.ts).
 */
import assert from "node:assert/strict";
import { handleVoiceCallEnded } from "../workers/addresses/src/voice-followup";
import { listVoiceCallLogs } from "../workers/addresses/src/voice-call-log-store";
import {
  summarizeVoiceCallDay,
  VOICE_OUT_OF_AREA_OUTCOME,
  type VoiceCallLogEntry,
} from "../shared/voice-call-log";
import { FICTIONAL_CUSTOMERS } from "./fixtures/fictional-customers";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    kv,
    async get(key: string, type?: string) { const v = kv.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key: string, value: string) { kv.set(key, value); },
    async delete(key: string) { kv.delete(key); },
  };
}

// No outside service: owner push and WhatsApp are mocked; nothing may be sent for these calls.
const outbound: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  outbound.push(url);
  return Response.json({ ok: true });
}) as typeof fetch;

const call = (body: Record<string, unknown>) =>
  new Request("https://w/voice/call-ended", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

const [alex, casey, robin, morgan, taylor] = FICTIONAL_CUSTOMERS;

function row(p: Partial<VoiceCallLogEntry> & { id: string }): VoiceCallLogEntry {
  return { createdAt: "2027-01-12T10:00:00Z", phoneSuffix: "", conversationId: "", direction: "inbound", summary: "", outcome: "", followUpQueued: false, enquiry: "", ...p };
}

async function main() {
  // 1) One out-of-area call through After Call → logged once as a ring-back, no WhatsApp follow-up.
  const store = memoryStore();
  const env = { TRACKING_STORE: store as unknown as KVNamespace, D360_API_KEY: "k" };
  const t0 = new Date("2027-01-12T09:15:00Z");
  const body = { fromNumber: alex!.mobile, name: alex!.firstName, pickup: "Sample Hotel, Enniskillen", destination: "Dublin Airport", conversationId: "conv-ooa-1" };
  const r = await (await handleVoiceCallEnded(call(body), env, t0)).json() as { queued: boolean; reason?: string };
  assert.equal(r.queued, false, "no automatic WhatsApp for an out-of-area call");
  let logs = await listVoiceCallLogs(store as unknown as KVNamespace);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.outcome, VOICE_OUT_OF_AREA_OUTCOME);
  assert.equal(logs[0]!.outOfArea, true);
  let day = summarizeVoiceCallDay(logs);
  assert.deepEqual(
    { calls: day.calls, outOfArea: day.outOfAreaRingBacks, unsuccessful: day.unsuccessful },
    { calls: 1, outOfArea: 1, unsuccessful: 0 },
  );
  console.log("OK  one out-of-area call: logged as a ring-back, not unsuccessful, no follow-up");

  // 2) Repeat After Call event for the same call → still one ring-back.
  await handleVoiceCallEnded(call(body), env, new Date(t0.getTime() + 30_000));
  logs = await listVoiceCallLogs(store as unknown as KVNamespace);
  assert.equal(logs.length, 2, "both events are kept in the log");
  day = summarizeVoiceCallDay(logs);
  assert.equal(day.calls, 1);
  assert.equal(day.outOfAreaRingBacks, 1, "counted once per call, not per event");
  console.log("OK  repeat events for the same call count once");

  // 3) Genuine unsuccessful calls are counted exactly as before.
  const failed = [
    row({ id: "a", conversationId: "c-fail-1", outcome: "follow_up_queued", enquiry: "a taxi from Lisburn to Belfast International", summary: "Address could not be placed" }),
    row({ id: "b", conversationId: "c-fail-2", outcome: "not a UK or Irish mobile", enquiry: "a taxi to Dublin Airport", summary: "Hung up before the time" }),
  ];
  day = summarizeVoiceCallDay(failed);
  assert.equal(day.unsuccessful, 2);
  assert.equal(day.outOfAreaRingBacks, 0);
  console.log("OK  genuine missed/failed calls still unsuccessful");

  // 4) Mixed day.
  const mixed: VoiceCallLogEntry[] = [
    ...failed,
    row({ id: "c", conversationId: "c-quote", outcome: "follow_up_queued", quoteId: "q-fiction-1", enquiry: `a taxi from ${casey!.address.split(",")[1]!.trim()} to Belfast City`, phoneSuffix: casey!.mobile.slice(-4) }),
    row({ id: "d", conversationId: "c-link", outcome: "booking_link_sent", quoteId: "q-fiction-2", enquiry: "a taxi from Belfast to Dublin Airport", phoneSuffix: robin!.mobile.slice(-4) }),
    row({ id: "d2", conversationId: "c-link", outcome: "booking_link_sent", quoteId: "q-fiction-2", enquiry: "a taxi from Belfast to Dublin Airport" }),
    row({ id: "e", conversationId: "c-existing", outcome: "existing_booking", bookingReference: morgan!.bookingReference }),
    row({ id: "f", conversationId: "c-silent", outcome: "no journey discussed", enquiry: "your transfer" }),
    row({ id: "g", conversationId: "c-ooa-a", outcome: VOICE_OUT_OF_AREA_OUTCOME, outOfArea: true, enquiry: "a taxi from Omagh to Belfast International" }),
    row({ id: "g2", conversationId: "c-ooa-a", outcome: VOICE_OUT_OF_AREA_OUTCOME, outOfArea: true, enquiry: "a taxi from Omagh to Belfast International" }),
    row({ id: "h", conversationId: "c-ooa-b", outcome: VOICE_OUT_OF_AREA_OUTCOME, outOfArea: true, enquiry: "a taxi from Dublin Airport to Strabane", phoneSuffix: taylor!.mobile.slice(-4) }),
  ];
  day = summarizeVoiceCallDay(mixed);
  assert.deepEqual(day, {
    calls: 8,
    enquiries: 7,
    silent: 1,
    quoted: 2,
    linksSent: 1,
    existingBookings: 1,
    outOfAreaRingBacks: 2,
    unsuccessful: 2,
  });
  assert.equal(day.calls, day.enquiries + day.silent, "ring-backs stay in the total calls");
  console.log("OK  mixed day: 8 calls, 2 out-of-area ring-backs on their own line, 2 unsuccessful");

  assert.ok(!outbound.some((u) => /\/messages\b/.test(u)), "no WhatsApp message was sent");
  console.log("check-voice-out-of-area-report: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
