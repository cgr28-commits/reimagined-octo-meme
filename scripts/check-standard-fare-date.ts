// Checks the shared standard-fare test date helper (owner instruction, 20 Dec 2026).
import assert from "node:assert/strict";
import { DEFAULT_CHRISTMAS_PRICING, defaultPremiumWindowRules, surchargeRateForDateTime } from "../shared/owner-pricing-config";
import { northernIrelandBankHolidays } from "../shared/seasonal-booking-message";
import { standardFareTestDate } from "./lib/standard-fare-date";

const at = (iso: string) => new Date(`${iso}T09:00:00Z`);
const exceptional = new Set<string>();
for (const year of [2026, 2027, 2028]) {
  for (const holiday of northernIrelandBankHolidays(year)) exceptional.add(holiday.date);
  for (const md of ["12-24", "12-25", "12-26", "12-31", "01-01", "03-17", "07-12"]) exceptional.add(`${year}-${md}`);
}

// Every start day for two years: never an exceptional date, never a weekend, never a premium window.
const start = new Date(Date.UTC(2026, 0, 1));
for (let i = 0; i < 730; i += 1) {
  const from = new Date(start.getTime() + i * 86400000);
  const date = standardFareTestDate(10, "12:00", from);
  const d = new Date(`${date}T00:00:00Z`);
  assert.ok(!exceptional.has(date), `${from.toISOString().slice(0, 10)} → ${date} is an exceptional date`);
  assert.ok(![0, 6].includes(d.getUTCDay()), `${date} is a weekend`);
  const md = date.slice(5);
  const { startMonthDay, endMonthDay } = DEFAULT_CHRISTMAS_PRICING;
  const inChristmas = startMonthDay <= endMonthDay ? md >= startMonthDay && md <= endMonthDay : md >= startMonthDay || md <= endMonthDay;
  assert.ok(!inChristmas && md !== "01-01", `${date} is in the Christmas/New Year pricing window`);
  assert.equal(surchargeRateForDateTime({ day: d.getUTCDay(), minutes: 720, date, christmasRate: 1, nightRate: 1, eveningRate: 1, weekendRate: 1, rules: { ...defaultPremiumWindowRules(), christmasEnabled: true, christmasStartMonthDay: DEFAULT_CHRISTMAS_PRICING.startMonthDay, christmasEndMonthDay: DEFAULT_CHRISTMAS_PRICING.endMonthDay } }), 0);
  assert.ok(date >= new Date(from.getTime() + 10 * 86400000).toISOString().slice(0, 10), "at least ten days ahead");
}

// Named cases.
assert.equal(standardFareTestDate(10, "12:00", at("2026-12-20")) > "2027-01-02", true, "20 Dec → after New Year");
assert.notEqual(standardFareTestDate(0, "12:00", at("2027-03-17")), "2027-03-17", "St Patrick's Day skipped");
assert.notEqual(standardFareTestDate(0, "12:00", at("2027-03-29")), "2027-03-29", "Easter Monday 2027 skipped");
assert.notEqual(standardFareTestDate(0, "12:00", at("2027-07-12")), "2027-07-12", "the Twelfth skipped");
assert.equal(standardFareTestDate(0, "12:00", at("2027-02-10")), "2027-02-10", "an ordinary Wednesday is used as is");
// A test's own special-date rules count too, whatever venue they name (e.g. a City Hall rule).
const cityHall = [{ name: "City Hall", enabled: true, start: "2027-02-10T00:00", end: "2027-02-10T23:59", annual: false, direction: "to" as const, venue: "City Hall", rate: 0.1 }];
assert.notEqual(standardFareTestDate(0, "12:00", at("2027-02-10"), cityHall), "2027-02-10", "a venue rule's date is skipped");
console.log("All standard-fare test date checks passed.");
