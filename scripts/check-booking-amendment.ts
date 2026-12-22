/**
 * Booking amendment policy + saved-quote schedule recalculation checks.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateCustomerDateTimeAmendment,
  savedQuoteScheduleChanged,
  FREE_CUSTOMER_DATE_TIME_AMENDMENTS,
} from "../shared/booking-amendment";
import { calculateAuthoritativeWebsiteQuote } from "../src/lib/quote-service";
import { lockSavedQuotePricingFromServer } from "../shared/saved-quote";
import { isWithin24HoursOfPickup } from "../shared/refund-ops";

const cityBfsMetrics = { distanceKm: 14 / 0.621371, durationMinutes: 25 };

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function bookingBase(overrides: Record<string, unknown> = {}) {
  return {
    tripDate: "2026-08-25",
    tripTime: "10:00",
    pickupLabel: "Belfast City Hall",
    dropoffLabel: "Belfast International Airport",
    passengers: 2,
    suitcases: 2,
    status: "paid",
    operationalStatus: "confirmed" as const,
    paymentStatus: "paid" as const,
    dateTimeAmendmentCount: 0,
    amount: 55,
    amountRefunded: 0,
    ...overrides,
  };
}

function run() {
  const now48h = new Date("2026-08-23T10:00:00.000Z"); // ~48h before 25th 10:00 London (BST)
  const now12h = new Date("2026-08-24T22:00:00.000Z"); // within 24h of 25th 10:00 BST

  console.log("=== 1. Booking 48h away → first date/time amendment permitted ===");
  const ok = evaluateCustomerDateTimeAmendment({
    booking: bookingBase(),
    newTripDate: "2026-08-26",
    newTripTime: "11:00",
    now: now48h,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.farePreserved, false);
    assert.equal(ok.reason, "free_schedule_amendment_repriced");
    assert.equal(ok.amendmentsRemainingAfter, FREE_CUSTOMER_DATE_TIME_AMENDMENTS - 1);
  }

  console.log("=== 2. Booking 48h away → schedule change must reprice (not keep old fare) ===");
  assert.equal(ok.ok && ok.farePreserved, false);

  console.log("=== 3. Booking 12h away → automatic amendment rejected ===");
  assert.equal(isWithin24HoursOfPickup("2026-08-25", "10:00", now12h), true);
  const within = evaluateCustomerDateTimeAmendment({
    booking: bookingBase(),
    newTripDate: "2026-09-01",
    newTripTime: "10:00",
    now: now12h,
  });
  assert.equal(within.ok, false);
  if (!within.ok) {
    assert.equal(within.reason, "within_24_hours");
    assert.equal(within.contactRequired, true);
  }

  console.log("=== 4/5. Direct API path rejects within-24h (wiring + bypass protection) ===");
  // Customers no longer change a booking themselves (owner, 21 Dec 2026): these rules now live with the
  // approval workflow. scripts/check-booking-change-requests.ts runs the whole flow through the Worker.
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  const handlers = read("workers/addresses/src/booking-change-requests.ts");
  const commit = read("workers/addresses/src/booking-amendment-commit.ts");
  assert.match(handlers, /onlyMinorChangesOnline\(booking\) && needsDirectContactLate\(original, parsed\.changes\)/, "the 24-hour rule uses the pickup originally booked");
  assert.match(handlers, /within_24_hours/);
  assert.match(handlers, /403/);
  // Moving to a later date while inside 24h must still be rejected (cancellation bypass).
  const bypass = evaluateCustomerDateTimeAmendment({
    booking: bookingBase(),
    newTripDate: "2026-10-01",
    newTripTime: "09:00",
    now: now12h,
  });
  assert.equal(bypass.ok, false);
  if (!bypass.ok) assert.equal(bypass.reason, "within_24_hours");

  console.log("=== Free quota exhausted ===");
  const quota = evaluateCustomerDateTimeAmendment({
    booking: bookingBase({ dateTimeAmendmentCount: 1 }),
    newTripDate: "2026-08-26",
    newTripTime: "12:00",
    now: now48h,
  });
  assert.equal(quota.ok, false);
  if (!quota.ok) assert.equal(quota.reason, "free_quota_exhausted");

  console.log("=== 6. Saved quote date change → fare recalculated ===");
  assert.equal(
    savedQuoteScheduleChanged(
      { tripDate: "2026-08-25", tripTime: "10:00" },
      { tripDate: "2026-08-29", tripTime: "10:00" },
    ),
    true,
  );
  const weekday = calculateAuthoritativeWebsiteQuote({
    airportCode: "BFS",
    fromAirport: false,
    pickupAddress: "Belfast City Hall, Belfast BT1 5GS",
    dropoffAddress: "Belfast International Airport",
    returnJourney: false,
    outboundDate: "2026-08-25", // Tue
    outboundTime: "10:00",
    passengers: 2,
    suitcases: 2,
    routeMetrics: cityBfsMetrics,
  });
  const weekend = calculateAuthoritativeWebsiteQuote({
    airportCode: "BFS",
    fromAirport: false,
    pickupAddress: "Belfast City Hall, Belfast BT1 5GS",
    dropoffAddress: "Belfast International Airport",
    returnJourney: false,
    outboundDate: "2026-08-29", // Sat
    outboundTime: "10:00",
    passengers: 2,
    suitcases: 2,
    routeMetrics: cityBfsMetrics,
  });
  assert.equal(weekday.ok && weekend.ok, true);
  if (weekday.ok && weekend.ok) {
    // Locked weekday price must not be reused after a date change — server amount wins.
    const requoted = lockSavedQuotePricingFromServer({
      serverAmount: weekend.amount,
      clientSubmittedAmount: weekday.amount,
    });
    assert.equal(requoted.totalAmount, weekend.amount);
    if (Math.abs(weekday.amount - weekend.amount) >= 0.01) {
      assert.equal(
        (requoted.pricingMeta as { clientAmountMismatch?: boolean })?.clientAmountMismatch,
        true,
      );
    }
  }

  console.log("=== 7. Route/destination change → allowed >24h (must reprice server-side) ===");
  const material = evaluateCustomerDateTimeAmendment({
    booking: bookingBase(),
    newTripDate: "2026-08-26",
    newTripTime: "11:00",
    proposedPickupLabel: "Somewhere Else",
    now: now48h,
  });
  assert.equal(material.ok, true);
  if (material.ok) {
    assert.equal(material.farePreserved, false);
  }
  // Same material change within 24h remains blocked.
  const materialLate = evaluateCustomerDateTimeAmendment({
    booking: bookingBase(),
    newTripDate: "2026-08-26",
    newTripTime: "11:00",
    proposedPickupLabel: "Somewhere Else",
    now: now12h,
  });
  assert.equal(materialLate.ok, false);
  if (!materialLate.ok) assert.equal(materialLate.reason, "within_24_hours");

  console.log("=== 8. Amendment history retained (model + handler wiring) ===");
  const record = fs.readFileSync(path.join(root, "shared/paid-booking-record.ts"), "utf8");
  assert.match(record, /dateTimeAmendmentHistory/);
  assert.match(record, /dateTimeAmendmentCount/);
  assert.match(record, /originalTripDate/);
  assert.match(record, /amendmentHistory/);
  assert.match(commit, /dateTimeAmendmentHistory/);
  assert.match(handlers, /changedBy: "Owner"/);
  assert.match(handlers, /buildAuthoritativeSavedQuotePricing/);
  assert.match(commit, /sendUpdatedConfirmationForPaymentReference/);
  assert.match(handlers, /refund_not_authorised/);
  assert.match(read("workers/addresses/src/booking-amendment-handlers.ts"), /handleCustomerAmendAbandon/);
  assert.match(handlers, /manageBookingToken|ensureManageBookingToken/);

  const index = fs.readFileSync(path.join(root, "workers/addresses/src/index.ts"), "utf8");
  assert.match(index, /isPaidBookingAmendSchedulePath/);
  assert.match(index, /isPaidBookingAmendSchedulePath\(url\.pathname\)[^}]*handleCustomerAmendRetired\(origin\)/, "the old self-change call only refuses");
  assert.match(index, /handleCustomerChangeRequest/);
  assert.match(index, /handleOwnerChangeRequests/);
  assert.match(index, /saved-quotes\/requote/);
  assert.match(index, /scheduleChanged/);
  assert.match(index, /buildAuthoritativeSavedQuotePricing/);

  const terms = fs.readFileSync(path.join(root, "src/lib/terms.ts"), "utf8");
  assert.match(terms, /Changes to Your Booking/);
  assert.match(terms, /From 24 hours before the original scheduled pickup until/);
  // The owner's wording (22 Dec 2026), with the stricter 24-hour policy he set later that day.
  for (const agreed of [
    "Customers may request amendments to their confirmed booking through the Manage Booking facility more than 24 hours before their original scheduled pickup.",
    "All amendment requests are subject to availability, applicable pricing and approval by My Airport Taxi NI.",
    "Submitting an amendment request does not guarantee acceptance. The original booking remains confirmed and unchanged until written confirmation of the amendment has been issued and any additional payment has been received.",
    "The travel date, airport, pickup address and destination cannot be changed online during that period. Customers requiring significant changes must contact us directly via WhatsApp. We may agree to exceptional changes at our discretion.",
    "Personalised journey quotes are based on the specified journey details, including the travel date and time. Customers wishing to amend these details must contact us for a revised quotation.",
    "Personalised 5% loyalty offers are valid for 12 months from issuance and may be redeemed against one eligible future airport transfer. Customers are free to select their preferred journey, subject to our service area and availability.",
    "Loyalty offers cannot be combined with other discounts, exchanged for cash or redeemed more than once.",
  ]) assert.ok(terms.includes(JSON.stringify(agreed)), agreed);
  assert.match(terms, /described in Section 10;/, "the No-Shows section points at Waiting Time");
  const waiting = [...terms.matchAll(/^    title: "([^"]+)"/gm)].map((m) => m[1]).indexOf("Waiting Time") + 1;
  assert.equal(waiting, 10, "Waiting Time is still section 10");
  const faqs = fs.readFileSync(path.join(root, "src/lib/data.ts"), "utf8");
  for (const [name, text] of [["terms", terms], ["faqs", faqs], ["whatsapp", fs.readFileSync(path.join(root, "shared/whatsapp-knowledge.ts"), "utf8")]] as const) {
    assert.doesNotMatch(text, /one online change|one free date\/time change/i, `${name} still promises the old single change`);
  }

  console.log("check-booking-amendment: all assertions passed");
}

run();
