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
import { buildQuoteClarity, meterJurisdictionOf, type QuoteClarityInput } from "../shared/quote-clarity";
import {
  DRIVER_DETAILS_NORMAL,
  DRIVER_DETAILS_SHORT_NOTICE,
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
  engine: { outboundOneWayBeforeAccessGbp: 38, returnOneWayBeforeAccessGbp: 42 },
  outboundAirportAccessGbp: 3,
  returnAirportAccessGbp: 3,
  returnDiscountRate: 0.05,
  route: { distanceKm: 28.4, durationMinutes: 32 },
  now: NOW,
};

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
    const reassurance = text.indexOf("Once your booking is confirmed");
    const price = text.indexOf("Your fixed return fare is");
    const comparison = text.search(/For comparison/);
    assert.ok(reassurance >= 0 && price > reassurance && comparison > price, text.slice(0, 200));
  }
  assert.match(result.message.reassurance, /^Book with confidence\. Once your booking is confirmed, your driver is arranged for your agreed pickup, day or night\./);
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
  const oneWay = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnJourney: false }, fixedTotalGbp: 41, engine: null });
  assert.equal(oneWay.message.price, "Your fixed fare is £41.");
  assert.equal(oneWay.legs, null);

  const noDiscount = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 86, returnDiscountRate: 0 });
  assert.equal(noDiscount.message.price, "Your fixed return fare is £86. Outbound £41; return £45.");

  // The owner typed £240 and nothing else: no journey amount is invented, and none is half of the total.
  const totalOnly = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null });
  assert.equal(totalOnly.message.price, "Your fixed return fare is £240 for both journeys.");
  assert.doesNotMatch(renderQuoteValueWhatsApp(totalOnly.message), /Outbound|£120/);

  // Engine figures that no longer explain the total (the owner changed the price): the same.
  const changed = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 70 });
  assert.deepEqual(changed.legs, { ok: false, reason: "components_do_not_reconcile" });
  assert.equal(changed.message.price, "Your fixed return fare is £70 for both journeys.");

  const ownerLegs = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null, ownerEnteredLegs: { outboundGbp: "115", returnGbp: "125" } });
  assert.equal(ownerLegs.message.price, "Your fixed return fare is £240. Outbound £115; return £125.");
  const badOwnerLegs = clarity({ ...AIRPORT_RETURN, fixedTotalGbp: 240, engine: null, ownerEnteredLegs: { outboundGbp: "115", returnGbp: "120" } });
  assert.equal(badOwnerLegs.message.price, "Your fixed return fare is £240 for both journeys.", "amounts that do not add up are not shown");
});

check("the comparison states the rate, the distance, the assumptions and both limits; figures come from the meter module", () => {
  const result = clarity(AIRPORT_RETURN);
  const text = result.message.comparison.join(" ");
  const miles = 17.6;
  assert.ok(result.comparison?.complete);
  const out = niMeterFarePence(1, kmToDeciYards(28.4), 0) + 300;
  assert.equal(result.comparison.legs[0]!.ok && result.comparison.legs[0]!.lowPence, out, "Rate 1, no delay, plus the same £3 access");
  assert.equal(
    text,
    `For comparison: at the Northern Ireland maximum meter tariff for your journey times (Rate 1 out, Rate 2 back), a metered taxi for ${miles} miles each way would show ${result.comparison.total!.label} for both journeys. ` +
      "That allows for 0 to 15 minutes of waiting or slow traffic on each journey and includes the same £6 of tolls and airport charges as your quote. " +
      "It is an estimate of the legal maximum for Class A and B taxis, not a quote, and actual metered fares vary.",
  );
  assert.equal(result.message.comparisonOmitted, null);
});

check("the fixed fare is never called cheaper, and nothing is promised that the service does not give", () => {
  const cases = [
    clarity(AIRPORT_RETURN),
    clarity({ ...AIRPORT_RETURN, comparisonWhenFixedAbove: "show", fixedTotalGbp: 150, engine: { outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76 } }),
    clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }),
  ];
  for (const result of cases) {
    for (const text of all(result.message)) {
      assert.doesNotMatch(text, /cheaper|cheapest|save money|saving you|less than a (?:metered )?taxi|beat|guarantee|Wi-?Fi|charging|instant|24\/7 (?:driver|staff)|always available|discount code|% off if/i, text);
      assert.match(text, /Your fixed return fare is/);
    }
  }
  // "book online 24/7" is the approved wording; drivers are never described as 24/7.
  assert.equal(cases[0]!.message.closing, "You can book online 24/7 with your booking link.");
  // No automatic concession: the message carries no new price, offer or deadline.
  assert.doesNotMatch(renderQuoteValueWhatsApp(cases[0]!.message), /new price|book now|today only|limited|hurry|last chance/i);
});

