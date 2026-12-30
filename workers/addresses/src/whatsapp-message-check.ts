/**
 * Is this WhatsApp booking message still right to send? (owner review, 20 Dec 2026)
 *
 * Used where a message is sent later than its trigger: a picture-card message waiting in its queue,
 * and an owner's manual resend of a failed message. The message's words were written at trigger
 * time; before it goes, the booking is read again and the message is NOT sent (not even with the
 * banner) when what it says is no longer true:
 * - the booking was cancelled or refunded, or its journey was removed;
 * - the date, time, pickup or destination it quotes has changed;
 * - it asks for a flight number that has since been given;
 * - the customer's number has changed.
 * A manual resend is checked further: opt-outs, whether the journey time has passed, whether the
 * driver named is still the driver, whether its link is still the booking's link, and whether that
 * kind of message is still useful at all (review, tip and phone-quote messages are never resent).
 *
 * Every rule fails closed: if the booking cannot be read, the message is not sent.
 */
import { getPaidBookingRecord } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference, getTrackingJob } from "./tracking-store";
import { getSavedQuoteByToken } from "./saved-quote-store";
import { whatsAppCustomerOptedOut } from "./tap-wifi-invite";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { formatPartialRegistration } from "../shared/partial-registration";
import { whatsAppRecipient } from "./whatsapp-templates";

export type MessageKind =
  | "booking_confirmed"
  | "add_flight_number"
  | "journey_reminder"
  | "airport_pickup"
  | "driver_details"
  | "driver_on_the_way"
  | "driver_arrived"
  | "quote_link"
  | "web_quote_link"
  | "call_followup"
  | "review_request"
  | "tip_request";

/** The booking facts a message's words quote (only the ones it quotes). */
export type MessageFacts = { date?: string | null; time?: string | null; pickup?: string | null; dropoff?: string | null };

export type MessageDriver = {
  name?: string | null;
  carColour?: string | null;
  carMake?: string | null;
  carModel?: string | null;
  registration?: string | null;
};

/** What a template message is about, kept with it so it can be checked again before a late send. */
export type MessageContext = {
  kind: MessageKind;
  paymentReference?: string | null;
  trackingToken?: string | null;
  journeyLeg?: "outbound" | "return" | null;
  savedQuoteToken?: string | null;
  facts?: MessageFacts;
  driver?: MessageDriver | null;
};

const ACTIVE = new Set(["confirmed", "partially_refunded"]);
const BOOKING_KINDS = new Set<MessageKind>([
  "booking_confirmed",
  "add_flight_number",
  "journey_reminder",
  "airport_pickup",
  "driver_details",
  "driver_on_the_way",
  "driver_arrived",
]);
const BEFORE_JOURNEY = new Set<MessageKind>(["booking_confirmed", "add_flight_number", "journey_reminder", "airport_pickup", "driver_details"]);
const DRIVER_UPDATE_RESEND_MINUTES = 30;
const NEVER_RESENT: Partial<Record<MessageKind, string>> = {
  review_request: "Review requests have their own schedule and are never resent by hand.",
  tip_request: "Tip requests are never resent by hand.",
  call_followup: "Call follow-ups are not resent; send a fresh quote instead.",
  quote_link: "Phone quote links expire; send a fresh quote instead.",
};

export type MessageCheckEnv = { TRACKING_STORE?: KVNamespace };
export type MessageCheck =
  | { ok: true; booking: Awaited<ReturnType<typeof getPaidBookingRecord>>; job: Awaited<ReturnType<typeof getTrackingJob>> }
  | { ok: false; reason: string };

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (v: string | null | undefined) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

