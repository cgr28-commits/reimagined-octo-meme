/**
 * Journey times for reservations (owner decision, 16 Dec 2026): no booking may be under-protected
 * because its road time is missing. Fictional bookings; no network.
 *   npx tsx scripts/check-journey-durations.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { occupancyClaimsForBooking, OCCUPANCY_DEFAULTS } from "../shared/booking-occupancy";
import { manualClaimWindow } from "../workers/addresses/src/booking-reservations-wiring";
import { returnLegFieldsIfMissing, routeFieldsAfterAddressChange, routeFieldsForUnmeasuredBooking, type Measure } from "../workers/addresses/src/route-remeasure";
import { compareBookingsWithLedger } from "../workers/addresses/src/smart-journey-self-check";
import { handleJourneyDurationPreview } from "../workers/addresses/src/journey-duration-preview";

let n = 0;
const ok = (m: string) => {
  n++;
  console.log(`OK  ${m}`);
};
const DAY = "2027-05-21";
const booking = (ref: string, extra: Record<string, unknown> = {}) => ({
  paymentReference: ref,
  tripDate: DAY,
  tripTime: "20:30",
  pickupLabel: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK",
  dropoffLabel: "Lisburn BT27, UK",
  vehicle: "Standard Saloon (1–4 passengers)",
  status: "confirmed",
  ...extra,
});
const len = (c: { startMs: number; endMs: number }) => (c.endMs - c.startMs) / 60_000;
const S = OCCUPANCY_DEFAULTS;

async function main() {
  // ── Reservation journey time ─────────────────────────────────────────────────────────────────
  {
    const [c] = occupancyClaimsForBooking(booking("R-STORED", { routeDurationMinutes: 23.3 }) as never, { reference: "R-STORED" });
    assert.equal(c.durationSource, "stored");
    assert.equal(c.journeyMinutes, 23);
    assert.equal(len(c), S.safetyMarginMinutes + 23 + S.safetyMarginMinutes);
    const [t] = occupancyClaimsForBooking(booking("R-TEXT", { journeyDuration: "1 hr 58 mins" }) as never, { reference: "R-TEXT" });
    assert.equal(t.durationSource, "stored");
    assert.equal(t.journeyMinutes, 118, "a stored text duration counts as stored");
    ok("a stored road time (number or text) is used as is, with the 30-minute margins either side");
  }
  {
    // A long journey with coordinates but no stored time: the old rule gave it 60 minutes.
    const long = booking("R-LONG", { pickupLabel: "Belfast City Hall", dropoffLabel: "Strand Road, Derry", pickupLat: 54.5966, pickupLng: -5.9301, dropoffLat: 54.9966, dropoffLng: -7.3086 });
    const [c] = occupancyClaimsForBooking(long as never, { reference: "R-LONG" });
    assert.equal(c.durationSource, "estimated");
    assert.ok(c.journeyMinutes >= 100, `a Belfast–Derry journey is never given ~60 minutes (got ${c.journeyMinutes})`);
    const short = booking("R-SHORT", { pickupLat: 54.5966, pickupLng: -5.9301, dropoffLat: 54.5162, dropoffLng: -6.058 });
    const [d] = occupancyClaimsForBooking(short as never, { reference: "R-SHORT" });
    assert.equal(d.durationSource, "estimated");
    assert.ok(d.journeyMinutes >= S.minimumEstimatedMinutes && d.journeyMinutes < 60, `short local journey estimate ${d.journeyMinutes}`);
    ok(`no stored time: a cautious road estimate (Belfast–Derry ${c.journeyMinutes} min, Belfast–Lisburn ${d.journeyMinutes} min), never a flat 60`);
  }
  {
    const [c] = occupancyClaimsForBooking(booking("R-NOWHERE", { pickupLabel: "Somewhere unknown", dropoffLabel: "Elsewhere unknown" }) as never, { reference: "R-NOWHERE" });
    assert.equal(c.durationSource, "unknown");
    assert.equal(c.journeyMinutes, S.unknownJourneyMinutes);
    const [d] = occupancyClaimsForBooking(booking("R-NOWHERE-DUB", { pickupLabel: "Somewhere unknown", dropoffLabel: "Dublin city centre" }) as never, { reference: "R-NOWHERE-DUB" });
    assert.equal(d.journeyMinutes, S.unknownLongJourneyMinutes, "long-distance route that can't be placed: 4 hours");
    ok("route can't be placed: a generous fixed allowance (2 hours; 4 for long-distance), flagged as unknown");
  }
  {
    const [c] = occupancyClaimsForBooking(booking("R-AIR", { routeDurationMinutes: 40, isFromAirport: true, airportCode: "BFS", pickupLabel: "Belfast International Airport" }) as never, { reference: "R-AIR" });
    assert.equal(len(c), S.safetyMarginMinutes + S.airportWaitMinutes + 40 + S.safetyMarginMinutes);
    const ret = occupancyClaimsForBooking(booking("R-RET", { routeDurationMinutes: 35, returnJourney: true, returnDate: "2027-05-28", returnTime: "09:00" }) as never, { reference: "R-RET" });
    // The return reuses the outbound's time but was never measured itself: an estimate, never "stored".
    assert.deepEqual(ret.map((r) => [r.leg, r.durationSource]), [["outbound", "stored"], ["return", "estimated"]]);
    assert.equal(ret[0].journeyMinutes, 35);
    assert.ok(ret[1].journeyMinutes >= 35, "the reused outbound time is a floor; a longer cautious estimate wins");
    // A return measured on its own route (different roads), collected at the airport: its own time plus the wait.
    const own = occupancyClaimsForBooking(
      booking("R-OWN", { routeDurationMinutes: 35, returnRouteDurationMinutes: 52, returnJourney: true, returnDate: "2027-05-28", returnTime: "09:00", pickupLabel: "Lisburn BT27, UK", dropoffLabel: "Belfast International Airport", airportCode: "BFS" }) as never,
      { reference: "R-OWN" },
    );
    assert.deepEqual(own.map((r) => [r.leg, r.journeyMinutes]), [["outbound", 35], ["return", 52]]);
    assert.equal(len(own[1]), 30 + 60 + 52 + 30, "return from the airport: margins + 60 minutes' waiting + its own road time");
    assert.equal(len(own[0]), 30 + 35 + 30, "outbound to the airport: no waiting");
    ok("airport collections keep their 60 minutes' waiting; a return uses its own measured road time, otherwise the outbound's flagged as an estimate");
  }

  // ── Owner-entered journeys ───────────────────────────────────────────────────────────────────
  {
    const start = Date.parse("2027-05-21T19:30:00Z");
    const place = (label: string, lat: number, lng: number, airportCode: string | null = null) => ({ label, point: { lat, lng }, airportCode });
    const base = { id: "m1", kind: "own_job", date: "2027-05-21", time: "20:30", from: place("Belfast", 54.5966, -5.9301), to: place("Derry", 54.9966, -7.3086), status: "confirmed" } as never;
    const held = manualClaimWindow({ ...(base as object), durationMinutes: 300 } as never, start);
    assert.deepEqual([held.fromMs, held.endMs, held.durationSource], [start, start + 300 * 60_000, "stored"], "an owner end time is kept exactly");
    const est = manualClaimWindow(base, start);
    assert.equal(est.durationSource, "estimated");
    assert.ok(est.journeyMinutes >= 100, `owner journey Belfast–Derry estimated ${est.journeyMinutes}`);
    assert.equal(est.fromMs, start - 30 * 60_000);
    assert.equal(est.endMs, start + (est.journeyMinutes + 30) * 60_000);
    const coll = manualClaimWindow({ ...(base as object), drivingMinutes: 25, airport: { code: "BFS", role: "collection" } } as never, start);
    assert.equal((coll.endMs - coll.fromMs) / 60_000, 30 + 60 + 25 + 30, "owner airport collection: margins + 60 waiting + drive");
    ok("owner-entered journeys: their end time kept exactly; otherwise the same margins, waiting and estimate as bookings (no flat 60)");
  }

  // ── Re-measuring after address changes, and at payment ───────────────────────────────────────
  {
    let calls = 0;
    const okMeasure = (async () => (calls++, { ok: true, metrics: { durationMinutes: 47.26, distanceKm: 60.1 }, pickup: { lat: 1, lng: 2 }, dropoff: { lat: 3, lng: 4 } })) as unknown as Measure;
    const failMeasure = (async () => (calls++, { ok: false, reason: "route_failed" })) as unknown as Measure;
    const existing = { pickupLabel: "A street", dropoffLabel: "B street", pickupPlaceId: "p1", dropoffPlaceId: "p2" };
    assert.deepEqual(await routeFieldsAfterAddressChange({}, existing, {}, okMeasure), {}, "date/time-only change: nothing");
    assert.deepEqual(await routeFieldsAfterAddressChange({}, existing, { pickupLabel: "A street" }, okMeasure), {}, "same address: nothing");
    assert.equal(calls, 0);
    const changed = await routeFieldsAfterAddressChange({}, existing, { dropoffLabel: "C street" }, okMeasure);
    assert.equal(changed.routeDurationMinutes, 47.3);
    assert.equal(changed.dropoffLat, 3);
    const failed = await routeFieldsAfterAddressChange({}, existing, { pickupLabel: "D street" }, failMeasure);
    assert.equal(failed.routeDurationMinutes, null, "a failed measurement clears the old time rather than keeping it");
    assert.equal(failed.journeyDuration, "");
    assert.equal(failed.pickupLat, null);
    assert.ok(!("dropoffLat" in failed), "the unchanged end keeps its coordinates");
    const atPayment = await routeFieldsForUnmeasuredBooking({}, existing, okMeasure);
    assert.equal(atPayment.routeDurationMinutes, 47.3);
    // Each leg measured on its own route: the return is measured reversed.
    const seen: string[] = [];
    const directional = (async (o: { pickupAddress: string; dropoffAddress: string }) => {
      seen.push(`${o.pickupAddress}>${o.dropoffAddress}`);
      return { ok: true, metrics: { durationMinutes: o.pickupAddress === "A street" ? 30 : 44, distanceKm: 20 } };
    }) as unknown as Measure;
    const both = await routeFieldsForUnmeasuredBooking({}, { ...existing, returnJourney: true }, directional);
    assert.deepEqual(seen, ["A street>B street", "B street>A street"]);
    assert.deepEqual([both.routeDurationMinutes, both.returnRouteDurationMinutes], [30, 44]);
    const both2 = await routeFieldsAfterAddressChange({}, { ...existing, returnJourney: true }, { dropoffLabel: "C street" }, directional);
    assert.deepEqual([both2.routeDurationMinutes, both2.returnRouteDurationMinutes], [30, 44]);
    assert.deepEqual(await routeFieldsForUnmeasuredBooking({}, existing, failMeasure), {});
    ok("an address change re-measures the road time (or clears it if that fails); a booking paid without one is measured at payment");
  }

  // ── Self-check flags estimated times ─────────────────────────────────────────────────────────
  {
    const now = Date.parse("2027-05-01T12:00:00Z");
    const b = booking("PAY-ESTD-0001", { pickupLat: 54.5966, pickupLng: -5.9301, dropoffLat: 54.9966, dropoffLng: -7.3086 });
    const [c] = occupancyClaimsForBooking(b as never, { reference: b.paymentReference });
    const entry = { id: "e1", kind: "booking", stage: "confirmed", driver: c.driver, vehicle: c.vehicle, startMs: c.startMs, endMs: c.endMs, opportunityId: null, sourceRefs: [], idempotencyKey: "k", checkoutId: null, paymentReference: b.paymentReference, requestReference: null, payableUntilMs: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, conflict: null, history: [], live: true };
    const report = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [b] as never, ledger: [entry] as never, acceptedDrivers: new Map() });
    assert.deepEqual(report.issues.map((i) => i.type), ["estimated_duration"]);
    assert.match(report.issues[0].detail, new RegExp(`estimated road time is ${c.journeyMinutes} min; the reservation covers ${c.journeyMinutes} min of driving\\.`));
    assert.equal(report.issues[0].shortfallMinutes, undefined);

    // Regression (review of c3b24a5): an UNCHANGED old 60-minute reservation and a longer estimate. The report
    // must state what the reservation actually covers and the shortfall, never that the estimate protects it.
    const old = { ...entry, endMs: c.startMs + (30 + 60 + 30) * 60_000 };
    const r2 = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [b] as never, ledger: [old] as never, acceptedDrivers: new Map() });
    assert.deepEqual(r2.issues.map((i) => i.type).sort(), ["estimated_duration", "stale_time"]);
    const est = r2.issues.find((i) => i.type === "estimated_duration")!;
    assert.equal(est.actualMinutes, 60);
    assert.equal(est.proposedMinutes, c.journeyMinutes);
    assert.equal(est.shortfallMinutes, c.journeyMinutes - 60);
    assert.match(est.detail, new RegExp(`actually covers 60 min of driving: SHORT BY ${c.journeyMinutes - 60} min`));
    assert.doesNotMatch(est.detail, /protected by/, "never claims the estimate already protects it");
    // The same booking with no reservation at all.
    const r4 = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [b] as never, ledger: [] as never, acceptedDrivers: new Map() });
    assert.match(r4.issues.find((i) => i.type === "estimated_duration")!.detail, /no reservation holds it/);
    const stored = booking("PAY-STRD-0001", { routeDurationMinutes: 118 });
    const [sc] = occupancyClaimsForBooking(stored as never, { reference: stored.paymentReference });
    const r3 = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [stored] as never, ledger: [{ ...entry, paymentReference: stored.paymentReference, startMs: sc.startMs, endMs: sc.endMs }] as never, acceptedDrivers: new Map() });
    assert.equal(r3.ok, true);
    ok("self-check: actual versus proposed minutes for estimated journeys; an unchanged old 60-minute reservation shows its shortfall");

    // Owner journeys with an estimate are flagged too, with what the ledger actually holds.
    const mStart = c.startMs + 30 * 60_000;
    const manual = [{ id: "own-1", kind: "own_job", startMs: mStart, fromMs: mStart - 30 * 60_000, endMs: mStart + 170 * 60_000, journeyMinutes: 140, durationSource: "estimated" }];
    const oldManual = { ...entry, id: "m-old", paymentReference: null, idempotencyKey: `manual:own-1:${mStart}:${mStart + 60 * 60_000}`, startMs: mStart, endMs: mStart + 60 * 60_000 };
    const r5 = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [] as never, ledger: [oldManual] as never, acceptedDrivers: new Map(), manual });
    const mi = r5.issues.find((i) => i.type === "estimated_duration")!;
    assert.equal(mi.ref, "owner own job");
    assert.equal(mi.actualMinutes, 60);
    assert.equal(mi.proposedMinutes, 200);
    assert.equal(mi.shortfallMinutes, 140);
    assert.match(mi.detail, /actually holds 60 min: SHORT BY 140 min/);
    const withEnd = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [] as never, ledger: [] as never, acceptedDrivers: new Map(), manual: [{ ...manual[0], durationSource: "stored" }] });
    assert.ok(!withEnd.issues.some((i) => i.type === "estimated_duration"), "an owner journey with an end time is not flagged");
    ok("owner journeys using an estimate are flagged with actual versus proposed and the shortfall; those with an end time are not");
  }

  // ── Preview end to end (fictional bookings in memory, fake ledger) ───────────────────────────
  {
    const data = new Map<string, string>();
    const kv = {
      async get(k: string, t?: string) { const v = data.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
      async put(k: string, v: string) { data.set(k, v); },
      async delete(k: string) { data.delete(k); },
      async list(o: { prefix?: string }) { return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace;
    const { savePaidBookingRecord } = await import("../workers/addresses/src/paid-booking-store");
    const ymd = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + d * 86_400_000));
    const out = ymd(20), back = ymd(27);
    const rec = (ref: string, extra: Record<string, unknown>) => ({ paymentReference: ref, checkoutId: `cs_${ref}`, amount: 100, currency: "GBP", status: "confirmed", tripDate: out, tripTime: "10:00", pickupLabel: "Lisburn BT27, UK", dropoffLabel: "Belfast International Airport", airportCode: "BFS", passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", customerName: "Test", customerEmail: "test@example.com", createdAt: new Date().toISOString(), ...extra });
    await savePaidBookingRecord(kv, rec("PREVIEW-RET-0001", { returnJourney: true, returnDate: back, returnTime: "18:00" }) as never);
    await savePaidBookingRecord(kv, rec("PREVIEW-STO-0002", { routeDurationMinutes: 25 }) as never);
    const now = Date.now();
    const claims = occupancyClaimsForBooking(rec("PREVIEW-RET-0001", { returnJourney: true, returnDate: back, returnTime: "18:00" }) as never, { reference: "PREVIEW-RET-0001" });
    const [o, r] = claims;
    // Ledger: the outbound holds the OLD flat 60 minutes; the return has the estimate.
    const ledger = [
      { id: "l1", stage: "confirmed", paymentReference: "PREVIEW-RET-0001", idempotencyKey: "a", startMs: o.startMs, endMs: o.startMs + (30 + 60 + 30) * 60_000 },
      { id: "l2", stage: "confirmed", paymentReference: "PREVIEW-RET-0001", idempotencyKey: "b", startMs: r.startMs, endMs: r.endMs },
    ];
    const ns = { idFromName: () => "x", get: () => ({ fetch: async () => Response.json({ reservations: ledger, invalidSources: [], driverVersions: {} }) }) };
    const measured: string[] = [];
    const measure = (async (q: { pickupAddress: string; dropoffAddress: string }) => {
      measured.push(`${q.pickupAddress}>${q.dropoffAddress}`);
      return { ok: true, metrics: { durationMinutes: q.pickupAddress.startsWith("Lisburn") ? 26 : 41, distanceKm: 30 } };
    }) as unknown as Measure;
    const env = { TRACKING_STORE: kv, BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow", OWNER_ACCESS_KEY: "owner-test-key" };
    const writesBefore = data.size;
    const res = await handleJourneyDurationPreview(new Request("https://x/owner/smart-journey/durations", { headers: { "X-Owner-Key": "owner-test-key" } }), env as never, { now: () => new Date(now), measureRoute: measure });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const body = res.body as { readOnly: boolean; rows: Array<Record<string, unknown>>; summary: Record<string, number> };
    assert.equal(body.readOnly, true);
    assert.equal(data.size, writesBefore, "the preview wrote nothing");
    assert.deepEqual(measured, ["Lisburn BT27, UK>Belfast International Airport", "Belfast International Airport>Lisburn BT27, UK"], "each leg measured on its own route, once");
    const outRow = body.rows.find((x) => String(x.ref).endsWith("RET-0001") && x.leg === "outbound")!;
    const retRow = body.rows.find((x) => String(x.ref).endsWith("RET-0001") && x.leg === "return")!;
    assert.deepEqual([outRow.measuredMinutes, outRow.measuredFrom, outRow.reservedJourneyMinutes, outRow.proposedJourneyMinutes], [26, "this_leg", 60, 26]);
    assert.equal(outRow.verdict, "over_protected");
    assert.deepEqual([retRow.measuredMinutes, retRow.measuredFrom, retRow.proposedJourneyMinutes], [41, "this_leg", 41]);
    assert.equal(retRow.airportCollection, true, "the return is collected at the airport");
    assert.equal(retRow.reservedJourneyMinutes, r.journeyMinutes, "actual = the estimate the ledger holds (waiting excluded)");
    assert.equal(retRow.shortfallMinutes, Math.max(0, 41 - r.journeyMinutes));
    const sto = body.rows.find((x) => String(x.ref).endsWith("STO-0002"))!;
    assert.deepEqual([sto.source, sto.measuredMinutes, sto.verdict], ["stored", null, "no_reservation"]);
    // If the return can't be measured on its own, it is clearly marked as the outbound reversed.
    const oneWay = (async (q: { pickupAddress: string }) => (q.pickupAddress.startsWith("Lisburn") ? { ok: true, metrics: { durationMinutes: 26, distanceKm: 30 } } : { ok: false, reason: "x" })) as unknown as Measure;
    const res2 = await handleJourneyDurationPreview(new Request("https://x/owner/smart-journey/durations", { headers: { "X-Owner-Key": "owner-test-key" } }), env as never, { now: () => new Date(now), measureRoute: oneWay });
    const ret2 = (res2.body as { rows: Array<Record<string, unknown>> }).rows.find((x) => String(x.ref).endsWith("RET-0001") && x.leg === "return")!;
    assert.deepEqual([ret2.measuredMinutes, ret2.measuredFrom], [26, "outbound_reversed"]);
    ok("preview: each leg measured independently (return marked if it falls back to the outbound reversed); actual versus proposed with the shortfall; airport waiting kept; nothing written");
  }

  // ── Stored 25-minute outbound, return never measured (review of 42b9b99) ──────────────────────
  {
    const data = new Map<string, string>();
    const kv = {
      async get(k: string, t?: string) { const v = data.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
      async put(k: string, v: string) { data.set(k, v); },
      async delete(k: string) { data.delete(k); },
      async list(o: { prefix?: string }) { return { keys: [...data.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }; },
    } as unknown as KVNamespace;
    const { savePaidBookingRecord } = await import("../workers/addresses/src/paid-booking-store");
    const ymd = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + d * 86_400_000));
    // Fictional: Lisburn → Belfast International stored at 25 min; the return (from the airport) has different roads, 50 min.
    const rec = { paymentReference: "RETURN-25-50-0003", checkoutId: "cs_ret2550", amount: 100, currency: "GBP", status: "confirmed", tripDate: ymd(21), tripTime: "08:00", returnJourney: true, returnDate: ymd(28), returnTime: "19:00", pickupLabel: "Lisburn BT27, UK", dropoffLabel: "Belfast International Airport", airportCode: "BFS", routeDurationMinutes: 25, passengers: 2, suitcases: 2, vehicle: "Standard Saloon (1–4 passengers)", customerName: "Test", customerEmail: "test@example.com", createdAt: new Date().toISOString() };
    await savePaidBookingRecord(kv, rec as never);
    const claims = occupancyClaimsForBooking(rec as never, { reference: rec.paymentReference });
    const [o, r] = claims;
    assert.deepEqual([o.durationSource, o.journeyMinutes, r.durationSource], ["stored", 25, "estimated"], "the return is never labelled stored");

    // 1) At payment: the outbound is kept, the return leg alone is measured (reversed).
    const calls: string[] = [];
    const m50 = (async (q: { pickupAddress: string; dropoffAddress: string }) => { calls.push(`${q.pickupAddress}>${q.dropoffAddress}`); return { ok: true, metrics: { durationMinutes: q.pickupAddress.startsWith("Belfast International") ? 50 : 25, distanceKm: 30 } }; }) as unknown as Measure;
    const back = await returnLegFieldsIfMissing({}, rec as never, m50);
    assert.deepEqual(back, { returnRouteDurationMinutes: 50 });
    assert.deepEqual(calls, ["Belfast International Airport>Lisburn BT27, UK"], "only the return is measured; the verified outbound is untouched");
    const measuredClaims = occupancyClaimsForBooking({ ...rec, ...back } as never, { reference: rec.paymentReference });
    assert.deepEqual(measuredClaims.map((c) => [c.leg, c.journeyMinutes, c.durationSource]), [["outbound", 25, "stored"], ["return", 50, "stored"]]);
    assert.equal(len(measuredClaims[1]), 30 + 60 + 50 + 30, "airport collection: margins + 60 waiting + its own 50 minutes");
    assert.deepEqual(await returnLegFieldsIfMissing({}, { ...rec, returnRouteDurationMinutes: 50 } as never, m50), {}, "never re-measured once it has its own time");
    const failing = (async () => ({ ok: false, reason: "x" })) as unknown as Measure;
    assert.deepEqual(await returnLegFieldsIfMissing({}, rec as never, failing), {}, "a failed reverse lookup saves nothing, so the return stays an estimate");
    const save = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
    assert.match(save, /} else \{\s*\/\/ Outbound road time already known[\s\S]{0,200}returnLegFieldsIfMissing\(input\.env as never, input\.booking as never\)/, "payment measures the missing return even when the outbound is known");

    // 2) An EXISTING short reservation: the return holds only 25 minutes of driving (the old reused time).
    const shortReturn = { id: "r-short", kind: "booking", driver: "owner", stage: "confirmed", paymentReference: rec.paymentReference, idempotencyKey: "rs", startMs: r.startMs, endMs: r.startMs + (30 + 60 + 25 + 30) * 60_000 };
    const outEntry = { id: "o-ok", kind: "booking", driver: "owner", stage: "confirmed", paymentReference: rec.paymentReference, idempotencyKey: "os", startMs: o.startMs, endMs: o.endMs };
    const now = Date.now();
    const report = compareBookingsWithLedger({ nowMs: now, mode: "shadow", expectedMode: "shadow", offers: { enabled: false, allowed: false }, bookings: [rec] as never, ledger: [outEntry, shortReturn] as never, acceptedDrivers: new Map() });
    const flag = report.issues.find((i) => i.type === "estimated_duration" && i.leg === "return");
    assert.ok(flag, "the monitor flags the return as an estimate");
    assert.equal(flag!.actualMinutes, 25);
    assert.equal(flag!.shortfallMinutes, r.journeyMinutes - 25);
    assert.ok(!report.issues.some((i) => i.type === "estimated_duration" && i.leg === "outbound"), "the verified outbound is not flagged");

    // 3) Preview with the 50-minute return measured: proposed 50 (measured), actual 25, short by 25.
    const ns = { idFromName: () => "x", get: () => ({ fetch: async () => Response.json({ reservations: [outEntry, shortReturn], invalidSources: [], driverVersions: {} }) }) };
    const env = { TRACKING_STORE: kv, BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: "shadow", OWNER_ACCESS_KEY: "owner-test-key" };
    const req = () => new Request("https://x/owner/smart-journey/durations", { headers: { "X-Owner-Key": "owner-test-key" } });
    const before = JSON.stringify([...data.entries()]);
    calls.length = 0;
    const res = await handleJourneyDurationPreview(req(), env as never, { now: () => new Date(now), measureRoute: m50 });
    const rows = (res.body as { rows: Array<Record<string, unknown>> }).rows.filter((x) => String(x.ref).endsWith("50-0003"));
    const out = rows.find((x) => x.leg === "outbound")!, ret = rows.find((x) => x.leg === "return")!;
    assert.deepEqual([out.source, out.proposedJourneyMinutes, out.proposedBasis, out.verdict], ["stored", 25, "stored", "ok"]);
    assert.deepEqual(calls, ["Belfast International Airport>Lisburn BT27, UK"], "the preview measures the return only");
    assert.deepEqual([ret.source, ret.measuredMinutes, ret.measuredFrom, ret.proposedJourneyMinutes, ret.proposedBasis], ["estimated", 50, "this_leg", 50, "measured"]);
    assert.deepEqual([ret.reservedJourneyMinutes, ret.shortfallMinutes, ret.verdict], [25, 25, "under_protected"]);

    // 4) Preview with a failed reverse lookup: the outbound reversed is shown, explicitly as an estimate, with the shortfall.
    const outOnly = (async (q: { pickupAddress: string }) => (q.pickupAddress.startsWith("Belfast International") ? { ok: false, reason: "x" } : { ok: true, metrics: { durationMinutes: 25, distanceKm: 30 } })) as unknown as Measure;
    const res2 = await handleJourneyDurationPreview(req(), env as never, { now: () => new Date(now), measureRoute: outOnly });
    const ret2 = (res2.body as { rows: Array<Record<string, unknown>> }).rows.find((x) => String(x.ref).endsWith("50-0003") && x.leg === "return")!;
    assert.deepEqual([ret2.measuredMinutes, ret2.measuredFrom, ret2.proposedBasis], [25, "outbound_reversed", "estimated"]);
    assert.equal(ret2.proposedJourneyMinutes, r.journeyMinutes, "never proposes less than the cautious estimate");
    assert.equal(ret2.shortfallMinutes, Math.max(0, r.journeyMinutes - 25));
    assert.notEqual(ret2.verdict, "ok");
    assert.equal(JSON.stringify([...data.entries()]), before, "the preview wrote nothing");
    ok("stored 25-min outbound + unmeasured 50-min return: return measured on its own (outbound kept); a failed reverse lookup stays an estimate; an existing short reservation shows its shortfall in monitor and preview");
  }

  // ── Preview: owner only, read-only ───────────────────────────────────────────────────────────
  {
    const r = await handleJourneyDurationPreview(new Request("https://x/owner/smart-journey/durations"), { OWNER_KEY: "k" } as never);
    assert.equal(r.status, 401);
    const src = readFileSync("workers/addresses/src/journey-duration-preview.ts", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const forbidden of [/\.put\(/, /\.delete\(/, /confirmPaid|syncManualJourneys|backfillReservations|bookingChanged|driverAssigned/, /updatePaidBooking|savePaidBooking/, /\.hold\(|\.release\(|\.reassign\(/])
      assert.ok(!forbidden.test(src), `the preview must not write (${forbidden})`);
    ok("the journey-time preview needs the owner key and writes nothing");
  }

  // ── Wiring ───────────────────────────────────────────────────────────────────────────────────
  {
    const save = readFileSync("workers/addresses/src/refund-handlers.ts", "utf8");
    const at = save.indexOf("export async function savePaidBookingRecordFromConfirm");
    const m = save.indexOf("routeFieldsForUnmeasuredBooking(input.env as never, input.booking)", at);
    assert.ok(at > 0 && m > at && m < save.indexOf("const record: PaidBookingRecord", at), "measured at payment, before the booking record is built");
    assert.match(save.slice(m, m + 400), /Object\.assign\(input\.booking, measured\)/, "in place, so the reservation step sees it");
    assert.match(readFileSync("workers/addresses/src/booking-reservations-wiring.ts", "utf8"), /const saved = await getPaidBookingRecord\(/, "the reservation re-reads the saved road time when given none");
    // The protected checkout file must match main. CI checks out one commit only, so main is fetched when it
    // is missing (never skipped): with no trusted base the check fails rather than passing unchecked.
    const sh = (c: string) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const hasMain = () => { try { sh("git rev-parse --verify --quiet origin/main^{commit}"); return true; } catch { return false; } };
    if (!hasMain()) sh("git fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main");
    assert.ok(hasMain(), "main must be available to compare the protected checkout file against");
    assert.equal(sh("git diff --stat origin/main -- workers/addresses/src/finalize-paid-checkout.ts"), "", "the protected checkout file is untouched");
    for (const f of ["paid-booking-edit-handlers.ts", "booking-amendment-commit.ts", "booking-change-requests.ts"])
      assert.match(readFileSync(`workers/addresses/src/${f}`, "utf8"), /routeFieldsAfterAddressChange\(/, `${f} re-measures after an address change`);
    assert.ok(!/fallbackJourneyMinutes/.test(readFileSync("shared/booking-occupancy.ts", "utf8")), "the flat 60-minute default is gone");
    ok("wiring: payment, owner edits and both customer-amendment paths; the old 60-minute default removed");
  }

  console.log(`\nAll journey-duration checks passed (${n}). Fictional bookings only; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
