/**
 * Luggage change must switch Saloon ↔ Estate and the fare together.
 * Stale Worker fare splits from the previous vehicle must never paint.
 * Run: npx tsx scripts/check-quote-vehicle-fare-refresh.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  EXPRESS_DROP_OFF_FEES_GBP,
  composeFareWithExpressDropOff,
} from "../shared/express-drop-off";
import { UNIVERSAL_ESTATE_PREMIUM_GBP } from "../shared/universal-distance-pricing";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import {
  resolveDisplayJourneyFareGbp,
  serverFareAppliesToParty,
  type ServerFarePartyParts,
} from "../src/lib/quote-display-fare";
import { calculateQuote } from "../src/lib/quote";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import {
  ESTATE_VEHICLE,
  SALOON_VEHICLE,
  selectVehicleForParty,
} from "../src/lib/vehicle-selection";

const root = path.resolve(import.meta.dirname, "..");
const cityHall = "Belfast City Hall, Belfast BT1 5GS";
const cityBfsMetrics = { distanceKm: 14 / 0.621371, durationMinutes: 25 };
const cityBhdMetrics = { distanceKm: 4 / 0.621371, durationMinutes: 12 };

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function journeyFare(quote: { journeyFareGbp?: number; amount: number }): number {
  return typeof quote.journeyFareGbp === "number" ? quote.journeyFareGbp : quote.amount;
}

function staleSaloonParts(saloonFare: number): ServerFarePartyParts {
  return {
    journeyFareGbp: saloonFare,
    airportFixedCostsGbp: 0,
    amountGbp: saloonFare,
    vehicleType: SALOON_VEHICLE,
    passengers: 2,
    suitcases: 2,
  };
}

console.log("=== Estate premium stays the configured uplift in the pricing engine ===");
{
  assert.equal(defaultOwnerPricingSettings().estate.upliftGbp, UNIVERSAL_ESTATE_PREMIUM_GBP);
  assert.equal(selectVehicleForParty(2, 2), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(2, 3), ESTATE_VEHICLE);
  console.log("OK  2p/2 bags = Saloon; 2p/3 bags = Estate; premium uses the configured uplift");
}

console.log("\n=== Configured uplifts reach the customer calculator and vehicle-switch display ===");
for (const upliftGbp of [7, 10]) {
  const pricing = { ...defaultOwnerPricingSettings(), estate: { upliftGbp } };
  const saloon = calculateQuote(cityHall, "BHD", SALOON_VEHICLE, false, {}, cityBhdMetrics, false, pricing);
  const estate = calculateQuote(cityHall, "BHD", ESTATE_VEHICLE, false, {}, cityBhdMetrics, false, pricing);
  assert.ok(saloon && estate);
  assert.equal(journeyFare(estate) - journeyFare(saloon), pricing.estate.upliftGbp);
  const displayed = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: estate.journeyFareGbp ?? estate.amount,
    liveAmountGbp: estate.amount,
    serverFareParts: staleSaloonParts(journeyFare(saloon)),
    passengers: 2,
    suitcases: 3,
    vehicleType: ESTATE_VEHICLE,
  });
  assert.equal(displayed, journeyFare(estate));
  console.log(`OK  configured £${upliftGbp} uplift survives Saloon → Estate display refresh`);
}

console.log("\n=== BFS: luggage Saloon → Estate changes fare immediately by the uplift ===");
{
  const saloon = calculateQuote(cityHall, "BFS", SALOON_VEHICLE, false, {}, cityBfsMetrics);
  const estate = calculateQuote(cityHall, "BFS", ESTATE_VEHICLE, false, {}, cityBfsMetrics);
  assert.ok(saloon && estate);
  const saloonFare = journeyFare(saloon);
  const estateFare = journeyFare(estate);
  assert.equal(estateFare, saloonFare + UNIVERSAL_ESTATE_PREMIUM_GBP, "BFS Estate journey = Saloon + configured uplift");

  const afterLuggageChange = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: estate.journeyFareGbp ?? estate.amount,
    liveAmountGbp: estate.amount,
    serverFareParts: staleSaloonParts(saloonFare),
    passengers: 2,
    suitcases: 3,
    vehicleType: ESTATE_VEHICLE,
  });
  assert.equal(afterLuggageChange, estateFare);
  assert.notEqual(afterLuggageChange, saloonFare);
  assert.equal(afterLuggageChange! - saloonFare, UNIVERSAL_ESTATE_PREMIUM_GBP);

  const backToSaloon = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: saloon.journeyFareGbp ?? saloon.amount,
    liveAmountGbp: saloon.amount,
    serverFareParts: {
      ...staleSaloonParts(estateFare),
      vehicleType: ESTATE_VEHICLE,
      suitcases: 3,
    },
    passengers: 2,
    suitcases: 2,
    vehicleType: SALOON_VEHICLE,
  });
  assert.equal(backToSaloon, saloonFare);

  const authoritativeSaloon = calculateAuthoritativeWebsiteQuote({
    pickupAddress: cityHall,
    dropoffAddress: "Belfast International Airport",
    airportCode: "BFS",
    fromAirport: false,
    passengers: 2,
    suitcases: 2,
    returnJourney: false,
    routeMetrics: cityBfsMetrics,
  });
  const authoritativeEstate = calculateAuthoritativeWebsiteQuote({
    pickupAddress: cityHall,
    dropoffAddress: "Belfast International Airport",
    airportCode: "BFS",
    fromAirport: false,
    passengers: 2,
    suitcases: 3,
    returnJourney: false,
    routeMetrics: cityBfsMetrics,
  });
  assert.equal(authoritativeSaloon.ok, true);
  assert.equal(authoritativeEstate.ok, true);
  if (authoritativeSaloon.ok && authoritativeEstate.ok) {
    assert.match(authoritativeSaloon.vehicleType, /Saloon/i);
    assert.match(authoritativeEstate.vehicleType, /Estate/i);
    const sFare = authoritativeSaloon.journeyFareGbp ?? authoritativeSaloon.amount;
    const eFare = authoritativeEstate.journeyFareGbp ?? authoritativeEstate.amount;
    assert.equal(eFare - sFare, UNIVERSAL_ESTATE_PREMIUM_GBP);
  }
  console.log(`OK  BFS Saloon £${saloonFare} → Estate £${estateFare}`);
}

console.log("\n=== BHD: same luggage switch is immediately the configured uplift ===");
{
  const saloon = calculateQuote(cityHall, "BHD", SALOON_VEHICLE, false, {}, cityBhdMetrics);
  const estate = calculateQuote(cityHall, "BHD", ESTATE_VEHICLE, false, {}, cityBhdMetrics);
  assert.ok(saloon && estate);
  assert.equal(journeyFare(estate), journeyFare(saloon) + UNIVERSAL_ESTATE_PREMIUM_GBP);

  const displayed = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: estate.journeyFareGbp ?? estate.amount,
    liveAmountGbp: estate.amount,
    serverFareParts: staleSaloonParts(journeyFare(saloon)),
    passengers: 2,
    suitcases: 4,
    vehicleType: ESTATE_VEHICLE,
  });
  assert.equal(displayed, journeyFare(estate));
  console.log(`OK  BHD Saloon £${journeyFare(saloon)} → Estate £${journeyFare(estate)}`);
}

console.log("\n=== Express £5 / £4 stay separate from the vehicle fare ===");
{
  const saloon = calculateQuote(cityHall, "BFS", SALOON_VEHICLE, false, {}, cityBfsMetrics)!;
  const estate = calculateQuote(cityHall, "BFS", ESTATE_VEHICLE, false, {}, cityBfsMetrics)!;
  const saloonJourney = journeyFare(saloon);
  const estateJourney = journeyFare(estate);

  const saloonExpress = composeFareWithExpressDropOff({
    transferFareGbp: saloonJourney,
    expressDropOffFeeGbp: EXPRESS_DROP_OFF_FEES_GBP.BFS,
  });
  const estateExpress = composeFareWithExpressDropOff({
    transferFareGbp: estateJourney,
    expressDropOffFeeGbp: EXPRESS_DROP_OFF_FEES_GBP.BFS,
  });
  assert.equal(saloonExpress.expressDropOffFeeGbp, 5);
  assert.equal(estateExpress.expressDropOffFeeGbp, 5);
  assert.equal(estateExpress.transferFareGbp, saloonExpress.transferFareGbp + UNIVERSAL_ESTATE_PREMIUM_GBP);
  assert.equal(estateExpress.totalGbp, saloonExpress.totalGbp + UNIVERSAL_ESTATE_PREMIUM_GBP);

  const saloonFree = composeFareWithExpressDropOff({
    transferFareGbp: saloonJourney,
    expressDropOffFeeGbp: 0,
  });
  const estateFree = composeFareWithExpressDropOff({
    transferFareGbp: estateJourney,
    expressDropOffFeeGbp: 0,
  });
  assert.equal(saloonFree.totalGbp, saloonJourney);
  assert.equal(estateFree.totalGbp, estateJourney);
  assert.equal(estateFree.totalGbp, saloonFree.totalGbp + UNIVERSAL_ESTATE_PREMIUM_GBP);

  const bhdSaloon = calculateQuote(cityHall, "BHD", SALOON_VEHICLE, false, {}, cityBhdMetrics)!;
  const bhdEstate = calculateQuote(cityHall, "BHD", ESTATE_VEHICLE, false, {}, cityBhdMetrics)!;
  const bhdSaloonExpress = composeFareWithExpressDropOff({
    transferFareGbp: journeyFare(bhdSaloon),
    expressDropOffFeeGbp: EXPRESS_DROP_OFF_FEES_GBP.BHD,
  });
  const bhdEstateExpress = composeFareWithExpressDropOff({
    transferFareGbp: journeyFare(bhdEstate),
    expressDropOffFeeGbp: EXPRESS_DROP_OFF_FEES_GBP.BHD,
  });
  assert.equal(bhdSaloonExpress.expressDropOffFeeGbp, 4);
  assert.equal(bhdEstateExpress.totalGbp, bhdSaloonExpress.totalGbp + UNIVERSAL_ESTATE_PREMIUM_GBP);
  console.log("OK  BFS +£5 / BHD +£4 stay on top of the vehicle journey fare");
}

console.log("\n=== Return journeys keep Estate = Saloon + configured uplift on the one-way fare ===");
{
  const oneWaySaloon = calculateQuote(cityHall, "BFS", SALOON_VEHICLE, false, {}, cityBfsMetrics);
  const oneWayEstate = calculateQuote(cityHall, "BFS", ESTATE_VEHICLE, false, {}, cityBfsMetrics);
  const returnSaloon = calculateQuote(cityHall, "BFS", SALOON_VEHICLE, true, {}, cityBfsMetrics);
  const returnEstate = calculateQuote(cityHall, "BFS", ESTATE_VEHICLE, true, {}, cityBfsMetrics);
  assert.ok(oneWaySaloon && oneWayEstate && returnSaloon && returnEstate);
  assert.equal(journeyFare(oneWayEstate), journeyFare(oneWaySaloon) + UNIVERSAL_ESTATE_PREMIUM_GBP);
  assert.ok(journeyFare(returnEstate) > journeyFare(returnSaloon));
  const displayed = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: returnEstate.journeyFareGbp ?? returnEstate.amount,
    liveAmountGbp: returnEstate.amount,
    serverFareParts: {
      ...staleSaloonParts(journeyFare(returnSaloon)),
      vehicleType: SALOON_VEHICLE,
    },
    passengers: 2,
    suitcases: 3,
    vehicleType: ESTATE_VEHICLE,
  });
  assert.equal(displayed, journeyFare(returnEstate));
  console.log(
    `OK  BFS return uses Estate fare £${journeyFare(returnEstate)} immediately (not stale £${journeyFare(returnSaloon)})`,
  );
}

console.log("\n=== Date/time change drops a stale Worker fare immediately ===");
{
  const weekday = calculateQuote(
    cityHall,
    "BFS",
    SALOON_VEHICLE,
    false,
    { outboundDate: "2026-08-19", outboundTime: "10:00" },
    cityBfsMetrics,
  );
  const saturday = calculateQuote(
    cityHall,
    "BFS",
    SALOON_VEHICLE,
    false,
    { outboundDate: "2026-08-22", outboundTime: "10:00" },
    cityBfsMetrics,
  );
  assert.ok(weekday && saturday);
  const weekdayFare = journeyFare(weekday);
  const saturdayFare = journeyFare(saturday);
  assert.equal(saturdayFare, Math.round(weekdayFare * 1.1 * 100) / 100);

  const staleWeekday: ServerFarePartyParts = {
    journeyFareGbp: weekdayFare,
    airportFixedCostsGbp: 0,
    nightWeekendSurchargeGbp: 0,
    amountGbp: weekdayFare,
    vehicleType: SALOON_VEHICLE,
    passengers: 2,
    suitcases: 2,
    outboundDate: "2026-08-19",
    outboundTime: "10:00",
    returnJourney: false,
  };
  assert.equal(
    serverFareAppliesToParty(staleWeekday, {
      passengers: 2,
      suitcases: 2,
      vehicleType: SALOON_VEHICLE,
      outboundDate: "2026-08-22",
      outboundTime: "10:00",
      returnJourney: false,
    }),
    false,
  );
  const displayed = resolveDisplayJourneyFareGbp({
    liveJourneyFareGbp: saturday.journeyFareGbp ?? saturday.amount,
    liveAmountGbp: saturday.amount,
    serverFareParts: staleWeekday,
    passengers: 2,
    suitcases: 2,
    vehicleType: SALOON_VEHICLE,
    outboundDate: "2026-08-22",
    outboundTime: "10:00",
    returnJourney: false,
  });
  assert.equal(displayed, saturdayFare);
  assert.notEqual(displayed, weekdayFare);
  console.log(`OK  Saturday live fare £${saturdayFare} wins over stale weekday £${weekdayFare}`);
}

console.log("\n=== QuoteCard drops stale server fares when the vehicle changes ===");
{
  const card = read("src/components/QuoteCard.tsx");
  assert.match(card, /serverFareAppliesToParty/);
  assert.match(card, /currentServerFareParts/);
  assert.match(card, /getAutoVehicle\(paxNow, suitcases/);
  assert.match(card, /requestedVehicle/);
  assert.match(card, /serverQuoteGenRef/);
  assert.doesNotMatch(
    card,
    /if \(serverFareParts\) \{\s*const fixedFromLines/,
  );
  console.log("OK  QuoteCard ignores Worker splits that belong to the previous vehicle");
}

console.log("\n=== A fare already fetched is back on screen in the same frame as the tap ===");
{
  // Owner, 25 Dec 2026 ("can we make it less jumpy"): picking another vehicle used to draw one frame with
  // "…" and "Calculating your transfer price…" before the fare already held for that vehicle was put back.
  const card = read("src/components/QuoteCard.tsx");
  // The effect that decides everything about the displayed fare still runs after the screen is drawn.
  const mainAt = card.search(/useEffect\(\(\) => \{\s*quoteVehicleRef\.current = quoteVehicle;/);
  assert.ok(mainAt > 0, "the displayed-fare effect must stay a useEffect");
  // Just before it, one effect runs before the screen is drawn and only puts a held fare back.
  const earlyAt = card.lastIndexOf("useLayoutEffect(() => {", mainAt);
  assert.ok(earlyAt > 0, "the held fare must be restored before the screen is drawn (useLayoutEffect)");
  const early = card.slice(earlyAt, mainAt);
  assert.match(early, /^useLayoutEffect\(\(\) => \{\s*if \(passengers == null \|\| suitcases == null\) return;\s*const held = authoritativeFareCacheRef\.current\.get\(/, "it reads the fare cache and nothing else");
  assert.match(early, /if \(!held\) return;\s*setServerFareParts\(held\);\s*setServerQuoteUnavailable\(false\);\s*setVehicleFareUpdating\(false\);\s*\}, \[/, "with no held fare it does nothing; with one it shows it");
  assert.doesNotMatch(early, /setServerFareParts\(null\)|setVehicleFareUpdating\(true\)|refreshAuthoritativeServerQuote|fetch\(|Ref\.current = /, "it never clears a fare, starts a lookup or writes a ref");
  // Both effects name the held fare with the same request, and react to the same changes.
  const main = card.slice(mainAt, card.indexOf("const quoteRequestKey = [", mainAt));
  const fareKey = (text: string) => text.match(/quoteFareRequestKey\(\{[\s\S]*?\}\)/)?.[0].replace(/\s+/g, " ");
  const watched = (text: string) => text.match(/\}, \[([\s\S]*?)\]\);/)?.[1].replace(/\s+/g, " ").trim();
  assert.ok(fareKey(early) && fareKey(early) === fareKey(main), "both effects must look the held fare up with the same request");
  assert.ok(watched(early) && watched(early) === watched(main), "both effects must react to the same changes");
  console.log("OK  the held fare for a newly picked vehicle is restored before the browser draws; nothing else moved");
}

console.log("\n=== Phone and tablet booking bar keeps one height and one layout ===");
{
  const card = read("src/components/QuoteCard.tsx");
  // The bar tells the stylesheet which state it is in, and nothing else.
  assert.match(card, /data-d2-sticky-state=\{!vehicleChosen \? "choose" : isVehiclePersonalQuote \? "request" : vehicleStepTotal != null \? "price" : "pending"\}/);
  // "Save my quote" is usable only beside a price; otherwise its row stays, invisible and switched off.
  assert.match(card, /const stickySaveQuoteUsable = vehicleChosen && Boolean\(liveQuote\) && !isVehiclePersonalQuote;/);
  assert.match(card, /data-unavailable=\{stickySaveQuoteUsable \? undefined : "true"\}\s*aria-hidden=\{stickySaveQuoteUsable \|\| requestStartingPrice \? undefined : true\}\s*style=\{stickySaveQuoteUsable \? undefined : \{ visibility: "hidden" \}\}/);
  assert.match(card, /data-d3-sticky-send-quote\s*disabled=\{!stickySaveQuoteUsable\}/, "a hidden Save my quote must not be pressable");

  const css = read("src/app/mobile-quote-results-compact.css");
  const steady = css.slice(css.indexOf("/* Steady booking panel"));
  assert.ok(steady.length > 0 && steady.length < css.length, "the steady booking panel rules are missing");
  // One width for the action whatever it says; the summary takes the rest and can never push it to a new row.
  assert.match(steady, /\[data-d2-sticky\] > #quote-book-now-button \{\s*flex: 0 0 var\(--d3-sticky-action-width\) !important;\s*width: var\(--d3-sticky-action-width\) !important;/);
  assert.match(steady, /\[data-d2-sticky\] > \[data-d2-sticky-summary\] \{\s*flex: 1 1 0 !important;\s*min-width: 0 !important;/);
  assert.match(steady, /\[data-d2-sticky\]\[data-d2-sticky-state="request"\] \[data-d2-price-details\] \{\s*display: none !important;/);
  for (const width of ["10.75rem", "10rem", "8.375rem", "20rem"]) {
    assert.ok(steady.includes(`--d3-sticky-action-width: ${width};`), `the action width ${width} is missing`);
  }
  // The rule that let the action grow to its label, and so drop to its own row at 390 to 411px, is gone.
  assert.doesNotMatch(css, /\[data-d2-sticky\] > #quote-book-now-button \{\s*flex: 0 0 auto !important;/);
  // The bar is still hidden while a field has focus: its display is never forced here.
  assert.doesNotMatch(steady, /\[data-d2-sticky\] \{[^}]*\bdisplay:/);
  console.log("OK  one action width per screen size, the save row keeps its place, Price details hidden on request");
}

console.log("\nAll quote vehicle fare-refresh checks passed.");
