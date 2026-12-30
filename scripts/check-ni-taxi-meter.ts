/**
 * Northern Ireland maximum-meter estimate (issue #1390).
 *
 *   npm run test:safe -- scripts/check-ni-taxi-meter.ts
 *
 * Checks the tariff against the published Schedule and fare card, every boundary of every rate in
 * Northern Ireland local time, and the estimate for one journey and for a whole quotation.
 * Fictional journeys only. Public landmarks are used for the owner's acceptance example.
 */
import assert from "node:assert/strict";
import {
  NI_METER_DEFAULT_HIGH_DELAY_MINUTES,
  NI_METER_MAX_COLLECTION_ALLOWANCE_MINUTES,
  NI_METER_MAX_DELAY_MINUTES,
  NI_METER_MAX_ROUTE_MILES,
  NI_METER_MAX_ROUTE_MINUTES,
  NI_METER_RATES,
  NI_TAXI_METER_REFERENCE,
  buildNiMeterComparison,
  estimateNiMeterLeg,
  isFestiveComparisonDate,
  kmToDeciYards,
  milesToDeciYards,
  niMeterFarePence,
  niMeterRange,
  niMeterRateAt,
  type NiMeterLegEstimate,
  type NiMeterLegInput,
  type NiMeterRateId,
} from "../shared/ni-taxi-meter";

function check(name: string, run: () => void) {
  run();
  console.log(`OK  ${name}`);
}

const RATES: NiMeterRateId[] = [1, 2, 3, 4];
const hm = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const rateAt = (date: string, time: string) => niMeterRateAt(date, hm(time));
const one = (date: string, time: string) => {
  const at = rateAt(date, time);
  assert.equal(at.rates.length, 1, `${date} ${time}: ${JSON.stringify(at)}`);
  return at.rates[0];
};
function ok(leg: NiMeterLegEstimate) {
  assert.equal(leg.ok, true, JSON.stringify(leg));
  return leg as Extract<NiMeterLegEstimate, { ok: true }>;
}

