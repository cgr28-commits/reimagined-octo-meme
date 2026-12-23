/**
 * Smart Journey onward fares (owner request, 22 Dec 2026): a discounted journey starting near where a confirmed job ends.
 * Off by default; pays for itself with no return passenger; never costs a confirmed booking; after a job in the Republic,
 * only journeys back to Northern Ireland. Fictional bookings, the real engine, ledger and availability check; no network.
 *   npx tsx scripts/check-smart-journey-onward.ts
 */
import assert from "node:assert/strict";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SmartJourneyOfferCard } from "../src/components/SmartJourneyOfferCard";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { straightLineMiles } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, setOffersSwitch, verifyOffer } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { enforceCustomerSmartAvailabilityGate } from "../workers/addresses/src/smart-ops-handlers";
import { getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { addUnavailablePeriod } from "../workers/addresses/src/booking-settings-store";
import { handleReservationsActivation } from "../workers/addresses/src/reservations-activation-handlers";
import { reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { DEFAULT_SJ_ONWARD_SETTINGS, DEFAULT_SJ_PRICING_SETTINGS, normalizeSjOnwardSettings, priceOnwardLeg } from "../shared/smart-journey-pricing";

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

type Pt = { label: string; lat: number; lng: number };
const P = {
  moira: { label: "Moira, Craigavon BT67, UK", lat: 54.47519, lng: -6.23192 },
  bfs: { label: "Belfast International Airport, Aldergrove BT29 4AB, UK", lat: 54.6575, lng: -6.2158 },
  city: { label: "Belfast City Hall, Belfast BT1 5GS, UK", lat: 54.59644, lng: -5.92951 },
  bangor: { label: "Bangor BT20, UK", lat: 54.6536, lng: -5.6689 },
  derry: { label: "Derry BT48, UK", lat: 54.9966, lng: -7.3086 },
  dublin: { label: "28 Dame Street, Dublin 2, Co. Dublin, Ireland", lat: 53.3441, lng: -6.264 },
  dub: { label: "Dublin Airport, Co. Dublin, Ireland", lat: 53.4264, lng: -6.2499 },
} satisfies Record<string, Pt>;
const NOW = new Date();
const DAY = (() => {
  for (let i = 10; i < 60; i++) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + i * 86_400_000));
    const md = d.slice(5);
    if (!(md >= "12-14" || md <= "01-03")) return d;
  }
  throw new Error("no test day");
})();
const at = (hm: string) => Date.parse(`${DAY}T${hm}:00Z`) - (new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", timeZoneName: "short" }).format(new Date(`${DAY}T12:00:00Z`)).includes("BST") ? 3_600_000 : 0);
const roads = async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 2, source: "road" as const };
};
const SALOON = "Standard Saloon (1–4 passengers)";
const SECRET = "onward-secret";
let refs = 0;

