/**
 * Smart Journey Stage 2b: configurable pricing (owner-only).
 * Isolated: in-memory storage, deterministic stand-in routes and fares, every outside network call refused.
 *
 * Run: npx tsx scripts/check-smart-journey-pricing.ts
 */
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import {
  bestSmartJourneyOffer,
  DEFAULT_SJ_PRICING_SETTINGS,
  driveKeyOf,
  normalizeSjPricingOverride,
  normalizeSjPricingSettings,
  priceSmartJourneyLeg,
  vehicleClassOf,
  type SjPricedOffer,
  type SjPricingSettings,
} from "../shared/smart-journey-pricing";
import { handleOwnerSmartJourney, isOwnerSmartJourneyPath } from "../workers/addresses/src/smart-journey-handlers";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

const S = normalizeSjPricingSettings({});
const good = { rating: "good" as const, matchType: "full_route" as const, extraMiles: 1, discountEligible: true, provisional: false, routesVerified: true };
const fare = (normalFareGbp: number, airportChargesGbp = 0) => ({ normalFareGbp, airportChargesGbp, vehicle: "standard" as const });
const price = (over: Partial<typeof good> = {}, f = fare(100), settings: SjPricingSettings = S, override: Parameters<typeof priceSmartJourneyLeg>[0]["override"] = null) =>
  priceSmartJourneyLeg({ settings, match: { ...good, ...over }, fare: f, override });
const offer = (r: ReturnType<typeof price>): SjPricedOffer => {
  assert.equal(r.offer, true, JSON.stringify(r));
  return r as SjPricedOffer;
};

