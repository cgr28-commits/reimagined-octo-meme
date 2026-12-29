/**
 * The payment step takes no payment when it cannot tell whether the owner is available (issue #1343, 27 Dec 2026:
 * the small version, workers/addresses/src/availability-known.ts).
 *
 * Runs the real quote and payment handlers, with the real payment lock, against an in-memory store
 * whose reads fail at every possible moment. Invented customers, stubbed payment, map and email
 * services: no network, no charge, no message.
 *
 *   npx tsx scripts/check-payment-availability-known.ts
 */
import assert from "node:assert/strict";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { TOO_SOON_BOOKING_CODE } from "../shared/booking-notice";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import { AVAILABILITY_UNKNOWN_BODY } from "../workers/addresses/src/availability-known";
import { saveA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-store";
import worker from "../workers/addresses/src/index";
import { REQUIRE_NEW_SHORT_NOTICE_CARD } from "../workers/addresses/src/strict-short-notice-admission";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { createPersonalQuote, getPersonalQuoteReservation } from "../workers/addresses/src/personal-quote-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { defaultSmartOpsState, getSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { isolatedPaymentCoordinator, isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const OWNER = "isolated-owner-key";
const HOME = { placeId: "test-home", address: "12 Example Street, Belfast BT4 1AA, UK", lat: 54.6063, lng: -5.8711 };
const customer = fictionalCustomer(0);
const UNKNOWN = AVAILABILITY_UNKNOWN_BODY.code;

const TIME_REFUSALS = ["smart_availability_unavailable", "owner_no_availability", UNKNOWN, TOO_SOON_BOOKING_CODE, "reservation_unavailable", "card_hold_not_started"];

type Outcome = "payment page" | "request" | "refused";
type Back = { date: string; time: string };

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

  let failing: (key: string) => boolean = () => false;
  let reads = 0;
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      reads += 1;
      if (failing(key)) throw new Error("isolated storage read failure");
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
    TRACKING_STORE: store, SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(), QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: ORIGIN, RESEND_API_KEY: "mock",
    BOOKING_TO_EMAIL: "owner@example.com", BOOKING_FROM_EMAIL: "bookings@example.com",
  } as never;

  let paymentPages = 0;
  /** What each payment page was opened for. */
  const charged: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "places.googleapis.com")
      return Response.json({ id: HOME.placeId, formattedAddress: HOME.address, displayName: { text: "12 Example Street" }, types: ["street_address"], location: { latitude: HOME.lat, longitude: HOME.lng }, addressComponents: [{ longText: "12", types: ["street_number"] }, { longText: "Example Street", types: ["route"] }, { longText: "BT4 1AA", types: ["postal_code"] }, { longText: "United Kingdom", shortText: "GB", types: ["country"] }] });
    if (url.pathname.includes("/route/v1/driving/")) return Response.json({ code: "Ok", routes: [{ distance: 32000, duration: 1800 }] });
    if (url.hostname === "api.sumup.com" && request.method === "POST") {
      const body = (await request.json()) as { amount: number; checkout_reference: string };
      paymentPages += 1;
      charged.push(body.amount);
      return Response.json({ id: `isolated-${paymentPages}`, checkout_reference: body.checkout_reference, hosted_checkout_url: "https://checkout.sumup.com/isolated", status: "PENDING", amount: body.amount }, { status: 201 });
    }
    if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      paymentPages += 1;
      charged.push(Number(form.get("line_items[0][price_data][unit_amount]")) / 100);
      return Response.json({ id: `cs_test_isolated${paymentPages}`, status: "open", expires_at: Number(form.get("expires_at")), client_reference_id: form.get("client_reference_id") ?? "", object: "checkout.session", created: Math.floor(now / 1000), payment_status: "unpaid", client_secret: "isolated_secret_fixture", currency: "gbp" });
    }
    if (url.hostname === "api.resend.com") {
      return Response.json({ id: "mock-email" });
    }
    throw new Error(`Unexpected external call ${request.method} ${url.origin}${url.pathname}`);
  }) as typeof fetch;

  const airport = SERVED_AIRPORTS.find((a) => a.code === "BFS")!;
  const requests = () => [...data.entries()].filter(([, v]) => v.includes('"SHORT_NOTICE_AWAITING_APPROVAL"')).length;

  /** A priced quote for that pickup, made before the block. */
  const quoteFor = async (date: string, time: string, vehicle: string, back?: Back) => {
    const res = await handleQuoteCalculateRequest(
      new Request("https://worker.test/quote/calculate", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ pickupAddress: HOME.address, dropoffAddress: airport.formattedAddress, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, returnJourney: Boolean(back), outboundDate: date, outboundTime: time, returnDate: back?.date ?? "", returnTime: back?.time ?? "", passengers: 1, suitcases: 1, vehicleType: vehicle }),
      }), ORIGIN, env,
    );
    const quote = (await res.json()) as Record<string, never> & { amount: number; journeyFareGbp: number; airportFixedCostsGbp: number; quoteReceipt: string; preserveBfsMinimumPence: never };
    assert.equal(res.status, 200, `quote ${date} ${time}: ${JSON.stringify(quote)}`);
    return quote;
  };

  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as never;
  const pay = async (date: string, time: string, vehicle: string, quote: Awaited<ReturnType<typeof quoteFor>>, agreed?: number, back?: Back): Promise<{ outcome: Outcome; code: string; status: number; error: string }> => {
    const total = agreed ?? composeWebsiteFareBreakdown({ journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, airportAccessChargeGbp: 0, returnJourney: Boolean(back), preserveFixedFarePence: quote.preserveBfsMinimumPence }).finalAmountPayableGbp;
    const booking = {
      estimatedPrice: `£${total.toFixed(2)}`, customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: airport.formattedAddress,
      tripLabel: "Airport drop-off", tripDate: date, tripTime: time, returnJourney: Boolean(back), returnDate: back?.date ?? "", returnTime: back?.time ?? "", returnFlightNumber: "", passengers: 1, suitcases: 1, vehicle, isAirportTrip: true, isFromAirport: false, airportCode: "BFS", termsAcceptedAt: new Date().toISOString(),
    };
    const pagesBefore = paymentPages;
    const requestsBefore = requests();
    const res = await worker.fetch(
      new Request("https://worker.test/payments", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ booking, pickupPlaceId: HOME.placeId, dropoffPlaceId: airport.placeId, quoteReceipt: quote.quoteReceipt, amount: total, acceptedFinalAmountGbp: total, journeyFareGbp: quote.journeyFareGbp, airportFixedCostsGbp: quote.airportFixedCostsGbp, description: "Isolated test", redirectUrl: `${ORIGIN}/booking-confirmed/` }),
      }), env, ctx,
    );
    await Promise.all(waiting.splice(0));
    const body = (await res.json()) as Record<string, unknown>;
    // The payment step adds the airport's drop-off charge: the customer reviews that total and carries on.
    if (body.code === "fare_mismatch" && agreed === undefined) return pay(date, time, vehicle, quote, Number(body.serverAmountGbp), back);
    const opened = paymentPages - pagesBefore;
    const asked = requests() > requestsBefore;
    // With Stripe a request also has its card hold: it still waits for his answer.
    const outcome: Outcome = asked ? "request" : opened ? "payment page" : "refused";
    const code = String(body.code ?? "");
    // Refused only because of the time. Any other reason (the price, the form) would prove nothing.
    if (outcome === "refused") assert.ok(TIME_REFUSALS.includes(code), `${date} ${time}: ${JSON.stringify(body)}`);
    return { outcome, code, status: res.status, error: String(body.error ?? "") };
  };

  // The waits between tries are not worth sitting through here.
  const realTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => (ms === 150 || ms === 350 ? (timers += 1) : 0, realTimeout(fn, Math.min(ms ?? 0, 1)))) as typeof setTimeout;
  const realWarn = console.warn;
  console.warn = () => undefined;

  const RULES = "smart-ops:state";
  const SETTINGS = "booking:settings";
  const DAY = "2027-02-10";
  const NEXT_DAY = "2027-02-11";
  const isRecord = (key: string) => key === RULES || key === SETTINGS;
  const isDiary = (key: string) => key.startsWith("booking:") && !isRecord(key);
  const owner = async (action: object, path = "/owner/smart-ops") => {
    const res = await worker.fetch(new Request(`https://worker.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": OWNER }, body: JSON.stringify(action) }), env, ctx);
    assert.equal(res.status, 200, await res.clone().text());
  };
  const STRIPE = { PAYMENT_PROVIDER: "stripe-test", STRIPE_SECRET_KEY: "sk_test_isolated_fixture_only", STRIPE_TEST_EMAILS: customer.email };
  const provider = (name: string) => {
    for (const key of Object.keys(STRIPE)) delete (env as Record<string, unknown>)[key];
    if (name === "Stripe") Object.assign(env as object, STRIPE);
  };

  type Block = "none" | "quick" | "saved";
  /** Closed the way he does it, on his dashboard: this day, or the day of the journey back. */
  const set = async (block: Block, day = DAY) => {
    failing = () => false;
    data.clear();
    (env as { QUOTE_LEAD_COORDINATOR: unknown }).QUOTE_LEAD_COORDINATOR = isolatedPaymentCoordinator(); // a new customer: no earlier payment
    const pricing = defaultOwnerPricingSettings();
    pricing.version = 2;
    data.set("owner:pricing-settings", JSON.stringify(pricing));
    data.set(RULES, JSON.stringify(defaultSmartOpsState()));
    data.set(SETTINGS, JSON.stringify({ unavailablePeriods: [], minimumBookingNoticeHours: 2, minimumShortNoticeLeadHours: 1 }));
    if (block === "quick") await owner({ action: "save_rule", rule: { kind: "full_day", date: day, enabled: true } });
    if (block === "saved") await owner({ action: "add", startLocal: `${day}T12:00`, endLocal: `${day}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
  };
  /** Reads number `from` to `from + count - 1` of these records fail. */
  const failReads = (from: number, count: number, which: (key: string) => boolean) => {
    let seen = 0;
    failing = (key) => {
      if (!which(key)) return false;
      seen += 1;
      return seen >= from && seen < from + count;
    };
    return () => seen;
  };
  let minute = 0;
  const nextTime = () => `${String(15 + (Math.floor(minute / 60) % 6)).padStart(2, "0")}:${String(minute++ % 60).padStart(2, "0")}`;

  try {
    now = RealDate.parse(`${DAY}T10:48:00Z`);
    const journeys = [["one way", undefined, DAY], ["return", { date: NEXT_DAY, time: "15:00" }, NEXT_DAY]] as const;

    console.log("\n=== Healthy bookings, and blocked times ===");
    for (const name of ["SumUp", "Stripe"])
      for (const [journey, back, day] of journeys)
        for (const block of ["none", "quick", "saved"] as const) {
          provider(name);
          await set(block, day);
          const time = nextTime();
          const quote = await quoteFor(DAY, time, SALOON_VEHICLE, back);
          const result = await pay(DAY, time, SALOON_VEHICLE, quote, undefined, back);
          const label = `${name}, ${journey}, ${block}: ${JSON.stringify(result)}`;
          assert.equal(result.outcome, block === "none" ? "payment page" : "refused", label);
          assert.notEqual(result.code, UNKNOWN, label);
          if (block === "none") {
            // The same price through a first failure, and with none: the drop-off charge is the only addition.
            const first = charged.at(-1)!;
            assert.ok(first >= quote.journeyFareGbp, label);
            await set(block, day);
            failReads(1, 1, isRecord);
            assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote, undefined, back)).outcome, "payment page", `${label}, after one failed read`);
            assert.equal(charged.at(-1), first, "the same price");
          }
        }
    console.log("OK  both providers, one way and return: free times are paid for at the same price, blocked times refused");

    console.log("\n=== Reads fail at every moment, for any length of time ===");
    let tried = 0;
    let unknown = 0;
    for (const name of ["SumUp", "Stripe"])
      for (const block of ["quick", "saved", "none"] as const) {
        provider(name);
        await set(block);
        let time = nextTime();
        const total = failReads(1, 0, isRecord);
        await pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE));
        const count0 = total();
        assert.ok(count0 >= 2);
        for (const which of [isRecord, (key: string) => key === RULES, (key: string) => key === SETTINGS, isDiary, () => true])
          for (let from = 1; from <= count0 + 2; from += 1)
            for (const count of [1, 2, 3, 6, Infinity]) {
              time = nextTime();
              await set(block);
              const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
              // Everything failing for good stops earlier, for reasons that are not about his availability.
              const everything = which("anything");
              failReads(from, everything ? Math.min(count, 2) : count, which);
              const pages = paymentPages;
              const result = await pay(DAY, time, SALOON_VEHICLE, quote);
              const label = `${name}, ${block}, reads ${from} to ${from + count - 1}: ${JSON.stringify(result)}`;
              if (block !== "none") assert.equal(result.outcome, "refused", label);
              else assert.ok(result.outcome === "payment page" || result.code === UNKNOWN, label);
              // One or two failures in a row are tried again and cost nobody a booking.
              if (block === "none" && count <= 2) assert.equal(result.outcome, "payment page", label);
              if (result.code === UNKNOWN) {
                unknown += 1;
                assert.equal(result.status, 409, "a definite answer: a 5xx reads as a payment that may have been taken");
                assert.equal(result.error, AVAILABILITY_UNKNOWN_BODY.error);
                assert.equal(paymentPages, pages, "no payment page or card hold was made");
                assert.equal(requests(), 0, "nor a request");
                // Storage is back: the same customer, same booking, is not locked out.
                failing = () => false;
                const again = await pay(DAY, time, SALOON_VEHICLE, quote);
                assert.equal(again.outcome, block === "none" ? "payment page" : "refused", `${label}; then again: ${JSON.stringify(again)}`);
                assert.notEqual(again.code, UNKNOWN);
              }
              tried += 1;
            }
      }
    assert.ok(unknown >= 20, `${unknown} refused as not known`);
    console.log(`OK  ${tried} payments: none through a block; ${unknown} asked to try again, and could`);
    provider("SumUp");

    console.log("\n=== Damaged and missing records ===");
    const rule = { id: "r", enabled: true, kind: "one_off", startLocal: `${DAY}T12:00`, endLocal: `${NEXT_DAY}T00:00` };
    const period = { id: "p", startLocal: `${DAY}T12:00`, endLocal: `${NEXT_DAY}T00:00`, mode: "no_availability" };
    const damaged: Array<[string, string]> = [
      ...["{not json", JSON.stringify({ ...defaultSmartOpsState(), rules: null }), JSON.stringify({ ...defaultSmartOpsState(), rules: {} }), JSON.stringify({ ...defaultSmartOpsState(), rules: [null] }), JSON.stringify({ ...defaultSmartOpsState(), rules: [{ ...rule, endLocal: "later" }] }), JSON.stringify({ ...defaultSmartOpsState(), exceptions: ["x"] })].map((text): [string, string] => [RULES, text]),
      ...["{not json", JSON.stringify({ unavailablePeriods: null }), JSON.stringify({ unavailablePeriods: "none" }), JSON.stringify({ unavailablePeriods: [{ ...period, endLocal: undefined }] })].map((text): [string, string] => [SETTINGS, text]),
    ];
    // Not a record at all (Dot's review of #1349): it loads as "nothing saved".
    for (const text of ['"text"', '""', "1", "0", "true", "false", "[]", `[${JSON.stringify(rule)}]`]) damaged.push([RULES, text], [SETTINGS, text]);
    for (const name of ["SumUp", "Stripe"])
      for (const [record, text] of damaged) {
        provider(name);
        const time = nextTime();
        await set("none");
        const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
        const good = data.get(record)!;
        data.set(record, text);
        const pages = paymentPages;
        const result = await pay(DAY, time, SALOON_VEHICLE, quote);
        assert.deepEqual([result.code, result.status, paymentPages, requests()], [UNKNOWN, 409, pages, 0], `${name} ${record} ${text}`);
        // Put right: the same customer, same booking, is not locked out.
        data.set(record, good);
        assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "payment page", `${name} ${record} ${text}, put right`);
      }
    provider("SumUp");
    // As before: a record from before these lists existed.
    for (const [record, text] of [[RULES, JSON.stringify({ config: defaultSmartOpsState().config })], [SETTINGS, JSON.stringify({ minimumBookingNoticeHours: 2 })]] as const) {
      const time = nextTime();
      await set("none");
      data.set(record, text);
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE))).outcome, "payment page", `${record} without its lists`);
    }
    for (const [record, saved] of [[RULES, { ...defaultSmartOpsState(), rules: [rule] }], [SETTINGS, { unavailablePeriods: [period], minimumBookingNoticeHours: 2 }]] as const) {
      const time = nextTime();
      await set("none");
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      data.set(record, JSON.stringify(saved));
      const result = await pay(DAY, time, SALOON_VEHICLE, quote);
      assert.ok(result.outcome === "refused" && result.code !== UNKNOWN, "the same entries undamaged: his block");
      // The limit of this change, on purpose: a record that is not there is taken as never saved, as before.
      data.delete(record);
      const later = nextTime();
      const defaultNotice = await pay(DAY, later, SALOON_VEHICLE, await quoteFor(DAY, later, SALOON_VEHICLE));
      if (record === RULES) assert.equal(defaultNotice.outcome, "payment page", "default availability still open");
      else if (REQUIRE_NEW_SHORT_NOTICE_CARD) assert.deepEqual([defaultNotice.outcome, defaultNotice.code], ["refused", "card_hold_not_started"],
        "default notice still applies, but SumUp-only time-based requests cannot reach owner unheld");
      else assert.equal(defaultNotice.outcome, "request", "compatibility build keeps the existing default-notice request");
    }
    console.log(`OK  ${damaged.length} kinds of damage refused; a missing record still counts as nothing saved (known limit)`);

    console.log("\n=== A confirmed booking, with the diary unreadable or empty ===");
    {
      provider("Stripe");
      let queue: Promise<unknown> = Promise.resolve();
      const held = new Map<string, unknown>();
      const ledger = new BookingReservations({
        storage: {
          list: async ({ prefix }: { prefix: string }) => new Map([...held].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
          get: async (k: string) => structuredClone(held.get(k)),
          put: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) held.set(k, structuredClone(v)); },
          delete: async (keys: string[]) => { for (const k of keys) held.delete(k); },
          getAlarm: async () => null, setAlarm: async () => {},
        },
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => { const next = queue.then(fn, fn); queue = next.catch(() => undefined); return next; },
      } as never, {});
      const RES = { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init: RequestInit) => ledger.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
      Object.assign(env as object, { BOOKING_RESERVATIONS: RES, BOOKING_RESERVATIONS_MODE: "enforce" });
      await set("none");
      assert.equal((await pay(DAY, "15:00", SALOON_VEHICLE, await quoteFor(DAY, "15:00", SALOON_VEHICLE))).outcome, "payment page");
      const [mine] = (await reservationLedger(RES).list(0, 9e15)).reservations.filter((x) => x.live);
      await reservationLedger(RES).confirm({ idempotencyKey: mine!.idempotencyKey, checkoutId: mine!.checkoutId, paymentReference: "MATNI-TEST-PAID", nowMs: now } as never);
      for (const [unreadable, code] of [[true, UNKNOWN], [false, "reservation_unavailable"]] as const) {
        await set("none");
        const quote = await quoteFor(DAY, "15:10", SALOON_VEHICLE);
        if (unreadable) failing = isDiary;
        const result = await pay(DAY, "15:10", SALOON_VEHICLE, quote);
        assert.deepEqual([result.outcome, result.code], ["refused", code]);
      }
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS;
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS_MODE;
      provider("SumUp");
    }
    console.log("OK  refused either way; the reservation ledger protects the time on its own");

    console.log("\n=== A clash he is asked about ===");
    {
      const taken = async () => {
        await set("none");
        await savePaidBookingRecord(store, { paymentReference: "MATNI-TEST-1", customerReference: "MATNI-TEST-1", checkoutId: "isolated-diary", amount: 50, currency: "GBP", status: "paid", paymentStatus: "paid", createdAt: `${DAY}T08:00:00.000Z`, customerName: fictionalCustomer(1).name, customerEmail: fictionalCustomer(1).email, mobileNumber: fictionalCustomer(1).mobile, pickupLabel: HOME.address, dropoffLabel: airport.formattedAddress, tripLabel: "Airport drop-off", tripDate: DAY, tripTime: "16:00", returnJourney: false, passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: true, isFromAirport: false, airportCode: "BFS" } as never);
      };
      await taken();
      let moments = 0;
      for (const name of ["SumUp", "Stripe"])
        for (const which of [isDiary, isRecord]) {
          provider(name);
          await taken();
          const total = failReads(1, 0, which);
          const usual = await pay(DAY, "16:10", SALOON_VEHICLE, await quoteFor(DAY, "16:10", SALOON_VEHICLE));
          assert.equal(usual.outcome, "request", JSON.stringify(usual));
          const count = total();
          for (let from = 1; from <= count; from += 1) {
            await taken();
            const quote = await quoteFor(DAY, "16:10", SALOON_VEHICLE);
            failReads(from, Infinity, which);
            const pages = paymentPages;
            const result = await pay(DAY, "16:10", SALOON_VEHICLE, quote);
            const label = `${name}, reads from ${from} fail: ${JSON.stringify(result)}`;
            assert.notEqual(result.outcome, "payment page", label);
            // "No payment has been taken" is only said when nothing at all was made.
            if (result.code === UNKNOWN) assert.deepEqual([paymentPages, requests(), result.status], [pages, 0, 409], label);
            moments += 1;
          }
        }
      provider("SumUp");
      console.log(`OK  ${moments} moments: never paid for without asking him`);
    }

    console.log("\n=== An accepted personal quote ===");
    {
      await set("quick");
      const booking = { estimatedPrice: "£80.00", customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: "4 Sample Avenue, Bangor BT20 3AA", tripLabel: "Private transfer", tripDate: DAY, tripTime: "18:00", returnJourney: false, passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: false, isFromAirport: false, termsAcceptedAt: new Date().toISOString() };
      await saveA2aQuoteRequest(store, { reference: "MATNI-AQ-TEST", paymentToken: "test-token", status: "QUOTE_APPROVED_AWAITING_PAYMENT", booking, createdAt: `${DAY}T09:00:00.000Z`, updatedAt: `${DAY}T09:00:00.000Z`, quotedPrice: 80, quoteApprovedAt: `${DAY}T10:00:00.000Z`, quoteValidityMinutes: 120, quoteExpiresAt: `${DAY}T12:00:00.000Z` } as never);
      failReads(1, Infinity, isRecord);
      const before = paymentPages;
      const res = await worker.fetch(new Request("https://worker.test/payments", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ a2aQuoteToken: "test-token", booking, description: "x", redirectUrl: `${ORIGIN}/booking-confirmed/` }) }), env, ctx);
      assert.deepEqual([((await res.json()) as { code?: string }).code, paymentPages], [UNKNOWN, before]);
    }
    for (const name of ["SumUp", "Stripe"]) {
      provider(name);
      await set("none");
      // A single-use personal quote, both ways: refused without using it up, then paid for with the same details.
      const made = await createPersonalQuote(store, { customerName: customer.name, agreedAmount: 80, singleUse: true, expiresOn: "2099-01-01", pickupLabel: HOME.address, dropoffLabel: "4 Sample Avenue, Bangor BT20 3AA" });
      const booking = { estimatedPrice: "£160.00", customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: "4 Sample Avenue, Bangor BT20 3AA", tripLabel: "Private transfer", tripDate: DAY, tripTime: "18:00", returnJourney: true, returnDate: NEXT_DAY, returnTime: "15:00", passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: false, isFromAirport: false, termsAcceptedAt: new Date().toISOString() };
      const send = async () => {
        const res = await worker.fetch(new Request("https://worker.test/payments", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ personalQuoteCode: made.code, amount: 160, booking, description: "x", redirectUrl: `${ORIGIN}/booking-confirmed/` }) }), env, ctx);
        await Promise.all(waiting.splice(0));
        return { status: res.status, body: (await res.json()) as { code?: string; paymentUrl?: string } };
      };
      const before = paymentPages;
      failReads(1, Infinity, isRecord);
      const refused = await send();
      assert.deepEqual([refused.status, refused.body.code, paymentPages, requests()], [409, UNKNOWN, before, 0], `${name}: ${JSON.stringify(refused)}`);
      assert.equal(await getPersonalQuoteReservation(store, made.code), null, "the quote is not marked as being paid for");
      failing = () => false;
      const again = await send();
      assert.ok(again.status === 200 && again.body.paymentUrl && paymentPages === before + 1, `${name}: ${JSON.stringify(again)}`);
    }
    provider("SumUp");
    console.log("OK  refused in the same way; a single-use personal quote (both ways) is not used up, and can be paid for next time");

    console.log("\n=== Nothing else changes ===");
    {
      const time = nextTime();
      await set("none");
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      const from = reads;
      const waits = timers;
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "payment page");
      console.log(`    a healthy payment: ${reads - from} reads, ${timers - waits} waits of the new kind`);
      assert.equal(timers, waits, "no waiting when nothing fails");
      // Outside the payment step the owner's settings load as before, damaged or not.
      data.set(RULES, "{}");
      assert.deepEqual((await getSmartOpsState(store)).rules, []);
      failing = isRecord;
      assert.ok((await quoteFor(DAY, time, SALOON_VEHICLE)).amount > 0, "prices still show");
    }
    console.log("OK  same reads, no waits, prices still show");
  } finally {
    globalThis.fetch = realFetch;
    globalThis.Date = RealDate;
    globalThis.setTimeout = realTimeout;
    console.warn = realWarn;
  }
  console.log("\nAll payment availability checks passed.");
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
