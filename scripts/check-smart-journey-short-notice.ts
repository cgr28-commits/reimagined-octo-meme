/**
 * Smart Journey fares under 24 hours before pickup (owner, 2 Jan 2027: draft only, off until he switches it on).
 *
 * The Worker's own routes, as in check-smart-journey-signed-checkout.ts: a Belfast customer on the empty drive down to a
 * 4:00pm Dublin Airport collection, asking less than 24 hours before. Offered and paid only while that collection is paid
 * in full, past free cancellation, accepted by the owner and unchanged. Fictional people; no network; no real payment.
 */
import assert from "node:assert/strict";
import worker from "../workers/addresses/src/index";
import { saveBookingSettings, getBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { shortNoticeAnchorProblem } from "../workers/addresses/src/smart-journey-short-notice";
import { PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { normalizeCorridorPilot } from "../shared/smart-journey-corridor";
import { PRIMARY_DRIVER_LABEL } from "../shared/paid-booking-record";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { CITY_HALL, DUB } from "./lib/fare-explanation-harness";
import { checkouts, clock, installOfferStandIns } from "./lib/offer-harness";
import { smartJourneyEnv } from "./lib/smart-journey-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

installOfferStandIns();
const SITE = "https://www.myairporttaxini.co.uk";
const CITY_HALL_ID = "test-place-belfast-centre";
const SALOON = "Standard Saloon (1–4 passengers)";
const DAY = standardFareTestDate(14, "13:00");
const HOUR = 3_600_000;
const COLLECTION_MS = parseLondonLocalDateTime(DAY, "16:00")!.getTime();
const REF = "pi_test_source";
type Env = Awaited<ReturnType<typeof smartJourneyEnv>>;
type Offer = { token: string; priceGbp: number; normalFareGbp: number };

/** Sets the Worker's clock to this long before the collection. */
const at = (msBefore: number) => { clock.shift += COLLECTION_MS - msBefore - Date.now(); };
async function call(env: Env, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const r = await (worker as unknown as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}` }, body: JSON.stringify(body) }),
    env,
    { waitUntil(p: Promise<unknown>) { void p.catch(() => undefined); }, passThroughOnException() {} },
  );
  return { status: r.status, body: await r.json() };
}
async function ask(env: Env, time = "13:00") {
  const q = await call(env, "/quote/calculate", {
    pickupAddress: CITY_HALL, dropoffAddress: DUB, pickupPlaceId: CITY_HALL_ID, vehicleType: SALOON, passengers: 2, suitcases: 1,
    outboundDate: DAY, outboundTime: time, returnJourney: false, airportCode: "DUB", fromAirport: false, quoteProtocol: "optional-terminal-access-v4",
  });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  const o = (await call(env, "/quote/smart-journey", { quoteReceipt: q.body.quoteReceipt })).body.offer as Offer | null;
  return { receipt: q.body.quoteReceipt as string, normal: q.body.amount as number, offer: o };
}
async function pay(env: Env, a: Awaited<ReturnType<typeof ask>>, who = fictionalCustomer(0)) {
  const before = checkouts.length;
  const r = await call(env, "/payments", {
    amount: 1, description: "Test", redirectUrl: `${SITE}/booking-confirmed/`, quoteReceipt: a.receipt, quoteProtocol: "optional-terminal-access-v4",
    pickupPlaceId: CITY_HALL_ID, terminalAccessChoices: {}, acceptedFinalAmountGbp: a.offer!.priceGbp, smartJourneyOffer: a.offer!.token,
    booking: {
      customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: CITY_HALL, dropoffLabel: DUB,
      tripDate: DAY, tripTime: "13:00", returnJourney: false, returnDate: "", returnTime: "", passengers: 2, suitcases: 1, vehicle: SALOON, isAirportTrip: true,
      isFromAirport: false, airportCode: "DUB", flightNumber: "", returnFlightNumber: "", terminalAccessChoices: {}, termsAcceptedAt: new Date().toISOString(),
    },
  });
  return { ...r, pages: checkouts.length - before };
}
const setSwitch = (env: Env, more: Record<string, unknown>) => env.TRACKING_STORE.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "belfast_dublin", shortNotice: true, ...more }));
/** The job sheet for the collection, accepted by the given driver. */
async function accepted(env: Env, driver: Record<string, unknown>) {
  const job = (await createTrackingJobFromBooking(env.TRACKING_STORE, (await getPaidBookingRecord(env.TRACKING_STORE, REF)) as never, REF))!;
  await saveTrackingJob(env.TRACKING_STORE, { ...job, ...driver } as never);
}
const OWNER = { assignmentStatus: "accepted", assignedDriverName: PRIMARY_DRIVER_LABEL };
const change = async (env: Env, more: Record<string, unknown>) => savePaidBookingRecord(env.TRACKING_STORE, { ...(await getPaidBookingRecord(env.TRACKING_STORE, REF))!, ...more } as never);

/** Everything in place, 22 hours before the collection (19 before the customer's pickup). */
async function ready(): Promise<Env> {
  at(14 * 24 * HOUR);
  const env = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: DAY, time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
  await accepted(env, OWNER);
  await setSwitch(env, {});
  at(22 * HOUR);
  return env;
}

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  await run();
  passed += 1;
  console.log(`PASS ${name}`);
}

async function main() {
  await check("off by default, and for settings saved before it existed", async () => {
    assert.equal(normalizeCorridorPilot({}).shortNotice, false);
    assert.equal(normalizeCorridorPilot({ enabled: true, area: "belfast_dublin" }).shortNotice, false);
    const env = await ready();
    await env.TRACKING_STORE.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "belfast_dublin" }));
    assert.equal((await ask(env)).offer, null);
  });
  await check("switched on, with a certain collection: offered, and one card page at exactly that price", async () => {
    const env = await ready();
    const a = await ask(env);
    assert.ok(a.offer, "offered 19 hours before pickup");
    assert.ok(a.offer.priceGbp < a.normal);
    const r = await pay(env, a);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.pages, 1);
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), Math.round(a.offer.priceGbp * 100));
    const second = await pay(env, a, fictionalCustomer(1));
    assert.equal(second.status, 409);
    assert.equal(second.pages, 0, "the drive is taken: no second page");
  });
  await check("the free-cancellation boundary: nothing at exactly 24 hours before the collection, offered a minute later", async () => {
    const env = await ready();
    at(24 * HOUR);
    const fixed = { amount: 100, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "16:00" } as never;
    assert.equal(shortNoticeAnchorProblem(fixed, "outbound", COLLECTION_MS - 24 * HOUR), "free_cancellation_open");
    assert.equal(shortNoticeAnchorProblem(fixed, "outbound", COLLECTION_MS - 24 * HOUR + 1), null);
    at(24 * HOUR + 60_000);
    assert.equal((await ask(env)).offer, null);
    at(24 * HOUR - 60_000);
    assert.ok((await ask(env)).offer);
  });
  await check("his ordinary minimum notice is never relaxed, when offered or at checkout", async () => {
    const env = await ready();
    const settings = await getBookingSettings(env.TRACKING_STORE);
    at(3 * HOUR + 12.1 * HOUR);
    assert.equal((await ask(env)).offer, null, "12:54am for the same day needs his approval, whatever the notice");
    await saveBookingSettings(env.TRACKING_STORE, { ...settings, minimumBookingNoticeHours: 16 });
    at(3 * HOUR + 15.9 * HOUR);
    assert.equal((await ask(env)).offer, null, "15.9 hours before pickup");
    at(3 * HOUR + 16.1 * HOUR);
    const a = await ask(env);
    assert.ok(a.offer, "16.1 hours before pickup");
    at(3 * HOUR + 15.9 * HOUR);
    const r = await pay(env, a);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, "smart_journey_unavailable");
    assert.equal(r.pages, 0, "12 minutes later it is under his minimum");
    const strict = await ready();
    await saveBookingSettings(strict.TRACKING_STORE, { ...settings, minimumBookingNoticeHours: 24 });
    assert.equal((await ask(strict)).offer, null, "with his minimum at 24 hours, the switch changes nothing");
  });
  const notCertain: [string, (env: Env) => Promise<unknown>][] = [
    ["a deposit, with cash still due", (e) => change(e, { paymentMethod: "DEPOSIT_CASH", onlineAmountPaid: 40, cashBalanceDue: 160 })],
    ["a deposit, with a card balance", (e) => change(e, { paymentMethod: "DEPOSIT_CARD_BALANCE", onlineAmountPaid: 40 })],
    ["not fully collected", (e) => change(e, { onlineAmountPaid: 100 })],
    ["part refunded", (e) => change(e, { amountRefunded: 20 })],
    ["a change waiting for payment", (e) => change(e, { pendingAmendment: { id: "test" } })],
    ["cancelled", (e) => change(e, { status: "cancelled", operationalStatus: "cancelled" })],
    ["not accepted by anyone", (e) => accepted(e, { assignmentStatus: "unassigned", assignedDriverName: undefined })],
    ["offered to the owner, not accepted", (e) => accepted(e, { ...OWNER, assignmentStatus: "pending" })],
    ["accepted by another driver", (e) => accepted(e, { assignmentStatus: "accepted", assignedDriverName: fictionalCustomer(3).name, assignedDriverEmail: fictionalCustomer(3).email })],
    ["accepted under a name that can't be proved", (e) => accepted(e, { assignmentStatus: "accepted", assignedDriverName: "Fictional" })],
    ["its flight is delayed", (e) => accepted(e, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), delayMinutes: 45 } })],
    ["its flight is cancelled", (e) => accepted(e, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), lastAlert: { at: new Date().toISOString(), kind: "cancelled" } } })],
  ];
  for (const [what, make] of notCertain) {
    await check(`the collection is ${what}: not offered, and an offer already made can't be paid`, async () => {
      const env = await ready();
      const a = await ask(env);
      assert.ok(a.offer, "offered before the change");
      await make(env);
      const r = await pay(env, a);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.code, "smart_journey_unavailable");
      assert.equal(r.pages, 0);
      assert.equal((await ask(env)).offer, null, "not offered again");
    });
  }
  const switches: [string, (env: Env) => Promise<unknown>][] = [
    ["the under-24-hours switch", (e) => setSwitch(e, { shortNotice: false })],
    ["the area, to the whole service area", (e) => setSwitch(e, { area: "service" })],
    ["the emergency stop", (e) => setSwitch(e, { emergencyStop: true })],
  ];
  for (const [what, make] of switches) {
    await check(`changing ${what} stops it, offered or not`, async () => {
      const env = await ready();
      const a = await ask(env);
      assert.ok(a.offer);
      await make(env);
      assert.equal((await pay(env, a)).pages, 0);
      assert.equal((await ask(env)).offer, null);
    });
  }
  await check("the collection moved by five minutes after the offer: that offer can't be paid", async () => {
    const env = await ready();
    const a = await ask(env);
    await change(env, { tripTime: "16:05" });
    const r = await pay(env, a);
    assert.equal(r.status, 409);
    assert.equal(r.pages, 0);
  });
  await check("too late to reach the airport before the collection: normal fare only", async () => {
    const env = await ready();
    assert.equal((await ask(env, "15:00")).offer, null);
  });
  await check("the signed offer gives away nothing new about the collection", async () => {
    const env = await ready();
    const a = await ask(env);
    const claims = JSON.parse(Buffer.from(a.offer!.token.split(".")[1]!, "base64url").toString("utf8"));
    assert.deepEqual(Object.keys(claims.shortNotice[0]), ["id", "stamp"]);
    assert.ok(claims.sourceRefs.includes(claims.shortNotice[0].id), "the id was already in every offer");
  });
  console.log(`\n${passed} short-notice Smart Journey checks passed. Fictional data; no network, no real payment.`);
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