check("the tariff is the published Schedule (S.R. 2015/394, Part 1 as substituted by S.R. 2023/185)", () => {
  const expected = {
    1: [320, 7919, 193, 1890, 46],
    2: [400, 8005, 194, 1733, 42],
    3: [500, 8100, 196, 1733, 42],
    4: [580, 8221, 178, 971, 21],
  } as const;
  for (const id of RATES) {
    const rate = NI_METER_RATES[id];
    assert.deepEqual([rate.initialFarePence, rate.initialDeciYards, rate.initialSeconds, rate.incrementDeciYards, rate.incrementSeconds], expected[id], `Rate ${id}`);
    assert.equal(rate.incrementPence, 20);
  }
  assert.match(NI_TAXI_METER_REFERENCE.version, /2015-394.*2023\/185/);
  assert.equal(NI_TAXI_METER_REFERENCE.checkedOn, "2026-12-29");
  assert.ok(NI_TAXI_METER_REFERENCE.sources.every((url) => /^https:\/\/www\.(legislation\.gov\.uk|nidirect\.gov\.uk)\//.test(url)));
});

check("the fare card's figures follow from the Schedule: first mile and each extra mile", () => {
  const firstMile = { 1: 440, 2: 520, 3: 620, 4: 780 } as const;
  const extraMile = { 1: 186, 2: 203, 3: 203, 4: 360 } as const; // pence, as printed on the card
  for (const id of RATES) {
    assert.equal(niMeterFarePence(id, milesToDeciYards(1)), firstMile[id], `Rate ${id} first mile`);
    // Over 50 further miles the average extra mile is the card's figure to within 3p (the card rounds).
    const perMile = (niMeterFarePence(id, milesToDeciYards(51)) - firstMile[id]) / 50;
    assert.ok(Math.abs(perMile - extraMile[id]) <= 3, `Rate ${id} extra mile ${perMile}`);
  }
});

check("short journeys cost the initial fare, not the first-mile figure; 20p for each increment or part of one", () => {
  for (const id of RATES) {
    const rate = NI_METER_RATES[id];
    assert.equal(niMeterFarePence(id, 0), rate.initialFarePence, "no distance: the initial fare");
    assert.equal(niMeterFarePence(id, rate.initialDeciYards), rate.initialFarePence, "exactly the initial distance");
    assert.equal(niMeterFarePence(id, rate.initialDeciYards + 1), rate.initialFarePence + 20, "a tenth of a yard further: one increment");
    assert.equal(niMeterFarePence(id, rate.initialDeciYards + rate.incrementDeciYards), rate.initialFarePence + 20, "exactly one increment");
    assert.equal(niMeterFarePence(id, rate.initialDeciYards + rate.incrementDeciYards + 1), rate.initialFarePence + 40);
  }
  assert.equal(niMeterFarePence(1, milesToDeciYards(0.3)), 320, "0.3 miles at Rate 1 is inside the initial distance");
});

check("waiting time: 20p per increment of time or part of one, never counted twice with distance", () => {
  for (const id of RATES) {
    const rate = NI_METER_RATES[id];
    const threeIncrements = rate.initialDeciYards + 3 * rate.incrementDeciYards;
    const base = rate.initialFarePence + 60;
    assert.equal(niMeterFarePence(id, threeIncrements, 0), base);
    assert.equal(niMeterFarePence(id, threeIncrements, 1), base + 20, "one second of waiting starts an increment");
    assert.equal(niMeterFarePence(id, threeIncrements, rate.incrementSeconds), base + 20, "a full increment of time");
    assert.equal(niMeterFarePence(id, threeIncrements, rate.incrementSeconds + 1), base + 40);
    // Half an increment of distance and a little under half of time share ONE increment, not two.
    const half = rate.initialDeciYards + Math.floor(rate.incrementDeciYards / 2);
    assert.equal(niMeterFarePence(id, half, Math.floor(rate.incrementSeconds * 0.4)), rate.initialFarePence + 20);
    // Fifteen minutes stationary on a long journey: 900 seconds of increments, to within one.
    const long = milesToDeciYards(20);
    const added = niMeterFarePence(id, long, 900) - niMeterFarePence(id, long, 0);
    assert.ok(Math.abs(added / 20 - 900 / rate.incrementSeconds) <= 1, `Rate ${id}: ${added}p for 15 minutes`);
  }
  // A journey shorter than the initial distance still has the unused part of the initial allowance for waiting.
  const rate = NI_METER_RATES[1];
  const halfInitial = Math.floor(rate.initialDeciYards / 2);
  assert.equal(niMeterFarePence(1, halfInitial, 90), 320, "half the distance used, so about 96 seconds of allowance remain");
  assert.equal(niMeterFarePence(1, halfInitial, 100), 340);
  assert.equal(niMeterFarePence(1, 0, 193), 320, "the whole initial time");
  assert.equal(niMeterFarePence(1, 0, 194), 340);
});

check("a higher rate never gives a lower fare, for any distance or wait", () => {
  for (let tenths = 0; tenths <= 1500; tenths += 7) {
    for (const wait of [0, 60, 900, 1800]) {
      const fares = RATES.map((id) => niMeterFarePence(id, milesToDeciYards(tenths / 10), wait));
      assert.ok(fares[0]! <= fares[1]! && fares[1]! <= fares[2]! && fares[2]! <= fares[3]!, `${tenths / 10} miles, ${wait}s: ${fares.join(", ")}`);
    }
  }
  assert.equal(kmToDeciYards(1.609344), milesToDeciYards(1), "a mile is a mile in either unit");
});

check("ordinary week: every boundary, with 06:00 the day rate and 20:00 the night or weekend rate", () => {
  // 11 to 17 January 2027: an ordinary Monday to Sunday.
  const [mon, tue, wed, thu, fri, sat, sun, nextMon] = ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15", "2027-01-16", "2027-01-17", "2027-01-18"];
  assert.equal(one(mon, "05:59"), 3, "the weekend rate runs to Monday 6am");
  assert.equal(one(mon, "06:00"), 1);
  assert.equal(one(mon, "19:59"), 1);
  assert.equal(one(mon, "20:00"), 2);
  for (const day of [tue, wed, thu]) {
    assert.equal(one(day, "00:00"), 2);
    assert.equal(one(day, "05:59"), 2);
    assert.equal(one(day, "06:00"), 1);
    assert.equal(one(day, "12:00"), 1);
    assert.equal(one(day, "19:59"), 1);
    assert.equal(one(day, "20:00"), 2);
    assert.equal(one(day, "23:59"), 2);
  }
  assert.equal(one(fri, "05:59"), 2, "Thursday night runs to Friday 6am");
  assert.equal(one(fri, "06:00"), 1);
  assert.equal(one(fri, "19:59"), 1);
  assert.equal(one(fri, "20:00"), 3, "Friday 8pm: the weekend rate");
  for (const day of [sat, sun]) for (const time of ["00:00", "05:59", "06:00", "12:00", "20:00", "23:59"]) assert.equal(one(day, time), 3);
  assert.equal(one(nextMon, "05:59"), 3);
  assert.equal(one(nextMon, "06:00"), 1);
});

check("Rate 4 only inside its published hours: 24 Dec 2pm to 27 Dec 6am, 31 Dec 8pm to the end of 1 Jan", () => {
  // 2026: 24 Dec is a Thursday, 27 Dec a Sunday, 31 Dec a Thursday, 1 Jan 2027 a Friday.
  assert.equal(one("2026-12-24", "09:00"), 1, "Christmas Eve morning is the ordinary weekday rate");
  assert.equal(one("2026-12-24", "13:59"), 1);
  assert.equal(one("2026-12-24", "14:00"), 4);
  assert.equal(one("2026-12-25", "00:00"), 4);
  assert.equal(one("2026-12-25", "12:00"), 4);
  assert.equal(one("2026-12-26", "23:59"), 4);
  assert.equal(one("2026-12-27", "05:59"), 4);
  assert.equal(one("2026-12-27", "06:00"), 3, "27 Dec 2026 is a Sunday: the weekend rate after 6am");
  assert.equal(one("2026-12-31", "10:00"), 1, "New Year's Eve daytime is the ordinary weekday rate");
  assert.equal(one("2026-12-31", "19:59"), 1);
  assert.equal(one("2026-12-31", "20:00"), 4);
  assert.equal(one("2027-01-01", "00:00"), 4);
  assert.equal(one("2027-01-01", "23:59"), 4);
  assert.equal(one("2027-01-02", "00:00"), 3, "2 Jan 2027 is a Saturday");
  // When Christmas Eve falls on a Sunday (2028), the morning is the weekend rate, not Rate 4.
  assert.equal(one("2028-12-24", "10:00"), 3);
  assert.equal(one("2028-12-24", "14:00"), 4);
  // A weekday 2 January: the early hours follow New Year's Day, whose bank-holiday treatment is unverified.
  assert.deepEqual(rateAt("2026-01-02", "03:00"), { rates: [2, 3], specialDayUnverified: true });
  assert.equal(one("2026-01-02", "06:00"), 1);
});

check("specified days named in the Schedule: Rate 3 from 8pm the day before to 6am the day after", () => {
  // 2027: St Patrick's Day Wed 17 Mar; Good Friday 26 Mar; Easter Monday 29 Mar; May Day 3 May;
  // Spring Bank Holiday 31 May; 12 July is a Monday; Summer Bank Holiday 30 Aug.
  for (const day of ["2027-03-17", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-07-12", "2027-08-30"]) {
    for (const time of ["00:00", "06:00", "12:00", "19:59", "20:00", "23:59"]) assert.equal(one(day, time), 3, `${day} ${time}`);
  }
  assert.equal(one("2027-03-16", "19:59"), 1, "Tuesday before St Patrick's Day, 7.59pm");
  assert.equal(one("2027-03-16", "20:00"), 3, "8pm the day before");
  assert.equal(one("2027-03-18", "05:59"), 3, "until 6am the day after");
  assert.equal(one("2027-03-18", "06:00"), 1);
  assert.equal(one("2027-03-25", "20:00"), 3, "Thursday 8pm before Good Friday");
  assert.equal(one("2027-03-30", "05:59"), 3, "Tuesday after Easter Monday, before 6am");
  assert.equal(one("2027-03-30", "06:00"), 1);
  assert.equal(one("2027-08-31", "05:59"), 3);
  assert.equal(one("2027-08-31", "06:00"), 1);
});

check("bank holidays the Schedule does not name: both rates are covered, the higher one is never assumed", () => {
  // Monday 28 Dec 2026 is the substitute day for Boxing Day (Saturday 26 Dec).
  assert.deepEqual(rateAt("2026-12-28", "10:00"), { rates: [1, 3], specialDayUnverified: true });
  assert.deepEqual(rateAt("2026-12-28", "21:00"), { rates: [2, 3], specialDayUnverified: true });
  assert.deepEqual(rateAt("2026-12-29", "05:00"), { rates: [2, 3], specialDayUnverified: true }, "until 6am the day after");
  assert.equal(one("2026-12-29", "06:00"), 1);
  // 12 July 2026 is a Sunday; Monday 13 July is its substitute day.
  assert.equal(one("2026-07-12", "12:00"), 3);
  assert.deepEqual(rateAt("2026-07-13", "12:00"), { rates: [1, 3], specialDayUnverified: true });
  // An ordinary day is never unverified.
  assert.deepEqual(rateAt("2027-02-10", "12:00"), { rates: [1], specialDayUnverified: false });
});

// ---------------------------------------------------------------------------
// One journey
// ---------------------------------------------------------------------------

const NI_LEG: NiMeterLegInput = {
  leg: "single", date: "2027-02-10", time: "10:00", distanceMiles: 20, durationMinutes: 35, origin: "NI", destination: "NI", passengers: 2,
};

check("an ordinary weekday journey in Northern Ireland: one rate, from no extra waiting to 30 minutes of it", () => {
  assert.equal(NI_METER_DEFAULT_HIGH_DELAY_MINUTES, 30, "owner, 29 Dec 2026: a 0 to 30 minute range");
  const leg = ok(estimateNiMeterLeg(NI_LEG));
  assert.equal(leg.basis, "ni");
  assert.equal(leg.lowRate, 1);
  assert.equal(leg.highRate, 1);
  assert.equal(leg.crossesTariffChange, false);
  assert.equal(leg.distanceMiles, 20);
  assert.equal(leg.lowPence, niMeterFarePence(1, milesToDeciYards(20), 0));
  assert.equal(leg.highPence, niMeterFarePence(1, milesToDeciYards(20), 1800));
  assert.equal(leg.highDelayMinutes, 30);
  assert.equal(leg.extraPassengerPence + leg.verifiedChargePence, 0);
  assert.equal(leg.charges, "left_out", "the estimate is the meter fare alone");
  const quiet = ok(estimateNiMeterLeg(NI_LEG, { highDelayMinutes: 0 }));
  assert.equal(quiet.lowPence, quiet.highPence, "no delay assumed: a single figure");
  // The issue's own example of a shorter allowance still works as a setting.
  assert.equal(ok(estimateNiMeterLeg(NI_LEG, { highDelayMinutes: 15 })).highPence, niMeterFarePence(1, milesToDeciYards(20), 900));
});

check("charges: our own tolls and airport allowance is never added; only a verified charge is", () => {
  const plain = ok(estimateNiMeterLeg(NI_LEG));
  // What is inside OUR fare is noted, so the wording can say it is left out. It does not move the estimate.
  const ours = ok(estimateNiMeterLeg({ ...NI_LEG, chargesInOurQuoteGbp: 6 }));
  assert.equal(ours.lowPence, plain.lowPence);
  assert.equal(ours.highPence, plain.highPence);
  assert.equal(ours.charges, "left_out");
  assert.equal(ours.chargesInOurQuotePence, 600);
  assert.equal(plain.chargesInOurQuotePence, null, "not known unless the quotation says");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, chargesInOurQuoteGbp: Number.NaN })).chargesInOurQuotePence, null);
  // A charge checked against its published source is the only one that goes on, at both ends.
  const verified = { amountGbp: 3.5, label: "airport drop-off charge", source: "https://charges.example.test/drop-off" };
  const withCharge = ok(estimateNiMeterLeg({ ...NI_LEG, passengers: 6, verifiedMeterCharge: verified }));
  assert.equal(withCharge.extraPassengerPence, 200, "£1 for the fifth and for the sixth passenger");
  assert.equal(withCharge.verifiedChargePence, 350);
  assert.equal(withCharge.verifiedChargeLabel, "airport drop-off charge");
  assert.equal(withCharge.charges, "verified");
  assert.equal(withCharge.lowPence - plain.lowPence, 550);
  assert.equal(withCharge.highPence - plain.highPence, 550);
  assert.equal(withCharge.rate3.lowPence - plain.rate3.lowPence, 550, "the illustration is on the same basis");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, passengers: 4 })).extraPassengerPence, 0);
  // A "verified" charge with no source, no label or an unusable amount is refused outright.
  for (const bad of [
    { ...verified, source: "" }, { ...verified, label: " " }, { ...verified, amountGbp: 0 }, { ...verified, amountGbp: -3 },
    { ...verified, amountGbp: Number.NaN }, { ...verified, amountGbp: 5000 },
  ]) {
    assert.deepEqual(estimateNiMeterLeg({ ...NI_LEG, verifiedMeterCharge: bad }), { ok: false, leg: "single", reason: "invalid_input" }, JSON.stringify(bad));
  }
});

