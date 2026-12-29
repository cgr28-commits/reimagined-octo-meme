/**
 * Strict 10-minute waiting policy for Down Royal Boxing Day bookings (owner approval, 22 Dec 2026).
 *
 * One wording for the form, quotation page, emails, Terms and Cancellation Policy. It applies ONLY to a booking whose
 * customer was shown it before paying: the form sends the version it displayed, and the server keeps it on the record.
 * Bookings made before it, and every other booking, keep the standard terms. Airport collections keep the airport rules.
 */
export const RACE_DAY_WAITING_MINUTES = 10;
/** Sent by the form that showed the policy. Change it if the wording changes. */
export const RACE_DAY_WAITING_VERSION = "down-royal-2026-12-22";

export type WaitingPolicyRecord = { minutes: number; version: string };

export const RACE_DAY_WAITING_TITLE = "Strict 10-Minute Waiting Policy";
export const RACE_DAY_WAITING_TEXT =
  "Your driver will wait a maximum of 10 minutes from your agreed pickup time, or from when they arrive if later. We will try to contact you during this time. After 10 minutes, the driver may leave for other confirmed bookings, even if you have been in touch. The journey may then be treated as a non-refundable no-show.";
export const RACE_DAY_WAITING_AFTER_RACES =
  "After the races: please be at the collection point, ready to leave, at your booked time.";
export const RACE_DAY_WAITING_ADJUSTMENTS =
  "If you have a disability or need extra time, please tell us when you book and we will make reasonable adjustments.";

export const RACE_DAY_WAITING_PARAGRAPHS = [RACE_DAY_WAITING_TEXT, RACE_DAY_WAITING_AFTER_RACES, RACE_DAY_WAITING_ADJUSTMENTS] as const;

/** Terms (Waiting Time and No-Shows) and Cancellation Policy. */
export const RACE_DAY_WAITING_TERMS = [
  "This applies only to journeys to or from Down Royal Racecourse on 26 December 2026 that were booked through our Down Royal page after this policy was shown there. Earlier bookings, all other bookings and airport collections keep our standard waiting terms.",
  RACE_DAY_WAITING_TEXT,
  "For these journeys, waiting beyond 10 minutes is not available as a paid extra, and this policy applies in place of the general waiting and no-show terms where they differ.",
  RACE_DAY_WAITING_ADJUSTMENTS,
] as const;
