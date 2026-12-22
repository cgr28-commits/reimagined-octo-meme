/**
 * The owner's 20% deposit switch and everything that depends on it (owner brief, 22 Dec 2026). Off: new online
 * bookings pay in full. Bookings already made on a deposit keep their terms, balance and refunds. On again: back.
 * The real Worker with fictional customers and mocked Stripe/Resend/maps. No network.
 *
 * Run: npx tsx scripts/check-deposit-switch.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { createWorkerHarness, ORIGIN, OWNER_KEY } from "./lib/worker-harness";
import { outstandingBalanceGbp, settleLowerFare } from "../shared/deposit-card-balance";
import { paymentOptionsAssistantNote } from "../shared/deposit-cash";
import { resolveExpressDropOff } from "../shared/express-drop-off";
import { defaultMeetGreetFees, quoteAirportAccessCharges } from "../shared/meet-greet";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { WHATSAPP_KNOWLEDGE } from "../shared/whatsapp-knowledge";
import { createPaymentCheckout } from "../src/lib/create-payment";
import { FAQS } from "../src/lib/data";
import { calculateServerQuote } from "../src/lib/quick-quote-api";
import { fetchPublicBookingNotice } from "../src/lib/short-notice-api";
import { TERMS_SECTIONS } from "../src/lib/terms";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { confirmPaid } from "../workers/addresses/src/booking-reservations-wiring";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { processBookingRefundOrCancel } from "../workers/addresses/src/refund-handlers";
import { saveTrackingJob } from "../workers/addresses/src/tracking-store";

const log = console.log;
console.log = () => undefined;
let passed = 0;
const ok = (name: string) => {
  passed++;
  log(`OK  ${name}`);
};

const DAY = standardFareTestDate(45); // far enough ahead for a deposit
const LATER = standardFareTestDate(49);
const BFS = "Belfast International Airport (BFS), Airport Road, Crumlin BT29 4AB";
type Harness = ReturnType<typeof createWorkerHarness>;
const HOME = fictionalCustomer(1).address;
const TRIP = { from: HOME, to: BFS, airport: "BFS" as const, fromAirport: false };
const DEPOSIT = { paymentMethod: "DEPOSIT_CARD_BALANCE", cardBalanceAgreementAccepted: true };
const CASH = { paymentMethod: "DEPOSIT_CASH", cashAgreementAccepted: true };

const setDeposit = async (h: Harness, enabled: boolean) => {
  const r = await h.post("/owner/booking-settings", { action: "set-card-balance-deposit", cardBalanceDeposit: { enabled } }, { owner: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.settings.cardBalanceDeposit.enabled, enabled);
};
const pounds = (pence: number) => Math.round(pence) / 100;
const lastPage = (h: Harness) => h.openSessions().at(-1)!;
/** Pays the newest page and returns the booking it made. */
async function payAndRead(h: Harness): Promise<PaidBookingRecord> {
  const page = lastPage(h);
  h.pay(page.id);
  const r = await h.post("/payments/confirm", { checkoutId: page.id });
  assert.ok(r.data?.paid, JSON.stringify(r.data));
  return (await getPaidBookingRecord(h.kv, r.data.paymentReference))!;
}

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

