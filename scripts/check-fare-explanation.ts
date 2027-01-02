/**
 * The fare explanation in WhatsApp, the "Quote saved" email and Olivia's quotations (issue #1390).
 *
 *   npm run test:safe -- scripts/check-fare-explanation.ts
 *
 * Runs the real channel code (scripts/lib/fare-explanation-harness.ts) with fictional customers and
 * in-memory storage. Nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { buildFareExplanationEmailBox, buildFestiveQuotationNote, buildPriceObjectionText, explainQuickQuote, isBelfastDublinJourney, positioningRecord } from "../shared/fare-explanation";
import { fareExplanationAllowedOnWhatsApp, FARE_EXPLANATION_OFF, FARE_EXPLANATION_SETTINGS_KEY, parseFareExplanationSettings } from "../shared/fare-explanation-settings";
import { northernIrelandBankHolidays } from "../shared/seasonal-booking-message";
import { toQuickQuotePublicSummary, type QuickQuoteRecord } from "../shared/quick-quote";
import { buildWhatsAppDiscountOfferReply } from "../shared/whatsapp-quote-bot";
import { pickQuotedJourneyFacts } from "../shared/quote-benefits";
import { buildSavedQuoteInitialBrandedEmail } from "../shared/saved-quote-branded";
import type { SavedQuoteRecord } from "../shared/saved-quote";
import { handleOwnerFareExplanation, readFareExplanationSettings, saveFareExplanationSettings } from "../workers/addresses/src/fare-explanation";
import { createPricedQuickQuote, rescheduleQuickQuote } from "../workers/addresses/src/quick-quote-handlers";
import { createSavedQuoteHeldPrice, savedQuoteFareExplanation } from "../workers/addresses/src/saved-quote-handlers";
import { getBookingSettings, saveBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { fareExplanationEligibility } from "../workers/addresses/src/fare-explanation-eligibility";
import worker from "../workers/addresses/src/index";
import { handleVoiceQuote } from "../workers/addresses/src/voice-quote";
import { claudeLedClient } from "../workers/addresses/src/whatsapp-claude-led";
import { getWhatsAppChat } from "../workers/addresses/src/whatsapp-chat-log";
import { getWhatsAppFollowUp } from "../workers/addresses/src/whatsapp-follow-up";
import {
  alex, BFS, casey, channelEnv, CITY_HALL, conversationOf, customerSays, DUB, DUBLIN_CITY, firstQuotation, installOutsideStandIns, memoryKv, nextFestive,
  outbox, OWNER_PHONE, passengerMiles, quoteRecordFor, taylor, whatsAppAnswers, whatsAppRequests, type ChannelEnv, type SentMessage,
} from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOutsideStandIns();
const realLog = console.log;
/** The whole email box as text, as a plain-text reader sees it. */
const emailText = (box: ReturnType<typeof buildFareExplanationEmailBox>) => [box.title, box.fixedFareLabel, box.comparison?.label, box.comparison?.range, box.comparison?.basis, ...(box.comparison?.notes ?? []), ...box.details, ...box.points].filter(Boolean).join("\n");
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};

let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const WEEKDAY = standardFareTestDate(20, "09:30");
// Monday to Thursday: late on a Friday is a dearer metered rate, so these checks failed whenever this landed on one.
const LATER = [27, 28, 29, 30, 31, 32, 33, 34].map((days) => standardFareTestDate(days, "09:30")).find((date) => [1, 2, 3, 4].includes(new Date(`${date}T12:00:00Z`).getUTCDay()))!;
const toBfs = (address: string, date = WEEKDAY, time = "09:30") => ({ pickupAddress: address, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false, outboundDate: date, outboundTime: time });
const returning = (address: string, out: [string, string], back: [string, string]) => ({
  ...toBfs(address, ...out), returnJourney: true, returnDate: back[0], returnTime: back[1],
});
const pence = (label: string) => Math.round(Number(label.replace(/[^\d.]/g, "")) * 100);
const pricesIn = (text: string) => text.match(/£\d+(?:\.\d{2})?/g) ?? [];
/** Ids and links are random per quotation. */
const steady = (messages: SentMessage[]) => messages.map((m) => JSON.stringify(m.raw).replace(/id=[a-f0-9]+/g, "id=X"));
const OFFER = /If you book now, I can give you \*5% off\* — your new price is \*£\d+(?:\.\d{2})?\* \(was £\d+(?:\.\d{2})?\) 🎉/;
/** "Thu 31 Dec 14:30" in the UK, worked out separately from the code under test. */
const ukTime = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(/,/g, "").replace("Sept", "Sep").replace(" at ", " ");
const INSTANT = { basis: "instant", whenAbove: "show", dublin: "show" } as const;
const EXPLAINED = /NI metered fare|24\/7 service · guaranteed collection once confirmed/;
const METER = /meter|Rate \d|tariff|illustrat/i;
/** The distance the figure is worked out on, from the same quotation the customer was sent. */
const milesOf = (record: QuickQuoteRecord) => {
  const leg = explainQuickQuote(record, "price_objection", INSTANT)!.comparison!.legs[0]!;
  assert.ok(leg.ok);
  return leg.distanceMiles;
};

async function quoteThenObjection(env: ChannelEnv, phone: string, draft: Parameters<typeof firstQuotation>[2], objection = "that's too expensive") {
  const quotation = await firstQuotation(env, phone, draft);
  const reply = await customerSays(env, phone, objection);
  return { quotation, reply };
}

