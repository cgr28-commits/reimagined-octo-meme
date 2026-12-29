/**
 * The reassurance-first value message and the quotation-clarity composer (issue #1390).
 *
 *   npm run test:safe -- scripts/check-quote-value-message.ts
 *
 * Fictional customers, fictional fares. Nothing is sent: these are the words only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { kmToDeciYards, niMeterFarePence } from "../shared/ni-taxi-meter";
import { buildQuoteClarity, meterJurisdictionOf, pickupPositioningFact, type QuoteClarityInput, type QuotePositioningRecord } from "../shared/quote-clarity";
import {
  COLLECTION_GUARANTEED,
  DRIVER_DETAILS_NORMAL,
  DRIVER_DETAILS_SHORT_NOTICE,
  OUT_OF_AREA_PICKUP,
  OUT_OF_AREA_PICKUP_STANDALONE,
  QUOTE_VALUE_BOOKING_LINE,
  renderQuoteValueEmailHtml,
  renderQuoteValueEmailText,
  renderQuoteValueVoice,
  renderQuoteValueWhatsApp,
  type QuoteValueMessage,
} from "../shared/quote-value-message";
import { fictionalCustomer } from "./fixtures/fictional-customers";

function check(name: string, run: () => void) {
  run();
  console.log(`OK  ${name}`);
}

const customer = fictionalCustomer(0); // 12 Example Street, Lisburn BT28 1AA
const NOW = new Date("2027-01-20T12:00:00Z");
const SALOON = "Standard Saloon (1–4 passengers)";
const BRAND = { navy: "#071C38", emeraldText: "#16803C" };

/** A weekday airport return: out 10 Feb 2027 at 9.30am, back 17 Feb at 9.15pm. Fictional fares. */
const AIRPORT_RETURN: QuoteClarityInput = {
  trigger: "price_objection",
  journey: {
    pickupAddress: customer.address,
    dropoffAddress: "Belfast International Airport",
    airportCode: "BFS",
    fromAirport: false,
    returnJourney: true,
    outboundDate: "2027-02-10",
    outboundTime: "09:30",
    returnDate: "2027-02-17",
    returnTime: "21:15",
    vehicleType: SALOON,
    passengers: 2,
    terminalAccessIncluded: true,
  },
  fixedTotalGbp: 82,
  status: "bookable",
  bookingLinkAvailable: true,
  engine: { outboundOneWayBeforeAccessGbp: 38, returnOneWayBeforeAccessGbp: 42, outboundFixedGbp: 0, returnFixedGbp: 0 },
  outboundAirportAccessGbp: 3,
  returnAirportAccessGbp: 3,
  returnDiscountRate: 0.05,
  route: { distanceKm: 28.4, durationMinutes: 32 },
  returnIsOutboundReversed: true,
  now: NOW,
};
const ONE_WAY: QuoteClarityInput = {
  ...AIRPORT_RETURN,
  journey: { ...AIRPORT_RETURN.journey, returnJourney: false },
  fixedTotalGbp: 41,
  engine: { outboundFixedGbp: 0 },
};
const KM = 28.4;
const meter = (rate: 1 | 2 | 3 | 4, seconds = 0, km = KM) => niMeterFarePence(rate, kmToDeciYards(km), seconds);
const pounds = (pence: number) => Math.floor(pence / 100);

function clarity(input: QuoteClarityInput) {
  const result = buildQuoteClarity(input);
  assert.ok(result, "a quotation with a price always has a message");
  return result;
}
const all = (message: QuoteValueMessage) =>
  [renderQuoteValueWhatsApp(message), renderQuoteValueEmailText(message), renderQuoteValueEmailHtml(message, BRAND), renderQuoteValueVoice(message)];

check("reassurance comes first, then the fixed price, then the comparison, in every channel", () => {
  const result = clarity(AIRPORT_RETURN);
  assert.equal(result.message.comparison.length > 0, true);
  for (const text of all(result.message)) {
    const reassurance = text.indexOf("once your booking is confirmed your collection is guaranteed");
    const price = text.indexOf("Your fixed return fare is");
    const comparison = text.search(/For comparison/);
    assert.ok(reassurance >= 0 && price > reassurance && comparison > price, text.slice(0, 200));
  }
  // The owner's four points, 29 Dec 2026 (19:53): 24/7 service, guaranteed collection once confirmed, driver details, fixed fare.
  assert.equal(COLLECTION_GUARANTEED, "Our service runs 24/7, and once your booking is confirmed your collection is guaranteed, day or night.");
  assert.ok(result.message.reassurance.startsWith(`Book with confidence. ${COLLECTION_GUARANTEED} `));
  assert.ok(result.message.reassurance.includes(DRIVER_DETAILS_NORMAL));
  assert.match(result.message.reassurance, /your agreed fare stays fixed regardless of traffic\.$/);
});

check("the price: total, the existing discount and saving, and the two journey amounts from the components", () => {
  const result = clarity(AIRPORT_RETURN);
  assert.ok(result.legs?.ok);
  // £38 + £42 = £80, 5% = £4 -> £76, + £6 access = £82.
  assert.equal(result.legs.outbound.amountPence + result.legs.return.amountPence, 8200);
  assert.equal(result.legs.outbound.amountLabel, "£39.10");
  assert.equal(result.legs.return.amountLabel, "£42.90");
  assert.equal(
    result.message.price,
    "Your fixed return fare is £82, including your 5% return discount (a saving of £4). Outbound £39.10; return £42.90.",
  );
});

check("price wording for a one-way, a return with no discount, an owner-typed total, and owner-typed journey amounts", () => {
  const oneWay = clarity(ONE_WAY);
  assert.equal(oneWay.message.price, "Your fixed fare is £41.");
  assert.equal(oneWay.legs, null);

  const noDiscount = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 86, returnDiscountRate: 0 });
  assert.equal(noDiscount.message.price, "Your fixed return fare is £86. Outbound £41; return £45.");

  // The owner typed £240 and nothing else: no journey amount is invented, and none is half of the total.
  const totalOnly = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null });
  assert.equal(totalOnly.message.price, "Your fixed return fare is £240 for both journeys.");
  for (const text of all(totalOnly.message)) assert.doesNotMatch(text, /Outbound|£120|120 pounds/);

  // Engine figures that no longer explain the total (the owner changed the price): the same.
  const changed = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 70 });
  assert.deepEqual(changed.legs, { ok: false, reason: "components_do_not_reconcile" });
  assert.equal(changed.message.price, "Your fixed return fare is £70 for both journeys.");

  const ownerLegs = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null, ownerEnteredLegs: { outboundGbp: "115", returnGbp: "125" } });
  assert.equal(ownerLegs.message.price, "Your fixed return fare is £240. Outbound £115; return £125.");
  const badOwnerLegs = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null, ownerEnteredLegs: { outboundGbp: "115", returnGbp: "120" } });
  assert.equal(badOwnerLegs.message.price, "Your fixed return fare is £240 for both journeys.", "amounts that do not add up are not shown");
});

