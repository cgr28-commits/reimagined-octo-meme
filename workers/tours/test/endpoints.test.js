import test from "node:test";
import assert from "node:assert/strict";
import { TOURS, ZONES, buildSchedule, parseHM, publicView, suggest, suggestAdditions } from "../src/engine/index.js";
import { priceBand } from "../src/engine/itinerary.js";
import { buildEnquiryRecord, receipt, validateEnquiry } from "../src/enquiries.js";
import { TourEnquiriesDO } from "../src/enquiries-do.js";
import { buildOwnerNotification } from "../src/notify.js";
import { fakeStorage, KEY } from "./helpers.js";

// Separate start and finish, airport tours and the cruise return (#1383). Fictional customers only.
const causeway = TOURS.find((t) => t.id === "giants-causeway").stops;
const city = TOURS.find((t) => t.id === "belfast-city").stops;
const now = Date.parse("2027-05-01T10:00:00Z");
const day = (o = {}) => buildSchedule({ date: "2027-06-10", startMinutes: parseHM("09:45"), pickupZoneId: "belfast-centre", guests: 2, stopIds: causeway, ...o });
const codes = (r) => r.issues.map((i) => i.code);
const body = (o = {}) => ({ name: "Alex Example", email: "alex@example.com", phone: "", contactVia: "email", date: "2027-06-10", startTime: "09:45", guests: 2, pickupZoneId: "belfast-centre", stopIds: causeway, luggage: { large: 0, cabin: 0 }, consentToStore: true, ...o });
const record = (o) => { const v = validateEnquiry(body(o), now); assert.ok(v.ok, JSON.stringify(v.errors)); return buildEnquiryRecord(v.value, { id: "TE-1", now, controlsDecision: { allowed: true } }).record; };

test("same start and finish is unchanged, with or without naming the finish", () => {
  const plain = day();
  assert.deepEqual(day({ dropoffZoneId: "belfast-centre" }), plain);
  assert.equal(plain.status, "fits");
  assert.equal(plain.reviewRequired, false);
  assert.equal(plain.airport, null);
});

test("the last leg is timed to the real finish, and the owner's guide band still follows only the length of the day", () => {
  const home = day(), away = day({ dropoffZoneId: "bfs" });
  assert.equal(away.customer.items.at(-1).name, "Belfast International Airport");
  assert.notEqual(away.customer.endMinutes, home.customer.endMinutes);
  assert.ok(codes(away).includes("different-finish") && away.reviewRequired);
  assert.equal(away.price.pence, priceBand(away.customer.durationMinutes, null)?.pence ?? null);
});

test("landing time: too early is blocked, rushed is a warning, enough time fits but is always reviewed", () => {
  const at = (time) => day({ pickupZoneId: "bfs", dropoffZoneId: "belfast-centre", flights: { arrival: { time } } });
  assert.equal(at("10:00").ok, false);
  assert.ok(codes(at("09:15")).includes("flight-tight-start"));
  assert.equal(at("09:00").status, "fits");
  assert.equal(at("09:00").airport.earliestStart, "09:45");
  assert.equal(at("09:00").reviewRequired, true);
});

test("flight home: 2 hours plus the traffic margin is protected", () => {
  const end = day({ stopIds: city, dropoffZoneId: "bhd" }).customer.endMinutes;
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const leaving = (m) => day({ stopIds: city, dropoffZoneId: "bhd", flights: { departure: { time: hm(m) } } });
  assert.equal(leaving(end + 149).ok, false);
  assert.equal(leaving(end + 150).ok, true);
  assert.equal(leaving(parseHM("08:00")).ok, false);
});

test("flight times are ignored where that end is not an airport, and only the two Belfast airports are offered", () => {
  assert.deepEqual(day({ flights: { arrival: { time: "23:00" }, departure: { time: "06:00" } } }), day());
  assert.deepEqual(ZONES.filter((z) => z.kind === "airport").map((z) => z.id).sort(), ["bfs", "bhd"]);
  assert.ok(!/dublin/i.test(JSON.stringify(ZONES)));
});

test("cruise: any other finish is blocked; back at the ship still uses the full buffer", () => {
  const cruise = { allAboard: "20:00", canLeaveTerminal: "08:30", confirmed: true };
  const stopIds = TOURS.find((t) => t.id === "cruise-causeway").stops;
  assert.ok(codes(day({ stopIds, pickupZoneId: "belfast-harbour", dropoffZoneId: "bfs", cruise })).includes("cruise-return"));
  assert.equal(day({ stopIds, pickupZoneId: "belfast-harbour", dropoffZoneId: "bfs", cruise }).ok, false);
  const ok = day({ stopIds, pickupZoneId: "belfast-harbour", dropoffZoneId: "belfast-harbour", cruise });
  assert.equal(ok.ok, true);
  assert.equal(ok.cruise.bufferMinutes, 90);
});

test("suggestions and extra stops respect the finish and the flight home", () => {
  const input = { date: "2027-06-10", startMinutes: parseHM("09:30"), pickupZoneId: "belfast-centre", dropoffZoneId: "bfs", guests: 2, flights: { departure: { time: "19:00" } } };
  const s = suggest({ ...input, interests: ["coast"], pace: "full", seed: 3 });
  assert.equal(s.ok, true);
  assert.equal(s.result.customer.items.at(-1).id, "dropoff");
  assert.ok(s.result.customer.endMinutes <= parseHM("16:30"));
  for (const a of suggestAdditions({ ...input, stopIds: city })) assert.ok(buildSchedule({ ...input, stopIds: a.stopIds }).ok, a.id);
});

