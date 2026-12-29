/**
 * Quick Quote workflow checks — parse, expiry, tampering guards, return legs.
 * Run: npx tsx scripts/check-quick-quote.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { eventFareShareLabel } from "../shared/event-fare-share";

import {
  buildQuickQuoteWhatsAppReply,
  generateQuickQuoteId,
  isQuickQuoteExpired,
  normalizeQuickQuoteId,
  quickQuoteAmountsEqual,
  QUICK_QUOTE_MAX_PASSENGERS,
  applyQuickQuoteManualDiscount,
  type QuickQuoteRecord,
} from "../shared/quick-quote";
import * as qq from "../shared/quick-quote";
import * as ev from "../shared/known-events";
import { toWholePoundFare } from "../workers/addresses/src/quick-quote-handlers";
import {
  addCalendarDays,
  countFieldValue,
  parseQuickQuoteMessage,
  parseRelativeDateWord,
  parseUkDate,
  parseUkTime,
} from "../shared/quick-quote-parse";
import { todayLondonDate } from "../shared/uk-time";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import { calculateQuote } from "../src/lib/quote";
import { isHighConfidenceAddressMatch } from "../src/lib/address-match";

const root = path.resolve(import.meta.dirname, "..");

console.log("=== Passenger limit ===");
assert.equal(QUICK_QUOTE_MAX_PASSENGERS, 4);

console.log("=== Opaque token ===");
const id = generateQuickQuoteId();
assert.equal(id.length, 48);
assert.equal(normalizeQuickQuoteId(id), id);
assert.notEqual(generateQuickQuoteId(), generateQuickQuoteId());

console.log("=== Expiry ===");
const open: QuickQuoteRecord = {
  id,
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  status: "open",
  journey: {
    pickupAddress: "A",
    dropoffAddress: "Belfast International Airport",
    airportCode: "BFS",
    fromAirport: false,
    returnJourney: false,
    outboundDate: "2026-08-20",
    outboundTime: "10:00",
    passengers: 2,
    suitcases: 2,
  },
  quotedAmount: 50,
  quotedAmountLabel: "£50",
  pricingSource: "website-pricing-engine",
};
assert.equal(isQuickQuoteExpired(open), false);
const expired = { ...open, expiresAt: new Date(Date.now() - 1000).toISOString() };
assert.equal(isQuickQuoteExpired(expired), true);
assert.equal(isQuickQuoteExpired({ ...open, status: "expired" }), true);
assert.equal(isQuickQuoteExpired({ ...open, expiresAt: null }), false);

console.log("=== Price equality / tampering helper ===");
assert.equal(quickQuoteAmountsEqual(50, 50), true);
assert.equal(quickQuoteAmountsEqual(50, 49.5), false);
assert.equal(quickQuoteAmountsEqual(50.001, 50), true);

console.log("=== Compact times + relative dates ===");
assert.equal(parseUkTime("1340"), "13:40");
assert.equal(parseUkTime("1620"), "16:20");
assert.equal(parseUkTime("13:40"), "13:40");
assert.equal(parseUkDate("18/08/2026"), "2026-08-18");
const fixedNow = new Date("2026-08-18T12:00:00.000Z");
assert.equal(parseRelativeDateWord("tomm", fixedNow).value, addCalendarDays(todayLondonDate(fixedNow), 1));
assert.equal(parseRelativeDateWord("tmrw", fixedNow).value, addCalendarDays(todayLondonDate(fixedNow), 1));
assert.equal(parseRelativeDateWord("tomorrow", fixedNow).value, addCalendarDays(todayLondonDate(fixedNow), 1));

console.log("=== Realistic WhatsApp regression (Ormeau → BFS tomm) ===");
const REAL_MSG =
  "Sure will do, by any chance I could check a price for an airport transfer from 55 ormeau road to Belfast international airport tomm at sat 1340 ( flight is at 1620)\n4 person 2 cabin baggage";
const real = parseQuickQuoteMessage(REAL_MSG, fixedNow);
const expectedTomorrow = addCalendarDays(todayLondonDate(fixedNow), 1);
assert.equal(real.pickupAddress.value, "55 Ormeau Road");
assert.equal(real.dropoffAddress.value, "Belfast International Airport");
assert.equal(real.airportCode.value, "BFS");
assert.equal(real.fromAirport.value, false);
assert.equal(real.returnJourney.value, false);
assert.equal(real.outboundDate.value, expectedTomorrow);
assert.equal(real.outboundTime.value, "13:40");
assert.equal(real.flightTime.value, "16:20");
assert.equal(real.passengers.value, 4);
assert.equal(real.suitcases.value, 2);
assert.equal(real.returnTime.value, null); // flight time must not become return time
assert.ok(!real.missingMandatoryForQuote.includes("pickupAddress"));
assert.ok(!real.missingMandatoryForQuote.includes("outboundDate"));
assert.ok(!real.missingMandatoryForQuote.includes("passengers"));
assert.ok(!real.missingMandatoryForQuote.includes("suitcases"));
assert.deepEqual(real.missingMandatoryForQuote, []);

console.log("=== Structured labelled WhatsApp regression (BFS → Downpatrick) ===");
const LABELLED_MSG = `*Pickup Address:* Belfast International Airport
*Drop-off Address:* Downpatrick
*Date:* 29th August
*Time:* 10:00 am
*Passengers:* 4
*Suitcases:* 4

Does this look correct?
I’m checking the pricing in the background for you now.`;
const labelled = parseQuickQuoteMessage(LABELLED_MSG, fixedNow);
assert.equal(labelled.fromAirport.value, true);
assert.equal(labelled.airportCode.value, "BFS");
assert.equal(labelled.pickupAddress.value, "Belfast International Airport");
assert.equal(labelled.dropoffAddress.value, "Downpatrick");
assert.equal(labelled.outboundDate.value, "2026-08-29");
assert.equal(labelled.outboundTime.value, "10:00");
assert.equal(labelled.passengers.value, 4);
assert.equal(labelled.suitcases.value, 4);
assert.equal(labelled.returnJourney.value, false);
assert.deepEqual(labelled.missingMandatoryForQuote, []);

console.log("=== Downpatrick structured WhatsApp regression (BFS → BT30, no flight) ===");
const SAUL_MSG = `*Trip Type:* One-way
*Pickup Address:* Belfast International Airport
*Drop-off Address:* 43 Sample Rd, Downpatrick BT30 9ZZ
*Date:* 29th August
*Time:* 10:00 am
*Passengers:* 4
*Suitcases:* 4`;
const saul = parseQuickQuoteMessage(SAUL_MSG, fixedNow);
assert.equal(saul.pickupAddress.value, "Belfast International Airport");
assert.equal(saul.dropoffAddress.value, "43 Sample Rd, Downpatrick BT30 9ZZ");
assert.equal(saul.passengers.value, 4);
assert.equal(saul.suitcases.value, 4);
assert.equal(countFieldValue(saul.passengers.value), "4");
assert.equal(countFieldValue(saul.suitcases.value), "4");
assert.equal(saul.flightNumber.value, null);
assert.equal(saul.outboundDate.value, "2026-08-29");
assert.equal(saul.outboundTime.value, "10:00");
assert.equal(saul.returnJourney.value, false);
assert.equal(saul.fromAirport.value, true);
assert.equal(saul.airportCode.value, "BFS");
assert.ok(!saul.pickupAddress.value?.startsWith("*"));
assert.ok(!saul.dropoffAddress.value?.startsWith("*"));
assert.ok(!String(saul.flightNumber.value ?? "").startsWith("*"));
assert.deepEqual(saul.missingMandatoryForQuote, []);

console.log("=== Explicit flight still extracted; postcode never is ===");
const withFlight = parseQuickQuoteMessage(
  "Airport transfer to Belfast International from 12 High Street Bangor BT20 5ED on 20/08/2026 at 09:00 flight BA1418 2 passengers 1 bag",
  fixedNow,
);
assert.equal(withFlight.flightNumber.value, "BA1418");
assert.notEqual(withFlight.flightNumber.value, "BT20");
const easyJet = parseQuickQuoteMessage(
  "Pickup Belfast City Airport 21/08/2026 11:00 Flight: U2801 2 passengers 2 bags to Holywood",
  fixedNow,
);
assert.equal(easyJet.flightNumber.value, "U2801");

console.log("=== Passenger/luggage form field values (natural + labelled) ===");
assert.equal(countFieldValue(real.passengers.value), "4");
assert.equal(countFieldValue(real.suitcases.value), "2");
assert.equal(countFieldValue(labelled.passengers.value), "4");
assert.equal(countFieldValue(labelled.suitcases.value), "4");
assert.equal(countFieldValue(null), "");
assert.equal(countFieldValue(undefined), "");

console.log("=== Party-of / of-us passenger wording ===");
const partyMsg = parseQuickQuoteMessage(
  "Need a transfer from Belfast International Airport to Bangor party of 3 on 30/08/2026 at 09:00 2 bags",
  fixedNow,
);
assert.equal(partyMsg.passengers.value, 3);
assert.equal(countFieldValue(partyMsg.passengers.value), "3");
assert.equal(partyMsg.suitcases.value, 2);

console.log("=== Default one-way when return not mentioned ===");
const noReturnWord = parseQuickQuoteMessage(
  "Price from 12 Donegall Square to Belfast City Airport on 20/08/2026 at 10:00 2 passengers 1 bag",
);
assert.equal(noReturnWord.returnJourney.value, false);

console.log("=== Explicit return still detected ===");
const returnMsg = parseQuickQuoteMessage(
  "Return trip Belfast City Airport from Hotel Europa 20/08/2026 09:00 returning 22/08/2026 18:30 2 passengers 1 suitcase",
);
assert.equal(returnMsg.returnJourney.value, true);
if (returnMsg.returnJourney.value === true) {
  if (!returnMsg.returnDate.value) {
    assert.ok(returnMsg.missingMandatoryForQuote.includes("returnDate"));
  }
  if (!returnMsg.returnTime.value) {
    assert.ok(returnMsg.missingMandatoryForQuote.includes("returnTime"));
  }
}

console.log("=== Missing fields flagged ===");
const sparse = parseQuickQuoteMessage("Hi can I get a price please");
assert.ok(sparse.missingMandatoryForQuote.length >= 3);

console.log("=== Authoritative quote matches website engine ===");
const cityBfsMetrics = { distanceKm: 14 / 0.621371, durationMinutes: 25 };
const quote = calculateAuthoritativeWebsiteQuote({
  airportCode: "BFS",
  fromAirport: false,
  pickupAddress: "Belfast City Hall, Belfast BT1 5GS",
  dropoffAddress: "Belfast International Airport",
  returnJourney: false,
  outboundDate: "2026-08-20",
  outboundTime: "10:00",
  passengers: 2,
  suitcases: 2,
  routeMetrics: cityBfsMetrics,
});
assert.equal(quote.ok, true);
if (quote.ok) {
  const direct = calculateQuote(
    "Belfast City Hall, Belfast BT1 5GS",
    "BFS",
    quote.vehicleType,
    false,
    { outboundDate: "2026-08-20", outboundTime: "10:00" },
    cityBfsMetrics,
  );
  assert.ok(direct);
  assert.equal(quote.amount, direct!.amount);
}

const returnQuote = calculateAuthoritativeWebsiteQuote({
  airportCode: "BFS",
  fromAirport: false,
  pickupAddress: "Belfast City Hall, Belfast BT1 5GS",
  dropoffAddress: "Belfast International Airport",
  returnJourney: true,
  outboundDate: "2026-08-20",
  outboundTime: "10:00",
  returnDate: "2026-08-22",
  returnTime: "18:00",
  passengers: 2,
  suitcases: 2,
  routeMetrics: cityBfsMetrics,
});
assert.equal(returnQuote.ok, true);
if (returnQuote.ok) {
  assert.ok(returnQuote.amount > 0);
  assert.equal(returnQuote.returnJourney, true);
}

const tooMany = calculateAuthoritativeWebsiteQuote({
  airportCode: "BFS",
  fromAirport: false,
  pickupAddress: "Belfast City Hall, Belfast BT1 5GS",
  returnJourney: false,
  outboundDate: "2026-08-20",
  outboundTime: "10:00",
  passengers: 5,
  suitcases: 2,
  routeMetrics: cityBfsMetrics,
});
assert.equal(tooMany.ok, false);

console.log("=== WhatsApp reply copy ===");
const reply = buildQuickQuoteWhatsAppReply({
  amountLabel: "£55",
  bookingUrl: "https://www.myairporttaxini.co.uk/book-quote/?id=abc",
});
assert.match(reply, /£55/);
assert.match(reply, /book-quote/);
assert.match(reply, /My Airport Taxi NI/);

console.log("=== Wiring (no Meta WhatsApp) ===");
const index = fs.readFileSync(path.join(root, "workers/addresses/src/index.ts"), "utf8");
assert.match(index, /\/quote\/calculate/);
assert.match(index, /\/owner\/quick-quotes/);
assert.match(index, /\/quick-quotes\/by-id/);
assert.match(index, /quickQuoteId/);
assert.doesNotMatch(index, /handleWhatsAppWebhookPost/);
assert.doesNotMatch(index, /META_WHATSAPP/);
assert.ok(fs.existsSync(path.join(root, "src/app/quick-quote/page.tsx")));
assert.ok(fs.existsSync(path.join(root, "src/app/book-quote/page.tsx")));
assert.ok(fs.existsSync(path.join(root, "src/lib/quote-service.ts")));
assert.ok(!fs.existsSync(path.join(root, "shared/whatsapp-meta.ts")));
// WhatsApp Business API quote assistant may only price via the shared authoritative path.
const whatsappHandlers = fs.readFileSync(
  path.join(root, "workers/addresses/src/whatsapp-handlers.ts"),
  "utf8",
);
assert.match(whatsappHandlers, /createPricedQuickQuote\(/);
assert.match(whatsappHandlers, /createdByOwner: false/);
assert.match(whatsappHandlers, /verifyWhatsAppSignature/);

const qqPage = fs.readFileSync(path.join(root, "src/app/quick-quote/page.tsx"), "utf8");
const qqClient = fs.readFileSync(
  path.join(root, "src/app/quick-quote/QuickQuoteOwnerClient.tsx"),
  "utf8",
);
assert.match(qqPage, /max-w-lg/);
assert.match(qqPage, /min-w-0/);
assert.match(qqPage, /overflow-x-clip/);
assert.match(qqClient, /from ["']@\/components\/AddressInput["']/);
assert.match(qqClient, /quickSelectToPlace/);
assert.match(qqClient, /countFieldValue/);
assert.match(qqClient, /quote-text-input/);
assert.match(qqClient, /calculateServerQuote/);
assert.match(qqClient, /pickupLat/);
assert.match(qqClient, /resolveTripRouteMetricsForAddresses/);
assert.match(qqClient, /routeMetrics/);
// Prefer 16px+ form text — text-sm inputs zoom/pan Safari sideways on iPhone.
assert.doesNotMatch(qqClient, /className="[^"]*text-sm[^"]*min-h-11[^"]*w-full[^"]*rounded-xl border border-white\/15 bg-navy/);
assert.match(qqClient, /countFieldValue\(parsed\.passengers\.value\)/);
assert.match(qqClient, /countFieldValue\(parsed\.suitcases\.value\)/);
assert.match(qqClient, /passengers,/);
assert.match(qqClient, /suitcases,/);
assert.match(qqClient, /Number\(draft\.passengers\)/);
assert.match(qqClient, /Number\(draft\.suitcases\)/);

console.log("=== Mobile layout width locks (375 / 390 / 430) ===");
for (const width of [375, 390, 430]) {
  assert.ok(width <= 430);
  // Structural guarantees that keep the page within these common iPhone widths.
  assert.match(qqPage, /max-w-lg/); // 32rem = 512px container, padded inside viewport
  assert.match(qqClient, /w-full min-w-0 max-w-full/);
  assert.match(qqClient, /grid-cols-1 gap-3 sm:grid-cols-2/);
  assert.match(qqClient, /quote-text-input/);
}
assert.match(qqClient, /break-words|break-all/);
assert.match(qqClient, /cleanExtractedText/);
assert.match(qqClient, /FiniteOptionSelect/); // passengers/luggage — native select, not free number typing
assert.doesNotMatch(qqClient, /Passengers[\s\S]{0,200}type="number"/);
assert.doesNotMatch(qqClient, /Luggage[\s\S]{0,200}type="number"/);
assert.match(qqClient, /autoSuggestToken/);
assert.match(qqClient, /autoConfirmExactMatch/);
assert.match(qqClient, /vehicleChoice/);
assert.match(qqClient, /applyQuickQuoteManualDiscount/);
assert.match(qqPage, /overflow-x-clip/);
assert.match(qqPage, /min-w-0/);
// 390px iPhone: container must not use fixed px wider than viewport
assert.doesNotMatch(qqPage, /w-\[(4[0-9]{2}|[5-9]\d{2}|[1-9]\d{3,})px\]/);
assert.doesNotMatch(qqClient, /w-screen|min-w-\[[4-9]\d{2}/);

const addressInput = fs.readFileSync(path.join(root, "src/components/AddressInput.tsx"), "utf8");
assert.match(addressInput, /autoSuggestToken/);
assert.match(addressInput, /isHighConfidenceAddressMatch/);
assert.match(addressInput, /autoConfirmExact/);

console.log("=== High-confidence address match helper ===");
assert.equal(
  isHighConfidenceAddressMatch("43 Sample Rd, Downpatrick BT30 9ZZ", {
    description: "43 Sample Road, Downpatrick BT30 9ZZ, UK",
    mainText: "43 Sample Road",
    secondaryText: "Downpatrick BT30 9ZZ, UK",
  }),
  true,
);
assert.equal(
  isHighConfidenceAddressMatch("Downpatrick", {
    description: "Downpatrick, UK",
    mainText: "Downpatrick",
    secondaryText: "UK",
  }),
  false,
);

const quoteService = fs.readFileSync(path.join(root, "src/lib/quote-service.ts"), "utf8");
assert.match(quoteService, /export function calculateAuthoritativeWebsiteQuote/);
const quoteHandlers = fs.readFileSync(
  path.join(root, "workers/addresses/src/quote-handlers.ts"),
  "utf8",
);
assert.match(quoteHandlers, /calculateAuthoritativeWebsiteQuote/);

// Quote-tool-priced Quick Quotes (incl. WhatsApp) charge whole pounds like the quote card:
// nearest pound, half up, after any discount.
{
  const plain = toWholePoundFare(applyQuickQuoteManualDiscount(63.47));
  assert.equal(plain.customerFare, 63);
  assert.equal(plain.calculatedFare, 63);
  assert.equal(plain.discountAmount, 0);
  assert.equal(toWholePoundFare(applyQuickQuoteManualDiscount(63.5)).customerFare, 64);
  assert.equal(toWholePoundFare(applyQuickQuoteManualDiscount(80)).customerFare, 80);
  // WhatsApp "too expensive" 5%: £63 → £59.85 → £60, saving shown as £3.
  const offer = toWholePoundFare(applyQuickQuoteManualDiscount(63.47, "percent", 5));
  assert.equal(offer.customerFare, 60);
  assert.equal(offer.discountAmount, 3);
  assert.ok(offer.customerFare <= offer.calculatedFare);
}

// 2-hour links and event names (owner request, 12 Nov 2026).
{
  assert.equal(qq.parseQuickQuoteValidityMode("2h"), "2h");
  assert.equal(qq.resolveQuickQuoteTtlSeconds({ validityMode: "2h" }), 7200);
  assert.equal(qq.cleanQuickQuoteEventName("  Garth   Brooks \n Boucher Road "), "Garth Brooks Boucher Road");
  assert.equal(qq.cleanQuickQuoteEventName("   "), undefined);
  assert.equal(qq.cleanQuickQuoteEventName("x".repeat(200))!.length, qq.QUICK_QUOTE_EVENT_NAME_MAX);
  assert.equal(qq.quickQuoteTripLabel({}), "Airport transfer");
  assert.equal(qq.quickQuoteTripLabel({ childSeatRequired: true }), "Airport transfer · Child seat required");
  assert.equal(
    qq.quickQuoteTripLabel({ eventName: "Garth Brooks – Boucher Road (Fri 21 May 2027)" }),
    "Garth Brooks – Boucher Road (Fri 21 May 2027) transfer",
  );
  const reply = qq.buildQuickQuoteWhatsAppReply({
    amountLabel: "£180.00",
    fareShare: eventFareShareLabel(180, { eventName: "Garth Brooks", passengers: 4 }),
    bookingUrl: "https://example.test/q",
    eventName: "Garth Brooks – Boucher Road (Fri 21 May 2027)",
    heldUntil: "2026-11-12T19:45:00.000Z",
  });
  assert.match(reply, /Garth Brooks – Boucher Road \(Fri 21 May 2027\) trip is £180\.00\. £45 each for your group of 4/);
  assert.equal(qq.quickQuoteTripLabel({ eventTransfer: true }), "Event transfer");
  assert.equal(eventFareShareLabel(120, { eventTransfer: true, passengers: 4 }), "£30 each for your group of 4");
  assert.equal(eventFareShareLabel(100, { eventTransfer: true, passengers: 3 }), "About £33.33 each for your group of 3");
  assert.equal(eventFareShareLabel(100, { passengers: 4 }), null);
  assert.equal(eventFareShareLabel(100, { eventTransfer: true, passengers: 1 }), null);
  assert.equal(eventFareShareLabel(null, { eventTransfer: true, passengers: 3 }), null);
  assert.match(reply, /held until 19:45 on Thu 12 Nov/);
  const plain = qq.buildQuickQuoteWhatsAppReply({ amountLabel: "£40.00", bookingUrl: "https://example.test/q" });
  assert.doesNotMatch(plain, /held until|journey to/);
  const upcoming = ev.upcomingKnownEvents(new Date("2026-11-12T12:00:00Z"));
  const concertDates = (events: typeof upcoming) => events
    .filter(event => event.label.includes("Garth Brooks")).map(event => event.date);
  assert.deepEqual(concertDates(upcoming), ["2027-05-21", "2027-05-22", "2027-05-23"]);
  assert.deepEqual(concertDates(ev.upcomingKnownEvents(new Date("2027-05-23T00:00:00Z"))), ["2027-05-23"]);
  assert.deepEqual(concertDates(ev.upcomingKnownEvents(new Date("2027-05-24T00:00:00Z"))), []);
  console.log("OK  2-hour links and event names");
}

console.log("\nAll Quick Quote checks passed.");
