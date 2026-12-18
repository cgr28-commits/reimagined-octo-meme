/**
 * Private count of website prices worked out without the drive-to-pickup charge.
 * The real quote, payment and dashboard handlers, with made-up settings, places, routes and a stand-in payment
 * provider; no network, no Stripe. Run: npx tsx scripts/check-drive-charge-monitor.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { createPaymentCheckout, isPaymentFareMismatchError } from "../src/lib/create-payment";
import { noteDriveChargeMiss, readDriveChargeMisses, WRITES_PER_HOUR } from "../workers/addresses/src/drive-charge-monitor";
import { fetchCachedLeg } from "../workers/addresses/src/profitability";
import worker from "../workers/addresses/src/index";

const DUB = SERVED_AIRPORTS.find((a) => a.code === "DUB")!;
const BFS = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;
const PLACES = {
  armagh: { address: "12 Sample Street, Armagh BT61 9AA, UK", lat: 54.3503, lng: -6.6528, postcode: "BT61 9AA" },
  belfast: { address: "12 Sample Street, Belfast BT4 1NT, UK", lat: 54.6063, lng: -5.8711, postcode: "BT4 1NT" },
  derry: { address: "12 Sample Street, Londonderry BT48 6AA, UK", lat: 54.9966, lng: -7.3086, postcode: "BT48 6AA" },
} as const;
type Place = keyof typeof PLACES | "dub" | "bfs";
const addressOf = (p: Place) => (p === "dub" ? DUB.formattedAddress : p === "bfs" ? BFS.formattedAddress : PLACES[p].address);
const idOf = (p: Place) => (p === "dub" ? DUB.placeId : p === "bfs" ? BFS.placeId : `test-${p}`);

type Entry = { value: string; metadata?: unknown; ttl?: number };
const data = new Map<string, Entry>();
let broken = false; // the counter's own storage fails
let hang = false; // ... or never answers
let reads = 0;
const mine = (k: string) => k.startsWith("drive-charge-miss:");
const kv = {
  async get(k: string, t?: unknown) { const v = data.get(k)?.value ?? null; return v !== null && (t === "json" || (t as { type?: string })?.type === "json") ? JSON.parse(v) : v; },
  async put(k: string, value: string, o?: { metadata?: unknown; expirationTtl?: number }) {
    if (mine(k) && hang) return new Promise(() => {});
    if (mine(k) && broken) throw new Error("down");
    data.set(k, { value, metadata: o?.metadata, ttl: o?.expirationTtl });
  },
  async delete(k: string) { data.delete(k); },
  async list(o: { prefix?: string; limit?: number; cursor?: string }) {
    if (mine(o.prefix ?? "")) { reads += 1; if (broken) throw new Error("down"); }
    const names = [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort();
    const from = Number(o.cursor ?? 0), to = from + Math.min(o.limit ?? 1000, 1000);
    const keys = names.slice(from, to).map((name) => ({ name, metadata: data.get(name)!.metadata }));
    return to >= names.length ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(to) };
  },
} as unknown as KVNamespace;
const misses = () => [...data.entries()].filter(([k]) => mine(k));
const clear = () => misses().forEach(([k]) => data.delete(k));

const pricing = defaultOwnerPricingSettings() as ReturnType<typeof defaultOwnerPricingSettings> & { profitability?: Record<string, unknown> };
pricing.profitability = { ...pricing.profitability, positioningChargeEnabled: true, positioningFreeMiles: 5, positioningRatePerMileGbp: 0.4, positioningA2aEnabled: true, positioningA2aFreeMiles: 20, positioningA2aRatePerMileGbp: 0.3 };
const savePricing = () => { pricing.version += 1; data.set("owner:pricing-settings", { value: JSON.stringify(pricing) }); };
savePricing();

const ORIGIN = "https://www.myairporttaxini.co.uk";
const env: Record<string, unknown> = {
  TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "t", QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", OWNER_ACCESS_KEY: "owner-key-123456", DRIVER_ACCESS_KEY: "driver-key-123456",
  SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock", PUBLIC_SITE_ORIGIN: ORIGIN, DRIVE_CHARGE_MONITOR_ENABLED: "1", QUOTE_MONITORING_ENABLED: "1",
};
let background: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { background.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const settle = async () => { await Promise.all(background); background = []; };

let homeDown = false;
let charged: number[] = [];
const realFetch = globalThis.fetch;
const realNow = Date.now;
let now = Date.parse("2026-12-17T12:00:00Z");
Date.now = () => now;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (["/payments", "/quote/calculate", "/quote-stats"].includes(url.pathname)) return worker.fetch(new Request(request, { headers: { ...Object.fromEntries(request.headers), Origin: ORIGIN } }), env as never, ctx);
  if (url.hostname === "places.googleapis.com") {
    const key = /test-(\w+)/.exec(decodeURIComponent(url.pathname))![1] as keyof typeof PLACES;
    const p = PLACES[key];
    return Response.json({ id: `test-${key}`, formattedAddress: p.address, displayName: { text: "12 Sample Street" }, types: ["street_address"], location: { latitude: p.lat, longitude: p.lng }, addressComponents: [{ longText: "12", types: ["street_number"] }, { longText: "Sample Street", types: ["route"] }, { longText: p.postcode, types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    const [a, b] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    if (homeDown && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 64) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
  }
  if (url.hostname === "api.sumup.com" && request.method === "POST") {
    const body = (await request.json()) as { amount: number; checkout_reference: string };
    charged.push(body.amount);
    return Response.json({ id: `isolated-${charged.length}`, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/x", status: "PENDING", amount: body.amount }, { status: 201 });
  }
  throw new Error(`Unexpected external call ${request.method} ${url.href}`);
}) as typeof fetch;

type Quote = { ok: boolean; amount: number; journeyFareGbp: number; airportFixedCostsGbp: number; quoteReceipt?: string };
let week = 0;
async function quote(from: Place, to: Place, headers: Record<string, string> = {}, returning = false) {
  week += 7;
  const day = (n: number) => new Date(Date.UTC(2027, 0, 5 + n)).toISOString().slice(0, 10); // always the same weekday
  const journey = { pickupAddress: addressOf(from), dropoffAddress: addressOf(to), pickupPlaceId: idOf(from), dropoffPlaceId: idOf(to), returnJourney: returning, outboundDate: day(week), outboundTime: "12:00", returnDate: day(week + 2), returnTime: "12:00", passengers: 1, suitcases: 1, vehicleType: SALOON_VEHICLE };
  const r = await fetch("https://w.test/quote/calculate", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ ...journey, quoteProtocol: "optional-terminal-access-v4" }) });
  const q = (await r.json()) as Quote;
  assert.equal(q.ok, true, JSON.stringify(q));
  return { journey, q };
}
/** What the website sends when the customer presses pay. `receipt: false` is a page without a signed quote. */
async function pay({ journey, q }: Awaited<ReturnType<typeof quote>>, receipt = true) {
  const total = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: q.journeyFareGbp, airportFixedCostsGbp: q.airportFixedCostsGbp, airportAccessChargeGbp: 0, returnJourney: journey.returnJourney }).finalAmountPayableGbp;
  return { total, result: await createPaymentCheckout({
    paymentMethod: "FULL_ONLINE", pickupPlaceId: journey.pickupPlaceId, dropoffPlaceId: journey.dropoffPlaceId, ...(receipt ? { quoteReceipt: q.quoteReceipt } : {}),
    amount: q.amount, acceptedFinalAmountGbp: total, journeyFareGbp: q.journeyFareGbp, airportFixedCostsGbp: q.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${ORIGIN}/booking-confirmed/`,
    booking: { terminalAccessChoices: {}, customerName: "Invented Person", customerEmail: "test@example.invalid", mobileNumber: "07700900123", pickupLabel: journey.pickupAddress, dropoffLabel: journey.dropoffAddress, tripLabel: "Airport drop-off", tripDate: journey.outboundDate, tripTime: journey.outboundTime, returnDate: "", returnTime: "", returnJourney: false, passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: true, isFromAirport: false, airportCode: "DUB", flightNumber: "BA1234", termsAcceptedAt: new Date(now).toISOString() } as never,
  } as never).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })) };
}

/** The Worker remembers measured drives for a while; fill that memory so the next one is measured again. */
async function forgetRoutes() {
  for (let i = 0; i < 300; i += 1) await fetchCachedLeg({ lat: 50 + i / 1000, lng: 1 }, { lat: 51, lng: 1 });
}

let passed = 0;
async function check(name: string, run: () => Promise<void>) { await run(); passed += 1; console.log(`ok - ${name}`); }

async function main() {
  Object.assign(globalThis, { React });
  process.env.NEXT_PUBLIC_BOOKINGS_API_URL = "https://w.test/bookings";

  await check("off by default: nothing is written or read, and the dashboard is told it is off", async () => {
    const toml = readFileSync("workers/addresses/wrangler.toml", "utf8");
    assert.match(toml, /^DRIVE_CHARGE_MONITOR_ENABLED = "0"$/m);
    homeDown = true;
    for (const value of ["0", undefined, "true", ""]) {
      env.DRIVE_CHARGE_MONITOR_ENABLED = value;
      await quote("armagh", "dub");
      assert.deepEqual(await readDriveChargeMisses(env as never), { status: "off" });
    }
    env.DRIVE_CHARGE_MONITOR_ENABLED = "1";
    assert.equal(background.length, 4, "each price's own watch-only record, and nothing from the counter");
    await settle();
    assert.equal(misses().length + reads, 0);
  });

  let without = 0;
  await check("a failed measurement is counted once, in the background, and the answer is the same as with it off", async () => {
    env.DRIVE_CHARGE_MONITOR_ENABLED = "0";
    without = (await quote("armagh", "dub")).q.amount;
    await settle();
    env.DRIVE_CHARGE_MONITOR_ENABLED = "1";
    const { q } = await quote("armagh", "dub");
    assert.equal(q.amount, without);
    assert.ok(!/drive-charge|routing_failed|missing_point/.test(JSON.stringify(q)), "nothing about it in the answer");
    assert.equal(background.length, 2, "the price's watch-only record and the count");
    await settle();
    await quote("belfast", "armagh", {}, true);
    await settle();
    assert.deepEqual(misses().map(([, e]) => (e.metadata as { trip: string }).trip).sort(), ["address", "airport"]);
  });

  await check("a counter that fails, or never answers, changes nothing for the customer", async () => {
    const before = misses().length;
    broken = true;
    assert.equal((await quote("armagh", "dub")).q.amount, without);
    await settle(); // the failed write is swallowed
    broken = false;
    hang = true;
    assert.equal((await quote("armagh", "dub")).q.amount, without, "answered although the write never finishes");
    hang = false;
    background = [];
    const bad = { waitUntil() { throw new Error("closed"); } };
    noteDriveChargeMiss(env as never, bad, "routing_failed", "airport", () => true);
    noteDriveChargeMiss(env as never, ctx, "routing_failed", "airport", () => { throw new Error("oops"); });
    noteDriveChargeMiss(env as never, undefined, "routing_failed", "airport", () => true);
    background = [];
    assert.ok(misses().length <= before + 1);
  });

  await check("an entry holds no address, customer, fare, distance or reference, and removes itself", async () => {
    for (const [key, e] of misses()) {
      assert.match(key, /^drive-charge-miss:\d{8}:[0-9a-f-]{36}$/);
      assert.equal(e.value, "");
      assert.deepEqual(Object.keys(e.metadata as object).sort(), ["reason", "trip"]);
      assert.equal(e.ttl, 35 * 86_400);
    }
  });

  await check("not counted: charge worked, airport to airport, owner's own prices, and fares that never include it", async () => {
    clear();
    await quote("armagh", "dub", { "X-Owner-Key": String(env.OWNER_ACCESS_KEY) });
    await quote("bfs", "dub");
    // A fixed postcode fare replaces the mileage fare, so the charge is never part of it.
    const saved = JSON.stringify(pricing);
    Object.assign(pricing, { postcodePricingEnabled: true, postcodeRules: [{ district: "BT61", airportCode: "DUB", saloonFareGbp: 111, enabled: true, direction: "to-airport", approvalStatus: "approved" }] });
    savePricing();
    now += 120_000;
    const fixed = await quote("armagh", "dub");
    assert.ok(fixed.q.amount < without, "the fixed fare was used");
    const version = pricing.version;
    Object.assign(pricing, JSON.parse(saved), { version });
    pricing.derryCorridor = { ...pricing.derryCorridor, enabled: true, bfsSaloonFareGbp: 60 } as never;
    savePricing();
    now += 120_000;
    await quote("derry", "bfs");
    pricing.derryCorridor = { ...pricing.derryCorridor, enabled: false } as never;
    savePricing();
    now += 120_000;
    await settle();
    assert.equal(misses().length, 0);
    homeDown = false;
    await quote("armagh", "dub");
    await quote("belfast", "armagh");
    for (const reason of ["off", "not_eligible", null] as const) noteDriveChargeMiss(env as never, ctx, reason, "address", () => true);
    await settle();
    assert.equal(misses().length, 0);
  });

  await check("payment, with a signed quote: the fare with the charge is kept when the drive can't be measured", async () => {
    homeDown = false;
    const shown = await quote("armagh", "dub");
    assert.ok(shown.q.amount > without, "the charge is in this fare");
    homeDown = true;
    await forgetRoutes();
    charged = [];
    const { total, result } = await pay(shown);
    assert.ok(result.ok, String(!result.ok && result.error));
    assert.deepEqual(charged, [total]);
    await settle();
    assert.equal(misses().length, 0, "nothing was missed, so nothing is counted");
  });

  await check("payment, without a signed quote: refused, or re-priced and refused when lower; never charged", async () => {
    for (const secret of [env.QUOTE_RECEIPT_SECRET, undefined]) {
      homeDown = false;
      const shown = await quote("armagh", "dub");
      homeDown = true;
      await forgetRoutes();
      charged = [];
      const keep = env.QUOTE_RECEIPT_SECRET;
      env.QUOTE_RECEIPT_SECRET = secret;
      const { result } = await pay(shown, false);
      env.QUOTE_RECEIPT_SECRET = keep;
      assert.ok(!result.ok);
      if (!secret) assert.ok(isPaymentFareMismatchError(result.error), String(result.error));
      assert.deepEqual(charged, []);
      await settle();
      assert.equal(misses().length, 0);
    }
  });

  await check("payment of a price shown without the charge: counted at the price check, not again at payment or on a retry", async () => {
    homeDown = true;
    charged = [];
    await forgetRoutes();
    for (const secret of [env.QUOTE_RECEIPT_SECRET, undefined]) {
      clear();
      const shown = await quote("armagh", "dub");
      await settle();
      assert.equal(misses().length, 1);
      const keep = env.QUOTE_RECEIPT_SECRET;
      env.QUOTE_RECEIPT_SECRET = secret;
      const { total, result } = await pay(shown, Boolean(secret));
      await pay(shown, Boolean(secret));
      env.QUOTE_RECEIPT_SECRET = keep;
      assert.ok(result.ok, String(!result.ok && result.error));
      assert.equal(charged.at(-1), total);
      await settle();
      assert.equal(misses().length, 1);
    }
    homeDown = false;
  });

  const at = (iso: string) => new Date(iso);
  const seed = (day: string, n: number, extra = {}) => { for (let i = 0; i < n; i += 1) data.set(`drive-charge-miss:${99_999_999 - Number(day.replaceAll("-", ""))}:${day}-${i}`, { value: "", metadata: { trip: "airport", reason: "routing_failed", ...extra } }); };
  await check("7 and 30 day totals use London days, including midnight in summer and the year end", async () => {
    clear();
    seed("2026-12-17", 1); seed("2026-12-11", 2); seed("2026-12-10", 4); seed("2026-11-18", 8); seed("2026-11-17", 16);
    const read = (iso: string) => readDriveChargeMisses(env as never, at(iso));
    assert.deepEqual(await read("2026-12-17T12:00:00Z"), { status: "on", last7Days: { priceChecks: 3, atLeast: false }, last30Days: { priceChecks: 15, atLeast: false } });
    clear();
    seed("2026-12-31", 1); seed("2027-01-01", 1);
    assert.deepEqual(await read("2027-01-01T09:00:00Z"), { status: "on", last7Days: { priceChecks: 2, atLeast: false }, last30Days: { priceChecks: 2, atLeast: false } });
    clear();
    noteDriveChargeMiss(env as never, ctx, "missing_point", "address", () => true, at("2027-06-30T23:30:00Z"));
    await settle();
    assert.ok(misses()[0]![0].startsWith(`drive-charge-miss:${99_999_999 - 20270701}:`), "00:30 on 1 July in London");
  });

  await check("more than 1,000 entries are all counted; past the limit it says at least, and the newest are kept", async () => {
    clear();
    seed("2026-12-17", 1500); seed("2026-12-01", 700);
    const read = () => readDriveChargeMisses(env as never, at("2026-12-17T12:00:00Z"));
    assert.deepEqual(await read(), { status: "on", last7Days: { priceChecks: 1500, atLeast: false }, last30Days: { priceChecks: 2200, atLeast: false } });
    seed("2026-12-01", 5000);
    reads = 0;
    assert.deepEqual(await read(), { status: "on", last7Days: { priceChecks: 1500, atLeast: false }, last30Days: { priceChecks: 5000, atLeast: true } });
    assert.equal(reads, 5, "never more than five reads");
    broken = true;
    assert.deepEqual(await read(), { status: "unavailable" });
    broken = false;
    assert.deepEqual(await readDriveChargeMisses({ DRIVE_CHARGE_MONITOR_ENABLED: "1" }), { status: "unavailable" });
  });

  await check("a broad routing failure stops writing at the hourly limit and is marked as a minimum", async () => {
    clear();
    const time = at("2026-12-17T15:10:00Z");
    for (let i = 0; i < 5000; i += 1) noteDriveChargeMiss(env as never, ctx, "routing_failed", "airport", () => true, time);
    assert.equal(background.length, WRITES_PER_HOUR);
    await settle();
    assert.deepEqual(await readDriveChargeMisses(env as never, time), { status: "on", last7Days: { priceChecks: WRITES_PER_HOUR, atLeast: true }, last30Days: { priceChecks: WRITES_PER_HOUR, atLeast: true } });
    noteDriveChargeMiss(env as never, ctx, "routing_failed", "airport", () => true, at("2026-12-17T16:00:00Z"));
    await settle();
    assert.equal(misses().length, WRITES_PER_HOUR + 1, "counting starts again the next hour");
  });

  await check("owner only; the dashboard says off, unavailable or at least, and never a false zero", async () => {
    const stats = (key?: string) => fetch("https://w.test/quote-stats", { headers: key ? { "X-Driver-Key": key } : {} });
    assert.equal((await stats()).status, 401);
    assert.equal((await stats(String(env.DRIVER_ACCESS_KEY))).status, 401);
    const { fetchOwnerQuoteStats } = await import("../src/lib/booking-jobs-api");
    assert.equal((await fetchOwnerQuoteStats(String(env.OWNER_ACCESS_KEY))).driveChargeMisses.status, "on");
    const inner = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ ok: true })) as typeof fetch;
    assert.deepEqual((await fetchOwnerQuoteStats("k")).driveChargeMisses, { status: "unavailable" }, "an older server");
    globalThis.fetch = inner;
    const { default: Box } = await import("../src/components/DriveChargeMissBox");
    const html = (misses: unknown) => renderToStaticMarkup(React.createElement(Box, { misses } as never));
    for (const s of [{ status: "off" }, { status: "unavailable" }, undefined]) assert.doesNotMatch(html(s), />0</);
    assert.match(html({ status: "off" }), /switched off/);
    assert.match(html(undefined), /isn’t available/);
    const on = html({ status: "on", last7Days: { priceChecks: 1, atLeast: false }, last30Days: { priceChecks: 5000, atLeast: true } });
    assert.match(on, /aren’t bookings or lost money/);
    assert.match(on, /1<\/strong> price check</);
    assert.match(on, /At least .*5000<\/strong> price checks/);
  });

  globalThis.fetch = realFetch;
  Date.now = realNow;
  console.log(`\n${passed} checks passed`);
}
main().catch((e) => { console.error(e); process.exit(1); });