test("enquiry: finish address and flights reach the owner; the customer receipt repeats none of it", () => {
  const r = record({ pickupZoneId: "bfs", dropoffZoneId: "belfast-centre", dropoffNote: "Example Hotel", flights: { arrival: { number: "zz123", time: "09:00" } } });
  assert.deepEqual(r.request.flights, { arrival: { number: "ZZ123", time: "09:00", missing: false }, departure: null });
  assert.equal(r.request.dropoffNote, "Example Hotel");
  assert.equal(r.flags.differentFinish, true);
  assert.equal(r.flags.flightDetailsMissing, false);
  assert.equal(receipt(r).handling, "manual-review");
  assert.ok(!/Example Hotel|ZZ123/.test(JSON.stringify(receipt(r))));
  assert.ok(!/workingMinutes|positioning/.test(JSON.stringify(publicView(day({ dropoffZoneId: "bfs" })))));
});

test("enquiry: an older page still works; missing flights are flagged; bad ones are refused", () => {
  const old = record({ pickupZoneId: "bhd" });
  assert.equal(old.request.dropoffZoneId, "bhd");
  assert.equal(old.flags.flightDetailsMissing, true);
  assert.equal(old.flags.differentFinish, false);
  assert.deepEqual(validateEnquiry(body({ pickupZoneId: "bfs", flights: { arrival: { number: "not a flight", time: "25:00" } } }), now).errors, ["flights.arrival.number", "flights.arrival.time"]);
  assert.equal(record({ flights: { arrival: { number: "ZZ123", time: "09:00" } } }).request.flights.arrival, null);
});

test("owner email names the general areas only, never the address or the flight number", () => {
  const r = record({ pickupZoneId: "bfs", dropoffZoneId: "belfast-centre", dropoffNote: "Example Hotel", pickupNote: "Door 3", flights: { arrival: { number: "ZZ123", time: "09:00" } } });
  const { text } = buildOwnerNotification(r, {});
  assert.match(text, /Start: Belfast International Airport/);
  assert.match(text, /Finish: Belfast city centre \(different from the start\)/);
  assert.ok(!/Example Hotel|Door 3|ZZ123|Alex/.test(text));
});

test("saved plans keep the finish and times only; an older plan has no finish", async () => {
  const storage = fakeStorage(); storage.getAlarm = async () => null; storage.setAlarm = async () => {};
  const stub = new TourEnquiriesDO({ storage }, { TOURS_OWNER_KEY: KEY, TOURS_ENVIRONMENT: "staging" });
  const call = async (method, path, b) => (await stub.fetch(new Request(`https://x.test${path}`, { method, headers: { "x-client-id": "c" }, body: b && JSON.stringify(b) }))).json();
  const save = async (plan) => (await call("GET", `/plans/${(await call("POST", "/plans", { plan })).token}`)).plan;
  const p = await save({ stopIds: city, pickupZoneId: "belfast-centre", dropoffZoneId: "bhd", dropoffNote: "Example Hotel", flightTimes: { arrival: null, departure: "21:00" }, flights: { departure: { number: "ZZ123" } }, cruise: { allAboard: "20:00", canLeaveTerminal: "x", ship: "Example Ship" } });
  assert.equal(p.dropoffZoneId, "bhd");
  assert.deepEqual(p.flightTimes, { arrival: null, departure: "21:00" });
  assert.deepEqual(p.cruise, { allAboard: "20:00", canLeaveTerminal: null });
  assert.ok(!/Example|ZZ123/.test(JSON.stringify(p)));
  assert.equal((await save({ stopIds: city, dropoffZoneId: "dublin" })).dropoffZoneId, null);
});

test("two addresses in the same area are a different finish, in the plan, the enquiry and the owner email", () => {
  assert.ok(codes(day({ dropoffZoneId: "belfast-centre", separateFinish: true })).includes("different-finish"));
  const r = record({ dropoffZoneId: "belfast-centre", separateFinish: true, dropoffNote: "Example Hotel" });
  assert.equal(r.flags.differentFinish, true);
  assert.equal(r.request.separateFinish, true);
  assert.match(buildOwnerNotification(r, {}).text, /Finish: Belfast city centre \(different from the start\)/);
  assert.equal(record({ dropoffZoneId: "belfast-centre", separateFinish: false }).flags.differentFinish, false);
  // The flag cannot be used to hide a finish in another area.
  assert.equal(record({ dropoffZoneId: "bhd", separateFinish: false }).flags.differentFinish, true);
});

test("saved plans remember same place or different address, and keep a flight time only where that end is an airport", async () => {
  const storage = fakeStorage(); storage.getAlarm = async () => null; storage.setAlarm = async () => {};
  const stub = new TourEnquiriesDO({ storage }, { TOURS_OWNER_KEY: KEY, TOURS_ENVIRONMENT: "staging" });
  const save = async (plan) => {
    const res = await stub.fetch(new Request("https://x.test/plans", { method: "POST", headers: { "x-client-id": "c" }, body: JSON.stringify({ plan: { stopIds: city, pickupZoneId: "belfast-centre", ...plan } }) }));
    return (await (await stub.fetch(new Request(`https://x.test/plans/${(await res.json()).token}`, { headers: { "x-client-id": "c" } }))).json()).plan;
  };
  assert.equal((await save({ dropoffZoneId: "belfast-centre", separateFinish: true })).separateFinish, true);
  assert.equal((await save({ dropoffZoneId: "belfast-centre", separateFinish: false })).separateFinish, false);
  assert.equal((await save({ dropoffZoneId: "belfast-centre", separateFinish: "yes please" })).separateFinish, false);
  assert.equal((await save({})).separateFinish, false);
  assert.equal((await save({ dropoffZoneId: "bhd" })).separateFinish, true);
  assert.deepEqual((await save({ dropoffZoneId: "grand-central", flightTimes: { arrival: "09:00", departure: "21:00" } })).flightTimes, { arrival: null, departure: null });
});
