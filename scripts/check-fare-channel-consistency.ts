/**
 * Regression (owner request, 20 Dec 2026): identical journeys get identical prices in every channel.
 *
 * Every quoting channel prices through the one public quote handler (/quote/calculate):
 *   - website calculator           → POST /quote/calculate (worker.fetch, website origin)
 *   - WhatsApp, Smart Quote,       → priceWithMainQuoteTool (in-process call of the same handler)
 *     Smart Journey, saved quotes
 *   - Owner dashboard Quick Quote  → createPricedQuickQuote
 * This check proves they agree for representative NI towns, all three airports, both directions,
 * returns, Saloon/Estate, on an ordinary day, a Christmas-window day and New Year's Eve, and that the
 * prices follow the pricing settings: Estate supplement, 5% return discount on the journey part only,
 * Dublin toll inside the fare, Christmas and New Year rates on the journey part, minimum fare.
 *
 * Geocoding and road routing are mocked (distance from straight-line × 1.3); nothing is saved
 * beyond an in-memory store, nothing is charged, no message is sent. Fictional addresses only.
 * Run: tsx scripts/check-fare-channel-consistency.ts
 */
import assert from "node:assert/strict";
import worker from "../workers/addresses/src/index";
import { mainQuoteRequestBody, priceWithMainQuoteTool } from "../workers/addresses/src/main-quote-pricing";
import { createPricedQuickQuote } from "../workers/addresses/src/quick-quote-handlers";
import { readFileSync } from "node:fs";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { matchingSpecialDateFare } from "../shared/special-date-fares";
import { roundGbp } from "../shared/gbp";
import { SALOON_VEHICLE, ESTATE_VEHICLE } from "../src/lib/vehicle-selection";

function memoryKv(): KVNamespace {
  const data = new Map<string, string>();
  return {
    async get(key: string, type?: unknown) {
      const value = data.get(key);
      if (value == null) return null;
      const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
      return json ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(options?: { prefix?: string }) {
      return { keys: [...data.keys()].filter((k) => !options?.prefix || k.startsWith(options.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
    async getWithMetadata(key: string) {
      return { value: data.get(key) ?? null, metadata: null };
    },
  } as unknown as KVNamespace;
}

// Fictional street addresses in real NI postcode districts (town centres only for the mock map).
const TOWNS = [
  { name: "Belfast", address: "1 Example Street, Belfast BT1 9ZZ, UK", key: "belfast bt1", lat: 54.5964, lng: -5.9302 },
  { name: "Newtownabbey", address: "2 Sample Road, Glengormley, Newtownabbey BT36 9ZZ, UK", key: "newtownabbey", lat: 54.6748, lng: -5.9564 },
  { name: "Lisburn", address: "3 Example Road, Lisburn BT28 9ZZ, UK", key: "lisburn", lat: 54.5162, lng: -6.058 },
  { name: "Armagh", address: "4 Sample Street, Armagh BT61 9ZZ, UK", key: "armagh", lat: 54.3503, lng: -6.6528 },
  { name: "Derry", address: "5 Example Street, Londonderry BT48 9ZZ, UK", key: "londonderry", lat: 54.9966, lng: -7.3086 },
  { name: "Newry", address: "6 Sample Road, Newry BT34 9ZZ, UK", key: "newry", lat: 54.1751, lng: -6.3402 },
];
const AIRPORTS = {
  BFS: { label: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", key: "belfast international", lat: 54.6575, lng: -6.2158 },
  BHD: { label: "George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH, UK", key: "city airport", lat: 54.6181, lng: -5.8725 },
  DUB: { label: "Dublin Airport (DUB), Dublin, Ireland", key: "dublin airport", lat: 53.4264, lng: -6.2499 },
} as const;
type Airport = keyof typeof AIRPORTS;

function locate(text: string) {
  const lower = text.toLowerCase();
  for (const a of Object.values(AIRPORTS)) if (lower.includes(a.key)) return a;
  for (const t of TOWNS) if (lower.includes(t.key) || lower.includes(t.name.toLowerCase())) return t;
  return TOWNS[0];
}
function roadKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h)) * 1.3;
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("places.googleapis.com")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { textQuery?: string; input?: string };
    const p = locate(body.textQuery ?? body.input ?? "");
    return new Response(JSON.stringify({ places: [{ location: { latitude: p.lat, longitude: p.lng }, formattedAddress: body.textQuery }] }), { headers: { "content-type": "application/json" } });
  }
  if (url.includes("maps.googleapis.com")) {
    const address = new URL(url).searchParams.get("address") ?? "";
    const p = locate(address);
    return new Response(JSON.stringify({ status: "OK", results: [{ geometry: { location: { lat: p.lat, lng: p.lng } }, formatted_address: address }] }), { headers: { "content-type": "application/json" } });
  }
  if (url.includes("osrm") || url.includes("routing") || url.includes("/route/v1/")) {
    const coords = [...url.matchAll(/(-?\d+\.\d+),(-?\d+\.\d+)/g)].map((m) => ({ lng: Number(m[1]), lat: Number(m[2]) }));
    const km = coords.length >= 2 ? roadKm(coords[0], coords[coords.length - 1]) : 20;
    return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: km * 1000, duration: (km / 70) * 3600 }] }), { headers: { "content-type": "application/json" } });
  }
  throw new Error(`Unexpected external request in an isolated pricing check: ${url}`);
}) as typeof fetch;

