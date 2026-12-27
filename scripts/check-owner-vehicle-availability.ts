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
import OwnerAvailabilitySummary from "../src/components/OwnerAvailabilitySummary";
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
import { setOwnerMorningStart as setWorkerMorningStart } from "../workers/addresses/shared/owner-morning-start";
import { ownerMorningStartMinutes, setOwnerMorningStart } from "../shared/owner-morning-start";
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

const rowsOf = rows;

/**
 * The same facts as one sentence, put together only from what the screens draw (headline, rows and
 * note). The screens used to print this above the rows. It is kept here so every expectation about
 * which vehicle is restricted, until when, and how it is sold still has to come out of the rows.
 */
function said(overview: OwnerAvailabilityOverview): string {
  const join = (names: string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
  const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
  const group = (vehicles: OwnerAvailabilityOverview["vehicles"], words: (v: OwnerAvailabilityOverview["vehicles"][number]) => string) => {
    const groups = new Map<string, string[]>();
    for (const v of vehicles) groups.set(words(v), [...(groups.get(words(v)) ?? []), v.label]);
    return [...groups].map(([text, names]) => `${join(names)} ${text}.`);
  };
  const offered = overview.vehicles.filter((v) => v.offered);
  const off = overview.vehicles.filter((v) => !v.offered).map((v) => v.label);
  const notOffered = off.length ? [`${join(off)} not offered online.`] : [];
  const closed = group(offered.filter((v) => v.state !== "available"), (v) => lower(v.statusText));
  if (overview.overall === "unavailable") {
    const until = overview.headline.match(/ UNTIL (.+)$/)?.[1];
    const time = until && offered.map((v) => v.untilText!.replace(/^until /, "")).find((text) => text.toUpperCase() === until);
    assert.equal(Boolean(until), Boolean(time), "the time in the headline is one of the rows' times");
    return [`Customers cannot book any vehicle${time ? ` until ${time}` : overview.vehicles.length && until === undefined ? " now" : ""}.`, ...notOffered].join(" ");
  }
  if (overview.overall === "unconfirmed") {
    const open = overview.vehicles.filter((v) => v.statusText === "Not blocked").map((v) => v.label);
    return [...group(overview.vehicles.filter((v) => v.state !== "available"), (v) => lower(v.statusText)), ...(open.length ? [`${join(open)} not blocked.`] : []), overview.note].join(" ");
  }
  if (overview.overall === "available") {
    const labelled = group(offered.filter((v) => v.sellingLabel), (v) => lower(v.sellingLabel!));
    if (!labelled.length && !off.length) return "All vehicles available. Customers can book normally.";
    return [off.length ? "All vehicles you offer online are available." : "All vehicles available.", ...labelled, ...notOffered].join(" ");
  }
  if (overview.overall !== "partial") return overview.note ?? "";
  const open = group(offered.filter((v) => v.state === "available"), (v) =>
    !v.sellingLabel ? "available" : v.sellingLabel === "On request" ? "available on request" : `available, ${lower(v.sellingLabel)}`,
  );
  return [...closed, ...open, ...notOffered].join(" ");
}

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
  assert.equal(said(overview), "All vehicles available. Customers can book normally.");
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
  assert.equal(said(overview), "7-Seater unavailable until midnight tonight. Saloon, Estate and Business Class available.");
  assert.equal(
    rows(overview),
    "saloon=Available | estate=Available | minibus=Unavailable until midnight tonight | executive=Available",
  );
  assert.equal(row(overview, "minibus").untilLocal, `${TOMORROW}T00:00`);
  assert.equal(row(overview, "minibus").stateLabel, "Unavailable");
  assert.equal(row(overview, "minibus").untilText, "until midnight tonight");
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
  assert.equal(said(executive), "Business Class unavailable until 20:00. Saloon, Estate and 7-Seater available.");
  assert.equal(
    rows(executive),
    "saloon=Available | estate=Available | minibus=Available | executive=Unavailable until 20:00",
  );
  assert.equal(executive.vehicleOnlyRestriction, true);
  console.log("OK  Business Class block: amber, Business Class named");

  const ownClosed = period("own-diary", `${TODAY}T09:00`, `${TODAY}T18:00`);
  const own = status({ periods: [ownClosed] });
  assert.equal(own.overall, "partial", "the 7-Seater and Business Class are still open, so it is not red");
  assert.equal(said(own), "Saloon and Estate unavailable until 18:00. 7-Seater and Business Class available.");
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
  assert.equal(said(weekly), "Saloon and Estate unavailable until 17:00. 7-Seater and Business Class available.");
  assert.equal(status({ rules: [everyWednesday] }, at(TOMORROW, "10:48")).overall, "available", "Thursday is not a Wednesday");
  assert.equal(status({ rules: [everyWednesday] }, at(TODAY, "17:00")).overall, "available");
  console.log("OK  a weekly rule closes Saloon and Estate on its day only");

  const both = status({ periods: [sevenSeaterDay, executiveBlock] });
  assert.equal(
    said(both),
    "7-Seater unavailable until midnight tonight. Business Class unavailable until 20:00. Saloon and Estate available.",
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
    assert.equal(said(overview), `Saloon and Estate unavailable until ${until}. 7-Seater and Business Class available.`);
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
    "saloon=Unavailable until midnight tonight | estate=Unavailable until midnight tonight | minibus=Available | executive=Available",
  );
  const wholeDay = buildQuickBlockRule("whole_day", 0, NOW);
  assert.ok(wholeDay);
  assert.equal(row(status({ rules: [wholeDay] }), "saloon").statusText, "Unavailable until midnight tonight");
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
    said(during),
    "Saloon, Estate and 7-Seater unavailable until midnight tonight. Business Class available.",
  );
  const lifted = status({ rules: clearActiveQuickBlocks([rest], NOW), periods: [sevenSeaterDay] });
  assert.equal(lifted.overall, "partial");
  assert.equal(said(lifted), "7-Seater unavailable until midnight tonight. Saloon, Estate and Business Class available.");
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
  assert.equal(said(byRule), "Saloon and Estate request only until 15:00. 7-Seater and Business Class available.");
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
  assert.equal(said(seven), "7-Seater request only until tomorrow 08:00. Saloon, Estate and Business Class available.");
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
    said(everywhere),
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
    said(two),
    "Saloon and Estate unavailable until 18:00. 7-Seater unavailable until midnight tonight. Business Class available.",
  );
  console.log("OK  blocks on different vehicles keep their own times");

  // Red: every vehicle blocked. It lasts until the first one comes back.
  const executive = period("executive", `${TODAY}T08:00`, `${TODAY}T20:00`, { resource: "executive" });
  const all = status({ rules: [own], periods: [seven, executive] });
  assert.equal(all.overall, "unavailable");
  assert.equal(all.headline, "UNAVAILABLE UNTIL 18:00");
  assert.equal(said(all), "Customers cannot book any vehicle until 18:00.");
  assert.equal(
    rows(all),
    "saloon=Unavailable until 18:00 | estate=Unavailable until 18:00 | minibus=Unavailable until midnight tonight | executive=Unavailable until 20:00",
  );
  const afterSix = status({ rules: [own], periods: [seven, executive] }, at(TODAY, "18:00"));
  assert.equal(afterSix.overall, "partial");
  assert.equal(
    said(afterSix),
    "7-Seater unavailable until midnight tonight. Business Class unavailable until 20:00. Saloon and Estate available.",
  );
  console.log("OK  red only when all four are blocked, until the first comes back");

  const sameEnd = status({
    rules: [buildQuickBlockRule("rest_of_today", 0, NOW)!],
    periods: [seven, period("executive-day", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { resource: "executive" })],
  });
  assert.equal(sameEnd.overall, "unavailable");
  assert.equal(sameEnd.headline, "UNAVAILABLE UNTIL MIDNIGHT TONIGHT");
  assert.equal(said(sameEnd), "Customers cannot book any vehicle until midnight tonight.");
  console.log("OK  all four blocked to midnight: UNAVAILABLE UNTIL MIDNIGHT TONIGHT");

  // One request-only vehicle is enough to keep it from red.
  const request = period("seven-request", `${TODAY}T00:00`, `${TOMORROW}T00:00`, { mode: "request_only", resource: "minibus" });
  const almost = status({ rules: [own], periods: [request, executive] });
  assert.equal(almost.overall, "partial");
  assert.equal(
    said(almost),
    "Saloon and Estate unavailable until 18:00. 7-Seater request only until midnight tonight. Business Class unavailable until 20:00.",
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
  assert.equal(seven(at(TODAY, "00:00")), "Unavailable until midnight tonight", "the start is included");
  assert.equal(seven(at(TODAY, "23:59")), "Unavailable until midnight tonight");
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
  assert.equal(row(status({ rules: [lastMinute] }, at(TODAY, "23:59")), "saloon").statusText, "Unavailable until midnight tonight");
  assert.equal(status({ rules: [lastMinute] }, at(TOMORROW, "00:00")).overall, "available");
  console.log("OK  'Rest of today' at 23:59 ends at midnight");

  // Red turning amber at midnight: his own block ends, the 7-Seater's and Business Class's carry on.
  const own = ownerRule("own-to-midnight", `${TODAY}T09:00`, `${TOMORROW}T00:00`);
  const sevenTwoDays = period("seven-two-days", `${TODAY}T00:00`, `${DAY_AFTER}T00:00`, { resource: "minibus" });
  const executiveTwoDays = period("executive-two-days", `${TODAY}T00:00`, `${DAY_AFTER}T00:00`, { resource: "executive" });
  const before = status({ rules: [own], periods: [sevenTwoDays, executiveTwoDays] }, at(TODAY, "23:59"));
  assert.equal(before.overall, "unavailable");
  assert.equal(before.headline, "UNAVAILABLE UNTIL MIDNIGHT TONIGHT");
  assert.equal(row(before, "minibus").statusText, "Unavailable until Fri 12 Feb 00:00");
  const after = status({ rules: [own], periods: [sevenTwoDays, executiveTwoDays] }, at(TOMORROW, "00:00"));
  assert.equal(after.overall, "partial");
  assert.equal(said(after), "7-Seater and Business Class unavailable until midnight tonight. Saloon and Estate available.");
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
  assert.equal(row(status({ periods: [springDay] }, at("2027-03-28", "23:59")), "minibus").statusText, "Unavailable until midnight tonight");
  assert.equal(status({ periods: [springDay] }, at("2027-03-29", "00:00")).overall, "available");
  // Autumn: Sunday 31 October 2027 has 25 hours (02:00 becomes 01:00).
  const autumnDay = period("autumn-day", "2027-10-31T00:00", "2027-11-01T00:00", { resource: "minibus" });
  assert.equal(row(status({ periods: [autumnDay] }, at("2027-10-31", "00:00")), "minibus").statusText, "Unavailable until midnight tonight");
  assert.equal(row(status({ periods: [autumnDay] }, at("2027-10-31", "23:59")), "minibus").statusText, "Unavailable until midnight tonight");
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
  assert.equal(said(clear), "All vehicles available. 7-Seater and Business Class on request.");
  const sevenBlocked = view(both, { periods: [seven] });
  assert.equal(said(sevenBlocked), "7-Seater unavailable until midnight tonight. Saloon and Estate available. Business Class available on request.");
  const ownBlocked = view(both, { rules: [own] });
  assert.equal(ownBlocked.overall, "partial", "a quick block or rule still closes Saloon and Estate only");
  assert.equal(said(ownBlocked), "Saloon and Estate unavailable until 18:00. 7-Seater and Business Class available on request.");
  assert.equal(said(view(sold({ on: true, request: false }, { on: true, request: false, miles: 50 }), { rules: [own] })),
    "Saloon and Estate unavailable until 18:00. 7-Seater available. Business Class available, on request under 50 miles.");
  assert.equal(said(view(sold({ on: true, request: false }, { on: true, request: false, miles: 0 }), {})), "All vehicles available. Customers can book normally.");

  const noSeven = sold({ on: false, request: true }, { on: true, request: true, miles: 50 });
  const noSevenBlocked = view(noSeven, { periods: [seven] });
  assert.equal(noSevenBlocked.overall, "available", "a block on a vehicle nobody can pick changes nothing for customers");
  assert.equal(noSevenBlocked.vehicleOnlyRestriction, false);
  assert.equal(said(noSevenBlocked), "All vehicles you offer online are available. Business Class on request. 7-Seater not offered online.");
  const neither = sold({ on: false, request: false }, { on: false, request: false, miles: 50 });
  const red = view(neither, { rules: [own] });
  assert.equal(red.overall, "unavailable", "red when every vehicle offered is blocked");
  assert.equal(red.headline, "UNAVAILABLE UNTIL 18:00");
  assert.equal(said(red), "Customers cannot book any vehicle until 18:00. 7-Seater and Business Class not offered online.");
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
  assert.equal(said(ownClosed), `Saloon and Estate unavailable until 18:00. 7-Seater and Business Class not blocked. ${NOTE}`);
  const allOpen = outage([], []);
  assert.equal(allOpen.overall, "unconfirmed", "not AVAILABLE NOW");
  assert.equal(said(allOpen), `Saloon, Estate, 7-Seater and Business Class not blocked. ${NOTE}`);
  for (const view of [ownClosed, allOpen]) {
    assert.doesNotMatch(`${view.headline} ${said(view)} ${view.vehicles.map((v) => v.statusText).join(" ")}`, /\bavailable\b|book normally/i);
  }
  assert.equal(allOpen.vehicles.every((vehicle) => vehicle.statusText === "Not blocked"), true);
  const allClosed = outage([closed], [day, period("outage-exec", `${TODAY}T00:00`, `${TODAY}T12:00`, { resource: "executive" })]);
  assert.equal(allClosed.overall, "unavailable", "every diary closed: nothing can be booked whatever is offered");
  assert.equal(allClosed.headline, "UNAVAILABLE", "no time: the first back may be a vehicle that is not offered");
  assert.match(said(allClosed), /Customers cannot book any vehicle now\.$/);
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
  asking: { at: Date; notice: number; lead: number; morning?: string; minutes?: number } | null = null,
): Promise<CurrentAvailabilityState | "too_soon"> {
  const local = formatLondonLocalFromInstant(when);
  const tripDate = local.slice(0, 10);
  const tripTime = local.slice(11, 16);
  const asked = asking?.at ?? new Date(when.getTime() - 72 * 3_600_000);
  const notice = asking?.notice ?? 12;
  // The Worker loads his morning start before every request. Put back after, so the dashboard has to use its own copy.
  const loadMorningStart = (value?: string) => {
    setOwnerMorningStart(value);
    setWorkerMorningStart(value);
  };
  loadMorningStart(asking?.morning);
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
      ...(asking?.minutes ? { routeDurationMinutes: asking.minutes } : {}),
    } as PaidBookingDetails,
    asked,
  );
  loadMorningStart();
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
  type Case = { name: string; asked: Date; rules: SmartAvailabilityRule[]; periods?: UnavailablePeriod[]; notice?: number; lead?: number; morning?: string; expect?: string[] };
  const saved = (...spans: Array<[string, string]>) => spans.map(([from, to], i) => period(`saved-${i}`, `${D}T${from}`, `${D}T${to}`));
  const seconds = (date: Date, s: number) => new Date(date.getTime() + s * 1000);
  const cases: Case[] = [
    { name: "block outlasts the notice", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: ["14:43-15:43"] },
    { name: "block ends inside the notice", asked: at(D, "18:13"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: ["19:13-20:00"] },
    { name: "block ends before the lead time", asked: at(D, "19:10"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: [] },
    { name: "block ends one minute after the lead time", asked: at(D, "18:59"), rules: [block(`${D}T13:43`, `${D}T20:00`)], expect: ["19:59-20:00"] },
    { name: "longer notice and lead", asked: at(D, "08:00"), rules: [block(`${D}T07:00`, `${N}T00:00`)], notice: 12, lead: 3, expect: ["11:00-20:00"] },
    // Dot's review, 26 Dec 2026: hourly samples from 01:00 fell at 07:00 and then past the end.
    { name: "01:00 to 07:45, a 15-minute window at the end", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T07:45`)], expect: ["07:30-07:45"] },
    { name: "01:00 to 07:31, a one-minute window", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T07:31`)], expect: ["07:30-07:31"] },
    { name: "01:00 to 07:30, no window", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T07:30`)], expect: [] },
    { name: "a block pressed at 02:17 and 38 seconds", asked: seconds(at(D, "02:17"), 38), rules: [block(`${D}T02:17`, `${D}T07:58`)], expect: ["07:30-07:58"] },
    { name: "a daytime block at 10:07 and 41 seconds", asked: seconds(at(D, "10:07"), 41), rules: [block(`${D}T10:07`, `${D}T11:23`)], expect: ["11:08-11:23"] },
    { name: "overnight, all of the same day", asked: at(D, "01:00"), rules: [block(`${D}T00:00`, `${N}T00:00`)], expect: ["07:30-00:00"] },
    { name: "late evening, into tomorrow", asked: at(D, "23:30"), rules: [block(`${D}T20:00`, `${N}T12:00`)], expect: [] },
    { name: "across midnight, 12 hours' notice", asked: at(D, "23:30"), rules: [block(`${D}T20:00`, `${N}T12:00`)], notice: 12, expect: ["07:30-11:30"] },
    { name: "across midnight, ending just after the first time he can answer", asked: at(D, "23:47"), rules: [block(`${D}T23:47`, `${N}T07:36`)], notice: 12, expect: ["07:30-07:36"] },
    { name: "across midnight, already past midnight", asked: at(N, "00:20"), rules: [block(`${D}T22:10`, `${N}T08:05`)], expect: ["07:30-08:05"] },
    { name: "before midnight, window runs over it", asked: at(D, "22:20"), rules: [block(`${D}T21:00`, `${N}T06:00`)] },
    // Found by a longer run of made-up combinations: he gets 15 minutes to answer for a pickup under four hours away and 30 beyond.
    { name: "open, closed and open again", asked: seconds(at(D, "02:52"), 25), rules: [block(`${D}T02:27`, `${D}T08:20`)], notice: 9, lead: 2, morning: "06:30", expect: ["06:45-06:53", "07:00-08:20"] },
    { name: "morning start 06:00", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T06:45`)], morning: "06:00", expect: ["06:30-06:45"] },
    { name: "morning start 09:15", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T10:00`)], morning: "09:15", expect: ["09:45-10:00"] },
    { name: "a saved full block stops requests", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("full", `${D}T00:00`, `${N}T00:00`)], expect: [] },
    { name: "a saved full block in the middle", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: saved(["15:00", "15:20"]), expect: ["14:43-15:00", "15:20-15:43"] },
    { name: "saved blocks leaving gaps of 1, 4 and 7 minutes", asked: at(D, "01:00"), rules: [block(`${D}T01:00`, `${D}T12:00`)], periods: saved(["06:00", "07:41"], ["07:42", "08:13"], ["08:17", "10:02"], ["10:09", "12:00"]), expect: ["07:41-07:42", "08:13-08:17", "10:02-10:09"] },
    { name: "a saved block that ends one minute before the notice does", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: saved(["14:00", "15:42"]), expect: ["15:42-15:43"] },
    { name: "saved request-only periods change nothing", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("ask", `${D}T15:00`, `${D}T15:20`, { mode: "request_only" })], expect: ["14:43-15:43"] },
    { name: "a 7-Seater block changes nothing", asked: at(D, "13:43"), rules: [block(`${D}T13:43`, `${D}T20:00`)], periods: [period("seven", `${D}T00:00`, `${N}T00:00`, { resource: "minibus" })], expect: ["14:43-15:43"] },
    { name: "the clocks go forward", asked: at("2027-03-27", "23:40"), rules: [block("2027-03-27T23:00", "2027-03-28T09:17")], notice: 12 },
    { name: "the clocks go back", asked: at("2027-10-31", "00:10"), rules: [block("2027-10-30T23:00", "2027-10-31T09:17")], notice: 4 },
    { name: "request only, not a block", asked: at(D, "13:43"), rules: [ownerRule("ask", `${D}T13:00`, `${D}T20:00`, "request_only")], expect: [] },
    { name: "nothing running", asked: at(D, "13:43"), rules: [], expect: [] },
  ];
  // The same comparison for made-up combinations nobody chose by hand. The numbers are fixed, so every run is the same.
  let seed = Number(process.env.QUICK_BLOCK_SEED || 20261226);
  const pick = (low: number, high: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return low + Math.floor((seed / 2147483648) * (high - low + 1));
  };
  const local = (date: Date) => formatLondonLocalFromInstant(date);
  for (let i = 0; i < Number(process.env.QUICK_BLOCK_CASES || 12); i += 1) {
    const asked = new Date(at(D, "00:00").getTime() + (pick(0, 1) ? pick(1380, 1860) : pick(0, 1439)) * 60_000 + pick(0, 59) * 1000);
    const lead = pick(1, 3);
    const periods: UnavailablePeriod[] = [];
    let cursor = asked.getTime() - pick(0, 120) * 60_000;
    for (let n = pick(0, 4); n > 0; n -= 1) {
      const from = cursor + pick(1, 200) * 60_000;
      const to = from + pick(1, 150) * 60_000;
      periods.push(period(`random-${i}-${n}`, local(new Date(from)), local(new Date(to)), pick(0, 4) === 0 ? { mode: "request_only" } : {}));
      cursor = to;
    }
    cases.push({
      name: `made-up combination ${i + 1}`, asked, lead, notice: lead + pick(1, 9), morning: `0${pick(5, 9)}:${["00", "15", "30", "45"][pick(0, 3)]}`,
      rules: [block(local(new Date(asked.getTime() - pick(0, 90) * 60_000)), local(new Date(asked.getTime() + pick(1, 720) * 60_000)))], periods,
    });
  }

  // Tens of thousands of decisions: the same date formatter is reused instead of being built again each time. Answers are the same.
  const RealFormat = Intl.DateTimeFormat;
  const formats = new Map<string, Intl.DateTimeFormat>();
  Intl.DateTimeFormat = function (locale?: string, options?: Intl.DateTimeFormatOptions) {
    const key = JSON.stringify([locale, options]);
    if (!formats.has(key)) formats.set(key, new RealFormat(locale, options));
    return formats.get(key)!;
  } as unknown as typeof Intl.DateTimeFormat;

  let compared = 0;
  let shortWindows = 0;
  let lengthMattered = 0;
  for (const c of cases) {
    const asking = { at: c.asked, notice: c.notice ?? 2, lead: c.lead ?? 1, morning: c.morning };
    const runs = shortNoticeRequestsDuringBlock({ rules: c.rules, legacyPeriods: c.periods, noticeHours: asking.notice, leadHours: asking.lead, morningStart: c.morning, now: c.asked });
    assert.equal(ownerMorningStartMinutes(), 420, "the shared morning start is put back");
    if (c.expect) assert.deepEqual(runs.map((run) => `${run.from.slice(11)}-${run.to.slice(11)}`), c.expect, c.name);
    const blockedNow = resolveCurrentAvailabilityStatus({ rules: c.rules, exceptions: [], legacyPeriods: [], now: c.asked });
    if (blockedNow.state !== "unavailable") continue;
    const end = at(blockedNow.untilLocal!.slice(0, 10), blockedNow.untilLocal!.slice(11, 16)).getTime();
    // Every minute of the block. No length is the pickup time alone; 30 and 150 minutes are a local and a Dublin journey.
    for (let t = Math.ceil(c.asked.getTime() / 60_000) * 60_000; t < end; t += 60_000) {
      const pickup = new Date(t);
      const when = local(pickup);
      const run = runs.find((r) => when >= r.from && when < r.to);
      for (const minutes of c.periods?.length ? [undefined, 30, 150] : [30]) {
        const decided = await websiteSays(compared % 2 ? "Estate Car (1–4 passengers)" : "Standard Saloon (1–4 passengers)", pickup, c.rules, c.periods ?? [], { ...asking, minutes });
        const inTime = !minutes || !run?.finishBy || local(new Date(t + minutes * 60_000)) <= run.finishBy;
        assert.equal(Boolean(run) && inTime, decided === "request_only", `${c.name}, asked ${c.asked.toISOString()}, pickup ${when}, ${minutes ?? "no"} minutes: the website says ${decided}; ${JSON.stringify({ asking, rules: c.rules, periods: c.periods, runs })}`);
        assert.notEqual(decided, "available", `${c.name}, ${when}: never an ordinary booking during a block`);
        if (run && !inTime) lengthMattered += 1;
        compared += 1;
      }
    }
    shortWindows += runs.filter((r) => at(r.to.slice(0, 10), r.to.slice(11)).getTime() - at(r.from.slice(0, 10), r.from.slice(11)).getTime() < 3_600_000).length;
  }
  Intl.DateTimeFormat = RealFormat;
  assert.ok(shortWindows >= 15 && lengthMattered >= 500, `${shortWindows} windows under an hour, ${lengthMattered} refused for length`);

  const view = (rules: SmartAvailabilityRule[], now: Date, notice: { noticeHours: number; leadHours: number } | null = { noticeHours: 2, leadHours: 1 }, periods: UnavailablePeriod[] = []) =>
    resolveOwnerAvailabilityView({ rules, periods, selling: ownerVehiclesSelling(defaultOwnerPricingSettings()), notice, settled: true, now });
  const rules = [block(`${D}T13:43`, `${D}T20:00`)];
  const shown = view(rules, at(D, "18:13"));
  assert.deepEqual(shown.requests, [{ times: "19:13–20:00", need: "Approval required." }]);
  assert.equal(rowsOf(shown), "saloon=Instant bookings blocked until 20:00 | estate=Instant bookings blocked until 20:00 | minibus=Available | executive=Available");
  assert.equal(shown.headline, "PARTIALLY AVAILABLE");
  // Everything the screens act on is the same with and without the exceptions: only words differ.
  const plain = view(rules, at(D, "18:13"), null);
  assert.equal(rowsOf(plain), "saloon=Unavailable until 20:00 | estate=Unavailable until 20:00 | minibus=Available | executive=Available", "nothing can be requested: Unavailable");
  const facts = (overview: OwnerAvailabilityOverview) => ({ ...overview, headline: "", requests: [], vehicles: overview.vehicles.map((v) => ({ ...v, stateLabel: "", statusText: "" })) });
  assert.deepEqual(facts(shown), facts(plain));
  assert.deepEqual(plain.requests, []);
  assert.deepEqual(view([], at(D, "18:13")).requests, []);
  assert.deepEqual(view([block(`${D}T01:00`, `${D}T07:45`)], at(D, "01:00")).requests, [{ times: "07:30–07:45", need: "Approval required." }]);
  assert.deepEqual(view(rules, at(D, "13:43"), undefined, saved(["15:00", "15:20"])).requests, [
    { times: "14:43–15:00", need: "Journey must finish by 15:00." },
    { times: "15:20–15:43", need: "Approval required." },
  ]);
  assert.deepEqual(view([block(`${D}T00:00`, `${N}T00:00`)], at(D, "01:00")).requests, [{ times: "07:30–midnight", need: "Approval required." }]);
  const late = { noticeHours: 12, leadHours: 1 };
  assert.deepEqual(view([block(`${D}T20:00`, `${N}T12:00`)], at(D, "23:30"), late).requests, [{ times: "Tomorrow 07:30–11:30", need: "Approval required." }]);
  assert.deepEqual(view([block(`${D}T21:00`, `${N}T06:00`)], at(D, "21:50"), { noticeHours: 4, leadHours: 1 }).requests, [{ times: "22:50–tomorrow 01:50", need: "Approval required." }]);
  assert.deepEqual(view([block(`${D}T10:00`, `${N}T06:00`)], at(D, "22:10"), undefined, [period("midnight", `${N}T00:00`, `${N}T04:00`)]).requests, [{ times: "23:10–midnight", need: "Journey must finish by midnight tonight." }]);
  // Every vehicle blocked, with requests still possible.
  const everyone = view(rules, at(D, "18:13"), undefined, [period("s", `${D}T00:00`, `${N}T00:00`, { resource: "minibus" }), period("e", `${D}T00:00`, `${N}T00:00`, { resource: "executive" })]);
  assert.equal(everyone.headline, "INSTANT BOOKINGS BLOCKED UNTIL 20:00");
  assert.equal(rowsOf(everyone), "saloon=Instant bookings blocked until 20:00 | estate=Instant bookings blocked until 20:00 | minibus=Unavailable until midnight tonight | executive=Unavailable until midnight tonight");

  // Reading each line back gives exactly the times that were worked out, for every block above.
  let readBack = 0;
  for (const c of cases) {
    const notice = { noticeHours: c.notice ?? 2, leadHours: c.lead ?? 1, morningStart: c.morning };
    const runs = shortNoticeRequestsDuringBlock({ rules: c.rules, legacyPeriods: c.periods, ...notice, now: c.asked });
    const overview = view(c.rules, c.asked, notice, c.periods ?? []);
    const today = local(c.asked).slice(0, 10);
    const tomorrow = local(new Date(at(today, "12:00").getTime() + 86_400_000)).slice(0, 10);
    const read = (text: string, day: string) =>
      /^midnight( tonight)?$/.test(text) ? `${local(new Date(at(day, "12:00").getTime() + 86_400_000)).slice(0, 10)}T00:00` : /^tomorrow /i.test(text) ? `${tomorrow}T${text.slice(9)}` : `${day}T${text}`;
    assert.equal(overview.requests.length, runs.length, c.name);
    overview.requests.forEach((line, i) => {
      const [from, to] = line.times.split("–") as [string, string];
      const start = read(from, today);
      assert.equal(start, runs[i]!.from, `${c.name}: ${line.times}`);
      assert.equal(read(to, start.slice(0, 10)), runs[i]!.to, `${c.name}: ${line.times}`);
      const finish = line.need.match(/^Journey must finish by (.+)\.$/)?.[1];
      assert.equal(finish ? read(finish, today) : null, runs[i]!.finishBy, `${c.name}: ${line.need}`);
      if (!finish) assert.equal(line.need, "Approval required.");
      readBack += 1;
    });
    const blocked = overview.vehicles.filter((v) => v.stateLabel === "Instant bookings blocked").map((v) => v.key);
    assert.deepEqual(blocked, runs.length ? ["saloon", "estate"] : [], `${c.name}: the words follow what can be requested`);
  }
  console.log(`OK  ${readBack} exception lines read back to the exact minute; "Instant bookings blocked" only while something can be requested`);
  console.log(`OK  ${compared} decisions over ${cases.length} blocks, every minute, each the same as the website's own; ${shortWindows} windows shorter than an hour`);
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
      "Saloon Request only until 15:00 Estate Request only until 15:00 7-Seater Unavailable until midnight tonight Business Class Available",
    );
    console.log("OK  four rows, in order, each with its own status");
    const words = (node: OwnerAvailabilityOverview) => renderToStaticMarkup(React.createElement(OwnerAvailabilitySummary, { overview: node })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const drawn = (rules: SmartAvailabilityRule[], periods: UnavailablePeriod[], notice: { noticeHours: number; leadHours: number } | null) =>
      words(resolveOwnerAvailabilityView({ rules, periods, selling: ownerVehiclesSelling(defaultOwnerPricingSettings()), notice, settled: true, now: NOW }));
    const day = ownerRule("drawn-day", `${TODAY}T10:00`, `${TOMORROW}T00:00`);
    const noon = period("drawn-noon", `${TODAY}T12:00`, `${TODAY}T12:30`);
    const lead = { noticeHours: 2, leadHours: 1 };
    assert.equal(
      drawn([day], [noon], lead),
      "🟠 PARTIALLY AVAILABLE Saloon Instant bookings blocked until midnight tonight Estate Instant bookings blocked until midnight tonight 7-Seater Not offered online Business Class On request under 50 miles Available " +
        "🟡 Exceptions requiring your approval Saloon and Estate pickups 11:48–12:00 — Journey must finish by 12:00. 12:30–12:48 — Approval required.",
    );
    // Hidden entirely when there are none, and nothing above the rows repeats them.
    for (const text of [drawn([day], [noon], null), drawn([], [], lead), drawn([], [noon], lead)]) assert.doesNotMatch(text, /Exceptions|approval|Instant bookings/i);
    assert.equal(drawn([], [], lead), "🟢 AVAILABLE NOW Saloon Available Estate Available 7-Seater Not offered online Business Class On request under 50 miles Available");
    assert.match(words(resolveOwnerAvailabilityView({ rules: null, periods: null, selling: null, settled: true, now: NOW })), /^⚪ STATUS NOT LOADED Your availability could not be loaded/);
    console.log("OK  the exceptions section: shown with its lines, or not there at all");
  }

  console.log("\n=== The page and the Home card use it; the booking code does not ===");
  {
    const panel = read("src/components/OwnerSmartAvailabilityPanel.tsx");
    assert.match(panel, /useOwnerAvailabilityStatus\(ownerKey\)/);
    assert.doesNotMatch(panel, /resolveCurrentAvailabilityStatus\(\{/, "the page no longer hands every period to the one status");
    assert.match(panel, /data-availability-state=\{availability\.overall\}/);
    assert.match(panel, /OWNER_AVAILABILITY_SCOPE_NOTE/);
    assert.match(panel, /availability\.vehicleOnlyRestriction \? ` \$\{OWNER_AVAILABILITY_VEHICLE_BLOCKS_NOTE\}`/);
    // "Available now" ends his own blocks only, so it is picked out only when his own diary is closed.
    assert.match(panel, /emphasize: availability\.ownerDiaryState === "unavailable"/);

    const card = read("src/components/OwnerLiveAvailabilityCard.tsx");
    assert.match(card, /useOwnerAvailabilityStatus\(ownerKey\)/);
    assert.match(panel, /<OwnerAvailabilitySummary overview=\{availability\} paymentPaused=\{review\?\.phase === "paused"\} \/>/);
    assert.match(card, /<OwnerAvailabilitySummary overview=\{status\} paymentPaused=\{review\?\.phase === "paused"\} \/>/);
    const summary = read("src/components/OwnerAvailabilitySummary.tsx");
    assert.match(summary, /<OwnerVehicleAvailabilityRows overview=\{overview\}/);
    assert.match(summary, /\{icon\} \{overview\.headline\}/);
    for (const [state, icon] of [["available", "🟢"], ["partial", "🟠"], ["unavailable", "🔴"], ["unconfirmed", "⚪"], ["checking", "⚪"], ["unknown", "⚪"]]) assert.ok(summary.includes(`${state}: { icon: "${icon}"`), state);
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
      "src/components/OwnerAvailabilitySummary.tsx",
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
