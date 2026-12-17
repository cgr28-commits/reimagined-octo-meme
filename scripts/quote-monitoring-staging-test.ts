/** Real Cloudflare, invented trips. npx tsx scripts/quote-monitoring-staging-test.ts <live-code|fix> */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";

const phase = process.argv[2] as "live-code" | "fix";
const URL_ = process.env.QM_URL!, OWNER = process.env.QM_OWNER_KEY!, STATE = "/tmp/qm-state.json";
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const post = async (path: string, body: unknown, owner = false) => {
  const r = await fetch(URL_ + path, { method: "POST", headers: { "content-type": "application/json", origin: "https://www.myairporttaxini.co.uk", ...(owner ? { "X-Owner-Key": OWNER } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, refused: r.headers.get("X-Rehearsal-Refused"), phase: r.headers.get("X-Rehearsal-Phase"), body: (await r.json().catch(() => ({}))) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const stored = async () => (await post("/staging/sq/store", {}, true)).body.values as Record<string, string>;
const count = (v: Record<string, string>) => Object.keys(v).filter((k) => k.startsWith("smart-ops:shadow:")).length;
const oldList = (v: Record<string, string>) => (JSON.parse(v["smart-ops:shadow-log"] ?? "[]") as unknown[]).length;
const PLACES = ["Lisburn", "Bangor", "Newry", "Armagh", "Ardglass", "Portrush"];
let n = 0;
async function price(i: number, vehicleType: string = SALOON_VEHICLE) {
  const started = Date.now();
  const d = new Date(Date.UTC(2027, 0, 11 + (n++ % 12) * 7)).toISOString().slice(0, 10);
  const q = await post("/quote/calculate", { pickupAddress: `${PLACES[i % 6]}, sample`, dropoffAddress: "Belfast City Hall, Belfast", returnJourney: false, journeyMode: "one-way", outboundDate: d, outboundTime: "10:00", returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicleType, quoteProtocol: "optional-terminal-access-v4" });
  assert.equal(q.body.ok, true, JSON.stringify(q.body).slice(0, 300));
  return { ms: Date.now() - started, amount: q.body.amount as number, refused: q.refused, phase: q.phase };
}

void (async () => {
  let streak = 0;
  for (let i = 0; ; i++) { // wait for the deployment and its keys
    const r = await fetch(`${URL_}/owner/smart-ops`, { headers: { "X-Owner-Key": OWNER } }).catch(() => null);
    // Ten answers in a row from this version, so none of the prices below comes from the one before it.
    streak = r?.status === 200 && r.headers.get("X-Rehearsal-Phase") === phase ? streak + 1 : 0;
    if (streak >= 10) break;
    assert.ok(i < 80, "staging did not come up"); await sleep(3);
  }
  await sleep(20);
  if (phase === "live-code") await post("/staging/sq/put", { entries: { "owner:pricing-settings": JSON.stringify(defaultOwnerPricingSettings()) } }, true);
  const before = await stored();
  const single = [];
  for (let i = 0; i < 15; i++) { single.push(await price(i)); await sleep(2); }
  await sleep(75);
  const mid = await stored();
  const burst = (await Promise.all(Array.from({ length: 8 }, (_, i) => price(i, i % 2 ? ESTATE_VEHICLE : SALOON_VEHICLE))));
  await sleep(75);
  const end = await stored();
  const c = phase === "fix" ? count : oldList;
  const [one, together] = [c(mid) - c(before), c(end) - c(mid)];
  const ms = single.map((x) => x.ms).sort((a, b) => a - b);
  console.log(`RESULT ${phase}: one at a time ${one} of 15 recorded; eight together ${together} of 8 recorded; median answer ${ms[7]} ms, slowest ${ms[14]} ms`);
  const amounts = [...single, ...burst].map((x) => x.amount);
  assert.equal([...single, ...burst].map((x) => x.refused).filter(Boolean).join(), "", "no outside request was attempted");
  const others = [...single, ...burst].filter((x) => x.phase !== phase).length;
  console.log(`${others} of 23 answers came from the other version`);
  assert.equal(others, 0);
  if (phase === "live-code") return writeFileSync(STATE, JSON.stringify({ amounts, old: end["smart-ops:shadow-log"] ?? null }));
  const was = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
  assert.deepEqual(amounts, was.amounts, "every price is the same as with the live code");
  assert.equal(end["smart-ops:shadow-log"] ?? null, was.old, "the old list is untouched");
  assert.deepEqual([one, together], [15, 8]);
  const list = (await (await fetch(`${URL_}/owner/smart-ops`, { headers: { "X-Owner-Key": OWNER } })).json()) as { shadow: unknown[] };
  assert.equal(list.shadow.length, Math.min(40, 23 + oldList(end)));
  console.log("PASS fix: all recorded, prices identical, old list untouched");
})().catch((e) => { console.error(e); process.exit(1); });
