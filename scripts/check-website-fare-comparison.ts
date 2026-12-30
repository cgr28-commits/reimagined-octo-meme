/**
 * The meter comparison on the website's quote screen (issue #1405).
 *
 *   npm run test:safe -- scripts/check-website-fare-comparison.ts
 *
 * Runs the Worker's own website quote route and the owner's settings route with public landmarks and
 * fictional addresses. Storage is in memory and the map is a stand-in: nothing is sent, charged or
 * looked up outside, and no live setting is read or changed. The page itself is checked in a browser
 * by scripts/check-website-fare-comparison-browser.mjs.
 */
import assert from "node:assert/strict";
import { FARE_EXPLANATION_OFF, FARE_EXPLANATION_SETTINGS_KEY, fareExplanationInUse, parseFareExplanationSettings, type FareExplanationSettings } from "../shared/fare-explanation-settings";
import { parseWebsiteFareComparison, websiteFareComparisonFor, type WebsiteFareComparison } from "../shared/website-fare-comparison";
import { handleOwnerFareExplanation, readFareExplanationSettings, saveFareExplanationSettings } from "../workers/addresses/src/fare-explanation";
import { handleQuoteCalculateRequest, withQuoteInternals } from "../workers/addresses/src/quote-handlers";
import { verifyQuoteReceipt } from "../workers/addresses/src/quote-receipt";
import { alex, BFS, casey, channelEnv, CITY_HALL, DUB, DUBLIN_CITY, installOutsideStandIns, memoryKv, nextFestive, outbox, taylor } from "./lib/fare-explanation-harness";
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

const SECRET = "test-only-quote-receipt-secret";
const NEW_YEARS_DAY = nextFestive("01-01");
const WEEKDAY = standardFareTestDate(20, "09:30");
/** As Google's place list writes it for the quote form: the city is named, with no postcode. */
const PICKED_HALL = "Belfast City Hall, Donegall Square N, Belfast, UK";
type Env = Awaited<ReturnType<typeof quoteEnv>>;
type Reply = Record<string, unknown> & { ok?: boolean; amount: number; fareComparison?: WebsiteFareComparison; quoteReceipt?: string };