check("when the fixed fare is above the estimate the comparison is left out, and the fixed fare is still shown", () => {
  // The same journeys quoted at £150: well above the estimate.
  const dear = { ...AIRPORT_RETURN, fixedTotalGbp: 150, engine: { outboundOneWayBeforeAccessGbp: 76, returnOneWayBeforeAccessGbp: 76 } };
  const omitted = clarity(dear);
  assert.equal(omitted.comparison?.fixedPosition, "fixed_above_range");
  assert.deepEqual(omitted.message.comparison, []);
  assert.equal(omitted.message.comparisonOmitted, "fixed_fare_above_estimate");
  const text = renderQuoteValueWhatsApp(omitted.message);
  assert.match(text, /Your fixed return fare is \*£150\*/);
  assert.doesNotMatch(text, /meter|For comparison/i);
  // The owner can choose to state it anyway.
  const shown = clarity({ ...dear, comparisonWhenFixedAbove: "show" });
  assert.equal(shown.message.comparisonOmitted, null);
  assert.match(shown.message.comparison.join(" "), /For comparison/);
  // At or below the top of the estimate it is always included.
  assert.equal(clarity(AIRPORT_RETURN).comparison?.fixedPosition, "fixed_within_range");
});

check("no comparison without a route, a date, a known place, or for Business Class; the rest of the message stands", () => {
  const reasonOf = (input: QuoteClarityInput) => {
    const result = clarity(input);
    assert.deepEqual(result.message.comparison, []);
    assert.equal(result.message.comparisonOmitted, "no_supportable_estimate");
    assert.match(result.message.reassurance, /Book with confidence/);
    assert.match(result.message.price, /Your fixed return fare is £82/);
    return result.comparison;
  };
  assert.equal(reasonOf({ ...AIRPORT_RETURN, route: null }), null, "no mileage");
  assert.equal(reasonOf({ ...AIRPORT_RETURN, route: { distanceKm: 28.4 } }), null, "no driving time");
  assert.equal(reasonOf({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: "", outboundTime: "", returnDate: "", returnTime: "" } }), null, "no date");
  assert.equal(reasonOf({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, pickupAddress: "The Example Hotel" } }), null, "a place that cannot be put in Northern Ireland or the Republic");
  assert.equal(reasonOf({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, vehicleType: "Executive Saloon (1–4 passengers)" } }), null, "Business Class is exempt from the meter");
});

check("request-only journeys: no price, no comparison, no message", () => {
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, requestOnly: true }), null);
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, fixedTotalGbp: 0 }), null);
  assert.equal(buildQuoteClarity({ ...AIRPORT_RETURN, fixedTotalGbp: Number.NaN }), null);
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
  engine: { outboundFixedGbp: 4 },
  route: { distanceKm: 98 * 1.609344, durationMinutes: 120 },
  // The labelled illustration is off by default: these two settings are the owner's explicit choice in the example.
  meter: { highDelayMinutes: 30, crossBorder: "illustration" },
  now: new Date("2026-12-29T12:00:00Z"),
};

check("a journey across the border has no meter figure; the reassurance and the fixed price do not depend on one", () => {
  const result = clarity({ ...DUBLIN_NEW_YEAR, meter: { highDelayMinutes: 30 } });
  assert.equal(result.festiveJourneyDate, true);
  assert.equal(result.comparison, null);
  assert.deepEqual(result.message.comparison, []);
  assert.equal(result.message.comparisonOmitted, "no_supportable_estimate");
  assert.match(result.message.reassurance, /^Book with confidence\./);
  assert.equal(result.message.price, "Your fixed fare is £300.");
  for (const text of all(result.message)) assert.doesNotMatch(text, /meter|tariff|For comparison|For illustration/i);
});