check("older and incomplete records fail closed: a missing figure gives the total only, never a guessed split", () => {
  // A record that kept each journey's fare but not the fixed costs inside it, or not the access charge.
  for (const [label, input] of [
    ["no fixed-cost figures", { ...AIRPORT_RETURN, engine: { outboundOneWayBeforeAccessGbp: 38, returnOneWayBeforeAccessGbp: 42 } }],
    ["no return fixed-cost figure", { ...AIRPORT_RETURN, engine: { ...AIRPORT_RETURN.engine, returnFixedGbp: null } }],
    ["no access figures", { ...AIRPORT_RETURN, outboundAirportAccessGbp: undefined, returnAirportAccessGbp: undefined }],
    ["no discount rate", { ...AIRPORT_RETURN, returnDiscountRate: null }],
  ] as const) {
    const result = clarity(input as QuoteClarityInput);
    assert.deepEqual(result.legs, { ok: false, reason: "components_missing" }, label);
    assert.equal(result.message.price, "Your fixed return fare is £82 for both journeys.", label);
    for (const text of all(result.message)) assert.doesNotMatch(text, /Outbound|£41\b|41 pounds/, label);
  }
});

check("the amount shown is the amount passed in: an existing offer is used as it stands and never restated", () => {
  // The existing rules have already taken a further £3.80 off the vehicle fares: £76 - £3.80 + £6 = £78.20, charged as £78.
  const offered = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 78, otherFareDiscountGbp: 3.8 });
  assert.ok(offered.legs?.ok);
  assert.equal(offered.legs.outbound.amountPence + offered.legs.return.amountPence, 7800);
  assert.match(offered.message.price, /^Your fixed return fare is £78, including your 5% return discount \(a saving of £4\)\. Outbound £\d+\.\d\d; return £\d+\.\d\d\.$/);
  // An offer the components cannot explain: the approved amount is still the one shown, as a total.
  const unexplained = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 78 });
  assert.equal(unexplained.message.price, "Your fixed return fare is £78 for both journeys.");
  for (const result of [offered, unexplained]) {
    for (const text of all(result.message)) assert.doesNotMatch(text, /offer|book now|today|% off|£82|82 pounds/i);
  }
});

check("the comparison states the distance, the rate, the assumptions and what is left out; figures come from the meter module", () => {
  const result = clarity(AIRPORT_RETURN);
  assert.ok(result.comparison?.complete);
  const [out, back] = result.comparison.legs;
  // The meter fare alone: our £3 access allowance on each journey is NOT added to it.
  assert.equal(out!.ok && out!.lowPence, meter(1), "Rate 1, no extra waiting");
  assert.equal(out!.ok && out!.highPence, meter(1, 1800), "Rate 1, 30 minutes");
  assert.equal(back!.ok && back!.lowPence, meter(2));
  assert.equal(back!.ok && back!.highPence, meter(2, 1800));
  assert.equal(out!.ok && out!.chargesInOurQuotePence, 300);
  const low = pounds(meter(1) + meter(2));
  const high = pounds(meter(1, 1800) + meter(2, 1800));
  assert.deepEqual([low, high], [74, 90]);
  const low3 = pounds(2 * meter(3));
  const high3 = pounds(2 * meter(3, 1800));
  assert.deepEqual(result.message.comparison, [
    `For comparison, based on 17.6 miles each way at Rate 1 out and Rate 2 back, an indicative Northern Ireland Class A/B maximum-meter fare is around £${low}–£${high} for both journeys ` +
      "(assumes 0–30 minutes of extra waiting on each journey; tolls and airport charges excluded, though your fixed fare includes them).",
    "It is an estimate, not a quote, and actual metered fares vary.",
    `Illustration only: the weekend and bank-holiday rate (Rate 3) on both journeys would give around £${low3}–£${high3}. It does not apply at your journey times.`,
  ]);
  assert.equal(result.message.comparisonOmitted, null);
  // Like for like: our fare less the £6 of charges the estimate leaves out.
  assert.equal(result.comparison.fixedLikeForLikePence, 7600);
  assert.equal(result.comparison.fixedPosition, "fixed_within_range");
});

check("charges: our own allowance is never called the meter's; a verified charge is named; unknown charges are stated as excluded", () => {
  const text = (input: QuoteClarityInput) => clarity(input).message.comparison[0]!;
  assert.match(text(AIRPORT_RETURN), /tolls and airport charges excluded, though your fixed fare includes them\)\.$/);
  for (const result of [clarity(AIRPORT_RETURN)]) for (const channel of all(result.message)) assert.doesNotMatch(channel, /the same £|same .* as your quote/);
  // No charges in our fare, or not known: the estimate still says what it leaves out, and claims nothing about ours.
  const local: QuoteClarityInput = {
    ...AIRPORT_RETURN,
    journey: { ...AIRPORT_RETURN.journey, dropoffAddress: "4 Sample Avenue, Bangor BT20 3AA", airportCode: null, terminalAccessIncluded: false },
    outboundAirportAccessGbp: 0, returnAirportAccessGbp: 0, fixedTotalGbp: 76,
  };
  assert.match(text(local), /\(assumes 0–30 minutes of extra waiting on each journey; tolls, airport and parking charges excluded\)\.$/);
  assert.match(text({ ...ONE_WAY, engine: null }), /\(assumes 0–30 minutes of extra waiting; tolls, airport and parking charges excluded\)\.$/);
  assert.equal(clarity({ ...ONE_WAY, engine: null }).comparison?.fixedPosition, null, "our own charges not known: the fare is not placed against the estimate");
  // A charge checked against its published source is added and named.
  const verified = { amountGbp: 3, label: "the airport drop-off charge", source: "https://charges.example.test/drop-off" };
  const withCharge = clarity({ ...ONE_WAY, verifiedMeterCharges: { outbound: verified } });
  assert.equal(withCharge.comparison!.total!.lowPence, meter(1) + 300);
  assert.match(withCharge.message.comparison[0]!, /\(assumes 0–30 minutes of extra waiting; includes £3 for the airport drop-off charge\)\.$/);
  assert.match(renderQuoteValueVoice(withCharge.message), /and includes 3 pounds for the airport drop-off charge\./);
  // A "verified" charge without a source is refused, and the estimate goes with it.
  const unsourced = clarity({ ...ONE_WAY, verifiedMeterCharges: { outbound: { ...verified, source: "" } } });
  assert.deepEqual(unsourced.message.comparison, []);
});

