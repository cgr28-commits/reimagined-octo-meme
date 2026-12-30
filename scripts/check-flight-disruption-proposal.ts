/** Presentation-only legal review checks. No live requests or booking operations. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TERMS_LAST_UPDATED, TERMS_SECTIONS } from "../src/lib/terms";
import { CANCELLATION_POLICY_VERSION } from "../shared/refund-ops";
import { CANCELLATION_POLICY_SECTIONS, SIGNIFICANT_FLIGHT_DELAY_POLICY } from "../shared/cancellation-policy";
import {
  PROPOSED_TERMS_SECTIONS,
  PROPOSED_CANCELLATION_SECTIONS,
  showFlightDisruptionProposal,
} from "../src/lib/flight-disruption-proposal";
import {
  PROPOSED_EFFECTIVE_DATE,
  PROPOSED_FLIGHT_POLICY_VERSION,
  PROPOSED_FLIGHT_CHECKOUT_NOTICE,
} from "../shared/flight-disruption-proposal";

assert.equal(TERMS_LAST_UPDATED, "December 2026");
assert.equal(CANCELLATION_POLICY_VERSION, "December 2026");
assert.match(SIGNIFICANT_FLIGHT_DELAY_POLICY, /refund in full/);
assert.equal(showFlightDisruptionProposal, process.env.VERCEL_ENV === "preview");
assert.match(PROPOSED_EFFECTIVE_DATE, /following legal review and approval/);
assert.match(PROPOSED_FLIGHT_POLICY_VERSION, /draft/);
assert.equal(TERMS_SECTIONS.length, PROPOSED_TERMS_SECTIONS.length);
for (let index = 0; index < TERMS_SECTIONS.length; index++) {
  if (index !== 10 && index !== 11) assert.deepEqual(PROPOSED_TERMS_SECTIONS[index], TERMS_SECTIONS[index], `unchanged section ${index + 1}`);
}
const proposed = JSON.stringify(PROPOSED_TERMS_SECTIONS.slice(10, 12));
const cancel = JSON.stringify(PROPOSED_CANCELLATION_SECTIONS);
for (const text of [proposed, cancel]) {
  for (const pattern of [
    /at least 24 hours before the original scheduled pickup/,
    /60 minutes of complimentary waiting from the actual flight landing time/,
    /confirmed bookings take priority/,
    /up to 100% of the agreed price of the affected transfer/,
    /genuine net financial loss/,
    /deduct costs we avoid and net earnings recovered through replacement bookings/,
    /will not count the same cost or loss twice/,
    /do not automatically impose a cancellation charge/,
    /operational reasons unrelated to flight disruption/,
    /statutory consumer rights/,
    /recommend suitable travel insurance/,
    /Flight disruption alone is not a no-show/,
  ]) assert.match(text, pattern);
  assert.doesNotMatch(text, /we will cancel that journey and refund in full any amount/);
}
assert.match(cancel, /Non-airport pickups include 10 minutes/);
assert.ok(CANCELLATION_POLICY_SECTIONS.some(s => s.title === "Significant flight delays"));
assert.match(PROPOSED_FLIGHT_CHECKOUT_NOTICE, /limited to genuine net financial loss/);
for (const page of ["src/app/terms/page.tsx", "src/app/cancellation/page.tsx"]) {
  const source = readFileSync(page, "utf8");
  assert.match(source, /Legal review draft — not in force/);
  assert.match(source, /showFlightDisruptionProposal \?/);
  assert.match(source, /PROPOSED_EFFECTIVE_DATE/);
}
assert.doesNotMatch(readFileSync("src/components/BookingTermsConsent.tsx", "utf8"), /flight-disruption-proposal/);
console.log("Flight disruption legal proposal: presentation-only and current-policy preservation checks pass.");
