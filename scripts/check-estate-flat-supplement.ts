/**
 * Owner decision, 4 Dec 2026: the Estate supplement is a flat amount read from the dashboard
 * (Pricing → Estate uplift, currently £10), added to each leg AFTER journey surcharges
 * (night/weekend, Christmas) and after the Dublin adjustment and the Belfast International
 * minimum. The 5% return discount still applies to the whole vehicle fare. Airport access
 * and fixed airport charges stay separate and are never discounted or surcharged.
 *
 * Estate one way  = Saloon one way + supplement
 * Estate return   = Saloon return + 2 × supplement × (1 − 5%)
 *
 * Run: npx tsx scripts/check-estate-flat-supplement.ts
 */
import assert from "node:assert/strict";
import { roundGbp } from "../shared/gbp";
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../shared/owner-pricing-config";
import {
  calculateAirportToAirportQuote,
  calculatePointToPointQuote,
  calculateQuote,
} from "../src/lib/quote";

const SALOON = "Standard Saloon (1–4 passengers)" as const;
const ESTATE = "Estate Car (1–4 passengers)" as const;

function pricing(upliftGbp: number): OwnerPricingSettings {
  const base = defaultOwnerPricingSettings();
  return {
    ...base,
    estate: { ...base.estate, upliftGbp },
    christmas: { enabled: true, surchargeRate: 0.7, startMonthDay: "12-23", endMonthDay: "12-26" },
  };
}

const schedules = {
  weekdayDay: { outboundDate: "2027-02-10", outboundTime: "12:00" },
  night: { outboundDate: "2027-02-10", outboundTime: "23:00" },
  weekend: { outboundDate: "2027-02-13", outboundTime: "12:00" },
  christmas: { outboundDate: "2026-12-24", outboundTime: "12:00" },
} as const;

const returnSchedules = {
  weekdayDay: { ...schedules.weekdayDay, returnDate: "2027-02-17", returnTime: "12:00" },
  night: { ...schedules.night, returnDate: "2027-02-17", returnTime: "23:30" },
  christmas: { ...schedules.christmas, returnDate: "2026-12-25", returnTime: "12:00" },
} as const;

type Quote = { journeyFareGbp?: number | null; amountGbp: number; airportFixedCostsGbp?: number | null } | null;

let passed = 0;
function check(label: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`OK  ${label}`);
}

function expectOneWay(label: string, saloon: Quote, estate: Quote, sup: number) {
  assert.ok(saloon && estate, `${label}: quote missing`);
  assert.equal(estate.journeyFareGbp, roundGbp((saloon.journeyFareGbp ?? 0) + sup), `${label}: journey fare`);
  assert.equal(estate.airportFixedCostsGbp ?? 0, saloon.airportFixedCostsGbp ?? 0, `${label}: airport charges unchanged`);
}

function expectReturn(label: string, saloon: Quote, estate: Quote, sup: number) {
  assert.ok(saloon && estate, `${label}: quote missing`);
  assert.equal(
    estate.journeyFareGbp,
    roundGbp((saloon.journeyFareGbp ?? 0) + 2 * sup * 0.95),
    `${label}: return journey fare keeps the 5% discount on the whole fare`,
  );
  assert.equal(estate.airportFixedCostsGbp ?? 0, saloon.airportFixedCostsGbp ?? 0, `${label}: airport charges unchanged`);
}