/** An existing deposit booking: £100 fare, £20 paid by card, £80 still to come (by card, or cash to the driver). */
async function depositBooking(h: Harness, kind: "card" | "cash", fare = 100) {
  const c = fictionalCustomer(2);
  const record = {
    paymentReference: c.paymentReference, customerReference: c.bookingReference, checkoutId: "cs_live_deposit",
    transactionId: "pi_TESTdeposit", amount: fare, totalFare: fare, currency: "GBP", amountPaidLabel: "£20.00", originalAmount: 20, onlineAmountPaid: 20,
    cashBalanceDue: kind === "cash" ? fare - 20 : 0,
    ...(kind === "cash"
      ? { paymentMethod: "DEPOSIT_CASH" }
      : { paymentMethod: "DEPOSIT_CARD_BALANCE", cardBalance: { status: "scheduled", depositPercentUsed: 20, balanceAtBookingGbp: fare - 20 } }),
    customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile, tripLabel: "Airport drop-off", pickupLabel: c.address, dropoffLabel: BFS,
    returnJourney: false, tripDate: DAY, tripTime: "12:00", passengers: 2, suitcases: 2, calendarEventIds: [], status: "confirmed",
    operationalStatus: "confirmed", paymentStatus: "paid", isAirportTrip: true, isFromAirport: false, airportCode: "BFS", vehicle: SALOON_VEHICLE,
    routeDurationMinutes: 30, createdAt: new Date().toISOString(),
  } as unknown as PaidBookingRecord;
  await savePaidBookingRecord(h.kv, record);
  await confirmPaid(h.env as never, { booking: record as never, checkoutReference: "CK-DEP", paymentReference: c.paymentReference }, () => undefined);
  const key = { paymentReference: c.bookingReference, customerEmail: c.email };
  const read = async () => (await getPaidBookingRecord(h.kv, c.paymentReference))!;
  const card = async () => (await h.get("/owner/change-requests", { owner: true })).data.requests.find((r: { paymentReference: string }) => r.paymentReference === c.paymentReference);
  return {
    c, key, read, card,
    ask: () => h.post("/paid-bookings/change-request", { ...key, changes: { tripTime: "15:00" } }),
    decide: async (action: "approve" | "propose", amount: number, extra: Record<string, unknown> = {}) => {
      const r = await card();
      return h.post(`/owner/change-requests/${action}`, { id: r.id, version: r.version, seenFare: null, fare: { mode: "custom", amount }, ...extra }, { owner: true });
    },
    seen: async () => (await h.post("/paid-bookings/amend-lookup", key)).data.booking.changeRequest,
  };
}

