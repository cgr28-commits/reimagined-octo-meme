/**
 * The earliest pickup a WhatsApp customer can book right now, under the same rules the
 * booking check uses: the short-notice lead time, and overnight (when the owner can't
 * confirm an early short-notice pickup in time). Used so the chat says the real earliest
 * time straight away, instead of letting the customer guess later times one by one
 * (a late-night WhatsApp chat in December 2026: "now" → 02:10 → 02:12 → 02:14 → "earliest is 07:30").
 */
import { isBelowMinimumShortNoticeLead, isWithinMinimumBookingNotice } from "./booking-notice";
import { isPickupTooSoonForOwnerOvernight } from "./owner-quiet-hours";
import { nowLondonTime, todayLondonDate } from "./uk-time";

export type EarliestPickup = { tripDate: string; tripTime: string; today: boolean };

/** True when a pickup at this date/time can't be booked now (too soon, or overnight). */
export function isWhatsAppPickupTooSoon(
  tripDate: string,
  tripTime: string,
  now: Date,
  leadHours?: number,
  noticeHours?: number,
): boolean {
  if (isBelowMinimumShortNoticeLead(tripDate, tripTime, now, leadHours)) return true;
  return (
    isWithinMinimumBookingNotice(tripDate, tripTime, now, noticeHours) &&
    isPickupTooSoonForOwnerOvernight(tripDate, tripTime, now)
  );
}

/** First quarter-hour pickup (UK time) that passes both rules, searching up to 3 days ahead. */
export function earliestWhatsAppPickup(now: Date, leadHours?: number, noticeHours?: number): EarliestPickup {
  const quarter = 15 * 60 * 1000;
  let candidate = Math.ceil((now.getTime() + 1) / quarter) * quarter;
  for (let i = 0; i < 4 * 24 * 3; i += 1, candidate += quarter) {
    const at = new Date(candidate);
    const tripDate = todayLondonDate(at);
    const tripTime = nowLondonTime(at);
    if (!isWhatsAppPickupTooSoon(tripDate, tripTime, now, leadHours, noticeHours)) {
      return { tripDate, tripTime, today: tripDate === todayLondonDate(now) };
    }
  }
  const at = new Date(candidate);
  return { tripDate: todayLondonDate(at), tripTime: nowLondonTime(at), today: false };
}

/** "07:30 today" / "07:30 tomorrow (Sat 12 Dec)" / "07:30 on Sun 13 Dec". */
export function describeEarliestPickup(earliest: EarliestPickup, now: Date): string {
  if (earliest.today) return `${earliest.tripTime} today`;
  const day = new Date(`${earliest.tripDate}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  const tomorrow = new Date(`${todayLondonDate(now)}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  return tomorrow.toISOString().slice(0, 10) === earliest.tripDate
    ? `${earliest.tripTime} tomorrow (${day})`
    : `${earliest.tripTime} on ${day}`;
}
