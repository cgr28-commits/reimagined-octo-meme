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
import { checkQuoteMonitoring, KEEP_SECONDS, monitorPublicQuote, noteWebsitePriceShown, QUOTE_SHOWN_KEY, quoteArea, RECORDS_PER_HOUR, resetQuoteMonitoringMemory } from "../workers/addresses/src/quote-monitoring";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { compareBookingsWithLedger, SELF_CHECK_LAST_KEY, summaryEmail, type SelfCheckReport } from "../workers/addresses/src/smart-journey-self-check";
import { scheduledSmartJourneySelfCheck } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { listSmartShadowRecords } from "../workers/addresses/src/smart-ops-store";

const OLD = "smart-ops:shadow-log", NEW = "smart-ops:shadow:", OPEN = "smart-ops:quote-open:";
const OWNER = "owner-key-123456";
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
const used = { get: 0, put: 0, delete: 0, list: 0 };
/** Storage as one request sees it: every call takes a moment, and none finishes once the request is over. */
function storeFor(request: { over: boolean }) {
  const step = async (key: string) => {
    await tick();
    if (request.over) await new Promise(() => {});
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
    async delete(k: string) { used.delete++; await step(k); if (failDelete) throw new Error("down"); data.delete(k); },
    async list(o: { prefix?: string; limit?: number }) {
      used.list++;
      await step(o.prefix ?? "");
      const names = [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort();
      const max = Math.min(o.limit ?? 1000, 1000);
      return { keys: names.slice(0, max).map((name) => ({ name, metadata: data.get(name)!.metadata })), list_complete: names.length <= max };
    },
  } as unknown as KVNamespace;
}
const always = storeFor({ over: false });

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
async function customer(extra: Record<string, unknown> = {}, o: { headers?: Record<string, string>; lost?: boolean } = {}) {
  const life = { over: false };
  const waits: Promise<unknown>[] = [];
  const env = { TRACKING_STORE: storeFor(life), GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test", OWNER_ACCESS_KEY: OWNER };
  const request = new Request("https://worker.test/quote/calculate", { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk", ...o.headers }, body: JSON.stringify(quoteBody(extra)) });
  const response = await worker.fetch(request, env as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as never);
  const body = (await response.json()) as { ok: boolean; amount: number };
  const savedBeforeReply = records().length;
  if (!o.lost) await Promise.all(waits);
  life.over = true;
  return { status: response.status, body, savedBeforeReply, background: waits.length };
}
const reset = () => { data.clear(); failOn = ""; failDelete = false; resetQuoteMonitoringMemory(); data.set("owner:pricing-settings", { value: JSON.stringify(defaultOwnerPricingSettings()) }); };
const quietly = async <T>(run: () => Promise<T>) => {
  const said: string[] = [];
  const [warn, error] = [console.warn, console.error];
  console.warn = console.error = (...a: unknown[]) => void said.push(a.join(" "));
  try { return { result: await run(), said }; } finally { console.warn = warn; console.error = error; }
};

const H = 3_600_000, T0 = Date.parse("2026-12-18T09:00:00Z");
const trip = (n: number) => ({ pickupLabel: `${n} Sample Street, Lisburn BT28 1AA`, dropoffLabel: "Belfast International Airport (BFS)", tripDate: "2027-01-14", tripTime: "10:00" });
const decision = (at: number) => ({ at: new Date(at).toISOString(), fingerprint: "full text", liveQuoted: true, liveAmountGbp: 50, availability: { available: true, reason: "AVAILABLE", alternatives: [], durationMinutes: 30, bufferMinutes: 10 }, smartReturn: { eligible: false, reason: "X", parentBookingId: "MAT-SECRET" }, customerFacingWouldChange: false }) as never;
/** A public price at a given time, with what became of its record. */
async function priced(at: number, n: number, fate: "recorded" | "fails" | "cut off" = "recorded", store = always) {
  const waits: Promise<unknown>[] = [];
  const life = { over: false };
  monitorPublicQuote(fate === "cut off" ? storeFor(life) : store, { waitUntil: (p) => void waits.push(p) }, trip(n), async () => { if (fate === "fails") throw new Error("x"); return decision(at); }, at);
  if (fate === "cut off") { await tick(5); life.over = true; } else await Promise.all(waits);
}
/** The website's own message, sent as a separate request. */
const shown = (at: number) => { resetQuoteMonitoringMemory(); return noteWebsitePriceShown(always, at); };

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

  await check("no street, postcode, booking or customer is kept", async () => {
    await customer();
    await priced(T0, 7);
    const all = JSON.stringify(stored("smart-ops:").map(([k, v]) => [k, v.value, v.metadata]));
    assert.ok(!/sample|street|9AA|1AA|MAT-|armagh/i.test(all), all);
    assert.deepEqual(records().map((r) => r.fingerprint).sort(), ["BT28|BFS|2027-01-14|10:00", "BT61|DUB|2027-01-14|10:00"]);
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
      for (const line of said.filter((x) => x.includes("quote_"))) assert.match(line, /^\{"event":"quote_(shadow|marker)_failed","error":"Error"\}$/);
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
    data.set(QUOTE_SHOWN_KEY, { value: new Date(T0 - 5 * H).toISOString() });
    const s = await state(T0);
    assert.deepEqual([s.status, s.recorded, s.lastRecordAt], ["no_activity", 0, null]);
    assert.equal((await state(T0 + 90 * H)).status, "no_activity");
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
    assert.match(s.detail, /^2 prices shown in the last day were not recorded/);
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
    const lead = async (extra: Record<string, unknown> = {}) => {
      data.delete(QUOTE_SHOWN_KEY);
      resetQuoteMonitoringMemory();
      const body = { kind: "quote", fingerprint: "txn:00000000-0000-4000-8000-000000000001", quoteTransactionId: "00000000-0000-4000-8000-000000000001", tripLabel: "One way", pickupLabel: ARMAGH, dropoffLabel: "Dublin Airport", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE, estimatedPrice: "£150", source: "website", ...extra };
      await quietly(() => worker.fetch(new Request("https://worker.test/quote-leads", { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(body) }), { TRACKING_STORE: always } as never, { waitUntil() {}, passThroughOnException() {} } as never));
      return data.has(QUOTE_SHOWN_KEY);
    };
    assert.equal(await lead(), true, "new, with no email service at all");
    assert.equal(await lead(), true, "the same quote again");
    assert.equal(await lead({ source: "bot" }), false);
    assert.equal(await lead({ estimatedPrice: "Personal quote" }), false, "no price was shown");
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

  await check("more records than one list returns: at least, and the newest are used", async () => {
    await state(T0);
    for (let i = 0; i < 1005; i++) { resetQuoteMonitoringMemory(); data.set(`${NEW}${String(9_999_999_999_999 - (T0 + i * 1000)).padStart(13, "0")}:${i}`, { value: "", metadata: { at: new Date(T0 + i * 1000).toISOString() } }); }
    const s = await state(T0 + H);
    assert.deepEqual([s.recorded, s.atLeast, s.lastRecordAt], [1000, true, new Date(T0 + 1004 * 1000).toISOString()]);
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
    const env = { TRACKING_STORE: always, SMART_JOURNEY_SELF_CHECK: "1", BOOKING_RESERVATIONS_MODE: "shadow", BOOKING_RESERVATIONS: { idFromName: () => "id", get: () => ({ fetch: async () => Response.json({ ok: true, reservations: [] }) }) } };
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
    const well = compareBookingsWithLedger({ nowMs: T0, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [], ledger: [], acceptedDrivers: new Map(), quoteMonitoring: { status: "ok", detail: "Website prices are being recorded.", watchedSince: new Date(T0).toISOString(), recorded: 5, lost: 1, atLeast: true } });
    assert.match(summaryEmail(well).subject, /all normal/);
    assert.match(summaryEmail(well).body, /Recorded at least 5, not recorded at least 1 since/);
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
    assert.deepEqual([cost.writes, cost.deletes, cost.lists], [2, 1, 0]);
    assert.ok(cost.reads <= 20, String(cost.reads));
  });

  console.log(`${passed} checks passed`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