check("the fixed fare is never called cheaper, and nothing is promised that the service does not give", () => {
  const dear = { ...AIRPORT_RETURN, fixedTotalGbp: 150, engine: { outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, outboundFixedGbp: 0, returnFixedGbp: 0 } };
  const cases = [
    clarity(AIRPORT_RETURN),
    clarity(dear),
    clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }),
    clarity({ ...dear, trigger: "festive_quotation" }),
  ];
  for (const result of cases) {
    assert.ok(result.message.comparison.length > 0);
    for (const text of all(result.message)) {
      assert.doesNotMatch(text, /cheaper|cheapest|save money|saving you|less than a (?:metered )?taxi|beat|Wi-?Fi|charging|instant|24\/7 (?:driver|staff)|always available|discount code|% off if/i, text);
      assert.match(text, /Your fixed return fare is/);
      // "Guaranteed" is said once, and only of a confirmed booking (owner's instruction, 29 Dec 2026).
      assert.equal(text.match(/guarantee/gi)?.length, 1);
      assert.match(text, /once your booking is confirmed your collection is guaranteed/);
    }
  }
  // "book online 24/7" is the approved wording; drivers are never described as 24/7.
  assert.equal(cases[0]!.message.closing, "You can book online 24/7 with your booking link.");
  // No automatic concession: the message carries no new price, offer or deadline.
  for (const result of cases) assert.doesNotMatch(renderQuoteValueWhatsApp(result.message), /new price|book now|today only|limited|hurry|last chance/i);
});

check("a fair comparison whichever is higher: the estimate is given when the fixed fare is above it, on a reply and on a first festive quotation", () => {
  // The same journeys quoted at £150: well above the estimate.
  const dear = { ...AIRPORT_RETURN, fixedTotalGbp: 150, engine: { outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76, outboundFixedGbp: 0, returnFixedGbp: 0 } };
  const reply = clarity(dear);
  assert.equal(reply.comparison?.fixedPosition, "fixed_above_range");
  assert.equal(reply.message.comparisonOmitted, null);
  assert.match(reply.message.comparison[0]!, /^For comparison, based on 17\.6 miles each way/);
  assert.match(renderQuoteValueWhatsApp(reply.message), /Your fixed return fare is \*£150\*/);
  // A first quotation on New Year's Day, with a fixed fare above the Rate 4 estimate: still given.
  const newYear: QuoteClarityInput = {
    ...ONE_WAY, trigger: "festive_quotation", fixedTotalGbp: 140,
    journey: { ...ONE_WAY.journey, outboundDate: "2027-01-01", outboundTime: "10:00" }, now: new Date("2026-12-29T12:00:00Z"),
  };
  const first = clarity(newYear);
  assert.equal(first.festiveJourneyDate, true);
  assert.equal(first.comparison?.fixedPosition, "fixed_above_range");
  assert.match(first.message.comparison[0]!, /at Rate 4 \(Christmas and New Year\), an indicative Northern Ireland Class A\/B maximum-meter fare is around £\d+–£\d+ \(/);
  assert.equal(first.message.comparison.length, 2, "a quotation wholly at Rate 4 is not padded with a hypothetical bank-holiday line");
  // Leaving it out is a setting a caller has to choose; it is not the default.
  for (const input of [dear, newYear]) {
    const omitted = clarity({ ...input, comparisonWhenFixedAbove: "omit" });
    assert.deepEqual(omitted.message.comparison, []);
    assert.equal(omitted.message.comparisonFacts, null);
    assert.equal(omitted.message.comparisonOmitted, "fixed_fare_above_estimate");
    for (const text of all(omitted.message)) assert.doesNotMatch(text, /meter|For comparison/i);
  }
  assert.equal(clarity({ ...AIRPORT_RETURN, comparisonWhenFixedAbove: "omit" }).message.comparisonOmitted, null, "within the range: always given");
  // With that setting chosen and our own charges not known, a fare above the top of the estimate is left out too.
  const unknownCharges = { ...ONE_WAY, engine: null, fixedTotalGbp: 140 };
  assert.equal(clarity(unknownCharges).comparison?.fixedPosition, null);
  assert.equal(clarity(unknownCharges).message.comparisonOmitted, null, "by default it is still given");
  assert.equal(clarity({ ...unknownCharges, comparisonWhenFixedAbove: "omit" }).message.comparisonOmitted, "fixed_fare_above_estimate");
  assert.equal(clarity({ ...unknownCharges, fixedTotalGbp: 41, comparisonWhenFixedAbove: "omit" }).message.comparisonOmitted, null);
});

check("no comparison without a route, a date, a known place, or for Business Class; the rest of the message stands", () => {
  const none = (input: QuoteClarityInput) => {
    const result = clarity(input);
    assert.deepEqual(result.message.comparison, []);
    assert.equal(result.message.comparisonFacts, null);
    assert.equal(result.message.comparisonOmitted, "no_supportable_estimate");
    assert.match(result.message.reassurance, /Book with confidence/);
    assert.match(result.message.price, /Your fixed return fare is £82/);
    for (const text of all(result.message)) assert.doesNotMatch(text, /meter|tariff|For comparison|Rate \d/i);
    return result.comparison;
  };
  assert.equal(none({ ...AIRPORT_RETURN, route: null }), null, "no mileage");
  assert.equal(none({ ...AIRPORT_RETURN, route: { distanceKm: 28.4 } }), null, "no driving time");
  assert.equal(none({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: "", outboundTime: "", returnDate: "", returnTime: "" } }), null, "no date");
  assert.equal(none({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, pickupAddress: "The Example Hotel" } }), null, "a place that cannot be put in Northern Ireland or the Republic");
  assert.equal(none({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, vehicleType: "Executive Saloon (1–4 passengers)" } }), null, "Business Class is exempt from the meter");
  // A figure that is not usable: refused, and no half estimate is shown for the other journey.
  assert.equal(none({ ...AIRPORT_RETURN, route: { distanceKm: 28.4, durationMinutes: 1e12 } }), null, "a route time that is not usable");
  assert.equal(none({ ...AIRPORT_RETURN, returnRoute: { distanceKm: Number.NaN, durationMinutes: 32 } })?.complete, false);
  assert.equal(none({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "", returnTime: "" } })?.complete, false, "the return time is not chosen yet");
});

