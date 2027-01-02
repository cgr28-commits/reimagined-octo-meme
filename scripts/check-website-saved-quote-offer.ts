/**
 * The website's optional 10% saved-quote offer (issue #1407).
 *
 *   npm run test:safe -- scripts/check-website-saved-quote-offer.ts
 *
 * Runs the Worker's own quote, saved-quote, quotation link and payment routes from the first price to
 * the paid booking, with fictional customers. Nothing is sent, charged or looked up outside.
 */
import { forgetAllOfferContacts, offerContactFrom, recallOfferContact, rememberOfferContact } from "../src/lib/offer-contact";
import { saveBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  isBelfastDublinOfferRoute, parsePromotionalOfferSettings, parseWebsiteQuoteOffer, promotionalOfferAmounts, promotionalOfferDurationLabel,
  promotionalOfferEnd, promotionalOfferExpiresAt, promotionalOfferMinutesFor, promotionalOfferFor, promotionalOfferScope, promotionalOfferUntilLabel, type PromotionalOfferFacts, type WebsiteQuoteOffer,
  bookedPromotionalOffer, promotionalOfferEnded, promotionalOfferEndFromUk, promotionalOfferEndToUk, OFFER_ENDED_MESSAGE,
} from "../shared/promotional-offer";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import { DEFAULT_PROMO_SETTINGS } from "../shared/promo-code";
import { offerFareFloorGbp, promotionalOfferJourneyKeys } from "../workers/addresses/src/promotional-offer";
import { quoteOfferTemplateDefinition, whatsAppTemplateDefinitions } from "../workers/addresses/src/whatsapp-templates";
import type { QuickQuoteRecord } from "../shared/quick-quote";
import { emailStillRelevant } from "../workers/addresses/src/email-centre-wiring";
import { finalizePaidCheckout } from "../workers/addresses/src/finalize-paid-checkout";
import worker from "../workers/addresses/src/index";
import { getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { getPendingCheckout } from "../workers/addresses/src/pending-checkout-store";
import { claimPromotionalOffer, holdPromotionalOffer, movePromotionalOffer, readPromotionalOfferSettings, runPromotionalOfferRetention, savePromotionalOfferSettings } from "../workers/addresses/src/promotional-offer-store";
import { promoEmailHash } from "../workers/addresses/src/promo-store";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { getQuickQuote } from "../workers/addresses/src/quick-quote-store";
import { resumeLink } from "../workers/addresses/src/unfinished-payment";
import { alex, casey, CITY_HALL, DUB, DUBLIN_CITY, morgan, robin, taylor } from "./lib/fare-explanation-harness";
import { CHRISTMAS, whatsAppOffer, cardAnswers, checkouts, clock, closedIds, emailAnswers, emails, installOfferStandIns, offerEnv, ON, OWNER_KEY, paidIds, whatsAppAnswers, whatsApps, type OfferEnv } from "./lib/offer-harness";
import { standardFareTestDate } from "./lib/standard-fare-date";
import { placeDisplayText, quickSelectToPlace } from "../src/lib/selected-place";
import { standardWebsitePayable } from "../workers/addresses/src/website-fare-comparison";
import { sameSavedQuoteOfferChoices, savedQuoteOfferChoices } from "../src/lib/saved-quote-offer-api";
import { saveBelfastDublinOfferSettings } from "../workers/addresses/src/belfast-dublin-offer";

installOfferStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};
const realError = console.error;
console.error = () => {};
let groups = 0;
let baseShift = 0;
/** `carriesOn`: the same customer, moments after the check before. */
async function check(name: string, run: () => Promise<void> | void, carriesOn = false) {
  // An hour apart, so the Worker's own hourly limits on saved quotes never decide a test.
  // Always forwards, past the latest time any check reached: anything the Worker remembers is dated, and never from the future.
  if (!carriesOn) baseShift = Math.max(baseShift, clock.shift) + 3_600_000;
  clock.shift = baseShift;
  emailAnswers.length = whatsAppAnswers.length = cardAnswers.length = 0;
  await run();
  groups += 1;
  realLog(`OK  ${name}`);
}

const SITE = "https://www.myairporttaxini.co.uk";
const MINUTE = 60_000;
let days = 12;
/** A different ordinary date each time, so no journey is ever asked for twice by accident. */
/** The same mailbox written another way: one customer to the offer, separate to the hourly sending limit. */
let tags = 0;
const mail = (c: { email: string }) => c.email.replace("@", `+${++tags}@`);
const nextDate = () => { const d = standardFareTestDate(days, "12:00"); days = Math.round((Date.parse(d) - Date.now()) / 86_400_000) + 2; return d; };

