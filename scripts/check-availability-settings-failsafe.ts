/**
 * The owner's availability cannot be read: no booking may get through a time he has closed
 * (owner request, 26 Dec 2026; proposal in issue #1343, part 1).
 *
 * Runs the real quote and payment handlers, with the real payment lock, against an in-memory store
 * whose reads fail at every possible moment. Invented customers, stubbed payment, map and email
 * services: no network, no charge, no message.
 *
 *   npx tsx scripts/check-availability-settings-failsafe.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { TOO_SOON_BOOKING_CODE } from "../shared/booking-notice";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { SALOON_VEHICLE } from "../src/lib/vehicle-selection";
import {
  AVAILABILITY_UNCHECKED_CODE,
  AVAILABILITY_UNCHECKED_MESSAGE,
  keepAvailabilityCopy,
  readAvailabilityRecord,
  reportAvailabilityProblems,
} from "../workers/addresses/src/availability-settings-read";
import { getBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { saveA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-store";
import { checkWhatsAppAvailability } from "../workers/addresses/src/whatsapp-handlers";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const OWNER = "isolated-owner-key";
const HOME = { placeId: "test-home", address: "12 Example Street, Belfast BT4 1AA, UK", lat: 54.6063, lng: -5.8711 };
const customer = fictionalCustomer(0);

const TIME_REFUSALS = ["smart_availability_unavailable", "owner_no_availability", AVAILABILITY_UNCHECKED_CODE, TOO_SOON_BOOKING_CODE];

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

  let failing: (key: string) => boolean = () => false;
  let failPut: (key: string) => boolean = () => false;
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      if (failing(key)) throw new Error("isolated storage read failure");
      const raw = data.get(key) ?? null;
      return raw !== null && (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      if (failPut(key)) throw new Error("isolated storage write failure");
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
    TRACKING_STORE: store, QUOTE_LEAD_COORDINATOR: isolatedPaymentCoordinator(), OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
    QUOTE_RECEIPT_SECRET: "isolated-receipt-secret", PUBLIC_SITE_ORIGIN: ORIGIN, RESEND_API_KEY: "mock",
    BOOKING_TO_EMAIL: "owner@example.com", BOOKING_FROM_EMAIL: "bookings@example.com",
  } as never;

  let paymentPages = 0;
  const emails: Array<{ to: string; subject: string; text: string; key: string }> = [];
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
    if (url.hostname === "api.resend.com") {
      const mail = (await request.json()) as { to: string | string[]; subject: string; text: string };
      emails.push({ to: String(mail.to), subject: mail.subject, text: mail.text, key: request.headers.get("Idempotency-Key") ?? "" });
      return Response.json({ id: "mock-email" });
    }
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

  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as never;
  const pay = async (date: string, time: string, vehicle: string, quote: Awaited<ReturnType<typeof quoteFor>>, agreed?: number): Promise<{ outcome: Outcome; code: string; status: number; error: string }> => {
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
      }), env, ctx,
    );
    await Promise.all(waiting.splice(0));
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
    return { outcome, code, status: res.status, error: String(body.error ?? "") };
  };

  // The waits between tries are not worth sitting through here.
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realTimeout(fn, Math.min(ms ?? 0, 1))) as typeof setTimeout;
  const realWarn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));

  const RULES = "smart-ops:state";
  const SETTINGS = "booking:settings";
  const COPY: Record<string, string> = { [RULES]: "availability-copy:smart-ops", [SETTINGS]: "availability-copy:booking-settings" };
  const DAY = "2027-02-10";
  const isRecord = (key: string) => key === RULES || key === SETTINGS;
  const isAny = (key: string) => isRecord(key) || Object.values(COPY).includes(key);

  type Block = "none" | "quick" | "saved";
  const set = async (block: Block) => {
    failing = () => false;
    failPut = () => false;
    data.clear();
    (env as { QUOTE_LEAD_COORDINATOR: unknown }).QUOTE_LEAD_COORDINATOR = isolatedPaymentCoordinator(); // a new customer: no earlier payment
    const pricing = defaultOwnerPricingSettings();
    pricing.version = 2;
    data.set("owner:pricing-settings", JSON.stringify(pricing));
    // Saved the way the dashboard saves, so the second copies exist.
    await saveSmartOpsState(store, await getSmartOpsState(store));
    const settings = { unavailablePeriods: block === "saved" ? [{ id: "p", startLocal: `${DAY}T12:00`, endLocal: "2027-02-11T00:00", mode: "no_availability", createdAt: "2027-02-01T09:00:00.000Z", updatedAt: "2027-02-01T09:00:00.000Z" }] : [], minimumBookingNoticeHours: 2, minimumShortNoticeLeadHours: 1 };
    data.set(SETTINGS, JSON.stringify(settings));
    data.set(COPY[SETTINGS]!, JSON.stringify(settings));
    if (block === "quick") {
      const res = await worker.fetch(new Request("https://worker.test/owner/smart-ops", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": OWNER }, body: JSON.stringify({ action: "quick_block", kind: "rest_of_today" }) }), env);
      assert.equal(res.status, 200);
    }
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

    console.log("\n=== Reads fail at every moment, for any length of time ===");
    let tried = 0;
    let unchecked = 0;
    for (const block of ["quick", "saved", "none"] as const) {
      await set(block);
      let time = nextTime();
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      const total = failReads(1, 0, isAny);
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, block === "none" ? "payment page" : "refused", `${block}: storage working`);
      const reads = total();
      assert.ok(reads >= 2, `${reads} reads`);
      for (const which of [isAny, isRecord, (key: string) => key === RULES || key === COPY[RULES], (key: string) => key === SETTINGS || key === COPY[SETTINGS]])
        for (let from = 1; from <= reads + 2; from += 1)
          for (const count of [1, 2, 3, 4, 6, 9, Infinity]) {
            time = nextTime();
            await set(block);
            const priced = await quoteFor(DAY, time, SALOON_VEHICLE);
            failReads(from, count, which);
            const result = await pay(DAY, time, SALOON_VEHICLE, priced);
            const label = `${block}, reads ${from} to ${from + count - 1} fail: ${JSON.stringify(result)}`;
            if (block !== "none") assert.equal(result.outcome, "refused", label);
            else assert.ok(result.outcome === "payment page" || result.code === AVAILABILITY_UNCHECKED_CODE, label);
            if (result.code === AVAILABILITY_UNCHECKED_CODE) {
              unchecked += 1;
              assert.equal(result.status, 409, "a definite answer: a 5xx reads as a payment that may have been taken");
              assert.equal(result.error, AVAILABILITY_UNCHECKED_MESSAGE);
              // Storage is back: the same customer, same booking, tries again and is not locked out.
              failing = () => false;
              const again = await pay(DAY, time, SALOON_VEHICLE, priced);
              assert.equal(again.outcome, block === "none" ? "payment page" : "refused", `${label}; then again: ${JSON.stringify(again)}`);
              if (block !== "none") assert.notEqual(again.code, AVAILABILITY_UNCHECKED_CODE);
            }
            tried += 1;
          }
    }
    assert.ok(unchecked >= 20, `${unchecked} refused as unchecked`);
    console.log(`OK  ${tried} payments: none got through a block; ${unchecked} asked to try again, and could`);

    console.log("\n=== A short hiccup costs nobody a booking ===");
    for (const count of [1, 2]) {
      const time = nextTime();
      await set("none");
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      failReads(1, count, isAny);
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "payment page", `${count} failed reads`);
    }
    console.log("OK  one or two failed reads are retried and the booking goes ahead");

    console.log("\n=== A record is missing ===");
    for (const [block, record] of [["quick", RULES], ["saved", SETTINGS]] as const) {
      const time = nextTime();
      await set(block);
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      data.delete(record);
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "refused", `${record} missing: the copy still blocks`);
      data.set(record, "{not json");
      assert.equal((await pay(DAY, nextTime(), SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE))).outcome, "refused", `${record} damaged: the copy still blocks`);
      data.delete(record);
      await keepAvailabilityCopy(store, record);
      assert.equal(data.get(record), data.get(COPY[record]!), "opening the dashboard puts it back");
      data.delete(COPY[record]!);
      await keepAvailabilityCopy(store, record);
      assert.equal(data.get(COPY[record]!), data.get(record), "and makes the first copy of an older record");
      const dated = (at: string) => JSON.stringify({ ...JSON.parse(data.get(record)!), updatedAt: at });
      const [older, newer] = [dated("2027-02-10T10:00:00.000Z"), dated("2027-02-10T10:30:00.000Z")];
      data.set(record, newer);
      data.set(COPY[record]!, older);
      await keepAvailabilityCopy(store, record);
      assert.equal(data.get(COPY[record]!), newer, "a copy that fell behind is brought up to date");
      data.set(record, older);
      await keepAvailabilityCopy(store, record);
      assert.equal(data.get(COPY[record]!), newer, "a newer copy is never replaced by an old answer");
    }
    data.clear();
    assert.equal(await readAvailabilityRecord(store, RULES), null, "never saved: no blocks, as before");
    assert.deepEqual((await getSmartOpsState(store)).rules, []);
    assert.deepEqual((await getBookingSettings(store)).unavailablePeriods, []);
    console.log("OK  the copy is used; a new installation with nothing saved works as before");

    console.log("\n=== Saving ===");
    for (const broken of [RULES, COPY[RULES]!]) {
      await set("none");
      failPut = (key) => key === broken;
      const saved = await worker.fetch(new Request("https://worker.test/owner/smart-ops", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": OWNER }, body: JSON.stringify({ action: "quick_block", kind: "rest_of_today" }) }), env).then((res) => res.ok, () => false);
      assert.equal(saved, false, `${broken} cannot be written: he is told`);
      failPut = () => false;
      if (broken === COPY[RULES]) assert.equal((await getSmartOpsState(store)).rules.length, 0, "nothing half saved");
    }
    await set("quick");
    assert.equal(data.get(RULES), data.get(COPY[RULES]!), "the copy is the same as the record");
    console.log("OK  the copy is written first, and a failed save is never reported as saved");

    console.log("\n=== The diary cannot be read ===");
    {
      const time = nextTime();
      await set("quick");
      const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
      const list = (store as unknown as { list: unknown }).list;
      (store as unknown as { list: unknown }).list = async () => { throw new Error("isolated storage read failure"); };
      failing = (key) => /^booking:(trip|ref|day)/.test(key);
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "refused");
      (store as unknown as { list: unknown }).list = list;
    }
    console.log("OK  his blocks still apply");

    console.log("\n=== Personalised quotes and WhatsApp ===");
    {
      await set("quick");
      const booking = { estimatedPrice: "£80.00", customerName: customer.name, customerEmail: customer.email, mobileNumber: customer.mobile, pickupLabel: HOME.address, dropoffLabel: "4 Sample Avenue, Bangor BT20 3AA", tripLabel: "Private transfer", tripDate: DAY, tripTime: "18:00", returnJourney: false, passengers: 1, suitcases: 1, vehicle: SALOON_VEHICLE, isAirportTrip: false, isFromAirport: false, termsAcceptedAt: new Date().toISOString() };
      await saveA2aQuoteRequest(store, { reference: "MATNI-AQ-TEST", paymentToken: "test-token", status: "QUOTE_APPROVED_AWAITING_PAYMENT", booking, createdAt: `${DAY}T09:00:00.000Z`, updatedAt: `${DAY}T09:00:00.000Z`, quotedPrice: 80, quoteApprovedAt: `${DAY}T10:00:00.000Z`, quoteValidityMinutes: 120, quoteExpiresAt: `${DAY}T12:00:00.000Z` } as never);
      failReads(1, Infinity, isAny);
      const before = paymentPages;
      const res = await worker.fetch(new Request("https://worker.test/payments", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ a2aQuoteToken: "test-token", booking, description: "x", redirectUrl: `${ORIGIN}/booking-confirmed/` }) }), env, ctx);
      assert.equal(((await res.json()) as { code?: string }).code, AVAILABILITY_UNCHECKED_CODE);
      assert.equal(paymentPages, before);
      const draft = { pickupAddress: HOME.address, dropoffAddress: airport.formattedAddress, airportCode: "BFS", fromAirport: false, outboundDate: DAY, outboundTime: "18:00", passengers: 1, suitcases: 1 } as never;
      const chat = await checkWhatsAppAvailability(draft, store, new Date());
      assert.equal(chat.ok, false);
      assert.match(chat.ok ? "" : chat.text, /can't check our availability just now/);
      failing = () => false;
      const chatBlocked = await checkWhatsAppAvailability(draft, store, new Date());
      assert.equal(chatBlocked.ok, false);
      await set("none");
      assert.equal((await checkWhatsAppAvailability(draft, store, new Date())).ok, true);
    }
    const offers = readFileSync("workers/addresses/src/smart-journey-offers.ts", "utf8");
    assert.match(offers, /!gate\.blocked && !gate\.unchecked &&/, "Smart Journey offers nothing it could not check");
    console.log("OK  neither gets through; no quote goes out on WhatsApp for a time that was not checked");

    console.log("\n=== The quote page ===");
    {
      await set("none");
      failReads(1, Infinity, (key) => key === RULES || key === COPY[RULES]);
      const quote = await quoteFor(DAY, nextTime(), SALOON_VEHICLE);
      assert.ok(Number(quote.amount) > 0);
    }
    console.log("OK  prices still show");

    console.log("\n=== The alert ===");
    {
      const alerts = () => emails.filter((mail) => /check your availability|second copy/.test(mail.subject));
      assert.deepEqual([...new Set(alerts().map((mail) => mail.subject))].sort(), ["Online booking could not check your availability", "Your availability was read from the second copy"]);
      assert.equal(alerts().length, 2, "once each, for hundreds of failures in one hour");
      for (const mail of alerts()) {
        assert.equal(mail.to, "bookings@myairporttaxini.co.uk");
        assert.match(mail.key, /^availability-settings-(unreadable|copy_used):2027-02-10T10/);
        for (const detail of [customer.name, customer.email, customer.mobile, HOME.address]) assert.ok(!`${mail.subject} ${mail.text}`.includes(detail), "no customer details");
      }
      assert.ok(warned.some((line) => line.includes('"availability_settings_read"')), "logged");
      assert.ok(!warned.some((line) => line.includes(customer.email) || line.includes(customer.name)), "no customer details in the log");
      now += 3_600_000;
      failReads(1, Infinity, isAny);
      await readAvailabilityRecord(store, RULES).catch(() => undefined);
      await reportAvailabilityProblems(env);
      assert.equal(alerts().length, 3, "and again in the next hour");
    }
    console.log("OK  logged every time, emailed at most once an hour");
    console.log("\nAll availability settings checks passed.");
  } finally {
    globalThis.Date = RealDate;
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    console.warn = realWarn;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
