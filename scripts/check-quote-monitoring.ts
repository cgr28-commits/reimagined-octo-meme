/**
 * Watch-only quote monitoring. The real Worker with made-up places, routes, diary and storage. As on Cloudflare,
 * storage stops answering once the reply has gone out, unless the work was handed to waitUntil. No network.
 *   npx tsx scripts/check-quote-monitoring.ts
 */
import assert from "node:assert/strict";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import worker from "../workers/addresses/src/index";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { ANSWERED_MS, checkQuoteMonitoring as checkWith, KEEP_SECONDS, LOOKUPS_PER_CHECK, monitorPublicQuote, noteWebsitePriceShown, QUOTE_SHOWN_KEY, QUOTE_WATCH_KEY, quoteArea, quoteMonitoringLine, RECORDS_PER_HOUR, resetQuoteMonitoringMemory, sampleSmartReturn, smartReturnBasis, TRIPS_PER_DAY } from "../workers/addresses/src/quote-monitoring";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { compareBookingsWithLedger, SELF_CHECK_LAST_KEY, summaryEmail, type SelfCheckReport } from "../workers/addresses/src/smart-journey-self-check";
import { scheduledSmartJourneySelfCheck } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { listSmartShadowRecords } from "../workers/addresses/src/smart-ops-store";

const OLD = "smart-ops:shadow-log", NEW = "smart-ops:shadow:", OPEN = "smart-ops:quote-open:";
const OWNER = "owner-key-123456";
/** Stands in for the Worker's signing secret, which every copy of the Worker shares. */
const SECRET = "test-signing-secret";
const DUB = SERVED_AIRPORTS.find((a) => a.code === "DUB")!;
const PLACES: Record<string, { lat: number; lng: number }> = { "12 Sample Street, Armagh BT61 9AA, UK": { lat: 54.3503, lng: -6.6528 }, "12 Sample Street, Belfast BT4 1NT, UK": { lat: 54.6063, lng: -5.8711 } };
const [ARMAGH, BELFAST] = Object.keys(PLACES) as [string, string];
const realTimeout = setTimeout;
const tick = (ms = 2) => new Promise((r) => realTimeout(r, ms));
// The pause before recording starts is real on Cloudflare and shortened here.
globalThis.setTimeout = ((f: () => void, ms?: number, ...a: unknown[]) => realTimeout(f, ms === 1_500 ? 8 : ms, ...a)) as typeof setTimeout;

const data = new Map<string, { value: string; ttl?: number; metadata?: unknown }>();
let failOn = "";
let failDelete = false;
let hideFromLists: (key: string) => boolean = () => false;
let hang = "";
const used = { get: 0, put: 0, delete: 0, list: 0 };
/** Storage as one request sees it: every call takes a moment, and none finishes once the request is over. */
function storeFor(request: { over: boolean }) {
  const step = async (key: string) => {
    await tick();
    if (request.over) await new Promise(() => {});
    if (hang && key.startsWith(hang)) await new Promise(() => {});
    if (failOn && key.startsWith(failOn)) throw new Error(`storage down for ${key}`);
  };
  return {
    async get(k: string, t?: unknown) { used.get++; await step(k); const v = data.get(k)?.value ?? null; return v !== null && (t === "json" || (t as { type?: string })?.type === "json") ? JSON.parse(v) : v; },
    async put(k: string, value: string, o?: { expirationTtl?: number; metadata?: unknown }) {
      used.put++;
      await step(k);
      assert.ok(JSON.stringify(o?.metadata ?? "").length <= 1024, "metadata over Cloudflare's limit");
      data.set(k, { value, ttl: o?.expirationTtl, metadata: o?.metadata });
    },
    async getWithMetadata(k: string) { used.get++; await step(k); const v = data.get(k); return { value: v?.value ?? null, metadata: v?.metadata ?? null }; },
    async delete(k: string) { used.delete++; await step(k); if (failDelete) throw new Error("down"); data.delete(k); },
    async list(o: { prefix?: string; limit?: number }) {
      used.list++;
      await step(o.prefix ?? "");
      const names = [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "") && !hideFromLists(k)).sort();
      const max = Math.min(o.limit ?? 1000, 1000);
      return { keys: names.slice(0, max).map((name) => ({ name, metadata: data.get(name)!.metadata })), list_complete: names.length <= max };
    },
  } as unknown as KVNamespace;
}
const always = storeFor({ over: false });
const ON = { QUOTE_MONITORING_ENABLED: "1", TRACKING_STORE: always, QUOTE_RECEIPT_SECRET: SECRET };
const checkQuoteMonitoring = (_: KVNamespace, at: number) => checkWith(ON, at);

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const r = new Request(input as RequestInfo, init), u = new URL(r.url);
  if (u.hostname.endsWith("googleapis.com")) {
    const b = r.method === "POST" ? ((await r.json()) as Record<string, string>) : {};
    const q = b.textQuery ?? b.input ?? u.searchParams.get("address") ?? "";
    const p = PLACES[q];
    if (!p) return Response.json({ places: [], results: [], status: "ZERO_RESULTS" });
    return Response.json({ places: [{ id: "x", formattedAddress: q, location: { latitude: p.lat, longitude: p.lng } }], results: [{ geometry: { location: p } }], status: "OK" });
  }
  if (u.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: 64_000, duration: 3_000 }] });
  throw new Error(`Unexpected request to ${u.host}`);
}) as typeof fetch;

