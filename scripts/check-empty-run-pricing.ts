/**
 * Empty Run discount: Sunday 15 Nov 2026 scenario.
 * Confirmed job: Dublin Airport pickup 17:30 (driver leaves Belfast ~14:00).
 */
import assert from "node:assert/strict";
import {
  DEFAULT_EMPTY_RUN_SETTINGS,
  evaluateEmptyRunDiscount,
  normalizeEmptyRunSettings,
  type EmptyRunRequest,
} from "../shared/empty-run-pricing";
import { coordsFromPlaceLabel, evaluateSmartAvailability, occupiedJobsFromPaidBooking, type SmartOccupiedJob } from "../shared/smart-conflict";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";

const BASE = { lat: 54.66598, lng: -5.97026 }; // Glengormley
const BELFAST_CITY = { lat: 54.5973, lng: -5.9301 };
const DUBLIN_AIRPORT = { lat: 53.4264, lng: -6.2499 };
const NOW = new Date("2026-11-13T00:10:00Z");
const on = normalizeEmptyRunSettings({ ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: true });

const sundayDublinPickup: SmartOccupiedJob = {
  id: "MAT-SUNDAY-DUB",
  pickupLabel: "Dublin Airport",
  dropoffLabel: "Belfast",
  pickup: DUBLIN_AIRPORT,
  dropoff: BELFAST_CITY,
  tripDate: "2026-11-15",
  tripTime: "17:30",
  durationMinutes: 120,
  airportCode: "DUB",
  isFromAirport: true,
  vehicle: "Standard Saloon (1–4 passengers)",
};

const fare = { amountGbp: 236, journeyFareGbp: 226, airportFixedCostsGbp: 10, nightWeekendSurchargeGbp: 20 };

function req(time: string, extra: Partial<EmptyRunRequest> = {}): EmptyRunRequest {
  return {
    pickupLabel: "Belfast City Hall",
    dropoffLabel: "Dublin Airport",
    pickup: BELFAST_CITY,
    dropoff: DUBLIN_AIRPORT,
    airportCode: "DUB",
    fromAirport: false,
    tripDate: "2026-11-15",
    tripTime: time,
    durationMinutes: 115,
    returnJourney: false,
    vehicle: "Standard Saloon (1–4 passengers)",
    ...extra,
  };
}

const run = (r: EmptyRunRequest, settings = on, occupied = [sundayDublinPickup]) =>
  evaluateEmptyRunDiscount({ request: r, fare, occupied, base: BASE, settings, now: NOW });

// ON by default; the owner switch OFF → nothing changes.
assert.equal(DEFAULT_EMPTY_RUN_SETTINGS.enabled, true);
assert.equal(run(req("14:00"), normalizeEmptyRunSettings({ ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: false })).reason, "EMPTY_RUN_DISABLED");
// A stored "OFF" from the dashboard must stay off.
assert.equal(normalizeEmptyRunSettings({ enabled: false }).enabled, false);

// 14:00 Belfast → Dublin Airport arrives ~15:55, 95 min before the 17:30 pickup → discounted.
const at14 = run(req("14:00"));
assert.equal(at14.applied, true, JSON.stringify(at14));
assert.equal(at14.fare!.amountGbp, 185); // 25% off would be £180, so the £185 floor applies
console.log("14:00 →", at14.fare, "saving", at14.savingGbp);

// 16:00 (customer's preferred) → normal price, plus a cheaper earlier time offered.
const at16 = run(req("16:00"));
assert.equal(at16.applied, false);
assert.equal(at16.reason, "EMPTY_RUN_OFFER_OTHER_TIME");
assert.equal(at16.offer!.direction, "earlier");
assert.equal(at16.offer!.tripTime, "14:30"); // 17:30 − 60 min buffer − 115 min drive, to the quarter hour
console.log("16:00 → offer", at16.offer);

