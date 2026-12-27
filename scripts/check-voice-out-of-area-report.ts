/**
 * Daily phone report: out-of-area ring-backs on their own line (owner, 27 Dec 2026).
 * Fictional records only (scripts/fixtures/fictional-customers.ts).
 */
import assert from "node:assert/strict";
import { clearVoiceOutOfArea, handleVoiceCallEnded, markVoiceOutOfArea } from "../workers/addresses/src/voice-followup";
import { readFileSync } from "node:fs";
import { listVoiceCallLogs, voiceCallDayCounts } from "../workers/addresses/src/voice-call-log-store";
import { handleVoiceQuote } from "../workers/addresses/src/voice-quote";
import { standardFareTestDate } from "./lib/standard-fare-date";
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

  // 5) Full Get Quote → After Call: the quote tool's own answer is carried by the caller's mobile,
  //    even when After Call's label is vague (no town, no postcode) and gives no failure reason.
  {
    const store2 = memoryStore();
    const env2 = { TRACKING_STORE: store2 as unknown as KVNamespace, D360_API_KEY: "k" };
    const quoteReq = (body: Record<string, unknown>) =>
      new Request("https://w/voice/quote", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    const date = standardFareTestDate();
    const q = await (await handleVoiceQuote(
      quoteReq({
        pickup: "Sample Hotel, Airport Road, Enniskillen BT741AA",
        dropoff: "Dublin Airport",
        date, time: "10:00", passengers: "2", suitcases: "2", returnJourney: "no",
        fromNumber: casey!.mobile,
      }),
      env2 as never,
    )).json() as { ok: boolean; outOfArea?: boolean; quoteId?: string; bookingLink?: string };
    assert.equal(q.ok, false);
    assert.equal(q.outOfArea, true);
    assert.equal(q.quoteId, undefined, "no quote is made");
    assert.equal(q.bookingLink, undefined, "no booking link");

    const after = (extra: Record<string, unknown>) =>
      handleVoiceCallEnded(call({ fromNumber: casey!.mobile, pickup: "Sample Hotel", destination: "Dublin Airport", ...extra }), env2, new Date());
    const ended = await (await after({ conversationId: "conv-full-1" })).json() as { queued: boolean };
    assert.equal(ended.queued, false, "no follow-up after an out-of-area quote");
    let rows = await listVoiceCallLogs(store2 as unknown as KVNamespace);
    assert.equal(rows[0]!.outOfArea, true, "vague After Call label still a ring-back");

    // Existing booking or do-not-contact on the same number: never a promised ring-back.
    await after({ conversationId: "conv-full-2", existingBooking: "yes" });
    await after({ conversationId: "conv-full-3", do_not_contact: "yes" });
    rows = await listVoiceCallLogs(store2 as unknown as KVNamespace);
    assert.equal(rows.find((r) => r.conversationId === "conv-full-2")!.outOfArea, undefined);
    assert.equal(rows.find((r) => r.conversationId === "conv-full-3")!.outOfArea, undefined);

    // A later real quote in the call wins (its quoteId reaches After Call).
    await after({ conversationId: "conv-full-4", quoteId: "q-fiction-9" });
    rows = await listVoiceCallLogs(store2 as unknown as KVNamespace);
    assert.equal(rows.find((r) => r.conversationId === "conv-full-4")!.outOfArea, undefined);
    // A real price later in the call clears the note even if After Call misses the quoteId.
    await markVoiceOutOfArea(store2 as unknown as KVNamespace, casey!.mobile);
    await clearVoiceOutOfArea(store2 as unknown as KVNamespace, casey!.mobile);
    await after({ conversationId: "conv-full-5" });
    rows = await listVoiceCallLogs(store2 as unknown as KVNamespace);
    assert.equal(rows.find((r) => r.conversationId === "conv-full-5")!.outOfArea, undefined);
    const quoteSrc = readFileSync("workers/addresses/src/voice-quote.ts", "utf8");
    assert.ok(
      quoteSrc.indexOf("clearVoiceOutOfArea(store, callerNumber)") > quoteSrc.indexOf("createPricedQuickQuote(\n"),
      "a successful price clears the out-of-area note",
    );
    // Landlines (the diverted business line) are never keyed.
    await markVoiceOutOfArea(store2 as unknown as KVNamespace, "028 9000 0000");
    assert.ok(![...store2.kv.keys()].some((k) => k.includes("442890000000")));
    console.log("OK  Get Quote → After Call: carried by caller mobile; existing booking, do-not-contact and a real quote are never ring-backs");
  }

  // 6) fonio's explicit failure reason is enough when the label says nothing and no caller ID link exists.
  {
    const store3 = memoryStore();
    const env3 = { TRACKING_STORE: store3 as unknown as KVNamespace, D360_API_KEY: "k" };
    const res = await (await handleVoiceCallEnded(
      call({ fromNumber: taylor!.mobile, pickup: "Sample Hotel", destination: "Dublin Airport", quote_fail_reason: "Journey is out of area; owner to ring back", conversationId: "conv-reason" }),
      env3,
      new Date(),
    )).json() as { queued: boolean };
    assert.equal(res.queued, false);
    const rows = await listVoiceCallLogs(store3 as unknown as KVNamespace);
    assert.equal(summarizeVoiceCallDay(rows).outOfAreaRingBacks, 1);
    assert.equal(summarizeVoiceCallDay(rows).unsuccessful, 0);
    console.log("OK  explicit out-of-area failure reason → ring-back, no follow-up");
  }

  // 7) last24h does not depend on the listing page size.
  {
    const store4 = memoryStore();
    const kv4 = store4 as unknown as KVNamespace;
    const now = new Date("2027-01-12T18:00:00Z");
    const { appendVoiceCallLog } = await import("../workers/addresses/src/voice-call-log-store");
    for (let i = 0; i < 60; i++) {
      await appendVoiceCallLog(kv4, {
        conversationId: `c-${i}`,
        outcome: i < 5 ? VOICE_OUT_OF_AREA_OUTCOME : "follow_up_queued",
        outOfArea: i < 5,
        enquiry: "a taxi to Belfast International",
        now: new Date(now.getTime() - (60 - i) * 60_000),
      });
    }
    const small = await listVoiceCallLogs(kv4, 10);
    const counts = await voiceCallDayCounts(kv4, now, { rows: small, requested: 10 });
    assert.equal(counts.calls, 60, "whole log read, not the 10-row page");
    assert.equal(counts.outOfAreaRingBacks, 5);
    assert.equal(counts.unsuccessful, 55);
    assert.equal(counts.limitedSample, false);
    console.log("OK  last24h counts the whole log, independent of the page limit");
  }

  assert.ok(!outbound.some((u) => /\/messages\b/.test(u)), "no WhatsApp message was sent");
  console.log("check-voice-out-of-area-report: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
