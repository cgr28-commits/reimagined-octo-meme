/**
 * Smart Quote rehearsal on the temporary staging Worker. Invented enquiries only.
 *   npx tsx scripts/smart-quote-staging-test.ts <off-before|on|off-after|on-again>
 * SQ_URL, SQ_OWNER_KEY, SQ_DRIVER_KEY are made for the run. SQ_STATE is a file kept between phases.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { applyBelfastEventAction, createBelfastEvent } from "../shared/belfast-events";
import { bookingJobKey } from "../shared/booking-job";
import { BFS, bespoke, CH, data, DUB, job, type Json, realFetch, request, settings } from "./fare-recommendation-world";

const URL_ = process.env.SQ_URL!;
const OWNER = process.env.SQ_OWNER_KEY!;
const DRIVER = process.env.SQ_DRIVER_KEY!;
const STATE = process.env.SQ_STATE ?? "/tmp/sq-state.json";
const state: Json = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const phase = process.argv[2]!;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const D = "/owner/fare-recommendation/decision";

let refused = "";
async function call(path: string, body?: unknown, headers: Record<string, string> = { "X-Owner-Key": OWNER }) {
  const r = await realFetch(URL_ + path, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  refused ||= r.headers.get("X-Rehearsal-Refused") ?? "";
  const text = await r.text();
  let json: Json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
const recommend = async (reference: string, extra: Json = {}, headers: Record<string, string> = {}) =>
  (await call("/owner/fare-recommendation", { source: reference.startsWith("MATNI-BQ") ? "bespoke" : "website_request", reference, ...extra }, { "X-Owner-Key": OWNER, ...headers })).body;
const asShown = (reference: string, v: Json) => ({
  source: reference.startsWith("MATNI-BQ") ? "bespoke" : "website_request", reference, overrides: v.overrides, enquiryDigest: v.recommendation.enquiryDigest,
  expectedRevision: v.recommendation.revision, expectedVersion: v.decision?.version ?? 0, confirmedChecks: v.recommendation.checks.map((c: Json) => c.code),
});
const put = (entries: Record<string, string>) => call("/staging/sq/put", { entries });
const codes = (r: Json) => [...r.checks, ...r.missing].map((c: Json) => c.code as string);

type Trip = { pickup: string; dropoff: string; date: string; time: string; returnDate?: string; returnTime?: string; vehicle?: string; passengers?: number };
async function website(t: Trip): Promise<number> {
  const q = (await call("/quote/calculate", {
    pickupAddress: t.pickup, dropoffAddress: t.dropoff, returnJourney: Boolean(t.returnDate), journeyMode: t.returnDate ? "return" : "one-way", outboundDate: t.date, outboundTime: t.time,
    returnDate: t.returnDate ?? "", returnTime: t.returnTime ?? "", passengers: t.passengers ?? 2, suitcases: 2, vehicleType: t.vehicle ?? "Saloon", quoteProtocol: "optional-terminal-access-v4",
  }, {})).body;
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.ok(!/recommend|sellingFare|fare-decision/i.test(JSON.stringify(q)));
  return q.amount as number;
}
const ARMAGH = "The Mall, Armagh", CP = "Croke Park, Jones' Road, Dublin 3", HOTEL = "Croke Park Hotel, Jones' Road, Dublin 3";
const TRIPS: Record<string, Trip> = {
  "city to Dublin Airport": { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00" },
  "Dublin Airport to city, return": { pickup: DUB, dropoff: CH, date: "2027-01-14", time: "10:00", returnDate: "2027-01-18", returnTime: "08:00" },
  "Armagh to Belfast International, estate": { pickup: ARMAGH, dropoff: BFS, date: "2027-01-15", time: "19:00", vehicle: "Estate" },
  "address to address": { pickup: CH, dropoff: ARMAGH, date: "2027-01-14", time: "10:00" },
  "Boxing Day": { pickup: CH, dropoff: BFS, date: "2026-12-26", time: "10:00" },
  "concert night, 23:30 from the venue": { pickup: CP, dropoff: CH, date: "2027-08-21", time: "23:30" },
  "second night, 02:59 from the venue": { pickup: CP, dropoff: CH, date: "2027-08-22", time: "02:59" },
  "03:01 from the venue": { pickup: CP, dropoff: CH, date: "2027-08-22", time: "03:01" },
  "between the two nights, 02:00": { pickup: CP, dropoff: CH, date: "2027-08-21", time: "02:00" },
  "hotel beside the venue, 01:00": { pickup: HOTEL, dropoff: CH, date: "2027-08-22", time: "01:00" },
  "ordinary Dublin Airport trip, 01:00": { pickup: DUB, dropoff: CH, date: "2027-08-22", time: "01:00" },
  "to the venue on the night": { pickup: CH, dropoff: CP, date: "2027-08-21", time: "16:00" },
};
const idOf = (name: string) => `SQ-${Object.keys(TRIPS).indexOf(name)}`;
const jobText = (id: string, t: Trip, patch: Json = {}) => {
  job(id, { pickupLabel: t.pickup, dropoffLabel: t.dropoff, tripDate: t.date, tripTime: t.time, returnJourney: Boolean(t.returnDate), returnDate: t.returnDate, returnTime: t.returnTime, vehicle: t.vehicle ?? "Saloon", passengers: t.passengers ?? 2, ...patch } as never);
  return { [bookingJobKey(id)]: data.get(bookingJobKey(id))! };
};

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void>) {
  try { await run(); passed += 1; console.log(`PASS  ${name}`); } catch (e) { failed += 1; console.log(`FAIL  ${name}\n      ${e instanceof Error ? e.message.slice(0, 500) : e}`); }
}
/** Wait until every one of several requests in a row sees the new version. */
async function waitFor(on: boolean) {
  for (let ok = 0, n = 0; ok < 10; n += 1) {
    assert.ok(n < 90, "the new version never settled");
    ok = (await call("/owner/fare-recommendation/status")).status === (on ? 200 : 404) ? ok + 1 : 0;
    await sleep(ok ? 1 : 3);
  }
}
const allQuotes = async () => { const out: Json = {}; for (const [name, t] of Object.entries(TRIPS)) out[name] = await website(t); return out; };
const offChecks = async () => {
  for (const [path, body] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", { source: "website_request", reference: "SQ-0" }], [D, { source: "website_request", reference: "SQ-0", action: "approve" }]] as const) {
    assert.equal((await call(path, body)).status, 404, path);
  }
};