check("the return route is never assumed to be the outbound route: it is given, verified as the reverse, or there is no estimate", () => {
  // Not said to be the same road back, and no route of its own: no estimate for the quotation.
  for (const flag of [undefined, false]) {
    const unverified = clarity({ ...AIRPORT_RETURN, returnIsOutboundReversed: flag });
    assert.deepEqual(unverified.comparison?.legs[1], { ok: false, leg: "return", reason: "missing_route" });
    assert.deepEqual(unverified.message.comparison, []);
    assert.ok(unverified.legs?.ok, "the journey amounts do not depend on the estimate");
  }
  // A different road back (34.3 km against 28.4 km): each journey at its own distance.
  const asymmetric = clarity({ ...AIRPORT_RETURN, returnIsOutboundReversed: false, returnRoute: { distanceKm: 34.3, durationMinutes: 39 } });
  const [out, back] = asymmetric.comparison!.legs;
  assert.equal(out!.ok && out!.lowPence, meter(1));
  assert.equal(back!.ok && back!.lowPence, meter(2, 0, 34.3));
  assert.match(asymmetric.message.comparison[0]!, /^For comparison, based on 17\.6 miles out and 21\.3 miles back at Rate 1 out and Rate 2 back, /);
  assert.equal(asymmetric.comparison!.total!.lowPence, meter(1) + meter(2, 0, 34.3));
  assert.equal(asymmetric.comparison!.rate3Illustration!.lowPence, meter(3) + meter(3, 0, 34.3), "the illustration uses each journey's own distance too");
  // A route of its own wins over the flag.
  const both = clarity({ ...AIRPORT_RETURN, returnRoute: { distanceKm: 34.3, durationMinutes: 39 } });
  assert.equal(both.comparison!.total!.lowPence, asymmetric.comparison!.total!.lowPence);
});

check("request-only, unapproved and expired quotations show nothing; a booking line needs a link the customer holds", () => {
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, requestOnly: true }), null);
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, fixedTotalGbp: 0 }), null);
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, fixedTotalGbp: Number.NaN }), null);
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, status: "awaiting_owner_approval" }), null, "no price before the owner approves it");
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, status: "expired" }), null, "an expired price is not restated");
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, status: undefined as unknown as "bookable" }), null, "a status that is not given is not assumed");
  assert.equal(QUOTE_VALUE_BOOKING_LINE, "You can book online 24/7 with your booking link.");
  for (const link of [undefined, false]) {
    const noLink = clarity({ ...AIRPORT_RETURN, bookingLinkAvailable: link });
    assert.equal(noLink.message.closing, "");
    for (const text of all(noLink.message)) assert.doesNotMatch(text, /booking link|book online/i);
  }
  assert.match(renderQuoteValueWhatsApp(clarity(AIRPORT_RETURN).message), /\n\nYou can book online 24\/7 with your booking link\.$/);
});

/** Belfast City Hall to Dublin Airport: the owner's example with public landmarks and a fictional fare. */
const DUBLIN_NEW_YEAR: QuoteClarityInput = {
  trigger: "festive_quotation",
  journey: {
    pickupAddress: "Belfast City Hall, Donegall Square, Belfast BT1 5GS",
    dropoffAddress: "Dublin Airport Terminal 1",
    airportCode: "DUB",
    fromAirport: false,
    returnJourney: false,
    outboundDate: "2027-01-01",
    outboundTime: "10:00",
    vehicleType: SALOON,
    passengers: 2,
  },
  fixedTotalGbp: 300,
  status: "bookable",
  bookingLinkAvailable: true,
  engine: { outboundFixedGbp: 4 },
  outboundAirportAccessGbp: 0,
  route: { distanceKm: 98 * 1.609344, durationMinutes: 120 },
  // The labelled illustration is off by default: this setting is an explicit choice, used here for the example only.
  meter: { crossBorder: "illustration" },
  now: new Date("2026-12-29T12:00:00Z"),
};

check("a journey across the border has no meter figure; the reassurance and the fixed price do not depend on one", () => {
  const result = clarity({ ...DUBLIN_NEW_YEAR, meter: {} });
  assert.equal(result.festiveJourneyDate, true);
  assert.equal(result.comparison, null);
  assert.deepEqual(result.message.comparison, []);
  assert.equal(result.message.comparisonOmitted, "no_supportable_estimate");
  assert.match(result.message.reassurance, /^Book with confidence\./);
  assert.equal(result.message.price, "Your fixed fare is £300.");
  for (const text of all(result.message)) assert.doesNotMatch(text, /meter|tariff|For comparison|For illustration|Illustration only/i);
});

check("owner's example by explicit choice: an illustration with the border limit stated beside it, and no unverified toll added", () => {
  const result = clarity(DUBLIN_NEW_YEAR);
  assert.deepEqual(result.message.comparison, [
    "For illustration only: if the Northern Ireland maximum meter tariff applied to the whole journey, based on 98 miles at Rate 4 (Christmas and New Year), the meter would show around £359–£376 " +
      "(assumes 0–30 minutes of extra waiting; tolls and airport charges excluded, though your fixed fare includes them).",
    "The Northern Ireland meter is not confirmed to apply across the border, so this is an illustration, not a competing fare, and actual metered fares vary.",
  ]);
  assert.equal(result.message.price, "Your fixed fare is £300.");
  assert.match(renderQuoteValueVoice(result.message), /As an illustration only, if the Northern Ireland maximum meter tariff applied to the whole journey, it would show around 359 to 376 pounds\. That is at the Christmas and New Year rate\. It allows for up to 30 minutes of extra waiting and leaves out tolls and airport charges, which our fixed fare includes\. The Northern Ireland meter is not confirmed to apply across the border, so that is not a competing fare, and real metered fares vary\.$/);
});

check("a festive-date journey inside Northern Ireland carries a verified comparison at Rate 4", () => {
  // Newry to Belfast International on New Year's Day: 49 miles, fictional fixed fare £186 including £3 access.
  const result = clarity({
    trigger: "festive_quotation",
    journey: {
      pickupAddress: fictionalCustomer(4).address, dropoffAddress: "Belfast International Airport", airportCode: "BFS", fromAirport: false,
      returnJourney: false, outboundDate: "2027-01-01", outboundTime: "10:00", vehicleType: SALOON, passengers: 2, terminalAccessIncluded: true,
    },
    fixedTotalGbp: 186,
    status: "bookable",
    bookingLinkAvailable: true,
    engine: { outboundFixedGbp: 0 },
    outboundAirportAccessGbp: 3,
    route: { distanceKm: 49 * 1.609344, durationMinutes: 62 },
    now: new Date("2026-12-29T12:00:00Z"),
  });
  assert.equal(result.festiveJourneyDate, true);
  const low = meter(4, 0, 49 * 1.609344);
  const high = meter(4, 1800, 49 * 1.609344);
  assert.deepEqual([low, high], [18180, 19900]);
  assert.equal(result.comparison?.fixedLikeForLikePence, 18300, "£186 less the £3 access the estimate leaves out");
  assert.equal(result.comparison?.fixedPosition, "fixed_within_range");
  assert.deepEqual(result.message.comparison, [
    "For comparison, based on 49 miles at Rate 4 (Christmas and New Year), an indicative Northern Ireland Class A/B maximum-meter fare is around £181–£199 " +
      "(assumes 0–30 minutes of extra waiting; tolls and airport charges excluded, though your fixed fare includes them).",
    "It is an estimate, not a quote, and actual metered fares vary.",
  ]);
});

