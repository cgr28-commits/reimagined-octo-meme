/**
 * Public passenger/luggage selectors follow Offer 7 Seater Minibus Online.
 * Run: npx tsx scripts/check-public-minibus-capacity.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "path";
import {
  MAX_PASSENGERS,
  MAX_SUITCASES,
  isValidPublicPassengerCount,
  isValidPublicSuitcaseCount,
  publicPassengerCapacityCopy,
  publicPassengerOptions,
  publicSuitcaseOptions,
} from "../shared/passenger-limits";
import {
  defaultOwnerPricingSettings,
  minibusBaseFareFromSaloon,
  normalizeOwnerPricingSettings,
  publicMaxPassengers,
  publicMaxSuitcases,
} from "../shared/owner-pricing-config";
import { UNIVERSAL_ESTATE_PREMIUM_GBP } from "../shared/universal-distance-pricing";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import {
  ESTATE_VEHICLE,
  MINIBUS_VEHICLE,
  SALOON_VEHICLE,
  requiresMinibus,
  selectVehicleForParty,
} from "../src/lib/vehicle-selection";
import {
  previewCustomerJourneyRequested,
  previewMinibusQueryOverride,
  previewPartyFromQuery,
  previewPublicPricingConfig,
} from "../src/lib/pricing-preview-store";
import {
  PREVIEW_BELFAST_CITY_HALL_PLACE,
  readPreviewCustomerQuoteSeed,
} from "../src/lib/preview-customer-quote";

const root = path.resolve(import.meta.dirname, "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function check(label: string, fn: () => void) {
  fn();
  console.log(`OK  ${label}`);
}

function quoteInput(overrides: Record<string, unknown> = {}) {
  return {
    pickupAddress: "Belfast City Hall, Belfast",
    dropoffAddress: "Belfast International Airport",
    airportCode: "BFS" as const,
    fromAirport: false,
    returnJourney: false,
    passengers: 2,
    suitcases: 1,
    routeMetrics: { distanceKm: 22, durationMinutes: 25 },
    ...overrides,
  };
}

const offPricing = defaultOwnerPricingSettings();
const onPricing = {
  ...defaultOwnerPricingSettings(),
  minibus: { publicEnabled: true, multiplier: 1.55 },
};

check("1. Minibus OFF => passenger max 4", () => {
  assert.equal(publicMaxPassengers(false), 4);
  assert.deepEqual(publicPassengerOptions(false), [1, 2, 3, 4]);
  assert.equal(isValidPublicPassengerCount(4, false), true);
  assert.equal(isValidPublicPassengerCount(5, false), false);
});

check("2. Minibus OFF => luggage max 4", () => {
  assert.equal(publicMaxSuitcases(false), 4);
  assert.deepEqual(publicSuitcaseOptions(false), [0, 1, 2, 3, 4]);
  assert.equal(isValidPublicSuitcaseCount(4, false), true);
  assert.equal(isValidPublicSuitcaseCount(5, false), false);
});

check("3. Minibus OFF => 5 passengers rejected server-side", () => {
  const result = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 5, suitcases: 2, pricing: offPricing }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "passenger_limit");
    assert.match(result.message, /1–4 passengers|up to 4 passengers/);
  }
});

check("4. Minibus OFF => 5 large bags rejected server-side", () => {
  const result = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 5, pricing: offPricing }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "luggage_limit");
    assert.match(result.message, /0–4|up to 4 standard suitcases \(23kg\)/);
  }
});

check("5. Minibus ON => passenger options 1–8", () => {
  assert.equal(publicMaxPassengers(true), 8);
  assert.deepEqual(publicPassengerOptions(true), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(isValidPublicPassengerCount(8, true), true);
  assert.equal(isValidPublicPassengerCount(9, true), false);
});

check("6. Minibus ON => luggage options 0–4 and 5+", () => {
  assert.equal(publicMaxSuitcases(true), 5);
  assert.deepEqual(publicSuitcaseOptions(true), [0, 1, 2, 3, 4, 5]);
  assert.equal(isValidPublicSuitcaseCount(5, true), true);
  assert.equal(isValidPublicSuitcaseCount(6, true), false);
  assert.equal(isValidPublicSuitcaseCount(7, true), false);
});

check("7–9. 5/6/7/8 passengers => Minibus, and an unfit Saloon is rejected", () => {
  for (const pax of [5, 6, 7, 8]) {
    assert.equal(requiresMinibus(pax, 2), true);
    assert.equal(selectVehicleForParty(pax, 2), MINIBUS_VEHICLE);
    const result = calculateAuthoritativeWebsiteQuote(
      quoteInput({
        passengers: pax,
        suitcases: 2,
        pricing: onPricing,
      }),
    );
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.vehicleType, MINIBUS_VEHICLE);
    }
  }
  const explicitSaloon = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 6,
      suitcases: 2,
      pricing: onPricing,
      vehicleType: SALOON_VEHICLE,
    }),
  );
  assert.equal(explicitSaloon.ok, false);
  if (!explicitSaloon.ok) assert.equal(explicitSaloon.reason, "vehicle_unavailable");
});

check("10. 9 passengers => rejected", () => {
  const result = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 9, suitcases: 2, pricing: onPricing }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "passenger_limit");
});

check("11–13. 5+ large bags cannot be Saloon/Estate; 6 and 7 are not public options", () => {
  assert.equal(requiresMinibus(2, 5), true);
  assert.notEqual(selectVehicleForParty(2, 5), SALOON_VEHICLE);
  assert.notEqual(selectVehicleForParty(2, 5), ESTATE_VEHICLE);
  assert.equal(selectVehicleForParty(2, 5), MINIBUS_VEHICLE);
  const automatic = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 2,
      suitcases: 5,
      pricing: onPricing,
    }),
  );
  assert.equal(automatic.ok, true);
  if (automatic.ok) {
    assert.equal(automatic.vehicleType, MINIBUS_VEHICLE);
    assert.equal(automatic.needsLuggageCapacityConfirmation, false);
  }
  const explicitEstate = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 2,
      suitcases: 5,
      pricing: onPricing,
      vehicleType: ESTATE_VEHICLE,
    }),
  );
  assert.equal(explicitEstate.ok, false);
  if (!explicitEstate.ok) assert.equal(explicitEstate.reason, "vehicle_unavailable");
  for (const bags of [6, 7]) {
    const rejected = calculateAuthoritativeWebsiteQuote(
      quoteInput({ passengers: 2, suitcases: bags, pricing: onPricing }),
    );
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.reason, "luggage_limit");
  }
});

check("14. 8 large bags => rejected", () => {
  const result = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 8, pricing: onPricing }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "luggage_limit");
});

check("15. Existing 1–4 passenger Saloon/Estate behaviour unchanged", () => {
  assert.equal(selectVehicleForParty(1, 0), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(4, 2), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(2, 3), ESTATE_VEHICLE);
  assert.equal(selectVehicleForParty(4, 4), ESTATE_VEHICLE);
  assert.equal(requiresMinibus(4, 4), false);
  const saloon = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 1, pricing: onPricing }),
  );
  const estate = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 4, pricing: onPricing }),
  );
  assert.equal(saloon.ok, true);
  assert.equal(estate.ok, true);
  if (saloon.ok) assert.equal(saloon.vehicleType, SALOON_VEHICLE);
  if (estate.ok) assert.equal(estate.vehicleType, ESTATE_VEHICLE);
});

check("16. Minibus switched OFF after a 5–7 passenger quote => checkout blocked", () => {
  const whileOn = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 6, suitcases: 2, pricing: onPricing }),
  );
  assert.equal(whileOn.ok, true);
  if (whileOn.ok) assert.equal(whileOn.vehicleType, MINIBUS_VEHICLE);

  const afterOff = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 6, suitcases: 2, pricing: offPricing, vehicleType: MINIBUS_VEHICLE }),
  );
  assert.equal(afterOff.ok, false);
  if (!afterOff.ok) {
    assert.ok(afterOff.reason === "passenger_limit" || afterOff.reason === "vehicle_unavailable");
    assert.notEqual(afterOff.reason, "no_fare");
  }
  const card = read("src/components/QuoteCard.tsx");
  assert.match(card, /PUBLIC_MINIBUS_UNAVAILABLE_MESSAGE/);
  assert.doesNotMatch(card, /if \(passengers > passengerLimit\) \{\s*setPassengers\(passengerLimit\)/);
  assert.doesNotMatch(card, /if \(suitcases > SELECTOR_MAX_SUITCASES\) \{\s*setSuitcases\(SELECTOR_MAX_SUITCASES\)/);
});

check("17. Missing/corrupt configuration => safe public maximum remains 4", () => {
  assert.equal(MAX_PASSENGERS, 4);
  assert.equal(MAX_SUITCASES, 4);
  assert.equal(normalizeOwnerPricingSettings(null).minibus.publicEnabled, false);
  assert.equal(normalizeOwnerPricingSettings({}).minibus.publicEnabled, false);
  assert.equal(normalizeOwnerPricingSettings({ minibus: { publicEnabled: "yes" } }).minibus.publicEnabled, false);
  assert.equal(publicMaxPassengers(normalizeOwnerPricingSettings(null).minibus.publicEnabled), 4);
  assert.equal(publicMaxSuitcases(false), 4);
  const result = calculateAuthoritativeWebsiteQuote(quoteInput({ passengers: 5, suitcases: 2 }));
  assert.equal(result.ok, false);
});

check("18. Preview ON/OFF correctly changes the selectors", () => {
  assert.equal(publicPassengerCapacityCopy(false), "Private airport transfer for 1–4 passengers.");
  assert.equal(publicPassengerCapacityCopy(true), "Private airport transfers for up to 8 passengers.");
  const selectors = read("src/components/PublicPartySelectors.tsx");
  assert.match(selectors, /publicPassengerOptions/);
  assert.match(selectors, /publicSuitcaseOptions/);
  assert.match(selectors, /grid-cols-4/);
  assert.match(selectors, /publicPassengerCapacityCopy/);
  const suitcaseSection = selectors.slice(selectors.indexOf('id="quote-section-suitcases"'));
  assert.doesNotMatch(suitcaseSection, /publicPassengerCapacityCopy/);
  const preview = read("src/lib/pricing-preview-store.ts");
  assert.match(preview, /previewMinibusQueryOverride/);
  assert.match(preview, /previewCustomerJourneyRequested/);
  assert.match(preview, /value === "0" \|\| value === "off"/);
  const offPage = read("src/app/owner/pricing-preview/quote-off/page.tsx");
  const onPage = read("src/app/owner/pricing-preview/quote-on/page.tsx");
  assert.match(offPage, /publicMinibusEnabled=\{false\}/);
  assert.match(onPage, /publicMinibusEnabled=\{true\}/);
  const progressive = read("src/components/QuoteProgressiveRoute.tsx");
  assert.match(progressive, /PublicPartySelectors/);
  assert.match(progressive, /QuoteVehicleCategories/);
  assert.doesNotMatch(progressive, /options=\{\[1, 2, 3, 4\]\}/);
  void previewMinibusQueryOverride;
});

check("Real customer quote has no developer/test wording", () => {
  const card = read("src/components/QuoteCard.tsx");
  const progressive = read("src/components/QuoteProgressiveRoute.tsx");
  const showcase = read("src/components/QuoteResultShowcase.tsx");
  const categories = read("src/components/QuoteVehicleCategories.tsx");
  const seed = read("src/lib/preview-customer-quote.ts");
  assert.match(card, /readPreviewCustomerQuoteSeed/);
  assert.match(card, /previewMinibusQueryEnabled\(\)/);
  assert.match(card, /QuoteVehicleCategories/);
  assert.match(card, /publicMinibusEnabled\s*\n\s*\? publicMaxPassengers\(true\)/);
  assert.doesNotMatch(
    card,
    /const passengerLimit = Math.min\(\s*Math.max\(1, maxPassengers\),\s*publicMaxPassengers/,
  );
  assert.match(categories, /MINIBUS_CUSTOMER_NAME/);
  assert.match(categories, /quote-minibus\.webp/);
  assert.match(showcase, /quote-minibus\.webp/);
  assert.match(seed, /previewCustomerJourneyRequested/);
  assert.match(seed, /Belfast City Hall/);
  for (const source of [card, progressive, showcase, categories]) {
    assert.doesNotMatch(source, /Example Belfast City/);
    assert.doesNotMatch(source, /Isolated preview only/);
    assert.doesNotMatch(source, /Vehicle for this selection:/);
    assert.doesNotMatch(source, /Normal Minibus booking flow/);
  }
  assert.doesNotMatch(
    card,
    /Private airport transfers for up to 8 passengers\. Saloon or Estate is chosen automatically/,
  );
});

check("Approved Minibus pricing unchanged (Estate × 1.55, penny only)", () => {
  const result = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 5,
      suitcases: 2,
      pricing: onPricing,
    }),
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.vehicleType, MINIBUS_VEHICLE);
  }
  const fare = minibusBaseFareFromSaloon(50, onPricing);
  assert.equal(fare.estateGbp, 50 + UNIVERSAL_ESTATE_PREMIUM_GBP);
  // Owner-approved £10 Estate fallback (3 Dec 2026): (£50 + £10) × 1.55 = £93.
  assert.equal(fare.minibusQuotedGbp, 93);
  assert.equal(fare.minibusExactGbp, 93);
});

check("Preview customer journey seed is isolated to preview hosts", () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: {
      hostname: "example.vercel.app",
      search: "?previewMinibus=1&previewJourney=1&previewPax=5&previewBags=2",
    },
  };
  try {
    assert.equal(previewCustomerJourneyRequested(), true);
    assert.deepEqual(previewPartyFromQuery(), { passengers: 5, suitcases: 2 });
    (globalThis as { window?: { location: { hostname: string; search: string } } }).window = {
      location: {
        hostname: "example.vercel.app",
        search: "?previewMinibus=1&previewJourney=1",
      },
    };
    assert.deepEqual(previewPartyFromQuery(), { passengers: null, suitcases: null });
    (globalThis as { window?: { location: { hostname: string; search: string } } }).window = {
      location: {
        hostname: "example.vercel.app",
        search: "?previewMinibus=1&previewJourney=1&previewPax=5&previewBags=2",
      },
    };
    const seed = readPreviewCustomerQuoteSeed();
    assert.ok(seed);
    assert.equal(seed?.pickup.placeId, PREVIEW_BELFAST_CITY_HALL_PLACE.placeId);
    assert.equal(seed?.passengers, 5);
    assert.equal(seed?.suitcases, 2);
    assert.equal(seed?.tripTime, "10:00");
  } finally {
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  }

  (globalThis as { window?: unknown }).window = {
    location: { hostname: "myairporttaxini.com", search: "?previewMinibus=1&previewJourney=1" },
  };
  try {
    assert.equal(previewCustomerJourneyRequested(), false);
    assert.equal(readPreviewCustomerQuoteSeed(), null);
  } finally {
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  }
});

check("Eligible parties still show a choosable 8-seater on quote results", () => {
  assert.equal(selectVehicleForParty(1, 0), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(2, 1), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(4, 2), SALOON_VEHICLE);
  assert.equal(selectVehicleForParty(4, 4), ESTATE_VEHICLE);
  assert.equal(selectVehicleForParty(5, 1), MINIBUS_VEHICLE);
  assert.equal(selectVehicleForParty(2, 5), MINIBUS_VEHICLE);
  assert.equal(requiresMinibus(2, 1), false);
  assert.equal(requiresMinibus(5, 1), true);

  const saloon = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 1, pricing: onPricing }),
  );
  const estate = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 2, suitcases: 4, pricing: onPricing }),
  );
  const chosenMinibus = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 2,
      suitcases: 1,
      vehicleType: MINIBUS_VEHICLE,
      pricing: onPricing,
    }),
  );
  const onePassenger = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 1, suitcases: 0, pricing: onPricing }),
  );
  const fourPassengers = calculateAuthoritativeWebsiteQuote(
    quoteInput({ passengers: 4, suitcases: 1, pricing: onPricing }),
  );
  assert.equal(saloon.ok && saloon.vehicleType, SALOON_VEHICLE);
  assert.equal(onePassenger.ok && onePassenger.vehicleType, SALOON_VEHICLE);
  assert.equal(fourPassengers.ok && fourPassengers.vehicleType, SALOON_VEHICLE);
  assert.equal(estate.ok && estate.vehicleType, ESTATE_VEHICLE);
  assert.equal(chosenMinibus.ok && chosenMinibus.vehicleType, MINIBUS_VEHICLE);
  if (saloon.ok && estate.ok && chosenMinibus.ok) {
    assert.equal(estate.amount - saloon.amount, UNIVERSAL_ESTATE_PREMIUM_GBP);
    // The Belfast International minimum applies only to saloons and estates.
    const mileageSaloon = calculateAuthoritativeWebsiteQuote(
      quoteInput({ pricing: { ...onPricing, bfsMinimumSaloonFareGbp: 0 } }),
    );
    assert.ok(mileageSaloon.ok);
    assert.equal(chosenMinibus.amount, minibusBaseFareFromSaloon(mileageSaloon.amount, onPricing).minibusQuotedGbp);
  }

  for (const overrides of [
    { returnJourney: true },
    { fromAirport: true, pickupAddress: "Belfast International Airport", dropoffAddress: "Belfast City Hall, Belfast" },
    { fromAirport: false },
  ]) {
    const automatic = calculateAuthoritativeWebsiteQuote(
      quoteInput({ passengers: 2, suitcases: 1, pricing: onPricing, ...overrides }),
    );
    const optional = calculateAuthoritativeWebsiteQuote(
      quoteInput({
        passengers: 2,
        suitcases: 1,
        vehicleType: MINIBUS_VEHICLE,
        pricing: onPricing,
        ...overrides,
      }),
    );
    assert.equal(automatic.ok && automatic.vehicleType, SALOON_VEHICLE);
    assert.equal(optional.ok && optional.vehicleType, MINIBUS_VEHICLE);
  }

  const explicitSaloon = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 6,
      suitcases: 1,
      vehicleType: SALOON_VEHICLE,
      pricing: onPricing,
    }),
  );
  assert.equal(explicitSaloon.ok, false);
  if (!explicitSaloon.ok) assert.equal(explicitSaloon.reason, "vehicle_unavailable");
  const automaticMinibus = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 6,
      suitcases: 1,
      pricing: onPricing,
    }),
  );
  assert.equal(automaticMinibus.ok && automaticMinibus.vehicleType, MINIBUS_VEHICLE);
  const ownerRemap = calculateAuthoritativeWebsiteQuote(
    quoteInput({
      passengers: 6,
      suitcases: 1,
      vehicleType: SALOON_VEHICLE,
      pricing: onPricing,
      ownerMode: true,
      maxPassengers: 7,
    }),
  );
  assert.equal(ownerRemap.ok && ownerRemap.vehicleType, MINIBUS_VEHICLE);

  const card = read("src/components/QuoteCard.tsx");
  const categories = read("src/components/QuoteVehicleCategories.tsx");
  const progressive = read("src/components/QuoteProgressiveRoute.tsx");
  assert.match(card, /function renderQuoteVehicleChoice/);
  assert.match(card, /setChooseMinibus\(next === MINIBUS_VEHICLE_TYPE\)/);
  assert.doesNotMatch(card, /chooseMinibus \|\| pax >= 5 \|\| suitcases >= 5/);
  assert.match(card, /vehicleType: vehicle/);
  assert.match(card, /quoteFareVehiclesToRequest/);
  assert.match(progressive, /<QuoteVehicleCategories/);
  assert.match(categories, /suitableVehicleTypesForParty/);
  assert.match(categories, /disabled=\{!fits\}/);
  assert.match(categories, /bg-white/);
  assert.equal(card.split("renderQuoteVehicleChoice()").length, 5);
  assert.match(categories, /id: "minibus"/);
  assert.match(categories, /vehicle: MINIBUS_VEHICLE/);
  assert.match(categories, /data-vehicle-category=\{option\.id\}/);
  assert.doesNotMatch(read("shared/universal-distance-pricing.ts"), /Math\.round\(\(estateGbp \* minibusMult\) \/ 5\) \* 5/);
});

check("Fresh preview shows the public 8-seater; previewMinibus=0 keeps it off", () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  const store = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    location: { hostname: "example.vercel.app", search: "" },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    },
  };
  try {
    assert.equal(previewPublicPricingConfig().minibus.publicEnabled, true);
    (globalThis as { window?: { location: { hostname: string; search: string } } }).window = {
      location: { hostname: "example.vercel.app", search: "?previewMinibus=0" },
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
    };
    assert.equal(previewPublicPricingConfig().minibus.publicEnabled, false);
    assert.equal(defaultOwnerPricingSettings().minibus.publicEnabled, false);
  } finally {
    if (previousWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  }
});

check("7 passengers + 5+ bags is Minibus and does not require confirmation", () => {
  assert.equal(selectVehicleForParty(7, 5), MINIBUS_VEHICLE);
  const data = read("src/lib/data.ts");
  assert.match(data, /needsLuggageCapacityConfirmation/);
  assert.match(data, /isFivePlusLuggage/);
  assert.match(data, /shared\/vehicle-capacity/);
  assert.equal(
    calculateAuthoritativeWebsiteQuote(
      quoteInput({ passengers: 7, suitcases: 5, pricing: onPricing }),
    ).ok,
    true,
  );
});

console.log("\nPublic Minibus capacity checks passed.");
