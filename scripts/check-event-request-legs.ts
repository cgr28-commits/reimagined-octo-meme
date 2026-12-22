/**
 * Events: personalised quote request with separate legs (Phase 1, owner-approved 7 Dec 2026).
 * Everything here is in memory: no real emails, payments or calendar writes.
 * Run: npx tsx scripts/check-event-request-legs.ts
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createBespokeQuoteRecord,
  toBespokeQuotePublicView,
  validateBespokeQuoteRequest,
  type BespokeQuoteRecord,
} from "../shared/bespoke-quote";
import { buildEventJourneyBookingDetails, eventMasterNotes } from "../workers/addresses/src/event-journeys";
import { eventJourneyReference, eventJourneysOf } from "../shared/event-journeys";
import { logBespokeBookingCalendar } from "../workers/addresses/src/bespoke-calendar";
import { journeyLines } from "../shared/bespoke-quote-emails";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const now = new Date();
const day = (ahead: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(now.getTime() + ahead * 86_400_000));
const VENUE = "Boucher Road Playing Fields, Boucher Rd, Belfast BT12 6EU, UK";
const HOTEL = "Europa Hotel, Great Victoria St, Belfast BT2 7AP, UK";
const OTHER_HOTEL = "Grand Central Hotel, Bedford St, Belfast BT2 7FF, UK";

function input(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    category: "event",
    customerName: "Jane Doe",
    customerEmail: "jane.doe@example.com",
    customerPhone: "07700 900123",
    pickupAddress: HOTEL,
    pickupKind: "hotel",
    destinationAddress: VENUE,
    date: day(40),
    time: "17:30",
    returnJourney: true,
    returnDate: day(41),
    returnTime: "00:45",
    returnPickupAddress: VENUE,
    returnDestinationAddress: OTHER_HOTEL,
    returnDestinationKind: "hotel",
    serviceLegs: ["to_event", "from_event"],
    passengers: 6,
    groupVehicleRequested: true,
    eventTitle: "Garth Brooks",
    eventDate: day(40),
    eventVenue: "Boucher Road Playing Fields",
    termsAccepted: true,
    privacyAcknowledged: true,
    termsVersion: "2026-12",
    ...over,
  };
}
function ok(over: Record<string, unknown> = {}) {
  const r = validateBespokeQuoteRequest(input(over), now);
  assert.ok(r.ok, `expected valid: ${JSON.stringify(r.ok ? {} : r.errors)}`);
  return r.value;
}
function bad(over: Record<string, unknown>) {
  const r = validateBespokeQuoteRequest(input(over), now);
  assert.ok(!r.ok, "expected invalid");
  return r.errors;
}

console.log("=== 1. Different outbound and return places, collection after midnight ===");
const v = ok();
assert.equal(v.journey.returnLeg?.pickupAddress, VENUE);
assert.equal(v.journey.returnLeg?.destinationAddress, OTHER_HOTEL);
assert.equal(v.journey.returnLeg?.destinationKind, "hotel");
assert.equal(v.journey.pickupKind, "hotel");
assert.deepEqual(v.journey.serviceLegs, ["to_event", "from_event"]);
assert.equal(v.journey.returnDate, day(41), "after-midnight collection keeps the next day's date");
assert.equal(v.journey.returnTime, "00:45");

console.log("=== 2. An exact reverse return stores no extra leg (unchanged behaviour) ===");
const reverse = ok({ returnDestinationAddress: HOTEL });
assert.equal(reverse.journey.returnLeg, undefined);
const legacy = ok({ returnPickupAddress: undefined, returnDestinationAddress: undefined, returnDestinationKind: undefined });
assert.equal(legacy.journey.returnLeg, undefined);

console.log("=== 3. Collection only: venue is the pickup ===");
const collectOnly = ok({
  pickupAddress: VENUE, destinationAddress: HOTEL, destinationKind: "hotel", pickupKind: undefined,
  returnJourney: false, returnDate: undefined, returnTime: undefined,
  returnPickupAddress: undefined, returnDestinationAddress: undefined, returnDestinationKind: undefined,
  date: day(41), time: "00:30", serviceLegs: ["from_event"],
});
assert.equal(collectOnly.journey.pickupAddress, VENUE);
assert.equal(collectOnly.journey.date, day(41));
assert.equal(collectOnly.journey.returnJourney, false);

console.log("=== 4. Validation rules ===");
assert.ok(bad({ returnTime: "00:45", returnDate: day(40), time: "17:30", returnPickupAddress: VENUE, returnDestinationAddress: OTHER_HOTEL, date: day(41) }).returnTime, "return must be after the outward journey");
assert.ok(bad({ pickupKind: "spaceship" }).pickupKind, "unknown place kind");
assert.ok(bad({ serviceLegs: ["to_event", "nonsense"] }).serviceLegs, "unknown leg");
assert.ok(bad({ returnPickupAddress: VENUE, returnDestinationAddress: "" }).returnDestinationAddress, "return destination needed when a return route is given");
assert.ok(bad({ passengers: 17 }).passengers, "server group ceiling unchanged");
assert.ok(bad({ termsAccepted: false }).termsAccepted);
// Airport kind accepted
assert.equal(ok({ returnDestinationKind: "airport", returnDestinationAddress: "Dublin Airport, Swords, Co. Dublin, Ireland" }).journey.returnLeg?.destinationKind, "airport");
// Non-event categories ignore the event-only fields.
const bc = validateBespokeQuoteRequest({ ...input(), category: "business_class", serviceType: "corporate", passengers: 3, returnPickupAddress: VENUE, returnDestinationAddress: OTHER_HOTEL, pickupKind: "hotel" }, now);
assert.ok(bc.ok && !bc.value.journey.returnLeg && !bc.value.journey.pickupKind, "business class unaffected");

console.log("=== 5. Customer views and emails show the return route; nothing private leaks ===");
function recordFrom(value: ReturnType<typeof ok>): BespokeQuoteRecord {
  return createBespokeQuoteRecord({ reference: "MATNI-BQ-261207-TESTAA", request: value, fingerprint: "f".repeat(64), now });
}
const record = recordFrom(v);
const lines = journeyLines(record);
// The shared email templates are frozen for the email migration (check:email-foundations), so the
// email journey lines still show the return date and time only; the quote page, owner dashboard,
// booking notes and calendar carry the different return route.
assert.ok(lines.some(([k]) => k === "Return"));
const view = toBespokeQuotePublicView(record, now);
assert.equal(view.journey.returnPickupAddress, VENUE);
assert.equal(view.journey.returnDestinationAddress, OTHER_HOTEL);
assert.ok(!JSON.stringify(view).includes("jane.doe@example.com"), "no email in the public view");
assert.equal(toBespokeQuotePublicView(recordFrom(reverse), now).journey.returnPickupAddress, undefined);
assert.equal(record.status, "NEW", "a new request is a request, not a booking");

console.log("=== 6. Each leg is its own journey (own route, date and time), never an automatic reverse return ===");
const journeys = eventJourneysOf(record);
assert.equal(journeys.length, 2);
assert.deepEqual([journeys[1].pickup, journeys[1].destination, journeys[1].date, journeys[1].time], [VENUE, OTHER_HOTEL, day(41), "00:45"]);
assert.equal(journeys[1].laterDay, true, "an after-midnight collection is on the next day");
const jobDetails = journeys.map((x) => buildEventJourneyBookingDetails(record, x, journeys.length));
assert.ok(jobDetails.every((d) => d.returnJourney === false && d.returnDate === "" && d.returnTime === ""), "no job carries a reverse return");
assert.deepEqual([jobDetails[1].pickupLabel, jobDetails[1].dropoffLabel, jobDetails[1].tripDate, jobDetails[1].tripTime], [VENUE, OTHER_HOTEL, day(41), "00:45"]);
assert.match(eventMasterNotes(record), /J1 To the event: /);
assert.match(eventMasterNotes(record), new RegExp(`J2 Collection from the event: .*${OTHER_HOTEL.slice(0, 20)}`));
const reverseJourneys = eventJourneysOf(recordFrom(reverse));
assert.deepEqual([reverseJourneys[1].pickup, reverseJourneys[1].destination], [VENUE, HOTEL], "an ordinary return is the outward journey reversed, as its own journey");

async function main() {
console.log("=== 7. Calendar (mock Google): one entry per journey, the collection on the next day ===");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const calEnv = {
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: "calendar@test.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth2.googleapis.com/token",
  }),
  GOOGLE_CALENDAR_ID: "owner@example.com",
};
const stored = new Map<string, Record<string, any>>();
const realFetch = globalThis.fetch;
(globalThis as { fetch: typeof fetch }).fetch = (async (inputUrl: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(inputUrl);
  const method = (init.method ?? "GET").toUpperCase();
  if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test", expires_in: 3600 });
  const m = /\/calendars\/[^/]+\/events(?:\/([^/?]+))?/.exec(url);
  if (!m) return new Response("unexpected", { status: 599 });
  if (method === "GET" && m[1]) {
    const e = stored.get(decodeURIComponent(m[1]));
    return e ? Response.json(e) : new Response("nf", { status: 404 });
  }
  if (method === "POST") {
    const body = JSON.parse(String(init.body));
    stored.set(String(body.id), body);
    return Response.json(body);
  }
  return new Response("unexpected", { status: 599 });
}) as typeof fetch;
try {
  // Journey 1 under the payment reference, journey 2 under "<reference>-J02": one entry each.
  const out = await logBespokeBookingCalendar(calEnv, jobDetails[0], "£150.00", eventJourneyReference("pi_test_ev_1", 1));
  const ret = await logBespokeBookingCalendar(calEnv, jobDetails[1], "Included in MAT-0001", eventJourneyReference("pi_test_ev_1", 2));
  assert.equal(out.status, "logged");
  assert.equal(ret.status, "logged");
  assert.equal(out.eventIds.length, 1);
  assert.equal(ret.eventIds.length, 1);
  assert.notEqual(out.eventIds[0], ret.eventIds[0]);
  const entries = [...stored.values()];
  assert.equal(entries.length, 2);
  assert.equal(entries[0].location, HOTEL, "outward entry starts at the hotel");
  assert.equal(entries[1].location, VENUE, "collection entry starts at the venue");
  assert.ok(String(entries[1].start.dateTime).startsWith(`${day(41)}T00:45`), "after-midnight collection is on the next day");
  // Retrying makes no duplicates.
  await logBespokeBookingCalendar(calEnv, jobDetails[0], "£150.00", eventJourneyReference("pi_test_ev_1", 1));
  await logBespokeBookingCalendar(calEnv, jobDetails[1], "Included in MAT-0001", eventJourneyReference("pi_test_ev_1", 2));
  assert.equal(stored.size, 2);
} finally {
  (globalThis as { fetch: typeof fetch }).fetch = realFetch;
}

console.log("=== 8. Form and page wiring ===");
const form = read("src/components/EventRequestForm.tsx");
assert.match(form, /Request a Personalised Quote/);
for (const kind of ["address", "hotel", "airport"]) assert.ok(form.includes(`EVENT_PLACE_KINDS`) && form.includes(kind));
assert.ok(form.includes("AddressInput"), "live address and hotel autocomplete");
assert.ok(form.includes("data-collect-day=\"after-midnight\""), "after-midnight collection");
assert.ok(form.includes("not a booking") || form.includes("not a booking yet"), "acknowledgement says it is not a booking");
// Owner approval, 22 Dec 2026: one event (Down Royal, Boxing Day) can show a price and take payment. Every other event stays
// a personalised quotation, so the price sits behind the switch and the list of approved events, and no wording is loose in the form.
const { INSTANT_EVENTS } = await import("../shared/event-instant-booking");
assert.deepEqual(INSTANT_EVENTS.map((e) => e.date + " " + e.venueName), ["2026-12-26 Down Royal Racecourse"], "only the approved event is priced online");
assert.ok(form.includes("const instantId = isInstantEventId(event?.id) ? event!.id : null;") && form.includes("const instantOn = Boolean(instantId) && instant.enabled"), "the price needs the approved event and both switches");
assert.ok(form.includes("{instantOn ? (\n        <EventInstantPrice"), "the price card appears only then");
assert.match(read("src/lib/event-instant-api.ts"), /EVENT_INSTANT_BOOKING_BUILT && instantEventById\(id\) !== null/);
const formWords = form.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "").replace(/personal fixed/gi, "");
assert.ok(!/instant (quote|price)|fixed price/i.test(formWords), "no instant quote wording in the request form itself");
assert.ok(read("src/components/EventTransferRequestClient.tsx").includes("EventRequestForm"));
assert.ok(read("src/app/business-class-request/page.tsx").includes("BespokeRequestForm"), "Business Class form untouched");
// Protected areas are not edited by this change.
for (const protectedFile of ["src/components/QuoteCard.tsx", "src/app/page.tsx", "src/app/golf-transfers-northern-ireland/page.tsx"]) {
  assert.ok(!read(protectedFile).includes("EventRequestForm"), `${protectedFile} does not use the event request form`);
}

// Shared time picker: optional heading / confirm labels (owner, 9 Dec 2026). The airport defaults are unchanged.
{
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  (globalThis as unknown as { React: unknown }).React = React; // the picker uses the classic JSX transform under tsx
  const D3TimePicker = (await import("../src/components/D3TimePicker")).default;
  const original = React.useState;
  // Render the picker with its sheet open (the first useState is `open`).
  const openSheet = (props: Record<string, unknown>) => {
    let first = true;
    (React as unknown as { useState: unknown }).useState = (init: unknown) => {
      const r = (original as (i: unknown) => [unknown, unknown])(init);
      if (first) { first = false; return [true, r[1]]; }
      return r;
    };
    try {
      return renderToStaticMarkup(React.createElement(D3TimePicker, { value: "", onChange: () => {}, ...props } as never));
    } finally {
      (React as unknown as { useState: unknown }).useState = original;
    }
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  // Airport / default wording, no extra props.
  const dPickup = text(openSheet({ label: "Pickup time", idBase: "a-d3" }));
  assert.ok(dPickup.includes("Select pickup time") && dPickup.includes("Confirm pickup time"), "default pickup wording");
  const dArrival = text(openSheet({ label: "Flight arrival time", idBase: "a-d3" }));
  assert.ok(dArrival.includes("Select flight arrival time") && dArrival.includes("Confirm arrival time"), "default airport arrival wording");
  const dReturn = text(openSheet({ label: "Flight arrival time", idBase: "return-d3" }));
  assert.ok(dReturn.includes("Select return flight arrival time") && dReturn.includes("Confirm return arrival time"), "default return wording");
  // Event form wording.
  const eCollect = text(openSheet({ label: "Collection time", idBase: "e-d3", headingText: "Select collection time", confirmLabelText: "Confirm collection time" }));
  assert.ok(eCollect.includes("Select collection time") && eCollect.includes("Confirm collection time") && !eCollect.includes("flight arrival"));
  assert.equal(eCollect.includes("00") && eCollect.includes("59"), true, "hour and minute lists still render");
  // The event form passes the labels; the airport and Business Class forms do not.
  const eventField = read("src/components/EventScheduleField.tsx");
  assert.ok(eventField.includes("headingText={`Select ${label.toLowerCase()}`}") && eventField.includes("confirmLabelText={`Confirm ${label.toLowerCase()}`}"));
  const eventForm = read("src/components/EventRequestForm.tsx");
  assert.ok(eventForm.includes('label="Pickup time"') && eventForm.includes('label="Collection time"'), "outward = Pickup time, return = Collection time");
  for (const file of ["src/components/QuoteScheduleFields.tsx", "src/components/BespokeRequestForm.tsx"]) {
    assert.ok(!/headingText|confirmLabelText/.test(read(file)), `${file} keeps the default picker wording`);
  }
  console.log("OK  shared picker: airport defaults unchanged; event form says Select pickup time / Select collection time");
}

// Saturday 21 Aug 2027 show with a Sunday 22 Aug 00:45 collection: the show date stays Saturday.
{
  const { nextDay } = await import("../src/components/EventRequestForm");
  const weekday = (d: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
  assert.equal(nextDay("2027-08-21"), "2027-08-22");
  assert.deepEqual(["2027-08-18", "2027-08-20", "2027-08-21", "2027-08-22"].map(weekday), ["Wednesday", "Friday", "Saturday", "Sunday"]);
  const sat = ok({ date: "2027-08-21", time: "14:00", eventDate: "2027-08-21", returnDate: "2027-08-22", returnTime: "00:45" });
  assert.equal(sat.event?.date, "2027-08-21", "the show date stays Saturday");
  const legs = eventJourneysOf(sat as never);
  assert.deepEqual([legs[0].date, legs[1].date, legs[1].time, legs[1].laterDay], ["2027-08-21", "2027-08-22", "00:45", true]);
  console.log("OK  Saturday 21 Aug show, Sunday 22 Aug 00:45 collection: dates stay correct");
}

console.log("\nAll event request leg checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
