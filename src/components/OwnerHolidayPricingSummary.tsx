"use client";

import { useMemo, useState } from "react";
import type { OwnerPricingEngineInput } from "@/lib/point-to-point-premium";
import { auditChristmasPeriod, auditHolidayPricing, holidayRateActiveAt, INTENDED_CHRISTMAS_PERIOD } from "@/lib/holiday-pricing-audit";

/**
 * Owner Dashboard: read-only check of the six annual holidays against the pricing settings being
 * edited (Christmas pricing and Events & special dates below). Nothing here changes a fare; the
 * rules are still set in those sections, so there is one source of truth.
 */
export default function OwnerHolidayPricingSummary({ pricing }: { pricing: OwnerPricingEngineInput }) {
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [when, setWhen] = useState(`${thisYear}-12-25T12:00`);
  const rows = useMemo(() => auditHolidayPricing(pricing, year), [pricing, year]);
  const periodWrong = useMemo(() => auditChristmasPeriod(pricing, year), [pricing, year]);
  const [date, time] = when.split("T");
  const active = date && time ? holidayRateActiveAt(pricing, date, time) : null;
  const ok = rows.every(r => r.issues.length === 0) && periodWrong.length === 0;

  return (
    <section className="rounded-2xl border border-white/10 bg-navy/50 p-4" data-holiday-pricing-summary>
      <h3 className="text-sm font-semibold uppercase tracking-wider text-emerald">Annual holiday pricing check</h3>
      <p className="mt-2 text-sm text-white/75">
        Reads the Christmas pricing and special date rules below, exactly as the quote tools price them
        (Europe/London pickup time, highest rate only, each return leg on its own date). Intended: 1.50× the base
        vehicle fare on St Patrick’s Day, 2.00× on the five Christmas and New Year days, each from 00:00 to midnight,
        and {Math.round(INTENDED_CHRISTMAS_PERIOD.rate * 100)}% on the other days from 14 to 31 December. Change a rule
        below and this check updates before you save.
      </p>
      <label className="mt-3 block text-sm text-white/80">
        Year{" "}
        <select className="ml-2 rounded-md bg-navy px-2 py-1 text-white" value={year} onChange={e => setYear(Number(e.target.value))}>
          {[0, 1, 2, 3, 4].map(n => <option key={n} value={thisYear + n}>{thisYear + n}</option>)}
        </select>
      </label>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-xs text-white/85">
          <thead className="text-white/60">
            <tr>
              <th className="py-1 pr-2">Holiday</th><th className="pr-2">Rule</th><th className="pr-2">On</th>
              <th className="pr-2">Repeats</th><th className="pr-2">Starts</th><th className="pr-2">Ends</th>
              <th className="pr-2">Multiplier</th><th>Check</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.date} className="border-t border-white/10 align-top" data-holiday-row={r.date.slice(5)}>
                <td className="py-1.5 pr-2 font-semibold text-white">{r.name}<span className="block font-normal text-white/55">{r.date}</span></td>
                <td className="pr-2">{r.coveredBy.length ? r.coveredBy.join(" · ") : "None"}</td>
                <td className="pr-2">{r.coveredBy.length ? (r.enabled ? "Yes" : "Off") : "—"}</td>
                <td className="pr-2">{r.coveredBy.length ? (r.everyYear ? "Every year" : "This year only") : "—"}</td>
                <td className="pr-2">{r.date} 00:00{r.startsAtMidnight ? "" : " ✕"}</td>
                <td className="pr-2">next day 00:00{r.endsAtMidnight ? "" : " ✕"}</td>
                <td className="pr-2">{r.multiplier.toFixed(2)}×<span className="block text-white/55">intended {r.intendedMultiplier.toFixed(2)}×</span></td>
                <td className={r.issues.length ? "text-amber-200" : "text-emerald"}>{r.issues.length ? r.issues.join(" ") : "Correct"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={`mt-2 text-sm ${periodWrong.length ? "text-amber-200" : "text-emerald"}`} data-christmas-period-check>
        {periodWrong.length
          ? `Other days 14–31 December: ${periodWrong.map(w => `${Number(w.date.slice(8))} Dec ${Math.round(w.rate * 1000) / 10}%`).join(", ")} (intended ${Math.round(INTENDED_CHRISTMAS_PERIOD.rate * 100)}%).`
          : `Other days 14–31 December: ${Math.round(INTENDED_CHRISTMAS_PERIOD.rate * 100)}% as intended.`}
      </p>
      <p className={`mt-2 text-sm ${ok ? "text-emerald" : "text-amber-200"}`}>
        {ok ? "All six holidays are set as intended." : "Some holidays differ from the intended setting. Nothing is changed until you edit and save the rules below."}
      </p>
      <label className="mt-3 block text-sm text-white/80">
        Check a pickup date and time (local)
        <input type="datetime-local" className="ml-2 rounded-md bg-navy px-2 py-1 text-white" value={when} onChange={e => setWhen(e.target.value)} />
      </label>
      {active ? (
        <p className="mt-1 text-sm text-white/80" data-holiday-active={active.active ? "yes" : "no"}>
          {active.active ? "Holiday rate active" : "No holiday rate"}: {active.multiplier.toFixed(2)}× the base vehicle fare.
        </p>
      ) : null}
    </section>
  );
}
