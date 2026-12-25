/**
 * Where a Belfast airport pickup booked with the free option is collected, and what its customer and
 * its driver are told.
 *
 * Colin, 25 Dec 2026: "All collections now are from the paid locations not long stay". Later the same
 * day: "everyone now gets pickup and dropped off at the express lanes closest to the airports" and
 * "I no longer give the option to remove the pickup or drop off charge".
 *
 * Since 19 Dec the owner's switch "Always include Belfast airport access charges" has been on, so no
 * new booking can choose the free Long Stay pickup. A booking made before that with the free option
 * was still being sent to "the Long Stay Car Park Free Pick-Up Location" by its collection email, its
 * "driver has arrived" message and the WhatsApp assistant, and its driver's notes said the same,
 * while the driver now collects from the paid pickup area.
 *
 * The rule (shared/terminal-access-config.ts, belfastCollectionOption): while the switch is on, a
 * Belfast pickup stored with the free option is told exactly what a Terminal Access pickup is told.
 * The switch is read when the message is built. Switch off, or not known: nothing changes. What the
 * booking stores and what the customer paid never change.
 *
 *  A  the rule itself
 *  B  "driver has arrived": email, the owner's WhatsApp text and a driver's own words
 *  C  the collection email: directions, option line, "when you are ready", map and its caption
 *  D  the WhatsApp assistant's answer to "where do I get picked up?"
 *  E  the driver's job notes, for a collection and for a drop-off
 *  F  the real handlers with an in-memory store and intercepted email: nothing leaves this check
 *  G  the automatic WhatsApp for these bookings stays on hold (owner, Oct 2026); wiring
 *
 * Every person, address and reference here is made up (scripts/fixtures/fictional-customers.ts).
 *
 * Run: npm run test:safe -- scripts/check-belfast-free-pickup-collection.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { buildAirportCollectionBrandedEmail } from "../shared/airport-collection-branded";
import {
  buildAirportPickupReminderDirections,
  evaluateAirportPickupReminder,
  resolveReminderAirportAccess,
  resolveReminderCollectionAccess,
  type AirportPickupReminderInput,
} from "../shared/airport-pickup-reminder";
import { buildArrivedPickupWhatsAppMessage } from "../shared/arrival-whatsapp";
import { BELFAST_CITY_MAP_IMAGE_URL } from "../shared/belfast-city-airport-map";
import { BELFAST_INTERNATIONAL_MAP_IMAGE_URL } from "../shared/belfast-international-airport-map";
import { buildDriverArrivedPickupEmail } from "../shared/booking-notifications";
import {
  AIRPORT_PICKUP_COPY,
  buildAirportPickupInstruction,
  companyVoiceCollectionAccessOption,
  type CompanyVoiceJourneyBooking,
} from "../shared/company-voice-journey";
import { paidBookingRefKey } from "../shared/paid-booking-record";
import { belfastCollectionOption, driverTerminalAccessVisitNote } from "../shared/terminal-access-config";
import type { TrackingJobRecord } from "../shared/tracking";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { buildWhatsAppPickupInfo } from "../shared/whatsapp-pickup-info";
import {
  airportCollectionStillCurrent,
  airportPickupContext,
  airportPickupReminderInput,
  processDueAirportPickupReminders,
} from "../workers/addresses/src/airport-pickup-reminder-handlers";
import { belfastTerminalAccessAlwaysIncluded } from "../workers/addresses/src/belfast-collection";
import { enrichDriverJob } from "../workers/addresses/src/driver-booking-handlers";
import { sendArrivalNotificationIfNeeded } from "../workers/addresses/src/journey-handlers";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { reindexTrackingJobDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";

let checks = 0;
const ok = (label: string) => { checks++; console.log(`OK  ${label}`); };
const read = (path: string) => readFileSync(path, "utf8");
const LONG_STAY = /Long Stay|Free Pick-?Up|free pick-?up/i;

const AIRPORTS = [
  { code: "BFS", label: "Belfast International Airport", zone: "Drop-Off Zone", map: BELFAST_INTERNATIONAL_MAP_IMAGE_URL },
  { code: "BHD", label: "George Best Belfast City Airport", zone: "Express Pick-Up & Drop-Off area", map: BELFAST_CITY_MAP_IMAGE_URL },
] as const;

// ---------------------------------------------------------------------------------------------
// A. The rule
// ---------------------------------------------------------------------------------------------
{
  assert.equal(belfastCollectionOption("free", true), "express", "switch on: a free pickup is collected like Terminal Access");
  for (const off of [false, null, undefined]) assert.equal(belfastCollectionOption("free", off), "free", `switch ${off}: the stored option stands`);
  for (const option of ["express", "meet-greet", null, undefined] as const) {
    for (const flag of [true, false, null, undefined]) assert.equal(belfastCollectionOption(option, flag), option, `${option}: never changed`);
  }
  ok("Rule: only a free option changes, and only while the switch is on");
}

// ---------------------------------------------------------------------------------------------
// B. "Driver has arrived"
// ---------------------------------------------------------------------------------------------
/**
 * The arrived email as the Worker builds it. The email template (shared/booking-notifications.ts) is
 * frozen by check-email-foundations and takes the pickup option, not the owner's switch, so the Worker
 * hands it the option to go by (companyVoiceCollectionAccessOption).
 */