check("the four festive dates carry the comparison with the first quotation; Rate 4 only inside its hours", () => {
  for (const [date, festive] of [["2026-12-24", true], ["2026-12-25", true], ["2026-12-31", true], ["2027-01-01", true], ["2026-12-26", false], ["2027-02-10", false]] as const) {
    assert.equal(clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: date } }).festiveJourneyDate, festive, date);
  }
  assert.equal(clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "2027-12-25" } }).festiveJourneyDate, true, "the return journey's date counts");
  // New Year's Eve 2026 (a Thursday) at 10am is outside Rate 4's hours: the ordinary weekday rate is used and named.
  const eve = (time: string) => clarity({ ...ONE_WAY, trigger: "festive_quotation", journey: { ...ONE_WAY.journey, outboundDate: "2026-12-31", outboundTime: time }, now: new Date("2026-12-20T12:00:00Z") });
  const eveMorning = eve("10:00").message.comparison.join(" ");
  assert.match(eveMorning, /at Rate 1 \(weekday daytime\), an indicative/);
  assert.doesNotMatch(eveMorning, /Rate 4/);
  // The same journey at 9pm that evening is inside them.
  const eveNight = eve("21:00").message.comparison.join(" ");
  assert.match(eveNight, /at Rate 4 \(Christmas and New Year\), an indicative/);
  assert.doesNotMatch(eveNight, /Rate 3|Illustration only/);
  // At 7.15pm it runs into 8pm: both rates are covered and the higher one is not assumed for the whole journey.
  assert.match(eve("19:15").message.comparison.join(" "), /at Rate 1 to Rate 4, as your journey is close to a change of rate, an indicative/);
});

check("the bank-holiday illustration: one rate on every journey, labelled hypothetical, naming the journey it does not apply to", () => {
  // A weekday one-way: hypothetical for the journey.
  const oneWay = clarity(ONE_WAY).message.comparison;
  assert.match(oneWay[0]!, /at Rate 1 \(weekday daytime\)/);
  assert.equal(oneWay[2], `Illustration only: the weekend and bank-holiday rate (Rate 3) would give around £${pounds(meter(3))}–£${pounds(meter(3, 1800))}. It does not apply at your journey time.`);
  // On a Saturday Rate 3 is the real rate, so there is no second, hypothetical figure.
  const saturday = clarity({ ...ONE_WAY, journey: { ...ONE_WAY.journey, outboundDate: "2027-02-13" } }).message.comparison;
  assert.match(saturday[0]!, /at Rate 3 \(weekend and bank holiday\)/);
  assert.equal(saturday.length, 2);

  // Mixed (review, 29 Dec 2026): out on Wednesday at the weekday rate, back on Saturday at the weekend rate.
  // The illustration is Rate 3 on BOTH journeys, and it is hypothetical for the outbound journey only.
  const mixed = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "2027-02-13", returnTime: "15:00" }, fixedTotalGbp: 82 });
  const [out, back] = mixed.comparison!.legs;
  assert.deepEqual([out!.ok && out!.lowRate, back!.ok && back!.lowRate], [1, 3]);
  assert.match(mixed.message.comparison[0]!, /at Rate 1 out and Rate 3 back, an indicative/);
  assert.equal(
    mixed.message.comparison[2],
    `Illustration only: the weekend and bank-holiday rate (Rate 3) on both journeys would give around £${pounds(2 * meter(3))}–£${pounds(2 * meter(3, 1800))}. It does not apply to your outbound journey as booked.`,
  );
  assert.equal(mixed.comparison!.rate3Illustration!.lowPence, 2 * meter(3), "never one journey at Rate 3 plus the other at a different rate");
  assert.doesNotMatch(mixed.message.comparison.join(" "), /does not apply at your journey times/);
  // The other way round: out on Saturday, back on a weekday.
  const reversed = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: "2027-02-13" } });
  assert.match(reversed.message.comparison[2]!, /It does not apply to your return journey as booked\.$/);

  // Mixed festive and ordinary: out on Wednesday 23 Dec, back on Christmas Day. No bank-holiday line at all.
  const festiveMixed = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: "2026-12-23", returnDate: "2026-12-25", returnTime: "11:00" }, now: new Date("2026-12-01T12:00:00Z") });
  assert.match(festiveMixed.message.comparison[0]!, /at Rate 1 out and Rate 4 back, an indicative/);
  assert.equal(festiveMixed.message.comparison.length, 2);
  assert.equal(festiveMixed.comparison!.rate3Illustration, null);
  for (const text of all(festiveMixed.message)) assert.doesNotMatch(text, /Rate 3|bank.holiday/i);
  // A substitute bank holiday whose treatment is unverified: both rates are covered and nothing is called hypothetical.
  const substitute = clarity({ ...ONE_WAY, journey: { ...ONE_WAY.journey, outboundDate: "2026-12-28" }, now: new Date("2026-12-01T12:00:00Z") }).message.comparison;
  assert.match(substitute[0]!, /at Rate 1 to Rate 3, as it is a bank holiday period, an indicative/);
  assert.equal(substitute.length, 2);
  // It can be turned off.
  assert.equal(clarity({ ...ONE_WAY, meter: { includeRate3Illustration: false } }).message.comparison.length, 2);
});

