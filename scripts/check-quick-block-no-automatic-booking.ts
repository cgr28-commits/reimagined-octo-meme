/**
 * A quick block stops automatic bookings, at the real payment endpoint (owner request, 26 Dec 2026).
 *
 * The customer already has a priced quote open when the owner presses a quick block, then tries to
 * pay. For every pickup inside the block no payment page may open. The only thing let through is a
 * request the owner has to approve, and only at the times the dashboard's "Exception" line gives.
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
  } as never;

  let paymentPages = 0;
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
    if (url.hostname === "api.resend.com") return Response.json({ id: "mock-email" });
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  }) as typeof fetch;

  const airport = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;
  const requests = () => [...data.entries()].filter(([, v]) => v.includes('"SHORT_NOTICE_AWAITING_APPROVAL"')).length;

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
    const requestsBefore = requests();
    const res = await worker.fetch(
      new Request("https://worker.test/payments", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ booking, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, quoteReceipt: quote.quoteReceipt, amount: total, acceptedFinalAmountGbp: total, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${ORIGIN}/booking-confirmed/` }),
      }), env,
    );
    const body = (await res.json()) as Record<string, unknown>;
    // The payment step adds the airport's drop-off charge: the customer reviews that total and carries on.
    if (body.code === "fare_mismatch" && agreed === undefined) return pay(date, time, vehicle, quote, Number(body.serverAmountGbp));
    const opened = paymentPages - pagesBefore;
    const asked = requests() > requestsBefore;
    assert.ok(!(opened && asked), "a request never also opens a payment page");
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
    console.log(`\nAll quick block checks passed: ${inside} pickups inside a block, none booked automatically.`);
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = realFetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