// 10:00 is too early (would wait > 3h at Dublin) → offer a later time.
const at10 = run(req("10:00"));
assert.equal(at10.reason, "EMPTY_RUN_OFFER_OTHER_TIME");
assert.equal(at10.offer!.direction, "later");
console.log("10:00 → offer", at10.offer);

// Wrong direction, return journeys, other days, far-away pickups, other diary → no discount.
assert.equal(run(req("14:00", { pickupLabel: "Dublin Airport", dropoffLabel: "Belfast", pickup: DUBLIN_AIRPORT, dropoff: BELFAST_CITY, fromAirport: true })).reason, "EMPTY_RUN_NO_MATCH");
assert.equal(run(req("14:00", { returnJourney: true })).reason, "EMPTY_RUN_RETURN_JOURNEY");
assert.equal(run(req("14:00", { tripDate: "2026-11-16" })).reason, "EMPTY_RUN_NO_MATCH");
assert.equal(run(req("14:00", { pickupLabel: "Derry", pickup: { lat: 54.9966, lng: -7.3086 } })).reason, "EMPTY_RUN_NO_MATCH");
assert.equal(run(req("14:00", { vehicle: "Executive Saloon (1–4 passengers)" })).reason, "EMPTY_RUN_NO_MATCH");
// Mid-corridor passenger journeys can fill part of a Belfast → Dublin approach.
const NEWRY = { lat: 54.178, lng: -6.3375 };
const newryToDublin = req("14:30", { pickupLabel: "Newry", pickup: NEWRY, durationMinutes: 90 });
assert.equal(run(newryToDublin).applied, true);

// A Belfast → Dublin parent also creates a return leg after its drop-off.
const outboundToDublin: SmartOccupiedJob = {
  ...sundayDublinPickup,
  id: "MAT-BELFAST-DUBLIN",
  pickupLabel: "Belfast City Hall",
  dropoffLabel: "Dublin Airport",
  pickup: BELFAST_CITY,
  dropoff: DUBLIN_AIRPORT,
  tripTime: "10:00",
  durationMinutes: 120,
  airportCode: "DUB",
  isFromAirport: false,
};
const dublinToBelfast = req("12:30", {
  pickupLabel: "Dublin Airport",
  dropoffLabel: "Belfast City Hall",
  pickup: DUBLIN_AIRPORT,
  dropoff: BELFAST_CITY,
  fromAirport: true,
  durationMinutes: 120,
});
const postRun = evaluateEmptyRunDiscount({ request: dublinToBelfast, fare, occupied: [outboundToDublin], base: BASE, settings: on, now: NOW });
assert.equal(postRun.applied, true, JSON.stringify(postRun));
assert.equal(postRun.parentJobId, outboundToDublin.id);

// Old bookings may only have route endpoints. The diary estimates their drive.
const overnightParent = { ...outboundToDublin, tripTime: "01:00", durationMinutes: 0 };
const standardFare = { amountGbp: 274, journeyFareGbp: 265, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 0 };
function reverseQuote(time: string, available = (_date: string, _time: string) => true) {
  return evaluateEmptyRunDiscount({
    request: { ...dublinToBelfast, tripTime: time }, occupied: [overnightParent],
    base: BASE, settings: on, now: NOW, fare: standardFare, isTimeAvailable: available,
  });
}
assert.equal(reverseQuote("05:00").fare?.amountGbp, 208);
assert.equal(reverseQuote("05:00").fare?.airportFixedCostsGbp, 9);
assert.equal(reverseQuote("05:00").savingGbp, 66);
// Airport collection: the time is the flight arrival time, so no other time is ever
// suggested, earlier or later (Phase 0). The discount at a time that fits is unchanged.
const nearReturn = reverseQuote("06:30");
assert.equal(nearReturn.applied, false);
assert.equal(nearReturn.offer, undefined, "no earlier time is suggested for an airport collection");
assert.equal(nearReturn.reason, "EMPTY_RUN_NO_MATCH");
assert.equal(reverseQuote("05:00", () => false).reason, "EMPTY_RUN_NO_MATCH");