check("a return across the border: no figure by default; by explicit choice only the journey that starts in Northern Ireland is illustrated", () => {
  const dublinReturn: QuoteClarityInput = {
    ...DUBLIN_NEW_YEAR,
    trigger: "price_objection",
    journey: { ...DUBLIN_NEW_YEAR.journey, returnJourney: true, outboundDate: "2027-03-04", outboundTime: "05:30", returnDate: "2027-03-11", returnTime: "22:40" },
    fixedTotalGbp: 395,
    // £200 and £215 before discount, including £4 (out) and £9 (back) of tolls and parking. Vehicle fares
    // £196 + £206 = £402, 5% = £20.10 -> £381.90, + £13 = £394.90, charged as £395.
    engine: { outboundOneWayBeforeAccessGbp: 200, returnOneWayBeforeAccessGbp: 215, outboundFixedGbp: 4, returnFixedGbp: 9 },
    outboundAirportAccessGbp: 0,
    returnAirportAccessGbp: 0,
    returnDiscountRate: 0.05,
    returnIsOutboundReversed: true,
    now: new Date("2027-02-01T12:00:00Z"),
  };
  const byDefault = clarity({ ...dublinReturn, meter: {} });
  assert.equal(byDefault.comparison, null);
  assert.deepEqual(byDefault.message.comparison, []);
  assert.equal(byDefault.message.price, "Your fixed return fare is £395, including your 5% return discount (a saving of £20.10). Outbound £190.25; return £204.75.");

  const result = clarity(dublinReturn);
  assert.ok(result.legs?.ok);
  assert.equal(result.legs.outbound.amountPence + result.legs.return.amountPence, 39500);
  assert.equal(result.comparison?.complete, false);
  const text = result.message.comparison.join(" ");
  assert.match(text, /^For illustration only, for your outbound journey \(£190\.25 in your quote\): if the Northern Ireland maximum meter tariff applied to the whole journey, based on 98 miles at Rate 1 to Rate 2, as your journey is close to a change of rate, the meter would show around £\d+–£\d+ \(/);
  assert.match(text, /We give no estimate for your return journey: it starts in the Republic of Ireland, where taxis have their own separate tariff\./);
  assert.match(text, /not confirmed to apply across the border/);
  assert.doesNotMatch(text, /for both journeys|Rate 3/);
  // Without reliable journey amounts there is nothing to set one journey's estimate beside: left out.
  assert.deepEqual(clarity({ ...dublinReturn, fixedTotalGbp: 560, engine: null }).message.comparison, []);
});

check("benefits are the journey's own, from the shared list: all of them on a first quotation, one sentence on a reply", () => {
  const first = clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" });
  assert.equal(first.message.length, "full");
  assert.deepEqual(first.message.benefits, [
    "Terminal drop-off and pick-up included – no extra airport access fee",
    "Flight monitoring on your airport collection",
    "Outward journey: 10 minutes' complimentary waiting at your pickup address",
    "Return journey: up to 60 minutes' complimentary waiting from landing",
    "Live driver updates – on the way & arrived",
    "Free cancellation up to 24 hours before collection",
  ]);
  assert.equal(first.message.covers, "Our agreed fare covers the whole private vehicle and the charges already in your quote.");
  const firstText = renderQuoteValueWhatsApp(first.message);
  for (const line of first.message.benefits) assert.ok(firstText.includes(`✓ ${line}`), line);

  const reply = clarity(AIRPORT_RETURN);
  assert.equal(reply.message.length, "brief");
  assert.equal(
    reply.message.benefitsReminder,
    "Our agreed fare covers the whole private vehicle and the charges already in your quote, with flight monitoring, up to 60 minutes' waiting on your airport collection and free cancellation up to 24 hours before collection.",
  );
  const replyText = renderQuoteValueWhatsApp(reply.message);
  assert.ok(replyText.includes(reply.message.benefitsReminder));
  assert.doesNotMatch(replyText, /✓|Terminal drop-off/, "the benefits of the earlier quotation are not listed again");
  assert.equal((replyText.match(/fixed regardless of traffic/g) ?? []).length, 1, "the traffic promise is made once, in the reassurance");

  // An address-to-address journey has no flight to monitor and no terminal access.
  const local: QuoteClarityInput = {
    ...AIRPORT_RETURN,
    journey: { ...AIRPORT_RETURN.journey, dropoffAddress: "4 Sample Avenue, Bangor BT20 3AA", airportCode: null, terminalAccessIncluded: false },
    outboundAirportAccessGbp: 0, returnAirportAccessGbp: 0, fixedTotalGbp: 76,
  };
  assert.deepEqual(clarity(local).message.benefits, [
    "10 minutes' complimentary waiting at your pickup address",
    "Live driver updates – on the way & arrived",
    "Free cancellation up to 24 hours before collection",
  ]);
  assert.match(clarity(local).message.benefitsReminder, /, with 10 minutes' waiting at your pickup and free cancellation up to 24 hours before collection\.$/);
  // Pickup in six hours: driver details "as soon as assigned", and no free cancellation is offered.
  const soon = clarity({ ...AIRPORT_RETURN, now: new Date("2027-02-10T03:30:00Z") });
  assert.ok(soon.message.reassurance.includes(DRIVER_DETAILS_SHORT_NOTICE));
  assert.ok(!soon.message.reassurance.includes(DRIVER_DETAILS_NORMAL));
  assert.ok(!soon.message.benefits.some((line) => /cancellation/i.test(line)));
  assert.doesNotMatch(soon.message.benefitsReminder, /cancellation/i);
});

check("the reply to a price objection is brief; a first quotation keeps every benefit", () => {
  const reply = renderQuoteValueWhatsApp(clarity(AIRPORT_RETURN).message);
  const withoutIllustration = renderQuoteValueWhatsApp(clarity({ ...AIRPORT_RETURN, meter: { includeRate3Illustration: false } }).message);
  const first = renderQuoteValueWhatsApp(clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }).message);
  // The first version of this reply ran to 1,354 characters and listed every benefit again. For this
  // example it is now 1,161 with the bank-holiday line, 1,013 without it and 646 with no estimate.
  // The owner's reassurance wording is 242 of those and the estimate sentence 302.
  assert.ok(reply.length <= 1180, `reply is ${reply.length} characters`);
  assert.ok(withoutIllustration.length <= 1030, `reply without the illustration is ${withoutIllustration.length} characters`);
  assert.ok(reply.length < first.length);
  assert.deepEqual(
    reply.split("\n\n").map((paragraph) => paragraph.slice(0, 18)),
    ["I understand. Book", "Your fixed return ", "For comparison, ba", "Illustration only:", "Our agreed fare co", "You can book onlin"],
    "reassurance, price, estimate, the labelled illustration on its own, what the fare covers, booking line",
  );
  // With no estimate to give, it is shorter still.
  assert.ok(renderQuoteValueWhatsApp(clarity({ ...AIRPORT_RETURN, route: null }).message).length <= 660);
});

check("WhatsApp, email and phone wording", () => {
  const result = clarity(AIRPORT_RETURN);
  const whatsapp = renderQuoteValueWhatsApp(result.message);
  assert.match(whatsapp, /^I understand\. Book with confidence\./);
  assert.match(whatsapp, /Your fixed return fare is \*£82\*, including/);
  assert.ok(whatsapp.length < 4096, `WhatsApp text is ${whatsapp.length} characters`);
  const festive = renderQuoteValueWhatsApp(clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }).message);
  assert.match(festive, /^Book with confidence\./, "no 'I understand' on a first quotation");
  assert.match(festive, /\n✓ Live driver updates – on the way & arrived\n/);

  const html = renderQuoteValueEmailHtml(result.message, BRAND);
  assert.match(html, /^<p [^>]*color:#071C38;font-weight:bold;[^>]*>Book with confidence<\/p>\n<p [^>]*>Our service runs 24\/7, and once your booking is confirmed/);
  assert.doesNotMatch(html, /<script|javascript:|onerror=|<table/i);
  assert.match(renderQuoteValueEmailHtml(clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }).message, BRAND), /<table role="presentation"/);
  assert.match(renderQuoteValueEmailHtml({ ...result.message, price: "Your fixed fare is £41 <b>&</b>." }, BRAND), /&lt;b&gt;&amp;&lt;\/b&gt;/);
  assert.match(renderQuoteValueEmailText(result.message), /^Book with confidence\./);
});