check("a journey that reaches a change of rate covers both rates", () => {
  // Thursday 14 Jan 2027, 7.40pm, 40 minutes' drive: Rate 1 at the start, Rate 2 from 8pm.
  const leg = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "19:40", durationMinutes: 40 }));
  assert.equal(leg.lowRate, 1);
  assert.equal(leg.highRate, 2);
  assert.equal(leg.crossesTariffChange, true);
  assert.equal(leg.lowPence, niMeterFarePence(1, milesToDeciYards(20), 0));
  assert.equal(leg.highPence, niMeterFarePence(2, milesToDeciYards(20), 1800));
  // The same journey at 6pm is over well before 8pm, even with the delay.
  const early = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "18:00", durationMinutes: 40 }));
  assert.equal(early.highRate, 1);
  assert.equal(early.crossesTariffChange, false);
  // Christmas Eve 2026 at 1.20pm: over by 2.25pm with the delay, so it reaches Rate 4.
  const eve = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2026-12-24", time: "13:20", durationMinutes: 35 }));
  assert.deepEqual([eve.lowRate, eve.highRate], [1, 4]);
  // Friday night into Saturday, after midnight: the weekend rate throughout.
  const late = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-16", time: "00:30" }));
  assert.deepEqual([late.lowRate, late.highRate], [3, 3]);
});

