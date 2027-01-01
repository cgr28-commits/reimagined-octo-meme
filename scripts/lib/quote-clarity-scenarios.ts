/**
 * Fictional quotations for the #1390 previews and their checks. Made-up people, made-up fares.
 * The one real-world item is the owner's own acceptance example, which uses public landmarks
 * (Belfast City Hall, Dublin Airport) and a fictional fixed fare.
 */
import { buildQuoteClarity, type QuoteClarity, type QuoteClarityInput } from "../../shared/quote-clarity";
import { composeWebsiteFareBreakdown, type WebsiteFareBreakdown } from "../../shared/website-fare-breakdown";
import { fictionalCustomer } from "../fixtures/fictional-customers";

const SALOON = "Standard Saloon (1–4 passengers)";
const alex = fictionalCustomer(0); // Lisburn
const casey = fictionalCustomer(1); // Bangor
const robin = fictionalCustomer(2); // Belfast
const taylor = fictionalCustomer(4); // Newry

/** Every example is a quotation the customer can book now with the link they already hold. */
const BOOKABLE = { status: "bookable", bookingLinkAvailable: true } as const;

export type QuoteClarityScenario = {
  id: string;
  title: string;
  /** What the example shows, in a sentence for the reviewer. */
  about: string;
  /** The made-up facts behind it, so every figure on the preview can be traced. */
  facts: string[];
  input: QuoteClarityInput;
  /** The website's existing price breakdown for the same quotation (returns priced by the calculator). */
  breakdown?: WebsiteFareBreakdown;
  outboundWhen?: string;
  returnWhen?: string;
};

/** A weekday airport return, priced by the calculator. Both journeys can be estimated. */
const lisburnReturn: QuoteClarityScenario = {
  id: "lisburn-bfs-return",
  title: "Lisburn ⇄ Belfast International, weekday return",
  about: "A return priced by the quote calculator: the two journeys differ because the return is a night-time airport collection.",
  facts: [
    `Customer: ${alex.name} (fictional). ${alex.address} to Belfast International Airport and back.`,
    "Out Wed 10 Feb 2027 at 9:30am; back Wed 17 Feb, flight lands 9:15pm. 2 passengers, Saloon. 17.6 miles each way.",
    "Fictional fares: £38 out, £42 back before discount. 5% return discount £4. Terminal access £3 each way. Amount payable £82.",
  ],
  input: {
    trigger: "price_objection",
    journey: {
      pickupAddress: alex.address,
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
    ...BOOKABLE,
    engine: { outboundOneWayBeforeAccessGbp: 38, returnOneWayBeforeAccessGbp: 42, outboundFixedGbp: 0, returnFixedGbp: 0 },
    outboundAirportAccessGbp: 3,
    returnAirportAccessGbp: 3,
    returnDiscountRate: 0.05,
    displayedReturnSavingGbp: 4,
    route: { distanceKm: 28.4, durationMinutes: 32 },
    returnIsOutboundReversed: true,
    now: new Date("2027-01-20T12:00:00Z"),
  },
  breakdown: composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: 76,
    outboundAirportAccessChargeGbp: 3,
    returnAirportAccessChargeGbp: 3,
    returnJourney: true,
  }),
  outboundWhen: "Wed 10 Feb, 9:30am",
  returnWhen: "Wed 17 Feb, 9:15pm",
};

/** The same journeys quoted higher: the fixed fare is above the estimate, and the estimate is still given. */
const lisburnReturnDear: QuoteClarityScenario = {
  ...lisburnReturn,
  id: "lisburn-bfs-return-above-estimate",
  title: "The same return at a higher fixed fare",
  about: "The fixed fare is above the top of the estimate. The estimate is still given, as a fair comparison whichever is higher, and nothing says or implies that the fixed fare is cheaper.",
  facts: [
    `Customer: ${alex.name} (fictional). Same journeys and times as the first example.`,
    "Fictional fares: £58 out, £64 back before discount. 5% return discount £6.10. Terminal access £3 each way. Amount payable £122.",
  ],
  input: {
    ...lisburnReturn.input,
    fixedTotalGbp: 122,
    engine: { outboundOneWayBeforeAccessGbp: 58, returnOneWayBeforeAccessGbp: 64, outboundFixedGbp: 0, returnFixedGbp: 0 },
    displayedReturnSavingGbp: 6.1,
  },
  breakdown: composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: 115.9,
    outboundAirportAccessChargeGbp: 3,
    returnAirportAccessChargeGbp: 3,
    returnJourney: true,
  }),
};

/**
 * Out on a weekday, back at the weekend, and the road back is longer: the two journeys are at
 * different rates and different distances, and the bank-holiday illustration is hypothetical for
 * the outbound journey only.
 */
