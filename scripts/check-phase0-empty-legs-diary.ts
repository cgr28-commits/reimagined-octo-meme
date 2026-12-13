/**
 * Phase 0 safety fix: the Owner Dashboard's Empty Legs table lists real empty journeys only.
 *
 * Before: every long-distance booking was listed twice (a "return" leg and a "pre-pickup"
 * leg), whichever end was actually far from home, the pre-pickup rows showed the booking's
 * own direction and distance, a fare above the normal fare could be shown as a "suggestion",
 * and nothing recorded which bookings had been sold at the Empty Run price.
 *
 * Now (diary mode): for each booking leg the table shows the drive from home to the pickup
 * and the drive from the drop-off home, only when that drive is long enough for the live
 * Empty Run rule, with the right direction and distance. A leg sold at the Empty Run price is
 * shown as filled, two bookings that follow one another are shown as linked, and neither is
 * counted. Read-only: nothing here prices or changes a booking.
 *
 * Run: npx tsx scripts/check-phase0-empty-legs-diary.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildEmptyLegsPreviewReport,
  emptyLegsPreviewCsv,
  LINKED_BOOKINGS_MAX_GAP_MINUTES,
  type EmptyLegDiscountedBooking,
  type EmptyLegSourceJob,
} from "../shared/empty-legs-preview";
import { DEFAULT_EMPTY_RUN_SETTINGS, discountEmptyRunFare, normalizeEmptyRunSettings } from "../shared/empty-run-pricing";
import { getAirportLegFixedCostGbp } from "../shared/airport-fixed-costs";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";
import { lockedFeaturesCaption } from "../src/lib/locked-features-caption";
import { roadMilesEstimate } from "../shared/smart-conflict";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { SmartReturnParent } from "../shared/smart-return";
import {
  emptyLegSourceJobsFromBooking,
  emptyRunDiscountedBookingFromRecord,
} from "../workers/addresses/src/smart-ops-handlers";

const read = (file: string) => readFileSync(file, "utf8");

const HOME = { lat: 54.66598, lng: -5.97026 };
const BELFAST = { lat: 54.5964, lng: -5.9302 };
const DUB = { lat: 53.4264, lng: -6.2499 };
const BHD = { lat: 54.6181, lng: -5.8724 };
const ARMAGH = { lat: 54.3503, lng: -6.6528 };
const DERRY = { lat: 54.9966, lng: -7.3086 };
const SALOON = "Standard Saloon (1–4 passengers)";
const NOW = new Date("2026-12-11T12:00:00Z");
const settings = normalizeEmptyRunSettings({ ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: true });

function job(input: Partial<EmptyLegSourceJob> & Pick<EmptyLegSourceJob, "id" | "tripDate" | "tripTime">): EmptyLegSourceJob {
  return {
    pickupLabel: "Belfast City Hall",
    dropoffLabel: "Dublin Airport",
    pickup: BELFAST,
    dropoff: DUB,
    durationMinutes: 115,
    airportCode: "DUB",
    isFromAirport: false,
    vehicle: SALOON,
    legAmountGbp: 260,
    reference: input.id,
    ...input,
  };
}

function report(legs: EmptyLegSourceJob[], options: { discounted?: EmptyLegDiscountedBooking[]; from?: string; to?: string; off?: boolean } = {}) {
  return buildEmptyLegsPreviewReport({
    parents: [],
    liveConfig: DEFAULT_SMART_OPS_CONFIG,
    shadow: [],
    fromYmd: options.from ?? "2026-12-12",
    toYmd: options.to ?? "2026-12-31",
    now: NOW,
    base: HOME,
    legs,
    emptyRunSettings: options.off ? { ...settings, enabled: false } : settings,
    discountedBookings: options.discounted ?? [],
  });
}

// The three bookings the audit found in the live diary on 12 Dec 2026.
const dec12 = job({ id: "MAT-1201", tripDate: "2026-12-12", tripTime: "08:30" });
const dec14 = job({ id: "MAT-1202", tripDate: "2026-12-14", tripTime: "06:15" });
const dec15 = job({
  id: "MAT-1203",
  tripDate: "2026-12-15",
  tripTime: "09:00",
  pickupLabel: "Armagh area (BT60)",
  dropoffLabel: "George Best Belfast City Airport",
  pickup: ARMAGH,
  dropoff: BHD,
  durationMinutes: 60,
  airportCode: "BHD",
  isFromAirport: false,
  legAmountGbp: 150,
});

console.log("=== 1. The audit's live example: three bookings, three real empty journeys ===");
{
  const diary = report([dec12, dec14, dec15]);
  assert.equal(diary.mode, "diary");
  assert.equal(diary.opportunities.length, 3, "one real empty journey per booking, not two");
  const byId = new Map(diary.opportunities.map((item) => [item.id, item]));

  const home12 = byId.get("return:MAT-1201")!;
  assert.ok(home12, "Belfast → Dublin Airport: the empty journey is the drive home");
  assert.equal(home12.type, "post_dropoff_return");
  assert.equal(home12.opportunityDirectionLabel, "Dublin Airport → Home");
  assert.equal(home12.opportunityCorridor, "dublin_to_belfast");
  assert.equal(byId.has("positioning:MAT-1201"), false, "no pre-pickup leg for a pickup a few miles from home");
  assert.equal(home12.estimatedEmptyMiles, Math.round(roadMilesEstimate(HOME, DUB) * 10) / 10, "the distance is home to the drop-off");
  assert.equal(byId.has("positioning:MAT-1202"), false);
  assert.ok(byId.get("return:MAT-1202"));

  const out15 = byId.get("positioning:MAT-1203")!;
  assert.ok(out15, "Armagh → Belfast City Airport: the empty journey is the drive out to Armagh");
  assert.equal(out15.type, "pre_pickup_positioning");
  assert.equal(out15.opportunityDirectionLabel, "Home → Armagh area (BT60)", "direction is home to the pickup, not the booking's own");
  assert.equal(out15.estimatedEmptyMiles, Math.round(roadMilesEstimate(HOME, ARMAGH) * 10) / 10, "the distance is home to the pickup, not the booking's own");
  assert.equal(byId.has("return:MAT-1203"), false, "no return leg from an airport a few miles from home");

  // Totals count each real empty journey once.
  assert.equal(diary.totals.upcomingPotential, 3);
  assert.equal(diary.totals.postDropoffCount, 2);
  assert.equal(diary.totals.prePickupCount, 1);
  const expectedMiles = Math.round((roadMilesEstimate(HOME, DUB) * 2 + roadMilesEstimate(HOME, ARMAGH)) * 10) / 10;
  assert.ok(Math.abs(diary.totals.emptyMilesPotentiallyConvertible - expectedMiles) < 0.3, `${diary.totals.emptyMilesPotentiallyConvertible} vs ${expectedMiles}`);

  // The earlier behaviour for the same three bookings, for comparison: six rows, double the miles.
  const legacy = buildEmptyLegsPreviewReport({
    parents: [dec12, dec14, dec15].map((item) => ({ ...item, amountGbp: item.legAmountGbp ?? undefined }) as SmartReturnParent),
    liveConfig: DEFAULT_SMART_OPS_CONFIG,
    fromYmd: "2026-12-12",
    toYmd: "2026-12-31",
    now: NOW,
    longDistanceOnly: false,
  });
  assert.equal(legacy.mode, "legacy");
  assert.equal(legacy.opportunities.length, 6);
  assert.ok(legacy.totals.emptyMilesPotentiallyConvertible > diary.totals.emptyMilesPotentiallyConvertible * 1.5);
  console.log(`OK  3 rows (was ${legacy.opportunities.length}); ${diary.totals.emptyMilesPotentiallyConvertible} empty miles (was ${legacy.totals.emptyMilesPotentiallyConvertible})`);
}

console.log("\n=== 2. Fares follow the live Empty Run rule and are never above the normal fare ===");
{
  const diary = report([dec12, dec15]);
  const home12 = diary.opportunities.find((item) => item.id === "return:MAT-1201")!;
  // Estimate from the booking's own fare, as the reverse journey: Dublin Airport collection fee instead of the drop-off fee.
  const journey = 260 - getAirportLegFixedCostGbp("DUB", false);
  const reverseFixed = getAirportLegFixedCostGbp("DUB", true);
  const expected = discountEmptyRunFare(
    { amountGbp: journey + reverseFixed, journeyFareGbp: journey, airportFixedCostsGbp: reverseFixed, nightWeekendSurchargeGbp: 0 },
    settings,
  )!;
  assert.equal(home12.status, "preview_priced");
  assert.equal(home12.normalTotalFareGbp, journey + reverseFixed);
  assert.equal(home12.suggestedTotalFareGbp, expected.amountGbp, "the same 25% / £185 rule a customer price follows");
  assert.ok(home12.suggestedTotalFareGbp! < home12.normalTotalFareGbp!);
  assert.equal(home12.suggestedSavingGbp, home12.normalTotalFareGbp! - home12.suggestedTotalFareGbp!);
  assert.equal(home12.statusLabel, "Estimate only");
  assert.match(home12.notes, /25% off the journey fare, never below £185 in total/);

  // The audit's B10: £150 normal was shown with a £185 "suggested" fare.
  const out15 = diary.opportunities.find((item) => item.id === "positioning:MAT-1203")!;
  assert.equal(out15.status, "preview_ineligible");
  assert.equal(out15.reason, "EMPTY_RUN_AT_FLOOR");
  assert.equal(out15.suggestedTotalFareGbp, null, "the floor is never printed as an offer");
  assert.equal(out15.suggestedSavingGbp, null);
  assert.equal(out15.statusLabel, "No discount (£185 floor)");
  assert.match(out15.notes, /estimated standard fare \(£150\) is not above the £185 floor/);
  for (const item of diary.opportunities) {
    if (item.suggestedTotalFareGbp != null) assert.ok(item.suggestedTotalFareGbp <= item.normalTotalFareGbp!, item.id);
    assert.equal(item.pricingLive, false, "the table never prices anything");
    assert.equal(item.diary, true);
  }

  // No estimate is invented when the empty drive is not the booking's own journey in reverse.
  const dublinToDerry = job({ id: "MAT-1210", tripDate: "2026-12-20", tripTime: "10:00", pickupLabel: "Dublin Airport", dropoffLabel: "Derry", pickup: DUB, dropoff: DERRY, airportCode: "DUB", isFromAirport: true, legAmountGbp: 320 });
  const far = report([dublinToDerry]).opportunities;
  assert.equal(far.length, 2, "both ends are far from home: two real empty journeys");
  for (const item of far) {
    assert.equal(item.status, "unsupported_unpriced");
    assert.equal(item.statusLabel, "Priced when asked");
    assert.equal(item.normalTotalFareGbp, null);
    assert.equal(item.suggestedTotalFareGbp, null);
  }
  assert.deepEqual(far.map((item) => item.opportunityDirectionLabel).sort(), ["Derry → Home", "Home → Dublin Airport"]);

  // With the switch off the journeys are still listed, with no offer.
  const off = report([dec12], { off: true }).opportunities[0]!;
  assert.equal(off.status, "preview_ineligible");
  assert.equal(off.reason, "EMPTY_RUN_DISABLED");
  assert.equal(off.statusLabel, "Discount off");
  assert.equal(off.suggestedTotalFareGbp, null);
  assert.equal(off.liveReleaseOpen, false);
  console.log("OK  estimate = live rule; at-floor and unknown fares show no suggestion; switch off shows none");
}

console.log("\n=== 3. Two bookings that follow one another are not two empty journeys ===");
{
  const outbound = job({ id: "MAT-1301", tripDate: "2026-12-18", tripTime: "08:00" }); // drops at Dublin about 09:55
  const collectSoon = job({ id: "MAT-1302", tripDate: "2026-12-18", tripTime: "12:00", pickupLabel: "Dublin Airport", dropoffLabel: "Belfast City Hall", pickup: DUB, dropoff: BELFAST, isFromAirport: true });
  const linked = report([outbound, collectSoon]);
  assert.equal(linked.opportunities.length, 2);
  for (const item of linked.opportunities) {
    assert.equal(item.status, "linked", item.id);
    assert.equal(item.countedInTotals, false);
    assert.equal(item.suggestedTotalFareGbp, null);
    assert.match(item.statusLabel, /^Linked to MAT-130[12]$/);
    assert.match(item.notes, /^May not be an empty journey: /);
  }
  assert.equal(linked.opportunities.find((item) => item.id === "return:MAT-1301")!.linkedTo?.reference, "MAT-1302");
  assert.equal(linked.opportunities.find((item) => item.id === "positioning:MAT-1302")!.linkedTo?.reference, "MAT-1301");
  assert.equal(linked.totals.upcomingPotential, 0, "nothing is counted as empty");
  assert.equal(linked.totals.linkedCount, 2);
  assert.equal(linked.totals.emptyMilesPotentiallyConvertible, 0);

  // Far enough apart in time, the car is assumed to come home: both drives are empty journeys.
  const collectLate = { ...collectSoon, id: "MAT-1303", reference: "MAT-1303", tripTime: "18:30" };
  const apart = report([outbound, collectLate]);
  assert.ok(LINKED_BOOKINGS_MAX_GAP_MINUTES < 8 * 60);
  assert.equal(apart.opportunities.filter((item) => item.status !== "linked").length, 2);
  assert.equal(apart.totals.upcomingPotential, 2);
  // A different vehicle's booking never links.
  const minibusCollect = { ...collectSoon, id: "MAT-1304", reference: "MAT-1304", vehicle: "Minibus (5–7 passengers)" };
  assert.equal(report([outbound, minibusCollect]).totals.linkedCount, 0);
  console.log("OK  linked legs shown but not counted; a long gap or another vehicle is not linked");
}

console.log("\n=== 4. A leg sold at the Empty Run price is recorded as filled ===");
{
  const sold: EmptyLegDiscountedBooking = {
    reference: "MAT-1250",
    tripDate: "2026-12-12",
    tripTime: "11:30",
    routeLabel: "Dublin Airport → Belfast",
    paidGbp: 208,
    normalGbp: 274,
    savingGbp: 66,
    sourceBookingId: "MAT-1201",
    direction: "from_parent",
    channel: "website",
    recordedAt: "2026-12-10T09:00:00.000Z",
    sourceStillInDiary: null,
  };
  const diary = report([dec12, dec14], { discounted: [sold] });
  const filled = diary.opportunities.find((item) => item.id === "return:MAT-1201")!;
  assert.equal(filled.status, "filled");
  assert.equal(filled.countedInTotals, false);
  assert.equal(filled.statusLabel, "Filled by MAT-1250");
  assert.match(filled.notes, /Booking MAT-1250 paid £208 at the Empty Run price \(saved £66\)/);
  assert.deepEqual(filled.filledBy, { reference: "MAT-1250", paidGbp: 208, savingGbp: 66 });
  assert.equal(diary.opportunities.find((item) => item.id === "return:MAT-1202")!.status, "preview_priced", "other legs are unaffected");
  assert.equal(diary.totals.filledCount, 1);
  assert.equal(diary.totals.upcomingPotential, 1);
  assert.equal(diary.discountedBookings.length, 1);
  assert.equal(diary.discountedBookings[0]!.sourceStillInDiary, true);

  // The booking that created the empty journey is later cancelled: the customer's price stands, the owner is told.
  const afterCancel = report([{ ...dec12, cancelled: true }, dec14], { discounted: [sold] });
  assert.equal(afterCancel.opportunities.some((item) => item.parentBookingId === "MAT-1201"), false, "a cancelled booking creates no empty journey");
  assert.equal(afterCancel.discountedBookings[0]!.sourceStillInDiary, false);
  // Only bookings in the chosen dates are listed.
  assert.equal(report([dec12], { discounted: [sold], from: "2026-12-13" }).discountedBookings.length, 0);
  const csv = emptyLegsPreviewCsv(diary);
  assert.match(csv.split("\n")[0]!, /countedInTotals,filledByReference,filledPaidGbp,filledSavingGbp,linkedToReference$/);
  assert.match(csv, /MAT-1250/);
  console.log("OK  filled leg not counted; discounted booking listed; cancelled source flagged");
}

console.log("\n=== 5. Booking records: every leg, real fares only, and the Empty Run record ===");
{
  const base = {
    paymentReference: "pay_return_1",
    customerReference: "MAT-1400",
    amount: 494,
    currency: "GBP",
    amountPaidLabel: "£494.00",
    customerName: "Isolated",
    customerEmail: "isolated@example.invalid",
    mobileNumber: "07700900000",
    tripLabel: "Airport drop-off",
    pickupLabel: "Belfast City Hall",
    dropoffLabel: "Dublin Airport",
    returnJourney: true,
    tripDate: "2026-12-20",
    tripTime: "08:00",
    returnDate: "2026-12-27",
    returnTime: "15:00",
    passengers: 2,
    suitcases: 2,
    vehicle: SALOON,
    isAirportTrip: true,
    airportCode: "DUB",
    isFromAirport: false,
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: "2026-12-01T10:00:00.000Z",
    pickupLat: BELFAST.lat,
    pickupLng: BELFAST.lng,
    dropoffLat: DUB.lat,
    dropoffLng: DUB.lng,
    routeDurationMinutes: 115,
  } as unknown as PaidBookingRecord;

  const withoutLegFares = emptyLegSourceJobsFromBooking(base);
  assert.deepEqual(withoutLegFares.map((item) => item.id), ["pay_return_1", "pay_return_1:return"], "both legs of a return booking are in the diary");
  assert.deepEqual(withoutLegFares.map((item) => item.legAmountGbp), [null, null], "a 50/50 split is never invented");
  assert.deepEqual(withoutLegFares.map((item) => item.reference), ["MAT-1400", "MAT-1400"]);
  const withLegFares = emptyLegSourceJobsFromBooking({ ...base, outboundFare: 240, returnFare: 254 } as PaidBookingRecord);
  assert.deepEqual(withLegFares.map((item) => item.legAmountGbp), [240, 254]);
  const oneWay = emptyLegSourceJobsFromBooking({ ...base, returnJourney: false, amount: 260 } as PaidBookingRecord);
  assert.deepEqual(oneWay.map((item) => item.legAmountGbp), [260]);

  const rows = report(withoutLegFares, { from: "2026-12-20" }).opportunities;
  assert.deepEqual(rows.map((item) => `${item.id}|${item.opportunityDirectionLabel}|${item.status}`), [
    "return:pay_return_1|Dublin Airport → Home|unsupported_unpriced",
    "positioning:pay_return_1:return|Home → Dublin Airport|unsupported_unpriced",
  ]);
  const priced = report(withLegFares, { from: "2026-12-20" }).opportunities;
  assert.ok(priced.every((item) => item.status === "preview_priced"));

  assert.equal(emptyRunDiscountedBookingFromRecord(base), null, "an ordinary booking is not listed");
  const discounted = emptyRunDiscountedBookingFromRecord({
    ...base,
    returnJourney: false,
    amount: 208,
    emptyRunSavingGbp: 66,
    emptyRunNormalAmountGbp: 274,
    emptyRunSourceBookingId: "MAT-1201",
    emptyRunDirection: "from_parent",
    emptyRunChannel: "quote_link",
    emptyRunRecordedAt: "2026-12-10T09:00:00.000Z",
  } as PaidBookingRecord);
  assert.deepEqual(discounted, {
    reference: "MAT-1400",
    tripDate: "2026-12-20",
    tripTime: "08:00",
    routeLabel: "Belfast City Hall → Dublin Airport",
    paidGbp: 208,
    normalGbp: 274,
    savingGbp: 66,
    sourceBookingId: "MAT-1201",
    direction: "from_parent",
    channel: "quote_link",
    recordedAt: "2026-12-10T09:00:00.000Z",
    sourceStillInDiary: null,
  });
  assert.equal(
    emptyRunDiscountedBookingFromRecord({ ...base, emptyRunSavingGbp: 66, emptyRunNormalAmountGbp: 274, operationalStatus: "cancelled" } as PaidBookingRecord),
    null,
    "a cancelled discounted booking is not listed",
  );
  console.log("OK  return legs listed separately, no invented fares, discounted bookings read from the record");
}

console.log("\n=== 6. Privacy, wiring and wording ===");
{
  const diary = report([dec12, dec14, dec15]);
  const text = JSON.stringify(diary);
  for (const banned of [String(HOME.lat), String(HOME.lng), "Glen Manor", "BT36"]) {
    assert.equal(text.includes(banned), false, `the operating base (${banned}) is never in the report`);
  }
  assert.deepEqual(diary.liveEmptyRun, { enabled: true, maxDiscountPercent: 25, minFareGbp: 185, minEmptyLegMiles: 40, arrivalBufferMinutes: 60, maxIdleMinutes: 180 });

  const handlers = read("workers/addresses/src/smart-ops-handlers.ts");
  assert.match(handlers, /base: OPERATING_BASE,/, "the dashboard report is built in diary mode");
  assert.match(handlers, /legs: bookings\.flatMap\(emptyLegSourceJobsFromBooking\)/);
  assert.match(handlers, /discountsActive:\s*false/, "the table still never switches a discount on");
  assert.doesNotMatch(read("shared/empty-legs-preview.ts"), /operating-base/, "the shared report never imports the base");

  const panel = read("src/components/OwnerEmptyLegsPanel.tsx");
  assert.match(panel, /data-empty-run-bookings/, "bookings paid at an Empty Run price are listed");
  assert.match(panel, /data-empty-legs-not-counted/);
  assert.match(panel, /Smart Return stays OFF/);
  assert.match(panel, /Activate Smart Return \(locked\)/, "the locks are unchanged");
  // The audit's B11: captions said the live features "stay OFF".
  const availability = read("src/components/OwnerSmartAvailabilityPanel.tsx");
  assert.doesNotMatch(availability, /Customer Smart Availability, Alternative Times, Smart Return/);
  assert.match(availability, /\{lockedFeaturesCaption\(config\.flags\)\}/, "the caption is read from the saved switches");
  // As the switches stand in production today, and with everything off.
  const flags = DEFAULT_SMART_OPS_CONFIG.flags;
  assert.equal(
    lockedFeaturesCaption({ ...flags, smartAvailability: true, alternativeTimeSuggestions: true, smartReturnPricing: false, returnCorridorMatching: false, backupDriverCapacity: false, shadowMode: true }),
    "On: Smart Availability, Alternative Times, Shadow test mode. Off: Smart Return, corridor matching, backup capacity.",
  );
  assert.equal(
    lockedFeaturesCaption({ ...flags, smartAvailability: false, alternativeTimeSuggestions: false, smartReturnPricing: false, returnCorridorMatching: false, backupDriverCapacity: false, shadowMode: false }),
    "Off: Smart Availability, Alternative Times, Smart Return, corridor matching, backup capacity, Shadow test mode.",
  );
  assert.doesNotMatch(read("src/components/OwnerDashboardToolSwitcher.tsx"), /discounts stay OFF/);
  // On the light phone design the panel's amber text is dark enough to read.
  assert.match(read("src/app/globals.css"), /html\[data-mobile-light\] \[data-owner-empty-legs\] :is\(\.text-amber-50, \.text-amber-100/);
  assert.match(panel, /data-owner-empty-legs/);
  console.log("OK  no base in the report; dashboard wired to diary mode; captions match what is live");
}

console.log("\nAll Phase 0 Empty Legs diary checks passed.");
