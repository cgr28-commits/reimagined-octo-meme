/**
 * The personalised 5% Customer Loyalty Discount, end to end through the real Worker (owner brief, 21 Dec 2026):
 * any airport journey, applied automatically, used once, 12 months, never combined, decided on the server.
 * Fictional customers, mocked Stripe/Resend/maps, no network.
 *
 * Run: npx tsx scripts/check-loyalty-offer.ts
 */
import assert from "node:assert/strict";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { createWorkerHarness, ORIGIN } from "./lib/worker-harness";
import { buildLoyaltyOfferWhatsAppMessage, loyaltyOfferExpiry } from "../shared/loyalty-offer";
import { resolveExpressDropOff } from "../shared/express-drop-off";
import { defaultMeetGreetFees, quoteAirportAccessCharges } from "../shared/meet-greet";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { createPaymentCheckout } from "../src/lib/create-payment";
import { calculateServerQuote } from "../src/lib/quick-quote-api";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { saveTrackingJob } from "../workers/addresses/src/tracking-store";

const log = console.log;
console.log = () => undefined;
let passed = 0;
const ok = (name: string) => {
  passed++;
  log(`OK  ${name}`);
};

const DAY = standardFareTestDate(20);
const LATER = standardFareTestDate(24);
const BFS = "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB";
const BHD = "George Best Belfast City Airport (BHD), Sydenham Bypass, Belfast BT3 9JH";
type Harness = ReturnType<typeof createWorkerHarness>;

/** A completed booking, and the offer the owner prepares for it. */
async function offered(h: Harness, index = 0) {
  const c = fictionalCustomer(index);
  const done = new Date(Date.now() - 86_400_000);
  const day = done.toISOString().slice(0, 10);
  await savePaidBookingRecord(h.kv, {
    paymentReference: c.paymentReference,
    customerReference: c.bookingReference,
    checkoutId: `cs_live_original${index}`,
    amount: 53,
    currency: "GBP",
    amountPaidLabel: "£53.00",
    customerName: c.name,
    customerEmail: c.email,
    mobileNumber: c.mobile,
    tripLabel: "Airport drop-off",
    pickupLabel: c.address,
    dropoffLabel: BFS,
    returnJourney: false,
    tripDate: day,
    tripTime: "09:00",
    passengers: 2,
    suitcases: 2,
    calendarEventIds: [],
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    isAirportTrip: true,
    isFromAirport: false,
    airportCode: "BFS",
    vehicle: SALOON_VEHICLE,
    createdAt: done.toISOString(),
  } as unknown as PaidBookingRecord);
  await saveTrackingJob(h.kv, {
    token: `track-token-for-check-${index}`,
    paymentReference: c.paymentReference,
    journeyLeg: "outbound",
    tripDate: day,
    tripTime: "09:00",
    pickupAt: `${day}T09:00`,
    pickupLabel: c.address,
    dropoffLabel: BFS,
    status: "completed",
    journeyStatus: "completed",
    journeyCompletedAt: done.toISOString(),
    createdAt: done.toISOString(),
  } as never);
  const send = () => h.post("/paid-bookings/return-offer/send", { paymentReference: c.paymentReference, channel: "whatsapp" }, { owner: true });
  const sent = await send();
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const token = new URL(/https:\/\/\S+/.exec(sent.data.message)![0]).searchParams.get("returnOffer")!;
  return { c, sent: sent.data, send, token, lookup: () => h.get(`/return-offers/by-token?t=${token}`) };
}

