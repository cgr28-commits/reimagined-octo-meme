/**
 * Checks for the in-WhatsApp quote form (12 Nov 2026): the encrypted data endpoint (playing
 * WhatsApp's part with the public key), each screen, sending the form, and a submitted form
 * being priced in the chat.
 *
 *   npx tsx scripts/check-whatsapp-quote-form.ts
 */
import assert from "node:assert/strict";
import { parseWhatsAppWebhook } from "../shared/whatsapp-cloud";
import { WHATSAPP_QUOTE_FORM_JSON, type QuoteFormSession } from "../shared/whatsapp-quote-form";
import { isWhatsAppQuoteFormRequest, processWhatsAppWebhook } from "../workers/addresses/src/whatsapp-handlers";
import {
  answerQuoteFormRequest,
  getQuoteFormKeyPair,
  handleQuoteFormRequest,
  quoteFormSessionKey,
} from "../workers/addresses/src/whatsapp-quote-form-endpoint";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    kv,
    store: {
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
      async list() {
        return { keys: [], list_complete: true };
      },
    } as never as KVNamespace,
  };
}

const b64 = (u8: ArrayBuffer | Uint8Array) => Buffer.from(u8 instanceof Uint8Array ? u8 : new Uint8Array(u8)).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** Encrypt a request the way WhatsApp does, with our public key. */
async function asWhatsApp(publicKeyPem: string, body: unknown) {
  const der = unb64(publicKeyPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
  const pub = await crypto.subtle.importKey("spki", der, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const rawAes = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", rawAes, "AES-GCM", false, ["encrypt", "decrypt"]);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, new TextEncoder().encode(JSON.stringify(body)));
  const encKey = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, pub, rawAes);
  return {
    request: { encrypted_flow_data: b64(data), encrypted_aes_key: b64(encKey), initial_vector: b64(iv) },
    async read(text: string) {
      const flipped = iv.map((b) => ~b & 0xff);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: flipped }, aes, unb64(text));
      return JSON.parse(new TextDecoder().decode(plain));
    },
  };
}

const post = (body: unknown) =>
  new Request("https://w.test/whatsapp/quote-form", { method: "POST", body: JSON.stringify(body) });