for (const sup of [10, 12.5]) {
  const p = pricing(sup);
  // Airport transfers: Belfast International (minimum applies), Belfast City, Dublin (−7.5%).
  const airportRoutes = [
    { name: "City Hall → BFS", address: "Belfast City Hall, Belfast BT1 5GS", code: "BFS", metrics: { distanceKm: 26, durationMinutes: 30 } },
    { name: "City Hall → BHD", address: "Belfast City Hall, Belfast BT1 5GS", code: "BHD", metrics: { distanceKm: 6, durationMinutes: 12 } },
    { name: "Glengormley → DUB", address: "Glengormley, Newtownabbey BT36", code: "DUB", metrics: { distanceKm: 175, durationMinutes: 120 } },
  ] as const;

  for (const r of airportRoutes) {
    for (const fromAirport of [false, true]) {
      for (const [sname, schedule] of Object.entries(schedules)) {
        check(`£${sup} ${r.name}${fromAirport ? " (from airport)" : ""} ${sname}`, () => {
          const s = calculateQuote(r.address, r.code, SALOON, false, schedule, r.metrics, fromAirport, p) as Quote;
          const e = calculateQuote(r.address, r.code, ESTATE, false, schedule, r.metrics, fromAirport, p) as Quote;
          expectOneWay(`${r.name} ${sname}`, s, e, sup);
        });
      }
      for (const [sname, schedule] of Object.entries(returnSchedules)) {
        check(`£${sup} ${r.name}${fromAirport ? " (from airport)" : ""} return ${sname}`, () => {
          const s = calculateQuote(r.address, r.code, SALOON, true, schedule, r.metrics, fromAirport, p) as Quote;
          const e = calculateQuote(r.address, r.code, ESTATE, true, schedule, r.metrics, fromAirport, p) as Quote;
          expectReturn(`${r.name} return ${sname}`, s, e, sup);
        });
      }
    }
  }

  // Address to address.
  const p2pMetrics = { distanceKm: 40, durationMinutes: 45 };
  for (const [sname, schedule] of Object.entries(schedules)) {
    check(`£${sup} address-to-address ${sname}`, () => {
      const s = calculatePointToPointQuote("Lisburn BT27", "Bangor BT20", SALOON, false, schedule, p2pMetrics, null, undefined, p) as Quote;
      const e = calculatePointToPointQuote("Lisburn BT27", "Bangor BT20", ESTATE, false, schedule, p2pMetrics, null, undefined, p) as Quote;
      expectOneWay(`p2p ${sname}`, s, e, sup);
    });
  }
  for (const [sname, schedule] of Object.entries(returnSchedules)) {
    check(`£${sup} address-to-address return ${sname}`, () => {
      const s = calculatePointToPointQuote("Lisburn BT27", "Bangor BT20", SALOON, true, schedule, p2pMetrics, null, undefined, p) as Quote;
      const e = calculatePointToPointQuote("Lisburn BT27", "Bangor BT20", ESTATE, true, schedule, p2pMetrics, null, undefined, p) as Quote;
      expectReturn(`p2p return ${sname}`, s, e, sup);
    });
  }

  // Airport to airport.
  const a2aMetrics = { distanceKm: 190, durationMinutes: 130 };
  for (const [sname, schedule] of Object.entries(schedules)) {
    check(`£${sup} BFS → DUB airport-to-airport ${sname}`, () => {
      const s = calculateAirportToAirportQuote("BFS", "DUB", "Belfast International Airport", "Dublin Airport", SALOON, false, schedule, a2aMetrics, p) as Quote;
      const e = calculateAirportToAirportQuote("BFS", "DUB", "Belfast International Airport", "Dublin Airport", ESTATE, false, schedule, a2aMetrics, p) as Quote;
      expectOneWay(`a2a ${sname}`, s, e, sup);
    });
  }
}

check("the supplement is never surcharged: Christmas 70% applies to the Saloon part only", () => {
  const p = pricing(10);
  const m = { distanceKm: 6, durationMinutes: 12 };
  const normal = calculateQuote("Belfast City Hall, Belfast BT1 5GS", "BHD", ESTATE, false, schedules.weekdayDay, m, false, p)!;
  const xmas = calculateQuote("Belfast City Hall, Belfast BT1 5GS", "BHD", ESTATE, false, schedules.christmas, m, false, p)!;
  const saloonNormal = (normal.journeyFareGbp ?? 0) - 10;
  assert.equal(xmas.journeyFareGbp, roundGbp(saloonNormal * 1.7 + 10));
});

check("the supplement is read from the dashboard value, not hardcoded", () => {
  const m = { distanceKm: 6, durationMinutes: 12 };
  const at = (u: number) =>
    calculateQuote("Belfast City Hall, Belfast BT1 5GS", "BHD", ESTATE, false, schedules.weekdayDay, m, false, pricing(u))!.journeyFareGbp ?? 0;
  assert.equal(roundGbp(at(17) - at(10)), 7);
});

console.log(`\n${passed} Estate flat-supplement checks passed`);
