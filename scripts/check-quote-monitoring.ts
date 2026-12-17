/**
 * Watch-only quote monitoring: every price a customer is shown is recorded, even when several arrive together.
 * The real Worker with made-up places, routes and storage. As on Cloudflare, storage stops answering once the
 * reply has gone out, unless the work was handed to waitUntil. No network.
 *   npx tsx scripts/check-quote-monitoring.ts
 */
import assert from "node:assert/strict";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { compareBookingsWithLedger, SELF_CHECK_LAST_KEY, SELF_CHECK_QUOTES_SINCE_KEY, type SelfCheckInputs } from "../workers/addresses/src/smart-journey-self-check";
import { scheduledSmartJourneySelfCheck } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { appendSmartShadowRecord, lastSmartShadowAt, listSmartShadowRecords } from "../workers/addresses/src/smart-ops-store";

const OLD = "smart-ops:shadow-log", NEW = "smart-ops:shadow:";
const DUB = SERVED_AIRPORTS.find((a) => a.code === "DUB")!;
const PLACES: Record<string, { lat: number; lng: number }> = { "12 Sample Street, Armagh BT61 9AA, UK": { lat: 54.3503, lng: -6.6528 }, "12 Sample Street, Belfast BT4 1NT, UK": { lat: 54.6063, lng: -5.8711 } };
const [ARMAGH, BELFAST] = Object.keys(PLACES) as [string, string];
const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