const weekendReturn: QuoteClarityScenario = {
  id: "bangor-bhd-weekday-out-weekend-back",
  title: "Bangor ⇄ Belfast City Airport, out on a weekday and back on a Sunday",
  about: "The outbound journey is at the weekday rate and the return at the weekend rate, over a slightly longer road back. The illustration puts the weekend and bank-holiday rate on both journeys and says which journey it does not apply to.",
  facts: [
    `Customer: ${casey.name} (fictional). ${casey.address} to Belfast City Airport and back.`,
    "Out Fri 12 Feb 2027 at 10:00am (12.4 miles); back Sun 14 Feb, flight lands 4:00pm (13.1 miles back). 2 passengers, Saloon.",
    "Fictional fares: £30 out, £36 back before discount. 5% return discount £3.30. Terminal access £3 each way. Amount payable £69.",
  ],
  input: {
    trigger: "price_objection",
    journey: {
      pickupAddress: casey.address,
      dropoffAddress: "Belfast City Airport",
      airportCode: "BHD",
      fromAirport: false,
      returnJourney: true,
      outboundDate: "2027-02-12",
      outboundTime: "10:00",
      returnDate: "2027-02-14",
      returnTime: "16:00",
      vehicleType: SALOON,
      passengers: 2,
      terminalAccessIncluded: true,
    },
    fixedTotalGbp: 69,
    ...BOOKABLE,
    engine: { outboundOneWayBeforeAccessGbp: 30, returnOneWayBeforeAccessGbp: 36, outboundFixedGbp: 0, returnFixedGbp: 0 },
    outboundAirportAccessGbp: 3,
    returnAirportAccessGbp: 3,
    returnDiscountRate: 0.05,
    displayedReturnSavingGbp: 3.3,
    route: { distanceKm: 12.4 * 1.609344, durationMinutes: 26 },
    returnRoute: { distanceKm: 13.1 * 1.609344, durationMinutes: 28 },
    now: new Date("2027-01-20T12:00:00Z"),
  },
  breakdown: composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: 62.7,
    outboundAirportAccessChargeGbp: 3,
    returnAirportAccessChargeGbp: 3,
    returnJourney: true,
  }),
  outboundWhen: "Fri 12 Feb, 10:00am",
  returnWhen: "Sun 14 Feb, 4:00pm",
};

/** A cross-border return: different tolls and parking each way, and no meter figure for either journey. */
const dublinReturn: QuoteClarityScenario = {
  id: "belfast-dublin-airport-return",
  title: "Belfast ⇄ Dublin Airport return",
  about: "The two journeys carry different fixed costs (tolls out; tolls and pick-up parking back). A journey that crosses the border has no meter figure: the reassurance, the price and the two journey amounts stand on their own.",
  facts: [
    `Customer: ${robin.name} (fictional). ${robin.address} to Dublin Airport Terminal 1 and back.`,
    "Out Thu 4 Mar 2027 at 5:30am; back Thu 11 Mar, flight lands 10:40pm. 2 passengers, Saloon. 104 miles each way.",
    "Fictional fares: £200 out (incl. £4 tolls), £215 back (incl. £9 tolls and parking) before discount. 5% return discount £20.10 on the vehicle fares. Amount payable £395.",
  ],
  input: {
    trigger: "price_objection",
    journey: {
      pickupAddress: robin.address,
      dropoffAddress: "Dublin Airport Terminal 1",
      airportCode: "DUB",
      fromAirport: false,
      returnJourney: true,
      outboundDate: "2027-03-04",
      outboundTime: "05:30",
      returnDate: "2027-03-11",
      returnTime: "22:40",
      vehicleType: SALOON,
      passengers: 2,
    },
    fixedTotalGbp: 395,
    ...BOOKABLE,
    engine: { outboundOneWayBeforeAccessGbp: 200, returnOneWayBeforeAccessGbp: 215, outboundFixedGbp: 4, returnFixedGbp: 9 },
    outboundAirportAccessGbp: 0,
    returnAirportAccessGbp: 0,
    returnDiscountRate: 0.05,
    displayedReturnSavingGbp: 20.1,
    route: { distanceKm: 104 * 1.609344, durationMinutes: 125 },
    returnIsOutboundReversed: true,
    now: new Date("2027-02-01T12:00:00Z"),
  },
  breakdown: composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: 381.9,
    airportFixedCostsGbp: 13,
    returnJourney: true,
  }),
  outboundWhen: "Thu 4 Mar, 5:30am",
  returnWhen: "Thu 11 Mar, 10:40pm",
};

