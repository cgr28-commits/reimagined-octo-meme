/**
 * The delayed 10% WhatsApp price offer (issue #1398), end to end with fictional customers.
 *
 *   npm run test:safe -- scripts/check-price-offer.ts
 *
 * Real: the calculator, Quick Quotes, the assistant's webhook, the reply runner with its alarms, the
 * offer ledger and the payment endpoint. Stand-ins: storage, the clock, WhatsApp, maps and SumUp. Nothing
 * is sent, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PRICE_OFFER_ACKNOWLEDGEMENT, PRICE_OFFER_FIXED_JOURNEY, QUICK_REMINDER_QUESTION, buildPriceOfferText, isPriceOfferBlackoutDate, leavesPriceOfferStanding,
  mayBeBelfastDublin, priceOfferDeadline, priceOfferFor, whatsAppPriceOfferNote,
} from "../shared/price-offer";
import { PRICE_OFFER_OFF, PRICE_OFFER_SETTINGS_KEY, parsePriceOfferSettings, type PriceOfferSettings } from "../shared/price-offer-settings";
import { toQuickQuotePublicSummary, type QuickQuoteRecord } from "../shared/quick-quote";
import { handleOwnerPriceOffer, readPriceOfferSettings, savePriceOfferSettings } from "../workers/addresses/src/price-offer";
import { priceOfferResults } from "../workers/addresses/src/price-offer-results";
import { markQuickQuotePaid, saveQuickQuote } from "../workers/addresses/src/quick-quote-store";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import worker from "../workers/addresses/src/index";
import { WhatsAppReplyRunner } from "../workers/addresses/src/whatsapp-reply-runner";
import { getWhatsAppFollowUp } from "../workers/addresses/src/whatsapp-follow-up";
import { processWhatsAppFollowUps } from "../workers/addresses/src/whatsapp-handlers";
import {
  alex, BFS, casey, channelEnv, conversationOf, customerSays, DUB, firstQuotation, installOutsideStandIns, OWNER_PHONE, outbox, quoteRecordFor,
  robin, taylor, whatsAppAnswers, type ChannelEnv,
} from "./lib/fare-explanation-harness";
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
let slowPayments = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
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

type OfferEnv = ChannelEnv & { WHATSAPP_REPLY_RUNNER: DurableObjectNamespace; SUMUP_API_KEY: string; SUMUP_MERCHANT_CODE: string; objects: ReturnType<typeof runners> };
async function offerEnv(settings: Partial<PriceOfferSettings> = { whatsapp: "on" }, options: Parameters<typeof channelEnv>[1] = {}, explain: Parameters<typeof channelEnv>[0] = {}): Promise<OfferEnv> {
  offset += 11_000;
  const env = (await channelEnv(explain, options)) as OfferEnv;
  // As on the live site: Belfast airport access is always part of the fare.
  const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
  pricing.terminalAccess = { ...pricing.terminalAccess, alwaysIncluded: true };
  await saveOwnerPricingSettings(env.TRACKING_STORE, pricing);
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
const NEWRY = toBfs(taylor.address);
const TOO_DEAR = "that's too expensive";
const OLD_OFFER = /\*5% off\*/;
const NEW_OFFER = /\*10% off your journey fare\*/;
const pence = (gbp: number) => Math.round(gbp * 100);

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
          isAirportTrip: true, isFromAirport: false, airportCode: "BFS", flightNumber: "", returnFlightNumber: "", termsAcceptedAt: new Date().toISOString(),
        },
      }),
    }),
    env as never,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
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
    assert.equal(env.objects.all.size, 0, "no offer ledger is touched");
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
    assert.ok(message!.body.startsWith("If you're happy to book your journey now, I can offer you *10% off your journey fare*.\n\nOriginal price: £"));
    // Three amounts, each on its own line, and they add up.
    const lines = message!.body.split("\n").filter((l) => l.includes("price:") || l.startsWith("You save"));
    const amounts = lines.map((l) => pence(Number(/£([\d.]+)/.exec(l)![1])));
    assert.equal(amounts[0]! - amounts[1]!, amounts[2]!);
    assert.deepEqual([amounts[0], amounts[2]], [pence(original.quotedAmount), pence(offered.quotedAmount)]);
    // 10% of the vehicle fare exactly, never more: the airport access charge is not discounted.
    const access = pence(original.quotedAmount) - pence(original.calculatedAmount!);
    assert.ok(access > 0);
    assert.equal(amounts[1], Math.floor(pence(original.calculatedAmount!) / 10));
    assert.match(message!.body, new RegExp(`Tolls and airport charges of £${access / 100} are included and stay the same\\.`));
    // The deadline in the words is the stored one: 30 minutes from issue.
    assert.ok(message!.body.includes(`*Offer valid until ${priceOfferDeadline(offered.expiresAt!).replace(/ /g, "\u00A0")}* (UK\u00A0time)`));
    const life = Date.parse(offered.expiresAt!) - Date.parse(offered.createdAt);
    assert.ok(life <= 30 * MINUTE && life > 29.9 * MINUTE, `${life}`);
    // The full-price quotation is exactly as it was.
    assert.deepEqual(await env.TRACKING_STORE.get(`quick-quote:id:${original.id}`, "json"), original);
    assert.doesNotMatch(outbox.map((m) => m.body).slice(-3).join("\n"), OLD_OFFER);
    assert.deepEqual(await pass(env, 60 * MINUTE), [], "one offer, no chaser");
    assert.equal(await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId), null, "the full-price reminder never follows an offer");
    // Nothing private reaches the booking page.
    const shown = toQuickQuotePublicSummary(offered);
    assert.deepEqual(shown.priceOffer, { percent: 10, originalAmountLabel: original.quotedAmountLabel, savingLabel: offered.priceOffer!.savingLabel });
    assert.doesNotMatch(JSON.stringify(shown), /ledger|originalQuoteId/);
    assert.doesNotMatch(JSON.stringify(offered), new RegExp(taylor.whatsappId));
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

  await check("a new price while the old one is being checked: the old offer is dropped, the new quote can have it", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    offset += MINUTE;
    const { reply, original } = await quoteAndObject(env, taylor.whatsappId, toBfs(taylor.address, DAY, "12:00"));
    // Starting afresh, as NEW does: the earlier hold stands until its turn comes and it is let go.
    assert.doesNotMatch(reply[0]!.body, /% off/);
    const sent = await pass(env, 3 * MINUTE);
    assert.ok(sent.every((m) => !NEW_OFFER.test(m.body)), "never an offer on a price that has been replaced");
    assert.equal((await quoteRecordFor(env, `https://x.invalid/?id=${original.id}`)).status, "open");

    // The same chat, a changed time and a new price: the hold moves to the new quotation at once.
    const same = await offerEnv();
    await quoteAndObject(same);
    const convo = await conversationOf(same, taylor.whatsappId);
    assert.equal(convo.priceOffer?.state, "checking");
    await same.TRACKING_STORE.put(`whatsapp:convo:${taylor.whatsappId}`, JSON.stringify({ ...convo, stage: "confirming", draft: { ...convo.draft, outboundTime: "12:00" } }));
    const [requoted] = await says(same, taylor.whatsappId, "yes");
    assert.deepEqual([(await conversationOf(same, taylor.whatsappId)).priceOffer, (await conversationOf(same, taylor.whatsappId)).discountOffered], [undefined, undefined]);
    offset += MINUTE;
    assert.equal((await says(same, taylor.whatsappId, TOO_DEAR))[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT);
    const offers = (await pass(same, 3 * MINUTE)).filter((m) => NEW_OFFER.test(m.body));
    assert.equal(offers.length, 1);
    assert.equal((await quoteRecordFor(same, offers[0]!.url!)).priceOffer!.originalQuoteId, new URL(requoted!.url!).searchParams.get("id"));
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

  await check("31 December and 1 January: never offered, from midnight to midnight, by pickup date", async () => {
    for (const [date, blocked] of [["2026-12-30", false], ["2026-12-31", true], ["2027-01-01", true], ["2027-01-02", false], ["2031-12-31", true], ["2028-01-01", true], ["", false]] as const) assert.equal(isPriceOfferBlackoutDate(date), blocked, date);
    const year = new Date().getUTCFullYear() + 1;
    for (const [date, time] of [[`${year}-12-31`, "00:00"], [`${year}-12-31`, "23:59"], [`${year + 1}-01-01`, "00:01"], [`${year + 1}-01-01`, "23:55"]] as const) {
      const env = await offerEnv();
      const { original, reply } = await quoteAndObject(env, taylor.whatsappId, toBfs(taylor.address, date, time)).catch(() => ({ original: null, reply: [] }));
      if (original) assert.notEqual(reply[0]!.body, PRICE_OFFER_ACKNOWLEDGEMENT, date);
      assert.deepEqual((await pass(env, 4 * MINUTE)).filter((m) => NEW_OFFER.test(m.body)), []);
    }
  });

  await check("the rules themselves, one at a time", async () => {
    const env = await offerEnv();
    const [quotation] = await firstQuotation(env, taylor.whatsappId, NEWRY);
    const record = await quoteRecordFor(env, quotation!.url!);
    const now = new Date();
    const parts = { outboundFixedGbp: 0, wholePoundTotal: true, travelToPickupInFare: false };
    const fresh = { calculatedFareGbp: record.calculatedAmount!, specialPrice: false, fareParts: parts, minimumFareGbp: 30 };
    const reason = (change: Partial<QuickQuoteRecord>, price: Partial<typeof fresh> = {}) => {
      const result = priceOfferFor({ ...record, ...change }, { ...fresh, ...price }, now);
      return result.ok ? "ok" : result.reason;
    };
    const j = (change: Partial<QuickQuoteRecord["journey"]>) => ({ journey: { ...record.journey, ...change } });
    assert.equal(reason({}), "ok");
    assert.equal(reason({ status: "checkout_created" }), "not_open");
    assert.equal(reason({ status: "paid" }), "not_open");
    assert.equal(reason(j({ vehicleType: "Executive Saloon (1–4 passengers)" })), "vehicle");
    assert.equal(reason(j({ vehicleType: "Minibus (5–8 passengers)" })), "vehicle");
    assert.equal(reason({ pricingSource: "owner-manual" }), "not_calculator_price");
    assert.equal(reason({ createdByOwner: true }), "not_calculator_price");
    assert.equal(reason({ discountType: "percent", discountValue: 5 }), "already_discounted");
    assert.equal(reason({}, { specialPrice: true }), "special_price");
    assert.equal(reason(j({ eventTransfer: true })), "event");
    assert.equal(reason(j({ outboundTime: "" })), "no_schedule");
    assert.equal(reason({}, { calculatedFareGbp: fresh.calculatedFareGbp + 1 }), "price_changed");
    assert.equal(reason({}, { minimumFareGbp: record.calculatedAmount! }), "below_minimum");
    assert.equal(reason({}, { fareParts: null as never }), "fare_parts_unknown");
    assert.equal(reason({ quotedAmount: record.quotedAmount + 3 }), "fare_parts_unknown");
    assert.equal(reason({ expiresAt: new Date(now.getTime() + 9 * MINUTE).toISOString() }), "expiring");
    // An earlier end to the quotation is the offer's end too.
    const soon = new Date(now.getTime() + 20 * MINUTE).toISOString();
    const capped = priceOfferFor({ ...record, expiresAt: soon }, fresh, now);
    assert.ok(capped.ok && capped.expiresAt === soon);
    // Tolls inside the fare are not discounted, and part-pennies are never rounded up past 10%.
    const tolls = priceOfferFor({ ...record, calculatedAmount: 107, quotedAmount: 107, journey: { ...record.journey, expressDropOffFee: 0 } }, { ...fresh, calculatedFareGbp: 107, fareParts: { ...parts, outboundFixedGbp: 10.05 } }, now);
    assert.ok(tolls.ok && tolls.amounts.savingGbp === 9.69 && tolls.amounts.offerGbp === 97.31 && tolls.amounts.fixedChargesGbp === 10.05);
    // Belfast and Dublin by name, airport, or where the server placed them. Other routes are not caught.
    const ends = (pickupAddress: string, dropoffAddress: string, cities = {}) => mayBeBelfastDublin({ pickupAddress, dropoffAddress }, cities);
    assert.ok(ends(BFS, "Trinity College", { dropoffCity: "dublin" }));
    assert.ok(ends(DUB, "A hotel", { dropoffCity: "belfast" }));
    assert.ok(ends(alex.address, DUB), "Lisburn is in the Belfast service area: held back, never let through");
    assert.ok(!ends(taylor.address, DUB) && !ends(taylor.address, BFS) && !ends(casey.address, BFS));
  });

  await check("no longer possible when it comes to it: told plainly, with the price that still stands", async () => {
    const env = await offerEnv();
    const { original } = await quoteAndObject(env);
    const settings = JSON.parse((env.TRACKING_STORE as unknown as { data: Map<string, string> }).data.get("owner-pricing:settings") ?? "null");
    assert.ok(settings === null || typeof settings === "object");
    // The quotation is re-checked against itself: here the stored fare no longer matches the calculator's.
    await saveQuickQuote(env.TRACKING_STORE, { ...original, calculatedAmount: original.calculatedAmount! + 1, quotedAmount: original.quotedAmount + 1 });
    const sent = await pass(env, 3 * MINUTE);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body, /^Thanks for waiting\. I've checked, and I can't reduce the fare for this journey\. Your fixed fare of \*£/);
    assert.equal(sent[0]!.url, (await conversationOf(env, taylor.whatsappId)).lastQuoteUrl);
    assert.doesNotMatch(sent[0]!.body, /%/);
  });

  await check("stopped before it goes: owner steps in, switch off, emergency stop, payment started, too late, ledger out of reach", async () => {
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
    assert.doesNotMatch(reply[0]!.body, /% off|flexibility/, "no ledger, no promise");
  });

  await check("the same job run twice, or two webhooks at once: one offer", async () => {
    const env = await offerEnv();
    await quoteAndObject(env);
    const ledger = [...env.objects.all].find(([name]) => name.startsWith("price-offer:"))![1];
    const job = ledger.data.get("offer:due");
    offset += 3 * MINUTE;
    const before = outbox.length;
    const runner = env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName(taylor.whatsappId));
    for (let i = 0; i < 3; i += 1) await runner.fetch("https://x/enqueue", { method: "POST", body: JSON.stringify(job) });
    await env.objects.runDue();
    assert.equal(outbox.slice(before).filter((m) => NEW_OFFER.test(m.body)).length, 1);
    // The ledger itself: ten reservations at once, one is granted.
    const fresh = await offerEnv();
    const stub = fresh.WHATSAPP_REPLY_RUNNER.get(fresh.WHATSAPP_REPLY_RUNNER.idFromName("price-offer:test"));
    const asked = await Promise.all(Array.from({ length: 10 }, (_, i) => stub.fetch("https://x/offer/reserve", { method: "POST", body: JSON.stringify({ quoteId: `q${i}`, pickupDate: DAY, job: { ...(job as object), quoteId: `q${i}` } }) })));
    assert.equal(asked.filter((r) => r.status === 200).length, 1);
    // And issued once, whatever the chat says.
    const winner = `q${asked.findIndex((r) => r.status === 200)}`;
    const issue = () => stub.fetch("https://x/offer/issue", { method: "POST", body: JSON.stringify({ quoteId: winner }) });
    assert.deepEqual([(await issue()).status, (await issue()).status], [200, 409]);
  });

  await check("WhatsApp refuses it: the offer is closed and the full price stands. No clear answer: never sent again", async () => {
    const refused = await offerEnv();
    const { original } = await quoteAndObject(refused);
    whatsAppAnswers.push(400, 400);
    assert.deepEqual(await pass(refused, 3 * MINUTE), []);
    const convo = await conversationOf(refused, taylor.whatsappId);
    assert.ok(convo.lastQuoteUrl!.includes(original.id) && convo.lastQuoteAmountLabel === original.quotedAmountLabel && !convo.priceOffer);
    const records = [...(refused.TRACKING_STORE as unknown as { data: Map<string, string> }).data].filter(([k]) => k.startsWith("quick-quote:id:")).map(([, v]) => JSON.parse(v) as QuickQuoteRecord);
    assert.deepEqual(records.filter((r) => r.priceOffer).map((r) => r.status), ["cancelled"]);
    const unclear = await offerEnv();
    await quoteAndObject(unclear);
    whatsAppAnswers.push("network");
    const before = outbox.length;
    await pass(unclear, 3 * MINUTE);
    await pass(unclear, 10 * MINUTE);
    assert.equal(outbox.length, before);
    whatsAppAnswers.length = 0;
  });

  await check("payment: the server charges the offer to the penny until 30:00, then refuses it, and the full price still works", async () => {
    const env = await offerEnv();
    const { offered, original } = await sentOffer(env);
    const left = Date.parse(offered.expiresAt!) - clock();
    offset += left - 1_000; // one second before the end
    const inTime = await pay(env, offered);
    assert.equal(inTime.status, 200, JSON.stringify(inTime.body));
    assert.equal(checkouts.get(String(inTime.body.checkoutId))!.amount, offered.quotedAmount);

    const late = await offerEnv();
    const second = await sentOffer(late);
    offset += Date.parse(second.offered.expiresAt!) - clock(); // 30:00 exactly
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

  await check("payment: two tabs at once open one payment page, and a second tap gets the same one", async () => {
    const env = await offerEnv();
    const { offered } = await sentOffer(env);
    const count = checkouts.size;
    slowPayments = 30;
    const both = await Promise.all([pay(env, offered), pay(env, offered)]);
    slowPayments = 0;
    assert.equal(checkouts.size, count + 1, JSON.stringify(both.map((b) => b.body)));
    assert.deepEqual(both.map((b) => b.status).sort(), [200, 409]);
    const good = both.find((b) => b.status === 200)!;
    // Storage elsewhere that has not caught up still gets the same page.
    await saveQuickQuote(env.TRACKING_STORE, offered);
    const again = await pay(env, offered);
    assert.deepEqual([again.status, again.body.checkoutId, checkouts.size], [200, good.body.checkoutId, count + 1]);
  });

  await check("payment: another date never keeps the offer; 31 December is refused even if a record says otherwise", async () => {
    const env = await offerEnv();
    const { offered } = await sentOffer(env);
    const response = await worker.fetch(new Request("https://worker.invalid/quick-quotes/reschedule", { method: "POST", headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json" }, body: JSON.stringify({ id: offered.id, outboundDate: NEXT_DAY, outboundTime: "10:00" }) }), env as never, {} as never);
    assert.deepEqual([response.status, ((await response.json()) as { error: string }).error], [409, PRICE_OFFER_FIXED_JOURNEY]);
    const festive = { ...offered, journey: { ...offered.journey, outboundDate: `${new Date().getUTCFullYear() + 1}-12-31` } };
    await saveQuickQuote(env.TRACKING_STORE, festive);
    const refused = await pay(env, festive);
    assert.equal(refused.status, 409);
    assert.match(String(refused.body.error), /31 December or 1 January/);
  });

  await check("paid: no second page, the full-price quotation closes, and the owner's figures count it without saying who", async () => {
    const env = await offerEnv();
    const { offered, original } = await sentOffer(env);
    const store = withMetadata(env.TRACKING_STORE);
    const page = await pay(env, offered);
    await markQuickQuotePaid(store, offered.id, "TAAATEST105");
    assert.equal((await quoteRecordFor(env, `https://x.invalid/?id=${original.id}`)).status, "cancelled");
    assert.equal((await pay(env, offered)).status, 409);
    await saveQuickQuote(env.TRACKING_STORE, offered);
    const behind = await pay(env, offered);
    assert.equal(behind.body.checkoutId, page.body.checkoutId, "where storage has not caught up: the page already paid, never a new one");
    const after = await priceOfferResults(store);
    assert.deepEqual([after.issued, after.booked, after.discountGbp, after.bookedGbp], [1, 1, offered.discountAmount, offered.quotedAmount]);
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
    assert.match(issued, /10% offer.*Wednesday 30 December, 5:25pm UK time.*can't be extended/);
    for (const state of ["checking", "none"] as const) assert.match(whatsAppPriceOfferNote({ state, quoteId: "q" }), /[Nn]ever .*offer, promise or hint/);
    for (const note of [issued, whatsAppPriceOfferNote({ state: "none", quoteId: "q" })]) assert.doesNotMatch(note, /5%/);
  });

  await check("the deadline in words: UK time, summer and winter, midnight and noon, never rounded forward", () => {
    for (const [iso, words] of [
      ["2026-12-30T17:25:59.999Z", "Wednesday 30 December, 5:25pm"],
      ["2027-07-01T17:25:00.000Z", "Thursday 1 July, 6:25pm"],
      ["2027-01-05T00:05:00.000Z", "Tuesday 5 January, 12:05am"],
      ["2027-01-05T12:10:00.000Z", "Tuesday 5 January, 12:10pm"],
      ["2027-03-28T00:59:00.000Z", "Sunday 28 March, 12:59am"],
      ["2027-03-28T01:00:00.000Z", "Sunday 28 March, 2:00am"],
    ] as const) assert.equal(priceOfferDeadline(iso), words);
    const text = buildPriceOfferText({ originalGbp: 70, savingGbp: 6.6, offerGbp: 63.4, fixedChargesGbp: 0 }, "2026-12-30T17:25:00.000Z");
    assert.equal(text, "If you're happy to book your journey now, I can offer you *10% off your journey fare*.\n\nOriginal price: £70\nYou save: £6.60\nNew price: *£63.40*\n\n*Offer valid until Wednesday\u00A030\u00A0December,\u00A05:25pm* (UK\u00A0time)");
  });

  await check("the owner's switches: saved strictly, stated in full, owner key only", async () => {
    const env = await offerEnv({});
    const ask = (method: string, body?: unknown) => handleOwnerPriceOffer(new Request("https://x/owner/whatsapp-centre/price-offer", { method, ...(body ? { body: JSON.stringify(body) } : {}) }), env);
    assert.equal((await ask("POST", { settings: { whatsapp: "on" } })).status, 400);
    assert.equal((await ask("POST", { settings: { whatsapp: "always", quickReminder: "on" } })).status, 400);
    const saved = (await (await ask("POST", { settings: { whatsapp: "owner", quickReminder: "on" } })).json()) as { change: string };
    assert.equal(saved.change, "10% offer: Off → Owner only; Five-minute reminder: Off → On");
    const shown = (await (await ask("GET")).json()) as { settings: PriceOfferSettings; runnerReady: boolean; audit: unknown[] };
    assert.deepEqual([shown.settings.whatsapp, shown.settings.quickReminder, shown.runnerReady, shown.audit.length], ["owner", "on", true, 1]);
    const noKey = await worker.fetch(new Request("https://worker.invalid/owner/whatsapp-centre/price-offer"), { ...env, OWNER_ACCESS_KEY: "test-owner" } as never, {} as never);
    assert.equal(noKey.status, 401);
  });

  await check("only WhatsApp makes this offer: not the website, the emails or Olivia", () => {
    for (const file of ["quote-handlers", "voice-quote", "saved-quote-handlers", "quote-contact-followup"]) assert.doesNotMatch(readFileSync(`workers/addresses/src/${file}.ts`, "utf8"), /price-offer/, file);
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
