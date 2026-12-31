/**
 * Belfast city centre ↔ Belfast City Airport price (owner, 30 Dec 2026), and Belfast International (owner, 31 Dec 2026).
 *
 *   npm run test:safe -- scripts/check-city-centre-fare.ts
 *
 * The real calculator, quote route, saved quote, payment step and home page prices, with in-memory storage and
 * stand-in maps and payments. Fictional customer, public landmarks. Nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { DEFAULT_BFS_CITY_CENTRE_FARE, DEFAULT_CITY_CENTRE_FARE, isBelfastCityCentre, normalizeCityCentreFare, validateCityCentreFareInput } from "../shared/city-centre-fare";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import { defaultOwnerPricingSettings, diffOwnerPricingSettings, normalizeOwnerPricingSettings, toPublicOwnerPricingConfig, validateOwnerPricingInput } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { buildOwnerFareBreakdown } from "../src/lib/owner-fare-breakdown";
import { defaultProfitabilitySettings } from "../src/lib/owner-profitability-settings";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import worker from "../workers/addresses/src/index";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { buildAuthoritativeSavedQuotePricing } from "../workers/addresses/src/saved-quote-handlers";
import { currentStartingFares } from "../workers/addresses/src/starting-fares";

const EXECUTIVE = "Executive Saloon (1–4 passengers)";
const WEEKDAY = { outboundDate: "2026-11-13", outboundTime: "12:00" };
const SATURDAY = { outboundDate: "2026-11-14", outboundTime: "12:00" };
const NIGHT = { outboundDate: "2026-11-13", outboundTime: "05:00" };
const at = (code: string) => SERVED_AIRPORTS.find((a) => a.code === code)!;
const HALL = { address: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", lat: 54.5964, lng: -5.9301, km: 7 };
/** Outside the circle, with a city centre postcode typed in. */
const QUEENS = { address: "Queen's University Belfast, University Road, BT1 5GS, Belfast", lat: 54.5844, lng: -5.9342, km: 8 };
const BANGOR = { address: "Bangor Castle, Bangor BT20 4BT, UK", lat: 54.6536, lng: -5.6689, km: 19 };

/** The live public settings of 30 Dec 2026 that bear on these journeys. */
function settings(fare?: number, enabled = true, nightExtraGbp = 9) {
  const s = { ...defaultOwnerPricingSettings(), profitability: defaultProfitabilitySettings() };
  s.version = 465;
  s.bfsMinimumSaloonFareGbp = 49;
  s.bhdMinimumSaloonFareGbp = 37;
  s.saloon = { minimumFareGbp: 30, floorMiles: 4, knots: [[4, 30], [6, 30], [8, 32], [10, 36], [12, 45], [15, 53], [20, 61], [50, 132], [100, 249]].map(([miles, fareGbp]) => ({ miles: miles!, fareGbp: fareGbp! })) };
  s.saloonFormula = { ...s.saloonFormula!, enabled: false };
  s.estate = { upliftGbp: 9 };
  s.terminalAccess = { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true };
  s.specialDateFares = [];
  s.christmas = { ...s.christmas!, enabled: false };
  s.evening = { enabled: true, surchargeRate: 0.1, startMinutes: 1080, endMinutes: 1320 };
  s.night = { enabled: true, surchargeRate: 0.1, startMinutes: 1320, endMinutes: 600 };
  s.weekend = { enabled: true, surchargeRate: 0.1, days: [0, 6] };
  s.profitability = { ...s.profitability, positioningChargeEnabled: true, positioningFreeMiles: 0, positioningRatePerMileGbp: 0.2 };
  if (fare != null) s.cityCentreFare = { enabled, saloonFareGbp: fare, nightExtraGbp };
  return s;
}
/** Belfast International switched on, with the City Airport price as he has it live. */
function bfs(fare = 57, enabled = true, nightExtraGbp = 0) {
  return { ...settings(29), bfsCityCentreFare: { enabled, saloonFareGbp: fare, nightExtraGbp } };
}
type Settings = ReturnType<typeof settings>;
type Spot = typeof HALL;