function arrivedEmail(booking: CompanyVoiceJourneyBooking & { customerName: string }) {
  return buildDriverArrivedPickupEmail({ ...booking, airportAccessOption: companyVoiceCollectionAccessOption(booking) });
}
{
  const customer = fictionalCustomer(0);
  for (const airport of AIRPORTS) {
    // The free option reaches these builders two ways: named outright, or as "Express not selected" on an older record.
    const storedShapes = [
      { airportAccessOption: "free" as const },
      { airportAccessOption: null, expressDropOffSelected: false, expressDropOffAirport: airport.code, expressDropOffFee: 0 },
    ];
    for (const stored of storedShapes) {
      const booking = { customerName: customer.name, bookedPickupTime: "14:00", pickupLabel: airport.label, isAirportPickup: true, airportCode: airport.code, ...stored };
      const express = { ...booking, airportAccessOption: "express" as const, expressDropOffSelected: true };

      // Switch off or not known: Long Stay, exactly as before, and the option is handed over untouched.
      for (const flag of [undefined, false, null]) {
        assert.equal(buildAirportPickupInstruction({ ...booking, terminalAccessAlwaysIncluded: flag }), AIRPORT_PICKUP_COPY.bfsBhdFree);
        assert.equal(companyVoiceCollectionAccessOption({ ...booking, terminalAccessAlwaysIncluded: flag }), booking.airportAccessOption);
        assert.deepEqual(arrivedEmail({ ...booking, terminalAccessAlwaysIncluded: flag }), buildDriverArrivedPickupEmail(booking));
      }
      assert.match(arrivedEmail(booking).text, /Long Stay Car Park Free Pick-Up Location/);

      // Switch on: what a Terminal Access pickup is told, in every voice.
      const on = { ...booking, terminalAccessAlwaysIncluded: true };
      assert.equal(buildAirportPickupInstruction(on), AIRPORT_PICKUP_COPY.express);
      assert.equal(buildAirportPickupInstruction(on), "Please make your way to Express Pick-Up.");
      assert.equal(companyVoiceCollectionAccessOption(on), "express");
      const email = arrivedEmail(on);
      assert.deepEqual(email, buildDriverArrivedPickupEmail(express), `${airport.code}: the same email as a Terminal Access pickup`);
      assert.match(email.text, new RegExp(`^Hi ${customer.firstName}, please make your way to Express Pick-Up\\.`));
      assert.doesNotMatch(`${email.subject}\n${email.text}\n${email.html}`, LONG_STAY);
      for (const authenticatedRole of ["owner", "driver"] as const) {
        const text = buildArrivedPickupWhatsAppMessage({ ...on, authenticatedRole });
        assert.equal(text, buildArrivedPickupWhatsAppMessage({ ...express, authenticatedRole }));
        assert.match(text, /Express Pick-Up/);
        assert.doesNotMatch(text, LONG_STAY);
      }
    }
  }
  // Any other option is handed to the email template exactly as given, whatever the switch says.
  for (const option of ["express", "meet-greet", null, undefined] as const) {
    for (const flag of [true, false, undefined]) {
      assert.equal(companyVoiceCollectionAccessOption({ isAirportPickup: true, airportCode: "BFS", pickupLabel: "Belfast International Airport", airportAccessOption: option, terminalAccessAlwaysIncluded: flag }), option);
    }
  }
  // Meet & Greet and Dublin are met in Arrivals whatever the Belfast switch says.
  for (const flag of [true, false, undefined]) {
    assert.equal(buildAirportPickupInstruction({ isAirportPickup: true, airportCode: "BFS", pickupLabel: "Belfast International Airport", airportAccessOption: "meet-greet", terminalAccessAlwaysIncluded: flag }), AIRPORT_PICKUP_COPY.meetGreet);
    assert.equal(buildAirportPickupInstruction({ isAirportPickup: true, airportCode: "DUB", pickupLabel: "Dublin Airport", airportAccessOption: "free", terminalAccessAlwaysIncluded: flag }), AIRPORT_PICKUP_COPY.dubArrivals);
  }
  ok("Driver has arrived: switch on sends a free Belfast pickup to Express Pick-Up (email, owner's WhatsApp, driver's own words); switch off unchanged; Meet & Greet and Dublin unchanged");
}