check("the spoken version: the estimate is never said without its tariff, waiting assumption, what it leaves out and its limits", () => {
  const result = clarity(AIRPORT_RETURN);
  const voice = renderQuoteValueVoice(result.message);
  assert.match(voice, /^I understand\. Our service runs 24 hours a day, 7 days a week, and once your booking is confirmed your collection is guaranteed/);
  assert.match(voice, /82 pounds, including your 5 percent return discount, a saving of 4 pounds\. Outbound 39 pounds 10; return 42 pounds 90\./);
  assert.match(
    voice,
    /For comparison, the legal maximum meter fare for a taxi in Northern Ireland would be around 74 to 90 pounds for both journeys\. That is at the weekday daytime rate out and the weekday night rate back\. It allows for up to 30 minutes of extra waiting on each journey and leaves out tolls and airport charges, which our fixed fare includes\. It's only an estimate of the maximum, not a quote, and real metered fares vary\.$/,
  );
  // Every spoken estimate, whatever the journey, carries all four: tariff, waiting, scope, caveat.
  const spokenCases = [
    AIRPORT_RETURN,
    ONE_WAY,
    { ...ONE_WAY, engine: null },
    { ...ONE_WAY, meter: { highDelayMinutes: 0 } },
    { ...ONE_WAY, journey: { ...ONE_WAY.journey, outboundDate: "2026-12-31", outboundTime: "19:15" }, now: new Date("2026-12-20T12:00:00Z") },
    { ...ONE_WAY, journey: { ...ONE_WAY.journey, outboundDate: "2027-01-01" }, now: new Date("2026-12-29T12:00:00Z") },
    { ...ONE_WAY, journey: { ...ONE_WAY.journey, passengers: 6 } },
    { ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "2027-02-13" } },
  ] as QuoteClarityInput[];
  for (const input of spokenCases) {
    const spoken = renderQuoteValueVoice(clarity(input).message);
    assert.match(spoken, /would be around \d+(?: to \d+)? pounds/);
    assert.match(spoken, /That (?:is at|covers) the [A-Za-z ]+ rate/, "the tariff");
    assert.match(spoken, /It allows for (?:up to \d+ minutes of extra waiting|no extra waiting)/, "the waiting assumption");
    assert.match(spoken, /leaves out tolls/, "what is left out");
    assert.match(spoken, /only an estimate of the maximum, not a quote, and real metered fares vary\.$/, "the limits");
    assert.doesNotMatch(spoken, /[£()–*✓]|\bNI\b|My Airport Taxi|anything else|Rate \d|Illustration/);
  }
  assert.match(renderQuoteValueVoice(clarity({ ...ONE_WAY, journey: { ...ONE_WAY.journey, passengers: 6 } }).message), /It includes the meter's charge of 1 pound for each passenger after the fourth\./);
  // No estimate: no number, no mention of a meter, no booking link.
  const none = renderQuoteValueVoice(clarity({ ...AIRPORT_RETURN, route: null }).message);
  assert.match(none, /Outbound 39 pounds 10; return 42 pounds 90\.$/);
  assert.doesNotMatch(none, /meter|comparison|booking link/i);
});

check("Northern Ireland or the Republic of Ireland: only when it can be told safely", () => {
  assert.equal(meterJurisdictionOf({ address: customer.address }), "NI");
  assert.equal(meterJurisdictionOf({ address: "Belfast International Airport" }), "NI");
  assert.equal(meterJurisdictionOf({ airportCode: "bhd" }), "NI");
  assert.equal(meterJurisdictionOf({ address: "Dublin Airport Terminal 2" }), "ROI");
  assert.equal(meterJurisdictionOf({ airportCode: "DUB" }), "ROI");
  assert.equal(meterJurisdictionOf({ address: "10 Sample Street, Dublin, D02 XY45", countryCode: "IE" }), "ROI");
  assert.equal(meterJurisdictionOf({ address: "10 Sample Street, Dundalk, Co. Louth" }), "ROI");
  assert.equal(meterJurisdictionOf({ address: "5 Example Road, Belfast" }), "NI");
  // A made-up address that names both Dublin and Belfast, as a street called after Dublin would.
  assert.equal(meterJurisdictionOf({ address: "21 Example Road, Dublin Quarter, Belfast BT2 1AA" }), "NI", "a Belfast postcode settles it");
  assert.equal(meterJurisdictionOf({ address: "21 Example Road, Dublin Quarter, Belfast" }), "unknown", "reads as both: no estimate rather than a guess");
  assert.equal(meterJurisdictionOf({ address: "The Example Hotel" }), "unknown");
  assert.equal(meterJurisdictionOf({ address: "" }), "unknown");
  assert.equal(meterJurisdictionOf({ address: "12 Example Street, Lisburn BT28 1AA", countryCode: "IE" }), "unknown", "the postcode and the country disagree");
});

