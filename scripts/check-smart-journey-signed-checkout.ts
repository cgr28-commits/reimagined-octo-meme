/**
 * A Smart Journey fare from the real signed quote, to the real signed offer, to a stand-in card page (follow-up to #1319).
 *
 * Every step is the Worker's own route: /quote/calculate signs the quote, /quote/smart-journey finds and signs the offer,
 * /payments checks both and makes the card page. Only storage, maps, roads and the card company are stand-ins
 * (scripts/lib/smart-journey-harness.ts). The offer must be paid only with the exact quote it came from: another date,
 * time, vehicle or party is refused even when its normal fare is the same to the penny. Fictional people only.
 */
import assert from "node:assert/strict";
import worker from "../workers/addresses/src/index";
import { setOffersSwitch } from "../workers/addresses/src/smart-journey-offers";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { CITY_HALL, DUB, passengerMiles } from "./lib/fare-explanation-harness";
import { checkouts, clock, emails, installOfferStandIns, whatsApps } from "./lib/offer-harness";
import { smartJourneyEnv } from "./lib/smart-journey-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOfferStandIns();
const SITE = "https://www.myairporttaxini.co.uk";
const SALOON = "Standard Saloon (1–4 passengers)";
const CITY_HALL_ID = "test-place-belfast-centre"; // a made-up map id the stand-in map knows
const ESTATE = "Estate";
const DAY = standardFareTestDate(14, "13:00");
const dayAfter = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** The stand-in road to the airport, at the 70 km/h the stand-in router drives. */
const DRIVE_MINUTES = ((passengerMiles(CITY_HALL, DUB) * 1.609344) / 70) * 60;
type Env = Awaited<ReturnType<typeof smartJourneyEnv>>;
type Trip = { date: string; time: string; vehicle: string; passengers: number; suitcases: number };
type Quote = { amount: number; quoteReceipt: string };
type Offer = { token: string; priceGbp: number; normalFareGbp: number; savingGbp: number; pickupDate: string; pickupTime: string; timeChanged: boolean };
const TRIP: Trip = { date: DAY, time: "13:00", vehicle: SALOON, passengers: 2, suitcases: 1 };

