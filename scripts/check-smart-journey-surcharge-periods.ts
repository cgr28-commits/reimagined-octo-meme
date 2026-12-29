/**
 * Smart Journey fares in surcharge periods, end to end (independent review of #1244, 18–19 Dec 2026).
 *
 * Every offer here starts from a receipt the REAL quote engine priced (calculateAuthoritativeWebsiteQuote, with the
 * Dublin tolls the Worker adds to address-to-address journeys and the drive-to-pickup charge measured by the Worker's
 * own resolver) and signed exactly as the quote tool signs it (signQuoteReceipt), then goes through the real offer
 * engine (findSmartJourneyOffer), the real owner-pricing loader and the real reservation ledger. The drive-to-pickup
 * charge is switched on at its default rates, because the Worker signs quote receipts only when it (or profitability
 * protection, or the Derry corridor) is on, so these receipts have the shape of the ones the Worker signs. Owner-pricing
 * defaults plus fictional test rules and switches only (never live settings); fictional journeys; stand-in roads; no
 * network; no fare amounts are printed.
 *
 *   1. Surcharge periods: Christmas period (29 and 30 Dec), New Year, St Patrick's Day, an event-venue pickup, night,
 *      weekend, and an airport collection on New Year's Day: the offer starts from the engine's surcharged fare and
 *      keeps every floor (vehicle minimum, minimum contribution, maximum discount, minimum saving; airport charges
 *      never discounted), and it rises with the surcharge. Where the owner's own price for a drive asks for more than
 *      the maximum discount, that maximum is exactly what sets the fare.
 *   2. Moved pickups: a pickup the match moves into another surcharge or toll period is never offered (review cases
 *      A and B); a move inside the same period still is; airport collections keep the landing time they were priced at.
 *   3. Out-of-date receipts: no offer unless the receipt comes from the owner's pricing as it is now; (3b) the
 *      checkout pays an offer only with the receipt fare and pricing version it was worked out from; and (3c) only at
 *      the Smart Journey prices it was worked out from (price settings, per-drive prices, the pilot's extra costs).
 *   4. No stacking: never with a return-offer link (the return-offer page's offer request, the offer and the
 *      checkout; a stray link on any other page is ignored) or an Empty Run special price.
 *
 * Run: npx tsx scripts/check-smart-journey-surcharge-periods.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BookingReservations } from "../workers/addresses/src/booking-reservations-do";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import { signQuoteReceipt, verifyQuoteReceipt, type QuoteReceiptClaims } from "../workers/addresses/src/quote-receipt";
import { decideSmartJourneyCheckout, findSmartJourneyOffer, movedPickupKeepsFare, setOffersSwitch, shownTransferGbp, signOffer, verifyOffer, type SjOfferClaims, type SjOfferRequest } from "../workers/addresses/src/smart-journey-offers";
import { handleOwnerSmartJourney, SJ_PRICING_KEY } from "../workers/addresses/src/smart-journey-handlers";
import { PILOT_KEY } from "../workers/addresses/src/smart-journey-pilot";
import { loadOwnerPricingOrDefault } from "../workers/addresses/src/owner-pricing-handlers";
import { ownerPricingDefaults } from "../workers/addresses/src/owner-pricing-store";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import { defaultProfitabilitySettings, isPositioningChargeActive, isProfitabilityProtectionActive } from "../src/lib/owner-profitability-settings";
import { resolvePositioningChargeGbp } from "../workers/addresses/src/positioning-charge";
import { normalizeDerryCorridor } from "../shared/corridor-fares";
import { resolveDublinTollAllowance } from "../shared/dublin-tolls";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import type { SpecialDateFare } from "../shared/special-date-fares";
import { DEFAULT_SJ_PRICING_SETTINGS } from "../shared/smart-journey-pricing";
import { normalizeCorridorPilot } from "../shared/smart-journey-corridor";
import { matchServedAirportCode } from "../shared/served-airports";
import { buildEmptyRunPriceSnapshot } from "../shared/empty-run-record";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

// ── Stand-ins (as in check-smart-journey-pilot.ts) ─────────────────────────────────────────────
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
  };
}

/** A KV stand-in. `failing` makes reads of those keys throw (a store that can't be read). */
function fakeKv() {
  const data = new Map<string, string>();
  const failing = new Set<string>();
  return {
    data,
    failing,
    kv: {
      async get(key: string, type?: string) {
        if (failing.has(key)) throw new Error("store unavailable");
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

type Place = { label: string; lat: number; lng: number };
const P = {
  cityHall: { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 },
  glengormley: { label: "Glengormley, Newtownabbey BT36", lat: 54.6825, lng: -5.9522 },
  collegeGreen: { label: "College Green, Dublin 2, D02 PN40, Ireland", lat: 53.3438, lng: -6.2546 },
  crokePark: { label: "Croke Park Stadium, Jones' Road, Dublin 3, D03 P6K7, Ireland", lat: 53.3607, lng: -6.2511 },
  dub: { label: "Dublin Airport", lat: 53.4264, lng: -6.2499 },
} satisfies Record<string, Place>;

const NOW = new Date("2026-12-18T22:00:00Z");
const SECRET = "fare-periods-receipt-secret";
const OWNER_KEY = "fare-periods-owner-key";
const VEH = "Standard Saloon (1–4 passengers)" as const;
const ROUTE = { distanceKm: 170, durationMinutes: 125 };
/** owner-pricing-store.ts SETTINGS_KEY (the round trip through the real loader is asserted in section 1). */
const OWNER_PRICING_KEY = "owner:pricing-settings";

// Test rules only (fictional): St Patrick's Day, and a concert with a surcharge on pickups FROM its venue that night.
const ST_PATRICK: SpecialDateFare = { name: "St Patrick's Day", enabled: true, start: "2027-03-17T00:00", end: "2027-03-17T23:59", annual: true, direction: "all", venue: "", rate: 0.3 };
const CONCERT: SpecialDateFare = { name: "Concert", enabled: true, start: "2027-01-13T18:00", end: "2027-01-14T03:00", annual: false, direction: "from", venue: "Croke Park", rate: 0.25 };
// Added by the owner after an offer was made (section 3b, test rule only): a 50% surcharge all day on 13 Jan 2027.
const TEST_SURCHARGE_DAY: SpecialDateFare = { name: "Test surcharge", enabled: true, start: "2027-01-13T00:00", end: "2027-01-13T23:59", annual: false, direction: "all", venue: "", rate: 0.5 };
const TEST_PRICING = (() => {
  const d = defaultOwnerPricingSettings();
  return {
    ...d,
    version: 7,
    specialDateFares: [...(d.specialDateFares ?? []), ST_PATRICK, CONCERT],
    // The drive-to-pickup charge ON for airport and address-to-address journeys, at the default free miles and rates
    // (review of #1244, round 2): the Worker signs a quote receipt only when this, profitability protection or the
    // Derry corridor is on, so receipts here have the shape of real ones. Test switches only; never live settings.
    profitability: { ...defaultProfitabilitySettings(), positioningChargeEnabled: true, positioningA2aEnabled: true },
  };
})();

const roads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 50) * 60) + 3, source: "road" };
};
/** The same stand-in roads, in the form the drive-to-pickup resolver measures a drive (never printed). */
const legRoads = async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const road = await roads(a, b);
  return { distanceKm: road.miles / 0.621371, durationMinutes: road.minutes };
};