check("an out-of-area pickup: said only on the server's own record of the quotation, never inferred, and the estimate does not change", () => {
  const newry = fictionalCustomer(4); // 15 Example Close, Newry BT34 1AA
  // Fictional fares: £118 out and £120 back, 5% off the two, £3 airport charge each way: £232.10, quoted as £232.
  const base: QuoteClarityInput = {
    ...AIRPORT_RETURN,
    journey: { ...AIRPORT_RETURN.journey, pickupAddress: newry.address },
    fixedTotalGbp: 232,
    engine: { outboundOneWayBeforeAccessGbp: 118, returnOneWayBeforeAccessGbp: 120, outboundFixedGbp: 0, returnFixedGbp: 0 },
    route: { distanceKm: 84, durationMinutes: 66 },
  };
  const record: QuotePositioningRecord = { chargeInFare: true, measuredTo: "pickup", fareBasis: "engine" };
  const without = clarity(base);
  const withIt = clarity({ ...base, positioning: record });

  // The owner's wording, word for word. Inside a value message the traffic sentence is the reassurance's.
  assert.equal(OUT_OF_AREA_PICKUP, "Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any necessary travel to reach you.");
  assert.equal(OUT_OF_AREA_PICKUP_STANDALONE, `${OUT_OF_AREA_PICKUP} Once your booking is confirmed, your agreed fare will not increase because of traffic.`);
  assert.equal(withIt.message.outOfArea, OUT_OF_AREA_PICKUP);
  assert.equal(without.message.outOfArea, "");

  // Where it goes: after the price, before the estimate, in every channel.
  const whatsapp = renderQuoteValueWhatsApp(withIt.message);
  assert.deepEqual(
    whatsapp.split("\n\n").map((paragraph) => paragraph.slice(0, 18)),
    ["I understand. Book", "Your fixed return ", "Our service is bas", "For comparison, ba", "Illustration only:", "Our agreed fare co", "You can book onlin"],
  );
  const emailText = renderQuoteValueEmailText(withIt.message);
  const emailHtml = renderQuoteValueEmailHtml(withIt.message, BRAND);
  const voice = renderQuoteValueVoice(withIt.message);
  for (const text of [whatsapp, emailText, emailHtml]) {
    assert.ok(text.includes(OUT_OF_AREA_PICKUP));
    assert.ok(text.indexOf("Your fixed return fare") < text.indexOf(OUT_OF_AREA_PICKUP) && text.indexOf(OUT_OF_AREA_PICKUP) < text.indexOf("For comparison"));
    assert.equal(text.match(/traffic/g)?.length, 1, "the traffic point is made once, by the reassurance");
  }
  assert.match(voice, /We are based in Belfast, so for a pickup outside the Belfast area your fixed quote already allows for the travel to reach you\./);
  assert.ok(voice.indexOf("We are based in Belfast") < voice.indexOf("For comparison"));
  assert.doesNotMatch(voice, /\bNI\b|My Airport Taxi/);

  // Nothing private: no amount for the travel, no mileage to the pickup, no base address.
  for (const text of [whatsapp, emailText, emailHtml, voice]) {
    assert.doesNotMatch(text, /£22\b|22 pounds|Glengormley|BT36|drive charge|positioning/i);
  }
  assert.doesNotMatch(OUT_OF_AREA_PICKUP_STANDALONE, /£|\d|mile/);

  // The estimate is the passenger journey's alone: the record changes one paragraph and nothing else.
  assert.deepEqual(withIt.message.comparisonFacts, without.message.comparisonFacts);
  assert.deepEqual(withIt.message.comparison, without.message.comparison);
  assert.deepEqual(withIt.comparison, without.comparison);
  assert.deepEqual(withIt.legs, without.legs);
  assert.equal(withIt.message.price, without.message.price);
  assert.match(withIt.message.comparison.join(" "), /based on 52\.2 miles each way/, "the road distance of the passenger journey");
  assert.equal(whatsapp.replace(`${OUT_OF_AREA_PICKUP}\n\n`, ""), renderQuoteValueWhatsApp(without.message));

  // The reply stays one message: the owner's two sentences add 141 characters and a paragraph break.
  assert.equal(OUT_OF_AREA_PICKUP.length, 141);
  assert.ok(whatsapp.length <= 1330, `out-of-area reply is ${whatsapp.length} characters`);

  // Never inferred. An address outside Belfast, a long route or a high price says nothing by itself.
  assert.equal(pickupPositioningFact(record, true), "from_belfast");
  assert.equal(pickupPositioningFact(record, false), "from_belfast");
  const silent: Array<[string, QuotePositioningRecord | null | undefined, boolean]> = [
    ["no record", undefined, true],
    ["no record", null, true],
    ["no charge in the fare", { ...record, chargeInFare: false }, true],
    ["charge not known", { ...record, chargeInFare: null }, true],
    ["charge missing", { measuredTo: "pickup", fareBasis: "engine" }, true],
    ["an amount instead of yes or no", { ...record, chargeInFare: 22 as unknown as boolean }, true],
    ["charge as text", { ...record, chargeInFare: "yes" as unknown as boolean }, true],
    ["a Smart Journey fare: the driver is already on the way", { ...record, fareBasis: "smart_journey" }, true],
    ["a special price", { ...record, fareBasis: "special_price" }, true],
    ["an owner-typed price", { ...record, fareBasis: "owner_entered" }, true],
    ["how the fare was set is not recorded", { ...record, fareBasis: null }, true],
    ["how the fare was set is missing", { chargeInFare: true, measuredTo: "pickup" }, true],
    ["which end is not recorded", { ...record, measuredTo: null }, true],
    ["a one-way collection at the airport: the far end is the drop-off", { ...record, measuredTo: "dropoff" }, false],
  ];
  for (const [why, positioning, returnJourney] of silent) {
    assert.equal(pickupPositioningFact(positioning, returnJourney), null, why);
    const input: QuoteClarityInput = returnJourney ? { ...base, positioning } : { ...ONE_WAY, journey: { ...ONE_WAY.journey, pickupAddress: newry.address }, positioning };
    const message = clarity(input).message;
    assert.equal(message.outOfArea, "", why);
    for (const text of all(message)) assert.doesNotMatch(text, /based in Belfast/, why);
  }
  // A return collects at both ends in turn, so its record supports the wording whichever end was measured.
  assert.equal(pickupPositioningFact({ ...record, measuredTo: "dropoff" }, true), "from_belfast");
  // A one-way from the out-of-area address does.
  const oneWay = clarity({ ...ONE_WAY, journey: { ...ONE_WAY.journey, pickupAddress: newry.address }, positioning: record });
  assert.equal(oneWay.message.outOfArea, OUT_OF_AREA_PICKUP);
  // And a quotation that cannot be booked yet still shows nothing at all.
  assert.equal(buildQuoteClarity({ ...base, positioning: record, status: "awaiting_owner_approval" }), null);
  assert.equal(buildQuoteClarity({ ...base, positioning: record, status: "expired" }), null);
});

check("connected only through the switched fare explanation: no channel builds an estimate, a journey amount or the wording itself", () => {
  // scripts/check-fare-explanation.ts runs each channel with the switches off (today's messages) and on.
  const direct = [
    "shared/whatsapp-quote-bot.ts", "shared/whatsapp-quote-card.ts", "shared/quick-quote.ts", "shared/voice-quote.ts",
    "shared/saved-quote-emails.ts", "shared/saved-quote-branded.ts", "shared/website-fare-breakdown.ts", "shared/booking-notifications.ts",
    "workers/addresses/src/whatsapp-handlers.ts", "workers/addresses/src/quick-quote-handlers.ts",
    "workers/addresses/src/quote-handlers.ts", "workers/addresses/src/saved-quote-handlers.ts", "workers/addresses/src/index.ts",
    "src/components/QuoteCard.tsx", "src/components/QuoteFareTrust.tsx",
  ];
  for (const file of direct) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /from "[^"]*(?:quote-clarity|quote-value-message|ni-taxi-meter)"/, `${file} must go through shared/fare-explanation.ts`);
    if (file !== "src/components/QuoteFareTrust.tsx") assert.doesNotMatch(source, /return-leg-breakdown/, `${file} must not work out journey amounts`);
  }
  // Every Worker channel that uses it reads the owner's switch first.
  for (const file of ["whatsapp-handlers", "quick-quote-handlers", "saved-quote-handlers", "voice-quote"]) {
    assert.match(readFileSync(`workers/addresses/src/${file}.ts`, "utf8"), /readFareExplanationSettings\(/, file);
  }
  // Follow-ups, reminders and the follow-up email are untouched: they never use it.
  for (const file of ["whatsapp-follow-up", "quote-contact-followup", "voice-followup", "unfinished-payment"]) {
    assert.doesNotMatch(readFileSync(`workers/addresses/src/${file}.ts`, "utf8"), /fare-explanation|quote-value-message|ni-taxi-meter/, file);
  }
});

console.log("\nAll value message checks passed.");
