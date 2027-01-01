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
import { alex, BFS, casey, DUB, robin, channelEnv, conversationOf, firstQuotation, installOutsideStandIns } from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};

const DAY = standardFareTestDate(20, "09:30");

async function main() {
  assert.equal(EIGHT_SEATER_STARTING_PRICE_GBP, 70);
  assert.match(buildWhatsAppLargeGroupFromLine(70), /8-Seater Minibus, which starts from \*£70\*/);
  assert.match(buildWhatsAppLargeGroupRequestReply(70), /starts from \*£70\*[\s\S]*we'll check availability and send it to you here/);
  // #1429 rule: no starting price where it would mislead (unknown, or not above a Saloon).
  assert.doesNotMatch(buildWhatsAppLargeGroupFromLine(null), /£/);
  assert.doesNotMatch(buildWhatsAppLargeGroupRequestReply(null), /£/);
  assert.doesNotMatch(buildWhatsAppLargeGroupRequestReply(70), /http|#quote/, "the customer stays in WhatsApp");
  realLog("OK  the starting price line and the request reply, with and without a starting price");

  // The minibus on request (the harness's default settings): no fare and no booking link, and the
  // owner prices it. The £70 starting price is named only where a Saloon costs less (#1429 rule).
  const env = await channelEnv({});
  const cases = [
    { who: alex, to: BFS, airportCode: "BFS", passengers: 6, suitcases: 2, from: true, label: "Lisburn → Belfast International, 6 passengers" },
    { who: casey, to: BFS, airportCode: "BFS", passengers: 2, suitcases: 6, from: true, label: "Bangor → Belfast International, 6 suitcases" },
    { who: robin, to: DUB, airportCode: "DUB", passengers: 6, suitcases: 2, from: false, label: "Belfast → Dublin Airport, 6 passengers (a Saloon costs more than £70)" },
  ] as const;
  for (const c of cases) {
    const sent = await firstQuotation(env, c.who.whatsappId, {
      pickupAddress: c.who.address, dropoffAddress: c.to, airportCode: c.airportCode, fromAirport: false,
      outboundDate: DAY, outboundTime: "09:30", passengers: c.passengers, suitcases: c.suitcases,
    });
    const text = sent.map((m) => m.body).join("\n");
    assert.match(text, /8-Seater Minibus[\s\S]*we'll check availability/, `${c.label}: ${text}`);
    if (c.from) assert.match(text, /starts from \*£70\*/, `${c.label}: ${text}`);
    else assert.doesNotMatch(text, /£/, `${c.label}: no starting price on a long trip: ${text}`);
    assert.ok(!sent.some((m) => m.button === "Book now" || m.url), "no booking link before the owner confirms");
    assert.equal((await conversationOf(env, c.who.whatsappId)).lastQuoteUrl, undefined);
  }
  realLog("OK  a group journey on request: starting price only where believable, the owner confirms the fare");
  realLog("\nAll 8-Seater group checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
