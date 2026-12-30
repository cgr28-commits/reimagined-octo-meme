/**
 * A Belfast and Dublin journey with an end held by its name only (30 Dec 2026).
 *
 *   npm run test:safe -- scripts/check-belfast-dublin-ends.ts
 *
 * The owner's own New Year's Day test on WhatsApp, Belfast city centre to Dublin Airport, got the
 * explanation with no meter illustration. The pickup was held as a place name: no postcode and no
 * ", Belfast" part, so its text could not verify it as Belfast, and the journey was treated as any
 * other cross-border one. The server's own map position for an end now counts where the text
 * cannot tell (shared/belfast-dublin-ends.ts).
 *
 * Runs the real calculator, Quick Quotes, WhatsApp assistant, "Quote saved" email and phone quote
 * (scripts/lib/fare-explanation-harness.ts) with fictional customers and public landmarks. Storage is
 * in memory and the map is a stand-in: nothing is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { BELFAST_CITY_CENTRE, CITY_END_RADIUS_KM, cityOfResolvedPoint, DUBLIN_CITY_CENTRE, storedCityEnd } from "../shared/belfast-dublin-ends";
import { buildFestiveQuotationNote, buildPriceObjectionText, explainQuickQuote, isBelfastDublinJourney } from "../shared/fare-explanation";
import { toQuickQuotePublicSummary, type QuickQuoteRecord } from "../shared/quick-quote";
import { buildSavedQuoteInitialBrandedEmail } from "../shared/saved-quote-branded";
import type { SavedQuoteRecord } from "../shared/saved-quote";
import { mainQuoteRequestBody, type MainQuoteBody } from "../workers/addresses/src/main-quote-pricing";
import { handleQuoteCalculateRequest, withQuoteInternals } from "../workers/addresses/src/quote-handlers";
import { createPricedQuickQuote } from "../workers/addresses/src/quick-quote-handlers";
import { createSavedQuoteHeldPrice, savedQuoteFareExplanation } from "../workers/addresses/src/saved-quote-handlers";
import { handleVoiceQuote } from "../workers/addresses/src/voice-quote";
import {
  alex, BFS, casey, channelEnv, CITY_HALL, customerSays, DUB, DUBLIN_CITY, firstQuotation, installOutsideStandIns, nextFestive, quoteRecordFor, taylor, TEST_PLACE_IDS,
  type ChannelEnv, type SentMessage,
} from "./lib/fare-explanation-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};

let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const NEW_YEARS_DAY = nextFestive("01-01");
const WEEKDAY = standardFareTestDate(20, "09:30");
const NOT_REAL = "This applies Northern Ireland rates to the whole route as an example. It is not an actual Irish or cross-border fare.";
const FIGURE = /\nIllustrative NI meter fare:\n\*£\d+–£\d+\*\n/;
const METER = /meter|Rate \d|illustrat/i;
const REASSURANCE = /Our service runs 24\/7/;
/** Ids and links are random per quotation. */
const steady = (messages: SentMessage[]) => messages.map((m) => JSON.stringify(m.raw).replace(/id=[a-f0-9]+/g, "id=X"));

/** The same place, the three ways a quotation can hold it. */
const BARE = "Belfast City Hall";
const NAMED = "Belfast City Hall, Belfast";
const PICKUP_FORMS = [BARE, NAMED, CITY_HALL] as const;

type Draft = Parameters<typeof firstQuotation>[2];
const toDublinAirport = (pickupAddress: string, date = NEW_YEARS_DAY, time = "11:00"): Draft =>
  ({ pickupAddress, dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false, outboundDate: date, outboundTime: time });
const fromDublinAirport = (dropoffAddress: string, date = NEW_YEARS_DAY, time = "11:00"): Draft =>
  ({ pickupAddress: "Dublin Airport", dropoffAddress, airportCode: "DUB", fromAirport: true, outboundDate: date, outboundTime: time });
const between = (pickupAddress: string, dropoffAddress: string, date = NEW_YEARS_DAY, time = "11:00"): Draft =>
  ({ pickupAddress, dropoffAddress, outboundDate: date, outboundTime: time });

/** The first quotation for a festive date: the card, then the note under it. */
async function quoted(env: ChannelEnv, draft: Draft, phone = alex.whatsappId) {
  const messages = await firstQuotation(env, phone, draft);
  const url = messages.map((m) => m.url).find(Boolean);
  assert.ok(url, `a quotation for ${draft.pickupAddress} > ${draft.dropoffAddress}`);
  return { messages, note: messages[1]?.body ?? "", record: await quoteRecordFor(env, url) };
}

/** The reviewer's synthetic figures on a stored quotation: about 158 km at a fixed £280. */
const at158km = (record: QuickQuoteRecord): QuickQuoteRecord => ({
  ...record,
  quotedAmount: 280,
  quotedAmountLabel: "£280",
  fareParts: { ...record.fareParts!, routeDistanceKm: 158, routeDurationMinutes: 115 },
});
/** A quotation's kept figures as they were before this change: nothing about where either end was resolved. */
const withoutCities = (record: QuickQuoteRecord): NonNullable<QuickQuoteRecord["fareParts"]> => {
  const older = { ...record.fareParts! };
  delete older.pickupCity;
  delete older.dropoffCity;
  return older;
};
/** The stand-in road router: straight line times 1.3. */
function roadKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h)) * 1.3;
}
const noteFor = (record: QuickQuoteRecord, dublin: "off" | "omit" | "show" = "show") =>
  buildFestiveQuotationNote(explainQuickQuote(record, "festive_quotation", { basis: "instant", whenAbove: "omit", dublin })!);

