/**
 * Holiday pricing notices (owner requests, 18 Dec 2026). Display only.
 *
 * A. Owner instruction 28 Dec: no customer festive notice or reminder on Christmas/New Year;
 *    retain St Patrick's Day notice and holiday calendar classification, any year and both legs.
 * B. Pricing as LIVE on 18 Dec 2026 (copy of /pricing/public: Christmas 100% 24–27 Dec, New Year
 *    100% 30 Dec–1 Jan, 14% every hour and weekend). Records today's behaviour, including the
 *    conflicts reported to the owner (27 Dec, 30 Dec, 17 March). Nothing here changes it.
 * C. Pricing with the PROPOSED dashboard settings (no code change): Christmas 24–26 Dec, New Year
 *    31 Dec–1 Jan at 100%, St Patrick's Day 17 March at 50%, 20% on the other days 14–31 Dec. Shows the existing
 *    engine then gives exactly the six dates, every year, once per leg, never stacked, before the
 *    5% return discount, with airport charges outside this calculation.
 * D. QuoteCard only renders the notice.
 * Run: npx tsx scripts/check-festive-pricing-notice.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import FestivePricingNotice from "../src/components/FestivePricingNotice";
(globalThis as unknown as { React: typeof React }).React = React;
import { defaultOwnerPricingSettings, normalizeOwnerPricingSettings } from "../shared/owner-pricing-config";
import type { SpecialDateFare } from "../shared/special-date-fares";
import { applyTripPremium, tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { holidayNoticeKind, holidayPricingNotices } from "../src/lib/festive-pricing-notice";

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
// Proposed dashboard settings (option A, matching the owner's written intent): the 20% Christmas period
// 14–31 Dec stays, and three annual "All journeys" special dates at 100% take precedence on the six
// Christmas and New Year days and 50% on St Patrick's Day (owner decision, 18 Dec 2026 08:18) take precedence.
// Highest rate wins, so nothing stacks. No code change is needed to set these.
const PROPOSED = normalizeOwnerPricingSettings({
  ...base, ...timeSettings,
  christmas: { enabled: true, surchargeRate: 0.2, startMonthDay: "12-14", endMonthDay: "12-31" },
  specialDateFares: [
    rule("Christmas Eve to Boxing Day", "2026-12-24T00:00", "2026-12-26T23:59", 1),
    rule("New Year", "2026-12-31T00:00", "2027-01-01T23:59", 1),
    rule("St Patrick's Day", "2027-03-17T00:00", "2027-03-17T23:59", 0.5),
  ],
});
const STANDARD = 0.14;
const HOLIDAY_RATE: Record<string, number> = { "03-17": 0.5, "12-24": 1, "12-25": 1, "12-26": 1, "12-31": 1, "01-01": 1 };
const holidayRate = (d: string) => HOLIDAY_RATE[d.slice(5)];
const FARE = 100;
type P = typeof LIVE;
const rate = (p: P, date: string, time = "12:00") => tripSurchargeRate(date, time, p);
const oneWay = (p: P, date: string) => applyTripPremium(FARE, { outboundDate: date, outboundTime: "12:00" }, undefined, { pricing: p }).total;
const ret = (p: P, out: string, back: string) => applyTripPremium(FARE,
  { outboundDate: out, outboundTime: "12:00", returnDate: back, returnTime: "12:00", returnJourney: true },
  undefined, { pricing: p, returnDiscountRate: 0.05 });
const notices = (out: string, back?: string) => holidayPricingNotices({ outboundDate: out, returnJourney: Boolean(back), returnDate: back }).map(n => n.kind);
const texts = (out: string, back?: string) => holidayPricingNotices({ outboundDate: out, returnJourney: Boolean(back), returnDate: back });
const money = (n: number) => Math.round(n * 100) / 100;

// ---------- A. Notices ----------
const HOLIDAYS: Array<[string, "festive" | "st-patricks"]> = [
  ["03-17", "st-patricks"], ["12-24", "festive"], ["12-25", "festive"], ["12-26", "festive"], ["12-31", "festive"], ["01-01", "festive"],
];
const ORDINARY = ["03-16", "03-18", "12-23", "12-27", "12-30", "01-02"];
check("A1. six dates remain classified, but only St Patrick's Day displays a notice, 2026–2035", () => {
  for (let y = 2026; y <= 2035; y++) for (const [md, kind] of HOLIDAYS) {
    const day = `${y}-${md}`;
    assert.equal(holidayNoticeKind(day), kind, day);
    assert.deepEqual(notices(day), kind === "festive" ? [] : ["st-patricks"], day);
  }
});
check("A2. surrounding dates show nothing, 2026–2035", () => {
  for (let y = 2026; y <= 2035; y++) for (const md of ORDINARY) assert.equal(holidayNoticeKind(`${y}-${md}`), undefined, `${y}-${md}`);
  for (const bad of ["", undefined, null, "25/12/2026", "2026-12-25T10:00"]) assert.equal(holidayNoticeKind(bad), undefined);
});
check("A3. both festive legs hidden; a return St Patrick's Day notice still appears", () => {
  assert.deepEqual(notices("2026-12-23", "2026-12-25"), []);
  assert.deepEqual(notices("2026-12-31", "2027-01-02"), []);
  assert.deepEqual(notices("2026-12-24", "2026-12-26"), [], "both festive legs hidden");
  assert.deepEqual(notices("2027-03-16", "2027-03-17"), ["st-patricks"]);
  assert.deepEqual(notices("2026-12-31", "2027-03-17"), ["st-patricks"], "mixed holiday: only St Patrick's Day");
  assert.deepEqual(notices("2027-03-17", "2027-12-25"), ["st-patricks"], "festive return hidden");
  assert.deepEqual(notices("2026-12-20", "2026-12-23"), []);
  assert.deepEqual(holidayPricingNotices({ outboundDate: "2026-12-20", returnJourney: false, returnDate: "2026-12-25" }), []);
  assert.deepEqual(holidayPricingNotices({ outboundDate: "2027-03-16", returnJourney: false, returnDate: "2027-03-17" }), []);
});
check("A4. St Patrick's Day text and reminder unchanged; festive full/reminder absent", () => {
  const tail = " due to limited driver availability. This rate is already included in your quoted fare.";
  const plain = (x: string) => x.replace(/\u00a0/g, " ");
  const one = texts("2027-03-17")[0];
  assert.equal(plain(one.title), "St Patrick’s Day Pricing");
  assert.equal(plain(one.text), "A special holiday rate applies to your journey on St Patrick’s Day" + tail);
  assert.equal(plain(one.reminder), "St Patrick’s Day rate included in your fare.");
  assert.ok(one.text.includes("St\u00a0Patrick’s"), "St and Patrick’s never split across lines");
  assert.ok(!/doubl|100%|twice|surcharge/i.test(one.title + one.text + one.reminder));
  for (const [md, kind] of HOLIDAYS) if (kind === "festive") {
    assert.deepEqual(texts(`2027-${md}`), [], md);
    assert.deepEqual(texts("2027-02-13", `2027-${md}`), [], md);
  }
  assert.equal(plain(texts("2027-03-17", "2027-12-31")[0].text), "A special holiday rate applies to your journey on St Patrick’s Day" + tail);
});

check("A5. rendered full and reminder notices have no festive markup or empty box", () => {
  for (const variant of ["full", "reminder"] as const) for (const tone of ["light", "dark"] as const) {
    const render = (outboundDate: string, returnDate?: string) => renderToStaticMarkup(
      React.createElement(FestivePricingNotice, { outboundDate, returnDate, returnJourney: Boolean(returnDate), variant, tone })
    );
    for (const [md, kind] of HOLIDAYS) if (kind === "festive") {
      assert.equal(render(`2027-${md}`), "", md);
      assert.equal(render("2027-02-13", `2027-${md}`), "", md);
    }
    const mixed = render("2027-03-17", "2027-12-31");
    assert.match(mixed, /data-holiday-notice="st-patricks"/);
    assert.doesNotMatch(mixed, /Festive Holiday Pricing|special festive rate|Festive rate included|New Year/);
  }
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
check("C1. proposed: 1.5× on St Patrick's Day and 2× on the five festive days, 2027–2031 (one-way)", () => {
  for (let y = 2027; y <= 2031; y++) {
    for (const [md] of HOLIDAYS) {
      const d = `${md < "06" ? y : y - 1}-${md}`;
      assert.equal(rate(PROPOSED, d), holidayRate(d), d);
      assert.equal(money(oneWay(PROPOSED, d)), money(FARE * (1 + holidayRate(d))), d);
    }
  }
  // Owner's worked example: £58 base.
  const fare58 = (d: string) => money(applyTripPremium(58, { outboundDate: d, outboundTime: "12:00" }, undefined, { pricing: PROPOSED }).total);
  assert.equal(fare58("2027-03-17"), 87, "St Patrick's Day £87");
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"]) assert.equal(fare58(d), 116, d);
  for (const d of ["2026-12-14", "2026-12-20", "2026-12-23", "2026-12-27", "2026-12-30"]) assert.equal(fare58(d), 69.6, d);
  assert.equal(fare58("2027-01-02"), 66.12, "ordinary day £66.12 (14%)");
});
check("C2. proposed: surrounding dates keep their ordinary rate (20% Christmas period in Dec, else 14%), 2027–2031", () => {
  for (let y = 2027; y <= 2031; y++) for (const md of ORDINARY) {
    const d = `${md < "06" ? y : y - 1}-${md}`;
    const expected = md.startsWith("12-") ? 0.2 : STANDARD;
    assert.equal(rate(PROPOSED, d), expected, d);
    assert.equal(money(oneWay(PROPOSED, d)), money(FARE * (1 + expected)), d);
  }
});
check("C3. proposed: never stacked (holiday + night + weekend = holiday only)", () => {
  assert.equal(rate(PROPOSED, "2027-12-25", "23:00"), 1, "Sat 25 Dec 2027 at 23:00");
  assert.equal(rate(PROPOSED, "2030-03-17", "02:00"), 0.5, "Sun 17 Mar 2030 at 02:00: 50%, not 64%");
  assert.equal(rate(PROPOSED, "2027-01-01", "00:00"), 1);
  assert.equal(rate(PROPOSED, "2027-01-01", "23:59"), 1);
  assert.equal(rate(PROPOSED, "2027-01-02", "00:00"), STANDARD, "ends at midnight London time");
  assert.equal(rate(PROPOSED, "2027-12-27", "00:00"), 0.2, "after Boxing Day: back to the 20% Christmas period, not 120%");
  assert.equal(rate(PROPOSED, "2027-03-16", "23:59"), STANDARD);
});
check("C4. proposed: return legs priced separately, 5% return discount kept", () => {
  const cases: Array<[string, string, number]> = [
    ["2026-12-23", "2026-12-25", 20 + 100],
    ["2026-12-31", "2027-01-02", 100 + 14],
    ["2027-12-20", "2027-12-24", 20 + 100],
    ["2028-03-16", "2028-03-17", 14 + 50],
    ["2029-12-24", "2030-01-01", 100 + 100],
    ["2029-12-27", "2029-12-30", 20 + 20],
  ];
  for (const [out, back, premium] of cases) {
    const r = ret(PROPOSED, out, back);
    assert.equal(money(r.premiumAmount), premium, `${out} → ${back}`);
    assert.equal(money(r.total), money((FARE * 2 + premium) * 0.95), `${out} → ${back}`);
  }
});
check("C5. proposed: calendar holiday classification and fare agree on every day of 2027–2030", () => {
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2031, 0, 1); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    assert.equal(rate(PROPOSED, d) >= 0.5, Boolean(holidayNoticeKind(d)), d);
    if (holidayNoticeKind(d)) assert.equal(rate(PROPOSED, d), holidayRate(d), d);
  }
});

// ---------- E. Audit: boundaries, years, time zones, dashboard edits, supplements ----------
import { auditChristmasPeriod, auditHolidayPricing, holidayRateActiveAt } from "../src/lib/holiday-pricing-audit";
import { validateOwnerPricingInput } from "../shared/owner-pricing-config";

check("E1. boundaries for every holiday, 2026–2032: 23:59 before, 00:00 start, 23:59 last minute, 00:00 after", () => {
  for (let y = 2026; y <= 2032; y++) for (const [md] of HOLIDAYS) {
    const d = `${y}-${md}`;
    const prev = new Date(Date.parse(d + "T12:00:00Z") - 86400000).toISOString().slice(0, 10);
    const next = new Date(Date.parse(d + "T12:00:00Z") + 86400000).toISOString().slice(0, 10);
    const prevHoliday = HOLIDAYS.some(([m]) => m === prev.slice(5));
    const nextHoliday = HOLIDAYS.some(([m]) => m === next.slice(5));
    assert.equal(rate(PROPOSED, d, "00:00"), holidayRate(d), d + " 00:00");
    assert.equal(rate(PROPOSED, d, "23:59"), holidayRate(d), d + " 23:59");
    if (!prevHoliday) assert.ok(rate(PROPOSED, prev, "23:59") < holidayRate(d), prev + " 23:59 not holiday");
    if (!nextHoliday) assert.ok(rate(PROPOSED, next, "00:00") < holidayRate(d), next + " 00:00 not holiday");
  }
});
check("E2. crossing midnight: priced on the scheduled pickup time only", () => {
  // Pickup 23:30 on 23 Dec arriving after midnight on Christmas Eve: not the holiday rate.
  assert.equal(rate(PROPOSED, "2027-12-23", "23:30"), 0.2);
  // Pickup 23:30 on Boxing Day finishing on 27 Dec: the holiday rate still applies.
  assert.equal(rate(PROPOSED, "2027-12-26", "23:30"), 1);
  // 16 → 17 March and 17 → 18 March.
  assert.equal(rate(PROPOSED, "2028-03-16", "23:45"), STANDARD);
  assert.equal(rate(PROPOSED, "2028-03-17", "23:45"), 0.5);
});
check("E3. GMT/BST and server time zone do not move the boundaries (wall-clock Europe/London)", () => {
  const saved = process.env.TZ;
  try {
    for (const tz of ["UTC", "Europe/London", "America/New_York", "Asia/Tokyo"]) {
      process.env.TZ = tz;
      assert.equal(rate(PROPOSED, "2029-03-17", "00:00"), 0.5, tz);
      assert.equal(rate(PROPOSED, "2029-03-16", "23:59"), STANDARD, tz);
      assert.equal(rate(PROPOSED, "2029-12-31", "00:00"), 1, tz);
      assert.equal(rate(PROPOSED, "2030-01-02", "00:00"), STANDARD, tz);
      // A BST date (no holiday) stays ordinary.
      assert.equal(rate(PROPOSED, "2029-07-17", "00:00"), STANDARD, tz);
    }
  } finally { process.env.TZ = saved; }
});
check("E4. supplement and return discount: Estate supplement added once, never multiplied", () => {
  const r = applyTripPremium(FARE, { outboundDate: "2027-12-25", outboundTime: "12:00", returnDate: "2027-12-28", returnTime: "12:00", returnJourney: true },
    undefined, { pricing: PROPOSED, returnDiscountRate: 0.05, flatSupplementPerLegGbp: 10 });
  assert.equal(money(r.premiumAmount), 100 + 20);
  assert.equal(money(r.total), money((200 + 120 + 20) * 0.95), "(fares + holiday/Christmas + £10 × 2) − 5%");
  // Airport access charges are added outside applyTripPremium (see its contract) so they are never doubled.
  assert.match(readFileSync("src/lib/point-to-point-premium.ts", "utf8"), /Airport\/barrier\/Express charges are added later and never enter this function/);
});
check("E5. dashboard edits reach the engine: disable a rule, change its rate, saved via the same validator", () => {
  const edited = validateOwnerPricingInput({ ...PROPOSED,
    specialDateFares: PROPOSED.specialDateFares!.map(r => r.name === "St Patrick's Day" ? { ...r, rate: 0.5 } : r.name === "New Year" ? { ...r, enabled: false } : r) });
  assert.ok(edited.ok, JSON.stringify(!edited.ok && edited.errors));
  const s2 = edited.ok ? edited.settings : PROPOSED;
  assert.equal(rate(s2, "2028-03-17"), 0.5, "St Patrick's Day at 1.5×");
  const s3ok = validateOwnerPricingInput({ ...PROPOSED,
    specialDateFares: PROPOSED.specialDateFares!.map(r => r.name === "St Patrick's Day" ? { ...r, rate: 0.75 } : r) });
  assert.ok(s3ok.ok);
  assert.equal(rate(s3ok.ok ? s3ok.settings : PROPOSED, "2028-03-17"), 0.75, "rate change in the dashboard reaches the engine");
  assert.equal(rate(s2, "2027-12-31"), 0.2, "New Year off: 31 Dec back to the 20% Christmas period");
  assert.equal(rate(s2, "2028-01-01"), STANDARD, "1 Jan back to ordinary");
});
check("E6. audit: live settings flagged, proposed settings correct for 2026–2030", () => {
  const live = auditHolidayPricing(LIVE, 2027);
  const byDay = Object.fromEntries(live.map(r => [r.date.slice(5), r]));
  assert.match(byDay["03-17"].issues.join(" "), /No holiday rate/);
  assert.ok(auditChristmasPeriod(LIVE, 2027).length > 0, "live has no 20% period");
  assert.deepEqual(auditChristmasPeriod(PROPOSED, 2027), []);
  assert.deepEqual(auditChristmasPeriod(PROPOSED, 2030), []);
  assert.match(byDay["12-26"].issues.join(" "), /continues past midnight/, "27 Dec also charged");
  assert.match(byDay["12-31"].issues.join(" "), /starts before 00:00/, "30 Dec also charged");
  assert.deepEqual(byDay["12-25"].issues, []);
  for (let y = 2026; y <= 2030; y++) {
    for (const r of auditHolidayPricing(PROPOSED, y)) {
      assert.deepEqual(r.issues, [], `${r.date}: ${r.issues.join(" ")}`);
      assert.equal(r.multiplier, r.date.endsWith("03-17") ? 1.5 : 2);
      assert.ok(r.enabled && r.everyYear);
    }
  }
  assert.deepEqual(holidayRateActiveAt(PROPOSED, "2027-12-25", "12:00"), { active: true, multiplier: 2 });
  assert.deepEqual(holidayRateActiveAt(PROPOSED, "2027-12-27", "00:00"), { active: false, multiplier: 1.2 });
});
check("E7. the dashboard check is read only and sits in the pricing panel", () => {
  const panel = readFileSync("src/components/OwnerPricingPanel.tsx", "utf8");
  assert.equal((panel.match(/<OwnerHolidayPricingSummary pricing=\{draft\} \/>/g) ?? []).length, 1);
  const summary = readFileSync("src/components/OwnerHolidayPricingSummary.tsx", "utf8");
  assert.ok(!/update\(|setDraft|fetch\(|ownerFetch|save/i.test(summary.replace(/before you save|edit and save/g, "")), "no writes");
});

// ---------- D. QuoteCard wiring ----------
check("D. QuoteCard: display-only notices under every fare layout and a reminder in the booking summary", () => {
  const src = readFileSync("src/components/QuoteCard.tsx", "utf8");
  assert.equal((src.match(/<FestivePricingNotice /g) ?? []).length, 4);
  // 1. Price summary panel (request and other non-instant flows): directly after the fixed-price line.
  const fare = src.indexOf("<FixedPriceAssurance");
  const first = src.indexOf("<FestivePricingNotice ");
  assert.ok(fare > 0 && first > fare && first - fare < 400, "price summary panel");
  // 2. Instant quote result card (tablet and desktop): the showcase's holidayNote slot, under the price.
  assert.match(src, /holidayNote=\{testChargeAmount === null && !appliedPersonalQuote && !authoritativeQuoteFailed \? \(\s*<FestivePricingNotice tone="light"/);
  const showcase = readFileSync("src/components/QuoteResultShowcase.tsx", "utf8");
  assert.ok(showcase.indexOf("{holidayNote}") > showcase.indexOf("data-quote-result-price"), "rendered after the price");
  assert.ok(showcase.indexOf("{holidayNote}") < showcase.lastIndexOf("data-quote-result-main-action"), "before the book button");
  // 3. Phones and tablets (below 1200px): straight under the selected vehicle card, via its selectedFooter slot,
  // which only the selected card renders (shown once, follows a change of vehicle). Nothing is passed on
  // ordinary dates, so no empty box appears.
  assert.match(src, /selectedFooter=\{\s*design2Home && liveQuote && !isVehiclePersonalQuote && !appliedPersonalQuote && testChargeAmount === null &&\s*!authoritativeQuoteFailed && holidayPricingNotices\(\{ outboundDate: tripDate, returnJourney, returnDate \}\)\.length \? \(\s*<FestivePricingNotice tone="light"/);
  assert.ok(!src.includes("data-d3-holiday-notice"), "no second copy below the vehicle list");
  const cats = readFileSync("src/components/QuoteVehicleCategories.tsx", "utf8");
  assert.match(cats, /\{isSelected && selectedFooter \? \(\s*<div data-vehicle-selected-footer>\{selectedFooter\}<\/div>/);
  const css = readFileSync("src/app/globals.css", "utf8") + readFileSync("src/app/mobile-quote-results-compact.css", "utf8");
  assert.match(css, /html\[data-mobile-d3\] \[data-vehicle-selected-footer\]:has\(\[data-festive-pricing-notice\]\) \{/);
  assert.ok(!css.includes("data-d3-holiday-notice"));
  // Desktop 1200px+: the result panel is navy there, so the notice switches to white text.
  assert.match(css, /\[data-quote-result-card\] \[data-festive-pricing-notice\] p \{ color: rgba\(255, 255, 255, 0\.78\) !important; \}/);
  // 4. Booking summary: the one-line reminder.
  assert.equal((src.match(/<FestivePricingNotice variant="reminder"/g) ?? []).length, 1, "summary uses the short reminder");
  const second = src.lastIndexOf("<FestivePricingNotice variant=\"reminder\"");
  assert.ok(second > src.indexOf("<QuoteCheckoutSummary") && second < src.indexOf("</QuoteCheckoutSummary>"), "inside the booking summary");
  const component = readFileSync("src/components/FestivePricingNotice.tsx", "utf8");
  assert.deepEqual(component.match(/^import .*$/gm), ['import { holidayPricingNotices } from "@/lib/festive-pricing-notice";'], "wording only");
});

console.log(`All ${passed} holiday pricing notice checks passed.`);
