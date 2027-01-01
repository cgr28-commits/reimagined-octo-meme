/**
 * WhatsApp Business API quote assistant — webhook security, parsing and conversation flow.
 * Run: npx tsx scripts/check-whatsapp-quote-bot.ts
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  derive360dialogWebhookSecret,
  normalizeWhatsAppNumber,
  parseWhatsAppWebhook,
  postWhatsAppMessage,
  register360dialogWebhook,
  resolveWhatsAppProvider,
  sendWhatsAppButtons,
  sendWhatsAppList,
  sendWhatsAppText,
  upload360dialogProfilePicture,
  verify360dialogWebhookSecret,
  verifyWhatsAppSignature,
  whatsAppCloudConfigured,
  whatsAppSendTarget,
  whatsAppVerifyChallenge,
} from "../shared/whatsapp-cloud";
import {
  buildWhatsAppAlternativeTimeButtons,
  buildWhatsAppUnavailableReply,
  buildWhatsAppTeamHandoffReply,
  buildWhatsAppWelcome,
  describeWhatsAppDraft,
  describeWhatsAppField,
  isWhatsAppGreeting,
  parseWhatsAppMenuChoice,
  parseShortDayMonth,
  isWhatsAppTownOnlyAddress,
  isWhatsAppPriceObjection,
  isWhatsAppTooExpensive,
  buildWhatsAppDiscountOfferReply,
  WHATSAPP_AIRPORT_LIST,
  WHATSAPP_BUTTONS,
  WHATSAPP_PASSENGER_LIST,
  WHATSAPP_SUITCASE_LIST,
  decideWhatsAppReply,
  detectWhatsAppIntent,
  extractClockTimes,
  parseWeekdayDate,
  whatsAppDraftToQuoteBody,
  isWhatsAppQuestion,
  buildWhatsAppQuoteReply,
  type WhatsAppConversation,
  buildWhatsAppBookingQuestion,
  buildWhatsAppBookingQuestionButtons,
  whatsAppJourneyRequestDraft,
  newWhatsAppBookingQuestionTag,
  isWhatsAppNewQuoteRequest,
  parseWhatsAppBookingAnswer,
} from "../shared/whatsapp-quote-bot";
import { addCalendarDays } from "../shared/quick-quote-parse";
import { todayLondonDate } from "../shared/uk-time";
import {
  checkWhatsAppAvailability,
  isWhatsAppAssistantPaused,
  ownerReplyToWhatsAppChat,
  processWhatsAppWebhook,
  resumeWhatsAppAssistant,
  whatsAppAddressLookup,
} from "../workers/addresses/src/whatsapp-handlers";
import {
  buildWhatsAppAddressPrompt,
  buildWhatsAppFullAddressRequest,
  isWhatsAppPostcodeOnlyAddress,
  hasFullPostcode,
  parseWhatsAppAddressReply,
  whatsAppAddressFieldToCheck,
  whatsAppFullAddress,
} from "../shared/whatsapp-address-check";
import { getWhatsAppChat } from "../workers/addresses/src/whatsapp-chat-log";

async function main() {
  // Wednesday 2026-10-28 09:00 London (GMT).
  const now = new Date("2026-10-28T09:00:00Z");

  console.log("=== Signature ===");
  const secret = "app-secret";
  const body = JSON.stringify({ hello: "world" });
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  assert.equal(await verifyWhatsAppSignature(body, sig, secret), true);
  assert.equal(await verifyWhatsAppSignature(body + " ", sig, secret), false);
  assert.equal(await verifyWhatsAppSignature(body, sig, "other"), false);
  assert.equal(await verifyWhatsAppSignature(body, null, secret), false);
  assert.equal(await verifyWhatsAppSignature(body, "sha1=abc", secret), false);

  console.log("=== Verify handshake ===");
  const ok = new URL("https://x/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=tok&hub.challenge=123");
  assert.equal(whatsAppVerifyChallenge(ok, "tok"), "123");
  assert.equal(whatsAppVerifyChallenge(ok, "nope"), null);
  assert.equal(
    whatsAppVerifyChallenge(new URL("https://x/?hub.mode=unsubscribe&hub.verify_token=tok&hub.challenge=1"), "tok"),
    null,
  );

  console.log("=== Config gate ===");
  assert.equal(whatsAppCloudConfigured({}), false);
  assert.equal(
    whatsAppCloudConfigured({
      WHATSAPP_ACCESS_TOKEN: "a",
      WHATSAPP_PHONE_NUMBER_ID: "b",
      WHATSAPP_APP_SECRET: "c",
      WHATSAPP_VERIFY_TOKEN: "d",
    }),
    true,
  );
  assert.equal(normalizeWhatsAppNumber("+44 7700 900123"), "447700900123");
  assert.equal(whatsAppCloudConfigured({ D360_API_KEY: "k" }), true, "360dialog needs only its API key");

  console.log("=== Provider selection ===");
  const metaFull = {
    WHATSAPP_ACCESS_TOKEN: "a",
    WHATSAPP_PHONE_NUMBER_ID: "b",
    WHATSAPP_APP_SECRET: "c",
    WHATSAPP_VERIFY_TOKEN: "d",
  };
  assert.equal(resolveWhatsAppProvider({ D360_API_KEY: "k", ...metaFull }), "360dialog", "legacy: D360 wins");
  assert.equal(resolveWhatsAppProvider({ ...metaFull }), "meta");
  assert.equal(resolveWhatsAppProvider({ WHATSAPP_PROVIDER: "meta", D360_API_KEY: "k" }), null, "explicit meta never falls back to D360");
  assert.equal(resolveWhatsAppProvider({ WHATSAPP_PROVIDER: "meta", ...metaFull }), "meta");
  assert.equal(resolveWhatsAppProvider({ WHATSAPP_PROVIDER: "360dialog", ...metaFull }), null, "explicit 360dialog never falls back to Meta");
  assert.equal(resolveWhatsAppProvider({ WHATSAPP_PROVIDER: "360dialog", D360_API_KEY: "k" }), "360dialog");
  assert.equal(whatsAppCloudConfigured({ WHATSAPP_PROVIDER: "meta", D360_API_KEY: "k" }), false);
  assert.equal(whatsAppSendTarget({ WHATSAPP_PROVIDER: "meta", D360_API_KEY: "k" }), null);
  assert.equal(
    whatsAppSendTarget({ WHATSAPP_PROVIDER: "meta", ...metaFull })?.endpoint,
    "https://graph.facebook.com/v23.0/b/messages",
  );
  assert.equal(whatsAppSendTarget({ D360_API_KEY: "k" })?.endpoint, "https://waba-v2.360dialog.io/messages");
  {
    const blocked = await postWhatsAppMessage({ WHATSAPP_PROVIDER: "meta", D360_API_KEY: "k" }, "447700900123", { type: "text", text: { body: "x" } }, fetch);
    assert.equal(blocked.sent, false);
    assert.match(blocked.error ?? "", /meta credentials are incomplete/i);
  }

  console.log("=== 360dialog webhook secret ===");
  const d360Secret = await derive360dialogWebhookSecret("key-1");
  assert.match(d360Secret, /^[0-9a-f]{64}$/);
  assert.equal(await verify360dialogWebhookSecret(d360Secret, "key-1"), true);
  assert.equal(await verify360dialogWebhookSecret(d360Secret.toUpperCase(), " key-1 "), true);
  assert.equal(await verify360dialogWebhookSecret(d360Secret, "key-2"), false);
  assert.equal(await verify360dialogWebhookSecret(null, "key-1"), false);
  {
    let call: { url: string; init?: RequestInit } | undefined;
    const registered = await register360dialogWebhook("key-1", "https://w.example/whatsapp/webhook", (async (
      url: string,
      init?: RequestInit,
    ) => {
      call = { url, init };
      return new Response("{}", { status: 201 });
    }) as typeof fetch);
    assert.equal(registered.ok, true);
    assert.equal(call!.url, "https://waba-v2.360dialog.io/v1/configs/webhook");
    assert.equal((call!.init!.headers as Record<string, string>)["D360-API-KEY"], "key-1");
    assert.deepEqual(JSON.parse(String(call!.init!.body)), {
      url: "https://w.example/whatsapp/webhook",
      headers: { "X-Webhook-Secret": d360Secret },
    });
  }

  console.log("=== Buttons ===");
  {
    // Button taps carry the command in the id.
    const tapped = parseWhatsAppWebhook({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { messages: [
        { id: "b1", from: "447700900123", timestamp: "1", type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "txt:yes", title: "✅ Yes, get price" } } },
        { id: "b2", from: "447700900123", timestamp: "1", type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "other", title: "Plain title" } } },
      ] } }] }],
    });
    assert.equal(tapped.messages[0].text, "yes");
    assert.equal(tapped.messages[1].text, "Plain title");
    for (const b of Object.values(WHATSAPP_BUTTONS)) assert.ok(b.title.length <= 20, b.title);

    let payload: Record<string, any> | undefined;
    const stub = (async (_url: string, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "x" }] }), { status: 200 });
    }) as typeof fetch;
    await sendWhatsAppButtons({ D360_API_KEY: "k" }, "447700900123", "Pick one", [WHATSAPP_BUTTONS.oneWay, WHATSAPP_BUTTONS.return], stub);
    assert.equal(payload!.type, "interactive");
    assert.equal(payload!.interactive.action.buttons[1].reply.id, "txt:return");
    assert.equal(payload!.interactive.header, undefined, "no banner unless asked");
    await sendWhatsAppButtons({ D360_API_KEY: "k" }, "447700900123", "Your quote", [WHATSAPP_BUTTONS.newQuote], stub, "https://www.myairporttaxini.co.uk/whatsapp/header.jpg");
    assert.deepEqual(payload!.interactive.header, { type: "image", image: { link: "https://www.myairporttaxini.co.uk/whatsapp/header.jpg" } });
    await sendWhatsAppButtons({ D360_API_KEY: "k" }, "447700900123", "x".repeat(1100), [WHATSAPP_BUTTONS.newQuote], stub);
    assert.equal(payload!.type, "text", "long bodies fall back to plain text");

    // Profile picture: session then upload.
    const calls: string[] = [];
    const up = await upload360dialogProfilePicture("k", new ArrayBuffer(4), "image/png", (async (url: string) => {
      calls.push(String(url));
      return calls.length === 1
        ? new Response(JSON.stringify({ id: "upload:abc" }), { status: 200 })
        : new Response(JSON.stringify({ h: "handle-1" }), { status: 200 });
    }) as typeof fetch);
    assert.deepEqual(up, { ok: true, handle: "handle-1" });
    assert.equal(calls[0], "https://waba-v2.360dialog.io/uploads?file_length=4&file_type=image%2Fpng");
    assert.equal(calls[1], "https://waba-v2.360dialog.io/upload:abc");
  }

  console.log("=== Availability: alternative times ===");
  {
    const altButtons = buildWhatsAppAlternativeTimeButtons("outbound", [
      { tripDate: "2026-10-30", tripTime: "04:15" },
      { tripDate: "2026-10-30", tripTime: "05:45" },
      { tripDate: "2026-10-30", tripTime: "06:15" },
      { tripDate: "2026-10-30", tripTime: "06:45" },
    ]);
    assert.equal(altButtons.length, 3);
    assert.equal(altButtons[1].id, "txt:alt out 2026-10-30 05:45");
    assert.equal(altButtons[1].title, "🕐 Fri 30 Oct 05:45");
    for (const b of altButtons) assert.ok(b.title.length <= 20, b.title);
    assert.equal(buildWhatsAppAlternativeTimeButtons("return", [{ tripDate: "2026-11-02", tripTime: "21:00" }])[0].id, "txt:alt ret 2026-11-02 21:00");

    // Tapping an alternative moves that leg and prices straight away.
    const ready: WhatsAppConversation = {
      stage: "collecting",
      awaiting: "outboundTime",
      updatedAt: now.toISOString(),
      draft: {
        pickupAddress: "BT9 6AA", dropoffAddress: "Belfast International Airport", airportCode: "BFS",
        fromAirport: false, returnJourney: false, outboundDate: "2026-10-30", outboundTime: "05:00",
        passengers: 2, suitcases: 2,
      },
    };
    const tapped = decideWhatsAppReply(ready, "alt out 2026-10-30 05:45", { now });
    assert.equal(tapped.action, "quote");
    assert.equal(tapped.conversation.draft.outboundTime, "05:45");
    assert.equal(tapped.conversation.stage, "confirming");
    const tappedReturn = decideWhatsAppReply(
      { ...ready, draft: { ...ready.draft, returnJourney: true, returnDate: "2026-11-02", returnTime: "20:00" } },
      "alt ret 2026-11-02 21:00",
      { now },
    );
    assert.equal(tappedReturn.action, "quote");
    assert.equal(tappedReturn.conversation.draft.returnTime, "21:00");
    assert.equal(tappedReturn.conversation.draft.outboundTime, "05:00");

    assert.match(
      buildWhatsAppUnavailableReply({ leg: "outbound", draft: ready.draft, reason: "booked", hasAlternatives: true }),
      /already booked for a pickup at 05:00 on Fri 30 Oct 2026[\s\S]*Tap one/,
    );
    assert.match(
      buildWhatsAppUnavailableReply({ leg: "return", draft: { ...ready.draft, returnDate: "2026-11-02", returnTime: "20:00" }, reason: "notice", noticeHours: 12, hasAlternatives: false }),
      /at least 12 hours' notice[\s\S]*return pickup at 20:00/,
    );

    // Worker check: under the short-notice lead time is refused; inside the
    // short-notice period it is a request (as on the website); later is normal.
    const emptyKv = {
      async get() { return null; },
      async put() {},
      async list() { return { keys: [], list_complete: true, cursor: "" }; },
    } as never;
    const tooSoon = await checkWhatsAppAvailability(
      { ...ready.draft, outboundDate: "2026-10-28", outboundTime: "10:30" },
      emptyKv,
      now,
    );
    assert.equal(tooSoon.ok, false);
    assert.equal(!tooSoon.ok && tooSoon.reason, "notice");
    const shortNotice = await checkWhatsAppAvailability(
      { ...ready.draft, outboundDate: "2026-10-28", outboundTime: "11:00" },
      emptyKv,
      now,
    );
    assert.deepEqual(shortNotice, { ok: true, requestOnly: true });
    const fine = await checkWhatsAppAvailability(ready.draft, emptyKv, now);
    assert.deepEqual(fine, { ok: true, requestOnly: false });
    const failing = { async get() { throw new Error("kv down"); } } as unknown as KVNamespace;
    assert.deepEqual(
      await checkWhatsAppAvailability(ready.draft, failing, now),
      { ok: true, requestOnly: false },
      "fails open",
    );

    const requestReply = buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", requestOnly: true });
    // Short notice: the customer books and pays (card held); we confirm shortly after.
    assert.match(requestReply, /Book now and we'll confirm your booking shortly/);
    assert.match(requestReply, /only charged once we confirm/);
    assert.match(requestReply, /released right away/);
    assert.match(requestReply, /pay securely here/);
    assert.doesNotMatch(requestReply, /request only|before you pay/);
    assert.doesNotMatch(buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x" }), /confirm your booking shortly/);
  }

  console.log("=== Greeting name ===");
  assert.match(buildWhatsAppWelcome("Sarah Jones"), /^Hi Sarah,/);
  assert.match(buildWhatsAppWelcome("My Airport Taxi NI"), /^Hi, thanks/);
  assert.match(buildWhatsAppWelcome("~ 🙂"), /^Hi, thanks/);
  assert.match(buildWhatsAppWelcome(undefined), /^Hi, thanks/);

  console.log("=== Team handoff link ===");
  {
    const reply = buildWhatsAppTeamHandoffReply("+44 7549 815538", {
      pickupAddress: "BT9 6AA",
      dropoffAddress: "Belfast International Airport",
      outboundDate: "2026-10-30",
      outboundTime: "05:00",
      passengers: 9,
    });
    assert.match(reply, /check which vehicles are available for you/);
    const link = reply.match(/https:\/\/wa\.me\/(\d+)\?text=(\S+)/);
    assert.ok(link);
    assert.equal(link[1], "447549815538");
    const prefill = decodeURIComponent(link[2]);
    assert.match(prefill, /From: BT9 6AA/);
    assert.match(prefill, /Date: Fri 30 Oct 2026 at 05:00/);
    assert.match(prefill, /Passengers: 9/);
    assert.doesNotMatch(prefill, /undefined|Suitcases/);
    assert.match(buildWhatsAppTeamHandoffReply("447549815538", {}), /No problem/);
  }

  console.log("=== Webhook payload parsing ===");
  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              contacts: [{ wa_id: "447700900123", profile: { name: "Sam Taylor" } }],
              messages: [
                { id: "wamid.1", from: "447700900123", timestamp: "1", type: "text", text: { body: " hi " } },
                { id: "wamid.2", from: "447700900123", timestamp: "2", type: "image" },
              ],
              statuses: [{ id: "wamid.out", status: "delivered" }],
            },
          },
          {
            field: "smb_message_echoes",
            value: { message_echoes: [{ id: "wamid.3", from: "447549815538", to: "447700900999", timestamp: "3" }] },
          },
        ],
      },
    ],
  };
  const parsed = parseWhatsAppWebhook(payload);
  assert.equal(parsed.messages.length, 2);
  assert.deepEqual(
    { ...parsed.messages[0] },
    { id: "wamid.1", from: "447700900123", profileName: "Sam Taylor", timestamp: 1, type: "text", text: "hi" },
  );
  assert.equal(parsed.messages[1].text, "");
  assert.deepEqual(parsed.echoes, [{ id: "wamid.3", to: "447700900999", timestamp: 3, text: "", type: "unknown" }]);
  assert.deepEqual(parseWhatsAppWebhook({ object: "page" }), { messages: [], echoes: [], failures: [], statuses: [] });

  console.log("=== Date / time helpers ===");
  assert.deepEqual(extractClockTimes("Friday at 5am"), ["05:00"]);
  assert.deepEqual(extractClockTimes("14/11/2026 05:00"), ["05:00"], "year is never a time");
  assert.deepEqual(extractClockTimes("out 5.30pm back 17:45"), ["17:30", "17:45"]);
  assert.deepEqual(extractClockTimes("14.11.2026"), []);
  assert.equal(parseWeekdayDate("on Friday", now), "2026-10-30");
  assert.equal(parseWeekdayDate("wednesday", now), "2026-11-04", "same weekday means next week");
  assert.equal(parseWeekdayDate("Samplehill Road", now), null);

  console.log("=== Intents ===");
  assert.equal(detectWhatsAppIntent("YES!"), "confirm");
  assert.equal(detectWhatsAppIntent("agent"), "agent");
  assert.equal(detectWhatsAppIntent("can I speak to a human"), "agent");
  assert.equal(detectWhatsAppIntent("new"), "reset");
  assert.equal(detectWhatsAppIntent("yes from BT1 to BFS"), null);

  console.log("=== Greeting ===");
  let d = decideWhatsAppReply(null, "Hi", { now, profileName: "Sam Taylor" });
  assert.equal(d.action, "none");
  assert.match(d.reply, /^Hi Sam, thanks for messaging My Airport Taxi NI/);

  console.log("=== One message with everything ===");
  d = decideWhatsAppReply(
    null,
    "How much from BT9 6AA to Belfast International on Friday at 5am, 2 passengers 2 suitcases, one way",
    { now },
  );
  assert.equal(d.conversation.stage, "confirming");
  assert.equal(d.conversation.draft.outboundDate, "2026-10-30");
  assert.equal(d.conversation.draft.outboundTime, "05:00");
  assert.equal(d.conversation.draft.airportCode, "BFS");
  assert.equal(d.conversation.draft.fromAirport, false);
  assert.match(d.reply, /BT9 6AA/);
  assert.match(d.reply, /Belfast International Airport/);
  assert.match(d.reply, /Fri 30 Oct 2026 at 05:00/);
  assert.match(d.reply, /Reply \*YES\*/);
  d = decideWhatsAppReply(d.conversation, "yes", { now });
  assert.equal(d.action, "quote");
  const quoteBody = whatsAppDraftToQuoteBody(d.conversation.draft);
  assert.equal(quoteBody.journeyMode, "one-way");
  assert.equal(quoteBody.priceSource, "website-pricing-engine");
  assert.equal(quoteBody.vehicleChoice, "Saloon");
  assert.equal(quoteBody.discountType, undefined, "assistant never applies discounts");

  console.log("=== Step-by-step conversation ===");
  let c: WhatsAppConversation | null = null;
  const say = (text: string) => {
    const result = decideWhatsAppReply(c, text, { now });
    c = result.conversation;
    return result;
  };
  say("hello");
  assert.match(say("I need a taxi to Belfast City Airport").reply, /pick you up/);
  assert.equal(c!.awaiting, "pickupAddress");
  assert.match(say("12 Main Street, Lisburn BT28 1AA").reply, /What date/);
  assert.equal(c!.draft.pickupAddress, "12 Main Street, Lisburn BT28 1AA", "bare reply keeps full address");
  assert.equal(c!.draft.dropoffAddress, "Belfast City Airport");
  assert.match(say("tomorrow").reply, /What time/);
  assert.equal(c!.draft.outboundDate, addCalendarDays(todayLondonDate(now), 1));
  assert.match(say("7").reply, /How many passengers/);
  assert.equal(c!.draft.outboundTime, "07:00");
  assert.match(say("blah").reply, /^Sorry, I didn't catch that\. How many passengers/);
  assert.match(say("3").reply, /suitcases/);
  assert.match(say("none").reply, /one way, or do you need a return/);
  assert.equal(c!.draft.suitcases, 0);
  assert.match(say("return please").reply, /date is your return/);
  assert.match(say("5/11/2026").reply, /What time should we pick you up for the return/);
  assert.match(say("6:30pm").reply, /Return:\* Thu 5 Nov 2026 at 18:30/);
  assert.equal(c!.stage, "confirming");

  console.log("=== Corrections after confirming ===");
  assert.match(say("actually 2 passengers").reply, /Passengers:\* 2/);
  assert.equal(c!.stage, "confirming");
  assert.equal(say("yes").action, "quote");

  console.log("=== Switching a quoted one-way to a return ===");
  c = decideWhatsAppReply(
    null,
    "From BT9 6AA to Belfast International on 14/11/2026 at 5am, 2 passengers 2 suitcases, one way",
    { now },
  ).conversation;
  c = { ...c!, stage: "quoted" };
  say("make it a return on 20/11/2026 at 9pm");
  assert.equal(c!.draft.outboundDate, "2026-11-14", "outward leg untouched");
  assert.equal(c!.draft.outboundTime, "05:00");
  assert.equal(c!.draft.returnDate, "2026-11-20");
  assert.equal(c!.draft.returnTime, "21:00");
  assert.equal(c!.stage, "confirming");

  console.log("=== Validation ===");
  d = decideWhatsAppReply(null, "From BT1 1AA to Dublin Airport on 01/10/2026 at 9am, 2 people 1 bag one way", { now });
  assert.match(d.reply, /in the past/);
  assert.equal(d.conversation.draft.outboundDate, undefined);
  // 5–7 people get an instant 7 Seater price (16 Nov 2026); more than 7 go to the team.
  d = decideWhatsAppReply(null, "From BT1 1AA to Dublin Airport tomorrow at 9am, 6 people 6 bags one way", { now });
  assert.notEqual(d.action, "handoff");
  d = decideWhatsAppReply(null, "From BT1 1AA to Dublin Airport tomorrow at 9am, 9 people 6 bags one way", { now });
  assert.equal(d.action, "handoff");

  console.log("=== Agent and reset ===");
  assert.equal(decideWhatsAppReply(c, "AGENT", { now }).action, "handoff");
  const reset = decideWhatsAppReply(c, "new", { now });
  assert.deepEqual(reset.conversation.draft, {});
  assert.match(reset.reply, /fixed price/);

  console.log("=== Worker processing (KV + Meta API stubbed) ===");
  const kv = new Map<string, string>();
  const store = {
    async get(key: string, type?: string) {
      const v = kv.get(key);
      if (v == null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async delete(key: string) {
      kv.delete(key);
    },
  } as never;
  const sent: Array<{ to: string; body: string }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("https://graph.facebook.com/")) {
      const msg = JSON.parse(String(init?.body));
      sent.push({ to: msg.to, body: msg.text?.body ?? msg.interactive.body.text });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const env = {
    TRACKING_STORE: store,
    WHATSAPP_ACCESS_TOKEN: "t",
    WHATSAPP_PHONE_NUMBER_ID: "123",
    WHATSAPP_APP_SECRET: "s",
    WHATSAPP_VERIFY_TOKEN: "v",
  };
  const ts = String(Math.floor(Date.now() / 1000));
  const inbound = (id: string, text: string, from = "447700900123") => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from, timestamp: ts, type: "text", text: { body: text } }] } }] }],
  });
  try {
    await processWhatsAppWebhook(inbound("m1", "hi"), env);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "447700900123");
    assert.match(sent[0].body, /fixed price/);

    await processWhatsAppWebhook(inbound("m1", "hi"), env);
    assert.equal(sent.length, 1, "redelivered message is ignored");

    // Owner replies from the WhatsApp Business app → assistant pauses for that customer.
    await processWhatsAppWebhook(
      {
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "smb_message_echoes", value: { message_echoes: [{ id: "e1", to: "447700900123", timestamp: ts }] } }] }],
      },
      env,
    );
    await processWhatsAppWebhook(inbound("m2", "from BT1 to BFS"), env);
    assert.equal(sent.length, 1, "no bot reply while owner is handling the chat");

    await processWhatsAppWebhook(inbound("m3", "hi", "447700900555"), { ...env, WHATSAPP_BOT_ENABLED: "false" });
    assert.equal(sent.length, 1, "kill switch silences the assistant");

    await processWhatsAppWebhook(inbound("m4", "agent", "447700900777"), env);
    assert.match(sent.at(-1)!.body, /member of our team/);
    assert.ok(kv.has("whatsapp:paused:447700900777"));

    const result = await sendWhatsAppText({}, "1", "x");
    assert.equal(result.sent, false);
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("=== Worker processing via 360dialog with a team number ===");
  const d360Sent: Array<{ to: string; body: string; key: string | null }> = [];
  const ownerEmails: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url) === "https://waba-v2.360dialog.io/messages") {
      const msg = JSON.parse(String(init?.body));
      d360Sent.push({
        to: msg.to,
        body: msg.text?.body ?? msg.interactive.body.text,
        key: (init?.headers as Record<string, string>)["D360-API-KEY"] ?? null,
      });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.360" }] }), { status: 200 });
    }
    // Owner handoff email providers are not configured here; keep what would be sent.
    if (init?.body) ownerEmails.push(String(init.body));
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  const d360Env = { TRACKING_STORE: store, D360_API_KEY: "d360-key", WHATSAPP_TEAM_NUMBER: "447549815538" };
  try {
    await processWhatsAppWebhook(inbound("d1", "hi", "447700900888"), d360Env);
    assert.equal(d360Sent.length, 1);
    assert.equal(d360Sent[0].key, "d360-key");
    assert.match(d360Sent[0].body, /fixed price/);

    await processWhatsAppWebhook(inbound("d2", "agent", "447700900888"), d360Env);
    assert.match(d360Sent.at(-1)!.body, /member of our team will reply here/, "the team replies from this number");
    assert.doesNotMatch(d360Sent.at(-1)!.body, /wa\.me/);
    // The owner's handover email carries the whole conversation so far.
    const handoffEmail = ownerEmails.find((body) => body.includes("wants to speak to you")) ?? "";
    assert.match(handoffEmail, /Conversation so far/);
    assert.match(handoffEmail, /fixed price/, "includes the assistant's earlier reply");
    assert.match(handoffEmail, /agent/, "includes the customer's request");
    assert.ok(kv.has("whatsapp:paused:447700900888"), "assistant steps back while the team replies");

    await processWhatsAppWebhook(inbound("d3", "hi", "447700900888"), d360Env);
    assert.equal(d360Sent.length, 2, "no assistant reply while the team has the chat");
    await processWhatsAppWebhook(inbound("d3b", "NEW", "447700900888"), d360Env);
    assert.equal(d360Sent.length, 3, "NEW wakes the assistant again");

    // The owner replies from the dashboard: sent from the assistant's number, logged, assistant pauses.
    const ownerReply = await ownerReplyToWhatsAppChat(d360Env, "+44 7700 900888", "Hi, Colin here — happy to help.");
    assert.deepEqual(ownerReply, { ok: true, assistantPaused: true });
    assert.equal(d360Sent.length, 4);
    assert.equal(d360Sent.at(-1)!.to, "447700900888");
    assert.equal(d360Sent.at(-1)!.body, "Hi, Colin here — happy to help.");
    assert.ok(kv.has("whatsapp:paused:447700900888"));
    const logged = await getWhatsAppChat(store, "447700900888");
    assert.equal(logged?.messages.at(-1)?.from, "team");
    assert.ok(await isWhatsAppAssistantPaused(store, "447700900888"));
    await resumeWhatsAppAssistant(d360Env, "447700900888");
    assert.equal(await isWhatsAppAssistantPaused(store, "447700900888"), false, "handed back to the assistant");
    assert.deepEqual(await ownerReplyToWhatsAppChat(d360Env, "447700900888", "  "), { error: "Type a message first", status: 400 });
    assert.ok("error" in (await ownerReplyToWhatsAppChat(d360Env, "447700900000", "hi")), "unknown chat");
    // Outside WhatsApp's 24h window a normal reply can't be delivered.
    const later = new Date(Date.now() + 25 * 60 * 60 * 1000);
    const closed = await ownerReplyToWhatsAppChat(d360Env, "447700900888", "Still there?", later);
    assert.ok("error" in closed && closed.status === 409);
    assert.equal(d360Sent.length, 4, "nothing sent outside the window");

    // The owner testing from the team phone is never paused, even if an old pause exists.
    kv.set("whatsapp:paused:447549815538", "customer");
    await processWhatsAppWebhook(inbound("d4", "hi", "447549815538"), d360Env);
    assert.equal(d360Sent.length, 5, "team phone always gets a reply");
    assert.ok(!kv.has("whatsapp:paused:447549815538"));
    await processWhatsAppWebhook(inbound("d5", "agent", "447549815538"), d360Env);
    assert.match(d360Sent.at(-1)!.body, /team's own number/);
    assert.ok(!kv.has("whatsapp:paused:447549815538"));

    // NEW wakes a paused customer.
    kv.set("whatsapp:paused:447700900999", "customer");
    await processWhatsAppWebhook(inbound("d6", "hello", "447700900999"), d360Env);
    assert.equal(d360Sent.length, 6, "paused customer gets no reply");
    await processWhatsAppWebhook(inbound("d7", "new", "447700900999"), d360Env);
    assert.equal(d360Sent.length, 7, "NEW wakes the assistant");
    assert.ok(!kv.has("whatsapp:paused:447700900999"));
    const diag = JSON.parse(kv.get("whatsapp:diag")!);
    assert.ok(diag.lastMessageAt && diag.lastReplyOkAt);
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("=== Out of area (Omagh → Dungannon): owner decides, paused until handed back ===");
  {
    const oaKv = new Map<string, { value: string; ttl?: number }>();
    const oaStore = {
      async get(key: string, type?: string) {
        const v = oaKv.get(key)?.value;
        if (v == null) return null;
        return type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string, opts?: { expirationTtl?: number }) {
        oaKv.set(key, { value, ttl: opts?.expirationTtl });
      },
      async delete(key: string) {
        oaKv.delete(key);
      },
    } as never;
    const oaSent: string[] = [];
    const oaEmails: string[] = [];
    let priced = 0;
    const realFetch2 = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url) === "https://waba-v2.360dialog.io/messages") {
        const msg = JSON.parse(String(init?.body));
        oaSent.push(msg.text?.body ?? msg.interactive.body.text);
        return new Response(JSON.stringify({ messages: [{ id: "wamid.oa" }] }), { status: 200 });
      }
      if (String(url).includes("quote")) priced++;
      if (init?.body) oaEmails.push(String(init.body));
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    const oaEnv = { TRACKING_STORE: oaStore, D360_API_KEY: "k", BOOKING_TO_EMAIL: "owner@example.com" };
    const who = "447700900321";
    const msg = (id: string, text: string) => ({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: {
        contacts: [{ wa_id: who, profile: { name: "Robin Sample" } }],
        messages: [{ id, from: who, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
      } }] }],
    });
    try {
      const day = addCalendarDays(todayLondonDate(), 3).split("-").reverse().join("/");
      await processWhatsAppWebhook(
        msg("oa1", `From 10 Sample St, Omagh BT78 9ZZ to 20 Example Rd, Dungannon BT70 9ZZ on ${day} at 10am, 3 people no bags one way`),
        oaEnv,
      );
      assert.match(oaSent.at(-1)!, /Reply \*YES\*/, "details collected and summarised as normal");
      await processWhatsAppWebhook(msg("oa2", "yes"), oaEnv);
      assert.match(oaSent.at(-1)!, /outside our usual area/, "no price — the team will check it");
      assert.doesNotMatch(oaSent.at(-1)!, /£/);
      assert.equal(priced, 0, "the quote engine is never asked for a price");
      // Paused with no time limit (not the usual 30 minutes).
      const pause = oaKv.get(`whatsapp:paused:${who}`);
      assert.equal(pause?.value, "out_of_area");
      assert.equal(pause?.ttl, undefined, "no expiry: stays paused until the owner hands it back");
      // The owner gets the customer's contact details and the full journey.
      const email = oaEmails.find((b) => b.includes("out-of-area journey to check")) ?? "";
      assert.ok(email, "owner notified");
      assert.match(email, /Robin Sample/);
      assert.match(email, /\+447700900321/);
      assert.match(email, /From: 10 Sample St, Omagh BT78 9ZZ/);
      assert.match(email, /To: 20 Example Rd, Dungannon BT70 9ZZ/);
      assert.match(email, /Passengers: 3/);
      assert.match(email, /Suitcases: 0/);
      assert.match(email, /Date: \d{4}-\d{2}-\d{2} at 10:00/);
      assert.match(email, /Conversation so far/);
      assert.match(email, /won't restart on its own/);
      // The customer typing NEW doesn't wake the assistant on an out-of-area hold…
      const before = oaSent.length;
      await processWhatsAppWebhook(msg("oa3", "new"), oaEnv);
      await processWhatsAppWebhook(msg("oa4", "hello?"), oaEnv);
      assert.equal(oaSent.length, before, "assistant stays quiet");
      // …and an owner reply doesn't turn it into a 30-minute pause.
      await ownerReplyToWhatsAppChat(oaEnv, who, "Hi Robin, sorry, that one's outside our area.").catch(() => undefined);
      assert.equal(oaKv.get(`whatsapp:paused:${who}`)?.value, "out_of_area");
      assert.equal(oaKv.get(`whatsapp:paused:${who}`)?.ttl, undefined);
      // Only the owner's "Hand back to assistant" lifts it.
      await resumeWhatsAppAssistant(oaEnv, who);
      assert.equal(await isWhatsAppAssistantPaused(oaStore, who), false);
      await processWhatsAppWebhook(msg("oa5", "hi"), oaEnv);
      assert.ok(oaSent.length > before, "assistant answers again after hand back");
      // In area (Belfast pickup) is still priced as normal, not handed over.
      const inArea = "447700900322";
      await processWhatsAppWebhook(
        { ...msg("ia1", `From Royal Avenue, Belfast BT1 1DA to 10 Sample St, Omagh BT78 9ZZ on ${day} at 10am, 2 people 1 bag one way`),
          entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "ia1", from: inArea, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: `From Royal Avenue, Belfast BT1 1DA to 10 Sample St, Omagh BT78 9ZZ on ${day} at 10am, 2 people 1 bag one way` } }] } }] }] },
        oaEnv,
      );
      await processWhatsAppWebhook(
        { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "ia2", from: inArea, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "yes" } }] } }] }] },
        oaEnv,
      );
      assert.doesNotMatch(oaSent.at(-1)!, /outside our usual area/, "a Greater Belfast journey goes to the price engine");
      assert.notEqual(oaKv.get(`whatsapp:paused:${inArea}`)?.value, "out_of_area");
      // A single-digit Belfast postcode is not misread as a district outside the area (BT9 5AA is BT9, not BT95; #1371).
      const south = "447700900323";
      const southMsg = (id: string, body: string) => ({
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from: south, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] } }] }],
      });
      await processWhatsAppWebhook(
        southMsg("ia3", `From 10 Example Street, Belfast BT9 5AA to 10 Sample St, Omagh BT78 9ZZ on ${day} at 10am, 2 people 1 bag one way`),
        oaEnv,
      );
      assert.match(oaSent.at(-1)!, /Reply \*YES\*/, "BT9 5AA: details collected and summarised as normal");
      await processWhatsAppWebhook(southMsg("ia4", "yes"), oaEnv);
      assert.doesNotMatch(oaSent.at(-1)!, /outside our usual area/, "BT9 5AA is in Greater Belfast");
      assert.notEqual(oaKv.get(`whatsapp:paused:${south}`)?.value, "out_of_area");
      console.log("OK  out-of-area: no price, owner emailed with contact + journey, paused until handed back");
    } finally {
      globalThis.fetch = realFetch2;
    }
  }

  console.log("=== Quick-tap choices (buttons and lists) ===");
  {
    const now = new Date("2026-11-05T10:00:00Z");
    // WhatsApp limits: list button 20, row title 24, row description 72, max 10 rows.
    for (const list of [WHATSAPP_PASSENGER_LIST, WHATSAPP_SUITCASE_LIST, WHATSAPP_AIRPORT_LIST]) {
      assert.ok(list.button.length <= 20, list.button);
      assert.ok(list.rows.length >= 1 && list.rows.length <= 10);
      for (const row of list.rows) {
        assert.ok(row.title.length <= 24, row.title);
        assert.ok((row.description ?? "").length <= 72);
        assert.ok(row.id.startsWith("txt:"), row.id);
      }
    }

    // A tapped list row arrives as the phrase in its id.
    const listTap = parseWhatsAppWebhook({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { messages: [
        { id: "l1", from: "447700900123", timestamp: "1", type: "interactive",
          interactive: { type: "list_reply", list_reply: { id: "txt:3 passengers", title: "3 passengers" } } },
      ] } }] }],
    });
    assert.equal(listTap.messages[0].text, "3 passengers");

    // Tapping through a whole quote fills every detail, with the right choices at each step.
    const tap = (row: { id: string }) => row.id.slice("txt:".length);
    let d = decideWhatsAppReply(null, "menu quote", { now });
    d = decideWhatsAppReply(d.conversation, "12 Main Street, Lisburn BT28 1AA", { now });
    assert.equal(d.conversation.awaiting, "dropoffAddress");
    assert.equal(d.list, WHATSAPP_AIRPORT_LIST, "home pickup: offer the airports");
    d = decideWhatsAppReply(d.conversation, tap(WHATSAPP_AIRPORT_LIST.rows[2]), { now });
    assert.equal(d.conversation.draft.airportCode, "DUB");
    assert.equal(d.conversation.awaiting, "outboundDate");
    assert.deepEqual(d.buttons?.map((b) => b.id), ["txt:today", "txt:tomorrow"]);
    assert.equal(d.list, undefined);
    d = decideWhatsAppReply(d.conversation, tap(WHATSAPP_BUTTONS.tomorrow), { now });
    assert.equal(d.conversation.draft.outboundDate, "2026-11-06");
    assert.equal(d.conversation.awaiting, "outboundTime");
    assert.equal(d.buttons, undefined, "no choices for the pickup time");
    assert.equal(d.list, undefined);
    d = decideWhatsAppReply(d.conversation, "6am", { now });
    assert.equal(d.conversation.awaiting, "passengers");
    assert.equal(d.list, WHATSAPP_PASSENGER_LIST);
    d = decideWhatsAppReply(d.conversation, tap(WHATSAPP_PASSENGER_LIST.rows[1]), { now });
    assert.equal(d.conversation.draft.passengers, 2);
    assert.equal(d.list, WHATSAPP_SUITCASE_LIST);
    d = decideWhatsAppReply(d.conversation, tap(WHATSAPP_SUITCASE_LIST.rows[0]), { now });
    assert.equal(d.conversation.draft.suitcases, 0, "'No suitcases' is 0");
    assert.equal(d.list, undefined);
    assert.deepEqual(d.buttons?.map((b) => b.id), ["txt:one way", "txt:return"], "one way / return unchanged");
    d = decideWhatsAppReply(d.conversation, tap(WHATSAPP_BUTTONS.oneWay), { now });
    assert.equal(d.conversation.stage, "confirming");
    assert.equal(d.list, undefined);

    // Every passenger / suitcase row fills exactly that number.
    WHATSAPP_PASSENGER_LIST.rows.forEach((row, i) => {
      const c = decideWhatsAppReply(null, `BT9 6AA to Belfast International Airport ${tap(row)}`, { now }).conversation;
      assert.equal(c.draft.passengers, i + 1, row.title);
    });
    WHATSAPP_SUITCASE_LIST.rows.forEach((row, i) => {
      const c = decideWhatsAppReply(null, `BT9 6AA to Belfast International Airport ${tap(row)}`, { now }).conversation;
      assert.equal(c.draft.suitcases, i, row.title);
    });

    // An older list tapped later still fills the detail it names, not the one being asked.
    const askingDate = decideWhatsAppReply(null, "BT9 6AA to Belfast International Airport", { now });
    assert.equal(askingDate.conversation.awaiting, "outboundDate");
    const stale = decideWhatsAppReply(askingDate.conversation, tap(WHATSAPP_PASSENGER_LIST.rows[1]), { now });
    assert.equal(stale.conversation.draft.passengers, 2);
    assert.equal(stale.conversation.draft.outboundDate, undefined);

    // Picked up at an airport: going to an address, so no airport list.
    const fromAirport = decideWhatsAppReply(
      decideWhatsAppReply(null, "menu quote", { now }).conversation,
      "Belfast International Airport",
      { now },
    );
    assert.equal(fromAirport.conversation.awaiting, "dropoffAddress");
    assert.equal(fromAirport.list, undefined);

    // Switched off: only the existing one way / return buttons remain.
    const off = { now, quickChoices: false };
    const offDate = decideWhatsAppReply(null, "BT9 6AA to Belfast International Airport", off);
    assert.equal(offDate.buttons, undefined);
    assert.equal(offDate.list, undefined);
    const offFlow = decideWhatsAppReply(null, "From BT9 6AA to Belfast International Airport tomorrow at 9am 2 passengers no suitcases", off);
    assert.equal(offFlow.conversation.awaiting, "returnJourney");
    assert.deepEqual(offFlow.buttons?.map((b) => b.id), ["txt:one way", "txt:return"]);

    // List payload, and plain-text fallback for long bodies.
    let listPayload: Record<string, any> | undefined;
    const listStub = (async (_url: string, init?: RequestInit) => {
      listPayload = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "x" }] }), { status: 200 });
    }) as typeof fetch;
    await sendWhatsAppList({ D360_API_KEY: "k" }, "447700900123", "How many?", WHATSAPP_PASSENGER_LIST, listStub);
    assert.equal(listPayload!.type, "interactive");
    assert.equal(listPayload!.interactive.type, "list");
    assert.equal(listPayload!.interactive.action.button, "Choose passengers");
    assert.equal(listPayload!.interactive.action.sections[0].rows.length, 8);
    assert.equal(listPayload!.interactive.action.sections[0].rows[0].id, "txt:1 passenger");
    await sendWhatsAppList({ D360_API_KEY: "k" }, "447700900123", "x".repeat(1100), WHATSAPP_PASSENGER_LIST, listStub);
    assert.equal(listPayload!.type, "text", "long bodies fall back to plain text");
  }

  console.log("=== Worker sends lists, and falls back to text if a list is refused ===");
  {
    const listKv = new Map<string, string>();
    const listStore = {
      async get(key: string, type?: string) {
        const v = listKv.get(key);
        if (v == null) return null;
        return type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        listKv.set(key, value);
      },
      async delete(key: string) {
        listKv.delete(key);
      },
    } as never;
    const out: Array<Record<string, any>> = [];
    let refuseLists = false;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("https://graph.facebook.com/")) {
        const msg = JSON.parse(String(init?.body));
        if (refuseLists && msg.interactive?.type === "list") {
          return new Response(JSON.stringify({ error: { message: "nope", code: 100 } }), { status: 400 });
        }
        out.push(msg);
        return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
      }
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    const listEnv = {
      TRACKING_STORE: listStore,
      WHATSAPP_ACCESS_TOKEN: "t",
      WHATSAPP_PHONE_NUMBER_ID: "123",
      WHATSAPP_APP_SECRET: "s",
      WHATSAPP_VERIFY_TOKEN: "v",
    };
    const lts = String(Math.floor(Date.now() / 1000));
    const msgIn = (id: string, text: string, from: string) => ({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from, timestamp: lts, type: "text", text: { body: text } }] } }] }],
    });
    try {
      // Journey with everything but passengers: the reply asking for them carries the list.
      const journey = "From 12 Example Street, Lisburn BT28 1AA to Belfast International Airport tomorrow at 9am one way";

      // Switch unset (the default): plain question, exactly as before.
      await processWhatsAppWebhook(msgIn("q0", journey, "447700900320"), listEnv);
      assert.equal(out.at(-1)!.type, "text", "quick choices are off unless switched on");

      // Pilot numbers only: others still get the plain question.
      const pilotEnv = { ...listEnv, WHATSAPP_QUICK_CHOICES: "+44 7700 900321, 447700900322" };
      await processWhatsAppWebhook(msgIn("q1", journey, "447700900321"), pilotEnv);
      const asked = out.at(-1)!;
      assert.equal(asked.type, "interactive");
      assert.equal(asked.interactive.type, "list");
      assert.equal(asked.interactive.action.button, "Choose passengers");
      assert.match(JSON.stringify(await getWhatsAppChat(listStore, "447700900321")), /\[List: 1 passenger/);

      await processWhatsAppWebhook(msgIn("q1b", journey, "447700900323"), pilotEnv);
      assert.equal(out.at(-1)!.type, "text", "numbers outside the pilot get the plain question");

      // "all": everyone.
      await processWhatsAppWebhook(msgIn("q1c", journey, "447700900324"), { ...listEnv, WHATSAPP_QUICK_CHOICES: "all" });
      assert.equal(out.at(-1)!.interactive?.type, "list");

      // Same question, list refused by WhatsApp: the customer still gets the question as text.
      refuseLists = true;
      await processWhatsAppWebhook(msgIn("q2", journey, "447700900322"), pilotEnv);
      assert.equal(out.at(-1)!.type, "text");
      assert.equal(out.at(-1)!.to, "447700900322");
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  console.log("=== Address check: rules ===");
  {
    assert.equal(hasFullPostcode("7 Glen Manor Road, Glengormley BT36 5DS"), true);
    assert.equal(hasFullPostcode("7 Glen Manor Road bt365ds"), true);
    assert.equal(hasFullPostcode("1 Main Street, Dublin D02 X285"), true);
    assert.equal(hasFullPostcode("7 Glen Manor Road"), false);
    assert.equal(hasFullPostcode("BT36"), false);

    const conv = (draft: Record<string, unknown>, extra: Partial<WhatsAppConversation> = {}) =>
      ({ stage: "collecting", draft, updatedAt: "", ...extra }) as WhatsAppConversation;
    assert.equal(whatsAppAddressFieldToCheck(conv({ pickupAddress: "7 Glen Manor Road" })), "pickupAddress");
    assert.equal(
      whatsAppAddressFieldToCheck(conv({ pickupAddress: "Belfast International Airport", airportCode: "BFS", fromAirport: true, dropoffAddress: "7 Glen Manor Road" })),
      "dropoffAddress",
      "airport end is never looked up",
    );
    assert.equal(whatsAppAddressFieldToCheck(conv({ pickupAddress: "7 Glen Manor Road, BT36 5DS" })), null, "has postcode");
    assert.equal(whatsAppAddressFieldToCheck(conv({ pickupAddress: "7 Glen Manor Road", pickupPlaceId: "p1" })), null, "confirmed");
    assert.equal(
      whatsAppAddressFieldToCheck(conv({ pickupAddress: "7 Glen Manor Road" }, { addressChecked: ["7 Glen Manor Road"] })),
      null,
      "never asked twice",
    );

    assert.equal(
      whatsAppFullAddress({ formattedAddress: "7 Glen Manor Rd, Glengormley, Newtownabbey BT36 5DS, UK", postalCode: "BT36 5DS" }),
      "7 Glen Manor Rd, Glengormley, Newtownabbey BT36 5DS",
    );
    assert.equal(
      whatsAppFullAddress({ displayAddress: "Europa Hotel, Great Victoria St, Belfast", postalCode: "BT2 7AP" }),
      "Europa Hotel, Great Victoria St, Belfast BT2 7AP",
      "postcode added when the display address lacks it",
    );

    const one = { field: "pickupAddress" as const, typed: "7 glen manor road", options: [{ placeId: "p1", address: "7 Glen Manor Rd, Glengormley BT36 5DS" }] };
    const three = {
      ...one,
      options: [
        { placeId: "p1", address: "7 Glen Manor Rd, Glengormley BT36 5DS" },
        { placeId: "p2", address: "7 Glen Manor Park, Lisburn BT28 2XX" },
        { placeId: "p3", address: "7 Glen Manor Ave, Bangor BT20 4YY" },
      ],
    };
    const p1 = buildWhatsAppAddressPrompt(one);
    assert.match(p1.text, /Is this the right pickup address\?[\s\S]*BT36 5DS/);
    assert.deepEqual(p1.buttons?.map((b) => b.id), ["txt:address 1", "txt:address none"]);
    for (const b of p1.buttons!) assert.ok(b.title.length <= 20, b.title);
    const p3 = buildWhatsAppAddressPrompt(three);
    assert.match(p3.text, /1\. 7 Glen Manor Rd[\s\S]*2\. 7 Glen Manor Park[\s\S]*3\. 7 Glen Manor Ave/);
    assert.equal(p3.list?.rows.length, 4);
    assert.equal(p3.list?.rows.at(-1)?.id, "txt:address none");
    for (const r of p3.list!.rows) {
      assert.ok(r.title.length <= 24, r.title);
      assert.ok((r.description ?? "").length <= 72);
    }

    assert.deepEqual(parseWhatsAppAddressReply("address 2", three), { kind: "pick", option: three.options[1] });
    assert.deepEqual(parseWhatsAppAddressReply("Yes", one), { kind: "pick", option: one.options[0] });
    assert.equal(parseWhatsAppAddressReply("yes", three), null, "'yes' is ambiguous with several matches");
    assert.deepEqual(parseWhatsAppAddressReply("address none", three), { kind: "none" });
    assert.deepEqual(parseWhatsAppAddressReply("No", one), { kind: "none" });
    assert.equal(parseWhatsAppAddressReply("address 9", three), null);
    assert.equal(parseWhatsAppAddressReply("actually it's 9 Glen Manor Road", one), null);

    // "Are you looking to make a booking?" answers (owner, 31 Dec 2026). Buttons are tagged
    // per question: only a tap on the waiting question counts; any other tap is stale.
    assert.equal(newWhatsAppBookingQuestionTag(() => 0), "baaaa");
    assert.equal(parseWhatsAppBookingAnswer("booking yes ~bab3d", "bab3d"), "yes");
    assert.equal(parseWhatsAppBookingAnswer("booking no ~bab3d", "bab3d"), "no");
    assert.equal(parseWhatsAppBookingAnswer("booking yes ~bab3d", undefined), "stale", "no question waiting");
    assert.equal(parseWhatsAppBookingAnswer("booking yes ~bzzzz", "bab3d"), "stale", "an older question");
    assert.equal(parseWhatsAppBookingAnswer("booking yes", "bab3d"), "stale", "untagged tap");
    assert.equal(parseWhatsAppBookingAnswer("Yes", "bab3d"), "yes");
    assert.equal(parseWhatsAppBookingAnswer("yes I am 👍", "bab3d"), "yes");
    assert.equal(parseWhatsAppBookingAnswer("👍", "bab3d"), "yes");
    assert.equal(parseWhatsAppBookingAnswer("Yes", undefined), null, "a plain yes needs the question waiting");
    assert.equal(parseWhatsAppBookingAnswer("No thanks", "bab3d"), "no");
    assert.equal(parseWhatsAppBookingAnswer("Belfast city centre to Dublin Airport", "bab3d"), null, "the journey itself carries on");
    assert.equal(isWhatsAppNewQuoteRequest("New"), true);
    assert.equal(isWhatsAppNewQuoteRequest("new quote"), true);
    assert.equal(isWhatsAppNewQuoteRequest("Cancel"), false, "cancel isn't a new quote");
    assert.match(buildWhatsAppBookingQuestion("Alex Example"), /^No problem, Alex 👍 Are you looking to make a booking\?$/);
    // Journey requests (owner, 31 Dec 2026: every one gets the quote form).
    const webRequest = "Hi, I'd like a price for this journey:\nFrom: Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK\nTo: 12 Example Street, Lisburn BT28 1AA\nDate: 2027-03-02\nOne way\nPassengers: 1\nSuitcases: 1";
    assert.ok(whatsAppJourneyRequestDraft(webRequest), "the website's prefilled request");
    assert.ok(whatsAppJourneyRequestDraft("From 12 Example Street, Lisburn to Belfast International Airport tomorrow at 9am"));
    assert.ok(whatsAppJourneyRequestDraft("How much from Lisburn to Belfast International Airport?"), "a price question with both ends");
    assert.ok(whatsAppJourneyRequestDraft("taxi to Dublin Airport tomorrow at 5am"), "one end and a date");
    assert.equal(whatsAppJourneyRequestDraft("Do you go to Dublin Airport?"), null, "a question about one place");
    assert.equal(whatsAppJourneyRequestDraft("Hi"), null);
    assert.equal(whatsAppJourneyRequestDraft("What time do you start?"), null);
    assert.equal(whatsAppJourneyRequestDraft("MAT-0101"), null);
    const bookingButtons = buildWhatsAppBookingQuestionButtons("bab3d");
    assert.deepEqual(bookingButtons.map((b) => b.id), ["txt:booking yes ~bab3d", "txt:booking no ~bab3d"]);
    for (const b of bookingButtons) assert.ok(b.title.length <= 20, b.title);
    // Only a postcode and house number (owner, 31 Dec 2026): asked for the full address.
    assert.equal(isWhatsAppPostcodeOnlyAddress("12 BT28 1AA"), true);
    assert.equal(isWhatsAppPostcodeOnlyAddress("BT28 1AA"), true);
    assert.equal(isWhatsAppPostcodeOnlyAddress("12a, BT28 1AA, UK"), true);
    assert.equal(isWhatsAppPostcodeOnlyAddress("No. 12 BT281AA Northern Ireland"), true);
    assert.equal(isWhatsAppPostcodeOnlyAddress("12 Example Street, Lisburn BT28 1AA"), false);
    assert.equal(isWhatsAppPostcodeOnlyAddress("12 Lisburn BT28 1AA"), false, "a town is enough to look up");
    assert.equal(isWhatsAppPostcodeOnlyAddress("D02 EF83"), false, "an Eircode is one address");
    assert.equal(isWhatsAppPostcodeOnlyAddress("12 Example Street"), false, "no postcode: the usual check");
    assert.match(buildWhatsAppFullAddressRequest("dropoffAddress", "12 BT28 1AA"), /full destination address for "12 BT28 1AA"[\s\S]*house number, street name and town/);

    assert.equal(whatsAppDraftToQuoteBody({ pickupAddress: "x", pickupPlaceId: "p1" } as never).pickupPlaceId, "p1");
    assert.equal("pickupPlaceId" in whatsAppDraftToQuoteBody({ pickupAddress: "x" } as never), false);
  }

  console.log("=== Address check: conversations ===");
  {
    const akv = new Map<string, string>();
    const astore = {
      async get(key: string, type?: string) {
        const v = akv.get(key);
        if (v == null) return null;
        return type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        akv.set(key, value);
      },
      async delete(key: string) {
        akv.delete(key);
      },
    } as never;
    const sentMsgs: Array<Record<string, any>> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).startsWith("https://graph.facebook.com/")) {
        sentMsgs.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
      }
      return new Response("{}", { status: 500 });
    }) as typeof fetch;

    // Google stubbed: "glen manor" has one strong match; "main street" has three.
    const suggestion = (id: string, mainText: string, secondaryText: string) => ({
      id, label: `${mainText}, ${secondaryText}`, address: `${mainText}, ${secondaryText}`, mainText, secondaryText,
    });
    const places: Record<string, { formattedAddress: string; postalCode: string }> = {
      gm: { formattedAddress: "7 Glen Manor Rd, Glengormley, Newtownabbey BT36 5DS, UK", postalCode: "BT36 5DS" },
      m1: { formattedAddress: "12 Main St, Lisburn BT28 1AA, UK", postalCode: "BT28 1AA" },
      m2: { formattedAddress: "12 Main St, Ballyclare BT39 9AA, UK", postalCode: "BT39 9AA" },
      m3: { formattedAddress: "12 Main St, Larne BT40 1AA, UK", postalCode: "BT40 1AA" },
    };
    let lookups = 0;
    const realLookup = { ...whatsAppAddressLookup };
    whatsAppAddressLookup.suggest = async (_env, query) => {
      lookups++;
      if (/glen manor/i.test(query)) return { suggestions: [suggestion("gm", "7 Glen Manor Road", "Newtownabbey, UK")], unavailable: false, configured: true };
      if (/main st/i.test(query)) {
        return {
          suggestions: [
            suggestion("m1", "12 Main Street", "Lisburn, UK"),
            suggestion("m2", "12 Main Street", "Ballyclare, UK"),
            suggestion("m3", "12 Main Street", "Larne, UK"),
          ],
          unavailable: false,
          configured: true,
        };
      }
      if (/boom/i.test(query)) throw new Error("Google down");
      return { suggestions: [], unavailable: false, configured: true };
    };
    whatsAppAddressLookup.details = async (_env, placeId) => {
      const p = places[placeId];
      return p
        ? ({ placeId, formattedAddress: p.formattedAddress, displayAddress: "", postalCode: p.postalCode } as never)
        : null;
    };

    const aenv = {
      TRACKING_STORE: astore,
      WHATSAPP_ACCESS_TOKEN: "t",
      WHATSAPP_PHONE_NUMBER_ID: "123",
      WHATSAPP_APP_SECRET: "s",
      WHATSAPP_VERIFY_TOKEN: "v",
      GOOGLE_PLACES_API_KEY: "g",
      WHATSAPP_ADDRESS_CHECK: "all",
    };
    const ats = String(Math.floor(Date.now() / 1000));
    const said = (id: string, text: string, from: string) => ({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from, timestamp: ats, type: "text", text: { body: text } }] } }] }],
    });
    const tapped = (id: string, replyId: string, from: string) => ({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from, timestamp: ats, type: "interactive", interactive: { type: "button_reply", button_reply: { id: replyId, title: "x" } } }] } }] }],
    });
    const convo = (phone: string) => JSON.parse(akv.get(`whatsapp:conversation:${phone}`) ?? akv.get([...akv.keys()].find((k) => k.includes("conv") && k.includes(phone))!)!) as WhatsAppConversation;
    const bodyOf = (m: Record<string, any>) => m.text?.body ?? m.interactive?.body?.text ?? "";
    const journey = "From 7 Glen Manor Road to Belfast International Airport tomorrow at 9am";

    try {
      // One match: Yes / No buttons with the full address and postcode.
      await processWhatsAppWebhook(said("a1", journey, "447700900401"), aenv);
      const ask = sentMsgs.at(-1)!;
      assert.equal(ask.interactive?.type, "button");
      assert.match(bodyOf(ask), /Is this the right pickup address\?[\s\S]*7 Glen Manor Rd, Glengormley, Newtownabbey BT36 5DS/);
      assert.equal(convo("447700900401").addressCheck?.options.length, 1);

      // Tap Yes: the full address and its Google place go on the quote; the chat carries on.
      await processWhatsAppWebhook(tapped("a2", "txt:address 1", "447700900401"), aenv);
      let c = convo("447700900401");
      assert.equal(c.draft.pickupAddress, "7 Glen Manor Rd, Glengormley, Newtownabbey BT36 5DS");
      assert.equal(c.draft.pickupPlaceId, "gm");
      assert.equal(c.addressCheck, undefined);
      assert.equal(c.draft.airportCode, "BFS", "rest of the journey kept");
      assert.equal(c.draft.outboundTime, "09:00");
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /right pickup address/);
      const lookupsAfterConfirm = lookups;

      // Later messages don't look it up again.
      await processWhatsAppWebhook(said("a3", "2 passengers", "447700900401"), aenv);
      assert.equal(lookups, lookupsAfterConfirm);
      c = convo("447700900401");
      assert.equal(c.draft.passengers, 2);
      assert.equal(c.draft.pickupPlaceId, "gm");

      // Several matches: numbered full addresses + "Choose address" list with "None of these".
      await processWhatsAppWebhook(said("b1", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900402"), aenv);
      const several = sentMsgs.at(-1)!;
      assert.equal(several.interactive?.type, "list");
      assert.match(bodyOf(several), /1\. 12 Main St, Lisburn BT28 1AA[\s\S]*2\. 12 Main St, Ballyclare[\s\S]*3\. 12 Main St, Larne/);
      assert.equal(several.interactive.action.sections[0].rows.at(-1).title, "None of these");

      // None of these: asks for the full address with postcode; that one isn't looked up.
      await processWhatsAppWebhook(tapped("b2", "txt:address none", "447700900402"), aenv);
      assert.match(bodyOf(sentMsgs.at(-1)!), /full pickup address, including the postcode/);
      c = convo("447700900402");
      assert.equal(c.draft.pickupAddress, undefined);
      assert.equal(c.awaiting, "pickupAddress");
      assert.equal(c.draft.airportCode, "DUB", "destination kept");
      const before = lookups;
      await processWhatsAppWebhook(said("b3", "12 Main Street, Antrim BT41 4AA", "447700900402"), aenv);
      assert.equal(lookups, before, "address with a postcode is used as typed");
      assert.equal(convo("447700900402").draft.pickupAddress, "12 Main Street, Antrim BT41 4AA");

      // Typing something else instead of answering: handled normally, never re-asked.
      await processWhatsAppWebhook(said("c1", journey, "447700900403"), aenv);
      await processWhatsAppWebhook(said("c2", "3 passengers", "447700900403"), aenv);
      c = convo("447700900403");
      assert.equal(c.draft.passengers, 3);
      assert.equal(c.addressCheck, undefined);
      assert.ok(c.addressChecked?.includes("7 Glen Manor Road"));
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /right pickup address/);

      // Google down / no match: the chat carries on exactly as before.
      await processWhatsAppWebhook(said("d1", "From 5 Boom Road to Belfast International Airport tomorrow at 9am", "447700900404"), aenv);
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /right pickup address/);
      assert.equal(convo("447700900404").addressCheck, undefined);

      // Typing the address again instead of picking from the list (Cathrina, 16 Nov 2026):
      // a second list for the same address sends the quote form instead.
      const formEnv = { ...aenv, WHATSAPP_QUOTE_FORM: "all", WHATSAPP_QUOTE_FORM_ID: "1234567890" };
      // (Started with the form off, so the journey is already in the chat: a journey request
      // with the form on goes straight to the form, tested below.)
      await processWhatsAppWebhook(said("f1", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900406"), aenv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "list");
      assert.equal(convo("447700900406").addressListsShown?.pickupAddress, 1);
      await processWhatsAppWebhook(said("f2", "12 Main St Lisburn", "447700900406"), formEnv);
      const formMsg = sentMsgs.at(-1)!;
      assert.equal(formMsg.interactive?.type, "flow", "quote form sent instead of a second list");
      assert.match(bodyOf(formMsg), /search for the address from a list/);
      c = convo("447700900406");
      assert.equal(c.addressCheck, undefined);
      assert.equal(c.draft.airportCode, "DUB", "rest of the journey kept for the form");

      // Form switched off: the list is shown again rather than nothing.
      await processWhatsAppWebhook(said("g1", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900407"), aenv);
      await processWhatsAppWebhook(said("g2", "12 Main St Lisburn", "447700900407"), aenv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "list");

      // Picking from the first list resets it: no form for that.
      await processWhatsAppWebhook(said("h1", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900408"), aenv);
      await processWhatsAppWebhook(tapped("h2", "txt:address 1", "447700900408"), formEnv);
      c = convo("447700900408");
      assert.equal(c.draft.pickupPlaceId, "m1");
      assert.equal(c.addressListsShown?.pickupAddress, undefined);
      assert.notEqual(sentMsgs.at(-1)!.interactive?.type, "flow");

      // "Are you looking to make a booking?" (owner, 31 Dec 2026): "New" asks it instead of
      // asking for the pickup; Yes sends the quote form; No asks how we can help.
      const flows = () => sentMsgs.filter((m) => m.interactive?.type === "flow").length;
      const bookingIds = (m: Record<string, any>) => (m.interactive?.action?.buttons ?? []).map((b: any) => b.reply.id as string);
      const lookupsBeforeNew = lookups;
      await processWhatsAppWebhook(said("n1", "New", "447700900409"), formEnv);
      const bookingAsk = sentMsgs.at(-1)!;
      assert.match(bodyOf(bookingAsk), /Are you looking to make a booking\?/);
      assert.doesNotMatch(bodyOf(bookingAsk), /picked up from|pickup/i);
      const tag1 = convo("447700900409").bookingAsked!;
      assert.match(tag1, /^b[a-z0-9]{4}$/);
      assert.deepEqual(bookingIds(bookingAsk), [`txt:booking yes ~${tag1}`, `txt:booking no ~${tag1}`]);
      await processWhatsAppWebhook(tapped("n2", `txt:booking yes ~${tag1}`, "447700900409"), formEnv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "flow", "Yes sends the quote form");
      assert.match(bodyOf(sentMsgs.at(-1)!), /enter your journey/);
      assert.equal(convo("447700900409").bookingAsked, undefined);
      assert.equal(lookups, lookupsBeforeNew, "no address guessed");

      // The same Yes tapped again (duplicate or late): harmless, no second form.
      let flowsBefore = flows();
      const beforeDup = JSON.stringify(convo("447700900409"));
      await processWhatsAppWebhook(tapped("n2b", `txt:booking yes ~${tag1}`, "447700900409"), formEnv);
      assert.equal(flows(), flowsBefore, "no second form");
      assert.match(bodyOf(sentMsgs.at(-1)!), /from earlier, so nothing has changed/);
      assert.equal(JSON.stringify(convo("447700900409")), beforeDup, "chat unchanged");

      // A typed "yes" counts while the question is waiting.
      await processWhatsAppWebhook(said("n3", "new quote", "447700900410"), formEnv);
      await processWhatsAppWebhook(said("n4", "Yes please", "447700900410"), formEnv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "flow");

      // No: how can we help, and no form. A late tap on that question's Yes afterwards: no form.
      await processWhatsAppWebhook(said("n5", "Start again", "447700900411"), formEnv);
      const tag3 = convo("447700900411").bookingAsked!;
      await processWhatsAppWebhook(tapped("n6", `txt:booking no ~${tag3}`, "447700900411"), formEnv);
      assert.match(bodyOf(sentMsgs.at(-1)!), /How can we help\?/);
      assert.notEqual(sentMsgs.at(-1)!.interactive?.type, "flow");
      assert.equal(convo("447700900411").bookingAsked, undefined);
      flowsBefore = flows();
      await processWhatsAppWebhook(tapped("n6b", `txt:booking yes ~${tag3}`, "447700900411"), formEnv);
      assert.equal(flows(), flowsBefore, "a late Yes after No sends no form");

      // The whole journey typed instead of answering: every journey request gets the form
      // (owner, 31 Dec 2026), opened with the typed address; the question is dropped.
      await processWhatsAppWebhook(said("n9", "New", "447700900414"), formEnv);
      const tag4 = convo("447700900414").bookingAsked!;
      flowsBefore = flows();
      await processWhatsAppWebhook(said("n10", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900414"), formEnv);
      let c4 = convo("447700900414");
      assert.equal(c4.bookingAsked, undefined);
      assert.equal(c4.draft.airportCode, "DUB");
      assert.equal(flows(), flowsBefore + 1, "the journey gets the form");
      assert.match(bodyOf(sentMsgs.at(-1)!), /To get your fixed price, tap below and enter your journey/);
      assert.equal(c4.addressCheck, undefined, "no address list guessed");
      // ...and a late tap on that question's Yes afterwards: no second form.
      await processWhatsAppWebhook(tapped("n11", `txt:booking yes ~${tag4}`, "447700900414"), formEnv);
      assert.equal(flows(), flowsBefore + 1);

      // A journey already being put together in the chat (started with the form off), with an
      // address list waiting: changes to it are handled as before, not sent a form.
      await processWhatsAppWebhook(said("n10b", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900414"), aenv);
      assert.ok(convo("447700900414").addressCheck, "an address list waits");

      // "New" while an address list waits: a fresh quote and the booking question.
      await processWhatsAppWebhook(said("n12", "New", "447700900414"), formEnv);
      c4 = convo("447700900414");
      assert.equal(c4.addressCheck, undefined);
      assert.ok(c4.bookingAsked);
      assert.match(bodyOf(sentMsgs.at(-1)!), /Are you looking to make a booking\?/);

      // A booking reference while the question waits: looked up as usual, no form, and the
      // question is dropped, so its old Yes afterwards changes nothing.
      const tagRef = convo("447700900414").bookingAsked!;
      flowsBefore = flows();
      await processWhatsAppWebhook(said("n13", "MAT-0101", "447700900414"), formEnv);
      assert.equal(flows(), flowsBefore);
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /Are you looking to make a booking/);
      assert.equal(convo("447700900414").bookingAsked, undefined, "booking reference drops the question");
      await processWhatsAppWebhook(tapped("n13b", `txt:booking yes ~${tagRef}`, "447700900414"), formEnv);
      assert.equal(flows(), flowsBefore, "old Yes after a booking check: no form");
      assert.match(bodyOf(sentMsgs.at(-1)!), /from earlier, so nothing has changed/);

      // "Send me the form" while the question waits: one form, the question dropped, its old Yes stale.
      await processWhatsAppWebhook(said("n13c", "New", "447700900417"), formEnv);
      const tagForm = convo("447700900417").bookingAsked!;
      flowsBefore = flows();
      await processWhatsAppWebhook(said("n13d", "form", "447700900417"), formEnv);
      assert.equal(flows(), flowsBefore + 1, "the form asked for");
      assert.equal(convo("447700900417").bookingAsked, undefined);
      await processWhatsAppWebhook(tapped("n13e", `txt:booking yes ~${tagForm}`, "447700900417"), formEnv);
      assert.equal(flows(), flowsBefore + 1, "old Yes after a direct form: no second form");

      // Paused for the owner: a tap is not answered and nothing is sent.
      await processWhatsAppWebhook(said("n14", "New", "447700900415"), formEnv);
      const tag5 = convo("447700900415").bookingAsked!;
      akv.set("whatsapp:paused:447700900415", "owner");
      const sentBeforePause = sentMsgs.length;
      await processWhatsAppWebhook(tapped("n15", `txt:booking yes ~${tag5}`, "447700900415"), formEnv);
      assert.equal(sentMsgs.length, sentBeforePause, "paused: nothing sent");
      akv.delete("whatsapp:paused:447700900415");

      // "Stop" while the question waits: no form.
      flowsBefore = flows();
      await processWhatsAppWebhook(said("n16", "stop", "447700900415"), formEnv);
      assert.equal(flows(), flowsBefore);

      // WhatsApp refuses the form: the chat asks for the journey instead.
      await processWhatsAppWebhook(said("n17", "New", "447700900416"), formEnv);
      const tag6 = convo("447700900416").bookingAsked!;
      const okFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        if (String(url).startsWith("https://graph.facebook.com/") && body.includes('"type":"flow"')) {
          return new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });
        }
        return okFetch(url, init);
      }) as typeof fetch;
      try {
        flowsBefore = flows();
        await processWhatsAppWebhook(tapped("n18", `txt:booking yes ~${tag6}`, "447700900416"), formEnv);
        assert.equal(flows(), flowsBefore);
        assert.match(bodyOf(sentMsgs.at(-1)!), /Where would you like picking up from/);
        assert.equal(convo("447700900416").awaiting, "pickupAddress");

        // "Get a quote" on the menu with an older quote in the chat, and the form refused: a new
        // journey is asked for and the old quote is not picked up again.
        await processWhatsAppWebhook(said("n19", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900418"), aenv);
        assert.equal(convo("447700900418").draft.airportCode, "DUB", "an older quote is in the chat");
        await processWhatsAppWebhook(tapped("n20", "txt:menu quote", "447700900418"), formEnv);
        assert.equal(flows(), flowsBefore);
        assert.match(bodyOf(sentMsgs.at(-1)!), /Where would you like picking up from/);
        const c8 = convo("447700900418");
        assert.deepEqual(c8.draft, {}, "the old journey is not resurrected");
        assert.equal(c8.addressCheck, undefined);
        // A new journey typed with an older quote in the chat, and the form refused: the chat goes
        // on with the new journey, never the older quote's draft (Dot, 31 Dec 2026).
        const oldKey = [...akv.keys()].find((k) => k.includes("conv") && k.includes("447700900418"))!.replace("447700900418", "447700900417");
        akv.set(oldKey, JSON.stringify({
          stage: "quoted",
          draft: { pickupAddress: "12 Example Street, Lisburn BT28 1AA", dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false, outboundDate: "2027-05-19", outboundTime: "09:00", passengers: 3, suitcases: 2, flightNumber: "EI1234" },
          lastQuoteUrl: "https://example.invalid/q/old",
          updatedAt: new Date().toISOString(),
        }));
        await processWhatsAppWebhook(said("n22", "From 3 Example Avenue, Bangor to Belfast International Airport on 20 May 2027 at 6am", "447700900417"), formEnv);
        assert.equal(flows(), flowsBefore, "the form was refused");
        const c9 = convo("447700900417");
        assert.notEqual(c9.draft.airportCode, "DUB", "the older Dublin quote is not picked up again");
        assert.doesNotMatch(String(c9.draft.dropoffAddress ?? ""), /Dublin/);
        assert.notEqual(c9.draft.passengers, 3, "the older quote's passengers are not carried over");
        assert.equal(c9.draft.flightNumber, undefined, "the older quote's flight is not carried over");
        assert.equal(c8.awaiting, "pickupAddress");
      } finally {
        globalThis.fetch = okFetch;
      }

      // A journey typed straight away (no "New" first): the form, opened with the typed address.
      flowsBefore = flows();
      const lookupsBeforeJourney = lookups;
      await processWhatsAppWebhook(said("j1", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900419"), formEnv);
      assert.equal(flows(), flowsBefore + 1);
      const jForm = sentMsgs.at(-1)!;
      assert.match(bodyOf(jForm), /To get your fixed price, tap below and enter your journey/);
      const jToken = jForm.interactive.action.parameters.flow_token as string;
      const jSession = JSON.parse(akv.get(`whatsapp:quote-form:session:${jToken}`)!);
      // The customer enters the address in the form; a named airport, the date, time and
      // passengers are filled in from the chat (owner, 31 Dec 2026).
      assert.equal(jSession.prefill.pickup, "", "the typed street address is not filled in");
      assert.match(jSession.prefill.dropoff, /Dublin Airport/);
      assert.match(jSession.prefill.date ?? "", /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(jSession.prefill.time, "09:00");
      assert.equal(jSession.schema, 1, "pinned to the Flow published now (setting unset)");
      // A group for the 8-Seater Minibus gets the form too. Its starting price waits for the priced
      // reply, where it is only named when believable for the journey (#1429 rule).
      flowsBefore = flows();
      await processWhatsAppWebhook(said("j4", "From 12 Main Street to Dublin Airport tomorrow at 9am, 6 passengers", "447700900424"), formEnv);
      assert.equal(flows(), flowsBefore + 1, "the form for an 8-Seater group too");
      assert.match(bodyOf(sentMsgs.at(-1)!), /we use our 8-Seater Minibus\.\n\nThanks! To get your fixed price, tap below/);
      const j4Token = sentMsgs.at(-1)!.interactive.action.parameters.flow_token as string;
      assert.equal(JSON.parse(akv.get(`whatsapp:quote-form:session:${j4Token}`)!).prefill.passengers, 6, "the group size carried into the form");
      assert.equal(lookups, lookupsBeforeJourney, "no Google lookup before the form");
      assert.equal(convo("447700900419").addressCheck, undefined);
      // A question about one place is answered as before, no form.
      flowsBefore = flows();
      await processWhatsAppWebhook(said("j2", "Do you go to Dublin Airport?", "447700900422"), formEnv);
      assert.equal(flows(), flowsBefore);
      // Form switched off: the journey is handled as before (address list).
      await processWhatsAppWebhook(said("j3", "From 12 Main Street to Dublin Airport tomorrow at 9am", "447700900423"), aenv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "list");

      // "Get a quote" on the welcome menu: the form straight away.
      await processWhatsAppWebhook(tapped("n7", "txt:menu quote", "447700900412"), formEnv);
      assert.equal(sentMsgs.at(-1)!.interactive?.type, "flow");

      // Form switched off: "New" works as before (no booking question).
      await processWhatsAppWebhook(said("n8", "New", "447700900413"), aenv);
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /Are you looking to make a booking/);
      // Only a postcode and house number for the destination, from the website's prefilled
      // request style or typed: the full address is asked for, and nothing is priced
      // (owner, 31 Dec 2026). The airport end is never asked.
      for (const env of [aenv, { ...aenv, WHATSAPP_ADDRESS_CHECK: undefined }]) {
        const who = env === aenv ? "447700900420" : "447700900421";
        const sentBefore = sentMsgs.length;
        await processWhatsAppWebhook(said(`pc1${who}`, "From Belfast International Airport to 12 BT28 1AA tomorrow at 9am, 1 passenger", who), env);
        assert.equal(sentMsgs.length, sentBefore + 1);
        assert.match(bodyOf(sentMsgs.at(-1)!), /full destination address for "12 BT28 1AA"/);
        const cp = convo(who);
        assert.equal(cp.stage, "collecting");
        assert.equal(cp.awaiting, "dropoffAddress");
        assert.equal(cp.lastQuoteUrl, undefined, "no price");
        // "yes" can't price it either.
        await processWhatsAppWebhook(said(`pc2${who}`, "yes", who), env);
        assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /£\d/);
        assert.equal(convo(who).lastQuoteUrl, undefined);
      }
      // The full address sent: the chat carries on with it.
      await processWhatsAppWebhook(said("pc3", "12 Example Street, Lisburn BT28 1AA", "447700900421"), { ...aenv, WHATSAPP_ADDRESS_CHECK: undefined });
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /full destination address/);
      assert.match(convo("447700900421").draft.dropoffAddress ?? "", /Example Street/);

      // Switch off (default): no lookups at all.
      const offBefore = lookups;
      await processWhatsAppWebhook(said("e1", journey, "447700900405"), { ...aenv, WHATSAPP_ADDRESS_CHECK: undefined });
      assert.equal(lookups, offBefore);
      assert.doesNotMatch(bodyOf(sentMsgs.at(-1)!), /right pickup address/);
    } finally {
      Object.assign(whatsAppAddressLookup, realLookup);
      globalThis.fetch = realFetch;
    }
  }

  {
    // Fictional message shaped like a real one: "Trying to get a quote…" once put "Trying" down as the pickup.
    const at = new Date("2026-12-01T10:00:00Z");
    const d = decideWhatsAppReply(
      null,
      "Trying to get a quote for a taxi pick up at Dromore to Belfast city airport Saturday 05/12/26 leaving 07.30. Thanks",
      { now: at },
    );
    assert.equal(d.conversation.draft.pickupAddress, "Dromore");
    assert.equal(d.conversation.draft.airportCode, "BHD");
    assert.equal(d.conversation.draft.fromAirport, false);
    assert.equal(d.conversation.draft.outboundDate, "2026-12-05");
    assert.equal(d.conversation.draft.outboundTime, "07:30", "a full stop after the time is fine");
    assert.doesNotMatch(d.reply, /Trying/);
    for (const [msg, pickup] of [
      ["I want to get a price to be picked up from Lisburn to Belfast International", "Lisburn"],
      ["Need to book a taxi from Newry to Dublin Airport", "Newry"],
      ["Hoping to get a quote, collect from 12 Main Street Lisburn to BFS", "12 Main Street Lisburn"],
    ] as const) {
      const r = decideWhatsAppReply(null, msg, { now: at });
      assert.equal(r.conversation.draft.pickupAddress, pickup, msg);
    }
    // Dotted dates are still dates, not times.
    assert.deepEqual(extractClockTimes("on 14.11.2026 at 10:30"), ["10:30"]);
    console.log("OK  'Trying to … pick up at Dromore to BHD' reads Dromore, and 07.30. is the time");
  }

  console.log("\nAll WhatsApp quote assistant checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Quotes are priced without the optional Express (barrier) fee; the chat doesn't mention it
// (owner, 30 Oct 2026) — customers see the option on the booking page.
assert.equal(whatsAppDraftToQuoteBody({} as never).expressDropOffSelected, false);
assert.doesNotMatch(
  buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", optionalExpressFeeLabel: "£5" }),
  /Express|£5|terminal access/,
);
assert.doesNotMatch(
  buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x" }),
  /Express/,
);

// The website's booking-help button hands straight to the team.
assert.equal(
  detectWhatsAppIntent("Hi, I'm having trouble completing my online booking on the My Airport Taxi NI website. Can you help?"),
  "agent",
);
assert.equal(detectWhatsAppIntent("BT9 6AA to Belfast International Friday 5am"), null);

// Questions that don't change the journey are answered (AI in the Worker), not met
// with the quote link again. Journey details still go through the quote flow.
{
  const now = new Date("2026-10-28T09:00:00Z");
  const quoted: WhatsAppConversation = {
    stage: "quoted",
    updatedAt: now.toISOString(),
    lastQuoteUrl: "https://example.test/q",
    draft: {
      pickupAddress: "BT9 6AA", dropoffAddress: "Belfast International Airport", airportCode: "BFS",
      fromAirport: false, returnJourney: false, outboundDate: "2026-10-30", outboundTime: "05:00",
      passengers: 2, suitcases: 2,
    },
  };
  const q = decideWhatsAppReply(quoted, "Do you have child seats?", { now });
  assert.equal(q.action, "answer");
  assert.match(q.reply, /booking link is above/, "fallback kept when AI is unavailable");
  assert.equal(decideWhatsAppReply(quoted, "How long will the driver wait if my flight is late", { now }).action, "answer");
  assert.equal(decideWhatsAppReply(null, "Do you go to Dublin airport?", { now }).action, "answer");
  assert.notEqual(decideWhatsAppReply(quoted, "make it 3 passengers", { now }).action, "answer");
  assert.equal(isWhatsAppQuestion("BT9 6AA to BFS Friday 5am"), false);
  assert.equal(isWhatsAppQuestion("can I pay cash"), true);
}

// Claude-led chat: a hello gets the menu; anything conversational is written by the AI,
// with the next journey detail passed along; fixed replies stay as the fallback.
{
  const now = new Date("2026-10-28T09:00:00Z");
  const hi = decideWhatsAppReply(null, "Hello 👋", { now, profileName: "Sam Taylor" });
  assert.equal(hi.action, "none");
  assert.deepEqual(hi.buttons?.map((b) => b.id), ["txt:menu quote", "txt:menu question", "txt:menu booking"]);
  assert.match(hi.reply, /^Hi Sam/);
  assert.equal(isWhatsAppGreeting("good morning!"), true);
  assert.equal(isWhatsAppGreeting("thanks for the help"), false);

  const chatty = decideWhatsAppReply(null, "thanks, you were great last time", { now });
  assert.equal(chatty.action, "answer", "non-greeting first message goes to the AI");
  assert.equal(chatty.buttons, undefined);

  const menuQuote = decideWhatsAppReply(null, "menu quote", { now });
  assert.equal(menuQuote.action, "none");
  assert.equal(menuQuote.conversation.awaiting, "pickupAddress");
  assert.match(menuQuote.reply, /picking up from/);
  assert.equal(parseWhatsAppMenuChoice("Menu Booking"), "booking");
  assert.match(decideWhatsAppReply(null, "menu question", { now }).reply, /what would you like to know/);

  const step = decideWhatsAppReply(menuQuote.conversation, "BT9 6AA to Belfast City Airport", { now });
  assert.equal(step.action, "answer");
  assert.deepEqual(step.ai, { askFor: "outboundDate", justUpdated: true });
  assert.match(step.reply, /What date/, "fixed question is the fallback");

  const aside = decideWhatsAppReply(step.conversation, "brilliant, my wife will be travelling too", { now });
  assert.equal(aside.action, "answer");
  assert.equal(aside.ai?.askFor, "outboundDate");

  assert.equal(describeWhatsAppField("suitcases"), "how many suitcases (0 is fine)");
  assert.equal(describeWhatsAppDraft({ pickupAddress: "BT9 6AA", passengers: 2 }), "From: BT9 6AA\nPassengers: 2");
  console.log("OK  Claude-led chat routing and quick menu");
}

// Airports and Grand Central on either side of "X to Y" pick the right place and direction.
{
  const now = new Date("2026-10-29T09:00:00Z");
  const GC = "Grand Central Station, Belfast BT12 5DR";
  const route = (text: string) => decideWhatsAppReply(null, text, { now }).conversation.draft;
  const cases: Array<[string, string | undefined, string | undefined, boolean | undefined]> = [
    ["Dublin airport to Belfast", "Dublin Airport", "Belfast", true],
    ["Dublin to Grand Central", "Dublin Airport", GC, true],
    ["Dublin airport T2 to Lisburn", "Dublin Airport", "Lisburn", true],
    ["Dublin airport terminal 1 to Belfast city centre", "Dublin Airport", "Belfast city centre", true],
    ["pick up at grand central station going to BT36 7FU", GC, "BT36 7FU", undefined],
    ["grand central to dublin airport", GC, "Dublin Airport", false],
    ["Hi, how much from Dublin airport to Banbridge tomorrow at 6pm?", "Dublin Airport", "Banbridge", true],
    ["I need a taxi to Belfast City Airport", undefined, "Belfast City Airport", false],
    ["BT9 6AA to Belfast City Airport", "BT9 6AA", "Belfast City Airport", false],
  ];
  for (const [text, from, to, fromAirport] of cases) {
    const d = route(text);
    assert.equal(d.pickupAddress, from, `${text}: pickup`);
    assert.equal(d.dropoffAddress, to, `${text}: drop-off`);
    assert.equal(d.fromAirport, fromAirport, `${text}: direction`);
  }
  assert.equal(route("BT9 6AA to BFS on 14/11 at 5am").outboundDate, "2026-11-14", "day/month without a year");
  assert.equal(parseShortDayMonth("5/1", now), "2027-01-05", "a passed date is next year");
  assert.equal(parseShortDayMonth("4.30pm", now), null);
  console.log("OK  airports and Grand Central routes, short dates");
}

// "Too expensive" after a price: explain the value (fixed price, pre-booked driver,
// flight monitoring, 60 minutes' airport waiting, modern vehicles) — never a discount.
{
  const now = new Date("2026-10-29T09:00:00Z");
  const quoted: WhatsAppConversation = {
    stage: "quoted",
    updatedAt: now.toISOString(),
    lastQuoteUrl: "https://example.test/q",
    draft: {
      pickupAddress: "Dublin Airport", dropoffAddress: "Lisburn", airportCode: "DUB", fromAirport: true,
      returnJourney: false, outboundDate: "2026-11-05", outboundTime: "14:00", passengers: 2, suitcases: 2,
    },
  };
  for (const t of ["That's too expensive", "bit pricey", "can you do it cheaper?", "any discount?"]) {
    assert.equal(isWhatsAppPriceObjection(t), true, t);
  }
  assert.equal(isWhatsAppPriceObjection("How long will the driver wait"), false);
  // "Too expensive" (and only that) gets the one-time 5% book-now offer, priced by the Worker.
  assert.equal(decideWhatsAppReply(quoted, "that's too expensive", { now }).action, "discount");
  assert.equal(decideWhatsAppReply(quoted, "£250 is a bit steep", { now }).action, "discount");
  assert.equal(decideWhatsAppReply(quoted, "any discount?", { now }).action, "answer", "asking for a discount is not 'too expensive'");
  assert.equal(isWhatsAppTooExpensive("that's not too expensive actually"), false);
  // Waiting time shown is only the one for this journey's pickup (owner, 30 Oct 2026).
  const offer = buildWhatsAppDiscountOfferReply({
    previousAmountLabel: "£250",
    amountLabel: "£237.50",
    bookingUrl: "https://example.test/d",
    journey: { airportCode: "DUB", fromAirport: true, returnJourney: false },
  });
  for (const re of [/Fixed fare/i, /Pre-booked driver/i, /60 minutes/, /24 hours before collection/, /\*5% off\*/, /\*£237\.50\* \(was £250\)/, /example\.test\/d/]) {
    assert.match(offer, re);
  }
  // Second time: no second discount — explain what's included instead.
  const d = decideWhatsAppReply({ ...quoted, discountOffered: true }, "that's too expensive", { now });
  assert.equal(d.action, "answer");
  assert.equal(d.ai?.priceObjection, true);
  for (const re of [/fixed fare/, /pre-booked driver/, /monitor your flight/, /60 minutes/, /24 hours before pickup for a full refund/]) {
    assert.match(d.reply, re);
  }
  assert.doesNotMatch(d.reply, /high.spec/i);
  assert.doesNotMatch(d.reply, /discount|£/);
  // Benefits shown with the price; waiting time only for this journey's pickup.
  // Wording from shared/quote-benefits.ts (owner, 19 Dec 2026); `now` keeps the 24-hour window open.
  const priced = buildWhatsAppQuoteReply({
    amountLabel: "£250",
    bookingUrl: "https://example.test/q",
    journey: quoted.draft,
    now,
  });
  for (const re of [/Fixed fare/, /Pre-booked driver/, /Flight monitoring/, /60 minutes/, /Free cancellation up to 24 hours before collection/]) {
    assert.match(priced, re, "benefits shown with the price");
  }
  assert.doesNotMatch(priced, /10 minutes/, "airport pickup: no 10-minute line");
  assert.doesNotMatch(priced, /high.spec/i, "no 'high-spec' wording (owner, 30 Oct 2026)");
  console.log("OK  price objection explains what is included");
}

// Same place for pickup and drop-off is never quoted; dates/times aren't read as places.
{
  const now = new Date("2026-10-29T08:50:00Z");
  let c: WhatsAppConversation | null = null;
  const say = (t: string) => { const d = decideWhatsAppReply(c, t, { now }); c = d.conversation; return d; };
  say("menu quote");
  say("Belfast International Airport");
  const same = say("Belfast International Airport");
  assert.match(same.reply, /both Belfast International Airport/);
  assert.notEqual(c!.draft.pickupAddress, c!.draft.dropoffAddress);
  const route = (t: string) => decideWhatsAppReply(null, t, { now }).conversation.draft;
  assert.equal(route("Belfast International Airport to Glengormley 8th November 5am 2 passengers").dropoffAddress, "Glengormley");
  assert.equal(route("Pick up at 5am on 8th November going to Belfast international airport").pickupAddress, undefined);
  assert.equal(route("Going to Belfast international airport").pickupAddress, undefined);
  assert.equal(route("picked up at 5am on the 8th of November to Belfast international airport").outboundDate, "2026-11-08");
  console.log("OK  same pickup/drop-off rejected; dates and times aren't places");
}

// Just a town: ask for the full address (landmarks, businesses, postcodes are fine).
{
  const now = new Date("2026-10-29T08:50:00Z");
  for (const t of ["Lisburn", "Belfast", "Newtownabbey"]) assert.equal(isWhatsAppTownOnlyAddress(t), true, t);
  for (const t of ["12 Main Street, Lisburn", "BT36 7FU", "Glen Manor Road Glengormley", "Europa Hotel", "Royal Victoria Hospital", "Belfast city centre", "Belfast International Airport", "Grand Central Station, Belfast BT12 5DR"]) {
    assert.equal(isWhatsAppTownOnlyAddress(t), false, t);
  }
  let c: WhatsAppConversation | null = null;
  const say = (t: string) => { const d = decideWhatsAppReply(c, t, { now }); c = d.conversation; return d; };
  const ask = say("Glengormley to Belfast International Airport on 8/11 at 5am, 2 passengers, no luggage, one way");
  assert.match(ask.reply, /full pickup address in Glengormley/);
  assert.equal(c!.awaiting, "pickupAddress");
  say("7 Glen Manor Road");
  assert.equal(c!.draft.pickupAddress, "7 Glen Manor Road, Glengormley", "town kept with the street");
  assert.equal(c!.stage, "confirming");
  console.log("OK  a town on its own asks for the full address");
}

// Delivery failures reported later by status webhooks are surfaced on /whatsapp/status.
{
  const parsed = parseWhatsAppWebhook({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { statuses: [
      { id: "wamid.ok", status: "delivered", recipient_id: "447700900123" },
      { id: "wamid.bad", status: "failed", recipient_id: "447700900123", timestamp: "1", errors: [{ code: 131037, title: "Display name approval", error_data: { details: "needs display name approval" } }] },
    ] } }] }],
  });
  if (parsed.failures.length !== 1 || parsed.failures[0].code !== 131037 || !parsed.failures[0].error.includes("131037")) {
    throw new Error("status webhook failure not parsed");
  }
  console.log("OK  failed delivery statuses are parsed for diagnostics");
}

// Reactions, edits, photo captions and emoji (customer chat, 7 Nov 2026).
{
  const wrap = (m: Record<string, unknown>) => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "wamid.x", from: "447700900123", timestamp: "1", ...m }] } }] }],
  });
  const reaction = parseWhatsAppWebhook(wrap({ type: "reaction", reaction: { message_id: "wamid.y", emoji: "🤟" } })).messages[0];
  assert.equal(reaction.type, "reaction");
  assert.equal(reaction.reactionEmoji, "🤟");
  const edit = parseWhatsAppWebhook(
    wrap({ type: "edit", edit: { original_message_id: "wamid.orig", message: { type: "text", text: { body: "Flight lands at 0031" } } } }),
  ).messages[0];
  assert.equal(edit.editOf, "wamid.orig");
  assert.equal(edit.text, "Flight lands at 0031");
  const captioned = parseWhatsAppWebhook(wrap({ type: "image", image: { caption: "Pick me up here" } })).messages[0];
  assert.equal(captioned.text, "Pick me up here");
  assert.equal(parseWhatsAppWebhook(wrap({ type: "image", image: {} })).messages[0].text, "");
  for (const t of ["Yes 😊", "yes please 🙌", "Yes 👍🏻", "👍", "👍🏽", "👌", "✅"]) {
    assert.equal(detectWhatsAppIntent(t), "confirm", t);
  }
  for (const t of ["😂", "🙏", "❤️", "👍 but change the time"]) assert.notEqual(detectWhatsAppIntent(t), "confirm", t);
  assert.equal(detectWhatsAppIntent("New 🙂"), "reset");
  console.log("OK  reactions, edits, photo captions and emoji are read");
}

