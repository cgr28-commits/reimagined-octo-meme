/**
 * The delayed 10% WhatsApp price offer (issue #1398), end to end with fictional customers.
 *
 *   npm run test:safe -- scripts/check-price-offer.ts
 *
 * Real: the calculator, Quick Quotes, the assistant's webhook, the reply runner with its alarms, the
 * shared offers table (the real migration, in SQLite), the website's own quote and saved-quote routes and the
 * payment endpoint. Stand-ins: storage, the clock, WhatsApp, email, maps and SumUp. Nothing is sent, charged or looked up outside.
 */
import { saveBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { PRICE_OFFER_ACKNOWLEDGEMENT, PRICE_OFFER_STILL_CHECKING, QUICK_REMINDER_QUESTION, buildPriceOfferText, leavesPriceOfferStanding, priceCheckMessage, whatsAppPriceOfferNote } from "../shared/price-offer";
import { DEFAULT_PROMO_SETTINGS } from "../shared/promo-code";
import { OFFER_FIXED_TIME_MESSAGE, OFFER_IN_USE_MESSAGE, promotionalOfferUntilLabel, type WebsiteQuoteOffer } from "../shared/promotional-offer";
import { PRICE_OFFER_OFF, PRICE_OFFER_SETTINGS_KEY, parsePriceOfferSettings, type PriceOfferSettings } from "../shared/price-offer-settings";
import { toQuickQuotePublicSummary, type QuickQuoteRecord } from "../shared/quick-quote";
import { handleOwnerPriceOffer, issueWhatsAppPriceOffer, readPriceOfferSettings, savePriceOfferSettings } from "../workers/addresses/src/price-offer";
import { savePromoSettings } from "../workers/addresses/src/promo-store";
import { promotionalOfferContactHash, redeemOfferForBooking } from "../workers/addresses/src/promotional-offer";
import { promotionalOfferStats, savePromotionalOfferSettings } from "../workers/addresses/src/promotional-offer-store";
import { saveQuickQuote } from "../workers/addresses/src/quick-quote-store";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import worker from "../workers/addresses/src/index";
import { WhatsAppReplyRunner } from "../workers/addresses/src/whatsapp-reply-runner";
import { getWhatsAppFollowUp } from "../workers/addresses/src/whatsapp-follow-up";
import { claudeLedClient } from "../workers/addresses/src/whatsapp-claude-led";
import { processWhatsAppFollowUps, processWhatsAppWebhook, sendWhatsAppFollowUpNow } from "../workers/addresses/src/whatsapp-handlers";
import {
  BFS, casey, channelEnv, conversationOf, customerSays, DUB, firstQuotation as quotedNow, installOutsideStandIns, OWNER_PHONE, outbox, quoteRecordFor,
  robin, taylor, whatsAppAnswers, whatsAppRequests, type ChannelEnv,
} from "./lib/fare-explanation-harness";
import { quoteFormSessionKey } from "../workers/addresses/src/whatsapp-quote-form-endpoint";
import { isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";
import { d1 } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

// --- One clock for everything, moved by the test ---
const RealDate = Date;
let offset = 0;
const clock = () => RealDate.now() + offset;
class TestDate extends RealDate {
  constructor(...args: unknown[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    super(...((args.length ? args : [clock()]) as [any]));
  }
  static now() { return clock(); }
}
globalThis.Date = TestDate as DateConstructor;
const MINUTE = 60_000;

installOutsideStandIns();
const outside = globalThis.fetch;
const checkouts = new Map<string, { id: string; checkout_reference: string; amount: number; status: string }>();
const emails: { to: string; subject: string; text: string }[] = [];
let slowPayments = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body)) as { to: string | string[]; subject: string; text?: string };
    emails.push({ to: String(body.to), subject: body.subject, text: body.text ?? "" });
    return Response.json({ id: `email-${emails.length}` });
  }
  if (url.hostname !== "api.sumup.com") return outside(input as string, init);
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { checkout_reference: string; amount: number };
    if (slowPayments) await new Promise((r) => setTimeout(r, slowPayments));
    const id = `checkout-${checkouts.size + 1}`;
    checkouts.set(id, { id, checkout_reference: body.checkout_reference, amount: body.amount, status: "PENDING" });
    return Response.json({ id, checkout_reference: body.checkout_reference, amount: body.amount, status: "PENDING", hosted_checkout_url: `https://checkout.sumup.com/${id}` }, { status: 201 });
  }
  const found = checkouts.get(url.pathname.split("/").at(-1)!);
  return found ? Response.json(found) : Response.json({}, { status: 404 });
}) as typeof fetch;

const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};
const errors: string[] = [];
// The owner's payment alert is an email, and every email is refused here.
console.error = (...args: unknown[]) => { const line = args.map(String).join(" "); if (!/mailchannels|payment-attempt email/.test(line)) errors.push(line); };

let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

/** Durable Objects as Cloudflare runs them here: one instance a name, one request at a time, alarms when due. */
function runners(env: () => object) {
  const all = new Map<string, { object: WhatsAppReplyRunner; data: Map<string, unknown>; alarm: number | null; queue: Promise<unknown> }>();
  const instance = (name: string) => {
    let it = all.get(name);
    if (!it) {
      const data = new Map<string, unknown>();
      const made = { data, alarm: null as number | null, queue: Promise.resolve() as Promise<unknown>, object: null as unknown as WhatsAppReplyRunner };
      const storage = {
        async get(key: string) { return structuredClone(data.get(key)); },
        async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
        async delete(key: string) { return data.delete(key); },
        async list({ prefix, end, limit }: { prefix: string; end?: string; limit?: number }) {
          const keys = [...data.keys()].filter((k) => k.startsWith(prefix) && (end === undefined || k < end)).sort();
          return new Map(keys.slice(0, limit ?? keys.length).map((k) => [k, data.get(k)]));
        },
        async getAlarm() { return made.alarm; },
        async setAlarm(at: number) { made.alarm = Number(at); },
      };
      made.object = new WhatsAppReplyRunner({ storage } as never, env() as never);
      all.set(name, (it = made));
    }
    return it;
  };
  return {
    all,
    namespace: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: (url: string, init?: RequestInit) => {
          const it = instance(name);
          const answer = it.queue.then(() => it.object.fetch(new Request(url, init)));
          it.queue = answer.catch(() => undefined);
          return answer;
        },
      }),
    } as unknown as DurableObjectNamespace,
    async runDue() {
      for (let again = true; again; ) {
        again = false;
        for (const it of [...all.values()]) {
          if (it.alarm == null || it.alarm > clock()) continue;
          it.alarm = null;
          await it.object.alarm();
          again = true;
        }
      }
    },
  };
}