async function call(env: OfferEnv, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await worker.fetch(
    new Request(`https://internal.invalid${path}`, { method, headers: { Origin: SITE, "Content-Type": "application/json", "CF-Connecting-IP": `192.0.2.${1 + Math.floor(Math.random() * 250)}`, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    env as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never,
  );
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
type Trip = { from: string; to: string; date: string; time?: string; vehicle?: string; returnDate?: string; airport?: string | null; fromAirport?: boolean };
const trip = (more: Partial<Trip> = {}): Trip => ({ from: taylor.address, to: DUB, date: nextDate(), airport: "DUB", fromAirport: false, ...more });

const quote = (env: OfferEnv, t: Trip, more: Record<string, unknown> = {}) =>
  call(env, "POST", "/quote/calculate", {
    pickupAddress: t.from, dropoffAddress: t.to, outboundDate: t.date, outboundTime: t.time ?? "12:00",
    returnJourney: Boolean(t.returnDate), ...(t.returnDate ? { returnDate: t.returnDate, returnTime: "12:00" } : {}),
    passengers: 2, suitcases: 2, vehicleType: t.vehicle ?? "Saloon", vehicleChoice: t.vehicle ?? "Saloon",
    quoteProtocol: "optional-terminal-access-v4", includeSavedQuoteOffer: true, ...more,
  });
const offered = async (env: OfferEnv, t: Trip) => (await quote(env, t)).body.savedQuoteOffer as WebsiteQuoteOffer | undefined;

function save(env: OfferEnv, t: Trip, to: { email?: string; mobile?: string }, more: Record<string, unknown> = {}) {
  return call(env, "POST", "/saved-quotes", {
    channel: to.mobile ? "whatsapp_send" : "email", customerName: "", customerEmail: to.email ?? "", ...(to.mobile ? { mobile: to.mobile } : {}),
    journey: {
      pickupLabel: t.from, dropoffLabel: t.to, airportCode: t.airport ?? undefined, isAirportTrip: Boolean(t.airport), isFromAirport: t.fromAirport,
      tripDate: t.date, tripTime: t.time ?? "12:00", returnJourney: Boolean(t.returnDate), returnDate: t.returnDate, returnTime: t.returnDate ? "12:00" : undefined,
      passengers: 2, suitcases: 2, vehicle: t.vehicle ?? "Standard Saloon (1–4 passengers)", tripLabel: "Airport transfer",
    },
    pricing: { totalAmount: 1 },
    ...more,
  });
}
const claim = async (env: OfferEnv, t: Trip, to: { email?: string; mobile?: string }) => {
  const preview = await offered(env, t);
  assert.ok(preview, "the quote page was offered it");
  return { preview, ...(await save(env, t, to, { claimOffer: true, offerTotalPence: preview.totalPence })) };
};
const idOf = (url: string) => new URL(url).searchParams.get("id")!;
const pay = (env: OfferEnv, id: string, t: Trip, who: { name: string; email: string; mobile: string }, more: Record<string, unknown> = {}, booking: Record<string, unknown> = {}) =>
  call(env, "POST", "/payments", {
    quickQuoteId: id, amount: 1, description: "Test", redirectUrl: `${SITE}/booking-confirmed/`, ...more,
    booking: {
      customerName: who.name, customerEmail: who.email, mobileNumber: who.mobile, tripLabel: "Airport transfer", pickupLabel: t.from, dropoffLabel: t.to,
      tripDate: t.date, tripTime: t.time ?? "12:00", returnJourney: false, returnDate: "", returnTime: "", passengers: 2, suitcases: 2,
      vehicle: "Standard Saloon (1–4 passengers)", isAirportTrip: true, isFromAirport: false, airportCode: "DUB", flightNumber: "", returnFlightNumber: "",
      termsAcceptedAt: new Date().toISOString(), ...booking,
    },
  });
const person = (c: { name: string; email: string; mobile: string }) => ({ name: c.name, email: c.email, mobile: c.mobile });
const rows = (env: OfferEnv) => env.sqlite.prepare("SELECT * FROM promotional_offers ORDER BY issued_at").all() as Record<string, any>[];
const pounds = (p: number) => `£${(p / 100).toFixed(p % 100 ? 2 : 0)}`;

async function main() {
  await check("the rules: exactly 10% of the vehicle fare, never more, with every excluded kind of journey refused", () => {
    for (const [total, vehicle] of [[103, 94], [149.99, 149.99], [250, 241.05]] as const) {
      const a = promotionalOfferAmounts(total, vehicle)!;
      assert.equal(a.savingPence, Math.floor(Math.round(vehicle * 100) / 10));
      assert.ok(a.savingPence * 10 <= a.vehicleFarePence, "never above 10%");
      assert.equal(a.totalPence + a.savingPence, a.originalPence);
    }
    assert.equal(promotionalOfferAmounts(100, 120), null);
    const facts: PromotionalOfferFacts = { returnJourney: false, vehicleType: "Standard Saloon (1–4 passengers)", alreadyDiscounted: false, heldAtMinimum: false, pickupDate: "2027-02-10", excludedDates: [CHRISTMAS], pickup: { label: taylor.address }, dropoff: { label: DUB, airportCode: "DUB" }, totalGbp: 200, vehicleFareGbp: 191, fareFloorGbp: 30 };
    const says = (more: Partial<PromotionalOfferFacts>, min = 100) => { const r = promotionalOfferFor({ ...facts, ...more }, { minimumVehicleFareGbp: min }, { general: true, belfastDublinPercent: null }); return r.ok ? "ok" : r.reason; };
    assert.equal(says({}), "ok");
    assert.equal(says({ vehicleType: "Estate" }), "ok");
    assert.equal(says({ returnJourney: true }), "return");
    for (const vehicleType of ["Executive Mercedes (Business Class)", "Minibus (5–8 passengers)", ""]) assert.equal(says({ vehicleType }), "vehicle", vehicleType);
    assert.equal(says({ eventTransfer: true }), "event");
    for (const pickupDate of ["2027-12-13", "2027-12-31", "2028-01-01", "2028-01-06"]) assert.equal(says({ pickupDate }), "ok", pickupDate);
    for (const pickupDate of ["2027-12-14", "2027-12-25", "2027-12-30", "2028-01-02", "2028-01-05"]) assert.equal(says({ pickupDate }), "excluded_date", pickupDate);
    assert.equal(says({ pickupDate: "" }), "unclear");
    assert.equal(says({ alreadyDiscounted: true }), "discounted");
    assert.equal(says({ heldAtMinimum: true }), "fixed_minimum");
    assert.equal(says({ vehicleFareGbp: 99.99 }), "below_minimum");
    assert.equal(says({ vehicleFareGbp: 100 }), "ok");
    assert.equal(says({ totalGbp: 50, vehicleFareGbp: 50, fareFloorGbp: 45.01 }, 0), "below_minimum", "never under the owner's minimum fare");
    assert.equal(says({ totalGbp: 50, vehicleFareGbp: 50, fareFloorGbp: 45 }, 0), "ok");
    const owner = { ...defaultOwnerPricingSettings(), bfsMinimumSaloonFareGbp: 45, bhdMinimumSaloonFareGbp: 50, estate: { ...defaultOwnerPricingSettings().estate, upliftGbp: 10 }, saloonFormula: { ...defaultOwnerPricingSettings().saloonFormula!, enabled: true, minimumFareGbp: 30 } };
    const least = (vehicle: string, ...codes: (string | null)[]) => offerFareFloorGbp(owner, vehicle, codes);
    const saloon = "Standard Saloon (1–4 passengers)", estate = "Estate Car (1–4 passengers)";
    assert.deepEqual([least(saloon, "DUB"), least(estate, "DUB"), least(saloon, "BFS"), least(estate, "BFS"), least(estate, "BHD"), least(saloon, "BFS", "BHD")], [30, 40, 45, 55, 60, 50], "an Estate's own minimum, and the higher of two airports");
    assert.equal(says({ vehicleType: estate, totalGbp: 60, vehicleFareGbp: 60, fareFloorGbp: least(estate, "BFS") }, 0), "below_minimum");
    assert.match(promotionalOfferScope(promotionalOfferAmounts(200, 191)!), /£191 vehicle fare\. Airport charges and tolls stay the same/);
    assert.equal(promotionalOfferScope(promotionalOfferAmounts(191, 191)!), "10% off your £191 vehicle fare.");
  });

  await check("Belfast and Dublin, city or airport, both ways: left to its own switch (#1419)", () => {
    const bfs = { label: "Belfast International Airport", airportCode: "BFS" }, dub = { label: DUB, airportCode: "DUB" };
    for (const [a, b] of [[bfs, dub], [{ label: CITY_HALL }, dub], [{ label: CITY_HALL }, { label: DUBLIN_CITY }], [{ label: "10 Example Road, BT9 6AA" }, dub], [bfs, { label: "1 Example Street, D02 X285" }], [{ label: "A hotel", lat: 54.5964, lng: -5.9301 }, dub], [{ label: alex.address }, dub], [{ label: casey.address }, dub], [{ label: robin.address }, { label: "1 Example Road, Swords, K67 X285" }], [{ label: "A hotel" }, dub], [bfs, { label: "A hotel" }]] as const) {
      assert.equal(isBelfastDublinOfferRoute(a, b), true, JSON.stringify(a));
      assert.equal(isBelfastDublinOfferRoute(b, a), true);
    }
    for (const [a, b] of [[{ label: taylor.address }, dub], [{ label: "A hotel", lat: 54.17, lng: -6.34 }, dub], [bfs, { label: taylor.address }], [bfs, { label: casey.address }], [bfs, { label: CITY_HALL }]] as const) assert.equal(isBelfastDublinOfferRoute(a, b), false, JSON.stringify(a));
  });

  await check("the deadline: 24 hours at most, sooner when the quotation or booking window ends, shown with its real date and time", () => {
    const now = new Date("2026-12-30T10:00:20Z");
    const at = (more: object) => promotionalOfferExpiresAt({ now, minutes: 30, fullPriceUntil: "2027-01-06T10:00:00Z", pickupDate: "2027-01-10", pickupTime: "12:00", noticeHours: 24, ...more });
    assert.equal(at({}), "2026-12-30T10:30:20.000Z");
    assert.equal(at({ minutes: 1440 }), "2026-12-31T10:00:20.000Z", "24 hours");
    assert.equal(at({ minutes: 5000 }), "2026-12-31T10:00:20.000Z", "never longer than 24 hours");
    assert.equal(at({ minutes: 1440, pickupDate: "2027-01-01", pickupTime: "06:00" }), "2026-12-31T06:00:00.000Z", "a close pickup ends it sooner");
    // Owner, 31 Dec 2026: "Yes unless the journey is within 24hrs".
    const soon = { minutes: 1440, noticeHours: 2 };
    assert.equal(at({ ...soon, pickupDate: "2026-12-31", pickupTime: "10:00" }), "2026-12-30T10:30:20.000Z", "20 seconds under 24 hours away: 30 minutes");
    assert.equal(at({ ...soon, pickupDate: "2026-12-31", pickupTime: "10:01" }), "2026-12-31T08:01:00.000Z", "over 24 hours away: his length, until online booking closes");
    assert.equal(at({ ...soon, pickupDate: "2026-12-30", pickupTime: "20:00" }), "2026-12-30T10:30:20.000Z", "tonight");
    assert.equal(at({ ...soon, pickupDate: "2026-12-30", pickupTime: "12:15" }), "2026-12-30T10:15:00.000Z", "and still sooner when booking closes first");
    assert.equal(at({ ...soon, minutes: 10, pickupDate: "2026-12-30", pickupTime: "20:00" }), "2026-12-30T10:10:20.000Z", "a shorter length of his stays shorter");
    assert.equal(promotionalOfferMinutesFor({ now, minutes: 1440, pickupDate: "2027-03-29", pickupTime: "09:00" }), 1440);
    assert.equal(promotionalOfferMinutesFor({ now: new Date("2027-03-27T12:00:00Z"), minutes: 1440, pickupDate: "2027-03-28", pickupTime: "12:30" }), 30, "UK time, when the clocks change: 23 and a half hours");
    assert.equal(promotionalOfferMinutesFor({ now, minutes: 1440, pickupDate: "", pickupTime: "" }), 30, "a time that can't be read is never the longest");
    assert.deepEqual([30, 60, 90, 120, 1440].map(promotionalOfferDurationLabel), ["30 minutes", "1 hour", "90 minutes", "2 hours", "24 hours"]);
    assert.equal(at({ fullPriceUntil: "2026-12-30T10:12:00Z" }), "2026-12-30T10:12:00.000Z");
    assert.equal(at({ pickupDate: "2026-12-31", pickupTime: "10:10" }), "2026-12-30T10:10:00.000Z", "online booking closes 24 hours before pickup");
    assert.equal(at({ pickupDate: "2026-12-31", pickupTime: "10:04" }), null, "under five minutes is no offer");
    assert.equal(promotionalOfferUntilLabel("2026-12-30T10:30:59.000Z", now), "Wednesday 30 December, 10:30am", "never rounded forward");
    assert.equal(promotionalOfferUntilLabel("2027-01-01T00:05:00.000Z", now), "Friday 1 January 2027, 12:05am", "the year is said when it changes");
    assert.equal(promotionalOfferUntilLabel("2027-07-01T11:15:00.000Z", new Date("2027-07-01T10:50:00Z")), "Thursday 1 July, 12:15pm", "summer time");
  });

  await check("off by default: the quote reply is exactly today's, before and after the database step", async () => {
    for (const raw of [null, {}, { website: "yes", minutes: 30, minimumVehicleFareGbp: 100 }, { website: "on", minutes: 1441, minimumVehicleFareGbp: 100 }, { website: "on" }]) assert.equal(parsePromotionalOfferSettings(raw).website, "off");
    const t = trip();
    const steady = (r: { body: Record<string, any> }) => { const { quoteReceipt: _r, diagnostics: _d, ...rest } = r.body; return JSON.stringify(rest); };
    const usual = steady(await quote(await offerEnv(null), t, { includeSavedQuoteOffer: undefined }));
    for (const env of [await offerEnv(null, { migrated: false }), await offerEnv(null), await offerEnv({ website: "off" })]) {
      const reply = await quote(env, t);
      assert.equal(reply.body.ok, true);
      assert.equal(steady(reply), usual);
      const refused = await save(env, t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 1 });
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /fixed price is unchanged/);
      const ordinary = await save(env, t, { email: mail(alex) });
      assert.equal(ordinary.status, 200, "an ordinary saved quote still works");
      assert.equal("offer" in ordinary.body, false);
    }
    assert.equal(emails.filter((e) => /10%/.test(e.subject + e.text)).length, 0);
    emails.length = 0;
  });

  await check("on: offered beside an ordinary one-way Saloon or Estate price only, and no price changes", async () => {
    const env = await offerEnv(), off = await offerEnv(null);
    for (const t of [trip(), trip({ from: DUB, to: taylor.address, fromAirport: true }), trip({ vehicle: "Estate" }), trip({ from: casey.address, to: taylor.address, airport: null })]) {
      const [on, usual] = [await quote(env, t), await quote(off, t)];
      const o = on.body.savedQuoteOffer as WebsiteQuoteOffer;
      assert.ok(o, `${t.from} to ${t.to}: ${on.body.amount}`);
      assert.deepEqual(parseWebsiteQuoteOffer(JSON.parse(JSON.stringify(o))), o, "the page reads back exactly what was sent");
      assert.equal(on.body.amount, usual.body.amount);
      assert.equal(on.body.journeyFareGbp, usual.body.journeyFareGbp);
      if (t.airport === "DUB") assert.ok(o.vehicleFarePence < o.originalPence, "Dublin Airport charges are not discounted");
    }
    const belfast = trip({ from: robin.address }), lisburn = trip({ from: alex.address });
    for (const [why, t] of [
      ["return", trip({ returnDate: standardFareTestDate(200, "12:00") })],
      ["Belfast to Dublin", belfast], ["Lisburn to Dublin, in the Belfast area", lisburn], ["below the minimum", trip({ from: morgan.address, to: "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK", airport: "BFS" })],
      ["Business Class", trip({ vehicle: "Executive" })],
    ] as const) {
      const reply = await quote(env, t);
      assert.equal("savedQuoteOffer" in reply.body, false, why);
    }
    // The owner's promotion dates stay out, except the two he let in (30 Dec 2026, 16:53). The holiday rate is part of the fare, and 10% comes off that fare.
    const weekday = (await offered(env, trip()))!;
    for (const [date, time] of [["2027-12-31", "00:00"], ["2027-12-31", "20:00"], ["2028-01-01", "00:01"], ["2028-01-01", "23:59"]] as const) {
      const t = trip({ date, time }), o = (await offered(env, t))!;
      assert.ok(o, `${date} ${time}`);
      assert.equal(o.savingPence, Math.floor(o.vehicleFarePence / 10));
      if (date === "2028-01-01") assert.ok(o.originalPence > weekday.originalPence, "at the holiday price, which is unchanged");
      assert.equal((await quote(env, t)).body.amount, (await quote(off, t)).body.amount);
    }
    for (const [date, time] of [["2027-12-30", "23:59"], ["2028-01-02", "00:00"], ["2027-12-25", "12:00"]] as const) assert.equal(await offered(env, trip({ date, time })), undefined, `${date} ${time}`);
    const ownerDates = await offerEnv({}, { promoSettings: { ...DEFAULT_PROMO_SETTINGS, blackoutDates: [], journeyBefore: "2027-06-01" } });
    assert.equal(await offered(ownerDates, trip({ date: "2027-06-02" })), undefined, "past the date his promotions run to");
    const floor = await offerEnv({ minimumVehicleFareGbp: 500 });
    assert.equal(await offered(floor, trip()), undefined, "the owner's own floor");
    // Asked for by an owner tool, or not asked for at all: nothing.
    assert.equal("savedQuoteOffer" in (await quote(env, trip(), { includeSavedQuoteOffer: undefined })).body, false);
    assert.equal(parseWebsiteQuoteOffer({ percent: 10, originalPence: 10300, vehicleFarePence: 9400, savingPence: 1000, totalPence: 9300, minutes: 30 }), null, "figures that don't add up are not shown");
    assert.equal(parseWebsiteQuoteOffer({ percent: 20, originalPence: 10000, vehicleFarePence: 10000, savingPence: 2000, totalPence: 8000, minutes: 30 }), null);
  });

  let journey: Trip, link = "", fullLink = "", env: OfferEnv;
  await check("claimed by email: one email, the exact figures, the real deadline and one Book now link; the full price is untouched", async () => {
    env = await offerEnv();
    journey = trip();
    emails.length = whatsApps.length = 0;
    const got = await claim(env, journey, { email: mail(alex) });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const o = got.body.offer;
    assert.equal(got.body.offerMessage, "sent");
    assert.deepEqual([o.originalPence, o.savingPence, o.totalPence], [got.preview.originalPence, got.preview.savingPence, got.preview.totalPence]);
    const left = Date.parse(o.expiresAt) - Date.now();
    assert.ok(left > 1439 * MINUTE && left <= 1440 * MINUTE);
    link = idOf(o.bookingUrl);
    fullLink = idOf(got.body.heldPrice.bookingUrl);
    assert.notEqual(link, fullLink);

    const toCustomer = emails.filter((e) => /^alex\.example\+\d+@example\.com$/.test(e.to));
    assert.equal(toCustomer.length, 1, "one message");
    assert.equal(whatsApps.length, 0, "and not on WhatsApp as well");
    const message = toCustomer[0]!;
    for (const part of [pounds(o.originalPence), pounds(o.savingPence), pounds(o.totalPence), `${o.untilLabel} (UK time)`, "Airport charges and tolls stay the same", "not booked yet", "no marketing or follow-up"]) {
      assert.ok(message.text.includes(part), `text says ${part}`);
      assert.ok(message.html.includes(part.replace(/&/g, "&amp;")), `html says ${part}`);
    }
    assert.equal(message.html.split(`id=${link}`).length - 1 >= 1, true);
    assert.equal(message.html.includes(fullLink), false, "no second booking link");
    assert.doesNotMatch(message.text, /24 hours|7 days|valid for 30/i);

    const record = (await env.TRACKING_STORE.get(`quick-quote:id:${link}`, "json")) as QuickQuoteRecord;
    const full = (await env.TRACKING_STORE.get(`quick-quote:id:${fullLink}`, "json")) as QuickQuoteRecord;
    assert.equal(record.expiresAt, o.expiresAt, "one deadline: quotation, message and page");
    assert.equal(rows(env)[0]!.expires_at, o.expiresAt);
    assert.equal(full.quotedAmount * 100, o.originalPence);
    assert.equal(full.discountType, "none");
    assert.equal("promotionalOffer" in full, false);
    assert.ok(Date.parse(full.expiresAt!) > Date.now() + 86_400_000, "the ordinary price keeps its own validity");
    // Nothing that identifies the customer is kept with the claim.
    const kept = JSON.stringify(rows(env));
    for (const secret of [alex.email, taylor.address, link]) assert.equal(kept.toLowerCase().includes(secret.toLowerCase()), false);
  });

  await check("one offer for a journey: not again, not on the other channel, not for another time that day, and never a later deadline", async () => {
    const before = rows(env)[0]!;
    emails.length = 0;
    for (const [t, to] of [[journey, { email: mail(alex) }], [journey, { email: mail(casey) }], [journey, { mobile: alex.mobile }], [{ ...journey, time: "13:30" }, { email: mail(alex) }]] as const) {
      const again = await claim(env, t, to);
      assert.equal(again.status, 409, JSON.stringify(to));
      assert.equal(again.body.code, "offer_used");
    }
    // The same customer can't collect a second one for another journey while the first is waiting.
    const other = await claim(env, trip({ from: casey.address, to: taylor.address, airport: null }), { email: mail(alex).toUpperCase() });
    assert.equal(other.body.code, "offer_used");
    assert.match(other.body.error, /already sent you an offer/);
    assert.equal(emails.filter((e) => /10%/.test(e.subject)).length, 0, "nothing more was sent");
    assert.equal(rows(env).length, 1);
    assert.equal(rows(env)[0]!.expires_at, before.expires_at);
    // A save without the offer is still allowed, at the full price.
    assert.equal((await save(env, journey, { email: mail(alex) })).status, 200);
  }, true);

  await check("the booking page: shows the offer, and refuses a new date or time", async () => {
    const seen = await call(env, "GET", `/quick-quotes/by-id?id=${link}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.quote.offer.totalPence, Math.round(seen.body.quote.quotedAmount * 100));
    assert.equal("claimId" in seen.body.quote.offer, false);
    assert.equal(JSON.stringify(seen.body).includes(fullLink), false);
    const moved = await call(env, "POST", "/quick-quotes/reschedule", { id: link, outboundDate: "2027-12-29", outboundTime: "12:00" });
    assert.equal(moved.status, 409);
    assert.match(moved.body.error, /date and time you were quoted/);
    const fullMoved = await call(env, "POST", "/quick-quotes/reschedule", { id: fullLink, outboundDate: journey.date, outboundTime: "12:30" });
    assert.equal(fullMoved.status, 200, "the ordinary quotation can still be changed");
  }, true);

  await check("payment: only the contact it was sent to, exactly the offer price, whatever the browser says", async () => {
    checkouts.length = 0;
    const stranger = await pay(env, link, journey, person(casey));
    assert.equal(stranger.status, 409);
    assert.equal(stranger.body.code, "offer_contact");
    const late = await pay(env, link, journey, person(alex), {}, { tripTime: "15:00" });
    assert.equal(late.body.code, "quick_quote_reschedule_required");
    assert.equal(checkouts.length, 0);

    // Two taps at the same moment: one payment page.
    const both = await Promise.all([pay(env, link, journey, person(alex), { expressDropOffSelected: false }), pay(env, link, journey, person(alex))]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body)));
    assert.equal(checkouts.length, 1);
    assert.equal(Math.round(checkouts[0]!.amount * 100), rows(env)[0]!.total_pence);
    assert.equal(rows(env)[0]!.status, "checkout");
    // Back to the page later: the same payment page, not another.
    const again = await pay(env, link, journey, person(alex));
    assert.equal(again.status, 200);
    assert.equal(again.body.checkoutId, checkouts[0]!.id);
    assert.equal(checkouts.length, 1);
  }, true);

  await check("paid: the booking keeps what was taken off, the offer is spent once, and the totals show it", async () => {
    const id = checkouts[0]!.id;
    paidIds.add(id);
    const pending = await getPendingCheckout(env.TRACKING_STORE, id);
    const done = await finalizePaidCheckout({ env: env as never, checkoutId: id, booking: pending!.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) as never });
    assert.equal(done.ok, true, JSON.stringify(done));
    const row = rows(env)[0]!;
    assert.equal(row.status, "redeemed");
    const booking = await getPaidBookingRecord(env.TRACKING_STORE, (done as { paymentReference: string }).paymentReference);
    assert.equal(Math.round(booking!.promotionalOffer!.savingGbp * 100), row.saving_pence);
    assert.equal(Math.round(booking!.promotionalOffer!.originalFareGbp * 100), row.original_pence);
    const spent = await pay(env, link, journey, person(alex));
    assert.equal(spent.status, 409);
    assert.equal(checkouts.length, 1);
    const report = await call(env, "GET", "/owner/saved-quote-offer", undefined, { "X-Owner-Key": OWNER_KEY });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.deepEqual(report.body.stats, { issued: 1, delivered: 1, booked: 1, waiting: 0, savingGbp: row.saving_pence / 100, revenueGbp: row.total_pence / 100 });
  }, true);

  await check("WhatsApp: one approved message to the number given, with the figures, deadline and the saved-quote button", async () => {
    const wa = await offerEnv(), t = trip();
    emails.length = whatsApps.length = 0;
    const got = await claim(wa, t, { mobile: casey.mobile });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const o = got.body.offer;
    assert.equal(whatsApps.length, 1);
    assert.equal(whatsApps[0]!.template, "mat_quote_offer", "its own marketing message, never the utility one");
    assert.deepEqual(whatsApps[0]!.params.filter((_, i) => i === 0 || i > 2), ["10%", pounds(o.totalPence), pounds(o.originalPence), pounds(o.savingPence), o.untilLabel]);
    assert.equal(whatsApps[0]!.button, got.body.token);
    assert.equal(emails.filter((e) => /10% off/.test(e.subject)).length, 0, "and no email as well");
    const opened = await call(wa, "GET", `/saved-quotes/by-token?t=${got.body.token}`);
    assert.equal(opened.body.quote.offer.bookingUrl, o.bookingUrl, "the button leads to the same offer");
    assert.ok(opened.body.quote.heldPrice, "beside the ordinary price");
    checkouts.length = 0;
    assert.equal((await pay(wa, idOf(o.bookingUrl), t, person(alex))).body.code, "offer_contact");
    assert.equal((await pay(wa, idOf(o.bookingUrl), t, { ...person(casey), email: alex.email })).status, 200, "the number is what counts");
    assert.equal(Math.round(checkouts[0]!.amount * 100), o.totalPence);
    // A link the customer shares themselves never carries it.
    assert.equal((await save(wa, trip(), {}, { channel: "whatsapp", claimOffer: true })).status, 400);
  });

  await check("a message that was certainly refused gives no offer and can be tried again; one that may have gone keeps it", async () => {
    const e = await offerEnv(), t = trip();
    emails.length = whatsApps.length = 0;
    whatsAppAnswers.push(400);
    const refused = await claim(e, t, { mobile: casey.mobile });
    assert.equal(refused.status, 502);
    assert.equal(refused.body.code, "offer_not_sent");
    assert.equal(rows(e)[0]!.status, "withdrawn");
    const closed = [...e.TRACKING_STORE.data.values()].map((v) => { try { return JSON.parse(v); } catch { return null; } }).find((v) => v?.promotionalOffer?.claimId && v.id);
    checkouts.length = 0;
    assert.notEqual((await pay(e, closed.id, t, person(casey))).status, 200, "its link can't be paid");
    assert.equal(checkouts.length, 0);
    assert.equal(emails.length, 0, "no alert about a quote nobody received");
    const retry = await claim(e, t, { email: mail(casey) });
    assert.equal(retry.status, 200, "another channel works straight away");
    assert.equal(rows(e).filter((r) => r.status === "issued").length, 1);

    const unsure = await offerEnv();
    whatsAppAnswers.push("network");
    const maybe = await claim(unsure, trip(), { mobile: taylor.mobile });
    assert.equal(maybe.status, 200);
    assert.equal(maybe.body.offerMessage, "not_confirmed");
    assert.equal(rows(unsure)[0]!.delivery, "uncertain");
  });

  await check("the end: a second before 24 hours still pays, 24 hours does not, and the full price is one tap away", async () => {
    const e = await offerEnv(), t = trip();
    const got = await claim(e, t, { email: mail(alex) });
    const id = idOf(got.body.offer.bookingUrl), ends = Date.parse(got.body.offer.expiresAt);
    assert.ok(Math.abs(ends - Date.now() - 1440 * MINUTE) < MINUTE, "24 hours from when it was sent");
    const saved = JSON.parse(e.TRACKING_STORE.data.get(`saved-quote:token:${got.body.token}`)!);
    checkouts.length = 0;
    clock.shift += ends - Date.now() + 1;
    const late = await pay(e, id, t, person(alex));
    assert.equal(late.status, 410);
    assert.match(late.body.error, /offer has ended/);
    assert.equal(idOf(late.body.fullPrice.url), idOf(got.body.heldPrice.bookingUrl));
    const page = await call(e, "GET", `/quick-quotes/by-id?id=${id}`);
    assert.equal(page.status, 410);
    assert.equal(page.body.fullPrice.amountLabel, pounds(got.body.offer.originalPence));
    const opened = await call(e, "GET", `/saved-quotes/by-token?t=${got.body.token}`);
    assert.equal("offer" in opened.body.quote, false, "the saved quote goes back to the ordinary price");
    assert.ok(opened.body.quote.heldPrice);
    assert.equal((await emailStillRelevant(e as never, { kind: "saved_quote_open", ref: `${got.body.token}|offer` })).ok, false, "a held email is never sent late");
    assert.equal((await claim(e, t, { email: mail(alex) })).body.code, "offer_used", "and it can't be started again");
    assert.equal(saved.promotionalOffer.expiresAt, got.body.offer.expiresAt);

    clock.shift = baseShift;
    const db = e.DRIVER_DB, claimId = rows(e)[0]!.id;
    assert.equal(await holdPromotionalOffer(db, { id: claimId, key: "a", now: new Date(ends) }), false, "at the exact moment it is over");
    clock.shift += ends - Date.now() - 1000;
    assert.equal((await pay(e, id, t, person(alex))).status, 200, "a second before, it still pays");
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), got.body.offer.totalPence);
    // If that payment is left unfinished, a reminder never advertises the offer once it is over.
    const pending = (await getPendingCheckout(e.TRACKING_STORE, checkouts.at(-1)!.id))!;
    assert.equal(idOf((await resumeLink(e as never, pending)).url), id);
    clock.shift += 2000;
    const after = await resumeLink(e as never, pending);
    assert.equal(idOf(after.url), idOf(got.body.heldPrice.bookingUrl));
    assert.equal(after.priceLabel, pounds(got.body.offer.originalPence));
  });

  await check("at the same moment: one claim for a journey, whatever the channel, and one payment for an offer", async () => {
    const e = await offerEnv(), db = e.DRIVER_DB, now = new Date(), expiresAt = new Date(now.getTime() + 30 * MINUTE).toISOString();
    const amounts = promotionalOfferAmounts(200, 191)!;
    const outcomes = await Promise.all(["website", "whatsapp", "website", "whatsapp"].map((source, i) =>
      claimPromotionalOffer(db, { id: `claim-${i}`, source: source as "website", channel: "email", journeyKey: "same", contactHash: `contact-${i}`, placeKey: null, pickupDate: "2027-02-10", amounts, expiresAt }, now)));
    assert.deepEqual(outcomes, ["claimed", "journey_used", "journey_used", "journey_used"]);
    const holds = await Promise.all(["a", "b", "c"].map((key) => holdPromotionalOffer(db, { id: "claim-0", key, now })));
    assert.deepEqual(holds, [true, false, false]);
  });

  await check("back hours later: the first payment page has closed unpaid, so the offer goes on one new page, once, at the same price", async () => {
    const sameDay = days, e = await offerEnv(), t = trip();
    days = sameDay; // the checks after this keep their own dates
    const got = await claim(e, t, { email: mail(alex) });
    const id = idOf(got.body.offer.bookingUrl), who = person(alex);
    checkouts.length = 0;
    paidIds.clear(); // page numbers start again
    assert.equal((await pay(e, id, t, who)).status, 200);
    const first = checkouts[0]!.id;
    // Still open: the same page, and nobody else's payment can take the offer.
    clock.shift += 20 * MINUTE;
    assert.equal((await pay(e, id, t, who)).body.checkoutId, first);
    assert.equal(checkouts.length, 1);
    closedIds.add(first);
    clock.shift += 5 * 60 * MINUTE;
    assert.equal((await pay(e, id, t, person(casey))).body.code, "offer_contact", "still only for the customer it was sent to");
    const both = await Promise.all([pay(e, id, t, who), pay(e, id, t, who)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body)));
    assert.equal(checkouts.length, 2, "one new page, however many taps");
    const second = checkouts[1]!;
    assert.notEqual(second.id, first);
    assert.equal(second.amount, checkouts[0]!.amount);
    assert.equal(rows(e)[0]!.checkout_key, second.id);
    assert.equal((await pay(e, id, t, who)).body.checkoutId, second.id, "and the link now opens the new page");
    assert.equal(checkouts.length, 2);
    // That one closes too: it moves again. After the deadline it does not.
    closedIds.add(second.id);
    assert.equal((await pay(e, id, t, who)).status, 200);
    assert.equal(checkouts.length, 3);
    closedIds.add(checkouts[2]!.id);
    clock.shift += 24 * 60 * MINUTE;
    assert.equal((await pay(e, id, t, who)).status, 410);
    assert.equal(checkouts.length, 3);
    closedIds.clear();
  });

  await check("a card page that could not be made frees the offer; the customer tries again", async () => {
    const e = await offerEnv(), t = trip();
    const got = await claim(e, t, { email: mail(alex) });
    checkouts.length = 0;
    cardAnswers.push(500);
    const failed = await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex));
    assert.equal(failed.status, 502);
    assert.equal(rows(e)[0]!.status, "issued");
    assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex))).status, 200);
  });

  await check("a stale page, an old price, a closed day or a database that can't be read: no offer, and the full price still books", async () => {
    const e = await offerEnv(), t = trip();
    const shown = (await offered(e, t))!;
    const changed = await save(e, t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: shown.totalPence - 100 });
    assert.equal(changed.body.code, "offer_price_changed");
    for (const [why, bad] of [["return", { ...t, returnDate: standardFareTestDate(220, "12:00") }], ["Belfast to Dublin", { ...t, from: robin.address }], ["Business Class", { ...t, vehicle: "Executive Mercedes (Business Class)" }]] as const) {
      const r = await save(e, bad, { email: mail(alex) }, { claimOffer: true, offerTotalPence: shown.totalPence });
      assert.notEqual(r.status, 200, why);
    }
    assert.equal(rows(e).length, 0, "none of them claimed anything");

    const got = await claim(e, t, { email: mail(alex) });
    checkouts.length = 0;
    e.sqlite.exec("ALTER TABLE promotional_offers RENAME TO away");
    const blind = await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex));
    assert.equal(blind.status, 503);
    assert.equal(checkouts.length, 0);
    assert.equal((await pay(e, idOf(got.body.heldPrice.bookingUrl), t, person(alex))).status, 200, "the ordinary quotation never depends on it");
    assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.originalPence);
  });

  await check("switched off after it was sent: the issued offer stands, and no new one is made", async () => {
    const e = await offerEnv(), t = trip();
    const got = await claim(e, t, { email: mail(alex) });
    const off = await call(e, "POST", "/owner/saved-quote-offer", { settings: { ...ON, website: "off" } }, { "X-Owner-Key": OWNER_KEY });
    assert.equal(off.body.settings.website, "off");
    assert.equal(await offered(e, trip()), undefined);
    checkouts.length = 0;
    assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex))).status, 200);
    assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.totalPence);
  });

  await check("a booking's own note of the offer is read back only when it is whole", () => {
    const whole = { claimId: "claim-1", source: "website", percent: 10, originalFareGbp: 209, savingGbp: 20.5 };
    assert.deepEqual(bookedPromotionalOffer({ promotionalOffer: { ...whole, extra: "x" } }), whole);
    for (const bad of [undefined, null, "10%", {}, { ...whole, claimId: "" }, { ...whole, source: "other" }, { ...whole, savingGbp: "20" }, { ...whole, savingGbp: -1 }]) assert.equal(bookedPromotionalOffer({ promotionalOffer: bad }), undefined);
  });

  await check("New Year's Eve and New Year's Day go all the way through: offered, sent, paid at the offer price", async () => {
    for (const date of ["2027-12-31", "2028-01-01"]) {
      const e = await offerEnv(), t = trip({ date });
      const got = await claim(e, t, { email: mail(alex) });
      assert.equal(got.status, 200, JSON.stringify(got.body));
      checkouts.length = 0;
      assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex))).status, 200);
      assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.totalPence);
    }
  });

  await check("the city centre prices, Belfast City (#1426) and Belfast International (#1432): off and on, day and night, unchanged by the offer, which is always given on them; with them off, never under a minimum", async () => {
    const centre = "10 Example Street, Belfast BT1 5GS", seen: string[] = [];
    const airports = {
      BHD: { name: "George Best Belfast City Airport (BHD), Belfast, UK", access: 4, price: 29, night: 38, minimums: [0, 37] },
      BFS: { name: "Belfast International Airport (BFS), Crumlin, UK", access: 5, price: 57, night: null, minimums: [0, 45, 50] },
    } as const;
    for (const [code, a] of Object.entries(airports) as [keyof typeof airports, (typeof airports)[keyof typeof airports]][]) {
      const set = async (e: OfferEnv, on: boolean, minimum: number) => {
        const owner = await getOwnerPricingSettings(e.TRACKING_STORE);
        await saveOwnerPricingSettings(e.TRACKING_STORE, {
          ...owner, terminalAccess: { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true },
          ...(code === "BHD" ? { bhdMinimumSaloonFareGbp: minimum, cityCentreFare: { enabled: on, saloonFareGbp: 29, nightExtraGbp: 9 } } : { bfsMinimumSaloonFareGbp: minimum, bfsCityCentreFare: { enabled: on, saloonFareGbp: 57, nightExtraGbp: 0 } }),
          night: { ...owner.night, enabled: true, surchargeRate: 0.1, startMinutes: 1320, endMinutes: 600 },
        });
        return e;
      };
      for (const priceOn of [false, true]) for (const time of ["12:00", "05:00"]) for (const minimum of a.minimums) for (const back of [false, true]) {
        const t = trip(back ? { from: a.name, to: centre, airport: code, fromAirport: true, time } : { from: centre, to: a.name, airport: code, time });
        const on = await set(await offerEnv(), priceOn, minimum), off = await set(await offerEnv(null), priceOn, minimum);
        const [with_, without] = [await quote(on, t), await quote(off, t)];
        const why = `${code} ${priceOn ? "on" : "off"} ${time} minimum ${minimum} ${back ? "from" : "to"} the airport`;
        const o = with_.body.savedQuoteOffer as WebsiteQuoteOffer | undefined;
        assert.deepEqual([with_.body.amount, with_.body.journeyFareGbp, with_.body.nightWeekendSurchargeGbp], [without.body.amount, without.body.journeyFareGbp, without.body.nightWeekendSurchargeGbp], why);
        if (o) {
          if (!priceOn) assert.ok(o.vehicleFarePence - o.savingPence >= Math.max(30, minimum) * 100, `${why}: never under the minimum`);
          assert.equal(o.savingPence, Math.floor(o.vehicleFarePence / 10), why);
          assert.equal(o.originalPence - o.vehicleFarePence, a.access * 100, `${why}: the airport charge is not reduced`);
        }
        // Owner, 31 Dec 2026: the offer is allowed on his own city centre prices, whatever his minimum fares are.
        if (priceOn) assert.ok(o, `${why}: offered on his city centre price`);
        if (priceOn && time === "12:00") assert.equal(o!.totalPence, code === "BFS" ? 5180 : 2650, why);
        const saved = o ? await claim(on, t, { email: mail(alex) }) : await save(on, t, { email: mail(alex) });
        assert.equal(saved.status, 200, `${why} ${JSON.stringify(saved.body)} ${JSON.stringify(o)}`);
        const full = Math.round(saved.body.heldPrice.amount);
        if (priceOn && time === "12:00") assert.equal(full, a.price, `${why}: his price`);
        if (priceOn && time === "05:00") assert.ok(a.night ? full === a.night : full > a.price, `${why}: and more at night`);
        if (o) assert.equal(Math.round(saved.body.heldPrice.amount * 100), o.originalPence, why);
        // The full price is charged exactly, and so is the offer.
        const plain = await save(off, t, { email: mail(casey) });
        assert.equal(plain.body.heldPrice.amount, saved.body.heldPrice.amount, why);
        checkouts.length = 0;
        assert.equal((await pay(off, idOf(plain.body.heldPrice.bookingUrl), t, person(casey), {}, { airportCode: code, isFromAirport: back })).status, 200, why);
        assert.equal(checkouts[0]!.amount, plain.body.heldPrice.amount, why);
        if (o) {
          checkouts.length = 0;
          assert.equal((await pay(on, idOf(saved.body.offer.bookingUrl), t, person(alex), {}, { airportCode: code, isFromAirport: back })).status, 200, why);
          assert.equal(Math.round(checkouts[0]!.amount * 100), o.totalPence, why);
        }
        if (!back) seen.push(`${why}: £${saved.body.heldPrice.amount}${o ? ` → ${pounds(o.totalPence)}` : ", no offer"}`);
      }
    }
    assert.ok(seen.some((line) => / off .*minimum (?:37|50).*no offer/.test(line)), "with the price off, his minimum still refuses it");
    realLog(`    ${seen.join("\n    ")}`);
  });

  await check("only his city centre prices are let under a minimum: found by position, for that airport, direction and vehicle, and only while switched on", () => {
    const hall = { lat: 54.5964, lng: -5.9301 }, queens = { lat: 54.5844, lng: -5.9342 }, airport = { lat: 54.6575, lng: -6.2158 };
    const base = defaultOwnerPricingSettings(), saloon = "Standard Saloon (1–4 passengers)", estate = "Estate Car (1–4 passengers)";
    const pricing = { ...base, bfsMinimumSaloonFareGbp: 49, bhdMinimumSaloonFareGbp: 37, estate: { ...base.estate, upliftGbp: 9 }, bfsCityCentreFare: { enabled: true, saloonFareGbp: 57, nightExtraGbp: 0 }, cityCentreFare: { enabled: false, saloonFareGbp: 29, nightExtraGbp: 9 } };
    const floor = (more: { vehicle?: string; code?: string; from?: boolean; pickup?: typeof hall | null; dropoff?: typeof hall | null } = {}) =>
      offerFareFloorGbp(pricing, more.vehicle ?? saloon, [more.code ?? "BFS"], { airportCode: more.code ?? "BFS", fromAirport: more.from ?? false, ends: { pickup: more.pickup === undefined ? hall : more.pickup, dropoff: more.dropoff === undefined ? airport : more.dropoff } });
    assert.deepEqual([floor(), floor({ vehicle: estate }), floor({ from: true, pickup: airport, dropoff: hall })], [0, 0, 0]);
    assert.equal(floor({ pickup: queens }), 49, "outside the centre");
    assert.equal(floor({ pickup: null }), 49, "not placed by the server");
    assert.equal(floor({ from: true }), 49, "the centre at the wrong end");
    assert.equal(floor({ code: "BHD" }), 37, "that airport's price is off");
    assert.equal(offerFareFloorGbp(pricing, saloon, ["BFS"]), 49, "no positions given");
  });

  await check("his city centre prices, the edges: an Estate to the penny, his own floor for offers, a price switched off or moved before the claim, and two airports", async () => {
    const centre = "10 Example Street, Belfast BT1 5GS", estate = "Estate Car (1–4 passengers)";
    const names = { BHD: "George Best Belfast City Airport (BHD), Belfast, UK", BFS: "Belfast International Airport (BFS), Crumlin, UK" };
    const prices = async (e: OfferEnv, on = true) => {
      const owner = await getOwnerPricingSettings(e.TRACKING_STORE);
      await saveOwnerPricingSettings(e.TRACKING_STORE, {
        ...owner, terminalAccess: { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true }, estate: { ...owner.estate, upliftGbp: 9 }, bfsMinimumSaloonFareGbp: 49, bhdMinimumSaloonFareGbp: 37,
        bfsCityCentreFare: { enabled: on, saloonFareGbp: 57, nightExtraGbp: 0 }, cityCentreFare: { enabled: on, saloonFareGbp: 29, nightExtraGbp: 9 },
      });
      clock.shift += 60_000; // past the Worker's short memory of the prices
      return e;
    };
    const to = (code: "BHD" | "BFS", back = false, more: Partial<Trip> = {}) => trip(back ? { from: names[code], to: centre, airport: code, fromAirport: true, ...more } : { from: centre, to: names[code], airport: code, ...more });

    for (const [code, full, lower] of [["BFS", 6600, 5990], ["BHD", 3800, 3460]] as const) for (const back of [false, true]) {
      const e = await prices(await offerEnv()), t = to(code, back, { vehicle: estate }), why = `Estate ${code} ${back ? "from" : "to"}`;
      const got = await claim(e, t, { email: mail(alex) });
      assert.equal(got.status, 200, `${why} ${JSON.stringify(got.body)}`);
      assert.deepEqual([got.preview.originalPence, got.preview.totalPence], [full, lower], why);
      checkouts.length = 0;
      assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex), {}, { vehicle: estate, airportCode: code, isFromAirport: back })).status, 200, why);
      assert.equal(Math.round(checkouts[0]!.amount * 100), lower, why);
    }

    // The floor he sets for offers, in the dashboard, still decides which fares can have one: £57 is £52 of vehicle fare.
    assert.ok(await offered(await prices(await offerEnv({ minimumVehicleFareGbp: 52 })), to("BFS")));
    assert.equal(await offered(await prices(await offerEnv({ minimumVehicleFareGbp: 53 })), to("BFS")), undefined);

    // Shown, then his price is switched off, or the pickup is somewhere else, before it is claimed: nothing is issued.
    for (const change of ["switched off", "moved"] as const) {
      const e = await prices(await offerEnv()), t = to("BFS"), shown = (await offered(e, t))!;
      assert.equal(shown.totalPence, 5180);
      if (change === "switched off") await prices(e, false);
      const got = await save(e, change === "moved" ? { ...t, from: morgan.address } : t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: shown.totalPence });
      assert.ok(got.status >= 400, `${change} ${JSON.stringify(got.body)}`);
      assert.equal(rows(e).length, 0, change);
    }

    // Between his two Belfast airports is not a city centre trip: his minimums still hold there.
    const both = await prices(await offerEnv()), between = await offered(both, trip({ from: names.BFS, to: names.BHD, airport: "BFS", fromAirport: true }));
    if (between) assert.ok(between.vehicleFarePence - between.savingPence >= 4900);

    // The owner's own example: City Hall, with no door number, all the way to payment, and one offer for it that day.
    const e = await prices(await offerEnv()), hall = to("BFS", false, { from: "City Hall, Belfast BT1 5GS, UK" });
    const got = await claim(e, hall, { email: mail(alex) });
    assert.deepEqual([got.status, got.preview.originalPence, got.preview.totalPence], [200, 5700, 5180]);
    checkouts.length = 0;
    assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), hall, person(alex), {}, { airportCode: "BFS" })).status, 200);
    assert.equal(checkouts[0]!.amount, 51.8);
    const again = await claim(e, { ...hall, from: CITY_HALL }, { email: mail(casey) });
    assert.deepEqual([again.status, again.body.code], [409, "offer_used"], "written another way, it is the same place");
    // A made-up building at the same postcode earns nothing either, and the full price can still be booked.
    const invented = { ...hall, from: "Made Up House, Donegall Square N, Belfast BT1 5GS" }, refused = await claim(e, invented, { email: mail(robin) });
    assert.deepEqual([refused.status, refused.body.code, rows(e).length], [409, "offer_used", 1]);
    const plain = await save(e, invented, { email: mail(robin) });
    assert.deepEqual([plain.status, plain.body.heldPrice.amount], [200, 57]);
    // A street, a town or a postcode on its own is still nobody's address.
    for (const from of ["Castle Street, Belfast BT1 1HE", "Donegall Square North, Belfast BT1 5GS", "Belfast City Centre, Belfast BT1 5GS", "Belfast BT1 5GS", "BT1 5GS", "City Hall, Belfast"]) {
      assert.equal(await offered(await prices(await offerEnv()), to("BFS", false, { from })), undefined, from);
    }
  });

  await check("public buildings: known by name with their postcode, and never a street, an estate or an area named after one", () => {
    const end = (label: string) => promotionalOfferEnd({ label });
    for (const label of ["City Hall, Belfast BT1 5GS, UK", "Belfast City Hall, Donegall Square N, Belfast BT1 5GS", "Belfast City Hall BT1 5GS", "Queen's University Belfast, University Road, Belfast BT7 1NN", "Belfast Castle, Antrim Road, Belfast BT15 5GR", "Grand Central Station, Belfast BT12 5AA", "Grand Opera House, Great Victoria Street, Belfast BT2 7HR", "Example Shopping Centre, Lisburn BT28 1AA"]) {
      assert.match(end(label)?.written ?? "", /^bt[0-9a-z]+#named$/, label);
    }
    for (const label of ["Castle Street, Belfast BT1 1HE", "Castle Meadows, Lisburn BT28 1AA", "Station Road, Bangor BT20 4AA", "University Avenue, Belfast BT7 1GX", "Theatre Lane, Newry BT34 1AA", "Museum Gardens, Belfast BT9 5AB", "Belfast City Centre, Belfast BT1 5GS", "Rose Cottage, near the Castle, Comber BT23 5AA", "Newcastle, Co. Down BT33 0AA", "Belfast BT1 5GS", "City Hall, Belfast"]) {
      assert.equal(end(label), null, label);
    }
    // "Hotels etc don't have door numbers": a building's name stands for its number when its road and postcode are there.
    for (const label of ["Culloden Estate and Spa, Bangor Rd, Holywood BT18 0EX, UK", "Slieve Donard, Downs Rd, Newcastle BT33 0AH, UK", "Example Restaurant, High St, Holywood BT18 9AA", "Rose Cottage, Main Street, Comber BT23 5AA"]) assert.match(end(label)?.written ?? "", /^bt[0-9a-z]+#named$/, label);
    for (const label of ["Lough Erne Resort, Belleek Rd, Enniskillen BT93 7ED", "Example Inn, Bushmills BT57 8XX"]) assert.match(end(label)?.written ?? "", /#named$/, label);
    // Words are no proof of a building, so another spelling, road or name at the postcode, real or made up, is the same address.
    for (const alias of ["The Slieve Donard, Downs Road, Newcastle, County Down, BT33 0AH", "SLIEVE DONARD RESORT & SPA, Downs Rd., Newcastle, bt330ah", "Made Up House, Downs Rd, Newcastle BT33 0AH", "Made Up House, Other Street, Newcastle BT33 0AH"]) {
      assert.equal(end(alias)?.written, end("Slieve Donard, Downs Rd, Newcastle BT33 0AH")!.written, alias);
    }
    const at = { lat: 54.2107, lng: -5.8847 };
    assert.equal(promotionalOfferEnd({ label: "Made Up House, Downs Rd, Newcastle BT33 0AZ", ...at })!.placed, promotionalOfferEnd({ label: "Slieve Donard, Downs Rd, Newcastle BT33 0AH", ...at })!.placed, "nor does another postcode at the same position");
    for (const label of ["Main Street, Church Road, Lisburn BT28 1AA", "Castle Meadows, Station Road, Lisburn BT28 1AA", "Titanic Quarter, Queens Road, Belfast BT3 9DT", "Belfast, Great Victoria Street, BT2 7AP", "Near the Spar, Main Street, Comber BT23 5AA", "Example Business Park, Airport Road, Belfast BT3 9XX", "Slieve Donard, Newcastle BT33 0AH", "Slieve Donard, Downs Rd, Newcastle", "Donegall Square N, Belfast BT1 5GS"]) assert.equal(end(label), null, label);
    // A door number, where there is one, still says which address it is; so does a flat above a station.
    assert.equal(end("1 Station House, Station, Bangor BT20 4AA")!.written, "bt204aa#1");
    assert.deepEqual(end("City Hall, Belfast BT1 5GS, UK"), end("Belfast City Hall, Donegall Square N, Belfast BT1 5GS"));
  });

  await check("a browser can't write an offer onto a booking: the full-price link stays full price, with no offer noted", async () => {
    const e = await offerEnv(), t = trip();
    const got = await claim(e, t, { email: mail(alex) });
    const full = (await getQuickQuote(e.TRACKING_STORE, idOf(got.body.offer.bookingUrl)))!.promotionalOffer!.fullPriceQuoteId;
    checkouts.length = 0;
    const forged = { claimId: rows(e)[0]!.id, source: "website", percent: 10, originalFareGbp: 209, savingGbp: 20 };
    assert.equal((await pay(e, full, t, person(alex), { promotionalOffer: forged }, { promotionalOffer: forged })).status, 200);
    assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.originalPence);
    assert.equal("promotionalOffer" in (await getPendingCheckout(e.TRACKING_STORE, checkouts[0]!.id))!.booking, false);
  });

  await check("another spelling, another time, another day: one offer for a journey, and one for a customer in 24 hours", async () => {
    const claims = (e: OfferEnv, id: string, more: object) => claimPromotionalOffer(e.DRIVER_DB, { id, source: "website", channel: "email", journeyKey: id, placeKey: null, contactHash: id, pickupDate: "2027-02-10", amounts: promotionalOfferAmounts(200, 191)!, expiresAt: new Date(Date.now() + 30 * MINUTE).toISOString(), ...more }, new Date());
    const at = { lat: 54.17012, lng: -6.33988 }, near = { lat: 54.17021, lng: -6.33979 };
    const keys = (label: string, p: { lat?: number; lng?: number } = {}, date = "2027-02-10") => promotionalOfferJourneyKeys({ pickup: { label, ...p }, dropoff: { label: DUB }, date }, "s");
    const same = async (a: Parameters<typeof keys>, b: Parameters<typeof keys>) => {
      const [x, y] = [await keys(...a), await keys(...b)];
      assert.ok(x && y, `${a[0]} / ${b[0]}`);
      return x.journeyKey === y.journeyKey || (x.placeKey !== null && x.placeKey === y.placeKey);
    };
    const home = "27 Example Park, Newry BT34 1AA";
    for (const [b, p] of [["27 EXAMPLE PK NEWRY BT341AA", {}], ["27 Example Park, Newry", near], ["27, Example Park, Newry, Co Down, BT34 1AA, UK", {}]] as const) assert.ok(await same([home, at], [b, p]), b);
    assert.ok(await same(["Flat 2, 27 Example Park, Newry BT34 1AA"], ["27 Example Park, Apt 2, BT34 1AA"]));
    assert.ok(await same(["Example Hotel, 5 Example Street, Newry BT34 1AA"], ["Example Hotel, Newry BT34 1AA"]), "a hotel, with or without its street number");
    assert.ok(await same(["1 Example Road, Swords, K67 X285"], ["Example House, Swords K67X285"]), "an Eircode is one address");
    for (const b of ["29 Example Park, Newry BT34 1AA", "27a Example Park, Newry BT34 1AA", "Flat 2, 27 Example Park, Newry BT34 1AA"]) assert.ok(!(await same([home, at], [b, near])), `${b} is another customer`);
    assert.ok(!(await same(["Flat A, 27 Example Park, Newry BT34 1AA"], ["Flat B, 27 Example Park, Newry BT34 1AA"])));
    assert.ok(!(await same(["27 Example Hospital Road, Newry BT34 1AA"], ["29 Example Hospital Road, Newry BT34 1AA"])), "a road named after a hospital is not a hospital");
    assert.ok(!(await same([home, at], [home, at, "2027-02-11"])), "another day");
    // Not precise enough to tell one customer from the next: no offer, whatever else is known.
    for (const [label, p] of [["Example Park, Newry BT34 1AA", at], ["Newry", at], ["BT34 1AA", at], ["Example Close, Newry", {}], ["27 Example Park, Newry", {}], ["", at]] as const) assert.equal(await keys(label, p), null, label);
    const key = (await keys(home, at))!.placeKey;
    const e = await offerEnv();
    assert.equal(await claims(e, "a", { placeKey: key }), "claimed");
    assert.equal(await claims(e, "b", { placeKey: key }), "journey_used");
    assert.equal(await claims(e, "c", { contactHash: "a", pickupDate: "2027-02-20" }), "contact_busy", "within 24 hours");
    const was = clock.shift;
    clock.shift += 25 * 60 * MINUTE;
    assert.equal(await claims(e, "d", { contactHash: "a" }), "contact_busy", "never two for one day");
    assert.equal(await claims(e, "f", { contactHash: "a", pickupDate: "2027-02-20" }), "claimed");
    clock.shift = was;
  });

  await check("changing the time or vehicle never earns a second offer, from either contact; a neighbour still gets their own", async () => {
    const e = await offerEnv(), t = trip();
    assert.equal((await claim(e, t, { email: mail(alex) })).status, 200);
    for (const [again, to] of [[{ ...t, time: "17:00" }, { email: mail(alex) }], [{ ...t, time: "18:00", vehicle: "Estate" }, { email: mail(casey) }], [{ ...t, time: "19:00" }, { mobile: taylor.mobile }]] as const) {
      const r = await claim(e, again, to);
      assert.equal(r.body.code, "offer_used", JSON.stringify([again.time, to]));
    }
    const nextDoor = t.from.replace(/\d+/, (n) => String(Number(n) + 2));
    assert.notEqual(nextDoor, t.from);
    assert.equal((await claim(e, { ...t, from: nextDoor }, { email: mail(casey) })).status, 200, "next door, the same day and airport");
    assert.equal(rows(e).filter((r) => r.status !== "withdrawn").length, 2);
    // The same door without its postcode is known by the server's own position. One sent by the browser counts for nothing.
    const noPostcode = { ...t, from: t.from.replace(/,?\s*BT\d+\s*\d[A-Z]{2}/i, "") };
    assert.notEqual(noPostcode.from, t.from);
    const shown = (await offered(e, noPostcode))!;
    const forged = { pickupLabel: noPostcode.from, dropoffLabel: t.to, airportCode: "DUB", isAirportTrip: true, isFromAirport: false, tripDate: t.date, tripTime: "20:00", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", tripLabel: "Airport transfer" };
    for (const journey of [forged, { ...forged, pickupLat: 54.9, pickupLng: -6.9 }]) {
      const r = await save(e, noPostcode, { email: mail(robin) }, { claimOffer: true, offerTotalPence: shown.totalPence, journey });
      assert.equal(r.body.code, "offer_used", JSON.stringify(r.body));
    }
    // The house number left out: not offered, not given if asked for anyway, and the ordinary quote still saves.
    const noDoor = { ...t, from: t.from.replace(/^\s*\d+\s+/, "") };
    assert.notEqual(noDoor.from, t.from);
    assert.equal(await offered(e, noDoor), undefined);
    assert.equal((await save(e, noDoor, { email: mail(robin) }, { claimOffer: true, offerTotalPence: 1 })).body.code, "offer_unavailable");
    assert.equal((await save(e, noDoor, { email: mail(robin) })).status, 200);
  });

  await check("WhatsApp only with its own approved message: until then email only, and the utility message never carries a discount", async () => {
    for (const status of ["pending", "rejected", "paused"]) {
      whatsAppOffer.status = status;
      const e = await offerEnv(), t = trip();
      emails.length = whatsApps.length = 0;
      const preview = (await offered(e, t))!;
      assert.equal(preview.whatsapp, false);
      const refused = await save(e, t, { mobile: casey.mobile }, { claimOffer: true, offerTotalPence: preview.totalPence });
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /choose email/);
      assert.deepEqual([rows(e).length, whatsApps.length, emails.length], [0, 0, 0]);
      const report = await call(e, "GET", "/owner/saved-quote-offer", undefined, { "X-Owner-Key": OWNER_KEY });
      assert.equal(report.body.whatsappReady, false);
      assert.equal((await claim(e, t, { email: mail(casey) })).status, 200, "email still works");
      // The ordinary full-price link by WhatsApp is unchanged.
      assert.equal((await save(e, trip(), { mobile: taylor.mobile })).status, 200);
      assert.equal(whatsApps.at(-1)!.template, "mat_web_quote_link");
      assert.doesNotMatch(whatsApps.at(-1)!.params.join(" "), /save|was £|10%/i);
    }
    whatsAppOffer.status = "approved";
    assert.equal((await offered(await offerEnv(), trip()))!.whatsapp, true);
    assert.equal(quoteOfferTemplateDefinition().category, "MARKETING");
    assert.equal(whatsAppTemplateDefinitions().some((d) => d.name === "mat_quote_offer"), false, "never submitted with the others");
  });

  await check("the offer's own key: without it no offer is made or paid, and no other key stands in for it", async () => {
    for (const secret of ["", "   ", "too-short"]) {
      const bare = Object.assign(await offerEnv({}, { secret }), { PROMO_HASH_SECRET: "p".repeat(44) }), t = trip();
      assert.equal(await offered(bare, t), undefined);
      assert.equal((await save(bare, t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 100 })).body.code, "offer_unavailable");
      const panel = await call(bare, "GET", "/owner/saved-quote-offer", undefined, { "X-Owner-Key": OWNER_KEY });
      assert.equal(panel.status, 503);
      assert.match(panel.body.error, /SAVED_QUOTE_OFFER_HASH_SECRET/);
      assert.equal(rows(bare).length, 0);
      assert.equal((await save(bare, t, { email: mail(casey) })).status, 200, "an ordinary saved quote never needs it");
    }
    // Taken away, or changed, after an offer was sent: that offer can't be paid, and the full price still can.
    for (const [key, status] of [["", 503], ["another-key-another-key-another-key-0", 409]] as const) {
      const e = await offerEnv() as OfferEnv & { SAVED_QUOTE_OFFER_HASH_SECRET: string }, t = trip();
      const got = await claim(e, t, { email: mail(alex) });
      e.SAVED_QUOTE_OFFER_HASH_SECRET = key;
      checkouts.length = 0;
      assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex))).status, status);
      assert.equal(checkouts.length, 0);
      assert.equal((await pay(e, idOf(got.body.heldPrice.bookingUrl), t, person(alex))).status, 200);
      assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.originalPence);
    }
  });

  await check("published before the key and the tables exist: quotes, receipts, saved quotes, payment and the booking are as they are today", async () => {
    const bare = await offerEnv(null, { migrated: false, secret: "" }), t = trip();
    const ready = await offerEnv(null);
    const plain = (r: { body: Record<string, any> }) => { const { quoteReceipt, diagnostics: { stageMs: _took, routeReused: _remembered, ...diagnostics }, ...rest } = r.body; assert.equal(typeof quoteReceipt, "string"); return JSON.stringify({ ...rest, diagnostics }); };
    const [a, b, unasked] = [await quote(bare, t), await quote(ready, t), await quote(bare, t, { includeSavedQuoteOffer: undefined })];
    assert.equal(plain(a), plain(b));
    assert.equal(plain(a), plain(unasked));
    assert.equal("savedQuoteOffer" in a.body, false);
    emails.length = checkouts.length = 0;
    const saved = await save(bare, t, { email: mail(alex) });
    assert.equal(saved.status, 200);
    assert.equal("offer" in saved.body, false);
    assert.equal(emails.filter((e) => /10% off/.test(e.subject + e.text)).length, 0);
    assert.equal((await pay(bare, idOf(saved.body.heldPrice.bookingUrl), t, person(alex))).status, 200);
    const id = checkouts[0]!.id;
    paidIds.add(id);
    const pending = await getPendingCheckout(bare.TRACKING_STORE, id);
    const done = await finalizePaidCheckout({ env: bare as never, checkoutId: id, booking: pending!.booking, logPaidBookingCalendar: async () => ({ logged: true, events: 0, eventIds: [] }) as never });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal("promotionalOffer" in (await getPaidBookingRecord(bare.TRACKING_STORE, (done as { paymentReference: string }).paymentReference))!, false);
    assert.equal((await save(bare, trip(), { email: mail(casey) }, { claimOffer: true, offerTotalPence: 100 })).body.code, "offer_unavailable");
    assert.equal((await call(bare, "POST", "/owner/saved-quote-offer", { settings: ON }, { "X-Owner-Key": OWNER_KEY })).status, 503, "and it can't be switched on");
  });

  await check("changing the promo code or quote receipt key does nothing to an offer, and the offer's key does nothing to theirs", async () => {
    const e = await offerEnv() as OfferEnv & Record<string, unknown>, t = trip();
    const got = await claim(e, t, { email: mail(alex) });
    e.PROMO_HASH_SECRET = "p".repeat(44);
    e.QUOTE_RECEIPT_SECRET = "another-test-only-receipt-secret";
    const again = await claim(e, { ...t, time: "17:00" }, { email: mail(alex) });
    assert.equal(again.body.code, "offer_used", "still recognised");
    checkouts.length = 0;
    assert.equal((await pay(e, idOf(got.body.offer.bookingUrl), t, person(alex))).status, 200);
    assert.equal(Math.round(checkouts[0]!.amount * 100), got.body.offer.totalPence);
    // Only the offer's own file, and the list of settings, know its key; the promo code files are as they were.
    const using = readdirSync("workers/addresses/src").filter((f) => f.endsWith(".ts") && readFileSync(`workers/addresses/src/${f}`, "utf8").includes("SAVED_QUOTE_OFFER_HASH_SECRET")).sort();
    assert.deepEqual(using, ["index.ts", "promotional-offer.ts"]);
    assert.equal(await promoEmailHash(alex.email), await promoEmailHash(alex.email, ""), "today's promo code hashing, with no key");
    assert.doesNotMatch(readFileSync("workers/addresses/src/promotional-offer.ts", "utf8"), /PROMO_HASH_SECRET|QUOTE_RECEIPT_SECRET/);
  });

  await check("the database step: adds only its own tables, can be run twice, and its undo leaves the rest alone", () => {
    const db = new DatabaseSync(":memory:"), folder = "workers/addresses/migrations/driver-db";
    const all = readdirSync(folder).filter((f) => f.endsWith(".sql")).sort();
    const schema = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r })) as { name: string }[];
    for (const f of all.filter((f) => !f.startsWith("0010"))) db.exec(readFileSync(`${folder}/${f}`, "utf8"));
    const before = schema(), step = readFileSync(`${folder}/0010_promotional_offers.sql`, "utf8");
    db.exec(step);
    const after = schema();
    db.exec(step);
    assert.deepEqual(schema(), after);
    assert.deepEqual(after.filter((r) => !/promotional_offer/.test(r.name)), before);
    db.exec(/DROP TABLE promotional_offers; DROP TABLE promotional_offer_settings;/.exec(step)![0]);
    assert.deepEqual(schema(), before);
  });

  await check("the promotion's end: UK time to the minute, blank is no end, and anything unreadable has ended", () => {
    const end = promotionalOfferEndFromUk("2027-01-06T23:59")!;
    assert.equal(end, "2027-01-06T23:59:00.000Z");
    assert.equal(promotionalOfferEndFromUk("2027-07-06T23:59"), "2027-07-06T22:59:00.000Z", "summer time");
    for (const value of ["2027-01-06T23:59", "2027-07-06T00:00", ""]) assert.equal(promotionalOfferEndToUk(promotionalOfferEndFromUk(value)!), value);
    assert.equal(promotionalOfferEndFromUk(" "), null);
    for (const value of ["2027-01-06", "2027-02-30T10:00", "6/1/2027", "2027-01-06T25:00"]) assert.equal(promotionalOfferEndFromUk(value), undefined, value);
    assert.deepEqual([promotionalOfferEnded({ endsAt: end }, new Date(Date.parse(end) - 1)), promotionalOfferEnded({ endsAt: end }, new Date(end)), promotionalOfferEnded({ endsAt: null }, new Date(end))], [false, true, false]);
    assert.equal(promotionalOfferUntilLabel(end, new Date("2027-01-01T12:00:00Z")), "Wednesday 6 January, 11:59pm");
    // The dashboard sends the end, and calls it saved only when the server states the same one.
    assert.deepEqual(savedQuoteOfferChoices({ ...ON, endsAt: end }), { ...ON, endsAt: end });
    assert.deepEqual([sameSavedQuoteOfferChoices({ ...ON, endsAt: end }, { ...ON, endsAt: end }), sameSavedQuoteOfferChoices({ ...ON, endsAt: end }, ON)], [true, false]);
    // Saved before there was an end date: exactly as it was.
    assert.deepEqual(parsePromotionalOfferSettings({ website: "on", minutes: 1440, minimumVehicleFareGbp: 0, updatedAt: "x" }), { website: "on", minutes: 1440, minimumVehicleFareGbp: 0, endsAt: null, updatedAt: "x" });
    for (const endsAt of ["soon", 5, "2027-01-06", ""]) {
      const read = parsePromotionalOfferSettings({ ...ON, endsAt });
      assert.deepEqual([read.website, promotionalOfferEnded(read, new Date())], ["off", true], String(endsAt));
    }
  });

  await check("the promotion's end on the website: shown with its date before it; not shown, and not claimable, from that minute; switches untouched", async () => {
    const kept = days; // dates used here are given back: later checks need theirs before the next Christmas
    const e = await offerEnv({});
    await saveBelfastDublinOfferSettings(e.TRACKING_STORE as never, { website: "on", whatsapp: "off", percent: 10 });
    const t = trip(), south = trip({ from: robin.address }), before = trip();
    const plain = await offered(e, t);
    assert.ok(plain && !("promotionEndsAt" in plain), "no end set: nothing about one is sent");
    const end = new Date(Math.ceil((Date.now() + 10 * MINUTE) / MINUTE) * MINUTE);
    await savePromotionalOfferSettings(e.DRIVER_DB, { ...ON, endsAt: end.toISOString() }, new Date());
    const shown = (await offered(e, t))!, route = (await offered(e, south))!;
    assert.deepEqual([shown.promotionEndsAt, route.promotionEndsAt, parseWebsiteQuoteOffer(shown)!.promotionEndsAt], [end.toISOString(), end.toISOString(), end.toISOString()]);
    assert.deepEqual([shown.totalPence, shown.minutes], [plain.totalPence, plain.minutes], "the price and the customer's own time are the same");
    assert.equal(parseWebsiteQuoteOffer({ ...shown, promotionEndsAt: "soon" }), null);
    // Claimed in the last minutes: theirs for its own 24 hours, past the promotion's end, through to payment.
    const got = await claim(e, before, { email: mail(alex) });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const held = await getQuickQuote(e.TRACKING_STORE, idOf(got.body.offer.bookingUrl));
    assert.ok(Date.parse(held!.expiresAt!) > end.getTime() + 20 * 60 * MINUTE);
    clock.shift += end.getTime() - Date.now();
    for (const [journey, total] of [[t, shown.totalPence], [south, route.totalPence]] as const) {
      assert.equal(await offered(e, journey), undefined);
      const sent = emails.length, late = await save(e, journey, { email: mail(casey) }, { claimOffer: true, offerTotalPence: total });
      assert.deepEqual([late.status, late.body.code, late.body.error, emails.length], [409, "offer_unavailable", OFFER_ENDED_MESSAGE, sent]);
      const ordinary = await quote(e, journey);
      assert.equal(ordinary.status, 200, "the ordinary price is still given");
    }
    assert.equal(rows(e).length, 1);
    assert.equal((await pay(e, held!.id, before, person(alex))).status, 200, "the one claimed before the end is still theirs to pay with");
    assert.equal(Math.round(checkouts.at(-1)!.amount * 100), got.preview.totalPence);
    days = kept;
  });

  await check("the promotion's end is checked again as the offer is claimed: a slow request, an end saved meanwhile, and settings that can't be read give none", async () => {
    const kept = days; // dates used here are given back: later checks need theirs before the next Christmas
    const e = await offerEnv({}), db = e.DRIVER_DB, began = new Date();
    await saveBelfastDublinOfferSettings(e.TRACKING_STORE as never, { website: "on", whatsapp: "on", percent: 10 });
    const expiresAt = new Date(Date.now() + 24 * 60 * MINUTE).toISOString(), amounts = promotionalOfferAmounts(200, 191)!;
    const made = (id: string, source: "website" | "whatsapp" = "website") => ({ id, source, channel: "email" as const, journeyKey: id, placeKey: null, contactHash: `contact-${id}`, pickupDate: "2099-01-01", amounts, expiresAt });
    const end = new Date(Date.now() + 2 * MINUTE).toISOString();
    await savePromotionalOfferSettings(db, { ...ON, endsAt: end }, began);
    assert.equal(await claimPromotionalOffer(db, made("in-time", "whatsapp"), began), "claimed");
    const was = clock.shift;
    clock.shift += 3 * MINUTE;
    // Both began before the end, and carry that time with them.
    for (const source of ["website", "whatsapp"] as const) assert.equal(await claimPromotionalOffer(db, made(`late-${source}`, source), began), "promotion_ended");
    const next = { ...made("moved", "whatsapp"), contactHash: "contact-in-time" };
    assert.equal(await movePromotionalOffer(db, "in-time", next, began), false, "a new quotation doesn't take it over after the end");
    assert.equal(await holdPromotionalOffer(db, { id: "in-time", key: "page", now: new Date() }), true, "the one already given can still be paid for");
    clock.shift = was;
    await savePromotionalOfferSettings(db, { ...ON, endsAt: null }, new Date());
    assert.equal(await claimPromotionalOffer(db, made("no-end"), new Date()), "claimed");
    // The owner ends it between the check and the claim.
    await savePromotionalOfferSettings(db, { ...ON, endsAt: new Date(Date.now() - 1).toISOString() }, new Date());
    assert.equal(await claimPromotionalOffer(db, made("raced"), new Date()), "promotion_ended");
    // Damaged settings: nothing on any route, though Belfast and Dublin has its own switch on.
    e.sqlite.exec("UPDATE promotional_offer_settings SET json = '{\"website\":\"on\",'");
    assert.equal(await offered(e, trip()), undefined);
    assert.equal(await offered(e, trip({ from: robin.address })), undefined);
    assert.equal(await claimPromotionalOffer(db, made("damaged"), new Date()), "promotion_ended");
    // Proper JSON, wrong contents, written after the offer was allowed: the claim itself refuses. A record from before the end date is fine.
    const store = (json: string) => e.sqlite.prepare("UPDATE promotional_offer_settings SET json = ?").run(json);
    const { endsAt: _none, ...legacy } = ON;
    for (const [n, json] of [{ ...ON, endsAt: "soon" }, { ...ON, endsAt: "2099-01-06" }, { ...ON, endsAt: 4102444800000 }, { ...ON, endsAt: {} }, { website: "on" }, { ...ON, minutes: "1440" }, { ...ON, minutes: 1441 }, { ...ON, minutes: 4 }, { ...ON, minutes: 30.5 }, { ...ON, minimumVehicleFareGbp: -1 }, { ...ON, minimumVehicleFareGbp: 1001 }, { ...ON, website: true }, { ...ON, endsAt: "2099-19-39T29:59:59.000Z" }, { ...ON, endsAt: "2099-02-29T12:00:00.000Z" }, { ...ON, endsAt: "2099-02-28T24:00:00.000Z" }, { ...ON, endsAt: "2099-01-06T23:59:00Z" }, { endsAt: null }, [], null, "on"].entries()) {
      store(JSON.stringify(json));
      assert.equal(await claimPromotionalOffer(db, made(`wrong-${n}`), new Date()), "promotion_ended", JSON.stringify(json));
      assert.equal(promotionalOfferEnded(await readPromotionalOfferSettings(db), new Date()), true, JSON.stringify(json));
    }
    for (const [n, json] of [legacy, ON, { ...ON, endsAt: "2096-02-29T23:59:59.999Z" }, { ...ON, minutes: 5, minimumVehicleFareGbp: 1000 }, { ...ON, endsAt: new Date(Date.now() + MINUTE).toISOString() }].entries()) {
      store(JSON.stringify(json));
      assert.equal(await claimPromotionalOffer(db, made(`right-${n}`, "whatsapp"), new Date()), "claimed", JSON.stringify(json));
    }
    // Held up between the Worker and the database: the database's own clock decides.
    const queued = { prepare: (sql: string) => {
      const late = (statement: ReturnType<typeof db.prepare>): ReturnType<typeof db.prepare> => ({ ...statement, bind: (...v: unknown[]) => late(statement.bind(...v)), run: async () => { clock.shift += 2 * MINUTE; return statement.run(); } });
      return late(db.prepare(sql));
    } } as typeof db;
    assert.equal(await claimPromotionalOffer(queued, made("queued"), new Date()), "promotion_ended");
    clock.shift = was;
    assert.equal(await movePromotionalOffer(queued, "right-4", { ...made("queued-move", "whatsapp"), contactHash: "contact-right-4" }, new Date()), false);
    clock.shift = was;
    for (const damaged of ["{", '{"website":"on"}', JSON.stringify({ ...legacy, minutes: 1441 })]) {
      store(damaged);
      await savePromotionalOfferSettings(db, { ...legacy, endsAt: null }, new Date(), { keepEnd: true });
      assert.equal(promotionalOfferEnded(await readPromotionalOfferSettings(db), new Date()), true, damaged);
    }
    store(JSON.stringify(legacy));
    await savePromotionalOfferSettings(db, { ...legacy, endsAt: null }, new Date(), { keepEnd: true });
    assert.equal((await readPromotionalOfferSettings(db)).endsAt, null, "a good record from before the end date still has none");
    store("{");
    // An old dashboard page saving over them doesn't bring the offers back either; a current one, stating the end, does.
    const { endsAt: _unsaid, ...older } = ON;
    await savePromotionalOfferSettings(db, { ...older, endsAt: null }, new Date(), { keepEnd: true });
    assert.equal(promotionalOfferEnded(await readPromotionalOfferSettings(db), new Date()), true);
    await savePromotionalOfferSettings(db, ON, new Date());
    assert.ok(await offered(e, trip()));
    days = kept;
  });

  await check("the owner's settings: his key only, in range only, and says so when the database step is missing", async () => {
    const e = await offerEnv(null);
    assert.equal((await call(e, "GET", "/owner/saved-quote-offer")).status, 401);
    const read = await call(e, "GET", "/owner/saved-quote-offer", undefined, { "X-Owner-Key": OWNER_KEY });
    assert.deepEqual([read.body.settings.website, read.body.settings.minutes, read.body.settings.minimumVehicleFareGbp], ["off", 30, 0]);
    for (const settings of [{ ...ON, minutes: 1441 }, { ...ON, minutes: 4 }, { ...ON, minimumVehicleFareGbp: -1 }, { ...ON, endsAt: "2027-01-06" }, { ...ON, endsAt: 5 }, { website: "on" }, null]) {
      assert.equal((await call(e, "POST", "/owner/saved-quote-offer", { settings }, { "X-Owner-Key": OWNER_KEY })).status, 400);
    }
    const key = { "X-Owner-Key": OWNER_KEY }, endsAt = "2027-01-06T23:59:00.000Z";
    const saved = async (settings: unknown) => (await call(e, "POST", "/owner/saved-quote-offer", { settings }, key)).body.settings?.endsAt;
    assert.equal(await saved({ ...ON, endsAt }), endsAt);
    const { endsAt: _unsaid, ...older } = ON;
    assert.equal(await saved({ ...older, minutes: 60 }), endsAt, "a dashboard from before the end date never clears it");
    assert.equal((await readPromotionalOfferSettings(e.DRIVER_DB)).minutes, 60);
    assert.equal(await saved({ ...ON, endsAt: null }), null, "blank is no end");
    const missing = await call(await offerEnv(null, { migrated: false }), "GET", "/owner/saved-quote-offer", undefined, { "X-Owner-Key": OWNER_KEY });
    assert.equal(missing.status, 503);
    assert.match(missing.body.error, /isn't set up/);
  });

  await check("what they typed stays in the tab, for that quotation only, and goes when the offer ends or the booking is paid", () => {
    const kept = new Map<string, string>();
    const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); store[k] = v; }, removeItem: (k: string) => { kept.delete(k); delete store[k]; } } as Record<string, unknown>;
    for (const name of ["getItem", "setItem", "removeItem"]) Object.defineProperty(store, name, { enumerable: false });
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: store });
    try {
      const soon = new Date(Date.now() + 3600000).toISOString();
      const his = mail(alex);
      const typed = { name: alex.name, email: his, mobile: alex.mobile, marketingOptIn: true };
      rememberOfferContact("one", offerContactFrom(typed, { email: his.toUpperCase() }), soon);
      assert.equal(recallOfferContact("one").marketingOptIn, true);
      assert.deepEqual(recallOfferContact("two"), {}, "another quotation gets nothing");
      rememberOfferContact("three", offerContactFrom(typed, { email: mail(casey) }), soon);
      assert.equal(kept.size, 1, "only the newest quotation's");
      assert.deepEqual([recallOfferContact("three").marketingShown, recallOfferContact("three").marketingOptIn], [true, false], "consent never moves to another address");
      forgetAllOfferContacts();
      assert.equal(kept.size, 0);
      rememberOfferContact("four", typed, new Date(Date.now() - 1000).toISOString());
      assert.equal(recallOfferContact("four").name, undefined, "ended");
      assert.equal(kept.size, 0);
    } finally { delete (globalThis as Record<string, unknown>).sessionStorage; }
    assert.match(readFileSync("src/lib/finalize-paid-booking.ts", "utf8"), /markPaymentConfirmed\([^;]*;\s*forgetAllOfferContacts\(\);/);
  });

  await check("housekeeping keeps anything a payment could still need", async () => {
    const e = await offerEnv(), db = e.DRIVER_DB, amounts = promotionalOfferAmounts(200, 191)!;
    const old = new Date(Date.now() - 400 * 86_400_000);
    for (const [id, status] of [["a", "issued"], ["b", "checkout"], ["c", "redeemed"], ["d", "withdrawn"]] as const) {
      await claimPromotionalOffer(db, { id, source: "website", channel: "email", journeyKey: id, contactHash: `hash-${id}`, placeKey: null, pickupDate: old.toISOString().slice(0, 10), amounts, expiresAt: old.toISOString() }, old);
      e.sqlite.prepare("UPDATE promotional_offers SET status = ?, redeemed_at = ? WHERE id = ?").run(status, status === "redeemed" ? old.toISOString() : null, id);
    }
    // An unused offer for a day still to come is kept: waiting for it to be tidied away never earns a second one.
    await claimPromotionalOffer(db, { id: "e", source: "website", channel: "email", journeyKey: "e", contactHash: "hash-e", placeKey: null, pickupDate: "2099-01-01", amounts, expiresAt: old.toISOString() }, old);
    await runPromotionalOfferRetention(db, new Date());
    assert.deepEqual(rows(e).map((r) => [r.id, r.contact_hash]).sort(), [["b", "hash-b"], ["c", ""], ["e", "hash-e"]]);
  });

  await check("between two airports (#1438): whatever is shown can be claimed and paid at that exact price, however the airport is written", async () => {
    const label = (code: "BFS" | "BHD" | "DUB" | "LDY") => placeDisplayText(quickSelectToPlace(code));
    const airports = { BFS: label("BFS"), BHD: label("BHD"), DUB: label("DUB"), LDY: label("LDY"), "BFS by name": "Belfast International Airport", "BHD by name": "George Best Belfast City Airport" };
    type Name = keyof typeof airports;
    const runs: [Name, Name][] = [["DUB", "BFS by name"], ["DUB", "BFS"], ["BFS", "DUB"], ["BFS by name", "DUB"], ["DUB", "BHD"], ["DUB", "BHD by name"], ["BHD", "DUB"], ["LDY", "DUB"], ["DUB", "LDY"], ["BFS", "BHD"]];
    for (const alwaysIncluded of [false, true]) {
      const e = await offerEnv();
      await saveBelfastDublinOfferSettings(e.TRACKING_STORE, { website: "on", whatsapp: "off", percent: 10 }, new Date());
      const pricing = await getOwnerPricingSettings(e.TRACKING_STORE);
      await saveOwnerPricingSettings(e.TRACKING_STORE, { ...pricing, terminalAccess: { ...pricing.terminalAccess, bfsGbp: 5, bhdGbp: 4, alwaysIncluded } });
      clock.shift += 60_000; // past the Worker's short memory of the prices
      for (const [n, [from, to]] of runs.entries()) {
        const why = `${from} to ${to}, access ${alwaysIncluded ? "included" : "not included"}`;
        const code = from.slice(0, 3), t = trip({ from: airports[from], to: airports[to], airport: code, fromAirport: true });
        const who = { ...person(alex), email: `traveller${n}@example.com` };
        const shown = await quote(e, t);
        const o = shown.body.savedQuoteOffer as WebsiteQuoteOffer;
        assert.ok(o, why);
        const access = alwaysIncluded ? [from, to].reduce((sum, end) => sum + (end.startsWith("BFS") ? 5 : end.startsWith("BHD") ? 4 : 0), 0) : 0;
        assert.equal(o.originalPence, Math.round((shown.body.amount + access) * 100), `${why}: the price with the access charge at both ends`);
        assert.equal(o.savingPence, Math.floor(o.vehicleFarePence / 10));
        assert.equal(o.originalPence - o.vehicleFarePence, Math.round(((shown.body.airportFixedCostsGbp ?? 0) + access) * 100), `${why}: no charge is discounted`);
        const got = await save(e, t, { email: who.email }, { claimOffer: true, offerTotalPence: o.totalPence });
        assert.equal(got.status, 200, `${why}: ${JSON.stringify(got.body)}`);
        assert.deepEqual([got.body.offer.originalPence, got.body.offer.savingPence, got.body.offer.totalPence], [o.originalPence, o.savingPence, o.totalPence], why);
        assert.equal(Math.round(got.body.heldPrice.amount * 100), o.originalPence, `${why}: the full price beside it`);
        const trueEnd = Date.parse(got.body.offer.expiresAt) - Date.now();
        assert.ok(trueEnd > 1439 * MINUTE && trueEnd <= 1440 * MINUTE, why);
        const at = { airportCode: code, isFromAirport: true, flightNumber: "EI123" };
        for (const [url, pence] of [[got.body.offer.bookingUrl, o.totalPence], [got.body.heldPrice.bookingUrl, o.originalPence]] as const) {
          checkouts.length = 0;
          const paid = await pay(e, idOf(url), t, who, {}, at);
          assert.equal(paid.status, 200, `${why}: ${JSON.stringify(paid.body)}`);
          assert.equal(Math.round(checkouts[0]!.amount * 100), pence, `${why}: charged exactly what was shown`);
        }
        // The ordinary saved quote for the same journey, opened again from its own link.
        const again = await call(e, "POST", "/saved-quotes/requote", { token: got.body.token });
        assert.equal(again.status, 200, why);
        assert.equal(Math.round(again.body.amount * 100), o.originalPence, why);
        clock.shift += 3_600_000;
      }
    }
  });

  await check("between two airports, the other rules still hold: its own switch, minimum fares, returns, and a stale price", async () => {
    const dub = placeDisplayText(quickSelectToPlace("DUB")), bfs = placeDisplayText(quickSelectToPlace("BFS")), bhd = placeDisplayText(quickSelectToPlace("BHD"));
    const e = await offerEnv(), t = trip({ from: dub, to: bfs, airport: "DUB", fromAirport: true });
    assert.equal(await offered(e, t), undefined, "Belfast and Dublin switch off");
    assert.equal((await save(e, t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 1 })).body.code, "offer_unavailable");
    await saveBelfastDublinOfferSettings(e.TRACKING_STORE, { website: "on", whatsapp: "off", percent: 5 }, new Date());
    const five = (await offered(e, t))!;
    assert.equal(five.savingPence, Math.floor(five.vehicleFarePence / 20), "the route's own percentage");
    assert.equal((await save(e, t, { email: mail(alex) }, { claimOffer: true, offerTotalPence: five.totalPence - 1 })).body.code, "offer_price_changed");
    const back = { ...t, returnDate: standardFareTestDate(230, "12:00") };
    assert.equal(await offered(e, back), undefined, "a return");
    assert.equal((await save(e, back, { email: mail(alex) }, { claimOffer: true, offerTotalPence: five.totalPence })).status, 409);
    const floor = await offerEnv({ minimumVehicleFareGbp: 500 }), short = trip({ from: bfs, to: bhd, airport: "BFS", fromAirport: true });
    assert.equal(await offered(floor, short), undefined, "the owner's floor");
    assert.equal((await save(floor, short, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 1 })).body.code, "offer_unavailable");
    assert.equal(rows(e).length + rows(floor).length, 0, "nothing was claimed");
  });

  await check("ordinary saved quotes between two airports: a return matches the quote page, and a price still held is never changed", async () => {
    const dub = placeDisplayText(quickSelectToPlace("DUB")), bfs = placeDisplayText(quickSelectToPlace("BFS")), bhd = placeDisplayText(quickSelectToPlace("BHD"));
    for (const alwaysIncluded of [false, true]) {
      const e = await offerEnv(), pricing = await getOwnerPricingSettings(e.TRACKING_STORE);
      const fees = (bfsGbp: number) => saveOwnerPricingSettings(e.TRACKING_STORE, { ...pricing, terminalAccess: { ...pricing.terminalAccess, bfsGbp, bhdGbp: 4, alwaysIncluded } });
      await fees(5);
      clock.shift += 60_000;
      for (const [from, to, airport] of [[dub, bfs, "DUB"], [bfs, dub, "BFS"], [bfs, bhd, "BFS"]] as const) {
        const why = `${airport} pickup, return, access ${alwaysIncluded ? "included" : "not included"}`;
        const t = trip({ from, to, airport, fromAirport: true, returnDate: standardFareTestDate(240, "12:00") });
        const shown = (await quote(e, t)).body;
        assert.equal("savedQuoteOffer" in shown, false, `${why}: never the 10% offer`);
        // What the quote page adds up: both journeys, less his return discount, with the charge at every Belfast visit.
        const { breakdown } = standardWebsitePayable({
          pricing: await getOwnerPricingSettings(e.TRACKING_STORE), quote: shown as never,
          journey: { pickupAddress: from, dropoffAddress: to, outboundDate: t.date, outboundTime: "12:00", returnJourney: true, returnDate: t.returnDate, returnTime: "12:00", passengers: 2, suitcases: 2 },
          airports: { airportCode: null, fromAirport: true, isAirportToAirport: true, pickupAirportCode: airport, dropoffAirportCode: to === bfs ? "BFS" : to === bhd ? "BHD" : "DUB" },
        });
        const total = Math.round(breakdown.finalAmountPayableGbp * 100);
        const got = await save(e, t, { email: `return${airport}${to === bhd ? "city" : ""}@example.com` });
        assert.equal(got.status, 200, `${why}: ${JSON.stringify(got.body)}`);
        assert.equal(Math.round(got.body.amount * 100), total, `${why}: the saved price`);
        assert.ok(got.body.heldPrice, `${why}: a fixed price`);
        assert.equal(Math.round(got.body.heldPrice.amount * 100), total, `${why}: the held price`);

        // His charge goes up afterwards. The held link keeps the price it was given, to the penny, until it ends.
        await fees(25);
        clock.shift += 120_000;
        const id = idOf(got.body.heldPrice.bookingUrl), returning = { airportCode: airport, isFromAirport: true, returnJourney: true, returnDate: t.returnDate, returnTime: "12:00", flightNumber: "EI123", returnFlightNumber: "EI124" };
        for (let visit = 1; visit <= 2; visit += 1) {
          const opened = await call(e, "GET", `/saved-quotes/by-token?t=${got.body.token}`);
          assert.equal(Math.round(opened.body.quote.heldPrice.amount * 100), total, `${why}: reopened, visit ${visit}`);
        }
        const page = await call(e, "GET", `/quick-quotes/by-id?id=${id}`);
        assert.equal(page.status, 200, why);
        const ends = (await getQuickQuote(e.TRACKING_STORE, id))!.expiresAt;
        assert.equal(ends, got.body.heldPrice.heldUntil, `${why}: opening it never moves the end`);
        checkouts.length = 0;
        const paid = await pay(e, id, t, person(alex), {}, returning);
        assert.equal(paid.status, 200, `${why}: ${JSON.stringify(paid.body)}`);
        assert.equal(Math.round(checkouts[0]!.amount * 100), total, `${why}: charged the held price`);
        const was = clock.shift;
        clock.shift += Date.parse(ends!) - Date.now() + 1000;
        assert.equal((await pay(e, id, t, person(alex), {}, returning)).status, 410, `${why}: over is over`);
        clock.shift = was;
        await fees(5);
        clock.shift += 3_600_000;
      }
    }
  });

  await check("an airport pickup outside the area is still refused, and is never offered what a claim would refuse", async () => {
    const e = await offerEnv();
    await saveBelfastDublinOfferSettings(e.TRACKING_STORE, { website: "on", whatsapp: "off", percent: 10 }, new Date());
    const outside = trip({ from: DUB, to: DUBLIN_CITY, fromAirport: true });
    const reply = await quote(e, outside);
    assert.equal(reply.body.ok, false);
    assert.equal("savedQuoteOffer" in reply.body, false);
    const refused = await save(e, outside, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 1 });
    assert.equal(refused.status, 422);
    assert.equal(refused.body.reason, "unsupported");
    // The browser's position alone puts this one in the area: it keeps its price, with no offer that couldn't be claimed.
    const vague = trip({ from: DUB, to: "Example Lodge Hotel, 5 Example Road", fromAirport: true });
    const priced = await quote(e, vague, { dropoffLat: 54.1751, dropoffLng: -6.3402 });
    assert.equal(priced.body.ok, true, JSON.stringify(priced.body));
    assert.equal("savedQuoteOffer" in priced.body, false);
    assert.notEqual((await save(e, vague, { email: mail(alex) }, { claimOffer: true, offerTotalPence: 1 })).status, 200);
    assert.equal(rows(e).length, 0);
  });

  await check("24 hours, unless the pickup is less than 24 hours away: then 30 minutes, on the quote screen, in the claim and on the link", async () => {
    // As on the live site: he takes online bookings up to 2 hours before pickup.
    const e = await offerEnv();
    await saveBookingSettings(e.TRACKING_STORE, { minimumBookingNoticeHours: 2 });
    const far = trip(), near = trip();
    const pickup = (t: Trip) => parseLondonLocalDateTime(t.date, "12:00")!.getTime();
    const later = await claim(e, far, { email: mail(alex) });
    assert.equal(later.preview.minutes, 1440);
    assert.ok(Date.parse(later.body.offer.expiresAt) - Date.now() > 1439 * MINUTE);
    assert.ok(pickup(near) - 20 * 60 * MINUTE > Date.now(), "the test's clock only goes forward");
    clock.shift += pickup(near) - 20 * 60 * MINUTE - Date.now();
    const soonEnv = await offerEnv();
    await saveBookingSettings(soonEnv.TRACKING_STORE, { minimumBookingNoticeHours: 2 });
    const soon = await claim(soonEnv, near, { email: mail(casey) });
    assert.equal(soon.status, 200, JSON.stringify(soon.body));
    assert.equal(soon.preview.minutes, 30, "the quote screen says 30 minutes");
    const left = Date.parse(soon.body.offer.expiresAt) - Date.now();
    assert.ok(left > 29 * MINUTE && left <= 30 * MINUTE, String(left / MINUTE));
    assert.equal((await getQuickQuote(soonEnv.TRACKING_STORE, idOf(soon.body.offer.bookingUrl)))!.expiresAt, soon.body.offer.expiresAt);
  });

  realLog(`\nWebsite saved-quote offer: all ${groups} groups passed.`);
}
main().catch((error) => { realError(error); process.exit(1); });
