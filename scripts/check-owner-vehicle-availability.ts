/**
 * Owner Dashboard, Availability: the live status is worked out for each vehicle (display only).
 *
 * The fault (26 Dec 2026): a block saved for the 7-Seater alone made the Availability page read
 * "UNAVAILABLE UNTIL TOMORROW 00:00. Customers cannot book", while Saloon and Estate were open and
 * the website was taking bookings. The page handed every saved period to one status.
 *
 * What is checked here:
 *   - green only when every vehicle is available, red only when every vehicle is blocked, amber
 *     for anything in between, with the vehicles and times named
 *   - single-vehicle blocks, quick blocks, request-only, overlapping blocks, expired and future
 *     restrictions, midnight and the two clock changes
 *   - the status of each vehicle agrees with what the website itself decides for that vehicle
 *     (the customer gate and the Worker's short-notice gate, both run here over invented storage)
 *   - the "On request" and "Not offered online" labels follow the switches in Fares & pricing, agree
 *     with the vehicles the website offers, and are never counted as a block
 *   - before anything is loaded, or if it cannot be, no status is claimed
 *   - the page and the Home card both use it, from one loader, and nothing in the booking code does
 *
 * Every date is invented. No customer, booking or live setting is read.
 * Run: npm run test:safe -- scripts/check-owner-vehicle-availability.ts
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { availabilityResourceForVehicle } from "../shared/availability-resource";
import { normalizeUnavailablePeriod, type UnavailablePeriod } from "../shared/booking-notice";
import type { PaidBookingDetails } from "../shared/booking-notifications";
import { decideCustomerSmartAvailabilityGate } from "../shared/customer-smart-availability";
import {
  buildQuickBlockRule,
  buildUnavailableTimeRule,
  buildUntilAvailableRule,
  clearActiveQuickBlocks,
  formatLondonLocalFromInstant,
  resolveCurrentAvailabilityStatus,
  type CurrentAvailabilityState,
  type SmartAvailabilityRule,
} from "../shared/smart-availability";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import OwnerVehicleAvailabilityRows from "../src/components/OwnerVehicleAvailabilityRows";
import { VEHICLE_TYPES } from "../src/lib/data";
import {
  OWNER_AVAILABILITY_ALL_AVAILABLE_HEADLINE,
  OWNER_AVAILABILITY_PARTIAL_HEADLINE,
  OWNER_AVAILABILITY_VEHICLES,
  ownerVehiclesSelling,
  resolveCurrentAvailabilityStatusByVehicle,
  resolveOwnerAvailabilityView,
  shortNoticeRequestsDuringBlock,
  type OwnerAvailabilityOverview,
  type OwnerAvailabilityPeriod,
  type OwnerVehicleKey,
} from "../src/lib/owner-vehicle-availability";
import {
  OWNER_AVAILABILITY_STALE_MS,
  createOwnerAvailabilityStore,
  isRecentlyLoaded,
  newerByUpdatedAt,
  type OwnerAvailabilityLoad,
} from "../src/lib/owner-availability-store";
import { enabledVehicleTypesForQuote } from "../src/lib/vehicle-selection";
import {
  businessClassShortJourneyNeedsQuote,
  defaultOwnerPricingSettings,
  ownerPricingEngineOptions,
} from "../shared/owner-pricing-config";
import { shouldForceShortNotice } from "../workers/addresses/src/short-notice-handlers";
import { defaultSmartOpsState, saveSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";

// The row component is written for Next's automatic JSX; a script needs React in scope to draw it.
(globalThis as unknown as { React: typeof React }).React = React;

const root = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

/* ------------------------------------------------------------------ invented dates and helpers */

/** A Wednesday in winter. Nothing real happens on these dates. */
const YESTERDAY = "2027-02-09";
const TODAY = "2027-02-10";
const TOMORROW = "2027-02-11";
const DAY_AFTER = "2027-02-12";

function at(ymd: string, hm: string): Date {
  const instant = parseLondonLocalDateTime(ymd, hm);
  assert.ok(instant, `${ymd} ${hm} is a real London time`);
  return instant;
}
const NOW = at(TODAY, "10:48");
const SAVED = "2027-02-01T09:00:00.000Z";

function period(
  id: string,
  startLocal: string,
  endLocal: string,
  options: { mode?: "no_availability" | "request_only"; resource?: "minibus" | "executive" } = {},
): UnavailablePeriod {
  const built = normalizeUnavailablePeriod({
    id,
    startLocal,
    endLocal,
    mode: options.mode ?? "no_availability",
    resource: options.resource,
    createdAt: SAVED,
    updatedAt: SAVED,
  });
  assert.ok(built, `period ${id}`);
  return built;
}

/** A block on the owner's own diary, as "Schedule availability" saves it. */
function ownerRule(
  id: string,
  startLocal: string,
  endLocal: string,
  effect: "unavailable" | "request_only" = "unavailable",
): SmartAvailabilityRule {
  const [date, startTime] = startLocal.split("T");
  const [endDate, endTime] = endLocal.split("T");
  const rule = buildUnavailableTimeRule(
    { id, repeat: "one_off", effect, date, endDate, startTime, endTime },
    new Date(SAVED),
  );
  assert.ok(rule, `rule ${id}`);
  return rule;
}

function status(
  input: { rules?: SmartAvailabilityRule[]; periods?: OwnerAvailabilityPeriod[] },
  now = NOW,
): OwnerAvailabilityOverview {
  return resolveCurrentAvailabilityStatusByVehicle({
    rules: input.rules ?? [],
    legacyPeriods: input.periods ?? [],
    now,
  });
}

const row = (overview: OwnerAvailabilityOverview, key: OwnerVehicleKey) => {
  const found = overview.vehicles.find((vehicle) => vehicle.key === key);
  assert.ok(found, `row ${key}`);
  return found;
};

/** "saloon=Available | estate=Available | minibus=Unavailable until 18:00 | executive=Available" */
const rows = (overview: OwnerAvailabilityOverview) =>
  overview.vehicles.map((vehicle) => `${vehicle.key}=${vehicle.statusText}`).join(" | ");

const ALL_AVAILABLE = "saloon=Available | estate=Available | minibus=Available | executive=Available";

/* ------------------------------------------------------------------ 1. the vehicles and their diaries */

console.log("=== The four vehicles follow the booking engine's own diaries ===");
{
  assert.deepEqual(
    OWNER_AVAILABILITY_VEHICLES.map((vehicle) => vehicle.vehicleType).sort(),
    [...VEHICLE_TYPES].sort(),
    "the rows are the website's four vehicle types, no more and no fewer",
  );
  assert.deepEqual(
    OWNER_AVAILABILITY_VEHICLES.map((vehicle) => `${vehicle.label}:${availabilityResourceForVehicle(vehicle.vehicleType)}`),
    ["Saloon:owner", "Estate:owner", "7-Seater:minibus", "Business Class:executive"],
  );
  const nothingSet = status({});
  assert.deepEqual(
    nothingSet.vehicles.map((vehicle) => `${vehicle.key}:${vehicle.resource}`),
    ["saloon:owner", "estate:owner", "minibus:minibus", "executive:executive"],
  );
  console.log("OK  Saloon and Estate on the owner's diary; 7-Seater and Business Class on their own");
}

/* ------------------------------------------------------------------ 2. green */

console.log("\n=== Green: every vehicle available ===");
{
  const overview = status({});
  assert.equal(overview.overall, "available");
  assert.equal(overview.headline, OWNER_AVAILABILITY_ALL_AVAILABLE_HEADLINE);
  assert.equal(overview.headline, "AVAILABLE NOW");
  assert.equal(overview.detail, "All vehicles available. Customers can book normally.");
  assert.equal(rows(overview), ALL_AVAILABLE);
  assert.equal(overview.ownerDiaryState, "available");
  assert.equal(overview.vehicleOnlyRestriction, false);
  assert.ok(overview.vehicles.every((vehicle) => vehicle.untilLocal === null));
  console.log("OK  nothing saved: AVAILABLE NOW, four rows available");
}