type OfferEnv = ChannelEnv & { WHATSAPP_REPLY_RUNNER: DurableObjectNamespace; SUMUP_API_KEY: string; SUMUP_MERCHANT_CODE: string; DRIVER_DB: ReturnType<typeof d1>; PROMO_HASH_SECRET: string; SAVED_QUOTE_OFFER_HASH_SECRET: string; sqlite: DatabaseSync; objects: ReturnType<typeof runners> };
async function offerEnv(settings: Partial<PriceOfferSettings> = { whatsapp: "on" }, options: Parameters<typeof channelEnv>[1] = {}, explain: Parameters<typeof channelEnv>[0] = {}): Promise<OfferEnv> {
  offset += 11_000;
  const env = (await channelEnv(explain, { driveCharge: true, liveHolidays: true, ...options })) as OfferEnv;
  // As on the live site: Belfast airport access is always part of the fare.
  const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
  pricing.terminalAccess = { ...pricing.terminalAccess, alwaysIncluded: true };
  await saveOwnerPricingSettings(env.TRACKING_STORE, pricing);
  // The shared offers table, by the exact migration, with the owner's promotion dates to avoid.
  env.sqlite = new DatabaseSync(":memory:");
  for (const file of ["0005_promo_codes", "0010_promotional_offers"]) env.sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}.sql`, "utf8"));
  env.DRIVER_DB = d1(env.sqlite);
  await savePromoSettings(env.DRIVER_DB, { ...DEFAULT_PROMO_SETTINGS, blackoutDates: CHRISTMASES, journeyBefore: null }, new Date());
  // The owner has saved 24 hours. The website offer is off, and WhatsApp still follows its length.
  await savePromotionalOfferSettings(env.DRIVER_DB, { website: "off", minutes: 24 * 60, minimumVehicleFareGbp: 0 }, new Date());
  Object.assign(env, { PROMO_HASH_SECRET: "test-only-pepper", SAVED_QUOTE_OFFER_HASH_SECRET: "test-only-offer-key-0123456789abcdef", QUOTE_RECEIPT_SECRET: "test-only-quote-receipt-secret", RESEND_API_KEY: "test-email", BOOKING_TO_EMAIL: "owner@example.invalid", BOOKING_FROM_EMAIL: "bookings@example.invalid", SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator() });
  if (Object.keys(settings).length) await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify(settings));
  env.objects = runners(() => env);
  env.WHATSAPP_REPLY_RUNNER = env.objects.namespace;
  env.SUMUP_API_KEY = "test-key";
  env.SUMUP_MERCHANT_CODE = "TESTCODE";
  return env;
}
/** Moves the clock on, runs whatever is due, and returns the messages that went. */
async function pass(env: OfferEnv, ms: number) {
  const before = outbox.length;
  offset += ms;
  await env.objects.runDue();
  return outbox.slice(before);
}
const says = (env: OfferEnv, phone: string, text: string) => customerSays(env, phone, text);

const DAY = standardFareTestDate(20, "09:30");
const NEXT_DAY = standardFareTestDate(27, "09:30");
const toBfs = (address: string, date = DAY, time = "09:30") => ({ pickupAddress: address, dropoffAddress: BFS, airportCode: "BFS" as const, fromAirport: false, outboundDate: date, outboundTime: time });
const BHD = "George Best Belfast City Airport, Airport Rd, Belfast BT3 9JH";
const NEWRY = toBfs(taylor.address);
const TOO_DEAR = "that's too expensive";
const YEAR = new Date().getUTCFullYear() + 1;
const CHRISTMASES = [{ from: `${YEAR}-12-14`, to: `${YEAR + 1}-01-05`, label: "Christmas & New Year" }];
const OLD_OFFER = /\*5% off\*/;
const NEW_OFFER = /\*10% off your vehicle fare\*/;
const pence = (gbp: number) => Math.round(gbp * 100);

/**
 * Quoted while the owner's offer was still off, which he then switched on: the customer has a full-price quotation, and
 * "too expensive" is what brings the offer (#1398, #1455). An offer that goes with the quotation itself is #1458's, in
 * check-quotation-offer.ts.
 */
const firstQuotation = (env: OfferEnv, phone: string, draft: Parameters<typeof quotedNow>[2]) => whileOff(env, () => quotedNow(env, phone, draft));
async function whileOff<T>(env: OfferEnv, run: () => Promise<T>): Promise<T> {
  const saved = await env.TRACKING_STORE.get(PRICE_OFFER_SETTINGS_KEY);
  if (saved) await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify({ ...JSON.parse(saved), whatsapp: "off" }));
  const sent = await run();
  if (saved) await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, saved);
  return sent;
}

async function quoteAndObject(env: OfferEnv, phone = taylor.whatsappId, draft: Parameters<typeof firstQuotation>[2] = NEWRY) {
  const [quotation] = await firstQuotation(env, phone, draft);
  const original = await quoteRecordFor(env, quotation!.url!);
  offset += 5_000;
  const reply = await says(env, phone, TOO_DEAR);
  return { quotation: quotation!, original, reply };
}
async function sentOffer(env: OfferEnv, phone = taylor.whatsappId, draft: Parameters<typeof firstQuotation>[2] = NEWRY) {
  const first = await quoteAndObject(env, phone, draft);
  assert.equal(first.reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
  const messages = await pass(env, 3 * MINUTE);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.body, NEW_OFFER);
  return { ...first, message: messages[0]!, offered: await quoteRecordFor(env, messages[0]!.url!) };
}
async function pay(env: OfferEnv, record: QuickQuoteRecord, person = taylor) {
  const j = record.journey;
  const response = await worker.fetch(
    new Request("https://worker.invalid/payments", {
      method: "POST",
      headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json" },
      body: JSON.stringify({
        quickQuoteId: record.id,
        // A tampered amount is ignored: the server's own is charged.
        amount: 1,
        description: "Test",
        redirectUrl: "https://www.myairporttaxini.co.uk/booking-confirmed/",
        booking: {
          customerName: person.name, customerEmail: person.email, mobileNumber: person.mobile, pickupLabel: j.pickupAddress, dropoffLabel: j.dropoffAddress, tripLabel: "Airport transfer",
          tripDate: j.outboundDate, tripTime: j.outboundTime, returnDate: "", returnTime: "", returnJourney: false, passengers: j.passengers, suitcases: j.suitcases, vehicle: j.vehicleType,
          isAirportTrip: true, isFromAirport: false, airportCode: j.airportCode, flightNumber: "", returnFlightNumber: "", termsAcceptedAt: new Date().toISOString(),
        },
      }),
    }),
    env as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const rows = (env: OfferEnv) => env.sqlite.prepare("SELECT * FROM promotional_offers WHERE status <> 'withdrawn' ORDER BY issued_at").all() as Record<string, string | number | null>[];

/** The same mailbox written another way: one customer to the offer, separate to the site's hourly limit on saved quotes. */
let mailTags = 0;
/** The website's own offer (#1407), through its real quote and saved-quote routes. */
async function onWebsite(env: OfferEnv, from: string, email: string, date = DAY, time = "09:30", to = BFS) {
  await savePromotionalOfferSettings(env.DRIVER_DB, { website: "on", minutes: 24 * 60, minimumVehicleFareGbp: 0 }, new Date());
  const call = async (path: string, body: unknown) => {
    const response = await worker.fetch(new Request(`https://worker.invalid${path}`, { method: "POST", headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}` }, body: JSON.stringify(body) }), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const shown = (await call("/quote/calculate", { pickupAddress: from, dropoffAddress: to, outboundDate: date, outboundTime: time, returnJourney: false, passengers: 2, suitcases: 2, vehicleType: "Saloon", vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", includeSavedQuoteOffer: true })).body.savedQuoteOffer as WebsiteQuoteOffer | undefined;
  assert.ok(shown, "the website shows its offer for this journey");
  return call("/saved-quotes", {
    channel: "email", customerName: "", customerEmail: email.replace("@", `+${++mailTags}@`), claimOffer: true, offerTotalPence: shown.totalPence, pricing: { totalAmount: 1 },
    journey: { pickupLabel: from, dropoffLabel: to, airportCode: to === BHD ? "BHD" : "BFS", isAirportTrip: true, isFromAirport: false, tripDate: date, tripTime: time, returnJourney: false, passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", tripLabel: "Airport transfer" },
  });
}

const CENTRE = "14 Example Street, Belfast BT1 1AA";
const toBhd = (time = "09:30", date = DAY) => ({ ...toBfs(CENTRE, date, time), dropoffAddress: BHD, airportCode: "BHD" as const });
/** The owner's own city centre ↔ Belfast City Airport price (#1426), off or on, with a Belfast City minimum fare. */
async function cityEnv(on: boolean, minimum = 0, settings?: Partial<PriceOfferSettings>) {
  const env = await offerEnv(settings);
  await setCityPrice(env, on, minimum);
  return env;
}
async function setCityPrice(env: OfferEnv, on: boolean, minimum = 0) {
  const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
  await saveOwnerPricingSettings(env.TRACKING_STORE, { ...pricing, bhdMinimumSaloonFareGbp: minimum, cityCentreFare: { enabled: on, saloonFareGbp: 29, nightExtraGbp: 9 } });
}