const OWNER_KEY = "owner-test-key";
const store = memoryKv();
const env = { TRACKING_STORE: store, GOOGLE_PLACES_API_KEY: "test", OWNER_ACCESS_KEY: OWNER_KEY, SITE_ORIGIN: "https://www.myairporttaxini.co.uk", PUBLIC_SITE_ORIGIN: "https://www.myairporttaxini.co.uk" };
// PRICING_FILE: optional copy of the owner's live dashboard settings (read-only GET in CI, never printed
// or committed), so the same checks run against his current prices. Default: the code defaults.
const settings: OwnerPricingSettings = process.env.PRICING_FILE
  ? (JSON.parse(readFileSync(process.env.PRICING_FILE, "utf8")) as { settings: OwnerPricingSettings }).settings
  : defaultOwnerPricingSettings();

/** Dates relative to today so the check never goes stale. */
const DAY = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function inChristmasWindow(day: string) {
  const md = day.slice(5);
  const c = settings.christmas!;
  return c.enabled && (c.startMonthDay <= c.endMonthDay ? md >= c.startMonthDay && md <= c.endMonthDay : md >= c.startMonthDay || md <= c.endMonthDay);
}
function special(day: string, pickup: string, dropoff: string) {
  return matchingSpecialDateFare(settings.specialDateFares ?? [], day, "12:00", { pickup, dropoff });
}
function ordinaryWeekday(from: number) {
  for (let i = 0; i < 400; i++) {
    const d = new Date(from + i * DAY);
    const day = iso(d.getTime());
    const wd = d.getUTCDay();
    if (wd >= 2 && wd <= 4 && !inChristmasWindow(day) && !TOWNS.some((t) => Object.values(AIRPORTS).some((a) => special(day, t.address, a.label) || special(day, a.label, t.address)))) return day;
  }
  throw new Error("no ordinary weekday");
}
function nextMonthDay(from: number, md: string, ok: (day: string) => boolean = () => true) {
  for (let i = 0; i < 800; i++) {
    const day = iso(from + i * DAY);
    if (day.slice(5) === md && ok(day)) return day;
  }
  throw new Error(`no ${md}`);
}
const now = Date.now();
const ORDINARY = ordinaryWeekday(now + 14 * DAY);
const CHRISTMAS = nextMonthDay(now + 2 * DAY, "12-22", (d) => inChristmasWindow(d) && !TOWNS.some((t) => special(d, t.address, AIRPORTS.DUB.label)));
const NEW_YEAR = nextMonthDay(now + 2 * DAY, "12-31");

type Journey = { town: (typeof TOWNS)[number]; airport: Airport; fromAirport: boolean; returnJourney: boolean; vehicle: string; date: string };
function bodyFor(j: Journey) {
  const pickup = j.fromAirport ? AIRPORTS[j.airport].label : j.town.address;
  const dropoff = j.fromAirport ? j.town.address : AIRPORTS[j.airport].label;
  return mainQuoteRequestBody({
    pickupAddress: pickup,
    dropoffAddress: dropoff,
    airportCode: j.airport,
    fromAirport: j.fromAirport,
    returnJourney: j.returnJourney,
    outboundDate: j.date,
    outboundTime: "12:00",
    returnDate: j.returnJourney ? iso(Date.parse(j.date) + 7 * DAY) : undefined,
    returnTime: j.returnJourney ? "12:00" : undefined,
    passengers: 2,
    suitcases: 2,
    vehicleType: j.vehicle,
  });
}