const quoteBody = (extra: Record<string, unknown> = {}) => ({
  pickupAddress: ARMAGH, dropoffAddress: DUB.formattedAddress, returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-14", outboundTime: "10:00", returnDate: "", returnTime: "",
  passengers: 2, suitcases: 2, vehicleType: SALOON_VEHICLE, quoteProtocol: "optional-terminal-access-v4", ...extra,
});
type Rec = { at: string; fingerprint: string; liveAmountGbp: number };
const stored = (prefix: string) => [...data.entries()].filter(([k]) => k.startsWith(prefix));
const records = () => stored(NEW).map(([, v]) => v.metadata as Rec);
/** One request, ended the way Cloudflare ends it. `lost`: background work is thrown away, as on the live site today. */
async function customer(extra: Record<string, unknown> = {}, o: { headers?: Record<string, string>; lost?: boolean; off?: boolean } = {}) {
  const life = { over: false };
  const waits: Promise<unknown>[] = [];
  const env = { TRACKING_STORE: storeFor(life), GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER, QUOTE_MONITORING_ENABLED: o.off ? "0" : "1" };
  const request = new Request("https://worker.test/quote/calculate", { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk", ...o.headers }, body: JSON.stringify(quoteBody(extra)) });
  const response = await worker.fetch(request, env as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as never);
  const body = (await response.json()) as { ok: boolean; amount: number };
  const savedBeforeReply = records().length;
  if (!o.lost) await Promise.all(waits);
  life.over = true;
  return { status: response.status, body, savedBeforeReply, background: waits.length };
}
const reset = () => { data.clear(); failOn = ""; failDelete = false; hang = ""; hideFromLists = () => false; resetQuoteMonitoringMemory(); data.set("owner:pricing-settings", { value: JSON.stringify(defaultOwnerPricingSettings()) }); };
const quietly = async <T>(run: () => Promise<T>) => {
  const said: string[] = [];
  const [warn, error] = [console.warn, console.error];
  console.warn = console.error = (...a: unknown[]) => void said.push(a.join(" "));
  try { return { result: await run(), said }; } finally { console.warn = warn; console.error = error; }
};

const H = 3_600_000, T0 = Date.parse("2026-12-18T09:00:00Z");
const trip = (n: number) => ({ pickupLabel: `${n} Sample Street, Lisburn BT28 1AA`, dropoffLabel: "Belfast International Airport (BFS)", tripDate: `2027-01-${String(1 + (n % 28)).padStart(2, "0")}`, tripTime: `10:${String(Math.floor(n / 28) % 60).padStart(2, "0")}` });
const decision = (at: number) => ({ at: new Date(at).toISOString(), fingerprint: "full text", liveQuoted: true, liveAmountGbp: 50, availability: { available: true, reason: "AVAILABLE", alternatives: [], durationMinutes: 30, bufferMinutes: 10 }, smartReturn: { eligible: false, reason: "X", parentBookingId: "MAT-SECRET" }, customerFacingWouldChange: false }) as never;
/** A public price at a given time, with what became of its record. */
async function priced(at: number, n: number, fate: "recorded" | "fails" | "cut off" = "recorded", store = always, secret: string | undefined = SECRET, journey: Record<string, unknown> = {}) {
  const waits: Promise<unknown>[] = [];
  const life = { over: false };
  monitorPublicQuote(fate === "cut off" ? storeFor(life) : store, { waitUntil: (p) => void waits.push(p) }, { ...trip(n), ...journey }, async () => { if (fate === "fails") throw new Error("x"); life.over = fate === "cut off"; return decision(at); }, at, secret);
  if (fate === "cut off") { while (!life.over) await tick(); } else await Promise.all(waits);
}
/** The website's own message, sent as a separate request. */
const shown = async (at: number) => { resetQuoteMonitoringMemory(); const w: Promise<unknown>[] = []; noteWebsitePriceShown(ON, { waitUntil: (p) => void w.push(p) }, at); await Promise.all(w); };

let passed = 0;
const check = async (name: string, run: () => Promise<void>) => { reset(); await run(); passed++; console.log(`ok ${name}`); };

void (async () => {
  await check("every trip priced leaves one record, saved after the customer has their answer", async () => {
    for (let i = 1; i <= 5; i++) {
      const q = await customer({ outboundTime: `1${i}:00` });
      assert.deepEqual([q.status, q.savedBeforeReply, records().length], [200, i - 1, i]);
    }
    assert.equal(stored(OPEN).length, 0, "markers are cleared");
    for (const [, v] of stored(NEW)) assert.equal(v.ttl, KEEP_SECONDS);
  });

  await check("different trips priced together are all kept; one trip's vehicles and passenger counts make one record", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => customer({ outboundTime: `1${i}:30` })));
    assert.equal(records().length, 8);
    const before = used.get;
    const same = await Promise.all(Array.from({ length: 8 }, (_, i) => customer({ outboundTime: "20:00", vehicleType: i % 2 ? ESTATE_VEHICLE : SALOON_VEHICLE, passengers: 1 + (i % 4) })));
    assert.ok(same.every((q) => q.status === 200));
    assert.equal(same.filter((q) => q.background).length, 1, "the repeats start no background work");
    assert.equal(records().length, 9);
    assert.ok(used.get > before);
  });

  await check("one trip priced by many copies of the Worker at once is still one record and one of the day's trips; neighbours are kept apart", async () => {
    const copies = async (at: number, n: number, store = always) => {
      const runs: Promise<void>[] = [];
      for (let i = 0; i < 8; i++) { resetQuoteMonitoringMemory(); runs.push(priced(at, n, "recorded", store)); }
      await Promise.all(runs);
    };
    await copies(T0, 1);
    assert.deepEqual([records().length, stored(OPEN).length], [1, 0]);
    const spent = used.get + used.put;
    await copies(T0 + 60_000, 1);
    assert.equal(records().length, 1, "asked again a minute later");
    assert.equal(used.get + used.put - spent, 8, "a trip already recorded costs a marker, not another evaluation");

    // Storage that takes one write a second to a key, as Cloudflare's does: the others are refused, and nothing is lost.
    const last = new Map<string, number>();
    const strict = { ...always, async put(k: string, v: string, o?: never) { if (k.startsWith("smart-ops:") && last.has(k)) throw new Error("429"); last.set(k, 1); return always.put(k, v, o); } } as unknown as KVNamespace;
    const { said } = await quietly(() => copies(T0 + 2 * H, 1, strict));
    assert.ok(said.length > 0);
    assert.equal(records().length, 2);
    const q = await checkQuoteMonitoring(always, T0 + 3 * H);
    assert.deepEqual([q.lost, q.unchecked], [0, 0], "a refused copy is not a missing price");

    reset();
    const neighbours = Array.from({ length: 6 }, (_, i) => ({ ...trip(1), pickupLabel: `${i + 1} Sample Street, Lisburn BT28 1AA` }));
    const waits: Promise<unknown>[] = [];
    for (const t of neighbours) monitorPublicQuote(always, { waitUntil: (p) => void waits.push(p) }, t, async () => decision(T0), T0, SECRET);
    await Promise.all(waits);
    assert.equal(records().length, 6);
  });

  await check("no street, postcode, booking or customer is kept", async () => {
    await customer();
    await priced(T0, 7);
    const all = JSON.stringify(stored("smart-ops:").map(([k, v]) => [k, v.value, v.metadata]));
    assert.ok(!/sample|street|9AA|1AA|MAT-|armagh/i.test(all), all);
    assert.deepEqual(records().map((r) => r.fingerprint).sort(), ["BT28|BFS|2027-01-08|10:00|one-way|vehicle not given", "BT61|DUB|2027-01-14|10:00|one-way|Standard Saloon"]);
    assert.deepEqual(["12 Sample Street, Belfast BT4 1NT, UK", "Croke Park, Jones' Rd, Drumcondra, Dublin 3, Ireland", "Somewhere Cottage, Donegal", "Dublin Airport (DUB)"].map(quoteArea), ["BT4", "Dublin 3", "other", "DUB"]);
  });

  await check("only a visitor's own price counts, and only the server decides that", async () => {
    const owner = await customer({}, { headers: { "X-Owner-Key": OWNER } });
    assert.equal(owner.status, 200);
    const env = { TRACKING_STORE: always, GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test" };
    const inside = await handleQuoteCalculateRequest(new Request("https://internal.invalid/quote/calculate", { method: "POST", body: JSON.stringify(quoteBody({ dropoffAddress: BELFAST })) }), null, env as never);
    assert.equal(inside.status, 200);
    await tick(80);
    assert.equal(stored("smart-ops:shadow").length + stored("smart-ops:quote-").length, 0, "owner and in-Worker prices leave nothing at all");
    assert.notEqual((await customer({ passengers: 99 })).status, 200);
    assert.equal(records().length, 0, "a refused price isn't one");
    await customer({ synthetic: true, internal: true, comparison: true, monitoring: "off" }, { headers: { "X-Owner-Key": "wrong", "X-Comparison": "1" } });
    assert.equal(records().length, 1, "a visitor can't opt out");
  });

  await check("the price and answer are the same when recording works, fails or is thrown away", async () => {
    const strip = (b: unknown) => JSON.stringify(b, (k, v) => (/receipt|At$|Ms$|nonce|routeReused|source/i.test(k) ? undefined : v));
    const normal = await customer();
    for (const key of [NEW, OPEN, "smart-ops:state", "booking"]) {
      resetQuoteMonitoringMemory();
      failOn = key;
      const { result, said } = await quietly(() => customer());
      assert.deepEqual([result.status, strip(result.body)], [200, strip(normal.body)], key);
      for (const line of said.filter((x) => x.includes("quote_"))) assert.match(line, /^\{"event":"quote_(shadow|marker|limit)_failed","error":"Error"\}$/);
    }
    failOn = "";
    resetQuoteMonitoringMemory();
    assert.equal(strip((await customer({}, { lost: true })).body), strip(normal.body));
  });

  await check("a failed record is tried again by the next price, and leaves its marker", async () => {
    failOn = NEW;
    await quietly(() => customer());
    failOn = "";
    assert.deepEqual([records().length, stored(OPEN).length], [0, 1]);
    await customer({ passengers: 3 });
    assert.equal(records().length, 1);
  });

  await check("an hourly limit for each copy of the Worker, and the totals then say at least", async () => {
    await checkQuoteMonitoring(always, T0);
    for (let i = 0; i < RECORDS_PER_HOUR + 40; i++) await priced(T0 + 1000 + i, i);
    assert.equal(records().length, RECORDS_PER_HOUR);
    const busy = await checkQuoteMonitoring(always, T0 + H);
    assert.deepEqual([busy.status, busy.recorded, busy.atLeast], ["ok", RECORDS_PER_HOUR, true]);
    await priced(T0 + H + 1000, 999);
    assert.equal(records().length, RECORDS_PER_HOUR + 1, "starts again the next hour");
  });

  const state = async (at: number) => { const { result } = await quietly(() => checkQuoteMonitoring(always, at)); return result; };

  await check("one lost price, then 25 quiet hours: reported", async () => {
    assert.equal((await state(T0)).status, "no_activity");
    await shown(T0 + H); // shown, and everything in the background lost
    assert.equal((await state(T0 + H + 60_000)).status, "unconfirmed", "nothing recorded yet, so not called ok");
    assert.equal((await state(T0 + 2 * H)).status, "unconfirmed");
    for (let h = 3; h <= 25; h++) assert.equal((await state(T0 + h * H)).status, "unconfirmed", `${h}h`);
    assert.equal((await state(T0 + 26 * H)).status, "gap");
    assert.equal((await state(T0 + 100 * H)).status, "gap", "it doesn't fade on quiet days");
    await priced(T0 + 101 * H, 1);
    assert.equal((await state(T0 + 102 * H)).status, "ok", "clears when a public price is recorded");
  });

  await check("recording stopped on a busy site: the gap still ages, although prices keep being shown", async () => {
    await state(T0);
    for (let h = 1; h <= 26; h++) { await shown(T0 + h * H); await state(T0 + h * H + 40 * 60_000); }
    assert.equal((await state(T0 + 26.8 * H)).status, "gap");
  });

  await check("quiet with nothing shown is not called working, and old records prove nothing", async () => {
    data.set(OLD, { value: JSON.stringify([{ at: "2026-12-15T15:54:40.625Z", fingerprint: "old" }]) });
    const s = await state(T0);
    assert.deepEqual([s.status, s.recorded, s.lastRecordAt], ["no_activity", 0, null]);
    assert.equal((await state(T0 + 90 * H)).status, "no_activity");
  });

  // ------------------------------------------------ review of 17 Dec, finding 3: the watch starts at switch-on
  await check("finding 3: a price recorded, and one lost, before the first hourly check both count (mid ten minutes)", async () => {
    await priced(T0 + 7 * 60_000, 1); // 09:07, inside the 09:00–09:10 window
    await quietly(() => priced(T0 + 13 * 60_000, 2, "fails")); // 09:13: its marker carries 09:13, not 09:10
    const s = await state(T0 + 50 * 60_000);
    assert.equal(s.watchedSince, new Date(T0 + 7 * 60_000).toISOString(), "the watch began at the first thing seen");
    assert.deepEqual([s.status, s.recorded, s.lost], ["gap", 1, 1]);
  });

  await check("finding 3: a shown price with nothing recorded before the first check is not ignored", async () => {
    await shown(T0 + 5 * 60_000);
    assert.equal((await state(T0 + 50 * 60_000)).status, "unconfirmed");
    assert.equal((await state(T0 + 26 * H)).status, "gap");
  });

  await check("finding 3: switching off closes the watch; switching on starts a new one, and nothing old is counted or alerted again", async () => {
    await priced(T0 + 60_000, 1);
    await quietly(() => priced(T0 + 2 * 60_000, 2, "fails"));
    assert.equal((await state(T0 + H)).status, "gap");
    const off = await checkWith({ ...ON, QUOTE_MONITORING_ENABLED: "0" }, T0 + 2 * H);
    assert.equal(off.status, "off");
    assert.match(String(data.get(QUOTE_WATCH_KEY)?.value), /"off"/);
    const beforeOn = { ...used };
    assert.equal((await checkWith({ ...ON, QUOTE_MONITORING_ENABLED: "0" }, T0 + 3 * H)).status, "off");
    assert.equal(used.put, beforeOn.put, "nothing is written while it stays off");
    // On again: the first check sees only what came after the switch-off.
    assert.deepEqual([(await state(T0 + 5 * H)).status, (await state(T0 + 5 * H)).recorded], ["no_activity", 0]);
    await priced(T0 + 6 * H, 3);
    const s = await state(T0 + 7 * H);
    assert.deepEqual([s.status, s.recorded, s.lost], ["ok", 1, 0], "the old lost price isn't alerted on again");
    assert.equal(s.watchedSince, new Date(T0 + 5 * H).toISOString(), "the first check after switching on, as nothing came before it");
  });

  // ------------------------------------------------ finding 2: one record per journey, and only per journey
  await check("finding 2: the old 8-bit code merged different journeys; the keyed code never does", async () => {
    const { createHash } = await import("node:crypto");
    const old = (address: string) => createHash("sha256").update(`${address}|BFS|2027-01-14|10:00|one-way`).digest("hex").slice(0, 2);
    const addresses = Array.from({ length: 60 }, (_, i) => `${i + 1} Sample Road, Glengormley`); // no postcode: one "other" district
    const seen = new Map<string, string>();
    const pair = addresses.map((a) => [a, seen.get(old(a)) ?? (seen.set(old(a), a), null)] as const).find(([, b]) => b);
    assert.ok(pair, "two different journeys with the same old code");
    // The same journeys now, each priced by eight copies of the Worker at once, and all within one window.
    for (const address of addresses) {
      const runs: Promise<void>[] = [];
      for (let c = 0; c < 8; c++) { resetQuoteMonitoringMemory(); runs.push(priced(T0, 0, "recorded", always, SECRET, { pickupLabel: address, tripDate: "2027-01-14", tripTime: "10:00" })); }
      await Promise.all(runs);
    }
    assert.equal(records().length, 60, "60 journeys, 60 records");
    assert.ok(stored(NEW).every(([k]) => !/Sample|Glengormley/i.test(k)), "no address in a key");
    assert.equal(new Set(stored(NEW).map(([k]) => k.slice(-32))).size, 60);
  });

  await check("finding 2: without the signing secret nothing is combined, and the health says repeats are counted separately", async () => {
    for (let c = 0; c < 3; c++) { resetQuoteMonitoringMemory(); await priced(T0, 1, "recorded", always, ""); }
    assert.equal(records().length, 3, "each price its own sample");
    const s = await checkWith({ ...ON, QUOTE_RECEIPT_SECRET: undefined }, T0 + H);
    assert.equal(s.repeatsCombined, false);
    assert.match(quoteMonitoringLine(s), /counted separately/);
    assert.match(quoteMonitoringLine(s), /Samples only/);
  });

  // ------------------------------------------------ finding 1: no Smart Return money from unlike fares
  await check("finding 1: a real return and an Estate say Smart Return was not evaluated; the price is labelled", async () => {
    const back = await customer({ returnJourney: true, journeyMode: "return", returnDate: "2027-01-20", returnTime: "18:00" });
    const estate = await customer({ outboundTime: "12:00", vehicleType: ESTATE_VEHICLE });
    const saloon = await customer({ outboundTime: "15:00", dropoffAddress: BELFAST });
    const all = records() as unknown as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const ret = all.find((r) => /return, outward leg/.test(r.fingerprint))!;
    assert.equal(ret.liveAmountCovers, "whole return trip");
    assert.equal(ret.liveAmountGbp, back.body.amount);
    assert.deepEqual([ret.smartReturn.reason, ret.smartReturn.smartJourneyFareGbp, ret.smartReturn.savingGbp], ["SMART_RETURN_NOT_EVALUATED", null, 0]);
    const est = all.find((r) => /Estate/.test(r.fingerprint))!;
    assert.equal(est.smartReturn.reason, "SMART_RETURN_NOT_EVALUATED");
    assert.equal(est.liveAmountGbp, estate.body.amount);
    const plain = all.find((r) => r.fingerprint.includes("|15:00|"))!;
    assert.notEqual(plain.smartReturn.reason, "SMART_RETURN_NOT_EVALUATED", "a like-for-like one-way Saloon fare is evaluated");
    assert.equal(plain.liveAmountCovers, "one-way");
    assert.ok(saloon.body.amount > 0);
  });

  await check("review of 18 Dec: festive, special-date and event rates are not compared either; ordinary rates are", async () => {
    const settings = defaultOwnerPricingSettings();
    settings.evening = { ...settings.evening, enabled: true, surchargeRate: 0.14 };
    settings.christmas = { enabled: true, surchargeRate: 0.17, startMonthDay: "12-14", endMonthDay: "12-31" }; // any rate he chooses
    settings.specialDateFares = [
      { name: "Trial day", enabled: true, start: "2027-02-01T00:00", end: "2027-02-01T23:59", annual: false, direction: "all", venue: "", rate: 0.5 },
      { name: "Late show", enabled: true, start: "2027-02-02T00:00", end: "2027-02-02T23:59", annual: false, direction: "from", venue: "Armagh", rate: 0.3 },
    ];
    data.set("owner:pricing-settings", { value: JSON.stringify(settings) });
    await new Promise((r) => setTimeout(r, 10_500)); // the calculator keeps its settings for 10 seconds
    for (const [date, time] of [["2026-12-24", "10:00"], ["2027-02-01", "10:00"], ["2027-02-02", "23:00"], ["2027-01-20", "19:00"]]) await customer({ outboundDate: date, outboundTime: time });
    const all = records() as unknown as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const by = (date: string) => all.find((r) => r.fingerprint.includes(`|${date}|`))!.smartReturn.reason;
    assert.equal(by("2026-12-24"), "SMART_RETURN_NOT_EVALUATED", "Christmas rate");
    assert.equal(by("2027-02-01"), "SMART_RETURN_NOT_EVALUATED", "special date");
    assert.equal(by("2027-02-02"), "SMART_RETURN_NOT_EVALUATED", "event collection rate");
    assert.notEqual(by("2027-01-20"), "SMART_RETURN_NOT_EVALUATED", "the ordinary evening rate is compared");
  });

  await check("finding 1: only a fare whose own breakdown adds up is compared, and the airport costs go back on", () => {
    const one = { returnJourney: false, vehicle: SALOON_VEHICLE, amountGbp: 60, journeyFareGbp: 53, airportFixedCostsGbp: 7 };
    assert.deepEqual(smartReturnBasis(one), { journeyFareGbp: 53, airportFixedCostsGbp: 7 });
    for (const bad of [{ returnJourney: true }, { vehicle: ESTATE_VEHICLE }, { tollsGbp: 4 }, { specialPrice: true }, { journeyFareGbp: 50 }]) assert.equal(smartReturnBasis({ ...one, ...bad }), null, JSON.stringify(bad));
    const rec = { availability: { available: true }, customerFacingWouldChange: true, smartReturn: { eligible: true, reason: "SMART_RETURN_ELIGIBLE", smartJourneyFareGbp: 40, savingGbp: 13 } } as never;
    assert.equal((sampleSmartReturn(rec, { journeyFareGbp: 53, airportFixedCostsGbp: 7 }) as any).smartReturn.smartJourneyFareGbp, 47); // eslint-disable-line @typescript-eslint/no-explicit-any
    const none = sampleSmartReturn(rec, null) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    assert.deepEqual([none.smartReturn.reason, none.smartReturn.savingGbp, none.customerFacingWouldChange], ["SMART_RETURN_NOT_EVALUATED", 0, false]);
  });

  await check("losing some prices is reported within the hour, even while others are recorded", async () => {
    await state(T0);
    await priced(T0 + 1000, 1);
    await quietly(() => priced(T0 + 2000, 2, "fails"));
    await priced(T0 + 3000, 3, "cut off");
    await priced(T0 + 4000, 4);
    assert.equal((await state(T0 + 60_000)).status, "ok", "work still running isn't a loss");
    const s = await state(T0 + H);
    assert.deepEqual([s.status, s.recorded, s.lost, s.atLeast], ["gap", 2, 2, false]);
    assert.match(s.detail, /^2 prices worked out in the last day have no record/);
    const later = await state(T0 + 30 * H);
    assert.deepEqual([later.status, later.lost], ["ok", 2], "a day later it stops alerting and stays in the totals");
  });

  await check("a marker that could not be removed is not a loss", async () => {
    await state(T0);
    failDelete = true;
    await quietly(() => priced(T0 + 1000, 1));
    failDelete = false;
    assert.equal(stored(OPEN).length, 1);
    const s = await state(T0 + H);
    assert.deepEqual([s.status, s.recorded, s.lost], ["ok", 1, 0]);
  });

  await check("an owner's price during an outage clears nothing", async () => {
    const now = Date.now();
    await state(now - 30 * H);
    await shown(now - 26 * H);
    await state(now - 25 * H);
    await customer({}, { headers: { "X-Owner-Key": OWNER } });
    assert.equal((await state(now)).status, "gap");
  });

  await check("the website's message counts whether or not the lead is new or its email is sent; a bot's doesn't", async () => {
    let lastLead: Response | undefined, lastMs = 0;
    const lead = async (extra: Record<string, unknown> = {}, env: Record<string, unknown> = {}) => {
      data.delete(QUOTE_SHOWN_KEY);
      resetQuoteMonitoringMemory();
      const body = { kind: "quote", fingerprint: "txn:00000000-0000-4000-8000-000000000001", quoteTransactionId: "00000000-0000-4000-8000-000000000001", tripLabel: "One way", pickupLabel: ARMAGH, dropoffLabel: "Dublin Airport", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE, estimatedPrice: "£150", source: "website", ...extra };
      const waits: Promise<unknown>[] = [];
      const started = performance.now();
      await quietly(async () => { lastLead = await worker.fetch(new Request("https://worker.test/quote-leads", { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(body) }), { ...ON, ...env } as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as never); });
      lastMs = performance.now() - started;
      await (hang ? tick(30) : Promise.all(waits));
      return data.has(QUOTE_SHOWN_KEY);
    };
    assert.equal(await lead(), true, "new, with no email service at all");
    assert.equal(await lead(), true, "the same quote again");
    assert.equal(await lead({ source: "bot" }), false);
    assert.equal(await lead({ estimatedPrice: "Personal quote" }), false, "no price was shown");
    // The enquiry itself never waits: the same answer with this storage key working, failing, hanging or switched off.
    await lead();
    const normal = [lastLead!.status, await lastLead!.text()];
    for (const how of ["fails", "hangs", "off"]) {
      failOn = how === "fails" ? QUOTE_SHOWN_KEY : "";
      hang = how === "hangs" ? QUOTE_SHOWN_KEY : "";
      assert.equal(await lead({}, how === "off" ? { QUOTE_MONITORING_ENABLED: "0" } : {}), false);
      assert.deepEqual([lastLead!.status, await lastLead!.text()], normal, how);
      assert.ok(lastMs < 1_000, `${how}: ${lastMs}`);
    }
    failOn = hang = "";
  });

  await check("storage that can't be read is 'unknown', never healthy, and recovers", async () => {
    await state(T0);
    await priced(T0 + 1000, 1);
    for (const key of [NEW, OPEN, QUOTE_SHOWN_KEY, "smart-ops:quote-watch", "smart-ops:quote-limited:"]) {
      failOn = key;
      assert.deepEqual(Object.keys(await state(T0 + H)).sort(), ["detail", "status"], "no counts are claimed");
      assert.equal((await state(T0 + H)).status, "unknown", key);
    }
    failOn = "";
    assert.equal((await state(T0 + H)).status, "ok");
  });

  const put = (prefix: string, at: number, id: string, metadata?: unknown) => data.set(`${prefix}${String(9_999_999_999_999 - at).padStart(13, "0")}:${id}`, { value: "", metadata });

  await check("a partial or lagging list never makes a loss: each marker's own record is looked up", async () => {
    await state(T0);
    for (let i = 0; i < 1_005; i++) put(NEW, T0 + i * 1000, `r${i}`, { at: new Date(T0 + i * 1000).toISOString() });
    // Markers that could not be removed: one for a record past the first 1,000, one for a record the list doesn't show yet.
    put(OPEN, T0 + 1000, "r1");
    put(OPEN, T0 + 900_000, "r900");
    hideFromLists = (k) => k.endsWith(":r900");
    let s = await state(T0 + H);
    assert.deepEqual([s.status, s.recorded, s.lost, s.unchecked, s.atLeast, s.nothingMissing], ["ok", 1000, 0, 0, true, false]);
    // A record that really is missing is still found among them, even with the same random ending as another.
    put(OPEN, T0 + 2500, "r1");
    s = await state(T0 + H);
    assert.deepEqual([s.status, s.lost], ["gap", 1]);
  });

  await check("too many markers to look up: the rest are 'not checked', not lost", async () => {
    await state(T0);
    await priced(T0 + 500, 1);
    const n = LOOKUPS_PER_CHECK + 25;
    hideFromLists = (k) => k.startsWith(NEW) && k.includes(":r");
    for (let i = 0; i < n; i++) { put(OPEN, T0 + 1000 + i, `r${i}`); put(NEW, T0 + 1000 + i, `r${i}`, { at: new Date(T0 + 1000 + i).toISOString() }); }
    const before = used.get;
    const s = await state(T0 + H);
    assert.deepEqual([s.status, s.lost, s.unchecked, s.nothingMissing], ["ok", 0, 25, false]);
    assert.ok(used.get - before <= LOOKUPS_PER_CHECK + 2);
    assert.match(quoteMonitoringLine(s), /0 missing, 25 not checked/);
  });

  await check("a daily limit for the whole account, noted, with the customer unaffected", async () => {
    await state(T0);
    for (let i = 0; i < TRIPS_PER_DAY + 20; i++) { if (i % 10 === 0) resetQuoteMonitoringMemory(); await priced(T0 + i * 1000, i); } // many copies of the Worker
    assert.deepEqual([records().length, stored(OPEN).length], [TRIPS_PER_DAY, 0]);
    const s = await state(T0 + H);
    assert.deepEqual([s.status, s.lost, s.atLeast, s.nothingMissing], ["ok", 0, true, false]);
    const then = { ...used };
    for (let i = 0; i < 50; i++) await priced(T0 + 500_000 + i, 5000 + i);
    assert.ok(used.put + used.list + used.delete - then.put - then.list - then.delete <= 5, "a full day costs almost nothing more");
    await priced(T0 + 24 * H, 9999);
    assert.equal(records().length, TRIPS_PER_DAY + 1, "starts again the next day");
  });

  await check("failing to count the day still records", async () => {
    let lists = 0;
    const flaky = new Proxy(always, { get: (t, k) => (k === "list" ? async () => { lists++; throw new Error("down"); } : (t as never as Record<PropertyKey, unknown>)[k]) });
    await quietly(() => priced(T0, 1, "recorded", flaky));
    assert.deepEqual([lists, records().length, stored(OPEN).length], [2, 1, 0]);
  });

  await check("a return and a one-way at the same time are separate samples, each labelled", async () => {
    await customer();
    await customer({ returnJourney: true, journeyMode: "return", returnDate: "2027-01-18", returnTime: "08:00" });
    await customer({ returnJourney: true, journeyMode: "return", returnDate: "2027-01-19", returnTime: "08:00" });
    await customer({ returnJourney: true, journeyMode: "return", returnDate: "2027-01-19", returnTime: "08:00", passengers: 3 });
    assert.deepEqual(records().map((r) => r.fingerprint.split("|")[4]).sort(), ["one-way", "return, outward leg", "return, outward leg"]);
  });

  await check("switched off: nothing is written or read for it, and prices and booking checks are the same", async () => {
    const on = await customer();
    reset();
    const off = await customer({}, { off: true });
    assert.deepEqual([off.status, off.body.amount, off.background], [200, on.body.amount, 0]);
    assert.equal(stored("smart-ops:shadow").length + stored("smart-ops:quote-").length, 0);
    const before = { ...used };
    assert.deepEqual(await checkWith({ ...ON, QUOTE_MONITORING_ENABLED: "0" }, T0), { status: "off", detail: "Switched off." });
    // The hourly check reads one small note, and writes it once to close the watch (finding 3). Nothing else.
    assert.deepEqual([used.get - before.get, used.put - before.put, used.list - before.list, used.delete - before.delete], [1, 1, 0, 0]);
    await checkWith({ ...ON, QUOTE_MONITORING_ENABLED: "0" }, T0 + H);
    assert.deepEqual([used.get - before.get, used.put - before.put], [2, 1], "after that, one read an hour");
    const report = compareBookingsWithLedger({ nowMs: T0, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [], ledger: [], acceptedDrivers: new Map(), quoteMonitoring: { status: "off", detail: "Switched off." } });
    assert.match(summaryEmail(report).subject, /all normal/);
    assert.match(summaryEmail(report).body, /Quote monitoring: Switched off\./);
  });

  await check("known limit: a loss soon after a record is hidden until the next price", async () => {
    await state(T0);
    await priced(T0 + 1000, 1);
    await shown(T0 + 1000 + ANSWERED_MS - 60_000); // its own background work was lost
    assert.equal((await state(T0 + 40 * H)).status, "ok");
    await shown(T0 + 41 * H);
    await state(T0 + 42 * H);
    assert.equal((await state(T0 + 66 * H)).status, "gap");
  });

  await check("the dashboard list shows the newest 40, then the old list, which is never rewritten", async () => {
    const old = JSON.stringify([{ at: "2026-12-15T15:54:40.625Z", fingerprint: "old" }]);
    data.set(OLD, { value: old });
    for (let i = 0; i < 39; i++) await priced(T0 + i * 1000, i);
    let list = await listSmartShadowRecords(always);
    assert.deepEqual([list.length, list[0]!.at, list[39]!.fingerprint], [40, new Date(T0 + 38_000).toISOString(), "old"]);
    await priced(T0 + 60_000, 100);
    list = await listSmartShadowRecords(always);
    assert.deepEqual([list.length, list.some((r) => r.fingerprint === "old")], [40, false]);
    assert.equal(data.get(OLD)!.value, old);
  });

  await check("the hourly run and daily email: bookings are checked either way, and 'not known' is never 'all normal'", async () => {
    const env = { TRACKING_STORE: always, QUOTE_MONITORING_ENABLED: "1", SMART_JOURNEY_SELF_CHECK: "1", BOOKING_RESERVATIONS_MODE: "shadow", BOOKING_RESERVATIONS: { idFromName: () => "id", get: () => ({ fetch: async () => Response.json({ ok: true, reservations: [] }) }) } };
    const run = async (at: number) => { await quietly(() => scheduledSmartJourneySelfCheck(env as never, new Date(at))); return JSON.parse(data.get(SELF_CHECK_LAST_KEY)!.value) as SelfCheckReport; };
    assert.deepEqual([(await run(T0)).quoteMonitoring!.status], ["no_activity"]);
    await shown(T0 + H);
    const gap = await run(T0 + 2 * H).then(() => run(T0 + 27 * H));
    assert.deepEqual([gap.ok, gap.issues.map((i) => i.type)], [false, ["quote_monitoring"]]);
    failOn = NEW;
    const unread = await run(T0 + 28 * H);
    assert.deepEqual([unread.ranAt, unread.ok, unread.issues, unread.quoteMonitoring!.status], [new Date(T0 + 28 * H).toISOString(), true, [], "unknown"]);
    assert.match(summaryEmail(unread).subject, /bookings normal, quote monitoring not confirmed/);
    assert.ok(!/all normal/i.test(summaryEmail(unread).subject + summaryEmail(unread).body));
    const well = compareBookingsWithLedger({ nowMs: T0, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [], ledger: [], acceptedDrivers: new Map(), quoteMonitoring: { status: "ok", detail: "Recording is working: last sample 18 Dec, 10:00.", watchedSince: new Date(T0).toISOString(), recorded: 5, lost: 0, unchecked: 0, atLeast: false, nothingMissing: true, repeatsCombined: true } });
    assert.match(summaryEmail(well).subject, /all normal/);
    assert.match(summaryEmail(well).body, /Since 18 Dec, 09:00 \(14 days at most\): 5 samples recorded, 0 missing\. Samples only: this does not show that every journey was covered\./);
    for (const q of [{ status: "no_activity" }, { status: "ok", atLeast: true, nothingMissing: false }, { status: "ok", lost: 1, nothingMissing: false }, { status: "ok", unchecked: 3, nothingMissing: false }, { status: "unconfirmed", nothingMissing: true }] as const)
      assert.ok(!/all normal/i.test(summaryEmail({ ...well, quoteMonitoring: { ...well.quoteMonitoring!, ...q } }).subject), JSON.stringify(q));
  });

  await check("storage used for one trip, with a busy diary", async () => {
    resetQuoteMonitoringMemory();
    await customer(); // warm settings
    const price = { ...used };
    await customer({ outboundTime: "18:00" }, { headers: { "X-Owner-Key": OWNER } });
    const base = { get: used.get - price.get, put: used.put - price.put };
    const then = { ...used };
    await customer({ outboundTime: "19:00" });
    const cost = { reads: used.get - then.get - base.get, writes: used.put - then.put - base.put, deletes: used.delete - then.delete, lists: used.list - then.list };
    console.log(`   one trip recorded: ${JSON.stringify(cost)} (empty diary; one more read for each booking within 3 days)`);
    assert.deepEqual([cost.writes, cost.deletes, cost.lists], [2, 1, 2]);
    assert.ok(cost.reads <= 20, String(cost.reads));
  });

  console.log(`${passed} checks passed`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
