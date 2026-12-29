/**
 * Smart Journey Stage 1b: owner-only routes and separate storage.
 * Isolated: in-memory storage, deterministic stand-in routes, every outside network call refused.
 *
 * Run: npx tsx scripts/check-smart-journey-stage1b.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { straightLineMiles, type SjRouteProvider } from "../shared/smart-journey-core";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { reindexTrackingJobDate, saveTrackingJob } from "../workers/addresses/src/tracking-store";
import {
  AIRPORT_ASSUMPTION_NOTE,
  AVAILABILITY_WARNING,
  handleOwnerSmartJourney,
  isOwnerSmartJourneyPath,
  SMART_JOURNEY_PREFIX,
} from "../workers/addresses/src/smart-journey-handlers";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

// No outside network: routes come from the stand-in below.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  throw new Error(`Unexpected network call ${String(input)}`);
}) as typeof fetch;

const roads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
};

const data = new Map<string, string>();
const written: string[] = [];
let recording = false;
const kv = {
  async get(key: string, type?: string) {
    const value = data.get(key);
    return value == null ? null : type === "json" ? JSON.parse(value) : value;
  },
  async put(key: string, value: string) {
    if (recording) written.push(key);
    data.set(key, value);
  },
  async delete(key: string) {
    if (recording) written.push(key);
    data.delete(key);
  },
  async list() {
    return { keys: [], list_complete: true };
  },
} as unknown as KVNamespace;

const OWNER_KEY = "isolated-owner-key-for-stage-1b-tests";
const env = { OWNER_ACCESS_KEY: OWNER_KEY, TRACKING_STORE: kv } as never;
let clock = new Date("2026-12-14T09:00:00Z");
let ids = 0;
const deps = { routes: roads, now: () => clock, newId: () => `id${++ids}` };

async function call(method: string, path: string, body?: unknown, opts: { key?: string | null; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(opts.headers ?? {}) };
  if (opts.key !== null) headers["X-Owner-Key"] = opts.key ?? OWNER_KEY;
  recording = true;
  try {
    const r = await handleOwnerSmartJourney(
      new Request(`https://worker.invalid${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
      env,
      deps,
    );
    return r as { status: number; body: Record<string, any> };
  } finally {
    recording = false;
  }
}

const DAY = "2026-12-20";
const CITY = { label: "Belfast City Hall, Belfast BT1 5GS", lat: 54.5964, lng: -5.9301 };
const NEWRY = { label: "Newry BT35", lat: 54.1751, lng: -6.3402 };
const LISBURN = { label: "Lisburn BT28", lat: 54.5162, lng: -6.058 };
const NEWTOWNABBEY = { label: "Newtownabbey BT36", lat: 54.6597, lng: -5.9064 };
const DUBLIN_AIRPORT = { airportCode: "DUB" };

/** A confirmed Dublin Airport collection at 17:30: the car drives to Dublin empty beforehand. */
const booking = (overrides: Partial<PaidBookingRecord> = {}): PaidBookingRecord =>
  ({
    paymentReference: "SJ-TEST-1",
    customerReference: "MAT-9101",
    checkoutId: "sj-checkout",
    amount: 240,
    currency: "GBP",
    amountPaidLabel: "£240.00",
    originalAmount: 240,
    amountRefunded: 0,
    customerName: "Isolated Test",
    customerEmail: "isolated@example.invalid",
    mobileNumber: "07700900000",
    tripLabel: "Airport pickup",
    pickupLabel: "Dublin Airport, Co. Dublin, Ireland",
    dropoffLabel: CITY.label,
    returnJourney: false,
    tripDate: DAY,
    tripTime: "17:30",
    passengers: 1,
    suitcases: 1,
    vehicle: "Standard Saloon (1–4 passengers)",
    journeyDistance: "101 miles",
    journeyDuration: "115 mins",
    isAirportTrip: true,
    airportCode: "DUB",
    isFromAirport: true,
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: "2026-12-10T10:00:00.000Z",
    pickupLat: 53.4264,
    pickupLng: -6.2499,
    dropoffLat: CITY.lat,
    dropoffLng: CITY.lng,
    routeDurationMinutes: 115,
    ...overrides,
  }) as unknown as PaidBookingRecord;