check("owner's example by explicit choice: an illustration with the border limit stated in the same paragraph", () => {
  const result = clarity(DUBLIN_NEW_YEAR);
  const text = result.message.comparison.join(" ");
  assert.match(text, /^For illustration only: if the Northern Ireland maximum meter tariff \(Rate 4, Christmas and New Year\) applied to the whole journey of 98 miles, the meter would show around £363–£380\./);
  assert.match(text, /allows for 0 to 30 minutes of waiting or slow traffic and includes the same £4 of tolls and airport charges as your quote/);
  assert.match(text, /not confirmed to apply across the border, so this is an illustration, not a competing fare, and actual metered fares vary\.$/);
  assert.doesNotMatch(text, /For comparison/);
  assert.equal(result.message.price, "Your fixed fare is £300.");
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
    outboundAirportAccessGbp: 3,
    route: { distanceKm: 49 * 1.609344, durationMinutes: 62 },
    now: new Date("2026-12-29T12:00:00Z"),
  });
  assert.equal(result.festiveJourneyDate, true);
  const low = niMeterFarePence(4, kmToDeciYards(49 * 1.609344), 0) + 300;
  const high = niMeterFarePence(4, kmToDeciYards(49 * 1.609344), 900) + 300;
  assert.deepEqual([low, high], [18480, 19340]);
  assert.equal(result.comparison?.fixedPosition, "fixed_within_range");
  assert.equal(
    result.message.comparison.join(" "),
    "For comparison: at the Northern Ireland maximum meter tariff for your journey times (Rate 4, Christmas and New Year), a metered taxi for 49 miles would show around £184–£193. " +
      "That allows for 0 to 15 minutes of waiting or slow traffic and includes the same £3 of tolls and airport charges as your quote. " +
      "It is an estimate of the legal maximum for Class A and B taxis, not a quote, and actual metered fares vary.",
  );
});

check("the four festive dates carry the comparison with the first quotation; Rate 4 only inside its hours", () => {
  for (const [date, festive] of [["2026-12-24", true], ["2026-12-25", true], ["2026-12-31", true], ["2027-01-01", true], ["2026-12-26", false], ["2027-02-10", false]] as const) {
    assert.equal(clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, outboundDate: date } }).festiveJourneyDate, festive, date);
  }
  assert.equal(clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "2027-12-25" } }).festiveJourneyDate, true, "the return journey's date counts");
  // New Year's Eve 2026 (a Thursday) at 10am is outside Rate 4's hours: the ordinary weekday rate is used and named.
  const eveMorning = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnJourney: false, outboundDate: "2026-12-31", outboundTime: "10:00" }, fixedTotalGbp: 41, engine: null, now: new Date("2026-12-20T12:00:00Z") });
  assert.match(eveMorning.message.comparison.join(" "), /\(Rate 1, weekday daytime\)/);
  assert.doesNotMatch(eveMorning.message.comparison.join(" "), /Rate 4/);
  // The same journey at 9pm that evening is inside them.
  const eveNight = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnJourney: false, outboundDate: "2026-12-31", outboundTime: "21:00" }, fixedTotalGbp: 41, engine: null, now: new Date("2026-12-20T12:00:00Z") });
  assert.match(eveNight.message.comparison.join(" "), /\(Rate 4, Christmas and New Year\)/);
});

check("the Rate 3 illustration is labelled hypothetical and says it does not apply to the journey times", () => {
  const weekdayOneWay: QuoteClarityInput = { ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnJourney: false }, fixedTotalGbp: 41, engine: null, meter: { includeRate3Illustration: true } };
  const text = clarity(weekdayOneWay).message.comparison.join(" ");
  assert.match(text, /\(Rate 1, weekday daytime\)/);
  assert.match(text, /For illustration only: at the weekend and bank-holiday rate \(Rate 3\) the same estimate would be around £\d+(?:–£\d+)?\. That rate does not apply at your journey times\./);
  // On a Saturday Rate 3 is the real rate, so there is no second, hypothetical figure.
  const saturday = clarity({ ...weekdayOneWay, journey: { ...weekdayOneWay.journey, outboundDate: "2027-02-13" } }).message.comparison.join(" ");
  assert.match(saturday, /\(Rate 3, weekend and bank holiday\)/);
  assert.doesNotMatch(saturday, /For illustration only/);
});

