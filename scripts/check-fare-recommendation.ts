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
import { createBespokeQuoteRecord, toBespokeQuotePublicView, validateBespokeQuoteRequest } from "../shared/bespoke-quote";
import { bookingJobKey, type BookingJobRecord } from "../shared/booking-job";
import { applyFareDecision, enquiryFromBespoke, enquiryFromBookingJob, enquiryIdentity, fareDecisionKey, parseRecommendationOverrides, resolveRecommendationInputs } from "../shared/fare-recommendation";
import { toPublicOwnerPricingConfig, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import { calculateUniversalJourneyFareGbp } from "../shared/universal-distance-pricing";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { explainLegPremium, lateEventCollection, RETURN_ONLY_FESTIVE_WORDING, suggestPremiumWording } from "../src/lib/premium-explanation";
import { tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { belfastEventFixture } from "./fare-recommendation-fixtures";
import { applyBelfastEventAction, createBelfastEvent } from "../shared/belfast-events";
import { fareCheckTrips } from "../src/components/OwnerFareCheck";
import { getSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { handleCreateA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-handlers";
import { createBookingJobFromSubmission } from "../workers/addresses/src/booking-job-handlers";
import {
  type Json, BFS, BHD, CH, ClockDate, DUB, OWNER, POINTS, RealDate, bespoke, call, calls, data, decisions, doActions, env, externalWrites, job, kv, realFetch, recommend, request, saveSettings, saveSettingsNow, settings, storedDecision, world, writes, world,
} from "./fare-recommendation-world";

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

  await check("off unless switched on: every route answers 404 at \"0\" and \"check\"", async () => {
    env.OWNER_FARE_RECOMMENDATIONS = "0";
    for (const [p, b] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", {}], ["/api/owner/fare-recommendation/decision", {}]] as const) assert.equal((await call(p, b)).status, 404);
    // "check" (owner-approved 18 Dec 2026) still keeps every enquiry route closed.
    env.OWNER_FARE_RECOMMENDATIONS = "check";
    for (const [p, b] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", {}], ["/api/owner/fare-recommendation/decision", {}]] as const) assert.equal((await call(p, b)).status, 404);
    env.OWNER_FARE_RECOMMENDATIONS = "1";
    // Switched on by the owner on 18 Dec 2026; any of the three positions is a valid setting.
    assert.match(readFileSync("workers/addresses/wrangler.toml", "utf8"), /^OWNER_FARE_RECOMMENDATIONS = "(0|check|1)"$/m);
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
    assert.ok(free.checks.some((c: Json) => c.code === "airport_access" && c.confirm && /collection at Belfast International/.test(c.message)));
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
    world.routesDown = true;
    world.clock += 60 * 60_000;
    const r = (await recommend("website_request", job("JOB-ROUTE", {}))).body.recommendation;
    assert.equal(r.status, "incomplete");
    assert.equal(r.recommendedFareGbp, null);
    assert.equal(r.missing[0].code, "routing_unavailable");
    world.routesDown = false;
  });

  await check("a drive from home that can't be measured is never silently left out", async () => {
    world.homeRoutesDown = true;
    world.clock += 60 * 60_000;
    const far = (await recommend("website_request", job("JOB-DRIVE", { dropoffLabel: "Croke Park, Jones' Road, Dublin 3", isAirportTrip: false }))).body.recommendation;
    assert.equal(far.recommendedFareGbp, null);
    assert.equal(far.missing[0].code, "drive_charge_unavailable");
    world.homeRoutesDown = false;
    world.clock += 60 * 60_000;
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
    const base = { source: "bespoke", reference: ref, overrides, expectedVersion: 0, expectedRevision: r.revision, confirmedChecks };
    const refused = await call("/owner/fare-recommendation/decision", { ...base, action: "approve" });
    assert.equal(refused.body.code, "incomplete_fare");
    const amended = await call("/owner/fare-recommendation/decision", { ...base, action: "amend", sellingFareGbp: 700 });
    assert.equal(amended.status, 200, amended.text);
  });

  await check("an event booked both ways with different addresses: two fares, then the return discount off both together", async () => {
    const back = { pickupAddress: "Croke Park, Jones' Road, Dublin 3", destinationAddress: "Sample Hotel, Belfast" };
    const ref = request("MATNI-BQ-270821-BBBBBB", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30", returnLeg: back });
    const money = (v: string) => Number(v.replace(/[^\d.]/g, ""));
    for (const vehicle of ["saloon", "estate"]) {
      const r = (await recommend("bespoke", ref, { vehicle, suitcases: 0 })).body.recommendation;
      assert.equal(r.journeys.length, 2);
      assert.ok(r.journeys.every((j: Json) => !j.lines.some((l: Json) => /Return discount/.test(l.label))), "each journey is shown at its own full fare");
      const apart = r.journeys[0].fareGbp + r.journeys[1].fareGbp;
      const tolls = r.journeys.flatMap((j: Json) => j.lines).filter((l: Json) => /toll|M50|tunnel/i.test(l.label)).reduce((s: number, l: Json) => s + money(l.value), 0);
      assert.ok(tolls > 0, "Dublin tolls on this trip");
      const exact = r.journeys[0].calculatorFareGbp + r.journeys[1].calculatorFareGbp;
      assert.equal(r.recommendedFareGbp, Math.round(exact - (exact - tolls) * 0.05), `${exact} less 5% of everything but £${tolls} tolls`);
      assert.notEqual(Math.round(exact * 0.95), r.recommendedFareGbp, "the tolls are not discounted");
      assert.deepEqual(r.returnDiscount, { percent: 5, savingGbp: Math.round((apart - r.recommendedFareGbp) * 100) / 100 });
      const two = (await recommend("bespoke", ref, { vehicle, suitcases: 0, vehicleCount: 2 })).body.recommendation;
      assert.equal(two.recommendedFareGbp, r.recommendedFareGbp * 2, "two vehicles, twice the fare");
    }
    // The way back to the same address, entered as its own journey: the calculator's own return price.
    const oneWay = (await recommend("bespoke", request("MATNI-BQ-270821-DDDDDD", "event", { returnJourney: false }), { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.equal(oneWay.returnDiscount, undefined, "one way: no discount");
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
    const d = await call("/owner/fare-recommendation/decision", { source: "short_notice", reference: "MATNI-SN-TEST", overrides: {}, action: "amend", sellingFareGbp: 99, expectedVersion: 0, expectedRevision: r.revision });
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
    assert.deepEqual([...new Set(doActions)].sort(), ["fare-decision-get", "get"]);
  });

  await check("the owner's decision: approve, amend, keep, restore; saved privately and nowhere else", async () => {
    const id = job("JOB-DECIDE", {});
    const jobBefore = data.get(bookingJobKey(id));
    const r = (await recommend("website_request", id)).body.recommendation;
    const base = { source: "website_request", reference: id, overrides: {}, expectedRevision: r.revision, confirmedChecks: r.checks.map((c: Json) => c.code) };
    const D = "/owner/fare-recommendation/decision";
    assert.equal((await call(D, { ...base, confirmedChecks: [], expectedVersion: 0, action: "approve" })).body.code, "checks_open");
    writes.length = 0;
    const approved = await call(D, { ...base, expectedVersion: 0, action: "approve" });
    assert.equal(approved.body.decision.current.sellingFareGbp, r.recommendedFareGbp);
    assert.equal(approved.body.decision.state, "current");
    assert.equal((await call(D, { ...base, expectedVersion: 0, action: "amend", sellingFareGbp: 200 })).body.code, "version_conflict");
    const amended = await call(D, { ...base, expectedVersion: 1, action: "amend", sellingFareGbp: 199.5, reason: "Regular" });
    assert.equal(amended.body.decision.current.sellingFareGbp, 199.5);
    assert.equal(amended.body.decision.current.differenceGbp, Math.round((199.5 - r.recommendedFareGbp) * 100) / 100);
    for (const bad of [0, -5, 10_001, "120", null]) assert.equal((await call(D, { ...base, expectedVersion: 2, action: "amend", sellingFareGbp: bad })).status, 400);
    assert.deepEqual(writes, [], "nothing is written to the shared store");
    assert.equal(data.get(bookingJobKey(id)), jobBefore, "the enquiry itself is untouched");
    const stored = JSON.stringify(storedDecision("website_request", id));
    assert.ok(!/Sample|example\.com|07700|City Hall/.test(stored), "no customer details in the saved decision");

    // A journey change never overwrites the owner's price.
    job(id, { tripDate: "2026-12-25" });
    const changed = (await recommend("website_request", id)).body;
    assert.equal(changed.decision.state, "details_changed");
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
    const record = storedDecision("website_request", id)!;
    assert.deepEqual(record.history.map((h) => h.action), ["approve", "amend", "clear"]);
    assert.equal(applyFareDecision(record, { action: "approve", expectedVersion: 3, recommendedFareGbp: 1, pricingVersion: 1, enquiryDigest: "x", resultDigest: "x", revision: "x", settingsDigest: "x", overrides: {}, journeys: [], incompleteFare: false }, new RealDate()).ok, true);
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
    // Since 18 Dec 2026 the quotation form can use the fare and wording, but only through the owner's own price and
    // message fields: bespoke-quote-handlers asks for the fare again only to refuse a stale quotation, and the
    // form's helper only decides what he must look at. No email builder or customer view is on this list.
    assert.deepEqual(files.filter((f) => !/^src\/components\/Owner\w+\.tsx$/.test(f)), [
      "shared/fare-recommendation.ts", "src/lib/fare-recommendation-api.ts", "src/lib/quotation-from-recommendation.ts", "workers/addresses/src/bespoke-quote-coordinator.ts",
      "workers/addresses/src/bespoke-quote-handlers.ts", "workers/addresses/src/index.ts", "workers/addresses/src/owner-fare-recommendation.ts",
    ]);
    const handlers = readFileSync("workers/addresses/src/bespoke-quote-handlers.ts", "utf8");
    assert.deepEqual(handlers.match(/owner-fare-recommendation/g), ["owner-fare-recommendation"], "one use: the check before sending");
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
    for (const [date, kind] of [["2026-12-24", "christmas_eve"], ["2026-12-25", "christmas_day"], ["2026-12-26", "boxing_day"], ["2026-12-27", "christmas_period"], ["2026-12-31", "new_years_eve"], ["2027-01-01", "new_years_night"]]) {
      const p = one(date!, "00:15");
      assert.equal(p.premium?.kind, kind);
      assert.equal(p.rate, tripSurchargeRate(date!, "00:15", priced));
      assert.equal(p.normalRate, 0.14);
    }
    // 18 Dec 2026: the small hours of 1 January are New Year's Eve night; later that day is New Year's Day.
    assert.equal(one("2027-01-01", "12:00").premium?.kind, "new_years_day");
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
    for (const kind of ["christmas_eve", "christmas_day", "boxing_day", "christmas_period", "new_years_eve", "new_years_night", "new_years_day", "st_patricks_day", "event"] as const) assert.ok(!/%|guarantee/i.test(suggestPremiumWording([{ leg: "single", premium: { kind, ruleName: "x" } }])!));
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
    world.clock += 11 * 60_000;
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

  await check("the enquiry identity and choices are strict", () => {
    const e = enquiryFromBespoke(bespoke.get("MATNI-BQ-270821-CCCCCC")!);
    const f = enquiryIdentity(e);
    assert.equal(enquiryIdentity(Object.fromEntries(Object.entries(structuredClone(e)).reverse()) as typeof e), f, "field order doesn't matter");
    assert.equal(enquiryIdentity({ ...e, notes: ["reworded"] }), f, "our own wording doesn't matter");
    for (const change of [
      { journeys: [{ ...e.journeys[0]!, time: "15:00" }] }, { passengers: 9 }, { luggageText: "golf clubs" }, { golfBags: 2 }, { suitcasesAreMinimum: true },
      { event: { title: "Another", venue: "Croke Park", date: "2027-08-21" } }, { groupVehicleRequested: true }, { requests: ["wheelchair"] }, { stops: ["Newry"] },
      { access: { visits: { "outbound:BFS:pick-up": "express" as const }, outbound: null, back: null } },
    ]) assert.notEqual(enquiryIdentity({ ...e, ...change }), f, JSON.stringify(change));
    for (const bad of [{ vehicle: "coach" }, { suitcases: -1 }, { vehicleCount: 1.5 }, { passengers: 99 }, { airportAccess: "vip" }, []]) assert.equal(parseRecommendationOverrides(bad).ok, false);
    assert.deepEqual(parseRecommendationOverrides({ vehicle: "estate", suitcases: 0, extra: "x" }), { ok: true, value: { vehicle: "estate", suitcases: 0 } });
  });


  // ================================================================ ChatGPT review of 17 Dec 2026, point by point
  const D = "/owner/fare-recommendation/decision";
  const ticks = (r: Json) => r.checks.filter((c: Json) => c.confirm).map((c: Json) => c.code);
  const asShown = (source: string, reference: string, v: Json) => ({
    source, reference, overrides: v.overrides, enquiryDigest: v.recommendation.enquiryDigest, expectedRevision: v.recommendation.revision, expectedVersion: v.decision.version, confirmedChecks: ticks(v.recommendation),
  });
  const codes = (r: Json) => r.checks.map((c: Json) => c.code);

  await check("P1-1: a settings change straight after a warm website quote is used at once, everywhere", async () => {
    saveSettings(settings());
    const trip = { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: EXECUTIVE_VEHICLE };
    const id = job("JOB-WARM", { vehicle: "Business Class" });
    const old = await websitePrice(trip, true); // fills the calculator's 10-second copy
    saveSettingsNow(settings((s) => { s.version = 20; s.executive.multiplier = 2; s.returnDiscount = { rate: 0.1 }; }));
    assert.equal((await websitePrice(trip, true)).calculator, old.calculator, "the website's own 10-second copy is untouched");
    const r = (await recommend("website_request", id)).body.recommendation;
    assert.equal(r.pricingVersion, 20);
    assertLinesAddUp(r.journeys[0]);
    assert.ok(!r.journeys[0].lines.some((l: Json) => /Other configured rule/.test(l.label)), "fare and explanation use the same settings");
    world.clock += 11 * 60_000;
    const fresh = await websitePrice(trip, true);
    assert.notEqual(fresh.calculator, old.calculator);
    assert.equal(r.journeys[0].calculatorFareGbp, fresh.calculator, "what the website charges once its copy is refreshed");
    saveSettings(settings());
  });

  await check("P1-1: any change while several journeys are being priced gives no fare, even with no version change", async () => {
    const back = { pickupAddress: "Croke Park, Jones' Road, Dublin 3", destinationAddress: "Sample Hotel, Belfast" };
    const ref = request("MATNI-BQ-270821-HHHHHH", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30", returnLeg: back });
    const price = () => recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 }).then((v) => v.body.recommendation);
    world.clock += 60 * 60_000; // no stored routes, so both journeys ask for one
    world.onNextRoute = () => saveSettingsNow(settings((s) => { s.version = 21; s.estate.upliftGbp = 11; }));
    const moved = await price();
    assert.equal(moved.recommendedFareGbp, null);
    assert.equal(moved.missing[0].code, "settings_changed");
    saveSettings(settings());
    world.clock += 60 * 60_000;
    const key = [...data.keys()].find((k) => k.startsWith("bevt:") && data.get(k)!.includes("Sample Concert"))!;
    const listed = data.get(key)!;
    world.onNextRoute = () => void data.delete(key); // an event is taken down: no settings version changes
    assert.equal((await price()).missing[0].code, "settings_changed");
    data.set(key, listed);
    world.clock += 60 * 60_000;
    assert.equal((await price()).status, "ready");
  });

  await check("P1-1: if the owner's settings can't be read, the built-in prices are never recommended", async () => {
    const id = job("JOB-NOSETTINGS", {});
    data.delete("owner:pricing-settings");
    const r = (await recommend("website_request", id)).body.recommendation;
    assert.equal(r.recommendedFareGbp, null);
    assert.equal(r.missing[0].code, "settings_unreadable");
    saveSettings(settings());
    const list = kv.list;
    kv.list = async () => { throw new Error("store is down"); }; // the website would carry on with no event rates
    assert.equal((await recommend("website_request", id)).body.recommendation.missing[0].code, "settings_unreadable");
    kv.list = list;
    assert.equal((await recommend("website_request", id)).body.recommendation.status, "ready");
  });

  await check("P1-2: the resolver's own answer decides: failed, free, exempt and charged are told apart", async () => {
    const HOME = "Sample Street, Glengormley, Newtownabbey";
    POINTS.unshift([/glengormley/i, 54.667, -5.95], [/ballysillan/i, 54.645, -5.957]);
    const one = async (pickupLabel: string, dropoffLabel: string, patch: Partial<BookingJobRecord> = {}) => {
      world.clock += 60 * 60_000;
      return (await recommend("website_request", job("JOB-DR", { pickupLabel, dropoffLabel, ...patch }))).body;
    };
    const AR = "The Mall, Armagh", SD = "Slieve Donard Hotel, Newcastle", NB = "Hotel Sample, Newcastle harbour";
    POINTS.unshift([/newcastle harbour/i, 54.245, -5.86]);
    world.homeRoutesDown = true;
    for (const [from, to, why] of [[SD, NB, "three miles long but far from home"], [AR, CH, "long"], [CH, DUB, "to an airport"], [BFS, AR, "from an airport"], [HOME, "Ballysillan Road, Belfast", "close to home: still not known"]]) {
      const v = await one(from!, to!);
      assert.equal(v.recommendation.recommendedFareGbp, null, why);
      assert.equal(v.recommendation.missing[0].code, "drive_charge_unavailable", `${why}: ${JSON.stringify(v.recommendation.missing)}`);
      assert.ok(!/5[45]\.\d|Glen Manor|\d+(\.\d+)? mi/.test(JSON.stringify(v.recommendation.missing)), "no base, address or miles");
    }
    // The website still sells the same journey without the charge, exactly as before.
    assert.ok((await websitePrice({ pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE })).payable > 0);
    // Never charged: airport to airport. Switched off: nothing to measure. Fixed postcode fare: already included.
    assert.equal((await one(BFS, BHD)).recommendation.status, "ready");
    const off = settings((s) => { s.profitability = { ...s.profitability, positioningChargeEnabled: false, positioningA2aEnabled: false } as never; });
    saveSettings(off);
    assert.equal((await one(CH, DUB)).recommendation.status, "ready");
    const PC = "Sample Hotel, Hotel Street, Belfast BT1 5GB";
    const postcode = (both: boolean) => settings((s) => {
      s.postcodePricingEnabled = true;
      const rule = (direction: "to-airport" | "from-airport") => ({ district: "BT1", airportCode: "BFS" as const, direction, saloonFareGbp: 44, enabled: true, approvalStatus: "approved" as const });
      s.postcodeRules = [rule("to-airport"), ...(both ? [rule("from-airport")] : [])] as never;
    });
    saveSettings(postcode(true));
    const fixed = await one(PC, BFS);
    assert.equal(fixed.recommendation.status, "ready", JSON.stringify(fixed.recommendation.missing));
    assert.equal(fixed.recommendation.recommendedFareGbp, (await websitePrice({ pickup: PC, dropoff: BFS, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE })).payable);
    saveSettings(postcode(false));
    const halfFixed = await one(PC, BFS, { returnJourney: true, returnDate: "2027-01-18", returnTime: "18:00" });
    assert.equal(halfFixed.recommendation.missing[0]?.code, "drive_charge_unavailable", "only one leg is fixed, so the other still needs it");
    world.homeRoutesDown = false;
    saveSettings(settings());
    const near = (await one(HOME, "Ballysillan Road, Belfast")).recommendation;
    assert.equal(near.status, "ready");
    assert.ok(near.journeys[0].lines.some((l: Json) => /^Drive-to-pickup/.test(l.label) && l.value === "£0"), "a measured zero is a real zero");
    assert.ok((await one(AR, CH)).recommendation.journeys[0].lines.some((l: Json) => /^Drive-to-pickup/.test(l.label) && l.value !== "£0"));
    // The status never reaches a response, with or without the owner key.
    for (const headers of [{}, { "X-Owner-Key": OWNER }]) {
      const raw = await call("/quote/calculate", { pickupAddress: CH, dropoffAddress: DUB, returnJourney: false, journeyMode: "one-way", outboundDate: "2027-01-14", outboundTime: "10:00", passengers: 2, suitcases: 2, vehicleType: SALOON_VEHICLE, quoteProtocol: "optional-terminal-access-v4", internals: { pricing: { version: 1 } }, pricing: { version: 1 } }, headers as Record<string, string>);
      assert.ok(!/onDriveToPickup|corridorFareUsed|routing_failed|missing_point/.test(raw.text));
    }
  });

  await check("P1-3: saving is tied to details, choices, settings, charges and warnings, not just the total", async () => {
    const id = job("JOB-REV", { vehicle: "Saloon" });
    const v = (await recommend("website_request", id)).body;
    // A setting that doesn't move this fare: same total, but the owner hasn't seen this version of it.
    saveSettingsNow(settings((s) => { s.version = 30; s.estate.upliftGbp = 12; }));
    const other = await call(D, { ...asShown("website_request", id, v), action: "approve" });
    assert.equal(other.status, 409);
    assert.equal(other.body.code, "fare_changed");
    assert.equal(other.body.recommendation.recommendedFareGbp, v.recommendation.recommendedFareGbp);
    saveSettings(settings());
    // Same total, different warning: golf bags go from 4 to 9.
    const golf = JSON.parse(JSON.stringify(bespoke.get("MATNI-BQ-270510-EEEEEE"))) as BespokeQuoteRecord;
    bespoke.set(golf.reference, golf);
    const g = (await recommend("bespoke", golf.reference, { vehicle: "estate" })).body;
    const saved = await call(D, { ...asShown("bespoke", golf.reference, g), action: "approve" });
    assert.equal(saved.status, 200, saved.text);
    golf.golf!.party.golfBags = 9;
    const now = (await recommend("bespoke", golf.reference)).body;
    assert.equal(now.decision.state, "details_changed");
    assert.equal((await call(D, { ...asShown("bespoke", golf.reference, saved.body), action: "approve" })).status, 409);
    for (const missing of [undefined, null, "", "abc"]) assert.equal((await call(D, { ...asShown("website_request", id, v), expectedRevision: missing, action: "approve" })).body.code, "fare_changed");
  });

  await check("P1-3: a saved price asks for review when its details, fare or basis move, and when there is no fare", async () => {
    const id = job("JOB-STATE", { pickupLabel: CH, dropoffLabel: "The Mall, Armagh", isAirportTrip: false, tripDate: "2026-12-22" });
    const open = async () => (await recommend("website_request", id)).body;
    const v = await open();
    assert.equal((await call(D, { ...asShown("website_request", id, v), action: "approve" })).body.decision.state, "current");
    assert.equal((await open()).decision.state, "current");
    // Another listed event at the same venue and rate: same total, different reason behind it.
    const key = [...data.keys()].find((k) => k.startsWith("bevt:") && data.get(k)!.includes("Christmas Market"))!;
    const listed = data.get(key)!;
    data.set(key, listed.replaceAll("Christmas Market", "Winter Fair"));
    const basis = await open();
    assert.equal(basis.recommendation.recommendedFareGbp, v.recommendation.recommendedFareGbp);
    assert.equal(basis.decision.state, "basis_changed");
    data.set(key, listed);
    world.homeRoutesDown = true;
    world.clock += 60 * 60_000;
    const none = await open();
    assert.equal(none.recommendation.recommendedFareGbp, null);
    assert.equal(none.decision.state, "no_fare", "never shown as current with no valid fare");
    assert.equal(none.decision.current.sellingFareGbp, v.recommendation.recommendedFareGbp, "and never thrown away");
    const cleared = await call(D, { source: "website_request", reference: id, action: "clear", expectedVersion: none.decision.version });
    assert.equal(cleared.status, 200, "a stale price can be removed even with no fare");
    assert.equal(cleared.body.decision.current, null);
    world.homeRoutesDown = false;
    world.clock += 60 * 60_000;
  });

  await check("P1-3: earlier choices never hide new passenger or luggage details", async () => {
    const id = job("JOB-MASK", { passengers: 2, suitcases: 2 });
    const v = (await recommend("website_request", id, { passengers: 3, suitcases: 1 })).body;
    assert.ok(codes(v.recommendation).includes("party_changed"));
    assert.equal((await call(D, { ...asShown("website_request", id, v), action: "approve" })).status, 200);
    assert.deepEqual((await recommend("website_request", id)).body.overrides, { passengers: 3, suitcases: 1 }, "reused while nothing changed");
    job(id, { passengers: 4, suitcases: 4 });
    const reopened = (await recommend("website_request", id)).body;
    assert.deepEqual(reopened.overrides, {});
    assert.equal(reopened.choicesDropped, true);
    assert.equal(reopened.recommendation.party.passengersPerVehicle, 4);
    assert.equal(reopened.decision.state, "details_changed");
    // The same from a card that was already open, for both "work it out again" and saving.
    const again = (await call("/owner/fare-recommendation", { source: "website_request", reference: id, overrides: { passengers: 3 }, enquiryDigest: v.recommendation.enquiryDigest })).body;
    assert.equal(again.choicesDropped, true);
    assert.equal(again.recommendation.party.passengersPerVehicle, 4);
    const late = await call(D, { ...asShown("website_request", id, v), action: "approve" });
    assert.equal(late.status, 409);
    assert.equal(late.body.choicesDropped, true);
  });

  await check("P1-3: two devices saving at the same moment: one wins, the other is told, nothing is lost", async () => {
    const id = job("JOB-RACE", {});
    const v = (await recommend("website_request", id)).body;
    const base = asShown("website_request", id, v);
    const results = await Promise.all([210, 220, 230, 240, 250].map((sellingFareGbp) => call(D, { ...base, action: "amend", sellingFareGbp })));
    const won = results.filter((x) => x.status === 200);
    assert.equal(won.length, 1);
    assert.ok(results.filter((x) => x.status !== 200).every((x) => x.status === 409 && x.body.code === "version_conflict" && x.body.decision.current.sellingFareGbp === won[0]!.body.decision.current.sellingFareGbp));
    const record = storedDecision("website_request", id)!;
    assert.equal(record.version, 1);
    assert.equal(record.history.length, 1);
    assert.ok(![...data.keys()].some((k) => k.includes("fare-decision")), "never in the shared store");
    const entry = decisions.get(fareDecisionKey("website_request", id))!;
    assert.ok(entry.alarm! > world.clock + 399 * 86_400_000, "private notes are removed after 400 days");
    await entry.object.alarm();
    assert.equal(entry.storage.size, 0);
  });

  await check("P2-1: airport access is read from every saved shape, and unknown is put to the owner", async () => {
    const s = settings();
    const quote = async (ref: string, booking: Json) => {
      const full = { customerName: "S", customerEmail: "s@example.com", mobileNumber: "1", tripLabel: "T", pickupLabel: BFS, dropoffLabel: CH, returnJourney: false, tripDate: "2027-01-14", tripTime: "10:00", returnDate: "", returnTime: "", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true, pickupPlaceId: "a", dropoffPlaceId: "b", ...booking };
      data.set(a2aQuoteRefKey(ref), JSON.stringify({ reference: ref, paymentToken: `t-${ref}`, status: "AWAITING_QUOTE", createdAt: "x", updatedAt: "x", booking: full }));
      return (await recommend("personal_quote", ref)).body.recommendation;
    };
    const ret = { returnJourney: true, returnDate: "2027-01-18", returnTime: "18:00" };
    const visit = (leg: string, service: string, option: string, airportCode = "BFS") => ({ leg, service, airportCode, option, expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 });
    const free = await quote("MATNI-AQ-F", { outboundAirportAccessOption: "free" });
    assert.ok(!codes(free).includes("airport_access"), "a real choice of free is not questioned");
    const base = free.recommendedFareGbp;
    for (const [booking, extra, why] of [
      [{ airportAccessOption: "express" }, s.terminalAccess.bfsGbp, "older single answer"],
      [{ airportAccessOption: "meet-greet" }, s.meetGreet.bfsGbp, "older Meet & Greet"],
      [{ outboundExpressDropOffSelected: true }, s.terminalAccess.bfsGbp, "older Express tick"],
      [{ terminalAccessVisits: [visit("outbound", "pick-up", "meet-greet")] }, s.meetGreet.bfsGbp, "saved visit"],
      [{ terminalAccessChoices: { "outbound:BFS:pick-up": "express" }, airportAccessOption: "free" }, s.terminalAccess.bfsGbp, "per-visit choice wins"],
    ] as Array<[Json, number, string]>) {
      const r = await quote("MATNI-AQ-X", booking);
      assert.equal(r.recommendedFareGbp, base + extra, why);
      assert.ok(!codes(r).includes("airport_access"), why);
    }
    // Mixed return: Meet & Greet on the way in, Express drop-off on the way home.
    const none = await quote("MATNI-AQ-R0", { ...ret, terminalAccessVisits: [visit("outbound", "pick-up", "free"), visit("return", "drop-off", "free")] });
    const mixed = await quote("MATNI-AQ-R1", { ...ret, terminalAccessVisits: [visit("outbound", "pick-up", "meet-greet"), visit("return", "drop-off", "express")] });
    assert.equal(mixed.recommendedFareGbp, none.recommendedFareGbp + s.meetGreet.bfsGbp + s.terminalAccess.bfsGbp);
    // One leg known, the other not: only the unknown one is raised.
    const half = await quote("MATNI-AQ-R2", { ...ret, airportAccessOption: "express" });
    assert.match(half.checks.find((c: Json) => c.code === "airport_access").message, /: return drop-off at Belfast International\./);
    // Starting at an address, the older single answer was about the return collection, so the outbound is unknown.
    const ambiguous = await quote("MATNI-AQ-R3", { ...ret, pickupLabel: CH, dropoffLabel: BHD, airportAccessOption: "meet-greet" });
    assert.match(ambiguous.checks.find((c: Json) => c.code === "airport_access").message, /outbound drop-off at Belfast City, return collection at Belfast City/);
    // Dublin's optional Meet & Greet, unknown and chosen.
    const dub = await quote("MATNI-AQ-D0", { pickupLabel: DUB });
    assert.match(dub.checks.find((c: Json) => c.code === "airport_access").message, /Meet & Greet at Dublin/);
    const dubMeet = await quote("MATNI-AQ-D1", { pickupLabel: DUB, outboundAirportAccessOption: "meet-greet" });
    assert.equal(dubMeet.recommendedFareGbp, dub.recommendedFareGbp + s.meetGreet.dubGbp);
    assert.ok(!codes(dubMeet).includes("airport_access"));
    // Business Class includes Meet & Greet, but not an Express drop-off.
    assert.ok(!codes(await quote("MATNI-AQ-B0", { vehicle: "Business Class" })).includes("airport_access"));
    assert.ok(codes(await quote("MATNI-AQ-B1", { vehicle: "Business Class", pickupLabel: CH, dropoffLabel: BFS })).includes("airport_access"));
  });

  await check("P2-1: requests saved by the website's own code, and the quote linked to them", async () => {
    const booking = { customerName: "Sample", customerEmail: "s@example.com", mobileNumber: "07700900111", tripLabel: "Airport transfer", pickupLabel: BFS, dropoffLabel: CH, returnJourney: false, tripDate: "2027-01-14", tripTime: "10:00", returnDate: "", returnTime: "", flightNumber: "EZY123", passengers: 2, suitcases: 5, suitcasesExact: false, childSeats: 1, childSeatNotes: "rear facing", vehicle: "Minibus (5–7 passengers)", isAirportTrip: true, outboundAirportAccessOption: "express" };
    const made = await handleCreateA2aQuoteRequest({ TRACKING_STORE: kv } as never, { booking });
    assert.ok("ok" in made, JSON.stringify(made));
    const saved = await createBookingJobFromSubmission(kv as never, { bookingReference: "MATNI-9100", kind: "booking-request", booking: { ...booking, a2aQuoteReference: made.reference }, message: "Two bikes too" });
    assert.equal(saved?.sentQuoteReference, made.reference);
    const r = (await recommend("website_request", "MATNI-9100")).body.recommendation;
    assert.equal(r.status, "ready", JSON.stringify(r.missing));
    // That code does not keep the access choice, so it must be asked, not assumed.
    assert.ok(codes(r).includes("airport_access"));
    assert.ok(codes(r).includes("five_plus"), "the exact count is unknown on the linked quote");
    assert.match(r.checks.find((c: Json) => c.code === "requests").message, /1 child seat.*rear facing.*Two bikes too/);
    // When the linked quote does hold a choice it is used, but only for the same journey.
    const linked = JSON.parse(data.get(a2aQuoteRefKey(made.reference))!);
    data.set(a2aQuoteRefKey(made.reference), JSON.stringify({ ...linked, booking: { ...linked.booking, outboundAirportAccessOption: "express" } }));
    const withChoice = (await recommend("website_request", "MATNI-9100")).body.recommendation;
    assert.equal(withChoice.recommendedFareGbp, r.recommendedFareGbp + settings().terminalAccess.bfsGbp);
    data.set(a2aQuoteRefKey(made.reference), JSON.stringify({ ...linked, booking: { ...linked.booking, outboundAirportAccessOption: "express", dropoffLabel: "The Mall, Armagh" } }));
    assert.ok(codes((await recommend("website_request", "MATNI-9100")).body.recommendation).includes("airport_access"));
  });

  await check("P2-1: group vehicle, golf and special requests stay visible and must be ticked", async () => {
    const at = new ClockDate(world.clock);
    const day = (n: number) => new RealDate(world.clock + n * 86_400_000).toISOString().slice(0, 10);
    const save = (ref: string, input: Json) => {
      const v = validateBespokeQuoteRequest(input, at, { severalDaysEnabled: true });
      assert.ok(v.ok, JSON.stringify(v));
      bespoke.set(ref, createBespokeQuoteRecord({ reference: ref, request: v.value, fingerprint: "x", now: at }));
      return ref;
    };
    const person = { customerName: "Alex Sample", customerEmail: "alex@example.com", customerPhone: "07700 900123", termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10" };
    const event = save("MATNI-BQ-261217-GRPAAA", { ...person, category: "event", pickupAddress: "Lisburn Railway Station, Lisburn", destinationAddress: "Croke Park, Jones' Road, Dublin 3", date: day(30), time: "14:00", returnJourney: false, passengers: 4, luggage: "coats", groupVehicleRequested: true, specialRequirements: "One wheelchair user", additionalStops: [], eventTitle: "Sample Concert", eventDate: day(30), eventVenue: "Croke Park" });
    const inEstate = (await recommend("bespoke", event, { vehicle: "estate", suitcases: 0 })).body;
    assert.match(inEstate.recommendation.checks.find((c: Json) => c.code === "group_vehicle").message, /asked for a group or 7-seater vehicle\. This fare is for an Estate\./);
    assert.match(inEstate.recommendation.checks.find((c: Json) => c.code === "requests").message, /One wheelchair user/);
    assert.equal((await call(D, { ...asShown("bespoke", event, inEstate), confirmedChecks: ["typed_address"], action: "approve" })).body.code, "checks_open");
    const inSeven = (await recommend("bespoke", event, { vehicle: "seven_seater", suitcases: 0 })).body.recommendation;
    assert.ok(!codes(inSeven).includes("group_vehicle"));
    const golf = save("MATNI-BQ-261217-GLFAAA", { category: "golf", golfers: 4, otherPassengers: 0, golfBags: 4, suitcases: 2, ...person, phoneRegion: "CA", phoneNumber: "416 555 0199", golfRequestType: "one_journey", collectFrom: "airport_dub", takeTo: "course", courseId: "royal-portrush", journeyDate: day(20), journeyTime: "10:15", flightNumber: "EI105", vehiclePreference: "business_class", itineraryNotes: "Clubs need to lie flat" });
    const g = (await recommend("bespoke", golf, { vehicle: "estate" })).body.recommendation;
    assert.equal(g.status, "ready", JSON.stringify(g.missing));
    for (const code of ["golf_bags", "group_vehicle", "vehicle_changed", "airport_access"]) assert.ok(ticks(g).includes(code), code);
    if (bespoke.get(golf)!.golf!.itineraryNotes) assert.match(g.checks.find((c: Json) => c.code === "requests").message, /lie flat/);
    assert.match(g.checks.find((c: Json) => c.code === "vehicle_changed").message, /asked for Business Class/);
    // None of the customer's words are kept with a saved price.
    const ok = await call(D, { ...asShown("bespoke", event, inEstate), action: "approve" });
    assert.equal(ok.status, 200, ok.text);
    assert.ok(!/wheelchair|Lisburn|Croke|Alex/.test(JSON.stringify(storedDecision("bespoke", event))));
  });

  await check("P2-2: a reason is given only for a rate the calculator really charged on that leg", async () => {
    const PC = "Sample Hotel, Hotel Street, Belfast BT1 5GB";
    const rule = (direction: "to-airport" | "from-airport") => ({ district: "BT1", airportCode: "BFS" as const, direction, saloonFareGbp: 44, enabled: true, approvalStatus: "approved" as const });
    const priceIt = async (patch: (s: OwnerPricingSettings) => void, j: Partial<BookingJobRecord>) => {
      saveSettings(settings(patch));
      return (await recommend("website_request", job("JOB-LEG", { pickupLabel: PC, dropoffLabel: BFS, ...j }))).body.recommendation;
    };
    const fixedOut = (s: OwnerPricingSettings) => { s.postcodePricingEnabled = true; s.postcodeRules = [rule("to-airport")] as never; };
    // Both legs on Boxing Day. The outbound has a fixed postcode fare, so only the return was raised.
    const mixed = await priceIt(fixedOut, { returnJourney: true, tripDate: "2026-12-26", tripTime: "08:00", returnDate: "2026-12-26", returnTime: "20:00" });
    assert.equal(mixed.status, "ready", JSON.stringify(mixed.missing));
    const [out, back] = mixed.journeys[0].legs;
    assert.equal(out.surchargeGbp, 0);
    assert.equal(out.premium, null, "never explained: nothing was added");
    assert.ok(back.surchargeGbp > 0);
    assert.equal(back.premium.kind, "boxing_day");
    assert.equal(mixed.premiumWording, RETURN_ONLY_FESTIVE_WORDING);
    // Wholly fixed: no surcharge, no reason.
    const all = await priceIt((s) => { fixedOut(s); s.postcodeRules = [rule("to-airport"), rule("from-airport")] as never; }, { returnJourney: true, tripDate: "2026-12-26", tripTime: "08:00", returnDate: "2026-12-26", returnTime: "20:00" });
    assert.equal(all.premiumWording, null);
    assert.ok(all.journeys[0].legs.every((l: Json) => l.premium === null && l.surchargeGbp === 0));
    // A special date rule does apply to a fixed fare, and is explained as that rule, never as Christmas.
    const special = await priceIt((s) => { fixedOut(s); s.specialDateFares = [{ name: "Busy day", enabled: true, start: "2026-12-26T00:00", end: "2026-12-26T23:59", annual: false, direction: "all", venue: "", rate: 1 }]; }, { tripDate: "2026-12-26", tripTime: "08:00" });
    assert.equal(special.journeys[0].legs[0].premium?.ruleName, "Busy day");
    // Two rules at the same rate: the fare stands, no reason is picked.
    const tie = await priceIt((s) => { s.specialDateFares = [{ name: "Busy day", enabled: true, start: "2026-12-26T00:00", end: "2026-12-26T23:59", annual: false, direction: "all", venue: "", rate: 1 }]; }, { tripDate: "2026-12-26", tripTime: "08:00" });
    assert.ok(tie.journeys[0].legs[0].surchargeGbp > 0);
    assert.equal(tie.journeys[0].legs[0].premium, null);
    assert.equal(tie.premiumWording, null);
    assert.ok(tie.journeys[0].lines.some((l: Json) => l.label === "Surcharge 100%, a higher rate"));
    saveSettings(settings());
    // The owner's own price: the card hides the suggested wording.
    assert.match(readFileSync("src/components/OwnerFareRecommendation.tsx", "utf8"), /r\.premiumWording && difference\?\.gbp === 0/);
  });

  await check("P2-3: needs a separate owner key; the driver key never stands in for it", async () => {
    const body = { source: "website_request", reference: "JOB-AUTH" };
    const tries = [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", body], [D, { ...body, action: "approve" }]] as const;
    env.OWNER_ACCESS_KEY = "";
    for (const [path, b] of tries) {
      for (const h of [{ "X-Driver-Key": "test-driver-key" }, { "X-Owner-Key": "test-driver-key" }] as Array<Record<string, string>>) {
        const r = await call(path, b, h);
        assert.equal(r.status, 403, path);
        assert.ok(!/recommendation"|£/.test(r.text));
      }
    }
    env.OWNER_ACCESS_KEY = "test-driver-key";
    assert.equal((await call(tries[1][0], body, { "X-Owner-Key": "test-driver-key" })).status, 403, "one shared key is not a separate key");
    env.OWNER_ACCESS_KEY = OWNER;
    assert.equal((await call(tries[1][0], body)).status, 200);
  });

  await check("P2-3: an open dashboard drops its cards when switched off, refused or asked again", async () => {
    const api = await import("../src/lib/fare-recommendation-api");
    const inner = globalThis.fetch;
    let asks = 0;
    let reply: () => Response = () => Response.json({ ok: true, enabled: true });
    globalThis.fetch = (async () => { asks += 1; return reply(); }) as typeof fetch;
    const seen: boolean[] = [];
    const listeners = new Map<string, () => void>();
    const g = globalThis as Record<string, unknown>;
    let tick = () => {};
    g.document = { visibilityState: "visible", addEventListener: (n: string, f: () => void) => listeners.set(n, f), removeEventListener: (n: string) => listeners.delete(n) };
    g.window = { setInterval: (f: () => void) => { tick = f; return 1; }, clearInterval() {}, addEventListener: (n: string, f: () => void) => listeners.set(n, f), removeEventListener: (n: string) => listeners.delete(n) };
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const stop = api.watchFareRecommendations("k", (on) => seen.push(on));
    await settle();
    assert.equal(seen.at(-1), true);
    for (let i = 0; i < 5; i++) await api.fareRecommendationsAvailable("k");
    assert.equal(asks, 1, "many cards share one answer");
    world.clock += 31_000;
    reply = () => new Response("down", { status: 503 });
    listeners.get("focus")!();
    await settle();
    assert.equal(seen.at(-1), true, "a dropped signal doesn't wipe what he is typing");
    reply = () => Response.json({ error: "Not found" }, { status: 404 });
    tick();
    await settle();
    assert.equal(seen.at(-1), false, "switched off: gone at the next look, no reload");
    reply = () => Response.json({ ok: true, enabled: true });
    world.clock += 31_000;
    listeners.get("visibilitychange")!();
    await settle();
    assert.equal(seen.at(-1), true);
    for (const [status, body] of [[401, { error: "x" }], [403, { error: "x", code: "owner_key_required" }], [404, { error: "Not found" }]] as const) {
      seen.push(true);
      reply = () => Response.json(body, { status });
      await assert.rejects(api.fetchFareRecommendation("k", { source: "bespoke", reference: "R" }));
      assert.equal(seen.at(-1), false, String(status));
    }
    seen.push(true);
    reply = () => Response.json({ error: "Enquiry not found.", code: "enquiry_not_found" }, { status: 404 });
    await assert.rejects(api.fetchFareRecommendation("k", { source: "bespoke", reference: "R" }));
    assert.equal(seen.at(-1), true, "one missing enquiry doesn't hide the rest");
    stop();
    assert.equal(listeners.size, 0);
    delete g.document;
    delete g.window;
    globalThis.fetch = inner;
  });

  await check("P2-3: what one card costs in map lookups, first time and again", async () => {
    const cost = async (run: () => Promise<unknown>) => {
      calls.route = calls.places = 0;
      await run();
      return { ...calls };
    };
    const trips: Array<[string, () => Promise<unknown>]> = [
      ["address to airport", () => recommend("website_request", job("JOB-COST1", {}))],
      ["address to address", () => recommend("website_request", job("JOB-COST2", { dropoffLabel: "The Mall, Armagh", isAirportTrip: false }))],
      ["six-journey golf trip", () => { bespoke.get("MATNI-BQ-270510-DDDDDD")!.golf!.journeys[2]!.time = "16:00"; return recommend("bespoke", "MATNI-BQ-270510-DDDDDD", { vehicle: "estate" }); }],
    ];
    for (const [name, run] of trips) {
      world.clock += 24 * 60 * 60_000;
      const first = await cost(run), again = await cost(run);
      console.log(`     ${name}: first ${first.places} address lookups and ${first.route} routes; again within 10 minutes ${again.places} and ${again.route}`);
      assert.equal(again.route, 0);
      assert.equal(again.places, 0);
      assert.ok(first.places <= 12 && first.route <= 24);
    }
  });

  // ================================================================ ChatGPT's second review, 17 Dec 2026
  await check("R2-1: a return is never recommended while it is unknown whether an offer is running", async () => {
    const single = job("JOB-OFFER1", {}), back = job("JOB-OFFER2", { returnJourney: true, returnDate: "2027-01-18", returnTime: "18:00" });
    const price = async (id: string) => (await recommend("website_request", id)).body.recommendation;
    const site = () => websitePrice({ pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", returnDate: "2027-01-18", returnTime: "18:00", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE });
    const normal = await price(back);
    const reply = (first: () => Promise<unknown>) => ({ prepare: () => ({ first, bind: () => ({ first }) }) });
    env.DRIVER_DB = reply(async () => { throw new Error("database is down"); });
    const unknown = await price(back);
    assert.equal(unknown.recommendedFareGbp, null);
    assert.equal(unknown.missing[0].code, "offer_unknown");
    assert.equal((await price(single)).status, "ready", "no discount is involved in a single journey");
    world.clock += 11 * 60_000;
    assert.equal((await site()).payable, normal.recommendedFareGbp, "the website still keeps the discount, as before");
    saveSettings(settings((s) => { s.returnDiscount = { rate: 0 }; }));
    const noDiscount = await price(back);
    // Rate 0 in storage is restored to the standard 5% by the settings reader, so the question still matters.
    assert.equal(noDiscount.missing[0]?.code, "offer_unknown");
    saveSettings(settings());
    env.DRIVER_DB = reply(async () => ({ json: JSON.stringify({ enabled: false }), updated_at: "x" }));
    assert.equal((await price(back)).recommendedFareGbp, normal.recommendedFareGbp, "an offer known to be off");
    env.DRIVER_DB = reply(async () => ({ json: JSON.stringify({ enabled: true }), updated_at: "x" }));
    const live = await price(back);
    assert.equal(live.status, "ready", JSON.stringify(live.missing));
    assert.ok(live.recommendedFareGbp > normal.recommendedFareGbp, "an offer known to be on takes the return discount off");
    assert.ok(!live.journeys[0].lines.some((l: Json) => /^Return discount/.test(l.label)));
    // The first read fails and the next works: still not guessed.
    let n = 0;
    env.DRIVER_DB = reply(async () => { if (n++ === 0) throw new Error("blip"); return { json: JSON.stringify({ enabled: true }), updated_at: "x" }; });
    assert.equal((await price(back)).missing[0].code, "offer_unknown");
    delete env.DRIVER_DB;
    world.clock += 11 * 60_000;
  });

  await check("R2-2: the exact revision is kept, and edited settings with the same result are said out loud", async () => {
    const id = job("JOB-SETTINGS", {});
    const v = (await recommend("website_request", id)).body;
    assert.equal((await call(D, { ...asShown("website_request", id, v), action: "approve" })).status, 200);
    assert.equal(storedDecision("website_request", id)!.current!.revision, v.recommendation.revision);
    const same = (await recommend("website_request", id)).body.decision;
    assert.deepEqual([same.state, same.settingsMoved], ["current", false]);
    saveSettings(settings((s) => { s.version = 40; s.estate.upliftGbp = 13; })); // nothing to do with this Saloon fare
    const edited = (await recommend("website_request", id)).body;
    assert.deepEqual([edited.decision.state, edited.decision.settingsMoved], ["current", true]);
    assert.notEqual(edited.recommendation.revision, v.recommendation.revision);
    const key = [...data.keys()].find((k) => k.startsWith("bevt:") && data.get(k)!.includes("Sample Concert"))!;
    const listed = data.get(key)!;
    saveSettings(settings());
    data.delete(key);
    const events = (await recommend("website_request", id)).body.decision;
    assert.deepEqual([events.state, events.settingsMoved], ["current", false], "an unrelated event coming off the list is not his edit");
    data.set(key, listed);
    assert.match(readFileSync("src/components/OwnerFareRecommendation.tsx", "utf8"), /settingsMoved \? "\. Your pricing settings have been edited since/);
  });

  await check("R2-2: the enquiry is read again just before saving", async () => {
    const id = job("JOB-LATE", {});
    const v = (await recommend("website_request", id)).body;
    const get = kv.get;
    const key = bookingJobKey(id);
    for (const [patch, why] of [[{ passengers: 4 }, "details changed"], [{ status: "paid" as const }, "paid meanwhile"]] as const) {
      job(id, {});
      let reads = 0;
      kv.get = async (k: string | string[], t?: unknown) => {
        if (k === key && ++reads === 2) job(id, patch); // changes after the fare is worked out
        return get(k, t);
      };
      const r = await call(D, { ...asShown("website_request", id, v), action: "approve" });
      assert.equal(r.status, 409, why);
      assert.equal(reads, 2, why);
    }
    kv.get = get;
    assert.equal(storedDecision("website_request", id), undefined, "nothing was saved");
  });

  await check("R2-3: a linked quote is used only for the same trip, falling back to what the customer first asked for", async () => {
    const booking = { customerName: "S", customerEmail: "s@example.com", mobileNumber: "1", tripLabel: "T", pickupLabel: BFS, dropoffLabel: CH, returnJourney: true, tripDate: "2027-01-14", tripTime: "10:00", returnDate: "2027-01-18", returnTime: "18:00", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", isAirportTrip: true, outboundAirportAccessOption: "meet-greet", returnAirportAccessOption: "express", childSeats: 1 };
    const id = job("JOB-LINK", { pickupLabel: BFS, dropoffLabel: CH, returnJourney: true, returnDate: "2027-01-18", returnTime: "18:00", sentQuoteReference: "MATNI-AQ-LINK" });
    const open = async (current: Json, original?: Json) => {
      data.set(a2aQuoteRefKey("MATNI-AQ-LINK"), JSON.stringify({ reference: "MATNI-AQ-LINK", paymentToken: "t-link", status: "AWAITING_QUOTE", createdAt: "x", updatedAt: "x", booking: { ...booking, ...current }, ...(original ? { originalBooking: { ...booking, ...original } } : {}) }));
      return (await recommend("website_request", id)).body.recommendation;
    };
    const used = await open({});
    assert.ok(!codes(used).includes("airport_access") && !codes(used).includes("linked_quote"));
    assert.ok(codes(used).includes("requests"), "the child seat comes with it");
    for (const change of [{ tripDate: "2027-01-15" }, { tripTime: "11:00" }, { returnDate: "2027-01-19" }, { returnTime: "19:00" }, { passengers: 3 }, { suitcases: 4 }, { vehicle: "Business Class" }, { pickupLabel: BHD }, { dropoffLabel: "The Mall, Armagh" }, { returnJourney: false }] as Json[]) {
      const r = await open(change);
      assert.ok(codes(r).includes("linked_quote") && codes(r).includes("airport_access"), JSON.stringify(change));
      assert.ok(!codes(r).includes("requests"), "nothing is copied across");
      assert.equal(r.recommendedFareGbp, used.recommendedFareGbp - settings().meetGreet.bfsGbp - settings().terminalAccess.bfsGbp, JSON.stringify(change));
    }
    // The owner offered another time with other access. The customer's own first version still matches, so that is used.
    const counter = await open({ tripTime: "12:00", outboundAirportAccessOption: "free" }, {});
    assert.equal(counter.recommendedFareGbp, used.recommendedFareGbp);
    assert.ok(!codes(counter).includes("linked_quote"));
    assert.ok(codes(await open({ tripTime: "12:00" }, { tripDate: "2027-02-01" })).includes("linked_quote"), "neither version matches");
  });

  await check("R2-3: one access option for every visit says which customer choices it replaces", async () => {
    const booking = { customerName: "S", customerEmail: "s@example.com", mobileNumber: "1", tripLabel: "T", pickupLabel: BFS, dropoffLabel: CH, returnJourney: true, tripDate: "2027-01-14", tripTime: "10:00", returnDate: "2027-01-18", returnTime: "18:00", flightNumber: "", passengers: 2, suitcases: 2, vehicle: "Saloon", isAirportTrip: true, terminalAccessChoices: { "outbound:BFS:pick-up": "meet-greet", "return:BFS:drop-off": "express" } };
    data.set(a2aQuoteRefKey("MATNI-AQ-ACC"), JSON.stringify({ reference: "MATNI-AQ-ACC", paymentToken: "t-acc", status: "AWAITING_QUOTE", createdAt: "x", updatedAt: "x", booking }));
    const message = async (airportAccess: string) => (await recommend("personal_quote", "MATNI-AQ-ACC", { airportAccess })).body.recommendation.checks.find((c: Json) => c.code === "access_changed");
    const free = await message("free");
    assert.ok(free.confirm);
    assert.match(free.message, /free area for every airport visit.*outbound collection at Belfast International, Meet & Greet; return drop-off at Belfast International, Express access/);
    assert.doesNotMatch((await message("express")).message, /return drop-off/, "that one was already Express");
    assert.match((await message("meet-greet")).message, /return drop-off at Belfast International, Express access/, "Meet & Greet isn't sold on a drop-off");
    assert.ok(!codes((await recommend("personal_quote", "MATNI-AQ-ACC")).body.recommendation).includes("access_changed"));
    assert.match(readFileSync("src/components/OwnerFareRecommendation.tsx", "utf8"), /Airport access, every visit/);
  });

  await check("R2-4: a venue rule typed by hand is questioned too, unless it is clearly the customer's own event", async () => {
    const CP = "Croke Park, Jones' Road, Dublin 3";
    const late = { name: "Late concert", enabled: true, start: "2027-08-21T00:00", end: "2027-08-22T03:00", annual: false, direction: "from" as const, venue: "Croke Park", rate: 0.25 };
    saveSettings(settings((s) => { s.specialDateFares = [...s.specialDateFares!, late]; }));
    const ordinary = (await recommend("website_request", job("JOB-RULE", { pickupLabel: CP, dropoffLabel: CH, isAirportTrip: false, tripDate: "2027-08-22", tripTime: "00:30" }))).body.recommendation;
    assert.equal(ordinary.journeys[0].legs[0].premium.ruleName, "Late concert");
    assert.match(ordinary.checks.find((c: Json) => c.code === "venue_rate").message, /25% rate was added by your "Late concert" venue rule/);
    assert.equal(ordinary.premiumWording, null, "no major-events wording without evidence");
    assert.ok(!codes(ordinary).includes("late_event"), "the rate now covers 00:30");
    const ref = request("MATNI-BQ-270821-KKKKKK", "event", { returnJourney: true, returnDate: "2027-08-22", returnTime: "00:30" });
    const guest = (await recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.equal(guest.journeys[0].legs[1].premium.kind, "event");
    assert.ok(!codes(guest).includes("venue_rate"), "their own concert, that night");
    assert.match(guest.premiumWording, /major events/);
    bespoke.get(ref)!.event = { title: "Another show", venue: "3Arena", date: "2027-08-21" };
    const other = (await recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 })).body.recommendation;
    assert.ok(codes(other).includes("venue_rate"), "an event customer, but not from this venue");
    assert.equal(other.premiumWording, null);
    bespoke.get(ref)!.event = { title: "Sample Concert", venue: "Croke Park", date: "2027-08-10" };
    assert.equal((await recommend("bespoke", ref, { vehicle: "saloon", suitcases: 0 })).body.recommendation.premiumWording, null, "right venue, wrong date");
    // The website charges the same with or without any of this.
    const site = await websitePrice({ pickup: CP, dropoff: CH, date: "2027-08-22", time: "00:30", passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE });
    assert.equal(ordinary.recommendedFareGbp, site.payable);
    saveSettings(settings());
  });

  await check("owner's decision 1: 0% from City Hall on 22 December changes that place and day only", () => {
    const rule = { name: "City Hall normal price", enabled: true, start: "2026-12-22T00:00", end: "2026-12-22T23:59", annual: false, direction: "from" as const, venue: "Belfast City Hall", rate: 0 };
    const withRule = { ...priced, specialDateFares: [...priced.specialDateFares!, rule] };
    const rate = (p: typeof priced, date: string, time: string, pickup: string, dropoff: string) => tripSurchargeRate(date, time, p, { pickup, dropoff });
    for (const time of ["00:00", "09:00", "23:59"]) assert.deepEqual([rate(priced, "2026-12-22", time, CH, DUB), rate(withRule, "2026-12-22", time, CH, DUB)], [0.25, 0.14]);
    for (const [date, pickup, dropoff] of [["2026-12-21", CH, DUB], ["2026-12-23", CH, DUB], ["2026-12-24", CH, DUB], ["2026-12-31", CH, DUB], ["2026-12-22", DUB, CH], ["2027-08-21", CP, CH]] as const) {
      assert.equal(rate(withRule, date, "12:00", pickup, dropoff), rate(priced, date, "12:00", pickup, dropoff), `${date} ${pickup}`);
    }
  });

  await check("owner's decision 2: how a late rule must be set up, and the ways it goes wrong", () => {
    const nights = [...events, belfastEventFixture("Second Night", "dublin", ["Croke Park", "Croke Park Stadium"], "2027-08-22")];
    const rule = (start: string, end: string) => ({ name: "Late", enabled: true, start, end, annual: false, direction: "from" as const, venue: "Croke Park", rate: 0.25 });
    const rate = (rules: Array<ReturnType<typeof rule>>, at: string, pickup = CP) => tripSurchargeRate(at.slice(0, 10), at.slice(11), { ...priced, eventVenuePickups: nights, specialDateFares: [...priced.specialDateFares!, ...rules] }, { pickup, dropoff: CH });
    // Right: from the event's own midnight, so the same strict venue match is used.
    const good = [rule("2027-08-21T00:00", "2027-08-22T03:00"), rule("2027-08-22T00:00", "2027-08-23T03:00")];
    for (const at of ["2027-08-21T23:30", "2027-08-22T02:59", "2027-08-22T23:30", "2027-08-23T02:59"]) assert.equal(rate(good, at), 0.25, at);
    assert.equal(rate(good, "2027-08-23T03:01"), 0.14);
    assert.equal(rate(good, "2027-08-22T01:00", "Croke Park Hotel, Jones' Road, Dublin 3"), 0.14, "the hotel next door isn't the venue");
    // Wrong: only the first of two nights. It takes the second night over and drops its rate after 03:00.
    assert.equal(rate([good[0]!], "2027-08-22T23:30"), 0.14);
    // Once the concert's day is over its listing expires. The venue's fuller name then misses a little; it never charges the hotel.
    const expired = (venue: string, pickup: string) => tripSurchargeRate("2027-08-23", "01:00", { ...priced, eventVenuePickups: [], specialDateFares: [...priced.specialDateFares!, { ...rule("2027-08-21T00:00", "2027-08-23T03:00"), venue }] }, { pickup, dropoff: CH });
    const hotel = "Croke Park Hotel, Jones' Road, Dublin 3";
    assert.deepEqual([expired("Croke Park", hotel), expired("Croke Park Stadium", hotel), expired("Croke Park Stadium", CP)], [0.25, 0.14, 0.14]);
    const one = { ...rule("2027-08-21T00:00", "2027-08-23T03:00"), venue: "Croke Park Stadium" };
    assert.deepEqual([rate([one], "2027-08-21T23:30"), rate([one], "2027-08-22T23:30"), rate([one], "2027-08-23T03:00"), rate([one], "2027-08-23T03:01"), rate([one], "2027-08-23T01:00", hotel)], [0.25, 0.25, 0.25, 0.14, 0.14]);
    // Wrong: only the hours after midnight. With no listed event to match, the hotel is charged too.
    const single = { ...priced, specialDateFares: [...priced.specialDateFares!, rule("2027-08-22T00:00", "2027-08-22T03:00")] };
    assert.equal(tripSurchargeRate("2027-08-22", "01:00", single, { pickup: "Croke Park Hotel, Jones' Road, Dublin 3", dropoff: CH }), 0.25);
  });

  await check("owner's decision 4: genuine golf returns keep the discount; packages are his own price", async () => {
    const ret = (await recommend("bespoke", "MATNI-BQ-270510-EEEEEE", { vehicle: "estate" })).body.recommendation;
    assert.ok(ret.journeys[0].lines.some((l: Json) => /^Return discount 5%/.test(l.label)));
    const pack = (await recommend("bespoke", "MATNI-BQ-270510-DDDDDD", { vehicle: "estate" })).body.recommendation;
    assert.ok(pack.journeys.length > 2 && !pack.journeys.some((j: Json) => j.lines.some((l: Json) => /^Return discount/.test(l.label))));
    assert.ok(pack.notes.some((n: string) => /set your own price/.test(n)));
  });

  await check("check-only position: the comparison works, everything else stays off, nothing is read or saved", async () => {
    saveSettings(settings());
    const C = "/owner/fare-recommendation/check";
    const trip = { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: "saloon" };
    env.OWNER_FARE_RECOMMENDATIONS = "0";
    assert.equal((await call(C)).status, 404);
    assert.equal((await call(C, trip)).status, 404);
    for (const almost of ["Check", "true", "check ", ""]) { env.OWNER_FARE_RECOMMENDATIONS = almost; assert.equal((await call(C, trip)).status, 404, almost); }
    env.OWNER_FARE_RECOMMENDATIONS = "check";
    for (const [path, body] of [["/owner/fare-recommendation/status", undefined], ["/owner/fare-recommendation", { source: "website_request", reference: job("JOB-CHECK", {}) }], [D, { source: "website_request", reference: "JOB-CHECK", action: "approve" }]] as const) {
      assert.equal((await call(path, body)).status, 404, path);
    }
    for (const h of [{}, { "X-Driver-Key": "test-driver-key" }, { "X-Owner-Key": "wrong" }] as Array<Record<string, string>>) assert.ok([401, 403].includes((await call(C, trip, h)).status));
    for (const bad of [{}, { ...trip, pickup: "" }, { ...trip, pickup: "x".repeat(201) }, { ...trip, date: "14/01/2027" }, { ...trip, time: "25:00" }, { ...trip, passengers: 0 }, { ...trip, passengers: "2" }, { ...trip, vehicle: "coach" }, { ...trip, returnDate: "2027-01-18" }, null, []]) assert.equal((await call(C, bad)).status, 400, JSON.stringify(bad));
    writes.length = 0;
    doActions.length = 0;
    const back = { returnDate: "2027-01-18", returnTime: "08:00" };
    for (const [patch, vehicle, returning] of [[{}, SALOON_VEHICLE, false], [{ pickup: DUB, dropoff: CH, vehicle: "estate" }, ESTATE_VEHICLE, false], [back, SALOON_VEHICLE, true], [{ dropoff: "The Mall, Armagh", date: "2026-12-26" }, SALOON_VEHICLE, false]] as const) {
      const t = { ...trip, ...patch };
      const r = (await call(C, t)).body;
      const site = await websitePrice({ ...t, vehicle } as never);
      assert.equal(r.recommended.ok, true, JSON.stringify(r));
      assert.deepEqual([r.recommended.calculatorFareGbp, r.recommended.fareGbp, r.website.amount], [site.calculator, site.payable, site.calculator]);
      assert.deepEqual([r.website.vehicleType, r.website.returnJourney, r.recommended.used.return], [vehicle, returning, returning]);
      assert.deepEqual([r.recommended.routeReused, r.website.routeReused], [false, false]);
      assert.ok(!("quoteReceipt" in r.website) && !/receipt|positioning|"base"/i.test(JSON.stringify(r)), "no payable receipt and no drive-from-home figures");
    }
    assert.deepEqual(doActions, [], "no enquiry or saved price is opened");
    for (const vehicle of ["business", "seven_seater"]) assert.equal((await call(C, { ...trip, vehicle })).body.website.reason, "personal_quote_required");
    world.routesDown = true;
    world.clock += 60 * 60_000;
    const down = (await call(C, trip)).body;
    assert.deepEqual([down.recommended.ok, down.website.ok], [false, false], "no fare on either side when the route can't be measured");
    world.routesDown = false;
    world.clock += 60 * 60_000;
    env.OWNER_FARE_RECOMMENDATIONS = "1";
    assert.equal((await call(C)).status, 200);
  });

  await check("R3-3: both sides look up their own route and drive from home, and leave the website's memory alone", async () => {
    saveSettings(settings());
    const trip = { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: "saloon" };
    const asCustomer = async () => (await call("/quote/calculate", { pickupAddress: CH, dropoffAddress: DUB, returnJourney: false, journeyMode: "one-way", outboundDate: trip.date, outboundTime: trip.time, returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicleType: SALOON_VEHICLE, quoteProtocol: "optional-terminal-access-v4" }, {})).body;
    const first = await asCustomer(); // a customer fills the website's 10-minute route memory
    world.roadFactor = 2;
    const before = calls.route;
    const r = (await call("/owner/fare-recommendation/check", trip)).body;
    assert.equal(calls.route - before, 4, "two passenger routes and two drives from home, none remembered");
    for (const side of [r.recommended, r.website]) assert.ok(Math.abs(side.routeMiles - first.diagnostics.routeMiles * 2) < 0.2 && side.routeReused === false);
    assert.equal(r.recommended.calculatorFareGbp, r.website.amount, "the drive from home is new on both sides too");
    const again = await asCustomer();
    assert.deepEqual([again.amount, again.diagnostics.routeMiles, again.diagnostics.routeReused], [first.amount, first.diagnostics.routeMiles, true], "the customer's remembered route is untouched");
    assert.equal(calls.route - before, 4, "and normal public caching still works");
    world.roadFactor = 1;
    // A trip nobody has priced yet isn't left in the memory by the comparison.
    const fresh = { ...trip, pickup: "The Mall, Armagh" };
    await call("/owner/fare-recommendation/check", fresh);
    const n = calls.route;
    await websitePrice({ pickup: fresh.pickup, dropoff: DUB, date: trip.date, time: trip.time, passengers: 2, suitcases: 2, vehicle: SALOON_VEHICLE });
    assert.ok(calls.route > n, "the next customer still gets a look-up of their own");
  });

  await check("R3-4: with shadow mode on, a customer's quote is recorded and a comparison is not; no request can ask for that", async () => {
    saveSettings(settings());
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const LOG = "smart-ops:shadow-log";
    // One shared list today; one key per record once the quote-monitoring fix is in. Either way, count them all.
    const separate = () => [...data.keys()].filter((k) => k.startsWith("smart-ops:shadow:"));
    const shadow = () => (JSON.parse(data.get(LOG) ?? "[]") as unknown[]).length + separate().length;
    await settle(); // let records from the quotes above finish
    [LOG, ...separate()].forEach((k) => data.delete(k)); // it keeps 40 at most, so count from empty
    const trip = { pickup: CH, dropoff: DUB, date: "2027-01-14", time: "10:00", passengers: 2, suitcases: 2, vehicle: "saloon" };
    const quote = { pickupAddress: CH, dropoffAddress: DUB, returnJourney: false, journeyMode: "one-way", outboundDate: trip.date, outboundTime: "10:07", returnDate: "", returnTime: "", passengers: 2, suitcases: 2, vehicleType: SALOON_VEHICLE, quoteProtocol: "optional-terminal-access-v4" };
    assert.equal((await getSmartOpsState(kv as never)).config.flags.shadowMode, true, "shadow mode is on");
    const logs: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    const quotes = () => logs.filter((l) => l.includes("quote_calculate")).length;
    await call("/quote/calculate", quote, {});
    await settle();
    const [records, logged] = [shadow(), quotes()];
    const everything = JSON.stringify([...data.entries()].sort());
    writes.length = 0;
    const answer = (await call("/owner/fare-recommendation/check", trip)).body;
    await settle();
    const [after, loggedAfter, wrote, same] = [shadow(), quotes(), [...writes], JSON.stringify([...data.entries()].sort()) === everything];
    // A customer can't switch recording or caching off for themselves.
    for (const extra of [{ comparison: true, outboundTime: "11:07" }, { internals: { comparison: true }, outboundTime: "12:07" }, { synthetic: true, outboundTime: "13:07" }]) await call("/quote/calculate", { ...quote, ...extra }, { "X-Comparison": "1", comparison: "true" });
    await settle();
    const [tried, triedLogs] = [shadow(), quotes()];
    console.log = log;
    assert.equal(answer.website.ok, true);
    assert.deepEqual([records, logged], [1, 1], "the customer's quote is recorded and logged as before");
    assert.deepEqual([after, loggedAfter, wrote, same], [records, logged, [], true], "the comparison adds nothing: no record, marker or time");
    assert.deepEqual([tried, triedLogs], [records + 3, logged + 3]);
  });

  await check("R3-1, R3-2: a pass needs the final price, the raw price, the mileage, the vehicle and the route to agree", async () => {
    const { judgeFareCheck, summariseFareCheck } = await import("../src/lib/fare-recommendation-api");
    const pricing = toPublicOwnerPricingConfig(settings());
    const trip = { from: CH, to: DUB, vehicle: "saloon" as const, date: "2027-01-14", time: "10:00" };
    const good = () => ({
      recommended: { ok: true, fareGbp: 268, calculatorFareGbp: 267.8, routeMiles: 98.6, routeReused: false, used: {} } as Json,
      website: { ok: true, amount: 267.8, vehicleType: SALOON_VEHICLE, returnJourney: false, journeyFareGbp: 263.8, airportFixedCostsGbp: 4, routeMiles: 98.6, routeReused: false } as Json,
    });
    const judge = (change: (a: ReturnType<typeof good>) => void, t: Json = {}) => { const a = good(); change(a); return judgeFareCheck({ ...trip, ...t } as never, a as never, pricing); };
    assert.deepEqual(judge(() => {}), { outcome: "pass", reasons: [], recommended: { gbp: 268, miles: 98.6 }, website: { gbp: 268, miles: 98.6 } });
    const fails: Array<[string, (a: ReturnType<typeof good>) => void, RegExp]> = [
      ["only the final recommended price is wrong", (a) => { a.recommended.fareGbp = 233; }, /final prices differ/],
      ["only the fare before rounding is wrong", (a) => { a.recommended.calculatorFareGbp = 267.9; }, /before rounding/],
      ["different mileage", (a) => { a.website.routeMiles = 98.7; }, /mileages differ/],
      ["no mileage on both sides", (a) => { delete a.recommended.routeMiles; delete a.website.routeMiles; }, /no mileage.*no mileage/],
      ["mileage null on both sides", (a) => { a.recommended.routeMiles = null; a.website.routeMiles = null; }, /no mileage/],
      ["mileage not a number on both sides", (a) => { a.recommended.routeMiles = NaN; a.website.routeMiles = NaN; }, /no mileage/],
      ["remembered route, recommended", (a) => { a.recommended.routeReused = true; }, /reused/],
      ["route origin not stated", (a) => { delete a.recommended.routeReused; delete a.website.routeReused; }, /reused/],
      ["another vehicle", (a) => { a.website.vehicleType = ESTATE_VEHICLE; }, /different vehicle/],
      ["priced as a return", (a) => { a.website.returnJourney = true; }, /journey type/],
      ["no recommended fare", (a) => { a.recommended = { ok: false, message: "No route" }; }, /No route/],
      ["a saloon refused as a personal quote", (a) => { a.website = { ok: false, reason: "personal_quote_required", message: "Ask us" }; }, /gave no price: Ask us/],
      ["no website answer", (a) => { delete (a as Json).website; }, /gave no price/],
      ["website error", (a) => { a.website = { ok: false, status: 503, message: "Down" }; }, /Down/],
    ];
    for (const [name, change, why] of fails) { const r = judge(change); assert.equal(r.outcome, "fail", name); assert.match(r.reasons.join(" "), why, name); }
    for (const tests of ["event", "return", "fixed", "minimum"]) {
      assert.equal(judge(() => {}, { tests }).outcome, "fail", `${tests} was not used`);
      assert.equal(judge((a) => { a.recommended.used[tests] = true; }, { tests }).outcome, "pass");
    }
    // Pence are kept only where the quote card keeps them.
    assert.equal(judge((a) => { a.website.preserveBfsMinimumPence = true; a.recommended.fareGbp = 267.8; }).outcome, "pass");
    assert.equal(judge((a) => { a.website.preserveBfsMinimumPence = true; }).outcome, "fail");
    for (const vehicle of ["business", "seven_seater"]) {
      const refuse = (a: ReturnType<typeof good>) => { a.website = { ok: false, reason: "personal_quote_required" }; };
      assert.equal(judge(refuse, { vehicle }).outcome, "not_comparable");
      assert.equal(judge((a) => { a.website = { ok: false, reason: "routing_unavailable" }; }, { vehicle }).outcome, "fail", "any other refusal is a failure");
      assert.equal(judge((a) => { refuse(a); a.recommended = { ok: false }; }, { vehicle }).outcome, "fail");
    }
    // The gate.
    const trips = fareCheckTrips(new Date("2026-12-17T09:00:00Z"));
    assert.equal(trips.length, 15);
    assert.deepEqual(trips.map((t) => t.tests).filter(Boolean).sort(), ["event", "fixed", "minimum", "return"]);
    assert.equal(fareCheckTrips(new Date("2027-08-23T09:00:00Z")).length, 14, "the concert trip goes once it is over");
    const all = trips.map((t) => ({ outcome: ["business", "seven_seater"].includes(t.vehicle) ? "not_comparable" : "pass", reasons: [], recommended: null, website: null })) as never[];
    assert.deepEqual(summariseFareCheck(trips, all), { passed: 13, failed: 0, notComparable: 2, expected: 13, ok: true });
    const one = (i: number, outcome: string) => summariseFareCheck(trips, all.map((r, n) => (n === i ? { ...(r as Json), outcome } : r)) as never);
    assert.deepEqual(one(0, "fail"), { passed: 12, failed: 1, notComparable: 2, expected: 13, ok: false });
    assert.equal(one(0, "not_comparable").ok, false, "an excluded saloon never shrinks the target");
    assert.deepEqual(summariseFareCheck(trips, all.slice(0, 12)), { passed: 12, failed: 3, notComparable: 0, expected: 13, ok: false }, "unanswered trips are failures");
    assert.equal(summariseFareCheck([], []).ok, false);
  });

  await check("the panel's own requests: real address search, owner key only to the private route, and every fault is a failure", async () => {
    const { checkFareAgainstWebsite } = await import("../src/lib/fare-recommendation-api");
    const inner = globalThis.fetch;
    const seen: Array<[string, boolean]> = [];
    const answers: Record<string, () => Response> = {
      "/addresses": () => Response.json({ suggestions: [{ id: "p1", address: "x" }], address: "Belfast City Hall, Donegall Square N, Belfast" }),
      "/pricing/public": () => Response.json({ config: toPublicOwnerPricingConfig(settings()) }),
      "/owner/fare-recommendation/check": () => Response.json({ ok: true, recommended: { ok: true, fareGbp: 268, calculatorFareGbp: 267.8, routeMiles: 98.6, routeReused: false, used: {} }, website: { ok: true, amount: 267.8, vehicleType: SALOON_VEHICLE, returnJourney: false, journeyFareGbp: 263.8, airportFixedCostsGbp: 4, routeMiles: 98.6, routeReused: false } }),
    };
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const path = new URL(String(input), "https://worker.test").pathname;
      seen.push([path, new Headers(init?.headers).has("X-Owner-Key")]);
      return answers[path]!();
    }) as typeof fetch;
    const trip = { from: "Belfast City Hall", to: "Dublin Airport (DUB)", vehicle: "saloon" as const, date: "2027-01-14", time: "10:00" };
    assert.equal((await checkFareAgainstWebsite("k", trip)).outcome, "pass");
    assert.deepEqual(seen.filter(([, key]) => key).map(([p]) => p), ["/owner/fare-recommendation/check"]);
    assert.ok(!seen.some(([p]) => p === "/quote/calculate"), "no customer quote request is made");
    for (const path of Object.keys(answers)) {
      const kept = answers[path]!;
      for (const broken of [() => new Response("no", { status: 503 }), () => Response.json({}), () => { throw new Error("offline"); }]) {
        answers[path] = broken;
        assert.equal((await checkFareAgainstWebsite("k", trip)).outcome, "fail", path);
      }
      answers[path] = kept;
    }
    globalThis.fetch = inner;
  });

  await check("7-seater is the estate fare times its own setting, Business Class the saloon fare times its own", async () => {
    // With these example settings they give the same whole-pound price near a £250 saloon fare only.
    for (const [miles, sevenDearer] of [[10, true], [250, false]] as const) {
      const fare = (vehicle: string) => calculateUniversalJourneyFareGbp(miles, vehicle, { estatePremiumGbp: 10, minibusMultiplier: 1.25, executiveMultiplier: 1.3 });
      const saloon = fare(SALOON_VEHICLE).journeyFareGbp;
      assert.equal(fare(MINIBUS_VEHICLE).journeyFareGbp, Math.round((saloon + 10) * 125) / 100);
      assert.equal(fare(EXECUTIVE_VEHICLE).journeyFareGbp, Math.round(saloon * 130) / 100);
      assert.equal(fare(MINIBUS_VEHICLE).journeyFareGbp > fare(EXECUTIVE_VEHICLE).journeyFareGbp, sevenDearer);
    }
  });

  assert.deepEqual(externalWrites, [], "no email, payment, WhatsApp, calendar or other outside call was attempted");
  globalThis.fetch = realFetch;
  console.log(`\n${passed} checks passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
