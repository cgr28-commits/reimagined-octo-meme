/**
 * WhatsApp quotes (owner, 30 Oct 2026):
 * - Airport pickups show the 60-minute waiting time; other pickups show 10 minutes.
 *   Returns with one of each show both, labelled by direction.
 * - Pickups less than 24 hours away get a 2-hour booking link; otherwise 24 hours.
 *
 * 19 Dec 2026: the wording and the choice of allowance now come from shared/quote-benefits.ts
 * (scripts/check-quote-benefits.ts has the full set). The pickup and destination addresses are
 * checked as well as the airport code and direction flags.
 *
 * Run: tsx scripts/check-whatsapp-waiting-and-short-notice.ts
 */
import assert from "node:assert/strict";
import {
  buildWhatsAppBookingBenefits,
  buildWhatsAppDiscountOfferReply,
  buildWhatsAppPriceValueReply,
  buildWhatsAppQuoteReply,
  whatsAppDraftToQuoteBody,
  whatsAppPickupWaiting,
  whatsAppQuoteLinkHours,
} from "../shared/whatsapp-quote-bot";
import { buildWhatsAppFollowUpDiscountText } from "../workers/addresses/src/whatsapp-follow-up";
import { resolveQuickQuoteTtlSeconds } from "../shared/quick-quote";

const fromAirport = { airportCode: "BFS" as const, fromAirport: true, returnJourney: false };
const toAirport = { airportCode: "BFS" as const, fromAirport: false, returnJourney: false };
const returnTrip = { airportCode: "BHD" as const, fromAirport: false, returnJourney: true };
const addressOnly = { airportCode: null, returnJourney: false };

console.log("=== Waiting time matches the pickup ===");
assert.equal(whatsAppPickupWaiting(fromAirport), "airport");
assert.equal(whatsAppPickupWaiting(toAirport), "address");
assert.equal(whatsAppPickupWaiting(addressOnly), "address");
assert.equal(whatsAppPickupWaiting(returnTrip), "both");

const airportBenefits = buildWhatsAppBookingBenefits(fromAirport);
assert.match(airportBenefits, /60 minutes/);
assert.doesNotMatch(airportBenefits, /10 minutes/, "airport pickup: no 10-minute line");

