/**
 * The Republic of Ireland meter illustration for Belfast and Dublin quotations (issue #1427).
 *
 *   npm run test:safe -- scripts/check-irish-meter-comparison.ts
 *
 * Public landmarks and fictional customers. Storage is in memory, the map is a stand-in and the exchange
 * rate is invented: nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { fareComparisonLines } from "../shared/fare-comparison-card";
import { renderBrandedEmail } from "../shared/branded-email-template";
import { buildFareComparisonCard, buildFareExplanationEmailBox, buildFestiveQuotationSpoken, buildPriceObjectionSpoken, buildPriceObjectionText, buildWebsiteFareComparison, explainQuickQuote, FARE_EXPLANATION_WHATSAPP_MAX } from "../shared/fare-explanation";
import { FARE_EXPLANATION_OFF, FARE_EXPLANATION_SETTINGS_KEY, parseFareExplanationSettings, type FareExplanationSettings } from "../shared/fare-explanation-settings";
import { buildIrishMeterIllustration, IRISH_METER_CALENDAR, irishIllustrationAllowed, irishMeterFareCents, irishMeterRateAt, usableEurGbpRate, type EurGbpRate, type IrishMeterLegInput } from "../shared/irish-taxi-meter";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import { parseWebsiteFareComparison, type WebsiteFareComparison } from "../shared/website-fare-comparison";
import { layoutQuoteCard, buildQuoteCardFacts } from "../shared/whatsapp-quote-card";
import { ECB_DAILY_RATES_URL, EUR_GBP_RATE_KEY, parseEcbDailyRates, readEurGbpRate, refreshEurGbpRate } from "../workers/addresses/src/ecb-rate";
import { handleOwnerFareExplanation, readFareExplanationSettings, saveFareExplanationSettings } from "../workers/addresses/src/fare-explanation";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { alex, BFS, channelEnv, CITY_HALL, customerSays, DUB, DUBLIN_CITY, firstQuotation, installOutsideStandIns, memoryKv, outbox, quoteRecordFor, taylor } from "./lib/fare-explanation-harness";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = (...a: unknown[]) => { if (process.env.DEBUG_WARN) realLog(...a); };
let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const RATE: EurGbpRate = { date: new Date(Date.now()).toISOString().slice(0, 10), gbpPerEur: 0.835 };
const at = (time: string) => { const [h, m] = time.split(":").map(Number); return h! * 60 + m!; };
const figure = (legs: Array<[string, string, boolean?]>, more: Partial<{ distanceKm: number | null; durationMinutes: number | null; rate: EurGbpRate | null }> = {}) =>
  buildIrishMeterIllustration({ legs: legs.map(([date, time, airportCollection = false]): IrishMeterLegInput => ({ date, time, airportCollection })), distanceKm: 160, durationMinutes: 115, rate: RATE, ...more });

async function main() {
  await check("meter readings worked out by hand from the Order", () => {
    // 160 km. Premium: 500 m, then 132 units of 110.5 m (14,586 m), leaves 144,914 m = 1,594.2 units of 90.9 m, so 1,595.
    assert.equal(irishMeterFareCents("premium", 160), 540 + 20 * (132 + 1595));
    // Standard: 96 units of 151.5 m (14,544 m), leaves 144,956 m = 1,246.4 units of 116.3 m, so 1,247.
    assert.equal(irishMeterFareCents("standard", 160), 440 + 20 * (96 + 1247));
    // Special: 90.9 m units throughout: 159,500 m = 1,754.7, so 1,755.
    assert.equal(irishMeterFareCents("special", 160), 540 + 20 * 1755);
    // 30 minutes' waiting: 1,800 s / 15.4 s = 116.88 units on top of 1,594.2, so 1,712 in all. One counter, one rounding.
    assert.equal(irishMeterFareCents("premium", 160, 1800), 540 + 20 * (132 + 1712));
    assert.equal(irishMeterFareCents("standard", 160, 1800), 440 + 20 * (96 + 1338));
    // The Order: Tariff A ends at EUR 23.60 (standard) and EUR 31.80 (premium), and the next unit makes it 23.80 and 32.00.
    assert.equal(irishMeterFareCents("standard", 0.5 + 14.544), 2360);
    assert.equal(irishMeterFareCents("standard", 0.5 + 14.5441), 2380);
    assert.equal(irishMeterFareCents("premium", 0.5 + 14.586), 3180);
    assert.equal(irishMeterFareCents("premium", 0.5 + 14.5861), 3200);
    // One full unit exactly is one unit, and any part of the next is another.
    assert.equal(irishMeterFareCents("special", 0.5 + 0.0909), 560);
    assert.equal(irishMeterFareCents("special", 0.5 + 0.091), 580);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 3]) assert.equal(irishMeterFareCents("standard", bad), null);
    assert.equal(irishMeterFareCents("standard", 160, -1), null);
  });

  await check("the rate at each hour is the NTA calendar's", () => {
    // Table A5: 00-04, 04-08, 08-20, 20-24. 1 Standard, 2 Premium, 3 Special.
    const table: Record<string, string> = {
      "2026-12-24": "2213", "2026-12-25": "3333", "2026-12-26": "3322", "2026-12-27": "3222", "2026-12-28": "2222",
      "2026-12-31": "2213", "2027-01-01": "3322", "2027-01-02": "3212", "2027-01-03": "3222",
      "2027-02-01": "2222", "2027-03-16": "2212", "2027-03-17": "2222", "2027-03-18": "2212", "2027-03-26": "2212", "2027-03-27": "3212", "2027-03-28": "3222", "2027-03-29": "2222",
      "2027-05-01": "3212", "2027-05-03": "2222", "2027-06-07": "2222", "2027-08-02": "2222", "2027-10-25": "2222",
      "2027-12-23": "2212", "2027-12-24": "2213", "2027-12-25": "3333", "2027-12-26": "3322", "2027-12-27": "2222", "2027-12-28": "2222",
      "2027-12-31": "2213", "2028-01-01": "3322", "2028-01-02": "3222", "2028-01-03": "2222",
    };
    const names = { standard: "1", premium: "2", special: "3" } as const;
    for (const [date, expected] of Object.entries(table)) {
      const bands: Array<[string, string]> = [["00:00", "03:59"], ["04:00", "07:59"], ["08:00", "19:59"], ["20:00", "23:59"]];
      const first = bands.map(([from]) => names[irishMeterRateAt(date, at(from))!]).join("");
      const last = bands.map(([, to]) => names[irishMeterRateAt(date, at(to))!]).join("");
      assert.equal(first, expected, `${date} from the first minute`);
      assert.equal(last, expected, `${date} to the last minute`);
    }
    assert.equal(irishMeterRateAt("2026-11-30", 600), null);
    assert.equal(irishMeterRateAt("2028-01-04", 600), null);
    assert.equal(irishMeterRateAt("tomorrow", 600), null);
    for (const date of IRISH_METER_CALENDAR.publicHolidays) assert.ok(date >= IRISH_METER_CALENDAR.from && date <= IRISH_METER_CALENDAR.to);
    // 12 July is a holiday in Northern Ireland only.
    assert.equal(irishMeterRateAt("2027-07-12", 600), "standard");
  });

  await check("one journey: the rates it could fall under, a low end with no waiting, and no figure without the facts", () => {
    assert.deepEqual(figure([["2027-01-01", "11:00"]])!.rates, [["premium"]]);
    assert.deepEqual(figure([["2027-01-01", "07:00"]])!.rates, [["premium", "special"]], "New Year's Day, across 8am");
    assert.deepEqual(figure([["2026-12-31", "19:00"]])!.rates, [["standard", "special"]], "New Year's Eve, across 8pm");
    assert.deepEqual(figure([["2027-01-13", "10:00"]])!.rates, [["standard"]]);
    // 115 minutes and 30 of waiting from 17:34 ends at 19:59; a minute later it reaches 8pm. A flight's hour counts too.
    assert.deepEqual(figure([["2027-01-13", "17:34"]])!.rates, [["standard"]]);
    assert.deepEqual(figure([["2027-01-13", "17:35"]])!.rates, [["standard", "premium"]]);
    assert.deepEqual(figure([["2027-01-13", "16:34", true]])!.rates, [["standard"]]);
    assert.deepEqual(figure([["2027-01-13", "16:35", true]])!.rates, [["standard", "premium"]]);
    const one = figure([["2027-01-01", "11:00"]])!;
    assert.deepEqual([one.lowEuro, one.highEuro], [350, 374]); // 350.80 and 374.20
    assert.deepEqual(one.pounds, { low: 292, high: 312, rateDate: RATE.date }); // 292.918 and 312.457, both rounded down
    const mixed = figure([["2027-01-01", "07:00"]])!;
    assert.equal(mixed.lowEuro, 350, "the lower rate, no waiting");
    assert.equal(mixed.highEuro, 379, "the higher rate, with waiting"); // 1,754.7 + 116.9 = 1,872 units: 379.80
    assert.equal(figure([["2027-01-01", "11:00"]], { rate: null })!.pounds, null);
    for (const [name, value] of Object.entries({
      "no date": figure([["", "11:00"]]), "no time": figure([["2027-01-01", ""]]), "not a time": figure([["2027-01-01", "25:00"]]), "no journeys": figure([]),
      "no distance": figure([["2027-01-01", "11:00"]], { distanceKm: null }), "no driving time": figure([["2027-01-01", "11:00"]], { durationMinutes: null }),
      "distance and time disagree (too fast)": figure([["2027-01-01", "11:00"]], { durationMinutes: 40 }),
      "distance and time disagree (too slow)": figure([["2027-01-01", "11:00"]], { durationMinutes: 400 }),
      "past the calendar": figure([["2028-01-04", "11:00"]]), "runs past the calendar": figure([["2028-01-03", "23:00"]]), "before it": figure([["2026-11-30", "11:00"]]),
      "a return with no time": figure([["2027-01-01", "11:00"], ["2027-01-04", ""]]), "a return past the calendar": figure([["2027-12-31", "11:00"], ["2028-01-05", "11:00"]]),
    })) assert.equal(value, null, name);
  });

  await check("clocks changing: the rate follows Irish local time, and a time that doesn't exist gives nothing", () => {
    assert.equal(figure([["2027-03-28", "01:30"]]), null, "the clocks go from 1am to 2am");
    // Up to 145 minutes from 00:40 ends at 03:05 on an ordinary Sunday, and at 04:05, past the Special rate, when an hour is lost.
    assert.deepEqual(figure([["2027-04-04", "00:40"]])!.rates, [["special"]]);
    assert.deepEqual(figure([["2027-03-28", "00:40"]])!.rates, [["premium", "special"]]);
    assert.ok(figure([["2027-10-31", "03:00"]]));
  });

  await check("a return adds both journeys at their own rates", () => {
    const out = figure([["2027-01-01", "11:00"]], { rate: null })!;
    const both = figure([["2027-01-01", "11:00"], ["2027-01-13", "10:00"]])!;
    assert.deepEqual(both.rates, [["premium"], ["standard"]]);
    assert.equal(both.lowEuro, Math.floor((35080 + 27300) / 100));
    assert.ok(both.lowEuro > out.lowEuro);
  });

  await check("the exchange rate: dated, recent and believable, or none", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    assert.deepEqual(usableEurGbpRate({ date: "2026-12-30", gbpPerEur: 0.83448, checkedAt: "x" }, now), { date: "2026-12-30", gbpPerEur: 0.83448 });
    assert.ok(usableEurGbpRate({ date: "2026-12-23", gbpPerEur: 0.83 }, now));
    for (const bad of [null, "0.83", {}, { date: "2026-12-22", gbpPerEur: 0.83 }, { date: "2026-12-31", gbpPerEur: 0.83 }, { date: "yesterday", gbpPerEur: 0.83 }, { date: "2026-12-30", gbpPerEur: "0.83" }, { date: "2026-12-30", gbpPerEur: 1.2 }, { date: "2026-12-30", gbpPerEur: 0 }, { date: "2026-12-30", gbpPerEur: Number.NaN }]) assert.equal(usableEurGbpRate(bad, now), null, JSON.stringify(bad));
    const xml = (date: string, rate: string) => `<?xml version="1.0"?><gesmes:Envelope><Cube><Cube time='${date}'><Cube currency='USD' rate='1.1'/><Cube currency='GBP' rate='${rate}'/></Cube></Cube></gesmes:Envelope>`;
    assert.deepEqual(parseEcbDailyRates(xml("2026-12-30", "0.83448")), { date: "2026-12-30", gbpPerEur: 0.83448 });
    for (const bad of ["", "<html>Sorry</html>", xml("2026-12-30", "0.83448") + xml("2026-12-29", "0.8"), xml("2026-12-30", "")]) assert.equal(parseEcbDailyRates(bad), null);
  });

  await check("the hourly refresh: nothing while the switch is off, at most eight requests a day, and a failure keeps the last rate", async () => {
    const store = memoryKv();
    const asked: string[] = [];
    let answer: () => Response = () => new Response("", { status: 500 });
    const fetchImpl = (async (url: string) => { asked.push(url); return answer(); }) as unknown as typeof fetch;
    const good = (date: string, rate: number) => () => new Response(`<Cube time='${date}'><Cube currency='GBP' rate='${rate}'/></Cube>`);
    const now = (iso: string) => new Date(iso);
    assert.equal(await refreshEurGbpRate(store, now("2026-12-30T10:00:00Z"), fetchImpl), "off");
    await store.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...FARE_EXPLANATION_OFF, whatsapp: "on", dublin: "show" }));
    assert.equal(await refreshEurGbpRate(store, now("2026-12-30T10:00:00Z"), fetchImpl), "off", "the Northern Ireland illustration never asks for a rate");
    assert.deepEqual(asked, []);
    await store.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...FARE_EXPLANATION_OFF, irish: "omit" }));
    answer = good("2026-12-29", 0.83);
    assert.equal(await refreshEurGbpRate(store, now("2026-12-30T10:00:00Z"), fetchImpl), "stored");
    assert.deepEqual(asked, [ECB_DAILY_RATES_URL]);
    assert.deepEqual(await readEurGbpRate(store, now("2026-12-30T11:00:00Z")), { date: "2026-12-29", gbpPerEur: 0.83 });
    for (let hour = 0; hour < 24; hour += 1) await refreshEurGbpRate(store, new Date(Date.parse("2026-12-30T10:00:00Z") + hour * 3_600_000), fetchImpl);
    assert.ok(asked.length <= 8, `${asked.length} requests in a day`);
    for (const bad of [() => new Response("", { status: 503 }), () => { throw new Error("no answer"); }, () => new Response("<html>")]) {
      answer = bad;
      const later = new Date(Date.parse("2026-12-31T14:00:00Z") + asked.length * 4 * 3_600_000);
      assert.equal(await refreshEurGbpRate(store, later, fetchImpl), "failed");
      assert.equal((await readEurGbpRate(store, now("2026-12-31T15:00:00Z")))?.gbpPerEur, 0.83, "the last rate stays");
    }
    answer = good("2026-12-28", 0.9);
    await refreshEurGbpRate(store, now("2027-01-05T12:00:00Z"), fetchImpl);
    assert.equal(JSON.parse(store.data.get(EUR_GBP_RATE_KEY)!).date, "2026-12-29", "never an older day over a newer one");
    assert.equal(await readEurGbpRate(store, now("2027-01-07T12:00:00Z")), null, "too old to use");
  });

  await check("the owner's three choices: lower means below the lowest pound figure, and never without an exchange rate", () => {
    const one = figure([["2027-01-01", "11:00"]])!; // from £292
    const euroOnly = figure([["2027-01-01", "11:00"]], { rate: null })!;
    assert.equal(irishIllustrationAllowed("omit", one, 291.99), true);
    for (const total of [292, 300, 312, 400, Number.NaN]) assert.equal(irishIllustrationAllowed("omit", one, total), false, String(total));
    assert.equal(irishIllustrationAllowed("omit", euroOnly, 1), false);
    assert.equal(irishIllustrationAllowed("show", one, 400), true);
    assert.equal(irishIllustrationAllowed("show", euroOnly, 400), true);
    assert.equal(irishIllustrationAllowed("off", one, 1), false);
  });

  await check("the setting: off unless chosen, separate from every other one, and kept when an older page saves", async () => {
    assert.equal(FARE_EXPLANATION_OFF.irish, "off");
    for (const irish of [undefined, null, true, "on", "yes", "off"]) assert.equal(parseFareExplanationSettings({ whatsapp: "on", dublin: "show", irish }).irish, "off");
    const saved = { whatsapp: "on", email: "on", phone: "on", website: "on", whenAbove: "show", dublin: "show" };
    const store = memoryKv();
    await store.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...saved, updatedAt: null }));
    const before = await readFareExplanationSettings(store);
    assert.deepEqual(before, { ...saved, irish: "off", updatedAt: null }, "what he has today is read as it was, with this off");
    const turnedOn = await saveFareExplanationSettings(store, { ...saved, irish: "omit" });
    assert.equal(turnedOn.change, "Irish meter illustration: shown if our fare is lower");
    assert.equal((await saveFareExplanationSettings(store, { ...saved, email: "off" })).settings.irish, "omit", "a page without the choice leaves it alone");
    assert.equal((await saveFareExplanationSettings(store, { ...saved, email: "off", dublin: "off", irish: "omit" })).change, "Belfast and Dublin illustration: off");
    assert.equal((await readFareExplanationSettings(store)).irish, "omit");
    assert.equal(JSON.stringify([...store.data.values()]).includes("gbpPerEur"), false, "the exchange rate is never saved with the settings");
    const post = (settings: unknown) => handleOwnerFareExplanation(new Request("https://x.invalid/", { method: "POST", body: JSON.stringify({ settings }) }), { TRACKING_STORE: store });
    assert.equal((await post({ ...saved, irish: "sometimes" })).status, 400);
    assert.equal((await post({ ...saved, irish: "show" })).status, 200);
    await store.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
    const got = (await (await handleOwnerFareExplanation(new Request("https://x.invalid/"), { TRACKING_STORE: store })).json()) as { settings: Record<string, unknown>; eurGbp: unknown };
    assert.deepEqual(got.eurGbp, RATE);
    assert.equal("eurGbp" in got.settings, false);
  });

  // Real quotations through the real calculator, as the channels store them.
  const record = async (pickupAddress: string, dropoffAddress: string, date: string, time: string, back?: [string, string]): Promise<QuickQuoteRecord> => {
    const env = await channelEnv({ whatsapp: "on" }, { liveHolidays: true });
    const sent = await firstQuotation(env, alex.whatsappId, { pickupAddress, dropoffAddress, outboundDate: date, outboundTime: time, passengers: 2, suitcases: 2, returnJourney: Boolean(back), ...(back ? { returnDate: back[0], returnTime: back[1] } : {}) });
    const url = sent.map((m) => m.url).find(Boolean)!;
    return quoteRecordFor(env, url);
  };
  const year = Number(new Date(Date.now()).toISOString().slice(0, 4)) + (new Date(Date.now()).toISOString().slice(5) > "12-20" ? 1 : 0);
  // The next New Year's Eve, never past the end of the NTA calendar held here.
  const EVE = `${Math.min(year, 2027)}-12-31`;
  const ORDINARY = `${Math.min(year, 2027)}-12-15`;
  const BASE = { basis: "instant" as const, whenAbove: "show" as const };

  await check("both directions, city and airport; nowhere else; and neither illustration changes the other", async () => {
    for (const [from, to] of [[CITY_HALL, DUB], [DUB, CITY_HALL], [CITY_HALL, DUBLIN_CITY], [DUBLIN_CITY, CITY_HALL], [BFS, DUB]] as const) {
      const r = await record(from, to, EVE, "11:00");
      const card = (dublin: FareExplanationSettings["dublin"], irish?: FareExplanationSettings["irish"]) => buildFareComparisonCard(explainQuickQuote(r, "festive_quotation", { ...BASE, dublin, irish, eurGbp: RATE })!);
      const name = `${from} to ${to}`;
      const ni = card("show");
      assert.match(ni!.label, /^Illustrative NI/, name);
      assert.deepEqual(card("show", "off"), ni, `${name}: off is exactly today's card`);
      const both = card("show", "show")!;
      const { also, ...first } = both;
      assert.deepEqual(first, ni, `${name}: the Northern Ireland figure is untouched`);
      assert.match(also!.label, /^Illustrative Irish metered fare$/);
      assert.deepEqual(card("off", "show"), also, `${name}: the Irish one stands alone`);
      assert.equal(card("off", "off"), null);
      assert.match(also!.range, /^€\d+–€\d+$/);
      assert.match(also!.notes.join(" "), /Irish rates, whole route: illustration, not a cross-border fare\. Excludes booking and passenger fees, tolls and airport charges\.$/);
      assert.doesNotMatch(JSON.stringify(both), /cheaper|sav(?:e|ing)|competitor/i);
      const dear = { ...r, quotedAmount: 900, quotedAmountLabel: "£900" };
      const cheap = { ...r, quotedAmount: 100, quotedAmountLabel: "£100" };
      const lower = (q: QuickQuoteRecord, eurGbp: EurGbpRate | null = RATE) => explainQuickQuote(q, "price_objection", { ...BASE, dublin: "off", irish: "omit", eurGbp })!.irish;
      assert.equal(lower(dear), null);
      assert.ok(lower(cheap));
      assert.equal(lower(cheap, null), null, "no exchange rate, no claim that ours is lower");
      assert.equal(lower(cheap, { ...RATE, date: "2026-01-02" }), null, "an old rate is no rate");
    }
    for (const [from, to] of [[alex.address, BFS], [taylor.address, DUB], [alex.address, DUB]] as const) {
      const r = await record(from, to, EVE, "11:00");
      assert.equal(explainQuickQuote(r, "festive_quotation", { ...BASE, dublin: "show", irish: "show", eurGbp: RATE })?.irish ?? null, null, `${from} to ${to}`);
    }
    const r = await record(CITY_HALL, DUB, EVE, "11:00");
    const with_ = (more: Partial<QuickQuoteRecord>) => explainQuickQuote({ ...r, ...more }, "festive_quotation", { ...BASE, dublin: "show", irish: "show", eurGbp: RATE })?.irish ?? null;
    assert.ok(with_({}));
    assert.equal(with_({ journey: { ...r.journey, vehicleType: "Business Class" } }), null, "Business Class");
    assert.equal(with_({ pricingSource: "owner-manual" as never }), null, "a price the owner typed has no measured route");
    assert.equal(with_({ fareParts: { ...r.fareParts!, routeDurationMinutes: undefined } }), null, "no driving time");
    assert.equal(with_({ journey: { ...r.journey, outboundDate: "2028-01-04" } }), null, "past the calendar");
  });

  await check("a return names each journey's rate, and says both journeys", async () => {
    const r = await record(CITY_HALL, DUB, ORDINARY, "10:00", [EVE, "21:00"]);
    const card = buildFareComparisonCard(explainQuickQuote(r, "festive_quotation", { ...BASE, dublin: "off", irish: "show", eurGbp: RATE })!)!;
    assert.equal(card.label, "Illustrative Irish metered fare, both journeys");
    assert.equal(card.basis, "Standard rate out, Special rate back · 0–30 min waiting each way");
  });

  await check("what each channel says", async () => {
    const r = await record(CITY_HALL, DUB, EVE, "11:00");
    const say = (dublin: "off" | "show", irish: "off" | "show", eurGbp: EurGbpRate | null = RATE) => explainQuickQuote(r, "price_objection", { ...BASE, dublin, irish, eurGbp })!;
    const both = buildPriceObjectionText(say("show", "show"));
    const ni = buildPriceObjectionText(say("show", "off"));
    assert.ok(both.length <= FARE_EXPLANATION_WHATSAPP_MAX, `${both.length} characters`);
    assert.match(both, /\n\nIllustrative Irish metered fare: €\d+–€\d+\nStandard rate/);
    const [niStart, niEnd] = ni.split(" NI tariff illustration only".trim());
    assert.ok(both.startsWith(niStart!), "the Northern Ireland figure and all before it are as they are now");
    assert.ok(both.endsWith(niEnd!.replace(/^[^\n]*/, "")), "and all after the limits");
    assert.match(both, /not a cross-border fare\. Excludes tolls and airport charges, and Irish booking and passenger fees\.\n/);
    assert.match(buildPriceObjectionText(say("off", "show", null)), /\*€\d+–€\d+\*\n/, "needs no exchange rate");
    assert.equal(buildPriceObjectionText(say("off", "show", null)), buildPriceObjectionText(say("off", "show")));

    const spoken = buildFestiveQuotationSpoken(say("off", "show"));
    assert.match(spoken, /^As an example only, Republic of Ireland meter rates over the whole route would be around \d+ to \d+ euro, at the standard rate, with up to 30 minutes' waiting, before booking and passenger fees, tolls and airport charges\. That isn't an actual cross-border fare\. Once your booking is confirmed/);
    assert.doesNotMatch(spoken, /[€£–]|\bNI\b/);
    assert.equal(buildPriceObjectionSpoken(say("show", "off")), buildPriceObjectionSpoken({ ...say("show", "show"), irish: null }));

    const box = buildFareExplanationEmailBox(say("show", "show"));
    const mail = renderBrandedEmail({ subject: "Test", headline: "Test", paragraphs: ["Test"], fareComparison: box });
    for (const one of [box.comparison!, box.comparison!.also!]) for (const part of [one.label, one.range, one.basis, ...one.notes]) {
      assert.ok(mail.text.includes(part), part);
      assert.ok(mail.html.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").includes(part), part);
    }
    assert.ok(mail.html.replace(/<[^>]+>/g, "").includes(`NI meter: ${box.comparison!.basis}`));
    assert.ok(mail.html.includes(box.comparison!.also!.range));
    assert.equal((mail.html.match(/Book now/g) ?? []).length, 0, "no button of its own");

    // The picture: the Irish figure alone, whole; with both, the picture he has today and the caption gives both.
    const facts = buildQuoteCardFacts({ ...r.journey, returnJourney: false } as never, r.quotedAmountLabel, new Date(Date.now()));
    const alone = buildFareComparisonCard(say("off", "show"))!;
    const drawn = layoutQuoteCard({ ...facts, comparison: alone });
    assert.equal(drawn.tiles?.length, 2, "drawn, not left to the caption");
    const words = drawn.texts.map((t) => t.text).join("\n");
    for (const part of [alone.label, alone.range, "not a cross-border fare", "Excludes booking and passenger fees, tolls and airport charges"]) assert.ok(words.includes(part), part);
    assert.deepEqual(layoutQuoteCard({ ...facts, comparison: buildFareComparisonCard(say("show", "show")) }), layoutQuoteCard({ ...facts, comparison: buildFareComparisonCard(say("show", "off")) }));
    assert.equal(fareComparisonLines(alone, (t) => t).length, 4);
  });

  await check("WhatsApp's real first quotation: one message with both figures, or one quotation as today", async () => {
    const whatsapp = await channelEnv({ whatsapp: "on", dublin: "show", irish: "show" } as never, { liveHolidays: true });
    await whatsapp.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
    const draft = { pickupAddress: CITY_HALL, dropoffAddress: DUB, outboundDate: EVE, outboundTime: "11:00", passengers: 2, suitcases: 2 };
    const sent = await firstQuotation(whatsapp, alex.whatsappId, draft);
    assert.equal(sent.length, 1, `one message, not ${sent.length}`);
    assert.match(sent[0]!.body, /Illustrative NI metered fare:/);
    assert.match(sent[0]!.body, /Illustrative Irish metered fare: €/);
    assert.ok(sent[0]!.body.length <= 1024, `${sent[0]!.body.length}`);
    // A return is longer. Where both can't fit, it is word for word the message he has today, still only one.
    const back = { ...draft, returnJourney: true, returnDate: ORDINARY.slice(0, 5) + "12-31", returnTime: "20:30" };
    const alike = async (irish: "off" | "show") => {
      const one = await channelEnv({ whatsapp: "on", dublin: "show", irish } as never, { liveHolidays: true });
      await one.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
      return (await firstQuotation(one, alex.whatsappId, back)).map((m) => m.body);
    };
    const [today, withIrish] = [await alike("off"), await alike("show")];
    assert.equal(withIrish.length, today.length, "never one message more");
    if (!/Irish/.test(withIrish[0]!)) assert.deepEqual(withIrish, today);
    // A shorter return has room for both in fewer words, with every amount, rate and limit.
    const brief = await channelEnv({ whatsapp: "on", dublin: "show", irish: "show" } as never, { liveHolidays: true });
    await brief.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
    const short = await firstQuotation(brief, alex.whatsappId, { ...back, dropoffAddress: DUBLIN_CITY });
    assert.equal(short.length, 1);
    assert.match(short[0]!.body, /\n\nIllustrative metered fares, both journeys, 0–30 min waiting each way:\n\*NI £\d+–£\d+\* · [^\n]+\nIrish €\d+–€\d+ · [^\n]+\nWhole route, not a cross-border fare\. Excludes tolls and airport charges, and Irish booking and passenger fees\.\n\nFrom: /);
    assert.ok(short[0]!.body.length <= 1024 && short[0]!.body.includes(DUBLIN_CITY) && !short[0]!.body.includes("shortened"));
    // An ordinary date: nothing with the quotation, and both figures if the customer says it is dear.
    const plain = await channelEnv({ whatsapp: "on", dublin: "show", irish: "show" } as never, { liveHolidays: true });
    await plain.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
    assert.doesNotMatch(JSON.stringify(await firstQuotation(plain, alex.whatsappId, { ...draft, outboundDate: ORDINARY })), /metered/);
    const objection = await customerSays(plain, alex.whatsappId, "That's too expensive");
    assert.equal(objection.length, 1);
    assert.match(objection[0]!.body, /€\d+–€\d+/);
    const off = await channelEnv({ dublin: "show", irish: "show" } as never, { liveHolidays: true });
    await off.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(RATE));
    assert.doesNotMatch(JSON.stringify(await firstQuotation(off, alex.whatsappId, draft)), /metered|€/, "a channel that is off stays off");
    assert.ok(outbox.length);
  });

  await check("the website: only its own switch, the same total, and nothing accepted that isn't labelled", async () => {
    const site = async (settings: Partial<FareExplanationSettings>, rate: EurGbpRate | null = RATE) => {
      const base = await channelEnv({}, { driveCharge: true, liveHolidays: true });
      await base.TRACKING_STORE.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...FARE_EXPLANATION_OFF, ...settings }));
      if (rate) await base.TRACKING_STORE.put(EUR_GBP_RATE_KEY, JSON.stringify(rate));
      const body = { pickupAddress: "Belfast City Hall, Donegall Square N, Belfast, UK", dropoffAddress: DUB, outboundDate: EVE, outboundTime: "11:00", returnJourney: false, passengers: 2, suitcases: 2, vehicleType: "Saloon", vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", includeFareComparison: true };
      const response = await handleQuoteCalculateRequest(new Request("https://internal.invalid/quote/calculate", { method: "POST", body: JSON.stringify(body) }), null, { ...base, QUOTE_RECEIPT_SECRET: "test-only-quote-receipt-secret" } as never);
      const reply = (await response.json()) as { amount: number; fareComparison?: WebsiteFareComparison };
      assert.equal(response.status, 200, JSON.stringify(reply));
      return { amount: reply.amount, comparison: reply.fareComparison };
    };
    assert.equal((await site({ irish: "show", dublin: "show" })).comparison, undefined, "the website switch is off");
    const today = await site({ website: "on", dublin: "show" });
    const both = await site({ website: "on", dublin: "show", irish: "show" });
    assert.equal(both.amount, today.amount, "no price changes");
    const { also, validUntil: _a, ...first } = both.comparison!;
    const { validUntil: _b, ...was } = today.comparison!;
    assert.deepEqual(first, was);
    assert.match(also!.label, /Irish/);
    const alone = (await site({ website: "on", dublin: "off", irish: "show" })).comparison!;
    assert.match(alone.label, /Irish/);
    assert.equal(alone.also, undefined);
    assert.equal((await site({ website: "on", dublin: "off", irish: "omit" }, null)).comparison, undefined);
    assert.match((await site({ website: "on", dublin: "off", irish: "show" }, null)).comparison!.range, /^€/, "needs no exchange rate");

    for (const good of [both.comparison!, alone, today.comparison!]) assert.deepEqual(parseWebsiteFareComparison(JSON.parse(JSON.stringify(good))), good);
    const bad: unknown[] = [
      { ...alone, notes: ["Excludes tolls."] }, { ...alone, range: "£350–£374" },
      { ...today.comparison!, range: "€300" }, { ...both.comparison!, also: today.comparison! }, { ...both.comparison!, also: null }, { ...alone, also },
      { ...both.comparison!, also: { ...also!, notes: ["Excludes tolls."] } },
    ];
    for (const one of bad) assert.equal(parseWebsiteFareComparison(one), null, JSON.stringify(one).slice(0, 160));
    const r = await record(CITY_HALL, DUB, EVE, "11:00");
    assert.ok(parseWebsiteFareComparison(buildWebsiteFareComparison(explainQuickQuote(r, "festive_quotation", { ...BASE, dublin: "show", irish: "show", eurGbp: RATE })!, { totalGbp: r.quotedAmount, validUntil: r.expiresAt! })));
  });

  realLog(`Irish meter comparison: ${groups} groups passed.`);
}
main().catch((error) => { console.error(error); process.exit(1); });
