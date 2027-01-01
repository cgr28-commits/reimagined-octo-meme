/**
 * Automatic prices and online payment only for journeys on the island of Ireland (#1451).
 * The real quote, saved-quote and payment handlers, with invented places. Every outside service is a mock.
 *
 * Run: npm run test:safe -- scripts/check-ireland-only-quotes.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { knownToTheServer } from "./lib/known-address";
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";
import { ADDRESS_CONFIRMATION_MESSAGE, AUTOMATIC_LINK_EXCEPTION_ENDS, addressStatesGreatBritain, addressHasIrishPostcode, isOnIslandOfIreland, OUTSIDE_SERVICE_AREA_MESSAGE, QUOTE_LINK_CONFIRMATION_MESSAGE } from "../shared/ireland-service-area";
import { addressFitsPlace } from "../shared/address-place-match";
import { isAddressAllowedForAirport } from "../shared/address-validation";
import { resolveTripRouteMetricsOutcome } from "../shared/route-metrics-resolver";
import { paymentErrorForRouteFailure } from "../shared/route-reconfirmation";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { handleQuoteCalculateRequest, withQuoteInternals } from "../workers/addresses/src/quote-handlers";
import { mainQuoteRequestBody, priceWithMainQuoteTool } from "../workers/addresses/src/main-quote-pricing";
import { buildAuthoritativeSavedQuotePricing } from "../workers/addresses/src/saved-quote-handlers";
import { signQuoteReceipt, verifyQuoteReceipt } from "../workers/addresses/src/quote-receipt";
import { createPricedQuickQuote, rescheduleQuickQuote } from "../workers/addresses/src/quick-quote-handlers";
import { clearGeocodeCache, resolveGooglePlaceDetails } from "../workers/addresses/shared/google-places";
import { createQuickQuoteRecord } from "../workers/addresses/src/quick-quote-store";
import { routeFieldsForUnmeasuredBooking } from "../workers/addresses/src/route-remeasure";
import worker from "../workers/addresses/src/index";

const airport = (code: string) => SERVED_AIRPORTS.find((a) => a.code === code)!;
const bfs = airport("BFS");

/** Real geography (towns, headlands, islands), no real address. */
const ON_ISLAND: Record<string, [number, number]> = {
  Belfast: [54.597, -5.93], Bangor: [54.66, -5.67], Donaghadee: [54.64, -5.53], "Copeland Island": [54.675, -5.525],
  Portaferry: [54.38, -5.55], "Burr Point": [54.49, -5.43], Newcastle: [54.21, -5.89], Kilkeel: [54.06, -6.0],
  Larne: [54.85, -5.82], "Islandmagee": [54.84, -5.7], Cushendun: [55.126, -6.04], "Torr Head": [55.197, -6.064],
  Ballycastle: [55.204, -6.24], "Rathlin Island": [55.295, -6.19], Portrush: [55.206, -6.655], "Malin Head": [55.381, -7.373],
  "Tory Island": [55.264, -8.22], Arranmore: [54.99, -8.56], "Achill Island": [53.96, -10.19], "Inishmore": [53.12, -9.75],
  "Dunquin": [52.13, -10.46], "Mizen Head": [51.45, -9.82], "Cape Clear": [51.44, -9.5], Kinsale: [51.7, -8.52],
  Cork: [51.898, -8.47], "Carnsore Point": [52.172, -6.36], Rosslare: [52.25, -6.34], Wicklow: [52.98, -6.03],
  Howth: [53.38, -6.05], Dublin: [53.349, -6.26], Drogheda: [53.717, -6.35], Galway: [53.27, -9.05],
  Limerick: [52.66, -8.63], Enniskillen: [54.344, -7.64], Derry: [54.997, -7.31],
};
const OFF_ISLAND: Record<string, [number, number]> = {
  London: [51.507, -0.128], Manchester: [53.48, -2.24], Liverpool: [53.41, -2.99], "Newcastle upon Tyne": [54.978, -1.617],
  "Bangor, Wales": [53.228, -4.129], Holyhead: [53.31, -4.63], "St Davids": [51.88, -5.27], "Land's End": [50.066, -5.715],
  Stranraer: [54.903, -5.027], Portpatrick: [54.842, -5.117], Cairnryan: [54.97, -5.02], Campbeltown: [55.425, -5.605],
  "Mull of Kintyre": [55.31, -5.79], Machrihanish: [55.424, -5.735], "Islay, Port Ellen": [55.628, -6.19],
  "Mull of Oa": [55.59, -6.33], Colonsay: [56.07, -6.2], "Peel, Isle of Man": [54.222, -4.698], Paris: [48.857, 2.352], "0,0": [0, 0],
};