async function main() {
  // ── Pure pricing rules ──────────────────────────────────────────────────────────────────
  {
    assert.deepEqual(
      Object.keys(DEFAULT_SJ_PRICING_SETTINGS).sort(),
      ["cardFeeFixedGbp", "cardFeePercent", "fullRouteDiscountPercent", "maxDiscountPercent", "minimumContributionGbp", "minimumFareGbp", "minimumSavingGbp", "partialRouteDiscountPercent", "runningCostPerMileGbp"],
      "exactly the settings agreed: discounts, minimum fares, running costs, card fees, minimum contribution, minimum saving",
    );
    assert.ok(!/hour|perminute|earnings/i.test(JSON.stringify(Object.keys(normalizeSjPricingSettings({ hourlyTargetGbp: 30, earningsPerHour: 25 })))), "no hourly earnings target, and none can be added");
    ok("settings: discounts, minimum fares, running costs and minimum contribution; no hourly earnings target");
  }
  {
    const full = offer(price());
    assert.equal(full.priceGbp, 80);
    assert.equal(full.discountSource, "full_route");
    const partial = offer(price({ matchType: "partial_route" }));
    assert.equal(partial.priceGbp, 90);
    assert.equal(partial.discountSource, "partial_route");
    ok("full-route fit 20% off (£100 → £80); partial-route fit 10% off (£100 → £90)");
  }
  {
    const r = offer(price({}, fare(100, 10)));
    assert.equal(r.priceGbp, 82, "£10 airport charges stay full; 20% off the other £90");
    assert.deepEqual(r.costs, { runningGbp: 0.25, airportGbp: 10, tollsAndOtherGbp: 0, cardFeeGbp: 1.43 }, "1 mile × £0.25, £10 airport charges, card fee 1.5% of £82 + 20p");
    assert.equal(r.extraCostGbp, 11.68);
    ok("airport charges are never discounted and count as a cost, with the card fee");
  }
  {
    const r = offer(price({}, fare(45)));
    assert.equal(r.priceGbp, 40, "£36 would be under the £40 standard minimum");
    assert.equal(r.floorReason, "vehicle_minimum");
    assert.equal(r.floorApplied, true);
    const exec = offer(price({}, { normalFareGbp: 200, airportChargesGbp: 0, vehicle: "business" }));
    assert.equal(exec.priceGbp, 160);
    const execFloor = offer(price({}, { normalFareGbp: 80, airportChargesGbp: 0, vehicle: "business" }));
    assert.equal(execFloor.priceGbp, 70, "Business Class minimum £70");
    ok("vehicle minimum fare is a floor, per vehicle");
  }
  {
    const r = offer(price({ matchType: "partial_route", extraMiles: 200 }, fare(75)));
    // £50 running + card fee on the price + £15 contribution → floor £66.19; 10% off £75 = £67.50 → £67.
    assert.equal(r.priceGbp, 67);
    assert.equal(r.floorGbp, 66.19);
    assert.equal(r.floorReason, "contribution");
    assert.ok(r.contributionGbp >= S.minimumContributionGbp, `contribution ${r.contributionGbp}`);
    const floored = offer(price({ matchType: "partial_route", extraMiles: 220 }, fare(78)));
    assert.equal(floored.priceGbp, 72, "£55 running + card fee + £15 → £71.27 floor beats 10% off £78 (£70)");
    assert.equal(floored.floorApplied, true);
    assert.ok(floored.contributionGbp >= S.minimumContributionGbp);
    const noFee = offer(price({ matchType: "partial_route", extraMiles: 220 }, fare(78), { ...S, cardFeePercent: 0, cardFeeFixedGbp: 0 }));
    assert.equal(noFee.priceGbp, 70, "without a card fee the floor is exactly £70");
    ok("minimum incremental contribution after running cost, airport charges and the card fee");
  }
  {
    const r = price({}, fare(42));
    assert.equal(r.offer, false);
    assert.equal(r.reason, "no_saving", "floor £40 leaves only £2 saving, under the £5 minimum");
    assert.match(r.explanation.join(" "), /under your £5 minimum/);
    const none = price({}, fare(38));
    assert.equal(none.offer, false, "normal fare already under the floor: normal fare shown");
    ok("no offer when the saving is under the minimum saving: the customer just sees the normal fare");
  }
  {
    for (const n of [57.4, 63.99, 101.5, 333.33]) {
      const r = offer(price({}, fare(n)));
      assert.equal(r.priceGbp, Math.round(r.priceGbp), "whole pounds");
      assert.ok(r.priceGbp < n && r.priceGbp >= 40);
    }
    ok("prices are whole pounds, under the normal fare and on or above the floor");
  }
  {
    const no = price({}, fare(100), S, { noOffer: true, setAt: "x" });
    assert.equal(no.offer, false);
    assert.equal(no.reason, "override_no_offer");
    const d = offer(price({}, fare(100), S, { discountPercent: 25, setAt: "x" }));
    assert.equal(d.priceGbp, 75);
    assert.equal(d.discountSource, "override");
    const capped = offer(price({}, fare(100), S, { discountPercent: 45, setAt: "x" }));
    assert.equal(capped.priceGbp, 70, "override still capped at the 30% maximum");
    const ownMin = offer(price({}, fare(100), S, { minimumPriceGbp: 85, setAt: "x" }));
    assert.equal(ownMin.priceGbp, 85);
    assert.equal(ownMin.floorReason, "override_minimum");
    const lowMin = offer(price({ matchType: "partial_route", extraMiles: 140 }, fare(60), S, { discountPercent: 30, minimumPriceGbp: 0, setAt: "x" }));
    assert.equal(lowMin.priceGbp, 51, "a £0 own minimum can't go under the safeguards: £35 running + fee + £15 contribution");
    const atCost = price({ matchType: "partial_route", extraMiles: 200 }, fare(60), S, { discountPercent: 30, setAt: "x" });
    assert.equal(atCost.offer, false, "costs above the normal fare: no offer rather than a loss");
    const fixed = offer(price({}, fare(100), S, { fixedFareGbp: 85, setAt: "x" }));
    assert.equal(fixed.priceGbp, 85);
    assert.equal(fixed.discountSource, "fixed_fare");
    const tooLow = offer(price({}, fare(100), S, { fixedFareGbp: 50, setAt: "x" }));
    assert.equal(tooLow.priceGbp, 70, "a fixed fare is raised to the 30% maximum discount");
    assert.equal(tooLow.floorReason, "max_discount");
    assert.equal(price({}, fare(100), S, { fixedFareGbp: 120, setAt: "x" }).offer, false, "a fixed fare above the normal fare is no saving");
    const tolls = offer(price({ matchType: "partial_route" }, fare(60), S, { extraCostsGbp: 30, setAt: "x" }));
    assert.equal(tolls.priceGbp, 54);
    assert.equal(tolls.costs.tollsAndOtherGbp, 30);
    assert.ok(tolls.contributionGbp >= 15);
    const tolls2 = price({ matchType: "partial_route" }, fare(60), S, { extraCostsGbp: 40, setAt: "x" });
    assert.equal(tolls2.offer, false, "£40 tolls push the floor to £57: a £3 saving is under the minimum");
    ok("per-drive overrides: no offer, own discount, fixed fare, own minimum, tolls; always inside the safeguards; never at a loss");
  }
  {
    for (const [over, why] of [
      [{ rating: "possible" }, /planning, never offered automatically/],
      [{ provisional: true }, /unconfirmed booking: never discounted/],
      [{ provisional: true, rating: "possible" }, /never discounted/],
      [{ discountEligible: false }, /cannot carry a discount/],
      [{ routesVerified: false }, /not verified/],
      [{ extraMiles: null }, /extra miles unknown/],
    ] as const) {
      const r = price(over as never);
      assert.equal(r.offer, false);
      assert.equal(r.reason, "not_eligible");
      assert.match(r.explanation[0], why);
    }
    const ownPrice = price({ provisional: true }, fare(100), S, { fixedFareGbp: 80, setAt: "x" });
    assert.equal(ownPrice.offer, false, "even your own drive price never discounts a provisional fit");
    ok("only Good, confirmed, road-checked fits are priced; Possible stays planning-only; provisional never discounted");
  }
  {
    const n = normalizeSjPricingSettings({ fullRouteDiscountPercent: 80, partialRouteDiscountPercent: -5, maxDiscountPercent: 25, minimumFareGbp: { standard: -3, business: 99999 }, runningCostPerMileGbp: { estate: "0.3" }, minimumContributionGbp: 12.345, extra: 1 });
    assert.equal(n.maxDiscountPercent, 25);
    assert.equal(n.fullRouteDiscountPercent, 25, "a discount never exceeds the maximum");
    assert.equal(n.partialRouteDiscountPercent, 0);
    assert.equal(n.minimumFareGbp.standard, 0);
    assert.equal(n.minimumFareGbp.business, 2000);
    assert.equal(n.minimumFareGbp.estate, 45, "missing values keep their defaults");
    assert.equal(n.runningCostPerMileGbp.estate, 0.3);
    assert.equal(n.minimumContributionGbp, 12.35);
    assert.equal("extra" in n, false);
    ok("settings are clamped to safe ranges, unknown keys dropped");
  }
  {
    const now = new Date("2026-12-14T21:00:00Z");
    assert.equal(normalizeSjPricingOverride({ driveKey: "nope" }, now).ok, false);
    assert.equal(normalizeSjPricingOverride({ driveKey: "SJ-1>end" }, now).ok, false, "an override needs something set");
    const bad = normalizeSjPricingOverride({ driveKey: "SJ-1>end", discountPercent: 70 }, now);
    assert.equal(bad.ok, false);
    assert.equal(normalizeSjPricingOverride({ driveKey: "SJ-1>end", discountPercent: 10, fixedFareGbp: 50 }, now).ok, false, "discount or fixed fare, not both");
    const fx = normalizeSjPricingOverride({ driveKey: "SJ-1>end", fixedFareGbp: "55.5", extraCostsGbp: 8.4 }, now);
    assert.ok(fx.ok && fx.override?.fixedFareGbp === 55.5 && fx.override.extraCostsGbp === 8.4);
    const good1 = normalizeSjPricingOverride({ driveKey: "SJ-1>manual:abc:2026-12-20", discountPercent: "15", note: " Quiet day " }, now);
    assert.ok(good1.ok && good1.override?.discountPercent === 15 && good1.override.note === "Quiet day");
    assert.ok(normalizeSjPricingOverride({ driveKey: "manual:960c7869@2026-12-16>manual:960c7869@2026-12-18", noOffer: true }, now).ok, "manual occurrence ids (with @) are accepted");
    assert.equal(normalizeSjPricingOverride({ driveKey: "a b>c", noOffer: true }, now).ok, false);
    const clear = normalizeSjPricingOverride({ driveKey: "start>SJ-2", clear: true }, now);
    assert.ok(clear.ok && clear.override === null);
    assert.equal(driveKeyOf({ prevId: null, nextId: "SJ-2" }), "start>SJ-2");
    ok("override validation and stable drive keys (the commitments either side of the drive)");
  }
  {
    assert.equal(vehicleClassOf("Standard Saloon (1–4 passengers)"), "standard");
    assert.equal(vehicleClassOf("Business Class (Mercedes E-Class or similar)"), "business");
    assert.equal(vehicleClassOf("Estate (1–4 passengers, extra luggage)"), "estate");
    const best = bestSmartJourneyOffer([
      { shiftMinutes: 30, offer: price({}, fare(100)) },
      { shiftMinutes: 0, offer: price({ matchType: "partial_route" }, fare(100)) },
      { shiftMinutes: 0, offer: price({}, fare(100)) },
      { shiftMinutes: 0, offer: price({ rating: "possible" }, fare(100)) },
    ]);
    assert.equal(best?.offer.priceGbp, 80);
    assert.equal(best?.shiftMinutes, 0, "same price: the smaller time change wins");
    assert.equal(bestSmartJourneyOffer([{ shiftMinutes: 0, offer: price({ rating: "possible" }) }]), null);
    ok("best offer: lowest price, then the smallest time change; vehicle classes from the quote tool's labels");
  }

  // ── Owner routes (isolated storage) ─────────────────────────────────────────────────────
  const data = new Map<string, string>();
  const written: string[] = [];
  const kv = {
    async get(key: string, type?: string) {
      const v = data.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      written.push(key);
      data.set(key, value);
    },
    async delete(key: string) {
      written.push(key);
      data.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  } as unknown as KVNamespace;
  const OWNER_KEY = "isolated-owner-key-for-stage-2b-tests";
  const env = { OWNER_ACCESS_KEY: OWNER_KEY, TRACKING_STORE: kv } as never;
  const roads: SjRouteProvider = async (a, b) => {
    const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
    return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
  };
  const quoted: Record<string, unknown>[] = [];
  const deps = {
    routes: roads,
    now: () => new Date("2026-12-14T09:00:00Z"),
    newId: (() => {
      let i = 0;
      return () => `id${++i}`;
    })(),
    normalFare: async (body: Record<string, unknown>) => {
      quoted.push(body);
      return { ok: true as const, amount: 70, vehicleType: "Standard Saloon (1–4 passengers)", returnJourney: false, airportFixedCostsGbp: 0, payload: {} };
    },
  };
  const call = async (method: string, path: string, body?: unknown, key: string | null = OWNER_KEY) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (key) headers["X-Owner-Key"] = key;
    const r = await handleOwnerSmartJourney(new Request(`https://worker.invalid${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, deps);
    return r as { status: number; body: Record<string, any> };
  };
  const DAY = "2026-12-20";
  const CITY = { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 };
  const NEWRY = { label: "Newry BT35", lat: 54.1751, lng: -6.3402 };
  const LISBURN = { label: "Lisburn BT28", lat: 54.5162, lng: -6.058 };

  {
    assert.ok(isOwnerSmartJourneyPath("/owner/smart-journey/pricing"));
    assert.ok(isOwnerSmartJourneyPath("/api/owner/smart-journey/pricing/preview"));
    assert.ok(!isOwnerSmartJourneyPath("/smart-journey/pricing"), "no customer path");
    for (const [m, p] of [["GET", "/owner/smart-journey/pricing"], ["POST", "/owner/smart-journey/pricing"], ["POST", "/owner/smart-journey/pricing/preview"]] as const) {
      assert.equal((await call(m, p, m === "POST" ? {} : undefined, null)).status, 401);
      assert.equal((await call(m, p, m === "POST" ? {} : undefined, "wrong")).status, 401);
    }
    assert.equal(written.length, 0);
    ok("pricing routes refuse without the owner key; owner paths only");
  }
  {
    const g = await call("GET", "/owner/smart-journey/pricing");
    assert.equal(g.status, 200);
    assert.deepEqual(g.body.settings, DEFAULT_SJ_PRICING_SETTINGS);
    assert.deepEqual(g.body.overrides, {});
    const s = await call("POST", "/owner/smart-journey/pricing", { settings: { partialRouteDiscountPercent: 15, minimumFareGbp: { standard: 45 } }, ifVersion: g.body.version });
    assert.equal(s.status, 200);
    assert.equal(s.body.settings.partialRouteDiscountPercent, 15);
    assert.equal(s.body.settings.minimumFareGbp.standard, 45);
    assert.equal(s.body.settings.minimumFareGbp.business, 70, "other values kept");
    const stale = await call("POST", "/owner/smart-journey/pricing", { settings: { fullRouteDiscountPercent: 5 }, ifVersion: g.body.version });
    assert.equal(stale.status, 409, "a stale save is refused");
    const o = await call("POST", "/owner/smart-journey/pricing", { override: { driveKey: "start>manual:x:2026-12-20", discountPercent: 25, note: "quiet" } });
    assert.equal(o.status, 200);
    assert.equal(o.body.overrides["start>manual:x:2026-12-20"].discountPercent, 25);
    const badO = await call("POST", "/owner/smart-journey/pricing", { override: { driveKey: "start>x", discountPercent: 99 } });
    assert.equal(badO.status, 422);
    const cleared = await call("POST", "/owner/smart-journey/pricing", { override: { driveKey: "start>manual:x:2026-12-20", clear: true } });
    assert.deepEqual(cleared.body.overrides, {});
    assert.deepEqual([...new Set(written)], ["smart-journey:pricing:v1"], "writes only its own key");
    ok("settings and overrides saved separately under smart-journey:pricing:v1; stale saves refused");
  }
  {
    const planned = await call("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Available: Belfast to Newry", date: DAY, time: "11:00", from: CITY, to: NEWRY });
    assert.equal(planned.status, 201);
    const full = await call("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: CITY, to: NEWRY, date: DAY, time: "11:00", type: "standard" }, passengers: 2, suitcases: 2 });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(full.body.fare.source, "quote_tool");
    assert.equal(full.body.fare.normalFareGbp, 70);
    assert.equal(quoted.at(-1)?.passengers, 2);
    assert.equal(quoted.at(-1)?.returnJourney, false);
    assert.ok(full.body.offer, JSON.stringify(full.body.candidates?.map((c: any) => c.offer)));
    assert.equal(full.body.offer.discountSource, "full_route");
    assert.equal(full.body.offer.priceGbp, 56, "20% off £70");
    assert.match(full.body.note, /Owner preview only/);
    const key = full.body.offer.driveKey;
    assert.match(key, />/);

    const entered = await call("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: CITY, to: NEWRY, date: DAY, time: "11:00", type: "standard" }, normalFareGbp: 120, vehicle: "estate" });
    assert.equal(entered.body.fare.source, "entered");
    assert.equal(entered.body.offer.priceGbp, 96);

    await call("POST", "/owner/smart-journey/pricing", { override: { driveKey: key, noOffer: true } });
    const blocked = await call("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: CITY, to: NEWRY, date: DAY, time: "11:00", type: "standard" } });
    assert.equal(blocked.body.offer, null);
    assert.equal(blocked.body.candidates[0].offer.reason, "override_no_offer");
    await call("POST", "/owner/smart-journey/pricing", { override: { driveKey: key, clear: true } });

    const none = await call("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: LISBURN, to: CITY, date: "2026-12-21", time: "09:00", type: "standard" } });
    assert.equal(none.body.offer, null);
    assert.match(none.body.reason, /No empty drive fits/);
    ok("preview: normal fare from the quote tool (or entered), offer per fitting drive, overrides respected, nothing saved");
  }
  {
    written.length = 0;
    await call("POST", "/owner/smart-journey/pricing/preview", { enquiry: { from: CITY, to: NEWRY, date: DAY, time: "11:00", type: "standard" } });
    assert.deepEqual(written, [], "the preview writes nothing");
    const users = execSync('grep -rlE "smart-journey-pricing" src workers/addresses/src shared --include=*.ts --include=*.tsx || true', { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .filter((f) => !/shared\/smart-journey-pricing\.ts$/.test(f))
      .sort();
    assert.deepEqual(
      users,
      ["src/lib/smart-journey-api.ts", "workers/addresses/src/smart-journey-handlers.ts", "workers/addresses/src/smart-journey-offers.ts"],
      "only the owner routes, the owner dashboard and the Stage 2c optional offer (off unless switched on) use Smart Journey pricing",
    );
    const handlers = execSync("cat workers/addresses/src/smart-journey-handlers.ts", { encoding: "utf8" });
    for (const forbidden of ["savePaidBookingRecord", "createStripeCheckoutSession", "sendEmail", "sendWhatsApp", "reservationLedger"]) {
      assert.ok(!handlers.includes(forbidden), `owner pricing never calls ${forbidden}`);
    }
    ok("dormant for customers: only the owner routes and dashboard use it; no booking, payment, message or reservation calls");
  }

  console.log(`\nAll ${passed} Smart Journey pricing checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