// ---------------------------------------------------------------------------------------------
// C. The collection email
// ---------------------------------------------------------------------------------------------
const collectionDay = "2027-01-12";
const collectionNow = parseLondonLocalDateTime(collectionDay, "11:30")!;
function collection(airport: (typeof AIRPORTS)[number], option: "express" | "free", patch: Partial<AirportPickupReminderInput> = {}): AirportPickupReminderInput {
  const customer = fictionalCustomer(1);
  return {
    customerName: customer.name,
    customerEmail: customer.email,
    pickupLabel: airport.label,
    dropoffLabel: customer.address,
    tripDate: collectionDay,
    tripTime: "14:00",
    journeyLeg: "outbound",
    isFromAirport: true,
    airportCode: airport.code,
    customerReference: customer.bookingReference,
    terminalAccessVisits: [{ leg: "outbound", service: "pick-up", airportCode: airport.code, option, expressFeeGbp: option === "express" ? 5 : 0, meetGreetFeeGbp: 0, chargeGbp: option === "express" ? 5 : 0 }],
    ...patch,
  };
}
{
  for (const airport of AIRPORTS) {
    const free = collection(airport, "free");
    const express = collection(airport, "express");

    // Switch off: Long Stay directions, "Free Pickup", written directions only (no map of the paid area).
    for (const flag of [undefined, false]) {
      const off = evaluateAirportPickupReminder({ ...free, terminalAccessAlwaysIncluded: flag }, collectionNow);
      assert.ok(off.eligible);
      assert.match(off.text, /Please follow the airport signs to the Long Stay Car Park Free Pick-Up Location\./);
      assert.match(off.text, /Collection option: Free Pickup/);
      assert.ok(!off.html.includes(airport.map), `${airport.code}: no map of the paid area for a Long Stay pickup`);
    }

    // Switch on: the email a Terminal Access pickup gets, byte for byte.
    const on = evaluateAirportPickupReminder({ ...free, terminalAccessAlwaysIncluded: true }, collectionNow);
    const twin = evaluateAirportPickupReminder({ ...express, terminalAccessAlwaysIncluded: true }, collectionNow);
    assert.ok(on.eligible && twin.eligible);
    assert.deepEqual(on, twin, `${airport.code}: the same collection email as a Terminal Access pickup`);
    assert.match(on.text, /Collection option: Express Pickup Included/);
    assert.ok(on.text.includes(`please make your way to the ${airport.code === "BFS" ? "airport's Drop-Off Zone" : "Express Pick-Up & Drop-Off area"}`), `${airport.code}: directions to the paid area`);
    assert.ok(on.text.includes(`Please contact your driver once you are at the ${airport.zone} and ready to be collected`), `${airport.code}: "when you are ready" names the paid area`);
    assert.ok(on.html.includes(airport.map), `${airport.code}: the map of the paid area is included`);
    assert.doesNotMatch(`${on.subject}\n${on.text}\n${on.html}`, LONG_STAY, `${airport.code}: no Long Stay anywhere in the email`);

    // The branded copy the Email Centre sends is built from that email, so it says the same.
    const branded = buildAirportCollectionBrandedEmail(on, free.customerReference);
    assert.doesNotMatch(`${branded.subject}\n${branded.text}\n${branded.html}`, LONG_STAY, `${airport.code}: branded email`);
    assert.ok(branded.html.includes(airport.map), `${airport.code}: branded email keeps the map`);

    // What was booked is still the stored fact; only where it is collected differs.
    assert.equal(resolveReminderAirportAccess({ ...free, terminalAccessAlwaysIncluded: true }, airport.code), "free");
    assert.equal(resolveReminderCollectionAccess({ ...free, terminalAccessAlwaysIncluded: true }, airport.code), "express");
    assert.equal(resolveReminderCollectionAccess(free, airport.code), "free");
  }

  // A return whose collection was booked free, with a paid outbound drop-off: only the collection leg is read.
  const bfs = AIRPORTS[0];
  const returnLeg = collection(bfs, "free", {
    journeyLeg: "return",
    terminalAccessVisits: [
      { leg: "outbound", service: "drop-off", airportCode: "BFS", option: "express", expressFeeGbp: 5, meetGreetFeeGbp: 0, chargeGbp: 5 },
      { leg: "return", service: "pick-up", airportCode: "BFS", option: "free", expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 },
    ],
  });
  assert.match(buildAirportPickupReminderDirections(returnLeg) ?? "", /Long Stay Car Park Free Pick-Up Location/);
  assert.match(buildAirportPickupReminderDirections({ ...returnLeg, terminalAccessAlwaysIncluded: true }) ?? "", /airport's Drop-Off Zone/);

  // The Belfast International map caption no longer mentions a Free Long Stay meeting point while the switch is on.
  const caption = "The map shows the Express Pick-Up & Drop-Off Zone opposite the terminal.";
  const otherOptions = "Follow the instructions for your booked collection option; Free Long Stay and Meet & Greet use different meeting points.";
  const expressOff = evaluateAirportPickupReminder(collection(bfs, "express"), collectionNow);
  const expressOn = evaluateAirportPickupReminder(collection(bfs, "express", { terminalAccessAlwaysIncluded: true }), collectionNow);
  assert.ok(expressOff.eligible && expressOn.eligible);
  assert.ok(expressOff.text.includes(`${caption} ${otherOptions} The map is included`), "switch off: caption unchanged");
  assert.ok(expressOn.text.includes(`${caption} The map is included`), "switch on: caption is the first sentence only");
  assert.ok(!expressOn.text.includes("Free Long Stay") && !expressOn.html.includes("Free Long Stay"));
  assert.equal(expressOn.text.replace(`${caption} The map`, `${caption} ${otherOptions} The map`), expressOff.text, "nothing else in a Terminal Access email changes");
  // Belfast City's caption never mentioned Long Stay: a Terminal Access email there is identical either way.
  assert.deepEqual(
    evaluateAirportPickupReminder(collection(AIRPORTS[1], "express", { terminalAccessAlwaysIncluded: true }), collectionNow),
    evaluateAirportPickupReminder(collection(AIRPORTS[1], "express"), collectionNow),
  );
  ok("Collection email: switch on gives a free Belfast pickup the Terminal Access email (directions, option line, when-you-are-ready, map); switch off unchanged; map caption drops Free Long Stay");
}

// ---------------------------------------------------------------------------------------------
// D. The WhatsApp assistant
// ---------------------------------------------------------------------------------------------
{
  for (const airport of AIRPORTS) {
    const free = collection(airport, "free");
    const off = buildWhatsAppPickupInfo(free);
    assert.match(off?.text ?? "", /Long Stay Car Park Free Pick-Up Location/);
    assert.equal(off?.mapImageUrl, null);
    const on = buildWhatsAppPickupInfo({ ...free, terminalAccessAlwaysIncluded: true });
    assert.deepEqual(on, buildWhatsAppPickupInfo({ ...collection(airport, "express"), terminalAccessAlwaysIncluded: true }));
    assert.equal(on?.mapImageUrl, airport.map);
    assert.doesNotMatch(on?.text ?? "", LONG_STAY);
    assert.match(on?.text ?? "", /I've sent the map below\./);
  }
  ok("WhatsApp assistant: switch on answers a free Belfast pickup with the paid area and its map; switch off unchanged");
}

// ---------------------------------------------------------------------------------------------
// E. The driver's job notes
// ---------------------------------------------------------------------------------------------
{
  const pickup = { airportCode: "BFS", service: "pick-up", option: "free", chargeGbp: 0 };
  assert.equal(driverTerminalAccessVisitNote(pickup), "BFS pick-up: Free Airport Access — Long Stay car park (£0.00)");
  assert.equal(driverTerminalAccessVisitNote(pickup, false), "BFS pick-up: Free Airport Access — Long Stay car park (£0.00)");
  assert.equal(driverTerminalAccessVisitNote(pickup, true), "BFS pick-up: Free Airport Access booked — collect at Express Pick-Up, not Long Stay (£0.00)");
  assert.equal(driverTerminalAccessVisitNote({ ...pickup, airportCode: "BHD" }, true), "BHD pick-up: Free Airport Access booked — collect at Express Pick-Up, not Long Stay (£0.00)");
  // Colin: "everyone now gets pickup and dropped off at the express lanes closest to the airports".
  const dropOff = { ...pickup, service: "drop-off" };
  assert.equal(driverTerminalAccessVisitNote(dropOff, true), "BFS drop-off: Free Airport Access booked — drop off at Express Drop-Off, not Long Stay (£0.00)");
  assert.equal(driverTerminalAccessVisitNote({ ...dropOff, airportCode: "BHD" }, true), "BHD drop-off: Free Airport Access booked — drop off at Express Drop-Off, not Long Stay (£0.00)");
  for (const off of [undefined, false, null]) assert.equal(driverTerminalAccessVisitNote(dropOff, off), "BFS drop-off: Free Airport Access — Long Stay car park (£0.00)");
  for (const flag of [true, false, undefined]) {
    assert.equal(driverTerminalAccessVisitNote({ airportCode: "BFS", service: "pick-up", option: "express", chargeGbp: 5 }, flag), "BFS pick-up: Terminal Access (£5.00)");
    assert.equal(driverTerminalAccessVisitNote({ airportCode: "BFS", service: "drop-off", option: "express", chargeGbp: 5 }, flag), "BFS drop-off: Terminal Access (£5.00)");
    assert.equal(driverTerminalAccessVisitNote({ airportCode: "BHD", service: "pick-up", option: "meet-greet", chargeGbp: 19 }, flag), "BHD pick-up: Meet & Greet (£19.00)");
  }
  ok("Driver's notes: switch on names Express Pick-Up for a free collection and Express Drop-Off for a free drop-off; switch off, Terminal Access and Meet & Greet lines unchanged");
}

// ---------------------------------------------------------------------------------------------
// F. The real handlers: in-memory store, intercepted email. No message or request leaves this check.
// ---------------------------------------------------------------------------------------------
function memoryStore() {
  const items = new Map<string, string>();
  const store = {
    async get(key: string, type?: string) { const value = items.get(key); return value == null ? null : type === "json" ? JSON.parse(value) : value; },
    async put(key: string, value: string) { items.set(key, value); },
    async delete(key: string) { items.delete(key); },
    async list(options: { prefix?: string } = {}) { return { keys: [...items.keys()].filter(key => key.startsWith(options.prefix ?? "")).map(name => ({ name })), list_complete: true, cursor: "" }; },
  } as unknown as KVNamespace;
  return { items, store };
}
async function setSwitch(store: KVNamespace, on: boolean) {
  const current = await getOwnerPricingSettings(store);
  const { alwaysIncluded: _previous, ...fees } = current.terminalAccess;
  await saveOwnerPricingSettings(store, { ...current, terminalAccess: on ? { ...fees, alwaysIncluded: true } : fees }, { actor: "check" });
  assert.equal(await belfastTerminalAccessAlwaysIncluded(store), on, `switch saved ${on ? "on" : "off"}`);
}
/** Tomorrow in London, so the day index the handler reads is right even if this runs across midnight. */
function londonTomorrow(): string {
  const at = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

async function handlerChecks() {
  const day = londonTomorrow();
  const now = parseLondonLocalDateTime(day, "11:30")!;
  const sent: Array<{ to: unknown; subject: string; text: string; html: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, options: { body: string }) => {
    // Only the email provider may be called, and it is this stand-in. Anything else (WhatsApp included) fails the check.
    assert.equal(String(url), "https://api.resend.com/emails", `unexpected request to ${String(url)}`);
    sent.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: `test-email-${sent.length}` }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  async function addBooking(store: KVNamespace, token: string, index: number, airport: (typeof AIRPORTS)[number], patch: Record<string, unknown> = {}) {
    const customer = fictionalCustomer(index);
    const paymentReference = `${customer.paymentReference}-${token}`;
    const job = {
      token,
      createdAt: new Date().toISOString(),
      customerName: customer.name,
      customerEmail: customer.email,
      customerMobile: "",
      pickupLabel: airport.label,
      dropoffLabel: customer.address,
      tripDate: day,
      tripTime: "14:00",
      pickupAt: `${day}T14:00`,
      paymentReference,
      sharingActive: false,
      isAirportTrip: true,
      isFromAirport: true,
      airportCode: airport.code,
    } as unknown as TrackingJobRecord;
    await saveTrackingJob(store, job);
    await reindexTrackingJobDate(store, token, "1970-01-01", day);
    await store.put(paidBookingRefKey(paymentReference), JSON.stringify({
      paymentReference,
      customerReference: customer.bookingReference,
      customerName: customer.name,
      customerEmail: customer.email,
      pickupLabel: airport.label,
      dropoffLabel: customer.address,
      tripDate: day,
      tripTime: "14:00",
      isFromAirport: true,
      airportCode: airport.code,
      status: "confirmed",
      airportAccessOption: "free",
      outboundAirportAccessOption: "free",
      expressDropOffSelected: false,
      expressDropOffAirport: airport.code,
      expressDropOffFee: 0,
      terminalAccessVisits: [{ leg: "outbound", service: "pick-up", airportCode: airport.code, option: "free", expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 }],
      ...patch,
    }));
    return { job, paymentReference, customer };
  }

  try {
    // ---- F1. The collection email cron
    for (const airport of AIRPORTS) {
      const { store } = memoryStore();
      const env = { TRACKING_STORE: store, RESEND_API_KEY: "test-only", BOOKING_FROM_EMAIL: "bookings@example.com" };
      assert.equal(await belfastTerminalAccessAlwaysIncluded(store), false, "nothing saved: off");

      // Switch on: the booking made earlier with the free option is sent to the paid area.
      await setSwitch(store, true);
      const first = await addBooking(store, `free-on-${airport.code.toLowerCase()}`, 0, airport);
      let before = sent.length;
      let result = await processDueAirportPickupReminders(env, now);
      assert.equal(result.sent, 1, `${airport.code} switch on: one email`);
      assert.equal(sent.length, before + 1);
      let email = sent.at(-1)!;
      assert.ok(JSON.stringify(email.to).includes(first.customer.email));
      assert.ok(email.text.includes(`Please contact your driver once you are at the ${airport.zone}`), `${airport.code} switch on: paid area`);
      assert.match(email.text, /Collection option: Express Pickup Included/);
      assert.ok(email.html.includes(airport.map), `${airport.code} switch on: map of the paid area`);
      assert.doesNotMatch(`${email.subject}\n${email.text}\n${email.html}`, LONG_STAY, `${airport.code} switch on: no Long Stay`);
      // Sent once: a second run sends nothing more.
      result = await processDueAirportPickupReminders(env, now);
      assert.equal(result.sent, 0);
      assert.equal(sent.length, before + 1);

      // Switch off: the same kind of booking is sent to Long Stay, as before this rule.
      await setSwitch(store, false);
      await addBooking(store, `free-off-${airport.code.toLowerCase()}`, 2, airport);
      before = sent.length;
      result = await processDueAirportPickupReminders(env, now);
      assert.equal(result.sent, 1, `${airport.code} switch off: one email`);
      email = sent.at(-1)!;
      assert.match(email.text, /Long Stay Car Park Free Pick-Up Location/);
      assert.match(email.text, /Collection option: Free Pickup/);
      assert.ok(!email.html.includes(airport.map));
    }
    ok("Handler, collection email: with the switch on in the store a free Belfast pickup is emailed the paid area and its map, once; with it off, Long Stay as before; nothing but the email stand-in is called");

    // ---- F2. A held copy is compared like for like, so one prepared under one rule is never sent under the other
    {
      const { store } = memoryStore();
      await setSwitch(store, true);
      const { job, paymentReference } = await addBooking(store, "held-bfs", 3, AIRPORTS[0]);
      const paid = JSON.parse((await store.get(paidBookingRefKey(paymentReference)))!);
      const prepared = evaluateAirportPickupReminder({ ...airportPickupReminderInput(job, paid, true), reminderSentAt: undefined }, now);
      assert.ok(prepared.eligible);
      const fingerprint = createHash("sha256").update(`${prepared.subject}\n${prepared.text}\n${prepared.html}`).digest("hex");
      assert.deepEqual(await airportCollectionStillCurrent(store, `${job.token}|${fingerprint}`, now), { ok: true });
      await setSwitch(store, false);
      const stale = await airportCollectionStillCurrent(store, `${job.token}|${fingerprint}`, now);
      assert.equal(stale.ok, false);
      assert.match(stale.reason ?? "", /collection details changed/);
      ok("Handler, held collection email: still current while the switch is unchanged; not sent if the switch changed after it was prepared");
    }

    // ---- F3. "Driver has arrived" email
    {
      const { store } = memoryStore();
      const env = { TRACKING_STORE: store, RESEND_API_KEY: "test-only", BOOKING_FROM_EMAIL: "bookings@example.com" };
      await setSwitch(store, true);
      const on = await addBooking(store, "arrived-on", 4, AIRPORTS[1]);
      let before = sent.length;
      let after = await sendArrivalNotificationIfNeeded(env as never, on.job);
      assert.equal(after.arrivalNotificationStatus, "sent");
      assert.equal(sent.length, before + 1);
      assert.match(sent.at(-1)!.text, new RegExp(`^Hi ${on.customer.firstName}, please make your way to Express Pick-Up\\.`));
      assert.doesNotMatch(`${sent.at(-1)!.text}\n${sent.at(-1)!.html}`, LONG_STAY);

      await setSwitch(store, false);
      const off = await addBooking(store, "arrived-off", 5, AIRPORTS[1]);
      before = sent.length;
      after = await sendArrivalNotificationIfNeeded(env as never, off.job);
      assert.equal(after.arrivalNotificationStatus, "sent");
      assert.match(sent.at(-1)!.text, /please make your way to the Long Stay Car Park Free Pick-Up Location\./);
      ok("Handler, driver has arrived: switch on emails Express Pick-Up to a free Belfast pickup; switch off, Long Stay as before");
    }

    // ---- F4. The driver's job
    {
      const { store } = memoryStore();
      const env = { TRACKING_STORE: store };
      const { job } = await addBooking(store, "driver-job", 0, AIRPORTS[0], {
        returnJourney: true,
        terminalAccessVisits: [
          { leg: "outbound", service: "pick-up", airportCode: "BFS", option: "free", expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 },
          { leg: "return", service: "drop-off", airportCode: "BFS", option: "free", expressFeeGbp: 0, meetGreetFeeGbp: 0, chargeGbp: 0 },
        ],
      });
      const notesFor = async (leg: "outbound" | "return", role: "owner" | "driver") =>
        String(((await enrichDriverJob({ ...job, journeyLeg: leg } as TrackingJobRecord, env as never, null, role)) as { notes?: string }).notes ?? "");
      for (const role of ["owner", "driver"] as const) {
        await setSwitch(store, false);
        assert.ok((await notesFor("outbound", role)).includes("BFS pick-up: Free Airport Access — Long Stay car park (£0.00)"), `${role}, switch off: collection as before`);
        assert.ok((await notesFor("return", role)).includes("BFS drop-off: Free Airport Access — Long Stay car park (£0.00)"), `${role}, switch off: drop-off as before`);
        await setSwitch(store, true);
        const pickupNotes = await notesFor("outbound", role);
        assert.ok(pickupNotes.includes("BFS pick-up: Free Airport Access booked — collect at Express Pick-Up, not Long Stay (£0.00)"), `${role}, switch on: Express Pick-Up`);
        assert.ok(!pickupNotes.includes("Long Stay car park"));
        // The return leg of this booking is a drop-off: the express lane too.
        const dropOffNotes = await notesFor("return", role);
        assert.ok(dropOffNotes.includes("BFS drop-off: Free Airport Access booked — drop off at Express Drop-Off, not Long Stay (£0.00)"), `${role}, switch on: Express Drop-Off`);
        assert.ok(!dropOffNotes.includes("Long Stay car park"));
      }
      ok("Handler, driver's job: while the switch is on the notes send the driver to Express Pick-Up for a free collection and Express Drop-Off for a free drop-off; switch off, as before");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ---------------------------------------------------------------------------------------------
// G. The WhatsApp hold and the wiring
// ---------------------------------------------------------------------------------------------
function holdAndWiring() {
  // The automatic WhatsApp reminder and "driver has arrived" WhatsApp were put on hold for free pickups by
  // the owner in October. They go by what the booking stores, so the hold still covers these bookings:
  // lifting it is his decision and not part of this rule.
  for (const airport of AIRPORTS) {
    const context = airportPickupContext({ ...collection(airport, "free"), terminalAccessAlwaysIncluded: true });
    assert.equal(context?.access, "free", `${airport.code}: the hold reads the stored option`);
    assert.ok(context?.directions.includes(airport.code === "BFS" ? "airport's Drop-Off Zone" : "Express Pick-Up & Drop-Off area"));
  }
  const reminderHandlers = read("workers/addresses/src/airport-pickup-reminder-handlers.ts");
  const journeyHandlers = read("workers/addresses/src/journey-handlers.ts");
  assert.match(reminderHandlers, /else if \(pickup && pickup\.access !== "free"\) \{\s*await sendAirportPickupWhatsApp\(/, "reminder WhatsApp still held for a stored free pickup");
  assert.match(journeyHandlers, /if \(pickup\?\.access !== "free"\) await sendDriverArrivedWhatsApp\(/, "arrived WhatsApp still held for a stored free pickup");

  // Every place the Worker builds one of these messages reads the owner's switch.
  assert.match(reminderHandlers, /const alwaysIncluded = jobs\.length > 0 \? await belfastTerminalAccessAlwaysIncluded\(env\.TRACKING_STORE\) : false;/);
  assert.match(reminderHandlers, /maybeSendAirportPickupReminder\(env, job, now, deps, alwaysIncluded\)/);
  assert.match(reminderHandlers, /airportPickupReminderInput\(job, paid, terminalAccessAlwaysIncluded\)/);
  assert.match(reminderHandlers, /airportPickupReminderInput\(job, paid, alwaysIncluded\), reminderSentAt: undefined/, "held copy re-check");
  assert.match(journeyHandlers, /airportPickupContext\(airportPickupReminderInput\(job, paid, terminalAccessAlwaysIncluded\)\)/);
  assert.match(journeyHandlers, /airportAccessOption: companyVoiceCollectionAccessOption\(\{ \.\.\.arrivedDetails, terminalAccessAlwaysIncluded \}\)/, "arrived email goes by where the pickup is collected");
  // The email templates themselves are frozen (check-email-foundations): this rule never needed to touch them.
  assert.doesNotMatch(read("shared/booking-notifications.ts"), /terminalAccessAlwaysIncluded|belfastCollectionOption/);
  assert.match(journeyHandlers, /terminalAccessAlwaysIncluded: await belfastTerminalAccessAlwaysIncluded\(env\.TRACKING_STORE\),\s*authenticatedRole: voice,/);
  assert.match(read("workers/addresses/src/whatsapp-handlers.ts"), /buildWhatsAppPickupInfo\(\{ \.\.\.next, terminalAccessAlwaysIncluded: await whatsAppBelfastTerminalAccessIncluded\(store\) \}\)/);
  const driverHandlers = read("workers/addresses/src/driver-booking-handlers.ts");
  assert.match(driverHandlers, /driverTerminalAccessVisitNote\(visit, terminalAccessAlwaysIncluded\)/);
  assert.doesNotMatch(driverHandlers, /Free Airport Access — Long Stay car park/, "the driver's note is worded in one place");

  // The Worker runs its own copy of the shared rule: the two must be the same file.
  for (const file of ["terminal-access-config.ts", "company-voice-journey.ts", "airport-pickup-reminder.ts", "whatsapp-pickup-info.ts", "belfast-international-airport-map.ts", "arrival-whatsapp.ts"]) {
    assert.equal(read(`workers/addresses/shared/${file}`), read(`shared/${file}`), `${file}: Worker copy in step`);
  }
  ok("WhatsApp for these bookings stays on hold; every Worker message reads the owner's switch; Worker copies in step");
}

handlerChecks()
  .then(() => {
    holdAndWiring();
    console.log(`PASS ${checks} groups`);
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
