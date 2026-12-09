/**
 * BFS/BHD access + A2A fixed costs under universal distance pricing.
 * Legacy embed strip is retired (returns 0). Journey = road miles only.
 * Run: npx tsx scripts/check-bfs-bhd-surcharge-waiver.ts
 */
import assert from "node:assert/strict";
import {
  calculateAirportToAirportQuote,
  calculatePointToPointQuote,
  calculateQuote,
} from "../src/lib/quote";
import {
  getAirportLegFixedCostGbp,
  getAirportToAirportFixedCostGbp,
  getLegacyEmbeddedAccessFeeGbp,
  NI_AIRPORT_ACCESS_SURCHARGE_GBP,
} from "../shared/airport-fixed-costs";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { calculateUniversalSaloonJourneyFareGbp } from "../shared/universal-distance-pricing";

const S = SALOON_VEHICLE;
const CITY = "Belfast City Hall, Belfast BT1 5GS";
const bfs = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;
const bhd = SERVED_AIRPORTS.find((a) => a.code === "BHD")!;
const M17 = { distanceKm: 17 / 0.621371, durationMinutes: 32 };
const M4 = { distanceKm: 4 / 0.621371, durationMinutes: 12 };
/** Belfast centre → DUB ~98 road miles (long-distance calibration). */
const M98 = { distanceKm: 98 / 0.621371, durationMinutes: 120 };

assert.equal(NI_AIRPORT_ACCESS_SURCHARGE_GBP.BFS, 5);
assert.equal(NI_AIRPORT_ACCESS_SURCHARGE_GBP.BHD, 4);
assert.equal(getAirportLegFixedCostGbp("BFS", false), 0);
assert.equal(getAirportLegFixedCostGbp("BHD", false), 0);
assert.equal(getAirportLegFixedCostGbp("DUB", false), 4);
assert.equal(getAirportLegFixedCostGbp("DUB", true), 9);
// Legacy strip retired under universal distance pricing.
assert.equal(getLegacyEmbeddedAccessFeeGbp("BFS"), 0);
assert.equal(getLegacyEmbeddedAccessFeeGbp("BHD"), 0);

// Address ↔ airport: 0–4 mi → £29 journey (no embed strip)
// Belfast International has the owner-approved £45 Saloon minimum (23 Oct 2026; code default,
// the dashboard value is applied live). Belfast City has no minimum and stays on the £29 curve.
assert.equal(calculateQuote(CITY, "BFS", S, false, {}, M4, false)!.amount, 45);
assert.equal(calculateQuote(CITY, "BHD", S, false, {}, M4, false)!.amount, 29);
assert.equal(calculateQuote(CITY, "BFS", S, false, {}, null, false), null);

// Since ac02470a (24 Oct 2026, optional airport access) terminal access is a separate charge the
// customer chooses, not part of the fixed A2A cost (same rule #1096 applied to the A2A pricing tests).
assert.equal(getAirportToAirportFixedCostGbp("BFS", "BHD"), 0);
assert.equal(getAirportToAirportFixedCostGbp("BHD", "BFS"), 0);
const underlying = calculatePointToPointQuote(
  bfs.formattedAddress,
  bhd.formattedAddress,
  S,
  false,
  {},
  M17,
)!;
assert.equal(underlying.amount, calculateUniversalSaloonJourneyFareGbp(17));
const bfsBhd = calculateAirportToAirportQuote(
  "BFS",
  "BHD",
  bfs.formattedAddress,
  bhd.formattedAddress,
  S,
  false,
  {},
  M17,
)!;
const bhdBfs = calculateAirportToAirportQuote(
  "BHD",
  "BFS",
  bhd.formattedAddress,
  bfs.formattedAddress,
  S,
  false,
  {},
  M17,
)!;
assert.equal(bfsBhd.journeyFareGbp, underlying.amount);
// Terminal access is optional and added at checkout (ac02470a; same as #1096's A2A checks).
assert.equal(bfsBhd.airportFixedCostsGbp, 0);
assert.equal(bhdBfs.airportFixedCostsGbp, 0);
assert.equal(bfsBhd.amount, underlying.amount);
assert.equal(bhdBfs.amount, underlying.amount);

// Dublin: ~98 mi → interpolated Saloon journey + fixed
const dubDrop = calculateQuote(CITY, "DUB", S, false, {}, M98, false)!;
const dubPick = calculateQuote(CITY, "DUB", S, false, {}, M98, true)!;
assert.equal(dubDrop.journeyFareGbp, 204);
assert.equal(dubDrop.airportFixedCostsGbp, 4);
assert.equal(dubDrop.amount, 208);
assert.equal(dubPick.airportFixedCostsGbp, 9);
assert.equal(dubPick.amount, 213);

console.log("OK  universal distance + A2A fixed costs + Dublin fixed costs");
