/**
 * Belfast–Dublin Smart Journey pilot (owner request, 17 Dec 2026). Fictional journeys, no network, no Stripe.
 * The real ledger class and the real offer engine; stand-in roads (straight line x 1.3).
 *
 * Run: npx tsx scripts/check-smart-journey-pilot.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { attachCheckout, bookingChanged, confirmPaid, driverAssigned, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { corridorEligibility, corridorSideOf, normalizeCorridorPilot, DEFAULT_CORRIDOR_PILOT, DEFAULT_CORRIDOR_TOWNS, GREATER_BELFAST_COVERS, BELFAST_SIDE_EXCLUDES, inCorridorCore, townCoverage } from "../shared/smart-journey-corridor";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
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
    assert.equal(yes(P.lisburn, P.dub).eligible, true, "Lisburn is part of the core Belfast side (owner decision 17 Dec)");
    assert.equal(yes(P.dub, P.lisburn).eligible, true, "and northbound");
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


  // ── 1c. What each area and switch actually covers (review of 1abc429) ──────────────────────────
  {
    const TOWNS: Record<string, { lat: number; lng: number }> = {
      Belfast: { lat: 54.5973, lng: -5.9301 }, Newtownabbey: { lat: 54.6596, lng: -5.9093 }, Glengormley: { lat: 54.6739, lng: -5.9539 },
      Templepatrick: { lat: 54.7006, lng: -6.0953 }, Ballyclare: { lat: 54.7503, lng: -6.0004 }, Carrickfergus: { lat: 54.7158, lng: -5.8058 },
      Whitehead: { lat: 54.7536, lng: -5.7096 }, Holywood: { lat: 54.6385, lng: -5.8247 }, Bangor: { lat: 54.6531, lng: -5.6683 },
      Newtownards: { lat: 54.5915, lng: -5.693 }, Dundonald: { lat: 54.593, lng: -5.8034 }, Comber: { lat: 54.5497, lng: -5.7453 },
      Saintfield: { lat: 54.4594, lng: -5.8306 }, Lisburn: { lat: 54.5162, lng: -6.058 }, Hillsborough: { lat: 54.4627, lng: -6.0814 },
      Moira: { lat: 54.4806, lng: -6.2297 }, Lurgan: { lat: 54.4636, lng: -6.3347 }, Crumlin: { lat: 54.6211, lng: -6.2133 },
      Antrim: { lat: 54.7167, lng: -6.2083 }, Randalstown: { lat: 54.7494, lng: -6.3196 },
      Larne: { lat: 54.8517, lng: -5.8236 }, Donaghadee: { lat: 54.6417, lng: -5.5328 }, Dromore: { lat: 54.4135, lng: -6.15 },
      Ballynahinch: { lat: 54.4023, lng: -5.8977 }, Downpatrick: { lat: 54.3289, lng: -5.7151 }, Banbridge: { lat: 54.3487, lng: -6.2702 }, Portadown: { lat: 54.4237, lng: -6.4447 },
    };
    for (const name of GREATER_BELFAST_COVERS) assert.equal(corridorSideOf(TOWNS[name], DEFAULT_CORRIDOR_PILOT)?.side, "north", `${name} is on the Belfast side with every switch off`);
    for (const name of BELFAST_SIDE_EXCLUDES) assert.equal(corridorSideOf(TOWNS[name], DEFAULT_CORRIDOR_PILOT), null, `${name} is NOT in the pilot with every switch off`);
    // No optional switch duplicates a core area: each one genuinely adds a place.
    for (const t of DEFAULT_CORRIDOR_TOWNS) {
      assert.equal(t.enabled, false, `${t.name} off by default`);
      assert.equal(townCoverage(t).centreAlreadyCovered, false, `${t.name}'s centre is not already covered`);
      assert.ok(!["lisburn"].includes(t.id), "Lisburn is core, not a switch");
    }
    assert.deepEqual(DEFAULT_CORRIDOR_TOWNS.filter((t) => townCoverage(t).partlyCovered).map((t) => t.id), ["swords"], "only Swords touches a core area (Dublin Airport)");
    // Each switch, both directions, off and on.
    const swords = { lat: 53.4597, lng: -6.2181 };
    const swordsEdge = { lat: 53.4597 + 0.02, lng: -6.2181 }; // north Swords, outside the Dublin Airport circle
    assert.equal(inCorridorCore(swordsEdge), false);
    const centres: Record<string, { lat: number; lng: number }> = { banbridge: TOWNS.Banbridge, newry: P.newry, dundalk: P.dundalk, drogheda: { lat: 53.7179, lng: -6.3561 }, swords: swordsEdge };
    for (const t of DEFAULT_CORRIDOR_TOWNS) {
      const far = t.side === "north" ? P.dub : P.cityHall;
      const offS = normalizeCorridorPilot({});
      const onS = normalizeCorridorPilot({ towns: [{ id: t.id, enabled: true }] });
      for (const [a, b] of [[centres[t.id], far], [far, centres[t.id]]] as const) {
        assert.equal((corridorEligibility(a, b, offS) as { reason?: string }).reason, "outside_corridor", `${t.name} off: refused`);
        assert.equal(corridorEligibility(a, b, onS).eligible, true, `${t.name} on: allowed`);
      }
    }
    void swords;
    ok(`1c. Belfast side = Belfast, Greater Belfast (${GREATER_BELFAST_COVERS.length} named places incl. Lisburn), both airports; ${BELFAST_SIDE_EXCLUDES.join(", ")} excluded; every optional switch adds a place (only Swords touches Dublin Airport) and works both directions, off and on`);
  }

  // ── 1d. Premium dates and vehicles are explicit ────────────────────────────────────────────────
  {
    const rules = [
      { name: "New Year", enabled: true, rate: 1, direction: "all", venue: "", start: "2026-12-30T00:00", end: "2027-01-01T23:59", annual: true },
      { name: "City Hall normal price", enabled: true, rate: 0, direction: "from", venue: "Belfast City Hall", start: "2026-12-22T00:00", end: "2026-12-22T23:59", annual: false },
      { name: "Concert", enabled: true, rate: 0.25, direction: "from", venue: "Croke Park Stadium", start: "2027-08-18T00:00", end: "2027-08-19T03:00", annual: false },
    ];
    assert.equal(premiumDateRule({ specialDateFares: rules }, "2026-12-31", "10:00", P.cityHall.label, P.dub.label)?.name, "New Year");
    assert.equal(premiumDateRule({ specialDateFares: rules }, "2026-12-22", "10:00", P.cityHall.label, P.dub.label), null, "a 0% normal-price rule does not block");
    assert.equal(premiumDateRule({ specialDateFares: rules }, "2027-08-18", "23:00", "Croke Park Stadium, Dublin", P.cityHall.label)?.name, "Concert");
    assert.equal(premiumDateRule({ specialDateFares: rules }, "2027-08-18", "23:00", P.dub.label, P.cityHall.label), null, "the concert surcharge applies only from its venue");
    assert.equal(premiumDateRule({ specialDateFares: rules }, "2027-01-14", "10:00", P.cityHall.label, P.dub.label), null);
    // The owner's live surcharge settings (17 Dec 2026): ordinary 14% night / evening / weekend, Christmas 100% 24–27 Dec.
    const live = {
      specialDateFares: rules,
      evening: { enabled: true, surchargeRate: 0.14, startMinutes: 1080, endMinutes: 1320 },
      night: { enabled: true, surchargeRate: 0.14, startMinutes: 1320, endMinutes: 1080 },
      weekend: { enabled: true, surchargeRate: 0.14, days: [0, 6] },
      christmas: { enabled: true, surchargeRate: 1, startMonthDay: "12-24", endMonthDay: "12-27" },
    };
    for (const d of ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"]) assert.equal(premiumDateRule(live, d, "10:00", P.cityHall.label, P.dub.label)?.name, "Christmas", `${d}: Christmas surcharge excluded`);
    assert.equal(premiumDateRule(live, "2026-12-23", "10:00", P.cityHall.label, P.dub.label), null, "23 Dec: not Christmas");
    assert.equal(premiumDateRule(live, "2026-12-28", "10:00", P.cityHall.label, P.dub.label), null, "28 Dec: not Christmas");
    // Ordinary 14% surcharges are never premium dates: weekday daytime (night window), evening, Saturday, Sunday.
    for (const [d, t] of [["2027-01-14", "10:00"], ["2027-01-14", "19:30"], ["2027-01-16", "11:00"], ["2027-01-17", "23:30"]]) {
      assert.equal(premiumDateRule(live, d, t, P.cityHall.label, P.dub.label), null, `${d} ${t}: ordinary 14% surcharge stays eligible`);
    }
    assert.equal(premiumDateRule({ ...live, christmas: { ...live.christmas, enabled: false } }, "2026-12-25", "10:00", P.cityHall.label, P.dub.label), null, "Christmas surcharge switched off: not a premium date");
    const offers = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    assert.match(offers, /if \(vehicle !== "standard" && vehicle !== "estate"\) return \{ offer: null, reason: "vehicle" \}/, "Business Class and 7-seater never get pilot fares");
    // 18 Dec 2026 (owner, 20:47): surcharged dates are no longer excluded. premiumDateRule still names the surcharge
    // (reporting); the offer path never consults it, so no surcharge setting can stop or change an offer by itself.
    assert.doesNotMatch(offers, /reason: "premium_date"/, "a surcharged date is not a reason for no offer");
    assert.doesNotMatch(offers, /premium_check_failed|premiumDateRule\(ownerPricing/, "the offer path does not read the surcharge dates");
    assert.match(offers, /const fare = \{ normalFareGbp: shownTransferGbp\(r\), airportChargesGbp: r\.airportFixedCostsGbp, vehicle \}/, "priced from the fare the customer is shown, surcharge included");
    ok("1d. surcharge periods: premiumDateRule still names Christmas, New Year and event surcharges (reporting only); the offer path no longer excludes them and prices from the shown, surcharged fare. Vehicles: saloon and estate only");
  }

  // ── 2. Owner controls and the emergency stop ─────────────────────────────────────────────────
  {
    const { kv } = fakeKv();
    // The emergency stop is kept in the reservation ledger (17 Dec 2026), so the controls need it, as production has.
    const env = { TRACKING_STORE: kv, OWNER_ACCESS_KEY: "pilot-owner-key", BOOKING_RESERVATIONS: fakeNamespace().ns };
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
    // Without a ledger the stop cannot be verified, so the pilot is never reported as live.
    const unverified = (await handleOwnerCorridorPilot(new Request("https://w.invalid/owner/smart-journey/pilot", { headers: { "X-Owner-Key": "pilot-owner-key" } }), { TRACKING_STORE: kv, OWNER_ACCESS_KEY: "pilot-owner-key" } as never, "settings", { offersLive: async () => true })).body as { settings: { enabled: boolean }; pilotLive: boolean; offersLive: boolean; central: { verified: boolean } };
    assert.deepEqual([unverified.settings.enabled, unverified.pilotLive, unverified.offersLive, unverified.central.verified], [true, false, false, false], "a stop that cannot be verified counts as on");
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
    await kv.put(PILOT_KEY, JSON.stringify({ enabled: true, area: "belfast_dublin" }));
    const found = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.dub, "11:15"), deps(P.cityHall, P.dub));
    assert.ok(found.offer, `a Belfast → Dublin Airport passenger on the empty drive gets an offer (got ${found.reason})`);
    assert.ok(found.offer!.priceGbp < 267.8 && found.offer!.priceGbp >= 4, "below the normal fare");
    const newry = await findSmartJourneyOffer(env as never, await receipt(P.cityHall, P.newry, "18:15", { transferAmountGbp: 140, journeyFareGbp: 140, airportFixedCostsGbp: 0 }), deps(P.cityHall, P.newry));
    assert.deepEqual([newry.offer, newry.reason], [null, "outside_area:outside_corridor"], "Belfast → Newry fits an empty drive but is outside the Belfast–Dublin setting: normal quote only");
    // The report records the corridor offer (areas, prices, mileage; no customer details).
    const rep = (await handleOwnerCorridorPilot(new Request(`https://w.invalid/owner/smart-journey/pilot/report?from=${DAY}&to=${DAY}`, { headers: { "X-Owner-Key": OWNER_KEY } }), env as never, "report")).body as { report: { offersGenerated: number; byDirection: { southbound: { offers: number } } } };
    assert.equal(rep.report.offersGenerated, 1);
    assert.equal(rep.report.byDirection.southbound.offers, 1);
    // A paid booking of that offer is counted as accepted (looked up by its trip date), even among many others.
    for (let i = 0; i < 300; i++) await savePaidBookingRecord(kv as never, { paymentReference: `FILL-${i}`, checkoutId: `cs_f${i}`, amount: 50, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "05:00", pickupLabel: "x", dropoffLabel: "y" } as never);
    await savePaidBookingRecord(kv as never, { paymentReference: "PILOT-PAID-1", checkoutId: "cs_pp1", amount: found.offer!.priceGbp, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: "11:15", pickupLabel: P.cityHall.label, dropoffLabel: P.dub.label, smartJourney: { offerId: (await verifyOffer(found.offer!.token, SECRET, NOW.getTime()) as { claims: { id: string } }).claims.id, priceGbp: found.offer!.priceGbp } } as never);
    const rep2 = (await handleOwnerCorridorPilot(new Request(`https://w.invalid/owner/smart-journey/pilot/report?from=${DAY}&to=${DAY}`, { headers: { "X-Owner-Key": OWNER_KEY } }), env as never, "report")).body as { report: { acceptedBookings: number; additionalRevenueGbp: number; byDirection: { southbound: { accepted: number } } } };
    assert.deepEqual([rep2.report.acceptedBookings, rep2.report.byDirection.southbound.accepted, rep2.report.additionalRevenueGbp], [1, 1, found.offer!.priceGbp], "the paid pilot booking is counted, with its revenue");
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


  // ── 3d/3e. Between two jobs; withdrawal on amendment and reassignment with an open page; stop mid-payment ──
  {
    const scenario = async (tag: string) => {
      const { ns } = fakeNamespace();
      const { kv } = fakeKv();
      const SECRET = `pilot-secret-${tag}`;
      const OWNER_KEY = `pilot-owner-${tag}`;
      const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
      const roads: SjRouteProvider = async (a, b) => {
        const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
        return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
      };
      const owner = (method: string, path: string, body?: unknown) =>
        handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
      await owner("POST", "/owner/smart-journey/settings", { activated: true });
      // Two paid website bookings: Glengormley → Dublin Airport at 07:00, then City Hall → Glengormley at 15:00.
      // Between them the car drives Dublin Airport → City Hall empty (a between-commitments drive).
      const paid = (ref: string, time: string, from: typeof P.cityHall, to: typeof P.cityHall, minutes: number) => ({
        paymentReference: ref, checkoutId: `cs_${ref}`, amount: 100, currency: "GBP", status: "confirmed", tripDate: DAY, tripTime: time,
        pickupLabel: from.label, dropoffLabel: to.label, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng,
        routeDurationMinutes: minutes, vehicle: "Standard Saloon (1–4 passengers)", vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2,
      });
      const A = paid("PILOT-SRC-A", "07:00", P.glengormley, P.dub, 115);
      const B = paid("PILOT-SRC-B", "15:00", P.cityHall, P.glengormley, 20);
      for (const b of [A, B]) {
        await savePaidBookingRecord(kv as never, b as never);
        await confirmPaid(env as never, { booking: b as never, checkoutReference: b.checkoutId, paymentReference: b.paymentReference }, () => undefined);
      }
      // The owner waits near Dublin between the two jobs rather than driving home (his choice for this gap), so
      // the car's next drive is Dublin Airport → City Hall for the 15:00 job: a drive between two commitments.
      const choice = await owner("POST", "/owner/smart-journey/choices", { afterId: A.paymentReference, beforeId: B.paymentReference, choice: "stay" });
      assert.equal(choice.status, 200, JSON.stringify(choice.body));
      const diaryBody = (await owner("GET", `/owner/smart-journey/diary?from=${DAY}&to=${DAY}`)).body as { segments: Array<{ type: string; movement?: { kind: string } }> };
      assert.ok(diaryBody.segments.some((x) => x.movement?.kind === "between_bookings"), "the diary plans a drive between the two jobs (Dublin Airport → City Hall)");
      await setOffersSwitch(kv, true, NOW);
      await kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
      const receipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: P.dub.label, dropoffAddress: P.cityHall.label,
        vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: "11:00",
        returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 263.8, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 0,
        transferAmountGbp: 272.8, preserveBfsMinimumPence: false, distanceKm: 159, durationMinutes: 111 }, SECRET, NOW.getTime());
      const deps = { routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: P.dub.lat, lng: P.dub.lng }, dropoff: { lat: P.cityHall.lat, lng: P.cityHall.lng } }) };
      const found = await findSmartJourneyOffer(env as never, receipt, deps);
      assert.ok(found.offer, `${tag}: a Dublin Airport → Belfast passenger fits the drive between the two jobs (got ${found.reason})`);
      const v = await verifyOffer(found.offer!.token, SECRET, NOW.getTime());
      const c = (v as { claims: { opportunityId: string; sourceRefs: string[]; driverVersion: number; commitStartMs: number; commitEndMs: number; rideStartMs: number; rideEndMs: number } }).claims;
      // The customer opens the payment page: the time is held against an unpaid Stripe page.
      const pageId = `cs_test_pilot_${tag}`;
      const held = await reserveForCheckout(env as never, {
        booking: { paymentReference: `SJ-${tag}`, checkoutId: pageId, tripDate: DAY, tripTime: "11:00", pickupLabel: P.dub.label, dropoffLabel: P.cityHall.label, routeDurationMinutes: 111, vehicle: "Standard Saloon (1–4 passengers)" } as never,
        reference: pageId, channel: "smart-journey",
        smartJourney: { opportunityId: c.opportunityId, sourceRefs: c.sourceRefs, ifDriverVersion: c.driverVersion },
        interval: { startMs: c.commitStartMs ?? c.rideStartMs, endMs: c.commitEndMs ?? c.rideEndMs },
      }, () => undefined);
      assert.ok(held.ok, `${tag}: the open page holds the time`);
      // The Stripe page is created and attached to the hold, as the real checkout does.
      await attachCheckout(env as never, held as never, pageId, NOW.getTime() + 30 * 60_000, () => undefined);
      const ledger = reservationLedger(ns);
      const stageOf = async () => (await ledger.list(NOW.getTime() - 86_400_000, NOW.getTime() + 30 * 86_400_000)).reservations.find((r) => r.checkoutId === pageId)?.stage;
      assert.equal(await stageOf(), "held");
      const reopen = () => reserveForCheckout(env as never, {
        booking: { paymentReference: `SJ-${tag}-2`, tripDate: DAY, tripTime: "11:00", pickupLabel: P.dub.label, dropoffLabel: P.cityHall.label, routeDurationMinutes: 111, vehicle: "Standard Saloon (1–4 passengers)" } as never,
        reference: `${pageId}_again`, channel: "smart-journey",
        smartJourney: { opportunityId: c.opportunityId, sourceRefs: c.sourceRefs, ifDriverVersion: c.driverVersion },
        interval: { startMs: c.commitStartMs ?? c.rideStartMs, endMs: c.commitEndMs ?? c.rideEndMs },
      }, () => undefined);
      return { env, kv, A, B, c, pageId, ledger, stageOf, reopen, receipt, deps, found, claimsReceipt: async () => ((await (await import("../workers/addresses/src/quote-receipt")).verifyQuoteReceipt(receipt, SECRET, NOW.getTime())) as { claims: QuoteReceiptClaims }).claims };
    };

    // 3d. Fit between two jobs (the drive from the first job's drop-off to the second job's pickup).
    const s1 = await scenario("between");
    assert.ok(s1.c.sourceRefs.length >= 1, "the offer names the jobs it rests on");
    ok("3d. a fit between two existing jobs (Dublin Airport → Belfast between a 07:00 drop-off and a 15:00 pickup) is offered and its page holds the time");

    // 3e-i. The first job is amended (later pickup): the unpaid offer is withdrawn and its open page closed.
    {
      const s = await scenario("amend");
      const logs: string[] = [];
      const moved = { ...s.A, tripTime: "07:45" };
      const sum = await bookingChanged(s.env as never, s.A as never, moved as never, (m) => logs.push(m));
      assert.ok(sum.offersWithdrawn >= 1, `amendment withdrew the unpaid offer (${JSON.stringify(sum)})`);
      assert.equal(await s.stageOf(), "invalidated", "the open page no longer holds the time");
      assert.ok(logs.some((m) => m.includes(s.pageId)), "the open Stripe page is closed (expire attempted)");
      // Re-opening the old offer link: the checkout must reserve again, and the ledger refuses (the diary has
      // changed since the offer was made), so no new payment page is created.
      const again = await s.reopen();
      assert.deepEqual([again.ok, (again as { code?: string }).code], [false, "offer_changed"], "the old offer link cannot start a new payment");
    }
    // 3e-ii. The first job is reassigned to another driver: the same.
    {
      const s = await scenario("reassign");
      const logs: string[] = [];
      await driverAssigned(s.env as never, s.A as never, "outbound", "Other Driver", (m) => logs.push(m));
      assert.equal(await s.stageOf(), "invalidated", "reassignment withdrew the unpaid offer");
      assert.ok(logs.some((m) => m.includes(s.pageId)), "and closed its open page");
      assert.equal((await s.reopen()).ok, false, "the old link cannot start a new payment");
    }
    // 3e-iii. Cancellation of the second job, same rule.
    {
      const s = await scenario("cancel");
      const sum = await bookingChanged(s.env as never, s.B as never, { ...s.B, status: "cancelled" } as never, () => undefined);
      assert.ok(sum.offersWithdrawn >= 1);
      assert.equal(await s.stageOf(), "invalidated");
      assert.equal((await s.reopen()).ok, false, "the old link cannot start a new payment");
    }
    ok("3e. the source job amended, reassigned or cancelled: the unpaid offer is withdrawn, its already-open payment page is closed, and the old link cannot pay");

    // 3f. Emergency stop with existing links and a payment already in progress.
    {
      const s = await scenario("stop");
      const OWNER_KEY = "pilot-owner-stop";
      // A second customer has an offer link but has not opened the page yet.
      const stop = await handleOwnerCorridorPilot(new Request("https://w.invalid/owner/smart-journey/pilot/stop", { method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: "{}" }), s.env as never, "stop");
      assert.equal(stop.status, 200);
      const link = await decideSmartJourneyCheckout(s.env as never, { token: s.found.offer!.token, receipt: await s.claimsReceipt(), nowMs: NOW.getTime() });
      assert.deepEqual([link.ok, (link as { reason?: string }).reason], [false, "pilot_stopped"], "an existing offer link cannot start a payment after the stop");
      // The customer who was already paying finishes: the payment is honoured and the time stays theirs.
      const paidRes = await confirmPaid(s.env as never, { booking: { paymentReference: "SJ-stop", checkoutId: s.pageId, tripDate: DAY, tripTime: "11:00", pickupLabel: P.dub.label, dropoffLabel: P.cityHall.label, routeDurationMinutes: 111, vehicle: "Standard Saloon (1–4 passengers)" } as never, checkoutReference: s.pageId, paymentReference: "SJ-stop" }, () => undefined);
      assert.equal(paidRes.confirmed, 1, "a payment already in progress is honoured, never refused");
      assert.equal(await s.stageOf(), "confirmed");
      ok("3f. emergency stop: existing offer links can't start a payment; a payment already in progress is honoured and keeps its time");
    }

    // 3g. Surcharge periods (owner decision, 18 Dec 2026, 20:47): the engine makes Smart Journey fares on every
    // surcharged date, worked out from the normal fare the customer is shown, surcharge included, with every
    // safeguard still applied. The surcharge itself comes from the normal quote (the signed receipt); nothing here
    // reads or changes a surcharge setting. The receipts here are made by hand with ILLUSTRATIVE rates: this shows the
    // engine prices from whatever surcharged fare the receipt carries. That the real quote engine's receipt carries
    // each surcharge, and that moved pickups keep their fare period, is checked end to end in
    // check-smart-journey-surcharge-periods.ts.
    {
      const offerOn = async (tag: string, day: string, journeyFareGbp: number, override?: Record<string, number>) => {
        const { ns } = fakeNamespace();
        const { kv, data } = fakeKv();
        const SECRET = `pilot-secret-${tag}`;
        const OWNER_KEY = `pilot-owner-${tag}`;
        const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
        const roads: SjRouteProvider = async (a, b) => {
          const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
          return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
        };
        const owner = (method: string, path: string, body?: unknown) =>
          handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
        await owner("POST", "/owner/smart-journey/settings", { activated: true });
        const paidOn = (ref: string, time: string, from: typeof P.cityHall, to: typeof P.cityHall, minutes: number) => ({
          paymentReference: ref, checkoutId: `cs_${ref}`, amount: 100, currency: "GBP", status: "confirmed", tripDate: day, tripTime: time,
          pickupLabel: from.label, dropoffLabel: to.label, pickupLat: from.lat, pickupLng: from.lng, dropoffLat: to.lat, dropoffLng: to.lng,
          routeDurationMinutes: minutes, vehicle: "Standard Saloon (1–4 passengers)", vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2,
        });
        const A = paidOn(`${tag}-A`, "07:00", P.glengormley, P.dub, 115);
        const B = paidOn(`${tag}-B`, "15:00", P.cityHall, P.glengormley, 20);
        for (const b of [A, B]) {
          await savePaidBookingRecord(kv as never, b as never);
          await confirmPaid(env as never, { booking: b as never, checkoutReference: b.checkoutId, paymentReference: b.paymentReference }, () => undefined);
        }
        await owner("POST", "/owner/smart-journey/choices", { afterId: A.paymentReference, beforeId: B.paymentReference, choice: "stay" });
        await setOffersSwitch(kv, true, NOW);
        await kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
        const transferAmountGbp = Math.round((journeyFareGbp + 9) * 100) / 100;
        const receipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: P.dub.label, dropoffAddress: P.cityHall.label,
          vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: day, outboundTime: "11:00",
          returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp, airportFixedCostsGbp: 9, nightWeekendSurchargeGbp: 0,
          transferAmountGbp, preserveBfsMinimumPence: false, distanceKm: 159, durationMinutes: 111 }, SECRET, NOW.getTime());
        const deps = { routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: P.dub.lat, lng: P.dub.lng }, dropoff: { lat: P.cityHall.lat, lng: P.cityHall.lng } }) };
        const first = await findSmartJourneyOffer(env as never, receipt, deps);
        /** The pilot report record of an offer: its extra miles and contribution (no customer details). */
        const recordOf = (offerId: string) => {
          const key = [...data.keys()].find((k) => k.startsWith("smart-journey:pilot:offer:") && k.endsWith(`:${offerId}`));
          assert.ok(key, "the offer is in the pilot report");
          return JSON.parse(data.get(key)!) as { extraMiles: number; contributionGbp: number };
        };
        if (!override || !first.offer) return { found: first, transferAmountGbp, recordOf };
        // The owner's own price for this drive ("Set a price for this drive" on the Pricing tab), then the customer asks again.
        const { claims } = (await verifyOffer(first.offer.token, SECRET, NOW.getTime())) as { ok: true; claims: { driveKey: string } };
        const saved = await owner("POST", "/owner/smart-journey/pricing", { override: { driveKey: claims.driveKey, ...override } });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        return { found: await findSmartJourneyOffer(env as never, receipt, deps), transferAmountGbp, recordOf };
      };
      const BASE = 263.8; // the corridor fare with no surcharge (as in the scenarios above)
      const nextDate = (md: string) => {
        const year = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(NOW).slice(0, 4));
        // Three years, not two: in the last two days of December the next 1 January is too close and the one
        // after it is two calendar years on. With two years this threw "01-01" from 30 Dec (midday) to 31 Dec.
        for (const y of [year, year + 1, year + 2]) {
          const d = `${y}-${md}`;
          if (Date.parse(`${d}T12:00:00Z`) - NOW.getTime() > 2 * 86_400_000) return d;
        }
        throw new Error(md);
      };
      // Representative surcharges: the Christmas period (17%, 14–31 Dec), the festive days and St Patrick's Day (50%),
      // a 100% day, an event night (25%) and the ordinary 14%. The engine starts from whatever the quote charged.
      const cases: Array<[string, string, number]> = [
        ["Christmas Eve", nextDate("12-24"), 0.5],
        ["Christmas Day", nextDate("12-25"), 1],
        ["Boxing Day", nextDate("12-26"), 0.5],
        ["Christmas period, 29 Dec", nextDate("12-29"), 0.17],
        ["Christmas period, 30 Dec", nextDate("12-30"), 0.17],
        ["New Year's Eve", nextDate("12-31"), 0.5],
        ["New Year's Day", nextDate("01-01"), 0.5],
        ["St Patrick's Day", nextDate("03-17"), 0.5],
        ["Early May bank holiday", nextDate("05-03"), 0.14],
        ["an event night", DAY, 0.25],
        ["no surcharge", DAY, 0],
      ];
      const prices: Array<{ name: string; rate: number; normal: number; price: number; saving: number }> = [];
      for (const [name, day, rate] of cases) {
        const { found, transferAmountGbp } = await offerOn(`sur-${prices.length}`, day, Math.round(BASE * (1 + rate) * 100) / 100);
        assert.ok(found.offer, `${name} (${day}, +${Math.round(rate * 100)}%): a Smart Journey fare is offered (got ${found.reason})`);
        const v = (await verifyOffer(found.offer!.token, `pilot-secret-sur-${prices.length}`, NOW.getTime())) as { ok: boolean; claims: { priceGbp: number; normalFareGbp: number; savingGbp: number; pickupDate: string } };
        assert.ok(v.ok);
        const c = v.claims;
        assert.equal(c.pickupDate, day);
        assert.equal(c.normalFareGbp, Math.round(transferAmountGbp), `${name}: the starting fare is the shown fare, surcharge included`);
        const S = DEFAULT_SJ_PRICING_SETTINGS;
        assert.ok(c.priceGbp < c.normalFareGbp && c.savingGbp >= S.minimumSavingGbp, `${name}: a real saving, at least the minimum`);
        assert.ok(c.priceGbp >= S.minimumFareGbp.standard, `${name}: never under the vehicle minimum`);
        // Exact (review of #1244, round 2): the price is never below the maximum-discount floor itself, not even by pence.
        const maxDiscountFloorGbp = 9 + (c.normalFareGbp - 9) * (1 - S.maxDiscountPercent / 100);
        assert.ok(c.priceGbp >= maxDiscountFloorGbp - 1e-9, `${name}: never past the maximum discount; airport charges are never discounted`);
        prices.push({ name, rate, normal: c.normalFareGbp, price: c.priceGbp, saving: c.savingGbp });
      }
      // The fare moves with the surcharge: a higher surcharge never gives a lower Smart Journey fare.
      const sorted = [...prices].sort((a, b) => a.rate - b.rate);
      for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].price >= sorted[i - 1].price, `${sorted[i].name} (+${sorted[i].rate * 100}%) is not cheaper than ${sorted[i - 1].name} (+${sorted[i - 1].rate * 100}%)`);
      // The maximum discount is what limits the fare (review of #1244, round 3). At the default discounts (20% for a full
      // route, 10% partial) the 30% maximum never binds, so every case above would pass without it. Here the owner's own
      // price for the drive asks for more than the maximum: a fixed fare far below 30% off, and a 45% discount. On
      // Christmas Day (+100%) each is raised to exactly the maximum-discount floor (whole pounds; airport charges never
      // discounted), well above the vehicle minimum and the minimum contribution, so the maximum discount is what sets it.
      const maxDiscountCases = [["a fixed fare far below 30% off", { fixedFareGbp: 100 }], ["a 45% discount", { discountPercent: 45 }]] as const;
      for (const [i, [label, override]] of maxDiscountCases.entries()) {
        const tag = `sur-max-${i}`;
        const { found, recordOf } = await offerOn(tag, nextDate("12-25"), Math.round(BASE * 2 * 100) / 100, override);
        assert.ok(found.offer, `${label}: a Smart Journey fare is offered (got ${found.reason})`);
        const c = ((await verifyOffer(found.offer!.token, `pilot-secret-${tag}`, NOW.getTime())) as { claims: { id: string; priceGbp: number; normalFareGbp: number } }).claims;
        const S = DEFAULT_SJ_PRICING_SETTINGS;
        const maxDiscountFloorGbp = 9 + (c.normalFareGbp - 9) * (1 - S.maxDiscountPercent / 100);
        assert.equal(c.priceGbp, Math.ceil(maxDiscountFloorGbp - 1e-9), `${label}: raised to exactly the 30% maximum-discount floor, in whole pounds`);
        if ("fixedFareGbp" in override) assert.ok(override.fixedFareGbp < maxDiscountFloorGbp, `${label}: asks for less than the floor`);
        const record = recordOf(c.id);
        const contributionFloorGbp = (record.extraMiles * S.runningCostPerMileGbp.standard + 9 + S.cardFeeFixedGbp + S.minimumContributionGbp) / (1 - S.cardFeePercent / 100);
        assert.ok(maxDiscountFloorGbp > Math.max(S.minimumFareGbp.standard, contributionFloorGbp) + 1, `${label}: the maximum discount, not the vehicle minimum or the minimum contribution, sets the fare`);
        assert.ok(record.contributionGbp >= S.minimumContributionGbp, `${label}: the minimum contribution is kept`);
      }
      // Short journeys keep every floor with a surcharge too (the floors bind there, as on any day).
      const match = { rating: "good", matchType: "full_route", extraMiles: 2, discountEligible: true, provisional: false, routesVerified: true } as never;
      const short = (normalFareGbp: number) => priceSmartJourneyLeg({ settings: DEFAULT_SJ_PRICING_SETTINGS, match, fare: { normalFareGbp, airportChargesGbp: 0, vehicle: "standard" } });
      for (const fare of [30, 44, 50, 60, 70]) {
        const o = short(fare) as { offer: boolean; priceGbp?: number; savingGbp?: number };
        if (o.offer) {
          assert.ok(o.priceGbp! >= DEFAULT_SJ_PRICING_SETTINGS.minimumFareGbp.standard && o.savingGbp! >= DEFAULT_SJ_PRICING_SETTINGS.minimumSavingGbp, `£${fare}: floors kept`);
        }
      }
      ok("3g. surcharge periods: a Smart Journey fare on Christmas Eve, Christmas Day, Boxing Day, 29–30 Dec, New Year's Eve and Day, St Patrick's Day, a bank holiday and an event night, priced from the surcharged fare; it rises with the surcharge and keeps every minimum, the maximum discount and the minimum saving. Where the owner's own price for a drive asks for more than 30% off (a low fixed fare or a 45% discount), the 30% maximum discount is what sets the fare");
    }
  }

  // ── 3h. Airport-to-airport pickups follow the airport-collection rules (review of #1244, rounds 2 and 3) ──────
  // Belfast International → Dublin Airport: the time asked for is the flight's landing time at Belfast International.
  // The collection is never before the landing, and the booking keeps the landing time, as for any other airport
  // collection. Round 3: the passenger may have a flight to catch at Dublin Airport, so the collection stays at the
  // landing time itself, as with a normal booking, and is never moved later (the 60-minute airport wait is still
  // reserved on top). Any later move would leave less time for that flight than the normal fare does.
  {
    const roads: SjRouteProvider = async (a, b) => {
      const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
      return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
    };
    const a2a = async (tag: string, flexMinutes: number, driveAt: string) => {
      const { ns } = fakeNamespace();
      const { kv } = fakeKv();
      const SECRET = `pilot-secret-${tag}`;
      const OWNER_KEY = `pilot-owner-${tag}`;
      const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
      const owner = (method: string, path: string, body?: unknown) =>
        handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
      await owner("POST", "/owner/smart-journey/settings", { activated: true, settings: { emptyDriveFlexMinutes: flexMinutes } });
      // The owner drives Belfast International → Dublin Airport empty anyway.
      assert.equal((await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty to Dublin Airport", date: DAY, time: driveAt, from: P.bfs, to: P.dub })).status, 201);
      await setOffersSwitch(kv, true, NOW);
      await kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
      // Illustrative fare (hand-made receipt); the passenger's flight lands at Belfast International at 11:00.
      const receipt = await signQuoteReceipt({ pricingVersion: 1, pickupPlaceId: "p1", dropoffPlaceId: "p2", pickupAddress: P.bfs.label, dropoffAddress: P.dub.label,
        vehicleType: "Standard Saloon (1–4 passengers)", passengers: 2, suitcases: 2, outboundDate: DAY, outboundTime: "11:00",
        returnJourney: false, returnDate: "", returnTime: "", journeyFareGbp: 230, airportFixedCostsGbp: 14, nightWeekendSurchargeGbp: 0,
        transferAmountGbp: 244, preserveBfsMinimumPence: false, distanceKm: 175, durationMinutes: 115 }, SECRET, NOW.getTime());
      const found = await findSmartJourneyOffer(env as never, receipt, { routes: roads, now: () => NOW, locate: async () => ({ pickup: { lat: P.bfs.lat, lng: P.bfs.lng }, dropoff: { lat: P.dub.lat, lng: P.dub.lng } }) });
      const { verifyQuoteReceipt } = await import("../workers/addresses/src/quote-receipt");
      const rc = (await verifyQuoteReceipt(receipt, SECRET, NOW.getTime()) as { ok: true; claims: QuoteReceiptClaims }).claims;
      /** The owner's "What would a customer pay?" for the same journey and fare, sent with the given type and places. */
      const preview = async (type: string, places: { from: object; to: object } = { from: { ...P.bfs, airportCode: "BFS" }, to: { ...P.dub, airportCode: "DUB" } }) => {
        const res = await owner("POST", "/owner/smart-journey/pricing/preview", { ...places, date: DAY, time: "11:00", type, normalFareGbp: shownTransferGbp(rc), airportChargesGbp: rc.airportFixedCostsGbp });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body as { enquiryType?: string; offer: { priceGbp: number; pickupMs: number | null } | null; reason: string | null };
      };
      return { env, found, rc, SECRET, preview, owner };
    };
    const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

    // An empty drive leaving Belfast International at 09:30, which may run up to an hour later (review of #1244, round 3:
    // a case the old rule really did offer before the landing). Matched as an ordinary pickup, as airport to airport was
    // before round 2, it fits at 10:30, 30 minutes before the flight lands, a move still rated Good, and no airport wait
    // is reserved. As an airport collection the passenger is never collected before the landing, and the drive cannot
    // collect at 11:00 and still carry the airport wait: no offer.
    const early = await a2a("a2a-early", 60, "09:30");
    assert.ok(!early.found.offer || minutesOf(early.found.offer.pickupTime) >= 11 * 60, `never collected before the 11:00 landing (offered ${early.found.offer?.pickupTime})`);
    assert.deepEqual([early.found.offer, early.found.reason], [null, "no_fit"], "the only fits are before the landing: no offer, normal quote only");
    assert.equal((await early.preview("standard")).offer, null, "the owner's preview agrees: no Smart Journey fare");
    // An empty drive leaving at 10:40 that may run an hour later: with the airport wait reserved it can carry the
    // passenger only if collected at 10:40, 20 minutes before the flight lands (a move still rated Good). Never before the
    // landing: no offer. (This is the case that fails if collections before the landing were ever allowed.)
    const before = await a2a("a2a-before", 60, "10:40");
    assert.ok(!before.found.offer || minutesOf(before.found.offer.pickupTime) >= 11 * 60, `never collected before the 11:00 landing (offered ${before.found.offer?.pickupTime})`);
    assert.deepEqual([before.found.offer, before.found.reason], [null, "no_fit"], "the only fit is before the landing: no offer, normal quote only");

    // An empty drive leaving Belfast International at 11:20 that may run up to an hour later. The round 2 rule collected
    // the passenger at 11:20, 20 minutes after the landing, with the 60-minute wait on top: up to 20 minutes later at
    // Dublin Airport than a normal booking for that flight. Airport to airport the collection never moves later: no offer.
    const later = await a2a("a2a-later", 60, "11:20");
    assert.ok(!later.found.offer || later.found.offer.pickupTime === "11:00", `airport to airport, never collected after the 11:00 landing (offered ${later.found.offer?.pickupTime})`);
    assert.deepEqual([later.found.offer, later.found.reason], [null, "no_fit"], "the only fit is after the landing: no offer, normal quote only");
    assert.equal((await later.preview("standard")).offer, null, "the owner's preview agrees: no Smart Journey fare");
    // The owner's own "Check an enquiry" tool follows the same rule (the shared matcher) and says why.
    const checked = (await later.owner("POST", "/owner/smart-journey/check", { from: { ...P.bfs, airportCode: "BFS" }, to: { ...P.dub, airportCode: "DUB" }, date: DAY, time: "11:00", type: "airport_collection" })).body as { result: { matches: Array<{ pickupMs: number | null }>; screenedOut: unknown[] } };
    assert.ok(checked.result.matches.length + checked.result.screenedOut.length > 0, "Check an enquiry looks at the drive");
    assert.ok(checked.result.matches.every((m) => m.pickupMs === null), "and suggests no collection after the landing either");

    // An empty drive leaving Belfast International at 11:00 that may run up to 90 minutes later: collected at the landing
    // time itself, the airport wait reserved, the booking at the landing time.
    const atLanding = await a2a("a2a-at-landing", 90, "11:00");
    assert.ok(atLanding.found.offer, `a collection at the landing is offered (got ${atLanding.found.reason})`);
    assert.equal(atLanding.found.offer!.airportCollection, true, "offered as an airport collection");
    assert.deepEqual([atLanding.found.offer!.pickupTime, atLanding.found.offer!.timeChanged], ["11:00", false], "collected at the landing time itself");
    const lc = (await verifyOffer(atLanding.found.offer!.token, atLanding.SECRET, NOW.getTime()) as { ok: true; claims: { type: string; rideStartMs: number; rideEndMs: number } }).claims;
    assert.equal(lc.type, "airport_collection");
    assert.ok((lc.rideEndMs - lc.rideStartMs) / 60_000 >= 60 + (await roads(P.bfs, P.dub)).minutes, "the reservation covers the 60-minute airport wait plus the drive");
    const paidA2a = await decideSmartJourneyCheckout(atLanding.env as never, { token: atLanding.found.offer!.token, receipt: atLanding.rc, nowMs: NOW.getTime() });
    assert.ok(paidA2a.ok, `checkout accepted (${(paidA2a as { reason?: string }).reason})`);
    const ok3h = paidA2a as Extract<typeof paidA2a, { ok: true }>;
    assert.deepEqual([ok3h.tripDate, ok3h.tripTime], [DAY, "11:00"], "the booking keeps the flight's landing time");
    assert.equal(ok3h.fields.collectionTime, "11:00", "and the collection time is the landing time");
    ok("3h. airport-to-airport (Belfast International → Dublin Airport) follows the airport-collection rules: never collected before the landing, and (round 3) never after it either, to protect a flight from Dublin Airport: a drive that could only collect at 11:20 gets no offer (customers, the owner's preview and Check an enquiry agree); a drive at 11:00 is offered at the 11:00 landing, keeps it on the booking and reserves the airport wait");

    // 3i. The owner's preview reads a journey exactly as customers are matched (review of #1244, round 3). "What would a
    // customer pay?" used the type the dashboard sent, and the dashboard sent "standard" for airport to airport. Landing
    // 11:00 at Belfast International, the owner's empty drive to Dublin Airport at 10:40, which may run an hour later: as
    // an ordinary pickup it fits at 11:00, but customers are matched as an airport collection (the 60-minute airport wait
    // reserved), which does not fit. The preview must agree with customers whatever type it is sent, for airports picked
    // from the dashboard's airport buttons or found by address search.
    const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
    const noFit = await a2a("a2a-preview-nofit", 60, "10:40");
    assert.deepEqual([noFit.found.offer, noFit.found.reason], [null, "no_fit"], "customers: no offer");
    const searched = { from: { label: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", lat: P.bfs.lat, lng: P.bfs.lng }, to: { label: "Dublin Airport, Co. Dublin, Ireland", lat: P.dub.lat, lng: P.dub.lng } };
    for (const [how, places] of [["airport buttons", undefined], ["address search", searched]] as const) {
      for (const sent of ["standard", "airport_collection", "airport_dropoff"]) {
        const p = await noFit.preview(sent, places);
        assert.equal(p.offer, null, `${how}, sent ${sent}: the preview shows no Smart Journey fare, as customers get none (it showed one at ${p.offer?.pickupMs ? hhmm(p.offer.pickupMs) : "?"})`);
        assert.equal(p.enquiryType, "airport_collection", `${how}, sent ${sent}: the preview reads it as an airport collection, as for customers`);
      }
    }
    // Where customers do get an offer, the preview shows the same fare at the same collection time.
    const fits = await a2a("a2a-preview-fits", 90, "11:00");
    assert.ok(fits.found.offer, `customers are offered a fare (got ${fits.found.reason})`);
    const same = await fits.preview("standard");
    assert.equal(same.enquiryType, "airport_collection");
    assert.ok(same.offer, `the preview shows a fare (${same.reason})`);
    assert.equal(same.offer!.priceGbp, fits.found.offer!.priceGbp, "the preview shows the price customers are offered");
    assert.equal(hhmm(same.offer!.pickupMs!), fits.found.offer!.pickupTime, "at the collection time customers are offered");
    // The dashboard sends airport to airport as an airport collection too, and labels its time as the landing time.
    const panel = readFileSync("src/components/OwnerSmartJourneyPanel.tsx", "utf8");
    assert.match(panel, /function journeyType\([^)]*\): SjEnquiryType \{\s*return pickupAirport \? "airport_collection" : dropoffAirport \? "airport_dropoff" : "standard";/, "a pickup at an airport is a collection, airport to airport included");
    assert.match(panel, /setType\(journeyType\(from\?\.airportCode, to\?\.airportCode\)\)/, "Check an enquiry uses that rule");
    assert.match(panel, /const type = journeyType\(airportByName\(from\), airportByName\(to\)\);/, "What would a customer pay? uses it, reading airports by name as customer offers do");
    assert.doesNotMatch(panel, /airportCode && !to\?\.airportCode/, "no type rule leaves airport to airport as an ordinary pickup");
    assert.match(panel, /type === "airport_collection" \? "Flight landing time" : "Pickup time"/, "an airport collection's time is labelled as the flight landing time");
    ok("3i. the owner's preview reads airport to airport as an airport collection, as customers are matched, whatever type the dashboard sends: no fare where customers get none (drive 10:40, flex 60), the same fare and collection time where they get one; the dashboard sends and labels it the same way");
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
    assert.match(offers, /if \(c\.corridor !== "belfast-dublin" && c\.corridor !== "service-area"\) return gone\("not_pilot"\)/, "only offers made under the area rules can be paid");
    assert.match(offers, /if \(c\.corridor === "service-area" && pilot\.area !== "service"\) return gone\("outside_area"\)/, "a whole-area offer is refused once the owner narrows the area");
    assert.match(offers, /if \(!corridorPilotLive\(pilot\)\) return gone\("pilot_stopped"\)/, "every Smart Journey fare stops with the switch or the emergency stop");
    assert.match(offers, /offersAllowedHere[\s\S]*reservationsMode\(env\) === "enforce"/, "offers still require enforced reservations");
    const live = readFileSync("workers/addresses/wrangler.toml", "utf8");
    const liveOffers = [...live.matchAll(/^[ \t]*SMART_JOURNEY_OFFERS[ \t]*=[ \t]*(.*)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(liveOffers, ['"1"'], "production allows fares once (only merged with Colin's approval); the owner's area setting and switches still decide where and when");
    // The pricing engine is unchanged: floors still apply on corridor fares.
    const priced = priceSmartJourneyLeg({ settings: DEFAULT_SJ_PRICING_SETTINGS, match: { rating: "good", matchType: "full_route", extraMiles: 3, discountEligible: true, provisional: false, routesVerified: true }, fare: { normalFareGbp: 267.8, airportChargesGbp: 4, vehicle: "standard" } });
    assert.ok(priced.offer && priced.priceGbp >= 4 + 263.8 * 0.7, "never more than the 30% maximum discount; airport charges never discounted");
    ok("5. wiring: corridor checked first, return journeys unchanged, only pilot offers payable, offers still need enforcement, production offers allowed for the pilot only, pricing floors unchanged");
  }

  console.log(`\nAll Belfast–Dublin pilot checks passed (${passed}). Fictional journeys only; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
