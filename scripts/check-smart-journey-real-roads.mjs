/**
 * Smart Journey Stage 2c: verify matching and discount pricing on REAL road routes (OSRM), before activation.
 *
 * Runs the real code in-process: the normal website quote tool (for the normal fare), the Smart Journey
 * matcher, the Smart Journey pricing and the offer builder, with the public road router for every route.
 * Nothing is written anywhere: the reservation ledger and settings live in memory for this run only.
 *
 * Pricing settings: if LIVE_WORKER_URL and LIVE_OWNER_KEY are set, the live pricing and Smart Journey pricing
 * settings are READ (GET only) so the figures match production; otherwise the repo defaults are used.
 *
 * Run (needs network to router.project-osrm.org): npx tsx scripts/check-smart-journey-real-roads.mjs
 */
import assert from "node:assert/strict";

const { BookingReservations } = await import("../workers/addresses/src/booking-reservations-do.ts");
const { createOsrmRouteProvider } = await import("../shared/smart-journey-core.ts");
const { signQuoteReceipt } = await import("../workers/addresses/src/quote-receipt.ts");
const { findSmartJourneyOffer, setOffersSwitch } = await import("../workers/addresses/src/smart-journey-offers.ts");
const { handleOwnerSmartJourney } = await import("../workers/addresses/src/smart-journey-handlers.ts");
const { priceWithMainQuoteTool, mainQuoteRequestBody } = await import("../workers/addresses/src/main-quote-pricing.ts");

