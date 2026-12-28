/**
 * BT postcode → district (issue #1371): a full postcode's district never swallows the first digit of its second half,
 * so "BT9 5AA" is BT9 and not BT95. Every postcode here is made up from the pattern.
 * Run: npm run test:safe -- scripts/check-bt-postcode-district.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAllowedAutocompleteLabel } from "../shared/address-validation";
import { isClearlyOutsideApprovedAirportPickupDestination } from "../shared/airport-pickup-service-area";
import {
  GREATER_BELFAST_POSTCODE_DISTRICTS,
  classifyGreaterBelfastServiceArea,
  greaterBelfastDistrictFromPostcode,
  isGreaterBelfastServiceAddress,
  isLdyServiceAreaAddress,
} from "../shared/ldy-service-area";
import { isWhatsAppOutOfAreaJourney } from "../shared/whatsapp-service-area";

const check = (label: string, fn: () => void) => {
  fn();
  console.log(`OK  ${label}`);
};
const digits = Array.from({ length: 10 }, (_, n) => n);
const OUTSIDE = "Example Street, Omagh BT78 9ZZ";

check("every district BT1–BT99 with every following digit, spaced, unspaced and lower case", () => {
  for (let n = 1; n <= 99; n++) {
    const district = `BT${n}`;
    const inside = GREATER_BELFAST_POSTCODE_DISTRICTS.has(district);
    for (const digit of digits) {
      for (const full of [`${district} ${digit}AA`, `${district}${digit}AA`]) {
        for (const postcode of [full, full.toLowerCase(), `  ${full} `]) {
          assert.equal(greaterBelfastDistrictFromPostcode(postcode), district, postcode);
          const address = `10 Example Street, ${postcode.trim()}, UK`;
          assert.equal(isGreaterBelfastServiceAddress(address), inside, address);
          assert.equal(classifyGreaterBelfastServiceArea({ postalCode: postcode }).inside, inside, postcode);
        }
      }
    }
  }
});

check("the served district list has not changed", () => {
  const expected = [
    ...Array.from({ length: 20 }, (_, i) => i + 1), 22, 23, 26, 27, 28, 29, 36, 37, 38, 39, 40, 41, 42, 43,
  ].map((n) => `BT${n}`);
  assert.deepEqual([...GREATER_BELFAST_POSTCODE_DISTRICTS], expected);
});

check("first halves on their own, and empty or invalid input, read as before", () => {
  for (const [input, expected] of [
    ["BT1", "BT1"], ["bt9", "BT9"], ["BT11", "BT11"], ["BT95", "BT95"], ["BT37 ", "BT37"],
    ["", null], ["   ", null], [null, null], [undefined, null], ["D01 AAAA", null], ["Belfast", null], ["BT", null],
  ] as const) {
    assert.equal(greaterBelfastDistrictFromPostcode(input), expected, String(input));
  }
  assert.equal(isGreaterBelfastServiceAddress("Example Street, Belfast BT9"), true);
  assert.equal(isGreaterBelfastServiceAddress("Example Street, Belfast"), true);
  assert.equal(isGreaterBelfastServiceAddress("Example Street, Omagh BT78"), false);
  assert.equal(isGreaterBelfastServiceAddress(""), false);
});

check("coordinates still decide first; the named north-west towns still win over a postcode", () => {
  assert.deepEqual(classifyGreaterBelfastServiceArea({ lat: 54.6, lng: -5.93, postalCode: "BT78 9ZZ" }), {
    inside: true, reason: "geofence",
  });
  assert.deepEqual(classifyGreaterBelfastServiceArea({ lat: 54.17, lng: -6.34, postalCode: "BT34 1AA" }), {
    inside: false, reason: "outside_geofence",
  });
  assert.equal(isGreaterBelfastServiceAddress("Example Street, Derry BT9 5AA"), false);
});

check("consumers: WhatsApp area rule, City of Derry Airport area, address search and airport pickups", () => {
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    for (const digit of digits) {
      const address = `10 Example Street, Belfast BT${n} ${digit}AA`;
      assert.equal(isWhatsAppOutOfAreaJourney({ pickupAddress: address, dropoffAddress: OUTSIDE }), false, address);
      assert.equal(isWhatsAppOutOfAreaJourney({ pickupAddress: OUTSIDE, dropoffAddress: address }), false, address);
      assert.equal(isLdyServiceAreaAddress(address), true, address);
      assert.equal(isAllowedAutocompleteLabel(address, "LDY"), true, address);
      assert.equal(isClearlyOutsideApprovedAirportPickupDestination(address), false, address);
    }
  }
  assert.equal(
    isWhatsAppOutOfAreaJourney({ pickupAddress: OUTSIDE, dropoffAddress: "Example Road, Dungannon BT70 9ZZ" }),
    true,
    "neither end in the area: still passed to the owner",
  );
  assert.equal(isClearlyOutsideApprovedAirportPickupDestination(OUTSIDE), true);
});

check("the Worker's copy is identical", () => {
  assert.equal(
    readFileSync("workers/addresses/shared/ldy-service-area.ts", "utf8"),
    readFileSync("shared/ldy-service-area.ts", "utf8"),
  );
});

console.log("\nAll BT postcode district checks passed.");