const data = new Map<string, { value: string; ttl?: number }>();
let failOn = "";
/** Storage as one request sees it: every call takes a moment, and none finishes once the request is over. */
function storeFor(request: { over: boolean }) {
  const step = async (key: string) => {
    await tick();
    if (request.over) await new Promise(() => {});
    if (failOn && key.startsWith(failOn)) throw new Error(`storage down for ${key}`);
  };
  return {
    async get(k: string, t?: unknown) { await step(k); const v = data.get(k)?.value ?? null; return v !== null && (t === "json" || (t as { type?: string })?.type === "json") ? JSON.parse(v) : v; },
    async put(k: string, value: string, o?: { expirationTtl?: number }) { await step(k); data.set(k, { value, ttl: o?.expirationTtl }); },
    async delete(k: string) { await step(k); data.delete(k); },
    async list(o: { prefix?: string; limit?: number }) { await step(o.prefix ?? ""); return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort().slice(0, o.limit ?? 1000).map((name) => ({ name })), list_complete: true }; },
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
/** One customer request, ended the way Cloudflare ends it. */
async function customer(extra: Record<string, unknown> = {}) {
  const life = { over: false };
  const waits: Promise<unknown>[] = [];
  const env = { TRACKING_STORE: storeFor(life), GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test" };
  const request = new Request("https://worker.test/quote/calculate", { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(quoteBody(extra)) });
  const response = await worker.fetch(request, env as never, { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as never);
  const body = (await response.json()) as { ok: boolean; amount: number };
  const savedBeforeReply = records().length;
  await Promise.all(waits);
  life.over = true;
  return { status: response.status, body, savedBeforeReply };
}
const records = () => [...data.entries()].filter(([k]) => k.startsWith(NEW)).map(([k, v]) => ({ k, ttl: v.ttl, r: JSON.parse(v.value) as { at: string; fingerprint: string; liveAmountGbp: number } }));
const reset = () => { data.clear(); failOn = ""; data.set("owner:pricing-settings", { value: JSON.stringify(defaultOwnerPricingSettings()) }); };

let passed = 0;
const check = async (name: string, run: () => Promise<void>) => { reset(); await run(); passed++; console.log(`ok ${name}`); };

void (async () => {
  await check("every price shown leaves one record, saved after the customer has their answer", async () => {
    for (let i = 1; i <= 5; i++) {
      const q = await customer({ outboundTime: `1${i}:00` });
      assert.equal(q.status, 200);
      assert.equal(q.savedBeforeReply, i - 1, "the customer never waits for it");
      assert.equal(records().length, i);
    }
    const one = records()[0]!;
    assert.equal(one.ttl, 60 * 86_400);
    assert.match(one.r.fingerprint, /armagh/);
  });

  await check("eight prices at the same moment leave eight records", async () => {
    const shown = await Promise.all(Array.from({ length: 8 }, (_, i) => customer({ vehicleType: i % 2 ? ESTATE_VEHICLE : SALOON_VEHICLE, passengers: 1 + (i % 4) })));
    assert.equal(records().length, 8);
    assert.deepEqual(records().map((x) => x.r.liveAmountGbp).sort(), shown.map((x) => x.body.amount).sort());
    const list = await listSmartShadowRecords(always);
    assert.equal(list.length, 8);
  });

  await check("the price is the same whether recording works or fails, and a failure is logged without details", async () => {
    const normal = await customer();
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    failOn = NEW;
    const failing = await customer();
    console.warn = warn;
    failOn = "";
    assert.deepEqual([failing.status, failing.body.amount], [200, normal.body.amount]);
    const mine = warnings.filter((w) => w.includes("quote_shadow_failed"));
    assert.deepEqual(mine, ['{"event":"quote_shadow_failed","error":"Error"}'], "no address, booking or storage key");
  });

  await check("refused prices and calls without a request of their own are as before", async () => {
    assert.notEqual((await customer({ passengers: 99 })).status, 200);
    assert.equal(records().length, 0);
    const env = { TRACKING_STORE: always, GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test" };
    const r = await handleQuoteCalculateRequest(new Request("https://internal.invalid/quote/calculate", { method: "POST", body: JSON.stringify(quoteBody({ dropoffAddress: BELFAST })) }), null, env as never);
    assert.equal(r.status, 200, "an in-process call has no waitUntil and still works");
    await tick(150); // let its record finish
  });

  await check("the list shows the newest 40, with the old list kept and never rewritten", async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 11, 17, 10, i)).toISOString();
    const old = [{ at: "2026-12-15T15:54:40.625Z", fingerprint: "old" }, { at: "2026-12-14T10:00:00.000Z", fingerprint: "older" }];
    data.set(OLD, { value: JSON.stringify(old) });
    assert.equal(await lastSmartShadowAt(always), old[0]!.at);
    for (let i = 0; i < 39; i++) await appendSmartShadowRecord(always, { at: at(i), fingerprint: String(i) } as never);
    let list = await listSmartShadowRecords(always);
    assert.deepEqual([list.length, list[0]!.fingerprint, list[38]!.fingerprint, list[39]!.fingerprint], [40, "38", "0", "old"]);
    for (let i = 39; i < 45; i++) await appendSmartShadowRecord(always, { at: at(i), fingerprint: String(i) } as never);
    list = await listSmartShadowRecords(always);
    assert.deepEqual([list.length, list[0]!.fingerprint, list[39]!.fingerprint], [40, "44", "5"]);
    assert.equal(await lastSmartShadowAt(always), at(44));
    assert.equal(data.get(OLD)!.value, JSON.stringify(old));
    assert.equal(records().length, 45, "nothing is deleted");
  });

  await check("the hourly check reports recording that has stopped, once, and not a gap from before it started watching", async () => {
    const H = 3_600_000, now = Date.parse("2026-12-20T12:00:00Z"), iso = (h: number) => new Date(now - h * H).toISOString();
    const report = (quoteMonitoring: SelfCheckInputs["quoteMonitoring"]) =>
      compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [], ledger: [], acceptedDrivers: new Map(), quoteMonitoring }).issues;
    assert.deepEqual(report(undefined), []);
    assert.deepEqual(report({ lastQuoteAt: null, lastRecordAt: null, watchedSince: iso(90) }), [], "no customers, nothing to record");
    assert.deepEqual(report({ lastQuoteAt: iso(1), lastRecordAt: iso(1), watchedSince: iso(90) }), []);
    assert.deepEqual(report({ lastQuoteAt: iso(1), lastRecordAt: iso(24), watchedSince: iso(90) }), [], "under a day apart");
    assert.deepEqual(report({ lastQuoteAt: iso(1), lastRecordAt: iso(120), watchedSince: iso(3) }), [], "only just started watching");
    const stopped = report({ lastQuoteAt: iso(1), lastRecordAt: iso(48), watchedSince: iso(90) });
    assert.deepEqual(stopped.map((i) => i.type), ["quote_monitoring"]);
    assert.equal(stopped[0]!.key, report({ lastQuoteAt: iso(0), lastRecordAt: iso(48), watchedSince: iso(90) })[0]!.key, "the same gap is one alert, not one an hour");
    assert.match(report({ lastQuoteAt: iso(1), lastRecordAt: null, watchedSince: iso(90) })[0]!.detail, /no quote has ever been recorded/);
  });

  await check("the scheduled run reads it all, and a fault there never stops the booking checks", async () => {
    const counter = new Map<string, string>([["quote_leads_last_at", "2026-12-18T09:00:00.000Z"]]);
    const env = {
      TRACKING_STORE: always, SMART_JOURNEY_SELF_CHECK: "1", BOOKING_RESERVATIONS_MODE: "shadow",
      BOOKING_COUNTER: { get: async (k: string) => { if (failOn === "counter") throw new Error("down"); return counter.get(k) ?? null; } },
      BOOKING_RESERVATIONS: { idFromName: () => "id", get: () => ({ fetch: async () => Response.json({ ok: true, reservations: [] }) }) },
    };
    const run = async (at: string) => {
      await scheduledSmartJourneySelfCheck(env as never, new Date(at));
      return (JSON.parse(data.get(SELF_CHECK_LAST_KEY)!.value) as { ranAt: string; issues: Array<{ type: string }> });
    };
    const log = console.warn, err = console.error;
    console.warn = () => {};
    const first = await run("2026-12-18T09:30:00Z");
    assert.equal(data.get(SELF_CHECK_QUOTES_SINCE_KEY)!.value, "2026-12-18T09:30:00.000Z");
    assert.deepEqual(first.issues.map((i) => i.type), []);
    counter.set("quote_leads_last_at", "2026-12-20T11:00:00.000Z");
    assert.deepEqual((await run("2026-12-20T12:30:00Z")).issues.map((i) => i.type), ["quote_monitoring"]);
    await appendSmartShadowRecord(always, { at: "2026-12-20T11:00:01.000Z", fingerprint: "x" } as never);
    assert.deepEqual((await run("2026-12-20T13:30:00Z")).issues, [], "clears as soon as quotes are recorded again");
    failOn = "counter";
    const faulty = await run("2026-12-20T14:30:00Z");
    assert.deepEqual([faulty.ranAt, faulty.issues], ["2026-12-20T14:30:00.000Z", []]);
    console.warn = log; console.error = err;
  });

  console.log(`${passed} checks passed`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