check("an airport collection can start up to the waiting allowance after the landing time", () => {
  // Lands Thursday 6.50pm: the drive could begin as late as 7.50pm and run past 8pm.
  const landed = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "18:50", durationMinutes: 30, airportCollection: true }));
  assert.deepEqual([landed.lowRate, landed.highRate], [1, 2]);
  const address = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "18:50", durationMinutes: 30 }));
  assert.deepEqual([address.lowRate, address.highRate], [1, 1]);
});

check("clock changes: a journey across the hour that does not exist, and the hour that happens twice", () => {
  // Sunday 28 March 2027, clocks go forward at 1am. Sunday 31 October 2027, back at 2am.
  for (const [date, time] of [["2027-03-28", "00:30"], ["2027-03-28", "02:30"], ["2027-10-31", "00:45"], ["2027-10-31", "01:30"]] as const) {
    const leg = ok(estimateNiMeterLeg({ ...NI_LEG, date, time, durationMinutes: 90 }));
    assert.deepEqual([leg.lowRate, leg.highRate], [3, 3], `${date} ${time}`);
  }
  // Easter Monday is 29 March 2027, the day after the clocks change. Its Rate 3 period ends at 6am local
  // time on the Tuesday: the summer-time offset does not move that boundary.
  const easter = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-03-30", time: "05:30", durationMinutes: 20 }));
  assert.deepEqual([easter.lowRate, easter.highRate], [1, 3], "with the delay it could end at 6.20am: both rates");
  const beforeSix = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-03-30", time: "05:00", durationMinutes: 20 }));
  assert.deepEqual([beforeSix.lowRate, beforeSix.highRate], [3, 3], "over by 5.50am");
});

