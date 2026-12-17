/**
 * Phase 0 safety fix: an Empty Run special price is charged only while the empty journey
 * behind it still exists, and nobody is ever charged more than the amount they agreed to.
 *
 * Runs the real quote, payment, quote-link and finalize handlers against isolated in-memory
 * storage with mocked route, payment and email providers. No live system is contacted.
 *
 * Covered:
 *  - the signed quote receipt records what a special price rests on, and only then;
 *  - website payment (signed receipt, production-style settings): valid, cancelled source
 *    booking, discount switched off, storage failure, receipts issued before the fix;
 *  - website payment without a receipt: the discount is re-evaluated at payment;
 *  - quote links (WhatsApp, phone, follow-up emails): valid, ended at lookup, ended at
 *    payment, a page still showing the old price, quotes created before the fix;
 *  - saved quotes never hold a special price;
 *  - a booking paid at a special price is recorded, and nothing else is;
 *  - the existing 25% discount and £185 floor are unchanged.
 *
 * Run: npx tsx scripts/check-phase0-special-price-safety.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import reviewed from "./fixtures/reviewed-airport-routes.json";
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { approvedProductionProfitabilitySettings } from "../src/lib/owner-profitability-settings";
import {
  emptyRunBookingIndexKey,
  emptyRunCheckoutIndexKey,
  onEmptyRunSourceCancelled,
} from "../workers/addresses/src/empty-run-dependents";
import { DEFAULT_EMPTY_RUN_SETTINGS, EMPTY_RUN_CONFIG_KEY, discountEmptyRunFare } from "../shared/empty-run-pricing";
import {
  buildEmptyRunBookingFields,
  emptyRunPriceEndedMessage,
  normalizeEmptyRunPriceSnapshot,
  readEmptyRunBookingFields,
  type EmptyRunPriceSnapshot,
} from "../shared/empty-run-record";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import type { SumUpCheckoutDetails } from "../shared/sumup-checkout";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { handleOwnerEmptyRun } from "../workers/addresses/src/empty-run-handlers";
import { signQuoteReceipt, verifyQuoteReceipt, QUOTE_RECEIPT_FORMAT } from "../workers/addresses/src/quote-receipt";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import {
  createPricedQuickQuote,
  handlePublicQuickQuoteLookup,
  rescheduleQuickQuote,
} from "../workers/addresses/src/quick-quote-handlers";
import { getQuickQuote, saveQuickQuote } from "../workers/addresses/src/quick-quote-store";
import { createSavedQuoteHeldPrice } from "../workers/addresses/src/saved-quote-handlers";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const SECRET = "isolated-receipt-secret";
// A Wednesday far enough ahead that no notice rule or weekend rate applies, whatever today is.
const DAY = "2031-03-12";
const SALOON = "Standard Saloon (1–4 passengers)";
const DUB = SERVED_AIRPORTS.find((airport) => airport.code === "DUB")!;
const PARENT_REF = "PARENT-DUB-1730";

type Json = Record<string, unknown>;

async function main() {
  const originalFetch = globalThis.fetch;
  // The Worker remembers pricing and discount settings for a few seconds. Each scenario moves
  // the clock on a minute so it always reads the settings it was given.
  const realNow = Date.now.bind(Date);
  let clockOffsetMs = 0;
  Date.now = () => realNow() + clockOffsetMs;
  const store = new Map<string, string>();
  /** Keys whose reads fail, to prove the special-price check never fails open. */
  let failReadsOf: ((key: string) => boolean) | null = null;
  // The handlers log every quote and every injected failure; keep this script's output readable.
  const realLog = console.log;
  const realWarn = console.warn;
  console.log = (...args: unknown[]) => {
    const first = String(args[0] ?? "");
    if (first.startsWith('{"event"') || first.startsWith("[empty-run]")) return;
    realLog(...args);
  };
  console.warn = (...args: unknown[]) => {
    const first = String(args[0] ?? "");
    if (first.startsWith("[empty-run]") || first.startsWith("[quote-receipt]") || first.startsWith("[quick-quote]")) return;
    realWarn(...args);
  };
  const kv = {
    async get(key: string, type?: string) {
      if (failReadsOf?.(key)) throw new Error("isolated storage read failure");
      const value = store.get(key);
      return value == null ? null : type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { keys: [], list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = {
    QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(),
    TRACKING_STORE: kv,
    GOOGLE_PLACES_API_KEY: "mock-google",
    SUMUP_API_KEY: "mock-sumup",
    SUMUP_MERCHANT_CODE: "mock-merchant",
    QUOTE_RECEIPT_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: ORIGIN,
    RESEND_API_KEY: "mock-email",
    BOOKING_TO_EMAIL: "owner@example.invalid",
    BOOKING_FROM_EMAIL: "bookings@example.invalid",
  };

  let checkouts = 0;
  let lastCheckoutAmount = 0;
  const providerCheckouts = new Map<string, SumUpCheckoutDetails>();
  /** Stripe branch (the provider the live site uses): sessions created at the mocked Stripe. */
  let stripeSessions = 0;
  /** Stripe session state as the mock reports it, and the sessions the Worker closed. */
  const stripeSessionState = new Map<string, "open" | "complete" | "expired">();
  const stripeExpired: string[] = [];
  /** Emails the Worker sent through the (mocked) email service. */
  const emailsSent: Array<{ subject: string; to: string }> = [];
  let lastStripeUnitAmountPence = 0;
  /** Sends one customer's payments down the Stripe branch. Isolated test key; Stripe is mocked. */
  const useStripe = (customerEmail: string | null) => {
    const target = env as unknown as { PAYMENT_PROVIDER?: string; STRIPE_SECRET_KEY?: string; STRIPE_TEST_EMAILS?: string };
    if (customerEmail) {
      target.PAYMENT_PROVIDER = "stripe-test";
      target.STRIPE_SECRET_KEY = "sk_test_isolated_fixture_only";
      target.STRIPE_TEST_EMAILS = customerEmail;
    } else {
      delete target.PAYMENT_PROVIDER;
      delete target.STRIPE_SECRET_KEY;
      delete target.STRIPE_TEST_EMAILS;
    }
  };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    // A stored quote link is re-priced from its address text (no place ID is kept on it).
    if (url.hostname === "places.googleapis.com" && request.method === "POST" && url.pathname === "/v1/places:searchText") {
      return Response.json({
        places: [
          {
            id: reviewed.placeId,
            formattedAddress: reviewed.address,
            location: { latitude: reviewed.lat, longitude: reviewed.lng },
            addressComponents: [
              { longText: "152-154", types: ["street_number"] },
              { longText: "Holywood Road", types: ["route"] },
              { longText: "BT4 1NY", types: ["postal_code"] },
              { longText: "United Kingdom", shortText: "GB", types: ["country"] },
            ],
          },
        ],
      });
    }
    if (url.hostname === "places.googleapis.com") {
      return Response.json({
        id: reviewed.placeId,
        formattedAddress: reviewed.address,
        displayName: { text: "152-154 Holywood Road" },
        types: ["street_address"],
        location: { latitude: reviewed.lat, longitude: reviewed.lng },
        addressComponents: [
          { longText: "152-154", types: ["street_number"] },
          { longText: "Holywood Road", types: ["route"] },
          { longText: "BT4 1NY", types: ["postal_code"] },
          { longText: "United Kingdom", shortText: "GB", types: ["country"] },
        ],
      });
    }
    if (url.pathname.includes("/route/v1/driving/")) {
      const coords = decodeURIComponent(url.pathname).split("/driving/")[1]!;
      const address = `${reviewed.lng},${reviewed.lat}`;
      const airport = SERVED_AIRPORTS.find((item) => coords.includes(`${item.lng},${item.lat}`));
      assert.ok(airport && coords.includes(address), `Unexpected route request: ${coords}`);
      const direction = coords.startsWith(address) ? "dropoff" : "pickup";
      const route = reviewed.routes.find((item) => item.airport === airport.code && item.direction === direction)!;
      return Response.json({ code: "Ok", routes: [{ distance: route.distanceMetres, duration: route.durationSeconds }] });
    }
    if (url.hostname === "api.sumup.com" && request.method === "POST") {
      const body = (await request.json()) as { amount: number; checkout_reference: string };
      checkouts += 1;
      lastCheckoutAmount = body.amount;
      const id = `isolated-${checkouts}`;
      providerCheckouts.set(id, {
        id,
        checkout_reference: body.checkout_reference,
        status: "PAID",
        amount: body.amount,
        currency: "GBP",
        transactions: [{ id: `transaction-${id}`, transaction_code: `code-${id}`, status: "SUCCESSFUL" }],
      });
      return Response.json(
        { id, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount },
        { status: 201 },
      );
    }
    if (url.hostname === "api.sumup.com" && request.method === "GET" && url.pathname.startsWith("/v0.1/checkouts/")) {
      const checkout = providerCheckouts.get(url.pathname.split("/").at(-1)!);
      assert.ok(checkout, "Confirmation must verify a checkout created by the payment handler");
      return Response.json(checkout);
    }
    if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      stripeSessions += 1;
      lastStripeUnitAmountPence = Number(form.get("line_items[0][price_data][unit_amount]"));
      assert.equal(form.get("line_items[0][price_data][currency]"), "gbp");
      return Response.json({
        id: `cs_test_isolated${stripeSessions}`,
        object: "checkout.session",
        created: Math.floor(Date.now() / 1000),
        status: "open",
        payment_status: "unpaid",
        client_secret: `cs_test_isolated${stripeSessions}_secret_fixture`,
        amount_total: lastStripeUnitAmountPence,
        currency: "gbp",
      });
    }
    const sessionMatch = /^\/v1\/checkout\/sessions\/(cs_test_[A-Za-z0-9_]+)(\/expire)?$/.exec(url.pathname);
    if (url.hostname === "api.stripe.com" && sessionMatch) {
      const id = sessionMatch[1]!;
      if (request.method === "POST" && sessionMatch[2]) {
        stripeExpired.push(id);
        stripeSessionState.set(id, "expired");
      }
      return Response.json({
        id,
        object: "checkout.session",
        created: Math.floor(Date.now() / 1000),
        status: stripeSessionState.get(id) ?? "open",
        payment_status: stripeSessionState.get(id) === "complete" ? "paid" : "unpaid",
        amount_total: lastStripeUnitAmountPence,
        currency: "gbp",
        client_reference_id: null,
      });
    }
    if (url.hostname === "api.resend.com") {
      try {
        const sent = JSON.parse(await request.text()) as { subject?: string; to?: unknown };
        emailsSent.push({ subject: String(sent.subject ?? ""), to: JSON.stringify(sent.to ?? "") });
      } catch {
        // not JSON: ignore
      }
      return Response.json({ id: "mock-email" });
    }
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  };

  /** A confirmed Dublin Airport collection at 17:30: the car drives to Dublin empty beforehand. */
  const parentBooking = (overrides: Partial<PaidBookingRecord> = {}): PaidBookingRecord =>
    ({
      paymentReference: PARENT_REF,
      customerReference: "MAT-9001",
      checkoutId: "parent-checkout",
      amount: 260,
      currency: "GBP",
      amountPaidLabel: "£260.00",
      originalAmount: 260,
      amountRefunded: 0,
      customerName: "Existing Customer",
      customerEmail: "existing@example.invalid",
      mobileNumber: "07700900000",
      tripLabel: "Airport pickup",
      pickupLabel: DUB.formattedAddress,
      dropoffLabel: reviewed.address,
      returnJourney: false,
      tripDate: DAY,
      tripTime: "17:30",
      passengers: 1,
      suitcases: 1,
      vehicle: SALOON,
      journeyDistance: "101 miles",
      journeyDuration: "115 mins",
      isAirportTrip: true,
      airportCode: "DUB",
      isFromAirport: true,
      status: "confirmed",
      operationalStatus: "confirmed",
      paymentStatus: "paid",
      createdAt: new Date().toISOString(),
      pickupLat: DUB.lat,
      pickupLng: DUB.lng,
      dropoffLat: reviewed.lat,
      dropoffLng: reviewed.lng,
      routeDurationMinutes: 115,
      ...overrides,
    }) as unknown as PaidBookingRecord;

  /** The owner's own Empty Run switch in the dashboard (the real endpoint, isolated storage). */
  const OWNER_KEY = "isolated-owner-key";
  async function ownerEmptyRunPanel(change?: { enabled: boolean }) {
    const result = await handleOwnerEmptyRun(
      new Request("https://worker.invalid/owner/smart-ops/empty-run", {
        method: change ? "POST" : "GET",
        headers: { "X-Owner-Key": OWNER_KEY, "Content-Type": "application/json" },
        ...(change ? { body: JSON.stringify(change) } : {}),
      }),
      { OWNER_ACCESS_KEY: OWNER_KEY, TRACKING_STORE: kv } as never,
    );
    assert.ok("ok" in result && result.ok, JSON.stringify(result));
    return result.settings;
  }

  /** Fresh diary. `production` turns on the settings that make the live site sign its quotes. */
  async function reset(options: { production: boolean }) {
    clockOffsetMs += 61_000;
    store.clear();
    failReadsOf = null;
    env.QUOTE_LEAD_COORDINATOR = isolatedPaymentCoordinator();
    const pricing = defaultOwnerPricingSettings();
    pricing.version = 7;
    if (options.production) pricing.profitability = approvedProductionProfitabilitySettings();
    store.set("owner:pricing-settings", JSON.stringify(pricing));
    await savePaidBookingRecord(kv, parentBooking());
    // Opening the panel re-reads the switch, so no earlier scenario's setting is remembered.
    const settings = await ownerEmptyRunPanel();
    assert.equal(settings.enabled, true);
    assert.equal(settings.maxDiscountPercent, 25);
    assert.equal(settings.minFareGbp, 185);
  }
  const cancelParent = () => savePaidBookingRecord(kv, parentBooking({ operationalStatus: "cancelled", status: "cancelled" } as never));
  /**
   * The switch goes off in storage while this Worker still remembers it as on (it remembers
   * the setting for 30 seconds). Payment must read the switch itself, not the remembered value.
   */
  const switchDiscountOff = () => store.set(EMPTY_RUN_CONFIG_KEY, JSON.stringify({ ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: false }));

  const journey = (time: string) => ({
    pickupAddress: reviewed.address,
    dropoffAddress: DUB.formattedAddress,
    pickupPlaceId: reviewed.placeId,
    dropoffPlaceId: DUB.placeId,
    returnJourney: false,
    journeyMode: "one-way",
    outboundDate: DAY,
    outboundTime: time,
    returnDate: "",
    returnTime: "",
    passengers: 1,
    suitcases: 1,
    vehicleType: SALOON,
    quoteProtocol: "optional-terminal-access-v4",
  });
  async function quote(time: string): Promise<Json> {
    const response = await handleQuoteCalculateRequest(
      new Request("https://worker.invalid/quote/calculate", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify(journey(time)),
      }),
      ORIGIN,
      env as never,
    );
    const body = (await response.json()) as Json;
    assert.equal(body.ok, true, JSON.stringify(body));
    return body;
  }
  const receiptClaims = (token: unknown): Json =>
    JSON.parse(Buffer.from(String(token).split(".")[1]!, "base64url").toString("utf8")) as Json;

  let customer = 0;
  const bookingFor = (time: string) => {
    customer += 1;
    return {
      customerName: `Isolated Customer ${customer}`,
      customerEmail: `customer${customer}@example.invalid`,
      mobileNumber: "07700900123",
      pickupLabel: reviewed.address,
      dropoffLabel: DUB.formattedAddress,
      tripLabel: "Airport drop-off",
      tripDate: DAY,
      tripTime: time,
      returnDate: "",
      returnTime: "",
      returnJourney: false,
      passengers: 1,
      suitcases: 1,
      vehicle: SALOON,
      isAirportTrip: true,
      isFromAirport: false,
      airportCode: "DUB",
      flightNumber: "EI123",
      returnFlightNumber: "",
      termsAcceptedAt: new Date().toISOString(),
    };
  };
  async function payWebsite(q: Json, booking: ReturnType<typeof bookingFor>, acceptedFinalAmountGbp: number, receipt = q.quoteReceipt) {
    const response = await worker.fetch(
      new Request("https://worker.invalid/payments", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          booking,
          pickupPlaceId: reviewed.placeId,
          dropoffPlaceId: DUB.placeId,
          ...(receipt ? { quoteReceipt: receipt } : {}),
          quoteProtocol: "optional-terminal-access-v4",
          amount: q.amount,
          acceptedFinalAmountGbp,
          journeyFareGbp: q.journeyFareGbp,
          airportFixedCostsGbp: q.airportFixedCostsGbp,
          description: "Isolated Phase 0 test",
          redirectUrl: `${ORIGIN}/booking-confirmed/`,
        }),
      }),
      env as never,
    );
    return { status: response.status, body: (await response.json()) as Json };
  }
  /** The final amount the server would charge now, read from its own "price changed" reply. */
  async function serverFinal(q: Json, time: string, receipt = q.quoteReceipt): Promise<number> {
    const before = checkouts;
    const probe = await payWebsite(q, bookingFor(time), 1, receipt);
    assert.equal(probe.status, 409, JSON.stringify(probe.body));
    assert.equal(probe.body.code, "fare_mismatch");
    assert.equal(checkouts, before, "an amount the customer did not see never creates a payment");
    return Number(probe.body.serverAmountGbp);
  }
  async function finalize(checkoutId: string): Promise<PaidBookingRecord> {
    const pending = await getPendingCheckout(kv, checkoutId);
    assert.ok(pending, "the payment handler stored the checkout");
    const confirmed = await finalizePaidCheckout({
      env: env as never,
      checkoutId,
      booking: pending.booking,
      logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }),
    });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const paid = await getPaidBookingRecord(kv, confirmed.paymentReference);
    assert.ok(paid, "the paid booking was stored");
    return paid;
  }

  try {
    console.log("=== 1. Record helpers ===");
    {
      const good = {
        normalAmountGbp: 219,
        normalJourneyFareGbp: 215,
        normalSurchargeGbp: 0,
        airportFixedCostsGbp: 4,
        discountedAmountGbp: 185,
        pickupLabel: "A",
        dropoffLabel: "B",
        pickup: null,
        dropoff: null,
        airportCode: "DUB",
        fromAirport: false,
        durationMinutes: 115.76,
        vehicle: SALOON,
      };
      assert.deepEqual(normalizeEmptyRunPriceSnapshot(good), good, "a snapshot is kept exactly as stored");
      assert.equal(normalizeEmptyRunPriceSnapshot({ ...good, discountedAmountGbp: 219 }), null, "a special price is below the standard price");
      assert.equal(normalizeEmptyRunPriceSnapshot({ ...good, normalJourneyFareGbp: "215" }), null, "numbers only");
      assert.equal(normalizeEmptyRunPriceSnapshot({ ...good, pickupLabel: "" }), null);
      assert.equal(normalizeEmptyRunPriceSnapshot(null), null);
      const fields = buildEmptyRunBookingFields({ normalAmountGbp: 219, discountedAmountGbp: 185, sourceBookingId: PARENT_REF, direction: "to_parent", channel: "website" });
      assert.equal(fields.emptyRunSavingGbp, 34);
      assert.equal(fields.emptyRunNormalAmountGbp, 219);
      assert.equal(fields.emptyRunSourceBookingId, PARENT_REF);
      assert.deepEqual(buildEmptyRunBookingFields({ normalAmountGbp: 219, discountedAmountGbp: 219, channel: "website" }), {}, "no saving, nothing recorded");
      assert.deepEqual(readEmptyRunBookingFields({ amount: 219 }), {}, "an ordinary booking has no Empty Run record");
      assert.equal(readEmptyRunBookingFields({ ...fields, somethingElse: 1 }).emptyRunSavingGbp, 34);
      assert.equal(
        emptyRunPriceEndedMessage(185, 219),
        "The special price for this time is no longer available. Your fare has changed from £185 to £219. Please review the updated price before continuing to payment.",
      );
      console.log("OK  snapshot, booking record and customer message helpers");
    }

    console.log("\n=== 2. The signed receipt carries the special-price record only for a special price ===");
    {
      const standardClaims = {
        pricingVersion: 7,
        pickupPlaceId: "p",
        dropoffPlaceId: "d",
        pickupAddress: "A",
        dropoffAddress: "B",
        vehicleType: SALOON,
        passengers: 1,
        suitcases: 1,
        outboundDate: DAY,
        outboundTime: "14:00",
        returnJourney: false,
        returnDate: "",
        returnTime: "",
        journeyFareGbp: 215,
        airportFixedCostsGbp: 4,
        nightWeekendSurchargeGbp: 0,
        transferAmountGbp: 219,
        distanceKm: 163,
        durationMinutes: 115.76,
      };
      const standard = await signQuoteReceipt(standardClaims, SECRET, Date.now());
      assert.equal("emptyRun" in receiptClaims(standard), false, "a standard price has no special-price claim");
      const snapshot = normalizeEmptyRunPriceSnapshot({
        normalAmountGbp: 219, normalJourneyFareGbp: 215, normalSurchargeGbp: 0, airportFixedCostsGbp: 4, discountedAmountGbp: 185,
        pickupLabel: "A", dropoffLabel: "B", pickup: { lat: 54.6, lng: -5.9 }, dropoff: null, airportCode: "DUB", fromAirport: false,
        durationMinutes: 115.76, vehicle: SALOON,
      }) as EmptyRunPriceSnapshot;
      const special = await signQuoteReceipt({ ...standardClaims, journeyFareGbp: 181, transferAmountGbp: 185, emptyRun: snapshot }, SECRET, Date.now());
      const verified = await verifyQuoteReceipt(special, SECRET, Date.now());
      assert.ok(verified.ok);
      if (verified.ok) assert.deepEqual(verified.claims.emptyRun, snapshot);
      // The claim is covered by the signature: it cannot be removed or altered by the browser.
      const [format, body, signature] = special.split(".");
      const stripped = { ...receiptClaims(special) };
      delete stripped.emptyRun;
      const strippedBody = Buffer.from(JSON.stringify(stripped)).toString("base64url");
      assert.equal((await verifyQuoteReceipt(`${format}.${strippedBody}.${signature}`, SECRET, Date.now())).ok, false, "removing the claim breaks the signature");
      // A claim that is signed but unreadable makes the receipt unusable, never honoured unchecked.
      const broken = JSON.stringify({ ...receiptClaims(special), emptyRun: { normalAmountGbp: 219 } });
      const brokenSignature = createHmac("sha256", SECRET).update(`${QUOTE_RECEIPT_FORMAT}.${broken}`).digest("base64url");
      const brokenToken = `${QUOTE_RECEIPT_FORMAT}.${Buffer.from(broken).toString("base64url")}.${brokenSignature}`;
      assert.equal((await verifyQuoteReceipt(brokenToken, SECRET, Date.now())).ok, false, "an unreadable special-price claim is refused");
      void body;
      // Nothing about the operating base or another customer's booking is in the claim.
      const text = JSON.stringify(receiptClaims(special)).toLowerCase();
      for (const banned of ["glen manor", "bt36", "parent", "54.66598", "-5.97026"]) assert.equal(text.includes(banned), false, banned);
      console.log("OK  optional claim, signed, strict, and free of base or other-booking details");
    }

    console.log("\n=== 3. Website, signed quote (production-style settings) ===");
    {
      await reset({ production: true });
      const standard = await quote("09:00");
      assert.ok(standard.quoteReceipt, "production-style settings sign the quote");
      assert.equal(standard.emptyRunSavingGbp, undefined);
      assert.equal("emptyRun" in receiptClaims(standard.quoteReceipt), false);

      const special = await quote("14:00");
      const saving = Number(special.emptyRunSavingGbp);
      const normal = Number(special.emptyRunNormalAmountGbp);
      assert.ok(saving > 0 && normal > Number(special.amount), JSON.stringify(special));
      assert.equal(Number(special.amount), normal - saving);
      // The existing rule is unchanged: 25% off the journey fare, total never below £185.
      const fixed = Number(special.airportFixedCostsGbp);
      assert.equal(Number(special.amount), Math.max(185, Math.round((normal - fixed) * 0.75) + fixed), "25% / £185 rule unchanged");
      const claim = receiptClaims(special.quoteReceipt).emptyRun as Json;
      assert.ok(claim, "a special price is signed together with what it rests on");
      assert.equal(claim.normalAmountGbp, normal);
      assert.equal(claim.discountedAmountGbp, special.amount);
      assert.equal(JSON.stringify(claim).includes(PARENT_REF), false, "the other customer's booking is never sent to the browser");
      assert.deepEqual(special.emptyRunSnapshot, claim);

      // 3a. Still valid: the customer pays exactly the special price they agreed, and it is recorded.
      const specialFinal = await serverFinal(special, "14:00");
      assert.equal(specialFinal, Number(special.amount), "Dublin drop-off: the final amount is the special transfer fare");
      const before = checkouts;
      const paid = await payWebsite(special, bookingFor("14:00"), specialFinal);
      assert.equal(paid.status, 200, JSON.stringify(paid.body));
      assert.equal(checkouts, before + 1);
      assert.equal(lastCheckoutAmount, specialFinal, "the card is charged the agreed amount");
      const record = await finalize(String(paid.body.checkoutId));
      assert.equal(record.amount, specialFinal);
      assert.equal(record.emptyRunSavingGbp, saving, "the saving is recorded on the booking");
      assert.equal(record.emptyRunNormalAmountGbp, normal);
      assert.equal(record.emptyRunSourceBookingId, PARENT_REF, "with the booking that created the empty journey");
      assert.equal(record.emptyRunDirection, "to_parent");
      assert.equal(record.emptyRunChannel, "website");
      assert.ok(record.emptyRunRecordedAt);

      // 3b. A standard-price booking is not marked.
      await reset({ production: true });
      const plain = await quote("09:00");
      const plainFinal = await serverFinal(plain, "09:00");
      const plainPaid = await payWebsite(plain, bookingFor("09:00"), plainFinal);
      assert.equal(plainPaid.status, 200, JSON.stringify(plainPaid.body));
      const plainRecord = await finalize(String(plainPaid.body.checkoutId));
      assert.equal(plainRecord.emptyRunSavingGbp, undefined, "ordinary bookings carry no Empty Run record");

      // 3c. The booking that created the empty journey is cancelled after the quote.
      await reset({ production: true });
      const quoted = await quote("14:00");
      const quotedFinal = Number(quoted.amount);
      await cancelParent();
      const blockedAt = checkouts;
      const refused = await payWebsite(quoted, bookingFor("14:00"), quotedFinal);
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.code, "fare_mismatch", "same response as any price change: the page re-quotes and asks again");
      assert.equal(refused.body.displayedAmountGbp, quotedFinal);
      assert.equal(refused.body.serverAmountGbp, Number(quoted.emptyRunNormalAmountGbp), "today's price is the standard fare");
      assert.equal(
        refused.body.error,
        emptyRunPriceEndedMessage(quotedFinal, Number(quoted.emptyRunNormalAmountGbp)),
        "the customer is told why and shown both amounts",
      );
      assert.equal(checkouts, blockedAt, "nothing is charged at the old special price");
      // The page then re-quotes: the standard price, no special-price claim, and it can be paid once agreed.
      const requoted = await quote("14:00");
      assert.equal(requoted.emptyRunSavingGbp, undefined);
      assert.equal(Number(requoted.amount), Number(quoted.emptyRunNormalAmountGbp));
      assert.equal("emptyRun" in receiptClaims(requoted.quoteReceipt), false);
      const agreed = await payWebsite(requoted, bookingFor("14:00"), Number(requoted.amount));
      assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
      assert.equal(lastCheckoutAmount, Number(requoted.amount));
      assert.equal((await finalize(String(agreed.body.checkoutId))).emptyRunSavingGbp, undefined);

      // 3d. The owner switches the discount off after the quote.
      await reset({ production: true });
      const beforeSwitch = await quote("14:00");
      switchDiscountOff();
      const offAt = checkouts;
      const off = await payWebsite(beforeSwitch, bookingFor("14:00"), Number(beforeSwitch.amount));
      assert.equal(off.status, 409);
      assert.equal(off.body.code, "fare_mismatch");
      assert.equal(off.body.serverAmountGbp, Number(beforeSwitch.emptyRunNormalAmountGbp));
      assert.equal(checkouts, offAt, "a switched-off discount is not redeemed");
      assert.equal((await quote("14:00")).emptyRunSavingGbp, undefined, "and no new quote gets it");

      // 3e. The check itself cannot run: never fail open.
      await reset({ production: true });
      const unverifiable = await quote("14:00");
      failReadsOf = (key) => key === EMPTY_RUN_CONFIG_KEY;
      const failAt = checkouts;
      const failed = await payWebsite(unverifiable, bookingFor("14:00"), Number(unverifiable.amount));
      failReadsOf = null;
      assert.equal(failed.status, 409, JSON.stringify(failed.body));
      assert.equal(failed.body.code, "quote_refresh_required");
      assert.equal(checkouts, failAt, "an unchecked special price is never charged");
      // A storage error is never read as "the discount is on" for a new quote either: the
      // owner has it switched off, the Worker has nothing remembered, and the read fails.
      await reset({ production: true });
      switchDiscountOff();
      failReadsOf = (key) => key === EMPTY_RUN_CONFIG_KEY;
      await ownerEmptyRunPanel(); // forgets the remembered value; its own read fails and is not kept
      const duringFailure = await quote("14:00");
      failReadsOf = null;
      assert.equal(duringFailure.emptyRunSavingGbp, undefined, "a storage error gives the standard price, not a discount");

      // 3f. A receipt issued before this fix (no claim) is honoured until it expires (3 hours).
      await reset({ production: true });
      const current = await quote("14:00");
      const claims = receiptClaims(current.quoteReceipt);
      const { emptyRun: _dropped, exp: _exp, ...legacyClaims } = claims;
      void _dropped;
      void _exp;
      const legacyReceipt = await signQuoteReceipt(legacyClaims as never, SECRET, Date.now());
      assert.equal("emptyRun" in receiptClaims(legacyReceipt), false);
      const legacyPaid = await payWebsite(current, bookingFor("14:00"), Number(current.amount), legacyReceipt);
      assert.equal(legacyPaid.status, 200, "an existing customer commitment is not broken by the fix");
      assert.equal(lastCheckoutAmount, Number(current.amount));

      // 3g. The discount still applies but its amount changed (the stored settings changed after
      // the quote). The old amount is not charged; the customer sees the new one and agrees first.
      // (This test writes the setting to its own in-memory store. Phase 0 changes no live setting.)
      await reset({ production: true });
      const atOldRate = await quote("14:00");
      const oldClaim = receiptClaims(atOldRate.quoteReceipt).emptyRun as Json;
      const lowerDiscount = { ...DEFAULT_EMPTY_RUN_SETTINGS, enabled: true, maxDiscountPercent: 10 };
      store.set(EMPTY_RUN_CONFIG_KEY, JSON.stringify(lowerDiscount));
      const atNewRate = discountEmptyRunFare(
        {
          amountGbp: Number(oldClaim.normalAmountGbp),
          journeyFareGbp: Number(oldClaim.normalJourneyFareGbp),
          airportFixedCostsGbp: Number(oldClaim.airportFixedCostsGbp),
          nightWeekendSurchargeGbp: Number(oldClaim.normalSurchargeGbp),
        },
        lowerDiscount,
      );
      assert.ok(atNewRate && atNewRate.amountGbp > Number(atOldRate.amount), "the test needs a different amount at the new rate");
      const changedAt = checkouts;
      const changed = await payWebsite(atOldRate, bookingFor("14:00"), Number(atOldRate.amount));
      assert.equal(changed.status, 409, JSON.stringify(changed.body));
      assert.equal(changed.body.code, "fare_mismatch");
      assert.equal(changed.body.serverAmountGbp, atNewRate.amountGbp, "today's price is the discount at its new amount");
      assert.equal(changed.body.error, emptyRunPriceEndedMessage(Number(atOldRate.amount), atNewRate.amountGbp));
      assert.equal(checkouts, changedAt, "the old amount is not charged");
      const requotedAtNewRate = await quote("14:00");
      assert.equal(Number(requotedAtNewRate.amount), atNewRate.amountGbp);
      const paidAtNewRate = await payWebsite(requotedAtNewRate, bookingFor("14:00"), atNewRate.amountGbp);
      assert.equal(paidAtNewRate.status, 200, JSON.stringify(paidAtNewRate.body));
      assert.equal(lastCheckoutAmount, atNewRate.amountGbp);
      const recordAtNewRate = await finalize(String(paidAtNewRate.body.checkoutId));
      assert.equal(recordAtNewRate.emptyRunSavingGbp, Number(oldClaim.normalAmountGbp) - atNewRate.amountGbp);
      assert.equal(recordAtNewRate.emptyRunNormalAmountGbp, Number(oldClaim.normalAmountGbp));

      // 3h. The same two guarantees on the Stripe branch, which is how the live site takes cards:
      // a valid special price is sent to Stripe as exactly the agreed amount, and one that has
      // ended never reaches Stripe. (Isolated test key and a mocked Stripe: no network call.)
      await reset({ production: true });
      try {
        const stripeBooking = bookingFor("14:00");
        useStripe(stripeBooking.customerEmail);
        const stripeQuote = await quote("14:00");
        assert.ok(Number(stripeQuote.emptyRunSavingGbp) > 0);
        const sessionsBefore = stripeSessions;
        const otherProviderBefore = checkouts;
        const stripePaid = await payWebsite(stripeQuote, stripeBooking, Number(stripeQuote.amount));
        assert.equal(stripePaid.status, 200, JSON.stringify(stripePaid.body));
        assert.equal(stripeSessions, sessionsBefore + 1, "the payment is created at Stripe");
        assert.equal(checkouts, otherProviderBefore, "and nowhere else");
        assert.equal(
          lastStripeUnitAmountPence,
          Math.round(Number(stripeQuote.amount) * 100),
          "Stripe is asked for exactly the amount the customer agreed",
        );

        await reset({ production: true });
        const laterBooking = bookingFor("14:00");
        useStripe(laterBooking.customerEmail);
        const laterQuote = await quote("14:00");
        await cancelParent();
        const sessionsAt = stripeSessions;
        const stripeRefused = await payWebsite(laterQuote, laterBooking, Number(laterQuote.amount));
        assert.equal(stripeRefused.status, 409, JSON.stringify(stripeRefused.body));
        assert.equal(stripeRefused.body.code, "fare_mismatch");
        assert.equal(stripeRefused.body.serverAmountGbp, Number(laterQuote.emptyRunNormalAmountGbp));
        assert.equal(stripeSessions, sessionsAt, "a special price that has ended never reaches Stripe");
      } finally {
        useStripe(null);
      }
      console.log("OK  valid, cancelled, switched off, unverifiable, pre-fix receipt, changed amount, Stripe branch");

      // 3i. Cancellation while the customer is on the card screen (Stripe branch). The payment
      // page was created at the special price; the source booking is then cancelled through the
      // same step every cancellation runs. The open page is closed at Stripe straight away, so
      // the special price can no longer be paid. A page already paid is left alone.
      await reset({ production: true });
      try {
        const onCardScreen = bookingFor("14:00");
        useStripe(onCardScreen.customerEmail);
        const q = await quote("14:00");
        const started = await payWebsite(q, onCardScreen, Number(q.amount));
        assert.equal(started.status, 200, JSON.stringify(started.body));
        const openId = String(started.body.checkoutId);
        assert.match(openId, /^cs_test_/);
        const indexed = JSON.parse(store.get(emptyRunCheckoutIndexKey(PARENT_REF)) ?? "[]");
        assert.deepEqual(indexed, [openId], "the special-price payment page is recorded against its source booking");

        // A second customer already paid a special price on the same empty journey.
        const paidAlready = bookingFor("14:00");
        const q2 = await quote("14:00");
        const started2 = await payWebsite(q2, paidAlready, Number(q2.amount));
        const paidId = String(started2.body.checkoutId);
        stripeSessionState.set(paidId, "complete");

        const expiredBefore = stripeExpired.length;
        const cancelled = { ...parentBooking(), operationalStatus: "cancelled", status: "cancelled" } as PaidBookingRecord;
        await savePaidBookingRecord(kv, cancelled);
        const outcome = await onEmptyRunSourceCancelled(env as never, cancelled);
        assert.deepEqual(outcome.closedCheckouts, [openId], "only the open page is closed");
        assert.deepEqual(stripeExpired.slice(expiredBefore), [openId], "closed at Stripe");
        assert.ok(!stripeExpired.includes(paidId), "a paid page is never touched");
        const closed = await getPendingCheckout(kv, openId);
        assert.ok(closed?.supersededAt, "recorded as closed, so it is not reported to you as a failed payment");
        // Running the step again does nothing more.
        const again = await onEmptyRunSourceCancelled(env as never, cancelled);
        assert.deepEqual(again.closedCheckouts, []);

        // Starting again: the customer is told and shown the standard fare. Nothing is charged.
        const retry = await payWebsite(q, onCardScreen, Number(q.amount));
        assert.equal(retry.status, 409);
        assert.equal(retry.body.code, "fare_mismatch");
        assert.equal(retry.body.serverAmountGbp, Number(q.emptyRunNormalAmountGbp));
      } finally {
        useStripe(null);
      }

      // 3j. Payment completes in the moments after the source is cancelled (the customer paid
      // before the page closed). The booking stands at the price agreed and you are alerted at once.
      await reset({ production: true });
      const lastMoment = await quote("14:00");
      const lastBooking = bookingFor("14:00");
      const lastStarted = await payWebsite(lastMoment, lastBooking, Number(lastMoment.amount));
      assert.equal(lastStarted.status, 200);
      await cancelParent();
      const emailsBefore = emailsSent.length;
      const lastRecord = await finalize(String(lastStarted.body.checkoutId));
      assert.equal(lastRecord.amount, Number(lastMoment.amount), "agreed price stands");
      assert.equal(lastRecord.emptyRunSourceBookingId, PARENT_REF);
      const alerts = emailsSent.slice(emailsBefore).filter((m) => m.subject.startsWith("Empty Run: booking MAT-9001 cancelled"));
      assert.equal(alerts.length, 1, "you are alerted once");
      // Stripe/SumUp confirm the same payment again (duplicate or delayed webhook): no second
      // booking, no second alert, same price.
      const again = await finalize(String(lastStarted.body.checkoutId));
      assert.equal(again.paymentReference, lastRecord.paymentReference);
      assert.equal(again.amount, lastRecord.amount);
      assert.equal(
        emailsSent.slice(emailsBefore).filter((m) => m.subject.startsWith("Empty Run: booking MAT-9001 cancelled")).length,
        1,
        "a repeated confirmation does not alert twice",
      );
      assert.match(alerts[0]!.to, /owner@example\.invalid/, "to the business inbox, never the customer");

      // 3k. Confirmed discounted booking, source cancelled later: price stands, one alert.
      await reset({ production: true });
      const earlier = await quote("14:00");
      const earlierStarted = await payWebsite(earlier, bookingFor("14:00"), Number(earlier.amount));
      const earlierRecord = await finalize(String(earlierStarted.body.checkoutId));
      const indexedBookings = JSON.parse(store.get(emptyRunBookingIndexKey(PARENT_REF)) ?? "[]");
      assert.deepEqual(indexedBookings, [earlierRecord.paymentReference]);
      const emailsBeforeLater = emailsSent.length;
      const cancelledLater = { ...parentBooking(), operationalStatus: "cancelled", status: "cancelled" } as PaidBookingRecord;
      await savePaidBookingRecord(kv, cancelledLater);
      const later = await onEmptyRunSourceCancelled(env as never, cancelledLater);
      assert.deepEqual(later.alerted, [earlierRecord.paymentReference]);
      assert.equal((await onEmptyRunSourceCancelled(env as never, cancelledLater)).alerted.length, 0, "never alerted twice");
      const stillPaid = await getPaidBookingRecord(kv, earlierRecord.paymentReference);
      assert.equal(stillPaid?.amount, earlierRecord.amount, "the agreed price is unchanged");
      assert.notEqual(stillPaid?.operationalStatus, "cancelled", "the customer's booking is not cancelled");
      const laterAlerts = emailsSent.slice(emailsBeforeLater).filter((m) => m.subject.includes("cancelled") && m.subject.includes("stands"));
      assert.equal(laterAlerts.length, 1);
      // No email of any kind went to the customer as a result.
      assert.ok(!emailsSent.slice(emailsBeforeLater).some((m) => m.to.includes("@example.com") || m.to.includes("customer")));
      console.log("OK  cancellation on the card screen, payment in the closing moments, confirmed booking alert");
    }

    console.log("\n=== 4. Website without a signed quote: the discount is worked out again at payment ===");
    {
      await reset({ production: false });
      const special = await quote("14:00");
      assert.equal(special.quoteReceipt, undefined, "these settings do not sign the quote");
      assert.ok(Number(special.emptyRunSavingGbp) > 0);
      const final = await serverFinal(special, "14:00");
      assert.equal(final, Number(special.amount));
      const paid = await payWebsite(special, bookingFor("14:00"), final);
      assert.equal(paid.status, 200, JSON.stringify(paid.body));
      const record = await finalize(String(paid.body.checkoutId));
      assert.equal(record.emptyRunSavingGbp, Number(special.emptyRunSavingGbp));
      assert.equal(record.emptyRunSourceBookingId, PARENT_REF);
      assert.equal(record.emptyRunChannel, "website");

      await reset({ production: false });
      const quoted = await quote("14:00");
      await cancelParent();
      const blockedAt = checkouts;
      const refused = await payWebsite(quoted, bookingFor("14:00"), Number(quoted.amount));
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "fare_mismatch");
      assert.equal(refused.body.serverAmountGbp, Number(quoted.emptyRunNormalAmountGbp));
      assert.equal(checkouts, blockedAt);
      console.log("OK  no receipt: valid price recorded, ended price refused");
    }

    console.log("\n=== 5. Quote links (WhatsApp, phone and follow-up quotes all create these) ===");
    {
      const quickBody = (time: string) => ({
        pickupAddress: reviewed.address,
        dropoffAddress: DUB.formattedAddress,
        pickupPlaceId: reviewed.placeId,
        dropoffPlaceId: DUB.placeId,
        airportCode: "DUB",
        fromAirport: false,
        journeyMode: "one-way",
        outboundDate: DAY,
        outboundTime: time,
        passengers: 1,
        suitcases: 1,
        vehicleChoice: "Saloon",
        expressDropOffSelected: false,
        priceSource: "website-pricing-engine",
        ttlSeconds: 2 * 60 * 60,
      });
      const quickEnv = env as never;
      async function createLink(time: string): Promise<QuickQuoteRecord> {
        const created = await createPricedQuickQuote(quickBody(time), quickEnv, { createdByOwner: false });
        assert.equal(created.ok, true, JSON.stringify(created));
        if (!created.ok) throw new Error("unreachable");
        return created.record;
      }
      async function lookup(id: string): Promise<Json> {
        const response = await handlePublicQuickQuoteLookup(
          new Request(`https://worker.invalid/quick-quotes/by-id?id=${id}`, { headers: { Origin: ORIGIN } }),
          quickEnv,
          ORIGIN,
        );
        assert.equal(response.status, 200);
        return ((await response.json()) as { quote: Json }).quote;
      }
      async function payLink(record: QuickQuoteRecord, shownAmount: number) {
        const response = await worker.fetch(
          new Request("https://worker.invalid/payments", {
            method: "POST",
            headers: { Origin: ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({
              amount: shownAmount,
              description: "My Airport Taxi NI booking",
              redirectUrl: `${ORIGIN}/booking-confirmed/`,
              booking: bookingFor(String(record.journey.outboundTime)),
              quickQuoteId: record.id,
              standardWebsiteAmount: shownAmount,
              expressDropOffSelected: false,
            }),
          }),
          env as never,
        );
        return { status: response.status, body: (await response.json()) as Json };
      }

      // 5a. Still valid: charged as quoted and recorded as a quote-link booking.
      await reset({ production: true });
      const standardLink = await createLink("09:00");
      assert.equal(standardLink.emptyRun, undefined, "a standard-price link carries no special-price record");
      const link = await createLink("14:00");
      assert.ok(link.emptyRun, "a special-price link carries what the price rests on");
      const standardAmount = standardLink.quotedAmount;
      assert.ok(link.quotedAmount < standardAmount);
      assert.equal(link.emptyRun.normalAmountGbp, standardAmount);
      const shown = await lookup(link.id);
      assert.equal(shown.quotedAmount, link.quotedAmount);
      assert.equal(shown.priceChange, undefined);
      assert.equal("emptyRun" in shown, false, "the record is never sent to the browser");
      const before = checkouts;
      const paid = await payLink(link, link.quotedAmount);
      assert.equal(paid.status, 200, JSON.stringify(paid.body));
      assert.equal(checkouts, before + 1);
      assert.equal(lastCheckoutAmount, link.quotedAmount);
      const record = await finalize(String(paid.body.checkoutId));
      assert.equal(record.emptyRunSavingGbp, standardAmount - link.quotedAmount);
      assert.equal(record.emptyRunNormalAmountGbp, standardAmount);
      assert.equal(record.emptyRunSourceBookingId, PARENT_REF);
      assert.equal(record.emptyRunChannel, "quote_link");

      // 5b. Ended, then the link is opened: the page shows today's price and says so.
      await reset({ production: true });
      const opened = await createLink("14:00");
      await cancelParent();
      const afterOpen = await lookup(opened.id);
      assert.equal(afterOpen.quotedAmount, standardAmount, "the link now shows the standard price");
      assert.deepEqual(afterOpen.priceChange, { reason: "special_price_ended", previousAmountLabel: opened.quotedAmountLabel });
      const stored = await getQuickQuote(kv, opened.id);
      assert.equal(stored?.emptyRun, undefined);
      assert.equal(stored?.specialPriceEnded?.previousAmount, opened.quotedAmount);
      // A page that still shows the old price cannot pay.
      const staleAt = checkouts;
      const stale = await payLink(opened, opened.quotedAmount);
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      assert.equal(stale.body.code, "quick_quote_price_updated");
      assert.equal(stale.body.error, emptyRunPriceEndedMessage(opened.quotedAmount, standardAmount));
      assert.equal((stale.body.quote as Json).quotedAmount, standardAmount, "the reply carries today's price for the page to show");
      assert.equal(checkouts, staleAt, "nothing is charged while the page shows a different amount");
      // Once the page shows the new price and the customer pays it, the payment goes ahead.
      const agreed = await payLink(opened, standardAmount);
      assert.equal(agreed.status, 200, JSON.stringify(agreed.body));
      assert.equal(lastCheckoutAmount, standardAmount);
      assert.equal((await finalize(String(agreed.body.checkoutId))).emptyRunSavingGbp, undefined, "it is an ordinary booking now");

      // 5c. Ended, and the customer taps pay on a page loaded earlier.
      await reset({ production: true });
      const loaded = await createLink("14:00");
      await cancelParent();
      const tapAt = checkouts;
      const tapped = await payLink(loaded, loaded.quotedAmount);
      assert.equal(tapped.status, 409, JSON.stringify(tapped.body));
      assert.equal(tapped.body.code, "quick_quote_price_updated");
      assert.equal(tapped.body.error, emptyRunPriceEndedMessage(loaded.quotedAmount, standardAmount));
      assert.equal(checkouts, tapAt, "the same request never charges the new, higher price");
      assert.equal((await getQuickQuote(kv, loaded.id))?.quotedAmount, standardAmount);
      assert.equal((await payLink(loaded, loaded.quotedAmount)).status, 409, "and it keeps refusing until the page shows the new price");
      assert.equal(checkouts, tapAt);

      // 5d. The discount is switched off.
      await reset({ production: true });
      const switched = await createLink("14:00");
      switchDiscountOff();
      const offAt = checkouts;
      assert.equal((await payLink(switched, switched.quotedAmount)).status, 409);
      assert.equal(checkouts, offAt);

      // 5e. The check cannot run: no charge, and the stored quote is left alone.
      await reset({ production: true });
      const unverifiable = await createLink("14:00");
      failReadsOf = (key) => key === EMPTY_RUN_CONFIG_KEY;
      const failAt = checkouts;
      const failed = await payLink(unverifiable, unverifiable.quotedAmount);
      const lookedUp = await lookup(unverifiable.id);
      failReadsOf = null;
      assert.equal(failed.status, 409);
      assert.equal(failed.body.code, "quote_refresh_required");
      assert.equal(checkouts, failAt);
      assert.equal(lookedUp.quotedAmount, unverifiable.quotedAmount, "the link still opens; payment makes the check again");
      assert.equal((await getQuickQuote(kv, unverifiable.id))?.quotedAmount, unverifiable.quotedAmount);

      // 5f. A link created before this fix (no record) keeps its stored price.
      await reset({ production: true });
      const older = await createLink("14:00");
      const { emptyRun: _removed, ...withoutRecord } = older;
      void _removed;
      await saveQuickQuote(kv, withoutRecord as QuickQuoteRecord);
      await cancelParent();
      assert.equal((await lookup(older.id)).quotedAmount, older.quotedAmount);
      const olderPaid = await payLink(older, older.quotedAmount);
      assert.equal(olderPaid.status, 200, "an existing customer commitment is not broken by the fix");
      assert.equal(lastCheckoutAmount, older.quotedAmount);

      // 5g. The customer moves the time: the record follows the new price.
      await reset({ production: true });
      const moved = await createLink("14:00");
      const toStandard = await rescheduleQuickQuote(moved, { outboundDate: DAY, outboundTime: "09:00" }, quickEnv);
      assert.ok(toStandard.ok);
      if (toStandard.ok) {
        assert.equal(toStandard.record.quotedAmount, standardAmount);
        assert.equal(toStandard.record.emptyRun, undefined, "no special-price record once the time no longer fits");
        const back = await rescheduleQuickQuote(toStandard.record, { outboundDate: DAY, outboundTime: "13:30" }, quickEnv);
        assert.ok(back.ok);
        if (back.ok) {
          assert.equal(back.record.quotedAmount, moved.quotedAmount);
          assert.ok(back.record.emptyRun, "and a fresh record when it fits again");
        }
      }
      console.log("OK  valid, ended at lookup, ended at payment, stale page, switched off, unverifiable, pre-fix link, moved time");
    }

    console.log("\n=== 6. Saved quotes never hold a special price ===");
    {
      const savedJourney = (time: string) =>
        ({
          pickupLabel: reviewed.address,
          dropoffLabel: DUB.formattedAddress,
          pickupPlaceId: reviewed.placeId,
          dropoffPlaceId: DUB.placeId,
          isAirportTrip: true,
          airportCode: "DUB",
          isFromAirport: false,
          tripDate: DAY,
          tripTime: time,
          returnJourney: false,
          passengers: 1,
          suitcases: 1,
          vehicle: SALOON,
          tripLabel: "Airport drop-off",
        }) as never;
      await reset({ production: true });
      const standard = await quote("09:00");
      const heldStandard = await createSavedQuoteHeldPrice(
        env as never,
        savedJourney("09:00"),
        { totalAmount: Number(standard.amount), currency: "GBP", amountLabel: `£${standard.amount}` } as never,
        7,
      );
      assert.ok(heldStandard, "a standard price is still held, as before");
      assert.equal(heldStandard.amount, Number(standard.amount));

      const special = await quote("14:00");
      const linksBefore = [...store.keys()].filter((key) => key.startsWith("quick-quote:id:")).length;
      const heldSpecial = await createSavedQuoteHeldPrice(
        env as never,
        savedJourney("14:00"),
        { totalAmount: Number(special.amount), currency: "GBP", amountLabel: `£${special.amount}` } as never,
        7,
      );
      assert.equal(heldSpecial, undefined, "a special price is not promised for days");
      const links = [...store.entries()].filter(([key]) => key.startsWith("quick-quote:id:"));
      assert.equal(links.length, linksBefore + 1);
      const closed = links.map(([, value]) => JSON.parse(value) as QuickQuoteRecord).find((item) => item.emptyRun);
      assert.equal(closed?.status, "cancelled", "the unused fixed-price link is closed");
      console.log("OK  standard price held as before; special price falls back to recalculate-before-booking");
    }

    console.log("\n=== 7. Every channel that quotes goes through the same checked paths ===");
    {
      const read = (file: string) => readFileSync(file, "utf8");
      // WhatsApp, the phone line, unfinished-payment and follow-up emails all create quote links.
      for (const file of [
        "workers/addresses/src/whatsapp-handlers.ts",
        "workers/addresses/src/voice-quote.ts",
        "workers/addresses/src/unfinished-payment.ts",
        "workers/addresses/src/quote-contact-followup.ts",
      ]) {
        assert.match(read(file), /createPricedQuickQuote\(/, `${file} creates its price through the quote-link path`);
      }
      const index = read("workers/addresses/src/index.ts");
      const quickStart = index.indexOf("} else if (quickQuoteIdRaw) {");
      const quickEnd = index.indexOf("} else if (savedQuoteTokenRaw) {", quickStart);
      const quickBlock = index.slice(quickStart, quickEnd);
      assert.match(quickBlock, /refreshQuickQuoteSpecialPrice\(/, "a quote link is re-checked before it is charged");
      assert.ok(
        quickBlock.indexOf("refreshQuickQuoteSpecialPrice(") < quickBlock.indexOf("Reuse unpaid checkout when present"),
        "the check runs before an earlier payment session can be reused",
      );
      assert.match(index, /recheckEmptyRunPrice\(\{/, "a signed website quote is re-checked before it is charged");
      // The saved-quote payment path always recalculates and compares with the amount shown.
      const savedStart = index.indexOf("} else if (savedQuoteTokenRaw) {");
      const savedBlock = index.slice(savedStart, index.indexOf("// Open website booking (QuoteCard)", savedStart));
      assert.match(savedBlock, /always recalculate before payment/);
      assert.match(savedBlock, /checkoutAmountsMatch\(accepted, amount\)/);
      // The live discount settings are not touched by this fix.
      assert.equal(DEFAULT_EMPTY_RUN_SETTINGS.maxDiscountPercent, 25);
      assert.equal(DEFAULT_EMPTY_RUN_SETTINGS.minFareGbp, 185);
      console.log("OK  WhatsApp, phone, follow-ups, website and saved quotes all covered; 25% / £185 unchanged");

      // Every way a booking becomes cancelled runs the same Empty Run step.
      const refundSource = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
      assert.match(refundSource, /becameCancelled[\s\S]{0,900}onEmptyRunSourceCancelled\(env as never, record\)/, "website and owner cancellations");
      assert.match(refundSource, /recordEmptyRunBookingConfirmed\(input\.env as never, record\)/, "confirmed discounted bookings are recorded");
      assert.match(readFileSync("workers/addresses/src/golf-cancel.ts", "utf8"), /onEmptyRunSourceCancelled\(env as never, updated\)/, "golf cancellations");
      assert.match(readFileSync("workers/addresses/src/event-journey-cancel.ts", "utf8"), /onEmptyRunSourceCancelled\(env as never, closed\)/, "event journey cancellations");
      assert.match(readFileSync("workers/addresses/src/index.ts", "utf8"), /indexEmptyRunCheckout\(env\.TRACKING_STORE, emptyRunBookingFields\.emptyRunSourceBookingId, checkout\.checkoutId\)/, "special-price payment pages are recorded");

      // Vercel: only this branch is added to the list Vercel does not build. main (the Vercel
      // production branch) and every other branch keep building as before.
      const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as { framework?: string; git?: { deploymentEnabled?: Record<string, boolean> } };
      assert.deepEqual(Object.keys(vercel).sort(), ["framework", "git"]);
      const disabled = vercel.git?.deploymentEnabled ?? {};
      assert.equal(disabled["claude/phase0-empty-run-safety"], false);
      assert.equal("main" in disabled, false, "production deployments from main are untouched");
      assert.deepEqual(Object.keys(disabled).sort(), [
        "claude/owner-dashboard-mobile",
        "claude/phase0-empty-run-safety",
        "claude/smart-journey-activate",
        // Smart Journey Stage 1a branch: engine only, no website preview needed.
        "claude/smart-journey-stage1a",
        "claude/smart-journey-stage1b",
        "claude/smart-journey-stage1c",
        "claude/smart-journey-stage2a",
        "claude/smart-journey-stage2b",
        "claude/smart-journey-stage2c",
        // Social Media Centre Stage 2 (#1203): owner-only dashboard work, no Vercel preview needed.
        "claude/social-media-centre-stage2",
        "codex/belfast-city-airport-seo",
        "codex/belfast-international-airport-seo",
        "codex/compact-cookie-banner",
        "codex/dashboard-pricing-controls",
        "codex/desktop-homepage-quote",
        "codex/dublin-airport-seo",
        "codex/dublin-premium-redesign",
        "codex/mobile-price-bar-guidance",
      ], "no other branch added or removed");
      assert.ok(Object.values(disabled).every((value) => value === false));
      console.log("OK  every cancellation path wired; Vercel change limited to this branch");
    }

    console.log("\nAll Phase 0 special-price safety checks passed.");
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = realNow;
    console.log = realLog;
    console.warn = realWarn;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
