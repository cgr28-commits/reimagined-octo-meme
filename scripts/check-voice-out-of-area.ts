/** Phone out-of-area rule (owner, 27 Dec 2026): no phone price for the far west of NI. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isVoiceOutOfAreaAddress,
  isVoiceGreaterBelfastEnd,
  isVoiceOutOfAreaJourney,
  VOICE_OUT_OF_AREA_SAY,
} from "../shared/voice-service-area";

const out = [
  "Sample Hotel, Enniskillen, UK",
  "1 Example Lane, Enniskillen BT74 1AA",
  "Omagh",
  "10 Test Street, Strabane",
  "Derry~Londonderry",
  "4 Sample Road, Ballygawley, Dungannon",
  "Fake House, Cookstown BT80",
  "Limavady",
  "Magherafelt",
  "2 Example Park, Lisnaskea",
];
for (const a of out) assert.ok(isVoiceOutOfAreaAddress(a), `should be out of area: ${a}`);

const inside = [
  "12 Main Street, Bangor BT20",
  "Lisburn",
  "Belfast City Centre",
  "Newry",
  "Armagh",
  "Ballymena",
  "Coleraine",
  "1 Example Road, Coleraine BT51 1AA", // BT51 left out: part of Coleraine
  "Portrush",
  "5 Derry Road, Coleraine BT52", // postcode decides
  "Magheralin",
  "Dublin Airport",
  "City of Derry Airport",
  "Belfast International Airport",
  "",
];
for (const a of inside) assert.ok(!isVoiceOutOfAreaAddress(a), `should be priced: ${a}`);
assert.ok(isVoiceOutOfAreaAddress("Sample Hotel", "BT78 1AA"), "Google postcode decides");
// Review of e71f2cd3: "airport" in a hotel or street name is not an exemption; no-space postcodes count.
assert.ok(isVoiceOutOfAreaAddress("Sample Hotel, Airport Road, Enniskillen BT74"), "street named Airport Road");
assert.ok(isVoiceOutOfAreaAddress("Airport Hotel, Omagh BT78"), "hotel named Airport Hotel");
assert.ok(isVoiceOutOfAreaAddress("Sample Hotel, Airport Road", "BT74 1AA"), "confirmed postcode beats the word airport");
assert.ok(isVoiceOutOfAreaAddress("1 Example Lane, Enniskillen BT741AA"), "no-space postcode");
assert.ok(isVoiceOutOfAreaAddress("Sample House BT781AA"), "no-space postcode alone");
assert.ok(!isVoiceOutOfAreaAddress("1 Example Street, Belfast BT11AA"), "BT1 1AA without a space is BT1");
assert.ok(!isVoiceOutOfAreaAddress("City of Derry Airport, Airport Road, Eglinton BT47 3GY"), "City of Derry Airport stays exempt");
assert.ok(!isVoiceOutOfAreaAddress("Belfast International Airport, Airport Rd, Aldergrove BT29 4AB"));
assert.ok(!isVoiceOutOfAreaAddress("George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH"));
assert.ok(!isVoiceOutOfAreaAddress("Sample Hotel, Airport Road, Belfast BT3 9AA"), "Belfast routing unchanged");
assert.ok(!isVoiceOutOfAreaAddress("Sample Hotel, Omagh Road", null), "a street name alone is not the town");
console.log("OK  far-west addresses get no phone price; Belfast area, Newry, Armagh, Coleraine and airports still priced");

assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Sample Hotel, Enniskillen", dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false }),
);
assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Dublin Airport", dropoffAddress: "Omagh", airportCode: "DUB", fromAirport: true }),
);
assert.ok(isVoiceOutOfAreaJourney({ pickupAddress: "Newry", dropoffAddress: "Strabane", airportCode: null }));
assert.ok(isVoiceOutOfAreaJourney({ pickupAddress: "Sample House, Omagh", dropoffAddress: "Sample Hotel, Enniskillen", airportCode: null }), "far west to far west");
assert.ok(
  !isVoiceOutOfAreaJourney({ pickupAddress: "Lisburn", dropoffAddress: "Belfast International Airport", airportCode: "BFS", fromAirport: false }),
);
assert.ok(
  !isVoiceOutOfAreaJourney({ pickupAddress: "Belfast", dropoffAddress: "City of Derry Airport", airportCode: "LDY", fromAirport: false }),
);
console.log("OK  either home/hotel end counts; airports never do");

// Owner, 28 Dec 2026: far west <-> greater Belfast (site list, both Belfast airports) is priced, both ways.
const priced = [
  { pickupAddress: "Sample Hotel, Enniskillen", dropoffAddress: "Belfast International Airport", airportCode: "BFS", fromAirport: false },
  { pickupAddress: "Sample House, Omagh BT78 1AA", dropoffAddress: "George Best Belfast City Airport", airportCode: "BHD", fromAirport: false },
  { pickupAddress: "Belfast International Airport", dropoffAddress: "1 Example Lane, Enniskillen BT741AA", airportCode: "BFS", fromAirport: true },
  { pickupAddress: "George Best Belfast City Airport", dropoffAddress: "Strabane", airportCode: "BHD", fromAirport: true },
  { pickupAddress: "Sample Hotel, Enniskillen", dropoffAddress: "1 Example Street, Belfast BT9 5AA", airportCode: null },
  { pickupAddress: "1 Example Street, Belfast BT1 1AA", dropoffAddress: "Sample House, Cookstown", airportCode: null },
  { pickupAddress: "Lisburn", dropoffAddress: "Strabane", airportCode: null },
  { pickupAddress: "Sample House, Derry BT48", dropoffAddress: "Sample Road, Bangor", airportCode: null },
  { pickupAddress: "Sample House, Dungannon", dropoffAddress: "Sample Hotel", airportCode: null, dropoffPostalCode: "BT37 0AA" },
  { pickupAddress: "Sample Hotel", dropoffAddress: "Sample Lane, Ballymena", airportCode: null, pickupPostalCode: "BT74 6AB" },
];
for (const j of priced) assert.ok(!isVoiceOutOfAreaJourney(j), `should be priced: ${j.pickupAddress} -> ${j.dropoffAddress}`);
assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Sample House, Dungannon", dropoffAddress: "Belfast Road, Cookstown", airportCode: null }),
  "a 'Belfast Road' in the far west is not greater Belfast",
);
assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Sample House, Omagh", dropoffAddress: "Sample Hotel", airportCode: null, dropoffPostalCode: "BT34 1AA" }),
  "Newry postcode is not greater Belfast",
);
assert.ok(isVoiceGreaterBelfastEnd("Belfast International Airport, Airport Rd, Aldergrove BT29 4AB"));
assert.ok(!isVoiceGreaterBelfastEnd("Dublin Airport"));
assert.ok(!isVoiceGreaterBelfastEnd("City of Derry Airport, Airport Road, Eglinton BT47 3GY"));
console.log("OK  far west to or from greater Belfast (incl. Belfast International and City airports) is priced");

assert.match(VOICE_OUT_OF_AREA_SAY, /ring you back/);
assert.doesNotMatch(VOICE_OUT_OF_AREA_SAY, /£|pounds|\bNI\b|My Airport Taxi/);
assert.equal((VOICE_OUT_OF_AREA_SAY.match(/\?/g) || []).length, 1, "one question at a time");

const quoteSrc = readFileSync("workers/addresses/src/voice-quote.ts", "utf8");
const outIdx = quoteSrc.indexOf("isVoiceOutOfAreaJourney({");
assert.ok(outIdx > 0 && outIdx < quoteSrc.indexOf("createPricedQuickQuote(\n"), "checked before any price is made");
assert.match(quoteSrc, /outOfArea: true/);
const followSrc = readFileSync("workers/addresses/src/voice-followup.ts", "utf8");
assert.match(followSrc, /out of area: owner rings back/);
console.log("OK  phone quote stops before pricing; no automatic WhatsApp follow-up; owner ring-back alert");