type Trip = { from: string; to: string; airport: "BFS" | "BHD"; fromAirport: boolean; date?: string; time?: string; returnJourney?: boolean };
/** What the website does: price the journey, then ask for a payment page. */
async function checkout(token: string | undefined, trip: Trip, who = fictionalCustomer(0), extra: Record<string, unknown> = {}) {
  const date = trip.date ?? DAY;
  const time = trip.time ?? "12:00";
  const quote = await calculateServerQuote({
    pickupAddress: trip.from,
    dropoffAddress: trip.to,
    airportCode: trip.airport,
    fromAirport: trip.fromAirport,
    returnJourney: Boolean(trip.returnJourney),
    outboundDate: date,
    outboundTime: time,
    returnDate: trip.returnJourney ? LATER : "",
    returnTime: trip.returnJourney ? "12:00" : "",
    passengers: 3,
    suitcases: 1,
    vehicleType: SALOON_VEHICLE,
  } as never);
  assert.ok(quote.ok, JSON.stringify(quote));
  // The total the customer sees, worked out the way the website does it.
  const legs = resolveExpressDropOff({ airportCode: trip.airport, fromAirport: trip.fromAirport, returnJourney: Boolean(trip.returnJourney), selected: true, outboundSelected: true, returnSelected: true }).legs;
  const access = quoteAirportAccessCharges({ airportCode: trip.airport, fromAirport: trip.fromAirport, returnJourney: Boolean(trip.returnJourney), expressLegs: legs, fees: defaultMeetGreetFees() });
  const total = composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
    airportFixedCostsGbp: quote.airportFixedCostsGbp,
    airportAccessChargeGbp: access.airportAccessChargeGbp,
    returnJourney: Boolean(trip.returnJourney),
    preserveFixedFarePence: quote.preserveBfsMinimumPence,
    ...(token ? { returnOfferDiscountRate: 0.05 } : {}),
  }).finalAmountPayableGbp;
  return createPaymentCheckout({
    amount: total,
    acceptedFinalAmountGbp: total,
    description: "Loyalty check",
    redirectUrl: `${ORIGIN}/booking-confirmed/`,
    journeyFareGbp: quote.journeyFareGbp,
    airportFixedCostsGbp: quote.airportFixedCostsGbp,
    quoteReceipt: quote.quoteReceipt,
    ...(token ? { returnOfferToken: token } : {}),
    booking: {
      customerName: who.name,
      customerEmail: who.email,
      mobileNumber: who.mobile,
      tripLabel: "Airport transfer",
      pickupLabel: trip.from,
      dropoffLabel: trip.to,
      returnJourney: Boolean(trip.returnJourney),
      tripDate: date,
      tripTime: time,
      returnDate: trip.returnJourney ? LATER : "",
      returnTime: trip.returnJourney ? "12:00" : "",
      passengers: 3,
      suitcases: 1,
      vehicle: SALOON_VEHICLE,
      isAirportTrip: true,
      airportCode: trip.airport,
      isFromAirport: trip.fromAirport,
      estimatedPrice: `£${total.toFixed(2)}`,
      termsAcceptedAt: new Date().toISOString(),
    } as never,
    ...extra,
  } as never);
}
const HOME = fictionalCustomer(1).address;