const PLACES: Record<string, { lat: number; lng: number; address: string }> = {
  "place-lisburn": { lat: 54.512, lng: -6.045, address: "12 Example Street, Lisburn BT28 1AA, UK" },
  "place-galway": { lat: 53.27, lng: -9.05, address: "Example Street, Galway, Ireland" },
  "place-down": { lat: 54.21, lng: -5.89, address: "5 Sample Road, Newcastle, UK" },
  "place-england": { lat: 53.48, lng: -2.24, address: "12 Example Street, Sampleton, UK" },
  "place-kintyre": { lat: 55.425, lng: -5.605, address: "2 Sample Lane, Sampleton, UK" },
};
/** Text lookups: labels with nothing in them that says which country they are in. */
const TEXT: Record<string, { lat: number; lng: number }> = {
  "12 example street, sampleton": { lat: 53.48, lng: -2.24 },
  "3 sample road, newcastle": { lat: 54.978, lng: -1.617 },
  "5 sample road, newcastle": { lat: 54.21, lng: -5.89 },
};
const ENGLAND = "12 Example Street, Sampleton";
const LISBURN = "12 Example Street, Lisburn BT28 1AA";
const date = standardFareTestDate(30);
const returnDate = standardFareTestDate(37);
const origin = "https://www.myairporttaxini.co.uk";

