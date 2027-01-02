/**
 * The owner's offer with the quotation itself, on WhatsApp and from Olivia (issue #1458), with fictional customers.
 *
 *   npm run test:safe -- scripts/check-quotation-offer.ts
 *
 * Real: the calculator, the WhatsApp assistant's webhook, the phone's quote, link, provisional and after-call routes, the
 * website's offer, the payment route and the shared offers table (the exact migration, in SQLite). Stand-ins: storage, the
 * clock, WhatsApp, email, maps and the card service. Nothing is sent, called, charged or looked up outside.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { PRICE_OFFER_ACKNOWLEDGEMENT } from "../shared/price-offer";
import { PRICE_OFFER_SETTINGS_KEY } from "../shared/price-offer-settings";
import { DEFAULT_PROMO_SETTINGS } from "../shared/promo-code";
import { promotionalOfferDateExcluded, promotionalOfferUntilLabel, type WebsiteQuoteOffer } from "../shared/promotional-offer";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import { QUOTE_CARD_BODY_MAX } from "../shared/whatsapp-quote-card";
import { saveBelfastDublinOfferSettings } from "../workers/addresses/src/belfast-dublin-offer";
import worker from "../workers/addresses/src/index";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { savePromoSettings } from "../workers/addresses/src/promo-store";
import { savePromotionalOfferSettings } from "../workers/addresses/src/promotional-offer-store";
import { getBookingJob, listAllBookingJobs, saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { getWhatsAppFollowUp } from "../workers/addresses/src/whatsapp-follow-up";
import { sendWhatsAppFollowUpNow } from "../workers/addresses/src/whatsapp-handlers";
import { isolatedShortNoticeCoordinator } from "./fixtures/payment-coordinator";
import {
  alex, BFS, casey, channelEnv, conversationOf, customerSays, DUB, firstQuotation, installOutsideStandIns, morgan, nextFestive, outbox, OWNER_PHONE, quoteRecordFor, robin, taylor, whatsAppAnswers, type ChannelEnv,
} from "./lib/fare-explanation-harness";
import { d1 } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";

const RealDate = Date, MINUTE = 60_000, HOUR = 60 * MINUTE;
let offset = 0;
const clock = () => RealDate.now() + offset;
class TestDate extends RealDate {
  constructor(...args: unknown[]) { super(...((args.length ? args : [clock()]) as [string])); }
  static now() { return clock(); }
}
globalThis.Date = TestDate as DateConstructor;
installOutsideStandIns();
const outside = globalThis.fetch;
const pages: { id: string; amount: number; reference: string }[] = [];
const emails: { to: string; subject: string; text: string; html: string }[] = [];
const templates: { to: string; name: string; body: string[]; link: string }[] = [];
/** Next answers to an email or an approved message: a status refuses, "network" gives no answer. */
const emailAnswers: Array<number | "network"> = [], templateAnswers: Array<number | "network"> = [];
/** Paid look-ups: every map or route request. */
let lookups = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const body = () => JSON.parse(String(init?.body));
  if (/googleapis|route\/v1|osrm/.test(url.href)) lookups += 1;
  if (url.hostname === "api.resend.com") {
    const refused = emailAnswers.shift();
    if (refused === "network") throw new Error("socket closed");
    if (refused) return Response.json(refused === 500 ? { name: "application_error", message: "try later" } : refused === 422 ? { name: "validation_error", message: "refused" } : {}, { status: refused });
    const mail = body() as { to: string | string[]; subject: string; text?: string; html?: string };
    emails.push({ to: String(mail.to), subject: mail.subject, text: mail.text ?? "", html: mail.html ?? "" });
    return Response.json({ id: `email-${emails.length}` });
  }
  if (url.pathname.includes("/v1/configs/templates")) return Response.json({ waba_templates: [{ name: "mat_quote_link", status: "APPROVED", language: "en_GB" }] });
  if (url.pathname.endsWith("/messages") && body().type === "template") {
    const answer = templateAnswers.shift();
    if (answer === "network") throw new Error("socket closed");
    if (answer) return Response.json({ error: { message: "refused" } }, { status: answer });
    const message = body() as { to: string; template: { name: string; components: { type: string; parameters: { text?: string }[] }[] } };
    const part = (type: string) => message.template.components.find((c) => c.type === type)?.parameters.map((p) => String(p.text)) ?? [];
    templates.push({ to: message.to, name: message.template.name, body: part("body"), link: part("button")[0] ?? "" });
    return Response.json({ messages: [{ id: `wamid.template${templates.length}` }] });
  }
  if (url.hostname !== "api.sumup.com") return outside(input as string, init);
  if (init?.method === "POST") {
    const asked = body() as { checkout_reference: string; amount: number };
    pages.push({ id: `page-${pages.length + 1}`, amount: asked.amount, reference: asked.checkout_reference });
    const page = pages.at(-1)!;
    return Response.json({ id: page.id, checkout_reference: page.reference, amount: page.amount, status: "PENDING", hosted_checkout_url: `https://checkout.sumup.com/${page.id}` }, { status: 201 });
  }
  const page = pages.find((p) => url.pathname.endsWith(p.id));
  return page ? Response.json({ id: page.id, checkout_reference: page.reference, amount: page.amount, status: "PENDING" }) : Response.json({}, { status: 404 });
}) as typeof fetch;
const log = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) log(...args); };
console.warn = console.error = () => {};
let groups = 0;
async function check(name: string, run: () => Promise<void> | void) {
  offset += HOUR;
  await run();
  assert.deepEqual([whatsAppAnswers.length, emailAnswers.length, templateAnswers.length], [0, 0, 0], "every prepared answer was used");
  groups += 1;
  log(`OK  ${name}`);
}

