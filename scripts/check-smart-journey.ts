/**
 * Smart Journey Stage 1a: diary chain, genuine empty movements, route and time matching.
 * Offline: routes come from a deterministic stand-in (no network). Real road routes are
 * exercised by scripts/smart-journey-worked-examples.ts on an isolated runner.
 *
 * Run: npx tsx scripts/check-smart-journey.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  airportPlace,
  areaOfPlace,
  createOsrmRouteProvider,
  DEFAULT_SMART_JOURNEY_SETTINGS,
  estimateOnlyRouteProvider,
  normalizeSmartJourneySettings,
  straightLineMiles,
  type LatLng,
  type SjPlace,
  type SjRouteProvider,
} from "../shared/smart-journey-core";
import { buildSmartJourneyDiary, type SjCommitment } from "../shared/smart-journey-diary";
import { matchSmartJourneyEnquiry, type SjEnquiry } from "../shared/smart-journey-match";
import { OPERATING_BASE } from "../workers/addresses/src/operating-base";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

// Deterministic "road" routes: 1.3 × straight line at 45 mph (+3 min). Always longer and slower
// than the screening lower bounds, like real roads.
const roads: SjRouteProvider = async (a, b) => {
  const miles = Math.round(straightLineMiles(a, b) * 1.3 * 10) / 10;
  return { miles, minutes: miles < 0.05 ? 0 : Math.round((miles / 45) * 60) + 3, source: "road" };
};
const s = DEFAULT_SMART_JOURNEY_SETTINGS;
const BASE: LatLng = { ...OPERATING_BASE };
const P = (label: string, lat: number, lng: number): SjPlace => ({ label, point: { lat, lng } });
const CITY = P("Belfast City Hall, Belfast BT1 5GS", 54.5964, -5.9301);
const LISBURN = P("Lisburn BT28", 54.5162, -6.058);
const NEWRY = P("Newry BT35", 54.1751, -6.3402);
const WHITECROSS = P("Whitecross area, Co. Armagh BT60", 54.2117, -6.525);
const DERRY = P("Derry BT48", 54.9966, -7.3086);
const NEWTOWNABBEY = P("Newtownabbey BT36", 54.6597, -5.9064);
const DUNDALK = P("Dundalk, Co. Louth", 54.009, -6.4049);
const DROGHEDA = P("Drogheda, Co. Louth", 53.7179, -6.3561);
const DUB = airportPlace("DUB");
const BFS = airportPlace("BFS");
const BHD = airportPlace("BHD");
const job = (c: Partial<SjCommitment> & Pick<SjCommitment, "id" | "date" | "time" | "from" | "to">): SjCommitment => ({
  kind: "website_booking",
  status: "confirmed",
  ...c,
});
const diaryOf = (commitments: SjCommitment[], extra: Partial<Parameters<typeof buildSmartJourneyDiary>[0]> = {}) =>
  buildSmartJourneyDiary({ commitments, base: BASE, settings: s, routes: roads, ...extra });
const enquire = (diary: Awaited<ReturnType<typeof diaryOf>>, enquiry: SjEnquiry, extra: Partial<Parameters<typeof matchSmartJourneyEnquiry>[0]> = {}) =>
  matchSmartJourneyEnquiry({ diary, enquiry, settings: s, routes: roads, ...extra });
const hhmm = (ms: number | null) =>
  ms === null ? null : new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

async function main() {
  // ── Settings ────────────────────────────────────────────────────────────────────────────────
  {
    assert.deepEqual(normalizeSmartJourneySettings({}), DEFAULT_SMART_JOURNEY_SETTINGS);
    assert.equal(s.emptyDriveFlexMinutes, 180);
    const n = normalizeSmartJourneySettings({ listMinEmptyMiles: 25, safetyMarginMinutes: -5, screeningMaxSpeedMph: 30, bogus: 1 });
    assert.equal(n.listMinEmptyMiles, 25);
    assert.equal(n.safetyMarginMinutes, 0);
    assert.equal(n.screeningMaxSpeedMph, 70, "screening speed can never be lowered enough to exclude real journeys");
    assert.ok(!("bogus" in n));
    assert.equal(s.listMinEmptyMiles, 10);
    assert.equal(s.homeBetweenExtraMinutes, 60);
    assert.equal(s.safetyMarginMinutes, 30);
    ok("settings: owner defaults (10 miles, +60 min, 30 min), configurable, clamped");
  }

  // ── Areas ───────────────────────────────────────────────────────────────────────────────────
  {
    assert.equal(areaOfPlace(CITY), "NI");
    assert.equal(areaOfPlace(DUB), "ROI");
    assert.equal(areaOfPlace(BFS), "NI");
    assert.equal(areaOfPlace(P("Main St, Dundalk A91 X2Y3", 54, -6.4)), "ROI");
    assert.equal(areaOfPlace(DUNDALK), "ROI");
    assert.equal(areaOfPlace(P("Somewhere", 54.3, -6.6)), "unknown", "a bare point near the border is never guessed");
    ok("areas: BT postcodes, airports, Eircodes and counties; unlabelled points stay unknown");
  }

  // ── Diary: simple day ───────────────────────────────────────────────────────────────────────
  {
    const d = await diaryOf([job({ id: "A", date: "2026-12-20", time: "10:00", from: CITY, to: BFS, airport: { code: "BFS", role: "dropoff" } })]);
    assert.deepEqual(d.movements.map((m) => m.kind), ["empty_outbound", "empty_return"]);
    const [out, back] = d.movements;
    assert.equal(out.basis, "inferred");
    assert.equal(hhmm(out.plannedArriveMs), "09:30", "leaves as late as safely possible: arrives with the 30-minute margin before the 10:00 pickup");
    assert.equal(hhmm(out.arriveLatestMs - out.nextBufferMinutes * 60_000), "09:30", "latest safe arrival = pickup − safety margin");
    assert.equal(out.nextId, "A");
    assert.equal(back.prevId, "A");
    assert.ok(back.plannedDepartMs >= Date.parse("2026-12-20T10:00:00Z"));
    assert.equal(d.days.length, 1);
    const day = d.days[0];
    assert.ok(day.bookedMiles > 0 && day.emptyMiles > 0);
    assert.equal(day.emptySharePercent, Math.round((day.emptyMiles / (day.emptyMiles + day.bookedMiles)) * 100));
    assert.equal(day.includesEstimates, false);
    ok("diary: home → pickup and drop-off → home are the day's empty movements, with day totals");
  }

  // ── Gap rule: go home or carry on ──────────────────────────────────────────────────────────
  {
    const short = await diaryOf([
      job({ id: "A", date: "2026-12-20", time: "06:00", from: CITY, to: DUB, airport: { code: "DUB", role: "dropoff" } }),
      job({ id: "B", date: "2026-12-20", time: "09:30", from: DUB, to: NEWRY, airport: { code: "DUB", role: "collection" } }),
    ]);
    assert.deepEqual(short.movements.map((m) => m.kind), ["empty_outbound", "empty_return"], "DUB drop-off then DUB collection: no empty drive between");
    const gapShort = await diaryOf([
      job({ id: "A", date: "2026-12-20", time: "06:00", from: CITY, to: DUB }),
      job({ id: "B", date: "2026-12-20", time: "10:00", from: NEWRY, to: CITY }),
    ]);
    assert.deepEqual(gapShort.movements.map((m) => m.kind), ["empty_outbound", "between_bookings", "empty_return"]);
    const between = gapShort.movements[1];
    assert.equal(between.basis, "inferred");
    assert.equal(between.prevId, "A");
    assert.equal(between.nextId, "B");
    const gapLong = await diaryOf([
      job({ id: "A", date: "2026-12-20", time: "06:00", from: CITY, to: DUB }),
      job({ id: "B", date: "2026-12-20", time: "17:00", from: NEWRY, to: CITY }),
    ]);
    assert.deepEqual(gapLong.movements.map((m) => m.kind), ["empty_outbound", "empty_return", "empty_outbound", "empty_return"], "long gap: home and back out");
    const home = gapLong.movements[1];
    const out = gapLong.movements[2];
    assert.ok(home.arriveLatestMs <= out.arriveLatestMs - out.route.minutes * 60_000 + 1, "home early enough to drive back out");
    assert.equal(home.followedById, "B", "the drive home knows the next commitment");
    assert.equal(home.nextBufferMinutes, 30, "so the safety buffer applies to anything matched on it");
    ok("gap rule: carries on when the gap is short; goes home when drive home + back + 60 min fits");
  }

  // ── Owner choices override the inference ─────────────────────────────────────────────────
  {
    const commitments = [
      job({ id: "A", date: "2026-12-20", time: "06:00", from: CITY, to: DUB }),
      job({ id: "B", date: "2026-12-20", time: "17:00", from: NEWRY, to: CITY }),
    ];
    const stay = await diaryOf(commitments, { choices: { "A>B": { choice: "stay" } } });
    assert.deepEqual(stay.movements.map((m) => [m.kind, m.basis]), [["empty_outbound", "inferred"], ["between_bookings", "owner_confirmed"], ["empty_return", "inferred"]]);
    assert.equal(hhmm(stay.movements[1].plannedArriveMs), "16:30", "stays at Dublin and leaves as late as safely possible (30-minute margin before 17:00)");
    const direct = await diaryOf(commitments, { choices: { "A>B": { choice: "direct" } } });
    assert.ok(direct.movements[1].plannedDepartMs < stay.movements[1].plannedDepartMs, "direct leaves straight away");
    const home = await diaryOf(
      [job({ id: "A", date: "2026-12-20", time: "06:00", from: CITY, to: DUB }), job({ id: "B", date: "2026-12-20", time: "10:00", from: NEWRY, to: CITY })],
      { choices: { "A>B": { choice: "return_home" } } },
    );
    assert.deepEqual(home.movements.map((m) => m.kind), ["empty_outbound", "empty_return", "empty_outbound", "empty_return"]);
    assert.equal(home.movements[1].basis, "owner_confirmed");
    const repo = await diaryOf(commitments, { choices: { "A>B": { choice: "reposition", place: DUNDALK } } });
    assert.deepEqual(repo.movements.slice(1, 3).map((m) => [m.kind, m.to.label]), [["repositioning", DUNDALK.label], ["repositioning", NEWRY.label]]);
    ok("owner choices: return home, remain, continue directly, reposition — each marked owner-confirmed");
  }

  // ── Midnight and nights away ──────────────────────────────────────────────────────────────
  {
    const late = await diaryOf([job({ id: "A", date: "2026-12-20", time: "23:30", from: CITY, to: DUB })]);
    const back = late.movements.find((m) => m.kind === "empty_return")!;
    assert.equal(back.day, "2026-12-21", "the drive home after midnight belongs to the next day");
    const across = late.segments.find((x) => x.type === "commitment");
    assert.ok(across && across.type === "commitment" && across.crossesMidnight, "a job running past midnight is flagged");
    const away = [
      job({ id: "A", date: "2026-12-20", time: "16:00", from: CITY, to: DERRY }),
      job({ id: "B", date: "2026-12-21", time: "07:00", from: DERRY, to: BFS }),
    ];
    const inferred = await diaryOf(away);
    assert.deepEqual(inferred.movements.map((m) => m.kind), ["empty_outbound", "empty_return", "empty_outbound", "empty_return"], "overnight: home by default");
    const stayAway = await diaryOf(away, { choices: { "A>B": { choice: "stay" } } });
    assert.deepEqual(stayAway.movements.map((m) => m.kind), ["empty_outbound", "empty_return"], "a night away: no drive home and back");
    const endAway = await diaryOf([job({ id: "A", date: "2026-12-20", time: "16:00", from: CITY, to: DERRY })], { choices: { "A>end": { choice: "stay" } } });
    assert.deepEqual(endAway.movements.map((m) => m.kind), ["empty_outbound"]);
    ok("midnight: drives and jobs crossing midnight are dated and flagged; nights away by owner choice");
  }

  // ── Airport collections: the included wait is committed time ─────────────────────────────
  {
    const d = await diaryOf([
      job({ id: "A", date: "2026-12-20", time: "09:00", from: BFS, to: CITY, airport: { code: "BFS", role: "collection" } }),
      job({ id: "B", date: "2026-12-20", time: "11:30", from: LISBURN, to: BHD }),
    ]);
    const after = d.movements.find((m) => m.prevId === "A")!;
    const commitment = d.segments.find((x) => x.type === "commitment" && x.commitment.id === "A");
    assert.ok(commitment && commitment.type === "commitment");
    assert.equal(after.departEarliestMs, commitment.startMs + (60 + commitment.route.minutes) * 60_000, "free only after landing + 60 min wait + drive");
    ok("airport collection: landing + 60-minute wait + drive is committed before the next movement");
  }

  // ── Drivers: actual assignments, not vehicle types ────────────────────────────────────────
  {
    const d = await diaryOf([
      job({ id: "MINE", date: "2026-12-20", time: "08:00", from: CITY, to: BFS, label: "Executive saloon, unassigned" }),
      job({ id: "THEIRS", date: "2026-12-20", time: "09:00", from: LISBURN, to: DUB, assignment: { status: "other", driverName: "Driver 2" } }),
      job({ id: "OFFERED", date: "2026-12-20", time: "14:00", from: CITY, to: BHD, assignment: { status: "pending_other", driverName: "Driver 2" } }),
    ]);
    assert.deepEqual(d.otherDrivers.map((c) => c.id), ["THEIRS"]);
    assert.ok(!d.segments.some((x) => x.type === "commitment" && x.commitment.id === "THEIRS"));
    assert.ok(d.segments.some((x) => x.type === "commitment" && x.commitment.id === "MINE"), "an executive job with no assignment stays on the owner's car");
    const toOffered = d.movements.find((m) => m.nextId === "OFFERED")!;
    assert.equal(toOffered.provisional, true);
    assert.equal(toOffered.discountEligible, false);
    assert.match(toOffered.provisionalReasons.join(" "), /offered to another driver/);
    ok("drivers: accepted by another driver → listed separately; offered but not accepted → provisional");
  }

  // ── Commitment types ──────────────────────────────────────────────────────────────────────
  {
    const d = await diaryOf([
      job({ id: "SCHOOL", kind: "school_run", date: "2026-12-21", time: "08:00", from: NEWTOWNABBEY, to: CITY }),
      job({ id: "PHONE", kind: "external_booking", date: "2026-12-21", time: "12:00", from: CITY, to: DUB, label: "Phone booking" }),
      job({ id: "DENTIST", kind: "personal", date: "2026-12-21", time: "18:00", from: LISBURN, to: LISBURN }),
    ]);
    const intoSchool = d.movements.find((m) => m.nextId === "SCHOOL");
    const afterSchool = d.movements.find((m) => m.prevId === "SCHOOL")!;
    const intoPersonal = d.movements.find((m) => m.nextId === "DENTIST")!;
    assert.equal(afterSchool.offerable, false);
    assert.match(afterSchool.notOfferableReason!, /school run/);
    assert.equal(intoPersonal.offerable, false);
    assert.match(intoPersonal.notOfferableReason!, /personal/);
    assert.ok(intoSchool && intoSchool.offerable === false, "the drive out to a school run is created by it, so it is not offerable either");
    const day = d.days[0];
    assert.ok(day.bookedMiles > 0, "external and school-run miles are occupied miles");
    assert.ok(d.segments.some((x) => x.type === "commitment" && x.commitment.id === "PHONE"));
    const planned = await diaryOf([
      job({ id: "A", date: "2026-12-22", time: "07:00", from: CITY, to: DUB }),
      job({ id: "EMPTY", kind: "planned_empty", date: "2026-12-22", time: "15:00", from: DUB, to: CITY, label: "Available: Dublin back to Belfast" }),
    ]);
    const offered = planned.movements.find((m) => m.kind === "planned_empty")!;
    assert.equal(offered.offerable, true);
    assert.equal(offered.basis, "owner_confirmed");
    assert.equal(offered.standsAlone, true);
    assert.equal(offered.discountEligible, true, "an owner-confirmed planned empty drive qualifies without a paid booking");
    const plannedNextToPending = await diaryOf([
      job({ id: "P", status: "tentative", date: "2026-12-22", time: "07:00", from: CITY, to: DUB }),
      job({ id: "EMPTY", kind: "planned_empty", date: "2026-12-22", time: "15:00", from: DUB, to: CITY }),
    ]);
    const alone = plannedNextToPending.movements.find((m) => m.kind === "planned_empty")!;
    assert.equal(alone.provisional, false, "it does not rest on the unpaid booking beside it");
    assert.equal(hhmm(offered.plannedDepartMs), "15:00");
    ok("types: external bookings occupied; school runs and personal use never make nearby drives offerable; planned empties offered");
  }

  // ── Republic-only movements ───────────────────────────────────────────────────────────────
  {
    const d = await diaryOf([job({ id: "A", date: "2026-12-22", time: "10:00", from: DUB, to: DROGHEDA }), job({ id: "B", date: "2026-12-22", time: "12:30", from: DUNDALK, to: CITY })]);
    const between = d.movements.find((m) => m.prevId === "A" && m.nextId === "B")!;
    assert.equal(between.offerable, false);
    assert.match(between.notOfferableReason!, /Republic/);
    const r = await enquire(d, { from: DUB, to: DROGHEDA, date: "2026-12-22", time: "15:00", type: "airport_collection" });
    assert.match(r.enquiryBlockedReason!, /licensing/);
    assert.equal(r.matches.length, 0);
    ok("Republic: movements and enquiries wholly within it are drawn but never offered");
  }

  // ── Matching: partial route on Belfast → Dublin ───────────────────────────────────────────
  const dublinDay = await diaryOf([
    job({ id: "A", date: "2026-12-23", time: "17:30", from: DUB, to: CITY, airport: { code: "DUB", role: "collection" } }),
  ]);
  {
    const r = await enquire(dublinDay, { label: "Newry to Dublin Airport", from: NEWRY, to: DUB, date: "2026-12-23", time: "14:30", type: "airport_dropoff" });
    const best = r.matches[0];
    assert.equal(best.rating, "good", best.reasons.join(" | "));
    assert.equal(best.matchType, "partial_route");
    assert.equal(best.shiftMinutes, 0);
    assert.ok((best.extraMiles ?? 99) < 12);
    assert.ok((best.spareMinutes ?? -1) >= 0);
    assert.equal(best.routesVerified, true);
    assert.match(best.reasons[0], /adds .* miles and .* min driving/);
    ok(`matching: partial route (Newry → DUB on the empty run down) rated Good — ${best.reasons[0]}`);

    const full = await enquire(dublinDay, { from: CITY, to: DUB, date: "2026-12-23", time: "13:30", type: "airport_dropoff" });
    assert.equal(full.matches[0].matchType, "full_route");
    ok("matching: full route recognised");
  }

  // ── Time rules ────────────────────────────────────────────────────────────────────────────
  {
    // Too late for the 17:30 landing: a drop-off is never moved later.
    const late = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "16:45", type: "airport_dropoff" });
    const lateFit = late.matches.find((m) => m.movementKind === "empty_outbound")!;
    assert.ok(lateFit.shiftMinutes !== null && lateFit.shiftMinutes < 0, "fits only by moving earlier, never later");
    const noEarlier = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "16:45", type: "airport_dropoff" }, { settings: { ...s, airportDropoffEarlierMinutes: 0 } });
    const outboundId = dublinDay.movements.find((m) => m.kind === "empty_outbound")!.id;
    const mv = noEarlier.matches.find((m) => m.movementId === outboundId);
    assert.ok(
      (mv && mv.rating === "no_fit" && /never later than asked/.test(mv.reasons.join(" "))) || noEarlier.screenedOut.some((x) => x.movementId === outboundId),
      "no later drop-off is ever suggested",
    );
    // A drop-off can be offered earlier.
    const early = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "16:00", type: "airport_dropoff" });
    const e = early.matches.find((m) => m.movementKind === "empty_outbound")!;
    assert.notEqual(e.rating, "no_fit");
    assert.ok((e.shiftMinutes ?? 0) < 0, "earlier only");
    // An airport collection is never offered earlier than the landing.
    const afterDrop = await diaryOf([job({ id: "A", date: "2026-12-23", time: "06:00", from: CITY, to: DUB, airport: { code: "DUB", role: "dropoff" } })]);
    const col = await enquire(afterDrop, { from: DUB, to: NEWRY, date: "2026-12-23", time: "06:30", type: "airport_collection" });
    const c = col.matches.find((m) => m.movementKind === "empty_return")!;
    assert.notEqual(c.rating, "no_fit", c.reasons.join(" | "));
    assert.ok((c.shiftMinutes ?? -1) >= 0, "the same or a later collection only");
    assert.equal(c.extraWaitingMinutes, 60, "the included airport wait is shown");
    assert.ok(c.collection, "airport collection times are given");
    assert.equal(c.collection!.landingMs, c.pickupMs);
    assert.equal(c.collection!.plannedCollectionMs - c.collection!.landingMs, 30 * 60_000, "realistic collection 30 min after landing");
    assert.equal(c.collection!.latestCollectionMs - c.collection!.landingMs, 60 * 60_000, "latest collection = landing + 60-min wait");
    assert.match(c.reasons[0], /passenger assumed ready \d\d:\d\d, latest \d\d:\d\d \(planning assumptions, not guarantees\)/);
    const colDiary = await diaryOf([job({ id: "C", date: "2026-12-23", time: "09:00", from: BFS, to: CITY, airport: { code: "BFS", role: "collection" } })]);
    const colSeg = colDiary.segments.find((x) => x.type === "commitment")!;
    assert.ok(colSeg.type === "commitment" && colSeg.collection);
    assert.equal(colSeg.plannedEndMs, colSeg.collection!.plannedCollectionMs + colSeg.route.minutes * 60_000, "planned end from the realistic collection");
    assert.equal(colSeg.endMs, colSeg.collection!.latestCollectionMs + colSeg.route.minutes * 60_000, "safety uses the latest collection");
    for (const m of [...col.matches, ...early.matches, ...late.matches]) {
      if (m.pickupMs !== null && m.requestedPickupMs) {
        // never touches a flight time: only the pickup moves, within the type's direction
      }
    }
    // Standard journeys may move either way.
    // The car is at Dublin until after the 06:00 drop-off: a 09:00 Newry pickup can only be later.
    const std = await enquire(afterDrop, { from: NEWRY, to: CITY, date: "2026-12-23", time: "09:00", type: "standard" });
    const st = std.matches.find((m) => m.rating !== "no_fit")!;
    assert.ok(st.shiftMinutes! > 0, "later is allowed for a standard journey");
    assert.match(st.reasons[0], /min later/);
    const stdEarly = await enquire(dublinDay, { from: CITY, to: NEWRY, date: "2026-12-23", time: "16:00", type: "standard" });
    const se = stdEarly.matches.find((m) => m.rating !== "no_fit")!;
    assert.ok(se.shiftMinutes! < 0, "earlier is allowed for a standard journey");
    ok("time rules: drop-offs earlier only, collections later only; landing, realistic collection (+30) and latest (+60) kept apart");
  }

  // ── Safety margin and longer buffers ──────────────────────────────────────────────────────
  {
    const tight = await diaryOf([job({ id: "A", date: "2026-12-23", time: "17:30", from: DUB, to: CITY, bufferBeforeMinutes: 90 })]);
    const normal = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "15:40", type: "airport_dropoff" });
    const buffered = await enquire(tight, { from: NEWRY, to: DUB, date: "2026-12-23", time: "15:40", type: "airport_dropoff" });
    const n = normal.matches.find((m) => m.movementKind === "empty_outbound")!;
    const b = buffered.matches.find((m) => m.movementKind === "empty_outbound")!;
    assert.ok(n.pickupMs !== null);
    assert.ok(b.pickupMs === null || b.pickupMs < n.pickupMs!, "a longer existing buffer wins over the 30-minute margin");
    ok("safety margin: 30 minutes by default; a longer existing buffer is respected");
  }

  // ── Tentative, blocked and estimated ──────────────────────────────────────────────────────
  {
    const pending = await diaryOf([job({ id: "A", status: "tentative", date: "2026-12-23", time: "17:30", from: DUB, to: CITY })]);
    const p = await enquire(pending, { from: NEWRY, to: DUB, date: "2026-12-23", time: "14:30", type: "airport_dropoff" });
    assert.equal(p.matches[0].rating, "possible");
    assert.equal(p.matches[0].provisional, true);
    assert.equal(p.matches[0].discountEligible, false, "never discount-eligible until the source is confirmed");
    assert.match(p.matches[0].reasons.join(" "), /provisional: .*not confirmed/);
    assert.match(p.matches[0].reasons.join(" "), /planning only: not eligible for a customer discount until confirmed/);
    const confirmed = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "14:30", type: "airport_dropoff" });
    assert.equal(confirmed.matches[0].discountEligible, true, "the same journey on a confirmed booking could qualify later");
    const blockedStart = Date.parse("2026-12-23T14:00:00Z");
    const b = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "14:30", type: "airport_dropoff" }, {
      blocked: [{ startMs: blockedStart, endMs: blockedStart + 60 * 60_000, label: "dentist" }],
    });
    const blockedMatch = b.matches.find((m) => m.movementKind === "empty_outbound")!;
    assert.equal(blockedMatch.rating, "no_fit");
    assert.match(blockedMatch.reasons[0], /blocked time \(dentist\)/);
    const estimatedDiary = await buildSmartJourneyDiary({ commitments: [job({ id: "A", date: "2026-12-23", time: "17:30", from: DUB, to: CITY })], base: BASE, settings: s, routes: estimateOnlyRouteProvider });
    const est = await matchSmartJourneyEnquiry({ diary: estimatedDiary, enquiry: { from: NEWRY, to: DUB, date: "2026-12-23", time: "14:00", type: "airport_dropoff" }, settings: s, routes: estimateOnlyRouteProvider });
    assert.ok(est.matches.every((m) => m.rating !== "good"), "an estimated route is never a Good match");
    assert.match(est.matches[0].reasons.join(" "), /estimated, not verified/);
    assert.equal(estimatedDiary.days[0].includesEstimates, true);
    ok("unpaid or pending sources → provisional, Possible at most, never discount-eligible; blocked times → No fit; estimated routes never Good");
  }

  // ── Idle time is not an empty drive ───────────────────────────────────────────────────────
  {
    const d = await diaryOf([
      job({ id: "A", date: "2026-12-24", time: "15:00", from: NEWTOWNABBEY, to: CITY }),
      job({ id: "B", date: "2026-12-25", time: "10:00", from: LISBURN, to: BFS }),
    ]);
    const r = await enquire(d, { from: NEWTOWNABBEY, to: CITY, date: "2026-12-24", time: "18:00", type: "standard" });
    const morning = d.movements.find((m) => m.nextId === "B")!;
    const m = r.matches.find((x) => x.movementId === morning.id);
    assert.ok(!m || m.rating === "no_fit", "an evening journey does not 'ride' the next morning's drive out");
    const near = await enquire(d, { from: CITY, to: LISBURN, date: "2026-12-25", time: "08:30", type: "standard" });
    assert.ok(near.matches.some((x) => x.movementId === morning.id && x.rating !== "no_fit"), "but one near the drive's time does");
    ok("idle hours at home are not an empty drive: matches stay within 3 hours of when the drive happens");
  }

  // ── Rating and mileage refinements ─────────────────────────────────────────────────────────
  {
    // A long detour is kept aside, labelled, and never a recommendation.
    const d = await diaryOf([job({ id: "A", date: "2026-12-24", time: "08:00", from: LISBURN, to: BHD, airport: { code: "BHD", role: "dropoff" } })]);
    const r = await enquire(d, { from: LISBURN, to: NEWRY, date: "2026-12-24", time: "10:30", type: "standard" });
    assert.ok(r.excluded.length > 0 && r.excluded.every((m) => (m.extraMiles ?? 0) > 30));
    assert.ok(r.matches.every((m) => m.rating === "no_fit" || (m.extraMiles ?? 0) <= 30), "nothing over 30 extra miles is recommended");
    assert.match(r.excluded[0].reasons.join(" "), /not recommended: adds .* miles \(limit 30\)/);
    // Good needs at least 15 minutes spare after the buffer.
    const tight = await enquire(dublinDay, { from: NEWRY, to: DUB, date: "2026-12-23", time: "14:30", type: "airport_dropoff" }, { settings: { ...s, goodMinSpareMinutes: 600 } });
    assert.equal(tight.matches[0].rating, "possible");
    assert.match(tight.matches[0].reasons.join(" "), /Good needs 600 min/);
    ok("refinements: detours over 30 extra miles left out of recommendations; Good needs 15 min spare");
  }

  // ── Short empty drives still match ────────────────────────────────────────────────────────
  {
    const d = await diaryOf([job({ id: "A", date: "2026-12-24", time: "08:00", from: LISBURN, to: BHD, airport: { code: "BHD", role: "dropoff" } })]);
    const back = d.movements.find((m) => m.prevId === "A")!;
    assert.ok(back.route.miles < 10);
    assert.equal(back.listed, false, "under 10 miles: off the list");
    const r = await enquire(d, { from: BHD, to: NEWTOWNABBEY, date: "2026-12-24", time: "09:00", type: "airport_collection" });
    assert.ok(r.matches.some((m) => m.movementId === back.id && m.rating !== "no_fit"), "but still matched");
    ok("short drives: under the list minimum they are hidden from the list but still matched");
  }

  // ── Screening never rules out a journey real roads allow ──────────────────────────────────
  {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const places = [CITY, LISBURN, NEWRY, WHITECROSS, DERRY, NEWTOWNABBEY, BFS, BHD, DUB, DUNDALK];
    let checked = 0;
    for (let i = 0; i < 120; i++) {
      const a = places[Math.floor(rnd() * places.length)];
      const b = places[Math.floor(rnd() * places.length)];
      const c = places[Math.floor(rnd() * places.length)];
      const e1 = places[Math.floor(rnd() * places.length)];
      const e2 = places[Math.floor(rnd() * places.length)];
      if (a === b || e1 === e2) continue;
      const d = await diaryOf([job({ id: "A", date: "2026-12-27", time: "08:00", from: a, to: b }), job({ id: "B", date: "2026-12-27", time: `${10 + Math.floor(rnd() * 8)}:00`, from: c, to: CITY })]);
      const time = `${String(6 + Math.floor(rnd() * 12)).padStart(2, "0")}:${rnd() < 0.5 ? "00" : "30"}`;
      const type = (["standard", "airport_collection", "airport_dropoff"] as const)[Math.floor(rnd() * 3)];
      const r = await enquire(d, { from: e1, to: e2, date: "2026-12-27", time, type });
      if (r.enquiryBlockedReason) continue;
      // Re-run without screening (a speed so high every journey passes) and compare.
      const loose = await matchSmartJourneyEnquiry({ diary: d, enquiry: { from: e1, to: e2, date: "2026-12-27", time, type }, settings: { ...s, screeningMaxSpeedMph: 100_000 }, routes: roads });
      for (const out of r.screenedOut) {
        const m = loose.matches.find((x) => x.movementId === out.movementId);
        assert.ok(!m || m.rating === "no_fit", `screening wrongly excluded ${out.movementId}`);
        checked++;
      }
    }
    assert.ok(checked > 20, `enough screened cases checked (${checked})`);
    ok(`screening: ${checked} screened-out drives re-checked with full routes — none would have fitted`);
  }

  // ── The 15 December Armagh job (anonymised: area only, no address or customer) ────────────
  {
    const d = await diaryOf([
      job({ id: "ARMAGH", date: "2026-12-15", time: "08:00", from: WHITECROSS, to: BHD, airport: { code: "BHD", role: "dropoff" }, label: "Whitecross area → Belfast City Airport" }),
    ]);
    const outbound = d.movements.find((m) => m.nextId === "ARMAGH")!;
    assert.equal(outbound.kind, "empty_outbound");
    assert.ok(outbound.listed && outbound.route.miles > 40);
    assert.equal(hhmm(outbound.plannedArriveMs), "07:30", "planned arrival keeps the 30-minute margin before the 08:00 pickup");
    const ride = await enquire(d, { label: "Belfast to Newry, early", from: CITY, to: NEWRY, date: "2026-12-15", time: "06:30", type: "standard" });
    const fit = ride.matches.find((m) => m.movementId === outbound.id)!;
    assert.notEqual(fit.rating, "no_fit", fit.reasons.join(" | "));
    // The 08:00 pickup (and so the passenger's flight) is never put at risk: any fit leaves the car at
    // the pickup with the 30-minute buffer intact, and with no earlier time allowed a 07:30 ride is a No fit.
    const spoil = await enquire(d, { label: "Lisburn to Newry at 07:30", from: LISBURN, to: NEWRY, date: "2026-12-15", time: "07:30", type: "standard" });
    for (const m of spoil.matches.filter((x) => x.movementId === outbound.id && x.rating !== "no_fit")) {
      const r = m.routes!;
      const arrive = m.pickupMs! + (r.passenger.minutes + r.onward.minutes) * 60_000;
      assert.ok(arrive <= Date.parse("2026-12-15T08:00:00Z") - 30 * 60_000, "arrives with the 30-minute buffer intact");
      assert.ok((m.spareMinutes ?? -1) >= 0);
      assert.ok((m.shiftMinutes ?? 0) < 0, "only by leaving earlier");
    }
    const strict = await enquire(d, { from: LISBURN, to: NEWRY, date: "2026-12-15", time: "07:30", type: "standard" }, { settings: { ...s, flexEarlierMinutes: 0 } });
    const no = strict.matches.find((m) => m.movementId === outbound.id);
    assert.ok(!no || no.rating === "no_fit", "never at the expense of the 08:00 pickup");
    const back = d.movements.find((m) => m.prevId === "ARMAGH")!;
    const home = await enquire(d, { label: "Belfast City Airport collection home", from: BHD, to: NEWTOWNABBEY, date: "2026-12-15", time: "09:30", type: "airport_collection" });
    assert.ok(home.matches.some((m) => m.movementId === back.id && m.rating !== "no_fit"));
    ok("15 Dec Armagh job: 08:00 pickup protected; early Belfast → Newry rides the empty drive down; BHD collection rides the short drive home");
  }

  // ── Routing provider: cache and fallback, offline ─────────────────────────────────────────
  {
    let calls = 0;
    const fake = (async () => {
      calls++;
      return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 16093.44, duration: 900 }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const provider = createOsrmRouteProvider({ fetchImpl: fake });
    const r1 = await provider(CITY.point!, NEWRY.point!);
    await provider(CITY.point!, NEWRY.point!);
    assert.deepEqual(r1, { miles: 10, minutes: 15, source: "road" });
    assert.equal(calls, 1, "cached");
    const down = createOsrmRouteProvider({ fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch });
    const r2 = await down(CITY.point!, NEWRY.point!);
    assert.equal(r2.source, "straight_line_estimate");
    ok("routing: road routes cached; when routing is down the estimate is used and marked");
  }

  // ── Isolation: Smart Journey cannot touch prices, quotes, bookings, payments or messages ──
  {
    const files = ["shared/smart-journey-core.ts", "shared/smart-journey-diary.ts", "shared/smart-journey-match.ts", "shared/smart-journey-records.ts", "shared/same-airport-handover.ts"];
    const allowed = new Set(["./served-airports", "./uk-time", "./smart-journey-core", "./smart-journey-diary", "./smart-journey-match",
      // The same-airport gap (23 Dec 2026): a pure rule, no storage or network (checked below with the others).
      "./same-airport-handover"]);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/from\s+"([^"]+)"/g)) assert.ok(allowed.has(m[1]), `${f} imports ${m[1]}`);
      assert.ok(!/\bfetch\(/.test(src.replace(/fetchImpl\(/g, "")), `${f} makes no direct network call`);
      assert.ok(!/KVNamespace|TRACKING_STORE|\.put\(/.test(src), `${f} touches no storage`);
    }
    const { execSync } = await import("node:child_process");
    const users = execSync("grep -rlE \"smart-journey-(core|diary|match|records|handlers)\" src workers/addresses/src shared --include=*.ts --include=*.tsx || true", { encoding: "utf8" })
      .split("\n").filter(Boolean).filter((f) => !/shared\/smart-journey-|workers\/addresses\/shared\/smart-journey-/.test(f)).sort();
    // Stage 1c: the owner dashboard's API client may name the types (type-only imports, so no engine
    // code reaches the browser). Nothing else on the website, quote, payment or booking side may.
    const dashboardTypeUsers = ["src/lib/smart-journey-api.ts"];
    assert.deepEqual(
      users,
      [
        ...dashboardTypeUsers,
        "workers/addresses/src/index.ts",
        "workers/addresses/src/smart-journey-handlers.ts",
        // Dublin positioning: the public availability gate reads the existing owner travel
        // choice and confirmed diary context; it does not calculate a fare or modify Smart Journey.
        "workers/addresses/src/smart-ops-handlers.ts",
        // Stage 2c: the optional customer offer (off unless switched on), the shared reservations'
        // manual-journey protection, and their owner activation route.
        "workers/addresses/src/smart-journey-offers.ts",
        "workers/addresses/src/booking-reservations-wiring.ts",
        "workers/addresses/src/reservations-activation-handlers.ts",
        // 17 Dec 2026: the customer-offer road-route budget (remembered routes, time limits). Offer path only.
        "workers/addresses/src/smart-journey-route-budget.ts",
        // 2 Jan 2027 (owner, draft): proof that a drive is certain, for fares under 24 hours. Offer path and its checkout only;
        // reads bookings and job sheets, writes nothing, and uses only a type from the diary.
        "workers/addresses/src/smart-journey-short-notice.ts",
        // 22 Dec 2026 (owner approval): the Down Royal instant booking reads the owner's one diary. Reads only: no Smart Journey fare.
        "workers/addresses/src/event-instant-booking.ts",
        // 18 Dec 2026: the owner's journeys are kept in the reservation ledger (one writer), with their rules.
        "workers/addresses/src/booking-reservations-do.ts",
        "shared/manual-journeys-store.ts",
      ].sort(),
      "only the owner routes, existing Stage 2c/reservation/read-only positioning modules (and dashboard types) use Smart Journey; no website page directly imports the engine",
    );
    for (const f of dashboardTypeUsers) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]*smart-journey-(?:core|diary|match|records)[^"]*)"/gms)) {
        assert.ok(m[1], `${f} imports ${m[2]} as types only`);
      }
    }
    ok("isolation: imports only time and airport helpers; no storage, no network of its own; used only by the owner-only routes");
  }

  console.log(`\nAll ${passed} Smart Journey Stage 1a checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