let placesDown = false;
let lookups = 0, roadRoutes = 0, checkouts = 0;
const store = new Map<string, string>();
const kv = {
  async get(key: string, type?: string) { const v = store.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
  async put(key: string, value: string) { store.set(key, value); },
  async delete(key: string) { store.delete(key); },
  async list() { return { keys: [], list_complete: true }; },
} as unknown as KVNamespace;
const env = {
  TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "mock-google", QUOTE_RECEIPT_SECRET: "isolated-receipt-secret",
  SUMUP_API_KEY: "mock-sumup", SUMUP_MERCHANT_CODE: "mock-merchant", PUBLIC_SITE_ORIGIN: origin,
  QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(),
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname === "places.googleapis.com") {
    lookups++;
    if (placesDown) return new Response(null, { status: 503 });
    if (request.method === "POST") {
      const { textQuery } = (await request.json()) as { textQuery: string };
      const hit = TEXT[textQuery.trim().toLowerCase()];
      return Response.json({ places: hit ? [{ location: { latitude: hit.lat, longitude: hit.lng } }] : [] });
    }
    const hit = PLACES[decodeURIComponent(url.pathname.split("/").at(-1)!)];
    return hit ? Response.json({ id: decodeURIComponent(url.pathname.split("/").at(-1)!), formattedAddress: hit.address, addressComponents: [{ longText: "United Kingdom", shortText: "GB", types: ["country"] }], location: { latitude: hit.lat, longitude: hit.lng } }) : new Response(null, { status: 404 });
  }
  if (url.pathname.includes("/driving/")) {
    roadRoutes++;
    return Response.json({ code: "Ok", routes: [{ distance: 40_000, duration: 2400 }] });
  }
  if (url.hostname === "api.mailchannels.net") return new Response(null, { status: 202 });
  if (url.hostname === "api.sumup.com") {
    checkouts++;
    const body = (await request.json()) as { amount: number; checkout_reference: string };
    return Response.json({ id: `isolated-${checkouts}`, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount }, { status: 201 });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

function pricing(serverRouting: boolean): OwnerPricingSettings {
  const settings = defaultOwnerPricingSettings();
  // The server measures the route whenever any fare rule needs positions; the Derry corridor is one.
  settings.derryCorridor = { ...settings.derryCorridor, enabled: serverRouting };
  settings.profitability = { ...settings.profitability, enabled: false } as typeof settings.profitability;
  return settings;
}
type Journey = Record<string, unknown>;
async function quote(serverRouting: boolean, body: Journey) {
  const response = await handleQuoteCalculateRequest(
    new Request("https://worker.invalid/quote/calculate", {
      method: "POST",
      body: JSON.stringify({ returnJourney: false, outboundDate: date, outboundTime: "12:00", returnDate, returnTime: "12:00", passengers: 1, suitcases: 1, vehicleType: SALOON_VEHICLE, quoteProtocol: "optional-terminal-access-v4", ...body }),
    }),
    origin,
    withQuoteInternals(env, { pricing: pricing(serverRouting) }) as never,
  );
  return { status: response.status, body: (await response.json()) as { ok?: boolean; reason?: string; message?: string; amount?: number; quoteReceipt?: string } };
}
const forged = { routeMetrics: { distanceKm: 20, durationMinutes: 25, source: "osrm" } };
const toBfs = (pickupAddress: string, extra: Journey = {}) => ({ pickupAddress, dropoffAddress: bfs.formattedAddress, dropoffPlaceId: bfs.placeId, ...extra });
const fromBfs = (dropoffAddress: string, extra: Journey = {}) => ({ pickupAddress: bfs.formattedAddress, pickupPlaceId: bfs.placeId, dropoffAddress, ...extra });

let failed = 0;
async function check(label: string, run: () => unknown) {
  try { await run(); console.log(`OK  ${label}`); } catch (error) { failed++; console.error(`FAIL ${label}\n${error instanceof Error ? error.message : error}`); }
}
async function refused(serverRouting: boolean, body: Journey) {
  const result = await quote(serverRouting, body);
  assert.equal(result.body.reason, "outside_service_area", JSON.stringify(result.body).slice(0, 300));
  assert.equal(result.status, 422);
  assert.equal(result.body.message, OUTSIDE_SERVICE_AREA_MESSAGE);
  assert.equal(result.body.amount, undefined);
  assert.equal(result.body.quoteReceipt, undefined);
}
async function unconfirmed(serverRouting: boolean, body: Journey) {
  const result = await quote(serverRouting, body);
  assert.deepEqual(result, { status: 422, body: { ok: false, reason: "address_confirmation_required", message: ADDRESS_CONFIRMATION_MESSAGE } });
}
async function priced(serverRouting: boolean, body: Journey) {
  const result = await quote(serverRouting, body);
  assert.equal(result.body.ok, true, JSON.stringify(result.body).slice(0, 300));
  assert.ok(Number(result.body.amount) > 0);
}

async function main() {
  await check("the outline takes in the whole island and its inhabited islands", () => {
    for (const [name, [lat, lng]] of Object.entries(ON_ISLAND)) assert.ok(isOnIslandOfIreland(lat, lng), name);
    for (const a of SERVED_AIRPORTS) assert.ok(isOnIslandOfIreland(a.lat, a.lng), a.code);
  });
  await check("the outline leaves out Great Britain, Kintyre, Islay, the Isle of Man and missing positions", () => {
    for (const [name, [lat, lng]] of Object.entries(OFF_ISLAND)) assert.ok(!isOnIslandOfIreland(lat, lng), name);
    assert.ok(!isOnIslandOfIreland(Number.NaN, -6));
  });
  await check("an address counts as mainland only when it says so", () => {
    for (const text of ["1 Example Street, Sampleton, England", "1 Example Street, Sampleton M1 1AA, UK", "Example House, EC1A 1BB", "Example Farm, Wales, UK", "Example Street Sampleton England, UK",
      // Conflicts: the mainland part wins.
      "Example House, Ireland Road, Sampleton M1 1AA", "Example Street, Belfast BT1 1AA, England", "Example Street, Ireland, M1 1AA", "Example Street, Dublin D02 X285, Scotland"])
      assert.ok(addressStatesGreatBritain(text) && !addressHasIrishPostcode(text), text);
    for (const text of ["Example Farm, Wales"])
      assert.ok(addressStatesGreatBritain(text), text);
    for (const text of ["London Road, Lisburn", "Bristol Avenue, Belfast BT15 1AA", "Example Street, Bangor", "Scotland Street, Belfast", "Church of Scotland, Belfast", "Prince of Wales, Example Street, Belfast", "Block B2 1st Floor, Example Street, Belfast", "Apt A1 2nd Floor, Example Quay, Galway", "Example Street, Dublin, D02 X285, Ireland", "Newcastle, Co. Down", LISBURN, ...SERVED_AIRPORTS.map((a) => a.formattedAddress)])
      assert.ok(!addressStatesGreatBritain(text), text);
    for (const text of [LISBURN, "Example Street, Dublin D02 X285"]) assert.ok(addressHasIrishPostcode(text), text);
    for (const text of [ENGLAND, "Example Quarter, Belfast BT3", "Example Street, Galway, Ireland", "3 Sample Road, Newcastle", "Bangor", "Example House, Ireland Road, Sampleton", "Ireland House, Sampleton", "1 Example Street, Sampleton M1 1AA, UK"]) assert.ok(!addressHasIrishPostcode(text), text);
  });
  await check("choosing an address: position beats a shared town name", () => {
    assert.equal(isAddressAllowedForAirport("BFS", { town: "Newcastle", country: "United Kingdom", displayName: "Example Street, Newcastle", lat: 54.978, lng: -1.617 }), false);
    assert.equal(isAddressAllowedForAirport("BFS", { town: "Newcastle", country: "United Kingdom", displayName: "Example Street, Newcastle", lat: 54.21, lng: -5.89 }), true);
    assert.equal(isAddressAllowedForAirport("A2A", { country: "Ireland", displayName: "Example Street, Galway", lat: 53.27, lng: -9.05 }), true);
  });

  for (const serverRouting of [true, false]) {
    const mode = serverRouting ? "server routing" : "browser routing";
    await check(`${mode}: mainland to the airport and back, by address text with no postcode`, async () => {
      await refused(serverRouting, toBfs(ENGLAND));
      await refused(serverRouting, fromBfs(ENGLAND));
      await refused(serverRouting, { ...toBfs(ENGLAND), returnJourney: true });
    });
    await check(`${mode}: mainland by place id, at either end, Scotland's nearest coast included`, async () => {
      await refused(serverRouting, toBfs(ENGLAND, { pickupPlaceId: "place-england" }));
      await refused(serverRouting, fromBfs("2 Sample Lane, Sampleton", { dropoffPlaceId: "place-kintyre" }));
      await refused(serverRouting, { pickupAddress: LISBURN, pickupPlaceId: "place-lisburn", dropoffAddress: ENGLAND, dropoffPlaceId: "place-england" });
    });
    await check(`${mode}: an address that says England is refused whatever id, position or route comes with it, with no lookup`, async () => {
      const before = lookups;
      await refused(serverRouting, toBfs("1 Example Street, Sampleton, England", { pickupPlaceId: "place-lisburn", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await refused(serverRouting, toBfs("1 Example Street, Sampleton M1 1AA", { pickupPlaceId: "place-lisburn", ...forged }));
      assert.equal(lookups, before);
    });
    await check(`${mode}: a route or position sent by the browser does not get past the check`, async () => {
      clearGeocodeCache();
      const blocked = serverRouting ? refused : unconfirmed;
      await blocked(serverRouting, toBfs(ENGLAND, forged));
      await blocked(serverRouting, toBfs(ENGLAND, { pickupLat: null, pickupLng: null, ...forged }));
      await blocked(serverRouting, toBfs(ENGLAND, { pickupPlaceId: "place-england", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await blocked(serverRouting, toBfs("Example House, Ireland Road, Sampleton", { pickupPlaceId: "place-england", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await refused(serverRouting, toBfs(ENGLAND, { pickupPlaceId: "place-england", pickupLat: 53.48, pickupLng: -2.24, ...forged }));
      await refused(serverRouting, toBfs(LISBURN + ", England", { pickupPlaceId: "place-lisburn", ...forged }));
    });
    await check(`${mode}: the same town name is priced in County Down and refused in England`, async () => {
      await priced(serverRouting, toBfs("5 Sample Road, Newcastle"));
      await refused(serverRouting, toBfs("3 Sample Road, Newcastle"));
    });
    await check(`${mode}: Northern Ireland, the Republic and airport pairs are still priced`, async () => {
      if (!serverRouting) await knownToTheServer(LISBURN);
      await priced(serverRouting, toBfs(LISBURN, { pickupPlaceId: "place-lisburn", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await priced(serverRouting, fromBfs(LISBURN, { dropoffPlaceId: "place-lisburn", returnJourney: true }));
      await priced(serverRouting, fromBfs("Example Street, Galway, Ireland", { dropoffPlaceId: "place-galway" }));
      const dub = airport("DUB");
      await priced(serverRouting, fromBfs(dub.formattedAddress, { dropoffPlaceId: dub.placeId }));
    });
  }
  await check("browser routing: nothing the caller sends proves an address, and no lookup is paid for", async () => {
    clearGeocodeCache();
    const before = lookups;
    // Text, a made-up postcode or country, a position, a route, or any of them together.
    for (const label of [LISBURN, `${ENGLAND}, Ireland`, `${ENGLAND} BT28 1AA`, `${ENGLAND}, Northern Ireland`, "Example Quarter, Belfast BT3", "Example Street, Galway, Ireland", "Example Street, Dublin D02 X285", "5 Sample Road, Newcastle"]) {
      await unconfirmed(false, toBfs(label, forged));
      await unconfirmed(false, toBfs(label, { pickupPlaceId: "place-lisburn", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await unconfirmed(false, { ...fromBfs(label, { dropoffLat: 54.512, dropoffLng: -6.045 }), returnJourney: true });
    }
    assert.equal(lookups, before);
  });
  await check("browser routing: only an airport's own name or address is that airport", async () => {
    const dub = airport("DUB");
    for (const label of [dub.formattedAddress, "Dublin Airport", "DUB Airport", "Dublin Airport Terminal 1, Co. Dublin, Ireland"]) await priced(false, fromBfs(label, forged));
    for (const label of ["Hotel near Dublin Airport, Sampleton", "Dublin Airport, Sampleton", "Aldergrove House, Sampleton"]) await unconfirmed(false, fromBfs(label, forged));
    await unconfirmed(false, fromBfs(ENGLAND, { dropoffPlaceId: dub.placeId, ...forged }));
    await unconfirmed(false, fromBfs(dub.formattedAddress, { dropoffPlaceId: "place-lisburn", ...forged }));
  });
  await check("server routing: an airport's id beside another address does not make it that airport", async () => {
    await refused(true, toBfs(ENGLAND, { pickupPlaceId: airport("DUB").placeId }));
  });
  await check("browser routing: an address this server placed itself is priced with no new lookup, but its id proves nothing for another", async () => {
    clearGeocodeCache();
    const down = (await resolveGooglePlaceDetails("mock-google", "place-down", "BFS"))!;
    const galway = (await resolveGooglePlaceDetails("mock-google", "place-galway", "A2A"))!;
    await resolveGooglePlaceDetails("mock-google", "place-england", "BFS");
    const before = lookups;
    await priced(false, toBfs(down.formattedAddress, { pickupPlaceId: "place-down", pickupLat: 54.21, pickupLng: -5.89, ...forged }));
    await priced(false, fromBfs(galway.formattedAddress, { dropoffPlaceId: "place-galway", ...forged, returnJourney: true }));
    await unconfirmed(false, toBfs(ENGLAND, { pickupPlaceId: "place-down", pickupLat: 54.21, pickupLng: -5.89, ...forged }));
    await unconfirmed(false, toBfs(down.formattedAddress, forged));
    await refused(false, toBfs(ENGLAND, { pickupPlaceId: "place-england", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
    await refused(false, toBfs(LISBURN, { pickupPlaceId: "place-england", ...forged }));
    assert.equal(lookups, before);
  });
  await check("server routing: a local place id does not carry somebody else's address, with one lookup as before", async () => {
    clearGeocodeCache();
    const before = lookups;
    await unconfirmed(true, toBfs("7 Sample Way, Otherton", { pickupPlaceId: "place-lisburn" }));
    await unconfirmed(true, { ...fromBfs("7 Sample Way, Otherton", { dropoffPlaceId: "place-galway" }), returnJourney: true });
    assert.equal(lookups, before + 2, "one each: the text is not looked up as well");
    await unconfirmed(true, { ...toBfs("7 Sample Way, Otherton", { pickupPlaceId: "place-lisburn" }), passengers: 2 });
    assert.equal(lookups, before + 2, "another vehicle pays for nothing");
    await priced(true, toBfs("Example Hall, 12 Example Street, Lisburn", { pickupPlaceId: "place-lisburn" }));
    await priced(true, toBfs("Example Hall Hotel", { pickupPlaceId: "place-lisburn" }));
  });
  await check("an address fits its place on a street, town or postcode in common", () => {
    for (const [sent, found] of [["12 Example Street, Lisburn", "Example St, Lisburn BT28 1AA, UK"], ["Example Hall, BT28 1AA", "1 Sample Road, Lisburn BT281AA"], ["Example Hall Hotel", "1 Sample Road, Newcastle"], ["Example Hall Hotel, Northern Ireland", "1 Sample Road, Newcastle"], ["Main Street, Dún Laoghaire", "Main St, Dun Laoghaire, Co. Dublin"], ["12 Example Street, Lisburn", undefined]] as const)
      assert.ok(addressFitsPlace(sent, found), sent);
    for (const [sent, found] of [["7 Sample Way, Otherton", "12 Example Street, Lisburn BT28 1AA, UK"], ["Main Street, Otherton, UK", "Main Street, Lisburn, UK"], ["7 Sample Way", "Example Street, Galway, Ireland"]] as const)
      assert.ok(!addressFitsPlace(sent, found), sent);
  });
  await check("server routing ignores a false position from the browser", async () => {
    await refused(true, toBfs(ENGLAND, { pickupPlaceId: "place-england", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
    await priced(true, toBfs(LISBURN, { pickupPlaceId: "place-lisburn", pickupLat: 0, pickupLng: 0 }));
  });
  await check("pricing another vehicle for a refused journey pays for no new lookup and measures no road", async () => {
    const journey = toBfs("9 Sample Mews, Sampleton", { pickupPlaceId: "place-england" });
    const road = roadRoutes;
    await refused(true, journey);
    const before = lookups;
    await refused(true, { ...journey, passengers: 2 });
    assert.equal(lookups, before);
    assert.equal(roadRoutes, road);
  });

  store.set("owner:pricing-settings", JSON.stringify(pricing(true)));
  const journey = (pickupLabel: string, pickupPlaceId: string) => ({ pickupLabel, dropoffLabel: bfs.formattedAddress, pickupPlaceId, dropoffPlaceId: bfs.placeId, airportCode: "BFS", isAirportTrip: true, isFromAirport: false, returnJourney: false, tripDate: date, tripTime: "12:00", passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE });
  await check("WhatsApp, phone, personal and quick quotes use the same calculator and are refused", async () => {
    const result = await priceWithMainQuoteTool(mainQuoteRequestBody({ pickupAddress: ENGLAND, dropoffAddress: bfs.formattedAddress, pickupPlaceId: "place-england", returnJourney: false, outboundDate: date, outboundTime: "12:00", passengers: 1, suitcases: 1 }), env as never);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, "outside_service_area");
    for (const file of ["quick-quote-handlers", "personal-quote-handlers"]) assert.match(readFileSync(`workers/addresses/src/${file}.ts`, "utf8"), /priceWithMainQuoteTool\(/);
  });
  await check("a saved quote is refused when it is made and when it is paid (it is priced again both times)", async () => {
    for (const serverRouting of [true, false]) {
      const input = { pricing: pricing(serverRouting), googlePlacesApiKey: "mock-google", env: withQuoteInternals(env, { pricing: pricing(serverRouting) }) as never, airportToAirport: true };
      assert.equal((await buildAuthoritativeSavedQuotePricing({ ...input, journey: journey(ENGLAND, "place-england") as never })).ok, false);
      const ok = await buildAuthoritativeSavedQuotePricing({ ...input, journey: journey(LISBURN, "place-lisburn") as never });
      assert.equal(ok.ok, true, JSON.stringify(ok).slice(0, 300));
    }
  });

  const person = fictionalCustomer(0);
  const pay = async (body: Journey, pickupLabel: string, secret: string | undefined = env.QUOTE_RECEIPT_SECRET) => {
    const response = await worker.fetch(new Request("https://worker.invalid/payments", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteProtocol: "optional-terminal-access-v4", amount: 60, acceptedFinalAmountGbp: 60, description: "Isolated test", redirectUrl: `${origin}/booking-confirmed/`, dropoffPlaceId: bfs.placeId,
        booking: { ...journey(pickupLabel, ""), customerName: person.name, customerEmail: person.email, mobileNumber: person.mobile.replace(/ /g, ""), tripLabel: "Airport drop-off", flightNumber: "BA1234", termsAcceptedAt: new Date().toISOString() },
        ...body,
      }),
    }), { ...env, QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), QUOTE_RECEIPT_SECRET: secret } as never);
    return { status: response.status, body: (await response.json()) as { error?: string; code?: string; endpoint?: string } };
  };
  /** A price signed before this check existed: genuine signature, mainland pickup. */
  const oldReceipt = (pickupAddress: string, pickupPlaceId: string, signedSince = false) => signQuoteReceipt({
    ...(signedSince ? { serviceAreaChecked: true } : {}),
    pricingVersion: pricing(true).version, pickupPlaceId, dropoffPlaceId: bfs.placeId, pickupAddress, dropoffAddress: bfs.formattedAddress,
    vehicleType: SALOON_VEHICLE, passengers: 1, suitcases: 1, outboundDate: date, outboundTime: "12:00", returnJourney: false, returnDate: "", returnTime: "",
    journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, transferAmountGbp: 60, preserveBfsMinimumPence: false, distanceKm: 40, durationMinutes: 40,
  } as never, env.QUOTE_RECEIPT_SECRET, Date.now());
  const refusedPayment = { status: 409, body: { error: OUTSIDE_SERVICE_AREA_MESSAGE, code: "route_reconfirmation_required", endpoint: "pickup" } };
  await check("payment is refused before any checkout, with the reason and the address to change", async () => {
    const before = checkouts;
    // Priced again at payment.
    assert.deepEqual(await pay({ pickupPlaceId: "place-england", ...forged }, ENGLAND, ""), refusedPayment);
    assert.deepEqual(await pay({ pickupPlaceId: "place-lisburn" }, "1 Example Street, Sampleton, England", ""), refusedPayment);
    // Somebody else's address beside a local place id: choose the address again, priced again or holding a signed price.
    for (const extra of [{}, { quoteReceipt: await oldReceipt("7 Sample Way, Otherton", "place-lisburn", true) }] as Journey[]) {
      const mixed = await pay({ pickupPlaceId: "place-lisburn", ...extra }, "7 Sample Way, Otherton", extra.quoteReceipt ? undefined : "");
      assert.equal(mixed.status, 409);
      assert.deepEqual([mixed.body.code, mixed.body.endpoint], ["route_reconfirmation_required", "pickup"]);
    }
    // Holding a price signed earlier.
    assert.deepEqual(await pay({ pickupPlaceId: "place-england", quoteReceipt: await oldReceipt(ENGLAND, "place-england") }, ENGLAND), refusedPayment);
    assert.equal(checkouts, before);
  });
  await check("a signed price is checked even when payment looks no position up, or the lookup fails", async () => {
    const before = checkouts;
    const refresh = async (label: string, id: string) => (await pay({ pickupPlaceId: id, quoteReceipt: await oldReceipt(label, id) }, label)).body.code;
    store.set("owner:pricing-settings", JSON.stringify(pricing(false)));
    try {
      clearGeocodeCache();
      const looked = lookups;
      assert.equal(await refresh(ENGLAND, "place-england"), "quote_refresh_required");
      assert.equal(lookups, looked, "no lookup");
      assert.deepEqual(await pay({ pickupPlaceId: "place-england", quoteReceipt: await oldReceipt("Example House, Ireland Road, Sampleton M1 1AA", "place-england") }, "Example House, Ireland Road, Sampleton M1 1AA"), refusedPayment);
      assert.equal(checkouts, before);
      assert.equal(await refresh(LISBURN, "place-lisburn"), "quote_refresh_required", "an older signed price is quoted again, whatever the address says");
      const local = await pay({ pickupPlaceId: "place-lisburn", quoteReceipt: await oldReceipt(LISBURN, "place-lisburn", true) }, LISBURN);
      assert.ok(local.status === 200 || local.body.code === "fare_mismatch", JSON.stringify(local));
    } finally { store.set("owner:pricing-settings", JSON.stringify(pricing(true))); }
    clearGeocodeCache();
    const after = checkouts;
    placesDown = true;
    try {
      assert.equal(await refresh(ENGLAND, "place-england"), "route_service_unavailable");
      assert.equal(checkouts, after);
      // A lookup that fails does not cost a customer whose price was signed after the server placed both ends.
      const signed = await pay({ pickupPlaceId: "place-lisburn", quoteReceipt: await oldReceipt(LISBURN, "place-lisburn", true) }, LISBURN);
      assert.ok(signed.status === 200 || signed.body.code === "fare_mismatch", JSON.stringify(signed));
    } finally { placesDown = false; }
  });
  await check("a local payment is not stopped by the check, priced again or holding a signed price", async () => {
    for (const result of [
      await pay({ pickupPlaceId: "place-lisburn" }, LISBURN, ""),
      await pay({ pickupPlaceId: "place-lisburn", quoteReceipt: await oldReceipt(LISBURN, "place-lisburn") }, LISBURN),
    ]) {
      assert.ok(result.status === 200 || result.body.code === "fare_mismatch", JSON.stringify(result));
    }
  });
  type Point = [number, number] | null;
  const link = (pricingSource: string, pickupAddress: string, at: Point, extra: Journey = {}) => createQuickQuoteRecord(kv, {
    journey: { pickupAddress, dropoffAddress: bfs.formattedAddress, airportCode: "BFS", fromAirport: false, returnJourney: false, outboundDate: date, outboundTime: "12:00", passengers: 1, suitcases: 1, vehicleType: SALOON_VEHICLE, ...(at ? { diaryRoute: { pickupLat: at[0], pickupLng: at[1] } } : {}) },
    calculatedAmount: 60, quotedAmount: 60, quotedAmountLabel: "£60", discountType: "none", discountValue: 0, pricingSource, createdByOwner: true, ...extra,
  } as never);
  const payLink = async (record: { id: string }, label: string) => (await pay({ quickQuoteId: record.id }, label)).body;
  const blockedCodes = ["outside_service_area", "address_confirmation_required"];
  await check("older automatic quote links are paid only when what was stored confirms both ends, with no lookup", async () => {
    clearGeocodeCache();
    const engine = "website-pricing-engine", looked = lookups, before = checkouts;
    assert.deepEqual(await payLink(await link(engine, ENGLAND, [53.48, -2.24]), ENGLAND), { error: OUTSIDE_SERVICE_AREA_MESSAGE, code: "outside_service_area" });
    assert.equal((await payLink(await link(engine, "1 Example Street, Sampleton M1 1AA", null), ENGLAND)).code, "outside_service_area");
    assert.equal((await payLink(await link(engine, ENGLAND, [54.21, -5.89]), ENGLAND)).code, "address_confirmation_required", "a stored position came from a browser");
    const vague = await link(engine, ENGLAND, null);
    assert.deepEqual(await payLink(vague, ENGLAND), { error: QUOTE_LINK_CONFIRMATION_MESSAGE, code: "address_confirmation_required" });
    assert.equal(JSON.parse(store.get([...store.keys()].find((key) => key.includes(vague.id))!)!).status, "open", "asked to contact us, not cancelled");
    assert.equal(checkouts, before);
    // The postcode exception is for links sent before this change, never a new one.
    const late = await link(engine, LISBURN, null);
    const key = [...store.keys()].find((name) => name.includes(late.id))!;
    store.set(key, JSON.stringify({ ...JSON.parse(store.get(key)!), createdAt: AUTOMATIC_LINK_EXCEPTION_ENDS }));
    assert.equal((await payLink(late, LISBURN)).code, "address_confirmation_required");
    const early = await link(engine, LISBURN, null);
    const earlyKey = [...store.keys()].find((name) => name.includes(early.id))!;
    store.set(earlyKey, JSON.stringify({ ...JSON.parse(store.get(earlyKey)!), createdAt: "2026-12-31T12:00:00Z" }));
    for (const ok of [Promise.resolve(early), link(engine, "5 Sample Road, Newcastle", null, { serviceAreaChecked: true }), link("owner-manual", ENGLAND, null)]) {
      const record = await ok;
      assert.ok(!blockedCodes.includes(String((await payLink(record, record.journey.pickupAddress)).code)), record.journey.pickupAddress);
    }
    assert.equal(lookups, looked);
  });
  await check("a new link (WhatsApp, phone, 10% offer, owner's calculator) is marked as checked, and a mainland one is never made", async () => {
    const make = (pickupAddress: string) => createPricedQuickQuote({ pickupAddress, dropoffAddress: bfs.formattedAddress, airportCode: "BFS", fromAirport: false, returnJourney: false, journeyMode: "one-way", outboundDate: date, outboundTime: "12:00", passengers: 1, suitcases: 1, vehicleChoice: "Saloon", priceSource: "website-pricing-engine" }, env as never, { createdByOwner: false });
    const made = await make("5 Sample Road, Newcastle");
    assert.equal(made.ok && made.record.serviceAreaChecked, true, JSON.stringify(made).slice(0, 300));
    const mainland = await make(ENGLAND);
    assert.equal(!mainland.ok && mainland.reason, "outside_service_area");
    const moved = await rescheduleQuickQuote(await link("website-pricing-engine", ENGLAND, null), { outboundDate: returnDate, outboundTime: "13:00" } as never, env as never);
    assert.deepEqual(moved, { ok: false, status: 409, error: OUTSIDE_SERVICE_AREA_MESSAGE });
  });
  await check("the calculator signs that it placed both ends, and the signature covers it", async () => {
    const { quoteReceipt } = (await quote(true, toBfs(LISBURN, { pickupPlaceId: "place-lisburn" }))).body;
    const read = await verifyQuoteReceipt(quoteReceipt!, env.QUOTE_RECEIPT_SECRET, Date.now());
    assert.equal(read.ok && read.claims.serviceAreaChecked, true);
    const [format, , signature] = (await oldReceipt(LISBURN, "place-lisburn")).split(".");
    const forgedClaim = (await oldReceipt(LISBURN, "place-lisburn", true)).split(".")[1];
    assert.equal((await verifyQuoteReceipt(`${format}.${forgedClaim}.${signature}`, env.QUOTE_RECEIPT_SECRET, Date.now())).ok, false);
  });
  await check("a booking that is already confirmed can still be measured", async () => {
    const fields = await routeFieldsForUnmeasuredBooking({ GOOGLE_PLACES_API_KEY: "mock-google" }, { pickupLabel: ENGLAND, dropoffLabel: bfs.formattedAddress, pickupPlaceId: "place-england", dropoffPlaceId: bfs.placeId, returnJourney: true } as never);
    assert.equal(fields.routeDurationMinutes, 40);
  });
  await check("a lookup that failed is still a fault to retry, not a refusal", async () => {
    const outcome = await resolveTripRouteMetricsOutcome({ pickupAddress: ENGLAND, dropoffAddress: bfs.formattedAddress, geocode: async () => null, fetchRouteMetrics: async () => null });
    assert.equal(!outcome.ok && outcome.reason, "place_unresolved");
    assert.notEqual(paymentErrorForRouteFailure("place_unresolved", "pickup").error, OUTSIDE_SERVICE_AREA_MESSAGE);
  });
  await check("the quote page gives the reason and offers no pointless retry", () => {
    const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
    assert.match(card, /result\.reason === OUTSIDE_SERVICE_AREA_REASON \?[\s\S]{0,300}setAddressRefusal[\s\S]{0,120}else if \(await retrySelectedFareOnce/);
    assert.match(card, /addressRefusalMessage && authoritativeQuoteFailed \? \(\s*<p role="alert" data-outside-service-area/, "shown on phones too");
    assert.match(readFileSync("src/components/QuoteResultShowcase.tsx", "utf8"), /onRetryPrice && !priceUnavailableMessage/);
  });

  globalThis.fetch = realFetch;
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log("Ireland-only quotes: all checks passed");
}
void main();
