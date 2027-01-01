/**
 * WhatsApp: an address that is only a UK postcode (and maybe a house number) is never priced
 * (owner, 31 Dec 2026). The chat asks for the full address with street and town first.
 *
 *   npm run test:safe -- scripts/check-whatsapp-postcode-only.ts
 *
 * Runs the real WhatsApp handler and quote engine (scripts/lib/fare-explanation-harness.ts) with
 * fictional customers, made-up postcodes and in-memory storage. Nothing is sent, charged or looked
 * up outside.
 */
import assert from "node:assert/strict";
import type { WhatsAppConversation } from "../shared/whatsapp-quote-bot";
import { processWhatsAppWebhook } from "../workers/addresses/src/whatsapp-handlers";
import { claudeLedClient } from "../workers/addresses/src/whatsapp-claude-led";
import { quoteFormSessionKey } from "../workers/addresses/src/whatsapp-quote-form-endpoint";
import { alex, BFS, casey, channelEnv, conversationOf, customerSays, firstQuotation, installOutsideStandIns, morgan, outbox, robin, taylor, type ChannelEnv, type SentMessage } from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};

let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const DAY = standardFareTestDate(20, "09:30");
const LATER = standardFareTestDate(27, "09:30");
/** Made-up postcode-only addresses (the fixtures' own postcodes, no street). */
const ONLY_A = "12 BT28 1AA";
const ONLY_B = "BT20 5AF";
const PRICE = /£\d|fixed fare|Book now/i;
const priced = (messages: SentMessage[]) => messages.some((m) => PRICE.test(m.body) || m.button === "Book now" || Boolean(m.url));
const asksFull = (messages: SentMessage[], which: "pickup" | "destination") =>
  messages.some((m) => new RegExp(`full ${which} address for "`).test(m.body));

async function seeded(env: ChannelEnv, phone: string, conversation: Partial<WhatsAppConversation>) {
  await env.TRACKING_STORE.put(
    `whatsapp:convo:${phone}`,
    JSON.stringify({ stage: "confirming", scheduleUpFront: true, updatedAt: new Date().toISOString(), ...conversation }),
  );
}