async function main() {
  // ── The switch, for new bookings ─────────────────────────────────────────────────────────────────
  {
    const h = createWorkerHarness();
    assert.equal((await fetchPublicBookingNotice()).cardBalanceDepositEnabled, true, "on unless switched off, as today");
    await checkout(undefined, TRIP, undefined, DEPOSIT);
    const first = await payAndRead(h);
    assert.equal(first.paymentMethod, "DEPOSIT_CARD_BALANCE");
    assert.equal(outstandingBalanceGbp(first), Math.round((first.amount - first.onlineAmountPaid!) * 100) / 100);
    assert.ok(first.onlineAmountPaid! > 0 && outstandingBalanceGbp(first) > first.onlineAmountPaid!);
    ok("switch on: a new booking can still be made with the 20% deposit");
    const before = JSON.stringify(first);

    // A customer has the deposit payment page open when the owner switches deposits off.
    await checkout(undefined, { ...TRIP, time: "18:00" }, fictionalCustomer(3), DEPOSIT);
    const half = lastPage(h);
    assert.equal((await h.post("/owner/booking-settings", { action: "set-card-balance-deposit", cardBalanceDeposit: { enabled: false } })).status, 401);
    await setDeposit(h, false);
    assert.equal((await fetchPublicBookingNotice()).cardBalanceDepositEnabled, false, "the website is told at once");
    assert.equal(JSON.stringify(await getPaidBookingRecord(h.kv, first.paymentReference)), before);
    ok("switching off changes nothing on a deposit booking already made, and only the owner can do it");

    const pages = h.sessions.size;
    await assert.rejects(checkout(undefined, { ...TRIP, date: LATER }, fictionalCustomer(4), DEPOSIT), (e: Error & { code?: string }) => e.code === "card_balance_unavailable" && /pay in full/.test(e.message));
    assert.equal(h.sessions.size, pages, "no payment page is opened");
    ok("switch off: a deposit asked for from an old page is refused by the server, with nothing charged");

    h.pay(half.id);
    const honoured = await h.post("/payments/confirm", { checkoutId: half.id });
    assert.ok(honoured.data.paid);
    assert.equal((await getPaidBookingRecord(h.kv, honoured.data.paymentReference))!.paymentMethod, "DEPOSIT_CARD_BALANCE");
    ok("a deposit page opened before the switch is honoured on the terms that customer was shown");

    await checkout(undefined, { ...TRIP, date: LATER }, fictionalCustomer(4));
    const page = pounds(lastPage(h).amount_total);
    const full = await payAndRead(h);
    assert.notEqual(full.paymentMethod, "DEPOSIT_CARD_BALANCE");
    assert.equal(page, full.amount, "the whole fare is charged");
    assert.equal(outstandingBalanceGbp(full), 0);
    ok("switch off: new bookings pay the full fare and owe nothing");

    // Deposit + Cash is its own switch, off by default.
    await checkout(undefined, { ...TRIP, date: LATER, time: "18:00" }, fictionalCustomer(5), CASH);
    assert.equal(pounds(lastPage(h).amount_total), page, "Deposit + Cash asked for while off: full fare");
    ok("Deposit + Cash follows its own switch, so with both off every new booking is paid in full");

    await setDeposit(h, true);
    assert.equal((await fetchPublicBookingNotice()).cardBalanceDepositEnabled, true);
    const h2 = createWorkerHarness();
    await setDeposit(h2, false);
    await setDeposit(h2, true);
    await checkout(undefined, TRIP, undefined, DEPOSIT);
    assert.ok(pounds(lastPage(h2).amount_total) < page / 2);
    ok("switched back on: deposits return for new bookings");
  }

  // ── Loyalty discount, whichever way the switch is set ────────────────────────────────────────────
  for (const enabled of [false, true]) {
    const plain = createWorkerHarness();
    await checkout(undefined, TRIP, fictionalCustomer(3));
    const normal = pounds(lastPage(plain).amount_total);
    const h = createWorkerHarness();
    await setDeposit(h, enabled);
    const o = await offered(h);
    if (!enabled) {
      await assert.rejects(checkout(o.token, TRIP, undefined, DEPOSIT), (e: Error & { code?: string }) => e.code === "card_balance_unavailable");
      assert.equal((await o.lookup()).status, 200, "a refused deposit doesn't use the offer up");
    }
    await checkout(o.token, TRIP, undefined, enabled ? DEPOSIT : {});
    const booked = await payAndRead(h);
    const saving = 1 - booked.amount / normal;
    assert.ok(saving > 0.03 && saving < 0.07, `about 5%: ${booked.amount} of ${normal}`);
    assert.equal(outstandingBalanceGbp(booked) > 0, enabled);
    assert.equal((await o.lookup()).data.reason, "redeemed");
    ok(enabled ? "loyalty 5% with deposits on: discounted fare, then the deposit, used once" : "loyalty 5% with deposits off: discounted fare paid in full, used once; a refused deposit doesn't spend it");
  }

  // ── Changing an existing deposit booking after the switch is off ─────────────────────────────────
  for (const kind of ["card", "cash"] as const) {
    const h = createWorkerHarness();
    await setDeposit(h, false);
    const b = await depositBooking(h, kind);
    await b.ask();
    assert.equal(outstandingBalanceGbp(await b.read()), 80);
    assert.equal((await b.read()).tripTime, "12:00", "asking changes nothing");
    const dearer = await b.decide("approve", 115);
    assert.equal(dearer.data.request.status, "awaiting_payment", JSON.stringify(dearer.data));
    assert.equal((await b.read()).tripTime, "12:00", "approved but unpaid: still unchanged");
    await h.post("/paid-bookings/change-request/pay", { ...b.key, id: dearer.data.request.id });
    const page = lastPage(h);
    assert.equal(pounds(page.amount_total), 15, "only the extra, not the balance");
    h.pay(page.id);
    await h.post("/payments/confirm", { checkoutId: page.id });
    await h.post("/payments/confirm", { checkoutId: page.id });
    const after = await b.read();
    assert.deepEqual([after.tripTime, after.amount, after.totalFare, outstandingBalanceGbp(after)], ["15:00", 115, 115, 80]);
    ok(`${kind} balance, dearer change: owner approves, extra £15 paid first, then finalised; the £80 balance is untouched`);

    const h2 = createWorkerHarness();
    await setDeposit(h2, false);
    const c = await depositBooking(h2, kind);
    await c.ask();
    const refused = await c.decide("approve", 90);
    assert.equal(refused.data.code, "refund_not_authorised", "a lower fare always needs the owner's tick");
    assert.match(refused.data.error, /lower balance/);
    const done = await c.decide("approve", 90, { authoriseRefund: true });
    assert.equal(done.data.request.status, "finalised", JSON.stringify(done.data));
    const r = await c.read();
    assert.deepEqual([r.amount, r.totalFare, outstandingBalanceGbp(r), r.refundDueAmount ?? 0], [90, 90, 70, 0]);
    const seen = await c.seen();
    assert.deepEqual([seen.offer.refundLabel, seen.offer.balanceReductionLabel], [null, "£10.00"]);
    const mail = h2.emailsTo(c.c.email).at(-1)!.text;
    assert.match(mail, /remaining balance has gone down by £10\.00/);
    assert.doesNotMatch(mail, /Refund due/);
    assert.ok(!h2.stripeCalls.some((x) => /refund/.test(x)));
    ok(`${kind} balance, cheaper change: £10 comes off the balance (£80 to £70); no refund is promised or sent`);

    // Cheaper than what they have paid: only then is money due back, and only recorded for the owner to send.
    const h3 = createWorkerHarness();
    const d = await depositBooking(h3, kind);
    await d.ask();
    const alt = await d.decide("propose", 15, { authoriseRefund: true, changes: { tripTime: "16:00" } });
    assert.equal(alt.data.request.status, "alternative_proposed", JSON.stringify(alt.data));
    assert.match(h3.emailsTo(d.c.email).at(-1)!.text, /balance would go down by £80\.00\. We would refund £5\.00\./);
    await h3.post("/paid-bookings/change-request/respond", { ...d.key, id: alt.data.request.id, version: alt.data.request.version, accept: true });
    const low = await d.read();
    assert.deepEqual([low.amount, outstandingBalanceGbp(low), low.refundDueAmount], [15, 0, 5]);
    assert.ok(!h3.stripeCalls.some((x) => /refund/.test(x)));
    ok(`${kind} balance, fare below the deposit: balance cleared, £5 recorded as due, never sent automatically`);
  }
  {
    const paid = { paymentMethod: "DEPOSIT_CARD_BALANCE", amount: 100, originalAmount: 20, cardBalance: { status: "paid" as const } };
    assert.deepEqual(settleLowerFare(paid, 100, 90), { refund: 10, balanceReduction: 0 });
    assert.deepEqual(settleLowerFare({ paymentMethod: "DEPOSIT_CASH", cashBalanceDue: 80, cashCollected: true }, 100, 90), { refund: 10, balanceReduction: 0 });
    assert.deepEqual(settleLowerFare({ paymentMethod: "FULL_ONLINE", amount: 100 }, 100, 90), { refund: 10, balanceReduction: 0 });
    ok("once the balance is paid, and on bookings paid in full, a lower fare is refunded as before");
  }

  // ── Cancelling an existing deposit booking with deposits off ─────────────────────────────────────
  {
    const h = createWorkerHarness();
    await setDeposit(h, false);
    const b = await depositBooking(h, "card");
    const { cancellationStatus } = await import("../shared/cancellation-deadline");
    const r = await b.read();
    const pickup = new Date(`${DAY}T12:00:00Z`).getTime(); // winter or summer: an hour either way doesn't matter below
    assert.equal(cancellationStatus(r, new Date(pickup - 26 * 3_600_000)), "refundable");
    assert.equal(cancellationStatus(r, new Date(pickup - 22 * 3_600_000)), "non_refundable");
    // The harness has no refund call, so this one answers it and records the exact amount asked for.
    const refunds: number[] = [];
    const harnessFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://api.stripe.com/v1/refunds" && init?.method === "POST") {
        const amount = Number(new URLSearchParams(String(init.body)).get("amount"));
        refunds.push(amount);
        return Response.json({ id: "re_TESTdeposit", object: "refund", status: "succeeded", amount, currency: "gbp", payment_intent: "pi_TESTdeposit" });
      }
      if (url.startsWith("https://api.stripe.com/v1/payment_intents/pi_TESTdeposit")) {
        return Response.json({ id: "pi_TESTdeposit", status: "succeeded", amount: 2000, amount_received: 2000, currency: "gbp", latest_charge: { id: "ch_TESTdeposit", amount: 2000, amount_captured: 2000, amount_refunded: refunds.reduce((a, b) => a + b, 0) } });
      }
      return harnessFetch(input, init);
    }) as typeof fetch;
    const done = await processBookingRefundOrCancel({ ...h.env, SUMUP_API_KEY: "sk_live_mock" } as never, { paymentReference: b.c.paymentReference, cancelBooking: true, refundFullRemaining: true, confirmOwnerKey: OWNER_KEY, idempotencyKey: "deposit-cancel", actionKind: "cancel_full_refund", reasonCategory: "customer_cancelled_over_24h", ownerNotes: "Customer cancelled in time" } as never) as { ok?: boolean; error?: string; amountRefunded?: number };
    assert.ok(done.ok, JSON.stringify(done));
    globalThis.fetch = harnessFetch;
    assert.deepEqual(refunds, [2000]);
    const after = await b.read();
    assert.equal(after.operationalStatus, "cancelled");
    assert.equal(after.amountRefunded, 20, "everything paid, the whole deposit, comes back");
    ok("cancelled more than 24 hours before: the full deposit is refunded even with deposits off; inside 24 hours it is not");
  }

  // ── What customers are told ──────────────────────────────────────────────────────────────────────
  {
    const off = paymentOptionsAssistantNote({ depositCash: { enabled: false }, cardBalanceDeposit: { enabled: false } });
    assert.match(off, /paid in full when booking\. NO deposit option/);
    assert.match(off, /already booked with a deposit keep/);
    assert.match(paymentOptionsAssistantNote({ depositCash: { enabled: false }, cardBalanceDeposit: { enabled: true } }), /20% card deposit/);
    assert.doesNotMatch(paymentOptionsAssistantNote({ depositCash: { enabled: true }, cardBalanceDeposit: { enabled: false } }), /20% card deposit/);
    assert.match(paymentOptionsAssistantNote(null), /Do not promise/);
    const handlers = readFileSync("workers/addresses/src/whatsapp-handlers.ts", "utf8");
    assert.equal(handlers.match(/paymentOptionsNote: await whatsAppPaymentOptionsNote\(store\)/g)?.length, 2, "both ways of answering are told today's setting");
    ok("the WhatsApp assistant is told today's setting on every reply");

    const pay = FAQS.find((f) => f.question === "How do I pay?")!.answer;
    assert.match(pay, /pay in full when you book, unless a deposit option is shown at checkout/);
    const terms = JSON.stringify(TERMS_SECTIONS.find((s) => s.title === "Booking & Payment"));
    for (const text of [pay, WHATSAPP_KNOWLEDGE]) assert.doesNotMatch(text, /you can instead pay a 20% card deposit/);
    assert.match(terms, /paid in full when you book, unless a deposit option is shown/);
    assert.match(terms, /continue to apply to those bookings if we later stop offering deposits/);
    assert.match(terms, /Card deposit \(where shown at checkout/, "existing deposit customers can still read their terms");
    ok("FAQ and Terms are true whether deposits are on or off, and still cover existing deposit bookings");

    const hook = readFileSync("src/lib/use-card-balance-deposit-enabled.ts", "utf8");
    assert.match(hook, /let enabled = false;/);
    for (const f of ["src/components/QuoteCard.tsx", "src/app/book-quote/BookQuoteCustomerClient.tsx", "src/components/EventDemandNotice.tsx"]) {
      assert.match(readFileSync(f, "utf8"), /cardBalanceDepositEnabled &&/, f);
    }
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
    assert.equal((await fetchPublicBookingNotice()).cardBalanceDepositEnabled, false);
    globalThis.fetch = realFetch;
    ok("no page offers a deposit until the server confirms it is on; if it can't be read, customers pay in full");
  }
  log(`check-deposit-switch: OK (${passed} scenarios)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
