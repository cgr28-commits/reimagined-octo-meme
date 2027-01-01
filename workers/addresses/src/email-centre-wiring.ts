/**
 * Email Centre wiring for index.ts: booking lookup for the preview panel and the
 * owner alert path. Kept apart so index.ts only gains a few guarded lines.
 */
import { BESPOKE_BOOKING_CONFIRMED_RELEVANCE, BESPOKE_QUOTE_EXPIRED_RELEVANCE, BESPOKE_QUOTE_OPEN_RELEVANCE, getBespokeQuoteState } from "./bespoke-quote-handlers";
import { isBespokeQuoteExpired, toBespokeQuoteOwnerSummary } from "../shared/bespoke-quote";
import { getPaidBookingRecord, getPaidBookingRecordByCustomerReference } from "./paid-booking-store";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import type { EmailCentreDeps, EmailCentreEnv } from "./email-centre";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import type { EmailRelevance } from "./email-ledger-do";
import { getShortNoticeByReference } from "./short-notice-store";
import { getSavedQuoteByToken } from "./saved-quote-store";
import { activeSavedQuoteHeldPrice, activeSavedQuotePromotionalOffer, isSavedQuoteExpired } from "../shared/saved-quote";
import { isShortNoticePayable } from "../shared/short-notice-booking";
import { parseLondonLocalDateTime } from "../shared/uk-time";
import { getA2aQuoteByReference } from "./a2a-quote-store";
import { isA2aQuotePayable } from "../shared/a2a-personalised-quote";
import { INBOUND_ACK_RELEVANCE, inboundAckStillRelevant } from "./inbound-acknowledgement";
import { QUOTE_FOLLOWUP_RELEVANCE, quoteFollowUpStillRelevant } from "./quote-contact-followup";
import { PAID_BOOKING_ACTIVE_RELEVANCE, paidBookingStillActive } from "./paid-confirmation-email";
import { journeyReminderStillCurrent } from "./journey-reminder-handlers";
import { UPDATED_CONFIRMATION_RELEVANCE, updatedConfirmationStillCurrent } from "./send-updated-confirmation";
import { CARD_BALANCE_DUE_RELEVANCE, cardBalanceStillDue } from "./card-balance";
import { SHORT_NOTICE_UNAVAILABLE_RELEVANCE, shortNoticeStillUnavailable } from "./short-notice-handlers";
import { AIRPORT_COLLECTION_RELEVANCE, airportCollectionStillCurrent } from "./airport-pickup-reminder-handlers";
import { GUEST_WIFI_EMAIL_RELEVANCE } from "../shared/tap-wifi-email";
import { guestWifiEmailStillCurrent } from "./tap-wifi-invite";
import { UNSUCCESSFUL_PICKUP_RELEVANCE } from "../shared/unsuccessful-pickup-email";
import { getTrackingJob } from "./tracking-store";
import { REVIEW_STAGE_RELEVANCE, reviewStageStillCurrent } from "./review-sequence";
import { DRIVER_DETAILS_RELEVANCE, DRIVER_STATUS_RELEVANCE, JOURNEY_REMINDER_RELEVANCE, driverDetailsStillCurrent, driverStatusStillCurrent } from "./journey-email-centre";

/**
 * Before a HELD email is sent (queued, retried), check the booking / quotation it is about is
 * still current. An acknowledgement must not arrive after the request was approved, declined,
 * paid or expired; a saved quote must not be advertised once booked, expired or its held price
 * has lapsed. Unknown kinds pass (nothing to check). Missing storage or record = not current.
 */