async function main() {
  await check("which city a position is in: 6 km round each centre, and nothing else", () => {
    assert.equal(CITY_END_RADIUS_KM, 6);
    assert.equal(cityOfResolvedPoint(BELFAST_CITY_CENTRE), "belfast");
    assert.equal(cityOfResolvedPoint(DUBLIN_CITY_CENTRE), "dublin");
    const inside: Array<[string, number, number, "belfast" | "dublin"]> = [
      ["Queen's University", 54.5844, -5.9342, "belfast"],
      ["Titanic Quarter", 54.6081, -5.91, "belfast"],
      ["Lisburn Road at Balmoral", 54.5665, -5.9655, "belfast"],
      ["Belfast City Airport terminal", 54.6181, -5.8725, "belfast"],
      ["Dublin Castle", 53.3429, -6.2674, "dublin"],
      ["Heuston Station", 53.3464, -6.2921, "dublin"],
      ["Ballsbridge", 53.327, -6.229, "dublin"],
      ["Dublin Port ferry terminal", 53.349, -6.196, "dublin"],
    ];
    for (const [name, lat, lng, city] of inside) assert.equal(cityOfResolvedPoint({ lat, lng }), city, name);
    const outside: Array<[string, number, number]> = [
      ["Holywood", 54.636, -5.845],
      ["Glengormley", 54.679, -5.958],
      ["Dunmurry", 54.553, -6.003],
      ["Dundonald", 54.594, -5.812],
      ["Carryduff", 54.518, -5.888],
      ["Lisburn", 54.512, -6.031],
      ["Belfast International Airport", 54.6575, -6.2158],
      ["Belfast Zoo", 54.658, -5.9423],
      ["Newry", 54.1751, -6.3402],
      ["Dundalk", 54.0, -6.4],
      ["Dublin Airport", 53.4264, -6.2499],
      ["Swords", 53.4597, -6.2181],
      ["Blackrock", 53.3015, -6.1778],
      ["Tallaght", 53.2859, -6.3733],
      ["Dún Laoghaire", 53.2946, -6.134],
      ["Cork", 51.8985, -8.4756],
    ];
    for (const [name, lat, lng] of outside) assert.equal(cityOfResolvedPoint({ lat, lng }), null, name);
    // The edge, due north and due south of each centre. The circle is the central area, not the council
    // boundary: it is narrower than the city, and narrower than the postcode rule (BT1 to BT17, D01 to D24).
    const KM_PER_DEGREE = (2 * Math.PI * 6371) / 360;
    for (const [centre, city] of [[BELFAST_CITY_CENTRE, "belfast"], [DUBLIN_CITY_CENTRE, "dublin"]] as const) for (const way of [1, -1]) {
      for (const km of [0.5, 3, 5.95, 5.999]) assert.equal(cityOfResolvedPoint({ lat: centre.lat + (way * km) / KM_PER_DEGREE, lng: centre.lng }), city, `${city}: ${km} km`);
      for (const km of [6.001, 6.05, 7, 20]) assert.equal(cityOfResolvedPoint({ lat: centre.lat + (way * km) / KM_PER_DEGREE, lng: centre.lng }), null, `${city}: ${km} km`);
    }
    // Not a usable position: never a city.
    for (const bad of [
      null, undefined, {}, { lat: 54.5964 }, { lng: -5.9301 }, { lat: "54.5964", lng: "-5.9301" }, { lat: Number.NaN, lng: -5.9301 }, { lat: 54.5964, lng: Number.POSITIVE_INFINITY },
      { lat: 0, lng: 0 }, { lat: -5.9301, lng: 54.5964 }, { lat: 54.5964, lng: 5.9301 }, { lat: 53.3472, lng: 6.2592 },
    ]) {
      assert.equal(cityOfResolvedPoint(bad as never), null, JSON.stringify(bad));
    }
    assert.equal(storedCityEnd("belfast"), "belfast");
    assert.equal(storedCityEnd("dublin"), "dublin");
    for (const bad of ["Belfast", "DUBLIN", " belfast", "", "NI", true, 1, null, undefined, ["belfast"], { city: "belfast" }, BELFAST_CITY_CENTRE]) {
      assert.equal(storedCityEnd(bad), null, JSON.stringify(bad));
    }
  });

  await check("the address still decides; the resolved city counts only where the address cannot tell", () => {
    const KM = 171;
    const ends = (a: string, b: string, cityA: unknown, cityB: unknown, expected: boolean, why: string) => {
      assert.equal(isBelfastDublinJourney({ pickupAddress: a, dropoffAddress: b }, KM, { pickupCity: cityA, dropoffCity: cityB }), expected, `${why}: ${a} > ${b}`);
      assert.equal(isBelfastDublinJourney({ pickupAddress: b, dropoffAddress: a }, KM, { pickupCity: cityB, dropoffCity: cityA }), expected, `${why}: ${b} > ${a}`);
    };
    // The owner's test: a place name, resolved by the server to Belfast.
    ends(BARE, "Dublin Airport", "belfast", undefined, true, "a name resolved to Belfast");
    ends(BARE, DUB, "belfast", undefined, true, "a name resolved to Belfast");
    ends(BARE, "Dublin Castle", "belfast", "dublin", true, "a name at each end");
    ends("Grand Opera House", "Trinity College", "belfast", "dublin", true, "no town in either name");
    ends(CITY_HALL, "Trinity College", undefined, "dublin", true, "one end by its postcode, one by its position");
    // Belfast streets named after somewhere else: the position settles what the words cannot.
    ends("Lisburn Road", DUB, "belfast", undefined, true, "a Belfast street named after another town");
    ends("Dublin Road, Belfast", DUB, "belfast", undefined, true, "words from both sides of the border");
    // A Belfast address on a road named after the airport is an ordinary address: its postcode or city verifies it, as before.
    ends("12 Example Airport Road, Belfast BT3 9AA", DUB, undefined, undefined, true, "an address on a road named after the airport");
    ends("Example Airport Road, Belfast", DUB, "belfast", undefined, true, "an address on a road named after the airport");
    // Without either, the mention of an airport is not settled by a position.
    ends("Example Airport Road", DUB, "belfast", undefined, false, "a road named after an airport, no town");
    // Verified by its own text, exactly as before: with nothing resolved, with the same city resolved, or with something unusable stored.
    for (const [a, b] of [[CITY_HALL, DUB], [NAMED, DUBLIN_CITY], [CITY_HALL, "1 Example Street, Dublin, D02 X285, Ireland"], [BFS, "1 Example Road, Dublin 6W, D6W X285"], ["George Best Belfast City Airport, Belfast BT3 9JH, UK", "1 Example Street, Dublin 15, D15 X2C4"]] as const) {
      for (const nothing of [undefined, null, "nowhere", "", 0]) ends(a, b, nothing, nothing, true, `text verifies both ends (stored ${JSON.stringify(nothing)})`);
      ends(a, b, "belfast", "dublin", true, "text and position agree");
      ends(a, b, "belfast", undefined, true, "text and position agree at one end");
      ends(a, b, undefined, "dublin", true, "text and position agree at one end");
      // The words name one city and the server placed the address in the other: no figure.
      ends(a, b, "dublin", undefined, false, "words say Belfast, placed in Dublin");
      ends(a, b, undefined, "belfast", false, "words say Dublin, placed in Belfast");
      ends(a, b, "dublin", "belfast", false, "both ends placed in the other city");
    }

    // Nothing resolved: as before this change. An older quotation is one of these.
    ends(BARE, DUB, undefined, undefined, false, "nothing resolved");
    ends(BARE, "Dublin Castle", undefined, "dublin", false, "the other end resolved, this one not");
    ends("Grand Opera House", "Trinity College", "belfast", undefined, false, "one end resolved, the other not");
    // Both ends in the same city.
    ends(BARE, "Grand Opera House", "belfast", "belfast", false, "Belfast twice");
    ends("Dublin Castle", "Trinity College", "dublin", "dublin", false, "Dublin twice");
    // An address that is specific about somewhere else is never overridden by a position.
    ends(alex.address, DUB, "belfast", undefined, false, "a full Lisburn postcode");
    ends(taylor.address, DUB, "belfast", undefined, false, "a full Newry postcode");
    ends("Belfast Road, Lisburn BT27 4AA", DUB, "belfast", undefined, false, "a full postcode outside BT1 to BT17");
    ends(CITY_HALL, "1 Example Street, Dundalk, A91 X2C4, Ireland", undefined, "dublin", false, "a full Eircode outside Dublin city");
    ends(CITY_HALL, "1 Example Street, Swords, K67 X2C4, Ireland", undefined, "dublin", false, "a full Eircode outside Dublin city");
    // A full postcode or Eircode decides even when the city's name follows it as a label.
    for (const resolved of [undefined, "dublin"]) {
      ends(CITY_HALL, "1 Example Street, Swords, K67 X2C4, Dublin, Ireland", undefined, resolved, false, "an Eircode outside Dublin city, with a Dublin label");
      ends(CITY_HALL, "1 Example Street, Blackrock, Dublin, A94 X2C4", undefined, resolved, false, "an Eircode outside Dublin city, with a Dublin label");
      ends(CITY_HALL, "1 Example Street, Lucan, Dublin, K78 X2C4, Ireland", undefined, resolved, false, "an Eircode outside Dublin city, with a Dublin label");
    }
    for (const resolved of [undefined, "belfast"]) {
      ends("1 Example Road, Lisburn, Belfast BT28 1AA", DUB, resolved, undefined, false, "a postcode outside BT1 to BT17, with a Belfast label");
      ends("1 Example Road, Holywood, Belfast, BT18 9AA", DUB, resolved, undefined, false, "a postcode outside BT1 to BT17, with a Belfast label");
    }
    // Reported, not fixed: with no postcode or Eircode, the city named as its own part of the address is taken at its
    // word, as #1399 does. That includes a place in the county or on the outskirts, which the server places outside the circle.
    ends(CITY_HALL, "Swords, Dublin", undefined, undefined, true, "a label only: taken at its word");
    ends("Dunmurry, Belfast", DUB, undefined, undefined, true, "a label only: taken at its word");
    ends("City of Derry Airport", DUB, "belfast", undefined, false, "another airport");
    ends("LDY", DUB, "belfast", undefined, false, "another airport, by its code");
    ends(CITY_HALL, "Cork Airport, Cork, Ireland", undefined, "dublin", false, "another airport");
    // The side of the border an address names is never overridden either.
    ends("Dublin Road", DUB, "belfast", undefined, false, "reads as the Republic, resolved to Belfast");
    ends(CITY_HALL, "Belfast Road", undefined, "dublin", false, "reads as Northern Ireland, resolved to Dublin");
    ends(CITY_HALL, "Newry Road", undefined, "dublin", false, "reads as Northern Ireland, resolved to Dublin");
    // No address at all.
    ends("", DUB, "belfast", undefined, false, "no address");
    ends("   ", DUB, "belfast", undefined, false, "no address");
    // Only the two stored answers count.
    for (const stored of ["Belfast", "BELFAST", "yes", true, 1, ["belfast"], { lat: 54.5964, lng: -5.9301 }]) {
      ends(BARE, DUB, stored, undefined, false, `stored as ${JSON.stringify(stored)}`);
    }
    // The route still has to be the length of a Belfast and Dublin journey.
    for (const km of [undefined, null, 0, 20, 129, 231, Number.NaN]) {
      assert.equal(isBelfastDublinJourney({ pickupAddress: BARE, dropoffAddress: DUB }, km, { pickupCity: "belfast" }), false, String(km));
    }
    for (const km of [130, 158, 171, 230]) {
      assert.equal(isBelfastDublinJourney({ pickupAddress: BARE, dropoffAddress: DUB }, km, { pickupCity: "belfast" }), true, String(km));
    }
    // Asked the old way, with nothing about resolved ends: unchanged.
    assert.equal(isBelfastDublinJourney({ pickupAddress: BARE, dropoffAddress: DUB }, KM), false);
    assert.equal(isBelfastDublinJourney({ pickupAddress: CITY_HALL, dropoffAddress: DUB }, KM), true);
    assert.equal(isBelfastDublinJourney({ pickupAddress: BARE, dropoffAddress: DUB }, KM, null), false);
  });

  await check("New Year's Day, Saloon, Belfast City Hall and Dublin Airport: the illustration whichever way the pickup is held, both directions", async () => {
    const day = new Date(`${NEW_YEARS_DAY}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
    // About 158 km at a fixed £280: Rate 4 over 98.2 miles, with nothing and with 30 minutes of waiting.
    const expected = [
      "Your fixed fare: *£280*",
      "",
      "Illustrative NI meter fare:",
      "*£360–£377*",
      `Based on the NI maximum meter tariff for ${day} 1 Jan at 11:00: Rate 4 (Christmas and New Year), 0 to 30 minutes' waiting. Tolls and airport charges are not included (they are in your fixed fare). ${NOT_REAL}`,
      "",
      "Our service runs 24/7, and once your booking is confirmed your collection is guaranteed, day or night. We normally send your driver's contact details 24 hours before pickup, and your fare stays fixed whatever the traffic.",
    ].join("\n");
    // The two ways the calculator measures a route: with the owner's drive-to-pickup charge on, and without it.
    for (const driveCharge of [true, false]) {
      const env = await channelEnv({ whatsapp: "on", whenAbove: "omit", dublin: "show" }, { driveCharge });
      const sent: string[] = [];
      for (const make of [toDublinAirport, fromDublinAirport]) for (const place of PICKUP_FORMS) {
        const name = `${make === toDublinAirport ? "to" : "from"} Dublin Airport, held as "${place}", drive charge ${driveCharge ? "on" : "off"}`;
        const { messages, note, record } = await quoted(env, make(place));
        assert.equal(messages.length, 2, name);
        assert.match(note, FIGURE, name);
        assert.match(note, /: Rate 4 \(Christmas and New Year\), 0 to 30 minutes' waiting\./, name);
        assert.ok(note.includes(NOT_REAL), name);
        assert.doesNotMatch(note, /cheaper|sav(?:e|ing)|Estimated meter/i, name);
        assert.ok(note.length <= 1024, `${name}: ${note.length}`);
        assert.equal(record.journey.vehicleType, "Standard Saloon (1–4 passengers)", name);
        sent.push(note.replace(/Your fixed fare: \*£[\d.,]+\*/, "Your fixed fare"));
        // Held by its name only, the end is verified by where the server placed it. The airport is verified by its name.
        const end = make === toDublinAirport ? record.fareParts!.pickupCity : record.fareParts!.dropoffCity;
        assert.equal(end, "belfast", name);
        assert.equal(make === toDublinAirport ? record.fareParts!.dropoffCity : record.fareParts!.pickupCity, undefined, `${name}: the airport is outside the Dublin circle`);
        // The reviewer's figures, on this stored quotation.
        if (make === toDublinAirport) assert.equal(noteFor(at158km(record)), expected, name);
        else assert.equal(noteFor(at158km(record)).replace(" (they are in your fixed fare)", ""), expected.replace(" (they are in your fixed fare)", ""), name);
        // The owner's default leaves the figure out only when our fare is the higher one. Off is off.
        assert.match(noteFor(at158km(record), "omit"), FIGURE, name);
        assert.doesNotMatch(noteFor({ ...at158km(record), quotedAmount: 400, quotedAmountLabel: "£400" }, "omit"), METER, name);
        assert.doesNotMatch(noteFor(at158km(record), "off"), METER, name);
      }
      // The same journey, however it is held: the same figure and the same words in each direction.
      assert.equal(new Set(sent.slice(0, 3)).size, 1, "to Dublin Airport: one note for all three");
      assert.equal(new Set(sent.slice(3)).size, 1, "from Dublin Airport: one note for all three");
    }
  });

  await check("to and from Dublin city: a name at either end, or at both", async () => {
    for (const driveCharge of [true, false]) {
      const env = await channelEnv({ whatsapp: "on", whenAbove: "omit", dublin: "show" }, { driveCharge });
      const journeys: Array<[string, string, string | undefined, string | undefined]> = [
        [BARE, DUBLIN_CITY, "belfast", "dublin"],
        [DUBLIN_CITY, BARE, "dublin", "belfast"],
        [BARE, "Dublin Castle", "belfast", "dublin"],
        ["Dublin Castle", BARE, "dublin", "belfast"],
        [CITY_HALL, "Dublin Castle", "belfast", "dublin"],
        ["Dublin Castle", CITY_HALL, "dublin", "belfast"],
        // No town in the Dublin name at all: placed, and its side of the border known, from its position alone.
        [BARE, "Trinity College", "belfast", "dublin"],
        ["Trinity College", BARE, "dublin", "belfast"],
      ];
      for (const [from, to, pickupCity, dropoffCity] of journeys) {
        const name = `${from} > ${to}, drive charge ${driveCharge ? "on" : "off"}`;
        const { note, record } = await quoted(env, between(from, to));
        assert.match(note, FIGURE, name);
        assert.match(note, /: Rate 4 \(Christmas and New Year\)/, name);
        assert.ok(note.includes(NOT_REAL), name);
        assert.equal(record.fareParts!.pickupCity, pickupCity, name);
        assert.equal(record.fareParts!.dropoffCity, dropoffCity, name);
        assert.match(noteFor(at158km(record)), /\nIllustrative NI meter fare:\n\*£360–£377\*\n/, name);
      }
    }
    // No town in either name. The WhatsApp assistant passes such a journey to the owner, as it always has
    // (neither end reads as Greater Belfast or an airport), so this is the quotation the phone line and a saved quote make.
    for (const driveCharge of [true, false]) {
      const env = await channelEnv({ phone: "on", whenAbove: "omit", dublin: "show" }, { driveCharge });
      for (const [from, to, pickupCity, dropoffCity] of [["Grand Opera House", "Trinity College", "belfast", "dublin"], ["Trinity College", "Grand Opera House", "dublin", "belfast"]] as const) {
        const quote = await createPricedQuickQuote(
          { pickupAddress: from, dropoffAddress: to, journeyMode: "one-way", outboundDate: NEW_YEARS_DAY, outboundTime: "11:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", expressDropOffSelected: false },
          env as never,
          { createdByOwner: false },
        );
        assert.ok(quote.ok, `${from} > ${to}`);
        assert.equal(quote.record.fareParts!.pickupCity, pickupCity);
        assert.equal(quote.record.fareParts!.dropoffCity, dropoffCity);
        const text = noteFor(quote.record);
        assert.match(text, FIGURE, `${from} > ${to}`);
        assert.ok(text.includes(NOT_REAL));
        // Take away what the server resolved and neither end can be told from its words: no figure, as before.
        assert.doesNotMatch(noteFor({ ...quote.record, fareParts: withoutCities(quote.record) }), METER);
      }
      assert.equal((await firstQuotation(env, casey.whatsappId, between("Grand Opera House", "Trinity College"))).some((m) => m.url), false, "WhatsApp: passed to the owner, as before");
    }
    // An ordinary date: the same illustration comes with the reply to a price objection.
    const env = await channelEnv({ whatsapp: "on", whenAbove: "show", dublin: "show" });
    for (const draft of [toDublinAirport(BARE, WEEKDAY, "09:30"), fromDublinAirport(BARE, WEEKDAY, "09:30"), between(BARE, "Trinity College", WEEKDAY, "09:30")]) {
      const quotation = await firstQuotation(env, casey.whatsappId, draft);
      assert.equal(quotation.length, 1, "no note on an ordinary date");
      const reply = await customerSays(env, casey.whatsappId, "any discount?");
      assert.match(reply[0]!.body, FIGURE, `${draft.pickupAddress} > ${draft.dropoffAddress}`);
      assert.match(reply[0]!.body, /: Rate 1 \(weekday daytime\)/);
      assert.ok(reply[0]!.body.includes(NOT_REAL));
      assert.equal(reply[0]!.button, "Book now");
    }
  });

  await check("still no figure: a name the server places outside either city, Lisburn and Newry, and a quotation with nothing resolved", async () => {
    for (const driveCharge of [true, false]) {
      const env = await channelEnv({ whatsapp: "on", whenAbove: "show", dublin: "show" }, { driveCharge });
      const journeys: Draft[] = [
        toDublinAirport("Belfast Zoo"),
        fromDublinAirport("Belfast Zoo"),
        toDublinAirport("Antrim Castle Gardens"),
        between(BARE, "Swords Castle"),
        between("Swords Castle", BARE),
        toDublinAirport(alex.address),
        fromDublinAirport(alex.address),
        toDublinAirport(taylor.address),
        toDublinAirport("Lisburn Civic Centre"),
        toDublinAirport("Newry Town Hall"),
        // Names that could be anywhere, or that carry the city's name, placed outside both circles.
        toDublinAirport("Civic Centre"),
        between(BARE, "Dublin Mountains"),
        between("Dublin Mountains", BARE),
      ];
      for (const [index, draft] of journeys.entries()) {
        const name = `${draft.pickupAddress} > ${draft.dropoffAddress}, drive charge ${driveCharge ? "on" : "off"}`;
        // The assistant gives one phone ten quotations an hour, so the list is shared between two.
        const { messages, note, record } = await quoted(env, draft, index < 8 ? alex.whatsappId : casey.whatsappId);
        assert.equal(messages.length, 2, name);
        // The price, the out-of-area sentence where the drive to the pickup is in the fare, and the reassurance. No figure.
        assert.match(note, /^Your fixed fare: \*£[\d.,]+\*\n\n(?:Our service is based in Belfast\. [^\n]+\n\n)?Our service runs 24\/7/, name);
        assert.doesNotMatch(note, METER, name);
        // Whatever was resolved for the Belfast end, the other end is not one of the two cities.
        assert.equal([record.fareParts!.pickupCity, record.fareParts!.dropoffCity].filter(Boolean).length <= 1, true, name);
        assert.equal([record.fareParts!.pickupCity, record.fareParts!.dropoffCity].includes("dublin"), false, name);
      }
    }
    // A quotation priced before this change holds no resolved city: it reads exactly as it did.
    const env = await channelEnv({ whatsapp: "on", whenAbove: "show", dublin: "show" });
    const { note, record } = await quoted(env, toDublinAirport(BARE));
    assert.match(note, FIGURE);
    const older = withoutCities(record);
    for (const unresolved of [
      { ...record, fareParts: older },
      { ...record, fareParts: { ...older, pickupCity: undefined } },
      { ...record, fareParts: { ...older, pickupCity: "Belfast" } as unknown as QuickQuoteRecord["fareParts"] },
      { ...record, fareParts: { ...older, dropoffCity: "belfast" as const } },
    ]) {
      const text = noteFor(unresolved);
      assert.match(text, REASSURANCE);
      assert.doesNotMatch(text, METER, JSON.stringify(unresolved.fareParts));
    }
    // A stored city never carries over to an address that says otherwise.
    for (const pickupAddress of [alex.address, taylor.address, "Belfast Road, Lisburn BT27 4AA", "Dublin Road", ""]) {
      const text = buildPriceObjectionText(explainQuickQuote({ ...record, journey: { ...record.journey, pickupAddress } }, "price_objection", { basis: "instant", whenAbove: "show", dublin: "show" })!);
      assert.match(text, REASSURANCE);
      assert.doesNotMatch(text, METER, pickupAddress);
    }
    // Only a Belfast and Dublin journey is touched. A journey inside Northern Ireland from a name with no town is as it was.
    const local = await channelEnv({ whatsapp: "on", whenAbove: "show", dublin: "show" });
    await firstQuotation(local, casey.whatsappId, { pickupAddress: "Grand Opera House", dropoffAddress: BFS, airportCode: "BFS", fromAirport: false, outboundDate: WEEKDAY, outboundTime: "09:30" });
    const reply = await customerSays(local, casey.whatsappId, "any discount?");
    assert.match(reply[0]!.body, REASSURANCE);
    assert.doesNotMatch(reply[0]!.body, METER);
  });

  await check("only the server's own position counts: one sent with a request is never used, and a failed quote tells nothing", async () => {
    const BELFAST = { lat: BELFAST_CITY_CENTRE.lat, lng: BELFAST_CITY_CENTRE.lng };
    const DUBLIN = { lat: DUBLIN_CITY_CENTRE.lat, lng: DUBLIN_CITY_CENTRE.lng };
    const ask = async (env: ChannelEnv, journey: Pick<MainQuoteBody, "pickupAddress" | "dropoffAddress">, sent: Record<string, unknown> = {}, hook = true) => {
      let told: unknown = "not told";
      const body = {
        ...mainQuoteRequestBody({ ...journey, returnJourney: false, outboundDate: WEEKDAY, outboundTime: "09:30", passengers: 2, suitcases: 2, vehicleChoice: "Saloon" }),
        ...sent,
      };
      const request = new Request("https://internal.invalid/quote/calculate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const response = await handleQuoteCalculateRequest(request, null, (hook ? withQuoteInternals(env, { onResolvedCities: (ends) => { told = ends; } }) : env) as never);
      return { told, payload: (await response.json()) as Record<string, unknown> };
    };
    for (const driveCharge of [true, false]) {
      const env = await channelEnv({}, { driveCharge });
      const name = `drive charge ${driveCharge ? "on" : "off"}`;
      assert.deepEqual((await ask(env, { pickupAddress: BARE, dropoffAddress: "Dublin Airport" })).told, { pickup: "belfast", dropoff: null }, name);
      assert.deepEqual((await ask(env, { pickupAddress: "Trinity College", dropoffAddress: "Grand Opera House" })).told, { pickup: "dublin", dropoff: "belfast" }, name);
      assert.deepEqual((await ask(env, { pickupAddress: "Belfast Zoo", dropoffAddress: "Swords Castle" })).told, { pickup: null, dropoff: null }, name);
      // A browser says a place outside both cities is at City Hall, and another is in central Dublin: neither is believed.
      const claimed = await ask(env, { pickupAddress: "Antrim Castle Gardens", dropoffAddress: "Swords Castle" }, { pickupLat: BELFAST.lat, pickupLng: BELFAST.lng, dropoffLat: DUBLIN.lat, dropoffLng: DUBLIN.lng });
      assert.equal(claimed.payload.ok, true, name);
      assert.deepEqual(claimed.told, { pickup: null, dropoff: null }, name);
      // A place id sent with the request: the server looks the id up, but that it belongs to this address is the
      // caller's word. Pricing measures from it, as it always has; it never places an end.
      const ids = { pickupPlaceId: "test-place-belfast-centre", dropoffPlaceId: "test-place-dublin-centre" };
      const centres = roadKm(TEST_PLACE_IDS[ids.pickupPlaceId]!, TEST_PLACE_IDS[ids.dropoffPlaceId]!);
      const paired = await ask(env, { pickupAddress: "Newry Town Hall", dropoffAddress: "Swords Castle" }, ids);
      assert.equal(paired.payload.ok, true, name);
      assert.ok(Math.abs((paired.payload.diagnostics as { distanceKm: number }).distanceKm - centres) < 0.1, `${name}: measured between the two ids, ${centres.toFixed(1)} km`);
      assert.deepEqual(paired.told, { pickup: null, dropoff: null }, name);
      // The same when the words fit the ids: an end that came with a place id is not placed by its position.
      assert.deepEqual((await ask(env, { pickupAddress: BARE, dropoffAddress: "Trinity College" }, ids)).told, { pickup: null, dropoff: null }, name);
      // One end with an id, the other looked up from its words.
      assert.deepEqual((await ask(env, { pickupAddress: BARE, dropoffAddress: "Trinity College" }, { dropoffPlaceId: ids.dropoffPlaceId })).told, { pickup: "belfast", dropoff: null }, name);
      assert.deepEqual((await ask(env, { pickupAddress: BARE, dropoffAddress: "Trinity College" }, { pickupPlaceId: ids.pickupPlaceId })).told, { pickup: null, dropoff: "dublin" }, name);
      // And the route kept for a request with ids is never lent to the same words without them.
      assert.deepEqual((await ask(env, { pickupAddress: "Newry Town Hall", dropoffAddress: "Swords Castle" })).told, { pickup: null, dropoff: null }, name);
      assert.deepEqual((await ask(env, { pickupAddress: BARE, dropoffAddress: "Trinity College" })).told, { pickup: "belfast", dropoff: "dublin" }, name);
      // A route already in hand (the calculator keeps one for ten minutes) tells exactly what a fresh one does.
      const fresh = await ask(env, { pickupAddress: "Grand Opera House", dropoffAddress: "Dublin Castle" });
      const reused = await ask(env, { pickupAddress: "Grand Opera House", dropoffAddress: "Dublin Castle" });
      assert.deepEqual(fresh.told, { pickup: "belfast", dropoff: "dublin" }, name);
      assert.deepEqual(reused.told, fresh.told, name);
      if (driveCharge) assert.equal((reused.payload.diagnostics as { routeReused?: boolean }).routeReused, true, `${name}: the second request reused the route`);
      assert.deepEqual((await ask(env, { pickupAddress: "Belfast Zoo", dropoffAddress: "Dublin Castle" })).told, { pickup: null, dropoff: "dublin" }, `${name}: another address has its own ends`);
      // The price is the same whether or not anyone asked which city: asking changes no fare.
      for (const journey of [{ pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { pickupAddress: "Trinity College", dropoffAddress: "Grand Opera House" }, { pickupAddress: alex.address, dropoffAddress: BFS }]) {
        const [asked, plain] = [await ask(env, journey), await ask(env, journey, {}, false)];
        assert.equal(asked.payload.ok, true, name);
        assert.equal(typeof asked.payload.amount, "number", name);
        // Everything in the reply but how long it took and whether the route was already in hand.
        const stable = (payload: Record<string, unknown>) => {
          const diagnostics = { ...(payload.diagnostics as Record<string, unknown>) };
          delete diagnostics.stageMs;
          delete diagnostics.routeReused;
          return { ...payload, diagnostics };
        };
        assert.deepEqual(stable(asked.payload), stable(plain.payload), `${name}: the same reply`);
        assert.ok((asked.payload.diagnostics as { distanceKm?: number }).distanceKm! > 10, name);
        assert.equal(plain.told, "not told");
        // Nothing about it is in what a browser gets back.
        for (const payload of [asked.payload, plain.payload]) assert.doesNotMatch(JSON.stringify(payload), /pickupCity|dropoffCity|resolvedCit|"belfast"|"dublin"/, name);
      }
      // No price, nothing told.
      for (const [why, journey, sent] of [
        ["no pickup", { pickupAddress: "", dropoffAddress: "Dublin Airport" }, {}],
        ["too many passengers", { pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { passengers: 12 }],
        ["too much luggage", { pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { suitcases: 40 }],
        ["a vehicle the owner arranges", { pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { vehicleChoice: "Minibus" }],
      ] as const) {
        const failed = await ask(env, journey, sent);
        assert.notEqual(failed.payload.ok, true, `${name}: ${why}`);
        assert.equal(failed.told, "not told", `${name}: ${why}`);
      }
    }
    // Without the owner's drive charge the route is measured from a position a browser sends, as it always was.
    // That position did not come from the server looking up the address, so it places nothing: here it is even the right one.
    const env = await channelEnv({}, { driveCharge: false });
    const sentWith = await ask(env, { pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { pickupLat: BELFAST.lat, pickupLng: BELFAST.lng });
    assert.deepEqual(sentWith.told, { pickup: null, dropoff: null });
    // With it, the server looks the address up itself whatever a browser sent.
    const own = await ask(await channelEnv({}, { driveCharge: true }), { pickupAddress: BARE, dropoffAddress: "Dublin Airport" }, { pickupLat: 54.7173, pickupLng: -6.2055 });
    assert.deepEqual(own.told, { pickup: "belfast", dropoff: null });
  });

  await check("switched off, nothing is kept and the quotation is byte for byte the same; switched on, the card and the price are untouched", async () => {
    for (const draft of [toDublinAirport(BARE), fromDublinAirport(BARE), between(BARE, "Trinity College"), toDublinAirport(BARE, WEEKDAY, "09:30")]) {
      const name = `${draft.pickupAddress} > ${draft.dropoffAddress} ${draft.outboundDate}`;
      const off = await quoted(await channelEnv({}), draft);
      const alsoOff = await quoted(await channelEnv({ whatsapp: "off", email: "off", phone: "off" }), draft);
      const on = await quoted(await channelEnv({ whatsapp: "on" }), draft);
      for (const none of [off, alsoOff]) {
        assert.equal(none.messages.length, 1, `${name}: the quotation only`);
        assert.equal(none.record.fareParts, undefined, `${name}: no figures and no city kept`);
        assert.doesNotMatch(JSON.stringify(none.record), /pickupCity|dropoffCity/, name);
      }
      assert.deepEqual(steady(alsoOff.messages), steady(off.messages), name);
      assert.deepEqual(steady(on.messages.slice(0, 1)), steady(off.messages), `${name}: the quotation itself is untouched and goes first`);
      assert.equal(on.record.quotedAmount, off.record.quotedAmount, `${name}: the same price`);
      assert.equal(on.record.quotedAmountLabel, off.record.quotedAmountLabel, name);
      // What anyone with the link can read says nothing about it.
      assert.doesNotMatch(JSON.stringify(toQuickQuotePublicSummary(on.record)), /pickupCity|dropoffCity|fareParts/, name);
    }
  });

  await check("the \"Quote saved\" email and Olivia read the same stored quotation", async () => {
    // Email: a held price for a journey whose pickup is a place name.
    const env = await channelEnv({ email: "on", whenAbove: "omit", dublin: "show" });
    const journey = {
      pickupLabel: BARE, dropoffLabel: "Dublin Airport", airportCode: "DUB", isFromAirport: false, returnJourney: false,
      tripDate: NEW_YEARS_DAY, tripTime: "11:00", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)",
    };
    const quote = await createPricedQuickQuote(
      { pickupAddress: BARE, dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false, journeyMode: "one-way", outboundDate: NEW_YEARS_DAY, outboundTime: "11:00", passengers: 2, suitcases: 2, vehicleChoice: "Saloon", expressDropOffSelected: false },
      env as never,
      { createdByOwner: false },
    );
    assert.ok(quote.ok);
    const heldPrice = await createSavedQuoteHeldPrice(env as never, journey as never, { totalAmount: quote.record.quotedAmount, amountLabel: quote.record.quotedAmountLabel } as never, 7);
    assert.ok(heldPrice, "a held price");
    const saved = {
      token: "t".repeat(40), reference: "SQ-TEST01", status: "saved", customerName: alex.name, customerEmail: alex.email,
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      journey, pricing: { totalAmount: heldPrice.amount, currency: "GBP", amountLabel: heldPrice.amountLabel }, heldPrice,
    } as unknown as SavedQuoteRecord;
    const now = new Date();
    const section = await savedQuoteFareExplanation(env as never, saved, now);
    assert.ok(section, "a section for the email");
    const email = buildSavedQuoteInitialBrandedEmail(saved, { now, fareExplanation: section });
    assert.match(email.text, /Illustrative NI meter fare:\n£\d+–£\d+\n/);
    assert.match(email.text, /: Rate 4 \(Christmas and New Year\)/);
    assert.ok(email.text.includes(NOT_REAL));

    // Olivia: the answer kept ready for "that's too dear".
    const say = async (channels: Parameters<typeof channelEnv>[0], pickup: string, dropoff: string) => {
      const response = await handleVoiceQuote(
        new Request("https://internal.invalid/voice/quote", { method: "POST", body: JSON.stringify({ pickup, dropoff, date: WEEKDAY, time: "10:00", passengers: 2, suitcases: 2 }) }),
        (await channelEnv(channels)) as never,
      );
      const body = (await response.json()) as { ok: boolean; say: string; priceGbp: number; priceObjectionSay?: string };
      assert.equal(body.ok, true, JSON.stringify(body));
      return body;
    };
    for (const [pickup, dropoff] of [[BARE, "Dublin Airport"], ["Dublin Airport", BARE]] as const) {
      const on = await say({ phone: "on", whenAbove: "show", dublin: "show" }, pickup, dropoff);
      assert.match(on.priceObjectionSay!, /^I understand\. As an example only, Northern Ireland meter rates over the whole route would be around \d+ to \d+ pounds, .* That isn't an actual Irish or cross-border fare\. Once/, `${pickup} > ${dropoff}`);
      const off = await say({}, pickup, dropoff);
      assert.equal("priceObjectionSay" in off, false);
      assert.equal(on.say, off.say, "the price is said exactly as before");
      assert.equal(on.priceGbp, off.priceGbp);
    }
  });

  realLog(`\nAll ${groups} Belfast and Dublin end checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
