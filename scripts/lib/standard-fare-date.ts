// A trip date for tests that expect STANDARD fares (owner instruction, 20 Dec 2026: tests must not
// start failing when the calendar reaches Christmas, New Year, St Patrick's Day or any other
// exceptional pricing date).
//
// Starting `daysAhead` days from `from`, returns the first date (YYYY-MM-DD) that is:
//  - a weekday with no premium window at the given time under the default pricing rules, with
//    every window switched on (Christmas period, weekend, evening, night),
//  - not inside any special-date fare rule (the defaults, or the settings a test passes in), for
//    any journey: every enabled rule is treated as covering all journeys, whatever its venue,
//  - not a Northern Ireland bank holiday or a weekend joined to one (St Patrick's Day, Easter,
//    the Twelfth, Christmas, Boxing Day…), even where those don't change fares today, and
//  - not in the extra exceptional dates listed below.
// It never returns a date the real pricing code would treat as special, because it asks that code.
import { DEFAULT_CHRISTMAS_PRICING, DEFAULT_EVENING_PRICING, defaultPremiumWindowRules, surchargeRateForDateTime } from "../../shared/owner-pricing-config";
import { isBankHolidayPeriod } from "../../shared/seasonal-booking-message";
import { defaultSpecialDateFares, matchingSpecialDateFare, type SpecialDateFare } from "../../shared/special-date-fares";

/** Month-days that are exceptional even when no default rule prices them (big events, eves). */
const EXTRA_EXCEPTIONAL_MONTH_DAYS = new Set(["12-24", "12-31", "03-17", "07-11", "07-12", "10-31"]);

export function standardFareTestDate(
  daysAhead = 10,
  time = "12:00",
  from: Date = new Date(),
  specialDateRules: readonly SpecialDateFare[] = defaultSpecialDateFares(),
): string {
  const anyJourney = specialDateRules.filter((rule) => rule.enabled).map((rule) => ({ ...rule, direction: "all" as const }));
  const [hours, minutes] = time.split(":").map(Number);
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + daysAhead));
  for (let i = 0; i < 400; i += 1) {
    const date = cursor.toISOString().slice(0, 10);
    const day = cursor.getUTCDay();
    const premium = surchargeRateForDateTime({
      day,
      minutes: hours * 60 + minutes,
      date,
      christmasRate: 1,
      nightRate: 1,
      eveningRate: 1,
      weekendRate: 1,
      // Every premium window switched on, so a date counts as standard only if none could apply.
      rules: {
        ...defaultPremiumWindowRules(),
        christmasEnabled: true,
        christmasStartMonthDay: DEFAULT_CHRISTMAS_PRICING.startMonthDay,
        christmasEndMonthDay: DEFAULT_CHRISTMAS_PRICING.endMonthDay,
        eveningEnabled: true,
        eveningStartMinutes: DEFAULT_EVENING_PRICING.startMinutes,
        eveningEndMinutes: DEFAULT_EVENING_PRICING.endMinutes,
      },
    });
    const special = matchingSpecialDateFare(anyJourney, date, time, {});
    const weekend = day === 0 || day === 6;
    if (!weekend && premium === 0 && !special && !isBankHolidayPeriod(date) && !EXTRA_EXCEPTIONAL_MONTH_DAYS.has(date.slice(5))) {
      return date;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  throw new Error("No standard-fare date found within 400 days");
}
