/**
 * A test journey date that no special-date rule covers (owner pricing investigation, 20 Dec 2026).
 * Tests that expect ordinary-day fares used "today + N days", which silently broke whenever that day
 * fell on the owner's New Year (or other) special-date rate. Use this instead.
 */
import { defaultSpecialDateFares, matchingSpecialDateFare, type SpecialDateFare } from "../shared/special-date-fares";

export function ordinaryFareDay(fromMs: number, rules: readonly SpecialDateFare[] = defaultSpecialDateFares(), time = "12:00"): string {
  for (let i = 0; i < 400; i++) {
    const day = new Date(fromMs + i * 86400000).toISOString().slice(0, 10);
    // A rule for "all" journeys, or any venue rule, makes the day special for someone: skip it.
    if (!rules.some((rule) => rule.enabled && matchingSpecialDateFare([{ ...rule, direction: "all" }], day, time, {}))) return day;
  }
  throw new Error("no ordinary fare day within 400 days");
}
