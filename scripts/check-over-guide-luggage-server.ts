/**
 * More suitcases than a vehicle's guide, or too few seats (#1466): the Worker's own routes, whatever a browser sends.
 *
 *   npm run test:safe -- scripts/check-over-guide-luggage-server.ts
 *
 * The quote screen sends an over-guide choice as a request. This proves the server never turns one into a price, a saved
 * quote or a payment, even for a changed page, and that the request itself is stored and emailed without a payment.
 * Real Worker routes, fictional customers, stand-ins for every outside service.
 */
import assert from "node:assert/strict";
import worker from "../workers/addresses/src/index";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { BFS, DUB, memoryKv, taylor } from "./lib/fare-explanation-harness";
import { checkouts, clock, emails, installOfferStandIns, offerEnv, whatsApps, type OfferEnv } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOfferStandIns();
const log = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) log(...args); };
console.warn = () => {};
// The stand-ins refuse the backup email service on purpose; the Worker then uses the next one and logs it.
const problem = console.error;
console.error = (...args: unknown[]) => { if (!/^Email via/.test(String(args[0]))) problem(...args); };
const SITE = "https://www.myairporttaxini.co.uk";
const date = standardFareTestDate(12, "12:00");
const returnDate = standardFareTestDate(20, "12:00");
type Party = { vehicle: string; passengers: number; suitcases: number; returning?: boolean };
type Route = { from: string; to: string; airport: string | null; fromAirport?: boolean };
const TO_DUBLIN: Route = { from: taylor.address, to: DUB, airport: "DUB" };
const BETWEEN_AIRPORTS: Route = { from: BFS, to: DUB, airport: "DUB" };
let ip = 0;
async function call(env: OfferEnv, path: string, body: unknown) {
  ip += 1;
  const response = await worker.fetch(
    new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + (ip % 250)}` }, body: JSON.stringify(body) }),
    env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
const dates = (p: Party) => ({ returnJourney: Boolean(p.returning), returnDate: p.returning ? returnDate : "", returnTime: p.returning ? "12:00" : "" });
const quote = (env: OfferEnv, r: Route, p: Party) => call(env, "/quote/calculate", {
  pickupAddress: r.from, dropoffAddress: r.to, outboundDate: date, outboundTime: "12:00", ...dates(p), passengers: p.passengers, suitcases: p.suitcases,
  vehicleType: p.vehicle, vehicleChoice: p.vehicle, quoteProtocol: "optional-terminal-access-v4",
});
const booking = (r: Route, p: Party) => ({
  customerName: taylor.name, customerEmail: taylor.email, mobileNumber: taylor.mobile, tripLabel: "Airport transfer", pickupLabel: r.from, dropoffLabel: r.to,
  tripDate: date, tripTime: "12:00", ...dates(p), passengers: p.passengers, suitcases: p.suitcases, vehicle: p.vehicle, isAirportTrip: true,
  isFromAirport: r === BETWEEN_AIRPORTS, airportCode: r.airport, flightNumber: "BA1234", returnFlightNumber: "BA1234", terminalAccessChoices: {}, termsAcceptedAt: new Date().toISOString(),
});
const pay = (env: OfferEnv, r: Route, p: Party, more: Record<string, unknown> = {}) => call(env, "/payments", {
  booking: booking(r, p), amount: 100, acceptedFinalAmountGbp: 100, journeyFareGbp: 100, description: "Test", redirectUrl: `${SITE}/booking-confirmed/`, ...more,
});
const save = (env: OfferEnv, r: Route, p: Party) => call(env, "/saved-quotes", {
  channel: "email", customerName: "", customerEmail: taylor.email.replace("@", `+${ip}@`), pricing: { totalAmount: 1 },
  journey: { pickupLabel: r.from, dropoffLabel: r.to, airportCode: r.airport, isAirportTrip: true, isFromAirport: r === BETWEEN_AIRPORTS, tripDate: date, tripTime: "12:00", ...dates(p), passengers: p.passengers, suitcases: p.suitcases, vehicle: p.vehicle, tripLabel: "Airport transfer" },
});
const gaps: string[] = [];

async function main() {
  const env = Object.assign(await offerEnv(), { BOOKING_COUNTER: memoryKv() });
  const settings = await getOwnerPricingSettings(env.TRACKING_STORE);
  // The dearest case for this check: every vehicle sold instantly, so only the seats and luggage can refuse it.
  const sell = (minibus: boolean, executive: boolean) => saveOwnerPricingSettings(env.TRACKING_STORE, {
    ...settings, minibus: { ...settings.minibus, publicEnabled: minibus, requestQuote: false }, executive: { ...settings.executive, publicEnabled: executive, requestQuote: false },
  } as never);
  await sell(true, true);

  for (const route of [TO_DUBLIN, BETWEEN_AIRPORTS]) {
    const name = route === TO_DUBLIN ? "to the airport" : "airport to airport";
    const good = await quote(env, route, { vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 2 });
    assert.ok(good.body.ok && good.body.amount > 0, `${name}: control: a party that fits gets a price: ${JSON.stringify(good.body).slice(0, 200)}`);
    const agreed = { quoteReceipt: good.body.quoteReceipt, amount: good.body.amount, acceptedFinalAmountGbp: good.body.amount, journeyFareGbp: good.body.journeyFareGbp, airportFixedCostsGbp: good.body.airportFixedCostsGbp };
    const control = await pay(env, route, { vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 2 }, agreed);
    assert.equal(control.status, 200, `${name}: control: that party can pay: ${JSON.stringify(control.body).slice(0, 200)}`);
    const before = checkouts.length;
    for (const returning of [false, true]) for (const p of [
      { vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 3 }, { vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 5 },
      { vehicle: ESTATE_VEHICLE, passengers: 2, suitcases: 5 }, { vehicle: EXECUTIVE_VEHICLE, passengers: 2, suitcases: 3 },
      { vehicle: SALOON_VEHICLE, passengers: 5, suitcases: 1 }, { vehicle: ESTATE_VEHICLE, passengers: 8, suitcases: 1 },
      { vehicle: EXECUTIVE_VEHICLE, passengers: 4, suitcases: 1 }, { vehicle: MINIBUS_VEHICLE, passengers: 9, suitcases: 1 },
    ]) {
      const party = { ...p, returning }; const label = `${name}${returning ? ", return" : ""}: ${p.vehicle} for ${p.passengers} with ${p.suitcases}`;
      const q = await quote(env, route, party);
      if (q.body.ok) gaps.push(`${label}: priced £${q.body.amount}`);
      const s = await save(env, route, party);
      if (s.status < 300 && s.body.ok !== false) gaps.push(`${label}: quote saved`);
      const plain = await pay(env, route, party);
      if (plain.status < 300) gaps.push(`${label}: payment started`);
      // A genuine signed quote for a party that fits, with the suitcases or passengers changed afterwards.
      const forged = await pay(env, route, party, agreed);
      if (forged.status < 300) gaps.push(`${label}: payment started on another party's signed quote`);
    }
    if (checkouts.length !== before) gaps.push(`${name}: ${checkouts.length - before} checkouts created`);
  }
  assert.deepEqual(gaps, [], "no price, saved quote or payment for a vehicle that is over its guide or too small");
  log("OK  over the guide or too few seats: no instant price, saved quote or payment, one way or return, with or without a signed quote");

  // No signing key: the server prices the payment again itself, so its own seat and luggage rules are what refuse it.
  // Airport to airport is not covered here: without a signing key that branch checks seats but not luggage. Reported on
  // #1482; it is payment code, so it waits for the owner. With the key, as above, it is refused.
  const bare = Object.assign(await offerEnv(), { QUOTE_RECEIPT_SECRET: "" });
  const fits = { vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 2 };
  const price = (await quote(bare, TO_DUBLIN, fits)).body;
  const agreed = { amount: price.amount, acceptedFinalAmountGbp: price.amount, journeyFareGbp: price.journeyFareGbp, airportFixedCostsGbp: price.airportFixedCostsGbp };
  assert.equal((await pay(bare, TO_DUBLIN, fits, agreed)).status, 200, "control: a party that fits can pay");
  for (const p of [{ vehicle: SALOON_VEHICLE, passengers: 2, suitcases: 4 }, { vehicle: SALOON_VEHICLE, passengers: 5, suitcases: 1 }]) {
    const answer = await pay(bare, TO_DUBLIN, p, agreed);
    assert.deepEqual([answer.status, answer.body.code], [409, "vehicle_unavailable"], JSON.stringify(p));
  }
  log("OK  with no signed quotes at all, the server's own rules refuse the same changes");

  await sell(false, false);
  clock.shift += 90_000; // past the Worker's short memory of the prices
  const started = checkouts.length;
  for (const vehicle of [MINIBUS_VEHICLE, EXECUTIVE_VEHICLE]) {
    const party = { vehicle, passengers: 2, suitcases: 1 };
    assert.notEqual((await quote(env, TO_DUBLIN, party)).body.ok, true, `${vehicle} switched off: no price`);
    assert.ok((await pay(env, TO_DUBLIN, party)).status >= 400, `${vehicle} switched off: no payment`);
  }
  assert.equal(checkouts.length, started);
  log("OK  a vehicle switched off in the dashboard: no price or payment");

  const party = { vehicle: SALOON_VEHICLE, passengers: 3, suitcases: 3 };
  const sent = emails.length, messages = whatsApps.length;
  const request = await call(env, "/a2a-quotes", { booking: booking(TO_DUBLIN, party) });
  assert.ok(request.body.ok && /^MATNI-/.test(request.body.reference), JSON.stringify(request.body));
  assert.equal(request.body.status, "AWAITING_QUOTE", "waits for the owner");
  const stored = JSON.stringify([...(env.TRACKING_STORE as unknown as { data: Map<string, string> }).data].filter(([, value]) => String(value).includes(request.body.reference)));
  assert.match(stored, /Standard Saloon/); assert.match(stored, /suitcases\\":3/);
  assert.doesNotMatch(stored, /paidAt\\":\\"|quotedPriceGbp\\":\d/, "no price and not paid");
  const told = await call(env, "/bookings", { customerName: taylor.name, sendEmail: true, booking: { ...booking(TO_DUBLIN, party), a2aQuoteReference: request.body.reference },
    message: "Hi, I would like to enquire about booking the following.\n\nPlease send me a quote and confirm availability.\n\nLuggage: more suitcases than the Saloon (Sedan) guide. Please confirm the space." });
  assert.ok(told.body.ok, JSON.stringify(told.body));
  assert.ok(emails.slice(sent).some((email) => /Please confirm the space/.test(`${email.text}${email.html}`)), `the owner's email says what to confirm: ${emails.slice(sent).map((e) => e.subject)}`);
  assert.deepEqual([checkouts.length, whatsApps.length], [started, messages], "no payment and no WhatsApp");
  log("OK  the request is stored for the owner with its vehicle and suitcases, emailed with the luggage line, and takes no payment");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
