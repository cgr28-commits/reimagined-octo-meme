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
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";
import { addressStatesGreatBritain, addressStatesIreland, isKnownOutsideIreland, isOnIslandOfIreland, OUTSIDE_SERVICE_AREA_MESSAGE } from "../shared/ireland-service-area";
import { isAddressAllowedForAirport } from "../shared/address-validation";
import { resolveTripRouteMetricsOutcome } from "../shared/route-metrics-resolver";
import { paymentErrorForRouteFailure } from "../shared/route-reconfirmation";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { handleQuoteCalculateRequest, withQuoteInternals } from "../workers/addresses/src/quote-handlers";
import { mainQuoteRequestBody, priceWithMainQuoteTool } from "../workers/addresses/src/main-quote-pricing";
import { buildAuthoritativeSavedQuotePricing } from "../workers/addresses/src/saved-quote-handlers";
import { signQuoteReceipt } from "../workers/addresses/src/quote-receipt";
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

const PLACES: Record<string, { lat: number; lng: number }> = {
  "place-lisburn": { lat: 54.512, lng: -6.045 },
  "place-galway": { lat: 53.27, lng: -9.05 },
  "place-england": { lat: 53.48, lng: -2.24 },
  "place-kintyre": { lat: 55.425, lng: -5.605 },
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
    if (request.method === "POST") {
      const { textQuery } = (await request.json()) as { textQuery: string };
      const hit = TEXT[textQuery.trim().toLowerCase()];
      return Response.json({ places: hit ? [{ location: { latitude: hit.lat, longitude: hit.lng } }] : [] });
    }
    const hit = PLACES[decodeURIComponent(url.pathname.split("/").at(-1)!)];
    return hit ? Response.json({ location: { latitude: hit.lat, longitude: hit.lng } }) : new Response(null, { status: 404 });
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
    for (const text of ["1 Example Street, Sampleton, England", "1 Example Street, Sampleton M1 1AA, UK", "Example House, EC1A 1BB", "Example Farm, Wales, UK"])
      assert.ok(addressStatesGreatBritain(text), text);
    for (const text of ["London Road, Lisburn", "Bristol Avenue, Belfast BT15 1AA", "Example Street, Bangor", "Scotland Street, Belfast", "Block B2 1st Floor, Example Street, Belfast", "Apt A1 2nd Floor, Example Quay, Galway", "Example Street, Dublin, D02 X285, Ireland", "Newcastle, Co. Down", LISBURN, ...SERVED_AIRPORTS.map((a) => a.formattedAddress)])
      assert.ok(!addressStatesGreatBritain(text), text);
    assert.ok(!isKnownOutsideIreland({ address: ENGLAND }), "nothing known yet: needs a lookup");
    for (const text of [LISBURN, "Example Quarter, Belfast BT3", "Example Street, Galway, Ireland", "Example Street, Dublin D02 X285"]) assert.ok(addressStatesIreland(text), text);
    for (const text of [ENGLAND, "3 Sample Road, Newcastle", "Bangor", "1 Example Street, Sampleton M1 1AA, UK"]) assert.ok(!addressStatesIreland(text), text);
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
    await check(`${mode}: a route sent by the browser does not get past the check`, async () => {
      await refused(serverRouting, toBfs(ENGLAND, forged));
      await refused(serverRouting, toBfs(ENGLAND, { pickupPlaceId: "place-england", pickupLat: 53.48, pickupLng: -2.24, ...forged }));
      await refused(serverRouting, toBfs(ENGLAND, { pickupLat: null, pickupLng: null, ...forged }));
    });
    await check(`${mode}: the same town name is priced in County Down and refused in England`, async () => {
      await priced(serverRouting, toBfs("5 Sample Road, Newcastle"));
      await refused(serverRouting, toBfs("3 Sample Road, Newcastle"));
    });
    await check(`${mode}: Northern Ireland, the Republic and airport pairs are still priced`, async () => {
      await priced(serverRouting, toBfs(LISBURN, { pickupPlaceId: "place-lisburn", pickupLat: 54.512, pickupLng: -6.045, ...forged }));
      await priced(serverRouting, fromBfs(LISBURN, { dropoffPlaceId: "place-lisburn", returnJourney: true }));
      await priced(serverRouting, fromBfs("Example Street, Galway, Ireland", { dropoffPlaceId: "place-galway" }));
      const dub = airport("DUB");
      await priced(serverRouting, fromBfs(dub.formattedAddress, { dropoffPlaceId: dub.placeId }));
    });
  }
  await check("browser routing: an address that states a BT postcode is priced from the page's own route, with no paid lookup", async () => {
    const before = lookups;
    await priced(false, toBfs(LISBURN, forged));
    assert.equal(lookups, before);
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
  const oldReceipt = (pickupAddress: string, pickupPlaceId: string) => signQuoteReceipt({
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
    // Holding a price signed earlier.
    assert.deepEqual(await pay({ pickupPlaceId: "place-england", quoteReceipt: await oldReceipt(ENGLAND, "place-england") }, ENGLAND), refusedPayment);
    assert.equal(checkouts, before);
  });
  await check("a local payment is not stopped by the check, priced again or holding a signed price", async () => {
    for (const result of [
      await pay({ pickupPlaceId: "place-lisburn" }, LISBURN, ""),
      await pay({ pickupPlaceId: "place-lisburn", quoteReceipt: await oldReceipt(LISBURN, "place-lisburn") }, LISBURN),
    ]) {
      assert.ok(result.status === 200 || result.body.code === "fare_mismatch", JSON.stringify(result));
    }
  });
  await check("an older automatic quote link known to leave the island can't be paid; the owner's own price can", async () => {
    const make = (pricingSource: string, england: boolean) => createQuickQuoteRecord(kv, {
      journey: { pickupAddress: england ? ENGLAND : LISBURN, dropoffAddress: bfs.formattedAddress, airportCode: "BFS", fromAirport: false, returnJourney: false, outboundDate: date, outboundTime: "12:00", passengers: 1, suitcases: 1, vehicleType: SALOON_VEHICLE, diaryRoute: england ? { pickupLat: 53.48, pickupLng: -2.24 } : { pickupLat: 54.512, pickupLng: -6.045 } },
      calculatedAmount: 60, quotedAmount: 60, quotedAmountLabel: "£60", discountType: "none", discountValue: 0, pricingSource, createdByOwner: true,
    } as never);
    const payLink = async (record: { id: string }, label: string) => (await pay({ quickQuoteId: record.id }, label)).body;
    assert.equal((await payLink(await make("website-pricing-engine", true), ENGLAND)).code, "outside_service_area");
    assert.notEqual((await payLink(await make("owner-manual", true), ENGLAND)).code, "outside_service_area");
    assert.notEqual((await payLink(await make("website-pricing-engine", false), LISBURN)).code, "outside_service_area");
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
    assert.match(card, /result\.reason === OUTSIDE_SERVICE_AREA_REASON\) \{[\s\S]{0,200}setOutsideAreaRoute[\s\S]{0,80}else if \(await retrySelectedFareOnce/);
    assert.match(card, /outsideServiceArea && authoritativeQuoteFailed \? \(\s*<p role="alert" data-outside-service-area/, "shown on phones too");
    assert.match(readFileSync("src/components/QuoteResultShowcase.tsx", "utf8"), /onRetryPrice && !priceUnavailableMessage/);
  });

  globalThis.fetch = realFetch;
  if (failed) { console.error(`${failed} failed`); process.exit(1); }
  console.log("Ireland-only quotes: all checks passed");
}
void main();