function fakeNamespace() {
  const storage = new Map();
  let chain = Promise.resolve();
  const state = {
    storage: {
      async list({ prefix }) { return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
      async get(key) { return storage.has(key) ? structuredClone(storage.get(key)) : undefined; },
      async put(entries) { for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v)); },
      async delete(keys) { for (const k of keys) storage.delete(k); },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
    blockConcurrencyWhile(fn) { const next = chain.then(fn, fn); chain = next.catch(() => undefined); return next; },
  };
  const instance = new BookingReservations(state, {});
  return { idFromName: (n) => n, get: () => ({ fetch: (url, init) => instance.fetch(new Request(url, init)) }) };
}
function fakeKv(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    async get(key, type) { const v = data.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
    async list(opts) { return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" }; },
  };
}

// ── Settings: live (read-only) or defaults ───────────────────────────────────────────────────
const LIVE = (process.env.LIVE_WORKER_URL || "").replace(/\/+$/, "");
const KEY = process.env.LIVE_OWNER_KEY || "";
let livePricing = null;
let liveSj = null;
let settingsSource = "repository defaults";
if (LIVE && KEY) {
  const get = async (path) => {
    const r = await fetch(`${LIVE}${path}`, { headers: { Accept: "application/json", "X-Owner-Key": KEY } });
    return r.ok ? r.json() : null;
  };
  livePricing = (await get("/owner/pricing"))?.settings ?? null;
  liveSj = await get("/owner/smart-journey/pricing");
  if (livePricing && liveSj) settingsSource = "live settings (read only)";
}

// ── Places (fixed coordinates: geocoding is not under test) ──────────────────────────────────
const P = {
  belfast: { label: "Donegall Square North, Belfast BT1 5GS, UK", lat: 54.5967, lng: -5.9302 },
  lisburn: { label: "Market Square, Lisburn BT28 1AG, UK", lat: 54.5112, lng: -6.0432 },
  portadown: { label: "High Street, Portadown BT62 1HZ, UK", lat: 54.4226, lng: -6.444 },
  armagh: { label: "The Mall, Armagh BT61 9AL, UK", lat: 54.3489, lng: -6.6524 },
  newry: { label: "Hill Street, Newry BT34 1AR, UK", lat: 54.1751, lng: -6.3402 },
  dublin: { label: "O'Connell Street Upper, Dublin 1, Ireland", lat: 53.3509, lng: -6.2603 },
  ballymena: { label: "Wellington Street, Ballymena BT43 6AB, UK", lat: 54.8636, lng: -6.2763 },
  bfs: { label: "Belfast International Airport (BFS)", lat: 54.6575, lng: -6.2158, airportCode: "BFS" },
};
// A weekday about three weeks ahead (no night or weekend surcharge muddying the comparison).
const day = (() => {
  const d = new Date(Date.now() + 21 * 86_400_000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const SECRET = "real-roads-check-secret";
const GOOGLE_KEY = process.env.GOOGLE_PLACES_API_KEY || "";
const OWNER_KEY = "real-roads-owner";

const roads = createOsrmRouteProvider({ headers: { "User-Agent": "MyAirportTaxiNI/1.0 (+https://www.myairporttaxini.co.uk/contact/)", Referer: "https://www.myairporttaxini.co.uk/" } });

async function scenario({ name, drive, passenger, time = "10:00", driveTime = "10:00", expectOffer }) {
  const kv = fakeKv(livePricing ? { "owner:pricing-settings": JSON.stringify(livePricing) } : {});
  const env = { BOOKING_RESERVATIONS: fakeNamespace(), BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY, GOOGLE_PLACES_API_KEY: GOOGLE_KEY };
  const owner = (method, path, body) =>
    handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env, { routes: roads });
  await owner("POST", "/owner/smart-journey/settings", { activated: true });
  if (liveSj?.settings) {
    const saved = await owner("POST", "/owner/smart-journey/pricing", { settings: liveSj.settings });
    assert.equal(saved.status, 200, "live Smart Journey pricing settings loaded");
  }
  const added = await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: `Drive ${drive[0].label} → ${drive[1].label}`, date: day, time: driveTime, from: drive[0], to: drive[1] });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await setOffersSwitch(kv, true, new Date());

  // The normal fare, from the website's own quote tool on real roads.
  // Like the live Worker: with profitability protection on, addresses are located on the server (Google),
  // never from coordinates the browser sends.
  const quoteEnv = { TRACKING_STORE: kv, QUOTE_RECEIPT_SECRET: SECRET, GOOGLE_PLACES_API_KEY: GOOGLE_KEY };
  const airport = passenger[0].airportCode ?? null;
  const body = { ...mainQuoteRequestBody({ pickupAddress: passenger[0].label, dropoffAddress: passenger[1].label, ...(airport ? { airportCode: airport, fromAirport: true } : {}), returnJourney: false, outboundDate: day, outboundTime: time, passengers: 2, suitcases: 1, vehicleChoice: "Saloon" }), pickupLat: passenger[0].lat, pickupLng: passenger[0].lng, dropoffLat: passenger[1].lat, dropoffLng: passenger[1].lng, quoteProtocol: "optional-terminal-access-v4" };
  const normal = await priceWithMainQuoteTool(body, quoteEnv);
  assert.ok(normal.ok, `${name}: normal quote failed: ${normal.message}`);

  const rideRoute = await roads(passenger[0], passenger[1]);
  const receipt = await signQuoteReceipt({
    pricingVersion: 1, pickupPlaceId: "", dropoffPlaceId: "", pickupAddress: passenger[0].label, dropoffAddress: passenger[1].label,
    vehicleType: normal.vehicleType || "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 1, outboundDate: day, outboundTime: time,
    returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: normal.journeyFareGbp ?? normal.amount, airportFixedCostsGbp: normal.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: 0, transferAmountGbp: normal.amount, preserveBfsMinimumPence: false, distanceKm: Math.max(0.1, rideRoute.miles * 1.609344), durationMinutes: Math.max(1, rideRoute.minutes),
  }, SECRET, Date.now());
  const locate = async () => ({ pickup: { lat: passenger[0].lat, lng: passenger[0].lng }, dropoff: { lat: passenger[1].lat, lng: passenger[1].lng } });
  const found = await findSmartJourneyOffer(env, receipt, { routes: roads, ...(GOOGLE_KEY ? {} : { locate }) });

  // The owner's preview gives the road figures behind the decision.
  const pv = await owner("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: passenger[0], to: passenger[1], date: day, time, type: airport ? "airport_collection" : "standard" }, normalFareGbp: normal.amount });
  const c = pv.body?.candidates?.[0];
  const r = {
    withoutPassenger: await roads(drive[0], drive[1]),
    toPickup: await roads(drive[0], passenger[0]),
    passenger: await roads(passenger[0], passenger[1]),
    onward: await roads(passenger[1], drive[1]),
  };
  const fmt = (x) => (x ? `${x.miles} mi / ${x.minutes} min (${x.source})` : "—");
  const allRoad = c ? [r.toPickup, r.passenger, r.onward, r.withoutPassenger].every((x) => x?.source === "road") : false;
  const offer = found.offer;
  console.log(`\n## ${name}`);
  console.log(`- Drive: ${drive[0].label} → ${drive[1].label}, 10:00 · Passenger: ${passenger[0].label} → ${passenger[1].label}, asks ${time}`);
  console.log(`- Normal website fare (real roads): £${normal.amount.toFixed(2)}`);
  if (c) {
    console.log(`- Drive without passenger: ${fmt(r.withoutPassenger)}`);
    console.log(`- To the passenger: ${fmt(r.toPickup)} · Ride: ${fmt(r.passenger)} · Onward: ${fmt(r.onward)}`);
    console.log(`- Extra for the passenger: ${c.extraMiles} mi · Match: ${c.matchType} · Rating: ${c.rating}`);
    console.log(`- Why: ${(c.reasons || []).join("; ")}`);
    if (c.offer?.offer) console.log(`- Pricing: ${(c.offer.explanation || []).join(" · ")}`);
  }
  console.log(`- Customer offer: ${offer ? `£${offer.priceGbp} instead of £${offer.normalFareGbp} (save £${offer.savingGbp}) at ${offer.pickupTime}` : `none (${found.reason})`}`);
  const airportOk = !airport || !offer || (offer.airportCollection && offer.pickupTime >= time && offer.requestedTime === time);
  if (airport && offer) console.log(`- Airport collection: flight lands ${offer.requestedTime} (unchanged), driver meets the passenger at ${offer.pickupTime}`);
  const pass = (expectOffer ? Boolean(offer) : !offer) && (offer ? allRoad : true) && airportOk && (!offer || (offer.priceGbp < offer.normalFareGbp && offer.priceGbp > 0));
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${offer && !allRoad ? " (offer made on an estimated route!)" : ""}`);
  return pass;
}

console.log(`# Smart Journey on real road routes — ${day} — ${settingsSource}; addresses located ${GOOGLE_KEY ? "by the server (as live)" : "from fixed coordinates"}`);
const results = [];
results.push(await scenario({ name: "Belfast → Armagh, same journey (full route)", drive: [P.belfast, P.armagh], passenger: [P.belfast, P.armagh], expectOffer: true }));
results.push(await scenario({ name: "Belfast → Dublin, same journey (full route)", drive: [P.belfast, P.dublin], passenger: [P.belfast, P.dublin], expectOffer: true }));
results.push(await scenario({ name: "Partial route: Newry → Dublin on a Belfast → Dublin drive", drive: [P.belfast, P.dublin], passenger: [P.newry, P.dublin], time: "10:45", expectOffer: true }));
results.push(await scenario({ name: "Partial route: Lisburn → Portadown on a Belfast → Armagh drive", drive: [P.belfast, P.armagh], passenger: [P.lisburn, P.portadown], time: "10:15", expectOffer: true }));
results.push(await scenario({ name: "Airport collection: BFS → Belfast on a BFS → Belfast drive (landing 10:45)", drive: [P.bfs, P.belfast], passenger: [P.bfs, P.belfast], time: "10:45", driveTime: "11:00", expectOffer: true }));
results.push(await scenario({ name: "Off route: Belfast → Ballymena on a Belfast → Armagh drive (no offer)", drive: [P.belfast, P.armagh], passenger: [P.belfast, P.ballymena], expectOffer: false }));
const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? `${failed} scenario(s) FAILED` : `All ${results.length} real-road scenarios passed.`}`);
process.exit(failed ? 1 : 0);