// The owner's own WhatsApp messages and automatic booking messages are kept in the chat (10 Nov 2026).
{
  const echoed = parseWhatsAppWebhook({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "smb_message_echoes", value: { message_echoes: [
      { id: "wamid.owner1", from: "447549815538", to: "447700900123", timestamp: "1", type: "text", text: { body: "Driver will be there at 00:45" } },
    ] } }] }],
  }).echoes[0];
  assert.equal(echoed.text, "Driver will be there at 00:45");
  assert.equal(echoed.to, "447700900123");
  console.log("OK  owner's own WhatsApp replies are read into the chat");
}

// A booking reference sent on WhatsApp is looked up for the assistant (11 Nov 2026).
void (async () => {
  const { bookingRefsIn, isBookingRefOnlyMessage, describeBookingsForAi } = await import(
    "../workers/addresses/src/whatsapp-handlers"
  );
  assert.deepEqual(bookingRefsIn(["Can I change MAT-0042 to 6pm?", "Customer: my ref is mat 1234"]), ["MAT-0042", "MAT-1234"]);
  assert.equal(isBookingRefOnlyMessage("MAT-1234"), true);
  assert.equal(isBookingRefOnlyMessage("Hi, my booking ref is MAT-1234 thanks"), true);
  assert.equal(isBookingRefOnlyMessage("MAT-1234 can we move the pickup to 6pm instead?"), false);

  const kv = new Map<string, string>();
  const fakeStore = {
    async get(key: string, type?: string) {
      const v = kv.get(key);
      if (v == null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) { kv.set(key, value); },
    async delete(key: string) { kv.delete(key); },
    async list() { return { keys: [], list_complete: true }; },
  } as never;
  const booking = {
    paymentReference: "pay_1", customerReference: "MAT-0042", status: "confirmed", mobileNumber: "07700 900123",
    customerName: "Sam Test", pickupLabel: "Glengormley", dropoffLabel: "Belfast International Airport",
    tripDate: "2026-12-01", tripTime: "06:00", passengers: 2,
  };
  kv.set("booking:ref:pay_1", JSON.stringify(booking));
  kv.set("booking:customer-ref:MAT-0042", "pay_1");

  const own = await describeBookingsForAi(fakeStore, "447700900123", ["Can I change MAT-0042 to 6pm?"]);
  assert.match(own!, /MAT-0042: Glengormley to Belfast International Airport, 2026-12-01 at 06:00/);
  const other = await describeBookingsForAi(fakeStore, "447700900999", ["MAT-0042 change please"]);
  assert.match(other!, /different mobile number/);
  assert.doesNotMatch(other!, /Glengormley|Sam Test/);
  const missing = await describeBookingsForAi(fakeStore, "447700900123", ["it's MAT-9999"]);
  assert.match(missing!, /MAT-9999: no booking found/);
  console.log("OK  booking references sent on WhatsApp are looked up for the assistant");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

// A hotel in Dublin is an address, not Dublin Airport, and is checked on the map (12 Nov 2026).
void (async () => {
  const { applyClaudeLedUpdates } = await import("../shared/whatsapp-claude-led");
  const { whatsAppAddressFieldToCheck, parseWhatsAppAddressReply } = await import("../shared/whatsapp-address-check");
  const { newWhatsAppConversation, explicitAirportCode } = await import("../shared/whatsapp-quote-bot");
  const convo = newWhatsAppConversation(new Date());
  convo.draft.pickupAddress = "Boucher Playing Fields, Belfast BT12 6LR";
  convo.draft.pickupPlaceId = "p1";
  convo.draft.dropoffAddress = "Dublin Airport";
  convo.draft.airportCode = "DUB";
  convo.draft.fromAirport = false;
  applyClaudeLedUpdates(convo.draft, { dropoff: "The Mercantile Hotel, Dublin" });
  assert.equal(convo.draft.dropoffAddress, "The Mercantile Hotel, Dublin");
  assert.equal(convo.draft.airportCode, undefined);
  assert.equal(whatsAppAddressFieldToCheck(convo, { includePostcoded: true }), "dropoffAddress");
  assert.equal(explicitAirportCode("Dublin Airport"), "DUB");
  assert.equal(explicitAirportCode("Dublin city centre"), null);
  const check = { field: "pickupAddress" as const, typed: "x", options: [{ placeId: "a", address: "A" }, { placeId: "b", address: "B" }] };
  for (const t of ["Number 2.", "2", "option 2", "the second one"]) {
    const got = parseWhatsAppAddressReply(t, check);
    assert.equal(got?.kind === "pick" ? got.option.placeId : null, "b", t);
  }
  console.log("OK  a Dublin hotel is checked as an address; typed 'Number 2' picks option 2");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

// A pickup at Boucher Road on a Garth Brooks date is recognised as the concert (12 Nov 2026).
void (async () => {
  const { matchWhatsAppEvent, describeWhatsAppEventForAi } = await import("../shared/whatsapp-events");
  const now = new Date("2026-11-12T12:00:00Z");
  const onTheNight = matchWhatsAppEvent(
    { addresses: ["Boucher Playing Fields, Belfast BT12 6LR", "The Mercantile Hotel, Dublin"], dates: ["2027-05-21"] },
    now,
  );
  assert.equal(onTheNight?.event.id, "garth-brooks-belfast-2027");
  assert.equal(onTheNight?.date, "2027-05-21");
  assert.match(describeWhatsAppEventForAi(onTheNight!), /availability is limited/);
  assert.match(describeWhatsAppEventForAi(onTheNight!), /21 May 2027/);
  const noDateYet = matchWhatsAppEvent({ addresses: ["Boucher Playing Fields"], dates: [] }, now);
  assert.equal(noDateYet?.date, null);
  assert.doesNotMatch(describeWhatsAppEventForAi(noDateYet!), /availability is limited/);
  assert.equal(matchWhatsAppEvent({ addresses: ["Boucher Playing Fields"], dates: ["2027-06-10"] }, now), null);
  assert.equal(matchWhatsAppEvent({ addresses: ["Europa Hotel, Belfast"], dates: ["2027-05-21"] }, now), null);
  assert.equal(matchWhatsAppEvent({ addresses: ["Boucher Playing Fields"], dates: [] }, new Date("2027-06-01T00:00:00Z")), null);
  console.log("OK  Garth Brooks at Boucher Road is recognised from the journey");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
