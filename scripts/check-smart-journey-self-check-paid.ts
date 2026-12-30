/**
 * The hourly self-check and a PAID Smart Journey booking, end to end (owner decision, 23 Dec 2026): a real offer, the real
 * checkout decision, ledger hold and confirmation, then the real self-check reading them. It must say all is well while the
 * customer's ride is protected, and still report every genuine fault. Fictional bookings; no network, no email.
 *   npx tsx scripts/check-smart-journey-self-check-paid.ts
 */
import assert from "node:assert/strict";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { straightLineMiles } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, setOffersSwitch } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { confirmPaid, listReservationsForMonitoring, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { selfCheckInputsForTests } from "../workers/addresses/src/smart-journey-self-check-wiring";
import { compareBookingsWithLedger } from "../workers/addresses/src/smart-journey-self-check";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

function fakeNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  return {
    ns: {
      idFromName: (n: string) => n,
      get: () => ({ fetch: (url: string, init: RequestInit) => instance.fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
    storage,
  };
}

function fakeKv() {
  const data = new Map<string, string>();
  return {
    data,
    kv: {
      async get(key: string, type?: string) {
        const v = data.get(key);
        return v == null ? null : type === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list(opts?: { prefix?: string }) {
        return { keys: [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
      },
    } as unknown as KVNamespace,
  };
}

const P = {
  glengormley: { label: "Glengormley, Newtownabbey BT36, UK", lat: 54.67181, lng: -5.95941 },
  moira: { label: "Moira, Craigavon BT67, UK", lat: 54.47519, lng: -6.23192 },
  bfs: { label: "Belfast International Airport, Aldergrove BT29 4AB, UK", lat: 54.6575, lng: -6.2158 },
};
const NOW = new Date();
const DAY = (() => {
  for (let i = 10; i < 60; i++) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + i * 86_400_000));
    const md = d.slice(5);
    if (!(md >= "12-14" || md <= "01-03")) return d;
  }
  throw new Error("no test day");
})();
const roads = async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 2, source: "road" as const };
};
const SALOON = "Standard Saloon (1–4 passengers)";
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

let lastReceipt = "";
async function setup(whenFull: "block" | "request_only" = "block") {
  const { ns } = fakeNamespace();
  const { kv } = fakeKv();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: "bookable-secret", OWNER_ACCESS_KEY: "bookable-owner" };
  const headers = { "Content-Type": "application/json", "X-Owner-Key": "bookable-owner" };
  await handleOwnerSmartJourney(new Request("https://w.invalid/owner/smart-journey/settings", { method: "POST", headers, body: JSON.stringify({ activated: true }) }), env as never, { routes: roads, now: () => NOW } as never);
  await savePaidBookingRecord(kv as never, { paymentReference: "pi_test_moira", checkoutId: "cs_test_moira", amount: 60, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "13:45", pickupLabel: P.moira.label, dropoffLabel: P.bfs.label, pickupLat: P.moira.lat, pickupLng: P.moira.lng, dropoffLat: P.bfs.lat, dropoffLng: P.bfs.lng, vehicle: SALOON, routeDurationMinutes: 23, airportCode: "BFS", isFromAirport: false, customerName: "Fictional Customer", customerEmail: "customer@example.test" } as never);
  const act = await handleReservationsActivation(new Request("https://w.invalid/owner/reservations/activation", { method: "POST", headers, body: JSON.stringify({ dryRun: false }) }), env as never);
  assert.equal(act.status, 200, JSON.stringify(act.body));
  // The owner's own setting for a time that clashes with a booking (live: "block").
  const ops = await getSmartOpsState(kv);
  await saveSmartOpsState(kv, { ...ops, config: { ...ops.config, bookingClash: { maxAtSameTime: 1, whenFull } } });
  await setOffersSwitch(kv, true, NOW);
  await kv.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "service" }));
  const ask = async (from: typeof P.moira, to: typeof P.moira, time: string, deps: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => {
    const road = await roads(from, to);
    const receipt = (lastReceipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label, vehicleType: SALOON, passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: time, returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 75, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, transferAmountGbp: 75, preserveBfsMinimumPence: false, distanceKm: road.miles * 1.609, durationMinutes: road.minutes } as never, "bookable-secret", NOW.getTime()));
    return findSmartJourneyOffer(env as never, receipt, { now: () => NOW, routes: roads, locate: async () => ({ pickup: from, dropoff: to }), ...deps } as never, request as never);
  };
  return { env, kv, ask };
}