async function main() {
  // --- The Flow JSON: every routed screen exists; the last one submits.
  const ids = WHATSAPP_QUOTE_FORM_JSON.screens.map((s) => s.id);
  for (const [from, to] of Object.entries(WHATSAPP_QUOTE_FORM_JSON.routing_model)) {
    assert.ok(ids.includes(from as never), from);
    for (const t of to) assert.ok(ids.includes(t as never), t);
  }
  const last = WHATSAPP_QUOTE_FORM_JSON.screens.at(-1)!;
  assert.equal(last.id, "SUMMARY");
  assert.equal((last as { terminal?: boolean }).terminal, true);
  console.log("OK  form JSON: screens and routes line up");

  // --- One way by default; the return date/time only show once Return is picked.
  const details = WHATSAPP_QUOTE_FORM_JSON.screens.find((s) => s.id === "DETAILS")!;
  const kids = details.layout.children as Array<Record<string, unknown>>;
  const trip = kids.find((c) => c.name === "trip")!;
  assert.equal(trip["init-value"], "one_way");
  const tripOptions = trip["data-source"] as Array<{ id: string; "on-select-action": { payload: { show_return: boolean } } }>;
  assert.equal(tripOptions.find((o) => o.id === "return")!["on-select-action"].payload.show_return, true);
  assert.equal(tripOptions.find((o) => o.id === "one_way")!["on-select-action"].payload.show_return, false);
  for (const name of ["return_date", "return_time"]) {
    assert.equal(kids.find((c) => c.name === name)!.visible, "${data.show_return}", name);
  }
  console.log("OK  return date and time are hidden until Return is picked");

  // --- Encrypted endpoint: health check and opening the form, as WhatsApp sends them.
  const { store, kv } = memoryStore();
  const env = { TRACKING_STORE: store };
  const pair = await getQuoteFormKeyPair(store);
  assert.match(pair.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.equal((await getQuoteFormKeyPair(store)).privateKey, pair.privateKey, "key pair is kept");

  const ping = await asWhatsApp(pair.publicKeyPem, { version: "3.0", action: "ping" });
  let res = await handleQuoteFormRequest(post(ping.request), env as never);
  assert.equal(res.status, 200);
  assert.deepEqual(await ping.read(await res.text()), { data: { status: "active" } });

  const token = "qf_test";
  const session: QuoteFormSession = {
    phone: "447377515059",
    createdAt: new Date().toISOString(),
    places: {},
    prefill: { pickup: "Boucher Playing Fields", dropoff: "" },
  };
  kv.set(quoteFormSessionKey(token), JSON.stringify(session));
  const init = await asWhatsApp(pair.publicKeyPem, { version: "3.0", action: "INIT", flow_token: token });
  res = await handleQuoteFormRequest(post(init.request), env as never);
  const opened = await init.read(await res.text());
  assert.equal(opened.screen, "JOURNEY");
  assert.equal(opened.data.pickup_init, "Boucher Playing Fields");

  const unknown = await asWhatsApp(pair.publicKeyPem, { version: "3.0", action: "INIT", flow_token: "qf_nope" });
  res = await handleQuoteFormRequest(post(unknown.request), env as never);
  assert.equal(res.status, 427, "an expired form is refused");

  res = await handleQuoteFormRequest(post({ ...ping.request, encrypted_aes_key: b64(new Uint8Array(256)) }), env as never);
  assert.equal(res.status, 421, "undecryptable: WhatsApp refetches the key");
  console.log("OK  encrypted endpoint: health check, opening the form, expired forms, bad keys");

  // --- Screens, with a pretend Google lookup.
  const lookup = async (typed: string) =>
    /boucher/i.test(typed)
      ? [{ placeId: "b1", address: "Boucher Playing Fields, Belfast BT12 6LR" }]
      : /mercantile/i.test(typed)
        ? [{ placeId: "m1", address: "The Mercantile Hotel, 28 Dame St, Dublin 2, D02 EF83, Ireland" }]
        : [];
  const step = (screen: string, data: Record<string, unknown>) =>
    answerQuoteFormRequest(env as never, store, { action: "data_exchange", screen, data, flow_token: token }, lookup);
  let r = await step("JOURNEY", { pickup: "Boucher playing fields", dropoff: "The Mercantile hotel Dublin" });
  assert.equal((r.response as { screen: string }).screen, "ADDRESSES");
  r = await step("ADDRESSES", { pickup_choice: "p1", dropoff_choice: "d1" });
  assert.equal((r.response as { screen: string }).screen, "DETAILS");
  assert.equal((r.response as { data: { show_return: boolean } }).data.show_return, false, "opens on one way");
  r = await step("DETAILS", { date: "2027-05-21", time: "23:00", passengers: "4", suitcases: "0", trip: "one_way" });
  assert.equal((r.response as { screen: string }).screen, "SUMMARY");
  const saved = JSON.parse(kv.get(quoteFormSessionKey(token))!) as QuoteFormSession;
  assert.equal(saved.draft?.dropoffPlaceId, "m1");
  assert.equal(saved.draft?.airportCode, undefined, "a Dublin hotel isn't Dublin Airport");
  console.log("OK  screens: addresses picked from a list, journey ready to price");

  // --- Which Flow is published decides the shape of every answer (Dot, 31 Dec 2026): the Flow
  // published before 31 Dec only declares these data fields, so until the new Flow is published
  // (WHATSAPP_QUOTE_FORM_SCHEMA "2"), answers must use these and nothing else.
  const PUBLISHED_FLOW_DATA: Record<string, string[]> = {
    JOURNEY: ["pickup_init", "dropoff_init", "notice", "has_notice"],
    ADDRESSES: ["pickup_options", "dropoff_options", "notice", "has_notice"],
    DETAILS: ["min_date", "times", "passenger_options", "suitcase_options", "notice", "has_notice", "show_return"],
    SUMMARY: ["summary"],
  };
  const NEW_FLOW_DATA: Record<string, string[]> = Object.fromEntries(
    (WHATSAPP_QUOTE_FORM_JSON.screens as Array<{ id: string; data?: Record<string, unknown> }>).map((sc) => [sc.id, Object.keys(sc.data ?? {})]),
  );
  const fitsFlow = (declared: Record<string, string[]>, reply: { screen: string; data: Record<string, unknown> }, label: string) => {
    const allowed = declared[reply.screen];
    assert.ok(allowed, `${label}: ${reply.screen} is a screen of that Flow`);
    for (const key of Object.keys(reply.data)) assert.ok(allowed!.includes(key), `${label}: ${reply.screen}.${key} is declared by that Flow`);
    for (const key of allowed!) assert.ok(key in reply.data, `${label}: ${reply.screen}.${key} is sent`);
  };
  const env2 = { ...env, WHATSAPP_QUOTE_FORM_SCHEMA: "2" };
  const at = (e: typeof env, tok: string, screen: string, data: Record<string, unknown>) =>
    answerQuoteFormRequest(e as never, store, { action: screen === "INIT" ? "INIT" : "data_exchange", screen, data, flow_token: tok }, lookup)
      .then((x) => x.response as { screen: string; data: Record<string, unknown> });
  const newSession = (tok: string, prefill?: QuoteFormSession["prefill"], schema?: 1 | 2) =>
    kv.set(quoteFormSessionKey(tok), JSON.stringify({ phone: "447700900101", createdAt: new Date().toISOString(), places: {}, ...(schema ? { schema } : {}), ...(prefill ? { prefill } : {}) } satisfies QuoteFormSession));

  // The Flow published now (no WHATSAPP_QUOTE_FORM_SCHEMA): the answers are as before this change.
  {
    newSession("qf_old", { date: "2027-05-21", time: "09:00", passengers: 3, suitcases: 2 });
    let a = await at(env, "qf_old", "INIT", {});
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow");
    a = await at(env, "qf_old", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "The Mercantile hotel Dublin" });
    assert.equal(a.screen, "ADDRESSES");
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow");
    a = await at(env, "qf_old", "ADDRESSES", { pickup_choice: "p1", dropoff_choice: "d1" });
    assert.equal(a.screen, "DETAILS");
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow");
    a = await at(env, "qf_old", "DETAILS", { date: "", time: "" });
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow (error notice)");
    a = await at(env, "qf_old", "DETAILS", { date: "2027-05-21", time: "09:00", passengers: "3", suitcases: "2", trip: "one_way" });
    assert.equal(a.screen, "SUMMARY");
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow");
    // Airport to airport: the published Flow can only go JOURNEY → ADDRESSES.
    a = await at(env, "qf_old", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "Dublin Airport" });
    assert.equal(a.screen, "ADDRESSES", "the published Flow has no JOURNEY → DETAILS route");
    fitsFlow(PUBLISHED_FLOW_DATA, a, "published Flow");
    // Switching to the new Flow while this form is open: it keeps the Flow it was sent with
    // (legacy sessions have no schema pinned).
    newSession("qf_open", { date: "2027-05-21" });
    a = await at(env2, "qf_open", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "Dublin Airport" });
    assert.equal(a.screen, "ADDRESSES", "an open form sent with the old Flow keeps the old routing after the switch");
    fitsFlow(PUBLISHED_FLOW_DATA, a, "open old form after the switch");
    a = await at(env2, "qf_open", "ADDRESSES", { pickup_choice: "p1", dropoff_choice: "d1" });
    fitsFlow(PUBLISHED_FLOW_DATA, a, "open old form after the switch");
    console.log("OK  until the new Flow is published, every answer fits the published Flow exactly; open forms keep their Flow");
  }

  // --- The new Flow (WHATSAPP_QUOTE_FORM_SCHEMA "2"). A named airport needs no choosing
  // (owner, 31 Dec 2026): its list is hidden.
  {
    newSession("qf_air", { date: "2027-05-21", time: "09:00", passengers: 3, suitcases: 2 }, 2);
    let res = await at(env2, "qf_air", "INIT", {});
    fitsFlow(NEW_FLOW_DATA, res, "new Flow");
    res = await at(env2, "qf_air", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "The Mercantile hotel Dublin" });
    assert.equal(res.screen, "ADDRESSES");
    fitsFlow(NEW_FLOW_DATA, res, "new Flow");
    assert.equal(res.data.pickup_choose, false, "the airport list is hidden");
    assert.equal(res.data.dropoff_choose, true);
    assert.match(String(res.data.fixed_note), /Pickup: Belfast International/);
    res = await at(env2, "qf_air", "ADDRESSES", { dropoff_choice: "d1" });
    assert.equal(res.screen, "DETAILS", "no airport tap needed");
    fitsFlow(NEW_FLOW_DATA, res, "new Flow");
    assert.deepEqual([res.data.date_init, res.data.time_init, res.data.passengers_init, res.data.suitcases_init], ["2027-05-21", "09:00", "3", "2"]);
    // An error on the details screen keeps the same starting values.
    res = await at(env2, "qf_air", "DETAILS", { date: "", time: "" });
    assert.equal(res.screen, "DETAILS");
    fitsFlow(NEW_FLOW_DATA, res, "new Flow (error notice)");
    assert.deepEqual([res.data.date_init, res.data.time_init, res.data.passengers_init, res.data.suitcases_init], ["2027-05-21", "09:00", "3", "2"]);
    // What the customer chose wins over the starting values.
    res = await at(env2, "qf_air", "DETAILS", { date: "2027-05-22", time: "10:15", passengers: "2", suitcases: "1", trip: "one_way" });
    assert.equal(res.screen, "SUMMARY");
    fitsFlow(NEW_FLOW_DATA, res, "new Flow");
    const air = JSON.parse(kv.get(quoteFormSessionKey("qf_air"))!) as QuoteFormSession;
    assert.deepEqual([air.draft?.outboundDate, air.draft?.outboundTime, air.draft?.passengers, air.draft?.suitcases], ["2027-05-22", "10:15", 2, 1]);
    // Both ends airports: straight to the details. The same airport twice is refused.
    res = await at(env2, "qf_air", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "Dublin Airport" });
    assert.equal(res.screen, "DETAILS");
    fitsFlow(NEW_FLOW_DATA, res, "new Flow");
    res = await at(env2, "qf_air", "JOURNEY", { pickup: "Dublin Airport", dropoff: "Dublin Airport" });
    assert.equal(res.screen, "JOURNEY", "the same airport at both ends goes back to the first screen");
    // Nothing known, or values the form can't show (9 passengers, a time between the form's
    // quarter hours, 12 suitcases, a past date): the customer is asked, nothing is assumed.
    for (const [tok, prefill] of [["qf_none", undefined], ["qf_odd", { date: "2020-01-01", time: "09:07", passengers: 9, suitcases: 12 }]] as const) {
      newSession(tok, prefill, 2);
      await at(env2, tok, "JOURNEY", { pickup: "Boucher", dropoff: "Mercantile" });
      res = await at(env2, tok, "ADDRESSES", { pickup_choice: "p1", dropoff_choice: "d1" });
      fitsFlow(NEW_FLOW_DATA, res, "new Flow");
      assert.deepEqual([res.data.date_init, res.data.time_init, res.data.passengers_init, res.data.suitcases_init], ["", "", "", ""], `${tok}: nothing assumed`);
    }
    // A form sent with the new Flow keeps it even if the setting is switched back.
    res = await at(env, "qf_air", "JOURNEY", { pickup: "Belfast International Airport", dropoff: "Dublin Airport" });
    assert.equal(res.screen, "DETAILS", "a form sent with the new Flow keeps the new routing");
    fitsFlow(NEW_FLOW_DATA, res, "new form after switching back");
    console.log("OK  new Flow: a named airport needs no tap; known details carried in, changeable; nothing assumed");
  }

  // --- A submitted form arrives as an nfm_reply webhook.
  const submitted = parseWhatsAppWebhook({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              messages: [
                {
                  id: "wamid.form1",
                  from: "447377515059",
                  timestamp: "1",
                  type: "interactive",
                  interactive: {
                    type: "nfm_reply",
                    nfm_reply: { name: "flow", body: "Sent", response_json: JSON.stringify({ flow_token: token, submitted: "yes" }) },
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  }).messages[0]!;
  assert.equal(submitted.type, "quote_form");
  assert.equal(submitted.formToken, token);
  console.log("OK  submitted form is recognised");

  assert.ok(isWhatsAppQuoteFormRequest("form"));
  assert.ok(isWhatsAppQuoteFormRequest("Send me the form please"));
  assert.ok(!isWhatsAppQuoteFormRequest("I'll fill in the booking form on the website later"));

  // --- In the chat: "form" sends it; submitting it prices the journey.
  const sent: Array<Record<string, unknown>> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/whatsapp_business_encryption")) return new Response(JSON.stringify({ success: true }));
    if (u.startsWith("https://graph.facebook.com/")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out${sent.length}` }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
  const chatEnv = {
    TRACKING_STORE: store,
    WHATSAPP_ACCESS_TOKEN: "t",
    WHATSAPP_PHONE_NUMBER_ID: "123",
    WHATSAPP_APP_SECRET: "s",
    WHATSAPP_VERIFY_TOKEN: "v",
    WHATSAPP_QUOTE_FORM: "447377515059",
    WHATSAPP_QUOTE_FORM_ID: "1234567890",
    WHATSAPP_QUOTE_FORM_MODE: "draft",
  };
  const ts = String(Math.floor(Date.now() / 1000));
  const text = (id: string, body: string, from = "447377515059") => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages: [{ id, from, timestamp: ts, type: "text", text: { body } }] } }] }],
  });
  try {
    await processWhatsAppWebhook(text("wamid.f1", "form"), chatEnv as never);
    const form = sent.at(-1) as { interactive?: { type?: string; action?: { parameters?: Record<string, string> } } };
    assert.equal(form.interactive?.type, "flow");
    assert.equal(form.interactive?.action?.parameters?.flow_id, "1234567890");
    assert.equal(form.interactive?.action?.parameters?.mode, "draft");
    const newToken = form.interactive!.action!.parameters!.flow_token!;
    assert.ok(kv.get(quoteFormSessionKey(newToken)), "form session saved");
    console.log("OK  'form' sends the quote form (pilot number)");

    // Not on the pilot: "form" is just text for the bot (no form sent).
    const before = sent.length;
    await processWhatsAppWebhook(text("wamid.f2", "form", "447700900123"), chatEnv as never);
    assert.ok(sent.slice(before).every((m) => (m as { interactive?: { type?: string } }).interactive?.type !== "flow"));
    console.log("OK  not sent to numbers outside the pilot");

    // Fill it in, then submit.
    const fill = (screen: string, data: Record<string, unknown>) =>
      answerQuoteFormRequest(chatEnv as never, store, { action: "data_exchange", screen, data, flow_token: newToken }, lookup);
    await fill("JOURNEY", { pickup: "Boucher", dropoff: "Mercantile" });
    await fill("ADDRESSES", { pickup_choice: "p1", dropoff_choice: "d1" });
    await fill("DETAILS", { date: "2027-05-21", time: "23:00", passengers: "4", suitcases: "0", trip: "one_way" });
    // "New" asks "Are you looking to make a booking?" before the earlier form is submitted
    // (owner, 31 Dec 2026): the submission is still priced, never answered with another form.
    await processWhatsAppWebhook(text("wamid.f2b", "New"), chatEnv as never);
    assert.match(JSON.stringify(sent.at(-1)), /Are you looking to make a booking/);
    assert.ok(JSON.parse(kv.get("whatsapp:convo:447377515059")!).bookingAsked, "question waiting");
    const n = sent.length;
    await processWhatsAppWebhook(
      {
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                field: "messages",
                value: {
                  messages: [
                    {
                      id: "wamid.f3",
                      from: "447377515059",
                      timestamp: ts,
                      type: "interactive",
                      interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ flow_token: newToken }) } },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      chatEnv as never,
    );
    const convo = JSON.parse(kv.get("whatsapp:convo:447377515059")!);
    assert.equal(convo.draft.pickupPlaceId, "b1");
    assert.equal(convo.draft.dropoffPlaceId, "m1");
    assert.ok(!kv.get(quoteFormSessionKey(newToken)), "form used once");
    assert.ok(sent.length > n, "a reply was sent after the form");
    assert.ok(
      sent.slice(n).every((m) => (m as { interactive?: { type?: string } }).interactive?.type !== "flow"),
      "a submitted form is priced, not answered with another form",
    );
    assert.equal(convo.bookingAsked, undefined, "the booking question is cleared by the submission");
    const after = sent.slice(n).map((m) => JSON.stringify(m)).join("\n");
    assert.doesNotMatch(after, /expired/);
    console.log("OK  submitted form goes on the quote and is priced in the chat");
    console.log(`    reply: ${after.slice(0, 300)}`);

    // Submitting the same form again: expired.
    const m = sent.length;
    await processWhatsAppWebhook(
      {
        object: "whatsapp_business_account",
        entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "wamid.f4", from: "447377515059", timestamp: ts, type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ flow_token: newToken }) } } }] } }] }],
      },
      chatEnv as never,
    );
    assert.match(JSON.stringify(sent.slice(m)), /expired/);
    console.log("OK  a form can't be submitted twice");
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log("\nAll quote form checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