async function main() {
  await check("off by default: settings missing, unreadable, half-written or unknown are all off", async () => {
    assert.deepEqual(parseFareExplanationSettings(null), FARE_EXPLANATION_OFF);
    assert.deepEqual(parseFareExplanationSettings("on"), FARE_EXPLANATION_OFF);
    assert.deepEqual(parseFareExplanationSettings({ whatsapp: true, email: "yes", phone: "owner" }), FARE_EXPLANATION_OFF);
    assert.equal(parseFareExplanationSettings({ whatsapp: "on" }).email, "off");
    for (const dublin of [undefined, null, "", "on", "omit"]) assert.equal(parseFareExplanationSettings({ whatsapp: "on", dublin }).dublin, "omit");
    for (const whenAbove of [undefined, null, "", "yes", "omit"]) assert.equal(parseFareExplanationSettings({ whatsapp: "on", whenAbove }).whenAbove, "omit", "the owner's choice unless he unticks it");
    const broken = { get: async () => { throw new Error("storage down"); } } as unknown as KVNamespace;
    assert.deepEqual(await readFareExplanationSettings(broken), FARE_EXPLANATION_OFF);
    assert.deepEqual(await readFareExplanationSettings(undefined), FARE_EXPLANATION_OFF);
    for (const bad of ["", "07700", "abc", null]) assert.equal(fareExplanationAllowedOnWhatsApp({ ...FARE_EXPLANATION_OFF, whatsapp: "owner" }, "447700900101", bad), false);
  });

  await check("off: WhatsApp quotations and the 5% offer are exactly today's, and no extra figures are kept", async () => {
    const env = await channelEnv({});
    const { quotation, reply } = await quoteThenObjection(env, alex.whatsappId, toBfs(alex.address));
    assert.equal(quotation.length, 1);
    assert.equal(reply.length, 1);
    const record = await quoteRecordFor(env, quotation[0]!.url!);
    assert.equal("fareParts" in record, false);
    const convo = await conversationOf(env, alex.whatsappId);
    const offered = await quoteRecordFor(env, convo.lastQuoteUrl!);
    assert.equal(
      reply[0]!.body,
      buildWhatsAppDiscountOfferReply({
        amountLabel: offered.quotedAmountLabel, previousAmountLabel: record.quotedAmountLabel, bookingUrl: convo.lastQuoteUrl!,
        journey: pickQuotedJourneyFacts(offered.journey), linkHours: 24,
      }),
    );
    // A festive date changes nothing either while the switch is off.
    const festive = await firstQuotation(env, casey.whatsappId, toBfs(casey.address, nextFestive("12-25"), "10:00"));
    assert.equal(festive.length, 1);
    assert.doesNotMatch(outbox.map((m) => m.body).join("\n"), EXPLAINED);
  });

  await check("on: the same prices, the same offer and the same link life; only the wording beside the offer changes", async () => {
    const off = await channelEnv({});
    const on = await channelEnv({ whatsapp: "on" });
    for (const draft of [toBfs(alex.address), returning(alex.address, [WEEKDAY, "09:30"], [LATER, "21:15"]), { ...toBfs(taylor.address), dropoffAddress: CITY_HALL, airportCode: undefined }]) {
      const a = await quoteThenObjection(off, alex.whatsappId, draft);
      const b = await quoteThenObjection(on, alex.whatsappId, draft);
      assert.deepEqual(steady(b.quotation), steady(a.quotation), "the quotation itself is untouched");
      const [before, after] = [a.reply[0]!.body.match(OFFER)?.[0], b.reply[0]!.body.match(OFFER)?.[0]];
      assert.ok(before && before === after, `the offer sentence, word for word: ${before} / ${after}`);
      const [ca, cb] = [await conversationOf(off, alex.whatsappId), await conversationOf(on, alex.whatsappId)];
      assert.equal(cb.discountOffered, true);
      const [ra, rb] = [await quoteRecordFor(off, ca.lastQuoteUrl!), await quoteRecordFor(on, cb.lastQuoteUrl!)];
      for (const key of ["quotedAmount", "calculatedAmount", "discountType", "discountValue", "discountAmount"] as const) assert.equal(rb[key], ra[key], key);
      assert.ok(Math.abs(Date.parse(rb.expiresAt!) - Date.parse(ra.expiresAt!)) < 60_000);
      // The one-hour reminder is scheduled exactly as before, for the offered quotation.
      const [fa, fb] = [await getWhatsAppFollowUp(off.TRACKING_STORE, alex.whatsappId), await getWhatsAppFollowUp(on.TRACKING_STORE, alex.whatsappId)];
      assert.equal(fb?.quoteId, rb.id);
      assert.equal(fb?.amountLabel, fa?.amountLabel);
      // The public booking page is never sent the kept figures.
      assert.doesNotMatch(JSON.stringify(toQuickQuotePublicSummary(rb)), /fareParts|travelToPickup|routeDistance/);
    }
  });

  await check("the reply to a price objection: one short message with a Book now button, the four points, the labelled estimate", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const { reply } = await quoteThenObjection(env, alex.whatsappId, toBfs(alex.address));
    assert.equal(reply.length, 1);
    const m = reply[0]!;
    assert.equal(m.type, "cta_url");
    assert.equal(m.button, "Book now");
    assert.match(m.url!, /\/book-quote\/\?id=[a-f0-9]{24,}/);
    const stored = await quoteRecordFor(env, m.url!);
    assert.equal(m.footer, `Tap Book now to pay securely. Valid until ${ukTime(stored.expiresAt!)}.`, "the stored expiry");
    assert.ok(m.body.length <= 1024, `${m.body.length} characters`);
    assert.match(m.body, /^I understand\.\n\n/);
    assert.match(m.body, /\n\n✓ 24\/7 service · guaranteed collection once confirmed\n✓ Driver’s contact details normally 24 hours before pickup\n✓ No extra charge for traffic$/);
    assert.match(m.body, OFFER);
    assert.match(m.body, /\nEstimated NI metered fare:\n\*£\d+–£\d+\*\nWeekday daytime tariff · 0–30 min waiting\nExcludes tolls and airport charges\.\n/);
    assert.doesNotMatch(m.body, /Rate 3|bank.holiday/i, "only the rate that applies");
    assert.ok(m.body.length <= 420, `short: ${m.body.length}`);
    // A range is never on a line with other words: that is what a phone would split.
    for (const line of m.body.split("\n")) if (/–£/.test(line)) assert.match(line, /^\*£[\d,]+–£[\d,]+\*$/);
    // The numbers come first, then the reassurance.
    assert.ok(m.body.indexOf("new price is") < m.body.indexOf("NI metered fare") && m.body.indexOf("NI metered fare") < m.body.indexOf("✓ 24/7 service"));
    assert.doesNotMatch(m.body, /cheaper|save|beat|guaranteed (?:availability|driver)/i);
    // The guarantee is only ever of a confirmed booking.
    assert.equal(m.body.match(/guarantee/gi)?.length, 1);
    assert.ok(Math.abs(milesOf(await quoteRecordFor(env, m.url!)) - passengerMiles(alex.address, BFS)) < 0.2, "the passenger's own journey");
  });

  await check("a return: the two journey amounts come from the calculator and add up to the offered price", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const { reply } = await quoteThenObjection(env, alex.whatsappId, returning(alex.address, [WEEKDAY, "09:30"], [LATER, "23:30"]));
    const body = reply[0]!.body;
    const legs = body.match(/Outbound (£[\d.]+); return (£[\d.]+)\./)!;
    const offered = body.match(/new price is \*(£[\d.]+)\*/)![1]!;
    assert.equal(pence(legs[1]!) + pence(legs[2]!), pence(offered));
    assert.notEqual(legs[1], legs[2], "a day journey and a night journey are not half each");
    assert.match(body, / both journeys:\n\*£\d+–£\d+\*\nRate 1 out and Rate 2 back · 0–30 min waiting each way\n/);
    assert.ok(body.length <= 1024);
  });

  await check("explained once: a second objection is answered as today, and never with another offer or estimate", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    await quoteThenObjection(env, alex.whatsappId, toBfs(alex.address));
    const again = await customerSays(env, alex.whatsappId, "still too expensive");
    assert.equal(again.length, 1);
    assert.doesNotMatch(again[0]!.body, EXPLAINED);
    assert.doesNotMatch(again[0]!.body, /% off/);
  });

  await check("the live assistant mode: Claude only says the customer finds it dear; the wording, price and link are ours, and it cannot write a figure", async () => {
    const env = { ...(await channelEnv({ whatsapp: "on" })), WHATSAPP_CLAUDE_LED: "all", ANTHROPIC_API_KEY: "test-key" };
    const turn = claudeLedClient.turn;
    const answers: unknown[] = []; // nothing queued: Claude gives no answer and the rules reply
    claudeLedClient.turn = (async () => answers.shift() ?? null) as typeof turn;
    try {
      await firstQuotation(env as never, alex.whatsappId, toBfs(alex.address));
      answers.push({ action: "too_expensive", reply: "A taxi would be £99 on the meter!", updates: {} });
      const first = await customerSays(env as never, alex.whatsappId, "my mate says he can get it cheaper");
      assert.equal(first.length, 1);
      assert.match(first[0]!.body, OFFER);
      assert.match(first[0]!.body, /Estimated NI metered fare:\n\*£\d+–£\d+\*\n/);
      assert.equal(first[0]!.button, "Book now");
      assert.doesNotMatch(first[0]!.body, /£99/);
      answers.push({ action: "too_expensive", reply: "I understand. Your 5% offer link is above if you'd like it.", updates: {} });
      const second = await customerSays(env as never, alex.whatsappId, "still dear");
      assert.equal(second.length, 1);
      assert.doesNotMatch(second[0]!.body, EXPLAINED);
    } finally {
      claudeLedClient.turn = turn;
    }
  });

  await check("\"any discount?\" is not the offer's trigger: the fare is explained at its own price, once, with no offer", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const { quotation, reply } = await quoteThenObjection(env, alex.whatsappId, toBfs(alex.address), "any discount?");
    const record = await quoteRecordFor(env, quotation[0]!.url!);
    assert.match(reply[0]!.body, new RegExp(`Your fixed fare: \\*${record.quotedAmountLabel}\\*`));
    assert.doesNotMatch(reply[0]!.body, /% off/);
    assert.equal(reply[0]!.url, quotation[0]!.url, "the quotation's own link");
    assert.ok(!(await conversationOf(env, alex.whatsappId)).discountOffered);
    // The existing offer still answers "too expensive" afterwards, in its usual words.
    const offer = await customerSays(env, alex.whatsappId, "too expensive for me");
    assert.match(offer[0]!.body, OFFER);
    assert.doesNotMatch(offer[0]!.body, EXPLAINED);
  });

  await check("the four festive dates: one quotation message that carries the comparison itself, never a second one", async () => {
    const off = await channelEnv({});
    const on = await channelEnv({ whatsapp: "on" });
    const cases: Array<[Parameters<typeof nextFestive>[0], string, RegExp]> = [
      ["12-24", "10:00", /\n(?:Weekday daytime|Weekend and bank holiday\S*) tariff · /],
      ["12-24", "15:00", /\nChristmas Eve tariff · /],
      ["12-25", "10:00", /\nChristmas Day tariff · /],
      ["12-31", "12:00", /\n(?:Weekday daytime|Weekend and bank holiday\S*) tariff · /],
      ["12-31", "21:00", /\nNew Year’s Eve tariff · /],
      ["01-01", "09:00", /\nNew Year’s Day tariff · /],
    ];
    for (const [day, time, rate] of cases) {
      const draft = toBfs(casey.address, nextFestive(day), time);
      const [before] = await firstQuotation(off, casey.whatsappId, draft);
      const after = await firstQuotation(on, casey.whatsappId, draft);
      const name = `${day} ${time}`;
      assert.equal(after.length, 1, name);
      const m = after[0]!;
      const record = await quoteRecordFor(on, m.url!);
      assert.equal(m.type, "cta_url");
      assert.equal(m.button, "Book now");
      assert.equal(m.footer, `Tap Book now to pay securely. Valid until ${ukTime(record.expiresAt!)}.`);
      assert.ok(m.body.startsWith(`*${record.quotedAmountLabel} fixed fare*\n\nEstimated NI metered fare:\n*£`), m.body);
      assert.match(m.body, rate, `${name}: ${m.body}`);
      assert.ok(m.body.length <= 1024);
      assert.ok(m.body.includes(`From: ${casey.address}\nTo: ${BFS}\n`), "both addresses in full");
      assert.match(m.body, new RegExp(` · Collection ${time}\\n2 passengers · 2 suitcases · Saloon \\(Sedan\\)`));
      assert.equal(m.body.match(/guarantee/gi)?.length, 1);
      assert.match(m.body, /✓ Pre-booked driver – contact details normally 24 hours before pickup/);
      assert.match(m.body, /✓ Fixed fare – no extra charge for traffic/);
      // Nothing the ordinary quotation says is lost: same price, same benefits.
      for (const line of before!.body.split("\n").filter((l) => l.startsWith("✓") && l !== "✓ Pre-booked driver")) assert.ok(m.body.includes(line), `${name}: ${line}`);
      assert.ok(before!.body.includes(record.quotedAmountLabel), "the same price as with the switch off");
      assert.equal((await conversationOf(on, casey.whatsappId)).fareExplainedFor, record.id);
    }
    // A day either side is an ordinary quotation.
    for (const day of [nextFestive("12-24"), nextFestive("01-01")]) {
      const beside = new Date(Date.parse(`${day}T12:00:00Z`) + (day.endsWith("12-24") ? -1 : 1) * 86_400_000).toISOString().slice(0, 10);
      assert.equal((await firstQuotation(on, casey.whatsappId, toBfs(casey.address, beside, "10:00"))).length, 1, beside);
    }
    // Festive and then "too dear": the offer in its usual words, the comparison is not repeated.
    const objection = await customerSays(on, casey.whatsappId, "NEW");
    assert.ok(objection.length >= 1);
    await firstQuotation(on, casey.whatsappId, toBfs(casey.address, nextFestive("12-25"), "10:00"));
    const offer = await customerSays(on, casey.whatsappId, "too dear");
    assert.match(offer[0]!.body, OFFER);
    assert.doesNotMatch(offer[0]!.body, EXPLAINED);
  });

  const NOT_REAL = /NI tariff illustration only, not a cross-border fare\./;
  const southbound = (date: string, time: string) => ({ pickupAddress: CITY_HALL, dropoffAddress: DUB, airportCode: "DUB" as const, fromAirport: false, outboundDate: date, outboundTime: time });
  const northbound = (date: string, time: string) => ({ pickupAddress: DUB, dropoffAddress: CITY_HALL, airportCode: "DUB" as const, fromAirport: true, outboundDate: date, outboundTime: time });

  await check("Belfast and Dublin, both ways: an illustration at the rate for that time, labelled before and after the figure", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const goodFriday = northernIrelandBankHolidays(Number(WEEKDAY.slice(0, 4))).concat(northernIrelandBankHolidays(Number(WEEKDAY.slice(0, 4)) + 1))
      .find((h) => h.name === "Good Friday" && h.date > LATER)!.date;
    const cases: Array<[string, string, RegExp]> = [
      [WEEKDAY, "09:30", /\nWeekday daytime tariff · /],
      [WEEKDAY, "00:30", /\n(?!Weekday daytime)[A-Z][^\n]* tariff · /],
      [goodFriday, "10:00", /\n[^\n]*(?:bank|public) holiday[^\n]* tariff · /i],
      [nextFestive("12-24"), "08:00", /\n(?!Christmas)[A-Z][^\n]* tariff · /],
      [nextFestive("12-24"), "14:00", /\nChristmas Eve tariff · /],
      [nextFestive("01-01"), "09:00", /\nNew Year’s Day tariff · /],
    ];
    for (const make of [southbound, northbound]) for (const [date, time, rate] of cases) {
      const { quotation, reply } = await quoteThenObjection(env, make === southbound ? alex.whatsappId : casey.whatsappId, make(date, time), "any discount?");
      const name = `${make === southbound ? "to" : "from"} Dublin ${date} ${time}`;
      const text = /metered/.test(quotation[0]!.body) ? quotation[0]!.body : reply[0]!.body;
      assert.equal(quotation.length, 1, name);
      assert.match(text, rate, name);
      assert.match(text, /\nIllustrative NI metered fare:\n\*£\d+–£\d+\*\n/, name);
      assert.match(text, / · 0–30 min waiting\nNI tariff illustration only, not a cross-border fare\. Excludes tolls and airport charges\.\n/, name);
      assert.match(text, NOT_REAL, name);
      assert.doesNotMatch(text, /cheaper|sav(?:e|ing)|Estimated NI/i, name);
      assert.ok(Math.abs(milesOf(await quoteRecordFor(env, quotation[0]!.url!)) - passengerMiles(CITY_HALL, DUB)) < 0.2, "the passenger's whole journey, and no more");
      assert.ok(text.length <= 1024, `${name}: ${text.length}`);
    }
  });

  await check("a Belfast and Dublin return at two rates: one total for both journeys, each at its own rate, and it fits the button message", async () => {
    const env = await channelEnv({ whatsapp: "on" }, { driveCharge: true });
    let longest = 0;
    for (const make of [southbound, northbound]) for (const objection of ["any discount?", "too expensive"]) {
      const { reply } = await quoteThenObjection(env, alex.whatsappId, { ...make(WEEKDAY, "09:30"), returnJourney: true, returnDate: LATER, returnTime: "23:30" }, objection);
      const body = reply[0]!.body;
      assert.match(body, /Illustrative NI metered fare, both journeys:\n\*£\d+–£\d+\*\nRate 1 out and Rate 2 back · 0–30 min waiting each way\n/);
      assert.match(body, NOT_REAL);
      assert.equal(reply[0]!.button, "Book now");
      longest = Math.max(longest, body.length);
    }
    // The longest it can be: a Dublin city pickup whose travel is in the fare, near changes of rate, with the offer.
    const [quotation] = await firstQuotation(env, casey.whatsappId, { ...northbound(WEEKDAY, "18:30"), returnJourney: true, returnDate: LATER, returnTime: "05:00" });
    const record = await quoteRecordFor(env, quotation!.url!);
    const clarity = explainQuickQuote({ ...record, fareParts: { ...record.fareParts!, travelToPickupInFare: true }, journey: { ...record.journey, pickupAddress: DUBLIN_CITY } }, "price_objection", INSTANT)!;
    assert.ok(clarity.message.outOfArea && clarity.message.comparison.length);
    const text = buildPriceObjectionText(clarity, { percent: 5, amountLabel: "£1,234.56", previousAmountLabel: "£1,299.99" });
    assert.match(text, NOT_REAL);
    longest = Math.max(longest, text.length);
    assert.ok(longest <= 1024, `${longest}`);
  });

  await check("Belfast and Dublin has its own setting: off, left out when our fare is higher (the default), or always; Northern Ireland has the other one", async () => {
    for (const dublin of ["off", "omit", "show"] as const) for (const whenAbove of ["omit", "show"] as const) {
      const name = `dublin ${dublin}, others ${whenAbove}`;
      const env = await channelEnv({ whatsapp: "on", whenAbove, dublin });
      for (const make of [southbound, northbound]) {
        const { reply, quotation } = await quoteThenObjection(env, alex.whatsappId, make(WEEKDAY, "09:30"), "any discount?");
        assert.match(reply[0]!.body, /✓ 24\/7 service · guaranteed collection once confirmed/, name);
        assert.equal(NOT_REAL.test(reply[0]!.body), dublin === "show", `${name}: our fare is above it`);
        if (dublin !== "show") assert.doesNotMatch(reply[0]!.body, METER, name);
        const record = await quoteRecordFor(env, quotation[0]!.url!);
        const below = explainQuickQuote({ ...record, quotedAmount: 150, quotedAmountLabel: "£150" }, "price_objection", { basis: "instant", whenAbove, dublin })!;
        for (const text of [buildPriceObjectionText(below), emailText(buildFareExplanationEmailBox(below))]) {
          assert.equal(NOT_REAL.test(text), dublin !== "off", `${name}: our fare is below it`);
          assert.doesNotMatch(text, /cheaper|sav(?:e|ing)/i);
        }
      }
      // A journey inside Northern Ireland, above its estimate: only its own box decides.
      const { reply } = await quoteThenObjection(env, casey.whatsappId, toBfs(alex.address), "any discount?");
      assert.equal(/Estimated NI metered fare/.test(reply[0]!.body), whenAbove === "show", name);
    }
  });

  await check("only a verified Belfast and Dublin route: other cross-border journeys, unclear addresses and a missing distance have no figure", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const [quotation] = await firstQuotation(env, alex.whatsappId, southbound(WEEKDAY, "09:30"));
    const record = await quoteRecordFor(env, quotation!.url!);
    const km = record.fareParts!.routeDistanceKm!;
    const BHD = "George Best Belfast City Airport, Belfast BT3 9JH, UK";
    for (const [a, b] of [[CITY_HALL, DUB], [CITY_HALL, DUBLIN_CITY], [BFS, DUB], [BHD, DUBLIN_CITY], ["1 Example Street, Belfast, UK", "1 Example Street, Dublin, D02 X285, Ireland"], ["Dublin Road, Belfast BT2 7HN", DUB]] as const) {
      assert.equal(isBelfastDublinJourney({ pickupAddress: a, dropoffAddress: b }, km), true, `${a} > ${b}`);
      assert.equal(isBelfastDublinJourney({ pickupAddress: b, dropoffAddress: a }, km), true, `${b} > ${a}`);
    }
    const places = { ...record.journey };
    for (const [a, b] of [
      [taylor.address, DUB], [alex.address, DUB], [CITY_HALL, "Dundalk, Co. Louth, Ireland"], [CITY_HALL, "Cork Airport, Cork, Ireland"], [CITY_HALL, "Belfast Road, Swords, Co. Dublin, Ireland"],
      [CITY_HALL, "Dublin Road"], ["Dublin Road, Belfast", DUB], [CITY_HALL, ""], ["Hotel Belfast", DUB], [CITY_HALL, BFS], [DUB, DUBLIN_CITY],
    ] as const) {
      for (const journey of [{ ...places, pickupAddress: a, dropoffAddress: b }, { ...places, pickupAddress: b, dropoffAddress: a }]) {
        assert.equal(isBelfastDublinJourney(journey, km), false, `${journey.pickupAddress} > ${journey.dropoffAddress}`);
      }
    }
    for (const bad of [undefined, null, 0, 20, 129, 231, Number.NaN]) assert.equal(isBelfastDublinJourney(places, bad), false, String(bad));
    // The whole explanation still goes, without a word about a meter.
    const { routeDistanceKm: _km, ...unmeasured } = record.fareParts!;
    for (const other of [
      { ...record, fareParts: unmeasured as typeof record.fareParts },
      { ...record, fareParts: undefined },
      { ...record, journey: { ...places, pickupAddress: taylor.address } },
      { ...record, journey: { ...places, dropoffAddress: "Dundalk, Co. Louth, Ireland", airportCode: undefined } },
      { ...record, journey: { ...places, vehicleType: "Executive" } },
    ]) {
      const text = buildPriceObjectionText(explainQuickQuote(other, "price_objection", INSTANT)!);
      assert.match(text, /✓ 24\/7 service · guaranteed collection once confirmed/);
      assert.doesNotMatch(text, METER, JSON.stringify(other.journey));
    }
  });

  await check("out-of-area pickups: Belfast-based, only when the travel is really in the fare; never the amount, the miles or the base", async () => {
    const SENTENCE = "Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any necessary travel to reach you.";
    const charged = await channelEnv({ whatsapp: "on" }, { driveCharge: true });
    const newry = toBfs(taylor.address);
    const { quotation, reply } = await quoteThenObjection(charged, taylor.whatsappId, newry);
    const record = await quoteRecordFor(charged, quotation[0]!.url!);
    assert.equal(record.fareParts?.travelToPickupInFare, true);
    assert.ok(reply[0]!.body.includes(SENTENCE));
    assert.ok(reply[0]!.body.length <= 1024);
    assert.doesNotMatch(reply[0]!.body, /driver is (?:coming|travelling)|Glengormley|BT36|Glen Manor/i);
    assert.match(reply[0]!.body, /Estimated NI metered fare/);
    assert.ok(Math.abs(milesOf(record) - passengerMiles(taylor.address, BFS)) < 0.2, "the comparison is the passenger's journey, never the drive to reach them");
    // The same journey with the charge off: the fare does not include the travel, so nothing is said.
    const free = await channelEnv({ whatsapp: "on" }, { driveCharge: false });
    const plain = await quoteThenObjection(free, taylor.whatsappId, newry);
    assert.equal((await quoteRecordFor(free, plain.quotation[0]!.url!)).fareParts?.travelToPickupInFare, false);
    assert.doesNotMatch(plain.reply[0]!.body, /based in Belfast/);
    // A Greater Belfast pickup, and a one-way collected at the airport, never carry it.
    const chargedAgain = await channelEnv({ whatsapp: "on" }, { driveCharge: true });
    for (const draft of [toBfs(casey.address), { ...newry, pickupAddress: BFS, dropoffAddress: taylor.address, fromAirport: true }]) {
      const other = await quoteThenObjection(chargedAgain, casey.whatsappId, draft);
      assert.doesNotMatch(other.reply[0]!.body, /based in Belfast/);
    }
    // Special prices rest on a car already on the way; two out-of-area ends do not say which was measured.
    assert.equal(positioningRecord({ ...record, emptyRun: {} as never })?.fareBasis, "special_price");
    assert.equal(positioningRecord({ ...record, journey: { ...record.journey, dropoffAddress: "3 Sample Street, Enniskillen BT74 1AA" } })?.measuredTo, null);
    assert.equal(positioningRecord({ ...record, fareParts: undefined }), null);
    // Nothing kept with the quotation reveals the charge or the drive.
    assert.deepEqual(Object.keys(record.fareParts!).filter((k) => /charge|base|positioning/i.test(k)), []);
  });

  await check("our fare above the meter figure: left out by default (owner's decision), or shown by his switch, in every channel", async () => {
    const christmas = nextFestive("12-25");
    const run = async (whenAbove: "show" | "omit") => {
      const env = await channelEnv({ whatsapp: "on", phone: "on", whenAbove }, { holidayRate: 1 });
      const [note] = await firstQuotation(env, alex.whatsappId, toBfs(alex.address, christmas, "10:00"));
      const { reply } = await quoteThenObjection(env, casey.whatsappId, toBfs(alex.address)); // £46, above the estimate even after the offer
      const newry = await firstQuotation(env, taylor.whatsappId, toBfs(taylor.address, christmas, "10:00"));
      const voice = await handleVoiceQuote(
        new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup: alex.address, dropoff: "Belfast International Airport", date: christmas, time: "10:00", passengers: 2, suitcases: 2 }) }),
        env as never,
      );
      return { note: note!.body, reply: reply[0]!.body, newry: newry[0]!.body, voice: (await voice.json()) as Record<string, string> };
    };
    const [shown, left] = [await run("show"), await run("omit")];
    for (const text of [shown.note, shown.reply]) assert.match(text, /Estimated NI metered fare:/);
    assert.match(String(shown.voice.priceObjectionSay), /meter fare/);
    for (const text of [left.note, left.reply, left.voice.priceObjectionSay!, left.voice.say!]) {
      assert.doesNotMatch(text, METER, "nothing at all about a meter, not even the illustration");
      assert.match(text, /collection is guaranteed|24\/7 service · guaranteed collection once confirmed/);
    }
    assert.match(left.reply, OFFER);
    // Where the fare is inside the estimate, the switch changes nothing.
    assert.equal(left.newry, shown.newry);
    assert.match(left.newry, /Estimated NI metered fare:/);
  });

  await check("Owner only: the owner's mobile gets it, customers get today's messages", async () => {
    const env = await channelEnv({ whatsapp: "owner" });
    const owner = OWNER_PHONE.replace(/\s/g, "").replace(/^0/, "44");
    assert.match((await quoteThenObjection(env, owner, toBfs(alex.address))).reply[0]!.body, EXPLAINED);
    assert.doesNotMatch((await quoteThenObjection(env, alex.whatsappId, toBfs(alex.address))).reply[0]!.body, EXPLAINED);
  });

  await check("a refused button falls back to the words and the link; no answer from WhatsApp means nothing is sent twice", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    await firstQuotation(env, alex.whatsappId, toBfs(alex.address));
    whatsAppAnswers.push(400);
    const fallback = await customerSays(env, alex.whatsappId, "too expensive");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.type, "text");
    assert.match(fallback[0]!.body, /Book here \(valid until \w{3} \d+ \w{3} \d\d:\d\d\):\nhttps:\/\/www\.myairporttaxini\.co\.uk\/book-quote\/\?id=/);
    await firstQuotation(env, casey.whatsappId, toBfs(casey.address));
    whatsAppAnswers.push("network");
    assert.equal((await customerSays(env, casey.whatsappId, "too expensive")).length, 0);
    whatsAppAnswers.length = 0;
    // Picture quotations switched off: the same words with the link, as those quotations go today.
    const plain = await channelEnv({ whatsapp: "on" }, { card: "off" });
    const text = await quoteThenObjection(plain, alex.whatsappId, toBfs(alex.address));
    assert.equal(text.reply[0]!.type, "text");
    assert.match(text.reply[0]!.body, /Book here/);
  });

  await check("a quotation that has expired, been paid or changed is never explained", async () => {
    const env = await channelEnv({ whatsapp: "on" });
    const [quotation] = await firstQuotation(env, alex.whatsappId, toBfs(alex.address));
    const record = await quoteRecordFor(env, quotation!.url!);
    assert.ok(explainQuickQuote(record, "price_objection", INSTANT));
    for (const change of [{ status: "paid" }, { status: "cancelled" }, { status: "expired" }, { expiresAt: new Date(Date.now() - 1000).toISOString() }] as Partial<QuickQuoteRecord>[]) {
      assert.equal(explainQuickQuote({ ...record, ...change }, "price_objection", INSTANT), null, JSON.stringify(change));
    }
    // An owner-typed price keeps no calculator figures: a total, no journey amounts, no estimate.
    const typed = explainQuickQuote({ ...record, pricingSource: "owner-manual", journey: { ...record.journey, returnJourney: true, returnDate: LATER, returnTime: "10:00" } }, "price_objection", INSTANT)!;
    assert.match(typed.message.price, /for both journeys\.$/);
    assert.equal(typed.message.comparison.length, 0);
    // A new time re-prices the quotation and keeps the new figures, never the old ones.
    const moved = await rescheduleQuickQuote(record, { outboundDate: LATER, outboundTime: "23:30" }, env as never);
    assert.ok(moved.ok);
    assert.ok(moved.record.fareParts);
    assert.match(buildPriceObjectionText(explainQuickQuote(moved.record, "price_objection", INSTANT)!), /\n(?!Weekday daytime)[A-Z][^\n]* tariff · /);
    await env.TRACKING_STORE.delete(FARE_EXPLANATION_SETTINGS_KEY);
    const movedOff = await rescheduleQuickQuote(record, { outboundDate: LATER, outboundTime: "23:30" }, env as never);
    assert.ok(movedOff.ok && movedOff.record.fareParts === undefined);
  });

  /** The owner's diary for that whole day: request only, or closed. */
  const blockDay = async (env: ChannelEnv, date: string, mode: "request_only" | "no_availability") => {
    const settings = await getBookingSettings(env.TRACKING_STORE);
    const at = new Date(Date.now()).toISOString();
    await saveBookingSettings(env.TRACKING_STORE, {
      ...settings,
      unavailablePeriods: [{ id: `test-${mode}`, startLocal: `${date}T00:00` as never, endLocal: `${date}T23:59` as never, mode, createdAt: at, updatedAt: at }],
    });
  };
  const editQuote = async (env: ChannelEnv, url: string, change: Partial<QuickQuoteRecord>) => {
    const record = await quoteRecordFor(env, url);
    await env.TRACKING_STORE.put(`quick-quote:id:${record.id}`, JSON.stringify({ ...record, ...change }));
  };

  await check("a price objection after anything has changed gets today's reply: no price, comparison or Book now button from the explanation", async () => {
    type Change = (env: ChannelEnv, url: string) => Promise<void>;
    const journeyChange = (change: object): Change => async (env, url) => editQuote(env, url, { journey: { ...(await quoteRecordFor(env, url)).journey, ...change } });
    const convoChange = (change: object): Change => async (env) => {
      const convo = await conversationOf(env, alex.whatsappId);
      await env.TRACKING_STORE.put(`whatsapp:convo:${alex.whatsappId}`, JSON.stringify({ ...convo, ...change }));
    };
    const cases: Array<[string, Change]> = [
      ["now a request-only time", (env) => blockDay(env, WEEKDAY, "request_only")],
      ["now closed", (env) => blockDay(env, WEEKDAY, "no_availability")],
      ["a damaged diary", async (env) => { await env.TRACKING_STORE.put("booking:settings", JSON.stringify({ unavailablePeriods: [{ broken: true }] })); }],
      ["paid", (env, url) => editQuote(env, url, { status: "paid" })],
      ["cancelled", (env, url) => editQuote(env, url, { status: "cancelled" })],
      ["expired", (env, url) => editQuote(env, url, { expiresAt: new Date(Date.now() - 1000).toISOString() })],
      ["an unreadable time limit", (env, url) => editQuote(env, url, { expiresAt: "soon" })],
      ["a missing time limit", (env, url) => editQuote(env, url, { expiresAt: undefined as never })],
      ["another price", (env, url) => editQuote(env, url, { quotedAmount: 60, quotedAmountLabel: "£60" })],
      ["a special price that ended", (env, url) => editQuote(env, url, { specialPriceEnded: { at: "", previousAmount: 40, previousAmountLabel: "£40" } })],
      ["a special price with no journey behind it", (env, url) => editQuote(env, url, { emptyRun: { normalAmountGbp: 46, normalJourneyFareGbp: 46, normalSurchargeGbp: 0, airportFixedCostsGbp: 0, discountedAmountGbp: 46, pickupLabel: alex.address, dropoffLabel: BFS, pickup: null, dropoff: null, airportCode: "BFS", fromAirport: false, durationMinutes: 30, vehicle: "Saloon" } })],
      ["an unreadable special price", (env, url) => editQuote(env, url, { emptyRun: {} as never })],
      ["moved to another time at the same price", journeyChange({ outboundTime: "10:30" })],
      ["no date chosen", journeyChange({ outboundDate: "", outboundTime: "" })],
      ["a different link in the chat", async (env, url) => convoChange({ lastQuoteUrl: url.replace("www.", "old.") })(env, url)],
      ["the quotation is gone", async (env, url) => env.TRACKING_STORE.delete(`quick-quote:id:${new URL(url).searchParams.get("id")}`)],
    ];
    for (const [name, change] of cases) {
      const replies: SentMessage[][] = [];
      for (const channels of [{}, { whatsapp: "on" }] as const) {
        const env = await channelEnv(channels);
        const [quotation] = await firstQuotation(env, alex.whatsappId, toBfs(alex.address));
        await change(env, quotation!.url!);
        replies.push(await customerSays(env, alex.whatsappId, "any discount?"));
      }
      assert.ok(replies[0]!.length > 0, name);
      assert.deepEqual(steady(replies[1]!), steady(replies[0]!), name);
      assert.doesNotMatch(replies[1]!.map((m) => m.body).join("\n"), EXPLAINED, name);
    }
    // Storage that fails is "not known", never "free".
    const env = await channelEnv({ whatsapp: "on" });
    const [quotation] = await firstQuotation(env, alex.whatsappId, toBfs(alex.address));
    const record = await quoteRecordFor(env, quotation!.url!);
    assert.deepEqual(await fareExplanationEligibility(env, env.TRACKING_STORE, record), { ok: true, basis: "instant" });
    const failing = { ...env.TRACKING_STORE, get: async () => { throw new Error("storage down"); } } as unknown as KVNamespace;
    assert.deepEqual(await fareExplanationEligibility(env, failing, record), { ok: false, reason: "not_known" });
    const noBookings = {
      ...env.TRACKING_STORE,
      get: async (key: string, type?: unknown) => {
        if (key.startsWith("booking:trip:")) throw new Error("storage down");
        return (env.TRACKING_STORE.get as (k: string, t?: unknown) => Promise<unknown>)(key, type);
      },
    } as unknown as KVNamespace;
    assert.equal((await fareExplanationEligibility(env, noBookings, record)).ok, false, "bookings that cannot be read");
    for (const basis of [null, undefined, "request_only"]) assert.equal(explainQuickQuote(record, "price_objection", { basis: basis as never }), null, "nothing without an established basis");
  });

  await check("a journey the owner confirms first: every channel is exactly today's, offer included; his own quotation is approved already", async () => {
    const date = nextFestive("12-25");
    const replies: string[][] = [];
    const spoken: Record<string, unknown>[] = [];
    for (const channels of [{}, { whatsapp: "on", phone: "on", email: "on" }] as const) {
      const env = await channelEnv(channels);
      await blockDay(env, date, "request_only");
      const { quotation, reply } = await quoteThenObjection(env, casey.whatsappId, toBfs(casey.address, date, "10:00"));
      replies.push([...steady(quotation), ...steady(reply)]);
      const response = await handleVoiceQuote(
        new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup: alex.address, dropoff: "Belfast International Airport", date, time: "10:00", passengers: 2, suitcases: 2 }) }),
        env as never,
      );
      spoken.push(JSON.parse((await response.text()).replace(/[a-f0-9]{48}/g, "X")) as Record<string, unknown>);
      if (!("whatsapp" in channels)) continue;
      const owners = await createPricedQuickQuote({ pickupAddress: alex.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, journeyMode: "one-way", outboundDate: date, outboundTime: "10:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon" }, env as never, { createdByOwner: true });
      assert.ok(owners.ok);
      assert.deepEqual(await fareExplanationEligibility(env, env.TRACKING_STORE, owners.record), { ok: true, basis: "owner_approved" });
      assert.match(owners.whatsappReply, EXPLAINED);
      await blockDay(env, date, "no_availability");
      assert.equal((await fareExplanationEligibility(env, env.TRACKING_STORE, owners.record)).ok, false, "a closed day is closed for his own quotation too");
    }
    assert.deepEqual(replies[1], replies[0]);
    assert.equal(spoken[0]!.requestOnly, true);
    assert.deepEqual(spoken[1], spoken[0]);
  });

  await check("sending: a server error, a timeout or silence is never followed by a second message; a real refusal is, and the mark follows what happened", async () => {
    const asks = async (answers: Array<number | "network" | "no-id">) => {
      const env = await channelEnv({ whatsapp: "on" });
      await firstQuotation(env, alex.whatsappId, toBfs(alex.address));
      const before = whatsAppRequests.length;
      whatsAppAnswers.push(...answers);
      const got = await customerSays(env, alex.whatsappId, "any discount?");
      assert.equal(whatsAppAnswers.length, 0, "every planned answer was used");
      return { env, got, requests: whatsAppRequests.length - before, marked: Boolean((await conversationOf(env, alex.whatsappId)).fareExplainedFor) };
    };
    for (const answer of [500, 502, 503, 504, 408, 499, "network", "no-id"] as const) {
      const button = await asks([answer]);
      assert.deepEqual([button.got.length, button.requests, button.marked], [0, 1, true], `button: ${answer}`);
      const text = await asks([400, answer]);
      assert.deepEqual([text.got.length, text.requests, text.marked], [0, 2, true], `text: ${answer}`);
      for (const { env } of [button, text]) {
        const last = (await getWhatsAppChat(env.TRACKING_STORE, alex.whatsappId))!.messages.at(-1)!;
        assert.match(last.text, /\n\[Delivery unconfirmed\. It may have arrived, so nothing else was sent\.\]$/, `${answer}`);
        assert.equal(last.failed, undefined, "never shown to the owner as not delivered");
      }
      // It may have arrived, so asking again gets today's reply and never the explanation twice.
      assert.doesNotMatch((await customerSays(button.env, alex.whatsappId, "any discount?")).map((m) => m.body).join("\n"), EXPLAINED);
    }
    for (const refusal of [400, 429]) {
      const one = await asks([refusal]);
      assert.deepEqual([one.got.length, one.got[0]!.type, one.requests, one.marked], [1, "text", 2, true], `${refusal}`);
      assert.match(one.got[0]!.body, EXPLAINED);
      // Refused in both forms: the customer has nothing, so today's reply goes, and it can be explained later.
      const both = await asks([refusal, refusal]);
      assert.deepEqual([both.got.length, both.requests, both.marked], [1, 3, false], `${refusal} twice`);
      assert.doesNotMatch(both.got[0]!.body, EXPLAINED);
      assert.match((await customerSays(both.env, alex.whatsappId, "any discount?"))[0]!.body, EXPLAINED);
    }
  });

  await check("a festive quotation WhatsApp did not accept is never followed by the note", async () => {
    const draft = toBfs(casey.address, nextFestive("12-25"), "10:00");
    for (const [name, card, answers] of [
      ["the picture message got no answer", "on", ["network"]],
      ["the ordinary message got no answer in any form", "off", ["network", "network", "network"]],
    ] as const) {
      const env = await channelEnv({ whatsapp: "on" }, { card });
      whatsAppAnswers.push(...answers);
      assert.equal((await firstQuotation(env, casey.whatsappId, draft)).length, 0, name);
      assert.equal(whatsAppAnswers.length, 0);
      // The picture message carried the comparison and may have arrived; the plain one never had it.
      assert.equal(Boolean((await conversationOf(env, casey.whatsappId)).fareExplainedFor), card === "on", name);
    }
    // The quotation that carries the comparison: one request, whatever the unclear answer, and an honest record of it.
    for (const answer of [500, 502, 503, 504, 408, 499, "network", "no-id"] as const) {
      const env = await channelEnv({ whatsapp: "on" });
      const before = whatsAppRequests.length;
      whatsAppAnswers.push(answer);
      const got = await firstQuotation(env, casey.whatsappId, draft);
      assert.deepEqual([got.length, whatsAppRequests.length - before, whatsAppAnswers.length], [0, 1, 0], `${answer}`);
      const sent = (await getWhatsAppChat(env.TRACKING_STORE, casey.whatsappId))!.messages.filter((m) => m.from === "assistant");
      assert.equal(sent.length, 1);
      assert.match(sent[0]!.text, /NI metered fare[\s\S]*\n\[Button: Book now\]\n\[Delivery unconfirmed\. It may have arrived, so nothing else was sent\.\]$/);
      assert.equal(sent[0]!.failed, undefined);
      assert.ok((await conversationOf(env, casey.whatsappId)).fareExplainedFor, "once per quotation still holds");
      assert.doesNotMatch((await customerSays(env, casey.whatsappId, "any discount?")).map((m) => m.body).join("\n"), EXPLAINED);
    }
    // Refused with its picture, then with the banner: the ordinary quotation goes, and the comparison once after it.
    const refused = await channelEnv({ whatsapp: "on" });
    const asked = whatsAppRequests.length;
    whatsAppAnswers.push(400);
    const instead = await firstQuotation(refused, casey.whatsappId, draft);
    assert.equal(whatsAppAnswers.length, 0);
    assert.equal(whatsAppRequests.length - asked, 3);
    assert.equal(instead.length, 2);
    assert.doesNotMatch(instead[0]!.body, EXPLAINED);
    assert.match(instead[1]!.body, EXPLAINED);
    // The quotation above it has the link, so the note has neither a button nor a link of its own, and gives the stored expiry.
    const linkOf = /https:\/\/www\.myairporttaxini\.co\.uk\/book-quote\/\?id=[a-f0-9]+/;
    const first = await quoteRecordFor(refused, linkOf.exec(instead[0]!.body)![0]);
    assert.deepEqual([instead[1]!.type, instead[1]!.button, instead[1]!.url], ["text", undefined, undefined]);
    assert.doesNotMatch(instead[1]!.body, /https?:|Book (?:now|here)/i);
    assert.ok(instead[1]!.body.endsWith(`\n\nYour quote above is valid until ${ukTime(first.expiresAt!)}.`), instead[1]!.body);
    assert.match(instead[1]!.body, /Estimated NI metered fare:\n\*£\d+–£\d+\*\n[^\n]+\nExcludes tolls and airport charges\.\n/);
    // The quotation arrived but its note was refused: it can still be explained if they ask.
    const env = await channelEnv({ whatsapp: "on" }, { card: "off" });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (typeof init?.body === "string" && /Estimated NI metered fare/.test(init.body)) return new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });
      return real(input, init);
    }) as typeof fetch;
    try {
      assert.equal((await firstQuotation(env, casey.whatsappId, draft)).length, 1);
    } finally {
      globalThis.fetch = real;
    }
    assert.equal((await conversationOf(env, casey.whatsappId)).fareExplainedFor, undefined);
    assert.match((await customerSays(env, casey.whatsappId, "any discount?"))[0]!.body, EXPLAINED);
  });

  await check("a quotation too long to carry the comparison: the whole quotation first, then a brief note without a second Book now; none under an unclear one", async () => {
    const hall = (name: string) => `${`${name} `.repeat(14).trim()}, 1 Sample Street`;
    const draft = {
      pickupAddress: `${hall("Example Hall")}, Newry BT34 1AA`, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false,
      outboundDate: nextFestive("12-31"), outboundTime: "09:30", returnJourney: true, returnDate: nextFestive("01-01"), returnTime: "18:00",
    };
    if (draft.returnDate < draft.outboundDate) draft.returnDate = `${Number(draft.outboundDate.slice(0, 4)) + 1}-01-01`;
    for (const whenAbove of ["show", "omit"] as const) {
      const env = await channelEnv({ whatsapp: "on", whenAbove }, { driveCharge: true, holidayRate: 1 });
      const got = await firstQuotation(env, taylor.whatsappId, draft);
      const record = await quoteRecordFor(env, got[0]!.url!);
      assert.equal(got[0]!.footer, `Tap Book now to pay securely. Valid until ${ukTime(record.expiresAt!)}.`, "the stored expiry");
      assert.equal(got.filter((m) => m.button || m.url).length, 1, "one Book now");
      assert.ok(got[0]!.body.includes(`*${record.quotedAmountLabel} fixed return fare*`) && got.every((m) => m.body.length <= 1024));
      const all = got.map((m) => m.body).join("\n");
      assert.match(all, /24\/7 service · guaranteed collection once confirmed/);
      assert.match(all, /based in Belfast/);
      assert.equal(/NI metered fare, both journeys:\n\*£/.test(all), whenAbove === "show", `${whenAbove}: ${all}`);
      if (!got[0]!.body.includes(draft.pickupAddress)) assert.ok(got[0]!.body.includes("(Addresses shortened here. Your booking link shows them in full.)"));
      if (got.length === 2) {
        assert.equal(got[1]!.type, "text");
        assert.doesNotMatch(got[1]!.body, /https?:|Book now/i);
        assert.ok(got[1]!.body.endsWith(`Your quote above is valid until ${ukTime(record.expiresAt!)}.`));
      }
      assert.equal(got.length, 2, `${whenAbove}: this one does not fit in one message`);
      for (const answer of [502, "network", "no-id"] as const) {
        const other = await channelEnv({ whatsapp: "on", whenAbove }, { driveCharge: true, holidayRate: 1 });
        const before = whatsAppRequests.length;
        whatsAppAnswers.push(answer);
        assert.equal((await firstQuotation(other, taylor.whatsappId, draft)).length, 0);
        assert.equal(whatsAppRequests.length - before, 1, `${answer}: no note under a quotation that may not have arrived`);
      }
    }
  });

  await check("the \"Quote saved\" email: a section under Book now on the four dates only; otherwise the email is byte for byte today's", async () => {
    const save = async (channels: Parameters<typeof channelEnv>[0], date: string, options = {}) => {
      const env = await channelEnv(channels, options);
      const journey = {
        pickupLabel: alex.address, dropoffLabel: BFS, airportCode: "BFS", isFromAirport: false, returnJourney: false,
        tripDate: date, tripTime: "10:00", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)",
      };
      const quote = await createPricedQuickQuote({ pickupAddress: alex.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, journeyMode: "one-way", outboundDate: date, outboundTime: "10:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", expressDropOffSelected: false }, env as never, { createdByOwner: false });
      assert.ok(quote.ok);
      const heldPrice = await createSavedQuoteHeldPrice(env as never, journey as never, { totalAmount: quote.record.quotedAmount, amountLabel: quote.record.quotedAmountLabel } as never, 7);
      assert.ok(heldPrice, "a held price");
      const record = {
        token: "t".repeat(40), reference: "SQ-TEST01", status: "saved", customerName: alex.name, customerEmail: alex.email,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        journey, pricing: { totalAmount: heldPrice.amount, currency: "GBP", amountLabel: heldPrice.amountLabel }, heldPrice,
      } as unknown as SavedQuoteRecord;
      const now = new Date();
      const section = await savedQuoteFareExplanation(env as never, record, now);
      return { env, record, section, email: buildSavedQuoteInitialBrandedEmail(record, { now, fareExplanation: section }), plain: buildSavedQuoteInitialBrandedEmail(record, { now }) };
    };
    const xmas = await save({ email: "on" }, nextFestive("12-25"));
    assert.ok(xmas.section);
    const html = xmas.email.html;
    assert.ok(html.indexOf("Book now at") < html.indexOf("Fixed fare vs metered fare"), "the button stays above the section");
    assert.match(xmas.email.text, /Estimated NI metered fare: £\d+–£\d+\nChristmas Day tariff · 0–30 min waiting\nExcludes tolls and airport charges\.\n/);
    assert.match(xmas.email.text, new RegExp(`Your fixed fare: ${xmas.record.heldPrice!.amountLabel}`));
    assert.equal(xmas.email.subject, xmas.plain.subject);
    // Moved to another time since, or now a journey the owner confirms first: the usual email.
    assert.equal(await savedQuoteFareExplanation(xmas.env as never, { ...xmas.record, journey: { ...xmas.record.journey, tripTime: "11:00" } }, new Date(Date.now())), null);
    await blockDay(xmas.env, nextFestive("12-25"), "request_only");
    assert.equal(await savedQuoteFareExplanation(xmas.env as never, xmas.record, new Date(Date.now())), null);
    // Take the section away and it is the same email.
    assert.equal(xmas.email.text.replace(/Fixed fare vs metered fare\n[\s\S]*?\n\n(?=View or change)/, ""), xmas.plain.text);
    assert.equal((await save({ email: "on" }, WEEKDAY)).section, null, "an ordinary date");
    assert.equal((await save({ whatsapp: "on", phone: "on" }, nextFestive("12-25"))).section, null, "email switched off");
    const other = await save({ email: "on" }, nextFestive("12-31"));
    assert.equal(await savedQuoteFareExplanation({ TRACKING_STORE: memoryKv() } as never, other.record, new Date()), null, "no stored price to explain");
  });

  await check("Olivia: an answer for \"too dear\", the festive comparison before the booking question, and today's reply when off", async () => {
    const ask = async (channels: Parameters<typeof channelEnv>[0], date: string, extra: Record<string, unknown> = {}) => {
      const env = await channelEnv(channels);
      const response = await handleVoiceQuote(
        new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup: alex.address, dropoff: "Belfast International Airport", date, time: "10:00", passengers: 2, suitcases: 2, ...extra }) }),
        env as never,
      );
      const body = (await response.json()) as { ok: boolean; say: string; priceGbp: number; priceObjectionSay: string };
      assert.equal(body.ok, true, JSON.stringify(body));
      return body;
    };
    const off = await ask({}, WEEKDAY);
    assert.equal("priceObjectionSay" in off, false);
    const on = await ask({ phone: "on" }, WEEKDAY);
    assert.equal(on.say, off.say, "an ordinary date: the price is said exactly as today");
    assert.equal(on.priceGbp, off.priceGbp);
    assert.match(on.priceObjectionSay, /^I understand\. For your journey, the estimated meter fare is around \d+ to \d+ pounds, at the weekday daytime rate, with up to 30 minutes' waiting, before tolls and airport charges\. Once your booking is confirmed your collection is guaranteed, day or night, we normally send your driver's contact details 24 hours before, and your fare stays fixed whatever the traffic\.$/);
    const festiveOff = await ask({}, nextFestive("01-01"));
    const festive = await ask({ phone: "on" }, nextFestive("01-01"));
    assert.match(festive.say, /Christmas and New Year rate/);
    const question = festiveOff.say.match(/That's a quotation until.*$|You book it on.*$|Because it's less.*$/)![0];
    assert.ok(festive.say.endsWith(question), "the booking question is still the last thing said");
    for (const said of [on.priceObjectionSay, festive.say]) assert.doesNotMatch(said, /[£✓*–]|24\/7|\bNI\b|My Airport Taxi|% off|discount/, said);
    // Calls are charged, so what is added stays short.
    const words = (text: string) => text.split(/\s+/).length;
    assert.ok(words(on.priceObjectionSay) <= 75, `${words(on.priceObjectionSay)} words`);
    assert.ok(words(festive.say) - words(festiveOff.say) <= 75, `${words(festive.say) - words(festiveOff.say)} words added`);
    for (const ends of [{ pickup: CITY_HALL, dropoff: "Dublin Airport" }, { pickup: "Dublin Airport", dropoff: CITY_HALL }]) {
      const dublin = (await ask({ phone: "on" }, WEEKDAY, ends)).priceObjectionSay;
      assert.match(dublin, /^I understand\. As an example only, Northern Ireland meter rates over the whole route would be around \d+ to \d+ pounds, .* That isn't an actual Irish or cross-border fare\. Once/);
      assert.ok(words(dublin) <= 75, `${words(dublin)} words`);
      const usual = (await ask({ phone: "on", dublin: "omit" }, WEEKDAY, ends)).priceObjectionSay;
      assert.doesNotMatch(usual, METER, "left out by the owner's default");
    }
    const lisburn = await ask({ phone: "on" }, WEEKDAY, { pickup: alex.address, dropoff: "Dublin Airport" });
    assert.doesNotMatch(lisburn.priceObjectionSay, /meter/, "Lisburn is not Belfast");
  });

  await check("the owner's switches: each channel on its own, a record of changes, and nothing sent by saving", async () => {
    const store = memoryKv();
    const sent = outbox.length;
    const post = (settings: unknown) => handleOwnerFareExplanation(new Request("https://internal.invalid/owner/whatsapp-centre/fare-explanation", { method: "POST", body: JSON.stringify({ settings }) }), { TRACKING_STORE: store });
    assert.equal((await post({ whatsapp: "everyone", email: "on", phone: "on", whenAbove: "show", dublin: "omit" })).status, 400);
    assert.equal((await post({ whatsapp: "on", email: "on", phone: "on", whenAbove: "show", dublin: "yes" })).status, 400);
    assert.equal((await post({ whatsapp: "owner", email: "off" })).status, 400);
    assert.equal(((await (await post({ whatsapp: "owner", email: "off", phone: "off", whenAbove: "omit", dublin: "omit" })).json()) as { change: string }).change, "WhatsApp: Off → Owner only");
    const saved = await saveFareExplanationSettings(store, { whatsapp: "on", email: "on", phone: "off" });
    assert.equal(saved.change, "WhatsApp: Owner only → On; Quote saved email: Off → On");
    assert.equal((await saveFareExplanationSettings(store, { whatsapp: "on", email: "on", phone: "off" })).change, "No change");
    assert.equal((await saveFareExplanationSettings(store, { whatsapp: "on", email: "on", phone: "off", whenAbove: "show" })).change, "Meter figure when our fare is higher: shown");
    assert.equal((await saveFareExplanationSettings(store, { whatsapp: "on", email: "on", phone: "off", whenAbove: "show", dublin: "off" })).change, "Belfast and Dublin illustration: off");
    const report = (await (await handleOwnerFareExplanation(new Request("https://internal.invalid/x"), { TRACKING_STORE: store, OWNER_APPROVAL_WHATSAPP: OWNER_PHONE })).json()) as { settings: { whatsapp: string }; ownerReady: boolean; audit: unknown[] };
    assert.equal(report.settings.whatsapp, "on");
    assert.equal(report.ownerReady, true);
    assert.equal(report.audit.length, 4);
    assert.doesNotMatch(JSON.stringify(report), /07700/, "the owner's number is never sent to the page");
    assert.equal(outbox.length, sent);
    // Through the Worker itself: only the owner's key reads or changes the switches.
    const env = { TRACKING_STORE: store, OWNER_ACCESS_KEY: "test-owner-key", DRIVER_ACCESS_KEY: "test-driver-key" };
    const call = (headers: Record<string, string>, body?: unknown) => worker.fetch(
      new Request("https://internal.invalid/owner/whatsapp-centre/fare-explanation", { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) }), env as never);
    const before = store.data.get(FARE_EXPLANATION_SETTINGS_KEY);
    const allOn = { settings: { whatsapp: "on", email: "on", phone: "on", whenAbove: "show", dublin: "show" } };
    for (const headers of [{}, { "X-Driver-Key": "wrong" }, { "X-Driver-Key": "test-driver-key" }, { "X-Driver-Key": "test-owner-key", "X-Driver-Session": "x" }] as Record<string, string>[]) {
      for (const body of [undefined, allOn]) assert.equal((await call(headers, body)).status, 401, JSON.stringify(headers));
    }
    assert.equal(store.data.get(FARE_EXPLANATION_SETTINGS_KEY), before, "nothing changed without the owner's key");
    assert.equal((await call({ "X-Driver-Key": "test-owner-key" })).status, 200);
  });

  await check("the owner's own Quick Quote: the festive note goes in the copyable reply only when WhatsApp is fully on", async () => {
    const make = async (channels: Parameters<typeof channelEnv>[0], date: string) => {
      const env = await channelEnv(channels);
      const quote = await createPricedQuickQuote({ pickupAddress: alex.address, dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, journeyMode: "one-way", outboundDate: date, outboundTime: "10:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon" }, env as never, { createdByOwner: true });
      assert.ok(quote.ok);
      return quote.whatsappReply;
    };
    assert.match(await make({ whatsapp: "on" }, nextFestive("12-25")), /Estimated NI metered fare[\s\S]*pay securely here:\n\nhttps/);
    for (const [channels, date] of [[{ whatsapp: "owner" }, nextFestive("12-25")], [{ whatsapp: "on" }, WEEKDAY], [{}, nextFestive("12-25")]] as const) {
      assert.doesNotMatch(await make(channels, date), EXPLAINED);
    }
  });

  await check("the longest wording fits WhatsApp's button message with room to spare", async () => {
    const env = await channelEnv({ whatsapp: "on" }, { driveCharge: true });
    let longest = 0;
    for (const draft of [
      returning(taylor.address, [WEEKDAY, "19:45"], [LATER, "05:50"]),
      returning(taylor.address, [nextFestive("12-24"), "13:30"], [nextFestive("12-31"), "19:40"]),
      { ...returning(taylor.address, [WEEKDAY, "09:30"], [LATER, "21:15"]), passengers: 4, suitcases: 4 },
    ]) {
      const [quotation] = await firstQuotation(env, taylor.whatsappId, draft);
      const record = await quoteRecordFor(env, quotation!.url!);
      const clarity = explainQuickQuote(record, "price_objection", INSTANT)!;
      const offer = { percent: 5, amountLabel: "£1,234.56", previousAmountLabel: "£1,299.99" };
      const [reply, note] = [buildPriceObjectionText(clarity, offer), buildFestiveQuotationNote(clarity)];
      for (const text of [reply, note]) {
        assert.ok(text.length <= 1024, `${text.length}`);
        assert.match(text, /✓ 24\/7 service · guaranteed collection once confirmed/);
        assert.match(text, /Estimated NI metered fare/);
        longest = Math.max(longest, text.length);
      }
      assert.ok(buildFareExplanationEmailBox(clarity).details.length === 2, "the email has the two amounts and the out-of-area sentence");
    }
    assert.ok(longest <= 700, `${longest}`);
  });

  realLog(`\nAll ${groups} fare explanation checks passed.`);
}

main().catch((error) => { console.error(error); process.exit(1); });
