/**
 * Add a stop (#1462): the rules, the ordered road route, the price and the owner's switch.
 * The real calculator and handlers with invented places. Every outside service is a mock.
 *
 * Run: npm run test:safe -- scripts/check-journey-stops.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { mockOutside } from "./lib/mock-outside";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { clearGeocodeCache } from "../workers/addresses/shared/google-places";
import { journeyStopsAllowed, journeyViaLine, JOURNEY_STOPS_OFF, JOURNEY_STOPS_SETTINGS_KEY, parseJourneyStops, parseJourneyStopsSettings, priceStopLeg, returnDiscountOnStops, totalWithStops } from "../shared/journey-stops";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import worker from "../workers/addresses/src/index";

const KEY = "invented-owner-key";
const PRICING_KEY = "owner:pricing-settings";
const date = standardFareTestDate(30), returnDate = standardFareTestDate(37);
const airport = (code: string) => SERVED_AIRPORTS.find((a) => a.code === code)!;
const bfs = airport("BFS"), dub = airport("DUB");

/** Town centres with invented street names. */
const PLACES: Record<string, { lat: number; lng: number; address: string }> = {
  "place-lisburn": { lat: 54.512, lng: -6.045, address: "12 Example Street, Lisburn, UK" },
  "place-moira": { lat: 54.48, lng: -6.23, address: "3 Sample Road, Moira, UK" },
  "place-bangor": { lat: 54.66, lng: -5.67, address: "5 Sample Road, Bangor, UK" },
  "place-newry": { lat: 54.176, lng: -6.349, address: "8 Example Street, Newry, UK" },
  "place-portrush": { lat: 55.2, lng: -6.65, address: "7 Example Street, Portrush, UK" },
  "place-dublin": { lat: 53.345, lng: -6.26, address: "9 Example Street, Dublin 2, Ireland" },
  "place-drogheda": { lat: 53.717, lng: -6.35, address: "4 Sample Road, Drogheda, Ireland" },
  "place-derry": { lat: 54.9966, lng: -7.315, address: "6 Example Street, Londonderry, UK" },
  "place-by-airport": { lat: bfs.lat + 0.004, lng: bfs.lng, address: "1 Example Road, Aldergrove, UK" },
  "place-england": { lat: 53.48, lng: -2.24, address: "12 Example Street, Sampleton, UK" },
};
const stop = (name: string) => ({ placeId: `place-${name}`, address: PLACES[`place-${name}`]!.address });

const routes: string[] = [];
let routerDown = false, lookups = 0;
/** Extra km on any route that sets off from here: a one-way system. */
let oneWay: { from: string; km: number } | null = null;
const road = (request: Request) => {
  if (routerDown) return new Response(null, { status: 503 });
  const path = new URL(request.url).pathname.split("/driving/")[1]!;
  routes.push(path);
  const pts = path.split(";").map((p) => p.split(",").map(Number) as [number, number]);
  let km = 0;
  for (let i = 1; i < pts.length; i++) {
    const [aLng, aLat] = pts[i - 1]!, [bLng, bLat] = pts[i]!;
    km += Math.hypot((aLat - bLat) * 111.2, (aLng - bLng) * 111.2 * Math.cos((aLat * Math.PI) / 180)) * 1.3;
  }
  if (oneWay && path.startsWith(oneWay.from)) km += oneWay.km;
  return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 60 }] });
};
mockOutside({
  "places.googleapis.com": (request) => {
    lookups++;
    const id = decodeURIComponent(new URL(request.url).pathname.split("/").at(-1)!);
    const hit = PLACES[id];
    return hit ? Response.json({ id, formattedAddress: hit.address, location: { latitude: hit.lat, longitude: hit.lng } }) : new Response(null, { status: 404 });
  },
  "router.project-osrm.org": road,
  "routing.openstreetmap.de": road,
});

