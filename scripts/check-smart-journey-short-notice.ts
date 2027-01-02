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
import { createTrackingJobFromBooking, listTrackingJobsForDateRange, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { proveShortNoticeAnchors, shortNoticeAnchorProblem } from "../workers/addresses/src/smart-journey-short-notice";
import { PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { normalizeCorridorPilot } from "../shared/smart-journey-corridor";
import { reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { saveOwnerAccountProfile } from "../workers/addresses/src/owner-profile-store";
import { PRIMARY_DRIVER_LABEL } from "../shared/paid-booking-record";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { CITY_HALL, DUB } from "./lib/fare-explanation-harness";
import { checkouts, clock, installOfferStandIns, OWNER_KEY, paidIds } from "./lib/offer-harness";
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
async function call(env: Env, path: string, body: unknown, more: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await (worker as unknown as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(
    new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}`, ...more }, body: JSON.stringify(body) }),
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
/** The owner's own account and job details, and another driver's: all fictional. */
const me = fictionalCustomer(5);
const other = fictionalCustomer(3);
const OWNER = { assignmentStatus: "accepted", assignedDriverName: me.name.split(" ")[0], assignedDriverEmail: me.email, assignedDriverMobile: me.mobile, assignedDriverReg: "TE57 OWN" };
const OTHER = { assignmentStatus: "accepted", assignedDriverName: other.name, assignedDriverEmail: other.email, assignedDriverMobile: other.mobile, assignedDriverReg: "TE57 OTH" };
const change = async (env: Env, more: Record<string, unknown>) => savePaidBookingRecord(env.TRACKING_STORE, { ...(await getPaidBookingRecord(env.TRACKING_STORE, REF))!, ...more } as never);

/** Everything in place, 22 hours before the collection (19 before the customer's pickup). */
async function ready(): Promise<Env> {
  at(14 * 24 * HOUR);
  const env = await smartJourneyEnv({ pickup: DUB, dropoff: CITY_HALL, date: DAY, time: "16:00", fromAirport: "DUB", minutes: 110, at: [53.4264, -6.2499, 54.5964, -5.9302] });
  await saveOwnerAccountProfile(env.TRACKING_STORE, { displayName: me.name, email: me.email, mobile: me.mobile, make: "Test", model: "Car", colour: "Grey", registration: "TE57 OWN" } as never);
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
    const fixed = { amount: 100, onlineAmountPaid: 100, paymentMethod: "FULL_ONLINE", currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "16:00" } as never;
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
  const NO_DETAILS = { assignmentStatus: "accepted", assignedDriverEmail: undefined, assignedDriverMobile: undefined, assignedDriverReg: undefined };
  const notCertain: [string, (env: Env) => Promise<unknown>][] = [
    ["a deposit, with cash still due", (e) => change(e, { paymentMethod: "DEPOSIT_CASH", onlineAmountPaid: 40, cashBalanceDue: 160 })],
    ["a deposit, with a card balance", (e) => change(e, { paymentMethod: "DEPOSIT_CARD_BALANCE", onlineAmountPaid: 40 })],
    ["an older record that doesn't say how it was paid", (e) => change(e, { paymentMethod: undefined })],
    ["a record with no amount collected", (e) => change(e, { onlineAmountPaid: undefined })],
    ["a record whose collected amount can't be read", (e) => change(e, { onlineAmountPaid: Number.NaN })],
    ["a record with an impossible amount", (e) => change(e, { onlineAmountPaid: 200.005 })],
    ["repriced, with a top-up that may already be in the total", (e) => change(e, { amount: 250, onlineAmountPaid: 230, additionalPayments: [{ amount: 30 }] })],
    ["repriced, with a top-up that isn't a real amount", (e) => change(e, { amount: 250, additionalPayments: [{ amount: 80 }, { amount: -30 }] })],
    ["repriced, with only part of the extra paid", (e) => change(e, { amount: 250, additionalPayments: [{ amount: 20 }] })],
    ["not fully collected", (e) => change(e, { onlineAmountPaid: 100 })],
    ["part refunded", (e) => change(e, { amountRefunded: 20 })],
    ["a change waiting for payment", (e) => change(e, { pendingAmendment: { id: "test" } })],
    ["cancelled", (e) => change(e, { status: "cancelled", operationalStatus: "cancelled" })],
    ["not accepted by anyone", (e) => accepted(e, { assignmentStatus: "unassigned", assignedDriverName: undefined })],
    ["offered to the owner, not accepted", (e) => accepted(e, { ...OWNER, assignmentStatus: "pending" })],
    ["accepted by another driver", (e) => accepted(e, OTHER)],
    ["accepted with the owner's email but another driver's mobile", (e) => accepted(e, { ...OWNER, assignedDriverMobile: other.mobile })],
    ["accepted with the owner's details but another car", (e) => accepted(e, { ...OWNER, assignedDriverReg: "TE57 OTH" })],
    ["accepted under the owner label alone", (e) => accepted(e, { ...NO_DETAILS, assignedDriverName: PRIMARY_DRIVER_LABEL })],
    ["accepted under the owner's full name alone", (e) => accepted(e, { ...NO_DETAILS, assignedDriverName: me.name })],
    ["accepted under a name that can't be proved", (e) => accepted(e, { ...NO_DETAILS, assignedDriverName: me.name.split(" ")[0] })],
    ["its flight is delayed", (e) => accepted(e, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), delayMinutes: 45 } })],
    ["its flight check failed", (e) => accepted(e, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), lastError: "unavailable" } })],
    ["its flight delay can't be read", (e) => accepted(e, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), delayMinutes: "late" } })],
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
  await check("the full price counts when later top-ups are listed beside the first payment", async () => {
    const env = await ready();
    await change(env, { amount: 250, additionalPayments: [{ amount: 50 }] });
    assert.ok((await ask(env)).offer);
  });
  await check("only the booking's own journey counts: its other journey in the ledger proves nothing", async () => {
    const env = await ready();
    await change(env, { returnJourney: true, pickupLabel: CITY_HALL, dropoffLabel: DUB, isFromAirport: false, tripDate: DAY, tripTime: "06:00", returnDate: DAY, returnTime: "16:00", returnRouteDurationMinutes: 110 });
    await accepted(env, { ...OWNER, journeyLeg: "return" }); // the 4:00pm job sheet is now the return's
    const listed = await reservationLedger(env.BOOKING_RESERVATIONS).list(COLLECTION_MS - 48 * HOUR, COLLECTION_MS + 48 * HOUR);
    const prove = (reservations: typeof listed.reservations, invalidSources = listed.invalidSources) => proveShortNoticeAnchors(env.TRACKING_STORE, { reservations, invalidSources }, [`${REF}:return`], "test", Date.now());
    const stored = listed.reservations.find((x) => x.paymentReference === REF && x.startMs <= COLLECTION_MS && x.endMs > COLLECTION_MS)!;
    assert.ok(stored);
    assert.deepEqual(await prove([stored]), { ok: false, reason: "not_in_ledger" }, "the outbound's entry, over the return's pickup");
    const mine = { ...stored, idempotencyKey: `paid:${REF}:return:${stored.startMs}` };
    const good = await prove([mine]);
    assert.ok(good.ok, JSON.stringify(good));
    const outbound = { ...stored, startMs: COLLECTION_MS - 11 * HOUR, endMs: COLLECTION_MS - 7 * HOUR };
    for (const [what, rows] of [["only the other journey", [outbound]], ["the other journey stretched over this pickup", [{ ...outbound, endMs: mine.endMs }]], ["both, with the other stretched over it", [mine, { ...outbound, endMs: mine.endMs }]],
      ["two entries for this journey", [mine, { ...mine, id: "second" }]], ["a key that names no journey", [{ ...mine, idempotencyKey: `amend:${REF}:x` }]], ["a start that isn't this booking's", [{ ...mine, startMs: mine.startMs - HOUR }]], ["another car", [{ ...mine, vehicle: "minibus" }]], ["an end a minute short", [{ ...mine, endMs: mine.endMs - 60_000 }]], ["an end just after the pickup", [{ ...mine, endMs: COLLECTION_MS + 60_000 }]], ["no record of the airport handover", [{ ...mine, handover: undefined }]], ["another handover", [{ ...mine, handover: { ...mine.handover!, endsByMs: mine.handover!.endsByMs - HOUR } }]], ["released", [{ ...mine, live: false, stage: "released" as const }]], ["not yet paid", [{ ...mine, stage: "held" as const }]], ["on another driver", [{ ...mine, driver: "other" }]],
      ["double-booked", [{ ...mine, conflict: { withIds: ["x"], reason: "test" } }]]] as const) {
      assert.deepEqual(await prove([...rows] as never), { ok: false, reason: "not_in_ledger" }, what);
    }
    assert.ok((await prove([{ ...mine, endMs: mine.endMs + HOUR }])).ok, "held for longer than needed is safe");
    await change(env, { returnRouteDurationMinutes: 170 });
    assert.deepEqual(await prove([mine]), { ok: false, reason: "not_in_ledger" }, "the booking's drive is longer now than the entry allows");
    await change(env, { returnRouteDurationMinutes: 110 });
    assert.ok((await prove([mine, outbound])).ok, "both journeys present, each at its own time");
    assert.deepEqual(await prove([mine], [{ sourceRef: `${REF}:return`, reason: "cancelled", atMs: 1 }]), { ok: false, reason: "not_in_ledger" });
  });
  // The customer is on the card page when the collection changes, through the owner's and the driver's own routes. The unpaid
  // fare is withdrawn; a payment that still gets through is booked once and flagged for the owner, never lost.
  const owner = (env: Env, path: string, body: unknown, key = OWNER_KEY, header = "X-Owner-Key") => call(env, path, body, { [header]: key });
  const whileOpen: [string, (env: Env) => Promise<{ status: number; body: any }>][] = [
    ["cancelled by the owner", (e) => owner(e, "/bookings/refund", { paymentReference: REF, actionKind: "cancel_no_refund", confirmOwnerKey: OWNER_KEY, reason: "Test", ownerNotes: "Made-up cancellation", notes: "Made-up cancellation", idempotencyKey: `test-cancel-${Math.random().toString(36).slice(2)}` })],
    ["moved by the owner", (e) => owner(e, "/paid-bookings/edit", { paymentReference: REF, tripTime: "17:00" })],
    ["accepted by another driver in the Driver app", async (e) => {
      await accepted(e, { ...OTHER, assignmentStatus: "pending", assignedDriverName: other.name.split(" ")[0] });
      const job = (await listTrackingJobsForDateRange(e.TRACKING_STORE, DAY, DAY)).find((j) => j.paymentReference === REF)!;
      Object.assign(e, { DRIVER_ACCESS_KEY: "test-driver-key", DRIVER_NAME: other.name.split(" ")[0] });
      return owner(e, "/driver/assignment", { token: job.token, action: "accept" }, "test-driver-key", "X-Driver-Key");
    }],
  ];
  const smart = async (env: Env) => (await reservationLedger(env.BOOKING_RESERVATIONS).list(COLLECTION_MS - 48 * HOUR, COLLECTION_MS + 48 * HOUR)).reservations.filter((x) => x.kind === "smart_journey");
  const finish = async (env: Env, id: string) => {
    paidIds.add(id);
    const pending = await getPendingCheckout(env.TRACKING_STORE, id);
    const done = await finalizePaidCheckout({ env: env as never, checkoutId: id, booking: pending!.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) as never });
    assert.equal(done.ok, true, JSON.stringify(done));
    return (await getPaidBookingRecord(env.TRACKING_STORE, (done as { paymentReference: string }).paymentReference))!;
  };
  for (const [what, make] of whileOpen) {
    await check(`the collection is ${what} while the card page is open: the unpaid fare is withdrawn, and a payment that got through is booked once and flagged`, async () => {
      const env = await ready();
      const a = await ask(env);
      const page = await pay(env, a);
      assert.equal(page.pages, 1, JSON.stringify(page.body));
      const id = checkouts.at(-1)!.id;
      assert.deepEqual((await smart(env)).map((x) => x.stage), ["held"]);
      const changed = await make(env);
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      for (let i = 0; i < 50 && (await smart(env))[0]!.stage === "held"; i++) await new Promise((done) => setTimeout(done, 20));
      assert.deepEqual((await smart(env)).map((x) => x.stage), ["invalidated"], "withdrawn");
      // Moved, the collection is still certain, so a fresh fare for the new time is right. Otherwise there is none.
      const again = (await ask(env)).offer;
      if (what.startsWith("moved")) assert.notEqual(again?.token, a.offer!.token);
      else assert.equal(again, null, "and not offered again");
      const booked = await finish(env, id);
      assert.equal(Math.round(booked.amount * 100), Math.round(a.offer!.priceGbp * 100), "at the price the customer paid");
      await finish(env, id); // the card company says so twice
      const after = (await smart(env)).filter((x) => x.paymentReference === booked.paymentReference);
      assert.deepEqual(after.map((x) => x.stage), ["confirmed"], "one entry");
      assert.ok(after[0]!.conflict?.reason, "flagged for the owner");
    });
  }
  await check("paid with nothing changed: one booking at the Smart Journey fare, its time held, nothing flagged", async () => {
    const env = await ready();
    const a = await ask(env);
    assert.equal((await pay(env, a)).pages, 1);
    const booked = await finish(env, checkouts.at(-1)!.id);
    assert.equal(Math.round(booked.amount * 100), Math.round(a.offer!.priceGbp * 100));
    assert.deepEqual([booked.tripDate, booked.tripTime, booked.status], [DAY, "13:00", "confirmed"]);
    assert.equal((booked as { smartJourney?: { normalFareGbp: number } }).smartJourney?.normalFareGbp, a.normal, "the normal fare is kept beside it");
    const mine = (await smart(env)).filter((x) => x.paymentReference === booked.paymentReference);
    assert.deepEqual(mine.map((x) => [x.stage, x.conflict, x.driver]), [["confirmed", null, "owner"]]);
    assert.equal((await ask(env)).offer, null, "the drive is used");
  });
  await check("the collection's flight is delayed while the card page is open: nothing withdraws the fare, and the payment stands", async () => {
    const env = await ready();
    assert.equal((await pay(env, await ask(env))).pages, 1);
    await accepted(env, { ...OWNER, flightWatch: { checkedAt: new Date().toISOString(), delayMinutes: 90 } });
    const held = (await reservationLedger(env.BOOKING_RESERVATIONS).list(COLLECTION_MS - 48 * HOUR, COLLECTION_MS + 48 * HOUR)).reservations.filter((x) => x.kind === "smart_journey");
    assert.deepEqual(held.map((x) => x.stage), ["held"]);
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
