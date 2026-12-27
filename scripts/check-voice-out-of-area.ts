/** Phone out-of-area rule (owner, 27 Dec 2026): no phone price for the far west of NI. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isVoiceOutOfAreaAddress,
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
assert.ok(!isVoiceOutOfAreaAddress("Sample Hotel, Omagh Road", null), "a street name alone is not the town");
console.log("OK  far-west addresses get no phone price; Belfast area, Newry, Armagh, Coleraine and airports still priced");

assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Sample Hotel, Enniskillen", dropoffAddress: "Dublin Airport", airportCode: "DUB", fromAirport: false }),
);
assert.ok(
  isVoiceOutOfAreaJourney({ pickupAddress: "Dublin Airport", dropoffAddress: "Omagh", airportCode: "DUB", fromAirport: true }),
);
assert.ok(isVoiceOutOfAreaJourney({ pickupAddress: "Lisburn", dropoffAddress: "Strabane", airportCode: null }));
assert.ok(
  !isVoiceOutOfAreaJourney({ pickupAddress: "Lisburn", dropoffAddress: "Belfast International Airport", airportCode: "BFS", fromAirport: false }),
);
assert.ok(
  !isVoiceOutOfAreaJourney({ pickupAddress: "Belfast", dropoffAddress: "City of Derry Airport", airportCode: "LDY", fromAirport: false }),
);
console.log("OK  either home/hotel end counts; airports never do");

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
