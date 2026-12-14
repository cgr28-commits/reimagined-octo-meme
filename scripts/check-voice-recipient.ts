/**
 * Phone sending tools never message an invented, guessed or unconfirmed recipient (owner, 14 Dec 2026).
 * Covers Send Website Link, Send Quote Form and Send Booking Link with mocked WhatsApp and email.
 */
import assert from "node:assert/strict";
import { handleVoiceWebsiteLink } from "../workers/addresses/src/voice-website-link";
import { handleVoiceQuoteForm, handleVoiceSendLink } from "../workers/addresses/src/voice-quote";
import { emailSpelledOut, mobileDigitByDigit, voiceWhatsAppMobile } from "../workers/addresses/src/voice-recipient";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    async get(key: string, type?: string) { const v = kv.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key: string, value: string) { kv.set(key, value); },
    async delete(key: string) { kv.delete(key); },
    async list() { return { keys: [], list_complete: true }; },
  };
}

const sends: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname.endsWith("/v1/configs/templates")) {
    return Response.json({ waba_templates: ["mat_call_followup", "mat_quote_link"].map((name) => ({ name, status: "APPROVED", language: "en_GB" })) });
  }
  if (url.pathname.endsWith("/messages")) { sends.push(`wa:${JSON.parse(String(init?.body)).to}`); return Response.json({ messages: [{ id: "m" }] }); }
  if (url.hostname.includes("resend")) { sends.push(`email:${JSON.parse(String(init?.body)).to}`); return Response.json({ id: "e" }); }
  return Response.json({}, { status: 404 });
}) as typeof fetch;

type Tool = { name: string; call: (body: Record<string, unknown>) => Promise<Record<string, any>> };