/** A customer takes the fare and pays. By default Glengormley to Moira: the empty drive out to the 13:45 job. */
async function paid(from = P.glengormley, to = P.moira, time = "12:00", ownJob = false) {
  const s = await setup();
  const env = { ...s.env, SMART_JOURNEY_EXPECTED_MODE: "enforce", SMART_JOURNEY_EXPECTED_OFFERS: "1" };
  if (ownJob) {
    // The same-airport gap (23 Dec 2026) is 15 minutes, so the customer is met from 18:45: landing 18:20 keeps that a small move.
    // His own job to the airport, 17:45 to 18:30; the landing customer is met when it is over.
    const headers = { "Content-Type": "application/json", "X-Owner-Key": "bookable-owner" };
    const r = await handleOwnerSmartJourney(new Request("https://w.invalid/owner/smart-journey/journeys", { method: "POST", headers, body: JSON.stringify({ kind: "external_booking", externalSource: "ots", label: "Fictional job", date: DAY, time: "17:45", endTime: "18:30", from: P.moira, to: P.bfs }) }), env as never, { routes: roads, now: () => NOW } as never);
    assert.equal(r!.status, 201, JSON.stringify(r!.body));
  }
  const collection = from === P.bfs;
  const r = await s.ask(from, to, time);
  assert.ok(r.offer, String(r.reason));
  const v = await verifyQuoteReceipt(lastReceipt, "bookable-secret", NOW.getTime());
  assert.ok(v.ok);
  const d = await decideSmartJourneyCheckout(env as never, { token: r.offer.token, receipt: v.claims, nowMs: NOW.getTime() });
  assert.ok(d.ok);
  const road = await roads(from, to);
  const booking = { tripDate: d.tripDate, tripTime: d.tripTime, pickupLabel: from.label, dropoffLabel: to.label, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng, vehicle: SALOON, routeDurationMinutes: road.minutes, airportCode: collection ? "BFS" : null, isFromAirport: collection };
  const hold = await reserveForCheckout(env as never, { booking: booking as never, reference: "MATNI-SJ-PAID-1", channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, () => undefined);
  assert.equal(hold.ok, true, JSON.stringify(hold));
  const record = { ...booking, smartJourney: d.fields, paymentReference: "pi_test_sjpaid01", checkoutId: "cs_test_sjpaid01", amount: d.amountGbp, currency: "GBP", status: "confirmed", customerName: "Fictional Customer", customerEmail: "customer@example.test" };
  await savePaidBookingRecord(s.kv as never, record as never);
  const c = await confirmPaid(env as never, { booking: record as never, checkoutReference: "MATNI-SJ-PAID-1", paymentReference: record.paymentReference }, () => undefined);
  assert.equal(c.confirmed, 1, JSON.stringify(c));
  const ledger = reservationLedger(env.BOOKING_RESERVATIONS);
  const mine = async () => ((await listReservationsForMonitoring(env as never, Date.now(), Date.now() + 90 * 86_400_000)).reservations as Array<{ id: string; kind: string; stage: string; paymentReference: string | null; startMs: number; endMs: number }>).filter((x) => x.paymentReference === record.paymentReference && x.stage === "confirmed");
  const inputs = async () => ({ ...(await selfCheckInputsForTests(env as never, NOW.getTime())), nowMs: NOW.getTime() });
  const check = async () => compareBookingsWithLedger(await inputs());
  return { ...s, env, record, ledger, mine, inputs, check };
}
const types = (r: { issues: Array<{ type: string }> }) => r.issues.map((i) => i.type).sort();

async function main() {
  {
    const w = await paid();
    const entries = await w.mine();
    assert.deepEqual(entries.map((e) => e.kind), ["smart_journey"], "one entry, of the Smart Journey kind");
    const r = await w.check();
    assert.deepEqual(r.issues, []);
    assert.equal(r.ok, true);
    assert.equal(r.counts.activeBookings, 2);
    assert.equal(r.counts.legsChecked, 2);
    ok("a paid Smart Journey booking and the job it was matched to: all normal, no alert");
  }
  {
    const w = await paid();
    await w.ledger.release({ id: (await w.mine())[0]!.id }, "test: protection lost");
    assert.deepEqual(types(await w.check()), ["missing"]);
    ok("its reservation really lost → missing reservation is still reported");
  }
  {
    const w = await paid();
    await savePaidBookingRecord(w.kv as never, { ...w.record, status: "refunded", cancelled: true, operationalStatus: "cancelled" } as never);
    assert.deepEqual(types(await w.check()), ["cancelled"]);
    ok("cancelled but its time still held → reported (was silent for Smart Journey bookings)");
  }
  {
    const w = await paid();
    const i = await w.inputs();
    const e = i.ledger.find((x) => x.kind === "smart_journey" && x.stage === "confirmed")!;
    const clash = { ...e, id: "other", kind: "booking" as const, paymentReference: "pi_test_other", conflict: { reason: "overlaps", withIds: [e.id] } };
    const r = compareBookingsWithLedger({ ...i, ledger: [...i.ledger, clash as never] });
    assert.ok(types(r).includes("real_clash") && types(r).includes("unknown"), types(r).join());
    ok("a double booking against it → real clash still reported");
  }
  {
    const w = await paid();
    const i = await w.inputs();
    assert.deepEqual(types(compareBookingsWithLedger({ ...i, mode: "shadow" })), ["settings"]);
    assert.deepEqual(types(compareBookingsWithLedger({ ...i, offers: { ...i.offers, allowed: false } })), ["settings"]);
    ok("protection off, or fares not allowed on the server → still reported");
  }
  {
    const w = await paid(P.bfs, P.glengormley, "18:20", true);
    const sj = w.record.smartJourney as { collectionTime?: string };
    assert.equal(w.record.tripTime, "18:20", "the landing time stays the booked time");
    assert.ok(sj.collectionTime && sj.collectionTime >= "18:45", `met at least 15 minutes after his job ends at that airport: ${sj.collectionTime}`);
    assert.deepEqual((await w.check()).issues, [], "no false alert, for the customer or his own job");
    const i = await w.inputs();
    assert.ok(i.ledger.some((e) => String(e.idempotencyKey).startsWith("manual:") && e.stage === "confirmed"), "his own job is in the ledger");
    const cut = (minutes: number) => compareBookingsWithLedger({ ...i, ledger: i.ledger.map((e) => (e.kind === "smart_journey" && e.stage === "confirmed" ? { ...e, endMs: e.endMs - minutes * 60_000 } : e)) });
    const ride = (await roads(P.bfs, P.glengormley)).minutes + 60;
    const e = i.ledger.find((x) => x.kind === "smart_journey" && x.stage === "confirmed")!;
    const meet = parseLondonLocalDateTime(DAY, sj.collectionTime)!.getTime();
    const spare = Math.round((e.endMs - meet) / 60_000) - ride;
    assert.ok(spare >= 0 && spare < 90, `spare ${spare}`);
    assert.equal(cut(spare).ok, true, "exactly the ride");
    assert.deepEqual(types(cut(spare + 1)), ["stale_time"], "a minute less than the ride");
    ok(`an airport collection met at ${sj.collectionTime} after landing 18:20, following his own job: all normal; a reservation a minute too short is reported`);
  }
  console.log(`\n${passed} checks passed`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
