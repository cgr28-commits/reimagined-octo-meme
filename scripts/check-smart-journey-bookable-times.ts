/**
 * Smart Journey fares only at times a customer can really book, test offers reported apart, and the "nearby times" box readable
 * (owner request, 22 Dec 2026). Found on the live site: for a booking at 13:45 from Moira, a £60 fare was shown at 12:25 while
 * the page said that time was not available. Fictional bookings; the real availability check; no network.
 *   npx tsx scripts/check-smart-journey-bookable-times.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { straightLineMiles } from "../shared/smart-journey-core";
import { signQuoteReceipt } from "../workers/addresses/src/quote-receipt";
import { findSmartJourneyOffer, markSmartJourneyOfferShown, setOffersSwitch } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { isTestOffer, PILOT_KEY, pilotReport, recordPilotOffer, recordPilotOfferShown } from "../workers/addresses/src/smart-journey-pilot";
import { findTrackingJobsByPaymentReference, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { enforceCustomerSmartAvailabilityGate } from "../workers/addresses/src/smart-ops-handlers";
import { getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { addUnavailablePeriod } from "../workers/addresses/src/booking-settings-store";
import { shouldForceShortNotice } from "../workers/addresses/src/short-notice-handlers";
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { CustomerSmartAvailabilityBlocked } from "../src/components/CustomerSmartAvailabilityBlocked";

(globalThis as unknown as { React: typeof React }).React = React;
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
    const receipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label, vehicleType: SALOON, passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: time, returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 75, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0, transferAmountGbp: 75, preserveBfsMinimumPence: false, distanceKm: road.miles * 1.609, durationMinutes: road.minutes } as never, "bookable-secret", NOW.getTime());
    return findSmartJourneyOffer(env as never, receipt, { now: () => NOW, routes: roads, locate: async () => ({ pickup: from, dropoff: to }), ...deps } as never, request as never);
  };
  /** Refused by the page (/quote/availability) and the checkout (/payments), or taken there as a request instead of a payment. */
  const pageRefuses = async (from: typeof P.moira, to: typeof P.moira, time: string) => {
    const road = await roads(from, to);
    const booking = { pickupLabel: from.label, dropoffLabel: to.label, tripDate: DAY, tripTime: time, returnJourney: false, vehicle: SALOON, airportCode: from === P.bfs || to === P.bfs ? "BFS" : null, isFromAirport: from === P.bfs, routeDurationMinutes: road.minutes, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng };
    return (await enforceCustomerSmartAvailabilityGate({ store: kv, now: NOW, booking })).blocked || (await shouldForceShortNotice(kv, booking as never, NOW)).shortNotice;
  };
  /** The owner's own empty drive, leaving at a fixed time: a passenger asking for a slightly different time is moved to it. */
  const ownDrive = (from: typeof P.moira, to: typeof P.moira, time: string) =>
    handleOwnerSmartJourney(new Request("https://w.invalid/owner/smart-journey/journeys", { method: "POST", headers, body: JSON.stringify({ kind: "planned_empty", label: "Fictional drive", date: DAY, time, from, to }) }), env as never, { routes: roads, now: () => NOW } as never);
  return { env, kv, ask, pageRefuses, ownDrive };
}

