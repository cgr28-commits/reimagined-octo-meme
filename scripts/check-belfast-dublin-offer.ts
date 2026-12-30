/**
 * The owner's Belfast ⇄ Dublin offer switch and percentage (issue #1419), over both offers, with fictional customers.
 *
 *   npm run test:safe -- scripts/check-belfast-dublin-offer.ts
 *
 * Real: the calculator, the website's quote, saved-quote and payment routes, the WhatsApp assistant's webhook and
 * three-minute timer, and the shared offers table (the exact migration, in SQLite). Stand-ins: storage, the clock,
 * WhatsApp, email, maps and the card service. Nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BELFAST_DUBLIN_OFFER_OFF, BELFAST_DUBLIN_OFFER_SETTINGS_KEY, parseBelfastDublinOfferSettings, type BelfastDublinOfferChoices } from "../shared/belfast-dublin-offer";
import { buildPriceOfferText, PRICE_OFFER_ACKNOWLEDGEMENT } from "../shared/price-offer";
import { PRICE_OFFER_SETTINGS_KEY } from "../shared/price-offer-settings";
import { DEFAULT_PROMO_SETTINGS } from "../shared/promo-code";
import {
  isBelfastDublinOfferRoute, parseWebsiteQuoteOffer, promotionalOfferAmounts, promotionalOfferFor, promotionalOfferUntilLabel, verifiedBelfastDublinOfferRoute,
  type PromotionalOfferFacts, type WebsiteQuoteOffer,
} from "../shared/promotional-offer";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import { handleOwnerBelfastDublinOffer, readBelfastDublinOfferSettings, saveBelfastDublinOfferSettings } from "../workers/addresses/src/belfast-dublin-offer";
import worker from "../workers/addresses/src/index";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { savePromoSettings } from "../workers/addresses/src/promo-store";
import { savePromotionalOfferSettings } from "../workers/addresses/src/promotional-offer-store";
import { WhatsAppReplyRunner } from "../workers/addresses/src/whatsapp-reply-runner";
import { isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";
import {
  alex, BFS, casey, channelEnv, CITY_HALL, conversationOf, customerSays, DUB, DUBLIN_CITY, firstQuotation, installOutsideStandIns, morgan, outbox, quoteRecordFor, robin, taylor, type ChannelEnv,
} from "./lib/fare-explanation-harness";
import { d1 } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

const RealDate = Date, MINUTE = 60_000;
let offset = 0;
const clock = () => RealDate.now() + offset;
class TestDate extends RealDate {
  constructor(...args: unknown[]) { super(...((args.length ? args : [clock()]) as [string])); }
  static now() { return clock(); }
}
globalThis.Date = TestDate as DateConstructor;
installOutsideStandIns();
const outside = globalThis.fetch;
const pages: { id: string; amount: number; reference: string }[] = [];
const emails: { subject: string; text: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body)) as { subject: string; text?: string };
    emails.push({ subject: body.subject, text: body.text ?? "" });
    return Response.json({ id: `email-${emails.length}` });
  }
  if (url.hostname !== "api.sumup.com") return outside(input as string, init);
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { checkout_reference: string; amount: number };
    pages.push({ id: `page-${pages.length + 1}`, amount: body.amount, reference: body.checkout_reference });
    const page = pages.at(-1)!;
    return Response.json({ id: page.id, checkout_reference: page.reference, amount: page.amount, status: "PENDING", hosted_checkout_url: `https://checkout.sumup.com/${page.id}` }, { status: 201 });
  }
  const page = pages.find((p) => url.pathname.endsWith(p.id));
  return page ? Response.json({ id: page.id, checkout_reference: page.reference, amount: page.amount, status: "PENDING" }) : Response.json({}, { status: 404 });
}) as typeof fetch;
const log = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) log(...args); };
console.warn = console.error = () => {};
let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  offset += 3_600_000; // the Worker's own hourly limits never decide a test
  await run();
  groups += 1;
  log(`OK  ${name}`);
}

/** The customer's Durable Object as Cloudflare runs it: one a name, with its alarm. */
function runners(env: () => object) {
  const all = new Map<string, { object: WhatsAppReplyRunner; alarm: number | null }>();
  const get = (name: string) => {
    const found = all.get(name);
    if (found) return found;
    const data = new Map<string, unknown>(), made = { alarm: null as number | null } as { object: WhatsAppReplyRunner; alarm: number | null };
    made.object = new WhatsAppReplyRunner({ storage: {
      async get(key: string) { return structuredClone(data.get(key)); },
      async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
      async delete(key: string) { return data.delete(key); },
      async list({ prefix, end, limit }: { prefix: string; end?: string; limit?: number }) {
        const keys = [...data.keys()].filter((k) => k.startsWith(prefix) && (end === undefined || k < end)).sort();
        return new Map(keys.slice(0, limit ?? keys.length).map((k) => [k, data.get(k)]));
      },
      async getAlarm() { return made.alarm; },
      async setAlarm(at: number) { made.alarm = Number(at); },
    } } as never, env() as never);
    all.set(name, made);
    return made;
  };
  return {
    namespace: { idFromName: (name: string) => name, get: (name: string) => ({ fetch: (url: string, init?: RequestInit) => get(name).object.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace,
    async runDue() {
      for (let again = true; again; ) {
        again = false;
        for (const it of all.values()) if (it.alarm != null && it.alarm <= clock()) { it.alarm = null; await it.object.alarm(); again = true; }
      }
    },
  };
}
type Env = ChannelEnv & { DRIVER_DB: ReturnType<typeof d1>; sqlite: DatabaseSync; timers: ReturnType<typeof runners> };
/** `route`: what the owner saved for Belfast ⇄ Dublin. Undefined: never saved. */
async function envWith(route: BelfastDublinOfferChoices | undefined, channels: { website?: "off" | "on"; whatsapp?: "off" | "on" } = {}, explain: Parameters<typeof channelEnv>[0] = {}): Promise<Env> {
  offset += 61_000;
  const env = (await channelEnv(explain, { driveCharge: true, liveHolidays: true })) as Env;
  const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
  pricing.terminalAccess = { ...pricing.terminalAccess, alwaysIncluded: true };
  await saveOwnerPricingSettings(env.TRACKING_STORE, pricing);
  env.sqlite = new DatabaseSync(":memory:");
  for (const file of ["0005_promo_codes", "0010_promotional_offers"]) env.sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}.sql`, "utf8"));
  env.DRIVER_DB = d1(env.sqlite);
  await savePromoSettings(env.DRIVER_DB, { ...DEFAULT_PROMO_SETTINGS, blackoutDates: [{ from: `${YEAR}-12-14`, to: `${YEAR + 1}-01-05`, label: "Christmas" }], journeyBefore: null }, new Date());
  await savePromotionalOfferSettings(env.DRIVER_DB, { website: channels.website ?? "on", minutes: 30, minimumVehicleFareGbp: 0 }, new Date());
  await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify({ whatsapp: channels.whatsapp ?? "on", quickReminder: "off" }));
  if (route) await saveBelfastDublinOfferSettings(env.TRACKING_STORE, route);
  env.timers = runners(() => env);
  return Object.assign(env, {
    PROMO_HASH_SECRET: "test-only-pepper", QUOTE_RECEIPT_SECRET: "test-only-quote-receipt-secret", RESEND_API_KEY: "test-email", BOOKING_TO_EMAIL: "owner@example.invalid", BOOKING_FROM_EMAIL: "bookings@example.invalid",
    SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(), WHATSAPP_REPLY_RUNNER: env.timers.namespace, SUMUP_API_KEY: "test-card", SUMUP_MERCHANT_CODE: "TESTCODE", OWNER_ACCESS_KEY: "test-owner-key",
  });
}
const YEAR = new Date().getUTCFullYear() + 1;
const DAY = standardFareTestDate(20, "12:00"), LATER = standardFareTestDate(27, "12:00");
const pence = (gbp: number) => Math.round(gbp * 100);
const rows = (env: Env) => env.sqlite.prepare("SELECT * FROM promotional_offers WHERE status <> 'withdrawn' ORDER BY issued_at").all() as Record<string, string | number | null>[];

async function call(env: Env, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await worker.fetch(
    new Request(`https://internal.invalid${path}`, { method, headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}`, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    env as never, { waitUntil() {}, passThroughOnException() {} } as never,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
type Trip = { from: string; to: string; date?: string; time?: string; fromAirport?: boolean; airport?: "DUB" | "BFS" | null; returnDate?: string; vehicle?: string };
const quote = (env: Env, t: Trip) => call(env, "POST", "/quote/calculate", {
  pickupAddress: t.from, dropoffAddress: t.to, outboundDate: t.date ?? DAY, outboundTime: t.time ?? "12:00", returnJourney: Boolean(t.returnDate), ...(t.returnDate ? { returnDate: t.returnDate, returnTime: "12:00" } : {}),
  passengers: 2, suitcases: 2, vehicleType: t.vehicle ?? "Saloon", vehicleChoice: t.vehicle ?? "Saloon", quoteProtocol: "optional-terminal-access-v4", includeSavedQuoteOffer: true,
});
const shown = async (env: Env, t: Trip) => (await quote(env, t)).body.savedQuoteOffer as WebsiteQuoteOffer | undefined;
let tags = 0;
const claim = (env: Env, t: Trip, offerTotalPence: number, email = alex.email) => call(env, "POST", "/saved-quotes", {
  channel: "email", customerName: "", customerEmail: email.replace("@", `+${++tags}@`), claimOffer: true, offerTotalPence, pricing: { totalAmount: 1 },
  journey: { pickupLabel: t.from, dropoffLabel: t.to, airportCode: t.airport === undefined ? "DUB" : t.airport ?? undefined, isAirportTrip: t.airport !== null, isFromAirport: Boolean(t.fromAirport), tripDate: t.date ?? DAY, tripTime: t.time ?? "12:00", returnJourney: false, passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", tripLabel: "Airport transfer" },
});
const pay = (env: Env, id: string, t: Trip, who: { name: string; email: string; mobile: string }) => call(env, "POST", "/payments", {
  quickQuoteId: id, amount: 1, description: "Test", redirectUrl: "https://www.myairporttaxini.co.uk/booking-confirmed/",
  booking: { customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: t.from, dropoffLabel: t.to, tripDate: t.date ?? DAY, tripTime: t.time ?? "12:00", returnJourney: false, returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", isAirportTrip: true, isFromAirport: Boolean(t.fromAirport), airportCode: "DUB", flightNumber: "", returnFlightNumber: "", termsAcceptedAt: new Date().toISOString() },
});

const draftOf = (t: Trip) => ({ pickupAddress: t.from, dropoffAddress: t.to, airportCode: t.airport === undefined ? ("DUB" as const) : t.airport, fromAirport: Boolean(t.fromAirport), outboundDate: t.date ?? DAY, outboundTime: t.time ?? "12:00", ...(t.returnDate ? { returnJourney: true, returnDate: t.returnDate, returnTime: "12:00" } : {}) });
/** Quoted on WhatsApp, "too expensive", then four minutes: the replies, what the timer sent, and the first quotation. */
async function object(env: Env, t: Trip, phone = robin.whatsappId) {
  const [quotation] = await firstQuotation(env, phone, draftOf(t) as never);
  assert.ok(quotation?.url, "quoted");
  const original = await quoteRecordFor(env, quotation.url);
  offset += 5_000;
  const reply = await customerSays(env, phone, "that's too expensive");
  const before = outbox.length;
  offset += 4 * MINUTE;
  await env.timers.runDue();
  return { original, reply, later: outbox.slice(before) };
}

const SOUTH: Trip = { from: robin.address, to: DUB };
const NORTH: Trip = { from: DUB, to: robin.address, fromAirport: true };
const CITY_TO_CITY: Trip = { from: robin.address, to: DUBLIN_CITY, airport: null };
const CITY_BACK: Trip = { from: DUBLIN_CITY, to: robin.address, airport: null };
const NEWRY: Trip = { from: taylor.address, to: BFS, airport: "BFS" };
const NEWRY_DUBLIN: Trip = { from: taylor.address, to: DUB };
const FIVE = /5% off/;

async function main() {
  await check("settings: off by default and whenever unclear; only whole percentages from 1 to 10", async () => {
    for (const raw of [null, "on", {}, { offer: "on" }, { offer: "yes", percent: 5 }, { offer: "on", percent: 0 }, { offer: "on", percent: 11 }, { offer: "on", percent: 7.5 }, { offer: "on", percent: "7" }]) assert.deepEqual(parseBelfastDublinOfferSettings(raw), BELFAST_DUBLIN_OFFER_OFF, JSON.stringify(raw));
    const broken = { get: async () => { throw new Error("down"); } } as unknown as KVNamespace;
    assert.equal((await readBelfastDublinOfferSettings(broken)).offer, "off");
    assert.equal((await readBelfastDublinOfferSettings(undefined)).offer, "off");
    await assert.rejects(saveBelfastDublinOfferSettings(broken, { offer: "on", percent: 5 }), "nothing is written over settings that can't be read");
  });

  await check("the owner's route: his key only, checked values, a record of changes, and the two offers' own switches", async () => {
    const env = await envWith(undefined, { website: "off", whatsapp: "off" });
    const path = "/owner/whatsapp-centre/belfast-dublin-offer", key = { "X-Owner-Key": "test-owner-key" };
    for (const [method, body] of [["GET", undefined], ["POST", { settings: { offer: "on", percent: 10 } }]] as const) assert.equal((await call(env, method, path, body)).status, 401);
    assert.equal((await readBelfastDublinOfferSettings(env.TRACKING_STORE)).offer, "off");
    const first = await call(env, "GET", path, undefined, key);
    assert.deepEqual([first.body.settings, first.body.channels, first.body.serverReady], [BELFAST_DUBLIN_OFFER_OFF, { website: "off", whatsapp: "off" }, true]);
    for (const bad of [{}, { offer: "on" }, { offer: "on", percent: 11 }, { offer: "on", percent: 0 }, { offer: "on", percent: 2.5 }, { offer: "on", percent: "5" }, { offer: true, percent: 5 }]) assert.equal((await call(env, "POST", path, { settings: bad }, key)).status, 400, JSON.stringify(bad));
    const saved = await call(env, "POST", path, { settings: { offer: "on", percent: 7, extra: 1 } }, key);
    assert.deepEqual([saved.status, saved.body.settings.offer, saved.body.settings.percent, saved.body.change], [200, "on", 7, "Belfast ⇄ Dublin offer: Off → On; Discount: 10% → 7%"]);
    assert.equal((await call(env, "POST", path, { settings: { offer: "on", percent: 7 } }, key)).body.change, "No change");
    assert.equal((await call(env, "GET", path, undefined, key)).body.audit.length, 1);
    env.sqlite.exec("DROP TABLE promotional_offer_settings");
    const unset = (await handleOwnerBelfastDublinOffer(new Request("https://x/"), env as never).then((r) => r.json())) as { serverReady: boolean; settings: { offer: string } };
    assert.deepEqual([unset.serverReady, unset.settings.offer], [false, "on"]);
    assert.equal(emails.length, 0);
  });

  await check("which journeys: both ends and the road distance verified; anything unknown or conflicting is refused", () => {
    const belfast = { lat: 54.5964, lng: -5.9301 }, dublin = { lat: 53.3472, lng: -6.2592 }, newry = { lat: 54.1751, lng: -6.3402 };
    const dub = { label: DUB, airportCode: "DUB" }, bfs = { label: BFS, airportCode: "BFS" };
    const both = (a: Parameters<typeof verifiedBelfastDublinOfferRoute>[0], b: Parameters<typeof verifiedBelfastDublinOfferRoute>[0], km: number | null | undefined = 165) => {
      assert.equal(verifiedBelfastDublinOfferRoute(a, b, km), verifiedBelfastDublinOfferRoute(b, a, km), "the same both ways");
      return verifiedBelfastDublinOfferRoute(a, b, km);
    };
    for (const [a, b] of [
      [bfs, dub], [{ label: robin.address }, dub], [{ label: CITY_HALL, ...belfast }, dub], [{ label: "Belfast City Hall", ...belfast }, { label: "Trinity College", ...dublin }], [{ label: alex.address }, dub], [{ label: casey.address }, { label: "1 Example Street, D02 X285" }],
      [{ label: "10 Example Street, Dublin Road, Belfast BT2 7HN" }, dub], [bfs, { label: "1 Example Street, Belfast Road, Dublin 2, Ireland", ...dublin }],
    ] as const) assert.equal(both(a, b), true, `${a.label} > ${b.label}`);
    for (const [why, a, b, km] of [
      ["Newry", { label: taylor.address }, dub, 150], ["Swords", bfs, { label: "1 Example Road, Swords, K67 X285" }, 150], ["Cork", bfs, { label: "Cork Airport, Cork, Ireland" }, 420],
      ["a name only", { label: "Belfast City Hall" }, dub, 165], ["the map says Dublin", { label: robin.address, ...dublin }, dub, 165], ["the map says Belfast", bfs, { label: "Dublin city centre", ...belfast }, 165],
      ["the wrong side's postcode", { label: "Belfast, D02 X285" }, dub, 165], ["Dublin with a Newry map", bfs, { label: "1 Example Street, Dublin", ...newry }, 165], ["one city twice", bfs, { label: CITY_HALL, ...belfast }, 30], ["an airport code that disagrees", { label: DUB, airportCode: "BFS" }, dub, 165],
      ["no distance", bfs, dub, null], ["not a distance", bfs, dub, Number.NaN], ["too short", bfs, dub, 129], ["too long", bfs, dub, 231],
    ] as const) assert.equal(both(a, b, km), false, why);
    // A street named after the other city doesn't put a journey on the route.
    assert.equal(isBelfastDublinOfferRoute({ label: "10 Example Street, Dublin Road, Belfast BT2 7HN" }, bfs), false);
    assert.equal(isBelfastDublinOfferRoute({ label: "10 Example Street, Dublin Road, Newry BT35 8DD" }, bfs), false);
  });

  await check("the rules: his percentage there, 10% elsewhere, never one in place of the other, and never more than 10%", () => {
    const facts: PromotionalOfferFacts = {
      returnJourney: false, vehicleType: "Standard Saloon (1–4 passengers)", alreadyDiscounted: false, heldAtMinimum: false, pickupDate: "2027-03-02", excludedDates: [],
      pickup: { label: robin.address }, dropoff: { label: DUB, airportCode: "DUB" }, routeKm: 165, totalGbp: 250, vehicleFareGbp: 233.33, fareFloorGbp: 0,
    };
    const general = { minimumVehicleFareGbp: 0 }, answer = (more: Partial<PromotionalOfferFacts>, route: BelfastDublinOfferChoices | null) => {
      const r = promotionalOfferFor({ ...facts, ...more }, general, route);
      return r.ok ? r.amounts : r.reason;
    };
    for (let percent = 1; percent <= 10; percent += 1) {
      const a = answer({}, { offer: "on", percent });
      assert.ok(typeof a === "object" && a.percent === percent);
      assert.equal(a.savingPence, Math.floor((23333 * percent) / 100));
      assert.equal(a.totalPence, 25000 - a.savingPence);
      const page = { ...a, minutes: 30, whatsapp: false };
      assert.deepEqual(parseWebsiteQuoteOffer(JSON.parse(JSON.stringify(page))), page);
      assert.equal(parseWebsiteQuoteOffer({ ...page, savingPence: page.savingPence + 1, totalPence: page.totalPence - 1 }), null);
    }
    for (const percent of [0, 11, 20, 2.5, -1, Number.NaN]) assert.equal(promotionalOfferAmounts(250, 233.33, percent), null, String(percent));
    for (const route of [null, { offer: "off", percent: 10 } as const]) assert.equal(answer({}, route), "belfast_dublin");
    assert.equal(answer({ routeKm: null }, { offer: "on", percent: 5 }), "belfast_dublin_unverified", "and no fall back to 10%");
    // Newry to the airport: always the general 10%, whatever this switch says.
    for (const route of [null, { offer: "off", percent: 3 }, { offer: "on", percent: 3 }] as const) {
      const a = answer({ pickup: { label: taylor.address }, dropoff: { label: BFS, airportCode: "BFS" }, routeKm: 75 }, route);
      assert.ok(typeof a === "object" && a.percent === 10);
    }
    const on = { offer: "on", percent: 10 } as const;
    assert.equal(answer({ returnJourney: true }, on), "return");
    assert.equal(answer({ vehicleType: "Executive Mercedes (Business Class)" }, on), "vehicle");
    assert.equal(answer({ alreadyDiscounted: true }, on), "discounted");
    assert.equal(answer({ heldAtMinimum: true }, on), "fixed_minimum");
    assert.equal(answer({ fareFloorGbp: 215 }, on), "below_minimum");
    assert.equal(answer({ eventTransfer: true }, on), "event");
  });

  await check("website: nothing on the route while his switch is off, whatever the general offer says; other routes keep 10%", async () => {
    for (const env of [await envWith(undefined), await envWith({ offer: "off", percent: 10 })]) {
      for (const t of [SOUTH, NORTH, CITY_TO_CITY, CITY_BACK, { from: alex.address, to: DUB }]) {
        assert.equal((await quote(env, t)).body.ok, true);
        assert.equal(await shown(env, t), undefined, `${t.from} > ${t.to}`);
      }
      for (const t of [NEWRY, NEWRY_DUBLIN]) assert.equal((await shown(env, t))!.percent, 10);
      const forced = await claim(env, SOUTH, 20000);
      assert.deepEqual([forced.status, forced.body.code], [409, "offer_unavailable"]);
      assert.equal(rows(env).length, 0);
    }
  });

  await check("website: his percentage both ways, city and airport; the fare itself never changes; the website offer's own switch still rules", async () => {
    const off = await envWith({ offer: "off", percent: 4 }), on = await envWith({ offer: "on", percent: 4 }), noWebsite = await envWith({ offer: "on", percent: 4 }, { website: "off" });
    for (const t of [SOUTH, NORTH, CITY_TO_CITY, CITY_BACK, { ...SOUTH, vehicle: "Estate" }, { from: alex.address, to: DUB }]) {
      const o = (await shown(on, t))!;
      assert.ok(o, `${t.from} > ${t.to}`);
      assert.deepEqual([o.percent, o.savingPence], [4, Math.floor((o.vehicleFarePence * 4) / 100)]);
      assert.ok(o.vehicleFarePence < o.originalPence, "tolls or airport charges are left out");
      assert.equal((await quote(on, t)).body.amount, (await quote(off, t)).body.amount);
      assert.equal(await shown(noWebsite, t), undefined);
    }
    assert.equal((await shown(on, NEWRY))!.percent, 10);
    assert.equal(await shown(on, { ...SOUTH, returnDate: LATER }), undefined, "a return keeps its own 5%");
    assert.equal(await shown(on, { ...SOUTH, vehicle: "Executive" }), undefined);
    assert.equal(await shown(on, { from: CITY_HALL, to: DUB }), undefined, "no house number: the shared rule for every offer (#1398)");
    // New Year's Eve and New Year's Day are in (owner, 30 Dec, 16:53); his other dates are not.
    for (const [date, time, included] of [[`${YEAR}-12-30`, "23:59", false], [`${YEAR}-12-31`, "00:00", true], [`${YEAR}-12-31`, "23:59", true], [`${YEAR + 1}-01-01`, "00:00", true], [`${YEAR + 1}-01-01`, "23:59", true], [`${YEAR + 1}-01-02`, "00:00", false], [`${YEAR}-12-25`, "12:00", false]] as const) {
      for (const t of [SOUTH, NORTH]) assert.equal((await shown(on, { ...t, date, time }))?.percent, included ? 4 : undefined, `${date} ${time}`);
    }
  });

  await check("website to payment: the claimed price is what is charged, to the penny; changing or switching off the setting never touches it", async () => {
    const env = await envWith({ offer: "on", percent: 7 });
    emails.length = pages.length = 0;
    const o = (await shown(env, SOUTH))!;
    const stale = await envWith({ offer: "on", percent: 6 });
    assert.equal((await claim(stale, SOUTH, o.totalPence)).body.code, "offer_price_changed", "a page showing an old percentage is told so");
    const got = await claim(env, SOUTH, o.totalPence);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(emails.filter((e) => e.subject === "Your quote with 7% off: My Airport Taxi NI").length, 1);
    assert.doesNotMatch(emails.map((e) => e.subject + e.text).join("\n"), /10%/);
    assert.deepEqual([rows(env)[0]!.percent, rows(env)[0]!.total_pence], [7, o.totalPence]);
    const id = new URL(got.body.offer.bookingUrl).searchParams.get("id")!;
    await saveBelfastDublinOfferSettings(env.TRACKING_STORE, { offer: "off", percent: 1 });
    assert.equal(await shown(env, { ...SOUTH, date: LATER }), undefined, "no new one");
    const paid = await pay(env, id, SOUTH, alex);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(pence(pages.at(-1)!.amount), o.totalPence);
  });

  await check("the deadline: 30 minutes, enforced at payment, and the full price still stands after it", async () => {
    for (const [wait, status] of [[29 * MINUTE + 50_000, 200], [30 * MINUTE + 1_000, 410]] as const) {
      const env = await envWith({ offer: "on", percent: 10 });
      const got = await claim(env, SOUTH, (await shown(env, SOUTH))!.totalPence);
      assert.equal(got.status, 200, JSON.stringify(got.body));
      const left = Date.parse(got.body.offer.expiresAt) - Date.now();
      assert.ok(left > 29 * MINUTE && left <= 30 * MINUTE);
      offset += wait - (30 * MINUTE - left);
      assert.equal((await pay(env, new URL(got.body.offer.bookingUrl).searchParams.get("id")!, SOUTH, alex)).status, status, `${wait}`);
      if (status === 410) assert.equal((await pay(env, new URL(got.body.heldPrice.bookingUrl).searchParams.get("id")!, SOUTH, alex)).status, 200);
    }
  });

  await check("WhatsApp, switch off: no discount of any kind on the route, neither 10% nor the instant 5%, and nobody is told one is being checked", async () => {
    for (const whatsapp of ["off", "on"] as const) for (const route of [undefined, { offer: "off", percent: 10 }] as const) {
      for (const t of [SOUTH, NORTH, CITY_TO_CITY, CITY_BACK, { from: alex.address, to: DUB }, { from: CITY_HALL, to: DUB }, { from: "Grand Opera House", to: DUB }, { ...SOUTH, returnDate: LATER }]) {
        const env = await envWith(route, { whatsapp });
        const { reply, later, original } = await object(env, t);
        const name = `${whatsapp} ${route?.offer} ${t.from} > ${t.to}`;
        assert.equal(reply.length, 1, name);
        assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, name);
        assert.doesNotMatch(reply[0]!.body, /% off|discount/i, name);
        assert.deepEqual(later, [], name);
        assert.equal(rows(env).length, 0);
        assert.deepEqual(await quoteRecordFor(env, `https://x.invalid/?id=${original.id}`), original, "the quotation still stands");
        assert.equal((await conversationOf(env, robin.whatsappId)).priceOffer?.state, "none", "the assistant is told there is none to give");
      }
    }
    // With the fare explanation on it still goes, at the full price.
    const env = await envWith(undefined, { whatsapp: "off" }, { whatsapp: "on" });
    const { reply, original } = await object(env, SOUTH);
    assert.match(reply[0]!.body, /24\/7 service · guaranteed collection once confirmed/);
    assert.ok(reply[0]!.body.includes(original.quotedAmountLabel));
    assert.doesNotMatch(reply[0]!.body, /% off/);
  });

  await check("WhatsApp: every other route keeps exactly what it has today, including streets and names that mention the other city", async () => {
    for (const route of [undefined, { offer: "off", percent: 3 }, { offer: "on", percent: 3 }] as const) {
      const five = await envWith(route, { whatsapp: "off" });
      for (const [t, phone] of [[NEWRY, taylor.whatsappId], [{ from: alex.address, to: BFS, airport: "BFS" as const }, alex.whatsappId], [NEWRY_DUBLIN, morgan.whatsappId], [{ from: "10 Example Street, Belfast Road, Newry", to: BFS, airport: "BFS" as const }, casey.whatsappId]] as const) {
        assert.match((await object(five, t, phone)).reply[0]!.body, FIVE, `${t.from} > ${t.to}`);
      }
      const ten = await object(await envWith(route), NEWRY, taylor.whatsappId);
      assert.equal(ten.reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      assert.match(ten.later[0]!.body, /\*10% off your vehicle fare\*/);
    }
  });

  await check("WhatsApp, switch on: acknowledged, then his percentage after three minutes, both ways; the WhatsApp offer's own switch still rules", async () => {
    for (const t of [SOUTH, NORTH, CITY_TO_CITY, CITY_BACK]) {
      const env = await envWith({ offer: "on", percent: 6 });
      const { reply, later, original } = await object(env, t);
      assert.equal(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, `${t.from} > ${t.to}`);
      assert.equal(later.length, 1);
      const offered = await quoteRecordFor(env, later[0]!.url!);
      const { amounts } = offered.promotionalOffer!;
      assert.deepEqual([amounts.percent, amounts.originalPence], [6, pence(original.quotedAmount)]);
      assert.equal(amounts.savingPence, Math.floor((amounts.vehicleFarePence * 6) / 100));
      assert.equal(later[0]!.body, buildPriceOfferText(amounts, offered.expiresAt!));
      assert.ok(later[0]!.body.startsWith("If you're happy to book your journey now, I can offer you *6% off your vehicle fare*."));
      assert.ok(later[0]!.body.includes(promotionalOfferUntilLabel(offered.expiresAt!).replace(/ /g, "\u00A0")), "the stored deadline");
      assert.equal(later[0]!.button, "Book now");
      const j = offered.journey;
      assert.deepEqual([j.pickupAddress, j.dropoffAddress, j.outboundDate, j.outboundTime], [original.journey.pickupAddress, original.journey.dropoffAddress, original.journey.outboundDate, original.journey.outboundTime], "the link opens their own journey");
      assert.equal(rows(env)[0]!.percent, 6);
    }
    const { reply, later } = await object(await envWith({ offer: "on", percent: 6 }, { whatsapp: "off" }), SOUTH);
    assert.doesNotMatch(reply[0]!.body, /% off/);
    assert.deepEqual(later, []);
  });

  await check("switched off, or the percentage changed, in the three minutes: what is saved when it is sent decides", async () => {
    for (const [route, expected] of [[{ offer: "off", percent: 6 }, null], [{ offer: "on", percent: 3 }, 3]] as const) {
      const env = await envWith({ offer: "on", percent: 6 });
      await firstQuotation(env, robin.whatsappId, draftOf(SOUTH) as never);
      offset += 5_000;
      assert.equal((await customerSays(env, robin.whatsappId, "too expensive"))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      await saveBelfastDublinOfferSettings(env.TRACKING_STORE, route);
      const before = outbox.length;
      offset += 4 * MINUTE;
      await env.timers.runDue();
      const [message] = outbox.slice(before);
      if (expected) assert.match(message!.body, /\*3% off your vehicle fare\*/);
      else {
        assert.match(message!.body, /I can't reduce the fare for this journey/);
        assert.equal(rows(env).length, 0);
      }
    }
  });

  await check("no stacking: one offer for the journey whichever channel gave it, and at most his percentage", async () => {
    const env = await envWith({ offer: "on", percent: 8 });
    const first = await claim(env, SOUTH, (await shown(env, SOUTH))!.totalPence);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const { reply, later } = await object(env, SOUTH);
    assert.doesNotMatch([...reply, ...later].map((m) => m.body).join("\n"), /% off/);
    assert.equal(rows(env).length, 1);
    const other = await envWith({ offer: "on", percent: 8 });
    const offered = await object(other, SOUTH);
    assert.equal(offered.later.length, 1);
    const again = await claim(other, SOUTH, (await shown(other, SOUTH))!.totalPence, casey.email);
    assert.deepEqual([again.status, again.body.code], [409, "offer_used"]);
    assert.equal(rows(other).length, 1);
    const record = await quoteRecordFor(other, offered.later[0]!.url!) as QuickQuoteRecord;
    assert.equal(record.discountType, "fixed");
    assert.equal(pence(record.discountAmount ?? 0), record.promotionalOffer!.amounts.savingPence);
  });

  await check("unreadable settings mean no offer on the route, and nothing changes elsewhere", async () => {
    for (const stored of ["not json", JSON.stringify({ offer: "on", percent: 50 }), JSON.stringify({ offer: "on" })]) {
      const env = await envWith(undefined);
      await env.TRACKING_STORE.put(BELFAST_DUBLIN_OFFER_SETTINGS_KEY, stored);
      assert.equal(await shown(env, SOUTH), undefined, stored);
      assert.equal((await shown(env, NEWRY))!.percent, 10);
    }
  });

  log(`\nBelfast ⇄ Dublin offer: all ${groups} groups passed.`);
}
main().then(() => process.exit(0), (error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
