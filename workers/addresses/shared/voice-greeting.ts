/**
 * Opening greeting for the phone receptionist — Europe/London (NI), including DST.
 * Full business name is used once here only; later turns use we/us/our.
 */

export type VoiceDayPart = "morning" | "afternoon" | "evening";

/**
 * Spoken name: "My Airport Taxi" without "NI" — callers heard "NI" as "AI" (owner, 15 Nov 2026).
 * Written messages (SMS/WhatsApp/email) still use "My Airport Taxi NI".
 */
export const VOICE_BUSINESS_NAME = "My Airport Taxi";

/** London local hour 0–23 (handles BST/GMT automatically via Europe/London). */
export function londonHourNow(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  return Number(parts.find((p) => p.type === "hour")?.value ?? "12");
}

export function voiceDayPart(now = new Date()): VoiceDayPart {
  const hour = londonHourNow(now);
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

function dayPartLabel(part: VoiceDayPart): string {
  return part === "morning" ? "Good morning" : part === "afternoon" ? "Good afternoon" : "Good evening";
}

/**
 * Single opening line with the full business name once.
 * Optional first name from inbound context (never invent one).
 */
export function voiceOpeningGreeting(input: { firstName?: string; now?: Date } = {}): {
  dayPart: VoiceDayPart;
  greeting: string;
} {
  const dayPart = voiceDayPart(input.now);
  const hello = dayPartLabel(dayPart);
  const name = String(input.firstName ?? "")
    .trim()
    .split(/\s+/)[0]
    ?.replace(/[^A-Za-z'-]/g, "")
    .slice(0, 40);
  const greeting = name
    ? `${hello}, ${VOICE_BUSINESS_NAME} — hello ${name}. How can we help?`
    : `${hello}, ${VOICE_BUSINESS_NAME}. How can we help?`;
  return { dayPart, greeting };
}

/**
 * After WhatsApp/SMS/email was accepted for sending (not handset delivery proof).
 * Keep this customer-facing — no internal policy about driver assignment.
 * Avoid “That’s grand” here — the phone line already uses it too often elsewhere.
 */
export const VOICE_LINK_SENT_SAY =
  "I've sent you a secure link where you can check the details and complete your booking.";

/** Short customer line after sending the link — booking confirms on payment; driver details come later. */
export const VOICE_BOOKING_AFTER_PAYMENT_SAY =
  "Once you've paid on that link, your booking is confirmed, and your driver details follow closer to pickup.";

/** Spoken when the caller asked for a text (SMS), after Fonio Send SMS accepts it. */
export const VOICE_LINK_SENT_SMS_SAY =
  "I've texted you a secure link where you can check the details and complete your booking.";

/** Spoken when the caller asked for WhatsApp. */
export const VOICE_LINK_SENT_WHATSAPP_SAY =
  "I've sent you a WhatsApp with a secure link where you can check the details and complete your booking.";

/** Spoken when the booking link was emailed. */
export const VOICE_LINK_SENT_EMAIL_SAY =
  "I've emailed you a secure link where you can check the details and complete your booking.";

/**
 * Ask once after the link is sent — stay quiet while they book; confirm via Booking Lookup when they say they've paid.
 */
/**
 * Owner, 14 Dec 2026: after anything is sent, stay on briefly (about 15–20 seconds) and check
 * it arrived before explaining the next step. Never pressure them to book on the call.
 */
export const VOICE_RECEIPT_CHECK_ASK = "Could you check it's come through?";

/** Only if they say it hasn't arrived yet: one short wait, then check the details. */
export const VOICE_RECEIPT_NOT_YET_SAY = "It can take a few seconds — has it arrived now?";

/** Once they've got it: brief next step and an offer of more help, never a push to book now. */
export const VOICE_RECEIPT_THEN_HELP_ASK = "Is there anything else we can help you with?";

/** Offered only if the caller wants to book while on the call (no longer asked every time). */
export const VOICE_STAY_ON_LINE_ASK =
  "Would you like me to stay on the line while you book and pay, so I can confirm the booking with you?";

/**
 * Internal cancellation wording for tools/docs — do **not** read the within-24-hours non-refundable
 * line unsolicited on the phone. Only answer if the caller asks about cancelling.
 */
export const VOICE_CANCELLATION_SAY =
  "You can cancel more than 24 hours before pickup for a full refund. Cancellations within 24 hours of pickup are non-refundable.";

/** SMS / WhatsApp link pipeline statuses for Fonio (customer wording must match). */
export type VoiceLinkMessageStatus = "generated" | "accepted" | "delivered";
