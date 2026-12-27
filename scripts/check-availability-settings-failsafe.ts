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
import { SAME_AIRPORT_GAP_CHOICES } from "../shared/same-airport-handover";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { filterUnavailablePeriodsForResource } from "../shared/availability-resource";
import { evaluateOwnerNoAvailability, normalizeUnavailablePeriods, TOO_SOON_BOOKING_CODE } from "../shared/booking-notice";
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
import { FENCE_STALE_MS, FENCE_TICK_MS, PENDING_MS, SETTLE_MS } from "../workers/addresses/src/availability-authority";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { defaultSmartOpsState, getSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { QuoteLeadCoordinator } from "../workers/addresses/src/quote-lead-coordinator";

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
  const storage = {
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
  /** A new object is a new Worker instance: it remembers nothing about the record. */
  let store: KVNamespace = { ...storage };
  /**
   * The real coordinator class on storage of its own, with alarms, whose availability record can be made
   * unreachable. `earlier`: the version of the Worker before this change is live, whose alarm only wipes.
   */
  let earlier = false;
  type Instance = { data: Map<string, unknown>; alarmAt: number | null; run: QuoteLeadCoordinator };
  let instances = new Map<string, Instance>();
  const instance = (id: string): Instance => {
    let found = instances.get(id);
    if (!found) {
      const made = { data: new Map<string, unknown>(), alarmAt: null } as Instance;
      let queue: Promise<unknown> = Promise.resolve();
      made.run = new QuoteLeadCoordinator({
        storage: {
          get: async (k: string) => structuredClone(made.data.get(k)),
          put: async (k: string, v: unknown) => void made.data.set(k, structuredClone(v)),
          delete: async (k: string) => made.data.delete(k),
          deleteAll: async () => made.data.clear(),
          setAlarm: async (at: number) => void (made.alarmAt = at),
        },
        blockConcurrencyWhile: <T>(fn: () => Promise<T>) => { const next = queue.then(fn, fn); queue = next.catch(() => undefined); return next; },
      } as never);
      instances.set(id, (found = made));
    }
    return found;
  };
  /** One for each Worker instance. A retry left over from an earlier one never reaches the storage of the next case. */
  let generation = 0;
  const coordinator = (mine = ++generation) => ({
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: async (input: string, init?: RequestInit) => {
        if (mine !== generation) throw new Error("left over from an earlier case");
        if (id.startsWith("availability-") && failing(RECORD)) throw new Error("isolated coordinator failure");
        return instance(id).run.fetch(new Request(input, init));
      },
    }),
  }) as unknown as DurableObjectNamespace;
  /** Time passes, and alarms go off in the version that is live. */
  const pass = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...instances.values()].filter((i) => i.alarmAt !== null && i.alarmAt <= until).sort((x, y) => x.alarmAt! - y.alarmAt!)[0];
      if (!due) break;
      now = Math.max(now, due.alarmAt!);
      due.alarmAt = null;
      if (earlier) due.data.clear();
      else await due.run.alarm();
    }
    now = until;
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
  const RECORDS = [RULES, SETTINGS] as const;
  type Review = { phase: "offer" | "paused"; readyAt: string; token: string; blocks: string[]; settings: Array<[string, string]>; missing: string[]; incomplete: boolean };
  const dashboard = async () => {
    const res = await worker.fetch(new Request("https://worker.test/owner/smart-ops", { headers: { Origin: ORIGIN, "X-Owner-Key": OWNER } }), env, ctx);
    return (await res.json()) as { review: Review | null | "unavailable"; state: { rules: unknown[] } };
  };
  const reviewNow = async (): Promise<Review> => {
    const { review } = await dashboard();
    assert.ok(review && review !== "unavailable", `there is something to confirm: ${JSON.stringify(review)}`);
    return review;
  };
  /** He presses "These are right" on the list the dashboard shows him. */
  const confirm = async (seen?: Review, setAgain = false) => owner({ action: "confirm_availability", token: (seen ?? (await reviewNow())).token, setAgain });
  const reviewOrNull = async () => (await dashboard()).review;
  const offer = (value: string) => {
    (env as Record<string, unknown>).AVAILABILITY_RECORD = value;
    connectAvailabilityAuthority(env);
  };
  const newInstance = () => {
    store = { ...storage };
    (env as Record<string, unknown>).TRACKING_STORE = store;
    (env as Record<string, unknown>).QUOTE_LEAD_COORDINATOR = coordinator();
    connectAvailabilityAuthority(env);
  };
  /** The record switched on by him, as in the live system after the release. */
  const settle = async () => {
    await dashboard();
    await pass(SETTLE_MS);
    const res = await confirm();
    assert.equal(res.status, 200, await res.clone().text());
    for (const record of RECORDS) assert.ok(await readAvailabilityRecord(store, record), `${record} confirmed`);
  };
  const loseRecord = () => void instances.delete("availability-settings");
  const forgetRecord = () => {
    instances = new Map();
  };
  /** An earlier version is live for that long; what he saves in it reaches the ordinary store alone. */
  const rollBack = async (ms: number, saves: () => void) => {
    earlier = true;
    await pass(ms / 2);
    saves();
    await pass(ms - ms / 2);
    earlier = false;
  };

  /** "-next": the day after, for the journey back. */
  type Block = "none" | "quick" | "saved" | "quick-next" | "saved-next";
  const set = async (block: Block) => {
    failing = () => false;
    failPut = () => false;
    data.clear();
    stale.clear();
    earlier = false;
    newInstance();
    now = T0 - SETTLE_MS;
    forgetRecord(); // and a new customer: no earlier payment
    offer("1");
    newInstance();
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
      ["the record itself lost, the store empty", "unchecked", () => { stale.set(RULES, undefined); stale.set(SETTINGS, undefined); loseRecord(); }],
      ["the record itself lost, the store {}", "unchecked", (record) => { stale.set(record, "{}"); loseRecord(); }],
      ["the record itself lost, the store old and open", "unchecked", (record) => { stale.set(record, openRecord(record, OLD)); loseRecord(); }],
      ["the record itself lost, seen by a new Worker instance", "unchecked", (record) => { stale.set(record, openRecord(record, OLD)); loseRecord(); newInstance(); }],
      ["the record and its fence lost, seen by a new Worker instance, \"required\"", "unchecked", (record) => { stale.set(record, openRecord(record, OLD)); forgetRecord(); offer("required"); newInstance(); }],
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
            // Dot's second review: time passing never opens it. Two minutes, then a quarter of an hour, then a day of jobs.
            if (expected === "unchecked") failing = () => false;
            for (const wait of [SETTLE_MS + 1_000, 13 * 60_000]) {
              await pass(wait);
              const later = await pay(DAY, time, SALOON_VEHICLE, quote, undefined, home);
              // Where only the connection was lost, his block is there again.
              assert.equal(later.outcome, "refused", `${wait} ms later, ${label}: ${JSON.stringify(later)}`);
              if (name.startsWith("the record itself lost")) assert.equal(later.code, AVAILABILITY_UNCHECKED_CODE, `${wait} ms later, ${label}`);
              cases += 1;
            }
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
          await pass(SETTLE_MS);
        }
        const review = await reviewNow();
        assert.deepEqual([review.incomplete, review.phase], [true, "paused"], "he is told it could not be read in full");
        assert.equal((await confirm(review)).status, 503, "and cannot confirm without saying he has set it again");
      }
      // The same records, undamaged, do their work.
      await set("none");
      forgetRecord();
      stale.set(RULES, rules({ rules: [rule] }));
      stale.set(SETTINGS, settings({ unavailablePeriods: [period] }));
      await settle();
      console.log(`OK  ${damaged.length} kinds of damage: none is taken as "nothing closed"`);
    }

    console.log("\n=== First release, rollback and recovery ===");
    let rollbacks = 0;
    {
      const attempt = async () => {
        const time = nextTime();
        return pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE));
      };
      const unchecked = async (why: string) => { const r = await attempt(); assert.equal(r.code, AVAILABILITY_UNCHECKED_CODE, `${why}: ${JSON.stringify(r)}`); };
      const blocked = async (why: string) => { const r = await attempt(); assert.ok(r.outcome === "refused" && r.code !== AVAILABILITY_UNCHECKED_CODE, `${why}: ${JSON.stringify(r)}`); };
      const open = async (why: string) => { const r = await attempt(); assert.equal(r.outcome, "payment page", `${why}: ${JSON.stringify(r)}`); };
      const blockOf = (record: string, updatedAt: string) =>
        record === RULES ? rulesRecord(updatedAt, [{ id: "r", enabled: true, kind: "one_off", startLocal: `${DAY}T10:00`, endLocal: `${NEXT_DAY}T00:00`, createdAt: updatedAt, updatedAt }])
          : settingsRecord(updatedAt, [{ id: "p", startLocal: `${DAY}T10:00`, endLocal: `${NEXT_DAY}T00:00`, mode: "no_availability", createdAt: updatedAt, updatedAt }]);
      const at = (ms = 0) => new Date(now + ms).toISOString();
      for (const provider of ["SumUp", "Stripe"])
        for (const record of RECORDS) {
          const block = record === RULES ? "quick" : "saved";
          useProvider(provider);
          // Switching on: he closed the time a moment before, and the store still answers with the old record.
          await set("none");
          forgetRecord();
          for (const each of RECORDS) data.set(each, openRecord(each, OLD)); // never switched on: no closures
          data.set(record, blockOf(record, at(-5_000)));
          stale.set(record, openRecord(record, OLD));
          newInstance();
          offer("1");
          const early = await confirm();
          assert.equal(early.status, 503, "he cannot confirm before anything newer has had time to appear");
          assert.match(((await early.json()) as { error: string }).error, /try again in two minutes/);
          await pass(50_000);
          const seenOld = await reviewNow();
          assert.deepEqual([seenOld.phase, seenOld.blocks.length], ["offer", 0]);
          stale.clear();
          await pass(SETTLE_MS);
          assert.equal((await confirm(seenOld)).status, 409, "what he looked at has changed since");
          const seenNew = await reviewNow();
          assert.equal(seenNew.blocks.length, 1, "his block is on the list");
          await blocked("not switched on: the ordinary store decides, as before");
          await pass(SETTLE_MS);
          assert.equal((await confirm(seenNew)).status, 200);
          await blocked("switched on: his block applies");

          // Rolled back and released again, for a moment or for long; he closed the time in the earlier version, and
          // the store still answers with the record from before.
          for (const away of [FENCE_TICK_MS + 1_000, 60_000, 5 * 60_000, FENCE_STALE_MS - 1_000, 60 * 60_000]) {
            await set("none");
            const before = data.get(record)!;
            await rollBack(away, () => { data.set(record, blockOf(record, at())); stale.set(record, before); });
            await unchecked(`first payment after ${away} ms of an earlier version`);
            await pass(SETTLE_MS + 1_000);
            await unchecked("and two minutes later");
            stale.clear();
            assert.equal((await reviewNow()).phase, "paused");
            await pass(SETTLE_MS);
            await unchecked("until he confirms");
            assert.equal((await confirm()).status, 200);
            await blocked("his block applies");
            rollbacks += 1;
          }

          // Worse: his block here never reached the mirror. The earlier version cannot see it, and saves without it.
          await set("none");
          failPut = (key) => key === record;
          const made = record === RULES
            ? await owner({ action: "quick_block", kind: "rest_of_today" })
            : await owner({ action: "add", startLocal: `${DAY}T12:00`, endLocal: `${DAY}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
          assert.equal(made.status, 200);
          failPut = () => false;
          await blocked("closed, though the mirror is behind");
          await rollBack(60_000, () => data.set(record, openRecord(record, at())));
          await unchecked("back again");
          await pass(SETTLE_MS);
          const shown = await reviewNow();
          assert.equal(shown.missing.length, 1, `he is shown the block that is gone: ${JSON.stringify(shown.missing)}`);
          await unchecked("closed until he has looked");

          // The earlier version saved something newer and it is seen at once, before any alarm.
          await set("none");
          data.set(record, blockOf(record, at(1_000)));
          await pass(5_000);
          await unchecked("a newer record from elsewhere");
          await reviewNow();
          await pass(SETTLE_MS);
          assert.equal((await confirm()).status, 200);
          await blocked("and it applies");

          // He opened up again in the earlier version: the old block does not stay.
          await set(block);
          await blocked("closed");
          await rollBack(60_000, () => data.set(record, openRecord(record, at())));
          await unchecked("back again");
          await pass(SETTLE_MS);
          assert.equal((await confirm()).status, 200);
          await open("bookable as soon as he confirms");

          // Released again with nothing in between: nobody has to do anything.
          await set("none");
          await pass(90 * 60_000);
          await open("an hour and a half later, with no visitors");
        }
      useProvider("SumUp");
      // The alarm was lost: the five-minute job keeps the fence, and starts the alarm again.
      await set("none");
      const fence = () => instances.get("availability-fence")!;
      fence().alarmAt = null;
      now += 5 * 60_000;
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx);
      await Promise.allSettled(waiting.splice(0));
      assert.ok(fence().alarmAt! > now, "ticking again");
      await open("nothing to confirm");
      fence().alarmAt = null;
      now += FENCE_STALE_MS + 1_000;
      await unchecked("neither alarm nor job for longer than that proves nothing");
      // An alarm that is very late does not cover up the gap.
      await set("none");
      now += FENCE_STALE_MS + 60_000;
      fence().alarmAt = null;
      await fence().run.alarm();
      await unchecked("a late alarm");
      // He makes himself available on the dashboard: bookable at once, though the store still shows the old block.
      await set("quick");
      stale.set(RULES, data.get(RULES));
      assert.equal((await owner({ action: "available_now" })).status, 200);
      await open("available again at once");
      // Everything lost: he puts his block back, confirms, and it applies.
      await set("none");
      data.delete(RULES);
      loseRecord();
      const lost = await reviewNow();
      assert.deepEqual([lost.incomplete, lost.phase], [true, "paused"]);
      await pass(SETTLE_MS);
      assert.equal((await owner({ action: "quick_block", kind: "rest_of_today" })).status, 200);
      await unchecked("his save alone does not confirm the rest");
      assert.equal((await confirm()).status, 200);
      await blocked("set up again");
      assert.equal((await dashboard()).review, null);
      // His booking settings lost: he is shown every one that would be used, and has to say he has set them again.
      await set("none");
      data.delete(SETTINGS);
      loseRecord();
      const bare = await reviewNow();
      assert.equal(new Map(bare.settings).get("Booking notice"), "12 hours", "the default, shown as such");
      await pass(SETTLE_MS);
      assert.equal((await confirm()).status, 503, "defaults are never confirmed in silence");
      assert.equal((await owner({ action: "set-notice-hours", hours: 4 }, "/owner/booking-settings")).status, 200);
      const again = await reviewNow();
      assert.equal(new Map(again.settings).get("Booking notice"), "4 hours");
      assert.equal((await confirm(again)).status, 200);
      await open("set up again");
      // Only the owner can confirm.
      const stranger = await worker.fetch(new Request("https://worker.test/owner/smart-ops", { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-Owner-Key": "wrong" }, body: JSON.stringify({ action: "confirm_availability", shown: {} }) }), env, ctx);
      assert.equal(stranger.status, 401);

      console.log("\n=== Before he switches it on, and no way back afterwards ===");
      for (const value of ["0", "1"])
        for (const record of RECORDS) {
          // Released, not switched on: saved and decided in the ordinary store, as before. Payment is not paused.
          await set("none");
          forgetRecord();
          for (const each of RECORDS) data.set(each, openRecord(each, at()));
          offer(value);
          newInstance();
          await open(`${value}: no pause`);
          assert.equal(((await dashboard()).review as Review | null)?.phase, value === "1" ? "offer" : undefined);
          const res = record === RULES ? await owner({ action: "quick_block", kind: "rest_of_today" }) : await owner({ action: "add", startLocal: `${DAY}T12:00`, endLocal: `${DAY}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
          assert.equal(res.status, 200);
          const kept = JSON.parse(data.get(record)!) as { rules?: unknown[]; unavailablePeriods?: unknown[] };
          assert.equal((kept.rules ?? kept.unavailablePeriods)!.length, 1, "saved in the ordinary store, with nothing added");
          await blocked(`${value}: his block applies`);
          if (value === "1") {
            const seen = await reviewNow();
            assert.equal((await confirm(seen)).status, 503, "not within two minutes of a save");
            // Saved again while the store still answers with the record from before: the list he has is refused.
            await pass(SETTLE_MS);
            const listed = await reviewNow();
            stale.set(record, data.get(record));
            const more = record === RULES ? await owner({ action: "quick_block", kind: "whole_day" }) : await owner({ action: "add", startLocal: `${NEXT_DAY}T12:00`, endLocal: `${NEXT_DAY}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
            assert.equal(more.status, 200);
            assert.equal((await confirm(listed)).status, 409, "a save he cannot see yet");
            assert.equal((await confirm()).status, 503);
            stale.clear();
            await reviewNow();
            await pass(SETTLE_MS);
            // The record refuses at the last step: nothing has been written, and it is still only offered.
            const real = instance("availability-settings").run;
            const realFetch = real.fetch.bind(real);
            const before = data.get(SETTINGS);
            real.fetch = async (request: Request) => (request.url.endsWith("/availability-confirm") ? Response.json({ state: "changed" }) : realFetch(request));
            assert.equal((await confirm()).status, 409);
            real.fetch = realFetch;
            assert.equal(data.get(SETTINGS), before);
            assert.equal((await reviewNow()).phase, "offer");
          }
          // The coordinator cannot be reached: it cannot be told whether the record is on, so no payment, and no save.
          failing = (key) => key === RECORD;
          await unchecked("not known");
          assert.equal((await owner({ action: "available_now" })).status, 503);
          failing = () => false;
          await blocked("and back");
        }
      // Dot's fourth review: switching on while a save is on its way to the ordinary store.
      type Put = (k: string, v: string) => Promise<void>;
      const closesIt = (record: string) => (record === RULES ? owner({ action: "quick_block", kind: "rest_of_today" }) : owner({ action: "add", startLocal: `${DAY}T12:00`, endLocal: `${DAY}T23:59`, mode: "no_availability" }, "/owner/booking-settings"));
      const notSwitchedOn = async () => {
        await set("none");
        forgetRecord();
        for (const each of RECORDS) data.set(each, openRecord(each, at()));
        newInstance();
        await reviewNow();
        await pass(SETTLE_MS);
      };
      let switches = 0;
      for (const record of RECORDS) {
        // The save has announced itself and is slow; he presses "switch it on" meanwhile, at once and minutes later.
        await notSwitchedOn();
        const put = (store as unknown as { put: Put }).put;
        let reached = () => {};
        let release = () => {};
        const started = new Promise<void>((resolve) => (reached = resolve));
        const held = new Promise<void>((resolve) => (release = resolve));
        (store as unknown as { put: Put }).put = async (k, v) => { reached(); await held; return put(k, v); };
        const slow = closesIt(record);
        await started;
        for (const wait of [0, SETTLE_MS, 5 * 60_000]) {
          await pass(wait);
          assert.equal((await confirm()).status, 503, `${wait} ms into a slow save`);
        }
        release();
        assert.equal((await slow).status, 200);
        (store as unknown as { put: Put }).put = put;
        await reviewNow();
        await pass(SETTLE_MS);
        assert.equal((await reviewNow()).blocks.length, 1, "his block is on the list");
        assert.equal((await confirm()).status, 200);
        await blocked("and applies");
        assert.match(data.get(SETTINGS)!, /closed-to-earlier-versions/);
        switches += 1;

        // The save stopped half way, before or after it was written. He is not told that it was saved.
        for (const written of [false, true]) {
          await notSwitchedOn();
          const plainPut = (store as unknown as { put: Put }).put;
          (store as unknown as { put: Put }).put = async (k, v) => { if (written) await plainPut(k, v); failing = (key) => key === RECORD; throw new Error("isolated interruption"); };
          assert.equal((await closesIt(record)).status, 503);
          (store as unknown as { put: Put }).put = plainPut;
          failing = () => false;
          await reviewNow();
          await pass(SETTLE_MS);
          assert.equal((await confirm()).status, 503, "not while it may still be on its way");
          await pass(PENDING_MS);
          assert.equal((await reviewNow()).blocks.length, written ? 1 : 0, "the list shows what was really written");
          assert.equal((await confirm()).status, 200);
          await (written ? blocked : open)("as listed");
          switches += 1;
        }

        // A save at every moment of the switch itself, from another phone: reported as saved only if it is there.
        for (let step = 0; step < 40; step += 1) {
          await notSwitchedOn();
          const listed = await reviewNow();
          const switching = confirm(listed);
          for (let i = 0; i < step * 3; i += 1) await Promise.resolve();
          const [on, saved] = await Promise.all([switching, closesIt(record)]);
          assert.ok([200, 409, 503].includes(on.status) && [200, 409, 503].includes(saved.status));
          if ((await dashboard()).review !== null) {
            await pass(SETTLE_MS);
            assert.equal((await confirm()).status, 200);
          }
          assert.equal((await reviewOrNull()) as unknown, null);
          const there = (await getSmartOpsState(store)).rules.length + (await getBookingSettings(store)).unavailablePeriods.length;
          assert.equal(there, saved.status === 200 ? 1 : 0, `step ${step}: ${on.status} ${saved.status}`);
          await (saved.status === 200 ? blocked : open)(`step ${step}`);
          assert.match(data.get(SETTINGS)!, /closed-to-earlier-versions/, "and the closures are there");
          switches += 1;
        }

        // The answer to his confirmation is lost: it is on, the page has nothing more to confirm, and the closures go in.
        await notSwitchedOn();
        const listed = await reviewNow();
        const real = instance("availability-settings").run;
        const realFetch = real.fetch.bind(real);
        real.fetch = async (request: Request) => { const res = await realFetch(request); if (request.url.endsWith("/availability-confirm")) throw new Error("isolated lost answer"); return res; };
        assert.equal((await confirm(listed)).status, 503);
        real.fetch = realFetch;
        assert.equal(await reviewOrNull(), null);
        assert.match(data.get(SETTINGS)!, /closed-to-earlier-versions/);
        assert.equal((await closesIt(record)).status, 200);
        await blocked("saves go to the record");

        // The closures cannot be written: it is on all the same, and the five-minute job puts them in.
        await notSwitchedOn();
        failPut = (key) => key === SETTINGS;
        assert.equal((await confirm()).status, 200);
        failPut = () => false;
        assert.doesNotMatch(data.get(SETTINGS)!, /closed-to-earlier-versions/);
        assert.equal((await closesIt(record)).status, 200);
        await blocked("on");
        await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx);
        await Promise.allSettled(waiting.splice(0));
        assert.match(data.get(SETTINGS)!, /closed-to-earlier-versions/);
        loseRecord();
        newInstance();
        await unchecked("the second witness knows that it is on");

        // Forward recovery: the record lost, set up again from what the mirror holds, without losing a block.
        await set(record === RULES ? "quick" : "saved");
        forgetRecord();
        offer("required");
        newInstance();
        await unchecked("lost");
        const kept = await reviewNow();
        assert.deepEqual([kept.phase, kept.blocks.length, kept.incomplete], ["paused", 1, false]);
        await pass(SETTLE_MS);
        assert.equal((await confirm()).status, 200);
        await blocked("recovered with his block");

        // Released without its coordinator: refused whatever the setting says, and nothing is saved in the ordinary store.
        for (const value of ["0", "1", "required"]) {
          await set("none");
          const time = nextTime();
          const was = data.get(record);
          store = { ...storage };
          const bare = { TRACKING_STORE: store, AVAILABILITY_RECORD: value };
          connectAvailabilityAuthority(bare);
          await assert.rejects(readAvailabilityRecord(store, record), { name: "AvailabilitySettingsUnreadableError" }, value);
          await assert.rejects(readAvailabilityRecord(store, record, "latest"), { name: "AvailabilitySettingsUnreadableError" }, value);
          await assert.rejects(saveSmartOpsState(store, defaultSmartOpsState()), { name: "AvailabilityNotSavedError" }, value);
          assert.equal(data.get(record), was);
          const ns = (env as Record<string, unknown>).QUOTE_LEAD_COORDINATOR;
          const quote = await quoteFor(DAY, time, SALOON_VEHICLE);
          Object.assign(env as object, bare, { QUOTE_LEAD_COORDINATOR: undefined });
          assert.equal((await pay(DAY, time, SALOON_VEHICLE, quote)).outcome, "refused", value);
          (env as Record<string, unknown>).QUOTE_LEAD_COORDINATOR = ns;
        }
      }
      // The live configuration always gives the Worker its coordinator, and one of the three settings.
      const live = readFileSync("workers/addresses/wrangler.toml", "utf8").split(/^\[env\./m)[0]!;
      assert.match(live, /\[\[durable_objects\.bindings\]\]\s*\nname = "QUOTE_LEAD_COORDINATOR"\s*\nclass_name = "QuoteLeadCoordinator"/);
      assert.match(live, /^AVAILABILITY_RECORD = "(0|1|required)"$/m);
      console.log(`OK  ${switches} switch-ons with a save under way: no saved block lost, no closure removed`);
      // Dot's third review: a block the mirror never got, "0" put back, then the record unreachable.
      for (const provider of ["SumUp", "Stripe"])
        for (const back of [false, true])
          for (const record of RECORDS)
            for (const fresh of [false, true]) {
              useProvider(provider);
              await set("none");
              const time = back ? "15:00" : nextTime();
              const home = back ? { date: NEXT_DAY, time: "15:00" } : undefined;
              const quote = await quoteFor(DAY, time, SALOON_VEHICLE, home);
              const day = back ? NEXT_DAY : DAY;
              failPut = (key) => isRecord(key);
              const res = record === RULES ? await owner({ action: "save_rule", rule: { kind: "full_day", date: day, enabled: true } }) : await owner({ action: "add", startLocal: `${day}T12:00`, endLocal: `${day}T23:59`, mode: "no_availability" }, "/owner/booking-settings");
              assert.equal(res.status, 200);
              const attemptIt = () => pay(DAY, time, SALOON_VEHICLE, quote, undefined, home);
              const label = `${provider}, ${record}, ${back ? "return" : "one way"}, ${fresh ? "new instance" : "same instance"}`;
              offer("0");
              if (fresh) newInstance();
              let result = await attemptIt();
              assert.ok(result.outcome === "refused" && result.code !== AVAILABILITY_UNCHECKED_CODE, `${label}: "0" does not turn it off ${JSON.stringify(result)}`);
              if (fresh) newInstance();
              failing = (key) => key === RECORD;
              for (const wait of [0, SETTLE_MS, 30 * 60_000]) {
                await pass(wait);
                result = await attemptIt();
                assert.equal(result.code, AVAILABILITY_UNCHECKED_CODE, `${label}: the record unreachable ${JSON.stringify(result)}`);
              }
              failing = () => false;
              failPut = () => false;
              result = await attemptIt();
              assert.ok(result.outcome === "refused" && result.code !== AVAILABILITY_UNCHECKED_CODE, `${label}: reachable again ${JSON.stringify(result)}`);
            }
      useProvider("SumUp");
      // What an earlier version reads: closed for every vehicle, for good. This version never shows or uses the closures.
      await set("none");
      const seenByEarlier = normalizeUnavailablePeriods((JSON.parse(data.get(SETTINGS)!) as { unavailablePeriods: unknown }).unavailablePeriods);
      for (const resource of ["owner", "minibus", "executive"] as const)
        for (const date of [DAY, NEXT_DAY, "2031-07-01"])
          assert.equal(evaluateOwnerNoAvailability({ tripDate: date, tripTime: "15:00", returnJourney: false, routeDurationMinutes: 30 }, filterUnavailablePeriodsForResource(seenByEarlier, resource)).blocked, true, `${resource} ${date}`);
      for (const mode of ["proven", "latest", "mirror"] as const) assert.deepEqual((await getBookingSettings(store, mode)).unavailablePeriods, [], mode);
      assert.deepEqual((await getBookingSettings({ ...storage } as KVNamespace)).unavailablePeriods, [], "nor the website preview");
      await set("none");
    }
    console.log(`OK  ${rollbacks} rollbacks from 31 seconds to an hour: closed until he confirms, then his block applies; no payment is paused before he switches it on, and nothing turns it off`);

    console.log("\n=== Saving ===");
    {
      await set("none");
      // Two saves at once: neither is lost without him being told.
      const both = await Promise.all([owner({ action: "quick_block", kind: "hours", hours: 1 }), owner({ action: "quick_block", kind: "whole_day" }), keepAvailabilityMirror(store)]);
      const made = both.slice(0, 2).filter((res) => (res as Response).status === 200).length;
      assert.ok(made >= 1);
      for (const res of both.slice(0, 2) as Response[]) if (res.status !== 200) assert.deepEqual([res.status, /changed somewhere else/.test(((await res.json()) as { error: string }).error)], [409, true]);
      assert.equal((await getSmartOpsState(store)).rules.length, made, "every save reported as made is there");
      // Two different unavailable periods, from two phones.
      const periods = await Promise.all(["12:00", "18:00"].map((t) => owner({ action: "add", startLocal: `${NEXT_DAY}T${t}`, endLocal: `${NEXT_DAY}T23:00`, mode: "no_availability" }, "/owner/booking-settings")));
      assert.equal((await getBookingSettings(store)).unavailablePeriods.length, periods.filter((res) => res.status === 200).length);
      await keepAvailabilityMirror(store);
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
        const repair = keepAvailabilityMirror(store);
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
      // The same-airport gap is kept in the ledger too. A refused save never leaves the two different.
      const ledgerGap = async () => (await reservationLedger(RES).sameAirportGap()).minutes;
      const savedGap = async () => (await getSmartOpsState(store, "latest")).config.buffers.sameAirportGapMinutes;
      const saveGap = (minutes: number) => owner({ action: "save_config", config: { buffers: { sameAirportGapMinutes: minutes } } });
      const same = async (minutes: number, why: string) => assert.deepEqual([await ledgerGap(), await savedGap()], [minutes, minutes], why);
      const others = SAME_AIRPORT_GAP_CHOICES.map(Number).filter((m) => m !== 15);
      await set("none");
      await same(15, "the signed-off 15 minutes");
      const failSave = (state: string) => {
        const real = instance("availability-settings").run;
        const fetchReal = real.fetch.bind(real);
        real.fetch = async (request: Request) => (request.url.endsWith("/availability-save") ? (state === "down" ? new Response("down", { status: 500 }) : Response.json({ state })) : fetchReal(request));
        return () => { real.fetch = fetchReal; };
      };
      for (const state of ["conflict", "settling", "down"]) {
        const mend = failSave(state);
        const res = await saveGap(others[0]!);
        assert.equal(res.status, state === "conflict" ? 409 : 503, state);
        mend();
        await same(15, `${state}: neither changed`);
      }
      assert.equal((await saveGap(others[0]!)).status, 200);
      await same(others[0]!, "both changed");
      const results = await Promise.all([saveGap(15), saveGap(others.at(-1)!)]);
      assert.ok(results.some((res) => res.status === 200));
      assert.equal(await ledgerGap(), await savedGap(), "two saves at once end the same");
      // Stopped half way: the ledger was changed, nothing else. The five-minute job puts it right.
      assert.equal((await saveGap(15)).status, 200);
      await reservationLedger(RES).setSameAirportGap(others[0]!);
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx);
      await Promise.allSettled(waiting.splice(0));
      await same(15, "put right by the next check");
      // Neither can be reached, or the record is not confirmed: the ledger never ends with a tighter turnaround than the saved one.
      const [shorter, longer] = [10, 45];
      const ledgerDown = (down: boolean) => { (env as Record<string, unknown>).BOOKING_RESERVATIONS = down ? { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("isolated ledger failure"); } }) } : RES; };
      const checks = async () => { await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: now } as never, env, ctx); await Promise.allSettled(waiting.splice(0)); };
      for (const wanted of [shorter, longer])
        for (const down of ["ledger", "record", "both"]) {
          ledgerDown(down !== "record");
          failing = (key) => down !== "ledger" && key === RECORD;
          assert.equal((await saveGap(wanted)).status, 503, `${wanted}, ${down} down`);
          await checks();
          if (down !== "ledger") { const time = nextTime(); assert.notEqual((await pay(DAY, time, SALOON_VEHICLE, await quoteFor(DAY, time, SALOON_VEHICLE))).outcome, "payment page", "and no payment meanwhile"); }
          ledgerDown(false);
          failing = () => false;
          await same(15, `${wanted}, ${down} down: neither changed`);
        }
      // Saved, but the ledger is lost on the way.
      for (const wanted of [shorter, longer]) {
        const mend = failSave("down");
        const res = await saveGap(wanted);
        failing = (key) => key === RECORD;
        assert.equal(res.status, 503);
        assert.ok((await ledgerGap()) >= 15, "never tighter than the saved gap");
        mend();
        failing = () => false;
        await checks();
        await same(15, "put right");
      }
      // Not confirmed: the job leaves the ledger alone, and no payment is taken.
      await reservationLedger(RES).setSameAirportGap(longer);
      await rollBack(60_000, () => data.set(RULES, JSON.stringify({ ...JSON.parse(rulesRecord(new Date(now).toISOString())), config: { ...defaultSmartOpsState().config, buffers: { ...defaultSmartOpsState().config.buffers, sameAirportGapMinutes: shorter } } })));
      await checks();
      assert.equal(await ledgerGap(), longer, "a gap nobody has confirmed is not used");
      const waitingTime = nextTime();
      assert.equal((await pay(DAY, waitingTime, SALOON_VEHICLE, await quoteFor(DAY, waitingTime, SALOON_VEHICLE))).code, AVAILABILITY_UNCHECKED_CODE);
      await pass(SETTLE_MS);
      assert.equal(new Map((await reviewNow()).settings).get("Same-airport gap"), `${shorter} minutes`, "he is shown it");
      assert.equal((await confirm()).status, 200);
      await same(shorter, "used once he confirms");
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS;
      delete (env as Record<string, unknown>).BOOKING_RESERVATIONS_MODE;
      useProvider("SumUp");
    }
    console.log("OK  no payment and no other times offered; a confirmed booking's time stays protected by the reservation ledger; the same-airport gap is never saved in only one place");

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
      const alerts = () => emails.filter((mail) => /your availability/.test(mail.subject));
      assert.deepEqual([...new Set(alerts().map((mail) => mail.subject))].sort(), ["Online booking could not check your availability", "Online payment is paused: please confirm your availability"]);
      const hours = new Set(alerts().map((mail) => mail.key));
      assert.equal(alerts().length, hours.size, "once an hour each, for hundreds of failures");
      for (const mail of alerts()) {
        assert.equal(mail.to, "bookings@myairporttaxini.co.uk");
        assert.match(mail.key, /^availability-settings-(unreadable|unconfirmed):2027-02-10T1\d/);
        for (const detail of [customer.name, customer.email, customer.mobile, HOME.address]) assert.ok(!`${mail.subject} ${mail.text}`.includes(detail), "no customer details");
      }
      assert.ok(warned.some((line) => line.includes('"availability_settings_read"')), "logged");
      assert.ok(!warned.some((line) => line.includes(customer.email) || line.includes(customer.name)), "no customer details in the log");
      now += 5 * 3_600_000;
      const unread = () => alerts().filter((mail) => mail.key.startsWith("availability-settings-unreadable")).length;
      const sent = unread();
      failReads(1, Infinity, isAny);
      await readAvailabilityRecord(store, RULES).catch(() => undefined);
      await reportAvailabilityProblems(env);
      assert.equal(unread(), sent + 1, "and again in another hour");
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