const diaryAvailable = (tripDate: string, tripTime: string) => evaluateSmartAvailability({
  requested: { ...dublinToBelfast, tripDate, tripTime, isFromAirport: true },
  occupied: [overnightParent], config: DEFAULT_SMART_OPS_CONFIG, now: NOW,
}).available;
assert.equal(reverseQuote("05:30", diaryAvailable).fare?.amountGbp, 208);
assert.equal(reverseQuote("05:00", diaryAvailable).offer, undefined, "no later time is suggested for an airport collection");
assert.equal(reverseQuote("06:30", diaryAvailable).offer, undefined);

// A late Friday drop-off can fill a Saturday return after midnight (a pickup beside the
// airport that is not the airport itself, so another time may be suggested).
const fridayParent = { ...outboundToDublin, tripDate: "2027-05-21", tripTime: "21:30", durationMinutes: 165 };
const overnightQuote = (tripDate: string, tripTime: string, available = true, pickupLabel = "Swords, Co. Dublin") =>
  evaluateEmptyRunDiscount({
    request: { ...dublinToBelfast, pickupLabel, airportCode: null, fromAirport: false, tripDate, tripTime },
    occupied: [fridayParent], base: BASE, settings: on, now: NOW, fare: standardFare,
    isTimeAvailable: () => available,
  });
const nextDayOffer = overnightQuote("2027-05-21", "22:00").offer;
assert.ok(nextDayOffer);
assert.equal(nextDayOffer.direction, "later");
assert.equal(nextDayOffer.tripDate, "2027-05-22");
assert.equal(nextDayOffer.tripTime, "00:15");
assert.equal(overnightQuote(nextDayOffer.tripDate, nextDayOffer.tripTime).fare?.amountGbp, nextDayOffer.estimatedAmountGbp);
assert.equal(overnightQuote("2027-05-21", "22:00", false).reason, "EMPTY_RUN_NO_MATCH");
assert.equal(overnightQuote("2027-05-23", "00:15").reason, "EMPTY_RUN_NO_MATCH");
// The same journey from the airport itself is a collection: no other time is suggested,
// even when the caller did not flag it as an airport pickup.
assert.equal(overnightQuote("2027-05-21", "22:00", true, "Dublin Airport").offer, undefined);

// Historic street-address bookings may have neither map pins nor a stored ETA.
const cityJobs = occupiedJobsFromPaidBooking({
  id: "city-return", tripDate: fridayParent.tripDate, tripTime: "21:30",
  pickupLabel: "City Hall, Belfast", dropoffLabel: "Example Street, Dublin, Ireland",
  vehicle: fridayParent.vehicle,
});
const cityReturn = { ...dublinToBelfast, pickupLabel: "Dublin, Ireland", airportCode: null,
  pickup: null, fromAirport: false, tripDate: fridayParent.tripDate, tripTime: "22:00" };
const citySlotAvailable = (tripDate: string, tripTime: string) => evaluateSmartAvailability({
  requested: { ...cityReturn, tripDate, tripTime }, occupied: cityJobs,
  config: DEFAULT_SMART_OPS_CONFIG, now: NOW,
}).available;
const cityQuote = (tripDate: string, tripTime: string) => evaluateEmptyRunDiscount({
  request: { ...cityReturn, tripDate, tripTime }, occupied: cityJobs, base: BASE,
  settings: on, fare: standardFare, now: NOW, isTimeAvailable: citySlotAvailable,
});
assert.equal(citySlotAvailable(cityReturn.tripDate, "22:00"), false);
const cityOffer = cityQuote(cityReturn.tripDate, "22:00").offer;
assert.ok(cityOffer);
assert.equal(cityOffer.tripDate, "2027-05-22");
assert.ok(citySlotAvailable(cityOffer.tripDate, cityOffer.tripTime));
assert.equal(cityQuote(cityOffer.tripDate, cityOffer.tripTime).fare?.amountGbp, cityOffer.estimatedAmountGbp);
assert.equal(coordsFromPlaceLabel("Example Street, Skerries, Co. Dublin, Ireland"), null);
assert.deepEqual(coordsFromPlaceLabel("Dublin Road, Belfast"), coordsFromPlaceLabel("Belfast"));