/** A festive-date journey that stays in Northern Ireland: Rate 4 applies and the comparison can be supported. */
const newryNewYear: QuoteClarityScenario = {
  id: "newry-bfs-new-years-day",
  title: "Newry → Belfast International, New Year's Day",
  about: "New Year's Day is one of the four dates, so the first quotation carries the comparison. The journey stays in Northern Ireland and Rate 4 applies all day on 1 January.",
  facts: [
    `Customer: ${taylor.name} (fictional). ${taylor.address} to Belfast International Airport, one way.`,
    "Fri 1 Jan 2027 at 10:00am. 2 passengers, Saloon. 49 miles. Fictional fixed fare £186 including £3 terminal access.",
  ],
  input: {
    trigger: "festive_quotation",
    journey: {
      pickupAddress: taylor.address,
      dropoffAddress: "Belfast International Airport",
      airportCode: "BFS",
      fromAirport: false,
      returnJourney: false,
      outboundDate: "2027-01-01",
      outboundTime: "10:00",
      vehicleType: SALOON,
      passengers: 2,
      terminalAccessIncluded: true,
    },
    fixedTotalGbp: 186,
    ...BOOKABLE,
    engine: { outboundFixedGbp: 0 },
    outboundAirportAccessGbp: 3,
    route: { distanceKm: 49 * 1.609344, durationMinutes: 62 },
    now: new Date("2026-12-29T12:00:00Z"),
  },
};

/**
 * The owner's acceptance example from #1390: public landmarks and a fictional fixed fare. The
 * journey crosses the border, so by default the quotation carries no meter figure.
 */
const dublinNewYear: QuoteClarityScenario = {
  id: "city-hall-dublin-airport-new-years-day",
  title: "Belfast City Hall → Dublin Airport, New Year's Day",
  about: "The example journey from #1390. It crosses the border, so no meter figure is given: neither the Northern Ireland tariff's application nor like-for-like tolls can be established. The reassurance and the fixed price are sent as usual.",
  facts: [
    "Public landmarks, not a customer. Belfast City Hall to Dublin Airport Terminal 1, one way.",
    "Fri 1 Jan 2027 at 10:00am. 98 miles. Fictional fixed fare £300 (not the business's actual fare).",
  ],
  input: {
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
    ...BOOKABLE,
    engine: { outboundFixedGbp: 4 },
    outboundAirportAccessGbp: 0,
    route: { distanceKm: 98 * 1.609344, durationMinutes: 120 },
    now: new Date("2026-12-29T12:00:00Z"),
  },
};

/** A local one-way on Christmas Eve morning: the date carries the comparison, but Rate 4 has not started. */
const christmasEveMorning: QuoteClarityScenario = {
  id: "bangor-bhd-christmas-eve-morning",
  title: "Bangor → Belfast City Airport, Christmas Eve morning",
  about: "Christmas Eve is one of the four dates, but Rate 4 only starts at 2pm. At 9am the ordinary weekday rate is used and named.",
  facts: [
    `Customer: ${casey.name} (fictional). ${casey.address} to Belfast City Airport, one way.`,
    "Thu 24 Dec 2026 at 9:00am. 3 passengers, Saloon. 12.4 miles. Fictional fixed fare £31 including £3 terminal access.",
  ],
  input: {
    trigger: "festive_quotation",
    journey: {
      pickupAddress: casey.address,
      dropoffAddress: "Belfast City Airport",
      airportCode: "BHD",
      fromAirport: false,
      returnJourney: false,
      outboundDate: "2026-12-24",
      outboundTime: "09:00",
      vehicleType: SALOON,
      passengers: 3,
      terminalAccessIncluded: true,
    },
    fixedTotalGbp: 31,
    ...BOOKABLE,
    engine: { outboundFixedGbp: 0 },
    outboundAirportAccessGbp: 3,
    route: { distanceKm: 12.4 * 1.609344, durationMinutes: 26 },
    now: new Date("2026-12-10T12:00:00Z"),
  },
};

/** An owner-typed return price: a total and nothing else. */
const ownerTypedReturn: QuoteClarityScenario = {
  id: "owner-typed-return",
  title: "Owner-typed return price (Quick Quote with a typed fare, Send a price)",
  about: "The owner typed £240 for both journeys. No journey amount exists, so none is shown and none is invented.",
  facts: [
    `Customer: ${casey.name} (fictional). ${casey.address} to Dublin Airport and back. Owner-typed price £240.`,
  ],
  input: {
    trigger: "price_objection",
    journey: {
      pickupAddress: casey.address,
      dropoffAddress: "Dublin Airport Terminal 2",
      airportCode: "DUB",
      fromAirport: false,
      returnJourney: true,
      outboundDate: "2027-04-13",
      outboundTime: "07:00",
      returnDate: "2027-04-20",
      returnTime: "18:30",
      vehicleType: SALOON,
      passengers: 2,
    },
    fixedTotalGbp: 240,
    ...BOOKABLE,
    engine: null,
    now: new Date("2027-03-20T12:00:00Z"),
  },
};

export const QUOTE_CLARITY_SCENARIOS = {
  lisburnReturn,
  lisburnReturnDear,
  weekendReturn,
  dublinReturn,
  newryNewYear,
  dublinNewYear,
  christmasEveMorning,
  ownerTypedReturn,
} as const;

export function scenarioClarity(scenario: QuoteClarityScenario, overrides: Partial<QuoteClarityInput> = {}): QuoteClarity {
  const result = buildQuoteClarity({ ...scenario.input, ...overrides });
  if (!result) throw new Error(`Scenario ${scenario.id} has no message`);
  return result;
}