check("no figure when it cannot be supported", () => {
  const reason = (leg: NiMeterLegEstimate) => (leg.ok ? "ok" : leg.reason);
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, distanceMiles: null })), "missing_route");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, distanceMiles: 0 })), "missing_route");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, durationMinutes: null })), "missing_route");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, date: "" })), "missing_schedule");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, time: null })), "missing_schedule");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, date: "10/02/2027" })), "missing_schedule");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, origin: "ROI" })), "roi_origin");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, origin: "unknown" })), "unknown_jurisdiction");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, destination: "unknown" })), "unknown_jurisdiction");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, passengers: 9 })), "too_many_passengers");
  assert.equal(reason(estimateNiMeterLeg(NI_LEG, { executive: true })), "executive_service");
  assert.equal(reason(estimateNiMeterLeg(NI_LEG, { requestOnly: true })), "request_only");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, destination: "ROI" })), "cross_border_omitted", "cross-border: no figure by default");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, destination: "ROI" }, { crossBorder: "omit" })), "cross_border_omitted");
});

check("figures that are not usable are refused before any counting, so nothing can start a very long loop", () => {
  const reason = (leg: NiMeterLegEstimate) => (leg.ok ? "ok" : leg.reason);
  const started = Date.now();
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5, 1e9, NI_METER_MAX_ROUTE_MILES + 1]) {
    assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, distanceMiles: bad })), "invalid_input", `distance ${bad}`);
  }
  // The same limit in kilometres: 300 miles is just under 483 km.
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -5, 1e9, 484]) {
    assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, distanceMiles: null, distanceKm: bad })), "invalid_input", `km ${bad}`);
  }
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, distanceMiles: null, distanceKm: 482 })), "ok");
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1e12, NI_METER_MAX_ROUTE_MINUTES + 1]) {
    assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, durationMinutes: bad })), "invalid_input", `duration ${bad}`);
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1e12, NI_METER_MAX_DELAY_MINUTES + 1]) {
    assert.equal(reason(estimateNiMeterLeg(NI_LEG, { highDelayMinutes: bad })), "invalid_input", `delay ${bad}`);
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1e12, NI_METER_MAX_COLLECTION_ALLOWANCE_MINUTES + 1]) {
    assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, airportCollection: true }, { airportCollectionAllowanceMinutes: bad })), "invalid_input", `allowance ${bad}`);
  }
  for (const bad of [0, -2, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, passengers: bad })), "invalid_input", `passengers ${bad}`);
  }
  // A figure given as text is not a figure.
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, durationMinutes: "35" as unknown as number })), "invalid_input");
  assert.ok(Date.now() - started < 2000, "every refusal is immediate");
  // The largest accepted journey is still a bounded piece of work.
  const longest = ok(estimateNiMeterLeg(
    { ...NI_LEG, distanceMiles: NI_METER_MAX_ROUTE_MILES, durationMinutes: NI_METER_MAX_ROUTE_MINUTES, airportCollection: true },
    { highDelayMinutes: NI_METER_MAX_DELAY_MINUTES, airportCollectionAllowanceMinutes: NI_METER_MAX_COLLECTION_ALLOWANCE_MINUTES },
  ));
  assert.ok(longest.highPence > longest.lowPence);
  assert.ok(Date.now() - started < 4000);
  // One bad journey leaves the whole quotation without a total.
  const comparison = buildNiMeterComparison({ legs: [{ ...NI_LEG, leg: "outbound" }, { ...NI_LEG, leg: "return", durationMinutes: 1e12 }], fixedTotalGbp: 80 });
  assert.equal(comparison.complete, false);
  assert.equal(comparison.total, null);
  assert.equal(comparison.fixedPosition, null);
});

check("a journey into the Republic of Ireland has no figure; by explicit choice it is an illustration, never an applicable fare", () => {
  const journey = { ...NI_LEG, destination: "ROI" as const, distanceMiles: 98, durationMinutes: 120 };
  assert.deepEqual(estimateNiMeterLeg(journey), { ok: false, leg: "single", reason: "cross_border_omitted" });
  const leg = ok(estimateNiMeterLeg(journey, { crossBorder: "illustration" }));
  assert.equal(leg.basis, "cross_border_illustration");
  // A journey that stays in Northern Ireland is never labelled an illustration.
  assert.equal(ok(estimateNiMeterLeg(NI_LEG, { crossBorder: "illustration" })).basis, "ni");
});

check("both ways: a journey from the Republic into Northern Ireland is an illustration only by that choice; nothing within the Republic, nothing unknown", () => {
  const both = { crossBorder: "illustration_both_ways" } as const;
  const reason = (leg: NiMeterLegEstimate) => (leg.ok ? "ok" : leg.reason);
  const north = ok(estimateNiMeterLeg({ ...NI_LEG, origin: "ROI" }, both));
  const south = ok(estimateNiMeterLeg({ ...NI_LEG, destination: "ROI" }, both));
  assert.deepEqual([north.basis, south.basis], ["cross_border_illustration", "cross_border_illustration"]);
  assert.deepEqual([north.lowPence, north.highPence], [south.lowPence, south.highPence], "the same distance and time, either way");
  assert.equal(ok(estimateNiMeterLeg(NI_LEG, both)).basis, "ni");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, origin: "ROI" }, { crossBorder: "illustration" })), "roi_origin");
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, origin: "ROI", destination: "ROI" }, both)), "roi_origin");
  for (const ends of [{ origin: "unknown" }, { destination: "unknown" }, { origin: "ROI", destination: "unknown" }, { origin: "unknown", destination: "ROI" }] as const) {
    assert.equal(estimateNiMeterLeg({ ...NI_LEG, ...ends }, both).ok, false, JSON.stringify(ends));
  }
  assert.equal(reason(estimateNiMeterLeg({ ...NI_LEG, origin: "ROI", distanceKm: undefined, distanceMiles: undefined }, both)), "missing_route");
});

