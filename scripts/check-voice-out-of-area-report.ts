/**
 * Daily phone report: out-of-area ring-backs on their own line (owner, 27 Dec 2026).
 * Fictional records only (scripts/fixtures/fictional-customers.ts).
 */
import assert from "node:assert/strict";
import { handleVoiceCallEnded, VOICE_FOLLOWUP_QUEUE_KEY } from "../workers/addresses/src/voice-followup";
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

const [alex, casey, robin, morgan, taylor, jordan] = FICTIONAL_CUSTOMERS;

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
    row({ id: "g", conversationId: "c-ooa-a", outcome: VOICE_OUT_OF_AREA_OUTCOME, outOfArea: true, enquiry: "a taxi from Omagh to Dublin Airport" }),
    row({ id: "g2", conversationId: "c-ooa-a", outcome: VOICE_OUT_OF_AREA_OUTCOME, outOfArea: true, enquiry: "a taxi from Omagh to Dublin Airport" }),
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
    approximate: false,
  });
  assert.equal(day.calls, day.enquiries + day.silent, "ring-backs stay in the total calls");
  console.log("OK  mixed day: 8 calls, 2 out-of-area ring-backs on their own line, 2 unsuccessful");

  // 5) Full Get Quote → After Call. Only this call's own fields decide: fonio has no call ID shared
  //    by the two tools, so nothing is carried between calls by phone number.
  {
    const quoteReq = (body: Record<string, unknown>) =>
      new Request("https://w/voice/quote", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    const date = standardFareTestDate();
    const fresh = () => {
      const st = memoryStore();
      return { st, kv: st as unknown as KVNamespace, env: { TRACKING_STORE: st as unknown as KVNamespace, D360_API_KEY: "k" } };
    };
    const queued = async (st: ReturnType<typeof memoryStore>) =>
      ((await st.get(VOICE_FOLLOWUP_QUEUE_KEY, "json")) as unknown[] | null)?.length ?? 0;
    const ended = (env: { TRACKING_STORE: KVNamespace }, body: Record<string, unknown>, at = new Date("2027-01-12T12:00:00Z")) =>
      handleVoiceCallEnded(call(body), env as never, at).then((r) => r.json() as Promise<{ queued: boolean }>);

    // Get Quote itself: resolved no-space postcode and an "Airport Road" street.
    const a = fresh();
    const q = await (await handleVoiceQuote(
      quoteReq({ pickup: "Sample Hotel, Airport Road, Enniskillen BT741AA", dropoff: "Dublin Airport", date, time: "10:00", passengers: "2", suitcases: "2", returnJourney: "no" }),
      a.env as never,
    )).json() as { ok: boolean; outOfArea?: boolean; quoteOutcome?: string; quoteId?: string; bookingLink?: string };
    assert.equal(q.ok, false);
    assert.equal(q.outOfArea, true);
    assert.equal(q.quoteOutcome, "out_of_area", "structured outcome for After Call");
    assert.equal(q.quoteId, undefined, "no quote is made");
    assert.equal(q.bookingLink, undefined, "no booking link");
    assert.equal([...a.st.kv.keys()].length, 0, "Get Quote stores nothing for an out-of-area answer");

    // After Call with that outcome and a vague label (no town, no postcode, no reason): ring-back.
    const r1 = await ended(a.env, { fromNumber: casey!.mobile, pickup: "Sample Hotel", destination: "Dublin Airport", quote_outcome: q.quoteOutcome });
    assert.equal(r1.queued, false, "no follow-up for an out-of-area call");
    assert.equal((await listVoiceCallLogs(a.kv))[0]!.outOfArea, true);

    // Two separate calls on one mobile, order 1: out-of-area call, then a normal local enquiry
    // that ends before a quote. The local call is unsuccessful and gets the normal follow-up.
    const r2 = await ended(a.env, { fromNumber: casey!.mobile, pickup: "Lisburn", destination: "Belfast International Airport" }, new Date("2027-01-12T12:05:00Z"));
    assert.equal(r2.queued, true, "second, local call is followed up as before");
    let day = summarizeVoiceCallDay(await listVoiceCallLogs(a.kv));
    assert.deepEqual({ ring: day.outOfAreaRingBacks, fail: day.unsuccessful, calls: day.calls }, { ring: 1, fail: 1, calls: 2 });

    // Order 2: local enquiry first, then the out-of-area call.
    const b = fresh();
    await ended(b.env, { fromNumber: robin!.mobile, pickup: "Bangor", destination: "Belfast City Airport" });
    const r3 = await ended(b.env, { fromNumber: robin!.mobile, pickup: "Sample Hotel", destination: "Dublin Airport", quote_outcome: "out_of_area" }, new Date("2027-01-12T12:05:00Z"));
    assert.equal(r3.queued, false);
    day = summarizeVoiceCallDay(await listVoiceCallLogs(b.kv));
    assert.deepEqual({ ring: day.outOfAreaRingBacks, fail: day.unsuccessful, calls: day.calls }, { ring: 1, fail: 1, calls: 2 });
    assert.equal(await queued(b.st), 1, "only the local call was queued");
    console.log("OK  two calls on one mobile, both orders: neither borrows the other's result");

    // Owner, 28 Dec 2026: far west to or from greater Belfast is priced, so the addresses as heard
    // no longer make it a ring-back: it is counted unsuccessful with the normal follow-up, as before.
    const g = fresh();
    const r5 = await ended(g.env, { fromNumber: morgan!.mobile, pickup: "Omagh", destination: "Belfast International Airport" });
    assert.equal(r5.queued, true, "Omagh to Belfast International is not a ring-back");
    const r6 = await ended(g.env, { fromNumber: jordan!.mobile, pickup: "Belfast", destination: "Enniskillen" }, new Date("2027-01-12T12:05:00Z"));
    assert.equal(r6.queued, true, "Belfast to Enniskillen is not a ring-back");
    day = summarizeVoiceCallDay(await listVoiceCallLogs(g.kv));
    assert.deepEqual({ ring: day.outOfAreaRingBacks, fail: day.unsuccessful }, { ring: 0, fail: 2 });
    console.log("OK  far west <-> greater Belfast calls are not ring-backs");

    // Delayed / retried After Call with no conversation id: same digits, enquiry and outcome
    // within 2 minutes → one call. 10 minutes later → a separate call.
    const c = fresh();
    const ooa = { fromNumber: morgan!.mobile, pickup: "Omagh", destination: "Dublin Airport" };
    await ended(c.env, ooa, new Date("2027-01-12T13:00:00Z"));
    await ended(c.env, ooa, new Date("2027-01-12T13:01:30Z"));
    day = summarizeVoiceCallDay(await listVoiceCallLogs(c.kv));
    assert.equal(day.calls, 1, "retry within 2 minutes counted once");
    assert.equal(day.approximate, true, "no conversation id: counts flagged as approximate");
    await ended(c.env, ooa, new Date("2027-01-12T13:11:30Z"));
    day = summarizeVoiceCallDay(await listVoiceCallLogs(c.kv));
    assert.equal(day.calls, 2, "a later call is its own call");
    assert.equal(day.outOfAreaRingBacks, 2);
    console.log("OK  delayed/retried After Call without an id merges only a true retry");

    // Withheld number and landline: still a ring-back (no follow-up possible anyway).
    const d = fresh();
    await ended(d.env, { fromNumber: "", pickup: "Strabane", destination: "Dublin Airport" });
    await ended(d.env, { fromNumber: "028 9000 0000", pickup: "Sample Hotel", destination: "Dublin Airport", quote_outcome: "out_of_area" });
    day = summarizeVoiceCallDay(await listVoiceCallLogs(d.kv));
    assert.equal(day.outOfAreaRingBacks, 2);
    assert.equal(await queued(d.st), 0);

    // Genuine local failed quote: unsuccessful, followed up as before.
    const e = fresh();
    const r4 = await ended(e.env, { fromNumber: jordan!.mobile, pickup: "Larne", destination: "Belfast City Airport", quote_fail_reason: "address could not be placed" });
    assert.equal(r4.queued, true);
    day = summarizeVoiceCallDay(await listVoiceCallLogs(e.kv));
    assert.equal(day.unsuccessful, 1);
    assert.equal(day.outOfAreaRingBacks, 0);

    // Opt-out, existing booking and a later valid quote always win over an out-of-area answer.
    const f = fresh();
    await ended(f.env, { fromNumber: alex!.mobile, pickup: "Omagh", destination: "Dublin Airport", quote_outcome: "out_of_area", do_not_contact: "yes" });
    await ended(f.env, { fromNumber: casey!.mobile, pickup: "Omagh", destination: "Dublin Airport", quote_outcome: "out_of_area", existingBooking: "yes" });
    await ended(f.env, { fromNumber: robin!.mobile, pickup: "Omagh", destination: "Dublin Airport", quote_outcome: "out_of_area", quoteId: "q-fiction-9" });
    const fr = await listVoiceCallLogs(f.kv);
    assert.ok(fr.every((row) => !row.outOfArea), "never a promised ring-back");
    console.log("OK  withheld/landline, genuine local failure, opt-out, existing booking and later quote");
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