async function call(env: Env, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await (worker as unknown as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}` }, body: JSON.stringify(body) }),
    env,
    { waitUntil(p: Promise<unknown>) { void p.catch(() => undefined); }, passThroughOnException() {} },
  );
  return { status: r.status, body: await r.json() };
}
async function quote(env: Env, t: Trip): Promise<Quote> {
  const r = await call(env, "/quote/calculate", {
    pickupAddress: CITY_HALL, dropoffAddress: DUB, pickupPlaceId: CITY_HALL_ID, vehicleType: t.vehicle, passengers: t.passengers, suitcases: t.suitcases,
    outboundDate: t.date, outboundTime: t.time, returnJourney: false, airportCode: "DUB", fromAirport: false, quoteProtocol: "optional-terminal-access-v4",
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.quoteReceipt, "the quote is signed");
  return r.body as Quote;
}
const offerFor = async (env: Env, q: Quote) => (await call(env, "/quote/smart-journey", { quoteReceipt: q.quoteReceipt })).body.offer as Offer | null;
const pay = (env: Env, t: Trip, q: Quote, token?: string, who = fictionalCustomer(0), shown = q.amount) =>
  call(env, "/payments", {
    amount: 1, // never believed: the price comes from the signed quote and the signed offer
    description: "Test", redirectUrl: `${SITE}/booking-confirmed/`, quoteReceipt: q.quoteReceipt, quoteProtocol: "optional-terminal-access-v4",
    pickupPlaceId: CITY_HALL_ID, terminalAccessChoices: {}, acceptedFinalAmountGbp: shown,
    ...(token ? { smartJourneyOffer: token } : {}),
    booking: {
      customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: CITY_HALL, dropoffLabel: DUB,
      tripDate: t.date, tripTime: t.time, returnJourney: false, returnDate: "", returnTime: "", passengers: t.passengers, suitcases: t.suitcases,
      vehicle: t.vehicle, isAirportTrip: true, isFromAirport: false, airportCode: "DUB", flightNumber: "", returnFlightNumber: "",
      terminalAccessChoices: {}, termsAcceptedAt: new Date().toISOString(),
    },
  });

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  await run();
  passed += 1;
  console.log(`PASS ${name}`);
}
/** The card-page attempt is refused as "no longer available", and no card page is made. */
async function refused(env: Env, t: Trip, q: Quote, token: string, what: string, who = fictionalCustomer(0), shown?: number) {
  const before = checkouts.length;
  const r = await pay(env, t, q, token, who, shown);
  assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.code, "smart_journey_unavailable", what);
  assert.equal(checkouts.length, before, `${what}: no card page`);
}

async function main() {
  const env = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: DAY, time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
  const q = await quote(env, TRIP);
  const offer = (await offerFor(env, q))!;

  await check("the signed quote gets a signed Smart Journey offer: lower than the normal fare, and the sums agree", async () => {
    assert.ok(offer, "an offer was made for the made-up drive");
    assert.match(offer.token, /^sjo1\./);
    assert.ok(offer.priceGbp > 0 && offer.priceGbp < offer.normalFareGbp);
    assert.equal(Math.round((offer.priceGbp + offer.savingGbp) * 100), Math.round(offer.normalFareGbp * 100));
    assert.equal(offer.normalFareGbp, q.amount, "no services chosen: the normal fare is the quote");
  });

  // Same normal fare, another journey: the cases where the price alone could not tell the two quotes apart.
  const others: [string, Trip][] = [
    ["another date", { ...TRIP, date: standardFareTestDateAfter(DAY) }],
    ["another time", { ...TRIP, time: "13:30" }],
    ["another number of passengers", { ...TRIP, passengers: 3 }],
    ["another number of suitcases", { ...TRIP, suitcases: 2 }],
  ];
  for (const [what, trip] of others) {
    await check(`${what} at the same normal fare: the first quote's offer is refused, and no card page is made`, async () => {
      const other = await quote(env, trip);
      assert.equal(other.amount, q.amount, `the case needs the same normal fare (${what})`);
      assert.notEqual(other.quoteReceipt, q.quoteReceipt);
      await refused(env, trip, other, offer.token, what);
    });
  }
  await check("another vehicle: refused the same way", async () => {
    const trip = { ...TRIP, vehicle: ESTATE };
    await refused(env, trip, await quote(env, trip), offer.token, "Estate quote, Saloon offer");
  });
  await check("an altered offer, one past its end time, and one after the owner's switch is turned off are all refused", async () => {
    const [head, body, signature] = offer.token.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const cheaper = Buffer.from(JSON.stringify({ ...claims, priceGbp: 1 })).toString("base64url");
    await refused(env, TRIP, q, `${head}.${cheaper}.${signature}`, "altered price");
    await setOffersSwitch(env.TRACKING_STORE, false, new Date());
    await refused(env, TRIP, q, offer.token, "switched off");
    await setOffersSwitch(env.TRACKING_STORE, true, new Date());
    const was = clock.shift;
    clock.shift += 21 * 60_000;
    const fresh = await quote(env, TRIP);
    await refused(env, TRIP, fresh, offer.token, "after 20 minutes");
    clock.shift = was;
  });

  await check("with its own quote but another amount on screen: no card page", async () => {
    const before = checkouts.length;
    const r = await pay(env, TRIP, q, offer.token, fictionalCustomer(0), q.amount);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, "fare_mismatch");
    assert.equal(checkouts.length, before);
  });
  await check("with its own quote: one card page, at exactly the offer's price", async () => {
    const before = checkouts.length;
    const r = await pay(env, TRIP, q, offer.token, fictionalCustomer(0), offer.priceGbp);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(checkouts.length, before + 1);
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), Math.round(offer.priceGbp * 100), "the card page asks for the Smart Journey fare");
  });
  await check("once that page is made, a second customer's checkout on the same offer makes no second card page", async () => {
    await refused(env, TRIP, q, offer.token, "drive already taken", fictionalCustomer(1), offer.priceGbp);
  });
  await check("without the offer the same quote is charged at the normal fare", async () => {
    const clean = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: dayAfter(dayAfter(DAY)), time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
    const again = await quote(clean, TRIP);
    const r = await pay(clean, TRIP, again);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), Math.round(again.amount * 100));
  });
  // The drive this is for (owner priority, 2 Jan 2027): a Belfast to Dublin Airport customer on the empty drive down to a
  // collection there. A Sunday, so weekend prices apply too.
  const sunday = nextSunday();
  const sundayEnv = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: sunday, time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
  await check("a Sunday drive down to a 4:00pm Dublin collection: the customer is always dropped off before it, and pays the signed price", async () => {
    let offered = 0;
    for (const time of ["12:00", "13:00", "14:30", "15:30"]) {
      const trip = { ...TRIP, date: sunday, time };
      const asked = await quote(sundayEnv, trip);
      const o = await offerFor(sundayEnv, asked);
      console.log(`  asked ${time}: ${o ? `${o.pickupTime}, £${o.priceGbp} instead of £${o.normalFareGbp}` : "normal fare only"}`);
      if (!o) continue;
      offered += 1;
      const [h, m] = o.pickupTime.split(":").map(Number) as [number, number];
      const arrives = h * 60 + m + DRIVE_MINUTES;
      assert.equal(o.pickupDate, sunday);
      assert.ok(arrives <= 16 * 60, `${time}: arrives ${arrives - 16 * 60} minutes after the collection`);
    }
    assert.ok(offered > 0, "at least one of those times fits the drive");
    const trip = { ...TRIP, date: sunday };
    const asked = await quote(sundayEnv, trip);
    const o = (await offerFor(sundayEnv, asked))!;
    const r = await pay(sundayEnv, trip, asked, o.token, fictionalCustomer(2), o.priceGbp);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), Math.round(o.priceGbp * 100));
  });
  await check("under 24 hours before pickup: no Smart Journey fare, as now", async () => {
    const soon = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: DAY, time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
    const was = clock.shift;
    clock.shift += parseLondonLocalDateTime(DAY, "13:00")!.getTime() - Date.now() - 25 * 3_600_000;
    assert.ok(await offerFor(soon, await quote(soon, TRIP)), "25 hours before: offered");
    clock.shift += 2 * 3_600_000;
    assert.equal(await offerFor(soon, await quote(soon, TRIP)), null, "23 hours before: not offered");
    clock.shift = was;
  });
  // Starting a payment tells the business inbox, once for each card page. The customer is sent nothing.
  assert.equal(whatsApps.length, 0);
  assert.deepEqual(emails.map((e) => e.to), checkouts.map(() => "bookings@myairporttaxini.co.uk"), "only the business's own payment-started alerts");
  console.log(`\n${passed} signed Smart Journey checkout checks passed. Fictional data; no network, no real payment.`);
}
/** A Sunday at least a week away, outside the Christmas, New Year and bank holiday prices. */
function nextSunday(): string {
  for (let days = 8; days < 80; days += 1) {
    const saturday = new Date(Date.now() + (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const sunday = dayAfter(saturday);
    if (new Date(`${sunday}T12:00:00Z`).getUTCDay() === 0 && !/^\d{4}-(12-|01-0[1-5])/.test(sunday)) return sunday;
  }
  throw new Error("no Sunday found");
}
/** The next standard-fare day after this one. */
function standardFareTestDateAfter(date: string): string {
  for (let days = 15; days < 60; days += 1) {
    const next = standardFareTestDate(days, "13:00");
    if (next > date) return next;
  }
  throw new Error("no later standard-fare day");
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
