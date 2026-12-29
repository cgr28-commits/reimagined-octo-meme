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

check("an ordinary weekday journey in Northern Ireland: one rate, no delay to 15 minutes' delay", () => {
  const leg = ok(estimateNiMeterLeg(NI_LEG));
  assert.equal(leg.basis, "ni");
  assert.equal(leg.lowRate, 1);
  assert.equal(leg.highRate, 1);
  assert.equal(leg.crossesTariffChange, false);
  assert.equal(leg.distanceMiles, 20);
  assert.equal(leg.lowPence, niMeterFarePence(1, milesToDeciYards(20), 0));
  assert.equal(leg.highPence, niMeterFarePence(1, milesToDeciYards(20), 900));
  assert.equal(leg.highDelayMinutes, 15);
  assert.equal(leg.extraPassengerPence + leg.likeForLikePence, 0);
  assert.equal(leg.rate3Illustration, undefined, "only when asked for");
  const quiet = ok(estimateNiMeterLeg(NI_LEG, { highDelayMinutes: 0 }));
  assert.equal(quiet.lowPence, quiet.highPence, "no delay assumed: a single figure");
});

check("like-for-like charges and the fifth-passenger charge go on both ends of the range", () => {
  const plain = ok(estimateNiMeterLeg(NI_LEG));
  const withCharges = ok(estimateNiMeterLeg({ ...NI_LEG, passengers: 6, likeForLikeChargesGbp: 3.5 }));
  assert.equal(withCharges.extraPassengerPence, 200, "£1 for the fifth and for the sixth passenger");
  assert.equal(withCharges.likeForLikePence, 350);
  assert.equal(withCharges.lowPence - plain.lowPence, 550);
  assert.equal(withCharges.highPence - plain.highPence, 550);
  assert.equal(ok(estimateNiMeterLeg({ ...NI_LEG, passengers: 4 })).extraPassengerPence, 0);
});

check("a journey that reaches a change of rate covers both rates", () => {
  // Thursday 14 Jan 2027, 7.40pm, 40 minutes' drive: Rate 1 at the start, Rate 2 from 8pm.
  const leg = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "19:40", durationMinutes: 40 }));
  assert.equal(leg.lowRate, 1);
  assert.equal(leg.highRate, 2);
  assert.equal(leg.crossesTariffChange, true);
  assert.equal(leg.lowPence, niMeterFarePence(1, milesToDeciYards(20), 0));
  assert.equal(leg.highPence, niMeterFarePence(2, milesToDeciYards(20), 900));
  // The same journey at 6pm is over well before 8pm, even with the delay.
  const early = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-01-14", time: "18:00", durationMinutes: 40 }));
  assert.equal(early.highRate, 1);
  assert.equal(early.crossesTariffChange, false);
  // Christmas Eve 2026 at 1.20pm: over by 2.10pm with the delay, so it reaches Rate 4.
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
  assert.deepEqual([easter.lowRate, easter.highRate], [1, 3], "with the delay it could end at 6.05am: both rates");
  const beforeSix = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-03-30", time: "05:00", durationMinutes: 20 }));
  assert.deepEqual([beforeSix.lowRate, beforeSix.highRate], [3, 3], "over by 5.35am");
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

check("a journey into the Republic of Ireland has no figure; by explicit choice it is an illustration, never an applicable fare", () => {
  const journey = { ...NI_LEG, destination: "ROI" as const, distanceMiles: 98, durationMinutes: 120 };
  assert.deepEqual(estimateNiMeterLeg(journey), { ok: false, leg: "single", reason: "cross_border_omitted" });
  const leg = ok(estimateNiMeterLeg(journey, { crossBorder: "illustration" }));
  assert.equal(leg.basis, "cross_border_illustration");
  // A journey that stays in Northern Ireland is never labelled an illustration.
  assert.equal(ok(estimateNiMeterLeg(NI_LEG, { crossBorder: "illustration" })).basis, "ni");
});

