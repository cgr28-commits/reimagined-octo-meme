/**
 * Return Journey Offer — eligibility, timing, token, fare, and send-safety checks.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyReturnOfferSaving,
  buildReturnOfferAdminSummary,
  buildReturnOfferConfirmedPlaces,
  buildReturnOfferCustomerUrl,
  buildReturnOfferPublicSnapshot,
  isConfirmedReturnOfferPlace,
  returnOfferPlacesReadyForQuote,
  evaluateReturnOfferAccess,
  generateReturnOfferToken,
  hasCorrespondingReturnBooking,
  hashReturnOfferToken,
  isEligibleForReturnOffer,
  isReturnOfferAirportJourney,
  normalizeReturnOfferToken,
  paidBookingToReturnOfferSnapshot,
  ownerManualReturnOfferUi,
  pickManualJourneyCompletedAt,
  planManualReturnOfferSend,
  planReturnOfferProcessing,
  resolveReturnOfferDirection,
  resolveReturnOfferSchedule,
  shouldApplyReturnOfferDiscount,
  type ReturnOfferBookingSnapshot,
  type ReturnOfferRecord,
} from "../shared/return-offer";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { calculateUniversalJourneyFareGbp } from "../shared/universal-distance-pricing";
import { defaultOwnerPricingSettings, ownerPricingEngineOptions } from "../shared/owner-pricing-config";
import { SALOON_VEHICLE, ESTATE_VEHICLE } from "../src/lib/vehicle-selection";
import { buildReturnOfferEmail } from "../shared/return-offer-emails";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`ok - ${name}`);
    })
    .catch((error) => {
      console.error(`fail - ${name}`);
      throw error;
    });
}

function baseBooking(
  overrides: Partial<ReturnOfferBookingSnapshot> = {},
): ReturnOfferBookingSnapshot {
  return {
    paymentReference: "pay-local-1",
    customerEmail: "pat@example.com",
    customerName: "Pat Murphy",
    pickupLabel: "Newtownabbey, County Antrim",
    dropoffLabel: "Belfast International Airport",
    returnJourney: false,
    airportCode: "BFS",
    isFromAirport: false,
    isAirportTrip: true,
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: "2026-09-01T10:00:00.000Z",
    tripDate: "2026-09-10",
    tripTime: "09:00",
    ...overrides,
  };
}

function visitorBooking(
  overrides: Partial<ReturnOfferBookingSnapshot> = {},
): ReturnOfferBookingSnapshot {
  return baseBooking({
    paymentReference: "pay-visitor-1",
    pickupLabel: "Belfast International Airport",
    dropoffLabel: "Titanic Hotel Belfast",
    isFromAirport: true,
    tripDate: "2026-09-02",
    tripTime: "14:00",
    ...overrides,
  });
}

async function run() {
  await check("1. Local address → airport, one-way is eligible", () => {
    const result = isEligibleForReturnOffer(baseBooking());
    assert.equal(result.eligible, true);
    assert.equal(result.direction, "local_to_airport");
    assert.equal(result.airportCode, "BFS");
  });

  await check("2. Original booking includes return — never eligible", () => {
    const withFlag = isEligibleForReturnOffer(baseBooking({ returnJourney: true }));
    assert.equal(withFlag.eligible, false);
    assert.equal(withFlag.reason, "return_already_included");
    const withDate = isEligibleForReturnOffer(
      baseBooking({ returnDate: "2026-09-17", returnTime: "18:00" }),
    );
    assert.equal(withDate.eligible, false);
    assert.equal(withDate.reason, "return_already_included");
  });

  await check("3. Airport → hotel, one-way is eligible", () => {
    const result = isEligibleForReturnOffer(visitorBooking());
    assert.equal(result.eligible, true);
    assert.equal(result.direction, "airport_to_local");
  });

  await check("4. Airport → local address, one-way is eligible", () => {
    const result = isEligibleForReturnOffer(
      visitorBooking({
        dropoffLabel: "12 High Street, Carrickfergus",
      }),
    );
    assert.equal(result.eligible, true);
    assert.equal(result.direction, "airport_to_local");
  });

  await check("5. Separate corresponding return booked — no email", () => {
    const original = baseBooking();
    const laterReturn = baseBooking({
      paymentReference: "pay-return-later",
      pickupLabel: "Belfast International Airport",
      dropoffLabel: "Newtownabbey, County Antrim",
      createdAt: "2026-09-02T10:00:00.000Z",
    });
    assert.equal(hasCorrespondingReturnBooking(original, [original, laterReturn]), true);
    const plan = planReturnOfferProcessing({
      booking: original,
      correspondingReturnBooked: true,
      now: new Date("2026-09-03T12:00:00.000Z"),
    });
    assert.equal(plan.shouldSend, false);
    assert.equal(plan.reason, "corresponding_return_booked");
  });

  await check("6. Cancelled booking — no email", () => {
    const result = isEligibleForReturnOffer(
      baseBooking({ status: "cancelled", operationalStatus: "cancelled" }),
    );
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "cancelled_or_refunded");
  });

  await check("7. Offer already sent — no duplicate", () => {
    const plan = planReturnOfferProcessing({
      booking: baseBooking(),
      existing: { status: "SENT", emailSentAt: "2026-09-03T10:00:00.000Z" },
      correspondingReturnBooked: false,
      now: new Date("2026-09-04T12:00:00.000Z"),
    });
    assert.equal(plan.shouldSend, false);
    assert.equal(plan.reason, "offer_already_sent");
  });

  await check("8. Local booking older than 48h with outbound still far — can send", () => {
    const booking = baseBooking({
      createdAt: "2026-09-01T10:00:00.000Z",
      tripDate: "2026-09-10",
      tripTime: "09:00",
    });
    const plan = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      now: new Date("2026-09-03T12:00:00.000Z"),
    });
    assert.equal(plan.eligible, true);
    assert.equal(plan.shouldSend, true);
    assert.equal(plan.reason, "standard_local_delay");
  });

  await check("9. Last-minute local booking uses shorter delay", () => {
    const booking = baseBooking({
      createdAt: "2026-09-08T10:00:00.000Z",
      tripDate: "2026-09-09",
      tripTime: "18:00",
    });
    const schedule = resolveReturnOfferSchedule(booking, {
      direction: "local_to_airport",
      now: new Date("2026-09-08T11:00:00.000Z"),
    });
    assert.equal(schedule.reason, "last_minute_local_delay");
    assert.ok(schedule.scheduledAt);
    assert.equal(schedule.scheduledAt, "2026-09-08T22:00:00.000Z");
  });

  await check("10. Airport→hotel completed — schedule ~24h after completion", () => {
    const booking = visitorBooking({
      createdAt: "2026-09-01T10:00:00.000Z",
      tripDate: "2026-09-02",
      tripTime: "14:00",
    });
    const completedAt = "2026-09-02T16:00:00.000Z";
    const schedule = resolveReturnOfferSchedule(booking, {
      direction: "airport_to_local",
      now: new Date("2026-09-02T16:05:00.000Z"),
      journeyCompletedAt: completedAt,
    });
    assert.equal(schedule.reason, "after_completion");
    assert.equal(schedule.scheduledAt, "2026-09-03T16:00:00.000Z");
    const beforeDue = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: completedAt,
      now: new Date("2026-09-03T10:00:00.000Z"),
    });
    assert.equal(beforeDue.shouldSend, false);
    const afterDue = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: completedAt,
      now: new Date("2026-09-03T16:05:00.000Z"),
    });
    assert.equal(afterDue.shouldSend, true);
  });

  await check("11. Airport→hotel created but not completed — do not send early", () => {
    const booking = visitorBooking({
      createdAt: "2026-09-01T10:00:00.000Z",
      tripDate: "2026-09-04",
      tripTime: "14:00",
    });
    const plan = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      now: new Date("2026-09-02T10:00:00.000Z"),
    });
    assert.equal(plan.shouldSend, false);
    assert.equal(plan.reason, "awaiting_completion");
    assert.equal(plan.status, "ELIGIBLE");
  });

  await check("12. Valid link — says what it is worth and until when, and nothing personal", () => {
    const snapshot = buildReturnOfferPublicSnapshot({ expiresAt: "2027-09-01T10:00:00.000Z" } as never);
    assert.equal(snapshot.expiresAt, "2027-09-01T10:00:00.000Z");
    assert.equal(snapshot.discountPercentLabel, "5%");
    const url = buildReturnOfferCustomerUrl("https://www.myairporttaxini.co.uk", "abc");
    assert.match(url, /\/book\?returnOffer=/);
    assert.doesNotMatch(url, /pat@example/);
    assert.doesNotMatch(url, /pay-local/);
  });

  await check("13. Customer changes time/date — offer remains valid", () => {
    const access = evaluateReturnOfferAccess({
      status: "SENT",
      expiresAt: "2027-10-01T00:00:00.000Z",
    } as ReturnOfferRecord);
    assert.equal(access.ok, true);
    assert.equal(
      shouldApplyReturnOfferDiscount({
        tokenValid: true,
        pickupLabel: "Belfast International Airport",
        dropoffLabel: "Hotel B, Belfast",
      }),
      true,
    );
  });

  await check("14. Pickup address change — fare recalculates and 5% applies", () => {
    const before = composeWebsiteFareBreakdown({
      journeyFareBeforeAirportAccessGbp: 60,
      airportFixedCostsGbp: 0,
      airportAccessChargeGbp: 5,
      returnOfferDiscountRate: 0.05,
    });
    const after = composeWebsiteFareBreakdown({
      journeyFareBeforeAirportAccessGbp: 72,
      airportFixedCostsGbp: 0,
      airportAccessChargeGbp: 5,
      returnOfferDiscountRate: 0.05,
    });
    assert.equal(before.returnOfferSavingGbp, 3);
    assert.equal(before.finalAmountPayableGbp, 62);
    assert.equal(after.returnOfferSavingGbp, 3.6);
    assert.equal(after.finalAmountPayableGbp, 73);
    assert.equal(after.airportAccessChargeGbp, 5);
  });

  await check("15. Unrelated non-airport trip — 5% rejected", () => {
    assert.equal(
      isReturnOfferAirportJourney("12 High Street, Belfast", "Bangor Marina"),
      false,
    );
    assert.equal(
      shouldApplyReturnOfferDiscount({
        tokenValid: true,
        pickupLabel: "12 High Street, Belfast",
        dropoffLabel: "Bangor Marina",
      }),
      false,
    );
  });

  await check("16. Invalid token — no discount and no private access", () => {
    const access = evaluateReturnOfferAccess(null);
    assert.equal(access.ok, false);
    assert.equal(access.reason, "invalid_token");
    assert.equal(
      shouldApplyReturnOfferDiscount({
        tokenValid: false,
        pickupLabel: "Belfast International Airport",
        dropoffLabel: "Newtownabbey",
      }),
      false,
    );
  });

  await check("17. Reused redeemed token — cannot discount again", () => {
    const access = evaluateReturnOfferAccess({
      status: "REDEEMED",
      redeemedAt: "2026-09-04T10:00:00.000Z",
    } as ReturnOfferRecord);
    assert.equal(access.ok, false);
    assert.equal(access.reason, "redeemed");
  });

  await check("18. Payment fail — offer not redeemed in checkout create", () => {
    const checkout = read("workers/addresses/src/index.ts");
    assert.match(checkout, /resolveReturnOfferForPayment/);
    assert.doesNotMatch(checkout, /markReturnOfferRedeemed|redeemLoyaltyOfferForBooking/);
  });

  await check("19. Successful payment — offer spent only once the new booking is saved, and linked to it", () => {
    const save = read("workers/addresses/src/refund-handlers.ts");
    const store = read("workers/addresses/src/return-offer-store.ts");
    assert.match(store, /status: "REDEEMED"/);
    assert.match(store, /returnBookingPaymentReference/);
    const from = save.indexOf("export async function savePaidBookingRecordFromConfirm");
    const saved = save.indexOf("await savePaidBookingRecord(input.env.TRACKING_STORE, record);", from);
    const spent = save.indexOf("redeemLoyaltyOfferForBooking(", from);
    assert.ok(from > 0 && saved > from && spent > saved, "saved first, then spent");
    assert.match(save.slice(spent, spent + 300), /bookingReference: input\.paymentReference/);
  });

  await check("20. Scheduler runs twice — only one email via claim", () => {
    const store = read("workers/addresses/src/return-offer-store.ts");
    const handlers = read("workers/addresses/src/return-offer-handlers.ts");
    assert.match(store, /tryClaimReturnOfferSend/);
    assert.match(store, /already_sent/);
    assert.match(store, /lost_race/);
    assert.match(handlers, /tryClaimReturnOfferSend/);
    assert.match(handlers, /processDueReturnOffers/);
    const second = planReturnOfferProcessing({
      booking: baseBooking(),
      existing: { status: "SENT", emailSentAt: "2026-09-03T12:00:00.000Z" },
      correspondingReturnBooked: false,
      now: new Date("2026-09-03T13:00:00.000Z"),
    });
    assert.equal(second.shouldSend, false);
  });

  await check("Token is hashed and URL hides booking data", async () => {
    const token = generateReturnOfferToken();
    assert.equal(token.length, 64);
    assert.equal(normalizeReturnOfferToken(token), token);
    const hash = await hashReturnOfferToken(token);
    assert.equal(hash.length, 64);
    assert.notEqual(hash, token);
  });

  await check("5% applies to journey fare only — Express stays full", () => {
    const breakdown = composeWebsiteFareBreakdown({
      journeyFareBeforeAirportAccessGbp: 60,
      airportFixedCostsGbp: 8,
      airportAccessChargeGbp: 5,
      returnOfferDiscountRate: 0.05,
    });
    assert.equal(breakdown.returnOfferSavingGbp, 3);
    assert.equal(breakdown.journeyFareAfterPromotionsGbp, 57);
    assert.equal(breakdown.airportFixedCostsGbp, 8);
    assert.equal(breakdown.airportAccessChargeGbp, 5);
    assert.equal(breakdown.finalAmountPayableGbp, 70);
  });

  await check("Configured Estate uplift remains in the fare before the 5%", () => {
    for (const upliftGbp of [7, 10]) {
      const pricing = { ...defaultOwnerPricingSettings(), estate: { upliftGbp } };
      const options = { ...ownerPricingEngineOptions(pricing), saloonFareGbp: 40 };
      const saloonFare = calculateUniversalJourneyFareGbp(0, SALOON_VEHICLE, options).journeyFareGbp;
      const estateFare = calculateUniversalJourneyFareGbp(0, ESTATE_VEHICLE, options).journeyFareGbp;
      assert.equal(estateFare - saloonFare, pricing.estate.upliftGbp);
      const estate = applyReturnOfferSaving(estateFare);
      assert.equal(estate.savingGbp, Math.round(estateFare * 0.05 * 100) / 100);
      assert.equal(estate.fareAfterGbp, estateFare - estate.savingGbp);
      const breakdown = composeWebsiteFareBreakdown({
        journeyFareBeforeAirportAccessGbp: estateFare,
        airportFixedCostsGbp: 8,
        airportAccessChargeGbp: 5,
        returnOfferDiscountRate: 0.05,
      });
      assert.equal(breakdown.returnOfferSavingGbp, estate.savingGbp);
      assert.equal(breakdown.airportFixedCostsGbp, 8);
      assert.equal(breakdown.airportAccessChargeGbp, 5);
      assert.equal(breakdown.finalAmountPayableGbp, Math.ceil(estate.fareAfterGbp + 8 + 5));
    }
  });

  await check("Direction detection for BHD, DUB, LDY", () => {
    assert.equal(
      resolveReturnOfferDirection({
        pickupLabel: "Belfast City Airport",
        dropoffLabel: "Queen's Quarter Hotel",
      }),
      "airport_to_local",
    );
    assert.equal(
      resolveReturnOfferDirection({
        pickupLabel: "Belfast",
        dropoffLabel: "Dublin Airport",
      }),
      "local_to_airport",
    );
    assert.equal(
      resolveReturnOfferDirection({
        pickupLabel: "City of Derry Airport",
        dropoffLabel: "Derry City Hotel",
      }),
      "airport_to_local",
    );
  });

  await check("Email uses the agreed loyalty wording and no public code", () => {
    const email = buildReturnOfferEmail({
      customerName: "Pat Murphy",
      ctaUrl: "https://www.myairporttaxini.co.uk/book?returnOffer=abc",
      expiresAt: "2027-09-01T10:00:00.000Z",
    });
    assert.match(email.subject, /5% off your next airport transfer/);
    assert.match(email.text, /Whether you’re returning home, flying through a different airport or planning your next trip/);
    assert.match(email.text, /Your exclusive 5% discount will be applied automatically\./);
    assert.match(email.text, /used once, until 01-09-2027/);
    assert.doesNotMatch(email.text, /RETURN5/);
  });

  await check("Worker wires hourly cron, token lookup, and SumUp redeem-after-paid", () => {
    const worker = read("workers/addresses/src/index.ts");
    const wrangler = read("workers/addresses/wrangler.toml");
    const card = read("src/components/QuoteCard.tsx");
    const owner = read("src/components/OwnerPaidBookingsPanel.tsx");
    assert.match(worker, /processDueReturnOffers/);
    assert.match(worker, /isReturnOfferLookupPath/);
    assert.match(worker, /returnOfferToken/);
    assert.match(wrangler, /RETURN_OFFER_LOCAL_TO_AIRPORT_DELAY_HOURS/);
    assert.match(card, /returnOfferToken/);
    assert.match(card, /Your exclusive 5% discount/);
    assert.match(owner, /OwnerLoyaltyOffer/);
    assert.match(read("src/app/book/page.tsx"), /returnOffer/);
  });

  await check("Manual send bypasses the waiting delay for a completed local→airport booking", () => {
    const booking = baseBooking({ createdAt: "2026-09-04T08:00:00.000Z" });
    const now = new Date("2026-09-04T09:00:00.000Z");
    const scheduled = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      now,
    });
    assert.equal(scheduled.shouldSend, false);
    const beforeComplete = planManualReturnOfferSend({
      booking,
      correspondingReturnBooked: false,
      now,
    });
    assert.equal(beforeComplete.shouldSend, false);
    assert.equal(beforeComplete.reason, "awaiting_completion");
    const manual = planManualReturnOfferSend({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: "2026-09-04T08:45:00.000Z",
      now,
    });
    assert.equal(manual.shouldSend, true);
    assert.equal(manual.eligible, true);
    assert.equal(manual.reason, "manual_send");
  });

  await check("Manual send after airport→local completion skips the 24h wait", () => {
    const booking = visitorBooking({
      createdAt: "2026-09-03T10:00:00.000Z",
      tripDate: "2026-09-04",
      tripTime: "08:00",
    });
    const now = new Date("2026-09-04T10:30:00.000Z");
    const scheduled = planReturnOfferProcessing({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: "2026-09-04T10:00:00.000Z",
      now,
    });
    assert.equal(scheduled.shouldSend, false);
    const manual = planManualReturnOfferSend({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: "2026-09-04T10:00:00.000Z",
      now,
    });
    assert.equal(manual.shouldSend, true);
  });

  await check("Manual send blocked while airport→local journey is still in progress", () => {
    const booking = visitorBooking({
      tripDate: "2026-09-04",
      tripTime: "14:00",
    });
    const manual = planManualReturnOfferSend({
      booking,
      correspondingReturnBooked: false,
      now: new Date("2026-09-04T13:00:00.000Z"),
    });
    assert.equal(manual.shouldSend, false);
    assert.equal(manual.reason, "awaiting_completion");
  });

  await check("Owner manual UI shows the action on completed journeys in both directions", () => {
    const airportToCustomer = ownerManualReturnOfferUi({
      displayedLegCompleted: true,
      cancelledOrRefunded: false,
      customerEmail: "pat@example.com",
    });
    assert.equal(airportToCustomer.showAction, true);
    assert.equal(airportToCustomer.enabled, true);
    assert.equal(airportToCustomer.label, "Email 5% loyalty offer");
    assert.equal(airportToCustomer.whatsAppEnabled, true);

    const customerToAirport = ownerManualReturnOfferUi({
      displayedLegCompleted: true,
      cancelledOrRefunded: false,
      customerEmail: "victor@example.com",
    });
    assert.equal(customerToAirport.showAction, true);
    assert.equal(customerToAirport.enabled, true);

    const scheduled = ownerManualReturnOfferUi({
      displayedLegCompleted: false,
      cancelledOrRefunded: false,
      customerEmail: "pat@example.com",
    });
    assert.equal(scheduled.showAction, false);

    const alreadySent = ownerManualReturnOfferUi({
      displayedLegCompleted: true,
      cancelledOrRefunded: false,
      customerEmail: "pat@example.com",
      offerStatus: "SENT",
      offerSentAt: "2026-09-04T12:00:00.000Z",
    });
    assert.equal(alreadySent.showAction, true);
    assert.equal(alreadySent.alreadySent, true);
    assert.equal(alreadySent.enabled, false, "never a second email");
    assert.equal(alreadySent.whatsAppEnabled, true, "the same offer can still be copied for WhatsApp");

    const noEmail = ownerManualReturnOfferUi({
      displayedLegCompleted: true,
      cancelledOrRefunded: false,
      customerEmail: "",
    });
    assert.equal(noEmail.enabled, false);
    assert.equal(noEmail.whatsAppEnabled, true);
    assert.match(noEmail.explanation || "", /email/i);

    const cancelled = ownerManualReturnOfferUi({
      displayedLegCompleted: true,
      cancelledOrRefunded: true,
      customerEmail: "pat@example.com",
    });
    assert.equal(cancelled.showAction, false);

    assert.equal(
      pickManualJourneyCompletedAt({
        outboundCompletedAt: "2026-09-05T10:30:00.000Z",
      }),
      "2026-09-05T10:30:00.000Z",
    );
    assert.equal(
      pickManualJourneyCompletedAt({
        trackingCompletedAt: "2026-09-05T09:00:00.000Z",
        outboundCompletedAt: "2026-09-05T10:30:00.000Z",
      }),
      "2026-09-05T09:00:00.000Z",
    );
  });

  await check("Manual send is blocked after the offer was already sent", () => {
    const manual = planManualReturnOfferSend({
      booking: baseBooking(),
      existing: { status: "SENT", emailSentAt: "2026-09-03T12:00:00.000Z" },
      correspondingReturnBooked: false,
      now: new Date("2026-09-04T09:00:00.000Z"),
    });
    assert.equal(manual.shouldSend, false);
    assert.equal(manual.reason, "offer_already_sent");
  });

  await check("Manual send is blocked after the offer was redeemed", () => {
    const manual = planManualReturnOfferSend({
      booking: baseBooking(),
      existing: { status: "REDEEMED", emailSentAt: "2026-09-03T12:00:00.000Z" },
      correspondingReturnBooked: false,
      now: new Date("2026-09-04T09:00:00.000Z"),
    });
    assert.equal(manual.shouldSend, false);
    assert.equal(manual.reason, "offer_already_redeemed");
  });

  await check("Loyalty offer: having booked their way back, or a return, no longer rules a customer out", () => {
    const done = { journeyCompletedAt: "2026-09-04T08:45:00.000Z", now: new Date("2026-09-04T09:00:00.000Z") };
    const original = baseBooking();
    const reverse = baseBooking({
      paymentReference: "pay-return-1",
      pickupLabel: original.dropoffLabel,
      dropoffLabel: original.pickupLabel,
    });
    // The automatic email keeps its own rule (unchanged): not when the way back is already booked.
    assert.equal(hasCorrespondingReturnBooking(original, [original, reverse]), true);
    assert.equal(planReturnOfferProcessing({ booking: original, correspondingReturnBooked: true, now: done.now }).shouldSend, false);
    assert.equal(planManualReturnOfferSend({ booking: original, ...done }).shouldSend, true);
    assert.equal(planManualReturnOfferSend({ booking: baseBooking({ returnJourney: true, returnDate: "2026-09-12" }), ...done }).shouldSend, true);
  });

  await check("Manual send is blocked for ineligible original bookings", () => {
    const cancelled = planManualReturnOfferSend({
      booking: baseBooking({ operationalStatus: "cancelled" }),
      correspondingReturnBooked: false,
    });
    assert.equal(cancelled.shouldSend, false);
    assert.equal(cancelled.reason, "cancelled_or_refunded");

    const noEmail = planManualReturnOfferSend({
      booking: baseBooking({ customerEmail: "" }),
      correspondingReturnBooked: false,
    });
    assert.equal(noEmail.shouldSend, false);
    assert.equal(noEmail.reason, "missing_email");
  });

  await check("Owner summary canSendNow is true after completion, before the automatic delay", () => {
    const booking = baseBooking({ createdAt: "2026-09-04T08:00:00.000Z" });
    const now = new Date("2026-09-04T09:00:00.000Z");
    const before = buildReturnOfferAdminSummary({
      booking,
      correspondingReturnBooked: false,
      now,
    });
    assert.equal(before.canSendNow, false);
    const summary = buildReturnOfferAdminSummary({
      booking,
      correspondingReturnBooked: false,
      journeyCompletedAt: "2026-09-04T08:40:00.000Z",
      now,
    });
    assert.equal(summary.canSendNow, true);
    assert.equal(summary.status, "SCHEDULED");
  });

  await check("Manual send still uses live fare 5% — not the original paid amount", () => {
    const originalPaid = 80;
    const newJourneyFare = 62;
    const breakdown = composeWebsiteFareBreakdown({
      journeyFareBeforeAirportAccessGbp: newJourneyFare,
      airportFixedCostsGbp: 9,
      airportAccessChargeGbp: 5,
      returnOfferDiscountRate: 0.05,
    });
    assert.equal(breakdown.returnOfferSavingGbp, 3.1);
    assert.notEqual(breakdown.returnOfferSavingGbp, originalPaid * 0.05);
    assert.equal(breakdown.airportFixedCostsGbp, 9);
    assert.equal(breakdown.airportAccessChargeGbp, 5);
    assert.equal(breakdown.finalAmountPayableGbp, 73);
  });

  await check("Owner dashboard wires confirmed manual send without changing hourly cron", () => {
    const owner = read("src/components/OwnerPaidBookingsPanel.tsx");
    const handlers = read("workers/addresses/src/return-offer-handlers.ts");
    const worker = read("workers/addresses/src/index.ts");
    const api = read("src/lib/paid-bookings-api.ts");
    const offer = read("src/components/OwnerLoyaltyOffer.tsx");
    assert.match(owner, /<OwnerLoyaltyOffer/);
    assert.match(offer, /ownerManualReturnOfferUi/);
    assert.match(offer, /\{busy === "email" \? "Sending…" : ui\.label\}/);
    assert.match(offer, /channel === "email" && !window\.confirm/, "an email needs a second tap");
    assert.match(offer, /sendManualReturnOfferNow\(ownerKey, booking\.paymentReference, channel\)/);
    assert.match(owner, /openBookingRequest/);
    assert.doesNotMatch(owner, /returnOffer\?\.canSendNow \?/);
    assert.match(api, /paid-bookings\/return-offer\/send/);
    assert.match(handlers, /handleManualReturnOfferSend/);
    assert.match(handlers, /planManualReturnOfferSend/);
    assert.match(handlers, /pickManualJourneyCompletedAt/);
    assert.match(handlers, /outboundCompletedAt/);
    assert.match(handlers, /This journey is not marked completed yet/);
    assert.match(handlers, /processDueReturnOffers/);
    assert.match(worker, /processDueReturnOffers/);
    assert.match(worker, /isManualReturnOfferSendPath/);
    assert.match(worker, /paid-bookings-return-offer-send/);
    assert.match(
      read("workers/addresses/src/paid-booking-handlers.ts"),
      /returnOffer: buildReturnOfferAdminSummary\(\{[\s\S]*journeyCompletedAt,/,
    );
  });
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