export async function emailStillRelevant(
  env: EmailCentreEnv & { TRACKING_STORE?: KVNamespace },
  relevance: EmailRelevance,
  now: Date = new Date(),
): Promise<{ ok: boolean; reason?: string }> {
  const store = env.TRACKING_STORE;
  // Google review sequence: a held review email only goes while its stage is still waiting on it
  // (not after a click, an opt-out, a cancellation or the automation being switched off).
  // It gets the full last check every review message gets, and stays held outside the sending hours.
  if (relevance.kind === REVIEW_STAGE_RELEVANCE) return reviewStageStillCurrent(env, relevance.ref, { now: () => now });
  if (relevance.kind === "short_notice_awaiting") {
    if (!store) throw new Error("tracking store not bound");
    const record = await getShortNoticeByReference(store, relevance.ref);
    if (!record) return { ok: false, reason: "request not found" };
    return record.status === "SHORT_NOTICE_AWAITING_APPROVAL" ? { ok: true } : { ok: false, reason: `request is now ${record.status}` };
  }
  if (relevance.kind === "saved_quote_open") {
    if (!store) throw new Error("tracking store not bound");
    const [token, heldFlag] = relevance.ref.split("|");
    const record = await getSavedQuoteByToken(store, token);
    if (!record) return { ok: false, reason: "quote not found" };
    if (record.status !== "saved") return { ok: false, reason: `quote is ${record.status}` };
    if (isSavedQuoteExpired(record, now)) return { ok: false, reason: "quote expired" };
    if (heldFlag === "offer" && !activeSavedQuotePromotionalOffer(record, now)) return { ok: false, reason: "10% offer ended" };
    if (heldFlag === "held" && !activeSavedQuoteHeldPrice(record, now)) return { ok: false, reason: "held price expired" };
    return { ok: true };
  }
  if (relevance.kind === "short_notice_payable" || relevance.kind === "short_notice_alternative") {
    if (!store) throw new Error("tracking store not bound");
    const [reference, stamp] = relevance.ref.split("|");
    const record = await getShortNoticeByReference(store, reference);
    if (!record) return { ok: false, reason: "request not found" };
    if (relevance.kind === "short_notice_payable") {
      if (!isShortNoticePayable(record, now)) return { ok: false, reason: `not payable (${record.status}${record.paidAt ? ", paid" : ""})` };
      if ((record.approvedAt ?? "") !== stamp) return { ok: false, reason: "superseded by a newer approval" };
      return { ok: true };
    }
    if (record.status !== "SHORT_NOTICE_ALTERNATIVE_OFFERED") return { ok: false, reason: `request is now ${record.status}` };
    if ((record.offeredAt ?? "") !== stamp) return { ok: false, reason: "superseded by a newer offer" };
    const pickup = parseLondonLocalDateTime(record.offeredDate ?? "", record.offeredTime ?? "");
    if (pickup && pickup.getTime() <= now.getTime()) return { ok: false, reason: "offered pickup time has passed" };
    return { ok: true };
  }
  // Concerts & Events quotation email (event_quotation): only while THIS version of the
  // quotation can still be paid. Expired, superseded, declined, cancelled or already paid → skipped.
  // Golf / Business Class "quotation expired" notice: only while the request is still expired with
  // the same quotation (never after a new quotation, a booking or a cancellation).
  if (relevance.kind === BESPOKE_QUOTE_EXPIRED_RELEVANCE) {
    const coordinator = (env as { BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace }).BESPOKE_QUOTE_COORDINATOR;
    if (!coordinator) throw new Error("quotation storage not bound");
    const [reference, version] = relevance.ref.split("|");
    const record = (await getBespokeQuoteState(coordinator, reference.toUpperCase())).record;
    if (!record) return { ok: false, reason: "quotation not found" };
    if (record.status !== "EXPIRED") return { ok: false, reason: `request is now ${record.status}` };
    if (String(record.quote?.version ?? 0) !== version) return { ok: false, reason: "superseded by a newer quotation" };
    return { ok: true };
  }
  if (relevance.kind === BESPOKE_QUOTE_OPEN_RELEVANCE || relevance.kind === BESPOKE_BOOKING_CONFIRMED_RELEVANCE) {
    const coordinator = (env as { BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace }).BESPOKE_QUOTE_COORDINATOR;
    if (!coordinator) throw new Error("quotation storage not bound");
    const [reference, version] = relevance.ref.split("|");
    const state = await getBespokeQuoteState(coordinator, reference.toUpperCase());
    const record = state.record;
    if (!record) return { ok: false, reason: "quotation not found" };
    if (relevance.kind === BESPOKE_BOOKING_CONFIRMED_RELEVANCE) {
      // Booking confirmation (event_confirmation): never after the booking stopped being confirmed.
      return record.status === "CONFIRMED" ? { ok: true } : { ok: false, reason: `booking is now ${record.status}` };
    }
    if (record.status !== "QUOTED") return { ok: false, reason: `quotation is now ${record.status}` };
    if (!record.quote || String(record.quote.version) !== version) return { ok: false, reason: "superseded by a newer quotation" };
    if (isBespokeQuoteExpired(record, now)) return { ok: false, reason: "quotation expired" };
    return { ok: true };
  }
  if (relevance.kind === "a2a_quote_payable") {
    if (!store) throw new Error("tracking store not bound");
    const [reference, stamp] = relevance.ref.split("|");
    const record = await getA2aQuoteByReference(store, reference);
    if (!record) return { ok: false, reason: "quote not found" };
    if (!isA2aQuotePayable(record, now)) return { ok: false, reason: `not payable (${record.status}${record.paidAt ? ", paid" : ""})` };
    if ((record.quoteApprovedAt ?? "") !== stamp) return { ok: false, reason: "superseded by a newer quote" };
    return { ok: true };
  }
  // Paid booking confirmation: never after the booking was cancelled.
  if (relevance.kind === PAID_BOOKING_ACTIVE_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return paidBookingStillActive(store, relevance.ref);
  }
  // Neutral message after an unsuccessful pickup: only while that incident is the one on the journey.
  if (relevance.kind === UNSUCCESSFUL_PICKUP_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    const [paymentReference, incidentId] = relevance.ref.split("|");
    const booking = await getPaidBookingRecord(store, paymentReference);
    return booking?.unsuccessfulPickups?.some((m) => m.incidentId === incidentId) ? { ok: true } : { ok: false, reason: "incident not found on the booking" };
  }
  // Journey reminder: still due, journey not cancelled or under way, details unchanged.
  if (relevance.kind === JOURNEY_REMINDER_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return journeyReminderStillCurrent(store, relevance.ref, now);
  }
  // Airport collection information: still due, booking current, content unchanged.
  if (relevance.kind === AIRPORT_COLLECTION_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return airportCollectionStillCurrent(store, relevance.ref, now);
  }
  // Updated booking confirmation: never after a cancellation or a newer amendment.
  if (relevance.kind === UPDATED_CONFIRMATION_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return updatedConfirmationStillCurrent(store, relevance.ref);
  }
  // "Booking Request Unavailable": only while the request is still declined or expired.
  if (relevance.kind === SHORT_NOTICE_UNAVAILABLE_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return shortNoticeStillUnavailable(store, relevance.ref);
  }
  // Card balance request: only while the balance is still due on a booked journey.
  if (relevance.kind === CARD_BALANCE_DUE_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return cardBalanceStillDue(store, relevance.ref);
  }
  // Driver details: only while this is still the assigned driver.
  if (relevance.kind === DRIVER_DETAILS_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return driverDetailsStillCurrent(store, relevance.ref, env);
  }
  // Driver on the way / arrived: only while the journey is still at that stage.
  if (relevance.kind === DRIVER_STATUS_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return driverStatusStillCurrent(store, relevance.ref, env);
  }
  // Guest Wi-Fi invitation: only while the journey is still under way with an eligible driver.
  if (relevance.kind === GUEST_WIFI_EMAIL_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return guestWifiEmailStillCurrent(store, relevance.ref, (token) => getTrackingJob(store, token));
  }
  // "Your transfer quote is waiting": not once booked, at payment, or the pickup is too close.
  if (relevance.kind === QUOTE_FOLLOWUP_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return quoteFollowUpStillRelevant(store, relevance.ref, now);
  }
  // Automatic acknowledgement of a customer email: not once the owner has replied or archived it.
  if (relevance.kind === INBOUND_ACK_RELEVANCE) {
    if (!store) throw new Error("tracking store not bound");
    return inboundAckStillRelevant(store, relevance.ref);
  }
  return { ok: true };
}