/** What the customer pays: the calculator, then the airport charge and rounding, as the quote page puts them together. */
function pays(s: Settings, o: { spot?: Spot; code?: "BHD" | "BFS" | "DUB"; from?: boolean; vehicle?: string; when?: typeof WEEKDAY; back?: boolean; pinned?: boolean } = {}) {
  const { spot = HALL, code = "BHD", from = false, vehicle = SALOON_VEHICLE, when = WEEKDAY, back = false, pinned = true } = o;
  const air = at(code);
  const quote = calculateAuthoritativeWebsiteQuote({
    airportCode: code, fromAirport: from, pickupAddress: from ? air.formattedAddress : spot.address, dropoffAddress: from ? spot.address : air.formattedAddress,
    destinationLat: from ? spot.lat : air.lat, destinationLng: from ? spot.lng : air.lng,
    corridorEndpoints: pinned ? (from ? { pickup: air, dropoff: spot } : { pickup: spot, dropoff: air }) : undefined,
    returnJourney: back, ...when, returnDate: back ? "2026-11-20" : undefined, returnTime: back ? "12:00" : undefined,
    passengers: 1, suitcases: 1, vehicleType: vehicle as typeof SALOON_VEHICLE, routeMetrics: { distanceKm: code === "DUB" ? 158 : code === "BFS" ? 29 : spot.km, durationMinutes: 15 }, positioningChargeGbp: 2, pricing: s,
  });
  assert.ok(quote.ok, JSON.stringify(quote));
  const access = quoteAirportAccessCharges({ airportCode: code, fromAirport: from, returnJourney: back, outboundChoice: "free", returnChoice: "free", fees: s.meetGreet, terminalAccessFees: s.terminalAccess });
  return { quote, total: composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp!, airportFixedCostsGbp: quote.airportFixedCostsGbp, nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp,
    airportAccessChargeGbp: access.airportAccessChargeGbp, returnJourney: back, preserveFixedFarePence: quote.preserveBfsMinimumPence,
  }).finalAmountPayableGbp };
}
const total = (...a: Parameters<typeof pays>) => pays(...a).total;
async function check(name: string, run: () => Promise<void> | void) { await run(); console.log(`OK  ${name}`); }

function memory(s: Settings) {
  const data = new Map([["owner:pricing-settings", JSON.stringify(s)]]);
  return { data, async get(k: string, t?: string) { const v = data.get(k); return v == null ? null : t === "json" ? JSON.parse(v) : v; }, async put(k: string, v: string) { data.set(k, v); }, async delete(k: string) { data.delete(k); }, async list() { return { keys: [], list_complete: true }; } } as unknown as KVNamespace & { data: Map<string, string> };
}

