/**
 * Smart Quote & Approval Centre, Stage 2: private recommended fares.
 *
 * Runs the real Worker (index.ts) and the real website calculator against made-up settings, routes and
 * customers. No network, no live data. The drive-to-pickup settings here are invented.
 * Run: npx tsx scripts/check-fare-recommendation.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { A2aQuoteRequestRecord } from "../shared/a2a-personalised-quote";
import { a2aQuoteRefKey, a2aQuoteTokenKey } from "../shared/a2a-personalised-quote";
import type { BespokeQuoteRecord } from "../shared/bespoke-quote";
import { toBespokeQuotePublicView } from "../shared/bespoke-quote";
import { bookingJobKey, type BookingJobRecord } from "../shared/booking-job";
import {
  applyFareDecision, enquiryFromBespoke, enquiryFromBookingJob, fareDecisionKey, parseRecommendationOverrides,
  recommendationFingerprint, resolveRecommendationInputs, type FareDecisionRecord,
} from "../shared/fare-recommendation";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { explainLegPremium, lateEventCollection, RETURN_ONLY_FESTIVE_WORDING, suggestPremiumWording } from "../src/lib/premium-explanation";
import { tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { belfastEventFixture } from "./fare-recommendation-fixtures";
import { applyBelfastEventAction, createBelfastEvent } from "../shared/belfast-events";
import worker from "../workers/addresses/src/index";

const OWNER = "test-owner-key";
let clock = Date.parse("2026-12-16T12:00:00Z");
const RealDate = Date;
class ClockDate extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(clock);
    else super(...(a as [string]));
  }
  static now() {
    return clock;
  }
}
globalThis.Date = ClockDate as DateConstructor;

// ---------------------------------------------------------------- made-up world
const POINTS: Array<[RegExp, number, number]> = [
  [/city hall/i, 54.5966, -5.9301], [/armagh/i, 54.3503, -6.6528], [/croke park/i, 53.3607, -6.2512],
  [/slieve donard/i, 54.2136, -5.8886], [/portrush/i, 55.2003, -6.6335], [/ardglass/i, 54.2606, -5.6062],
  [/bangor/i, 54.6653, -5.6689], [/lisburn/i, 54.5162, -6.058], [/hotel/i, 54.6, -5.92],
  [/dublin airport/i, 53.4264, -6.2499], [/belfast international/i, 54.6575, -6.2158], [/belfast city airport/i, 54.6181, -5.8725],
];
let routesDown = false;
let homeRoutesDown = false;
const externalWrites: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname.endsWith("googleapis.com")) {
    const body = request.method === "POST" ? ((await request.json()) as { textQuery?: string; input?: string }) : {};
    const q = body.textQuery ?? body.input ?? url.searchParams.get("address") ?? "";
    const hit = POINTS.find(([re]) => re.test(q));
    if (!hit) return Response.json({ places: [], results: [], status: "ZERO_RESULTS" });
    return Response.json({ places: [{ id: "x", formattedAddress: q, location: { latitude: hit[1], longitude: hit[2] } }], results: [{ geometry: { location: { lat: hit[1], lng: hit[2] } } }], status: "OK" });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    if (routesDown) return new Response("down", { status: 503 });
    const [a, b] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    if (homeRoutesDown && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 111 * Math.cos((54.5 * Math.PI) / 180)) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
  }
  externalWrites.push(`${request.method} ${url.origin}${url.pathname}`);
  return new Response("blocked", { status: 500 });
}) as typeof fetch;

const data = new Map<string, string>();
const writes: string[] = [];
const kv = {
  async get(key: string | string[], type?: unknown): Promise<unknown> {
    if (Array.isArray(key)) return new Map(await Promise.all(key.map(async (k) => [k, await kv.get(k, type)] as const)));
    const v = data.get(key) ?? null;
    const json = type === "json" || (type && typeof type === "object" && (type as { type?: string }).type === "json");
    return v !== null && json ? JSON.parse(v) : v;
  },
  async getWithMetadata(key: string, type?: unknown) {
    return { value: await kv.get(key, type), metadata: null };
  },
  async put(key: string, value: string) {
    writes.push(key);
    data.set(key, value);
  },
  async delete(key: string) {
    writes.push(`delete ${key}`);
    data.delete(key);
  },
  async list(o: { prefix?: string } = {}) {
    return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
};
const bespoke = new Map<string, BespokeQuoteRecord>();
const doActions: string[] = [];
const ns = {
  idFromName: (name: string) => name,
  get: (name: string) => ({
    async fetch(url: string) {
      doActions.push(new URL(url).pathname.slice(1));
      return Response.json({ record: bespoke.get(name.replace(/^quote:/, "")) ?? null, notifications: [] });
    },
  }),
};
const env: Record<string, unknown> = {
  OWNER_ACCESS_KEY: OWNER, DRIVER_ACCESS_KEY: "test-driver-key", GOOGLE_PLACES_API_KEY: "test", QUOTE_RECEIPT_SECRET: "test",
  TRACKING_STORE: kv, BESPOKE_QUOTE_COORDINATOR: ns, EVENTS_HUB_PUBLIC: "1", OWNER_FARE_RECOMMENDATIONS: "1",
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

function settings(patch: (s: OwnerPricingSettings) => void = () => {}): OwnerPricingSettings {
  const s = defaultOwnerPricingSettings();
  s.version = 10;
  s.bfsMinimumSaloonFareGbp = 38;
  s.estate.upliftGbp = 10;
  s.minibus = { ...s.minibus, publicEnabled: true, requestQuote: true, multiplier: 1.25 };
  s.executive = { ...s.executive, multiplier: 1.3, minimumFareGbp: 75, requestQuote: true };
  s.returnDiscount = { rate: 0.05 };
  // Not the built-in fees, so a forgotten setting shows up.
  s.terminalAccess = { bfsGbp: 7, bhdGbp: 6 };
  s.meetGreet = { bfsGbp: 18, bhdGbp: 17, dubGbp: 19 };
  s.dublinAirportFareAdjustment = { rate: -0.075 };
  s.evening = { enabled: true, surchargeRate: 0.14, startMinutes: 1080, endMinutes: 1320 };
  s.night = { ...s.night, enabled: true, surchargeRate: 0.14, startMinutes: 1320, endMinutes: 1080 };
  s.weekend = { ...s.weekend, enabled: true, surchargeRate: 0.14, days: [0, 6] };
  s.christmas = { enabled: true, surchargeRate: 1, startMonthDay: "12-24", endMonthDay: "12-27" };
  s.specialDateFares = [{ name: "New Year", enabled: true, start: "2026-12-31T00:00", end: "2027-01-01T23:59", annual: true, direction: "all", venue: "", rate: 1 }];
  // Invented drive-to-pickup figures.
  s.profitability = { ...s.profitability, positioningChargeEnabled: true, positioningFreeMiles: 5, positioningRatePerMileGbp: 0.4, positioningA2aEnabled: true, positioningA2aFreeMiles: 20, positioningA2aRatePerMileGbp: 0.3 };
  patch(s);
  return s;
}
function saveSettings(s: OwnerPricingSettings) {
  data.set("owner:pricing-settings", JSON.stringify(s));
  clock += 11 * 60_000; // past the calculator's own settings and route caches
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function call(path: string, body?: unknown, headers: Record<string, string> = { "X-Owner-Key": OWNER }): Promise<{ status: number; body: Json; text: string }> {
  const r = await worker.fetch(
    new Request(`https://worker.test${path}`, { method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", Origin: "https://www.myairporttaxini.co.uk", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    env as never, ctx as never,
  );
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {}, text };
}
const recommend = (source: string, reference: string, overrides?: unknown) => call("/owner/fare-recommendation", { source, reference, ...(overrides ? { overrides } : {}) });

const CH = "Belfast City Hall, Donegall Square, Belfast";
const DUB = "Dublin Airport (DUB), Dublin, Ireland";
const BFS = "Belfast International Airport (BFS)";
const BHD = "George Best Belfast City Airport (BHD)";

function request(ref: string, category: "event" | "business_class", journey: Partial<BespokeQuoteRecord["journey"]>, extra: Partial<BespokeQuoteRecord> = {}): string {
  bespoke.set(ref, {
    schemaVersion: 1, reference: ref, category, status: "NEW", version: 1, createdAt: "2026-12-16T09:00:00Z", updatedAt: "2026-12-16T09:00:00Z",
    customer: { name: "Sample Customer", email: "sample@example.com", phone: "07700 900111" },
    journey: { pickupAddress: CH, destinationAddress: "Croke Park, Jones' Road, Dublin 3", date: "2027-08-21", time: "14:00", returnJourney: false, passengers: 4, additionalStops: [], groupVehicleRequested: false, ...journey },
    ...(category === "event" ? { event: { title: "Sample Concert", date: "2027-08-21", venue: "Croke Park" } } : { serviceType: "corporate" as const }),
    consent: { termsAcceptedAt: "2026-12-16T09:00:00Z", termsVersion: "t", privacyAcknowledged: true },
    owner: { availability: "unknown" }, quoteHistory: [], payments: [], history: [], dedupeFingerprint: "x", ...extra,
  } as BespokeQuoteRecord);
  return ref;
}
function job(id: string, patch: Partial<BookingJobRecord>): string {
  data.set(bookingJobKey(id), JSON.stringify({
    id, createdAt: "2026-12-16T09:00:00Z", status: "awaiting_payment", kind: "booking-request", customerName: "Sample", customerEmail: "s@example.com", customerMobile: "07700900111",
    tripLabel: "Transfer", pickupLabel: CH, dropoffLabel: DUB, returnJourney: false, tripDate: "2027-01-14", tripTime: "10:00", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true, ...patch,
  }));
  return id;
}

/** The website's price for the same journey: its public calculator, then its own final step. */
async function websitePrice(j: { pickup: string; dropoff: string; date: string; time: string; returnDate?: string; returnTime?: string; passengers: number; suitcases: number; vehicle: string }, owner = false) {
  const q = (await call("/quote/calculate", {
    pickupAddress: j.pickup, dropoffAddress: j.dropoff, returnJourney: Boolean(j.returnDate), journeyMode: j.returnDate ? "return" : "one-way",
    outboundDate: j.date, outboundTime: j.time, returnDate: j.returnDate ?? "", returnTime: j.returnTime ?? "", passengers: j.passengers, suitcases: j.suitcases,
    vehicleType: j.vehicle, quoteProtocol: "optional-terminal-access-v4",
  }, owner ? { "X-Owner-Key": OWNER } : {})).body;
  assert.equal(q.ok, true, JSON.stringify(q));
  const payable = composeWebsiteFareBreakdown({
    preserveFixedFarePence: q.preserveBfsMinimumPence === true, journeyFareBeforeAirportAccessGbp: q.journeyFareGbp ?? q.amount, airportFixedCostsGbp: q.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: q.nightWeekendSurchargeGbp ?? 0, airportAccessChargeGbp: 0, returnJourney: q.returnJourney,
    ...(j.vehicle === EXECUTIVE_VEHICLE ? { businessClassMinimumFareGbp: 75 } : {}), outboundOneWayBeforeAccessGbp: q.outboundOneWayBeforeAccessGbp, returnOneWayBeforeAccessGbp: q.returnOneWayBeforeAccessGbp, returnDiscountRate: 0.05,
  }).finalAmountPayableGbp;
  return { calculator: q.amount as number, payable };
}

