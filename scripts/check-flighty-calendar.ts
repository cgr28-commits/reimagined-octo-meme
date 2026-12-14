/**
 * Flight Tracking (Flighty calendar): which bookings need a flight, one entry per aircraft,
 * entry contents (no customer data), edits, cancellations, back-fill, failures and isolation.
 * Everything runs against an in-memory KV and a fake calendar — no network.
 */
import assert from "node:assert/strict";
import {
  buildFlightCalendarEvent,
  flightDemandsForBooking,
  flightIdentity,
  flightTrackingTitle,
  flightWindow,
  FLIGHT_TRACKING_CALENDAR_NAME,
  trackedDetailsFromLookup,
  airportForLabel,
} from "../shared/flight-tracking";
import type { FlightLookupResult, VerifiedFlight } from "../shared/flight-lookup";
import {
  bookingMentionsFlight,
  createGoogleFlightCalendarApi,
  flightTrackingView,
  markFlightTrackingDirty,
  processDirtyBookings,
  runFullReconcile,
  setFlightTrackingEnabled,
  type CalendarEntryInput,
  type FlightCalendarApi,
  type FlightTrackingDeps,
} from "../workers/addresses/src/flight-tracking";
import { handleFlightTrackingRequest } from "../workers/addresses/src/flight-tracking-handlers";
import { removeFlightyFlightEvents, resyncFlightyFlightEvents } from "../workers/addresses/src/flighty-calendar";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import type { PaidBookingRecord } from "../workers/addresses/shared/paid-booking-record";

// ---------- fakes ----------