async function main() {
  await check("a pickup that is only a postcode, to the airport: asked for, never priced, then priced once the full address is in", async () => {
    const env = await channelEnv({});
    const sent = await firstQuotation(env, alex.whatsappId, {
      pickupAddress: ONLY_A, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, outboundDate: DAY, outboundTime: "09:30",
    });
    assert.ok(asksFull(sent, "pickup"), JSON.stringify(sent.map((m) => m.body)));
    assert.ok(!priced(sent));
    const c = await conversationOf(env, alex.whatsappId);
    assert.equal(c.stage, "collecting");
    assert.equal(c.awaiting, "pickupAddress");
    assert.equal(c.lastQuoteUrl, undefined);
    assert.ok(!priced(await customerSays(env, alex.whatsappId, "yes")), "a yes can't price it");
    // The full address given: the journey goes on as usual and is priced from it.
    await customerSays(env, alex.whatsappId, alex.address);
    const after = await conversationOf(env, alex.whatsappId);
    assert.equal(after.draft.pickupAddress, alex.address);
    const quote = after.stage === "confirming" ? await customerSays(env, alex.whatsappId, "yes") : [];
    assert.ok(priced(quote) || Boolean((await conversationOf(env, alex.whatsappId)).lastQuoteUrl), "priced once the address is full");
  });

  await check("a destination that is only a postcode, from the airport (the reported case): asked for, never priced", async () => {
    const env = await channelEnv({});
    const sent = await firstQuotation(env, casey.whatsappId, {
      pickupAddress: BFS, dropoffAddress: ONLY_A, airportCode: "BFS", fromAirport: true, outboundDate: DAY, outboundTime: "19:10",
    });
    assert.ok(asksFull(sent, "destination"));
    assert.ok(!priced(sent));
  });

  await check("neither end at an airport, both ends only a postcode: the pickup is asked for first, nothing priced", async () => {
    const env = await channelEnv({});
    const sent = await firstQuotation(env, robin.whatsappId, { pickupAddress: ONLY_A, dropoffAddress: ONLY_B, outboundDate: DAY, outboundTime: "09:30" });
    assert.ok(asksFull(sent, "pickup"));
    assert.ok(!priced(sent));
    // The pickup filled in: now the destination is asked for, still no price.
    const next = await customerSays(env, robin.whatsappId, robin.address);
    assert.ok(!priced(next));
    const yes = await customerSays(env, robin.whatsappId, "yes");
    assert.ok(!priced(yes), "the destination is still only a postcode");
    assert.equal((await conversationOf(env, robin.whatsappId)).lastQuoteUrl, undefined);
  });

  await check("a return journey with a postcode-only pickup: asked for, never priced", async () => {
    const env = await channelEnv({});
    const sent = await firstQuotation(env, morgan.whatsappId, {
      pickupAddress: ONLY_A, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, outboundDate: DAY, outboundTime: "09:30",
      returnJourney: true, returnDate: LATER, returnTime: "18:00",
    });
    assert.ok(asksFull(sent, "pickup"));
    assert.ok(!priced(sent));
  });

  await check("a postcode-only address with a Google place id (a postcode place from the form or an earlier pick): still asked for", async () => {
    const env = await channelEnv({});
    const sent = await firstQuotation(env, taylor.whatsappId, {
      pickupAddress: BFS, dropoffAddress: ONLY_A, dropoffPlaceId: "test-postcode-place", airportCode: "BFS", fromAirport: true,
      outboundDate: DAY, outboundTime: "09:30",
    });
    assert.ok(asksFull(sent, "destination"));
    assert.ok(!priced(sent));
  });

  await check("a full address is priced as before (Eircode-only is covered in check-whatsapp-quote-bot)", async () => {
    const env = await channelEnv({});
    const full = await firstQuotation(env, alex.whatsappId, {
      pickupAddress: alex.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, outboundDate: DAY, outboundTime: "09:30",
    });
    assert.ok(priced(full));
    assert.ok(!asksFull(full, "pickup"));
  });

  await check("a submitted quote form whose destination is only a postcode: asked for, not priced", async () => {
    const env = { ...(await channelEnv({})), WHATSAPP_QUOTE_FORM: "all", WHATSAPP_QUOTE_FORM_ID: "1234567890" };
    const token = "qf_postcode_only_test";
    await env.TRACKING_STORE.put(
      quoteFormSessionKey(token),
      JSON.stringify({
        phone: casey.whatsappId, createdAt: new Date().toISOString(), places: {},
        draft: { pickupAddress: BFS, dropoffAddress: ONLY_A, dropoffPlaceId: "test-postcode-place", airportCode: "BFS", fromAirport: true, outboundDate: DAY, outboundTime: "09:30", passengers: 1, suitcases: 1, returnJourney: false },
      }),
    );
    const before = outbox.length;
    await processWhatsAppWebhook(
      { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messaging_product: "whatsapp", contacts: [{ wa_id: casey.whatsappId, profile: { name: "Casey" } }], messages: [{ id: "wamid.form-pc", from: casey.whatsappId, timestamp: String(Math.floor(Date.now() / 1000)), type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ flow_token: token }) } } }] } }] }] },
      env as never,
    );
    const sent = outbox.slice(before);
    assert.ok(asksFull(sent, "destination"), JSON.stringify(sent.map((m) => m.body)));
    assert.ok(!priced(sent));
  });

  await check("Claude-led chat: Claude's get_price and ready_to_confirm can't price a postcode-only address", async () => {
    const env = { ...(await channelEnv({})), WHATSAPP_CLAUDE_LED: "all", ANTHROPIC_API_KEY: "test-key" };
    const turn = claudeLedClient.turn;
    const answers: unknown[] = [];
    claudeLedClient.turn = (async () => answers.shift() ?? null) as typeof turn;
    try {
      await seeded(env as never, morgan.whatsappId, {
        stage: "confirming",
        draft: { pickupAddress: BFS, dropoffAddress: ONLY_A, airportCode: "BFS", fromAirport: true, outboundDate: DAY, outboundTime: "09:30", passengers: 1, suitcases: 1, returnJourney: false },
      });
      answers.push({ action: "get_price", reply: "", updates: {} });
      const a = await customerSays(env as never, morgan.whatsappId, "yes please");
      assert.ok(asksFull(a, "destination"), JSON.stringify(a.map((m) => m.body)));
      assert.ok(!priced(a));
      answers.push({ action: "ready_to_confirm", reply: "Lovely.", updates: { dropoff: ONLY_A } });
      const b = await customerSays(env as never, morgan.whatsappId, `to ${ONLY_A}`);
      assert.ok(asksFull(b, "destination"));
      assert.ok(!priced(b));
    } finally {
      claudeLedClient.turn = turn;
    }
  });

  await check("after a quote, the address changed to only a postcode: yes and a price objection never send the older price as new", async () => {
    const env = { ...(await channelEnv({})), WHATSAPP_CLAUDE_LED: "all", ANTHROPIC_API_KEY: "test-key" };
    const turn = claudeLedClient.turn;
    const answers: unknown[] = [];
    claudeLedClient.turn = (async () => answers.shift() ?? null) as typeof turn;
    try {
      const first = await firstQuotation(env as never, robin.whatsappId, {
        pickupAddress: robin.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, outboundDate: DAY, outboundTime: "09:30",
      });
      assert.ok(priced(first), "the first, full address is priced");
      const firstUrl = (await conversationOf(env as never, robin.whatsappId)).lastQuoteUrl;
      answers.push({ action: "reply", reply: "No problem, I'll change that.", updates: { pickup: ONLY_A } });
      const changed = await customerSays(env as never, robin.whatsappId, `actually pick me up from ${ONLY_A}`);
      assert.ok(asksFull(changed, "pickup"), JSON.stringify(changed.map((m) => m.body)));
      assert.ok(!priced(changed));
      answers.push({ action: "get_price", reply: "", updates: {} });
      const yes = await customerSays(env as never, robin.whatsappId, "yes");
      assert.ok(!priced(yes), "yes: no price");
      answers.push({ action: "too_expensive", reply: "", updates: {} });
      const dear = await customerSays(env as never, robin.whatsappId, "that's too expensive");
      assert.ok(!priced(dear), `price objection: no price, old or new: ${JSON.stringify(dear.map((m) => m.body))}`);
      const c = await conversationOf(env as never, robin.whatsappId);
      assert.equal(c.draft.pickupAddress, ONLY_A);
      assert.ok(!c.lastQuoteUrl || c.lastQuoteUrl === firstUrl, "no new quotation was made");
    } finally {
      claudeLedClient.turn = turn;
    }
  });

  realLog(`\nAll ${groups} postcode-only address checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
