/**
 * Private count of quotes and payments where the drive-to-pickup charge could not be worked out.
 * Made-up settings, places and routes; no network. Run: npx tsx scripts/check-drive-charge-monitor.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { readDriveChargeMisses, recordDriveChargeMiss } from "../workers/addresses/src/drive-charge-monitor";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { handleQuoteStatsRequest } from "../workers/addresses/src/quote-stats";

const POINTS: Record<string, [number, number]> = { cityhall: [54.5966, -5.9301], dublin: [53.4264, -6.2499], armagh: [54.3503, -6.6528], bfs: [54.6575, -6.2158] };
let homeDown = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
  const id = /\/v1\/places\/(\w+)/.exec(url)?.[1];
  if (id) return Response.json({ id, location: { latitude: POINTS[id]![0], longitude: POINTS[id]![1] } });
  if (url.includes("/route/v1/driving/")) {
    const [a, b] = url.split("/driving/")[1]!.split("?")[0]!.split(";").map((p) => p.split(",").map(Number));
    if (homeDown && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 64) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
  }
  throw new Error(`unexpected call ${url}`);
}) as typeof fetch;

type Entry = { value: string; metadata?: unknown; ttl?: number };
const data = new Map<string, Entry>();
let broken = false;
const kv = {
  async get(k: string, t?: unknown) { const v = data.get(k)?.value ?? null; return v !== null && (t === "json" || (t as { type?: string })?.type === "json") ? JSON.parse(v) : v; },
  async put(k: string, value: string, o?: { metadata?: unknown; expirationTtl?: number }) { if (broken && k.startsWith("drive-charge")) throw new Error("down"); data.set(k, { value, metadata: o?.metadata, ttl: o?.expirationTtl }); },
  async delete(k: string) { data.delete(k); },
  async list(o: { prefix?: string; limit?: number }) {
    if (broken) throw new Error("down");
    const names = [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort();
    return { keys: names.slice(0, o.limit ?? 1000).map((name) => ({ name, metadata: data.get(name)!.metadata })), list_complete: names.length <= (o.limit ?? 1000), cursor: "" };
  },
} as unknown as KVNamespace;
const misses = () => [...data.entries()].filter(([k]) => k.startsWith("drive-charge-miss:"));

const pricing = defaultOwnerPricingSettings() as ReturnType<typeof defaultOwnerPricingSettings> & { profitability?: Record<string, unknown> };
pricing.profitability = { ...pricing.profitability, positioningChargeEnabled: true, positioningFreeMiles: 5, positioningRatePerMileGbp: 0.4, positioningA2aEnabled: true, positioningA2aFreeMiles: 20, positioningA2aRatePerMileGbp: 0.3 };
data.set("owner:pricing-settings", { value: JSON.stringify(pricing) });

const env = { TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "t", QUOTE_RECEIPT_SECRET: "t", OWNER_ACCESS_KEY: "owner-key-123456", DRIVER_ACCESS_KEY: "driver-key-123456" };
const ADDRESS: Record<string, string> = { cityhall: "Belfast City Hall, Donegall Square, Belfast", dublin: "Dublin Airport (DUB), Dublin, Ireland", armagh: "The Mall, Armagh", bfs: "Belfast International Airport (BFS)" };
async function quote(from: string, to: string, headers: Record<string, string> = {}) {
  const r = await handleQuoteCalculateRequest(new Request("https://w.test/quote/calculate", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ pickupAddress: ADDRESS[from], dropoffAddress: ADDRESS[to], pickupPlaceId: from, dropoffPlaceId: to, returnJourney: false, passengers: 2, suitcases: 2, vehicleType: "Saloon", outboundDate: "2027-01-14", outboundTime: "10:00", quoteProtocol: "optional-terminal-access-v4" }),
  }), "https://w.test", env);
  return (await r.json()) as Record<string, unknown>;
}
let passed = 0;
async function check(name: string, run: () => Promise<void>) { await run(); passed += 1; console.log(`ok - ${name}`); }

async function main() {
  await check("a failed measurement is counted once, and the customer still gets the same quote as before", async () => {
    homeDown = true;
    const q = await quote("armagh", "dublin");
    assert.equal(q.ok, true);
    assert.ok(!/drive-charge|routing_failed|missing_point/.test(JSON.stringify(q)), "nothing about it in the answer");
    assert.equal(misses().length, 1);
    broken = true;
    const again = await quote("armagh", "dublin");
    broken = false;
    assert.equal(again.amount, q.amount, "the same price when the counter itself is broken");
    assert.equal(misses().length, 1);
    await quote("cityhall", "armagh");
    assert.deepEqual(misses().map(([, e]) => e.metadata), [{ stage: "quote", trip: "airport", reason: "routing_failed" }, { stage: "quote", trip: "address", reason: "routing_failed" }]);
  });

  await check("an entry holds no address, customer, fare, distance or reference, and removes itself", async () => {
    for (const [key, e] of misses()) {
      assert.match(key, /^drive-charge-miss:\d{4}-\d{2}-\d{2}:[0-9a-f-]{36}$/);
      assert.equal(e.value, "");
      assert.deepEqual(Object.keys(e.metadata as object).sort(), ["reason", "stage", "trip"]);
      assert.equal(e.ttl, 35 * 86_400);
    }
  });

  await check("nothing is written when it works, when it doesn't apply, or for the owner's own quotes", async () => {
    const before = misses().length;
    await quote("armagh", "dublin", { "X-Owner-Key": env.OWNER_ACCESS_KEY });
    await quote("bfs", "dublin"); // airport to airport is never charged
    homeDown = false;
    assert.equal((await quote("armagh", "dublin")).ok, true);
    assert.equal((await quote("cityhall", "armagh")).ok, true);
    for (const reason of ["off", "not_eligible", null] as const) await recordDriveChargeMiss(kv, reason, { stage: "quote", trip: "address" });
    await recordDriveChargeMiss(undefined, "routing_failed", { stage: "quote", trip: "address" });
    assert.equal(misses().length, before);
  });

  await check("totals for 7 and 30 days, quotes and payments apart, and never a false zero", async () => {
    for (const [k] of misses()) data.delete(k);
    const now = new Date("2026-12-17T12:00:00Z");
    const at = (d: string) => new Date(`${d}T12:00:00Z`);
    await recordDriveChargeMiss(kv, "routing_failed", { stage: "quote", trip: "airport" }, at("2026-12-17"));
    await recordDriveChargeMiss(kv, "missing_point", { stage: "payment", trip: "airport" }, at("2026-12-11"));
    await recordDriveChargeMiss(kv, "routing_failed", { stage: "quote", trip: "address" }, at("2026-12-10"));
    await recordDriveChargeMiss(kv, "routing_failed", { stage: "quote", trip: "address" }, at("2026-11-17"));
    assert.deepEqual(await readDriveChargeMisses(kv, now), { last7Days: { quotes: 1, payments: 1 }, last30Days: { quotes: 2, payments: 1 }, more: false });
    broken = true;
    assert.equal(await readDriveChargeMisses(kv, now), null);
    broken = false;
  });

  await check("owner only, and it reaches his dashboard", async () => {
    const stats = (key?: string) => handleQuoteStatsRequest(new Request("https://w.test/quote-stats", { headers: key ? { "X-Driver-Key": key } : {} }), env as never, null);
    assert.equal((await stats()).status, 401);
    assert.equal((await stats(env.DRIVER_ACCESS_KEY)).status, 401);
    const body = (await (await stats(env.OWNER_ACCESS_KEY)).json()) as Record<string, unknown>;
    assert.ok(body.driveChargeMisses);
    process.env.NEXT_PUBLIC_BOOKINGS_API_URL = "https://w.test/bookings";
    const { fetchOwnerQuoteStats } = await import("../src/lib/booking-jobs-api");
    const inner = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
    assert.deepEqual((await fetchOwnerQuoteStats("k")).driveChargeMisses, body.driveChargeMisses);
    globalThis.fetch = (async () => Response.json({ ...body, driveChargeMisses: undefined })) as typeof fetch;
    assert.equal((await fetchOwnerQuoteStats("k")).driveChargeMisses, null, "an older server shows 'not available', not zero");
    globalThis.fetch = inner;
  });

  await check("payment counts right after the charge is worked out, and no pricing file changed", async () => {
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.equal(index.split("await recordDriveChargeMiss(").length, 2);
    assert.match(index, /dropoff: routeOutcome\.dropoff \?\? null,\n {4}\}\);\n {4}await recordDriveChargeMiss\(env\.TRACKING_STORE, positioning\.reason, \{ stage: "payment"/);
  });

  globalThis.fetch = realFetch;
  console.log(`\n${passed} checks passed`);
}
main().catch((e) => { console.error(e); process.exit(1); });