check("a return with one journey that cannot be estimated: the figure is for the other journey only, beside its own amount", () => {
  // The return date is not chosen yet: the outbound journey has an estimate, the return has none.
  const open = clarity({ ...AIRPORT_RETURN, journey: { ...AIRPORT_RETURN.journey, returnDate: "", returnTime: "" } });
  assert.ok(open.legs?.ok);
  assert.equal(open.comparison?.complete, false);
  assert.equal(
    open.message.comparison.join(" "),
    "For comparison, for your outbound journey (£39.10 in your quote): at the Northern Ireland maximum meter tariff for that time (Rate 1, weekday daytime), a metered taxi for 17.6 miles would show around £38–£42. " +
      "That allows for 0 to 15 minutes of waiting or slow traffic and includes the same £3 of tolls and airport charges as your quote. " +
      "We give no estimate for your return journey. " +
      "It is an estimate of the legal maximum for Class A and B taxis, not a quote, and actual metered fares vary.",
  );
  // A return to Dublin Airport and back has no figure for either journey by default.
  const dublinDefault = clarity({
    ...DUBLIN_NEW_YEAR, trigger: "price_objection", meter: {},
    journey: { ...DUBLIN_NEW_YEAR.journey, returnJourney: true, outboundDate: "2027-03-04", outboundTime: "05:30", returnDate: "2027-03-11", returnTime: "22:40" },
    fixedTotalGbp: 395,
    engine: { outboundOneWayBeforeAccessGbp: 200, returnOneWayBeforeAccessGbp: 215, outboundFixedGbp: 4, returnFixedGbp: 9 },
    returnDiscountRate: 0.05,
    now: new Date("2027-02-01T12:00:00Z"),
  });
  assert.equal(dublinDefault.comparison, null);
  assert.deepEqual(dublinDefault.message.comparison, []);
  assert.equal(dublinDefault.message.price, "Your fixed return fare is £395, including your 5% return discount (a saving of £20.10). Outbound £190.25; return £204.75.");
  // By explicit choice, only the journey that starts in Northern Ireland is illustrated.
  const result = clarity({
    ...DUBLIN_NEW_YEAR,
    trigger: "price_objection",
    journey: { ...DUBLIN_NEW_YEAR.journey, returnJourney: true, outboundDate: "2027-03-04", outboundTime: "05:30", returnDate: "2027-03-11", returnTime: "22:40" },
    fixedTotalGbp: 395,
    // £200 and £215 before discount, including £4 (out) and £9 (back) of tolls and parking. Vehicle fares
    // £196 + £206 = £402, 5% = £20.10 -> £381.90, + £13 = £394.90, charged as £395.
    engine: { outboundOneWayBeforeAccessGbp: 200, returnOneWayBeforeAccessGbp: 215, outboundFixedGbp: 4, returnFixedGbp: 9 },
    returnDiscountRate: 0.05,
    meter: { highDelayMinutes: 15, crossBorder: "illustration" },
    comparisonWhenFixedAbove: "show",
    now: new Date("2027-02-01T12:00:00Z"),
  });
  assert.ok(result.legs?.ok);
  assert.equal(result.legs.outbound.amountPence + result.legs.return.amountPence, 39500);
  assert.equal(result.comparison?.complete, false);
  const text = result.message.comparison.join(" ");
  assert.match(text, new RegExp(`^For illustration only, for your outbound journey \\(${result.legs.outbound.amountLabel.replace(".", "\\.")} in your quote\\)`));
  assert.match(text, /We give no estimate for your return journey: it starts in the Republic of Ireland, where taxis have their own separate tariff\./);
  assert.match(text, /\(Rate 1 to Rate 2, as your journey is close to a change of rate\)/);
  assert.match(text, /not confirmed to apply across the border/);
  assert.doesNotMatch(text, /for both journeys/);
  // Without reliable journey amounts there is nothing to set one journey's estimate beside: left out.
  const noLegs = clarity({ ...DUBLIN_NEW_YEAR, trigger: "price_objection", journey: { ...DUBLIN_NEW_YEAR.journey, returnJourney: true, returnDate: "2027-01-08", returnTime: "22:40" }, fixedTotalGbp: 560, engine: null });
  assert.deepEqual(noLegs.message.comparison, []);
});

