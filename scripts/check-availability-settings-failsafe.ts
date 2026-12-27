/**
 * The owner's availability cannot be read: no booking may get through a time he has closed
 * (owner request, 26 Dec 2026; proposal in issue #1343, part 1).
 *
 * Runs the real quote and payment handlers, with the real payment lock, the real availability record and the
 * real reservation ledger, against an in-memory store that fails, forgets, or answers with old or damaged
 * records (Dot's review of #1346, 27 Dec 2026). Invented customers, stubbed payment, map and email services:
 * no network, no charge, no message.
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
  connectAvailabilityAuthority,
  keepAvailabilityMirror,
  readAvailabilityRecord,
  reportAvailabilityProblems,
} from "../workers/addresses/src/availability-settings-read";
import { defaultBookingSettings, getBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { saveA2aQuoteRequest } from "../workers/addresses/src/a2a-quote-store";
import { checkWhatsAppAvailability } from "../workers/addresses/src/whatsapp-handlers";
import worker from "../workers/addresses/src/index";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { AWAY_MS, SETTLE_MS } from "../workers/addresses/src/availability-authority";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { defaultSmartOpsState, getSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { isolatedPaymentCoordinator } from "./fixtures/payment-coordinator";

const ORIGIN = "https://www.myairporttaxini.co.uk";
const OWNER = "isolated-owner-key";
const HOME = { placeId: "test-home", address: "12 Example Street, Belfast BT4 1AA, UK", lat: 54.6063, lng: -5.8711 };
const customer = fictionalCustomer(0);

const TIME_REFUSALS = ["smart_availability_unavailable", "owner_no_availability", AVAILABILITY_UNCHECKED_CODE, TOO_SOON_BOOKING_CODE, "reservation_unavailable"];

type Outcome = "payment page" | "request" | "refused";
type Back = { date: string; time: string };
/** Stands for the availability record inside the coordinator, among the names of the stored records. */
const RECORD = "the record";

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
  /** The mirror goes on answering with these (undefined: forgotten), whatever is saved: old answers. */
  const stale = new Map<string, string | undefined>();
  const data = new Map<string, string>();
  const store = {
    async get(key: string, type?: string | { type?: string }) {
      if (failing(key)) throw new Error("isolated storage read failure");
      const raw = (stale.has(key) ? stale.get(key) : data.get(key)) ?? null;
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
  /** The real coordinator, whose availability record can be made unreachable. */
  const coordinator = () => {
    const real = isolatedPaymentCoordinator({ realAvailability: true });
    return {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (input: string, init?: RequestInit) => {
          if (id === "availability-settings" && failing(RECORD)) throw new Error("isolated coordinator failure");
          return (real.get(id as never) as unknown as { fetch: typeof fetch }).fetch(input, init);
        },
      }),
    } as unknown as DurableObjectNamespace;
  };
  const env = {
    TRACKING_STORE: store, QUOTE_LEAD_COORDINATOR: coordinator(), OWNER_ACCESS_KEY: OWNER, GOOGLE_PLACES_API_KEY: "mock", SUMUP_API_KEY: "mock", SUMUP_MERCHANT_CODE: "mock",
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
    if (url.hostname === "api.stripe.com" && request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const form = new URLSearchParams(await request.text());
      paymentPages += 1;
      return Response.json({ id: `cs_test_isolated${paymentPages}`, status: "open", expires_at: Number(form.get("expires_at")), client_reference_id: form.get("client_reference_id") ?? "", object: "checkout.session", created: Math.floor(now / 1000), payment_status: "unpaid", client_secret: "isolated_secret_fixture", currency: "gbp" });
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
  const DAY = "2027-02-10";
  const isRecord = (key: string) => key === RULES || key === SETTINGS;
  const isAny = (key: string) => isRecord(key) || key === RECORD;
  const NEXT_DAY = "2027-02-11";
  const T0 = RealDate.parse(`${DAY}T10:48:00Z`);

  const owner = async (action: object, path = "/owner/smart-ops") =>
    worker.fetch(new Request(`https://worker.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": OWNER }, body: JSON.stringify(action) }), env, ctx);
  const rulesRecord = (updatedAt: string, rules: object[] = []) => JSON.stringify({ ...defaultSmartOpsState(), rules, updatedAt });
  const settingsRecord = (updatedAt: string, unavailablePeriods: object[] = []) =>
    JSON.stringify({ ...defaultBookingSettings(), unavailablePeriods, minimumBookingNoticeHours: 2, minimumShortNoticeLeadHours: 1, updatedAt });
  const openRecord = (record: string, updatedAt: string) => (record === RULES ? rulesRecord(updatedAt) : settingsRecord(updatedAt));
  const BEFORE = `${DAY}T09:00:00.000Z`;
  /** Both records known and settled, as in the live system. */
  const settle = async () => {
    for (const record of [RULES, SETTINGS] as const) await readAvailabilityRecord(store, record, "latest");
    now += SETTLE_MS;
    for (const record of [RULES, SETTINGS] as const) assert.ok(await readAvailabilityRecord(store, record), `${record} settled`);
  };
  const forgetRecord = () => {
    (env as { QUOTE_LEAD_COORDINATOR: unknown }).QUOTE_LEAD_COORDINATOR = coordinator();
    connectAvailabilityAuthority(env);
  };

  /** "-next": the day after, for the journey back. */
  type Block = "none" | "quick" | "saved" | "quick-next" | "saved-next";
  const set = async (block: Block) => {
    failing = () => false;
    failPut = () => false;
    data.clear();
    stale.clear();
    now = T0 - SETTLE_MS;
    forgetRecord(); // and a new customer: no earlier payment
    const pricing = defaultOwnerPricingSettings();
    pricing.version = 2;
    data.set("owner:pricing-settings", JSON.stringify(pricing));
    data.set(RULES, rulesRecord(BEFORE));
    data.set(SETTINGS, settingsRecord(BEFORE));
    await settle();
    assert.equal(now, T0);
    // Closed the way he does it, on his dashboard.
    if (block === "quick") assert.equal((await owner({ action: "quick_block", kind: "rest_of_today" })).status, 200);
    if (block === "quick-next") assert.equal((await owner({ action: "save_rule", rule: { kind: "full_day", date: NEXT_DAY, enabled: true } })).status, 200);
    if (block === "saved" || block === "saved-next") {
      const day = block === "saved" ? DAY : NEXT_DAY;
      const res = await owner({ action: "add", startLocal: `${day}T12:00`, endLocal: `${day}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
      assert.equal(res.status, 200, await res.clone().text());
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
      for (const which of [isAny, isRecord, (key: string) => key === RECORD])
        for (let from = 1; from <= reads + 2; from += 1)
          for (const count of [1, 2, 3, 4, 6, 9, Infinity]) {
            time = nextTime();
            await set(block);
            const priced = await quoteFor(DAY, time, SALOON_VEHICLE);
            failReads(from, count, which);
            const result = await pay(DAY, time, SALOON_VEHICLE, priced);
            const label = `${block}, reads ${from} to ${from + count - 1} fail: ${JSON.stringify(result)}`;
            if (block !== "none") assert.equal(result.outcome, "refused", label);
            else assert.ok(result.outcome === "payment page" || (which !== isRecord && result.code === AVAILABILITY_UNCHECKED_CODE), label);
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

    console.log("\n=== The stored records are missing, damaged or old: every kind of block, journey and payment provider ===");
    const providers: Record<string, object> = { SumUp: {}, Stripe: { PAYMENT_PROVIDER: "stripe-test", STRIPE_SECRET_KEY: "sk_test_isolated_fixture_only", STRIPE_TEST_EMAILS: customer.email } };
    const useProvider = (name: string) => {
      for (const key of Object.keys(providers.Stripe!)) delete (env as Record<string, unknown>)[key];
      Object.assign(env as object, providers[name]);
    };
    const recordOf = (block: Block) => (block.startsWith("quick") ? RULES : SETTINGS);
    const OLD = `${DAY}T08:00:00.000Z`;
    /** What the ordinary store answers. `expected`: the block still applies, or nothing is known. */
    const faults: Array<[string, "blocked" | "unchecked", (record: string) => void]> = [
      ["both records empty", "blocked", () => { stale.set(RULES, undefined); stale.set(SETTINGS, undefined); }],
      ["valid JSON {}", "blocked", (record) => stale.set(record, "{}")],
      ["not JSON", "blocked", (record) => stale.set(record, "{not json")],
      ["an old open record", "blocked", (record) => stale.set(record, openRecord(record, OLD))],
      ["both old and open", "blocked", () => { stale.set(RULES, openRecord(RULES, OLD)); stale.set(SETTINGS, openRecord(SETTINGS, OLD)); }],
      ["the record itself unreachable, the store old and open", "unchecked", (record) => { stale.set(record, openRecord(record, OLD)); failing = (key) => key === RECORD; }],
      ["the record itself lost, the store empty", "unchecked", () => { stale.set(RULES, undefined); stale.set(SETTINGS, undefined); forgetRecord(); }],
      ["the record itself lost, the store {}", "unchecked", (record) => { stale.set(record, "{}"); forgetRecord(); }],
      ["the record itself lost, the store old and open", "unchecked", (record) => { stale.set(record, openRecord(record, OLD)); forgetRecord(); }],
    ];
    let cases = 0;
    for (const provider of Object.keys(providers)) {
      useProvider(provider);
      for (const back of [false, true])
        for (const block of (back ? ["quick-next", "saved-next"] : ["quick", "saved"]) as Block[]) {
          const time = back ? "15:00" : nextTime();
          const home = back ? { date: NEXT_DAY, time: "15:00" } : undefined;
          // The same journey is bookable when nothing is closed: the refusals below are because of the block.
          await set("none");
          const free = await pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE, home), undefined, home);
          assert.equal(free.outcome, "payment page", `${provider} ${block}: nothing closed ${JSON.stringify(free)}`);
          for (const [name, expected, fault] of faults) {
            await set(block);
            const quote = await quoteFor(DAY, time, SALOON_VEHICLE, home);
            fault(recordOf(block));
            const result = await pay(DAY, time, SALOON_VEHICLE, quote, undefined, home);
            const label = `${provider}, ${block}, ${name}: ${JSON.stringify(result)}`;
            assert.equal(result.outcome, "refused", label);
            assert.equal(result.status, 409, label);
            assert.equal(result.code === AVAILABILITY_UNCHECKED_CODE, expected === "unchecked", label);
            cases += 1;
          }
        }
    }
    useProvider("SumUp");
    console.log(`OK  ${cases} payments, no payment page and no request: the block applies, or the customer is asked to try again`);

    console.log("\n=== Damaged entries that still load ===");
    {
      const rule = { id: "r", enabled: true, kind: "one_off", startLocal: `${DAY}T12:00`, endLocal: `${NEXT_DAY}T00:00`, createdAt: BEFORE, updatedAt: BEFORE };
      const period = { id: "p", startLocal: `${DAY}T12:00`, endLocal: `${NEXT_DAY}T00:00`, mode: "no_availability", createdAt: BEFORE, updatedAt: BEFORE };
      const rules = (over: object) => JSON.stringify({ ...JSON.parse(rulesRecord(BEFORE)), ...over });
      const settings = (over: object) => JSON.stringify({ ...JSON.parse(settingsRecord(BEFORE)), ...over });
      const damaged: Array<[string, string]> = [
        ...[
          { rules: undefined }, { rules: {} }, { rules: null }, { rules: [null] }, { rules: ["r"] }, { exceptions: undefined }, { exceptions: [{ id: "e" }] }, { config: undefined }, { config: {} }, { updatedAt: undefined }, { updatedAt: "soon" },
          ...[{ endLocal: undefined }, { endLocal: "later" }, { startLocal: `${NEXT_DAY}T12:00` }, { kind: "sometimes" }, { kind: undefined }, { enabled: undefined }, { enabled: "no" }, { id: undefined }, { kind: "recurring", weekdays: [1, 9], startTime: "09:00", endTime: "17:00" }, { kind: "recurring", weekdays: [1], startTime: "9 am", endTime: "17:00" }, { kind: "full_day" }].map((over) => ({ rules: [{ ...rule, ...over }] })),
          { rules: [rule, rule] },
        ].map((over): [string, string] => [RULES, rules(over)]),
        ...[
          { unavailablePeriods: undefined }, { unavailablePeriods: {} }, { unavailablePeriods: [null] }, { minimumBookingNoticeHours: undefined }, { minimumBookingNoticeHours: "2" }, { updatedAt: undefined },
          ...[{ endLocal: undefined }, { startLocal: "" }, { endLocal: `${DAY}T11:00` }, { mode: "maybe" }, { resource: "bus" }, { id: undefined }].map((over) => ({ unavailablePeriods: [{ ...period, ...over }] })),
          { unavailablePeriods: [period, period] },
        ].map((over): [string, string] => [SETTINGS, settings(over)]),
      ];
      for (const [record, text] of damaged) {
        const time = nextTime();
        await set("none");
        const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
        // Nothing else is known: the first release, with this in the store. It never becomes the record.
        forgetRecord();
        stale.set(record, text);
        for (let minutes = 0; minutes < 3; minutes += 1) {
          const result = await pay(DAY, time, SALOON_VEHICLE, quote);
          assert.equal(result.code, AVAILABILITY_UNCHECKED_CODE, `${text}: ${JSON.stringify(result)}`);
          now += SETTLE_MS;
        }
      }
      // The same records, undamaged, do their work.
      await set("none");
      forgetRecord();
      stale.set(RULES, rules({ rules: [rule] }));
      stale.set(SETTINGS, settings({ unavailablePeriods: [period] }));
      await settle();
      console.log(`OK  ${damaged.length} kinds of damage: none is taken as "nothing closed"`);
    }

    console.log("\n=== Rollback, first release and restored availability ===");
    {
      const attempt = async () => {
        const time = nextTime();
        return pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE));
      };
      const unchecked = async (why: string) => assert.equal((await attempt()).code, AVAILABILITY_UNCHECKED_CODE, why);
      const blocked = async (why: string) => { const r = await attempt(); assert.ok(r.outcome === "refused" && r.code !== AVAILABILITY_UNCHECKED_CODE, `${why}: ${JSON.stringify(r)}`); };
      const open = async (why: string) => { const r = await attempt(); assert.equal(r.outcome, "payment page", `${why}: ${JSON.stringify(r)}`); };
      const blockOf = (record: string, updatedAt: string) =>
        record === RULES ? rulesRecord(updatedAt, [{ id: "r", enabled: true, kind: "one_off", startLocal: `${DAY}T10:00`, endLocal: `${NEXT_DAY}T00:00`, createdAt: updatedAt, updatedAt }])
          : settingsRecord(updatedAt, [{ id: "p", startLocal: `${DAY}T10:00`, endLocal: `${NEXT_DAY}T00:00`, mode: "no_availability", createdAt: updatedAt, updatedAt }]);
      const at = (ms: number) => new Date(now + ms).toISOString();
      for (const record of [RULES, SETTINGS] as const) {
        // First release: he closed the time a moment before, and the store still answers with the old record.
        await set("none");
        forgetRecord();
        data.set(record, blockOf(record, at(-5_000)));
        stale.set(record, openRecord(record, OLD));
        await unchecked("the first look proves nothing");
        now += 60_000;
        await unchecked("nor a minute later");
        stale.clear();
        await unchecked("the newer record appears: the wait starts again");
        now += SETTLE_MS - 1_000;
        await unchecked("not yet");
        now += 1_000;
        await blocked("then it is the record");

        // Rolled back; he closed the time with the older version, which writes the store alone; released again.
        await set("none");
        data.set(record, blockOf(record, at(30_000)));
        now += 60_000;
        await unchecked("a newer record from elsewhere is not ignored");
        now += SETTLE_MS;
        await blocked("and applies");

        // The same, but the store still answers with the record from before the rollback.
        await set("none");
        const before = data.get(record)!;
        now += AWAY_MS + 60_000;
        data.set(record, blockOf(record, at(-10_000)));
        stale.set(record, before);
        await unchecked("back after a rollback: an unchanged record is not proof");
        now += 60_000;
        stale.clear();
        await unchecked("the newer one appears");
        now += SETTLE_MS;
        await blocked("and applies");

        // Rolled back; he opened up again with the older version. The old block does not stay.
        await set(record === RULES ? "quick" : "saved");
        await blocked("closed");
        data.set(record, openRecord(record, at(30_000)));
        now += 60_000;
        await unchecked("not yet known");
        now += SETTLE_MS;
        await open("available again");
        assert.equal((await readAvailabilityRecord(store, record) as { updatedAt: string }).updatedAt, JSON.parse(data.get(record)!).updatedAt);
      }
      // He makes himself available on the dashboard: bookable at once, though the store still shows the old block.
      await set("quick");
      stale.set(RULES, data.get(RULES));
      assert.equal((await owner({ action: "available_now" })).status, 200);
      await open("available again at once");
      // The five-minute job keeps the record from being taken as unattended.
      await set("none");
      for (let run = 0; run < 6; run += 1) {
        now += 300_000;
        await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx);
        await Promise.allSettled(waiting.splice(0));
      }
      await open("after half an hour with no visitors");
      // While settling he is told to wait: a save then could undo a change that has not appeared yet.
      forgetRecord();
      const early = await owner({ action: "quick_block", kind: "rest_of_today" });
      assert.equal(early.status, 503);
      assert.match(((await early.json()) as { error: string }).error, /try again in two minutes/);
      // Everything lost: his own save sets it up again.
      await set("none");
      data.delete(RULES);
      forgetRecord();
      await readAvailabilityRecord(store, SETTINGS, "latest");
      now += SETTLE_MS;
      await unchecked("rules lost");
      assert.equal((await owner({ action: "quick_block", kind: "rest_of_today" })).status, 200);
      await blocked("set up again by his save");
    }
    console.log("OK  no old open record is ever booked on, and a reopened time is bookable again");

    console.log("\n=== Saving ===");
    {
      await set("none");
      // Two saves at once: neither is lost without him being told.
      const both = await Promise.all([owner({ action: "quick_block", kind: "hours", hours: 1 }), owner({ action: "quick_block", kind: "whole_day" }), keepAvailabilityMirror(store, RULES)]);
      const made = both.slice(0, 2).filter((res) => (res as Response).status === 200).length;
      assert.ok(made >= 1);
      for (const res of both.slice(0, 2) as Response[]) if (res.status !== 200) assert.deepEqual([res.status, /changed somewhere else/.test(((await res.json()) as { error: string }).error)], [409, true]);
      assert.equal((await getSmartOpsState(store)).rules.length, made, "every save reported as made is there");
      // Two different unavailable periods, from two phones.
      const periods = await Promise.all(["12:00", "18:00"].map((t) => owner({ action: "add", startLocal: `${NEXT_DAY}T${t}`, endLocal: `${NEXT_DAY}T23:00`, mode: "no_availability" }, "/owner/booking-settings")));
      assert.equal((await getBookingSettings(store)).unavailablePeriods.length, periods.filter((res) => res.status === 200).length);
      await keepAvailabilityMirror(store, RULES);
      assert.equal(data.get(RULES), JSON.stringify(await readAvailabilityRecord(store, RULES)), "the mirror is the record");

      // A repair that began before a save cannot leave the older record in the mirror.
      {
        await set("none");
        data.delete(RULES);
        const put = (store as unknown as { put: (k: string, v: string) => Promise<void> }).put;
        let started = () => {};
        let release = () => {};
        const reached = new Promise<void>((resolve) => (started = resolve));
        const saveDone = new Promise<void>((resolve) => (release = resolve));
        let first = true;
        (store as unknown as { put: unknown }).put = async (k: string, v: string) => {
          if (k === RULES && first) {
            first = false;
            started();
            await saveDone;
          }
          return put(k, v);
        };
        const repair = keepAvailabilityMirror(store, RULES);
        await reached; // about to write the open record
        assert.equal((await owner({ action: "quick_block", kind: "rest_of_today" })).status, 200);
        release();
        await repair;
        (store as unknown as { put: unknown }).put = put;
        assert.equal((JSON.parse(data.get(RULES)!) as { rules: unknown[] }).rules.length, 1, "the repair saw that a save came between");
      }

      // The save is made in the record but the mirror cannot be written.
      await set("none");
      failPut = (key) => key === RULES;
      assert.equal((await owner({ action: "quick_block", kind: "rest_of_today" })).status, 200);
      assert.equal(JSON.parse(data.get(RULES)!).rules.length, 0, "the mirror is behind");
      const time = nextTime();
      assert.equal((await pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE))).outcome, "refused", "the block applies all the same");
      failPut = () => false;
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx);
      await Promise.allSettled(waiting.splice(0));
      assert.equal(JSON.parse(data.get(RULES)!).rules.length, 1, "put right by the next check");

      // The record cannot be reached: he is told, and nothing is half saved.
      await set("none");
      failing = (key) => key === RECORD;
      const failed = await owner({ action: "quick_block", kind: "rest_of_today" });
      assert.equal(failed.status, 503);
      assert.match(((await failed.json()) as { error: string }).error, /^Not saved/);
      const period = await owner({ action: "add", startLocal: `${DAY}T12:00`, endLocal: `${DAY}T23:00` }, "/owner/booking-settings");
      assert.equal(period.status, 503);
      failing = () => false;
      assert.equal((await getSmartOpsState(store)).rules.length + (await getBookingSettings(store)).unavailablePeriods.length, 0);
    }
    console.log("OK  no save is lost without him being told, and the mirror always catches up");

    console.log("\n=== The diary is not known ===");
    {
      useProvider("Stripe");
      const isDay = (key: string) => key.startsWith("booking:") && !isRecord(key);
      const page = async (time: string) => {
        const res = await worker.fetch(new Request("https://worker.test/quote/availability", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ pickupAddress: HOME.address, dropoffAddress: airport.formattedAddress, outboundDate: DAY, outboundTime: time, vehicle: SALOON_VEHICLE, airportCode: "BFS" }) }), env, ctx);
        return { status: res.status, body: (await res.json()) as { alternativeTimes?: unknown[]; nextTime?: unknown } };
      };
      for (const [block, expected] of [["none", AVAILABILITY_UNCHECKED_CODE], ["quick", ""], ["saved", ""]] as Array<[Block, string]>) {
        const time = nextTime();
        await set(block);
        const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
        failing = isDay;
        const result = await pay(DAY, time, SALOON_VEHICLE, quote);
        assert.equal(result.outcome, "refused", `${block}: ${JSON.stringify(result)}`);
        if (expected) assert.equal(result.code, expected);
        const shown = await page(time);
        assert.equal(shown.status, 200);
        assert.deepEqual([shown.body.alternativeTimes ?? [], shown.body.nextTime ?? null], [[], null], "no other times are offered");
        failing = () => false;
      }
      // With clashes refused rather than taken as requests, the availability check alone looks at the diary.
      {
        const time = nextTime();
        await set("none");
        assert.equal((await owner({ action: "save_config", config: { bookingClash: { maxAtSameTime: 1, whenFull: "block" } } })).status, 200);
        const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
        failing = isDay;
        const result = await pay(DAY, time, SALOON_VEHICLE, quote);
        assert.equal(result.code, AVAILABILITY_UNCHECKED_CODE, JSON.stringify(result));
        failing = () => false;
      }
      // A booking already confirmed. Its hold is in the reservation ledger, not in the diary.
      let queue: Promise<unknown> = Promise.resolve();
      const held = new Map<string, unknown>();
      const ledgerObject = new BookingReservations({
        storage: {
          list: async ({ prefix }: { prefix: string }) => new Map([...held].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])),
          get: async (k: string) => structuredClone(held.get(k)),
          put: async (entries: Record<string, unknown>) => { for (const [k, v] of Object.entries(entries)) held.set(k, structuredClone(v)); },
          delete: async (keys: string[]) => { for (const k of keys) held.delete(k); },
          getAlarm: async () => null, setAlarm: async () => {},
        },
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => { const next = queue.then(fn, fn); queue = next.catch(() => undefined); return next; },
      } as never, {});
      const RES = { idFromName: (n: string) => n, get: () => ({ fetch: async (url: string, init: RequestInit) => ledgerObject.fetch(new Request(url, init)) }) } as unknown as DurableObjectNamespace;
      Object.assign(env as object, { BOOKING_RESERVATIONS: RES, BOOKING_RESERVATIONS_MODE: "enforce" });
      await set("none");
      const first = await pay(DAY, "15:00", SALOON_VEHICLE, await quoteFor(DAY, "15:00", SALOON_VEHICLE));
      assert.equal(first.outcome, "payment page", JSON.stringify(first));
      const mine = (await reservationLedger(RES).list(0, 9e15)).reservations.filter((r) => r.live);
      assert.equal(mine.length, 1, "his time is held");
      const paid = await reservationLedger(RES).confirm({ idempotencyKey: mine[0]!.idempotencyKey, checkoutId: mine[0]!.checkoutId, paymentReference: "MATNI-TEST-PAID", nowMs: now } as never);
      assert.ok(paid, "and confirmed");
      for (const [name, fault] of [["cannot be read", () => { failing = isDay; }], ["is empty: the booking is not in it", () => undefined]] as Array<[string, () => void]>) {
        await set("none");
        const quote = await quoteFor(DAY, "15:10", SALOON_VEHICLE);
        fault();
        const second = await pay(DAY, "15:10", SALOON_VEHICLE, quote);
        assert.equal(second.outcome, "refused", `the diary ${name}: ${JSON.stringify(second)}`);
        assert.equal(second.code, name.startsWith("is empty") ? "reservation_unavailable" : AVAILABILITY_UNCHECKED_CODE);
      }
      // And his settings unknown as well.
      await set("none");
      const quote = await quoteFor(DAY, "15:20", SALOON_VEHICLE);
      failing = isAny;
      assert.equal((await pay(DAY, "15:20", SALOON_VEHICLE, quote)).code, AVAILABILITY_UNCHECKED_CODE);
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS;
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS_MODE;
      useProvider("SumUp");
    }
    console.log("OK  no payment and no other times offered; a confirmed booking's time stays protected by the reservation ledger");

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
      for (const fault of [isAny, (key: string) => key === RECORD, (key: string) => key.startsWith("booking:") && !isRecord(key)]) {
        await set("none");
        failing = fault;
        const chat = await checkWhatsAppAvailability(draft, store, new Date());
        assert.equal(chat.ok, false);
        assert.match(chat.ok ? "" : chat.text, /can't check our availability just now/);
        assert.equal(chat.ok ? undefined : chat.buttons, undefined, "no other times are offered");
      }
      await set("quick");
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
      failReads(1, Infinity, isAny);
      const quote = await quoteFor(DAY, nextTime(), SALOON_VEHICLE);
      assert.ok(Number(quote.amount) > 0);
    }
    console.log("OK  prices still show");

    console.log("\n=== Every way into the Worker uses the record ===");
    for (const [file, times] of [["index.ts", 2], ["short-notice-decision-coordinator.ts", 2], ["whatsapp-reply-runner.ts", 1]] as const)
      assert.equal(readFileSync(`workers/addresses/src/${file}`, "utf8").split("connectAvailabilityAuthority(").length - 1, times, file);
    console.log("OK  website, schedule, request decisions and WhatsApp");

    console.log("\n=== The alert ===");
    {
      const alerts = () => emails.filter((mail) => /check your availability/.test(mail.subject));
      assert.deepEqual([...new Set(alerts().map((mail) => mail.subject))].sort(), ["Online booking could not check your availability", "Online payment is paused: please check your availability"]);
      const hours = new Set(alerts().map((mail) => mail.key));
      assert.equal(alerts().length, hours.size, "once an hour each, for hundreds of failures");
      for (const mail of alerts()) {
        assert.equal(mail.to, "bookings@myairporttaxini.co.uk");
        assert.match(mail.key, /^availability-settings-(unreadable|needs_saving):2027-02-10T1\d/);
        for (const detail of [customer.name, customer.email, customer.mobile, HOME.address]) assert.ok(!`${mail.subject} ${mail.text}`.includes(detail), "no customer details");
      }
      assert.ok(warned.some((line) => line.includes('"availability_settings_read"')), "logged");
      assert.ok(!warned.some((line) => line.includes(customer.email) || line.includes(customer.name)), "no customer details in the log");
      now += 5 * 3_600_000;
      const sent = alerts().length;
      failReads(1, Infinity, isAny);
      await readAvailabilityRecord(store, RULES).catch(() => undefined);
      await reportAvailabilityProblems(env);
      assert.equal(alerts().length, sent + 1, "and again in another hour");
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