/** Customer-safe booking summary for the Email Centre preview (owner-only route). */
export async function emailCentreBookingLookup(
  env: EmailCentreEnv & { BESPOKE_QUOTE_COORDINATOR?: DurableObjectNamespace; TRACKING_STORE?: KVNamespace },
  ref: string,
): Promise<Record<string, unknown> | null> {
  const store = env.TRACKING_STORE;
  if (!store) return null;
  if (/^MATNI-BQ-/i.test(ref) && env.BESPOKE_QUOTE_COORDINATOR) {
    const state = await getBespokeQuoteState(env.BESPOKE_QUOTE_COORDINATOR, ref.toUpperCase());
    return state.record ? { kind: "quotation", ...toBespokeQuoteOwnerSummary(state.record), bookingReference: state.record.bookingReference } : null;
  }
  const paid = /^MAT-/i.test(ref) ? await getPaidBookingRecordByCustomerReference(store, ref) : await getPaidBookingRecord(store, ref);
  if (!paid) return null;
  return {
    kind: "booking",
    customerReference: paid.customerReference,
    paymentReference: paid.paymentReference,
    customerName: paid.customerName,
    tripLabel: paid.tripLabel,
    pickup: paid.pickupLabel,
    dropoff: paid.dropoffLabel,
    date: paid.tripDate,
    time: paid.tripTime,
    amountPaid: paid.amountPaidLabel,
    status: paid.status,
  };
}

export function emailCentreDeps(env: WorkerEmailEnv): EmailCentreDeps & { bookingLookup: typeof emailCentreBookingLookup } {
  return {
    bookingLookup: emailCentreBookingLookup,
    stillRelevant: (e, relevance) => emailStillRelevant(e as never, relevance),
    alertOwner: (_e, alert) =>
      trySendOwnerOperationalEmail(env, { to: env.BOOKING_NOTIFICATION_EMAIL?.trim() || BUSINESS_MAILBOX, subject: alert.subject, body: alert.body }),
  };
}
