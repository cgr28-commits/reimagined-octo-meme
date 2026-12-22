import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describeFareDifference } from "../shared/booking-amendment";
import { resolveOwnerFare } from "../workers/addresses/src/booking-change-requests";

// Owner rule: a cheaper recalculated fare never changes the agreed fare by itself. Since 21 Dec 2026 the owner
// decides on every change: keeping the fare needs nothing, lowering it needs his explicit refund tick.
const paidInFull = { paymentMethod: "FULL_ONLINE", amount: 269 };
const onDeposit = { paymentMethod: "DEPOSIT_CARD_BALANCE", amount: 269, originalAmount: 54 };
const cheaper = { ok: true, previousFare: 269, recalculatedFare: 240, difference: -29, potentialRefund: 29, calculatedAt: "" };
const dearer = { ...cheaper, recalculatedFare: 290, difference: 21, potentialRefund: 0 };
assert.equal(resolveOwnerFare(cheaper, { mode: "recalculated" }, false, paidInFull).ok, false, "never lowered without authorising the refund");
assert.deepEqual(resolveOwnerFare(cheaper, { mode: "keep" }, false, paidInFull), { ok: true, newFare: 269, additionalPayment: 0, refundAuthorised: 0, balanceReduction: 0 });
assert.deepEqual(resolveOwnerFare(cheaper, { mode: "recalculated" }, true, paidInFull), { ok: true, newFare: 240, additionalPayment: 0, refundAuthorised: 29, balanceReduction: 0 });
assert.deepEqual(resolveOwnerFare(dearer, { mode: "recalculated" }, false, paidInFull), { ok: true, newFare: 290, additionalPayment: 21, refundAuthorised: 0, balanceReduction: 0 });
assert.deepEqual(resolveOwnerFare(cheaper, { mode: "recalculated" }, true, onDeposit), { ok: true, newFare: 240, additionalPayment: 0, refundAuthorised: 0, balanceReduction: 29 }, "an unpaid balance goes down first");
assert.equal(describeFareDifference(269, 269).kind, "none");
assert.equal(describeFareDifference(269, 290).kind, "additional_payment");

// Address changes must be priced with a measured route (website quote pipeline).
const src = readFileSync("workers/addresses/src/booking-change-requests.ts", "utf8");
assert.match(src, /buildAuthoritativeSavedQuotePricing\(/, "a change must measure the route for the new address");
assert.doesNotMatch(src, /calculateAuthoritativeWebsiteQuote\(/, "no route-less repricing");
console.log("check-amendment-lower-fare: all assertions passed");