for (const journey of [toAirport, addressOnly]) {
  const benefits = buildWhatsAppBookingBenefits(journey);
  assert.match(benefits, /10 minutes' complimentary waiting/);
  assert.doesNotMatch(benefits, /60 minutes|monitor your flight/, "non-airport pickup: no 60-minute line");
}
const both = buildWhatsAppBookingBenefits(returnTrip);
assert.match(both, /Outward journey: 10 minutes' complimentary waiting at your pickup address/);
assert.match(both, /Return journey: up to 60 minutes' complimentary waiting from landing/);

// The addresses are checked too: flags that say "to the airport" cannot hide an airport pickup.
const airportAddress = { ...toAirport, pickupAddress: "Belfast International Airport", dropoffAddress: "Belfast City Hall" };
assert.equal(whatsAppPickupWaiting(airportAddress), "airport");
assert.match(buildWhatsAppBookingBenefits(airportAddress), /60 minutes/);
assert.doesNotMatch(buildWhatsAppBookingBenefits(airportAddress), /10 minutes/);
assert.equal(whatsAppPickupWaiting({ pickupAddress: "Dublin Airport" }), "airport");
assert.equal(whatsAppPickupWaiting({ pickupAddress: "BFS", dropoffAddress: "BHD", returnJourney: true }), "airport");
// Terminal access is named only when it is in the fare, for the direction the fare was priced for.
const withAccess = { terminalAccessIncluded: true };
assert.match(buildWhatsAppBookingBenefits({ ...toAirport, ...withAccess }), /Terminal drop-off included – no additional airport access charges/);
assert.match(buildWhatsAppBookingBenefits({ ...fromAirport, ...withAccess }), /Terminal pick-up included – no additional airport access charges/);
assert.doesNotMatch(buildWhatsAppBookingBenefits(toAirport), /Terminal/, "switch off: nothing claimed");
assert.doesNotMatch(buildWhatsAppBookingBenefits({ ...airportAddress, ...withAccess }), /Terminal/, "flags and addresses disagree: nothing claimed");

for (const text of [
  buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", journey: toAirport }),
  buildWhatsAppDiscountOfferReply({ amountLabel: "£38", bookingUrl: "https://x", journey: toAirport }),
  buildWhatsAppPriceValueReply(toAirport),
  buildWhatsAppFollowUpDiscountText(
    { phone: "1", quoteId: "q", amountLabel: "£40", bookingUrl: "https://x", dueAt: "", lastCustomerAt: "" },
    { amountLabel: "£38", bookingUrl: "https://x", journey: toAirport },
  ),
]) {
  assert.doesNotMatch(text, /60 minutes/, `drop-off at the airport never shows 60 minutes:\n${text}`);
  assert.match(text, /10 minutes/);
}
for (const text of [
  buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", journey: fromAirport }),
  buildWhatsAppDiscountOfferReply({ amountLabel: "£38", bookingUrl: "https://x", journey: fromAirport }),
  buildWhatsAppPriceValueReply(fromAirport),
  buildWhatsAppFollowUpDiscountText(
    { phone: "1", quoteId: "q", amountLabel: "£40", bookingUrl: "https://x", dueAt: "", lastCustomerAt: "" },
    { amountLabel: "£38", bookingUrl: "https://x", journey: fromAirport },
  ),
]) {
  assert.match(text, /60 minutes/);
  assert.doesNotMatch(text, /10 minutes/, `airport pickup never shows 10 minutes:\n${text}`);
}

console.log("=== 2-hour link for pickups under 24 hours away ===");
const now = new Date("2026-10-30T18:00:00Z"); // 18:00 London (GMT)
const soon = { ...toAirport, outboundDate: "2026-10-31", outboundTime: "06:00" }; // 12h away
const later = { ...toAirport, outboundDate: "2026-11-02", outboundTime: "06:00" };
const edge = { ...toAirport, outboundDate: "2026-10-31", outboundTime: "18:30" }; // 24.5h away
assert.equal(whatsAppQuoteLinkHours(soon, now), 2);
assert.equal(whatsAppQuoteLinkHours(later, now), 24);
assert.equal(whatsAppQuoteLinkHours(edge, now), 24);
assert.equal(whatsAppQuoteLinkHours({ ...toAirport }, now), 24, "no date yet: default 24");

const soonBody = whatsAppDraftToQuoteBody(soon, now);
assert.equal(resolveQuickQuoteTtlSeconds(soonBody), 2 * 60 * 60, "short-notice link expires after 2 hours");
const laterBody = whatsAppDraftToQuoteBody(later, now);
assert.equal(resolveQuickQuoteTtlSeconds(laterBody), 24 * 60 * 60);

const soonReply = buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", journey: soon, linkHours: 2, now });
assert.match(soonReply, /link valid for 2 hours/);
assert.match(soonReply, /less than 24 hours away/);
assert.doesNotMatch(soonReply, /cancel/i, "12 hours away: free cancellation is no longer open, so it is not offered");
const laterReply = buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", journey: later, linkHours: 24, now });
assert.match(laterReply, /link valid for 24 hours/);
assert.doesNotMatch(laterReply, /less than 24 hours away/);
assert.match(laterReply, /Free cancellation up to 24 hours before collection/);
assert.match(
  buildWhatsAppQuoteReply({ amountLabel: "£40", bookingUrl: "https://x", journey: soon, linkHours: 2, requestOnly: true }),
  /confirm your booking shortly[\s\S]*link valid for 2 hours/,
);
assert.match(
  buildWhatsAppDiscountOfferReply({ amountLabel: "£38", bookingUrl: "https://x", journey: soon, linkHours: 2 }),
  /link valid for 2 hours/,
);

console.log("PASS");