check("the Rate 3 illustration is given only when asked for and only when Rate 3 does not already apply", () => {
  const weekday = ok(estimateNiMeterLeg(NI_LEG, { includeRate3Illustration: true }));
  assert.deepEqual(weekday.rate3Illustration, {
    lowPence: niMeterFarePence(3, milesToDeciYards(20), 0),
    highPence: niMeterFarePence(3, milesToDeciYards(20), 900),
  });
  assert.ok(weekday.rate3Illustration!.lowPence > weekday.lowPence);
  const saturday = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2027-02-13" }, { includeRate3Illustration: true }));
  assert.equal(saturday.rate3Illustration, undefined, "Rate 3 is the real rate on a Saturday");
  const christmas = ok(estimateNiMeterLeg({ ...NI_LEG, date: "2026-12-25" }, { includeRate3Illustration: true }));
  assert.equal(christmas.rate3Illustration, undefined, "Rate 4 applies: a lower rate would understate it");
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

check("the range is rounded DOWN to whole pounds at both ends, and the fixed fare is placed against it", () => {
  assert.deepEqual(niMeterRange(8699, 9801), { lowPence: 8699, highPence: 9801, lowPounds: 86, highPounds: 98, label: "around £86–£98" });
  assert.equal(niMeterRange(4020, 4080).label, "around £40", "both ends in the same pound: one figure");
  const leg = ok(estimateNiMeterLeg(NI_LEG));
  const position = (fixedGbp: number) => buildNiMeterComparison({ legs: [NI_LEG], fixedTotalGbp: fixedGbp }).fixedPosition;
  assert.equal(position((leg.lowPence - 1) / 100), "fixed_below_range");
  assert.equal(position(leg.lowPence / 100), "fixed_within_range");
  assert.equal(position(leg.highPence / 100), "fixed_within_range");
  assert.equal(position((leg.highPence + 1) / 100), "fixed_above_range");
  assert.equal(buildNiMeterComparison({ legs: [NI_LEG] }).fixedPosition, null, "no fixed fare given");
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
  assert.equal(leg.likeForLikePence, 0);
  assert.equal(comparison.total!.label, "around £359–£376");
});

check("owner's acceptance example as an explicit illustration: Belfast City Hall to Dublin Airport, New Year's Day, 0 to 30 minutes", () => {
  const legs = [{ leg: "single" as const, date: "2027-01-01", time: "10:00", distanceMiles: 98, durationMinutes: 120, origin: "NI" as const, destination: "ROI" as const, passengers: 2, likeForLikeChargesGbp: 4 }];
  // By default a cross-border journey has no figure at all.
  const byDefault = buildNiMeterComparison({ legs, fixedTotalGbp: 300, options: { highDelayMinutes: 30 } });
  assert.equal(byDefault.total, null);
  assert.deepEqual(byDefault.legs, [{ ok: false, leg: "single", reason: "cross_border_omitted" }]);
  // The £4 toll is the example's fictional input (a charge in the quoted fare), not a verified toll. It is added once.
  const comparison = buildNiMeterComparison({
    legs,
    fixedTotalGbp: 300, // the fictional fixed fare from the example, not a real price
    options: { highDelayMinutes: 30, crossBorder: "illustration" },
  });
  const leg = ok(comparison.legs[0]!);
  assert.equal(leg.basis, "cross_border_illustration");
  assert.deepEqual([leg.lowRate, leg.highRate], [4, 4]);
  // Statutory increments: £5.80 + 1,768 increments of 20p = £359.40, plus the £4 toll.
  assert.equal(leg.lowPence, 35940 + 400);
  // Thirty minutes stationary adds 86 increments (£17.20): £376.60, plus the toll.
  assert.equal(leg.highPence, 37660 + 400);
  assert.equal(comparison.total!.label, "around £363–£380");
  assert.equal(comparison.fixedPosition, "fixed_below_range");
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