type Mode = "off" | "owner" | "on";
type Env = ChannelEnv & { DRIVER_DB: ReturnType<typeof d1>; sqlite: DatabaseSync };
type Setup = { general?: Mode; route?: Mode; percent?: number; website?: "on" | "off"; minutes?: number; explain?: Parameters<typeof channelEnv>[0]; card?: "on" | "off" };
const YEAR = new Date().getUTCFullYear() + 1;
/** The owner's excluded dates in these tests: Christmas and New Year, this season and next. */
const EXCLUDED = [{ from: `${YEAR}-12-14`, to: `${YEAR + 1}-01-05`, label: "Christmas" }, { from: `${YEAR - 1}-12-14`, to: `${YEAR}-01-05`, label: "Christmas" }];
async function envWith({ general = "on", route = "on", percent = 10, website = "off", minutes = 24 * 60, explain = {}, card = "on" }: Setup = {}): Promise<Env> {
  offset += 61_000;
  const env = (await channelEnv(explain, { driveCharge: true, liveHolidays: true, card })) as Env;
  const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
  pricing.terminalAccess = { ...pricing.terminalAccess, alwaysIncluded: true };
  await saveOwnerPricingSettings(env.TRACKING_STORE, pricing);
  env.sqlite = new DatabaseSync(":memory:");
  for (const file of ["0005_promo_codes", "0010_promotional_offers"]) env.sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}.sql`, "utf8"));
  env.DRIVER_DB = d1(env.sqlite);
  await savePromoSettings(env.DRIVER_DB, { ...DEFAULT_PROMO_SETTINGS, blackoutDates: EXCLUDED, journeyBefore: null }, new Date());
  await savePromotionalOfferSettings(env.DRIVER_DB, { website, minutes, minimumVehicleFareGbp: 0 }, new Date());
  await switches(env, { general, route, percent, website });
  return Object.assign(env, {
    SAVED_QUOTE_OFFER_HASH_SECRET: "test-only-offer-key-0123456789-0123456789", QUOTE_RECEIPT_SECRET: "test-only-quote-receipt-secret", RESEND_API_KEY: "test-email", BOOKING_TO_EMAIL: "owner@example.invalid", BOOKING_FROM_EMAIL: "bookings@example.invalid",
    SHORT_NOTICE_DECISION_COORDINATOR: isolatedShortNoticeCoordinator(), SUMUP_API_KEY: "test-card", SUMUP_MERCHANT_CODE: "TESTCODE", OWNER_ACCESS_KEY: "test-owner-key", VOICE_ENABLE_BOOKING_TOOLS: "1", BOOKING_COUNTER: env.TRACKING_STORE,
  });
}
async function switches(env: Env, { general = "on", route = "on", percent = 10, website = "off" }: Setup) {
  await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify({ whatsapp: general, quickReminder: "on" }));
  await saveBelfastDublinOfferSettings(env.TRACKING_STORE, { website, whatsapp: route, percent });
}
const DAY = standardFareTestDate(20, "12:00"), LATER = standardFareTestDate(27, "12:00");
/**
 * Short notice on a fixed day, whatever today is: the synthetic clock is moved so the pickup, at 12:00 on `date`, is
 * `hours` away, and put back afterwards. Without this the "20 hours away" journey followed the real calendar, and on
 * a weekend, bank holiday or the Christmas period it became a request or lost the offer (failed on 1 Jan 2027).
 */
async function pickupHoursAway(date: string, hours: number, run: (t: Trip) => Promise<void>) {
  const kept = offset;
  offset += Date.parse(`${date}T12:00:00Z`) - hours * HOUR - clock();
  try {
    await run({ ...NEWRY, date, time: "12:00" });
  } finally {
    offset = kept;
  }
}
/** The first ordinary weekday (standard fares, not a holiday) from `from` that is or is not in his excluded dates. */
function shortNoticeDay(from: string, excluded: boolean): string {
  let date = standardFareTestDate(0, "12:00", new RealDate(`${from}T00:00:00Z`));
  for (let i = 0; promotionalOfferDateExcluded(date, EXCLUDED) !== excluded; i += 1) {
    if (i > 60) throw new Error(`no ${excluded ? "excluded" : "eligible"} ordinary weekday from ${from}`);
    date = standardFareTestDate(1, "12:00", new RealDate(`${date}T00:00:00Z`));
  }
  return date;
}
const pence = (gbp: number) => Math.round(gbp * 100);
type Row = Record<string, string | number | null>;
const rows = (env: Env) => env.sqlite.prepare("SELECT * FROM promotional_offers WHERE status <> 'withdrawn' ORDER BY issued_at").all() as Row[];

async function call(env: Env, path: string, body: unknown) {
  const response = await worker.fetch(
    new Request(`https://internal.invalid${path}`, { method: "POST", headers: { Origin: "https://www.myairporttaxini.co.uk", "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}` }, body: JSON.stringify(body) }),
    env as never, { waitUntil() {}, passThroughOnException() {} } as never,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
type Trip = { from: string; to: string; date?: string; time?: string; fromAirport?: boolean; airport: "DUB" | "BFS"; returnDate?: string; suitcases?: number };
const NEWRY: Trip = { from: taylor.address, to: BFS, airport: "BFS" };
const SOUTH: Trip = { from: robin.address, to: DUB, airport: "DUB" };
const NORTH: Trip = { from: DUB, to: robin.address, fromAirport: true, airport: "DUB" };
const draftOf = (t: Trip) => ({ pickupAddress: t.from, dropoffAddress: t.to, airportCode: t.airport, fromAirport: Boolean(t.fromAirport), outboundDate: t.date ?? DAY, outboundTime: t.time ?? "12:00", suitcases: t.suitcases ?? 2, ...(t.returnDate ? { returnJourney: true, returnDate: t.returnDate, returnTime: "12:00" } : {}) });
type Person = { name: string; email: string; mobile: string; whatsappId: string };
const pay = (env: Env, quote: QuickQuoteRecord, who: Person) => {
  const j = quote.journey;
  return call(env, "/payments", {
    quickQuoteId: quote.id, amount: 1, description: "Test", redirectUrl: "https://www.myairporttaxini.co.uk/booking-confirmed/",
    booking: { customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: j.pickupAddress, dropoffLabel: j.dropoffAddress, tripDate: j.outboundDate, tripTime: j.outboundTime, returnJourney: false, returnDate: "", returnTime: "", passengers: j.passengers, suitcases: j.suitcases, vehicle: j.vehicleType, isAirportTrip: true, isFromAirport: Boolean(j.fromAirport), airportCode: j.airportCode, flightNumber: "", returnFlightNumber: "", termsAcceptedAt: new Date().toISOString() },
  });
};
const byId = (env: Env, id: string) => quoteRecordFor(env, `https://x.invalid/?id=${id}`);
const OFFERED = /^\*(\d+)% off your vehicle fare\*\nOriginal price: £([\d.]+)\nYou save: £([\d.]+)\nNew price: \*£([\d.]+)\*\n\n\*Offer valid until /;

/** A quotation on WhatsApp, and the stored quotations behind it. */
async function quoted(env: Env, t: Trip = NEWRY, who: Person = taylor) {
  const sent = await firstQuotation(env, who.whatsappId, draftOf(t) as never);
  const quote = sent[0]?.url ? await quoteRecordFor(env, sent[0].url) : null;
  const full = quote?.promotionalOffer ? await byId(env, quote.promotionalOffer.fullPriceQuoteId) : quote;
  return { sent, message: sent[0]!, quote: quote!, full: full! };
}
/** The same chat, the same customer: one detail changed and confirmed. */
async function requoted(env: Env, change: object, who: Person = taylor) {
  const convo = await conversationOf(env, who.whatsappId);
  await env.TRACKING_STORE.put(`whatsapp:convo:${who.whatsappId}`, JSON.stringify({ ...convo, stage: "confirming", draft: { ...convo.draft, ...change } }));
  const [message] = await customerSays(env, who.whatsappId, "yes");
  return { message: message!, quote: await quoteRecordFor(env, message!.url!) };
}

