/**
 * A quick block stops automatic bookings, at the real payment endpoint (owner request, 26 Dec 2026).
 *
 * The customer already has a priced quote open when the owner presses a quick block, then tries to
 * pay. For every pickup inside the block no automatic payment page may open. The only thing let through
 * is a request the owner has to approve (with a simulated card hold where applicable), and only
 * at the times the dashboard's "Exception" line gives.
 * The same journeys without the block do open a payment page, so the test can tell the difference.
 *
 * The block is made by the owner endpoint behind the dashboard's own buttons. Real quote and payment
 * handlers, in-memory store, invented customers, stubbed payment, map and email services: no
 * network, no charge, no message.
 *
 *   npx tsx scripts/check-quick-block-no-automatic-booking.ts
 */
import assert from "node:assert/strict";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { formatLondonLocalFromInstant } from "../shared/smart-availability";
import { TOO_SOON_BOOKING_CODE } from "../shared/booking-notice";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { shortNoticeRequestsDuringBlock } from "../src/lib/owner-vehicle-availability";
import { ESTATE_VEHICLE, SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { getSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { isolatedPaymentCoordinator, isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";
import { REQUIRE_NEW_SHORT_NOTICE_CARD } from "../workers/addresses/src/strict-short-notice-admission";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const OWNER = "isolated-owner-key";
const HOME = { placeId: "test-home", address: "12 Example Street, Belfast BT4 1AA, UK", lat: 54.6063, lng: -5.8711 };
const customer = fictionalCustomer(0);

const TIME_REFUSALS = ["smart_availability_unavailable", TOO_SOON_BOOKING_CODE];

type Outcome = "payment page" | "request" | "refused";

async function main() {
  const RealDate = Date;
  const realFetch = globalThis.fetch;
  let now = 0;
  class ClockDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now);
      else super(...(args as [string]));
    }
    static now() {
      return now;
    }
  }
  globalThis.Date = ClockDate as DateConstructor;

  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      const raw = data.get(key) ?? null;
      return raw !== null && (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  } as unknown as KVNamespace;
  const env = {
    TRACKING_STORE: store, OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: ORIGIN, RESEND_API_KEY: "mock",
    BOOKING_TO_EMAIL: "owner@example.com", BOOKING_FROM_EMAIL: "bookings@example.com",
    ...(REQUIRE_NEW_SHORT_NOTICE_CARD ? {
      PAYMENT_PROVIDER: "stripe-test", STRIPE_SECRET_KEY: "sk_test_isolated_fixture_only", STRIPE_TEST_EMAILS: customer.email,
      QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(),
    } : {}),
  } as never;

  let paymentPages = 0;
  let holdPages = 0;
  let unexpectedProviderOperations = 0;
  const sessions = new Map<string, {
    id: string; object: string; status: string; expires_at: number; client_reference_id: string | null;
    created: number; payment_status: string; client_secret: string; currency: string; amount_total: number;
    metadata: { checkout_reference: string | null; short_notice_reference: string | null };
    payment_intent: { id: string; object: string; status: string; amount: number; amount_capturable: number; amount_received: number;
      currency: string; capture_method: string; metadata: object; created: number };
  }>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "places.googleapis.com")
      return Response.json({ id: HOME.placeId, formattedAddress: HOME.address, displayName: { text: "12 Example Street" }, types: ["street_address"], location: { latitude: HOME.lat, longitude: HOME.lng }, addressComponents: [{ longText: "12", types: ["street_number"] }, { longText: "Example Street", types: ["route"] }, { longText: "BT4 1AA", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
    if (url.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: 32000, duration: 1800 }] });
    if (url.hostname === "api.sumup.com" && request.method === "POST") {
      const body = (await request.json()) as { amount: number; checkout_reference: string };
      paymentPages += 1;
      return Response.json({ id: `isolated-${paymentPages}`, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount }, { status: 201 });
    }
    if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      const amount = Number(form.get("line_items[0][price_data][unit_amount]"));
      const ref = form.get("client_reference_id"), sn = form.get("metadata[short_notice_reference]");
      const method = form.get("payment_intent_data[capture_method]") || "automatic";
      assert.equal(method, sn ? "manual" : "automatic", "approval holds cannot be automatic capture");
      if (method === "manual") holdPages += 1;
      else paymentPages += 1;
      const id = `cs_test_isolated${paymentPages + holdPages}`;
      const meta = { checkout_reference: ref, short_notice_reference: sn };
      const state = { id, status: "open", object: "checkout.session", expires_at: Number(form.get("expires_at")),
        client_reference_id: ref, created: Math.floor(now / 1000), payment_status: "unpaid",
        client_secret: "isolated_secret_fixture", currency: "gbp", amount_total: amount, metadata: meta,
        payment_intent: { id: `pi_test_isolated${paymentPages + holdPages}`, object: "payment_intent", status: "requires_payment_method",
          amount, amount_capturable: 0, amount_received: 0, currency: "gbp", capture_method: method, metadata: meta, created: Math.floor(now / 1000) } };
      sessions.set(id, state);
      return Response.json(state);
    }
    if (url.hostname === "api.stripe.com" && request.method === "GET") {
      const id = url.pathname.includes("/checkout/sessions/") ? url.pathname.split("/")[4] : url.pathname.split("/")[3];
      const session = sessions.get(id) ?? [...sessions.values()].find((s) => s.payment_intent.id === id);
      assert.ok(session, "fictional provider session");
      return Response.json(url.pathname.includes("/payment_intents/") ? session.payment_intent : session);
    }
    // No provider capture, charge or unrelated operation is permitted in this test.
    if (url.hostname === "api.stripe.com" || url.hostname === "api.sumup.com") unexpectedProviderOperations += 1;
    if (url.hostname === "api.resend.com") return Response.json({ id: "mock-email" });
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  }) as typeof fetch;

  const airport = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as never;
  const requests = async () => {
    const res = await worker.fetch(new Request("https://worker.test/owner/short-notice", {
      headers: { Origin: ORIGIN, "X-Owner-Key": OWNER },
    }), env, ctx);
    await Promise.all(waiting.splice(0));
    assert.equal(res.status, 200);
    const body = await res.json() as { bookings: Array<{ status: string }> };
    return body.bookings.filter((b) => b.status === "SHORT_NOTICE_AWAITING_APPROVAL").length;
  };

  /** A priced quote for that pickup, made before the block. */
  const quoteFor = async (date: string, time: string, vehicle: string) => {
    const res = await handleQuoteCalculateRequest(
      new Request("https://worker.test/quote/calculate", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ pickupAddress: HOME.address, dropoffAddress: airport.formattedAddress, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, returnJourney: false, outboundDate: date, outboundTime: time, passengers: 1, suitcases: 1, vehicleType: vehicle }),
      }), ORIGIN, env,
    );
    const quote = (await res.json()) as Record<string, never> & { amount: number; journeyFareGbp: number; airportFixedCostsGbp: number; quoteReceipt: string; preserveBfsMinimumPence: never };
    assert.equal(res.status, 200, `quote ${date} ${time}: ${JSON.stringify(quote)}`);
    return quote;
  };

  const pay = async (date: string, time: string, vehicle: string, quote: Awaited<ReturnType<typeof quoteFor>>, agreed?: number): Promise<{ outcome: Outcome; code: string }> => {
    const total = agreed ?? composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, airportAccessChargeGbp: 0, returnJourney: false, preserveFixedFarePence: quote.preserveBfsMinimumPence }).finalAmountPayableGbp;
    const booking = {
      estimatedPrice: `£${total.toFixed(2)}`, customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: airport.formattedAddress,
      tripLabel: "Airport drop-off", tripDate: date, tripTime: time, returnJourney: false, passengers: 1, suitcases: 1, vehicle, isAirportTrip: true, isFromAirport: false, airportCode: "BFS", termsAcceptedAt: new Date().toISOString(),
    };
    const pagesBefore = paymentPages;
    const holdsBefore = holdPages;
    const requestsBefore = await requests();
    const res = await worker.fetch(
      new Request("https://worker.test/payments", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ booking, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, quoteReceipt: quote.quoteReceipt, amount: total, acceptedFinalAmountGbp: total, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${ORIGIN}/booking-confirmed/` }),
      }), env, ctx,
    );
    await Promise.all(waiting.splice(0));
    const body = (await res.json()) as Record<string, unknown>;
    // The payment step adds the airport's drop-off charge: the customer reviews that total and carries on.
    if (body.code === "fare_mismatch" && agreed === undefined) return pay(date, time, vehicle, quote, Number(body.serverAmountGbp));
    const opened = paymentPages - pagesBefore;
    const holds = holdPages - holdsBefore;
    if (holds) {
      assert.equal(holds, 1, "one manual authorisation page");
      assert.equal(opened, 0, "a manual hold cannot also open an automatic payment");
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.ok(body.shortNotice && body.cardHoldUrl, "manual hold is for owner approval");
      assert.equal(await requests(), requestsBefore, "unheld request is hidden from owner");
      const session = [...sessions.values()].at(-1);
      assert.ok(session && session.payment_intent.capture_method === "manual");
      assert.equal(session.amount_total, Math.round(total * 100), "hold secures full reviewed fare");
      if (body.checkoutId) assert.equal(body.checkoutId, session.id);
      session.status = "complete";
      session.payment_intent.status = "requires_capture";
      session.payment_intent.amount_capturable = session.amount_total;
      const webhook = await worker.fetch(new Request(`https://worker.test/payments/webhook?checkout_id=${session.id}`, {
        method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: "{}",
      }), env, ctx);
      await Promise.all(waiting.splice(0));
      assert.equal(webhook.status, 200, await webhook.clone().text());
      assert.equal(await requests(), requestsBefore + 1, "only authorised request appears for owner approval");
      assert.equal(session.payment_intent.amount_received, 0, "no charge before owner decision");
      assert.equal(session.payment_intent.status, "requires_capture");
    }
    const asked = await requests() > requestsBefore;
    assert.ok(!(opened && asked), "a request never also opens an automatic payment page");
    const outcome: Outcome = opened ? "payment page" : asked ? "request" : "refused";
    const code = String(body.code ?? "");
    // Refused only because of the time. Any other reason (the price, the form) would prove nothing.
    if (outcome === "refused") assert.ok(TIME_REFUSALS.includes(code), `${date} ${time}: ${JSON.stringify(body)}`);
    return { outcome, code };
  };

  const cases = [
    { name: "Rest of today, pressed at 10:48", at: "2027-02-10T10:48:00Z", press: { kind: "rest_of_today" }, step: 30, after: "2027-02-11T00:30" },
    { name: "4 hours, pressed at 13:00", at: "2027-02-10T13:00:00Z", press: { kind: "hours", hours: 4 }, step: 15, after: "2027-02-10T17:15" },
    { name: "1 hour, pressed at 13:00", at: "2027-02-10T13:00:00Z", press: { kind: "hours", hours: 1 }, step: 15, after: "2027-02-10T15:15" },
    { name: "Rest of today, pressed overnight at 01:00", at: "2027-02-10T01:00:00Z", press: { kind: "rest_of_today" }, step: 60, after: null },
    { name: "Until 07:45, pressed overnight at 01:00", at: "2027-02-10T01:00:00Z", press: { kind: "until", endLocal: "2027-02-10T07:45" }, step: 13, after: "2027-02-10T09:15", also: ["07:29", "07:30", "07:44"] },
    { name: "Until 12:00 tomorrow, pressed at 23:30", at: "2027-02-10T23:30:00Z", press: { kind: "until", endLocal: "2027-02-11T12:00" }, step: 60, after: "2027-02-11T14:00" },
    { name: "Rest of today in British Summer Time, pressed at 10:48", at: "2027-07-14T09:48:00Z", press: { kind: "rest_of_today" }, step: 60, after: "2027-07-15T09:00" },
  ];

  try {
    let inside = 0;
    for (const c of cases) {
      now = RealDate.parse(c.at);
      const reset = () => {
        data.clear();
        sessions.clear();
        if (REQUIRE_NEW_SHORT_NOTICE_CARD) Object.assign(env as object, {
          QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(),
        });
        const pricing = defaultOwnerPricingSettings();
        pricing.version = 2;
        data.set("owner:pricing-settings", JSON.stringify(pricing));
        data.set("booking:settings", JSON.stringify({ unavailablePeriods: [], minimumBookingNoticeHours: 2, minimumShortNoticeLeadHours: 1 }));
      };
      reset();

      // Press the button first, to learn when the block ends; then start again and quote before it.
      const press = async () => {
        const res = await worker.fetch(
          new Request("https://worker.test/owner/smart-ops", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": OWNER }, body: JSON.stringify({ action: "quick_block", ...c.press }) }), env,
        );
        assert.equal(res.status, 200, `${c.name}: ${await res.clone().text()}`);
        return (await getSmartOpsState(store)).rules;
      };
      const [rule] = await press();
      const end = String((rule as { endLocal?: string }).endLocal);
      const pickups: string[] = [];
      for (let t = now; ; t += c.step * 60_000) {
        const local = formatLondonLocalFromInstant(new RealDate(t));
        if (local >= end) break;
        pickups.push(local);
      }
      for (const time of c.also ?? []) pickups.push(`${c.at.slice(0, 10)}T${time}`);
      // The minutes on either side of the lead time and of the notice.
      for (const minutes of [59, 60, 119, 120]) {
        const local = formatLondonLocalFromInstant(new RealDate(now + minutes * 60_000));
        if (local < end && !pickups.includes(local)) pickups.push(local);
      }

      const tally: Record<Outcome, number> = { "payment page": 0, request: 0, refused: 0 };
      let openWithoutBlock = 0;
      for (const vehicle of [SALOON_VEHICLE, ESTATE_VEHICLE]) {
        for (const local of [...pickups, ...(c.after ? [c.after] : [])]) {
          const [date, time] = local.split("T") as [string, string];
          reset();
          const quote = await quoteFor(date, time, vehicle);
          const without = await pay(date, time, vehicle, quote);
          reset();
          const rules = await press();
          const blocked = await pay(date, time, vehicle, quote);
          const label = `${c.name}, ${vehicle}, pickup ${local}`;
          if (local === c.after) {
            assert.equal(blocked.outcome, without.outcome, `${label}: after the block nothing changes`);
            continue;
          }
          inside += 1;
          tally[blocked.outcome] += 1;
          if (without.outcome === "payment page") {
            openWithoutBlock += 1;
            assert.equal(blocked.outcome, "refused", `${label}: books by itself without the block, so the block must refuse it`);
            assert.equal(blocked.code, "smart_availability_unavailable", label);
          }
          assert.notEqual(blocked.outcome, "payment page", `${label}: an automatic booking got through the block`);
          const listed = shortNoticeRequestsDuringBlock({ rules, legacyPeriods: [], noticeHours: 2, leadHours: 1, now: new RealDate(now) }).some((run) => local >= run.from && local < run.to);
          assert.equal(blocked.outcome === "request", listed, `${label}: the dashboard line and the payment step disagree (${blocked.outcome} ${blocked.code}; without the block: ${without.outcome} ${without.code})`);
        }
      }
      console.log(`OK  ${c.name}: ${tally["payment page"]} automatic, ${tally.request} sent for approval, ${tally.refused} refused (${openWithoutBlock} would book by themselves without the block)`);
    }
    assert.ok(inside >= 100, `${inside} pickups`);
    assert.equal(unexpectedProviderOperations, 0, "no provider charge, capture or unrecognised payment operation");
    if (REQUIRE_NEW_SHORT_NOTICE_CARD) assert.ok(holdPages > 0, "mandatory hold path actually exercised");
    console.log(`\nAll quick block checks passed: ${inside} pickups inside a block, none booked automatically; ${holdPages} simulated manual authorisations (no captures).`);
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = realFetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