async function main() {
  if (phase === "off-before") {
    for (let n = 0; (await call("/staging/sq/store", {})).status !== 200; n += 1) { assert.ok(n < 60, "the staging key never settled"); await sleep(3); }
    const s = settings((x) => {
      const night = (start: string, end: string) => ({ name: "Sample Concert", enabled: true, start, end, annual: false, direction: "from" as const, venue: "Croke Park Stadium", rate: 0.25 });
      x.specialDateFares = [...x.specialDateFares!, night("2027-08-20T00:00", "2027-08-22T03:00")];
    });
    const entries: Record<string, string> = { "owner:pricing-settings": JSON.stringify(s) };
    for (const date of ["2027-08-20", "2027-08-21"]) {
      const made = createBelfastEvent({ title: "Sample Concert", category: "concert", venueId: "croke-park", date, summary: "Sample listing.", ownWordsConfirmed: true });
      assert.ok(made.ok);
      const live = applyBelfastEventAction(made.record, { type: "publish" });
      assert.ok(live.ok);
      entries[`bevt:${live.record.id}`] = JSON.stringify(live.record);
    }
    for (const [name, t] of Object.entries(TRIPS)) Object.assign(entries, jobText(idOf(name), t));
    Object.assign(entries,
      jobText("SQ-HOME", { pickup: "Harbour Street, Ardglass", dropoff: DUB, date: "2027-01-14", time: "10:00" }),
      jobText("SQ-ROUTE", { pickup: "Main Street, Bangor", dropoff: "Hill Street, Newry", date: "2027-01-14", time: "10:00" }),
      jobText("SQ-OFFER", { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", returnDate: "2027-01-18", returnTime: "08:00" }),
      jobText("SQ-CHANGE", { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00" }),
      jobText("SQ-RACE", { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00" }));
    assert.equal((await put(entries)).status, 200);
    const own = request("MATNI-BQ-261217-AAAAAA", "event", { pickupAddress: CP, destinationAddress: CH, date: "2027-08-22", time: "01:00", passengers: 2, returnJourney: false }, { event: { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" } } as never);
    assert.equal((await call("/staging/sq/enquiry", { record: bespoke.get(own) })).body.created, true);
    await sleep(65); // Cloudflare can serve an earlier "nothing there" for a minute
    await waitFor(false);
    await check("switched off: status, pricing and saving all answer 404, even with the owner key", offChecks);
    await check("website prices recorded with it off", async () => { state.quotes = await allQuotes(); });
    await sleep(65);
    state.store = (await call("/staging/sq/store", {})).body.values;
  }

  if (phase === "on") {
    await waitFor(true);
    await check("access: no key, wrong key and the driver key are refused; the owner key works", async () => {
      for (const h of [{}, { "X-Owner-Key": "wrong" }, { "X-Driver-Key": DRIVER }, { "X-Owner-Key": DRIVER }] as Array<Record<string, string>>) {
        for (const [path, body] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", { source: "website_request", reference: "SQ-0" }], [D, { source: "website_request", reference: "SQ-0", action: "approve" }]] as const) {
          const r = await call(path, body, h);
          assert.ok([401, 403].includes(r.status), `${path} ${Object.keys(h)} ${r.status}`);
          assert.ok(!/£|recommendedFare/.test(r.text));
        }
      }
    });
    await check("website prices are identical with it on", async () => assert.deepEqual(await allQuotes(), state.quotes));
    await check("every recommended fare is the website's own price for the same trip", async () => {
      for (const name of Object.keys(TRIPS)) {
        const r = (await recommend(idOf(name), { overrides: { airportAccess: "free" } })).recommendation;
        assert.equal(r.status, "ready", `${name}: ${JSON.stringify(r.missing)}`);
        assert.equal(r.journeys[0].calculatorFareGbp, state.quotes[name], name);
        assert.ok(Math.abs(r.recommendedFareGbp - state.quotes[name]) <= 0.5, `${name}: rounding only`);
      }
    });
    await check("late nights: the event rate runs to 03:00 on both nights, then stops; hotel, airport and drop-off are ordinary", async () => {
      const rate = async (name: string) => (await recommend(idOf(name))).recommendation.journeys[0].legs[0].rate;
      for (const n of ["concert night, 23:30 from the venue", "second night, 02:59 from the venue", "between the two nights, 02:00"]) assert.equal(await rate(n), 0.25, n);
      for (const n of ["03:01 from the venue", "hotel beside the venue, 01:00", "ordinary Dublin Airport trip, 01:00", "to the venue on the night"]) assert.equal(await rate(n), 0.14, n);
    });
    await check("an ordinary trip from the venue is questioned; the customer's own event is not", async () => {
      const ordinary = (await recommend(idOf("second night, 02:59 from the venue"))).recommendation;
      assert.ok(codes(ordinary).includes("venue_rate"));
      assert.equal(ordinary.premiumWording, null);
      const own = (await recommend("MATNI-BQ-261217-AAAAAA", { overrides: { vehicle: "saloon", suitcases: 0 } })).recommendation;
      assert.equal(own.journeys[0].legs[0].rate, 0.25);
      assert.ok(!codes(own).includes("venue_rate"), codes(own).join());
      assert.match(own.premiumWording, /major events/);
    });
    await check("drive from home can't be measured: no fare, and it says why", async () => {
      const r = (await recommend("SQ-HOME", {}, { "X-Rehearsal-Fault": "home" })).recommendation;
      assert.equal(r.recommendedFareGbp, null);
      assert.ok(codes(r).includes("drive_charge_unavailable"), JSON.stringify(r.missing));
      assert.ok((await recommend("SQ-HOME")).recommendation.recommendedFareGbp > 0, "works again straight after");
    });
    await check("route can't be measured: no fare", async () => {
      const r = (await recommend("SQ-ROUTE", {}, { "X-Rehearsal-Fault": "routes" })).recommendation;
      assert.equal(r.recommendedFareGbp, null);
      assert.ok((await recommend("SQ-ROUTE")).recommendation.recommendedFareGbp > 0);
    });
    await check("offers can't be read: a return gets no fare, a single trip still does", async () => {
      const r = (await recommend("SQ-OFFER", {}, { "X-Rehearsal-Fault": "offers" })).recommendation;
      assert.equal(r.recommendedFareGbp, null);
      assert.ok(codes(r).includes("offer_unknown"));
      assert.ok((await recommend("SQ-0", {}, { "X-Rehearsal-Fault": "offers" })).recommendation.recommendedFareGbp > 0);
      assert.ok((await recommend("SQ-OFFER")).recommendation.recommendedFareGbp > 0);
    });
    await check("save, reopen, amend: kept on real durable storage", async () => {
      const v = await recommend("SQ-0");
      const open = await call(D, { ...asShown("SQ-0", v), confirmedChecks: [], action: "approve" });
      assert.equal(open.body.code, "checks_open");
      const saved = await call(D, { ...asShown("SQ-0", v), action: "approve" });
      assert.equal(saved.status, 200, saved.text.slice(0, 300));
      const again = await recommend("SQ-0");
      assert.equal(again.decision.state, "current");
      assert.equal(again.decision.current.sellingFareGbp, v.recommendation.recommendedFareGbp);
      const amended = await call(D, { ...asShown("SQ-0", again), action: "amend", sellingFareGbp: 199.5, reason: "Rehearsal" });
      assert.equal(amended.body.decision.current.sellingFareGbp, 199.5);
      assert.equal((await call(D, { ...asShown("SQ-0", again), action: "amend", sellingFareGbp: 150 })).body.code, "version_conflict", "an older screen can't overwrite it");
    });
    await check("five saves at the same moment: exactly one is kept, four are told", async () => {
      const v = await recommend("SQ-RACE");
      const all = await Promise.all([210, 220, 230, 240, 250].map((sellingFareGbp) => call(D, { ...asShown("SQ-RACE", v), action: "amend", sellingFareGbp })));
      const won = all.filter((r) => r.status === 200);
      assert.equal(won.length, 1, all.map((r) => r.status).join());
      assert.ok(all.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.code === "version_conflict"));
      assert.equal((await recommend("SQ-RACE")).decision.current.sellingFareGbp, won[0]!.body.decision.current.sellingFareGbp);
    });
    await check("the customer changes the trip: the saved price is kept, marked for review, and the old screen can't save", async () => {
      const v = await recommend("SQ-CHANGE");
      assert.equal((await call(D, { ...asShown("SQ-CHANGE", v), action: "approve" })).status, 200);
      const changed = jobText("SQ-CHANGE", { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 4 });
      await put(changed);
      state.store = { ...state.store, ...changed };
      await sleep(70);
      const now = await recommend("SQ-CHANGE");
      assert.equal(now.decision.state, "details_changed");
      assert.equal(now.decision.current.sellingFareGbp, v.recommendation.recommendedFareGbp);
      assert.equal((await call(D, { ...asShown("SQ-CHANGE", { ...v, decision: now.decision }), action: "approve" })).status, 409);
    });
    await check("the enquiries, settings and events are exactly as they were; nothing new in the shared store", async () => {
      await sleep(65);
      const { values } = (await call("/staging/sq/store", {})).body;
      const mine = Object.keys(values).filter((k) => !(k in state.store));
      assert.deepEqual(mine.filter((k) => /fare|decision|recommend/i.test(k)), []);
      for (const [k, v] of Object.entries(state.store)) if (/^(owner:pricing-settings|bevt:)/.test(k) || k.includes("SQ-")) assert.equal(values[k], v, k);
      console.log(`      other new keys, written by the website's own price checks: ${[...new Set(mine.map((k) => k.split(":")[0]))].join(", ") || "none"}`);
      const q = (await call("/staging/sq/read-enquiry", { reference: "MATNI-BQ-261217-AAAAAA" })).body;
      assert.deepEqual(q.record, bespokeAsSent(), "the event enquiry is untouched");
      assert.deepEqual(q.notifications, []);
    });
  }

  if (phase === "off-after") {
    await waitFor(false);
    await check("rolled back: status, pricing and saving all answer 404", offChecks);
    await check("website prices are identical after the rollback", async () => assert.deepEqual(await allQuotes(), state.quotes));
  }

  if (phase === "on-again") {
    await waitFor(true);
    await check("switched on again: the owner's saved price is still there", async () => {
      const v = await recommend("SQ-0");
      assert.equal(v.decision.current.sellingFareGbp, 199.5);
      assert.equal(v.decision.state, "current");
      assert.deepEqual(v.decision.version, 2);
    });
  }

  await check("nothing tried to leave: no email, WhatsApp, Stripe, diary or other request", async () => assert.equal(refused, ""));
  writeFileSync(STATE, JSON.stringify(state));
  console.log(`\n${phase}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
function bespokeAsSent() {
  return JSON.parse(JSON.stringify(bespoke.get(request("MATNI-BQ-261217-AAAAAA", "event", { pickupAddress: CP, destinationAddress: CH, date: "2027-08-22", time: "01:00", passengers: 2, returnJourney: false }, { event: { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" } } as never))));
}
main().catch((e) => { console.error(e); process.exit(1); });
