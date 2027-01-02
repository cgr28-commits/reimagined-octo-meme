/**
 * Smart Journey across the whole service area (owner request, 21 Dec 2026, 19:33). Fictional journeys, no network, no Stripe.
 * The real ledger class and the real offer engine; stand-in roads (straight line x 1.3).
 *
 * Run: npx tsx scripts/check-smart-journey-service-area.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { attachCheckout, bookingChanged, confirmPaid, driverAssigned, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { normalizeCorridorPilot, DEFAULT_CORRIDOR_PILOT, offerAreaEligibility, insideNorthernIreland, shortNoticeAllowed } from "../shared/smart-journey-corridor";
import { SJ_LOCATED_PREFIX } from "../workers/addresses/src/smart-journey-handlers";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, premiumDateRule, setOffersSwitch, shownTransferGbp, verifyOffer } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney } from "../workers/addresses/src/smart-journey-handlers";
import { handleOwnerCorridorPilot, PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { priceSmartJourneyLeg, DEFAULT_SJ_PRICING_SETTINGS } from "../shared/smart-journey-pricing";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Stand-ins ─────────────────────────────────────────────────────────────────────────────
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
  cityHall: { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 },
  glengormley: { label: "Glengormley, Newtownabbey", lat: 54.6825, lng: -5.9522 },
  lisburn: { label: "Market Square, Lisburn", lat: 54.5112, lng: -6.0432 },
  bfs: { label: "Belfast International Airport", lat: 54.6575, lng: -6.2158 },
  bhd: { label: "George Best Belfast City Airport", lat: 54.6181, lng: -5.8725 },
  newry: { label: "Hill St, Newry", lat: 54.1751, lng: -6.3402 },
  armagh: { label: "Armagh", lat: 54.3503, lng: -6.6528 },
  dundalk: { label: "Dundalk", lat: 54.009, lng: -6.4049 },
  dub: { label: "Dublin Airport", lat: 53.4264, lng: -6.2499 },
  dubCity: { label: "Trinity College Dublin, Dublin 2", lat: 53.3438, lng: -6.2546 },
  galway: { label: "Galway", lat: 53.2707, lng: -9.0568 },
};
// A test day at least 10 days ahead and outside the default Christmas–New Year surcharge period (14 Dec – 3 Jan),
// so the real owner-pricing defaults apply (ordinary 14% surcharges only) unless a check sets its own.
const DAY = (() => {
  for (let i = 10; i < 60; i++) {
    const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + i * 86_400_000));
    const md = d.slice(5);
    if (!(md >= "12-14" || md <= "01-03")) return d;
  }
  throw new Error("no test day");
})();
const NOW = new Date();

// Addresses as the website's address search gives them (", UK" places them in Northern Ireland).
const NEWRY_UK = { label: "Hill Street, Newry BT34 1AE, UK", lat: 54.1751, lng: -6.3402 };

async function main() {
  const { ns } = fakeNamespace();
  const { kv } = fakeKv();
  const SECRET = "area-receipt-secret";
  const OWNER_KEY = "area-owner-key";
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
  const roads: SjRouteProvider = async (a, b) => {
    const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
    return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
  };
  const owner = (method: string, path: string, body?: unknown) =>
    handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
  const pilot = (method: string, path: string, body?: unknown, route = "settings") =>
    handleOwnerCorridorPilot(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, route as never);
  await owner("POST", "/owner/smart-journey/settings", { activated: true });
  // A local airport run: the owner drives Glengormley → Belfast International empty for a 15:00 collection, then home.
  assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Belfast International", date: DAY, time: "13:30", from: P.glengormley, to: P.bfs })).status, 201);
  // A Belfast → Newry empty drive.
  assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Newry", date: DAY, time: "18:00", from: P.cityHall, to: NEWRY_UK })).status, 201);
  await setOffersSwitch(kv, true, NOW);
  const receipt = (from: typeof P.cityHall, to: typeof P.cityHall, time: string, over: Partial<QuoteReceiptClaims> = {}) =>
    signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label,
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 1, outboundDate: DAY, outboundTime: time,
      returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 60, airportFixedCostsGbp: 0, nightWeekendSurchargeGbp: 0,
      transferAmountGbp: 60, preserveBfsMinimumPence: false, distanceKm: 20, durationMinutes: 30, ...over }, SECRET, NOW.getTime());
  const deps = (from: typeof P.cityHall, to: typeof P.cityHall) => ({ routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: from.lat, lng: from.lng }, dropoff: { lat: to.lat, lng: to.lng } }) });
  const offerFor = async (from: typeof P.cityHall, to: typeof P.cityHall, time: string, over: Partial<QuoteReceiptClaims> = {}) => {
    const rec = await receipt(from, to, time, over);
    return { rec, out: await findSmartJourneyOffer(env as never, rec, deps(from, to)) };
  };

  // ── A1. Default area is the whole service area, but nothing is offered until the owner switches fares on ─────────
  {
    assert.equal(DEFAULT_CORRIDOR_PILOT.area, "service");
    assert.equal(normalizeCorridorPilot({}).area, "service", "stored settings without an area mean the whole service area");
    assert.equal(normalizeCorridorPilot({ area: "belfast_dublin" }).area, "belfast_dublin");
    assert.equal(normalizeCorridorPilot({ area: "anywhere-else" }).area, "service", "an unknown value falls back to the service area");
    assert.equal(normalizeCorridorPilot({ enabled: true }).area, "belfast_dublin", "settings saved ON before the area existed stay on the corridor they were switched on for");
    assert.equal(normalizeCorridorPilot({ enabled: false }).area, "service");
    const { out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.deepEqual([out.offer, out.reason], [null, "pilot_off"], "fares off: normal quote only");
    ok("A1. whole service area by default; nothing offered until the owner switches Smart Journey fares on");
  }

  // Owner switches fares on (no Belfast–Dublin pilot needed).
  const on = await pilot("POST", "/owner/smart-journey/pilot", { enabled: true });
  assert.equal(on.status, 200);

  // ── A2. A local journey to Belfast International on the owner's empty drive gets a fare; it can be paid ─────────
  {
    const { rec, out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.ok(out.offer, `City Hall → Belfast International on the empty drive gets a fare (got ${out.reason})`);
    assert.ok(out.offer!.priceGbp < 60, "below the normal fare");
    const v = await verifyOffer(out.offer!.token, SECRET, NOW.getTime());
    assert.ok(v.ok && v.claims.corridor === "service-area", "made as a whole-area fare");
    const r = (await verifyQuoteReceipt(rec, SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const d = await decideSmartJourneyCheckout(env as never, { token: out.offer!.token, receipt: r.claims, nowMs: NOW.getTime() + 60_000 });
    assert.ok(d.ok, `the fare can be paid (got ${!d.ok && d.reason})`);
    assert.equal(d.ok && d.amountGbp, out.offer!.priceGbp, "at the offered price");
    ok(`A2. local airport run: City Hall → Belfast International on the empty drive offered £${out.offer!.priceGbp} (normal £60) and payable`);
  }

  // ── A3. Belfast → Newry (outside the old corridor) now qualifies; wholly-Republic journeys never do ──────────────
  {
    const newry = await offerFor(P.cityHall, NEWRY_UK, "18:15", { transferAmountGbp: 140, journeyFareGbp: 140 });
    assert.ok(newry.out.offer, `Belfast → Newry on the empty drive gets a fare in the whole area (got ${newry.out.reason})`);
    const roi = await offerFor(P.dubCity, P.dub, "09:15", { transferAmountGbp: 60, journeyFareGbp: 60 });
    assert.deepEqual([roi.out.offer, roi.out.reason], [null, "outside_area:no_ni_end"], "a journey wholly within the Republic is never offered (licensing)");
    // The outline: Northern Ireland places in, Republic places near the border out.
    const ni: Array<[string, number, number]> = [["Belfast", 54.597, -5.93], ["Belfast International", 54.6575, -6.2158], ["Belfast City Airport", 54.618, -5.8725], ["Glengormley", 54.672, -5.959], ["Moira", 54.475, -6.232], ["Newry", 54.175, -6.34], ["Derry", 54.997, -7.31], ["Enniskillen", 54.345, -7.64], ["Armagh", 54.35, -6.653], ["Omagh", 54.6, -7.3], ["Ballycastle", 55.2, -6.24], ["Coleraine", 55.13, -6.67], ["Bangor", 54.66, -5.67], ["Kilkeel", 54.06, -6.0], ["Rathlin", 55.29, -6.2], ["Cushendall", 55.08, -6.06], ["Crossmaglen", 54.075, -6.61], ["Castlederg", 54.71, -7.59], ["Newcastle", 54.21, -5.89], ["Dungannon", 54.5, -6.77], ["Cookstown", 54.64, -6.74], ["Larne", 54.85, -5.82], ["Portrush", 55.2, -6.65], ["Portaferry", 54.38, -5.55], ["Donaghadee", 54.64, -5.54], ["Limavady", 55.05, -6.95]];
    const roiPlaces: Array<[string, number, number]> = [["Dublin", 53.34, -6.25], ["Dublin Airport", 53.426, -6.25], ["Dundalk", 54.0, -6.4], ["Monaghan", 54.25, -6.97], ["Clones", 54.18, -7.23], ["Carrickmacross", 53.98, -6.72], ["Letterkenny", 54.95, -7.73], ["Lifford", 54.83, -7.48], ["Buncrana", 55.13, -7.45], ["Moville", 55.19, -7.04], ["Belturbet", 54.1, -7.45], ["Ballyshannon", 54.5, -8.19], ["Bundoran", 54.48, -8.28], ["Castleblayney", 54.12, -6.74], ["Omeath", 54.088, -6.26], ["Muff", 55.07, -7.27], ["Bridgend", 55.04, -7.39], ["Pettigo", 54.55, -7.83], ["Greencastle", 55.2, -6.99], ["Carlingford", 54.04, -6.19], ["Emyvale", 54.34, -6.96], ["Glaslough", 54.32, -6.89], ["Mullan, Co. Monaghan (re-review)", 54.3644, -6.9217], ["north of Emyvale", 54.4, -6.99], ["Louth shore north of Omeath", 54.1, -6.28], ["Oram, Co. Monaghan (re-review 2)", 54.16, -6.65], ["Knockatallon, Co. Monaghan (re-review 2)", 54.333, -7.175], ["north of Dromad, Co. Louth (re-review 2)", 54.11, -6.362], ["St Johnston, Co. Donegal (re-review 2)", 54.945, -7.4]];
    assert.deepEqual(ni.filter(([, a, b]) => !insideNorthernIreland({ lat: a, lng: b })).map(([n]) => n), [], "Northern Ireland places are inside");
    assert.deepEqual(roiPlaces.filter(([, a, b]) => insideNorthernIreland({ lat: a, lng: b })).map(([n]) => n), [], "Republic places are outside");
    // 2,629 Republic points within ~6 km of the outline (a 0.01° grid sampled from the county boundaries): none inside.
    const border = JSON.parse(readFileSync("scripts/fixtures/roi-border-points.json", "utf8")) as Array<[number, number]>;
    assert.ok(border.length > 2000);
    assert.deepEqual(border.filter(([a, b]) => insideNorthernIreland({ lat: a, lng: b })).slice(0, 5), [], "no Republic border point is inside");
    // Scotland and the Isle of Man are outside too.
    for (const [a, b] of [[55.3, -5.75], [54.64, -4.86], [54.23, -4.55], [54.9, -5.0]] as Array<[number, number]>) assert.equal(insideNorthernIreland({ lat: a, lng: b }), false);
    // Address text never decides it: a Dublin street typed with a BT postcode is still in Dublin (review of #1299, finding 1).
    assert.equal(offerAreaEligibility({ lat: 53.3438, lng: -6.2546 }, { lat: 53.4264, lng: -6.2499 }, { area: "service", towns: [] }, { from: "Grafton St, Dublin BT1", to: "Dublin Airport, Northern Ireland, UK" }).eligible, false, "text can't make a Dublin journey Northern Irish");
    assert.equal(offerAreaEligibility({ lat: 54.66, lng: -8.45 }, { lat: 54.95, lng: -7.73 }, { area: "service", towns: [] }, { from: "Killybegs, UK", to: "Letterkenny, UK" }).eligible, false, "nor a Donegal journey");
    // Even with "Ireland" missing from the address, and with only unknown ends: never assumed to be Northern Ireland.
    assert.equal(offerAreaEligibility({ lat: 53.35, lng: -6.26 }, { lat: 53.43, lng: -6.25 }, { area: "service", towns: [] }, { from: "Trinity College", to: "Dublin Airport" }).eligible, false);
    assert.equal(offerAreaEligibility({ lat: 54.18, lng: -6.34 }, { lat: 54.0, lng: -6.4 }, { area: "service", towns: [] }, { from: "Hill Street, Newry BT34 1AE, UK", to: "Dundalk, Co. Louth, Ireland" }).eligible, true, "a cross-border journey with a Northern Ireland end qualifies");
    ok("A3. Belfast → Newry now qualifies; a journey wholly within the Republic never does");
  }

  // ── A4. Profit and fare floors hold on every whole-area fare ──────────────────────────────────────────────────────
  {
    const pricing = DEFAULT_SJ_PRICING_SETTINGS;
    const { out } = await offerFor(P.cityHall, P.bfs, "13:45");
    const o = out.offer! as unknown as { priceGbp: number; savingGbp?: number };
    assert.ok(o.priceGbp >= pricing.minimumFareGbp.standard, "never below the saloon minimum fare");
    assert.ok(o.priceGbp >= 60 * (1 - pricing.maxDiscountPercent / 100) - 0.01, "never more than the maximum discount");
    assert.ok(60 - o.priceGbp >= pricing.minimumSavingGbp - 0.01, "the customer saves at least the minimum saving");
    // A short local fare whose discount would fall under the minimum fare: no fare (normal quote only).
    const short = await offerFor(P.cityHall, P.bfs, "13:45", { transferAmountGbp: 42, journeyFareGbp: 42 });
    assert.equal(short.out.offer, null, "a £42 fare can't be discounted below the £40 minimum by the £5 minimum saving: normal quote only");
    ok("A4. whole-area fares keep the minimum fare, maximum discount and minimum saving; a short fare that can't meet them gets the normal quote");
  }

  // ── A5. Owner narrows the area: whole-area fares stop at once, offers and unpaid payments ─────────────────────────
  {
    const { rec, out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.ok(out.offer);
    assert.equal((await pilot("POST", "/owner/smart-journey/pilot", { area: "belfast_dublin" })).status, 200);
    const local = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.equal(local.out.reason, "outside_area:same_side", "Belfast–Dublin only: a local journey gets the normal quote");
    const r = (await verifyQuoteReceipt(rec, SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const d = await decideSmartJourneyCheckout(env as never, { token: out.offer!.token, receipt: r.claims, nowMs: NOW.getTime() + 60_000 });
    assert.deepEqual([d.ok, !d.ok && d.reason], [false, "outside_area"], "an unpaid whole-area fare can no longer be paid");
    assert.equal((await pilot("POST", "/owner/smart-journey/pilot", { area: "service" })).status, 200);
    ok("A5. narrowing the area to Belfast–Dublin stops local fares and their unpaid payments at once");
  }

  // ── A6. The emergency stop stops every Smart Journey fare, whole area included ────────────────────────────────────
  {
    const { rec, out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.ok(out.offer);
    const stop = await pilot("POST", "/owner/smart-journey/pilot/stop", {}, "stop");
    assert.equal(stop.status, 200);
    const after = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.equal(after.out.offer, null, "no fare while stopped");
    const r = (await verifyQuoteReceipt(rec, SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const d = await decideSmartJourneyCheckout(env as never, { token: out.offer!.token, receipt: r.claims, nowMs: NOW.getTime() + 60_000 });
    assert.equal(d.ok, false, "an unpaid fare can't be paid while stopped");
    ok("A6. the emergency stop stops whole-area fares and their unpaid payments");
  }

  // ── A7. No stacking and no returns: unchanged rules apply in the whole area ──────────────────────────────────────
  {
    const src = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    assert.match(src, /if \(hasReturnOffer\(request\.returnOfferToken\)\) return \{ offer: null, reason: "return_offer" \}/, "never with the 5% return-offer link");
    assert.match(src, /if \(r\.returnJourney\) return \{ offer: null, reason: "return_journey" \}/, "never on a return journey quote");
    assert.match(src, /if \(r\.emptyRun\) return \{ offer: null, reason: "special_price" \}/, "never on an Empty Run special price");
    // Owner, 2 Jan 2027 (draft): inside 24 hours only with his separate switch, which never counts in the whole area.
    assert.match(src, /if \(!shortNoticeOn && requestedMs - now\.getTime\(\) < SJ_SHORT_NOTICE_MS\) return \{ offer: null, reason: "short_notice" \}/, "never inside 24 hours unless he switched that on");
    assert.equal(shortNoticeAllowed({ shortNotice: true, area: "service" }), false, "the switch does nothing in the whole area");
    ok("A7. no stacking (return offer, Empty Run), no return-journey quotes, nothing inside 24 hours: unchanged in the whole area");
  }

  // ── A8. A booking saved without map positions is placed from its addresses; the booking is never written ───────
  {
    const { ns: ns2 } = fakeNamespace();
    const { kv: kv2, data: data2 } = fakeKv();
    const nonSj = () => JSON.stringify([...data2].filter(([k]) => !k.startsWith("smart-journey:")).sort());
    const env2 = { ...env, BOOKING_RESERVATIONS: ns2, TRACKING_STORE: kv2 };
    const booking = { paymentReference: "pi_test_noplace", checkoutId: "cs_test_noplace", amount: 55, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "13:45",
      pickupLabel: "Glebe Gardens, Moira BT67 0FE, UK", dropoffLabel: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", vehicle: "Standard Saloon (1–4 passengers)",
      routeDurationMinutes: 25, airportCode: "BFS", isFromAirport: false, customerName: "Fictional Test", customerEmail: "fictional@example.test" };
    await savePaidBookingRecord(kv2 as never, booking as never);
    const before = nonSj();
    let lookups = 0;
    const locateAddresses = async () => {
      lookups++;
      return { pickup: { lat: 54.4566, lng: -6.2386 }, dropoff: { lat: 54.6575, lng: -6.2158 } };
    };
    const ownerDiary = (extra: Record<string, unknown>) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid/owner/smart-journey/diary?from=${DAY}&to=${DAY}`, { headers: { "X-Owner-Key": OWNER_KEY } }), env2 as never, { routes: roads, now: () => NOW, ...extra } as never);
    // Customer path (remembered positions only): not looked up, still skipped.
    const cold = (await ownerDiary({ locateAddresses, cachedPlacesOnly: true })).body as { skipped: Array<{ reason: string }>; segments: unknown[] };
    assert.equal(lookups, 0, "no address lookup while a customer waits");
    assert.ok(cold.skipped.some((x) => /no map position/.test(x.reason)), "unplaced: skipped as before");
    // Owner diary: placed from the addresses, and remembered.
    const warm = (await ownerDiary({ locateAddresses })).body as { skipped: unknown[]; segments: Array<{ type: string; commitment?: { time?: string } }> };
    assert.equal(lookups, 1);
    assert.equal(warm.skipped.length, 0, "placed: no longer skipped");
    assert.ok(warm.segments.some((x) => x.type === "commitment" && x.commitment?.time === "13:45"), "the booking is in the diary");
    const again = (await ownerDiary({ locateAddresses, cachedPlacesOnly: true })).body as { skipped: unknown[] };
    assert.equal(lookups, 1, "remembered: no second lookup");
    assert.equal(again.skipped.length, 0, "the customer path now sees it too");
    assert.equal(nonSj(), before, "nothing but Smart Journey's own remembered positions is written: the booking record is untouched");
    const sjKeysWritten = [...data2.keys()].filter((k) => k.startsWith("smart-journey:") && !k.startsWith("smart-journey:settings") && !k.startsWith("smart-journey:journeys"));
    assert.ok(sjKeysWritten.every((k) => k.startsWith(SJ_LOCATED_PREFIX)), `only remembered positions are written (got ${sjKeysWritten.join(", ")})`);
    ok("A8. a booking saved without map positions is placed from its stored addresses (owner view), remembered for customer offers; the booking itself is never changed");
  }

  // ── A9. Fares switched off (no stop): an unpaid whole-area fare can't be paid; the customer path never looks addresses up ──
  {
    assert.equal((await pilot("POST", "/owner/smart-journey/pilot/stop", { resume: true }, "stop")).status, 200, "the stop from A6 is lifted deliberately");
    const { rec, out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.ok(out.offer, `offered (got ${out.reason})`);
    assert.equal((await pilot("POST", "/owner/smart-journey/pilot", { enabled: false })).status, 200);
    const r = (await verifyQuoteReceipt(rec, SECRET, NOW.getTime())) as { ok: true; claims: QuoteReceiptClaims };
    const d = await decideSmartJourneyCheckout(env as never, { token: out.offer!.token, receipt: r.claims, nowMs: NOW.getTime() + 60_000 });
    assert.deepEqual([d.ok, !d.ok && d.reason], [false, "pilot_stopped"], "fares switched off: an unpaid fare can no longer be paid");
    assert.equal((await pilot("POST", "/owner/smart-journey/pilot", { enabled: true })).status, 200);
    const src = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    assert.match(src, /buildOwnerDiary\(env, r\.outboundDate, r\.outboundDate, \{ \.\.\.deps, routes, cachedPlacesOnly: true,/, "customer offers use remembered positions only");
    assert.match(src, /if \(built\.diary\.skipped\.some\(\(x\) => \/no map position\/\.test\(x\.reason\)\)\) return \{ offer: null, reason: "unplaced_booking" \}/, "no fare around a booking the diary can't place");
    ok("A9. switching fares off stops unpaid whole-area fares; customer offers never look addresses up; no fare around an unplaced booking");
  }

  // ── A10. No fare around a booking the diary can't place (review of #1299, finding 2) ──────────────────────────────
  {
    await savePaidBookingRecord(kv as never, { paymentReference: "pi_test_unplaced", checkoutId: "cs_test_unplaced", amount: 50, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "16:30",
      pickupLabel: "Somewhere unplaceable, UK", dropoffLabel: "Belfast International Airport, Aldergrove BT29 4AB, UK", vehicle: "Standard Saloon (1–4 passengers)", routeDurationMinutes: 25, airportCode: "BFS", isFromAirport: false, customerName: "Fictional", customerEmail: "fictional@example.test" } as never);
    const { out } = await offerFor(P.cityHall, P.bfs, "13:45");
    assert.deepEqual([out.offer, out.reason], [null, "unplaced_booking"], "an unplaced booking that day: normal quote only");
    ok("A10. a booking the diary can't place on the map stops fares that day (the drive to it can't be checked)");
  }

  // ── A11. Address lookups: one deadline, nothing applied late, failures remembered (re-review of #1299, 4d) ──────────
  {
    const mk = () => {
      const { ns: n3 } = fakeNamespace();
      const { kv: k3 } = fakeKv();
      return { ...env, BOOKING_RESERVATIONS: n3, TRACKING_STORE: k3 };
    };
    const book = async (e: { TRACKING_STORE: KVNamespace }, ref: string, pickup: string) =>
      savePaidBookingRecord(e.TRACKING_STORE as never, { paymentReference: ref, checkoutId: `cs_${ref}`, amount: 50, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "13:45",
        pickupLabel: pickup, dropoffLabel: "Belfast International Airport, Aldergrove BT29 4AB, UK", vehicle: "Standard Saloon (1–4 passengers)", routeDurationMinutes: 25, airportCode: "BFS", isFromAirport: false, customerName: "Fictional", customerEmail: "fictional@example.test" } as never);
    const diaryWith = (e: unknown, locateAddresses: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid/owner/smart-journey/diary?from=${DAY}&to=${DAY}`, { headers: { "X-Owner-Key": OWNER_KEY } }), e as never, { routes: roads, now: () => NOW, locateAddresses } as never);
    // Slow: beyond the 4 s deadline, nothing is applied to this build; the result is remembered for the next one.
    {
      const e = mk();
      await book(e, "pi_test_slow", "Slow Lane, Moira BT67 0AA, UK");
      let calls = 0;
      const slow = async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 4_600));
        return { pickup: { lat: 54.4752, lng: -6.2319 }, dropoff: { lat: 54.6575, lng: -6.2158 } };
      };
      const t0 = Date.now();
      const first = (await diaryWith(e, slow)).body as { skipped: unknown[] };
      assert.ok(Date.now() - t0 < 4_500, "the diary never waits past the deadline");
      assert.equal(first.skipped.length, 1, "a late answer is not applied to this build");
      await new Promise((r) => setTimeout(r, 800));
      const second = (await diaryWith(e, slow)).body as { skipped: unknown[] };
      assert.equal(second.skipped.length, 0, "the late answer was remembered and is used next time");
      assert.equal(calls, 1, "no second lookup");
    }
    // Not found: remembered (no repeat lookups); an error: remembered briefly; one bad address never loses the others.
    {
      const e = mk();
      await book(e, "pi_test_nf", "Nowhere Road, BT99 9ZZ, UK");
      await book(e, "pi_test_ok", "Glebe Gardens, Moira BT67 0FE, UK");
      let calls = 0;
      const mixed = async (pickup: string) => {
        calls++;
        if (pickup.startsWith("Nowhere")) return null;
        return { pickup: { lat: 54.4752, lng: -6.2319 }, dropoff: { lat: 54.6575, lng: -6.2158 } };
      };
      const one = (await diaryWith(e, mixed)).body as { skipped: unknown[] };
      assert.equal(one.skipped.length, 1, "the placeable booking is placed; the other stays skipped");
      await diaryWith(e, mixed);
      assert.equal(calls, 2, "a 'not found' address isn't looked up again on every diary");
      const e2 = mk();
      await book(e2, "pi_test_err", "Error Street, BT1 1AA, UK");
      let errCalls = 0;
      await diaryWith(e2, async () => {
        errCalls++;
        throw new Error("quota");
      });
      await diaryWith(e2, async () => {
        errCalls++;
        throw new Error("quota");
      });
      assert.equal(errCalls, 1, "an error is remembered too (for 15 minutes), so it isn't retried on every diary");
    }
    ok("A11. address lookups: one 4 s deadline, late answers remembered not applied, 'not found' and errors remembered, one bad address never loses the others");
  }

  console.log(`\nAll ${passed} whole-area Smart Journey checks passed. Fictional journeys; no network.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