check("benefits are the journey's own, from the shared list; short notice changes the wording", () => {
  const result = clarity(AIRPORT_RETURN);
  assert.deepEqual(result.message.benefits, [
    "Terminal drop-off and pick-up included – no extra airport access fee",
    "Flight monitoring on your airport collection",
    "Outward journey: 10 minutes' complimentary waiting at your pickup address",
    "Return journey: up to 60 minutes' complimentary waiting from landing",
    "Live driver updates – on the way & arrived",
    "Free cancellation up to 24 hours before collection",
  ]);
  assert.equal(result.message.covers, "Our agreed fare covers the whole private vehicle and the charges already in your quote.");
  assert.equal((renderQuoteValueWhatsApp(result.message).match(/fixed regardless of traffic/g) ?? []).length, 1, "the traffic promise is made once, in the reassurance");
  // An address-to-address journey has no flight to monitor and no terminal access.
  const local = clarity({
    ...AIRPORT_RETURN,
    journey: { ...AIRPORT_RETURN.journey, dropoffAddress: "4 Sample Avenue, Bangor BT20 3AA", airportCode: null, terminalAccessIncluded: false },
    outboundAirportAccessGbp: 0, returnAirportAccessGbp: 0, fixedTotalGbp: 76,
  });
  assert.deepEqual(local.message.benefits, [
    "10 minutes' complimentary waiting at your pickup address",
    "Live driver updates – on the way & arrived",
    "Free cancellation up to 24 hours before collection",
  ]);
  // Pickup in six hours: driver details "as soon as assigned", and no free cancellation is offered.
  const soon = clarity({ ...AIRPORT_RETURN, now: new Date("2027-02-10T03:30:00Z") });
  assert.ok(soon.message.reassurance.includes(DRIVER_DETAILS_SHORT_NOTICE));
  assert.ok(!soon.message.reassurance.includes(DRIVER_DETAILS_NORMAL));
  assert.ok(!soon.message.benefits.some((line) => /cancellation/i.test(line)));
});

check("WhatsApp, email and phone wording", () => {
  const result = clarity(AIRPORT_RETURN);
  const whatsapp = renderQuoteValueWhatsApp(result.message);
  assert.match(whatsapp, /^I understand, and thank you for telling us\. Book with confidence\./);
  assert.match(whatsapp, /Your fixed return fare is \*£82\*, including/);
  assert.match(whatsapp, /\n✓ Live driver updates – on the way & arrived\n/);
  assert.ok(whatsapp.length < 4096, `WhatsApp text is ${whatsapp.length} characters`);
  const festive = renderQuoteValueWhatsApp(clarity({ ...AIRPORT_RETURN, trigger: "festive_quotation" }).message);
  assert.match(festive, /^Book with confidence\./, "no 'I understand' on a first quotation");

  const html = renderQuoteValueEmailHtml(result.message, BRAND);
  assert.match(html, /^<p [^>]*color:#071C38;font-weight:bold;[^>]*>Book with confidence<\/p>\n<p [^>]*>Once your booking is confirmed/);
  assert.doesNotMatch(html, /<script|javascript:|onerror=/i);
  assert.match(renderQuoteValueEmailHtml({ ...result.message, price: "Your fixed fare is £41 <b>&</b>." }, BRAND), /&lt;b&gt;&amp;&lt;\/b&gt;/);

  const voice = renderQuoteValueVoice(result.message);
  assert.match(voice, /^I understand\. Once your booking is confirmed/);
  assert.match(voice, /82 pounds, including your 5 percent return discount, a saving of 4 pounds\. Outbound 39 pounds 10; return 42 pounds 90\./);
  assert.match(voice, /a metered taxi for 17\.6 miles each way would show around \d+ pounds to \d+ pounds for both journeys\. That's only an estimate of the maximum meter fare, and real metered fares vary\.$/);
  assert.doesNotMatch(voice, /[£()–*✓]|\bNI\b|My Airport Taxi|anything else/);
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

check("not connected to anything live: no quotation, message, email or call uses these modules yet", () => {
  // The helpers are read-only modules with previews and tests only. Each channel is a separate, owner-approved step.
  const users = [
    "shared/whatsapp-quote-bot.ts", "shared/whatsapp-quote-card.ts", "shared/quick-quote.ts", "shared/voice-quote.ts",
    "shared/saved-quote-emails.ts", "shared/website-fare-breakdown.ts", "shared/booking-notifications.ts",
    "workers/addresses/src/whatsapp-handlers.ts", "workers/addresses/src/quick-quote-handlers.ts", "workers/addresses/src/voice-quote.ts",
    "workers/addresses/src/quote-handlers.ts", "workers/addresses/src/saved-quote-handlers.ts", "workers/addresses/src/index.ts",
    "src/components/QuoteCard.tsx", "src/components/QuoteFareTrust.tsx",
  ];
  for (const file of users) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /quote-clarity|quote-value-message|ni-taxi-meter|return-leg-breakdown/, `${file} must not use the #1390 modules yet`);
  }
});

console.log("\nAll value message checks passed.");