check("Rate 3 for one journey: always worked out on the same basis, with how it stands for that journey as booked", () => {
  const fares = { lowPence: niMeterFarePence(3, milesToDeciYards(20), 0), highPence: niMeterFarePence(3, milesToDeciYards(20), 1800) };
  const weekday = ok(estimateNiMeterLeg(NI_LEG));
  assert.deepEqual(weekday.rate3, fares);
  assert.equal(weekday.rate3Status, "does_not_apply");
  assert.ok(weekday.rate3.lowPence > weekday.lowPence);
  const saturday = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-02-13" }));
  assert.equal(saturday.rate3Status, "applies", "Rate 3 is the real rate on a Saturday");
  assert.deepEqual(saturday.rate3, { lowPence: saturday.lowPence, highPence: saturday.highPence });
  const christmas = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2026-12-25" }));
  assert.equal(christmas.rate3Status, "festive_rate_applies", "Rate 4 applies: a lower rate would understate it");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, date: "2026-12-24", time: "13:20" })).rate3Status, "festive_rate_applies", "reaches Rate 4 at 2pm");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "19:40", durationMinutes: 40 })).rate3Status, "does_not_apply", "Thursday: Rate 1 into Rate 2");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-15", time: "19:40", durationMinutes: 40 })).rate3Status, "may_apply", "Friday: Rate 1 into the weekend rate at 8pm");
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, date: "2026-12-28" })).rate3Status, "may_apply", "a substitute bank holiday whose treatment is unverified");
});

check("Rate 3 illustration for a quotation: one rate on EVERY journey, or no illustration at all", () => {
  const rate3 = { includeRate3Illustration: true };
  const wednesday = { ...NI_LEG, leg: "outbound" as const, date: "2027-02-10", time: "10:00" };
  const thursday = { ...NI_LEG, leg: "return" as const, date: "2027-02-11", time: "15:00" };
  const saturday = { ...NI_LEG, leg: "return" as const, date: "2027-02-13", time: "10:00", distanceMiles: 24 };
  const low3 = (miles: number) => niMeterFarePence(3, milesToDeciYards(miles), 0);
  const high3 = (miles: number) => niMeterFarePence(3, milesToDeciYards(miles), 1800);

  // Both journeys on ordinary weekdays: Rate 3 on both, and it applies to neither.
  const ordinary = buildNiMeterComparison({ legs: [wednesday, thursday], options: rate3 });
  assert.equal(ordinary.rate3Illustration!.lowPence, 2 * low3(20));
  assert.equal(ordinary.rate3Illustration!.highPence, 2 * high3(20));
  assert.deepEqual(ordinary.rate3Illustration!.doesNotApplyTo, ["outbound", "return"]);
  assert.deepEqual(ordinary.rate3Illustration!.appliesTo, []);
  assert.ok(ordinary.rate3Illustration!.lowPence > ordinary.total!.lowPence);

  // Mixed Rate 3 and ordinary (review, 29 Dec 2026): out on a Wednesday, back on a Saturday over a longer road.
  // The illustration is Rate 3 on the Wednesday journey plus Rate 3 on the Saturday journey: the same rate on both.
  const mixed = buildNiMeterComparison({ legs: [wednesday, saturday], options: rate3 });
  const [out, back] = mixed.legs.map(ok);
  assert.deepEqual([out!.lowRate, back!.lowRate], [1, 3]);
  assert.equal(mixed.rate3Illustration!.lowPence, low3(20) + low3(24));
  assert.equal(mixed.rate3Illustration!.highPence, high3(20) + high3(24));
  assert.equal(mixed.rate3Illustration!.lowPence, out!.rate3.lowPence + back!.lowPence, "the Saturday journey's Rate 3 is its real estimate");
  assert.deepEqual(mixed.rate3Illustration!.doesNotApplyTo, ["outbound"], "only the Wednesday journey is hypothetical");
  assert.deepEqual(mixed.rate3Illustration!.appliesTo, ["return"]);
  assert.ok(mixed.rate3Illustration!.lowPence > mixed.total!.lowPence);

  // Mixed festive and ordinary (review, 29 Dec 2026): out on Wednesday 23 Dec, back on Christmas Day.
  // Rate 3 on the Christmas journey would understate it, and Rate 3 plus Rate 4 is not "Rate 3": no illustration.
  const festiveMixed = buildNiMeterComparison({
    legs: [{ ...wednesday, date: "2026-12-23" }, { ...thursday, date: "2026-12-25", time: "01:00" }],
    options: rate3,
  });
  assert.deepEqual(festiveMixed.legs.map((leg) => ok(leg).rate3Status), ["does_not_apply", "festive_rate_applies"]);
  assert.equal(festiveMixed.rate3Illustration, null);
  assert.ok(festiveMixed.total);

  // A quotation wholly at Rate 4 is never padded with a hypothetical bank-holiday line.
  const festive = buildNiMeterComparison({ legs: [{ ...wednesday, date: "2026-12-25" }, { ...thursday, date: "2026-12-26" }], options: rate3 });
  assert.equal(festive.rate3Illustration, null);
  assert.equal(buildNiMeterComparison({ legs: [{ ...NI_LEG, date: "2027-01-01" }], options: rate3 }).rate3Illustration, null);
  // Rate 3 already applies to everything: it is the estimate, not an illustration.
  assert.equal(buildNiMeterComparison({ legs: [{ ...NI_LEG, date: "2027-02-13" }], options: rate3 }).rate3Illustration, null);
  // A weekend journey and a journey that only may be at Rate 3: nothing is certainly hypothetical.
  assert.equal(buildNiMeterComparison({ legs: [{ ...wednesday, date: "2026-12-28" }, saturday], options: rate3 }).rate3Illustration, null);
  // Only when asked for, only when every journey has an estimate, never across the border.
  assert.equal(buildNiMeterComparison({ legs: [wednesday, thursday] }).rate3Illustration, null);
  assert.equal(buildNiMeterComparison({ legs: [wednesday, { ...thursday, time: null }], options: rate3 }).rate3Illustration, null);
  assert.equal(
    buildNiMeterComparison({ legs: [{ ...NI_LEG, destination: "ROI" }], options: { ...rate3, crossBorder: "illustration" } }).rate3Illustration,
    null,
  );
});