async function main() {
  await check("off by default, and anything unreadable is off", async () => {
    for (const raw of [null, "on", {}, { whatsapp: true, quickReminder: "yes" }]) assert.deepEqual(parsePriceOfferSettings(raw), PRICE_OFFER_OFF);
    const broken = { get: async () => { throw new Error("down"); } } as unknown as KVNamespace;
    assert.deepEqual(await readPriceOfferSettings(broken), PRICE_OFFER_OFF);
    await assert.rejects(savePriceOfferSettings(broken, { whatsapp: "on", quickReminder: "on" }), "nothing is written over settings that can't be read");
  });

  await check("off: today's instant 5% offer, straight away, and nothing three minutes later", async () => {
    const env = await offerEnv({});
    const { reply } = await quoteAndObject(env);
    assert.equal(reply.length, 1);
    assert.match(reply[0]!.body, OLD_OFFER);
    assert.equal((await conversationOf(env, taylor.whatsappId)).priceOffer, undefined);
    assert.deepEqual([env.objects.all.size, rows(env).length], [0, 0], "no timer is set and nothing is recorded");
    assert.deepEqual(await pass(env, 10 * MINUTE), []);
  });

  await check("on: an acknowledgement at once, one 10% offer after three minutes, never the 5% one", async () => {
    const env = await offerEnv();
    const { original, reply } = await quoteAndObject(env);
    assert.deepEqual([reply.length, reply[0]!.body, reply[0]!.url], [1, PRICE_OFFER_ACKNOWLEDGEMENT, undefined]);
    assert.doesNotMatch(reply[0]!.body, /%|discount|offer|team|£/i, "a check, not a promise, and nobody is said to be looking");
    assert.deepEqual(await pass(env, 2 * MINUTE + 50_000), [], "not before three minutes");
    const [message, ...more] = await pass(env, 15_000);
    assert.equal(more.length, 0);
    const offered = await quoteRecordFor(env, message!.url!);
    assert.deepEqual([message!.type, message!.button, message!.footer], ["cta_url", "Book now", "Tap Book now to pay securely."]);
    assert.ok(message!.body.startsWith("If you're happy to book your journey now, I can offer you *10% off your vehicle fare*.\n\nOriginal price: £"));
    // Three amounts, each on its own line, and they add up.
    const lines = message!.body.split("\n").filter((l) => l.includes("price:") || l.startsWith("You save"));
    const amounts = lines.map((l) => pence(Number(/£([\d.]+)/.exec(l)![1])));
    assert.equal(amounts[0]! - amounts[1]!, amounts[2]!);
    assert.deepEqual([amounts[0], amounts[2]], [pence(original.quotedAmount), pence(offered.quotedAmount)]);
    // 10% of the vehicle fare exactly, never more: the airport access charge is not discounted.
    const access = pence(original.quotedAmount) - pence(original.calculatedAmount!);
    assert.ok(access > 0);
    assert.equal(amounts[1], Math.floor(pence(original.calculatedAmount!) / 10));
    assert.match(message!.body, /Airport charges and tolls stay the same\. Please book with this mobile number\.$/);
    // The deadline in the words is the stored one: 24 hours, or when the full-price quotation ends if that is sooner, as here.
    assert.ok(message!.body.includes(`*Offer valid until ${promotionalOfferUntilLabel(offered.expiresAt!).replace(/ /g, "\u00A0")}* (UK\u00A0time)`));
    const life = Date.parse(offered.expiresAt!) - Date.parse(offered.createdAt);
    assert.equal(offered.expiresAt, original.expiresAt);
    assert.ok(life > 23 * 60 * MINUTE && life < 24 * 60 * MINUTE, String(life / MINUTE));
    // The full-price quotation is exactly as it was.
    assert.deepEqual(await env.TRACKING_STORE.get(`quick-quote:id:${original.id}`, "json"), original);
    assert.doesNotMatch(outbox.map((m) => m.body).slice(-3).join("\n"), OLD_OFFER);
    assert.deepEqual(await pass(env, 60 * MINUTE), [], "one offer, no chaser");
    assert.equal(await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId), null, "the full-price reminder never follows an offer");
    // Nothing private reaches the booking page, and the table holds no name, address or number.
    const shown = toQuickQuotePublicSummary(offered);
    assert.deepEqual([shown.offer!.percent, shown.offer!.originalPence, shown.offer!.savingPence], [10, amounts[0], amounts[1]]);
    assert.doesNotMatch(JSON.stringify(shown), /claimId|fullPriceQuoteId/);
    const [row, ...others] = rows(env);
    assert.deepEqual([others.length, row!.source, row!.channel, row!.status, row!.delivery, row!.expires_at], [0, "whatsapp", "whatsapp", "issued", "accepted", offered.expiresAt]);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(`${taylor.whatsappId}|Newry|BT\\d`, "i"));
  });

  await check("owner only: his own phone gets the offer, customers keep today's 5%", async () => {
    const env = await offerEnv({ whatsapp: "owner" });
    assert.match((await quoteAndObject(env)).reply[0]!.body, OLD_OFFER);
    const owner = `44${OWNER_PHONE.replace(/\D/g, "").slice(1)}`;
    assert.equal((await quoteAndObject(env, owner, toBfs(casey.address))).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
  });

  await check("no second objection is needed, and repeating it changes nothing: one offer, one deadline", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    offset += 30_000;
    const again = await says(env, taylor.whatsappId, "still too dear");
    assert.doesNotMatch(again.map((m) => m.body).join(), /% off/);
    const first = await pass(env, 3 * MINUTE);
    assert.equal(first.filter((m) => NEW_OFFER.test(m.body)).length, 1);
    const stored = await quoteRecordFor(env, first[0]!.url!);
    const more = [...(await says(env, taylor.whatsappId, "too expensive")), ...(await pass(env, 5 * MINUTE))];
    assert.doesNotMatch(more.map((m) => m.body).join(), /% off/);
    assert.equal((await quoteRecordFor(env, first[0]!.url!)).expiresAt, stored.expiresAt);
  });

  await check("what the customer says while it is checked: thanks, thumbs up and reactions wait; a conversation is never interrupted", async () => {
    for (const text of ["ok", "Ok thanks", "thank you!", "👍", "yes please", "that's great, thanks", "[Reacted 👍]", "still too expensive", "ok 👍"]) assert.ok(leavesPriceOfferStanding(text), text);
    for (const text of ["no thanks", "stop", "is wifi included?", "can we go at 10 instead", "ok but can you do 5 people", "I've booked elsewhere", "can you speak to someone", "too expensive, what about an estate?", "[Voice note]"]) assert.ok(!leavesPriceOfferStanding(text), text);
    const waits = await offerEnv();
    await quoteAndObject(waits);
    offset += 20_000;
    await says(waits, taylor.whatsappId, "ok thanks");
    assert.ok((await pass(waits, 3 * MINUTE)).some((m) => NEW_OFFER.test(m.body)));
    for (const text of ["is wifi included?", "no thanks", "STOP"]) {
      const env = await offerEnv();
      await quoteAndObject(env);
      offset += 20_000;
      await says(env, taylor.whatsappId, text);
      assert.deepEqual(await pass(env, 3 * MINUTE), [], text);
    }
  });

  // --- #1455: a promised check is always answered ---
  const chaseAt = async (text: string, after: number) => {
    const env = await offerEnv();
    await quoteAndObject(env);
    await pass(env, after);
    return { env, reply: await says(env, taylor.whatsappId, text) };
  };

  await check("#1455: chasing the check, or confirming the same date, never cancels it: told it is still being checked, then the one offer on time", async () => {
    const same = new Date(`${DAY}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
    for (const text of ["?", "??", "any update?", "Any news on the price?", "you said you were checking", "hello?", "well?", "still waiting", "ok any update", same, `yes ${same}`, "the date is the same", "yes the date hasn't changed", "09:30"]) {
      const { env, reply } = await chaseAt(text, 60_000);
      assert.deepEqual(reply.map((m) => m.body), [PRICE_OFFER_STILL_CHECKING], text);
      assert.deepEqual(await pass(env, MINUTE), [], `${text}: a chase never brings the time forward`);
      const sent = await pass(env, MINUTE);
      assert.deepEqual([sent.length, NEW_OFFER.test(sent[0]?.body ?? "")], [1, true], `${text}: and never puts it back`);
      assert.deepEqual(await pass(env, 60 * MINUTE), [], text);
      assert.equal(rows(env).length, 1);
    }
  });

  await check("#1455: the reported chat: '?' just before it is due, then the date confirmed: one offer, no full-price reminder", async () => {
    const env = await offerEnv({ whatsapp: "on", quickReminder: "on" });
    await quoteAndObject(env);
    await pass(env, 3 * MINUTE - 2_000);
    assert.equal((await says(env, taylor.whatsappId, "?"))[0]!.body, PRICE_OFFER_STILL_CHECKING);
    assert.deepEqual(await says(env, taylor.whatsappId, "?"), [], "told once; the answer is what comes next");
    assert.deepEqual(await says(env, taylor.whatsappId, "yes same date"), []);
    const sent = await pass(env, 2_000);
    assert.deepEqual([sent.length, NEW_OFFER.test(sent[0]!.body)], [1, true]);
    assert.equal(await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId), null);
  });

  await check("#1455: the timer never fired: the next chase is answered by the check itself, and the timer later adds nothing", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    offset += 4 * MINUTE; // due, and nothing has run
    const answer = await says(env, taylor.whatsappId, "?");
    assert.deepEqual([answer.length, NEW_OFFER.test(answer[0]!.body)], [1, true]);
    assert.deepEqual(await pass(env, MINUTE), []);
    assert.equal(rows(env).length, 1);
    // Half an hour late, the customer is still answered: they are asking now.
    const late = await offerEnv();
    await quoteAndObject(late);
    offset += 30 * MINUTE;
    assert.match((await says(late, taylor.whatsappId, "any update?"))[0]!.body, NEW_OFFER);
  });

  await check("#1455: the timer very late: no offer, and the customer is told so once", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const sent = await pass(env, 14 * MINUTE);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body, /^Sorry for the delay\. I can't reduce the fare for this journey\. Your fixed fare of \*£/);
    assert.deepEqual([sent[0]!.button, rows(env).length], ["Book now", 0]);
    assert.deepEqual(await pass(env, 60 * MINUTE), []);
    assert.equal(await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId), null, "no reminder repeats that price");
  });

  await check("#1455: another question first: not interrupted, then the promised answer after five quiet minutes, or as soon as they chase", async () => {
    const quiet = await offerEnv();
    await quoteAndObject(quiet);
    offset += 20_000;
    await says(quiet, taylor.whatsappId, "is wifi included?");
    assert.deepEqual(await pass(quiet, 3 * MINUTE), []);
    assert.deepEqual(await pass(quiet, MINUTE), []);
    const sent = await pass(quiet, 2 * MINUTE);
    assert.deepEqual([sent.length, NEW_OFFER.test(sent[0]!.body)], [1, true]);
    const chased = await offerEnv();
    await quoteAndObject(chased);
    offset += 20_000;
    await says(chased, taylor.whatsappId, "is wifi included?");
    await pass(chased, 3 * MINUTE);
    const answer = await says(chased, taylor.whatsappId, "any update on the price?");
    assert.deepEqual([answer.length, NEW_OFFER.test(answer[0]!.body)], [1, true]);
    assert.deepEqual(await pass(chased, 30 * MINUTE), [], "one offer");
    assert.equal(rows(chased).length, 1);
    // A question, then a chase before it is due: they are waiting again, so it goes on time.
    const both = await offerEnv();
    await quoteAndObject(both);
    offset += 20_000;
    await says(both, taylor.whatsappId, "is wifi included?");
    offset += 20_000;
    await says(both, taylor.whatsappId, "?");
    assert.match((await pass(both, 3 * MINUTE))[0]!.body, NEW_OFFER);
  });

  await check("#1455: the full-price reminder never goes while the check is unanswered, nor after a plain no", async () => {
    const env = await offerEnv({ whatsapp: "on", quickReminder: "on" });
    await quoteAndObject(env);
    offset += 20_000;
    await says(env, taylor.whatsappId, "is wifi included?");
    const record = (await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId))!;
    await pass(env, 3 * MINUTE);
    assert.deepEqual(await sendWhatsAppFollowUpNow(env as never, record, { picture: false, now: new Date(clock() + 3 * MINUTE) }), { sent: false, reason: "price_check_unanswered" });
    const no = await offerEnv({ whatsapp: "on", quickReminder: "on" });
    const { original } = await quoteAndObject(no);
    await saveQuickQuote(no.TRACKING_STORE, { ...original, calculatedAmount: original.calculatedAmount! + 1, quotedAmount: original.quotedAmount + 1 });
    assert.match((await pass(no, 3 * MINUTE))[0]!.body, /I can't reduce the fare/);
    assert.equal(await getWhatsAppFollowUp(no.TRACKING_STORE, taylor.whatsappId), null);
  });

  await check("#1455: every offer switched off (when they chase), or the quotation ended, during the wait: a plain no, once, and never a price that no longer stands", async () => {
    const off = await offerEnv();
    await quoteAndObject(off);
    await savePriceOfferSettings(off.TRACKING_STORE, { whatsapp: "off", quickReminder: "off" });
    assert.deepEqual(await pass(off, 3 * MINUTE), [], "every offer off: nothing is sent unasked (#1398)");
    const sent = await says(off, taylor.whatsappId, "any update?");
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body, /^Thanks for waiting\. I've checked, and I can't reduce the fare for this journey\. Your fixed fare/);
    const ended = await offerEnv();
    const { original } = await quoteAndObject(ended);
    await saveQuickQuote(ended.TRACKING_STORE, { ...original, expiresAt: new Date(clock() + MINUTE).toISOString() });
    const over = await pass(ended, 3 * MINUTE);
    assert.equal(over.length, 1);
    assert.match(over[0]!.body, /^Thanks for waiting\. I've checked, and I can't reduce the fare for this journey\. /);
    assert.doesNotMatch(over[0]!.body, /£|still available/);
    assert.equal(over[0]!.url, undefined);
  });

  await check("#1455: declined, STOP, owner in the chat, payment started or a changed journey: nothing follows, even after a chase", async () => {
    const silent = async (name: string, change: (env: OfferEnv, original: QuickQuoteRecord) => Promise<unknown>) => {
      const env = await offerEnv();
      const { original } = await quoteAndObject(env);
      offset += 20_000;
      await change(env, original);
      const sent = [...(await pass(env, 3 * MINUTE)), ...(await pass(env, 20 * MINUTE))];
      assert.deepEqual(sent.filter((m) => /% off|can't reduce/.test(m.body)), [], name);
      assert.equal(rows(env).length, 0, name);
    };
    await silent("no thanks", (env) => says(env, taylor.whatsappId, "no thanks"));
    await silent("no thanks, then ?", async (env) => { await says(env, taylor.whatsappId, "no thanks"); await says(env, taylor.whatsappId, "?"); });
    await silent("stop", (env) => says(env, taylor.whatsappId, "STOP"));
    await silent("booked elsewhere", (env) => says(env, taylor.whatsappId, "I've booked elsewhere"));
    await silent("asks for a person", (env) => says(env, taylor.whatsappId, "can I speak to a person"));
    await silent("owner paused", (env) => env.TRACKING_STORE.put(`whatsapp:paused:${taylor.whatsappId}`, "owner"));
    await silent("paying", (env, original) => pay(env, original));
    for (const text of ["too expensive, no thanks", "too expensive, already booked elsewhere", "too dear, stop", "yes but half ten", "same date, five of us", "same day at 1000", "yes 3 bags", "too expensive, make it 11"]) {
      await silent(text, (env) => says(env, taylor.whatsappId, text));
      await silent(`${text}, then ?`, async (env) => { await says(env, taylor.whatsappId, text); offset += 4 * MINUTE; await says(env, taylor.whatsappId, "?"); });
    }
    await silent("another date", (env) => says(env, taylor.whatsappId, new Date(`${NEXT_DAY}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })));
  });

  await check("#1455: WhatsApp refused the offer: the next chase gets it; no clear answer: never a second", async () => {
    const refused = await offerEnv();
    await quoteAndObject(refused);
    whatsAppAnswers.push(400, 400);
    assert.deepEqual(await pass(refused, 3 * MINUTE), []);
    offset += MINUTE;
    const answer = await says(refused, taylor.whatsappId, "?");
    assert.deepEqual([answer.length, NEW_OFFER.test(answer[0]!.body), rows(refused).length], [1, true, 1]);
    const unclear = await offerEnv();
    await quoteAndObject(unclear);
    whatsAppAnswers.push("network");
    await pass(unclear, 3 * MINUTE);
    whatsAppAnswers.length = 0;
    assert.equal((await says(unclear, taylor.whatsappId, "?")).filter((m) => NEW_OFFER.test(m.body)).length, 0);
    assert.equal(rows(unclear).length, 1);
  });

  await check("#1455: the plain no is refused: still owed, tried again twice at most, or given when they chase; unclear: never again", async () => {
    const no = async () => {
      const env = await offerEnv({ whatsapp: "on", quickReminder: "off" });
      const { original } = await quoteAndObject(env);
      await saveQuickQuote(env.TRACKING_STORE, { ...original, calculatedAmount: original.calculatedAmount! + 1, quotedAmount: original.quotedAmount + 1 });
      return env;
    };
    const plainNo = (list: { body: string }[]) => list.filter((m) => /I can't reduce the fare/.test(m.body)).length;
    const again = await no();
    whatsAppAnswers.push(400, 400);
    assert.deepEqual(await pass(again, 3 * MINUTE), []);
    assert.ok((await conversationOf(again, taylor.whatsappId)).priceCheckOwed);
    assert.ok(await getWhatsAppFollowUp(again.TRACKING_STORE, taylor.whatsappId), "the reminder is not used up by an answer that never arrived");
    assert.equal(plainNo(await pass(again, MINUTE)), 1);
    assert.deepEqual(await pass(again, 60 * MINUTE), []);
    assert.equal(await getWhatsAppFollowUp(again.TRACKING_STORE, taylor.whatsappId), null);
    const always = await no();
    const before = whatsAppRequests.length;
    whatsAppAnswers.push(...Array(20).fill(400));
    for (let i = 0; i < 12; i += 1) await pass(always, 3 * MINUTE);
    whatsAppAnswers.length = 0;
    assert.equal(whatsAppRequests.length - before, 6, "three tries, each in its two forms");
    assert.equal(plainNo(await says(always, taylor.whatsappId, "?")), 1, "and the chase still gets it");
    assert.deepEqual(await pass(always, 60 * MINUTE), []);
    const unclear = await no();
    whatsAppAnswers.push("network");
    const sentBefore = outbox.length;
    for (let i = 0; i < 5; i += 1) await pass(unclear, 3 * MINUTE);
    whatsAppAnswers.length = 0;
    assert.equal(outbox.length, sentBefore);
    assert.equal(plainNo(await says(unclear, taylor.whatsappId, "?")), 0);
  });

  await check("#1455: a first objection that is also a refusal or a change promises no check, and a plain one later still can", async () => {
    for (const text of ["too expensive, no thanks", "too expensive, already booked elsewhere", "too expensive, make it 11"]) {
      const env = await offerEnv();
      await firstQuotation(env, taylor.whatsappId, NEWRY);
      offset += 5_000;
      const reply = await says(env, taylor.whatsappId, text);
      assert.equal(reply.length, 1, text);
      assert.doesNotMatch(reply[0]!.body, /flexibility|checking|% off/, text);
      assert.deepEqual((await pass(env, 20 * MINUTE)).filter((m) => /% off|can't reduce/.test(m.body)), [], text);
    }
    const env = await offerEnv();
    await firstQuotation(env, taylor.whatsappId, NEWRY);
    await says(env, taylor.whatsappId, "too expensive, no thanks");
    offset += MINUTE;
    assert.equal((await says(env, taylor.whatsappId, TOO_DEAR))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
  });

  await check("#1455: two chases at once when it is due, with the timer: one offer", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    offset += 3 * MINUTE;
    const before = outbox.length;
    await Promise.all([says(env, taylor.whatsappId, "?"), says(env, taylor.whatsappId, "any update?"), env.objects.runDue()]);
    await env.objects.runDue();
    assert.equal(outbox.slice(before).filter((m) => NEW_OFFER.test(m.body)).length, 1);
    assert.equal(rows(env).length, 1);
  });

  await check("#1455: the handover to the customer's chat fails: tried again, and still one offer", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const real = env.WHATSAPP_REPLY_RUNNER;
    let failures = 2;
    env.WHATSAPP_REPLY_RUNNER = { idFromName: (n: string) => n, get: (n: string) => (n === taylor.whatsappId && failures > 0 ? { fetch: async () => { failures -= 1; return new Response("busy", { status: 503 }); } } : real.get(n as never)) } as never;
    const sent = [...(await pass(env, 3 * MINUTE)), ...(await pass(env, MINUTE)), ...(await pass(env, MINUTE))];
    env.WHATSAPP_REPLY_RUNNER = real;
    assert.equal(sent.filter((m) => NEW_OFFER.test(m.body)).length, 1);
    const expected = errors.filter((e) => e.includes("price_offer_not_queued"));
    assert.equal(expected.length, 2);
    for (const e of expected) errors.splice(errors.indexOf(e), 1);
  });

  await check("#1455: with the live assistant: it is not asked about a chase, and re-confirming the same journey does not undo the quotation", async () => {
    const env = Object.assign(await offerEnv(), { WHATSAPP_CLAUDE_LED: "all", ANTHROPIC_API_KEY: "test-key" });
    const real = claudeLedClient.turn;
    let asked = 0;
    const answers: unknown[] = [];
    claudeLedClient.turn = (async () => { asked += 1; return answers.shift() ?? null; }) as typeof real;
    try {
      const [quotation] = await firstQuotation(env, taylor.whatsappId, NEWRY);
      answers.push({ action: "too_expensive", reply: "", updates: {} });
      assert.equal((await says(env, taylor.whatsappId, "It’s very expensive"))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      offset += 20_000;
      asked = 0;
      assert.equal((await says(env, taylor.whatsappId, "?"))[0]!.body, PRICE_OFFER_STILL_CHECKING);
      assert.equal(asked, 0);
      // Words the rules do not know: the assistant answers, and even if it "confirms" the same journey the quotation stands.
      answers.push({ action: "ready_to_confirm", reply: "Thanks, that's all noted.", updates: { date: DAY, time: "09:30" } });
      const [said] = await says(env, taylor.whatsappId, "aye that's the day we're travelling alright");
      assert.equal(said!.body, "Thanks, that's all noted.");
      const now = await conversationOf(env, taylor.whatsappId);
      assert.deepEqual([now.stage, now.lastQuoteUrl, now.priceOffer?.state], ["quoted", quotation!.url, "checking"]);
      const sent = [...(await pass(env, 3 * MINUTE)), ...(await pass(env, 5 * MINUTE))];
      assert.deepEqual([sent.length, NEW_OFFER.test(sent[0]!.body)], [1, true]);
    } finally {
      claudeLedClient.turn = real;
    }
  });

  await check("#1455: a check promised before this release is honoured, chased or not", async () => {
    for (const chase of [false, true]) {
      const env = await offerEnv();
      await quoteAndObject(env);
      const convo = await conversationOf(env, taylor.whatsappId);
      const { objectionAt: _o, ...old } = convo.priceOffer as { objectionAt?: string; state: "checking"; quoteId: string };
      await env.TRACKING_STORE.put(`whatsapp:convo:${taylor.whatsappId}`, JSON.stringify({ ...convo, priceOffer: old }));
      offset += 30_000;
      if (chase) assert.equal((await says(env, taylor.whatsappId, "?"))[0]!.body, PRICE_OFFER_STILL_CHECKING);
      assert.match((await pass(env, 3 * MINUTE))[0]!.body, NEW_OFFER);
    }
  });

  await check("#1455: a promise from before this release whose timer was lost: the chase is still answered", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const convo = await conversationOf(env, taylor.whatsappId);
    await env.TRACKING_STORE.put(`whatsapp:convo:${taylor.whatsappId}`, JSON.stringify({ ...convo, priceOffer: { state: "checking", quoteId: convo.priceOffer!.quoteId } }));
    offset += 5 * MINUTE;
    assert.match((await says(env, taylor.whatsappId, "?"))[0]!.body, NEW_OFFER);
  });

  await check("#1455: quoted from the WhatsApp form, Saloon and Estate: chased, then the one offer; a return is never promised a check", async () => {
    const submit = async (env: OfferEnv, extra: object) => {
      await env.TRACKING_STORE.put(quoteFormSessionKey("test-form"), JSON.stringify({ phone: taylor.whatsappId, draft: { passengers: 2, suitcases: 2, returnJourney: false, ...NEWRY, ...extra }, submitted: true, createdAt: new Date().toISOString() }));
      const before = outbox.length;
      await whileOff(env, () => processWhatsAppWebhook({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{ id: `wamid.form${clock()}`, from: taylor.whatsappId, timestamp: String(Math.floor(clock() / 1000)), type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ flow_token: "test-form" }) } } }] } }] }] }, env as never));
      const [quotation] = outbox.slice(before);
      offset += 5_000;
      return { vehicle: (await quoteRecordFor(env, quotation!.url!)).journey.vehicleType, reply: await says(env, taylor.whatsappId, "It’s very expensive") };
    };
    const vehicles: unknown[] = [];
    for (const extra of [{}, { suitcases: 4 }]) {
      const env = await offerEnv();
      const { vehicle, reply } = await submit(env, extra);
      vehicles.push(vehicle);
      assert.equal(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      await pass(env, 170_000);
      assert.equal((await says(env, taylor.whatsappId, "?"))[0]!.body, PRICE_OFFER_STILL_CHECKING);
      const sent = await pass(env, 10_000);
      assert.deepEqual([sent.length, NEW_OFFER.test(sent[0]!.body)], [1, true]);
    }
    assert.notEqual(vehicles[0], vehicles[1], String(vehicles));
    const back = await offerEnv();
    assert.notEqual((await submit(back, { returnJourney: true, returnDate: NEXT_DAY, returnTime: "12:00" })).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    assert.doesNotMatch((await says(back, taylor.whatsappId, "?"))[0]?.body ?? "", /still checking|% off/);
  });

  await check("#1455: what counts as a chase, the same journey, or something else", () => {
    const draft = { outboundDate: DAY, outboundTime: "09:30", passengers: 2, suitcases: 2, returnJourney: false, pickupAddress: taylor.address, dropoffAddress: BFS };
    const kind = (text: string) => priceCheckMessage(text, draft, new Date());
    for (const t of ["?", "hello??", "are you still there?", "any joy with the discount?", "did you check?", "how long will it take?"]) assert.equal(kind(t), "chase", t);
    for (const t of ["no change", "same date and time", "yes that's correct", "2 passengers"]) assert.equal(kind(t), "unchanged", t);
    for (const t of ["ok", "👍", "still too dear"]) assert.equal(kind(t), "standing", t);
    for (const t of ["no thanks", "stop", "I've booked elsewhere", "leave it", "too expensive, no thanks", "too expensive, already booked elsewhere", "too dear, leave it", "ok stop", "too expensive. STOP", "too expensive, I don't need it"]) assert.equal(kind(t), "declined", t);
    for (const t of ["is wifi included?", "too dear, can I speak to a person", "will it take 45 minutes?", "is wifi included for 2 people?", "any update on my booking?", "[Voice note]", "how long will it take to get to the airport?", "do you check bags?"]) assert.equal(kind(t), "other", t);
    // Any other detail, in words the rules read or not, is never taken for a confirmation.
    const [, , day] = DAY.split("-").map(Number), other = day! > 20 ? day! - 9 : day! + 5;
    for (const t of ["4 passengers", "10:30", "can we go at 10 instead", "too expensive for 4 people", `yes the ${other}th`, `yes same day ${other}`, "yes 9.45", "same, half ten", "same day at 1000", "same time quarter past nine", "same date, five of us", "yes 3", "yes 4 of us same date", "same date 3 bags", "yes, three suitcases", "same but 20 minutes later", "yes but the day after", "yes 9:30pm", "same time, make it an estate", "yes same time tomorrow", "too expensive, make it 11"]) assert.equal(kind(t), "change", t);
    for (const t of ["yes 9:30am, 2 people, 2 bags", "same date 9.30"]) assert.equal(kind(t), "unchanged", t);
    for (const t of ["£45 is too dear", "too expensive, make it a bit cheaper"]) assert.equal(kind(t), "standing", t);
  });

  await check("a chat that moved on still has its one offer for a later objection", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    offset += 20_000;
    await says(env, taylor.whatsappId, "is wifi included?");
    await pass(env, 3 * MINUTE);
    offset += MINUTE;
    assert.equal((await says(env, taylor.whatsappId, TOO_DEAR))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    assert.match((await pass(env, 3 * MINUTE))[0]!.body, NEW_OFFER);
  });

  await check("one offer to a customer: a changed time, date or route never earns another", async () => {
    const env = await offerEnv();
    await sentOffer(env);
    for (const draft of [toBfs(taylor.address, DAY, "11:00"), toBfs(taylor.address, NEXT_DAY), toBfs(casey.address, NEXT_DAY, "12:00")]) {
      offset += MINUTE;
      const { reply } = await quoteAndObject(env, taylor.whatsappId, draft);
      assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      assert.doesNotMatch(reply[0]!.body, /% off/);
      assert.deepEqual(await pass(env, 4 * MINUTE), []);
    }
    // Days later: the same date is still the same journey, another date is not.
    offset += 25 * 60 * MINUTE;
    assert.notEqual((await quoteAndObject(env, taylor.whatsappId, toBfs(taylor.address, DAY, "12:00"))).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    assert.equal((await quoteAndObject(env, taylor.whatsappId, toBfs(taylor.address, NEXT_DAY))).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    // Another customer is not affected.
    assert.equal((await quoteAndObject(env, casey.whatsappId, toBfs(casey.address))).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
  });

  await check("a new price while the old one is being checked: the old check is dropped, the new quote can have it", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const convo = await conversationOf(env, taylor.whatsappId);
    assert.equal(convo.priceOffer?.state, "checking");
    await env.TRACKING_STORE.put(`whatsapp:convo:${taylor.whatsappId}`, JSON.stringify({ ...convo, stage: "confirming", draft: { ...convo.draft, outboundTime: "12:00" } }));
    const [requoted] = await whileOff(env, () => says(env, taylor.whatsappId, "yes"));
    const now = await conversationOf(env, taylor.whatsappId);
    assert.deepEqual([now.priceOffer, now.discountOffered], [undefined, undefined]);
    offset += MINUTE;
    assert.equal((await says(env, taylor.whatsappId, TOO_DEAR))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    const offers = (await pass(env, 6 * MINUTE)).filter((m) => NEW_OFFER.test(m.body));
    assert.equal(offers.length, 1);
    assert.equal((await quoteRecordFor(env, offers[0]!.url!)).promotionalOffer!.fullPriceQuoteId, new URL(requoted!.url!).searchParams.get("id"));
  });

  await check("who never gets it: told the full price at once, with no check promised and no 5% either", async () => {
    const cases: Array<[string, Parameters<typeof firstQuotation>[2]]> = [
      ["return", { ...NEWRY, returnJourney: true, returnDate: NEXT_DAY, returnTime: "12:00" }],
      ["Belfast to Dublin Airport", { pickupAddress: robin.address, dropoffAddress: DUB, airportCode: "DUB", fromAirport: false, outboundDate: DAY, outboundTime: "09:30" }],
      ["Dublin Airport to Belfast", { pickupAddress: DUB, dropoffAddress: robin.address, airportCode: "DUB", fromAirport: true, outboundDate: DAY, outboundTime: "09:30" }],
      ["at the minimum fare", toBfs("27 Example Park, Antrim BT41 4AA")],
    ];
    for (const [name, draft] of cases) {
      const env = await offerEnv();
      const { reply } = await quoteAndObject(env, taylor.whatsappId, draft);
      assert.equal(reply.length, 1, name);
      assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, name);
      assert.doesNotMatch(reply[0]!.body, /% off/, name);
      assert.deepEqual(await pass(env, 4 * MINUTE), [], name);
    }
  });

  await check("New Year's Eve and New Year's Day are included, to the minute; the owner's other promotion dates are not", async () => {
    for (const [date, time] of [[`${YEAR}-12-31`, "00:00"], [`${YEAR}-12-31`, "23:59"], [`${YEAR + 1}-01-01`, "00:01"], [`${YEAR + 1}-01-01`, "23:55"]] as const) {
      const env = await offerEnv();
      const { offered, original } = await sentOffer(env, taylor.whatsappId, toBfs(taylor.address, date, time));
      assert.equal(pence(original.quotedAmount) - pence(offered.quotedAmount), Math.floor(pence(original.calculatedAmount!) / 10), "10% of the ordinary holiday price");
      const paid = await pay(env, offered);
      assert.deepEqual([paid.status, checkouts.get(String(paid.body.checkoutId))?.amount], [200, offered.quotedAmount], `${date} ${time} ${JSON.stringify(paid.body)}`);
    }
    for (const [date, time] of [[`${YEAR}-12-30`, "23:59"], [`${YEAR + 1}-01-02`, "00:00"], [`${YEAR}-12-25`, "12:00"]] as const) {
      const env = await offerEnv();
      const { reply } = await quoteAndObject(env, taylor.whatsappId, toBfs(taylor.address, date, time));
      assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, date);
      assert.doesNotMatch(reply[0]!.body, /% off/, date);
      assert.deepEqual(await pass(env, 4 * MINUTE), [], date);
    }
  });

  await check("one record for both channels: website then WhatsApp, WhatsApp then website, and both at once", async () => {
    // Website first. WhatsApp promises nothing, whoever asks and however the address is written.
    const first = await offerEnv();
    assert.equal((await onWebsite(first, taylor.address, taylor.email)).status, 200);
    for (const draft of [NEWRY, toBfs(taylor.address, DAY, "15:00"), toBfs(taylor.address.toUpperCase().replace(/,/g, " "))]) {
      offset += MINUTE;
      const { reply } = await quoteAndObject(first, taylor.whatsappId, draft);
      assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
      assert.doesNotMatch(reply[0]!.body, /% off/);
    }
    assert.deepEqual((await pass(first, 4 * MINUTE)).filter((m) => NEW_OFFER.test(m.body)), []);
    assert.deepEqual(rows(first).map((r) => r.source), ["website"]);

    // WhatsApp first. The website refuses, and its ordinary saved quote is not affected.
    const second = await offerEnv();
    await sentOffer(second);
    const refused = await onWebsite(second, taylor.address, taylor.email, DAY, "15:00");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(String(refused.body.error), /already been sent for this journey/);
    assert.deepEqual(rows(second).map((r) => r.source), ["whatsapp"]);

    // The website claims it during the three minutes. The customer is told plainly, and has one offer.
    const during = await offerEnv();
    await quoteAndObject(during);
    assert.equal((await onWebsite(during, taylor.address, taylor.email)).status, 200);
    const told = await pass(during, 3 * MINUTE);
    assert.equal(told.length, 1);
    assert.match(told[0]!.body, /^Thanks for waiting/);
    assert.equal(rows(during).length, 1);

    // The same moment.
    const both = await offerEnv();
    await quoteAndObject(both);
    offset += 3 * MINUTE;
    const before = outbox.length;
    const [website] = await Promise.all([onWebsite(both, taylor.address, taylor.email), both.objects.runDue()]);
    const whatsApp = outbox.slice(before).filter((m) => NEW_OFFER.test(m.body)).length;
    assert.equal(rows(both).length, 1);
    assert.equal(Number(website.status === 200) + whatsApp, 1, "exactly one channel gave it");

    // Past every earlier check, the claim alone decides: five at the same moment, one quotation.
    const race = await offerEnv();
    const [quotation] = await firstQuotation(race, taylor.whatsappId, NEWRY);
    const full = await quoteRecordFor(race, quotation!.url!);
    const ready = { ok: true as const, amounts: { percent: 10, originalPence: 9000, vehicleFarePence: 8700, savingPence: 870, totalPence: 8130 }, expiresAt: new Date(clock() + 30 * MINUTE).toISOString(), identity: { journeyKey: "j", placeKey: "p", pickupDate: DAY, contactHash: "c" } };
    const issued = await Promise.all(Array.from({ length: 5 }, () => issueWhatsAppPriceOffer(race as never, full, ready, new Date())));
    assert.deepEqual([issued.filter(Boolean).length, rows(race).length], [1, 1]);
  });

  await check("one identity on both channels: aliases and a changed time never earn a second offer; neighbours are told apart", async () => {
    const door = /\d+/.exec(taylor.address)![0], noPostcode = taylor.address.replace(/,?\s*BT\d+\s*\d[A-Z]{2}/i, "");
    assert.notEqual(noPostcode, taylor.address);
    // Website first, then WhatsApp written another way and at another time, from someone else's number; and the other way round.
    for (const alias of [noPostcode, taylor.address.toUpperCase().replace(/,/g, " ")]) {
      const env = await offerEnv();
      assert.equal((await onWebsite(env, taylor.address, taylor.email)).status, 200);
      const { reply } = await quoteAndObject(env, casey.whatsappId, toBfs(alias, DAY, "15:00"));
      assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, alias);
      const back = await offerEnv();
      await sentOffer(back, taylor.whatsappId, toBfs(alias));
      assert.equal((await onWebsite(back, taylor.address, casey.email, DAY, "15:00")).status, 409, alias);
      assert.deepEqual([rows(env).length, rows(back).length], [1, 1]);
    }
    // Next door, the same day and airport, one on each channel.
    const neighbours = await offerEnv();
    await sentOffer(neighbours);
    assert.equal((await onWebsite(neighbours, taylor.address.replace(door, String(Number(door) + 2)), casey.email)).status, 200);
    assert.equal(rows(neighbours).length, 2);
    // No house number: no check is promised and nothing is sent. The full price stands.
    const vague = await offerEnv();
    const { reply, original } = await quoteAndObject(vague, taylor.whatsappId, toBfs(taylor.address.replace(door, "").trim()));
    assert.doesNotMatch(reply[0]!.body, /% off|flexibility/);
    assert.deepEqual([(await pass(vague, 4 * MINUTE)).length, rows(vague).length, original.status], [0, 0, "open"]);
    // Known limit: two guests of one hotel, the same day and airport, share one offer, whatever the time.
    const hotel = await offerEnv();
    await sentOffer(hotel, taylor.whatsappId, toBfs("Example Hotel, Newry BT34 1AA"));
    assert.equal((await onWebsite(hotel, "Example Hotel, 5 Example Street, Newry BT34 1AA", casey.email, DAY, "18:00")).status, 409);
    // One number is one customer, however it is written.
    const secret = "test-only-pepper";
    assert.equal(await promotionalOfferContactHash("whatsapp", `+${taylor.whatsappId}`, secret), await promotionalOfferContactHash("whatsapp", taylor.mobile, secret));
  });

  await check("the owner's city centre ↔ Belfast City price (#1426), off or on: the same price on both channels and at payment, offered on his price and held to his minimums without it", async () => {
    // Off: the fare is at his minimum already, so neither channel offers anything.
    for (const [on, time, minimum, full] of [[false, "09:30", 0, 33], [false, "02:30", 0, 36]] as const) {
      const env = await cityEnv(on, minimum), name = `${on} ${time} ${minimum}`;
      const { reply, original } = await quoteAndObject(env, taylor.whatsappId, toBhd(time));
      assert.equal(original.quotedAmount, full, name);
      assert.doesNotMatch(reply[0]!.body, /% off|flexibility/, name);
      assert.deepEqual(await pass(env, 4 * MINUTE), [], name);
      await assert.rejects(onWebsite(env, CENTRE, casey.email, DAY, time, BHD), /the website shows its offer/, name);
      assert.equal(rows(env).length, 0, name);
      assert.equal((await pay(env, original)).status, 200, name);
      assert.equal([...checkouts.values()].at(-1)!.amount, full, name);
    }

    // On (owner, 31 Dec 2026): offered whatever his minimum fares are. The £4 airport charge inside the price is not reduced.
    for (const [time, minimum, full, lower] of [["09:30", 0, 29, 26.5], ["09:30", 37, 29, 26.5], ["02:30", 37, 38, 34.6]] as const) {
      const app = await cityEnv(true, minimum), web = await cityEnv(true, minimum), name = `on ${time} ${minimum}`;
      const sent = await sentOffer(app, taylor.whatsappId, toBhd(time));
      assert.deepEqual([sent.original.quotedAmount, sent.offered.quotedAmount], [full, lower], name);
      assert.equal((await onWebsite(web, CENTRE, casey.email, DAY, time, BHD)).status, 200, name);
      assert.equal(rows(web)[0]!.total_pence, pence(lower), name);
      assert.equal((await pay(app, sent.offered)).status, 200, name);
      assert.equal([...checkouts.values()].at(-1)!.amount, lower, name);
    }

    // On, at night: £38 is £34 of fare and £4 of airport charge. Only the fare is reduced.
    const night = await cityEnv(true);
    const { original, offered } = await sentOffer(night, taylor.whatsappId, toBhd("02:30"));
    assert.deepEqual([original.quotedAmount, offered.quotedAmount], [38, 34.6]);
    assert.equal((await onWebsite(night, CENTRE, casey.email, DAY, "03:00", BHD)).body.code, "offer_used");
    assert.equal(rows(night).length, 1);
    // He switches his price off afterwards: a price already sent is the price that is paid.
    await setCityPrice(night, false);
    offset += 23 * 60 * MINUTE;
    assert.equal((await pay(night, offered)).status, 200);
    assert.equal([...checkouts.values()].at(-1)!.amount, 34.6);

    // The website first, for the same money, and then nothing on WhatsApp.
    const web = await cityEnv(true);
    const claimed = await onWebsite(web, CENTRE, casey.email, DAY, "02:30", BHD);
    assert.equal(claimed.status, 200);
    assert.deepEqual([rows(web)[0]!.original_pence, rows(web)[0]!.saving_pence, rows(web)[0]!.total_pence], [3800, 340, 3460]);
    const after = await quoteAndObject(web, taylor.whatsappId, toBhd("04:00"));
    assert.doesNotMatch(after.reply[0]!.body, /% off|flexibility/);
    assert.equal(rows(web).length, 1);

    // Past its deadline: refused, and the full price is still there.
    // The length is the owner's one setting, for WhatsApp as for the website.
    const late = await cityEnv(true);
    await savePromotionalOfferSettings(late.DRIVER_DB, { website: "on", minutes: 30, minimumVehicleFareGbp: 0 }, new Date(clock()));
    const expired = await sentOffer(late, taylor.whatsappId, toBhd("02:30"));
    offset += 30 * MINUTE;
    assert.notEqual((await pay(late, expired.offered)).status, 200);
    assert.equal((await pay(late, expired.original)).status, 200);
    assert.equal([...checkouts.values()].at(-1)!.amount, 38);

    // His price switched on or off while the fare is being checked: the quoted price has moved, so no offer goes.
    for (const on of [true, false]) {
      const env = await cityEnv(on);
      await quoteAndObject(env, taylor.whatsappId, toBhd("02:30"));
      await setCityPrice(env, !on);
      const told = await pass(env, 3 * MINUTE);
      assert.ok(told.every((m) => !NEW_OFFER.test(m.body)), String(on));
      assert.equal(rows(env).length, 0);
    }

    // Both New Year dates, on: only the vehicle fare is reduced.
    for (const date of [`${YEAR}-12-31`, `${YEAR + 1}-01-01`]) {
      const env = await cityEnv(true);
      const eve = await sentOffer(env, taylor.whatsappId, toBhd("02:30", date));
      const row = rows(env)[0]!;
      assert.equal(row.original_pence, pence(eve.original.quotedAmount), date);
      assert.equal(row.saving_pence, Math.round((Number(row.original_pence) - 400) * 0.1), date);
      assert.ok(Number(row.total_pence) - 400 >= 3000, date);
      assert.equal((await pay(env, eve.offered)).status, 200, date);
      assert.equal(pence([...checkouts.values()].at(-1)!.amount), row.total_pence, date);
    }
  });

  await check("the owner's £57 city centre ↔ Belfast International price (#1432): the same offer on both channels, to the penny, and at payment", async () => {
    const bfsEnv = async (minimum: number) => {
      const env = await offerEnv();
      const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
      await saveOwnerPricingSettings(env.TRACKING_STORE, { ...pricing, bfsMinimumSaloonFareGbp: minimum, bfsCityCentreFare: { enabled: true, saloonFareGbp: 57, nightExtraGbp: 0 } });
      return env;
    };
    const app = await bfsEnv(45), web = await bfsEnv(45);
    const { original, offered } = await sentOffer(app, taylor.whatsappId, toBfs(CENTRE));
    assert.equal(original.quotedAmount, 57);
    assert.equal((await onWebsite(web, CENTRE, casey.email)).status, 200);
    const money = (env: OfferEnv) => [rows(env)[0]!.original_pence, rows(env)[0]!.saving_pence, rows(env)[0]!.total_pence];
    assert.deepEqual(money(app), money(web));
    assert.equal(rows(app)[0]!.total_pence, pence(offered.quotedAmount));
    assert.equal((await pay(app, offered)).status, 200);
    assert.equal([...checkouts.values()].at(-1)!.amount, offered.quotedAmount);
    console.log(`    £57 with a £45 minimum: £${offered.quotedAmount.toFixed(2)} on both channels`);

    // Owner, 31 Dec 2026: allowed on this price even where 10% off goes below his ordinary minimum, alike on both.
    const under = await bfsEnv(50), underWeb = await bfsEnv(50);
    const low = await sentOffer(under, taylor.whatsappId, toBfs(CENTRE));
    assert.equal(low.offered.quotedAmount, 51.8);
    assert.equal((await onWebsite(underWeb, CENTRE, casey.email)).status, 200);
    assert.deepEqual(money(under), money(underWeb));
    assert.equal((await pay(under, low.offered)).status, 200);
    assert.equal([...checkouts.values()].at(-1)!.amount, 51.8);

    // A building with a name and no number, and one offer for it whichever channel is first.
    const hall = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS", named = await bfsEnv(49);
    const byApp = await sentOffer(named, taylor.whatsappId, toBfs(hall));
    assert.equal(byApp.offered.quotedAmount, 51.8);
    assert.equal((await pay(named, byApp.offered)).status, 200);
    assert.equal((await onWebsite(named, "City Hall, Belfast BT1 5GS", casey.email)).body.code, "offer_used");
    assert.equal(rows(named).length, 1);
  });

  await check("no table, no key or no answer from it: no offer, no promise, and never the 5% one", async () => {
    for (const broken of ["table", "key", "short key", "database"] as const) {
      const env = await offerEnv();
      if (broken === "table") env.sqlite.exec("DROP TABLE promotional_offers");
      if (broken === "key") env.SAVED_QUOTE_OFFER_HASH_SECRET = "";
      if (broken === "short key") env.SAVED_QUOTE_OFFER_HASH_SECRET = "too-short";
      if (broken === "database") (env as { DRIVER_DB?: unknown }).DRIVER_DB = undefined;
      const { reply } = await quoteAndObject(env);
      assert.doesNotMatch(reply[0]!.body, /% off|flexibility/, broken);
      assert.deepEqual(await pass(env, 4 * MINUTE), [], broken);
      const shown = (await (await handleOwnerPriceOffer(new Request("https://x/owner/whatsapp-centre/price-offer"), env as never)).json()) as { serverReady: boolean };
      assert.equal(shown.serverReady, false, broken);
    }
    // The key lost after an offer has gone: that price can't be paid, the full one can.
    const lost = await offerEnv();
    const { original, offered } = await sentOffer(lost);
    lost.SAVED_QUOTE_OFFER_HASH_SECRET = "";
    assert.notEqual((await pay(lost, offered)).status, 200);
    assert.equal((await pay(lost, original)).status, 200);
    // The promo code key is not the offer's: changing it does nothing to an offer already sent.
    const other = await offerEnv();
    const sent = await sentOffer(other);
    other.PROMO_HASH_SECRET = "";
    assert.equal((await pay(other, sent.offered)).status, 200);
    errors.length = 0; // each of these is logged, as it should be
  });

  await check("what the quotation itself must be: open, one way, at the calculator's own price, with time left", async () => {
    const refused = async (name: string, change: (q: QuickQuoteRecord) => QuickQuoteRecord, draft = NEWRY) => {
      const env = await offerEnv();
      const [quotation] = await firstQuotation(env, taylor.whatsappId, draft);
      const record = await quoteRecordFor(env, quotation!.url!);
      await saveQuickQuote(env.TRACKING_STORE, change(record));
      offset += 5_000;
      const [reply] = await says(env, taylor.whatsappId, TOO_DEAR);
      assert.notEqual(reply!.body, PRICE_OFFER_ACKNOWLEDGEMENT, name);
      assert.doesNotMatch(reply!.body, /% off/, name);
    };
    await refused("payment page open", (q) => ({ ...q, status: "checkout_created" }));
    await refused("already reduced", (q) => ({ ...q, discountType: "percent", discountValue: 5 }));
    await refused("the owner's own price", (q) => ({ ...q, createdByOwner: true }));
    await refused("a price typed in", (q) => ({ ...q, pricingSource: "owner-manual" }));
    await refused("price no longer the calculator's", (q) => ({ ...q, calculatedAmount: q.calculatedAmount! + 1, quotedAmount: q.quotedAmount + 1 }));
    await refused("four minutes left", (q) => ({ ...q, expiresAt: new Date(clock() + 4 * MINUTE).toISOString() }));
    // The owner's own smallest fare for offers applies here too.
    const floor = await offerEnv();
    await savePromotionalOfferSettings(floor.DRIVER_DB, { website: "off", minutes: 30, minimumVehicleFareGbp: 500 }, new Date());
    assert.notEqual((await quoteAndObject(floor)).reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    // A quotation with twenty minutes left ends the offer with it.
    const short = await offerEnv();
    const [quotation] = await firstQuotation(short, taylor.whatsappId, NEWRY);
    const ends = new Date(clock() + 20 * MINUTE).toISOString();
    await saveQuickQuote(short.TRACKING_STORE, { ...(await quoteRecordFor(short, quotation!.url!)), expiresAt: ends });
    offset += 5_000;
    await says(short, taylor.whatsappId, TOO_DEAR);
    assert.equal((await quoteRecordFor(short, (await pass(short, 3 * MINUTE))[0]!.url!)).expiresAt, ends);
  });

  await check("no longer possible when it comes to it: told plainly, with the price that still stands", async () => {
    const env = await offerEnv();
    const { original } = await quoteAndObject(env);
    // The quotation is re-checked against itself: here the stored fare no longer matches the calculator's.
    await saveQuickQuote(env.TRACKING_STORE, { ...original, calculatedAmount: original.calculatedAmount! + 1, quotedAmount: original.quotedAmount + 1 });
    const sent = await pass(env, 3 * MINUTE);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body, /^Thanks for waiting\. I've checked, and I can't reduce the fare for this journey\. Your fixed fare of \*£/);
    assert.equal(sent[0]!.url, (await conversationOf(env, taylor.whatsappId)).lastQuoteUrl);
    assert.doesNotMatch(sent[0]!.body, /%/);
  });

  await check("stopped before it goes: owner steps in, switch off, emergency stop, payment started, too late, no timer", async () => {
    const stopped = async (name: string, change: (env: OfferEnv, original: QuickQuoteRecord) => Promise<void>, wait = 3 * MINUTE) => {
      const env = await offerEnv();
      const { original } = await quoteAndObject(env);
      await change(env, original);
      assert.deepEqual((await pass(env, wait)).filter((m) => NEW_OFFER.test(m.body)), [], name);
      return env;
    };
    await stopped("paused", async (env) => { await env.TRACKING_STORE.put(`whatsapp:paused:${taylor.whatsappId}`, "owner"); });
    await stopped("switched off", async (env) => { await savePriceOfferSettings(env.TRACKING_STORE, { whatsapp: "off", quickReminder: "off" }); });
    await stopped("emergency stop", async (env) => { await env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName("whatsapp-centre")).fetch("https://x/centre/stop", { method: "POST", body: JSON.stringify({ on: true }) }); });
    await stopped("paying", async (env, original) => { const paid = await pay(env, original); assert.equal(paid.status, 200, JSON.stringify(paid.body)); });
    await stopped("too late", async () => {}, 14 * MINUTE);
    const none = await offerEnv();
    (none as { WHATSAPP_REPLY_RUNNER?: unknown }).WHATSAPP_REPLY_RUNNER = undefined;
    const { reply } = await quoteAndObject(none);
    assert.doesNotMatch(reply[0]!.body, /% off|flexibility/, "no timer, no promise");
  });

  await check("the same job run twice, or two webhooks at once: one offer", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const timer = [...env.objects.all].find(([name]) => name.startsWith("price-offer:"))![1];
    const job = timer.data.get("offer:due");
    offset += 3 * MINUTE;
    const before = outbox.length;
    const runner = env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName(taylor.whatsappId));
    for (let i = 0; i < 3; i += 1) await runner.fetch("https://x/enqueue", { method: "POST", body: JSON.stringify(job) });
    await env.objects.runDue();
    assert.equal(outbox.slice(before).filter((m) => NEW_OFFER.test(m.body)).length, 1);
    assert.equal(rows(env).length, 1);
  });

  await check("WhatsApp refuses it: the offer is closed and the full price stands. No clear answer: never sent again", async () => {
    const refused = await offerEnv();
    const { original } = await quoteAndObject(refused);
    whatsAppAnswers.push(400, 400);
    assert.deepEqual(await pass(refused, 3 * MINUTE), []);
    const convo = await conversationOf(refused, taylor.whatsappId);
    assert.ok(convo.lastQuoteUrl!.includes(original.id) && convo.lastQuoteAmountLabel === original.quotedAmountLabel && !convo.priceOffer);
    const records = [...(refused.TRACKING_STORE as unknown as { data: Map<string, string> }).data].filter(([k]) => k.startsWith("quick-quote:id:")).map(([, v]) => JSON.parse(v) as QuickQuoteRecord);
    assert.deepEqual(records.filter((r) => r.promotionalOffer).map((r) => r.status), ["cancelled"]);
    assert.equal(rows(refused).length, 0, "withdrawn: they may still have one");
    const unclear = await offerEnv();
    await quoteAndObject(unclear);
    whatsAppAnswers.push("network");
    const before = outbox.length;
    await pass(unclear, 3 * MINUTE);
    await pass(unclear, 10 * MINUTE);
    assert.equal(outbox.length, before);
    whatsAppAnswers.length = 0;
  });

  await check("payment: the server charges the offer to the penny until it ends, then refuses it, and the full price still works", async () => {
    const env = await offerEnv();
    const { offered, original } = await sentOffer(env);
    const left = Date.parse(offered.expiresAt!) - clock();
    offset += left - 1_000; // one second before the end
    const inTime = await pay(env, offered);
    assert.equal(inTime.status, 200, JSON.stringify(inTime.body));
    assert.equal(checkouts.get(String(inTime.body.checkoutId))!.amount, offered.quotedAmount);

    // Nothing saved yet: 30 minutes, never the longest by accident.
    for (const json of [null] as (string | null)[]) {
      const unset = await offerEnv();
      unset.sqlite.exec("DELETE FROM promotional_offer_settings");
      if (json) unset.sqlite.prepare("INSERT INTO promotional_offer_settings (id, json, updated_at) VALUES (1, ?, '2026-12-31')").run(json);
      const { offered: short } = await sentOffer(unset);
      assert.equal(Date.parse(short.expiresAt!) - Date.parse(short.createdAt), 30 * MINUTE, String(json));
    }

    // Saved, and can't be read: it may have held the promotion's end (1 Jan 2027), so no offer is promised or made.
    for (const json of ["not json", '{"website":"on"}', "[]", "null", '{"website":"on","minutes":1440,"minimumVehicleFareGbp":0,"endsAt":"soon"}']) {
      const unread = await offerEnv();
      unread.sqlite.prepare("UPDATE promotional_offer_settings SET json = ?").run(json);
      const { reply } = await quoteAndObject(unread);
      assert.doesNotMatch(reply.map((m) => m.body).join("\n"), new RegExp(`10% off|${PRICE_OFFER_ACKNOWLEDGEMENT}`), json);
      await pass(unread, 3 * MINUTE);
      assert.equal(rows(unread).length, 0, json);
    }

    // At 24 hours the full-price quotation ends with it: refused, and the page offers a new quote instead of a dead link.
    const day = await offerEnv();
    const whole = await sentOffer(day);
    offset += Date.parse(whole.offered.expiresAt!) - clock();
    const over = await pay(day, whole.offered);
    assert.deepEqual([over.status, over.body.offerEnded, over.body.fullPrice], [410, true, undefined], JSON.stringify(over.body));

    // Shorter, when the owner chooses it, and the full price outlives it.
    const late = await offerEnv();
    await savePromotionalOfferSettings(late.DRIVER_DB, { website: "on", minutes: 30, minimumVehicleFareGbp: 0 }, new Date());
    const second = await sentOffer(late);
    offset += Date.parse(second.offered.expiresAt!) - clock(); // the end exactly
    const count = checkouts.size;
    const after = await pay(late, second.offered);
    assert.equal(after.status, 410, JSON.stringify(after.body));
    assert.equal(checkouts.size, count, "no payment page was made");
    const full = await pay(late, second.original);
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(checkouts.get(String(full.body.checkoutId))!.amount, original.quotedAmount);
    // "Book it" after the end points to the full-price quotation, never the link that has run out.
    await says(late, taylor.whatsappId, "too expensive");
    const convo = await conversationOf(late, taylor.whatsappId);
    assert.ok(convo.lastQuoteUrl!.includes(second.original.id));
    assert.equal(convo.lastQuoteAmountLabel, second.original.quotedAmountLabel);
  });

  await check("payment: two tabs at once open one payment page, and only the number it was sent to can use it", async () => {
    const env = await offerEnv();
    const { offered } = await sentOffer(env);
    const wrong = await pay(env, offered, casey);
    assert.equal(wrong.status, 409);
    assert.match(String(wrong.body.error), /mobile number it was sent to/);
    const count = checkouts.size;
    slowPayments = 30;
    const both = await Promise.all([pay(env, offered), pay(env, offered)]);
    slowPayments = 0;
    assert.equal(checkouts.size, count + 1, JSON.stringify(both.map((b) => b.body)));
    assert.deepEqual(both.map((b) => b.status).sort(), [200, 409]);
    const again = await pay(env, offered);
    assert.deepEqual([again.status, checkouts.size], [200, count + 1], "a later tap gets the same page");
    // Storage elsewhere that has not caught up: refused, never a second page.
    await saveQuickQuote(env.TRACKING_STORE, offered);
    const behind = await pay(env, offered);
    assert.deepEqual([behind.status, behind.body.error, checkouts.size], [409, OFFER_IN_USE_MESSAGE, count + 1]);
  });

  await check("payment: another date never keeps the offer", async () => {
    const env = await offerEnv();
    const { offered } = await sentOffer(env);
    const response = await worker.fetch(new Request("https://worker.invalid/quick-quotes/reschedule", { method: "POST", headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json" }, body: JSON.stringify({ id: offered.id, outboundDate: NEXT_DAY, outboundTime: "10:00" }) }), env as never, {} as never);
    assert.deepEqual([response.status, ((await response.json()) as { error: string }).error], [409, OFFER_FIXED_TIME_MESSAGE]);
  });

  await check("paid: used once, and each channel's figures count only its own", async () => {
    const env = await offerEnv();
    const { offered } = await sentOffer(env);
    const { claimId, amounts } = offered.promotionalOffer!;
    const booked = { claimId, source: "whatsapp" as const, percent: 10, originalFareGbp: amounts.originalPence / 100, savingGbp: amounts.savingPence / 100 };
    const redeem = (bookingReference: string) => redeemOfferForBooking(env as never, { offer: booked, bookingReference, alertOwner: async () => {} });
    assert.deepEqual([await redeem("MAT-0101"), await redeem("MAT-0101"), await redeem("MAT-0102")], ["redeemed", "already", "conflict"]);
    await saveQuickQuote(env.TRACKING_STORE, offered);
    assert.equal((await pay(env, offered)).status, 409);
    const mine = await promotionalOfferStats(env.DRIVER_DB, new Date(), "whatsapp"), website = await promotionalOfferStats(env.DRIVER_DB, new Date());
    assert.deepEqual([mine.issued, mine.booked, mine.savingGbp, mine.revenueGbp, website.issued], [1, 1, offered.discountAmount, offered.quotedAmount, 0]);
  });

  await check("the five-minute reminder: one, after five quiet minutes, in the owner's words; off is as before", async () => {
    const env = await offerEnv({ whatsapp: "off", quickReminder: "on" });
    const [quotation] = await firstQuotation(env, taylor.whatsappId, NEWRY);
    const record = await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId);
    assert.equal(Date.parse(record!.dueAt) - Date.parse(record!.lastCustomerAt), 5 * MINUTE);
    const store = withMetadata(env.TRACKING_STORE);
    await store.put(`whatsapp:followup:${taylor.whatsappId}`, JSON.stringify(record), { metadata: { dueAt: record!.dueAt } });
    const live = { ...env, TRACKING_STORE: store };
    offset += 4 * MINUTE;
    await processWhatsAppFollowUps(live as never, new Date());
    assert.deepEqual(await pass(env, 0), [], "not early");
    offset += 2 * MINUTE;
    const before = outbox.length;
    await processWhatsAppFollowUps(live as never, new Date());
    await env.objects.runDue();
    const [reminder, ...more] = outbox.slice(before);
    assert.equal(more.length, 0);
    assert.ok(reminder!.body.startsWith(QUICK_REMINDER_QUESTION), reminder!.body);
    assert.doesNotMatch(reminder!.body, /%|discount|offer/i);
    assert.equal(reminder!.url, quotation!.url);
    offset += 10 * MINUTE;
    await processWhatsAppFollowUps(live as never, new Date());
    assert.deepEqual(await pass(env, 0), [], "one reminder for a quotation");
    const off = await offerEnv({});
    await firstQuotation(off, taylor.whatsappId, NEWRY);
    const usual = await getWhatsAppFollowUp(off.TRACKING_STORE, taylor.whatsappId);
    assert.equal(Date.parse(usual!.dueAt) - Date.parse(usual!.lastCustomerAt), 60 * MINUTE);
    assert.equal("quick" in usual!, false);
  });

  await check("the assistant is told the truth about the offer, and never a 5% one that was not made", async () => {
    const issued = whatsAppPriceOfferNote({ state: "issued", quoteId: "q", url: "u", expiresAt: "2026-12-30T17:25:40.000Z", originalUrl: "o", originalAmountLabel: "£70" });
    assert.match(issued, /one-time discount offer.*Wednesday 30 December( 2026)?, 5:25pm UK time.*can't be extended/);
    for (const state of ["checking", "none"] as const) assert.match(whatsAppPriceOfferNote({ state, quoteId: "q" }), /[Nn]ever .*offer, promise or hint/);
    for (const note of [issued, whatsAppPriceOfferNote({ state: "none", quoteId: "q" })]) assert.doesNotMatch(note, /5%/);
  });

  await check("the words, exactly", () => {
    const amounts = { percent: 10, originalPence: 7000, vehicleFarePence: 6600, savingPence: 660, totalPence: 6340 };
    const label = promotionalOfferUntilLabel("2026-12-30T17:25:59.000Z").replace(/ /g, "\u00A0");
    assert.match(label, /^Wednesday\u00A030\u00A0December.*,\u00A05:25pm$/, "never rounded forward");
    assert.equal(buildPriceOfferText(amounts, "2026-12-30T17:25:59.000Z"), `If you're happy to book your journey now, I can offer you *10% off your vehicle fare*.\n\nOriginal price: £70\nYou save: £6.60\nNew price: *£63.40*\n\n*Offer valid until ${label}* (UK\u00A0time)\n\n10% off your £66 vehicle fare. Airport charges and tolls stay the same. Please book with this mobile number.`);
    assert.ok(buildPriceOfferText({ ...amounts, vehicleFarePence: 7000 }, "2026-12-30T17:25:00.000Z").endsWith("\n\nPlease book with this mobile number."));
  });

  await check("the owner's switches: saved strictly, stated in full, owner key only", async () => {
    const env = await offerEnv({});
    const ask = (method: string, body?: unknown) => handleOwnerPriceOffer(new Request("https://x/owner/whatsapp-centre/price-offer", { method, ...(body ? { body: JSON.stringify(body) } : {}) }), env as never);
    assert.equal((await ask("POST", { settings: { whatsapp: "on" } })).status, 400);
    assert.equal((await ask("POST", { settings: { whatsapp: "always", quickReminder: "on" } })).status, 400);
    const saved = (await (await ask("POST", { settings: { whatsapp: "owner", quickReminder: "on" } })).json()) as { change: string };
    assert.equal(saved.change, "10% offer: Off → Owner only; Five-minute reminder: Off → On");
    const shown = (await (await ask("GET")).json()) as { settings: PriceOfferSettings; serverReady: boolean; audit: unknown[] };
    assert.deepEqual([shown.settings.whatsapp, shown.settings.quickReminder, shown.serverReady, shown.audit.length], ["owner", "on", true, 1]);
    const noKey = await worker.fetch(new Request("https://worker.invalid/owner/whatsapp-centre/price-offer"), { ...env, OWNER_ACCESS_KEY: "test-owner" } as never, {} as never);
    assert.equal(noKey.status, 401);
  });

  await check("24 hours is saved, but a pickup less than 24 hours away gets 30 minutes", async () => {
    const pickup = parseLondonLocalDateTime(NEXT_DAY, "09:30")!.getTime();
    assert.ok(pickup - 20 * 3_600_000 > Date.now(), "the test's clock only goes forward");
    offset += pickup - 20 * 3_600_000 - Date.now();
    const env = await offerEnv();
    await saveBookingSettings(env.TRACKING_STORE, { minimumBookingNoticeHours: 2 });
    const { offered } = await sentOffer(env, taylor.whatsappId, toBfs(taylor.address, NEXT_DAY));
    const life = Date.parse(offered.expiresAt!) - Date.parse(offered.createdAt);
    assert.ok(life > 29 * MINUTE && life <= 30 * MINUTE + 5_000, String(life / MINUTE));
  });

  await check("one offers table: no record of offers is kept anywhere else", () => {
    for (const file of ["price-offer", "price-offer-timer", "whatsapp-reply-runner"]) assert.doesNotMatch(readFileSync(`workers/addresses/src/${file}.ts`, "utf8"), /offer:(?:entries|checkout|result)|INSERT INTO/, file);
  });

  assert.deepEqual(errors, [], "no unexpected errors");
  realLog(`\n${groups} groups passed`);
}

/** The harness's storage keeps no list details. This adds them, as Cloudflare does. */
function withMetadata(store: KVNamespace): KVNamespace {
  const meta = new Map<string, unknown>();
  return new Proxy(store, {
    get(target, key) {
      if (key === "put") return async (name: string, value: string, options?: { metadata?: unknown }) => { if (options?.metadata) meta.set(name, options.metadata); await target.put(name, value); };
      if (key === "list") return async (options: { prefix?: string }) => { const page = await target.list(options); return { ...page, keys: page.keys.map((k) => ({ ...k, metadata: meta.get(k.name) })) }; };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

void main().then(() => process.exit(0), (error) => { realLog(error); realLog(errors.slice(-5)); process.exit(1); });
