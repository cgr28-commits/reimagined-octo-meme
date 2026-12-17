/** Matched speed and completeness test on real Cloudflare: the live code and the fix side by side. Invented trips. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";

type P = "live" | "again" | "fix"; // "again" is the live code a second time: how much two identical copies differ
const BOTH: P[] = ["live", "again", "fix"];
const URLS: Record<P, string> = { live: process.env.QM_URL_live!, again: process.env.QM_URL_again!, fix: process.env.QM_URL_fix! };
const OWNER = process.env.QM_OWNER_KEY!;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const post = async (p: P, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(URLS[p] + path, { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(8_000) });
  return { r, body: (await r.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const FROM = ["Lisburn", "Bangor", "Newry", "Armagh", "Ardglass", "Portrush", "Larne", "Antrim", "Derry", "Cookstown"];
/** So every invented trip is its own trip: without postcodes, ten towns at one time look like neighbours. */
const POSTCODES = ["BT28 1AA", "BT20 3AA", "BT34 1AA", "BT61 9AA", "BT30 7AA", "BT56 8AA", "BT40 1AA", "BT41 1AA", "BT48 6AA", "BT80 8AA"];
const TIMES = Array.from({ length: 28 }, (_, i) => `${String(8 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
let trips = 0;
/** A trip nobody has asked for yet, so nothing is a repeat. */
const newTrip = () => { const n = trips++; return { from: FROM[n % 10]!, date: `2027-01-${String(12 + (Math.floor(n / 280) % 5)).padStart(2, "0")}`, time: TIMES[Math.floor(n / 10) % 28]! }; };
type Trip = ReturnType<typeof newTrip>;
type Sample = { ms: number; amount: number | null };
async function price(p: P, t: Trip, passengers = 2, vehicleType: string = SALOON_VEHICLE, headers: Record<string, string> = {}): Promise<Sample> {
  const started = performance.now();
  try {
    const { r, body } = await post(p, "/quote/calculate", { pickupAddress: `${t.from}, sample ${POSTCODES[FROM.indexOf(t.from)]}`, dropoffAddress: "Belfast City Hall, Belfast", returnJourney: false, journeyMode: "one-way", outboundDate: t.date, outboundTime: t.time, returnDate: "", returnTime: "", passengers, suitcases: 1, vehicleType, quoteProtocol: "optional-terminal-access-v4" }, headers);
    assert.equal(r.headers.get("X-Rehearsal-Phase"), p);
    assert.equal(r.headers.get("X-Rehearsal-Refused"), "");
    assert.equal(body.ok, true, JSON.stringify(body).slice(0, 200));
    return { ms: performance.now() - started, amount: body.amount as number };
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    return { ms: performance.now() - started, amount: null };
  }
}
const at = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))]!;
const line = (xs: Sample[]) => { const ms = xs.map((x) => x.ms); return `p50 ${at(ms, 0.5).toFixed(0)} ms, p95 ${at(ms, 0.95).toFixed(0)} ms, no answer ${xs.filter((x) => x.amount === null).length} of ${xs.length}`; };
const store = async (p: P) => (await post(p, "/staging/sq/store", {}, { "X-Owner-Key": OWNER })).body.values as Record<string, string>;
const ready = async (p: P, round: string) => {
  for (let i = 0, streak = 0; streak < 12; i++) {
    assert.ok(i < 120, `${p} did not come up`);
    const r = await fetch(`${URLS[p]}/owner/smart-ops`, { headers: { "X-Owner-Key": OWNER } }).catch(() => null);
    streak = r?.status === 200 && r.headers.get("X-Rehearsal-Phase") === p && (r.headers.get("X-Rehearsal-Round") ?? "") === round ? streak + 1 : 0;
    if (!streak) await sleep(2);
  }
};

void (async () => {
  for (const p of BOTH) await ready(p, "0");
  // The same invented diary for both: about four bookings a day around the dates priced.
  const entries: Record<string, string> = { "owner:pricing-settings": JSON.stringify(defaultOwnerPricingSettings()) };
  const local = { get: async (k: string, t?: unknown) => (entries[k] === undefined ? null : t === "json" || (t as { type?: string })?.type === "json" ? JSON.parse(entries[k]!) : entries[k]), put: async (k: string, v: string) => { entries[k] = v; }, delete: async (k: string) => { delete entries[k]; }, list: async () => ({ keys: [], list_complete: true }) } as unknown as KVNamespace;
  for (let i = 0; i < 56; i++) await savePaidBookingRecord(local, { paymentReference: `TEST-${i}`, customerReference: `TEST-${i}`, status: "confirmed", amount: 60, tripDate: `2027-01-${String(8 + (i % 14)).padStart(2, "0")}`, tripTime: TIMES[(i * 7) % 28], pickupLabel: `${FROM[i % 10]}, sample`, dropoffLabel: "Belfast International Airport (BFS)", returnJourney: false, vehicle: SALOON_VEHICLE, routeDurationMinutes: 40, createdAt: "2026-12-17T10:00:00.000Z" } as never);
  for (const p of BOTH) await post(p, "/staging/sq/put", { entries }, { "X-Owner-Key": OWNER });
  await sleep(70);

  const results: Record<string, Record<P, Sample[]>> = {};
  const add = (name: string, p: P, xs: Sample[]) => ((results[name] ??= { live: [], again: [], fix: [] })[p].push(...xs));
  const pair = async (round: number, run: (p: P) => Promise<void>) => { for (let i = 0; i < 3; i++) await run(BOTH[(i + round) % 3]!); };
  let distinct = 0;

  for (let i = 0; i < 12; i++) { const t = newTrip(); distinct++; await pair(i, async (p) => void (await price(p, t))); } // warm up, not counted
  for (let i = 0; i < 160; i++) { const t = newTrip(); distinct++; await pair(i, async (p) => add("one price at a time", p, [await price(p, t)])); }
  for (let i = 0; i < 70; i++) { const t = newTrip(); distinct++; await pair(i, async (p) => add("one price every 3 seconds", p, [await price(p, t)])); await sleep(3); }
  for (let i = 0; i < 40; i++) {
    const t = newTrip(); distinct++;
    await pair(i, async (p) => { add("the quote form: 8 prices for one trip at once", p, await Promise.all(Array.from({ length: 8 }, (_, n) => price(p, t, 1 + (n % 4), n % 2 ? ESTATE_VEHICLE : SALOON_VEHICLE)))); });
    await sleep(0.3);
  }
  for (let i = 0; i < 10; i++) {
    const many = Array.from({ length: 20 }, newTrip); distinct += 20;
    await pair(i, async (p) => { add("20 customers at once", p, await Promise.all(many.map((t) => price(p, t)))); });
    await sleep(2);
  }
  await sleep(90);
  for (const p of BOTH) {
    const keys = await store(p);
    const n = (prefix: string) => Object.keys(keys).filter((k) => k.startsWith(prefix)).length;
    const old = (JSON.parse(keys["smart-ops:shadow-log"] ?? "[]") as unknown[]).length;
    console.log(`RECORDS ${p}: ${p === "fix" ? n("smart-ops:shadow:") : old} for ${distinct} different trips; unfinished markers ${n("smart-ops:quote-open:")}`);
    if (p === "fix") { assert.ok(n("smart-ops:shadow:") >= distinct, "a trip has no record"); console.log(`REPEATS ${n("smart-ops:shadow:") - distinct}: a trip can be priced either side of a ten-minute mark`); assert.ok(n("smart-ops:shadow:") <= distinct + 4, "repeats are being recorded"); assert.equal(n("smart-ops:quote-open:"), 0); }
  }
  for (let i = 0; i < 60; i++) { const t = newTrip(); await pair(i, async (p) => add("storage refusing every watch-only write", p, [await price(p, t, 2, SALOON_VEHICLE, { "X-Rehearsal-Fault": "records" })])); }
  for (let i = 1; i <= 8; i++) {
    for (const p of BOTH) execFileSync("bash", ["/tmp/deploy.sh", p, String(i)], { stdio: "pipe" });
    const t = newTrip();
    await sleep(12);
    await pair(i, async (p) => add("first price after a new deployment", p, [await price(p, t)]));
  }
  for (const [name, r] of Object.entries(results)) {
    for (const p of BOTH) console.log(`RESULT ${name} | ${p} | ${line(r[p])}`);
    r.live.forEach((x, i) => { if (x.amount !== null && r.fix[i]!.amount !== null) assert.equal(x.amount, r.fix[i]!.amount, `${name}: price ${i} differs`); });
  }
  console.log("PASS every price is the same on both, and every trip has a record with the fix");
})().catch((e) => { console.error(e); process.exit(1); });
