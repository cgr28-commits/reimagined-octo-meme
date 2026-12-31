/**
 * WhatsApp: groups for the 8-Seater Minibus (owner, 31 Dec 2026). They use the quote form like
 * everyone else and are told the starting price; while the minibus is on request, the submitted
 * journey gets the starting price and the owner confirms the exact fare.
 *
 *   npm run test:safe -- scripts/check-whatsapp-large-group.ts
 *
 * Real handler and quote engine (scripts/lib/fare-explanation-harness.ts), fictional customers,
 * in-memory storage. Nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { EIGHT_SEATER_STARTING_PRICE_GBP } from "../shared/request-starting-prices";
import { buildWhatsAppLargeGroupFromLine, buildWhatsAppLargeGroupRequestReply } from "../shared/whatsapp-quote-bot";
import { alex, BFS, casey, channelEnv, conversationOf, firstQuotation, installOutsideStandIns } from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};

const DAY = standardFareTestDate(20, "09:30");

async function main() {
  assert.equal(EIGHT_SEATER_STARTING_PRICE_GBP, 70);
  assert.match(buildWhatsAppLargeGroupFromLine(), /8-Seater Minibus, which starts from \*£70\*/);
  assert.match(buildWhatsAppLargeGroupRequestReply(), /starts from \*£70\*[\s\S]*we'll check availability and send it to you here/);
  assert.doesNotMatch(buildWhatsAppLargeGroupRequestReply(), /http|#quote/, "the customer stays in WhatsApp");
  realLog("OK  the starting price line and the request reply");

  // The minibus on request (the harness's default settings): the submitted group journey gets the
  // starting price, no fare and no booking link, and the owner prices it.
  const env = await channelEnv({});
  for (const [who, passengers, suitcases] of [[alex, 6, 2], [casey, 2, 6]] as const) {
    const sent = await firstQuotation(env, who.whatsappId, {
      pickupAddress: who.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false,
      outboundDate: DAY, outboundTime: "09:30", passengers, suitcases,
    });
    const text = sent.map((m) => m.body).join("\n");
    assert.match(text, /starts from \*£70\*/, `${passengers} passengers, ${suitcases} suitcases: ${text}`);
    assert.ok(!sent.some((m) => m.button === "Book now" || m.url), "no booking link before the owner confirms");
    assert.equal((await conversationOf(env, who.whatsappId)).lastQuoteUrl, undefined);
  }
  realLog("OK  a group journey on request: told the starting price, the owner confirms the fare");
  realLog("\nAll 8-Seater group checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