/* ------------------------------------------------------------------ 3. single-vehicle blocks */

console.log("\n=== A block on one vehicle is that vehicle's alone ===");
{
  // The 26 Dec 2026 fault, rebuilt on an invented date: the 7-Seater blocked for the whole day.
  const sevenSeaterDay = period("seven-seater-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  const overview = status({ periods: [sevenSeaterDay] });
  assert.equal(overview.overall, "partial");
  assert.equal(overview.headline, OWNER_AVAILABILITY_PARTIAL_HEADLINE);
  assert.equal(overview.headline, "PARTIALLY AVAILABLE");
  assert.equal(overview.detail, "7-Seater unavailable until tomorrow 00:00. Saloon, Estate and Business Class available.");
  assert.equal(
    rows(overview),
    "saloon=Available | estate=Available | minibus=Unavailable until tomorrow 00:00 | executive=Available",
  );
  assert.equal(row(overview, "minibus").untilLocal, `${TOMORROW}T00:00`);
  assert.equal(row(overview, "minibus").stateLabel, "Unavailable");
  assert.equal(row(overview, "minibus").untilText, "until tomorrow 00:00");
  assert.equal(row(overview, "saloon").stateLabel, "Available");
  assert.equal(row(overview, "saloon").untilText, null);
  assert.equal(overview.ownerDiaryState, "available", "his own diary is open, so 'Available now' has nothing to lift");
  assert.equal(overview.vehicleOnlyRestriction, true);
  // What the page did before: every period handed to the one status. Kept here so the cause stays on record.
  assert.equal(
    resolveCurrentAvailabilityStatus({ rules: [], legacyPeriods: [sevenSeaterDay], now: NOW }).headline,
    "UNAVAILABLE UNTIL TOMORROW 00:00",
    "the single status says 'unavailable' for a 7-Seater block when it is given one: the page no longer gives it one",
  );
  console.log("OK  7-Seater day block: amber, 7-Seater named, Saloon, Estate and Business Class available");

  const executiveBlock = period("executive-block", `${TODAY}T09:00`, `${TODAY}T20:00`, { resource: "executive" });
  const executive = status({ periods: [executiveBlock] });
  assert.equal(executive.overall, "partial");
  assert.equal(executive.detail, "Business Class unavailable until 20:00. Saloon, Estate and 7-Seater available.");
  assert.equal(
    rows(executive),
    "saloon=Available | estate=Available | minibus=Available | executive=Unavailable until 20:00",
  );
  assert.equal(executive.vehicleOnlyRestriction, true);
  console.log("OK  Business Class block: amber, Business Class named");

  const ownClosed = period("own-diary", `${TODAY}T09:00`, `${TODAY}T18:00`);
  const own = status({ periods: [ownClosed] });
  assert.equal(own.overall, "partial", "the 7-Seater and Business Class are still open, so it is not red");
  assert.equal(own.detail, "Saloon and Estate unavailable until 18:00. 7-Seater and Business Class available.");
  assert.equal(
    rows(own),
    "saloon=Unavailable until 18:00 | estate=Unavailable until 18:00 | minibus=Available | executive=Available",
  );
  assert.equal(own.ownerDiaryState, "unavailable");
  assert.equal(own.vehicleOnlyRestriction, false);
  console.log("OK  a period with no vehicle named closes Saloon and Estate only");

  // A weekly rule ("every Wednesday 09:00 to 17:00") is his own diary too. TODAY is a Wednesday.
  const everyWednesday = buildUnavailableTimeRule(
    { id: "every-wednesday", repeat: "recurring", effect: "unavailable", weekdays: [3], startTime: "09:00", endTime: "17:00" },
    new Date(SAVED),
  );
  assert.ok(everyWednesday);
  const weekly = status({ rules: [everyWednesday] });
  assert.equal(weekly.detail, "Saloon and Estate unavailable until 17:00. 7-Seater and Business Class available.");
  assert.equal(status({ rules: [everyWednesday] }, at(TOMORROW, "10:48")).overall, "available", "Thursday is not a Wednesday");
  assert.equal(status({ rules: [everyWednesday] }, at(TODAY, "17:00")).overall, "available");
  console.log("OK  a weekly rule closes Saloon and Estate on its day only");

  const both = status({ periods: [sevenSeaterDay, executiveBlock] });
  assert.equal(
    both.detail,
    "7-Seater unavailable until tomorrow 00:00. Business Class unavailable until 20:00. Saloon and Estate available.",
  );
  console.log("OK  two single-vehicle blocks: each named with its own time");
}

/* ------------------------------------------------------------------ 4. quick blocks */

console.log("\n=== Quick blocks close his own diary (Saloon and Estate) ===");
{
  for (const [hours, until] of [[1, "11:48"], [2, "12:48"], [4, "14:48"]] as const) {
    const rule = buildQuickBlockRule("hours", hours, NOW);
    assert.ok(rule);
    const overview = status({ rules: [rule] });
    assert.equal(overview.overall, "partial");
    assert.equal(overview.detail, `Saloon and Estate unavailable until ${until}. 7-Seater and Business Class available.`);
    assert.equal(
      rows(overview),
      `saloon=Unavailable until ${until} | estate=Unavailable until ${until} | minibus=Available | executive=Available`,
    );
    assert.equal(overview.ownerDiaryState, "unavailable");
    assert.equal(overview.vehicleOnlyRestriction, false);
  }
  console.log("OK  1, 2 and 4 hours");

  const rest = buildQuickBlockRule("rest_of_today", 0, NOW);
  assert.ok(rest);
  assert.equal(
    rows(status({ rules: [rest] })),
    "saloon=Unavailable until tomorrow 00:00 | estate=Unavailable until tomorrow 00:00 | minibus=Available | executive=Available",
  );
  const wholeDay = buildQuickBlockRule("whole_day", 0, NOW);
  assert.ok(wholeDay);
  assert.equal(row(status({ rules: [wholeDay] }), "saloon").statusText, "Unavailable until tomorrow 00:00");
  const until = buildUntilAvailableRule(`${TOMORROW}T04:00`, NOW);
  assert.ok(until);
  assert.equal(row(status({ rules: [until] }), "estate").statusText, "Unavailable until tomorrow 04:00");
  const laterDate = buildUntilAvailableRule(`${DAY_AFTER}T08:00`, NOW);
  assert.ok(laterDate);
  assert.equal(row(status({ rules: [laterDate] }), "saloon").statusText, "Unavailable until Fri 12 Feb 08:00");
  console.log("OK  rest of today, whole day, until tomorrow 04:00, until a later date");

  // "Available now" ends his active quick blocks (the Worker runs clearActiveQuickBlocks).
  const cleared = clearActiveQuickBlocks([rest, until], NOW);
  assert.equal(rows(status({ rules: cleared })), ALL_AVAILABLE);
  assert.equal(status({ rules: cleared }).overall, "available");
  console.log("OK  'Available now' ends them: green again");

  // The morning of 26 Dec 2026: quick blocks pressed and lifted while the 7-Seater block ran.
  const sevenSeaterDay = period("seven-seater-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  const during = status({ rules: [rest], periods: [sevenSeaterDay] });
  assert.equal(during.overall, "partial", "Business Class is still open");
  assert.equal(
    during.detail,
    "Saloon, Estate and 7-Seater unavailable until tomorrow 00:00. Business Class available.",
  );
  const lifted = status({ rules: clearActiveQuickBlocks([rest], NOW), periods: [sevenSeaterDay] });
  assert.equal(lifted.overall, "partial");
  assert.equal(lifted.detail, "7-Seater unavailable until tomorrow 00:00. Saloon, Estate and Business Class available.");
  assert.equal(lifted.ownerDiaryState, "available", "'Available now' did its job; what remains is the 7-Seater's own block");
  assert.equal(lifted.vehicleOnlyRestriction, true);
  console.log("OK  lifting his own block leaves the 7-Seater block shown as the 7-Seater's");
}

/* ------------------------------------------------------------------ 5. request only */

console.log("\n=== Request only is shown for the vehicle it applies to ===");
{
  const requestRule = ownerRule("request-rule", `${TODAY}T09:00`, `${TODAY}T15:00`, "request_only");
  const byRule = status({ rules: [requestRule] });
  assert.equal(byRule.overall, "partial");
  assert.equal(byRule.detail, "Saloon and Estate request only until 15:00. 7-Seater and Business Class available.");
  assert.equal(
    rows(byRule),
    "saloon=Request only until 15:00 | estate=Request only until 15:00 | minibus=Available | executive=Available",
  );
  assert.equal(row(byRule, "saloon").state, "request_only");
  assert.equal(row(byRule, "saloon").stateLabel, "Request only");
  assert.equal(row(byRule, "saloon").untilText, "until 15:00");
  assert.equal(byRule.ownerDiaryState, "request_only");

  const requestPeriod = period("request-period", `${TODAY}T09:00`, `${TODAY}T15:00`, { mode: "request_only" });
  assert.equal(rows(status({ periods: [requestPeriod] })), rows(byRule));

  // A period saved before the two kinds existed has no kind: it stays request only, never a hard block.
  const noKind: OwnerAvailabilityPeriod = { id: "old-period", startLocal: `${TODAY}T09:00`, endLocal: `${TODAY}T15:00` };
  assert.equal(row(status({ periods: [noKind] }), "saloon").statusText, "Request only until 15:00");
  console.log("OK  his own diary: request-only rule, request-only period, period with no kind");

  const sevenSeaterRequest = period("seven-request", `${TODAY}T08:00`, `${TOMORROW}T08:00`, { mode: "request_only", resource: "minibus" });
  const seven = status({ periods: [sevenSeaterRequest] });
  assert.equal(seven.overall, "partial");
  assert.equal(seven.detail, "7-Seater request only until tomorrow 08:00. Saloon, Estate and Business Class available.");
  assert.equal(row(seven, "minibus").state, "request_only");
  console.log("OK  7-Seater request only");

  // Business Class has no request path through a block: the Worker refuses it in either kind of period.
  const executiveRequest = period("executive-request", `${TODAY}T08:00`, `${TODAY}T16:00`, { mode: "request_only", resource: "executive" });
  const executive = status({ periods: [executiveRequest] });
  assert.equal(row(executive, "executive").state, "unavailable");
  assert.equal(row(executive, "executive").statusText, "Unavailable until 16:00");
  console.log("OK  Business Class inside either kind of period: unavailable, as the Worker treats it");

  // Request only everywhere it can be: still amber, never green and never red.
  const everywhere = status({ rules: [requestRule], periods: [sevenSeaterRequest] });
  assert.equal(everywhere.overall, "partial");
  assert.equal(
    everywhere.detail,
    "Saloon and Estate request only until 15:00. 7-Seater request only until tomorrow 08:00. Business Class available.",
  );
  console.log("OK  request only is amber: not green, not red");
}

/* ------------------------------------------------------------------ 6. overlapping blocks */

console.log("\n=== Overlapping blocks ===");
{
  // Two of his own blocks that overlap run as one.
  const first = ownerRule("first", `${TODAY}T09:00`, `${TODAY}T12:00`);
  const second = ownerRule("second", `${TODAY}T11:00`, `${TODAY}T14:00`);
  assert.equal(row(status({ rules: [first, second] }), "saloon").statusText, "Unavailable until 14:00");
  // A rule and a period that meet end to end run as one too.
  const meets = period("meets", `${TODAY}T14:00`, `${TODAY}T17:30`);
  assert.equal(row(status({ rules: [first, second], periods: [meets] }), "estate").statusText, "Unavailable until 17:30");
  // Two 7-Seater periods that overlap.
  const sevenA = period("seven-a", `${TODAY}T08:00`, `${TODAY}T13:00`, { resource: "minibus" });
  const sevenB = period("seven-b", `${TODAY}T12:00`, `${TODAY}T19:00`, { resource: "minibus" });
  assert.equal(row(status({ periods: [sevenA, sevenB] }), "minibus").statusText, "Unavailable until 19:00");
  console.log("OK  blocks on one diary that overlap or meet end at the last of them");

  // A hard block inside a request-only window: unavailable wins, then request only resumes.
  const window = ownerRule("window", `${TODAY}T09:00`, `${TODAY}T15:00`, "request_only");
  const hard = ownerRule("hard", `${TODAY}T10:00`, `${TODAY}T12:00`);
  assert.equal(row(status({ rules: [window, hard] }), "saloon").statusText, "Unavailable until 12:00");
  assert.equal(row(status({ rules: [window, hard] }, at(TODAY, "12:30")), "saloon").statusText, "Request only until 15:00");
  assert.equal(row(status({ rules: [window, hard] }, at(TODAY, "15:00")), "saloon").statusText, "Available");
  console.log("OK  unavailable beats request only while both run");

  // Blocks on different diaries never merge: each vehicle keeps its own end time.
  const own = ownerRule("own", `${TODAY}T09:00`, `${TODAY}T18:00`);
  const seven = period("seven", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  const two = status({ rules: [own], periods: [seven] });
  assert.equal(two.overall, "partial");
  assert.equal(
    two.detail,
    "Saloon and Estate unavailable until 18:00. 7-Seater unavailable until tomorrow 00:00. Business Class available.",
  );
  console.log("OK  blocks on different vehicles keep their own times");

  // Red: every vehicle blocked. It lasts until the first one comes back.
  const executive = period("executive", `${TODAY}T08:00`, `${TODAY}T20:00`, { resource: "executive" });
  const all = status({ rules: [own], periods: [seven, executive] });
  assert.equal(all.overall, "unavailable");
  assert.equal(all.headline, "UNAVAILABLE UNTIL 18:00");
  assert.equal(all.detail, "Customers cannot book any vehicle until 18:00.");
  assert.equal(
    rows(all),
    "saloon=Unavailable until 18:00 | estate=Unavailable until 18:00 | minibus=Unavailable until tomorrow 00:00 | executive=Unavailable until 20:00",
  );
  const afterSix = status({ rules: [own], periods: [seven, executive] }, at(TODAY, "18:00"));
  assert.equal(afterSix.overall, "partial");
  assert.equal(
    afterSix.detail,
    "7-Seater unavailable until tomorrow 00:00. Business Class unavailable until 20:00. Saloon and Estate available.",
  );
  console.log("OK  red only when all four are blocked, until the first comes back");

  const sameEnd = status({
    rules: [buildQuickBlockRule("rest_of_today", 0, NOW)!],
    periods: [seven, period("executive-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "executive" })],
  });
  assert.equal(sameEnd.overall, "unavailable");
  assert.equal(sameEnd.headline, "UNAVAILABLE UNTIL TOMORROW 00:00");
  assert.equal(sameEnd.detail, "Customers cannot book any vehicle until tomorrow 00:00.");
  console.log("OK  all four blocked to midnight: UNAVAILABLE UNTIL TOMORROW 00:00");

  // One request-only vehicle is enough to keep it from red.
  const request = period("seven-request", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { mode: "request_only", resource: "minibus" });
  const almost = status({ rules: [own], periods: [request, executive] });
  assert.equal(almost.overall, "partial");
  assert.equal(
    almost.detail,
    "Saloon and Estate unavailable until 18:00. 7-Seater request only until tomorrow 00:00. Business Class unavailable until 20:00.",
  );
  console.log("OK  a vehicle customers can still request keeps the status amber");
}

/* ------------------------------------------------------------------ 7. expired, switched off, not started */

console.log("\n=== Expired, switched-off and future restrictions do not count ===");
{
  const ended = period("ended", `${TODAY}T06:00`, `${TODAY}T10:47`, { resource: "minibus" });
  const endedOwn = ownerRule("ended-own", `${YESTERDAY}T09:00`, `${TODAY}T10:00`);
  const endedExecutive = period("ended-executive", `${YESTERDAY}T00:00`, `${TODAY}T00:00`, { resource: "executive" });
  assert.equal(rows(status({ rules: [endedOwn], periods: [ended, endedExecutive] })), ALL_AVAILABLE);
  console.log("OK  blocks that have ended (one of them a minute ago)");

  const off = { ...ownerRule("off", `${TODAY}T09:00`, `${TODAY}T18:00`), enabled: false };
  assert.equal(status({ rules: [off] }).overall, "available");
  console.log("OK  a block that is switched off");

  const soon = period("soon", `${TODAY}T10:49`, `${TODAY}T16:00`, { resource: "minibus" });
  const later = ownerRule("later", `${TOMORROW}T09:00`, `${TOMORROW}T18:00`);
  assert.equal(rows(status({ rules: [later], periods: [soon] })), ALL_AVAILABLE);
  assert.equal(row(status({ rules: [later], periods: [soon] }, at(TODAY, "10:49")), "minibus").statusText, "Unavailable until 16:00");
  console.log("OK  a block that has not started yet, then the minute it starts");

  // The day after a 7-Seater day block, nothing is left of it.
  const sevenSeaterDay = period("seven-seater-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  assert.equal(status({ periods: [sevenSeaterDay] }, at(TOMORROW, "09:13")).overall, "available");
  console.log("OK  the morning after a day block: green");
}

/* ------------------------------------------------------------------ 8. midnight and the clock changes */

console.log("\n=== Midnight ===");
{
  const sevenSeaterDay = period("seven-seater-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  const seven = (when: Date) => row(status({ periods: [sevenSeaterDay] }, when), "minibus").statusText;
  assert.equal(seven(at(YESTERDAY, "23:59")), "Available", "the minute before it starts");
  assert.equal(seven(at(TODAY, "00:00")), "Unavailable until tomorrow 00:00", "the start is included");
  assert.equal(seven(at(TODAY, "23:59")), "Unavailable until tomorrow 00:00");
  assert.equal(seven(at(TOMORROW, "00:00")), "Available", "the end is not included");
  console.log("OK  a day block runs from 00:00 up to, not including, the next 00:00");

  // A block across midnight: "tomorrow 04:00" before midnight, "04:00" after it.
  const overnight = ownerRule("overnight", `${TODAY}T22:00`, `${TOMORROW}T04:00`);
  const saloon = (when: Date) => row(status({ rules: [overnight] }, when), "saloon").statusText;
  assert.equal(saloon(at(TODAY, "21:59")), "Available");
  assert.equal(saloon(at(TODAY, "23:30")), "Unavailable until tomorrow 04:00");
  assert.equal(saloon(at(TOMORROW, "00:00")), "Unavailable until 04:00");
  assert.equal(saloon(at(TOMORROW, "03:59")), "Unavailable until 04:00");
  assert.equal(saloon(at(TOMORROW, "04:00")), "Available");
  console.log("OK  a block across midnight changes its wording at midnight and ends on time");

  // "Rest of today" pressed a minute before midnight.
  const lastMinute = buildQuickBlockRule("rest_of_today", 0, at(TODAY, "23:59"));
  assert.ok(lastMinute);
  assert.equal(row(status({ rules: [lastMinute] }, at(TODAY, "23:59")), "saloon").statusText, "Unavailable until tomorrow 00:00");
  assert.equal(status({ rules: [lastMinute] }, at(TOMORROW, "00:00")).overall, "available");
  console.log("OK  'Rest of today' at 23:59 ends at midnight");

  // Red turning amber at midnight: his own block ends, the 7-Seater's and Business Class's carry on.
  const own = ownerRule("own-to-midnight", `${TODAY}T09:00`, `${TOMORROW}T00:00`);
  const sevenTwoDays = period("seven-two-days", `${TODAY}T00:00`, `${DAY_AFTER}T00:00`, { resource: "minibus" });
  const executiveTwoDays = period("executive-two-days", `${TODAY}T00:00`, `${DAY_AFTER}T00:00`, { resource: "executive" });
  const before = status({ rules: [own], periods: [sevenTwoDays, executiveTwoDays] }, at(TODAY, "23:59"));
  assert.equal(before.overall, "unavailable");
  assert.equal(before.headline, "UNAVAILABLE UNTIL TOMORROW 00:00");
  assert.equal(row(before, "minibus").statusText, "Unavailable until Fri 12 Feb 00:00");
  const after = status({ rules: [own], periods: [sevenTwoDays, executiveTwoDays] }, at(TOMORROW, "00:00"));
  assert.equal(after.overall, "partial");
  assert.equal(after.detail, "7-Seater and Business Class unavailable until tomorrow 00:00. Saloon and Estate available.");
  console.log("OK  red becomes amber at midnight, and 'Fri 12 Feb' becomes 'tomorrow'");
}

console.log("\n=== The clock changes ===");
{
  // Spring: Sunday 28 March 2027 has 23 hours (01:00 becomes 02:00).
  const springNight = ownerRule("spring-night", "2027-03-27T22:00", "2027-03-28T04:00");
  const spring = (ymd: string, hm: string) => row(status({ rules: [springNight] }, at(ymd, hm)), "saloon").statusText;
  assert.equal(spring("2027-03-27", "23:30"), "Unavailable until tomorrow 04:00");
  assert.equal(spring("2027-03-28", "00:30"), "Unavailable until 04:00");
  assert.equal(spring("2027-03-28", "03:30"), "Unavailable until 04:00");
  assert.equal(spring("2027-03-28", "04:00"), "Available");
  const springDay = period("spring-day", "2027-03-28T00:00", "2027-03-29T00:00", { resource: "minibus" });
  assert.equal(row(status({ periods: [springDay] }, at("2027-03-28", "23:59")), "minibus").statusText, "Unavailable until tomorrow 00:00");
  assert.equal(status({ periods: [springDay] }, at("2027-03-29", "00:00")).overall, "available");
  // Autumn: Sunday 31 October 2027 has 25 hours (02:00 becomes 01:00).
  const autumnDay = period("autumn-day", "2027-10-31T00:00", "2027-11-01T00:00", { resource: "minibus" });
  assert.equal(row(status({ periods: [autumnDay] }, at("2027-10-31", "00:00")), "minibus").statusText, "Unavailable until tomorrow 00:00");
  assert.equal(row(status({ periods: [autumnDay] }, at("2027-10-31", "23:59")), "minibus").statusText, "Unavailable until tomorrow 00:00");
  assert.equal(status({ periods: [autumnDay] }, at("2027-11-01", "00:00")).overall, "available");
  assert.equal(status({ periods: [autumnDay] }, at("2027-10-30", "23:59")).overall, "available");
  console.log("OK  the 23-hour day in March and the 25-hour day in October");
}

/* ------------------------------------------------------------------ how each vehicle is sold */

console.log("\n=== On request and Not offered online ===");
{
  const sold = (seven: { on: boolean; request: boolean }, business: { on: boolean; request: boolean; miles: number }) => {
    const settings = defaultOwnerPricingSettings();
    settings.minibus = { ...settings.minibus, publicEnabled: seven.on, requestQuote: seven.request };
    settings.executive = { ...settings.executive, publicEnabled: business.on, requestQuote: business.request, instantFromMiles: business.miles };
    return settings;
  };
  let compared = 0;
  for (const sevenOn of [true, false]) for (const sevenRequest of [true, false])
    for (const businessOn of [true, false]) for (const businessRequest of [true, false]) for (const miles of [0, 50]) {
      const settings = sold({ on: sevenOn, request: sevenRequest }, { on: businessOn, request: businessRequest, miles });
      const selling = ownerVehiclesSelling(settings);
      const offered = enabledVehicleTypesForQuote(ownerPricingEngineOptions(settings)) as string[];
      for (const vehicle of OWNER_AVAILABILITY_VEHICLES) {
        assert.equal(selling[vehicle.key].offered, offered.includes(vehicle.vehicleType), `${vehicle.label}: offered as the website offers it`);
        compared += 1;
      }
      assert.equal(selling.saloon.label, null);
      assert.equal(selling.estate.label, null);
      assert.equal(selling.minibus.label, !sevenOn ? "Not offered online" : sevenRequest ? "On request" : null);
      const shortNeedsQuote = businessRequest || businessClassShortJourneyNeedsQuote(settings, 10);
      const longNeedsQuote = businessRequest || businessClassShortJourneyNeedsQuote(settings, 200);
      assert.equal(
        selling.executive.label,
        !businessOn ? "Not offered online" : longNeedsQuote ? "On request" : shortNeedsQuote ? `On request under ${miles} miles` : null,
      );
    }
  console.log(`OK  ${compared} vehicle and switch combinations, each the same as the website's own choice of vehicles`);

  const view = (settings: ReturnType<typeof sold>, input: { rules?: SmartAvailabilityRule[]; periods?: OwnerAvailabilityPeriod[] }) =>
    resolveCurrentAvailabilityStatusByVehicle({ rules: input.rules ?? [], legacyPeriods: input.periods ?? [], selling: ownerVehiclesSelling(settings), now: NOW });
  const both = sold({ on: true, request: true }, { on: true, request: true, miles: 50 });
  const own = ownerRule("sold-own", `${TODAY}T09:00`, `${TODAY}T18:00`);
  const seven = period("sold-seven", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  const business = period("sold-business", `${TODAY}T09:00`, `${TODAY}T20:00`, { resource: "executive" });

  const clear = view(both, {});
  assert.equal(clear.overall, "available", "being sold on request is not a restriction");
  assert.equal(clear.detail, "All vehicles available. 7-Seater and Business Class on request.");
  const sevenBlocked = view(both, { periods: [seven] });
  assert.equal(sevenBlocked.detail, "7-Seater unavailable until tomorrow 00:00. Saloon and Estate available. Business Class available on request.");
  const ownBlocked = view(both, { rules: [own] });
  assert.equal(ownBlocked.overall, "partial", "a quick block or rule still closes Saloon and Estate only");
  assert.equal(ownBlocked.detail, "Saloon and Estate unavailable until 18:00. 7-Seater and Business Class available on request.");
  assert.equal(view(sold({ on: true, request: false }, { on: true, request: false, miles: 50 }), { rules: [own] }).detail,
    "Saloon and Estate unavailable until 18:00. 7-Seater available. Business Class available, on request under 50 miles.");
  assert.equal(view(sold({ on: true, request: false }, { on: true, request: false, miles: 0 }), {}).detail, "All vehicles available. Customers can book normally.");

  const noSeven = sold({ on: false, request: true }, { on: true, request: true, miles: 50 });
  const noSevenBlocked = view(noSeven, { periods: [seven] });
  assert.equal(noSevenBlocked.overall, "available", "a block on a vehicle nobody can pick changes nothing for customers");
  assert.equal(noSevenBlocked.vehicleOnlyRestriction, false);
  assert.equal(noSevenBlocked.detail, "All vehicles you offer online are available. Business Class on request. 7-Seater not offered online.");
  const neither = sold({ on: false, request: false }, { on: false, request: false, miles: 50 });
  const red = view(neither, { rules: [own] });
  assert.equal(red.overall, "unavailable", "red when every vehicle offered is blocked");
  assert.equal(red.headline, "UNAVAILABLE UNTIL 18:00");
  assert.equal(red.detail, "Customers cannot book any vehicle until 18:00. 7-Seater and Business Class not offered online.");
  const notOfferedEndsFirst = view(noSeven, { rules: [own], periods: [period("early", `${TODAY}T00:00`, `${TODAY}T12:00`, { resource: "minibus" }), business] });
  assert.equal(notOfferedEndsFirst.headline, "UNAVAILABLE UNTIL 18:00", "a vehicle not offered never sets the time");

  const html = renderToStaticMarkup(React.createElement(OwnerVehicleAvailabilityRows, { overview: noSevenBlocked }));
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(text, "Saloon Available Estate Available 7-Seater Not offered online Business Class On request Available");
  assert.match(html, /data-vehicle="minibus" data-vehicle-state="not_offered"/);

  // The labels never change a vehicle's own status or time.
  for (const settings of [both, noSeven, neither]) {
    const input = { rules: [own], periods: [seven, business] };
    assert.equal(rows(view(settings, input)), rows(status(input)));
  }
  console.log("OK  labels, headline and wording; a label is never a block, a switched-off vehicle is never counted");
}

console.log("\n=== Nothing is claimed until it is loaded ===");
{
  const base = { selling: null, now: NOW };
  const day = period("load-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" });
  assert.equal(resolveOwnerAvailabilityView({ ...base, rules: null, periods: null, settled: false }).overall, "checking");
  for (const missing of [{ rules: null, periods: [] }, { rules: [], periods: null }, { rules: null, periods: null }]) {
    const view = resolveOwnerAvailabilityView({ ...base, ...missing, settled: true });
    assert.equal(view.overall, "unknown", "a failed load is never green");
    assert.equal(view.headline, "STATUS NOT LOADED");
    assert.equal(view.vehicles.length, 0);
  }
  assert.deepEqual(resolveOwnerAvailabilityView({ ...base, rules: [], periods: [day], selling: ownerVehiclesSelling(defaultOwnerPricingSettings()), settled: true }),
    resolveCurrentAvailabilityStatusByVehicle({ rules: [], legacyPeriods: [day], selling: ownerVehiclesSelling(defaultOwnerPricingSettings()), now: NOW }));

  // Second review, 26 Dec 2026: Fares & pricing cannot be read, so what customers can book is not claimed.
  const outage = (rules: SmartAvailabilityRule[], periods: UnavailablePeriod[]) => resolveOwnerAvailabilityView({ ...base, rules, periods, settled: true });
  const NOTE = "Could not load which vehicles are on request or not offered online, so this does not say what customers can book.";
  const closed = ownerRule("outage-own", `${TODAY}T09:00`, `${TODAY}T18:00`);
  // The 7-Seater and Business Class may be switched off with their diaries open: nothing would be offered.
  const ownClosed = outage([closed], []);
  assert.equal(ownClosed.overall, "unconfirmed", "not PARTIALLY AVAILABLE");
  assert.equal(ownClosed.headline, "ONLINE STATUS NOT CONFIRMED");
  assert.equal(ownClosed.detail, `Saloon and Estate unavailable until 18:00. 7-Seater and Business Class not blocked. ${NOTE}`);
  const allOpen = outage([], []);
  assert.equal(allOpen.overall, "unconfirmed", "not AVAILABLE NOW");
  assert.equal(allOpen.detail, `Saloon, Estate, 7-Seater and Business Class not blocked. ${NOTE}`);
  for (const view of [ownClosed, allOpen]) {
    assert.doesNotMatch(`${view.headline} ${view.detail} ${view.vehicles.map((v) => v.statusText).join(" ")}`, /\bavailable\b|book normally/i);
  }
  assert.equal(allOpen.vehicles.every((vehicle) => vehicle.statusText === "Not blocked"), true);
  const allClosed = outage([closed], [day, period("outage-exec", `${TODAY}T00:00`, `${TODAY}T12:00`, { resource: "executive" })]);
  assert.equal(allClosed.overall, "unavailable", "every diary closed: nothing can be booked whatever is offered");
  assert.equal(allClosed.headline, "UNAVAILABLE", "no time: the first back may be a vehicle that is not offered");
  assert.match(allClosed.detail, /Customers cannot book any vehicle now\.$/);
  console.log("OK  Fares & pricing not read: diaries described, nothing claimed about online booking");

  const older = { updatedAt: "2027-02-10T10:00:00.000Z", n: 1 };
  const newer = { updatedAt: "2027-02-10T10:05:00.000Z", n: 2 };
  assert.equal(newerByUpdatedAt(newer, older), newer, "an older copy never replaces a newer one");
  assert.equal(newerByUpdatedAt(older, newer), newer);
  assert.equal(newerByUpdatedAt(older, { ...older }), older, "the same copy is kept, so nothing is redrawn");
  assert.equal(newerByUpdatedAt(null, older), older);
  assert.equal(newerByUpdatedAt(older, null), older);
  console.log("OK  checking, not loaded, and newest copy wins");

  // Review, 26 Dec 2026, point 1: a request from the screen just left comes back after a save.
  const T = NOW.getTime();
  const smart = (updatedAt: string, rules: SmartAvailabilityRule[]) => ({ rules, exceptions: [], links: [], updatedAt }) as unknown as NonNullable<OwnerAvailabilityLoad["smart"]>;
  const saved = (updatedAt: string, unavailablePeriods: UnavailablePeriod[]) => ({ unavailablePeriods, updatedAt }) as unknown as NonNullable<OwnerAvailabilityLoad["settings"]>;
  const pricingAt = (version: number) => ({ ...defaultOwnerPricingSettings(), version });
  const store = createOwnerAvailabilityStore();
  store.open("key-a");
  const beforeSave = { smart: smart("2027-02-10T10:00:00.000Z", []), settings: saved("2027-02-10T10:00:00.000Z", []), pricing: pricingAt(7) };
  store.merge("key-a", beforeSave, T, true);
  const afterSave = smart("2027-02-10T10:47:00.000Z", [ownerRule("late-block", `${TODAY}T09:00`, `${TODAY}T18:00`)]);
  const newPeriods = saved("2027-02-10T10:47:30.000Z", [day]);
  store.merge("key-a", { smart: afterSave }, T + 1_000, false);
  store.merge("key-a", { settings: newPeriods, pricing: pricingAt(8) }, T + 2_000, false);
  store.merge("key-a", beforeSave, T + 9_000, true);
  const held = store.get("key-a");
  assert.equal(held.smart, afterSave, "the late older answer does not undo the quick block");
  assert.equal(held.settings, newPeriods, "nor a newer saved period");
  assert.equal(held.pricing?.version, 8, "nor newer pricing switches");
  assert.equal(held.loadedAt, T, "a rejected older answer does not make the held copy look newly checked");
  store.merge("key-a", { smart: afterSave, settings: beforeSave.settings }, T + 9_500, true);
  assert.equal(store.get("key-a").loadedAt, T, "nor one that is older in part");
  assert.equal(held.pricingLoadedAt, T + 2_000, "nor older pricing");
  store.merge("key-a", { smart: afterSave, settings: newPeriods, pricing: pricingAt(8) }, T + 9_900, true);
  assert.equal(store.get("key-a").loadedAt, T + 9_900, "the same copy read again does confirm it");
  assert.equal(store.get("key-a").pricingLoadedAt, T + 9_900);
  store.open("key-b");
  store.merge("key-a", beforeSave, T + 10_000, true);
  assert.equal(store.get("key-b").smart, null, "an answer for another owner key is dropped");
  assert.equal(store.get("key-a").smart, null);
  console.log("OK  a late older answer from the previous screen changes nothing");

  // Point 2: the pricing read keeps failing while the others carry on.
  const pricingFails = createOwnerAvailabilityStore();
  pricingFails.open("key");
  pricingFails.merge("key", beforeSave, T, true);
  for (let at = T + 120_000; at <= T + OWNER_AVAILABILITY_STALE_MS; at += 120_000) {
    pricingFails.merge("key", { smart: beforeSave.smart, settings: beforeSave.settings }, at, true);
  }
  const later = T + OWNER_AVAILABILITY_STALE_MS;
  assert.equal(isRecentlyLoaded(pricingFails.get("key").pricingLoadedAt, later - 1), true, "kept through a short failure");
  assert.equal(isRecentlyLoaded(pricingFails.get("key").pricingLoadedAt, later), false, "then the labels are no longer trusted");
  assert.equal(isRecentlyLoaded(pricingFails.get("key").loadedAt, later), true, "while the status itself stays current");
  console.log("OK  labels are timed separately and expire if Fares & pricing cannot be read");
}

/* ------------------------------------------------------------------ 9. agreement with the website */

/** Invented storage for the Worker's own gate. Nothing outside this script is read or written. */
function memoryKv(initial: Record<string, unknown>) {
  const data = new Map<string, string>();
  for (const [key, value] of Object.entries(initial)) data.set(key, JSON.stringify(value));
  return {
    async get(key: string, type?: string) {
      const raw = data.get(key);
      if (raw == null) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list(options?: { prefix?: string }) {
      return {
        keys: [...data.keys()].filter((key) => !options?.prefix || key.startsWith(options.prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: "",
      };
    },
  } as unknown as KVNamespace;
}

const CITY_CENTRE = { lat: 54.5964, lng: -5.9302 };
const AIRPORT = { lat: 54.6575, lng: -6.2158 };

/**
 * What the website decides for a pickup at `when` in that vehicle, asked three days ahead so it is an
 * ordinary booking and not a short-notice one. The customer gate is what the quote page and the payment
 * step run; the short-notice gate is what turns a booking into a request or refuses it.
 */
async function websiteSays(
  vehicleType: string,
  when: Date,
  rules: SmartAvailabilityRule[],
  periods: UnavailablePeriod[],
  /** Asked at another moment, with the owner's own notice settings: a short-notice booking. */
  asking: { at: Date; notice: number; lead: number } | null = null,
): Promise<CurrentAvailabilityState | "too_soon"> {
  const local = formatLondonLocalFromInstant(when);
  const tripDate = local.slice(0, 10);
  const tripTime = local.slice(11, 16);
  const asked = asking?.at ?? new Date(when.getTime() - 72 * 3_600_000);
  const notice = asking?.notice ?? 12;
  const gate = decideCustomerSmartAvailabilityGate({
    enforce: true,
    booking: {
      pickupLabel: "Belfast City Centre",
      dropoffLabel: "Belfast International Airport",
      tripDate,
      tripTime,
      vehicle: vehicleType,
      routeDurationMinutes: 30,
      pickupLat: CITY_CENTRE.lat,
      pickupLng: CITY_CENTRE.lng,
      dropoffLat: AIRPORT.lat,
      dropoffLng: AIRPORT.lng,
    },
    occupied: [],
    rules,
    exceptions: [],
    legacyPeriods: periods,
    config: DEFAULT_SMART_OPS_CONFIG,
    offerAlternatives: false,
    now: asked,
    noticeHours: notice,
  });
  const store = memoryKv({ "booking:settings": { unavailablePeriods: periods, minimumBookingNoticeHours: notice, ...(asking ? { minimumShortNoticeLeadHours: asking.lead } : {}) } });
  await saveSmartOpsState(store, { ...defaultSmartOpsState(), rules });
  const customer = fictionalCustomer(0);
  const shortNotice = await shouldForceShortNotice(
    store,
    {
      customerName: customer.name,
      customerEmail: customer.email,
      mobileNumber: customer.mobile,
      pickupLabel: "Belfast City Centre",
      dropoffLabel: "Belfast International Airport",
      tripDate,
      tripTime,
      passengers: 1,
      suitcases: "0",
      vehicle: vehicleType,
    } as PaidBookingDetails,
    asked,
  );
  if (gate.blocked || shortNotice.noAvailability) return "unavailable";
  if (shortNotice.tooSoon) return "too_soon";
  if (shortNotice.shortNotice) return "request_only";
  return "available";
}

/** The exception line: exactly the pickups the website takes as a request while a quick block runs. */
async function requestsDuringABlock() {
  console.log("\n=== Short-notice requests during a quick block ===");
  const D = "2027-02-17";
  const N = "2027-02-18";
  const block = (from: string, to: string) => ownerRule("short", from, to);
  const cases: Array<{ name: string; asked: Date; rules: SmartAvailabilityRule[]; periods?: UnavailablePeriod[]; notice?: number; lead?: number; expect: string[] }> = [
    { name: "block outlasts the notice", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: ["14:43-15:43"] },
    { name: "block ends inside the notice", asked: at(D, "18:13"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: ["19:13-20:00"] },
    { name: "block ends before the lead time", asked: at(D, "19:10"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: [] },
    { name: "longer notice and lead", asked: at(D, "08:00"), rules: [block(`${D}T07:00`, `${N}T00:00`)], notice: 12, lead: 3, expect: ["11:00-20:00"] },
    { name: "overnight, all of the same day", asked: at(D, "01:00"), rules: [block(`${D}T00:00`, `${N}T00:00`)], expect: ["07:30-00:00"] },
    { name: "late evening, into tomorrow", asked: at(D, "23:30"), rules: [block(`${D}T20:00`, `${N}T12:00`)], expect: [] },
    { name: "a saved full block stops requests", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("full", `${D}T00:00`, `${N}T00:00`)], expect: [] },
    { name: "a saved full block in the middle", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("mid", `${D}T15:00`, `${D}T15:20`)], expect: ["14:43-15:00", "15:20-15:43"] },
    { name: "a 7-Seater block changes nothing", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("seven", `${D}T00:00`, `${N}T00:00`, { resource: "minibus" })], expect: ["14:43-15:43"] },
    { name: "request only, not a block", asked: at(D, "13:43"), rules: [ownerRule("ask", `${D}T13:00`, `${D}T20:00`, "request_only")], expect: [] },
    { name: "nothing running", asked: at(D, "13:43"), rules: [], expect: [] },
  ];
  let compared = 0;
  for (const c of cases) {
    const notice = c.notice ?? 2;
    const lead = c.lead ?? 1;
    const runs = shortNoticeRequestsDuringBlock({ rules: c.rules, legacyPeriods: c.periods, noticeHours: notice, leadHours: lead, now: c.asked });
    const blockedNow = resolveCurrentAvailabilityStatus({ rules: c.rules, exceptions: [], legacyPeriods: [], now: c.asked });
    if (blockedNow.state === "unavailable") {
      const end = at(blockedNow.untilLocal!.slice(0, 10), blockedNow.untilLocal!.slice(11, 16)).getTime();
      for (let t = Math.ceil(c.asked.getTime() / 60_000) * 60_000; t < end; t += (t - c.asked.getTime() < 3 * 3_600_000 ? 1 : 5) * 60_000) {
        const pickup = new Date(t);
        const local = formatLondonLocalFromInstant(pickup);
        const shown = runs.some((run) => local >= run.from && local < run.to);
        for (const vehicle of ["Standard Saloon (1–4 passengers)", "Estate Car (1–4 passengers)"]) {
          const decided = await websiteSays(vehicle, pickup, c.rules, c.periods ?? [], { at: c.asked, notice, lead });
          assert.equal(shown, decided === "request_only", `${c.name}, pickup ${local}, ${vehicle}: the website says ${decided}`);
          assert.notEqual(decided, "available", `${c.name}, ${local}: never an ordinary booking during a block`);
          compared += 1;
        }
      }
    }
    assert.deepEqual(runs.map((run) => `${run.from.slice(11)}-${run.to.slice(11)}`), c.expect, c.name);
  }

  const view = (rules: SmartAvailabilityRule[], now: Date, notice: { noticeHours: number; leadHours: number } | null = { noticeHours: 2, leadHours: 1 }) =>
    resolveOwnerAvailabilityView({ rules, periods: [], selling: ownerVehiclesSelling(defaultOwnerPricingSettings()), notice, settled: true, now });
  const rules = [block(`${D}T13:43`, `${D}T20:00`)];
  const shown = view(rules, at(D, "18:13"));
  assert.equal(shown.requestNote, "Exception: Saloon and Estate pickups from 19:13 until 20:00 can still be requested, for you to approve.");
  const { requestNote: _note, ...rest } = shown;
  assert.deepEqual(rest, view(rules, at(D, "18:13"), null), "the line is added; nothing else on the page changes");
  assert.equal(view([], at(D, "18:13")).requestNote, undefined);
  console.log(`OK  ${compared} pickups, each the same as the website's own decision; the line appears only when one can be requested`);
}

async function agreementWithTheWebsite() {
  console.log("\n=== Each row agrees with what the website decides for that vehicle ===");
  const DAY = "2027-02-17";
  const NEXT = "2027-02-18";
  const PREVIOUS = "2027-02-16";
  const window = [`${DAY}T09:00`, `${DAY}T13:00`] as const;
  const scenarios: Array<{ name: string; rules: SmartAvailabilityRule[]; periods: UnavailablePeriod[]; times: Array<[string, string]> }> = [
    {
      name: "7-Seater blocked for the day",
      rules: [],
      periods: [period("s1", `${DAY}T00:00`, `${NEXT}T00:00`, { resource: "minibus" })],
      times: [[PREVIOUS, "18:00"], [DAY, "00:00"], [DAY, "11:00"], [DAY, "23:59"], [NEXT, "00:00"], [NEXT, "06:00"]],
    },
    { name: "Business Class blocked", rules: [], periods: [period("s2", ...window, { resource: "executive" })], times: [] },
    { name: "his own diary blocked by a rule", rules: [ownerRule("s3", ...window)], periods: [], times: [] },
    { name: "his own diary request only by a rule", rules: [ownerRule("s4", ...window, "request_only")], periods: [], times: [] },
    { name: "his own diary request only by a period", rules: [], periods: [period("s5", ...window, { mode: "request_only" })], times: [] },
    { name: "7-Seater request only", rules: [], periods: [period("s6", ...window, { mode: "request_only", resource: "minibus" })], times: [] },
    { name: "Business Class inside a request-only period", rules: [], periods: [period("s7", ...window, { mode: "request_only", resource: "executive" })], times: [] },
    { name: "his own diary blocked by a period", rules: [], periods: [period("s8", ...window)], times: [] },
    {
      name: "all four blocked",
      rules: [ownerRule("s9", ...window)],
      periods: [period("s9-seven", ...window, { resource: "minibus" }), period("s9-executive", ...window, { resource: "executive" })],
      times: [],
    },
    {
      name: "a weekly rule on his own diary, with Business Class blocked",
      rules: [buildUnavailableTimeRule({ id: "s11", repeat: "recurring", effect: "unavailable", weekdays: [3], startTime: "09:00", endTime: "13:00" }, new Date(SAVED))!],
      periods: [period("s11-executive", ...window, { resource: "executive" })],
      times: [],
    },
    {
      name: "a hard block inside a request-only window, with the 7-Seater blocked all day",
      rules: [ownerRule("s10-window", `${DAY}T08:00`, `${DAY}T14:00`, "request_only"), ownerRule("s10-hard", ...window)],
      periods: [period("s10-seven", `${DAY}T00:00`, `${NEXT}T00:00`, { resource: "minibus" })],
      times: [[DAY, "03:00"], [DAY, "08:00"], [DAY, "09:00"], [DAY, "11:00"], [DAY, "13:00"], [DAY, "13:30"], [DAY, "14:00"], [DAY, "20:00"]],
    },
  ];
  // Well before the window, its first minute, inside it, its end (not included) and well after it.
  const usual: Array<[string, string]> = [[DAY, "03:00"], [DAY, "09:00"], [DAY, "11:00"], [DAY, "13:00"], [DAY, "19:00"]];
  let compared = 0;
  const seen = new Set<CurrentAvailabilityState>();
  for (const scenario of scenarios) {
    for (const [ymd, hm] of scenario.times.length ? scenario.times : usual) {
      const when = at(ymd, hm);
      const overview = resolveCurrentAvailabilityStatusByVehicle({ rules: scenario.rules, legacyPeriods: scenario.periods, now: when });
      for (const vehicle of OWNER_AVAILABILITY_VEHICLES) {
        const shown = row(overview, vehicle.key).state;
        const decided = await websiteSays(vehicle.vehicleType, when, scenario.rules, scenario.periods);
        assert.equal(shown, decided, `${scenario.name}, ${ymd} ${hm}, ${vehicle.label}: the page says ${shown}, the website decides ${decided}`);
        seen.add(decided);
        compared += 1;
      }
      // Red exactly when the website refuses all four; green exactly when it takes all four.
      const decisions = await Promise.all(
        OWNER_AVAILABILITY_VEHICLES.map((vehicle) => websiteSays(vehicle.vehicleType, when, scenario.rules, scenario.periods)),
      );
      assert.equal(overview.overall === "unavailable", decisions.every((decision) => decision === "unavailable"), `${scenario.name}, ${ymd} ${hm}: red`);
      assert.equal(overview.overall === "available", decisions.every((decision) => decision === "available"), `${scenario.name}, ${ymd} ${hm}: green`);
    }
  }
  assert.deepEqual([...seen].sort(), ["available", "request_only", "unavailable"], "all three answers were met");
  assert.ok(compared >= 200, `compared ${compared} vehicle statuses`);
  console.log(`OK  ${compared} vehicle statuses over ${scenarios.length} sets of blocks, each the same as the website's own decision`);
}

/* ------------------------------------------------------------------ 10. the page */

function thePage() {
  console.log("\n=== The rows as they are drawn ===");
  {
    const overview = status({
      rules: [ownerRule("drawn-request", `${TODAY}T09:00`, `${TODAY}T15:00`, "request_only")],
      periods: [period("drawn-seven", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "minibus" })],
    });
    const html = renderToStaticMarkup(React.createElement(OwnerVehicleAvailabilityRows, { overview, className: "mt-4" }));
    assert.equal((html.match(/<li /g) ?? []).length, 4, "four rows");
    assert.match(html, /aria-label="Availability by vehicle"/);
    const order = ["saloon", "estate", "minibus", "executive"].map((key) => html.indexOf(`data-vehicle="${key}"`));
    assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1]!)), "Saloon, Estate, 7-Seater, Business Class, in that order");
    assert.match(html, /data-vehicle="saloon" data-vehicle-state="request_only"/);
    assert.match(html, /data-vehicle="estate" data-vehicle-state="request_only"/);
    assert.match(html, /data-vehicle="minibus" data-vehicle-state="unavailable"/);
    assert.match(html, /data-vehicle="executive" data-vehicle-state="available"/);
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    assert.equal(
      text,
      "Saloon Request only until 15:00 Estate Request only until 15:00 7-Seater Unavailable until tomorrow 00:00 Business Class Available",
    );
    console.log("OK  four rows, in order, each with its own status");
  }

  console.log("\n=== The page and the Home card use it; the booking code does not ===");
  {
    const panel = read("src/components/OwnerSmartAvailabilityPanel.tsx");
    assert.match(panel, /useOwnerAvailabilityStatus\(ownerKey\)/);
    assert.doesNotMatch(panel, /resolveCurrentAvailabilityStatus\(\{/, "the page no longer hands every period to the one status");
    assert.match(panel, /<OwnerVehicleAvailabilityRows overview=\{availability\}/);
    assert.match(panel, /data-availability-state=\{availability\.overall\}/);
    assert.match(panel, /"🟢 AVAILABLE NOW"/);
    assert.match(panel, /`🟠 \$\{availability\.headline\}`/);
    assert.match(panel, /`🔴 \$\{availability\.headline\}`/);
    assert.match(panel, /\{availability\.detail\}/);
    assert.match(panel, /OWNER_AVAILABILITY_SCOPE_NOTE/);
    assert.match(panel, /availability\.vehicleOnlyRestriction \? ` \$\{OWNER_AVAILABILITY_VEHICLE_BLOCKS_NOTE\}`/);
    // "Available now" ends his own blocks only, so it is picked out only when his own diary is closed.
    assert.match(panel, /emphasize: availability\.ownerDiaryState === "unavailable"/);

    const card = read("src/components/OwnerLiveAvailabilityCard.tsx");
    assert.match(card, /useOwnerAvailabilityStatus\(ownerKey\)/);
    for (const [name, source] of [["page", panel], ["card", card]] as const) {
      assert.doesNotMatch(source, /fetchBookingSettings|fetchSmartOpsState|fetchOwnerPricing/, `the ${name} has no loader of its own`);
    }
    const loader = read("src/lib/use-owner-availability-status.ts");
    assert.doesNotMatch(loader, /\bsave[A-Z]\w*\(|method:/, "the shared loader only reads");
    assert.match(loader, /isRecentlyLoaded\(known\.pricingLoadedAt, nowMs\) \? known\.pricing : null/);
    assert.match(loader, /selling: pricing \? ownerVehiclesSelling\(pricing\) : null/);
    assert.match(loader, /askedAt, true\);/, "timed from when it was asked for, not when it arrived");
    assert.doesNotMatch(card, /resolveCurrentAvailabilityStatus\(\{/);
    assert.match(card, /data-availability-state=\{status\.overall\}/);
    assert.doesNotMatch(card, /filterUnavailablePeriodsForResource/, "the card names a vehicle's block instead of leaving it out");
    console.log("OK  Availability page and Home card");

    // Display only: nothing that prices, books, pays or decides availability knows this file exists.
    const helper = read("src/lib/owner-vehicle-availability.ts");
    assert.doesNotMatch(helper, /\bfetch\(|workers\/|localStorage|sessionStorage/);
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (/\.(ts|tsx|mts|mjs|cjs|js)$/.test(entry.name) && /owner-vehicle-availability|OwnerVehicleAvailabilityRows|use-owner-availability-status|owner-availability-store/.test(read(rel))) users.push(rel);
      }
    };
    for (const dir of ["shared", "workers", "src"]) walk(dir);
    assert.deepEqual(users.sort(), [
      "src/components/OwnerLiveAvailabilityCard.tsx",
      "src/components/OwnerSmartAvailabilityPanel.tsx",
      "src/components/OwnerVehicleAvailabilityRows.tsx",
      "src/lib/use-owner-availability-status.ts",
    ]);
    console.log("OK  named only by the two dashboard components, their loader and the rows: nothing in shared/ or the Worker");
  }
}

agreementWithTheWebsite()
  .then(requestsDuringABlock)
  .then(() => {
    thePage();
    console.log("\nAll owner vehicle availability checks passed.");
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