const saved = new Map<string, string>();
let storeDown = false, writes: string[] = [];
const kv = {
  async get(key: string, type?: string) { if (storeDown) throw new Error("down"); const v = saved.get(key); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
  async put(key: string, value: string) { writes.push(key); saved.set(key, value); },
  async delete(key: string) { saved.delete(key); },
  async list() { return { keys: [], list_complete: true }; },
} as unknown as KVNamespace;
const env = { TRACKING_STORE: kv, GOOGLE_PLACES_API_KEY: "mock-google", QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", OWNER_ACCESS_KEY: KEY };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function call(path: string, init: { method?: string; body?: unknown; owner?: boolean } = {}) {
  const response = await worker.fetch(new Request(`https://worker.invalid${path}`, {
    method: init.method ?? "POST",
    headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", ...(init.owner === false ? {} : { "X-Owner-Key": KEY }) },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }), env as never, ctx);
  return { status: response.status, body: (await response.json()) as any };
}
const base = (extra: Record<string, unknown> = {}) => ({
  pickupAddress: PLACES["place-bangor"]!.address, pickupPlaceId: "place-bangor", dropoffAddress: bfs.formattedAddress, dropoffPlaceId: bfs.placeId,
  returnJourney: false, outboundDate: date, outboundTime: "12:00", returnDate: "", returnTime: "", passengers: 2, suitcases: 1, vehicleType: SALOON_VEHICLE, ...extra,
});
const back = { returnJourney: true, returnDate, returnTime: "12:00" };
const quote = (extra: Record<string, unknown>, owner = true) => call("/quote/with-stops", { body: base(extra), owner });
const ordinary = async (extra: Record<string, unknown> = {}) => (await call("/quote/calculate", { body: { ...base(extra), quoteProtocol: "optional-terminal-access-v4" }, owner: false })).body;
const mode = (value: string, chargeGbp = 5) => saved.set(JOURNEY_STOPS_SETTINGS_KEY, JSON.stringify({ mode: value, chargeGbp, updatedAt: null }));
function pricing(change: (s: OwnerPricingSettings) => void = () => {}) {
  const s = defaultOwnerPricingSettings();
  s.derryCorridor = { ...s.derryCorridor, enabled: true };
  change(s);
  saved.set(PRICING_KEY, JSON.stringify(s));
}
const refused = (r: { status: number; body: any }, reason: string) => {
  assert.equal(r.body.reason, reason, JSON.stringify(r.body).slice(0, 300));
  assert.ok(r.status >= 400);
  assert.equal(r.body.amount, undefined);
};

let failed = 0, n = 0;
async function check(label: string, run: () => unknown) {
  n++;
  try { await run(); console.log(`OK  ${label}`); } catch (error) { failed++; console.error(`FAIL ${label}\n${error instanceof Error ? error.stack : error}`); }
}

async function main() {
  pricing();
  assert.match(readFileSync("workers/addresses/src/owner-pricing-store.ts", "utf8"), new RegExp(`"${PRICING_KEY}"`), "the test's settings are really the ones the calculator reads");
  await check("off by default, and anything unreadable is off", () => {
    assert.equal(JOURNEY_STOPS_OFF.mode, "off");
    for (const raw of [null, undefined, "on", {}, { mode: "on" }, { mode: "yes", chargeGbp: 5 }, { mode: "on", chargeGbp: -1 }, { mode: "on", chargeGbp: 2.5 }]) assert.equal(parseJourneyStopsSettings(raw).mode, "off");
    assert.equal(journeyStopsAllowed("owner", false, true), false);
    assert.equal(journeyStopsAllowed("on", false), false, "customers can't have it until booking carries stops");
    assert.equal(journeyStopsAllowed("off", true), false);
  });
  await check("switched off: refused for everyone, with no lookup or route", async () => {
    for (const owner of [true, false]) refused(await quote({ stops: { outbound: [stop("lisburn")] } }, owner), "stops_unavailable");
    assert.equal(lookups + routes.length, 0);
  });
  await check("owner only, and a saved On: a customer is still refused, at no cost", async () => {
    for (const value of ["owner", "on"]) { mode(value); refused(await quote({ stops: { outbound: [stop("lisburn")] } }, false), "stops_unavailable"); }
    assert.equal(lookups + routes.length, 0);
  });
  await check("the owner's switch: saves, records the change, refuses On and bad figures, never shows a failed read as Off", async () => {
    saved.delete(JOURNEY_STOPS_SETTINGS_KEY);
    const path = "/owner/whatsapp-centre/journey-stops";
    assert.equal((await call(path, { method: "GET", owner: false })).status, 401);
    assert.equal((await call(path, { body: { settings: { mode: "on", chargeGbp: 5 } } })).status, 409);
    for (const bad of [{ mode: "owner" }, { mode: "owner", chargeGbp: 51 }, { mode: "owner", chargeGbp: "5" }, null]) assert.equal((await call(path, { body: { settings: bad } })).status, 400);
    assert.equal(saved.has(JOURNEY_STOPS_SETTINGS_KEY), false);
    assert.equal((await call(path, { body: { settings: { mode: "owner", chargeGbp: 5 } } })).body.change, "Add a stop: Off → Owner only");
    const read = (await call(path, { method: "GET" })).body;
    assert.equal(read.settings.mode, "owner"); assert.equal(read.audit.length, 1); assert.equal(read.customerReady, false);
    storeDown = true;
    assert.equal((await call(path, { method: "GET" })).status, 503);
    assert.equal((await call(path, { body: { settings: { mode: "off", chargeGbp: 5 } } })).status, 503);
    storeDown = false;
  });

  await check("one stop: the normal fare, plus the calculator's fare for the extra miles, plus £5", async () => {
    mode("owner");
    const normal = await ordinary();
    routes.length = 0;
    const { body } = await quote({ stops: { outbound: [stop("lisburn")] } });
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.directAmount, normal.amount);
    const [leg] = body.legs;
    assert.equal(leg.stopChargeGbp, 5);
    assert.ok(leg.extraMiles > 1 && leg.extraMilesFareGbp > 0);
    assert.equal(body.amount, Math.round((normal.amount + leg.extraMilesFareGbp + 5) * 100) / 100);
    assert.equal(leg.via, "Via 12 Example Street, Lisburn, UK");
    assert.equal(body.bookable, false);
    assert.equal(body.quoteReceipt, undefined);
  });
  await check("the route visits the stops in the customer's order, and order changes the miles", async () => {
    routes.length = 0;
    const a = (await quote({ stops: { outbound: [stop("lisburn"), stop("moira")] } })).body;
    const through = routes.find((r) => r.split(";").length === 4)!;
    assert.equal(through.split(";").map((p) => p.split(",")[1]).join(), ["54.66", "54.512", "54.48", String(bfs.lat)].join());
    const b = (await quote({ stops: { outbound: [stop("moira"), stop("lisburn")] } })).body;
    assert.ok(b.legs[0].miles > a.legs[0].miles);
    assert.equal(a.legs[0].stopChargeGbp, 10);
  });
  await check("5 minutes at each stop is in the journey time", async () => {
    const { body } = await quote({ stops: { outbound: [stop("lisburn"), stop("moira")] } });
    const km = body.legs[0].miles / 0.621371;
    assert.ok(Math.abs(body.legs[0].durationMinutes - (km + 10)) <= 1.5, `${body.legs[0].durationMinutes} for ${km} km at 1 km a minute`);
  });
  await check("return: each way has its own stops, nothing is copied, and 5% comes off the fare, the extra miles and the stops", async () => {
    const normal = await ordinary(back);
    const out = (await quote({ ...back, stops: { outbound: [stop("lisburn")] } })).body;
    assert.equal(out.directAmount, normal.amount);
    assert.equal(out.legs[1].stops, 0); assert.equal(out.legs[1].via, ""); assert.equal(out.legs[1].stopChargeGbp, 0); assert.equal(out.legs[1].extraMilesFareGbp, 0);
    routes.length = 0;
    const both = (await quote({ ...back, stops: { outbound: [stop("lisburn")], return: [stop("moira"), stop("newry")] } })).body;
    assert.equal(both.legs[0].stopChargeGbp + both.legs[1].stopChargeGbp, 15);
    const home = routes.find((r) => r.split(";").length === 4)!;
    assert.ok(home.startsWith(`${bfs.lng},${bfs.lat};`) && home.endsWith("-5.67,54.66"), "the return starts at the drop-off");
    const extras = both.legs.reduce((sum: number, l: any) => sum + l.extraMilesFareGbp + l.stopChargeGbp, 0);
    const fares = normal.outboundOneWayBeforeAccessGbp + normal.returnOneWayBeforeAccessGbp, airport = normal.amount - Math.round(fares * 95) / 100;
    assert.ok(Math.abs(both.amount - ((fares + extras) * 0.95 + airport)) < 0.006, `${both.amount}: fares ${fares}, extras ${extras}, airport ${airport}`);
    assert.ok(Math.abs(both.returnDiscountOnStopsGbp - extras * 0.05) <= 0.01);
    assert.equal(out.returnDiscountOnStopsGbp > 0, true, "stops one way only still earn it on a return booking");
    assert.equal((await quote({ stops: { outbound: [stop("lisburn")] } })).body.returnDiscountOnStopsGbp, 0, "never on a one-way");
  });
  await check("airport charges stay at full price on a return with stops", async () => {
    const a = (await quote({ ...back, stops: { outbound: [stop("lisburn")] } })).body, plainQuote = await ordinary(back);
    const stopsOnly = a.legs[0].extraMilesFareGbp + a.legs[0].stopChargeGbp;
    assert.ok(Math.abs(a.amount - plainQuote.amount - stopsOnly * 0.95) <= 0.011, "only the stops are added, less their 5%");
  });
  await check("the return discount rate is the owner's own setting", async () => {
    pricing((s) => { s.returnDiscount = { ...s.returnDiscount, rate: 0.1 }; });
    const none = (await quote({ ...back, stops: { outbound: [stop("lisburn")] } })).body;
    pricing();
    const stopsOnly = none.legs[0].extraMilesFareGbp + none.legs[0].stopChargeGbp;
    assert.ok(Math.abs(none.returnDiscountOnStopsGbp - stopsOnly * 0.1) <= 0.011, `${none.returnDiscountOnStopsGbp} of ${stopsOnly}`);
  });
  await check("fixed fares are kept: Derry, both directions, and the stops are added at the mileage fares", async () => {
    const derry = { address: PLACES["place-derry"]!.address, id: "place-derry" };
    const to = { dropoffAddress: derry.address, dropoffPlaceId: derry.id, pickupAddress: bfs.formattedAddress, pickupPlaceId: bfs.placeId };
    const from = { pickupAddress: derry.address, pickupPlaceId: derry.id };
    for (const [bfsFare, ends] of [[110, to], [110, from], [99, to]] as const) {
      const set = (enabled: boolean) => pricing((s) => { s.derryCorridor = { ...s.derryCorridor, enabled, bfsSaloonFareGbp: bfsFare } as never; });
      set(false);
      const mileage = (await quote({ ...ends, stops: { outbound: [stop("portrush")] } })).body;
      set(true);
      const fixed = (await quote({ ...ends, stops: { outbound: [stop("portrush")] } })).body;
      assert.equal(fixed.ok, true, JSON.stringify(fixed));
      assert.ok(fixed.directAmount < mileage.directAmount, `the fixed fare is in use: ${fixed.directAmount} and ${mileage.directAmount}`);
      assert.ok(fixed.legs[0].extraMilesFareGbp > 0);
      assert.deepEqual(fixed.legs, mileage.legs, "the detour costs the same as it would without the fixed fare");
      assert.equal(fixed.amount, Math.round((fixed.directAmount + fixed.legs[0].extraMilesFareGbp + 5) * 100) / 100);
    }
    pricing();
  });
  await check("fixed fares are kept: Belfast city centre", async () => {
    const bhd = airport("BHD");
    PLACES["place-city"] = { lat: 54.5968, lng: -5.9301, address: "6 Example Street, Belfast BT1 5GS, UK" };
    const ends = { pickupAddress: PLACES["place-city"].address, pickupPlaceId: "place-city", dropoffAddress: bhd.formattedAddress, dropoffPlaceId: bhd.placeId };
    const set = (enabled: boolean) => pricing((s) => { s.cityCentreFare = { enabled, saloonFareGbp: 27, nightExtraGbp: 9 }; });
    set(false); const mileage = (await quote({ ...ends, stops: { outbound: [stop("bangor")] } })).body;
    set(true); const fixed = (await quote({ ...ends, stops: { outbound: [stop("bangor")] } })).body;
    const late = (await quote({ ...ends, outboundTime: "02:00", stops: { outbound: [stop("bangor")] } })).body;
    pricing();
    assert.equal(fixed.ok, true, JSON.stringify(fixed));
    assert.ok(fixed.directAmount < mileage.directAmount, `${fixed.directAmount} and ${mileage.directAmount}`);
    assert.deepEqual(fixed.legs, mileage.legs);
    assert.equal(late.directAmount - fixed.directAmount, 9, "the night extra is added once");
  });
  await check("return detour: measured against the direct road that way, so a longer road home isn't charged as a detour", async () => {
    const body = { ...back, stops: { return: [stop("lisburn")] } };
    const normal = (await quote(body)).body;
    oneWay = { from: `${bfs.lng},${bfs.lat};`, km: 20 };
    routes.length = 0;
    const longer = (await quote(body)).body;
    oneWay = null;
    assert.ok(routes.includes(`${bfs.lng},${bfs.lat};-5.67,54.66`), "the direct way home is measured");
    assert.equal(longer.directAmount, normal.directAmount, "the normal fare is unchanged");
    assert.ok(Math.abs(longer.legs[1].extraMiles - normal.legs[1].extraMiles) <= 0.1, `${longer.legs[1].extraMiles} and ${normal.legs[1].extraMiles}`);
    assert.ok(longer.legs[1].miles > normal.legs[1].miles + 12);
    assert.equal(longer.legs[0].extraMilesFareGbp, 0);
  });
  await check("a route through the stop that is shorter than going direct never lowers the price", async () => {
    oneWay = { from: `-5.67,54.66;${bfs.lng},${bfs.lat}`, km: 90 };
    const { body } = await quote({ pickupAddress: "5 Sample Road, Bangor, BT20, UK", stops: { outbound: [stop("lisburn")] } });
    oneWay = null;
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.legs[0].extraMiles, 0); assert.equal(body.legs[0].extraMilesFareGbp, 0);
    assert.equal(body.amount, body.directAmount + 5);
  });
  await check("a dearer time of day makes the extra miles dearer, never the £5", async () => {
    pricing((s) => { s.night = { ...s.night, enabled: true }; });
    const late = (await quote({ outboundTime: "02:00", stops: { outbound: [stop("newry")] } })).body;
    pricing();
    const noon = (await quote({ stops: { outbound: [stop("newry")] } })).body;
    assert.equal(late.legs[0].stopChargeGbp, 5);
    assert.ok(late.legs[0].extraMilesFareGbp > noon.legs[0].extraMilesFareGbp, `${late.legs[0].extraMilesFareGbp} then ${noon.legs[0].extraMilesFareGbp}`);
  });
  await check("the Estate is priced too, and the owner's own charge is used", async () => {
    mode("owner", 8);
    const { body } = await quote({ vehicleType: ESTATE_VEHICLE, stops: { outbound: [stop("lisburn")] } });
    assert.equal(body.vehicleType, ESTATE_VEHICLE); assert.equal(body.legs[0].stopChargeGbp, 8);
    mode("owner");
  });
  await check("a price or route sent with the request is ignored", async () => {
    const honest = (await quote({ stops: { outbound: [stop("lisburn")] } })).body;
    const forged = (await quote({ amount: 1, chargeGbp: 0, routeMetrics: { distanceKm: 1, durationMinutes: 1, source: "osrm" }, pickupLat: 1, pickupLng: 1, stops: { outbound: [{ ...stop("lisburn"), lat: 54.66, lng: -5.67 }] } })).body;
    assert.deepEqual(forged, honest);
  });

  await check("bad stops are refused: too many, not chosen from the list, repeated, return stops on a one-way", async () => {
    const l = stop("lisburn"), m = stop("moira");
    refused(await quote({ stops: { outbound: [l, m, l, m] } }), "stops_too_many");
    refused(await quote({ stops: { outbound: [{ address: l.address, placeId: "" }] } }), "stop_unconfirmed");
    refused(await quote({ stops: { outbound: [{ address: l.address }] } }), "stop_unconfirmed");
    refused(await quote({ stops: { outbound: [l, l] } }), "stop_duplicate");
    refused(await quote({ stops: { outbound: [stop("bangor")] } }), "stop_duplicate");
    refused(await quote({ stops: { outbound: [l, m, l] } }), "stop_duplicate");
    // The same spot under another name and id, and not next to itself.
    PLACES["place-lisburn-again"] = { lat: 54.5121, lng: -6.0451, address: "Example House, 14 Example Street, Lisburn, UK" };
    refused(await quote({ stops: { outbound: [l, m, stop("lisburn-again")] } }), "stop_duplicate");
    PLACES["place-bangor-again"] = { lat: 54.6601, lng: -5.6701, address: "Sample House, 7 Sample Road, Bangor, UK" };
    refused(await quote({ stops: { outbound: [l, stop("bangor-again")] } }), "stop_duplicate");
    assert.equal((await quote({ ...back, stops: { outbound: [l], return: [l] } })).body.ok, true, "the same stop each way is fine");
    refused(await quote({ stops: { outbound: [l], return: [m] } }), "stops_invalid");
    refused(await quote({ stops: { outbound: "x" } }), "stops_invalid");
    refused(await quote({ stops: [l] }), "stops_invalid");
    refused(await quote({}), "stops_invalid");
    refused(await quote({ pickupPlaceId: "", stops: { outbound: [l] } }), "address_confirmation_required");
    refused(await quote({ stops: { outbound: [{ address: l.address, placeId: "place-unknown" }] } }), "address_confirmation_required");
  });
  await check("a place that isn't the address beside it, or is off the island, is refused", async () => {
    refused(await quote({ stops: { outbound: [{ address: "2 Sample Lane, Portrush", placeId: "place-newry" }] } }), "address_confirmation_required");
    refused(await quote({ stops: { outbound: [stop("england")] } }), "outside_service_area");
    refused(await quote({ stops: { outbound: [{ address: "1 Example Street, Sampleton, England", placeId: "place-lisburn" }] } }), "outside_service_area");
  });
  await check("no road route: no price, never an estimate", async () => {
    routerDown = true;
    refused(await quote({ stops: { outbound: [stop("portrush")] } }), "routing_unavailable");
    routerDown = false;
  });
  await check("a stop can't get round airport charges or Dublin tolls: the owner prices those", async () => {
    const need = "stops_need_owner_price";
    refused(await quote({ stops: { outbound: [{ address: airport("BHD").formattedAddress, placeId: airport("BHD").placeId }] } }), need);
    refused(await quote({ stops: { outbound: [stop("by-airport")] } }), need);
    // Another name for it: the server's own address for the place decides.
    PLACES["place-alias"] = { lat: 54.62, lng: -5.9, address: `${airport("BHD").name}, Example Road, Belfast, UK` };
    const alias = await quote({ stops: { outbound: [{ address: "Example Road, Belfast", placeId: "place-alias" }] } });
    refused(alias, need);
    assert.match(alias.body.ownerNote, /airport/);
    refused(await quote({ dropoffAddress: PLACES["place-drogheda"]!.address, dropoffPlaceId: "place-drogheda", stops: { outbound: [stop("dublin")] } }), need);
    refused(await quote({ pickupAddress: bfs.formattedAddress, pickupPlaceId: bfs.placeId, dropoffAddress: dub.formattedAddress, dropoffPlaceId: dub.placeId, stops: { outbound: [stop("newry")] } }), need);
  });
  await check("fixed postcode fares in use: the owner prices it. Switched on with no rules: normal", async () => {
    const rule = { district: "BT20", airportCode: "BFS", saloonFareGbp: 70, enabled: true, approvalStatus: "approved", direction: "to-airport" };
    pricing((s) => { s.postcodePricingEnabled = true; s.postcodeRules = [rule as never]; });
    const withRule = await quote({ stops: { outbound: [stop("lisburn")] } });
    pricing((s) => { s.postcodePricingEnabled = true; });
    const noRule = await quote({ stops: { outbound: [stop("lisburn")] } });
    pricing();
    refused(withRule, "stops_need_owner_price");
    assert.equal(noRule.body.ok, true, JSON.stringify(noRule.body));
  });
  await check("Business Class and the large vehicle are never priced with stops", async () => {
    const executive = await quote({ vehicleType: EXECUTIVE_VEHICLE, dropoffAddress: PLACES["place-portrush"]!.address, dropoffPlaceId: "place-portrush", stops: { outbound: [stop("lisburn")] } });
    assert.notEqual(executive.body.ok, true);
    assert.notEqual((await quote({ passengers: 6, stops: { outbound: [stop("lisburn")] } })).body.ok, true);
  });
  await check("each place is looked up once, and a quote with stops stores nothing", async () => {
    clearGeocodeCache(); lookups = 0; writes = [];
    assert.equal((await quote({ ...back, outboundTime: "13:00", stops: { outbound: [stop("moira")], return: [stop("moira")] } })).body.ok, true);
    assert.ok(lookups <= 2, String(lookups));
    assert.deepEqual(writes, []);
  });
  await check("a journey without stops asks for the same route as before", async () => {
    routes.length = 0;
    await ordinary({ pickupAddress: PLACES["place-moira"]!.address, pickupPlaceId: "place-moira" });
    assert.ok(routes.length > 0 && routes.every((r) => r.split(";").length === 2));
    assert.ok(routes.includes(`-6.23,54.48;${bfs.lng},${bfs.lat}`));
  });
  await check("sums: pence exact, never cheaper than direct, no stops changes nothing", () => {
    assert.deepEqual(priceStopLeg({ stops: 2, directFareGbp: 60, routedFareGbp: 55, chargeGbp: 5 }), { stops: 2, extraMilesFareGbp: 0, stopChargeGbp: 10 });
    assert.equal(totalWithStops(114.95, [priceStopLeg({ stops: 1, directFareGbp: 60.1, routedFareGbp: 70.3, chargeGbp: 5 })]), 130.15);
    const two = [priceStopLeg({ stops: 1, directFareGbp: 60, routedFareGbp: 70, chargeGbp: 5 })];
    assert.equal(returnDiscountOnStops({ vehicleFaresGbp: 120, legs: two, rate: 0.05 }), 0.75);
    assert.equal(totalWithStops(114, two, 0.75), 128.25);
    assert.equal(returnDiscountOnStops({ vehicleFaresGbp: 120, legs: [], rate: 0.05 }), 0);
    // One rounding on the whole: fares 60.10 + 60.10 and stops 15.10 at 5% off is 128.54 (135.30 x 0.95 = 128.535).
    assert.equal(returnDiscountOnStops({ vehicleFaresGbp: 120.2, legs: [priceStopLeg({ stops: 1, directFareGbp: 60, routedFareGbp: 70.1, chargeGbp: 5 })], rate: 0.05 }), 0.75);
    assert.equal(totalWithStops(114.95, [priceStopLeg({ stops: 0, directFareGbp: 1, routedFareGbp: 99, chargeGbp: 5 })]), 114.95);
    assert.equal(journeyViaLine([{ address: "A" }, { address: "B" }]), "Via A, then B");
    const none = parseJourneyStops(undefined, { pickupAddress: "A", dropoffAddress: "B", returnJourney: false });
    assert.ok(none.ok && none.stops.outbound.length === 0);
  });
  await check("the Worker's copy of the rules matches", () => {
    assert.equal(readFileSync("shared/journey-stops.ts", "utf8"), readFileSync("workers/addresses/shared/journey-stops.ts", "utf8"));
  });
  if (failed) { console.error(`${failed} of ${n} failed`); process.exit(1); }
  console.log(`All ${n} journey stop checks passed`);
}
void main();
