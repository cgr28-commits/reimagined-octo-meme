/**
 * Smart Journey offer speed (owner request, 17 Dec 2026): ordinary instant quotes are never delayed, and the
 * optional offer is time-boxed. Fictional journeys; stand-in road services with chosen delays; no network.
 *   npx tsx scripts/check-smart-journey-offer-speed.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { findSmartJourneyOffer, markSmartJourneyOfferShown, setOffersSwitch, SJ_OFFER_BUDGET } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { PILOT_KEY, pilotReport } from "../workers/addresses/src/smart-journey-pilot";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Stand-ins ─────────────────────────────────────────────────────────────────────────────
function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    ns: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
    storage,
  };
}

function fakeKv() {
  const data = new Map<string, string>();
  return {
    data,
    kv: {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list(opts?: { prefix?: string }) {
        return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
      },
    } as unknown as KVNamespace,
  };
}


const P = {
  cityHall: { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 },
  glengormley: { label: "Glengormley, Newtownabbey", lat: 54.6825, lng: -5.9522 },
  lisburn: { label: "Market Square, Lisburn", lat: 54.5112, lng: -6.0432 },
  bfs: { label: "Belfast International Airport", lat: 54.6575, lng: -6.2158 },
  bhd: { label: "George Best Belfast City Airport", lat: 54.6181, lng: -5.8725 },
  newry: { label: "Hill St, Newry", lat: 54.1751, lng: -6.3402 },
  armagh: { label: "Armagh", lat: 54.3503, lng: -6.6528 },
  dundalk: { label: "Dundalk", lat: 54.009, lng: -6.4049 },
  dub: { label: "Dublin Airport", lat: 53.4264, lng: -6.2499 },
  dubCity: { label: "Trinity College Dublin, Dublin 2", lat: 53.3438, lng: -6.2546 },
  galway: { label: "Galway", lat: 53.2707, lng: -9.0568 },
};
// A test day at least 10 days ahead and outside the default Christmas–New Year surcharge period (14 Dec – 3 Jan),
// so the real owner-pricing defaults apply (ordinary 14% surcharges only) unless a check sets its own.
const DAY = (() => {
  for (let i = 10; i < 60; i++) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + i * 86_400_000));
    const md = d.slice(5);
    if (!(md >= "12-14" || md <= "01-03")) return d;
  }
  throw new Error("no test day");
})();
const NOW = new Date();
const roadOf = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" as const };
};
const roadsWithDelay = (ms: number | "never", calls: { n: number }): SjRouteProvider => async (a, b) => {
  calls.n++;
  if (ms === "never") return new Promise(() => undefined);
  if (ms > 0) await sleep(ms);
  return roadOf(a, b);
};

async function setup() {
  const { ns } = fakeNamespace();
  const { kv, data } = fakeKv();
  (kv as unknown as { __data: Map<string, string> }).__data = data;
  const SECRET = "speed-secret";
  const OWNER_KEY = "speed-owner";
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
  const owner = (method: string, path: string, body?: unknown) =>
    handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: async (a, b) => roadOf(a, b), now: () => NOW });
  await owner("POST", "/owner/smart-journey/settings", { activated: true });
  assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "external_booking", label: "OTS job", externalSource: "ots", date: DAY, time: "07:00", from: P.glengormley, to: P.dub, confirmed: true })).status, 201);
  await setOffersSwitch(kv, true, NOW);
  // These timings are about the Belfast–Dublin corridor setting (the whole-area setting is tested in check-smart-journey-service-area).
  await kv.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "belfast_dublin" }));
  const receipt = (from: typeof P.dub, to: typeof P.dub, over: Partial<QuoteReceiptClaims> = {}) =>
    signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label,
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: "11:00",
      returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 263.8, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 32.4,
      transferAmountGbp: 272.8, preserveBfsMinimumPence: false, distanceKm: 159, durationMinutes: 111, ...over }, SECRET, NOW.getTime());
  const at = (from: typeof P.dub, to: typeof P.dub) => async () => ({ pickup: { lat: from.lat, lng: from.lng }, dropoff: { lat: to.lat, lng: to.lng } });
  return { env, kv, data: (kv as unknown as { __data?: Map<string, string> }).__data, receipt, at };
}
const timed = async <T,>(f: () => Promise<T>) => {
  const t = Date.now();
  const v = await f();
  return { v, ms: Date.now() - t };
};

async function main() {
  const rows: string[] = [];
  const budgetMs = SJ_OFFER_BUDGET.routesDeadlineMs;

  // 1. Not eligible (outside the corridor): answered at once, no road lookups at all.
  {
    const s = await setup();
    const calls = { n: 0 };
    const rec = await s.receipt(P.cityHall, P.newry, { transferAmountGbp: 140, journeyFareGbp: 140, airportFixedCostsGbp: 0 });
    const t = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.cityHall, P.newry), innerRoutes: roadsWithDelay(5000, calls) }));
    assert.equal(t.v.reason, "outside_area:outside_corridor");
    assert.equal(calls.n, 0, "no road lookups for a journey outside the corridor");
    assert.ok(t.ms < 300, `answered in ${t.ms} ms`);
    rows.push(`Not eligible (Belfast → Newry): ${t.ms} ms, no offer, 0 road lookups`);
    ok(`1. not eligible: answered in ${t.ms} ms with no road lookups (even with a 5-second road service)`);
  }

  // 2. Eligible, normal road service; then the same journey again uses remembered routes.
  {
    const s = await setup();
    const calls = { n: 0 };
    const rec = await s.receipt(P.dub, P.cityHall);
    const first = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(150, calls) }));
    assert.ok(first.v.offer, `offer expected (${first.v.reason})`);
    const looked = calls.n;
    const second = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(150, calls) }));
    assert.ok(second.v.offer, "offer again");
    assert.equal(calls.n, looked, "second request: every route remembered, no new lookups");
    assert.ok((second.v.timing?.routes?.cached ?? 0) > 0);
    assert.ok(first.ms < budgetMs + 500 && second.ms < 500, `${first.ms} / ${second.ms} ms`);
    rows.push(`Eligible, road service 150 ms per lookup: first ${first.ms} ms (${looked} lookups), repeat ${second.ms} ms (all remembered) — offer £${first.v.offer!.priceGbp}`);
    ok(`2. eligible: offer in ${first.ms} ms with a 150 ms road service (${looked} lookups); the same journey again in ${second.ms} ms from remembered routes`);
  }

  // 3. Eligible, slow road service (5 s per lookup): time-boxed; estimates never give a discount.
  {
    const s = await setup();
    const calls = { n: 0 };
    const rec = await s.receipt(P.dub, P.cityHall);
    const t = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(5000, calls) }));
    assert.equal(t.v.offer, null, "slow roads → estimates → no discounted fare");
    assert.ok(t.ms < budgetMs + 700, `time-boxed: ${t.ms} ms (budget ${budgetMs} ms)`);
    rows.push(`Eligible, road service 5 s per lookup: ${t.ms} ms, no offer (${t.v.reason}); routes ${JSON.stringify(t.v.timing?.routes)}`);
    ok(`3. eligible with a 5-second road service: answered in ${t.ms} ms (budget ${budgetMs} ms), no offer, normal quote stands`);
  }

  // 4. Road service never answers: same bound.
  {
    const s = await setup();
    const calls = { n: 0 };
    const rec = await s.receipt(P.dub, P.cityHall);
    const t = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay("never", calls) }));
    assert.equal(t.v.offer, null);
    assert.ok(t.ms < budgetMs + 700, `${t.ms} ms`);
    rows.push(`Eligible, road service never answers: ${t.ms} ms, no offer`);
    ok(`4. road service that never answers: answered in ${t.ms} ms, no offer`);
  }

  // 5. Address lookup never answers: bounded by its own budget.
  {
    const s = await setup();
    const rec = await s.receipt(P.dub, P.cityHall);
    const t = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: () => new Promise(() => undefined), innerRoutes: roadsWithDelay(0, { n: 0 }) }));
    assert.deepEqual([t.v.offer, t.v.reason], [null, "locate_timeout"]);
    assert.ok(t.ms < SJ_OFFER_BUDGET.locateMs + 400, `${t.ms} ms`);
    rows.push(`Address lookup never answers: ${t.ms} ms, no offer (locate_timeout)`);
    ok(`5. address lookup that never answers: answered in ${t.ms} ms, no offer`);
  }

  // 6. Recovery: once the road service is back, offers resume (estimates were never remembered).
  {
    const s = await setup();
    const rec = await s.receipt(P.dub, P.cityHall);
    await findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay("never", { n: 0 }) });
    const t = await timed(() => findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(50, { n: 0 }) }));
    assert.ok(t.v.offer, `offers resume (${t.v.reason})`);
    ok(`6. after an outage, offers resume at once (${t.ms} ms): estimates are never remembered as roads`);
  }

  // 8. Any other slow step (here the reservation ledger never answers): the whole lookup is time-boxed too.
  {
    const s = await setup();
    const rec = await s.receipt(P.dub, P.cityHall);
    const hung = { ...s.env, BOOKING_RESERVATIONS: { idFromName: (n: string) => n, get: () => ({ fetch: () => new Promise(() => undefined) }) } };
    const t = await timed(() => findSmartJourneyOffer(hung as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }) }));
    // Since 20 Dec 2026 the owner's journeys are read from the ledger first: when it doesn't answer, they come from the
    // copy, and no offer is made on the copy, so the answer comes sooner (2.5 s) and says why.
    assert.deepEqual([t.v.offer, t.v.reason], [null, "diary_unverified"]);
    assert.equal(t.v.timing?.phase, "diary", "the timing names the slow step");
    assert.ok(t.ms < 2_500 + 400, `${t.ms} ms`);
    // A ledger that answers the journeys read but then never answers the offer's own check is still time-boxed.
    const real = (s.env as { BOOKING_RESERVATIONS?: { idFromName(n: string): unknown; get(id: unknown): { fetch(u: string, i: RequestInit): Promise<Response> } } }).BOOKING_RESERVATIONS;
    assert.ok(real, "the test ledger");
    const partly = { ...s.env, BOOKING_RESERVATIONS: { idFromName: (n: string) => real!.idFromName(n), get: (id: unknown) => ({ fetch: (u: string, i: RequestInit) => (JSON.parse(String(i.body ?? "{}")).op === "journeys_get" ? real!.get(id).fetch(u, i) : new Promise<Response>(() => undefined)) }) } };
    const t2 = await timed(() => findSmartJourneyOffer(partly as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }) }));
    assert.deepEqual([t2.v.offer, t2.v.reason], [null, "budget"]);
    assert.equal(t2.v.timing?.phase, "ledger", "the timing names the slow step");
    assert.ok(t2.ms < SJ_OFFER_BUDGET.totalMs + 400, `${t2.ms} ms`);
    rows.push(`Reservation ledger never answers: ${t.ms} ms, no offer (diary unverified); answers the diary but not the check: ${t2.ms} ms, no offer (budget; slow step: ${t2.v.timing?.phase})`);
    ok(`8. a ledger that never answers: no offer in ${t.ms} ms (the owner's journeys couldn't be read from it); one that answers the diary but not the offer check: no offer in ${t2.ms} ms (budget ${SJ_OFFER_BUDGET.totalMs} ms), slow step named`);
  }

  // 9. A search that runs out of time but finishes later in the background never records an offer.
  {
    const s = await setup();
    const rec = await s.receipt(P.dub, P.cityHall);
    const events = () => [...s.data!.keys()].filter((k) => k.startsWith("smart-journey:pilot:offer:")).length;
    // Normal case first: exactly one record per offer returned.
    const fine = await findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }) });
    assert.ok(fine.offer);
    assert.equal(events(), 1, "one record for the one offer returned");
    // Slow: the reservation ledger answers only after 7 s, so the 6 s budget ends the search first.
    const real = s.env.BOOKING_RESERVATIONS as unknown as { get: () => { fetch: (u: string, i: RequestInit) => Promise<Response> } };
    // (The owner's journeys are read at once: a slow journeys read now ends with no offer at 2.5 s, see 8.)
    const slow = { ...s.env, BOOKING_RESERVATIONS: { idFromName: (n: string) => n, get: () => ({ fetch: async (u: string, i: RequestInit) => { if (JSON.parse(String(i.body ?? "{}")).op !== "journeys_get") await sleep(7000); return real.get().fetch(u, i); } }) } };
    const late = await findSmartJourneyOffer(slow as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }) });
    assert.deepEqual([late.offer, late.reason], [null, "budget"]);
    await sleep(2500); // the abandoned search has now finished in the background
    assert.equal(events(), 1, "the abandoned search recorded nothing");
    // The report record can't be stored: the offer is not shown either (report and customers always match).
    const brokenStore = { get: async () => null, put: async () => { throw new Error("store down (test)"); }, list: async () => ({ keys: [], list_complete: true }) } as unknown as KVNamespace;
    const noRec = await findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }), reportStore: brokenStore });
    assert.deepEqual([noRec.offer, noRec.reason], [null, "report_unavailable"]);
    ok("9. a search that runs out of time records nothing, even when it finishes later; one record per offer actually returned; if the record can't be stored the offer isn't shown");
  }

  // 10. A report write that is slow but lands AFTER the timeout: the offer isn't shown, and it is never counted.
  //     Generated offers and offers actually displayed are counted separately (review, 17 Dec 14:31).
  {
    const s = await setup();
    const rec = await s.receipt(P.dub, P.cityHall);
    const realPut = (s.kv as unknown as { put: (k: string, v: string, o?: unknown) => Promise<void> }).put.bind(s.kv);
    const lateStore = Object.create(s.kv) as KVNamespace;
    (lateStore as unknown as { put: typeof realPut }).put = async (k: string, v: string, o?: unknown) => {
      if (k.startsWith("smart-journey:pilot:offer:")) await sleep(SJ_OFFER_BUDGET.recordMs + 800); // lands late
      return realPut(k, v, o);
    };
    const late = await findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }), reportStore: lateStore });
    assert.deepEqual([late.offer, late.reason], [null, "report_unavailable"], "not shown when the record is slow");
    await sleep(1200); // the slow record has now landed
    assert.equal([...s.data!.keys()].filter((k) => k.startsWith("smart-journey:pilot:offer:")).length, 1, "the late record did land");
    let rep = await pilotReport(s.kv, DAY, DAY);
    assert.deepEqual([rep.offersGenerated, rep.offersDisplayed], [0, 0], "…but it is never counted (marked withdrawn)");

    // A normal offer: generated 1, displayed 0 until the customer's screen shows it.
    const ok1 = await findSmartJourneyOffer(s.env as never, rec, { now: () => NOW, locate: s.at(P.dub, P.cityHall), innerRoutes: roadsWithDelay(0, { n: 0 }) });
    assert.ok(ok1.offer);
    rep = await pilotReport(s.kv, DAY, DAY);
    assert.deepEqual([rep.offersGenerated, rep.offersDisplayed, rep.acceptanceRatePercent], [1, 0, null]);
    // The website reports it displayed (signed token only); repeats are harmless; forged tokens count nothing.
    assert.equal((await markSmartJourneyOfferShown(s.env as never, ok1.offer!.token, { now: () => NOW })).counted, true);
    await markSmartJourneyOfferShown(s.env as never, ok1.offer!.token, { now: () => NOW });
    assert.equal((await markSmartJourneyOfferShown(s.env as never, ok1.offer!.token.slice(0, -2) + "xx", { now: () => NOW })).counted, false, "a forged token counts nothing");
    assert.equal((await markSmartJourneyOfferShown(s.env as never, "made-up", { now: () => NOW })).counted, false);
    rep = await pilotReport(s.kv, DAY, DAY);
    assert.deepEqual([rep.offersGenerated, rep.offersDisplayed], [1, 1], "displayed counted once, from the customer's screen");
    // The website's card reports itself as displayed, once, with the token only.
    const card = readFileSync("src/components/SmartJourneyOfferCard.tsx", "utf8");
    assert.match(card, /useEffect\(\(\) => \{\s*reportSmartJourneyOfferShown\(offer\.token\);\s*\}, \[offer\.token\]\)/);
    // The fare on the quote screen (owner decision, 22 Dec 2026) reports itself the same way.
    const quoteOffer = readFileSync("src/components/SmartJourneyQuoteOffer.tsx", "utf8");
    assert.match(quoteOffer, /useEffect\(\(\) => \{\s*reportSmartJourneyOfferShown\(offer\.token\);\s*\}, \[offer\.token\]\)/);
    ok("10. a report record landing after the timeout is never counted (offer not shown, marked withdrawn); 'generated' and 'displayed' are separate; displayed comes only from the customer's screen with a valid signed token");
  }

  // 7. The ordinary instant quote never waits for Smart Journey.
  {
    assert.ok(!/smart-journey-offers|findSmartJourneyOffer/.test(readFileSync("workers/addresses/src/quote-handlers.ts", "utf8")), "the quote handler never calls Smart Journey");
    const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
    assert.match(card, /useEffect\(\(\) => \{\s*setSmartJourneyOffer\(null\);[\s\S]{0,200}void fetchSmartJourneyOffer\(smartJourneyReceipt, controller\.signal\)/, "the website asks for an offer only after the quote is shown, in the background");
    assert.match(readFileSync("workers/addresses/src/index.ts", "utf8"), /resolve\(\{ offer: null, reason: "timeout" \}\), 8000\)/, "the endpoint's own 8-second safety net is still there");
    ok("7. the instant quote never calls or waits for Smart Journey; the offer is fetched afterwards in the background; the 8-second safety net remains");
  }

  console.log("\nTimings:\n" + rows.map((r) => `  - ${r}`).join("\n"));
  console.log(`\nAll ${passed} offer-speed checks passed. Fictional journeys; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
