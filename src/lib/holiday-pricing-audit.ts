/**
 * Annual holiday pricing audit (owner request, 18 Dec 2026). Read only.
 *
 * Reports, for each of the six annual holidays, what the EXISTING pricing settings do: which rule
 * covers the day, whether it is switched on and repeats every year, the rate as a multiplier of the
 * base vehicle fare, and whether the holiday rate starts at 00:00 and stops at 00:00 the next day.
 * Every answer comes from the same engine the quote tools use (tripSurchargeRate), so this adds no
 * second pricing system and never changes a fare. Times are Europe/London wall-clock times, as the
 * customer enters them.
 */
import { tripSurchargeRate, type OwnerPricingEngineInput } from "@/lib/point-to-point-premium";
import { isMonthDayInRange } from "../../shared/owner-pricing-config";
import type { SpecialDateFare } from "../../shared/special-date-fares";

export type AnnualHoliday = { name: string; monthDay: string; intendedMultiplier: number };

/** Owner decision, 18 Dec 2026: 1.5× the base vehicle fare on St Patrick's Day, 2× on the five festive days. */
export const ANNUAL_HOLIDAYS: readonly AnnualHoliday[] = [
  { name: "St Patrick’s Day", monthDay: "03-17", intendedMultiplier: 1.5 },
  { name: "Christmas Eve", monthDay: "12-24", intendedMultiplier: 2 },
  { name: "Christmas Day", monthDay: "12-25", intendedMultiplier: 2 },
  { name: "Boxing Day", monthDay: "12-26", intendedMultiplier: 2 },
  { name: "New Year’s Eve", monthDay: "12-31", intendedMultiplier: 2 },
  { name: "New Year’s Day", monthDay: "01-01", intendedMultiplier: 2 },
];

/** Owner decision, 18 Dec 2026: the other days from 14 to 31 December carry a 20% Christmas period rate. */
export const INTENDED_CHRISTMAS_PERIOD = { startMonthDay: "12-14", endMonthDay: "12-31", rate: 0.2 } as const;