function fakeKv() {
  const data = new Map<string, string>();
  const kv = {
    data,
    async get(key: string, type?: string) {
      const raw = data.get(key);
      if (raw === undefined) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(options: { prefix?: string }) {
      const keys = [...data.keys()].filter((k) => k.startsWith(options.prefix ?? "")).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    },
  };
  return kv as unknown as KVNamespace & { data: Map<string, string> };
}

type FakeEvent = CalendarEntryInput & { id: string; calendarId: string };

function fakeCalendar(options: { fail?: () => boolean } = {}) {
  const events = new Map<string, FakeEvent>();
  const calls = { insert: 0, patch: 0, remove: 0, find: 0 };
  let seq = 0;
  const guard = () => {
    if (options.fail?.()) throw new Error("Google Calendar is unavailable (503)");
  };
  const api: FlightCalendarApi = {
    async calendarId() {
      return "flight-tracking-cal";
    },
    async configured() {
      return true;
    },
    async findByKey(calendarId, key) {
      calls.find += 1;
      guard();
      return [...events.values()].find((e) => e.calendarId === calendarId && e.calendarKey === key)?.id ?? null;
    },
    async insert(calendarId, event) {
      guard();
      calls.insert += 1;
      const id = `evt${++seq}`;
      events.set(id, { ...event, id, calendarId });
      return id;
    },
    async patch(calendarId, eventId, event) {
      guard();
      calls.patch += 1;
      if (!events.has(eventId)) return "missing";
      events.set(eventId, { ...event, id: eventId, calendarId });
      return "ok";
    },
    async remove(_calendarId, eventId) {
      guard();
      calls.remove += 1;
      events.delete(eventId);
    },
  };
  return { api, events, calls };
}

const NOW = new Date("2026-12-11T12:00:00Z");

function flight(overrides: Partial<VerifiedFlight> = {}): VerifiedFlight {
  return {
    flightNumber: "BA 1234",
    airline: "British Airways",
    airlineIata: "BA",
    date: "2026-12-13",
    scheduledTime: "10:15",
    scheduledTimeLabel: "Arrives",
    airportCode: "BFS",
    airportName: "Belfast International Airport",
    departureAirport: "LHR · London Heathrow",
    arrivalAirport: "BFS · Belfast International",
    departureIata: "LHR",
    arrivalIata: "BFS",
    departureAirportName: "London Heathrow",
    arrivalAirportName: "Belfast International",
    departureScheduledUtc: "2026-12-13T08:30:00.000Z",
    arrivalScheduledUtc: "2026-12-13T10:15:00.000Z",
    departureScheduledLocal: "2026-12-13 08:30",
    arrivalScheduledLocal: "2026-12-13 10:15",
    ...overrides,
  };
}

function booking(overrides: Partial<PaidBookingRecord> & { paymentReference: string }): PaidBookingRecord {
  return {
    customerName: "Neill Thompson",
    customerEmail: "neill@example.com",
    mobileNumber: "07700 900123",
    pickupLabel: "Belfast International Airport, Aldergrove",
    dropoffLabel: "51 Ravara Rd, Ballygowan",
    returnJourney: false,
    tripDate: "2026-12-13",
    tripTime: "11:00",
    flightNumber: "BA1234",
    customerReference: "MAT-1001",
    status: "confirmed",
    ...overrides,
  } as PaidBookingRecord;
}

function harness(opts: { lookup?: (n: string) => FlightLookupResult | Promise<FlightLookupResult>; fail?: () => boolean } = {}) {
  const store = fakeKv();
  const cal = fakeCalendar({ fail: opts.fail });
  const records = new Map<string, PaidBookingRecord>();
  const lookups: string[] = [];
  const deps: FlightTrackingDeps = {
    store,
    now: () => NOW,
    calendar: cal.api,
    lookup: async (input) => {
      lookups.push(`${input.flightNumber}@${input.tripDate}`);
      return opts.lookup ? opts.lookup(input.flightNumber) : { ok: true, flight: flight({ flightNumber: input.flightNumber }) };
    },
    loadBooking: async (ref) => records.get(ref) ?? null,
    listUpcomingBookings: async () => [...records.values()],
  };
  const put = (record: PaidBookingRecord) => records.set(record.paymentReference, record);
  return { store, cal, deps, records, lookups, put };
}

async function enabled(h: ReturnType<typeof harness>) {
  await setFlightTrackingEnabled(h.deps, true);
}

// ---------- pure rules ----------

assert.equal(FLIGHT_TRACKING_CALENDAR_NAME, "My Airport Taxi NI – Flight Tracking");
assert.equal(airportForLabel("Dublin Airport, Co. Dublin")?.code, "DUB");
assert.equal(airportForLabel("George Best Belfast City Airport")?.code, "BHD");
assert.equal(airportForLabel("Belfast International Airport, Aldergrove")?.code, "BFS");
assert.equal(airportForLabel("City of Derry Airport, Eglinton")?.code, "LDY");
assert.equal(airportForLabel("51 Ravara Rd, Ballygowan"), null);

// Title format.
const details = trackedDetailsFromLookup("ba 1234", flight())!;
assert.equal(flightTrackingTitle(details), "Flight: BA1234 from LHR to BFS");

// Entry contents: flight facts only.
const built = buildFlightCalendarEvent(details);
assert.equal(built.summary, "Flight: BA1234 from LHR to BFS");
assert.equal(built.startUtc, "2026-12-13T08:30:00.000Z");
assert.equal(built.endUtc, "2026-12-13T10:15:00.000Z");
for (const needle of ["British Airways", "BA1234", "London Heathrow (LHR)", "Belfast International (BFS)", "2026-12-13T08:30", "2026-12-13T10:15"]) {
  assert.ok(built.description.includes(needle), `entry should contain ${needle}`);
}
const everything = JSON.stringify(built);
for (const secret of ["Neill", "Thompson", "07700", "example.com", "Ravara", "MAT-1001", "pi_", "£"]) {
  assert.ok(!everything.includes(secret), `entry must not contain ${secret}`);
}

// Never guess: missing or broken flight facts give no entry.
assert.equal(trackedDetailsFromLookup("BA1234", flight({ departureIata: null })), null);
assert.equal(trackedDetailsFromLookup("BA1234", flight({ arrivalIata: "BF" })), null);
assert.equal(trackedDetailsFromLookup("BA1234", flight({ departureScheduledUtc: null })), null);
assert.equal(trackedDetailsFromLookup("BA1234", flight({ arrivalScheduledUtc: "2026-12-13T07:00:00.000Z" })), null);
assert.equal(trackedDetailsFromLookup("NOTAFLIGHT!", flight()), null);

// Which legs need a flight.
const homeToDublin = booking({
  paymentReference: "pi_a",
  pickupLabel: "51 Ravara Rd, Ballygowan",
  dropoffLabel: "Dublin Airport, Co. Dublin, Ireland",
  tripDate: "2026-11-11",
  flightNumber: "",
  returnJourney: true,
  returnDate: "2026-12-15",
  returnTime: "17:50",
  returnFlightNumber: "ib 1885",
});
assert.deepEqual(flightDemandsForBooking(homeToDublin).map((d) => [d.leg, d.flightNumber, d.date, d.airportCode]), [["return", "IB1885", "2026-12-15", "DUB"]]);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", flightNumber: "" })).length, 0, "no flight number: nothing to track");
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", flightNumber: "12" })).length, 0, "invalid flight number is not tracked");
assert.equal(
  flightDemandsForBooking(booking({ paymentReference: "x", pickupLabel: "Glengormley", dropoffLabel: "Dublin Airport", flightNumber: "FR1234" })).length,
  0,
  "a drop-off at an airport is not an arrival to track",
);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", operationalStatus: "cancelled" })).length, 0);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", status: "refunded" })).length, 0);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", cancelledLegs: ["outbound"] })).length, 0);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "x", isRefundTest: true })).length, 0);
assert.equal(flightDemandsForBooking(booking({ paymentReference: "GOLF-TEST-1" })).length, 0);
assert.equal(
  flightDemandsForBooking(
    booking({ paymentReference: "x", returnJourney: true, returnDate: "2026-12-20", dropoffLabel: "George Best Belfast City Airport", returnFlightNumber: "EZY123", cancelledLegs: ["return"] }),
  ).length,
  1,
  "cancelling the return leaves the outbound flight",
);
assert.equal(flightIdentity({ flightNumber: "ba 1234", airportCode: "bfs", date: "2026-12-13" }), "BA1234_BFS_2026-12-13");
assert.equal(flightWindow("2026-12-13", "2026-12-11"), "tracking");
assert.equal(flightWindow("2027-03-01", "2026-12-11"), "too_early");
assert.equal(flightWindow("2026-12-01", "2026-12-11"), "past");
assert.equal(bookingMentionsFlight({ flightNumber: " ", returnFlightNumber: "" }), false);
console.log("flight tracking rules passed");

