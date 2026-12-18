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

export const HOLIDAY_NOTICE_MONTH_DAYS: Readonly<Record<string, HolidayNoticeKind>> = {
  "03-17": "st-patricks",
  "12-24": "festive",
  "12-25": "festive",
  "12-26": "festive",
  "12-31": "festive",
  "01-01": "festive",
};

export const HOLIDAY_NOTICES: Readonly<Record<HolidayNoticeKind, { title: string; text: string }>> = {
  festive: {
    title: "Festive Holiday Pricing",
    text:
      "A special festive rate applies to journeys on Christmas Eve, Christmas Day, Boxing Day, " +
      "New Year’s Eve and New Year’s Day due to limited driver availability. " +
      "This rate is already included in your quoted fare.",
  },
  "st-patricks": {
    title: "St Patrick’s Day Pricing",
    text:
      "A special holiday rate applies to journeys on St Patrick’s Day due to limited driver availability. " +
      "This rate is already included in your quoted fare.",
  },
};

/** The notice for a YYYY-MM-DD date (any year), or undefined for an ordinary date. */
export function holidayNoticeKind(date: string | null | undefined): HolidayNoticeKind | undefined {
  const match = /^\d{4}-(\d\d-\d\d)$/.exec((date ?? "").trim());
  return match ? HOLIDAY_NOTICE_MONTH_DAYS[match[1]] : undefined;
}

/**
 * The notices to show, outward leg first, each at most once. A return date counts only for a
 * return booking. Empty for ordinary dates.
 */
export function holidayPricingNotices(input: {
  outboundDate?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
}): HolidayNoticeKind[] {
  const kinds = [holidayNoticeKind(input.outboundDate), input.returnJourney ? holidayNoticeKind(input.returnDate) : undefined];
  return [...new Set(kinds.filter((k): k is HolidayNoticeKind => Boolean(k)))];
}