function shiftDate(date: string, days: number): string {
  const t = Date.parse(date + "T12:00:00Z") + days * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

export type HolidayAuditRow = {
  name: string;
  date: string;
  /** Rules that set a rate on this day, e.g. "Christmas period (Christmas pricing)" or a special date name. */
  coveredBy: string[];
  enabled: boolean;
  everyYear: boolean;
  intendedMultiplier: number;
  /** Highest rate over the day, as a multiplier of the base vehicle fare (1 = no holiday increase). */
  multiplier: number;
  /** Ordinary rate on a nearby plain day, for comparison (e.g. 1.14 when 14% applies every hour). */
  ordinaryMultiplier: number;
  startsAtMidnight: boolean;
  endsAtMidnight: boolean;
  issues: string[];
};

function rulesCovering(pricing: OwnerPricingEngineInput, date: string) {
  const md = date.slice(5);
  const names: string[] = [];
  let enabled = false;
  let everyYear = true;
  const christmas = (pricing as { christmas?: { enabled: boolean; surchargeRate: number; startMonthDay: string; endMonthDay: string } }).christmas;
  if (christmas && isMonthDayInRange(md, christmas.startMonthDay, christmas.endMonthDay) && christmas.surchargeRate > 0) {
    names.push(`Christmas pricing ${Math.round(christmas.surchargeRate * 1000) / 10}%`);
    enabled ||= christmas.enabled;
  }
  const specials = ((pricing as { specialDateFares?: SpecialDateFare[] }).specialDateFares ?? [])
    .filter(r => r.direction === "all" && r.rate > 0);
  for (const r of specials) {
    const key = r.annual ? md : date;
    const s = (r.annual ? r.start.slice(5) : r.start).slice(0, r.annual ? 5 : 10);
    const e = (r.annual ? r.end.slice(5) : r.end).slice(0, r.annual ? 5 : 10);
    const hit = s <= e ? key >= s && key <= e : key >= s || key <= e;
    if (!hit) continue;
    names.push(`${r.name} ${Math.round(r.rate * 1000) / 10}%`);
    enabled ||= r.enabled;
    if (r.enabled && !r.annual) everyYear = false;
  }
  return { names, enabled, everyYear: names.length > 0 && everyYear };
}

export function auditHolidayPricing(pricing: OwnerPricingEngineInput, year: number): HolidayAuditRow[] {
  return ANNUAL_HOLIDAYS.map(({ name, monthDay, intendedMultiplier }) => {
    const date = `${year}-${monthDay}`;
    const before = shiftDate(date, -1);
    const after = shiftDate(date, 1);
    const rate = (d: string, t: string) => tripSurchargeRate(d, t, pricing);
    const dayRates = ["00:00", "06:00", "12:00", "18:00", "23:59"].map(t => rate(date, t));
    const holiday = Math.max(...dayRates);
    // A plain weekday nearby (same time of day) shows what an ordinary day costs.
    const ordinary = Math.min(rate(shiftDate(date, -7), "12:00"), rate(shiftDate(date, 7), "12:00"));
    const { names, enabled, everyYear } = rulesCovering(pricing, date);
    // Adjacent holidays (24–26 Dec, 31 Dec–1 Jan) run on into each other; that is not a boundary fault.
    const isHolidayDate = (d: string) => ANNUAL_HOLIDAYS.some(h => h.monthDay === d.slice(5));
    const startsAtMidnight = rate(date, "00:00") === holiday && (isHolidayDate(before) || rate(before, "23:59") < holiday);
    const endsAtMidnight = rate(date, "23:59") === holiday && (isHolidayDate(after) || rate(after, "00:00") < holiday);
    const multiplier = Math.round((1 + holiday) * 100) / 100;
    const issues: string[] = [];
    if (!names.length || holiday <= ordinary) issues.push("No holiday rate is set for this day.");
    else {
      if (Math.abs(multiplier - intendedMultiplier) > 0.001) issues.push(`Charged at ${multiplier.toFixed(2)}× the base fare, not ${intendedMultiplier.toFixed(2)}×.`);
      if (!everyYear) issues.push("Set for one year only.");
      if (dayRates.some(r => r !== holiday)) issues.push("The rate is not the same all day.");
      if (!startsAtMidnight) issues.push("The holiday rate starts before 00:00 (the previous day is charged the same).");
      if (!endsAtMidnight) issues.push("The holiday rate continues past midnight into the next day.");
    }
    return { name, date, intendedMultiplier, coveredBy: names, enabled, everyYear, multiplier, ordinaryMultiplier: Math.round((1 + ordinary) * 100) / 100,
      startsAtMidnight, endsAtMidnight, issues };
  });
}

/** Whether a holiday rate applies at a chosen local pickup date and time, and the multiplier charged. */
export function holidayRateActiveAt(pricing: OwnerPricingEngineInput, date: string, time: string): { active: boolean; multiplier: number } {
  const r = tripSurchargeRate(date, time, pricing);
  const ordinary = tripSurchargeRate(shiftDate(date, -7), time, pricing);
  const isHoliday = ANNUAL_HOLIDAYS.some(h => h.monthDay === date.slice(5));
  return { active: isHoliday && r > ordinary, multiplier: Math.round((1 + r) * 100) / 100 };
}

/**
 * The other days of the Christmas period (14–31 December, holidays excluded): each must be charged
 * the intended 20% at every hour, and nothing more. Returns the dates that differ.
 */
export function auditChristmasPeriod(pricing: OwnerPricingEngineInput, year: number): Array<{ date: string; rate: number }> {
  const wrong: Array<{ date: string; rate: number }> = [];
  for (let day = 14; day <= 31; day++) {
    const date = `${year}-12-${String(day).padStart(2, "0")}`;
    if (ANNUAL_HOLIDAYS.some(h => h.monthDay === date.slice(5))) continue;
    for (const time of ["00:00", "12:00", "23:59"]) {
      const rate = tripSurchargeRate(date, time, pricing);
      if (Math.abs(rate - INTENDED_CHRISTMAS_PERIOD.rate) > 0.0001) { wrong.push({ date, rate }); break; }
    }
  }
  return wrong;
}
