/**
 * Journey quotes sent to a customer keep the date and time they were agreed for (owner brief, 21 Dec 2026).
 * What was set when the quote was issued is locked for the customer; only the owner can amend it. Anything
 * that was left open ("choose your pickup time") stays the customer's to fill in.
 * The instant quote calculator and the 5% loyalty offer are not journey quotes and are never locked.
 */
export const QUOTE_LOCK_MESSAGE =
  "This quote is based on your agreed journey details. If you need to change your travel date or time, please contact us before completing your booking.";
export const QUOTE_LOCKED_CODE = "quote_schedule_locked";

export type QuoteScheduleField = "outboundDate" | "outboundTime" | "returnDate" | "returnTime";
export const QUOTE_SCHEDULE_FIELDS: readonly QuoteScheduleField[] = ["outboundDate", "outboundTime", "returnDate", "returnTime"];
export type QuoteScheduleValues = Partial<Record<QuoteScheduleField, string>>;

const value = (v: unknown) => String(v ?? "").trim();

/** The parts of the schedule that were agreed when the quote was issued. */
export function lockedScheduleFields(
  schedule: QuoteScheduleValues,
  returnJourney: boolean,
  chosenByCustomer: readonly QuoteScheduleField[] = [],
): QuoteScheduleField[] {
  return QUOTE_SCHEDULE_FIELDS.filter((f) => (returnJourney || !f.startsWith("return")) && value(schedule[f]) !== "" && !chosenByCustomer.includes(f));
}

/** True when a request tries to move something that was agreed. A value left out is not a change. */
export function changesLockedSchedule(schedule: QuoteScheduleValues, locked: readonly QuoteScheduleField[], requested: QuoteScheduleValues): boolean {
  return locked.some((f) => value(requested[f]) !== "" && value(requested[f]).slice(0, f.endsWith("Time") ? 5 : 10) !== value(schedule[f]));
}