async function setup() {
  const { ns } = fakeNamespace();
  const { kv, data } = fakeKv();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: "onward-owner" };
  const headers = { "Content-Type": "application/json", "X-Owner-Key": "onward-owner" };
  const owner = async (method: string, path: string, body?: unknown) =>
    (await handleOwnerSmartJourney(new Request(`https://w.invalid/owner/smart-journey/${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never, { routes: roads, now: () => NOW } as never)) as { status: number; body: any };
  await owner("POST", "settings", { activated: true });
  const ops = await getSmartOpsState(kv);
  await saveSmartOpsState(kv, { ...ops, config: { ...ops.config, bookingClash: { maxAtSameTime: 1, whenFull: "block" } } });
  await setOffersSwitch(kv, true, NOW);
  await kv.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "service" }));
  const activate = async () => {
    const act = await handleReservationsActivation(new Request("https://w.invalid/owner/reservations/activation", { method: "POST", headers, body: JSON.stringify({ dryRun: false }) }), env as never);
    assert.equal(act.status, 200, JSON.stringify(act.body));
  };
  const book = async (from: Pt, to: Pt, time: string, airport: { code: string; from: boolean } | null = null) => {
    const ref = `pi_test_onward_${++refs}`;
    await savePaidBookingRecord(kv as never, { paymentReference: ref, checkoutId: `cs_test_${ref}`, amount: 60, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: time, pickupLabel: from.label, dropoffLabel: to.label, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng, vehicle: SALOON, routeDurationMinutes: (await roads(from, to)).minutes, airportCode: airport?.code ?? null, isFromAirport: airport?.from ?? false, customerName: "Fictional Customer", customerEmail: "customer@example.test" } as never);
    await activate();
    return ref;
  };
  const receiptFor = async (from: Pt, to: Pt, time: string, fare: number, charges = 0) => {
    const road = await roads(from, to);
    return signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label, vehicleType: SALOON, passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: time, returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: fare - charges, airportFixedCostsGbp: charges, nightWeekendSurchargeGbp: 0, transferAmountGbp: fare, preserveBfsMinimumPence: false, distanceKm: road.miles * 1.609, durationMinutes: road.minutes } as never, SECRET, NOW.getTime());
  };
  const ask = async (from: Pt, to: Pt, time: string, fare: number, charges = 0, request: Record<string, unknown> = {}) =>
    findSmartJourneyOffer(env as never, await receiptFor(from, to, time, fare, charges), { now: () => NOW, routes: roads, locate: async () => ({ pickup: from, dropoff: to }) } as never, request as never);
  const onward = async (settings: Record<string, unknown> = { enabled: true }) => {
    const r = await owner("POST", "pricing", { onward: settings });
    assert.equal(r.status, 200);
    return r.body;
  };
  const claims = async (token: string) => {
    const v = await verifyOffer(token, SECRET, NOW.getTime());
    assert.ok(v.ok);
    return v.claims;
  };
  const kindOf = async (r: Awaited<ReturnType<typeof ask>>) => (r.offer ? ((await claims(r.offer.token)).driveKey.startsWith("onward>") ? "onward" : "empty drive") : "none");
  const checkout = async (token: string, from: Pt, to: Pt, time: string, fare: number, charges = 0) => {
    const v = await verifyQuoteReceipt(await receiptFor(from, to, time, fare, charges), SECRET, NOW.getTime());
    assert.ok(v.ok);
    return decideSmartJourneyCheckout(env as never, { token, receipt: v.claims, nowMs: NOW.getTime() });
  };
  const preview = async (from: Pt, to: Pt, time: string, fare: number) => (await owner("POST", "pricing/preview", { enquiry: { from, to, date: DAY, time }, normalFareGbp: fare })).body;
  const free = async (from: Pt, to: Pt, time: string) =>
    !(await enforceCustomerSmartAvailabilityGate({ store: kv, booking: { pickupLabel: from.label, dropoffLabel: to.label, tripDate: DAY, tripTime: time, returnJourney: false, vehicle: SALOON, airportCode: null, isFromAirport: false, routeDurationMinutes: (await roads(from, to)).minutes, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng } as never, origin: "https://www.myairporttaxini.co.uk", previewRequested: false, previewWorkerEnforce: false, now: NOW } as never)).blocked;
  return { env, kv, data, owner, book, activate, ask, onward, claims, kindOf, checkout, preview, free };
}

const BFS_FROM = { code: "BFS", from: true };
const BFS_TO = { code: "BFS", from: false };

async function main() {
  // 1. Off by default: nothing changes for customers; the owner can see what it would do.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    const g = await w.owner("GET", "pricing");
    assert.deepEqual(g.body.onward, DEFAULT_SJ_ONWARD_SETTINGS);
    assert.equal(g.body.onward.enabled, false);
    const r = await w.ask(P.bfs, P.dublin, "15:00", 336);
    assert.equal(r.offer, null);
    assert.equal(r.reason, "no_fit");
    const pv = await w.preview(P.bfs, P.dublin, "15:00", 336);
    assert.equal(pv.offer, null, "the live answer stays none");
    assert.equal(pv.onward.enabled, false);
    assert.equal(pv.onward.offer.priceGbp, 302);
    ok("off by default: customers see no onward fare; the owner's preview shows what one would be, marked off");
  }

  // 2. The owner's own example: Moira to Belfast International at 13:45, then Belfast International to Dublin.
  {
    const w = await setup();
    const ref = await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    const r = await w.ask(P.bfs, P.dublin, "15:00", 336);
    assert.ok(r.offer, r.reason);
    assert.equal(r.offer.priceGbp, 302);
    assert.equal(r.offer.savingGbp, 34);
    assert.equal(r.offer.timeChanged, false);
    // The customer is told what is true: the driver will be nearby, not that he is going their way anyway.
    const card = renderToStaticMarkup(createElement(SmartJourneyOfferCard, { offer: r.offer as never, chosen: false, onChoose: () => undefined, onUseNormal: () => undefined }));
    assert.match(card, /Your driver has another job ending near your pickup\./);
    assert.doesNotMatch(card, /heading this way/i);
    const c = await w.claims(r.offer.token);
    assert.ok(c.driveKey.startsWith("onward>") && c.sourceRefs.some((x) => x.includes(ref)), JSON.stringify(c.sourceRefs));
    // The ride and its margins are reserved; the drive home is not.
    const ride = 60 + (await roads(P.bfs, P.dublin)).minutes;
    assert.equal(c.rideEndMs, at("15:00") + ride * 60_000);
    assert.equal(c.commitEndMs, c.rideEndMs + 30 * 60_000);
    // Every cost counted, the empty drive home included.
    const pv = await w.preview(P.bfs, P.dublin, "15:00", 336);
    const home = pv.onward.fit.fullCostMiles - (await roads(P.bfs, P.dublin)).miles;
    assert.ok(home > 90, `drive home counted (${home} miles)`);
    assert.ok(pv.onward.offer.contributionGbp >= 200);
    assert.equal(pv.onward.offer.costs.tollsAndOtherGbp, 10);
    // At 14:00 he may still be on the Moira job.
    assert.equal((await w.ask(P.bfs, P.dublin, "14:00", 336)).reason, "time_unavailable");
    // More than three hours after the job: not onward any more.
    assert.equal((await w.ask(P.bfs, P.dublin, "17:30", 336)).offer, null);
    ok("Belfast International to Dublin after the Moira job: £302 instead of £336 from 3pm, every mile home counted; refused at 2pm");
  }

  // 3. Back towards Northern Ireland, and the opportunities move on as bookings are confirmed.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward({ enabled: true, roiReturnDiscountPercent: 15 });
    assert.equal(await w.kindOf(await w.ask(P.dublin, P.derry, "19:30", 380)), "none", "no job in Dublin yet");
    await w.book(P.bfs, P.dublin, "15:00", BFS_FROM);
    // The first job's onward opportunity is used up; the new job creates its own.
    const derry = await w.ask(P.dublin, P.derry, "19:30", 380);
    assert.equal(await w.kindOf(derry), "onward");
    assert.equal(derry.offer!.priceGbp, 323, "15% off: the Republic return percentage");
    const city = await w.ask(P.dublin, P.city, "19:30", 321);
    assert.equal(await w.kindOf(city), "empty drive", "the bigger existing discount still wins where the drive home covers it");
    assert.equal(city.offer!.priceGbp, 256);
    assert.equal(city.offer!.onward, undefined);
    const pv = await w.preview(P.dublin, P.dub, "19:30", 60);
    assert.equal(pv.offer, null);
    assert.match(String(pv.reason), /Republic/);
    ok("after a Dublin job: journeys back to Northern Ireland get their own discount, Derry included; the existing 20% fare is kept; nothing wholly within the Republic");
  }

  // 4. Confirmed bookings always come first.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.book(P.city, P.bangor, "18:30");
    await w.onward();
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "none", "could not be back for 18:30");
    const near = await w.ask(P.bfs, P.bangor, "15:00", 90);
    assert.equal(await w.kindOf(near), "onward");
    const c = await w.claims(near.offer!.token);
    assert.ok(c.commitEndMs! <= at("18:00"), "never into the next booking's reserved time");
    ok("the next confirmed booking is always reachable with its buffer, or there is no onward fare");
  }

  // 5. His own plans and closed times win.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    const diary = (await w.owner("GET", `diary?from=${DAY}&to=${DAY}`)).body;
    const gap = (diary.diary ?? diary).movements?.find((m: any) => m.kind === "empty_return")?.gapKey ?? (diary.segments ?? diary.diary.segments).find((x: any) => x.type === "empty" && x.movement.kind === "empty_return").movement.gapKey;
    for (const choice of ["return_home", "stay"]) {
      await w.kv.put("smart-journey:choices:v1", JSON.stringify({ version: 1, items: { [gap]: { choice, setAt: NOW.toISOString() } } }));
      assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "none", choice);
    }
    await w.kv.delete("smart-journey:choices:v1");
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "onward");
    await addUnavailablePeriod(w.kv, { startLocal: `${DAY}T18:45`, endLocal: `${DAY}T23:00`, mode: "no_availability" } as never);
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "none", "would still be driving after he closes");
    assert.match((await w.preview(P.bfs, P.dublin, "15:00", 336)).onward.reason, /blocked/);
    ok("available after every job unless he says otherwise: 'go home', 'stay' and closed times stop onward fares");
  }

  // 6. Only after a confirmed passenger job of his own.
  {
    const w = await setup();
    await w.onward();
    const add = await w.owner("POST", "journeys", { journey: { kind: "school_run", label: "Fictional run", date: DAY, time: "13:45", from: P.moira, to: P.bfs } });
    assert.ok(add.status < 300, JSON.stringify(add.body));
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "none");
    assert.match((await w.preview(P.bfs, P.dublin, "15:00", 336)).onward.reason, /not a passenger job/);
    ok("never after a school run or personal time");
  }

  // 7. The checkout: paid only as made, reserved in the ledger, one customer per time, no stacking.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    assert.equal((await w.ask(P.bfs, P.dublin, "15:00", 336, 0, { returnOfferToken: "x" })).reason, "return_offer");
    const r = await w.ask(P.bfs, P.dublin, "15:00", 336);
    const d = await w.checkout(r.offer!.token, P.bfs, P.dublin, "15:00", 336);
    assert.ok(d.ok);
    assert.equal(d.amountGbp, 302);
    const booking = { tripDate: DAY, tripTime: "15:00", pickupLabel: P.bfs.label, dropoffLabel: P.dublin.label, vehicle: SALOON, routeDurationMinutes: 130, airportCode: "BFS", isFromAirport: true };
    const hold = await reserveForCheckout(w.env as never, { booking: booking as never, reference: "MATNI-ONWARD-1", channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, () => undefined);
    assert.equal(hold.ok, true, JSON.stringify(hold));
    const second = await reserveForCheckout(w.env as never, { booking: booking as never, reference: "MATNI-ONWARD-2", channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, () => undefined);
    assert.equal(second.ok, false);
    const ledger = reservationLedger(w.env.BOOKING_RESERVATIONS);
    const day = async () => (await ledger.list(at("00:00"), at("23:59"), "owner")).reservations.filter((x) => x.live && x.stage === "held");
    for (const x of await day()) await ledger.release({ id: x.id }, "test");
    // Someone else's unpaid page later that day: where the car will be is not settled, so no onward fare until it is.
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.bangor, "15:00", 90)), "onward");
    const other = await reserveForCheckout(w.env as never, { booking: { tripDate: DAY, tripTime: "18:30", pickupLabel: P.city.label, dropoffLabel: P.bangor.label, vehicle: SALOON, routeDurationMinutes: 20 } as never, reference: "MATNI-OTHER-1", channel: "website" }, () => undefined);
    assert.equal(other.ok, true);
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.bangor, "15:00", 90)), "none");
    for (const x of await day()) await ledger.release({ id: x.id }, "test");
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.bangor, "15:00", 90)), "onward");
    // Switched off, or any figure changed: the offer already shown can no longer be paid.
    await w.onward({ enabled: false });
    const off = await w.checkout(r.offer!.token, P.bfs, P.dublin, "15:00", 336);
    assert.equal(off.ok, false);
    assert.equal((off as { reason: string }).reason, "sj_pricing_changed");
    assert.equal((await w.ask(P.bfs, P.dublin, "15:00", 336)).offer, null);
    ok("the checkout charges the onward fare once, holds the time, refuses a second customer, and refuses it once switched off or changed");
  }

  // 8. Always pays for itself without a return passenger, whatever the percentages.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    let offers = 0;
    for (const pct of [5, 10, 20, 50]) {
      await w.onward({ enabled: true, discountPercent: pct, roiReturnDiscountPercent: pct });
      for (const [to, fare] of [[P.dublin, 336], [P.dublin, 130], [P.derry, 170], [P.derry, 90], [P.city, 65], [P.bangor, 90], [P.bangor, 50]] as [Pt, number][]) {
        const o = (await w.preview(P.bfs, to, "15:00", fare)).onward.offer;
        if (!o) continue;
        offers++;
        assert.ok(o.contributionGbp >= 40 - 0.01, `${to.label} £${fare} ${pct}%: keeps £${o.contributionGbp}`);
        assert.ok(o.priceGbp < fare && o.savingGbp >= 5 && o.priceGbp >= fare * 0.7 - 1, `${o.priceGbp}`);
        assert.ok(o.priceGbp >= 40);
      }
    }
    assert.ok(offers >= 10, `${offers} offers checked`);
    const m = { rating: "good", matchType: "partial_route", discountEligible: true, provisional: false, routesVerified: true, extraMiles: 200, onward: { crossBorder: true, roiReturn: false, fullCostMiles: 200 } };
    const withCharges = priceOnwardLeg({ settings: DEFAULT_SJ_PRICING_SETTINGS, onward: DEFAULT_SJ_ONWARD_SETTINGS, match: m as never, fare: { normalFareGbp: 300, airportChargesGbp: 20, vehicle: "standard" } });
    assert.ok(withCharges.offer && withCharges.priceGbp === 272, "airport charges are never discounted");
    ok("every onward fare leaves at least £40 after all costs and the empty drive home; airport charges are never discounted");
  }

  // 9. His settings: saved, limited to sensible figures, and the existing Smart Journey figures untouched.
  {
    const w = await setup();
    const before = (await w.owner("GET", "pricing")).body.settings;
    const s = await w.onward({ enabled: true, discountPercent: 12, roiReturnDiscountPercent: 18 });
    assert.equal(s.onward.discountPercent, 12);
    assert.equal(s.onward.roiReturnDiscountPercent, 18);
    assert.deepEqual(s.settings, before);
    const other = await w.owner("POST", "pricing", { settings: { fullRouteDiscountPercent: 21 } });
    assert.equal(other.body.onward.enabled, true, "saving other prices keeps the onward ones");
    assert.equal(other.body.onward.discountPercent, 12);
    assert.equal(normalizeSjOnwardSettings({ enabled: "yes", discountPercent: 90 }).enabled, false);
    assert.equal(normalizeSjOnwardSettings({ discountPercent: 90 }).discountPercent, 50);
    const lower = await w.owner("POST", "pricing", { settings: { maxDiscountPercent: 15 } });
    assert.equal(lower.body.onward.roiReturnDiscountPercent, 15, "never shown above a lowered maximum");
    ok("both percentages and the other onward figures are the owner's to change; the existing figures are untouched");
  }

  // 9b. His own price for the drive leaving a job governs the onward fare from it too (independent review).
  {
    const w = await setup();
    const ref = await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    const price = async () => (await w.ask(P.bfs, P.dublin, "15:00", 336)).offer?.priceGbp ?? null;
    const own = async (o: Record<string, unknown>) => assert.equal((await w.owner("POST", "pricing", { override: { driveKey: `${ref}>end`, ...o } })).status, 200);
    assert.equal(await price(), 302);
    await own({ noOffer: true });
    assert.equal(await price(), null, "no offer means none");
    assert.equal((await w.preview(P.bfs, P.dublin, "15:00", 336)).onward.offer, null);
    await own({ minimumPriceGbp: 320 });
    assert.equal(await price(), 320);
    await own({ fixedFareGbp: 325 });
    assert.equal(await price(), 325, "never under a fixed fare he set");
    await own({ discountPercent: 5 });
    assert.equal(await price(), 319);
    await own({ discountPercent: 25 });
    assert.equal(await price(), 302, "a bigger discount for an empty drive does not deepen the onward one");
    await own({ clear: true });
    assert.equal(await price(), 302);
    assert.equal((await w.onward({ enabled: true, discountPercent: 45 })).onward.discountPercent, 30, "shown capped at his maximum discount");
    ok("his own price for the drive after a job (no offer, minimum, fixed, smaller discount) governs the onward fare too");
  }

  // 9c. A plan set in the week view, where the next job is days later, still counts; so does one set after the offer.
  {
    const w = await setup();
    const ref = await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    const offered = await w.ask(P.bfs, P.dublin, "15:00", 336);
    assert.equal((await w.checkout(offered.offer!.token, P.bfs, P.dublin, "15:00", 336)).ok, true);
    await w.kv.put("smart-journey:choices:v1", JSON.stringify({ version: 1, items: { [`${ref}>pi_test_three_days_later`]: { choice: "return_home", setAt: NOW.toISOString() } } }));
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "none");
    const late = await w.checkout(offered.offer!.token, P.bfs, P.dublin, "15:00", 336);
    assert.equal((late as { reason?: string }).reason, "owner_plan");
    // Changed his mind: his latest choice for that job stands, even if the older one was saved against another next job.
    await w.kv.put("smart-journey:choices:v1", JSON.stringify({ version: 2, items: { [`${ref}>pi_test_three_days_later`]: { choice: "return_home", setAt: NOW.toISOString() }, [`${ref}>end`]: { choice: "direct", setAt: new Date(NOW.getTime() + 60_000).toISOString() } } }));
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "15:00", 336)), "onward");
    ok("a 'go home' plan counts whatever comes next, and ends an onward offer already shown");
  }

  // 9d. A payment going through, or a paid job the diary doesn't show yet: no onward fare around it.
  {
    const w = await setup();
    await w.book(P.moira, P.bfs, "10:45", BFS_TO);
    await w.onward();
    const ledger = reservationLedger(w.env.BOOKING_RESERVATIONS);
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "13:45", 336)), "onward");
    const derry = { tripDate: DAY, tripTime: "18:45", pickupLabel: P.derry.label, dropoffLabel: P.derry.label, vehicle: SALOON, routeDurationMinutes: 20 };
    const hold = await reserveForCheckout(w.env as never, { booking: derry as never, reference: "MATNI-LEDGER-ONLY", channel: "website" }, () => undefined);
    assert.ok(hold.ok);
    const key = (hold as { keys: string[] }).keys[0]!;
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "13:45", 336)), "none", "held");
    await ledger.processing?.({ idempotencyKey: key } as never);
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "13:45", 336)), "none", "payment going through");
    await ledger.confirm({ idempotencyKey: key, paymentReference: "pi_test_not_in_diary", fallback: { idempotencyKey: key, kind: "booking", driver: "owner", vehicle: "owner-car", startMs: at("18:15"), endMs: at("19:35") } } as never);
    const now = (await ledger.list(at("00:00"), at("23:59"), "owner")).reservations.find((x) => x.idempotencyKey === key);
    assert.equal(now?.stage, "confirmed");
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, "13:45", 336)), "none", "paid, not in the diary");
    ok("anything reserved nearby that the diary doesn't show (unpaid, processing or paid) stops onward fares");
  }

  // 9e. A drop-off whose area the address doesn't show is never assumed to be in Northern Ireland; the source job cancelled.
  {
    const w = await setup();
    await w.book(P.bfs, { label: "Dundalk Institute, Dundalk", lat: 53.984, lng: -6.394 }, "12:00", BFS_FROM);
    await w.onward();
    assert.match((await w.preview({ label: "Newry BT35, UK", lat: 54.12, lng: -6.36 }, P.derry, "16:00", 250)).onward.reason, /area where the job before it ends/);
    const v = await setup();
    const ref = await v.book(P.moira, P.bfs, "13:45", BFS_TO);
    await v.onward();
    const r = await v.ask(P.bfs, P.dublin, "15:00", 336);
    const d = await v.checkout(r.offer!.token, P.bfs, P.dublin, "15:00", 336);
    assert.ok(d.ok);
    await reservationLedger(v.env.BOOKING_RESERVATIONS).sourceChanged(ref, "cancelled");
    const gone = await reserveForCheckout(v.env as never, { booking: { tripDate: DAY, tripTime: "15:00", pickupLabel: P.bfs.label, dropoffLabel: P.dublin.label, vehicle: SALOON, routeDurationMinutes: 130, airportCode: "BFS", isFromAirport: true } as never, reference: "MATNI-ONWARD-9", channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, () => undefined);
    assert.equal(gone.ok, false);
    ok("unknown areas are never guessed; if the job before it is cancelled, the onward fare can no longer be paid");
  }

  // 10. After a booking that ends in Dublin, ordinary quotes near home are treated as they are for any booking.
  {
    const w = await setup();
    await w.book(P.bfs, P.dublin, "15:00", BFS_FROM);
    for (const t of ["17:30", "18:30", "19:30"]) assert.equal(await w.free(P.city, P.bangor, t), false, `${t}: the car is still on its way back from Dublin`);
    assert.equal(await w.free(P.city, P.bangor, "21:00"), true);
    ok("the drive home is not reserved, yet a Belfast pickup is still refused until the car could be back from Dublin");
  }
  // 11. The 15-minute same-airport gap, from offer to payment (owner, 23 Dec 2026). Both protections on throughout.
  {
    const lateTo = (hm: string, minutes: number) => new Date(at(hm) + minutes * 60_000);
    const clock = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }).format(d);
    const pay = async (w: Awaited<ReturnType<typeof setup>>, from: Pt, to: Pt, time: string, fare: number, reference: string) => {
      const o = await w.ask(from, to, time, fare);
      assert.ok(o.offer, `${time}: ${o.reason}`);
      const d = await w.checkout(o.offer.token, from, to, time, fare);
      assert.ok(d.ok, JSON.stringify(d));
      const booking = { tripDate: DAY, tripTime: time, pickupLabel: from.label, dropoffLabel: to.label, vehicle: SALOON, routeDurationMinutes: (await roads(from, to)).minutes, airportCode: from === P.bfs || to === P.bfs ? "BFS" : null, isFromAirport: from === P.bfs };
      return { offer: o, take: (n = reference) => reserveForCheckout(w.env as never, { booking: booking as never, reference: n, channel: "smart-journey", smartJourney: d.claim, interval: d.interval }, () => undefined) };
    };
    const drive = (await roads(P.moira, P.bfs)).minutes;

    // Onward, from the airport the job before ends at.
    const w = await setup();
    await w.book(P.moira, P.bfs, "13:45", BFS_TO);
    await w.onward();
    const first = clock(lateTo("13:45", drive + 15));
    const early = clock(lateTo("13:45", drive + 14));
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, early, 336)), "none", "14 minutes");
    assert.equal(await w.kindOf(await w.ask(P.bfs, P.dublin, first, 336)), "onward", "15 minutes");
    const page = await pay(w, P.bfs, P.dublin, first, 336, "MATNI-GAP-1");
    const tries = await Promise.all([page.take("MATNI-GAP-1"), page.take("MATNI-GAP-2"), page.take("MATNI-GAP-3")]);
    assert.equal(tries.filter((r) => r.ok).length, 1, "of three customers at once, one gets it");
    const ledger = reservationLedger(w.env.BOOKING_RESERVATIONS);
    const held = (await ledger.list(at("00:00"), at("23:59"), "owner")).reservations.find((r) => r.live && r.kind === "smart_journey")!;
    const paid = (await ledger.confirm({ idempotencyKey: held.idempotencyKey, paymentReference: "pi_test_gap_paid", fallback: { idempotencyKey: held.idempotencyKey, kind: "smart_journey", driver: held.driver, vehicle: held.vehicle, startMs: held.startMs, endMs: held.endMs } } as never)) as { outcome: string; ownerAlert: boolean };
    assert.deepEqual([paid.outcome, paid.ownerAlert], ["confirmed", false], "paid with no clash alert");
    assert.ok((await ledger.list(at("00:00"), at("23:59"), "owner")).reservations.filter((r) => r.live).every((r) => !r.conflict));

    // His own longer gap is followed.
    const v = await setup();
    await v.book(P.moira, P.bfs, "13:45", BFS_TO);
    await v.onward();
    const ops = await getSmartOpsState(v.kv);
    await saveSmartOpsState(v.kv, { ...ops, config: { ...ops.config, buffers: { ...ops.config.buffers, sameAirportGapMinutes: 30 } } });
    await reservationLedger(v.env.BOOKING_RESERVATIONS).setSameAirportGap(30);
    assert.equal(await v.kindOf(await v.ask(P.bfs, P.dublin, clock(lateTo("13:45", drive + 29)), 336)), "none");
    assert.equal(await v.kindOf(await v.ask(P.bfs, P.dublin, clock(lateTo("13:45", drive + 30)), 336)), "onward");
    ok(`onward fare from ${first}, 15 minutes after the drop-off (${early} refused): one of three customers gets it, paid with no clash; a 30-minute setting is followed`);

    // The existing Smart Journey fare (the empty drive home from the airport).
    const e = await setup();
    await e.book(P.moira, P.bfs, "13:45", BFS_TO);
    const home = await e.ask(P.bfs, P.city, first, 65);
    assert.equal(await e.kindOf(home), "empty drive", home.reason);
    assert.equal(home.offer!.timeChanged, false);
    assert.ok((await (await pay(e, P.bfs, P.city, first, 65, "MATNI-GAP-4")).take()).ok);
    const sooner = await e.ask(P.bfs, P.city, early, 65);
    assert.ok(!sooner.offer || sooner.offer.timeChanged, "never met before the 15 minutes are up");
    ok("the empty drive home from the airport: offered and payable from the same 15 minutes");
  }

  console.log(`\n${passed} checks passed`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