async function main() {
  // 1. Every time across the day, both drives around the booking: a fare is shown only where the page lets the customer book.
  for (const whenFull of ["block", "request_only"] as const) {
    const s = await setup(whenFull);
    let offered = 0;
    let stopped = 0;
    for (const [from, to, start, end] of [[P.glengormley, P.moira, 10 * 60 + 30, 14 * 60], [P.bfs, P.glengormley, 13 * 60 + 30, 17 * 60]] as const) {
      for (let m = start; m <= end; m += 5) {
        const time = hhmm(m);
        const now = await s.ask(from, to, time);
        const before = await s.ask(from, to, time, { timeBookable: async () => true });
        const refused = await s.pageRefuses(from, to, time);
        if (now.offer) {
          offered++;
          assert.equal(refused, false, `${from.label} ${time}: a fare was shown at a time the page refuses`);
          assert.equal(await s.pageRefuses(from, to, now.offer.pickupTime), false, `${time}: the fare's own pickup ${now.offer.pickupTime} can be booked`);
        }
        if (refused && before.offer) {
          stopped++;
          assert.equal(now.reason, "time_unavailable");
        }
        // Nothing else changes: at a time the page accepts, the fare is exactly what it was.
        if (!refused && before.offer && !before.offer.timeChanged) assert.equal(now.offer?.priceGbp, before.offer.priceGbp, `${time}: same fare as before`);
      }
    }
    assert.ok(offered > 10, `fares are still offered (${offered})`);
    assert.ok(stopped > 0, "the fault is reproduced: some times had a fare that could not be booked");
    ok(`1. clash setting "${whenFull}": ${offered} times offered, every one bookable; ${stopped} times that used to show an unbookable fare now show the normal quote only`);
  }

  // 2. A match that moves the pickup is checked at its moved time too.
  {
    const s = await setup();
    assert.equal((await s.ownDrive(P.glengormley, P.moira, "18:00"))!.status, 201);
    let moved = 0;
    for (let m = 17 * 60; m <= 19 * 60; m += 5) {
      const free = await s.ask(P.glengormley, P.moira, hhmm(m), { timeBookable: async () => true });
      if (!free.offer?.timeChanged) continue;
      moved++;
      const seen: string[] = [];
      const r = await s.ask(P.glengormley, P.moira, hhmm(m), { timeBookable: async (b: { tripTime?: string | null }) => { seen.push(String(b.tripTime)); return b.tripTime === hhmm(m); } });
      assert.ok(seen.includes(free.offer.pickupTime), "the moved time itself was checked");
      assert.equal(r.offer, null, "no fare at a moved time that can't be booked");
      assert.equal(r.reason, "time_unavailable");
      const askedRefused = await s.ask(P.glengormley, P.moira, hhmm(m), { timeBookable: async (b: { tripTime?: string | null }) => b.tripTime !== hhmm(m) });
      assert.equal(askedRefused.offer, null, "and none when the time asked for can't be booked");
    }
    assert.ok(moved > 0, "some fares moved the pickup");
    ok(`2. ${moved} fares that move the pickup: each is checked at its moved time, and never offered if that can't be booked`);
  }

  // 2a. A busy day costs few extra reads: the settings and bookings are read once however many times are checked.
  {
    const s = await setup();
    for (let i = 0; i < 12; i++)
      await savePaidBookingRecord(s.kv as never, { paymentReference: `pi_test_busy_${i}`, checkoutId: `cs_test_busy_${i}`, amount: 60, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: hhmm(i * 20), pickupLabel: P.moira.label, dropoffLabel: P.bfs.label, vehicle: SALOON, routeDurationMinutes: 10, customerName: "Fictional Customer", customerEmail: "customer@example.test" } as never);
    assert.equal((await s.ownDrive(P.glengormley, P.moira, "18:00"))!.status, 201);
    const kv = s.kv as unknown as { get: (...a: unknown[]) => Promise<unknown>; list: (...a: unknown[]) => Promise<unknown> };
    const [get, list] = [kv.get.bind(kv), kv.list.bind(kv)];
    let reads = 0;
    kv.get = (...a) => { reads++; return get(...a); };
    kv.list = (...a) => { reads++; return list(...a); };
    const count = async (deps: Record<string, unknown>) => { reads = 0; await s.ask(P.glengormley, P.moira, "17:45", deps); return reads; };
    const without = await count({ timeBookable: async () => true });
    const withCheck = await count({});
    assert.ok(withCheck - without <= 40, `extra reads: ${withCheck - without}`);
    ok(`2a. busy day (13 bookings): the check adds ${withCheck - without} reads to ${without}`);
  }

  // 2a-ii. The check never writes: a booking with two driver jobs and no index yet is left for an ordinary lookup to index in full
  // (independent review of #1302: an index repaired from remembered values lost the first job).
  {
    const s = await setup("request_only");
    for (const [token, leg] of [["fictional-out", "outbound"], ["fictional-back", "return"]])
      await saveTrackingJob(s.kv, { token, paymentReference: "pi_test_moira", tripDate: DAY, tripTime: "13:45", journeyLeg: leg, status: "pending", pickupAt: `${DAY}T13:45:00.000Z`, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } as never);
    await s.kv.put(`track:day:${DAY}`, JSON.stringify(["fictional-out", "fictional-back"]));
    await s.kv.delete("track:ref:pi_test_moira");
    const kv = s.kv as unknown as { put: (...a: unknown[]) => Promise<unknown> };
    const put = kv.put.bind(kv);
    const written: string[] = [];
    kv.put = (...a) => { written.push(String(a[0])); return put(...a); };
    await s.ask(P.glengormley, P.moira, "12:00");
    kv.put = put;
    assert.deepEqual(written.filter((k) => !k.startsWith("smart-journey:")), [], "an offer lookup writes only its own Smart Journey records");
    const jobs = await findTrackingJobsByPaymentReference(s.kv, "pi_test_moira", [DAY]);
    assert.deepEqual(jobs.map((j) => j.token).sort(), ["fictional-back", "fictional-out"]);
    assert.deepEqual((JSON.parse(String(await s.kv.get("track:ref:pi_test_moira"))) as string[]).sort(), ["fictional-back", "fictional-out"], "both jobs indexed afterwards");
    ok("2a-ii. the check writes nothing; both driver jobs of a booking are indexed in full by the next ordinary lookup");
  }

  // 2b. A time the owner has closed himself, or takes only as a request: the normal quote only.
  for (const mode of ["no_availability", "request_only"] as const) {
    const s = await setup();
    assert.ok((await s.ask(P.glengormley, P.moira, "11:30")).offer, "a fare before the time is closed");
    await addUnavailablePeriod(s.kv, { startLocal: `${DAY}T11:00`, endLocal: `${DAY}T12:00`, mode } as never);
    assert.equal((await s.ask(P.glengormley, P.moira, "11:30")).offer, null, `${mode}: no fare`);
    assert.ok((await s.ask(P.glengormley, P.moira, "12:15")).offer, "still offered outside it");
    ok(`2b. owner's own "${mode}" time: normal quote only, fares unchanged either side`);
  }

  // 3. Test offers: kept, shown apart, never in the customer figures. A booked one is a customer's.
  {
    const s = await setup();
    const t = await s.ask(P.glengormley, P.moira, "12:00", {}, { ownerTest: true });
    const c = await s.ask(P.glengormley, P.moira, "12:00");
    assert.ok(t.offer && c.offer);
    for (const o of [t, c]) assert.equal((await markSmartJourneyOfferShown(s.env as never, o.offer!.token, { now: () => NOW })).counted, true);
    const event = (offerId: string, at: string) => ({ offerId, at, pickupDate: DAY, direction: "local" as const, fromArea: "a", toArea: "b", movementKind: "empty_outbound", priceGbp: 60, normalFareGbp: 75, savingGbp: 15, extraMiles: 1, emptyMilesCovered: 20, contributionGbp: 50 });
    await recordPilotOffer(s.kv, event("live-check", "2026-12-22T07:34:10.000Z"));
    await recordPilotOfferShown(s.kv, DAY, "live-check");
    await recordPilotOffer(s.kv, event("just-before", "2026-12-22T07:31:59.000Z"));
    await recordPilotOffer(s.kv, event("just-after", "2026-12-22T07:36:15.000Z"));
    const r = await pilotReport(s.kv, DAY, DAY);
    assert.equal(r.offersGenerated, 3, "the customer's offer and the two outside the live-check minutes");
    assert.equal(r.offersDisplayed, 1);
    assert.deepEqual(r.testOffers, { generated: 2, displayed: 2 });
    assert.equal(r.byDirection.local.offers, 3);
    await savePaidBookingRecord(s.kv as never, { paymentReference: "pi_test_booked", checkoutId: "cs_test_booked", amount: 60, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "12:00", pickupLabel: P.glengormley.label, dropoffLabel: P.moira.label, customerName: "Fictional Customer", customerEmail: "customer@example.test", smartJourney: { offerId: "live-check" } } as never);
    const booked = await pilotReport(s.kv, DAY, DAY);
    assert.equal(booked.acceptedBookings, 1, "a real booking always counts");
    assert.equal(booked.additionalRevenueGbp, 60);
    assert.deepEqual(booked.testOffers, { generated: 1, displayed: 1 });
    assert.equal(isTestOffer({ at: "2026-12-22T09:00:00.000Z" }), false);
    ok("3. test offers are kept but reported apart; customers' offers and every booking still count");
  }

  // 4. The box: dark text on a light card, whatever page it is on.
  {
    const html = renderToStaticMarkup(createElement(CustomerSmartAvailabilityBlocked, { requestedTripTime: "12:25", alternativeTimes: [{ tripDate: DAY, tripTime: "12:10" }, { tripDate: DAY, tripTime: "11:55" }] as never, onSelectAlternative: () => undefined, onChooseAnotherTime: () => undefined }));
    assert.match(html, /12:10/);
    assert.doesNotMatch(html, /text-white|text-red-100/, "no white text");
    const lum = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    for (const [ink, paper] of [["#071C38", "#FFFFFF"], ["#33445A", "#FFFFFF"], ["#8A1C1C", "#FDECEC"], ["#071C38", "#EAF8ED"]]) {
      assert.ok(html.toUpperCase().includes(ink), ink);
      assert.ok(ratio(ink, paper) >= 7, `${ink} on ${paper}: ${ratio(ink, paper).toFixed(1)}`);
    }
    ok("4. nearby-times box: dark text on a light card, contrast at least 7 to 1 throughout");
  }

  // 5. If the page's own check refuses the time, the fare is hidden there too.
  assert.match(readFileSync("src/app/globals.css", "utf8"), /:has\(#customer-smart-availability-blocked\) \[data-smart-journey-offer\] \{ display: none !important; \}/);
  assert.match(readFileSync("src/components/QuoteCard.tsx", "utf8"), /id="customer-smart-availability-blocked"/);
  assert.match(readFileSync("src/components/SmartJourneyOfferCard.tsx", "utf8"), /data-smart-journey-offer/);
  // The fare on the quote screen too (owner decision, 22 Dec 2026).
  assert.match(readFileSync("src/app/globals.css", "utf8"), /:has\(#customer-smart-availability-blocked\) \[data-smart-journey-quote-offer\] \{ display: none !important; \}/);
  assert.match(readFileSync("src/components/SmartJourneyQuoteOffer.tsx", "utf8"), /data-smart-journey-quote-offer/);
  ok("5. the page hides the fare while the chosen time can't be booked");
  console.log(`${passed} passed`);
}
main().catch((e) => { console.error(e); process.exit(1); });
