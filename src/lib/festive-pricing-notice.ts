/**
 * Holiday pricing notices (owner requests, 18 Dec 2026).
 *
 * Display only: decides which short note the customer sees under the quoted fare and on the
 * booking summary. It never changes a fare. The holiday rates themselves stay in the Owner
 * Dashboard pricing settings (Christmas period and special date fares).
 *
 * Dates are matched by month and day only, so they repeat every year (2027, 2028 and beyond)
 * with no year stored. The date is the pickup's local calendar date in Europe/London, exactly
 * as the customer picks it in the quote form (YYYY-MM-DD), which is also the date the pricing
 * engine uses.
 */
export type HolidayNoticeKind = "festive" | "st-patricks";

/** The six annual holidays, by month-day, with the name the customer sees. */
export const HOLIDAY_NOTICE_DATES: Readonly<Record<string, { kind: HolidayNoticeKind; name: string }>> = {
  "03-17": { kind: "st-patricks", name: "St\u00a0Patrick’s Day" },
  "12-24": { kind: "festive", name: "Christmas Eve" },
  "12-25": { kind: "festive", name: "Christmas Day" },
  "12-26": { kind: "festive", name: "Boxing Day" },
  "12-31": { kind: "festive", name: "New Year’s Eve" },
  "01-01": { kind: "festive", name: "New Year’s Day" },
};

export const HOLIDAY_NOTICE_TITLES: Readonly<Record<HolidayNoticeKind, string>> = {
  festive: "Festive Holiday Pricing",
  "st-patricks": "St\u00a0Patrick’s Day Pricing",
};

export type HolidayNotice = {
  kind: HolidayNoticeKind;
  title: string;
  /** Full explanation, shown under the quoted fare. */
  text: string;
  /** One-line reminder, shown in the booking summary. */
  reminder: string;
};

function holidayFor(date: string | null | undefined) {
  const match = /^\d{4}-(\d\d-\d\d)$/.exec((date ?? "").trim());
  return match ? HOLIDAY_NOTICE_DATES[match[1]] : undefined;
}

/** The notice kind for a YYYY-MM-DD date (any year), or undefined for an ordinary date. */
export function holidayNoticeKind(date: string | null | undefined): HolidayNoticeKind | undefined {
  return holidayFor(date)?.kind;
}

function joinNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
}

/**
 * The notices for this booking, naming the customer's own holiday date(s).
 * Owner instruction 28 Dec 2026: hide the Christmas/New Year festive message and reminder
 * everywhere on the customer website; retain St Patrick's Day wording and all fare rules.
 * Calendar classifications remain available for the pricing regression checks.
 * A return date counts only for a return booking. Empty for ordinary and hidden festive dates.
 */
export function holidayPricingNotices(input: {
  outboundDate?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
}): HolidayNotice[] {
  const legs = [holidayFor(input.outboundDate), input.returnJourney ? holidayFor(input.returnDate) : undefined]
    .filter((h): h is { kind: HolidayNoticeKind; name: string } => h?.kind === "st-patricks");
  const kinds = [...new Set(legs.map(h => h.kind))];
  return kinds.map(kind => {
    const legsOfKind = legs.filter(h => h.kind === kind);
    const names = [...new Set(legsOfKind.map(h => h.name))];
    const journey = legsOfKind.length > 1 ? "your journeys" : "your journey";
    const kindOfRate = kind === "festive" ? "festive" : "holiday";
    return {
      kind,
      title: HOLIDAY_NOTICE_TITLES[kind],
      text: `A special ${kindOfRate} rate applies to ${journey} on ${joinNames(names)} due to limited driver availability. ` +
        "This rate is already included in your quoted fare.",
      reminder: `${kind === "festive" ? "Festive" : "St\u00a0Patrick’s Day"} rate included in your fare.`,
    };
  });
}