// ---------- sync behaviour ----------

async function main() {
  // Off by default: nothing happens.
  {
    const h = harness();
    h.put(booking({ paymentReference: "pi_1" }));
    await markFlightTrackingDirty(h.store, "pi_1");
    assert.equal(await processDirtyBookings(h.deps), null);
    assert.equal(await runFullReconcile(h.deps), null);
    assert.equal(h.cal.events.size, 0);
    assert.equal(h.lookups.length, 0);
  }

  // A confirmed booking is added once, with the required title, and not re-added on later runs.
  {
    const h = harness();
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    await markFlightTrackingDirty(h.store, "pi_1");
    const summary = await processDirtyBookings(h.deps);
    assert.equal(summary?.created, 1);
    assert.equal(h.cal.events.size, 1);
    const [event] = [...h.cal.events.values()];
    assert.equal(event!.summary, "Flight: BA1234 from LHR to BFS");
    await markFlightTrackingDirty(h.store, "pi_1");
    await processDirtyBookings(h.deps);
    await runFullReconcile(h.deps);
    assert.equal(h.cal.events.size, 1);
    assert.equal(h.cal.calls.insert, 1);
    assert.equal(h.lookups.length, 1, "unchanged bookings do not call the flight data provider again");
    const view = await flightTrackingView(h.deps);
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0]!.status, "synced");
    assert.equal(view.rows[0]!.flightNumber, "BA1234");
    assert.equal(view.rows[0]!.arrivalAirportCode, "BFS");
    assert.equal(view.rows[0]!.scheduledArrivalUtc, "2026-12-13T10:15:00.000Z");
    assert.ok(view.rows[0]!.lastSuccessAt);
    assert.ok(view.lastSuccessAt);
    assert.equal(view.counts.synced, 1);
    // The dashboard view never carries customer data.
    assert.ok(!JSON.stringify(view).match(/Neill|07700|example\.com|Ravara|pi_1/));
  }

  // Two customers on the same aircraft: one entry; it stays until the last booking is gone.
  {
    const h = harness();
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    h.put(booking({ paymentReference: "pi_2", customerName: "Someone Else", customerReference: "MAT-1002", flightNumber: "ba 1234" }));
    await runFullReconcile(h.deps);
    assert.equal(h.cal.events.size, 1, "one calendar entry for one aircraft");
    assert.equal(h.cal.calls.insert, 1);
    assert.equal(h.lookups.length, 1, "second booking reuses the first booking's flight data");
    assert.equal((await flightTrackingView(h.deps)).rows[0]!.bookings, 2);

    h.put(booking({ paymentReference: "pi_1", operationalStatus: "cancelled" }));
    await removeFlightyFlightEvents({ TRACKING_STORE: h.store }, "pi_1");
    await processDirtyBookings(h.deps);
    assert.equal(h.cal.events.size, 1, "another confirmed booking still needs the flight");
    assert.equal(h.cal.calls.remove, 0);

    h.put(booking({ paymentReference: "pi_2", status: "refunded" }));
    await removeFlightyFlightEvents({ TRACKING_STORE: h.store }, "pi_2");
    await processDirtyBookings(h.deps);
    assert.equal(h.cal.events.size, 0, "last booking cancelled: entry removed");
    assert.equal((await flightTrackingView(h.deps)).rows.length, 0);
  }

  // Overnight flight: the entry starts on the DEPARTURE date, the day before the pickup date.
  {
    const h = harness({
      lookup: () => ({
        ok: true,
        flight: flight({
          flightNumber: "EZY6001",
          departureIata: "AGP",
          departureScheduledUtc: "2026-12-12T22:40:00.000Z",
          arrivalScheduledUtc: "2026-12-13T01:20:00.000Z",
          departureScheduledLocal: "2026-12-12 23:40",
          arrivalScheduledLocal: "2026-12-13 01:20",
        }),
      }),
    });
    await enabled(h);
    h.put(booking({ paymentReference: "pi_night", flightNumber: "EZY6001", tripDate: "2026-12-13", tripTime: "01:45" }));
    await runFullReconcile(h.deps);
    const [event] = [...h.cal.events.values()];
    assert.equal(event!.summary, "Flight: EZY6001 from AGP to BFS");
    assert.ok(event!.startUtc.startsWith("2026-12-12"), "starts on the departure date");
    assert.ok(event!.endUtc.startsWith("2026-12-13"));
  }

  // Return collection: only the airport leg of the return is tracked.
  {
    const h = harness({
      lookup: (n) => ({ ok: true, flight: flight({ flightNumber: n, departureIata: "MAD", arrivalIata: "DUB", departureScheduledUtc: "2026-12-15T14:00:00.000Z", arrivalScheduledUtc: "2026-12-15T17:10:00.000Z" }) }),
    });
    await enabled(h);
    h.put(homeToDublin);
    await runFullReconcile(h.deps);
    assert.deepEqual([...h.cal.events.values()].map((e) => e.summary), ["Flight: IB1885 from MAD to DUB"]);
  }

  // Details change: the entry is updated in place, not duplicated.
  {
    let delayed = false;
    const h = harness({
      lookup: (n) => ({
        ok: true,
        flight: flight({ flightNumber: n, arrivalScheduledUtc: delayed ? "2026-12-13T11:05:00.000Z" : "2026-12-13T10:15:00.000Z", arrivalScheduledLocal: delayed ? "2026-12-13 11:05" : "2026-12-13 10:15" }),
      }),
    });
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    await runFullReconcile(h.deps);
    delayed = true;
    await runFullReconcile(h.deps, { force: true });
    assert.equal(h.cal.events.size, 1);
    assert.equal(h.cal.calls.insert, 1);
    assert.equal(h.cal.calls.patch, 1);
    assert.equal([...h.cal.events.values()][0]!.endUtc, "2026-12-13T11:05:00.000Z");

    // The booking's flight number is corrected: the old flight goes, the new one is added.
    h.put(booking({ paymentReference: "pi_1", flightNumber: "EI3333" }));
    await resyncFlightyFlightEvents({ TRACKING_STORE: h.store }, { paymentReference: "pi_1" });
    await processDirtyBookings(h.deps);
    assert.deepEqual([...h.cal.events.values()].map((e) => e.summary), ["Flight: EI3333 from LHR to BFS"]);

    // A refresh that cannot confirm the flight never deletes what was verified.
    const keep = h.cal.events.size;
    h.deps.lookup = async () => ({ ok: false, error: "No flight found", code: "not_found" });
    await runFullReconcile(h.deps, { force: true });
    assert.equal(h.cal.events.size, keep);
    assert.ok((await flightTrackingView(h.deps)).rows[0]!.warning);
  }

  // Flight data missing: nothing is guessed, the problem is shown, a later retry succeeds.
  {
    let found = false;
    const h = harness({ lookup: (n) => (found ? { ok: true, flight: flight({ flightNumber: n }) } : { ok: false, error: "No flight found for that number on your selected date.", code: "not_found" }) });
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    await runFullReconcile(h.deps);
    assert.equal(h.cal.events.size, 0);
    let view = await flightTrackingView(h.deps);
    assert.equal(view.rows[0]!.status, "lookup_failed");
    assert.match(view.rows[0]!.error ?? "", /No flight found/);
    assert.equal(view.counts.needsAttention, 1);
    found = true;
    const result = await handleFlightTrackingRequest(new Request("https://x/owner/flight-tracking/retry", { method: "POST" }), {}, "/owner/flight-tracking/retry", undefined, h.deps);
    assert.equal(result.status, 200);
    assert.equal(h.cal.events.size, 1);
    view = await flightTrackingView(h.deps);
    assert.equal(view.rows[0]!.status, "synced");
    assert.equal(view.rows[0]!.error, null);
  }

  // Calendar outage: never throws, records the error, recovers on retry; bookings are untouched.
  {
    let down = true;
    const h = harness({ fail: () => down });
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    await markFlightTrackingDirty(h.store, "pi_1");
    const summary = await processDirtyBookings(h.deps);
    assert.equal(summary?.failed, 1);
    let view = await flightTrackingView(h.deps);
    assert.equal(view.rows[0]!.status, "error");
    assert.match(view.rows[0]!.error ?? "", /unavailable/);
    assert.match(view.lastError ?? "", /unavailable/);
    down = false;
    await runFullReconcile(h.deps);
    view = await flightTrackingView(h.deps);
    assert.equal(view.rows[0]!.status, "synced");
    assert.equal(view.lastError, null);
    assert.equal(h.cal.events.size, 1);
  }

  // Calendar entry deleted by hand: re-created. Calendar entry already there (records lost): reused.
  {
    const h = harness();
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    await runFullReconcile(h.deps);
    h.cal.events.clear();
    await runFullReconcile(h.deps, { force: true });
    assert.equal(h.cal.events.size, 0, "unchanged entries are not re-checked, matching the stored state");
    h.put(booking({ paymentReference: "pi_1", tripTime: "11:30" }));
    // Force a rewrite by changing the flight time so the entry must be patched; patch reports missing, insert follows.
    h.deps.lookup = async (input) => ({ ok: true, flight: flight({ flightNumber: input.flightNumber, arrivalScheduledUtc: "2026-12-13T10:40:00.000Z" }) });
    await runFullReconcile(h.deps, { force: true });
    assert.equal(h.cal.events.size, 1);

    const lost = harness();
    await enabled(lost);
    lost.put(booking({ paymentReference: "pi_1" }));
    await runFullReconcile(lost.deps);
    const existing = [...lost.cal.events.values()][0]!;
    for (const key of [...lost.store.data.keys()].filter((k) => k.startsWith("flighttrack:entry:") || k.startsWith("flighttrack:leg:"))) lost.store.data.delete(key);
    await runFullReconcile(lost.deps);
    assert.equal(lost.cal.events.size, 1, "an existing entry for the same aircraft is reused");
    assert.equal(lost.cal.calls.insert, 1);
    assert.equal([...lost.cal.events.values()][0]!.id, existing.id);
  }

  // Back-fill when switched on, including bookings the cron never flagged; far-off flights wait.
  {
    const h = harness();
    h.put(booking({ paymentReference: "pi_1" }));
    h.put(booking({ paymentReference: "pi_2", pickupLabel: "George Best Belfast City Airport", flightNumber: "EZY123" }));
    h.put(booking({ paymentReference: "pi_far", flightNumber: "BA999", tripDate: "2027-03-01" }));
    const response = await handleFlightTrackingRequest(
      new Request("https://x/owner/flight-tracking/settings", { method: "POST", body: JSON.stringify({ enabled: true }) }),
      {},
      "/owner/flight-tracking/settings",
      undefined,
      h.deps,
    );
    assert.equal(response.status, 200);
    assert.equal(h.cal.events.size, 2);
    const view = await flightTrackingView(h.deps);
    assert.equal(view.counts.waiting, 1);
    assert.equal(view.rows.find((r) => r.status === "waiting")?.flightNumber, "BA999");
    assert.ok(!h.lookups.some((l) => l.startsWith("BA999")), "no flight data requests for flights months away");
    // Switching off leaves existing entries and stops all work.
    await handleFlightTrackingRequest(new Request("https://x", { method: "POST", body: JSON.stringify({ enabled: false }) }), {}, "/owner/flight-tracking/settings", undefined, h.deps);
    h.put(booking({ paymentReference: "pi_3", flightNumber: "FR555" }));
    await markFlightTrackingDirty(h.store, "pi_3");
    assert.equal(await processDirtyBookings(h.deps), null);
    assert.equal(h.cal.events.size, 2);
    assert.equal((await handleFlightTrackingRequest(new Request("https://x", { method: "POST", body: "{}" }), {}, "/owner/flight-tracking/settings", undefined, h.deps)).status, 400);
  }

  // Two runs at once never double-write.
  {
    const h = harness();
    await enabled(h);
    h.put(booking({ paymentReference: "pi_1" }));
    const [a, b] = await Promise.all([runFullReconcile(h.deps), runFullReconcile(h.deps)]);
    assert.ok(a === null || b === null || h.cal.events.size === 1);
    assert.equal(h.cal.events.size, 1);
  }

  // Booking code is isolated: a broken store, or a missing one, never throws.
  {
    const broken = { put: async () => { throw new Error("KV down"); } } as unknown as KVNamespace;
    await markFlightTrackingDirty(broken, "pi_1");
    await markFlightTrackingDirty(undefined, "pi_1");
    await markFlightTrackingDirty(broken, "");
    await resyncFlightyFlightEvents({ TRACKING_STORE: broken }, { paymentReference: "pi_1" });
    await removeFlightyFlightEvents({}, "pi_1");

    // Saving a booking flags it for a re-check but a broken flag never blocks the save.
    const store = fakeKv();
    await savePaidBookingRecord(store, booking({ paymentReference: "pi_save", createdAt: "2026-12-10T10:00:00Z" } as never));
    assert.ok(store.data.has("flighttrack:dirty:pi_save"));
    assert.ok(store.data.has("booking:ref:pi_save"));
    const flaky = fakeKv();
    const realPut = flaky.put.bind(flaky);
    (flaky as unknown as { put: (k: string, v: string) => Promise<void> }).put = async (k, v) => {
      if (k.startsWith("flighttrack:")) throw new Error("KV down");
      return realPut(k, v);
    };
    await savePaidBookingRecord(flaky, booking({ paymentReference: "pi_save2", createdAt: "2026-12-10T10:00:00Z" } as never));
    assert.ok(flaky.data.has("booking:ref:pi_save2"), "the booking is saved even when flagging fails");
  }

  // Google Calendar requests: dedicated calendar only, hidden key, no customer data.
  {
    const requests: Array<{ url: string; method: string; body: string }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body ?? "") });
      if (String(url).includes("/events") && (init?.method ?? "GET") === "POST") return new Response(JSON.stringify({ id: "newevent" }), { status: 200 });
      return new Response(JSON.stringify({ items: [{ id: "found", status: "confirmed" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = createGoogleFlightCalendarApi(
      { FLIGHT_TRACKING_CALENDAR_ID: "flights@group.calendar.google.com", GOOGLE_CALENDAR_ID: "colinrice876@gmail.com" },
      undefined,
      fakeFetch,
      async () => "test-token",
    );
    assert.equal(await api.calendarId(), "flights@group.calendar.google.com", "uses the dedicated calendar, never the job diary");
    assert.equal(await api.configured(), true);
    const unconfigured = createGoogleFlightCalendarApi({ GOOGLE_CALENDAR_ID: "colinrice876@gmail.com" }, undefined, fakeFetch, async () => "t");
    assert.equal(await unconfigured.configured(), false);

    assert.equal(await api.insert("flights@group.calendar.google.com", built), "newevent");
    assert.equal(await api.findByKey("flights@group.calendar.google.com", built.calendarKey), "found");
    assert.equal(await api.patch("flights@group.calendar.google.com", "found", built), "ok");
    await api.remove("flights@group.calendar.google.com", "found");
    assert.ok(requests.every((r) => r.url.includes("flights%40group.calendar.google.com")), "every request targets the Flight Tracking calendar");
    assert.ok(requests.every((r) => !r.url.includes("colinrice876")), "the job diary is never touched");
    const insertBody = JSON.parse(requests[0]!.body);
    assert.equal(insertBody.summary, "Flight: BA1234 from LHR to BFS");
    assert.equal(insertBody.start.dateTime, "2026-12-13T08:30:00.000Z");
    assert.equal(insertBody.extendedProperties.private.matniFlightKey, "BA1234@2026-12-13T08:30:00.000Z");
    assert.ok(requests[1]!.url.includes("privateExtendedProperty=matniFlightKey%3DBA1234%402026-12-13T08%3A30"));
    for (const r of requests) for (const secret of ["Neill", "07700", "example.com", "Ravara", "pi_1", "MAT-"]) assert.ok(!r.body.includes(secret));

    // Dedicated calendar is created and shared with the owner when none is configured; id remembered.
    const store = fakeKv();
    const created: Array<{ url: string; method: string; body: string }> = [];
    const createFetch = (async (url: string, init?: RequestInit) => {
      created.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body ?? "") });
      if (String(url).includes("calendarList")) return new Response(JSON.stringify({ items: [{ id: "diary", summary: "Bookings" }] }), { status: 200 });
      if (String(url).endsWith("/calendars")) return new Response(JSON.stringify({ id: "newcal@group.calendar.google.com" }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const auto = createGoogleFlightCalendarApi({ GOOGLE_CALENDAR_ID: "colinrice876@gmail.com" }, store, createFetch, async () => "t");
    assert.equal(await auto.calendarId(), "newcal@group.calendar.google.com");
    assert.equal(JSON.parse(created.find((r) => r.url.endsWith("/calendars"))!.body).summary, FLIGHT_TRACKING_CALENDAR_NAME);
    const acl = created.find((r) => r.url.includes("/acl"))!;
    assert.equal(JSON.parse(acl.body).scope.value, "colinrice876@gmail.com");
    const again = createGoogleFlightCalendarApi({}, store, createFetch, async () => "t");
    assert.equal(await again.calendarId(), "newcal@group.calendar.google.com", "remembered, not created twice");
    assert.equal(created.filter((r) => r.url.endsWith("/calendars")).length, 1);
  }
  console.log("flight tracking sync passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
