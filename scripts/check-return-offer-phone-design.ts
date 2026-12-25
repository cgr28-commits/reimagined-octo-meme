/**
 * 5% return-offer page (/book/): phones and tablets get the current Design 3 quote (owner, 19 Dec 2026).
 *
 * Design 3 hides a standard quote's price card below 1200px and shows the bottom price bar only on
 * homepage-style quotes, so phones saw no price or Book button. The page now uses the homepage-style
 * quote (inside data-hub-quote) when Design 3 is on, keeps the standard quote on desktop, and the
 * homepage form locks the reversed journey (no journey-type toggle, addresses, swap or event option).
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
assert.match(fields, /lockedJourney = false,/, "off by default: homepage and landing pages unchanged");
assert.match(fields, /<div hidden=\{design2 \|\| lockedJourney\}>/);
assert.match(fields, /\{lockedJourney && lockedAddresses \? null : \(<>/);
assert.match(fields, /lockedAddresses = false,/);
assert.match(fields, /\{design2 && !lockedJourney \? \(\s*<div data-d2-swap-row>/);
assert.match(fields, /\{!design2 && !lockedJourney \? \(\s*<button type="button" data-desktop-swap/);
assert.match(fields, /quickPicks && !lockedJourney && onQuickPickAirport/);
assert.match(fields, /\{design3 && !lockedJourney \? \(/);
assert.match(fields, /quoteFormActive && !lockedJourney && \(passengers \?\? 0\) >= 2/);

const card = readFileSync("src/components/QuoteCard.tsx", "utf8");
assert.match(card, /lockedJourney=\{Boolean\(returnOfferToken\)\}\s*lockedAddresses=\{lockReturnOfferAddresses\}/);
// Address boxes stay when an offer arrives without confirmed or complete places (review blocker 2).
assert.match(card, /const lockReturnOfferAddresses =\s*Boolean\(returnOfferToken\) &&\s*isQuoteReadyPlace\(pickupPlace\) &&\s*isQuoteReadyPlace\(dropoffPlace\)/);
assert.match(card, /!isIncompletePickupAddress &&\s*!isIncompleteDropoffAddress &&\s*!pickupPlaceError &&\s*!dropoffPlaceError;/);
// Save my quote drops the offer token, so it is not offered on a return offer (review should-fix 4).
// (25 Dec 2026: the row is now kept in place while there is no price to save, so `liveQuote` moved out of
// this condition into stickySaveQuoteUsable. A return offer still never renders the row.)
assert.match(card, /mobileDesign3 &&\s*!returnOfferToken &&\s*!appliedPersonalQuote &&\s*saveQuoteSettings\.enabled &&/);
assert.match(card, /: returnOfferToken\s*\? "Get Your Fixed Quote"/);

console.log("Return-offer phone design checks passed.");