function firstName(value: string | null | undefined): string {
  return String(value ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

export function isBookingMessage(kind: MessageKind): boolean {
  return BOOKING_KINDS.has(kind);
}

/**
 * Checks a message against the booking as it is now. `purpose` "send" is the late send of a
 * queued message (seconds after its trigger); "resend" is an owner's manual resend.
 */
export async function checkMessageStillValid(
  env: MessageCheckEnv,
  input: { context: MessageContext; to: string; button?: string; sentAt?: string; purpose: "send" | "resend" },
  now: Date = new Date(),
): Promise<MessageCheck> {
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, reason: "Bookings can't be read right now." };
  const ctx = input.context;
  try {
    if (input.purpose === "resend") {
      const never = NEVER_RESENT[ctx.kind];
      if (never) return { ok: false, reason: never };
      if (await whatsAppCustomerOptedOut(store, input.to)) return { ok: false, reason: "The customer has opted out of WhatsApp messages." };
    }

    if (ctx.kind === "web_quote_link") {
      if (input.purpose === "send") return { ok: true, booking: null, job: null };
      const quote = ctx.savedQuoteToken ? await getSavedQuoteByToken(store, ctx.savedQuoteToken) : null;
      if (!quote) return { ok: false, reason: "The saved quote can't be found." };
      if (quote.status !== "saved" || Date.parse(quote.expiresAt) <= now.getTime()) {
        return { ok: false, reason: "The quote has been booked or has expired, so its link is no longer valid." };
      }
      if (quote.promotionalOffer && Date.parse(quote.promotionalOffer.expiresAt) <= now.getTime()) {
        return { ok: false, reason: "The 10% offer in this message has ended. Send a fresh quote instead." };
      }
      return { ok: true, booking: null, job: null };
    }
    if (!isBookingMessage(ctx.kind)) return { ok: true, booking: null, job: null };

    let job = ctx.trackingToken ? await getTrackingJob(store, ctx.trackingToken) : null;
    if (ctx.trackingToken && !job) return { ok: false, reason: "The journey has been cancelled or removed." };
    // Driver details are keyed by booking and leg: the resend needs the tracked journey to know the driver now.
    if (!job && ctx.kind === "driver_details" && input.purpose === "resend" && ctx.paymentReference) {
      const legs = await findTrackingJobsByPaymentReference(store, ctx.paymentReference);
      job = legs.find((j) => (j.journeyLeg === "return") === (ctx.journeyLeg === "return")) ?? null;
    }
    const reference = ctx.paymentReference?.trim() || job?.paymentReference?.trim() || "";
    const booking = reference ? await getPaidBookingRecord(store, reference) : null;
    if (reference && !booking && !job) return { ok: false, reason: "The booking can't be found." };
    if (!reference && !job) return { ok: false, reason: "The booking can't be found." };
    if (booking && !ACTIVE.has(String(booking.status ?? ""))) return { ok: false, reason: "The booking has been cancelled or refunded." };

    // The journey as it is now: the tracked leg, else the booking's leg.
    // With no leg given (e.g. a flight request from checkout), the leg is the one whose date and time
    // the message quotes: an airport collection can be the way back.
    const quotesLeg = (date?: string | null, time?: string | null) =>
      ctx.facts?.date != null && same(ctx.facts.date, date) && (ctx.facts.time == null || same(ctx.facts.time, time));
    const inferredBack =
      booking?.returnJourney === true && !quotesLeg(booking.tripDate, booking.tripTime) && quotesLeg(booking.returnDate, booking.returnTime);
    const back = (job?.journeyLeg ?? ctx.journeyLeg ?? (inferredBack ? "return" : "outbound")) === "return";
    const current = {
      date: job?.tripDate ?? (back ? booking?.returnDate : booking?.tripDate) ?? null,
      time: job?.tripTime ?? (back ? booking?.returnTime : booking?.tripTime) ?? null,
      pickup: job?.pickupLabel ?? (back ? booking?.dropoffLabel : booking?.pickupLabel) ?? null,
      dropoff: job?.dropoffLabel ?? (back ? booking?.pickupLabel : booking?.dropoffLabel) ?? null,
      flight: (back ? booking?.returnFlightNumber : booking?.flightNumber) ?? null,
      mobile: job?.customerMobile ?? booking?.mobileNumber ?? null,
    };
    for (const field of ["date", "time", "pickup", "dropoff"] as const) {
      const said = ctx.facts?.[field];
      if (said != null && said !== "" && !same(said, current[field])) {
        return { ok: false, reason: `The journey ${field === "pickup" || field === "dropoff" ? "address" : field} has changed since this message was written.` };
      }
    }
    if (ctx.kind === "add_flight_number" && String(current.flight ?? "").trim()) {
      return { ok: false, reason: "The flight number has already been given." };
    }
    if (current.mobile && whatsAppRecipient(current.mobile) !== input.to) {
      return { ok: false, reason: "The customer's mobile number has changed." };
    }

    if (input.purpose === "resend") {
      if (BEFORE_JOURNEY.has(ctx.kind)) {
        const when = current.date && current.time ? parseLondonLocalDateTime(current.date, current.time) : null;
        if (!when) return { ok: false, reason: "The journey time can't be confirmed." };
        if (when.getTime() <= now.getTime()) return { ok: false, reason: "The journey time has passed, so this message is no longer relevant." };
      } else {
        const sent = Date.parse(input.sentAt ?? "");
        if (!Number.isFinite(sent) || now.getTime() - sent > DRIVER_UPDATE_RESEND_MINUTES * 60_000) {
          return { ok: false, reason: `Driver updates are only resent within ${DRIVER_UPDATE_RESEND_MINUTES} minutes.` };
        }
      }
      if (ctx.kind === "driver_details") {
        const assigned = job?.assignedDriverName ?? null;
        if (!job || !assigned) return { ok: false, reason: "The current driver can't be confirmed." };
        if (firstName(assigned) !== firstName(ctx.driver?.name)) return { ok: false, reason: "A different driver now has this journey." };
        const reg = formatPartialRegistration(job.assignedDriverReg);
        if (reg && reg !== formatPartialRegistration(ctx.driver?.registration)) return { ok: false, reason: "The driver's car has changed." };
      }
      if ((ctx.kind === "booking_confirmed" || ctx.kind === "add_flight_number") && input.button && input.button !== "lookup") {
        if (!booking?.manageBookingToken || booking.manageBookingToken !== input.button) {
          return { ok: false, reason: "The Manage booking link has changed." };
        }
      }
    }
    return { ok: true, booking, job };
  } catch (err) {
    return { ok: false, reason: `Bookings can't be read right now (${err instanceof Error ? err.message : "error"}).` };
  }
}