const trackingJob = (assignmentStatus: string, assignedDriverName: string) =>
  ({
    token: "sj-track-1",
    paymentReference: "SJ-TEST-1",
    journeyLeg: "outbound",
    tripDate: DAY,
    tripTime: "17:30",
    pickupLabel: "Dublin Airport",
    dropoffLabel: CITY.label,
    assignmentStatus,
    assignedDriverName,
    pickupAt: `${DAY}T17:30`,
    createdAt: "2026-12-10T10:00:00.000Z",
  }) as never;

/** Save a tracking job and put it in its day's index, as creating one through the dashboard does. */
async function putTrackingJob(job: never) {
  await saveTrackingJob(kv, job);
  await reindexTrackingJobDate(kv, "sj-track-1", "1900-01-01", DAY);
}

async function main() {
  // ── Owner-only ─────────────────────────────────────────────────────────────────────────────
  {
    assert.equal((await call("GET", "/owner/smart-journey/settings", undefined, { key: null })).status, 401);
    assert.equal((await call("GET", "/owner/smart-journey/settings", undefined, { key: "wrong" })).status, 401);
    assert.equal((await call("GET", "/owner/smart-journey/settings", undefined, { headers: { "X-Driver-Session": "x" } })).status, 401);
    assert.ok(isOwnerSmartJourneyPath("/owner/smart-journey/diary") && isOwnerSmartJourneyPath("/api/owner/smart-journey/journeys"));
    assert.ok(!isOwnerSmartJourneyPath("/smart-journey/diary") && !isOwnerSmartJourneyPath("/owner/smart-journey/../payments"));
    const index = readFileSync("workers/addresses/src/index.ts", "utf8");
    assert.match(index, /if \(isOwnerSmartJourneyPath\(url\.pathname\)\) \{[\s\S]{0,300}handleOwnerSmartJourney\(request,/, "wired only through the owner-checked handler");
    ok("owner-only: no key, a wrong key or a driver session → 401; only /owner/smart-journey/* routes");
  }

  // ── Settings ───────────────────────────────────────────────────────────────────────────────
  {
    const first = await call("GET", "/owner/smart-journey/settings");
    assert.equal(first.status, 200);
    assert.equal(first.body.settings.safetyMarginMinutes, 30);
    assert.equal(first.body.airportAssumption, AIRPORT_ASSUMPTION_NOTE);
    assert.match(AIRPORT_ASSUMPTION_NOTE, /planning assumptions.*not a guarantee/);
    const saved = await call("POST", "/owner/smart-journey/settings", { settings: { safetyMarginMinutes: 45, airportCollectionReadyMinutes: 40, screeningMaxSpeedMph: 10 } });
    assert.equal(saved.body.settings.safetyMarginMinutes, 45);
    assert.equal(saved.body.settings.airportCollectionReadyMinutes, 40, "the airport assumption is configurable");
    assert.equal(saved.body.settings.screeningMaxSpeedMph, 70, "clamped");
    const again = await call("GET", "/owner/smart-journey/settings");
    assert.equal(again.body.settings.safetyMarginMinutes, 45, "persisted");
    await call("POST", "/owner/smart-journey/settings", { settings: { safetyMarginMinutes: 30, airportCollectionReadyMinutes: 30 } });
    ok("settings: persistent, configurable, clamped; airport times described as planning assumptions");
  }

  // ── Manual journeys ────────────────────────────────────────────────────────────────────────
  let externalId = "";
  {
    const bad = await call("POST", "/owner/smart-journey/journeys", { kind: "external_booking", date: "2026-13-40", time: "25:00", from: {}, to: CITY });
    assert.equal(bad.status, 422);
    assert.ok(bad.body.errors.length >= 3);
    const noSource = await call("POST", "/owner/smart-journey/journeys", { kind: "external_booking", label: "OTS job", date: DAY, time: "08:00", from: LISBURN, to: CITY });
    assert.match(noSource.body.errors.join(" "), /OTS, telephone, cash or other/);
    const ext = await call("POST", "/owner/smart-journey/journeys", { kind: "external_booking", externalSource: "ots", label: "OTS job", date: DAY, time: "08:00", from: LISBURN, to: CITY });
    assert.equal(ext.status, 201);
    assert.equal(ext.body.availabilityWarning, AVAILABILITY_WARNING);
    assert.equal(ext.body.journey.confirmed, true);
    externalId = ext.body.journey.id;
    const planned = await call("POST", "/owner/smart-journey/journeys", { kind: "planned_empty", label: "Available: Belfast to Newry", date: DAY, time: "11:00", from: CITY, to: NEWRY });
    assert.equal(planned.status, 201);
    assert.equal(planned.body.availabilityWarning, undefined, "no availability warning for an empty drive made available");
    const school = await call("POST", "/owner/smart-journey/journeys", {
      kind: "school_run", date: "2026-12-14", time: "08:15", from: NEWTOWNABBEY, to: CITY,
      recurrence: { weekdays: [1, 2, 3, 4, 5], until: "2026-12-25", skipDates: ["2026-12-16"] },
    });
    assert.equal(school.status, 201);
    assert.equal(school.body.journey.label, "School run");
    const noEnd = await call("POST", "/owner/smart-journey/journeys", { kind: "personal", label: "Dentist", date: DAY, time: "13:00", from: LISBURN, to: LISBURN });
    assert.equal(noEnd.status, 422, "a personal commitment needs the time you're free again");
    assert.match(noEnd.body.errors.join(" "), /free again/);
    const personal = await call("POST", "/owner/smart-journey/journeys", { kind: "personal", label: "Dentist", date: DAY, time: "13:00", endTime: "14:30", from: LISBURN, to: LISBURN });
    assert.equal(personal.status, 201);
    assert.equal(personal.body.journey.endTime, "14:30");
    const tooLong = await call("POST", "/owner/smart-journey/journeys", { kind: "school_run", date: "2026-12-14", time: "08:15", from: NEWTOWNABBEY, to: CITY, recurrence: { weekdays: [1], until: "2028-01-01" } });
    assert.match(tooLong.body.errors.join(" "), /up to a year/);
    const list = await call("GET", "/owner/smart-journey/journeys");
    assert.equal(list.body.journeys.length, 4);
    // Edit keeps the id; a stale version is refused; unknown id → 404.
    const edited = await call("PUT", "/owner/smart-journey/journeys", { id: externalId, kind: "external_booking", externalSource: "telephone", label: "Phone job", date: DAY, time: "08:30", from: LISBURN, to: CITY, ifVersion: list.body.version });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.journey.id, externalId);
    assert.equal(edited.body.journey.time, "08:30");
    const stale = await call("PUT", "/owner/smart-journey/journeys", { id: externalId, kind: "external_booking", externalSource: "telephone", label: "x", date: DAY, time: "09:00", from: LISBURN, to: CITY, ifVersion: list.body.version });
    assert.equal(stale.status, 409);
    assert.equal((await call("PUT", "/owner/smart-journey/journeys", { id: "nope", kind: "personal", date: DAY, time: "09:00", from: LISBURN, to: LISBURN })).status, 404);
    // Delete is permanent and only removes that journey.
    const del = await call("DELETE", `/owner/smart-journey/journeys?id=${personal.body.journey.id}`);
    assert.equal(del.status, 200);
    assert.equal((await call("GET", "/owner/smart-journey/journeys")).body.journeys.length, 3);
    ok("manual journeys: create, edit (id kept), delete; validation; external source required; availability warning; stale saves refused");
  }

  // ── Diary: website bookings + manual journeys, recurring dates, other drivers ──────────────
  {
    await savePaidBookingRecord(kv, booking());
    const d = await call("GET", `/owner/smart-journey/diary?from=${DAY}&to=${DAY}`);
    assert.equal(d.status, 200);
    const ids = d.body.segments.filter((s: any) => s.type === "commitment").map((s: any) => s.commitment.id);
    assert.ok(ids.includes("SJ-TEST-1"), "the website booking is on the diary");
    assert.ok(ids.includes(`manual:${externalId}`), "the external booking is on the diary");
    assert.ok(!ids.some((x: string) => x.includes("@2026-12-20")), "no school run on a Sunday");
    assert.ok(d.body.segments.some((s: any) => s.type === "empty" && s.movement.kind === "planned_empty"), "the planned empty drive is shown");
    assert.match(d.body.labels, /planned.*estimates.*none are verified actual figures/);
    assert.equal(d.body.airportAssumption, AIRPORT_ASSUMPTION_NOTE);
    const week = await call("GET", "/owner/smart-journey/diary?from=2026-12-14&to=2026-12-18");
    const schoolDays = week.body.segments.filter((s: any) => s.type === "commitment" && s.commitment.kind === "school_run").map((s: any) => s.day);
    assert.deepEqual(schoolDays, ["2026-12-14", "2026-12-15", "2026-12-17", "2026-12-18"], "weekdays, skipping the 16th");
    assert.equal((await call("GET", "/owner/smart-journey/diary?from=2026-12-01&to=2027-01-15")).status, 400, "31 days at most");
    ok("diary: website bookings and manual journeys together; recurring school run on weekdays with a skipped date");
  }

  // ── Movement overrides ─────────────────────────────────────────────────────────────────────
  {
    const set = await call("POST", "/owner/smart-journey/choices", { afterId: `manual:${externalId}`, beforeId: "SJ-TEST-1", choice: "stay" });
    assert.equal(set.status, 200);
    assert.equal(set.body.key, `manual:${externalId}>SJ-TEST-1`);
    const bad = await call("POST", "/owner/smart-journey/choices", { afterId: "a", beforeId: "b", choice: "fly" });
    assert.equal(bad.status, 422);
    const repo = await call("POST", "/owner/smart-journey/choices", { afterId: "a", beforeId: "b", choice: "reposition", place: {} });
    assert.equal(repo.status, 422);
    const listed = await call("GET", "/owner/smart-journey/choices");
    assert.ok(listed.body.choices[`manual:${externalId}>SJ-TEST-1`]);
    const cleared = await call("DELETE", `/owner/smart-journey/choices?key=${encodeURIComponent(`manual:${externalId}>SJ-TEST-1`)}`);
    assert.equal(cleared.status, 200);
    ok("movement overrides: set (return home, remain, continue directly, reposition), list, clear; invalid refused");
  }

  // ── Check an enquiry (read-only) ───────────────────────────────────────────────────────────
  {
    const before = data.size;
    const r = await call("POST", "/owner/smart-journey/check", { from: NEWRY, to: DUBLIN_AIRPORT, date: DAY, time: "14:30", type: "airport_dropoff" });
    assert.equal(r.status, 200);
    assert.ok(r.body.result.matches.some((m: any) => m.rating !== "no_fit"));
    assert.equal(data.size, before, "checking saves nothing");
    const roi = await call("POST", "/owner/smart-journey/check", { from: { label: "Dundalk, Co. Louth", lat: 54.009, lng: -6.4049 }, to: { label: "Drogheda, Co. Louth", lat: 53.7179, lng: -6.3561 }, date: DAY, time: "12:00", type: "standard" });
    assert.match(roi.body.result.enquiryBlockedReason, /licensing/);
    const wrongType = await call("POST", "/owner/smart-journey/check", { from: NEWRY, to: CITY, date: DAY, time: "12:00", type: "airport_collection" });
    assert.equal(wrongType.status, 422);
    ok("check an enquiry: read-only; Republic-only refused; airport types validated");
  }

  // ── Saved opportunities: reassessed when the source changes ────────────────────────────────
  {
    const save = await call("POST", "/owner/smart-journey/opportunities", { label: "Newry → DUB, Sunday afternoon", from: NEWRY, to: DUBLIN_AIRPORT, date: DAY, time: "14:30", type: "airport_dropoff" });
    assert.equal(save.status, 201);
    const opp = save.body.opportunity;
    assert.ok(opp.assessment);
    assert.ok(opp.assessment.sources.some((s: any) => s.id === "SJ-TEST-1"), "it rests on the Dublin collection");
    const id = opp.id;
    const get = async () => (await call("GET", "/owner/smart-journey/opportunities")).body.opportunities.find((o: any) => o.id === id);

    assert.equal((await get()).state, "valid");

    // Rescheduled: the collection moves to 21:30 — the old 14:30 fit is re-checked.
    await savePaidBookingRecord(kv, booking({ tripTime: "21:30" }), { previousTripDate: DAY });
    const moved = await get();
    assert.notEqual(moved.state, "valid");
    assert.match(moved.changes.join(" "), /Website booking MAT-9101 has been rescheduled \(now 2026-12-20 21:30\)/);
    if (moved.state === "changed") assert.ok(moved.current, "re-checked figures replace the old ones");
    else assert.equal(moved.current, null);
    await savePaidBookingRecord(kv, booking(), { previousTripDate: DAY });
    assert.equal((await get()).state, "valid", "back as it was");

    // Reassigned to another driver.
    await putTrackingJob(trackingJob("accepted", "Driver 2"));
    const reassigned = await get();
    assert.notEqual(reassigned.state, "valid");
    assert.match(reassigned.changes.join(" "), /reassigned to another driver/);
    await putTrackingJob(trackingJob("unassigned", ""));
    assert.equal((await get()).state, "valid");

    // Cancelled: never shown as a valid match.
    await savePaidBookingRecord(kv, booking({ status: "cancelled", operationalStatus: "cancelled" } as never), { previousTripDate: DAY });
    const cancelled = await get();
    assert.notEqual(cancelled.state, "valid");
    assert.match(cancelled.changes.join(" "), /cancelled or removed/);
    assert.ok(cancelled.state === "no_longer_valid" || cancelled.current?.sources.every((s: any) => s.id !== "SJ-TEST-1"), "never presented on the cancelled booking");
    await savePaidBookingRecord(kv, booking(), { previousTripDate: DAY });

    // Archive and restore; past dates are archived automatically, never deleted.
    const archived = await call("PATCH", "/owner/smart-journey/opportunities", { id, action: "archive" });
    assert.equal(archived.body.opportunity.status, "archived");
    assert.equal((await call("GET", "/owner/smart-journey/opportunities")).body.opportunities.length, 0, "archived ones hidden by default");
    assert.equal((await call("GET", "/owner/smart-journey/opportunities?include=archived")).body.opportunities.length, 1, "but kept");
    assert.equal((await call("PATCH", "/owner/smart-journey/opportunities", { id, action: "restore" })).body.opportunity.status, "saved");
    clock = new Date("2026-12-22T09:00:00Z");
    const after = await call("GET", "/owner/smart-journey/opportunities?include=archived");
    assert.equal(after.body.opportunities.length, 1, "never deleted");
    assert.equal(after.body.opportunities[0].status, "archived");
    assert.equal(after.body.opportunities[0].archivedReason, "date_passed");
    assert.equal((await call("PATCH", "/owner/smart-journey/opportunities", { id, action: "restore" })).status, 409, "a past one stays archived");
    clock = new Date("2026-12-14T09:00:00Z");
    ok("saved opportunities: re-checked when the source booking is rescheduled, reassigned or cancelled; archived not deleted");
  }

  // ── Provisional sources ────────────────────────────────────────────────────────────────────
  {
    const unconfirmed = await call("POST", "/owner/smart-journey/journeys", {
      kind: "external_booking", externalSource: "ots", confirmed: false, label: "OTS job not yet confirmed",
      date: "2026-12-21", time: "17:30", from: DUBLIN_AIRPORT, to: CITY,
    });
    assert.equal(unconfirmed.body.journey.confirmed, false);
    const d = await call("GET", "/owner/smart-journey/diary?from=2026-12-21&to=2026-12-21");
    const drive = d.body.segments.find((s: any) => s.type === "empty" && s.movement.nextId === `manual:${unconfirmed.body.journey.id}`);
    assert.ok(drive && drive.movement.provisional && drive.movement.discountEligible === false);
    const r = await call("POST", "/owner/smart-journey/check", { from: NEWRY, to: DUBLIN_AIRPORT, date: "2026-12-21", time: "14:30", type: "airport_dropoff" });
    const m = r.body.result.matches.find((x: any) => x.rating !== "no_fit");
    assert.ok(m && m.provisional === true && m.discountEligible === false && m.rating === "possible");
    ok("unconfirmed external bookings make nearby drives provisional: planning only, never discount-eligible");
  }

  // ── Separate storage; nothing else touched ─────────────────────────────────────────────────
  {
    const smartJourneyWrites = written.filter((k) => !k.startsWith(SMART_JOURNEY_PREFIX));
    assert.deepEqual(smartJourneyWrites, [], "every key the routes wrote starts with smart-journey:");
    const src = readFileSync("workers/addresses/src/smart-journey-handlers.ts", "utf8");
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(imports, [
      "../shared/manual-journeys-store", // the owner's journeys document rules (kept in the ledger since 18 Dec 2026)
      "../shared/paid-booking-record", // PRIMARY_DRIVER_LABEL only
      "../shared/smart-availability", // reading blocked times only
      "../shared/smart-conflict", // turning bookings into journey legs (read-only)
      "../shared/smart-journey-core",
      "../shared/smart-journey-diary",
      "../shared/smart-journey-match",
      "../shared/smart-journey-onward", // onward matching for the owner's preview: pure rules, no storage or network
      "../shared/smart-journey-pricing", // Stage 2b: owner-only pricing settings and preview
      "../shared/smart-journey-records",
      "../shared/upcoming-jobs", // test-booking filter
      "./booking-settings-store", // read
      "./driver-auth", // owner check
      "./main-quote-pricing", // Stage 2b preview: reads the normal website fare (never changes it)
      "./operating-base",
      "./paid-booking-store", // read
      "./resolve-route-metrics", // Stage 2c: the isolated-staging road-route flag only (read)
      "./short-notice-store", // read
      "./smart-ops-store", // read
      "./tracking-store", // read
    ].sort(), "only reading helpers and the Stage 2b owner pricing are imported: no payment, message, booking, Empty Run or Smart Return code");
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const call of ["savePaidBookingRecord", "saveTrackingJob", "saveBookingSettings", "saveSmartOpsState", "delete(", "fetch("]) {
      assert.ok(!code.includes(call), `the routes never call ${call}`);
    }
    assert.ok([...code.matchAll(/store\.put\(([^,]+),/g)].every((m) => /^SJ_[A-Z_]+_KEY$|^key$/.test(m[1].trim())), "every write is to a smart-journey: key");
    ok("separate storage: the routes write only smart-journey: keys and never touch bookings, payments, messages, availability or Empty Run");
  }

  console.log(`\nAll ${passed} Smart Journey Stage 1b checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
