/**
 * Holiday pricing notices (owner requests, 18 Dec 2026). Display only.
 *
 * A. Notices: Festive Holiday Pricing on 24, 25, 26, 31 December and 1 January; St Patrick's Day
 *    Pricing on 17 March; any year; on a return booking when either leg is on one of those dates.
 * B. Pricing as LIVE on 18 Dec 2026 (copy of /pricing/public: Christmas 100% 24–27 Dec, New Year
 *    100% 30 Dec–1 Jan, 14% every hour and weekend). Records today's behaviour, including the
 *    conflicts reported to the owner (27 Dec, 30 Dec, 17 March). Nothing here changes it.
 * C. Pricing with the PROPOSED dashboard settings (no code change): Christmas 24–26 Dec, New Year
 *    31 Dec–1 Jan, an annual "St Patrick's Day" special date on 17 March. Shows the existing
 *    engine then gives exactly the six dates, every year, once per leg, never stacked, before the
 *    5% return discount, with airport charges outside this calculation.
 * D. QuoteCard only renders the notice.
 * Run: npx tsx scripts/check-festive-pricing-notice.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultOwnerPricingSettings, normalizeOwnerPricingSettings } from "../shared/owner-pricing-config";
import type { SpecialDateFare } from "../shared/special-date-fares";
import { applyTripPremium, tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { HOLIDAY_NOTICES, holidayNoticeKind, holidayPricingNotices } from "../src/lib/festive-pricing-notice";

let passed = 0;
const check = (name: string, fn: () => void) => { fn(); passed++; console.log(`ok - ${name}`); };

const base = defaultOwnerPricingSettings();
const timeSettings = {
  evening: { enabled: true, surchargeRate: 0.14, startMinutes: 1080, endMinutes: 1320 },
  night: { ...base.night, enabled: true, surchargeRate: 0.14, startMinutes: 1320, endMinutes: 1080 },
  weekend: { ...base.weekend, enabled: true, surchargeRate: 0.14, days: [0, 6] },
};
const rule = (name: string, start: string, end: string, rate: number): SpecialDateFare =>
  ({ name, enabled: true, start, end, annual: true, direction: "all", venue: "", rate });
const LIVE = normalizeOwnerPricingSettings({
  ...base, ...timeSettings,
  christmas: { enabled: true, surchargeRate: 1, startMonthDay: "12-24", endMonthDay: "12-27" },
  specialDateFares: [rule("New Year", "2026-12-30T00:00", "2027-01-01T23:59", 1)],
});
const PROPOSED = normalizeOwnerPricingSettings({
  ...base, ...timeSettings,
  christmas: { enabled: true, surchargeRate: 1, startMonthDay: "12-24", endMonthDay: "12-26" },
  specialDateFares: [
    rule("New Year", "2026-12-31T00:00", "2027-01-01T23:59", 1),
    rule("St Patrick's Day", "2027-03-17T00:00", "2027-03-17T23:59", 1),
  ],
});
const STANDARD = 0.14;
const FARE = 100;
type P = typeof LIVE;
const rate = (p: P, date: string, time = "12:00") => tripSurchargeRate(date, time, p);
const oneWay = (p: P, date: string) => applyTripPremium(FARE, { outboundDate: date, outboundTime: "12:00" }, undefined, { pricing: p }).total;
const ret = (p: P, out: string, back: string) => applyTripPremium(FARE,
  { outboundDate: out, outboundTime: "12:00", returnDate: back, returnTime: "12:00", returnJourney: true },
  undefined, { pricing: p, returnDiscountRate: 0.05 });
const notices = (out: string, back?: string) => holidayPricingNotices({ outboundDate: out, returnJourney: Boolean(back), returnDate: back });
const money = (n: number) => Math.round(n * 100) / 100;

// ---------- A. Notices ----------
const HOLIDAYS: Array<[string, "festive" | "st-patricks"]> = [
  ["03-17", "st-patricks"], ["12-24", "festive"], ["12-25", "festive"], ["12-26", "festive"], ["12-31", "festive"], ["01-01", "festive"],
];
const ORDINARY = ["03-16", "03-18", "12-23", "12-27", "12-30", "01-02"];
check("A1. each of the six dates shows its own notice, 2026–2035", () => {
  for (let y = 2026; y <= 2035; y++) for (const [md, kind] of HOLIDAYS) assert.equal(holidayNoticeKind(`${y}-${md}`), kind, `${y}-${md}`);
});
check("A2. surrounding dates show nothing, 2026–2035", () => {
  for (let y = 2026; y <= 2035; y++) for (const md of ORDINARY) assert.equal(holidayNoticeKind(`${y}-${md}`), undefined, `${y}-${md}`);
  for (const bad of ["", undefined, null, "25/12/2026", "2026-12-25T10:00"]) assert.equal(holidayNoticeKind(bad), undefined);
});
check("A3. return bookings: either leg; one-way ignores a leftover return date", () => {
  assert.deepEqual(notices("2026-12-23", "2026-12-25"), ["festive"]);
  assert.deepEqual(notices("2026-12-31", "2027-01-02"), ["festive"]);
  assert.deepEqual(notices("2026-12-24", "2026-12-26"), ["festive"], "same notice once");
  assert.deepEqual(notices("2027-03-16", "2027-03-17"), ["st-patricks"]);
  assert.deepEqual(notices("2026-12-31", "2027-03-17"), ["festive", "st-patricks"], "two different holidays: both");
  assert.deepEqual(notices("2026-12-20", "2026-12-23"), []);
  assert.deepEqual(holidayPricingNotices({ outboundDate: "2026-12-20", returnJourney: false, returnDate: "2026-12-25" }), []);
});
check("A4. approved wording; never says doubled or names a surcharge", () => {
  assert.equal(HOLIDAY_NOTICES.festive.title, "Festive Holiday Pricing");
  assert.equal(HOLIDAY_NOTICES["st-patricks"].title, "St Patrick’s Day Pricing");
  assert.equal(HOLIDAY_NOTICES.festive.text, "A special festive rate applies to journeys on Christmas Eve, Christmas Day, Boxing Day, New Year’s Eve and New Year’s Day due to limited driver availability. This rate is already included in your quoted fare.");
  assert.equal(HOLIDAY_NOTICES["st-patricks"].text, "A special holiday rate applies to journeys on St Patrick’s Day due to limited driver availability. This rate is already included in your quoted fare.");
  for (const n of Object.values(HOLIDAY_NOTICES)) assert.ok(!/doubl|100%|twice|surcharge/i.test(n.title + n.text));
});

// ---------- B. Live pricing today (recorded, not changed) ----------
check("B1. live: 24, 25, 26, 31 Dec and 1 Jan at 100% (one rate, not 114%)", () => {
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"]) assert.equal(rate(LIVE, d), 1, d);
  assert.equal(rate(LIVE, "2026-12-26", "23:30"), 1, "night on Boxing Day: 100%, not 114%");
});
check("B2. live: 23 Dec and 2 Jan standard (14%)", () => {
  assert.equal(rate(LIVE, "2026-12-23"), STANDARD);
  assert.equal(rate(LIVE, "2027-01-02"), STANDARD);
});
check("B3. CONFLICTS recorded: live charges 100% on 27 and 30 Dec, and nothing extra on 17 March", () => {
  assert.equal(rate(LIVE, "2026-12-27"), 1, "27 Dec: Christmas period runs to 27 Dec");
  assert.equal(rate(LIVE, "2026-12-30"), 1, "30 Dec: New Year rule starts 30 Dec");
  assert.equal(rate(LIVE, "2027-03-17"), STANDARD, "17 March: no holiday rule");
});

// ---------- C. Proposed dashboard settings ----------
check("C1. proposed: all six dates at the holiday rate, 2027–2031 (one-way)", () => {
  for (let y = 2027; y <= 2031; y++) {
    for (const [md] of HOLIDAYS) {
      const d = `${md < "06" ? y : y - 1}-${md}`;
      assert.equal(rate(PROPOSED, d), 1, d);
      assert.equal(oneWay(PROPOSED, d), 200, d);
    }
  }
});
check("C2. proposed: surrounding dates standard, 2027–2031", () => {
  for (let y = 2027; y <= 2031; y++) for (const md of ORDINARY) {
    const d = `${md < "06" ? y : y - 1}-${md}`;
    assert.equal(rate(PROPOSED, d), STANDARD, d);
    assert.equal(money(oneWay(PROPOSED, d)), 114, d);
  }
});
check("C3. proposed: never stacked (holiday + night + weekend = holiday only)", () => {
  assert.equal(rate(PROPOSED, "2027-12-25", "23:00"), 1, "Sat 25 Dec 2027 at 23:00");
  assert.equal(rate(PROPOSED, "2030-03-17", "02:00"), 1, "Sun 17 Mar 2030 at 02:00");
  assert.equal(rate(PROPOSED, "2027-01-01", "00:00"), 1);
  assert.equal(rate(PROPOSED, "2027-01-01", "23:59"), 1);
  assert.equal(rate(PROPOSED, "2027-01-02", "00:00"), STANDARD, "ends at midnight London time");
  assert.equal(rate(PROPOSED, "2027-03-16", "23:59"), STANDARD);
});
check("C4. proposed: return legs priced separately, 5% return discount kept", () => {
  const cases: Array<[string, string, number]> = [
    ["2026-12-23", "2026-12-25", 14 + 100],
    ["2026-12-31", "2027-01-02", 100 + 14],
    ["2028-03-16", "2028-03-17", 14 + 100],
    ["2029-12-24", "2030-01-01", 100 + 100],
    ["2029-12-27", "2029-12-30", 14 + 14],
  ];
  for (const [out, back, premium] of cases) {
    const r = ret(PROPOSED, out, back);
    assert.equal(money(r.premiumAmount), premium, `${out} → ${back}`);
    assert.equal(money(r.total), money((FARE * 2 + premium) * 0.95), `${out} → ${back}`);
  }
});
check("C5. proposed: notice and holiday fare agree on every day of 2027–2030", () => {
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2031, 0, 1); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    assert.equal(rate(PROPOSED, d) === 1, Boolean(holidayNoticeKind(d)), d);
  }
});

// ---------- D. QuoteCard wiring ----------
check("D. QuoteCard: two display-only notices, under the fare and in the booking summary", () => {
  const src = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.equal((src.match(/<FestivePricingNotice /g) ?? []).length, 2);
  const fare = src.indexOf("<FixedPriceAssurance");
  const first = src.indexOf("<FestivePricingNotice ");
  assert.ok(fare > 0 && first > fare && first - fare < 400, "directly after the fixed-price line under the fare");
  const second = src.lastIndexOf("<FestivePricingNotice ");
  assert.ok(second > src.indexOf("<QuoteCheckoutSummary") && second < src.indexOf("</QuoteCheckoutSummary>"), "inside the booking summary");
  const component = readFileSync("src/components/FestivePricingNotice.tsx", "utf8");
  assert.deepEqual(component.match(/^import .*$/gm), ['import { HOLIDAY_NOTICES, holidayPricingNotices } from "@/lib/festive-pricing-notice";'], "wording only");
});

console.log(`All ${passed} holiday pricing notice checks passed.`);