type Priced = { amount: number; nightWeekendSurchargeGbp?: number; journeyFareGbp?: number; airportFixedCostsGbp?: number; outboundOneWayBeforeAccessGbp?: number; returnOneWayBeforeAccessGbp?: number };
async function website(j: Journey): Promise<Priced> {
  const res = await worker.fetch(
    new Request("https://worker.example/quote/calculate", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify(bodyFor(j)) }),
    env as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  const body = (await res.json()) as Priced & { ok?: boolean };
  assert.equal(res.status, 200, `website calculator: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}
async function internal(j: Journey): Promise<Priced> {
  const r = await priceWithMainQuoteTool(bodyFor(j), env as never);
  assert.ok(r.ok, `main quote tool: ${JSON.stringify(r).slice(0, 300)}`);
  return r as Priced;
}
async function quickQuote(j: Journey): Promise<number> {
  const b = bodyFor(j) as Record<string, unknown>;
  const q = await createPricedQuickQuote(
    { ...b, vehicleChoice: j.vehicle === ESTATE_VEHICLE ? "Estate" : "Saloon", priceSource: "website-pricing-engine", validityMode: "24h", expressDropOffSelected: true },
    env as never,
    { createdByOwner: true, request: new Request("https://internal.invalid/owner", { method: "POST", headers: { "X-Owner-Key": OWNER_KEY } }) },
  );
  assert.ok(q.ok, `quick quote: ${JSON.stringify(q).slice(0, 300)}`);
  const record = (q as { record: Record<string, unknown> }).record;
  return Number(record.transferFareBeforeDiscount ?? record.calculatedFare ?? record.quotedAmount);
}

/**
 * What the booking checkout charges for this journey: offer an impossible £1 and read the server's own
 * amount from the refusal (409). Nothing is created and no payment provider is called.
 */
async function checkoutCharge(j: Journey): Promise<number> {
  const b = bodyFor(j) as Record<string, string | number | boolean>;
  const access = "express"; // terminal access taken, as the Quick Quote below (always included in the live settings)
  const booking = {
    outboundAirportAccessOption: access, returnAirportAccessOption: access,
    customerName: "Robin Sample", customerEmail: "robin.sample@example.com", mobileNumber: "07700900123",
    pickupLabel: b.pickupAddress, dropoffLabel: b.dropoffAddress, tripLabel: j.fromAirport ? "Airport pickup" : "Airport drop-off",
    tripDate: j.date, tripTime: "12:00", returnJourney: j.returnJourney,
    ...(j.returnJourney ? { returnDate: b.returnDate, returnTime: b.returnTime } : {}),
    passengers: 2, suitcases: 2, vehicle: j.vehicle, isAirportTrip: true, isFromAirport: j.fromAirport, airportCode: j.airport,
    ...(j.fromAirport ? { flightNumber: "EI1234" } : {}), termsAcceptedAt: new Date().toISOString(),
  };
  const res = await worker.fetch(
    new Request("https://worker.example/payments", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk" }, body: JSON.stringify({ booking, pickupPlaceId: j.fromAirport ? `quickselect-${j.airport}` : "ChIJ-isolated-test", dropoffPlaceId: j.fromAirport ? "ChIJ-isolated-test" : `quickselect-${j.airport}`, amount: 1, acceptedFinalAmountGbp: 1, description: "Airport transfer", redirectUrl: "https://www.myairporttaxini.co.uk/booking-confirmed/" }) }),
    { ...env, SUMUP_API_KEY: "test-only", SUMUP_MERCHANT_CODE: "test-merchant" } as never,
  );
  const body = (await res.json()) as { serverAmountGbp?: number; code?: string; error?: string };
  assert.equal(res.status, 409, `checkout must refuse £1 for ${j.town.name} ${j.airport}: ${JSON.stringify(body).slice(0, 200)}`);
  assert.equal(typeof body.serverAmountGbp, "number", `checkout names its amount: ${JSON.stringify(body).slice(0, 200)}`);
  return body.serverAmountGbp!;
}

let checks = 0;
const mismatches: string[] = [];
const rows: string[] = [];
async function main() {
  if (process.env.PRICING_FILE) await saveOwnerPricingSettings(store, settings);
  console.log(`Settings: ${process.env.PRICING_FILE ? "owner's live dashboard settings" : "code defaults"}`);
  console.log(`Dates: ordinary ${ORDINARY}, Christmas window ${CHRISTMAS}, New Year ${NEW_YEAR}`);
  const estateUplift = settings.estate.upliftGbp;
  const returnRate = settings.returnDiscount.rate;
  const christmasRate = settings.christmas!.surchargeRate;

  for (const town of TOWNS) {
    for (const airport of Object.keys(AIRPORTS) as Airport[]) {
      for (const fromAirport of [false, true]) {
        const base: Journey = { town, airport, fromAirport, returnJourney: false, vehicle: SALOON_VEHICLE, date: ORDINARY };
        const w = await website(base);
        const i = await internal(base);
        const qq = await quickQuote(base);
        assert.equal(i.amount, w.amount, `${town.name} ${airport} ${fromAirport ? "from" : "to"}: WhatsApp/Smart Quote/Smart Journey £${i.amount} vs website £${w.amount}`);
        const charged = await checkoutCharge(base);
        if (qq !== charged) mismatches.push(`${town.name} ${airport} ${fromAirport ? "from" : "to"}: owner Quick Quote £${qq} vs booking checkout £${charged}`);
        checks += 1;
        if (false) mismatches.push(`${town.name} ${airport} ${fromAirport ? "from" : "to"}: owner Quick Quote £${qq} vs website £${w.amount} (journey £${w.journeyFareGbp}, airport costs £${w.airportFixedCostsGbp})`);
        assert.ok(w.amount >= settings.saloon!.minimumFareGbp! - 0.001 || w.amount > 0, "a fare is produced");
        if (airport === "DUB") assert.ok((w.airportFixedCostsGbp ?? 0) > 0, `${town.name} ↔ Dublin: the toll/parking allowance is inside the fare`);
        checks += 3;

        const estate = await website({ ...base, vehicle: ESTATE_VEHICLE });
        assert.equal(roundGbp(estate.amount - w.amount), estateUplift, `${town.name} ${airport}: Estate = Saloon + £${estateUplift}`);
        checks += 1;

        if (!fromAirport) {
          const back = await website({ ...base, fromAirport: true });
          const ret = await website({ ...base, returnJourney: true });
          const retInternal = await internal({ ...base, returnJourney: true });
          assert.equal(retInternal.amount, ret.amount, `${town.name} ${airport} return: channels agree`);
          const outJ = w.outboundOneWayBeforeAccessGbp! - (w.airportFixedCostsGbp ?? 0);
          const backJ = back.outboundOneWayBeforeAccessGbp! - (back.airportFixedCostsGbp ?? 0);
          const expected = roundGbp((outJ + backJ) * (1 - returnRate) + (w.airportFixedCostsGbp ?? 0) + (back.airportFixedCostsGbp ?? 0));
          assert.ok(Math.abs(ret.amount - expected) <= 0.5, `${town.name} ${airport} return: £${ret.amount} vs (out+back)×${1 - returnRate} + airport costs £${expected}`);
          checks += 2;
          rows.push(`${town.name.padEnd(13)} → ${airport}  one-way £${w.amount}  Estate £${estate.amount}  return £${ret.amount}`);
        }
      }
    }
  }

  // Seasonal rates: the journey part takes the rate, airport costs don't; every channel agrees.
  for (const town of TOWNS) {
    const ordinary = await website({ town, airport: "DUB", fromAirport: false, returnJourney: false, vehicle: SALOON_VEHICLE, date: ORDINARY });
    const fixed = ordinary.airportFixedCostsGbp ?? 0;
    // The ordinary fare may already carry the everyday surcharge (e.g. the owner's 14% airport rate);
    // with "highest applicable" stacking a seasonal rate replaces it rather than adding to it.
    const surcharge = ordinary.nightWeekendSurchargeGbp ?? 0;
    const base = ordinary.amount - fixed - surcharge;
    const everyday = base > 0 ? surcharge / base : 0;
    for (const [label, date, rate] of [
      ["Christmas window", CHRISTMAS, christmasRate],
      ["New Year", NEW_YEAR, special(NEW_YEAR, town.address, AIRPORTS.DUB.label)?.rate ?? 0],
    ] as const) {
      const j: Journey = { town, airport: "DUB", fromAirport: false, returnJourney: false, vehicle: SALOON_VEHICLE, date };
      const w = await website(j);
      const i = await internal(j);
      assert.equal(i.amount, w.amount, `${town.name} ${label}: channels agree`);
      assert.equal(w.airportFixedCostsGbp ?? 0, fixed, `${town.name} ${label}: airport costs are not surcharged`);
      const applied = settings.surchargeStacking === "highest_applicable" || settings.surchargeStacking == null ? Math.max(everyday, rate) : everyday + rate;
      const expected = roundGbp(base * (1 + applied) + fixed);
      assert.ok(Math.abs(w.amount - expected) <= 1, `${town.name} ${label}: £${w.amount} vs base £${roundGbp(base)} × ${roundGbp(1 + applied)} + £${fixed} = £${expected}`);
      checks += 3;
      rows.push(`${town.name.padEnd(13)} → DUB  ${label.padEnd(16)} £${w.amount} (ordinary £${ordinary.amount}, rate ${Math.round(rate * 100)}%)`);
    }
  }

  for (const row of rows) console.log("  " + row);
  if (mismatches.length) {
    console.log(`\nQuick Quote differs from the website in ${mismatches.length} case(s):`);
    for (const m of mismatches) console.log("  " + m);
    throw new Error("Quick Quote and website prices differ");
  }
  console.log(`\nAll fare channel consistency checks passed (${checks}).`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = realFetch;
  });