async function quoteEnv(settings: Partial<FareExplanationSettings>, options: Parameters<typeof channelEnv>[1] = {}) {
  const env = await channelEnv({}, { driveCharge: true, liveHolidays: true, ...options });
  if (Object.keys(settings).length) await env.TRACKING_STORE.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ ...FARE_EXPLANATION_OFF, ...settings }));
  return { ...env, QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: "test-owner-key" };
}
const journey = (pickupAddress: string, dropoffAddress: string, date = NEW_YEARS_DAY, time = "11:00", more: Record<string, unknown> = {}) => ({
  pickupAddress, dropoffAddress, outboundDate: date, outboundTime: time, returnJourney: false, passengers: 2, suitcases: 2,
  vehicleType: "Saloon", vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", includeFareComparison: true, ...more,
});
const back = (date: string, time: string) => ({ returnJourney: true, returnDate: date, returnTime: time });
async function quote(env: Env, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Reply> {
  const response = await handleQuoteCalculateRequest(
    new Request("https://internal.invalid/quote/calculate", { method: "POST", headers, body: JSON.stringify(body) }), null, env as never);
  return (await response.json()) as Reply;
}
/** A reply without what differs from one request to the next. */
const steady = (reply: Reply) => {
  const { fareComparison: _c, quoteReceipt: _r, diagnostics: _d, ...rest } = reply;
  return JSON.stringify(rest);
};
const bounds = (range: string) => range.match(/\d+/g)!.map(Number);

async function main() {
  await check("off by default, and off means the quote reply is exactly today's", async () => {
    assert.equal(FARE_EXPLANATION_OFF.website, "off");
    for (const website of [undefined, null, true, "owner", "yes"]) assert.equal(parseFareExplanationSettings({ whatsapp: "on", website }).website, "off");
    // The other three channels on, as he has them, never turn it on; and it turns none of them on.
    for (const settings of [{}, { whatsapp: "on", email: "on", phone: "on", dublin: "show", whenAbove: "show" }] as Partial<FareExplanationSettings>[]) {
      const env = await quoteEnv(settings);
      const reply = await quote(env, journey(PICKED_HALL, DUB));
      assert.equal(reply.ok, true);
      assert.equal("fareComparison" in reply, false);
    }
    assert.equal(fareExplanationInUse({ ...FARE_EXPLANATION_OFF, website: "on" }), false, "nothing more is stored with quotations");
    const broken = await quoteEnv({ website: "on" });
    const get = broken.TRACKING_STORE.get.bind(broken.TRACKING_STORE);
    broken.TRACKING_STORE.get = (async (key: string, type: never) => { if (key === FARE_EXPLANATION_SETTINGS_KEY) throw new Error("storage down"); return get(key, type); }) as never;
    const unread = await quote(broken, journey(PICKED_HALL, DUB));
    assert.equal(unread.ok, true);
    assert.equal("fareComparison" in unread, false, "settings that cannot be read are off");
  });

  await check("the owner's New Year's Day test, both ways, city and airport: figure, rate and the example wording", async () => {
    const env = await quoteEnv({ website: "on", dublin: "show" });
    for (const [from, to] of [[PICKED_HALL, DUB], [DUB, PICKED_HALL], [PICKED_HALL, DUBLIN_CITY], [DUBLIN_CITY, CITY_HALL], ["Belfast City Hall", "Dublin Airport"], [BFS, DUB], [DUB, "George Best Belfast City Airport"]] as const) {
      const reply = await quote(env, journey(from, to));
      const c = reply.fareComparison;
      assert.ok(c, `${from} to ${to}: ${JSON.stringify(reply).slice(0, 200)}`);
      assert.equal(c.label, "Illustrative NI metered fare");
      assert.match(c.range, /^£\d+–£\d+$/);
      const [low, high] = bounds(c.range);
      assert.ok(low! < high! && low! > 200, c.range);
      assert.equal(c.basis, "New Year’s Day tariff · 0–30 min waiting");
      assert.deepEqual(c.notes, ["NI tariff illustration only, not a cross-border fare.", "Excludes tolls and airport charges."]);
      assert.deepEqual(c.points, ["Guaranteed collection once confirmed", "No extra charge for traffic"]);
      assert.doesNotMatch(JSON.stringify(c), /cheaper|save|saving|lower than/i);
      assert.deepEqual(parseWebsiteFareComparison(JSON.parse(JSON.stringify(c))), c, "the page reads back exactly what was sent");
      const signed = await verifyQuoteReceipt(reply.quoteReceipt!, SECRET, Date.now());
      assert.ok(signed, "beside a fare the server signed");
      assert.ok(Date.parse(c.validUntil) > Date.now() && Date.parse(c.validUntil) <= Date.now() + 3 * 3600_000 + 5_000);
    }
  });

  await check("only the four dates, at the rate for that hour; a return counts when either journey is on one", async () => {
    const env = await quoteEnv({ website: "on", dublin: "show", whenAbove: "show" });
    const local = [alex.address, BFS] as const;
    for (const [day, time, name] of [["12-24", "14:00", "Christmas Eve"], ["12-25", "09:00", "Christmas Day"], ["12-31", "20:00", "New Year’s Eve"], ["01-01", "05:00", "New Year’s Day"]] as const) {
      const c = (await quote(env, journey(...local, nextFestive(day), time))).fareComparison;
      assert.ok(c, `${day} ${time}`);
      assert.equal(c.label, "Estimated NI metered fare");
      assert.deepEqual(c.notes, ["Excludes tolls and airport charges."]);
      assert.equal(c.basis, `${name} tariff · 0–30 min waiting`);
    }
    // Christmas Eve and New Year's Eve before the holiday rate starts are not given its name.
    for (const day of ["12-24", "12-31"] as const) {
      const c = (await quote(env, journey(...local, nextFestive(day), "09:00"))).fareComparison;
      assert.match(c!.basis, /^(?:Weekday daytime|Weekend and bank holiday) tariff · 0–30 min waiting$/);
    }
    const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    for (const date of [WEEKDAY, shift(nextFestive("12-25"), 1), shift(NEW_YEARS_DAY, 1), shift(nextFestive("12-24"), -1)]) {
      assert.equal("fareComparison" in (await quote(env, journey(PICKED_HALL, DUB, date))), false, date);
    }
    const homeAfter = (await quote(env, journey(PICKED_HALL, DUB, nextFestive("12-31"), "11:00", back(shift(nextFestive("12-31"), 4), "21:30")))).fareComparison;
    assert.equal(homeAfter?.label, "Illustrative NI metered fare, both journeys");
    assert.match(homeAfter!.basis, /^Rate \d out and Rate \d back · 0–30 min waiting each way$/);
    const outBefore = await quote(env, journey(PICKED_HALL, DUB, shift(nextFestive("12-24"), -1), "11:00", back(nextFestive("12-24"), "15:00")));
    assert.ok(outBefore.fareComparison, "the return is on Christmas Eve");
  });

  await check("no figure for other cross-border journeys, Business Class, or an end that cannot be verified", async () => {
    const env = await quoteEnv({ website: "on", dublin: "show", whenAbove: "show" });
    for (const [from, to] of [[alex.address, DUB], [taylor.address, DUB], [casey.address, DUBLIN_CITY]] as const) {
      assert.equal("fareComparison" in (await quote(env, journey(from, to))), false, from);
    }
    const business = await quote(env, journey(PICKED_HALL, DUB, NEW_YEARS_DAY, "11:00", { vehicleType: "Executive", vehicleChoice: "Executive" }));
    assert.equal("fareComparison" in business, false);
    // A bare name with a place id: the id is the caller's word, so the name must say the city itself.
    const byId = await quote(env, journey("Grand Opera House", DUB, NEW_YEARS_DAY, "11:00", { pickupPlaceId: "test-place-belfast-centre" }));
    assert.equal(byId.ok, true);
    assert.equal("fareComparison" in byId, false);
  });

  await check("his two choices are followed: Dublin Off, If lower and Always; Northern Ireland when his fare is higher", async () => {
    const dear = { holidayRate: 1, liveHolidays: false }; // a made-up holiday rate that puts the fixed fare above the meter
    const shown = async (settings: Partial<FareExplanationSettings>, ends: readonly [string, string], options = {}) =>
      "fareComparison" in (await quote(await quoteEnv({ website: "on", ...settings }, options), journey(...ends)));
    const dublin = [PICKED_HALL, DUB] as const;
    assert.equal(await shown({ dublin: "off" }, dublin), false);
    assert.equal(await shown({ dublin: "omit" }, dublin), true, "his fare is lower");
    assert.equal(await shown({ dublin: "omit" }, dublin, dear), false, "his fare is higher");
    assert.equal(await shown({ dublin: "show" }, dublin, dear), true);
    const north = [alex.address, BFS] as const;
    assert.equal(await shown({ whenAbove: "omit" }, north, dear), false);
    assert.equal(await shown({ whenAbove: "show" }, north, dear), true);
    assert.equal(await shown({ whenAbove: "omit", dublin: "show" }, north, dear), false, "the Dublin choice changes nothing in Northern Ireland");
  });

  await check("every price is the same with it on; what a browser sends is never used; owner tools and in-house callers get none", async () => {
    const off = await quoteEnv({});
    const on = await quoteEnv({ website: "on", dublin: "show", whenAbove: "show" });
    for (const body of [
      journey(PICKED_HALL, DUB), journey(DUB, PICKED_HALL), journey(alex.address, BFS), journey(PICKED_HALL, DUB, NEW_YEARS_DAY, "11:00", { vehicleType: "Estate", vehicleChoice: "Estate" }),
      journey(PICKED_HALL, DUB, nextFestive("12-31"), "11:00", back(NEW_YEARS_DAY > nextFestive("12-31") ? NEW_YEARS_DAY : nextFestive("12-31"), "22:00")),
    ]) assert.equal(steady(await quote(on, body)), steady(await quote(off, body)));
    const honest = (await quote(on, journey(PICKED_HALL, DUB))).fareComparison!;
    const tampered = (await quote(on, journey(PICKED_HALL, DUB, NEW_YEARS_DAY, "11:00", {
      routeMetrics: { distanceKm: 220, durationMinutes: 400 }, amount: 1, totalPence: 1, fareComparison: { range: "£9,999" }, pickupLat: 54, pickupLng: -7,
    }))).fareComparison!;
    assert.deepEqual({ ...tampered, validUntil: "" }, { ...honest, validUntil: "" });
    // An older page does not ask, and gets the reply it always got.
    assert.equal("fareComparison" in (await quote(on, journey(PICKED_HALL, DUB, NEW_YEARS_DAY, "11:00", { includeFareComparison: undefined }))), false);
    assert.equal("fareComparison" in (await quote(on, journey(PICKED_HALL, DUB), { "X-Driver-Key": "test-owner-key", "X-Owner-Key": "test-owner-key" })), false);
    assert.equal("fareComparison" in (await quote(withQuoteInternals(on, {}) as Env, journey(PICKED_HALL, DUB))), false);
    // No signed fare, no comparison: the route would then be the browser's.
    assert.equal("fareComparison" in (await quote({ ...on, QUOTE_RECEIPT_SECRET: "" }, journey(PICKED_HALL, DUB))), false);
  });

  await check("the page shows it only beside the exact total it was worked out for, while the fare stands", async () => {
    const env = await quoteEnv({ website: "on", dublin: "show" });
    const reply = await quote(env, journey(PICKED_HALL, DUB));
    const c = reply.fareComparison!;
    const total = c.totalPence / 100;
    const now = Date.now();
    assert.equal(total, Math.round(reply.amount), "the amount payable, in whole pounds as the page rounds it");
    assert.equal(websiteFareComparisonFor(c, { totalGbp: total, now }), c);
    for (const totalGbp of [total + 0.01, total - 1, total * 0.95, total + 20, 0, null, undefined, Number.NaN]) assert.equal(websiteFareComparisonFor(c, { totalGbp, now }), null, String(totalGbp));
    assert.equal(websiteFareComparisonFor(c, { totalGbp: total, now: Date.parse(c.validUntil) }), null, "expired");
    assert.equal(websiteFareComparisonFor(null, { totalGbp: total, now }), null);
    for (const bad of [null, "x", {}, { ...c, range: "£390 to £407" }, { ...c, range: "<b>£1</b>" }, { ...c, label: "You save" }, { ...c, totalPence: 1.5 }, { ...c, totalPence: 0 }, { ...c, validUntil: "soon" }, { ...c, basis: "" }, { ...c, points: 4 }, { ...c, points: [] }, { ...c, notes: ["Excludes tolls and airport charges."] }, { ...c, basis: "x".repeat(401) }]) {
      assert.equal(parseWebsiteFareComparison(bad), null, JSON.stringify(bad)?.slice(0, 80));
    }
  });

  await check("saving: an older dashboard page never resets the website switch, and an unreadable store is never written over", async () => {
    const store = memoryKv();
    const sent = outbox.length;
    const post = (settings: unknown, kv: KVNamespace = store) => handleOwnerFareExplanation(new Request("https://internal.invalid/x", { method: "POST", body: JSON.stringify({ settings }) }), { TRACKING_STORE: kv });
    const five = { whatsapp: "on", email: "on", phone: "on", whenAbove: "omit", dublin: "show" };
    await saveFareExplanationSettings(store, five);
    assert.equal((await readFareExplanationSettings(store)).website, "off", "not chosen yet");
    assert.equal(((await (await post({ ...five, website: "on" })).json()) as { change: string }).change, "Website quote screen: Off → On");
    const old = (await (await post({ ...five, email: "off" })).json()) as { settings: FareExplanationSettings; change: string };
    assert.equal(old.settings.website, "on");
    assert.equal(old.change, "Quote saved email: On → Off");
    for (const website of ["owner", "yes", null, true]) assert.equal((await post({ ...five, website })).status, 400);
    const before = store.data.get(FARE_EXPLANATION_SETTINGS_KEY);
    const unreadable = { ...store, get: async () => { throw new Error("storage down"); } } as unknown as KVNamespace;
    assert.equal((await post(five, unreadable)).status, 503);
    assert.equal(store.data.get(FARE_EXPLANATION_SETTINGS_KEY), before, "left as it was");
    assert.equal(outbox.length, sent, "saving sends nothing");
  });

  realLog(`\nWebsite fare comparison: all ${groups} groups passed.`);
}
main().catch((error) => { console.error(error); process.exit(1); });