async function main() {
  await check("off by default, and off it changes no price at all", () => {
    assert.deepEqual(DEFAULT_CITY_CENTRE_FARE, { enabled: false, saloonFareGbp: 29, nightExtraGbp: 9 });
    assert.equal(normalizeOwnerPricingSettings({ ...settings(), cityCentreFare: undefined }).cityCentreFare?.enabled, false);
    for (const spot of [HALL, QUEENS, BANGOR]) for (const from of [false, true]) for (const when of [WEEKDAY, SATURDAY, NIGHT]) for (const vehicle of [SALOON_VEHICLE, ESTATE_VEHICLE])
      assert.deepEqual(pays(settings(29, false), { spot, from, when, vehicle }), pays(settings(), { spot, from, when, vehicle }));
    assert.equal(total(settings()), 43, "today's live price");
  });

  await check("on at £29: £29 both ways on a weekday daytime, the surcharge kept at weekends", () => {
    const s = settings(29);
    for (const from of [false, true]) {
      assert.equal(total(s, { from }), 29);
      const normal = pays(s, { from, when: SATURDAY });
      assert.equal(normal.quote.journeyFareGbp, 27.5);
      assert.equal(normal.quote.nightWeekendSurchargeGbp, 2.5);
      assert.equal(normal.total, 32, "£31.50, rounded as every fare is");
    }
    for (const fare of [20, 35, 60]) assert.equal(total(settings(fare)), fare, "the dashboard price is the price, higher or lower");
  });

  await check("at night £9 is added: £38, on any day, never on top of another surcharge, and the card still says £29", async () => {
    const s = settings(29);
    const night = (date: string, time: string) => ({ outboundDate: date, outboundTime: time });
    for (const from of [false, true]) {
      // His Night hours are 22:00 to 10:00. 13 Nov 2026 is a Friday, 14 Nov a Saturday.
      for (const when of [NIGHT, night("2026-11-13", "22:00"), night("2026-11-13", "09:59"), night("2026-11-14", "05:00"), night("2026-11-14", "23:30")]) {
        assert.equal(total(s, { from, when }), 38, JSON.stringify(when));
        assert.equal(pays(s, { from, when }).quote.nightWeekendSurchargeGbp, 9);
      }
      assert.equal(total(s, { from, when: night("2026-11-13", "10:00") }), 29);
      assert.equal(total(s, { from, when: night("2026-11-13", "19:00") }), 32, "evening keeps its percentage");
    }
    assert.equal(total(s, { vehicle: ESTATE_VEHICLE, when: NIGHT }), 47);
    assert.equal(total(settings(29, true, 0), { when: NIGHT }), 32, "£0 keeps the night percentage");
    const holiday = settings(29);
    holiday.specialDateFares = [{ name: "Holiday", enabled: true, start: "2026-11-13T00:00", end: "2026-11-13T23:59", annual: false, direction: "all", venue: "", rate: 0.5 }];
    assert.equal(total(holiday, { when: NIGHT }), 42, "a dearer holiday rate (£12.50) wins, and £9 is not added to it");
    const off = settings(29);
    off.night = { ...off.night, enabled: false };
    assert.equal(total(off, { when: NIGHT }), 29, "no night charge while his night surcharge is switched off");
    // A return: only the leg at night carries it, and both share the 5% discount.
    assert.equal(pays(s, { back: true, when: NIGHT }).quote.journeyFareGbp, 56.05);
    for (const o of [{ spot: QUEENS }, { spot: BANGOR }, { code: "BFS" as const }]) assert.equal(total(s, { ...o, when: NIGHT }), total(settings(), { ...o, when: NIGHT }), "other journeys keep the night percentage");
    assert.deepEqual((await currentStartingFares({ TRACKING_STORE: memory(s) }, new Date("2027-01-12T12:00:00Z")))!.BHD, { toAirportGbp: 29, fromAirportGbp: 29 });
  });

  await check("Estate adds its supplement, a return takes the usual discount, and other vehicles keep their price", () => {
    const s = settings(29);
    assert.equal(total(s, { vehicle: ESTATE_VEHICLE }), 38);
    assert.equal(pays(s, { back: true }).quote.journeyFareGbp, 47.5, "2 × £25 less 5%");
    const off = pays(settings(), { vehicle: EXECUTIVE });
    assert.deepEqual(pays(s, { vehicle: EXECUTIVE }), off);
  });

  await check("only the city centre and only Belfast City Airport", () => {
    const s = settings(29);
    for (const from of [false, true]) {
      for (const spot of [QUEENS, BANGOR]) assert.equal(total(s, { spot, from }), total(settings(), { spot, from }), spot.address);
      for (const code of ["BFS", "DUB"] as const) assert.equal(total(s, { code, from }), total(settings(), { code, from }), code);
    }
    assert.equal(total(s, { spot: QUEENS }), 43, "a typed city centre postcode does not earn the price");
    assert.equal(total(s, { pinned: false }), 43, "nor does an address the server has not placed");
    // City centre: Grand Central Station, Cathedral Quarter, Shaftesbury Square, City Quays. Not Titanic Belfast.
    for (const [lat, lng] of [[54.5947, -5.9378], [54.6028, -5.9266], [54.5889, -5.9341], [54.6063, -5.9215]]) assert.equal(isBelfastCityCentre({ lat: lat!, lng: lng! }), true, `${lat}`);
    assert.equal(isBelfastCityCentre({ lat: 54.6081, lng: -5.9099 }), false);
    assert.equal(isBelfastCityCentre(null), false);
    assert.equal(isBelfastCityCentre({ lat: Number.NaN, lng: 0 }), false);
  });

  await check("the airport charge is inside the price while it is always included, and extra while it is optional", () => {
    const optional = settings(29);
    optional.terminalAccess = { bfsGbp: 5, bhdGbp: 4 };
    assert.equal(total(optional), 29);
    const dearer = settings(29);
    dearer.terminalAccess = { bfsGbp: 5, bhdGbp: 6, alwaysIncluded: true };
    assert.equal(total(dearer), 29, "a new airport charge does not move the advertised price");
  });

  await check("settings: checked on saving, kept by an older dashboard, listed in the change history, never a guessed price", async () => {
    for (const bad of [{ enabled: true, saloonFareGbp: 28.5 }, { enabled: true, saloonFareGbp: 3 }, { enabled: true, saloonFareGbp: 999 }, { enabled: true, saloonFareGbp: "29" }, { enabled: "yes", saloonFareGbp: 29 }, { enabled: true }, { enabled: true, saloonFareGbp: 29, nightExtraGbp: -1 }, { enabled: true, saloonFareGbp: 29, nightExtraGbp: 9.5 }, { enabled: true, saloonFareGbp: 29, nightExtraGbp: null }, 5]) {
      assert.ok(validateCityCentreFareInput(bad).length, JSON.stringify(bad));
      assert.equal(validateOwnerPricingInput({ ...settings(), cityCentreFare: bad }).ok, false);
    }
    assert.deepEqual(validateCityCentreFareInput(undefined), []);
    assert.equal(normalizeCityCentreFare({ enabled: true, saloonFareGbp: 0 }).enabled, false);
    assert.deepEqual(diffOwnerPricingSettings(settings(29, false), settings(31)).map((c) => [c.oldValue, c.newValue]), [["OFF", "ON"], ["£29.00", "£31.00"]]);
    assert.deepEqual(toPublicOwnerPricingConfig(settings(29)).cityCentreFare, { enabled: true, saloonFareGbp: 29, nightExtraGbp: 9 });
    const store = memory(settings(29));
    const { cityCentreFare: _unknownToIt, ...older } = await getOwnerPricingSettings(store);
    void _unknownToIt;
    await saveOwnerPricingSettings(store, older);
    assert.deepEqual((await getOwnerPricingSettings(store)).cityCentreFare, { enabled: true, saloonFareGbp: 29, nightExtraGbp: 9 });
  });

  await check("the owner's breakdown explains the price to the penny", () => {
    for (const vehicleType of [SALOON_VEHICLE, ESTATE_VEHICLE]) for (const when of [WEEKDAY, SATURDAY, NIGHT]) {
      const { quote } = pays(settings(29), { vehicle: vehicleType, when });
      assert.equal(quote.cityCentreSaloonFareGbp, 25);
      const b = buildOwnerFareBreakdown({ pricing: settings(29), vehicleType, distanceKm: 7, airportCode: "BHD", fromAirport: false, returnJourney: false, schedule: when, positioningChargeGbp: 2, finalAmountGbp: quote.amount, airportFixedCostsGbp: quote.airportFixedCostsGbp, cityCentreSaloonFareGbp: quote.cityCentreSaloonFareGbp });
      assert.deepEqual(b.otherAdjustments, []);
      assert.ok(b.notes.some((n) => n.startsWith("Belfast city centre")) && !b.notes.some((n) => n.includes("Derry")));
    }
  });

  await check("Belfast International: off by default and changes nothing; on at £57 it is £57 both ways, £5 access inside", async () => {
    assert.deepEqual(DEFAULT_BFS_CITY_CENTRE_FARE, { enabled: false, saloonFareGbp: 57, nightExtraGbp: 0 });
    assert.equal(normalizeOwnerPricingSettings({ ...settings(), bfsCityCentreFare: undefined }).bfsCityCentreFare?.enabled, false);
    const spots = [HALL, QUEENS, BANGOR], codes = ["BHD", "BFS", "DUB"] as const;
    for (const spot of spots) for (const code of codes) for (const from of [false, true]) for (const when of [WEEKDAY, SATURDAY, NIGHT]) for (const vehicle of [SALOON_VEHICLE, ESTATE_VEHICLE, EXECUTIVE]) for (const back of [false, true]) {
      const o = { spot, code, from, when, vehicle, back };
      assert.deepEqual(pays(bfs(57, false), o), pays(settings(29), o), "off");
      if (code !== "BFS" || spot !== HALL || vehicle === EXECUTIVE) assert.deepEqual(pays(bfs(), o), pays(settings(29), o), `on, other journey ${code} ${spot.address}`);
    }
    for (const from of [false, true]) {
      const o = { code: "BFS" as const, from };
      assert.equal(total(bfs(), o), 57);
      assert.equal(pays(bfs(), o).quote.journeyFareGbp, 52);
      assert.equal(total(bfs(), { ...o, vehicle: ESTATE_VEHICLE }), 66);
      for (const when of [SATURDAY, NIGHT, { outboundDate: "2026-11-13", outboundTime: "19:00" }]) {
        assert.equal(pays(bfs(), { ...o, when }).quote.nightWeekendSurchargeGbp, 5.2, "the ordinary 10%, once");
        assert.equal(total(bfs(), { ...o, when }), 62);
      }
      assert.equal(total(bfs(57, true, 9), { ...o, when: NIGHT }), 66, "his own night extra, if he sets one");
      assert.equal(total(bfs(50), o), 50, "below the airport minimum: the price he sets is the price");
      assert.equal(total(bfs(), { ...o, pinned: false }), total(settings(29), o), "an address the server has not placed");
    }
    assert.equal(pays(bfs(), { code: "BFS", back: true }).quote.journeyFareGbp, 98.8, "2 × £52 less 5%");
    assert.equal(validateOwnerPricingInput({ ...settings(), bfsCityCentreFare: { enabled: true, saloonFareGbp: 5 } }).ok, false);
    assert.match(validateCityCentreFareInput({ saloonFareGbp: 5 }, "Belfast International")[0]!, /Belfast International price/);
    assert.deepEqual(diffOwnerPricingSettings(bfs(57, false), bfs(59)).map((c) => [c.oldValue, c.newValue]), [["OFF", "ON"], ["£57.00", "£59.00"]]);
    const store = memory(bfs());
    const { bfsCityCentreFare: _unknownToIt, ...older } = await getOwnerPricingSettings(store);
    void _unknownToIt;
    await saveOwnerPricingSettings(store, older);
    assert.deepEqual((await getOwnerPricingSettings(store)).bfsCityCentreFare, { enabled: true, saloonFareGbp: 57, nightExtraGbp: 0 });
    for (const vehicleType of [SALOON_VEHICLE, ESTATE_VEHICLE]) for (const when of [WEEKDAY, SATURDAY, NIGHT]) {
      const { quote } = pays(bfs(), { code: "BFS", vehicle: vehicleType, when });
      const b = buildOwnerFareBreakdown({ pricing: bfs(), vehicleType, distanceKm: 29, airportCode: "BFS", fromAirport: false, returnJourney: false, schedule: when, positioningChargeGbp: 2, finalAmountGbp: quote.amount, airportFixedCostsGbp: quote.airportFixedCostsGbp, cityCentreSaloonFareGbp: quote.cityCentreSaloonFareGbp });
      assert.deepEqual(b.otherAdjustments, []);
      assert.ok(b.notes.some((n) => n.startsWith("Belfast city centre ↔ Belfast International price")));
    }
  });

  await check("the home page card, the quote page, a saved quote and the payment all give the same price", async () => {
    const realFetch = globalThis.fetch;
    const RealDate = Date;
    let now = RealDate.parse("2026-10-22T12:00:00Z");
    globalThis.Date = class extends RealDate {
      constructor(...a: unknown[]) { if (a.length) super(...(a as [string])); else super(now); }
      static now() { return now; }
    } as DateConstructor;
    const quiet = { log: console.log, warn: console.warn, error: console.error };
    let charged = 0;
    let longTrip = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "places.googleapis.com") return Response.json({ id: "test-hall", formattedAddress: HALL.address, displayName: { text: "Belfast City Hall" }, types: ["premise"], location: { latitude: HALL.lat, longitude: HALL.lng }, addressComponents: [{ longText: "BT1 5GS", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
      if (url.pathname.includes("/route/v1/")) return Response.json({ code: "Ok", routes: [{ distance: longTrip ? 29000 : 7000, duration: 720 }] });
      if (url.hostname === "api.sumup.com" && request.method === "POST") {
        const body = (await request.json()) as { amount: number; checkout_reference: string };
        charged = body.amount;
        return Response.json({ id: "test-checkout", checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/test", status: "PENDING", amount: body.amount }, { status: 201 });
      }
      if (url.hostname === "api.mailchannels.net") return Response.json({}); // the owner's payment alert, not sent
      throw new Error(`Unexpected outside call ${url.hostname}${url.pathname}`);
    }) as typeof fetch;
    try {
      console.log = () => {};
      console.warn = () => {};
      console.error = () => {};
      const origin = "https://www.myairporttaxini.co.uk";
      for (const code of ["BHD", "BFS"] as const) for (const signed of [true, false]) for (const from of [false, true]) for (const when of [WEEKDAY, SATURDAY, NIGHT]) for (const vehicle of [SALOON_VEHICLE, ESTATE_VEHICLE]) {
        const air = at(code);
        // A new airport is a new set of settings: move the clock past the Worker's short settings cache.
        if (longTrip !== (code === "BFS")) now += 60 * 60_000;
        longTrip = code === "BFS";
        // Belfast International with the City Airport price off, so its own switch is what gets the route placed.
        const s = code === "BFS" ? { ...bfs(), cityCentreFare: { ...DEFAULT_CITY_CENTRE_FARE } } : settings(29);
        const env = { TRACKING_STORE: memory(s), GOOGLE_PLACES_API_KEY: "test", SUMUP_API_KEY: "test", SUMUP_MERCHANT_CODE: "test", PUBLIC_SITE_ORIGIN: origin, ...(signed ? { QUOTE_RECEIPT_SECRET: "test-secret" } : {}) };
        const ends = from ? { pickupAddress: air.formattedAddress, dropoffAddress: HALL.address, pickupPlaceId: air.placeId, dropoffPlaceId: "test-hall" } : { pickupAddress: HALL.address, dropoffAddress: air.formattedAddress, pickupPlaceId: "test-hall", dropoffPlaceId: air.placeId };
        const reply = await handleQuoteCalculateRequest(new Request(`${origin}/quote/calculate`, { method: "POST", body: JSON.stringify({ ...ends, airportCode: code, fromAirport: from, returnJourney: false, journeyMode: "one-way", ...when, passengers: 1, suitcases: 1, vehicleType: vehicle, quoteProtocol: "optional-terminal-access-v4" }) }), origin, env as never);
        const quote = (await reply.json()) as { ok: true; amount: number; journeyFareGbp: number; airportFixedCostsGbp: number; nightWeekendSurchargeGbp: number; quoteReceipt?: string };
        assert.equal(quote.ok, true, JSON.stringify(quote));
        assert.equal(Boolean(quote.quoteReceipt), signed);
        assert.equal("cityCentreSaloonFareGbp" in quote, false, "how the price is made up is not told to customers");
        const expected = total(s, { code, from, when, vehicle });
        if (when === WEEKDAY) assert.equal(expected, (code === "BFS" ? 57 : 29) + (vehicle === SALOON_VEHICLE ? 0 : 9));
        const payable = composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp, airportAccessChargeGbp: code === "BFS" ? 5 : 4, returnJourney: false }).finalAmountPayableGbp;
        assert.equal(payable, expected);

        const booking = { estimatedPrice: `£${payable}`, customerName: "Isolated Test", customerEmail: "test@example.invalid", mobileNumber: "07700900123", pickupLabel: ends.pickupAddress, dropoffLabel: ends.dropoffAddress, tripLabel: "Airport", tripDate: when.outboundDate, tripTime: when.outboundTime, returnJourney: false, passengers: 1, suitcases: 1, vehicle, isAirportTrip: true, isFromAirport: from, airportCode: code, flightNumber: "BA1234", termsAcceptedAt: new Date().toISOString() };
        const pay = (accepted: number) => worker.fetch(new Request(`${origin}/payments`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ booking, pickupPlaceId: ends.pickupPlaceId, dropoffPlaceId: ends.dropoffPlaceId, quoteProtocol: "optional-terminal-access-v4", quoteReceipt: quote.quoteReceipt, amount: quote.amount, acceptedFinalAmountGbp: accepted, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${origin}/booking-confirmed/` }) }), env as never);
        charged = 0;
        assert.notEqual((await pay(5)).status, 200, "a made-up price is refused");
        assert.equal(charged, 0);
        const paid = await pay(payable);
        assert.ok(paid.ok, `${paid.status} ${await paid.clone().text()}`);
        assert.equal(charged, payable, "the card is charged exactly the price shown");

        const saved = await buildAuthoritativeSavedQuotePricing({ journey: { pickupLabel: ends.pickupAddress, dropoffLabel: ends.dropoffAddress, pickupPlaceId: ends.pickupPlaceId, dropoffPlaceId: ends.dropoffPlaceId, airportCode: code, isAirportTrip: true, isFromAirport: from, returnJourney: false, tripDate: when.outboundDate, tripTime: when.outboundTime, passengers: 1, suitcases: 1, vehicle } as never, googlePlacesApiKey: "test", pricing: s as never });
        assert.ok(saved.ok, JSON.stringify(saved));
        assert.equal(saved.quote.journeyFareGbp, quote.journeyFareGbp);
      }
      const card = await currentStartingFares({ TRACKING_STORE: memory(settings(29)) }, new RealDate("2027-01-10T12:00:00Z"));
      const before = await currentStartingFares({ TRACKING_STORE: memory(settings()) }, new RealDate("2027-01-11T12:00:00Z"));
      assert.deepEqual(card!.BHD, { toAirportGbp: 29, fromAirportGbp: 29 });
      assert.deepEqual(before!.BHD, { toAirportGbp: 43, fromAirportGbp: 43 });
      assert.deepEqual({ ...card!, BHD: null }, { ...before!, BHD: null }, "the other cards do not move");
      const both = await currentStartingFares({ TRACKING_STORE: memory({ ...bfs(), version: 466 }) }, new RealDate("2027-01-10T12:00:00Z"));
      assert.deepEqual(both!.BFS, { toAirportGbp: 57, fromAirportGbp: 57 });
      assert.deepEqual({ ...both!, BFS: null }, { ...card!, BFS: null });
    } finally {
      globalThis.fetch = realFetch;
      globalThis.Date = RealDate;
      Object.assign(console, quiet);
    }
  });
}
main().catch((error) => { console.error(error); process.exit(1); });
