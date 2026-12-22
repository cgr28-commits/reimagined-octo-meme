/**
 * 5% return-offer page (/book/): phones and tablets get the current Design 3 quote (owner, 19 Dec 2026).
 *
 * Design 3 hides a standard quote's price card below 1200px and shows the bottom price bar only on
 * homepage-style quotes, so phones saw no price or Book button. The page now uses the homepage-style
 * quote (inside data-hub-quote) when Design 3 is on, keeps the standard quote on desktop, and the
 * homepage form leaves the journey open but one-way (no journey-type toggle or event option).
 * Run: npx tsx scripts/check-return-offer-phone-design.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync("src/app/book/ReturnOfferBookClient.tsx", "utf8");
assert.match(page, /const phoneDesign = useMobileDesign3\(\);/);
assert.match(page, /<div data-hub-quote=\{phoneDesign \? "" : undefined\}>/);
assert.doesNotMatch(page, /id=\{phoneDesign \? "quote"/, "no #quote wrapper: its hero rules break this page");
assert.doesNotMatch(page, /key=\{phoneDesign/, "no remount when crossing 1200px");
assert.match(page, /presentation=\{phoneDesign \? "homepage" : undefined\}/);
assert.match(page, /returnOfferToken=\{token\}/);

const fields = readFileSync("src/components/HomepageQuoteFields.tsx", "utf8");
// Any journey (owner, 21 Dec 2026): only the journey-type toggle and event option go, as the offer is for one trip.
assert.match(fields, /oneWayOnly = false,/, "off by default: homepage and landing pages unchanged");
assert.match(fields, /<div hidden=\{design2 \|\| oneWayOnly\}>/);
assert.match(fields, /\{design3 && !oneWayOnly \? \(/);
assert.match(fields, /quoteFormActive && !oneWayOnly && \(passengers \?\? 0\) >= 2/);
assert.doesNotMatch(fields, /lockedJourney|lockedAddresses/, "addresses, swap and quick picks are always available");

const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
assert.match(card, /oneWayOnly=\{Boolean\(returnOfferToken\)\}/);
// Save my quote drops the offer token, so it is not offered on a return offer (review should-fix 4).
assert.match(card, /mobileDesign3 &&\s*liveQuote &&\s*!returnOfferToken &&/);
assert.match(card, /: returnOfferToken\s*\? "Get Your Fixed Quote"/);

console.log("Return-offer phone design checks passed.");