async function main() {
  const h = createWorkerHarness();
  const offer = await offered(h);

  {
    assert.ok(offer.sent.message.startsWith("🎁 A little thank you – 5% OFF your next airport transfer!"));
    assert.equal(offer.sent.message, buildLoyaltyOfferWhatsAppMessage(/https:\/\/\S+/.exec(offer.sent.message)![0]));
    assert.ok(offer.sent.whatsAppUrl.startsWith("https://wa.me/447700900101?text="));
    assert.equal(h.emails.length, 0, "preparing a WhatsApp message sends nothing by itself");
    ok("the dashboard prepares the owner's exact WhatsApp wording with the personal link, and sends nothing itself");

    const seen = await offer.lookup();
    assert.equal(seen.data.quote.expiresAt.slice(0, 10), loyaltyOfferExpiry(new Date()).slice(0, 10));
    assert.deepEqual(Object.keys(seen.data.quote).sort(), ["discountPercentLabel", "expiresAt", "firstName"], "no address, email or phone number is given out by the link");
    ok("the offer lasts 12 months from today and its link reveals no journey or contact details");

    const again = await offer.send();
    const second = new URL(/https:\/\/\S+/.exec(again.data.message)![0]).searchParams.get("returnOffer")!;
    assert.notEqual(second, offer.token);
    assert.equal((await h.get(`/return-offers/by-token?t=${second}`)).data.quote.expiresAt, seen.data.quote.expiresAt);
    ok("preparing it again gives another link to the same single offer, with the same end date");
    assert.equal((await h.post("/paid-bookings/return-offer/send", { paymentReference: offer.c.paymentReference, channel: "whatsapp" })).status, 401);
    ok("only the owner can create an offer");

    // Someone else's journey entirely: a different airport, place, day, time and party than the original booking.
    const full = await checkout(undefined, { from: BHD, to: HOME, airport: "BHD", fromAirport: true });
    const fullPage = h.openSessions().at(-1)!;
    assert.ok(full.checkoutId);
    h.sessions.get(fullPage.id)!.status = "expired";
    const h2 = createWorkerHarness();
    const o2 = await offered(h2);
    await checkout(o2.token, { from: BHD, to: HOME, airport: "BHD", fromAirport: true });
    const cheap = h2.openSessions()[0]!;
    assert.ok(cheap.amount_total < fullPage.amount_total, `${cheap.amount_total} < ${fullPage.amount_total}`);
    const pct = 1 - cheap.amount_total / fullPage.amount_total;
    assert.ok(pct >= 0.03 && pct <= 0.07, `about 5% after whole-pound rounding, got ${(pct * 100).toFixed(1)}%`);
    ok("the 5% applies by itself to a completely different airport journey, with no code to type");

    // ── Single use ────────────────────────────────────────────────────────────────────────────────
    assert.equal((await o2.lookup()).status, 200, "an unpaid page doesn't use the offer up");
    await checkout(o2.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, time: "18:00" });
    assert.equal(h2.sessions.get(cheap.id)!.status, "expired", "changing their mind closes the earlier page");
    assert.equal(h2.openSessions().length, 1);
    ok("redemption waits for payment; a new choice closes the earlier unpaid page, so only one can ever be paid");

    const page = h2.openSessions()[0]!;
    h2.pay(page.id);
    const paid = await Promise.all([h2.post("/payments/confirm", { checkoutId: page.id }), h2.post("/payments/confirm", { checkoutId: page.id })]);
    assert.ok(paid.some((p) => p.data?.paid), JSON.stringify(paid.map((p) => p.data)));
    const after = await o2.lookup();
    assert.equal(after.status, 409, JSON.stringify(after.data));
    assert.equal(after.data.reason, "redeemed");
    await assert.rejects(checkout(o2.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, date: LATER }), /already been used/);
    assert.equal(h2.openSessions().length, 0, "refused outright, never quietly charged at full price");
    ok("once paid and booked it is spent: the link says so and a second booking is refused");
  }

  {
    const h3 = createWorkerHarness();
    const o = await offered(h3);
    const spare = new URL(/https:\/\/\S+/.exec((await o.send()).data.message)![0]).searchParams.get("returnOffer")!;
    const race = await Promise.allSettled([
      checkout(o.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, time: "10:00" }),
      checkout(spare, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, time: "15:00" }),
      checkout(o.token, { from: BHD, to: HOME, airport: "BHD", fromAirport: true, time: "20:00" }),
    ]);
    assert.ok(h3.openSessions().length <= 1, `at most one payable page, got ${h3.openSessions().length}`);
    assert.ok(race.length === 3);
    ok("opening both links in several tabs at once never leaves two discounted pages payable");
  }

  {
    const h4 = createWorkerHarness();
    const o = await offered(h4);
    await assert.rejects(checkout(o.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, returnJourney: true }), /for one journey/);
    ok("never stacks with the standard outbound + return discount");
    await assert.rejects(checkout("f".repeat(64), { from: HOME, to: BFS, airport: "BFS", fromAirport: false }), /invalid or no longer available/);
    await assert.rejects(checkout(o.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false }, undefined, { promoCode: "SAVE10" }));
    assert.equal(h4.sessions.size, 0);
    ok("a made-up link is refused, and so is a checkout that adds a promo code");
    await assert.rejects(checkout(o.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false }, undefined, { acceptedFinalAmountGbp: 1 }));
    assert.equal(h4.sessions.size, 0);
    ok("an altered price from the browser never opens a payment page");
    h4.changes.setDown(true);
    await assert.rejects(checkout(o.token, { from: HOME, to: BFS, airport: "BFS", fromAirport: false }));
    assert.equal(h4.sessions.size, 0);
    ok("if single use can't be guaranteed, nothing is charged");
    h4.changes.setDown(false);

    // Expired: 12 months and a day after it was issued.
    const realNow = Date.now;
    const RealDate = Date;
    const later = realNow() + 366 * 86_400_000;
    globalThis.Date = class extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [later]) as [number]));
      }
      static now() {
        return later;
      }
    } as DateConstructor;
    try {
      const gone = await o.lookup();
      assert.equal(gone.data.reason, "expired", JSON.stringify(gone.data));
    } finally {
      globalThis.Date = RealDate;
    }
    ok("after 12 months the link explains that it has expired");
  }

  {
    const plain = createWorkerHarness();
    await checkout(undefined, { from: HOME, to: BFS, airport: "BFS", fromAirport: false, returnJourney: true });
    assert.equal(plain.openSessions().length, 1);
    ok("booking outbound and return together without an offer is unchanged");
  }
  log(`\nAll ${passed} loyalty offer checks passed.`);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