// ---------------------------------------------------------------------------
// The whole quotation
// ---------------------------------------------------------------------------

check("a return: each journey at its own date and time, totals only when both can be estimated", () => {
  // Out on Wednesday 23 Dec 2026 at 10am (Rate 1); back on Christmas Day at 1am (Rate 4).
  const comparison = buildNiMeterComparison({
    legs: [
      { ...NI_LEG, leg: "outbound", date: "2026-12-23", time: "10:00" },
      { ...NI_LEG, leg: "return", date: "2026-12-25", time: "01:00" },
    ],
    fixedTotalGbp: 120,
  });
  assert.equal(comparison.complete, true);
  const [out, back] = comparison.legs.map(ok);
  assert.deepEqual([out!.lowRate, out!.highRate, back!.lowRate, back!.highRate], [1, 1, 4, 4]);
  assert.equal(comparison.total!.lowPence, out!.lowPence + back!.lowPence);
  assert.equal(comparison.total!.highPence, out!.highPence + back!.highPence);
  assert.equal(comparison.reference, NI_TAXI_METER_REFERENCE);

  // A return across the border: no figure for either journey, no total, no position against the fixed fare.
  const crossBorderLegs = [
    { ...NI_LEG, leg: "outbound" as const, destination: "ROI" as const, distanceMiles: 98, durationMinutes: 120 },
    { ...NI_LEG, leg: "return" as const, origin: "ROI" as const, distanceMiles: 98, durationMinutes: 120 },
  ];
  const crossBorder = buildNiMeterComparison({ legs: crossBorderLegs, fixedTotalGbp: 450 });
  assert.equal(crossBorder.complete, false);
  assert.equal(crossBorder.total, null);
  assert.equal(crossBorder.fixedPosition, null);
  assert.deepEqual(crossBorder.legs, [
    { ok: false, leg: "outbound", reason: "cross_border_omitted" },
    { ok: false, leg: "return", reason: "roi_origin" },
  ]);
  // With the illustration chosen, only the journey that starts in Northern Ireland has one; still no total.
  const mixed = buildNiMeterComparison({ legs: crossBorderLegs, fixedTotalGbp: 450, options: { crossBorder: "illustration" } });
  assert.equal(mixed.complete, false);
  assert.equal(mixed.total, null);
  assert.equal(mixed.fixedPosition, null);
  assert.equal(mixed.legs[0]!.ok, true);
  assert.deepEqual(mixed.legs[1], { ok: false, leg: "return", reason: "roi_origin" });
});

check("the range is rounded DOWN to whole pounds at both ends, and the fixed fare is placed against it like for like", () => {
  assert.deepEqual(niMeterRange(8699, 9801), { lowPence: 8699, highPence: 9801, lowPounds: 86, highPounds: 98, label: "around £86–£98" });
  assert.equal(niMeterRange(4020, 4080).label, "around £40", "both ends in the same pound: one figure");
  const noCharges = { ...NI_LEG, chargesInOurQuoteGbp: 0 };
  const leg = ok(estimateNiMeterLeg(noCharges));
  const position = (fixedGbp: number, journey: NiMeterLegInput = noCharges) => buildNiMeterComparison({ legs: [journey], fixedTotalGbp: fixedGbp }).fixedPosition;
  assert.equal(position((leg.lowPence - 1) / 100), "fixed_below_range");
  assert.equal(position(leg.lowPence / 100), "fixed_within_range");
  assert.equal(position(leg.highPence / 100), "fixed_within_range");
  assert.equal(position((leg.highPence + 1) / 100), "fixed_above_range");
  // The estimate leaves tolls and airport charges out, so the same charges come out of our fare before the two are compared.
  const withCharges = { ...NI_LEG, chargesInOurQuoteGbp: 6 };
  const likeForLike = buildNiMeterComparison({ legs: [withCharges], fixedTotalGbp: leg.highPence / 100 + 6 });
  assert.equal(likeForLike.fixedLikeForLikePence, leg.highPence);
  assert.equal(likeForLike.fixedPosition, "fixed_within_range");
  assert.equal(position(leg.highPence / 100 + 6.01, withCharges), "fixed_above_range");
  // Our own charges not known: the fare is not placed at all.
  assert.equal(position(leg.highPence / 100, NI_LEG), null);
  assert.equal(buildNiMeterComparison({ legs: [noCharges] }).fixedPosition, null, "no fixed fare given");
  assert.equal(buildNiMeterComparison({ legs: [] }).complete, false);
});

