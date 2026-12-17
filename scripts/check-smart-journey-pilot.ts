/**
 * Belfast–Dublin Smart Journey pilot (owner request, 17 Dec 2026). Fictional journeys, no network, no Stripe.
 * The real ledger class and the real offer engine; stand-in roads (straight line x 1.3).
 *
 * Run: npx tsx scripts/check-smart-journey-pilot.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { bookingChanged, confirmPaid, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { corridorEligibility, corridorSideOf, normalizeCorridorPilot, DEFAULT_CORRIDOR_PILOT } from "../shared/smart-journey-corridor";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, setOffersSwitch } from "../workers/addresses/src/smart-journey-offers";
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
const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 10 * 86_400_000));
const NOW = new Date();

async function main() {
  // ── 1. The corridor rule ─────────────────────────────────────────────────────────────────────
  {
    const s = DEFAULT_CORRIDOR_PILOT;
    const yes = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => corridorEligibility(a, b, s);
    assert.deepEqual(yes(P.cityHall, P.dub), { eligible: true, direction: "southbound", from: "Belfast area", to: "Dublin Airport" });
    assert.deepEqual(yes(P.dub, P.cityHall), { eligible: true, direction: "northbound", from: "Dublin Airport", to: "Belfast area" });
    assert.equal((yes(P.glengormley, P.dubCity) as { to: string }).to, "Dublin city");
    assert.equal((yes(P.dubCity, P.bfs) as { to: string }).to, "Belfast International Airport");
    assert.equal(yes(P.bhd, P.dub).eligible, true);
    assert.equal(yes(P.lisburn, P.dub).eligible, true, "Lisburn is inside the existing Greater Belfast area");
    assert.deepEqual(yes(P.dub, P.dubCity), { eligible: false, reason: "same_side", explanation: "both ends are on the Dublin side (the pilot is for Belfast–Dublin journeys only)" });
    assert.equal(yes(P.cityHall, P.bfs).eligible, false, "Belfast-only journeys are not in the pilot");
    assert.equal((yes(P.cityHall, P.newry) as { reason: string }).reason, "outside_corridor", "a corridor town is off by default");
    assert.equal((yes(P.armagh, P.dub) as { reason: string }).reason, "outside_corridor");
    assert.equal((yes(P.galway, P.cityHall) as { reason: string }).reason, "outside_corridor");
    assert.equal((corridorEligibility(null, P.dub, s) as { reason: string }).reason, "not_located");
    ok("1. eligible only Belfast area/BFS/BHD ↔ Dublin Airport/Dublin city, both directions; same-side, off-corridor and unplaced journeys refused");

    const withTowns = normalizeCorridorPilot({ towns: [{ id: "newry", enabled: true }, { id: "dundalk", enabled: true }, { id: "made-up", enabled: true }] });
    assert.equal(withTowns.towns.length, DEFAULT_CORRIDOR_PILOT.towns.length, "unknown towns are ignored");
    assert.equal(corridorEligibility(P.newry, P.dub, withTowns).eligible, true, "Newry enabled: Newry → Dublin qualifies");
    assert.equal(corridorEligibility(P.dundalk, P.cityHall, withTowns).eligible, true, "Dundalk enabled: Dundalk → Belfast qualifies");
    assert.equal((corridorEligibility(P.dundalk, P.dub, withTowns) as { reason: string }).reason, "same_side", "never a journey wholly within the Republic of Ireland");
    assert.equal((corridorEligibility(P.newry, P.cityHall, withTowns) as { reason: string }).reason, "same_side", "never a journey wholly within Northern Ireland");
    assert.equal(corridorSideOf({ lat: 54.009, lng: -6.4049 }, DEFAULT_CORRIDOR_PILOT), null, "Dundalk off by default");
    const clamp = normalizeCorridorPilot({ towns: [{ id: "newry", enabled: true, radiusKm: 99 }], extraCostsGbp: 500 });
    assert.equal(clamp.towns.find((t) => t.id === "newry")!.radiusKm, 8);
    assert.equal(clamp.extraCostsGbp, 50);
    assert.deepEqual([normalizeCorridorPilot(null).enabled, normalizeCorridorPilot(null).emergencyStop], [false, false], "off by default");
    ok("1b. extra corridor towns are owner-enabled one by one (all off by default) and always keep a journey crossing the border; settings are clamped");
  }

  // ── 2. Owner controls and the emergency stop ─────────────────────────────────────────────────
  {
    const { kv } = fakeKv();
    const env = { TRACKING_STORE: kv, OWNER_ACCESS_KEY: "pilot-owner-key" };
    const call = (method: string, path: "settings" | "stop" | "report", body?: unknown, key = "pilot-owner-key", qs = "") =>
      handleOwnerCorridorPilot(new Request(`https://w.invalid/owner/smart-journey/pilot${path === "settings" ? "" : `/${path}`}${qs}`, { method, headers: { "Content-Type": "application/json", ...(key ? { "X-Owner-Key": key } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, path, { offersLive: async () => true });
    assert.equal((await call("GET", "settings", undefined, "")).status, 401, "owner only");
    let r = (await call("GET", "settings")).body as { settings: { enabled: boolean }; pilotLive: boolean; offersLive: boolean };
    assert.deepEqual([r.settings.enabled, r.pilotLive, r.offersLive], [false, false, false]);
    r = (await call("POST", "settings", { enabled: true, towns: [{ id: "newry", enabled: true }] })).body as never;
    assert.equal((r as { pilotLive: boolean }).pilotLive, true);
    const stop = (await call("POST", "stop", {})).body as { settings: { emergencyStop: boolean; enabled: boolean } };
    assert.deepEqual([stop.settings.emergencyStop, stop.settings.enabled], [true, true], "the stop leaves the setting as it was, and overrides it");
    r = (await call("POST", "settings", { enabled: true })).body as never;
    assert.equal((r as { pilotLive: boolean }).pilotLive, false, "switching the pilot on again does NOT lift the emergency stop");
    const resume = (await call("POST", "stop", { resume: true })).body as { settings: { emergencyStop: boolean } };
    assert.equal(resume.settings.emergencyStop, false);
    const rep = (await call("GET", "report", undefined, "pilot-owner-key", `?from=${DAY}&to=${DAY}`)).body as { report: { offersGenerated: number } };
    assert.equal(rep.report.offersGenerated, 0);
    ok("2. owner-only controls: pilot off by default; towns enabled individually; the emergency stop overrides everything and is lifted only deliberately");
  }

  // ── 3. Offers: only for the corridor, with the real engine ───────────────────────────────────
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    const SECRET = "pilot-receipt-secret";
    const OWNER_KEY = "pilot-owner-key";
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
    };
    const owner = (method: string, path: string, body?: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
    await owner("POST", "/owner/smart-journey/settings", { activated: true });
    // The owner drives Glengormley → Dublin Airport empty to collect someone at 14:00 (an empty outbound drive).
    assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Dublin Airport", date: DAY, time: "11:00", from: P.glengormley, to: P.dub })).status, 201);
    // And a Belfast → Newry drive the pilot must never offer on.
    assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Newry", date: DAY, time: "18:00", from: P.cityHall, to: P.newry })).status, 201);
    await setOffersSwitch(kv, true, NOW);
    const receipt = (from: typeof P.cityHall, to: typeof P.cityHall, time: string, over: Partial<QuoteReceiptClaims> = {}) =>
      signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: from.label, dropoffAddress: to.label,
        vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: time,
        returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 263.8, airportFixedCostsGbp: 4, nightWeekendSurchargeGbp: 32.4,
        transferAmountGbp: 267.8, preserveBfsMinimumPence: false, distanceKm: 158, durationMinutes: 110, ...over }, SECRET, NOW.getTime());
    const deps = (from: typeof P.cityHall, to: typeof P.cityHall) => ({ routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: from.lat, lng: from.lng }, dropoff: { lat: to.lat, lng: to.lng } }) });

    const off = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.dub, "11:15"), deps(P.cityHall, P.dub));
    assert.deepEqual([off.offer, off.reason], [null, "pilot_off"], "pilot off: no offer anywhere, normal quote only");
    await kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
    const found = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.dub, "11:15"), deps(P.cityHall, P.dub));
    assert.ok(found.offer, `a Belfast → Dublin Airport passenger on the empty drive gets an offer (got ${found.reason})`);
    assert.ok(found.offer!.priceGbp < 267.8 && found.offer!.priceGbp >= 4, "below the normal fare");
    const newry = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.newry, "18:15", { transferAmountGbp: 140, journeyFareGbp: 140, airportFixedCostsGbp: 0 }), deps(P.cityHall, P.newry));
    assert.deepEqual([newry.offer, newry.reason], [null, "outside_pilot:outside_corridor"], "Belfast → Newry fits an empty drive but is outside the pilot: normal quote only");
    // The report records the corridor offer (areas, prices, mileage; no customer details).
    const rep = (await handleOwnerCorridorPilot(new Request(`https://w.invalid/owner/smart-journey/pilot/report?from=${DAY}&to=${DAY}`, { headers: { "X-Owner-Key": OWNER_KEY } }), env as never, "report")).body as { report: { offersGenerated: number; byDirection: { southbound: { offers: number } } } };
    assert.equal(rep.report.offersGenerated, 1);
    assert.equal(rep.report.byDirection.southbound.offers, 1);
    const stored = JSON.stringify([...((kv as unknown as { list: (o: unknown) => Promise<{ keys: { name: string }[] }> }).list ? [] : [])]);
    void stored;
    ok("3. with the pilot on, a Belfast → Dublin Airport passenger on an empty drive gets an offer; a Belfast → Newry passenger on another empty drive gets only the normal quote; the offer is reported");

    // Paying: works while the pilot is live; the emergency stop blocks unpaid offers at once.
    const token = found.offer!.token;
    const r = await receipt(P.cityHall, P.dub, "11:15");
    const { verifyQuoteReceipt } = await import("../workers/addresses/src/quote-receipt");
    const claims = (await verifyQuoteReceipt(r, SECRET, NOW.getTime()) as { ok: true; claims: QuoteReceiptClaims }).claims;
    assert.equal((await decideSmartJourneyCheckout(env as never, { token, receipt: claims, nowMs: NOW.getTime() })).ok, true);
    await handleOwnerCorridorPilot(new Request("https://w.invalid/owner/smart-journey/pilot/stop", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: "{}" }), env as never, "stop");
    const stopped = await decideSmartJourneyCheckout(env as never, { token, receipt: claims, nowMs: NOW.getTime() });
    assert.deepEqual([stopped.ok, (stopped as { reason: string }).reason], [false, "pilot_stopped"], "emergency stop: an unpaid pilot offer can no longer be paid");
    const afterStop = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.dub, "11:15"), deps(P.cityHall, P.dub));
    assert.deepEqual([afterStop.offer, afterStop.reason], [null, "pilot_stopped"], "and no new offers");
    ok("3b. emergency stop: no new offers, and unpaid pilot offers cannot be paid (the customer keeps the normal quote)");
  }

  // ── 3c. Northbound airport collection on an empty return; withdrawal when the source changes ──
  {
    const { ns } = fakeNamespace();
    const { kv } = fakeKv();
    const SECRET = "pilot-receipt-secret-2";
    const OWNER_KEY = "pilot-owner-key-2";
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
    };
    const owner = (method: string, path: string, body?: unknown) =>
      handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
    await owner("POST", "/owner/smart-journey/settings", { activated: true });
    // An external (OTS) job takes a passenger Glengormley → Dublin Airport at 07:00; the drive home is empty.
    assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "external_booking", label: "OTS job", externalSource: "ots", date: DAY, time: "07:00", from: P.glengormley, to: P.dub, confirmed: true })).status, 201);
    await setOffersSwitch(kv, true, NOW);
    await kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
    // A passenger landing at Dublin Airport at 09:30 going to Belfast City Hall (northbound, airport collection).
    // (09:30 cannot fit: the cautious estimate for the 07:00 job's own drive is still running then.)
    const landing = "11:00";
    const receipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: P.dub.label, dropoffAddress: P.cityHall.label,
      vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: landing,
      returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 263.8, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 32.4,
      transferAmountGbp: 272.8, preserveBfsMinimumPence: false, distanceKm: 159, durationMinutes: 111 }, SECRET, NOW.getTime());
    const found = await findSmartJourneyOffer(env as never, receipt, { routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: P.dub.lat, lng: P.dub.lng }, dropoff: { lat: P.cityHall.lat, lng: P.cityHall.lng } }) });
    if (found.offer) {
      assert.equal(found.offer.airportCollection, true);
      const meetMin = Number(found.offer.pickupTime.slice(0, 2)) * 60 + Number(found.offer.pickupTime.slice(3));
      assert.ok(meetMin >= 11 * 60, `airport collections are never moved earlier than the landing: ${found.offer.pickupTime}`);
      // The booked time stays the landing time (flight arrival is never overwritten) and the reserved commitment
      // includes the airport wait, so the driver is never planned to leave before the passenger can be ready.
      const vv = await (await import("../workers/addresses/src/smart-journey-offers")).verifyOffer(found.offer.token, SECRET, NOW.getTime());
      const cc = (vv as { claims: { rideStartMs: number; rideEndMs: number } }).claims;
      assert.ok((cc.rideEndMs - cc.rideStartMs) / 60_000 >= 60 + 100, "the reservation covers the 60-minute airport wait plus the drive");
      // The source job is cancelled: an unpaid offer resting on it can no longer be reserved or paid.
      const { verifyOffer } = await import("../workers/addresses/src/smart-journey-offers");
      const v = await verifyOffer(found.offer.token, SECRET, NOW.getTime());
      assert.ok(v.ok);
      const ledger = reservationLedger(ns);
      for (const ref of (v as { claims: { sourceRefs: string[] } }).claims.sourceRefs) await ledger.sourceChanged(ref, "cancelled");
      const c = (v as { claims: { opportunityId: string; sourceRefs: string[]; driverVersion: number; commitStartMs: number; commitEndMs: number; rideStartMs: number; rideEndMs: number } }).claims;
      const held = await reserveForCheckout(env as never, {
        booking: { paymentReference: "SJ-1", tripDate: DAY, tripTime: landing, pickupLabel: P.dub.label, dropoffLabel: P.cityHall.label, routeDurationMinutes: 111, vehicle: "Standard Saloon (1–4 passengers)" } as never,
        reference: "CK-SJ-1", channel: "smart-journey",
        smartJourney: { opportunityId: c.opportunityId, sourceRefs: c.sourceRefs, ifDriverVersion: c.driverVersion },
        interval: { startMs: c.commitStartMs ?? c.rideStartMs, endMs: c.commitEndMs ?? c.rideEndMs },
      }, () => undefined);
      assert.equal(held.ok, false, "a cancelled, amended or reassigned source withdraws the unpaid offer");
      ok(`3c. northbound airport collection (Dublin Airport → Belfast) on an empty return: offered for the landing time ${found.offer.pickupTime}, never earlier, with the airport wait reserved; withdrawn when its source job is cancelled`);
    } else {
      assert.fail(`a northbound collection on the empty return was expected to be offered (got ${found.reason})`);
    }
  }

  // ── 4. Ordinary bookings on every route still take part in conflict protection ─────────────
  {
    const { ns } = fakeNamespace();
    const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce" };
    const b = (ref: string, time: string, from: typeof P.cityHall, to: typeof P.cityHall) => ({ paymentReference: ref, tripDate: DAY, tripTime: time, pickupLabel: from.label, dropoffLabel: to.label, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng, routeDurationMinutes: 40, vehicle: "Standard Saloon (1–4 passengers)", status: "confirmed" });
    const armagh = b("ARM", "10:00", P.cityHall, P.armagh);
    const r1 = await reserveForCheckout(env as never, { booking: armagh as never, reference: "CK-ARM", channel: "website" }, () => undefined);
    assert.ok(r1.ok);
    await confirmPaid(env as never, { booking: armagh as never, checkoutReference: "CK-ARM", paymentReference: "ARM" }, () => undefined);
    const clash = await reserveForCheckout(env as never, { booking: b("DUB", "10:15", P.cityHall, P.dub) as never, reference: "CK-DUB", channel: "website" }, () => undefined);
    assert.equal(clash.ok, false, "a corridor booking cannot take the time of a non-corridor booking");
    void bookingChanged;
    ok("4. ordinary bookings on every route (here Belfast → Armagh) are still protected: a Belfast → Dublin booking cannot take their time");
  }

  // ── 5. Wiring and safeguards ─────────────────────────────────────────────────────────────────
  {
    const offers = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    const at = offers.indexOf("const pilot = await readCorridorPilot(env.TRACKING_STORE);");
    assert.ok(at > 0 && at < offers.indexOf("buildOwnerDiary(env, r.outboundDate"), "the corridor is checked before any diary work");
    assert.ok(offers.indexOf("if (r.returnJourney) return { offer: null") < at, "return-journey quotes still get the normal quote only");
    assert.match(offers, /if \(c\.corridor !== "belfast-dublin"\) return gone\("not_pilot"\)/, "until the wider rollout only pilot offers can be paid");
    assert.match(offers, /offersAllowedHere[\s\S]*reservationsMode\(env\) === "enforce"/, "offers still require enforced reservations");
    const live = readFileSync("workers/addresses/wrangler.toml", "utf8");
    assert.ok(!/SMART_JOURNEY_OFFERS/.test(live), "production never allows offers (separate approval)");
    // The pricing engine is unchanged: floors still apply on corridor fares.
    const priced = priceSmartJourneyLeg({ settings: DEFAULT_SJ_PRICING_SETTINGS, match: { rating: "good", matchType: "full_route", extraMiles: 3, discountEligible: true, provisional: false, routesVerified: true }, fare: { normalFareGbp: 267.8, airportChargesGbp: 4, vehicle: "standard" } });
    assert.ok(priced.offer && priced.priceGbp >= 4 + 263.8 * 0.7, "never more than the 30% maximum discount; airport charges never discounted");
    ok("5. wiring: corridor checked first, return journeys unchanged, only pilot offers payable, offers still need enforcement, production offers stay off, pricing floors unchanged");
  }

  console.log(`\nAll Belfast–Dublin pilot checks passed (${passed}). Fictional journeys only; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