const spoken = (env: Env, t: Trip = NEWRY, extra: object = {}) => call(env, "/voice/quote", {
  pickup: t.from, dropoff: t.to, date: t.date ?? DAY, time: t.time ?? "12:00", passengers: "2", suitcases: "2", returnJourney: t.returnDate ? "yes" : "no", ...(t.returnDate ? { returnDate: t.returnDate, returnTime: "12:00" } : {}), ...extra,
}).then((r) => r.body);
/** "Send it to the mobile I'm calling from." */
const sendTo = (env: Env, quoteId: string, who: Person, extra: object = {}) => call(env, "/voice/send-link", { quoteId, mobile: who.mobile, callerNumber: `+${who.whatsappId}`, name: who.name, channel: "whatsapp", ...extra }).then((r) => r.body);
/** An email or another number: read back, confirmed, then sent. */
async function confirmed(env: Env, body: Record<string, unknown>) {
  const asked = (await call(env, "/voice/send-link", body)).body;
  assert.ok(asked.confirmToken, JSON.stringify(asked));
  return (await call(env, "/voice/send-link", { ...body, confirmToken: asked.confirmToken, readBackAnswer: "yes" })).body;
}

async function main() {
  await check("WhatsApp, on: one quotation message with the full price, the saving, the price to pay, the deadline and its own Book now", async () => {
    const env = await envWith();
    const { sent, message, quote, full } = await quoted(env);
    assert.equal(sent.length, 1, "one message");
    const [, percent, original, saving, total] = OFFERED.exec(message.body)!;
    assert.deepEqual([percent, message.button, message.footer], ["10", "Book now", "Tap Book now to pay securely."]);
    assert.equal(pence(Number(original)) - pence(Number(saving)), pence(Number(total)));
    assert.deepEqual([pence(quote.quotedAmount), pence(full.quotedAmount)], [pence(Number(total)), pence(Number(original))]);
    // 10% of the vehicle fare only, and it says so. Never a tenth of the whole price.
    assert.equal(pence(Number(saving)), Math.floor(pence(full.calculatedAmount!) / 10));
    assert.ok(pence(Number(saving)) * 10 < pence(full.quotedAmount));
    assert.match(message.body, /10% off your £[\d.]+ vehicle fare\. Airport charges and tolls stay the same\. Please book with this mobile number\./);
    assert.ok(message.body.includes(promotionalOfferUntilLabel(quote.expiresAt!).replace(/ /g, "\u00A0")));
    for (const part of [`From: ${NEWRY.from}`, `To: ${NEWRY.to}`, "*What's included*"]) assert.ok(message.body.includes(part), part);
    assert.ok(message.body.length <= QUOTE_CARD_BODY_MAX);
    const [row, ...others] = rows(env);
    assert.deepEqual([others.length, row!.source, row!.channel, row!.delivery, row!.status, row!.expires_at, row!.total_pence], [0, "whatsapp", "whatsapp", "accepted", "issued", quote.expiresAt, pence(quote.quotedAmount)]);
    assert.deepEqual([full.status, full.discountType ?? "none"], ["open", "none"], "the full-price quotation is untouched");
    const paid = await pay(env, quote, taylor);
    assert.equal(paid.status, 200, JSON.stringify(paid.body));
    assert.equal(pence(pages.at(-1)!.amount), pence(quote.quotedAmount));
  });

  await check("no extra paid look-up: a quotation with an offer asks the map exactly as often as one without, on both channels", async () => {
    const count = async (run: () => Promise<unknown>) => { const before = lookups; await run(); return lookups - before; };
    // A new address each time: the calculator remembers the ones it has looked up.
    let door = 200;
    const fresh = () => ({ ...NEWRY, from: taylor.address.replace(/^\d+/, String(++door)) });
    assert.notEqual(fresh().from, taylor.address);
    const off = await envWith({ general: "off" }), on = await envWith();
    await quoted(off, fresh()); // the airport itself is looked up once
    const plain = await count(() => quoted(off, fresh()));
    assert.ok(plain > 0);
    assert.equal(await count(async () => assert.ok((await quoted(on, fresh())).quote.promotionalOffer)), plain);
    const phoneOff = await count(() => spoken(off, fresh()));
    assert.ok(phoneOff > 0);
    let quoteId = "";
    assert.equal(await count(async () => assert.equal((await spoken(on, fresh())).offer, true)), phoneOff);
    const env = await envWith();
    quoteId = (await spoken(env)).quoteId;
    assert.equal(await count(async () => assert.equal((await sendTo(env, quoteId, alex)).ok, true)), 0, "nor to send the link");
  });

  await check("WhatsApp: off is today's quotation, and owner only reaches only his own phone", async () => {
    for (const general of ["off", "owner"] as const) {
      const env = await envWith({ general });
      const { message, quote } = await quoted(env);
      assert.doesNotMatch(message.body, /% off|Offer valid|Original price/);
      assert.equal(quote.promotionalOffer, undefined);
      assert.equal(rows(env).length, 0);
    }
    const env = await envWith({ general: "owner" });
    const owner = { ...taylor, whatsappId: `44${OWNER_PHONE.replace(/\D/g, "").slice(1)}` };
    assert.match((await quoted(env, NEWRY, owner)).message.body, OFFERED);
  });

  await check("each route follows only its own WhatsApp switch and percentage, both ways, on WhatsApp and the phone; the website's switch counts for neither", async () => {
    for (const general of ["on", "off"] as const) for (const route of ["on", "off"] as const) for (const website of ["on", "off"] as const) {
      for (const [t, expected] of [[NEWRY, general === "on" ? 10 : null], [SOUTH, route === "on" ? 4 : null], [NORTH, route === "on" ? 4 : null]] as const) {
        const env = await envWith({ general, route, website, percent: 4 }), name = `${general} ${route} ${website} ${t.from}`;
        const said = await spoken(env, t);
        assert.equal(said.ok, true, name);
        assert.equal(said.offerPercent ?? null, expected, name);
        assert.equal(/percent off/.test(said.say), expected !== null, name);
        assert.equal(rows(env).length, 0, "nothing is claimed by saying it");
        const { message, quote, full } = await quoted(env, t, robin);
        assert.equal(Number(OFFERED.exec(message.body)?.[1] ?? 0), expected ?? 0, name);
        if (expected) {
          assert.equal(pence(full.quotedAmount) - pence(quote.quotedAmount), rows(env)[0]!.saving_pence);
          assert.equal(said.price, quote.quotedAmountLabel, "the same price on both channels");
        } else assert.doesNotMatch(message.body, /% off/);
      }
    }
  });

  await check("who doesn't get it: the ordinary quotation, on both channels, with nothing recorded", async () => {
    const env = await envWith({ minutes: 24 * 60 });
    for (const [why, t] of [
      ["a return", { ...NEWRY, returnDate: LATER }], ["no house number", { ...NEWRY, from: "Example Street, Newry" }], ["his excluded dates", { ...NEWRY, date: `${YEAR}-12-28` }],
    ] as const) {
      const { message, quote } = await quoted(env, t);
      assert.ok(quote, why);
      assert.doesNotMatch(message.body, /10% off|Offer valid/, why);
      const said = await spoken(env, t);
      assert.deepEqual([said.ok, said.offer, Boolean(said.bookingLink), /percent off/.test(said.say)], [true, undefined, true, false], why);
    }
    assert.equal(rows(env).length, 0);
    // His minimum fare still holds.
    const pricing = JSON.parse(JSON.stringify(await getOwnerPricingSettings(env.TRACKING_STORE)));
    const held = await envWith();
    await saveOwnerPricingSettings(held.TRACKING_STORE, { ...pricing, saloon: { ...pricing.saloon, minimumFareGbp: 250 }, saloonFormula: { ...pricing.saloonFormula, minimumFareGbp: 250 } });
    offset += 11_000;
    assert.equal((await quoted(held)).quote.promotionalOffer, undefined);
    assert.equal((await spoken(held)).offer, undefined);
  });

  await check("New Year's Eve is included: the offer and the metered fare are one message, at the price to pay", async () => {
    const env = await envWith({ explain: { whatsapp: "on", phone: "on" } });
    const t = { ...NEWRY, date: nextFestive("12-31") };
    const { sent, message, quote } = await quoted(env, t);
    assert.match(message.body, OFFERED);
    assert.match(sent.map((m) => m.body).join("\n"), /[Mm]eter/);
    assert.ok(message.body.length <= QUOTE_CARD_BODY_MAX);
    const everything = sent.map((m) => m.body).join("\n");
    assert.ok(everything.includes(quote.quotedAmountLabel));
    assert.doesNotMatch(everything, new RegExp(`fixed fare[^\\n]*${(await byId(env, quote.promotionalOffer!.fullPriceQuoteId)).quotedAmountLabel}\\b(?!\\.)`), "the full price is never called the fixed fare to pay");
  });

  await check("less than 24 hours away: 30 minutes, said on both channels", () =>
    pickupHoursAway(shortNoticeDay(DAY, false), 20, async (t) => {
      const env = await envWith();
      const { quote, message } = await quoted(env, t);
      assert.ok(quote?.promotionalOffer, "an ordinary weekday 20 hours away has the offer");
      const life = Date.parse(quote.expiresAt!) - Date.parse(quote.createdAt);
      assert.equal(life, 30 * MINUTE);
      assert.doesNotMatch(message.body, /2 hours/);
      assert.match((await spoken(await envWith(), t)).say, /up to 30 minutes once I send/);
    }));

  await check("less than 24 hours away on his excluded dates: no offer on either channel", () =>
    pickupHoursAway(shortNoticeDay(`${YEAR}-12-14`, true), 20, async (t) => {
      assert.ok(promotionalOfferDateExcluded(t.date!, EXCLUDED));
      const env = await envWith();
      const [message] = await firstQuotation(env, taylor.whatsappId, draftOf(t) as never);
      assert.match(message!.body, /fixed fare/);
      assert.match(message!.body, /held for 2 hours/, "the ordinary short-notice hold, not the offer's 30 minutes");
      assert.doesNotMatch(message!.body, OFFERED);
      assert.doesNotMatch(message!.body, /% off/);
      assert.deepEqual(rows(env), [], "nothing recorded");
      const said = await spoken(await envWith(), t);
      assert.equal(said.offer, undefined);
      assert.doesNotMatch(said.say, /up to 30 minutes once I send|% off/);
    }));

  await check("WhatsApp: \"too expensive\" after the offer brings no check and no second discount", async () => {
    const env = await envWith();
    await quoted(env);
    for (const text of ["that's too expensive", "still too dear"]) {
      offset += MINUTE;
      const said = (await customerSays(env, taylor.whatsappId, text)).map((m) => m.body).join("\n");
      assert.ok(said && !said.includes(PRICE_OFFER_ACKNOWLEDGEMENT));
      assert.doesNotMatch(said, /5% off/);
    }
    assert.equal(rows(env).length, 1);
  });

  await check("WhatsApp: a changed time or party keeps the one offer, to the same deadline; the earlier link stops, and its full price stays", async () => {
    const env = await envWith();
    const first = await quoted(env);
    offset += 40 * MINUTE;
    const { message, quote } = await requoted(env, { outboundTime: "14:00", suitcases: 3 });
    assert.match(message.body, OFFERED);
    assert.equal(quote.expiresAt, first.quote.expiresAt, "never longer");
    assert.equal(rows(env).length, 1);
    assert.deepEqual([rows(env)[0]!.total_pence, rows(env)[0]!.expires_at], [pence(quote.quotedAmount), quote.expiresAt]);
    const old = await pay(env, first.quote, taylor);
    assert.deepEqual([old.status, old.body.code], [410, "offer_ended"]);
    assert.equal((await pay(env, quote, taylor)).status, 200);
    // Once they are paying, it stays with that payment.
    offset += MINUTE;
    const third = await requoted(env, { outboundTime: "15:00" });
    assert.equal(third.quote.promotionalOffer, undefined);
    assert.equal(rows(env)[0]!.status, "checkout");
  });

  await check("WhatsApp: another date or route is not the same journey: full price, and the first offer still works", async () => {
    const env = await envWith();
    const first = await quoted(env);
    for (const change of [{ outboundDate: LATER }, { outboundDate: LATER, pickupAddress: casey.address }]) {
      offset += MINUTE;
      const { message, quote } = await requoted(env, change);
      assert.doesNotMatch(message.body, /% off/);
      assert.equal(quote.promotionalOffer, undefined);
      const said = (await customerSays(env, taylor.whatsappId, "too expensive"))[0]!.body;
      assert.doesNotMatch(said, /check whether|% off/, "and no check is promised for one they can't have");
    }
    assert.equal(rows(env).length, 1);
    assert.equal((await pay(env, first.quote, taylor)).status, 200);
  });

  await check("WhatsApp: when it ends, the full price is what stands, and asking again never starts another", async () => {
    const env = await envWith({ minutes: 60 });
    const { quote, full } = await quoted(env);
    offset += 61 * MINUTE;
    assert.equal((await pay(env, quote, taylor)).status, 410);
    const said = (await customerSays(env, taylor.whatsappId, "too expensive"))[0]!;
    assert.doesNotMatch(said.body, /check whether|% off/);
    assert.equal((await conversationOf(env, taylor.whatsappId)).lastQuoteAmountLabel, full.quotedAmountLabel);
    const again = await requoted(env, { outboundTime: "13:00" });
    assert.equal(again.quote.promotionalOffer, undefined);
    assert.equal(rows(env).length, 1);
    assert.equal((await pay(env, full, taylor)).status, 200);
  });

  await check("WhatsApp refuses it: the offer is closed and the full-price quotation goes. No clear answer: it stands and nothing else is sent", async () => {
    const env = await envWith();
    whatsAppAnswers.push(400, 400, 400);
    const { sent, message, quote } = await quoted(env);
    assert.deepEqual([sent.length, /% off/.test(message.body), rows(env).length], [1, false, 0]);
    const link = /https:\S+\?id=\w+/.exec(message.body)?.[0];
    const full = quote ?? (await quoteRecordFor(env, link!));
    assert.equal(full.promotionalOffer, undefined);
    const convo = await conversationOf(env, taylor.whatsappId);
    assert.deepEqual([convo.lastQuoteAmountLabel, convo.priceOffer, convo.discountOffered], [full.quotedAmountLabel, undefined, undefined]);
    assert.equal((await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId))!.quoteId, full.id, "the reminder is for the price they were sent");
    for (const unclear of ["network", "no-id"] as const) {
      const other = await envWith();
      whatsAppAnswers.push(unclear);
      const before = outbox.length;
      await firstQuotation(other, taylor.whatsappId, draftOf(NEWRY) as never);
      assert.equal(outbox.length - before, 0, "nothing more is sent");
      assert.deepEqual(rows(other).map((r) => [r.status, r.delivery]), [["issued", "uncertain"]]);
    }
    // A changed time whose message was refused: the link they already have works again.
    const moved = await envWith();
    const first = await quoted(moved);
    const convo2 = await conversationOf(moved, taylor.whatsappId);
    await moved.TRACKING_STORE.put(`whatsapp:convo:${taylor.whatsappId}`, JSON.stringify({ ...convo2, stage: "confirming", draft: { ...convo2.draft, outboundTime: "14:00" } }));
    whatsAppAnswers.push(400, 400, 400);
    await customerSays(moved, taylor.whatsappId, "yes");
    assert.equal(rows(moved).length, 1);
    assert.equal((await pay(moved, first.quote, taylor)).status, 200);
  });

  await check("WhatsApp with picture quotations off: the same words, with the offer's own link and deadline", async () => {
    const env = await envWith({ card: "off" });
    const before = outbox.length;
    await firstQuotation(env, taylor.whatsappId, draftOf(NEWRY) as never);
    const [message, ...more] = outbox.slice(before);
    assert.equal(more.length, 0);
    assert.match(message!.body, OFFERED);
    const quote = await quoteRecordFor(env, /https:\S+\?id=\w+/.exec(message!.body)![0]);
    assert.ok(quote.promotionalOffer);
    assert.match(message!.body, /Date|12:00/);
  });

  await check("WhatsApp: the one reminder is for the price they were sent, sent once, and none after a no", async () => {
    const env = await envWith();
    const { quote } = await quoted(env);
    const due = (await getWhatsAppFollowUp(env.TRACKING_STORE, taylor.whatsappId))!;
    assert.deepEqual([due.quoteId, due.amountLabel], [quote.id, quote.quotedAmountLabel]);
    offset += 6 * MINUTE;
    const before = outbox.length;
    assert.equal((await sendWhatsAppFollowUpNow(env as never, due, { picture: false })).sent, true);
    assert.ok(outbox[before]!.body.includes(quote.quotedAmountLabel));
    assert.equal(outbox[before]!.url, `https://www.myairporttaxini.co.uk/book-quote/?id=${quote.id}`);
    assert.equal((await sendWhatsAppFollowUpNow(env as never, due, { picture: false })).sent, false, "once");
    const no = await envWith();
    await quoted(no);
    offset += MINUTE;
    await customerSays(no, taylor.whatsappId, "no thanks");
    assert.equal(await getWhatsAppFollowUp(no.TRACKING_STORE, taylor.whatsappId), null);
  });

  await check("one offer for the journey across the website, WhatsApp and the phone", async () => {
    const env = await envWith({ website: "on" });
    const shown = (await call(env, "/quote/calculate", { pickupAddress: NEWRY.from, dropoffAddress: BFS, outboundDate: DAY, outboundTime: "12:00", returnJourney: false, passengers: 2, suitcases: 2, vehicleType: "Saloon", vehicleChoice: "Saloon", quoteProtocol: "optional-terminal-access-v4", includeSavedQuoteOffer: true })).body.savedQuoteOffer as WebsiteQuoteOffer;
    const claim = () => call(env, "/saved-quotes", {
      channel: "email", customerName: "", customerEmail: taylor.email, claimOffer: true, offerTotalPence: shown.totalPence, pricing: { totalAmount: 1 },
      journey: { pickupLabel: NEWRY.from, dropoffLabel: BFS, airportCode: "BFS", isAirportTrip: true, isFromAirport: false, tripDate: DAY, tripTime: "12:00", returnJourney: false, passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)" },
    });
    assert.equal((await claim()).status, 200);
    assert.equal((await quoted(env)).quote.promotionalOffer, undefined);
    assert.equal((await spoken(env)).offer, undefined, "and Olivia doesn't offer what can't be given");
    assert.equal(rows(env).length, 1);
    // The phone first, then the same number in the chat: the same offer, to the same deadline.
    const other = await envWith({ website: "on" });
    const said = await spoken(other);
    assert.equal((await sendTo(other, said.quoteId, taylor)).ok, true);
    const ends = rows(other)[0]!.expires_at;
    offset += 5 * MINUTE;
    const chat = await quoted(other);
    assert.deepEqual([chat.quote.promotionalOffer?.amounts.percent, chat.quote.expiresAt, rows(other).length], [10, ends, 1]);
    // Someone else, same address and day: no second one.
    assert.equal((await quoted(other, NEWRY, casey)).quote.promotionalOffer, undefined);
  });

  await check("Olivia: the full price, the percentage, what they'd pay and how long it lasts, then the offer's own link to their WhatsApp", async () => {
    const env = await envWith();
    const said = await spoken(env);
    const full = await byId(env, said.quoteId);
    assert.match(said.say, /^The fixed price is normally \d+ pounds(?: \d+)? one way\. We have 10 percent off the vehicle fare at the moment, so you'd pay \d+ pounds(?: \d+)?, and that's everything included\./);
    assert.match(said.say, /The offer lasts for up to 24 hours once I send your booking link, and it's a quotation until you pay\. Shall I send the link by WhatsApp or email\?$/);
    assert.deepEqual([said.offer, said.offerPercent, said.fullPrice, said.bookingLink, said.smsText, rows(env).length], [true, 10, full.quotedAmountLabel, undefined, undefined, 0]);
    const sent = templates.length;
    const done = await sendTo(env, said.quoteId, alex);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.match(done.say, /^I've sent you a WhatsApp .* Your offer price is valid until \w+day .*[ap]m\. Could you check it's come through\?$/);
    const [message, ...more] = templates.slice(sent);
    assert.equal(more.length, 0);
    const quote = await byId(env, message!.link);
    assert.deepEqual([message!.to, message!.body[3], quote.promotionalOffer!.fullPriceQuoteId, said.price], [alex.whatsappId, quote.quotedAmountLabel, full.id, quote.quotedAmountLabel]);
    assert.match(message!.body[4]!, /^2[34] hours$/);
    assert.doesNotMatch(message!.body.join(" "), /%|offer|discount/i, "the approved message stays a plain quotation");
    assert.deepEqual([rows(env).length, rows(env)[0]!.channel, rows(env)[0]!.delivery], [1, "whatsapp", "accepted"]);
    assert.equal((await pay(env, quote, casey)).status, 409, "only the number it was sent to");
    assert.equal((await pay(env, quote, alex)).status, 200);
    assert.equal(pence(pages.at(-1)!.amount), pence(quote.quotedAmount));
  });

  await check("Olivia by email: read back first, then the amounts, the deadline and whose offer it is", async () => {
    const env = await envWith();
    const said = await spoken(env);
    const before = emails.length;
    const done = await confirmed(env, { quoteId: said.quoteId, email: morgan.email, name: morgan.name, channel: "email" });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(emails.length, before + 1);
    const mail = emails.at(-1)!, quote = await byId(env, /\?id=(\w+)/.exec(mail.text)![1]!);
    for (const text of [mail.text, mail.html]) {
      assert.match(text, /That's 10% off your £[\d.]+ vehicle fare: was £[\d.]+, you save £[\d.]+\./);
      assert.match(text, /Offer valid until .* \(UK time\)\. Please book with this email address\./);
      assert.ok(text.includes(quote.quotedAmountLabel) && text.includes(quote.id) && !text.includes(said.quoteId));
    }
    assert.equal((await pay(env, quote, taylor)).body.code, "offer_contact");
    assert.equal((await pay(env, quote, morgan)).status, 200);
  });

  await check("Olivia: asked twice, one message and one offer; a corrected number takes it over and the first link stops", async () => {
    const env = await envWith();
    const { quoteId } = await spoken(env);
    const before = templates.length;
    await sendTo(env, quoteId, alex);
    await sendTo(env, quoteId, alex);
    assert.deepEqual([templates.length - before, rows(env).length], [1, 1]);
    const first = await byId(env, templates.at(-1)!.link), ends = first.expiresAt;
    offset += 2 * MINUTE;
    const done = await confirmed(env, { quoteId, mobile: casey.mobile, name: casey.name, channel: "whatsapp" });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual([templates.length - before, templates.at(-1)!.to, rows(env).length, rows(env)[0]!.expires_at], [2, casey.whatsappId, 1, ends]);
    assert.equal((await pay(env, first, alex)).status, 410);
    assert.equal((await pay(env, await byId(env, templates.at(-1)!.link), casey)).status, 200);
    // Once it is being paid, another number can't take it.
    const late = await confirmed(env, { quoteId, mobile: morgan.mobile, name: morgan.name, channel: "whatsapp" });
    assert.deepEqual([late.ok, late.offerEnded, rows(env).length, rows(env)[0]!.status], [false, true, 1, "checkout"]);
  });

  await check("Olivia: WhatsApp didn't go, so the email gets the one offer; refused or no clear answer", async () => {
    for (const answer of [400, "network"] as const) {
      const env = await envWith();
      const { quoteId } = await spoken(env);
      templateAnswers.push(answer);
      const failed = await sendTo(env, quoteId, alex);
      assert.deepEqual([failed.ok, failed.whatsappFailed], [false, true]);
      assert.equal(rows(env).length, answer === 400 ? 0 : 1);
      const done = await confirmed(env, { quoteId, email: alex.email, name: alex.name, channel: "email" });
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.deepEqual(rows(env).map((r) => [r.channel, r.delivery]), [["email", "accepted"]]);
      assert.equal((await pay(env, await byId(env, /\?id=(\w+)/.exec(emails.at(-1)!.text)![1]!), alex)).status, 200);
    }
  });

  await check("Olivia: it can't be given any more: nothing is sent, the caller is told the full price, and that link goes only when they agree", async () => {
    for (const change of ["switched off", "already had one"] as const) {
      const env = await envWith();
      const said = await spoken(env);
      if (change === "switched off") await switches(env, { general: "off" });
      else await quoted(env, NEWRY, morgan);
      const before = templates.length;
      const told = await sendTo(env, said.quoteId, alex);
      assert.deepEqual([told.ok, told.offerEnded, templates.length], [false, true, before], change);
      assert.match(told.say, /^I'm sorry, I can't apply that offer to this booking after all\. The full fixed price is \d+ pounds.* Would you still like me to send you the link for that\?$/);
      assert.equal((await sendTo(env, said.quoteId, alex)).ok, true);
      assert.deepEqual([templates.at(-1)!.link, templates.at(-1)!.body[3]], [said.quoteId, said.fullPrice]);
      assert.equal(rows(env).filter((r) => r.channel === "whatsapp").length, change === "switched off" ? 0 : 1);
    }
  });

  await check("Olivia, off: exactly today's answer, and owner only needs his own caller ID", async () => {
    const env = await envWith({ general: "off" });
    const said = await spoken(env);
    assert.deepEqual(Object.keys(said).filter((k) => /offer|fullPrice/i.test(k)), []);
    assert.match(said.say, /^The fixed price is \d+ pounds(?: \d+)? one way, and that's everything included\./);
    assert.ok(said.bookingLink.endsWith(said.quoteId) && said.smsText.includes(said.price));
    await sendTo(env, said.quoteId, alex);
    assert.deepEqual([templates.at(-1)!.link, templates.at(-1)!.body[3], templates.at(-1)!.body[4]], [said.quoteId, said.price, "24 hours"]);
    const own = await envWith({ general: "owner" });
    assert.equal((await spoken(own)).offer, undefined);
    assert.equal((await spoken(own, NEWRY, { callerNumber: `+${alex.whatsappId}` })).offer, undefined);
    assert.equal((await spoken(own, NEWRY, { callerNumber: `+44${OWNER_PHONE.replace(/\D/g, "").slice(1)}` })).offer, true);
  });

  await check("after the call: a promised link goes at the price they were told, never twice, and never at another price", async () => {
    const ended = (env: Env, quoteId: string) => call(env, "/voice/call-ended", { fromNumber: `+${alex.whatsappId}`, name: alex.name, quoteId, bookingLinkSent: "yes", callType: "new booking" });
    const env = await envWith();
    const said = await spoken(env);
    const before = templates.length;
    await ended(env, said.quoteId);
    await ended(env, said.quoteId);
    const links = templates.slice(before).filter((t) => t.name === "mat_quote_link");
    assert.deepEqual([links.length, links[0]!.body[3], rows(env).length], [1, said.price, 1]);
    // It went by email on the call: the offer stays with that address.
    const byEmail = await envWith();
    const second = await spoken(byEmail);
    await confirmed(byEmail, { quoteId: second.quoteId, email: alex.email, name: alex.name, channel: "email" });
    const now = templates.length;
    await ended(byEmail, second.quoteId);
    assert.equal(templates.slice(now).filter((t) => t.name === "mat_quote_link").length, 0);
    assert.equal(rows(byEmail)[0]!.channel, "email");
    // No longer possible: the owner is told, with both prices.
    const gone = await envWith();
    const third = await spoken(gone);
    await switches(gone, { general: "off" });
    const then = templates.length, mails = emails.length;
    await ended(gone, third.quoteId);
    assert.equal(templates.slice(then).filter((t) => t.name === "mat_quote_link").length, 0);
    const mail = emails.slice(mails).find((e) => /booking link not sent/.test(e.subject))!;
    assert.ok(mail.text.includes(third.price) && mail.text.includes(third.fullPrice) && /could no longer be given/.test(mail.text));
  });

  const hold = (env: Env, quoteId: string) => call(env, "/voice/provisional-booking", { quoteId, name: alex.name, email: alex.email, mobile: alex.mobile, termsAccepted: "yes" }).then((r) => r.body);

  await check("a booking held on the phone: one record at the full price, saying an offer was told; the offer's link never writes to it, through to payment", async () => {
    const env = await envWith();
    const said = await spoken(env);
    const held = await hold(env, said.quoteId);
    assert.deepEqual([held.ok, held.price, held.bookingLink, held.smsText, held.paymentStatus], [true, said.fullPrice, undefined, undefined, "awaiting_payment"]);
    assert.ok(held.say.includes(`for ${said.fullPrice}. Your offer price of ${said.price} starts once I've sent your booking link.`), held.say);
    const job = (await getBookingJob(env.TRACKING_STORE, held.bookingReference))!;
    assert.deepEqual([job.quotedPrice, job.status], [said.fullPrice, "awaiting_payment"]);
    assert.ok(job.message!.includes(`Told an offer price of ${said.price}`));
    assert.equal((await sendTo(env, said.quoteId, alex)).ok, true);
    const again = await hold(env, said.quoteId);
    assert.deepEqual([again.deduplicated, again.bookingReference, again.bookingLink], [true, held.bookingReference, undefined]);
    assert.ok(again.say.includes(`at ${said.fullPrice}. The booking link I've sent you is at your offer price of ${said.price}.`), again.say);
    const quote = await byId(env, templates.at(-1)!.link);
    assert.equal((await pay(env, quote, alex)).status, 200);
    assert.equal(pence(pages.at(-1)!.amount), pence(quote.quotedAmount));
    assert.deepEqual(await listAllBookingJobs(env.TRACKING_STORE), [job], "one record, exactly as it was made");
    // It can't be given: the hold never said it could, and the full-price link may be given again.
    const gone = await envWith();
    const second = await spoken(gone);
    await hold(gone, second.quoteId);
    await switches(gone, { general: "off" });
    assert.equal((await sendTo(gone, second.quoteId, alex)).offerEnded, true);
    const after = await hold(gone, second.quoteId);
    assert.ok(after.say.includes(`at ${second.fullPrice}.`) && !after.say.includes(second.price) && after.bookingLink.endsWith(second.quoteId));
  });

  await check("a held booking he changes at any moment stays exactly as he left it, and no link goes out for one he has closed", async () => {
    const closed = [{ status: "paid", amountPaidLabel: "£90" }, { status: "cancelled" }, { sentQuoteReference: "MATNI-AQ-TEST", sentQuotePriceLabel: "£80.00" }] as const;
    for (const change of closed) {
      // His change lands before the link step, while the offer is being claimed, and after the link went.
      for (const when of ["before", "during", "after"] as const) {
        const env = await envWith();
        const said = await spoken(env), reference = (await hold(env, said.quoteId)).bookingReference as string;
        if (when === "after") await sendTo(env, said.quoteId, alex);
        const his = { ...(await getBookingJob(env.TRACKING_STORE, reference))!, ...change };
        const store = env.TRACKING_STORE as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, get = store.get!;
        if (when === "during") {
          let reads = 0;
          store.get = async (...args) => {
            const value = await get.apply(store, args);
            // Just after the first look at the hold: what was read is now out of date.
            if (args[0] === `booking-job:${reference}` && (reads += 1) === 1) await saveBookingJob(env.TRACKING_STORE, his as never);
            return value;
          };
        } else await saveBookingJob(env.TRACKING_STORE, his as never);
        const before = templates.length, offers = rows(env).length, name = `${JSON.stringify(change)} ${when}`;
        const told = await sendTo(env, said.quoteId, alex);
        store.get = get;
        assert.deepEqual([told.ok, templates.length, rows(env).length], [false, before, offers], name);
        assert.match(told.say, /^Our team has already updated that booking/, name);
        assert.deepEqual(await getBookingJob(env.TRACKING_STORE, reference), his, name);
      }
    }
    // Nothing in this step writes to a booking, whatever becomes of the message.
    for (const answer of [null, 400, "network"] as const) {
      const env = await envWith();
      const said = await spoken(env);
      await hold(env, said.quoteId);
      const store = env.TRACKING_STORE as unknown as Record<string, (...args: unknown[]) => unknown>, put = store.put!, writes: string[] = [];
      store.put = (...args) => { if (String(args[0]).startsWith("booking-job")) writes.push(String(args[0])); return put.apply(store, args); };
      if (answer) templateAnswers.push(answer);
      assert.equal((await sendTo(env, said.quoteId, alex)).ok, answer === null);
      assert.deepEqual(writes, []);
    }
  });

  await check("the held booking or the call's own note can't be read or saved: nothing is sent, nothing is left claimed, and asking again works", async () => {
    for (const [why, op, prefix, skip] of [
      ["is there a hold?", "get", "voice:provisional:", 0], ["the hold", "get", "booking-job:", 0], ["the hold, once claimed", "get", "booking-job:", 1], ["the note of the claim", "put", "voice:quote:", 0], ["the hold isn't there yet", "missing", "booking-job:", 0],
    ] as const) {
      const env = await envWith();
      const said = await spoken(env);
      await hold(env, said.quoteId);
      const store = env.TRACKING_STORE as unknown as Record<string, (...args: unknown[]) => unknown>, name = op === "missing" ? "get" : op, real = store[name]!;
      let seen = 0;
      store[name] = (...args) => {
        if (!String(args[0]).startsWith(prefix) || (seen += 1) !== skip + 1) return real.apply(store, args);
        return op === "missing" ? Promise.resolve(null) : Promise.reject(new Error("storage down"));
      };
      const before = templates.length, told = await sendTo(env, said.quoteId, alex);
      store[name] = real;
      assert.ok(seen > skip, `${why}: it did fail`);
      assert.deepEqual([told.ok, templates.length, rows(env).length], [false, before, 0], why);
      assert.match(told.say, /couldn't check that offer just now/, why);
      const done = await sendTo(env, said.quoteId, alex);
      assert.deepEqual([done.ok, templates.length, rows(env).length], [true, before + 1, 1], why);
      assert.equal((await pay(env, await byId(env, templates.at(-1)!.link), alex)).status, 200, why);
    }
  });

  await check("two quotations for one journey, phone and WhatsApp in turn: the latest request always has the working link, and there is one offer", async () => {
    const env = await envWith();
    const { quoteId } = await spoken(env, NEWRY, { callerNumber: `+${taylor.whatsappId}` });
    await sendTo(env, quoteId, taylor);
    const phone = await byId(env, templates.at(-1)!.link);
    offset += 2 * MINUTE;
    const chat = await quoted(env);
    assert.ok(chat.quote.promotionalOffer);
    assert.equal((await pay(env, phone, taylor)).status, 410, "the chat has it now");
    // The first call's link is asked for again: never the dead one.
    offset += MINUTE;
    const before = templates.length;
    assert.equal((await sendTo(env, quoteId, taylor)).ok, true);
    assert.equal(templates.length, before + 1);
    const again = await byId(env, templates.at(-1)!.link);
    assert.notEqual(again.id, phone.id);
    assert.deepEqual([rows(env).length, again.expiresAt], [1, phone.expiresAt], "one offer, and its first deadline");
    assert.equal((await pay(env, chat.quote, taylor)).status, 410);
    assert.equal((await pay(env, again, taylor)).status, 200);
    // Two calls about the same journey before either link is sent: the second caller can't be given it, and the first keeps it.
    const two = await envWith();
    const a = await spoken(two), b = await spoken(two);
    await sendTo(two, a.quoteId, alex);
    assert.equal((await sendTo(two, b.quoteId, casey)).offerEnded, true);
    await sendTo(two, a.quoteId, alex);
    const memo = (await two.TRACKING_STORE.get(`voice:quote:${a.quoteId}`, "json")) as { claimed: { quoteId: string } };
    assert.equal((await pay(two, await byId(two, memo.claimed.quoteId), alex)).status, 200);
  });

  await check("Olivia's email: no clear answer keeps the offer and its link good; a refusal frees it; the table unreadable changes nothing", async () => {
    for (const [answer, kept] of [["network", 1], [500, 1], [502, 1], [422, 0], [403, 0]] as const) {
      const env = await envWith();
      const { quoteId } = await spoken(env);
      emailAnswers.push(answer);
      const told = await confirmed(env, { quoteId, email: alex.email, name: alex.name, channel: "email" });
      assert.equal(told.ok, false);
      assert.deepEqual(rows(env).map((r) => [r.channel, r.delivery]), kept ? [["email", "uncertain"]] : [], String(answer));
      // If it did arrive, its link works for that address. After another try elsewhere, only the newest does.
      const memo = (await env.TRACKING_STORE.get(`voice:quote:${quoteId}`, "json")) as { claimed?: { quoteId: string } };
      if (kept) assert.equal((await pay(env, await byId(env, memo.claimed!.quoteId), alex)).status, 200);
      else assert.equal(memo.claimed, undefined);
    }
    const env = await envWith();
    const { quoteId } = await spoken(env);
    await sendTo(env, quoteId, alex);
    const sent = templates.at(-1)!.link, before = templates.length, table = env.DRIVER_DB;
    (env as { DRIVER_DB: unknown }).DRIVER_DB = { prepare: () => { throw new Error("down"); } };
    const told = await sendTo(env, quoteId, alex);
    assert.deepEqual([told.ok, templates.length], [false, before]);
    assert.match(told.say, /couldn't check that offer just now/);
    env.DRIVER_DB = table;
    assert.equal((await sendTo(env, quoteId, alex)).ok, true);
    assert.equal((await pay(env, await byId(env, sent), alex)).status, 200);
  });

  await check("the promotion's end: WhatsApp and Olivia, both routes: an offer before it, the ordinary quotation from that minute, and one already sent still works", async () => {
    for (const t of [NEWRY, SOUTH]) {
      const env = await envWith();
      const end = clock() + 10 * 60_000;
      await savePromotionalOfferSettings(env.DRIVER_DB, { website: "off", minutes: 24 * 60, minimumVehicleFareGbp: 0, endsAt: new Date(end).toISOString() }, new Date());
      const before = await quoted(env, t);
      assert.ok(before.quote.promotionalOffer, t.to);
      // Told the price just before, asking for the link just after: no new offer, and the caller is told the full price.
      const told = await spoken(env, { ...t, date: LATER });
      assert.equal(told.offer, true, t.to);
      offset += end - clock();
      const sent = templates.length, late = await sendTo(env, told.quoteId, alex);
      assert.deepEqual([late.ok, templates.length], [false, sent]);
      assert.match(late.say, /^I'm sorry, I can't apply that offer to this booking after all\. The full fixed price is /);
      const after = await quoted(env, t, casey);
      assert.ok(after.quote && !after.quote.promotionalOffer, t.to);
      assert.doesNotMatch(after.message.body, /% off|Offer valid/);
      const phone = await spoken(env, { ...t, date: LATER });
      assert.deepEqual([phone.ok, phone.offer], [true, undefined]);
      assert.doesNotMatch(phone.say, /percent/);
      // "Too expensive" is answered as it is with the 10% switched off: no check is promised.
      const objected = await customerSays(env, casey.whatsappId, "too expensive");
      assert.doesNotMatch(objected.map((m) => m.body).join("\n"), new RegExp(`10% off|${PRICE_OFFER_ACKNOWLEDGEMENT}`));
      assert.equal(rows(env).length, 1, "only the one given before");
      const paid = await pay(env, before.quote, taylor);
      assert.deepEqual([paid.status, pence(pages.at(-1)!.amount)], [200, pence(before.quote.quotedAmount)], "honoured after the promotion has ended");
    }
  });

  await check("no table, no key, or settings that can't be read: ordinary quotations on both channels", async () => {
    for (const broken of ["table", "key", "settings"] as const) {
      const env = await envWith();
      if (broken === "table") env.sqlite.exec("DROP TABLE promotional_offers");
      if (broken === "key") Object.assign(env, { SAVED_QUOTE_OFFER_HASH_SECRET: "" });
      if (broken === "settings") await env.TRACKING_STORE.put(PRICE_OFFER_SETTINGS_KEY, JSON.stringify("on"));
      const { message, quote } = await quoted(env);
      assert.ok(quote && !/% off/.test(message.body), broken);
      const said = await spoken(env);
      assert.deepEqual([said.ok, said.offer], [true, undefined], broken);
    }
  });

  log(`\nThe offer with the quotation: all ${groups} groups passed.`);
}
void main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