let passed = 0;
async function check(name: string, run: () => void | Promise<void>) {
  await run();
  passed += 1;
  console.log(`ok - ${name}`);
}
/** Money lines must add up to the fare shown. */
function assertLinesAddUp(j: Json) {
  const at = j.lines.findIndex((l: Json) => l.label === "Calculator fare");
  const money = (v: string) => (/^−?£[\d.]+$/.test(v) ? Number(v.replace("−£", "-").replace("£", "")) : 0);
  const skip = /included above|Route mileage|Mileage calculation/;
  const parts = j.lines.slice(0, at).filter((l: Json) => !skip.test(l.label)).reduce((s: number, l: Json) => s + money(l.value), 0);
  assert.ok(Math.abs(parts - j.calculatorFareGbp) < 0.011, `${j.pickup} → ${j.dropoff}: lines ${parts} vs calculator ${j.calculatorFareGbp} ${JSON.stringify(j.lines)}`);
  const total = j.calculatorFareGbp + j.lines.slice(at + 1).reduce((s: number, l: Json) => s + money(l.value), 0);
  assert.ok(Math.abs(total - j.farePerVehicleGbp) < 0.011, "lines reach the final fare");
}

async function main() {
  saveSettings(settings());

  await check("off by default: every route answers 404 and wrangler.toml keeps it off", async () => {
    env.OWNER_FARE_RECOMMENDATIONS = "0";
    for (const [p, b] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", {}], ["/api/owner/fare-recommendation/decision", {}]] as const) assert.equal((await call(p, b)).status, 404);
    env.OWNER_FARE_RECOMMENDATIONS = "1";
    assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^OWNER_FARE_RECOMMENDATIONS = "0"$/m);
  });

  await check("owner key in the header only", async () => {
    job("JOB-AUTH", {});
    const body = { source: "website_request", reference: "JOB-AUTH" };
    assert.equal((await call("/owner/fare-recommendation", body, {})).status, 401);
    assert.equal((await call("/owner/fare-recommendation", body, { "X-Driver-Key": "test-driver-key" })).status, 401);
    assert.equal((await call(`/owner/fare-recommendation?key=${OWNER}`, body, {})).status, 400);
    assert.equal((await call("/owner/fare-recommendation/decision", { ...body, action: "approve" }, {})).status, 401);
    assert.equal((await call("/owner/fare-recommendation", body)).status, 200);
  });

  await check("same price as the website, for every vehicle, direction, airport, date rule and return", async () => {
    const routes: Array<[string, string]> = [[CH, DUB], [DUB, CH], [CH, BFS], [BFS, CH], [BHD, "Bangor Marina, Bangor"], ["Lisburn Railway Station, Lisburn", BHD], [CH, "The Mall, Armagh"], [CH, "Croke Park, Jones' Road, Dublin 3"], [BFS, BHD], [BHD, DUB], [DUB, BFS]];
    const dates: Array<[string, string, string?, string?]> = [["2027-01-14", "10:00"], ["2027-01-16", "23:30"], ["2026-12-25", "10:00"], ["2026-12-31", "20:00"], ["2027-01-14", "10:00", "2027-01-18", "18:00"], ["2026-12-21", "10:00", "2026-12-26", "18:00"]];
    let n = 0;
    for (const [pickup, dropoff] of routes) {
      for (const [date, time, returnDate, returnTime] of dates) {
        for (const [label, vehicle, owner] of [["Saloon", SALOON_VEHICLE, false], ["Estate", ESTATE_VEHICLE, false], ["7 Seater Minibus", MINIBUS_VEHICLE, true], ["Business Class", EXECUTIVE_VEHICLE, true]] as const) {
          // The public calculator refuses a price for request-only vehicles, so those compare with Quick Quote's owner route.
          const site = await websitePrice({ pickup, dropoff, date, time, returnDate, returnTime, passengers: 2, suitcases: 2, vehicle }, owner);
          const id = job("JOB-PARITY", { pickupLabel: pickup, dropoffLabel: dropoff, tripDate: date, tripTime: time, returnJourney: Boolean(returnDate), returnDate, returnTime, vehicle: label });
          const r = (await recommend("website_request", id)).body.recommendation;
          assert.equal(r.status, "ready", JSON.stringify(r.missing));
          assert.equal(r.journeys[0].calculatorFareGbp, site.calculator, `${pickup} → ${dropoff} ${date} ${label}`);
          assert.equal(r.recommendedFareGbp, site.payable, `${pickup} → ${dropoff} ${date} ${label}`);
          assertLinesAddUp(r.journeys[0]);
          n += 1;
        }
      }
    }
    assert.equal(n, 264);
  });

  await check("same price as Quick Quote for the same journey", async () => {
    const quick = (await call("/owner/quick-quotes", { pickupAddress: CH, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, returnJourney: true, outboundDate: "2027-01-14", outboundTime: "10:00", returnDate: "2027-01-18", returnTime: "18:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", validityMode: "24h" })).body;
    const id = job("JOB-QQ", { returnJourney: true, returnDate: "2027-01-18", returnTime: "18:00" });
    const r = (await recommend("website_request", id)).body.recommendation;
    const amount = Number(quick.quote?.quotedAmount ?? quick.quotedAmount ?? quick.quote?.amount ?? quick.amount);
    assert.ok(Number.isFinite(amount), JSON.stringify(quick).slice(0, 400));
    assert.equal(r.recommendedFareGbp, amount);
  });

  await check("a dashboard price change moves the recommendation with no other change", async () => {
    const id = job("JOB-CHANGE", { vehicle: "Estate" });
    const before = (await recommend("website_request", id)).body.recommendation;
    saveSettings(settings((s) => { s.version = 11; s.estate.upliftGbp = 25; }));
    const after = (await recommend("website_request", id)).body.recommendation;
    assert.equal(after.recommendedFareGbp - before.recommendedFareGbp, 15);
    assert.equal(after.pricingVersion, 11);
    saveSettings(settings());
  });

  await check("airport access and Meet & Greet use the dashboard fees and the customer's own choices", async () => {
    const id = job("JOB-ACCESS", { pickupLabel: BFS, dropoffLabel: CH });
    const free = (await recommend("website_request", id)).body.recommendation;
    assert.ok(free.checks.some((c: Json) => c.code === "airport_access" && !c.confirm));
    const s = settings();
    const express = (await recommend("website_request", id, { airportAccess: "express" })).body.recommendation;
    assert.equal(express.recommendedFareGbp, free.recommendedFareGbp + s.terminalAccess.bfsGbp);
    const meet = (await recommend("website_request", id, { airportAccess: "meet-greet" })).body.recommendation;
    assert.equal(meet.recommendedFareGbp, free.recommendedFareGbp + s.meetGreet.bfsGbp);
    assertLinesAddUp(meet.journeys[0]);
    const quote = { reference: "MATNI-AQ-TEST", paymentToken: "secret-token", status: "AWAITING_QUOTE", createdAt: "x", updatedAt: "x", booking: { customerName: "S", customerEmail: "s@example.com", mobileNumber: "1", tripLabel: "T", pickupLabel: BFS, dropoffLabel: CH, returnJourney: false, tripDate: "2027-01-14", tripTime: "10:00", returnDate: "", returnTime: "", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true, outboundAirportAccessOption: "express" } } as unknown as A2aQuoteRequestRecord;
    data.set(a2aQuoteRefKey(quote.reference), JSON.stringify(quote));
    data.set(a2aQuoteTokenKey("secret-token"), quote.reference);
    const own = await recommend("personal_quote", quote.reference);
    assert.equal(own.body.recommendation.recommendedFareGbp, express.recommendedFareGbp);
    assert.ok(!own.text.includes("secret-token"));
  });

  await check("missing details are listed and no fare is shown", async () => {
    const ref = request("MATNI-BQ-270821-AAAAAA", "event", { luggage: "a few bags", additionalStops: ["Newry"] });
    const r = (await recommend("bespoke", ref)).body.recommendation;
    assert.equal(r.status, "incomplete");
    assert.equal(r.recommendedFareGbp, null);
    assert.deepEqual(r.missing.map((m: Json) => m.code).sort(), ["stops", "suitcases", "vehicle"]);
    assert.ok(r.missing.some((m: Json) => m.message.includes("a few bags")));
    const now = new RealDate("2026-12-16T12:00:00Z");
    const codes = (patch: Partial<BookingJobRecord>) => resolveRecommendationInputs(enquiryFromBookingJob({ ...JSON.parse(data.get(bookingJobKey("JOB-AUTH"))!), ...patch }), {}, now).missing.map((m) => m.code);
    assert.deepEqual(codes({}), []);
    assert.deepEqual(codes({ tripTime: "" }), ["time"]);
    assert.deepEqual(codes({ tripDate: "2026-12-01" }), ["past"]);
    assert.deepEqual(codes({ dropoffLabel: "" }), ["dropoff"]);
    assert.deepEqual(codes({ dropoffLabel: CH }), ["same_address"]);
    assert.deepEqual(codes({ returnJourney: true }), ["return_date", "return_time"]);
    assert.deepEqual(codes({ returnJourney: true, returnDate: "2027-01-13", returnTime: "10:00" }), ["return_order"]);
    assert.deepEqual(codes({ passengers: 0 }), ["passengers"]);
    assert.deepEqual(codes({ passengers: 6 }), ["capacity"]);
    assert.deepEqual(codes({ vehicle: "" }), ["vehicle"]);
    assert.deepEqual(codes({ suitcases: undefined as never }), ["suitcases"]);
  });

  await check("a route that can't be measured gives no fare, and no part-total on a multi-journey trip", async () => {
    routesDown = true;
    clock += 60 * 60_000;
    const r = (await recommend("website_request", job("JOB-ROUTE", {}))).body.recommendation;
    assert.equal(r.status, "incomplete");
    assert.equal(r.recommendedFareGbp, null);
    assert.equal(r.missing[0].code, "routing_unavailable");
    routesDown = false;
  });

  await check("a drive from home that can't be measured is never silently left out", async () => {
    homeRoutesDown = true;
    clock += 60 * 60_000;
    const far = (await recommend("website_request", job("JOB-DRIVE", { dropoffLabel: "Croke Park, Jones' Road, Dublin 3", isAirportTrip: false }))).body.recommendation;
    assert.equal(far.recommendedFareGbp, null);
    assert.equal(far.missing[0].code, "drive_charge_unavailable");
    const airport = (await recommend("website_request", job("JOB-DRIVE2", {}))).body.recommendation;
    assert.ok(airport.checks.some((c: Json) => c.code === "no_drive_charge"));
    homeRoutesDown = false;
    clock += 60 * 60_000;
    const ok = (await recommend("website_request", "JOB-DRIVE")).body.recommendation;
    assert.equal(ok.status, "ready");
    assert.ok(ok.journeys[0].lines.some((l: Json) => /^Drive-to-pickup/.test(l.label) && l.value !== "£0"));
  });

  await check("extra stops: priced only when the owner agrees, never approvable as they stand", async () => {
    const ref = "MATNI-BQ-270821-AAAAAA";
    const overrides = { vehicle: "estate", suitcases: 2, priceWithoutStops: true };
    const v = (await recommend("bespoke", ref, overrides)).body;
    const r = v.recommendation;
    assert.equal(r.status, "ready");
    assert.equal(r.incompleteFare, true);
    const confirmedChecks = r.checks.filter((c: Json) => c.confirm).map((c: Json) => c.code);
    assert.ok(confirmedChecks.includes("stops_excluded") && confirmedChecks.includes("typed_address"));
    const base = { source: "bespoke", reference: ref, overrides, expectedVersion: 0, expectedFingerprint: r.fingerprint, expectedRecommendedFareGbp: r.recommendedFareGbp, confirmedChecks };
    const refused = await call("/owner/fare-recommendation/decision", { ...base, action: "approve" });
    assert.equal(refused.body.code, "incomplete_fare");
    const amended = await call("/owner/fare-recommendation/decision", { ...base, action: "amend", sellingFareGbp: 700 });
    assert.equal(amended.status, 200, amended.text);
  });

  await check("a return by a different route is priced as two single journeys with no return discount", async () => {
    const back = { pickupAddress: "Croke Park, Jones' Road, Dublin 3", destinationAddress: "Sample Hotel, Belfast" };
    const ref = request("MATNI-BQ-270821-BBBBBB", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30", returnLeg: back });
    const r = (await recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.equal(r.journeys.length, 2);
    assert.ok(r.journeys.every((j: Json) => !j.lines.some((l: Json) => /Return discount/.test(l.label))));
    assert.equal(r.recommendedFareGbp, r.journeys[0].fareGbp + r.journeys[1].fareGbp);
    const plain = (await recommend("bespoke", request("MATNI-BQ-270821-CCCCCC", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30" }), { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.equal(plain.journeys.length, 1);
    assert.ok(plain.journeys[0].lines.some((l: Json) => /^Return discount 5%/.test(l.label) && l.value.startsWith("−")));
    assert.ok(plain.journeys[0].lines.some((l: Json) => /M1 toll/.test(l.label)), "Dublin tolls are itemised");
  });

  await check("golf: each journey priced and totalled; a simple return keeps the return discount", async () => {
    const leg = (number: number, date: string, time: string, pickup: string, destination: string) => ({ number, kind: "transfer" as const, date, time, pickup, destination });
    const golf = (requestType: "several_days" | "return", journeys: ReturnType<typeof leg>[]) => ({
      category: "golf" as const, event: undefined, serviceType: undefined,
      golf: { requestType, accommodations: [], rounds: [], party: { golfers: 4, otherPassengers: 0, golfBags: 4, suitcases: 4 }, vehiclePreference: "none" as const, phoneRegion: "GB" as const, referral: {}, journeys, isTest: true },
    });
    const SD = "Slieve Donard Hotel, Newcastle", RP = "Royal Portrush Golf Club, Portrush", AG = "Ardglass Golf Club, Ardglass";
    const trip = [leg(1, "2027-05-10", "11:00", DUB, SD), leg(2, "2027-05-11", "08:00", SD, RP), leg(3, "2027-05-11", "16:00", RP, SD), leg(4, "2027-05-12", "08:30", SD, AG), leg(5, "2027-05-12", "15:30", AG, SD), leg(6, "2027-05-13", "10:00", SD, BFS)];
    const ref = request("MATNI-BQ-270510-DDDDDD", "business_class", {}, golf("several_days", trip) as never);
    const r = (await recommend("bespoke", ref, { vehicle: "estate" })).body.recommendation;
    assert.equal(r.status, "ready", JSON.stringify(r.missing));
    assert.equal(r.journeys.length, 6);
    assert.equal(r.recommendedFareGbp, r.journeys.reduce((s: number, j: Json) => s + j.fareGbp, 0));
    assert.ok(r.checks.some((c: Json) => c.code === "golf_bags" && c.confirm));
    for (const [i, j] of trip.entries()) {
      const site = await websitePrice({ pickup: j.pickup, dropoff: j.destination, date: j.date, time: j.time, passengers: 4, suitcases: 4, vehicle: ESTATE_VEHICLE });
      assert.equal(r.journeys[i].fareGbp, site.payable);
    }
    const two = (await recommend("bespoke", ref, { vehicle: "estate", vehicleCount: 2 })).body.recommendation;
    assert.equal(two.recommendedFareGbp, r.recommendedFareGbp * 2);
    bespoke.get(ref)!.golf!.journeys[2]!.time = "";
    const missing = (await recommend("bespoke", ref, { vehicle: "estate" })).body.recommendation;
    assert.equal(missing.recommendedFareGbp, null);
    assert.match(missing.missing[0].message, /^Journey 3: the pickup time is missing/);
    const back = request("MATNI-BQ-270510-EEEEEE", "business_class", {}, golf("return", [leg(1, "2027-05-11", "08:00", SD, RP), leg(2, "2027-05-11", "16:00", RP, SD)]) as never);
    const rr = (await recommend("bespoke", back, { vehicle: "estate" })).body.recommendation;
    assert.equal(rr.journeys.length, 1);
    assert.ok(rr.journeys[0].lines.some((l: Json) => /^Return discount/.test(l.label)));
  });

  await check("short notice: comparison only, the held price can't be changed here", async () => {
    data.set("short-notice:ref:MATNI-SN-TEST", "{}");
    const store = await import("../workers/addresses/src/short-notice-store");
    const record = { reference: "MATNI-SN-TEST", paymentToken: "sn-secret", status: "SHORT_NOTICE_AWAITING_APPROVAL", amount: 50, currency: "GBP", amountLabel: "£50.00", materialFingerprint: "x", createdAt: "2026-12-16T09:00:00Z", updatedAt: "2026-12-16T09:00:00Z", booking: { customerName: "S", customerEmail: "s@example.com", mobileNumber: "1", tripLabel: "T", pickupLabel: BFS, dropoffLabel: CH, returnJourney: false, tripDate: "2026-12-18", tripTime: "18:00", returnDate: "", returnTime: "", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true } };
    await store.saveShortNoticeBooking(kv as never, record as never);
    const before = JSON.stringify([...data]);
    const v = await recommend("short_notice", "MATNI-SN-TEST");
    const r = v.body.recommendation;
    assert.equal(r.decisionAllowed, false);
    assert.equal(r.customerPrice.gbp, 50);
    assert.equal(r.customerPrice.differenceGbp, r.recommendedFareGbp - 50);
    assert.ok(!v.text.includes("sn-secret"));
    const d = await call("/owner/fare-recommendation/decision", { source: "short_notice", reference: "MATNI-SN-TEST", overrides: {}, action: "amend", sellingFareGbp: 99, expectedVersion: 0, expectedFingerprint: r.fingerprint, expectedRecommendedFareGbp: r.recommendedFareGbp });
    assert.equal(d.status, 409);
    assert.equal(JSON.stringify([...data]), before, "nothing stored changed");
  });

  await check("paid and closed enquiries are never repriced", async () => {
    for (const status of ["PAID", "CONFIRMED", "PAYMENT_STARTED", "CANCELLED", "PAYMENT_REVIEW"] as const) {
      const ref = request("MATNI-BQ-270821-FFFFFF", "event", {}, { status });
      const r = (await recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 })).body.recommendation;
      assert.equal(r.status, "not_applicable");
      assert.equal(r.recommendedFareGbp, null);
    }
    assert.equal((await recommend("website_request", job("JOB-PAID", { status: "paid" }))).body.recommendation.status, "not_applicable");
  });

  await check("working out a fare writes nothing, even with the calculator's background log on", async () => {
    const ops = JSON.stringify({ config: { flags: { shadowMode: true } } });
    for (const key of ["smart-ops:config", "smart-ops:state", "owner:smart-ops"]) data.set(key, ops);
    writes.length = 0;
    doActions.length = 0;
    await recommend("website_request", job("JOB-READ", {}));
    await recommend("bespoke", "MATNI-BQ-270821-CCCCCC", { vehicle: "saloon", suitcases: 0 });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(writes, []);
    assert.deepEqual([...new Set(doActions)], ["get"]);
  });

  await check("the owner's decision: approve, amend, keep, restore; saved privately and nowhere else", async () => {
    const id = job("JOB-DECIDE", {});
    const jobBefore = data.get(bookingJobKey(id));
    const r = (await recommend("website_request", id)).body.recommendation;
    const base = { source: "website_request", reference: id, overrides: {}, expectedFingerprint: r.fingerprint, expectedRecommendedFareGbp: r.recommendedFareGbp, confirmedChecks: r.checks.map((c: Json) => c.code) };
    const D = "/owner/fare-recommendation/decision";
    assert.equal((await call(D, { ...base, confirmedChecks: [], expectedVersion: 0, action: "approve" })).body.code, "checks_open");
    writes.length = 0;
    const approved = await call(D, { ...base, expectedVersion: 0, action: "approve" });
    assert.equal(approved.body.decision.current.sellingFareGbp, r.recommendedFareGbp);
    assert.equal((await call(D, { ...base, expectedVersion: 0, action: "amend", sellingFareGbp: 200 })).body.code, "version_conflict");
    const amended = await call(D, { ...base, expectedVersion: 1, action: "amend", sellingFareGbp: 199.5, reason: "Regular" });
    assert.equal(amended.body.decision.current.sellingFareGbp, 199.5);
    assert.equal(amended.body.decision.current.differenceGbp, Math.round((199.5 - r.recommendedFareGbp) * 100) / 100);
    for (const bad of [0, -5, 10_001, "120", null]) assert.equal((await call(D, { ...base, expectedVersion: 2, action: "amend", sellingFareGbp: bad })).status, 400);
    assert.deepEqual([...new Set(writes)], [fareDecisionKey("website_request", id)]);
    assert.equal(data.get(bookingJobKey(id)), jobBefore, "the enquiry itself is untouched");
    const stored = data.get(fareDecisionKey("website_request", id))!;
    assert.ok(!/Sample|example\.com|07700|City Hall/.test(stored), "no customer details in the saved decision");

    // A journey change never overwrites the owner's price.
    job(id, { tripDate: "2026-12-25" });
    const changed = (await recommend("website_request", id)).body;
    assert.equal(changed.decision.state, "journey_changed");
    assert.equal(changed.decision.current.sellingFareGbp, 199.5);
    assert.equal((await call(D, { ...base, expectedVersion: 2, action: "approve" })).body.code, "fare_changed");
    job(id, {});
    saveSettings(settings((s) => { s.version = 12; s.dublinAirportFareAdjustment.rate = 0; }));
    const moved = (await recommend("website_request", id)).body;
    assert.equal(moved.decision.state, "fare_changed");
    assert.equal(moved.decision.current.sellingFareGbp, 199.5);
    saveSettings(settings());
    const cleared = await call(D, { ...base, expectedVersion: 2, action: "clear" });
    assert.equal(cleared.body.decision.current, null);
    const record = JSON.parse(data.get(fareDecisionKey("website_request", id))!) as FareDecisionRecord;
    assert.deepEqual(record.history.map((h) => h.action), ["approve", "amend", "clear"]);
    assert.equal(applyFareDecision(record, { action: "approve", expectedVersion: 3, recommendedFareGbp: 1, pricingVersion: 1, fingerprint: "x", overrides: {}, journeys: [], incompleteFare: false }, new RealDate()).ok, true);
  });

  await check("customers never receive any of it", async () => {
    const words = /recommend|sellingFare|fare-decision|pricingVersion|premiumWording/i;
    const ref = "MATNI-BQ-270821-CCCCCC";
    const r = bespoke.get(ref)!;
    const quoted = { ...r, status: "QUOTED", quote: { version: 1, amountGbp: 600, issuedAt: "x", expiresAt: "2027-01-01T00:00:00Z", tokenHash: "h" } } as BespokeQuoteRecord;
    assert.ok(!words.test(JSON.stringify(toBespokeQuotePublicView(quoted, new RealDate()))));
    const byToken = await call("/a2a-quotes/by-token?token=secret-token", undefined, {});
    assert.ok(!words.test(byToken.text), byToken.text.slice(0, 200));
    // Nothing that builds a customer page, email, message, checkout or public view refers to it.
    const { execFileSync } = await import("node:child_process");
    const files = execFileSync("git", ["grep", "--untracked", "-lE", "fare-recommendation|premium-explanation|FareRecommendation", "--", "src", "shared", "workers/addresses/src"], { encoding: "utf8" }).trim().split("\n").sort();
    assert.deepEqual(files.filter((f) => !/^src\/components\/Owner\w+\.tsx$/.test(f)), ["shared/fare-recommendation.ts", "src/lib/fare-recommendation-api.ts", "workers/addresses/src/index.ts", "workers/addresses/src/owner-fare-recommendation.ts"]);
  });

  await check("no second pricing engine: no fare, rate or fee is written in the new files", () => {
    for (const file of ["shared/fare-recommendation.ts", "workers/addresses/src/owner-fare-recommendation.ts", "src/lib/premium-explanation.ts", "src/lib/fare-recommendation-api.ts"]) {
      const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      assert.ok(!/(surchargeRate|upliftGbp|multiplier|ratePerMile|minimumFareGbp|returnDiscount)\s*[:=]\s*[\d.]+/.test(code), file);
      assert.ok(!/calculateAuthoritativeWebsiteQuote|calculateQuote\(|calculatePointToPointQuote/.test(code), file);
    }
    assert.match(readFileSync("workers/addresses/src/owner-fare-recommendation.ts", "utf8"), /priceWithMainQuoteTool/);
  });

  // ---------------------------------------------------------------- premium periods and event venues
  const events = [belfastEventFixture("Sample Concert", "dublin", ["Croke Park", "Croke Park Stadium"], "2027-08-21"), belfastEventFixture("Christmas Market", "belfast", ["Belfast City Hall"], "2026-12-22")];
  const priced = { ...settings(), eventVenuePickups: events };
  const CP = "Croke Park, Jones' Road, Dublin 3";
  const one = (date: string, time: string, pickup = CH, dropoff = "The Mall, Armagh") => explainLegPremium({ date, time, pickup, dropoff }, priced);

  await check("premium reasons follow the rule that set the price; the normal 14% is never a premium", () => {
    for (const [date, time] of [["2027-01-14", "10:00"], ["2027-01-16", "23:30"], ["2027-03-29", "12:00"], ["2026-12-23", "23:59"], ["2026-12-28", "00:00"], ["2027-01-02", "00:00"]]) {
      const p = one(date!, time!);
      assert.equal(p.premium, null, `${date} ${time}`);
      assert.equal(p.rate, 0.14);
    }
    for (const [date, kind] of [["2026-12-24", "christmas_eve"], ["2026-12-25", "christmas_day"], ["2026-12-26", "boxing_day"], ["2026-12-27", "christmas_period"], ["2026-12-31", "new_years_eve"], ["2027-01-01", "new_years_day"]]) {
      const p = one(date!, "00:15");
      assert.equal(p.premium?.kind, kind);
      assert.equal(p.rate, tripSurchargeRate(date!, "00:15", priced));
      assert.equal(p.normalRate, 0.14);
    }
    assert.equal(one("2027-08-21", "23:30", CP, CH).premium?.kind, "event");
    assert.equal(one("2027-08-21", "14:00", CH, CP).premium, null, "no event rate on the way there");
    const lower = { ...priced, christmas: { ...priced.christmas!, surchargeRate: 0.1 } };
    assert.equal(explainLegPremium({ date: "2026-12-25", time: "10:00", pickup: CH, dropoff: BFS }, lower).premium, null, "a Christmas rate that lost is not explained");
  });

  await check("wording: none for normal pricing, return-only wording, no percentages", () => {
    const eve = one("2026-12-31", "20:00").premium, box = one("2026-12-26", "18:00").premium;
    assert.equal(suggestPremiumWording([{ leg: "single", premium: null }]), null);
    assert.equal(suggestPremiumWording([{ leg: "outbound", premium: null }, { leg: "return", premium: box }]), RETURN_ONLY_FESTIVE_WORDING);
    assert.match(suggestPremiumWording([{ leg: "single", premium: eve }])!, /New Year’s Eve/);
    for (const kind of ["christmas_eve", "christmas_day", "boxing_day", "christmas_period", "new_years_eve", "new_years_day", "event"] as const) assert.ok(!/%|guarantee/i.test(suggestPremiumWording([{ leg: "single", premium: { kind, ruleName: "x" } }])!));
    assert.equal(suggestPremiumWording([{ leg: "single", premium: { kind: "special_date", ruleName: "x" } }]), null, "an unnamed special date gets no invented reason");
  });

  await check("finding 1, after midnight: the event rate stops at 23:59 and the card says so", () => {
    assert.equal(one("2027-08-21", "23:59", CP, CH).rate, 0.25);
    assert.equal(one("2027-08-22", "00:30", CP, CH).rate, 0.14);
    assert.equal(lateEventCollection({ date: "2027-08-22", time: "00:30", pickup: CP, dropoff: CH }, events)?.name, "Sample Concert");
    assert.equal(lateEventCollection({ date: "2027-08-22", time: "09:00", pickup: CP, dropoff: CH }, events), null);
    assert.equal(lateEventCollection({ date: "2027-08-22", time: "00:30", pickup: CH, dropoff: CP }, events), null);
    // What an owner special date rule would do (tested on made-up settings only).
    const rule = { name: "Late collections", enabled: true, start: "2027-08-21T00:00", end: "2027-08-22T03:00", annual: false, direction: "from" as const, venue: "Croke Park", rate: 0.25 };
    const fixed = { ...priced, specialDateFares: [...priced.specialDateFares!, rule] };
    assert.equal(tripSurchargeRate("2027-08-22", "00:30", fixed, { pickup: CP, dropoff: CH }), 0.25);
    assert.equal(tripSurchargeRate("2027-08-22", "03:01", fixed, { pickup: CP, dropoff: CH }), 0.14);
  });

  await check("finding 2, ordinary journeys from a listed venue: flagged, and a 0% rule would remove the rate", () => {
    const p = one("2026-12-22", "09:00", CH, DUB);
    assert.equal(p.rate, 0.25);
    assert.equal(p.eventName, "Christmas Market");
    const rule = { name: "City Hall normal price", enabled: true, start: "2026-12-22T00:00", end: "2026-12-22T23:59", annual: false, direction: "from" as const, venue: "Belfast City Hall", rate: 0 };
    assert.equal(tripSurchargeRate("2026-12-22", "09:00", { ...priced, specialDateFares: [...priced.specialDateFares!, rule] }, { pickup: CH, dropoff: DUB }), 0.14);
  });

  await check("both findings show on the owner's card through the real Worker", async () => {
    const publish = (title: string, venueId: string, date: string) => {
      const made = createBelfastEvent({ title, category: "concert", venueId, date, summary: "Sample listing.", ownWordsConfirmed: true });
      assert.ok(made.ok, JSON.stringify(made));
      const live = applyBelfastEventAction(made.record, { type: "publish" });
      assert.ok(live.ok);
      data.set(`bevt:${live.record.id}`, JSON.stringify(live.record));
    };
    publish("Sample Concert", "croke-park", "2027-08-21");
    publish("Christmas Market", "belfast-city-hall", "2026-12-22");
    clock += 11 * 60_000;
    const late = (await recommend("bespoke", "MATNI-BQ-270821-CCCCCC", { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.ok(late.checks.some((c: Json) => c.code === "late_event" && /stopped at 23:59/.test(c.message)), JSON.stringify(late.checks));
    assert.equal(late.premiumWording, null);
    const early = (await recommend("bespoke", request("MATNI-BQ-270821-GGGGGG", "event", { returnJourney: true, returnDate: "2027-08-21", returnTime: "23:30" }), { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.ok(early.recommendedFareGbp > late.recommendedFareGbp);
    assert.match(early.premiumWording, /major events/);
    const surcharges = (r: Json) => r.journeys[0].lines.map((l: Json) => l.label).filter((l: string) => l.startsWith("Surcharge"));
    assert.deepEqual(surcharges(late), ["Surcharge 14%, your normal rate (outbound)", "Surcharge 14%, your normal rate (return)"]);
    assert.deepEqual(surcharges(early), ["Surcharge 14%, your normal rate (outbound)", "Surcharge 25%, Sample Concert (return)"]);
    assert.ok(!early.checks.some((c: Json) => ["late_event", "venue_rate"].includes(c.code)), "the customer's own event is not questioned");
    const ordinary = (await recommend("website_request", job("JOB-CITYHALL", { tripDate: "2026-12-22" }))).body.recommendation;
    assert.ok(ordinary.checks.some((c: Json) => c.code === "venue_rate" && c.confirm && /Christmas Market/.test(c.message)));
    assert.equal(ordinary.premiumWording, null, "no event explanation is suggested for an ordinary journey");
    const site = await websitePrice({ pickup: CH, dropoff: DUB, date: "2026-12-22", time: "10:00", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE });
    assert.equal(ordinary.recommendedFareGbp, site.payable, "flagged, not repriced");
  });

  await check("warnings are readable on the light phone design, in every panel", () => {
    const card = readFileSync("src/components/OwnerFareRecommendation.tsx", "utf8");
    assert.match(card, /const warn =\s+"text-amber-100 [^"]*data-mobile-light[^"]*#7a4b00/);
    assert.equal((card.match(/text-amber-/g) ?? []).length, 1, "every warning uses the shared colour");
  });

  await check("the fingerprint and overrides are strict", () => {
    const e = enquiryFromBespoke(bespoke.get("MATNI-BQ-270821-CCCCCC")!);
    const f = recommendationFingerprint(e, {});
    assert.equal(recommendationFingerprint(structuredClone(e), {}), f);
    assert.notEqual(recommendationFingerprint(e, { suitcases: 1 }), f);
    assert.notEqual(recommendationFingerprint({ ...e, journeys: [{ ...e.journeys[0]!, time: "15:00" }] }, {}), f);
    for (const bad of [{ vehicle: "coach" }, { suitcases: -1 }, { vehicleCount: 1.5 }, { passengers: 99 }, { airportAccess: "vip" }, []]) assert.equal(parseRecommendationOverrides(bad).ok, false);
    assert.deepEqual(parseRecommendationOverrides({ vehicle: "estate", suitcases: 0, extra: "x" }), { ok: true, value: { vehicle: "estate", suitcases: 0 } });
  });

  assert.deepEqual(externalWrites, [], "no email, payment, WhatsApp, calendar or other outside call was attempted");
  globalThis.fetch = realFetch;
  console.log(`\n${passed} checks passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