/** A fresh Worker: Smart Journey, offers and the pilot switched on; the test pricing stored as the owner's. */
async function world() {
  const { ns } = fakeNamespace();
  const store = fakeKv();
  const report = fakeKv();
  const env = { BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "enforce", TRACKING_STORE: store.kv, SMART_JOURNEY_OFFERS: "1", QUOTE_RECEIPT_SECRET: SECRET, OWNER_ACCESS_KEY: OWNER_KEY };
  const owner = (method: string, path: string, body?: unknown) =>
    handleOwnerSmartJourney(new Request(`https://w.invalid${path}`, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": OWNER_KEY }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never, { routes: roads, now: () => NOW });
  await owner("POST", "/owner/smart-journey/settings", { activated: true });
  await setOffersSwitch(store.kv, true, NOW);
  await store.kv.put(PILOT_KEY, JSON.stringify({ enabled: true }));
  await store.kv.put(OWNER_PRICING_KEY, JSON.stringify(TEST_PRICING));
  const emptyDrive = async (from: Place, to: Place, date: string, time: string) => {
    const res = await owner("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Empty drive", date, time, from, to });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  };
  const job = async (from: Place, to: Place, date: string, time: string) => {
    const res = await owner("POST", "/owner/smart-journey/journeys", { kind: "external_booking", label: "OTS job", externalSource: "ots", date, time, from, to, confirmed: true });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  };
  return { env, store, report, emptyDrive, job, owner };
}
type World = Awaited<ReturnType<typeof world>>;

/**
 * The normal quote as the Worker's quote tool makes it for these settings (quote-handlers.ts): the owner's pricing
 * through the real loader; the drive-to-pickup charge from the Worker's own resolver (stand-in roads), which the engine
 * folds into the vehicle fare before any surcharge; Dublin tolls on address-to-address journeys; the real engine; and
 * the receipt signed with the same fields. Profitability protection (off here) never changes a fare in the Worker
 * (analysis only), and the Derry corridor is off (asserted in section 0).
 */
async function quoteLikeTheWorker(w: World, from: Place, to: Place, date: string, time: string, over: Partial<QuoteReceiptClaims> = {}, signedAtMs = NOW.getTime()) {
  const fares = await loadOwnerPricingOrDefault(w.env);
  const pickupAirport = matchServedAirportCode(from.label);
  const dropoffAirport = matchServedAirportCode(to.label);
  const airportCode = (pickupAirport ?? dropoffAirport ?? null) as "DUB" | null;
  const positioning = await resolvePositioningChargeGbp({
    settings: fares.profitability,
    airportTransfer: Boolean(airportCode),
    addressToAddress: !airportCode,
    fromAirport: Boolean(pickupAirport),
    pickup: { lat: from.lat, lng: from.lng },
    dropoff: { lat: to.lat, lng: to.lng },
    measureLeg: legRoads,
  });
  assert.equal(positioning.reason, null, "the drive-to-pickup charge is measured for this quote");
  const tollAllowance = airportCode
    ? undefined
    : resolveDublinTollAllowance({ pickup: from, dropoff: to, pickupLabel: from.label, dropoffLabel: to.label, durationMinutes: ROUTE.durationMinutes, outboundDate: date, outboundTime: time, returnJourney: false });
  const q = calculateAuthoritativeWebsiteQuote({
    positioningChargeGbp: positioning.chargeGbp,
    airportCode,
    fromAirport: Boolean(pickupAirport),
    pickupAddress: from.label,
    dropoffAddress: to.label,
    returnJourney: false,
    outboundDate: date,
    outboundTime: time,
    passengers: 2,
    suitcases: 2,
    routeMetrics: ROUTE,
    vehicleType: VEH,
    pricing: fares,
    tollAllowance,
    corridorEndpoints: { pickup: from, dropoff: to },
    destinationLat: to.lat,
    destinationLng: to.lng,
  });
  if (!q.ok) throw new Error(`the quote engine gave no fare (${q.reason})`);
  const receipt = await signQuoteReceipt({
    pricingVersion: fares.version,
    pickupPlaceId: "p1",
    dropoffPlaceId: "p2",
    pickupAddress: from.label,
    dropoffAddress: to.label,
    vehicleType: q.vehicleType,
    passengers: 2,
    suitcases: 2,
    outboundDate: date,
    outboundTime: time,
    returnJourney: false,
    returnDate: "",
    returnTime: "",
    journeyFareGbp: q.journeyFareGbp ?? q.amount,
    airportFixedCostsGbp: q.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: q.nightWeekendSurchargeGbp ?? 0,
    transferAmountGbp: q.amount,
    preserveBfsMinimumPence: Boolean(q.preserveBfsMinimumPence),
    distanceKm: ROUTE.distanceKm,
    durationMinutes: ROUTE.durationMinutes,
    ...over,
  }, SECRET, signedAtMs);
  const verified = await verifyQuoteReceipt(receipt, SECRET, signedAtMs);
  assert.ok(verified.ok, "the signed receipt verifies");
  const claims = (verified as { ok: true; claims: QuoteReceiptClaims }).claims;
  return { q, receipt, claims, rc: claims, fares, driveChargeGbp: positioning.chargeGbp };
}

const offerFor = (w: World, receipt: string, from: Place, to: Place, request: SjOfferRequest = {}) =>
  findSmartJourneyOffer(w.env as never, receipt, { routes: roads, now: () => NOW, reportStore: w.report.kv, locate: async () => ({ pickup: { lat: from.lat, lng: from.lng }, dropoff: { lat: to.lat, lng: to.lng } }) }, request);

async function claimsOf(token: string): Promise<SjOfferClaims> {
  const v = await verifyOffer(token, SECRET, NOW.getTime());
  assert.ok(v.ok, "the offer token verifies");
  return (v as { claims: SjOfferClaims }).claims;
}

/** The pilot report record of an offer (prices, mileage and contribution; no customer details). */
function recordOf(w: World, offerId: string): { extraMiles: number; contributionGbp: number; normalFareGbp: number; priceGbp: number } {
  for (const value of w.report.data.values()) {
    const parsed = JSON.parse(value) as { offerId?: string };
    if (parsed.offerId === offerId) return parsed as never;
  }
  throw new Error("no pilot report record for the offer");
}

/** Every floor, recomputed here from first principles (not the pricing module's own numbers). */
function assertFloors(name: string, c: SjOfferClaims, record: ReturnType<typeof recordOf>, airportChargesGbp: number) {
  const S = DEFAULT_SJ_PRICING_SETTINGS; // the Smart Journey prices the owner set (none stored here: the defaults)
  const pilotExtraGbp = normalizeCorridorPilot({ enabled: true }).extraCostsGbp;
  assert.ok(c.priceGbp < c.normalFareGbp, `${name}: cheaper than the normal fare`);
  assert.ok(c.savingGbp >= S.minimumSavingGbp && Math.abs(c.normalFareGbp - c.priceGbp - c.savingGbp) < 0.005, `${name}: a real saving of at least the minimum`);
  assert.ok(c.priceGbp >= S.minimumFareGbp.standard, `${name}: never under the vehicle minimum`);
  const maxDiscountFloor = Math.ceil(airportChargesGbp + (c.normalFareGbp - airportChargesGbp) * (1 - S.maxDiscountPercent / 100) - 1e-9);
  assert.ok(c.priceGbp >= maxDiscountFloor, `${name}: never past the maximum discount, and airport charges are never discounted`);
  const cardFee = Math.round((c.priceGbp * (S.cardFeePercent / 100) + S.cardFeeFixedGbp) * 100) / 100;
  const extraCost = record.extraMiles * S.runningCostPerMileGbp.standard + airportChargesGbp + pilotExtraGbp + cardFee;
  const contribution = Math.round((c.priceGbp - extraCost) * 100) / 100;
  assert.ok(Math.abs(contribution - record.contributionGbp) <= 0.02, `${name}: the recorded contribution is the price less the extra costs`);
  assert.ok(contribution >= S.minimumContributionGbp, `${name}: at least the minimum contribution`);
  assert.equal(record.normalFareGbp, c.normalFareGbp, `${name}: the report records the same normal fare`);
}

const pct = (rate: number) => `${Math.round(rate * 100)}%`;
const close = (a: number, b: number) => Math.abs(a - b) <= 0.011;
/** The vehicle fare before any surcharge: the engine's journey fare without its surcharge and Dublin tolls. */
const vehicleFareOf = (q: { journeyFareGbp?: number; amount: number; nightWeekendSurchargeGbp?: number; dublinTollsGbp?: number }) =>
  Math.round(((q.journeyFareGbp ?? q.amount) - (q.nightWeekendSurchargeGbp ?? 0) - (q.dublinTollsGbp ?? 0)) * 100) / 100;

async function main() {
  // ── 0. The settings these checks use ─────────────────────────────────────────────────────────
  {
    const d = ownerPricingDefaults();
    assert.equal(isProfitabilityProtectionActive(d.profitability), false, "default settings: no profitability protection");
    assert.equal(isPositioningChargeActive(d.profitability), false, "default settings: no drive-to-pickup charge (switched on for these checks)");
    const w = await world();
    const loaded = await loadOwnerPricingOrDefault(w.env);
    assert.equal(loaded.version, 7, "the test pricing is what the real loader reads (not the defaults)");
    assert.equal(isPositioningChargeActive(loaded.profitability), true, "the drive-to-pickup charge is on, so the real Worker signs a receipt for these quotes");
    const rates = (p: typeof d.profitability) => [p.positioningFreeMiles, p.positioningRatePerMileGbp, p.positioningA2aFreeMiles, p.positioningA2aRatePerMileGbp];
    assert.deepEqual(rates(loaded.profitability), rates(d.profitability), "at the default free miles and rates");
    assert.equal(isProfitabilityProtectionActive(loaded.profitability), false, "profitability protection stays off");
    assert.equal(normalizeDerryCorridor(loaded.derryCorridor).enabled, false, "the Derry corridor stays off");
    assert.deepEqual(loaded.specialDateFares?.map((r) => r.name), ["Garth Brooks", "New Year", "St Patrick's Day", "Concert"]);
    assert.ok(loaded.christmas?.enabled && loaded.night.surchargeRate > 0 && loaded.weekend.surchargeRate > 0);
    ok(`0. settings: owner-pricing defaults (Christmas ${pct(loaded.christmas!.surchargeRate)} 14–31 Dec, New Year ${pct(0.5)}, night ${pct(loaded.night.surchargeRate)}, weekend ${pct(loaded.weekend.surchargeRate)}) plus test rules St Patrick's Day ${pct(ST_PATRICK.rate)} and a concert ${pct(CONCERT.rate)} from its venue, and the drive-to-pickup charge switched on at its default rates (so receipts are signed as for real quotes; protection and the Derry corridor off); read through the real loader`);
  }

  // ── 1. Surcharge periods, end to end ─────────────────────────────────────────────────────────
  {
    const xmas = TEST_PRICING.christmas!.surchargeRate;
    const night = TEST_PRICING.night.surchargeRate;
    const weekend = TEST_PRICING.weekend.surchargeRate;
    // [name, from, to, date, time, expected surcharge rate, diary]
    type Case = { name: string; from: Place; to: Place; date: string; time: string; rate: number; diary: (w: World) => Promise<void> };
    const southbound = (date: string, time: string, minus = 15) => async (w: World) => {
      const [h, m] = time.split(":").map(Number);
      const t = h * 60 + m - minus;
      await w.emptyDrive(P.glengormley, P.collegeGreen, date, `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
    };
    const reference: Case = { name: "an ordinary Wednesday (no surcharge)", from: P.cityHall, to: P.collegeGreen, date: "2027-01-13", time: "11:00", rate: 0, diary: southbound("2027-01-13", "11:00") };
    const cases: Case[] = [
      { name: "Christmas period, Tue 29 Dec", from: P.cityHall, to: P.collegeGreen, date: "2026-12-29", time: "11:00", rate: xmas, diary: southbound("2026-12-29", "11:00") },
      { name: "Christmas period, Wed 30 Dec", from: P.cityHall, to: P.collegeGreen, date: "2026-12-30", time: "11:00", rate: xmas, diary: southbound("2026-12-30", "11:00") },
      { name: "New Year's Day", from: P.cityHall, to: P.collegeGreen, date: "2027-01-01", time: "11:00", rate: 0.5, diary: southbound("2027-01-01", "11:00") },
      { name: "St Patrick's Day", from: P.cityHall, to: P.collegeGreen, date: "2027-03-17", time: "11:00", rate: ST_PATRICK.rate, diary: southbound("2027-03-17", "11:00") },
      {
        name: "an event-venue pickup (concert night, from the venue)", from: P.crokePark, to: P.cityHall, date: "2027-01-13", time: "23:00", rate: CONCERT.rate,
        diary: async (w) => w.emptyDrive(P.collegeGreen, P.glengormley, "2027-01-13", "22:50"),
      },
      { name: "a weekday night", from: P.cityHall, to: P.collegeGreen, date: "2027-01-12", time: "23:00", rate: night, diary: southbound("2027-01-12", "23:00") },
      { name: "a Saturday (weekend)", from: P.cityHall, to: P.collegeGreen, date: "2027-01-16", time: "11:00", rate: weekend, diary: southbound("2027-01-16", "11:00") },
    ];

    const run = async (c: Case) => {
      const w = await world();
      await c.diary(w);
      const { q, receipt, claims: rc, driveChargeGbp } = await quoteLikeTheWorker(w, c.from, c.to, c.date, c.time);
      assert.ok(driveChargeGbp > 0, `${c.name}: the receipt's fare includes the drive-to-pickup charge`);
      const found = await offerFor(w, receipt, c.from, c.to);
      assert.ok(found.offer, `${c.name}: a Smart Journey fare is offered (got ${found.reason})`);
      const oc = await claimsOf(found.offer!.token);
      return { w, q, rc, oc, found };
    };

    const ref = await run(reference);
    assert.equal(ref.q.nightWeekendSurchargeGbp ?? 0, 0, "reference: no surcharge");
    assertFloors(reference.name, ref.oc, recordOf(ref.w, ref.oc.id), 0);
    const baseVehicle = vehicleFareOf(ref.q);
    const lines: string[] = [];
    for (const c of cases) {
      const { w, q, rc, oc, found } = await run(c);
      // The engine applied exactly the expected rate to the vehicle fare (worked out here from the reference quote).
      const sameJourneyAsReference = c.from === reference.from && c.to === reference.to;
      if (sameJourneyAsReference) assert.ok(close(vehicleFareOf(q), baseVehicle), `${c.name}: the vehicle fare itself does not depend on the date`);
      assert.ok(close(q.nightWeekendSurchargeGbp ?? 0, Math.round(vehicleFareOf(q) * c.rate * 100) / 100), `${c.name}: the engine charged the ${pct(c.rate)} surcharge`);
      // The offer starts from the engine's surcharged fare, exactly as the customer is shown it.
      assert.equal(oc.normalFareGbp, shownTransferGbp(rc), `${c.name}: the offer starts from the quote's surcharged fare`);
      assert.equal(found.offer!.normalFareGbp, shownTransferGbp(rc));
      assert.equal(oc.pickupDate, c.date);
      assert.equal(oc.pickupTime, c.time, `${c.name}: offered at the time asked for`);
      assertFloors(c.name, oc, recordOf(w, oc.id), q.airportFixedCostsGbp ?? 0);
      if (sameJourneyAsReference) assert.ok(oc.priceGbp >= ref.oc.priceGbp, `${c.name}: never cheaper than the same journey on an ordinary day`);
      lines.push(`${c.name} +${pct(c.rate)}`);
    }

    // An airport collection on New Year's Day: airport charges come on top of the surcharged journey fare and are
    // never discounted.
    {
      const w = await world();
      await w.job(P.glengormley, P.dub, "2027-01-01", "07:00");
      const { q, rc, receipt } = await quoteLikeTheWorker(w, P.dub, P.cityHall, "2027-01-01", "11:00");
      assert.ok((q.airportFixedCostsGbp ?? 0) > 0, "the quote carries airport charges");
      assert.ok(close(q.nightWeekendSurchargeGbp ?? 0, Math.round(vehicleFareOf(q) * 0.5 * 100) / 100), "New Year surcharge on the journey fare only");
      const found = await offerFor(w, receipt, P.dub, P.cityHall);
      assert.ok(found.offer, `airport collection on New Year's Day is offered (got ${found.reason})`);
      const oc = await claimsOf(found.offer!.token);
      assert.equal(oc.type, "airport_collection");
      assert.equal(oc.normalFareGbp, shownTransferGbp(rc));
      assertFloors("airport collection on New Year's Day", oc, recordOf(w, oc.id), q.airportFixedCostsGbp ?? 0);
      lines.push("an airport collection on New Year's Day");
    }
    // The maximum discount is what limits the fare (review of #1244, round 3). At the default discounts (20% for a full
    // route, 10% partial) the 30% maximum never binds, so every case above would pass without it. Here the owner sets a
    // fixed fare for the drive at half of 30% off New Year's Day's surcharged fare: the offer is raised to exactly the
    // maximum-discount floor (whole pounds), well above the vehicle minimum and the minimum contribution.
    {
      const w = await world();
      await southbound("2027-01-01", "11:00")(w);
      const { q, rc, receipt } = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-01", "11:00");
      const first = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.ok(first.offer, `New Year's Day is offered (got ${first.reason})`);
      const S = DEFAULT_SJ_PRICING_SETTINGS;
      const charges = q.airportFixedCostsGbp ?? 0;
      const maxDiscountFloorGbp = charges + (shownTransferGbp(rc) - charges) * (1 - S.maxDiscountPercent / 100);
      const fixedFareGbp = Math.floor(maxDiscountFloorGbp / 2);
      const saved = await w.owner("POST", "/owner/smart-journey/pricing", { override: { driveKey: (await claimsOf(first.offer!.token)).driveKey, fixedFareGbp } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const found = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.ok(found.offer, `the drive's fixed fare still gives an offer (got ${found.reason})`);
      const oc = await claimsOf(found.offer!.token);
      assert.equal(oc.priceGbp, Math.ceil(maxDiscountFloorGbp - 1e-9), "a fixed fare below 30% off is raised to exactly the maximum-discount floor, in whole pounds");
      const record = recordOf(w, oc.id);
      const contributionFloorGbp = (record.extraMiles * S.runningCostPerMileGbp.standard + charges + S.cardFeeFixedGbp + S.minimumContributionGbp) / (1 - S.cardFeePercent / 100);
      assert.ok(maxDiscountFloorGbp > Math.max(S.minimumFareGbp.standard, contributionFloorGbp) + 1, "the maximum discount, not the vehicle minimum or the minimum contribution, sets this fare");
      assertFloors("a fixed fare below the maximum discount", oc, record, charges);
      lines.push("New Year's Day with the owner's fixed fare for the drive at half of 30% off, raised to exactly the maximum-discount floor");
    }
    ok(`1. surcharge periods end to end (real quote engine → signed receipt → offer): ${lines.join("; ")}. Each offer starts from the engine's surcharged fare as shown, keeps the vehicle minimum, minimum contribution, maximum discount and minimum saving, never discounts airport charges, and is never cheaper than an ordinary day; where the owner's price asks for more than 30% off, the maximum discount is what sets the fare`);
  }

  // ── 2. Moved pickups never change fare period (review cases A and B) ───────────────────────────
  {
    // Case A: asked for 23:50 on New Year's Day; the empty drive passes the pickup just after midnight (2 Jan).
    {
      const w = await world();
      await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-01", "23:55");
      const asked = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-01", "23:50");
      const after = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-02", "00:10");
      assert.ok(shownTransferGbp(after.rc) < shownTransferGbp(asked.rc), "the normal fare just after midnight is lower (New Year surcharge over)");
      assert.equal(movedPickupKeepsFare({ pricing: asked.fares, receipt: asked.rc, points: { pickup: P.cityHall, dropoff: P.collegeGreen }, addressToAddress: true, pickupDate: "2027-01-02", pickupTime: "00:10" }), false);
      const found = await offerFor(w, asked.receipt, P.cityHall, P.collegeGreen);
      assert.deepEqual([found.offer, found.reason], [null, "moved_pickup_fare"], "case A: no offer priced from the New Year fare for a 2 January pickup");
    }
    // Case B: asked for 23:50 on 30 Dec (Christmas period); the drive passes just after midnight (New Year's Eve).
    {
      const w = await world();
      await w.emptyDrive(P.glengormley, P.collegeGreen, "2026-12-30", "23:55");
      const asked = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2026-12-30", "23:50");
      const after = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2026-12-31", "00:10");
      assert.ok(shownTransferGbp(after.rc) > shownTransferGbp(asked.rc), "the normal fare on New Year's Eve is higher");
      const found = await offerFor(w, asked.receipt, P.cityHall, P.collegeGreen);
      assert.deepEqual([found.offer, found.reason], [null, "moved_pickup_fare"], "case B: no offer priced from the cheaper Christmas fare for a New Year's Eve pickup");
    }
    // A move inside the same period is still offered: New Year's Day 20:00, the drive passes about 20 minutes later.
    {
      const w = await world();
      await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-01", "20:05");
      const asked = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-01", "20:00");
      const found = await offerFor(w, asked.receipt, P.cityHall, P.collegeGreen);
      assert.ok(found.offer, `a move within New Year's Day is still offered (got ${found.reason})`);
      const oc = await claimsOf(found.offer!.token);
      assert.equal(found.offer!.timeChanged, true);
      assert.equal(oc.pickupDate, "2027-01-01");
      assert.notEqual(oc.pickupTime, "20:00");
      const moved = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, oc.pickupDate, oc.pickupTime);
      assert.equal(shownTransferGbp(moved.rc), oc.normalFareGbp, "the normal fare at the moved time is the one the offer starts from");
      assertFloors("moved within New Year's Day", oc, recordOf(w, oc.id), 0);
    }
    // Tolls: on a Monday, a 07:45 pickup reaches the Port Tunnel in its peak; moved to about 08:05 it does not. The
    // surcharge is the same (none), but the toll inside the normal fare is not: no offer.
    {
      const w = await world();
      await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-11", "07:50");
      const asked = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-11", "07:45");
      const keeps = (time: string, from = asked.rc) => movedPickupKeepsFare({ pricing: asked.fares, receipt: from, points: { pickup: P.cityHall, dropoff: P.collegeGreen }, addressToAddress: true, pickupDate: "2027-01-11", pickupTime: time });
      assert.equal(keeps("08:05"), false, "07:45 → 08:05 changes the Port Tunnel toll");
      assert.equal(keeps("07:40"), true, "07:45 → 07:40: same surcharge and toll");
      const later = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-11", "08:05");
      assert.equal(keeps("08:10", later.rc), true, "08:05 → 08:10: same surcharge and toll");
      const found = await offerFor(w, asked.receipt, P.cityHall, P.collegeGreen);
      assert.deepEqual([found.offer, found.reason], [null, "moved_pickup_fare"], "a move across the Port Tunnel peak is not offered");
    }
    // Airport collections: the booking keeps the landing time the fare was quoted for (as any normal booking for that
    // flight would); only the collection moves later. A 23:40 New Year's Day landing collected after midnight (the
    // owner's empty drive leaves Dublin Airport at 23:58) is still offered at the New Year fare, which is the fare
    // a normal booking for that flight pays.
    {
      const w = await world();
      await w.emptyDrive(P.dub, P.glengormley, "2027-01-01", "23:58");
      const asked = await quoteLikeTheWorker(w, P.dub, P.cityHall, "2027-01-01", "23:40");
      const found = await offerFor(w, asked.receipt, P.dub, P.cityHall);
      assert.ok(found.offer, `a late New Year's Day landing is still offered (got ${found.reason})`);
      const oc = await claimsOf(found.offer!.token);
      assert.equal(oc.type, "airport_collection");
      assert.deepEqual([oc.pickupDate, found.offer!.timeChanged], ["2027-01-02", true], "the collection itself moved past midnight");
      assert.equal(
        movedPickupKeepsFare({ pricing: asked.fares, receipt: asked.rc, points: { pickup: P.dub, dropoff: P.cityHall }, addressToAddress: false, pickupDate: oc.pickupDate, pickupTime: oc.pickupTime }),
        false,
        "for any other journey this move would change fare period: collections are exempt because the landing time sets the fare",
      );
      assert.equal(oc.normalFareGbp, shownTransferGbp(asked.rc));
      const decided = await decideSmartJourneyCheckout(w.env as never, { token: found.offer!.token, receipt: asked.rc, nowMs: NOW.getTime() });
      assert.ok(decided.ok, `checkout accepted (${(decided as { reason?: string }).reason})`);
      assert.deepEqual([(decided as { tripDate: string }).tripDate, (decided as { tripTime: string }).tripTime], ["2027-01-01", "23:40"], "the booking keeps the landing date and time the fare was quoted for");
      assertFloors("late New Year's Day collection", oc, recordOf(w, oc.id), asked.q.airportFixedCostsGbp ?? 0);
    }
    ok("2. moved pickups: case A (23:50 New Year's Day → 00:10 on 2 Jan) and case B (23:50 on 30 Dec → 00:10 New Year's Eve) are not offered; a move across the Port Tunnel peak is not offered; a move within the same period is, from the same normal fare; airport collections keep the landing time they were priced at");
  }

  // ── 3. The receipt must come from the owner's pricing as it is now ─────────────────────────────
  {
    const setup = async () => {
      const w = await world();
      await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-13", "10:45");
      return w;
    };
    // Made before a price change (version 6, the owner's pricing is now version 7): no offer.
    {
      const w = await setup();
      const { receipt } = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00", { pricingVersion: 6 });
      const found = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.deepEqual([found.offer, found.reason], [null, "pricing_version"], "a receipt from older pricing gets no offer");
    }
    // The owner's saved pricing can't be read when the offer is looked for. What this shows (review of #1244, round 2):
    // the loader does not fail; it falls back to the default settings (version 1), which never match a receipt made
    // from saved settings (every save raises the version), so the refusal is the out-of-date one, "pricing_version".
    // The separate "pricing_unreadable" refusal is only for the loader itself failing, which an unreadable store does
    // not cause, so it is not what happens here.
    {
      const w = await setup();
      const { receipt, rc } = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00");
      w.store.failing.add(OWNER_PRICING_KEY);
      const fallback = await loadOwnerPricingOrDefault(w.env);
      assert.deepEqual([fallback.version, rc.pricingVersion], [1, 7], "store unreadable: the loader gives the default settings (version 1), not the receipt's version 7");
      const found = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.deepEqual([found.offer, found.reason], [null, "pricing_version"], "so the receipt doesn't match the pricing read: no offer, refused as pricing_version");
      w.store.failing.delete(OWNER_PRICING_KEY);
      const again = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.ok(again.offer, `readable again: offered (got ${again.reason})`);
    }
    ok("3. out-of-date receipts: a receipt made from older pricing gets no offer (pricing_version). When the saved pricing can't be read, the loader falls back to the default settings (version 1), which don't match the receipt, so it is refused the same way (pricing_version); once readable, the current receipt is offered");
  }

  // ── 3b. The checkout pays an offer only with the receipt fare it was worked out from (review of #1244, round 2) ──
  {
    const w = await world();
    await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-13", "10:45");
    const v7 = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00");
    const found = await offerFor(w, v7.receipt, P.cityHall, P.collegeGreen);
    assert.ok(found.offer, `offer expected (got ${found.reason})`);
    const oc = await claimsOf(found.offer!.token);
    assert.deepEqual([oc.pricingVersion, oc.normalFareGbp, oc.airportChargesGbp], [7, shownTransferGbp(v7.rc), v7.rc.airportFixedCostsGbp], "the offer carries the pricing version and the fare it was worked out from");
    const pay = (receipt: QuoteReceiptClaims, token = found.offer!.token, nowMs = NOW.getTime()) => decideSmartJourneyCheckout(w.env as never, { token, receipt, nowMs });
    const outcome = async (receipt: QuoteReceiptClaims, token?: string, nowMs?: number) => {
      const d = await pay(receipt, token, nowMs);
      return d.ok ? "ok" : d.reason;
    };
    const paid = await pay(v7.rc);
    assert.ok(paid.ok && paid.fields.normalFareGbp === shownTransferGbp(v7.rc), "payable with the receipt it was made from; the booking records that normal fare");
    // The same quote made again a minute later (review of #1244, round 3): a genuinely different receipt, signed later so
    // it expires later, with the same pricing and fare. Paid a minute later: still payable.
    const minuteLater = NOW.getTime() + 60_000;
    const again = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00", {}, minuteLater);
    assert.notEqual(again.receipt, v7.receipt, "a different receipt");
    assert.equal(again.rc.exp - v7.rc.exp, 60, "signed a minute later");
    assert.deepEqual([again.rc.pricingVersion, shownTransferGbp(again.rc), again.rc.airportFixedCostsGbp], [v7.rc.pricingVersion, shownTransferGbp(v7.rc), v7.rc.airportFixedCostsGbp], "with the same pricing and fare");
    assert.equal(await outcome(again.rc, undefined, minuteLater), "ok", "a new receipt with the same pricing and fare: still payable");
    // Same pricing version, but another normal fare (e.g. a different measured route) or other airport charges: refused.
    const otherFare = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00", { transferAmountGbp: v7.rc.transferAmountGbp + 1 });
    assert.equal(await outcome(otherFare.rc), "fare_changed", "a receipt with another normal fare is refused");
    const otherCharges = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00", { airportFixedCostsGbp: v7.rc.airportFixedCostsGbp + 2 });
    assert.equal(await outcome(otherCharges.rc), "fare_changed", "a receipt with other airport charges is refused");
    // An offer token made before this check (no pricing version or airport charges in it), still unexpired: refused.
    const { pricingVersion: _version, airportChargesGbp: _charges, ...older } = oc;
    void _version;
    void _charges;
    const olderToken = await signOffer(older as SjOfferClaims, SECRET);
    assert.equal(await outcome(v7.rc, olderToken), "pricing_version", "an older offer token without a pricing version is refused, not accepted");

    // The review's case: the owner then adds a surcharge for that day (version 8). The old offer with a new receipt would
    // be charged against the new, higher normal fare (the payment swaps that fare for the offer's price): past the
    // maximum discount. Refused.
    await w.store.kv.put(OWNER_PRICING_KEY, JSON.stringify({ ...TEST_PRICING, version: 8, specialDateFares: [...TEST_PRICING.specialDateFares, TEST_SURCHARGE_DAY] }));
    const v8 = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00");
    assert.equal(v8.rc.pricingVersion, 8);
    assert.ok(shownTransferGbp(v8.rc) > shownTransferGbp(v7.rc), "the new normal fare is higher");
    assert.ok(oc.priceGbp < shownTransferGbp(v8.rc) * (1 - DEFAULT_SJ_PRICING_SETTINGS.maxDiscountPercent / 100), "the old offer is past the maximum discount of the new normal fare");
    assert.equal(await outcome(v8.rc), "pricing_version", "a version 7 offer with a version 8 receipt is refused");
    // A new offer from the new receipt is worked out from the new normal fare, and is payable with it.
    const fresh = await offerFor(w, v8.receipt, P.cityHall, P.collegeGreen);
    assert.ok(fresh.offer, `a new offer from the version 8 receipt (got ${fresh.reason})`);
    const fc = await claimsOf(fresh.offer!.token);
    assert.deepEqual([fc.pricingVersion, fc.normalFareGbp], [8, shownTransferGbp(v8.rc)]);
    assert.equal(await outcome(v8.rc, fresh.offer!.token), "ok", "the new offer is payable with the new receipt");
    assert.equal(await outcome(v7.rc, fresh.offer!.token), "pricing_version", "and never with the old one");
    assertFloors("new offer after the surcharge", fc, recordOf(w, fc.id), 0);
    ok("3b. the checkout pays an offer only with the receipt fare it was made from: same pricing version, same normal fare and airport charges to the penny. An offer made before a surcharge was added is refused with the new receipt (it would be past the maximum discount); older offer tokens without a pricing version are refused; a new receipt with the same pricing and fare, signed a minute later, still pays");
  }

  // ── 3c. The checkout pays an offer only at the Smart Journey prices it was worked out from (review of #1244, round 3) ──
  // An offer lasts 20 minutes. If the owner changes the Smart Journey prices meanwhile (price settings, a price for one
  // drive, or the pilot's extra costs), the offer was worked out from prices that no longer apply: it is refused, and a
  // new offer is worked out from the new prices.
  {
    const w = await world();
    await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-13", "10:45");
    const { receipt, rc } = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00");
    const newOffer = async () => {
      const found = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
      assert.ok(found.offer, `offer expected (got ${found.reason})`);
      return found.offer!.token;
    };
    const outcome = async (token: string) => {
      const d = await decideSmartJourneyCheckout(w.env as never, { token, receipt: rc, nowMs: NOW.getTime() });
      return d.ok ? "ok" : d.reason;
    };
    const ownerPrices = async (body: object) => {
      const res = await w.owner("POST", "/owner/smart-journey/pricing", body);
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const first = await newOffer();
    const fc = await claimsOf(first);
    assert.deepEqual([fc.sjPricingVersion, fc.pilotExtraCostsGbp], [0, 0], "the offer carries the Smart Journey prices it was worked out from (none saved yet; no pilot extra costs)");
    assert.equal(await outcome(first), "ok", "prices unchanged: payable");
    // The owner raises the minimum contribution (the Smart Journey price settings).
    await ownerPrices({ settings: { minimumContributionGbp: DEFAULT_SJ_PRICING_SETTINGS.minimumContributionGbp + 5 } });
    assert.equal(await outcome(first), "sj_pricing_changed", "an offer made before a price-settings change is refused");
    const second = await newOffer();
    assert.equal(await outcome(second), "ok", "a new offer, worked out from the new settings, is payable");
    // The owner sets a price for this one drive (tolls it adds).
    await ownerPrices({ override: { driveKey: fc.driveKey, extraCostsGbp: 2 } });
    assert.equal(await outcome(second), "sj_pricing_changed", "an offer made before a change to the drive's own price is refused");
    const third = await newOffer();
    assert.equal(await outcome(third), "ok");
    // The pilot's extra costs change (owner's pilot settings).
    await w.store.kv.put(PILOT_KEY, JSON.stringify({ enabled: true, extraCostsGbp: 3 }));
    assert.equal(await outcome(third), "sj_pricing_changed", "an offer made before the pilot's extra costs changed is refused");
    const fourth = await newOffer();
    const c4 = await claimsOf(fourth);
    assert.deepEqual([c4.sjPricingVersion > fc.sjPricingVersion, c4.pilotExtraCostsGbp], [true, 3]);
    assert.equal(await outcome(fourth), "ok");
    // An offer token made before this check (no Smart Journey prices in it), still unexpired: refused.
    const { sjPricingVersion: _version, pilotExtraCostsGbp: _extra, ...older } = c4;
    void _version;
    void _extra;
    assert.equal(await outcome(await signOffer(older as SjOfferClaims, SECRET)), "sj_pricing_changed", "an older offer token is refused, not accepted");
    // The Smart Journey prices can't be read at payment: refused.
    w.store.failing.add(SJ_PRICING_KEY);
    assert.equal(await outcome(fourth), "sj_pricing_unreadable", "prices that can't be read refuse the offer");
    w.store.failing.delete(SJ_PRICING_KEY);
    assert.equal(await outcome(fourth), "ok", "readable again: payable");
    ok("3c. the checkout pays an offer only at the Smart Journey prices it was worked out from: after the owner changes the price settings, a drive's own price or the pilot's extra costs, an offer made before is refused and a new one (from the new prices) is payable; older offer tokens without those prices, and prices that can't be read, are refused");
  }

  // ── 4. No stacking: return offers and Empty Run special prices ─────────────────────────────────
  {
    const w = await world();
    await w.emptyDrive(P.glengormley, P.collegeGreen, "2027-01-13", "10:45");
    const { q, receipt, claims: rc } = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00");
    const RETURN_OFFER = "ro_".padEnd(40, "x");
    // The offer lookup: a return-offer link means no offer at all.
    const refused = await offerFor(w, receipt, P.cityHall, P.collegeGreen, { returnOfferToken: RETURN_OFFER });
    assert.deepEqual([refused.offer, refused.reason], [null, "return_offer"]);
    // The checkout (authoritative): a valid offer, paid with a return-offer link, is refused; without it, accepted.
    const found = await offerFor(w, receipt, P.cityHall, P.collegeGreen);
    assert.ok(found.offer, `offer expected (got ${found.reason})`);
    const withReturn = await decideSmartJourneyCheckout(w.env as never, { token: found.offer!.token, receipt: rc, nowMs: NOW.getTime(), returnOfferToken: RETURN_OFFER });
    assert.deepEqual([withReturn.ok, (withReturn as { reason?: string }).reason], [false, "return_offer"], "checkout refuses a Smart Journey fare with a return-offer link");
    assert.equal((await decideSmartJourneyCheckout(w.env as never, { token: found.offer!.token, receipt: rc, nowMs: NOW.getTime(), returnOfferToken: "  " })).ok, true, "a blank link is no link");
    assert.equal((await decideSmartJourneyCheckout(w.env as never, { token: found.offer!.token, receipt: rc, nowMs: NOW.getTime() })).ok, true);
    // Wiring: the Worker passes the link to both, and refuses if a return-offer discount is ever resolved alongside.
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(index, /decideSmartJourneyCheckout\(env as never, \{ token: body\.smartJourneyOffer, receipt: receiptClaims, nowMs: Date\.now\(\), returnOfferToken \}\)/, "the checkout passes the return-offer link");
    assert.match(index, /findSmartJourneyOffer\(env as never, sjBody\.quoteReceipt, \{\}, \{\s*returnOfferToken: sjBody\.returnOfferToken,\s*origin,\s*availabilityPreview: customerSmartAvailabilityPreviewRequested\(request\),\s*ownerTest: ownerAuthorized\(request, env\),?\s*\}\)/, "the offer endpoint passes the return-offer link");
    assert.match(index, /if \(smartJourneyCheckout && returnOfferDiscountRate > 0\) \{/, "a resolved return-offer discount refuses the Smart Journey fare");
    // The website (review of #1244, rounds 2 and 3): the return-offer page (/book?returnOffer=…) sends that link with its
    // offer request, so the offer lookup refuses it and no fare is shown that the checkout would refuse. Only that page:
    // its quote tool is the only one given the link, so the only one that sends it with the payment, and a stray
    // ?returnOffer= on any other page must not hide a Smart Journey fare the checkout would accept. The real helper runs
    // here with the page address and the network stood in (no browser, no network); its request is answered the way the
    // Worker's endpoint answers a customer (the wiring is asserted just above).
    {
      const book = readFileSync("src/app/book/ReturnOfferBookClient.tsx", "utf8");
      assert.match(book, /searchParams\.get\("returnOffer"\)/, "the return-offer page reads its link from ?returnOffer=");
      assert.match(book, /returnOfferToken=\{token\}/, "and hands that same value to the quote tool");
      assert.match(readFileSync("src/app/book/page.tsx", "utf8"), /<ReturnOfferBookClient \/>/, "that page is /book");
      const { readdirSync } = await import("node:fs");
      const pages = (readdirSync("src", { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx")).map((f) => `src/${f}`);
      assert.deepEqual(pages.filter((f) => /returnOfferToken=\{/.test(readFileSync(f, "utf8"))), ["src/app/book/ReturnOfferBookClient.tsx"], "no other page gives the quote tool a return-offer link");
      assert.match(readFileSync("src/components/QuoteCard.tsx", "utf8"), /void fetchSmartJourneyOffer\(smartJourneyReceipt, controller\.signal\)/, "the quote tool asks for offers through the helper");
      const { fetchSmartJourneyOffer, returnOfferTokenOnPage, RETURN_OFFER_PAGE_PATH } = await import("../src/lib/smart-journey-offer-api");
      assert.equal(RETURN_OFFER_PAGE_PATH, "/book");
      for (const path of ["/book/", "/book", "/book/index.html"]) assert.equal(returnOfferTokenOnPage({ pathname: path, search: `?returnOffer=${RETURN_OFFER}` }), RETURN_OFFER, `${path}: the return-offer page's link`);
      assert.equal(returnOfferTokenOnPage({ pathname: "/book/", search: "?from=airport" }), "");
      for (const path of ["/", "/airports/belfast-international/", "/airports/dublin/", "/book-quote/", "/booking-confirmed/", "/books/"]) {
        assert.equal(returnOfferTokenOnPage({ pathname: path, search: `?returnOffer=${RETURN_OFFER}` }), "", `${path}: a stray ?returnOffer= is ignored`);
      }
      assert.equal(returnOfferTokenOnPage(null), "", "no page (server rendering): nothing");
      const sent: Array<{ url: string; body: { quoteReceipt?: unknown; returnOfferToken?: unknown } }> = [];
      const page = globalThis as { window?: unknown };
      const savedFetch = globalThis.fetch;
      const savedApi = process.env.NEXT_PUBLIC_BOOKINGS_API_URL;
      process.env.NEXT_PUBLIC_BOOKINGS_API_URL = "https://w.invalid/bookings";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== "https://w.invalid/quote/smart-journey") throw new Error(`Unexpected network call ${String(input)}`);
        const body = JSON.parse(String(init?.body ?? "{}")) as (typeof sent)[number]["body"];
        sent.push({ url: String(input), body });
        const answer = await offerFor(w, String(body.quoteReceipt), P.cityHall, P.collegeGreen, { returnOfferToken: body.returnOfferToken });
        return new Response(JSON.stringify({ offer: answer.offer }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;
      let onReturnOfferPage: Awaited<ReturnType<typeof fetchSmartJourneyOffer>> = null;
      let onOrdinaryPage: Awaited<ReturnType<typeof fetchSmartJourneyOffer>> = null;
      let withStrayLink: Awaited<ReturnType<typeof fetchSmartJourneyOffer>> = null;
      try {
        page.window = { location: { pathname: "/book/", search: `?returnOffer=${encodeURIComponent(RETURN_OFFER)}` } };
        onReturnOfferPage = await fetchSmartJourneyOffer(receipt);
        page.window = { location: { pathname: "/", search: "" } };
        onOrdinaryPage = await fetchSmartJourneyOffer(receipt);
        // The homepage opened with a stray return-offer parameter: its quote tool would never send the link with the
        // payment, so the checkout would accept the Smart Journey fare.
        page.window = { location: { pathname: "/", search: `?returnOffer=${encodeURIComponent(RETURN_OFFER)}` } };
        withStrayLink = await fetchSmartJourneyOffer(receipt);
      } finally {
        delete page.window;
        globalThis.fetch = savedFetch;
        if (savedApi === undefined) delete process.env.NEXT_PUBLIC_BOOKINGS_API_URL;
        else process.env.NEXT_PUBLIC_BOOKINGS_API_URL = savedApi;
      }
      assert.equal(sent.length, 3);
      assert.deepEqual(sent[0].body, { quoteReceipt: receipt, returnOfferToken: RETURN_OFFER }, "on the return-offer page the request carries the link");
      assert.equal(onReturnOfferPage, null, "so no Smart Journey fare is shown there");
      assert.deepEqual(sent[1].body, { quoteReceipt: receipt }, "any other page sends the receipt only");
      assert.ok(onOrdinaryPage, "and still gets its offer");
      assert.deepEqual(sent[2].body, { quoteReceipt: receipt }, "a stray ?returnOffer= on another page is not sent");
      assert.ok(withStrayLink, "so it does not hide the offer there");
    }
    // An Empty Run special price in the receipt: no offer on top of it.
    const snapshot = buildEmptyRunPriceSnapshot({
      normalFare: { amountGbp: q.amount, journeyFareGbp: q.journeyFareGbp ?? q.amount, airportFixedCostsGbp: q.airportFixedCostsGbp ?? 0, nightWeekendSurchargeGbp: q.nightWeekendSurchargeGbp ?? 0 },
      discountedAmountGbp: Math.round(q.amount * 0.9),
      pickupLabel: P.cityHall.label,
      dropoffLabel: P.collegeGreen.label,
      pickup: P.cityHall,
      dropoff: P.collegeGreen,
      airportCode: null,
      fromAirport: false,
      durationMinutes: ROUTE.durationMinutes,
      vehicle: VEH,
    });
    assert.ok(snapshot, "a valid special-price snapshot");
    const special = await quoteLikeTheWorker(w, P.cityHall, P.collegeGreen, "2027-01-13", "11:00", { transferAmountGbp: Math.round(q.amount * 0.9), emptyRun: snapshot! });
    const onSpecial = await offerFor(w, special.receipt, P.cityHall, P.collegeGreen);
    assert.deepEqual([onSpecial.offer, onSpecial.reason], [null, "special_price"], "no Smart Journey fare on an Empty Run special price");
    ok("4. no stacking: a return-offer link refuses the offer and (authoritatively) the checkout, and the Worker is wired to it; the return-offer page (/book) sends the link with its offer request, so it shows no Smart Journey fare, and a stray link on any other page is ignored; an Empty Run special price gets no Smart Journey fare");
  }

  console.log(`\nAll surcharge-period checks passed (${passed}). Owner-pricing defaults with fictional test rules and switches; stand-in roads; no network; no fares printed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