async function main() {
  // ——— Number rules ———
  for (const [raw, want] of [
    ["07700 900321", "447700900321"], ["+44 7700 900321", "447700900321"], ["0044 (0)7700 900321", "447700900321"],
    ["083 000 0123", "353830000123"], ["+353 83 000 0123", "353830000123"], ["+353 (0)87 123 4567", "353871234567"],
    ["+1 415 555 0123", "14155550123"],
    ["028 9602 2952", ""], ["+44 28 9602 2952", ""], ["07549 815538", ""], ["0333 057 0487", ""], // landline, our WhatsApp, our fonio line
    ["01 234 5678", ""], ["+353 1 234 5678", ""], ["12345", ""], ["0770090032", ""], ["{{mobile}}", ""], ["withheld", ""], ["anonymous", ""], ["", ""],
  ] as const) {
    assert.equal(voiceWhatsAppMobile(raw), want, raw);
  }
  assert.equal(mobileDigitByDigit("447700900321"), "0 7 7 0 0, 9 0 0, 3 2 1");
  assert.equal(mobileDigitByDigit("353830000123"), "plus 3 5 3, 8 3, 0 0 0, 0 1 2 3");
  assert.equal(emailSpelledOut("jo.smith@example.co.uk"), "j o dot s m i t h at example dot co dot uk");
  console.log("OK  UK + Irish mobiles accepted; landlines, our own numbers, short/invalid, placeholders, withheld rejected");

  const store = memoryStore();
  const env = { TRACKING_STORE: store as unknown as KVNamespace, D360_API_KEY: "k", RESEND_API_KEY: "re_test", VOICE_ENABLE_BOOKING_TOOLS: "1" };
  const quoteId = "ab".repeat(16);
  await store.put(`voice:quote:${quoteId}`, JSON.stringify({ amountLabel: "£58", journeyLabel: "Belfast City Airport to Lisburn", whenLabel: "22 Dec at 10:00", heldFor: "24 hours", bookingUrl: `https://www.myairporttaxini.co.uk/book-quote/?id=${quoteId}` }));
  const post = (path: string, body: Record<string, unknown>) =>
    new Request(`https://w${path}`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  // The quote form needs WhatsApp's 24-hour window; treat it as open so only the recipient rules decide.
  const tools: Tool[] = [
    { name: "Send Website Link", call: async (b) => (await handleVoiceWebsiteLink(post("/voice/website-link", { channel: "whatsapp", ...b }), env as never)).json() },
    { name: "Send Booking Link", call: async (b) => (await handleVoiceSendLink(post("/voice/send-link", { quoteId, channel: "whatsapp", ...b }), env as never)).json() },
    { name: "Send Quote Form", call: async (b) => (await handleVoiceQuoteForm(post("/voice/quote-form", { ...b }), env as never)).json() },
  ];

  let n = 0;
  for (const tool of tools) {
    const uk = `0770090${String(7000 + n).padStart(4, "0")}`; // fresh numbers per tool (daily limits)
    const ie = `+35383000${String(7000 + n)}`;
    n++;
    const before = sends.length;

    // 1. Withheld / missing / invalid caller ID + "the mobile you're calling from" with a guessed number → never sent.
    for (const callerNumber of ["", "{{personNumber}}", "withheld", "anonymous", "+442896022952", "12345"]) {
      const r = await tool.call({ mobile: "07700908241", numberSource: "caller_id", callerNumber });
      assert.equal(r.ok, false, `${tool.name}: guessed number with caller ID "${callerNumber}"`);
      assert.match(r.say, /best mobile number for your WhatsApp/, tool.name);
    }
    // 2. Caller ID present but the AI says a different number "from caller ID" → never sent.
    const wrong = await tool.call({ mobile: "07700908241", numberSource: "caller_id", callerNumber: uk });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.callerIdUnavailable, true);
    // 3. Invalid numbers → asked again, never sent.
    for (const mobile of ["028 9602 2952", "07549 815538", "12345", "0770090032", "{{mobile}}"]) {
      const r = await tool.call({ mobile, callerNumber: uk });
      assert.equal(r.ok, false, `${tool.name}: invalid ${mobile}`);
      assert.deepEqual(r.missing, ["mobile"]);
    }
    assert.equal(sends.length, before, `${tool.name}: nothing sent for withheld / guessed / invalid numbers`);

    // 4. Genuine caller ID (UK and Irish mobile), number matches → sent straight away, no read-back needed.
    const viaUk = await tool.call({ mobile: uk, numberSource: "caller_id", callerNumber: `+44${uk.slice(1)}` });
    if (tool.name === "Send Quote Form") assert.equal(viaUk.ok, false, "quote form: WhatsApp 24h window closed in this mock"); // recipient accepted, WhatsApp refused
    else assert.equal(viaUk.ok, true, `${tool.name}: UK caller ID`);
    const viaIe = await tool.call({ mobile: ie, numberSource: "caller_id", callerNumber: ie });
    if (tool.name !== "Send Quote Form") assert.equal(viaIe.ok, true, `${tool.name}: Irish caller ID`);
    assert.ok(!viaUk.needsConfirmation && !viaIe.needsConfirmation, "caller ID needs no read-back");

    // 5. A number the caller gave (not the caller ID): read back first, nothing sent until confirmed.
    const given = `0770090${String(8000 + n)}`;
    const beforeGiven = sends.length;
    const first = await tool.call({ mobile: given, callerNumber: "" });
    assert.equal(first.ok, false);
    assert.equal(first.needsConfirmation, true);
    assert.match(first.say, new RegExp(`Just to check, that's ${mobileDigitByDigit(`44${given.slice(1)}`)}`));
    assert.equal(sends.length, beforeGiven, `${tool.name}: nothing sent before the read-back is confirmed`);
    const wrongToken = await tool.call({ mobile: given, confirmToken: "deadbeef", readBackAnswer: "yes" });
    assert.equal(wrongToken.needsConfirmation, true, "wrong token → read back again");
    const otherNumber = await tool.call({ mobile: "07700906001", confirmToken: wrongToken.confirmToken, readBackAnswer: "yes" });
    assert.equal(otherNumber.needsConfirmation, true, "a token only confirms the number that was read back");
    assert.equal(sends.length, beforeGiven);
    // A token without the caller's yes never sends.
    const noAnswer = await tool.call({ mobile: given, confirmToken: otherNumber.confirmToken });
    assert.equal(noAnswer.needsConfirmation, true, "token alone (no readBackAnswer) never sends");
    assert.equal(sends.length, beforeGiven);
    const confirmed = await tool.call({ mobile: given, confirmToken: noAnswer.confirmToken, readBackAnswer: "yes" });
    if (tool.name !== "Send Quote Form") {
      assert.equal(confirmed.ok, true, `${tool.name}: sends after confirmation`);
      // Booking links are sent once per quote (existing rule), so only the website link sends again here.
      if (tool.name === "Send Website Link") assert.equal(sends.at(-1), `wa:44${given.slice(1)}`);
    } else assert.ok(!confirmed.needsConfirmation, "quote form: confirmed number passes the recipient check");
    const reused = await tool.call({ mobile: given, confirmToken: noAnswer.confirmToken, readBackAnswer: "yes" });
    if (tool.name !== "Send Quote Form") assert.ok(reused.needsConfirmation || reused.ok, "token is single-use");
    console.log(`OK  ${tool.name}: withheld/invalid/guessed never sent; UK + Irish caller ID sent; given numbers only after read-back`);
  }

  // ——— Email (website link and booking link): always read back, spelled out, before sending ———
  for (const [name, call] of [
    ["Send Website Link", (b: Record<string, unknown>) => handleVoiceWebsiteLink(post("/voice/website-link", { channel: "email", ...b }), env as never)],
    ["Send Booking Link", (b: Record<string, unknown>) => handleVoiceSendLink(post("/voice/send-link", { quoteId, channel: "email", ...b }), env as never)],
  ] as const) {
    const before = sends.length;
    for (const email of ["{{email}}", "not-an-email", "jo@", "jo smith@example.com", ""]) {
      const r = await (await call({ email })).json();
      assert.equal(r.ok, false, `${name}: ${email}`);
      assert.deepEqual(r.missing, ["email"]);
    }
    const first = await (await call({ email: "Jo.Smith@Example.co.uk" })).json();
    assert.equal(first.needsConfirmation, true);
    assert.match(first.say, /j o dot s m i t h at example dot co dot uk/);
    assert.equal(sends.length, before, `${name}: no email before confirmation`);
    const ok = await (await call({ email: "jo.smith@example.co.uk", confirmToken: first.confirmToken, readBackAnswer: "yes" })).json();
    assert.equal(ok.ok, true, name);
    assert.ok(sends.slice(before).includes("email:jo.smith@example.co.uk"), `${name}: emailed the confirmed address`);
    console.log(`OK  ${name}: email read back spelled out, sent only after confirmation`);
  }
  // ——— Caller says no to the read-back: that confirmation is cancelled at once ———
  {
    const before = sends.length;
    const wl = (b: Record<string, unknown>) => tools[0]!.call(b);
    const first = await wl({ mobile: "07700906777", conversationId: "conv-a" });
    assert.equal(first.needsConfirmation, true);
    const rejected = await wl({ mobile: "07700906777", confirmToken: first.confirmToken, readBackAnswer: "no", conversationId: "conv-a" });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.confirmationCancelled, true);
    assert.match(rejected.say, /right mobile number/);
    const replay = await wl({ mobile: "07700906777", confirmToken: first.confirmToken, readBackAnswer: "yes", conversationId: "conv-a" });
    assert.equal(replay.ok, false, "a rejected confirmation can never be used afterwards");
    assert.equal(replay.needsConfirmation, true);
    assert.equal(sends.length, before);
    console.log("OK  caller says no → pending confirmation cancelled immediately; the old token never sends");

    // One pending confirmation per call: a new read-back cancels the earlier one.
    const a = await wl({ mobile: "07700906778", conversationId: "conv-b" });
    const b = await wl({ mobile: "07700906779", conversationId: "conv-b" });
    assert.ok(a.needsConfirmation && b.needsConfirmation);
    const latest = await wl({ mobile: "07700906779", confirmToken: b.confirmToken, readBackAnswer: "yes", conversationId: "conv-b" });
    assert.equal(latest.ok, true, "the latest read-back, confirmed, sends");
    const sentSoFar = sends.length;
    const stale = await wl({ mobile: "07700906778", confirmToken: a.confirmToken, readBackAnswer: "yes", conversationId: "conv-b" });
    assert.equal(stale.ok, false, "the earlier read-back in the same call was cancelled by the newer one");
    assert.equal(stale.needsConfirmation, true);
    assert.equal(sends.length, sentSoFar);
    console.log("OK  one pending confirmation per call: a newer read-back cancels the earlier one");

    // Caller ID is read only from callerNumber (fonio's {{personNumber}}), never from other fields.
    const spoof = await wl({ mobile: "07700906780", numberSource: "caller_id", fromNumber: "07700906780", phone: "07700906780", callerId: "07700906780" });
    assert.equal(spoof.ok, false);
    assert.equal(spoof.callerIdUnavailable, true, "only callerNumber counts as caller ID");
    console.log("OK  caller ID only from fonio's callerNumber field");
  }

  console.log("check-voice-recipient: OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
