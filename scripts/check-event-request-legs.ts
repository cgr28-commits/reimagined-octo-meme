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
  eventReturnLegOf,
  toBespokeQuotePublicView,
  validateBespokeQuoteRequest,
  type BespokeQuoteRecord,
} from "../shared/bespoke-quote";
import { bookingNotes, buildBespokeBookingDetails } from "../workers/addresses/src/bespoke-payment";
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

console.log("=== 6. Paid booking details: a different return is never turned into a reverse return ===");
const details = buildBespokeBookingDetails(record);
assert.equal(details.returnJourney, false, "no automatic reverse return for a different route");
assert.equal(details.returnDate, "");
assert.match(bookingNotes(record), /RETURN LEG \(different route\)/);
assert.doesNotMatch(bookingNotes(recordFrom(reverse)), /RETURN LEG/);
const detailsReverse = buildBespokeBookingDetails(recordFrom(reverse));
assert.equal(detailsReverse.returnJourney, true, "an ordinary reverse return is exactly as before");
assert.equal(detailsReverse.returnDate, day(41));

async function main() {
console.log("=== 7. Calendar (mock Google): two entries, the second with the real return route ===");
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
  const cal = await logBespokeBookingCalendar(calEnv, details, "£150.00", "pi_test_ev_1", eventReturnLegOf(record.journey));
  assert.equal(cal.status, "logged");
  assert.equal(cal.eventIds.length, 2);
  const entries = [...stored.values()];
  assert.equal(entries[0].location, HOTEL, "outward entry starts at the hotel");
  assert.equal(entries[1].location, VENUE, "return entry starts at the venue");
  assert.match(String(entries[1].description), new RegExp(OTHER_HOTEL.slice(0, 20)));
  assert.ok(String(entries[1].start.dateTime).startsWith(`${day(41)}T00:45`), "after-midnight collection is on the next day");
  // Retrying makes no duplicates.
  const again = await logBespokeBookingCalendar(calEnv, details, "£150.00", "pi_test_ev_1", eventReturnLegOf(record.journey));
  assert.equal(again.status, "logged");
  assert.equal(stored.size, 2);
  // An ordinary reverse return still makes its own two entries as before.
  stored.clear();
  const rev = await logBespokeBookingCalendar(calEnv, detailsReverse, "£150.00", "pi_test_ev_2", eventReturnLegOf(recordFrom(reverse).journey));
  assert.equal(rev.status, "logged");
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
assert.ok(!/instant|fixed price/i.test(form.replace(/personal fixed/gi, "")), "no instant quote wording in the request form");
assert.ok(read("src/components/EventTransferRequestClient.tsx").includes("EventRequestForm"));
assert.ok(read("src/app/business-class-request/page.tsx").includes("BespokeRequestForm"), "Business Class form untouched");
// Protected areas are not edited by this change.
for (const protectedFile of ["src/components/QuoteCard.tsx", "src/app/page.tsx", "src/app/golf-transfers-northern-ireland/page.tsx"]) {
  assert.ok(!read(protectedFile).includes("EventRequestForm"), `${protectedFile} does not use the event request form`);
}

console.log("\nAll event request leg checks passed.");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