// Cancelled parent → no discount.
assert.equal(run(req("14:00"), on, [{ ...sundayDublinPickup, cancelled: true }]).reason, "EMPTY_RUN_NO_MATCH");
// Cheap fare already at/below the floor → no discount.
assert.equal(evaluateEmptyRunDiscount({ request: req("14:00"), fare: { amountGbp: 180, journeyFareGbp: 170, airportFixedCostsGbp: 10, nightWeekendSurchargeGbp: 0 }, occupied: [sundayDublinPickup], base: BASE, settings: on, now: NOW }).reason, "EMPTY_RUN_AT_FLOOR");
// Dublin city drop near the airport still counts (within 10 road miles).
assert.equal(run(req("14:00", { dropoffLabel: "Swords", dropoff: { lat: 53.4597, lng: -6.2181 }, airportCode: null })).applied, true);

// With the real Smart Availability engine: only bookable times are discounted or offered.
const bookable = (r: EmptyRunRequest) => (tripDate: string, tripTime: string) =>
  evaluateSmartAvailability({
    requested: { ...r, tripDate, tripTime } as never,
    occupied: [sundayDublinPickup],
    config: DEFAULT_SMART_OPS_CONFIG,
    now: NOW,
  }).available;
const withAvail = (r: EmptyRunRequest) =>
  evaluateEmptyRunDiscount({ request: r, fare, occupied: [sundayDublinPickup], base: BASE, settings: on, now: NOW, isTimeAvailable: bookable(r) });
assert.equal(withAvail(req("14:00")).applied, true);
const real16 = withAvail(req("16:00"));
assert.equal(real16.reason, "EMPTY_RUN_OFFER_OTHER_TIME");
assert.ok(bookable(req("16:00"))(real16.offer!.tripDate, real16.offer!.tripTime), "offered time must be bookable");
console.log("16:00 with Smart Availability → offer", real16.offer);
const real10 = withAvail(req("10:00"));
assert.equal(real10.offer!.direction, "later");
console.log("10:00 with Smart Availability → offer", real10.offer);

// Airport to airport: George Best Belfast City → Dublin Airport counts.
const BHD = { lat: 54.6181, lng: -5.8725 };
assert.equal(run(req("14:00", { pickupLabel: "George Best Belfast City Airport", pickup: BHD })).applied, true);
// Airport pickup times are landing times: allow the 60 minutes' free waiting.
// Landing 14:30 + 60 min wait + 115 min drive = 17:25, too late for 17:30. A passenger
// cannot land earlier, so no other time is suggested (Phase 0); the fare stays normal.
const bhd1430 = run(req("14:30", { pickupLabel: "George Best Belfast City Airport", pickup: BHD, fromAirport: true, airportCode: "BHD" }));
assert.equal(bhd1430.applied, false);
assert.equal(bhd1430.offer, undefined, "an arriving passenger is never told to travel earlier");
assert.equal(bhd1430.reason, "EMPTY_RUN_NO_MATCH");
assert.equal(run(req("13:30", { pickupLabel: "George Best Belfast City Airport", pickup: BHD, fromAirport: true, airportCode: "BHD" })).applied, true);
// Belfast International too.
assert.equal(run(req("14:00", { pickupLabel: "Belfast International Airport", pickup: { lat: 54.6575, lng: -6.2158 } })).applied, true);

console.log("empty-run pricing: all checks passed");