check("regression fixture from #1390: a synthetic 98 miles at Rate 4 is £359.40 by the Schedule, distance only", () => {
  // £5.80 for the first 822.1 yards, then 20p for each 97.1 yards or part: 5.80 + 0.20 x ceil((98 x 1760 - 822.1) / 97.1).
  const increments = Math.ceil((98 * 1760 - 822.1) / 97.1);
  assert.equal(increments, 1768);
  assert.equal(niMeterFarePence(4, milesToDeciYards(98)), 580 + 20 * increments);
  assert.equal(niMeterFarePence(4, milesToDeciYards(98)), 35940);
  // The same synthetic distance wholly inside Northern Ireland, New Year's Day, no extras: a verified NI-only comparison.
  const comparison = buildNiMeterComparison({
    legs: [{ leg: "single", date: "2027-01-01", time: "10:00", distanceMiles: 98, durationMinutes: 120, origin: "NI", destination: "NI", passengers: 2 }],
    fixedTotalGbp: 300, // fictional, not a real price
    options: { highDelayMinutes: 30 },
  });
  const leg = ok(comparison.legs[0]!);
  assert.equal(leg.basis, "ni");
  assert.deepEqual([leg.lowRate, leg.highRate], [4, 4]);
  assert.equal(leg.lowPence, 35940);
  assert.equal(leg.highPence, 37660, "30 minutes stationary adds 86 increments: £17.20");
  assert.equal(leg.verifiedChargePence, 0);
  assert.equal(comparison.total!.label, "around £359–£376");
});

check("owner's acceptance example as an explicit illustration: Belfast City Hall to Dublin Airport, New Year's Day, 0 to 30 minutes", () => {
  // The £4 toll in the example is fictional test input, not a verified charge (clarification on #1390),
  // so it is noted as a charge inside the fictional fare and is NOT added to the estimate.
  const legs = [{ leg: "single" as const, date: "2027-01-01", time: "10:00", distanceMiles: 98, durationMinutes: 120, origin: "NI" as const, destination: "ROI" as const, passengers: 2, chargesInOurQuoteGbp: 4 }];
  // By default a cross-border journey has no figure at all.
  const byDefault = buildNiMeterComparison({ legs, fixedTotalGbp: 300 });
  assert.equal(byDefault.total, null);
  assert.deepEqual(byDefault.legs, [{ ok: false, leg: "single", reason: "cross_border_omitted" }]);
  const comparison = buildNiMeterComparison({
    legs,
    fixedTotalGbp: 300, // the fictional fixed fare from the example, not a real price
    options: { crossBorder: "illustration" },
  });
  const leg = ok(comparison.legs[0]!);
  assert.equal(leg.basis, "cross_border_illustration");
  assert.deepEqual([leg.lowRate, leg.highRate], [4, 4]);
  // Statutory increments: £5.80 + 1,768 increments of 20p = £359.40. No toll is added.
  assert.equal(leg.lowPence, 35940);
  // Thirty minutes stationary adds 86 increments (£17.20): £376.60.
  assert.equal(leg.highPence, 37660);
  assert.equal(leg.charges, "left_out");
  assert.equal(comparison.total!.label, "around £359–£376");
  assert.equal(comparison.fixedLikeForLikePence, 29600, "the fictional fare less the fictional toll the estimate leaves out");
  assert.equal(comparison.fixedPosition, "fixed_below_range");
  assert.equal(comparison.rate3Illustration, null);
  // The issue's card-based approximation (first mile £7.80, then 97 miles at £3.60) is £357.00:
  // the statutory figure is within £3 of it, and never lower.
  const cardApproximation = 780 + 97 * 360;
  assert.equal(cardApproximation, 35700);
  assert.ok(35940 - cardApproximation >= 0 && 35940 - cardApproximation <= 300);
  // Rate 3 distance only: £203.20 by the Schedule; the card-based figure in the issue is £203.11.
  assert.equal(niMeterFarePence(3, milesToDeciYards(98)), 20320);
  assert.ok(Math.abs(20320 - (620 + 97 * 203)) <= 20);
});

check("the four dates that carry the comparison with the first quotation", () => {
  for (const date of ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01", "2030-12-25"]) assert.equal(isFestiveComparisonDate(date), true, date);
  for (const date of ["2026-12-26", "2026-12-23", "2027-01-02", "2027-03-17", "", null, undefined, "25/12/2026", "2026-12-250"]) {
    assert.equal(isFestiveComparisonDate(date), false, String(date));
  }
});

console.log("\nAll Northern Ireland meter checks passed.");
